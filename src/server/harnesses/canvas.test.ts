// The canvas rows of the direct-call catalogue (2026-11-30 canvas-tool spec §11.8 / §12.1).
//
// WHAT THIS SUITE OWNS
// --------------------
// Four facts about the SERVER's advertisement of the canvas family, none about the renderer:
//
//   1. the family's THREE rows are ALWAYS listed, in both opt-in states, and the two
//      `unconfigured` hints carry two DIFFERENT fixes (./canvas.ts explains why
//      `ToolAvailability` has no 'disabled' arm);
//   2. the family is DEFAULT-OFF — the same deliberate divergence from `fetch` the browser
//      family states — so an unconfigured host lists `canvas`, `userDraw` and `userView` and can
//      call none of them, with the OPT-IN hint on all three;
//   3. THE GATE IS PER ROW, NOT PER FAMILY. This is the one place the canvas module differs from
//      ./browser.ts, and the arm the rest of this suite exists to pin: with the opt-in ON and NO
//      `playwright` module, `canvas` and `userDraw` are `available` WITH a callable tool (they are
//      a validated op log — no binary, no credential, no network), while `userView` is
//      `unconfigured` with the ENGINE hint and gets no tool in the call map. The browser family
//      cannot express that posture (a host without Chromium can neither render nor click), so it
//      has one verdict for four rows; copying that shape here would either advertise a `userView`
//      this machine cannot run, or hide two doors that work fine.
//   4. all THREE rows are session-bound in EVERY state — including the lifecycle row `canvas`
//      itself, which is the difference from the browser family's `screenshot`. The flag is what
//      turns a session-less `POST /api/v1/tools/{name}` into a 403 (../api.ts) and what
//      ../api-reads.ts projects as `session_bound` / `execution.scope: 'session_required'`, and
//      the reason is the same in every arm: what these three address is a `canvas-N` id in ONE
//      harness's registry (../../engine/tools/canvas/instances.ts mints per harness), so there is
//      no body a session-less global call could run against the shared server engine.
//
// ONE CAPABILITY, THREE ROWS, ONE TOOLSET, ONE SURFACE ROUTER. The rows are built together
// because the three doors share one canvas instance registry and one `SurfaceRouter` in the
// engine (../../engine/harness.ts), and ./canvas.ts mirrors that: one
// `createSurfaceRouter()` + one `createCanvasToolset()` per builder call, with the registry
// registered into the router BY the builder (§6.5). Two of the assertions below therefore run on
// the CALLABLE tools rather than on metadata: an id `canvas` reports is an id the SAME builder's
// `userDraw` acts on, and an id minted by a DIFFERENT builder's registry is refused — the
// family/unit fact and the registry-isolation fact in two lines.
//
// THE SEAM. `isPlaywrightInstalled` lives in ./playwright-probe.ts and is the ONE module leg this
// family consults, for `userView` alone (§12.1: "reuse the browser family's probe; do not add a
// second probe"). This repo DOES ship Playwright (a dev dependency plus an optional peer), so the
// un-mocked posture is "installed" and cannot answer the headless arm on its own; the mock below
// overrides ONLY that answer while a test asks for it, and `undefined` falls through to the real
// probe — so the production posture stays pinned un-mocked by the tests that follow. `canvas` and
// `userDraw` never consult the probe, and `canvasProbeStarts` staying empty in the disabled arm is
// how that claim is pinned rather than asserted.
//
// The full tool-name list of a live toolbox stays pinned in ./webfetch.test.ts (the registration
// ORDER contract); this suite asserts MEMBERSHIP, visibility and the row shape, so adding rows
// cannot silently reorder the rest.
//
// WHAT THE LAST SUITE ADDS (§11.8's "toolbox-sources.test.ts / tools.test.ts" bullet). The two
// files §11.8 names hold no environment-row coverage for ANY family — `tools.test.ts` is the demo
// tool bodies and `toolbox-sources.test.ts` is the compile-from-source path — so the canvas half of
// that bullet lives here, beside the rows it must agree with: `declaredToolboxNames` projection
// (order, the false floor, the object posture, and `CORE_ENVIRONMENT_TOOL_NAMES` staying at six
// names) and `createToolboxHarness` forwarding `canvas` into a real harness registration. See the
// block comment above that suite for the recorded decision about the card-facing filter.

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    agent,
    CANVAS_METADATA,
    CANVAS_TOOL_NAME,
    USER_DRAW_METADATA,
    USER_DRAW_TOOL_NAME,
    USER_VIEW_METADATA,
    USER_VIEW_TOOL_NAME
} from '../../engine/harness';
// The GENERATED copy of the three `registration` literals in
// `src/engine/tools/runtime/{canvas,userDraw,userView}.tool.ts` (`yarn tools:manifest` writes
// it). The session-bound pin below cross-checks the catalogue rows against it, so the flag is
// asserted against the same object the runtime registration reads rather than a hand-kept list.
import { BUILTIN_TOOL_DESCRIPTORS } from '../../engine/core/tool-manifest';
import { createToolCatalogue } from './index';
import {
    CANVAS_TOOL_NAMES,
    CANVAS_UNCONFIGURED_HINT,
    CANVAS_VIEW_ENGINE_MISSING_HINT,
    createCanvasCatalogueRows
} from './canvas';
// The two places a posture becomes a fact: the CARD projection (`declaredToolboxNames`) and the
// FACTORY (`createToolboxHarness`). The posture suite at the end of this file pins both, exactly
// as ./browser.test.ts does for the browser family, and `CORE_ENVIRONMENT_TOOL_NAMES` is imported
// to pin that the canvas trio is deliberately NOT part of that card-facing filter (§12.3).
import {
    CORE_ENVIRONMENT_TOOL_NAMES,
    createToolboxHarness,
    declaredToolboxNames,
    type ToolboxHarnessConfiguration
} from './toolbox';
import { isPlaywrightInstalled } from './playwright-probe';
import type { CatalogueEntry } from './types';
// For the COHERENCE case in the posture suite: the card's two projections (`tools` = registered,
// `coreTools` = declared) are decided here, so the six-name filter above is checked against the
// same seam a client reads (`../api.ts` renders this descriptor, and ../api-reads.ts reads
// `coreTools` to decide `declared`). A registry and the shipped cards are needed because a
// descriptor is only meaningful on a card that really declares the family.
import { describeHarness } from './descriptor';
import { createHarnessRegistry } from './registry';
import { presets } from './presets';
// The registry's unknown-id sentence, imported so the registry-isolation pin below can assert the
// EXACT refusal instead of "an error was thrown": an id from another harness's registry gets the
// same sentence the model gets from a live harness (../../engine/tools/canvas/instances.ts).
import { canvasUnknownIdMessage } from '../../engine/tools/canvas/instances';

