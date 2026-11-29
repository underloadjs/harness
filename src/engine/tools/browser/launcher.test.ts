// THE INSTANCE LAUNCHER — the gate's news, and the op the caller abandoned
// (2026-11-29 independent review, F1 + F2).
//
// WHAT THIS FILE OWNS, AND WHY IT IS ITS OWN FILE.
//
//   ./instances.test.ts        the REGISTRY: ids, the cap, the gate CALL, dispatch, list,
//                              kill, eviction, dispose, the process-wide doors, the §7 ladder.
//   ./instance-tools.test.ts   the three TOOL factories on top of it: argument rules, the
//                              result shapes a model reads, what gets passed down.
//   ./route-gate.test.ts       the GATE's verdicts and the pooled one-shot engine.
//   ./launcher.test.ts (here)  the one component none of them drives: the real Playwright
//                              launcher (`createPlaywrightInstanceLauncher`) running against a
//                              fake `playwright` module. It is the only place the two findings
//                              this pass fixed can be pinned offline, because both live in its
//                              interaction with the route gate:
//
//                                F2 — a gate abort that does NOT fail the verb. The handle's
//                                     per-op refusal window (`beginOp` + `blockedNavigation`) is
//                                     a launcher decision, and a fake is the only way to make a
//                                     click "trigger a navigation the gate refused" on schedule.
//                                F1 — the LOSER of the abort race. `raceAbort` abandons the
//                                     in-flight Playwright call; if that abandoned promise
//                                     rejects with nobody watching, Node's default
//                                     `--unhandled-rejections=throw` kills the process over a
//                                     verdict the caller already had. A live-Chromium suite
//                                     cannot pin that: the failure mode is a process exit, not
//                                     a wrong value.
//
// The fake module below implements the structural contract in ./playwright.ts:139-193 exactly
// as a real Chromium behaves in the two cases under test: a MAIN-resource abort makes `goto`
// reject with `net::ERR_FAILED`, a SUBRESOURCE abort does not, and a click that triggers a
// refused navigation resolves while the page becomes `chrome-error://chromewebdata/`. Those
// three asymmetries are the whole finding, so they are modelled rather than simulated loosely.

import { describe, expect, it } from 'vitest';
import {
    PLAYWRIGHT_INSTALL_MESSAGE,
    createPlaywrightInstanceLauncher
} from './playwright';
import type {
    PlaywrightContextLike,
    PlaywrightLocatorLike,
    PlaywrightModuleLike,
    PlaywrightPageLike,
    PlaywrightRouteLike
} from './playwright';
import type { BrowserInstanceHandle } from '../../types';

// The rule sentences the gate writes. Re-typed verbatim (they are model-facing prose) from
// ./playwright.ts:633-637, and identical to the copies in ./route-gate.test.ts:53-56.
const PRIVATE_HOST_REASON =
    'the address is private or loopback, which screenshot refuses unless the host is in `allowedHosts`';

// The two spellings of ONE loopback server, which is how the real-Chromium probes built the
// same refusal (`Temp/t6-review/probe-b-live.ts`): the gate compares ADDRESSES, not names, so
// `allowedHosts: ['127.0.0.1']` admits one and refuses the other. A public-looking name like
// `refused.test` would not be refused at all on a host with no resolver — the gate has no
// address to object to — which is exactly the fail-open residual knowledge.md states.
const ALLOWED = 'http://127.0.0.1:43387';
const REFUSED = 'http://localhost:43387';
const ERROR_PAGE = 'chrome-error://chromewebdata/';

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
};

/**
 * A `playwright` module small enough to read, honest enough to pin against.
 *
 * `routeRequests` is the ledger: every URL the route handler judged, in order. It is how a test
 * says "the gate saw the subresource" without trusting the launcher's own state.
 */
