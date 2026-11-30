// The browser-INSTANCE family INSIDE a harness: registration, one shared registry, and
// `dispose()` (the 2026-11-29 browser-instance task, R2 and the harness half of R5).
//
// ./harness.browser.test.ts already owns the `screenshot` row — that it is registered,
// searchable, configured from the field, and how its bytes reach a provider. What that file
// CANNOT see is the four-row activation the same configuration now opens, and it is the part
// with the interesting failure modes:
//
//   1. FOUR rows share one `browser` activation, and ./harness.ts:7252-7255 binds them BY NAME
//      because the scan order is file order in ./tools/runtime. A positional shortcut would
//      hand `browser`'s descriptor to `screenshot` — the pin below therefore asserts each row's
//      OWN schema and description, not just that four rows appeared;
//   2. the four rows must close over ONE registry (./harness.ts:7267-7280), because R2's cap is
//      only honest if it counts every door that opens an instance, and an id `browser` reports
//      must be an id `userClick` acts on. The evidence is the fake handle's own ledger: an id
//      minted through `browser action "start"` is the same object `userClick` and `screenshot`
//      reach;
//   3. `harness.dispose()` kills live instances (R5). `emitDispose` is SYNCHRONOUS and the
//      registry's Playwright closes are fire-and-forget (./harness.ts:2357-2360), so the close
//      is polled rather than awaited — pinning "the close count is still 0 right after
//      `dispose()`" would be a tautology about the contract, not about the browsers.
//
// No browser is launched anywhere in this file: `browser.launch` is the same seam the offline
// tool suites use (./tools/browser/instances.test.ts), so the fake handle answers for a Chromium.

import { describe, expect, it } from 'vitest';
import { agent, harness } from './index';
import { BROWSER_METADATA, SCREENSHOT_METADATA, USER_CLICK_METADATA, USER_TYPE_METADATA } from './tools/browser';
import type {
    BrowserInstanceHandle,
    BrowserInstanceLaunchOptions,
    BrowserToolConfiguration,
    HarnessStream,
    HarnessStreamEvent,
    HarnessStreamRequest
} from './types';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

// An encoded answer of exactly 12 decoded bytes: the PNG signature `shared/attachments.ts`
// signs on, plus four bytes, so `size: 12` and the base64 below are both exact.
const PNG_BYTES = [...PNG_SIGNATURE, 0, 0, 0, 0];
const base64 = (bytes: readonly number[]): string => Buffer.from(bytes).toString('base64');

type RecordedCall =
    | { op: 'navigate'; options: Record<string, unknown> }
    | { op: 'click'; options: Record<string, unknown> }
    | { op: 'type'; options: Record<string, unknown> }
    | { op: 'close' };

type FakeHandle = {
    handle: BrowserInstanceHandle;
    calls: RecordedCall[];
    closeCount: () => number;
};

// The instance, as a fake. The recorder is what lets a harness-level claim be pinned by the
// object the registry actually holds: "one registry across four doors" means the click landed on
// the handle the START opened, and nothing less.
const createFakeHandle = (page: { url?: string; title?: string } = {}): FakeHandle => {
    const calls: RecordedCall[] = [];
    let closed = 0;

    const handle: BrowserInstanceHandle = {
        navigate: async ({ url, ...options }) => {
            calls.push({ op: 'navigate', options: { url, ...options } as unknown as Record<string, unknown> });
            page.url = url;
        },
        click: async (options) => {
            calls.push({ op: 'click', options: options as unknown as Record<string, unknown> });
        },
        type: async (options) => {
            calls.push({ op: 'type', options: options as unknown as Record<string, unknown> });
        },
        settle: async () => undefined,
        measure: async () => ({ width: 1_280, height: 720 }),
        capture: async () => ({ data: new Uint8Array(PNG_BYTES), mime: 'image/png' as const }),
        url: () => page.url ?? 'about:blank',
        title: async () => page.title ?? '',
        close: async () => {
            closed += 1;
            calls.push({ op: 'close' });
        },
        onDisconnect: () => undefined
    };

    return { handle, calls, closeCount: () => closed };
};

