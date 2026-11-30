// The LAZY Chromium engine behind `screenshot` — pool, launch modes, route gate,
// context, waits, capture, and cleanup (spec §5/§6).
//
// WHY EVERY EXTERNAL IMPORT IS DYNAMIC
// ------------------------------------
// `tools/index.ts` value-exports the factory, so this module is statically reachable
// from `src/engine/browser.ts` — the `browser` export condition a client bundle
// resolves. A static `import { chromium } from 'playwright'` (or even
// `import type ... from 'playwright'`) would then do two bad things at once: it makes
// `tsc --noEmit` here fail, because Playwright is an OPTIONAL peer that is not in
// every install, and it puts a dependency a browser cannot load into the browser
// graph. So:
//
//   - `playwright` loads through `await import(PLAYWRIGHT_MODULE)` with a NON-LITERAL
//     specifier. The literal form would be resolved by the bundler at build time and
//     by `scripts/check-package-types.ts` as a bare import; the variable form is a
//     runtime question we answer with an actionable `HarnessError` (§5's install
//     sentence) and by declaring the peer in package.json for a real consumer.
//   - `node:path`/`node:url`/`node:dns/promises` load the same way, memoized, inside
//     the functions that need them — the exact precedent `../webfetch/index.ts:786-803`
//     sets for `node:dns/promises`, and `../webdownload/download.tool.ts`'s for the
//     path helpers.
//
// WHAT THIS MODULE IS NOT
// -----------------------
// It is not the policy layer. The size ladder and the tile planner live in ./fit.ts,
// and the argument contract lives in ./index.ts, so an injected `capture` seam
// (`BrowserToolConfiguration.capture`) replaces EVERYTHING here — no module load, no
// pool, no browser, no gate — and still gets the same §7 fitting and the same
// attachment rules. That seam is how the offline suite pins browser behaviour without
// a browser.
//
// Cross-references:
//   - ./index.ts                — the factory: validation, the fitter call, the attachments
//   - ./instances.ts            — the per-harness instance registry that calls
//                                 `createPlaywrightInstanceLauncher` (2026-11-29 task) and
//                                 exports the process-wide `closeBrowserInstances` door
//   - ./fit.ts                  — §7 ladder + tile planner (no browser knowledge at all);
//                                  playwright.ts borrows ONE constant from it,
//                                  `FIT_FAILURE_MESSAGE`, for the geometry refusal
//   - ../webfetch/request.ts    — `isPrivateHost` / `resolvePublicHost` / `DnsLookup`, reused
//   - ../../types               — BrowserToolConfiguration / ScreenshotResolvedRequest /
//                                 ScreenshotCaptureSpec / ScreenshotCapturedImage

import { HarnessError } from '../../util';
import type {
    BrowserInstanceCaptureOptions,
    BrowserInstanceHandle,
    BrowserInstanceLaunchOptions,
    BrowserInstanceLauncher,
    BrowserInstanceSettleOptions,
    BrowserToolConfiguration,
    ScreenshotCaptureSpec,
    ScreenshotCapturedImage,
    ScreenshotLocalSource,
    ScreenshotResolvedRequest
} from '../../types';
// Value imports, not `import type`: this factory is NOT a captured preset source (the
// `dependencies: []` rule that binds `runtime/*.tool.ts` entries does not apply to it),
// which is exactly why `../webfetch/index.ts:93-104` value-imports the same module.
// `fetchableUrl` joined with the 2026-11-29 instance task: `gatePageUrl` below is the
// shared top-level URL posture (shape first, then the §6 verdicts), and the shape rule
// is `../webfetch/request.ts`'s, not ours to re-state.
import { fetchableUrl, isPrivateHost, resolvePublicHost } from '../webfetch/request';
import type { DnsLookup } from '../webfetch/request';
// The SAME sentence the ladder throws when no rung fits. A band whose captured geometry
// is wrong is the same user-visible fact — this page cannot be made into images the
// profile accepts — so the reader gets one remedy, whichever layer noticed it. ./fit
// imports nothing but `../../util` and `../../types`, so this edge cannot form a cycle.
import { FIT_FAILURE_MESSAGE } from './fit';

// ---------------------------------------------------------------------------
// The install sentence (§5)
// ---------------------------------------------------------------------------

// One sentence, because a missing browser is a DEPLOYMENT fact and the reader is a
// human or an operator-facing catalogue, not a model that can retry its way out. The
// tool still registers without Playwright (the catalogue row exists), and the first
// CALL fails with this — which is the honest ordering: advertising a capability that
// needs a binary the host may not own is fine as long as the refusal names the fix.
export const PLAYWRIGHT_INSTALL_MESSAGE =
    'screenshot needs the optional "playwright" package and a Chromium build: install the package and run `yarn playwright install chromium`.';

// The same sentence has to reach the reader when the PACKAGE is there and the BINARY is
// not (a launch that Chromium refuses because nothing is installed at that path), and when
// the operator pointed `endpoint` at a Chromium that is not listening. Both are the §5
// deployment fact, and both used to escape as Playwright's own text: `launch` and
// `connectOverCDP` reject inside the POOL (`openBrowser` -> `entry.launch`), outside the
// mapping `try` a capture runs in, and the generic wrap in ./index.ts:444-451 then sliced
// the message to 200 characters — which is exactly where Chromium's install-command box
// got cut off. Mapping them HERE (a `HarnessError`) is the minimal fix, because
// `asHarnessError` passes a `HarnessError` through untouched.

// Playwright's own rejection, reduced to the part a reader can act on. Both launch modes
// answer a MULTI-LINE call log, and collapsed and bounded it is still the most useful word
// in the sentence (`ECONNREFUSED` and a `/json/version` 404 are different mistakes;
// `libnspr4.so` and a sandbox refusal name different fixes). 200 is the bound
// ./index.ts:444-451 already applies to an unmapped error, applied HERE on purpose so one
// actionable sentence survives whoever wraps it.
// `' '` rather than `SPACE_STRING`: this module is the `browser` export condition's
// graph, and ./playwright.ts imports nothing but `../../util`, `./fit` and
// `../webfetch/request` (the header above), which is how that graph stays bundle-safe.
const errorDetail = (error: unknown): string =>
    (error instanceof Error ? error.message : String(error)).replace(/\s+/gu, ' ').trim().slice(0, 200);

const endpointConnectMessage = (endpoint: string, error: unknown): string =>
    `screenshot could not connect to the Chromium at "${endpoint}": make sure a browser is really listening there with a remote debugging port, or drop \`browser.endpoint\` to launch one here instead; this host also needs the optional "playwright" package and a Chromium build, so install the package and run \`yarn playwright install chromium\` if they are missing (the browser said: ${errorDetail(error)}).`;

// A rejected `chromium.launch` keeps the §5 deployment sentence AND the reason, for the same
// reason the endpoint branch above carries its own: "the binary exists but cannot start
// here" (a missing shared library, a sandbox refusal, no DISPLAY) is the SAME command with a
// DIFFERENT diagnosis, and dropping the reason left the reader with a remedy they had
// already run. The module-missing path (the failed `import` in `loadPlaywrightModule`) stays
// the exact bare sentence — there is no browser to quote an answer from there.
const launchFailureMessage = (error: unknown): string =>
    `${PLAYWRIGHT_INSTALL_MESSAGE} (the browser said: ${errorDetail(error)}).`;

// The pool defaults (§5). Exported because ./index and the tests quote them, and a
// silent change to either is a change in how many browsers a harness may hold open.
export const DEFAULT_BROWSER_MAX_CONCURRENCY = 2;
export const DEFAULT_BROWSER_IDLE_TIMEOUT_MS = 60_000;

// ---------------------------------------------------------------------------
// The structural view of Playwright
// ---------------------------------------------------------------------------
//
// Declared locally and deliberately minimal. The package's source-only publishing
// rule means a consumer resolves these `.ts` files directly, so a `import type {
// Browser } from 'playwright'` would fail type-check in a consumer that never
// installed the optional peer. Structural typing gives the same call-site safety for
// the handful of members actually used, and it is also the shape a TEST fake
// implements — which is what lets the pool lifecycle be driven without Chromium.

export type PlaywrightFrameLike = {
    // The document's address. Used ONLY for the live file-containment check: a `file:`
    // subrequest must come from a frame that is itself inside the active grant.
    url?(): string;
    // `null` on the main frame. The live wrapper requires this for the pending explicit
    // top-level file navigation, so a page cannot smuggle the pending URL into a subframe.
    parentFrame?(): PlaywrightFrameLike | null;
};

export type PlaywrightRequestLike = {
    url(): string;
    // Both optional in the structural view because a hand-written capture fake implements
    // only `url()`. The live file wrapper FAILS CLOSED when they are missing: an
    // unidentifiable request never receives the pending file grant.
    isNavigationRequest?(): boolean;
    frame?(): PlaywrightFrameLike;
};

export type PlaywrightRouteLike = {
    request(): PlaywrightRequestLike;
    abort(): Promise<void> | void;
    continue(): Promise<void> | void;
};

export type PlaywrightPageLike = {
    goto(url: string, options?: Record<string, unknown>): Promise<unknown>;
    setContent(html: string, options?: Record<string, unknown>): Promise<void> | void;
    screenshot(options?: Record<string, unknown>): Promise<Uint8Array>;
    evaluate(value: ((...args: any[]) => any) | string, ...args: any[]): Promise<any>;
    setViewportSize(size: { width: number; height: number }): Promise<void> | void;
    waitForSelector?(selector: string, options?: Record<string, unknown>): Promise<unknown>;
    on(event: string, handler: (...args: any[]) => void): void;
    close(options?: Record<string, unknown>): Promise<void> | void;
    // ------------------------------------------------------------------
    // OPTIONAL, and optional ONLY because a hand-written fake (the route-gate suite
    // writes one at `route-gate.test.ts:478`) implements just the capture surface. The
    // three below are what a LIVE instance needs (the 2026-11-29 browser-instance task):
    // a locator for user interaction, and the two facts the tools report back. Each
    // call site checks for the member and fails with a sentence naming the missing API
    // rather than a `TypeError`.
    // ------------------------------------------------------------------
    locator?(selector: string): PlaywrightLocatorLike;
    url?(): string;
    title?(): Promise<string> | string;
};

// The interaction surface of one `page.locator()`. All three are optional for the same
// reason as above: `pressSequentially` is the modern spelling (Playwright 1.38+) and a
// build without it falls back to `type`, so the launcher takes whichever exists.
export type PlaywrightLocatorLike = {
    click(options?: Record<string, unknown>): Promise<void> | void;
    press(key: string, options?: Record<string, unknown>): Promise<void> | void;
    pressSequentially?(text: string, options?: Record<string, unknown>): Promise<void> | void;
    type?(text: string, options?: Record<string, unknown>): Promise<void> | void;
};

export type PlaywrightContextLike = {
    newPage(): Promise<PlaywrightPageLike>;
    route(
        pattern: string,
        handler: (route: PlaywrightRouteLike) => void | Promise<void>
    ): Promise<void> | void;
    on(event: string, handler: (...args: any[]) => void): void;
    close(options?: Record<string, unknown>): Promise<void> | void;
};

export type PlaywrightBrowserLike = {
    newContext(options?: Record<string, unknown>): Promise<PlaywrightContextLike>;
    close(options?: Record<string, unknown>): Promise<void> | void;
    // Optional: a CDP-connected browser exposes it, and a hand-written fake may not.
    on?(event: string, handler: (...args: any[]) => void): void;
};

export type PlaywrightChromiumLike = {
    launch(options?: Record<string, unknown>): Promise<PlaywrightBrowserLike>;
    connectOverCDP(endpoint: string): Promise<PlaywrightBrowserLike>;
};

export type PlaywrightModuleLike = { chromium: PlaywrightChromiumLike };

// A `page.screenshot()` answer is a `Buffer` in Node, which IS a `Uint8Array`; the
// local guard keeps a mock that answers something else from becoming a bogus
// attachment (the magic-byte check in `shared/attachments.ts` would refuse it with a
// worse message).
const asBytes = (value: unknown, label: string): Uint8Array => {
    if (value instanceof Uint8Array) return value;

    throw new HarnessError(`screenshot could not read the ${label} bytes the browser returned.`);
};

// ---------------------------------------------------------------------------
// Encoded-image geometry — the "no silent under-capture" check (§5/§7)
// ---------------------------------------------------------------------------
//
// WHY THIS EXISTS. A `page.screenshot` call can be ACCEPTED and still return a
// different image from the one promised: measured on Playwright 1.65.1 with
// chromium_headless_shell-1255, a `clip` that is silently clamped to the viewport comes
// back 720 px tall for a promised 10 000 px band, with no error to show for it. The
// fitter counts BYTES, never pixels, so nothing downstream would notice two overlapping,
// mis-labelled bands. The only honest check is the returned image's own header.
//
// It is deliberately a HEADER read, not a decode: PNG's IHDR and JPEG's start-of-frame
// segment carry width and height in plain integers, so the cost is a few byte reads even
// for a 1280×10 000 image.

// A readable size, in the encoded image's own pixels (device pixels, i.e. AFTER any
// DPR scaling — which is exactly what makes it comparable to the band expectation).
export type ImageDimensions = { width: number; height: number };

const readUInt32BE = (data: Uint8Array, at: number): number =>
    ((data[at] << 24) | (data[at + 1] << 16) | (data[at + 2] << 8) | data[at + 3]) >>> 0;

// JPEG: SOI, then markers. The size lives in a start-of-frame segment (0xC0-0xCF, minus
// DHT 0xC4, JPG 0xC8 and DAC 0xCC, which are not frames), every segment before it states
// its own length, and the scan stops at the first SOS (0xDA) — past that marker the
// stream is entropy-coded data, not metadata. A stream with no readable SOF answers
// `undefined`. Caveat worth naming: an arithmetic/extended JPEG whose DNL or restart
// markers sit before the SOF is still handled (the standalone-marker branch skips them),
// but a truncated file is reported as unreadable rather than guessed.
const jpegDimensions = (data: Uint8Array): ImageDimensions | undefined => {
    const size = data.length;
    let at = 2;

    while (at + 4 <= size) {
        // 0xFF fill bytes are legal between markers; skip them rather than give up.
        if (data[at] !== 0xff) {
            at += 1;
            continue;
        }

        const marker = data[at + 1];

        // Standalone markers carry no length field: TEM (0x01) and the RSTn range (0xD0-0xD9).
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
            at += 2;
            continue;
        }

        const length = (data[at + 2] << 8) | data[at + 3];

        if (length < 2) return undefined;

        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
            // SOFn: precision (1 byte), then height (2), then width (2).
            if (at + 9 > size) return undefined;

            return { width: (data[at + 7] << 8) | data[at + 8], height: (data[at + 5] << 8) | data[at + 6] };
        }

        if (marker === 0xda) return undefined;

        at += 2 + length;
    }

    return undefined;
};

// The encoded size of a capture, or `undefined` when the bytes are not a readable PNG or
// JPEG. A PNG's IHDR is ALWAYS the first chunk (the signature plus the chunk type plus
// the 8 bytes of geometry is the shortest readable case, 24 bytes), and a JPEG needs its
// SOI plus one segment header.
export const readImageDimensions = (data: Uint8Array): ImageDimensions | undefined => {
    if (data.length >= 24) {
        const pngSignature =
            data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47;

        // `IHDR` as bytes, so a file that starts with the signature but is truncated
        // before the chunk type is unreadable rather than a wild guess at an offset.
        if (pngSignature && data[12] === 0x49 && data[13] === 0x48 && data[14] === 0x44 && data[15] === 0x52) {
            return { width: readUInt32BE(data, 16), height: readUInt32BE(data, 20) };
        }
    }

    if (data.length >= 4 && data[0] === 0xff && data[1] === 0xd8) return jpegDimensions(data);

    return undefined;
};

