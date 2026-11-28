// The screenshot REQUEST GATE (spec §6) — SSRF verdicts, and the Chromium wiring that
// makes them apply to every request.
//
// Why the two halves of this file are here together: §6's rule is "gate EVERY request,
// not only the top-level URL", and that rule has two independent failure modes. The
// verdict function can be right while the wiring only covers the navigation, or the
// wiring can be right while the verdict table is wrong. So:
//
//   1. `createScreenshotRouteGate` is URL-in / decision-out, so its whole truth table is
//      pinned offline with literal URLs and an INJECTED resolver (the same
//      `dns.lookup` seam `fetch` uses — the suite never touches the network or DNS).
//   2. The wiring is pinned against a FAKE Playwright (the structural
//      `PlaywrightModuleLike` the engine already defines, which is exactly the shape a
//      test implements — playwright.ts:71-80 says so). A fake ROUTE object carries the
//      tiny surface the engine actually touches (`route.request().url()`,
//      `route.abort()`, `route.continue()`), and a fake CONTEXT records when
//      `context.route('**/*', …)` was installed relative to the navigation. Driving the
//      REAL `createPlaywrightEngine` over a REAL `createBrowserPool` is what proves the
//      gate runs per request, before navigation, and that a refusal reaches the model as
//      the RULE rather than as Chromium's `net::ERR_FAILED` (§10 criteria 5 and 6 are
//      about the answer, not only the block).
//
// Everything is exact: decisions are whole `{action, reason}` objects, the reason
// constants are re-typed here (they are module-private in playwright.ts:367-372, which
// is deliberate — they are model-facing prose) so a wording change fails this file, and
// the fake's event log is an exact array.

import { describe, expect, it, vi } from 'vitest';
import {
    createAddressResolver,
    createBrowserPool,
    createPlaywrightEngine,
    createScreenshotRouteGate,
    isHostAllowed,
    launchKeyFor,
    resolveFileSource
} from './playwright';
import type {
    PlaywrightBrowserLike,
    PlaywrightContextLike,
    PlaywrightModuleLike,
    PlaywrightPageLike,
    PlaywrightRouteLike,
    ScreenshotRouteDecision
} from './playwright';
import type { ScreenshotCaptureSpec, ScreenshotResolvedRequest } from '../../types';

// The four gate sentences, mirrored from playwright.ts:367-372. They are NOT exported
// there (they are model-facing text, not an API), so the test owns a copy and a drift in
// either direction fails here — which is the point.
const PRIVATE_HOST_REASON =
    'the address is private or loopback, which screenshot refuses unless the host is in `allowedHosts`';
const RESOLVED_PRIVATE_REASON =
    'the name resolves to a private or loopback address, which screenshot refuses unless the host is in `allowedHosts`';
const FILE_SCOPE_REASON = "a file: request left the captured file's own directory";
const SCHEME_REASON = 'the request scheme is not allowed for a screenshot';

// ---------------------------------------------------------------------------
// 1. The verdict table
// ---------------------------------------------------------------------------

