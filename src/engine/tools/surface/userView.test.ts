// tools/surface/userView.test.ts — the `userView` door: surface dispatch (§6.3), the render
// call (§5.3/§7.4), the shared media tail (§7.4), and the metadata a model reads.
//
// WHY THE REGISTRY IS A STUB AND THE ROUTER IS REAL
// ----------------------------------------------------------------
// `userView` has exactly two collaborators: the SURFACE ROUTER (which answers what kind of
// surface an id is) and a CANVAS REGISTRY (which owns the scene and the one image ladder). The
// router is used for real in every case, because the whole point of the door is the dispatch —
// a stubbed router would test a sentence this file re-types instead of the table in
// ./router.ts that produces it. The registry is a two-method stub (`list` + `render`), because
// the real one rasterizes through Playwright: §7.3 makes an injected renderer the offline
// posture, and even then `fitScreenshot` reports the PNGs' own decoded dimensions, which a test
// cannot state in advance. With the stub, every byte of the result is a known value — the
// attachment's name, id, marker and base64 payload, the four `content` fields, and the exact
// object the door hands to `render`, which is the only place the region, the byte target, the
// deadline and the resolved `signal` are observable at all.
//
// The stub answers liveness the way the real registry does — `render` throws the unknown-id or
// the disposed sentence BEFORE recording anything, because `requireEntry` runs before the entry's
// queue is touched — so the door's delegation is tested against the shape of the real contract.
//
// Two properties are pinned harder than the happy path:
//
//   - THE SUMMARY NAMES THE STATE THE IMAGE DEPICTS (§5.3, review finding F1). The identity comes
//     from the value `render` resolves — the registry's queued task returns the `revision` and the
//     geometry of the committed snapshot it projected — and from NOTHING else. The stub makes
//     those two sources disagree on purpose: `list()` reports revision 12 (what a pre-render state
//     read would have seen) while `render()` reports 13 (a `userDraw` queued behind the view), and
//     the summary says 13. The fixture also hands the ladder an image claiming 999 x 888, which the
//     summary ignores: the encoder's own claim is not the state identity either.
//   - STABLE ARGUMENTS (§2). Two calls with the same arguments must be byte-identical, because
//     that is the only reason the context trimmer's duplicate rule can withhold the older
//     images. Nothing volatile — no nonce, no timestamp — may appear in the schema or the
//     result, and both halves are asserted.
//
// The refusals are §5.3/§6.3 sentences quoted through the functions that own them
// (`surfaceIdShapeMessage`, `surfaceReservedMessage`, `surfaceUnconfiguredMessage`,
// `canvasUnknownIdMessage`) AND as literals, so a paraphrase in either direction fails loudly:
// the router's text and the door's text are one contract, and an agent that learned one must
// read the other.
import { describe, expect, it } from 'vitest';
import { HarnessError } from '../../util';
import { MAX_DOWNLOAD_ATTACHMENT_BYTES } from '../../shared/attachments';
import type { CanvasInstanceSummary } from '../../types';
import { canvasUnknownIdMessage } from '../canvas/instances';
import type {
    CanvasInstanceRegistry,
    CanvasInstanceRenderInput
} from '../canvas/instances';
import { DEFAULT_CANVAS_RENDER_TIMEOUT_MS } from '../canvas/render';
import { attachmentFor } from '../browser/media';
import {
    SURFACE_CAPABILITIES,
    createSurfaceRouter,
    surfaceIdShapeMessage,
    surfaceReservedMessage,
    surfaceUnconfiguredMessage
} from './router';
import type { SurfaceEntry, SurfaceRouter } from './router';
import { USER_VIEW_METADATA, USER_VIEW_TOOL_NAME, createUserViewTool } from './index';

// A PNG and a JPEG small enough to read in a diff, each with the magic bytes the shared
// attachment validator checks (`89 50 4E 47…` / `FF D8 FF`). A payload without them is a
// refusal, which is a case of its own below.
const PNG_BYTES = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
const PNG_BASE64 = 'iVBORw0KGgoBAgME';
const JPEG_BYTES = new Uint8Array([255, 216, 255, 224, 0, 16, 74, 70, 73, 70, 0, 1]);
const JPEG_BASE64 = '/9j/4AAQSkZJRgAB';

// The one live canvas the stub `list()` reports: a state a PRE-render read would have seen.
// `revision: 12` is deliberately not 0 or 1 so a door that re-derived it from something else
// could not pass by accident — and it is deliberately NOT the revision `render()` reports.
const CANVAS_ONE: CanvasInstanceSummary = {
    id: 'canvas-1',
    width: 1024,
    height: 768,
    background: '#ffffff',
    revision: 12,
    ops: 3,
    startedAt: 1_700_000_000_000
};

