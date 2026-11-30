// THE INSTANCE LAUNCHER — the gate's news, the op the caller abandoned, and the LOCAL
// SOURCE machinery (R1/R2/R3/R4 of the 2026-11-30 fix pass).
//
// WHAT THIS FILE OWNS, AND WHY IT IS ITS OWN FILE.
//
//   ./instances.test.ts        the REGISTRY: ids, the cap, the gate CALL, dispatch, list,
//                              kill, eviction, dispose, the process-wide doors, the §7 ladder.
//   ./instance-tools.test.ts   the three TOOL factories on top of it: argument rules, the
//                              result shapes a model reads, what gets passed down.
//   ./route-gate.test.ts       the GATE's verdicts and the pooled one-shot engine.
//   ./launcher.test.ts (here)  the real Playwright launcher (`createPlaywrightInstanceLauncher`)
//                              running against a fake `playwright` module. It is the only
//                              place these launcher decisions can be pinned offline:
//
//                                F2 — a gate abort that does NOT fail the verb (the per-op
//                                     refusal window).
//                                F1 — the LOSER of the abort race (an abandoned Playwright
//                                     promise must not become an unhandled rejection).
//                                R1 — a local `file` source navigates to its resolved URL,
//                                     while `file:` through `url` stays refused.
//                                R2 — `html` renders `setContent` over a deterministic
//                                     `about:blank`, so no previous origin survives.
//                                R3 — the route policy is PER EXPLICIT SOURCE: a file page
//                                     gets its own directory, and a later URL/HTML page
//                                     cannot inherit that grant.
//                                R4 — a missing/unreadable/non-regular file is refused before
//                                     the pending grant or the goto.
//
// The fake module below implements the structural contract in ./playwright.ts exactly as a
// real Chromium behaves in the cases under test: a MAIN-resource abort makes `goto` reject
// with `net::ERR_FAILED`, a SUBRESOURCE abort does not, and a click that triggers a refused
// navigation resolves while the page becomes `chrome-error://chromewebdata/`. It also models
// the request metadata the live file wrapper needs (`isNavigationRequest`, `frame().url()`,
// `frame().parentFrame()`), and can hold a `goto` open so the source queue's ordering is
// observable rather than timed.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
    PLAYWRIGHT_INSTALL_MESSAGE,
    createPlaywrightInstanceLauncher,
    resolveFileSource
} from './playwright';
import type {
    PlaywrightFrameLike,
    PlaywrightLocatorLike,
    PlaywrightModuleLike,
    PlaywrightPageLike,
    PlaywrightContextLike,
    PlaywrightRequestLike,
    PlaywrightRouteLike
} from './playwright';
import type { BrowserInstanceHandle, ScreenshotLocalSource } from '../../types';
import { createBrowserInstanceRegistry } from './instances';

// The rule sentences the gate writes. Re-typed verbatim (they are model-facing prose) from
// ./playwright.ts, and the `browser` variants are what the live gate now emits.
const PRIVATE_HOST_REASON =
    'the address is private or loopback, which browser refuses unless the host is in `allowedHosts`';
const FILE_SCOPE_REASON = "a file: request left the active file's own directory";
const SCHEME_REASON = 'the request scheme is not allowed for browser';
const LIVE_FILE_FRAME_REASON = 'a file: request did not come from the active file document';

// The two spellings of ONE loopback server, which is how the real-Chromium probes built the
// same refusal (`Temp/t6-review/probe-b-live.ts`): the gate compares ADDRESSES, not names, so
// `allowedHosts: ['127.0.0.1']` admits one and refuses the other. A public-looking name like
// `refused.test` would not be refused at all on a host with no resolver — the gate has no
// address to object to — which is exactly the fail-open residual knowledge.md states.
const ALLOWED = 'http://127.0.0.1:43387';
const REFUSED = 'http://localhost:43387';
const ERROR_PAGE = 'chrome-error://chromewebdata/';

// ---------------------------------------------------------------------------
// The file fixtures (repo-root Temp, per the scratch rule)
// ---------------------------------------------------------------------------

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

const SOURCE_DIRECTORY = join(repositoryRoot(), 'Temp', 't5-launcher');
const OTHER_DIRECTORY = join(repositoryRoot(), 'Temp', 't5-launcher-other');

const PAGE = join(SOURCE_DIRECTORY, 'page.html');
const SIBLING = join(SOURCE_DIRECTORY, 'style.css');
const ESCAPE = join(SOURCE_DIRECTORY, '..', 't5-launcher-escape.css');
const OTHER_PAGE = join(OTHER_DIRECTORY, 'page.html');
const OTHER_SIBLING = join(OTHER_DIRECTORY, 'style.css');

beforeAll(async () => {
    await mkdir(SOURCE_DIRECTORY, { recursive: true });
    await mkdir(OTHER_DIRECTORY, { recursive: true });
    await writeFile(PAGE, '<html><head><title>local</title></head><body>page</body></html>', 'utf8');
    await writeFile(SIBLING, 'body{background:#00ff00}', 'utf8');
    await writeFile(ESCAPE, 'body{background:#ff0000}', 'utf8');
    await writeFile(OTHER_PAGE, '<html><body>other</body></html>', 'utf8');
    await writeFile(OTHER_SIBLING, 'body{background:#0000ff}', 'utf8');
});

afterAll(async () => {
    await rm(SOURCE_DIRECTORY, { recursive: true, force: true });
    await rm(OTHER_DIRECTORY, { recursive: true, force: true });
    await rm(ESCAPE, { force: true });
});

// A local source in the resolved shape the tool/registry hands the launcher.
const fileSource = async (path: string): Promise<ScreenshotLocalSource> => ({
    mode: 'file',
    ...(await resolveFileSource(path))
});

type RequestMeta = {
    // The MAIN-resource navigation is the only request allowed to skip the frame check
    // during the pending explicit file window.
    navigation?: boolean;
    // The document address of the frame that made the request. Defaults to the fake's
    // current page URL.
    frameUrl?: string;
    // `false` models a subframe; the live wrapper must refuse the pending grant to it.
    mainFrame?: boolean;
};

type RequestRecord = {
    url: string;
    navigation: boolean;
    frameUrl: string;
    mainFrame: boolean;
};

