// THE `surfaceId` ALIAS on the two interaction tools — `userClick` and `userType` (the
// 2026-11-30 canvas-tool spec §5.4, task T10).
//
// WHAT THIS FILE PINS, AND WHAT ./instance-tools.test.ts ALREADY PINS
// -------------------------------------------------------------------
// ./instance-tools.test.ts is the pre-alias contract: the per-argument sentences, the result
// shapes, the defaults that reach the handle, the shared id space, and the teardown. Those runs are
// the BACKWARD-COMPATIBILITY evidence for this change — a `browserId` call must still produce every
// one of them — so this file does not restate them. What belongs here is the new axis only:
//
//   1. the alias path — `surfaceId` naming a browser instance reaches the SAME registry, fills the
//      SAME options, and returns a result that still says `browserId` (no new required field);
//   2. the exactly-one rule from both doors — the validator's `oneOf` sentence (pinned in
//      ./instance-tools.test.ts section 2) and the body's own sentence (section 2 here);
//   3. the capability refusals, one exact sentence per verb, each naming the kind, the id, and the
//      tool that owns the job (§6.4): a canvas id goes to `userDraw`, and `userType` specifically to
//      `userDraw`'s `text` op;
//   4. the standalone posture — a factory built WITHOUT a router accepts only a `browser-N` and says
//      the router is what is missing (§5.4);
//   5. that `createBrowserToolset` actually threads the router into both factories, since a toolset
//      that dropped it would keep every `browserId` pin green and still refuse `canvas-1` with the
//      wrong sentence;
//   6. that the zero-import entries and the configured metadata AGREE (§11.5): the scanner and the
//      standalone posture read the entry, the model reads the configured copy.
//
// WHY THE ROUTER IS FAKED, AND WHY IT IS `import type` ONLY
// ---------------------------------------------------------
// `../surface/router.ts` is another worker's module in this pass, and the brief keeps these browser
// suites free of a RUN-TIME dependency on it, so every router here is a hand-built object cast to
// `SurfaceRouter` and the import is `import type` (erased at transform time). The router's own
// sentences are pinned in ../surface/router.test.ts; what this file pins is that the two verbs hand
// those sentences through unchanged and add only their capability refusals. The end-to-end pair
// (`harness({ browser: true, canvas: true })`, one real router, a `canvas-1` id refused by
// `userClick`) belongs to ../../harness.canvas.test.ts, which is T11's file.
//
// Run: `yarn vitest run src/engine/tools/browser/user-alias.test.ts`

import { describe, expect, it } from 'vitest';
import { USER_CLICK_METADATA, USER_TYPE_METADATA, createBrowserToolset, createUserClickTool, createUserTypeTool } from './index';
import { metadata as STATIC_USER_CLICK } from '../runtime/userClick.tool';
import { metadata as STATIC_USER_TYPE } from '../runtime/userType.tool';
import { HarnessError } from '../../util';
import type { BrowserInstanceHandle, BrowserInstanceRegistry, SurfaceCapabilities } from '../../types';
import type { SurfaceEntry, SurfaceRouter } from '../surface/router';

// The id grammar as a LITERAL: ../surface/router.ts owns the exported constant (§6.2) and the two
// zero-import entries repeat the same string in their schemas, so pinning the literal here is what
// holds all three copies together without importing any of them at run time.
const SURFACE_ID_LITERAL = '^(browser|canvas|game)-[0-9]+$';

// ---------------------------------------------------------------------------
// The fakes
// ---------------------------------------------------------------------------

// The smallest handle that answers the two verbs. The page facts are constants so a result can be
// asserted whole, and the `calls` log is the evidence of WHICH registry and WHICH resolved id the
// tool used.
const createFakeHandle = () => {
    const calls: Array<{ op: 'click' | 'type'; options: Record<string, unknown> }> = [];

    const verb = async (op: 'click' | 'type', options: Record<string, unknown>): Promise<void> => {
        calls.push({ op, options });
    };

    const handle: BrowserInstanceHandle = {
        navigate: (options) => verb('click', options as unknown as Record<string, unknown>),
        click: (options) => verb('click', options as unknown as Record<string, unknown>),
        type: (options) => verb('type', options as unknown as Record<string, unknown>),
        settle: async () => undefined,
        measure: async () => ({ width: 1_280, height: 720 }),
        capture: async () => ({ data: new Uint8Array(12), mime: 'image/png' }),
        url: () => 'https://example.com/page',
        title: async () => 'Page',
        close: async () => undefined,
        onDisconnect: () => undefined
    };

    return { handle, calls };
};

