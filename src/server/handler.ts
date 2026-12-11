// The Node adapter for the harness HTTP API.
//
// `createHarnessHandler` is transport-neutral at the domain level: routing and
// validation live in `src/server/api.ts`, and this file only translates Node's
// IncomingMessage/ServerResponse into that dispatcher and back. The standalone
// server (`src/server/start.ts`) and the Vite dev middleware share this adapter.
//
// ACCESS CONTROL: there is NO inbound Origin gate. Every origin is allowed on every path
// (explicit trusted-LAN/no-auth product decision), so the legacy `X-Harness-Client: ui` header
// gate, the shared Origin predicate and the allowlist/403 paths are all gone. Origin values —
// missing, `null`, malformed or repeated — are never parsed for server access.
//
// CORS ON THE STANDALONE MOUNT: the literal `Access-Control-Allow-Origin: *` (never a reflected
// Origin), `Access-Control-Allow-Private-Network: true`, the epoch/revision expose list and NO
// Allow-Credentials are stamped on the ServerResponse before `api(...)`, so they survive JSON
// errors and the shared SSE writer. Any OPTIONS preflight is answered 204 here before dispatch.
// These helpers live in `./cors.ts`; `./start.ts` applies the same headers to EVERY path
// (static/SPA/404 included) before this handler is even consulted, and `runHarnessSseStream`
// restamps them for a host that calls the exported writer directly.
//
// Cross-references:
//   - ./api.ts      — routes, validation, bootstrap document, error mapping
//   - ./service.ts  — the other adapter (`/v1/harness` on @underload/service), and the
//                     home of `createHarnessSseResponse`, the ONE SSE writer this
//                     adapter also uses (issue 0006; see `runHarnessSseStream` below)
//   - ./start.ts    — starts a real node:http server around this handler AND the stream upgrade
//   - ./stream/     — the update stream mounted at `${mount}/stream`

import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
// The `ReadableStream` this package builds is the Fetch API one (the DOM lib), while
// `Readable.fromWeb` is declared against `node:stream/web`; the two are the same runtime
// object under two declarations, so the bridge is typed with the Node spelling.
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import type { HarnessRegistry, ToolCatalogue } from './harnesses';
import type { HarnessIndex } from './protocol';
// T28: the credential-bearing settings type (`createHarnessApi({ settings })`).
import type { RunnerSettings } from './harnesses/types';
// T28: the resolved runtime block type (`createHarnessApi({ runtime })`).
import type { ProviderTimeoutConfiguration, ServerRuntimeConfiguration } from './config';
import { SessionStore } from './sessions';
import {
    createHarnessApi,
    HttpError,
    STANDALONE_MOUNT
} from './api';
import type { HarnessApi, HarnessApiResult } from './api';
import type { HarnessStreamMount } from './stream';
import type { HarnessEventHub } from './api-events';
// Issue 0006: the package's one SSE writer, shared with the service adapter. It lives in
// ./service.ts (where it was private until now) and is published from ./index.ts, so the
// frame contract, the preamble, the header set, the backpressure rule and the cancel->abort
// wiring exist once in the package instead of once per adapter.
import { createHarnessSseResponse } from './service';
// The ONE unrestricted CORS policy (./cors.ts): wildcard actual-response headers, PNA and
// the epoch/revision expose list, plus the global OPTIONS preflight answer.
import { answerCorsPreflight, applyCorsHeaders, isCorsPreflight } from './cors';

