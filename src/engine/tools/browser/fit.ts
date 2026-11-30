// Screenshot SIZE POLICY — the whole of spec §7, as a pure function.
//
// WHY A SEPARATE MODULE
// ---------------------
// The image is an ATTACHMENT, not text, so the 32 KiB/96 KiB tool-result budgets do
// not apply to it. The only hard ceiling is the media profile
// (`shared/attachments.ts`: 20 MiB per attachment, 4 attachments). The tool's job is
// therefore to FIT the encoded image to a target, never to truncate it — and a fit
// that spends dimensions and compression in the wrong order turns a text page into a
// JPEG it never needed to be (spec §7: "For text/UI pages, prefer the 1× PNG step
// before JPEG").
//
// Everything here is pure: the module takes a `capture` callback and returns the
// images the ladder settled on. That is what makes the §7 ladder testable without a
// browser (synthetic buffers of chosen sizes, spec §9), and it is why this file
// imports NOTHING but the type owner and `HarnessError` — no Playwright, no `node:*`,
// no media-profile value (the caller passes the profile's per-attachment ceiling in).
//
// THE LADDER, in the order the spec fixes it (cheapest and least destructive first):
//   1. PNG at the requested viewport/DPR.
//   2. PNG at `scale: 'css'` (1×) — free resolution for a text page, and the step
//      that keeps prose a PNG instead of a blurred JPEG.
//   3. JPEG q90/q80/q70/q60, each at the requested DPR and then at 1×.
//   4. Tiling (only when `fullPage`): the page is cut into at most 4 vertical bands
//      and each band goes through the SAME sub-ladder independently.
//   5. Otherwise one actionable sentence. Never a silently dropped or silently
//      over-budget image.
//
// WHAT "FIT" MEANS PRECISELY: the ENCODED byte length of each image must be at most
// `targetBytes`. `toolMedia()` then re-validates the same figure against the profile,
// so a fit that lies about bytes fails the call loudly instead of shipping an
// oversized attachment.
//
// Cross-references:
//   - ./index.ts            — the caller: clamps the target, drives the ladder, builds attachments
//   - ./playwright.ts       — the capture callback's Chromium implementation
//   - ../shared/attachments.ts — `MAX_DOWNLOAD_ATTACHMENT_BYTES` (20 MiB), the profile the
//                                caller passes in as `profileMaxBytes`
//   - ../../types           — ScreenshotCaptureSpec / ScreenshotCapturedImage / ScreenshotTile

import { HarnessError } from '../../util';
import type { ScreenshotCaptureSpec, ScreenshotCapturedImage, ScreenshotTile } from '../../types';

// ---------------------------------------------------------------------------
// The ceiling the ladder plans against
// ---------------------------------------------------------------------------

// Chromium's practical capture height, in CSS pixels. Above this a single
// `page.screenshot()` is unreliable (the compositor surface), so a taller page must
// tile. The number is the conventional 16k texture limit, and it is the value the
// spec names (§5/§7).
export const MAX_CAPTURE_HEIGHT_CSS_PIXELS = 16_384;

// Tiles per call. NOT a tool preference: `DOWNLOAD_ATTACHMENT_LIMITS.count` is 4
// (`../shared/attachments.ts`), so a fifth image cannot be attached at all and a
// page that needs one is a refusal with a remedy, not a silent crop.
export const MAX_TILES = 4;

// The JPEG quality ladder (spec §7 step 3), highest first. Four steps because the
// fitter should not wander down a 100-step gradient: each rung is a visible quality
// class, and below q60 the image stops being a faithful render, which is where the
// ladder stops rather than degrading the sensor.
export const JPEG_QUALITY_LADDER: readonly number[] = [90, 80, 70, 60];

// The one sentence every fit failure carries. It names the ceiling, the lever the
// caller still owns (a narrower viewport), and the alternative tool posture (a
// section capture, i.e. `fullPage: false` at a scroll position the caller chooses),
// because a model that gets "too big" with no remedy spends the next turn retrying
// the identical call.
export const FIT_FAILURE_MESSAGE =
    'screenshot could not fit the page into one image under the attachment limit; capture a section with "fullPage" false or a narrower "viewport".';

// The tile-cap sentence (spec §4/§7 step 5): a page taller than 4 × 16,384 CSS px
// needs a fifth image, which the media profile refuses outright.
export const TILE_CAP_MESSAGE = `screenshot attaches at most ${MAX_TILES} images, and this page needs more; capture a section with "fullPage" false or a narrower "viewport".`;

