// The `screenshot` tool against a REAL Chromium (spec §9's "the real-render tests", and the
// only place the suite launches a browser).
//
// Why this file exists next to the three offline ones: the offline suites prove the
// DECISIONS (which verdict, which sentence, which rung, which envelope), and by construction
// they cannot prove the two things only a browser can answer:
//
//   1. that the request gate is honoured by the thing that actually makes the requests. The
//      evidence here is the local server's OWN hit log, and the browser's own request ledger:
//      a subresource the gate aborted never arrives, and Chromium itself reports it as a
//      FAILED request — which says more than any fake can (§10 criterion 6);
//   2. that a tall page really comes back as stacked images of the right COUNT, NAMES and
//      GEOMETRY, and which capture method the installed Chromium needed to get there (§10
//      criteria 3, 7, 8). Point 2 also settles the §5 clip caveat, and reports the method the
//      implementation chose: on this build the PRIMARY capture is
//      `screenshot({ fullPage: true, clip: band })`, because with `fullPage` the clip is
//      document-relative and bounds the band. A `clip` WITHOUT `fullPage` is viewport-relative
//      here — it returns the viewport for band 1 and refuses band 2 outright — so the
//      viewport-resize fallback in ./playwright.ts (`CaptureGeometry` 'viewport', see
//      ./playwright.ts:1173-1310) is now pinned by FORCING it: the last tall-page test wraps a
//      real Chromium whose clipped rung refuses, and asserts the rescue still delivers a
//      band-sized image. Every recording below is a fact about the installed build, not an
//      assumption.
//
// Skipping: the package declares `playwright` as an OPTIONAL peer, so an environment without
// the package or without a downloaded Chromium build must stay green. The probe below launches
// and closes one headless browser, and every test is `skipIf`-guarded by it — the same shape
// ../transport/openai.poison.live.test.ts uses for the suite's other live check. Where the
// browser IS installed (this repo: Playwright 1.65.1 with `chromium_headless_shell-1255`), the
// file RUNS, so this contract cannot rot into a permanent skip.
//
// Determinism within a real render: the document geometry, the tile count, the attachment
// identity fields and the request ledgers are exact assertions. The image BYTES are not pinned
// byte-for-byte on purpose — a PNG's encoding depends on the Chromium build — so each image is
// pinned as an identity plus the two invariants `shared/attachments.ts` enforces: the MIME
// signature matches the declared MIME, and `size` equals the decoded base64 length.
//
// Nothing here touches the network: every page is served by `node:http` on `127.0.0.1` with an
// ephemeral port, or read from repo-root `Temp/` through the file-mode boundary.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
// `AddressInfo` is a `node:net` type — `http.Server#address()` returns it, but
// `node:http` does not re-export it.
import type { AddressInfo } from 'node:net';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
    closeScreenshotBrowsers,
    createBrowserPool,
    createPlaywrightEngine,
    loadPlaywrightModule,
    resolveFileSource
} from './playwright';
import { FIT_FAILURE_MESSAGE, fitScreenshot } from './fit';
import { createScreenshotTool } from './index';
import type { ScreenshotResolvedRequest } from '../../types';

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

// Repo-root `Temp/` — resolved by walking up to the repo root, because Vite's module URL in a
// test transform is not guaranteed to be a `file:` URL. Scratch never lands in OS temp and
// never depends on the runner's cwd (root run vs package run).
const repositoryRoot = (): string => {
    let current = process.cwd();

    for (;;) {
        if (existsSync(join(current, 'packages', 'underload', 'harness'))) return current;

        const parent = dirname(current);

        if (parent === current) return process.cwd();

        current = parent;
    }
};

const T5_SMOKE_DIRECTORY = join(repositoryRoot(), 'Temp', 't5-smoke');

// One real launch, once, at collection time. ANY failure (no package, no browser build, a
// sandbox that cannot start a process) skips the file rather than failing it: none of those is
// a defect in the tool, and §9 asks the offline suite to run without a browser at all.
const browserUp = await loadPlaywrightModule()
    .then(async (module) => {
        const browser = await module.chromium.launch({ headless: true });

        await browser.close();

        return true;
    })
    .catch(() => false);

// ---------------------------------------------------------------------------
// The local origin
// ---------------------------------------------------------------------------

// The routes below are written so that the expected HIT LIST of a capture is a fact about the
// browser's requests, not about this helper.
const PAGES: Record<string, { type: string; body: string }> = {
    // The page the allowed capture navigates to. It pulls one stylesheet, and that stylesheet
    // is the subresource §10 criterion 6 is about.
    '/page.html': {
        type: 'text/html',
        body: '<html><head><link rel="stylesheet" href="/style.css"><title>smoke</title></head><body><p>rendered</p></body></html>'
    },
    '/style.css': { type: 'text/css', body: 'body{background:#00ff00}' },
    // Served rather than 404'd, so a Chromium that asks for one cannot silently add an
    // undefined path to the ledger: the expected lists below say exactly whether it asked.
    '/favicon.ico': { type: 'image/png', body: '' },
    // ~2 viewports tall: well under the 16 384 CSS-px capture ceiling, so the whole page is
    // ONE capture and the result is one image.
    '/tall.html': {
        type: 'text/html',
        body: '<html><body style="margin:0"><div style="height:1500px;background:#eee"></div></body></html>'
    },
    // 20 000 CSS px: over the ceiling, so `tileCountFor` answers 2 and the capture MUST arrive
    // as two stacked images. This shape is a document, not a trick — a long invoice, a printed
    // form, a dashboard with a 300-row table.
    '/very-tall.html': {
        type: 'text/html',
        body: '<html><body style="margin:0"><div style="height:20000px;background:#eee"></div></body></html>'
    }
};

