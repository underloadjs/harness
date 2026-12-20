// F2-2 — a session RESET starts the conversation with the toolbox a NEW session gets.
//
// WHY THIS FILE EXISTS: the kernel's `reset()` empties the enabled set (../harness.ts, and
// README's `reset()` row; src/types/index.ts `discoveredTools` says so too) and the construction
// seed is not snapshot state, so after a reset the pane showed an empty toolbox — every row
// off-but-clickable — byte-for-byte the brand-new harness the report objected to, one reset later. The server's
// session-reset path now re-applies the SAME seed a CREATE passes (`./sessions.ts` `reset`, through
// the kernel's one-pass `Harness.enableAllSwitchableTools`), so a reset conversation and a fresh
// one are the same state instead of two different ones.
//
// WHAT IS PINNED, exactly:
//   1. rows after `POST /sessions/{id}/reset` == rows after `POST /sessions` — every field of
//      every row, name by name, in server order (`enabled`, `protected`, `origin`, `declared`).
//      Since T6 the enabled figure is the WHOLE 34-row list, not the seeded 24: `enabled` is the
//      call axis, and the ten names that hold no `maxEnabledTools` slot are callable through their
//      declaration list (./api-reads.ts `sessionToolRowsOf`);
//   2. a toolbox the conversation switched OFF comes back on a reset, and the re-seed is DURABLE
//      (the session document's `discovery.enabled` carries the capped set and `discovery.withheld`
//      carries the switches, so a restart keeps exactly what the conversation committed);
//   2b. a switch of a CORE name (`write`: declared, no slot) is cleared by a reset and CONTINUED by
//      a restart — the one case where `discovery.enabled` cannot state the switch at all;
//   3. the re-seed keeps the seed's SCOPE: a name the deployment denies stays off after a reset,
//      exactly as it stays off in a session created under the same deny;
//   4. THE RESTART CASE (the regression this file used to miss): the same reset, issued after the
//      server restarted, answers the SAME toolbox. The seam is gated on a per-process
//      `HarnessConfiguration`, so an unseeded RESTORE build disarmed it and
//      `create → restart → reset` returned an empty toolbox where `create → reset` returned the
//      seeded one. The store now asks for the seed on both build paths (`./sessions.ts` `create`
//      and `restoreSession`) — pinned row-for-row, and pinned as durable in the persisted
//      document;
//   5. the RESTORE itself still never refills a SWITCHED-OFF name, which is what makes (4) safe:
//      `harness.restore()` re-applies the committed set first (`../harness.ts` `restore` via
//      `setActiveTools`) and its R4 union appends only names the document never recorded — never
//      a withheld one — so a session that switched names off, even ALL of them, comes back with
//      exactly the set it committed, in the rows AND in the document the restarted process writes.
//      (On a same-build restart there are no unrecorded live names at all, so every pin below is
//      byte-identical to the pre-R4 kernel; the union's own pins live in
//      ../engine/harness.discovery.test.ts and ./restore-enabled-tool-prune.test.ts);
//   6. a preset whose factory DROPS the store's report (a scripted fixture, a library handle, the
//      CLI) stays an unseeded toolbox through create, reset, and restart-then-reset: the gate above
//      is what keeps `reset` and `create` two names for ONE posture, and it is not removed. What
//      "unseeded" means since T6 is an empty CAPPED set (`discovery.enabled`), which the rows show
//      as the ten slotless names on and the other twenty-two off.
//
// Cross-references:
//   - ./sessions.ts                  — `SessionStore.create` (the seed),
//                                      `SessionStore.restoreSession` (the seed that `restore` then
//                                      overwrites), and `SessionStore.reset` (the re-seed, through
//                                      `harness.enableAllSwitchableTools?.()`)
//   - ../harness.ts                  — `seedSwitchableTools` (the one pass, and its
//                                      `configuration.enableAllTools === true` call at the end of
//                                      construction), `enableAllSwitchableTools` (gated on that same
//                                      configuration), `reset`, and the re-apply-plus-union `restore`
//                                      performs when it hands the persisted set to `setActiveTools`
//   - ../types/index.ts              — `HarnessConfiguration.enableAllTools`,
//                                      `Harness.enableAllSwitchableTools`
//   - ../harness-server.swagger.yaml         — `SessionToolSummary.enabled` (the promise's wording)
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { agent, harness } from '../engine/harness';
import type { HarnessPreset, HarnessSnapshot, HarnessStreamEvent } from '../engine/harness';
import type { RunnerSettings } from './harnesses/types';
import { createHarnessRegistry } from './harnesses';
import { SHARED_TOOL_NAMES, createToolboxHarness } from './harnesses/toolbox';
import { HarnessPersistence } from './persistence';
// v2 layout readers (./persistence-test-helpers.ts): the shard names are deliberately not
// imported from ./persistence, so a writer that moves its files without updating the pins fails.
import { harnessIndexFileOf, readPersistedDocument } from './persistence-test-helpers';
import { createHarnessApi } from './api';
import type { HarnessApiRequest, HarnessApiResult } from './api';
import { SessionStore } from './sessions';

