// The standalone harness server (EXPLICIT, optional).
//
// This module is the implementation behind `startHarnessServer`, re-exported from
// the server barrel (`./index.ts`) and therefore reachable from the package root.
// Importing it binds nothing: the listener is created inside the function, so no
// package import can start a server.
//
// The production host is the @underload/service gateway, which discovers
// `./endpoint/harness/service-route*.ts` and answers /v1/harness in-process; this
// file remains for local development and for a single-process deployment that also
// serves the built UI (`../frontend/dist`, when present).
//
// PERSISTENCE (R3b): pass `databaseRoot` to resume the shard tree under
// `<root>/harness/` — `index.json`, `sessions/<id>/session.json` per session and
// `sessions/<id>/threads/<threadId>.json` per conversation. A legacy single-file
// `harness/state.json` in that root is reported once and never read, rewritten, renamed
// or deleted (./persistence.ts `noteLegacyHarnessDatabase`), so this build starts empty
// beside it.
// Omitted is the previous in-memory server (the default used by direct tests).

import http from 'node:http';
import {
    EMPTY_TOOL_CATALOGUE,
    createHarnessRegistry,
    describeHarness,
    resolveHarnessBootConfiguration,
    restoreHarnessRegistry
} from './harnesses';
import type { HarnessBootConfiguration, HarnessRegistry, ToolCatalogue } from './harnesses';
import { loadConfiguration, resolveRuntimeConfiguration } from './config';
import type { ServerRuntimeConfiguration } from './config';
import { loadEnvironmentFile } from './environment';
import { createHarnessHandler } from './handler';
import type { HarnessHandler } from './handler';
// The ONE unrestricted CORS policy. It is applied at the OUTER listener, before the harness
// mount, the host extension, static files and the 404, so EVERY path on 5181/5182 is covered
// (including SPA fallbacks and errors), and a preflight is answered before any runtime work.
import { answerCorsPreflight, applyCorsHeaders, isCorsPreflight } from './cors';// The mount constant is the REST owner's single source of truth (./api.ts); the stream path is
// derived from it rather than repeated here, so the two can never disagree.
import { STANDALONE_MOUNT } from './api';
// The dispatcher type handed to the optional host extension (see `StartServerOptions.requestHandler`).
import type { HarnessApi } from './api';
import type { RunnerSettings } from './harnesses/types';
import type { HarnessIndex } from './protocol';
import { SessionStore } from './sessions';
import type { SessionStoreOptions } from './sessions';
// T15: the update stream. This listener owns its own broker (one epoch for this process), attaches
// it to the SAME http.Server that answers the REST mount — no second port, no second root — and
// closes it before the listener tears down. The hub beside it is the single source of the epoch and
// the resource revisions (T13), so REST headers and stream frames are always the same numbers.
import { bridgeEventHub, createHarnessStreamMount, createStreamSources, hubStreamSources } from './stream';
import type { HarnessStreamMount } from './stream';
import { createHarnessEventHub } from './api-events';
import type { HarnessEventHub } from './api-events';
// Same subsystem boundary as ./runtime.ts: the worker readiness gate lives with the
// worker code, not with the server entry points.
import { assertWorkerRuntimeReady } from './workers';
import {
    HarnessPersistence,
    HarnessPersistenceError,
    normalizeHarnessDatabaseRoot
} from './persistence';
// T7: the knowledge base this listener owns for its database root — the load (before a single
// session is restored) and the disposal (on close). Both live in ./runtime.ts, which owns the
// one-entry-per-resolved-root table, so a process that runs the service routes AND a standalone
// listener over one root shares ONE store instead of opening two writers on one directory.
import { disposeHarnessKnowledge, harnessKnowledgeOf, prepareHarnessKnowledge } from './runtime';
import type { KnowledgeStore } from './knowledge-file-store';
import { createStaticHandler } from './static';