let server: Server | undefined;
let hits: string[] = [];
let origin = '';

beforeAll(async () => {
    hits = [];
    server = createServer((request, response) => {
        const path = (request.url ?? '/').split('?')[0];

        hits.push(path);

        const route = PAGES[path];

        if (route === undefined) {
            response.writeHead(404, { 'content-type': 'text/plain' });
            response.end('not found');

            return;
        }

        response.writeHead(200, { 'content-type': route.type });
        response.end(route.body);
    });

    // Port 0 on loopback: the port changes per run, so no expected value below mentions it and
    // two concurrent suites cannot collide.
    await new Promise<void>((done) => server!.listen(0, '127.0.0.1', done));

    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
    // The pooled browsers first: that is R9's own door, and closing the server underneath a
    // live Chromium would leave a process retrying a dead origin.
    await closeScreenshotBrowsers();

    await new Promise<void>((done) => {
        if (server === undefined) done();
        else server.close(() => done());
    });
});

const pageUrl = (path: string): string => `${origin}${path}`;

// The same origin under its other private spelling, used by the subresource pin: identical to
// the SERVER, different to the GATE, which is exactly the asymmetry criterion 6 is about.
const loopbackAlias = (): string => `http://localhost:${(server!.address() as AddressInfo).port}`;

// The allowlist that makes a local origin legal at all (§6): the ONLY private host this smoke
// names by default. Everything else about the posture stays default.
const LOCAL = ['127.0.0.1'];

// One attachment, asserted the same way in every real-render test. `id`, `marker`, `name`,
// `mime` and `kind` come from `attachmentFor` (./index.ts:425-440), so they ARE knowable
// exactly; `size` is pinned against the bytes it claims to describe, and the magic bytes
// against the MIME it declares.
const expectPng = (attachment: Record<string, unknown>, index: number): void => {
    const bytes = Buffer.from(String(attachment.data), 'base64');

    expect(attachment).toEqual({
        id: `shot-${index}`,
        kind: 'image',
        // The first image keeps the bare name and the rest carry their 1-based number, so a
        // model reading two files knows which band it is looking at.
        marker: `[Image ${index}]`,
        name: index === 1 ? 'screenshot.png' : `screenshot-${index}.png`,
        mime: 'image/png',
        size: bytes.byteLength,
        // The canonical-base64 round trip: re-encoding the decoded bytes reproduces the string
        // exactly, so a `data:` value with stray whitespace, a line break or drifted padding
        // would fail here instead of at the provider.
        data: Buffer.from(bytes).toString('base64')
    });
    expect([...bytes.subarray(0, 8)]).toEqual(PNG_SIGNATURE);
};

const mediaOf = (value: unknown): Array<Record<string, unknown>> =>
    (value as { __toolMedia: Array<Record<string, unknown>> }).__toolMedia;

// The other half of spec §9's "assert PNG/JPEG magic bytes". Every other image in this file
// is a PNG, because a PNG is what the first rung of §7's ladder always answers, so Playwright's
// JPEG encoder was otherwise never exercised for real.
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff];

// `expectPng`'s twin, asserted the same way: identity fields exactly, `size` against the
// bytes it claims, the canonical base64 round trip, and the JPEG SOI where the PNG signature
// would be. The name keeps the `jpeg` spelling because that is what `attachmentFor` derives
// from the MIME the RUNG produced (./index.ts:411-412), so the file name and the MIME the
// model reads agree character for character.
const expectJpeg = (attachment: Record<string, unknown>, index: number): void => {
    const bytes = Buffer.from(String(attachment.data), 'base64');

    expect(attachment).toEqual({
        id: `shot-${index}`,
        kind: 'image',
        marker: `[Image ${index}]`,
        name: index === 1 ? 'screenshot.jpeg' : `screenshot-${index}.jpeg`,
        mime: 'image/jpeg',
        size: bytes.byteLength,
        data: Buffer.from(bytes).toString('base64')
    });
    expect([...bytes.subarray(0, 3)]).toEqual(JPEG_SIGNATURE);
    // Non-empty. The `size: bytes.byteLength` above is what makes this a real image rather
    // than a three-byte stub.
    expect(bytes.byteLength).toBeGreaterThan(0);
};

// ---------------------------------------------------------------------------
// The instrumented launch
// ---------------------------------------------------------------------------

// `createBrowserPool({ loadModule })` is the seam ./route-gate.test.ts already uses to hand the
// engine a FAKE Chromium. Here it hands the engine the REAL module behind a recorder, so the
// assertions below are about calls a real Chromium accepted rather than about a fake's
// bookkeeping.
//
// The wrapper is a Proxy, not a spread: Playwright's methods live on the prototype, so
// `{ ...page }` would copy none of them and the engine would call `goto` on `undefined`. A
// `get` trap that binds what it finds keeps every method the engine (and Playwright itself)
// needs, and only the names in `overrides` are intercepted.
type Recorder = {
    calls: Array<{ method: string; options: Record<string, unknown> }>;
    requests: string[];
    failed: string[];
};