export type HarnessHandlerOptions = {
    store: SessionStore;
    // `defaults` comes from the environment; the store only needs the secret
    // settings it actually builds harnesses with.
    defaults: HarnessIndex['defaults'];
    // T28: the private, credential-bearing provider settings, forwarded to the dispatcher so a
    // provider call it makes itself (`POST /models`) authenticates with the REAL key instead of
    // the key-free `defaults` document. Never serialized on the wire.
    settings?: RunnerSettings;
    // The same registry the store resolves sessions through. Required: a handler
    // with its own default registry could create a harness that its store cannot
    // see, which would make POST /harnesses succeed and the session 404.
    registry: HarnessRegistry;
    // Built by the host AFTER it loads `.env` (see src/server/start.ts), so a search
    // key in the environment is captured here and not at import time. Omitting it
    // builds a catalogue now, which is still runtime — never module evaluation.
    catalogue?: ToolCatalogue;
    // T15: the stream mount this listener serves. It exists so the mount PATH and the honest
    // non-upgrade answer for `${mount}/stream` come from one place, and so the broker can be handed
    // to the dispatcher (see below) without the REST owner importing the stream module.
    stream?: HarnessStreamMount;
    // T28: the RESOLVED deployment runtime block, forwarded to the dispatcher so `/config`
    // reports exactly what the store enforces. Omitting it leaves api.ts's documented fallback
    // (a fresh `loadRuntimeConfiguration()`), which is a second environment parse and can
    // disagree with a host that passed explicit `options.runtime` overrides.
    runtime?: ServerRuntimeConfiguration;
    // T8 (AC4): the resolved provider time bounds, forwarded unchanged to the dispatcher
    // so `GET /config` reports the bounds this process actually enforces. Absent leaves
    // api.ts's fallback (its own `loadProviderTimeoutConfiguration()`), which agrees today
    // but is a second parse of the same environment.
    providerTimeouts?: ProviderTimeoutConfiguration;
    // T13's epoch/revision hub. Forwarded to the dispatcher, whose `api.epoch` is the value the
    // stream's `welcome` carries — one process, one epoch, two transports.
    events?: HarnessEventHub;
};

export type HarnessHandler = (request: IncomingMessage, response: ServerResponse) => Promise<boolean>;

// The Node adapter is still callable exactly like before; the extra `api` member is the
// dispatcher THIS handler answers through, exposed so a host can mount a second HTTP
// namespace (the @underload/chat facade) over the same store, registry and event hub
// instead of constructing a second, divergent dispatcher. Additive: every existing caller
// that types the result as `HarnessHandler` keeps compiling and behaving identically.
export type HarnessHandlerWithApi = HarnessHandler & {
    readonly api: HarnessApi;
};

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

// The contract requires the epoch (and, where one exists, the revision) on EVERY response, and the
// dispatcher states those values on the result's `headers` map — the adapter is the only thing that
// can put them on the wire, because the dispatcher never sees a response object.
export const sendJson = (
    response: ServerResponse,
    status: number,
    body: unknown,
    headers?: Record<string, string>
): void => {
    if (response.headersSent) {
        response.end();
        return;
    }

    response.statusCode = status;
    response.setHeader('Content-Type', 'application/json; charset=utf-8');

    for (const [name, value] of Object.entries(headers ?? {})) response.setHeader(name, value);

    response.end(JSON.stringify(body));
};

// Read a JSON body while STREAMING. There is no byte-size bound: every chunk the
// client sends is buffered and the payload is parsed once the stream ends. The
// same rule is applied by service.ts, so the two mounts agree.
//
// EXPORTED (additive): the standalone chat facade reuses this reader so its raw body
// policy — including the explicit 400 for malformed JSON — cannot drift from the harness mount.
export const readJson = <T>(request: IncomingMessage): Promise<T> =>
    new Promise<T>((resolve, reject) => {
        const chunks: Buffer[] = [];
        let settled = false;

        request.on('data', (chunk: Buffer) => {
            if (settled) return;

            chunks.push(chunk);
        });

        request.on('end', () => {
            if (settled) return;
            settled = true;

            if (chunks.length === 0) {
                resolve({} as T);
                return;
            }

            try {
                resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as T);
            } catch {
                reject(new HttpError(400, 'The request body must be valid JSON.'));
            }
        });

        request.on('error', (error) => {
            if (settled) return;
            settled = true;
            reject(error);
        });
    });