// The pixels a band capture MUST return. `scale: 'device'` renders at the CONTEXT's
// deviceScaleFactor and `scale: 'css'` forces 1×, and those two are the fitter's rungs,
// so the expectation follows the RUNG rather than the request (./fit.ts:188-192).
const bandPixelSize = (
    clip: { width: number; height: number },
    scale: 'device' | 'css',
    deviceScaleFactor: number
): ImageDimensions => {
    const factor = scale === 'device' ? deviceScaleFactor : 1;

    return { width: Math.round(clip.width * factor), height: Math.round(clip.height * factor) };
};

// One pixel of tolerance: a fractional DPR rounds by one pixel inside Chromium's scaler,
// and that is not an under-capture. Anything larger — the viewport-sized scrap a
// viewport-relative `clip` returns, or the whole-document capture a stray `fullPage`
// returns — is a different image from the one the tile plan promised.
const GEOMETRY_TOLERANCE_PX = 1;

const bandGeometryMatches = (image: ScreenshotCapturedImage, expected: ImageDimensions): boolean => {
    const actual = readImageDimensions(image.data);

    // `undefined` means "not a readable PNG/JPEG header" — a test fake that hands back a
    // four-byte signature, or a future codec. NOT measurable is not the same as WRONG, so
    // the image is kept; a real encoder always answers, and that answer is enforced.
    if (actual === undefined) return true;

    return (
        Math.abs(actual.width - expected.width) <= GEOMETRY_TOLERANCE_PX &&
        Math.abs(actual.height - expected.height) <= GEOMETRY_TOLERANCE_PX
    );
};

// ---------------------------------------------------------------------------
// Lazy module loaders (memoized SUCCESS only)
// ---------------------------------------------------------------------------

// The non-literal specifier. See the header: a literal `import('playwright')` is a
// build-time and type-time commitment this package cannot make.
const PLAYWRIGHT_MODULE = 'playwright';

let playwrightModule: PlaywrightModuleLike | undefined;

// Resolves `playwright`'s chromium export. A failed load is deliberately NOT cached:
// `../webfetch/index.ts:599-604` states the reason for the same choice there — a host
// that installs the package mid-process should be able to succeed on the next call
// rather than being pinned to the first failure forever. The success IS cached, so a
// warm harness pays one import.
export const loadPlaywrightModule = async (): Promise<PlaywrightModuleLike> => {
    if (playwrightModule !== undefined) return playwrightModule;

    let loaded: unknown;

    try {
        loaded = await import(PLAYWRIGHT_MODULE);
    } catch {
        throw new HarnessError(PLAYWRIGHT_INSTALL_MESSAGE);
    }

    // ESM namespace, CommonJS interop, and the `default` re-export are all live
    // possibilities depending on how the package was installed.
    const namespace = loaded as Record<string, unknown>;
    const nested = namespace.default as Record<string, unknown> | undefined;
    const chromium = (namespace.chromium ?? nested?.chromium) as PlaywrightChromiumLike | undefined;

    if (chromium === undefined || typeof chromium.launch !== 'function') {
        throw new HarnessError(PLAYWRIGHT_INSTALL_MESSAGE);
    }

    playwrightModule = { chromium };

    return playwrightModule;
};

// `node:path` and `node:url`, needed only by `file` mode (resolve/dirname, and the
// `file://` URL). Loaded on demand for the same reason as above, and memoized.
type PathModule = {
    resolve: (...paths: string[]) => string;
    dirname: (path: string) => string;
    isAbsolute: (path: string) => boolean;
    // R2/T8: the real-path containment check is PATH-AWARE (`path.relative`), not a string
    // prefix, so `C:\pages2` can never look like `C:\pages`. `sep` tells the two separators
    // apart when the verdict is read back.
    relative: (from: string, to: string) => string;
    sep: string;
};

let pathModule: PathModule | undefined;

export const loadPathModule = async (): Promise<PathModule> => {
    if (pathModule !== undefined) return pathModule;

    try {
        pathModule = (await import('node:path')) as unknown as PathModule;
    } catch {
        throw new HarnessError('screenshot "file" needs a Node runtime with `node:path`.');
    }

    return pathModule;
};

type UrlModule = {
    pathToFileURL: (path: string) => { href: string };
    // R2/T8: the file gate reads a request URL back into a filesystem path so it can ask the
    // filesystem where that path REALLY points. Percent-decoding is the URL parser's job; a
    // malformed or host-carrying `file:` URL throws and the gate fails closed.
    fileURLToPath: (url: string) => string;
};

let urlModule: UrlModule | undefined;

const loadUrlModule = async (): Promise<UrlModule> => {
    if (urlModule !== undefined) return urlModule;

    try {
        urlModule = (await import('node:url')) as unknown as UrlModule;
    } catch {
        throw new HarnessError('screenshot "file" needs a Node runtime with `node:url`.');
    }

    return urlModule;
};

// The `file` source, resolved. This is the ONLY place the two Node path/URL modules
// are touched, which is what keeps them out of every other capture (`url` and `html`
// mode import neither), and it is why ./index does not import `node:path` itself.
//
// `process.cwd()` is read through `globalThis` because this module is reachable from
// the browser export condition: constructing a harness there must not throw. A runtime
// with no `process` has no filesystem for `file` to mean anything, and the caller's
// own `file` argument then fails in `pathToFileURL`/`resolve` with the Node-runtime
// sentence rather than with a crash at import time.
export const resolveFileSource = async (
    value: string
): Promise<{ path: string; url: string; directory: string }> => {
    const [path, url] = await Promise.all([loadPathModule(), loadUrlModule()]);
    const environment = (globalThis as { process?: { cwd?: () => string } }).process;
    const cwd = typeof environment?.cwd === 'function' ? environment.cwd() : '/';
    const resolved = path.isAbsolute(value) ? path.resolve(value) : path.resolve(cwd, value);

    return {
        path: resolved,
        url: url.pathToFileURL(resolved).href,
        // §6: the only folder `file:` subresources may read. A sibling `.css` next to
        // the captured `.html` is the common case the spec names, and everything above
        // this directory is a different document's business.
        directory: path.dirname(resolved)
    };
};

// ---------------------------------------------------------------------------
// The `file` PREFLIGHT (R4) — the actionable sentence a raw Chromium error is not
// ---------------------------------------------------------------------------
//
// `resolveFileSource` stays PURE on purpose: it is called before the injected screenshot
// `capture` seam, so a host that supplies its own renderer may serve a virtual file that
// does not exist on this filesystem at all. The check therefore belongs HERE, in the two
// real Playwright doors (the one-shot engine and the live instance launcher), immediately
// before a browser would navigate to the path. A small TOCTOU residual remains — the file
// can vanish between this check and Chromium's open — and that is deliberate: the
// alternative is parsing Chromium's own message, which is brittle across builds.
//
// The import is LAZY for the same reason every other Node builtin in this module is: this
// file is statically reachable from `src/engine/browser.ts` and must not put
// `node:fs/promises` into a client bundle. The structural type is the handful of members
// used, so a test can inject a fake filesystem if it ever needs to.

type FileSystemModule = {
    stat: (path: string) => Promise<{ isFile: () => boolean }>;
    access: (path: string, mode?: number) => Promise<void>;
    // R2/T8: `realpath` is what turns an in-directory symlink into the place it actually
    // reads from. It is on the SAME lazy module as the preflight so a browser bundle still
    // never sees a static `node:fs` import.
    realpath: (path: string) => Promise<string>;
    constants: { R_OK: number };
};

let fileSystemModule: FileSystemModule | undefined;

const loadFileSystemModule = async (label: string): Promise<FileSystemModule> => {
    if (fileSystemModule !== undefined) return fileSystemModule;

    try {
        fileSystemModule = (await import('node:fs/promises')) as unknown as FileSystemModule;
    } catch {
        throw new HarnessError(`${label} "file" needs a Node runtime with \`node:fs/promises\`.`);
    }

    return fileSystemModule;
};

// The errno, when the runtime supplied one. Kept as a small helper because the classifier
// below is exported and a test drives it with synthetic errors rather than real ones.
const errorCodeOf = (error: unknown): string | undefined => {
    const code = (error as { code?: unknown } | null | undefined)?.code;

    return typeof code === 'string' ? code : undefined;
};

// ONE sentence per failure class, each naming the tool, the argument, and the absolute path
// the caller can act on. The wording is shared by `screenshot` and `browser` so the two
// doors cannot drift; `label` is the only difference.
//
// The "bounded actionable read/open failure" keeps an errno when the runtime gave one — an
// `EMFILE`/`EIO`/`ELOOP` is the only clue an operator has — and never includes a raw
// multi-line message that would spend the tool-result budget.
export const fileSourceFailureMessage = (label: string, path: string, error: unknown): string => {
    const code = errorCodeOf(error);

    if (code === 'ENOENT' || code === 'ENOTDIR') {
        return `${label} "file" does not exist: ${path}`;
    }

    if (code === 'EACCES' || code === 'EPERM') {
        return `${label} "file" is not readable: ${path}`;
    }

    return `${label} "file" could not be read${code === undefined ? '' : ` (${code})`}: ${path}`;
};

// THE PREFLIGHT. `stat` answers existence and regular-file-ness; `access(R_OK)` answers
// readability, which `stat` alone cannot (a readable metadata entry can still refuse the
// open). A directory, socket, FIFO or device is refused as "not a regular file" rather than
// handed to Chromium, whose `net::ERR_FILE_NOT_FOUND`/`ERR_ACCESS_DENIED` names neither the
// path nor the fix.
export const assertFileSourceReadable = async (label: string, path: string): Promise<void> => {
    const fileSystem = await loadFileSystemModule(label);

    let stats: { isFile: () => boolean };

    try {
        stats = await fileSystem.stat(path);
    } catch (error) {
        throw new HarnessError(fileSourceFailureMessage(label, path, error));
    }

    if (stats.isFile() !== true) {
        throw new HarnessError(`${label} "file" is not a regular file: ${path}`);
    }

    try {
        await fileSystem.access(path, fileSystem.constants.R_OK);
    } catch (error) {
        throw new HarnessError(fileSourceFailureMessage(label, path, error));
    }
};

// The DNS resolver for the resolved-address gate — the same three-branch loader
// `../webfetch/index.ts:786-803` uses: an injected lookup wins, `off: true` turns the
// second gate OFF (address-FORM checking only), and otherwise `node:dns/promises`
// loads lazily and may simply not exist. Failures are cached as `undefined` (a
// runtime without `node:dns` pays one import, not one per request), and
// `resolvePublicHost` is fail-open, so "no resolver" never reads as "this host is
// private".
export const createAddressResolver = (dns?: {
    lookup?: DnsLookup;
    off?: boolean;
}): (() => Promise<DnsLookup | undefined>) => {
    if (dns?.off === true) return async () => undefined;
    if (dns?.lookup !== undefined) {
        const injected = dns.lookup;

        return async () => injected;
    }

    let resolver: DnsLookup | undefined;
    let resolved = false;

    return async () => {
        if (resolved) return resolver;
        resolved = true;

        try {
            const dnsModule = (await import('node:dns/promises')) as unknown as {
                lookup: (
                    hostname: string,
                    options: { all: true }
                ) => Promise<ReadonlyArray<{ address: string }>>;
            };

            resolver = async (hostname: string): Promise<string[]> =>
                (await dnsModule.lookup(hostname, { all: true })).map((record) => record.address);
        } catch {
            resolver = undefined;
        }

        return resolver;
    };
};

// ---------------------------------------------------------------------------
// The host allowlist (§6) — the one NET-NEW security vocabulary here
// ---------------------------------------------------------------------------

// Exact host (case-insensitive, and an IPv6 literal is compared with its brackets
// stripped, which is how `URL#hostname` spells it and how `isPrivateHost` reads it)
// or a `*.suffix` entry.
//
// THE RULE, stated exactly, because "does `*.example.com` cover the apex?" is the
// question every reader asks and a security matcher may not be fuzzy about it:
// `*.example.com` matches `dev.example.com` and `a.b.example.com`, and does NOT match
// `example.com`. The apex has to be listed separately. A wildcard that silently
// swallowed the apex would make `allowedHosts: ['*.corp.example']` admit the
// corp apex itself, which is a different host with its own records.
//
// Trailing dots (`example.com.`, the DNS root spelling a resolver accepts and `URL`
// preserves) are normalised away, so one entry covers both spellings.
export const isHostAllowed = (hostname: string, allowedHosts?: readonly string[]): boolean => {
    if (allowedHosts === undefined || allowedHosts.length === 0) return false;

    const host = hostname
        .trim()
        .toLowerCase()
        .replace(/^\[(.*)\]$/, '$1')
        .replace(/\.$/, '');

    if (host.length === 0) return false;

    for (const raw of allowedHosts) {
        const entry = raw
            .trim()
            .toLowerCase()
            .replace(/^\[(.*)\]$/, '$1')
            .replace(/\.$/, '');

        if (entry.length === 0) continue;

        if (entry.startsWith('*.')) {
            const suffix = entry.slice(2);

            // A child of the suffix, never the suffix itself (see the rule above).
            if (host.length > suffix.length + 1 && host.endsWith(`.${suffix}`)) return true;
            continue;
        }

        if (entry.startsWith('.')) {
            // A leading-dot entry is the DNS idiom for "this domain and everything
            // under it", so it DOES take the apex — the one place it may.
            const suffix = entry.slice(1);

            if (host === suffix || host.endsWith(`.${suffix}`)) return true;
            continue;
        }

        if (host === entry) return true;
    }

    return false;
};

// ---------------------------------------------------------------------------
// The top-level URL posture — one rule, two doors (2026-11-29 browser-instance task)
// ---------------------------------------------------------------------------

export type PageUrlGateOptions = {
    // WHO is asking. The rule is shared with the capture path and the sentence has to
    // name the door the caller actually used (`screenshot` for a render, `browser` for an
    // instance start/navigate), because a model corrects itself only when the sentence
    // tells it which tool to fix.
    label: string;
    allowPrivateHosts?: boolean;
    allowedHosts?: readonly string[];
    // The resolver FACTORY, not a resolved lookup: ./index builds one per harness and
    // hands the same one to the engine and to the instance launcher, so a host is
    // resolved once and cannot be answered differently by two doors.
    resolve: () => Promise<DnsLookup | undefined>;
};

// The §6 posture applied to the TOP-LEVEL url, before a browser is paid for, and before
// a navigation is asked to do the refusing. The route gate will refuse the same request
// again on the way in; the point of running it here is the ANSWER — Chromium reports a
// blocked navigation as `net::ERR_FAILED`, which names neither the rule nor the
// `allowedHosts` escape hatch (spec §10 criteria 5 and 6 are about the answer).
//
// THE SAME ORDER as the capture path, deliberately: `isHostAllowed` FIRST (an explicitly
// allowed host is allowed whether or not it is private), then the address-FORM check,
// then the resolved-address check. `safeFetchUrl` composes the last two but knows
// nothing about `allowedHosts`, so calling it here would refuse a host §6 says the
// operator may allow.
//
// Returns the NORMALIZED url (`fetchableUrl`'s shape: absolute http(s), no userinfo, at
// most 2,048 characters) so what the caller navigates to is byte-for-byte what the gate
// judged.
export const gatePageUrl = async (
    url: unknown,
    options: PageUrlGateOptions
): Promise<string> => {
    const { label, allowPrivateHosts, allowedHosts } = options;

    const normalized = fetchableUrl(url);

    if (normalized === undefined) {
        throw new HarnessError(`${label} "url" must be an absolute http(s) URL without credentials.`);
    }

    let hostname = '';

    try {
        hostname = new URL(normalized as string).hostname;
    } catch {
        throw new HarnessError(`${label} "url" must be an absolute http(s) URL without credentials.`);
    }

    if (allowPrivateHosts !== true && !isHostAllowed(hostname, allowedHosts)) {
        if (isPrivateHost(hostname)) {
            throw new HarnessError(
                `${label} refuses a private or loopback URL; allow the host with the harness \`browser.allowedHosts\` option.`
            );
        }

        const verdict = await resolvePublicHost(hostname, await options.resolve());

        if (verdict.blocked) {
            throw new HarnessError(
                `${label} refuses a URL whose address resolves to a private network; allow the host with the harness \`browser.allowedHosts\` option.`
            );
        }
    }

    return normalized as string;
};

