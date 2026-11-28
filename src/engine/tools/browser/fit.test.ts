// Screenshot SIZE POLICY (spec §7) — the fitter and the tile planner, offline.
//
// Why this file exists at all: `fit.ts` is a PURE module — it takes a `capture`
// callback and returns the images the ladder settled on — so the whole §7 ladder,
// the 16,384 CSS-px capture ceiling, the tile planner, and both failure sentences are
// pinable with synthetic buffers of chosen sizes and NO browser (spec §9). The
// injected-capture seam in `tools/browser/index.ts` is the same mechanism one level
// up; here the seam is the raw callback, so a pin cannot accidentally depend on the
// tool, the attachment rules, or Playwright.
//
// What each block pins, in the spec's own words:
//   §7 target formula            → `clampTarget` (0/negative/undefined = "not set",
//                                  and the outer min makes an invented `maxBytes` harmless)
//   §7 rungs 1-3                 → the exact rung ORDER and the exact spec objects the
//                                  fitter sends, stopped at the first rung that fits
//   §7 rungs 4-5 + §5 tiling     → `tileCountFor`, `planTiles`, the 4-band refusal,
//                                  the 2→3→4 escalation, and "non-`fullPage` never tiles"
//   §4 attachment ceiling        → `TILE_CAP_MESSAGE` names the 4-image limit and the
//                                  remedy; `FIT_FAILURE_MESSAGE` names the narrower
//                                  viewport / section capture
//
// Deterministic throughout: every expected value is the literal the policy produces —
// exact arrays of exact spec objects, exact byte lengths, exact sentences.

import { describe, expect, it } from 'vitest';
import {
    FIT_FAILURE_MESSAGE,
    JPEG_QUALITY_LADDER,
    MAX_CAPTURE_HEIGHT_CSS_PIXELS,
    MAX_TILES,
    TILE_CAP_MESSAGE,
    clampTarget,
    fitScreenshot,
    planTiles,
    tileCountFor
} from './fit';
import type { ScreenshotCaptureCallback } from './fit';
import type { ScreenshotCaptureSpec, ScreenshotCapturedImage } from '../../types';
// The profile the caller passes in as `profileMaxBytes` (the per-attachment ceiling of
// the very profile `toolMedia()` enforces), quoted rather than re-typed so a media
// profile change lands in these pins without a second edit.
import { MAX_DOWNLOAD_ATTACHMENT_BYTES } from '../../shared/attachments';

// A capture answer of exactly `bytes` decoded bytes. The fitter reads ONLY
// `data.byteLength` (`accepts` in ./fit.ts:219), so the payload body is irrelevant —
// but the PNG/JPEG magic prefixes are kept anyway, because an image the ladder returns
// is one `shared/attachments.ts` will later signature-check, and a fixture that ignores
// that is a fixture a reader cannot trust.
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff];

const image = (bytes: number, type: 'png' | 'jpeg' = 'png'): ScreenshotCapturedImage => {
    // A zero-byte answer stays zero bytes: the signature only fits an image that has room
    // for it, and one pin below needs a capture that really is empty.
    const signature = type === 'png' ? PNG_SIGNATURE : JPEG_SIGNATURE;
    const data = new Uint8Array(bytes);

    if (bytes >= signature.length) data.set(signature);

    return { data, mime: type === 'png' ? 'image/png' : 'image/jpeg' };
};

// The whole §7 rung order, spelled out once. `quality` is PRESENT only on a JPEG rung
// (`rung()` in ./fit.ts:194 omits it for PNG because Chromium rejects it there), and
// `clip` is absent on every unclipped rung — `attempt()` spreads the clip in only when
// one exists, so a stray `clip: undefined` key would fail these pins.
const RUNGS: readonly ScreenshotCaptureSpec[] = [
    { type: 'png', scale: 'device' },
    { type: 'png', scale: 'css' },
    { type: 'jpeg', scale: 'device', quality: 90 },
    { type: 'jpeg', scale: 'css', quality: 90 },
    { type: 'jpeg', scale: 'device', quality: 80 },
    { type: 'jpeg', scale: 'css', quality: 80 },
    { type: 'jpeg', scale: 'device', quality: 70 },
    { type: 'jpeg', scale: 'css', quality: 70 },
    { type: 'jpeg', scale: 'device', quality: 60 },
    { type: 'jpeg', scale: 'css', quality: 60 }
];

