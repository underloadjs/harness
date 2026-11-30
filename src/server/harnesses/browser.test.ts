// The browser rows of the direct-call catalogue (2026-11-28 screenshot spec §9, widened to
// the four-door family by the 2026-11-29 browser-instance task).
//
// WHAT THIS SUITE OWNS
// --------------------
// Four facts, all of them about the SERVER's advertisement rather than the render:
//   1. the family's FOUR rows are ALWAYS listed, in both opt-in states, and the two
//      `unconfigured` hints carry the two different fixes (./browser.ts explains why
//      `ToolAvailability` has no 'disabled' arm);
//   2. the family is DEFAULT-OFF — the deliberate divergence from `fetch`, whose default is
//      enabled — so an unconfigured host lists `screenshot`, `browser`, `userClick`,
//      `userType` and can call none of them;
//   3. the toolbox posture and the live factory agree about the family: `browser: true`
//      projects ALL FOUR names into `environmentTools` AND registers four searchable tools,
//      and `sharedToolbox: true` alone projects and registers NEITHER (the `?? shared`
//      fallback the web pair uses is not this row's rule);
//   4. the third posture — opted in but `playwright` unresolvable — reports `unconfigured`
//      with the INSTALL hint and advertises NO callable `tool` on ANY of the four rows,
//      while all four stay listed (spec §5's dishonest-row rule, and the arm that needs the
//      probe seam below because this host cannot fail the resolve on its own);
//   5. the LAUNCH POSTURE changes the verdict too (2026-11-29). An `endpoint` deployment gets
//      a reachability probe — pending / reachable / dead — and a local launch posture is
//      reported as UNVERIFIED, because nothing here launches a browser at startup. Those four
//      arms, and the rule that the module leg outranks the posture, are pinned in
//      ./browser.ts's `browserAvailabilityFor` tests below.
//
// ONE CAPABILITY, FOUR ROWS, ONE VERDICT. The rows are built together because the four
// doors share ONE live-instance registry in the engine (../../engine/harness.ts
// `browserOperations`): an id `browser` reports is an id `userClick`, `userType` and
// `screenshot` all act on. Every availability assertion below therefore runs over the whole
// family — a host that cannot render cannot click either — and the row ORDER is pinned,
// because a Tools tab whose browser rows are in a different order than a live harness
// registers them is a Tools tab that disagrees with the wire.
//
// The probe is part of the contract, so it is pinned rather than stubbed: this repo DOES
// ship Playwright (`playwright` is a dev dependency plus an optional peer, and the
// Chromium build lives in the Playwright cache), so an enabled row must read `available`
// here. That is the assertion the spec's dishonest-row rule turns on: an `available` state
// with no installed engine would advertise a capability the host cannot run.
//
// THE SEAM (2026-11-29). That same host fact makes ONE posture unreachable naturally: with
// Playwright installed, the probe cannot answer false, so spec §5's posture — "opted in but
// `playwright` cannot be resolved → the rows report `unconfigured` instead of advertising a
// callable capability" — had no test. `isPlaywrightInstalled` therefore lives in
// ./playwright-probe.ts, which is what `vi.mock` below targets (./browser.ts re-exports the
// symbol unchanged, and `browserAvailabilityFor` calls it through the same binding). The mock
// only OVERRIDES the answer while a test asks for it: `probeState.installed === undefined` is
// the default, and the state every test is left in, and it falls through to the REAL probe —
// so the production posture stays pinned un-mocked by the tests that follow.
//
// The full tool-name list of a live toolbox stays pinned in ./webfetch.test.ts (it is the
// registration ORDER contract); this suite asserts MEMBERSHIP and visibility only, so adding
// rows cannot silently reorder the rest.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { agent } from '../../engine/index';
import {
    BROWSER_METADATA,
    BROWSER_TOOL_NAME,
    SCREENSHOT_METADATA,
    USER_CLICK_METADATA,
    USER_TYPE_METADATA
} from '../../engine/harness';
import { createToolCatalogue } from './index';
// The GENERATED copy of the four `registration` literals in `src/engine/tools/runtime/*.tool.ts`
// (`yarn tools:manifest` writes it). The session-bound pin below cross-checks the catalogue rows
// against it, so the import is from the manifest itself rather than from a hand-kept list.
import { BUILTIN_TOOL_DESCRIPTORS } from '../../engine/core/tool-manifest';
import { CORE_ENVIRONMENT_TOOL_NAMES, createToolboxHarness, declaredToolboxNames } from './toolbox';
import type { ToolboxHarnessConfiguration } from './toolbox';
import { createWebSearchCatalogueEntry } from './websearch';
import {
    BROWSER_ENGINE_MISSING_HINT,
    BROWSER_ENDPOINT_PENDING_HINT,
    BROWSER_ENDPOINT_UNREACHABLE_HINT,
    BROWSER_LOCAL_UNVERIFIED_HINT,
    BROWSER_TOOL_NAMES,
    BROWSER_UNCONFIGURED_HINT,
    browserAvailabilityFor,
    createBrowserCatalogueRows,
    isPlaywrightInstalled
} from './browser';
import type { CatalogueEntry } from './types';