type FakeOptions = {
    // Where a click takes the page. `refused` is the F2 case: the click RESOLVES (Playwright saw
    // no error) while the navigation it triggered was aborted and Chromium committed its error
    // page. `allowed` is the control: same shape, nothing refused.
    clickTarget?: string;
    clickOutcome?: 'allowed' | 'refused';
    // The abandoned promise of the F1 case: the click rejects LATER, with the message a real
    // Playwright click writes when the page or browser is closed underneath it.
    clickRejectsAfterMs?: number;
    // Subresources every navigation asks the gate about. Refused ones are aborted and recorded;
    // a real page load survives them, which is why `goto` still resolves.
    subresources?: string[];
    // Per-URL subresources, so a file page's sibling does not leak into the URL page before it.
    subresourcesFor?: (url: string) => string[];
    // A URL whose navigation FAILS, used to prove a failed source reset the scope.
    failGoto?: (url: string) => Error | undefined;
    // A URL whose navigation waits on this promise, used to observe the source queue.
    holdGoto?: Map<string, Promise<void>>;
    // The live settle's selector wait. A thrown error is what a real Chromium does when the
    // deadline expires (name `TimeoutError`) or when a kill closes the page (a closed-target
    // Error), and it is how R5's live branch is pinned without a browser.
    waitForSelector?: (selector: string, options: Record<string, unknown> | undefined) => Promise<unknown> | unknown;
    // R2/F1 replacement-page probes: `onSetContent` fires when a fresh page begins rendering
    // (the kill-during-render case), and `holdSetContent` parks the render so a test can act
    // while it is in flight.
    onSetContent?: (html: string) => void;
    holdSetContent?: Promise<void>;
    // A render that fails AFTER it began, so the failure path (close the fresh page, keep the
    // previous one current) is observable.
    failSetContent?: (html: string) => Error | undefined;
};

/**
 * A `playwright` module small enough to read, honest enough to pin against.
 *
 * `routeRequests` is the ledger: every URL the route handler judged, in order. It is how a test
 * says "the gate saw the subresource" without trusting the launcher's own state. `requestLog`
 * adds the metadata the live file wrapper reads (`isNavigationRequest`, frame URL, main frame).
 */