// ---------------------------------------------------------------------------
// The route gate (§6)
// ---------------------------------------------------------------------------

// The gate's answer. `reason` is kept because the CALLER turns it into the failure
// sentence when the abort was the top-level navigation — without it, a private URL
// fails as Chromium's `net::ERR_FAILED`, which names neither the rule nor the
// `allowedHosts` escape hatch (spec §10 criteria 5 and 6 are about the ANSWER, not
// only the block).
export type ScreenshotRouteDecision =
    | { action: 'continue' }
    | { action: 'abort'; reason: string };

export type ScreenshotRouteGateOptions = {
    // Which source mode the capture is in: `file:` subresources are legal ONLY in
    // `file` mode, because `url` and `html` pages have no reason to read the disk.
    mode: ScreenshotResolvedRequest['source']['mode'];
    // The directory `file:` requests must stay inside (`dirname(file)`).
    fileDirectory?: string;
    allowPrivateHosts?: boolean;
    allowedHosts?: readonly string[];
    // The resolver for the second gate. Omit it and the address-FORM check is all
    // there is (`resolvePublicHost`'s documented F16 state — say so, never imply more).
    resolve?: DnsLookup;
    // WHO is asking, for the refusal wording only. Default `screenshot`, so every existing
    // capture sentence stays byte-identical. The live instance passes `browser`: a model
    // holding the `browser` tool must not be told the refusal is a `screenshot` decision.
    label?: string;
};

// The four reasons are FUNCTIONS of the label for the same reason the gate takes one: the
// SAME rule sentences reach two model-facing doors. The default branch reproduces the
// pre-existing `screenshot` text exactly — `route-gate.test.ts` pins those literals — while
// `browser` gets a sentence naming the tool the caller actually used.
const privateHostReason = (label: string): string =>
    `the address is private or loopback, which ${label} refuses unless the host is in \`allowedHosts\``;
const resolvedPrivateReason = (label: string): string =>
    `the name resolves to a private or loopback address, which ${label} refuses unless the host is in \`allowedHosts\``;
const fileScopeReason = (label: string): string =>
    label === 'screenshot'
        ? "a file: request left the captured file's own directory"
        : `a file: request left the active file's own directory`;
const schemeReason = (label: string): string =>
    label === 'screenshot'
        ? 'the request scheme is not allowed for a screenshot'
        : `the request scheme is not allowed for ${label}`;

// The live wrapper's own refusal: a `file:` request while a file grant is active, but from
// a frame that is not itself an in-grant file document. Named here so the launcher and its
// tests share one literal; module-private like the four reasons above (model-facing prose).
const LIVE_FILE_FRAME_REASON = 'a file: request did not come from the active file document';