// The revision the queued render reports: what a `userDraw` that slipped in behind the view
// committed (F1). It differs from `CANVAS_ONE.revision` ON PURPOSE, and the two agree on
// nothing else, so the summary can only pass by reading the render result.
const RENDERED_REVISION = 13;

// One fitted image, as `fitScreenshot` reports it: `mime` and `data` are what
// `attachmentFor` reads, and `width`/`height` are the encoder's own claim (the case that
// separates the two sources makes them disagree on purpose).
type FittedImage = {
    mime: 'image/png' | 'image/jpeg';
    data: Uint8Array;
    width: number;
    height: number;
};

const pngImage = (width = 1024, height = 768): FittedImage => ({ mime: 'image/png', data: PNG_BYTES, width, height });
const jpegImage = (width = 1024, height = 368): FittedImage => ({ mime: 'image/jpeg', data: JPEG_BYTES, width, height });

// The stub: `list` answers from a fixed summary and counts calls, and `render` records its
// input verbatim and returns the images it was built with TOGETHER WITH the state identity the
// real registry reports from inside the queued task (`CanvasRenderedImage`,
// `../canvas/instances.ts:409-416`). Only the two methods the door touches exist, which is also
// the pin that `userView` never calls anything else on the registry (no `start`, no `draw`, no
// `kill`) — a door that started a canvas it was only asked to look at would throw. The call
// counter is the F1 pin: the door must never read the state at all.
type StubOptions = {
    // What `list()` reports. The default is the live canvas whose revision is 12.
    canvases?: CanvasInstanceSummary[];
    images?: FittedImage[];
    // What `render()` reports as the committed state. Different from `CANVAS_ONE` by design.
    revision?: number;
    // The canvas geometry `render()` projects when no `region` is asked for. With a `region` the
    // stub follows the real registry and reports the REGION's box, so a crop's summary cannot be
    // written against the wrong numbers.
    width?: number;
    height?: number;
    // Thrown BEFORE the input is recorded, which is where the real registry answers liveness:
    // `requireEntry` runs before the entry's queue is touched, so an id it does not hold — and a
    // disposed harness — never reach a Chromium page (F5).
    liveness?: Error;
    // Thrown AFTER the input is recorded: the scene committed, the ladder failed.
    failure?: Error;
};

const stubRegistry = (options: StubOptions = {}): {
    registry: CanvasInstanceRegistry;
    renders: CanvasInstanceRenderInput[];
    lists: number;
} => {
    const {
        canvases = [CANVAS_ONE],
        images = [pngImage()],
        revision = RENDERED_REVISION,
        width = 1024,
        height = 768,
        liveness,
        failure
    } = options;

    const renders: CanvasInstanceRenderInput[] = [];
    let lists = 0;

    // `lists` is a GETTER so a caller can read the count after the call: reading a plain field
    // copied at return time would always say 0 and pin nothing.
    return {
        renders,
        get lists() {
            return lists;
        },
        registry: {
            list: async () => {
                lists += 1;

                return { canvases };
            },
            render: async (input) => {
                if (liveness !== undefined) throw liveness;

                renders.push(input);

                if (failure !== undefined) throw failure;

                return {
                    images,
                    tiles: images.length,
                    revision,
                    width: input.region?.width ?? width,
                    height: input.region?.height ?? height
                };
            }
        } as unknown as CanvasInstanceRegistry
    };
};

// A real router with a canvas (and optionally a browser) registry registered — the exact
// posture `harness.ts` builds (§6.5).
const routerWith = (
    registry: CanvasInstanceRegistry,
    withBrowser = false
): SurfaceRouter => {
    const surfaces = createSurfaceRouter();

    surfaces.register('canvas', registry);

    if (withBrowser) {
        // A browser registry only has to EXIST for the router to resolve a `browser-N` id:
        // §6.3 states the router answers the KIND question and never touches liveness.
        surfaces.register('browser', { size: () => 0 } as unknown as never);
    }

    return surfaces;
};

// A hand-built entry, for the two guards the v1 capability table cannot produce (a kind with
// no `view`, and a canvas entry with no registry behind it). The router is bypassed entirely:
// `resolve` just returns this object, which is how a future row is tested before it exists.
const routerReturning = (entry: SurfaceEntry): SurfaceRouter => ({
    register: () => undefined,
    configured: () => true,
    resolve: () => entry
});