// One toolset on the documented `launch` seam, with the router threaded in when the caller has one.
// The instance is started through the `browser` tool, so the id under test is one this harness
// really issued rather than one the test invented.
const createTools = (surfaces?: SurfaceRouter) => {
    const fake = createFakeHandle();

    const toolset = createBrowserToolset(
        { launch: async (): Promise<BrowserInstanceHandle> => fake.handle },
        surfaces === undefined ? {} : { surfaces }
    );

    return { toolset, fake };
};

const startInstance = async (toolset: ReturnType<typeof createTools>['toolset']): Promise<void> => {
    await toolset.browser({ action: 'start' });
};

// The capability rows of the §6.4 table, spelled out as data rather than imported from the router
// for the same run-time reason as its types.
const BROWSER_CAPS: SurfaceCapabilities = { pointer: 'selector', keyboard: true, draw: false, view: true };
const CANVAS_CAPS: SurfaceCapabilities = { pointer: 'coordinates', keyboard: false, draw: true, view: true };

// A router over fixed entries: `resolve` answers a known id or throws the router's own shape
// sentence, which is what makes the pass-through claim testable without the real module.
const createFakeRouter = (entries: Record<string, SurfaceEntry>): SurfaceRouter =>
    ({
        register: (): void => undefined,
        configured: (): boolean => true,
        resolve: (id: string): SurfaceEntry => {
            const entry = entries[id];

            if (entry === undefined) {
                throw new HarnessError(`a surface id must look like "browser-1", "canvas-1" or "game-1"; got "${id}".`);
            }

            return entry;
        }
    }) as SurfaceRouter;

// The posture `harness.ts` will build (§10.3): the browser registry under every live `browser-N` id
// — `resolve` checks no liveness, §6.3 — plus one canvas entry and one reserved game entry.
const configuredRouter = (instances: BrowserInstanceRegistry): SurfaceRouter =>
    createFakeRouter({
        'browser-1': { id: 'browser-1', kind: 'browser', capabilities: BROWSER_CAPS, browser: instances },
        'browser-9': { id: 'browser-9', kind: 'browser', capabilities: BROWSER_CAPS, browser: instances },
        'canvas-1': { id: 'canvas-1', kind: 'canvas', capabilities: CANVAS_CAPS },
        // A host-built router MAY hand back a game entry; this package's own one refuses earlier
        // (§6.3), and the verb still owes the reserved sentence rather than a browser-flavoured one.
        'game-1': { id: 'game-1', kind: 'game', capabilities: { pointer: 'both', keyboard: true, draw: false, view: true } }
    });

// Reads the rejection message, so a refusal table asserts as ONE exact object.
const messageOf = async (run: Promise<unknown>): Promise<string> =>
    await run.then(
        () => {
            throw new Error('expected the call to fail');
        },
        (error: unknown) => (error as Error).message
    );

const messagesFor = async (run: (index: number) => Promise<unknown>, cases: readonly string[]): Promise<Record<string, string>> => {
    const settled = cases.map((label, index) => [label, messageOf(run(index))] as const);
    const answers: Record<string, string> = {};

    for (const [label, message] of settled) answers[label] = await message;

    return answers;
};

// ---------------------------------------------------------------------------
// 1. The alias reaches the same registry with the same options
// ---------------------------------------------------------------------------

