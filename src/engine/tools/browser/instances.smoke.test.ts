// The browser-INSTANCE stack against a REAL Chromium — the live sibling of
// ./playwright.smoke.test.ts.
//
// The offline files (`instances.test.ts`, `instance-tools.test.ts`) drive the registry through
// `configuration.launch`, which proves the DECISIONS: which id is minted, which cap refuses,
// which sentence names which door, which options reach the handle. Four things are only
// answerable by a browser that actually exists, and they are what this file is for:
//
//   1. that a real page survives the whole ladder in ONE id — start, navigate, userType,
//      userClick, screenshot, kill — and that the page's own report (its url and its title,
//      which are what `browser action "list"` reads out of Chromium) changes exactly when the
//      interaction should have changed it. A fake handle records that `click` was called; only
//      Chromium can show that the click ran the page's handler;
//   2. that the viewport `browser action "start"` opened is the pixels `screenshot browserId`
//      answers — pinned from the PNG's own IHDR, because the refusal sentence that promises it
//      (./index.ts:756-758, "`viewport` is not accepted with `browserId`") is a claim about
//      geometry, not about a recorded option object;
//   3. that the §6 posture refuses a loopback page BEFORE a Chromium is paid for, on both the
//      start leg and the navigate leg, and that the refusal leaks nothing (the recording
//      launcher below counts real launches);
//   4. that a browser which goes away on its own is evicted. The `disconnected` event is
//      Playwright's own — whether the process crashed or the browser was closed behind the
//      registry's back — and eviction is what turns that into the id sentence rather than into a
//      hang on a page nobody is showing.
//
// Skipping: `playwright` is an OPTIONAL peer, so an environment without the package or without a
// downloaded Chromium build stays green. The probe below launches and closes one headless
// browser at collection time and every test is `skipIf`-guarded by it — the same shape
// ./playwright.smoke.test.ts uses. Where the browser IS installed (this repo: Playwright 1.65.1
// with `chromium_headless_shell-1255`), the file RUNS, so this contract cannot rot into a
// permanent skip.
//
// Nothing here touches the network: every page comes from `node:http` on `127.0.0.1` with an
// ephemeral port. Image BYTES are not pinned byte-for-byte (a PNG's encoding depends on the
// Chromium build); each image is pinned as its identity fields, its IHDR geometry, and the MIME
// signature `shared/attachments.ts` enforces.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
// `AddressInfo` is a `node:net` type — `http.Server#address()` returns it, but `node:http` does
// not re-export it.
import type { AddressInfo } from 'node:net';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { closeBrowserInstances } from './instances';
import {
    createPlaywrightInstanceLauncher,
    loadPlaywrightModule,
    type PlaywrightBrowserLike,
    type PlaywrightModuleLike
} from './playwright';
import { createBrowserToolset } from './index';
import type { BrowserToolConfiguration, Tool } from '../../types';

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

const LOCAL_DIRECTORY = join(repositoryRoot(), 'Temp', 't5-instances-smoke');
const ESCAPE_STYLESHEET = join(LOCAL_DIRECTORY, '..', 't5-instances-escape.css');

// One real launch, once, at collection time. ANY failure (no package, no browser build, a
// sandbox that cannot start a process) skips the file rather than failing it.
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

// The documents are written so that the FACTS the tools report afterwards are facts about the
// page, not about this helper. The title is the observable channel: `browser action "list"` (and
// every interaction result) reads `page.title()`, so a title that only a successful interaction
// can produce is exact, readable evidence that the interaction reached the real DOM.
const PAGES: Record<string, { type: string; body: string | Buffer }> = {
    // `#go` re-titles the document with whatever is in `#field`. A `userType` that never arrived
    // leaves the title `form`; a `userClick` that never arrived leaves it `form` as well.
    '/form.html': {
        type: 'text/html',
        body: '<html><head><title>form</title></head><body style="margin:0">'
            + '<input id="field" style="width:120px;height:24px">'
            + '<button id="go" onclick="document.title=\'typed:\'+document.getElementById(\'field\').value">go</button>'
            + '</body></html>'
    },
    '/second.html': {
        type: 'text/html',
        body: '<html><head><title>second</title></head><body style="margin:0"><p>second</p></body></html>'
    },
    // The subresource for the gate pin: served, so a Chromium that reached it is visible in the
    // hit log, and a Chromium that was aborted never appears there.
    '/style.css': { type: 'text/css', body: 'body{background:rgb(1,2,3)}' },
    // The two other asset classes an injected `baseUrl` document loads (R2/F1). The script
    // writes a flag the report button reads; the image has a 1px natural width.
    '/script.js': { type: 'application/javascript', body: 'window.__script = true;' },
    '/img.png': {
        type: 'image/png',
        body: Buffer.from(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nWQAAAAASUVORK5CYII=',
            'base64'
        )
    },
    // Served rather than 404'd, so a favicon request cannot silently add an unexpected path to
    // the ledger the subresource pin reads.
    '/favicon.ico': { type: 'image/png', body: '' }
};