// The door's callable shape: only `execute` is used here, with the context the live path
// builds, so no parameter-unwrap behaviour can hide an argument.
const door = (surfaces: SurfaceRouter, configuration?: { maxBytes?: number }) =>
    configuration === undefined
        ? createUserViewTool({ surfaces })
        : createUserViewTool({ surfaces, configuration });

// One refusal, exactly. vitest's Error-object comparison matches the CONSTRUCTOR as well as
// the message, and every refusal this door produces is a `HarnessError` — the class the tool
// pipeline reports to the model as a readable failure — so `toThrow(new Error(m))` fails on
// the class even when the text is right. Both halves are asserted here: the type, and the
// message with `toBe`, so a paraphrase is a failure rather than a substring hit.
const refuses = async (label: string, call: Promise<unknown>, message: string): Promise<void> => {
    const failure = await call.then(
        () => undefined,
        (reason: unknown) => reason as Error
    );

    expect(failure, label).toBeInstanceOf(HarnessError);
    expect(failure?.message, label).toBe(message);
};

describe('userView — surface dispatch (§6.3)', () => {
    it('renders the canvas the id resolves to, and addresses the RESOLVED id', async () => {
        const stub = stubRegistry();
        const result = await door(routerWith(stub.registry)).execute({
            parameters: { surfaceId: 'canvas-1' } as never
        });

        expect(result).toEqual({
            __toolMedia: [
                {
                    id: 'shot-1',
                    kind: 'image',
                    marker: '[Image 1]',
                    name: 'canvas-1.png',
                    mime: 'image/png',
                    size: PNG_BYTES.byteLength,
                    data: PNG_BASE64
                }
            ],
            content: { surfaceId: 'canvas-1', revision: RENDERED_REVISION, width: 1024, height: 768 }
        });

        // F1: the identity came from the RENDER, so the door never read the state. A `list()` here
        // would be either the stale pre-frame read or the post-frame race, and both are the defect
        // this file exists to keep fixed.
        expect(stub.lists).toBe(0);

        // The render input, exactly: three keys, no `region`, no `signal` (both are spread
        // conditionally, so an absent argument must not reach the registry as `undefined` —
        // the registry reads `signal` presence, not its truthiness).
        expect(stub.renders).toEqual([
            {
                id: 'canvas-1',
                targetBytes: MAX_DOWNLOAD_ATTACHMENT_BYTES,
                timeoutMs: DEFAULT_CANVAS_RENDER_TIMEOUT_MS
            }
        ]);
        expect(Object.keys(stub.renders[0])).toEqual(['id', 'targetBytes', 'timeoutMs']);
    });

    it('sends a browser id to the tool that owns the page camera (§5.3)', async () => {
        const stub = stubRegistry();
        const surfaces = routerWith(stub.registry, true);

        // Verbatim §5.3, naming the tool AND the field: a caller told only "switch tools" has
        // to guess that `screenshot` is the one with a `browserId` argument.
        await refuses(
            'a browser id',
            door(surfaces).execute({ parameters: { surfaceId: 'browser-1' } as never }),
            'userView renders canvas surfaces; "browser-1" is a browser surface — capture it with screenshot and "browserId".'
        );

        // A browser HAS a `view` capability in the v1 table, so the refusal is the
        // wrong-tool sentence, and it happens before any frame work.
        expect(SURFACE_CAPABILITIES.browser.view).toBe(true);
        expect(stub.renders).toEqual([]);
    });

    it('refuses a game id with the router\'s reserved sentence', async () => {
        const stub = stubRegistry();

        await refuses(
            'a game id',
            door(routerWith(stub.registry)).execute({ parameters: { surfaceId: 'game-1' } as never }),
            surfaceReservedMessage('game-1')
        );

        expect(stub.renders).toEqual([]);
    });

    it('refuses every id that is not the accepted shape, before any lookup', async () => {
        const stub = stubRegistry();
        const surfaces = routerWith(stub.registry);

        // Four shapes of mistake, four sentences that name the ACCEPTED shape. The empty
        // bag is the interesting one: the schema marks `surfaceId` required, but the runtime
        // door does not enforce `required`, so the body has to answer a missing argument.
        const refusals: Array<[string, unknown]> = [
            ['an invented name', 'canvas_1'],
            ['no argument at all', undefined],
            ['an explicit null', null],
            ['a number', 7]
        ];

        for (const [label, surfaceId] of refusals) {
            await refuses(
                label,
                door(surfaces).execute({ parameters: { surfaceId } as never }),
                surfaceIdShapeMessage(surfaceId)
            );
        }

        // The same sentence as a literal, so the router's wording and this file's pin cannot
        // drift together and stay green.
        await refuses(
            'an invented name, quoted',
            door(surfaces).execute({ parameters: { surfaceId: 'canvas_1' } as never }),
            'a surface id must look like "browser-1", "canvas-1" or "game-1"; got "canvas_1".'
        );
        expect(stub.renders).toEqual([]);
    });

    it('refuses a canvas kind with no registry, naming the configuration key', async () => {
        const stub = stubRegistry();

        await refuses(
            'a canvas kind with no registry',
            door(createSurfaceRouter()).execute({ parameters: { surfaceId: 'canvas-1' } as never }),
            surfaceUnconfiguredMessage('canvas', 'canvas-1')
        );

        expect(stub.renders).toEqual([]);
    });

    it('checks the CAPABILITY before the kind, so a future kind gets the honest sentence', async () => {
        // Hand-built: a browser entry whose row has no `view`. The v1 table gives browser
        // `view: true`, so the router cannot produce this. Capability-first is what makes the
        // refusal say "cannot be rendered" rather than sending the caller to `screenshot`,
        // which could not see this surface either.
        const surfaces = routerReturning({
            id: 'browser-1',
            kind: 'browser',
            capabilities: { pointer: 'selector', keyboard: true, draw: false, view: false },
            browser: {}
        });

        await refuses(
            'a browser surface with no view capability',
            door(surfaces).execute({ parameters: { surfaceId: 'browser-1' } as never }),
            'userView needs a surface that can be rendered; "browser-1" is a browser surface and has no view capability.'
        );
    });

    it('refuses a canvas surface with no view capability', async () => {
        const surfaces = routerReturning({
            id: 'canvas-1',
            kind: 'canvas',
            capabilities: { pointer: 'coordinates', keyboard: false, draw: true, view: false }
        });

        await refuses(
            'a canvas surface with no view capability',
            door(surfaces).execute({ parameters: { surfaceId: 'canvas-1' } as never }),
            'userView needs a surface that can be rendered; "canvas-1" is a canvas surface and has no view capability.'
        );
    });

    it('says so when a canvas entry has no registry behind it', async () => {
        // A hand-built entry (the router always attaches one), and the sentence is the
        // difference between a readable failure and a `TypeError` on undefined. The capability
        // row is the real canvas row, so the guard that fires is the registry one.
        const surfaces = routerReturning({
            id: 'canvas-1',
            kind: 'canvas',
            capabilities: SURFACE_CAPABILITIES.canvas
        });

        await refuses(
            'a canvas entry with no registry',
            door(surfaces).execute({ parameters: { surfaceId: 'canvas-1' } as never }),
            'userView cannot reach the canvas registry for "canvas-1"; this harness resolved a canvas surface with no registry behind it.'
        );
    });
});

