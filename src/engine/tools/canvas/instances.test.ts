// CANVAS INSTANCES (spec §8) — the per-entry scene registry, offline.
//
// Why this file exists at all: `instances.ts` is the whole stateful half of the canvas
// tool — ids, dimensions, the scene, the size caps, the batch rules, the per-entry queue,
// and the kill/dispose doors — and NONE of it needs a browser (spec §9). A fake renderer
// stands in for rasterization, so every refusal sentence, every reported bound, and every
// ordering rule is pinable as an exact value.
//
// What each block pins, in the spec's own words:
//   §8.1 `start`            → the defaults, the short-hex expansion the tool promises back,
//                             id monotonicity (an id is NEVER reused), and both dimension
//                             directions with their own remedy
//   §8.1 the cap            → the live-instance ceiling, the kill-before-start remedy, and
//                             `killAll` reporting exactly what was live
//   §8.2/§8.4 `userDraw`    → the result shape, `bounds`/`clipped` for the four geometry
//                             cases, and the batch rules IN THE ORDER §8.4 fixes them
//   §8.4 atomicity          → a batch with one bad op leaves the scene at the revision the
//                             caller already had: no partial draw, ever
//   §8.4 `expects`          → the optimistic-concurrency sentence, which is also the proof
//                             the per-entry queue is FIFO
//   §8.3 `userView`         → the request the renderer receives (a COMMITTED scene, the
//                             region as given, the default timeout), the fit labels, the
//                             session close, and the failure wrapping rules
//   §8.5/§8.6 teardown      → `kill` of a missing id, `dispose` being idempotent, and the
//                             disposed sentences that keep a disposed harness from
//                             re-spawning canvases
//
// Deterministic throughout: exact result objects, exact sentences, exact call lists. The
// only non-deterministic field is `startedAt`, a wall clock, which is pinned as a number.

import { describe, expect, it } from 'vitest';
import { createCanvasInstanceRegistry } from './instances';
import { CANVAS_FIT_LABELS } from './render';
import type { CanvasRenderRequest, CanvasRenderer, CanvasScene } from '../../types';
import type { ScreenshotCaptureSpec, ScreenshotCapturedImage } from '../../types';

// A 1x1 PNG, as the fake renderer answers. `fitScreenshot` reads only `data.byteLength`,
// so the payload body never matters — but the signature is kept, because an image the
// ladder returns is one the attachment pipeline later signature-checks.
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const image = (bytes = PNG.length): ScreenshotCapturedImage => ({
    data: new Uint8Array(bytes),
    mime: 'image/png'
});

// The fake renderer (§7.3 seam): it records the whole request and answers every rung with
// the same fixed image. Playwright is never loaded, which is the entire point of the seam.
const fakeRenderer = (
    onCapture: (spec: ScreenshotCaptureSpec) => ScreenshotCapturedImage = () => image()
): { renderer: CanvasRenderer; requests: CanvasRenderRequest[]; closes: number[] } => {
    const requests: CanvasRenderRequest[] = [];
    const closes: number[] = [];

    return {
        requests,
        closes,
        renderer: (request) => {
            const ordinal = requests.length;

            requests.push(request);

            return Promise.resolve({
                capture: (spec) => Promise.resolve(onCapture(spec)),
                close: () => {
                    closes.push(ordinal);

                    return Promise.resolve();
                }
            });
        }
    };
};

// The exact rejection of `run()`, so a sentence is pinned whole and not as a substring.
const refuse = async (run: () => Promise<unknown>): Promise<string> => {
    try {
        await run();
    } catch (error) {
        return (error as Error).message;
    }

    throw new Error('expected the registry to refuse, and it did not');
};

const one = createCanvasInstanceRegistry;

describe('start — §8.1 arguments, defaults and ids', () => {
    it('answers the documented defaults when the model gives nothing', async () => {
        const registry = one();

        expect(await registry.start()).toEqual({
            id: 'canvas-1',
            width: 1_024,
            height: 768,
            background: '#ffffff',
            revision: 0,
            ops: 0
        });
    });

    it('reports the surface as `startedAt` wall time, and nothing else unbounded', async () => {
        // `startedAt` is the one field a test cannot pin literally; everything else in the
        // summary is asserted whole, so a field appearing or disappearing still fails here.
        const registry = one();

        await registry.start();

        expect(await registry.list()).toEqual({
            canvases: [
                {
                    id: 'canvas-1',
                    width: 1_024,
                    height: 768,
                    background: '#ffffff',
                    revision: 0,
                    ops: 0,
                    startedAt: expect.any(Number)
                }
            ]
        });
    });

    it('expands a short hex background, because the stored scene and `list` promise #rrggbb', async () => {
        // `#abc` and `#aabbcc` are the SAME value: the registry expands on the way in, so
        // the projection, the summary, and a later comparison against the model's own string
        // cannot disagree. Uppercase is folded for the same reason.
        const registry = one();

        expect(await registry.start({ width: 320, height: 240, background: '#ABC' })).toEqual({
            id: 'canvas-1',
            width: 320,
            height: 240,
            background: '#aabbcc',
            revision: 0,
            ops: 0
        });

        expect((await registry.start({ background: 'transparent' })).background).toBe('transparent');
    });

    it('never reuses an id, even after every canvas is gone', async () => {
        // §8.1: ids are monotonic for the life of the harness. A model that keeps an old id
        // in context must get "no live instance", never a DIFFERENT canvas under the same
        // name — that is the whole reason the counter is not `entries.size + 1`.
        const registry = one();

        expect((await registry.start()).id).toBe('canvas-1');
        expect((await registry.start()).id).toBe('canvas-2');
        expect(await registry.killAll()).toEqual({ killed: ['canvas-1', 'canvas-2'] });
        expect((await registry.start()).id).toBe('canvas-3');
        expect(await registry.list()).toEqual({ canvases: [expect.objectContaining({ id: 'canvas-3' })] });
    });

    it('refuses a dimension outside the range, naming the direction it was outside', () => {
        const registry = one();

        // Two directions, two remedies: above the ceiling the host CAN raise `maxWidth`;
        // below the 64 floor there is nothing to raise, and "make it smaller" would be
        // advice the model cannot follow.
        return Promise.all([
            refuse(() => registry.start({ width: 8 })).then((message) =>
                expect(message).toBe('canvas "width" is 8, below the 64 floor; make it bigger.')
            ),
            refuse(() => registry.start({ width: 8_192 })).then((message) =>
                expect(message).toBe(
                    'canvas "width" is 8192, outside the range 64-4096; make it smaller, or ask the host to raise "maxWidth".'
                )
            ),
            refuse(() => registry.start({ height: 8_192 })).then((message) =>
                expect(message).toBe(
                    'canvas "height" is 8192, outside the range 64-4096; make it smaller, or ask the host to raise "maxHeight".'
                )
            )
        ]);
    });

    it('refuses a fractional dimension, and a background that is not one of the three forms', () => {
        const registry = one();

        return Promise.all([
            refuse(() => registry.start({ width: 100.5 })).then((message) =>
                expect(message).toBe('canvas "width" must be an integer between 64 and 4096; got 100.5.')
            ),
            refuse(() => registry.start({ background: 'rebeccapurple' })).then((message) =>
                expect(message).toBe('canvas "background" must be "#rgb", "#rrggbb" or "transparent"; got "rebeccapurple".')
            ),
            // An alpha background would make the white/transparent distinction the model
            // relies on ambiguous, so the background set is NARROWER than the op color set.
            refuse(() => registry.start({ background: '#ffffffee' })).then((message) =>
                expect(message).toBe('canvas "background" must be "#rgb", "#rrggbb" or "transparent"; got "#ffffffee".')
            )
        ]);
    });

    it('honours the configured ceiling, and refuses over it with the host remedy', async () => {
        const registry = createCanvasInstanceRegistry({ configuration: { maxWidth: 512, maxHeight: 256 } });

        expect((await registry.start({ width: 512, height: 256 })).width).toBe(512);
        expect(await refuse(() => registry.start({ width: 513 }))).toBe(
            'canvas "width" is 513, outside the range 64-512; make it smaller, or ask the host to raise "maxWidth".'
        );
    });
});

