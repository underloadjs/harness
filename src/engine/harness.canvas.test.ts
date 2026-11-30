// THE CANVAS FAMILY INSIDE A HARNESS (2026-11-30 canvas-tool brief, task T11 + §11.6).
//
// What the sibling files already own, and therefore what this file deliberately does NOT re-litigate:
//   - ./tools/canvas/index.test.ts, ./tools/canvas/instances.test.ts, ./tools/canvas/svg.test.ts,
//     ./tools/canvas/render.test.ts  — the tool halves: the op batch rules, the scene caps, the
//     unknown-id and disposed sentences, the SVG projection, the size ladder;
//   - ./tools/surface/router.test.ts, ./tools/surface/index.test.ts — the router table itself,
//     including both "not configured" sentences and the capability refusals;
//   - ./tools/runtime/canvasEntries.test.ts — that the three COMPILED entries dispatch through
//     `harness.runtime.canvas` / `.userDraw` / `.userView` with the context handed over untouched;
//   - ./harness.browser.test.ts — the media contract for one image (empty-content tool message,
//     descriptor-only progress events), which `userView` reuses rather than reinventing (§7.4).
//
// What lives HERE is the wiring in ./harness.ts §10, which none of the above can see:
//
//   1. ONE opt-in opens THREE rows, and only in the enabled shapes (§10.3): `true` and a
//      configuration object register; `undefined` and `false` — and any value that is neither,
//      which the type does not offer either — do not.
//      A row list is asserted, not a count — a dropped binding reads as a shorter list rather
//      than as a `TypeError`;
//   2. the rows are bound BY NAME to their own configured face (§10.4) — a positional shortcut
//      would hand `canvas`'s description and schema to `userDraw`, which is why the configured
//      geometry appears in the sentence the model reads;
//   3. ONE `SurfaceRouter` is built before the registration loop and given to BOTH families
//      (§10.1/§10.4), so a `browser-N` id reaches the canvas verbs and a `canvas-N` id reaches
//      the browser verbs — and each earns the OTHER family's sentence rather than a registry
//      miss. The shared router is also what makes the "pass exactly one" rule observable;
//   4. teardown: `reset()` keeps the scenes (a conversation restart is not a closed document)
//      and `dispose()` — through the disposer `harness.ts` registers — clears the registry and
//      refuses everything afterwards (§8.6/§10.4);
//   5. NOTHING canvas-related enters the snapshot, so a restored harness starts with an empty
//      registry and an id quoted from the old transcript gets the unknown-id sentence (D6/§10.5);
//   6. the runtime closures answer with the honest "not configured" sentence when the opt-in is
//      absent, exactly like `screenshot` does for `browser` (§10.6);
//   7. `userView` renders through the render SEAM only — no browser, no network, and no base64
//      anywhere in the progress payload (§7.3/§11).
//
// The seam is `canvas.render` (`types/index.ts:4597` `CanvasRenderer`): supply it and the
// optional `playwright` peer is never loaded, which is what keeps this suite offline. The browser
// half uses `browser.launch` (./harness.instances.test.ts:64-112), the same fake-handle seam the
// browser-instance suite uses.

import { describe, expect, it } from 'vitest';
import { agent, harness, tool } from './index';
import { CANVAS_METADATA, USER_DRAW_METADATA } from './tools/canvas';
import { USER_VIEW_METADATA } from './tools/surface';
import type {
    CanvasRenderer,
    HarnessEvent,
    HarnessMessage,
    HarnessStream,
    HarnessStreamEvent,
    HarnessStreamRequest
} from './index';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

// Canonical transcript entries carry a minted `messageId` (core/message-id.ts): an address, not
// content. Stripped deeply so every expected value below stays exactly what it is.
const withoutIds = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(withoutIds);

    if (typeof value === 'object' && value !== null) {
        const entries: [string, unknown][] = [];

        for (const [key, child] of Object.entries(value)) {
            if (key === 'messageId') continue;
            entries.push([key, withoutIds(child)]);
        }

        return Object.fromEntries(entries);
    }

    return value;
};

// The one image every media pin below uses: the PNG signature `shared/attachments.ts` checks, plus
// four bytes, so `size: 12` and the base64 are both exact (./harness.browser.test.ts:56-71).
const PNG_BYTES = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0];
const PNG_DATA = Buffer.from(PNG_BYTES).toString('base64');

// Exactly one attachment, named the way the canvas registry names the first render of `canvas-1`.
const SHOT = {
    id: 'shot-1',
    kind: 'image' as const,
    marker: '[Image 1]',
    name: 'canvas-1.png',
    mime: 'image/png',
    size: 12,
    data: PNG_DATA
};

