// THE THREE LIVE-INSTANCE TOOLS — `browser`, `userClick`, `userType` — and the toolset that
// wires them to ONE registry (2026-11-29 browser-instance task, R1/R2/R3/R6).
//
// The registry's own decisions (ids, the cap, kill switches, eviction, the §7 ladder) are
// pinned in ./instances.test.ts. What belongs HERE is the tool layer, which is a different
// set of claims:
//
//   - which arguments each action accepts, and the one-sentence refusal for each mistake
//     (the per-action rules a JSON schema cannot express — ./index.ts:1326-1403);
//   - the result shapes the model reads, which are NOT the registry's internal values;
//   - what the tool passes DOWN to the registry, including the defaults it fills in — the
//     handle call log is the evidence that `button: 'left'` is a tool decision and not a
//     browser one;
//   - that all four doors share one id space (R3), because that is the family's only promise.
//
// Everything runs on `createBrowserToolset(configuration, { launch })`: the toolset the
// harness itself builds (../../harness.ts:7269), with the Chromium leg replaced by a fake
// handle. No browser, no network, no DNS — the resolver is injected wherever a row needs one.
//
// The tool is called through its DIRECT door (`toolset.browser(args)`), which hands the
// argument to `execute` untouched (../core/tool.ts:301-302) — the same door a replaced source
// entry uses, and the reason the body repeats every check the schema makes. Section 2 pins
// the OTHER door, `resolveToolParameters`, so the two sets of sentences stay distinguishable.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { BROWSER_ID_PATTERN, BROWSER_METADATA, USER_CLICK_METADATA, USER_TYPE_METADATA, createBrowserToolset } from './index';
// The zero-import static entry: the manifest carries THIS description/schema, so the local
// source/extension claims must be true of both copies.
import { metadata as STATIC_BROWSER_METADATA } from '../runtime/browser.tool';

// The surface-id grammar, asserted as a LITERAL rather than imported: ../surface/router.ts owns
// the exported constant (§6.2), and ./user-alias.test.ts is where the three copies — the router's,
// the configured schema, and the zero-import entries — are pinned together.
const SURFACE_ID_LITERAL = '^(browser|canvas|game)-[0-9]+$';
import { resolveToolParameters } from '../../core';
import type { DnsLookup } from '../webfetch/request';
import type {
    BrowserInstanceHandle,
    BrowserInstanceLaunchOptions,
    BrowserToolConfiguration,
    ScreenshotCaptureSpec,
    ScreenshotCapturedImage,
    ScreenshotLocalSource,
    Tool
} from '../../types';

// ---------------------------------------------------------------------------
// The fake handle
// ---------------------------------------------------------------------------

// Only the verbs the three tools reach, recorded exactly as the tool layer passed them: the
// defaults the tool fills in are part of the contract being pinned.
type RecordedCall =
    | { op: 'navigate'; options: Record<string, unknown> }
    | { op: 'navigateSource'; source: ScreenshotLocalSource; options: Record<string, unknown> }
    | { op: 'click'; options: Record<string, unknown> }
    | { op: 'type'; options: Record<string, unknown> }
    | { op: 'close' };

type FakeHandle = {
    handle: BrowserInstanceHandle;
    calls: RecordedCall[];
    closeCount: () => number;
    setPageUrl: (url: string) => void;
};

const createFakeHandle = (page: { url?: string; title?: string } = {}): FakeHandle => {
    const calls: RecordedCall[] = [];

    let pageUrl = page.url ?? 'about:blank';
    let closed = false;

    const verb = async (op: 'navigate' | 'click' | 'type', options: Record<string, unknown>): Promise<void> => {
        calls.push({ op, options });

        if (closed) throw new Error('Target page, context or browser has been closed');
    };

    const handle: BrowserInstanceHandle = {
        navigate: async (options) => {
            pageUrl = options.url;
            await verb('navigate', options as unknown as Record<string, unknown>);
        },
        // The real capability's shape, always present in THIS fake: the tool-layer pins are
        // about what reaches a launcher that can render local sources. The URL-only refusal
        // lives in ./instances.test.ts, where the missing capability is the subject.
        navigateSource: async (source, options = {}) => {
            calls.push({ op: 'navigateSource', source, options: options as unknown as Record<string, unknown> });

            if (closed) throw new Error('Target page, context or browser has been closed');

            pageUrl = source.mode === 'html' ? 'about:blank' : source.url;
        },
        click: (options) => verb('click', options as unknown as Record<string, unknown>),
        type: (options) => verb('type', options as unknown as Record<string, unknown>),
        settle: async () => undefined,
        measure: async () => ({ width: 1_280, height: 720 }),
        capture: async (spec: ScreenshotCaptureSpec): Promise<ScreenshotCapturedImage> => {
            const data = new Uint8Array(12);

            data.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

            return { data, mime: spec.type === 'png' ? 'image/png' : 'image/jpeg' };
        },
        url: () => pageUrl,
        title: async () => page.title ?? 'a page',
        close: async () => {
            calls.push({ op: 'close' });
            closed = true;
        },
        onDisconnect: () => undefined
    };

    return {
        handle,
        calls,
        closeCount: () => calls.filter((call) => call.op === 'close').length,
        setPageUrl: (url: string) => {
            pageUrl = url;
        }
    };
};

// One toolset, with the pages prepared in order. `configuration.launch` is the documented
// seam (../types/index.ts:4013), so the toolset is built exactly the way a harness builds it.
const createHarnessTools = (
    configuration: BrowserToolConfiguration = {},
    options: { pages?: Array<{ url?: string; title?: string }>; resolver?: () => Promise<DnsLookup | undefined> } = {}
) => {
    const made: FakeHandle[] = [];
    const launches: BrowserInstanceLaunchOptions[] = [];
    let index = 0;

    const toolset = createBrowserToolset(
        { ...configuration, launch: async (input: BrowserInstanceLaunchOptions): Promise<BrowserInstanceHandle> => {
            launches.push(input);

            const page = options.pages?.[made.length] ?? {};
            const fake = createFakeHandle(page);

            made.push(fake);
            index += 1;

            return fake.handle;
        } },
        options.resolver === undefined ? {} : { resolver: options.resolver }
    );

    return { toolset, handles: made, launches, launched: () => index };
};

// Reads the rejection message, so a whole refusal table asserts as ONE exact object.
const messageOf = async (run: Promise<unknown>): Promise<string> =>
    await run.then(
        () => {
            throw new Error('expected the call to fail');
        },
        (error: unknown) => (error as Error).message
    );

