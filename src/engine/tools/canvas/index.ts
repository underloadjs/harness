// The canvas family — `canvas` (the lifecycle and the retained document state) and
// `userDraw` (the batch mutation), plus the toolset that shares ONE registry between
// them and `userView` (2026-11-30 canvas-tool brief §5.1, §5.2, §10.4-§10.5; tasks T6/T7).
//
// WHAT THIS FILE OWNS
// -------------------
// The two tool DOORS. The state is ./instances.ts's (ids, the cap, the scene, the queue,
// the batch rules) and the image is ../surface/index.ts's (`userView`, through
// ./render.ts). What lives here is only what a door has to decide by itself:
//
//   - which arguments each `canvas` ACTION accepts, and the one-sentence refusal for each
//     mistake — the per-action rules a JSON schema cannot express (the exact division
//     `screenshot` and `browser` already make, ../browser/index.ts:1342-1436);
//   - the metadata a model reads, built from THIS harness's configuration so the
//     sentence names the cap and the geometry the body will actually enforce (§5.1);
//   - the `surfaceId` dispatch for `userDraw` (§6.4): resolve, check the capability, hand
//     the id to the typed registry;
//   - one registry shared by three doors (`createCanvasToolset`), because an id `canvas`
//     reports is an id `userDraw` and `userView` must be able to act on.
//
// WHY `canvas` AND `userDraw` NEVER LOAD A BROWSER (D8, §7.5)
// ----------------------------------------------------------
// A drawing is a document mutation: validation, an op log, a revision counter. Only
// `userView` rasterizes, and it reaches Chromium lazily through ./render.ts. So this
// module — and everything it statically reaches — imports no Playwright, no `node:fs`,
// `node:path`, `node:url` or `node:dns`; `canvas start` and `userDraw` therefore work on
// a host that has never heard of Chromium, and the one failure that can name the install
// command belongs to `userView` alone.
//
// WHY `userDraw` RETURNS TEXT ONLY (§2, D3 — the load-bearing rule)
// ----------------------------------------------------------------
// The context trimmer's duplicate rule can only withhold calls whose ARGUMENTS are
// identical. `userDraw`'s arguments change every batch, so an image attached to it would
// survive every turn and the transcript would carry the whole drawing history. `userView`
// takes stable arguments, so its images collapse to the newest one when the rule is
// enabled. The consequence is a hard contract, pinned by a test: `userDraw` returns no
// attachment and no image field. The extra inference step is the price, and it is the
// cheaper one.
//
// Cross-references:
//   - ./instances.ts          — `createCanvasInstanceRegistry` (the state, the cap, the
//                               batch rules, the unknown-id sentence, the render call)
//   - ./svg.ts                — `CANVAS_OP_TYPES` and the path/text/polygon bounds the
//                               schema repeats
//   - ./render.ts             — the renderer seam, and `DEFAULT_CANVAS_RENDER_TIMEOUT_MS`
//   - ../surface/router.ts    — `SURFACE_ID_PATTERN` and the capability table `userDraw`
//                               checks
//   - ../surface/index.ts     — `createUserViewTool`, the look door this toolset builds
//   - ../browser/index.ts     — the family this mirrors, and the `screenshot` camera a
//                               browser id is sent to instead
//   - ../runtime/canvas.tool.ts, ../runtime/userDraw.tool.ts,
//     ../runtime/userView.tool.ts — the zero-import source entries whose literals are the
//     fallbacks for the metadata built here
//   - ../../harness.ts        — registers the three rows under activation `canvas`