// A PNG that only has a header: the shortest thing the engine's geometry check reads
// (./playwright.ts:210 `readImageDimensions` — signature, the `IHDR` chunk type, then the
// two dimension words), and the shape a build that SILENTLY CLAMPS a clip hands back. The
// IDAT stream never exists, because the check never decodes pixels.
const pngStub = (width: number, height: number): Uint8Array => {
    const stub = new Uint8Array(24);

    stub.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    // `IHDR`, the first chunk of every PNG and the only place its size lives.
    stub.set([0x49, 0x48, 0x44, 0x52], 12);

    const view = new DataView(stub.buffer);

    view.setUint32(16, width);
    view.setUint32(20, height);

    return stub;
};

// What a test wants a REAL `page.screenshot` to do instead of what Chromium would do:
// `refuse` simulates a build that rejects one shape of call, `answer` simulates a build
// that ACCEPTS it and returns a different picture. Only the second one can reproduce the
// silent under-capture, and that is the case the geometry check exists for.
type ShotIntervention = { refuse?: string; answer?: Uint8Array };

const wrap = <T extends object>(target: T, overrides: Record<string, (...args: never[]) => unknown>): T =>
    new Proxy(target, {
        get(receiver, property) {
            if (Object.prototype.hasOwnProperty.call(overrides, property)) return overrides[property as string];

            const value = Reflect.get(receiver, property);

            return typeof value === 'function' ? value.bind(receiver) : value;
        }
    });

// `intervene` is the one degree of freedom the ledger pins need: it lets a test make a REAL
// Chromium answer one call differently — refusing a shape it would accept, or returning a
// picture of the wrong size that it would have accepted — without replacing the browser.
const createRecordingPool = (
    recorder: Recorder,
    intervene?: (options: Record<string, unknown>) => ShotIntervention | undefined
) => {
    const inner = loadPlaywrightModule();

    return createBrowserPool({
        loadModule: async () => {
            const module = await inner;

            return {
                chromium: {
                    launch: async (init) => {
                        const browser = await module.chromium.launch(init ?? {});

                        return wrap(browser, {
                            newContext: async (init2: never) => {
                                const context = await browser.newContext(init2 as never);

                                return wrap(context, {
                                    newPage: async () => {
                                        const page = await context.newPage();

                                        // The browser's own ledger. `request` fires for every
                                        // request Chromium decided to make, and `requestfailed`
                                        // for every one that died — which is how a route abort
                                        // is visible from outside the gate.
                                        page.on('request', (request: { url(): string }) => recorder.requests.push(request.url()));
                                        page.on('requestfailed', (request: { url(): string }) => recorder.failed.push(request.url()));

                                        return wrap(page, {
                                            screenshot: async (init3: never) => {
                                                const options = (init3 ?? {}) as Record<string, unknown>;

                                                recorder.calls.push({ method: 'screenshot', options });

                                                // Logged FIRST either way: a refused call and an answered one both really
                                                // happened, which is what makes the ledgers below readable from outside.
                                                const intervention = intervene?.(options);

                                                if (intervention?.answer !== undefined) return intervention.answer;
                                                if (intervention?.refuse !== undefined) throw new Error(intervention.refuse);

                                                return await page.screenshot(init3 as never);
                                            },
                                            setViewportSize: async (size: never) => {
                                                recorder.calls.push({ method: 'setViewportSize', options: size as Record<string, unknown> });

                                                return await page.setViewportSize(size as never);
                                            }
                                        });
                                    },
                                    route: (pattern: never, handler: never) => context.route(pattern as never, handler as never),
                                    on: (event: never, handler: never) => context.on(event as never, handler as never),
                                    close: () => context.close()
                                });
                            },
                            close: () => browser.close()
                        });
                    },
                    connectOverCDP: async (endpoint) => await module.chromium.connectOverCDP(endpoint)
                }
            };
        }
    });
};

const urlRequest = (url: string, init: Partial<ScreenshotResolvedRequest> = {}): ScreenshotResolvedRequest => ({
    source: { mode: 'url', url },
    viewport: { width: 1_280, height: 720, deviceScaleFactor: 1 },
    fullPage: true,
    waitUntil: 'load',
    delayMs: 0,
    timeoutMs: 60_000,
    colorScheme: 'light',
    maxBytes: 0,
    ...init
});

// ---------------------------------------------------------------------------
// 1. The posture, answered by the browser rather than by a fake (§10 R5, R6)
// ---------------------------------------------------------------------------

