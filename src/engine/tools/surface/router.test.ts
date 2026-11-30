// THE SURFACE ROUTER (spec §6.2-§6.4) — offline, exact sentences.
//
// What this file owns, and nothing else:
//   - the id grammar every `user*` verb shares, and the one sentence a malformed id gets;
//   - the capability table, pinned as a whole object per kind, because the verbs'
//     refusals are DERIVED from those rows (a silent change to `draw: false` would move a
//     sentence in `userDraw` that no test here would notice);
//   - `resolve`'s three verdicts and the fact that it does NOT check liveness (§6.3) —
//     the pinned reason a dead `canvas-9` still resolves;
//   - one registry per kind (§6.3), which is a construction-time throw;
//   - that a resolved entry carries exactly one registry, under the kind's own key.
//
// The registry lifecycle (ids, the cap, the unknown-id sentence) is ./../canvas/instances
// .test.ts's, and the verbs' own sentences are ./userView.test.ts's and
// ./../canvas/index.test.ts's. Ranges are never used here: every message is asserted whole.

import { describe, expect, it } from 'vitest';
import {
    SURFACE_CAPABILITIES,
    SURFACE_ID_PATTERN,
    SURFACE_KINDS,
    createSurfaceRouter,
    surfaceIdShapeMessage,
    surfaceReservedMessage,
    surfaceUnconfiguredMessage
} from './router';
import { createCanvasInstanceRegistry } from '../canvas/instances';
import type { CanvasInstanceRegistry } from '../canvas/instances';
import type { BrowserInstanceRegistry } from '../browser/instances';

// The router only ever HANDS the browser registry back; it never calls a verb on it (the
// registry owns the id, §6.3), so a typed stub is the honest stand-in and keeps this file
// out of the browser half's module graph.
const browserStub = (): BrowserInstanceRegistry => ({ id: 'browser-registry' }) as unknown as BrowserInstanceRegistry;

// The canvas side uses the REAL offline registry (./../canvas/instances.ts loads no
// Chromium), which is also the type check that `register('canvas', …)` accepts what
// `createCanvasToolset` hands the harness.
const canvasRegistry = (): CanvasInstanceRegistry => createCanvasInstanceRegistry();

// The exact rejection message of `run()`, so a sentence is pinned whole and not as a
// substring — these messages are the contract the model reads.
const refuse = async (run: () => unknown): Promise<string> => {
    try {
        await run();
    } catch (error) {
        return (error as Error).message;
    }

    throw new Error('expected the router to refuse, and it did not');
};

describe('§6.4 the capability table', () => {
    it('is the exact table, per kind', () => {
        expect(SURFACE_KINDS).toEqual(['browser', 'canvas', 'game']);

        expect(SURFACE_CAPABILITIES).toEqual({
            browser: { pointer: 'selector', keyboard: true, draw: false, view: true },
            canvas: { pointer: 'coordinates', keyboard: false, draw: true, view: true },
            game: { pointer: 'both', keyboard: true, draw: false, view: true }
        });
    });

    it('names the pointer mode by kind, which is what each verb checks', () => {
        // `userClick` needs `pointer` to include `selector` and `userType` needs the
        // keyboard, so a canvas must fail BOTH and a browser must fail `draw`.
        const router = createSurfaceRouter();

        router.register('browser', browserStub());
        router.register('canvas', canvasRegistry());

        expect(router.resolve('browser-1').capabilities).toEqual(SURFACE_CAPABILITIES.browser);
        expect(router.resolve('canvas-1').capabilities).toEqual(SURFACE_CAPABILITIES.canvas);

        expect(SURFACE_CAPABILITIES.browser.pointer).toBe('selector');
        expect(SURFACE_CAPABILITIES.canvas.pointer).toBe('coordinates');
        expect(SURFACE_CAPABILITIES.canvas.draw).toBe(true);
        expect(SURFACE_CAPABILITIES.browser.draw).toBe(false);
    });

    it('publishes the schema pattern every `user*` schema repeats', () => {
        // The tools put this exact string in `surfaceId.pattern`; the body re-checks it
        // because the runtime's schema door ignores `pattern`.
        expect(SURFACE_ID_PATTERN).toBe('^(browser|canvas|game)-[0-9]+$');
    });
});