// The JPEG rung order comes from the exported ladder, never from a copy, so the table
// itself is pinned here and the RUNGS list above is derived from it below. That is the
// honest direction: a change to `JPEG_QUALITY_LADDER` moves both, while a hard-coded
// second copy would let the two drift apart and keep the suite green.
const jpegRungs = (): ScreenshotCaptureSpec[] =>
    JPEG_QUALITY_LADDER.flatMap((quality) => [
        { type: 'jpeg' as const, scale: 'device' as const, quality },
        { type: 'jpeg' as const, scale: 'css' as const, quality }
    ]);

// A recorder that answers each rung from a lookup the test owns, and keeps every spec
// the fitter asked for, in call order. `answer` receives the spec, so one fixture can
// describe a size table per rung, per tile, or per band height.
type Recorder = {
    capture: ScreenshotCaptureCallback;
    specs: ScreenshotCaptureSpec[];
    images: ScreenshotCapturedImage[];
};

const recorder = (answer: (spec: ScreenshotCaptureSpec, call: number) => ScreenshotCapturedImage): Recorder => {
    const box: Recorder = {
        specs: [],
        images: [],
        capture: async (spec) => {
            box.specs.push(spec);

            const next = answer(spec, box.specs.length - 1);
            box.images.push(next);

            return next;
        }
    };

    return box;
};

describe('clampTarget — the §7 target formula', () => {
    const PROFILE = MAX_DOWNLOAD_ATTACHMENT_BYTES;

    it('lets a per-call target win, even against a smaller configuration target', () => {
        // §7's first clause: `perCallMaxBytes > 0 ? perCallMaxBytes`. The per-call figure
        // is the caller's own budget for THIS image, so it outranks the harness-wide one
        // in both directions — a smaller harness default must not inflate it, and a
        // larger one must not loosen it.
        expect(clampTarget(1_000, 500, PROFILE)).toBe(1_000);
        expect(clampTarget(500, 1_000, PROFILE)).toBe(500);
    });

    it('falls back to the configuration target, and to the profile', () => {
        expect(clampTarget(undefined, 500, PROFILE)).toBe(500);
        expect(clampTarget(undefined, undefined, PROFILE)).toBe(PROFILE);
    });

    it('treats 0, a negative, NaN and Infinity as "not set" rather than as a bound', () => {
        // `maxBytes: 0` is §3's documented "no tool target", which is the same ANSWER as
        // the profile — a literal 0 here would ask for a zero-byte image and the fitter
        // could never satisfy it. Non-finite spellings mean the same thing (`Number.is
        // Finite` in ./fit.ts:94), so `Infinity` cannot be a way to opt out of the ceiling.
        expect(clampTarget(0, 500, PROFILE)).toBe(500);
        expect(clampTarget(-1, 500, PROFILE)).toBe(500);
        expect(clampTarget(Number.NaN, 500, PROFILE)).toBe(500);
        expect(clampTarget(Number.POSITIVE_INFINITY, 500, PROFILE)).toBe(500);
        // Same for the configuration clause: a 0 there is "not set", so the profile wins.
        expect(clampTarget(undefined, 0, PROFILE)).toBe(PROFILE);
        expect(clampTarget(0, 0, PROFILE)).toBe(PROFILE);
    });

    it('clamps every request to the profile, so an invented target is harmless', () => {
        // §7's outer `min(…, profile)`: asking for 500 MiB is asking for the profile, not
        // for a media-profile change. Without this, `maxBytes` would be a way for a model
        // to raise `DOWNLOAD_ATTACHMENT_LIMITS`, and `toolMedia()` would then reject the
        // attachment the fitter believed it had fitted.
        expect(clampTarget(500 * 1024 * 1024, undefined, PROFILE)).toBe(PROFILE);
        expect(clampTarget(undefined, 500 * 1024 * 1024, PROFILE)).toBe(PROFILE);
        // A profile of 0 is the degenerate "nothing fits" state; the clamp still applies.
        expect(clampTarget(2_000, undefined, 0)).toBe(0);
    });
});

