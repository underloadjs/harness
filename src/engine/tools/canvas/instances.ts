// THE CANVAS INSTANCE REGISTRY — one per harness: the ids, the cap, the retained
// scenes, the per-entry queue, the batch validation, and the render path
// (2026-11-30 canvas-tool brief §8, task T3).
//
// WHAT THIS FILE OWNS
// -------------------
// Everything that makes a `canvas-N` id MEAN something for as long as the harness
// lives: the monotonic id counter, the instance cap, the document state
// (`CanvasScene`), the atomic batch rules of §5.2, the per-op sentences, and the
// render call that `userView` runs through the renderer seam. It owns no Chromium and
// no markup: the projection is ./svg.ts and the rasterizer is ./render.ts.
//
// WHY PER-HARNESS CLOSURE STATE (brief D6)
// ---------------------------------------
// The browser family's doctrine, copied on purpose: an instance belongs to the harness
// that minted it. Two harnesses in one process each count from `canvas-1`, and one
// harness's `dispose()` drops exactly ITS scenes. A canvas is data, so there is no
// external resource to close and no process-wide `closeCanvasInstances()` door — the
// browser family needs one because a Chromium is a child process, and this does not.
//
// WHY A PER-ENTRY FIFO QUEUE (brief D7)
// ------------------------------------
// Two threads share one harness, and a drawing is a DOCUMENT mutation. Without a queue
// a `userView` could rasterize a scene in the middle of a batch, and a draw after a
// clear could land before it. So every mutation and every render of ONE canvas runs on
// that canvas's own promise chain, in order:
//   - the stored chain swallows rejections, so one failed call cannot poison the chain;
//   - the caller's own promise still rejects with the original error;
//   - `render` is ON the queue, so a slow look serializes against the writes behind it —
//     the deterministic choice §8.5 makes explicitly;
//   - `kill` awaits the chain, marks the entry dead, and removes it, so a render in
//     flight finishes before the id goes away;
//   - `killAll` kills in parallel, because one wedged render must not hold the other
//     canvases' kills behind it.
//
// WHY VALIDATION LIVES HERE AND NOT ONLY IN THE SCHEMA
// ---------------------------------------------------
// The runtime's schema validation is structural, and §5.2's per-op rules (which fields
// a `text` op may carry, which colors are legal, the path charset, the coordinate bounds)
// are body rules so each refusal can name `ops[i].<field>`, the op type and the fix. The
// schema's `pattern` on an id is not enforced at all by the runtime door, so the shape of
// `canvas-N` is re-checked here too. A tool body that trusted the schema would let a raw
// `Tool` call apply an unvalidated batch.
//
// Cross-references:
//   - ./svg.ts        — `sceneToSvg` (the projection), `opGeometry` (the SAME boxes the
//                       `bounds`/`clipped` flags report), and the color/path grammars
//   - ./render.ts     — `CanvasRenderer` (the seam), `createPlaywrightCanvasRenderer`
//                       (the lazy default), and `CANVAS_FIT_LABELS` (the sentences a
//                       canvas fit failure carries, which must not say "screenshot")
//   - ../types        — `CanvasScene` / `CanvasOp` / `UserDrawResult` /
//                       `CanvasToolConfiguration` / `CanvasRenderer`
//   - ../browser/instances.ts — the sibling registry whose lifecycle this mirrors
//   - ../browser/fit.ts — `fitScreenshot`, the one image ladder this calls (§7.4)

import { HarnessError } from '../../util';
import type {
    CanvasBounds,
    CanvasInstanceSummary,
    CanvasOp,
    CanvasOpType,
    CanvasRegion,
    CanvasRenderer,
    CanvasScene,
    CanvasStartResult,
    CanvasToolConfiguration,
    UserDrawResult
} from '../../types';
import { fitScreenshot } from '../browser/fit';
import type { FittedScreenshot } from '../browser/fit';
import { createPlaywrightCanvasRenderer, DEFAULT_CANVAS_RENDER_TIMEOUT_MS, CANVAS_FIT_LABELS } from './render';
import {
    CANVAS_COLOR_RULE,
    isValidPathData,
    MAX_TEXT_CHARS,
    MIN_POLYGON_POINTS,
    MAX_POLYGON_POINTS,
    normalizeCanvasColor,
    opGeometry,
    PATH_DATA_RULE
} from './svg';

// ---------------------------------------------------------------------------
// The defaults (§5.1, §5.2, D6)
// ---------------------------------------------------------------------------

// Live canvases one harness may hold. Higher than the browser's 4 on purpose: a canvas
// is a scene object, not a Chromium, so eight of them cost kilobytes and the number is
// about a working session's drafts, not about machine memory.
export const DEFAULT_CANVAS_MAX_INSTANCES = 8;

// The geometry floor and default (§5.1). The floor exists because a 1 px canvas renders
// an image no model can read, and the default is the conventional screen-ish box.
export const CANVAS_MIN_DIMENSION = 64;
export const CANVAS_DEFAULT_WIDTH = 1024;
export const CANVAS_DEFAULT_HEIGHT = 768;
export const DEFAULT_CANVAS_MAX_WIDTH = 4_096;
export const DEFAULT_CANVAS_MAX_HEIGHT = 4_096;

// A background is a color the tool contract fixes: lowercase `#rrggbb` or `transparent`.
export const CANVAS_DEFAULT_BACKGROUND = '#ffffff';

// Batch and scene bounds (§5.2). 256 ops per call keeps one batch readable in a
// transcript; 4096 ops on one canvas is far more than a drawing loop needs while
// staying well under a megabyte of serialized scene; 1 MiB is the serialized ceiling the
// renderer then projects into an SVG document of roughly the same size.
export const DEFAULT_CANVAS_MAX_OPS_PER_CALL = 256;
export const DEFAULT_CANVAS_MAX_SCENE_OPS = 4_096;
export const DEFAULT_CANVAS_MAX_SCENE_BYTES = 1024 * 1024;

// The numeric bounds §5.2 fixes for op geometry. Coordinates may be NEGATIVE (the
// canvas clips, it does not refuse), and the bound exists to stop an absurd figure
// (`1e300`) rather than to police the model's layout.
const COORDINATE_BOUND = 1_000_000;
const SIZE_BOUND = 1_000_000;