// THE RENDER SEAM. It records the requests it receives — the scene identity is the proof that
// `userView` renders the COMMITTED scene at the revision it reports — and the closes, because the
// registry owes a `close()` for every session it opens (§7.3's idempotent-close contract).
const createSeam = (): {
    captures: () => number;
    closes: () => number;
    renderer: CanvasRenderer;
    requests: unknown[];
} => {
    const requests: unknown[] = [];
    let captures = 0;
    let closes = 0;

    return {
        captures: () => captures,
        closes: () => closes,
        requests,
        renderer: async (request) => {
            requests.push(request);

            return {
                capture: async () => {
                    captures += 1;

                    return { data: new Uint8Array(PNG_BYTES), mime: 'image/png' as const };
                },
                close: async () => {
                    closes += 1;
                }
            };
        }
    };
};

const scripted = (turns: HarnessStreamEvent[][], seen?: HarnessStreamRequest[]): HarnessStream => {
    let index = 0;

    return async function* stream(request): AsyncIterable<HarnessStreamEvent> {
        seen?.push(request);
        const frames = turns[Math.min(index, turns.length - 1)]!;
        index += 1;

        for (const frame of frames) yield frame;
    };
};

const callTurn = (calls: Array<{ id: string; name: string; args: string }>): HarnessStreamEvent[] => [
    {
        type: 'done',
        stopReason: 'tool_calls',
        toolCalls: calls.map((call) => ({ id: call.id, name: call.name, arguments: call.args }))
    }
];

const finalTurn = (text: string): HarnessStreamEvent[] => [
    { type: 'text', delta: text },
    { type: 'done', stopReason: 'stop', toolCalls: [] }
];

// Registration pins never run a model, but an agent still needs a transport.
const idle = (): ReturnType<typeof agent> => agent({ model: 'm', stream: scripted([finalTurn('idle')]) });

// The tool names one model request declared. The canvas rows are `searchable`, so this is the only
// door from which "the family is enabled" is observable (§10.3's model-facing half).
const declaredNames = (request: HarnessStreamRequest | undefined): string[] =>
    (request?.tools ?? []).map((declaration) => declaration.name);

// A harness with the canvas family available. `presets: false` keeps the row list short enough to
// assert as an exact array, which is what makes a MOVED row visible.
const createWriter = (options: Record<string, unknown>, stream?: HarnessStream) =>
    harness({
        agents: { writer: agent({ model: 'm', stream: stream ?? scripted([finalTurn('idle')]) }) },
        presets: false,
        ...options
    });

// The three rows, in the order the `canvas` activation declares them (§9.3's orders).
const CANVAS_ROWS = ['canvas', 'userDraw', 'userView'] as const;

// Every registered name, in registration order, minus the internal rows a host never sees.
const registeredNames = (writer: ReturnType<typeof createWriter>): string[] =>
    Object.keys(writer.tools as unknown as Record<string, unknown>).filter((name) => !name.startsWith('internal:'));

// The canvas rows that exist, in registration order. A missing row reads as a shorter list.
const canvasRows = (writer: ReturnType<typeof createWriter>): string[] =>
    registeredNames(writer).filter((name) => (CANVAS_ROWS as readonly string[]).includes(name));

// A registered row, read as a bag of fields: the view types the names it knows statically, and
// these pins read faces of rows the view does not name.
const rowFor = (writer: ReturnType<typeof createWriter>, name: string): Record<string, unknown> =>
    (writer.tools as unknown as Record<string, Record<string, unknown>>)[name]!;

const toolMessages = (messages: readonly HarnessMessage[]): Extract<HarnessMessage, { role: 'tool' }>[] =>
    messages.filter((message): message is Extract<HarnessMessage, { role: 'tool' }> => message.role === 'tool');

// The manual door throws a `HarnessError` for a refusal (./harness.browser.test.ts:562-572), so a
// refusal is read as its message rather than as a result object.
const refusalFor = async (run: () => Promise<unknown>): Promise<string> => {
    try {
        const value = await run();

        return `resolved: ${JSON.stringify(value)}`;
    } catch (error) {
        return (error as Error).message;
    }
};

// A fake browser handle for the cross-surface pins. `browser action "start"` LAUNCHES at the url
// (it does not navigate afterwards — ./harness.instances.test.ts:101-109 seeds the page from
// `options.url` for the same reason), so the handle reports what it was launched with.
const createBrowserSeam = (page: { title?: string; url?: string } = {}) => {
    let closes = 0;

    return {
        closes: () => closes,
        launch: async (options: { url?: string }) => {
            page.url = options.url ?? page.url;

            return {
                navigate: async ({ url }: { url: string }) => {
                    page.url = url;
                },
                click: async () => undefined,
                type: async () => undefined,
                settle: async () => undefined,
                measure: async () => ({ width: 1_280, height: 720 }),
                capture: async () => ({ data: new Uint8Array(PNG_BYTES), mime: 'image/png' as const }),
                url: () => page.url ?? 'about:blank',
                title: async () => page.title ?? 'Form',
                close: async () => {
                    closes += 1;
                },
                onDisconnect: () => undefined
            } as never;
        }
    };
};