import { tool } from '../../core';
import { HarnessError } from '../../util';
import type {
    CanvasAction,
    CanvasFontFamily,
    CanvasFontWeight,
    CanvasOp,
    CanvasParameters,
    CanvasTextAnchor,
    CanvasRenderer,
    CanvasToolConfiguration,
    CanvasToolResult,
    SurfaceKind,
    Tool,
    UserDrawParameters,
    UserDrawResult,
    UserViewParameters,
    UserViewResult,
    ToolMediaEnvelope
} from '../../types';
import { SURFACE_ID_PATTERN } from '../surface/router';
import type { SurfaceEntry, SurfaceRouter } from '../surface/router';
import { createUserViewTool } from '../surface/index';
import { createCanvasInstanceRegistry } from './instances';
import type { CanvasInstanceRegistry } from './instances';
import {
    CANVAS_MIN_DIMENSION,
    DEFAULT_CANVAS_MAX_HEIGHT,
    DEFAULT_CANVAS_MAX_INSTANCES,
    DEFAULT_CANVAS_MAX_OPS_PER_CALL,
    DEFAULT_CANVAS_MAX_WIDTH
} from './instances';
import {
    CANVAS_OP_TYPES,
    MAX_PATH_DATA_CHARS,
    MAX_POLYGON_POINTS,
    MAX_TEXT_CHARS,
    MIN_POLYGON_POINTS
} from './svg';

// The wire names. Also the harness registry keys and the descriptor label stems, so a
// host tool of one of these names wins over the shipped row (§10.4).
export const CANVAS_TOOL_NAME = 'canvas';
export const USER_DRAW_TOOL_NAME = 'userDraw';

// The schema `pattern` for a canvas id, and the live expression the registry checks
// (./instances.ts:143 keeps its own copy for the same reason: the runtime's schema door
// does not enforce `pattern`, so the body has to).
export const CANVAS_ID_PATTERN = '^canvas-[0-9]+$';

// The action vocabulary (§5.1), in the order the schema lists it.
const CANVAS_ACTIONS: readonly CanvasAction[] = ['start', 'list', 'kill', 'killAll', 'clear'];

// Which arguments each action may carry (§5.1's table, as data). `start` refuses `id`
// because it ISSUES the id, and `list`/`killAll` refuse everything because they already
// report or close every live canvas. Anything a model passes that the action cannot use is
// a refusal rather than a silent ignore: an argument that had no effect leaves the model
// believing something happened.
const ACTION_ARGUMENTS: Record<CanvasAction, readonly string[]> = {
    start: ['width', 'height', 'background'],
    list: [],
    kill: ['id'],
    killAll: [],
    clear: ['id']
};

// The four arguments the schema declares, so the body's "refuses X" check has a closed
// list. A key outside these four is the schema's `additionalProperties: false` business,
// and the browser family's bodies leave that to the schema too (../browser/index.ts:1346)
// — a raw `Tool` call carrying a stray key is not a mistake a sentence improves on.
const CANVAS_ARGUMENT_NAMES: readonly string[] = ['id', 'width', 'height', 'background'];

// The discovery tags (§5.1). The lifecycle tool keeps the NOUN forms and `instance`/`open`
// so it sits next to `browser` in a `toolRequest` search; `eyes` belongs to `userView`, the
// verb that means "look", and putting it here would make two rows compete for that query.
const CANVAS_TAGS: readonly string[] = [
    'canvas',
    'draw',
    'paint',
    'sketch',
    'diagram',
    'surface',
    'instance',
    'open',
    'visual'
];

// §5.2's tags: the op vocabulary itself, so a model that is thinking in shapes ("rect",
// "circle", "path") finds the tool that draws them.
const USER_DRAW_TAGS: readonly string[] = [
    'canvas',
    'draw',
    'paint',
    'sketch',
    'stroke',
    'shape',
    'path',
    'rect',
    'circle',
    'text',
    'diagram',
    'visual'
];

// The three enums the `text` op may name. Mirrored from the registry's tables
// (./instances.ts:125-127) as DATA, because the schema has to list them and the refusal
// sentences do too.
const FONT_FAMILIES: readonly CanvasFontFamily[] = ['sans-serif', 'serif', 'monospace'];
const TEXT_ANCHORS: readonly CanvasTextAnchor[] = ['start', 'middle', 'end'];
const FONT_WEIGHTS: readonly CanvasFontWeight[] = ['normal', 'bold'];

// The op-schema bounds the projection owns (./svg.ts), repeated here so the schema and the
// body cannot disagree about how long a `d` may be.
const STROKE_WIDTH_MAX = 256;
const FONT_SIZE_MIN = 1;
const FONT_SIZE_MAX = 512;
const COLOR_MAX_CHARS = 64;