describe('userView — the render call (§5.3, §7.4)', () => {
    it('forwards the region verbatim, with the target and deadline it resolved', async () => {
        const stub = stubRegistry();

        const result = await door(routerWith(stub.registry)).execute({
            parameters: {
                surfaceId: 'canvas-1',
                region: { x: 10, y: 20, width: 300, height: 200 },
                maxBytes: 4_096,
                timeoutMs: 5_000
            } as never
        });

        // The region is NOT rewritten: the registry validates it against the live scene and
        // owns the refusal that quotes the canvas dimensions, so a door that clamped or
        // defaulted it here would hide the caller's mistake.
        expect(stub.renders).toEqual([
            {
                id: 'canvas-1',
                targetBytes: 4_096,
                timeoutMs: 5_000,
                region: { x: 10, y: 20, width: 300, height: 200 }
            }
        ]);

        // A crop's summary names the CROP, not the canvas: the geometry is what the image
        // shows, and the same numbers go back in as `region` on the next view.
        expect(result).toEqual({
            __toolMedia: [
                {
                    id: 'shot-1',
                    kind: 'image',
                    marker: '[Image 1]',
                    name: 'canvas-1.png',
                    mime: 'image/png',
                    size: PNG_BYTES.byteLength,
                    data: PNG_BASE64
                }
            ],
            content: { surfaceId: 'canvas-1', revision: RENDERED_REVISION, width: 300, height: 200 }
        });
    });

    it('resolves the byte target caller -> configuration -> profile, then clamps to the profile', async () => {
        const stub = stubRegistry();
        const surfaces = routerWith(stub.registry);

        const ask = (configuration: { maxBytes?: number }, parameters: { maxBytes?: number }) =>
            door(surfaces, configuration).execute({ parameters: { surfaceId: 'canvas-1', ...parameters } as never });

        await ask({}, {});
        await ask({ maxBytes: 5_000 }, {});
        await ask({ maxBytes: 5_000 }, { maxBytes: 100 });
        await ask({}, { maxBytes: 0 });
        await ask({}, { maxBytes: 999_999_999 });

        // `clampTarget` in five rows (§7.4 step 2): unset takes the configuration, then the
        // profile; an explicit 0 means "the profile", not "no bytes"; and an invented 999 MB
        // is clamped DOWN, because the transport would drop what it cannot carry.
        expect(stub.renders.map((input) => input.targetBytes)).toEqual([
            MAX_DOWNLOAD_ATTACHMENT_BYTES,
            5_000,
            100,
            MAX_DOWNLOAD_ATTACHMENT_BYTES,
            MAX_DOWNLOAD_ATTACHMENT_BYTES
        ]);
        expect(MAX_DOWNLOAD_ATTACHMENT_BYTES).toBe(20 * 1024 * 1024);
    });

    it('defaults the deadline to the render-session default and honours one inside the window', async () => {
        const stub = stubRegistry();
        const surfaces = routerWith(stub.registry);

        await door(surfaces).execute({ parameters: { surfaceId: 'canvas-1' } as never });
        await door(surfaces).execute({ parameters: { surfaceId: 'canvas-1', timeoutMs: 120_000 } as never });

        expect(stub.renders.map((input) => input.timeoutMs)).toEqual([30_000, 120_000]);
        // The published default and the renderer's own default are one number.
        expect(DEFAULT_CANVAS_RENDER_TIMEOUT_MS).toBe(30_000);
    });

    it('hands the caller\'s signal to the registry, unchanged', async () => {
        const stub = stubRegistry();
        const controller = new AbortController();

        await door(routerWith(stub.registry)).execute({
            parameters: { surfaceId: 'canvas-1' } as never,
            signal: controller.signal
        });

        // The SAME object, not a copy or a race: the registry attaches its abort listener to
        // it, which is the difference between a frame that stops on a stop-request and one
        // that finishes and is thrown away.
        expect(Object.keys(stub.renders[0])).toEqual(['id', 'targetBytes', 'timeoutMs', 'signal']);
        expect(stub.renders[0].signal).toBe(controller.signal);
    });

    it('reports the state the render returned, not the state a read would have seen', async () => {
        // Three sources of "what am I looking at", and only one of them is the answer (F1):
        //
        //   - `list()` says revision 12 — the state a pre-render read would have named, and the
        //     one a `userDraw` queued behind this view has already moved past;
        //   - the encoder claims 999 x 888 for the bytes it produced — a geometry this canvas
        //     never had, and not the state identity either;
        //   - `render()` says revision 13 at 1024 x 768, from inside the same queued task that
        //     projected the committed scene, and THAT is what the summary repeats.
        //
        // §5.3 promises "the revision it depicts", so a summary from any other source is the
        // defect, whether it is one revision stale or one revision ahead.
        const stub = stubRegistry({ images: [pngImage(999, 888)] });

        const result = await door(routerWith(stub.registry)).execute({
            parameters: { surfaceId: 'canvas-1' } as never
        });

        expect(result).toEqual({
            __toolMedia: [
                {
                    id: 'shot-1',
                    kind: 'image',
                    marker: '[Image 1]',
                    name: 'canvas-1.png',
                    mime: 'image/png',
                    size: PNG_BYTES.byteLength,
                    data: PNG_BASE64
                }
            ],
            content: { surfaceId: 'canvas-1', revision: RENDERED_REVISION, width: 1024, height: 768 }
        });

        // The two sources the summary must NOT have used, stated as facts about the fixture: the
        // state read was never called, and the image really did claim something else.
        expect(stub.lists).toBe(0);
        expect(stub.renders[0]).not.toHaveProperty('revision');
        expect(pngImage(999, 888)).toEqual({ mime: 'image/png', data: PNG_BYTES, width: 999, height: 888 });
    });

    it('refuses an id the registry does not hold, before opening Chromium', async () => {
        // The registry's OWN unknown-id sentence, reused rather than paraphrased: the remedy
        // ("action start opens one") is the canvas tool's action vocabulary, which this door has
        // no business re-inventing. The stub throws it the way the registry does — from
        // `requireEntry`, before the queue — so `renders` staying empty is the pin that no page
        // was opened for an id this harness never issued.
        const stub = stubRegistry({ liveness: new HarnessError(canvasUnknownIdMessage('canvas-99')) });

        await refuses(
            'an id the registry does not hold',
            door(routerWith(stub.registry)).execute({ parameters: { surfaceId: 'canvas-99' } as never }),
            canvasUnknownIdMessage('canvas-99')
        );

        expect(stub.renders).toEqual([]);
        expect(stub.lists).toBe(0);
    });

    it('gives a disposed harness the registry\'s disposed sentence, not the unknown-id one', async () => {
        // F5. A `canvas-1` that this harness issued BEFORE `dispose()` still resolves by kind, so
        // the only thing standing between the caller and a wrong sentence is the registry's
        // `requireEntry`. The plain unknown-id message advises `action "start"`, and on a disposed
        // harness `start` refuses too — so the door has to carry the registry's two facts, which
        // it can only do by not answering liveness itself.
        const disposed = new HarnessError(
            'canvas has no live instance "canvas-1": this harness is disposed, and a disposed harness does not re-spawn canvases.'
        );
        const stub = stubRegistry({ liveness: disposed });

        await refuses(
            'a canvas of a disposed harness',
            door(routerWith(stub.registry)).execute({ parameters: { surfaceId: 'canvas-1' } as never }),
            'canvas has no live instance "canvas-1": this harness is disposed, and a disposed harness does not re-spawn canvases.'
        );

        // Not the unknown-id sentence, and no render: the id was real once, and the harness is not.
        expect(disposed.message).not.toBe(canvasUnknownIdMessage('canvas-1'));
        expect(stub.renders).toEqual([]);
    });

    it('lets a render failure through as an error, without inventing a summary', async () => {
        const stub = stubRegistry({ failure: new Error('Chromium refused the frame') });

        // No media envelope and no state string: a summary naming the revision would claim an
        // observation the harness never made. The input WAS taken — the scene committed and the
        // ladder is what failed — which is the difference this case keeps from the two above.
        await expect(
            door(routerWith(stub.registry)).execute({ parameters: { surfaceId: 'canvas-1' } as never })
        ).rejects.toThrow(new Error('Chromium refused the frame'));

        expect(stub.renders).toHaveLength(1);
    });
});