const createFakeModule = (options: FakeOptions = {}) => {
    const routeRequests: string[] = [];
    const requestLog: RequestRecord[] = [];
    const abortedRequests: string[] = [];
    const setContents: string[] = [];
    const events: string[] = [];
    const locatorClicks: string[] = [];
    const dialogPages: string[] = [];

    let routeHandler: ((route: PlaywrightRouteLike) => void | Promise<void>) | undefined;
    let pageHandler: ((page: PlaywrightPageLike) => void) | undefined;

    // ONE STATE PER PAGE (R2/F1). The launcher installs an HTML source on a FRESH page, so a
    // fake with a single page object cannot tell an adoption from a navigation. Every page
    // keeps its own url and closed flag; the launcher's popup handler is the real one.
    type FakePage = { id: string; url: string; closed: boolean };

    const pages: FakePage[] = [];

    const current = (): FakePage | undefined => pages[pages.length - 1];
    const currentUrl = (): string => current()?.url ?? 'about:blank';

    // Asks the handler the launcher installed what to do with one request, and returns the
    // route so a test can see whether it was aborted. Playwright awaits the handler the same
    // way, so awaiting this is faithful.
    const intercept = async (url: string, meta: RequestMeta = {}) => {
        const navigation = meta.navigation === true;
        const frameUrl = meta.frameUrl ?? currentUrl();
        const mainFrame = meta.mainFrame !== false;
        let aborted = false;

        routeRequests.push(url);
        requestLog.push({ url, navigation, frameUrl, mainFrame });

        const parent: PlaywrightFrameLike = { url: () => frameUrl };
        const request: PlaywrightRequestLike = {
            url: () => url,
            isNavigationRequest: () => navigation,
            frame: () => ({
                url: () => frameUrl,
                parentFrame: () => (mainFrame ? null : parent)
            })
        };
        const route: PlaywrightRouteLike = {
            request: () => request,
            abort: () => {
                aborted = true;
                abortedRequests.push(url);

                return Promise.resolve();
            },
            continue: () => Promise.resolve()
        };

        await routeHandler?.(route);

        return { route, aborted: () => aborted };
    };

    const createPage = (): PlaywrightPageLike => {
        const state: FakePage = { id: `page-${pages.length + 1}`, url: 'about:blank', closed: false };

        pages.push(state);

        const locator: PlaywrightLocatorLike = {
            click: async () => {
                events.push('locator.click');
                locatorClicks.push(state.id);

                if (state.closed) throw new Error('locator.click: Target page, context or browser has been closed');

                const target = options.clickTarget;

                if (target !== undefined) {
                    const refused = options.clickOutcome === 'refused';

                    // The request the CLICK caused goes through the same gate — that is the claim
                    // `Temp/t6-review/probe-b-live.ts` measured against a real Chromium.
                    const answer = await intercept(refused ? `${REFUSED}/target.html` : target, {
                        navigation: true,
                        frameUrl: state.url
                    });

                    if (answer.aborted()) {
                        state.url = ERROR_PAGE;
                    } else {
                        state.url = target;
                    }
                }

                if (options.clickRejectsAfterMs !== undefined) {
                    // The F1 shape: the caller has already gone, and the abandoned call rejects on
                    // its own. The delay is a timer, not a microtask, so the rejection lands AFTER
                    // `raceAbort` has returned its own verdict — the exact ordering that used to be
                    // an unhandled rejection.
                    await new Promise<never>((_resolve, reject) => {
                        setTimeout(
                            () => reject(new Error('locator.click: Target page, context or browser has been closed')),
                            options.clickRejectsAfterMs
                        );
                    });
                }
            },
            press: async () => {
                events.push('locator.press');
            },
            pressSequentially: async () => {
                events.push('locator.pressSequentially');
            }
        };

        const page: PlaywrightPageLike = {
            goto: async (url) => {
                events.push('goto');

                if (state.closed) throw new Error(`page.goto: Target page, context or browser has been closed`);

                const held = options.holdGoto?.get(url);

                if (held !== undefined) await held;

                const failure = options.failGoto?.(url);

                if (failure !== undefined) throw failure;

                // The MAIN resource first: an abort there is what Chromium reports as a failed
                // navigation, so `goto` has to reject. The frame URL at this moment is the
                // PREVIOUS document — which is why the pending explicit navigation is allowed to
                // skip the frame check.
                const main = await intercept(url, { navigation: true, frameUrl: state.url, mainFrame: true });

                if (main.aborted()) throw new Error(`page.goto: net::ERR_FAILED at ${url}`);

                for (const asset of options.subresourcesFor?.(url) ?? options.subresources ?? []) {
                    await intercept(asset, { navigation: false, frameUrl: url, mainFrame: true });
                }

                state.url = url;
            },
            setContent: async (html) => {
                events.push('setContent');
                setContents.push(html);

                if (state.closed) throw new Error('page.setContent: Target page, context or browser has been closed');

                options.onSetContent?.(html);

                const failure = options.failSetContent?.(html);

                if (failure !== undefined) throw failure;

                if (options.holdSetContent !== undefined) await options.holdSetContent;

                // A real `setContent` leaves the document at `about:blank`; no origin or base from
                // the previous HTTP/file document survives.
                state.url = 'about:blank';
            },
            screenshot: async () => new Uint8Array([1]),
            evaluate: async () => ({ width: 1280, height: 720 }),
            setViewportSize: () => undefined,
            // The §5 selector wait, which `settlePage` wraps (R5). Present on the fake so the live
            // settle path runs offline; a case supplies the rejection it needs.
            waitForSelector: async (selector, waitOptions) => {
                events.push(`waitForSelector:${selector}`);

                if (options.waitForSelector !== undefined) {
                    return await options.waitForSelector(selector, waitOptions);
                }
            },
            on: (event) => {
                if (event === 'dialog') dialogPages.push(state.id);
            },
            close: async () => {
                if (state.closed) return;

                state.closed = true;
                events.push('page:close');
            },
            // The three optional members a LIVE instance needs (./playwright.ts). A capture fake
            // omits them; this file is about the instance, so it implements them.
            locator: () => locator,
            url: () => state.url,
            title: async () => (state.url === ERROR_PAGE ? 'Error' : 'PAGE')
        };

        return page;
    };

    const context: PlaywrightContextLike = {
        newPage: async () => {
            const page = createPage();

            // Real Chromium delivers the context's `page` event while `newPage()` is still
            // pending, BEFORE the promise resolves. Calling the handler synchronously here is
            // what makes the launcher's adoption window observable offline.
            pageHandler?.(page);

            return page;
        },
        route: async (_pattern, handler) => {
            events.push('route');
            routeHandler = handler;
        },
        on: (event, handler) => {
            if (event === 'page') pageHandler = handler as (page: PlaywrightPageLike) => void;
        },
        close: async () => {
            events.push('context:close');

            for (const state of pages) state.closed = true;
        }
    };

    const module: PlaywrightModuleLike = {
        chromium: {
            launch: async () => ({
                newContext: async () => context,
                close: async () => {
                    events.push('browser:close');
                }
            })
        }
    };

    return {
        module,
        handleOptions: { loadModule: async (): Promise<PlaywrightModuleLike> => module, resolver: async () => undefined },
        routeRequests: () => routeRequests,
        requestLog: () => requestLog,
        abortedRequests: () => abortedRequests,
        setContents: () => setContents,
        events: () => events,
        pageUrlOf: () => currentUrl(),
        pageIsClosed: () => current()?.closed === true,
        // The replacement-page ledger: one entry per page the fake context created, in order.
        pages: () => pages.map(({ id, url, closed }) => ({ id, url, closed })),
        // Which page each click targeted — the fact that proves a replaced page is what the
        // NEXT interaction drives rather than a closed document.
        locatorClicks: () => locatorClicks,
        // Which page received the dialog-dismissal listener.
        dialogPages: () => dialogPages,
        installProbe: () => routeHandler !== undefined,
        // Feed one request through the installed handler exactly as a live page would, with
        // the frame metadata the containment wrapper reads.
        feed: async (url: string, meta: RequestMeta = {}) => await intercept(url, meta),
        // Emit a `window.open`-shaped page event after setup, so the popup handler can be
        // pinned: a page that is NOT the active one and NOT being adopted must be closed.
        openPopup: (url = 'about:blank'): PlaywrightPageLike => {
            const page = createPage();

            pages[pages.length - 1]!.url = url;
            pageHandler?.(page);

            return page;
        }
    };
};

const launch = async (fake: ReturnType<typeof createFakeModule>): Promise<BrowserInstanceHandle> =>
    await createPlaywrightInstanceLauncher(
        // `127.0.0.1` is the ONE host this file admits: `ALLOWED` (the address form) passes the gate
        // and `REFUSED` (`localhost`, which resolves to the same address but is not the NAME on the
        // list) does not. That pair is the point — the gate compares names against `allowedHosts` and
        // addresses against the SSRF rule, so one loopback spelling is admitted and the other refused.
        { allowedHosts: ['127.0.0.1'] },
        fake.handleOptions
    )({ url: `${ALLOWED}/page.html`, viewport: { width: 1280, height: 720 } });

// Drains the microtask queue so a test can state that the source queue is WAITING rather than
// race a fixed sleep. One macrotask settles the promise chain the launcher builds.
const settled = async (): Promise<void> => {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
};

