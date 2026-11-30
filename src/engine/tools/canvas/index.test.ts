// tools/canvas/index.test.ts — the `canvas` and `userDraw` doors: the action grammar (§5.1),
// the batch dispatch (§5.2/§6.3), and the metadata a model reads.
//
// WHAT THESE TWO DOORS ACTUALLY OWN
// ----------------------------------------------------------------
// The state, the cap, the geometry ceiling, the op validation and the sentences that name
// `ops[i].<field>` all live in ./instances.ts, and both doors deliberately do NOT re-check them
// (a second copy of a rule is a second place to be wrong). What this file pins is the part only
// the doors own:
//
//   - the ACTION GRAMMAR. `action` defaults to `start`; each action refuses the arguments it
//     cannot use, with the argument names listed; and no action is ever media. Those rules are
//     body-enforced — the schema declares one flat object because a five-branch `oneOf` would
//     say less than the sentences — so the sentences ARE the contract.
//   - the SURFACE DISPATCH. `userDraw` resolves `surfaceId` through the real router (a stub
//     here would test a sentence this file re-typed instead of the table that produces it) and
//     checks a CAPABILITY rather than a kind string, which is why a browser id answers with the
//     missing-capability sentence: the capability check runs first, and the v1 table gives
//     browser `draw: false`. The friendlier §5.2 sentence is what a future kind without any
//     drawing would produce, and it is pinned in ./surface/userView.test.ts for the look door.
//   - the METADATA. Both rows restate their bounds as configured facts, so the numbers a model
//     is offered are the numbers this harness enforces. Every schema is asserted whole.
//
// WHY THE REGISTRY AND THE ROUTER ARE REAL
// ----------------------------------------------------------------
// Both doors are built over a real `createCanvasInstanceRegistry()` and a real
// `createSurfaceRouter()`, exactly as `harness.ts` wires them (§6.5/§10.4). That buys the two
// properties this file cares most about: the id `canvas` mints is the id `userDraw` mutates (one
// registry, three doors), and every refusal is the sentence the real collaborator writes. The
// only value in this file that is not known in advance is `startedAt`, a wall-clock
// `Date.now()` — it is matched with `expect.any(Number)`, and every other field, including the
// clipped geometry and the union bounds, is an exact literal.
import { describe, expect, it } from 'vitest';
import { HarnessError } from '../../util';
import {
    CANVAS_ID_PATTERN,
    CANVAS_METADATA,
    CANVAS_TOOL_NAME,
    USER_DRAW_METADATA,
    USER_DRAW_TOOL_NAME,
    createCanvasTool,
    createUserDrawTool
} from './index';
import {
    CANVAS_DEFAULT_BACKGROUND,
    CANVAS_DEFAULT_HEIGHT,
    CANVAS_DEFAULT_WIDTH,
    CANVAS_MIN_DIMENSION,
    DEFAULT_CANVAS_MAX_HEIGHT,
    DEFAULT_CANVAS_MAX_INSTANCES,
    DEFAULT_CANVAS_MAX_OPS_PER_CALL,
    DEFAULT_CANVAS_MAX_WIDTH,
    canvasUnknownIdMessage,
    createCanvasInstanceRegistry
} from './instances';
import type { CanvasInstanceRegistry } from './instances';
import {
    CANVAS_OP_TYPES,
    MAX_PATH_DATA_CHARS,
    MAX_POLYGON_POINTS,
    MAX_TEXT_CHARS,
    MIN_POLYGON_POINTS
} from './svg';
import {
    SURFACE_ID_PATTERN,
    createSurfaceRouter,
    surfaceIdShapeMessage,
    surfaceReservedMessage,
    surfaceUnconfiguredMessage
} from '../surface/router';

// The five actions, in the order the schema lists them: the refusal sentence quotes this list,
// so its order is part of the contract.
const CANVAS_ACTIONS = ['start', 'list', 'kill', 'killAll', 'clear'];

// A door call, in the shape the live path builds.
const call = (
    tool: { execute: (context: unknown) => Promise<unknown> },
    parameters: unknown
): Promise<unknown> => tool.execute({ parameters } as never);

// One refusal, exactly. vitest's Error-object comparison matches the CONSTRUCTOR too, and every
// refusal here is a `HarnessError` — the class the tool pipeline reports to the model — so the
// type and the message are asserted separately, with `toBe` on the text so a paraphrase fails
// rather than matching as a substring.
const refuses = async (label: string, pending: Promise<unknown>, message: string): Promise<void> => {
    const failure = await pending.then(
        () => undefined,
        (reason: unknown) => reason as Error
    );

    expect(failure, label).toBeInstanceOf(HarnessError);
    expect(failure?.message, label).toBe(message);
};