describe('createScreenshotRouteGate — the http(s) table', () => {
    it('refuses every private, loopback, link-local and metadata address form', async () => {
        // One gate, default posture: no allowlist, no `allowPrivateHosts`, no resolver —
        // i.e. the address-FORM gate that runs even when `dns: { off: true }`.
        const gate = createScreenshotRouteGate({ mode: 'url' });
        const expected: ScreenshotRouteDecision = { action: 'abort', reason: PRIVATE_HOST_REASON };

        for (const url of [
            'http://127.0.0.1:8765/x',
            'http://localhost/x',
            // The cloud metadata endpoint, the reason §6 exists.
            'http://169.254.169.254/latest/meta-data/',
            'http://10.0.0.5/x',
            'http://[::1]/x',
            // CGNAT (RFC 6598 100.64.0.0/10) — the range a `100.64.` prefix test misses.
            'http://100.127.255.255/x',
            // An IPv4-mapped literal: WHATWG normalises it to `::ffff:7f00:1`, so the
            // verdict has to survive the notation change.
            'http://[::ffff:127.0.0.1]/x',
            // Private FORMS beyond the brief's list, pinned because each is a distinct
            // branch of `isPrivateHost`.
            'http://192.168.4.1/x',
            'http://0.0.0.0/x',
            'http://app.localhost/x',
            'https://[fd00::1]/x'
        ]) {
            expect(await gate(url)).toEqual(expected);
        }
    });

    it('allows a public host with no resolver wired, and records that as the documented F16 state', async () => {
        // With `resolve` omitted the second gate does not run at all, so a public NAME
        // whose A record is private still passes. That is `resolvePublicHost`'s
        // documented OPTIONAL gate (webfetch/request.ts:778-786) and the honest limit of
        // a `dns: { off: true }` posture — pinned as a decision, not prose.
        const gate = createScreenshotRouteGate({ mode: 'url' });

        expect(await gate('https://example.com/')).toEqual({ action: 'continue' });
        expect(await gate('https://cdn.example.org:8443/a/b.png')).toEqual({ action: 'continue' });
    });

    it('refuses a public name whose resolved address is private, once per host', async () => {
        // The rebinding second gate. The resolver is injected, so this stays offline.
        const lookup = vi.fn(async () => ['169.254.169.254']);
        const gate = createScreenshotRouteGate({ mode: 'url', resolve: lookup });

        expect(await gate('https://metadata.example/latest')).toEqual({
            action: 'abort',
            reason: RESOLVED_PRIVATE_REASON
        });

        // Per-capture DNS cache (playwright.ts:376-379): subresource fan-out hits the same
        // host dozens of times, and re-resolving each one both costs a round-trip and lets
        // a round-robin name answer differently mid-capture.
        expect(await gate('https://metadata.example/one.png')).toEqual({
            action: 'abort',
            reason: RESOLVED_PRIVATE_REASON
        });
        expect(lookup).toHaveBeenCalledTimes(1);
        expect(lookup).toHaveBeenCalledWith('metadata.example');
    });

    it('lets a public name with a public address through the resolver gate', async () => {
        const lookup = vi.fn(async () => ['93.184.216.34']);
        const gate = createScreenshotRouteGate({ mode: 'url', resolve: lookup });

        expect(await gate('https://example.com/')).toEqual({ action: 'continue' });
        expect(lookup).toHaveBeenCalledTimes(1);
    });

    it('fails OPEN when the resolver throws — a DNS failure is never a private verdict', async () => {
        // §6's last line and `resolvePublicHost`'s contract: "a resolver failure is
        // fail-open, not a private verdict". A suite (or a runtime) without a working
        // `node:dns` must not read as "everything is localhost".
        const gate = createScreenshotRouteGate({
            mode: 'url',
            resolve: vi.fn(async () => {
                throw new Error('ENOTFOUND');
            })
        });

        expect(await gate('https://example.com/')).toEqual({ action: 'continue' });

        // An empty answer is "no addresses", which is also not a private verdict.
        const empty = createScreenshotRouteGate({ mode: 'url', resolve: async () => [] });

        expect(await empty('https://example.com/')).toEqual({ action: 'continue' });
    });

    it('lets an allowed host through whether or not it is private', async () => {
        // §6: "A private host must match the allowlist" — the allowlist outranks the
        // posture, and that is the local-dev escape hatch (§10 criterion 5).
        const gate = createScreenshotRouteGate({ mode: 'url', allowedHosts: ['127.0.0.1'] });

        expect(await gate('http://127.0.0.1:8765/x')).toEqual({ action: 'continue' });
        expect(await gate('http://10.0.0.5/x')).toEqual({
            action: 'abort',
            reason: PRIVATE_HOST_REASON
        });
    });

    it('does not let a `*.suffix` entry claim the apex, and does let a leading-dot entry', async () => {
        // The security-relevant question ("does `*.corp.internal` cover the corp apex?")
        // answered with an executable difference, using hosts that are private by FORM
        // (`.localhost`) so the allowlist is the ONLY thing that could allow them.
        const wildcard = createScreenshotRouteGate({ mode: 'url', allowedHosts: ['*.localhost'] });

        expect(await wildcard('http://app.localhost/x')).toEqual({ action: 'continue' });
        expect(await wildcard('http://localhost/x')).toEqual({
            action: 'abort',
            reason: PRIVATE_HOST_REASON
        });

        const dotted = createScreenshotRouteGate({ mode: 'url', allowedHosts: ['.localhost'] });

        expect(await dotted('http://localhost/x')).toEqual({ action: 'continue' });
        expect(await dotted('http://app.localhost/x')).toEqual({ action: 'continue' });
    });

    it('allows anything private when the operator set allowPrivateHosts', async () => {
        // The blunt override, and it also short-circuits the resolver gate: an operator
        // who allows private addresses has no use for a second DNS round-trip.
        const gate = createScreenshotRouteGate({
            mode: 'url',
            allowPrivateHosts: true,
            resolve: vi.fn(async () => ['127.0.0.1'])
        });

        expect(await gate('http://127.0.0.1:8765/x')).toEqual({ action: 'continue' });
        expect(await gate('https://metadata.example/latest')).toEqual({ action: 'continue' });
    });
});

describe('isHostAllowed — the allowlist vocabulary', () => {
    it('matches an exact host case- and bracket-insensitively, and ignores a trailing dot', () => {
        expect(isHostAllowed('example.com', ['example.com'])).toBe(true);
        expect(isHostAllowed('EXAMPLE.com.', ['example.com'])).toBe(true);
        expect(isHostAllowed('example.com', ['EXAMPLE.COM.'])).toBe(true);
        // An IPv6 literal is compared with its brackets stripped, which is how
        // `URL#hostname` spells it and how `isPrivateHost` reads it.
        expect(isHostAllowed('[::1]', ['::1'])).toBe(true);
        expect(isHostAllowed('::1', ['[::1]'])).toBe(true);
        // Whitespace in a hand-written config entry is not part of the host.
        expect(isHostAllowed('  example.com  ', ['example.com'])).toBe(true);
    });

    it('matches every subdomain of a `*.suffix` entry but never the suffix itself', () => {
        // The rule, stated in the code comment at playwright.ts:288-297 and pinned here in
        // all four directions: children yes, apex no, deeper children yes, lookalikes no.
        expect(isHostAllowed('dev.example.com', ['*.example.com'])).toBe(true);
        expect(isHostAllowed('a.b.example.com', ['*.example.com'])).toBe(true);
        expect(isHostAllowed('example.com', ['*.example.com'])).toBe(false);
        expect(isHostAllowed('notexample.com', ['*.example.com'])).toBe(false);
        expect(isHostAllowed('example.community', ['*.example.com'])).toBe(false);
    });

    it('takes the apex for a leading-dot entry, the DNS idiom for "this domain and under"', () => {
        expect(isHostAllowed('example.com', ['.example.com'])).toBe(true);
        expect(isHostAllowed('dev.example.com', ['.example.com'])).toBe(true);
        expect(isHostAllowed('notexample.com', ['.example.com'])).toBe(false);
    });

    it('answers false for no entries, empty entries, and an empty host', () => {
        expect(isHostAllowed('example.com', undefined)).toBe(false);
        expect(isHostAllowed('example.com', [])).toBe(false);
        expect(isHostAllowed('example.com', ['', '   '])).toBe(false);
        expect(isHostAllowed('', ['example.com'])).toBe(false);
        expect(isHostAllowed('[]', ['example.com'])).toBe(false);
    });
});