describe('the `surfaceId` alias', () => {
    it('clicks and types through the router entry, and the result still says `browserId`', async () => {
        const { toolset, fake } = createTools();

        await startInstance(toolset);

        // A configured router: the alias is a second SPELLING of the same id, not a second id space.
        const surfaces = configuredRouter(toolset.instances);

        const click = await createUserClickTool({ instances: toolset.instances, surfaces })({ surfaceId: 'browser-1', selector: '#go' });
        const type = await createUserTypeTool({ instances: toolset.instances, surfaces })({ surfaceId: 'browser-1', selector: '#field', text: 'hello' });

        // The 1.x result contract: `browserId` is still the reported field, and NO new required
        // field appeared (§5.4). A whole-object assertion is the only way to pin that.
        expect(click).toEqual({ browserId: 'browser-1', clicked: true, url: 'https://example.com/page', title: 'Page' });
        expect(type).toEqual({ browserId: 'browser-1', typed: true, url: 'https://example.com/page', title: 'Page' });

        // The options that reached the handle are the tool's own defaults, unchanged by the alias:
        // the id is the only thing the alias may move, and the registry consumes it before the handle
        // sees a verb (`instances.click({ id, … })` gates the lookup, then hands the page a
        // selector — ./instances.ts). Which ID was chosen is pinned by the result above and by the
        // registry-input assertion further down this file.
        expect(fake.calls).toEqual([
            { op: 'click', options: { selector: '#go', button: 'left', doubleClick: false, timeoutMs: 30_000 } },
            { op: 'type', options: { selector: '#field', text: 'hello', pressEnter: false, timeoutMs: 30_000 } }
        ]);
    });

    it('is indistinguishable from `browserId` at the handle, for both verbs', async () => {
        const byId = createTools();

        await startInstance(byId.toolset);

        await byId.toolset.userClick({ browserId: 'browser-1', selector: '#go' });
        await byId.toolset.userType({ browserId: 'browser-1', selector: '#q', text: 'x' });

        const byAlias = createTools();

        await startInstance(byAlias.toolset);

        const aliasedClick = await byAlias.toolset.userClick({ surfaceId: 'browser-1', selector: '#go' });
        const aliasedType = await byAlias.toolset.userType({ surfaceId: 'browser-1', selector: '#q', text: 'x' });

        // Byte-identical payloads on both spellings, and identical results: the id the registry leg
        // receives is `browser-1` either way, because the resolved leg never learns which key the
        // caller used (§5.4's backward-compatibility claim, asserted rather than argued).
        expect(byAlias.fake.calls).toEqual(byId.fake.calls);
        expect(byAlias.fake.calls).toEqual([
            { op: 'click', options: { selector: '#go', button: 'left', doubleClick: false, timeoutMs: 30_000 } },
            { op: 'type', options: { selector: '#q', text: 'x', pressEnter: false, timeoutMs: 30_000 } }
        ]);
        expect(aliasedClick).toEqual(await byId.toolset.userClick({ browserId: 'browser-1', selector: '#go' }));
        expect(aliasedType).toEqual({ browserId: 'browser-1', typed: true, url: 'https://example.com/page', title: 'Page' });
    });

    it('prefers the registry the router entry carries, so one harness cannot have two id spaces', async () => {
        // A registry whose answers are unmistakable, wired as the ENTRY's registry while the tool was
        // built with a different one. Had the tool kept using its own, the marker below could never
        // appear and its handle would show the call instead.
        const seen: Array<{ id: string; selector: string }> = [];
        const shared = {
            click: async (input: { id: string; selector: string }) => {
                seen.push({ id: input.id, selector: input.selector });

                return { browserId: input.id, clicked: true as const, url: 'https://example.com/shared', title: 'Shared registry' };
            },
            type: async (input: { id: string }) => ({ browserId: input.id, typed: true as const, url: '', title: '' })
        } as unknown as BrowserInstanceRegistry;

        const surfaces = createFakeRouter({ 'browser-1': { id: 'browser-1', kind: 'browser', capabilities: BROWSER_CAPS, browser: shared } });
        const own = createTools();

        const result = await createUserClickTool({ instances: own.toolset.instances, surfaces })({ surfaceId: 'browser-1', selector: '#go' });

        expect(result).toEqual({ browserId: 'browser-1', clicked: true, url: 'https://example.com/shared', title: 'Shared registry' });
        expect(seen).toEqual([{ id: 'browser-1', selector: '#go' }]);
        expect(own.fake.calls).toEqual([]);
    });

    it('falls back to the tool\'s own registry when a host-built entry carries none', async () => {
        // `SurfaceEntry.browser` is optional by contract (§6.2): a well-shaped `browser-1` must not
        // be refused because of the shape of someone else's entry.
        const surfaces = createFakeRouter({ 'browser-1': { id: 'browser-1', kind: 'browser', capabilities: BROWSER_CAPS } });
        const { toolset, fake } = createTools(surfaces);

        await startInstance(toolset);

        expect(await toolset.userClick({ surfaceId: 'browser-1', selector: '#go' })).toEqual({
            browserId: 'browser-1',
            clicked: true,
            url: 'https://example.com/page',
            title: 'Page'
        });
        expect(fake.calls.map((call) => call.op)).toEqual(['click']);
    });
});