// Issue 0006: this file used to hold the package's SECOND, independent SSE writer — its own
// `data: <json>\n\n` literal, its own `: connected\n\n` preamble, its own `X-Accel-Buffering`,
// its own cancel->abort wiring, all written before the service adapter existed. Both copies
// are now one: the Node adapter consumes `createHarnessSseResponse` (./service.ts, published
// from `@underload/harness/server`) and pipes that Response's body onto the `ServerResponse`,
// so the frame contract, the preamble, the header set, the backpressure rule and the abort
// wiring have exactly one implementation in the package.
//
// The bridge is `Readable.fromWeb` + `pipe`: `pipe` only pulls while the socket has drained,
// which is what keeps the writer's `desiredSize` backpressure rule meaningful on a Node
// listener, and destroying the bridge (the `finally` below) cancels the web ReadableStream —
// the writer's own `cancel()` -> abort path. One honest difference from the deleted copy:
// header NAMES reach the wire lower-cased, because `Response.headers` normalises them; HTTP
// header names are case-insensitive (RFC 9110 §5.1) and every value is unchanged.
//
// Exported, and therefore published by the `./server` barrel, because a host that owns its own
// Node listener can now serve harness SSE without writing a writer of its own.
//
// HTTP headers are sent only after the dispatcher has validated the request (the caller awaits
// `api(...)` first), so a busy or unknown session still answers with JSON.
export const runHarnessSseStream = async (
    result: Extract<HarnessApiResult, { kind: 'stream' }>,
    request: IncomingMessage,
    response: ServerResponse
): Promise<void> => {
    // One abort source for both directions, exactly as the deleted copy had it: a
    // disconnected socket cancels the run, and a completed run leaves a harmless abort
    // after the response ends.
    //
    // R4: this signal means different things per route and the dispatcher decides.
    // POST /messages treats it as "abort the run" (legacy); GET /sessions/:id/events
    // treats it as "unsubscribe only" — a queued task keeps running server-side, so the
    // watch handler must simply return (see api.ts watchSessionRoute).
    const controller = new AbortController();
    const abort = (): void => controller.abort();

    response.on('close', abort);
    request.on('error', abort);

    // Restamp the unrestricted policy here as well as in the dispatch path: a host that
    // imports this exported bridge directly (without `createHarnessHandler`/`startHarnessServer`)
    // must still get wildcard CORS/PNA on the SSE response.
    applyCorsHeaders(response);

    // Build the canonical response — status, the four headers, the preamble and every frame
    // come from the shared writer, not from this adapter.
    const sse = createHarnessSseResponse(result.start, controller.signal);

    response.statusCode = sse.status;

    for (const [name, value] of sse.headers) response.setHeader(name, value);

    response.flushHeaders();

    // `sse.body` is never null: the writer always constructs the Response around a stream.
    const readable = Readable.fromWeb(sse.body as unknown as NodeReadableStream<Uint8Array>);

    try {
        // Settles on the FIRST of: the run finished and the bridge ended, the socket died and
        // the response closed, or the bridge failed. All three mean "this request is over";
        // the cleanup below is what actually releases the run.
        await new Promise<void>((resolve) => {
            readable.once('error', resolve);
            readable.once('close', resolve);
            response.once('close', resolve);

            readable.pipe(response);
        });
    } finally {
        // Destroying the bridge cancels the web stream, which is the writer's `cancel()` ->
        // abort path: a run still streaming after a client disconnect stops here instead of
        // writing into a dead socket.
        if (!readable.destroyed) readable.destroy();

        response.off('close', abort);
        request.off('error', abort);

        if (!response.writableEnded) response.end();
    }
};