// ---------------------------------------------------------------------------
// Small total helpers
// ---------------------------------------------------------------------------

const fail = (message: string): never => {
    throw new HarnessError(message);
};

// A value quoted back in a refusal (see ./instances.ts:190 for the same rule and the
// reason a non-finite number is spelled out before `JSON.stringify` can turn it into the
// string "null").
const quoted = (value: unknown): string => {
    if (typeof value === 'number' && !Number.isFinite(value)) return String(value);

    try {
        const json = JSON.stringify(value);

        return json === undefined ? String(value) : json;
    } catch {
        return String(value);
    }
};

// The arguments bag. A direct caller may hand over a non-object (the direct door passes the
// parameter value untouched, ../core/tool.ts:301), and every door has to survive that.
const argumentRecord = (input: unknown): Record<string, unknown> =>
    input !== null && typeof input === 'object' && !Array.isArray(input)
        ? (input as Record<string, unknown>)
        : {};

// A configured bound, read the way ./instances.ts:430 reads it: floored, never trusted. The
// two copies must agree, or the description would quote a number the body does not enforce
// — which is the exact drift §5.1's "configured metadata" rule exists to prevent.
const bounded = (value: number | undefined, fallback: number, floor: number): number =>
    typeof value === 'number' && Number.isFinite(value)
        ? Math.max(floor, Math.floor(value))
        : fallback;

// The three numbers the `canvas` description quotes. Geometry is floored at the 64 floor
// (a ceiling below the floor would make every legal dimension illegal), and the cap at 1 (a
// cap of 0 would make the tool unusable rather than merely small).
const geometryFor = (configuration: CanvasToolConfiguration): {
    cap: number;
    maxWidth: number;
    maxHeight: number;
} => ({
    cap: bounded(configuration.maxInstances, DEFAULT_CANVAS_MAX_INSTANCES, 1),
    maxWidth: Math.max(
        CANVAS_MIN_DIMENSION,
        bounded(configuration.maxWidth, DEFAULT_CANVAS_MAX_WIDTH, CANVAS_MIN_DIMENSION)
    ),
    maxHeight: Math.max(
        CANVAS_MIN_DIMENSION,
        bounded(configuration.maxHeight, DEFAULT_CANVAS_MAX_HEIGHT, CANVAS_MIN_DIMENSION)
    )
});

const opsPerCallFor = (configuration: CanvasToolConfiguration): number =>
    bounded(configuration.maxOpsPerCall, DEFAULT_CANVAS_MAX_OPS_PER_CALL, 1);

// ---------------------------------------------------------------------------
// `canvas` — the lifecycle door (§5.1)
// ---------------------------------------------------------------------------

// The configured description. What §5.1 requires it to name, in order: the cap, the
// dimensions, that the id goes to `userDraw`/`userView`, that the scene is RETAINED between
// calls, that drawing needs no Chromium, and that `userView` is the look door. The
// cross-reference is stated the way `browser` cross-references its three doors
// (../browser/index.ts:1246), and the ephemeral clause is §8.6's: a restored harness has no
// canvases, and a transcript that quotes an old id needs to be told that is expected.
const canvasDescriptionFor = (configuration: CanvasToolConfiguration): string => {
    const { cap, maxWidth, maxHeight } = geometryFor(configuration);

    return [
        'Open a retained vector drawing surface you author yourself and get its id, like "canvas-1". Actions: "start" opens one (optionally at `width`, `height` and a `background`), "list" reports the live ids with their dimensions, background, revision and op count, "kill" closes the canvas named by `id`, "killAll" closes every canvas this harness owns, and "clear" empties the canvas named by `id` and bumps its revision.',
        'With an id in hand, `userDraw` applies a batch of drawing ops to it and `userView` renders the scene and returns the IMAGE. The scene is RETAINED between calls — a later batch adds to the drawing, and array order is the paint order — which is what makes a draw-then-look loop work.',
        `This harness keeps at most ${cap} live canvases at a time, each at most ${maxWidth} x ${maxHeight} pixels, and action "kill" or action "killAll" frees a slot. A canvas is never closed for being idle; the harness closes them when it shuts down.`,
        'Drawing needs no browser: `canvas` and `userDraw` move a vector scene, and only `userView` rasterizes it, so a host without Chromium still draws. `userDraw` answers with TEXT only, so `userView` is the only way to see the result — draw, then look.',
        'Ids are never reused: a killed "canvas-2" stays gone and the next start is a new number. Canvases are also ephemeral — a restored harness starts with none — so an id an earlier turn quoted may simply be gone, and action "list" is the fact.',
        'The default is a 1024 x 768 white canvas. Colours are "#rgb", "#rrggbb" or "transparent".'
    ].join(' ');
};