// Which answer the probe gives: `false` = "this host cannot resolve `playwright`", `true` = "it
// can", `undefined` = "ask the real probe" (the production posture). `vi.hoisted` because the mock
// factory runs before this file's imports.
const probeState = vi.hoisted(() => ({ installed: undefined as boolean | undefined }));

// The seam: replaces ONE answer of ./playwright-probe.ts, spreads the real module back, and
// delegates unless a test has set an answer. Nothing else is stubbed — the hints, the row builder,
// the metadata, the surface router and the canvas registry stay the shipped code, so every
// assertion below is against production behaviour.
vi.mock('./playwright-probe', async (importOriginal) => {
    const actual = await importOriginal<typeof import('./playwright-probe')>();

    return {
        ...actual,
        isPlaywrightInstalled: () => probeState.installed ?? actual.isPlaywrightInstalled()
    };
});

// A simulated host must not leak into the next test: clearing the flag returns the suite to the
// un-mocked posture, which is what the honesty pins (and the rows' default) depend on.
afterEach(() => {
    probeState.installed = undefined;
});

// The family, in the order the kernel registers it (descriptor 259-261) and therefore the order
// ./canvas.ts lists it. Written as data — name + the static metadata copy its row must carry — so
// a row that swaps names, drops a door, or paints another door's descriptor onto itself fails
// against the SAME object the runtime registration reads. `sessionBound` is NOT data here: unlike
// the browser family's FAMILY table, this family sets the flag on EVERY row, in every state, so
// the pin lives in the arms loop instead of per row.
const FAMILY = [
    { name: CANVAS_TOOL_NAME, metadata: CANVAS_METADATA },
    { name: USER_DRAW_TOOL_NAME, metadata: USER_DRAW_METADATA },
    { name: USER_VIEW_TOOL_NAME, metadata: USER_VIEW_METADATA }
] as const;

// One row of the disabled family, spelled out: same group, same descriptor source, `searchable`
// in both states, and the hint that names the FLAG (not the install) as the fix.
const disabledEntry = (
    name: string,
    metadata: { description: string; tags: readonly string[]; visibility: 'core' | 'searchable'; parameters: Record<string, unknown> }
): CatalogueEntry => ({
    name,
    group: 'Canvas',
    description: metadata.description,
    tags: [...metadata.tags],
    visibility: 'searchable',
    parameters: metadata.parameters,
    sessionBound: true,
    availability: { state: 'unconfigured', hint: CANVAS_UNCONFIGURED_HINT }
});