// The injected document for the R2/F1 pin. The click reports the DOM facts each asset class
// changes, in ONE title: background (stylesheet), naturalWidth (image), and script flag —
// plus the base URI and the honest opaque address (`about:blank` / `null`). A baseURI-only
// answer is exactly what this test used to settle for.
const ASSET_HTML =
    '<html><head><title>asset-page</title>'
    + '<link rel="stylesheet" href="style.css">'
    + '<script src="script.js"></script>'
    + '</head><body style="margin:0">'
    + '<img id="img" width="20" height="20" src="img.png">'
    + '<button id="report" onclick="document.title = JSON.stringify({'
    + 'bg: getComputedStyle(document.body).backgroundColor, '
    + "img: document.getElementById('img').naturalWidth, "
    + 'script: window.__script === true, '
    + 'base: document.baseURI, '
    + 'href: location.href, '
    + 'origin: location.origin'
    + '})">report</button>'
    + '</body></html>';

let server: Server | undefined;
let hits: string[] = [];
let origin = '';

beforeAll(async () => {
    hits = [];
    server = createServer((request, response) => {
        const path = (request.url ?? '/').split('?')[0];

        hits.push(path);

        // `/sub.html` is written at request time: its subresource must carry THIS run's port
        // under its other private spelling (`localhost`), which is the asymmetry §6 is about.
        if (path === '/sub.html') {
            response.writeHead(200, { 'content-type': 'text/html' });
            response.end(
                `<html><head><title>sub</title><link rel="stylesheet" href="${loopbackAlias()}/style.css">`
                + '</head><body style="margin:0"><p>sub</p></body></html>'
            );

            return;
        }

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
    // Every live instance in the process first: an instance has no idle timer, so nothing else
    // closes it, and killing the server underneath a live Chromium leaves a browser pointed at
    // a dead origin.
    await closeBrowserInstances();

    await rm(LOCAL_DIRECTORY, { recursive: true, force: true });
    await rm(ESCAPE_STYLESHEET, { force: true });

    await new Promise<void>((done) => {
        if (server === undefined) done();
        else server.close(() => done());
    });
});

const pageUrl = (path: string): string => `${origin}${path}`;

// The same origin under its other private spelling: identical to the SERVER, different to the
// GATE, which is the asymmetry criterion 6 of the spec is about.
const loopbackAlias = (): string => `http://localhost:${(server!.address() as AddressInfo).port}`;

// The allowlist that makes the local origin legal at all (§6): the ONLY private host these tests
// name by default, so everything else about the posture stays default.
const LOCAL = ['127.0.0.1'];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// The browser tool's callable door — the argument IS the parameters (./core/tool.ts:303).
const call = (tool: Tool, parameters: unknown): Promise<unknown> => tool(parameters as never);

const messageOf = async (run: Promise<unknown>): Promise<string> =>
    await run.then(
        () => {
            throw new Error('expected the call to fail');
        },
        (error: unknown) => (error as Error).message
    );

const mediaOf = (value: unknown): Array<Record<string, unknown>> =>
    (value as { __toolMedia: Array<Record<string, unknown>> }).__toolMedia;

// The url/title facts of `action "list"`, without `startedAt`: that field is the wall clock, and
// its SHAPE is pinned offline (./instance-tools.test.ts:471-501), so re-pinning a real timestamp
// here would only add a flake.
const listed = (value: unknown): Array<{ id: string; url: string; title: string }> =>
    (
        value as { instances: Array<{ id: string; url: string; title: string }> }
    ).instances.map(({ id, url, title }) => ({ id, url, title }));

const readUInt32BE = (data: Buffer, at: number): number =>
    ((data[at] << 24) | (data[at + 1] << 16) | (data[at + 2] << 8) | data[at + 3]) >>> 0;

// The image's own pixels, read out of PNG's IHDR (width at byte 16, height at 20 — the header is
// plain integers, so no decode is needed). This is what lets a geometry claim be pinned as a
// value instead of as "a plausible image".
const pngSize = (data: Buffer): { width: number; height: number } => ({
    width: readUInt32BE(data, 16),
    height: readUInt32BE(data, 20)
});

// An attachment, asserted the way ./playwright.smoke.test.ts asserts one: identity fields exact,
// `size` against the bytes it claims, the canonical base64 round trip, and the PNG signature.
const expectPng = (attachment: Record<string, unknown>, index: number): Buffer => {
    const bytes = Buffer.from(String(attachment.data), 'base64');

    expect(attachment).toEqual({
        id: `shot-${index}`,
        kind: 'image',
        marker: `[Image ${index}]`,
        name: index === 1 ? 'screenshot.png' : `screenshot-${index}.png`,
        mime: 'image/png',
        size: bytes.byteLength,
        data: Buffer.from(bytes).toString('base64')
    });
    expect([...bytes.subarray(0, 8)]).toEqual(PNG_SIGNATURE);

    return bytes;
};

// A fixed pause between poll attempts. Written inline rather than through `scriptPause` because
// `@underload/harness` ships with ZERO `@presource/*` dependencies (../../server/stream/protocol.ts:27,
// ../../core/tool.ts:138), and the same shape is what the sibling suites use
// (./route-gate.test.ts:1010). The poll waits on an OS-level event — the browser's
// `disconnected` leg — so a real timer per attempt is the honest primitive.
const pause = (ms: number): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, ms));