describe.skipIf(!browserUp)('real Chromium: the request gate (§10 R5, R6)', () => {
    it('refuses the local page when the operator named no host, and never connects', { timeout: 60_000 }, async () => {
        // The default posture, against a page a real browser would happily load. The second
        // assertion is the one that matters: the refusal is OUR gate, before the browser, so the
        // server saw nothing at all — Chromium's `net::ERR_FAILED` never entered the picture,
        // and the model got the rule plus the `allowedHosts` escape instead (§10 criterion 5).
        hits = [];

        let refusal = '';

        try {
            await createScreenshotTool()({ url: pageUrl('/page.html') });
        } catch (error) {
            refusal = (error as Error).message;
        }

        expect(refusal).toBe(
            'screenshot refuses a private or loopback URL; allow the host with the harness `browser.allowedHosts` option.'
        );
        expect(hits).toEqual([]);
    });

    it('renders the same page once the host is allowed, through the browser that really asked', { timeout: 60_000 }, async () => {
        hits = [];

        const envelope = await createScreenshotTool({ allowedHosts: LOCAL })({ url: pageUrl('/page.html') });
        const media = mediaOf(envelope);

        expect((envelope as unknown as { content: string }).content).toBe('');
        expect(media).toHaveLength(1);
        expectPng(media[0]!, 1);

        // Both the navigation and the stylesheet are in the server's log: the page was allowed,
        // and a subresource on that same allowed host was allowed too. No favicon request
        // appears, because the capture never opens a browser UI.
        expect(hits).toEqual(['/page.html', '/style.css']);
    });

    it('blocks a subresource the posture refuses even though the page itself is allowed', { timeout: 60_000 }, async () => {
        // §10 criterion 6, and the reason the gate sits on the CONTEXT instead of on the
        // top-level argument check. The page comes from `127.0.0.1`, which this harness allows;
        // its stylesheet is asked for from `localhost`, a DIFFERENT private host name that is
        // NOT on the allowlist. Chromium would have loaded it happily, so a hit on `/style.css`
        // here would mean only the navigation was covered.
        const page = PAGES['/page.html']!;

        hits = [];
        PAGES['/page.html'] = {
            type: page.type,
            body: `<html><head><link rel="stylesheet" href="${loopbackAlias()}/style.css"></head><body><p>rendered</p></body></html>`
        };

        try {
            const envelope = await createScreenshotTool({ allowedHosts: LOCAL })({ url: pageUrl('/page.html') });

            // The page rendered, the stylesheet did not arrive, and nothing else touched this
            // server — which is the whole claim.
            expect(mediaOf(envelope)).toHaveLength(1);
            expect(hits).toEqual(['/page.html']);
        } finally {
            PAGES['/page.html'] = page;
        }

        // Control: allow BOTH private spellings and the same subresource IS fetched, so the
        // absence above is the gate's doing rather than Chromium's own local-origin policy.
        hits = [];

        await createScreenshotTool({ allowedHosts: [LOCAL[0]!, 'localhost'] })({ url: pageUrl('/page.html') });

        expect(hits).toEqual(['/page.html', '/style.css']);
    });

    it('renders a local file, lets the sibling in, and aborts the sheet that escapes the directory', { timeout: 60_000 }, async () => {
        // §6's file boundary with the real parser doing the asking. Both fixtures live in
        // repo-root `Temp/` (the scratch rule, never OS temp); `style.css` is a SIBLING of the
        // captured `.html` — the common case §6 names — and `../escape.css` is what the
        // boundary exists to refuse. The refusal must not SPOIL the capture: an aborted
        // subresource is a refused request, not a failed screenshot.
        const directory = resolve(process.cwd(), '../../../Temp/opencode/smoke');

        await mkdir(directory, { recursive: true });
        await writeFile(`${directory}/style.css`, 'body{background:#00ff00}', 'utf8');
        await writeFile(`${directory}/escape.css`, 'body{background:#ff0000}', 'utf8');
        await writeFile(
            `${directory}/page.html`,
            '<html><head><link rel="stylesheet" href="style.css"><link rel="stylesheet" href="../escape.css"></head><body><p>file render</p></body></html>',
            'utf8'
        );

        const media = mediaOf(await createScreenshotTool()({ file: `${directory}/page.html` }));

        expect(media).toHaveLength(1);
        expectPng(media[0]!, 1);

        // The ledger, for the same page through the engine: the sibling was requested and
        // succeeded, the escape was requested and FAILED — an abort by the route handler shows
        // up as a failed request in Chromium's own books.
        const recorder: Recorder = { calls: [], requests: [], failed: [] };
        const pool = createRecordingPool(recorder);
        const engine = createPlaywrightEngine({}, { pool });
        const resolved = await resolveFileSource(`${directory}/page.html`);

        const session = await engine.open(
            urlRequest(resolved.url, { source: { mode: 'file', path: resolved.path, url: resolved.url, directory: resolved.directory } })
        );

        try {
            await session.capture({ type: 'png', scale: 'device' });
        } finally {
            await session.close();
            await pool.closeAll();
        }

        // The two sheets are asked for in the order the parser met them, but they are fetched
        // concurrently, so the SET is pinned exactly and the order is not. `file://` hrefs are
        // what the ledger holds — the same strings `resolveFileSource` builds, and the same
        // strings the gate compares.
        const href = (path: string): string => `file://${path}`;
        const expected = [resolved.url, href(`${directory}/style.css`), href(resolve(directory, '..', 'escape.css'))];

        expect([...recorder.requests].sort()).toEqual([...expected].sort());
        // Only the escapee is refused, and it is refused by the gate rather than by the
        // filesystem: both files really exist on disk.
        expect(recorder.failed).toEqual([href(resolve(directory, '..', 'escape.css'))]);
    });

    // Symlink creation needs a POSIX host; the Linux environment this suite runs on performs
    // the real repro. The skip is explicit so a Windows run cannot silently lose the case.
    it.skipIf(process.platform === 'win32')('refuses file symlinks whose real target leaves the captured directory (T8)', { timeout: 60_000 }, async () => {
        const root = join(repositoryRoot(), 'Temp', 't8-screenshot-symlink');
        const granted = join(root, 'granted');
        const outside = join(root, 'outside');

        await rm(root, { recursive: true, force: true });
        await mkdir(join(granted, 'inner'), { recursive: true });
        await mkdir(outside, { recursive: true });
        await writeFile(join(granted, 'style.css'), 'body{background-color:rgb(0,128,0)}', 'utf8');
        await writeFile(join(granted, 'inner', 'one.css'), 'body{border-top:7px solid rgb(0,0,0)}', 'utf8');
        await writeFile(join(granted, 'inner', 'two.css'), 'body{border-left:9px solid rgb(0,0,0)}', 'utf8');
        await writeFile(join(outside, 'secret.css'), 'body{background-color:rgb(9,9,9)}', 'utf8');
        await writeFile(join(outside, 'outside.html'), '<html><body><p>outside</p></body></html>', 'utf8');

        // Inside links: a file and a directory symlink whose real targets stay in the grant.
        await symlink(join(granted, 'inner', 'one.css'), join(granted, 'inside-link.css'));
        await symlink(join(granted, 'inner'), join(granted, 'inside-link-dir'));
        // Escapes: a file symlink, a directory symlink, and an explicitly selected SOURCE
        // symlink whose real target is outside the logical directory.
        await symlink(join(outside, 'secret.css'), join(granted, 'outside-link.css'));
        await symlink(outside, join(granted, 'outside-link-dir'));
        await symlink(join(outside, 'outside.html'), join(granted, 'alias.html'));

        const page = join(granted, 'page.html');

        await writeFile(
            page,
            '<html><head><title>shot</title>'
                + '<link rel="stylesheet" href="style.css">'
                + '<link rel="stylesheet" href="inside-link.css">'
                + '<link rel="stylesheet" href="inside-link-dir/two.css">'
                + '<link rel="stylesheet" href="outside-link.css">'
                + '<link rel="stylesheet" href="outside-link-dir/secret.css">'
                + '<link rel="stylesheet" href="%2e%2e/outside/secret.css">'
                + '</head><body style="margin:0"><p>shot</p></body></html>',
            'utf8'
        );

        const href = (path: string): string => `file://${path}`;

        try {
            // The capture still succeeds: a refused subresource is a refused request, not a
            // failed screenshot.
            const media = mediaOf(await createScreenshotTool()({ file: page }));

            expect(media).toHaveLength(1);
            expectPng(media[0]!, 1);

            // The page-level ledger: inside links were requested and not failed; every escape
            // was requested and failed. The traversal URL arrives already normalised by the
            // URL parser, which is why it is the `outside/secret.css` spelling.
            const recorder: Recorder = { calls: [], requests: [], failed: [] };
            const pool = createRecordingPool(recorder);
            const engine = createPlaywrightEngine({}, { pool });
            const resolved = await resolveFileSource(page);
            const session = await engine.open(
                urlRequest(resolved.url, {
                    source: { mode: 'file', path: resolved.path, url: resolved.url, directory: resolved.directory }
                })
            );

            try {
                await session.capture({ type: 'png', scale: 'device' });
            } finally {
                await session.close();
                await pool.closeAll();
            }

            const requested = [...new Set(recorder.requests)].sort();
            const failed = [...new Set(recorder.failed)].sort();

            expect(requested).toEqual(
                [
                    resolved.url,
                    href(join(granted, 'style.css')),
                    href(join(granted, 'inside-link.css')),
                    href(join(granted, 'inside-link-dir', 'two.css')),
                    href(join(granted, 'outside-link.css')),
                    href(join(granted, 'outside-link-dir', 'secret.css')),
                    href(join(outside, 'secret.css'))
                ].sort()
            );
            expect(failed).toEqual(
                [
                    href(join(granted, 'outside-link.css')),
                    href(join(granted, 'outside-link-dir', 'secret.css')),
                    href(join(outside, 'secret.css'))
                ].sort()
            );

            // AN EXPLICITLY SELECTED SOURCE cannot launder its real parent into a grant: an
            // escaping source symlink is refused by the same rule, never silently served.
            await expect(createScreenshotTool()({ file: join(granted, 'alias.html') })).rejects.toThrow(
                "screenshot refused the page: a file: request left the captured file's own directory."
            );
        } finally {
            await closeScreenshotBrowsers();
            await rm(root, { recursive: true, force: true });
        }
    });

    it('renders a standalone SVG document, and refuses a missing file before a browser is acquired (R3/R4)', { timeout: 60_000 }, async () => {
        await mkdir(T5_SMOKE_DIRECTORY, { recursive: true });

        const svg = join(T5_SMOKE_DIRECTORY, 'drawing.SVG');

        await writeFile(
            svg,
            '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="240" viewBox="0 0 320 240">'
                + '<rect width="320" height="240" fill="#00ff00"/></svg>',
            'utf8'
        );

        // `.SVG` is accepted case-insensitively (R3), and the real parser renders the document.
        const media = mediaOf(await createScreenshotTool()({ file: svg }));

        expect(media).toHaveLength(1);
        expectPng(media[0]!, 1);

        // R4, on the real door: the preflight runs before any pool/browser, so the sentence
        // names the path instead of Chromium's generic `ERR_FILE_NOT_FOUND`.
        const missing = join(T5_SMOKE_DIRECTORY, 'missing.html');

        await expect(createScreenshotTool()({ file: missing })).rejects.toThrow(
            `screenshot "file" does not exist: ${missing}`
        );
    });

    it('renders raw html, and a `baseUrl` reaches the parser as a real `<base>` tag', { timeout: 60_000 }, async () => {
        // §5 step 4, end to end. The `<base>` is injected as the FIRST element of `<head>`
        // before `setContent`, and the only way to see that it worked is that a RELATIVE
        // stylesheet URL resolved against the configured base and turned up at the server: a
        // `<base>` placed too late, or not at all, leaves this log empty.
        hits = [];

        const envelope = await createScreenshotTool({ allowedHosts: LOCAL })({
            html: '<html><head><title>b</title></head><body><p>base</p><link rel="stylesheet" href="style.css"></body></html>',
            baseUrl: `${origin}/`
        });

        expect(mediaOf(envelope)).toHaveLength(1);
        expect(hits).toEqual(['/style.css']);
    });
});