// ---------------------------------------------------------------------------
// 2. Exactly one id, from the body's door as well as the schema's
// ---------------------------------------------------------------------------

describe('exactly one id', () => {
    it('refuses both spellings, neither spelling, and a malformed alias, one exact sentence each', async () => {
        const { toolset } = createTools();

        await startInstance(toolset);

        const clickRows = [
            ['both ids', { browserId: 'browser-1', surfaceId: 'browser-1', selector: '#go' }],
            ['neither id', { selector: '#go' }],
            ['malformed surfaceId', { surfaceId: 'page-1', selector: '#go' }],
            ['surfaceId not a string', { surfaceId: 1, selector: '#go' }]
        ] as const;

        // `as never` on every row: these are arguments the SCHEMA would have refused too (a number
        // where an id belongs), and the direct `Tool` door is the point — the same convention
        // ./instance-tools.test.ts section 3 uses.
        expect(await messagesFor((index) => toolset.userClick(clickRows[index]![1] as never), clickRows.map(([label]) => label))).toEqual({
            'both ids': 'userClick acts on one surface: pass exactly one of "browserId" or "surfaceId".',
            // The pre-alias sentence, byte-for-byte: an omitted id is still heard as an omitted
            // `browserId`, so the remedy a model already knows did not change.
            'neither id': 'userClick "browserId" needs an instance id like "browser-1"; the browser tool\'s action "list" reports the live ids.',
            'malformed surfaceId': 'userClick "surfaceId" must name a surface of a kind this harness can act on, like "browser-1", "canvas-1", or "game-1".',
            'surfaceId not a string': 'userClick "surfaceId" must name a surface of a kind this harness can act on, like "browser-1", "canvas-1", or "game-1".'
        });

        const typeRows = [
            ['both ids', { browserId: 'browser-1', surfaceId: 'canvas-1', selector: '#q', text: 'x' }],
            ['neither id', { selector: '#q', text: 'x' }],
            ['malformed surfaceId', { surfaceId: 'canvas_1', selector: '#q', text: 'x' }]
        ] as const;

        expect(await messagesFor((index) => toolset.userType(typeRows[index]![1] as never), typeRows.map(([label]) => label))).toEqual({
            'both ids': 'userType acts on one surface: pass exactly one of "browserId" or "surfaceId".',
            'neither id': 'userType "browserId" needs an instance id like "browser-1"; the browser tool\'s action "list" reports the live ids.',
            'malformed surfaceId': 'userType "surfaceId" must name a surface of a kind this harness can act on, like "browser-1", "canvas-1", or "game-1".'
        });

        // A `text` mistake still outranks the id decision, exactly as before the alias: an argument
        // error must not queue behind a surface lookup. (`as never`: a number is not a `text`.)
        expect(await messageOf(toolset.userType({ surfaceId: 'canvas_1', selector: '#q', text: 42 } as never))).toBe('userType "text" must be a string.');
    });

    it('leaves a dead instance to the registry\'s own sentence, whichever spelling named it', async () => {
        const { toolset } = createTools();

        await startInstance(toolset);

        const surfaces = configuredRouter(toolset.instances);
        const click = createUserClickTool({ instances: toolset.instances, surfaces });

        // The entry exists; the instance does not. The router checks no liveness (§6.3), so this stays
        // the registry's unknown-id sentence — the one `browserId` has always produced.
        expect(await messageOf(click({ surfaceId: 'browser-9', selector: '#go' }))).toBe(
            'userClick needs a live browser instance: "browser-9" is not one, and the browser tool\'s action "list" reports the live ids.'
        );
    });
});

// ---------------------------------------------------------------------------
// 3. The cross-surface refusals (§6.4)
// ---------------------------------------------------------------------------