describe('userView — argument refusals name the argument', () => {
    it('refuses a maxBytes that is not an integer at or above 0', async () => {
        const stub = stubRegistry();
        const surfaces = routerWith(stub.registry);

        // `0` is legal (it means the profile); everything shape-wrong is refused with the
        // value quoted back, and the refusal happens before a frame is opened.
        const results: Array<[string, unknown, string]> = [
            ['negative', -1, 'userView "maxBytes" must be an integer at or above 0; got -1.'],
            ['a fraction', 1.5, 'userView "maxBytes" must be an integer at or above 0; got 1.5.'],
            ['a string', 'lots', 'userView "maxBytes" must be an integer at or above 0; got "lots".'],
            ['null', null, 'userView "maxBytes" must be an integer at or above 0; got null.']
        ];

        for (const [label, maxBytes, message] of results) {
            await refuses(
                label,
                door(surfaces).execute({ parameters: { surfaceId: 'canvas-1', maxBytes } as never }),
                message
            );
        }

        expect(stub.renders).toEqual([]);
    });

    it('refuses a timeoutMs outside the render-session window, and names the way to fix it', async () => {
        const stub = stubRegistry();
        const surfaces = routerWith(stub.registry);

        const outOfRange = (value: number) =>
            `userView "timeoutMs" is ${value}, outside the range 1000-120000; make it smaller to bound the render, or larger to allow a slow host.`;

        const refusals: Array<[string, unknown, string]> = [
            ['below the floor', 999, outOfRange(999)],
            ['above the ceiling', 120_001, outOfRange(120_001)],
            ['a string', 'soon', 'userView "timeoutMs" must be an integer between 1000 and 120000; got "soon".'],
            ['NaN', Number.NaN, 'userView "timeoutMs" must be an integer between 1000 and 120000; got NaN.'],
            ['a fraction', 1_500.5, 'userView "timeoutMs" must be an integer between 1000 and 120000; got 1500.5.']
        ];

        for (const [label, timeoutMs, message] of refusals) {
            await refuses(
                label,
                door(surfaces).execute({ parameters: { surfaceId: 'canvas-1', timeoutMs } as never }),
                message
            );
        }

        expect(stub.renders).toEqual([]);
    });
});

