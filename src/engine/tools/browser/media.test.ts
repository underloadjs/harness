// The shared attachment tail — `encodeBase64` / `extensionFor` / `attachmentFor` (the 2026-11-30
// canvas-tool spec §7.4, task T5: the helpers moved out of ./index.ts so `userView` runs the SAME
// media tail instead of a second image pipeline).
//
// WHAT HAS TO BE TRUE
// -------------------
// The three functions were private to ./index.ts, and the browser family's pins
// (./screenshot.test.ts, ./screenshot-live.test.ts, ../../harness.browser.test.ts) already assert
// the WHOLE attachment list through them. So this file is not a restatement of those pins; it is
// the contract the EXTRACTION was for:
//
//   1. the moved helpers are importable from ./media.ts and produce the SAME bytes and the SAME
//      seven fields as before — asserted with exact values, including the base64 of a real PNG
//      signature (the same 8-byte payload and encoding the context-trimmer's canvas fixtures use);
//   2. the two-argument form `attachmentFor(image, index)` is byte-for-byte what it was, so every
//      existing browser call is unchanged;
//   3. the NEW third parameter changes the file-name STEM and nothing else — the id prefix, the
//      marker, the mime, the size and the data are untouched. That is what lets `userView` name its
//      image `canvas-1.png` honestly while `screenshot` keeps `screenshot.png`.
//
// Run: `yarn vitest run src/engine/tools/browser/media.test.ts`

import { describe, expect, it } from 'vitest';
import { attachmentFor, encodeBase64, extensionFor } from './media';

// A PNG body's first 8 bytes — the signature — and the same payload padded to 12 bytes, which is
// what the browser fixtures hand the fitter. Both encodings are asserted as exact strings, so a
// changed chunk size or a swapped encoder shows up here rather than in a live capture.
const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_PADDED = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00]);

const png = { data: PNG_PADDED, mime: 'image/png' as const };

describe('encodeBase64', () => {
    it('encodes exactly, including the empty image and the partial-group paddings', () => {
        expect(encodeBase64(new Uint8Array([]))).toBe('');
        expect(encodeBase64(new Uint8Array([1]))).toBe('AQ==');
        expect(encodeBase64(new Uint8Array([1, 2]))).toBe('AQI=');
        expect(encodeBase64(new Uint8Array([1, 2, 3]))).toBe('AQID');
        expect(encodeBase64(PNG_SIGNATURE)).toBe('iVBORw0KGgo=');
        expect(encodeBase64(PNG_PADDED)).toBe('iVBORw0KGgoAAAAA');
    });
});

describe('extensionFor', () => {
    it('spells the extension the way the mime reads, so the name and the MIME agree character for character', () => {
        expect(extensionFor('image/png')).toBe('png');
        // `jpeg`, not `jpg`: the model reads both the mime and the name, and one spelling on each is
        // the only version that cannot look like two different formats.
        expect(extensionFor('image/jpeg')).toBe('jpeg');
    });
});

describe('attachmentFor', () => {
    it('reproduces the browser attachment exactly, with the default stem', () => {
        // The whole seven fields, exact. This is the shape `shared/attachments.ts` validates and the
        // transport turns into an `image_url` part, so any drift here is a media-contract change.
        expect(attachmentFor(png, 0)).toEqual({
            id: 'shot-1',
            kind: 'image',
            marker: '[Image 1]',
            name: 'screenshot.png',
            mime: 'image/png',
            size: 12,
            data: 'iVBORw0KGgoAAAAA'
        });

        // A tiled render: the SECOND rung is `screenshot-2.png`, and the id/marker move with it, so a
        // four-image list has four unique ids and four unique markers.
        expect(attachmentFor(png, 1)).toEqual({
            id: 'shot-2',
            kind: 'image',
            marker: '[Image 2]',
            name: 'screenshot-2.png',
            mime: 'image/png',
            size: 12,
            data: 'iVBORw0KGgoAAAAA'
        });
        expect(attachmentFor({ data: PNG_SIGNATURE, mime: 'image/jpeg' }, 3).name).toBe('screenshot-4.jpeg');
    });

    it('takes index 0 by default, so a one-image caller may pass just the image', () => {
        // `userView` renders one image; `attachmentFor(image)` must be the same attachment as
        // `attachmentFor(image, 0)`, which is the call the browser paths make.
        expect(attachmentFor(png)).toEqual(attachmentFor(png, 0));
    });

    it('changes ONLY the file-name stem when a caller names its own surface', () => {
        const canvas = attachmentFor(png, 0, 'canvas-1');

        // Honestly named: a canvas render is `canvas-1.png`, not a screenshot of something.
        expect(canvas.name).toBe('canvas-1.png');
        // Everything else is the browser's shape, field for field — including the `shot-N` id the
        // validator only needs to be unique and safe (spec §7.4 allows either prefix).
        expect(canvas).toEqual({
            id: 'shot-1',
            kind: 'image',
            marker: '[Image 1]',
            name: 'canvas-1.png',
            mime: 'image/png',
            size: 12,
            data: 'iVBORw0KGgoAAAAA'
        });
        expect(canvas).not.toEqual(attachmentFor(png, 0));

        // A tiled canvas render keeps the stem on every rung, which is what §7.4 asks for: the rungs
        // are views of the SAME canvas, and the names should say so.
        expect(attachmentFor(png, 1, 'canvas-1').name).toBe('canvas-1-2.png');
        expect(attachmentFor(png, 3, 'canvas-2').name).toBe('canvas-2-4.png');
        // An explicit 'screenshot' stem is the default stem, byte for byte.
        expect(attachmentFor(png, 0, 'screenshot')).toEqual(attachmentFor(png, 0));
    });

    it('keeps every field of a list unique, which is what the attachment validator demands', () => {
        const tiled = [attachmentFor(png, 0, 'canvas-1'), attachmentFor(png, 1, 'canvas-1'), attachmentFor(png, 2, 'canvas-1')];

        expect(tiled.map((attachment) => attachment.id)).toEqual(['shot-1', 'shot-2', 'shot-3']);
        expect(tiled.map((attachment) => attachment.marker)).toEqual(['[Image 1]', '[Image 2]', '[Image 3]']);
        expect(tiled.map((attachment) => attachment.name)).toEqual(['canvas-1.png', 'canvas-1-2.png', 'canvas-1-3.png']);
        expect(tiled.map((attachment) => attachment.size)).toEqual([12, 12, 12]);
        expect(tiled.map((attachment) => attachment.data)).toEqual(['iVBORw0KGgoAAAAA', 'iVBORw0KGgoAAAAA', 'iVBORw0KGgoAAAAA']);
    });
});