describe('createScreenshotRouteGate — schemes and file: confinement', () => {
    it('allows the page-internal schemes unconditionally', async () => {
        // `about:` is the blank document and `data:`/`blob:` are bytes the page already
        // holds: no network and no disk reach. Refusing `data:` would break most real
        // pages while adding nothing to the surface.
        const gate = createScreenshotRouteGate({ mode: 'url' });

        for (const url of [
            'about:blank',
            'about:srcdoc',
            'data:image/svg+xml,%3Csvg%3E',
            'blob:https://example.com/5f2e-1',
            // A `data:` URL whose payload mentions a private host is still just bytes.
            'data:text/html;base64,MTI3LjAuMC4x'
        ]) {
            expect(await gate(url)).toEqual({ action: 'continue' });
        }
    });

    it('aborts every other scheme, and anything with no scheme at all', async () => {
        // §6: "abort every other scheme". A one-shot render has no use for ws:/ftp:, and
        // each extra scheme is a channel the operator did not consider.
        const gate = createScreenshotRouteGate({ mode: 'url' });
        const expected: ScreenshotRouteDecision = { action: 'abort', reason: SCHEME_REASON };

        for (const url of [
            'ftp://example.com/pub/file.txt',
            'ws://example.com/socket',
            'wss://example.com/socket',
            'chrome-extension://abcdefgh/background.html',
            // No scheme: a scheme-relative or bare host, neither of which a gate can read
            // an authority out of.
            'example.com/x',
            '//example.com/x',
            // An unparseable authority of an otherwise legal scheme.
            'https://'
        ]) {
            expect(await gate(url)).toEqual(expected);
        }

        // The scheme is case-insensitive, and an uppercase spelling must not smuggle a
        // private literal past the address check.
        expect(await gate('HTTP://127.0.0.1/x')).toEqual({ action: 'abort', reason: PRIVATE_HOST_REASON });
    });

    it('refuses file: outside file mode, because a url or html page has no reason to read the disk', async () => {
        for (const mode of ['url', 'html'] as const) {
            const gate = createScreenshotRouteGate({ mode });

            expect(await gate('file:///etc/passwd')).toEqual({ action: 'abort', reason: SCHEME_REASON });
        }
    });

    it('confines file: to the captured file\'s own directory in file mode', async () => {
        // The §6 rule with its two worked examples: the sibling `.css` next to the
        // captured `.html` is THE common case, and `../escape` is what the boundary is for.
        const gate = createScreenshotRouteGate({
            mode: 'file',
            fileDirectory: '/srv/pages/report.html'.slice(0, '/srv/pages/report.html'.lastIndexOf('/'))
        });

        expect(await gate('file:///srv/pages/report.html')).toEqual({ action: 'continue' });
        expect(await gate('file:///srv/pages/style.css')).toEqual({ action: 'continue' });
        expect(await gate('file:///srv/pages/assets/app.js')).toEqual({ action: 'continue' });

        // `../escape.css` resolves out of the directory, and so does a sibling of the
        // directory itself. The prefix carries the trailing separator precisely so a
        // directory name that is a string-prefix of a FILE name cannot leak: `/srv/pages`
        // is inside the prefix, `/srv/pages.secret` is not.
        for (const url of [
            'file:///srv/escape.css',
            'file:///etc/passwd',
            'file:///srv/pages.secret/style.css'
        ]) {
            expect(await gate(url)).toEqual({ action: 'abort', reason: FILE_SCOPE_REASON });
        }

        // A hand-written subresource URL that disagrees about percent-encoding fails
        // CLOSED — an abort, never an accidental disk read (playwright.ts:393-398).
        expect(await gate('file:///srv/pages%2Fstyle.css')).toEqual({
            action: 'abort',
            reason: FILE_SCOPE_REASON
        });
    });

    it('refuses every file: request when the containment directory is unknown', async () => {
        // No boundary means no containment claim, so the narrower answer is to refuse
        // rather than to trust the page's own file paths.
        const gate = createScreenshotRouteGate({ mode: 'file' });

        expect(await gate('file:///srv/pages/style.css')).toEqual({
            action: 'abort',
            reason: FILE_SCOPE_REASON
        });
    });
});