// The schema (§5.1). `action` is the only universally required argument; the per-action
// rules are body-enforced below, exactly as `browser` does, because a five-branch `oneOf`
// would say less than the sentences that name the action, the argument and the fix. The
// geometry maxima come from the configuration, so the bounds the model is offered are the
// bounds this harness enforces.
const canvasParametersSchema = (configuration: CanvasToolConfiguration) => {
    const { maxWidth, maxHeight } = geometryFor(configuration);

    return {
        type: 'object',
        properties: {
            action: {
                type: 'string',
                enum: [...CANVAS_ACTIONS],
                description:
                    'What to do: open, report, empty, or close the live drawing surfaces of this harness.'
            },
            id: {
                type: 'string',
                pattern: CANVAS_ID_PATTERN,
                description: 'The canvas to act on, by the id this tool reported ("canvas-1").'
            },
            width: {
                type: 'integer',
                minimum: CANVAS_MIN_DIMENSION,
                maximum: maxWidth,
                description: 'With "start" only: the width in pixels. Default 1024.'
            },
            height: {
                type: 'integer',
                minimum: CANVAS_MIN_DIMENSION,
                maximum: maxHeight,
                description: 'With "start" only: the height in pixels. Default 768.'
            },
            background: {
                type: 'string',
                maxLength: COLOR_MAX_CHARS,
                description:
                    'With "start" only: "#rgb", "#rrggbb" or "transparent". Default "#ffffff".'
            }
        },
        additionalProperties: false,
        'required': ['action']
    };
};

const canvasMetadataFor = (configuration: CanvasToolConfiguration) => ({
    name: CANVAS_TOOL_NAME,
    description: canvasDescriptionFor(configuration),
    tags: [...CANVAS_TAGS],
    // SEARCHABLE, like every member of the browser family: `canvas` is opt-in, and
    // `userView` can cost seconds, so the family is reached through `toolRequest` (or the
    // server session's `enableAllTools` seed) rather than declared on every request (§5.1).
    visibility: 'searchable' as const,
    // SYNC: the id this tool reports is the input to the next call.
    mode: 'sync' as const,
    parameters: canvasParametersSchema(configuration)
});

// The static metadata for the LISTED-but-not-callable state: a harness with no `canvas`
// opt-in still gets the capability, its tags, and the schema it would run (the
// `SCREENSHOT_METADATA` contract, ../browser/index.ts:444). It is also the fallback the
// scanner reads, so ../runtime/canvas.tool.ts is a literal copy of THIS value.
export const CANVAS_METADATA = canvasMetadataFor({});

export type CanvasToolOptions = {
    // The registry the three doors share. REQUIRED, deliberately: a `canvas` tool with a
    // registry of its own would issue ids `userDraw` and `userView` cannot see, which is the
    // one promise the family has to keep (§10.4, and the same reasoning as
    // ../browser/index.ts:1312-1317).
    instances: CanvasInstanceRegistry;
};