// One harness's worth of wiring: one registry, the lifecycle door, and the router the verb
// doors resolve through. Fresh per case, because the id counter and the cap are per-harness
// state (§D6) and a shared fixture would make an id assertion depend on test order.
const rig = (configuration: Record<string, unknown> = {}) => {
    const instances = createCanvasInstanceRegistry({ configuration });
    const surfaces = createSurfaceRouter();

    surfaces.register('canvas', instances);

    return {
        instances,
        surfaces,
        canvas: createCanvasTool(configuration, { instances }),
        userDraw: createUserDrawTool({ surfaces, configuration })
    };
};

// A second router holding a browser registry, for the dispatch sentences (§6.5).
const withBrowser = (instances: CanvasInstanceRegistry) => {
    const surfaces = createSurfaceRouter();

    surfaces.register('canvas', instances);
    surfaces.register('browser', { size: () => 0 } as unknown as never);

    return surfaces;
};

describe('canvas — the action grammar (§5.1)', () => {
    it('opens one when no action is given, and takes the geometry it is handed', async () => {
        const { canvas } = rig();

        expect(await call(canvas, { width: 320, height: 200, background: '#ff0000' })).toEqual({
            id: 'canvas-1',
            width: 320,
            height: 200,
            background: '#ff0000',
            revision: 0,
            ops: 0
        });
    });

    it('defaults to the 1024 x 768 white canvas the description promises', async () => {
        const { canvas } = rig();

        expect(await call(canvas, { action: 'start' })).toEqual({
            id: 'canvas-1',
            width: 1024,
            height: 768,
            background: '#ffffff',
            revision: 0,
            ops: 0
        });

        // The defaults the description quotes are the constants, not a restatement.
        expect(CANVAS_DEFAULT_WIDTH).toBe(1024);
        expect(CANVAS_DEFAULT_HEIGHT).toBe(768);
        expect(CANVAS_DEFAULT_BACKGROUND).toBe('#ffffff');
    });

    it('normalises the two accepted background forms and refuses the third', async () => {
        const { canvas } = rig();

        // `#rgb` expands and lowercases; the keyword survives; and a CSS named colour that is
        // NOT in the three accepted forms is refused rather than passed into markup.
        expect(await call(canvas, { width: 64, height: 64, background: '#F0A' })).toEqual({
            id: 'canvas-1',
            width: 64,
            height: 64,
            background: '#ff00aa',
            revision: 0,
            ops: 0
        });
        expect(await call(canvas, { width: 64, height: 64, background: 'TRANSPARENT' })).toEqual({
            id: 'canvas-2',
            width: 64,
            height: 64,
            background: 'transparent',
            revision: 0,
            ops: 0
        });

        await refuses(
            'a named colour',
            call(canvas, { action: 'start', background: 'rebeccapurple' }),
            'canvas "background" must be "#rgb", "#rrggbb" or "transparent"; got "rebeccapurple".'
        );
    });

    it('leaves the geometry ceiling and floor to the registry, which quotes the range', async () => {
        const { canvas } = rig({ maxWidth: 500, maxHeight: 400 });

        // Three different mistakes, three sentences that name the bound and the fix. The
        // ceiling comes from the configuration, so 501 is outside THIS harness's range even
        // though the published default would allow it.
        await refuses(
            'above the ceiling',
            call(canvas, { action: 'start', width: 501 }),
            'canvas "width" is 501, outside the range 64-500; make it smaller, or ask the host to raise "maxWidth".'
        );
        await refuses(
            'below the floor',
            call(canvas, { action: 'start', height: 63 }),
            'canvas "height" is 63, below the 64 floor; make it bigger.'
        );
        await refuses(
            'a fraction',
            call(canvas, { action: 'start', width: 100.5 }),
            'canvas "width" must be an integer between 64 and 500; got 100.5.'
        );
    });

    it('refuses an id on start, because start is what issues one', async () => {
        const { canvas } = rig();

        await refuses(
            'start with an id',
            call(canvas, { action: 'start', id: 'canvas-1' }),
            'canvas action "start" issues its own id; "id" names an existing canvas to "kill" or "clear".'
        );
    });

    it('lists every live canvas in start order, and takes nothing else', async () => {
        const { canvas } = rig();

        await call(canvas, { action: 'start' });
        await call(canvas, { action: 'start', width: 64, height: 64 });

        const listed = (await call(canvas, { action: 'list' })) as { canvases: Array<Record<string, unknown>> };

        // Start order, and the whole summary shape: an agent reads these numbers to decide
        // whether to draw again or look, so `revision` and `ops` are part of the contract.
        expect(listed).toEqual({
            canvases: [
                {
                    id: 'canvas-1',
                    width: 1024,
                    height: 768,
                    background: '#ffffff',
                    revision: 0,
                    ops: 0,
                    startedAt: expect.any(Number)
                },
                {
                    id: 'canvas-2',
                    width: 64,
                    height: 64,
                    background: '#ffffff',
                    revision: 0,
                    ops: 0,
                    startedAt: expect.any(Number)
                }
            ]
        });
        expect(Object.keys(listed.canvases[0])).toEqual([
            'id',
            'width',
            'height',
            'background',
            'revision',
            'ops',
            'startedAt'
        ]);

        // One extra argument or two: the sentence lists every one of them, in schema order.
        await refuses(
            'list with an id',
            call(canvas, { action: 'list', id: 'canvas-1' }),
            'canvas action "list" reports every live canvas and takes no other argument; drop "id".'
        );
        await refuses(
            'list with two arguments',
            call(canvas, { action: 'list', id: 'canvas-1', width: 64 }),
            'canvas action "list" reports every live canvas and takes no other argument; drop "id", "width".'
        );
    });

    it('clears one canvas, keeps the id, and bumps the revision', async () => {
        const { canvas, userDraw } = rig();

        await call(canvas, { action: 'start' });
        await call(userDraw, { surfaceId: 'canvas-1', ops: [{ type: 'rect', x: 1, y: 2, width: 3, height: 4 }] });

        expect(await call(canvas, { action: 'clear', id: 'canvas-1' })).toEqual({
            id: 'canvas-1',
            cleared: true,
            revision: 2
        });

        // The id survives with an empty scene, which is what makes `clear` the escape hatch for
        // a canvas that ran past `maxSceneOps`.
        expect(await call(canvas, { action: 'list' })).toEqual({
            canvases: [
                {
                    id: 'canvas-1',
                    width: 1024,
                    height: 768,
                    background: '#ffffff',
                    revision: 2,
                    ops: 0,
                    startedAt: expect.any(Number)
                }
            ]
        });

        await refuses(
            'clear with an extra argument',
            call(canvas, { action: 'clear', id: 'canvas-1', width: 64 }),
            'canvas action "clear" empties one canvas by "id" and takes no other argument; drop "width".'
        );
        await refuses(
            'clear on an unknown id',
            call(canvas, { action: 'clear', id: 'canvas-77' }),
            canvasUnknownIdMessage('canvas-77')
        );
    });

    it('kills one canvas, and never re-mints a killed id', async () => {
        const { canvas } = rig();

        await call(canvas, { action: 'start' });

        expect(await call(canvas, { action: 'kill', id: 'canvas-1' })).toEqual({
            id: 'canvas-1',
            killed: true
        });
        expect(await call(canvas, { action: 'list' })).toEqual({ canvases: [] });

        // The counter is monotonic for the life of the harness (§8.2): a stale id in the agent's
        // own transcript can never point at a different scene.
        const next = (await call(canvas, { action: 'start' })) as { id: string };

        expect(next.id).toBe('canvas-2');

        await refuses(
            'kill with an extra argument',
            call(canvas, { action: 'kill', id: 'canvas-2', width: 64 }),
            'canvas action "kill" closes one canvas by "id" and takes no other argument; drop "width".'
        );
        await refuses(
            'kill an id this harness never issued',
            call(canvas, { action: 'kill', id: 'canvas-99' }),
            canvasUnknownIdMessage('canvas-99')
        );
        await refuses(
            'kill a malformed id',
            call(canvas, { action: 'kill', id: 'canvas_x' }),
            'canvas "id" must look like "canvas-1"; got "canvas_x"; action "start" opens one, action "list" reports the live ids.'
        );
        await refuses(
            'kill with no id at all',
            call(canvas, { action: 'kill' }),
            'canvas "id" must look like "canvas-1"; got undefined; action "start" opens one, action "list" reports the live ids.'
        );
    });

    it('closes every live canvas with killAll, in start order, and reports the empty case', async () => {
        const { canvas } = rig();

        await call(canvas, { action: 'start' });
        await call(canvas, { action: 'start' });

        expect(await call(canvas, { action: 'killAll' })).toEqual({ killed: ['canvas-1', 'canvas-2'] });
        expect(await call(canvas, { action: 'killAll' })).toEqual({ killed: [] });

        await refuses(
            'killAll with an argument',
            call(canvas, { action: 'killAll', id: 'canvas-1' }),
            'canvas action "killAll" closes every live canvas and takes no other argument; drop "id".'
        );
    });

    it('holds the instance cap, and names both switches that clear it', async () => {
        const { canvas } = rig({ maxInstances: 1 });

        await call(canvas, { action: 'start' });

        await refuses(
            'over the cap',
            call(canvas, { action: 'start' }),
            'canvas keeps at most 1 live instances; kill one with action "kill" or action "killAll" before starting another.'
        );

        // Clearing a slot is the remedy the sentence gives, and it works.
        await call(canvas, { action: 'killAll' });

        expect(await call(canvas, { action: 'start' })).toEqual({
            id: 'canvas-2',
            width: 1024,
            height: 768,
            background: '#ffffff',
            revision: 0,
            ops: 0
        });
    });

    it('refuses an unknown action by naming the five it accepts', async () => {
        const { canvas } = rig();

        await refuses(
            'an invented action',
            call(canvas, { action: 'teleport' }),
            `canvas "action" must be one of ${CANVAS_ACTIONS.join(', ')}; got "teleport"; action "start" opens one, action "list" reports the live ids.`
        );
        await refuses(
            'a non-string action',
            call(canvas, { action: 7 }),
            `canvas "action" must be one of ${CANVAS_ACTIONS.join(', ')}; got 7; action "start" opens one, action "list" reports the live ids.`
        );
    });

    it('answers every action with plain JSON — never media (§5.1)', async () => {
        const { canvas, userDraw } = rig();

        // A canvas with a drawing on it, so `list`/`clear`/`kill` have something real to report.
        await call(canvas, { action: 'start' });
        await call(userDraw, { surfaceId: 'canvas-1', ops: [{ type: 'rect', x: 0, y: 0, width: 4, height: 4 }] });

        const results = {
            start: await call(canvas, { action: 'start' }),
            list: await call(canvas, { action: 'list' }),
            clear: await call(canvas, { action: 'clear', id: 'canvas-1' }),
            kill: await call(canvas, { action: 'kill', id: 'canvas-1' }),
            killAll: await call(canvas, { action: 'killAll' })
        };

        // The lifecycle door has no eyes: an image here would defeat the economy the family is
        // built on (a view is `userView`, and the trimmer deduplicates it).
        for (const [action, value] of Object.entries(results)) {
            expect(value, action).not.toHaveProperty('__toolMedia');
            expect(value, action).not.toHaveProperty('mediaType');
            expect(value, action).not.toHaveProperty('data');
        }

        // One key set per action, exactly.
        expect(Object.keys(results.start as object)).toEqual(['id', 'width', 'height', 'background', 'revision', 'ops']);
        expect(Object.keys(results.list as object)).toEqual(['canvases']);
        expect(Object.keys(results.clear as object)).toEqual(['id', 'cleared', 'revision']);
        expect(Object.keys(results.kill as object)).toEqual(['id', 'killed']);
        expect(Object.keys(results.killAll as object)).toEqual(['killed']);
    });
});