describe('fitScreenshot — the §7 ladder, unclipped', () => {
    it('takes PNG at the requested DPR when it fits, in exactly one capture', async () => {
        const box = recorder(() => image(900));

        const fitted = await fitScreenshot({
            targetBytes: 1_000,
            width: 1_280,
            height: 720,
            fullPage: false,
            capture: box.capture
        });

        // One rung, exactly one capture, one image. The rung object is asserted whole:
        // `{type:'png', scale:'device'}` with NO `quality` key (Chromium rejects quality
        // on a PNG) and NO `clip` key.
        expect(box.specs).toEqual([{ type: 'png', scale: 'device' }]);
        expect(fitted).toEqual({ images: [image(900)], tiles: 1 });
    });

    it('prefers the 1× PNG over any JPEG, because that step costs a text page nothing', () => {
        // §7's ordering rule, stated as an executable fact: "For text/UI pages, prefer
        // the 1× PNG step before JPEG". A page that only fits at 1× must come back as a
        // PNG, not as a blurred JPEG the ladder could also have reached.
        const box = recorder((spec) => (spec.scale === 'device' ? image(2_000) : image(900)));

        return fitScreenshot({
            targetBytes: 1_000,
            width: 1_280,
            height: 720,
            fullPage: false,
            capture: box.capture
        }).then((fitted) => {
            expect(box.specs).toEqual([
                { type: 'png', scale: 'device' },
                { type: 'png', scale: 'css' }
            ]);
            expect(fitted).toEqual({ images: [image(900, 'png')], tiles: 1 });
        });
    });

    it('walks the JPEG quality ladder device-first at each quality and stops at the first fit', async () => {
        // Sizes chosen so the fit lands on q70 at the requested DPR: q90 and q80 are
        // tried at BOTH scales first (the ladder's own order), which is what the exact
        // call list below pins. Keys are `type:scale:quality` with the quality part empty
        // for a PNG, matching the key the fixture computes.
        const sizes: Record<string, number> = {
            'png:device:': 5_000,
            'png:css:': 4_000,
            'jpeg:device:90': 3_000,
            'jpeg:css:90': 2_500,
            'jpeg:device:80': 2_000,
            'jpeg:css:80': 1_200,
            'jpeg:device:70': 900
        };

        const box = recorder((spec) =>
            image(sizes[`${spec.type}:${spec.scale}:${String(spec.quality ?? '')}`] ?? 1_000, spec.type)
        );

        const fitted = await fitScreenshot({
            targetBytes: 1_000,
            width: 1_280,
            height: 720,
            fullPage: false,
            capture: box.capture
        });

        expect(box.specs).toEqual([
            { type: 'png', scale: 'device' },
            { type: 'png', scale: 'css' },
            { type: 'jpeg', scale: 'device', quality: 90 },
            { type: 'jpeg', scale: 'css', quality: 90 },
            { type: 'jpeg', scale: 'device', quality: 80 },
            { type: 'jpeg', scale: 'css', quality: 80 },
            { type: 'jpeg', scale: 'device', quality: 70 }
        ]);
        expect(fitted.tiles).toBe(1);
        expect(fitted.images).toEqual([image(900, 'jpeg')]);
        expect(fitted.images[0]!.data.byteLength).toBe(900);
    });

    it('tries every rung before it gives up, and reports the failure sentence', async () => {
        const box = recorder((spec) => image(1_001, spec.type));

        await expect(
            fitScreenshot({ targetBytes: 1_000, width: 1_280, height: 720, fullPage: false, capture: box.capture })
        ).rejects.toThrow(FIT_FAILURE_MESSAGE);

        // The whole ladder ran — 2 PNG rungs + 4 qualities × 2 scales = 10 calls, in the
        // exact order, and not one rung skipped.
        expect(box.specs).toEqual(RUNGS);
        expect(box.specs).toHaveLength(10);
    });

    it('refuses a zero-byte capture instead of accepting it as "small"', async () => {
        // `accepts()` requires `byteLength > 0`: an attachment must decode to at least one
        // byte, so a zero-byte answer is a BROKEN capture. Treating it as a fit would move
        // the failure into the attachment validator, where the sentence names a field
        // instead of the renderer.
        const box = recorder(() => image(0));

        await expect(
            fitScreenshot({ targetBytes: 1_000, width: 1_280, height: 720, fullPage: false, capture: box.capture })
        ).rejects.toThrow(FIT_FAILURE_MESSAGE);

        expect(box.specs).toEqual(RUNGS);
    });

    it('asks for the whole rung list at every quality of the exported ladder', () => {
        // The derived copy of the order (see `jpegRungs`): the ladder table and the
        // spelled-out RUNGS list are the same fact, and this pin makes them impossible to
        // drift apart.
        expect(JPEG_QUALITY_LADDER).toEqual([90, 80, 70, 60]);
        expect(RUNGS.slice(2)).toEqual(jpegRungs());
    });

    it('never tiles a viewport capture, and names the remedy when it cannot fit', async () => {
        // §7 step 4 is scoped to `fullPage`. A viewport capture IS the screen the caller
        // framed; cutting it in half produces two half-screens the model cannot read, so
        // the ladder ends at q60 1× and fails. The pin that proves "no tiling" is that NOT
        // ONE call carried a `clip`.
        const box = recorder((spec) => image(1_001, spec.type));

        await expect(
            fitScreenshot({ targetBytes: 1_000, width: 1_280, height: 720, fullPage: false, capture: box.capture })
        ).rejects.toThrow(FIT_FAILURE_MESSAGE);

        expect(box.specs.every((spec) => spec.clip === undefined)).toBe(true);
        expect(box.specs).toHaveLength(10);

        // The sentence names the ceiling AND the two levers the caller still owns, because
        // a model that reads "too big" with no remedy spends the next turn repeating the
        // identical call.
        expect(FIT_FAILURE_MESSAGE).toBe(
            'screenshot could not fit the page into one image under the attachment limit; capture a section with "fullPage" false or a narrower "viewport".'
        );
    });

    it('does not open a capture that cannot succeed on a page taller than the ceiling', async () => {
        // §5's 16,384 CSS-px ceiling is a COMPOSITOR limit, not a size limit: a single
        // capture of a 20,000 px page is impossible at any quality. So the rungs are not
        // even tried (each would pay for a capture that cannot work), and a
        // non-`fullPage` request fails immediately. Zero calls is the pin.
        const box = recorder(() => image(1));

        await expect(
            fitScreenshot({ targetBytes: 1_000, width: 1_280, height: 20_000, fullPage: false, capture: box.capture })
        ).rejects.toThrow(FIT_FAILURE_MESSAGE);

        expect(box.specs).toEqual([]);
    });
});