// PATH-AWARE containment, not a string prefix: `path.relative` is the one comparison that
// keeps `/srv/pages.secret` out of `/srv/pages` and a Windows `C:\pages2` out of `C:\pages`.
// Exported because the gate's symlink rules deserve a direct offline pin; it answers whether
// `target` is `directory` itself or lies below it.
export const isPathInside = async (directory: string, target: string): Promise<boolean> => {
    const path = await loadPathModule();
    const relative = path.relative(directory, target);

    // `''` is the directory itself. `..` and `../x` are outside. An ABSOLUTE answer is a
    // different drive on Windows, which is outside by construction.
    return (
        relative === '' ||
        (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
    );
};

// The gate for ONE capture.
//
// WHY A CLOSURE AND NOT A PURE FUNCTION: three per-capture caches are load-bearing.
//   - `verdicts` — one DNS answer per host per capture. Subresource fan-out is dozens
//     of requests to the same handful of hosts, and re-resolving each one both costs a
//     round-trip and lets a round-robin DNS name reach a different address mid-capture.
//   - `fileBoundary` — the `file:` containment boundary, resolved once: the lexical URL
//     prefix the navigation URL was built from AND the real directory on disk. Both need
//     dynamic `node:url`/`node:fs` imports.
//   - `fileVerdicts` — one REAL-PATH answer per requested file URL. A page can ask for
//     the same stylesheet twice, and two `realpath` syscalls for one answer would be waste;
//     a failed stat is cached too, because this capture's answer is "refuse" either way.
// Everything else is the pure `isHostAllowed` / `isPrivateHost` pair, so the tests can
// drive those directly and this function only sequences them.
//
// The gate is ASYNC, and Playwright awaits the handler, so a slow resolver holds the
// request rather than racing it. Fail-open is `resolvePublicHost`'s contract: a
// resolver that throws, hangs, or is absent is never a private verdict. File containment
// is the opposite: every filesystem answer it cannot get is a REFUSAL (see `decideFile`).
export const createScreenshotRouteGate = (
    options: ScreenshotRouteGateOptions
): ((url: string) => Promise<ScreenshotRouteDecision>) => {
    const { mode, fileDirectory, allowPrivateHosts, allowedHosts, resolve } = options;
    const label = options.label ?? 'screenshot';

    const verdicts = new Map<string, Promise<ScreenshotRouteDecision>>();

    // The two faces of the `file:` containment boundary:
    //   - `prefix` is the URL spelling of the LOGICAL directory, which keeps a hand-written
    //     subresource whose percent-encoding disagrees with `pathToFileURL` failing CLOSED
    //     (an abort, never an accidental disk read) — the behaviour this gate has always
    //     had, and the reason `file:///srv/pages%2Fstyle.css` is refused below.
    //   - `real` is `realpath(directory)`: the canonical directory every requested path is
    //     compared against after the filesystem has resolved its own symlinks.
    type FileBoundary = { prefix: string; real: string };

    let fileBoundary: Promise<FileBoundary | undefined> | undefined;

    const resolveFileBoundary = (): Promise<FileBoundary | undefined> => {
        if (fileBoundary !== undefined) return fileBoundary;

        fileBoundary = (async () => {
            if (fileDirectory === undefined) return undefined;

            const [url, path, fileSystem] = await Promise.all([
                loadUrlModule(),
                loadPathModule(),
                loadFileSystemModule(label)
            ]);
            const href = url.pathToFileURL(fileDirectory).href;

            return {
                prefix: href.endsWith('/') ? href : `${href}/`,
                // The grant is resolved ONCE: a directory that is itself reached through a
                // symlink compares by where it really is, not by the spelling the caller used.
                real: path.resolve(await fileSystem.realpath(fileDirectory))
            };
        })().catch(() => undefined);

        return fileBoundary;
    };

    // A refused subresource must not leak a host error message, and a filesystem failure is
    // not a reason to read the file anyway: every branch that cannot PROVE containment
    // answers with the same model-facing sentence the prefix check uses.
    const fileScopeAbort = (): ScreenshotRouteDecision => ({ action: 'abort', reason: fileScopeReason(label) });

    // Per-file-URL verdicts (see the cache note above).
    const fileVerdicts = new Map<string, Promise<ScreenshotRouteDecision>>();

    // THE `file:` CONTAINMENT RULE (R2/T8). Two checks, in this order:
    //   1. the lexical URL prefix — the historical rule, which keeps encoded spellings that
    //      disagree with `pathToFileURL` refused instead of silently decoding into a path;
    //   2. the REAL PATH — `fileURLToPath(request)` then `realpath`, compared against
    //      `realpath(granted directory)` with path-aware containment. This is what closes
    //      the symlink escape: `link.css -> ../outside/secret.css` has a perfectly innocent
    //      URL inside the grant, and only the filesystem can say where it really points.
    //      An in-grant symlink whose target stays inside remains legal (an internal link is
    //      still a file the granted page may read); one that escapes is refused.
    const decideFile = (url: string): Promise<ScreenshotRouteDecision> => {
        const cached = fileVerdicts.get(url);
        if (cached !== undefined) return cached;

        const verdict = (async (): Promise<ScreenshotRouteDecision> => {
            const boundary = await resolveFileBoundary();

            if (boundary === undefined) return fileScopeAbort();

            if (!url.startsWith(boundary.prefix)) return fileScopeAbort();

            try {
                const [urlModule, path, fileSystem] = await Promise.all([
                    loadUrlModule(),
                    loadPathModule(),
                    loadFileSystemModule(label)
                ]);
                // `fileURLToPath` is the URL parser's own decoding; a host-carrying or
                // malformed `file:` URL throws and reaches the refusal below. `realpath`
                // then resolves every symlink on the way to the entry.
                const target = path.resolve(urlModule.fileURLToPath(url));
                const targetReal = path.resolve(await fileSystem.realpath(target));

                return (await isPathInside(boundary.real, targetReal)) ? { action: 'continue' } : fileScopeAbort();
            } catch {
                // A missing target, an unreadable directory, a `file:` URL the runtime cannot
                // spell as a path: containment is unproven, so the request is refused with
                // the actionable file-scope sentence rather than a host error.
                return fileScopeAbort();
            }
        })();

        fileVerdicts.set(url, verdict);

        return verdict;
    };

    const decideHttp = async (hostname: string): Promise<ScreenshotRouteDecision> => {
        // The allowlist outranks the posture: an explicitly allowed host is allowed
        // whether or not it is private (§6: "A private host must match the allowlist").
        if (isHostAllowed(hostname, allowedHosts)) return { action: 'continue' };
        if (allowPrivateHosts === true) return { action: 'continue' };

        if (isPrivateHost(hostname)) return { action: 'abort', reason: privateHostReason(label) };

        const resolver = resolve;
        if (resolver === undefined) return { action: 'continue' };

        const verdict = await resolvePublicHost(hostname, resolver);

        return verdict.blocked ? { action: 'abort', reason: resolvedPrivateReason(label) } : { action: 'continue' };
    };

    return (url: string): Promise<ScreenshotRouteDecision> => {
        const schemeIndex = url.indexOf(':');

        if (schemeIndex <= 0) {
            return Promise.resolve({ action: 'abort', reason: schemeReason(label) });
        }

        const scheme = url.slice(0, schemeIndex).toLowerCase();

        // Page-internal schemes carry no network or disk reach at all: `about:` is the
        // blank document, and `data:`/`blob:` are bytes the page already holds. They
        // are allowed unconditionally, and MUST be: refusing `data:` would break most
        // real pages while adding nothing to the surface (an inline byte string cannot
        // reach the network).
        if (scheme === 'about' || scheme === 'data' || scheme === 'blob') {
            return Promise.resolve({ action: 'continue' });
        }

        if (scheme === 'file') {
            if (mode !== 'file') return Promise.resolve({ action: 'abort', reason: schemeReason(label) });

            // No boundary means no containment claim, so the narrower answer is to
            // refuse rather than to trust the page's own file paths.
            return decideFile(url);
        }

        if (scheme !== 'http' && scheme !== 'https') {
            // ws/wss, ftp, chrome-extension, and everything else: a one-shot render
            // has no use for them, and every extra scheme is a channel the operator
            // did not consider (§6: "abort every other scheme").
            return Promise.resolve({ action: 'abort', reason: schemeReason(label) });
        }

        let hostname: string;

        try {
            hostname = new URL(url).hostname;
        } catch {
            return Promise.resolve({ action: 'abort', reason: schemeReason(label) });
        }

        const cached = verdicts.get(hostname);
        if (cached !== undefined) return cached;

        const verdict = decideHttp(hostname);
        verdicts.set(hostname, verdict);

        return verdict;
    };
};

// ---------------------------------------------------------------------------
// The browser pool (§5)
// ---------------------------------------------------------------------------

// One browser per LAUNCH CONFIGURATION, process-wide, so two harnesses in one process
// do not each start a Chromium. The key is the whole launch identity: an `endpoint`,
// an `executablePath`, and a headed/headless posture are three different browsers, and
// sharing across them would hand one harness the other's binary.
export const launchKeyFor = (configuration: BrowserToolConfiguration): string =>
    JSON.stringify([
        configuration.endpoint ?? '',
        configuration.executablePath ?? '',
        configuration.headless !== false
    ]);

export type BrowserLease = {
    browser: PlaywrightBrowserLike;
    // Idempotent, and MUST be called: an unreleased lease holds a concurrency slot
    // forever and the idle close never arms.
    release: () => void;
};

export type BrowserPoolAcquireOptions = {
    maxConcurrency?: number;
    idleTimeoutMs?: number;
};

export type BrowserPool = {
    acquire(
        key: string,
        launch: (module: PlaywrightModuleLike) => Promise<PlaywrightBrowserLike>,
        options?: BrowserPoolAcquireOptions
    ): Promise<BrowserLease>;
    closeAll(): Promise<void>;
    // Pooled browsers, for a host that wants to assert it is not leaking one. Registered
    // ENTRIES, so an entry whose launch REJECTED is counted until its idle close reaps it
    // (a failed launch releases the slot and arms the idle timer with no browser on the
    // entry) — i.e. `size()` is never below the number of live browsers, and can be one
    // above it for a key that just failed to start, for the length of `idleTimeoutMs`.
    size(): number;
};

type PoolEntry = {
    key: string;
    launch: (module: PlaywrightModuleLike) => Promise<PlaywrightBrowserLike>;
    opening?: Promise<PlaywrightBrowserLike>;
    browser?: PlaywrightBrowserLike;
    active: number;
    // FIXED by the first acquirer of this ENTRY. Two harnesses that share a launch key
    // share a browser, and a browser has no meaningful per-owner concurrency limit, so the
    // first posture to open an entry decides ITS cap and a later harness with a different
    // number gets the shared browser plus its own queue semantics on top. It is a PER-ENTRY
    // cap, not a per-key one: when the entry drops (an idle close, a `disconnected` event),
    // the entry that re-opens the key is the first acquirer of the NEW one and re-fixes the
    // cap from ITS own options. A waiter that `dropEntry` woke can therefore take a slot on
    // the new entry while a holder of the dead one is still running, transiently exceeding
    // the per-key number by the difference — bounded, self-closing, and the one pool
    // behaviour a caller can otherwise misread as a bug.
    limit: number;
    idleTimeoutMs: number;
    waiters: Array<() => void>;
    idleTimer?: ReturnType<typeof setTimeout>;
    closed: boolean;
};

// The slot reservation is synchronous, which is the whole point of `drain`: JS gives
// no atomic check-and-set, so the increment happens BEFORE the waiter is woken and two
// acquirers can never both pass the cap.
const drainEntry = (entry: PoolEntry): void => {
    while (entry.waiters.length > 0 && entry.active < entry.limit) {
        entry.active += 1;
        entry.waiters.shift()?.();
    }
};

const unrefTimer = (timer: ReturnType<typeof setTimeout>): void => {
    // `unref` is a Node timer; a runtime without it (a browser bundle) simply keeps
    // the behaviour it had before, and an idle browser is not a thing there anyway.
    const candidate = timer as unknown as { unref?: () => void };

    if (typeof candidate.unref === 'function') candidate.unref();
};

// The pool factory. `loadModule` is injectable so the lifecycle (launch once, share
// across harnesses, close on idle, retry after a launch failure) is testable against a
// fake Chromium without importing anything.
export const createBrowserPool = (options: {
    loadModule?: () => Promise<PlaywrightModuleLike>;
    maxConcurrency?: number;
    idleTimeoutMs?: number;
} = {}): BrowserPool => {
    const loadModule = options.loadModule ?? loadPlaywrightModule;
    const defaultLimit = Math.max(1, options.maxConcurrency ?? DEFAULT_BROWSER_MAX_CONCURRENCY);
    const defaultIdle = Math.max(
        0,
        options.idleTimeoutMs ?? DEFAULT_BROWSER_IDLE_TIMEOUT_MS
    );

    const entries = new Map<string, PoolEntry>();

    const dropEntry = (entry: PoolEntry): void => {
        entry.closed = true;
        entry.browser = undefined;
        entry.opening = undefined;

        if (entry.idleTimer !== undefined) {
            clearTimeout(entry.idleTimer);
            entry.idleTimer = undefined;
        }

        if (entries.get(entry.key) === entry) entries.delete(entry.key);

        // Whatever was queued for a browser that no longer exists gets its slot back. Each
        // waiter then re-enters `acquire`'s loop (it checks `closed` when it wakes) and
        // re-opens the key through a FRESH entry — opening one into THIS entry would leave
        // the new browser outside `entries`, where neither `armIdleClose` nor `closeAll`
        // could ever reach it.
        while (entry.waiters.length > 0) {
            entry.active = Math.max(0, entry.active - 1);
            entry.waiters.shift()?.();
        }
    };

    const closeEntry = async (entry: PoolEntry): Promise<void> => {
        const browser = entry.browser;

        dropEntry(entry);

        // Nothing is open YET. A launch may still be in flight on this entry, and the pairing
        // lives in `openBrowser`: that launch re-checks `entry.closed` when it resolves,
        // closes the browser it just made, and fails its acquire with "screenshot is closing".
        // Awaiting `entry.opening` HERE instead would make every `closeAll()` block on a
        // launch it has no use for, and an idle close wait for a browser it will never hand
        // to anybody.
        if (browser === undefined) return;

        try {
            await browser.close();
        } catch {
            // An idle close cannot fail the process: the browser is gone or already
            // closing, and nothing was waiting on it.
        }
    };

    const armIdleClose = (entry: PoolEntry): void => {
        if (entry.closed || entry.idleTimeoutMs <= 0 || entry.idleTimer !== undefined) return;

        entry.idleTimer = setTimeout(() => {
            entry.idleTimer = undefined;
            void closeEntry(entry);
        }, entry.idleTimeoutMs);

        unrefTimer(entry.idleTimer);
    };

    // Opens (or reuses) the browser behind an entry. A launch failure is NOT memoized:
    // a host that starts Chromium between two calls should succeed on the second, so
    // the rejected `opening` is cleared for a retry.
    const openBrowser = (entry: PoolEntry): Promise<PlaywrightBrowserLike> => {
        if (entry.browser !== undefined) return Promise.resolve(entry.browser);
        if (entry.opening !== undefined) return entry.opening;

        const opening = (async () => {
            const module = await loadModule();
            const browser = await entry.launch(module);

            // THE CLOSE RACE, LAUNCH SIDE. `closeEntry` returns early while a launch is
            // still in flight (`entry.browser` is undefined, so there is nothing to close),
            // and `dropEntry` has already removed the entry from `entries` — so the browser
            // that resolves NOW would be parked on a dead entry forever: `armIdleClose` bails
            // on `entry.closed`, `closeAll()` walks a map it is no longer in, and a Chromium
            // outlives `closeScreenshotBrowsers()` with `pool.size()` at 0. Re-checking here
            // is the only place that can still reach it, so the just-launched browser is
            // closed and the caller is told to retry against a pool that is not closing.
            if (entry.closed) {
                try {
                    await browser.close();
                } catch {
                    // The local convention (see `closeEntry`): a browser that refuses to
                    // close while the pool is shutting down is already gone, and the caller
                    // is failing anyway.
                }

                throw new HarnessError('screenshot is closing; retry the capture.');
            }

            entry.browser = browser;

            // A browser that dies under us (a CLI killed it, a CDP peer closed) must
            // not stay in the pool: the next capture would fail against a corpse.
            browser.on?.('disconnected', () => {
                if (entries.get(entry.key) === entry) dropEntry(entry);
            });

            return browser;
        })();

        entry.opening = opening;

        opening.catch(() => {
            if (entry.opening === opening) entry.opening = undefined;
        });

        return opening;
    };

    return {
        acquire: async (key, launch, acquireOptions) => {
            // THE DROP RACE. A browser can die (or be idle-closed) while this acquire is
            // queued, and `dropEntry` then deletes the entry and wakes every waiter. A
            // waiter that opened a browser INTO that dropped entry produced an orphan: the
            // new browser was never in `entries`, so `armIdleClose` bailed on
            // `entry.closed` and `closeAll()` walked a map it was not in — a Chromium that
            // survived `closeScreenshotBrowsers()`. So the slot step is a LOOP: a woken
            // waiter whose entry was dropped takes no slot on it (see below) and re-queues
            // against whatever owns the key now, which is the single-flight discipline the
            // pool already has — the entry is published in `entries` and its `opening` is
            // published before the first `await`, so exactly one acquirer creates a key and
            // the rest join its launch.
            for (;;) {
                let entry = entries.get(key);

                // `entry.closed` is defensive: `dropEntry` removes the entry it owns, so a
                // closed entry is normally not reachable through the map at all.
                if (entry === undefined || entry.closed) {
                    entry = {
                        key,
                        launch,
                        active: 0,
                        // The per-entry cap `PoolEntry.limit` documents: this acquirer is the
                        // first to open THIS entry, so it fixes the number — including after a
                        // drop, where the entry re-opening the key is a new one and a later
                        // harness's `maxConcurrency` may differ from the dead entry's.
                        limit: Math.max(1, acquireOptions?.maxConcurrency ?? defaultLimit),
                        idleTimeoutMs: Math.max(
                            0,
                            acquireOptions?.idleTimeoutMs ?? defaultIdle
                        ),
                        waiters: [],
                        closed: false
                    };
                    entries.set(key, entry);
                }

                if (entry.active < entry.limit) {
                    entry.active += 1;
                } else {
                    // `drainEntry` reserves the slot before resolving, so nothing to do here.
                    await new Promise<void>((resolve) => {
                        entry?.waiters.push(resolve);
                    });

                    // Woken by `dropEntry` rather than by `drainEntry`: it decrements
                    // `active` for every waiter it wakes, so this acquire owns no slot on
                    // the dead entry and must not hand one back. Retry against the key.
                    if (entry.closed) continue;
                }

                if (entry.idleTimer !== undefined) {
                    clearTimeout(entry.idleTimer);
                    entry.idleTimer = undefined;
                }

                let released = false;

                const release = (): void => {
                    if (released) return;
                    released = true;

                    entry.active = Math.max(0, entry.active - 1);
                    drainEntry(entry);

                    if (entry.active === 0) armIdleClose(entry);
                };

                try {
                    const browser = await openBrowser(entry);

                    return { browser, release };
                } catch (error) {
                    release();
                    throw error;
                }
            }
        },

        closeAll: async () => {
            // THE CLOSE RACE, SHUTDOWN SIDE. `dropEntry` wakes every queued waiter BEFORE
            // the `browser.close()` awaits below complete, and an already-fixed acquire loop
            // re-opens the key through a FRESH entry while this call is still awaiting. A
            // whole-map `entries.clear()` here evicted that fresh entry unclosed: its
            // `closed` stays false, so it self-closes only after its own idle timeout — a
            // Chromium that outlives `closeScreenshotBrowsers()`, and the next acquire for
            // the key then starts a SECOND live browser beside it. So: close the snapshot,
            // then delete only the snapshot entries this call still owns. A browser a
            // concurrent capture creates during this call is allowed to outlive this one
            // close (no global latch); the invariant is that every registered browser stays
            // reachable and closable, which the next `closeAll()` or its idle timer honours.
            const snapshot = [...entries.values()];

            await Promise.all(snapshot.map((entry) => closeEntry(entry)));

            for (const entry of snapshot) {
                // Ownership check, not `delete(key)` blind: an entry this call replaced (the
                // woken waiter re-opened the key) belongs to the NEXT close, not this one.
                if (entries.get(entry.key) === entry) entries.delete(entry.key);
            }
        },

        size: () => entries.size
    };
};

// The process-level pool every harness without an injected one shares (§5). Kept in
// module scope deliberately: a browser is a machine resource, not a harness resource.
const sharedBrowserPool = createBrowserPool();

// Closes every pooled browser. Exported for tests and for CLI hosts that must exit
// promptly — the idle timer is `unref()`ed, so a pooled browser never holds the
// process open, but a host that wants its Chromium gone NOW needs this door.
export const closeScreenshotBrowsers = async (): Promise<void> => {
    await sharedBrowserPool.closeAll();
};

// ---------------------------------------------------------------------------
// The `<base>` injection (§5 step 4)
// ---------------------------------------------------------------------------

// True when the document already declares its own base. A document-level `<base>`
// that the page wrote is the page's intent, and overriding it would silently rewrite
// every relative URL the author chose; §5 therefore says "inject when the document has
// no `<base>`". The scan is deliberately lexical (no DOM): the string has no document
// yet — that is the whole reason we are setting it.
export const hasBaseHref = (html: string): boolean => /<base[\s>\/]/i.test(html);

// Injects `<base href="...">` as the FIRST element of `<head>`, or right after `<html>`,
// or at the very front. It has to be first: a `<base` that appears after the first
// relative subresource does not affect it, and `page.setContent` starts loading
// subresources as soon as the parser reaches them.
//
// The href is attribute-escaped so a `"` in the configured baseUrl cannot close the
// attribute and smuggle markup into the head — the baseUrl is host configuration, but
// it arrives through the same door as model arguments.
export const injectBaseHref = (html: string, baseUrl: string): string => {
    if (hasBaseHref(html)) return html;

    const tag = `<base href="${baseUrl.replace(/"/gu, '&quot;')}">`;

    // The whole OPENING TAG is the match (`[^>]*>`), so the insertion point is one
    // clean offset — an attribute-bearing `<head lang="x">` lands after the `>`, which a
    // `/<head[\s>]/` match would have put in the middle of the tag.
    const head = /<head\b[^>]*>/i.exec(html);

    if (head !== null) {
        const at = head.index + head[0].length;

        return `${html.slice(0, at)}${tag}${html.slice(at)}`;
    }

    const htmlTag = /<html\b[^>]*>/i.exec(html);

    if (htmlTag !== null) {
        // No `<head>` at all: HTML5's "before head" insertion mode creates one when it
        // meets `<base>`, so placing the tag just after `<html ...>` is the spec
        // equivalent of putting it in the head, not an approximation of it.
        const at = htmlTag.index + htmlTag[0].length;

        return `${html.slice(0, at)}${tag}${html.slice(at)}`;
    }

    // A fragment with no document element: the parser auto-creates html/head, and a
    // leading `<base>` is what the "before html" path produces.
    return `${tag}${html}`;
};

// ---------------------------------------------------------------------------
// The capture-from-page path — ONE implementation, TWO callers
// ---------------------------------------------------------------------------
//
// WHY THIS IS FACTORED OUT (2026-11-29 browser-instance task, R4). A live `browser`
// instance captures the page it ALREADY has: no pool, no navigation, no fresh context.
// Everything AFTER the navigation — the §5 waits, the geometry read, the three capture
// geometries, the band-geometry verification, and the resized-viewport fallback — is
// identical for that page and for a one-shot render, and the live capture must be
// pixel-honest about the same things. Duplicating it would mean two ladders to keep
// honest (and a fix to the clip caveat in one of them). So:
//
//   - the one-shot engine (./playwright.ts `createPlaywrightEngine.open`) binds these
//     to its pool page;
//   - the live instance handle (./playwright.ts `createPlaywrightInstanceLauncher`)
//     binds these to the page its instance owns;
//   - neither owns the §7 ladder itself: that stays in ./fit.ts, driven by the caller.
//
// WHAT THE CALLER SUPPLIES, and why each part is a callback rather than a value:
//   - `aborted` — the pool path merges a per-call watchdog with the caller's signal, and
//     a live instance has only the caller's signal. The band fallback asks this BEFORE
//     retrying (a cancelled call must not spend a second capture), so it has to be a
//     live verdict, not a snapshot.
//   - `signal`  — the signal an in-flight WAIT (the settle delay) races. Absent means
//     nothing can interrupt the wait, which is the pool path's `delayMs: 0` case and a
//     live capture with no caller signal.
//   - `fail`    — the one-sentence failure factory. A one-shot render and a live
//     instance report different things ("screenshot could not render the page" vs
//     "screenshot could not capture browser-1"), so the caller owns the wording; the
//     shared code only ever calls it with the detail that made the step fail.
//
// Cross-references:
//   - ./fit.ts            — `fitScreenshot` drives these two functions rung by rung
//   - ./index.ts          — the attachment pipeline both paths end in
//   - ./instances.ts      — the live registry that calls the handle's `capture`

// The waits of §5 step 6, as one page function: fonts settled, and every image the
// document holds decoded. Without it a capture races font loading and produces an
// image of the fallback metrics, which is a different page from the one the caller
// asked to see. Everything is wrapped so a page with a hung image still captures —
// the render is the deliverable, and `delayMs` is the operator's own settle margin.
const SETTLEMENT_SCRIPT = `
(async () => {
    const settle = (promise, limit) => Promise.race([
        Promise.resolve(promise).catch(() => undefined),
        new Promise((resolve) => setTimeout(resolve, limit)),
    ]);

    if (document.fonts && document.fonts.ready) await settle(document.fonts.ready, 2000);

    const images = Array.prototype.slice.call(document.images || []);
    await settle(Promise.all(images.map((image) => (image.decode ? settle(image.decode(), 1000) : undefined))), 3000);

    return true;
})()
`;

// The geometry of the document, in CSS pixels (§5 "measure
// document.documentElement.scrollHeight/scrollWidth"). `body` is folded in because a
// document without an explicit height reports its content height there in quirks mode,
// and a short read here would silently crop the bottom of the page instead of tiling it.
const GEOMETRY_SCRIPT = `
(() => {
    const root = document.documentElement;
    const body = document.body;
    const width = Math.max(root ? root.scrollWidth : 0, body ? body.scrollWidth : 0, root ? root.clientWidth : 0);
    const height = Math.max(root ? root.scrollHeight : 0, body ? body.scrollHeight : 0, root ? root.clientHeight : 0);

    return { width, height };
})()
`;

export type PageCaptureBindings = {
    // The page the capture runs on. Bound once the caller has one: the shared code
    // never navigates, so a caller that binds a dead page gets the mapped failure.
    page: PlaywrightPageLike;
    // The CONTEXT's viewport and DPR. The `css` scale rung and the band-geometry
    // expectation both depend on the DPR the context actually renders at.
    viewport: { width: number; height: number; deviceScaleFactor: number };
    // The ceiling of every wait and of the settle delay, as Playwright's own `timeout`
    // option and as the bound of the abortable timer.
    timeoutMs: number;
    // The UNTILED rung's geometry: the whole document when true, the viewport when
    // false. A band rung ignores it (its `clip` decides).
    fullPage: boolean;
    aborted: () => boolean;
    // THE CALLER'S VERDICT ALONE (R5, 2026-11-30 diagnostics pass), deliberately distinct from
    // `aborted`: the one-shot engine merges the caller's signal and the per-call watchdog into
    // one controller, so `aborted()` is true for BOTH, and the selector wait needs to tell them
    // apart — a cancelled call must keep its cancelled sentence, while a watchdog that closed
    // the context under the wait is exactly the selector's deadline. The live bindings have no
    // watchdog, so there the two predicates coincide.
    //
    // Optional so a hand-written binding keeps compiling; when omitted, `settlePage` treats
    // ANY abort as the caller's (the conservative reading: never mislabel a cancellation as a
    // selector timeout). Both real construction sites pass it explicitly.
    callerAborted?: () => boolean;
    signal?: AbortSignal;
    fail: (detail?: string) => HarnessError;
};

export type PageCapturer = {
    measure(): Promise<{ width: number; height: number }>;
    capture(spec: ScreenshotCaptureSpec): Promise<ScreenshotCapturedImage>;
};

// Playwright's own deadline is the ONE error it labels: `name === 'TimeoutError'`. The NAME is
// the stable field, so a selector timeout is recognised without parsing the `Call log` / locator
// dump the message carries (R5 forbids that brittle route). Covers a real Playwright error and a
// host wrapper that preserved the name.
const isPlaywrightTimeout = (error: unknown): boolean =>
    error instanceof Error && error.name === 'TimeoutError';

// The agreed R5 sentence: ONE line naming the argument, the selector the caller wrote, and the
// deadline that expired. `JSON.stringify` quotes and escapes the selector safely, so a selector
// containing quotes cannot make the sentence lie about where it ends.
const selectorWaitTimeout = (selector: string, timeoutMs: number): HarnessError =>
    new HarnessError(
        `screenshot "waitForSelector" never matched ${JSON.stringify(selector)} within ${timeoutMs} ms.`
    );

// The §5 step-6 waits, on any page: an optional selector to appear, the settlement
// script, and the abortable settle delay. `delayMs` of 0 (or absent) skips the timer
// entirely, which is what a live capture with no `delayMs` argument costs.
export const settlePage = async (
    bindings: PageCaptureBindings,
    waits: { waitForSelector?: string; delayMs?: number }
): Promise<void> => {
    const { page, timeoutMs, fail } = bindings;

    if (waits.waitForSelector !== undefined) {
        if (page.waitForSelector === undefined) {
            throw new HarnessError(
                'screenshot "waitForSelector" needs a browser build with `page.waitForSelector`.'
            );
        }

        // `attached`, not the library default `visible`: a hidden element the
        // caller is waiting to appear in the DOM is still a render point, and
        // refusing an opacity-0 skeleton would be a surprising failure for an
        // argument whose only job is "wait until the app has painted".
        //
        // ONLY this wait is wrapped (R5): the verdicts below are the selector's own, and
        // each has a different remedy. Everything before/after keeps the generic mapping.
        try {
            await page.waitForSelector(waits.waitForSelector, {
                state: 'attached',
                timeout: timeoutMs
            });
        } catch (error) {
            // (1) THE CALLER FIRST. The one-shot engine links the caller's signal and its
            //     watchdog into ONE controller, so this check must use the distinct
            //     `callerAborted` predicate: a cancelled call keeps `fail()`'s cancelled
            //     sentence and is never told its selector "never matched".
            const callerAborted = bindings.callerAborted ?? bindings.aborted;

            if (callerAborted()) throw fail();

            // (2) Playwright's own deadline. Its name is enough; no message parsing.
            if (isPlaywrightTimeout(error)) {
                throw selectorWaitTimeout(waits.waitForSelector, timeoutMs);
            }

            // (3) THE CALL WATCHDOG. It starts BEFORE navigation, so on a slow load it often
            //     wins the race: it aborts the controller, `abortHandler` closes the context,
            //     and Playwright rejects the pending wait with a closed-target error rather
            //     than `TimeoutError`. Since the caller is not the aborter here (checked above),
            //     the deadline that expired IS this wait's, and the selector sentence is the
            //     honest one. A caller abort earlier in the call is unaffected: it reaches
            //     `fail()` at (1) if it lands during this wait, or the navigation/delay
            //     handlers if it landed before.
            if (bindings.aborted()) {
                throw selectorWaitTimeout(waits.waitForSelector, timeoutMs);
            }

            // (4) A page crash, an invalid selector, a renderer gone: whatever the caller
            //     could not fix with `waitForSelector` wording keeps the existing generic
            //     handling — rethrow, and the caller's own `catch` maps it.
            throw error;
        }
    }

    await page.evaluate(SETTLEMENT_SCRIPT);

    const delayMs = waits.delayMs ?? 0;

    if (delayMs <= 0) return;

    // THE §5 BOUND, applied to the settle margin ("Link `context.signal` and
    // `timeoutMs` to an `AbortController` … the call's hard bound is `timeoutMs`"): the
    // delay is a WAIT, not work, so it must not outlive an abort that already ended this
    // call. A bare timer here kept the call (and its concurrency slot) alive for up to
    // 10 s after the caller cancelled or the watchdog fired — the page and the context
    // were closed, and the sentence still arrived late, or not at all. Racing the same
    // signal means: abort, clear, surface.
    const signal = bindings.signal;

    await new Promise<void>((resolve, reject) => {
        const interrupt = (): void => {
            // A plain Error on purpose: the caller's `catch` maps anything that is not a
            // `HarnessError` through its own `fail()`, which is what turns an abort into
            // the cancellation/timeout sentence rather than a render error.
            reject(new Error('the capture was interrupted during the settle delay'));
        };

        // An abort that landed before the timer existed.
        if (signal !== undefined && signal.aborted) {
            interrupt();

            return;
        }

        let timer: ReturnType<typeof setTimeout>;

        const onAbort = (): void => {
            clearTimeout(timer);
            interrupt();
        };

        timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, delayMs);

        // The delay must not hold the process open on its own either. The assumption
        // behind `unref`: while a browser is connected, Playwright's own driver
        // connection (its socket/pipe to the browser process) keeps the event loop
        // referenced, so an un-refed wait timer cannot let the process exit mid-capture —
        // the idle-close timer in the pool relies on the same fact (see `unrefTimer`).
        unrefTimer(timer);
        signal?.addEventListener('abort', onAbort, { once: true });
    });
};