describe('userDraw — the batch and the dispatch (§5.2, §6.3)', () => {
    it('applies the batch to the canvas the id resolves to, and answers with the receipt', async () => {
        const { canvas, userDraw } = rig();

        await call(canvas, { action: 'start' });

        // The receipt, whole: what went in, the revision it produced, how much scene is left,
        // and where on the canvas the batch landed.
        expect(await call(userDraw, {
            surfaceId: 'canvas-1',
            ops: [{ type: 'rect', x: 10, y: 20, width: 100, height: 50, fill: '#ff0000' }]
        })).toEqual({
            surfaceId: 'canvas-1',
            applied: 1,
            revision: 1,
            sceneOps: 1,
            bounds: { x: 10, y: 20, width: 100, height: 50 },
            clipped: false
        });
    });

    it('adds to the drawing: a later batch extends the scene, and the bounds union', async () => {
        const { canvas, userDraw } = rig();

        await call(canvas, { action: 'start' });
        await call(userDraw, { surfaceId: 'canvas-1', ops: [{ type: 'rect', x: 10, y: 20, width: 100, height: 50 }] });

        expect(await call(userDraw, {
            surfaceId: 'canvas-1',
            ops: [
                { type: 'ellipse', cx: 5, cy: 5, rx: 4, ry: 3 },
                { type: 'text', x: 10, y: 10, text: 'hi', fontSize: 24, fill: '#00ff00' }
            ]
        })).toEqual({
            surfaceId: 'canvas-1',
            applied: 2,
            revision: 2,
            sceneOps: 3,
            // The union of the ellipse (1,2 → 9,8) and the 24 px text box (10,10 → 47.8,42):
            // the numbers the projection produces, which is what `userView` is addressed by.
            bounds: { x: 1, y: 2, width: 37.8, height: 32 },
            clipped: false
        });
    });

    it('clips geometry that runs past the canvas and says so', async () => {
        const { canvas, userDraw } = rig();

        await call(canvas, { action: 'start' });

        // 900+400 > 1024 and 700+400 > 768: out-of-bounds geometry is CLIPPED, not refused, so
        // the model sees the miss in `bounds`/`clipped` and corrects it.
        expect(await call(userDraw, {
            surfaceId: 'canvas-1',
            ops: [{ type: 'rect', x: 900, y: 700, width: 400, height: 400 }]
        })).toEqual({
            surfaceId: 'canvas-1',
            applied: 1,
            revision: 1,
            sceneOps: 1,
            bounds: { x: 900, y: 700, width: 124, height: 68 },
            clipped: true
        });
    });

    it('is atomic: one invalid op in a batch applies nothing at all', async () => {
        const { canvas, userDraw } = rig();

        await call(canvas, { action: 'start' });
        await call(userDraw, { surfaceId: 'canvas-1', ops: [{ type: 'rect', x: 1, y: 2, width: 3, height: 4 }] });

        await refuses(
            'the second op is the bad one',
            call(userDraw, {
                surfaceId: 'canvas-1',
                ops: [
                    { type: 'rect', x: 5, y: 6, width: 7, height: 8 },
                    { type: 'rect', x: 1, y: 2, width: 10000000, height: 3 }
                ]
            }),
            'userDraw refuses ops[1].width is 10000000; a length or radius must be a finite number between 0 and 1000000.'
        );

        // Still revision 1 with one op: the valid first op did NOT land, which is the whole
        // point of validating the batch before applying it.
        expect(await call(canvas, { action: 'list' })).toEqual({
            canvases: [
                {
                    id: 'canvas-1',
                    width: 1024,
                    height: 768,
                    background: '#ffffff',
                    revision: 1,
                    ops: 1,
                    startedAt: expect.any(Number)
                }
            ]
        });
    });

    it('honours expects as the stale-write guard, in both directions', async () => {
        const { canvas, userDraw } = rig();

        await call(canvas, { action: 'start' });
        await call(userDraw, { surfaceId: 'canvas-1', ops: [{ type: 'rect', x: 1, y: 2, width: 3, height: 4 }] });
        await call(userDraw, { surfaceId: 'canvas-1', ops: [{ type: 'rect', x: 1, y: 2, width: 3, height: 4 }] });

        // Written against a revision the canvas no longer has: the batch is refused and the
        // sentence names the revision to retry with.
        await refuses(
            'a stale expects',
            call(userDraw, {
                surfaceId: 'canvas-1',
                ops: [{ type: 'rect', x: 0, y: 0, width: 8, height: 8 }],
                expects: 0
            }),
            'userDraw refuses canvas-1: it is at revision 2, not the 0 "expects" named; retry without "expects", or with "expects": 2.'
        );

        expect(await call(userDraw, {
            surfaceId: 'canvas-1',
            ops: [{ type: 'rect', x: 0, y: 0, width: 8, height: 8 }],
            expects: 2
        })).toEqual({
            surfaceId: 'canvas-1',
            applied: 1,
            revision: 3,
            sceneOps: 3,
            bounds: { x: 0, y: 0, width: 8, height: 8 },
            clipped: false
        });
    });

    it('refuses a batch that is not a non-empty array, naming the argument', async () => {
        const { canvas, userDraw } = rig();

        await call(canvas, { action: 'start' });

        const refusals: Array<[string, unknown, string]> = [
            ['an empty batch', [], 'userDraw needs at least one op; "ops" is empty on canvas-1.'],
            ['a string', 'draw a square', 'userDraw "ops" is "draw a square", which is not an array of ops.'],
            ['null', null, 'userDraw "ops" is null, which is not an array of ops.'],
            ['missing', undefined, 'userDraw "ops" is undefined, which is not an array of ops.']
        ];

        for (const [label, ops, message] of refusals) {
            await refuses(label, call(userDraw, { surfaceId: 'canvas-1', ops }), message);
        }
    });

    it('lets the registry validate the ops, so the refusal names the index, the field, and the fix', async () => {
        const { canvas, userDraw } = rig();

        await call(canvas, { action: 'start' });

        await refuses(
            'an op type that does not exist',
            call(userDraw, { surfaceId: 'canvas-1', ops: [{ type: 'hexagon' }] }),
            'userDraw refuses ops[0].type is "hexagon", which is not a canvas op; use line, rect, ellipse, polygon, path, text.'
        );
        await refuses(
            'a field the op type has no use for',
            call(userDraw, { surfaceId: 'canvas-1', ops: [{ type: 'rect', x: 0, y: 0, width: 1, height: 1, radius: 4 }] }),
            'userDraw refuses ops[0].radius: a "rect" op has no "radius" field; a "rect" op takes type, x, y, width, height, rx, ry, fill, stroke, strokeWidth, opacity.'
        );
        await refuses(
            'a colour outside the accepted grammar',
            call(userDraw, { surfaceId: 'canvas-1', ops: [{ type: 'rect', x: 1, y: 2, width: 3, height: 4, fill: 'rgb(1,2,3)' }] }),
            'userDraw refuses ops[0].fill is "rgb(1,2,3)", which is not a canvas color; use "#rgb", "#rrggbb", "#rrggbbaa", "none", "transparent", or one of black, white, red, green, blue, yellow, orange, purple, gray, grey.'
        );
    });

    it('answers a browser id with the wrong-verb sentence §5.2 promises', async () => {
        const { canvas, instances } = rig();
        const userDraw = createUserDrawTool({ surfaces: withBrowser(instances) });

        await call(canvas, { action: 'start' });

        // THE ORDERING THAT MAKES ACCEPTANCE #6 TRUE. The v1 table gives browser `draw: false`,
        // so a capability check first would answer EVERY browser id with the generic
        // "has no draw capability" line and the §5.2 sentence — the one that names the three
        // tools a browser id actually needs — would be unreachable. The kind check therefore
        // runs first (../index.ts:userDrawSurfaceMessage), and the generic capability sentence
        // stays as the guard for a future kind that is canvas-like but cannot be drawn on.
        await refuses(
            'a browser surface',
            call(userDraw, { surfaceId: 'browser-1', ops: [{ type: 'rect', x: 0, y: 0, width: 1, height: 1 }] }),
            'userDraw draws on canvas surfaces; "browser-1" is a browser surface — drive it with userClick/userType, or capture it with screenshot.'
        );
    });

    it('refuses a reserved kind, a malformed id, and an unconfigured kind', async () => {
        const { canvas, surfaces } = rig();
        const userDraw = createUserDrawTool({ surfaces });
        const bare = createUserDrawTool({ surfaces: createSurfaceRouter() });

        await call(canvas, { action: 'start' });

        await refuses(
            'a game surface',
            call(userDraw, { surfaceId: 'game-1', ops: [{ type: 'rect', x: 0, y: 0, width: 1, height: 1 }] }),
            surfaceReservedMessage('game-1')
        );
        await refuses(
            'an invented id',
            call(userDraw, { surfaceId: 'canvas_1', ops: [{ type: 'rect', x: 0, y: 0, width: 1, height: 1 }] }),
            surfaceIdShapeMessage('canvas_1')
        );
        await refuses(
            'no surfaceId at all',
            call(userDraw, { ops: [{ type: 'rect', x: 0, y: 0, width: 1, height: 1 }] }),
            surfaceIdShapeMessage(undefined)
        );
        await refuses(
            'a kind with no registry',
            call(bare, { surfaceId: 'canvas-1', ops: [{ type: 'rect', x: 0, y: 0, width: 1, height: 1 }] }),
            surfaceUnconfiguredMessage('canvas', 'canvas-1')
        );

        // The same sentences as literals, so the router and this file cannot drift in lockstep.
        await refuses(
            'an invented id, quoted',
            call(userDraw, { surfaceId: 'canvas_1', ops: [{ type: 'rect', x: 0, y: 0, width: 1, height: 1 }] }),
            'a surface id must look like "browser-1", "canvas-1" or "game-1"; got "canvas_1".'
        );
        await refuses(
            'a game surface, quoted',
            call(userDraw, { surfaceId: 'game-1', ops: [{ type: 'rect', x: 0, y: 0, width: 1, height: 1 }] }),
            'game-1 is a game surface; game surfaces are reserved and not implemented, so no tool on this harness can act on them.'
        );
        await refuses(
            'a kind with no registry, quoted',
            call(bare, { surfaceId: 'canvas-1', ops: [{ type: 'rect', x: 0, y: 0, width: 1, height: 1 }] }),
            'canvas surfaces are not configured on this harness; configure "canvas" to use canvas-1.'
        );
    });

    it('refuses an id the registry never issued, with the canvas sentence', async () => {
        const { canvas, userDraw } = rig();

        await call(canvas, { action: 'start' });

        // The router answers the KIND question only (§6.3): `canvas-99` resolves as a canvas, so
        // the registry's own unknown-id sentence — with its remedy in the canvas action
        // vocabulary — is what the caller reads.
        await refuses(
            'an id that was never minted',
            call(userDraw, { surfaceId: 'canvas-99', ops: [{ type: 'rect', x: 0, y: 0, width: 1, height: 1 }] }),
            canvasUnknownIdMessage('canvas-99')
        );

        expect(
            canvasUnknownIdMessage('canvas-99')
        ).toBe(
            'canvas has no live instance "canvas-99"; action "start" opens one, action "list" reports the live ids.'
        );
    });

    it('answers with text only — no image, no attachment (§2/D3)', async () => {
        const { canvas, userDraw } = rig();

        await call(canvas, { action: 'start' });

        const receipt = (await call(userDraw, {
            surfaceId: 'canvas-1',
            ops: [{ type: 'rect', x: 0, y: 0, width: 4, height: 4 }]
        })) as Record<string, unknown>;

        expect(Object.keys(receipt)).toEqual(['surfaceId', 'applied', 'revision', 'sceneOps', 'bounds', 'clipped']);
        expect(receipt).not.toHaveProperty('__toolMedia');
        expect(receipt).not.toHaveProperty('mediaType');
        expect(receipt).not.toHaveProperty('image');
        expect(receipt).not.toHaveProperty('data');
    });
});

