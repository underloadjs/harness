// T5 (R2/R3) — the plugin settings REST contract, the live-provider wiring, and durability.
//
// WHAT THIS FILE PROVES (one block per acceptance criterion):
//   1. LIST      - `GET /v1/harness/plugins` answers EVERY built-in the manifest ships, in
//                  manifest order, with their declared settings + defaults, effective
//                  `values`, and `builtin: true`. Paging and `q` behave like every other
//                  collection in this contract.
//   2. WRITE     - `PATCH /v1/harness/plugins/{plugin_id}` validates against the plugin's own
//                  descriptor, answers the updated row, bumps the collection revision, and is
//                  durable BEFORE the response.
//   3. REFUSALS  - unknown plugin => 404; unknown key, wrong type, out-of-range, empty patch,
//                  and an unknown body field => 400 with the exact message; a method the path
//                  does not declare => 405 naming what it does.
//   4. LIVE      - the provider `SessionStore.buildHarness` handed the preset is THAT SESSION's
//                  own provider object (R4: one settings store per session, seeded from this
//                  process/template store at creation, ./sessions.ts `create`), and a plugin's
//                  `api.settings.number('contextLimit')` inside an EXISTING session's harness
//                  returns the new value on its very next turn - same harness object, no
//                  rebuild - when the write is SESSION-SCOPED (`store.updateSessionPluginSettings`,
//                  the store twin of `PATCH /sessions/{id}/plugins/{plugin_id}` whose REST shape
//                  ./session-plugins-api.test.ts owns). A TEMPLATE write reaches an existing
//                  session's plugin by NOTHING; it moves only the store a session created AFTER
//                  it is seeded from - pinned by the companion case in the R2 block below.
//   5. DURABLE   - the persisted header document (`index.json`) carries the override and
//                  nothing else, and a fresh runtime on
//                  the same root boots with it (both through `GET /plugins` and through the
//                  provider a new session would read). A deployment that never edited anything
//                  writes no `pluginSettings` field at all.
//
// Determinism: every status, key list, and value below is an EXACT assertion. The harness is
// scripted (no provider, no network), and the search-key stubs keep the toolbox's
// environment-backed rows deterministic regardless of the machine running the suite.
//
// Cross-references:
//   - ./plugins.ts                    — the store these routes read and write
//   - ./sessions.ts                   — `buildHarness` (the report), `updatePluginSettings`
//                                       (TEMPLATE scope) and `updateSessionPluginSettings`
//                                       (ONE session's store, the R4 scope)
//   - ./session-plugins-api.test.ts    — the session-scoped routes on the same probe
//   - ./harnesses/toolbox.ts          — the factory that forwards it into `harness()`
//   - ../plugins/context-compaction.plugin.ts — the settings the acceptance criteria name
//   - ./api.ts                        — `getPlugins` / `patchPlugin` and the route table
import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
// v2 layout readers/writers (./persistence-test-helpers.ts): the header document plus the shard
// each field belongs to, reassembled into the one-document view these pins state.
import { readPersistedDocument, writePersistedDocument } from './persistence-test-helpers';
import { fileURLToPath } from 'node:url';

import { agent, harness } from '../engine/harness';
import type { HarnessStream, HarnessStreamEvent } from '../engine/harness';
import { BUILTIN_PLUGINS, BUILTIN_PLUGIN_DESCRIPTORS } from '../engine/plugin/manifest';
// The prompt constant, so the projected value below is a real string rather than
// `COMPACTION.systemPrompt`: read from the descriptor, a MISSING field would become
// `system_prompt: undefined`, which `toEqual` treats as absent and the assertion would
// pass vacuously. This spelling fails loudly if the field or the projection goes away.
import { COMPACTION_INSTRUCTION } from '../engine/plugins/context-compaction.plugin';
import { createPluginSettingsView } from '../engine/plugin/settings';
import type { HarnessPluginApi, HarnessPluginMetadata } from '../engine/types';
import { createHarnessRegistry, createToolboxHarness } from './harnesses';
import type { HarnessPreset, HarnessPresetReport, RunnerSettings } from './harnesses/types';
import { createHarnessRuntime } from './runtime';
import type { HarnessRuntime, HarnessRuntimeOptions } from './runtime';
import type { HarnessApiRequest, HarnessApiResult } from './api';
import { HARNESS_EPOCH_HEADER, HARNESS_REVISION_HEADER } from '../engine/shared/harness-api';

const MOUNT = '/v1/harness';

const SETTINGS: RunnerSettings = {
    baseURL: 'http://provider.test/v1',
    apiKey: 'server-secret',
    model: 'demo-model'
};

const DEFAULTS = { baseURL: 'http://provider.test/v1', model: 'demo-model', hasApiKey: true };

// The shipped descriptors, read from the generated manifest rather than retyped: the plugin
// file is the single owner of its own metadata, so a row that echoed prose typed here would
// drift the moment the plugin changed. Every NUMBER (default/min/step) and every identity field
// IS hardcoded below, because those are the contract this route exposes.
const ASYNC_PING = BUILTIN_PLUGIN_DESCRIPTORS.find((entry) => entry.name === 'async-ping') as HarnessPluginMetadata;
const COMPACTION = BUILTIN_PLUGIN_DESCRIPTORS.find(
    (entry) => entry.name === 'context-compaction'
) as HarnessPluginMetadata;
// The third built-in (R5, `src/plugins/context-trimmer.plugin.ts`). Its metadata is owned by
// the plugin file and mirrored here through the manifest, exactly like the two above, so a
// wording change in the plugin cannot silently break this contract test.
const TRIMMER = BUILTIN_PLUGIN_DESCRIPTORS.find(
    (entry) => entry.name === 'context-trimmer'
) as HarnessPluginMetadata;
// The manifest scan order (path ascending), written ONCE here as a literal and asserted
// against the route, the toolbox factory and the row list alike. It is an exact pin, not a
// derivation: a re-ordered or renamed built-in fails these assertions, and the pane renders
// this order as-is.
const CATALOGUE = ['async-ping', 'context-compaction', 'context-trimmer'];

// ---------------------------------------------------------------------------
// Scratch root: the workspace `Temp/` (repo policy: throwaway work lives in the repo-root
// `Temp/`, never in OS temp), the package's `Temp/` as the standalone-checkout fallback.
// Same ancestor rule `src/server/api.test.ts` uses: the workspace root is the directory that
// carries `AGENTS.md` AND a `package.json` whose `workspaces` cover this package.
// ---------------------------------------------------------------------------

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

const findWorkspaceRoot = (from: string): string | undefined => {
    let current = resolve(from);

    for (let depth = 0; depth < 8; depth += 1) {
        const parent = dirname(current);

        if (parent === current) return undefined;

        if (existsSync(join(parent, 'AGENTS.md')) && existsSync(join(parent, 'package.json'))) return parent;

        current = parent;
    }

    return undefined;
};

const WORKSPACE_ROOT = findWorkspaceRoot(PACKAGE_ROOT) ?? PACKAGE_ROOT;
const SCRATCH_ROOT = join(WORKSPACE_ROOT, 'Temp', 'T5');

// ---------------------------------------------------------------------------
// One scratch database per durability test, under the repo's scratch root
// (AGENTS.md: throwaway work lives in `Temp/`, never in OS temp). Module-scoped
// because BOTH durability describes need it — the declared-key round trip and the
// R2 reserved-`enabled` round trip read and hand-edit the same persisted shards.
// ---------------------------------------------------------------------------

const roots: string[] = [];

const fixture = async (): Promise<string> => {
    await mkdir(join(WORKSPACE_ROOT, 'Temp'), { recursive: true });
    await mkdir(SCRATCH_ROOT, { recursive: true });

    const root = await mkdtemp(join(SCRATCH_ROOT, 'plugins-'));

    roots.push(root);

    return root;
};

// v2 layout: this suite pins the document HEADER (`pluginSettings`) AND one session field
// (`pluginDiagnostics`), so `documentOf` reassembles the shards into the one-document view the
// assertions were written against, and `writeDocument` fans a hand-edited document back out to
// the shard each field belongs to (the header for the settings block, `sessions/<id>/session.json`
// for a session field). Expected values are unchanged; only the file layout moved.
const documentOf = (root: string): Record<string, any> => readPersistedDocument(root);

const writeDocument = async (root: string, document: unknown): Promise<void> => {
    writePersistedDocument(root, document as Record<string, any>);
};