describe('the instance launcher — what the route gate tells a call that succeeded', () => {
    it('opens an allowed page with the gate installed before the navigation', async () => {
        const fake = createFakeModule();
        const handle = await launch(fake);

        // The gate is on the CONTEXT, installed before the first navigation — the order is the
        // security claim, so it is pinned as an order, not as a presence check.
        expect(fake.events().slice(0, 2)).toEqual(['route', 'goto']);
        expect(fake.installProbe()).toBe(true);
        expect(fake.routeRequests()).toEqual([`${ALLOWED}/page.html`]);
        expect(fake.abortedRequests()).toEqual([]);
        expect(await handle.title()).toBe('PAGE');
        expect(handle.url()).toBe(`${ALLOWED}/page.html`);
        // Nothing was refused, so there is nothing to report — the absence is the contract the
        // registry relies on to keep every pre-existing result shape byte-identical.
        expect(handle.blockedNavigation?.()).toBeUndefined();

        await handle.close();
    });

    it('refuses a navigation whose OWN request the gate aborted, naming the rule', async () => {
        // `createPlaywrightInstanceLauncher` translates the gate's abort into the rule because
        // Chromium's `net::ERR_FAILED` alone would send the model to retry the same address.
        const fake = createFakeModule();
        const launcher = createPlaywrightInstanceLauncher(
            { allowedHosts: ['127.0.0.1'] },
            fake.handleOptions
        );

        await expect(launcher({ url: `${REFUSED}/page.html`, viewport: { width: 1280, height: 720 } })).rejects.toThrow(
            `browser refused the page: ${PRIVATE_HOST_REASON}.`
        );

        // R1's no-leak rule on this path: the refusal closes what it opened, so one sentence is
        // not hiding a Chromium.
        expect(fake.events()).toContain('browser:close');
    });

    it('reports a refused SUBRESOURCE of a navigation that committed', async () => {
        const fake = createFakeModule({ subresources: [`${REFUSED}/style.css`] });
        const handle = await launch(fake);

        // The document committed; the stylesheet did not. `goto` resolved, so the start resolved —
        // and the ledger proves the gate was asked about both, aborting only the second.
        expect(fake.routeRequests()).toEqual([`${ALLOWED}/page.html`, `${REFUSED}/style.css`]);
        expect(fake.abortedRequests()).toEqual([`${REFUSED}/style.css`]);
        expect(handle.blockedNavigation?.()).toBe(PRIVATE_HOST_REASON);

        await handle.close();
    });

    it('reports the refusal a CLICK triggered, and clears the window for the next call', async () => {
        const fake = createFakeModule({ clickTarget: `${REFUSED}/target.html`, clickOutcome: 'refused' });
        const handle = await launch(fake);

        // THE FINDING, IN ONE LINE: the verb resolves. Playwright reports no error, because the
        // click landed — while the page underneath has become the browser's error page.
        await handle.click({ selector: '#link' });

        expect(handle.url()).toBe(ERROR_PAGE);
        expect(handle.blockedNavigation?.()).toBe(PRIVATE_HOST_REASON);

        // THE WINDOW IS PER CALL, not per instance. A clean navigation afterwards resolves with
        // nothing refused, so a later result cannot inherit an earlier block (the failure mode the
        // per-navigation reset left in place for clicks).
        await handle.navigate({ url: `${ALLOWED}/second.html` });

        expect(handle.blockedNavigation?.()).toBeUndefined();
        expect(handle.url()).toBe(`${ALLOWED}/second.html`);

        await handle.close();
    });
});

