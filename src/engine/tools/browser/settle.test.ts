// THE §5 WAITS — the selector deadline's own sentence, and the three verdicts around it
// (R5, 2026-11-30 diagnostics pass).
//
// WHY THIS FILE EXISTS. `settlePage` is the ONE settle path both capture postures run
// (`./playwright.ts`: the pooled one-shot engine at `open()` and the live instance's
// `BrowserInstanceHandle.settle`). Before R5 its selector wait had no diagnostics of its own:
// Playwright's `TimeoutError` (whose payload is a `Call log` plus a locator dump) and the
// call watchdog (which closes the context and produces a closed-target error) both travelled
// through the caller's generic mapping, so a model was told the page "could not render" when
// the honest answer was that `waitForSelector` never matched. The engine-level wiring is
// pinned in `./route-gate.test.ts`; this file pins the shared function itself, including the
// distinctions a caller's fake can construct exactly and a real browser cannot schedule.
//
// The four cases, in the verdict order the function uses:
//   1. caller abort      → `fail()`'s cancelled sentence, never the selector sentence
//   2. `TimeoutError`    → the exact selector sentence
//   3. watchdog abort    → the exact selector sentence (the watchdog closes the context)
//   4. anything else     → rethrown UNCHANGED, for the caller's existing generic handling
//
// Exactness: every rejection is asserted as ONE string (or the identical Error instance),
// including the JSON quoting of a selector that contains a double quote.

import { describe, expect, it } from 'vitest';
import { settlePage } from './playwright';
import type { PageCaptureBindings, PlaywrightPageLike } from './playwright';
import { HarnessError } from '../../util';

// A page with only the members `settlePage` touches. `waitForSelector` is installed by the
// case under test; the rest exist so the structural type is satisfied without a browser.
const createPage = (
    waitForSelector: PlaywrightPageLike['waitForSelector'],
    evaluated: () => void = () => undefined
): PlaywrightPageLike => ({
    goto: async () => undefined,
    setContent: () => undefined,
    screenshot: async () => new Uint8Array(),
    evaluate: async () => {
        evaluated();
    },
    setViewportSize: () => undefined,
    on: () => undefined,
    close: () => undefined,
    ...(waitForSelector === undefined ? {} : { waitForSelector })
});

// The bindings the shared settle path reads. Defaults are "nothing aborted, 5 s deadline";
// each case overrides exactly the predicate or signal it is about. The `fail` sentence is a
// sentinel so a test can prove WHICH branch produced the rejection.
const bindingsFor = (
    page: PlaywrightPageLike,
    overrides: Partial<PageCaptureBindings> = {}
): PageCaptureBindings => ({
    page,
    viewport: { width: 1_280, height: 720, deviceScaleFactor: 1 },
    timeoutMs: 5_000,
    fullPage: false,
    aborted: () => false,
    callerAborted: () => false,
    fail: () => new HarnessError('the caller cancelled the capture'),
    ...overrides
});

// Reads the rejection message. Building the expectation as ONE sentence is what makes a
// raw Playwright payload (which is many lines) impossible to pass.
const messageOf = async (run: Promise<unknown>): Promise<string> =>
    await run.then(
        () => {
            throw new Error('the settle was expected to fail');
        },
        (error: unknown) => (error as Error).message
    );

