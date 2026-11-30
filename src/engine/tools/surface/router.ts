// THE SURFACE ROUTER — one per harness: the id grammar every `user*` verb shares, the
// capability table the verbs check, and the three sentences a wrong surface earns
// (2026-11-30 canvas-tool brief §6, task T9).
//
// WHAT THIS FILE OWNS
// -------------------
// The `user*` family is now MULTI-SURFACE: the verb names a HUMAN ACTION (click, type,
// draw, view) and `surfaceId` names the thing it acts on. That only works if one object
// answers "what kind of surface is `canvas-1`, and can this verb run against it" for
// every verb, so the answer lives here instead of being re-derived in four tool bodies.
// The router holds a `Map<SurfaceKind, registry>`; it owns NO lifecycle and has no
// `dispose` (§6.3) — the registries dispose themselves, and the harness tears them down.
//
// WHY THE ROUTER DOES NOT CHECK LIVENESS (§6.3)
// ---------------------------------------------
// `resolve("browser-9")` succeeds whenever a browser registry is configured, even when
// that id was never issued or was killed. That is deliberate: the browser family's
// unknown-id sentence (`browser has no live instance "browser-9"; …`) is a pinned
// contract in ./../browser/instances.ts, and a generic router sentence in front of it
// would either paraphrase that text badly or replace it and break the pins. So the
// router answers the KIND question it is actually authoritative about, and the typed
// registry owns the id. `userDraw` and `userView` therefore still hit the canvas
// registry's own unknown-id sentence, exactly as §5.2 requires.
//
// WHY ONE REGISTRY PER KIND IS A THROW, NOT A REFUSAL
// --------------------------------------------------
// `register` runs at harness construction, never on a model's argument. Two browser
// registries in one harness would make `browser-1` ambiguous — the ids are per-registry,
// so two registries both mint `browser-1` and the transcript cannot say which one a
// later call means. That is a construction bug, and the host that wrote it wants a
// throw at the construction site, not a tool that quietly addresses the wrong registry.
//
// WHY THE GAME KIND EXISTS AT ALL (§3, non-goals)
// ----------------------------------------------
// `game-N` is RESERVED: the id grammar accepts it so a future surface does not have to
// rename itself, and every verb refuses it with the same sentence. A real-time game does
// not fit the per-call tool loop, so nothing here is designed for it beyond the refusal.
//
// Cross-references:
//   - ../../types                        — `SurfaceKind` / `SurfaceCapabilities`
//   - ../browser/instances.ts            — the registry `register('browser', …)` holds
//   - ../canvas/instances.ts             — the registry `register('canvas', …)` holds,
//                                          and `canvasUnknownIdMessage` the verbs reuse
//   - ./index.ts                         — `createUserViewTool`, the v1 canvas camera
//   - ../canvas/index.ts                 — `createCanvasTool` / `createUserDrawTool`
//   - ../browser/index.ts                — `userClick`/`userType`, which accept
//                                          `surfaceId` as an alias of `browserId` (T10)
//   - ../../harness.ts                   — creates the router before the toolsets and
//                                          registers each toolset's registry explicitly

import { HarnessError } from '../../util';
import type { SurfaceCapabilities, SurfaceKind } from '../../types';
import type { BrowserInstanceRegistry } from '../browser/instances';
import type { CanvasInstanceRegistry } from '../canvas/instances';

// The schema string (JSON Schema `pattern`) and the live expression the body checks.
// The runtime's schema validation does NOT enforce `pattern` (./../canvas/instances.ts:140
// states the same rule for `canvas-N`), so every verb re-checks the shape here — and one
// constant means the four `user*` schemas and the four bodies cannot drift apart.
export const SURFACE_ID_PATTERN = '^(browser|canvas|game)-[0-9]+$';

const SURFACE_ID_EXPRESSION = /^(browser|canvas|game)-[0-9]+$/u;

// The three kinds, in catalogue order. Exported so a host (or a test) can enumerate the
// table without importing the type and guessing at it.
export const SURFACE_KINDS: readonly SurfaceKind[] = ['browser', 'canvas', 'game'];

// THE CAPABILITY TABLE (§6.4), as data. A verb checks a capability rather than switching
// on a kind string, so the refusal it produces can name the missing capability as well as
// the kind — and a new kind only has to appear in this table.
//
//   browser — a pointer is a CSS `selector` inside a page, the keyboard works, drawing has
//             no meaning, and "view" is the `screenshot` tool's `browserId` capture.
//   canvas  — a pointer is x/y in the canvas' own space (there is no DOM to select), there
//             is no keyboard at all, `userDraw` owns the drawing, and `userView` owns the
//             look.
//   game    — reserved: `both` pointer modes and a keyboard, because a game is the one
//             surface where a coordinate and a selector could both be meaningful. No tool
//             reaches it in v1.
export const SURFACE_CAPABILITIES: Record<SurfaceKind, SurfaceCapabilities> = {
    browser: { pointer: 'selector', keyboard: true, draw: false, view: true },
    canvas: { pointer: 'coordinates', keyboard: false, draw: true, view: true },
    game: { pointer: 'both', keyboard: true, draw: false, view: true }
};

// ---------------------------------------------------------------------------
// The three sentences (§6.3). Exported so the verbs quote the same text rather than
// paraphrasing it, and so a test can pin each one whole.
// ---------------------------------------------------------------------------

// A value quoted back in a refusal: never a stack, never a truncated object, and a
// non-finite number spelled out before `JSON.stringify` turns it into `null` (the rule
// ../canvas/instances.ts:190 applies for the same reason).
const quoted = (value: unknown): string => {
    if (typeof value === 'number' && !Number.isFinite(value)) return String(value);

    try {
        const json = JSON.stringify(value);

        return json === undefined ? String(value) : json;
    } catch {
        return String(value);
    }
};