describe('a surface of another kind', () => {
    it('refuses a canvas id and names the tool that owns the job', async () => {
        const { toolset } = createTools();

        await startInstance(toolset);

        const surfaces = configuredRouter(toolset.instances);
        const click = createUserClickTool({ instances: toolset.instances, surfaces });
        const type = createUserTypeTool({ instances: toolset.instances, surfaces });

        expect(
            await messagesFor(
                (index) => (index === 0 ? click({ surfaceId: 'canvas-1', selector: '#go' }) : type({ surfaceId: 'canvas-1', selector: '#q', text: 'x' })),
                ['click', 'type']
            )
        ).toEqual({
            click: 'userClick needs a browser surface with a CSS selector; "canvas-1" is a canvas surface — use userDraw to place a point or a path.',
            // `userType` is the verb whose canvas answer is an OP, so its sentence names the op.
            type: 'userType needs a browser surface with a CSS selector; "canvas-1" is a canvas surface — use userDraw\'s "text" op to draw text on a canvas.'
        });
    });

    it('hands the router\'s own sentence through untouched for an id it refuses', async () => {
        const { toolset } = createTools();

        await startInstance(toolset);

        // An id the router does not know at all (this fake stands in for the unconfigured-kind and
        // malformed-id sentences, §6.3): the tool adds NOTHING on top of the router's words, because
        // two sentences about one id are two stories.
        const surfaces = createFakeRouter({});

        expect(await messageOf(createUserClickTool({ instances: toolset.instances, surfaces })({ surfaceId: 'canvas-7', selector: '#go' }))).toBe(
            'a surface id must look like "browser-1", "canvas-1" or "game-1"; got "canvas-7".'
        );
    });

    it('refuses a host-surfaced game entry as reserved, not as a browser that lacks something', async () => {
        const probe = createTools();

        await startInstance(probe.toolset);

        const { toolset } = createTools(configuredRouter(probe.toolset.instances));

        await startInstance(toolset);

        // `game-1` is in the pattern and reserved in the table. A host's router that RETURNS the
        // entry instead of throwing still gets the reserved sentence — not a capability sentence that
        // would describe a game surface as if it were a browser.
        expect(await messageOf(toolset.userClick({ surfaceId: 'game-1', selector: '#go' }))).toBe(
            'userClick acts on a browser surface; "game-1" is a game surface, which is reserved and not implemented yet.'
        );
    });

    it('refuses on the capability, not on the kind string, when an entry lacks what the verb needs', async () => {
        // A browser-kind entry declaring a coordinate pointer and no keyboard: `userClick` needs the
        // selector, `userType` needs the keystrokes, and each sentence says what the surface DOES take.
        const surfaces = createFakeRouter({
            'browser-1': {
                id: 'browser-1',
                kind: 'browser',
                capabilities: { pointer: 'coordinates', keyboard: false, draw: true, view: true },
                browser: {} as BrowserInstanceRegistry
            }
        });
        const { toolset, fake } = createTools(surfaces);

        await startInstance(toolset);

        expect(
            await messagesFor(
                (index) =>
                    index === 0
                        ? toolset.userClick({ surfaceId: 'browser-1', selector: '#go' })
                        : toolset.userType({ surfaceId: 'browser-1', selector: '#q', text: 'x' }),
                ['click', 'type']
            )
        ).toEqual({
            click: 'userClick needs a surface whose pointer is a CSS selector; "browser-1" takes x/y coordinates.',
            type: 'userType needs a surface that takes keystrokes; "browser-1" takes none.'
        });

        // The refusal happened before the handle was touched: a capability miss costs no navigation.
        expect(fake.calls).toEqual([]);
    });

    it('accepts a `both` pointer, because the capability check is inclusive rather than a string compare', async () => {
        const surfaces = createFakeRouter({
            'browser-1': { id: 'browser-1', kind: 'browser', capabilities: { pointer: 'both', keyboard: true, draw: false, view: true } }
        });
        const { toolset, fake } = createTools(surfaces);

        await startInstance(toolset);

        expect(await toolset.userClick({ surfaceId: 'browser-1', selector: '#go' })).toEqual({
            browserId: 'browser-1',
            clicked: true,
            url: 'https://example.com/page',
            title: 'Page'
        });
        expect(fake.calls.map((call) => call.op)).toEqual(['click']);
    });
});

