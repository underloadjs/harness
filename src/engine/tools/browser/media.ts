// The browser family's attachment helpers — the one place a CAPTURED IMAGE becomes a
// validated `HarnessAttachment` (2026-11-30 canvas-tool spec §7.4, task T5).
//
// WHY A MODULE OF ITS OWN
// -----------------------
// These three helpers were private to ./index.ts. The canvas family needs exactly the same
// tail — `userView` renders an SVG, runs it through the SAME `fitScreenshot` ladder
// (./fit.ts), and owes the model the SAME attachment shape — and a second copy of the
// base64 encoder, the extension rule, and the id/marker/name grammar is the classic way a
// media contract drifts into two incompatible ones (spec §7.4: "do not implement a second
// image pipeline"). So the helpers move HERE and both families import them.
//
// BYTE-IDENTITY IS THE CONTRACT
// -----------------------------
// ./index.ts and its pins (`screenshot.test.ts`, `screenshot-live.test.ts`,
// ../../harness.browser.test.ts) assert the WHOLE attachment list with `toEqual`, including
// `shot-N` ids, `[Image N]` markers, and the `screenshot.png` / `screenshot-2.png` names.
// Nothing about that output may change: the only addition is the optional `fileStem`
// parameter, whose default `'screenshot'` reproduces the old strings character for
// character. A canvas caller passes `canvas-<id>` so its attachment is honestly named
// `canvas-1.png` rather than claiming to be a screenshot.
//
// LAZINESS
// --------
// A type-only import, so this module has NO runtime dependency: it stays reachable from
// `src/engine/browser.ts` (and from the canvas module's browser-safe import list, spec §7.5)
// without pulling Playwright or any Node builtin.
//
// Cross-references:
//   - ./index.ts             — `screenshot` (one-shot render) and the live-instance capture,
//                              both of which end in `attachmentFor`
//   - ./fit.ts               — the §7 size ladder that produces the `images` fed in here
//   - ../canvas/instances.ts — the canvas registry's `render`, the other caller (T4/T8)
//   - ../../shared/attachments.ts — the profile whose every rule these fields satisfy
//   - ../../core/tool-media.ts    — `toolMedia('', attachments)`, the envelope

import type { HarnessAttachment } from '../../types';

// Canonical base64, the same Buffer/btoa pair `../webdownload/download.tool.ts:1013`
// uses: `Buffer` is canonical by construction, and the `btoa` branch keeps the tool
// usable from a browser harness. The chunking is not cosmetic — a 20 MiB image spread
// into `String.fromCharCode(...)` overflows the argument list.
export const encodeBase64 = (bytes: Uint8Array): string => {
    const bufferNamespace = (
        globalThis as {
            Buffer?: { from(input: Uint8Array): { toString(encoding: string): string } };
        }
    ).Buffer;

    if (bufferNamespace !== undefined) return bufferNamespace.from(bytes).toString('base64');

    let binary = '';
    const chunkSize = 8_192;

    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
    }

    return btoa(binary);
};

// The attachment file extension. `image/jpeg` keeps the `jpeg` spelling rather than
// `jpg` so the name and the MIME the model reads agree character for character.
export const extensionFor = (mime: 'image/png' | 'image/jpeg'): string =>
    mime === 'image/png' ? 'png' : 'jpeg';

// The default file-name stem, stated once: `'screenshot'` is what ./index.ts has always
// produced, and naming the constant keeps a caller from passing an empty string by accident.
const DEFAULT_FILE_STEM = 'screenshot';

// One fitted image -> one validated attachment.
//
// The seven fields are exactly what `shared/attachments.ts` demands, and every rule it
// enforces is satisfied here rather than discovered at validation time:
//   - `shot-N` fits `^[ !-~]{1,100}$` and is unique per list;
//   - `[Image N]` fits the marker grammar, is unique, and agrees with `kind: 'image'`;
//   - `screenshot.png` / `screenshot-2.png` are plain file names (no separator, no
//     colon) inside the 200-character name bound;
//   - `mime` is in the image allowlist, and Chromium's encoder produced the matching
//     magic bytes (PNG `89 50 4E 47…`, JPEG `FF D8 FF`), which the validator checks;
//   - `size` is the DECODED byte length, taken from the same buffer as `data`.
//
// `fileStem` is the ONLY addition over the old private helper (spec §7.4): the browser
// leaves it alone and keeps `screenshot.png` / `screenshot-2.png`, and `userView` passes
// `canvas-1` to get `canvas-1.png` / `canvas-1-2.png` for a tiled render. The `id` prefix
// stays `shot-` for every caller: the validator asks only for a unique, safe id, and the
// browser pins above assert it, so renaming the prefix would be churn for no claim.
//
// `index` defaults to 0 so a caller with exactly one image can pass just the image; the
// two-argument form `attachmentFor(image, index)` is byte-for-byte what it was.
export const attachmentFor = (
    image: { data: Uint8Array; mime: 'image/png' | 'image/jpeg' },
    index: number = 0,
    fileStem: string = DEFAULT_FILE_STEM
): HarnessAttachment => {
    const at = index + 1;
    const extension = extensionFor(image.mime);

    return {
        id: `shot-${at}`,
        kind: 'image',
        marker: `[Image ${at}]`,
        name: index === 0 ? `${fileStem}.${extension}` : `${fileStem}-${at}.${extension}`,
        mime: image.mime,
        size: image.data.byteLength,
        data: encodeBase64(image.data)
    };
};