// The paint and text bounds, from the same section's schema.
const STROKE_WIDTH_MAX = 256;
const FONT_SIZE_MIN = 1;
const FONT_SIZE_MAX = 512;

// The three enums a `text` op may name. Mirrored from ./svg.ts's projection tables at
// the type level (the types are closed unions), spelled out here as DATA because the
// refusal sentence has to LIST them.
const FONT_FAMILIES = ['sans-serif', 'serif', 'monospace'] as const;
const TEXT_ANCHORS = ['start', 'middle', 'end'] as const;
const FONT_WEIGHTS = ['normal', 'bold'] as const;

// The default stroke of each op type (§5.2's table), which is what decides whether a
// `strokeWidth` is legal: an op whose stroke resolves to `none` has no stroke to widen.
const DEFAULT_STROKE: Record<CanvasOpType, string> = {
    line: '#000000',
    rect: 'none',
    ellipse: 'none',
    polygon: 'none',
    path: '#000000',
    text: 'none'
};

// A `canvas-N` id. The runtime does NOT enforce the schema's `pattern`, so this is the
// door that keeps a model-invented `my-canvas` from being reported as "no live
// instance" when the actual mistake is the shape.
const CANVAS_ID = /^canvas-[0-9]+$/;

// ---------------------------------------------------------------------------
// The sentences (§5.1, §8.7). One constant each, so a test can pin the exact text and
// a tool description can quote the same remedy.
// ---------------------------------------------------------------------------

// A disposed harness does not re-spawn canvases — the browser family's R5 rule, and the
// reason `snapshot()`/`restore()` cannot resurrect a scene on its own.
export const CANVAS_DISPOSED_MESSAGE =
    'canvas cannot start an instance: this harness is disposed, and a disposed harness does not re-spawn canvases.';

// An id-taking op on a disposed harness. The plain unknown-id sentence below would
// promise that `action "start"` opens one, and on a disposed harness that is false, so
// the reader gets the two facts they already earned.
const disposedIdMessage = (id: string): string =>
    `canvas has no live instance "${id}": this harness is disposed, and a disposed harness does not re-spawn canvases.`;

// The unknown-id sentence (§5.1, verbatim). Exported because the surface router's
// "unknown live id" refusal (§5.2 dispatch) reuses it rather than paraphrasing it.
export const canvasUnknownIdMessage = (id: string): string =>
    `canvas has no live instance "${id}"; action "start" opens one, action "list" reports the live ids.`;

// The cap refusal (§8.7): the cap, and the two switches that clear it.
const capMessage = (maxInstances: number): string =>
    `canvas keeps at most ${maxInstances} live instances; kill one with action "kill" or action "killAll" before starting another.`;

// The two cancellation sentences. A cancelled call is not a failed one, and a reader who
// sees "could not render" will reach for `timeoutMs` when the truth is that they stopped
// the run.
const drawCancelledMessage = (id: string): string => `userDraw in ${id} was cancelled.`;
const viewCancelledMessage = (id: string): string => `userView of ${id} was cancelled.`;

// ---------------------------------------------------------------------------
// Small total helpers
// ---------------------------------------------------------------------------

// See ./svg.ts for why the `never` annotation on the variable matters: every guard below
// depends on the branch being pruned.
const fail: (message: string) => never = (message) => {
    throw new HarnessError(message);
};

// A value quoted back in a refusal, never a stack and never a truncated object. A
// non-finite number is spelled out before `JSON.stringify` turns it into the string
// `"null"`, which would otherwise report `expects: NaN` as `null` (./svg.ts applies the
// same rule for the same reason).
const quoted = (value: unknown): string => {
    if (typeof value === 'number' && !Number.isFinite(value)) return String(value);

    try {
        const json = JSON.stringify(value);

        return json === undefined ? String(value) : json;
    } catch {
        return String(value);
    }
};

// A plain object argument. `null`, arrays, strings and numbers all fail here with one
// sentence, which is what lets the field-level rules below assume a bag of keys.
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

// The detail of a raw renderer/fit failure, bounded the way the browser registry bounds
// one: one readable clause, and the actionable word survives the slice.
const detailOf = (error: unknown): string =>
    (error instanceof Error ? error.message : String(error)).replace(/\s+/gu, ' ').trim().slice(0, 200);

// A number argument, validated as a number BEFORE the range check, so an empty string or
// `null` gets "is not a finite number" rather than a comparison against `NaN`.
const isFiniteNumber = (value: unknown): value is number =>
    typeof value === 'number' && Number.isFinite(value);

// The one place an id is checked, so every op reports the same two shapes of mistake:
// a value that is not a `canvas-N` at all, and one this harness never issued. The
// shape check exists because the runtime's schema validation does NOT enforce the
// schema's `pattern`, so a model-invented `my-canvas` would otherwise come back as
// "no live instance" when the actual mistake is the spelling.
const requireId = (id: unknown): string => {
    if (typeof id !== 'string' || !CANVAS_ID.test(id)) {
        fail(
            `canvas "id" must look like "canvas-1"; got ${quoted(id)}; action "start" opens one, action "list" reports the live ids.`
        );
    }

    return id;
};

// ---------------------------------------------------------------------------
// The op vocabulary table (§5.2's per-type rules, as DATA)
// ---------------------------------------------------------------------------

// One field's rule. The kind IS the rule, so the sentence and the check cannot drift:
// each kind owns its own range and its own wording below.
type FieldKind =
    | 'coordinate' // finite, [-1e6, 1e6]
    | 'size' // finite, [0, 1e6]
    | 'strokeWidth' // finite, [0, 256]
    | 'opacity' // finite, [0, 1]
    | 'fontSize' // finite, [1, 512]
    | 'color'
    | 'path'
    | 'text'
    | 'points'
    | 'fontFamily'
    | 'anchor'
    | 'weight';

type OpRules = {
    // The fields the op cannot omit.
    required: readonly string[];
    // Every field the op MAY carry (required or optional). A key outside this map is a
    // refusal, never a silent ignore — §5.2 says so explicitly, because a field the
    // renderer quietly dropped is a difference between the drawing the model made and
    // the drawing it sees next turn.
    fields: Record<string, FieldKind>;
};