// ---------------------------------------------------------------------------
// 1. The opt-in (§10.3): one switch, three rows, and only in the enabled shapes
// ---------------------------------------------------------------------------

describe('registration of the canvas family', () => {
    it('registers nothing when the configuration does not opt in', () => {
        // Absent and `false` mean off (§5.1/§10.3). The field is `boolean | CanvasToolConfiguration`
        // and nothing else — there is no third posture — and the registration test is POSITIVE, so
        // a value that is neither shape also registers nothing rather than opening three rows for a
        // deployment that merely COULD offer canvases.
        expect(canvasRows(createWriter({}))).toEqual([]);
        expect(canvasRows(createWriter({ canvas: undefined }))).toEqual([]);
        expect(canvasRows(createWriter({ canvas: false }))).toEqual([]);
        expect(canvasRows(createWriter({ canvas: 'yes' as never }))).toEqual([]);

        // The runtime closures exist on every harness (the `HarnessToolRuntime` fields are not
        // optional), but with no opt-in nothing is registered behind them.
        const plain = createWriter({});

        expect(plain.discoveredTools).toEqual([]);
    });

    it('is off for a default harness too, which never pays for a rasterizer it was not asked for', () => {
        const writer = harness({ agents: { writer: idle() } });

        expect((writer.tools as unknown as Record<string, unknown>).canvas).toBeUndefined();
        expect((writer.tools as unknown as Record<string, unknown>).userDraw).toBeUndefined();
        expect((writer.tools as unknown as Record<string, unknown>).userView).toBeUndefined();
    });

    it('opens three rows on `canvas: true`, in the declared order and after the core rows', () => {
        const writer = createWriter({ canvas: true });

        // The exact tail of the registration list. These rows are `searchable`, so the model has
        // to discover them; the pin that matters is the ORDER (§9.3: 259 `canvas`, 260 `userDraw`,
        // 261 `userView`), because the rows are bound by name from the scanned descriptors and a
        // reordered scan silently re-bundles descriptions onto the wrong verbs.
        expect(canvasRows(writer)).toEqual([...CANVAS_ROWS]);
        expect(registeredNames(writer).slice(-3)).toEqual([...CANVAS_ROWS]);

        for (const name of CANVAS_ROWS) {
            const row = rowFor(writer, name);

            // `searchable`, never core: a canvas is an optional capability, and the row costs a
            // rasterizer the moment the model looks at one (§5.1, D8).
            expect(row.visibility).toBe('searchable');
            // The `canvas` tag is what `toolRequest {"tags":["canvas"]}` matches; all three rows
            // carry it, so the family is one capability from the model's side too.
            expect((row.tags as string[])).toContain('canvas');
        }

        // Each row carries its OWN face: the configured metadata of the operation bound to that
        // name, not the catalogue copy and not a neighbour's.
        expect(rowFor(writer, 'canvas').description).toBe(CANVAS_METADATA.description);
        expect(rowFor(writer, 'canvas').parameters).toEqual(CANVAS_METADATA.parameters);
        expect(rowFor(writer, 'userDraw').description).toBe(USER_DRAW_METADATA.description);
        expect(rowFor(writer, 'userDraw').parameters).toEqual(USER_DRAW_METADATA.parameters);
        expect(rowFor(writer, 'userView').description).toBe(USER_VIEW_METADATA.description);
        expect(rowFor(writer, 'userView').parameters).toEqual(USER_VIEW_METADATA.parameters);
    });

    it('puts the configured geometry into the sentence the model reads', () => {
        // R5 of the brief's acceptance list, at the harness door: the configured tool is the one
        // that registers, so a host that caps at four canvases at 2048 px has to SAY so. A row
        // built from the catalogue defaults would promise 8 x 4096 and refuse the model's ninth
        // call with a cap the description never mentioned.
        const writer = createWriter({ canvas: { maxInstances: 4, maxHeight: 1_024, maxWidth: 2_048 } });

        expect(rowFor(writer, 'canvas').description).toContain('at most 4 live canvases at a time, each at most 2048 x 1024 pixels');
        expect(JSON.stringify(rowFor(writer, 'canvas').parameters)).toContain('"maximum":2048');
        expect(rowFor(writer, 'canvas').description).not.toBe(CANVAS_METADATA.description);
    });

    it('lets a configured tool of the same wire name win over the field, and keeps the other two doors', async () => {
        // §5.1's host-override rule, the one `browser` already applies to `screenshot`
        // (./harness.browser.test.ts:205-224): a host that owns the lifecycle tool keeps its own
        // implementation, while the registry the OTHER two doors act on stays the harness'.
        const custom = tool({
            description: 'host canvas door',
            tags: ['canvas'],
            execute: () => ({ content: 'mine' })
        });

        const writer = createWriter({ canvas: true, tools: { canvas: custom } });

        expect(rowFor(writer, 'canvas')).not.toBe(custom);
        expect(rowFor(writer, 'canvas').description).toBe('host canvas door');
        expect(await writer.executeTool('canvas', { action: 'start' })).toEqual({ content: 'mine' });
        expect(canvasRows(writer)).toEqual([...CANVAS_ROWS]);

        // `userDraw` still runs against the HARNESS registry: the override replaced a door, not the
        // machine behind it — so the id the host tool never minted reads as an unknown id.
        expect(await refusalFor(() => writer.executeTool('userDraw', { ops: [{ height: 4, type: 'rect', width: 3, x: 1, y: 2 }], surfaceId: 'canvas-1' })))
            .toBe('canvas has no live instance "canvas-1"; action "start" opens one, action "list" reports the live ids.');
    });
});