describe('tileCountFor / planTiles — the §5 tile planner', () => {
    it('needs one band up to the ceiling and one more immediately above it', () => {
        expect(MAX_CAPTURE_HEIGHT_CSS_PIXELS).toBe(16_384);

        expect(tileCountFor(0)).toBe(1);
        expect(tileCountFor(-1)).toBe(1);
        expect(tileCountFor(1)).toBe(1);
        expect(tileCountFor(MAX_CAPTURE_HEIGHT_CSS_PIXELS)).toBe(1);
        expect(tileCountFor(MAX_CAPTURE_HEIGHT_CSS_PIXELS + 1)).toBe(2);
        expect(tileCountFor(2 * MAX_CAPTURE_HEIGHT_CSS_PIXELS)).toBe(2);
        expect(tileCountFor(2 * MAX_CAPTURE_HEIGHT_CSS_PIXELS + 1)).toBe(3);
        expect(tileCountFor(3 * MAX_CAPTURE_HEIGHT_CSS_PIXELS)).toBe(3);
        expect(tileCountFor(3 * MAX_CAPTURE_HEIGHT_CSS_PIXELS + 1)).toBe(4);
        expect(tileCountFor(4 * MAX_CAPTURE_HEIGHT_CSS_PIXELS)).toBe(4);
        // UNCAPPED on purpose: 5 is the caller's refusal (`TILE_CAP_MESSAGE`), and a
        // planner that clamped to 4 would be dropping page content without saying so.
        expect(tileCountFor(4 * MAX_CAPTURE_HEIGHT_CSS_PIXELS + 1)).toBe(5);
        expect(tileCountFor(60_000)).toBe(4);
        expect(tileCountFor(100_000)).toBe(7);
        // A non-finite height is "no page measured", which is one band, not `Infinity`.
        expect(tileCountFor(Number.NaN)).toBe(1);
        expect(tileCountFor(Number.POSITIVE_INFINITY)).toBe(1);
    });

    it('cuts the page into contiguous EQUAL segments, full width, last band shortened', () => {
        // Equal bands, not a fixed 16,384 stride (see the long rule comment in
        // ./fit.ts:119-132): the 16,384 case falls out of the same arithmetic
        // (4 bands of a 60,000 px page = 15,000 each, under the ceiling at the smallest
        // possible count), and equal bands are what makes the 2→3→4 escalation halve
        // every image instead of shrinking only the last one.
        expect(planTiles(1_280, 60_000, 4)).toEqual([
            { x: 0, y: 0, width: 1_280, height: 15_000 },
            { x: 0, y: 15_000, width: 1_280, height: 15_000 },
            { x: 0, y: 30_000, width: 1_280, height: 15_000 },
            { x: 0, y: 45_000, width: 1_280, height: 15_000 }
        ]);

        // ceil(30 001 / 4) = 7 501, so the last band is 30 001 − 22 503 = 7 498.
        expect(planTiles(1_280, 30_001, 4)).toEqual([
            { x: 0, y: 0, width: 1_280, height: 7_501 },
            { x: 0, y: 7_501, width: 1_280, height: 7_501 },
            { x: 0, y: 15_002, width: 1_280, height: 7_501 },
            { x: 0, y: 22_503, width: 1_280, height: 7_498 }
        ]);

        // count 1 is the whole page, and the height is the PAGE height, not the ceiling.
        expect(planTiles(1_280, 1_000, 1)).toEqual([{ x: 0, y: 0, width: 1_280, height: 1_000 }]);
    });

    it('covers the whole height exactly once, at every band count', () => {
        // The contiguity claim, asserted as arithmetic over the planned bands rather than
        // as a shape check: first band starts at 0, each next band starts where the
        // previous one ended, and the heights sum to the page height. A one-pixel overlap
        // would duplicate content in two images and a one-pixel gap would silently lose it
        // — neither is visible to the model.
        for (const height of [1_000, 30_000, 60_000, MAX_CAPTURE_HEIGHT_CSS_PIXELS]) {
            for (const count of [1, 2, 3, 4]) {
                const tiles = planTiles(800, height, count);
                let expectedY = 0;

                for (const tile of tiles) {
                    expect(tile).toEqual({
                        x: 0,
                        y: expectedY,
                        width: 800,
                        height: Math.min(Math.ceil(height / count), height - expectedY)
                    });
                    expectedY += tile.height;
                }

                expect(expectedY).toBe(height);
                expect(tiles).toHaveLength(Math.min(count, Math.max(1, height)));
            }
        }
    });

    it('clamps the band count into the attachment profile before planning', () => {
        // `count` is clamped to [1, MAX_TILES] because `DOWNLOAD_ATTACHMENT_LIMITS.count`
        // is 4 and a fifth image cannot be attached at all. A caller that needs "more than
        // 4" reads that from `tileCountFor`; the planner never invents a fifth band.
        expect(MAX_TILES).toBe(4);
        expect(planTiles(100, 1_000, 0)).toEqual([{ x: 0, y: 0, width: 100, height: 1_000 }]);
        expect(planTiles(100, 1_000, -3)).toEqual([{ x: 0, y: 0, width: 100, height: 1_000 }]);
        expect(planTiles(100, 1_000, 9)).toHaveLength(4);
        // Degenerate geometry is floored at 1 px rather than planned as an empty page.
        expect(planTiles(0, 0, 1)).toEqual([{ x: 0, y: 0, width: 1, height: 1 }]);
    });
});