export const createCanvasTool = (
    configuration: CanvasToolConfiguration = {},
    options: CanvasToolOptions
): Tool<CanvasParameters, CanvasToolResult> => {
    const { instances } = options;

    return tool<CanvasParameters, CanvasToolResult>({
        ...canvasMetadataFor(configuration),

        execute: async ({ parameters: input }) => {
            const args = argumentRecord(input);

            // A missing `action` is "start", the same default `browser` gives its first
            // action (../browser/index.ts:1330): the schema requires the field, but the
            // runtime door does not enforce `required`, and the first thing a caller of this
            // tool wants is a canvas.
            let action: CanvasAction = 'start';

            if (args.action !== undefined) {
                // The cast, not a narrowing guard: TypeScript does not prune a branch for a
                // never-returning ARROW call (`fail` has no variable-level annotation), which
                // is the same reason ../browser/index.ts:519 documents for its registry guard.
                if (CANVAS_ACTIONS.indexOf(args.action as CanvasAction) === -1) {
                    fail(
                        `canvas "action" must be one of ${CANVAS_ACTIONS.join(', ')}; got ${quoted(args.action)}; action "start" opens one, action "list" reports the live ids.`
                    );
                }

                action = args.action as CanvasAction;
            }

            const present = CANVAS_ARGUMENT_NAMES.filter((name) => args[name] !== undefined);
            const allowed = ACTION_ARGUMENTS[action];
            const extra = present.filter((name) => allowed.indexOf(name) === -1);

            if (action === 'start') {
                if (extra.indexOf('id') !== -1) {
                    fail(
                        'canvas action "start" issues its own id; "id" names an existing canvas to "kill" or "clear".'
                    );
                }

                // The geometry and the background are resolved by the registry, which owns
                // the ceiling and the three accepted colour forms — one place, so the schema
                // bounds and the refusal sentences cannot disagree.
                return await instances.start({
                    ...(args.width === undefined ? {} : { width: args.width as number }),
                    ...(args.height === undefined ? {} : { height: args.height as number }),
                    ...(args.background === undefined ? {} : { background: args.background as string })
                });
            }

            if (action === 'list') {
                if (extra.length > 0) {
                    fail(
                        `canvas action "list" reports every live canvas and takes no other argument; drop ${extra.map((name) => `"${name}"`).join(', ')}.`
                    );
                }

                // Plain JSON, bounded by the cap, in start order. Never media: this answers
                // "which ids do I have", not "what does the drawing look like".
                return await instances.list();
            }

            if (action === 'kill') {
                if (extra.length > 0) {
                    fail(
                        `canvas action "kill" closes one canvas by "id" and takes no other argument; drop ${extra.map((name) => `"${name}"`).join(', ')}.`
                    );
                }

                return await instances.kill({ id: args.id as string });
            }

            if (action === 'killAll') {
                if (extra.length > 0) {
                    fail(
                        `canvas action "killAll" closes every live canvas and takes no other argument; drop ${extra.map((name) => `"${name}"`).join(', ')}.`
                    );
                }

                return await instances.killAll();
            }

            // `clear` — empties the scene and keeps the id (§8.5), which is the escape hatch
            // for a canvas that has run past `maxSceneOps`.
            if (extra.length > 0) {
                fail(
                    `canvas action "clear" empties one canvas by "id" and takes no other argument; drop ${extra.map((name) => `"${name}"`).join(', ')}.`
                );
            }

            return await instances.clear({ id: args.id as string });
        }
    });
};

// ---------------------------------------------------------------------------
// `userDraw` — the batch mutation (§5.2)
// ---------------------------------------------------------------------------