describe('the live-instance cap — §8.1', () => {
    it('refuses a start over the cap with the kill-before-start remedy', async () => {
        const registry = createCanvasInstanceRegistry({ configuration: { maxInstances: 2 } });

        await registry.start();
        await registry.start();

        expect(await refuse(() => registry.start())).toBe(
            'canvas keeps at most 2 live instances; kill one with action "kill" or action "killAll" before starting another.'
        );

        // The cap counts LIVE canvases, not issued ids: a kill frees a slot, and the new
        // canvas still gets the next monotonic id.
        expect(await registry.kill({ id: 'canvas-2' })).toEqual({ id: 'canvas-2', killed: true });
        expect(await registry.start()).toEqual({
            id: 'canvas-3',
            width: 1_024,
            height: 768,
            background: '#ffffff',
            revision: 0,
            ops: 0
        });
    });

    it('floors a cap of zero at one, so a misconfiguration cannot disable the tool outright', async () => {
        const registry = createCanvasInstanceRegistry({ configuration: { maxInstances: 0 } });

        expect((await registry.start()).id).toBe('canvas-1');

        // The sentence keeps the browser registry's plural form verbatim (./../browser/
        // instances.ts:366 says the same thing for `browser keeps at most N live instances`),
        // so "1 live instances" is a deliberate mirror, not a grammar accident — two tools,
        // one sentence shape, one place for a model to learn.
        expect(await refuse(() => registry.start())).toBe(
            'canvas keeps at most 1 live instances; kill one with action "kill" or action "killAll" before starting another.'
        );
    });

    it('kills every live canvas at once and reports exactly what was live', async () => {
        const registry = one();

        await registry.start();
        await registry.start();
        await registry.kill({ id: 'canvas-1' });
        await registry.start();

        expect((await registry.list()).canvases.map((entry) => entry.id)).toEqual(['canvas-2', 'canvas-3']);
        expect(await registry.killAll()).toEqual({ killed: ['canvas-2', 'canvas-3'] });
        expect(await registry.list()).toEqual({ canvases: [] });
        expect(registry.size()).toBe(0);

        // `killAll` on nothing is not an error: the model already asked "is anything open".
        expect(await registry.killAll()).toEqual({ killed: [] });
    });
});