describe('fitScreenshot — tiling (fullPage only)', () => {
    it('captures a page over the ceiling as exactly the bands it needs, each with its clip', async () => {
        // 20 000 > 16 384, so the ladder skips the single-capture rungs entirely and goes
        // to `tileCountFor(20 000)` = 2 bands of 10 000. Every rung of a tiled fit carries
        // the band's rectangle, which is the only thing that distinguishes it from a full
        // capture (`./fit.ts:222-228`).
        const box = recorder(() => image(900));

        const fitted = await fitScreenshot({
            targetBytes: 1_000,
            width: 1_280,
            height: 20_000,
            fullPage: true,
            capture: box.capture
        });

        expect(box.specs).toEqual([
            { type: 'png', scale: 'device', clip: { x: 0, y: 0, width: 1_280, height: 10_000 } },
            { type: 'png', scale: 'device', clip: { x: 0, y: 10_000, width: 1_280, height: 10_000 } }
        ]);
        expect(fitted.tiles).toBe(2);
        expect(fitted.images).toEqual([image(900), image(900)]);
    });

    it('fits every band through its own sub-ladder, so one heavy band cannot force the others to JPEG', async () => {
        // §7 step 4's "fit each independently", stated where it can actually be seen: band
        // 0 fits as a PNG, band 1 needs q90 JPEG. The call list proves the rungs restart
        // per band — a shared "already degraded" flag would produce three calls, not five.
        const box = recorder((spec) => {
            const y = spec.clip?.y ?? 0;

            if (y === 0) return image(900, 'png');

            if (spec.type === 'png') return image(5_000, 'png');

            return image(900, 'jpeg');
        });

        const fitted = await fitScreenshot({
            targetBytes: 1_000,
            width: 1_280,
            height: 20_000,
            fullPage: true,
            capture: box.capture
        });

        expect(box.specs).toEqual([
            { type: 'png', scale: 'device', clip: { x: 0, y: 0, width: 1_280, height: 10_000 } },
            { type: 'png', scale: 'device', clip: { x: 0, y: 10_000, width: 1_280, height: 10_000 } },
            { type: 'png', scale: 'css', clip: { x: 0, y: 10_000, width: 1_280, height: 10_000 } },
            { type: 'jpeg', scale: 'device', quality: 90, clip: { x: 0, y: 10_000, width: 1_280, height: 10_000 } }
        ]);
        expect(fitted.images.map((entry) => entry.mime)).toEqual(['image/png', 'image/jpeg']);
        expect(fitted.tiles).toBe(2);
    });

    it('refuses a page that needs a fifth image with the attachment-limit sentence', async () => {
        // 70 000 CSS px = 5 bands at the ceiling, and the media profile has no fifth
        // attachment to put them in (§4). Refused BEFORE any capture is paid for.
        const box = recorder(() => image(1));

        await expect(
            fitScreenshot({ targetBytes: 1_000, width: 1_280, height: 70_000, fullPage: true, capture: box.capture })
        ).rejects.toThrow(TILE_CAP_MESSAGE);

        expect(box.specs).toEqual([]);

        // §4 requires the message to name the limit and suggest a remedy; these are the
        // two sentences a model can act on, so they are pinned whole, not as substrings.
        expect(TILE_CAP_MESSAGE).toBe(
            'screenshot attaches at most 4 images, and this page needs more; capture a section with "fullPage" false or a narrower "viewport".'
        );
        expect(TILE_CAP_MESSAGE).toContain('4 images');
        expect(TILE_CAP_MESSAGE).toContain('"fullPage" false');
        expect(TILE_CAP_MESSAGE).toContain('narrower "viewport"');

        // The exact boundary of the refusal: 4 bands is a fit, 5 bands is this sentence.
        const four = recorder(() => image(900));

        await expect(
            fitScreenshot({
                targetBytes: 1_000,
                width: 1_280,
                height: 4 * MAX_CAPTURE_HEIGHT_CSS_PIXELS,
                fullPage: true,
                capture: four.capture
            })
        ).resolves.toEqual({ images: [image(900), image(900), image(900), image(900)], tiles: 4 });
    });

    it('escalates 2 → 3 → 4 bands when the single image cannot fit', async () => {
        // A page UNDER the capture ceiling whose single image cannot meet the target
        // (§7 step 4's second entry). The fake fits a band only when the band is at most
        // 400 px tall, which forces the pass to move on: 2 bands of 500 fail, 3 bands of
        // 334 fit. The exact call count is the pin — it proves the single-image sub-ladder
        // ran once (10 calls), the 2-band pass gave up on the FIRST band (10 more), and
        // the 3-band pass needed one rung per band (3).
        const box = recorder((spec) => {
            const band = spec.clip?.height;

            if (band === undefined || band > 400) return image(1_001, spec.type);

            return image(900, spec.type);
        });

        const fitted = await fitScreenshot({
            targetBytes: 1_000,
            width: 1_280,
            height: 1_000,
            fullPage: true,
            capture: box.capture
        });

        expect(box.specs).toHaveLength(23);
        // The single-image pass: no clip, all ten rungs.
        expect(box.specs.slice(0, 10)).toEqual(RUNGS);
        // The 2-band pass: 500 px bands, so the first band burns all ten rungs and the
        // pass is abandoned without capturing band 2 (a partial page is not an answer).
        expect(box.specs[10]).toEqual({
            type: 'png',
            scale: 'device',
            clip: { x: 0, y: 0, width: 1_280, height: 500 }
        });
        expect(box.specs[19]).toEqual({
            type: 'jpeg',
            scale: 'css',
            quality: 60,
            clip: { x: 0, y: 0, width: 1_280, height: 500 }
        });
        // The 3-band pass: 334 px bands, one rung each.
        expect(box.specs.slice(20)).toEqual([
            { type: 'png', scale: 'device', clip: { x: 0, y: 0, width: 1_280, height: 334 } },
            { type: 'png', scale: 'device', clip: { x: 0, y: 334, width: 1_280, height: 334 } },
            { type: 'png', scale: 'device', clip: { x: 0, y: 668, width: 1_280, height: 332 } }
        ]);
        expect(fitted).toEqual({ images: [image(900), image(900), image(900)], tiles: 3 });
    });

    it('fails with the fit sentence — not a dropped image — when the last band cannot fit', async () => {
        // §7 step 5: "If a tile still exceeds the target, fail with a clear message; do
        // not silently drop the image." Returning the 3 images that DID fit would ship a
        // page whose bottom third is missing with nothing to say so.
        const box = recorder((spec) => (spec.clip?.y === 10_000 ? image(1_001, spec.type) : image(900, spec.type)));

        await expect(
            fitScreenshot({ targetBytes: 1_000, width: 1_280, height: 20_000, fullPage: true, capture: box.capture })
        ).rejects.toThrow(FIT_FAILURE_MESSAGE);

        // Both bands went through the whole sub-ladder: 1 fit + 10 refusals.
        expect(box.specs).toHaveLength(11);
    });
});