// The §5.2 schema, as ONE op object with a `type` discriminator rather than a six-branch
// `oneOf`: every refusal then names `ops[i].<field>`, the op type, and the fix, which a
// union mismatch ("no branch matched") never tells the model. The per-type required fields,
// the colour grammar and the numeric ranges are body-enforced in ./instances.ts; the schema
// carries the shapes the model needs BEFORE it calls.
const userDrawOpSchema = () => ({
    type: 'object',
    properties: {
        type: {
            type: 'string',
            // `svg.ts` owns this list — the projection switches on it — so the schema repeats
            // THAT list instead of declaring a sixth copy that can drift.
            enum: [...CANVAS_OP_TYPES],
            description: 'Which primitive to paint. The other fields depend on this one.'
        },

        x: { type: 'number' },
        y: { type: 'number' },
        x1: { type: 'number' },
        y1: { type: 'number' },
        x2: { type: 'number' },
        y2: { type: 'number' },
        cx: { type: 'number' },
        cy: { type: 'number' },
        rx: { type: 'number' },
        ry: { type: 'number' },
        width: { type: 'number' },
        height: { type: 'number' },

        points: {
            type: 'array',
            minItems: MIN_POLYGON_POINTS,
            maxItems: MAX_POLYGON_POINTS,
            items: {
                type: 'object',
                properties: { x: { type: 'number' }, y: { type: 'number' } },
                'required': ['x', 'y'],
                additionalProperties: false
            },
            description: 'A polygon as 3 or more points, in paint order. Do not repeat the first point.'
        },

        d: {
            type: 'string',
            minLength: 1,
            maxLength: MAX_PATH_DATA_CHARS,
            description: 'An SVG path: commands M m L l H h V v C c S s Q q T t A a Z z and numbers only.'
        },

        text: { type: 'string', minLength: 1, maxLength: MAX_TEXT_CHARS },

        fontSize: { type: 'number', minimum: FONT_SIZE_MIN, maximum: FONT_SIZE_MAX },
        fontFamily: { type: 'string', enum: [...FONT_FAMILIES] },
        anchor: { type: 'string', enum: [...TEXT_ANCHORS] },
        weight: { type: 'string', enum: [...FONT_WEIGHTS] },

        fill: {
            type: 'string',
            maxLength: COLOR_MAX_CHARS,
            description:
                '"#rgb", "#rrggbb", "#rrggbbaa", "none", "transparent", or: black, white, red, green, blue, yellow, orange, purple, gray, grey.'
        },
        stroke: { type: 'string', maxLength: COLOR_MAX_CHARS },
        strokeWidth: { type: 'number', minimum: 0, maximum: STROKE_WIDTH_MAX },
        opacity: { type: 'number', minimum: 0, maximum: 1 }
    },
    additionalProperties: false,
    'required': ['type']
});

const userDrawParametersSchema = (configuration: CanvasToolConfiguration) => ({
    type: 'object',
    properties: {
        surfaceId: {
            type: 'string',
            pattern: SURFACE_ID_PATTERN,
            description:
                'The surface to draw on, by the id the `canvas` tool reported ("canvas-1"). A "browser-N" id is refused: drive a page with `userClick`/`userType`.'
        },
        ops: {
            type: 'array',
            minItems: 1,
            // §5.1: the configured ceiling is what the model is offered, so a batch it plans
            // within the schema is a batch the body accepts.
            maxItems: opsPerCallFor(configuration),
            items: userDrawOpSchema(),
            description:
                'The batch, in paint order: the whole batch is validated first, so one invalid op applies NOTHING and the refusal names the op.'
        },
        expects: {
            type: 'integer',
            minimum: 0,
            description:
                'Optional stale-write guard: the revision you last saw. If the canvas has moved on, the batch is refused and nothing is drawn.'
        }
    },
    additionalProperties: false,
    'required': ['surfaceId', 'ops']
});

// The configured description. §5.2 requires the batch, the atomicity, the op vocabulary,
// the retained scene, the `revision`/`expects` contract, the cap, and the sentence that
// says this tool does NOT return the image. The word "preview" is deliberately absent: a
// reader who believes `userDraw` previews will never call `userView`, which is the loop
// breaking in the expensive direction.
const userDrawDescriptionFor = (configuration: CanvasToolConfiguration): string =>
    [
        `Apply a batch of drawing ops to a retained canvas, in the surface named by \`surfaceId\` ("canvas-1"). The batch is ATOMIC: every op is validated before any is applied, so one invalid op draws nothing at all and the refusal names \`ops[i]\` and the field that is wrong.`,
        'Ops apply in array order and a later op paints over an earlier one. The vocabulary is `line` (x1,y1,x2,y2), `rect` (x,y,width,height, optional rx/ry), `ellipse` (cx,cy,rx,ry), `polygon` (points), `path` (d, an SVG path) and `text` (x,y,text) — for `text`, y is the TOP of the glyph box, not the baseline. Colours are "#rgb", "#rrggbb", "#rrggbbaa", "none", "transparent" or a small named set; anything else is refused so no markup can enter through a colour.',
        `This harness takes at most ${opsPerCallFor(configuration)} ops per call and keeps a bounded scene per canvas; a batch over either bound is refused whole, and \`canvas\` action "clear" or a new canvas is the remedy.`,
        'The scene is RETAINED: each successful batch returns the new `revision`, and `expects` is the optional guard that refuses a batch written against a revision the canvas no longer has.',
        'This tool does NOT return the image. It answers with the applied count, the new revision, the scene length and the clipped `bounds`, and you look with `userView` using the same `surfaceId` — drawing is text and stays cheap in context, a view is an image.',
        'A "browser-N" surface is refused here: a live page is driven with `userClick`/`userType` and captured with `screenshot`.'
    ].join(' ');