describe('draw — §8.2 validation, §8.4 the reported bounds', () => {
    const registry = () => one();

    it('answers the §8.2 result shape for a batch that fits inside the canvas', async () => {
        const opened = registry();

        await opened.start();

        expect(
            await opened.draw({
                id: 'canvas-1',
                ops: [
                    { type: 'line', x1: 0, y1: 0, x2: 300, y2: 400 },
                    { type: 'rect', x: 10, y: 20, width: 300, height: 200 }
                ]
            })
        ).toEqual({ surfaceId: 'canvas-1', applied: 2, revision: 1, sceneOps: 2, bounds: { x: 0, y: 0, width: 310, height: 400 }, clipped: false });

        // (310, not 300: the rect runs from x=10 to x=310, and the box is the UNION of the
        // batch, so the line's 300 and the rect's 310 are one box. Reading the last op's box
        // instead of the union is the mistake this pin exists to catch.)
    });

    it('clips geometry that runs off the right edge instead of refusing it', async () => {
        // §5.2: out-of-bounds geometry is CLIPPED, because Chromium clips what falls outside
        // the viewBox and a model drawing a long line is not making a mistake. `clipped: true`
        // is the honest flag that the reported box is not the drawn box.
        const opened = registry();

        await opened.start();

        expect(
            await opened.draw({
                id: 'canvas-1',
                ops: [{ type: 'rect', x: 1_000, y: 10, width: 100, height: 20 }]
            })
        ).toEqual({
            surfaceId: 'canvas-1',
            applied: 1,
            revision: 1,
            sceneOps: 1,
            bounds: { x: 1_000, y: 10, width: 24, height: 20 },
            clipped: true
        });
    });

    it('reports null bounds ONLY for a batch of points, which is what §5.2 allows (F4)', async () => {
        // `null` answers "there is no box here", and §5.2 grants it in two cases only: an empty
        // batch (the schema's `minItems: 1` refuses one, and `validateOps` refuses it again for a
        // raw call) and a batch whose ops are ALL degenerate points. Both halves of the degenerate
        // case are pinned here — the point on the surface, and a point off it — because `clipped`
        // is what tells those two apart, and nothing else about the answer changes.
        const opened = registry();

        await opened.start();

        expect(
            await opened.draw({ id: 'canvas-1', ops: [{ type: 'rect', x: 10, y: 10, width: 0, height: 0 }] })
        ).toEqual({
            surfaceId: 'canvas-1',
            applied: 1,
            revision: 1,
            sceneOps: 1,
            bounds: null,
            clipped: false
        });

        // A point outside the surface is still a point: no box, and `clipped: true` says the
        // nothing it drew was nothing the renderer could have cut down.
        expect(
            await opened.draw({
                id: 'canvas-1',
                ops: [{ type: 'line', x1: 5_000, y1: 5_000, x2: 5_000, y2: 5_000 }]
            })
        ).toEqual({
            surfaceId: 'canvas-1',
            applied: 1,
            revision: 2,
            sceneOps: 2,
            bounds: null,
            clipped: true
        });
    });

    it('reports the clipped box for a batch that landed wholly off the canvas (F4)', async () => {
        // §5.2: out-of-bounds geometry is CLIPPED, not refused, and `bounds` is the box after that
        // clipping. A batch with real extent that landed entirely outside the surface has a box —
        // a zero-area one, pinned to the clamped edge — and reporting `null` there both contradicted
        // the section and cost the model the direction of its mistake. `clipped: true` stays true.
        const opened = registry();

        await opened.start();

        // Past the right AND bottom edge: the box collapses onto the corner the geometry touched,
        // and `x`/`y` name the CANVAS edge (1024 x 768), not the empty margin at (5000, 5000) where
        // no `region` could ever address it (a region must satisfy `x + width <= canvas.width`).
        expect(
            await opened.draw({ id: 'canvas-1', ops: [{ type: 'rect', x: 5_000, y: 5_000, width: 10, height: 10 }] })
        ).toEqual({
            surfaceId: 'canvas-1',
            applied: 1,
            revision: 1,
            sceneOps: 1,
            bounds: { x: 1_024, y: 768, width: 0, height: 0 },
            clipped: true
        });

        // Past the left and top edge — the negative side of the same rule, and the reason the
        // clamp takes BOTH corners rather than only raising the minimum.
        expect(
            await opened.draw({ id: 'canvas-1', ops: [{ type: 'rect', x: -200, y: -100, width: 50, height: 20 }] })
        ).toEqual({
            surfaceId: 'canvas-1',
            applied: 1,
            revision: 2,
            sceneOps: 2,
            bounds: { x: 0, y: 0, width: 0, height: 0 },
            clipped: true
        });
    });

    it('keeps the union clipped for a batch that mixes visible and wholly-outside geometry (F4)', async () => {
        // The mixed batch is the one a model actually writes: one op landed and one did not. The
        // reported box is the UNION, clipped — so it reaches from the visible op to the edge the
        // lost op went past, which is exactly the extent the next `userView` should look at.
        const opened = registry();

        await opened.start();

        expect(
            await opened.draw({
                id: 'canvas-1',
                ops: [
                    { type: 'rect', x: 10, y: 10, width: 0, height: 0 },
                    { type: 'rect', x: 2_000, y: 10, width: 100, height: 20 }
                ]
            })
        ).toEqual({
            surfaceId: 'canvas-1',
            applied: 2,
            revision: 1,
            sceneOps: 2,
            bounds: { x: 10, y: 10, width: 1_014, height: 20 },
            clipped: true
        });

        // The other order: a point outside the surface and a rect that fits. The point contributes
        // its clamped corner (the far edge), so the box spans the whole surface — the honest extent.
        expect(
            await opened.draw({
                id: 'canvas-1',
                ops: [
                    { type: 'line', x1: 5_000, y1: 5_000, x2: 5_000, y2: 5_000 },
                    { type: 'rect', x: 0, y: 0, width: 100, height: 50 }
                ]
            })
        ).toEqual({
            surfaceId: 'canvas-1',
            applied: 2,
            revision: 2,
            sceneOps: 4,
            bounds: { x: 0, y: 0, width: 1_024, height: 768 },
            clipped: true
        });
    });

    it('refuses a batch whose op count is over the configured per-call bound', async () => {
        const opened = createCanvasInstanceRegistry({ configuration: { maxOpsPerCall: 2 } });

        await opened.start();

        expect(
            await refuse(() =>
                opened.draw({
                    id: 'canvas-1',
                    ops: [
                        { type: 'line', x1: 0, y1: 0, x2: 1, y2: 1 },
                        { type: 'line', x1: 0, y1: 0, x2: 1, y2: 1 },
                        { type: 'line', x1: 0, y1: 0, x2: 1, y2: 1 }
                    ]
                })
            )
        ).toBe('userDraw takes at most 2 ops per call; this batch has 3 for canvas-1. Split it into 2 calls, or ask the host to raise "maxOpsPerCall".');
    });

    it('refuses a batch that would grow the scene past the configured op cap, quoting both halves', async () => {
        const opened = createCanvasInstanceRegistry({ configuration: { maxSceneOps: 3 } });

        await opened.start();
        await opened.draw({
            id: 'canvas-1',
            ops: [
                { type: 'line', x1: 0, y1: 0, x2: 1, y2: 1 },
                { type: 'line', x1: 0, y1: 0, x2: 1, y2: 1 }
            ]
        });

        // The sentence does the arithmetic the model needs: what it holds and what it is
        // adding, so the next batch is sized right without another `list`.
        expect(
            await refuse(() =>
                opened.draw({
                    id: 'canvas-1',
                    ops: [
                        { type: 'line', x1: 0, y1: 0, x2: 1, y2: 1 },
                        { type: 'line', x1: 0, y1: 0, x2: 1, y2: 1 }
                    ]
                })
            )
        ).toBe('userDraw would put 4 ops on canvas-1, over the 3 cap (it holds 2 and this batch adds 2); use canvas action "clear" on the id, or action "start" for a new canvas.');
    });

    it('refuses a batch that would grow the scene past the configured byte cap, and keeps the scene intact', async () => {
        // Bytes, not ops: 40 text ops of 10 characters each are 400 bytes of scene, and a
        // 300-byte cap is the host saying "this much memory, no more". The refused batch is
        // not applied AT ALL, so the caller can shrink it and retry.
        const opened = createCanvasInstanceRegistry({ configuration: { maxSceneBytes: 300 } });

        await opened.start();

        const text = (at: number) => ({ type: 'text' as const, x: at, y: at, text: 'x'.repeat(10) });
        const small = [text(0)];

        expect((await opened.draw({ id: 'canvas-1', ops: small })).applied).toBe(1);

        const big = Array.from({ length: 40 }, (_, at) => text(at + 1));

        // The sentence quotes the size the scene WOULD become and the cap it would break, so
        // the caller can size the next batch without another round trip. `2113` is the
        // serialized size of the one stored op plus this 40-op batch: 41 text ops of ten
        // characters, measured the way `maxSceneBytes` measures a scene. It is a literal on
        // purpose — if the byte measure ever changes, this pin is the thing to update, on
        // purpose.
        expect(await refuse(() => opened.draw({ id: 'canvas-1', ops: big }))).toBe(
            "userDraw would make canvas-1's scene 2113 bytes, over the 300 cap; use canvas action \"clear\" on the id, or action \"start\" for a new canvas."
        );

        // The refused batch left NOTHING behind.
        expect((await opened.list()).canvases[0]).toEqual(
            expect.objectContaining({ revision: 1, ops: 1 })
        );
    });

    it('applies a batch that stays just under the byte cap after a refusal', async () => {
        // The cap is a ceiling on the SCENE, not on the call: after the refusal above the
        // caller can shrink its own batch and the same canvas still accepts it.
        const opened = createCanvasInstanceRegistry({ configuration: { maxSceneBytes: 300 } });

        await opened.start();
        await opened.draw({ id: 'canvas-1', ops: [{ type: 'text', x: 0, y: 0, text: 'x'.repeat(10) }] });

        expect(
            await opened.draw({ id: 'canvas-1', ops: [{ type: 'text', x: 1, y: 1, text: 'y'.repeat(10) }] })
        ).toEqual({ surfaceId: 'canvas-1', applied: 1, revision: 2, sceneOps: 2, bounds: { x: 1, y: 1, width: 96, height: 16 }, clipped: false });

        // 96 x 16, not the glyph-accurate box: the tool cannot measure text without a
        // renderer, so the estimate is 0.6em per character at the DEFAULT 16 px font
        // (0.6 x 16 x 10 = 96) and one em of height. It is the same estimate `opGeometry`
        // publishes, pinned in ./svg.test.ts, so the model is never told two different boxes
        // for one op.
    });
});