describe('canvas metadata — the facts a model reads (§5.1)', () => {
    it('publishes the §5.1 schema, whole', () => {
        expect(CANVAS_METADATA.name).toBe('canvas');
        expect(CANVAS_TOOL_NAME).toBe('canvas');
        expect(CANVAS_METADATA.visibility).toBe('searchable');
        expect(CANVAS_METADATA.mode).toBe('sync');
        expect(CANVAS_METADATA.tags).toEqual([
            'canvas',
            'draw',
            'paint',
            'sketch',
            'diagram',
            'surface',
            'instance',
            'open',
            'visual'
        ]);

        expect(CANVAS_METADATA.parameters).toEqual({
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
                    description:
                        'With "start" only: "#rgb", "#rrggbb" or "transparent". Default "#ffffff".'
                }
            },
            additionalProperties: false,
            required: ['action']
        });

        // The schema's pattern and the constant the body re-checks are one string.
        expect(CANVAS_ID_PATTERN).toBe('^canvas-[0-9]+$');
    });

    it('offers the bounds this harness enforces, not the shipped defaults', () => {
        const { canvas } = rig({ maxInstances: 2, maxWidth: 800, maxHeight: 600 });
        const parameters = canvas.parameters as {
            properties: Record<string, { minimum?: number; maximum?: number }>;
        };

        expect(parameters.properties.width.maximum).toBe(800);
        expect(parameters.properties.height.maximum).toBe(600);
        expect(parameters.properties.width.minimum).toBe(CANVAS_MIN_DIMENSION);
        expect(CANVAS_MIN_DIMENSION).toBe(64);
        expect(DEFAULT_CANVAS_MAX_WIDTH).toBe(4_096);
        expect(DEFAULT_CANVAS_MAX_HEIGHT).toBe(4_096);
        expect(DEFAULT_CANVAS_MAX_INSTANCES).toBe(8);

        // The same three numbers appear in the sentence the model reads.
        expect(canvas.description).toContain(
            'This harness keeps at most 2 live canvases at a time, each at most 800 x 600 pixels, and action "kill" or action "killAll" frees a slot.'
        );
        expect(CANVAS_METADATA.description).toContain(
            'This harness keeps at most 8 live canvases at a time, each at most 4096 x 4096 pixels, and action "kill" or action "killAll" frees a slot.'
        );
    });

    it('gives the door the module metadata verbatim, so a schema cannot have two copies', () => {
        const { canvas } = rig();

        expect(canvas.name).toBe('canvas');
        expect(canvas.description).toBe(CANVAS_METADATA.description);
        expect(canvas.parameters).toEqual(CANVAS_METADATA.parameters);
        expect(canvas.tags).toEqual(CANVAS_METADATA.tags);
        expect(canvas.visibility).toBe('searchable');
        expect(canvas.mode).toBe('sync');
    });

    it('keeps the §5.1 description honest about what the family does', () => {
        const description = CANVAS_METADATA.description;

        // The id, the actions, and the two doors the id is addressed to.
        expect(description).toContain('get its id, like "canvas-1"');
        expect(description).toContain('`userDraw` applies a batch of drawing ops to it and `userView` renders the scene and returns the IMAGE');
        expect(description).toContain('The scene is RETAINED between calls');
        expect(description).toContain('array order is the paint order');

        // Drawing is free of Chromium; only the look door needs it, and `userDraw` never shows
        // the picture. That sentence is the loop staying cheap.
        expect(description).toContain('Drawing needs no browser');
        expect(description).toContain('`userDraw` answers with TEXT only');

        // The ephemeral clause: a restored harness has no canvases.
        expect(description).toContain('Ids are never reused');
        expect(description).toContain('a restored harness starts with none');
        expect(description).toContain('The default is a 1024 x 768 white canvas');
    });
});