const userDrawMetadataFor = (configuration: CanvasToolConfiguration) => ({
    name: USER_DRAW_TOOL_NAME,
    description: userDrawDescriptionFor(configuration),
    tags: [...USER_DRAW_TAGS],
    visibility: 'searchable' as const,
    mode: 'sync' as const,
    parameters: userDrawParametersSchema(configuration)
});

// The static fallback, and the literal ../runtime/userDraw.tool.ts copies (default
// `maxOpsPerCall` 256).
export const USER_DRAW_METADATA = userDrawMetadataFor({});

export type UserDrawToolOptions = {
    // The per-harness router (§6.5). Required: `userDraw` exists to address a surface BY ID,
    // and without the router it could not tell a canvas from a browser — the sentence that
    // sends a caller to `userClick` is the whole point of the multi-surface contract.
    surfaces: SurfaceRouter;
    // Only `maxOpsPerCall` is read here, for the schema's `ops.maxItems` (§5.1). The batch
    // and scene caps themselves belong to the registry, which is what enforces them.
    configuration?: CanvasToolConfiguration;
};

// The sentence a non-canvas surface earns (§5.2, verbatim for a browser id): the kind, the
// id, the capability this verb needs, and the tools that own the job.
const userDrawSurfaceMessage = (kind: SurfaceKind, id: string): string =>
    `userDraw draws on canvas surfaces; "${id}" is a ${kind} surface — drive it with userClick/userType, or capture it with screenshot.`;

// The capability-form refusal (§6.4: the sentence names the MISSING CAPABILITY). With the
// v1 table only a kind with `draw: false` reaches this, which today means browser — and that
// case is answered by the friendlier sentence above, so this one is the guard for a future
// kind that has no drawing at all.
const userDrawCapabilityMessage = (kind: SurfaceKind, id: string): string =>
    `userDraw needs a surface that accepts drawing; "${id}" is a ${kind} surface and has no draw capability.`;