afterEach(async () => {
    for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// The scripted probe harness
// ---------------------------------------------------------------------------

const scripted = (turns: HarnessStreamEvent[][]): HarnessStream => {
    let index = 0;

    return async function* stream() {
        const frames = turns[index] ?? turns[turns.length - 1];

        index += 1;

        for (const frame of frames) yield frame;
    };
};

const answer = (text: string): HarnessStreamEvent[] => [
    { type: 'text', delta: text },
    { type: 'done', stopReason: 'stop', toolCalls: [] }
];

// What the probe plugin read for `contextLimit`, once per model request. A `turn.before` hook is
// the exact moment a real compaction plugin decides whether to compact, so this array IS the
// acceptance criterion: turn 1 saw the default, turn 2 saw the operator's value.
let probeReads: number[] = [];

// The probe REPLACES the shipped `context-compaction` plugin (same name = one entry, per
// ../plugin/host.ts precedence) while keeping its declared metadata, so `api.settings` resolves
// the same key, the same default, and the same bounds the real plugin publishes.
//
// `probeThrows` is the T1.5 sink switch: a handler that THROWS is the framework's fail-open case,
// where the run must still answer AND the host must still be told. The throw happens AFTER the
// settings read, so every existing `probeReads` assertion below keeps its exact expected array —
// the failure is added to the same moment, never moved out of it.
let probeThrows = false;

// The other half of the diagnostic channel: a plugin speaking for ITSELF (`api.report.diagnostic`,
// compaction T4.5) rather than failing. It is the case the server log must NOT print — a policy
// report is what the plugin DECIDED, and a pass per turn would drown the failures this whole
// surface exists to make visible — while still belonging on the session.
let probeReportsPolicy = false;

const probePlugin = {
    name: 'context-compaction',
    metadata: COMPACTION,
    setup: (api: HarnessPluginApi) => {
        api.on('turn.before', () => {
            probeReads.push(api.settings.number('contextLimit'));

            if (probeReportsPolicy) {
                api.report.diagnostic({
                    message: 'withheld 1 superseded tool failure unit',
                    data: { units: ['msg-2'], savedTokens: 24 }
                });
            }

            if (probeThrows) throw new Error('the probe policy could not read the transcript');
        });
    }
};

// The reports `SessionStore.buildHarness` passed, one per harness this store built.
let builtReports: (HarnessPresetReport | undefined)[] = [];

const probePreset = (): HarnessPreset => ({
    name: 'probe',
    title: 'Probe',
    description: 'Scripted plugin-settings probe preset.',
    requiresEndpoint: false,
    // THE RANK PAIR (clean break): `entry` names the routing agent and `ranks` states its
    // authority. One member, one rank states directly what the retired `subagents: []`
    // claimed by absence, and this build REFUSES the old pair at load (./persistence.ts).
    entry: 'probe',
    ranks: { probe: 'A' },
    agents: ['probe'],
    tools: [],
    builtin: true,
    editable: true,
    // The same shape `createToolboxHarness` uses: the persistence observer rides in `report`,
    // and `pluginSettings` is forwarded from the report into the harness configuration.
    create: (settings, progress, report) => {
        builtReports.push(report);

        return harness({
            agents: {
                probe: agent({
                    model: settings.model,
                    instruction: 'Scripted settings probe agent.',
                    stream: scripted([answer('first'), answer('second'), answer('third')])
                })
            },
            entry: 'probe',
            ranks: { probe: 'A' },
            presets: false,
            report: {
                progress,
                ...(report?.stateChange === undefined ? {} : { stateChange: report.stateChange }),
                // The T1.5 sink the shipped factories forward (./harnesses/toolbox.ts). This fixture
                // exists to be shaped exactly like a production harness, and as of T4 a production
                // harness HAS a diagnostic sink — so the assertion below about what the store
                // receives is only meaningful if the forwarding is here too.
                ...(report?.diagnostic === undefined ? {} : { diagnostic: report.diagnostic })
            },
            ...(report?.pluginSettings === undefined ? {} : { pluginSettings: report.pluginSettings }),
            plugins: [probePlugin]
        });
    }
});

// ---------------------------------------------------------------------------
// Runtime + dispatcher helpers
// ---------------------------------------------------------------------------

const stubSearchKeys = (): void => {
    vi.stubEnv('EXA_API_KEY', '');
    vi.stubEnv('TAVILY_API_KEY', '');
    vi.stubEnv('LINKUP_API_KEY', '');
};

const createRuntime = (options: Partial<HarnessRuntimeOptions> = {}): HarnessRuntime => {
    stubSearchKeys();
    builtReports = [];
    probeReads = [];
    // The diagnostic switches are per-scenario on purpose: a test that leaves one set must not
    // make an unrelated settings case below report a failure that never happened.
    probeThrows = false;
    probeReportsPolicy = false;

    return createHarnessRuntime({
        settings: SETTINGS,
        defaults: DEFAULTS,
        registry: createHarnessRegistry([probePreset()]),
        // R-boot: the server boot no longer applies the shipped plugins (or their `/plugins`
        // rows) implicitly. This suite is ABOUT those rows and the live settings gate, so it
        // provisions the exact shipped executable set — the same explicit choice a host makes.
        harness: { plugins: BUILTIN_PLUGINS },
        loadEnvironment: false,
        ...options
    });
};

type CallResult = { status: number; body: Record<string, any>; headers: Record<string, string | undefined> };

const call = async (
    runtime: HarnessRuntime,
    method: string,
    pathname: string,
    body: unknown = {},
    search?: string
): Promise<CallResult> => {
    const result: HarnessApiResult = await runtime.api({
        method,
        pathname,
        mount: MOUNT,
        ...(search === undefined ? {} : { searchParams: search }),
        readBody: async <T,>() => body as T
    } as HarnessApiRequest);

    if (result.kind !== 'json') throw new Error(`Expected a JSON result, got ${result.kind}.`);

    return {
        status: result.status,
        body: result.body as Record<string, any>,
        headers: result.headers ?? {}
    };
};

/** One `POST /sessions` and its created session id. */
const createSession = async (runtime: HarnessRuntime): Promise<string> => {
    const created = await call(runtime, 'POST', `${MOUNT}/sessions`, { harness: 'probe' });

    expect(created.status).toBe(201);

    return created.body.session.id as string;
};

const patchSettings = (runtime: HarnessRuntime, plugin: string, settings: unknown): Promise<CallResult> =>
    call(runtime, 'PATCH', `${MOUNT}/plugins/${plugin}`, { settings });

const pluginsOf = (runtime: HarnessRuntime) => runtime.store.pluginSettings;

afterEach(() => {
    vi.unstubAllEnvs();
});

describe('GET /v1/harness/plugins', () => {
    it('lists every built-in with their declared settings, defaults, and effective values', async () => {
        const runtime = createRuntime();
        const page = await call(runtime, 'GET', `${MOUNT}/plugins`);

        expect(page.status).toBe(200);
        expect(Object.keys(page.body).sort()).toEqual(['items', 'limit', 'next_cursor', 'observed_at', 'revision']);

        // A three-entry catalogue fits one default page, so the cursor ends the collection.
        expect(page.body.limit).toBe(3);
        expect(page.body.next_cursor).toBeNull();

        // An untouched runtime has a collection revision of 0 ("never changed"), exactly like
        // every other collection before its first write. The header carries only the epoch: a
        // LIST read is not one resource instance, so `json()` gets no revision argument (the
        // same rule `GET /harnesses` follows, ./api.ts `getHarnesses`). The figure rides in
        // `body.revision`.
        expect(page.body.revision).toBe(0);
        expect(page.headers).toEqual({ [HARNESS_EPOCH_HEADER]: runtime.events.epoch });

        // Manifest order (scan order, path ascending), pinned because the pane renders it as-is.
        expect(page.body.items.map((row: { name: string }) => row.name)).toEqual(CATALOGUE);

        // The full row key set (the closed `PluginSummary` object). A plugin that declares no
        // description/version/tags/hooks would omit those keys, and all three shipped plugins
        // declare all four, so the set below IS what the shipped catalogue answers.
        expect(Object.keys(page.body.items[0]).sort()).toEqual([
            'builtin',
            'description',
            'enabled',
            'hooks',
            'name',
            'settings',
            'tags',
            'title',
            'values',
            'version'
        ]);

        // `hooks` and `tags` are read from the descriptor rather than retyped here: the plugin
        // file owns its declared metadata (that is why the manifest is generated), and the R4/R3
        // plugin work is changing exactly those lists. Everything the ROUTE owns - identity,
        // `builtin`, the settings descriptors, and the effective values - is a literal below.
        expect(page.body.items[0]).toEqual({
            name: 'async-ping',
            title: 'Background Ping',
            description: ASYNC_PING.description,
            version: '1.0.0',
            tags: ['background', 'async', 'lifecycle'],
            hooks: ASYNC_PING.hooks,
            builtin: true,
            // R2: the reserved switch, reported on EVERY row — including async-ping, which
            // declares no `enabled` setting of its own. Default on, and NOT part of `values`
            // (that map stays the projection of the DECLARED keys only).
            enabled: true,
            settings: [
                {
                    key: 'intervalMs',
                    label: 'Ping interval (ms)',
                    type: 'number',
                    default: 600000,
                    min: 1000,
                    step: 1000,
                    description: ASYNC_PING.settings?.[0].description
                }
            ],
            values: { intervalMs: 600000 }
        });

        expect(page.body.items[1]).toEqual({
            name: 'context-compaction',
            title: 'Context Compaction',
            description: COMPACTION.description,
            // The prompt the details panel shows, projected to the contract's snake_case
            // spelling (../harness-server.swagger.yaml `PluginSummary.system_prompt`).
            // The other two rows declare no prompt and emit no such key: async-ping's
            // key-set assertion above and context-trimmer's own deep-equal below are what
            // pin that absence, so adding the field cannot widen the other rows.
            system_prompt: COMPACTION_INSTRUCTION,
            version: '1.0.0',
            tags: ['context', 'compaction', 'lifecycle'],
            hooks: COMPACTION.hooks,
            builtin: true,
            // R2: same reserved switch; context-compaction DECLARES this key, so the row
            // field and `values.enabled` are one stored value read two ways.
            enabled: true,
            // The 2026-11-12 settings-pane cleanup: NO compaction descriptor declares a
            // `description` any more, so none is listed here AT ALL. This file used to read the
            // value back off the descriptor (`description: COMPACTION.settings?.[0].description`),
            // which became `undefined` the moment the prose was deleted — and `toEqual` treats an
            // absent key and an `undefined`-valued one as the same thing, so that spelling passed
            // whether or not a paragraph came back. Naming no key makes the deep-equal below a
            // real pin: a reintroduced description reaches the row as a string and fails it. The
            // stricter "not even an `undefined` value" form is asserted once, after the row.
            settings: [
                {
                    key: 'contextLimit',
                    label: 'Context limit (tokens)',
                    type: 'number',
                    default: 200000,
                    min: 1000,
                    step: 1000
                },
                // R4 added this BEFORE `enabled` (declared order is the row order the pane
                // renders, so both position and value are pinned): the per-model JSON
                // override map.
                {
                    key: 'modelLimits',
                    label: 'Per-model limits (JSON)',
                    type: 'string',
                    default: '{}'
                },
                // The headroom row (2026-11-17), filed directly under the entry it reads: the
                // buffer only ever comes off a ceiling that a DECLARED model window makes
                // binding, so an operator budget (`contextLimit`, `modelLimits[...].limit`)
                // is still the one-number firing point of the 2026-11-10 ruling, and only a
                // model fact gets leeway. `max: 0.5` is the plugin's own half-window cap,
                // restated at the write edge so the pane cannot accept a value the runtime
                // would silently clamp; `0` is the documented opt-out. Like every other
                // compaction row it declares NO help paragraph (pinned by the loop below).
                {
                    key: 'headroomRatio',
                    label: 'Headroom before a declared window (ratio)',
                    type: 'number',
                    default: 0.15,
                    min: 0,
                    max: 0.5,
                    step: 0.01
                },
                {
                    key: 'enabled',
                    label: 'Compact conversations',
                    type: 'boolean',
                    default: true
                },
                {
                    key: 'minTokens',
                    label: 'Minimum saving per pass (tokens)',
                    type: 'number',
                    default: 200,
                    min: 0,
                    step: 50
                },
                {
                    key: 'safetyTurns',
                    label: 'Recent units to protect',
                    type: 'number',
                    default: 6,
                    min: 0,
                    step: 1
                },
                {
                    key: 'mode',
                    label: 'Compaction mode',
                    type: 'string',
                    default: 'summarize'
                }
            ],
            values: {
                contextLimit: 200000,
                modelLimits: '{}',
                headroomRatio: 0.15,
                enabled: true,
                minTokens: 200,
                safetyTurns: 6,
                mode: 'summarize'
            }
        });

        // The STRICT half of the same "no help paragraph" rule. `toEqual` treats an absent key
        // and an `undefined`-valued one as equal, so the deep-equal above would still pass a row
        // whose descriptors carry `description: undefined`. Stated once, key by key, through the
        // route that publishes them (src/server/api.ts `pluginSettingOf` omits the key rather
        // than emitting null); src/plugin/context-compaction.test.ts pins the same absence on
        // the descriptor objects themselves.
        for (const setting of page.body.items[1].settings) {
            expect(setting).not.toHaveProperty('description');
            // THE "PURELY ADDITIVE" HALF OF R1/R2. A plugin that declares no grouping must keep the
            // exact wire key set it had before `group`/`parentKey` existed — `pluginSettingOf`
            // (src/server/api.ts) emits each field only when the descriptor carries it, and an
            // explicit `undefined` on the wire would be a new key for a client to trip over
            // (`toEqual` alone cannot see the difference, which is why it is asserted structurally).
            expect(setting).not.toHaveProperty('group');
            expect(setting).not.toHaveProperty('parentKey');
        }

        // The third row: `context-trimmer` (R5, and the 2026-11-13 three-option clean-up). Same
        // closed key set, and `values` is the projection of ITS declared keys — which is the whole
        // switch surface, seventeen keys: `enabled`, three toggle+horizon pairs, two whole-unit rules
        // with their own horizon, the two string tiers and the three economy numbers — and still leaks
        // nothing from the other two plugins.
        expect(page.body.items[2]).toEqual({
            name: 'context-trimmer',
            title: 'Context Trimmer',
            description: TRIMMER.description,
            version: '1.0.0',
            tags: ['context', 'trimming', 'lifecycle'],
            hooks: TRIMMER.hooks,
            builtin: true,
            // Same reserved-switch rule as compaction: the plugin DECLARES `enabled`, so the row
            // field and `values.enabled` are one stored value read two ways.
            enabled: true,
            // Declared order is the row order the pane renders — and since the 2026-11-13 grouping,
            // the row order of its CATEGORIES: a policy toggle opens a section (`group`) and the
            // fields nested under it follow it (`parentKey`), so a flat list that silently lost
            // either field would still return 200 and render a wall of controls. EVERY number
            // publishes its bounds: the PATCH edge only refuses an out-of-range value the plugin
            // published a bound for, so a missing `max` is a hole in the write edge (T3b). The rows
            // that still carry a hint mirror the plugin's own declared copy (`TRIMMER.settings`),
            // and the eight that no longer declare one carry NO `description` key here — the loops
            // after this assertion are what pin both splits, because `toEqual` alone cannot.
            settings: [
                {
                    key: 'enabled',
                    label: 'Context trimming',
                    type: 'boolean',
                    default: true,
                    description: TRIMMER.settings?.find((setting) => setting.key === 'enabled')?.description
                },
                // The 2026-11-13 grouping (R1/R2): `group` and `parentKey` are part of the wire row
                // the Plugins pane draws its sections from — `group.title` is the heading text and
                // `parentKey` is the checkbox that reveals the row. Asserted as LITERAL expected
                // values, not off `TRIMMER.settings`, because the projection (src/server/api.ts
                // `pluginSettingOf`) is what this file owns: a row that dropped the field, or
                // projected the wrong section, has to fail here rather than in the pane.
                {
                    key: 'trimInvalidTools',
                    label: 'Automatic Trim Invalid Tools',
                    type: 'boolean',
                    default: true,
                    description: TRIMMER.settings?.find((setting) => setting.key === 'trimInvalidTools')?.description,
                    group: { id: 'invalid-tools', title: 'Invalid Tools' }
                },
                {
                    key: 'invalidToolTurns',
                    label: 'Invalid tools · trim after (tool turns)',
                    type: 'number',
                    default: 2,
                    min: 0,
                    max: 4096,
                    step: 1,
                    description: TRIMMER.settings?.find((setting) => setting.key === 'invalidToolTurns')?.description,
                    group: { id: 'invalid-tools', title: 'Invalid Tools' },
                    parentKey: 'trimInvalidTools'
                },
                {
                    key: 'invalidOutcomes',
                    label: 'Outcomes that count as invalid',
                    type: 'string',
                    default: 'failed,rejected',
                    description: TRIMMER.settings?.find((setting) => setting.key === 'invalidOutcomes')?.description,
                    group: { id: 'invalid-tools', title: 'Invalid Tools' },
                    parentKey: 'trimInvalidTools'
                },
                {
                    key: 'trimThoughts',
                    label: 'Automatic Trim Thoughts',
                    type: 'boolean',
                    default: true,
                    group: { id: 'chain-of-thoughts', title: 'Chain of Thoughts' }
                },
                {
                    key: 'thoughtTurns',
                    label: 'Thoughts · trim after (model steps)',
                    type: 'number',
                    default: 2,
                    min: 0,
                    max: 4096,
                    step: 1,
                    // Literal, not read back from the plugin: the copy the operator reads in the pane IS
                    // the contract, and it names the unit the horizon counts.
                    description: 'Protects the newest N model steps; the newest step always travels.',
                    group: { id: 'chain-of-thoughts', title: 'Chain of Thoughts' },
                    parentKey: 'trimThoughts'
                },
                {
                    key: 'minThoughtChars',
                    label: 'Minimum thinking saved per pass (characters)',
                    type: 'number',
                    default: 0,
                    min: 0,
                    max: 1000000,
                    step: 50,
                    group: { id: 'chain-of-thoughts', title: 'Chain of Thoughts' },
                    parentKey: 'trimThoughts'
                },
                {
                    key: 'dropSupersededToolCalls',
                    label: 'Automatic Trim Superseded Tools',
                    type: 'boolean',
                    default: true,
                    group: { id: 'superseded-tools', title: 'Superseded Tools' }
                },
                {
                    key: 'supersededTurns',
                    label: 'Superseded tools · trim after (tool turns)',
                    type: 'number',
                    default: 2,
                    min: 0,
                    max: 4096,
                    step: 1,
                    group: { id: 'superseded-tools', title: 'Superseded Tools' },
                    parentKey: 'dropSupersededToolCalls'
                },
                {
                    key: 'supersedeMatch',
                    label: 'Supersession match',
                    type: 'string',
                    default: 'name',
                    description: TRIMMER.settings?.find((setting) => setting.key === 'supersedeMatch')?.description,
                    group: { id: 'superseded-tools', title: 'Superseded Tools' },
                    parentKey: 'dropSupersededToolCalls'
                },
                {
                    key: 'dropDuplicateCalls',
                    label: 'Automatic Trim Duplicate Tools',
                    type: 'boolean',
                    default: false,
                    description: TRIMMER.settings?.find((setting) => setting.key === 'dropDuplicateCalls')?.description,
                    group: { id: 'duplicate-tools', title: 'Duplicate Tools' }
                },
                {
                    key: 'duplicateTurns',
                    label: 'Duplicate tools · trim after (tool turns)',
                    type: 'number',
                    default: 2,
                    min: 0,
                    max: 4096,
                    step: 1,
                    group: { id: 'duplicate-tools', title: 'Duplicate Tools' },
                    parentKey: 'dropDuplicateCalls'
                },
                {
                    key: 'truncateToolRequests',
                    label: 'Automatic Truncate Tool Requests',
                    type: 'boolean',
                    default: false,
                    description: TRIMMER.settings?.find(
                        (setting) => setting.key === 'truncateToolRequests'
                    )?.description,
                    group: { id: 'tool-requests', title: 'Tool Requests' }
                },
                {
                    key: 'truncateTurns',
                    label: 'Truncate tool requests after (tool turns)',
                    type: 'number',
                    default: 2,
                    min: 0,
                    max: 4096,
                    step: 1,
                    group: { id: 'tool-requests', title: 'Tool Requests' },
                    parentKey: 'truncateToolRequests'
                },
                {
                    key: 'minTokens',
                    label: 'Minimum saving per pass (tokens)',
                    type: 'number',
                    default: 0,
                    min: 0,
                    max: 1000000,
                    step: 50,
                    description: TRIMMER.settings?.find((setting) => setting.key === 'minTokens')?.description,
                    group: { id: 'global-limits', title: 'Global Limits' }
                },
                {
                    key: 'safetyUnits',
                    label: 'Recent units to protect',
                    type: 'number',
                    default: 0,
                    min: 0,
                    max: 4096,
                    step: 1,
                    group: { id: 'global-limits', title: 'Global Limits' }
                },
                {
                    key: 'maxUnits',
                    label: 'Maximum units per pass',
                    type: 'number',
                    default: 0,
                    min: 0,
                    max: 4096,
                    step: 1,
                    description: TRIMMER.settings?.find((setting) => setting.key === 'maxUnits')?.description,
                    group: { id: 'global-limits', title: 'Global Limits' }
                }
            ],
            values: {
                enabled: true,
                trimInvalidTools: true,
                invalidToolTurns: 2,
                trimThoughts: true,
                thoughtTurns: 2,
                truncateToolRequests: false,
                truncateTurns: 2,
                dropSupersededToolCalls: true,
                supersededTurns: 2,
                dropDuplicateCalls: false,
                duplicateTurns: 2,
                invalidOutcomes: 'failed,rejected',
                supersedeMatch: 'name',
                minTokens: 0,
                minThoughtChars: 0,
                safetyUnits: 0,
                maxUnits: 0
            }
        });

        // THE HINT SHAPE ON THE WIRE (the 2026-11-13 trimmer copy trim). The deep-equal above is not
        // enough to pin WHICH rows stopped explaining themselves: `toEqual` cannot tell an absent key
        // from a key holding `undefined`, and `pluginSettingOf` (src/server/api.ts) deliberately
        // omits an undeclared `description` rather than emitting one. So the ten rows that still
        // carry operator-facing copy are asserted against the plugin's own declared string, and the
        // other seven must emit NO `description` key at all — the shape Context Compacting has
        // always had, and what the pane renders as no `.plugin-setting-hint`
        // (src/frontend/main.ts `buildSettingField`). The exact copy text is pinned in
        // src/plugin/context-trimmer.test.ts, which owns it. `thoughtTurns` is on this list because
        // its hint is the only place the pane states which UNIT the horizon counts — the row that
        // used to read "(turns)" while the axis counted model steps.
        const hinted = [
            'enabled',
            'trimInvalidTools',
            'invalidToolTurns',
            'truncateToolRequests',
            'dropDuplicateCalls',
            'invalidOutcomes',
            'supersedeMatch',
            'minTokens',
            'maxUnits',
            'thoughtTurns'
        ];

        for (const setting of page.body.items[2].settings) {
            if (hinted.indexOf(setting.key) === -1) {
                expect(setting).not.toHaveProperty('description');
                continue;
            }

            expect(setting.description).toBe(
                TRIMMER.settings?.find((declared) => declared.key === setting.key)?.description
            );
        }

        // THE GROUPING SHAPE ON THE WIRE (R1/R2), pinned exactly as strictly as the hints above,
        // for the same reason: `toEqual` reads an absent key and a `group: undefined` as the same
        // thing, and a renderer cannot — an explicit null section is not a flat row. `[group.id,
        // group.title, parentKey]`, `null` for the fields the plugin never declared: `enabled` is
        // the ONE row with no group at all (the master switch sits above the categories), and the
        // six policy toggles plus the three Global Limits knobs carry a group with no parent,
        // because nothing gates them. The headings the pane prints are `title` VERBATIM, so the
        // heading text an operator asked for ("Invalid Tools", "Chain of Thoughts", …) is part of
        // this pin, not just the ids.
        const grouping: Record<string, [string | null, string | null, string | null]> = {
            enabled: [null, null, null],
            trimInvalidTools: ['invalid-tools', 'Invalid Tools', null],
            invalidToolTurns: ['invalid-tools', 'Invalid Tools', 'trimInvalidTools'],
            invalidOutcomes: ['invalid-tools', 'Invalid Tools', 'trimInvalidTools'],
            trimThoughts: ['chain-of-thoughts', 'Chain of Thoughts', null],
            thoughtTurns: ['chain-of-thoughts', 'Chain of Thoughts', 'trimThoughts'],
            minThoughtChars: ['chain-of-thoughts', 'Chain of Thoughts', 'trimThoughts'],
            dropSupersededToolCalls: ['superseded-tools', 'Superseded Tools', null],
            supersededTurns: ['superseded-tools', 'Superseded Tools', 'dropSupersededToolCalls'],
            supersedeMatch: ['superseded-tools', 'Superseded Tools', 'dropSupersededToolCalls'],
            dropDuplicateCalls: ['duplicate-tools', 'Duplicate Tools', null],
            duplicateTurns: ['duplicate-tools', 'Duplicate Tools', 'dropDuplicateCalls'],
            truncateToolRequests: ['tool-requests', 'Tool Requests', null],
            truncateTurns: ['tool-requests', 'Tool Requests', 'truncateToolRequests'],
            minTokens: ['global-limits', 'Global Limits', null],
            safetyUnits: ['global-limits', 'Global Limits', null],
            maxUnits: ['global-limits', 'Global Limits', null]
        };

        expect(page.body.items[2].settings).toHaveLength(Object.keys(grouping).length);

        for (const setting of page.body.items[2].settings) {
            const [groupId, groupTitle, parentKey] = grouping[setting.key];

            if (groupId === null) expect(setting).not.toHaveProperty('group');
            else expect(setting.group).toEqual({ id: groupId, title: groupTitle });

            if (parentKey === null) expect(setting).not.toHaveProperty('parentKey');
            else expect(setting.parentKey).toBe(parentKey);
        }
    });

    it('filters with `q` and pages with `limit` like every other collection', async () => {
        const runtime = createRuntime();

        const filtered = await call(runtime, 'GET', `${MOUNT}/plugins`, {}, 'q=compact');

        expect(filtered.body.items.map((row: { name: string }) => row.name)).toEqual(['context-compaction']);

        const byTag = await call(runtime, 'GET', `${MOUNT}/plugins`, {}, 'q=BACKGROUND');

        expect(byTag.body.items.map((row: { name: string }) => row.name)).toEqual(['async-ping']);

        const none = await call(runtime, 'GET', `${MOUNT}/plugins`, {}, 'q=nonexistent');

        expect(none.body.items).toEqual([]);
        expect(none.body.limit).toBe(0);
        expect(none.body.next_cursor).toBeNull();

        // A full page always advertises a next page (the contract's end-of-collection rule).
        const first = await call(runtime, 'GET', `${MOUNT}/plugins`, {}, 'limit=1');

        expect(first.body.items).toHaveLength(1);
        expect(first.body.limit).toBe(1);
        expect(typeof first.body.next_cursor).toBe('string');

        // One entry per page over a THREE-entry catalogue: pages 1 and 2 are full, so each
        // advertises a cursor, and only the last page ends the collection.
        const second = await call(runtime, 'GET', `${MOUNT}/plugins`, {}, `limit=1&cursor=${first.body.next_cursor}`);

        expect(second.body.items.map((row: { name: string }) => row.name)).toEqual(['context-compaction']);
        expect(typeof second.body.next_cursor).toBe('string');

        const third = await call(runtime, 'GET', `${MOUNT}/plugins`, {}, `limit=1&cursor=${second.body.next_cursor}`);

        expect(third.body.items.map((row: { name: string }) => row.name)).toEqual(['context-trimmer']);
        expect(third.body.next_cursor).toBeNull();

        // Zero is outside the contract bounds (a 400 naming the parameter); 101 is inside the
        // contract's unbounded page range now, so it returns the whole three-entry collection.
        expect((await call(runtime, 'GET', `${MOUNT}/plugins`, {}, 'limit=0')).status).toBe(400);

        const large = await call(runtime, 'GET', `${MOUNT}/plugins`, {}, 'limit=101');
        expect(large.status).toBe(200);
        expect(large.body.items).toHaveLength(3);
        expect(large.body.next_cursor).toBeNull();
    });

    it('is a GET-only collection: a write verb on it is a 405 that names the method it takes', async () => {
        const runtime = createRuntime();

        expect(await call(runtime, 'DELETE', `${MOUNT}/plugins`)).toMatchObject({
            status: 405,
            body: { error: { message: 'Use GET for /v1/harness/plugins.' } }
        });

        // The item path declares PATCH only, and enable/disable is not an HTTP affordance.
        expect(await call(runtime, 'GET', `${MOUNT}/plugins/context-compaction`)).toMatchObject({
            status: 405,
            body: { error: { message: 'Use PATCH for /v1/harness/plugins/context-compaction.' } }
        });
    });
});

describe('PATCH /v1/harness/plugins/{plugin_id}', () => {
    it('persists a context limit and reports it on the next read', async () => {
        const runtime = createRuntime();

        const patched = await patchSettings(runtime, 'context-compaction', { contextLimit: 200000 });

        expect(patched.status).toBe(200);
        expect(Object.keys(patched.body)).toEqual(['plugin']);
        expect(patched.body.plugin.name).toBe('context-compaction');
        // `values` is the projection of EVERY declared key (seven as of the 2026-11-17
        // headroom row: the limit, the per-model map, the headroom ratio, and the four policy
        // knobs), not just the one that was written. The same seven-key map is what every later
        // read below re-asserts, because the store answers stored value -> declared default per
        // key and a partial projection would let a new setting ship without ever being exposed on
        // the contract.
        expect(patched.body.plugin.values).toEqual({
            contextLimit: 200000,
            modelLimits: '{}',
            headroomRatio: 0.15,
            enabled: true,
            minTokens: 200,
            safetyTurns: 6,
            mode: 'summarize'
        });

        // The declared descriptor is unchanged by a write: the row still carries the reset target.
        expect(patched.body.plugin.settings[0].default).toBe(200000);

        // One accepted write, one revision, on the body AND the contract header.
        expect(patched.body.plugin.name).toBe('context-compaction');
        expect(patched.headers).toEqual({
            [HARNESS_EPOCH_HEADER]: runtime.events.epoch,
            [HARNESS_REVISION_HEADER]: '1'
        });

        const reload = await call(runtime, 'GET', `${MOUNT}/plugins`);

        expect(reload.body.revision).toBe(1);
        expect(reload.body.items[1].values).toEqual({
            contextLimit: 200000,
            modelLimits: '{}',
            headroomRatio: 0.15,
            enabled: true,
            minTokens: 200,
            safetyTurns: 6,
            mode: 'summarize'
        });

        // The other plugins are untouched, and only the changed plugin is stored.
        expect(reload.body.items[0].values).toEqual({ intervalMs: 600000 });
        expect(pluginsOf(runtime).snapshot()).toEqual({ 'context-compaction': { contextLimit: 200000 } });
    });

    it('keeps one patch change visible to every later read of every key', async () => {
        const runtime = createRuntime();

        await patchSettings(runtime, 'async-ping', { intervalMs: 5000 });

        const page = await call(runtime, 'GET', `${MOUNT}/plugins`);

        expect(page.body.items[0].values).toEqual({ intervalMs: 5000 });
        expect(pluginsOf(runtime).snapshot()).toEqual({ 'async-ping': { intervalMs: 5000 } });
    });

    it('normalizes a numeric string to the declared type', async () => {
        const runtime = createRuntime();

        const patched = await patchSettings(runtime, 'context-compaction', { contextLimit: '150000' });

        expect(patched.status).toBe(200);
        // `values` carries a NUMBER, not the text that arrived, so a client round-trips types.
        expect(patched.body.plugin.values).toEqual({
            contextLimit: 150000,
            modelLimits: '{}',
            headroomRatio: 0.15,
            enabled: true,
            minTokens: 200,
            safetyTurns: 6,
            mode: 'summarize'
        });
        expect(pluginsOf(runtime).get('context-compaction', 'contextLimit')).toBe(150000);
    });

    it('resets one key back to the declared default on an explicit null', async () => {
        const runtime = createRuntime();

        await patchSettings(runtime, 'context-compaction', { contextLimit: 200000 });
        const reset = await patchSettings(runtime, 'context-compaction', { contextLimit: null });

        expect(reset.status).toBe(200);
        expect(reset.body.plugin.values).toEqual({
            contextLimit: 200000,
            modelLimits: '{}',
            headroomRatio: 0.15,
            enabled: true,
            minTokens: 200,
            safetyTurns: 6,
            mode: 'summarize'
        });
        expect(reset.body.plugin.settings[0].default).toBe(200000);
        expect(pluginsOf(runtime).snapshot()).toEqual({});

        // A reset is a mutation, so the counter moved again (1 -> 2).
        expect(reset.headers[HARNESS_REVISION_HEADER]).toBe('2');
    });

    it('404s a plugin this build does not ship, naming what it does', async () => {
        const runtime = createRuntime();

        expect(await patchSettings(runtime, 'nope', { contextLimit: 5000 })).toEqual({
            status: 404,
            body: {
                error: {
                    message:
                        'Unknown plugin "nope". This build ships: async-ping, context-compaction, context-trimmer.'
                }
            },
            headers: {}
        });
    });

    it('400s an unknown key, naming the declared set of THAT plugin', async () => {
        const runtime = createRuntime();

        expect(await patchSettings(runtime, 'context-compaction', { context_limit: 5000 })).toEqual({
            status: 400,
            body: {
                error: {
                    message:
                        'Unknown setting "context_limit" for plugin "context-compaction". Allowed settings: contextLimit, modelLimits, headroomRatio, enabled, minTokens, safetyTurns, mode.'
                }
            },
            headers: {}
        });

        // `intervalMs` is real, but not for this plugin: settings are scoped by plugin id.
        expect((await patchSettings(runtime, 'context-compaction', { intervalMs: 1000 })).status).toBe(400);
    });

    it('400s a value outside the declared bounds or of the wrong type', async () => {
        const runtime = createRuntime();

        expect(await patchSettings(runtime, 'context-compaction', { contextLimit: 999 })).toEqual({
            status: 400,
            body: {
                error: {
                    message: '"contextLimit" of plugin "context-compaction" must be at least 1000; 999 was submitted.'
                }
            },
            headers: {}
        });

        expect(await patchSettings(runtime, 'context-compaction', { contextLimit: 'plenty' })).toEqual({
            status: 400,
            body: {
                error: {
                    message: '"contextLimit" of plugin "context-compaction" must be a finite number (it is declared "number").'
                }
            },
            headers: {}
        });

        expect(await patchSettings(runtime, 'context-compaction', { contextLimit: true })).toEqual({
            status: 400,
            body: {
                error: {
                    message: '"contextLimit" of plugin "context-compaction" must be a finite number (it is declared "number").'
                }
            },
            headers: {}
        });

        // A refused write stored nothing and moved no counter.
        expect(pluginsOf(runtime).snapshot()).toEqual({});
        expect((await call(runtime, 'GET', `${MOUNT}/plugins`)).body.revision).toBe(0);
    });

    // T3b — the write edge does NOT own a `string` tier's closed set (it validates the declared
    // type and the published numeric bounds, and nothing else: src/server/plugins.ts). So a
    // garbage tier value must be ACCEPTED here — a 400 would strand an operator who edited the
    // document by hand — and the plugin must then say which documented value it ran with. The
    // acceptance half is here; the naming half is
    // `src/plugin/context-trimmer.test.ts` › 'reports every fallback clause in DECLARED order when
    // both string tiers are wrong at once', which drives the SAME values through a live harness.
    //
    // The 2026-11-13 clean-up left exactly TWO string tiers: `invalidOutcomes` and `supersedeMatch`.
    // `dropOldThoughts` (off|turn|all) is gone, replaced by the `trimThoughts` boolean plus the
    // `thoughtTurns` horizon, so a bogus thinking value is now a TYPE error rather than a tier the
    // plugin resolves — the horizon half of that surface is pinned by the number table below.
    it('200s a garbage value for every trimmer string tier, storing it verbatim', async () => {
        const runtime = createRuntime();

        const patched = await patchSettings(runtime, 'context-trimmer', {
            invalidOutcomes: 'bogus',
            supersedeMatch: 'loose'
        });

        expect(patched.status).toBe(200);
        // The row answers the EFFECTIVE map: the two submitted strings, every other key at its
        // declared default. Nothing is normalised away — `string` means any string.
        expect(patched.body.plugin.values).toEqual({
            enabled: true,
            trimInvalidTools: true,
            invalidToolTurns: 2,
            trimThoughts: true,
            thoughtTurns: 2,
            truncateToolRequests: false,
            truncateTurns: 2,
            dropSupersededToolCalls: true,
            supersededTurns: 2,
            dropDuplicateCalls: false,
            duplicateTurns: 2,
            invalidOutcomes: 'bogus',
            supersedeMatch: 'loose',
            minTokens: 0,
            minThoughtChars: 0,
            safetyUnits: 0,
            maxUnits: 0
        });
        expect(pluginsOf(runtime).snapshot()).toEqual({
            'context-trimmer': {
                invalidOutcomes: 'bogus',
                supersedeMatch: 'loose'
            }
        });

        // The descriptors themselves still publish the documented defaults as reset targets, in the
        // declared order the pane renders — by CATEGORY since the 2026-11-13 grouping, each horizon
        // immediately after the toggle it windows and nested under it by `parentKey`. A PATCH must
        // not reorder or drop a descriptor, and the reset target of a `null` entry is `default`
        // wherever the row sits.
        expect(
            patched.body.plugin.settings.map((setting: { key: string; default: unknown }) => [setting.key, setting.default])
        ).toEqual([
            ['enabled', true],
            ['trimInvalidTools', true],
            ['invalidToolTurns', 2],
            ['invalidOutcomes', 'failed,rejected'],
            ['trimThoughts', true],
            ['thoughtTurns', 2],
            ['minThoughtChars', 0],
            ['dropSupersededToolCalls', true],
            ['supersededTurns', 2],
            ['supersedeMatch', 'name'],
            ['dropDuplicateCalls', false],
            ['duplicateTurns', 2],
            ['truncateToolRequests', false],
            ['truncateTurns', 2],
            ['minTokens', 0],
            ['safetyUnits', 0],
            ['maxUnits', 0]
        ]);
    });

    // ...while a NUMBER IS refused here, because every one of them publishes `min`/`max`. This
    // is the whole point of publishing bounds on a new knob: nonsense never reaches a turn. The
    // five new horizons publish 0..4096 for exactly that reason — an unbounded horizon would let
    // `thoughtTurns: 1e9` through the API and silently switch the rule off.
    it("400s a trimmer number outside the bounds it published, before it can reach a turn's policy", async () => {
        const runtime = createRuntime();

        // A horizon above its published ceiling is refused rather than clamped, and the message
        // names the bound the descriptor publishes.
        for (const [key, value] of [
            ['invalidToolTurns', 4097],
            ['thoughtTurns', 4097],
            ['truncateTurns', 4097],
            ['supersededTurns', 4097],
            ['duplicateTurns', 4097],
            ['maxUnits', 4097]
        ]) {
            expect(await patchSettings(runtime, 'context-trimmer', { [key]: value })).toEqual({
                status: 400,
                body: {
                    error: {
                        message: `"${key}" of plugin "context-trimmer" must be at most 4096; ${value} was submitted.`
                    }
                },
                headers: {}
            });
        }

        // And below the floor: a NEGATIVE horizon would mean "protect nothing, and then some", which
        // the pane cannot render, so 0 is the hard floor for every horizon and for the two economy
        // numbers.
        for (const key of [
            'invalidToolTurns',
            'thoughtTurns',
            'truncateTurns',
            'supersededTurns',
            'duplicateTurns',
            'safetyUnits',
            'maxUnits',
            'minTokens',
            'minThoughtChars'
        ]) {
            expect(await patchSettings(runtime, 'context-trimmer', { [key]: -1 })).toEqual({
                status: 400,
                body: {
                    error: {
                        message: `"${key}" of plugin "context-trimmer" must be at least 0; -1 was submitted.`
                    }
                },
                headers: {}
            });
        }

        // The ceiling is inclusive: 4096 is accepted, and 0 (the "protect nothing" value) is
        // accepted too. A SECOND runtime holds these, so the refusal proof below still measures a
        // store that has never seen a write.
        const accepted = createRuntime();

        expect((await patchSettings(accepted, 'context-trimmer', { thoughtTurns: 4096 })).status).toBe(200);
        expect((await patchSettings(accepted, 'context-trimmer', { invalidToolTurns: 0 })).status).toBe(200);
        expect(pluginsOf(accepted).snapshot()).toEqual({
            'context-trimmer': { invalidToolTurns: 0, thoughtTurns: 4096 }
        });

        // A boolean asked for as a string that is not the word `true`/`false` is a type error, not a
        // truthiness question — the three toggles that replaced the old tier strings are booleans now.
        expect(await patchSettings(runtime, 'context-trimmer', { trimThoughts: 'on' })).toEqual({
            status: 400,
            body: {
                error: {
                    message: '"trimThoughts" of plugin "context-trimmer" must be true or false (it is declared "boolean").'
                }
            },
            headers: {}
        });

        expect(await patchSettings(runtime, 'context-trimmer', { thoughtTurns: 'soon' })).toEqual({
            status: 400,
            body: {
                error: {
                    message: '"thoughtTurns" of plugin "context-trimmer" must be a finite number (it is declared "number").'
                }
            },
            headers: {}
        });

        // Every refusal stored nothing and moved no counter.
        expect(pluginsOf(runtime).snapshot()).toEqual({});
        expect((await call(runtime, 'GET', `${MOUNT}/plugins`)).body.revision).toBe(0);
    });

    it('400s a malformed body before touching the store', async () => {
        const runtime = createRuntime();

        expect(await call(runtime, 'PATCH', `${MOUNT}/plugins/context-compaction`, {})).toEqual({
            status: 400,
            body: { error: { message: 'A plugin settings patch requires a "settings" object.' } },
            headers: {}
        });

        expect(await patchSettings(runtime, 'context-compaction', {})).toEqual({
            status: 400,
            body: { error: { message: 'A plugin settings patch must change at least one setting.' } },
            headers: {}
        });

        // `pruneMode` is a name this build never declared — `enabled` IS one now (compaction
        // T4.6), so the example has to be a key the catalogue genuinely lacks.
        expect(await patchSettings(runtime, 'context-compaction', { contextLimit: 5000, pruneMode: 'soft' })).toEqual({
            status: 400,
            body: {
                error: {
                    message:
                        'Unknown setting "pruneMode" for plugin "context-compaction". Allowed settings: contextLimit, modelLimits, headroomRatio, enabled, minTokens, safetyTurns, mode.'
                }
            },
            headers: {}
        });

        // A body field the contract does not name is refused, never ignored.
        expect(await call(runtime, 'PATCH', `${MOUNT}/plugins/context-compaction`, { settings: { contextLimit: 5000 }, enabled: false })).toEqual({
            status: 400,
            body: { error: { message: 'Unknown field "enabled". Allowed fields: settings.' } },
            headers: {}
        });

        expect((await call(runtime, 'PATCH', `${MOUNT}/plugins/context-compaction`, ['settings'])).status).toBe(400);
        expect(pluginsOf(runtime).snapshot()).toEqual({});
    });
});

describe('the live settings provider reaches an existing session', () => {
    it('passes the session\'s own provider into its harness build, and a SESSION-SCOPED write changes the next turn', async () => {
        const runtime = createRuntime();
        const sessionId = await createSession(runtime);

        // The wiring proof (R4): the report `buildHarness` supplied carried THIS SESSION's own
        // provider object (identity, not an equal copy), which is what `createToolboxHarness`
        // forwards into `harness({ pluginSettings })` for every shipped preset. The template
        // store this runtime was seeded from is a DIFFERENT object, so two sessions of one
        // harness template can never share a provider - and neither one reads the template.
        expect(builtReports).toHaveLength(1);

        const report = builtReports[0];

        expect(report?.pluginSettings).toBe(runtime.store.liveSession(sessionId).plugins.provider);
        expect(report?.pluginSettings).not.toBe(pluginsOf(runtime).provider);

        const record = runtime.store.liveSession(sessionId);

        // Turn 1: nothing is stored, so the plugin reads its declared default.
        await record.harness('one');

        expect(probeReads).toEqual([200000]);

        // The write is SESSION-SCOPED (the store twin of `PATCH /sessions/{id}/plugins/{id}`,
        // ./api.ts `patchSessionPlugin`): it moves THIS session's store and nothing else, so the
        // effective map it answers is that session's, and the provider the harness already holds
        // is the object that answers the new number.
        const values = await runtime.store.updateSessionPluginSettings(sessionId, 'context-compaction', { contextLimit: 24000 });

        expect(values.contextLimit).toBe(24000);

        // ...on the SAME provider object the harness already holds...
        expect(report?.pluginSettings?.get('context-compaction', 'contextLimit')).toBe(24000);

        // ...and the SAME harness object (no rebuild, no new session) reads it on its next turn.
        expect(runtime.store.liveSession(sessionId).harness).toBe(record.harness);

        await record.harness('two');

        expect(probeReads).toEqual([200000, 24000]);

        // The scope boundary, from the other side: none of this touched the template store, so
        // `GET /plugins` (this file's own route) still answers the declared default.
        expect(pluginsOf(runtime).snapshot()).toEqual({});
        expect((await call(runtime, 'GET', `${MOUNT}/plugins`)).body.items[1].values.contextLimit).toBe(200000);

        // A reset is equally immediate: the plugin falls back to the declared default.
        await runtime.store.updateSessionPluginSettings(sessionId, 'context-compaction', { contextLimit: null });
        await record.harness('three');

        expect(probeReads).toEqual([200000, 24000, 200000]);
    });

    it('resolves the effective value through the same view a plugin uses', () => {
        const runtime = createRuntime();
        const provider = pluginsOf(runtime).provider;
        const view = createPluginSettingsView('context-compaction', provider, COMPACTION.settings);

        expect(view.number('contextLimit')).toBe(200000);
        expect(provider.get('context-compaction', 'contextLimit')).toBeUndefined();

        pluginsOf(runtime).update('context-compaction', { contextLimit: 32000 });

        expect(view.number('contextLimit')).toBe(32000);
        expect(view.number('nope', 7)).toBe(7);
    });

    it('accepts the report field in the shared toolbox factory and still auto-loads the built-ins', () => {
        stubSearchKeys();

        const runtime = createRuntime();
        const built = createToolboxHarness(
            {
                agents: {
                    probe: agent({
                        model: 'demo-model',
                        instruction: 'Toolbox wiring probe.',
                        stream: scripted([answer('ok')])
                    })
                },
                entry: 'probe',
                ranks: { probe: 'A' }
            },
            SETTINGS,
            () => undefined,
            { pluginSettings: pluginsOf(runtime).provider }
        );

        // `harness()` applied the auto-scanned catalogue on top of the host provider: all three
        // built-ins are present, which is the shape the Plugins pane lists. `CATALOGUE` is the
        // manifest's own scan order, so this also proves the catalogue is not re-sorted on the
        // way through the toolbox factory.
        expect(built.plugins).toEqual(CATALOGUE);
        expect(built.pluginMetadata.map((entry) => entry.name)).toEqual(CATALOGUE);

        // And the provider it was built with is still live: an edit lands on the same map.
        pluginsOf(runtime).update('context-compaction', { contextLimit: 12000 });
        expect(pluginsOf(runtime).provider.get('context-compaction', 'contextLimit')).toBe(12000);
    });
});

// ---------------------------------------------------------------------------
// Pipeline T1.5's LAST mile: the server installs a `report.diagnostic` sink.
//
// The library has emitted plugin diagnostics since T1.5 — a hook that THREW, TIMED OUT, or
// returned an unparseable decision is dropped and reported (fail-open, rule 2 of
// ../plugin/hooks.ts), and a plugin can report its own DECISIONS through `api.report.diagnostic`
// (compaction T4.5). What was missing is a host on the other end: `harness({ report.diagnostic })`
// had no caller in the server, so through `GET /sessions` "the compaction policy is broken" and
// "the compaction policy did nothing" were the same answer. These cases pin the difference, on the
// same probe plugin the settings acceptance above uses — the plugin throws AFTER its settings read,
// so every pre-existing assertion in this file keeps its exact expected values.
// ---------------------------------------------------------------------------
describe('the server installs a plugin-diagnostic sink (T1.5 last mile)', () => {
    const roots: string[] = [];

    const fixture = async (): Promise<string> => {
        await mkdir(join(WORKSPACE_ROOT, 'Temp'), { recursive: true });
        await mkdir(SCRATCH_ROOT, { recursive: true });

        const root = await mkdtemp(join(SCRATCH_ROOT, 'plugins-diagnostic-'));

        roots.push(root);

        return root;
    };

    const documentOf = (root: string): Record<string, any> => readPersistedDocument(root);

    // T25: waits for a DEFERRED best-effort checkpoint to reach the persisted shards. A state
    // change inside one `VIEW_CHECKPOINT_INTERVAL_MS` window no longer rewrites them
    // synchronously; ./sessions.ts `scheduleCheckpoint` commits it at the end of that window,
    // and this polls the bytes until it has (the budget is that bound with slack; running it
    // out is the failure, because it means the deferred commit never happened). Iteration-
    // counted rather than wall-clock so a mocked clock cannot make it expire early.
    const waitForDocument = async (
        root: string,
        settled: (document: Record<string, any>) => boolean,
        budgetMs = 8_000
    ): Promise<void> => {
        const attempts = Math.ceil(budgetMs / 25);

        for (let attempt = 0; attempt < attempts; attempt += 1) {
            if (settled(documentOf(root))) return;

            await new Promise((resolve) => setTimeout(resolve, 25));
        }

        throw new Error(`the persisted shards did not reach the expected shape within ${budgetMs} ms.`);
    };

    afterEach(async () => {
        probeThrows = false;
        probeReportsPolicy = false;

        for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
    });

    // A throwing `turn.before` handler, captured stderr, and one run.
    const runWithThrowingPlugin = async (runtime: HarnessRuntime, sessionId: string): Promise<string[]> => {
        const lines: string[] = [];
        const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
            lines.push(args.map((part) => String(part)).join(' '));
        });

        probeThrows = true;

        try {
            await runtime.store.liveSession(sessionId)?.harness('does a broken plugin still answer?');
        } finally {
            spy.mockRestore();
            probeThrows = false;
        }

        return lines;
    };

    it('a hook that throws still answers, and names itself, its owner and its event on the session', async () => {
        const runtime = createRuntime();
        const created = await call(runtime, 'POST', `${MOUNT}/sessions`, { harness: 'probe' });

        expect(created.status).toBe(201);

        const sessionId = created.body.session.id as string;

        // A healthy session reports NOTHING — the key is absent, so every existing client reads
        // the resource shape it read before this surface existed.
        expect('plugin_diagnostics' in (await call(runtime, 'GET', `${MOUNT}/sessions/${sessionId}`)).body.session).toBe(false);

        const lines = await runWithThrowingPlugin(runtime, sessionId);

        // FAIL-OPEN, first: the whole point of the channel is that a broken policy plugin is
        // visible WITHOUT becoming the run's failure. The scripted answer arrived.
        expect(String((await runtime.store.liveSession(sessionId)?.harness('and again'))?.content)).toBe('second');

        const read = await call(runtime, 'GET', `${MOUNT}/sessions/${sessionId}`);

        // The observable answer to "is this session's plugin broken": WHO, WHERE, WHAT.
        expect(read.body.session.plugin_diagnostics).toEqual([
            {
                at: expect.any(Number),
                kind: 'handler-threw',
                owner: 'context-compaction',
                event: 'turn.before',
                message: 'the probe policy could not read the transcript'
            }
        ]);

        // And the same fact on the server log, which is the other half of "visible" promised by
        // the task — an operator not polling the API still hears about it.
        expect(lines.filter((line) => line.includes('[harness] plugin diagnostic'))).toEqual([
            expect.stringContaining(
                'context-compaction — turn.before handler-threw: the probe policy could not read the transcript'
            )
        ]);

        runtime.store.dispose();
    });

    it('journals the failure on the durable plane and reports it again after a restart', async () => {
        const root = await fixture();
        const first = createRuntime({ root });
        const created = await call(first, 'POST', `${MOUNT}/sessions`, { harness: 'probe' });
        const sessionId = created.body.session.id as string;

        await runWithThrowingPlugin(first, sessionId);

        const diagnostic = {
            at: expect.any(Number),
            kind: 'handler-threw',
            owner: 'context-compaction',
            event: 'turn.before',
            message: 'the probe policy could not read the transcript'
        };

        // The document, not just the in-memory session. The store writes the journal with the NEXT
        // state change rather than scheduling a save for a diagnostic, and a run always produces
        // one — so "broken since before the restart" is a fact the next process can still read.
        //
        // T25: "with the next state change" is now a CHECKPOINT-WINDOW writer, not a synchronous
        // one (F1, ./sessions.ts `noteStateChange` → `checkpoint`), so the durable plane carries
        // the journal entry at the end of that window via `scheduleCheckpoint`. Waiting for the
        // byte is what keeps this pin about durability instead of about how fast the observer
        // happened to write; the assertion below is unchanged.
        await waitForDocument(root, (document) => JSON.stringify(document).includes('could not read the transcript'));

        expect(documentOf(root).sessions[0].pluginDiagnostics).toEqual([diagnostic]);

        const second = createRuntime({ root });
        const rebooted = await call(second, 'GET', `${MOUNT}/sessions/${sessionId}`);

        expect(rebooted.body.session.plugin_diagnostics).toEqual([diagnostic]);

        second.store.dispose();
        first.store.dispose();
    });

    it('keeps a plugin’s own policy report on the session and off the server log', async () => {
        const runtime = createRuntime();
        const created = await call(runtime, 'POST', `${MOUNT}/sessions`, { harness: 'probe' });
        const sessionId = created.body.session.id as string;

        const lines: string[] = [];
        const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
            lines.push(args.map((part) => String(part)).join(' '));
        });

        probeReportsPolicy = true;

        try {
            await runtime.store.liveSession(sessionId)?.harness('what did the compactor withhold?');
        } finally {
            spy.mockRestore();
            probeReportsPolicy = false;
        }

        const read = await call(runtime, 'GET', `${MOUNT}/sessions/${sessionId}`);

        // Recorded, WITH the structured payload the plugin chose (the units, the token saving), and
        // attributed to the plugin that authored it even though the report named no owner.
        expect(read.body.session.plugin_diagnostics).toEqual([
            {
                at: expect.any(Number),
                kind: 'policy',
                owner: 'context-compaction',
                message: 'withheld 1 superseded tool failure unit',
                data: { units: ['msg-2'], savedTokens: 24 }
            }
        ]);

        // No `event`: a policy report is not tied to one hook, and inventing one would claim a
        // failure that did not happen.
        expect('event' in read.body.session.plugin_diagnostics[0]).toBe(false);
        // And nothing was logged: a decision is information, not a breakage.
        expect(lines.filter((line) => line.includes('[harness] plugin diagnostic'))).toEqual([]);

        runtime.store.dispose();
    });
});

