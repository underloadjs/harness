// userView — independently compiled source entry for the canvas camera.
//
// Zero imports, on purpose (./screenshot.tool.ts:1-9 states the rule the packaging check
// asserts), so everything below is a literal and the implementation lives in
// `harness.runtime.userView` — the per-harness closure that resolves `surfaceId`, renders
// the retained scene through the renderer seam, and returns `toolMedia` with the image.
//
// NO VOLATILE ARGUMENT, and that is a contract, not an omission: the schema has no nonce,
// timestamp, or request id, because two calls with the SAME arguments are the same view.
// That identity is what lets the context trimmer's duplicate rule withhold the older images
// when `dropDuplicateCalls` is enabled — it is OFF by default, so the description says the
// harness MAY withhold older views and never promises the trim. A different `region` or
// `maxBytes` is a different view and is not deduplicated.
//
// This is the family's only deployment dependency: the default renderer is a Playwright SVG
// rasterizer, so a host without the optional `playwright` package refuses with the engine's
// install sentence while `canvas` and `userDraw` keep working (../canvas/render.ts).
//
// The static metadata is the DEFAULT-CONFIGURED fallback; the configured operation replaces
// it at registration (../../tools/surface/index.ts `createUserViewTool`).

export const metadata = {
    name: 'userView',
    description: 'Render a retained drawing surface and return its CURRENT image, by the id the `canvas` tool reported in `surfaceId` ("canvas-1"). The result is the image plus a one-line summary naming the `revision` it depicts and the `width`/`height` it depicts, so you know which state of the drawing you are looking at. This is the look door: `userDraw` answers with text only, so a draw-then-look loop calls this tool after each batch. `region` crops to a rectangle in canvas pixels and the image is that crop at its own size; `maxBytes` is an encoding target, and the harness chooses the format and scale that meet it. Call with the SAME arguments to refresh the view: the harness may withhold older duplicate views, so the newest one is what stays in context. A different `region` or `maxBytes` is a different view and is not deduplicated. Rendering needs the optional `playwright` package and Chromium (`yarn playwright install chromium`); on a host without them this tool refuses with that command, while `canvas` and `userDraw` keep working because drawing is a vector scene. For a live browser page use `screenshot` with `browserId` when this harness has the browser tools — a "browser-N" id is refused here on purpose, because `screenshot` owns the page camera.',
    tags: [
        'canvas',
        'view',
        'screen',
        'preview',
        'observe',
        'screenshot',
        'visual',
        'eyes'
    ],
    visibility: 'searchable',
    parameters: {
        type: 'object',
        properties: {
            surfaceId: {
                type: 'string',
                pattern: '^(browser|canvas|game)-[0-9]+$',
                description: 'The surface to render, by the id the `canvas` tool reported ("canvas-1"). A "browser-N" id is refused: capture a page with `screenshot` and `browserId`.'
            },
            region: {
                type: 'object',
                properties: {
                    x: {
                        type: 'integer',
                        minimum: 0
                    },
                    y: {
                        type: 'integer',
                        minimum: 0
                    },
                    width: {
                        type: 'integer',
                        minimum: 1
                    },
                    height: {
                        type: 'integer',
                        minimum: 1
                    }
                },
                required: [
                    'x',
                    'y',
                    'width',
                    'height'
                ],
                additionalProperties: false,
                description: 'A crop in canvas pixels. It must fit: x + width and y + height have to stay inside the canvas, which the refusal quotes.'
            },
            maxBytes: {
                type: 'integer',
                minimum: 0,
                description: 'An encoding TARGET, not a size to pad to: 0 means the harness profile, and the harness picks the format and scale that fit.'
            },
            timeoutMs: {
                type: 'integer',
                minimum: 1000,
                maximum: 120000,
                description: 'Bounds the render session. Default 30000.'
            }
        },
        additionalProperties: false,
        required: [
            'surfaceId'
        ]
    }
};

// Harness registration policy — see ./canvas.tool.ts for why this is a separate literal.
export const registration = {
    group: 'runtime',
    // The canvas activation, like the rest of the family (§10.1). There is NO `surfaces`
    // activation in v1: `userView` is a canvas row, and a live browser stays observable
    // through `screenshot` with `browserId`.
    activation: 'canvas',
    // SYNC, exactly like `screenshot` (./screenshot.tool.ts:111-113): the image is the input
    // to the next turn, so the round does not continue until it is in the transcript.
    mode: 'sync',
    // 261, the last row of the canvas family (`canvas` 259, `userDraw` 260): the look door
    // sorts after the doors that produce something to look at, and after the browser family
    // (255-258) that this row cross-references for a page.
    order: 261,
    // SESSION-BOUND, like its two siblings: the image is a projection of a scene that exists
    // only in the harness that drew it, so a session-less call has nothing to render.
    sessionBound: true,
    alwaysDeclared: false,
    listed: true
} as const;

export const execute = (context: any) => {
    const harness = context?.harness;

    if (harness === undefined) {
        throw new Error('userView requires the live harness reference.');
    }

    return harness.runtime.userView(context);
};