// One page, bound to the fitter's rung callback: the document geometry and the three
// capture geometries. `measure` is asked only for a `fullPage` request (a viewport
// capture IS the viewport by definition, and skipping the evaluation also skips a
// round-trip into a page that could stall it).
export const createPageCapturer = (bindings: PageCaptureBindings): PageCapturer => {
    const { page, viewport, timeoutMs, fullPage, aborted, fail } = bindings;

    // The viewport to PUT BACK when the band fallback is done resizing: width and height
    // ONLY. `setViewportSize` is documented as a width/height call — the device scale factor
    // is a CONTEXT option, set when the context was created — so a three-field restore would
    // hand the page an argument it never had. The engine's own session posture is the same
    // two fields, which is what `playwright.smoke.test.ts:659` and `route-gate.test.ts:940`
    // pin.
    const restore = { width: viewport.width, height: viewport.height };

    // Measured once per capture pass: the fitter re-encodes the SAME page
    // many times, and a page cannot change height between rungs of one call.
    let measured: { width: number; height: number } | undefined;

    const measure = async (): Promise<{ width: number; height: number }> => {
        if (measured !== undefined) return measured;

        const geometry = (await page.evaluate(GEOMETRY_SCRIPT)) as
            | { width?: number; height?: number }
            | undefined;

        const width = Number.isFinite(geometry?.width)
            ? Math.max(1, Math.ceil(geometry?.width as number))
            : viewport.width;
        const height = Number.isFinite(geometry?.height)
            ? Math.max(1, Math.ceil(geometry?.height as number))
            : viewport.height;

        measured = { width, height };

        return measured;
    };

    // The three geometries one `page.screenshot` call can mean, named instead of
    // inferred from "is a clip present". The two BANDED shapes are the whole
    // subject of §5's clip caveat, and a boolean parameter is what made them
    // confusable: the old fallback asked for `fullPage`, which returns the whole
    // document whatever the viewport is.
    type CaptureGeometry = 'band' | 'viewport' | 'page';

    const screenshotOptions = (
        spec: ScreenshotCaptureSpec,
        geometry: CaptureGeometry
    ): Record<string, unknown> => {
        const base: Record<string, unknown> = {
            type: spec.type,
            scale: spec.scale,
            // §5 step 7. A looping animation makes the image non-deterministic
            // (and a CSS animation mid-flight is a frame nobody chose), and a
            // blinking caret is a pixel the page does not own.
            animations: 'disabled',
            caret: 'hide',
            timeout: timeoutMs
        };

        if (spec.type === 'jpeg' && spec.quality !== undefined) base.quality = spec.quality;

        if (geometry === 'band') {
            // THE PRIMARY BAND METHOD — and the method this build was measured on,
            // which is how §5 wants the chosen method reported:
            //
            //   page.screenshot({ fullPage: true, clip: band, animations:
            //   'disabled', caret: 'hide', scale })
            //
            // With `fullPage`, `clip` is DOCUMENT-RELATIVE and bounds the capture.
            // Measured on Playwright 1.65.1 / chromium_headless_shell-1255 against a
            // 20 000 px page at a 1280×720 viewport: `y: 0` and `y: 10 000` each
            // returned 1280×10 000, and decoding the PNG rows proved each image
            // holds its own band's content (probe: Temp/opencode/clip-probe.ts; the
            // pinned ledger is in ./playwright.smoke.test.ts).
            //
            // The shape it replaces — `clip` WITHOUT `fullPage` — is wrong on this
            // build in two different ways, which is why the geometry check in
            // `capture` below is not optional: band 1 (0..10 000) is silently
            // CLAMPED to the viewport and comes back 1280×720 with no error at all,
            // and band 2 (starting below the viewport) is REFUSED with
            // `Clipped area is either empty or outside the resulting image`.
            base.clip = spec.clip;
            base.fullPage = true;
        } else if (geometry === 'page' && fullPage) {
            // An UNTILED rung: the whole document when the caller asked for a
            // `fullPage` capture, the viewport otherwise. Unchanged behaviour, and
            // the geometry the single-image ladder of §7 runs against.
            base.fullPage = true;
        }
        // `geometry === 'viewport'` adds NO geometry on purpose — see the fallback
        // in `capture`: the resized, scrolled viewport IS the band, and a stray
        // `fullPage` would return the whole document instead of it.

        return base;
    };

    const capture = async (spec: ScreenshotCaptureSpec): Promise<ScreenshotCapturedImage> => {
        const mime = spec.type === 'png' ? 'image/png' : 'image/jpeg';
        const clip = spec.clip;

        // An untiled rung has no band to verify: the request decides between the
        // viewport and the whole document, and the byte ladder is the promise.
        if (clip === undefined) {
            try {
                const data = await page.screenshot(screenshotOptions(spec, 'page'));

                return { data: asBytes(data, spec.type), mime };
            } catch (error) {
                throw fail(error instanceof Error ? error.message : String(error));
            }
        }

        // The pixels THIS rung promised (band size × the rung's effective scale).
        const expected = bandPixelSize(clip, spec.scale, viewport.deviceScaleFactor);

        // Why the primary's outcome is MEASURED rather than trusted: an accepted
        // `clip` can come back with another image's geometry. `bandGeometryMatches`
        // reads the PNG IHDR / JPEG SOF, so a viewport-clamped scrap, a
        // whole-document duplicate, or a Chromium that clamped the band to the end
        // of the document all fall through instead of reaching the transcript.
        let primaryDetail: string | undefined;

        try {
            const data = await page.screenshot(screenshotOptions(spec, 'band'));
            const image: ScreenshotCapturedImage = { data: asBytes(data, spec.type), mime };

            if (bandGeometryMatches(image, expected)) return image;

            const actual = readImageDimensions(image.data);

            primaryDetail = `the clipped capture answered ${
                actual === undefined ? 'unreadable geometry' : `${actual.width}x${actual.height}`
            } for a ${expected.width}x${expected.height} band`;
        } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);

            // An abort ends the call; the context is closing, so retrying through
            // the fallback would only trade one error sentence for another.
            if (aborted()) throw fail(detail);

            primaryDetail = detail;
        }

        // THE FALLBACK BAND METHOD, for a build that refuses or mis-renders a
        // document-relative clip: resize the viewport to the band, scroll to its
        // `y`, capture the viewport with NEITHER `clip` NOR `fullPage`. The viewport
        // is restored in `finally` because the same page stays open for every later
        // rung of the ladder, and a resized viewport would change the layout they
        // (and a re-measurement) see. ./playwright.smoke.test.ts forces this path on
        // a real Chromium to pin that it yields the band, not the page.
        try {
            await page.setViewportSize({ width: clip.width, height: clip.height });
            await page.evaluate(
                (y: number) => {
                    window.scrollTo(0, y);
                },
                clip.y
            );

            const data = await page.screenshot(screenshotOptions(spec, 'viewport'));
            const image: ScreenshotCapturedImage = { data: asBytes(data, spec.type), mime };

            // THE BAND OR NOTHING: a fallback that cannot produce the promised
            // geometry is a fit failure, reported with the fitter's own remedy
            // sentence. Returning it anyway is how band 1 became a 720 px scrap and
            // band 2 a full-page duplicate — overlapping images, silently mislabelled.
            if (!bandGeometryMatches(image, expected)) throw new HarnessError(FIT_FAILURE_MESSAGE);

            return image;
        } catch (error) {
            // The fit failure above is already the right sentence; pass it through
            // rather than re-wrapping it in the generic one.
            if (error instanceof HarnessError) throw error;

            const detail = error instanceof Error ? error.message : String(error);

            if (aborted()) throw fail(detail);

            // The FIRST method's failure is the informative one: it says whether the
            // clip was refused outright or merely produced the wrong picture.
            throw fail(primaryDetail ?? detail);
        } finally {
            await Promise.resolve(page.setViewportSize(restore)).catch(() => undefined);
        }
    };

    return { measure, capture };
};

// ---------------------------------------------------------------------------
// The engine
// ---------------------------------------------------------------------------

// One open page, bound to the fitter's capture callback. `measure` is only called for
// a `fullPage` request (a viewport capture needs no page geometry), and `close` is
// the ONLY way the context, the page, and the concurrency slot are released — so the
// caller MUST reach it in a `finally`.
export type ScreenshotSession = {
    measure(): Promise<{ width: number; height: number }>;
    capture(spec: ScreenshotCaptureSpec): Promise<ScreenshotCapturedImage>;
    close(): Promise<void>;
};

export type ScreenshotEngine = {
    open: (request: ScreenshotResolvedRequest, signal?: AbortSignal) => Promise<ScreenshotSession>;
};

export type PlaywrightEngineOptions = {
    // Default: the process-level shared pool.
    pool?: BrowserPool;
    // Default: `createAddressResolver(configuration.dns)`. ./index passes its own so
    // the top-level URL check and the subresource gate ask ONE resolver.
    resolver?: () => Promise<DnsLookup | undefined>;
};

