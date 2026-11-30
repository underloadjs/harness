// userDraw — independently compiled source entry for the canvas batch mutation.
//
// Zero imports, on purpose (./screenshot.tool.ts:1-9 states the rule the packaging check
// asserts), so everything below is a literal and the implementation lives in
// `harness.runtime.userDraw` — the per-harness closure that resolves `surfaceId` through
// the harness's `SurfaceRouter`, checks the canvas capability, and applies the batch on the
// canvas' own queue.
//
// THE NO-IMAGE CONTRACT, stated where a reader will meet it first: the value this row
// produces is TEXT — `{ surfaceId, applied, revision, sceneOps, bounds, clipped }`. It
// carries no attachment, on purpose. The context trimmer's duplicate rule can only withhold
// calls whose ARGUMENTS are identical, and every `userDraw` batch has different ones, so an
// image attached here would survive every turn and the provider context would carry the
// whole drawing history. `userView` is the separate, stable-argument look door, and the
// description below says so rather than letting the model assume a preview.
//
// The static metadata is the DEFAULT-CONFIGURED fallback (`maxOpsPerCall` 256 in
// `ops.maxItems`); the configured operation replaces it at registration
// (../../tools/canvas/index.ts `createUserDrawTool`).

export const metadata = {
    name: 'userDraw',
    description: 'Apply a batch of drawing ops to a retained canvas, in the surface named by `surfaceId` ("canvas-1"). The batch is ATOMIC: every op is validated before any is applied, so one invalid op draws nothing at all and the refusal names `ops[i]` and the field that is wrong. Ops apply in array order and a later op paints over an earlier one. The vocabulary is `line` (x1,y1,x2,y2), `rect` (x,y,width,height, optional rx/ry), `ellipse` (cx,cy,rx,ry), `polygon` (points), `path` (d, an SVG path) and `text` (x,y,text) — for `text`, y is the TOP of the glyph box, not the baseline. Colours are "#rgb", "#rrggbb", "#rrggbbaa", "none", "transparent" or a small named set; anything else is refused so no markup can enter through a colour. This harness takes at most 256 ops per call and keeps a bounded scene per canvas; a batch over either bound is refused whole, and `canvas` action "clear" or a new canvas is the remedy. The scene is RETAINED: each successful batch returns the new `revision`, and `expects` is the optional guard that refuses a batch written against a revision the canvas no longer has. This tool does NOT return the image. It answers with the applied count, the new revision, the scene length and the clipped `bounds`, and you look with `userView` using the same `surfaceId` — drawing is text and stays cheap in context, a view is an image. A "browser-N" surface is refused here: a live page is driven with `userClick`/`userType` and captured with `screenshot`.',
    tags: [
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
    ],
    visibility: 'searchable',
    parameters: {
        type: 'object',
        properties: {
            surfaceId: {
                type: 'string',
                pattern: '^(browser|canvas|game)-[0-9]+$',
                description: 'The surface to draw on, by the id the `canvas` tool reported ("canvas-1"). A "browser-N" id is refused: drive a page with `userClick`/`userType`.'
            },
            ops: {
                type: 'array',
                minItems: 1,
                maxItems: 256,
                items: {
                    type: 'object',
                    properties: {
                        type: {
                            type: 'string',
                            enum: [
                                'line',
                                'rect',
                                'ellipse',
                                'polygon',
                                'path',
                                'text'
                            ],
                            description: 'Which primitive to paint. The other fields depend on this one.'
                        },
                        x: {
                            type: 'number'
                        },
                        y: {
                            type: 'number'
                        },
                        x1: {
                            type: 'number'
                        },
                        y1: {
                            type: 'number'
                        },
                        x2: {
                            type: 'number'
                        },
                        y2: {
                            type: 'number'
                        },
                        cx: {
                            type: 'number'
                        },
                        cy: {
                            type: 'number'
                        },
                        rx: {
                            type: 'number'
                        },
                        ry: {
                            type: 'number'
                        },
                        width: {
                            type: 'number'
                        },
                        height: {
                            type: 'number'
                        },
                        points: {
                            type: 'array',
                            minItems: 3,
                            maxItems: 4096,
                            items: {
                                type: 'object',
                                properties: {
                                    x: {
                                        type: 'number'
                                    },
                                    y: {
                                        type: 'number'
                                    }
                                },
                                required: [
                                    'x',
                                    'y'
                                ],
                                additionalProperties: false
                            },
                            description: 'A polygon as 3 or more points, in paint order. Do not repeat the first point.'
                        },
                        d: {
                            type: 'string',
                            minLength: 1,
                            maxLength: 8192,
                            description: 'An SVG path: commands M m L l H h V v C c S s Q q T t A a Z z and numbers only.'
                        },
                        text: {
                            type: 'string',
                            minLength: 1,
                            maxLength: 4096
                        },
                        fontSize: {
                            type: 'number',
                            minimum: 1,
                            maximum: 512
                        },
                        fontFamily: {
                            type: 'string',
                            enum: [
                                'sans-serif',
                                'serif',
                                'monospace'
                            ]
                        },
                        anchor: {
                            type: 'string',
                            enum: [
                                'start',
                                'middle',
                                'end'
                            ]
                        },
                        weight: {
                            type: 'string',
                            enum: [
                                'normal',
                                'bold'
                            ]
                        },
                        fill: {
                            type: 'string',
                            maxLength: 64,
                            description: '"#rgb", "#rrggbb", "#rrggbbaa", "none", "transparent", or: black, white, red, green, blue, yellow, orange, purple, gray, grey.'
                        },
                        stroke: {
                            type: 'string',
                            maxLength: 64
                        },
                        strokeWidth: {
                            type: 'number',
                            minimum: 0,
                            maximum: 256
                        },
                        opacity: {
                            type: 'number',
                            minimum: 0,
                            maximum: 1
                        }
                    },
                    additionalProperties: false,
                    required: [
                        'type'
                    ]
                },
                description: 'The batch, in paint order: the whole batch is validated first, so one invalid op applies NOTHING and the refusal names the op.'
            },
            expects: {
                type: 'integer',
                minimum: 0,
                description: 'Optional stale-write guard: the revision you last saw. If the canvas has moved on, the batch is refused and nothing is drawn.'
            }
        },
        additionalProperties: false,
        required: [
            'surfaceId',
            'ops'
        ]
    }
};

// Harness registration policy — see ./canvas.tool.ts for why this is a separate literal.
export const registration = {
    group: 'runtime',
    // The canvas activation, like the rest of the family (§10.1): one switch, because a
    // deployment that advertises the drawing tools but not the look door hands the agent a
    // surface it cannot check.
    activation: 'canvas',
    // SYNC: the batch result names the revision the next call's `expects` is written
    // against, so the round cannot proceed without it.
    mode: 'sync',
    // 260, between `canvas` (259) and `userView` (261): the family reads open -> draw ->
    // look in catalogue order.
    order: 260,
    // SESSION-BOUND, like `browser`/`userClick`/`userType`: a `canvas-N` id resolves only
    // in the harness that minted it, and `userDraw` reaches that registry through the
    // harness's own router, so there is no standalone body a session-less call could run.
    sessionBound: true,
    alwaysDeclared: false,
    listed: true
} as const;

export const execute = (context: any) => {
    const harness = context?.harness;

    if (harness === undefined) {
        throw new Error('userDraw requires the live harness reference.');
    }

    return harness.runtime.userDraw(context);
};