describe('resolveFileSource — the boundary the file gate enforces', () => {
    it('resolves a relative path against the working directory and derives url + directory together', async () => {
        // `path`, `url` and `directory` come from ONE resolution, which is what keeps the
        // gate's boundary from disagreeing with the path that was navigated to
        // (playwright.ts:211-236).
        const resolved = await resolveFileSource('docs/page.html');

        expect(resolved.path).toBe(`${process.cwd()}/docs/page.html`);
        expect(resolved.url).toBe(`file://${process.cwd()}/docs/page.html`);
        expect(resolved.directory).toBe(`${process.cwd()}/docs`);
    });

    it('keeps an absolute path absolute, with its own directory as the boundary', async () => {
        const resolved = await resolveFileSource('/srv/pages/report.html');

        expect(resolved.path).toBe('/srv/pages/report.html');
        expect(resolved.url).toBe('file:///srv/pages/report.html');
        expect(resolved.directory).toBe('/srv/pages');
    });

    it('answers the same resolver shape `createAddressResolver` promises', async () => {
        // What the harness wires into `createPlaywrightEngine({ resolver })` is a FACTORY:
        // it yields the `DnsLookup` the gate holds, or `undefined` when there is no
        // resolver to hold. `off: true` and an injected lookup are the two branches that
        // settle without ever importing `node:dns`, so they are pinned as exact values.
        const off = createAddressResolver({ off: true });

        expect(await off()).toBeUndefined();

        const lookup = async () => ['93.184.216.34'];

        expect(await createAddressResolver({ lookup })()).toBe(lookup);

        // The third branch is the lazy `node:dns/promises` import, which DOES exist in
        // this Node runtime: the factory settles to a function, and the gate then runs the
        // second pass for real. A runtime whose import throws settles to `undefined`
        // instead, which the gate reads as "no second gate" — the same fail-open answer
        // `off: true` gives, pinned above. Nothing below calls the lookup, so the suite
        // never asks DNS a question.
        expect(typeof (await createAddressResolver()())).toBe('function');
    });
});

// ---------------------------------------------------------------------------
// 2. The wiring: a fake Chromium driven by the REAL engine and the REAL pool
// ---------------------------------------------------------------------------

// What the fake records, in the order it happened. `route` is the `context.route`
// registration itself; the gate is only real if it lands BEFORE the navigation.
// `context:on:<event>` / `page:on:<event>` are the EVENT-listener registrations
// (`context.on('page')` for popups, `page.on('dialog')` for dialogs,
// playwright.ts:1069-1077) — recorded rather than no-oped so a deleted registration
// fails an assertion instead of passing silently.
type FakeEvent = string;

type FakeRoute = PlaywrightRouteLike & {
    url: string;
    aborts: number;
    continues: number;
};

// The tiny route object the engine's handler touches: `route.request().url()`,
// `route.abort()`, `route.continue()` — nothing else (playwright.ts:81-85).
const fakeRoute = (url: string): FakeRoute => {
    const route: FakeRoute = {
        url,
        aborts: 0,
        continues: 0,
        request: () => ({ url: () => url }),
        abort: () => {
            route.aborts += 1;
        },
        continue: () => {
            route.continues += 1;
        }
    };

    return route;
};

type FakeOptions = {
    // What `page.goto`/`setContent` does on top of the interception. A real Chromium whose
    // navigation was aborted by the route handler rejects the navigation with
    // `net::ERR_FAILED`, and the test that pins the failure SENTENCE needs to reproduce
    // exactly that.
    navigate?: (url: string) => void;
    // What `page.screenshot` returns; throwing is how the clip-fallback path is provoked.
    shot?: (options: Record<string, unknown>) => Uint8Array;
    // What `page.evaluate` answers (the geometry script for `measure`).
    geometry?: { width: number; height: number };
};

