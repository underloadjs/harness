// The catalogue view of the canvas family — `canvas`, `userDraw`, `userView`.
//
// WHY THIS IS A SEPARATE MODULE, AND WHY IT LOOKS LIKE ./browser.ts
// ----------------------------------------------------------------
// The canvas family is the FOURTH environment-backed capability (2026-11-30 canvas-tool
// spec §12), and it walks the same server path the browser family walks: an opt-in that is
// DEFAULT-OFF because it is a capability rather than a credential, rows that are ALWAYS
// LISTED in both states, and a callable `tool` only when this host can really run the row.
// `./browser.ts` is the template and the reasoning there stays valid here; this header
// records only what differs, because a reader who assumes the two files are identical will
// "fix" the differences below and break the design.
//
// ONE CAPABILITY, THREE ROWS, ONE TOOLSET, ONE SURFACE ROUTER
// ------------------------------------------------------------
// `canvas` opens a retained vector surface and mints `canvas-N`; `userDraw` mutates that id;
// `userView` renders it. The three doors therefore share ONE instance registry, exactly as
// the four browser doors share theirs (../../engine/harness.ts): an id `canvas` reports is an
// id `userDraw` and `userView` act on. So this module builds them from ONE
// `createCanvasToolset(configuration, { surfaces })` and ONE `createSurfaceRouter()`, for the
// same reason the harness does (§6.5): registering three independent factories would hand a
// `canvas start` id to a `userDraw` row that cannot see it, and would open three registries
// where the cap counts one. The router is created here and the toolset's registry is
// registered into it by THIS module (`surfaces.register('canvas', …)`), which is the shape
// §12.1 states — the toolset never registers itself, so the one-registry-per-kind rule stays
// visible at the construction site.
//
// THE ONE REAL DIFFERENCE FROM THE BROWSER FAMILY: THE GATE IS PER-ROW, NOT PER-FAMILY
// -----------------------------------------------------------------------------------
// `browser` has one availability verdict for four rows, because a host without Chromium can
// neither render nor click. The canvas family splits:
//
//   - `canvas` and `userDraw` need NOTHING but the opt-in. They are a retained vector scene:
//     validation, an op log, a revision counter. Building the toolset loads no Playwright
//     (§7.5 — the module graph is Playwright-free, and the renderer is reached lazily), and a
//     draw never touches a browser process. So their rows are `available` whenever the host
//     opted in, WITH a callable tool, on a machine that has no Chromium at all.
//   - `userView` is the family's only deployment dependency: its default renderer is a
//     Playwright SVG rasterizer (§7.3). On a host without the module it fails with the
//     engine's install sentence, so advertising it `available` would be the dishonest row
//     the browser family's spec §5 forbids: a card the model reaches for and the server
//     refuses mid-run.
//
// That is why `createCanvasCatalogueRows` below resolves TWO verdicts from one opt-in, and
// why an enabled-but-headless host gets a family that WORKS twice and reports `unconfigured`
// once — with a hint naming the one member that is missing, not the family.
//
// NO ENDPOINT PROBE, NO LAUNCH PROBE. `./browser.ts` gained a reachability leg because an
// `endpoint` deployment can point at a Chromium that is not answering. A canvas has no
// endpoint posture of its own to be wrong about before the first call: `canvas`/`userDraw`
// start nothing external, and the ONE external resource `userView` may use is resolved by the
// same `isPlaywrightInstalled()` probe the browser rows already use (./playwright-probe.ts —
// reused, not duplicated, per §12.1). So there is no third verdict here, and no socket is
// ever opened by this module.
//
// ALL THREE ROWS ARE SESSION-BOUND, UNCONDITIONALLY — including `canvas` itself.
// -----------------------------------------------------------------------------
// This is the browser family's F3 rule with one row's worth of extra reasoning. The three
// doors address a `canvas-N` id that resolves only inside the harness that minted it
// (../../engine/tools/canvas/instances.ts mints and stores per harness, exactly as the browser
// registry does), so there is NO body a session-less `POST /api/v1/tools/{name}` could run
// against the shared server engine: a global `canvas start` would open a surface no session
// owns and no session's `dispose` would find. The flag is therefore set in EVERY state —
// enabled or not, renderable or not — and `../api.ts` reads it at the session gate, while
// `../api-reads.ts` projects it as `session_bound` and `execution.scope: 'session_required'`.
// The browser family's `screenshot` is the precedent for the OPPOSITE shape (a one-shot url
// render needs no session); the canvas family has no such row, because even its lifecycle row
// is an instance owner.
//
// ALWAYS LISTED, LIKE EVERY OTHER ENVIRONMENT ROW. `state` has no `'disabled'` arm
// (./types.ts `ToolAvailability`): "not asked for" and "asked for but not renderable" are
// carried by the HINT, because the operator's fix differs in each case and a hint is the one
// field a UI and a CLI already print verbatim (../api-reads.ts, ../cli/index.ts).
//
// NO ENVIRONMENT VARIABLE IS INVOLVED, so `availability.environment` is omitted rather than
// emitted as `[]` — an empty list would claim "these zero variables enable it".
//
// Cross-references:
//   - ../../engine/tools/canvas/index.ts    — createCanvasToolset + the three *_METADATA copies
//   - ../../engine/tools/canvas/instances.ts — the shared canvas instance registry
//   - ../../engine/tools/canvas/render.ts    — the renderer seam and its lazy Playwright leg
//   - ../../engine/tools/surface/router.ts   — createSurfaceRouter, the `surfaceId` contract
//   - ./playwright-probe.ts                  — the ONE `playwright` resolve probe (reused)
//   - ./index.ts                             — createToolCatalogue, the canvas row tail
//   - ./core.ts                              — the activation filter that keeps these rows unique
//   - ./toolbox.ts                           — `canvas` resolution (default false) and
//                                              CANVAS_TOOL_NAMES projected into `environmentTools`
//   - ./boot.ts                              — the boot/cross-check posture for `canvas`
//   - ../workers/protocol.ts                 — `LaneToolboxPosture.canvas`, the lane counterpart
//   - ../api-reads.ts                        — availability + session projection on the wire