describe('§6.3 register — one registry per kind', () => {
    it('accepts one browser and one canvas registry and reports them as configured', () => {
        const router = createSurfaceRouter();

        expect(router.configured('browser')).toBe(false);
        expect(router.configured('canvas')).toBe(false);

        router.register('browser', browserStub());
        router.register('canvas', canvasRegistry());

        expect(router.configured('browser')).toBe(true);
        expect(router.configured('canvas')).toBe(true);

        // `game` can never be configured: there is no game registry to pass (§3).
        expect(router.configured('game')).toBe(false);
    });

    it('throws on a second registry of the same kind, naming the ambiguity', async () => {
        // Not a quiet replace: two browser registries in one harness would both mint
        // `browser-1`, and the transcript could not say which one a later call means.
        const router = createSurfaceRouter();

        router.register('canvas', canvasRegistry());

        expect(await refuse(() => router.register('canvas', canvasRegistry()))).toBe(
            'this harness already has a canvas surface registry; one harness has exactly one canvas registry, so a "canvas-1" id cannot be ambiguous.'
        );

        // A refused register leaves the first registry in place, so a host that repairs the
        // construction site in the same process still resolves ids.
        expect(router.resolve('canvas-1').kind).toBe('canvas');

        router.register('browser', browserStub());

        expect(await refuse(() => router.register('browser', browserStub()))).toBe(
            'this harness already has a browser surface registry; one harness has exactly one browser registry, so a "browser-1" id cannot be ambiguous.'
        );
    });

    it('refuses a game registry and a missing one', async () => {
        // Unreachable through the type (§6.2 has no game overload); the sentence is for the
        // host that casts, and it says WHY there is nothing to pass.
        const router = createSurfaceRouter() as unknown as {
            register: (kind: string, registry: unknown) => void;
        };

        expect(await refuse(() => router.register('game', {}))).toBe(
            'a game surface registry cannot be registered: game surfaces are reserved and not implemented, so no game registry exists.'
        );

        expect(await refuse(() => router.register('canvas', null))).toBe(
            'register("canvas") needs the registry this harness built; got null.'
        );

        expect(router.configured('canvas')).toBe(false);
    });

    it('is per-harness: two routers share nothing', async () => {
        const left = createSurfaceRouter();
        const right = createSurfaceRouter();

        left.register('canvas', canvasRegistry());

        expect(right.configured('canvas')).toBe(false);
        expect(await refuse(() => right.resolve('canvas-1'))).toBe(
            'canvas surfaces are not configured on this harness; configure "canvas" to use canvas-1.'
        );
    });
});