export const createPlaywrightEngine = (
    configuration: BrowserToolConfiguration,
    options: PlaywrightEngineOptions = {}
): ScreenshotEngine => {
    const pool = options.pool ?? sharedBrowserPool;
    const resolver = options.resolver ?? createAddressResolver(configuration.dns);
    const key = launchKeyFor(configuration);

    // §5's launch modes, and the documented precedence: `endpoint` WINS over
    // `executablePath`, because "connect to the browser this host already owns" is the
    // deliberate posture and launching a second Chromium instead would leak a process.
    //
    // Both rejections are MAPPED here (§5's "the module or a browser cannot be resolved"
    // sentence) because this closure runs inside the pool, above every capture-level
    // handler: an unmapped Playwright error would reach ./index.ts:444-451 as a plain
    // Error and be sliced to 200 characters, which is how the install command used to
    // disappear from the one sentence an operator can act on.
    const launch = async (module: PlaywrightModuleLike): Promise<PlaywrightBrowserLike> => {
        const endpoint = configuration.endpoint;

        if (endpoint !== undefined) {
            try {
                return await module.chromium.connectOverCDP(endpoint);
            } catch (error) {
                throw new HarnessError(endpointConnectMessage(endpoint, error));
            }
        }

        const headless = configuration.headless !== false;

        try {
            return configuration.executablePath !== undefined
                ? await module.chromium.launch({ headless, executablePath: configuration.executablePath })
                : await module.chromium.launch({ headless });
        } catch (error) {
            // A rejected `launch` is the deployment fact §5 names, whatever the exact Playwright
            // wording, so the reader gets the SAME command the missing module gives — plus the
            // browser's own reason, because "the binary is there and cannot start" (a missing
            // shared library, a sandbox refusal, no DISPLAY) needs the diagnosis while the
            // remedy stays the same. The mode that failed is already fixed by the configured
            // posture, so re-stating it would not add a lever to pull.
            throw new HarnessError(launchFailureMessage(error));
        }
    };

    return {
        open: async (request, signal) => {
            // R4: a missing/unreadable/non-regular `file` must fail with the path and the fix
            // BEFORE a pooled browser is acquired. `resolveFileSource` stays pure (the injected
            // `capture` seam may serve virtual files), so this is the real Playwright door.
            if (request.source.mode === 'file') {
                await assertFileSourceReadable('screenshot', request.source.path);
            }

            const lease = await pool.acquire(key, launch, {
                maxConcurrency: configuration.maxConcurrency,
                idleTimeoutMs: configuration.idleTimeoutMs
            });

            let context: PlaywrightContextLike | undefined;
            let page: PlaywrightPageLike | undefined;

            // The hard bound (§5 "Cancellation and bounds"). `timeoutMs` is the call's
            // ceiling; the caller's abort signal is linked in, because a cancelled run
            // should stop paying for a render. Closing the CONTEXT is the cancellation
            // mechanism: Playwright rejects every pending operation on a closed target,
            // which is the only way to interrupt a screenshot the harness cannot preempt.
            const controller = new AbortController();
            const watchdog = setTimeout(() => controller.abort(), request.timeoutMs);

            unrefTimer(watchdog);

            const onCallerAbort = (): void => controller.abort();

            if (signal !== undefined) {
                if (signal.aborted) controller.abort();
                else signal.addEventListener('abort', onCallerAbort, { once: true });
            }

            const abortHandler = (): void => {
                // `Promise.resolve` because `close` is typed `Promise<void> | void` in
                // the structural view: a fake may answer synchronously, and `.catch` on a
                // `void` is a type error rather than a no-op.
                void Promise.resolve(context?.close()).catch(() => undefined);
            };

            controller.signal.addEventListener('abort', abortHandler, { once: true });

            // THE PRE-ABORTED CALLER. A caller whose signal was ALREADY cancelled aborts the
            // controller synchronously ABOVE, before the `abort` listener existed, and an
            // `abort` event never re-fires for a late listener: `abortHandler` above would
            // never run, and with every wait already settled (`delayMs: 0`) the call could
            // navigate, capture, and hand back an image for a call nobody wants. The listener
            // covers the abort that ARRIVES; this covers the one that already did, at the
            // first await point of the capture. Throwing (rather than calling the handler) is
            // what makes it a rejection: the `catch` below closes whatever was open and gives
            // the lease back, and `fail()` is what turns the abort into the cancellation
            // sentence. It also covers an abort that lands DURING `newContext` / `newPage`,
            // when `abortHandler` fired before there was a context to close.
            const bailIfAborted = (): void => {
                if (controller.signal.aborted) throw fail();
            };

            // The first gate refusal of the capture, kept so a navigation that failed
            // because of the gate reports the RULE rather than `net::ERR_FAILED`.
            let blockedReason: string | undefined;

            const fail = (detail?: string): HarnessError => {
                // THE VERDICT ORDER, most specific cause first.
                // (1) The CALLER's verdict is asked for BEFORE everything else.
                //     `onCallerAbort` aborts the very same controller the watchdog owns, so a
                //     controller-first order reported every cancellation as "timed out after
                //     N ms" — a remedy ("raise `timeoutMs`") for a call the caller had already
                //     stopped.
                // (2) Then the watchdog, which is only honest when nobody cancelled.
                // (3) Only then the gate's first refusal. A blocked subresource is a fact about
                //     the PAGE, and it is the right sentence for a navigation the gate broke —
                //     but on a call the caller cancelled or the watchdog ended, the refusal is
                //     not what failed the call, and reporting it is the same mislabel class as
                //     (1): a refusal remedy for a capture that was stopped.
                // (4) Otherwise the generic render failure, with the detail that made it fail.
                if (signal?.aborted) return new HarnessError('screenshot was cancelled.');
                if (controller.signal.aborted) return new HarnessError(`screenshot timed out after ${request.timeoutMs} ms; raise "timeoutMs" or capture a smaller page.`);
                if (blockedReason !== undefined) return new HarnessError(`screenshot refused the page: ${blockedReason}.`);

                return new HarnessError(
                    `screenshot could not render the page${detail === undefined ? '' : ` (${detail})`}; the browser navigation or capture failed.`
                );
            };

            try {
                const leaseBrowser = lease.browser;
                const addressResolver = await resolver();

                context = await leaseBrowser.newContext({
                    viewport: { width: request.viewport.width, height: request.viewport.height },
                    deviceScaleFactor: request.viewport.deviceScaleFactor,
                    colorScheme: request.colorScheme,
                    // §5: service workers are bypass routes around `context.route`, and
                    // a one-shot render has no use for them. Downloads cannot happen
                    // either, and a page that starts one must not stall the call.
                    serviceWorkers: 'block',
                    acceptDownloads: false
                });

                // THE PRE-ABORTED CALLER, checked at the first await (see `bailIfAborted`):
                // the context this call just opened is closed by the `catch` below, and the
                // capture never reaches `newPage`, the route gate, or a navigation.
                bailIfAborted();

                page = await context.newPage();

                // Same check one await later: an abort that landed while the context was
                // opening has to end the call here, not as a render error on a closing page.
                bailIfAborted();

                // Popups open in the SAME context, so an unhandled one is a page nobody
                // closes and a dialog nobody dismisses — `window.open` would stall the
                // call on a page that is never captured. Registered AFTER `newPage()` on
                // purpose: `context.on('page')` also fires for the page `newPage()` just
                // made, and a handler installed before it would close the capture target.
                context.on('page', (popup: PlaywrightPageLike) => {
                    if (popup === page) return;
                    void Promise.resolve(popup.close()).catch(() => undefined);
                });

                // Dialogs are a modal stall with no model in the loop to answer them.
                page.on('dialog', (dialog: { dismiss?: () => Promise<void> | void }) => {
                    void Promise.resolve(dialog.dismiss?.()).catch(() => undefined);
                });

                const gate = createScreenshotRouteGate({
                    mode: request.source.mode,
                    fileDirectory: request.source.mode === 'file' ? request.source.directory : undefined,
                    allowPrivateHosts: configuration.allowPrivateHosts,
                    allowedHosts: configuration.allowedHosts,
                    resolve: addressResolver
                });

                // BEFORE any navigation (§5 step 2, §6 "gate EVERY request"), and on the
                // CONTEXT so it covers popups and every frame.
                await context.route('**/*', (route) => {
                    const url = route.request().url();

                    return gate(url).then((decision) => {
                        if (decision.action === 'abort') {
                            if (blockedReason === undefined) blockedReason = decision.reason;

                            return Promise.resolve(route.abort()).catch(() => undefined);
                        }

                        return Promise.resolve(route.continue()).catch(() => undefined);
                    });
                });

                const waitOptions = { waitUntil: request.waitUntil, timeout: request.timeoutMs };

                if (request.source.mode === 'html') {
                    const html =
                        request.source.baseUrl === undefined
                            ? request.source.html
                            : injectBaseHref(request.source.html, request.source.baseUrl);

                    await page.setContent(html, waitOptions);
                } else if (request.source.mode === 'file') {
                    await page.goto(request.source.url, waitOptions);
                } else {
                    await page.goto(request.source.url, waitOptions);
                }

                // §5 step 6 (the waits) and §5 step 7 (the geometry) run on THIS page
                // through the SHARED capture path above — the same `settlePage` and
                // `createPageCapturer` a live `browser` instance binds to its own page
                // (`createPlaywrightInstanceLauncher`). That is the whole point of the
                // factoring: a settle, a document-relative clip, or the resized-viewport
                // fallback cannot drift between the one-shot posture and the live one, so
                // a fix to the clip caveat lands in both at once.
                //
                // `aborted` merges BOTH verdicts the pool owns — the caller's signal and
                // the per-call watchdog — because the band fallback asks it before
                // spending a second capture, and a cancelled call must not spend one.
                // `signal: controller.signal` is the signal the settle delay races: the
                // controller already carries the caller's abort (linked above) and the
                // watchdog, so one listener covers both.
                //
                // `callerAborted` keeps the CALLER's verdict separate (R5): `settlePage`
                // reports a selector deadline and a cancellation with different sentences, and
                // the merged controller cannot tell them apart. `fail()` still asks the
                // caller's signal first, so the cancelled sentence stays exactly what it was.
                const captureBindings: PageCaptureBindings = {
                    page,
                    viewport: request.viewport,
                    timeoutMs: request.timeoutMs,
                    fullPage: request.fullPage,
                    aborted: () => controller.signal.aborted || signal?.aborted === true,
                    callerAborted: () => signal?.aborted === true,
                    signal: controller.signal,
                    fail
                };

                await settlePage(captureBindings, {
                    ...(request.waitForSelector === undefined
                        ? {}
                        : { waitForSelector: request.waitForSelector }),
                    delayMs: request.delayMs
                });

                // The fitter's two callbacks, bound to the same page for every rung of
                // one call: re-encoding the same document is what §7's rungs are, and
                // `measure` is cached inside the capturer for exactly that reason.
                const { measure, capture } = createPageCapturer(captureBindings);

                const close = async (): Promise<void> => {
                    clearTimeout(watchdog);
                    controller.signal.removeEventListener('abort', abortHandler);
                    signal?.removeEventListener?.('abort', onCallerAbort);

                    try {
                        // The page closes first so a hung renderer cannot hold the context
                        // shut; both are best-effort, and the lease goes back either way.
                        if (page !== undefined) {
                            await Promise.resolve(page.close({ runBeforeUnload: false })).catch(() => undefined);
                        }

                        if (context !== undefined) {
                            await Promise.resolve(context.close()).catch(() => undefined);
                        }
                    } finally {
                        page = undefined;
                        context = undefined;
                        lease.release();
                    }
                };

                return { measure, capture, close };
            } catch (error) {
                // Anything that failed after the lease was taken must give it back;
                // this is the only path that does not run the caller's `close()`.
                clearTimeout(watchdog);
                controller.signal.removeEventListener('abort', abortHandler);
                signal?.removeEventListener?.('abort', onCallerAbort);

                try {
                    if (page !== undefined) await Promise.resolve(page.close()).catch(() => undefined);
                    if (context !== undefined) await Promise.resolve(context.close()).catch(() => undefined);
                } finally {
                    lease.release();
                }

                throw error instanceof HarnessError ? error : fail();
            }
        }
    };
};

// ---------------------------------------------------------------------------
// THE LIVE INSTANCE — the real `BrowserInstanceHandle`
// (2026-11-29 browser-instance task, R1/R3/R6; the seam is `BrowserToolConfiguration.launch`)
// ---------------------------------------------------------------------------
//
// WHY A DEDICATED BROWSER AND NOT THE POOL. A pool entry is a capture resource: it is
// shared by launch posture, capped at `maxConcurrency`, and IDLE-CLOSED after
// `idleTimeoutMs`. An instance is the opposite of all three — the agent named it, holds
// it open across many calls, and expects the page (its cookies, its scroll position, its
// logged-in state) to still be there when it comes back. So one `chromium.launch` per
// instance, outside the pool entirely, with no timer of any kind: the kill switches are
// the agent's (`kill`/`killAll`), the harness's (dispose), or Chromium's (a crash), and
// nothing in between.
//
// WHAT `close()` DOES, MEASURED on the installed build (Playwright 1.65.1 with
// chromium-1255 / chromium_headless_shell-1255; probe: `Temp/t1-browser/cdp-close-probe.ts`):
//   - `chromium.launch()` posture: `close()` force-quits the Chromium WE started — the
//     process is gone and `disconnected` fires (the documented "closes the browser and
//     all of its pages" branch, `node_modules/playwright-core/types/types.d.ts:11213-11219`).
//   - `connectOverCDP(endpoint)` posture: `close()` CLEARS EVERY CONTEXT THIS CONNECTION
//     CREATED and disconnects; the HOST's browser process keeps running (measured: the
//     Chrome pid was alive 1.5 s after `close()`), `page.isClosed()` is true afterwards,
//     and a later op on the handle rejects with `Target page, context or browser has been
//     closed`. That asymmetry is the correct one: a browser the operator started is not
//     ours to kill, and a `kill` on a CDP-backed instance therefore means "this instance
//     is gone", which is what the tool reports.
//   - `close()` twice resolves (idempotent), so `dispose()` and `kill` cannot race into
//     an error sentence.
//
// Cross-references:
//   - ./instances.ts   — the registry that calls this and owns the ids
//   - ./index.ts       — the four tools that reach the registry
//   - ./playwright.ts  — `settlePage` / `createPageCapturer`: the capture path shared
//                        with the one-shot engine, and `createScreenshotRouteGate`
//   - ../../types      — `BrowserInstanceHandle` (the contract this implements)

// The posture an instance opens with when the caller names no viewport: the same
// 1280×720 a capture defaults to (§3). Restated here rather than imported from the
// argument layer, so `./instances.ts` (or a host) can call the launcher directly and
// get the same page a `browser start` with no `viewport` argument gets.
export const DEFAULT_INSTANCE_WIDTH = 1280;
export const DEFAULT_INSTANCE_HEIGHT = 720;
export const DEFAULT_INSTANCE_DEVICE_SCALE_FACTOR = 1;

// The per-op ceiling when the caller names no `timeoutMs` — the same 30 s default a
// capture uses (§3), applied to Playwright's own `timeout` option per call rather than
// to a watchdog over the whole instance.
export const DEFAULT_INSTANCE_TIMEOUT_MS = 30_000;

// The verdict a raced abort carries. A PLAIN Error, deliberately: `./instances.ts` owns
// the model-facing sentence (it knows the tool and the instance id), and it reports the
// caller's abort ahead of any other detail exactly as the capture path's `fail()` does.
const INSTANCE_CANCELLED_MESSAGE = 'the caller cancelled the operation';

export type PlaywrightInstanceLauncherOptions = {
    // Default: `createAddressResolver(configuration.dns)`. ./index passes the SAME
    // factory the engine got, so the top-level URL check and the subresource gate ask
    // one resolver — R6's "the SAME address resolver as captures", literally one object.
    resolver?: () => Promise<DnsLookup | undefined>;
    // Default: `loadPlaywrightModule`. Injectable for the offline suite exactly as
    // `createBrowserPool({ loadModule })` is, so a fake Chromium can drive the whole
    // handle — launch, gate, navigate, kill — without a browser.
    loadModule?: () => Promise<PlaywrightModuleLike>;
};