export const createHarnessHandler = ({
    store,
    defaults,
    settings,
    runtime,
    providerTimeouts,
    registry,
    catalogue,
    stream,
    events
}: HarnessHandlerOptions): HarnessHandlerWithApi => {
    // One dispatcher per handler: the catalogue snapshot (and therefore any
    // credential tool) is fixed for the handler's lifetime, exactly like before.
    //
    // T15 integration point: `stream` and `events` are forwarded through a SPREAD, so the call
    // compiles against whichever revision of `HarnessApiOptions` is current (the REST owner added
    // `events`; `stream` is forwarded for the frame fan-out) without this adapter ever importing the
    // store's internals.
    const api = createHarnessApi({
        store,
        defaults,
        // T28: forward the private credential channel unchanged (absent stays absent, so a
        // key-less host keeps declaring whatever `defaults` says).
        ...(settings === undefined ? {} : { settings }),
        // T28: forward the RESOLVED runtime so the reported block and the enforced one are the
        // same object (see the option comment above).
        ...(runtime === undefined ? {} : { runtime }),
        // T8: forward the RESOLVED bounds for the same reason (absent stays absent, so the
        // dispatcher's documented fallback still applies to a host that has none).
        ...(providerTimeouts === undefined ? {} : { providerTimeouts }),
        registry,
        ...(catalogue === undefined ? {} : { catalogue }),
        ...(stream === undefined ? {} : { stream }),
        ...(events === undefined ? {} : { events })
    } as Parameters<typeof createHarnessApi>[0]);

    // The upgrade lives on the `upgrade` event (`./start.ts` attaches it), so a plain HTTP request
    // for this path is a client that forgot the handshake. Answering honestly here is also what
    // keeps a `GET /v1/harness/stream` from 404ing into an unrelated static fallback.
    const streamPath = `${STANDALONE_MOUNT}/stream`;

    // Named (not returned inline) so the dispatcher can be attached to the SAME callable:
    // `HarnessHandlerWithApi` is the handler plus the `api` property, never a wrapper object.
    const handler: HarnessHandler = async (request, response): Promise<boolean> => {
        const rawUrl = request.url ?? '/';
        const url = new URL(rawUrl, 'http://localhost');

        // The static handler owns everything outside the API mount.
        if (!url.pathname.startsWith(STANDALONE_MOUNT)) return false;

        // Unrestricted CORS boundary — API routes only here; `./start.ts` stamps the outer
        // listener so static/SPA/404 get the same headers. Applying before the stream-path
        // answer and every dispatcher call is what makes the headers survive JSON errors and
        // the SSE writer.
        applyCorsHeaders(response);

        // Any OPTIONS is a preflight answered before dispatch; no Origin is consulted.
        if (isCorsPreflight(request)) {
            answerCorsPreflight(request, response);
            return true;
        }

        try {
            if (url.pathname === streamPath) {
                throw new HttpError(
                    400,
                    `GET ${streamPath} is a WebSocket upgrade: send Upgrade: websocket and Connection: Upgrade.`
                );
            }

            const result = await api({
                method: request.method ?? 'GET',
                pathname: url.pathname,
                mount: STANDALONE_MOUNT,
                // T18: the query string MUST reach the dispatcher, or every paging and filter
                // parameter (`limit`, `cursor`, `q`, `since`) is silently dropped and a bounded page
                // degrades to the default while the client believes it asked for another size.
                searchParams: url.searchParams,
                readBody: () => readJson(request)
            });

            if (result.kind === 'json') {
                sendJson(response, result.status, result.body, result.headers);
                return true;
            }

            await runHarnessSseStream(result, request, response);
            return true;
        } catch (error) {
            if (response.headersSent) {
                // Headers mean an SSE stream is open; the only honest action left
                // is to drop the connection.
                response.destroy();
                return true;
            }

            const status = error instanceof HttpError ? error.status : 500;
            sendJson(response, status, { error: { message: messageOf(error) } });
            return true;
        }
    };

    // ONE callable carrying both halves: callers keep invoking it as the Node handler, and a host
    // extension (chat facade) reads `.api` to route `/v1/chat-assistant` through this exact
    // dispatcher — same store, registry, catalogue, epoch and revisions, no second construction.
    return Object.assign(handler, { api });
};