describe('the instance launcher — the injected document (R2)', () => {
    it('renders on a FRESH page, closes the previous one, and still reports about:blank', async () => {
        const fake = createFakeModule();
        const handle = await launch(fake);

        expect(fake.pages()).toEqual([{ id: 'page-1', url: `${ALLOWED}/page.html`, closed: false }]);

        fake.events().length = 0;

        await handle.navigateSource({
            mode: 'html',
            html: '<p>hello</p>',
            baseUrl: 'https://cdn.example/base/'
        });

        // THE SHAPE (R2/F1): a fresh page receives `setContent` with NO about:blank `goto`,
        // and the previous page is closed only after the new one is current. Chromium refuses
        // loopback assets for a setContent document created after an explicit about:blank, so
        // the absent goto is the fix, not an omission.
        expect(fake.events()).toEqual(['setContent', 'page:close']);
        expect(fake.pages()).toEqual([
            { id: 'page-1', url: `${ALLOWED}/page.html`, closed: true },
            { id: 'page-2', url: 'about:blank', closed: false }
        ]);
        expect(fake.setContents()).toEqual(['<base href="https://cdn.example/base/"><p>hello</p>']);
        // The dialog dismissal is bound to EVERY page, including the replacement.
        expect(fake.dialogPages()).toEqual(['page-1', 'page-2']);

        expect(handle.url()).toBe('about:blank');
        expect(handle.blockedNavigation?.()).toBeUndefined();
        expect(fake.abortedRequests()).toEqual([]);

        await handle.close();
    });

    it('drives the replacement page from the next verb, not the page it replaced', async () => {
        const fake = createFakeModule();
        const handle = await launch(fake);

        await handle.navigateSource({ mode: 'html', html: '<p>x</p>' });
        // A click is bound to the CURRENT page at call time; a snapshot would still point at
        // page-1, which the render above closed.
        await handle.click({ selector: '#next' });

        expect(fake.locatorClicks()).toEqual(['page-2']);
        expect(handle.url()).toBe('about:blank');

        await handle.close();
    });

    it('closes a replacement whose setContent fails and keeps the previous page current', async () => {
        const fake = createFakeModule({ failSetContent: () => new Error('setContent refused') });
        const handle = await launch(fake);

        await expect(handle.navigateSource({ mode: 'html', html: '<p>x</p>' })).rejects.toThrow('setContent refused');

        // The fresh page did not become current: it is closed, the URL page is still open and
        // still what the next verb drives.
        expect(fake.pages()).toEqual([
            { id: 'page-1', url: `${ALLOWED}/page.html`, closed: false },
            { id: 'page-2', url: 'about:blank', closed: true }
        ]);
        expect(handle.url()).toBe(`${ALLOWED}/page.html`);

        await handle.click({ selector: '#retry' });
        expect(fake.locatorClicks()).toEqual(['page-1']);

        await handle.close();
    });

    it('lets a popup opened DURING the adoption window through, then closes it', async () => {
        // The popup handler must not mistake the page being adopted for a stray window.open,
        // and must not keep a REAL popup that happens to arrive inside the same window.
        let fake: ReturnType<typeof createFakeModule>;
        let popupOpened = 0;

        fake = createFakeModule({
            onSetContent: () => {
                fake.openPopup(`${ALLOWED}/popup.html`);
                popupOpened += 1;
            }
        });

        const handle = await launch(fake);

        await handle.navigateSource({ mode: 'html', html: '<p>x</p>' });

        expect(popupOpened).toBe(1);
        expect(fake.pages()).toEqual([
            { id: 'page-1', url: `${ALLOWED}/page.html`, closed: true },
            { id: 'page-2', url: 'about:blank', closed: false },
            { id: 'page-3', url: `${ALLOWED}/popup.html`, closed: true }
        ]);

        await handle.close();
    });

    it('closes a stray popup that arrives outside any adoption window', async () => {
        const fake = createFakeModule();
        const handle = await launch(fake);

        fake.openPopup(`${ALLOWED}/popup.html`);
        await settled();

        expect(fake.pages()).toEqual([
            { id: 'page-1', url: `${ALLOWED}/page.html`, closed: false },
            { id: 'page-2', url: `${ALLOWED}/popup.html`, closed: true }
        ]);

        await handle.close();
    });

    it('does not adopt a page when the instance was closed during setContent', async () => {
        let started: () => void = () => undefined;
        let release: () => void = () => undefined;

        const start = new Promise<void>((done) => {
            started = done;
        });
        const hold = new Promise<void>((done) => {
            release = done;
        });
        const fake = createFakeModule({
            onSetContent: () => started(),
            holdSetContent: hold
        });
        const handle = await launch(fake);

        const render = handle.navigateSource({ mode: 'html', html: '<p>x</p>' }).then(
            () => undefined,
            (error: unknown) => error as Error
        );

        await start;
        await handle.close();
        release();

        // The kill wins: the abandoned render reports the queue's cancel sentence and the
        // page it was preparing is closed rather than resurrected as the instance's page.
        expect((await render)?.message).toBe('the caller cancelled the operation');
        expect(fake.pages()).toEqual([
            { id: 'page-1', url: `${ALLOWED}/page.html`, closed: true },
            { id: 'page-2', url: 'about:blank', closed: true }
        ]);
        await expect(handle.click({ selector: '#gone' })).rejects.toThrow('browser has no live page: this instance is no longer open.');
    });

    it('lets an abandoned HTML render finish before the queued URL navigation, on the replacement page', async () => {
        let started: () => void = () => undefined;
        let release: () => void = () => undefined;

        const start = new Promise<void>((done) => {
            started = done;
        });
        const hold = new Promise<void>((done) => {
            release = done;
        });
        const fake = createFakeModule({
            onSetContent: () => started(),
            holdSetContent: hold
        });
        const handle = await launch(fake);
        const controller = new AbortController();

        fake.events().length = 0;

        const abandoned = handle
            .navigateSource({ mode: 'html', html: '<p>x</p>' }, { signal: controller.signal })
            .then(
                () => undefined,
                (error: unknown) => error as Error
            );

        await start;
        controller.abort();

        expect((await abandoned)?.message).toBe('the caller cancelled the operation');

        // The URL navigation waits for the render the caller abandoned. It must run on the
        // REPLACEMENT page once that render commits, not on the page being torn down.
        const after = handle.navigate({ url: `${ALLOWED}/after.html` });

        await settled();
        expect(fake.events()).toEqual(['setContent']);

        release();
        await after;

        expect(fake.events()).toEqual(['setContent', 'page:close', 'goto']);
        expect(fake.pages()).toEqual([
            { id: 'page-1', url: `${ALLOWED}/page.html`, closed: true },
            { id: 'page-2', url: `${ALLOWED}/after.html`, closed: false }
        ]);
        expect(handle.url()).toBe(`${ALLOWED}/after.html`);

        await handle.close();
    });

    it('leaves a document that declares its own base alone', async () => {
        const fake = createFakeModule();
        const handle = await launch(fake);

        await handle.navigateSource({
            mode: 'html',
            html: '<html><head><base href="/own/"></head><body>x</body></html>',
            baseUrl: 'https://cdn.example/base/'
        });

        expect(fake.setContents()).toEqual(['<html><head><base href="/own/"></head><body>x</body></html>']);
        expect(handle.url()).toBe('about:blank');

        await handle.close();
    });

    it('refuses a file: subresource for an HTML page, because the safe scope owns it', async () => {
        const fake = createFakeModule();
        const handle = await launch(fake);
        const source = await fileSource(SIBLING);

        await handle.navigateSource({ mode: 'html', html: '<p>x</p>' });

        const answer = await fake.feed(source.mode === 'file' ? source.url : '', { frameUrl: 'about:blank' });

        expect(answer.aborted()).toBe(true);
        expect(fake.abortedRequests()).toEqual([source.mode === 'file' ? source.url : '']);
        expect(handle.blockedNavigation?.()).toBe(SCHEME_REASON);

        await handle.close();
    });
});