// ---------------------------------------------------------------------------
// 4. The standalone posture: a factory built without a router
// ---------------------------------------------------------------------------

describe('a factory built without a router', () => {
    it('accepts a `browser-N` alias and refuses every other kind naming the missing router', async () => {
        const { toolset, fake } = createTools();

        await startInstance(toolset);

        expect(await toolset.userClick({ surfaceId: 'browser-1', selector: '#go' })).toEqual({
            browserId: 'browser-1',
            clicked: true,
            url: 'https://example.com/page',
            title: 'Page'
        });

        const rows = [
            ['userClick canvas', toolset.userClick({ surfaceId: 'canvas-1', selector: '#go' })],
            ['userType canvas', toolset.userType({ surfaceId: 'canvas-1', selector: '#q', text: 'x' })],
            ['userClick game', toolset.userClick({ surfaceId: 'game-1', selector: '#go' })]
        ] as const;

        expect(await messagesFor((index) => rows[index]![1], rows.map(([label]) => label))).toEqual({
            'userClick canvas':
                'userClick was built without a surface router, so "surfaceId" can only name a browser instance like "browser-1"; "canvas-1" needs the harness that configures the other surface kinds.',
            'userType canvas':
                'userType was built without a surface router, so "surfaceId" can only name a browser instance like "browser-1"; "canvas-1" needs the harness that configures the other surface kinds.',
            'userClick game':
                'userClick was built without a surface router, so "surfaceId" can only name a browser instance like "browser-1"; "game-1" needs the harness that configures the other surface kinds.'
        });

        // The one accepted call is the browser leg; the refusals never reached the handle.
        expect(fake.calls.map((call) => call.op)).toEqual(['click']);
    });
});

// ---------------------------------------------------------------------------
// 5. The toolset threads the router into BOTH factories
// ---------------------------------------------------------------------------

describe('the toolset wiring', () => {
    it('passes `surfaces` to `userClick` and `userType`, so a canvas id gets the capability sentence', async () => {
        const probe = createTools();

        await startInstance(probe.toolset);

        const surfaces = configuredRouter(probe.toolset.instances);
        const { toolset } = createTools(surfaces);

        await startInstance(toolset);

        // Built WITH the router: the refusal is the capability sentence, i.e. the tool reached a
        // router and asked it. Built without one, the same call gives the standalone sentence — the
        // pair is what proves the option is threaded rather than merely accepted.
        expect(await messageOf(toolset.userClick({ surfaceId: 'canvas-1', selector: '#go' }))).toBe(
            'userClick needs a browser surface with a CSS selector; "canvas-1" is a canvas surface — use userDraw to place a point or a path.'
        );
        expect(await messageOf(toolset.userType({ surfaceId: 'canvas-1', selector: '#q', text: 'x' }))).toBe(
            'userType needs a browser surface with a CSS selector; "canvas-1" is a canvas surface — use userDraw\'s "text" op to draw text on a canvas.'
        );
        expect(await messageOf(probe.toolset.userClick({ surfaceId: 'canvas-1', selector: '#go' }))).toBe(
            'userClick was built without a surface router, so "surfaceId" can only name a browser instance like "browser-1"; "canvas-1" needs the harness that configures the other surface kinds.'
        );

        // And `surfaceId: "browser-1"` works through the toolset too, so T11's harness test inherits
        // the toolset leg instead of re-proving it.
        expect(await toolset.userClick({ surfaceId: 'browser-1', selector: '#go' })).toEqual({
            browserId: 'browser-1',
            clicked: true,
            url: 'https://example.com/page',
            title: 'Page'
        });
    });
});

// ---------------------------------------------------------------------------
// 6. The declared surface: static and configured copies agree (§11.5)
// ---------------------------------------------------------------------------

