// THE CANVAS RENDER SEAM (spec §7.3, §7.4) — the default rasterizer, offline.
//
// Why this file exists at all: `render.ts` is the ONE place in the canvas family that can
// reach Chromium, and its whole contract is about what it does BEFORE and APART FROM the
// browser: the document it projects, the `ScreenshotResolvedRequest` it hands the existing
// engine, the session it hands back, and the two sentences a canvas fit failure carries.
// Every one of those is pinnable with a fake engine, so the offline suite never launches a
// browser (spec §9) — and the real-render proof lives in the sibling smoke suite's shape,
// not here.
//
// What each block pins, in the spec's own words:
//   §7.4 labels             → `CANVAS_FIT_LABELS` replaces the screenshot wording with the
//                             canvas wording, and says so in both sentences
//   §7.3 the request        → `mode: 'html'`, the region (or the canvas) as the viewport at
//                             DPR 1, `fullPage: false`, `waitUntil: 'load'`, `delayMs: 0`,
//                             `colorScheme: 'light'`, `maxBytes: 0`, no `baseUrl`
//   §7.3 the session        → `capture` maps ONE rung and nothing else; `close` is
//                             idempotent, best-effort, and cannot throw
//   §7.3/§7.5 laziness      → the scene is projected BEFORE the engine is opened, the engine
//                             is built on first render, and the engine specifier is a
//                             DYNAMIC load — so `canvas`/`userDraw` work with no
//                             `playwright` package at all (brief D8)
//
// Deterministic throughout: whole request objects, whole sentences, exact call lists.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
    CANVAS_FIT_LABELS,
    DEFAULT_CANVAS_RENDER_TIMEOUT_MS,
    createPlaywrightCanvasRenderer
} from './render';
// The browser fitter's own defaults, quoted rather than re-typed: the point of the labels
// hook is that these two sentences stay the browser family's and the canvas supplies its
// own, so the pin needs both.
import { FIT_FAILURE_MESSAGE, TILE_CAP_MESSAGE } from '../browser/fit';
import type {
    CanvasRenderRequest,
    CanvasRenderSession,
    ScreenshotCaptureSpec,
    ScreenshotCapturedImage,
    ScreenshotResolvedRequest
} from '../../types';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const image = (): ScreenshotCapturedImage => ({ data: PNG, mime: 'image/png' });

// The scene every pin below uses: one painted rect on a white canvas. It is small enough
// that the projected document can be pinned literally, and it is a REAL scene (the shape
// ./instances.ts stores), not a mock.
const SCENE = {
    version: 1 as const,
    width: 320,
    height: 200,
    background: '#ffffff',
    revision: 1,
    ops: [{ type: 'rect' as const, x: 10, y: 20, width: 100, height: 50, fill: '#111111' }]
};

// The document that scene projects (§7.2), pinned byte-for-byte in ./svg.test.ts and here
// where it becomes the ENGINE's input — which is the byte that actually matters for a
// capture.
const SVG_FULL =
    '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200" viewBox="0 0 320 200">\n' +
    '  <rect x="0" y="0" width="320" height="200" fill="#ffffff"/>\n' +
    '  <rect x="10" y="20" width="100" height="50" fill="#111111" opacity="1"/>\n' +
    '</svg>';

const SVG_REGION =
    '<svg xmlns="http://www.w3.org/2000/svg" width="128" height="64" viewBox="32 16 128 64">\n' +
    '  <rect x="32" y="16" width="128" height="64" fill="#ffffff"/>\n' +
    '  <rect x="10" y="20" width="100" height="50" fill="#111111" opacity="1"/>\n' +
    '</svg>';

// A recording fake for the engine's structural slice (`open -> session -> capture/close`).
// It records the arguments in call order so every pin below is about what the RENDERER
// asked for, not about what a browser would have done. The session shape is the engine's
// (`measure` included), because the renderer's `CanvasEngine` view is structural: an
// exchange object that only carried the two members the renderer reads would prove less.
type EngineSession = {
    measure: () => Promise<{ width: number; height: number }>;
    capture: (spec: ScreenshotCaptureSpec) => Promise<ScreenshotCapturedImage>;
    close: () => Promise<void>;
};

type Engine = { open: (request: ScreenshotResolvedRequest, signal?: AbortSignal) => Promise<EngineSession> };