// The launcher seam (`browser.launch`) plus the ledger of what each launch was asked for. The
// registry hands the GATED url to the launcher, so `launches` is also the record of which urls
// the §6 posture let through.
const createLauncher = (pages: Array<{ url?: string; title?: string }> = []) => {
    const launches: BrowserInstanceLaunchOptions[] = [];
    const handles: FakeHandle[] = [];

    const launch = async (options: BrowserInstanceLaunchOptions): Promise<BrowserInstanceHandle> => {
        const page = pages[launches.length] ?? {};
        const fake = createFakeHandle({ url: options.url, title: page.title });

        launches.push(options);
        handles.push(fake);

        return fake.handle;
    };

    return { launch, launches, handles };
};

// A harness whose four rows are wired to `launcher`. Registration pins never run a model, but an
// agent still needs a transport.
const idle = (): HarnessStream => {
    let used = false;

    return async function* stream(): AsyncIterable<HarnessStreamEvent> {
        if (used) return;
        used = true;

        yield { type: 'text', delta: 'idle' };
        yield { type: 'done', stopReason: 'stop', toolCalls: [] };
    };
};

const createHarness = (configuration: BrowserToolConfiguration) =>
    harness({
        agents: { writer: agent({ model: 'm', stream: idle() }) },
        presets: false,
        browser: configuration
    });

// The four rows, in the order the activation declares them. A missing row reads as a shorter
// list, which is what makes a dropped binding visible rather than a `TypeError`.
const ROWS = ['browser', 'screenshot', 'userClick', 'userType'] as const;
const registeredRows = (writer: ReturnType<typeof createHarness>): string[] =>
    ROWS.filter((name) => (writer.tools as Record<string, unknown>)[name] !== undefined);

// A registered row, read as a bag of fields. `harness.tools` types its entries per-name for the
// tools it knows statically; these pins read the row's own `parameters`/`description`/`tags` for
// names the view does not name, so the read goes through `unknown` rather than through a claim
// about the tool's public type.
const rowFor = (writer: ReturnType<typeof createHarness>, name: string): Record<string, unknown> =>
    (writer.tools as unknown as Record<string, Record<string, unknown>>)[name]!;

// The registered schema's property list, read off the row.
const propertyNames = (row: Record<string, unknown>): string[] =>
    Object.keys((row.parameters as Record<string, Record<string, unknown>>).properties);

const scripted = (turns: HarnessStreamEvent[][], seen?: HarnessStreamRequest[]): HarnessStream => {
    let index = 0;

    return async function* stream(request): AsyncIterable<HarnessStreamEvent> {
        seen?.push(request);
        const frames = turns[Math.min(index, turns.length - 1)]!;
        index += 1;

        for (const frame of frames) yield frame;
    };
};

const callTurn = (name: string, args: string): HarnessStreamEvent[] => [
    { type: 'done', stopReason: 'tool_calls', toolCalls: [{ id: `c-${name}`, name, arguments: args }] }
];

const finalTurn = (text: string): HarnessStreamEvent[] => [
    { type: 'text', delta: text },
    { type: 'done', stopReason: 'stop', toolCalls: [] }
];

const declaredNames = (request: HarnessStreamRequest | undefined): string[] =>
    (request?.tools ?? []).map((declaration) => declaration.name);

// A fixed pause between poll attempts. Inline rather than `scriptPause`: `@underload/harness`
// ships with zero `@presource/*` dependencies (../server/stream/protocol.ts:27 and
// ./core/tool.ts:138 state the rule), and this is the shape the sibling suites already use
// (./tools/browser/route-gate.test.ts:1010).
const pause = (ms: number): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, ms));

// Polls the fire-and-forget leg: `dispose()` returns synchronously, and the instance closes
// arrive on the disposer's own promise (./harness.ts:2365-2389).
const waitFor = async <T>(read: () => T, done: (value: T) => boolean, limitMs = 2_000): Promise<T> => {
    const deadline = Date.now() + limitMs;

    for (;;) {
        const value = read();

        if (done(value) || Date.now() > deadline) return value;

        await pause(10);
    }
};

// ---------------------------------------------------------------------------
// 1. The activation opens four rows, each with its own face
// ---------------------------------------------------------------------------

