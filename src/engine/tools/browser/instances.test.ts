// THE LIVE-INSTANCE REGISTRY — the whole lifecycle, with NO browser (2026-11-29
// browser-instance task, R1/R2/R3/R5/R6 plus R4's capture leg).
//
// Everything below runs against a hand-written `BrowserInstanceHandle` — the seam is
// `BrowserInstanceLauncher` (../types/index.ts:4213), reached here through
// `createBrowserInstanceRegistry({ launch })`. That is the point of the seam: the ids, the
// cap, the kill switches, the disconnect eviction, the per-op sentences and the §7 ladder
// are all registry decisions, and a fake lets each of them be pinned EXACTLY, including the
// states a real Chromium cannot be made to produce on schedule (a launch that resolves
// after `dispose`, a close that rejects, a browser that dies mid-call).
//
// What this file owns vs. what its siblings own:
//
//   ./instances.test.ts               the registry: ids, cap, the gate CALL, dispatch,
//                                     list, kill, eviction, dispose, `closeBrowserInstances`,
//                                     the live §7 ladder
//   ./instance-tools.test.ts          the three tool factories on top of it (per-action
//                                     argument rules, result shapes, option pass-through)
//   ./screenshot-live.test.ts         `screenshot browserId`: the schema branch + media tail
//   ./instances.smoke.test.ts         the same lifecycle against a REAL Chromium
//   ../../harness.instances.test.ts   registration and the harness's `dispose()` hook
//
// Sentences are re-typed verbatim (they are model-facing prose, not an API) and every
// expected value is a literal, per the repo's determinism rule. The ladder here is the REAL
// `fitScreenshot` (./fit.ts), not a stub: the rung order, the tile clips and the two failure
// sentences are pinned through the registry the way a `screenshot browserId` call actually
// runs them.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_BROWSER_MAX_INSTANCES, closeBrowserInstances, createBrowserInstanceRegistry } from './instances';
import { TILE_CAP_MESSAGE } from './fit';
import { PLAYWRIGHT_INSTALL_MESSAGE } from './playwright';
import { HarnessError } from '../../util/errors';
import type { DnsLookup } from '../webfetch/request';
import type {
    BrowserInstanceCaptureOptions,
    BrowserInstanceClickOptions,
    BrowserInstanceHandle,
    BrowserInstanceLaunchOptions,
    BrowserInstanceNavigateOptions,
    BrowserInstanceSettleOptions,
    BrowserInstanceSourceNavigateOptions,
    BrowserInstanceTypeOptions,
    BrowserToolConfiguration,
    ScreenshotCaptureSpec,
    ScreenshotCapturedImage,
    ScreenshotLocalSource
} from '../../types';

// ---------------------------------------------------------------------------
// The fake handle
// ---------------------------------------------------------------------------

// One recorded call, discriminated by verb, so a whole interaction asserts as ONE exact
// array. `options` is what the REGISTRY passed: the argument pass-through pins below compare
// against this object, so a stray or missing key fails.
type RecordedCall =
    | { op: 'navigate'; options: BrowserInstanceNavigateOptions }
    | { op: 'navigateSource'; source: ScreenshotLocalSource; options: BrowserInstanceSourceNavigateOptions }
    | { op: 'click'; options: BrowserInstanceClickOptions }
    | { op: 'type'; options: BrowserInstanceTypeOptions }
    | { op: 'settle'; options: BrowserInstanceSettleOptions }
    | { op: 'measure' }
    | { op: 'capture'; spec: ScreenshotCaptureSpec; options: BrowserInstanceCaptureOptions }
    | { op: 'close' };

type FakeHandleOptions = {
    // What `url()` / `title()` report. The registry reads both after every op, so these are
    // the values every result assertion below compares against.
    url?: string;
    title?: string;
    // THE LOCAL-SOURCE CAPABILITY (R1/R2). A fake WITHOUT this option is the pre-existing
    // URL-only handle, which is how the registry's explicit `navigateSource` refusal is
    // pinned. A fake WITH it records the call and updates the reported url exactly as the
    // real launcher does (`html` → about:blank, `file` → its file URL).
    navigateSource?: (source: ScreenshotLocalSource, options: BrowserInstanceSourceNavigateOptions) => Promise<void> | void;
    // The document box `measure()` answers — the tile planner's input for a `fullPage` run.
    box?: { width: number; height: number };
    // One §7 rung's answer. Its size decides which rung the ladder stops on, so one table of
    // sizes per clip drives the whole ladder deterministically.
    image?: (spec: ScreenshotCaptureSpec) => ScreenshotCapturedImage;
    // The ways a handle misbehaves, each of which the registry has to survive.
    closeRejects?: boolean;
    titleRejects?: boolean;
    urlThrows?: boolean;
    // A verb that fails. A plain Error becomes the registry's own sentence; a `HarnessError`
    // keeps its own words (./instances.ts:114).
    rejects?: Partial<Record<'navigate' | 'navigateSource' | 'click' | 'type' | 'settle' | 'measure', Error>>;
};

type FakeHandle = {
    handle: BrowserInstanceHandle;
    calls: RecordedCall[];
    closeCount: () => number;
    // Fires the death notice — what Chromium does when it crashes or is killed from outside.
    // The registry's `onDisconnect` listener is the only route to eviction.
    disconnect: () => void;
    setPageUrl: (url: string) => void;
};

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff];

// An encoded answer of exactly `bytes` decoded bytes, in the rung's own format, carrying the
// magic bytes `shared/attachments.ts` signature-checks. A seam that lies about its MIME
// fails at the attachment validator with a worse message, so the fixture keeps them agreeing.
const shot = (bytes: number, type: 'png' | 'jpeg' = 'png'): ScreenshotCapturedImage => {
    const data = new Uint8Array(bytes);

    data.set(type === 'png' ? PNG_SIGNATURE : JPEG_SIGNATURE);

    return { data, mime: type === 'png' ? 'image/png' : 'image/jpeg' };
};

const createFakeHandle = (options: FakeHandleOptions = {}): FakeHandle => {
    const calls: RecordedCall[] = [];

    let pageUrl = options.url ?? 'about:blank';
    let closed = false;
    let listener: (() => void) | undefined;

    // Every verb goes through one site: it records the call, refuses once the page is gone
    // (the handle contract at ../types/index.ts:4191 — a dead instance REJECTS, it never
    // resolves), and applies the per-verb failure the test asked for.
    const verb = async <T>(op: 'navigate' | 'click' | 'type' | 'settle' | 'measure', payload: object | undefined, answer: () => T): Promise<T> => {
        calls.push({ op, ...(payload ?? {}) } as RecordedCall);

        if (closed) throw new Error('Target page, context or browser has been closed');

        const rejection = options.rejects?.[op];

        if (rejection !== undefined) throw rejection;

        return answer();
    };

    const handle: BrowserInstanceHandle = {
        navigate: (input) =>
            verb('navigate', { options: input }, () => {
                pageUrl = input.url;
            }),
        ...(options.navigateSource === undefined
            ? {}
            : {
                // The real capability's shape: record, fail once closed, apply the optional
                // per-verb failure, then report the document the source produces.
                navigateSource: async (
                    source: ScreenshotLocalSource,
                    input: BrowserInstanceSourceNavigateOptions = {}
                ): Promise<void> => {
                    calls.push({ op: 'navigateSource', source, options: input });

                    if (closed) throw new Error('Target page, context or browser has been closed');

                    const rejection = options.rejects?.navigateSource;

                    if (rejection !== undefined) throw rejection;

                    await options.navigateSource?.(source, input);

                    pageUrl = source.mode === 'html' ? 'about:blank' : source.url;
                }
            }),
        click: (input) => verb('click', { options: input }, () => undefined),
        type: (input) => verb('type', { options: input }, () => undefined),
        settle: (input) => verb('settle', { options: input }, () => undefined),
        measure: () => verb('measure', undefined, () => options.box ?? { width: 1_280, height: 720 }),
        capture: async (spec, input) => {
            calls.push({ op: 'capture', spec, options: input ?? {} });

            if (closed) throw new Error('Target page, context or browser has been closed');

            return options.image === undefined ? shot(12, spec.type) : options.image(spec);
        },
        url: () => {
            if (options.urlThrows === true) throw new Error('the page is gone');

            return pageUrl;
        },
        title: async () => {
            if (options.titleRejects === true) throw new Error('the renderer is wedged');

            return options.title ?? 'a page';
        },
        close: async () => {
            calls.push({ op: 'close' });
            closed = true;

            if (options.closeRejects === true) throw new Error('the browser ignored the close');
        },
        onDisconnect: (next) => {
            listener = next;
        }
    };

    return {
        handle,
        calls,
        closeCount: () => calls.filter((call) => call.op === 'close').length,
        disconnect: () => listener?.(),
        setPageUrl: (url: string) => {
            pageUrl = url;
        }
    };
};