const fakeEngine = (
    onCapture: (spec: ScreenshotCaptureSpec) => ScreenshotCapturedImage = image
): {
    engine: Engine;
    opens: Array<{ request: ScreenshotResolvedRequest; signal?: AbortSignal }>;
    specs: ScreenshotCaptureSpec[];
    closes: number[];
} => {
    const opens: Array<{ request: ScreenshotResolvedRequest; signal?: AbortSignal }> = [];
    const specs: ScreenshotCaptureSpec[] = [];
    const closes: number[] = [];

    return {
        opens,
        specs,
        closes,
        engine: {
            open: (request, signal) => {
                const ordinal = opens.length;

                opens.push(signal === undefined ? { request } : { request, signal });

                return Promise.resolve({
                    measure: () => Promise.resolve({ width: request.viewport.width, height: request.viewport.height }),
                    capture: (spec: ScreenshotCaptureSpec) => {
                        specs.push(spec);

                        return Promise.resolve(onCapture(spec));
                    },
                    close: () => {
                        closes.push(ordinal);

                        return Promise.resolve();
                    }
                });
            }
        }
    };
};

const request = (over: Partial<CanvasRenderRequest> = {}): CanvasRenderRequest => ({
    scene: SCENE,
    timeoutMs: DEFAULT_CANVAS_RENDER_TIMEOUT_MS,
    ...over
});

describe('CANVAS_FIT_LABELS — the §7.4 wording', () => {
    it('names `userView` and the canvas levers, in both sentences, whole', () => {
        // The fitter's own defaults say "screenshot", "fullPage" and "viewport". A canvas
        // reader told to try a narrower `"viewport"` is being sent to a lever it does not
        // have: what a caller CAN change is the `"region"` it asked for and `"maxBytes"`.
        expect(CANVAS_FIT_LABELS).toEqual({
            fitFailure:
                'userView could not fit the canvas into one image under the attachment limit; draw a smaller "region" or lower "maxBytes".',
            tileCap:
                'userView attaches at most 4 images, and this canvas needs more; draw a smaller "region" or lower "maxBytes".'
        });
    });

    it('replaces the browser sentences without changing them', () => {
        // Both directions of the contract in one pin: the labels are NOT the browser's
        // sentences, and the browser's constants are untouched — the hook adds a wording,
        // it does not edit the shared one.
        expect(CANVAS_FIT_LABELS.fitFailure).not.toBe(FIT_FAILURE_MESSAGE);
        expect(CANVAS_FIT_LABELS.tileCap).not.toBe(TILE_CAP_MESSAGE);

        // And the shape stays compatible with the fitter's, or `fitScreenshot({ labels })`
        // would not accept it.
        expect(Object.keys(CANVAS_FIT_LABELS)).toEqual(['fitFailure', 'tileCap']);
    });
});

describe('createPlaywrightCanvasRenderer — the request §7.3 asks for', () => {
    it('sends the projected document as `mode: html` at the canvas size, and nothing else', async () => {
        const fake = fakeEngine();

        await createPlaywrightCanvasRenderer({}, { engine: fake.engine })(request());

        // The WHOLE resolved request. `maxBytes: 0` on purpose: the byte target is the
        // LADDER's question, and a renderer that pre-encoded toward a figure the fitter is
        // about to renegotiate would throw the first rung away. No `baseUrl`, because the
        // document is self-contained (§7.2/D9) — so there is no request for the route gate
        // to refuse and no SSRF posture to negotiate.
        expect(fake.opens).toEqual([
            {
                request: {
                    source: { mode: 'html', html: SVG_FULL },
                    viewport: { width: 320, height: 200, deviceScaleFactor: 1 },
                    fullPage: false,
                    waitUntil: 'load',
                    delayMs: 0,
                    timeoutMs: 30_000,
                    colorScheme: 'light',
                    maxBytes: 0
                }
            }
        ]);
    });

    it('crops by making the region the viewport, so a region renders at its own size', async () => {
        const fake = fakeEngine();

        await createPlaywrightCanvasRenderer({}, { engine: fake.engine })(
            request({ region: { x: 32, y: 16, width: 128, height: 64 } })
        );

        // Two things change together, and both are required: the viewport becomes the
        // region, AND the document's own header carries the region as its viewBox. A
        // viewport-only crop would scale the whole canvas down into the crop instead of
        // showing a crop of it.
        expect(fake.opens[0]!.request.viewport).toEqual({ width: 128, height: 64, deviceScaleFactor: 1 });
        expect(fake.opens[0]!.request.source).toEqual({ mode: 'html', html: SVG_REGION });
    });

    it('passes the caller timeout and the caller signal to the engine', async () => {
        const fake = fakeEngine();
        const controller = new AbortController();

        await createPlaywrightCanvasRenderer({}, { engine: fake.engine })(
            request({ timeoutMs: 1_234, signal: controller.signal })
        );

        expect(fake.opens).toHaveLength(1);
        expect(fake.opens[0]!.request.timeoutMs).toBe(1_234);
        expect(fake.opens[0]!.signal).toBe(controller.signal);

        // A request with no signal reaches the engine with NO second entry recorded, which
        // is how a test tells "no signal" apart from "signal: undefined".
        const bare = fakeEngine();

        await createPlaywrightCanvasRenderer({}, { engine: bare.engine })(request());

        expect(bare.opens).toEqual([{ request: expect.objectContaining({ timeoutMs: 30_000 }) }]);
    });

    it('hands over the caller launch posture, and defaults to none', () => {
        // No assertion about a browser: the configuration is only carried to
        // `createPlaywrightEngine`, so what a test can pin is that constructing a renderer
        // with one is not an error and opens nothing.
        const fake = fakeEngine();
        const renderer = createPlaywrightCanvasRenderer({ endpoint: 'http://127.0.0.1:9' }, { engine: fake.engine });

        expect(fake.opens).toEqual([]);
        expect(typeof renderer).toBe('function');
    });
});