// Which answer the probe gives: `false` = "this host cannot resolve `playwright`", `true` =
// "it can", `undefined` = "ask the real probe" (the production posture). `vi.hoisted` because
// the mock factory below runs before the imports of this file.
//
// `verdicts` is the ENDPOINT leg's seam (2026-11-29): a settled verdict per endpoint string,
// so the three endpoint arms of `browserAvailabilityFor` can be pinned without a socket.
// `undefined` = "use the real probe cache", exactly like `installed`. `refreshed` records the
// endpoints the row builder STARTED a probe for, which is itself part of the contract (the
// first read kicks the probe and stays unverified) and must not open a socket in a test.
const probeState = vi.hoisted(() => ({
    installed: undefined as boolean | undefined,
    verdicts: undefined as Record<string, { reachable: boolean; detail?: string }> | undefined,
    refreshed: [] as string[]
}));

// The seam. It replaces the two probe ANSWERS of ./playwright-probe.ts, spreads the rest of the
// real module back in, and delegates to the real code unless a test has set an answer. Nothing
// else is stubbed: the hints, the row builder, the metadata and the engine stay the shipped
// code, so every assertion below is against production behaviour.
vi.mock('./playwright-probe', async (importOriginal) => {
    const actual = await importOriginal<typeof import('./playwright-probe')>();

    return {
        ...actual,
        isPlaywrightInstalled: () => probeState.installed ?? actual.isPlaywrightInstalled(),
        // A seeded verdict is returned in the shipped shape (`checkedAt` fixed at 0 so a test
        // that printed the whole availability object stays stable); no seed falls through to
        // the real cache, which is what the un-seeded posture pins.
        browserEndpointVerdictOf: (endpoint: string) => {
            if (probeState.verdicts === undefined) return actual.browserEndpointVerdictOf(endpoint);

            const seeded = probeState.verdicts[endpoint];

            return seeded === undefined ? undefined : { endpoint, checkedAt: 0, ...seeded };
        },
        // Seeded posture: record and settle. The row builder drops this promise, and a test
        // that seeds verdicts must not depend on a socket it did not ask for. Un-seeded, the
        // call is RECORDED AND DELEGATED, so a test can pin "this posture started no socket"
        // against the real probe path as well.
        refreshBrowserEndpointProbe: (endpoint: string) => {
            probeState.refreshed.push(endpoint);

            if (probeState.verdicts === undefined) return actual.refreshBrowserEndpointProbe(endpoint);

            return undefined;
        }
    };
});

// A simulated host must not leak into the next test: clearing the flags returns the suite to
// the un-mocked posture, which is what the honesty pins (and the rows' default) depend on.
afterEach(() => {
    probeState.installed = undefined;
    probeState.verdicts = undefined;
    probeState.refreshed = [];
});

const TAGS = [
    'browser',
    'screenshot',
    'snapshot',
    'render',
    'visual',
    'page',
    'html',
    'url',
    'image',
    'eyes'
];

// The family, in the order the kernel registers it and therefore the order ./browser.ts
// lists it. Written as data (name + the static metadata copy its row must carry + whether the
// row is session-bound) so a row that swaps names, drops a door, repaints a descriptor with
// another door's copy, OR moves the `sessionBound` flag fails against the SAME object the
// runtime registration reads. The flag is data here because it is load-bearing on the wire:
// `session_bound` on `GET /api/v1/tools` and the 403 on a session-less
// `POST /api/v1/tools/{name}` both read it (see the gate test below).
const FAMILY = [
    { name: 'screenshot', metadata: SCREENSHOT_METADATA, sessionBound: false },
    { name: 'browser', metadata: BROWSER_METADATA, sessionBound: true },
    { name: 'userClick', metadata: USER_CLICK_METADATA, sessionBound: true },
    { name: 'userType', metadata: USER_TYPE_METADATA, sessionBound: true }
] as const;

// The whole disabled family, spelled out: four rows, one group, one `unconfigured` verdict.
// `sessionBound` is part of the shape because ./browser.ts sets it on the three INSTANCE doors
// in every state, configured or not (the flag is what turns a session-less
// `POST /api/v1/tools/{name}` into a 403 — there is no state for that call to run against,
// because a `browser-N` id lives in one harness's registry). The helper is only ever called
// for those three doors, which is why the flag is unconditional here.
const disabledEntry = (name: string, metadata: { description: string; tags: readonly string[]; visibility: 'core' | 'searchable'; parameters: Record<string, unknown> }): CatalogueEntry => ({
    name,
    group: 'Browser',
    description: metadata.description,
    tags: [...metadata.tags],
    visibility: 'searchable',
    parameters: metadata.parameters,
    sessionBound: true,
    availability: { state: 'unconfigured', hint: BROWSER_UNCONFIGURED_HINT }
});

const SETTINGS = { baseURL: 'http://provider.test/v1', apiKey: '', model: 'test-model' };
const progress = async () => undefined;

// The three toolbox knobs this suite moves. `ToolboxHarnessConfiguration`'s other members
// are required or irrelevant here, so the helper takes exactly what a posture statement is.
type ToolboxPosture = Pick<
    ToolboxHarnessConfiguration,
    'sharedToolbox' | 'websearch' | 'webfetch' | 'browser'