const createFakeChromium = (events: FakeEvent[], options: FakeOptions = {}) => {
    const pageCalls: Array<{ method: string; options: Record<string, unknown> }> = [];
    const contextOptions: Array<Record<string, unknown>> = [];
    const launchOptions: Array<Record<string, unknown>> = [];
    const viewportSizes: Array<{ width: number; height: number }> = [];
    const routes: FakeRoute[] = [];
    let routeHandler: ((route: PlaywrightRouteLike) => void | Promise<void>) | undefined;
    let scrollY: number | undefined;

    // An `on()` registration: the label lands in `events` (so ORDER relative to the route
    // and the navigation is pinned), and the handler is kept so a test can fire it the way
    // Chromium does. A no-op `on` would let §6's popup-closing and dialog-dismissal be
    // deleted from playwright.ts:1069-1077 with this whole file still green.
    const listeners: Array<{ target: 'context' | 'page'; event: string; handler: (...args: any[]) => void }> = [];
    const on = (target: 'context' | 'page') => (event: string, handler: (...args: any[]) => void) => {
        events.push(`${target}:on:${event}`);
        listeners.push({ target, event, handler });
    };

    // One interception: build the fake route, hand it to the handler the engine installed,
    // and report whether the gate aborted it. Both `page.goto` (the navigation, which
    // Playwright routes BEFORE it resolves) and the explicit per-request feeds below use
    // this one path, so a test cannot accidentally pin a wiring that real Chromium does not
    // have.
    const intercept = async (url: string): Promise<FakeRoute> => {
        const route = fakeRoute(url);

        routes.push(route);
        await Promise.resolve(routeHandler?.(route));

        return route;
    };

    const page: PlaywrightPageLike = {
        goto: async (url) => {
            events.push('goto');
            pageCalls.push({ method: 'goto', options: { url } });

            const route = await intercept(url);

            if (route.aborts > 0) throw new Error(`page.goto: net::ERR_FAILED at ${url}`);

            options.navigate?.(url);
        },
        setContent: async (html) => {
            events.push('setContent');
            pageCalls.push({ method: 'setContent', options: { html } });
            options.navigate?.(html);
        },
        screenshot: async (init) => {
            const spec = (init ?? {}) as Record<string, unknown>;

            events.push(spec.clip === undefined ? 'screenshot' : 'screenshot:clip');
            pageCalls.push({ method: 'screenshot', options: spec });

            if (options.shot === undefined) return new Uint8Array([1]);

            return options.shot(spec);
        },
        evaluate: async (script, ...args) => {
            events.push('evaluate');

            if (typeof script === 'string' && script.includes('scrollHeight')) {
                return options.geometry ?? { width: 1280, height: 720 };
            }

            // The `window.scrollTo(0, y)` of the tile fallback, recorded so the fallback
            // can be pinned as "it did scroll to the band".
            if (typeof script === 'function' && String(script).includes('scrollTo')) {
                scrollY = args[0] as number;
            }

            return undefined;
        },
        setViewportSize: async (size) => {
            viewportSizes.push(size);
        },
        waitForSelector: async (selector) => {
            events.push(`waitForSelector:${selector}`);
        },
        // `page.on('dialog', …)` — recorded, see `on` above (playwright.ts:1075).
        on: on('page'),
        close: async () => {
            events.push('page:close');
        }
    };

    const context: PlaywrightContextLike = {
        newPage: async () => {
            events.push('newPage');

            return page;
        },
        route: async (pattern, handler) => {
            events.push(`route:${pattern}`);
            routeHandler = handler;
        },
        // `context.on('page', …)` — recorded, see `on` above (playwright.ts:1069).
        on: on('context'),
        close: async () => {
            events.push('context:close');
        }
    };

    const browser: PlaywrightBrowserLike = {
        newContext: async (init) => {
            events.push('newContext');
            contextOptions.push(init ?? {});

            return context;
        },
        close: async () => {
            events.push('browser:close');
        }
    };

    const module: PlaywrightModuleLike = {
        chromium: {
            launch: async (init) => {
                events.push('launch');
                launchOptions.push(init ?? {});

                return browser;
            },
            connectOverCDP: async (endpoint) => {
                events.push(`connectOverCDP:${endpoint}`);

                return browser;
            }
        }
    };

    return {
        module,
        // The engine's own capture page, so a test can hand the popup handler the SAME
        // object and prove the `popup === page` guard.
        page,
        contextOptions,
        launchOptions,
        pageCalls,
        viewportSizes,
        routes,
        scrollYOf: () => scrollY,
        // Feeds one URL through the handler the engine installed, and waits for the
        // decision to have been applied — Playwright awaits the handler the same way.
        gate: async (url: string) => {
            const route = fakeRoute(url);

            routes.push(route);
            await Promise.resolve(routeHandler?.(route));

            return route;
        },
        handlerInstalled: () => routeHandler !== undefined,
        // The handler registered for one `target`+`event`, or undefined when the engine
        // never registered one. The `events` order below pins WHICH registrations exist
        // (exactly `page` on the context and `dialog` on the page); this accessor lets a
        // test prove each handler still DOES something (closes the popup, dismisses the
        // dialog) rather than merely being present.
        listener: (target: 'context' | 'page', event: string) =>
            listeners.find((entry) => entry.target === target && entry.event === event)?.handler
    };
};

// One canonical resolved request (the shape `tools/browser/index.ts` builds after
// validation), written literally so the pins below are about the engine, not the tool.
const urlRequest = (init: Partial<ScreenshotResolvedRequest> = {}): ScreenshotResolvedRequest => ({
    source: { mode: 'url', url: 'https://example.com/' },
    viewport: { width: 1280, height: 720, deviceScaleFactor: 1 },
    fullPage: false,
    waitUntil: 'load',
    delayMs: 0,
    timeoutMs: 30_000,
    colorScheme: 'light',
    maxBytes: 0,
    ...init
});

const fakePool = (fake: ReturnType<typeof createFakeChromium>) =>
    createBrowserPool({ loadModule: async () => fake.module });

// A resolver that never asks DNS, so the fake captures stay offline whatever the host.
const noResolver = async () => undefined;