import {
    CANVAS_METADATA,
    CANVAS_TOOL_NAME,
    createCanvasToolset,
    createSurfaceRouter,
    USER_DRAW_METADATA,
    USER_DRAW_TOOL_NAME,
    USER_VIEW_METADATA,
    USER_VIEW_TOOL_NAME
} from '../../engine/harness';
import type { CanvasToolConfiguration, Tool } from '../../engine/harness';
// The SAME probe the browser rows use (§12.1: "reuse the browser family's
// `isPlaywrightInstalled` probe; do not add a second probe"). It is imported as a binding so
// a test that mocks ./playwright-probe changes BOTH families' module leg through one seam,
// and it decides only the `userView` row here — `canvas`/`userDraw` never consult it.
import { isPlaywrightInstalled } from './playwright-probe';
import type { CatalogueEntry, ToolAvailability } from './types';

// Not enabled on this server: the rows are listed, and the fix is a configuration edit. Same
// voice as BROWSER_UNCONFIGURED_HINT (./browser.ts:111) — name the setting, never a value,
// and say a restart is required because `canvas` is resolved once per harness. It names the
// split explicitly, because the operator who turns the flag on gets TWO of the three rows
// working immediately and must not read a second surprise after the restart.
export const CANVAS_UNCONFIGURED_HINT =
    'Canvas tools are not enabled on this server. Set `canvas: true` and restart the harness server. `canvas` and `userDraw` need no browser; `userView` needs the optional `playwright` package and `yarn playwright install chromium`.';

// Drawing IS enabled here; only the look door is missing. The opt-in is not the problem, so
// the sentence says which member is affected and states the part that already works — the
// opposite claim from the browser family's engine-missing hint, where NOTHING in the family
// runs without Chromium. A host that installs Playwright later gets the third row on the next
// build; no other setting changes.
export const CANVAS_VIEW_ENGINE_MISSING_HINT =
    'Canvas drawing is enabled, but `userView` needs the optional `playwright` package and Chromium. Install it and run `yarn playwright install chromium`, then restart; `canvas` and `userDraw` still work without it.';

// The family's wire names, in the kernel's REGISTRATION order (§5: `canvas` 259, `userDraw`
// 260, `userView` 261 — the three rows immediately after the browser family's 255-258). This
// is the one list every consumer of "the canvas row" means, exactly as BROWSER_TOOL_NAMES is
// for the browser family: ./toolbox.ts projects it into `environmentTools`, ./registry.ts
// re-derives the posture from it on a restore, ./boot.ts cross-checks a card against it, and
// a catalogue whose rows are in a different order than a harness registers its tools is a
// catalogue whose Tools tab disagrees with the wire.
export const CANVAS_TOOL_NAMES = [
    CANVAS_TOOL_NAME,
    USER_DRAW_TOOL_NAME,
    USER_VIEW_TOOL_NAME
] as const;

