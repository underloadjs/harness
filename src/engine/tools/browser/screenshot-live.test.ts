// `screenshot browserId` — the fourth capture SOURCE (2026-11-29 browser-instance task, R4).
//
// R4 is a one-sentence claim with three parts: a live instance is a SOURCE, not a modifier;
// the image ladder is the SAME ladder a one-shot render runs; and the media tail is the SAME
// tail. Each part needs its own kind of evidence, and none of it is in ./screenshot.test.ts
// (that file has no registry to point a camera at) or in ./instances.test.ts (which stops at
// the registry's `FittedScreenshot` and never builds an attachment):
//
//   1. the schema — `browserId` joins the root `oneOf`, so a validating door refuses
//      `browserId` + `url` (two branches) exactly as it refuses `url` + `html`;
//   2. the tool body — the arguments that describe HOW to LOAD a page have nothing to
//      describe for a page that is already loaded, so they are refused rather than ignored,
//      while `fullPage` / `waitForSelector` / `delayMs` / `timeoutMs` / `maxBytes` apply;
//   3. the tail — the same `clampTarget` ceiling, the same `fitScreenshot` ladder, the same
//      `attachmentFor` names, and the same `toolMedia('', attachments)`, compared BYTE-FOR-BYTE
//      against a one-shot capture of the same geometry through the same toolset.
//
// No browser: the instance side is `configuration.launch` (a fake handle) and the one-shot
// side is `configuration.capture` (the render seam). Where both are configured, the file also
// pins that a `browserId` call never touches the capture seam — the live path owns the page,
// because the page already exists.

import { describe, expect, it } from 'vitest';
// `screenshot browserId` runs the REAL `fitScreenshot` (through the registry), so the fit
// sentences below are pinned as literals; the fit module itself is not imported here.
import { MAX_DOWNLOAD_ATTACHMENT_BYTES } from '../../shared/attachments';
import { SCREENSHOT_METADATA, createBrowserToolset, createScreenshotTool } from './index';
import { resolveToolParameters } from '../../core';
import type {
    BrowserInstanceHandle,
    BrowserInstanceSettleOptions,
    BrowserToolConfiguration,
    ScreenshotCapture,
    ScreenshotCaptureSpec,
    ScreenshotCapturedImage
} from '../../types';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

// An encoded answer of exactly `bytes` decoded bytes, carrying the PNG signature the
// attachment validator signs on.
const shot = (bytes: number): ScreenshotCapturedImage => {
    const data = new Uint8Array(bytes);

    data.set(PNG_SIGNATURE);

    return { data, mime: 'image/png' };
};

// The bytes `shot()` produces, spelled out so an attachment's base64 is asserted as a value
// rather than compared with the expression the implementation used.
const pngBytes = (bytes: number): number[] => [...PNG_SIGNATURE, ...new Array(Math.max(0, bytes - PNG_SIGNATURE.length)).fill(0)];
const base64 = (bytes: readonly number[]): string => Buffer.from(bytes).toString('base64');

// The rung order the ladder pays for (./fit.ts:230-246). `quality` appears on a JPEG rung
// only and `clip` on a tile rung only.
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

type LiveHandle = {
    handle: BrowserInstanceHandle;
    settles: BrowserInstanceSettleOptions[];
    specs: ScreenshotCaptureSpec[];
    captureOptions: Array<Record<string, unknown>>;
    measureCount: () => number;
};