describe('createPlaywrightEngine — the wiring §6 and §5 require', () => {
    it('installs the gate on the context before any navigation, and opens the context with the requested posture', async () => {
        const events: FakeEvent[] = [];
        const fake = createFakeChromium(events);
        const pool = fakePool(fake);
        const engine = createPlaywrightEngine({}, { pool, resolver: noResolver });

        const session = await engine.open(urlRequest());

        // §5 step 2 + §6 "gate EVERY request": the `**/*` handler exists before the
        // navigation, on the CONTEXT (so popups and frames are covered too), and the
        // settlement script runs after it. The two `on:` entries are §6's popup-closing
        // and dialog-dismissal registrations (playwright.ts:1069-1077), pinned as EXACTLY
        // these two on these two objects and in this order: AFTER `newPage` —
        // `context.on('page')` also fires for the page `newPage()` just made, so a handler
        // installed before it would close the capture target — and BEFORE the route and the
        // navigation, so a popup or dialog raised during the load already has one.
        expect(events).toEqual([
            'launch',
            'newContext',
            'newPage',
            'context:on:page',
            'page:on:dialog',
            'route:**/*',
            'goto',
            'evaluate'
        ]);
        expect(fake.handlerInstalled()).toBe(true);

        // The context posture of §5 step 1 + the service-worker/download refusals of §6:
        // a service worker is a bypass route around `context.route`, and a download would
        // stall a call nobody is waiting for.
        expect(fake.contextOptions).toEqual([
            {
                viewport: { width: 1280, height: 720 },
                deviceScaleFactor: 1,
                colorScheme: 'light',
                serviceWorkers: 'block',
                acceptDownloads: false
            }
        ]);
        expect(fake.launchOptions).toEqual([{ headless: true }]);

        // The navigation carries §3's `waitUntil` and the call's hard bound.
        expect(fake.pageCalls[0]).toEqual({ method: 'goto', options: { url: 'https://example.com/' } });

        // The registrations are not decorative — the fake RECORDS the handlers, so each is
        // fired here the way Chromium fires it. Deleting a registration, registering it on
        // the wrong object, or emptying its body all fail below.
        const popupHandler = fake.listener('context', 'page');
        expect(popupHandler).toBeTypeOf('function');

        const closed: string[] = [];
        popupHandler?.({ close: () => closed.push('popup') });
        expect(closed).toEqual(['popup']);

        // The `popup === page` guard (playwright.ts:1070): the handler also sees the page
        // `newPage()` made, and closing THAT would destroy the capture target — so the
        // engine's own page must not be closed.
        popupHandler?.(fake.page);
        expect(events).not.toContain('page:close');

        const dialogHandler = fake.listener('page', 'dialog');
        expect(dialogHandler).toBeTypeOf('function');

        const dismissed: string[] = [];
        dialogHandler?.({ dismiss: () => dismissed.push('dialog') });
        expect(dismissed).toEqual(['dialog']);

        await session.close();
        await pool.closeAll();
    });

    it('refuses a private top-level URL with the RULE, not with net::ERR_FAILED', async () => {
        // §10 criteria 5 and 6 are about the ANSWER the model gets. Chromium reports a
        // blocked navigation as `net::ERR_FAILED`, which names neither the rule nor the
        // `allowedHosts` escape hatch, so the engine keeps the first gate refusal and
        // puts it in the sentence (playwright.ts:905-917).
        const events: FakeEvent[] = [];
        const fake = createFakeChromium(events, {
            // What Chromium really does once the route handler aborted the document.
            navigate: () => {
                throw new Error('page.goto: net::ERR_FAILED at http://127.0.0.1:8765/x');
            }
        });
        const pool = fakePool(fake);
        const engine = createPlaywrightEngine({}, { pool, resolver: noResolver });

        await expect(engine.open(urlRequest({ source: { mode: 'url', url: 'http://127.0.0.1:8765/x' } }))).rejects.toThrow(
            `screenshot refused the page: ${PRIVATE_HOST_REASON}.`
        );

        await pool.closeAll();
    });

    it('applies the gate per request: a public page continues and a private subresource is aborted', async () => {
        // §6 R6: the whole point of routing on the CONTEXT. One capture, one gate
        // instance, three requests — the fake routes observe exactly the actions the real
        // browser would take.
        const events: FakeEvent[] = [];
        const fake = createFakeChromium(events);
        const pool = fakePool(fake);
        const engine = createPlaywrightEngine({}, { pool, resolver: noResolver });

        const session = await engine.open(urlRequest());

        expect((await fake.gate('https://example.com/')).continues).toBe(1);
        expect((await fake.gate('https://cdn.example.com/app.js')).continues).toBe(1);

        const sub = await fake.gate('http://evil.example/img.png');

        // `evil.example` is public by FORM, so without a resolver it continues; the
        // private literal is the case that must abort mid-capture.
        expect(sub.continues).toBe(1);

        const privateSub = await fake.gate('http://169.254.169.254/latest/meta-data/');

        expect(privateSub.aborts).toBe(1);
        expect(privateSub.continues).toBe(0);

        // A redirect hop re-enters routing per hop (§6 "follows redirects"), and the hop
        // to a private address is refused on its own verdict — the public origin does not
        // license the destination.
        const hop = await fake.gate('http://10.0.0.5/redirected');

        expect(hop.aborts).toBe(1);

        // The allowlist posture is per harness configuration, so the SAME capture with
        // `allowedHosts` lets the local dev server in (§10 criterion 5, at the engine
        // level rather than only at the tool's argument check).
        const allowedEvents: FakeEvent[] = [];
        const allowedFake = createFakeChromium(allowedEvents);
        const allowedPool = fakePool(allowedFake);
        const allowedEngine = createPlaywrightEngine(
            { allowedHosts: ['127.0.0.1'] },
            { pool: allowedPool, resolver: noResolver }
        );

        const allowedSession = await allowedEngine.open(urlRequest({ source: { mode: 'url', url: 'http://127.0.0.1:8765/x' } }));
        const local = await allowedFake.gate('http://127.0.0.1:8765/x');

        expect(local.continues).toBe(1);
        expect(local.aborts).toBe(0);

        await session.close();
        await allowedSession.close();
        await pool.closeAll();
        await allowedPool.closeAll();
    });

    it('captures each rung with §5 step 7, and makes a tile clip document-relative via fullPage', async () => {
        const events: FakeEvent[] = [];
        const fake = createFakeChromium(events);
        const pool = fakePool(fake);
        const engine = createPlaywrightEngine({}, { pool, resolver: noResolver });

        const session = await engine.open(urlRequest({ fullPage: true }));

        // A rung of the fitter's ladder, spelled with the engine's OWN contract type so a
        // future drift in `ScreenshotCaptureSpec` is a compile error here rather than a
        // silent widening of what the tool may ask for.
        const tileRung: ScreenshotCaptureSpec = {
            type: 'png',
            scale: 'device',
            clip: { x: 0, y: 10_000, width: 1_280, height: 10_000 }
        };

        const rung = await session.capture({ type: 'jpeg', scale: 'css', quality: 70 });

        // `animations: 'disabled'` and `caret: 'hide'` are determinism, not decoration: a
        // looping animation makes the image a frame nobody chose. `timeout` carries the
        // call's bound so a hung capture cannot outlive `timeoutMs`.
        // (`pageCalls[pageCalls.length - 1]` rather than `.at(-1)`: the package's tsconfig
        // lib list stops before es2022, so `.at` is not in the type environment.)
        expect(fake.pageCalls[fake.pageCalls.length - 1]).toEqual({
            method: 'screenshot',
            options: {
                type: 'jpeg',
                scale: 'css',
                animations: 'disabled',
                caret: 'hide',
                timeout: 30_000,
                quality: 70,
                fullPage: true
            }
        });
        // The MIME follows the RUNG, never the request, and the bytes are handed through.
        expect(rung.mime).toBe('image/jpeg');

        // THE BANDED SHAPE, as ./playwright.ts:1196-1213 now emits it: a tile clip travels WITH
        // `fullPage: true`, because that is what makes `clip` DOCUMENT-relative and bounding.
        // The shape this replaces — `clip` without `fullPage` — is viewport-relative on this
        // Chromium build: band 1 came back a 720 px scrap and band 2 was refused outright, the
        // silent under-capture §5 warns about. A PNG rung still never carries `quality`.
        await session.capture(tileRung);

        expect(fake.pageCalls[fake.pageCalls.length - 1]).toEqual({
            method: 'screenshot',
            options: {
                type: 'png',
                scale: 'device',
                animations: 'disabled',
                caret: 'hide',
                timeout: 30_000,
                fullPage: true,
                clip: { x: 0, y: 10_000, width: 1_280, height: 10_000 }
            }
        });

        await session.close();
        await pool.closeAll();
    });

    it('falls back to a resized viewport when a clip beyond the viewport is refused', async () => {
        // §5's clip caveat, honoured rather than assumed: some Chromium/Playwright
        // pairings cannot clip outside the initial viewport. The PRIMARY path is the clip,
        // which ./playwright.smoke.test.ts proves on a real Chromium for both bands, and
        // forces THIS fallback there too (a clip the build accepts but renders at the wrong
        // size); the fallback the spec prescribes is "resize the viewport to the band, scroll
        // to its y, capture the viewport with neither `clip` nor `fullPage`", with the
        // viewport restored afterwards — otherwise every later rung of the ladder would see a
        // different layout.
        const events: FakeEvent[] = [];
        const fake = createFakeChromium(events, {
            shot: (spec) => {
                if (spec.clip !== undefined) throw new Error('Clipped area is either larger than scroll size or inside invisible content');

                return new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
            }
        });
        const pool = fakePool(fake);
        const engine = createPlaywrightEngine({}, { pool, resolver: noResolver });

        const session = await engine.open(urlRequest({ fullPage: true }));
        const shot = await session.capture({
            type: 'png',
            scale: 'device',
            clip: { x: 0, y: 10_000, width: 1_280, height: 10_000 }
        });

        expect(shot.data).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
        // Clipped attempt, then the unclipped viewport capture of the same rung.
        expect(events.filter((event) => event.startsWith('screenshot'))).toEqual([
            'screenshot:clip',
            'screenshot'
        ]);
        // Band-sized viewport, scroll to the band's y, then the ORIGINAL viewport restored.
        expect(fake.viewportSizes).toEqual([
            { width: 1_280, height: 10_000 },
            { width: 1_280, height: 720 }
        ]);
        expect(fake.scrollYOf()).toBe(10_000);

        await session.close();
        await pool.closeAll();
    });

    it('releases the page, the context and the concurrency slot from close(), whatever happened', async () => {
        // §5: "close the context in `finally`" and "release the concurrency slot in
        // `finally`". With `maxConcurrency: 1` an unreleased lease is a permanent deadlock,
        // so the pin that matters is not "close was called" but "a second capture starts".
        const events: FakeEvent[] = [];
        const fake = createFakeChromium(events);
        const pool = fakePool(fake);
        const engine = createPlaywrightEngine({ maxConcurrency: 1 }, { pool, resolver: noResolver });

        const first = await engine.open(urlRequest());

        await first.close();

        expect(events.filter((event) => event === 'page:close')).toEqual(['page:close']);
        expect(events.filter((event) => event === 'context:close')).toEqual(['context:close']);
        // The shared browser is still open — that is the pool's job, not the session's.
        expect(events.filter((event) => event === 'browser:close')).toEqual([]);

        const second = await engine.open(urlRequest());

        expect(events.filter((event) => event === 'launch')).toHaveLength(1);
        await second.close();
        await pool.closeAll();
    });
});