// ---------------------------------------------------------------------------
// 2. One shared router (§10.1/§10.4): the ids cross, and so do the sentences
// ---------------------------------------------------------------------------

describe('the shared surface router', () => {
    it('registers both families over ONE router, so a canvas id is a live id for the browser verbs', async () => {
        const browser = createBrowserSeam({ title: 'Form' });
        const seam = createSeam();
        const writer = createWriter({
            browser: { launch: browser.launch },
            canvas: { render: seam.renderer }
        });

        expect(canvasRows(writer)).toEqual([...CANVAS_ROWS]);
        expect(registeredNames(writer)).toContain('userClick');

        // One id space per family, both minted by the harness.
        expect(await writer.executeTool('browser', { action: 'start', url: 'https://example.com/form' })).toEqual({
            id: 'browser-1',
            title: 'Form',
            url: 'https://example.com/form'
        });
        expect(await writer.executeTool('canvas', { action: 'start' })).toEqual({
            background: '#ffffff',
            height: 768,
            id: 'canvas-1',
            ops: 0,
            revision: 0,
            width: 1_024
        });

        // A real draw on the canvas, so the "the refusals cost nothing" pin below has a scene to
        // lose: `ops: 1` / `revision: 1` is the state BEFORE the four cross-family refusals, and the
        // same state after them.
        expect(await writer.executeTool('userDraw', { ops: [{ height: 4, type: 'rect', width: 3, x: 1, y: 2 }], surfaceId: 'canvas-1' })).toEqual({
            applied: 1,
            bounds: { height: 4, width: 3, x: 1, y: 2 },
            clipped: false,
            revision: 1,
            sceneOps: 1,
            surfaceId: 'canvas-1'
        });

        // A DRAWING verb handed a browser id: the registry could have answered "no such canvas",
        // which is a wrong diagnosis — the id is live, on another surface. §5.2's sentence names
        // the kind, the id, and the three tools that own a page.
        expect(await refusalFor(() => writer.executeTool('userDraw', { ops: [{ height: 4, type: 'rect', width: 3, x: 0, y: 0 }], surfaceId: 'browser-1' })))
            .toBe('userDraw draws on canvas surfaces; "browser-1" is a browser surface — drive it with userClick/userType, or capture it with screenshot.');

        // The LOOK verb, same argument: the tool that owns a page camera is `screenshot`, and the
        // sentence says which of its fields means "the page you already opened".
        expect(await refusalFor(() => writer.executeTool('userView', { surfaceId: 'browser-1' })))
            .toBe('userView renders canvas surfaces; "browser-1" is a browser surface — capture it with screenshot and "browserId".');

        // The other direction, and the reason a router rather than two registries is the point:
        // a `canvas-N` id is a live, resolvable id when `userClick` looks it up, so the caller has
        // to be told what a canvas accepts instead of being told the id is unknown.
        expect(await refusalFor(() => writer.executeTool('userClick', { selector: '#go', surfaceId: 'canvas-1' })))
            .toBe('userClick needs a browser surface with a CSS selector; "canvas-1" is a canvas surface — use userDraw to place a point or a path.');
        expect(await refusalFor(() => writer.executeTool('userType', { selector: '#field', surfaceId: 'canvas-1', text: 'hello' })))
            .toBe('userType needs a browser surface with a CSS selector; "canvas-1" is a canvas surface — use userDraw\'s "text" op to draw text on a canvas.');

        // ... and the "exactly one" rule is only checkable because ONE router resolves BOTH kinds:
        // a caller naming both fields has named two live surfaces. At the HARNESS door the answer
        // comes from the registered schema's `oneOf` (the shared `UserTypeParameters` in
        // ./types/index.ts), so it arrives as the schema's own sentence rather than the body's —
        // the body sentence is pinned at the two doors that enforce it themselves
        // (./tools/browser/instance-tools.test.ts:375-384 and ./tools/browser/user-alias.test.ts:273).
        expect(await refusalFor(() => writer.executeTool('userType', { browserId: 'browser-1', selector: '#field', surfaceId: 'canvas-1', text: 'hello' })))
            .toBe('$ must match exactly one of the allowed shapes (matched 2).');
        expect(await refusalFor(() => writer.executeTool('userClick', { selector: '#go' })))
            .toBe('$ must match exactly one of the allowed shapes (matched 0).');

        // The refusals cost nothing: neither registry gained or lost an instance, and the canvas
        // still holds the scene the earlier draw left on it.
        expect(await writer.executeTool('canvas', { action: 'list' })).toEqual({
            canvases: [
                {
                    background: '#ffffff',
                    height: 768,
                    id: 'canvas-1',
                    ops: 1,
                    revision: 1,
                    startedAt: expect.any(Number),
                    width: 1_024
                }
            ]
        });
        expect(await writer.executeTool('browser', { action: 'list' })).toEqual({
            instances: [
                {
                    id: 'browser-1',
                    startedAt: expect.any(Number),
                    title: 'Form',
                    url: 'https://example.com/form'
                }
            ]
        });
    });

    it('names the missing opt-in rather than a missing id when only one family is configured', async () => {
        // The canvas-only harness: `browser-1` is not an unknown id, it is a kind NOTHING on this
        // harness resolves, and the fix belongs to the configuration. This is the half of the
        // router that `harness.ts` builds — the router is created before either family registers,
        // so the sentence is available to whichever family got configured.
        const seam = createSeam();
        const writer = createWriter({ canvas: { render: seam.renderer } });

        expect(await refusalFor(() => writer.executeTool('userView', { surfaceId: 'browser-1' })))
            .toBe('browser surfaces are not configured on this harness; configure "browser" to use browser-1.');

        // The browser verbs are not registered at all here, which is the correct answer rather
        // than a router sentence: there is no browser machine to point at.
        expect(await refusalFor(() => writer.executeTool('userType', { selector: '#field', surfaceId: 'canvas-1', text: 'hi' })))
            .toBe('Tool "userType" is not registered in this harness.');

        // And the mirror image: a browser-only harness refuses a canvas id with the `canvas`
        // sentence, and it never grows a canvas row to answer it with.
        const browser = createBrowserSeam({ title: 'Form' });
        const only = createWriter({ browser: { launch: browser.launch } });

        expect(canvasRows(only)).toEqual([]);
        expect(await refusalFor(() => only.executeTool('screenshot', { browserId: 'browser-1' }))).not.toContain('not configured');
    });
});