describe('canvas catalogue rows', () => {
    it('lists all three rows as unconfigured with the opt-in hint when the host has not opted in', () => {
        const rows = createCanvasCatalogueRows();

        // THE FAMILY, ORDER INCLUDED: `canvas` (259), `userDraw` (260), `userView` (261) — the
        // three rows immediately after the browser family's 255-258, which is what keeps the
        // Tools tab and a live harness's `tools` record reading the same way.
        expect(rows.entries.map((entry) => entry.name)).toEqual(['canvas', 'userDraw', 'userView']);
        expect(CANVAS_TOOL_NAMES).toEqual(['canvas', 'userDraw', 'userView']);

        // DEFAULT FALSE: no `enabled` option means the deployment never asked for the family, so
        // every row degrades to the opt-in hint. Pinned as the WHOLE family against the SAME table
        // the runtime registration is read from (name + its own static metadata copy), so a row
        // that swaps names, drops a door, or paints another door's descriptor onto itself fails
        // here — and the tag/parameter lists are written out field by field inside
        // `disabledEntry`, so a descriptor that drifted from the shipped copy is visible too.
        expect(rows.entries).toEqual(FAMILY.map(({ name, metadata }) => disabledEntry(name, metadata)));

        // NOTHING IS CALLABLE, and no row carries a `tool` KEY at all (`toEqual` ignores an
        // explicit `undefined`, so the key check is what pins its absence). `POST
        // /api/v1/tools/canvas` on this boot is therefore the session refusal below, never a call
        // into a canvas nobody opted into.
        expect(rows.tools).toEqual({});

        for (const entry of rows.entries) {
            expect(entry.tool).toBeUndefined();
            expect(entry).not.toHaveProperty('tool');
        }

        // `enabled: false` states the same posture explicitly.
        expect(createCanvasCatalogueRows({ enabled: false })).toEqual(rows);

        // THE HINT IS THE FIX, AND IT NAMES BOTH HALFS. The sentence has to send an operator to
        // the flag AND tell them what the flag buys, because this family splits after the flag:
        // `canvas`/`userDraw` start working on the restart, `userView` needs the package. On the
        // DISABLED arm the probe is not consulted at all (a family nobody asked for has no
        // `userView` to be missing a renderer for), which is why the disabled rows show the opt-in
        // hint even on a headless host — pinned in the arm below.
        expect(CANVAS_UNCONFIGURED_HINT).toContain('canvas: true');
        expect(CANVAS_UNCONFIGURED_HINT).toContain('restart');
        expect(CANVAS_UNCONFIGURED_HINT).toContain('playwright');
        expect(CANVAS_UNCONFIGURED_HINT).not.toBe(CANVAS_VIEW_ENGINE_MISSING_HINT);
    });

    it('reports the probe honestly: Playwright resolves here, so all three rows are available', () => {
        // The honesty pin the spec's dishonest-row rule turns on. This repo installs Playwright,
        // so the synchronous resolve probe has to answer true and an enabled family must be fully
        // callable — a false here would advertise a `userView` this machine can in fact render.
        expect(isPlaywrightInstalled()).toBe(true);

        const rows = createCanvasCatalogueRows({ enabled: true });

        // THREE CALLABLE TOOLS, in family order. Unlike the browser family's four doors, these
        // three do NOT share one verdict in general — they share one here only because the probe
        // resolves, and the headless arm below is what proves the difference.
        expect(Object.keys(rows.tools)).toEqual(['canvas', 'userDraw', 'userView']);
        expect(rows.entries.map((entry) => entry.availability)).toEqual([
            { state: 'available' },
            { state: 'available' },
            { state: 'available' }
        ]);

        // THE DESCRIPTOR COMES FROM THE TOOL when a tool exists, so the row and the callable
        // definition cannot disagree (./canvas.ts). Asserted by reference rather than by copying
        // the engine's prose, which is also what makes the CONFIGURED arm below meaningful.
        for (const entry of rows.entries) {
            expect(entry.tool).toBeDefined();
            expect(entry.description).toBe(entry.tool!.description);
            expect(entry.parameters).toBe(entry.tool!.parameters);
            expect(entry.tags).toEqual([...entry.tool!.tags]);
            expect(entry.visibility).toBe('searchable');
            expect(entry.group).toBe('Canvas');
        }
    });

    it('splits the verdict on a host without Playwright: two rows callable, one unconfigured', () => {
        // THE ARM THIS FAMILY EXISTS TO PIN, and the one the browser family cannot express. The
        // operator HAS opted in and `playwright` cannot be resolved: `canvas` and `userDraw` must
        // stay `available` WITH a callable tool — they are a retained vector scene (validation, an
        // op log, a revision counter) and touch no browser process — while `userView` reports
        // `unconfigured` with the ENGINE hint and contributes nothing to the call map. Advertising
        // it `available` here would be the dishonest row the browser spec §5 forbids: a card the
        // model reaches for and the server refuses mid-run.
        probeState.installed = false;

        const rows = createCanvasCatalogueRows({ enabled: true, configuration: { maxInstances: 4 } });

        // The rows are still LISTED, in family order, with the descriptors they carry.
        expect(rows.entries.map((entry) => entry.name)).toEqual(['canvas', 'userDraw', 'userView']);
        expect(rows.entries.map((entry) => entry.availability)).toEqual([
            { state: 'available' },
            { state: 'available' },
            { state: 'unconfigured', hint: CANVAS_VIEW_ENGINE_MISSING_HINT }
        ]);

        // TWO CALLABLE DOORS, AND ONLY TWO. `userView`'s absence from this map is what keeps the
        // row's `tool` and its `availability` one fact: ./index.ts keys the call map on `tools`,
        // and ../api.ts invokes `entry.tool`, so a row the catalogue calls unconfigured is not
        // callable through `POST /api/v1/tools/{name}` either.
        expect(Object.keys(rows.tools)).toEqual(['canvas', 'userDraw']);

        const view = rows.entries[2]!;

        expect(view.tool).toBeUndefined();
        expect(view).not.toHaveProperty('tool');

        // THE HINT SAYS WHICH MEMBER IS MISSING AND WHAT STILL WORKS — the opposite claim from the
        // browser family's engine-missing hint, where NOTHING in the family runs. Pinning both
        // clauses is what stops a future edit from collapsing the two sentences into one.
        expect(CANVAS_VIEW_ENGINE_MISSING_HINT).toContain('userView');
        expect(CANVAS_VIEW_ENGINE_MISSING_HINT).toContain('yarn playwright install chromium');
        expect(CANVAS_VIEW_ENGINE_MISSING_HINT).toContain('canvas` and `userDraw` still work');
        expect(CANVAS_VIEW_ENGINE_MISSING_HINT).not.toContain('canvas: true');

        // THE ENABLED-NO-ENGINE ARM STILL SHOWS THE OPT-IN HINT WHEN THE FAMILY IS OFF. `enabled`
        // is checked first, so the probe is not even consulted: the two `unconfigured` arms are
        // DIFFERENT FIXES and must not collapse into one string.
        const optedOut = createCanvasCatalogueRows({ enabled: false });

        expect(optedOut.tools).toEqual({});

        for (const entry of optedOut.entries) {
            expect(entry.availability).toEqual({
                state: 'unconfigured',
                hint: CANVAS_UNCONFIGURED_HINT
            });
        }
    });

    it('reads an object posture as an opt-in, and takes the descriptor from the configured tool', () => {
        // THREE-STATE READ, exactly like `browser`'s: `{ maxInstances: 4 }` is ON with a
        // configuration, not an absence. Nothing about the VERDICT changes — no canvas posture can
        // be "pointed at a dead deployment" in a way this module could check without running the
        // tool (./canvas.ts `CanvasCatalogueOptions.enabled`), which is the difference from the
        // browser family's `endpoint` leg.
        probeState.installed = true;

        const configured = createCanvasCatalogueRows({
            enabled: true,
            configuration: { maxInstances: 4, maxWidth: 2048, maxOpsPerCall: 16 }
        });

        expect(Object.keys(configured.tools)).toEqual(['canvas', 'userDraw', 'userView']);
        expect(configured.entries.map((entry) => entry.availability)).toEqual([
            { state: 'available' },
            { state: 'available' },
            { state: 'available' }
        ]);

        // THE CONFIGURED DESCRIPTION IS THE CONFIGURED ONE: the row and the callable definition
        // agree by construction (./canvas.ts), and the two doors whose limits the configuration
        // changes state DIFFERENT limits from the default family — the instance cap in `canvas`'s
        // sentence (§5.1) and the batch bound in `userDraw`'s schema (§5.2's `maxOpsPerCall` →
        // `ops.maxItems`). Asserted against a DEFAULTS build rather than against prose, so the pin
        // survives a wording pass and still fails a row that stamp the static copy onto a
        // configured tool.
        const defaults = createCanvasCatalogueRows({ enabled: true });

        for (const name of CANVAS_TOOL_NAMES) {
            const row = configured.entries.find((entry) => entry.name === name)!;
            const plain = defaults.entries.find((entry) => entry.name === name)!;

            expect(row.description).toBe(row.tool!.description);
            expect(plain.description).toBe(plain.tool!.description);
        }

        expect(
            configured.entries.find((entry) => entry.name === CANVAS_TOOL_NAME)!.description
        ).not.toBe(defaults.entries.find((entry) => entry.name === CANVAS_TOOL_NAME)!.description);
        expect(
            configured.entries.find((entry) => entry.name === USER_DRAW_TOOL_NAME)!.description
        ).not.toBe(defaults.entries.find((entry) => entry.name === USER_DRAW_TOOL_NAME)!.description);

        // THE SCHEMA CARRIES THE CONFIGURED BATCH BOUND, not only the description: a model that
        // reads `ops.maxItems: 16` from this row is reading the limit the server will enforce,
        // which is the whole point of registering the CONFIGURED operation
        // (§5.1's "configured metadata" paragraph).
        expect(
            (
                configured.tools[USER_DRAW_TOOL_NAME]!.parameters as {
                    properties: { ops: { maxItems: number } };
                }
            ).properties.ops.maxItems
        ).toBe(16);

        // THE PROBE IS STILL THE GATE FOR `userView`, EVEN WITH A `render` SEAM (§12.1 states the
        // verdict as "enabled AND `isPlaywrightInstalled()`"). A deployment that supplies its own
        // rasterizer therefore still sees the engine hint on a Playwright-less host and gets no
        // tool in the call map: the family's availability story stays one fact an operator can
        // reason about, and the seam stays a configuration rather than a deployment claim. Pinned
        // deliberately, so "make `render` count as installed" is a decision someone makes on
        // purpose rather than a quiet side effect.
        probeState.installed = false;

        const seam = createCanvasCatalogueRows({
            enabled: true,
            configuration: { render: async () => ({ capture: async () => ({ data: new Uint8Array(0), mime: 'image/png' }), close: async () => undefined }) }
        });

        expect(seam.entries[2]!.availability).toEqual({
            state: 'unconfigured',
            hint: CANVAS_VIEW_ENGINE_MISSING_HINT
        });
        expect(Object.keys(seam.tools)).toEqual(['canvas', 'userDraw']);
    });

    it('marks all three rows session-bound on every arm, and agrees with the runtime manifest', () => {
        // THE FIELD THAT GATES THE DOOR. `sessionBound` on a row is what ../api.ts reads to answer
        // a session-less `POST /api/v1/tools/{name}` with 403, and what ../api-reads.ts projects as
        // `session_bound` and `execution.scope: 'session_required'`. These three entries are pushed
        // into the catalogue as literals (./index.ts), not through `entryOf` — which snapshots
        // metadata and never a `sessionBound` — so THIS builder is where the wire value is decided.
        //
        // Pinned across every arm because the claim is unconditional, and note the one row a
        // reader will query: `canvas` ITSELF. It is the family's lifecycle door, but it mints an id
        // in one harness's registry, so a session-less `canvas start` would open a surface no
        // session owns and no session's dispose would find. That is why this family has NO
        // `screenshot`-shaped one-shot row (./types.ts `CatalogueEntry`).
        const arms = [
            createCanvasCatalogueRows(),
            createCanvasCatalogueRows({ enabled: false }),
            createCanvasCatalogueRows({ enabled: true })
        ];

        probeState.installed = false;

        arms.push(createCanvasCatalogueRows({ enabled: true, configuration: { maxInstances: 2 } }));

        probeState.installed = true;

        arms.push(createCanvasCatalogueRows({ enabled: true }));
        probeState.installed = undefined;

        for (const rows of arms) {
            expect(rows.entries.map((entry) => entry.name)).toEqual([
                'canvas',
                'userDraw',
                'userView'
            ]);
            // `true` on all THREE — and `true`, not `undefined`, because the builder SETS it.
            expect(rows.entries.map((entry) => entry.sessionBound)).toEqual([true, true, true]);
        }

        // THE RUNTIME REGISTRATION DECLARES THE SAME FLAG for the same three tools, so a harness's
        // own descriptor and the server's row cannot disagree about who may call these names
        // without a session. The manifest is the generated copy of the three `registration`
        // literals (../../engine/tools/runtime/*.tool.ts), read here rather than re-declared, so a
        // drift between the two families fails loudly.
        expect(
            Object.fromEntries(
                CANVAS_TOOL_NAMES.map((name) => [
                    name,
                    BUILTIN_TOOL_DESCRIPTORS.find((row) => row.name === name)?.sessionBound === true
                ])
            )
        ).toEqual({ canvas: true, userDraw: true, userView: true });

        // The manifest rows exist at all — i.e. the scanner saw the three entries, and the
        // catalogue is not the only place these names are known.
        for (const name of CANVAS_TOOL_NAMES) {
            expect(BUILTIN_TOOL_DESCRIPTORS.find((row) => row.name === name)).toBeDefined();
        }
    });

    it('builds one family per call: one registry, and ids that do not cross', async () => {
        // WHY ONE TOOLSET AND ONE SURFACE ROUTER MATTERS ON THE SERVER. Three independent factory
        // calls would hand a `canvas start` id to a `userDraw` that cannot see it (§12.1's reason
        // for building the family once). The fact is only visible on the CALLABLE tools, so this
        // test calls them: the ids one builder mints belong to that builder's registry, and the
        // refusal for an id from ANOTHER registry is the engine's own unknown-id sentence — the
        // same sentence a live harness gives the model.
        const rows = createCanvasCatalogueRows({ enabled: true });
        const started = (await rows.tools.canvas!({ action: 'start' })) as {
            id: string;
            width: number;
            height: number;
            background: string;
            revision: number;
            ops: number;
        };

        // THE DEFAULTS THE SERVER ADVERTISES ARE THE DEFAULTS THE TOOL USES (spec §5.1): a row that
        // promises one thing and opens another is the dishonest-row rule again.
        expect(started).toEqual({
            id: 'canvas-1',
            width: 1024,
            height: 768,
            background: '#ffffff',
            revision: 0,
            ops: 0
        });

        const drawn = (await rows.tools.userDraw!({
            surfaceId: started.id,
            ops: [{ type: 'rect', x: 10, y: 20, width: 100, height: 50 }]
        })) as Record<string, unknown>;

        // ONE FAMILY: the id `canvas` returned is the id `userDraw` acted on. `clipped: false`
        // because the rect is inside the surface, and NO media key anywhere — §2's rule, visible
        // here because the SERVER's call map hands this very tool to `POST /api/v1/tools/userDraw`.
        expect(drawn).toMatchObject({ surfaceId: 'canvas-1', applied: 1, revision: 1, sceneOps: 1, clipped: false });
        expect(drawn).not.toHaveProperty('attachments');
        expect(drawn).not.toHaveProperty('data');
        expect(drawn).not.toHaveProperty('media');

        // `list` reports the surface the SAME builder opened, and nothing else — the cap counts one
        // registry, not one process.
        const listed = (await rows.tools.canvas!({ action: 'list' })) as { canvases: { id: string }[] };

        expect(listed.canvases.map((entry) => entry.id)).toEqual(['canvas-1']);

        // A SECOND BUILDER IS A SECOND FAMILY: its registry has never seen `canvas-1`, so the
        // refusal is the engine's unknown-id sentence rather than a silent success against some
        // other surface. Two sessions' catalogues could not share a surface either, and this is the
        // same reason the rows are session-bound.
        const other = createCanvasCatalogueRows({ enabled: true });

        await expect(other.tools.userDraw!({ surfaceId: 'canvas-1', ops: [{ type: 'rect', x: 0, y: 0, width: 8, height: 8 }] })).rejects.toThrow(
            canvasUnknownIdMessage('canvas-1')
        );
    });

    it('merges the canvas rows after the browser rows and the canvas tools into the call map', () => {
        // THE CATALOGUE SIDE OF §12.2: the rows are appended AFTER the four browser doors (the
        // display order is the kernel's registration order), and the call map gains a name exactly
        // when that row advertised `available` — PER ROW, which on a headless host means
        // `canvas`/`userDraw` in the map and `userView` not.
        probeState.installed = false;

        const canvas = createCanvasCatalogueRows({ enabled: true });
        const catalogue = createToolCatalogue({ canvas });

        expect(catalogue.entries.map((entry) => entry.name).slice(-7)).toEqual([
            'screenshot',
            'browser',
            'userClick',
            'userType',
            'canvas',
            'userDraw',
            'userView'
        ]);

        // THE CALL MAP IS THE AVAILABLE SET, per row — the family's whole difference from the
        // browser block, which adds all four names or none.
        expect(Object.keys(catalogue.tools).filter((name) => (CANVAS_TOOL_NAMES as readonly string[]).includes(name))).toEqual([
            'canvas',
            'userDraw'
        ]);

        for (const name of ['canvas', 'userDraw', 'userView']) {
            const entry = catalogue.find(name)!;
            const source = canvas.entries.find((row) => row.name === name)!;

            // The entry is pushed UNCHANGED (./index.ts), so the group, the flag and the verdict a
            // client reads are the ones this builder decided — no `entryOf` re-projection.
            expect(entry).toBe(source);
            expect(entry.group).toBe('Canvas');
            expect(entry.sessionBound).toBe(true);
        }

        // A catalogue that was handed an ENABLED family on a host where the probe resolves carries
        // all three, and each row keeps its tool beside the flag.
        probeState.installed = true;

        const full = createToolCatalogue({ canvas: createCanvasCatalogueRows({ enabled: true }) });

        expect(Object.keys(full.tools).filter((name) => (CANVAS_TOOL_NAMES as readonly string[]).includes(name))).toEqual([
            'canvas',
            'userDraw',
            'userView'
        ]);

        for (const name of CANVAS_TOOL_NAMES) {
            expect(full.find(name)!.tool).toBe(full.tools[name]);
            expect(full.find(name)!.availability).toEqual({ state: 'available' });
        }
    });
});