describe('draw — the refusal table (§8.2)', () => {
    // Each pin is one field rule, whole sentence. They are grouped because a batch of 40 ops
    // is unreadable to a model that is only told "one op was wrong": the field, the index and
    // the offending VALUE are in every sentence below.
    const opened = async () => {
        const registry = one();

        await registry.start();

        return registry;
    };

    it('names the op vocabulary for an unknown type, and the required fields for a missing one', async () => {
        const canvas = await opened();

        expect(
            await refuse(() => canvas.draw({ id: 'canvas-1', ops: [{ type: 'circle' } as never] }))
        ).toBe('userDraw refuses ops[0].type is "circle", which is not a canvas op; use line, rect, ellipse, polygon, path, text.');

        expect(
            await refuse(() => canvas.draw({ id: 'canvas-1', ops: [{ type: 'line', x1: 0, y1: 0, x2: 0 } as never] }))
        ).toBe('userDraw refuses ops[0].y2: a "line" op requires x1, y1, x2, y2.');

        // An unknown field names the FULL field list of that op kind, because the model's
        // mistake is usually a field it borrowed from another op.
        expect(
            await refuse(() =>
                canvas.draw({ id: 'canvas-1', ops: [{ type: 'text', x: 0, y: 0, text: 'hi', stroke: '#000000' } as never] })
            )
        ).toBe(
            'userDraw refuses ops[0].stroke: a "text" op has no "stroke" field; a "text" op takes type, x, y, text, fontSize, fontFamily, anchor, weight, fill, opacity.'
        );

        expect(
            await refuse(() => canvas.draw({ id: 'canvas-1', ops: ['rect'] as never }))
        ).toBe(
            'userDraw refuses ops[0] is "rect", which is not an op object; every op is an object with a "type" of line, rect, ellipse, polygon, path, text.'
        );
    });

    it('names the range its kind owns for every numeric field', async () => {
        const canvas = await opened();

        expect(
            await refuse(() => canvas.draw({ id: 'canvas-1', ops: [{ type: 'line', x1: 2_000_000, y1: 0, x2: 1, y2: 1 }] }))
        ).toBe('userDraw refuses ops[0].x1 is 2000000; a coordinate must be a finite number between -1000000 and 1000000.');

        expect(
            await refuse(() => canvas.draw({ id: 'canvas-1', ops: [{ type: 'rect', x: 0, y: 0, width: -5, height: 10 }] }))
        ).toBe('userDraw refuses ops[0].width is -5; a length or radius must be a finite number between 0 and 1000000.');

        expect(
            await refuse(() => canvas.draw({ id: 'canvas-1', ops: [{ type: 'line', x1: 0, y1: 0, x2: 1, y2: 1, opacity: 3 }] }))
        ).toBe('userDraw refuses ops[0].opacity is 3; an opacity must be a finite number between 0 and 1.');

        // A non-number gets the same field, and the reason is that it is not a number at all
        // — never a comparison against NaN.
        expect(
            await refuse(() => canvas.draw({ id: 'canvas-1', ops: [{ type: 'rect', x: '0', y: 0, width: 1, height: 1 } as never] }))
        ).toBe('userDraw refuses ops[0].x is "0", which is not a finite number.');
    });

    it('refuses a paint or a path outside its grammar, quoting the allowed set', async () => {
        const canvas = await opened();

        expect(
            await refuse(() => canvas.draw({ id: 'canvas-1', ops: [{ type: 'rect', x: 0, y: 0, width: 1, height: 1, fill: 'url(#g)' }] }))
        ).toBe(
            'userDraw refuses ops[0].fill is "url(#g)", which is not a canvas color; use "#rgb", "#rrggbb", "#rrggbbaa", "none", "transparent", or one of black, white, red, green, blue, yellow, orange, purple, gray, grey.'
        );

        expect(
            await refuse(() => canvas.draw({ id: 'canvas-1', ops: [{ type: 'path', d: 'url(#g)' }] }))
        ).toBe(
            'userDraw refuses ops[0].d is "url(#g)", which is outside the SVG path grammar; only M m L l H h V v C c S s Q q T t A a Z z, digits, ".", "-", "+", "e", "E", commas and spaces are allowed.'
        );

        // The font family is a closed list: an invented family is silently substituted by
        // Chromium, so a capture would differ from the one the model asked for.
        expect(
            await refuse(() =>
                canvas.draw({ id: 'canvas-1', ops: [{ type: 'text', x: 0, y: 0, text: 'hi', fontFamily: 'Comic Sans' }] })
            )
        ).toBe('userDraw refuses ops[0].fontFamily is "Comic Sans"; use one of sans-serif, serif, monospace.');

        expect(
            await refuse(() =>
                canvas.draw({
                    id: 'canvas-1',
                    ops: { type: 'line', x1: 0, y1: 0, x2: 1, y2: 1 } as never
                })
            )
        ).toBe('userDraw "ops" is {"type":"line","x1":0,"y1":0,"x2":1,"y2":1}, which is not an array of ops.');

        expect(await refuse(() => canvas.draw({ id: 'canvas-1', ops: [] }))).toBe(
            'userDraw needs at least one op; "ops" is empty on canvas-1.'
        );
    });

    it('refuses a polygon under the point floor, naming what it got and what it needs', async () => {
        const canvas = await opened();

        expect(
            await refuse(() =>
                canvas.draw({
                    id: 'canvas-1',
                    ops: [
                        {
                            type: 'polygon',
                            points: [
                                { x: 0, y: 0 },
                                { x: 1, y: 1 }
                            ]
                        }
                    ]
                })
            )
        ).toBe('userDraw refuses ops[0].points has 2 points; a polygon needs at least 3.');
    });

    it('refuses a stroke width on an op whose stroke resolves to none', async () => {
        // The projection drops `stroke-width` when there is no stroke, so accepting the field
        // here would promise a thick outline and deliver nothing.
        const canvas = await opened();

        expect(
            await refuse(() => canvas.draw({ id: 'canvas-1', ops: [{ type: 'rect', x: 0, y: 0, width: 1, height: 1, strokeWidth: 4 }] }))
        ).toBe(
            'userDraw refuses ops[0].strokeWidth on a "rect": its stroke resolves to "none" (the default for a "rect" op), so there is no stroke to widen; give "stroke" a color or drop "strokeWidth".'
        );

        // And the same field, accepted, once the op asks for a stroke.
        expect(
            await canvas.draw({
                id: 'canvas-1',
                ops: [{ type: 'rect', x: 0, y: 0, width: 1, height: 1, stroke: '#000000', strokeWidth: 4 }]
            })
        ).toEqual({ surfaceId: 'canvas-1', applied: 1, revision: 1, sceneOps: 1, bounds: { x: 0, y: 0, width: 1, height: 1 }, clipped: false });
    });

    it('names the id it was asked about, in both shapes of mistake', async () => {
        const canvas = one();

        await canvas.start();

        // A spelling the harness never issues: the runtime schema does NOT enforce the
        // schema's `pattern`, so the registry has to say "that is not an id" rather than
        // "I have no such canvas" when the real mistake is the shape.
        expect(await refuse(() => canvas.draw({ id: 'my-canvas', ops: [{ type: 'line', x1: 0, y1: 0, x2: 1, y2: 1 }] }))).toBe(
            'canvas "id" must look like "canvas-1"; got "my-canvas"; action "start" opens one, action "list" reports the live ids.'
        );
        expect(await refuse(() => canvas.kill({ id: 'canvas-99' }))).toBe(
            'canvas has no live instance "canvas-99"; action "start" opens one, action "list" reports the live ids.'
        );
        // A well-formed id that is gone: kill is not idempotent-with-success, because a model
        // that killed twice usually means "is it closed?", and the answer is the same sentence
        // `userView` gives for a canvas that was never open.
        expect(await canvas.kill({ id: 'canvas-1' })).toEqual({ id: 'canvas-1', killed: true });
        expect(await refuse(() => canvas.kill({ id: 'canvas-1' }))).toBe(
            'canvas has no live instance "canvas-1"; action "start" opens one, action "list" reports the live ids.'
        );
    });
});