const fail = (message: string): never => {
    throw new HarnessError(message);
};

// A malformed id (§6.3): the sentence names the ACCEPTED SHAPE, because the caller's
// mistake is almost always an invented name ("my-canvas", "canvas_1") rather than a dead
// one, and "no live instance" would send it looking for a canvas it never opened.
export const surfaceIdShapeMessage = (id: unknown): string =>
    `a surface id must look like "browser-1", "canvas-1" or "game-1"; got ${quoted(id)}.`;

// The reserved kind (§6.3). It says plainly that NOTHING implements it, so the reader
// does not go looking for the game tool that would take this id.
export const surfaceReservedMessage = (id: string): string =>
    `${id} is a game surface; game surfaces are reserved and not implemented, so no tool on this harness can act on them.`;

// A kind with no registry (§6.3, verbatim). The remedy is the configuration key, quoted,
// because the person who can act on it is the operator editing that block.
export const surfaceUnconfiguredMessage = (kind: SurfaceKind, id: string): string =>
    `${kind} surfaces are not configured on this harness; configure "${kind}" to use ${id}.`;

// A second registry of one kind: the construction bug described in the header.
const duplicateRegistryMessage = (kind: SurfaceKind): string =>
    `this harness already has a ${kind} surface registry; one harness has exactly one ${kind} registry, so a "${kind}-1" id cannot be ambiguous.`;

// `register('game', …)` is unreachable through the type (§6.2 gives only the browser and
// canvas overloads) and exists only for a host that casts. The refusal is the reserved
// sentence, because "reserved" IS the reason there is no game registry to pass.
const gameRegistryMessage = (): string =>
    'a game surface registry cannot be registered: game surfaces are reserved and not implemented, so no game registry exists.';

// ---------------------------------------------------------------------------
// The public shapes (§6.2)
// ---------------------------------------------------------------------------

// One resolved surface: the kind, the capability row, and EXACTLY ONE typed registry —
// the one for that kind. The verbs read `[entry.kind]` semantically (`entry.canvas` for
// a canvas), which is why the registries are optional fields rather than a union: a
// caller that resolves a canvas should not have to narrow a discriminated union to reach
// the registry the router just handed it.
export type SurfaceEntry = {
    id: string;
    kind: SurfaceKind;
    capabilities: SurfaceCapabilities;
    browser?: BrowserInstanceRegistry;
    canvas?: CanvasInstanceRegistry;
};

// The two `register` signatures are OVERLOADS on purpose (§6.2): the registry type is
// tied to the kind at the construction site, so `register('canvas', browserRegistry)` is
// a compile error rather than a sentence at run time. `resolve` has no game overload
// because a game registry does not exist.
export type SurfaceRouter = {
    register(kind: 'browser', registry: BrowserInstanceRegistry): void;
    register(kind: 'canvas', registry: CanvasInstanceRegistry): void;
    resolve(id: string): SurfaceEntry;
    configured(kind: SurfaceKind): boolean;
};

// One router per harness (§6.5): the harness creates it BEFORE the toolsets, hands it to
// `createBrowserToolset` and `createCanvasToolset`, and then registers each toolset's
// registry itself. The runtime closures read the router at CALL time, so the construction
// order after this object exists does not matter — which is exactly why a toolset built
// before the registry is registered still works.
export const createSurfaceRouter = (): SurfaceRouter => {
    // `Map<SurfaceKind, …>`, not three named fields: `resolve` then has one lookup and one
    // unconfigured sentence, and a new kind is a table row rather than a new branch.
    const registries = new Map<SurfaceKind, BrowserInstanceRegistry | CanvasInstanceRegistry>();

    const register = (kind: SurfaceKind, registry: BrowserInstanceRegistry | CanvasInstanceRegistry): void => {
        if (registry === undefined || registry === null) {
            fail(`register("${kind}") needs the registry this harness built; got ${quoted(registry)}.`);
        }

        if (kind === 'game') fail(gameRegistryMessage());

        if (registries.has(kind)) fail(duplicateRegistryMessage(kind));

        registries.set(kind, registry);
    };

    const resolve = (id: string): SurfaceEntry => {
        // Shape first, before any map lookup: an invented id is a different mistake from a
        // dead one, and the router must not report "not configured" for a typo when the
        // kind IS configured (or "no live instance" when nothing of that kind ever existed).
        if (typeof id !== 'string' || !SURFACE_ID_EXPRESSION.test(id)) fail(surfaceIdShapeMessage(id));

        // The kind is the id's prefix; the pattern above makes that prefix total, so no
        // suffix shenanigans (`canvas-1-x`) can reach the map.
        const kind = id.slice(0, id.lastIndexOf('-')) as SurfaceKind;

        if (kind === 'game') fail(surfaceReservedMessage(id));

        const registry = registries.get(kind);

        if (registry === undefined) fail(surfaceUnconfiguredMessage(kind, id));

        // The capability row is the SHARED frozen-by-convention table object: verbs only
        // read it, and handing out one object per kind keeps a refusal sentence and a test
        // pin from disagreeing about which row is current.
        const entry = {
            id,
            kind,
            capabilities: SURFACE_CAPABILITIES[kind]
        } as SurfaceEntry;

        // The computed key is how "exactly one registry" stays honest: the key IS the kind,
        // so a resolved canvas entry can never carry a `browser` field.
        (entry as Record<string, unknown>)[kind] = registry;

        return entry;
    };

    // False for `game` always (nothing can register it), which is what makes a verb's
    // "is this capability available here?" question answerable without a resolve call.
    const configured = (kind: SurfaceKind): boolean => registries.has(kind);

    return {
        register: register as SurfaceRouter['register'],
        resolve,
        configured
    };
};
