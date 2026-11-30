// THE CANVAS RENDERER SEAM — the default SVG rasterizer and the fit labels
// (2026-11-30 canvas-tool brief §7.3/§7.4, task T4).
//
// WHAT THIS FILE OWNS
// -------------------
// Two things, and deliberately nothing else:
//
//   1. `createPlaywrightCanvasRenderer` — the DEFAULT `CanvasRenderer`. It projects the
//      scene to SVG (./svg.ts) and hands that string to the EXISTING browser engine as
//      an `html` capture source, so the canvas is "just another capture source that
//      produces `ScreenshotCapturedImage` rungs" and the package keeps ONE image
//      pipeline (§7.4's point).
//   2. `CANVAS_FIT_LABELS` — the two sentences `fitScreenshot` throws when a CANVAS
//      cannot be fitted. The fitter's defaults say "screenshot"; a canvas reader told to
//      try a narrower `"viewport"` is being sent to a lever the canvas does not have.
//
// WHY THE ENGINE IMPORT IS DYNAMIC
// --------------------------------
// `canvas` and `userDraw` must work on a host with no `playwright` package at all
// (brief D8/§7.5), and this module is statically reachable from the registry that
// implements them. So the specifier is held in a variable and loaded with `await
// import()` INSIDE the returned renderer, exactly the posture `../browser/playwright.ts`
// uses for the `playwright` package itself: the literal form would be resolved by a
// bundler and by `scripts/check-package-types.ts` as a static edge into the Chromium
// graph, and the variable form is a runtime question we answer with the engine's own
// install sentence. `canvas start` and `userDraw` therefore never load Chromium; only
// `userView` can, and the failure it produces names the command to run.
//
// WHY NO `import type` FROM `../browser/playwright` EITHER
// -------------------------------------------------------
// The structural slice below (`CanvasEngine` / `CanvasEngineSession`) is declared here
// for the same reason `playwright.ts` declares its own `PlaywrightPageLike` view: a
// type-only import is erased at runtime, but it is still a graph edge a source walker
// follows, and this module's whole promise is that nothing statically reaches the
// Chromium half from the canvas half. The slice is the two members the renderer uses,
// and `createPlaywrightEngine`'s real return value satisfies it structurally.
//
// Cross-references:
//   - ../browser/playwright.ts — `createPlaywrightEngine` (the engine this opens), and
//                                `PLAYWRIGHT_INSTALL_MESSAGE`, the sentence a host
//                                without Chromium gets, preserved untouched
//   - ../browser/fit.ts        — `fitScreenshot` + `ScreenshotFitLabels` (the labels
//                                hook this supplies `CANVAS_FIT_LABELS` for)
//   - ./svg.ts                 — `sceneToSvg`, the document handed to the engine
//   - ./instances.ts           — the caller: it opens the session inside the entry's
//                                queue, drives the ladder, and closes in a `finally`
//   - ../../types              — `CanvasRenderer` / `CanvasRenderRequest` /
//                                `CanvasRenderSession` (the seam's public shapes, owned
//                                by the type owner and re-exported here for local use)

import type {
    BrowserToolConfiguration,
    CanvasRegion,
    CanvasRenderRequest,
    CanvasRenderSession,
    CanvasRenderer,
    ScreenshotCaptureSpec,
    ScreenshotCapturedImage,
    ScreenshotResolvedRequest
} from '../../types';
import type { ScreenshotFitLabels } from '../browser/fit';
import { sceneToSvg } from './svg';

// The seam's public shapes are owned by `../../types` (brief §9.2) so a host configures
// `canvas.render` without importing an internal path; they are re-exported here because
// a renderer is written next to them.
export type { CanvasRenderRequest, CanvasRenderSession, CanvasRenderer };

// The render-session default (§5.3). The same figure the browser family uses for an
// instance op (`DEFAULT_INSTANCE_TIMEOUT_MS`), because the work is the same shape: open
// a page, settle it, encode it.
export const DEFAULT_CANVAS_RENDER_TIMEOUT_MS = 30_000;

// The engine specifier, in a VARIABLE on purpose (see the header): a bundler and the
// package's browser-graph walk must not see a static edge to the Chromium half.
const CANVAS_ENGINE_MODULE = '../browser/playwright';

// ---------------------------------------------------------------------------
// The two sentences a canvas fit failure carries (§7.4)
// ---------------------------------------------------------------------------

// `fitScreenshot`'s defaults are the screenshot family's (§7 of the browser spec). A
// canvas that cannot be fitted has DIFFERENT levers: the caller owns the region it asked
// for and the encoding target, and there is no `"viewport"` or scrolling to negotiate.
// The shape is `ScreenshotFitLabels`, so the ladder and its tests stay the fitter's and
// the wording stays ours.
export const CANVAS_FIT_LABELS: ScreenshotFitLabels = {
    fitFailure:
        'userView could not fit the canvas into one image under the attachment limit; draw a smaller "region" or lower "maxBytes".',
    // A canvas is capped at 4096 px, far under the 16,384 px capture ceiling, and
    // `render` always runs with `fullPage: false`, so the ladder NEVER tiles — this
    // sentence is the honest answer if that ever stops being true, not a live path.
    tileCap:
        'userView attaches at most 4 images, and this canvas needs more; draw a smaller "region" or lower "maxBytes".'
};

// ---------------------------------------------------------------------------
// The structural view of the engine (see the header)
// ---------------------------------------------------------------------------