// ---------------------------------------------------------------------------
// 3. Teardown (§8.6/§10.4): reset keeps the document, dispose closes it
// ---------------------------------------------------------------------------

describe('the canvas registry across reset and dispose', () => {
    it('keeps the live scene across `reset()`, because a conversation restart is not a closed document', async () => {
        const seam = createSeam();
        const writer = createWriter({ canvas: { render: seam.renderer } });

        expect(await writer.executeTool('canvas', { action: 'start' })).toEqual({
            background: '#ffffff',
            height: 768,
            id: 'canvas-1',
            ops: 0,
            revision: 0,
            width: 1_024
        });
        expect(await writer.executeTool('userDraw', { ops: [{ fill: '#f00', height: 4, type: 'rect', width: 3, x: 1, y: 2 }], surfaceId: 'canvas-1' })).toEqual({
            applied: 1,
            bounds: { height: 4, width: 3, x: 1, y: 2 },
            clipped: false,
            revision: 1,
            sceneOps: 1,
            surfaceId: 'canvas-1'
        });

        writer.reset();

        // The document survived: same id, same revision, same op count. A `reset()` that dropped
        // the scenes would strand the model on a surface it had just drawn on.
        expect(await writer.executeTool('canvas', { action: 'list' })).toEqual({
            canvases: [
                {
                    background: '#ffffff',
                    height: 768,
                    id: 'canvas-1',
                    ops: 1,
                    revision: 1,
                    startedAt: expect.any(Number),
                    width: 1_024
                }
            ]
        });

        // And the SAME id is still addressable by the drawing door — the toolset closure is built
        // once, so `reset()` cannot have swapped in a fresh registry.
        expect(await writer.executeTool('userDraw', { ops: [{ height: 2, type: 'rect', width: 2, x: 0, y: 0 }], surfaceId: 'canvas-1' })).toEqual({
            applied: 1,
            bounds: { height: 2, width: 2, x: 0, y: 0 },
            clipped: false,
            revision: 2,
            sceneOps: 2,
            surfaceId: 'canvas-1'
        });
    });

    it('clears the registry through the harness disposer, and refuses everything afterwards', async () => {
        const seam = createSeam();
        const writer = createWriter({ canvas: { render: seam.renderer } });

        await writer.executeTool('canvas', { action: 'start' });
        await writer.executeTool('userDraw', { ops: [{ height: 4, type: 'rect', width: 3, x: 1, y: 2 }], surfaceId: 'canvas-1' });

        // `dispose()` is synchronous at this door (types/index.ts:6652) and the canvas teardown is
        // DATA — the scenes are the only state — so the registry is empty the moment it returns.
        // (The browser family's Playwright closes are fire-and-forget; a canvas owes no process.)
        writer.dispose();

        expect(await writer.executeTool('canvas', { action: 'list' })).toEqual({ canvases: [] });

        // A disposed harness does not re-spawn canvases: the cap rule and the id rule both stop
        // mattering, and the sentence says so rather than letting `start` mint a ghost.
        expect(await refusalFor(() => writer.executeTool('canvas', { action: 'start' }))).toBe(
            'canvas cannot start an instance: this harness is disposed, and a disposed harness does not re-spawn canvases.'
        );

        // An id op gets the disposed form of the unknown-id sentence — the plain one would promise
        // that `action "start"` opens one.
        expect(await refusalFor(() => writer.executeTool('userDraw', { ops: [{ height: 4, type: 'rect', width: 3, x: 1, y: 2 }], surfaceId: 'canvas-1' }))).toBe(
            'canvas has no live instance "canvas-1": this harness is disposed, and a disposed harness does not re-spawn canvases.'
        );

        // The look door too, and through the SAME resolution (review finding F5). It used to read
        // `canvas list()` before rendering, which answered an id the disposed harness once issued
        // with the plain unknown-id sentence — a remedy (`action "start"`) that cannot work here.
        // Going through the registry's queued `render` means `requireEntry` decides, and it knows
        // this harness is disposed.
        expect(await refusalFor(() => writer.executeTool('userView', { surfaceId: 'canvas-1' }))).toBe(
            'canvas has no live instance "canvas-1": this harness is disposed, and a disposed harness does not re-spawn canvases.'
        );

        // Nothing was ever rendered in this test, so the seam was never opened — and `dispose()`
        // does not invent a session to close. The close-once rule is pinned in the next test.
        expect(seam.closes()).toBe(0);
    });

    it('closes the render session it opened, once, and never renders on a drawing call', async () => {
        // §7.5/D8 at the harness door: `canvas` and `userDraw` are pure data and must never load
        // the rasterizer — only the look door may. The seam counts requests, so an accidental
        // render inside `start` or a draw is visible here rather than in a Chromium profile.
        const seam = createSeam();
        const writer = createWriter({ canvas: { render: seam.renderer } });

        await writer.executeTool('canvas', { action: 'start' });
        await writer.executeTool('userDraw', { ops: [{ height: 4, type: 'rect', width: 3, x: 1, y: 2 }], surfaceId: 'canvas-1' });
        await writer.executeTool('canvas', { action: 'list' });

        expect(seam.requests).toEqual([]);

        expect(await writer.executeTool('userView', { surfaceId: 'canvas-1' })).toEqual({
            content: { height: 768, revision: 1, surfaceId: 'canvas-1', width: 1_024 },
            __toolMedia: [SHOT]
        });

        expect(seam.requests).toHaveLength(1);
        expect(seam.captures()).toBe(1);
        expect(seam.closes()).toBe(1);

        await writer.dispose();
        expect(seam.closes()).toBe(1);
    });
});