const createFakeModule = (options: FakeOptions = {}) => {
    const routeRequests: string[] = [];
    const abortedRequests: string[] = [];
    const events: string[] = [];

    let routeHandler: ((route: PlaywrightRouteLike) => void | Promise<void>) | undefined;
    let pageUrl = 'about:blank';
    let pageClosed = false;

    // Asks the handler the launcher installed what to do with one URL, and returns whether it
    // was aborted. Playwright awaits the handler the same way, so awaiting this is faithful.
    const intercept = async (url: string): Promise<boolean> => {
        routeRequests.push(url);

        let aborted = false;
        const route: PlaywrightRouteLike = {
            request: () => ({ url: () => url }),
            abort: () => {
                aborted = true;
                abortedRequests.push(url);

                return Promise.resolve();
            },
            continue: () => Promise.resolve()
        };

        await routeHandler?.(route);

        return aborted;
    };

    const locator: PlaywrightLocatorLike = {
        click: async () => {
            events.push('locator.click');

            if (pageClosed) throw new Error('locator.click: Target page, context or browser has been closed');

            const target = options.clickTarget;

            if (target !== undefined) {
                const refused = options.clickOutcome === 'refused';

                // The request the CLICK caused goes through the same gate — that is the claim
                // `Temp/t6-review/probe-b-live.ts` measured against a real Chromium.
                if (await intercept(refused ? `${REFUSED}/target.html` : target)) {
                    pageUrl = ERROR_PAGE;
                } else {
                    pageUrl = target;
                }
            }

            if (options.clickRejectsAfterMs !== undefined) {
                // The F1 shape: the caller has already gone, and the abandoned call rejects on its
                // own schedule. The delay is a timer, not a microtask, so the rejection lands AFTER
                // `raceAbort` has returned its own verdict — the exact ordering that used to be an
                // unhandled rejection.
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

            if (pageClosed) throw new Error(`page.goto: Target page, context or browser has been closed`);

            // The MAIN resource first: an abort there is what Chromium reports as a failed
            // navigation, so `goto` has to reject.
            if (await intercept(url)) throw new Error(`page.goto: net::ERR_FAILED at ${url}`);

            for (const asset of options.subresources ?? []) {
                await intercept(asset);
            }

            pageUrl = url;
        },
        setContent: async () => undefined,
        screenshot: async () => new Uint8Array([1]),
        evaluate: async () => ({ width: 1280, height: 720 }),
        setViewportSize: () => undefined,
        on: () => undefined,
        close: async () => {
            events.push('page:close');
            pageClosed = true;
        },
        // The three optional members a LIVE instance needs (./playwright.ts:149-158). A capture
        // fake omits them; this file is about the instance, so it implements them.
        locator: () => locator,
        url: () => pageUrl,
        title: async () => (pageUrl === ERROR_PAGE ? 'Error' : 'PAGE')
    };

    const context: PlaywrightContextLike = {
        newPage: async () => page,
        route: async (_pattern, handler) => {
            events.push('route');
            routeHandler = handler;
        },
        on: () => undefined,
        close: async () => {
            events.push('context:close');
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
        abortedRequests: () => abortedRequests,
        events: () => events,
        pageUrlOf: () => pageUrl,
        pageIsClosed: () => pageClosed,
        installProbe: () => routeHandler !== undefined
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
        // `createPlaywrightInstanceLauncher` translates the gate's abort into the rule
        // (./playwright.ts:2104), because Chromium's `net::ERR_FAILED` alone would send the model
        // to retry the same address.
        const fake = createFakeModule();
        const launcher = createPlaywrightInstanceLauncher(
            // `127.0.0.1` is the ONE host this file admits: `ALLOWED` (the address form) passes the gate
    // and `REFUSED` (`localhost`, which resolves to the same address but is not the NAME on the
    // list) does not. That pair is the point — the gate compares names against `allowedHosts` and
    // addresses against the SSRF rule, so one loopback spelling is admitted and the other refused.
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

describe('the instance launcher — the op the caller abandoned', () => {
    it('aborts a click whose Playwright call rejects afterwards, without an unhandled rejection', async () => {
        // THE FINDING (F1). Every verb starts its Playwright call in the ARGUMENT position of
        // `raceAbort` (./playwright.ts:2179-2216), so on a pre-aborted signal the call is already
        // in flight and nothing ever observes it again. When it later rejects — a `kill` closing
        // the page, its own 30 s timeout — the default Node policy takes the process down. The
        // probe that measured this is `Temp/t6-review/probe-d-abort.ts`; the pin is here so the
        // regression is a failed assertion rather than a dying test worker.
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
            // (the contract at ../../types/index.ts:4198-4203), so the agent can retry.
            expect(fake.pageIsClosed()).toBe(false);

            await handle.close();
            expect(fake.pageIsClosed()).toBe(true);
        } finally {
            process.off('unhandledRejection', onRejection);
        }
    });

    it('lets a rejection whose signal is still LIVE win the race, with its own words', async () => {
        // THE LEG THE CONTROL BELOW DOES NOT RUN (2026-11-29 final review, F-C). `handle.click`
        // with NO signal takes `raceAbort`'s `signal === undefined` early return
        // (./playwright.ts:1881) and never reaches the race, so the pin at the end of this file
        // cannot tell a swallowed rejection from a propagated one. With a LIVE signal the race leg
        // owns the verdict: the F1 hygiene fix attaches a `.catch` to the abandoned promise, and
        // the whole question is whether that handler can steal the race from a genuine failure.
        // It must not — the op's own message has to reach the caller, and the already-observed
        // promise must not surface a second time as an unhandled rejection.
        // Measured first: `Temp/t8-final/probe-f1-race.ts` leg 3 (live signal + op rejects)
        // answers `FAIL net::ERR_FAILED` with `unhandled=+0`.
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
            // holding it loosely: give it its turn (one macrotask, as the F1 pin above does) and
            // require the count to stay empty.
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
        //
        // WHICH LEG THIS ACTUALLY RUNS (pinned by the test above, 2026-11-29 final review F-C): no
        // `signal` is passed, so this call takes `raceAbort`'s `signal === undefined` early return
        // (./playwright.ts:1881) and passes the operation straight through. The live-signal race
        // leg — the one where the F1 `.catch` could plausibly steal a real failure — is the case
        // directly above.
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
        // `launchFailureMessage` (./playwright.ts:114): the install sentence, and the browser's
        // words inside it rather than dropped. Pinned exactly, because the reason is the half an
        // operator has not already tried.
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
        // `loadPlaywrightModule` (./playwright.ts:349/:359), the DEFAULT loader, on a failed
        // `import` — there is no browser there to quote an answer from. An injected loader's
        // rejection passes through untouched, so a host (or a test) that swaps it gets its own
        // diagnosis rather than a sentence about a package it already installed.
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