// ---------------------------------------------------------------------------
// THE TOOLBOX POSTURE (§11.8 / §12.3) — the half `toolbox-sources.test.ts` and
// `tools.test.ts` do not cover for ANY environment family.
//
// This is the same pair of promises ./browser.test.ts `describe('browser toolbox
// posture')` pins for its family, and it lives here for the same reason: the projection
// (`declaredToolboxNames`) and the factory (`createToolboxHarness`) are the two places where a
// card's DECLARATION and its harness's REGISTRATION are decided, so a canvas family that skips
// them can advertise a row its harness never registers — or the reverse.
//
// WHY `CORE_ENVIRONMENT_TOOL_NAMES` STAYS AT SIX NAMES (the recorded decision, toolbox.ts:291-314):
// that array is the candidate set of `coreToolNames`, and `coreTools` has one pinned meaning in
// this build — ./presets.test.ts `descriptor coreTools agrees with the runtime core declarations`
// asserts it EQUALS the tools a card's harness registers with `visibility === 'core'`. The two web
// rows qualify (`search.tool.ts:21,46`, `fetch.tool.ts:17,40`: core + `alwaysDeclared: true`); the
// three canvas doors do NOT (§5.1-§5.3 keeps them `searchable` + `alwaysDeclared: false` —
// `canvas.tool.ts:32,105`, `userDraw.tool.ts:38,221`, `userView.tool.ts:35,109`), so the kernel
// never puts them in context on every request and §12.6 puts the trio in `environmentTools`
// instead. Adding them to the filter would advertise three rows the runtime declares searchable, on
// every card, and mislabel `declared` on every session row (../api-reads.ts:1253,1304). The case
// `advertises the canvas trio as registered rows, never as a core declaration` pins all three
// projections on ONE card so this stays a checked decision rather than a comment.
// ---------------------------------------------------------------------------