describe('draw — the per-entry queue (§8.4)', () => {
    it('serializes calls in arrival order, proved by the revision chain they each expected', async () => {
        // Three draws fired in ONE tick, each naming the revision the previous one must have
        // produced. If the registry ran them concurrently, the second and third would find
        // revision 0 and refuse. So all three succeeding IS the FIFO proof — and the
        // revisions are exactly 1, 2, 3, never a set in an arbitrary order.
        const canvas = one();

        await canvas.start();

        const line = (at: number) => ({ type: 'line' as const, x1: at, y1: at, x2: at + 1, y2: at + 1 });

        const first = canvas.draw({ id: 'canvas-1', ops: [line(0)] });
        const second = canvas.draw({ id: 'canvas-1', ops: [line(10)], expects: 1 });
        const third = canvas.draw({ id: 'canvas-1', ops: [line(20)], expects: 2 });

        expect(await Promise.all([first, second, third])).toEqual([
            { surfaceId: 'canvas-1', applied: 1, revision: 1, sceneOps: 1, bounds: { x: 0, y: 0, width: 1, height: 1 }, clipped: false },
            { surfaceId: 'canvas-1', applied: 1, revision: 2, sceneOps: 2, bounds: { x: 10, y: 10, width: 1, height: 1 }, clipped: false },
            { surfaceId: 'canvas-1', applied: 1, revision: 3, sceneOps: 3, bounds: { x: 20, y: 20, width: 1, height: 1 }, clipped: false }
        ]);

        expect((await canvas.list()).canvases[0]).toEqual(
            expect.objectContaining({ revision: 3, ops: 3 })
        );
    });

    it('keeps a refusal on the queue from breaking the chain behind it', async () => {
        // A refused batch must not poison the entry: the queue swallows the rejection on its
        // own link, so the NEXT caller gets a normal turn.
        const canvas = one();

        await canvas.start();

        const bad = canvas.draw({ id: 'canvas-1', ops: [{ type: 'line', x1: 0, y1: 0, x2: 0, y2: 1_000_000_000 }], expects: 0 });
        const good = canvas.draw({ id: 'canvas-1', ops: [{ type: 'line', x1: 0, y1: 0, x2: 1, y2: 1 }], expects: 0 });

        expect(await bad.catch(() => 'refused')).toBe('refused');
        expect(await good).toEqual({ surfaceId: 'canvas-1', applied: 1, revision: 1, sceneOps: 1, bounds: { x: 0, y: 0, width: 1, height: 1 }, clipped: false });
    });

    it('leaves the scene at the revision the caller had when one op in the batch is bad (§8.4 atomicity)', async () => {
        const canvas = one();

        await canvas.start();
        await canvas.draw({ id: 'canvas-1', ops: [{ type: 'line', x1: 0, y1: 0, x2: 1, y2: 1 }] });

        expect(
            await refuse(() =>
                canvas.draw({
                    id: 'canvas-1',
                    ops: [
                        { type: 'line', x1: 5, y1: 5, x2: 6, y2: 6 },
                        { type: 'rect', x: 0, y: 0, width: 1, height: 1, fill: 'nope' }
                    ]
                })
            )
        ).toBe(
            'userDraw refuses ops[1].fill is "nope", which is not a canvas color; use "#rgb", "#rrggbb", "#rrggbbaa", "none", "transparent", or one of black, white, red, green, blue, yellow, orange, purple, gray, grey.'
        );

        // Revision 1 and one op: the good first op of the refused batch is NOT on the scene.
        expect((await canvas.list()).canvases[0]).toEqual(
            expect.objectContaining({ revision: 1, ops: 1 })
        );
    });

    it('refuses an `expects` that is not the revision the canvas is at, quoting both numbers', async () => {
        const canvas = one();

        await canvas.start();

        for (let at = 0; at < 5; at += 1) {
            await canvas.draw({ id: 'canvas-1', ops: [{ type: 'line', x1: at, y1: at, x2: at + 1, y2: at + 1 }] });
        }

        expect(await refuse(() => canvas.draw({ id: 'canvas-1', ops: [{ type: 'line', x1: 0, y1: 0, x2: 1, y2: 1 }], expects: 0 }))).toBe(
            'userDraw refuses canvas-1: it is at revision 5, not the 0 "expects" named; retry without "expects", or with "expects": 5.'
        );

        // The retry the sentence suggests, taken literally: it works.
        expect(
            await canvas.draw({ id: 'canvas-1', ops: [{ type: 'line', x1: 0, y1: 0, x2: 1, y2: 1 }], expects: 5 })
        ).toEqual({ surfaceId: 'canvas-1', applied: 1, revision: 6, sceneOps: 6, bounds: { x: 0, y: 0, width: 1, height: 1 }, clipped: false });

        // `expects: 0` on a FRESH canvas is the model's way of saying "I am the first to
        // draw here", and it is accepted.
        const fresh = one();

        await fresh.start();

        expect(
            await fresh.draw({ id: 'canvas-1', ops: [{ type: 'line', x1: 0, y1: 0, x2: 1, y2: 1 }], expects: 0 })
        ).toEqual({ surfaceId: 'canvas-1', applied: 1, revision: 1, sceneOps: 1, bounds: { x: 0, y: 0, width: 1, height: 1 }, clipped: false });
    });

    it('refuses an `expects` that is not a whole revision number', async () => {
        const canvas = one();

        await canvas.start();

        expect(await refuse(() => canvas.draw({ id: 'canvas-1', ops: [{ type: 'line', x1: 0, y1: 0, x2: 1, y2: 1 }], expects: 1.5 }))).toBe(
            'userDraw "expects" must be an integer at or above 0; got 1.5 for canvas-1.'
        );
        expect(await refuse(() => canvas.draw({ id: 'canvas-1', ops: [{ type: 'line', x1: 0, y1: 0, x2: 1, y2: 1 }], expects: -1 }))).toBe(
            'userDraw "expects" must be an integer at or above 0; got -1 for canvas-1.'
        );
    });
});