const ROOT = path.join(process.cwd(), 'Temp', 'reset-toolbox');

const SETTINGS: RunnerSettings = {
    baseURL: 'http://reset.invalid/v1',
    apiKey: 'server-secret-value',
    model: 'scripted/first'
};

const API_DEFAULTS = { baseURL: SETTINGS.baseURL, model: SETTINGS.model, hasApiKey: true };

const MOUNT = '/v1/harness';

// The CAPPED set a keyless host seeds: the 24 names that hold one of the `maxEnabledTools` slots,
// i.e. `ROW_ORDER` minus `SLOTLESS_NAMES`. Stated as exact names so "the reset re-applied the seed"
// cannot be satisfied by a partial refill. The snapshot assertions below use this list, because
// `discovery.enabled` IS the capped set; the row assertions use `ROW_ORDER`, because the call axis
// also credits the ten slotless names (./api-reads.ts `sessionToolRowsOf`).
const SEEDED_NAMES = [
    'toolRegistry',
    'toolList',
    'toolManage',
    'toolCreate',
    'records',
    'profiles',
    'chapters',
    'locations',
    'knowledge',
    'agentManage',
    'agentResult',
    'threadFork',
    'actionRequest',
    'sleep',
    'syntax',
    'files',
    'shell',
    'gitDiff',
    'download',
    'timeNow',
    'textCount',
    'diceRoll',
    'noteSearch',
    'textSummarize'
];

// The complement of the capped set, in server row order: the ten names that hold NO
// `maxEnabledTools` slot. T6 renamed what this list means: it is no longer "the names this
// conversation cannot switch" (it can — the switch just lives in `withheldTools` instead of a
// slot) and no longer "the protected ten" (`toolCancel` is NOT protected, because its registered
// visibility is `searchable`). Under the call axis every one of them answers `enabled: true`
// until this conversation switches it off, which is why the enabled figures below are 34, not 24.
const SLOTLESS_NAMES = ['toolRequest', 'tasks', 'delegate', 'toolCancel', 'read', 'write', 'edit', 'glob', 'grep', 'fetch'];

// The rows the kernel will not let this conversation UNREGISTER: `visibility === 'core'` on the
// live registry (../harness.ts `toolManage remove`, the sentence at ../harness.ts:3045). Nine, not
// ten — `toolCancel` is registered `searchable`, so DELETE takes it with a 200. In ROW ORDER,
// because every comparison below is against a row list.
const PROTECTED_NAMES = ['toolRequest', 'tasks', 'delegate', 'read', 'write', 'edit', 'glob', 'grep', 'fetch'];

// All 34 rows in the server's own order. A seeded session answers `enabled: true` for the WHOLE
// list: the 24 through their cap slots, the 10 slotless ones through their declaration list.
const ROW_ORDER = [
    'toolRegistry',
    'toolRequest',
    'toolList',
    'toolManage',
    'toolCreate',
    'records',
    'tasks',
    'profiles',
    'chapters',
    'locations',
    'knowledge',
    'agentManage',
    'agentResult',
    'delegate',
    'threadFork',
    'actionRequest',
    'sleep',
    'toolCancel',
    'syntax',
    'read',
    'write',
    'edit',
    'files',
    'glob',
    'grep',
    'shell',
    'gitDiff',
    'download',
    'timeNow',
    'textCount',
    'diceRoll',
    'noteSearch',
    'textSummarize',
    'fetch'
];