// The table. Note what it does NOT contain: no `fill` on a `line`, no `stroke` on a
// `text`, and no `rx`/`ry` outside `rect`. Those are the refusals a model hits first,
// and the sentence names the field it tried to use.
const OP_RULES: Record<CanvasOpType, OpRules> = {
    line: {
        required: ['x1', 'y1', 'x2', 'y2'],
        fields: {
            x1: 'coordinate',
            y1: 'coordinate',
            x2: 'coordinate',
            y2: 'coordinate',
            stroke: 'color',
            strokeWidth: 'strokeWidth',
            opacity: 'opacity'
        }
    },
    rect: {
        required: ['x', 'y', 'width', 'height'],
        fields: {
            x: 'coordinate',
            y: 'coordinate',
            width: 'size',
            height: 'size',
            rx: 'size',
            ry: 'size',
            fill: 'color',
            stroke: 'color',
            strokeWidth: 'strokeWidth',
            opacity: 'opacity'
        }
    },
    ellipse: {
        required: ['cx', 'cy', 'rx', 'ry'],
        fields: {
            cx: 'coordinate',
            cy: 'coordinate',
            rx: 'size',
            ry: 'size',
            fill: 'color',
            stroke: 'color',
            strokeWidth: 'strokeWidth',
            opacity: 'opacity'
        }
    },
    polygon: {
        required: ['points'],
        fields: {
            points: 'points',
            fill: 'color',
            stroke: 'color',
            strokeWidth: 'strokeWidth',
            opacity: 'opacity'
        }
    },
    path: {
        required: ['d'],
        fields: {
            d: 'path',
            fill: 'color',
            stroke: 'color',
            strokeWidth: 'strokeWidth',
            opacity: 'opacity'
        }
    },
    text: {
        required: ['x', 'y', 'text'],
        fields: {
            x: 'coordinate',
            y: 'coordinate',
            text: 'text',
            fontSize: 'fontSize',
            fontFamily: 'fontFamily',
            anchor: 'anchor',
            weight: 'weight',
            fill: 'color',
            opacity: 'opacity'
        }
    }
};

// The field list a refusal quotes, in table order (never sorted): the order the schema
// documents, which is the order the tool description names.
const fieldList = (rules: OpRules): string => Object.keys(rules.fields).join(', ');

// ---------------------------------------------------------------------------
// The factory (§8.1)
// ---------------------------------------------------------------------------

export type CanvasInstanceRegistryOptions = {
    // The bounds: the cap, the geometry ceiling, the batch/scene limits, the encoding
    // target, and the launch posture for the DEFAULT rasterizer. OPTIONAL, because
    // `canvas: true` carries no configuration at all and every bound below has a
    // documented default; a partial object is filled from the same defaults.
    configuration?: CanvasToolConfiguration;
    // Overrides `configuration.render`. Tests pass a fake here and Playwright is never
    // loaded — the same posture as `BrowserToolConfiguration.launch`.
    render?: CanvasRenderer;
};

// `start` input. §8.1 types it as already-resolved; the input is OPTIONAL here (a
// superset, never a narrower contract) because the defaults and the geometry ceiling
// belong to the CONFIGURATION, which only this module holds. A tool body may resolve the
// arguments itself and pass the resolved values, or hand over the model's arguments and
// get the same validation and normalization either way.
export type CanvasInstanceStartInput = {
    width?: number;
    height?: number;
    background?: string;
};

export type CanvasInstanceDrawInput = {
    id: string;
    // Raw batch. Validation happens INSIDE the entry's queue (§8.4 step 3), so the
    // revision the `expects` check compares against is the one the batch applies to.
    ops: CanvasOp[];
    expects?: number;
    signal?: AbortSignal;
};

export type CanvasInstanceRenderInput = {
    id: string;
    region?: CanvasRegion;
    // The §7 target, already clamped by the caller (the media profile belongs to the
    // attachment pipeline, not to this registry).
    targetBytes?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
};

// What `render` answers: the fitted image ladder, PLUS the identity of the scene snapshot the
// ladder was made from (2026-11-30 canvas brief §5.3 + §7.4; review finding F1).
//
// WHY THE IDENTITY TRAVELS WITH THE IMAGE
// ---------------------------------------
// §5.3 makes `userView`'s summary name "the revision the image depicts". Only the queued task
// below can answer that, because only it knows which committed scene it handed the renderer. A
// caller that read the state FIRST (the registry's own `list`) would report the revision the
// canvas held a moment ago: with a `userDraw` queued behind the view, the pixels are one
// revision NEWER than the summary says. Reading the state AFTER the render races the other way —
// a draw that lands while the page is open moves the canvas past the picture that was already
// captured. Either way the summary lies about a drawing the model is looking at, and the whole
// point of the four-field summary is that the model can tell which state of the drawing it sees.
//
// So the snapshot's `revision` and the geometry the image covers ride back on the result. This
// is an ADDITIVE type (`FittedScreenshot` keeps its shape, and every existing consumer of
// `images`/`tiles` is untouched), and it is deliberately NOT a second ladder: the ladder is still
// the one `fitScreenshot` runs (§7.4).
export type CanvasRenderedImage = FittedScreenshot & {
    // The revision of the scene that was projected — the exact state the image depicts.
    revision: number;
    // The rectangle the image covers, which is the region's size when a `region` was asked for
    // and the canvas' own otherwise. The same numbers go back in as `region` on the next look.
    width: number;
    height: number;
};

export type CanvasInstanceRegistry = {
    start(input?: CanvasInstanceStartInput): Promise<CanvasStartResult>;
    list(): Promise<{ canvases: CanvasInstanceSummary[] }>;
    kill(input: { id: string }): Promise<{ id: string; killed: true }>;
    killAll(): Promise<{ killed: string[] }>;
    clear(input: { id: string }): Promise<{ id: string; cleared: true; revision: number }>;
    draw(input: CanvasInstanceDrawInput): Promise<UserDrawResult>;
    // The fitted ladder plus the identity of the scene snapshot it depicts (`CanvasRenderedImage`
    // above), so `userView`'s summary cannot disagree with its own image (F1).
    render(input: CanvasInstanceRenderInput): Promise<CanvasRenderedImage>;
    // Best-effort, idempotent, NEVER throws — `harness.dispose` runs it from a finally
    // block, where a throw would replace the teardown it is part of.
    dispose(): Promise<void>;
    // Live canvases. The test and host door for "am I leaking a scene".
    size(): number;
};