describe('createPlaywrightCanvasRenderer — the session §7.3 promises', () => {
    const openSession = async (
        onCapture?: (spec: ScreenshotCaptureSpec) => ScreenshotCapturedImage,
        over?: Partial<CanvasRenderRequest>
    ): Promise<{ fake: ReturnType<typeof fakeEngine>; session: CanvasRenderSession }> => {
        const fake = fakeEngine(onCapture);
        const session = await createPlaywrightCanvasRenderer({}, { engine: fake.engine })(request(over));

        return { fake, session };
    };

    it('answers each rung with the engine answer, unmapped and in order', async () => {
        // The renderer is a projector, not a second image pipeline: it must not rename,
        // re-encode or reorder what the engine returns, because `fitScreenshot` judges the
        // BYTES the engine produced.
        const rungs: ScreenshotCaptureSpec[] = [
            { type: 'png', scale: 'device' },
            { type: 'jpeg', scale: 'device', quality: 80 },
            { type: 'jpeg', scale: 'css', quality: 60 }
        ];

        const sizes: Record<string, number> = { 'png:device:': 500, 'jpeg:device:80': 300, 'jpeg:css:60': 120 };

        const { fake, session } = await openSession((spec) => ({
            data: new Uint8Array(sizes[`${spec.type}:${spec.scale}:${String(spec.quality ?? '')}`] ?? 1),
            mime: spec.type === 'png' ? 'image/png' : 'image/jpeg'
        }));

        const answers = await Promise.all(rungs.map((spec) => session.capture(spec)));

        expect(fake.specs).toEqual(rungs);
        expect(answers.map((answer) => answer.data.byteLength)).toEqual([500, 300, 120]);
        expect(answers.map((answer) => answer.mime)).toEqual(['image/png', 'image/jpeg', 'image/jpeg']);
    });

    it('closes once, and a second close is free', async () => {
        const { fake, session } = await openSession();

        await session.close();
        await session.close();
        await session.close();

        // The registry closes in a `finally` and a caller may close too; an engine that was
        // closed twice would report a teardown error the first one already decided.
        expect(fake.closes).toEqual([0]);
    });

    it('never throws from close, even when the engine refuses to close', async () => {
        const renderer = createPlaywrightCanvasRenderer(
            {},
            {
                engine: {
                    open: () =>
                        Promise.resolve({
                            measure: () => Promise.resolve({ width: 1, height: 1 }),
                            capture: () => Promise.resolve(image()),
                            close: () => Promise.reject(new Error('browser already closed'))
                        })
                }
            }
        );

        const session = await renderer(request());

        expect(await session.close()).toBeUndefined();
        // Still idempotent after a failed close: the page is gone either way.
        expect(await session.close()).toBeUndefined();
    });

    it('opens exactly one session per render, and closes the one it opened', async () => {
        const first = fakeEngine();
        const second = fakeEngine();
        const renderer = createPlaywrightCanvasRenderer({}, { engine: first.engine });

        const a = await renderer(request());

        await a.close();

        // A second renderer over a second engine: the sessions are independent objects, and
        // each close reaches only its own engine. (The registry serializes per canvas, so two
        // live sessions only meet across different canvases.)
        const other = createPlaywrightCanvasRenderer({}, { engine: second.engine });
        const b = await other(request());

        await b.close();

        expect(first.closes).toEqual([0]);
        expect(second.closes).toEqual([0]);
    });

    it('maps an engine refusal through untouched, because the engine sentence is the actionable one', async () => {
        // §7.3: the install message and the timeout sentence are PRESERVED, not re-worded.
        // Wrapping them in "could not render" would bury the command to run.
        const renderer = createPlaywrightCanvasRenderer(
            {},
            {
                engine: {
                    open: () => Promise.reject(new Error('Chromium launch timed out after 30000ms.')),
                }
            }
        );

        await expect(renderer(request())).rejects.toThrow('Chromium launch timed out after 30000ms.');
    });

    it('projects the document BEFORE opening the engine, so an unprojectable scene leaves no page open', async () => {
        // The second door in ./svg.ts fires here: a hand-written scene with a `NaN` coordinate
        // must fail with the projection sentence, and the engine must never have been asked
        // for a page in the first place.
        const fake = fakeEngine();
        const renderer = createPlaywrightCanvasRenderer({}, { engine: fake.engine });

        await expect(
            renderer(
                request({
                    scene: { ...SCENE, ops: [{ type: 'line', x1: Number.NaN, y1: 0, x2: 1, y2: 1 }] }
                })
            )
        ).rejects.toThrow('canvas scene ops[0].x1 is NaN, which is not a finite number; the scene must be validated before it is projected.');

        expect(fake.opens).toEqual([]);
    });
});