// Polls an OS-level settle (the browser's `disconnected` event, which Playwright delivers on its
// own schedule) and returns the LAST value read, so the assertion below reports what actually
// happened rather than racing it.
const waitFor = async <T>(read: () => T, done: (value: T) => boolean, limitMs = 5_000): Promise<T> => {
    const deadline = Date.now() + limitMs;

    for (;;) {
        const value = read();

        if (done(value) || Date.now() > deadline) return value;

        await pause(25);
    }
};

// A toolset whose launcher is the REAL one, wrapped to count the browsers it opens. The wrapper
// returns the module it loaded untouched apart from that: every call below is a call a real
// Chromium accepted, and the count is what proves a refusal paid for nothing.
const createRecordingTools = (configuration: BrowserToolConfiguration = {}) => {
    const browsers: PlaywrightBrowserLike[] = [];

    const launcher = createPlaywrightInstanceLauncher(configuration, {
        loadModule: async (): Promise<PlaywrightModuleLike> => {
            const module = await loadPlaywrightModule();
            const loaded: PlaywrightModuleLike = {
                chromium: {
                    launch: async (options) => {
                        const browser = await module.chromium.launch(options);

                        browsers.push(browser);

                        return browser;
                    },
                    connectOverCDP: async (endpoint) => await module.chromium.connectOverCDP(endpoint)
                }
            };

            return loaded;
        }
    });

    return { toolset: createBrowserToolset(configuration, { launch: launcher }), browsers };
};

// Closes the browser OUT OF BAND: the registry never asked for it, and that is what makes it the
// crash leg. A real crash and a graceful close reach the registry through the same Playwright
// `disconnected` event, and the registry's contract — evict, then report the id as dead — is
// identical for both, so the honest way to exercise it is to close the browser object the
// launcher handed us rather than the handle the registry holds. (`kill()` exists only on
// `BrowserServer` — node_modules/playwright-core/types/types.d.ts:20774 — not on the `Browser` a
// launched `chromium.launch()` returns, so a hard process kill is not in this API.)
const closeBrowserOutOfBand = async (browser: PlaywrightBrowserLike): Promise<void> => {
    await Promise.resolve(browser.close());
};

// ---------------------------------------------------------------------------
// The live ladder
// ---------------------------------------------------------------------------