// ---------------------------------------------------------------------------
// The failure labels (canvas-tool brief §7.4)
// ---------------------------------------------------------------------------

// The two sentences the ladder can throw, as DATA. They exist for one reason: this
// fitter is a SHARED policy (the browser capture, a live-instance capture, and now a
// canvas render all run it), and each caller's reader is being told what to DO next. A
// canvas owner told to "capture a section with fullPage false or a narrower viewport" is
// sent to levers that tool does not have, so `userView` passes its own pair — and every
// existing caller keeps these defaults byte-for-byte (`fit.test.ts` pins both strings,
// and pins that an omitted `labels` produces exactly them).
export type ScreenshotFitLabels = {
    // No rung fit at any scale or quality.
    fitFailure: string;
    // The page needs more than `MAX_TILES` bands, which the media profile cannot carry.
    tileCap: string;
};

export const DEFAULT_FIT_LABELS: ScreenshotFitLabels = {
    fitFailure: FIT_FAILURE_MESSAGE,
    tileCap: TILE_CAP_MESSAGE
};

// THE TARGET-SPECIFIC FIT SENTENCE (R6, 2026-11-30 diagnostics pass).
//
// The profile sentence above is only TRUE when the effective target IS the profile: when a
// per-call `maxBytes` (or a configured one) is lower, that argument — not the operator's
// media profile — is the limit the ladder missed, and "the attachment limit" would send the
// reader to a change it does not own. Names the lever that actually exists, with the number
// the tool was really given. It stays prose in this module (the fitter throws it, the caller
// chooses it), exactly like the two default sentences.
const targetFitFailureMessage = (targetBytes: number): string =>
    `screenshot could not fit the page under "maxBytes" (${targetBytes}); raise it or narrow the viewport.`;

// Pick the pair of sentences by the EFFECTIVE target, never by "did the caller pass an
// argument". `clampTarget` above maps an absent/0 request to the profile and clamps any
// explicit value at or above it DOWN to the profile, so `0 < target < profile` is precisely
// "a lower per-call or configured target". A 0 here is not a real target (the tool path
// clamps first, and `0` means "unset" everywhere), so it keeps the profile wording rather
// than recommending a zero-byte `maxBytes`. The tile cap does not depend on the target and is
// the same sentence in both cases — `TILE_CAP_MESSAGE` is untouched by R6.
//
// Cross-references (the three call sites that must pass this, R6):
//   - ./index.ts `captureWithPlaywright` — the pooled one-shot render
//   - ./index.ts the injected `capture` seam branch — the host-renderer one-shot
//   - ./instances.ts `capture` — the live `browserId` render
// `CANVAS_FIT_LABELS` (tools/canvas/render.ts) supplies its own pair and never reaches this.
export const fitLabelsForTarget = (targetBytes: number, profileMaxBytes: number): ScreenshotFitLabels =>
    targetBytes > 0 && targetBytes < profileMaxBytes
        ? { fitFailure: targetFitFailureMessage(targetBytes), tileCap: TILE_CAP_MESSAGE }
        : DEFAULT_FIT_LABELS;

// ---------------------------------------------------------------------------
// The target (§7's formula, verbatim)
// ---------------------------------------------------------------------------

// target = min(perCall > 0 ? perCall : config > 0 ? config : profile, profile)
//
// The outer `min` is what makes an invented `maxBytes` harmless: a caller asking for
// 500 MiB is asking for the profile, not for a media-profile change. A non-finite or
// negative figure is treated as "unset" rather than as 0 — 0 means "no tool target",
// which is the same ANSWER as the profile, so no caller can accidentally ask for a
// zero-byte image.
export const clampTarget = (
    perCallMaxBytes: number | undefined,
    configurationMaxBytes: number | undefined,
    profileMaxBytes: number
): number => {
    const requested =
        perCallMaxBytes !== undefined && Number.isFinite(perCallMaxBytes) && perCallMaxBytes > 0
            ? perCallMaxBytes
            : configurationMaxBytes !== undefined &&
                Number.isFinite(configurationMaxBytes) &&
                configurationMaxBytes > 0
                ? configurationMaxBytes
                : profileMaxBytes;

    return Math.min(Math.max(0, requested), Math.max(0, profileMaxBytes));
};

// ---------------------------------------------------------------------------
// The tile planner (§5 "tile vertically at 16,384 CSS px (max 4 tiles)")
// ---------------------------------------------------------------------------