describe('the instance launcher — the local file and its containment (R1/R3/R4)', () => {
    it('navigates the resolved file URL, and allows a same-directory sibling from the file document', async () => {
        const fake = createFakeModule();
        const handle = await launch(fake);
        const page = await fileSource(PAGE);
        const sibling = await fileSource(SIBLING);

        await handle.navigateSource(page);

        expect(handle.url()).toBe(page.mode === 'file' ? page.url : '');
        // The pending explicit navigation is the MAIN frame navigation to the exact URL we
        // resolved; the request metadata proves the wrapper distinguished it from a subresource.
        const navigation = fake.requestLog().at(-1)!;

        expect(navigation).toMatchObject({ url: page.url, navigation: true, mainFrame: true });

        // A sibling stylesheet, asked for by the granted file document itself: allowed.
        const answer = await fake.feed(sibling.mode === 'file' ? sibling.url : '', {
            frameUrl: page.mode === 'file' ? page.url : ''
        });

        expect(answer.aborted()).toBe(false);
        expect(fake.abortedRequests()).toEqual([]);

        await handle.close();
    });

    it('refuses a file request outside the grant, and a request from a non-file frame', async () => {
        const fake = createFakeModule();
        const handle = await launch(fake);
        const page = await fileSource(PAGE);
        const escape = await fileSource(ESCAPE);

        await handle.navigateSource(page);

        // `../escape.css` and an absolute file outside the directory both leave the grant.
        for (const outside of [escape.url, 'file:///etc/passwd']) {
            const answer = await fake.feed(outside, { frameUrl: page.mode === 'file' ? page.url : '' });

            expect(answer.aborted()).toBe(true);
        }

        expect(fake.abortedRequests()).toEqual([escape.url, 'file:///etc/passwd']);
        expect(handle.blockedNavigation?.()).toBe(FILE_SCOPE_REASON);

        // A `file:` request whose frame is `about:blank` (not the granted document) fails
        // closed with the wrapper's own reason, even INSIDE the directory. A second explicit
        // file source opens a fresh per-op window, so the reason below is this request's.
        await handle.navigateSource(page);

        const sibling = await fileSource(SIBLING);
        const fromBlank = await fake.feed(sibling.mode === 'file' ? sibling.url : '', { frameUrl: 'about:blank' });

        expect(fromBlank.aborted()).toBe(true);
        expect(handle.blockedNavigation?.()).toBe(LIVE_FILE_FRAME_REASON);

        await handle.close();
    });

    it('refuses file: through a url page before any grant exists', async () => {
        const fake = createFakeModule();
        const handle = await launch(fake);
        const sibling = await fileSource(SIBLING);

        const answer = await fake.feed(sibling.mode === 'file' ? sibling.url : '', {
            frameUrl: `${ALLOWED}/page.html`
        });

        expect(answer.aborted()).toBe(true);
        expect(handle.blockedNavigation?.()).toBe(SCHEME_REASON);

        await handle.close();
    });

    it('drops the file grant on a later URL navigation, and replaces it on a later file source', async () => {
        const fake = createFakeModule();
        const handle = await launch(fake);
        const first = await fileSource(PAGE);
        const second = await fileSource(OTHER_PAGE);
        const firstSibling = await fileSource(SIBLING);
        const secondSibling = await fileSource(OTHER_SIBLING);

        await handle.navigateSource(first);

        // A LATER URL NAVIGATION REMOVES THE GRANT. The old file document's sibling is now a
        // `file:` request from an HTTP page, which the safe scope refuses.
        await handle.navigate({ url: `${ALLOWED}/after.html` });

        expect(handle.url()).toBe(`${ALLOWED}/after.html`);

        const stale = await fake.feed(firstSibling.mode === 'file' ? firstSibling.url : '', {
            frameUrl: first.mode === 'file' ? first.url : ''
        });

        expect(stale.aborted()).toBe(true);
        expect(handle.blockedNavigation?.()).toBe(SCHEME_REASON);

        // The HTML door resets the grant too, exactly like the URL door.
        await handle.navigateSource({ mode: 'html', html: '<p>injected</p>' });

        const afterHtml = await fake.feed(firstSibling.mode === 'file' ? firstSibling.url : '', {
            frameUrl: first.mode === 'file' ? first.url : ''
        });

        expect(afterHtml.aborted()).toBe(true);
        expect(handle.blockedNavigation?.()).toBe(SCHEME_REASON);

        // A LATER FILE SOURCE REPLACES THE GRANT: the first directory is out, the second in.
        await handle.navigateSource(second);

        const fromFirst = await fake.feed(firstSibling.mode === 'file' ? firstSibling.url : '', {
            frameUrl: first.mode === 'file' ? first.url : ''
        });
        const fromSecond = await fake.feed(secondSibling.mode === 'file' ? secondSibling.url : '', {
            frameUrl: second.mode === 'file' ? second.url : ''
        });

        expect(fromFirst.aborted()).toBe(true);
        expect(fromSecond.aborted()).toBe(false);
        expect(handle.blockedNavigation?.()).toBe(FILE_SCOPE_REASON);

        await handle.close();
    });

    it('clears the pending scope after a successful file navigation, so about:blank cannot read a sibling', async () => {
        const fake = createFakeModule();
        const handle = await launch(fake);
        const page = await fileSource(PAGE);
        const sibling = await fileSource(SIBLING);

        await handle.navigateSource(page);

        // If the pending window had leaked past its `finally`, this request would be allowed.
        const answer = await fake.feed(sibling.mode === 'file' ? sibling.url : '', { frameUrl: 'about:blank' });

        expect(answer.aborted()).toBe(true);
        expect(handle.blockedNavigation?.()).toBe(LIVE_FILE_FRAME_REASON);

        await handle.close();
    });

    it('resets to the safe scope when a file navigation fails, and keeps the instance usable', async () => {
        const failing = await fileSource(OTHER_PAGE);
        const good = await fileSource(PAGE);
        const fake = createFakeModule({
            failGoto: (url) => (url === (failing.mode === 'file' ? failing.url : '') ? new Error('net::ERR_FAILED') : undefined)
        });
        const handle = await launch(fake);

        await expect(handle.navigateSource(failing)).rejects.toThrow('net::ERR_FAILED');

        const sibling = await fileSource(OTHER_SIBLING);
        const answer = await fake.feed(sibling.mode === 'file' ? sibling.url : '', {
            frameUrl: failing.mode === 'file' ? failing.url : ''
        });

        expect(answer.aborted()).toBe(true);
        expect(handle.blockedNavigation?.()).toBe(SCHEME_REASON);
        // The instance is still the page it was on, and a later source still works.
        expect(handle.url()).toBe(`${ALLOWED}/page.html`);

        await handle.navigateSource(good);
        expect(handle.url()).toBe(good.mode === 'file' ? good.url : '');

        await handle.close();
    });

    it('refuses a missing file BEFORE the pending grant or the goto, and leaves the page where it was', async () => {
        const fake = createFakeModule();
        const handle = await launch(fake);
        const missing: ScreenshotLocalSource = {
            mode: 'file',
            path: join(SOURCE_DIRECTORY, 'does-not-exist.html'),
            url: `file://${join(SOURCE_DIRECTORY, 'does-not-exist.html')}`,
            directory: SOURCE_DIRECTORY
        };

        fake.events().length = 0;

        await expect(handle.navigateSource(missing)).rejects.toThrow(
            `browser "file" does not exist: ${join(SOURCE_DIRECTORY, 'does-not-exist.html')}`
        );

        // No navigation, no grant: the instance is still on the start page, and a `file:`
        // request is refused by the safe scope rather than by a broken pending window.
        expect(fake.events()).toEqual([]);
        expect(handle.url()).toBe(`${ALLOWED}/page.html`);

        const answer = await fake.feed(missing.mode === 'file' ? missing.url : '', { frameUrl: 'about:blank' });

        expect(answer.aborted()).toBe(true);
        expect(handle.blockedNavigation?.()).toBe(SCHEME_REASON);

        await handle.close();
    });
});