// A live page: a fixed document box, and a size table for the §7 ladder. `box` is what
// `measure()` answers, so a `fullPage` capture's tile plan is fixture state and can be pinned
// exactly.
const createLiveHandle = (page: { box: { width: number; height: number }; size: (spec: ScreenshotCaptureSpec) => number }): LiveHandle => {
    const settles: BrowserInstanceSettleOptions[] = [];
    const specs: ScreenshotCaptureSpec[] = [];
    const captureOptions: Array<Record<string, unknown>> = [];
    let measures = 0;

    const handle: BrowserInstanceHandle = {
        navigate: async () => undefined,
        click: async () => undefined,
        type: async () => undefined,
        settle: async (options) => {
            settles.push(options ?? {});
        },
        measure: async () => {
            measures += 1;

            return page.box;
        },
        capture: async (spec, options) => {
            specs.push(spec);
            captureOptions.push((options ?? {}) as unknown as Record<string, unknown>);

            return shot(page.size(spec));
        },
        url: () => 'https://example.com/live',
        title: async () => 'Live',
        close: async () => undefined,
        onDisconnect: () => undefined
    };

    return {
        handle,
        settles,
        specs,
        captureOptions,
        measureCount: () => measures
    };
};

// A toolset whose live page is `page` and whose one-shot renderer is the seam. Both seams on
// one toolset is deliberate: it lets a pin ask WHICH renderer a `browserId` call used.
const createLiveTools = (
    page: { box: { width: number; height: number }; size: (spec: ScreenshotCaptureSpec) => number },
    configuration: BrowserToolConfiguration = {},
    seam?: ScreenshotCapture
) => {
    let made = 0;
    const handles: LiveHandle[] = [];
    const seamRequests: Array<Record<string, unknown>> = [];

    const capture: ScreenshotCapture = async (request, spec) => {
        seamRequests.push({ request, spec } as unknown as Record<string, unknown>);

        return shot(page.size(spec));
    };

    const toolset = createBrowserToolset({
        ...configuration,
        ...(seam === undefined ? {} : { capture }),
        launch: async () => {
            const live = createLiveHandle(page);

            handles.push(live);
            made += 1;

            return live.handle;
        }
    });

    return { toolset, handles, seamRequests, started: () => made };
};

// The default page for the argument and posture pins: a viewport-sized document whose PNG is
// small enough that the ladder always stops on rung 1.
const SMALL = { box: { width: 1_280, height: 720 }, size: () => 12 };

// One live capture through the tool.
const captureLive = (toolset: ReturnType<typeof createLiveTools>['toolset'], parameters: unknown) =>
    toolset.screenshot(parameters as never);

// Opening the page is the `browser` tool's job: an id exists only after action "start" has
// issued it, and a capture that never started is only ever testing the unknown-id sentence.
const startLive = (toolset: ReturnType<typeof createLiveTools>['toolset']) =>
    toolset.browser({ action: 'start' } as never);

const messageOf = async (run: Promise<unknown>): Promise<string> =>
    await run.then(
        () => {
            throw new Error('expected the call to fail');
        },
        (error: unknown) => (error as Error).message
    );

const messagesFor = async (
    run: (index: number) => Promise<unknown>,
    cases: readonly string[]
): Promise<Record<string, string>> => {
    const settled = cases.map((label, index) => [label, messageOf(run(index))] as const);
    const answers: Record<string, string> = {};

    for (const [label, message] of settled) answers[label] = await message;

    return answers;
};

// ---------------------------------------------------------------------------
// 1. The schema door: `browserId` is a source, so it shares the root `oneOf`
// ---------------------------------------------------------------------------