>;

// A two-agent roster so the toolbox is built the way a live preset builds it. Only
// construction matters here: the assertions are about what got REGISTERED.
const toolboxHarness = (toolbox: ToolboxPosture) =>
    createToolboxHarness(
        {
            agents: {
                instruct: agent({ model: 'test/model', provider: { baseURL: SETTINGS.baseURL } }),
                research: agent({ model: 'test/model', provider: { baseURL: SETTINGS.baseURL } })
            },
            entry: 'instruct',
            ranks: { instruct: 'A', research: 'B' },
            ...toolbox
        },
        SETTINGS,
        progress
    );

// A keyless search entry: the catalogue tests below are about the browser rows, and an
// EXA key in this machine's environment would otherwise change `search`'s availability.
const keylessSearch = () => createWebSearchCatalogueEntry({ configuration: { env: {} } });

describe('browser catalogue rows', () => {
    it('lists all four rows as unconfigured with the opt-in hint when the host has not opted in', () => {
        const rows = createBrowserCatalogueRows();

        // THE FAMILY, ORDER INCLUDED: `screenshot` first (the kernel registers it first),
        // then the three instance doors. A catalogue that listed them in another order would
        // show the Tools tab one thing and let a harness register another.
        expect(rows.entries.map((entry) => entry.name)).toEqual([
            'screenshot',
            'browser',
            'userClick',
            'userType'
        ]);
        expect(BROWSER_TOOL_NAMES).toEqual(['screenshot', 'browser', 'userClick', 'userType']);

        // DEFAULT FALSE: no `enabled` option means the deployment never asked for the family.
        // The `screenshot` row is pinned field by field, including the tag list written out
        // above, so a descriptor that drifted from the shipped copy is visible here.
        expect(rows.entries[0]).toEqual({
            name: 'screenshot',
            group: 'Browser',
            description: SCREENSHOT_METADATA.description,
            tags: TAGS,
            // SEARCHABLE in both states, unlike the web pair's `core`: the capability is
            // reached through discovery, so enabling it never widens a request's
            // declarations by itself.
            visibility: 'searchable',
            parameters: SCREENSHOT_METADATA.parameters,
            // No `environment` key: NO variable enables this row, and an empty array would
            // claim "these zero variables enable it". The hint carries the two real
            // requirements (the boot field, the binary).
            availability: {
                state: 'unconfigured',
                hint: BROWSER_UNCONFIGURED_HINT
            }
        });

        // The other three doors carry their OWN metadata — same group, same verdict, each
        // with the descriptor the runtime registration uses for that name.
        expect(rows.entries.slice(1)).toEqual([
            disabledEntry('browser', BROWSER_METADATA),
            disabledEntry('userClick', USER_CLICK_METADATA),
            disabledEntry('userType', USER_TYPE_METADATA)
        ]);

        // NOTHING IS CALLABLE: the map is empty, so `POST /tools/browser` on this boot is an
        // `unconfigured` refusal rather than a call into a browser nobody opted into.
        expect(rows.tools).toEqual({});

        for (const entry of rows.entries) {
            expect(entry.tool).toBeUndefined();
            expect(entry).not.toHaveProperty('tool');
        }

        // `enabled: false` states the same posture explicitly, and the disabled hint names
        // the CONFIGURATION fix rather than the install.
        expect(createBrowserCatalogueRows({ enabled: false })).toEqual(rows);
        expect(rows.entries[0]?.availability?.hint).toContain('browser: true');
        expect(rows.entries[0]?.availability?.hint).toContain('yarn playwright install chromium');
    });

    it('reports the probe honestly: Playwright resolves here, so an enabled row is available', () => {
        // The pin the spec's honesty rule turns on. This repo installs Playwright, so the
        // synchronous `createRequire(...).resolve('playwright')` probe has to answer true
        // and an enabled row must be callable — a false here means the catalogue would
        // advertise `screenshot` as unconfigured on a host that CAN render.
        expect(isPlaywrightInstalled()).toBe(true);

        // THE LOCAL ARM (2026-11-29). No `endpoint` means a launch posture, and this process
        // launched nothing, so the row says so: `available` WITH the unverified sentence, not a
        // clean `available` claiming a launch would succeed. This is the pin for "the startup
        // probe does not spawn a browser, and does not pretend it checked one".
        expect(browserAvailabilityFor(true)).toEqual({
            state: 'available',
            hint: BROWSER_LOCAL_UNVERIFIED_HINT
        });
        expect(browserAvailabilityFor(false)).toEqual({
            state: 'unconfigured',
            hint: BROWSER_UNCONFIGURED_HINT
        });

        // A local posture starts NO socket: the probe is the endpoint leg's, and a posture with
        // no endpoint has nothing to reach.
        expect(probeState.refreshed).toEqual([]);

        // The two unconfigured sentences are DIFFERENT fixes and must not collapse into
        // one string: the missing-engine hint never mentions the flag (the flag is already
        // on), and the disabled hint never claims the engine is missing.
        expect(BROWSER_ENGINE_MISSING_HINT).not.toBe(BROWSER_UNCONFIGURED_HINT);
        expect(BROWSER_LOCAL_UNVERIFIED_HINT).toContain('does not launch a browser');
        expect(BROWSER_LOCAL_UNVERIFIED_HINT).toContain('yarn playwright install chromium');
    });

    it('reports the engine-missing posture for every row on a host without Playwright', () => {
        // SPEC §5's ARM, unreachable on this host while Playwright is installed (see the
        // header): the operator HAS opted in and the resolve fails. Every row must degrade
        // to `unconfigured` with the INSTALL hint — the opt-in hint would send the operator
        // to a flag that is already on, and `available` would advertise a capability the
        // machine cannot run. It applies to the whole family at once: Chromium is what is
        // missing, and all four doors need it.
        probeState.installed = false;

        const rows = createBrowserCatalogueRows({
            enabled: true,
            configuration: { allowedHosts: ['localhost'] }
        });

        // The rows are still LISTED, with the descriptors they carry whenever no tool exists.
        // The `allowedHosts` posture is deliberately non-default: a CONFIGURED description
        // comes from the CONFIGURED tool, and there is no tool on this arm, so the static
        // metadata's sentence is what the model reads.
        expect(rows.entries).toEqual(FAMILY.map(({ name, metadata, sessionBound }) => ({
            name,
            group: 'Browser',
            description: metadata.description,
            tags: [...metadata.tags],
            visibility: 'searchable',
            parameters: metadata.parameters,
            // THE GATE FIELD SURVIVES THE DISABLED ARM: no tool, no engine, opted in or not —
            // the three instance doors are still session-bound, because what they address is an
            // id in one harness's registry, and that is true on a host with no Chromium too.
            ...(sessionBound ? { sessionBound: true } : {}),
            availability: { state: 'unconfigured', hint: BROWSER_ENGINE_MISSING_HINT }
        })));

        // NO CALLABLE CAPABILITY on either shape a caller reads: the tools map is empty, and
        // no row carries a `tool` KEY at all (`toEqual` ignores an explicit `undefined`, so
        // the key check is what pins its absence).
        expect(rows.tools).toEqual({});

        for (const entry of rows.entries) {
            expect(entry.tool).toBeUndefined();
            expect(entry).not.toHaveProperty('tool');
        }

        // The same verdict without building a tool: `browserAvailabilityFor` is the sentence a
        // deployment dashboard renders, and on this arm it must be the install sentence.
        expect(browserAvailabilityFor(true)).toEqual({
            state: 'unconfigured',
            hint: BROWSER_ENGINE_MISSING_HINT
        });

        // THE TWO `unconfigured` ARMS MUST NOT COLLAPSE. The identical unresolvable engine on a
        // host that never opted in still gets the OPT-IN hint: `enabled` is checked first, so
        // the probe is not even consulted for a row nobody asked for.
        const optedOut = createBrowserCatalogueRows({ enabled: false });

        expect(optedOut.tools).toEqual({});

        for (const entry of optedOut.entries) {
            expect(entry.availability).toEqual({
                state: 'unconfigured',
                hint: BROWSER_UNCONFIGURED_HINT
            });
        }
    });

    it('answers the endpoint leg per posture: pending, reachable, dead, and no-endpoint', () => {
        // THE POSTURE ARMS (2026-11-29, the "the startup probe never looks at the browser"
        // fix). `isPlaywrightInstalled()` settles the MODULE question and nothing else, so a
        // deployment that shares a running Chromium (`browser: { endpoint }`) advertised a clean
        // `available` while that Chromium was down, and the operator found out from the first
        // call. Every arm below is pinned on the WHOLE family, because one verdict decides all
        // four doors, and none of it touches a socket: the seam above seeds the settled verdict
        // and records the probe starts, which is what lets the transient arm be tested at all.
        const endpoint = 'http://127.0.0.1:9222';

        // ARM 1 — the probe has not answered in this process. The row says so AND starts the
        // probe; it never blocks on a socket and never claims `available` unqualified.
        probeState.verdicts = {};

        const pending = createBrowserCatalogueRows({ enabled: true, configuration: { endpoint } });

        expect(pending.entries.map((entry) => entry.availability)).toEqual(
            FAMILY.map(() => ({ state: 'available', hint: BROWSER_ENDPOINT_PENDING_HINT(endpoint) }))
        );

        // ONE start for the family: `createBrowserCatalogueRows` computes the verdict once and
        // stamps it on all four doors, so four rows cost one probe. (The in-flight dedupe and the
        // verdict TTL live in the probe module and are pinned in ./playwright-probe.test.ts; this
        // pin says only that the row builder asks — once, and about the endpoint it was handed.)
        expect(probeState.refreshed).toEqual([endpoint]);

        // ARM 2 — the DevTools port answered. The only arm that prints a bare `available`, and
        // the tools stay callable: a verdict is a snapshot, not a lifecycle.
        probeState.verdicts = { [endpoint]: { reachable: true } };
        probeState.refreshed = [];

        const up = createBrowserCatalogueRows({ enabled: true, configuration: { endpoint } });

        expect(up.entries.map((entry) => entry.availability)).toEqual(
            FAMILY.map(() => ({ state: 'available' }))
        );
        expect(Object.keys(up.tools)).toEqual(['screenshot', 'browser', 'userClick', 'userType']);

        // ARM 3 — the port is not answering. `available` + the sentence naming the endpoint and
        // the probe's own failure reason, so the operator fixes THEIR browser rather than this
        // server's flag or its lifecycle.
        probeState.verdicts = { [endpoint]: { reachable: false, detail: 'TypeError (ECONNREFUSED)' } };

        const down = createBrowserCatalogueRows({ enabled: true, configuration: { endpoint } });
        const deadHint = BROWSER_ENDPOINT_UNREACHABLE_HINT(endpoint, 'TypeError (ECONNREFUSED)');

        expect(down.entries.map((entry) => entry.availability)).toEqual(
            FAMILY.map(() => ({ state: 'available', hint: deadHint }))
        );
        expect(deadHint).toContain(endpoint);
        expect(deadHint).toContain('TypeError (ECONNREFUSED)');
        expect(deadHint).toContain('browser: { endpoint }');

        // THE SENTENCE CLAIMS ITS OWN LIFETIME (2026-11-29 T9, F-B). Pinned verbatim, because the
        // clause is the honesty claim: `createToolCatalogue()` builds the rows ONCE per process in
        // the shipped wirings (`../cli/serve.ts` at module scope, `../api.ts` as a default
        // parameter), so this hint is a build-time snapshot and the refresh is a REBUILD. The old
        // wording ("a browser that comes up later is picked up on its own") promised a per-read
        // re-probe a once-built catalogue can never deliver, and a re-appearing endpoint would
        // leave a Tools tab lying with nothing left to click.
        expect(deadHint).toContain(
            "this verdict is the probe's snapshot from the moment this row was built, and a browser that comes up later shows up once the rows are rebuilt."
        );
        expect(deadHint).not.toContain('picked up on its own');

        // The posture outlives the outage: the fix is to start that Chromium or repoint at one
        // that is up, never "restart this server" for the TOOL's sake — the tools stay callable and
        // the verdict itself only refreshes when the rows are rebuilt.
        expect(deadHint).not.toContain('restart');

        // The tools are STILL callable on a dead endpoint, for the same reason: the next call
        // may already work, and removing them would need a restart to put them back.
        expect(Object.keys(down.tools)).toEqual(['screenshot', 'browser', 'userClick', 'userType']);

        // ARM 4 — no endpoint means the LOCAL arm, whatever else the configuration says, and a
        // BLANK endpoint is no endpoint: `createBrowserToolset` connects only when the field is
        // set, so the row and the tool have to read the posture identically. A dead endpoint
        // seeded above must not leak into these rows, and no socket may be started.
        probeState.refreshed = [];

        for (const configuration of [
            { allowedHosts: ['localhost'] },
            { endpoint: '   ' },
            { endpoint: '' }
        ]) {
            expect(browserAvailabilityFor(true, configuration)).toEqual({
                state: 'available',
                hint: BROWSER_LOCAL_UNVERIFIED_HINT
            });
        }

        expect(probeState.refreshed).toEqual([]);

        // AND THE MODULE LEG STILL OUTRANKS THE POSTURE. With no `playwright` to load, a
        // reachable endpoint cannot rescue the row: the sentence the operator needs is the
        // install, and a verdict is not a dependency.
        probeState.installed = false;

        probeState.verdicts = { [endpoint]: { reachable: true } };

        expect(browserAvailabilityFor(true, { endpoint })).toEqual({
            state: 'unconfigured',
            hint: BROWSER_ENGINE_MISSING_HINT
        });
        expect(probeState.refreshed).toEqual([]);
    });

    it('marks the three instance rows session-bound, and only them, on every arm', () => {
        // THE FIELD THAT GATES THE DOOR (2026-11-29 review, F3). `sessionBound` on a row is what
        // `../api.ts:2911` reads to answer a session-less `POST /api/v1/tools/{name}` with 403,
        // and what `../api-reads.ts:1824` / `:1829-1837` project as `session_bound` and
        // `execution.scope: 'session_required'`. The browser rows are the rows whose entry is
        // this builder's own literal — `./index.ts:316-323` pushes them into the catalogue
        // unchanged, while every other row goes through `entryOf` (`./index.ts:240-248`), which
        // copies no such field — so this file is where the wire value is decided.
        //
        // Pinned across all four arms because the claim is unconditional: not-opted-in, explicitly
        // opted out, opted in without an engine (mocked below), and opted in WITH an engine. A row
        // that only carried the flag when convenient would let one deployment's catalogue promise
        // a session-less callability the ids cannot support.
        const arms = [
            createBrowserCatalogueRows(),
            createBrowserCatalogueRows({ enabled: false }),
            createBrowserCatalogueRows({ enabled: true })
        ];

        probeState.installed = false;

        arms.push(createBrowserCatalogueRows({ enabled: true }));
        probeState.installed = undefined;

        for (const rows of arms) {
            expect(rows.entries.map((entry) => entry.name)).toEqual([
                'screenshot',
                'browser',
                'userClick',
                'userType'
            ]);
            // `undefined`, not `false`, for the capture row: the builder OMITS the key, and an
            // emitted `false` would be a different (and equally honest) shape this pin would hide.
            expect(rows.entries.map((entry) => entry.sessionBound)).toEqual([
                undefined,
                true,
                true,
                true
            ]);
            expect(rows.entries[0]).not.toHaveProperty('sessionBound');
        }

        // THE CONFIGURED ARM ON THIS HOST (Playwright resolves here — the honesty test above
        // pins that fact): the flag rides alongside a CALLABLE tool, which is the whole point.
        // Gating a call is a check, not a removal of `tool`; dropping `tool` instead would delete
        // the row's callability through the session route too, because `./index.ts:312` keys the
        // callable map on it and `../api.ts:2924-2938` invokes `entry.tool`.
        const configured = createBrowserCatalogueRows({ enabled: true });

        expect(Object.keys(configured.tools)).toEqual(['screenshot', 'browser', 'userClick', 'userType']);
        expect(configured.entries.map((entry) => entry.tool !== undefined)).toEqual([
            true,
            true,
            true,
            true
        ]);
        expect(configured.entries.map((entry) => entry.sessionBound === true)).toEqual([
            false,
            true,
            true,
            true
        ]);

        // The runtime registration declares the SAME flag for the same three tools, and `false`
        // for the capture, so a harness's own descriptor and the server's row cannot disagree
        // about who may call these names without a session. The manifest is the generated copy of
        // those four `registration` literals (`src/engine/tools/runtime/*.tool.ts`), read here
        // rather than re-declared so a drift between the two families fails loudly.
        expect(
            Object.fromEntries(
                BROWSER_TOOL_NAMES.map((name) => [
                    name,
                    BUILTIN_TOOL_DESCRIPTORS.find((row) => row.name === name)?.sessionBound === true
                ])
            )
        ).toEqual({
            screenshot: false,
            browser: true,
            userClick: true,
            userType: true
        });
    });

    it('names the install command and the endpoint alternative in the engine-missing hint', () => {
        // Mirrors the disabled-hint pins above: a hint is the one field a UI and a CLI print
        // verbatim, so it has to carry the runnable fix (`yarn playwright install chromium`)
        // and the escape hatch spec §5 offers a host that will never install a local browser —
        // a running Chromium reached through `browser: { endpoint }`.
        expect(BROWSER_ENGINE_MISSING_HINT).toContain('yarn playwright install chromium');
        expect(BROWSER_ENGINE_MISSING_HINT).toContain('browser: { endpoint }');

        // And it must NOT send the operator to the flag: on this arm `browser` is already on,
        // which is exactly what makes this sentence a different fix from the disabled one.
        expect(BROWSER_ENGINE_MISSING_HINT).not.toContain('browser: true');
    });

    it('returns to the un-mocked posture once the simulated host is released', () => {
        // The `afterEach` hook cleared the flag, so everything below is the REAL probe on the
        // REAL host. `isPlaywrightInstalled` is imported from ./browser.ts, so this also pins
        // that the re-export routes through the same binding the rows use — the seam cannot
        // fork the answer between the catalogue and a caller.
        expect(probeState.installed).toBeUndefined();
        expect(isPlaywrightInstalled()).toBe(true);

        const enabled = createBrowserCatalogueRows({ enabled: true });

        // Callable through the catalogue again, with the same availability, on every door.
        expect(Object.keys(enabled.tools)).toEqual(['screenshot', 'browser', 'userClick', 'userType']);

        for (let index = 0; index < enabled.entries.length; index += 1) {
            const entry = enabled.entries[index]!;

            // The local posture's verdict, hint and all: this catalogue built tools but never
            // launched a browser, and the row says exactly that (./browser.ts).
            expect(entry.availability).toEqual({ state: 'available', hint: BROWSER_LOCAL_UNVERIFIED_HINT });
            expect(entry.tool).toBe(enabled.tools[entry.name]);
            expect(entry.name).toBe(BROWSER_TOOL_NAMES[index]);
        }

        const restored = createToolCatalogue({
            websearch: keylessSearch(),
            browser: enabled
        });

        for (const name of BROWSER_TOOL_NAMES) {
            expect(restored.find(name)?.availability).toEqual({ state: 'available', hint: BROWSER_LOCAL_UNVERIFIED_HINT });
            expect(restored.tools[name]).toBeDefined();
        }
    });

    it('carries executable tools and the configured descriptions when enabled', () => {
        const rows = createBrowserCatalogueRows({
            enabled: true,
            configuration: { allowedHosts: ['localhost'] }
        });

        for (const [name, tool] of Object.entries(rows.tools)) {
            expect(tool).toBeDefined();
            expect(rows.entries.find((entry) => entry.name === name)?.tool).toBe(tool);
        }

        expect(rows.entries.map((entry) => entry.group)).toEqual([
            'Browser',
            'Browser',
            'Browser',
            'Browser'
        ]);

        // Every row keeps ITS OWN descriptor: tags, visibility and schema are the copy the
        // runtime registration uses for that name, so the catalogue can never advertise
        // `userClick` with `browser`'s schema (the failure mode of building the four rows
        // from one shared literal).
        for (let index = 0; index < FAMILY.length; index += 1) {
            const entry = FAMILY[index]!;
            const row = rows.entries[index]!;

            expect(row.name).toBe(entry.name);
            expect(row.tags).toEqual([...entry.metadata.tags]);
            expect(row.visibility).toBe('searchable');
            expect(row.parameters).toEqual(entry.metadata.parameters);
        }

        // The `screenshot` description is the CONFIGURED tool's, not the static metadata's: a
        // host that allowlists a local dev server says so in the sentence the model reads
        // (the escape-hatch clause of ../../engine/tools/browser/index.ts `descriptionFor`),
        // and the catalogue must not repaint it with the default copy.
        const screenshot = rows.entries[0]!;

        expect(screenshot.tags).toEqual(TAGS);
        expect(screenshot.description).toContain(
            'This harness allows these hosts even when they are private: localhost.'
        );
        expect(screenshot.description).not.toBe(SCREENSHOT_METADATA.description);

        // `browser` states the SAME posture in its own voice ("opens", not "allows") and
        // carries its own schema — the four rows are one capability, never four spellings of
        // the same descriptor.
        const browser = rows.entries[1]!;

        expect(browser.name).toBe(BROWSER_TOOL_NAME);
        expect(browser.description).toContain(
            'This harness opens these hosts even when they are private: localhost.'
        );
        expect(browser.description).not.toContain('This harness allows these hosts');

        // The two interaction doors take no launch posture, so their enabled rows are
        // byte-identical to their static copies.
        expect(rows.entries[2]!.description).toBe(USER_CLICK_METADATA.description);
        expect(rows.entries[3]!.description).toBe(USER_TYPE_METADATA.description);
    });

    it('appends the four rows to the shared catalogue, callable only under the opt-in', () => {
        const enabled = createToolCatalogue({
            websearch: keylessSearch(),
            browser: createBrowserCatalogueRows({ enabled: true })
        });

        // The last SEVEN rows are the two environment families, each in the kernel's order: the
        // four Browser rows (descriptors 255-258), then the THREE canvas rows (259-261,
        // ./canvas.ts) which the catalogue appends AFTER this family since 2026-11-30
        // (./index.ts, spec §12.2). The browser rows are therefore no longer the tail, and this
        // test says so explicitly rather than hiding it in a shorter slice: an injected canvas
        // family that landed BEFORE the browser rows would fail here too. Indexed access, not
        // `.at(-1)`: the package `lib` omits es2022, so `Array.prototype.at` is not in the
        // programme's types (and `tsconfig` excludes `**/*.test.ts`, so `yarn typecheck` would
        // never say so).
        const enabledEntries = [...enabled.entries];

        expect(enabledEntries.slice(-7).map((entry) => entry.name)).toEqual([
            'screenshot',
            'browser',
            'userClick',
            'userType',
            'canvas',
            'userDraw',
            'userView'
        ]);

        for (const name of BROWSER_TOOL_NAMES) {
            expect(enabled.find(name)?.availability).toEqual({ state: 'available', hint: BROWSER_LOCAL_UNVERIFIED_HINT });
            expect(enabled.tools[name]).toBeDefined();
            expect(enabled.find(name)?.tool).toBe(enabled.tools[name]);
        }

        // The default catalogue an unconfigured host gets: listed, not callable. SEVEN again,
        // because the canvas trio is listed in BOTH opt-in states exactly like this family
        // (./canvas.ts, spec §12.1), so it sits behind the four disabled browser rows here too.
        const disabled = createToolCatalogue({ websearch: keylessSearch() });
        const disabledEntries = [...disabled.entries];

        expect(disabledEntries.slice(-7).map((entry) => entry.name)).toEqual([
            'screenshot',
            'browser',
            'userClick',
            'userType',
            'canvas',
            'userDraw',
            'userView'
        ]);

        for (const name of BROWSER_TOOL_NAMES) {
            expect(disabled.find(name)?.availability).toEqual({
                state: 'unconfigured',
                hint: BROWSER_UNCONFIGURED_HINT
            });
            expect(disabled.tools[name]).toBeUndefined();
        }

        // The duplicate-name guard is the catalogue's, not the row's: an injected row that
        // reuses a shipped name is a bug, and the sentence names it. Guarded per row, so an
        // injected family whose SECOND door collides is caught too (the case the single-row
        // version of this guard could not reach).
        const disabledRows = createBrowserCatalogueRows();

        expect(() =>
            createToolCatalogue({
                websearch: keylessSearch(),
                browser: {
                    ...disabledRows,
                    entries: [{ ...disabledRows.entries[0]!, name: 'fetch' }],
                    tools: {}
                }
            })
        ).toThrow('The tool catalogue has two entries named "fetch".');

        expect(() =>
            createToolCatalogue({
                websearch: keylessSearch(),
                browser: {
                    ...disabledRows,
                    entries: [
                        disabledRows.entries[0]!,
                        { ...disabledRows.entries[1]!, name: 'screenshot' }
                    ],
                    tools: {}
                }
            })
        ).toThrow('The tool catalogue has two entries named "screenshot".');
    });

    it('lists the engine-missing rows in the catalogue without a callable tool', () => {
        probeState.installed = false;

        const missing = createToolCatalogue({
            websearch: keylessSearch(),
            browser: createBrowserCatalogueRows({ enabled: true })
        });

        // An uninstalled engine never DROPS a row — it refuses to advertise it as ready. The
        // Browser rows are still in their kernel position (the catalogue's order is the
        // descriptor's, not the availability's), followed by the THREE canvas rows — which on this
        // host are the interesting neighbour: `canvas` and `userDraw` are callable with the opt-in
        // alone, so a host that has no Playwright still lists seven environment rows and can call
        // six different kinds of them (./canvas.ts). `POST /tools/browser` on this boot is an
        // `unconfigured` refusal rather than a call into a missing binary.
        const entries = [...missing.entries];

        expect(entries.slice(-7).map((entry) => entry.name)).toEqual([
            'screenshot',
            'browser',
            'userClick',
            'userType',
            'canvas',
            'userDraw',
            'userView'
        ]);

        for (const name of BROWSER_TOOL_NAMES) {
            expect(missing.find(name)?.availability).toEqual({
                state: 'unconfigured',
                hint: BROWSER_ENGINE_MISSING_HINT
            });
            expect(missing.tools[name]).toBeUndefined();
        }
    });
});