export type StartServerOptions = {
    port?: number;
    host?: string;
    // `null` disables static serving (used by tests).
    staticRoot?: string | null;
    settings?: RunnerSettings;
    // Advertised to clients as the starting point for the endpoint fields.
    defaults?: HarnessIndex['defaults'];
    // Durable database root (R3b). Omitted => the previous in-memory server;
    // supplied => sessions/registry/core state live under `<root>/harness/` and a
    // restart resumes them. The service host instead passes DATABASE_ROOT through
    // its endpoint `variables.root` (see ./service.ts).
    databaseRoot?: string | null;
    // Direct-call catalogue (`GET /tools` / `POST /tools/{name}`). OMITTED IS EMPTY
    // (`EMPTY_TOOL_CATALOGUE`), matching the rest of the boot contract: a bare listener
    // exposes no optional direct-call row (no shared presets, no app tools, no web rows).
    // The harness-owned CORE rows are still listed by the dispatcher and run through a
    // session — they are not a direct-call mechanism.
    //
    // A host that wants the production rows passes `createToolCatalogue()` explicitly
    // (./dev.ts and the release smoke do). Tests inject one to pin a
    // configured/unconfigured search without touching the test runner's environment.
    //
    // A catalogue ALSO decides which environment-backed names a card DESCRIPTOR may list
    // (./harnesses/descriptor.ts filters `environmentTools` against `catalogue.tools`), so
    // a host that declares `environmentTools` on a preset and wants them shown must supply
    // a catalogue carrying those entries.
    catalogue?: ToolCatalogue;
    // The in-memory harness registry shared by the store and the API. Omitted means the
    // catalogue comes from `harness.presets` (empty by default — the shipped presets are no
    // longer implicit); tests inject one to add scripted harnesses. An injected registry is
    // authoritative, so `harness.presets` beside it throws and `harness.toolbox` beside it
    // is refused (it owns its creation defaults).
    registry?: HarnessRegistry;
    // Server RUNTIME override (R3), merged over `HARNESS_THREAD_EXECUTION` and the
    // other `HARNESS_WORKER_*` variables and validated the same way. `worker` is
    // refused by this build until the lane coordinator lands, and the refusal is an
    // error rather than a silent inline fallback.
    runtime?: Partial<ServerRuntimeConfiguration>;
    // THE DEPLOYMENT'S REGENERATE-REQUEST SHAPER FACTORY (T1/C2), forwarded verbatim to
    // `SessionStoreOptions.previewTranscript`. The online regenerate route bypasses
    // `turn.before`; a deployment that owns request-only context must shape the preview
    // transcript too, or the context silently disappears on regenerate. The factory is called
    // per session with that session's live plugin-settings provider, so one listener can serve
    // every conversation without a shared mutable shaper. Omitted keeps the library identity
    // default for every preset that reads the report.
    previewTranscript?: SessionStoreOptions['previewTranscript'];
    // T15: inject the update-stream mount (an embedder that already owns a broker, or a test with a
    // fixed epoch). Omitted means "create one for this listener", which is the normal case: the
    // standalone process then has exactly one epoch and one subscription set, shared by REST and WS.
    stream?: HarnessStreamMount;
    // T15/T13: inject the epoch/revision hub (a host that already publishes domain changes into one).
    // Omitted means "create it", which is what mints the process epoch REST and WS both report.
    events?: HarnessEventHub;
    // OPTIONAL HOST EXTENSION (additive): build one extra Node request handler around the ACTUAL
    // `HarnessApi` this listener created. It is tried AFTER `/v1/harness` has declined the request
    // and BEFORE the static handler / 404, so an extension can claim its own namespace (the chat
    // facade claims `/v1/chat-assistant`) without touching the harness routes, static files, the
    // outer CORS stamp, or the stream upgrade. Omitted leaves the listener's behaviour byte-identical.
    // The factory is called once, before the port is bound, so a broken extension fails startup
    // instead of serving a half-mounted host.
    requestHandler?: (api: HarnessApi) => HarnessHandler;
    // R-boot: THE HARNESS BOOT CONFIGURATION (./harnesses/boot.ts) — templates, preset
    // agents/overrides, plugins, tools and tool sources in ONE explicit object. Omitted is
    // the ZERO floor, deliberately: an EMPTY preset catalogue, NO plugins and no plugin
    // rows, and a harness-owned core toolbox only. A host that wants the shipped behaviour
    // states it: `{ presets: presets, plugins: BUILTIN_PLUGINS, toolbox: { sharedToolbox: true } }`
    // (both values are exported from this barrel).
    //
    // An injected `registry` remains authoritative for the catalogue, so configuring a
    // non-empty `presets` beside it throws. `plugins`/`commands` still apply (per-build
    // facts), but a stated `toolbox` beside an injected registry is REFUSED (B5): this
    // listener cannot change the creation defaults of a registry it did not build, and
    // silently ignoring the posture would leave the host believing it configured one.
    harness?: HarnessBootConfiguration;
};