// ---------------------------------------------------------------------------
// 2. What a tall page actually comes back as (§10 R7, R8), and which method ran
// ---------------------------------------------------------------------------

describe.skipIf(!browserUp)('real Chromium: the full-page ladder (§10 R7, R8, R9)', () => {
    it('returns one image for a two-viewport page and two for a 20 000 px one, named in order', { timeout: 60_000 }, async () => {
        const allowed = { allowedHosts: LOCAL };

        // A page that fits one capture: the ceiling is 16 384 CSS px and this is 1 500, so
        // tiling is not even considered and the model gets the page as one image.
        const modest = await createScreenshotTool(allowed)({ url: pageUrl('/tall.html'), fullPage: true });

        expect(mediaOf(modest).map(({ name }) => name)).toEqual(['screenshot.png']);
        expectPng(mediaOf(modest)[0]!, 1);

        // The same tool on a page over the ceiling: exactly the two bands the plan calls for, in
        // document order. Criterion 8's point is that NOTHING is dropped — a page that needs a
        // fifth image fails with the limit sentence instead of quietly losing one.
        const tall = await createScreenshotTool(allowed)({ url: pageUrl('/very-tall.html'), fullPage: true });
        const media = mediaOf(tall);

        expect(media.map(({ name }) => name)).toEqual(['screenshot.png', 'screenshot-2.png']);
        expect(media).toHaveLength(2);
        expectPng(media[0]!, 1);
        expectPng(media[1]!, 2);
    });

    it('drives the clipped rung on real Chromium, and measures the document exactly', { timeout: 60_000 }, async () => {
        const recorder: Recorder = { calls: [], requests: [], failed: [] };
        const pool = createRecordingPool(recorder);
        const engine = createPlaywrightEngine({ allowedHosts: LOCAL }, { pool });

        const session = await engine.open(urlRequest(pageUrl('/very-tall.html')));

        try {
            // The geometry the tile plan is built from, read out of a real document: §5's
            // measurement script, not a fixture's guess.
            expect(await session.measure()).toEqual({ width: 1_280, height: 20_000 });

            // The same five lines `captureWithPlaywright` runs (./index.ts:480-503): one open
            // page, one measure, then the ladder against it. 5 MB is comfortably above what a
            // mostly-blank band encodes to, so the FIRST rung of each band is the answer.
            const fitted = await fitScreenshot({
                targetBytes: 5_000_000,
                width: 1_280,
                height: 20_000,
                fullPage: true,
                capture: (spec) => session.capture(spec)
            });

            expect(fitted.tiles).toBe(2);
            expect(fitted.images).toHaveLength(2);

            // Which method ran, in order, with the exact options a REAL Chromium accepted —
            // the §5 question this suite exists to answer, and the reason the fake-driven
            // suites above cannot settle it. Read against ./playwright.ts:1173-1310, the
            // ledger says the PRIMARY method is the one that ran on this build (Playwright
            // 1.65.1, chromium_headless_shell-1255):
            //   1. both bands are captured with `fullPage: true` plus a DOCUMENT-relative
            //      `clip`, and Chromium accepted each one — the clip bounds the capture, so a
            //      band that starts 10 000 px below a 720 px viewport is no longer refused.
            //   2. The viewport-resize fallback never runs: there is no `setViewportSize` in
            //      the ledger, and the viewport the session was opened with is never touched.
            //   3. The geometry check (./playwright.ts:210-258) is what makes "accepted" mean
            //      "the band": each returned image's own IHDR is compared with band size × the
            //      rung's effective scale, so an under-capture would fall through instead of
            //      being returned. The dimensions below are that verdict, read independently.
            // The recorder logs BEFORE awaiting, so a rejected call would still appear here —
            // that is what would make a fallback visible from outside, and its ABSENCE below is
            // therefore a real fact rather than a missing log entry.
            expect(recorder.calls).toEqual([
                {
                    method: 'screenshot',
                    options: {
                        type: 'png',
                        scale: 'device',
                        animations: 'disabled',
                        caret: 'hide',
                        timeout: 60_000,
                        // `fullPage` WITH the clip: without it the clip is viewport-relative on
                        // this build, which is the under-capture this file used to pin.
                        fullPage: true,
                        clip: { x: 0, y: 0, width: 1_280, height: 10_000 }
                    }
                },
                {
                    method: 'screenshot',
                    options: {
                        type: 'png',
                        scale: 'device',
                        animations: 'disabled',
                        caret: 'hide',
                        timeout: 60_000,
                        fullPage: true,
                        clip: { x: 0, y: 10_000, width: 1_280, height: 10_000 }
                    }
                }
            ]);

            // The PNG IHDR of each fitted band, read out of the bytes: the real answer to "did
            // the capture produce the band it promised", which no fake can give. BOTH bands are
            // 10 000 px — contiguous, non-overlapping, and exactly the plan `tileCountFor(20
            // 000)` made. No band is a viewport scrap and no band is a whole-page duplicate.
            // (The two images may legitimately encode to the same BYTES here: the fixture is one
            // flat colour, so identical pixels are an identical PNG. Geometry, not bytes, is
            // what distinguishes a band from a duplicate.)
            const dimensions = fitted.images.map((image) => {
                // A `Uint8Array` in the types and a `Buffer` in practice; normalising once
                // keeps the header reads honest on either runtime.
                const bytes = Buffer.from(image.data);

                expect([...bytes.subarray(0, 8)]).toEqual(PNG_SIGNATURE);

                return {
                    width: bytes.readUInt32BE(16),
                    height: bytes.readUInt32BE(20)
                };
            });

            expect(dimensions).toEqual([
                { width: 1_280, height: 10_000 },
                { width: 1_280, height: 10_000 }
            ]);
        } finally {
            await session.close();
            await pool.closeAll();
        }
    });

    it('catches a clip this build accepts but renders at the wrong size, and rescues it with the viewport band', { timeout: 60_000 }, async () => {
        // The §5 caveat in its SILENT form, which no fake can reproduce: a `clip` a build
        // cannot honour does not always REFUSE — it can answer the viewport instead. An
        // accepted call with the wrong geometry is precisely what the fitter cannot notice
        // (it counts bytes, never pixels), so the wrapper answers the PRIMARY shape with a
        // 1280x720 header (the wrong picture), while the real Chromium underneath still serves
        // the fallback. The geometry check (./playwright.ts:210-258) is what turns "accepted"
        // into "wrong", and the ledger is the proof of the method order.
        const recorder: Recorder = { calls: [], requests: [], failed: [] };
        const pool = createRecordingPool(recorder, (options) =>
            // The primary shape ONLY, so the rescue stays a genuine Chromium capture.
            options.fullPage === true && options.clip !== undefined ? { answer: pngStub(1_280, 720) } : undefined
        );
        const engine = createPlaywrightEngine({ allowedHosts: LOCAL }, { pool });

        const session = await engine.open(urlRequest(pageUrl('/very-tall.html')));

        try {
            const image = await session.capture({
                type: 'png',
                scale: 'device',
                clip: { x: 0, y: 10_000, width: 1_280, height: 10_000 }
            });
            const bytes = Buffer.from(image.data);

            expect([...bytes.subarray(0, 8)]).toEqual(PNG_SIGNATURE);
            // THE BAND, measured from the rescue's own bytes. The scrap the primary pretended
            // to be says 720; the page really is 20 000 px, so 10 000 is the promised geometry.
            expect({ width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }).toEqual({
                width: 1_280,
                height: 10_000
            });

            expect(recorder.calls).toEqual([
                {
                    method: 'screenshot',
                    options: {
                        type: 'png',
                        scale: 'device',
                        animations: 'disabled',
                        caret: 'hide',
                        timeout: 60_000,
                        fullPage: true,
                        clip: { x: 0, y: 10_000, width: 1_280, height: 10_000 }
                    }
                },
                // THE FALLBACK, in its corrected shape: the band AS the viewport, then that
                // viewport captured unclipped and WITHOUT `fullPage` (a `fullPage` rescue is the
                // whole 20 000 px document, which is the duplicate this correction removed), then
                // the session's own viewport restored. The `window.scrollTo(0, 10 000)` between
                // them is a `page.evaluate`, which this recorder does not log.
                { method: 'setViewportSize', options: { width: 1_280, height: 10_000 } },
                {
                    method: 'screenshot',
                    options: {
                        type: 'png',
                        scale: 'device',
                        animations: 'disabled',
                        caret: 'hide',
                        timeout: 60_000
                    }
                },
                { method: 'setViewportSize', options: { width: 1_280, height: 720 } }
            ]);
        } finally {
            await session.close();
            await pool.closeAll();
        }
    });

    it('refuses a band neither method can produce, rather than attaching a wrong-geometry image', { timeout: 60_000 }, async () => {
        // THE OTHER HALF OF THE RULE. Every capture now answers 1280x720, so neither the
        // document-relative clip nor the resize-and-scroll fallback can show the promised
        // 10 000 px band. Returning one anyway is what made band 1 a viewport scrap, so the
        // engine fails with the fitter's OWN sentence — the same remedy a size failure gives —
        // and still hands the viewport back.
        const recorder: Recorder = { calls: [], requests: [], failed: [] };
        const pool = createRecordingPool(recorder, () => ({ answer: pngStub(1_280, 720) }));
        const engine = createPlaywrightEngine({ allowedHosts: LOCAL }, { pool });

        const session = await engine.open(urlRequest(pageUrl('/very-tall.html')));

        try {
            await expect(
                session.capture({
                    type: 'png',
                    scale: 'device',
                    clip: { x: 0, y: 10_000, width: 1_280, height: 10_000 }
                })
            ).rejects.toThrow(FIT_FAILURE_MESSAGE);

            expect(recorder.calls.map((entry) => entry.method)).toEqual([
                'screenshot',
                'setViewportSize',
                'screenshot',
                'setViewportSize'
            ]);
            // The last resize is the session's OWN viewport, restored in `finally` even though
            // the capture failed: a later rung must not measure a resized page.
            expect(recorder.calls[3]!.options).toEqual({ width: 1_280, height: 720 });
        } finally {
            await session.close();
            await pool.closeAll();
        }
    });

    it('closes every browser it pooled, and a later capture opens a fresh one (R9)', { timeout: 60_000 }, async () => {
        const tool = createScreenshotTool({ allowedHosts: LOCAL });

        expect(mediaOf(await tool({ url: pageUrl('/page.html') }))).toHaveLength(1);

        // The process-level pool is shared, so this is the door a CLI host calls on exit.
        await expect(closeScreenshotBrowsers()).resolves.toBeUndefined();
        // Idempotent: an exit hook plus a manual close must not fail on an already-empty pool.
        await expect(closeScreenshotBrowsers()).resolves.toBeUndefined();

        // The interesting half of R9: after everything is closed a new capture still works, so
        // the pool re-opens instead of handing back a browser it already killed.
        expect(mediaOf(await tool({ url: pageUrl('/page.html') }))).toHaveLength(1);

        await closeScreenshotBrowsers();
    });
});