describe('registration of the browser-instance family', () => {
    it('opens four rows under one `browser` activation, each searchable', () => {
        const writer = createHarness({});

        expect(registeredRows(writer)).toEqual([...ROWS]);

        for (const name of ROWS) {
            const row = rowFor(writer, name);

            // The registry renames the tool to its wire key, so a row registered under the wrong
            // name is a row the compiled source entry cannot dispatch to.
            expect(row.name).toBe(name);
            // None of the four is a core tool: an instance costs seconds and holds a process, so
            // the model discovers it through `toolRequest` (§1).
            expect(row.visibility).toBe('searchable');
        }
    });

    it('binds each row to its OWN schema and description, not to the first descriptor', () => {
        const writer = createHarness({});

        // The positional-binding bug ./harness.ts:7252-7255 warns about would show up here as
        // `browser` carrying `screenshot`'s arguments, so each list is spelled out rather than
        // compared to a sibling row.
        expect(propertyNames(rowFor(writer, 'browser'))).toEqual([
            'action',
            'id',
            'url',
            'html',
            'file',
            'baseUrl',
            'viewport',
            'timeoutMs'
        ]);
        expect(propertyNames(rowFor(writer, 'screenshot'))).toEqual([
            'url',
            'html',
            'file',
            // R4: a live instance is a fourth SOURCE of the same tool.
            'browserId',
            'baseUrl',
            'viewport',
            'fullPage',
            'waitUntil',
            'waitForSelector',
            'delayMs',
            'timeoutMs',
            'colorScheme',
            'maxBytes'
        ]);
        expect(propertyNames(rowFor(writer, 'userClick'))).toEqual([
            'browserId',
            // The §5.4 alias, registered in the SAME position the factory declares it: the id
            // requirement moved from `required` to the root `oneOf` below, and `browserId` stays
            // first so a 1.x caller reading the schema sees the spelling it always used.
            'surfaceId',
            'selector',
            'button',
            'doubleClick',
            'timeoutMs'
        ]);
        expect(propertyNames(rowFor(writer, 'userType'))).toEqual([
            'browserId',
            'surfaceId',
            'selector',
            'text',
            'pressEnter',
            'timeoutMs'
        ]);

        expect((rowFor(writer, 'browser').parameters as Record<string, unknown>).required).toEqual(['action']);
        // Only `selector` stays in the root `required`; the id moved into `oneOf`, which is how
        // "exactly one of the two spellings" is expressible at all (§5.4).
        expect((rowFor(writer, 'userClick').parameters as Record<string, unknown>).required).toEqual([
            'selector'
        ]);
        expect((rowFor(writer, 'userType').parameters as Record<string, unknown>).required).toEqual([
            'selector'
        ]);
        // The pair itself, pinned as data on the REGISTERED row (not just on the factory's
        // copy): both spellings present matches two branches and neither matches none, and this
        // is the half the validator refuses. `./tools/browser/user-alias.test.ts` pins the same
        // rule through a real call; this pins that the harness published it.
        for (const name of ['userClick', 'userType'] as const) {
            expect((rowFor(writer, name).parameters as Record<string, unknown>).oneOf).toEqual([
                { required: ['browserId'] },
                { required: ['surfaceId'] }
            ]);
        }

        // `browser: {}` is the Chromium posture, so the words are the catalogue's own — the same
        // rule `screenshot` pins in ./harness.browser.test.ts:146-183. The two interaction rows
        // take no posture sentence at all, so their registered description is the factory's,
        // character for character: what must NOT land here is the generic literal the scanned
        // source entry carries.
        expect(rowFor(writer, 'browser').description).toBe(BROWSER_METADATA.description);
        expect(rowFor(writer, 'screenshot').description).toBe(SCREENSHOT_METADATA.description);
        expect(rowFor(writer, 'userClick').description).toBe(USER_CLICK_METADATA.description);
        expect(rowFor(writer, 'userType').description).toBe(USER_TYPE_METADATA.description);
    });

    it('registers none of them without the field, and none when it is false', () => {
        const plain = harness({ agents: { writer: agent({ model: 'm', stream: idle() }) }, presets: false });

        expect(registeredRows(plain)).toEqual([]);

        const off = harness({ agents: { writer: agent({ model: 'm', stream: idle() }) }, presets: false, browser: false });

        expect(registeredRows(off)).toEqual([]);
    });

    it('is not declared to the model until `toolRequest` enables it', async () => {
        const seen: HarnessStreamRequest[] = [];
        const writer = harness({
            agents: { writer: agent({ model: 'm', stream: scripted([finalTurn('answer')], seen) }) },
            presets: false,
            entry: 'writer',
            browser: { launch: createLauncher().launch }
        });

        await writer('open a page');

        // All four rows are registered and NONE is declared: with `presets: false` the only
        // declarations are the two always-on control tools. This is the half of R2 that a
        // tool-object test cannot reach.
        expect(declaredNames(seen[0])).toEqual(['toolRequest', 'tasks']);
    });

    it('is reachable: `toolRequest` names `browser` and the report card is the registered row', async () => {
        const brain = agent({
            model: 'm',
            stream: scripted([
                callTurn('toolRequest', '{"names":["browser"]}'),
                finalTurn('enabled it')
            ])
        });
        const writer = harness({
            agents: { writer: brain },
            presets: false,
            entry: 'writer',
            browser: { launch: createLauncher().launch }
        });

        await writer('find the browser tool');

        const toolMessages = brain.messages.filter(
            (message): message is Extract<(typeof brain.messages)[number], { role: 'tool' }> => message.role === 'tool'
        );
        const report = JSON.parse((toolMessages[0] as { content: string }).content) as Record<string, unknown>;

        expect(report.enabled).toEqual(['browser']);

        // The card the model decides on is exactly the registered row: the posture sentences and
        // the tags have to travel with it, or a model cannot tell whether to spend a call on a
        // tool that holds a browser process open. (The tag set ITSELF is pinned in
        // ./tools/browser/instance-tools.test.ts:197-238.)
        const row = rowFor(writer, 'browser');

        expect(report.tools).toEqual([
            {
                name: 'browser',
                description: row.description,
                tags: [...(row.tags as readonly string[])]
            }
        ]);
    });
});