// THE CALLER'S ABORT, WITHOUT KILLING THE PAGE. The one-shot engine is allowed to close
// its context to interrupt a pending wait (it owns the page, and the capture is over
// anyway); a live instance may NOT, because an aborted click or a timed-out navigate has
// to leave the page where it was for the agent to retry. So the op is RACED instead: the
// caller's verdict wins, the in-flight Playwright call is abandoned (it settles on its
// own against a page nobody is waiting for), and the instance stays open.
//
// EXPORTED for its offline pin (`./instances.test.ts`, "the abort race every op runs
// through"). The interesting part is not the race, it is what happens to the LOSER, and a
// live-Chromium suite is the worst possible place to pin that: the failure mode is an
// unhandled rejection, which Node turns into a process exit and vitest into a broken file,
// neither of which is an assertion.
export const raceAbort = <T>(operation: Promise<T>, signal: AbortSignal | undefined): Promise<T> => {
    const pending = Promise.resolve(operation);

    if (signal === undefined) return pending;

    if (signal.aborted) {
        // THE LOSER NEEDS A HANDLER (2026-11-29 independent review, F1). Every caller starts the
        // Playwright operation in the ARGUMENT position, so by the time this leg runs the op is
        // already in flight — and on this leg nothing else ever observes it: the mid-flight race
        // below is what attaches the observing handlers, and this return skips it. When that
        // abandoned op later rejects (a `kill` closing the page under it, or its own 30 s
        // `timeout`), Node's default `--unhandled-rejections=throw` takes the whole process down
        // over a verdict the caller already has. The operation is not CANCELLED by this — it is
        // abandoned, exactly as the mid-flight leg abandons it — and its rejection is meaningless
        // to anyone, so it is swallowed here. Measured before/after: `Temp/t6-review/probe-d-abort.ts`
        // (pre-aborted `userClick` then `kill`) went from 1 unhandled rejection to 0, with the
        // same abort sentence; a rejection that arrives while the race is still PENDING still wins
        // it normally, because the handlers attached below are the ones that settle that leg.
        pending.catch(() => undefined);

        return Promise.reject(new Error(INSTANCE_CANCELLED_MESSAGE));
    }

    return new Promise<T>((resolve, reject) => {
        const settle = (action: () => void): void => {
            signal.removeEventListener('abort', settleAbort);
            action();
        };

        const settleAbort = (): void => settle(() => reject(new Error(INSTANCE_CANCELLED_MESSAGE)));

        signal.addEventListener('abort', settleAbort, { once: true });
        pending.then(
            (value) => settle(() => resolve(value)),
            (error) => settle(() => reject(error))
        );
    });
};

// The typing verb, newest API first. `pressSequentially` (Playwright 1.38+) sends a real
// `keydown`/`input`/`keyup` per character, which is what "type like a user" means to a
// page with a keyboard handler; `type` is the older spelling of the same thing, and a
// build with neither gets a sentence naming the missing API rather than a `TypeError`.
const typeInto = (
    locator: PlaywrightLocatorLike,
    text: string,
    timeout: number
): Promise<void> => {
    if (locator.pressSequentially !== undefined) {
        return Promise.resolve(locator.pressSequentially(text, { timeout }));
    }

    if (locator.type !== undefined) return Promise.resolve(locator.type(text, { timeout }));

    throw new HarnessError(
        'browser typing needs a browser build with `locator.pressSequentially`.'
    );
};