export type CanvasToolName = (typeof CANVAS_TOOL_NAMES)[number];

// The static metadata per name, used for the LISTED-but-not-callable state (no tool exists,
// so the descriptor comes from the generated copy the runtime registration reads — the same
// rule ./browser.ts's STATIC_METADATA follows). Reading no environment, loading no engine and
// touching no browser is what makes the disabled rows free. The value type is the FOUR fields
// a row projects, so a row can never advertise a field the catalogue does not have.
const STATIC_METADATA: Record<CanvasToolName, Pick<CatalogueEntry, 'description' | 'tags' | 'visibility' | 'parameters'>> = {
    [CANVAS_TOOL_NAME]: CANVAS_METADATA,
    [USER_DRAW_TOOL_NAME]: USER_DRAW_METADATA,
    [USER_VIEW_TOOL_NAME]: USER_VIEW_METADATA
};

export type CanvasCatalogueOptions = {
    // Whether this deployment asks for the family at all. DEFAULTS TO FALSE, like `browser`:
    // `userView` needs a Chromium, and §11's rule ("a default harness must not advertise a
    // dead tool") decides the whole family rather than splitting the switch. `true` means
    // defaults; an OBJECT is the tool configuration (geometry caps, scene bounds, `maxBytes`,
    // the rasterizer's launch posture, or a `render` seam) — but unlike `browser` the OBJECT
    // form does NOT change the AVAILABILITY verdict, because no canvas posture can be
    // "pointed at a dead deployment" in a way this module could check without running the
    // tool. It only configures the tools and their bounds.
    enabled?: boolean;
    // Forwarded to createCanvasToolset verbatim. Building the toolset costs three closures
    // and one registry — Playwright loads lazily inside the first `userView` render
    // (../../engine/tools/canvas/render.ts), so this module stays importable, and this
    // builder stays runnable, on a host with no browser at all.
    configuration?: CanvasToolConfiguration;
};

// The configured tools (if any) and the always-present catalogue rows, one per family name.
// PLURAL by construction for the family reason in the header: one builder describes all three
// rows and the catalogue appends them together (./index.ts).
export type CanvasCatalogueRows = {
    entries: CatalogueEntry[];
    tools: Record<string, Tool>;
};

// The per-row availability, resolved once per builder call. TWO values because the family
// gates twice (see the header): `drawing` decides the `canvas` and `userDraw` rows, `view`
// decides `userView`. Exported through the row builder rather than as a standalone helper:
// unlike `browserAvailabilityFor` (./browser.ts) this verdict has no posture leg to answer, so
// a caller who wants it asks the builder, which is the only place that also knows whether a
// tool exists.
type CanvasAvailabilityPair = {
    drawing: ToolAvailability;
    view: ToolAvailability;
};

const canvasAvailabilityOf = (enabled: boolean): CanvasAvailabilityPair => {
    if (!enabled) {
        // ONE hint for all three rows: the fix is the flag, and after the flag the split
        // becomes visible on its own rows. Consulting the probe here would be wrong as well
        // as wasteful — a host that never opted in has no `userView` to be missing a renderer
        // for.
        const hint = { state: 'unconfigured' as const, hint: CANVAS_UNCONFIGURED_HINT };

        return { drawing: hint, view: hint };
    }

    // Enabled. Drawing needs no external resource, so `available` is the truth and not a
    // claim nobody verified: there is no binary, endpoint or credential between this row and
    // an op log, which is why — unlike the browser family's LOCAL arm — no "nobody launched
    // one" sentence belongs here.
    if (isPlaywrightInstalled()) {
        return { drawing: { state: 'available' }, view: { state: 'available' } };
    }

    // The headless arm: two rows work, one cannot, and the hint says exactly which.
    return {
        drawing: { state: 'available' },
        view: { state: 'unconfigured', hint: CANVAS_VIEW_ENGINE_MISSING_HINT }
    };
};