describe('the Chromium edge stays dynamic — §7.3, §7.5, brief D8', () => {
    // `canvas start`, `userDraw` and the projection must work on a host that has no
    // `playwright` package at all. The only thing standing between that promise and a hard
    // dependency is HOW the engine is imported, so the HOW is pinned three ways.

    const source = readFileSync(fileURLToPath(new URL('./render.ts', import.meta.url)), 'utf8');

    // The prose in this file MENTIONS `../browser/playwright` constantly (the header explains
    // why it must not be imported), so a naive "does the source contain the path" check would
    // fail on correct code. The scan drops comment lines and keeps only real statements.
    const statements = source
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => !line.startsWith('//') && !line.startsWith('*') && !line.startsWith('/*'));

    it('has no static import of the browser engine module', () => {
        // A literal `from '../browser/playwright'` would be a bundler-visible AND
        // checker-visible edge into the Chromium graph, and `canvas`/`userDraw` would then
        // need the optional peer at all. `import(...)` is allowed, and is the next pin.
        const edges = statements.filter(
            (line) => /(?:^|\s)(?:import|export|from)\s+['"]\.\.\/browser\/playwright['"]/.test(line)
        );

        expect(edges).toEqual([]);
    });

    it('holds the engine specifier in a variable, which is what makes the load dynamic', () => {
        // The literal form inside `import('...')` would ALSO be treated as a static edge by a
        // bundler and by `scripts/check-package-types.ts`, which is why the path is in a
        // variable. Both halves of that trick are pinned, so the fix cannot be "undone" by
        // someone tidying the code up.
        expect(statements).toContain("const CANVAS_ENGINE_MODULE = '../browser/playwright';");

        const dynamic = statements.filter((line) => line.includes('await import(CANVAS_ENGINE_MODULE)'));

        expect(dynamic).toHaveLength(1);
    });

    it('resolves that specifier from this directory, without launching anything', async () => {
        // The other half of the promise: the dynamic target is REAL, so a `userView` on a
        // host with Chromium reaches the engine instead of failing on a stale path. Merely
        // importing the module builds no browser — `createPlaywrightEngine` is a factory, and
        // the pool decides on the first capture.
        const engine = (await import('../browser/playwright')) as { createPlaywrightEngine?: unknown };

        expect(typeof engine.createPlaywrightEngine).toBe('function');
    });

    it('builds the engine lazily, so injecting one never loads the module', async () => {
        // With `engine` supplied, `engineFor` short-circuits and no `import()` happens. The
        // observable fact is that constructing AND running a renderer touches the engine
        // exactly once, however many renders it serves.
        const fake = fakeEngine();
        const renderer = createPlaywrightCanvasRenderer({}, { engine: fake.engine });

        await renderer(request());
        await renderer(request());

        expect(fake.opens.map((open) => open.request.source)).toEqual([
            { mode: 'html', html: SVG_FULL },
            { mode: 'html', html: SVG_FULL }
        ]);
    });
});