// One canvas, and the queue that serializes its work. `dead` is set by `kill`/`dispose`
// BEFORE the entry leaves the map, so a task that was already queued refuses when its
// turn comes instead of painting on a scene nobody can look at.
type CanvasEntry = {
    id: string;
    scene: CanvasScene;
    startedAt: number;
    queue: Promise<void>;
    dead: boolean;
};

export const createCanvasInstanceRegistry = (
    // Optional: every bound has a documented default, and the canvas tool is enabled by
    // `canvas: true` with no configuration at all, so "no options" is a real call.
    options: CanvasInstanceRegistryOptions = {}
): CanvasInstanceRegistry => {
    // `configuration` is optional (§5.4 enables the tool with `canvas: true`), so an
    // absent block means "every documented default".
    const { configuration = {} } = options;

    // A bound read from configuration is floored at its documented default's floor, never
    // trusted: a `maxInstances: 0` is a mistake, and the honest reading of a mistake is
    // "one at a time", never "unbounded" or "none" (a cap of 0 would make the tool
    // unusable rather than merely small).
    const boundedInteger = (value: number | undefined, fallback: number, floor: number): number =>
        isFiniteNumber(value) ? Math.max(floor, Math.floor(value)) : fallback;

    const maxInstances = boundedInteger(configuration.maxInstances, DEFAULT_CANVAS_MAX_INSTANCES, 1);

    // A configured ceiling below the 64 floor would make every legal dimension illegal,
    // so the floor wins and the refusal sentence still quotes a range the caller can hit.
    const maxWidth = Math.max(CANVAS_MIN_DIMENSION, boundedInteger(configuration.maxWidth, DEFAULT_CANVAS_MAX_WIDTH, CANVAS_MIN_DIMENSION));
    const maxHeight = Math.max(CANVAS_MIN_DIMENSION, boundedInteger(configuration.maxHeight, DEFAULT_CANVAS_MAX_HEIGHT, CANVAS_MIN_DIMENSION));

    const maxOpsPerCall = boundedInteger(configuration.maxOpsPerCall, DEFAULT_CANVAS_MAX_OPS_PER_CALL, 1);
    const maxSceneOps = boundedInteger(configuration.maxSceneOps, DEFAULT_CANVAS_MAX_SCENE_OPS, 1);
    const maxSceneBytes = boundedInteger(configuration.maxSceneBytes, DEFAULT_CANVAS_MAX_SCENE_BYTES, 1);

    const entries = new Map<string, CanvasEntry>();

    // Monotonic for the life of THIS harness (§8.2): a killed `canvas-2` means the next
    // start is `canvas-3`, so a stale id in the agent's own transcript can never point at
    // a different scene. The scope is a real limit, stated the way the browser registry
    // states it: the counter is per-harness AND in-memory, so a RESTORED harness re-mints
    // `canvas-1` — which is fine, because a restored harness also has an empty map (§8.6).
    let issued = 0;

    let disposed = false;

    // The renderer, built on first use. §7.5: `canvas` and `userDraw` must never load the
    // engine, and the DEFAULT renderer's lazily-imported `../browser/playwright` is the
    // only thing that can. Building the closure is free, but keeping it behind the first
    // `render` also keeps a canvas-only harness from ever holding a Playwright posture.
    let renderer: CanvasRenderer | undefined = options.render ?? configuration.render;

    const rendererFor = (): CanvasRenderer => {
        if (renderer === undefined) renderer = createPlaywrightCanvasRenderer(configuration.browser ?? {});

        return renderer;
    };

    // -----------------------------------------------------------------------
    // Lookup and queue
    // -----------------------------------------------------------------------

    // The door every id-taking op goes through: the disposed verdict FIRST (an id that
    // existed before `dispose` is gone, and saying so beats promising a `start` that would
    // also refuse), then the shape, then the live lookup.
    const requireEntry = (id: unknown): CanvasEntry => {
        if (disposed) {
            fail(disposedIdMessage(typeof id === 'string' ? id : quoted(id)));
        }

        const checked = requireId(id);

        const entry = entries.get(checked);

        if (entry === undefined) fail(canvasUnknownIdMessage(checked));

        return entry;
    };

    // One task on the entry's chain. The chain stores a SWALLOWED copy, so a rejection
    // cannot poison the tasks behind it, and the caller gets the original promise and
    // therefore the original error.
    const enqueue = <T>(entry: CanvasEntry, task: () => Promise<T>): Promise<T> => {
        const run = entry.queue.then(task);

        entry.queue = run.then(
            () => undefined,
            () => undefined
        );

        return run;
    };

    // A task's first statement: an entry killed or disposed after the task was queued has
    // nothing left to do, and applying the batch anyway would move a scene nobody can see.
    const requireLive = (entry: CanvasEntry): void => {
        if (disposed) fail(disposedIdMessage(entry.id));
        if (entry.dead) fail(canvasUnknownIdMessage(entry.id));
    };

    // -----------------------------------------------------------------------
    // `start` arguments: dimensions and background
    // -----------------------------------------------------------------------

    // A dimension, resolved against the configuration ceiling. An omitted value takes the
    // default; a present one must be an INTEGER in [64, ceiling] — integers because the
    // tool schema says integer and a fractional canvas would report dimensions the
    // renderer cannot hit.
    const resolveDimension = (value: unknown, fallback: number, ceiling: number, name: string): number => {
        if (value === undefined) return fallback;

        if (!isFiniteNumber(value) || !Number.isInteger(value)) {
            fail(`canvas "${name}" must be an integer between ${CANVAS_MIN_DIMENSION} and ${ceiling}; got ${quoted(value)}.`);
        }

        if (value < CANVAS_MIN_DIMENSION || value > ceiling) {
            // The remedy names the DIRECTION. Above the ceiling the model can shrink its own
            // request OR tell its operator the deployment limit is elsewhere, so both levers
            // are quoted; below the floor "make it smaller" would be advice it cannot follow,
            // and there is no configured floor to raise.
            const lever = `max${name.charAt(0).toUpperCase()}${name.slice(1)}`;

            fail(
                value > ceiling
                    ? `canvas "${name}" is ${quoted(value)}, outside the range ${CANVAS_MIN_DIMENSION}-${ceiling}; make it smaller, or ask the host to raise "${lever}".`
                    : `canvas "${name}" is ${quoted(value)}, below the ${CANVAS_MIN_DIMENSION} floor; make it bigger.`
            );
        }

        return value;
    };

    // The background, normalized to the canonical spelling §5.1 fixes: lowercase
    // `#rrggbb` (a short hex EXPANDS, so `#abc` and `#aabbcc` are the same stored value
    // and the same reported one) or the literal `transparent`. Anything else is refused
    // with a sentence naming the three accepted forms — the same rule as the op colors,
    // with a deliberately NARROWER set: an alpha background would make the white/
    // transparent distinction the model relies on ambiguous.
    const resolveBackground = (value: unknown): string => {
        if (value === undefined) return CANVAS_DEFAULT_BACKGROUND;

        if (typeof value !== 'string') {
            fail('canvas "background" must be "#rgb", "#rrggbb" or "transparent"; got ' + quoted(value) + '.');
        }

        const text = value.trim().toLowerCase();

        if (text === 'transparent') return text;

        if (/^#[0-9a-f]{6}$/.test(text)) return text;

        const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/.exec(text);

        if (short !== null) {
            // `#abc` -> `#aabbcc`. The expansion is what the tool contract promises back.
            return `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`;
        }

        fail('canvas "background" must be "#rgb", "#rrggbb" or "transparent"; got ' + quoted(value) + '.');
    };

    // -----------------------------------------------------------------------
    // `draw`: the batch rules of §5.2, in the order §8.4 fixes them
    // -----------------------------------------------------------------------

    // One number field, checked against the range its KIND owns.
    const numberField = (value: unknown, where: string, kind: FieldKind): number => {
        if (!isFiniteNumber(value)) fail(`${where} is ${quoted(value)}, which is not a finite number.`);

        const range =
            kind === 'coordinate'
                ? { min: -COORDINATE_BOUND, max: COORDINATE_BOUND, unit: 'a coordinate' }
                : kind === 'size'
                    ? { min: 0, max: SIZE_BOUND, unit: 'a length or radius' }
                    : kind === 'strokeWidth'
                        ? { min: 0, max: STROKE_WIDTH_MAX, unit: 'a stroke width' }
                        : kind === 'opacity'
                            ? { min: 0, max: 1, unit: 'an opacity' }
                            : { min: FONT_SIZE_MIN, max: FONT_SIZE_MAX, unit: 'a font size' };

        if (value < range.min || value > range.max) {
            fail(
                `${where} is ${quoted(value)}; ${range.unit} must be a finite number between ${range.min} and ${range.max}.`
            );
        }

        return value;
    };

    // A color field. `none` is legal for every paint field (it is what "no fill" means),
    // and the grammar lives in ./svg.ts so the projection and this door cannot disagree.
    const colorField = (value: unknown, where: string): string => {
        const color = normalizeCanvasColor(value);

        if (color === undefined) fail(`${where} is ${quoted(value)}, which is not a canvas color; ${CANVAS_COLOR_RULE}.`);

        return color;
    };

    const enumField = (value: unknown, where: string, allowed: readonly string[]): string => {
        if (typeof value !== 'string' || allowed.indexOf(value) === -1) {
            fail(`${where} is ${quoted(value)}; use one of ${allowed.join(', ')}.`);
        }

        return value;
    };

    // One `polygon` point: an object with finite coordinates, nothing else.
    const pointField = (value: unknown, where: string): { x: number; y: number } => {
        if (!isPlainObject(value)) fail(`${where} is ${quoted(value)}, which is not a point with "x" and "y".`);

        return {
            x: numberField(value.x, `${where}.x`, 'coordinate'),
            y: numberField(value.y, `${where}.y`, 'coordinate')
        };
    };

    const pointsField = (value: unknown, where: string): { x: number; y: number }[] => {
        if (!Array.isArray(value)) fail(`${where} is ${quoted(value)}, which is not an array of points.`);

        if (value.length < MIN_POLYGON_POINTS) {
            fail(`${where} has ${value.length} points; a polygon needs at least ${MIN_POLYGON_POINTS}.`);
        }

        if (value.length > MAX_POLYGON_POINTS) {
            fail(`${where} has ${value.length} points, over the ${MAX_POLYGON_POINTS} cap.`);
        }

        return value.map((point, at) => pointField(point, `${where}[${at}]`));
    };

    // ONE op, fully validated, returned as the shape the scene stores. The sentences name
    // `ops[i].<field>` because a batch of 40 ops is unreadable to a model that is only
    // told "one op was wrong".
    const validateOp = (value: unknown, index: number): CanvasOp => {
        const where = `userDraw refuses ops[${index}]`;

        if (!isPlainObject(value)) {
            fail(`${where} is ${quoted(value)}, which is not an op object; every op is an object with a "type" of ${Object.keys(OP_RULES).join(', ')}.`);
        }

        const type = value.type;

        if (typeof type !== 'string' || OP_RULES[type as CanvasOpType] === undefined) {
            fail(`${where}.type is ${quoted(type)}, which is not a canvas op; use ${Object.keys(OP_RULES).join(', ')}.`);
        }

        const rules = OP_RULES[type as CanvasOpType];

        // Unknown fields, in a stable (sorted) order so the sentence does not change when
        // the model reorders its own keys.
        for (const key of Object.keys(value).sort()) {
            if (key === 'type') continue;

            if (rules.fields[key] === undefined) {
                fail(
                    `userDraw refuses ops[${index}].${key}: a "${type}" op has no "${key}" field; a "${type}" op takes type, ${fieldList(rules)}.`
                );
            }
        }

        for (const field of rules.required) {
            if (value[field] === undefined) {
                fail(`userDraw refuses ops[${index}].${field}: a "${type}" op requires ${rules.required.join(', ')}.`);
            }
        }

        const op: Record<string, unknown> = { type };

        for (const [field, kind] of Object.entries(rules.fields)) {
            const raw = value[field];

            if (raw === undefined) continue;

            const atField = `userDraw refuses ops[${index}].${field}`;

            if (kind === 'color') op[field] = colorField(raw, atField);
            else if (kind === 'path') {
                if (!isValidPathData(raw)) {
                    fail(`${atField} is ${quoted(raw)}, which is outside the SVG path grammar; ${PATH_DATA_RULE}.`);
                }

                op[field] = raw;
            } else if (kind === 'points') op.points = pointsField(raw, atField);
            else if (kind === 'text') {
                if (typeof raw !== 'string' || raw.length === 0) {
                    fail(`${atField} is ${quoted(raw)}; a "text" op needs at least one character.`);
                }

                if (raw.length > 4_096) {
                    fail(`${atField} is ${raw.length} characters, over the 4096 cap.`);
                }

                op.text = raw;
            } else if (kind === 'fontFamily') op[field] = enumField(raw, atField, FONT_FAMILIES);
            else if (kind === 'anchor') op[field] = enumField(raw, atField, TEXT_ANCHORS);
            else if (kind === 'weight') op[field] = enumField(raw, atField, FONT_WEIGHTS);
            else op[field] = numberField(raw, atField, kind);
        }

        // The stroke-width rule (§5.2): an op whose stroke resolves to `none` has no
        // stroke to widen, and silently ignoring the field would tell the model its line
        // was thick. `resolveBackground` is not involved here: the default stroke is per
        // op type, from the same table the projection uses.
        if (op.strokeWidth !== undefined) {
            const stroke = op.stroke === undefined ? DEFAULT_STROKE[type as CanvasOpType] : (op.stroke as string);

            if (stroke === 'none') {
                fail(
                    `userDraw refuses ops[${index}].strokeWidth on a "${type}": its stroke resolves to "none"${op.stroke === undefined ? ' (the default for a "' + type + '" op)' : ''}, so there is no stroke to widen; give "stroke" a color or drop "strokeWidth".`
                );
            }
        }

        return op as unknown as CanvasOp;
    };

    // The whole batch, atomically: one bad op refuses everything and applies nothing,
    // which is why the caller validates BEFORE touching `entry.scene` (§8.4 step 3).
    const validateOps = (value: unknown, id: string): CanvasOp[] => {
        if (!Array.isArray(value)) {
            fail(`userDraw "ops" is ${quoted(value)}, which is not an array of ops.`);
        }

        if (value.length === 0) {
            fail(`userDraw needs at least one op; "ops" is empty on ${id}.`);
        }

        if (value.length > maxOpsPerCall) {
            fail(
                `userDraw takes at most ${maxOpsPerCall} ops per call; this batch has ${value.length} for ${id}. Split it into ${Math.ceil(value.length / maxOpsPerCall)} calls, or ask the host to raise "maxOpsPerCall".`
            );
        }

        return value.map(validateOp);
    };

    // The `expects` guard (D7). A malformed figure is a refusal in its own right: an
    // `expects: "3"` must not quietly behave like "no guard" and then overwrite a batch
    // the caller meant to serialize.
    const validateExpects = (value: unknown, id: string, revision: number): void => {
        if (value === undefined) return;

        if (!isFiniteNumber(value) || !Number.isInteger(value) || value < 0) {
            fail(`userDraw "expects" must be an integer at or above 0; got ${quoted(value)} for ${id}.`);
        }

        if (value !== revision) {
            fail(
                `userDraw refuses ${id}: it is at revision ${revision}, not the ${value} "expects" named; retry without "expects", or with "expects": ${revision}.`
            );
        }
    };

    // The union of a BATCH's boxes, clipped to the canvas, plus the `clipped` verdict
    // (§5.2). Note it is the batch, not the scene: the model is asking where THIS drawing
    // landed.
    //
    // WHEN `bounds` MAY BE NULL, and when it may not (§5.2, review finding F4). The section
    // allows null in exactly two cases: an EMPTY batch — which the schema's `minItems: 1` and
    // `validateOps` already refuse — and a batch whose ops are ALL degenerate points, where
    // there is genuinely no box to report. A batch that landed wholly OUTSIDE the canvas is
    // neither: it has a box, it merely has no visible area, and the conformant answer is the
    // clipped one. Reporting null there dropped the one fact the model can act on (WHICH EDGE
    // its drawing went past) and made a wholly-off-canvas batch indistinguishable from a batch
    // of points. `clipped: true` stays the flag that the drawing left the surface, in every
    // case where it did.
    const batchBounds = (ops: readonly CanvasOp[], scene: CanvasScene): { bounds: CanvasBounds | null; clipped: boolean } => {
        let xMin = Number.POSITIVE_INFINITY;
        let yMin = Number.POSITIVE_INFINITY;
        let xMax = Number.NEGATIVE_INFINITY;
        let yMax = Number.NEGATIVE_INFINITY;
        let clipped = false;

        // True while every op seen so far is a point (zero width AND zero height). One op with
        // real extent makes the batch a BOX, and a box is always reported — see above.
        let allDegenerate = true;

        for (const op of ops) {
            const geometry = opGeometry(op);

            if (geometry.width !== 0 || geometry.height !== 0) allDegenerate = false;

            if (geometry.x < xMin) xMin = geometry.x;
            if (geometry.y < yMin) yMin = geometry.y;
            if (geometry.x + geometry.width > xMax) xMax = geometry.x + geometry.width;
            if (geometry.y + geometry.height > yMax) yMax = geometry.y + geometry.height;

            // The overhang is read BEFORE clipping, because that is the whole question the
            // flag asks: did any of this drawing leave the canvas?
            if (
                geometry.x < 0 ||
                geometry.y < 0 ||
                geometry.x + geometry.width > scene.width ||
                geometry.y + geometry.height > scene.height
            ) {
                clipped = true;
            }
        }

        // The two nulls §5.2 allows: nothing to bound at all (a direct registry call with an
        // empty batch — `userDraw` refuses one first), or a batch that is only points.
        if (ops.length === 0 || allDegenerate) return { bounds: null, clipped };

        // The clamped corners. Clamping BOTH pairs — not just raising the minimum and lowering
        // the maximum — is what keeps a wholly-outside intersection ON the surface: a rect at
        // x 5000..5010 on a 1024-wide canvas reports `x: 1024, width: 0` (the right edge) rather
        // than a zero-area box floating at x 5000, in a margin no `region` could address —
        // `validateRegion` refuses anything whose `x + width` leaves the canvas.
        const clampX = (value: number): number => Math.min(Math.max(value, 0), scene.width);
        const clampY = (value: number): number => Math.min(Math.max(value, 0), scene.height);

        const left = clampX(xMin);
        const top = clampY(yMin);
        const right = clampX(xMax);
        const bottom = clampY(yMax);

        return {
            bounds: {
                x: left,
                y: top,
                width: Math.max(0, right - left),
                height: Math.max(0, bottom - top)
            },
            clipped
        };
    };

    // The serialized scene, in BYTES. `maxSceneBytes` is a byte cap, and a scene of
    // non-ASCII text is longer in UTF-8 than in characters, so counting characters would
    // let a scene of emoji project a document twice the size the cap promised.
    const sceneBytes = (scene: CanvasScene): number => {
        const json = JSON.stringify(scene);

        return typeof TextEncoder === 'function' ? new TextEncoder().encode(json).length : json.length;
    };

    // -----------------------------------------------------------------------
    // `render`: the region rules and the one image ladder (§5.3, §7.4)
    // -----------------------------------------------------------------------

    // A region, validated against the canvas it crops. §5.3's rule is arithmetic, so the
    // refusal quotes the canvas dimensions — the only numbers that make the fix obvious.
    const validateRegion = (value: unknown, id: string, scene: CanvasScene): CanvasRegion => {
        if (!isPlainObject(value)) {
            fail(`userView refuses "region": ${quoted(value)} is not an object with "x", "y", "width" and "height".`);
        }

        const readFigure = (field: string, min: number): number => {
            const raw = value[field];

            if (!isFiniteNumber(raw) || !Number.isInteger(raw) || raw < min) {
                fail(`userView refuses "region.${field}": ${quoted(raw)} is not an integer at or above ${min}.`);
            }

            return raw;
        };

        const x = readFigure('x', 0);
        const y = readFigure('y', 0);
        const width = readFigure('width', 1);
        const height = readFigure('height', 1);

        if (x + width > scene.width || y + height > scene.height) {
            fail(
                `userView refuses "region" on ${id}: x + width (${x} + ${width}) and y + height (${y} + ${height}) must fit the canvas, which is ${scene.width} x ${scene.height}; move the region in, or make it smaller.`
            );
        }

        return { x, y, width, height };
    };

    // A renderer or fitter failure, turned into ONE honest sentence. The verdict order is
    // the browser registry's (./instances.ts:109): THE CALLER first — a call the host
    // cancelled must not read as a render failure with a `timeoutMs` remedy — and a
    // `HarnessError` passes through UNTOUCHED, because the install sentence, the canvas
    // fit sentence and the cancellation sentence each already carry their own remedy.
    const renderFailure = (error: unknown, id: string, signal: AbortSignal | undefined): HarnessError => {
        if (error instanceof HarnessError) return error;
        if (signal?.aborted === true) return new HarnessError(viewCancelledMessage(id));

        const detail = detailOf(error);

        return new HarnessError(`userView could not render ${id}${detail.length === 0 ? '' : ` (${detail})`}.`);
    };

    // The session close, always swallowed: the image is already in hand (or the failure is
    // already decided), and a page that refuses to close cannot change either.
    const closeSession = async (close: () => Promise<void>): Promise<void> => {
        try {
            await close();
        } catch {
            // Swallowed on purpose, and the renderer contract (§7.3) says `close` must not
            // throw; this is the belt for a renderer written by someone else.
        }
    };

    // -----------------------------------------------------------------------
    // The lifecycle
    // -----------------------------------------------------------------------

    const start = async (input: CanvasInstanceStartInput = {}): Promise<CanvasStartResult> => {
        if (disposed) fail(CANVAS_DISPOSED_MESSAGE);

        // Live entries only, and `start` is synchronous up to the insert, so two starts in
        // one tick cannot both pass the cap (unlike the browser family, a canvas has no
        // launch in flight to count).
        if (entries.size >= maxInstances) fail(capMessage(maxInstances));

        const width = resolveDimension(input.width, CANVAS_DEFAULT_WIDTH, maxWidth, 'width');
        const height = resolveDimension(input.height, CANVAS_DEFAULT_HEIGHT, maxHeight, 'height');
        const background = resolveBackground(input.background);

        const id = `canvas-${(issued += 1)}`;

        const scene: CanvasScene = { version: 1, width, height, background, revision: 0, ops: [] };

        entries.set(id, { id, scene, startedAt: Date.now(), queue: Promise.resolve(), dead: false });

        return { id, width, height, background, revision: 0, ops: 0 };
    };

    const list = async (): Promise<{ canvases: CanvasInstanceSummary[] }> => {
        const canvases: CanvasInstanceSummary[] = [];

        // Insertion order — the order the agent started them in, bounded by the cap.
        for (const entry of entries.values()) {
            canvases.push({
                id: entry.id,
                width: entry.scene.width,
                height: entry.scene.height,
                background: entry.scene.background,
                revision: entry.scene.revision,
                ops: entry.scene.ops.length,
                startedAt: entry.startedAt
            });
        }

        return { canvases };
    };

    const clear = async (input: { id: string }): Promise<{ id: string; cleared: true; revision: number }> => {
        const entry = requireEntry(input.id);

        return enqueue(entry, async () => {
            requireLive(entry);

            // A fresh scene with the SAME document geometry (§8.5): the id survives, the
            // drawing does not, and the revision moves — so an `expects` guard written
            // against the old scene refuses afterwards rather than silently applying to a
            // canvas that has been emptied underneath it.
            const revision = entry.scene.revision + 1;

            entry.scene = {
                version: 1,
                width: entry.scene.width,
                height: entry.scene.height,
                background: entry.scene.background,
                revision,
                ops: []
            };

            return { id: entry.id, cleared: true, revision };
        });
    };

    const draw = async (input: CanvasInstanceDrawInput): Promise<UserDrawResult> => {
        const entry = requireEntry(input.id);

        return enqueue(entry, async () => {
            requireLive(entry);

            // §8.4 step 2, before any validation work: a cancelled call applies nothing.
            if (input.signal?.aborted === true) fail(drawCancelledMessage(entry.id));

            // 3: the whole batch, or nothing.
            const ops = validateOps(input.ops, entry.id);

            // 4: the stale-write guard, read against the COMMITTED revision.
            validateExpects(input.expects, entry.id, entry.scene.revision);

            const next = entry.scene.ops.length + ops.length;

            // 5: the scene caps. The op cap is checked before the byte cap on purpose: it
            // is the cheaper measurement, and it is the one a model can act on by splitting
            // its next batch.
            if (next > maxSceneOps) {
                fail(
                    `userDraw would put ${next} ops on ${entry.id}, over the ${maxSceneOps} cap (it holds ${entry.scene.ops.length} and this batch adds ${ops.length}); use canvas action "clear" on the id, or action "start" for a new canvas.`
                );
            }

            const candidate: CanvasScene = {
                ...entry.scene,
                revision: entry.scene.revision + 1,
                // Array order is z-order (§7.1), so the append order is the paint order.
                ops: [...entry.scene.ops, ...ops]
            };

            const bytes = sceneBytes(candidate);

            if (bytes > maxSceneBytes) {
                fail(
                    `userDraw would make ${entry.id}'s scene ${bytes} bytes, over the ${maxSceneBytes} cap; use canvas action "clear" on the id, or action "start" for a new canvas.`
                );
            }

            // 6: commit. Nothing above this line has touched the scene, which is what makes
            // the batch atomic.
            entry.scene = candidate;

            const { bounds, clipped } = batchBounds(ops, candidate);

            // NO media (§2/D3): this result is the receipt of a document mutation. The
            // image is `userView`'s answer, and an attachment here would defeat the
            // duplicate-rule economy the whole design rests on.
            return {
                surfaceId: entry.id,
                applied: ops.length,
                revision: candidate.revision,
                sceneOps: candidate.ops.length,
                bounds,
                clipped
            };
        });
    };

    const render = async (input: CanvasInstanceRenderInput): Promise<CanvasRenderedImage> => {
        const entry = requireEntry(input.id);

        return enqueue(entry, async () => {
            requireLive(entry);

            if (input.signal?.aborted === true) fail(viewCancelledMessage(entry.id));

            const targetBytes = input.targetBytes;

            if (!isFiniteNumber(targetBytes) || targetBytes < 0) {
                fail(`userView needs a finite "targetBytes" in bytes; got ${quoted(targetBytes)} for ${entry.id}.`);
            }

            const timeoutMs =
                isFiniteNumber(input.timeoutMs) && input.timeoutMs > 0
                    ? input.timeoutMs
                    : DEFAULT_CANVAS_RENDER_TIMEOUT_MS;

            const region = input.region === undefined ? undefined : validateRegion(input.region, entry.id, entry.scene);

            // The COMMITTED scene, read here, on the queue: a render can never see a
            // half-applied batch, because every writer is on this same chain (D7).
            const scene = entry.scene;

            const width = region === undefined ? scene.width : region.width;
            const height = region === undefined ? scene.height : region.height;

            try {
                const session = await rendererFor()({
                    scene,
                    timeoutMs,
                    ...(region === undefined ? {} : { region }),
                    ...(input.signal === undefined ? {} : { signal: input.signal })
                });

                try {
                    // §7.4, verbatim: one ladder call, `fullPage: false` (a canvas is at most
                    // 4096 px, under the 16,384 capture ceiling, so a canvas NEVER tiles), and
                    // the canvas labels so a fit failure says `userView`, not `screenshot`.
                    const fitted = await fitScreenshot({
                        targetBytes,
                        width,
                        height,
                        fullPage: false,
                        labels: CANVAS_FIT_LABELS,
                        capture: session.capture
                    });

                    // F1: the identity of the snapshot travels with the pixels. `scene`, `width`
                    // and `height` were read on this queue task, from the same committed state
                    // the renderer was handed, so the `revision` a caller reports is the revision
                    // the image depicts — not the one the canvas held when the call arrived, and
                    // not the one it holds by the time the call returns.
                    return { ...fitted, revision: scene.revision, width, height };
                } finally {
                    await closeSession(session.close);
                }
            } catch (error) {
                throw renderFailure(error, entry.id, input.signal);
            }
        });
    };

    // The kill switch (§8.5). NOT enqueued itself: it drains the entry's chain, marks the
    // entry dead, and removes it, so a render in flight finishes first and the next call
    // gets the unknown-id sentence.
    const kill = async (input: { id: string }): Promise<{ id: string; killed: true }> => {
        const entry = requireEntry(input.id);

        await entry.queue;

        entry.dead = true;

        if (entries.get(entry.id) === entry) entries.delete(entry.id);

        return { id: entry.id, killed: true };
    };

    const killAll = async (): Promise<{ killed: string[] }> => {
        const snapshot = [...entries.values()];

        // In parallel: each kill waits on its OWN queue, and one wedged render must not
        // hold the other canvases' kills behind it.
        await Promise.all(snapshot.map((entry) => kill({ id: entry.id })));

        return { killed: snapshot.map((entry) => entry.id) };
    };

    const dispose = async (): Promise<void> => {
        // Idempotent and total. A canvas is data, so there is nothing to close and no
        // process-wide door to call (§8.6): dropping the scenes IS the teardown. A render
        // already in flight closes its own session in its own `finally`, and a task that
        // had not started yet finds `dead` and refuses.
        disposed = true;

        for (const entry of entries.values()) entry.dead = true;

        entries.clear();
    };

    const registry: CanvasInstanceRegistry = {
        start,
        list,
        kill,
        killAll,
        clear,
        draw,
        render,
        dispose,
        size: () => entries.size
    };

    return registry;
};