const scriptedBrain = (name: string): ReturnType<typeof agent> =>    agent({
        model: SETTINGS.model,
        instruction: `Scripted reset-fixture brain (${name}).`,
        stream: async function* (): AsyncGenerator<HarnessStreamEvent> {
            yield { type: 'text', delta: 'ok' };
            yield { type: 'done', stopReason: 'stop', toolCalls: [] };
        }
    });

const toolboxPreset = (): HarnessPreset => ({
    name: 'toolbox',
    title: 'Toolbox',
    description: 'Shared-toolbox fixture for the reset toolbox, scripted model.',
    requiresEndpoint: false,
    // R15 — the rank map IS the team: entry `boss` at Rank A, `helper` strictly below, which is
    // what registers `delegate` (two distinct ranks) and what makes `helper` its only target.
    entry: 'boss',
    ranks: { boss: 'A', helper: 'B' },
    agents: ['boss', 'helper'],
    tools: SHARED_TOOL_NAMES,
    environmentTools: ['search', 'fetch'],
    builtin: false,
    editable: true,
    create: (settings, progress, report) =>
        createToolboxHarness(
            // R1/R6 — the config carries the rank PAIR: `helper` at Rank B is `boss`'s only legal
            // `delegate` target, and the same-rank rule is what keeps `helper` from delegating back.
            { agents: { boss: scriptedBrain('boss'), helper: scriptedBrain('helper') }, entry: 'boss', ranks: { boss: 'A', helper: 'B' } },
            settings,
            progress,
            // Forwarded UNMODIFIED, so the store's per-build `enableAllTools` reaches
            // `HarnessConfiguration` on BOTH store build paths (./sessions.ts `:2204` create,
            // `:3843` restore). That is what lets the reset re-seam fire after a restart; the
            // restore's own enabled set still comes from the committed snapshot.
            report
        )
});

// THE NON-SEEDED POSTURE: the same toolbox by a factory that WITHHOLDS the seed. Everything else
// in the store's report is forwarded, so the only variable is `enableAllTools` — the shape of a
// preset that opts out (and, one step further out, of a scripted fixture, an injected library
// preset, or the CLI, which drop the whole report). The store now asks for the seed on BOTH build
// paths, so this is the figure that keeps such a session unseeded: `createToolboxHarness` forwards
// on `report.enableAllTools === true` (./harnesses/toolbox.ts:671), and the kernel's re-seam is
// gated on the same value (../harness.ts:12663-12664). The last test below pins that a session
// built this way keeps an empty toolbox through create, reset, and restart-then-reset.
const unseededToolboxPreset = (): HarnessPreset => {
    const input = {
        agents: { boss: scriptedBrain('boss'), helper: scriptedBrain('helper') },
        // Same rank pair as the seeded card: the unseeded variant differs only in its tool
        // catalogue, so `delegate` must stay rank-declared here too.
        entry: 'boss',
        ranks: { boss: 'A', helper: 'B' }
    };

    return {
        ...toolboxPreset(),
        create: (settings, progress, report) =>
            createToolboxHarness(input, settings, progress, {
                ...(report ?? {}),
                // `false`, not `undefined`: the library default and an explicit opt-out are the
                // same posture here, and spelling it out keeps the fixture's intent readable.
                enableAllTools: false
            })
    };
};

const stubKeylessSearch = (): void => {
    vi.stubEnv('EXA_API_KEY', '');
    vi.stubEnv('TAVILY_API_KEY', '');
    vi.stubEnv('LINKUP_API_KEY', '');
};

afterEach(() => {
    vi.unstubAllEnvs();
});