describe('the browser pool and the launch key (R9)', () => {
    it('keys the pool by launch identity, so a headed run never shares a headed-and-headless binary', () => {
        expect(launchKeyFor({})).toBe('["","",true]');
        expect(launchKeyFor({ endpoint: 'http://cdp.test' })).toBe('["http://cdp.test","",true]');
        expect(launchKeyFor({ executablePath: '/bin/chrome' })).toBe('["","/bin/chrome",true]');
        expect(launchKeyFor({ headless: false })).toBe('["","",false]');
        // Security posture is NOT part of the key: two harnesses that differ only in their
        // SSRF allowlist share one browser and pass their own gate per capture.
        expect(launchKeyFor({ allowedHosts: ['example.com'] })).toBe(launchKeyFor({}));
    });

    it('launches once per key, shares the browser across harnesses, and closes it on idle', async () => {
        const events: FakeEvent[] = [];
        const fake = createFakeChromium(events);
        const pool = createBrowserPool({ loadModule: async () => fake.module });
        const launch = async () => await fake.module.chromium.launch({ headless: true });

        const first = await pool.acquire('k', launch, { idleTimeoutMs: 5 });
        const second = await pool.acquire('k', launch);

        expect(events.filter((event) => event === 'launch')).toHaveLength(1);
        expect(first.browser).toBe(second.browser);
        expect(pool.size()).toBe(1);

        first.release();
        // Idempotent: a double release must not hand the slot to a third capture as well.
        first.release();

        expect(pool.size()).toBe(1);

        second.release();

        // The idle timer is short here (5 ms) and `unref()`ed in the real pool, so this
        // wait is deterministic and cannot hold the process.
        await new Promise<void>((resolve) => setTimeout(resolve, 25));

        expect(events.filter((event) => event === 'browser:close')).toHaveLength(1);
        expect(pool.size()).toBe(0);

        // A key with no browser left re-opens rather than handing back a corpse, which is
        // the state after an idle close or a `disconnected` event.
        const third = await pool.acquire('k', launch);

        expect(events.filter((event) => event === 'launch')).toHaveLength(2);
        third.release();

        await pool.closeAll();
        expect(pool.size()).toBe(0);
    });

    it('connects over CDP when an endpoint is configured, and an endpoint outranks executablePath', async () => {
        // §5's documented precedence: "connect to the browser this host already owns" is
        // the deliberate posture, and launching a second Chromium instead would leak a
        // process (playwright.ts:854-867).
        const events: FakeEvent[] = [];
        const fake = createFakeChromium(events);
        const pool = fakePool(fake);
        const engine = createPlaywrightEngine(
            { endpoint: 'http://cdp.test:9222', executablePath: '/bin/chrome' },
            { pool, resolver: noResolver }
        );

        const session = await engine.open(urlRequest());

        expect(events).toContain('connectOverCDP:http://cdp.test:9222');
        expect(events).not.toContain('launch');
        expect(fake.launchOptions).toEqual([]);

        await session.close();
        await pool.closeAll();
    });

    it('reports a headless launch with the binary when executablePath is set', async () => {
        const events: FakeEvent[] = [];
        const fake = createFakeChromium(events);
        const pool = fakePool(fake);
        const engine = createPlaywrightEngine(
            { executablePath: '/bin/chrome', headless: false },
            { pool, resolver: noResolver }
        );

        const session = await engine.open(urlRequest());

        expect(fake.launchOptions).toEqual([{ headless: false, executablePath: '/bin/chrome' }]);

        await session.close();
        await pool.closeAll();
    });
});