// ---------------------------------------------------------------------------
// 3. The format ladder, on the encoder no fake can stand in for (spec §9)
// ---------------------------------------------------------------------------

// A deterministic, high-entropy page: 921 600 pixels of seeded noise from a xorshift32, drawn
// into a canvas. Noise is the shape that makes §7's ladder MOVE — a flat fixture like the ones
// the tall-page pins use encodes to 4.6 kB and never leaves the PNG rung, whatever the target —
// and it is the same picture on every run and on every rung of one ladder, because the PRNG is
// seeded and the document is static. No fonts, no network, no layout: the byte sizes below are
// a fact about the encoders, which is exactly what §9 wants asserted.
const NOISE_PAGE = `
<html><body style="margin:0">
<canvas id="noise" width="1280" height="720"></canvas>
<script>
var state = 2519;
function random() {
    state ^= state << 13; state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5; state >>>= 0;
    return state / 4294967296;
}
var canvas = document.getElementById('noise');
var context = canvas.getContext('2d');
var pixels = context.createImageData(1280, 720);
for (var i = 0; i < pixels.data.length; i += 4) {
    pixels.data[i] = Math.floor(random() * 256);
    pixels.data[i + 1] = Math.floor(random() * 256);
    pixels.data[i + 2] = Math.floor(random() * 256);
    pixels.data[i + 3] = 255;
}
context.putImageData(pixels, 0, 0);
</script>
</body></html>`;