const tempRoot = (label: string): string => {
    const root = path.join(ROOT, `${label}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);

    fs.mkdirSync(root, { recursive: true });

    return root;
};

// v2 layout: the header document is `index.json` and each session is its own shard
// (`sessions/<id>/session.json`, transcripts under `sessions/<id>/threads/`). `readDocument`
// keeps the ONE-document view these pins are written against — including the `database` option
// value it is fed back into, which is the unchanged in-memory `HarnessDatabase` shape — by
// reassembling the shards in `index.json` order. Absent header still means "nothing saved".
const readDocument = (root: string): Record<string, any> =>
    fs.existsSync(harnessIndexFileOf(root)) ? readPersistedDocument(root) : {};

const openPair = (
    root: string,
    database?: Record<string, unknown>,
    preset: HarnessPreset = toolboxPreset()
) => {
    const registry = createHarnessRegistry([preset]);
    const store = new SessionStore(SETTINGS, registry, undefined, {
        persistence: new HarnessPersistence(root),
        ...(database === undefined ? {} : { database: database as never })
    });
    const api = createHarnessApi({ store, defaults: API_DEFAULTS, registry, databaseRoot: root });

    return { store, registry, api };
};

const call = async (
    api: ReturnType<typeof openPair>['api'],
    method: string,
    rawPathname: string,
    body: unknown = {}
): Promise<{ status: number; body: Record<string, any> }> => {
    const [pathname, query] = rawPathname.split('?');
    const result = (await api({
        method,
        pathname: pathname!,
        mount: MOUNT,
        ...(query === undefined ? {} : { searchParams: new URLSearchParams(query) }),
        readBody: async () => body
    } as unknown as HarnessApiRequest)) as HarnessApiResult;

    if (result.kind !== 'json') throw new Error(`Expected a JSON result, got ${result.kind}.`);

    return { status: result.status, body: result.body as Record<string, any> };
};

const sessionOf = async (api: ReturnType<typeof openPair>['api']): Promise<string> => {
    const created = await call(api, 'POST', `${MOUNT}/sessions`, { harness: 'toolbox' });

    expect(created.status).toBe(201);

    return created.body.session.id as string;
};

const rowsOf = async (api: ReturnType<typeof openPair>['api'], sessionId: string): Promise<Record<string, any>[]> => {
    const page = await call(api, 'GET', `${MOUNT}/sessions/${sessionId}/tools?limit=100`);

    expect(page.status).toBe(200);

    return page.body.items as Record<string, any>[];
};

const namesWhere = (rows: Record<string, any>[], predicate: (row: Record<string, any>) => boolean): string[] =>
    rows.filter(predicate).map((row) => row.name as string);

// One row AS THE PANE SEES IT: every field the toolbox state is made of, in server order.
// `session_id` is excluded because two different conversations are compared — every other field
// (description, tags, group, visibility, source figures included) must match too, so the
// projection is the WHOLE row minus the one field that legitimately differs.
const comparableRows = (rows: Record<string, any>[]): Record<string, any>[] =>
    rows.map((row) => {
        const { session_id: _sessionId, ...rest } = row;

        return rest;
    });

describe('POST /sessions/{id}/reset re-applies the new-session toolbox seed', () => {
    it('answers the same rows a brand-new session answers, field for field', async () => {
        stubKeylessSearch();
        const { api } = openPair(tempRoot('rows-equal'));

        const createdId = await sessionOf(api);
        const createdRows = await rowsOf(api, createdId);

        // The baseline this file is about: a session that has never run starts full.
        expect(namesWhere(createdRows, (row) => row.enabled)).toEqual(ROW_ORDER);

        const reset = await call(api, 'POST', `${MOUNT}/sessions/${createdId}/reset`);

        expect(reset.status).toBe(200);

        const resetRows = await rowsOf(api, createdId);

        // The reset conversation IS a new conversation: the same 34 rows, the same 34 on, the same
        // 9 protected, the same origins, in the same order.
        expect(comparableRows(resetRows)).toEqual(comparableRows(createdRows));
        expect(namesWhere(resetRows, (row) => row.enabled)).toEqual(ROW_ORDER);
        expect(namesWhere(resetRows, (row) => row.enabled).length).toBe(34);
        expect(namesWhere(resetRows, (row) => row.protected).length).toBe(9);

        // A SECOND reset changes nothing: the seed is a state, not a one-shot bonus.
        expect((await call(api, 'POST', `${MOUNT}/sessions/${createdId}/reset`)).status).toBe(200);
        expect(comparableRows(await rowsOf(api, createdId))).toEqual(comparableRows(createdRows));
    });

    it('brings back a toolbox the conversation switched off, durably', async () => {
        stubKeylessSearch();
        const root = tempRoot('restore-switched-off');
        const { api } = openPair(root);
        const sessionId = await sessionOf(api);

        // The report's other state: a conversation whose reader turned names off.
        expect((await call(api, 'PATCH', `${MOUNT}/sessions/${sessionId}/tools/syntax`, { enabled: false })).status).toBe(200);
        expect((await call(api, 'PATCH', `${MOUNT}/sessions/${sessionId}/tools/shell`, { enabled: false })).status).toBe(200);

        const off = await rowsOf(api, sessionId);

        expect(namesWhere(off, (row) => row.enabled)).toEqual(ROW_ORDER.filter((name) => name !== 'syntax' && name !== 'shell'));

        expect((await call(api, 'POST', `${MOUNT}/sessions/${sessionId}/reset`)).status).toBe(200);

        const rows = await rowsOf(api, sessionId);

        expect(namesWhere(rows, (row) => row.enabled)).toEqual(ROW_ORDER);

        // The re-seed is the conversation's committed state, not a paint: the session document
        // carries the full set, so a restart cannot put the two off-switches back. Compared as a
        // set because the snapshot's own order is the kernel's active-tool order, not the row list.
        const snapshot = readDocument(root).sessions[0].core as HarnessSnapshot;

        expect([...(snapshot.discovery.enabled as string[])].sort()).toEqual([...SEEDED_NAMES].sort());

        const reopened = openPair(root, readDocument(root));

        expect(namesWhere(await rowsOf(reopened.api, sessionId), (row) => row.enabled)).toEqual(ROW_ORDER);
    });

    // T6's CORE case, the class of tool the surface could not switch at all before it: `write` is a
    // declared harness control with NO cap slot, so its switch lives only in `discovery.withheld`
    // and the cap snapshot cannot state it. Two promises have to hold at once — a restart CONTINUES
    // the switch (a tool toggle is conversation state, and the running thread's user did not ask for
    // a new conversation), and a reset CLEARS it (a reset starts a new conversation, and
    // ../harness.ts `reset` empties the withheld list along with the cap list).
    it('clears a CORE switch on a reset, and a restart alone continues it', async () => {
        stubKeylessSearch();
        const root = tempRoot('reset-core-switch');
        const { api, store } = openPair(root);
        const sessionId = await sessionOf(api);

        expect((await call(api, 'PATCH', `${MOUNT}/sessions/${sessionId}/tools/write`, { enabled: false })).status).toBe(200);
        expect(row(await rowsOf(api, sessionId), 'write')).toMatchObject({ enabled: false, protected: true, declared: true });

        // The switch, in the one place that can record a name with no slot, and the cap set it did
        // NOT touch — the distinction the row prose promises the client.
        expect(store.liveSession(sessionId).harness.withheldTools).toEqual(['write']);

        const snapshot = readDocument(root).sessions[0].core as HarnessSnapshot;

        expect(snapshot.discovery.withheld).toEqual(['write']);
        expect(snapshot.discovery.enabled as string[]).toContain('syntax');

        // A restart is not a new conversation: the operator's switch survives it.
        const reopened = openPair(root, readDocument(root));

        expect(row(await rowsOf(reopened.api, sessionId), 'write')).toMatchObject({ enabled: false, protected: true });
        expect(reopened.store.liveSession(sessionId).harness.withheldTools).toEqual(['write']);

        // A reset IS a new conversation: the whole toolbox is on again — all 34 rows, the core one
        // included — and the switch set is empty.
        expect((await call(reopened.api, 'POST', `${MOUNT}/sessions/${sessionId}/reset`)).status).toBe(200);

        const rows = await rowsOf(reopened.api, sessionId);

        expect(namesWhere(rows, (candidate) => candidate.enabled)).toEqual(ROW_ORDER);
        expect(row(rows, 'write')).toMatchObject({ enabled: true, protected: true, declared: true });
        expect(reopened.store.liveSession(sessionId).harness.withheldTools).toEqual([]);

        // And the refill is committed, so a third process sees the same conversation, not the switch
        // it cleared.
        const afterReset = openPair(root, readDocument(root));

        expect(namesWhere(await rowsOf(afterReset.api, sessionId), (candidate) => candidate.enabled)).toEqual(ROW_ORDER);
        expect(afterReset.store.liveSession(sessionId).harness.withheldTools).toEqual([]);
    });

    it('keeps the seed scope: a name the deployment denies stays off after a reset', async () => {
        stubKeylessSearch();
        const { api } = openPair(tempRoot('reset-under-deny'));

        expect((await call(api, 'PATCH', `${MOUNT}/tools/shell`, { enabled: false })).status).toBe(200);

        const underDenyId = await sessionOf(api);
        const underDenyRows = await rowsOf(api, underDenyId);
        const before = row(underDenyRows, 'shell');

        expect({ enabled: before.enabled, protected: before.protected, origin: before.origin }).toEqual({
            enabled: false,
            protected: false,
            origin: 'catalogue'
        });

        expect((await call(api, 'POST', `${MOUNT}/sessions/${underDenyId}/reset`)).status).toBe(200);

        const rows = await rowsOf(api, underDenyId);
        const after = row(rows, 'shell');

        // The denied name is not switched on by a reset — the deployment outranks this
        // conversation's set, and the seed filtered the deny list out before the pass.
        expect({ enabled: after.enabled, protected: after.protected, origin: after.origin }).toEqual({
            enabled: false,
            protected: false,
            origin: 'catalogue'
        });
        expect(namesWhere(rows, (row) => row.enabled)).toEqual(ROW_ORDER.filter((name) => name !== 'shell'));

        // And the denied-name session is still the same state a fresh one gets: same rows, both
        // before and after the reset.
        const freshId = await sessionOf(api);

        expect(comparableRows(rows)).toEqual(comparableRows(await rowsOf(api, freshId)));
    });

    // THE MISSED REGRESSION. `Harness.enableAllSwitchableTools` is gated on
    // `HarnessConfiguration.enableAllTools` (../harness.ts:12663-12664), and a configuration
    // belongs to the harness built IN THIS PROCESS. `restoreSession` used to build without the
    // seed, so a reset after a restart found no seed to re-run: the same session answered 22
    // enabled when its reset ran in the creating process and 0 when it ran in the next one — and
    // the empty set was then durable, because the reset commits what it produced. Measured before
    // the fix: `{ total: 32, enabled: 0, protected: 10 }` (the protected figure is 9 since T6).
    it('answers the same toolbox when the session was restarted first, not only in its own process', async () => {
        stubKeylessSearch();
        const root = tempRoot('restart-then-reset');
        const { api } = openPair(root);

        const createdId = await sessionOf(api);
        const createdRows = await rowsOf(api, createdId);

        expect(namesWhere(createdRows, (row) => row.enabled)).toEqual(ROW_ORDER);

        // THE RESTART: a registry, a store, and an API built again from the persisted document.
        // Restoring on its own changes nothing (the committed set here happens to be the full 24).
        const reopened = openPair(root, readDocument(root));

        expect(namesWhere(await rowsOf(reopened.api, createdId), (row) => row.enabled)).toEqual(ROW_ORDER);

        // The reset belongs to the SECOND process. This is the call that used to empty the pane.
        const reset = await call(reopened.api, 'POST', `${MOUNT}/sessions/${createdId}/reset`);

        expect(reset.status).toBe(200);

        const resetRows = await rowsOf(reopened.api, createdId);

        // Row for row, field for field: `create -> reset` == `create -> restart -> reset`.
        expect(comparableRows(resetRows)).toEqual(comparableRows(createdRows));
        expect(namesWhere(resetRows, (row) => row.enabled)).toEqual(ROW_ORDER);
        expect(namesWhere(resetRows, (row) => row.enabled).length).toBe(34);
        expect(namesWhere(resetRows, (row) => row.protected).length).toBe(9);

        // The refill is the SECOND process's committed state, so a further restart keeps it. Before
        // the fix the emptiness was equally durable, which is why the bug looked permanent.
        const snapshot = readDocument(root).sessions[0].core as HarnessSnapshot;

        expect([...(snapshot.discovery.enabled as string[])].sort()).toEqual([...SEEDED_NAMES].sort());

        const reopenedAgain = openPair(root, readDocument(root));

        expect(namesWhere(await rowsOf(reopenedAgain.api, createdId), (row) => row.enabled)).toEqual(ROW_ORDER);
    });

    // Requirement 2: the restore build now carries the seed (./sessions.ts `restoreSession`), and
    // that is only safe because `harness.restore()` re-applies the persisted enabled set first
    // (../harness.ts `restore` -> `setActiveTools`) before the session is ever published, and its
    // R4 union appends nothing a withheld name covers — a switch survives the restart against the
    // union exactly as it survived the verbatim restore. Pinned
    // from both sides: the
    // switches a conversation moved stay moved, and the document the restarted process writes next
    // still reflects the committed set rather than the construction seed.
    it('a restart alone never refills: the committed set survives the restore-path seed', async () => {
        stubKeylessSearch();
        const root = tempRoot('restart-no-refill');
        const { api } = openPair(root);
        const sessionId = await sessionOf(api);

        expect((await call(api, 'PATCH', `${MOUNT}/sessions/${sessionId}/tools/syntax`, { enabled: false })).status).toBe(200);
        expect((await call(api, 'PATCH', `${MOUNT}/sessions/${sessionId}/tools/shell`, { enabled: false })).status).toBe(200);

        // THE CAPPED SET this conversation committed: the seeded 24 minus the two it switched off.
        const committed = SEEDED_NAMES.filter((name) => name !== 'syntax' && name !== 'shell');
        // The same state AS THE ROWS SHOW IT. T6: 32 of 34 rows, not 22 of 34 — the ten names with
        // no cap slot answer `true` through their declaration list unless this conversation switches
        // them off, and it switched off only `syntax` and `shell`.
        const committedRows = ROW_ORDER.filter((name) => name !== 'syntax' && name !== 'shell');

        expect(namesWhere(await rowsOf(api, sessionId), (row) => row.enabled)).toEqual(committedRows);

        const reopened = openPair(root, readDocument(root));

        // 32, not 34: `syntax` and `shell` are still off, and no third name moved.
        const restoredRows = await rowsOf(reopened.api, sessionId);

        expect(namesWhere(restoredRows, (row) => row.enabled)).toEqual(committedRows);
        expect(namesWhere(restoredRows, (row) => row.enabled).length).toBe(32);
        expect(namesWhere(restoredRows, (row) => row.protected).length).toBe(9);

        // Not just a paint over a refilled harness: the next mutation this process persists starts
        // from the committed set, so the construction seed never reached the document either.
        expect((await call(reopened.api, 'PATCH', `${MOUNT}/sessions/${sessionId}/tools/download`, { enabled: false })).status).toBe(200);

        const snapshot = readDocument(root).sessions[0].core as HarnessSnapshot;

        expect([...(snapshot.discovery.enabled as string[])].sort()).toEqual(
            [...committed.filter((name) => name !== 'download')].sort()
        );
        // T6's other half of the same record: the switches that produced this set are persisted
        // beside it (`../harness.ts` writes `discovery.withheld` from the withheld list), sorted by
        // the kernel's own getter — including the one this second process just made. Without the
        // list a restore would put all three names back ON.
        expect([...(snapshot.discovery.withheld as string[])].sort()).toEqual(['download', 'shell', 'syntax']);

        // Only an explicit reset starts a new conversation — and it refills in this process too.
        expect((await call(reopened.api, 'POST', `${MOUNT}/sessions/${sessionId}/reset`)).status).toBe(200);
        expect(namesWhere(await rowsOf(reopened.api, sessionId), (row) => row.enabled)).toEqual(ROW_ORDER);
    });

    // The strongest form of the same guarantee: a committed set that is EMPTY. The R4 union
    // appends only names the document never recorded AND the conversation never switched off —
    // every switchable name here was switched off, so the union has nothing to append and the
    // empty set survives. (A LEGACY record whose enabled list is merely SHORT — the handful a
    // `toolRequest` round matched, nothing withheld — is the shape the union DOES fill on a
    // seeded rebuild: the document cannot tell it from a record written before those tools
    // existed, and the seed posture says a restored session should hold them. Its first RESET
    // still refills: the product rule the seed exists for is "a new conversation starts with
    // every tool on", and a reset starts a new conversation. No posture field is stored on the
    // record, so no per-record migration is needed for that to hold.)
    it('a committed EMPTY set survives a restart — the R4 union appends nothing a switch covers', async () => {
        stubKeylessSearch();
        const root = tempRoot('restart-empty-set');
        const { api } = openPair(root);
        const sessionId = await sessionOf(api);

        for (const name of SEEDED_NAMES) {
            expect((await call(api, 'PATCH', `${MOUNT}/sessions/${sessionId}/tools/${name}`, { enabled: false })).status).toBe(200);
        }

        const off = await rowsOf(api, sessionId);

        // Every CAPPED name is off, so the only rows that still answer `true` are the ten with no
        // slot: nobody switched those off, and the cap has nothing to say about them. The figure
        // that used to be asserted here (`[]`) was the pre-T6 cap answer wearing a call-axis name.
        expect(namesWhere(off, (row) => row.enabled)).toEqual(SLOTLESS_NAMES);
        expect(namesWhere(off, (row) => row.protected)).toEqual(PROTECTED_NAMES);

        // The set this process commits is still the empty one the test is named for.
        expect((readDocument(root).sessions[0].core as HarnessSnapshot).discovery.enabled ?? []).toEqual([]);

        const reopened = openPair(root, readDocument(root));
        const restoredRows = await rowsOf(reopened.api, sessionId);

        // Nothing came back on: 24 of 34 rows still off — including the 9 protected ones, whose
        // switch survived precisely because `discovery.withheld` is part of the snapshot — and only
        // the ten slotless rows on, because they were never switched off.
        expect(namesWhere(restoredRows, (row) => row.enabled)).toEqual(SLOTLESS_NAMES);
        expect(restoredRows.length).toBe(34);
        expect(namesWhere(restoredRows, (row) => row.protected)).toEqual(PROTECTED_NAMES);

        // And the reset still refills it, in this process.
        expect((await call(reopened.api, 'POST', `${MOUNT}/sessions/${sessionId}/reset`)).status).toBe(200);
        expect(namesWhere(await rowsOf(reopened.api, sessionId), (row) => row.enabled)).toEqual(ROW_ORDER);
    });
});

// Requirement 3: the kernel gate stays, and with it the non-seeded posture. The store asks for
// the seed on both build paths now, so the only thing that decides whether a session gets one is
// whether ITS preset factory forwards the report — exactly as it was before, and unchanged for a
// factory that ignores it. `./sessions.test.ts` ("keeps discovery enabled across two turns") pins
// the same gate through a scripted fixture; this pins it for the restart, where the store's own
// flag is now set on both paths.
describe('a session built without the seed keeps an empty toolbox, reset or not', () => {
    it('stays empty through create, reset, and restart-then-reset', async () => {
        stubKeylessSearch();
        const root = tempRoot('unseeded');
        const { api } = openPair(root, undefined, unseededToolboxPreset());
        const sessionId = await sessionOf(api);

        // The same 34 rows, none of them SEEDED: the toolbox is fully listed and the capped set is
        // empty. T6 still credits the ten slotless rows with `enabled: true`, because the call axis
        // asks whether this conversation can call the name, and a declared or runtime control is in
        // context without a slot. "Empty toolbox" here means an empty capped set, which is what the
        // snapshot states (asserted below).
        const created = await rowsOf(api, sessionId);

        expect(created.length).toBe(34);
        expect(namesWhere(created, (row) => row.enabled)).toEqual(SLOTLESS_NAMES);
        expect((readDocument(root).sessions[0].core as HarnessSnapshot).discovery.enabled ?? []).toEqual([]);
        expect(namesWhere(created, (row) => row.protected)).toEqual(PROTECTED_NAMES);

        // A reset in the creating process re-runs a seed this harness never had.
        expect((await call(api, 'POST', `${MOUNT}/sessions/${sessionId}/reset`)).status).toBe(200);
        expect(namesWhere(await rowsOf(api, sessionId), (row) => row.enabled)).toEqual(SLOTLESS_NAMES);

        // And a reset after a restart — where the store DOES pass the flag on the build now —
        // stays unseeded too, because this factory withholds the seed before it can reach the kernel.
        const reopened = openPair(root, readDocument(root), unseededToolboxPreset());

        expect(namesWhere(await rowsOf(reopened.api, sessionId), (row) => row.enabled)).toEqual(SLOTLESS_NAMES);
        expect((await call(reopened.api, 'POST', `${MOUNT}/sessions/${sessionId}/reset`)).status).toBe(200);
        expect(namesWhere(await rowsOf(reopened.api, sessionId), (row) => row.enabled)).toEqual(SLOTLESS_NAMES);
        expect((readDocument(root).sessions[0].core as HarnessSnapshot).discovery.enabled ?? []).toEqual([]);
    });
});

const row = (rows: Record<string, any>[], name: string): Record<string, any> => {
    const found = rows.find((candidate) => candidate.name === name);

    if (found === undefined) throw new Error(`no row named "${name}"`);

    return found;
};