describe('createAddressResolver and the module contract', () => {
    it('yields no lookup at all when the operator turned the second gate off', async () => {
        // `createAddressResolver` is a FACTORY, not a lookup (./playwright.ts:245-259):
        // the engine holds `() => Promise<DnsLookup | undefined>` and calls it once. An
        // `off` factory therefore yields `undefined`, the gate gets no `resolve`, and a
        // name that WOULD resolve to loopback stays allowed — F16's documented fail-open.
        const off = createAddressResolver({ off: true });

        expect(await off()).toBeUndefined();

        const gate = createScreenshotRouteGate({ mode: 'url', resolve: await off() });

        expect(await gate('https://loopback.example/')).toEqual({ action: 'continue' });
    });

    it('routes an injected lookup through the same gate the resolver would drive', async () => {
        // The gate holds a `DnsLookup`, and `createAddressResolver` is what turns an
        // operator's `dns.lookup` into one, so the pair is wired exactly as the harness
        // wires them and the injected answer decides the verdict.
        const lookup = async () => ['10.0.0.5'];
        const resolve = await createAddressResolver({ lookup })();

        // The factory is a pass-through for an injected lookup, so the gate sees the
        // operator's own function rather than a wrapper with different semantics.
        expect(resolve).toBe(lookup);

        const gate = createScreenshotRouteGate({ mode: 'url', resolve });

        expect(await gate('https://private-name.example/x')).toEqual({
            action: 'abort',
            reason: RESOLVED_PRIVATE_REASON
        });
    });
});