// ---------------------------------------------------------------------------
// 2. One registry behind four doors
// ---------------------------------------------------------------------------

describe('the shared registry, through the harness door', () => {
    it('hands every row the same id space, so an id one row reports is an id the others act on', async () => {
        const opener = createLauncher([{ url: 'https://example.com/form', title: 'Form' }]);
        const writer = createHarness({ launch: opener.launch });

        expect(await writer.executeTool('browser', { action: 'start', url: 'https://example.com/form' })).toEqual({
            id: 'browser-1',
            url: 'https://example.com/form',
            title: 'Form'
        });
        // The gated, normalised url is what the launch leg receives (./tools/browser/instances.ts
        // `start`): the harness adds no posture of its own.
        expect(opener.launches[0]!.url).toBe('https://example.com/form');

        expect(await writer.executeTool('userType', { browserId: 'browser-1', selector: '#field', text: 'hello' })).toEqual({
            browserId: 'browser-1',
            typed: true,
            url: 'https://example.com/form',
            title: 'Form'
        });
        expect(await writer.executeTool('userClick', { browserId: 'browser-1', selector: '#go', doubleClick: true })).toEqual({
            browserId: 'browser-1',
            clicked: true,
            url: 'https://example.com/form',
            title: 'Form'
        });

        // ONE handle served all three doors: the ledger is the proof, because a registry per row
        // would have left the click on an instance `start` never opened.
        expect(opener.handles[0]!.calls).toEqual([
            { op: 'type', options: { pressEnter: false, selector: '#field', text: 'hello', timeoutMs: 30_000 } },
            { op: 'click', options: { button: 'left', doubleClick: true, selector: '#go', timeoutMs: 30_000 } }
        ]);

        // And `screenshot` reads the same page: a fourth door onto the same registry, which is
        // R4's claim seen from the harness rather than from the tool.
        expect(await writer.executeTool('screenshot', { browserId: 'browser-1' })).toEqual({
            content: '',
            __toolMedia: [
                {
                    id: 'shot-1',
                    kind: 'image',
                    marker: '[Image 1]',
                    name: 'screenshot.png',
                    mime: 'image/png',
                    size: 12,
                    data: base64(PNG_BYTES)
                }
            ]
        });

        expect(await writer.executeTool('browser', { action: 'list' })).toEqual({
            instances: [
                {
                    id: 'browser-1',
                    url: 'https://example.com/form',
                    title: 'Form',
                    startedAt: expect.any(Number)
                }
            ]
        });
    });

    it('counts the cap across the doors, because one harness owns the machine', async () => {
        const opener = createLauncher();
        const writer = createHarness({ maxInstances: 2, launch: opener.launch });

        expect(await writer.executeTool('browser', { action: 'start' })).toEqual({ id: 'browser-1', url: 'about:blank', title: '' });
        expect(await writer.executeTool('browser', { action: 'start' })).toEqual({ id: 'browser-2', url: 'about:blank', title: '' });

        // The third refusal is the registry's, quoted through the harness door — and it is the
        // same sentence whichever row asks, which is what "the cap counts every door" means.
        await expect(writer.executeTool('browser', { action: 'start' })).rejects.toThrow(
            'browser keeps at most 2 live instances; kill one with action "kill" or action "killAll" before starting another.'
        );
        expect(opener.handles).toHaveLength(2);
    });
});