describe.skipIf(!browserUp)('a real Chromium through the browser tools', () => {
    it('opens, moves, types, clicks, captures, and closes one instance', async () => {
        const { toolset, browsers } = createRecordingTools({ allowedHosts: LOCAL });

        // A start with no url opens `about:blank` — the honest answer to "open a browser, I will
        // navigate later" (./playwright.ts:2080-2091), and the url/title pair is what the tools
        // read back out of Chromium rather than echo from the argument.
        expect(await call(toolset.browser, { action: 'start' })).toEqual({
            id: 'browser-1',
            url: 'about:blank',
            title: ''
        });
        expect(browsers).toHaveLength(1);

        expect(await call(toolset.browser, { action: 'navigate', id: 'browser-1', url: pageUrl('/form.html') })).toEqual({
            id: 'browser-1',
            url: pageUrl('/form.html'),
            title: 'form'
        });

        // Typing alone cannot change the title, so a title of `form` after this call says the
        // text went into the page and the page is still the same document.
        expect(await toolset.userType({ browserId: 'browser-1', selector: '#field', text: 'hello' })).toEqual({
            browserId: 'browser-1',
            typed: true,
            url: pageUrl('/form.html'),
            title: 'form'
        });

        // THE click, for real: the handler reads the value the previous call typed and writes it
        // into the title. Nothing short of a real keystroke AND a real click produces this.
        expect(await toolset.userClick({ browserId: 'browser-1', selector: '#go' })).toEqual({
            browserId: 'browser-1',
            clicked: true,
            url: pageUrl('/form.html'),
            title: 'typed:hello'
        });

        // R4's media tail against a real renderer: the image and nothing else. The default
        // `maxBytes` leaves a 20 MB target, so the ladder stops on rung 1 and the answer is one
        // PNG (./fit.ts:230-246).
        const media = mediaOf(await toolset.screenshot({ browserId: 'browser-1' } as never));

        expect(media).toHaveLength(1);
        expectPng(media[0]!, 1);

        // `kill` closes the instance, and the id is then the registry's unknown-id sentence —
        // the same sentence a never-issued id gets, because a dead instance has nothing left to
        // report.
        expect(await call(toolset.browser, { action: 'kill', id: 'browser-1' })).toEqual({
            id: 'browser-1',
            killed: true
        });
        expect(await call(toolset.browser, { action: 'list' })).toEqual({ instances: [] });
        expect(await messageOf(toolset.screenshot({ browserId: 'browser-1' } as never))).toBe(
            'screenshot needs a live browser instance: "browser-1" is not one, and the browser tool\'s action "list" reports the live ids.'
        );
    });

    it('captures the viewport the instance was opened with, in the image\'s own pixels', async () => {
        const { toolset } = createRecordingTools({ allowedHosts: LOCAL });

        await call(toolset.browser, { action: 'start', url: pageUrl('/second.html'), viewport: { width: 320, height: 240 } });

        const media = mediaOf(await toolset.screenshot({ browserId: 'browser-1' } as never));

        expect(media).toHaveLength(1);

        // The IHDR says what Chromium actually drew: 320x240 device pixels. `deviceScaleFactor`
        // defaults to 1 (./playwright.ts:1843), so device pixels and CSS px are the same number
        // here, and the refusal that promises this (`screenshot "viewport" is not accepted with
        // "browserId"`, ./index.ts:755-759) is pinned by geometry rather than by a recorded
        // option object.
        expect(pngSize(expectPng(media[0]!, 1))).toEqual({ width: 320, height: 240 });
    });

    it('opens a local HTML file, keeps the sibling grant, and drives the page (R1/R3)', { timeout: 60_000 }, async () => {
        await mkdir(LOCAL_DIRECTORY, { recursive: true });
        await writeFile(
            join(LOCAL_DIRECTORY, 'form.html'),
            '<html><head><title>local form</title><link rel="stylesheet" href="style.css">'
                + `<link rel="stylesheet" href="../t5-instances-escape.css"></head><body style="margin:0">`
                + '<input id="field" style="width:120px;height:24px">'
                + '<button id="go" onclick="document.title=getComputedStyle(document.body).backgroundColor+\':\'+document.getElementById(\'field\').value">go</button>'
                + '</body></html>',
            'utf8'
        );
        // The sibling grant must let the first stylesheet in and the `../` escape out. The
        // escape would paint the body red, so the computed colour is real evidence.
        await writeFile(join(LOCAL_DIRECTORY, 'style.css'), 'body{background-color:#00ff00}', 'utf8');
        await writeFile(ESCAPE_STYLESHEET, 'body{background-color:#ff0000}', 'utf8');

        // The HTTP base the "HTML after a FILE page" leg needs: the same allowed loopback
        // spelling every other live pin uses.
        const { toolset, browsers } = createRecordingTools({ allowedHosts: LOCAL });
        const file = join(LOCAL_DIRECTORY, 'form.html');

        expect(await call(toolset.browser, { action: 'start', file })).toEqual({
            id: 'browser-1',
            url: `file://${file}`,
            title: 'local form',
            // The page asked for `../t5-instances-escape.css`, which is outside the granted
            // directory: the document committed, the sheet did not, and the result names the
            // rule (the same field the HTTP subresource pin below reads).
            blockedNavigation:
                "the browser refused a request this call triggered: a file: request left the active file's own directory; "
                + "if that request was the navigation itself, the instance is now on the browser's error page, and its "
                + 'cookies, scroll position, and form state are gone.'
        });
        expect(browsers).toHaveLength(1);

        await toolset.userType({ browserId: 'browser-1', selector: '#field', text: 'hello' });

        expect(await toolset.userClick({ browserId: 'browser-1', selector: '#go' })).toEqual({
            browserId: 'browser-1',
            clicked: true,
            url: `file://${file}`,
            title: 'rgb(0, 255, 0):hello'
        });

        const media = mediaOf(await toolset.screenshot({ browserId: 'browser-1' } as never));

        expect(media).toHaveLength(1);
        expectPng(media[0]!, 1);

        // HTML AFTER A FILE DOCUMENT (R2/F1): the file grant is replaced by the safe scope,
        // the injected document starts on a fresh page, and its baseUrl assets still load.
        hits = [];
        expect(
            await call(toolset.browser, { action: 'navigate', id: 'browser-1', html: ASSET_HTML, baseUrl: `${origin}/` })
        ).toEqual({ id: 'browser-1', url: 'about:blank', title: 'asset-page' });

        expect([...new Set(hits)].sort()).toEqual(['/img.png', '/script.js', '/style.css']);
        expect(await toolset.userClick({ browserId: 'browser-1', selector: '#report' })).toEqual({
            browserId: 'browser-1',
            clicked: true,
            url: 'about:blank',
            title: JSON.stringify({
                bg: 'rgb(1, 2, 3)',
                img: 1,
                script: true,
                base: `${origin}/`,
                href: 'about:blank',
                origin: 'null'
            })
        });

        expect(await call(toolset.browser, { action: 'killAll' })).toEqual({ killed: ['browser-1'] });
        expect(await call(toolset.browser, { action: 'list' })).toEqual({ instances: [] });
    });

    it('renders an injected HTML source on a fresh page, and baseUrl assets really load (R2)', { timeout: 60_000 }, async () => {
        const { toolset } = createRecordingTools({ allowedHosts: LOCAL });

        // The exact DOM the report button writes: the computed background comes from the
        // stylesheet, `naturalWidth` from the image, the flag from the script, and the base
        // from the injected `<base>`. The SERVER HIT LEDGER beside it is the request proof —
        // a document that only has a correct `baseURI` cannot produce either one.
        const reportFacts = JSON.stringify({
            bg: 'rgb(1, 2, 3)',
            img: 1,
            script: true,
            base: `${origin}/`,
            // The document is parsed from memory: its address and origin are the honest
            // opaque blank ones, not the base URL.
            href: 'about:blank',
            origin: 'null'
        });
        // Chromium may ask for one image twice (a preload/decode pair), so the ledger is
        // compared as the SET of paths while the DOM facts above stay exact.
        const assetHits = (): string[] => [...new Set(hits)].sort();

        hits = [];

        // START with html + baseUrl: the fresh page is the fix for the PNA refusal an
        // explicit about:blank produced, and all three classes must reach this server.
        expect(
            await call(toolset.browser, {
                action: 'start',
                html: ASSET_HTML,
                baseUrl: `${origin}/`,
                viewport: { width: 320, height: 240 }
            })
        ).toEqual({ id: 'browser-1', url: 'about:blank', title: 'asset-page' });

        expect(assetHits()).toEqual(['/img.png', '/script.js', '/style.css']);
        expect(await toolset.userClick({ browserId: 'browser-1', selector: '#report' })).toEqual({
            browserId: 'browser-1',
            clicked: true,
            url: 'about:blank',
            title: reportFacts
        });

        const media = mediaOf(await toolset.screenshot({ browserId: 'browser-1' } as never));

        expect(media).toHaveLength(1);
        expectPng(media[0]!, 1);

        // A later navigate with raw HTML and NO base keeps the honest `about:blank` report
        // and must not fetch a relative asset from anywhere.
        hits = [];
        expect(
            await call(toolset.browser, {
                action: 'navigate',
                id: 'browser-1',
                html: '<html><body><p>next</p></body></html>'
            })
        ).toEqual({ id: 'browser-1', url: 'about:blank', title: '' });
        expect(hits).toEqual([]);

        // HTML AFTER AN HTTP DOCUMENT: the previous origin must not survive, and the fresh
        // page must still fetch every relative asset from the configured base.
        expect(
            await call(toolset.browser, { action: 'navigate', id: 'browser-1', url: pageUrl('/second.html') })
        ).toEqual({ id: 'browser-1', url: pageUrl('/second.html'), title: 'second' });

        hits = [];

        expect(
            await call(toolset.browser, { action: 'navigate', id: 'browser-1', html: ASSET_HTML, baseUrl: `${origin}/` })
        ).toEqual({ id: 'browser-1', url: 'about:blank', title: 'asset-page' });

        expect(assetHits()).toEqual(['/img.png', '/script.js', '/style.css']);
        expect(await toolset.userClick({ browserId: 'browser-1', selector: '#report' })).toEqual({
            browserId: 'browser-1',
            clicked: true,
            url: 'about:blank',
            title: reportFacts
        });
        expect(listed(await call(toolset.browser, { action: 'list' }))).toEqual([
            { id: 'browser-1', url: 'about:blank', title: reportFacts }
        ]);

        expect(await call(toolset.browser, { action: 'killAll' })).toEqual({ killed: ['browser-1'] });
    });

    // Symlink creation needs a POSIX host (Windows needs a privilege this suite cannot
    // assume). This Linux environment runs the real repro, so the skip is disclosed rather
    // than silently losing the case.
    it.skipIf(process.platform === 'win32')('refuses symlinks whose real target leaves the file grant (R2/T8)', { timeout: 60_000 }, async () => {
        const granted = join(LOCAL_DIRECTORY, 'links');
        const outside = join(LOCAL_DIRECTORY, 'links-outside');

        await rm(granted, { recursive: true, force: true });
        await rm(outside, { recursive: true, force: true });
        await mkdir(join(granted, 'inner'), { recursive: true });
        await mkdir(outside, { recursive: true });
        await writeFile(join(granted, 'style.css'), 'body{background-color:rgb(0,128,0)}', 'utf8');
        await writeFile(join(granted, 'inner', 'border.css'), 'body{border-top:7px solid rgb(0,0,0)}', 'utf8');
        await writeFile(join(granted, 'inner', 'left.css'), 'body{border-left:9px solid rgb(0,0,0)}', 'utf8');
        await writeFile(join(outside, 'secret.css'), 'body{background-color:rgb(9,9,9)}', 'utf8');
        await writeFile(join(outside, 'outside.html'), '<html><body><p>outside</p></body></html>', 'utf8');
        // An explicitly selected SOURCE whose real target is outside the logical directory.
        await symlink(join(outside, 'outside.html'), join(granted, 'alias.html'));

        // Inside links: a file and a directory symlink whose real targets stay in the grant.
        await symlink(join(granted, 'inner', 'border.css'), join(granted, 'inside-link.css'));
        await symlink(join(granted, 'inner'), join(granted, 'inside-link-dir'));
        // Escapes: a file symlink and a directory symlink pointing outside.
        await symlink(join(outside, 'secret.css'), join(granted, 'outside-link.css'));
        await symlink(outside, join(granted, 'outside-link-dir'));

        const page = join(granted, 'page.html');

        await writeFile(
            page,
            '<html><head><title>containment</title>'
                + '<link rel="stylesheet" href="style.css">'
                + '<link rel="stylesheet" href="inside-link.css">'
                + '<link rel="stylesheet" href="inside-link-dir/left.css">'
                + '<link rel="stylesheet" href="outside-link.css">'
                + '<link rel="stylesheet" href="outside-link-dir/secret.css">'
                + '<link rel="stylesheet" href="%2e%2e/links-outside/secret.css">'
                + '</head><body style="margin:0">'
                + '<button id="report" onclick="const style=getComputedStyle(document.body);'
                + 'document.title=style.backgroundColor+\':\'+style.borderTopWidth+\':\'+style.borderLeftWidth">report</button>'
                + '</body></html>',
            'utf8'
        );

        const { toolset } = createRecordingTools();

        try {
            // The document commits; the three escaping requests do not. `blockedNavigation` is
            // the report, and it names the rule rather than a host error.
            expect(await call(toolset.browser, { action: 'start', file: page })).toEqual({
                id: 'browser-1',
                url: `file://${page}`,
                title: 'containment',
                blockedNavigation:
                    "the browser refused a request this call triggered: a file: request left the active file's own directory; "
                    + "if that request was the navigation itself, the instance is now on the browser's error page, and its "
                    + 'cookies, scroll position, and form state are gone.'
            });

            // Green is the real stylesheet, 7px/9px are the two INTERNAL symlinks (file and
            // directory). The escaping sheets would have painted the body rgb(9, 9, 9).
            expect(await toolset.userClick({ browserId: 'browser-1', selector: '#report' })).toEqual({
                browserId: 'browser-1',
                clicked: true,
                url: `file://${page}`,
                title: 'rgb(0, 128, 0):7px:9px'
            });

            // THE TOP-LEVEL SEMANTICS: an escaping SOURCE symlink is refused by the same
            // rule, never served under a grant of its real (outside) parent. The registry's
            // start leg reports the HarnessError's own sentence.
            expect(
                await messageOf(call(toolset.browser, { action: 'start', file: join(granted, 'alias.html') }))
            ).toBe("browser refused the page: a file: request left the active file's own directory.");
        } finally {
            await toolset.dispose();
            await rm(granted, { recursive: true, force: true });
            await rm(outside, { recursive: true, force: true });
        }
    });

    it('refuses a missing local file before a browser is paid for (R4)', { timeout: 60_000 }, async () => {
        const { toolset, browsers } = createRecordingTools();
        const missing = join(LOCAL_DIRECTORY, 'missing.html');

        expect(await messageOf(call(toolset.browser, { action: 'start', file: missing }))).toBe(
            `browser "file" does not exist: ${missing}`
        );
        // The blank Chromium that the conservative interface opened was CLOSED, and no live
        // instance was registered.
        expect(browsers).toHaveLength(1);
        expect(await call(toolset.browser, { action: 'list' })).toEqual({ instances: [] });

        // On an EXISTING instance the preflight refuses before the goto, so the page is intact.
        // The FAILED local start consumed `browser-1` (the id space never rewinds), so the
        // blank instance is `browser-2`.
        await call(toolset.browser, { action: 'start' });
        expect(await messageOf(call(toolset.browser, { action: 'navigate', id: 'browser-2', file: missing }))).toBe(
            `browser "file" does not exist: ${missing}`
        );
        expect(listed(await call(toolset.browser, { action: 'list' }))).toEqual([
            { id: 'browser-2', url: 'about:blank', title: '' }
        ]);

        expect(await call(toolset.browser, { action: 'killAll' })).toEqual({ killed: ['browser-2'] });
    });

    it('refuses a loopback page before a Chromium is paid for, on both legs', async () => {
        // The DEFAULT posture: no `allowedHosts`, no `allowPrivateHosts`.
        const { toolset, browsers } = createRecordingTools();

        expect(await messageOf(call(toolset.browser, { action: 'start', url: pageUrl('/form.html') }))).toBe(
            'browser refuses a private or loopback URL; allow the host with the harness `browser.allowedHosts` option.'
        );
        // R1's no-leak rule, on the posture leg specifically: the gate runs before the launcher
        // (./instances.ts:337-346), so a refusal is not a browser that opened and closed.
        expect(browsers).toHaveLength(0);
        expect(await call(toolset.browser, { action: 'list' })).toEqual({ instances: [] });

        // `about:blank` needs no posture at all, so the instance opens — and the navigate leg is
        // gated by the same rule, through `gatePageUrl` on the way in (./instances.ts:409-414).
        await call(toolset.browser, { action: 'start' });

        expect(await messageOf(call(toolset.browser, { action: 'navigate', id: 'browser-1', url: pageUrl('/second.html') }))).toBe(
            'browser refuses a private or loopback URL; allow the host with the harness `browser.allowedHosts` option.'
        );
        // A refused navigate leaves the instance where it was: the refusal is about the url, and a
        // browser the agent did not lose is the difference between a retry and a re-start.
        expect(listed(await call(toolset.browser, { action: 'list' }))).toEqual([
            { id: 'browser-1', url: 'about:blank', title: '' }
        ]);
        expect(browsers).toHaveLength(1);

        await call(toolset.browser, { action: 'killAll' });
    });

    it('is gated by the same rule a capture runs, in the page that makes the requests', async () => {
        const { toolset } = createRecordingTools({ allowedHosts: LOCAL });
        const before = hits.length;

        // The document is on the allowed host; its stylesheet is the same server under the
        // `localhost` spelling, which the gate has never seen as the same host.
        //
        // THE REFUSAL IS REPORTED, NOT SWALLOWED (2026-11-29 review, F2). The navigation itself
        // COMMITTED — the document was allowed — so the verb succeeded and used to report a clean
        // `{id,url,title}` while one of the page's requests had been aborted. `blockedNavigation`
        // is now the clause that says so, naming the RULE and never the refused URL
        // (../../engine/types/index.ts `UserClickResult.blockedNavigation`, and the same field on
        // this arm of `BrowserToolResult`). The whole object is pinned because this is the
        // real-Chromium proof that the launcher's per-op window, the route gate's write
        // (./playwright.ts:2060-2067) and the registry's read (./instances.ts:154-163) are wired
        // through the tool layer — a fake can pin the plumbing, only Chromium can pin this.
        expect(await call(toolset.browser, { action: 'start', url: pageUrl('/sub.html') })).toEqual({
            id: 'browser-1',
            url: pageUrl('/sub.html'),
            title: 'sub',
            blockedNavigation:
                'the browser refused a request this call triggered: the address is private or loopback, ' +
                'which browser refuses unless the host is in `allowedHosts`; if that request was the ' +
                "navigation itself, the instance is now on the browser's error page, and its cookies, " +
                'scroll position, and form state are gone.'
        });

        // The wait belongs to the capture: `screenshot` settles before it looks, which is when a
        // stylesheet request would have arrived.
        expect(mediaOf(await toolset.screenshot({ browserId: 'browser-1' } as never))).toHaveLength(1);

        const seen = hits.slice(before);

        // The document arrived, the refused subresource never did. This is the claim a fake
        // cannot make: `context.route` + the shared gate (./playwright.ts:2021-2042) aborts the
        // request before the server is asked.
        expect(seen.filter((path) => path === '/sub.html')).toEqual(['/sub.html']);
        expect(seen.filter((path) => path === '/style.css')).toEqual([]);
    });

    it('evicts an instance the browser closed without being asked', async () => {
        const { toolset, browsers } = createRecordingTools({ allowedHosts: LOCAL });

        await call(toolset.browser, { action: 'start', url: pageUrl('/second.html') });

        expect(listed(await call(toolset.browser, { action: 'list' }))).toEqual([
            { id: 'browser-1', url: pageUrl('/second.html'), title: 'second' }
        ]);

        await closeBrowserOutOfBand(browsers[0]!);

        // The registry learns about it through `handle.onDisconnect` → `browser.on('disconnected')`
        // (./playwright.ts:2214-2220), and eviction is the listener's job. `instances.size()` is
        // the registry's own synchronous view (./instances.ts:600), so the poll reads state rather
        // than racing it, and the poll is waiting for the browser's timing, not the registry's.
        const live = await waitFor(
            () => toolset.instances.size(),
            (value) => value === 0
        );

        expect(live).toBe(0);

        // And the id is then reported dead, in the sentence that says so. An interaction verb
        // says the same thing, so no door leaves the model guessing.
        expect(await messageOf(toolset.screenshot({ browserId: 'browser-1' } as never))).toBe(
            'screenshot needs a live browser instance: "browser-1" is not one, and the browser tool\'s action "list" reports the live ids.'
        );
        expect(await messageOf(toolset.userClick({ browserId: 'browser-1', selector: '#go' }))).toBe(
            'userClick needs a live browser instance: "browser-1" is not one, and the browser tool\'s action "list" reports the live ids.'
        );
    });

    it('closes every live instance when the toolset is disposed, and refuses to re-spawn', async () => {
        const { toolset, browsers } = createRecordingTools({ allowedHosts: LOCAL });

        await call(toolset.browser, { action: 'start', url: pageUrl('/form.html') });
        await call(toolset.browser, { action: 'start', url: pageUrl('/second.html') });

        expect(browsers).toHaveLength(2);

        await toolset.dispose();

        // Both Chromium processes were closed by `dispose` (`closeEntry` → the handle's
        // page → context → browser teardown, ./playwright.ts:2169-2212), so neither can answer
        // again: the ids are gone from the registry and the registry will not mint new ones.
        expect(await call(toolset.browser, { action: 'list' })).toEqual({ instances: [] });
        expect(await messageOf(call(toolset.browser, { action: 'start' }))).toBe(
            'browser cannot start an instance: this harness is disposed, and a disposed harness does not re-spawn browsers.'
        );
        expect(await messageOf(toolset.screenshot({ browserId: 'browser-2' } as never))).toBe(
            'screenshot needs a live browser instance: "browser-2" is not one, and the browser tool\'s action "list" reports the live ids.'
        );

        // A disposed registry does not answer the process-wide door either: `dispose` removes it
        // from the set first (./instances.ts:570), so `closeBrowserInstances()` in `afterAll`
        // cannot be what closed these browsers.
        await closeBrowserInstances();
        expect(await messageOf(call(toolset.browser, { action: 'start' }))).toBe(
            'browser cannot start an instance: this harness is disposed, and a disposed harness does not re-spawn browsers.'
        );
    });
});