// How many vertical bands a page of `pageHeightCss` CSS pixels needs when each band
// may be at most `MAX_CAPTURE_HEIGHT_CSS_PIXELS` tall. Uncapped on purpose: the
// CALLER decides whether "5" is a refusal (it is, per `TILE_CAP_MESSAGE`), and a
// planner that silently clamped to 4 would be dropping page content without saying so.
export const tileCountFor = (pageHeightCss: number): number => {
    if (!Number.isFinite(pageHeightCss) || pageHeightCss <= 0) return 1;

    return Math.max(1, Math.ceil(pageHeightCss / MAX_CAPTURE_HEIGHT_CSS_PIXELS));
};

// `count` bands of a `width` x `height` page, stacked from y=0, full width, none
// taller than the page.
//
// THE RULE CHOSEN, and why: the bands are EQUAL segments (`ceil(height / count)`,
// last band shortened to the remainder), not a fixed 16,384 stride. The 16,384 case
// falls out of the same arithmetic — asking for `tileCountFor(height)` bands of a
// 60,000 px page yields 4 bands of 15,000, which is under the ceiling and is the
// smallest possible count, exactly what "tile vertically at 16,384 (max 4 tiles)"
// asks for. Equal segments matter for the OTHER caller: when a full capture cannot
// fit the target and the page is SHORTER than the ceiling, the fitter escalates
// 2 → 3 → 4 bands, and equal bands mean escalating one step halves the pixels of
// every image rather than leaving 3 bands at full size and shrinking only the last.
// `count` is clamped to [1, MAX_TILES] because the attachment profile cannot carry a
// fifth image; a caller that needs "more than 4" must read `tileCountFor` itself.
export const planTiles = (width: number, height: number, count: number): ScreenshotTile[] => {
    const bands = Math.min(MAX_TILES, Math.max(1, Math.floor(count)));
    const pageWidth = Math.max(1, Math.floor(width));
    const pageHeight = Math.max(1, Math.floor(height));

    if (bands === 1) return [{ x: 0, y: 0, width: pageWidth, height: pageHeight }];

    const bandHeight = Math.ceil(pageHeight / bands);
    const tiles: ScreenshotTile[] = [];

    for (let index = 0; index < bands; index += 1) {
        const y = index * bandHeight;
        if (y >= pageHeight) break;

        tiles.push({
            x: 0,
            y,
            width: pageWidth,
            height: Math.min(bandHeight, pageHeight - y)
        });
    }

    return tiles;
};

// ---------------------------------------------------------------------------
// The ladder
// ---------------------------------------------------------------------------

// The capture callback the fitter drives. The Chromium engine binds it to one open
// page (so re-encoding does not re-navigate), and the injected `capture` seam binds
// it to the host's own renderer; either way the fitter only ever sees this shape.
export type ScreenshotCaptureCallback = (spec: ScreenshotCaptureSpec) => Promise<ScreenshotCapturedImage>;

// What the ladder settled on: 1..4 images in document order, plus the tile count
// actually used (1 for a single capture) so the caller can name the files
// `screenshot.png` / `screenshot-2.png` consistently.
export type FittedScreenshot = {
    images: ScreenshotCapturedImage[];
    tiles: number;
};

export type ScreenshotFitInput = {
    // The §7 target, ALREADY clamped by the caller (`clampTarget`). The fitter does
    // not know the profile, and must not re-derive it.
    targetBytes: number;
    // The rectangle to fit: the VIEWPORT box for `fullPage: false`, the measured PAGE
    // box for `fullPage: true`. The engine reads the width from the context, so only
    // the height decides whether one capture is even possible.
    width: number;
    height: number;
    fullPage: boolean;
    capture: ScreenshotCaptureCallback;
    // The two failure sentences, for a caller that is not the `screenshot` tool
    // (`CANVAS_FIT_LABELS` in tools/canvas/render.ts is the canvas pair). Omitted means
    // `DEFAULT_FIT_LABELS`, which is the byte-identical behaviour every existing caller
    // has today.
    labels?: ScreenshotFitLabels;
};

// One rung's capture spec. `fullPage` is deliberately NOT here: it is a property of
// the REQUEST (the engine captures the whole page when the caller asked for it and
// the page fits one image), never something a rung may ask for. The DPR is not here
// either, for the same reason — the engine renders at the CONTEXT's DPR, and the
// rung only picks whether the encoded output uses it (`'device'`) or is forced to 1×
// (`'css'`), which is the §7 lever that costs a text page nothing.
const rung = (
    type: 'png' | 'jpeg',
    scale: 'device' | 'css',
    quality?: number
): ScreenshotCaptureSpec => {
    const spec: ScreenshotCaptureSpec = { type, scale };

    // `quality` is meaningless (and rejected by Chromium) for a PNG, so it is only
    // ever present on a JPEG rung.
    if (type === 'jpeg') spec.quality = quality;

    return spec;
};