describe('the declared surface', () => {
    it('declares the alias identically in the zero-import entry and the configured metadata', () => {
        // The scanner and the standalone posture read the ENTRY; the model reads the CONFIGURED
        // copy. A whole-object comparison on `parameters` is the assertion that catches one copy
        // growing a key the other does not have.
        expect(STATIC_USER_CLICK.parameters).toEqual(USER_CLICK_METADATA.parameters);
        expect(STATIC_USER_TYPE.parameters).toEqual(USER_TYPE_METADATA.parameters);
        expect(STATIC_USER_CLICK.description).toBe(USER_CLICK_METADATA.description);
        expect(STATIC_USER_TYPE.description).toBe(USER_TYPE_METADATA.description);
        expect(STATIC_USER_CLICK.tags).toEqual([...USER_CLICK_METADATA.tags]);
        expect(STATIC_USER_TYPE.tags).toEqual([...USER_TYPE_METADATA.tags]);
        expect([STATIC_USER_CLICK.name, STATIC_USER_TYPE.name]).toEqual(['userClick', 'userType']);
        expect([STATIC_USER_CLICK.visibility, STATIC_USER_TYPE.visibility]).toEqual(['searchable', 'searchable']);
    });

    it('declares both id properties, keeps `additionalProperties: false`, and holds the exactly-one rule', () => {
        for (const [name, metadata] of [
            ['userClick', USER_CLICK_METADATA],
            ['userType', USER_TYPE_METADATA]
        ] as const) {
            const schema = metadata.parameters as Record<string, unknown>;
            const properties = schema.properties as Record<string, Record<string, unknown>>;

            expect(properties.surfaceId!.pattern).toBe(SURFACE_ID_LITERAL);
            expect(properties.browserId!.pattern).toBe('^browser-[0-9]+$');
            expect(schema.additionalProperties).toBe(false);
            expect(schema.required).toEqual(['selector']);
            expect(schema.oneOf).toEqual([{ required: ['browserId'] }, { required: ['surfaceId'] }]);
            // The alias renamed nothing and removed nothing: every pre-alias property is still there,
            // in the old order, with `surfaceId` inserted after `browserId`.
            expect(Object.keys(properties)).toEqual([
                'browserId',
                'surfaceId',
                'selector',
                ...(name === 'userClick' ? ['button', 'doubleClick', 'timeoutMs'] : ['text', 'pressEnter', 'timeoutMs'])
            ]);
        }
    });

    it('says the alias and the canvas refusal in every description, static and configured', () => {
        const clickRows: Array<[string, string]> = [['configured', USER_CLICK_METADATA.description], ['entry', STATIC_USER_CLICK.description]];
        const typeRows: Array<[string, string]> = [['configured', USER_TYPE_METADATA.description], ['entry', STATIC_USER_TYPE.description]];

        for (const [, description] of [...clickRows, ...typeRows]) {
            expect(description).toContain('Pass `surfaceId` instead of `browserId` to name any surface by its common id ("browser-1" or "canvas-1")');
        }

        for (const [, description] of clickRows) {
            expect(description).toContain('a canvas id is refused here, because a canvas has no CSS selector and `userDraw` is the tool that places a point or a path on one.');
        }

        for (const [, description] of typeRows) {
            expect(description).toContain('a canvas id is refused here, because text on a canvas is `userDraw`\'s `"text"` op, not a keystroke in a field.');
        }
    });
});

// ---------------------------------------------------------------------------
// 7. The pattern the entries repeat (§6.2 / §5.4)
// ---------------------------------------------------------------------------

describe('the surface id pattern', () => {
    it('is the one grammar the schema declares and the body enforces', async () => {
        const { toolset } = createTools();

        await startInstance(toolset);

        // The body's expression and the schema's string are the same grammar, and the shapes it
        // refuses are the near-misses a model actually writes.
        const rows = [
            ['underscore', { surfaceId: 'browser_1', selector: '#go' }],
            ['kind only', { surfaceId: 'browser', selector: '#go' }],
            ['no number', { surfaceId: 'browser-', selector: '#go' }],
            ['unknown kind', { surfaceId: 'surface-1', selector: '#go' }],
            ['padded kind', { surfaceId: 'my-canvas-1', selector: '#go' }]
        ] as const;

        const refusals = await messagesFor((index) => toolset.userClick(rows[index]![1]), rows.map(([label]) => label));
        const expected = 'userClick "surfaceId" must name a surface of a kind this harness can act on, like "browser-1", "canvas-1", or "game-1".';

        expect(Object.values(refusals)).toEqual([expected, expected, expected, expected, expected]);
    });
});
