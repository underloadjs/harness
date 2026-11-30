// canvas — independently compiled source entry for the opt-in drawing-surface tool.
//
// Zero imports, on purpose: `scripts/check-package-tools.ts` asserts a runtime entry
// compiles with `dependencies === []` (./screenshot.tool.ts:1-9 states the same rule), so
// everything below is a literal and the implementation lives in `harness.runtime.canvas`
// — the per-harness closure that owns the instance registry, the id counter, the cap, and
// the retained scenes. A canvas is an instance of ONE harness and cannot live in editable
// source any more than a browser instance can.
//
// The static metadata below is a valid FALLBACK: it is the DEFAULT-CONFIGURED view (8 live
// canvases, 4096 x 4096 each). At registration the harness replaces description, tags,
// schema, and visibility with the configured operation's (`harness.ts`
// `registerDescriptor`), which is how a harness with
// `canvas: { maxInstances: 4, maxWidth: 2048 }` says so in the sentence the model reads
// (../../tools/canvas/index.ts `canvasDescriptionFor`). Both copies are valid because the
// scanner and the standalone posture read THIS one and a live harness reads that one.

export const metadata = {
    name: 'canvas',
    description: 'Open a retained vector drawing surface you author yourself and get its id, like "canvas-1". Actions: "start" opens one (optionally at `width`, `height` and a `background`), "list" reports the live ids with their dimensions, background, revision and op count, "kill" closes the canvas named by `id`, "killAll" closes every canvas this harness owns, and "clear" empties the canvas named by `id` and bumps its revision. With an id in hand, `userDraw` applies a batch of drawing ops to it and `userView` renders the scene and returns the IMAGE. The scene is RETAINED between calls — a later batch adds to the drawing, and array order is the paint order — which is what makes a draw-then-look loop work. This harness keeps at most 8 live canvases at a time, each at most 4096 x 4096 pixels, and action "kill" or action "killAll" frees a slot. A canvas is never closed for being idle; the harness closes them when it shuts down. Drawing needs no browser: `canvas` and `userDraw` move a vector scene, and only `userView` rasterizes it, so a host without Chromium still draws. `userDraw` answers with TEXT only, so `userView` is the only way to see the result — draw, then look. Ids are never reused: a killed "canvas-2" stays gone and the next start is a new number. Canvases are also ephemeral — a restored harness starts with none — so an id an earlier turn quoted may simply be gone, and action "list" is the fact. The default is a 1024 x 768 white canvas. Colours are "#rgb", "#rrggbb" or "transparent".',
    tags: [
        'canvas',
        'draw',
        'paint',
        'sketch',
        'diagram',
        'surface',
        'instance',
        'open',
        'visual'
    ],
    visibility: 'searchable',
    parameters: {
        type: 'object',
        properties: {
            action: {
                type: 'string',
                enum: [
                    'start',
                    'list',
                    'kill',
                    'killAll',
                    'clear'
                ],
                description: 'What to do: open, report, empty, or close the live drawing surfaces of this harness.'
            },
            id: {
                type: 'string',
                pattern: '^canvas-[0-9]+$',
                description: 'The canvas to act on, by the id this tool reported ("canvas-1").'
            },
            width: {
                type: 'integer',
                minimum: 64,
                maximum: 4096,
                description: 'With "start" only: the width in pixels. Default 1024.'
            },
            height: {
                type: 'integer',
                minimum: 64,
                maximum: 4096,
                description: 'With "start" only: the height in pixels. Default 768.'
            },
            background: {
                type: 'string',
                maxLength: 64,
                description: 'With "start" only: "#rgb", "#rrggbb" or "transparent". Default "#ffffff".'
            }
        },
        additionalProperties: false,
        required: [
            'action'
        ]
    }
};

// Harness registration policy. A SEPARATE literal from `metadata` — these fields are
// harness bookkeeping and never reach the schema a model sees (the reading contract is
// ../../core/tool-scan.ts, which reads this literal through the TypeScript AST and never
// executes this module).
export const registration = {
    group: 'runtime',
    // The canvas activation (2026-11-30 canvas-tool brief §10.1): registered only when
    // `configuration.canvas` is set, on its own trigger after the toolsets are built,
    // exactly like the `browser` family's four rows. No opt-in, no declaration, and no
    // catalogue row that would fail on call.
    activation: 'canvas',
    // SYNC, like `browser` and `screenshot`: the id this tool reports is the input to the
    // next call, so the round does not continue without it.
    mode: 'sync',
    // 259, immediately after the 2026-11-29 live-instance family (`browser` 256,
    // `userClick` 257, `userType` 258) and after `screenshot` at 255: the two visual
    // families stay neighbours in the catalogue, and within the canvas family the rows go
    // open -> draw -> look (259 / 260 / 261).
    order: 259,
    // SESSION-BOUND, the `browser` precedent — ./browser.tool.ts:92-116 states the whole
    // argument and the server's 403 gate reads this flag. The ids this tool mints
    // (`canvas-N`) resolve ONLY inside the harness that minted them (one registry per
    // harness, ../../tools/canvas/instances.ts), every other action addresses an entry of
    // THAT registry, and the implementation is the harness's own `runtime.canvas`, so a
    // session-less call has no body to run. Unlike `screenshot` (./screenshot.tool.ts:118,
    // `false` because a one-shot url render has a real server-side body), there is no
    // session-free way to answer `canvas start`.
    sessionBound: true,
    alwaysDeclared: false,
    listed: true
} as const;

export const execute = (context: any) => {
    const harness = context?.harness;

    if (harness === undefined) {
        throw new Error('canvas requires the live harness reference.');
    }

    return harness.runtime.canvas(context);
};