describe('userDraw metadata — the facts a model reads (§5.2)', () => {
    it('publishes the §5.2 schema, whole', () => {
        expect(USER_DRAW_METADATA.name).toBe('userDraw');
        expect(USER_DRAW_TOOL_NAME).toBe('userDraw');
        expect(USER_DRAW_METADATA.visibility).toBe('searchable');
        expect(USER_DRAW_METADATA.mode).toBe('sync');
        expect(USER_DRAW_METADATA.parameters).toEqual({
            type: 'object',
            properties: {
                surfaceId: {
                    type: 'string',
                    pattern: '^(browser|canvas|game)-[0-9]+$',
                    description:
                        'The surface to draw on, by the id the `canvas` tool reported ("canvas-1"). A "browser-N" id is refused: drive a page with `userClick`/`userType`.'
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
                                enum: ['line', 'rect', 'ellipse', 'polygon', 'path', 'text'],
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
                                minItems: 3,
                                maxItems: 4_096,
                                items: {
                                    type: 'object',
                                    properties: { x: { type: 'number' }, y: { type: 'number' } },
                                    required: ['x', 'y'],
                                    additionalProperties: false
                                },
                                description:
                                    'A polygon as 3 or more points, in paint order. Do not repeat the first point.'
                            },
                            d: {
                                type: 'string',
                                minLength: 1,
                                maxLength: 8_192,
                                description:
                                    'An SVG path: commands M m L l H h V v C c S s Q q T t A a Z z and numbers only.'
                            },
                            text: { type: 'string', minLength: 1, maxLength: 4_096 },
                            fontSize: { type: 'number', minimum: 1, maximum: 512 },
                            fontFamily: { type: 'string', enum: ['sans-serif', 'serif', 'monospace'] },
                            anchor: { type: 'string', enum: ['start', 'middle', 'end'] },
                            weight: { type: 'string', enum: ['normal', 'bold'] },
                            fill: {
                                type: 'string',
                                maxLength: 64,
                                description:
                                    '"#rgb", "#rrggbb", "#rrggbbaa", "none", "transparent", or: black, white, red, green, blue, yellow, orange, purple, gray, grey.'
                            },
                            stroke: { type: 'string', maxLength: 64 },
                            strokeWidth: { type: 'number', minimum: 0, maximum: 256 },
                            opacity: { type: 'number', minimum: 0, maximum: 1 }
                        },
                        additionalProperties: false,
                        required: ['type']
                    },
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
            required: ['surfaceId', 'ops']
        });

        // One pattern for every `user*` verb, owned by the router (§6.3).
        expect(SURFACE_ID_PATTERN).toBe('^(browser|canvas|game)-[0-9]+$');
    });

    it('mirrors the op bounds the projection owns, instead of declaring a second copy', () => {
        const items = (USER_DRAW_METADATA.parameters as {
            properties: { ops: { items: Record<string, Record<string, unknown> & { enum?: string[] }> } };
        }).properties.ops.items;

        expect(items.properties.type.enum).toEqual([...CANVAS_OP_TYPES]);
        expect(items.properties.points.minItems).toBe(MIN_POLYGON_POINTS);
        expect(items.properties.points.maxItems).toBe(MAX_POLYGON_POINTS);
        expect(items.properties.d.maxLength).toBe(MAX_PATH_DATA_CHARS);
        expect(items.properties.text.maxLength).toBe(MAX_TEXT_CHARS);

        // The three constants above are the values the schema restates.
        expect([MIN_POLYGON_POINTS, MAX_POLYGON_POINTS, MAX_PATH_DATA_CHARS, MAX_TEXT_CHARS]).toEqual([
            3,
            4_096,
            8_192,
            4_096
        ]);

        // 24 properties, one flat op object: the shape that lets every refusal name
        // `ops[i].<field>` instead of reporting a union mismatch. The list is the contract — a
        // new field is a deliberate edit here as well as in the schema.
        expect(Object.keys(items.properties)).toEqual([
            'type',
            'x',
            'y',
            'x1',
            'y1',
            'x2',
            'y2',
            'cx',
            'cy',
            'rx',
            'ry',
            'width',
            'height',
            'points',
            'd',
            'text',
            'fontSize',
            'fontFamily',
            'anchor',
            'weight',
            'fill',
            'stroke',
            'strokeWidth',
            'opacity'
        ]);
        expect(items.required).toEqual(['type']);
        expect(items.additionalProperties).toBe(false);
    });

    it('offers the configured batch ceiling, in the schema and in the sentence', () => {
        const { surfaces } = rig();
        const capped = createUserDrawTool({ surfaces, configuration: { maxOpsPerCall: 8 } });
        const itemsOf = (tool: { parameters?: Record<string, unknown> }) =>
            (tool.parameters as { properties: { ops: { maxItems: number } } }).properties.ops;

        expect(itemsOf(capped).maxItems).toBe(8);
        expect(capped.description).toContain(
            'This harness takes at most 8 ops per call and keeps a bounded scene per canvas; a batch over either bound is refused whole, and `canvas` action "clear" or a new canvas is the remedy.'
        );

        expect(itemsOf({ parameters: USER_DRAW_METADATA.parameters }).maxItems).toBe(DEFAULT_CANVAS_MAX_OPS_PER_CALL);
        expect(DEFAULT_CANVAS_MAX_OPS_PER_CALL).toBe(256);
    });

    it('gives the door the module metadata verbatim, except the ceiling it configured', () => {
        const { surfaces } = rig();
        const tool = createUserDrawTool({ surfaces });

        expect(tool.name).toBe('userDraw');
        expect(tool.description).toBe(USER_DRAW_METADATA.description);
        expect(tool.parameters).toEqual(USER_DRAW_METADATA.parameters);
        expect(tool.tags).toEqual(USER_DRAW_METADATA.tags);
        expect(tool.visibility).toBe('searchable');
        expect(tool.mode).toBe('sync');
    });

    it('keeps the §5.2 tags, and keeps the promise that this tool shows no picture', () => {
        // The op vocabulary as tags, so a model thinking in shapes finds the tool that draws
        // them. Twelve, in the order §5.2 lists them.
        expect(USER_DRAW_METADATA.tags).toEqual([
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
        ]);

        const description = USER_DRAW_METADATA.description;

        expect(description).toContain('The batch is ATOMIC');
        expect(description).toContain('the refusal names `ops[i]` and the field that is wrong');
        expect(description).toContain('The scene is RETAINED');
        expect(description).toContain('`expects` is the optional guard');
        expect(description).toContain('This tool does NOT return the image');
        expect(description).toContain('A "browser-N" surface is refused here');

        // The word "preview" is deliberately absent: a reader who believes `userDraw` previews
        // never calls `userView`, which is the loop breaking in the expensive direction.
        expect(description.toLowerCase()).not.toContain('preview');
    });
});