// THE FACTORY. Returns the seam-shaped `BrowserInstanceLauncher`: given a url and a
// viewport, it hands back a live handle with the page already open.
export const createPlaywrightInstanceLauncher = (
    configuration: BrowserToolConfiguration,
    options: PlaywrightInstanceLauncherOptions = {}
): BrowserInstanceLauncher => {
    const resolver = options.resolver ?? createAddressResolver(configuration.dns);
    const loadModule = options.loadModule ?? loadPlaywrightModule;

    return async (launch: BrowserInstanceLaunchOptions): Promise<BrowserInstanceHandle> => {
        const { url, viewport, timeoutMs, signal } = launch;

        const module = await loadModule();

        // §5's two launch postures, same precedence as the capture engine: `endpoint`
        // wins over `executablePath`, because "join the browser this host already owns"
        // is the deliberate posture. Unlike a capture, an instance NEVER shares a
        // browser with another instance or with the pool — `kill` would otherwise close
        // somebody else's page.
        const endpoint = configuration.endpoint;
        let browser: PlaywrightBrowserLike;

        if (endpoint !== undefined) {
            try {
                browser = await module.chromium.connectOverCDP(endpoint);
            } catch (error) {
                throw new HarnessError(endpointConnectMessage(endpoint, error));
            }
        } else {
            const headless = configuration.headless !== false;

            try {
                browser = configuration.executablePath !== undefined
                    ? await module.chromium.launch({ headless, executablePath: configuration.executablePath })
                    : await module.chromium.launch({ headless });
            } catch (error) {
                throw new HarnessError(launchFailureMessage(error));
            }
        }

        const width = viewport?.width ?? DEFAULT_INSTANCE_WIDTH;
        const height = viewport?.height ?? DEFAULT_INSTANCE_HEIGHT;
        const deviceScaleFactor = viewport?.deviceScaleFactor ?? DEFAULT_INSTANCE_DEVICE_SCALE_FACTOR;
        const launchTimeoutMs = timeoutMs ?? DEFAULT_INSTANCE_TIMEOUT_MS;

        let context: PlaywrightContextLike | undefined;
        // THE CURRENT PAGE (R2/F1). A live HTML render is installed on a FRESH page in this
        // same context — Chromium will not fetch an allowed loopback subresource for a
        // `setContent` document that was preceded by an explicit `about:blank` navigation,
        // so the document has to start life on a page nothing has navigated. That makes the
        // page a MOVING TARGET: every verb, binding and getter below reads this variable
        // instead of a snapshot, and every page-level handler is attached to each page as it
        // is created. `undefined` before setup and never after a successful start.
        let activePage: PlaywrightPageLike | undefined;

        // The page a source operation is currently preparing. The context-level popup
        // handler must NOT treat it as a stray `window.open`; the counter is wider than
        // `newPage()` because Chromium can deliver the `page` event before the promise
        // resolves, and the render's own `setContent` is part of the same adoption window.
        let adoptionWindow = 0;
        const adoptionCandidates = new Set<PlaywrightPageLike>();
        // The page the render is between `newPage()` and adoption on. The popup handler
        // protects it by IDENTITY as well as by the window, so a `page` event that Playwright
        // delivers at the window's edge cannot close the document being prepared.
        let preparingPage: PlaywrightPageLike | undefined;

        // True once `close()` has begun. A source operation abandoned by its caller still
        // finishes on the queue; this flag is what stops it from ADOPTING a page after the
        // instance was killed (the page and its context are closed by then).
        let disposed = false;

        // A modal with no model in the loop to answer it. `dismiss`, not `accept`: the safe
        // answer to a `confirm` an agent did not intend to trigger. Registered per page,
        // because a replacement page needs its own listener.
        const dismissDialog = (dialog: { dismiss?: () => Promise<void> | void }): void => {
            void Promise.resolve(dialog.dismiss?.()).catch(() => undefined);
        };

        // One page-close helper so the replacement and the failure paths share the exact
        // options. Best-effort: a page that is already gone must not turn a teardown into
        // a new error.
        const closePageQuietly = async (page: PlaywrightPageLike | undefined): Promise<void> => {
            if (page === undefined) return;

            await Promise.resolve(page.close({ runBeforeUnload: false })).catch(() => undefined);
        };

        // THE LIVE SCOPE (R1/R2/R3 of the 2026-11-30 fix pass). The instance's route policy
        // is PER EXPLICIT SOURCE, not per lifetime: a URL/blank/HTML page uses the safe
        // non-file scope, and only an explicit `file` source grants its own directory. A
        // later URL/HTML navigation replaces the grant (or clears it), so a file page can
        // never hand a `file:` reach to the page that follows it.
        type LiveSourceScope = { mode: 'url' } | { mode: 'file'; directory: string };

        let activeScope: LiveSourceScope = { mode: 'url' };

        // Set only for the duration of our own explicit file `goto`; the underlying
        // Playwright promise owns the window (cleared in `finally`), which is why an
        // abandoned caller cannot leave a grant behind.
        let pendingFileNavigation: string | undefined;

        // The first refusal the ROUTE GATE recorded during the OPERATION in flight. The
        // top-level check (`gatePageUrl`) catches the page itself; this catches what the
        // gate refused on the way in, and turns Chromium's `net::ERR_FAILED` back into
        // the rule (§10's "the answer, not only the block").
        let blockedReason: string | undefined;

        // THE WINDOW IS ONE CALL, NOT ONE NAVIGATION (2026-11-29 independent review, F2). A
        // click that triggers a navigation, or a `pressEnter` that submits a form, runs the
        // gate too — and when the gate aborts the top-level request of THAT navigation, the
        // interaction verb itself succeeds (Playwright saw no error: the click landed) while
        // the page silently becomes Chromium's error page. The caller therefore needs the
        // refusal reported on the verb that caused it, not only on `navigate`. Every verb
        // below clears the window when it starts, so a subresource the gate refused during an
        // earlier call can never be blamed on a later one; the handle's `blockedNavigation()`
        // is what `./instances.ts` reads AFTER the verb resolves.
        const beginOp = (): void => {
            blockedReason = undefined;
        };

        // page → context → browser, each best-effort. Used by BOTH the failure paths
        // below (a start that died halfway must not leak a Chromium) and the handle's
        // `close()`, so the teardown order is stated once. The page closed is the CURRENT
        // one; `context.close()` reaps every other page (including a replacement that was
        // still being prepared), which is what makes a single call enough.
        const closeQuietly = async (): Promise<void> => {
            disposed = true;

            const page = activePage;

            activePage = undefined;

            await closePageQuietly(page);

            if (context !== undefined) {
                await Promise.resolve(context.close()).catch(() => undefined);
            }

            await Promise.resolve(browser.close()).catch(() => undefined);
        };

        try {
            // ONE context, so the instance has one cookie jar and one storage area, and
            // closing it is enough to make the page's state unrecoverable. Service
            // workers are blocked for the same reason a capture blocks them: they are a
            // bypass route around `context.route`.
            context = await browser.newContext({
                viewport: { width, height },
                deviceScaleFactor,
                colorScheme: 'light',
                serviceWorkers: 'block',
                acceptDownloads: false
            });

            activePage = await context.newPage();

            // Popups open in the SAME context, so an unhandled one is a page nobody
            // closes and a dialog nobody answers — an interactive instance would hang on
            // a `window.open` the agent never asked for. Registered after `newPage()` for
            // the reason the capture path states: `context.on('page')` also fires for the
            // page just made, and a handler installed before it would close that page.
            //
            // THE ADOPTION WINDOW (R2/F1): a fresh page being prepared for an HTML source
            // is a page this handler must NOT close. Every page event that arrives while
            // `adoptionWindow` is open is kept as a candidate; the render decides which one
            // is its own and closes the rest. `activePage` is read LIVE so the page that
            // replaced an older document is never mistaken for a popup.
            context.on('page', (popup: PlaywrightPageLike) => {
                if (popup === activePage || popup === preparingPage) return;

                if (adoptionWindow > 0) {
                    adoptionCandidates.add(popup);

                    return;
                }

                void Promise.resolve(popup.close()).catch(() => undefined);
            });

            // A modal with no model in the loop to answer it. `dismiss`, not `accept`:
            // the safe answer to a `confirm` an agent did not intend to trigger.
            activePage.on('dialog', dismissDialog);

            // THE LIVE SCOPE is declared at launcher scope above so every source-changing
            // operation and the route handler observe the SAME variable. A file grant is
            // never allowed to outlive the explicit source that created it.

            const addressResolver = await resolver();

            // The postures share every primitive; only the label and the file boundary
            // differ. `mode: 'url'` refuses every `file:` request, which is the safe scope
            // URL, blank, and HTML pages live in.
            const safeGate = createScreenshotRouteGate({
                mode: 'url',
                label: 'browser',
                allowPrivateHosts: configuration.allowPrivateHosts,
                allowedHosts: configuration.allowedHosts,
                resolve: addressResolver
            });

            // One gate per granted directory. The closure caches the DNS verdicts and the
            // `file:` prefix, so a page's subresource fan-out does not re-resolve or
            // re-import `node:url` for every request.
            const fileGates = new Map<string, ReturnType<typeof createScreenshotRouteGate>>();

            const fileGateFor = (directory: string): ReturnType<typeof createScreenshotRouteGate> => {
                let gate = fileGates.get(directory);

                if (gate === undefined) {
                    gate = createScreenshotRouteGate({
                        mode: 'file',
                        fileDirectory: directory,
                        label: 'browser',
                        allowPrivateHosts: configuration.allowPrivateHosts,
                        allowedHosts: configuration.allowedHosts,
                        resolve: addressResolver
                    });
                    fileGates.set(directory, gate);
                }

                return gate;
            };

            const frameUrlOf = (request: PlaywrightRequestLike): string | undefined => {
                try {
                    return request.frame?.()?.url?.();
                } catch {
                    return undefined;
                }
            };

            const isFileUrl = (value: string): boolean => value.slice(0, 5).toLowerCase() === 'file:';

            // `parentFrame() === null` is the main frame. Both members are optional in the
            // structural view, and a request that cannot prove it is the main frame FAILS
            // CLOSED for the pending grant.
            const isMainFrame = (request: PlaywrightRequestLike): boolean => {
                try {
                    return request.frame?.()?.parentFrame?.() === null;
                } catch {
                    return false;
                }
            };

            const isMainFrameNavigation = (request: PlaywrightRequestLike): boolean => {
                try {
                    return request.isNavigationRequest?.() === true && isMainFrame(request);
                } catch {
                    return false;
                }
            };

            // The one decision point for a live request. Non-file schemes ALWAYS take the
            // safe gate, so the HTTP allowlist/private-address rules are the same whether
            // the page is HTTP, blank, HTML, or a granted file document.
            const decide = async (request: PlaywrightRequestLike): Promise<ScreenshotRouteDecision> => {
                const target = request.url();
                const scheme = target.slice(0, Math.max(0, target.indexOf(':'))).toLowerCase();

                if (scheme !== 'file') return await safeGate(target);

                // No active file grant: the safe gate owns the refusal, in `browser` words.
                if (activeScope.mode !== 'file') return await safeGate(target);

                const fileGate = fileGateFor(activeScope.directory);
                const decision = await fileGate(target);

                // Outside the grant is the containment refusal, never the frame wording: the
                // two reasons teach different fixes ("ask for a file in the directory" vs
                // "this frame may not read it").
                if (decision.action === 'abort') return decision;

                if (pendingFileNavigation !== undefined) {
                    // THE EXPLICIT TOP-LEVEL FILE NAVIGATION: our own `navigateSource` is
                    // running, the request is the main frame's navigation, and it is exactly
                    // the URL we resolved. This is the only request that skips the frame
                    // check, because the frame is still showing the PREVIOUS document.
                    if (target === pendingFileNavigation && isMainFrameNavigation(request)) {
                        return { action: 'continue' };
                    }

                    // The pending document's own INITIAL subresources: main frame only, and
                    // only when the current document is blank or already inside the grant.
                    // A previous HTTP page or a file page from another directory cannot use
                    // the window.
                    const currentUrl = frameUrlOf(request);

                    if (isMainFrame(request) && currentUrl !== undefined) {
                        const insideGrant =
                            currentUrl === 'about:blank' ||
                            (isFileUrl(currentUrl) && (await fileGate(currentUrl)).action === 'continue');

                        if (insideGrant) return { action: 'continue' };
                    }

                    return { action: 'abort', reason: LIVE_FILE_FRAME_REASON };
                }

                // THE ACTIVE FILE DOCUMENT. A later `file:` request is allowed only when
                // the frame that made it is ITSELF a file document inside the same grant.
                // `about:blank`, an HTTP page, and a leaked frame all fail closed.
                const frameUrl = frameUrlOf(request);

                if (frameUrl === undefined || !isFileUrl(frameUrl)) {
                    return { action: 'abort', reason: LIVE_FILE_FRAME_REASON };
                }

                return await fileGate(frameUrl);
            };

            // BEFORE any navigation, and on the CONTEXT, so it covers every frame and any
            // popup this instance opens.
            await context.route('**/*', (route) => {
                return decide(route.request()).then((decision) => {
                    if (decision.action === 'abort') {
                        if (blockedReason === undefined) blockedReason = decision.reason;

                        return Promise.resolve(route.abort()).catch(() => undefined);
                    }

                    return Promise.resolve(route.continue()).catch(() => undefined);
                });
            });
        } catch (error) {
            // R1's no-leak rule: a start that failed AFTER the browser was open closes
            // the browser, so the caller's one sentence is not hiding a Chromium process.
            await closeQuietly();

            throw error;
        }

        // THE CURRENT PAGE ACCESSOR. Every verb and getter asks for the page at the moment
        // it runs, so an HTML source that replaced the document is what the NEXT call sees.
        // `undefined` is only reachable before setup (a start that failed and was torn down),
        // and the sentence says so rather than surfacing a Playwright corpus error.
        const livePage = (): PlaywrightPageLike => {
            if (activePage === undefined) {
                throw new HarnessError('browser has no live page: this instance is no longer open.');
            }

            return activePage;
        };

        // A queued body that was ALREADY waiting when the instance was killed must not run:
        // the registry evicts the entry, but a direct handle caller (and the adopted HTML
        // render's continuation) still reaches this queue.
        const ensureLive = (): void => {
            if (disposed) throw new Error(INSTANCE_CANCELLED_MESSAGE);
        };

        // THE SOURCE QUEUE. Every source-changing operation — URL navigate, HTML render,
        // file navigate — runs its UNDERLYING Playwright promise on this queue. The caller's
        // abort is applied OUTSIDE (`raceAbort`), so an aborted caller returns immediately
        // while the browser work it abandoned still finishes; the next source op waits for
        // that work instead of racing a page that is mid-navigation. A queue built only on
        // `raceAbort` would let an abandoned goto commit AFTER a later URL/HTML navigation
        // cleared the grant, which is exactly the wrong-grant exposure this prevents.
        //
        // A rejection never poisons the queue: the next op chains off the settled promise
        // either way, and every queued body checks its own caller signal before touching the
        // page (an op that was still waiting when the caller left must not run later). The
        // HTML replacement lives ENTIRELY inside its queued body, so a swap can never
        // interleave with another source operation: exactly one page is current when the
        // queue advances.
        let sourceQueue: Promise<unknown> = Promise.resolve();

        const enqueueSource = <T>(work: () => Promise<T>): Promise<T> => {
            const run = sourceQueue.then(work, work);

            sourceQueue = run.then(
                () => undefined,
                () => undefined
            );

            return run;
        };

        const resetSafeScope = (): void => {
            activeScope = { mode: 'url' };
            pendingFileNavigation = undefined;
        };

        // ONE URL navigation: clears any previous file grant BEFORE the request, translates a
        // gate-aborted navigation into the rule, and leaves the page where it was on failure.
        const navigateTo = async (
            target: string,
            waitUntil: 'load' | 'domcontentloaded' | 'networkidle',
            opTimeoutMs: number
        ): Promise<void> => {
            ensureLive();
            beginOp();
            resetSafeScope();

            try {
                await Promise.resolve(livePage().goto(target, { waitUntil, timeout: opTimeoutMs }));
            } catch (error) {
                // A failed navigation is not the granted document: the next request set must
                // not inherit a file grant from an attempt that never committed.
                resetSafeScope();

                if (blockedReason !== undefined) {
                    throw new HarnessError(`browser refused the page: ${blockedReason}.`);
                }

                throw error;
            }
        };

        // THE INJECTED DOCUMENT (R2/F1). Installed on a FRESH page in the SAME context:
        //
        //   - FRESH is what makes `baseUrl` relative assets real. Measured on the installed
        //     build (Playwright 1.65.1 / chromium_headless_shell-1255; probe
        //     `Temp/t7-review/probe-r2-mechanism.ts`): a `setContent` document created after
        //     an explicit `goto('about:blank')` is an opaque-origin insecure document whose
        //     loopback subresources Chromium refuses as Private Network Access — zero
        //     requests reach the server. A page that has never navigated loads them normally.
        //   - The reported url stays `about:blank`, the honest answer for a document parsed
        //     from memory, and the fresh page makes that TRUE rather than inherited: the
        //     previous HTTP/file origin, its cookies and its `<base>` cannot survive.
        //   - If setup or `setContent` fails, the fresh page is closed and the instance stays
        //     on its previous document. On success the fresh page becomes current and the
        //     previous one is closed, so exactly one page remains.
        const renderHtmlSource = async (
            source: Extract<ScreenshotLocalSource, { mode: 'html' }>,
            opTimeoutMs: number
        ): Promise<void> => {
            ensureLive();
            beginOp();
            resetSafeScope();

            if (context === undefined) {
                throw new HarnessError('browser has no live context: this instance is no longer open.');
            }

            const previous = activePage;
            const html = source.baseUrl === undefined ? source.html : injectBaseHref(source.html, source.baseUrl);

            // Open the adoption window BEFORE `newPage()`: Chromium can deliver the `page`
            // event before the promise resolves, and the popup handler must not close the
            // page that is about to become the document.
            adoptionCandidates.clear();
            adoptionWindow += 1;

            let fresh: PlaywrightPageLike | undefined;
            let failure: unknown;

            try {
                fresh = await context.newPage();
                preparingPage = fresh;
                fresh.on('dialog', dismissDialog);
                await Promise.resolve(fresh.setContent(html, { waitUntil: 'load', timeout: opTimeoutMs }));
            } catch (error) {
                failure = error;
            } finally {
                adoptionWindow -= 1;
            }

            // Every page the window let through that is NOT the one `newPage()` returned was
            // a real popup (or a page a script opened): close it now. `fresh` itself is
            // adopted below, or closed with the failure.
            for (const candidate of adoptionCandidates) {
                if (candidate !== fresh) await closePageQuietly(candidate);
            }

            adoptionCandidates.clear();

            if (failure !== undefined) {
                preparingPage = undefined;
                await closePageQuietly(fresh);

                throw failure;
            }

            // A kill can land while `setContent` is resolving. Adopting the page then would
            // resurrect a document on a context/browser that is already closed, so the fresh
            // page is closed and the operation reports the cancel sentence the queue uses.
            if (disposed) {
                preparingPage = undefined;
                await closePageQuietly(fresh);

                throw new Error(INSTANCE_CANCELLED_MESSAGE);
            }

            if (fresh === undefined) {
                preparingPage = undefined;

                throw new HarnessError('browser could not open a page for the injected HTML source.');
            }

            activePage = fresh;
            preparingPage = undefined;

            // Old page AFTER the swap: while `activePage` still pointed at it the popup
            // handler treated it as live, and a page event emitted by its teardown cannot
            // close the page we just adopted.
            if (previous !== undefined && previous !== fresh) await closePageQuietly(previous);
        };

        // THE LOCAL DOCUMENT (R1/R4). The grant is per explicit file source and REPLACES any
        // previous one; the preflight runs before the pending scope or the goto, so a missing
        // path leaves the instance on its previous page. `pendingFileNavigation` is created
        // and cleared around the UNDERLYING goto promise in `finally`.
        const navigateFileSource = async (
            source: Extract<ScreenshotLocalSource, { mode: 'file' }>,
            opTimeoutMs: number
        ): Promise<void> => {
            await assertFileSourceReadable('browser', source.path);

            ensureLive();
            beginOp();
            activeScope = { mode: 'file', directory: source.directory };
            pendingFileNavigation = source.url;

            try {
                await Promise.resolve(livePage().goto(source.url, { waitUntil: 'load', timeout: opTimeoutMs }));
            } catch (error) {
                // A file grant that never committed must not outlive the attempt.
                resetSafeScope();

                // The gate can refuse the SOURCE ITSELF: an explicitly selected path that is a
                // symlink whose real target is outside its logical directory is refused rather
                // than silently granting the real parent (the documented T8 semantics). When
                // that happened, report the rule instead of Chromium's `net::ERR_FAILED`.
                if (blockedReason !== undefined) {
                    throw new HarnessError(`browser refused the page: ${blockedReason}.`);
                }

                throw error;
            } finally {
                // Success, failure, or an abandoned caller: the pending window never outlives
                // the underlying navigation promise that owns it.
                pendingFileNavigation = undefined;
            }
        };

        const runLocalSource = async (source: ScreenshotLocalSource, opTimeoutMs: number): Promise<void> => {
            if (source.mode === 'html') {
                await renderHtmlSource(source, opTimeoutMs);
            } else {
                await navigateFileSource(source, opTimeoutMs);
            }
        };

        // THE FIRST NAVIGATION happens with the gate already installed above. No `url`
        // means the page stays where Playwright put it: `about:blank`, which is the
        // honest answer to "start a browser and let me navigate later".
        if (url !== undefined) {
            try {
                await raceAbort(navigateTo(url, 'load', launchTimeoutMs), signal);
            } catch (error) {
                await closeQuietly();

                throw error;
            }
        }

        // The bindings `settlePage`/`createPageCapturer` run against. One factory because
        // each call has its own ceiling and its own caller signal; `fullPage` belongs to
        // the rung request, not to the instance.
        const bindingsFor = (step: {
            timeoutMs?: number;
            signal?: AbortSignal;
            fullPage?: boolean;
        }): PageCaptureBindings => ({
            page: livePage(),
            viewport: { width, height, deviceScaleFactor },
            timeoutMs: step.timeoutMs ?? DEFAULT_INSTANCE_TIMEOUT_MS,
            fullPage: step.fullPage === true,
            // A live instance has NO per-call watchdog: Playwright's own `timeout` option
            // on each op is the ceiling, so the only other verdict is the caller's. That is
            // why `callerAborted` and `aborted` are the same predicate here — and they are
            // still passed separately so `settlePage` reads the SAME contract on both paths.
            aborted: () => step.signal?.aborted === true,
            callerAborted: () => step.signal?.aborted === true,
            ...(step.signal === undefined ? {} : { signal: step.signal }),
            // A PLAIN Error carrying the technical detail: `./instances.ts` turns it into
            // the tool sentence that names the instance, and a `HarnessError` (a fit
            // failure, a gate refusal) passes through it untouched instead.
            fail: (detail?: string) =>
                new Error(detail === undefined ? 'the page capture failed' : detail)
        });

        // Every interaction verb goes through here, so a build without `page.locator`
        // fails with a sentence naming the missing API rather than a `TypeError` the
        // reader cannot act on.
        const locatorFor = (selector: string): PlaywrightLocatorLike => {
            const page = livePage();

            if (page.locator === undefined) {
                throw new HarnessError(
                    'browser interaction needs a browser build with `page.locator`.'
                );
            }

            return page.locator(selector);
        };

        // Typed against the public contract, so a handle that drifts from
        // `BrowserInstanceHandle` is a compile error here rather than a runtime
        // surprise in `./instances.ts`.
        const handle: BrowserInstanceHandle = {
            navigate: async ({ url: target, waitUntil, timeoutMs: opTimeoutMs, signal: opSignal }) => {
                const timeout = opTimeoutMs ?? DEFAULT_INSTANCE_TIMEOUT_MS;

                // The underlying goto is queued, the caller's abort races ABOVE it. An
                // already-aborted caller still attaches a handler to the queued promise
                // (`raceAbort`), and the queued body notices its own signal before touching
                // the page, so an abandoned op cannot commit later.
                await raceAbort(
                    enqueueSource(async () => {
                        ensureLive();

                        if (opSignal?.aborted === true) throw new Error(INSTANCE_CANCELLED_MESSAGE);

                        await navigateTo(target, waitUntil ?? 'load', timeout);
                    }),
                    opSignal
                );
            },

            // THE LOCAL SOURCE (R1/R2). Only `html` and `file` are legal here; the URL door
            // stays `navigate`, so an existing custom handle cannot silently accept this.
            navigateSource: async (source, options = {}) => {
                const timeout = options.timeoutMs ?? DEFAULT_INSTANCE_TIMEOUT_MS;
                const opSignal = options.signal;

                if (source.mode !== 'html' && source.mode !== 'file') {
                    throw new HarnessError(
                        'browser "navigateSource" accepts an "html" or "file" source; use `navigate` for a url.'
                    );
                }

                await raceAbort(
                    enqueueSource(async () => {
                        ensureLive();

                        if (opSignal?.aborted === true) throw new Error(INSTANCE_CANCELLED_MESSAGE);

                        await runLocalSource(source, timeout);
                    }),
                    opSignal
                );
            },

            click: async ({ button, doubleClick, selector, timeoutMs: opTimeoutMs, signal: opSignal }) => {
                // Opens the refusal window: a click that triggers a navigation runs the gate,
                // and a gate abort on THAT navigation is this call's news even though the
                // click itself succeeded. Read back by `blockedNavigation()` below.
                beginOp();

                // A double click is ONE call with `clickCount: 2`, which is what makes it
                // a `dblclick` pair on the same coordinates rather than two clicks the
                // page may not correlate.
                await raceAbort(
                    Promise.resolve(
                        locatorFor(selector).click({
                            button: button ?? 'left',
                            clickCount: doubleClick === true ? 2 : 1,
                            timeout: opTimeoutMs ?? DEFAULT_INSTANCE_TIMEOUT_MS
                        })
                    ),
                    opSignal
                );
            },

            type: async ({ pressEnter, selector, text, timeoutMs: opTimeoutMs, signal: opSignal }) => {
                const timeout = opTimeoutMs ?? DEFAULT_INSTANCE_TIMEOUT_MS;

                // ONE window for the whole verb: typing and the optional `Enter` are one call
                // from the model's point of view, and a form submit that Enter triggers is a
                // navigation this call caused.
                beginOp();

                await raceAbort(typeInto(locatorFor(selector), text, timeout), opSignal);

                if (pressEnter !== true) return;

                // Enter goes to the SAME selector, so a form the agent typed into is the
                // one that submits — not whatever element has focus after the typing.
                await raceAbort(
                    Promise.resolve(locatorFor(selector).press('Enter', { timeout })),
                    opSignal
                );
            },

            settle: async (step: BrowserInstanceSettleOptions = {}) => {
                await settlePage(bindingsFor(step), {
                    ...(step.waitForSelector === undefined
                        ? {}
                        : { waitForSelector: step.waitForSelector }),
                    delayMs: step.delayMs
                });
            },

            measure: async () => await createPageCapturer(bindingsFor({})).measure(),

            capture: async (spec: ScreenshotCaptureSpec, step: BrowserInstanceCaptureOptions = {}) =>
                await createPageCapturer(bindingsFor(step)).capture(spec),

            url: () => {
                const page = livePage();

                if (page.url === undefined) {
                    throw new HarnessError('browser reporting needs a browser build with `page.url`.');
                }

                return page.url();
            },

            title: async () => {
                const page = livePage();

                if (page.title === undefined) {
                    throw new HarnessError('browser reporting needs a browser build with `page.title`.');
                }

                const value = await page.title();

                // The structural view allows a synchronous answer; `''` is what a page
                // with no `<title>` reports, and the tools print it as an empty string.
                return typeof value === 'string' ? value : '';
            },

            blockedNavigation: () => blockedReason,

            close: async () => {
                // Teardown, in the order that cannot hang: page, then context, then
                // browser, each swallowing its own failure. See the block comment above
                // for what `browser.close()` means in each posture.
                await closeQuietly();
            },

            onDisconnect: (listener: () => void) => {
                // Optional on the structural view (a hand-written fake may not implement
                // `on`); a real Chromium always does, launched or connected. This is how
                // "the browser died by itself" reaches the registry, which evicts the
                // entry so a later op fails with a sentence naming the id.
                browser.on?.('disconnected', listener);
            }
        };

        return handle;
    };
};