describe('the fourth schema branch', () => {
    const schema = SCREENSHOT_METADATA.parameters as Record<string, unknown>;

    it('passes a browserId-only call, with every knob that applies to a live page', () => {
        const bare = { browserId: 'browser-1' };

        expect(resolveToolParameters(schema, bare, 'model')).toEqual(bare);

        // `fullPage`, `waitForSelector`, `delayMs`, `timeoutMs` and `maxBytes` are legal with
        // an id: they say WHEN to look and how big the image may be, not what to load.
        const knobs = { browserId: 'browser-2', fullPage: true, waitForSelector: '#app', delayMs: 0, timeoutMs: 60_000, maxBytes: 2_000 };

        expect(resolveToolParameters(schema, knobs, 'model')).toEqual(knobs);
    });

    it('refuses a live id beside any other source, because two oneOf branches match', () => {
        // The same mechanism that refuses `url` + `html`, applied to the fourth branch: a
        // validating door cannot be told which of the two sources the caller meant, and
        // guessing would render a DIFFERENT page and report it as the instance.
        for (const other of [{ url: 'https://example.com/x' }, { html: '<p/>' }, { file: 'page.html' }]) {
            expect(() => resolveToolParameters(schema, { browserId: 'browser-1', ...other }, 'model')).toThrow(
                '$ must match exactly one of the allowed shapes (matched 2).'
            );
        }

        // The id shape is DECLARED for the providers that do enforce `pattern`; this repo's
        // runtime validator has no `pattern` rule (../core/schema-validation.ts:13-15), so the
        // body's `BROWSER_ID_EXPRESSION` is the door that bites — pinned in section 2.
        expect(resolveToolParameters(schema, { browserId: 'instance-1' }, 'model')).toEqual({ browserId: 'instance-1' });
    });
});

// ---------------------------------------------------------------------------
// 2. The body's pairing rules: an argument that would be ignored is refused
// ---------------------------------------------------------------------------

describe('the arguments a live capture accepts and refuses', () => {
    it('refuses every load-time argument beside an id, one exact sentence each', async () => {
        const { toolset, started } = createLiveTools(SMALL, {}, undefined);

        // The rows run against a LIVE page: the pairing checks run before the registry is
        // asked (./index.ts:742-765 precedes `captureLiveInstance`), so the verdict here is
        // the argument check and not the unknown-id sentence in disguise.
        await startLive(toolset);
        expect(started()).toBe(1);
        const rows = [
            ['baseUrl', { browserId: 'browser-1', baseUrl: 'https://cdn.example/base/' }],
            ['viewport', { browserId: 'browser-1', viewport: { width: 800, height: 600 } }],
            ['waitUntil', { browserId: 'browser-1', waitUntil: 'networkidle' }],
            ['colorScheme', { browserId: 'browser-1', colorScheme: 'dark' }],
            ['url beside it', { browserId: 'browser-1', url: 'https://example.com/x' }],
            ['html beside it', { browserId: 'browser-1', html: '<p/>' }],
            ['file beside it', { browserId: 'browser-1', file: 'page.html' }],
            ['a hallucinated id', { browserId: 'page-1' }],
            ['an empty id', { browserId: '' }]
        ] as const;

        expect(await messagesFor((index) => captureLive(toolset, rows[index]![1]), rows.map(([label]) => label))).toEqual({
            baseUrl: 'screenshot "baseUrl" is only accepted with "html"; a live instance is already on its page.',
            viewport:
                'screenshot "viewport" is not accepted with "browserId"; the instance keeps the viewport `browser` action "start" opened it with.',
            waitUntil:
                'screenshot "waitUntil" and "colorScheme" describe a page being loaded and are not accepted with "browserId"; the instance is already on its page.',
            colorScheme:
                'screenshot "waitUntil" and "colorScheme" describe a page being loaded and are not accepted with "browserId"; the instance is already on its page.',
            'url beside it': 'screenshot accepts only one source: pass one of "url", "html", "file", or "browserId".',
            'html beside it': 'screenshot accepts only one source: pass one of "url", "html", "file", or "browserId".',
            'file beside it': 'screenshot accepts only one source: pass one of "url", "html", "file", or "browserId".',
            'a hallucinated id': 'screenshot "browserId" must be an instance id the browser tool reported, like "browser-1".',
            'an empty id': 'screenshot "browserId" must be an instance id the browser tool reported, like "browser-1".'
        });
    });

    it('refuses the id shape before it asks the registry, so a typo is not reported as a dead page', async () => {
        const { toolset } = createLiveTools(SMALL);

        // Nothing is live. A malformed id still gets the SHAPE sentence — the check at
        // ./index.ts:743 precedes `captureLiveInstance`, so a typo is never reported as a dead
        // page — while a well-formed id reaches the registry and gets the not-live sentence.
        expect(await messageOf(captureLive(toolset, { browserId: 'browser-x' }))).toBe(
            'screenshot "browserId" must be an instance id the browser tool reported, like "browser-1".'
        );
        expect(await messageOf(captureLive(toolset, { browserId: 'browser-1' }))).toBe(
            'screenshot needs a live browser instance: "browser-1" is not one, and the browser tool\'s action "list" reports the live ids.'
        );
    });

    it('routes the id to the instance, never to the configured renderer, and counts a source', async () => {
        // With BOTH seams configured, a `browserId` call must use the live page: the capture
        // engine renders a page it loads itself, which would report a different document as
        // if it were the instance.
        const { toolset, handles, seamRequests, started } = createLiveTools(SMALL, {}, async () => shot(12));

        await startLive(toolset);
        await captureLive(toolset, { browserId: 'browser-1' });

        expect(seamRequests).toEqual([]);
        expect(handles).toHaveLength(1);
        expect(handles[0]!.specs).toEqual([{ type: 'png', scale: 'device' }]);
        expect(started()).toBe(1);
    });
});