describe('plugin settings survive a restart', () => {
    // The scratch helpers (`fixture`, `documentOf`, `writeDocument`) and their `afterEach`
    // are module-scoped now, because the R2 enablement round trip below uses them too.

    it('writes only the override to the persisted header and restores it on the next boot', async () => {
        const root = await fixture();
        const first = createRuntime({ root });

        // One durable write with NOTHING changed: the document exists and carries no
        // `pluginSettings` field at all, so a fresh deployment keeps its exact previous shape.
        await first.store.persistRegistry();

        const clean = documentOf(root);

        expect(Object.hasOwn(clean, 'pluginSettings')).toBe(false);
        expect(clean.sessions).toEqual([]);

        const patched = await patchSettings(first, 'context-compaction', { contextLimit: 200000 });

        expect(patched.status).toBe(200);

        const saved = documentOf(root);

        // Overrides only: the declared default (200000) is NOT written, and no other plugin
        // appears. The credential rule of this file holds for the whole document.
        expect(saved.pluginSettings).toEqual({ 'context-compaction': { contextLimit: 200000 } });
        expect(JSON.stringify(saved)).not.toContain('server-secret');

        // A second runtime over the same root is what a restart is: the override is read back
        // before the first request, through the store AND therefore through every harness the
        // store builds (`buildHarness` passes `this.plugins.provider`, seeded from the document).
        const second = createRuntime({ root });

        expect(second.store.pluginSettings.get('context-compaction', 'contextLimit')).toBe(200000);
        expect(second.store.pluginSettings.provider.get('context-compaction', 'contextLimit')).toBe(200000);
        expect(second.store.pluginSettings.values('context-compaction')).toEqual({
            contextLimit: 200000,
            modelLimits: '{}',
            headroomRatio: 0.15,
            enabled: true,
            minTokens: 200,
            safetyTurns: 6,
            mode: 'summarize'
        });

        // The revision counter is epoch-local, so it restarts at 0 while the VALUE does not.
        const page = await call(second, 'GET', `${MOUNT}/plugins`);

        expect(page.body.revision).toBe(0);
        expect(page.body.items[1].values).toEqual({
            contextLimit: 200000,
            modelLimits: '{}',
            headroomRatio: 0.15,
            enabled: true,
            minTokens: 200,
            safetyTurns: 6,
            mode: 'summarize'
        });

        // The restored store is still the LIVE one: an edit after the restart moves the same
        // provider object, and the document follows it.
        await patchSettings(second, 'context-compaction', { contextLimit: 150000 });

        expect(second.store.pluginSettings.provider.get('context-compaction', 'contextLimit')).toBe(150000);
        expect(documentOf(root).pluginSettings).toEqual({ 'context-compaction': { contextLimit: 150000 } });

        // A third boot reads the newest value, so the round trip is not one-way.
        const third = createRuntime({ root });

        expect(third.store.pluginSettings.snapshot()).toEqual({ 'context-compaction': { contextLimit: 150000 } });
    });

    it('drops an override whose plugin or key this build no longer declares', async () => {
        const root = await fixture();
        const first = createRuntime({ root });

        await patchSettings(first, 'async-ping', { intervalMs: 9000 });

        // Hand-edit the saved document the way a future release's migration would: a retired
        // plugin, a retired key, and a key that belongs to the OTHER plugin. None of them may
        // abort the boot; each is simply not restored.
        const saved = documentOf(root);

        saved.pluginSettings = {
            ...saved.pluginSettings,
            'retired-plugin': { anything: 1 },
            'async-ping': { intervalMs: 9000, gone: 'x' },
            'context-compaction': { contextLimit: 4000 }
        };

        await writeDocument(root, saved);

        const second = createRuntime({ root });
        const page = await call(second, 'GET', `${MOUNT}/plugins`);

        expect(page.body.items[0].values).toEqual({ intervalMs: 9000 });
        expect(page.body.items[1].values).toEqual({
            contextLimit: 4000,
            modelLimits: '{}',
            headroomRatio: 0.15,
            enabled: true,
            minTokens: 200,
            safetyTurns: 6,
            mode: 'summarize'
        });
        expect(second.store.pluginSettings.snapshot()).toEqual({
            'async-ping': { intervalMs: 9000 },
            'context-compaction': { contextLimit: 4000 }
        });

        // A hand-edited document whose SHAPE is wrong is corruption, and a boot says so loudly
        // (the persistence rule for every other field of this document).
        const broken = documentOf(root);

        broken.pluginSettings = { 'async-ping': { intervalMs: { nested: 1 } } };

        await writeDocument(root, broken);

        let failure = '';

        try {
            createRuntime({ root });
        } catch (error) {
            failure = error instanceof Error ? error.message : String(error);
        }

        expect(failure).toContain(
            'The harness database pluginSettings.async-ping.intervalMs must be a number, a string, or a boolean; plugin settings hold JSON scalars only.'
        );

        // A stored value that simply violates the plugin's own bounds is NOT corruption: the
        // document loader validates shape, and the store drops the unusable override.
        const outOfRange = documentOf(root);

        outOfRange.pluginSettings = { 'context-compaction': { contextLimit: 1 } };

        await writeDocument(root, outOfRange);

        const fourth = createRuntime({ root });

        expect(fourth.store.pluginSettings.get('context-compaction', 'contextLimit')).toBeUndefined();
        expect(fourth.store.pluginSettings.values('context-compaction')).toEqual({
            contextLimit: 200000,
            modelLimits: '{}',
            headroomRatio: 0.15,
            enabled: true,
            minTokens: 200,
            safetyTurns: 6,
            mode: 'summarize'
        });
        expect((await call(fourth, 'GET', `${MOUNT}/plugins`)).body.items[1].values).toEqual({
            // Back on every declared default — and "declared" now means all seven settings
            // (five as of compaction T4.6, plus R4's `modelLimits`, plus the 2026-11-17
            // `headroomRatio` row — the R4 headroom knob that the 2026-11-10 one-number ruling
            // removed came BACK on 2026-11-17, but scoped: it only ever comes off a ceiling a
            // DECLARED model window makes binding, so an operator budget is still the exact
            // number typed), not just the limit.
            contextLimit: 200000,
            modelLimits: '{}',
            headroomRatio: 0.15,
            enabled: true,
            minTokens: 200,
            safetyTurns: 6,
            mode: 'summarize'
        });
    });
});