// Handlers are attached synchronously for every row, before the first `await`: awaiting the
// rows one by one would leave the later promises unhandled while the first settles.
const messagesFor = async (
    run: (index: number) => Promise<unknown>,
    cases: readonly string[]
): Promise<Record<string, string>> => {
    const settled = cases.map((label, index) => [label, messageOf(run(index))] as const);
    const answers: Record<string, string> = {};

    for (const [label, message] of settled) answers[label] = await message;

    return answers;
};

// The browser tool's direct door, typed loosely on purpose: every row below is an argument
// the SCHEMA would have refused too, and the point is the body's sentence.
const callBrowser = (tool: Tool, parameters: unknown): Promise<unknown> => tool(parameters as never);

afterEach(() => {
    vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// 1. The declared surface (R1, and the cap figure the description quotes)
// ---------------------------------------------------------------------------

describe('the declared surface', () => {
    it('names the three tools and puts them beside `screenshot` under one activation', () => {
        const { toolset } = createHarnessTools();

        expect(BROWSER_METADATA.name).toBe('browser');
        expect(USER_CLICK_METADATA.name).toBe('userClick');
        expect(USER_TYPE_METADATA.name).toBe('userType');
        expect([toolset.browser.name, toolset.userClick.name, toolset.userType.name, toolset.screenshot.name]).toEqual([
            'browser',
            'userClick',
            'userType',
            'screenshot'
        ]);

        // `searchable`, like `screenshot`: all four need a Chromium binary and cost seconds,
        // so they are DISCOVERED through `toolRequest` rather than declared on every request.
        expect([toolset.browser.visibility, toolset.userClick.visibility, toolset.userType.visibility]).toEqual([
            'searchable',
            'searchable',
            'searchable'
        ]);
        // `sync` for all four: the url/title (or the pixels) are the input to the next turn.
        expect([toolset.browser.mode, toolset.userClick.mode, toolset.userType.mode, toolset.screenshot.mode]).toEqual([
            'sync',
            'sync',
            'sync',
            'sync'
        ]);
    });

    it('carries the tag set discovery matches on, so one `browser` query opens the family', () => {
        expect([...BROWSER_METADATA.tags]).toEqual([
            'browser',
            'browse',
            'instance',
            'session',
            'open',
            'window',
            'tabs',
            'click',
            'type',
            'navigate',
            'web',
            'eyes'
        ]);
        expect([...USER_CLICK_METADATA.tags]).toEqual([
            'browser',
            'click',
            'tap',
            'press',
            'select',
            'activate',
            'mouse',
            'interaction',
            'web',
            'eyes'
        ]);
        expect([...USER_TYPE_METADATA.tags]).toEqual([
            'browser',
            'type',
            'input',
            'write',
            'text',
            'fill',
            'keyboard',
            'submit',
            'enter',
            'web',
            'eyes'
        ]);
    });

    it('declares the `browser` schema: eight properties, one required, and the action enum', () => {
        const parameters = BROWSER_METADATA.parameters as Record<string, unknown>;
        const properties = parameters.properties as Record<string, Record<string, unknown>>;

        expect(Object.keys(properties)).toEqual([
            'action',
            'id',
            'url',
            'html',
            'file',
            'baseUrl',
            'viewport',
            'timeoutMs'
        ]);
        expect(parameters.additionalProperties).toBe(false);
        expect(parameters.required).toEqual(['action']);
        // The action vocabulary, in the order the body's sentences quote it.
        expect(properties.action!.enum).toEqual(['start', 'navigate', 'list', 'kill', 'killAll']);
        // The id shape is DECLARED here and ENFORCED in the body: this repo's runtime
        // validator supports no `pattern` (../core/schema-validation.ts:13-15), so the schema
        // string is for the provider and `BROWSER_ID_EXPRESSION` is the door that bites.
        expect(properties.id!.pattern).toBe(BROWSER_ID_PATTERN);
        expect(BROWSER_ID_PATTERN).toBe('^browser-[0-9]+$');
        // R1/R2/R3: the three source arguments exist on the wire, and the file one states the
        // shared extension policy (`.svg` included).
        expect(properties.url!.description).toContain('Http(s) only');
        expect(properties.html!.description).toContain('setContent');
        expect(properties.file!.description).toContain('.html/.htm/.xhtml/.svg');
        expect(properties.baseUrl!.description).toContain('With "html" only');
        expect((properties.viewport as Record<string, unknown>).additionalProperties).toBe(false);

        // The STATIC entry the manifest ships advertises the same arguments and extension
        // policy: a model that reads the catalogue before a harness exists cannot learn a
        // narrower surface than the configured row.
        const staticProperties = (STATIC_BROWSER_METADATA.parameters as { properties: Record<string, Record<string, unknown>> }).properties;

        expect(Object.keys(staticProperties)).toEqual(Object.keys(properties));
        expect(staticProperties.file!.description).toBe(properties.file!.description);
        expect(STATIC_BROWSER_METADATA.description).toContain('.html, .htm, .xhtml, or .svg');
    });

    it('declares the interaction schemas: `selector` required, the two id spellings in a root oneOf', () => {
        const click = USER_CLICK_METADATA.parameters as Record<string, unknown>;
        const type = USER_TYPE_METADATA.parameters as Record<string, unknown>;

        expect(Object.keys(click.properties as Record<string, unknown>)).toEqual(['browserId', 'surfaceId', 'selector', 'button', 'doubleClick', 'timeoutMs']);
        // §5.4: the id requirement is no longer in `required` — it moved into the root `oneOf`, so
        // "exactly one of the two spellings" is a branch rule and `selector` is the only plain
        // requirement. The configured copy and the zero-import entry are the same schema, which
        // ./user-alias.test.ts pins end to end.
        expect(click.required).toEqual(['selector']);
        expect(click.oneOf).toEqual([{ required: ['browserId'] }, { required: ['surfaceId'] }]);
        expect(click.additionalProperties).toBe(false);
        expect((click.properties as Record<string, Record<string, unknown>>).browserId.pattern).toBe(BROWSER_ID_PATTERN);
        // The union pattern is the alias's whole grammar: kind, dash, number, for every kind the
        // `user*` contract knows — including the reserved `game`.
        expect((click.properties as Record<string, Record<string, unknown>>).surfaceId.pattern).toBe(SURFACE_ID_LITERAL);
        expect((type.properties as Record<string, Record<string, unknown>>).surfaceId.pattern).toBe(SURFACE_ID_LITERAL);
        expect((click.properties as Record<string, Record<string, unknown>>).button).toEqual({
            type: 'string',
            enum: ['left', 'right', 'middle']
        });

        expect(Object.keys(type.properties as Record<string, unknown>)).toEqual([
            'browserId',
            'surfaceId',
            'selector',
            'text',
            'pressEnter',
            'timeoutMs'
        ]);
        expect(type.required).toEqual(['selector']);
        expect(type.oneOf).toEqual([{ required: ['browserId'] }, { required: ['surfaceId'] }]);
        // `text` has no `minLength`: an empty string is legal and means "focus the field".
        expect((type.properties as Record<string, Record<string, unknown>>).text.maxLength).toBe(4_096);
        expect(Object.keys((type.properties as Record<string, Record<string, unknown>>).text)).toEqual(['type', 'maxLength', 'description']);
        expect((type.properties as Record<string, Record<string, unknown>>).text.description).toContain('An empty string is allowed');
    });

    it('quotes the cap this harness really configured, in the `browser` description', () => {
        const POSTURE =
            'Only public pages are opened: loopback and private address forms are refused for the page AND for every subresource it loads, and a public name whose address is private is refused too whenever names can be resolved here.';

        // The description is the discovery surface, so a model reading a harness configured
        // for one instance must not plan around four.
        expect(createBrowserToolset({ maxInstances: 2 }, {}).browser.description).toContain(
            'This harness keeps at most 2 live instances at a time; action "kill" or action "killAll" frees a slot. An instance is never closed for being idle, and it is closed when the harness shuts down.'
        );
        expect(BROWSER_METADATA.description).toContain(
            'This harness keeps at most 4 live instances at a time; action "kill" or action "killAll" frees a slot.'
        );
        expect(BROWSER_METADATA.description).toContain(POSTURE);
        // The three escape-hatch wordings, mirroring `screenshot`'s.
        expect(createBrowserToolset({ allowedHosts: ['127.0.0.1'] }, {}).browser.description).toContain(
            'This harness opens these hosts even when they are private: 127.0.0.1.'
        );
        expect(createBrowserToolset({ allowPrivateHosts: true }, {}).browser.description).toContain(
            'This harness allows private and loopback addresses.'
        );
        // A nonsense cap is clamped in the description too, exactly as the registry clamps it:
        // the words and the behaviour cannot disagree about what `0` means.
        expect(createBrowserToolset({ maxInstances: 0 }, {}).browser.description).toContain('at most 1 live instances');
    });

    it('points at the sibling tools that own the pixels and the page', () => {
        // A model that does not know `screenshot browserId` exists asks for an image twice;
        // a model that does not know `userClick` exists tries to click with `fetch`.
        const description = BROWSER_METADATA.description;

        expect(description).toContain('With an id in hand, `userClick` and `userType` drive the page and `screenshot` captures it with `browserId`.');
        expect(description).toContain('For the TEXT of a page use `fetch`; a live instance is for what only a real browser can do');
        expect(USER_CLICK_METADATA.description).toContain('capture the page with `screenshot` and a `browserId` first');
        expect(USER_TYPE_METADATA.description).toContain('`text` arrives as real keystrokes');
    });
});

// ---------------------------------------------------------------------------
// 2. The schema door (what the harness validates before `execute`)
// ---------------------------------------------------------------------------

describe('the schema door', () => {
    const schema = BROWSER_METADATA.parameters as Record<string, unknown>;

    it('refuses a missing action, an unknown action, and an invented argument, each with its own message', () => {
        // These are the VALIDATOR's sentences, not the body's (section 3): the validator knows
        // which property broke, the body knows which argument to drop.
        expect(() => resolveToolParameters(schema, {}, 'model')).toThrow('$.action is required.');
        expect(() => resolveToolParameters(schema, { action: 'browse' }, 'model')).toThrow(
            '$.action must be one of: "start", "navigate", "list", "kill", "killAll".'
        );
        expect(() => resolveToolParameters(schema, { action: 'start', maxBytes: 1 }, 'model')).toThrow(
            '$ must not include the additional property "maxBytes".'
        );
    });

    it('passes every legal action shape through untouched, and lets a malformed id reach the body', () => {
        const navigate = { action: 'navigate', id: 'browser-2', url: 'https://example.com/x', timeoutMs: 5_000 };

        expect(resolveToolParameters(schema, navigate, 'model')).toEqual(navigate);
        expect(resolveToolParameters(schema, { action: 'list' }, 'model')).toEqual({ action: 'list' });

        // R1/R2: the new source arguments are schema-legal on both source-bearing actions.
        const html = { action: 'start', html: '<p>hi</p>', baseUrl: 'https://cdn.example/' };

        expect(resolveToolParameters(schema, html, 'model')).toEqual(html);
        expect(resolveToolParameters(schema, { action: 'navigate', id: 'browser-1', file: 'docs/report.svg' }, 'model')).toEqual({
            action: 'navigate',
            id: 'browser-1',
            file: 'docs/report.svg'
        });

        // `pattern` is documentation for this validator, so the id shape is the BODY's job —
        // pinned as a refusal in section 3. The schema still declares it, which is what tells
        // a provider-side validator to refuse it.
        expect(resolveToolParameters(schema, { action: 'kill', id: 'not-an-id' }, 'model')).toEqual({
            action: 'kill',
            id: 'not-an-id'
        });
    });

    it('refuses an interaction call with no id through the oneOf, and one with no selector through `required`', () => {
        // §5.4: with the id requirement moved into the root `oneOf`, "no id at all" is a branch
        // failure (matched 0) rather than a `$.browserId is required.` — a DIFFERENT sentence from
        // the body's, which is the point of keeping the two tables apart (section 3).
        expect(() => resolveToolParameters(USER_CLICK_METADATA.parameters as Record<string, unknown>, { selector: '#go' }, 'model')).toThrow(
            '$ must match exactly one of the allowed shapes (matched 0).'
        );
        expect(() => resolveToolParameters(USER_TYPE_METADATA.parameters as Record<string, unknown>, { browserId: 'browser-1' }, 'model')).toThrow(
            '$.selector is required.'
        );
        // Both spellings match two branches, which is the ambiguous case the schema refuses before
        // the body's own sentence ever runs.
        expect(() =>
            resolveToolParameters(USER_CLICK_METADATA.parameters as Record<string, unknown>, { browserId: 'browser-1', surfaceId: 'browser-1', selector: '#go' }, 'model')
        ).toThrow('$ must match exactly one of the allowed shapes (matched 2).');
    });

    it('accepts either id spelling, and keeps `pattern` documentation for the validator', () => {
        // `surfaceId` naming a browser instance is a legal model call, not a fallback: the schema
        // passes it and the body resolves it (./user-alias.test.ts section 2).
        const viaAlias = { surfaceId: 'browser-1', selector: '#go' };

        expect(resolveToolParameters(USER_CLICK_METADATA.parameters as Record<string, unknown>, viaAlias, 'model')).toEqual(viaAlias);
        expect(
            resolveToolParameters(USER_TYPE_METADATA.parameters as Record<string, unknown>, { surfaceId: 'canvas-1', selector: '#q', text: 'hi' }, 'model')
        ).toEqual({ surfaceId: 'canvas-1', selector: '#q', text: 'hi' });

        // `pattern` is documentation for THIS validator (../core/schema-validation.ts:13-15), so a
        // malformed id reaches the body, whose sentence is pinned in ./user-alias.test.ts.
        expect(
            resolveToolParameters(USER_CLICK_METADATA.parameters as Record<string, unknown>, { surfaceId: 'page-1', selector: '#go' }, 'model')
        ).toEqual({ surfaceId: 'page-1', selector: '#go' });
    });
});

// ---------------------------------------------------------------------------
// 3. The per-action argument rules (R1) — refused, never ignored
// ---------------------------------------------------------------------------

describe('the per-action argument rules', () => {
    it('refuses every argument the action does not own, one exact sentence each', async () => {
        const { toolset } = createHarnessTools({}, { pages: [{ url: 'about:blank', title: 'Home' }] });
        const browser = toolset.browser;

        await callBrowser(browser, { action: 'start' });

        // Each sentence names the action AND the argument, and says which action does own it:
        // an argument that had no effect is a model believing something happened.
        const cases = [
            ['unknown action', { action: 'browse' }],
            ['start with an id', { action: 'start', id: 'browser-1' }],
            ['start with maxBytes', { action: 'start', maxBytes: 1_000 }],
            ['start with an empty url', { action: 'start', url: '   ' }],
            ['start with two sources', { action: 'start', url: 'https://example.com/x', html: '<p/>' }],
            ['start with html and file', { action: 'start', html: '<p/>', file: 'a.html' }],
            ['start with url and file', { action: 'start', url: 'https://example.com/x', file: 'a.svg' }],
            ['start with three sources', { action: 'start', url: 'https://example.com/x', html: '<p/>', file: 'a.svg' }],
            ['start with baseUrl but no html', { action: 'start', baseUrl: 'https://cdn.example/' }],
            ['start with baseUrl and url', { action: 'start', url: 'https://example.com/x', baseUrl: 'https://cdn.example/' }],
            ['start with empty html', { action: 'start', html: '' }],
            ['start with bad baseUrl', { action: 'start', html: '<p/>', baseUrl: 'not-a-url' }],
            ['start with baseUrl credentials', { action: 'start', html: '<p/>', baseUrl: 'https://user:pw@cdn.example/' }],
            ['start with an empty file', { action: 'start', file: '' }],
            ['start with a non-document file', { action: 'start', file: 'notes.txt' }],
            ['start with an image file', { action: 'start', file: 'photo.png' }],
            ['start with a compressed svg', { action: 'start', file: 'drawing.svgz' }],
            ['start with a file NUL', { action: 'start', file: 'a\u0000.svg' }],
            ['start with a bad viewport', { action: 'start', viewport: { width: 319 } }],
            ['start with a bad dpr', { action: 'start', viewport: { deviceScaleFactor: 4 } }],
            ['start with a bad timeout', { action: 'start', timeoutMs: 999 }],
            ['navigate without an id', { action: 'navigate', url: 'https://example.com/x' }],
            ['navigate with a malformed id', { action: 'navigate', id: 'instance-1', url: 'https://example.com/x' }],
            ['navigate without a source', { action: 'navigate', id: 'browser-1' }],
            ['navigate with two sources', { action: 'navigate', id: 'browser-1', url: 'https://example.com/x', html: '<p/>' }],
            ['navigate with url and file', { action: 'navigate', id: 'browser-1', url: 'https://example.com/x', file: 'a.svg' }],
            ['navigate with three sources', { action: 'navigate', id: 'browser-1', url: 'https://example.com/x', html: '<p/>', file: 'a.svg' }],
            ['navigate with html and file', { action: 'navigate', id: 'browser-1', html: '<p/>', file: 'a.svg' }],
            ['navigate with a viewport', { action: 'navigate', id: 'browser-1', url: 'https://example.com/x', viewport: { width: 800 } }],
            ['navigate with baseUrl but no html', { action: 'navigate', id: 'browser-1', url: 'https://example.com/x', baseUrl: 'https://cdn.example/' }],
            ['navigate with empty html', { action: 'navigate', id: 'browser-1', html: '' }],
            ['list with an id', { action: 'list', id: 'browser-1' }],
            ['list with a url', { action: 'list', url: 'https://example.com/x' }],
            ['list with html', { action: 'list', html: '<p/>' }],
            ['list with a file', { action: 'list', file: 'a.svg' }],
            ['list with baseUrl', { action: 'list', baseUrl: 'https://cdn.example/' }],
            ['list with a viewport', { action: 'list', viewport: { width: 800 } }],
            ['kill without an id', { action: 'kill' }],
            ['kill with a url', { action: 'kill', id: 'browser-1', url: 'https://example.com/x' }],
            ['kill with html', { action: 'kill', id: 'browser-1', html: '<p/>' }],
            ['kill with a file', { action: 'kill', id: 'browser-1', file: 'a.svg' }],
            ['kill with baseUrl', { action: 'kill', id: 'browser-1', baseUrl: 'https://cdn.example/' }],
            ['killAll with an id', { action: 'killAll', id: 'browser-1' }],
            ['killAll with a url', { action: 'killAll', url: 'https://example.com/x' }],
            ['killAll with html', { action: 'killAll', html: '<p/>' }],
            ['killAll with a file', { action: 'killAll', file: 'a.svg' }],
            ['killAll with baseUrl', { action: 'killAll', baseUrl: 'https://cdn.example/' }],
            ['list with a bad timeout', { action: 'list', timeoutMs: 120_001 }]
        ] as const;

        expect(await messagesFor((index) => callBrowser(browser, cases[index]![1]), cases.map(([label]) => label))).toEqual({
            'unknown action': 'browser "action" must be one of: start, navigate, list, kill, killAll.',
            'start with an id': 'browser action "start" issues its own id; "id" names an instance to "navigate", "kill", `userClick`, or `userType`.',
            'start with maxBytes': 'browser "maxBytes" belongs to `screenshot`; an action "start" returns an id, not an image.',
            'start with an empty url': 'browser "url" must be a non-empty http(s) URL.',
            'start with two sources':
                'browser action "start" accepts only one page source: pass at most one of "url", "html", or "file".',
            'start with html and file':
                'browser action "start" accepts only one page source: pass at most one of "url", "html", or "file".',
            'start with url and file':
                'browser action "start" accepts only one page source: pass at most one of "url", "html", or "file".',
            'start with three sources':
                'browser action "start" accepts only one page source: pass at most one of "url", "html", or "file".',
            'start with baseUrl but no html': 'browser "baseUrl" is only accepted with "html"; a url or file is already its own base.',
            'start with baseUrl and url': 'browser "baseUrl" is only accepted with "html"; a url or file is already its own base.',
            'start with empty html': 'browser "html" must be a non-empty HTML string.',
            'start with bad baseUrl': 'browser "baseUrl" must be an absolute http(s) URL without credentials.',
            'start with baseUrl credentials': 'browser "baseUrl" must be an absolute http(s) URL without credentials.',
            'start with an empty file': 'browser "file" must be a path to a local .html, .htm, .xhtml, or .svg file.',
            'start with a non-document file': 'browser "file" must end in .html, .htm, .xhtml, or .svg.',
            'start with an image file': 'browser "file" must end in .html, .htm, .xhtml, or .svg.',
            'start with a compressed svg': 'browser "file" must end in .html, .htm, .xhtml, or .svg.',
            'start with a file NUL': 'browser "file" must not contain a NUL character.',
            'start with a bad viewport': 'browser "viewport.width" must be between 320 and 4096; received 319.',
            'start with a bad dpr': 'browser "viewport.deviceScaleFactor" must be between 1 and 3; received 4.',
            'start with a bad timeout': 'browser "timeoutMs" must be between 1000 and 120000; received 999.',
            'navigate without an id': 'browser "id" needs an instance id like "browser-1"; the browser tool\'s action "list" reports the live ids.',
            'navigate with a malformed id':
                'browser "id" must be an instance id this harness issued, like "browser-1"; the browser tool\'s action "list" reports the live ids.',
            'navigate without a source': 'browser action "navigate" needs exactly one page source: pass one of "url", "html", or "file".',
            'navigate with two sources':
                'browser action "navigate" accepts only one page source: pass one of "url", "html", or "file".',
            'navigate with url and file':
                'browser action "navigate" accepts only one page source: pass one of "url", "html", or "file".',
            'navigate with three sources':
                'browser action "navigate" accepts only one page source: pass one of "url", "html", or "file".',
            'navigate with html and file':
                'browser action "navigate" accepts only one page source: pass one of "url", "html", or "file".',
            'navigate with a viewport':
                'browser "viewport" belongs to action "start"; action "navigate" keeps the viewport the instance opened with.',
            'navigate with baseUrl but no html':
                'browser "baseUrl" is only accepted with "html"; a url or file is already its own base.',
            'navigate with empty html': 'browser "html" must be a non-empty HTML string.',
            'list with an id': 'browser action "list" reports every live instance and takes no other argument.',
            'list with a url': 'browser action "list" reports every live instance and takes no other argument.',
            'list with html': 'browser action "list" reports every live instance and takes no other argument.',
            'list with a file': 'browser action "list" reports every live instance and takes no other argument.',
            'list with baseUrl': 'browser action "list" reports every live instance and takes no other argument.',
            'list with a viewport': 'browser action "list" reports every live instance and takes no other argument.',
            'kill without an id': 'browser "id" needs an instance id like "browser-1"; the browser tool\'s action "list" reports the live ids.',
            'kill with a url': 'browser action "kill" closes one instance by "id" and takes no other argument.',
            'kill with html': 'browser action "kill" closes one instance by "id" and takes no other argument.',
            'kill with a file': 'browser action "kill" closes one instance by "id" and takes no other argument.',
            'kill with baseUrl': 'browser action "kill" closes one instance by "id" and takes no other argument.',
            'killAll with an id': 'browser action "killAll" closes every live instance and takes no other argument.',
            'killAll with a url': 'browser action "killAll" closes every live instance and takes no other argument.',
            'killAll with html': 'browser action "killAll" closes every live instance and takes no other argument.',
            'killAll with a file': 'browser action "killAll" closes every live instance and takes no other argument.',
            'killAll with baseUrl': 'browser action "killAll" closes every live instance and takes no other argument.',
            // `timeoutMs` is read BEFORE the action dispatches (./index.ts:1314), so a bad
            // figure is refused for `list` too — an unused argument is still a wrong argument.
            'list with a bad timeout': 'browser "timeoutMs" must be between 1000 and 120000; received 120001.'
        });

        // None of the refusals touched the browser: every one is an argument decision made
        // before the registry is asked.
        expect(toolset.instances.size()).toBe(1);
    });

    it('starts when the action is simply omitted, the same default the schema describes', async () => {
        const { toolset } = createHarnessTools({}, { pages: [{ url: 'about:blank', title: 'blank' }] });

        expect(await callBrowser(toolset.browser, {})).toEqual({ id: 'browser-1', url: 'about:blank', title: 'blank' });
    });
});

// ---------------------------------------------------------------------------
// 4. The results (R1/R3) — one shape per action
// ---------------------------------------------------------------------------

describe('the `browser` results', () => {
    it('start returns the id with the url and title of the page it opened', async () => {
        const { toolset, launches } = createHarnessTools({}, { pages: [{ url: 'https://example.com/report', title: 'Report' }] });

        expect(await callBrowser(toolset.browser, { action: 'start', url: 'https://example.com/report', viewport: { width: 800, height: 600 } })).toEqual({
            id: 'browser-1',
            url: 'https://example.com/report',
            title: 'Report'
        });
        // The url reached the launch leg in its GATED, normalised form — the tool never
        // re-implements the posture, it hands the string to `gatePageUrl` (./index.ts:1341-1348).
        expect(launches[0]!.url).toBe('https://example.com/report');
        expect(launches[0]!.viewport).toEqual({ width: 800, height: 600 });
        // The tool always fills `timeoutMs`, so the launch leg never has to guess a default.
        expect(launches[0]!.timeoutMs).toBe(30_000);
    });

    it('navigate moves the named instance and reports where it landed', async () => {
        const { toolset, handles } = createHarnessTools({}, { pages: [{ url: 'https://example.com/a', title: 'A' }] });

        await callBrowser(toolset.browser, { action: 'start', url: 'https://example.com/a' });

        handles[0]!.setPageUrl('https://example.com/b');

        expect(await callBrowser(toolset.browser, { action: 'navigate', id: 'browser-1', url: 'https://example.com/b', timeoutMs: 60_000 })).toEqual({
            id: 'browser-1',
            url: 'https://example.com/b',
            title: 'A'
        });
        expect(handles[0]!.calls).toEqual([{ op: 'navigate', options: { url: 'https://example.com/b', timeoutMs: 60_000 } }]);
    });

    it('starts an injected HTML source from a blank launch, with the base and no leak of a url', async () => {
        const { toolset, handles, launches } = createHarnessTools();

        expect(
            await callBrowser(toolset.browser, {
                action: 'start',
                html: '<p>injected</p>',
                baseUrl: 'HTTPS://CDN.Example/base/',
                viewport: { width: 800, height: 600 },
                timeoutMs: 45_000
            })
        ).toEqual({ id: 'browser-1', url: 'about:blank', title: 'a page' });

        // The launch options keep their URL-only shape: a local source is NOT smuggled through
        // `url`, so an existing custom launcher cannot silently ignore it.
        expect(launches).toEqual([{ viewport: { width: 800, height: 600 }, timeoutMs: 45_000 }]);
        expect(Object.keys(launches[0]!)).toEqual(['viewport', 'timeoutMs']);
        // The source reaches the capability with the baseUrl NORMALISED by `fetchableUrl`.
        expect(handles[0]!.calls).toEqual([
            {
                op: 'navigateSource',
                source: { mode: 'html', html: '<p>injected</p>', baseUrl: 'https://cdn.example/base/' },
                options: { timeoutMs: 45_000 }
            }
        ]);
    });

    it('starts and navigates a FILE source, and accepts .svg case-insensitively', async () => {
        const { toolset, handles, launches } = createHarnessTools();

        expect(await callBrowser(toolset.browser, { action: 'start', file: 'docs/Figure.SVG' })).toEqual({
            id: 'browser-1',
            url: `file://${process.cwd()}/docs/Figure.SVG`,
            title: 'a page'
        });
        // The `file` argument is resolved ONCE (page + url + directory), and the launch stays
        // blank: the source capability owns the navigation.
        expect(launches[0]!.url).toBeUndefined();
        expect(handles[0]!.calls[0]).toEqual({
            op: 'navigateSource',
            source: {
                mode: 'file',
                path: `${process.cwd()}/docs/Figure.SVG`,
                url: `file://${process.cwd()}/docs/Figure.SVG`,
                directory: `${process.cwd()}/docs`
            },
            options: { timeoutMs: 30_000 }
        });

        expect(await callBrowser(toolset.browser, { action: 'navigate', id: 'browser-1', html: '<p>next</p>', baseUrl: 'https://cdn.example/' })).toEqual({
            id: 'browser-1',
            url: 'about:blank',
            title: 'a page'
        });
        expect(handles[0]!.calls[1]).toEqual({
            op: 'navigateSource',
            source: { mode: 'html', html: '<p>next</p>', baseUrl: 'https://cdn.example/' },
            options: { timeoutMs: 30_000 }
        });
        expect(handles[0]!.closeCount()).toBe(0);
    });

    it('list reports the live ids with their url, title and start time, in start order', async () => {
        const startedAt = Date.UTC(2026, 10, 29, 12, 0, 0);

        vi.useFakeTimers();
        vi.setSystemTime(new Date(startedAt));

        const { toolset } = createHarnessTools(
            {},
            {
                pages: [
                    { url: 'https://example.com/one', title: 'One' },
                    { url: 'https://example.com/two', title: 'Two' }
                ]
            }
        );

        await callBrowser(toolset.browser, { action: 'start', url: 'https://example.com/one' });
        await callBrowser(toolset.browser, { action: 'start', url: 'https://example.com/two' });

        expect(await callBrowser(toolset.browser, { action: 'list' })).toEqual({
            instances: [
                { id: 'browser-1', url: 'https://example.com/one', title: 'One', startedAt },
                { id: 'browser-2', url: 'https://example.com/two', title: 'Two', startedAt }
            ]
        });

        // Nothing live is an empty list rather than a refusal, and `killAll` then reports the
        // ids it closed.
        expect(await callBrowser(toolset.browser, { action: 'killAll' })).toEqual({ killed: ['browser-1', 'browser-2'] });
        expect(await callBrowser(toolset.browser, { action: 'list' })).toEqual({ instances: [] });
    });

    it('kill reports the id it closed, and killAll reports the ids it closed', async () => {
        const { toolset, handles } = createHarnessTools();

        await callBrowser(toolset.browser, { action: 'start' });
        await callBrowser(toolset.browser, { action: 'start' });

        expect(await callBrowser(toolset.browser, { action: 'kill', id: 'browser-1' })).toEqual({ id: 'browser-1', killed: true });
        expect(handles.map((fake) => fake.closeCount())).toEqual([1, 0]);

        expect(await callBrowser(toolset.browser, { action: 'killAll' })).toEqual({ killed: ['browser-2'] });
        expect(handles.map((fake) => fake.closeCount())).toEqual([1, 1]);

        // A second `kill` of the same id is the registry's unknown-id sentence: the tool adds
        // no sentence of its own, so the model hears one story about the id.
        expect(await messageOf(callBrowser(toolset.browser, { action: 'kill', id: 'browser-1' }))).toBe(
            'browser has no live instance "browser-1"; action "start" opens one, action "list" reports the live ids.'
        );
    });

    it('refuses the fifth instance with the cap this harness configured', async () => {
        const { toolset } = createHarnessTools({ maxInstances: 2 });

        await callBrowser(toolset.browser, { action: 'start' });
        await callBrowser(toolset.browser, { action: 'start' });

        expect(await messageOf(callBrowser(toolset.browser, { action: 'start' }))).toBe(
            'browser keeps at most 2 live instances; kill one with action "kill" or action "killAll" before starting another.'
        );

        // The override is honoured end to end: 2 configured means 2 live, and the model's own
        // `killAll` frees both slots.
        await callBrowser(toolset.browser, { action: 'killAll' });
        expect(await callBrowser(toolset.browser, { action: 'start' })).toEqual({ id: 'browser-3', url: 'about:blank', title: 'a page' });
    });

    it('refuses a start whose url the §6 posture refuses, naming the browser door rather than screenshot', async () => {
        const lookup = async (): Promise<string[]> => ['10.0.0.5'];
        const { toolset, launches } = createHarnessTools({}, { resolver: async () => lookup });

        const messages = await messagesFor(
            (index) =>
                callBrowser(toolset.browser, [
                    { action: 'start', url: 'http://127.0.0.1:8765/x' },
                    { action: 'start', url: 'https://metadata.example/latest' },
                    { action: 'start', url: 'ftp://example.com/x' }
                ][index]),
            ['loopback', 'resolves private', 'not http']
        );

        expect(messages).toEqual({
            loopback: 'browser refuses a private or loopback URL; allow the host with the harness `browser.allowedHosts` option.',
            'resolves private': 'browser refuses a URL whose address resolves to a private network; allow the host with the harness `browser.allowedHosts` option.',
            'not http': 'browser "url" must be an absolute http(s) URL without credentials.'
        });
        // The refusal happened before any launch, so no Chromium was paid for a dead url.
        expect(launches).toEqual([]);
    });
});

// ---------------------------------------------------------------------------
// 5. `userClick` and `userType` (R3)
// ---------------------------------------------------------------------------

describe('userClick and userType', () => {
    it('return the post-op facts, and the defaults they filled in reach the handle', async () => {
        const { toolset, handles } = createHarnessTools({}, { pages: [{ url: 'https://example.com/form', title: 'Form' }] });

        await callBrowser(toolset.browser, { action: 'start', url: 'https://example.com/form' });

        expect(await toolset.userClick({ browserId: 'browser-1', selector: '#go' })).toEqual({
            browserId: 'browser-1',
            clicked: true,
            url: 'https://example.com/form',
            title: 'Form'
        });
        expect(await toolset.userType({ browserId: 'browser-1', selector: '#field', text: 'hello' })).toEqual({
            browserId: 'browser-1',
            typed: true,
            url: 'https://example.com/form',
            title: 'Form'
        });

        // The handle receives the RESOLVED options: `button: 'left'`, `doubleClick: false` and
        // `timeoutMs: 30_000` are the tool's defaults (§3), and a real launcher reads them
        // rather than inventing its own.
        expect(handles[0]!.calls).toEqual([
            { op: 'click', options: { selector: '#go', button: 'left', doubleClick: false, timeoutMs: 30_000 } },
            { op: 'type', options: { selector: '#field', text: 'hello', pressEnter: false, timeoutMs: 30_000 } }
        ]);
    });

    it('passes every mouse and keyboard option through, and reports a page that moved', async () => {
        const { toolset, handles } = createHarnessTools({}, { pages: [{ url: 'https://example.com/list', title: 'List' }] });

        await callBrowser(toolset.browser, { action: 'start', url: 'https://example.com/list' });

        const click = toolset.userClick({ browserId: 'browser-1', selector: 'a.row', button: 'middle', doubleClick: true, timeoutMs: 45_000 });

        handles[0]!.setPageUrl('https://example.com/detail');

        expect(await click).toEqual({ browserId: 'browser-1', clicked: true, url: 'https://example.com/detail', title: 'List' });

        expect(await toolset.userType({ browserId: 'browser-1', selector: '#q', text: '', pressEnter: true, timeoutMs: 1_000 })).toEqual({
            browserId: 'browser-1',
            typed: true,
            url: 'https://example.com/detail',
            title: 'List'
        });

        expect(handles[0]!.calls).toEqual([
            { op: 'click', options: { selector: 'a.row', button: 'middle', doubleClick: true, timeoutMs: 45_000 } },
            // An empty `text` is legal and means "focus the field" — the schema has no
            // `minLength` for exactly that reason, and the tool sends the empty string.
            { op: 'type', options: { selector: '#q', text: '', pressEnter: true, timeoutMs: 1_000 } }
        ]);
    });

    it('accepts the timeout bounds themselves, 1000 and 120000, and forwards them (R7)', async () => {
        // The per-call `timeoutMs` was already configurable and R7 does not change it. The two
        // ENDPOINTS of the documented range are the interesting values: 999/120001 are refused
        // above, and these must reach the handle as given.
        const { toolset, handles } = createHarnessTools({}, { pages: [{ url: 'https://example.com/form', title: 'Form' }] });

        await callBrowser(toolset.browser, { action: 'start', url: 'https://example.com/form' });
        await toolset.userClick({ browserId: 'browser-1', selector: '#go', timeoutMs: 1_000 });
        await toolset.userType({ browserId: 'browser-1', selector: '#q', text: 'x', timeoutMs: 120_000 });

        expect(handles[0]!.calls).toEqual([
            { op: 'click', options: { selector: '#go', button: 'left', doubleClick: false, timeoutMs: 1_000 } },
            { op: 'type', options: { selector: '#q', text: 'x', pressEnter: false, timeoutMs: 120_000 } }
        ]);
    });

    it('refuses every argument mistake with the tool name in the sentence', async () => {
        const { toolset, handles } = createHarnessTools({}, { pages: [{ url: 'https://example.com/form', title: 'Form' }] });

        await callBrowser(toolset.browser, { action: 'start', url: 'https://example.com/form' });

        const clickRows = [
            ['no browserId', { selector: '#go' }],
            ['malformed browserId', { browserId: 'browser', selector: '#go' }],
            ['dead browserId', { browserId: 'browser-9', selector: '#go' }],
            ['no selector', { browserId: 'browser-1' }],
            ['blank selector', { browserId: 'browser-1', selector: '   ' }],
            ['long selector', { browserId: 'browser-1', selector: `#${'x'.repeat(512)}` }],
            ['unknown button', { browserId: 'browser-1', selector: '#go', button: 'centre' }],
            ['button not a string', { browserId: 'browser-1', selector: '#go', button: 2 }],
            ['doubleClick not a boolean', { browserId: 'browser-1', selector: '#go', doubleClick: 'yes' }],
            ['timeout low', { browserId: 'browser-1', selector: '#go', timeoutMs: 999 }],
            ['timeout high', { browserId: 'browser-1', selector: '#go', timeoutMs: 120_001 }]
        ] as const;

        expect(await messagesFor((index) => toolset.userClick(clickRows[index]![1] as never), clickRows.map(([label]) => label))).toEqual({
            'no browserId': 'userClick "browserId" needs an instance id like "browser-1"; the browser tool\'s action "list" reports the live ids.',
            'malformed browserId':
                'userClick "browserId" must be an instance id this harness issued, like "browser-1"; the browser tool\'s action "list" reports the live ids.',
            'dead browserId':
                'userClick needs a live browser instance: "browser-9" is not one, and the browser tool\'s action "list" reports the live ids.',
            'no selector': 'userClick "selector" must be a non-empty CSS selector.',
            'blank selector': 'userClick "selector" must be a non-empty CSS selector.',
            'long selector': 'userClick "selector" must be at most 512 characters.',
            'unknown button': 'userClick "button" must be one of: left, right, middle.',
            'button not a string': 'userClick "button" must be one of: left, right, middle.',
            'doubleClick not a boolean': 'userClick "doubleClick" must be true or false.',
            'timeout low': 'userClick "timeoutMs" must be between 1000 and 120000; received 999.',
            'timeout high': 'userClick "timeoutMs" must be between 1000 and 120000; received 120001.'
        });

        const typeRows = [
            ['no browserId', { selector: '#q', text: 'x' }],
            ['text not a string', { browserId: 'browser-1', selector: '#q', text: 42 }],
            ['text too long', { browserId: 'browser-1', selector: '#q', text: 'x'.repeat(4_097) }],
            ['pressEnter not a boolean', { browserId: 'browser-1', selector: '#q', text: 'x', pressEnter: 1 }],
            ['bad selector', { browserId: 'browser-1', selector: '', text: 'x' }],
            ['timeout high', { browserId: 'browser-1', selector: '#q', text: 'x', timeoutMs: 120_001 }]
        ] as const;

        expect(await messagesFor((index) => toolset.userType(typeRows[index]![1] as never), typeRows.map(([label]) => label))).toEqual({
            'no browserId': 'userType "browserId" needs an instance id like "browser-1"; the browser tool\'s action "list" reports the live ids.',
            'text not a string': 'userType "text" must be a string.',
            // 4 096 characters is a whole document pasted into a field; the transcript is the
            // thing being protected, not the page.
            'text too long': 'userType "text" must be at most 4096 characters.',
            'pressEnter not a boolean': 'userType "pressEnter" must be true or false.',
            'bad selector': 'userType "selector" must be a non-empty CSS selector.',
            'timeout high': 'userType "timeoutMs" must be between 1000 and 120000; received 120001.'
        });

        // None of the refusals reached the handle: an argument decision is made before the
        // registry is asked, so a bad call never costs a navigation.
        expect(handles[0]!.calls).toEqual([]);
    });

    it('tells an argument mistake from a dead instance, so the remedy differs', async () => {
        const { toolset } = createHarnessTools();

        // An id that was never issued in this harness is an IDENTITY problem: the sentence is
        // about the shape, not about a page that might exist somewhere.
        expect(await messageOf(toolset.userType({ browserId: 'browser-99', selector: '#q', text: 'x' }))).toBe(
            'userType needs a live browser instance: "browser-99" is not one, and the browser tool\'s action "list" reports the live ids.'
        );
        // A malformed id never had a chance to be one of this harness's ids at all.
        expect(await messageOf(toolset.userClick({ browserId: 'page-1', selector: '#q' }))).toBe(
            'userClick "browserId" must be an instance id this harness issued, like "browser-1"; the browser tool\'s action "list" reports the live ids.'
        );
    });
});

// ---------------------------------------------------------------------------
// 6. One registry, four doors (R3) and one teardown (R5)
// ---------------------------------------------------------------------------

describe('the shared registry', () => {
    it('hands every door the same id space, so an id one tool reports is an id the others act on', async () => {
        const startedAt = Date.UTC(2026, 10, 29, 12, 0, 0);

        vi.useFakeTimers();
        vi.setSystemTime(new Date(startedAt));

        const { toolset, handles, launches } = createHarnessTools({}, { pages: [{ url: 'https://example.com/app', title: 'App' }] });

        const started = (await callBrowser(toolset.browser, { action: 'start', url: 'https://example.com/app' })) as { id: string };

        expect(started.id).toBe('browser-1');

        // The SAME handle answers all three verbs — which is what "it keeps its cookies, its
        // scroll position, its logged-in state" means in code.
        await toolset.userType({ browserId: 'browser-1', selector: '#q', text: 'search', pressEnter: true });
        await toolset.userClick({ browserId: 'browser-1', selector: '#go' });

        expect(handles).toHaveLength(1);
        expect(handles[0]!.calls.map((call) => call.op)).toEqual(['type', 'click']);
        expect(launches).toHaveLength(1);

        // And the registry the harness's runtime operations take is the same object the tools
        // close over, so `runtime.browser` and the `browser` tool cannot disagree about ids.
        expect(toolset.instances.size()).toBe(1);
        expect(await toolset.instances.list()).toEqual({
            instances: [{ id: 'browser-1', url: 'https://example.com/app', title: 'App', startedAt }]
        });
    });

    it('counts the cap across every door, because one harness owns the machine', async () => {
        const { toolset } = createHarnessTools({ maxInstances: 1 });

        await callBrowser(toolset.browser, { action: 'start' });

        // A second `start` is refused even though the first instance was opened by a different
        // verb of the same tool; the cap counts instances, not calls per door.
        expect(await messageOf(callBrowser(toolset.browser, { action: 'start' }))).toContain('at most 1 live instances');

        // A `kill` from the model frees the slot for the next `start`.
        await callBrowser(toolset.browser, { action: 'killAll' });
        expect((await callBrowser(toolset.browser, { action: 'start' }) as { id: string }).id).toBe('browser-2');
    });

    it('gives a second toolset its own id space, and one teardown per toolset', async () => {
        // Two harnesses in one process: R5's isolation claim, at the toolset door. Each counts
        // from `browser-1`, and disposing one leaves the other's workspace running.
        const first = createHarnessTools();
        const second = createHarnessTools();

        expect((await callBrowser(first.toolset.browser, { action: 'start' }) as { id: string }).id).toBe('browser-1');
        expect((await callBrowser(second.toolset.browser, { action: 'start' }) as { id: string }).id).toBe('browser-1');

        await first.toolset.dispose();

        expect(first.handles[0]!.closeCount()).toBe(1);
        expect(second.handles[0]!.closeCount()).toBe(0);
        expect(second.toolset.instances.size()).toBe(1);

        // A disposed toolset refuses rather than re-spawning, and `dispose` is idempotent —
        // the harness runs it from a teardown that may fire twice.
        expect(await messageOf(callBrowser(first.toolset.browser, { action: 'start' }))).toBe(
            'browser cannot start an instance: this harness is disposed, and a disposed harness does not re-spawn browsers.'
        );
        await expect(first.toolset.dispose()).resolves.toBeUndefined();
        expect(first.handles[0]!.closeCount()).toBe(1);
    });
});