export type HarnessServer = {
    port: number;
    host: string;
    url: string;
    store: SessionStore;
    // The resolved, validated runtime this listener executes with (R3).
    runtime: ServerRuntimeConfiguration;
    // R-boot: the harness configuration the listener was started with, as supplied. Absent
    // when the caller configured nothing (the zero-default contract); reported so an
    // embedder can prove which catalogue/plugins/toolbox it is serving.
    harnessConfiguration?: HarnessBootConfiguration;
    // Present when a database root was supplied; the resolved root and file owner.
    persistence?: HarnessPersistence;
    // T7: the deployment's DURABLE knowledge base (`<root>/harness/knowledge/`), absent when the
    // listener has no database root. One per resolved root for the whole process —
    // ./runtime.ts owns the table — so this is the same store every session's
    // `harness.knowledge` writes through, and the same object `close()` flushes.
    //
    // It hangs off the LISTENER rather than the session on purpose: knowledge outlives every
    // session, and a session deletion never touches this directory. An embedder that needs the
    // base between listeners reads it back through `loadKnowledgeFileStore`/this field after a
    // restart; `close()` disposes it (flush first, exactly once) and the next start loads a
    // fresh one from the same files.
    knowledge?: KnowledgeStore;
    // T15: the live update stream mounted at `/v1/harness/stream` on THIS listener (`ws://` on the
    // same host and port as `url`). Exposed so an embedder can publish, count connections, or close
    // it independently of the listener.
    stream: HarnessStreamMount;
    // The shared epoch/revision hub (T13) this listener publishes through: `events.epoch` is the
    // epoch both the REST headers and the stream `welcome` carry.
    events: HarnessEventHub;
    close: () => Promise<void>;
};

const DEFAULT_PORT = 5181;
const DEFAULT_HOST = '127.0.0.1';

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const sendNotFound = (response: http.ServerResponse): void => {
    if (response.headersSent) {
        response.end();
        return;
    }

    response.statusCode = 404;
    response.setHeader('Content-Type', 'text/plain; charset=utf-8');
    response.end('Not found');
};

const sendFailure = (response: http.ServerResponse, error: unknown): void => {
    if (response.headersSent) {
        response.destroy();
        return;
    }

    response.statusCode = 500;
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    response.end(
        JSON.stringify({
            error: { message: error instanceof Error ? error.message : String(error) }
        })
    );
};