describe('userView — the media tail (§7.4)', () => {
    it('names one attachment after the canvas, not after a page capture', async () => {
        const stub = stubRegistry();

        const result = (await door(routerWith(stub.registry)).execute({
            parameters: { surfaceId: 'canvas-1' } as never
        })) as { __toolMedia: Array<Record<string, unknown>> };

        // `canvas-1.png`, not `screenshot.png`: a view of a drawing says which drawing it is,
        // and the id/marker stay the browser's `shot-N` because the validator only asks for a
        // unique, safe id (browser/media.ts).
        expect(result.__toolMedia).toEqual([
            {
                id: 'shot-1',
                kind: 'image',
                marker: '[Image 1]',
                name: 'canvas-1.png',
                mime: 'image/png',
                size: 12,
                data: PNG_BASE64
            }
        ]);

        // The SAME helper the `screenshot` tool uses, called the same way — one pipeline, so a
        // host's media handling needs no new case.
        expect(result.__toolMedia[0]).toEqual(attachmentFor(pngImage(), 0, 'canvas-1'));
    });

    it('names a second image by the canvas too, and follows the mime for the extension', async () => {
        const stub = stubRegistry({ images: [pngImage(1024, 400), jpegImage()] });

        const result = (await door(routerWith(stub.registry)).execute({
            parameters: { surfaceId: 'canvas-1' } as never
        })) as { __toolMedia: Array<{ name: string; id: string; marker: string; mime: string }> };

        // A canvas cannot tile today (4096 px is under the 16,384 px capture ceiling), so this
        // is the ladder's shape rather than a v1 path — and it is the reason the stem is the
        // canvas id: `canvas-1-2.jpeg` stays attributable.
        expect(result.__toolMedia).toEqual([
            expect.objectContaining({ id: 'shot-1', marker: '[Image 1]', name: 'canvas-1.png', mime: 'image/png' }),
            expect.objectContaining({
                id: 'shot-2',
                marker: '[Image 2]',
                name: 'canvas-1-2.jpeg',
                mime: 'image/jpeg'
            })
        ]);
    });

    it('refuses bytes that are not the image type they claim', async () => {
        // JPEG magic on a PNG payload: the envelope validates at the tool (§7.4), so bad bytes
        // are a tool failure the model can read rather than an attachment the transport drops.
        const stub = stubRegistry({ images: [{ mime: 'image/jpeg', data: PNG_BYTES, width: 1024, height: 768 }] });

        await refuses(
            'bytes that are not their declared image type',
            door(routerWith(stub.registry)).execute({ parameters: { surfaceId: 'canvas-1' } as never }),
            'Cannot attach tool media: attachments[0].data does not match its declared MIME "image/jpeg" (magic signature mismatch).'
        );
    });

    it('produces a byte-identical result for identical arguments (§2)', async () => {
        const stub = stubRegistry();
        const surfaces = routerWith(stub.registry);

        const first = await door(surfaces).execute({ parameters: { surfaceId: 'canvas-1' } as never });
        const second = await door(surfaces).execute({ parameters: { surfaceId: 'canvas-1' } as never });

        // No nonce, no timestamp, no `startedAt`: this is the property the trimmer's duplicate
        // rule depends on, and one volatile field would silently cost a context image every
        // turn instead of saving one.
        expect(second).toEqual(first);
        expect(JSON.stringify(second)).toBe(JSON.stringify(first));

        // The summary carries exactly the state identity — four fields, no prose.
        const content = (second as { content: Record<string, unknown> }).content;

        expect(Object.keys(content)).toEqual(['surfaceId', 'revision', 'width', 'height']);

        // And a different view IS a different result: the trimmer's key is the arguments, and a
        // crop must never be deduplicated against a full view.
        const cropped = await door(surfaces).execute({
            parameters: { surfaceId: 'canvas-1', region: { x: 0, y: 0, width: 64, height: 64 } } as never
        });

        expect(cropped).not.toEqual(first);
        expect(stub.renders).toHaveLength(3);
    });
});