describe('settlePage — the selector wait diagnostics (R5)', () => {
    it('reports Playwright\'s TimeoutError as the exact waitForSelector sentence', async () => {
        const timeout = new Error(
            "waitForSelector: Timeout 5000ms exceeded.\nCall log:\n  - waiting for locator('#app') to be attached"
        );

        timeout.name = 'TimeoutError';

        const page = createPage(async () => {
            throw timeout;
        });

        const message = await messageOf(settlePage(bindingsFor(page, { timeoutMs: 5_000 }), { waitForSelector: '#app' }));

        expect(message).toBe('screenshot "waitForSelector" never matched "#app" within 5000 ms.');
        expect(message).not.toContain('Call log');
        expect(message).not.toContain('locator');
    });

    it('quotes a selector safely with JSON.stringify, so an embedded quote cannot split the sentence', async () => {
        const timeout = new Error('waitForSelector: Timeout 5000ms exceeded.');

        timeout.name = 'TimeoutError';

        const page = createPage(async () => {
            throw timeout;
        });

        const message = await messageOf(
            settlePage(bindingsFor(page), { waitForSelector: 'input[name="q"]' })
        );

        // JSON.stringify gives the escaped double quotes; the plain `${selector}` interpolation
        // the other sentences use would have produced an unambiguous sentence here.
        expect(message).toBe(
            'screenshot "waitForSelector" never matched "input[name=\\"q\\"]" within 5000 ms.'
        );
    });

    it('reports a watchdog that closed the context during the wait as the same selector sentence', async () => {
        // The caller did NOT abort (`callerAborted` is false) while the merged verdict is true:
        // that is exactly the one-shot watchdog, which starts before navigation and closes the
        // context underneath a pending wait.
        const page = createPage(async () => {
            throw new Error('waitForSelector: Target page, context or browser has been closed');
        });

        const message = await messageOf(
            settlePage(
                bindingsFor(page, { aborted: () => true, callerAborted: () => false }),
                { waitForSelector: '#app' }
            )
        );

        expect(message).toBe('screenshot "waitForSelector" never matched "#app" within 5000 ms.');
    });

    it('keeps the caller\'s cancelled sentence ahead of the selector sentence', async () => {
        // A TimeoutError AND both predicates true: the call was cancelled, so the caller's
        // verdict wins. `fail()` is the caller's own mapping (cancelled for the one-shot,
        // cancelled and instance-naming for the live registry).
        const timeout = new Error('waitForSelector: Timeout 5000ms exceeded.');

        timeout.name = 'TimeoutError';

        const page = createPage(async () => {
            throw timeout;
        });

        const message = await messageOf(
            settlePage(
                bindingsFor(page, { aborted: () => true, callerAborted: () => true }),
                { waitForSelector: '#app' }
            )
        );

        expect(message).toBe('the caller cancelled the capture');
    });

    it('treats any abort as the caller\'s when a hand-written binding omits callerAborted', async () => {
        // The optional predicate's documented fallback: with no separate caller verdict, the
        // conservative reading is "the caller", so a cancellation is never mislabelled as a
        // selector timeout. Both real binding sites always pass the distinct predicate.
        const page = createPage(async () => {
            throw new Error('waitForSelector: Target page, context or browser has been closed');
        });
        const bindings = bindingsFor(page, { aborted: () => true });

        delete bindings.callerAborted;

        const message = await messageOf(settlePage(bindings, { waitForSelector: '#app' }));

        expect(message).toBe('the caller cancelled the capture');
    });

    it('rethrows a non-timeout failure unchanged, so the caller\'s generic handling still owns it', async () => {
        const invalidSelector = new Error('Unexpected token "!" while parsing css selector');
        const page = createPage(async () => {
            throw invalidSelector;
        });

        // The IDENTICAL Error instance (not a copy, not a wrapped sentence): that is what
        // "existing generic handling" means — the engine maps it, the live registry maps it.
        await expect(settlePage(bindingsFor(page), { waitForSelector: '!' })).rejects.toBe(invalidSelector);
    });

    it('runs the settlement script and resolves when the selector appears', async () => {
        let settlementRuns = 0;
        const page = createPage(async () => undefined, () => {
            settlementRuns += 1;
        });

        await expect(settlePage(bindingsFor(page), { waitForSelector: '#app', delayMs: 0 })).resolves.toBeUndefined();
        expect(settlementRuns).toBe(1);
    });

    it('still rejects the settle delay with the plain interrupted error, which the caller maps generically', async () => {
        // The delay is NOT the selector wait: its abort rejection must stay the plain Error the
        // engine's `fail()` turns into the watchdog/cancelled sentence, never the selector
        // sentence. `delayMs` is long enough that only the abort can end it.
        const controller = new AbortController();
        const page = createPage(async () => undefined);
        const pending = settlePage(
            bindingsFor(page, { signal: controller.signal }),
            { delayMs: 60_000 }
        );

        controller.abort();

        expect(await messageOf(pending)).toBe('the capture was interrupted during the settle delay');
    });
});