export const createUserDrawTool = (
    options: UserDrawToolOptions
): Tool<UserDrawParameters, UserDrawResult> => {
    const { surfaces, configuration = {} } = options;

    return tool<UserDrawParameters, UserDrawResult>({
        ...userDrawMetadataFor(configuration),

        execute: async ({ parameters: input, signal }) => {
            const args = argumentRecord(input);

            // The router owns the shape verdict, the reserved `game-` kind, and the
            // "not configured" sentence — one source for all three, shared with `userView`
            // and with the `surfaceId` alias on `userClick`/`userType` (§6.3).
            const entry: SurfaceEntry = surfaces.resolve(args.surfaceId as string);

            // ORDER MATTERS (§5.2 + acceptance #6). A browser entry has `draw: false`, so a
            // capability check first would answer every browser id with the generic
            // "has no draw capability" line, and the §5.2 sentence that names
            // `userClick`/`userType`/`screenshot` — the one the acceptance criteria pin — would
            // never be reachable. The KIND check therefore runs first, because for every kind in
            // the v1 table it is the more specific diagnosis; the capability check stays as the
            // guard for a future kind that is canvas-like but cannot be drawn on (§6.4: the verb
            // checks the capability — it does not say the capability sentence must win).
            if (entry.kind !== 'canvas') fail(userDrawSurfaceMessage(entry.kind, entry.id));

            if (!entry.capabilities.draw) fail(userDrawCapabilityMessage(entry.kind, entry.id));

            // The router guarantees a canvas entry carries the canvas registry; the guard is
            // for a hand-built entry, and it says so rather than crashing on undefined.
            const registry = entry.canvas;

            if (registry === undefined) {
                fail(
                    `userDraw cannot reach the canvas registry for "${entry.id}"; this harness resolved a canvas surface with no registry behind it.`
                );
            }

            // The guard proved it exists; the alias states that, because the compiler cannot
            // narrow through a `never`-returning helper (../browser/index.ts casts for the same
            // reason, and the sibling door ./../surface/index.ts takes the same posture).
            const canvas = registry as CanvasInstanceRegistry;

            // Everything below is the registry's contract, ON the canvas' own queue: the
            // whole-batch validation (§5.2), the `expects` guard, the scene caps, and the
            // bounds/clipped verdict. The tool deliberately does not pre-validate — a second
            // copy of those rules in the door is a second place to be wrong, and the
            // sentences that name `ops[i].<field>` live next to the rules they quote.
            //
            // The value handed back is the result: text, with NO attachment and NO image field
            // (§2/D3). It is the receipt of a document mutation, and a test pins its shape, so
            // a later "helpful" attachment that defeats the duplicate-rule economy fails
            // loudly instead of quietly costing the context every image ever drawn.
            return await canvas.draw({
                id: entry.id,
                ops: args.ops as CanvasOp[],
                ...(args.expects === undefined ? {} : { expects: args.expects as number }),
                ...(signal === undefined ? {} : { signal })
            });
        }
    });
};

// ---------------------------------------------------------------------------
// The toolset — one registry, three doors, one teardown (§10.5)
// ---------------------------------------------------------------------------

export type CanvasToolsetOptions = {
    // The harness's router. REQUIRED: the toolset's doors address ids, and the registry they
    // resolve is registered into that router by the HARNESS, never here (§6.5).
    surfaces: SurfaceRouter;
    // The renderer seam, overriding `configuration.render`. Supply it and Playwright is never
    // loaded — the offline suite drives `userView` this way (§7.3).
    render?: CanvasRenderer;
};

export type CanvasToolset = {
    canvas: Tool<CanvasParameters, CanvasToolResult>;
    userDraw: Tool<UserDrawParameters, UserDrawResult>;
    userView: Tool<UserViewParameters, ToolMediaEnvelope<UserViewResult>>;
    // The registry itself, for the harness's runtime operations and for the explicit
    // `surfaces.register('canvas', …)` the harness and the server catalogue each perform
    // beside this construction site (§6.5, §10.4).
    instances: CanvasInstanceRegistry;
    // Best-effort teardown: `harness.dispose()` runs it from a `finally`, where a throw would
    // replace the teardown it belongs to. A canvas is data, so dropping the scenes IS the
    // teardown — there is no process-wide `closeCanvasInstances()` to call (§8.6).
    dispose: () => Promise<void>;
};

export const createCanvasToolset = (
    configuration: CanvasToolConfiguration = {},
    options: CanvasToolsetOptions
): CanvasToolset => {
    // ONE registry for the three doors: an id `canvas` reports is an id `userDraw` mutates
    // and `userView` renders, and the cap counts that one family (§10.4).
    const instances = createCanvasInstanceRegistry({
        configuration,
        ...(options.render === undefined ? {} : { render: options.render })
    });

    return {
        canvas: createCanvasTool(configuration, { instances }),
        userDraw: createUserDrawTool({ surfaces: options.surfaces, configuration }),
        // The look door lives in ../surface because it is SURFACE-aware (§6.1), even though
        // v1 renders only canvas. It gets the same configuration so `maxBytes` is the one the
        // host set.
        userView: createUserViewTool({ surfaces: options.surfaces, configuration }),
        instances,
        dispose: () => instances.dispose()
    };
};