// ---------------------------------------------------------------------------
// 4. The snapshot stays canvas-free (D6/§10.5)
// ---------------------------------------------------------------------------

describe('the snapshot and the canvas', () => {
    it('carries no canvas state, and a restored harness starts with an empty registry', async () => {
        const seam = createSeam();
        const writer = createWriter({ canvas: { render: seam.renderer } });

        await writer.executeTool('canvas', { action: 'start' });
        await writer.executeTool('userDraw', { ops: [{ height: 4, type: 'rect', width: 3, x: 1, y: 2 }], surfaceId: 'canvas-1' });

        const snapshot = writer.snapshot();

        // No field of the snapshot names a canvas, a surface, or a scene. This is D6: a session
        // that survives a restart re-opens its document through `canvas action "start"`, and the
        // transcript's `canvas-N` ids are then unknown ids — the honest outcome, because a restored
        // scene would be a document nobody can see (its image lived in the media store).
        expect(Object.keys(snapshot).sort()).toEqual(['agents', 'createdToolCount', 'createdTools', 'discovery', 'records', 'version']);
        expect(JSON.stringify(snapshot)).not.toContain('canvas-1');

        // Restoring into a second, configured harness: the rows are there, the registry is empty,
        // and the id quoted from the old transcript earns the plain unknown-id sentence (the
        // harness is live, so `action "start"` really does open one).
        const next = createWriter({ canvas: { render: createSeam().renderer } });

        next.restore(snapshot);

        expect(canvasRows(next)).toEqual([...CANVAS_ROWS]);
        expect(await next.executeTool('canvas', { action: 'list' })).toEqual({ canvases: [] });
        expect(await refusalFor(() => next.executeTool('userDraw', { ops: [{ height: 4, type: 'rect', width: 3, x: 1, y: 2 }], surfaceId: 'canvas-1' }))).toBe(
            'canvas has no live instance "canvas-1"; action "start" opens one, action "list" reports the live ids.'
        );
        expect(await refusalFor(() => next.executeTool('userView', { surfaceId: 'canvas-1' }))).toBe(
            'canvas has no live instance "canvas-1"; action "start" opens one, action "list" reports the live ids.'
        );

        // A fresh id is still available: the counter is per-harness, and the restored harness is a
        // new document owner rather than a continuation of the old one.
        expect(await next.executeTool('canvas', { action: 'start' })).toEqual({
            background: '#ffffff',
            height: 768,
            id: 'canvas-1',
            ops: 0,
            revision: 0,
            width: 1_024
        });
    });
});