const SETTINGS = { baseURL: 'http://provider.test/v1', apiKey: '', model: 'test-model' };
const progress = async () => undefined;

// The posture knobs this suite moves, spelled as `Pick`s so the helper cannot quietly gain a
// default that changes an environment verdict.
type ToolboxPosture = Pick<ToolboxHarnessConfiguration, 'sharedToolbox' | 'websearch' | 'webfetch' | 'browser' | 'canvas'>;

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

describe('canvas toolbox posture', () => {
    it('projects the three canvas rows only when the canvas family is opted in', () => {
        // THE EXACT PROJECTION, ORDER INCLUDED: the trio joins AFTER the web pair and (below)
        // after the browser four, because the display/declaration order is the kernel's
        // registration order — canvas 259, userDraw 260, userView 261
        // (./canvas.ts `CANVAS_TOOL_NAMES`) — and it joins as THREE names because one opt-in
        // registers three tools over one canvas registry and one `SurfaceRouter`.
        expect(declaredToolboxNames({ canvas: true }).environmentTools).toEqual([
            'search',
            'fetch',
            'canvas',
            'userDraw',
            'userView'
        ]);

        // THE FALSE FLOOR, from both sides: an untouched toolbox and a card that clears only the
        // shared toolbox both project NO canvas row, and a shared toolbox alone does NOT widen
        // the projection. This is the assertion that fails the moment someone "fixes" `useCanvas`
        // to `?? useSharedToolbox` (./toolbox.ts records why: one of the three doors renders
        // through the optional `playwright` package).
        expect(declaredToolboxNames({}).environmentTools).toEqual(['search', 'fetch']);
        expect(declaredToolboxNames({ sharedToolbox: true }).environmentTools).toEqual(['search', 'fetch']);
        expect(declaredToolboxNames({ sharedToolbox: false }).environmentTools).toEqual([]);
        expect(declaredToolboxNames({ sharedToolbox: true, canvas: false }).environmentTools).toEqual([
            'search',
            'fetch'
        ]);

        // AN OBJECT POSTURE IS AN OPT-IN TOO, and it adds exactly the three rows — the same
        // three-state read the browser family uses, because a configuration is not an absence.
        expect(declaredToolboxNames({ canvas: { maxInstances: 4 } }).environmentTools).toEqual([
            'search',
            'fetch',
            'canvas',
            'userDraw',
            'userView'
        ]);

        // THE TWO FAMILIES SIDE BY SIDE, which is the shipped live-card posture
        // (./presets.ts `LIVE_CARD_TOOLBOX`). The relative order is the point: a card that
        // advertises the nine rows must advertise them in the order its harness registers them,
        // and this array is that order — the six ./browser.test.ts pins, then the three here.
        expect(declaredToolboxNames({ browser: true, canvas: true }).environmentTools).toEqual([
            'search',
            'fetch',
            'screenshot',
            'browser',
            'userClick',
            'userType',
            'canvas',
            'userDraw',
            'userView'
        ]);

        // `tools` is unaffected: the canvas family is environment rows, never shared sources, so
        // a card's tool list stays the shared set plus its own extras whatever the posture says.
        expect(declaredToolboxNames({ canvas: true }).tools).toEqual(declaredToolboxNames({}).tools);

        // THE CARD-FACING FILTER IS UNCHANGED — six names, no canvas trio. See the block header
        // for why §12.3 does not ask for this array to grow, and the case below for the RUNTIME
        // posture that makes it a decision rather than an oversight.
        expect(CORE_ENVIRONMENT_TOOL_NAMES).toEqual([
            'search',
            'fetch',
            'screenshot',
            'browser',
            'userClick',
            'userType'
        ]);
    });

    it('advertises the canvas trio as registered rows, never as a core declaration', () => {
        // THE COHERENCE THE SIX-NAME FILTER ABOVE ASSERTS, pinned from the CARD'S SIDE (the filter
        // pin only shows the candidate list). Three projections have to agree about these three
        // names, and this case reads all three on ONE card:
        //   1. `descriptor.tools` — "what this card REGISTERS": the trio is here, because the card
        //      declares it (`environmentTools`) AND this catalogue can run it (./descriptor.ts:85-90
        //      pairs exactly those two);
        //   2. `descriptor.coreTools` — "what the wire puts in context on EVERY request"
        //      (../api-reads.ts:1253,1304 reads this as `declared`): the trio is NOT here, because
        //      `coreToolNames` (./toolbox.ts) only projects `CORE_ENVIRONMENT_TOOL_NAMES`;
        //   3. the RUNTIME harness — the authority ./presets.test.ts
        //      `descriptor coreTools agrees with the runtime core declarations` pins: `coreTools`
        //      must equal the tools this card's harness registers with `visibility === 'core'`, and
        //      the three doors are `searchable` there (`src/engine/tools/runtime/
        //      {canvas,userDraw,userView}.tool.ts`), so the model reaches them through `toolRequest`.
        // A host that added the trio to the filter would break (3) on every canvas card while (1)
        // stayed correct — which is the silent mistake this case exists to catch.
        vi.stubEnv('EXA_API_KEY', '');
        vi.stubEnv('TAVILY_API_KEY', '');
        probeState.installed = true;

        const card = createHarnessRegistry(presets, {
            creation: { sharedToolbox: true, canvas: true }
        }).create({ name: 'canvas-card', agents: ['research'] });

        const descriptor = describeHarness(card, createToolCatalogue({ canvas: createCanvasCatalogueRows({ enabled: true }) }));

        // (1) REGISTERED, in declaration order, because the catalogue can run all three on this
        // host (the probe is installed, so even `userView` carries a callable tool — ./canvas.ts).
        expect(descriptor.tools.filter((name) => (CANVAS_TOOL_NAMES as readonly string[]).includes(name))).toEqual([
            'canvas',
            'userDraw',
            'userView'
        ]);

        // (2) NOT DECLARED, pinned as an exact array rather than a filter so the whole card-facing
        // core set is fixed: the bootstrap pair, the five core file presets this shared toolbox
        // registers, `fetch` (no key needed — ./catalogue.test.ts pins the default entry as
        // executable), and NO canvas name. A single-rank card declares no `delegate`
        // (./toolbox.ts `ranksDeclareDelegation`).
        expect(descriptor.coreTools).toEqual([
            'toolRequest',
            'tasks',
            'read',
            'write',
            'edit',
            'glob',
            'grep',
            'fetch'
        ]);

        // (3) THE AGREEMENT. Keyless, so `search` is neither registered nor declared on either
        // side, and the descriptor's declared set is exactly the harness's core-visibility set.
        const harness = card.create(SETTINGS, progress);

        expect(Object.values(harness.tools).filter((tool) => tool.visibility === 'core').map((tool) => tool.name)).toEqual(
            descriptor.coreTools
        );

        for (const name of CANVAS_TOOL_NAMES) {
            // The card REGISTERS all three (a canvas-on factory, probe or no probe), and all three
            // are searchable — the runtime fact that keeps them out of `coreTools`.
            expect(harness.tools[name]!.visibility).toBe('searchable');
        }

        // THE CONTRAST, stated where the trio is being discussed: the two web rows in the same
        // `environmentTools` list ARE core declarations
        // (`src/engine/tools/runtime/search.tool.ts:21,46` and `fetch.tool.ts:17,40` —
        // `visibility: 'core'`, `alwaysDeclared: true`), and `fetch` reaches `coreTools` here
        // precisely because the catalogue can run it. The filter's six names are therefore "the
        // environment rows that are core on the wire", and the canvas family does not belong in it.
        expect(card.environmentTools).toEqual(['search', 'fetch', 'canvas', 'userDraw', 'userView']);
        expect(descriptor.coreTools).toContain('fetch');
        expect(descriptor.coreTools).not.toContain('search');
    });

    it('registers every canvas door only for a harness that asked for the canvas family', () => {
        const without = toolboxHarness({});

        // Not one of the three: an untouched toolbox is the library default, and the default is
        // OFF (./toolbox.ts `useCanvas`, spec §12.3).
        for (const name of CANVAS_TOOL_NAMES) {
            expect(without.tools[name]).toBeUndefined();
        }

        const withCanvas = toolboxHarness({ canvas: true });
        const registered = Object.keys(withCanvas.tools);

        // ALL THREE, not just the lifecycle door: one opt-in, one canvas instance registry, one
        // `SurfaceRouter`, three doors (docs/tasks/2026-11-30-canvas-tool.md §10.4). A harness
        // that registered `canvas` alone would hand `canvas-N` ids to a surface nothing can draw
        // on or look at.
        for (const name of CANVAS_TOOL_NAMES) {
            expect(registered).toContain(name);
            expect(withCanvas.tools[name]!.visibility).toBe('searchable');
        }

        // REGISTRATION ORDER is the kernel's, so the card's declaration (`declaredToolboxNames`
        // above), the catalogue tail (./index.ts) and a live harness's `tools` record cannot
        // disagree about which order the family is in.
        expect(registered.filter((name) => (CANVAS_TOOL_NAMES as readonly string[]).includes(name))).toEqual([
            'canvas',
            'userDraw',
            'userView'
        ]);

        // A SHARED TOOLBOX ALONE must not widen the harness — the factory-level twin of the
        // projection assertion above.
        const sharedOnly = toolboxHarness({ sharedToolbox: true });

        for (const name of CANVAS_TOOL_NAMES) {
            expect(sharedOnly.tools[name]).toBeUndefined();
        }

        // THE PROBE IS NOT A REGISTRATION GATE, and this is the family's whole difference from
        // `browser`. `isPlaywrightInstalled()` decides only what the SERVER advertises for a
        // direct catalogue call (§12.1); the kernel registers the three tools from the posture
        // alone (§10.4 reads `configuration.canvas`, never a module probe). The renderer loads
        // Playwright LAZILY, on the first `userView`, so a headless host gets a registered — and
        // failing — `userView` rather than a hidden one. The probe is therefore forced OFF for
        // this block: the arm a catalogue-only mock would otherwise leave open, and the reason
        // the object posture (not just `true`) is the value under test.
        probeState.installed = false;

        expect(isPlaywrightInstalled()).toBe(false);

        const headless = toolboxHarness({ canvas: { maxWidth: 2048 } });

        for (const name of CANVAS_TOOL_NAMES) {
            expect(Object.keys(headless.tools)).toContain(name);
        }

        // ...while the SAME host's direct-call catalogue still refuses to advertise `userView`
        // (./canvas.ts), so the two surfaces state their own truth instead of copying each other.
        const rows = createCanvasCatalogueRows({ enabled: true, configuration: { maxWidth: 2048 } });

        expect(rows.entries.find((entry) => entry.name === 'userView')!.availability).toEqual({
            state: 'unconfigured',
            hint: CANVAS_VIEW_ENGINE_MISSING_HINT
        });
        expect(rows.tools.userView).toBeUndefined();

        probeState.installed = undefined;
    });
});