describe('the boot document advertises the plugin collection', () => {
    it('links /plugins alongside the other global collections', async () => {
        const runtime = createRuntime();
        const root = await call(runtime, 'GET', MOUNT);

        expect(root.body.links).toEqual({
            self: MOUNT,
            health: `${MOUNT}/health`,
            config: `${MOUNT}/config`,
            harnesses: `${MOUNT}/harnesses`,
            agents: `${MOUNT}/agents`,
            tools: `${MOUNT}/tools`,
            plugins: `${MOUNT}/plugins`,
            models: `${MOUNT}/models`,
            sessions: `${MOUNT}/sessions`,
            stream: `${MOUNT}/stream`
        });
    });
});

// ---------------------------------------------------------------------------
// R2 — THE GLOBAL PLUGIN SWITCH (the operator's one-click enable/disable)
//
// Every assertion below is exact. `async-ping` is the case that does NOT declare an
// `enabled` setting of its own (the framework's reserved key is the only reason the write
// is accepted) and `context-compaction` is the case that DOES (its Rule-0 read and the
// framework gate are one stored value). The scripted probe plugin replaces compaction and
// records every `turn.before` delivery, which is what makes "the hook stopped" an
// observation rather than an inference.
//
// Cross-references:
//   - ./plugins.ts                — `PLUGIN_ENABLED_KEY`, `RESERVED_ENABLED_DESCRIPTOR`, `enabled()`
//   - ../plugin/host.ts           — the gate that turns the stored value into "no delivery"
//   - ../plugin/hooks.ts          — rule 9, and the `harness.dispose` exemption
//   - ./api.ts                    — `patchPlugin` / `pluginRowOf`, the route table
// ---------------------------------------------------------------------------