// ---------------------------------------------------------------------------
// 5. The runtime closures (§10.2/§10.6)
// ---------------------------------------------------------------------------

describe('the runtime closures', () => {
    it('refuses by name when the harness has no `canvas` opt-in, exactly like `screenshot`', () => {
        const browser = createBrowserSeam({ title: 'Form' });
        const writer = createWriter({ browser: { launch: browser.launch } });

        // These are the bodies the compiled `./tools/runtime/{canvas,userDraw,userView}.tool.ts`
        // entries dispatch into. The entries themselves are pinned elsewhere
        // (./tools/runtime/canvasEntries.test.ts); what is pinned here is that the HARNESS half
        // says which opt-in is missing instead of reaching for a registry that was never built.
        //
        // The refusals are SYNCHRONOUS throws (./harness.ts:4978-5008, the same shape as the
        // `screenshot` closure above): a lane-worker frame that forwards `runtime.canvas` to a
        // harness without the opt-in fails at the call, not a tick later.
        expect(() => writer.runtime.canvas({ parameters: { action: 'list' }, signal: undefined } as never)).toThrow(
            'canvas is not configured for this harness (no `canvas` opt-in).'
        );
        expect(() => writer.runtime.userDraw({ parameters: { ops: [], surfaceId: 'canvas-1' } } as never)).toThrow(
            'userDraw is not configured for this harness (no `canvas` opt-in).'
        );
        expect(() => writer.runtime.userView({ parameters: { surfaceId: 'canvas-1' } } as never)).toThrow(
            'userView is not configured for this harness (no `canvas` opt-in).'
        );
    });

    it('runs the family through the closures when it is configured', async () => {
        // The same closures, on a harness that opted in: an id minted through the runtime closure
        // is the id a row acts on, which is the "one registry, three doors" claim seen from the
        // standalone-entries side (`harness.runtime.*` is what an editable source entry may touch).
        const seam = createSeam();
        const writer = createWriter({ canvas: { render: seam.renderer } });

        expect(await writer.runtime.canvas({ parameters: { action: 'start' }, signal: undefined } as never)).toEqual({
            background: '#ffffff',
            height: 768,
            id: 'canvas-1',
            ops: 0,
            revision: 0,
            width: 1_024
        });

        expect(await writer.executeTool('userDraw', { ops: [{ height: 4, type: 'rect', width: 3, x: 1, y: 2 }], surfaceId: 'canvas-1' })).toEqual({
            applied: 1,
            bounds: { height: 4, width: 3, x: 1, y: 2 },
            clipped: false,
            revision: 1,
            sceneOps: 1,
            surfaceId: 'canvas-1'
        });

        expect(await writer.runtime.canvas({ parameters: { action: 'list' }, signal: undefined } as never)).toEqual({
            canvases: [
                {
                    background: '#ffffff',
                    height: 768,
                    id: 'canvas-1',
                    ops: 1,
                    revision: 1,
                    startedAt: expect.any(Number),
                    width: 1_024
                }
            ]
        });
    });
});