describe('§6.3 resolve — the three verdicts', () => {
    it('names the accepted shape for an id that is not an id at all', async () => {
        const router = createSurfaceRouter();

        router.register('canvas', canvasRegistry());
        router.register('browser', browserStub());

        // An invented name is the common mistake, and "no live instance" would send the
        // reader looking for a canvas it never opened.
        expect(await refuse(() => router.resolve('my-canvas'))).toBe(
            'a surface id must look like "browser-1", "canvas-1" or "game-1"; got "my-canvas".'
        );

        expect(await refuse(() => router.resolve('canvas_1'))).toBe(
            'a surface id must look like "browser-1", "canvas-1" or "game-1"; got "canvas_1".'
        );

        // A configured kind with a bad number is still a shape mistake, and a non-string is
        // quoted the way it came in — the runtime door does not enforce the schema, so a
        // raw `Tool` call can hand over anything.
        expect(await refuse(() => router.resolve('canvas-'))).toBe(
            'a surface id must look like "browser-1", "canvas-1" or "game-1"; got "canvas-".'
        );

        expect(await refuse(() => router.resolve(undefined as unknown as string))).toBe(
            'a surface id must look like "browser-1", "canvas-1" or "game-1"; got undefined.'
        );

        expect(await refuse(() => router.resolve('Canvas-1'))).toBe(
            'a surface id must look like "browser-1", "canvas-1" or "game-1"; got "Canvas-1".'
        );
    });

    it('refuses a game id as reserved, whatever else is configured', async () => {
        const router = createSurfaceRouter();

        router.register('browser', browserStub());
        router.register('canvas', canvasRegistry());

        expect(await refuse(() => router.resolve('game-1'))).toBe(
            'game-1 is a game surface; game surfaces are reserved and not implemented, so no tool on this harness can act on them.'
        );

        // The helper the verbs reuse is the same text, not a paraphrase.
        expect(surfaceReservedMessage('game-7')).toBe(
            'game-7 is a game surface; game surfaces are reserved and not implemented, so no tool on this harness can act on them.'
        );
    });

    it('names the configuration key for a kind with no registry', async () => {
        const router = createSurfaceRouter();

        router.register('canvas', canvasRegistry());

        // §6.3's sentence, verbatim: the remedy is the operator's configuration key.
        expect(await refuse(() => router.resolve('browser-1'))).toBe(
            'browser surfaces are not configured on this harness; configure "browser" to use browser-1.'
        );

        expect(surfaceUnconfiguredMessage('canvas', 'canvas-3')).toBe(
            'canvas surfaces are not configured on this harness; configure "canvas" to use canvas-3.'
        );

        // A bare router refuses both configured kinds, and the sentence differs per kind.
        const bare = createSurfaceRouter();

        expect(await refuse(() => bare.resolve('canvas-1'))).toBe(
            'canvas surfaces are not configured on this harness; configure "canvas" to use canvas-1.'
        );
    });

    it('resolves an id that was never issued: liveness belongs to the registry (§6.3)', async () => {
        // THE pinned non-goal. The registry owns `canvas has no live instance "…"` and the
        // browser family owns its own version; a liveness check here would paraphrase one
        // and replace the other.
        const router = createSurfaceRouter();
        const registry = canvasRegistry();

        router.register('canvas', registry);

        expect(registry.size()).toBe(0);

        const entry = router.resolve('canvas-9');

        expect(entry.id).toBe('canvas-9');
        expect(entry.kind).toBe('canvas');
        expect(entry.canvas).toBe(registry);
        expect(entry.browser).toBeUndefined();

        // …and the registry is the one that refuses it, with its own pinned sentence.
        expect(await refuse(() => registry.kill({ id: 'canvas-9' }))).toBe(
            'canvas has no live instance "canvas-9"; action "start" opens one, action "list" reports the live ids.'
        );
    });

    it('hands back exactly one registry, under the resolved kind', () => {
        const router = createSurfaceRouter();
        const browser = browserStub();
        const canvas = canvasRegistry();

        router.register('browser', browser);
        router.register('canvas', canvas);

        expect(router.resolve('browser-2')).toEqual({
            id: 'browser-2',
            kind: 'browser',
            capabilities: SURFACE_CAPABILITIES.browser,
            browser
        });

        expect(router.resolve('canvas-12')).toEqual({
            id: 'canvas-12',
            kind: 'canvas',
            capabilities: SURFACE_CAPABILITIES.canvas,
            canvas
        });
    });

    it('owns no lifecycle: there is no dispose to call (§6.3)', () => {
        // The registries dispose themselves and the harness tears them down, so a router
        // `dispose` would be a second teardown order to get wrong.
        const router = createSurfaceRouter();

        expect(Object.keys(router)).toEqual(['register', 'resolve', 'configured']);
        expect((router as unknown as Record<string, unknown>).dispose).toBeUndefined();
    });
});

describe('the exported sentences', () => {
    it('quote the malformed shape once, for every caller', () => {
        expect(surfaceIdShapeMessage('canvas-one')).toBe(
            'a surface id must look like "browser-1", "canvas-1" or "game-1"; got "canvas-one".'
        );
        expect(surfaceIdShapeMessage(42)).toBe(
            'a surface id must look like "browser-1", "canvas-1" or "game-1"; got 42.'
        );
        expect(surfaceIdShapeMessage(null)).toBe(
            'a surface id must look like "browser-1", "canvas-1" or "game-1"; got null.'
        );
    });
});