describe('R2 — the global plugin switch', () => {
    it('answers 200 with the row switched off for a plugin that never declares the key', async () => {
        const runtime = createRuntime();

        // On by default, and reported on the row even though async-ping declares no such
        // setting: the switch belongs to the framework, not to the plugin.
        const before = await call(runtime, 'GET', `${MOUNT}/plugins`);

        expect(before.status).toBe(200);
        expect(before.body.items[0]).toMatchObject({ name: 'async-ping', enabled: true });
        expect(Object.keys(before.body.items[0].values)).toEqual(['intervalMs']);

        const patched = await patchSettings(runtime, 'async-ping', { enabled: false });

        expect(patched.status).toBe(200);
        expect(patched.body.plugin).toMatchObject({ name: 'async-ping', builtin: true, enabled: false });

        // `values` stays the declared projection: the switch is the row's own field, so a
        // client that edits `values` never accidentally edits enablement.
        expect(patched.body.plugin.values).toEqual({ intervalMs: 600000 });
        expect(patched.body.plugin.settings.map((entry: { key: string }) => entry.key)).toEqual(['intervalMs']);

        // The collection revision is the store's own counter: one bump per accepted write.
        const after = await call(runtime, 'GET', `${MOUNT}/plugins`);

        expect(after.body.revision).toBe(1);
        expect(after.body.items[0]).toMatchObject({ name: 'async-ping', enabled: false });
        expect(after.body.items[1]).toMatchObject({ name: 'context-compaction', enabled: true });

        // A second click turns it back on, and the store keeps no override at its default.
        const on = await patchSettings(runtime, 'async-ping', { enabled: true });

        expect(on.status).toBe(200);
        expect(on.body.plugin).toMatchObject({ enabled: true });
        expect(pluginsOf(runtime).snapshot()).toEqual({ 'async-ping': { enabled: true } });

        // `null` is the documented RESET: the override goes away and the default (true) applies.
        const reset = await patchSettings(runtime, 'async-ping', { enabled: null });

        expect(reset.status).toBe(200);
        expect(reset.body.plugin).toMatchObject({ enabled: true });
        expect(pluginsOf(runtime).snapshot()).toEqual({});
    });

    it('unifies with a plugin that DECLARES `enabled`: one stored value, read by the row and by the plugin', async () => {
        const runtime = createRuntime();

        const patched = await patchSettings(runtime, 'context-compaction', { enabled: false });

        expect(patched.status).toBe(200);
        // The row field and the declared `values` entry are the SAME value: compaction's
        // own Rule-0 read consults the identical key, so a row can never disagree with
        // what the running plugin does.
        expect(patched.body.plugin).toMatchObject({ name: 'context-compaction', enabled: false });
        expect(patched.body.plugin.values).toMatchObject({ enabled: false });
        expect(pluginsOf(runtime).provider.get('context-compaction', 'enabled')).toBe(false);

        const page = await call(runtime, 'GET', `${MOUNT}/plugins`);

        expect(page.body.items[1]).toMatchObject({ enabled: false });
    });

    it('refuses a non-boolean `enabled` with 400 and changes nothing', async () => {
        const runtime = createRuntime();

        // A number, a string that is not one of the two words the runtime parses, an
        // object, and an array: every one is a 400 that names the declared type, and none
        // of them mutates the store.
        for (const submitted of ['nope', 1, {}, []]) {
            const refused = await patchSettings(runtime, 'async-ping', { enabled: submitted });

            expect(refused.status).toBe(400);
            expect(refused.body.error.message).toBe(
                '"enabled" of plugin "async-ping" must be true or false (it is declared "boolean").'
            );
            expect(pluginsOf(runtime).enabled('async-ping')).toBe(true);
        }

        // A refused write never moved the counter either: the row is exactly as it was.
        const page = await call(runtime, 'GET', `${MOUNT}/plugins`);

        expect(page.body.revision).toBe(0);
        expect(page.body.items[0]).toMatchObject({ enabled: true });

        // An unknown plugin is still 404 before any of this, and an unknown FIELD is still 400.
        expect((await patchSettings(runtime, 'nope-plugin', { enabled: false })).status).toBe(404);
        expect((await call(runtime, 'PATCH', `${MOUNT}/plugins/async-ping`, { enabled: false })).status).toBe(400);
    });

    it('stops a LIVE session\'s hook from the next turn, with no rebuild, while the session is running', async () => {
        const runtime = createRuntime();
        const sessionId = await createSession(runtime);
        const record = runtime.store.liveSession(sessionId);

        // Turn 1: the probe plugin's `turn.before` handler runs and records the read.
        await record.harness('one');

        expect(probeReads).toEqual([200000]);

        // The write lands with a session ALIVE and needs no idle window (R1: the page is
        // reachable while a thread is running, and this route has no 409 path at all). It is
        // SESSION-SCOPED, because that is the only scope that reaches a session that already
        // exists (R4) - the TEMPLATE `patchSettings` below moves it by nothing, and the
        // companion case right after this one pins exactly that.
        const values = await runtime.store.updateSessionPluginSettings(sessionId, 'context-compaction', { enabled: false });

        // The store answers the effective map of THAT session, switched off.
        expect(values.enabled).toBe(false);
        expect(runtime.store.liveSession(sessionId).harness).toBe(record.harness);

        // Turn 2: the gate in ../plugin/host.ts consults the live provider of THIS session, so
        // this plugin's handler is NOT delivered — and the run still answers normally.
        const second = await record.harness('two');

        expect(probeReads).toEqual([200000]);
        expect(second.content).toBe('second');

        // Turn 3 after the click back on: the same registration is live again, with no
        // re-registration and no new session.
        await runtime.store.updateSessionPluginSettings(sessionId, 'context-compaction', { enabled: true });
        await record.harness('three');

        expect(probeReads).toEqual([200000, 200000]);

        // `has()` follows the gate too, so an emit site guarded by it skips the payload
        // construction: a disabled permanent subscriber costs what no subscriber costs.
        expect(runtime.store.liveSession(sessionId).harness).toBe(record.harness);

        // THE SCOPE SPLIT: every write above is the session's, so the template store this file's
        // routes own still reports the plugin on, with no override of its own.
        expect(pluginsOf(runtime).snapshot()).toEqual({});
        expect((await call(runtime, 'GET', `${MOUNT}/plugins`)).body.items[1]).toMatchObject({
            name: 'context-compaction',
            enabled: true
        });
    });

    it('leaves an EXISTING session alone: a TEMPLATE write moves only a session created after it', async () => {
        const runtime = createRuntime();
        const existing = await createSession(runtime);

        await runtime.store.liveSession(existing).harness('one');

        expect(probeReads).toEqual([200000]);

        // The TEMPLATE scope, through the route this file is about: the process store moves, and
        // it is the store a session created from here on is seeded from (./sessions.ts `create`).
        const patched = await patchSettings(runtime, 'context-compaction', { enabled: false });

        expect(patched.status).toBe(200);
        expect(patched.body.plugin).toMatchObject({ name: 'context-compaction', enabled: false });
        expect(pluginsOf(runtime).snapshot()).toEqual({ 'context-compaction': { enabled: false } });

        // (a) NOTHING that already exists moves. The session's own store still holds no override,
        // its provider (the object its harness holds) still answers the declared default, and the
        // hook is delivered on the very next turn - the exact opposite of the case above.
        await runtime.store.liveSession(existing).harness('two');

        expect(probeReads).toEqual([200000, 200000]);
        expect(runtime.store.liveSession(existing).plugins.snapshot()).toEqual({});
        expect(runtime.store.liveSession(existing).plugins.get('context-compaction', 'enabled')).toBeUndefined();
        expect(runtime.store.liveSession(existing).plugins.enabled('context-compaction')).toBe(true);
        expect(builtReports[0]?.pluginSettings).toBe(runtime.store.liveSession(existing).plugins.provider);

        // (b) a session created AFTER the write inherits it - its own store, seeded at creation -
        // and reads it on its first turn, so its hook never fires at all.
        const created = await createSession(runtime);

        expect(runtime.store.liveSession(created).plugins.snapshot()).toEqual({ 'context-compaction': { enabled: false } });
        // Two sessions, two providers, and neither is the template's (R4).
        expect(builtReports[1]?.pluginSettings).toBe(runtime.store.liveSession(created).plugins.provider);
        expect(builtReports[1]?.pluginSettings).not.toBe(builtReports[0]?.pluginSettings);
        expect(builtReports[1]?.pluginSettings).not.toBe(pluginsOf(runtime).provider);

        await runtime.store.liveSession(created).harness('one');

        expect(probeReads).toEqual([200000, 200000]);
        expect(runtime.store.liveSession(created).plugins.enabled('context-compaction')).toBe(false);

        // The pre-existing session is still untouched by the template value afterwards, too.
        await runtime.store.liveSession(existing).harness('three');

        expect(probeReads).toEqual([200000, 200000, 200000]);
        expect(runtime.store.liveSession(existing).plugins.snapshot()).toEqual({});
    });

    it('persists the reserved key as the only override and restores it on the next boot', async () => {
        const root = await fixture();
        const first = createRuntime({ root });

        await first.store.persistRegistry();

        const clean = documentOf(root);

        expect(Object.hasOwn(clean, 'pluginSettings')).toBe(false);

        const patched = await patchSettings(first, 'async-ping', { enabled: false });

        expect(patched.status).toBe(200);

        const saved = documentOf(root);

        // One key, one plugin, no defaults beside it — and the reserved key is stored exactly
        // like a declared one, because it IS a normal entry in the same override map.
        expect(saved.pluginSettings).toEqual({ 'async-ping': { enabled: false } });
        expect(JSON.stringify(saved)).not.toContain('server-secret');

        const second = createRuntime({ root });
        const page = await call(second, 'GET', `${MOUNT}/plugins`);

        // Read back before the first answer: a restart does not silently switch the plugin on.
        expect(second.store.pluginSettings.enabled('async-ping')).toBe(false);
        expect(second.store.pluginSettings.provider.get('async-ping', 'enabled')).toBe(false);
        expect(page.body.items[0]).toMatchObject({ name: 'async-ping', enabled: false });
        expect(page.body.revision).toBe(0);

        // The restored provider is still THE live one: a click after the restart moves it.
        await patchSettings(second, 'async-ping', { enabled: true });

        expect(documentOf(root).pluginSettings).toEqual({ 'async-ping': { enabled: true } });
        expect((await call(createRuntime({ root }), 'GET', `${MOUNT}/plugins`)).body.items[0]).toMatchObject({
            enabled: true
        });
    });

    it('survives a hand-edited document the same tolerant way a declared key does', async () => {
        const root = await fixture();
        const first = createRuntime({ root });

        // Boot once so the file exists, then hand-edit it the way an operator or a bad
        // release would.
        await first.store.persistRegistry();

        const saved = documentOf(root);

        // A mistyped enablement value, and a retired plugin that also names `enabled`:
        // neither may abort the boot, and the bad entry is simply not restored.
        saved.pluginSettings = {
            'async-ping': { enabled: 'maybe' },
            'retired-plugin': { enabled: false }
        };

        await writeDocument(root, saved);

        const second = createRuntime({ root });
        const page = await call(second, 'GET', `${MOUNT}/plugins`);

        expect(page.status).toBe(200);
        expect(page.body.items[0]).toMatchObject({ name: 'async-ping', enabled: true });
        expect(second.store.pluginSettings.snapshot()).toEqual({});
    });
});