type CanvasEngineSession = {
    measure(): Promise<{ width: number; height: number }>;
    capture(spec: ScreenshotCaptureSpec): Promise<ScreenshotCapturedImage>;
    close(): Promise<void>;
};

type CanvasEngine = {
    open: (request: ScreenshotResolvedRequest, signal?: AbortSignal) => Promise<CanvasEngineSession>;
};

export type PlaywrightCanvasRendererOptions = {
    // THE OFFLINE DOOR. The real engine is `createPlaywrightEngine` from
    // ../browser/playwright, loaded lazily on the first render; supply this and nothing
    // is loaded at all, which is how a test pins the request the renderer builds and the
    // session it returns without a browser.
    engine?: CanvasEngine;
};

// ---------------------------------------------------------------------------
// The request the engine runs (§7.3, field by field)
// ---------------------------------------------------------------------------

// One `CanvasRenderRequest` becomes one `ScreenshotResolvedRequest`. Every field is a
// §7.3 decision restated where the engine can read it:
//
//   - `mode: 'html'` with the projected SVG: no file, no url, so the route gate has
//     nothing to reach and the capture needs no SSRF posture;
//   - `viewport` = the REGION when there is one, else the canvas, at DPR 1: the image the
//     model gets is the crop at its own size, not a scaled-down whole canvas;
//   - `fullPage: false`: the SVG document IS the picture, there is no scrolling page, and
//     under the 16,384 px ceiling this also means the fitter never tiles;
//   - `waitUntil: 'load'` with `delayMs: 0`: an inline SVG has no subresources to wait
//     for, and fonts are generic families the page already has;
//   - `colorScheme: 'light'`: the scene's own background is the paint, so the browser's
//     prefers-color-scheme must not tint it;
//   - `maxBytes: 0`: the ceiling is the LADDER's question (`targetBytes` in
//     `fitScreenshot`), never the engine's, so the renderer must not pre-encode toward a
//     figure the fitter is about to renegotiate;
//   - no `baseUrl`: the document is self-contained (§7.2/D9 — no `<image>`, no external
//     `href`, no CSS `url()`), so there is nothing for a base to resolve and no request
//     for the route gate to refuse.
const resolvedRequestFor = (request: CanvasRenderRequest, svg: string): ScreenshotResolvedRequest => {
    const region: CanvasRegion | undefined = request.region;

    return {
        source: { mode: 'html', html: svg },
        viewport: {
            width: region === undefined ? request.scene.width : region.width,
            height: region === undefined ? request.scene.height : region.height,
            deviceScaleFactor: 1
        },
        fullPage: false,
        waitUntil: 'load',
        delayMs: 0,
        timeoutMs: request.timeoutMs,
        colorScheme: 'light',
        maxBytes: 0
    };
};

// ---------------------------------------------------------------------------
// The default renderer
// ---------------------------------------------------------------------------

// `CanvasToolConfiguration.render`'s default, and the only path in the canvas family
// that can load Chromium.
//
// The engine is built ONCE per renderer (it owns the pooled-browser question and the DNS
// posture) and the module is loaded on the first render, so a host that injects
// `engine` — or that never calls `userView` — never pays for it.
//
// The session this returns honours the §7.3 contract exactly:
//   - `capture` answers one ladder rung and maps nothing (the engine's own sentences are
//     the honest ones, including the install message when the module or the browser is
//     missing — §7.3 says to PRESERVE that text, not to re-word it);
//   - `close` is idempotent, best-effort, and cannot throw, because the registry calls it
//     in a `finally` where a second error would bury the first.
export const createPlaywrightCanvasRenderer = (
    configuration: BrowserToolConfiguration = {},
    options: PlaywrightCanvasRendererOptions = {}
): CanvasRenderer => {
    // Built on first use, and only when the engine is not already supplied. `open` on the
    // engine does not launch anything either — the pool decides that on the first
    // capture — so this stays free on a host that renders nothing.
    let engine: CanvasEngine | undefined = options.engine;

    const engineFor = async (): Promise<CanvasEngine> => {
        if (engine !== undefined) return engine;

        // The dynamic load. A missing `playwright` package rejects inside
        // `loadPlaywrightModule` with the install sentence, which is what §7.3 asks the
        // renderer to preserve; nothing here wraps it in a second one.
        const module = (await import(CANVAS_ENGINE_MODULE)) as {
            createPlaywrightEngine: (configuration: BrowserToolConfiguration) => CanvasEngine;
        };

        engine = module.createPlaywrightEngine(configuration);

        return engine;
    };

    return async (request: CanvasRenderRequest): Promise<CanvasRenderSession> => {
        // The projection happens BEFORE the engine is opened: building the document cannot
        // fail a browser, and a scene that cannot be projected (a hand-written scene with
        // a `NaN` in it) must fail without leaving a page open behind it.
        const svg = sceneToSvg(
            request.scene,
            request.region === undefined ? {} : { region: request.region }
        );

        const opened = await (await engineFor()).open(resolvedRequestFor(request, svg), request.signal);

        let closed = false;

        return {
            capture: (spec: ScreenshotCaptureSpec): Promise<ScreenshotCapturedImage> => opened.capture(spec),
            close: async (): Promise<void> => {
                // Idempotent: the registry's `finally` and a caller's own cleanup may both
                // reach it, and a closed page has nothing left to report.
                if (closed) return;

                closed = true;

                try {
                    await opened.close();
                } catch {
                    // Swallowed on purpose. The image is in hand or the failure is already
                    // decided, and a teardown error must not replace either.
                }
            }
        };
    };
};