export const startHarnessServer = async (options: StartServerOptions = {}): Promise<HarnessServer> => {
    // Load before configuration and before any session constructs a harness: the
    // provider defaults are read here, and search keys are captured once at
    // harness construction. Idempotent when the CLI already loaded the same file.
    loadEnvironmentFile();

    const configuration = loadConfiguration();

    // R-boot: resolve and VALIDATE the harness configuration before the registry, the store
    // or the listener exists — a malformed preset/plugin/toolbox document must abort startup
    // with its own sentence, not serve a half-configured catalogue.
    const boot = resolveHarnessBootConfiguration(options.harness);

    if (options.registry !== undefined && boot.presets.length > 0) {
        throw new Error(
            'startHarnessServer accepts either an injected registry or `harness.presets`, not both: two sources for the harness catalogue have no precedence order.'
        );
    }

    // B5: THE INJECTED-REGISTRY TOOLBOX CONTRACT. An injected registry owns its creation
    // defaults (`HarnessRegistryOptions.creation`), so a stated boot `toolbox` cannot be
    // applied here and must not be silently dropped. Refusing keeps the explicit-injection
    // path honest; a host that needs a posture builds the registry with it. Checked on the
    // RAW configuration (an omitted toolbox never rejects an injected registry, which is
    // the combination every existing custom-registry caller uses).
    if (options.registry !== undefined && options.harness?.toolbox !== undefined) {
        throw new Error(
            'startHarnessServer cannot apply `harness.toolbox` to an injected registry: an injected registry owns its creation defaults. Pass the posture to `createHarnessRegistry(presets, { creation })` (or the `creation` defaults the registry already has) and omit `harness.toolbox`.'
        );
    }

    // R3: resolve and validate the runtime BEFORE any listener is created, so a bad
    // `HARNESS_WORKER_*` value or an unsupported execution mode aborts startup with
    // the variable name instead of serving a silently different model.
    const runtime = resolveRuntimeConfiguration(configuration.runtime, options.runtime);
    assertWorkerRuntimeReady(runtime);

    // OMITTED IS EMPTY (R-boot zero-default): the direct-call catalogue no longer falls back to the
    // package's shared preset/web rows. A host that wants them passes
    // `createToolCatalogue()` explicitly, built after `loadEnvironmentFile()` on purpose
    // (search resolves its provider key there, once, and the handler keeps the snapshot
    // for its whole lifetime; a keyless host still gets the entry, marked unconfigured).
    const catalogue = options.catalogue ?? EMPTY_TOOL_CATALOGUE;

    // ONE registry: the store resolves a session through it and the API creates
    // and patches through it, so a harness created over HTTP is immediately
    // runnable and an override is visible to the next session.
    //
    // R-boot: an injected registry is authoritative; otherwise the catalogue is EXACTLY
    // what the boot configuration declared (empty by default — the shipped presets are no
    // longer implicit). The registry's creation defaults carry the same toolbox posture, so
    // `POST /harnesses` and a restored row cannot regain tools the deployment did not choose.
    const registry =
        options.registry ?? createHarnessRegistry(boot.presets, { creation: boot.toolbox });

    // R3b: rebuild the registry from disk BEFORE any session is constructed, then
    // hand the validated session records to the store. A corrupt/unknown document
    // throws here and aborts startup instead of serving an empty database.
    const root = normalizeHarnessDatabaseRoot(options.databaseRoot);
    const persistence = root === undefined ? undefined : new HarnessPersistence(root);
    const database = persistence?.load();

    // T7: the knowledge base, loaded BEFORE the SessionStore exists — and therefore before this
    // listener restores a single session, which is the only ordering that hands a restored
    // session a DURABLE base. `prepareHarnessKnowledge` is memoized per resolved root
    // (./runtime.ts), so a process that also runs the service routes awaits the SAME store here
    // instead of opening a second writer over one directory, and a listener with no database
    // root gets `undefined` without touching `node:fs` at all: knowledge then lives in memory,
    // and `harness.knowledge` carries no durability verb to lie with.
    //
    // A FAILURE here aborts startup, deliberately and loudly: `loadKnowledgeFileStore` refuses
    // an unreadable article file or an unknown index version rather than serving an empty base
    // (./knowledge-file-store.ts, FAILURE POLICY), and an operator who starts a server that
    // quietly forgot its knowledge would write over the very files it failed to read.
    const knowledge = root === undefined ? undefined : await prepareHarnessKnowledge(root);

    if (database !== undefined && persistence !== undefined) {
        try {
            // T5: the deleted-builtin tombstones are replayed FIRST, so a shipped
            // default the operator removed stays removed across this restart.
            restoreHarnessRegistry(registry, database.registry, database.deleted);
        } catch (error) {
            throw new HarnessPersistenceError(
                persistence.file,
                `The saved harness registry could not be restored: ${messageOf(error)}`
            );
        }
    }

    // The store owns no catalogue, so bind the describer here: every session's
    // frozen `harnessDefinition` reflects what THIS host can actually run
    // (search only when a key resolved).
    // ONE provider-settings object per listener (T28): the store builds harnesses with it and
    // the dispatcher authenticates its own provider calls (`POST /models`) with the SAME
    // credential. Reading `configuration.settings` twice would let a session and a discovery
    // call disagree about the provider after a `.env` change, and the API would then have only
    // the key-free `defaults` document to work from — which is how a placeholder reached the
    // Authorization header.
    //
    // T5 (R2/R3) + R4: this listener's PLUGIN SETTINGS STORE is created inside that SessionStore,
    // seeded from `database.pluginSettings`, and read back by `GET/PATCH /v1/harness/plugins`
    // through `store.pluginSettings` — one per process, exactly like the store itself, so no
    // separate construction is needed here (see ./runtime.ts for the same note). With R4 that
    // store is the PROCESS/TEMPLATE: every session copies it at creation (`copyPluginSettingsStore`)
    // and answers `GET/PATCH /v1/harness/sessions/{id}/plugins/**` from its own copy, so a global
    // write moves the sessions created after it, not the ones already running.
    const serverSettings = options.settings ?? configuration.settings;

    const store = new SessionStore(
        serverSettings,
        registry,
        (preset) => describeHarness(preset, catalogue),
        {
            ...(persistence === undefined ? {} : { persistence }),
            ...(database === undefined ? {} : { database }),
            // R1/R3: the standalone listener hands the store the SAME resolved runtime it
            // reports on `startHarnessServer().runtime`, so an operator's
            // HARNESS_THREAD_EXECUTION=worker is what the sessions actually get.
            runtime,
            // T1/C2: the deployment's regenerate shaper factory, resolved per session by
            // `buildHarness` and forwarded through the preset report.
            ...(options.previewTranscript === undefined
                ? {}
                : { previewTranscript: options.previewTranscript }),
            // T7: one base, EVERY session. This is the line that makes a knowledge article
            // written by session A readable from session B and from the next restart, and the
            // line a session deletion cannot undo (the base belongs to the listener, not to a
            // session). It is an ACCESSOR for the same reason ./runtime.ts passes one — the
            // durable half may land after this store restored its sessions — and it is passed
            // EVEN WITHOUT a database root, so an in-memory deployment shares one process-wide
            // engine across its sessions instead of giving each session a private base. The
            // accessor answers the store as soon as it exists and the shared engine until then;
            // both are the same object underneath (../runtime.ts `harnessKnowledgeOf`).
            knowledge: () => harnessKnowledgeOf(root),
            // R-boot: the per-BUILD half of the boot configuration, identical to the rule
            // ./runtime.ts applies for the service host. Explicit arrays (including `[]`) are
            // what make omission mean "none"; the descriptor list is derived from the
            // executable plugins by the boot resolver, so `/plugins` rows and loaded plugins
            // are one catalogue.
            plugins: boot.plugins,
            pluginDescriptors: boot.pluginDescriptors,
            ...(boot.commands.length === 0 ? {} : { harnessCommands: boot.commands })
        }
    );

    // D4: a worker-mode listener does not bind its port until the IO worker has answered the
    // protocol handshake. `ioReady()` is `undefined` unless this store offloads durability, so
    // an inline host is unchanged; when it is present, a rejection means the thread is already
    // terminated and every write issued before the handshake failed with the same reason
    // (./workers/io-client.ts, contract 8) - there is no inline fallback to fall back to.
    //
    // Awaiting BEFORE `http.createServer` also means a deployment with a missing worker entry
    // never opens a socket it then has to close.
    const readiness = store.ioReady();

    if (readiness !== undefined) await readiness;

    // T15: one stream broker for this listener, plus the epoch/revision hub the dispatcher publishes
    // through. Building them binds nothing: no timers, no buffers, and no socket until a client
    // upgrades, so an API-only host is unchanged. The path FOLLOWS the REST mount (the same constant
    // the dispatcher is mounted on), so REST and WS can never end up under two different roots, and
    // the epoch is the hub's, so `welcome` and `X-Harness-Epoch` carry one value.
    const events = options.events ?? createHarnessEventHub();

    const stream =
        options.stream ??
        createHarnessStreamMount({
            path: `${STANDALONE_MOUNT}/stream`,
            sources: hubStreamSources(events, createStreamSources({ store, registry }))
        });

    // Every REST write published into the hub becomes exactly one stream fan-out.
    const detachStreamBridge = bridgeEventHub(events, stream.broker);

    // T28: when the host supplies settings without an advertised document, the document is
    // derived from those SAME settings, so `/config` can never report a different provider than
    // the one sessions and discovery actually dial. `hasApiKey` remains an advertisement only.
    const defaults =
        options.defaults ??
        (options.settings === undefined
            ? configuration.defaults
            : {
                  baseURL: serverSettings.baseURL,
                  model: serverSettings.model,
                  hasApiKey: serverSettings.apiKey.trim().length > 0
              });

    const harnessHandler = createHarnessHandler({
        store,
        defaults,
        // T28: the private channel — the real credential for this process (see above).
        settings: serverSettings,
        // T28: the SAME validated runtime the store enforces and `startHarnessServer().runtime`
        // reports. Without this the dispatcher re-parses the environment and can state a
        // different execution model than the sessions are actually running under.
        runtime,
        // T8 (AC4): the SAME resolved bounds the store's transport enforces, so the
        // number `GET /config` reports is the number a stalled provider will fail on.
        // Omitted it would re-parse the environment, which agrees today — but a host that
        // resolves them once through `loadConfiguration()` and a dispatcher that parses
        // separately is exactly the drift this option exists to forbid.
        providerTimeouts: configuration.providerTimeouts,
        registry,
        catalogue,
        // T15 integration point: the dispatcher and the store publish through THIS hub and THIS
        // broker, so a REST write's revision and the frame it causes share one epoch.
        stream,
        events
    });

    // Build the optional extension ONCE, around the ACTUAL dispatcher (not the Node handler and not
    // a fresh `createHarnessApi`), so a chat facade shares this listener's store, catalogue, epoch
    // and revision hub. A factory that throws aborts startup here, before `server.listen`, which is
    // the same fail-fast posture the boot/runtime resolution above already takes.
    const extendedHandler = options.requestHandler?.(harnessHandler.api);

    // Static root: the deployable UI build is owned by `@loadscript/harness`, so
    // this server no longer carries a default. `null` disables static serving
    // (used by tests); a host that wants one process to serve both the API and a
    // UI passes the built directory explicitly.
    const staticRoot =
        options.staticRoot === null ? undefined : options.staticRoot;
    const serveStatic = staticRoot === undefined ? undefined : createStaticHandler(staticRoot);

    const server = http.createServer((request, response) => {
        // OUTER CORS STAMP. Everything this listener can answer — harness JSON/SSE, the chat
        // extension, static files, the SPA fallback and the plain 404 — goes out through here,
        // so stamping first is what makes the policy apply to ALL paths on 5181/5182.
        // `./handler.ts` stamps again for direct callers; setting a header twice is harmless.
        applyCorsHeaders(response);

        // ANY OPTIONS is answered globally: a 204 with wildcard origin/PNA, the fixed method
        // union and a validated header echo. No runtime, extension or file lookup runs first.
        if (isCorsPreflight(request)) {
            answerCorsPreflight(request, response);
            return;
        }

        void (async () => {
            try {
                // Order is the contract: the canonical harness mount first (so an extension can
                // never shadow `/v1/harness`), then the host extension's own namespace, then
                // static assets and finally the 404.
                if (await harnessHandler(request, response)) return;
                if (extendedHandler !== undefined && (await extendedHandler(request, response))) return;
                if (serveStatic !== undefined && (await serveStatic(request, response))) return;
                sendNotFound(response);
            } catch (error) {
                sendFailure(response, error);
            }
        })();
    });

    // T15: the WebSocket upgrade rides the SAME listener as the REST mount (same host, same port,
    // same `/v1/harness` root). Without this listener Node destroys an upgrade socket, which is how
    // "the service has it, the standalone does not" would otherwise happen silently.
    const detachStream = stream.attach(server);

    const host = options.host ?? DEFAULT_HOST;
    const requestedPort = options.port ?? DEFAULT_PORT;

    await new Promise<void>((resolve, reject) => {
        const onError = (error: Error): void => {
            server.off('listening', onListening);
            reject(error);
        };
        const onListening = (): void => {
            server.off('error', onError);
            resolve();
        };

        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(requestedPort, host);
    });

    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : requestedPort;

    return {
        port,
        host,
        url: `http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`,
        store,
        runtime,
        ...(options.harness === undefined ? {} : { harnessConfiguration: options.harness }),
        stream,
        events,
        ...(persistence === undefined ? {} : { persistence }),
        // T7: the durable base itself (see `HarnessServer.knowledge`). Absent exactly when the
        // listener has no database root — the honest answer, and the one the `knowledge` tool
        // reports through `harness.knowledge`.
        ...(knowledge === undefined ? {} : { knowledge }),
        close: async (): Promise<void> => {
            // T15: stop the hub -> stream fan-out first, then close every live stream with 1001
            // (`going_away`, "host shutdown while background work drains") BEFORE the listener stops,
            // so a client sees an honest close code rather than a dropped socket. Detaching the
            // `upgrade` listener means a reused port can never resurrect a dead broker.
            detachStreamBridge();
            detachStream();
            stream.close(1001);

            // D4: `dispose()` queues the graceful document and FIRES the IO drain; awaiting
            // `drainIo()` here - the same cached promise - is what turns "the process may exit
            // now" into "the last document is on disk". A write that did not make it is reported
            // through `notePersistenceError` and carried in the summary, never thrown, so the
            // listener below is still closed.
            store.dispose();

            await store.drainIo('server close');

            server.closeAllConnections?.();

            await new Promise<void>((resolve, reject) => {
                server.close((error) => (error ? reject(error) : resolve()));
            });

            // T7: THE KNOWLEDGE BARRIER, LAST on purpose. The session document is already
            // durable and the listener no longer accepts a request, so this is the moment at
            // which nothing can still move an article — a flush earlier could be followed by a
            // late tool call and would report durability it did not deliver. The trailing
            // commit timer is `unref()`'d (./knowledge-file-store.ts), so a process that skips
            // this call may exit with an article still in memory; awaiting it here is what
            // makes "the server stopped" and "the base is on disk" the same fact.
            //
            // Reported, never thrown: the file layer puts a write failure IN the report
            // (`KnowledgeCommitReport.failure`) and keeps serving reads, and a shutdown that
            // failed to write a knowledge article must still close the process — the sessions
            // it drained above are already durable.
            //
            // `disposeHarnessKnowledge` then disposes this listener's store EXACTLY ONCE — no
            // session's `harness.dispose` may do it, because one session's teardown would
            // unsubscribe the base every other session is still writing (../harness.ts keeps the
            // matching note) — and evicts the root's entry so a listener restarted in this
            // process loads a fresh store from the same files instead of disposing a dead one.
            try {
                if (knowledge !== undefined) await knowledge.flush();

                await disposeHarnessKnowledge(root);
            } catch (error) {
                console.error(`[harness] the knowledge base could not be flushed on close: ${messageOf(error)}`);
            }
        }
    };
};