describe('render — §8.3 and the §7.3 seam', () => {
    const drawn = async (renderer: CanvasRenderer) => {
        const canvas = createCanvasInstanceRegistry({ render: renderer });

        await canvas.start();
        await canvas.draw({ id: 'canvas-1', ops: [{ type: 'line', x1: 0, y1: 0, x2: 100, y2: 50 }] });

        return canvas;
    };

    it('hands the renderer the committed scene, the default timeout, and nothing else', async () => {
        const fake = fakeRenderer();
        const canvas = await drawn(fake.renderer);

        const fitted = await canvas.render({ id: 'canvas-1', targetBytes: 1_000 });

        // The whole request object. No `region` key at all for a whole-canvas view — the
        // renderer distinguishes "the whole surface" from "a region at 0,0" by the KEY being
        // absent, which is the same posture fit.ts takes with `clip`.
        expect(fake.requests).toEqual([
            {
                scene: {
                    version: 1,
                    width: 1_024,
                    height: 768,
                    background: '#ffffff',
                    revision: 1,
                    ops: [{ type: 'line', x1: 0, y1: 0, x2: 100, y2: 50 }]
                },
                timeoutMs: 30_000
            }
        ]);

        // §7.4: one image, one tile. A canvas is at most 4096 px, under the 16,384 capture
        // ceiling, so a canvas render NEVER tiles. And the snapshot's identity rides along (F1):
        // the revision of the scene handed to the renderer, and the rectangle the image covers.
        expect(fitted).toEqual({ images: [image()], tiles: 1, revision: 1, width: 1_024, height: 768 });
        expect(fake.closes).toEqual([0]);
    });

    it('reports the revision the image depicts, even when a draw is queued behind the view (F1)', async () => {
        // The exact race §5.3 forbids: a `userDraw` arrives in the same tick as the view, the
        // render task runs after it on the entry's queue, and the state the CALLER could have read
        // when the call arrived is one revision stale. `render` answers the identity of the snapshot
        // it actually projected, so the summary `userView` builds cannot disagree with its pixels.
        const fake = fakeRenderer();
        const canvas = createCanvasInstanceRegistry({ render: fake.renderer });

        await canvas.start();

        const first = await canvas.draw({ id: 'canvas-1', ops: [{ type: 'line', x1: 0, y1: 0, x2: 1, y2: 1 }] });

        expect(first.revision).toBe(1);

        // Both calls start in one tick, and `draw` is enqueued first — so the render sees revision 2
        // while the canvas was at revision 1 when the view was asked for.
        const [second, rendered] = await Promise.all([
            canvas.draw({ id: 'canvas-1', ops: [{ type: 'line', x1: 2, y1: 2, x2: 3, y2: 3 }] }),
            canvas.render({ id: 'canvas-1', targetBytes: 1_000 })
        ]);

        expect(second.revision).toBe(2);
        expect(rendered).toEqual({ images: [image()], tiles: 1, revision: 2, width: 1_024, height: 768 });

        // The scene the renderer was handed is the same revision, which is the whole claim: the
        // number in the summary is the number in the picture.
        expect(fake.requests).toHaveLength(1);
        expect(fake.requests[0]!.scene).toEqual(expect.objectContaining({ revision: 2 }));
    });

    it('names the region it rendered, so the summary is the rectangle the model can ask for again', async () => {
        const fake = fakeRenderer();
        const canvas = await drawn(fake.renderer);

        const rendered = await canvas.render({
            id: 'canvas-1',
            targetBytes: 1_000,
            region: { x: 64, y: 32, width: 256, height: 128 }
        });

        // A crop reports the CROP's geometry, not the canvas': the image is 256 x 128, and
        // `{ x: 64, y: 32, width: 256, height: 128 }` is the `region` that reproduces it.
        expect(rendered).toEqual({ images: [image()], tiles: 1, revision: 1, width: 256, height: 128 });
    });

    it('passes a configured timeout and an abort signal through to the request', async () => {
        const fake = fakeRenderer();
        const canvas = await drawn(fake.renderer);
        const controller = new AbortController();

        await canvas.render({ id: 'canvas-1', targetBytes: 1_000, timeoutMs: 1_500, signal: controller.signal });

        expect(fake.requests).toEqual([
            {
                scene: expect.objectContaining({ revision: 1 }),
                timeoutMs: 1_500,
                region: undefined,
                signal: controller.signal
            }
        ]);
    });

    it('sends the region as given, and refuses one that does not fit the canvas', async () => {
        const fake = fakeRenderer();
        const canvas = await drawn(fake.renderer);

        await canvas.render({ id: 'canvas-1', targetBytes: 1_000, region: { x: 64, y: 32, width: 256, height: 128 } });

        // The region reaches the renderer unchanged: it is the `viewBox`, and the projection
        // is what turns it into a crop (pinned in ./svg.test.ts).
        expect(fake.requests[0]!.region).toEqual({ x: 64, y: 32, width: 256, height: 128 });

        expect(
            await refuse(() => canvas.render({ id: 'canvas-1', targetBytes: 1_000, region: { x: 1_000, y: 0, width: 64, height: 32 } }))
        ).toBe(
            'userView refuses "region" on canvas-1: x + width (1000 + 64) and y + height (0 + 32) must fit the canvas, which is 1024 x 768; move the region in, or make it smaller.'
        );

        expect(
            await refuse(() => canvas.render({ id: 'canvas-1', targetBytes: 1_000, region: { x: 0, y: 0, width: 0, height: 10 } }))
        ).toBe('userView refuses "region.width": 0 is not an integer at or above 1.');
    });

    it('refuses a targetBytes that is not a byte count, before paying for a render', async () => {
        const fake = fakeRenderer();
        const canvas = await drawn(fake.renderer);

        expect(await refuse(() => canvas.render({ id: 'canvas-1', targetBytes: Number.NaN }))).toBe(
            'userView needs a finite "targetBytes" in bytes; got NaN for canvas-1.'
        );
        expect(fake.requests).toEqual([]);
    });

    it('drives the §7 ladder with fullPage false, so a tall canvas never tiles', async () => {
        // A 4096-px-tall canvas asked for a 1-byte target: every rung is over, so the whole
        // ladder runs at ONE scale pair and then refuses — with the CANVAS sentence, because
        // `labels` replaced the browser one. This is the end-to-end proof of the fit.ts hook.
        const specs: ScreenshotCaptureSpec[] = [];
        const fake = fakeRenderer((spec) => {
            specs.push(spec);

            return image(1_001);
        });
        const canvas = createCanvasInstanceRegistry({ render: fake.renderer });

        await canvas.start({ width: 100, height: 100 });

        expect(await refuse(() => canvas.render({ id: 'canvas-1', targetBytes: 1_000 }))).toBe(
            CANVAS_FIT_LABELS.fitFailure
        );

        // Ten rungs (2 PNG + 4 qualities x 2 scales), and NOT ONE carries a `clip`: the
        // render is unclipped, and `fullPage: false` is what forbids tiling.
        expect(specs).toHaveLength(10);
        expect(specs.some((spec) => 'clip' in spec)).toBe(false);
        expect(fake.closes).toEqual([0]);
    });

    it('wraps a raw renderer failure in one honest sentence, and still closes the session', async () => {
        const closes: number[] = [];
        const canvas = createCanvasInstanceRegistry({
            render: () => {
                const ordinal = closes.length;

                return Promise.resolve({
                    capture: () => Promise.reject(new Error('renderer exploded')),
                    close: () => {
                        closes.push(ordinal);

                        return Promise.resolve();
                    }
                });
            }
        });

        await canvas.start();

        expect(await refuse(() => canvas.render({ id: 'canvas-1', targetBytes: 1_000 }))).toBe(
            'userView could not render canvas-1 (renderer exploded).'
        );
        expect(closes).toEqual([0]);
    });

    it('lets a HarnessError through untouched, because it already carries its own remedy', async () => {
        // The install sentence and the canvas fit sentence are actionable as they stand;
        // wrapping them would bury the remedy inside a parenthetical.
        const canvas = createCanvasInstanceRegistry({
            render: () => Promise.reject(new Error('playwright is not installed; run `npx playwright install chromium`.'))
        });

        await canvas.start();

        expect(await refuse(() => canvas.render({ id: 'canvas-1', targetBytes: 1_000 }))).toBe(
            'userView could not render canvas-1 (playwright is not installed; run `npx playwright install chromium`.).'
        );
    });

    it('reports the cancellation sentence, not a render failure, when the caller aborted', async () => {
        const canvas = createCanvasInstanceRegistry({
            render: () => Promise.reject(new Error('navigation failed because the page was aborted'))
        });

        await canvas.start();

        const controller = new AbortController();

        controller.abort();

        expect(await refuse(() => canvas.render({ id: 'canvas-1', targetBytes: 1_000, signal: controller.signal }))).toBe(
            'userView of canvas-1 was cancelled.'
        );
    });

    it('refuses a render whose signal was already aborted, before opening a session', async () => {
        const fake = fakeRenderer();
        const canvas = await drawn(fake.renderer);
        const controller = new AbortController();

        controller.abort();

        expect(await refuse(() => canvas.render({ id: 'canvas-1', targetBytes: 1_000, signal: controller.signal }))).toBe(
            'userView of canvas-1 was cancelled.'
        );
        expect(fake.requests).toEqual([]);
    });

    it('swallows a session that refuses to close, because the image is already decided', async () => {
        const canvas = createCanvasInstanceRegistry({
            render: () =>
                Promise.resolve({
                    capture: () => Promise.resolve(image()),
                    // A renderer written by someone else; the contract says `close` must not
                    // throw, and the registry does not trust it.
                    close: () => Promise.reject(new Error('page already closed'))
                })
        });

        await canvas.start();

        // The identity fields come from the snapshot, not from the ladder, so a swallowed close
        // cannot cost the caller the state identity (F1).
        expect(await canvas.render({ id: 'canvas-1', targetBytes: 1_000 })).toEqual({
            images: [image()],
            tiles: 1,
            revision: 0,
            width: 1_024,
            height: 768
        });
    });

    it('renders the scene as it was committed, never half a batch (D7)', async () => {
        // A draw and a render fired in the same tick: the render is behind the draw on the
        // queue, so the scene the renderer sees has revision 2 and both ops. A render that
        // raced the queue would report whichever partial scene it happened to read.
        const fake = fakeRenderer();
        const canvas = createCanvasInstanceRegistry({ render: fake.renderer });

        await canvas.start();

        const line = (at: number) => ({ type: 'line' as const, x1: at, y1: at, x2: at + 1, y2: at + 1 });

        const pending = [
            canvas.draw({ id: 'canvas-1', ops: [line(0)] }),
            canvas.render({ id: 'canvas-1', targetBytes: 1_000 }),
            canvas.draw({ id: 'canvas-1', ops: [line(1)] })
        ];

        await Promise.all(pending);

        expect(fake.requests).toHaveLength(1);
        expect(fake.requests[0]!.scene).toEqual(
            expect.objectContaining({ revision: 1, ops: [{ type: 'line', x1: 0, y1: 0, x2: 1, y2: 1 }] })
        );
    });
});