// ---------------------------------------------------------------------------
// 3. The standalone posture: an id needs a harness that owns instances
// ---------------------------------------------------------------------------

describe('a screenshot tool built without a registry', () => {
    it('refuses browserId and names the door that has instances', async () => {
        // `createBrowserToolset` is not the only door: a host may build `screenshot` on its own
        // (./index.ts:539-546 documents that posture). The registry belongs to a harness because
        // a browser held open across calls needs an owner that can close it, so an id here is a
        // refusal — never a silent fall-through to the one-shot path.
        const seam = { capture: async () => shot(12), requests: [] as ScreenshotCaptureSpec[] };
        const tool = createScreenshotTool({ capture: async (request, spec) => {
            seam.requests.push(spec);

            return shot(12);
        } });

        expect(await messageOf(tool({ browserId: 'browser-1' } as never))).toBe(
            'screenshot "browserId" needs a harness with the `browser` tool configured; pass "url", "html", or "file" to render a page here.'
        );
        // Nothing rendered: the refusal is an argument decision, and the one-shot path was not
        // silently substituted.
        expect(seam.requests).toEqual([]);

        // The three render sources still work standalone — the refusal is about the id, not
        // about the tool being half-built.
        expect(await tool({ html: '<p>x</p>' } as never)).toEqual({
            __toolMedia: [
                {
                    id: 'shot-1',
                    kind: 'image',
                    marker: '[Image 1]',
                    name: 'screenshot.png',
                    mime: 'image/png',
                    size: 12,
                    data: base64(pngBytes(12))
                }
            ],
            content: ''
        });
        expect(seam.requests).toEqual([{ type: 'png', scale: 'device' }]);
    });

    it('checks the id shape first even with no registry, so the remedy is still the right one', async () => {
        const tool = createScreenshotTool({ capture: async () => shot(12) });

        expect(await messageOf(tool({ browserId: 'nope' } as never))).toBe(
            'screenshot "browserId" must be an instance id the browser tool reported, like "browser-1".'
        );
    });
});

// ---------------------------------------------------------------------------
// 4. The media tail: the same ladder, the same attachments (R4's claim)
// ---------------------------------------------------------------------------