describe('the instance launcher — the source queue (R1/R3)', () => {
    it('waits for the UNDERLYING navigation even after the caller abandons it', async () => {
        const page = await fileSource(PAGE);
        let release: () => void = () => undefined;
        const gate = new Promise<void>((done) => {
            release = done;
        });
        const fake = createFakeModule({
            holdGoto: new Map([[page.mode === 'file' ? page.url : '', gate]])
        });
        const handle = await launch(fake);
        const controller = new AbortController();
        const abandoned = handle
            .navigateSource(page, { signal: controller.signal })
            .then(
                () => undefined,
                (error: unknown) => error as Error
            );

        // Let the file goto start and park on the hold, then abandon the call.
        await settled();
        controller.abort();

        expect((await abandoned)?.message).toBe('the caller cancelled the operation');

        // A URL navigation is queued BEHIND the abandoned file goto. A queue based only on
        // `raceAbort` would start it now, racing a page that is still navigating to the file.
        const after = handle.navigate({ url: `${ALLOWED}/after.html` });

        await settled();

        expect(fake.pageUrlOf()).toBe(`${ALLOWED}/page.html`);

        release();
        await after;

        // The file navigation committed first, then the URL navigation cleared its grant.
        expect(fake.pageUrlOf()).toBe(`${ALLOWED}/after.html`);

        const sibling = await fileSource(SIBLING);
        const stale = await fake.feed(sibling.mode === 'file' ? sibling.url : '', {
            frameUrl: page.mode === 'file' ? page.url : ''
        });

        expect(stale.aborted()).toBe(true);
        expect(handle.blockedNavigation?.()).toBe(SCHEME_REASON);

        await handle.close();
    });

    it('does not let a queued operation run after its own caller has already cancelled', async () => {
        const page = await fileSource(PAGE);
        let release: () => void = () => undefined;
        const gate = new Promise<void>((done) => {
            release = done;
        });
        const fake = createFakeModule({
            holdGoto: new Map([[page.mode === 'file' ? page.url : '', gate]])
        });
        const handle = await launch(fake);
        const first = handle.navigateSource(page);
        const controller = new AbortController();
        const second = handle
            .navigate({ url: `${ALLOWED}/never.html`, signal: controller.signal })
            .then(
                () => undefined,
                (error: unknown) => error as Error
            );

        // The second op is still WAITING on the queue when its caller leaves. It must not
        // then navigate a page nobody is waiting for.
        await settled();
        controller.abort();

        expect((await second)?.message).toBe('the caller cancelled the operation');

        release();
        await first;

        expect(fake.pageUrlOf()).toBe(page.mode === 'file' ? page.url : '');
        expect(fake.requestLog().map((entry) => entry.url)).not.toContain(`${ALLOWED}/never.html`);

        await handle.close();
    });
});