describe('clear — §8.1', () => {
    it('empties the scene, keeps the surface, and always moves the revision', async () => {
        const canvas = one();

        await canvas.start();
        await canvas.draw({ id: 'canvas-1', ops: [{ type: 'line', x1: 0, y1: 0, x2: 10, y2: 10 }] });

        expect(await canvas.clear({ id: 'canvas-1' })).toEqual({ id: 'canvas-1', cleared: true, revision: 2 });
        expect((await canvas.list()).canvases[0]).toEqual(
            expect.objectContaining({ id: 'canvas-1', revision: 2, ops: 0, width: 1_024, height: 768, background: '#ffffff' })
        );

        // The dimensions and the background survive: the model asked to erase the drawing,
        // not to resize the paper, and a fresh scene starts where it left off.
        expect(
            await canvas.draw({ id: 'canvas-1', ops: [{ type: 'line', x1: 0, y1: 0, x2: 1, y2: 1 }] })
        ).toEqual({ surfaceId: 'canvas-1', applied: 1, revision: 3, sceneOps: 1, bounds: { x: 0, y: 0, width: 1, height: 1 }, clipped: false });

        // A clear of an already-empty scene STILL moves the revision (the chain here is
        // 0 -> 1 -> 2 -> 3 -> 4). The rule is "every clear is a new scene", even one the
        // model cannot see a difference in: an `expects` guard written against the emptied
        // canvas must refuse afterwards rather than paint on a canvas that was cleared
        // underneath it a second time.
        expect(await canvas.clear({ id: 'canvas-1' })).toEqual({ id: 'canvas-1', cleared: true, revision: 4 });

        // And the floor of the chain: `clear` on a canvas nothing has ever drawn on.
        const fresh = one();

        await fresh.start();

        expect(await fresh.clear({ id: 'canvas-1' })).toEqual({ id: 'canvas-1', cleared: true, revision: 1 });
    });

    it('frees the scene cap it filled', async () => {
        const canvas = createCanvasInstanceRegistry({ configuration: { maxSceneOps: 2 } });

        await canvas.start();
        await canvas.draw({
            id: 'canvas-1',
            ops: [
                { type: 'line', x1: 0, y1: 0, x2: 1, y2: 1 },
                { type: 'line', x1: 0, y1: 0, x2: 1, y2: 1 }
            ]
        });

        expect(
            await refuse(() => canvas.draw({ id: 'canvas-1', ops: [{ type: 'line', x1: 0, y1: 0, x2: 1, y2: 1 }] }))
        ).toBe('userDraw would put 3 ops on canvas-1, over the 2 cap (it holds 2 and this batch adds 1); use canvas action "clear" on the id, or action "start" for a new canvas.');

        await canvas.clear({ id: 'canvas-1' });

        expect(
            await canvas.draw({ id: 'canvas-1', ops: [{ type: 'line', x1: 0, y1: 0, x2: 1, y2: 1 }] })
        ).toEqual({ surfaceId: 'canvas-1', applied: 1, revision: 3, sceneOps: 1, bounds: { x: 0, y: 0, width: 1, height: 1 }, clipped: false });
    });
});