// The target that forces the ladder off PNG, taken from what THIS build answers for the page
// above (measured through the real tool, Playwright 1.65.1 with chromium_headless_shell-1255):
//
//   PNG, both the `device` and the `css` rung (DPR 1 makes them alike)  2,774,142 bytes
//   JPEG q90                                                              760,190 bytes
//
// 1,400,000 is the geometric mean of the two, i.e. the PNG rungs miss the target by 1.98x and
// the JPEG rung meets it with 1.84x to spare. Sitting in the middle is deliberate: an encoder
// that drifts by nearly 2x in EITHER direction — a different Chromium build, a different OS
// scaler — still lands on the rung this test claims, and the assertions never compare pixels.
// `delayMs` keeps its §3 default (300 ms), which is also how the numbers above were measured.
const NOISE_TARGET_BYTES = 1_400_000;

describe.skipIf(!browserUp)('real Chromium: the JPEG rung (spec §9)', () => {
    it('drops the PNG rungs for JPEG when the PNG cannot meet the target, and answers real JPEG bytes under it', { timeout: 60_000 }, async () => {
        // §7's order, answered by Playwright's own encoders: PNG at the requested scale, PNG
        // forced to 1x, THEN JPEG at q90. `maxBytes` is the harness-level target the same
        // formula reads, and the profile ceiling (20 MiB) is far above it, so the ladder — not
        // the clamp — is what decides the format here.
        const envelope = await createScreenshotTool({ maxBytes: NOISE_TARGET_BYTES })({ html: NOISE_PAGE });
        const media = mediaOf(envelope);

        // §4 is format-blind: the envelope is still empty content plus attachments, and the
        // tile count stays 1 because the target is met before tiling is ever considered.
        expect((envelope as unknown as { content: string }).content).toBe('');
        expect(media).toHaveLength(1);

        // The attachment names the format the RUNG produced (`screenshot.jpeg`,
        // ./index.ts:411-412), and the bytes are a real Playwright JPEG — SOI `FF D8 FF`, not
        // a stub with a declared MIME.
        expectJpeg(media[0]!, 1);

        // THE TARGET PROMISE, which is the whole reason the ladder leaves PNG: the image that
        // comes back is at or under the `maxBytes` the call asked for (measured on this build:
        // ~760 kB against 1 400 000, where the PNG rungs answer ~2 774 142 and miss by 1.98x).
        // What is NOT claimed here is the quality value itself — the envelope carries the MIME
        // the rung chose, never the `quality` it encoded with, so `q90` is not observable
        // through this door without adding a seam, and the name says only what is asserted.
        const bytes = Buffer.from(String(media[0]!.data), 'base64');

        expect(bytes.byteLength).toBeLessThanOrEqual(NOISE_TARGET_BYTES);
    });
});