describe('browser toolbox posture', () => {
    it('projects the four browser rows only when the browser is opted in', () => {
        // The exact projection, order included: the family joins AFTER the web pair because
        // that is the kernel's registration order (descriptor order 255-258), and it joins as
        // FOUR names because one opt-in registers four tools.
        expect(declaredToolboxNames({ browser: true }).environmentTools).toEqual([
            'search',
            'fetch',
            'screenshot',
            'browser',
            'userClick',
            'userType'
        ]);

        // THE DIVERGENCE, pinned from both sides: an untouched toolbox (the shared
        // defaults) and a card that clears only the shared toolbox both project NO browser
        // row, because this row's fallback is FALSE and not `sharedToolbox`.
        expect(declaredToolboxNames({}).environmentTools).toEqual(['search', 'fetch']);
        expect(declaredToolboxNames({ sharedToolbox: true }).environmentTools).toEqual([
            'search',
            'fetch'
        ]);
        expect(declaredToolboxNames({ sharedToolbox: false }).environmentTools).toEqual([]);
        expect(
            declaredToolboxNames({ sharedToolbox: true, browser: false }).environmentTools
        ).toEqual(['search', 'fetch']);

        // An OBJECT posture is an opt-in too, and it adds exactly the four rows.
        expect(
            declaredToolboxNames({ browser: { allowedHosts: ['localhost'] } }).environmentTools
        ).toEqual(['search', 'fetch', 'screenshot', 'browser', 'userClick', 'userType']);

        // `tools` is unaffected: the browser family is environment rows, never shared
        // sources, so a card's tool list stays the shared set plus its own extras.
        expect(declaredToolboxNames({ browser: true }).tools).toEqual(
            declaredToolboxNames({}).tools
        );

        // THE CARD-FACING FILTER is the same array: a card advertises a browser door only
        // when its own declaration names it AND the catalogue can run it (./descriptor.ts),
        // and the filter's candidate set is exactly the six names above. Pinning the filter
        // list here is what keeps `environmentTools` and `coreTools` from being edited apart.
        // It also fixes the array's MEANING for the family that joined it on 2026-11-30: these are
        // the environment rows a wire run declares up front, which is why the THREE canvas doors are
        // not here (they are `searchable` / `alwaysDeclared: false` — ./toolbox.ts:291-314 records
        // the reasoning, and ./canvas.test.ts
        // `advertises the canvas trio as registered rows, never as a core declaration` pins the
        // three projections on one card). Adding them is an engine-posture decision, not a free
        // extension of this list.
        expect(CORE_ENVIRONMENT_TOOL_NAMES).toEqual([
            'search',
            'fetch',
            'screenshot',
            'browser',
            'userClick',
            'userType'
        ]);
    });

    it('registers every browser door only for a harness that asked for the browser', () => {
        const without = toolboxHarness({});

        expect(Object.keys(without.tools)).not.toContain('screenshot');

        const withBrowser = toolboxHarness({ browser: true });
        const registered = Object.keys(withBrowser.tools);

        // ALL FOUR, not just the render: one opt-in, one instance registry, four doors
        // (../../engine/harness.ts). A harness that registered `screenshot` alone would hand
        // `browser`'s ids to a tool that cannot see them.
        for (const name of BROWSER_TOOL_NAMES) {
            expect(registered).toContain(name);
            expect(withBrowser.tools[name]!.visibility).toBe('searchable');
        }

        // Registration ORDER is the kernel's, so the card's declaration
        // (`declaredToolboxNames` above) and the live `tools` record cannot disagree.
        expect(registered.filter((name) => (BROWSER_TOOL_NAMES as readonly string[]).includes(name))).toEqual([
            'screenshot',
            'browser',
            'userClick',
            'userType'
        ]);

        // A shared toolbox on its own must not widen the harness: this is the assertion
        // that fails the moment someone "fixes" `useBrowser` back to `?? useSharedToolbox`.
        const sharedOnly = toolboxHarness({ sharedToolbox: true });
        const sharedNames = Object.keys(sharedOnly.tools);

        for (const name of BROWSER_TOOL_NAMES) {
            expect(sharedNames).not.toContain(name);
        }
    });
});