// ---------------------------------------------------------------------------
// 3. R5 — `dispose()` kills the instances, and a disposed harness does not re-spawn
// ---------------------------------------------------------------------------

describe('harness dispose (R5)', () => {
    it('closes every live instance, and refuses to open another one afterwards', async () => {
        const opener = createLauncher();
        const writer = createHarness({ launch: opener.launch });

        await writer.executeTool('browser', { action: 'start' });
        await writer.executeTool('browser', { action: 'start' });

        expect(opener.handles.map((fake) => fake.closeCount())).toEqual([0, 0]);

        writer.dispose();

        // Polled, not asserted immediately: `emitDispose` is synchronous by contract and the
        // registry's closes are swallowed fire-and-forget (./harness.ts:2357-2360), so the only
        // honest observable is the handle's own count.
        const closed = await waitFor(
            () => opener.handles.map((fake) => fake.closeCount()),
            (counts) => counts.every((count) => count === 1)
        );

        expect(closed).toEqual([1, 1]);

        // The ids are gone, and a fresh instance is refused by name — the sentence the registry
        // owns, because "the harness is disposed" alone would not tell the model why a browser
        // cannot be spawned.
        await expect(writer.executeTool('browser', { action: 'start' })).rejects.toThrow(
            'browser cannot start an instance: this harness is disposed, and a disposed harness does not re-spawn browsers.'
        );
        await expect(
            writer.executeTool('screenshot', { browserId: 'browser-1' })
        ).rejects.toThrow(
            'screenshot needs a live browser instance: "browser-1" is not one, and the browser tool\'s action "list" reports the live ids.'
        );

        // Idempotent: `dispose()` may run from a `finally` beside another owner, and a second
        // call must not close an instance twice.
        writer.dispose();
        await pause(20);
        expect(opener.handles.map((fake) => fake.closeCount())).toEqual([1, 1]);
    });

    it('gives a second harness its own id space, so a fresh session starts at `browser-1`', async () => {
        const first = createLauncher();
        const second = createLauncher();

        const one = createHarness({ launch: first.launch });

        await one.executeTool('browser', { action: 'start' });
        await one.executeTool('browser', { action: 'start' });
        one.dispose();

        const two = createHarness({ launch: second.launch });

        // Ids belong to ONE harness: `closeBrowserInstances()` and the process-wide registry set
        // exist for teardown, not for a shared numbering that would let one session report an id
        // another session is holding.
        expect(await two.executeTool('browser', { action: 'start' })).toEqual({
            id: 'browser-1',
            url: 'about:blank',
            title: ''
        });
        expect(second.handles).toHaveLength(1);
        expect(first.handles.map((fake) => fake.closeCount())).toEqual([1, 1]);

        two.dispose();
    });
});