describe('the instance launcher — the op the caller abandoned', () => {
    it('aborts a click whose Playwright call rejects afterwards, without an unhandled rejection', async () => {
        // THE FINDING (F1). Every verb starts its Playwright call in the ARGUMENT position of
        // `raceAbort`, so on a pre-aborted signal the call is already in flight and nothing ever
        // observes it again. When it later rejects — a `kill` closing the page, its own 30 s
        // timeout — the default Node policy takes the process down. The probe that measured this
        // is `Temp/t6-review/probe-d-abort.ts`; the pin is here so the regression is a failed
        // assertion rather than a dying test worker.
        const observed: string[] = [];
        const onRejection = (reason: unknown): void => {
            observed.push(String((reason as { message?: string } | undefined)?.message ?? reason));
        };

        process.on('unhandledRejection', onRejection);

        try {
            const fake = createFakeModule({ clickRejectsAfterMs: 5 });
            const handle = await launch(fake);
            // A PRE-ABORTED signal: the controller is the only thing that can abort a signal, and
            // the launcher sees `signal.aborted === true` before it starts the Playwright call —
            // which is the whole F1 shape (the call is already in flight when the caller leaves).
            const controller = new AbortController();

            controller.abort();

            await expect(handle.click({ selector: '#never', signal: controller.signal })).rejects.toThrow(
                'the caller cancelled the operation'
            );

            // Give the abandoned call its turn: its rejection lands on a timer, strictly after the
            // verdict above. One macrotask settles the whole chain — the same drain
            // ./route-gate.test.ts uses for the same reason.
            await new Promise<void>((done) => setTimeout(done, 20));

            expect(observed).toEqual([]);

            // And the instance is still MINE to close: an aborted op leaves the page where it was
            // (the contract at ../../types/index.ts), so the agent can retry.
            expect(fake.pageIsClosed()).toBe(false);

            await handle.close();
            expect(fake.pageIsClosed()).toBe(true);
        } finally {
            process.off('unhandledRejection', onRejection);
        }
    });

    it('lets a rejection whose signal is still LIVE win the race, with its own words', async () => {
        // THE LEG THE CONTROL BELOW DOES NOT RUN. `handle.click` with NO signal takes
        // `raceAbort`'s `signal === undefined` early return and never reaches the race, so the
        // pin at the end of this file cannot tell a swallowed rejection from a propagated one.
        // With a LIVE signal the race leg owns the verdict: the F1 hygiene fix attaches a
        // `.catch` to the abandoned promise, and the whole question is whether that handler can
        // steal the race from a genuine failure. It must not.
        const observed: string[] = [];
        const onRejection = (reason: unknown): void => {
            observed.push(String((reason as { message?: string } | undefined)?.message ?? reason));
        };

        process.on('unhandledRejection', onRejection);

        try {
            const fake = createFakeModule({ clickRejectsAfterMs: 5 });
            const handle = await launch(fake);
            // A controller that is NEVER aborted: `signal.aborted === false` when the launcher
            // starts the call, so the race — not the pre-abort shortcut — settles this verdict.
            const controller = new AbortController();

            const failure = await handle
                .click({ selector: '#gone', signal: controller.signal })
                .then(
                    () => undefined,
                    (error: unknown) => error as Error
                );

            // EXACT, not "an error": the fake writes one sentence, and it is the browser's own
            // words rather than `INSTANCE_CANCELLED_MESSAGE`. A propagated cancel sentence here
            // would mean the hygiene fix ate a real failure.
            expect(failure?.message).toBe('locator.click: Target page, context or browser has been closed');

            // The loser is the SAME promise the caller already failed on, so nothing may still be
            // holding it loosely: give it its turn and require the count to stay empty.
            await new Promise<void>((done) => setTimeout(done, 20));

            expect(observed).toEqual([]);

            await handle.close();
        } finally {
            process.off('unhandledRejection', onRejection);
        }
    });

    it('lets a rejection that arrives while the race is pending win, with its own words', async () => {
        // The hygiene fix must not swallow the NORMAL path: a click that fails while the caller is
        // still waiting is the caller's failure, and its message has to reach the registry, which
        // wraps it in the sentence naming the tool and the instance.
        const fake = createFakeModule({ clickRejectsAfterMs: 0 });
        const handle = await launch(fake);

        await expect(handle.click({ selector: '#gone' })).rejects.toThrow(
            'locator.click: Target page, context or browser has been closed'
        );

        await handle.close();
    });

    it('names the install sentence with the browser’s own reason when the launch fails', async () => {
        // THE PACKAGE IS HERE AND THE BINARY IS NOT — the other §5 deployment fact. Chromium's own
        // text is a diagnosis without a remedy, so the launcher wraps it in
        // `launchFailureMessage`: the install sentence, and the browser's words inside it rather
        // than dropped. Pinned exactly, because the reason is the half an operator has not already
        // tried.
        const launcher = createPlaywrightInstanceLauncher({}, {
            loadModule: async (): Promise<PlaywrightModuleLike> => ({
                chromium: {
                    launch: async () => {
                        throw new Error('Failed to launch: cannot find Chrome binary');
                    },
                    connectOverCDP: async () => {
                        throw new Error('the fake never connects');
                    }
                }
            }),
            resolver: async () => undefined
        });

        await expect(launcher({ viewport: { width: 1280, height: 720 } })).rejects.toThrow(
            `${PLAYWRIGHT_INSTALL_MESSAGE} (the browser said: Failed to launch: cannot find Chrome binary).`
        );
    });

    it('lets an injected loader’s own words through, unwrapped', async () => {
        // WHICH SENTENCE BELONGS TO WHICH DOOR. The bare install message is written by
        // `loadPlaywrightModule`, the DEFAULT loader, on a failed `import` — there is no browser
        // there to quote an answer from. An injected loader's rejection passes through untouched,
        // so a host (or a test) that swaps it gets its own diagnosis rather than a sentence about
        // a package it already installed.
        const launcher = createPlaywrightInstanceLauncher({}, {
            loadModule: async (): Promise<PlaywrightModuleLike> => {
                throw new Error('cannot find module playwright');
            },
            resolver: async () => undefined
        });

        await expect(launcher({ viewport: { width: 1280, height: 720 } })).rejects.toThrow(
            'cannot find module playwright'
        );
    });
});

// ---------------------------------------------------------------------------
// The live selector wait — R5 diagnostics on the instance's own page
// ---------------------------------------------------------------------------
//
// The one-shot engine's copy of the shared settle path is pinned in ./route-gate.test.ts and
// ./settle.test.ts. This is the OTHER `PageCaptureBindings` construction site: `bindingsFor`
// inside `createPlaywrightInstanceLauncher` binds `callerAborted` against the live call's
// signal (there is no watchdog there), and the registry's `capture` is the layer that turns a
// cancelled call into its cancelled sentence. Both are asserted here, through the REAL
// `settlePage` and the REAL registry, over the fake module.

describe('the instance launcher — the selector wait diagnostics (R5)', () => {
    // Reads the rejection message, so each pin is ONE exact sentence.
    const messageOf = async (run: Promise<unknown>): Promise<string> =>
        await run.then(
            () => {
                throw new Error('the call was expected to fail');
            },
            (error: unknown) => (error as Error).message
        );

    it('reports a live waitForSelector timeout as the selector sentence, not Playwright\'s dump', async () => {
        const timeout = new Error(
            "waitForSelector: Timeout 5000ms exceeded.\nCall log:\n  - waiting for locator('#app') to be attached"
        );

        timeout.name = 'TimeoutError';

        const fake = createFakeModule({
            waitForSelector: async () => {
                throw timeout;
            }
        });
        const handle = await launch(fake);

        const message = await messageOf(
            handle.settle({ waitForSelector: '#app', delayMs: 0, timeoutMs: 5_000 })
        );

        expect(message).toBe('screenshot "waitForSelector" never matched "#app" within 5000 ms.');
        expect(message).not.toContain('Call log');
        expect(message).not.toContain('locator');

        await handle.close();
    });

    it('lets the caller\'s cancellation outrank a live selector timeout, through the registry (R5)', async () => {
        const timeout = new Error('waitForSelector: Timeout 5000ms exceeded.');

        timeout.name = 'TimeoutError';

        const fake = createFakeModule({
            waitForSelector: async () => {
                throw timeout;
            }
        });
        const handle = await launch(fake);
        const registry = createBrowserInstanceRegistry({ configuration: {}, launch: async () => handle });

        await registry.start({ viewport: { width: 1_280, height: 720 } });

        const controller = new AbortController();

        controller.abort();

        const message = await messageOf(
            registry.capture({
                id: 'browser-1',
                fullPage: false,
                waitForSelector: '#app',
                delayMs: 0,
                timeoutMs: 5_000,
                targetBytes: 5_000,
                signal: controller.signal
            })
        );

        // The caller's sentence, not the selector's: a call the caller stopped is never told
        // to raise `timeoutMs`.
        expect(message).toBe('screenshot of browser-1 was cancelled.');
        // AN ABORTED CAPTURE LEAVES THE INSTANCE OPEN — it may retry, and a live workspace is
        // not disposable the way a one-shot capture browser is.
        expect(registry.size()).toBe(1);

        await registry.dispose();
    });
});