// A launcher that hands back prepared handles and records every launch option. `gate` holds
// the launch on a promise, which is how the cap's in-flight accounting and the "launch
// resolved after dispose" branch become reachable at all.
const createFakeLauncher = (factory: () => FakeHandle = createFakeHandle, gate?: Promise<unknown>) => {
    const launches: BrowserInstanceLaunchOptions[] = [];
    const handles: FakeHandle[] = [];

    return {
        launches,
        handles,
        launch: async (input: BrowserInstanceLaunchOptions): Promise<BrowserInstanceHandle> => {
            launches.push(input);

            const fake = factory();

            handles.push(fake);

            if (gate !== undefined) await gate;

            return fake.handle;
        }
    };
};

// The registry, built the way the offline suite is meant to drive it: an explicit `launch`,
// so `./playwright.ts` never runs and no browser can be launched by accident.
const createRegistry = (
    options: {
        configuration?: BrowserToolConfiguration;
        factory?: () => FakeHandle;
        gate?: Promise<unknown>;
        resolver?: () => Promise<DnsLookup | undefined>;
    } = {}
) => {
    const launcher = createFakeLauncher(options.factory, options.gate);
    const registry = createBrowserInstanceRegistry({
        configuration: options.configuration ?? {},
        launch: launcher.launch,
        ...(options.resolver === undefined ? {} : { resolver: options.resolver })
    });

    return { registry, launches: launcher.launches, handles: launcher.handles };
};

// A start with the §3 default viewport; a `url` only when the test is about the gate.
const startInput = (url?: string) => ({
    ...(url === undefined ? {} : { url }),
    viewport: { width: 1_280, height: 720 }
});

// Reads the rejection message, so a table of refusals is ONE exact object rather than one
// assertion per row.
const messageOf = async (run: Promise<unknown>): Promise<string> =>
    await run.then(
        () => {
            throw new Error('expected the call to fail');
        },
        (error: unknown) => (error as Error).message
    );

// The whole table's handlers are attached SYNCHRONOUSLY, before the first `await`. Building
// the promise list and awaiting it one row at a time would leave row 2 and row 3 with no
// handler while row 1 settles, which Node reports as an unhandled rejection even though the
// test does read every one of them.
const messagesFor = async (cases: ReadonlyArray<readonly [string, Promise<unknown>]>): Promise<Record<string, string>> => {
    const settled = cases.map(([label, run]) => [label, messageOf(run)] as const);
    const answers: Record<string, string> = {};

    for (const [label, message] of settled) answers[label] = await message;

    return answers;
};