// One image, tried through the full sub-ladder. Returns undefined when NOTHING fits,
// which lets the tile escalation move to the next band count instead of failing on
// the first count that happens to be tried.
const fitOne = async (
    capture: ScreenshotCaptureCallback,
    targetBytes: number,
    clip?: ScreenshotCaptureSpec['clip']
): Promise<ScreenshotCapturedImage | undefined> => {
    // A capture returning zero bytes is not "small", it is broken: an attachment must
    // decode to at least one byte (`shared/attachments.ts`), so treating it as a fit
    // would move the failure to the attachment validator with a worse message.
    const accepts = (image: ScreenshotCapturedImage): boolean =>
        image.data.byteLength > 0 && image.data.byteLength <= targetBytes;

    // Every rung goes through ONE call site, so a tile capture differs from a full
    // capture only by carrying the band's rectangle.
    const attempt = async (spec: ScreenshotCaptureSpec): Promise<ScreenshotCapturedImage | undefined> => {
        const image = await capture(clip === undefined ? spec : { ...spec, clip });

        return accepts(image) ? image : undefined;
    };

    // 1-2: PNG at device scale, then at 1× (`scale: 'css'`), which is the
    // text-page-preserving step the spec puts BEFORE any JPEG.
    const pngDevice = await attempt(rung('png', 'device'));
    if (pngDevice !== undefined) return pngDevice;

    const pngCss = await attempt(rung('png', 'css'));
    if (pngCss !== undefined) return pngCss;

    // 3: the JPEG ladder, device scale first at each quality (a photo page keeps its
    // pixels and pays quality), 1× second.
    for (const quality of JPEG_QUALITY_LADDER) {
        const device = await attempt(rung('jpeg', 'device', quality));
        if (device !== undefined) return device;

        const css = await attempt(rung('jpeg', 'css', quality));
        if (css !== undefined) return css;
    }

    // Nothing fit. The caller decides between "try more bands" and the failure
    // sentence; this function never hands back an image it knows is over target.
    return undefined;
};

// Drive the §7 ladder.
//
// Non-`fullPage` captures NEVER tile: a viewport capture is one screen the caller
// framed, and cutting it in half produces two half-screens the model cannot read. The
// ladder therefore ends at q60 1× and fails (spec §7 step 4 is scoped to `fullPage`).
export const fitScreenshot = async (input: ScreenshotFitInput): Promise<FittedScreenshot> => {
    const { targetBytes, width, height, fullPage, capture } = input;

    // The caller's sentences, defaulting to the screenshot family's. Read once, here, so
    // no throw site below can accidentally mix one caller's fit failure with another's
    // tile cap.
    const labels = input.labels ?? DEFAULT_FIT_LABELS;

    // The single-capture ceiling. A page taller than it cannot be captured whole, so
    // the ladder skips straight to the fixed 16,384 split — the cheap rungs are not
    // even attempted, because each one would open a capture that cannot succeed.
    const tallForOneCapture = height > MAX_CAPTURE_HEIGHT_CSS_PIXELS;

    if (!tallForOneCapture) {
        const single = await fitOne(capture, targetBytes);

        if (single !== undefined) return { images: [single], tiles: 1 };
    }

    if (!fullPage) throw new HarnessError(labels.fitFailure);

    // Tiling. Two entries, one rule: a page over the capture ceiling starts at the
    // smallest count that clears it (`tileCountFor`); a page under it escalates
    // 2 → 3 → 4, because the single image already failed and more bands is the only
    // lever left that keeps every pixel.
    const counts = tallForOneCapture ? [tileCountFor(height)] : [2, 3, MAX_TILES];

    // 5+ bands at the capture ceiling: the media profile has no fifth attachment to
    // put them in (spec §4), so this is a refusal with a remedy, not a fit.
    if (counts[0] > MAX_TILES) throw new HarnessError(labels.tileCap);

    for (const count of counts) {
        const tiles = planTiles(width, height, count);
        const images: ScreenshotCapturedImage[] = [];
        let complete = true;

        for (const tile of tiles) {
            const image = await fitOne(capture, targetBytes, tile);

            if (image === undefined) {
                complete = false;
                break;
            }

            images.push(image);
        }

        if (complete) return { images, tiles: tiles.length };
    }

    throw new HarnessError(labels.fitFailure);
};