describe('the live capture result (R4)', () => {
    it('returns the image and nothing else, in the shape a one-shot capture has', async () => {
        const { toolset, handles } = createLiveTools(SMALL);

        await startLive(toolset);

        // The whole envelope, exact: EMPTY content (no url, no title — the live page's url and
        // title belong to `browser action "list"`), one validated attachment.
        expect(await captureLive(toolset, { browserId: 'browser-1' })).toEqual({
            __toolMedia: [
                {
                    id: 'shot-1',
                    kind: 'image',
                    marker: '[Image 1]',
                    name: 'screenshot.png',
                    mime: 'image/png',
                    size: 12,
                    data: base64(pngBytes(12))
                }
            ],
            content: ''
        });

        // One rung, and the waits the §5 step always runs: the tool fills its own defaults, so
        // the handle is never asked to guess a margin or a ceiling.
        expect(handles[0]!.settles).toEqual([{ delayMs: 300, timeoutMs: 30_000 }]);
        expect(handles[0]!.specs).toEqual([{ type: 'png', scale: 'device' }]);
        expect(handles[0]!.captureOptions).toEqual([{ fullPage: false, timeoutMs: 30_000 }]);
        // A viewport capture IS the viewport, so the document is not measured at all.
        expect(handles[0]!.measureCount()).toBe(0);
    });

    it('applies every knob that survives the pairing rules, and waits only for the capture', async () => {
        const { toolset, handles } = createLiveTools(SMALL);

        await startLive(toolset);

        await captureLive(toolset, { browserId: 'browser-1', fullPage: true, waitForSelector: '#app', delayMs: 0, timeoutMs: 45_000 });

        // ONE wait, and it is the capture's: `browser action "start"` opens a page without a
        // url, so it has nothing to wait for, and a screenshot of a live page does not re-run
        // the load-time defaults (300 ms / 30 s) behind the caller's back. The per-call
        // `delayMs: 0` therefore means 0, not "fall back to the default".
        expect(handles[0]!.settles).toEqual([{ waitForSelector: '#app', delayMs: 0, timeoutMs: 45_000 }]);
        // `fullPage: true` is the one flag that makes the plan ask for the document box.
        expect(handles[0]!.measureCount()).toBe(1);
        // The capture seam of the INSTANCE, once, with the request's own `fullPage` and
        // `timeoutMs` — and no `signal`, because this caller passed none.
        expect(handles[0]!.captureOptions).toEqual([{ fullPage: true, timeoutMs: 45_000 }]);
    });

    it('tiles a page the target cannot fit into two named images, exactly as a one-shot render does', async () => {
        // R4's equality claim, pinned as a comparison rather than as a description: the SAME
        // geometry, the SAME target, through the two postures, and the two envelopes are
        // identical — same tiling, same `shot-N` ids, same `screenshot.png` /
        // `screenshot-2.png` names, same empty content. `src/server/**` therefore needs no new
        // media case for a live capture.
        const page = {
            box: { width: 1_280, height: 720 },
            // Area/400: 2 304 bytes for the whole 1280×720 box (over the 2 000 target) and
            // 1 152 for a 360 px band (under it), so the ladder escalates to exactly 2 bands.
            size: (spec: ScreenshotCaptureSpec) => Math.ceil(((spec.clip?.width ?? 1_280) * (spec.clip?.height ?? 720)) / 400)
        };

        const { toolset, handles } = createLiveTools(page, { maxBytes: 2_000 }, async () => shot(2_000));

        await startLive(toolset);

        const live = await captureLive(toolset, { browserId: 'browser-1', fullPage: true });
        const oneShot = await captureLive(toolset, { html: '<p>same box</p>', fullPage: true });

        expect(live).toEqual(oneShot);
        expect(live).toEqual({
            __toolMedia: [
                {
                    id: 'shot-1',
                    kind: 'image',
                    marker: '[Image 1]',
                    name: 'screenshot.png',
                    mime: 'image/png',
                    size: 1_152,
                    data: base64(pngBytes(1_152))
                },
                {
                    id: 'shot-2',
                    kind: 'image',
                    marker: '[Image 2]',
                    name: 'screenshot-2.png',
                    mime: 'image/png',
                    size: 1_152,
                    data: base64(pngBytes(1_152))
                }
            ],
            content: ''
        });

        // The live page's own rung list: the whole-page sub-ladder, then one PNG rung per band,
        // bands in reading order from y=0 — the identical plan `./screenshot.test.ts` pins for a
        // url or html capture.
        expect(handles[0]!.specs).toEqual([
            ...RUNGS,
            { type: 'png', scale: 'device', clip: { x: 0, y: 0, width: 1_280, height: 360 } },
            { type: 'png', scale: 'device', clip: { x: 0, y: 360, width: 1_280, height: 360 } }
        ]);
    });

    it('honours the §7 target formula: per-call over configuration over the media profile', async () => {
        const page = { box: { width: 1_280, height: 720 }, size: () => 2_304 };

        // A per-call target LOOSER than the configuration's: 3 000 fits the box on rung 1.
        const loose = createLiveTools(page, { maxBytes: 2_000 });

        await startLive(loose.toolset);
        await captureLive(loose.toolset, { browserId: 'browser-1', maxBytes: 3_000 });
        expect(loose.handles[0]!.specs).toEqual([{ type: 'png', scale: 'device' }]);

        // With no per-call figure the configuration target is the target — and it does NOT fit,
        // so the ladder is refused rather than over-fitting the attachment. R6: 2 000 is below
        // the profile, so the sentence names `maxBytes`, not the attachment limit.
        const configured = createLiveTools(page, { maxBytes: 2_000 });

        await startLive(configured.toolset);
        expect(await messageOf(captureLive(configured.toolset, { browserId: 'browser-1' }))).toBe(
            'screenshot could not fit the page under "maxBytes" (2000); raise it or narrow the viewport.'
        );
        expect(configured.handles[0]!.specs).toEqual(RUNGS);

        // A per-call target BELOW the profile is named with its own number too, and it wins
        // over the (absent) configuration target — the same effective-target decision the
        // one-shot path makes in ./screenshot.test.ts.
        const tight = createLiveTools(page, {});

        await startLive(tight.toolset);
        expect(await messageOf(captureLive(tight.toolset, { browserId: 'browser-1', maxBytes: 1_500 }))).toBe(
            'screenshot could not fit the page under "maxBytes" (1500); raise it or narrow the viewport.'
        );

        // An invented target cannot lift the media profile: `clampTarget`'s outer min is what
        // makes a model asking for 500 MiB harmless, and the live path clamps BEFORE the ladder
        // (./index.ts:638-642) for exactly that reason.
        const huge = createLiveTools(page, {});

        await startLive(huge.toolset);
        expect(await captureLive(huge.toolset, { browserId: 'browser-1', maxBytes: 500_000_000 })).toEqual({
            __toolMedia: [
                {
                    id: 'shot-1',
                    kind: 'image',
                    marker: '[Image 1]',
                    name: 'screenshot.png',
                    mime: 'image/png',
                    // 2 304 bytes, i.e. the page as it is: the ceiling is the profile's, and
                    // the profile is not the lever a model may pull.
                    size: 2_304,
                    data: base64(pngBytes(2_304))
                }
            ],
            content: ''
        });
        expect(huge.handles[0]!.specs).toEqual([{ type: 'png', scale: 'device' }]);
        expect(MAX_DOWNLOAD_ATTACHMENT_BYTES).toBe(20 * 1024 * 1024);
    });

    it('refuses a dead id with the registry sentence, and a disposed harness with the refusal', async () => {
        const { toolset } = createLiveTools(SMALL);

        await startLive(toolset);

        // A live id, then `browser action "kill"`, and the camera is told the page is gone in
        // the same words every other door uses.
        await toolset.browser({ action: 'kill', id: 'browser-1' } as never);
        expect(await messageOf(captureLive(toolset, { browserId: 'browser-1' }))).toBe(
            'screenshot needs a live browser instance: "browser-1" is not one, and the browser tool\'s action "list" reports the live ids.'
        );

        // And the toolset's own teardown (the one `harness.dispose()` runs): the instance is
        // closed, the id is gone, and the capture is refused.
        await toolset.dispose();
        expect(await messageOf(captureLive(toolset, { browserId: 'browser-1' }))).toBe(
            'screenshot needs a live browser instance: "browser-1" is not one, and the browser tool\'s action "list" reports the live ids.'
        );
    });
});