// ---------------------------------------------------------------------------
// 6. `userView` media through a model turn (§7.3, §11)
// ---------------------------------------------------------------------------

describe('userView through the loop', () => {
    it('renders through the seam, commits the attachment, and keeps the bytes out of the events', async () => {
        const seen: HarnessStreamRequest[] = [];
        const seam = createSeam();
        const events: HarnessEvent[] = [];
        const brain = agent({
            model: 'm',
            stream: scripted(
                [
                    // One `toolRequest` for the family: the activation is ONE capability, so the
                    // report card that turns `userDraw`/`userView` on is the same card that turned
                    // `canvas` on.
                    callTurn([{ args: '{"names":["canvas","userDraw","userView"]}', id: 'c1', name: 'toolRequest' }]),
                    callTurn([{ args: '{"action":"start"}', id: 'c2', name: 'canvas' }]),
                    callTurn([{ args: '{"ops":[{"height":40,"type":"rect","width":60,"x":10,"y":10}],"surfaceId":"canvas-1"}', id: 'c3', name: 'userDraw' }]),
                    callTurn([{ args: '{"surfaceId":"canvas-1"}', id: 'c4', name: 'userView' }]),
                    finalTurn('looked')
                ],
                seen
            )
        });

        const writer = harness({
            agents: { writer: brain },
            presets: false,
            canvas: { render: seam.renderer },
            report: { progress: (event) => { events.push(event); } }
        });

        await writer('draw a box and look at it');

        // The family is ONE capability to the model too: one `toolRequest` enabled all three rows,
        // and the next request declares all three (the filter keeps the pin exact for the family
        // without re-pinning the always-on control rows, which ./harness.discovery.test.ts owns).
        expect(writer.discoveredTools).toEqual([...CANVAS_ROWS]);
        expect(declaredNames(seen[seen.length - 1]).filter((name) => (CANVAS_ROWS as readonly string[]).includes(name))).toEqual([...CANVAS_ROWS]);

        // The committed transcript entry: the STATE IDENTITY as text (which revision, at what size)
        // and the bytes as an attachment. A summary of the image is deliberately absent — §11's
        // rule for a media result, the same one `screenshot` follows.
        const committed = toolMessages(brain.messages).find((message) => message.name === 'userView')!;

        expect(withoutIds({ ...committed, attachments: undefined })).toEqual({
            content: '{"surfaceId":"canvas-1","revision":1,"width":1024,"height":768}',
            name: 'userView',
            role: 'tool',
            toolCallId: 'c4'
        });
        expect(withoutIds(committed.attachments)).toEqual([SHOT]);

        // The scene the rasterizer was handed is the COMMITTED scene at the revision the text
        // reports: 1 op, revision 1, on the 1024 x 768 document, and no region (a full-canvas look
        // — §7.4's region ladder only narrows when the caller asks for a region). A render that
        // raced a draw would show up as a revision mismatch between the text and the image.
        //
        // `signal` is the per-call AbortSignal the loop mints, so its IDENTITY is not a known
        // value; everything else in the request is pinned exactly, unset style fields included
        // (the scene stores the op as given, without inventing defaults).
        expect(seam.requests).toEqual([
            {
                region: undefined,
                scene: {
                    background: '#ffffff',
                    height: 768,
                    ops: [{ height: 40, type: 'rect', width: 60, x: 10, y: 10 }],
                    revision: 1,
                    version: 1,
                    width: 1_024
                },
                signal: expect.any(AbortSignal),
                timeoutMs: 30_000
            }
        ]);

        // A progress consumer gets descriptors, never bytes: identity, name, mime, size. The
        // transport is the media store, and no REST/SSE payload here pays for base64.
        const results = events.filter((event) => event.type === 'tool_result') as Extract<HarnessEvent, { type: 'tool_result' }>[];
        const shot = results.find((event) => event.name === 'userView');

        expect(shot).toBeDefined();
        expect(shot?.outcome).toBe('completed');
        expect(shot?.isError).toBe(false);
        expect(shot?.media).toEqual([{ id: 'shot-1', kind: 'image', name: 'canvas-1.png', mime: 'image/png', size: 12 }]);
        expect(shot?.content).toBe('{"surfaceId":"canvas-1","revision":1,"width":1024,"height":768}');
        expect(JSON.stringify(shot)).not.toContain(PNG_DATA);

        // The base64 exists exactly once in the whole harness session: the transcript entry above.
        // The provider-side leg — the bytes becoming image content on the wire — is pinned for the
        // media path in ./harness.browser.test.ts (R4), and `userView` reuses that path rather than
        // adding a canvas-specific one (§7.4), so a second implementation here would show up as a
        // second copy of the bytes.
        expect(JSON.stringify(withoutIds(brain.messages))).toContain(PNG_DATA);
    });
});