export const createCanvasCatalogueRows = (
    options: CanvasCatalogueOptions = {}
): CanvasCatalogueRows => {
    // DEFAULT FALSE — the `=== true` spelling, not the web pair's `!== false`, exactly as
    // ./browser.ts:323 does it. An absent `enabled` means the deployment never asked for the
    // family, and a Chromium-less default must not advertise three rows it cannot run.
    const enabled = options.enabled === true;

    const availability = canvasAvailabilityOf(enabled);

    // ONE router, ONE toolset, ONE canvas registry, three callable rows.
    //
    // The toolset is built whenever the family is ENABLED — including on a host with no
    // Playwright — because `createCanvasToolset` loads no engine (§7.5) and the two drawing
    // doors must be callable there. `userView`'s tool is withheld separately below: a `tool`
    // on a row is what makes it directly callable through `POST /tools/<name>`, and an
    // uninstalled renderer would turn that into a call-time HarnessError on a row the
    // catalogue advertised as ready.
    //
    // THE ROUTER REGISTRATION (§6.5, §12.1). The harness registers the browser and canvas
    // registries into ONE router at construction; this catalogue is its own construction site,
    // so it makes its own router and registers its own canvas registry, and the
    // one-registry-per-kind rule is enforced at this line (`register` throws on a duplicate
    // kind, so a fifth row or a second registry here is an immediate error, not a silent
    // shadowing). The router is otherwise invisible from here — it exists so `userDraw` and
    // `userView` can resolve a `surfaceId` to the registry that owns the id, which is precisely
    // what makes the three doors one family rather than three coincidences. A DISABLED family
    // registers nothing at all: the router below is created and dropped (one empty Map),
    // because the alternative — branching the two statements — buys nothing and reads worse
    // than the invariant it hides ("registration only ever happens next to a toolset").
    const surfaces = createSurfaceRouter();
    const toolset = enabled
        ? createCanvasToolset(options.configuration ?? {}, { surfaces })
        : undefined;

    if (toolset !== undefined) surfaces.register('canvas', toolset.instances);

    // The configured tools keyed by wire name, in family order. Written out rather than read
    // off the toolset with a dynamic key so a fourth row under this activation cannot silently
    // land in another tool's slot (the same reasoning as ./browser.ts:354-362).
    const configured: Record<CanvasToolName, Tool> | undefined =
        toolset === undefined
            ? undefined
            : {
                  [CANVAS_TOOL_NAME]: toolset.canvas,
                  [USER_DRAW_TOOL_NAME]: toolset.userDraw,
                  [USER_VIEW_TOOL_NAME]: toolset.userView
              };

    const entries: CatalogueEntry[] = [];
    const tools: Record<string, Tool> = {};

    for (const name of CANVAS_TOOL_NAMES) {
        // THE PER-ROW GATE: `userView`'s tool exists only when the renderer can be resolved.
        // `configured` above is complete; this is the one member the deployment dependency
        // removes, and it is what keeps the row's `tool` and its `availability` one fact.
        const renderable = name !== USER_VIEW_TOOL_NAME || availability.view.state === 'available';
        const tool = configured !== undefined && renderable ? configured[name] : undefined;

        // Metadata comes from the tool when it exists, so the descriptor and the callable
        // definition cannot disagree (a CONFIGURED description carries the configured caps —
        // the geometry maxima, the instance cap, `maxOpsPerCall`); from the static copy
        // otherwise. Visibility is `searchable` in both states: an opt-in capability whose
        // view call can cost seconds is reached through discovery, never declared on every
        // request (§5.1-§5.3).
        const metadata = STATIC_METADATA[name];

        entries.push({
            name,
            // One group for the whole family, so the Tools tab shows three rows that belong to
            // one capability rather than three capabilities. It is a NEW group value rather
            // than a fold into 'Browser' (./types.ts `ToolGroup`), because the availability
            // story differs per row here and is uniform there.
            group: 'Canvas',
            ...(tool === undefined ? {} : { tool }),
            description: tool?.description ?? metadata.description,
            tags: [...(tool?.tags ?? metadata.tags)],
            visibility: tool?.visibility ?? metadata.visibility ?? 'searchable',
            parameters: tool?.parameters ?? metadata.parameters ?? { type: 'object', properties: {} },
            // THE GATE FIELD, set here rather than copied by `entryOf` (./index.ts:240-248
            // snapshots other rows' metadata and never a `sessionBound`; these three entries
            // are pushed as literals at ./index.ts, so this line IS the wire value —
            // ../api-reads.ts `session_bound`, the `execution.scope: 'session_required'` detail,
            // and the 403 at ../api.ts's session gate). Unconditional, in every state: what
            // these three address is a `canvas-N` id in ONE harness's registry, and a row that
            // is `unconfigured` is no more session-less-callable than an idle one.
            sessionBound: true,
            availability: name === USER_VIEW_TOOL_NAME ? availability.view : availability.drawing
        });

        // Only a row with a tool is callable; `tools` is the map `createToolCatalogue` merges
        // into its call map, so an entry-less name never appears there.
        if (tool !== undefined) tools[name] = tool;
    }

    return { entries, tools };
};