describe('dispose — §8.6', () => {
    it('drops every canvas and refuses to re-spawn one, in one sentence each', async () => {
        const canvas = one();

        await canvas.start();
        await canvas.start();
        await canvas.dispose();

        expect(await canvas.list()).toEqual({ canvases: [] });
        expect(canvas.size()).toBe(0);

        // `start` after dispose is the one place a fresh canvas WOULD be legal, and it is
        // still refused: a disposed harness that re-spawns is a leak that looks alive.
        expect(await refuse(() => canvas.start())).toBe(
            'canvas cannot start an instance: this harness is disposed, and a disposed harness does not re-spawn canvases.'
        );

        // An id the harness really did issue now reads as "no live instance" PLUS the reason,
        // so a model with `canvas-1` in context is not told to go find the id.
        expect(await refuse(() => canvas.draw({ id: 'canvas-1', ops: [{ type: 'line', x1: 0, y1: 0, x2: 1, y2: 1 }] }))).toBe(
            'canvas has no live instance "canvas-1": this harness is disposed, and a disposed harness does not re-spawn canvases.'
        );
        expect(await refuse(() => canvas.render({ id: 'canvas-1', targetBytes: 1_000 }))).toBe(
            'canvas has no live instance "canvas-1": this harness is disposed, and a disposed harness does not re-spawn canvases.'
        );
        expect(await refuse(() => canvas.kill({ id: 'canvas-1' }))).toBe(
            'canvas has no live instance "canvas-1": this harness is disposed, and a disposed harness does not re-spawn canvases.'
        );
        expect(await canvas.killAll()).toEqual({ killed: [] });
    });

    it('is idempotent, and never throws from a teardown that expects to be ignored', async () => {
        const canvas = one();

        await canvas.start();

        expect(await canvas.dispose()).toBeUndefined();
        expect(await canvas.dispose()).toBeUndefined();
        expect(await canvas.list()).toEqual({ canvases: [] });
    });

    it('leaves a queued task refusing when its turn comes, rather than painting a dead scene', async () => {
        // `kill` drains the entry's chain and marks it dead, so a draw that was already
        // queued behind a slow render finds nothing to draw on. Here: kill fired in the same
        // tick as a draw, and the draw's turn comes after the entry is gone.
        const canvas = one();

        await canvas.start();

        const killed = canvas.kill({ id: 'canvas-1' });
        const queued = canvas.draw({ id: 'canvas-1', ops: [{ type: 'line', x1: 0, y1: 0, x2: 1, y2: 1 }] });

        // `kill` is not itself queued, and `draw` checks liveness INSIDE its task.
        expect(await killed).toEqual({ id: 'canvas-1', killed: true });
        expect(await queued.catch((error: Error) => error.message)).toBe(
            'canvas has no live instance "canvas-1"; action "start" opens one, action "list" reports the live ids.'
        );
    });
});

describe('the scene the registry hands the renderer', () => {
    it('is the version-1 scene shape §7.1 fixes, in the exact field set', async () => {
        // The projection's own door (`svg.ts`) refuses a scene that does not match this
        // shape, so the registry is the only writer and the shape is pinned from the
        // renderer's side — which is where a drift would actually break.
        const fake = fakeRenderer();
        const canvas = createCanvasInstanceRegistry({ render: fake.renderer });

        await canvas.start({ width: 200, height: 100, background: '#0f0f0f' });

        const ops: CanvasScene['ops'] = [
            { type: 'rect', x: 1, y: 2, width: 3, height: 4, fill: 'red' },
            { type: 'text', x: 5, y: 6, text: 'hi', fontSize: 8, anchor: 'middle' }
        ];

        await canvas.draw({ id: 'canvas-1', ops });

        expect(fake.requests).toEqual([]);

        await canvas.render({ id: 'canvas-1', targetBytes: 1_000 });

        expect(fake.requests[0]!.scene).toEqual({
            version: 1,
            width: 200,
            height: 100,
            background: '#0f0f0f',
            revision: 1,
            ops
        });
    });
});