afterEach(() => {
    vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// 1. The id space (R1)
// ---------------------------------------------------------------------------

describe('the id space (R1)', () => {
    it('mints browser-1, browser-2, and never reuses an id after a kill', async () => {
        const { registry } = createRegistry();

        expect((await registry.start(startInput())).id).toBe('browser-1');
        expect((await registry.start(startInput())).id).toBe('browser-2');
        expect((await registry.start(startInput())).id).toBe('browser-3');

        await registry.kill({ id: 'browser-2' });
        await registry.killAll();

        // R1's "a stale id in the agent's own transcript can never point at a different
        // page": the counter does not rewind when a slot frees up, so `browser-2` is dead
        // forever rather than being handed to a new page.
        expect((await registry.start(startInput())).id).toBe('browser-4');
        // `killAll` had taken `browser-1` and `browser-3` with it, so only the new instance
        // is live — and its id is one past every id this harness ever issued.
        expect((await registry.list()).instances.map((row) => row.id)).toEqual(['browser-4']);
    });

    it('reports the id with the page facts the handle actually has', async () => {
        const { registry } = createRegistry({ factory: () => createFakeHandle({ url: 'https://example.com/report', title: 'Report' }) });

        // The exact result: `url` from the handle's synchronous `url()` and `title` from its
        // `title()`, both read after the launch resolved (./instances.ts:390).
        expect(await registry.start(startInput('https://example.com/report'))).toEqual({
            id: 'browser-1',
            url: 'https://example.com/report',
            title: 'Report'
        });
    });

    it('truncates a page-authored title at 200 characters, because list quotes it', async () => {
        // A title is REPORTED, never stored (./instances.ts:78-81): an untrusted page owns
        // the text, so the bound is what keeps a full `list` far below the result budget.
        const { registry } = createRegistry({ factory: () => createFakeHandle({ title: 'x'.repeat(250) }) });
        const started = await registry.start(startInput());

        expect(started.title).toBe(`${'x'.repeat(200)}…`);
        expect(started.title).toHaveLength(201);
    });

    it('reports an untitled page as an empty string when the renderer will not answer', async () => {
        // A wedged renderer must not fail a result whose whole job is "here is what is live"
        // (./instances.ts:272-282), so a rejecting `title()` degrades to ''.
        const { registry } = createRegistry({ factory: () => createFakeHandle({ url: 'about:blank', titleRejects: true }) });

        expect(await registry.start(startInput())).toEqual({ id: 'browser-1', url: 'about:blank', title: '' });
    });

    it('refuses a gate mistake without consuming an id, and consumes one on a failed launch', async () => {
        // Two different failure points, and the id space follows them: `gatePageUrl` runs
        // BEFORE the counter (./instances.ts:338-348), so an argument mistake costs nothing,
        // while a failed launch has already minted — and the counter never rewinds.
        const { registry } = createRegistry();

        expect(await messageOf(registry.start({ ...startInput(), url: 'http://127.0.0.1:8765/x' }))).toBe(
            'browser refuses a private or loopback URL; allow the host with the harness `browser.allowedHosts` option.'
        );
        expect((await registry.start(startInput())).id).toBe('browser-1');

        let attempts = 0;
        const flaky = createBrowserInstanceRegistry({
            configuration: {},
            launch: async (): Promise<BrowserInstanceHandle> => {
                attempts += 1;

                if (attempts <= 2) throw new Error('chromium is not installed');

                return createFakeHandle().handle;
            }
        });

        expect(await messageOf(flaky.start(startInput()))).toContain('browser could not start an instance');
        expect(await messageOf(flaky.start(startInput()))).toContain('browser could not start an instance');
        expect(flaky.size()).toBe(0);
        // The third launch is `browser-3`: the two failures took their ids with them.
        expect((await flaky.start(startInput())).id).toBe('browser-3');
    });
});

// ---------------------------------------------------------------------------
// 2. The cap (R2) — the only thing bounding the machine while nothing idles out
// ---------------------------------------------------------------------------

describe('the instance cap (R2)', () => {
    it('keeps the documented default of 4 and refuses the fifth with one sentence', async () => {
        const { registry } = createRegistry({ configuration: { maxInstances: DEFAULT_BROWSER_MAX_INSTANCES } });

        expect(DEFAULT_BROWSER_MAX_INSTANCES).toBe(4);

        for (let index = 1; index <= 4; index += 1) {
            expect((await registry.start(startInput())).id).toBe(`browser-${index}`);
        }

        // Re-typed, because the REMEDY is the contract: the agent has to be told which two
        // doors free a slot, rather than re-reading the schema for it.
        expect(await messageOf(registry.start(startInput()))).toBe(
            'browser keeps at most 4 live instances; kill one with action "kill" or action "killAll" before starting another.'
        );
        // A refusal changes nothing: the same four are still live.
        expect(registry.size()).toBe(4);
        expect((await registry.list()).instances).toHaveLength(4);
    });

    it('refuses with the configured cap when the operator lowered it, and a kill frees the slot', async () => {
        const { registry } = createRegistry({ configuration: { maxInstances: 1 } });

        await registry.start(startInput());

        // The sentence quotes the NUMBER THIS HARNESS configured, not the default.
        expect(await messageOf(registry.start(startInput()))).toBe(
            'browser keeps at most 1 live instances; kill one with action "kill" or action "killAll" before starting another.'
        );

        await registry.kill({ id: 'browser-1' });
        expect((await registry.start(startInput())).id).toBe('browser-2');
    });

    it('counts a launch that is still in flight, so two starts in one round cannot both pass', async () => {
        // The branch that exists ONLY because of the counter: without `launching` both calls
        // would pass the cap and land one Chromium over it (./instances.ts:326).
        let release: () => void = () => undefined;
        const gate = new Promise<void>((done) => {
            release = done;
        });

        const { registry } = createRegistry({ configuration: { maxInstances: 2 }, gate });

        const first = registry.start(startInput());
        const second = registry.start(startInput());

        // Two launches in flight, both counted, so the third is refused NOW — before either
        // launch has resolved.
        expect(registry.size()).toBe(2);
        expect(await messageOf(registry.start(startInput()))).toBe(
            'browser keeps at most 2 live instances; kill one with action "kill" or action "killAll" before starting another.'
        );

        release();

        expect((await first).id).toBe('browser-1');
        expect((await second).id).toBe('browser-2');
        expect(registry.size()).toBe(2);
    });

    it('reads a nonsense cap as one at a time, never as unbounded', async () => {
        // ./instances.ts:236-243 floors the figure and clamps it at 1: `0`, a negative and a
        // fraction are all operator mistakes, and the honest reading of a mistake is the
        // strictest value rather than "no limit".
        for (const maxInstances of [0, -3, 1.5]) {
            const { registry } = createRegistry({ configuration: { maxInstances } });

            await registry.start(startInput());
            expect(await messageOf(registry.start(startInput()))).toBe(
                'browser keeps at most 1 live instances; kill one with action "kill" or action "killAll" before starting another.'
            );
        }
    });
});

// ---------------------------------------------------------------------------
// 3. The launch posture and the gate call (R6)
// ---------------------------------------------------------------------------

describe('the launch posture (R6)', () => {
    it('hands the launcher the gated url, the viewport, and only the options it was given', async () => {
        const { registry, launches } = createRegistry();

        await registry.start({
            url: 'https://example.com/report?a=1&b=2',
            viewport: { width: 800, height: 600, deviceScaleFactor: 2 },
            timeoutMs: 5_000
        });

        // One exact options object. The url is `fetchableUrl`'s NORMALISED form — the same
        // string the gate judged, so the gate and the navigation cannot disagree.
        expect(launches).toEqual([
            {
                url: 'https://example.com/report?a=1&b=2',
                viewport: { width: 800, height: 600, deviceScaleFactor: 2 },
                timeoutMs: 5_000
            }
        ]);
        // `signal` is ABSENT rather than undefined: that is how the launcher tells "no caller
        // signal" from a caller that passed one.
        expect(Object.keys(launches[0]!)).toEqual(['url', 'viewport', 'timeoutMs']);
    });

    it('opens about:blank with no url and never asks the resolver for it', async () => {
        // `about:blank` has no network reach, so the whole §6 posture is skipped — and asking
        // DNS about it would be a round trip for a host that does not exist.
        const lookup = vi.fn(async () => ['93.184.216.34']);
        const { registry, launches } = createRegistry({ resolver: async () => lookup });

        expect(await registry.start(startInput())).toEqual({ id: 'browser-1', url: 'about:blank', title: 'a page' });
        expect(launches[0]!.url).toBe('about:blank');
        expect(lookup).not.toHaveBeenCalled();
    });

    it('asks the resolver about a public name once per start and once per navigate', async () => {
        // R6's "the SAME posture a capture runs", pinned at the CALL site: one resolver,
        // asked by hostname, for each navigation the agent owns.
        const lookup = vi.fn(async () => ['93.184.216.34']);
        const { registry } = createRegistry({ resolver: async () => lookup });

        await registry.start({ ...startInput(), url: 'https://example.com/a' });
        await registry.navigate({ id: 'browser-1', url: 'https://example.com/b' });

        expect(lookup.mock.calls).toEqual([['example.com'], ['example.com']]);
    });

    it('refuses every url shape and posture the gate refuses, on start AND on navigate', async () => {
        const lookup = async (): Promise<string[]> => ['169.254.169.254'];
        const { registry } = createRegistry({ resolver: async () => lookup });

        await registry.start(startInput());

        const rows = [
            ['private form', 'http://127.0.0.1:8765/x'],
            ['localhost', 'http://localhost/x'],
            ['metadata ip', 'http://169.254.169.254/latest/meta-data/'],
            ['resolves private', 'https://metadata.example/latest'],
            ['credentials', 'https://user:pw@example.com/x'],
            ['not http', 'ftp://example.com/x'],
            ['file scheme', 'file:///srv/page.html'],
            ['script scheme', 'javascript:alert(1)'],
            ['data scheme', 'data:text/html,<p>x</p>'],
            ['relative', '/report']
        ] as const;

        const expected: Record<string, string> = {
            'private form': 'browser refuses a private or loopback URL; allow the host with the harness `browser.allowedHosts` option.',
            localhost: 'browser refuses a private or loopback URL; allow the host with the harness `browser.allowedHosts` option.',
            'metadata ip': 'browser refuses a private or loopback URL; allow the host with the harness `browser.allowedHosts` option.',
            'resolves private': 'browser refuses a URL whose address resolves to a private network; allow the host with the harness `browser.allowedHosts` option.',
            credentials: 'browser "url" must be an absolute http(s) URL without credentials.',
            'not http': 'browser "url" must be an absolute http(s) URL without credentials.',
            'file scheme': 'browser "url" must be an absolute http(s) URL without credentials.',
            'script scheme': 'browser "url" must be an absolute http(s) URL without credentials.',
            'data scheme': 'browser "url" must be an absolute http(s) URL without credentials.',
            relative: 'browser "url" must be an absolute http(s) URL without credentials.'
        };

        // Two doors, ONE verdict table: a start and a navigate to the same url answer with the
        // same sentence, because `gatePageUrl` is one function with a `label` (./playwright.ts:568).
        expect(await messagesFor(rows.map(([label, url]) => [label, registry.navigate({ id: 'browser-1', url })] as const))).toEqual(expected);
        expect(await messagesFor(rows.map(([label, url]) => [label, registry.start({ ...startInput(), url })] as const))).toEqual(expected);

        // Nothing was launched by the refusals above: the gate runs before the launcher.
        expect(registry.size()).toBe(1);

        // The escape hatch the sentence names, at both doors, and nothing else about the
        // posture changes: an allowed private host passes start AND navigate.
        const localLookup = vi.fn(async () => ['169.254.169.254']);
        const local = createRegistry({ configuration: { allowedHosts: ['127.0.0.1'] }, resolver: async () => localLookup });

        await local.registry.start({ ...startInput(), url: 'http://127.0.0.1:8765/x' });
        expect(await local.registry.navigate({ id: 'browser-1', url: 'http://127.0.0.1:9/x' })).toEqual({
            id: 'browser-1',
            url: 'http://127.0.0.1:9/x',
            title: 'a page'
        });
        // §6's ORDER, pinned: an explicitly allowed host is allowed by name, so the resolver
        // is never asked — one wasted DNS round trip per navigation, and a verdict the
        // operator already overrode.
        expect(localLookup).not.toHaveBeenCalled();
    });

    it('turns a launch failure into one sentence that names the fix, and keeps a HarnessError whole', async () => {
        const plain = createBrowserInstanceRegistry({
            configuration: {},
            launch: async (): Promise<BrowserInstanceHandle> => {
                throw new Error('browserType.launch:  executable doesn\u2019t exist');
            }
        });

        // The detail survives in parentheses, whitespace-collapsed and bounded
        // (./instances.ts:99-100), because "is the browser installed?" is the question the
        // reader has to answer.
        expect(await messageOf(plain.start(startInput()))).toBe(
            'browser could not start an instance \u2014 action "start" launches a dedicated Chromium, so check that the browser is installed and the url is reachable (browserType.launch: executable doesn\u2019t exist).'
        );

        // A `HarnessError` — the §5 install sentence, a §6 gate refusal — passes through
        // UNTOUCHED. Re-wrapping it would bury its own remedy inside a second sentence.
        const install = createBrowserInstanceRegistry({
            configuration: {},
            launch: async (): Promise<BrowserInstanceHandle> => {
                throw new HarnessError(PLAYWRIGHT_INSTALL_MESSAGE);
            }
        });

        expect(await messageOf(install.start(startInput()))).toBe(PLAYWRIGHT_INSTALL_MESSAGE);
    });

    it('answers an aborted caller with the cancellation sentence, not the launch one', async () => {
        // THE CALLER FIRST (./instances.ts:109-122): "check the browser is installed" is wrong
        // advice for a call the caller cancelled, and `timeoutMs` is not the lever they hold.
        const controller = new AbortController();

        controller.abort();

        const registry = createBrowserInstanceRegistry({
            configuration: {},
            launch: async (): Promise<BrowserInstanceHandle> => {
                throw new Error('the caller cancelled the operation');
            }
        });

        expect(await messageOf(registry.start({ ...startInput(), signal: controller.signal }))).toBe('browser start was cancelled.');
        expect(registry.size()).toBe(0);
    });

    it('closes a launch that resolved after dispose, and refuses it', async () => {
        // R5's race: the session ended while a Chromium was still booting, so the instance
        // would be an orphan nobody can kill. It is closed, not parked (./instances.ts:372-379).
        let release: () => void = () => undefined;
        const gate = new Promise<void>((done) => {
            release = done;
        });

        const { registry, handles } = createRegistry({ gate });
        const pending = registry.start(startInput());

        await registry.dispose();
        release();

        expect(await messageOf(pending)).toBe(
            'browser cannot start an instance: this harness is disposed, and a disposed harness does not re-spawn browsers.'
        );
        expect(handles).toHaveLength(1);
        expect(handles[0]!.closeCount()).toBe(1);
        expect(registry.size()).toBe(0);
    });
});

// ---------------------------------------------------------------------------
// 3b. Local sources (R1/R2) — the capability the URL-only contract never had
// ---------------------------------------------------------------------------

// Two literal sources, reused across the table below. The file one is a resolved shape (the
// tool resolves it); the registry only forwards it to the handle.
const HTML_SOURCE: ScreenshotLocalSource = { mode: 'html', html: '<p>local</p>', baseUrl: 'https://cdn.example/' };
const FILE_SOURCE: ScreenshotLocalSource = {
    mode: 'file',
    path: '/srv/pages/report.svg',
    url: 'file:///srv/pages/report.svg',
    directory: '/srv/pages'
};

describe('local sources (R1/R2)', () => {
    it('starts a local source from a BLANK launch and needs the handle capability', async () => {
        const fake = createFakeHandle({ navigateSource: async () => undefined });
        const launches: BrowserInstanceLaunchOptions[] = [];
        const registry = createBrowserInstanceRegistry({
            configuration: {},
            launch: async (input) => {
                launches.push(input);

                return fake.handle;
            }
        });

        expect(
            await registry.start({
                source: HTML_SOURCE,
                viewport: { width: 800, height: 600 },
                timeoutMs: 5_000
            })
        ).toEqual({ id: 'browser-1', url: 'about:blank', title: 'a page' });

        // THE CONSERVATIVE INTERFACE: the launch options keep their original url-only shape,
        // so no existing launcher can silently accept and ignore a `source`.
        expect(launches).toEqual([{ viewport: { width: 800, height: 600 }, timeoutMs: 5_000 }]);
        expect(Object.keys(launches[0]!)).toEqual(['viewport', 'timeoutMs']);
        // The source and the per-op options reach the capability unchanged.
        expect(fake.calls).toEqual([
            { op: 'navigateSource', source: HTML_SOURCE, options: { timeoutMs: 5_000 } }
        ]);
    });

    it('starts a FILE source and reports the document url the handle committed', async () => {
        const fake = createFakeHandle({ navigateSource: async () => undefined });
        const registry = createBrowserInstanceRegistry({ configuration: {}, launch: async () => fake.handle });

        expect(await registry.start({ source: FILE_SOURCE, viewport: { width: 1_280, height: 720 } })).toEqual({
            id: 'browser-1',
            url: FILE_SOURCE.mode === 'file' ? FILE_SOURCE.url : '',
            title: 'a page'
        });
        // `signal` is ABSENT, not undefined, exactly as the URL path passes it.
        expect(fake.calls[0]).toEqual({ op: 'navigateSource', source: FILE_SOURCE, options: {} });
    });

    it('closes a URL-only handle and refuses a local start instead of opening the wrong page', async () => {
        const { registry, handles } = createRegistry();

        expect(await messageOf(registry.start({ source: HTML_SOURCE, viewport: { width: 1_280, height: 720 } }))).toBe(
            'browser action "start" cannot render a local page here: the configured browser launcher has no `navigateSource` capability; pass a "url" or no source to start on about:blank.'
        );
        // R1's no-leak rule on the capability leg: the blank Chromium is closed and no entry
        // survives. The id is consumed, exactly like any other failed launch.
        expect(handles[0]!.closeCount()).toBe(1);
        expect(registry.size()).toBe(0);
        expect(await registry.list()).toEqual({ instances: [] });
        expect((await registry.start(startInput())).id).toBe('browser-2');
    });

    it('closes the handle and keeps the actionable sentence when a local start fails', async () => {
        const missing = createBrowserInstanceRegistry({
            configuration: {},
            launch: async () =>
                createFakeHandle({
                    navigateSource: async () => undefined,
                    rejects: { navigateSource: new HarnessError('browser "file" does not exist: /srv/pages/report.svg') }
                }).handle
        });

        // A `HarnessError` is already the model-facing sentence (the preflight diagnostic), so
        // `opFailure` passes it through untouched.
        expect(await messageOf(missing.start({ source: FILE_SOURCE, viewport: { width: 1_280, height: 720 } }))).toBe(
            'browser "file" does not exist: /srv/pages/report.svg'
        );
        expect(missing.size()).toBe(0);

        const broken = createRegistry({
            factory: () =>
                createFakeHandle({
                    navigateSource: async () => undefined,
                    rejects: { navigateSource: new Error('net::ERR_FAILED') }
                })
        });

        expect(await messageOf(broken.registry.start({ source: HTML_SOURCE, viewport: { width: 1_280, height: 720 } }))).toBe(
            'browser could not start an instance — action "start" launches a dedicated Chromium, so check that the browser is installed and the url is reachable (net::ERR_FAILED).'
        );
        expect(broken.handles[0]!.closeCount()).toBe(1);
        expect(broken.registry.size()).toBe(0);
    });

    it('navigates a local source through the capability, and reports where it landed', async () => {
        const { registry, handles } = createRegistry({
            factory: () => createFakeHandle({ navigateSource: async () => undefined })
        });

        await registry.start(startInput('https://example.com/before'));
        handles[0]!.calls.length = 0;

        expect(await registry.navigate({ id: 'browser-1', source: HTML_SOURCE, timeoutMs: 9_000 })).toEqual({
            id: 'browser-1',
            url: 'about:blank',
            title: 'a page'
        });
        expect(handles[0]!.calls).toEqual([
            { op: 'navigateSource', source: HTML_SOURCE, options: { timeoutMs: 9_000 } }
        ]);

        expect(await registry.navigate({ id: 'browser-1', source: FILE_SOURCE })).toEqual({
            id: 'browser-1',
            url: 'file:///srv/pages/report.svg',
            title: 'a page'
        });
        expect(handles[0]!.closeCount()).toBe(0);
    });

    it('refuses a local navigate on a URL-only instance WITHOUT killing it', async () => {
        const { registry, handles } = createRegistry();

        await registry.start(startInput('https://example.com/before'));

        expect(await messageOf(registry.navigate({ id: 'browser-1', source: HTML_SOURCE }))).toBe(
            'browser cannot open a local page in browser-1: the configured browser launcher has no `navigateSource` capability; the instance is still on its current page.'
        );
        // The refusal is about the LAUNCHER, not the page: the instance is still live, not
        // closed, and can still take a url.
        expect(registry.size()).toBe(1);
        expect(handles[0]!.closeCount()).toBe(0);
        expect((await registry.list()).instances.map((row) => row.id)).toEqual(['browser-1']);

        expect(await registry.navigate({ id: 'browser-1', url: 'https://example.com/after' })).toEqual({
            id: 'browser-1',
            url: 'https://example.com/after',
            title: 'a page'
        });
    });

    it('leaves a failed local navigate registered, with the instance sentence and its own page', async () => {
        const { registry, handles } = createRegistry({
            factory: () =>
                createFakeHandle({
                    navigateSource: async () => undefined,
                    rejects: { navigateSource: new Error('Timeout 30000ms exceeded') }
                })
        });

        await registry.start(startInput('https://example.com/before'));

        expect(await messageOf(registry.navigate({ id: 'browser-1', source: FILE_SOURCE }))).toBe(
            'browser could not render the local page in browser-1 (Timeout 30000ms exceeded).'
        );
        expect(registry.size()).toBe(1);
        expect(handles[0]!.closeCount()).toBe(0);
    });

    it('refuses two sources, no navigate source, and an invalid local source at the registry door', async () => {
        const { registry } = createRegistry({
            factory: () => createFakeHandle({ navigateSource: async () => undefined })
        });

        await registry.start(startInput());

        expect(await messageOf(registry.start({ url: 'https://example.com/x', source: HTML_SOURCE, viewport: { width: 1_280, height: 720 } }))).toBe(
            'browser action "start" accepts either a "url" or a local page source, not both.'
        );
        expect(await messageOf(registry.navigate({ id: 'browser-1' }))).toBe(
            'browser action "navigate" needs exactly one page source: "url", "html", or "file".'
        );
        expect(
            await messageOf(registry.navigate({ id: 'browser-1', url: 'https://example.com/x', source: HTML_SOURCE }))
        ).toBe('browser action "navigate" accepts only one page source: pass one of "url", "html", or "file".');
        // A direct caller can hand a runtime shape the type forbids; the registry refuses it
        // rather than forwarding a `url` source to a capability that only accepts local ones.
        expect(
            await messageOf(
                registry.navigate({
                    id: 'browser-1',
                    source: { mode: 'url', url: 'https://example.com/x' } as unknown as ScreenshotLocalSource
                })
            )
        ).toBe('browser action "navigate" accepts an "html" or "file" local source, or a "url".');
    });
});

// ---------------------------------------------------------------------------
// 4. Dispatch by id (R3)
// ---------------------------------------------------------------------------

describe('dispatch by id (R3)', () => {
    it('routes navigate, click and type to the handle that owns the id', async () => {
        // Three instances, three independent call logs. "An id acted on the wrong page" is
        // the failure mode this pins, and it is only visible with more than one handle.
        const made: FakeHandle[] = [];
        const { registry } = createRegistry({
            factory: () => {
                const fake = createFakeHandle({ url: 'about:blank' });

                made.push(fake);

                return fake;
            }
        });

        await registry.start(startInput());
        await registry.start(startInput());
        await registry.start(startInput());

        expect(made).toHaveLength(3);

        expect(await registry.navigate({ id: 'browser-2', url: 'https://example.com/second', timeoutMs: 9_000 })).toEqual({
            id: 'browser-2',
            url: 'https://example.com/second',
            title: 'a page'
        });
        expect(await registry.click({ id: 'browser-3', selector: '#go', button: 'right', doubleClick: true })).toEqual({
            browserId: 'browser-3',
            clicked: true,
            url: 'about:blank',
            title: 'a page'
        });
        expect(await registry.type({ id: 'browser-1', selector: '#field', text: 'hello', pressEnter: true })).toEqual({
            browserId: 'browser-1',
            typed: true,
            url: 'about:blank',
            title: 'a page'
        });

        // One exact call log per handle: the navigate went to `browser-2` ONLY, with the
        // gated url and the timeout it was given, and the mouse/keyboard options passed
        // through untouched.
        expect(made[1]!.calls).toEqual([{ op: 'navigate', options: { url: 'https://example.com/second', timeoutMs: 9_000 } }]);
        expect(made[2]!.calls).toEqual([{ op: 'click', options: { selector: '#go', button: 'right', doubleClick: true } }]);
        expect(made[0]!.calls).toEqual([{ op: 'type', options: { selector: '#field', text: 'hello', pressEnter: true } }]);
        expect(made.map((fake) => fake.closeCount())).toEqual([0, 0, 0]);
    });

    it('reports the POST-op url and title, because a click can navigate', async () => {
        const fake = createFakeHandle({ url: 'https://example.com/form', title: 'Form' });
        const registry = createBrowserInstanceRegistry({ configuration: {}, launch: async () => fake.handle });

        await registry.start(startInput('https://example.com/form'));

        // The page moves while the click is in flight, which is what a real click on a link
        // does; the result must quote where the page ENDED UP, not the argument it was given.
        fake.setPageUrl('https://example.com/result');

        expect(await registry.click({ id: 'browser-1', selector: 'a.next' })).toEqual({
            browserId: 'browser-1',
            clicked: true,
            url: 'https://example.com/result',
            title: 'Form'
        });

        fake.setPageUrl('https://example.com/typed');

        expect(await registry.type({ id: 'browser-1', selector: '#q', text: 'x' })).toEqual({
            browserId: 'browser-1',
            typed: true,
            url: 'https://example.com/typed',
            title: 'Form'
        });
    });

    it('names the failing op, and shapes the two interaction timeouts as one actionable sentence', async () => {
        const { registry } = createRegistry({
            factory: () =>
                createFakeHandle({
                    rejects: {
                        navigate: new Error('net::ERR_CONNECTION_REFUSED'),
                        click: new Error('Timeout 30000ms exceeded'),
                        type: new Error('Timeout 30000ms exceeded')
                    }
                })
        });

        await registry.start(startInput());

        // Navigate keeps the generic sentence: the detail rides in parentheses so the
        // actionable word (`net::ERR_`) survives. R7 shapes click/type instead: a timeout is
        // named with its tool, selector, instance and EFFECTIVE deadline, and the remedy is
        // the two levers the caller owns. A plain `Error` (no `name`) is detected through the
        // narrow `Timeout Nms exceeded` clause, which a re-wrapping host keeps.
        expect(await messagesFor([
            ['navigate', registry.navigate({ id: 'browser-1', url: 'https://example.com/x' })],
            ['click', registry.click({ id: 'browser-1', selector: '#go' })],
            ['type', registry.type({ id: 'browser-1', selector: '#field', text: 'x' })]
        ])).toEqual({
            navigate: 'browser could not open "https://example.com/x" in browser-1 (net::ERR_CONNECTION_REFUSED).',
            click: 'userClick timed out after 30000 ms waiting for "#go" in browser-1; raise "timeoutMs" or check the selector and the element\'s state.',
            type: 'userType timed out after 30000 ms waiting for "#field" in browser-1; raise "timeoutMs" or check the selector and the element\'s state.'
        });
    });

    it('names the caller-supplied timeout for both interaction tools, stripping Playwright\'s Call log (R7)', async () => {
        // The real shape Playwright throws: `name === 'TimeoutError'`, and a payload that is a
        // `Call log` plus a locator dump. None of that belongs in the model's sentence.
        const timeout = new Error(
            [
                "locator.click: Timeout 1234ms exceeded.",
                'Call log:',
                "  - waiting for locator('#go')",
                '  - locator resolved to <button id="go">Go</button>'
            ].join('\n')
        );

        timeout.name = 'TimeoutError';

        const { registry } = createRegistry({
            factory: () => createFakeHandle({ rejects: { click: timeout } })
        });

        await registry.start(startInput());

        const clickMessage = await messageOf(
            registry.click({ id: 'browser-1', selector: '#go', timeoutMs: 1_234 })
        );

        expect(clickMessage).toBe(
            'userClick timed out after 1234 ms waiting for "#go" in browser-1; raise "timeoutMs" or check the selector and the element\'s state.'
        );
        expect(clickMessage).not.toContain('Call log');
        expect(clickMessage).not.toContain('locator resolved');

        // The same shape through `userType`, with its own effective deadline — the wording is
        // the tool's, and the number is the caller's.
        const typeTimeout = new Error('locator.pressSequentially: Timeout 7500ms exceeded.\nCall log:\n  - waiting for locator(\'#field\')');

        typeTimeout.name = 'TimeoutError';

        const typed = createRegistry({
            factory: () => createFakeHandle({ rejects: { type: typeTimeout } })
        });

        await typed.registry.start(startInput());

        const typeMessage = await messageOf(
            typed.registry.type({ id: 'browser-1', selector: '#field', text: 'x', timeoutMs: 7_500 })
        );

        expect(typeMessage).toBe(
            'userType timed out after 7500 ms waiting for "#field" in browser-1; raise "timeoutMs" or check the selector and the element\'s state.'
        );
        expect(typeMessage).not.toContain('Call log');
        expect(typeMessage).not.toContain('locator');
    });

    it('reports a strict-mode violation with the element count, never the element dump (R8)', async () => {
        const strict = new Error(
            [
                "locator.click: Error: strict mode violation: locator('p') resolved to 6 elements:",
                '    1) <p class="one">one</p> aka getByText(\'one\')',
                '    2) <p class="two">two</p> aka getByText(\'two\')',
                'Call log:',
                "  - waiting for locator('p')"
            ].join('\n')
        );

        const { registry } = createRegistry({
            factory: () => createFakeHandle({ rejects: { click: strict } })
        });

        await registry.start(startInput());

        // The count is read from the ORIGINAL message, before any 200-character slice.
        const message = await messageOf(registry.click({ id: 'browser-1', selector: 'p' }));

        expect(message).toBe('userClick "p" matched 6 elements in browser-1; use a more specific selector.');
        expect(message).not.toContain('Call log');
        expect(message).not.toContain('<p');
    });

    it('applies the userType wording to a strict violation on the pressEnter leg too (R8)', async () => {
        const strict = new Error(
            "locator.pressSequentially: Error: strict mode violation: locator('#q') resolved to 2 elements:\nCall log:\n  - waiting for locator('#q')"
        );

        const { registry } = createRegistry({
            factory: () => createFakeHandle({ rejects: { type: strict } })
        });

        await registry.start(startInput());

        // ONE registry catch wraps typing and Enter, so a strict violation on the Enter leg is
        // shaped exactly like one on the keystrokes.
        const message = await messageOf(
            registry.type({ id: 'browser-1', selector: '#q', text: 'x', pressEnter: true })
        );

        expect(message).toBe('userType "#q" matched 2 elements in browser-1; use a more specific selector.');
        expect(message).not.toContain('Call log');
    });

    it('falls back to "more than one element" when the strict count cannot be parsed (R8)', async () => {
        const strict = new Error(
            "locator.pressSequentially: Error: strict mode violation: locator('#note') resolved to several elements\nCall log:\n  - waiting for locator('#note')"
        );

        const { registry } = createRegistry({
            factory: () => createFakeHandle({ rejects: { type: strict } })
        });

        await registry.start(startInput());

        const message = await messageOf(registry.type({ id: 'browser-1', selector: '#note', text: 'x' }));

        expect(message).toBe('userType "#note" matched more than one element in browser-1; use a more specific selector.');
        expect(message).not.toContain('Call log');
    });

    it('lets caller cancellation outrank a timeout or a strict-looking failure (R7/R8)', async () => {
        const strict = new Error("strict mode violation: locator('#go') resolved to 3 elements");

        const { registry } = createRegistry({
            factory: () => createFakeHandle({ rejects: { click: strict } })
        });

        await registry.start(startInput());

        const controller = new AbortController();

        controller.abort();

        // The caller's verdict wins over any message shape: a cancelled call is never told to
        // raise `timeoutMs` or narrow a selector.
        expect(
            await messageOf(
                registry.click({ id: 'browser-1', selector: '#go', signal: controller.signal })
            )
        ).toBe('userClick in browser-1 was cancelled.');

        // The timeout shape, through `userType`, for the same reason: the sentence would
        // recommend `timeoutMs` to a caller who stopped the call.
        const timeout = new Error('Timeout 30000ms exceeded');

        timeout.name = 'TimeoutError';

        const timed = createRegistry({
            factory: () => createFakeHandle({ rejects: { type: timeout } })
        });

        await timed.registry.start(startInput());

        expect(
            await messageOf(
                timed.registry.type({
                    id: 'browser-1',
                    selector: '#q',
                    text: 'x',
                    signal: controller.signal
                })
            )
        ).toBe('userType in browser-1 was cancelled.');
    });

    it('keeps the bounded generic detail for an unrelated interaction failure', async () => {
        const noisy = new Error('y'.repeat(250));

        const { registry } = createRegistry({
            factory: () => createFakeHandle({ rejects: { click: noisy } })
        });

        await registry.start(startInput());

        // Exactly the pre-existing shape: the registered sentence plus the collapsed message
        // cut at 200 characters — and 201 in total only because of the wrapper punctuation.
        expect(await messageOf(registry.click({ id: 'browser-1', selector: '#go' }))).toBe(
            `userClick could not click "#go" in browser-1 (${'y'.repeat(200)}).`
        );
    });

    it('reports an unreadable url as an empty string rather than failing the op', async () => {
        // A real handle's `url()` throws once the page is gone; a result whose job is "here is
        // where the page is" says '' rather than dying (./instances.ts:284-290).
        const { registry } = createRegistry({ factory: () => createFakeHandle({ urlThrows: true }) });

        expect(await registry.start(startInput())).toEqual({ id: 'browser-1', url: '', title: 'a page' });
    });
});

// ---------------------------------------------------------------------------
// 5. The unknown-id refusal — one sentence per door, each naming the id
// ---------------------------------------------------------------------------

describe('the unknown-id refusal', () => {
    it('names the id and the door that lists the live ones, once per label', async () => {
        const { registry } = createRegistry();

        // Five doors, two sentences, because a model holding a `userClick` result needs the
        // remedy for THAT tool. Both name the id, and both point at action "list".
        expect(await messagesFor([
            ['browser navigate', registry.navigate({ id: 'browser-9', url: 'https://example.com/x' })],
            ['browser kill', registry.kill({ id: 'browser-9' })],
            ['userClick', registry.click({ id: 'browser-9', selector: '#x' })],
            ['userType', registry.type({ id: 'browser-9', selector: '#x', text: 'x' })],
            ['screenshot', registry.capture({ id: 'browser-9', fullPage: false, targetBytes: 5_000 })]
        ])).toEqual({
            'browser navigate': 'browser has no live instance "browser-9"; action "start" opens one, action "list" reports the live ids.',
            'browser kill': 'browser has no live instance "browser-9"; action "start" opens one, action "list" reports the live ids.',
            userClick: 'userClick needs a live browser instance: "browser-9" is not one, and the browser tool\'s action "list" reports the live ids.',
            userType: 'userType needs a live browser instance: "browser-9" is not one, and the browser tool\'s action "list" reports the live ids.',
            screenshot: 'screenshot needs a live browser instance: "browser-9" is not one, and the browser tool\'s action "list" reports the live ids.'
        });
    });

    it('refuses a dead id exactly like a never-issued one, and never reports a Playwright corpse', async () => {
        const { registry, handles } = createRegistry();

        await registry.start(startInput());
        await registry.kill({ id: 'browser-1' });

        // The entry is gone, so the next call answers in the same sentence rather than with
        // Playwright's `Target page, context or browser has been closed`.
        expect(await messageOf(registry.navigate({ id: 'browser-1', url: 'https://example.com/x' }))).toBe(
            'browser has no live instance "browser-1"; action "start" opens one, action "list" reports the live ids.'
        );
        expect(handles[0]!.closeCount()).toBe(1);
        expect(await registry.list()).toEqual({ instances: [] });
    });
});

// ---------------------------------------------------------------------------
// 6. The live report
// ---------------------------------------------------------------------------

describe('the live-instance report', () => {
    it('reports every live instance in start order, with the four summary fields', async () => {
        // `startedAt` is an epoch millisecond, so it is pinned through a faked clock rather
        // than asserted as "a number": the agent uses it to tell a page it opened seconds ago
        // from one it opened before a long detour.
        const started = Date.UTC(2026, 10, 29, 12, 0, 0);

        vi.useFakeTimers();
        vi.setSystemTime(new Date(started));

        const made: FakeHandle[] = [];
        // The urls the fake pages report. A fake launcher does not navigate anything (the
        // registry hands the url to the launcher, and the real launcher is the one that
        // navigates), so the page's own address is fixture state here.
        const pages = ['https://example.com/one', 'https://example.com/two'];
        const { registry } = createRegistry({
            factory: () => {
                const fake = createFakeHandle({ url: pages[made.length] ?? 'about:blank', title: `Page ${made.length + 1}` });

                made.push(fake);

                return fake;
            }
        });

        await registry.start({ ...startInput(), url: 'https://example.com/one' });
        await registry.start({ ...startInput(), url: 'https://example.com/two' });

        // The url is read LIVE at report time — a page may have navigated itself since.
        made[1]!.setPageUrl('https://example.com/two-now');

        expect(await registry.list()).toEqual({
            instances: [
                { id: 'browser-1', url: 'https://example.com/one', title: 'Page 1', startedAt: started },
                { id: 'browser-2', url: 'https://example.com/two-now', title: 'Page 2', startedAt: started }
            ]
        });

        // An empty registry is an empty list, not a refusal.
        await registry.killAll();
        expect(await registry.list()).toEqual({ instances: [] });
    });
});

// ---------------------------------------------------------------------------
// 7. The kill switches (R2)
// ---------------------------------------------------------------------------

describe('the kill switches', () => {
    it('kill closes the handle once, evicts the entry, and reports the id', async () => {
        const { registry, handles } = createRegistry();

        await registry.start(startInput());
        await registry.start(startInput());

        expect(await registry.kill({ id: 'browser-1' })).toEqual({ id: 'browser-1', killed: true });
        expect(handles[0]!.closeCount()).toBe(1);
        expect(handles[1]!.closeCount()).toBe(0);
        expect(registry.size()).toBe(1);

        // A second kill of the same id is the unknown-id refusal, not a double close: the
        // entry is gone, so the cap slot is free and the handle is not touched again.
        expect(await messageOf(registry.kill({ id: 'browser-1' }))).toBe(
            'browser has no live instance "browser-1"; action "start" opens one, action "list" reports the live ids.'
        );
        expect(handles[0]!.closeCount()).toBe(1);
    });

    it('reports a kill as killed even when the close rejects', async () => {
        // The close is best-effort (./instances.ts:306-317): an instance that is already dying
        // has nothing left to tell the agent, and `killed: true` is still true.
        const { registry } = createRegistry({ factory: () => createFakeHandle({ closeRejects: true }) });

        await registry.start(startInput());

        expect(await registry.kill({ id: 'browser-1' })).toEqual({ id: 'browser-1', killed: true });
        expect(await registry.list()).toEqual({ instances: [] });
    });

    it('killAll closes every live instance and reports the ids it closed, in order', async () => {
        const { registry, handles } = createRegistry();

        await registry.start(startInput());
        await registry.start(startInput());
        await registry.kill({ id: 'browser-1' });
        await registry.start(startInput());

        // Insertion order, and only what was ACTUALLY live: `browser-1` was already gone, and
        // reporting it again would claim a close that never happened.
        expect(await registry.killAll()).toEqual({ killed: ['browser-2', 'browser-3'] });
        expect(handles.map((fake) => fake.closeCount())).toEqual([1, 1, 1]);
        expect(registry.size()).toBe(0);

        // The escape hatch of an agent that lost track of its ids is idempotent: nothing left
        // is an empty list, not an error.
        expect(await registry.killAll()).toEqual({ killed: [] });
    });
});

// ---------------------------------------------------------------------------
// 8. Disconnect eviction (R5's third death)
// ---------------------------------------------------------------------------

describe('disconnect eviction', () => {
    it('drops the instance when the browser dies by itself, and later ops name the id', async () => {
        const { registry, handles } = createRegistry();

        await registry.start(startInput());
        expect(registry.size()).toBe(1);

        // A crash, a kill from outside, a CDP host that closed the context it gave us: the
        // handle's death notice is the only signal, and it takes the entry with it.
        handles[0]!.disconnect();

        expect(await messageOf(registry.navigate({ id: 'browser-1', url: 'https://example.com/x' }))).toBe(
            'browser has no live instance "browser-1"; action "start" opens one, action "list" reports the live ids.'
        );
        expect(await registry.list()).toEqual({ instances: [] });
        // The slot is free, and eviction alone never calls `close` — there is no browser left
        // to close, and a close on a corpse is what produced the misleading sentences before.
        expect(handles[0]!.closeCount()).toBe(0);
        expect(registry.size()).toBe(0);
        expect((await registry.start(startInput())).id).toBe('browser-2');
    });

    it('evicts a browser that dies during its own launch, and a later dispose cannot double-close', async () => {
        // The listener is registered AFTER the entry exists (./instances.ts:383-388), which is
        // the only reason a death in the same tick as the launch has anything to evict.
        const made: FakeHandle[] = [];
        const { registry } = createRegistry({
            factory: () => {
                const fake = createFakeHandle();

                made.push(fake);

                return fake;
            }
        });

        expect((await registry.start(startInput())).id).toBe('browser-1');

        made[0]!.disconnect();

        expect(registry.size()).toBe(0);
        await registry.dispose();
        expect(made[0]!.closeCount()).toBe(0);
    });
});

// ---------------------------------------------------------------------------
// 9. dispose (R5) — the door harness.dispose() runs
// ---------------------------------------------------------------------------

describe('dispose (R5)', () => {
    it('closes every live handle once each, and empties the registry', async () => {
        const { registry, handles } = createRegistry();

        await registry.start(startInput());
        await registry.start(startInput());

        await expect(registry.dispose()).resolves.toBeUndefined();

        expect(handles.map((fake) => fake.closeCount())).toEqual([1, 1]);
        expect(registry.size()).toBe(0);
        expect(await registry.list()).toEqual({ instances: [] });
    });

    it('never throws even when every close rejects, and is idempotent', async () => {
        const { registry, handles } = createRegistry({ factory: () => createFakeHandle({ closeRejects: true }) });

        await registry.start(startInput());
        await registry.start(startInput());

        await expect(registry.dispose()).resolves.toBeUndefined();
        await expect(registry.dispose()).resolves.toBeUndefined();
        await expect(registry.dispose()).resolves.toBeUndefined();

        // `harness.dispose()` runs this from a teardown, where a throw would replace the
        // teardown it belongs to. And a second dispose does not re-close: the map was cleared,
        // so there is nothing left to close.
        expect(handles.map((fake) => fake.closeCount())).toEqual([1, 1]);
    });

    it('refuses a later start rather than resurrecting a browser nobody owns', async () => {
        const { registry, handles } = createRegistry();

        await registry.start(startInput());
        await registry.dispose();

        expect(await messageOf(registry.start(startInput()))).toBe(
            'browser cannot start an instance: this harness is disposed, and a disposed harness does not re-spawn browsers.'
        );
        // A disposed registry is inert in every direction: the live instance is gone and the
        // report is empty, so a rebuilt harness gets a fresh id space and an empty map (R5).
        expect(handles[0]!.closeCount()).toBe(1);
        expect(await registry.list()).toEqual({ instances: [] });
        expect(await messageOf(registry.kill({ id: 'browser-1' }))).toBe(
            'browser has no live instance "browser-1"; action "start" opens one, action "list" reports the live ids.'
        );
    });

    it('leaves another harness alone, and closeBrowserInstances() closes them all', async () => {
        // R5's two halves in one pin: `dispose()` is per-harness — one session's teardown must
        // not kill another session's workspace — and `closeBrowserInstances()` is the
        // process-wide door a CLI host or a lane-worker teardown needs, because an instance has
        // no idle timer and nothing else in the package will ever close one.
        const first = createRegistry();
        const second = createRegistry();

        await first.registry.start(startInput());
        await first.registry.start(startInput());
        await second.registry.start(startInput());

        await first.registry.dispose();

        expect(first.handles.map((fake) => fake.closeCount())).toEqual([1, 1]);
        expect(second.handles[0]!.closeCount()).toBe(0);
        expect(second.registry.size()).toBe(1);

        await expect(closeBrowserInstances()).resolves.toBeUndefined();

        expect(second.handles[0]!.closeCount()).toBe(1);
        expect(second.registry.size()).toBe(0);

        // Every registry the door reached is now disposed, so a later start is a refusal
        // rather than a resurrection — and calling the door again is a no-op, which is what
        // lets a host put it on every exit path.
        expect(await messageOf(second.registry.start(startInput()))).toBe(
            'browser cannot start an instance: this harness is disposed, and a disposed harness does not re-spawn browsers.'
        );
        await expect(closeBrowserInstances()).resolves.toBeUndefined();
    });
});

// ---------------------------------------------------------------------------
// 10. The live capture (R4) — the real §7 ladder against the instance's own page
// ---------------------------------------------------------------------------

describe('the live capture (R4)', () => {
    // The rung order the ladder actually pays for, spelled out (./fit.ts:230-246): PNG at
    // device scale, PNG forced to 1×, then JPEG device/1× at each quality. `quality` appears
    // on a JPEG rung only and `clip` on a tile rung only, so a stray key fails.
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

    // One capture run: the registry owns the ladder, so the assertions below are the rung list
    // the handle was asked for and the fitted answer it gave back.
    const captureOf = async (
        handle: FakeHandleOptions,
        input: { id?: string; fullPage: boolean; targetBytes: number; timeoutMs?: number; waitForSelector?: string; delayMs?: number }
    ) => {
        const fake = createFakeHandle(handle);
        const registry = createBrowserInstanceRegistry({ configuration: {}, launch: async () => fake.handle });

        await registry.start({ ...startInput(), url: 'https://example.com/page' });

        const fitted = await registry
            .capture({
                id: input.id ?? 'browser-1',
                fullPage: input.fullPage,
                targetBytes: input.targetBytes,
                ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
                ...(input.waitForSelector === undefined ? {} : { waitForSelector: input.waitForSelector }),
                ...(input.delayMs === undefined ? {} : { delayMs: input.delayMs })
            })
            .then(
                (value) => ({
                    tiles: value.tiles,
                    // Byte length plus MIME, rather than the bytes themselves: the fixture
                    // sizes are the fact under test, and the padding is not.
                    images: value.images.map((image) => ({ bytes: image.data.byteLength, mime: image.mime }))
                }),
                (error: unknown) => ({ failure: (error as Error).message })
            );

        const captureCalls = fake.calls.filter((call) => call.op === 'capture') as Array<{ spec: ScreenshotCaptureSpec; options: BrowserInstanceCaptureOptions }>;

        return { fake, fitted, specs: captureCalls.map((call) => call.spec), options: captureCalls.map((call) => call.options) };
    };

    it('asks for the §5 waits first, then fits the viewport box without measuring', async () => {
        const { fake, fitted, specs, options } = await captureOf({}, {
            fullPage: false,
            targetBytes: 5_000,
            waitForSelector: '#app',
            delayMs: 250,
            timeoutMs: 45_000
        });

        // The waits run against the instance's own page — the same §5 step the one-shot path
        // runs — with the caller's selector and margin.
        expect(fake.calls[0]).toEqual({ op: 'settle', options: { waitForSelector: '#app', delayMs: 250, timeoutMs: 45_000 } });
        // A viewport capture IS the viewport, so the geometry round trip is skipped entirely
        // (./instances.ts:541-544): one fewer chance to stall on a wedged page.
        expect(fake.calls.some((call) => call.op === 'measure')).toBe(false);
        expect(specs).toEqual([{ type: 'png', scale: 'device' }]);
        expect(fitted).toEqual({ tiles: 1, images: [{ bytes: 12, mime: 'image/png' }] });
        // Each rung is asked of the handle with the REQUEST's posture, never the rung's.
        expect(options).toEqual([{ fullPage: false, timeoutMs: 45_000 }]);
    });

    it('defaults the waits it was not given: no selector, no margin, the 30 s ceiling', async () => {
        const { fake, options } = await captureOf({}, { fullPage: false, targetBytes: 5_000 });

        expect(fake.calls[0]).toEqual({ op: 'settle', options: { delayMs: 0, timeoutMs: 30_000 } });
        // `waitForSelector` is ABSENT, not empty: the page settles without a selector wait.
        expect(Object.keys((fake.calls[0] as { options: BrowserInstanceSettleOptions }).options)).toEqual(['delayMs', 'timeoutMs']);
        expect(options).toEqual([{ fullPage: false, timeoutMs: 30_000 }]);
    });

    it('measures a full page and tiles a 20 000 px document into two exact bands', async () => {
        // 20 000 CSS px is over the 16 384 px capture ceiling, so `tileCountFor` answers 2 and
        // the cheap single-capture rungs are never attempted (./fit.ts:262-282). The bands are
        // equal segments, full width, stacked from y=0.
        const { fake, fitted, specs } = await captureOf(
            { box: { width: 1_000, height: 20_000 }, image: (spec) => shot(Math.ceil(((spec.clip?.width ?? 0) * (spec.clip?.height ?? 0)) / 400)) },
            { fullPage: true, targetBytes: 30_000 }
        );

        expect(fake.calls.filter((call) => call.op === 'measure')).toEqual([{ op: 'measure' }]);
        expect(specs).toEqual([
            { type: 'png', scale: 'device', clip: { x: 0, y: 0, width: 1_000, height: 10_000 } },
            { type: 'png', scale: 'device', clip: { x: 0, y: 10_000, width: 1_000, height: 10_000 } }
        ]);
        expect(fitted).toEqual({
            tiles: 2,
            images: [
                { bytes: 25_000, mime: 'image/png' },
                { bytes: 25_000, mime: 'image/png' }
            ]
        });
    });

    it('walks the ladder when the target is tight, and answers JPEG only once the PNG cannot fit', async () => {
        // A page whose PNG is 5 000 bytes against a 1 000-byte target: both PNG rungs refuse,
        // and JPEG q90 at device scale is where a JPEG answers — §7's cheap-first order,
        // visible as the call list rather than claimed about it.
        const { fitted, specs } = await captureOf({ image: (spec) => shot(spec.type === 'png' ? 5_000 : 900, spec.type) }, {
            fullPage: false,
            targetBytes: 1_000
        });

        expect(specs).toEqual(RUNGS.slice(0, 3));
        expect(fitted).toEqual({ tiles: 1, images: [{ bytes: 900, mime: 'image/jpeg' }] });
    });

    it('names a target below the profile as maxBytes when a viewport cannot fit (R6)', async () => {
        const { fitted, specs } = await captureOf({ image: () => shot(5_000) }, { fullPage: false, targetBytes: 1_000 });

        // The direct registry target is already clipped by `index.ts` in the real call; here
        // it is the effective target, and it is below the profile, so the sentence names the
        // argument the ladder missed rather than the attachment limit.
        expect(fitted).toEqual({
            failure: 'screenshot could not fit the page under "maxBytes" (1000); raise it or narrow the viewport.'
        });
        // Exactly the ten rungs and NO clip: a viewport capture is one screen the caller
        // framed, so cutting it produces two half-screens.
        expect(specs).toEqual(RUNGS);
    });

    it('keeps TILE_CAP_MESSAGE for a page that needs a fifth image, without paying for one capture', async () => {
        // 70 000 px is five 16 384 px bands, and the media profile has no fifth attachment: a
        // refusal with a remedy, and the ladder never opens a capture it knows cannot succeed.
        // `opFailure` passes the HarnessError through whole (./instances.ts:114).
        const { fitted, specs } = await captureOf({ box: { width: 1_000, height: 70_000 } }, { fullPage: true, targetBytes: 30_000 });

        expect(fitted).toEqual({ failure: TILE_CAP_MESSAGE });
        expect(specs).toEqual([]);
    });

    it('names the instance when the page refuses to settle, and the caller when it aborted', async () => {
        const failing = createBrowserInstanceRegistry({
            configuration: {},
            launch: async () => createFakeHandle({ rejects: { settle: new Error('Timeout 30000ms exceeded') } }).handle
        });

        await failing.start(startInput());

        // The generic wrap: one readable sentence naming the instance, with the detail in
        // parentheses instead of a stack.
        expect(await messageOf(failing.capture({ id: 'browser-1', fullPage: false, targetBytes: 5_000 }))).toBe(
            'screenshot could not capture the live page of browser-1 (Timeout 30000ms exceeded).'
        );

        const controller = new AbortController();

        controller.abort();

        const cancelled = createBrowserInstanceRegistry({
            configuration: {},
            launch: async () => createFakeHandle({ rejects: { settle: new Error('the caller cancelled the operation') } }).handle
        });

        await cancelled.start(startInput());

        expect(await messageOf(cancelled.capture({ id: 'browser-1', fullPage: false, targetBytes: 5_000, signal: controller.signal }))).toBe(
            'screenshot of browser-1 was cancelled.'
        );
        // AN ABORTED CAPTURE LEAVES THE INSTANCE OPEN — the caller may retry, and a workspace is
        // not disposable the way a one-shot capture browser is (the abort design, R2).
        expect(cancelled.size()).toBe(1);
    });
});