describe('userView — the metadata a model reads (§5.3)', () => {
    it('publishes the §5.3 schema, with every property optional except the id', () => {
        expect(USER_VIEW_METADATA.parameters).toEqual({
            type: 'object',
            properties: {
                surfaceId: {
                    type: 'string',
                    pattern: '^(browser|canvas|game)-[0-9]+$',
                    description:
                        'The surface to render, by the id the `canvas` tool reported ("canvas-1"). A "browser-N" id is refused: capture a page with `screenshot` and `browserId`.'
                },
                region: {
                    type: 'object',
                    properties: {
                        x: { type: 'integer', minimum: 0 },
                        y: { type: 'integer', minimum: 0 },
                        width: { type: 'integer', minimum: 1 },
                        height: { type: 'integer', minimum: 1 }
                    },
                    required: ['x', 'y', 'width', 'height'],
                    additionalProperties: false,
                    description:
                        'A crop in canvas pixels. It must fit: x + width and y + height have to stay inside the canvas, which the refusal quotes.'
                },
                maxBytes: {
                    type: 'integer',
                    minimum: 0,
                    description:
                        'An encoding TARGET, not a size to pad to: 0 means the harness profile, and the harness picks the format and scale that fit.'
                },
                timeoutMs: {
                    type: 'integer',
                    minimum: 1_000,
                    maximum: 120_000,
                    description: 'Bounds the render session. Default 30000.'
                }
            },
            additionalProperties: false,
            required: ['surfaceId']
        });
    });

    it('names the tool after the look verb, and keeps the §5.3 tag set', () => {
        expect(USER_VIEW_TOOL_NAME).toBe('userView');
        expect(USER_VIEW_METADATA.name).toBe('userView');
        expect(USER_VIEW_METADATA.visibility).toBe('searchable');
        expect(USER_VIEW_METADATA.mode).toBe('sync');

        // Eight tags, in the order §5.3 lists them. `eyes` is the verb a model types when it
        // wants to LOOK, and this row owns it alone — `screenshot` already answers "screen"
        // for a page, which is why the two descriptions cross-reference each other.
        expect(USER_VIEW_METADATA.tags).toEqual([
            'canvas',
            'view',
            'screen',
            'preview',
            'observe',
            'screenshot',
            'visual',
            'eyes'
        ]);
    });

    it('gives the door the module metadata verbatim, so a schema cannot have two copies', () => {
        const tool = door(routerWith(stubRegistry().registry));

        expect(tool.name).toBe('userView');
        expect(tool.description).toBe(USER_VIEW_METADATA.description);
        expect(tool.parameters).toEqual(USER_VIEW_METADATA.parameters);
        expect(tool.tags).toEqual(USER_VIEW_METADATA.tags);
        expect(tool.visibility).toBe('searchable');
        expect(tool.mode).toBe('sync');
    });

    it('offers exactly the timeout window the body enforces, on the shared session default', () => {
        const properties = (USER_VIEW_METADATA.parameters as {
            properties: Record<string, { minimum?: number; maximum?: number; description?: string }>;
        }).properties;

        // The schema is the door and the body is the wall: both name 1000..120000, and the
        // default the description quotes is the number the renderer would have used anyway.
        expect(properties.timeoutMs.minimum).toBe(1_000);
        expect(properties.timeoutMs.maximum).toBe(120_000);
        expect(properties.timeoutMs.description).toBe(
            `Bounds the render session. Default ${DEFAULT_CANVAS_RENDER_TIMEOUT_MS}.`
        );
        expect(properties.maxBytes.minimum).toBe(0);
    });

    it('quotes the harness byte cap only when the host configured one', async () => {
        const surfaces = routerWith(stubRegistry().registry);

        // A configured cap is a fact about THIS harness, so the description states it in the
        // sentence the model reads. An invented `maxBytes` above it is still held to, which is
        // the part of the sentence that keeps the promise honest.
        expect(
            door(surfaces, { maxBytes: 12_345 }).description
        ).toContain(
            'This harness caps one view at 12345 encoded bytes unless you ask lower; ask higher and it still holds to that.'
        );

        // Unconfigured, and a configured 0 (which means "no tool target", the same answer as
        // the profile), must not promise a ceiling that does not exist.
        expect(USER_VIEW_METADATA.description).not.toContain('This harness caps');
        expect(door(surfaces, { maxBytes: 0 }).description).toBe(USER_VIEW_METADATA.description);
        expect(door(surfaces).description).toBe(USER_VIEW_METADATA.description);
    });

    it('promises only what the door controls, in the sentences §5.3 requires', () => {
        const description = USER_VIEW_METADATA.description;

        // The image plus the state identity, and the id it is addressed by.
        expect(description).toContain('return its CURRENT image');
        expect(description).toContain('the `revision` it depicts');

        // The trimmer is a MAY: the host can disable it and the shipped default is OFF, so a
        // promise would be a claim about a configuration this tool does not own.
        expect(description).toContain('the harness may withhold older duplicate views');
        expect(description).toContain('A different `region` or `maxBytes` is a different view');

        // Chromium is only needed to LOOK, and the remedy command is in the sentence.
        expect(description).toContain('`yarn playwright install chromium`');
        expect(description).toContain('`canvas` and `userDraw` keep working because drawing is a vector scene');

        // The cross-references are conditional, so a canvas-only harness never advertises a
        // `screenshot` it did not register.
        expect(description).toContain('when this harness has the browser tools');
        expect(description).toContain('a "browser-N" id is refused here on purpose');
    });
});
