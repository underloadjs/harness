// The surface module — the `user*` surface contract's barrel, and `userView`, the look
// door (2026-11-30 canvas-tool brief §5.3, §6.1, §7.4; task T8).
//
// WHY `userView` LIVES HERE AND NOT IN ./../canvas
// ------------------------------------------------
// `userView` is SURFACE-aware: its first act is to resolve `surfaceId` through the router
// and the second is to check the capability table. Only its third act happens to be
// canvas-specific, because v1 renders canvas and refuses a browser id (D5). A tool whose
// whole front half is about surfaces belongs next to the surface router, which is also
// where §6.1 puts it — and it keeps `./canvas/index.ts` free of the media pipeline that
// only this door needs.
//
// ONE IMAGE PIPELINE, NOT TWO (§7.4)
// ---------------------------------
// The registry's `render` already runs the existing `fitScreenshot` ladder (it is a capture
// source like any other, and the canvas' 4096 px ceiling keeps it under the 16,384 px
// capture ceiling, so a canvas NEVER tiles). What this file adds is only the media TAIL,
// and it is deliberately the same tail `screenshot` has: `clampTarget` → the same shared
// `attachmentFor` helper → `toolMedia(summary, attachments)`. That is why `src/server/**`
// and a host's media handling need no new case, and why `userView`'s attachment shape is
// byte-comparable with a screenshot's.
//
// THE STABLE-ARGUMENT CONTRACT (§2 — the load-bearing rule)
// ---------------------------------------------------------
// No volatile field exists in this schema: no nonce, no timestamp, no "now". Two calls with
// the same arguments ARE the same view, and that is the only reason the context trimmer's
// duplicate rule (when `dropDuplicateCalls` is enabled — it is OFF by default) can withhold
// the older images. The description therefore says the harness MAY withhold older duplicate
// views; it never promises the host enabled the trimmer, and it says plainly that a
// different `region` or `maxBytes` is a different view.
//
// Cross-references:
//   - ./router.ts                — `resolve`, the capability table, and the three verdicts
//   - ./../canvas/instances.ts   — the registry whose `render` runs the ladder and answers the
//                                  liveness verdicts (unknown id, disposed harness), and whose
//                                  `CanvasRenderedImage` carries the revision the image depicts
//   - ./../canvas/render.ts      — the renderer seam and the 30 000 ms session default
//   - ./../browser/fit.ts        — `clampTarget` (the one target formula)
//   - ./../browser/media.ts      — `attachmentFor`, the shared attachment shape extracted
//                                  from ./../browser/index.ts so one helper serves both
//                                  families (T5)
//   - ./../canvas/index.ts       — the `canvas`/`userDraw` doors that mint and move the id
//   - ./../runtime/userView.tool.ts — the zero-import entry whose literal is this metadata's
//                                  fallback
//   - ../../harness.ts           — registers the row under activation `canvas` and owns the
//                                  `runtime.userView` closure

import { tool, toolMedia } from '../../core';
import { HarnessError } from '../../util';
import { MAX_DOWNLOAD_ATTACHMENT_BYTES } from '../../shared/attachments';
import type {
    CanvasRegion,
    CanvasToolConfiguration,
    SurfaceKind,
    Tool,
    ToolMediaEnvelope,
    UserViewParameters,
    UserViewResult
} from '../../types';
import { clampTarget } from '../browser/fit';
import { attachmentFor } from '../browser/media';
import { DEFAULT_CANVAS_RENDER_TIMEOUT_MS } from '../canvas/render';
// The registry TYPE, for the guarded alias below. Type-only: this module keeps NO value import
// from ./../canvas at all, and the canvas module already reaches HERE (for `createUserViewTool`),
// so a value import back would be a cycle.
import type { CanvasInstanceRegistry } from '../canvas/instances';
// The schema pattern, read from the module that owns it: `userDraw`'s `surfaceId` and this
// one's are the same string, and the router is the only place either of them may change.
import { SURFACE_ID_PATTERN } from './router';
import type { SurfaceEntry, SurfaceRouter } from './router';

// The router and its vocabulary, re-exported so a host (and the tool barrel in
// ../../tools/index.ts) reaches the whole surface contract through one path (§9.3).
export {
    SURFACE_CAPABILITIES,
    SURFACE_ID_PATTERN,
    SURFACE_KINDS,
    createSurfaceRouter,
    surfaceIdShapeMessage,
    surfaceReservedMessage,
    surfaceUnconfiguredMessage
} from './router';
export type { SurfaceEntry, SurfaceRouter } from './router';

// The wire name — also the harness registry key and the descriptor label stem. It lives
// HERE because this is the door's home; the canvas module builds it through
// `createCanvasToolset` without ever naming it.
export const USER_VIEW_TOOL_NAME = 'userView';

// §5.3's tags. `eyes` is the verb a model types when it wants to LOOK, and it belongs to
// this row alone — `screenshot` already answers that query for a page, and the two
// descriptions cross-reference each other for exactly that reason (§5.5).
const USER_VIEW_TAGS: readonly string[] = [
    'canvas',
    'view',
    'screen',
    'preview',
    'observe',
    'screenshot',
    'visual',
    'eyes'
];

// `timeoutMs` bounds the render session (§5.3). The same [1000, 120000] window the browser
// family gives its capture door, and the same 30 000 ms default
// (./../canvas/render.ts:DEFAULT_CANVAS_RENDER_TIMEOUT_MS), because the work is the same
// shape: open a page, settle it, encode it.
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 120_000;

// ---------------------------------------------------------------------------
// Small total helpers
// ---------------------------------------------------------------------------

const fail = (message: string): never => {
    throw new HarnessError(message);
};

const quoted = (value: unknown): string => {
    if (typeof value === 'number' && !Number.isFinite(value)) return String(value);

    try {
        const json = JSON.stringify(value);

        return json === undefined ? String(value) : json;
    } catch {
        return String(value);
    }
};

const argumentRecord = (input: unknown): Record<string, unknown> =>
    input !== null && typeof input === 'object' && !Array.isArray(input)
        ? (input as Record<string, unknown>)
        : {};

// A `timeoutMs`, read the way ../browser/index.ts reads one: the bound is quoted in the
// refusal, and an absent value takes the documented default rather than 0 (a 0 would mean
// "no time at all" to every renderer).
const readTimeout = (value: unknown): number => {
    if (value === undefined) return DEFAULT_CANVAS_RENDER_TIMEOUT_MS;

    if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
        fail(`userView "timeoutMs" must be an integer between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}; got ${quoted(value)}.`);
    }

    // `fail` throws, so the guard above already guarantees a finite integer. The cast is the
    // browser family's own posture (../browser/index.ts:readBoundedNumber reads every bound
    // argument this way): the compiler cannot narrow through a `never`-returning helper call,
    // and duplicating the guard in a typed local would be a second place to be wrong.
    const timeoutMs = value as number;

    if (timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS) {
        fail(
            `userView "timeoutMs" is ${quoted(value)}, outside the range ${MIN_TIMEOUT_MS}-${MAX_TIMEOUT_MS}; make it smaller to bound the render, or larger to allow a slow host.`
        );
    }

    return timeoutMs;
};

// A `maxBytes`, validated as a number before it reaches `clampTarget`. §5.3 makes `0`
// meaningful ("the profile"), and `clampTarget` already treats a non-finite or negative
// figure as unset — refusing the shape here is about the SENTENCE, which names the argument,
// rather than about a silent default.
const readMaxBytes = (value: unknown): number | undefined => {
    if (value === undefined) return undefined;

    if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
        fail(`userView "maxBytes" must be an integer at or above 0; got ${quoted(value)}.`);
    }

    // Same narrowing note as `readTimeout`: the guard guarantees a non-negative integer, and the
    // cast is how this family carries that fact past a `never`-returning helper.
    return value as number;
};

// ---------------------------------------------------------------------------
// The metadata (§5.3)
// ---------------------------------------------------------------------------

// The configured description. What §5.3 requires it to name: the canvas id, the image
// result, the `region`/`maxBytes` options, the fact that this is the door that needs
// Chromium, and the "same arguments to refresh" rule. Two honesty rules are baked in:
//
//   - the trimmer is described as MAY ("the harness may withhold older duplicate views"),
//     never as a guarantee — the host can disable it, and the shipped default is OFF
//     (`DROP_DUPLICATE_CALLS_DEFAULT = false`), so a promise would be a lie about a
//     configuration this tool does not own;
//   - the browser cross-reference is stated CONDITIONALLY (§5.5): a browser-only harness
//     must not advertise a canvas tool it does not have, and a canvas-only harness must not
//     promise a `screenshot` it never registered. Both sentences are worded as "when this
//     harness has …".
const userViewDescriptionFor = (configuration: CanvasToolConfiguration): string => {
    // The configured encoding target, quoted only when the host actually set one. Naming a
    // number the host did not configure would be the description promising a ceiling that
    // `clampTarget` is about to negotiate away.
    const target =
        typeof configuration.maxBytes === 'number' &&
        Number.isFinite(configuration.maxBytes) &&
        configuration.maxBytes > 0
            ? ` This harness caps one view at ${Math.floor(configuration.maxBytes)} encoded bytes unless you ask lower; ask higher and it still holds to that.`
            : '';

    return [
        'Render a retained drawing surface and return its CURRENT image, by the id the `canvas` tool reported in `surfaceId` ("canvas-1"). The result is the image plus a one-line summary naming the `revision` it depicts and the `width`/`height` it depicts, so you know which state of the drawing you are looking at.',
        `This is the look door: \`userDraw\` answers with text only, so a draw-then-look loop calls this tool after each batch. \`region\` crops to a rectangle in canvas pixels and the image is that crop at its own size; \`maxBytes\` is an encoding target, and the harness chooses the format and scale that meet it.${target}`,
        'Call with the SAME arguments to refresh the view: the harness may withhold older duplicate views, so the newest one is what stays in context. A different `region` or `maxBytes` is a different view and is not deduplicated.',
        'Rendering needs the optional `playwright` package and Chromium (`yarn playwright install chromium`); on a host without them this tool refuses with that command, while `canvas` and `userDraw` keep working because drawing is a vector scene.',
        'For a live browser page use `screenshot` with `browserId` when this harness has the browser tools — a "browser-N" id is refused here on purpose, because `screenshot` owns the page camera.'
    ].join(' ');
};

// The schema (§5.3), verbatim in structure. NOTE what is absent: every volatile field. A
// nonce here would defeat the duplicate rule, which is the whole economy of the family.
const userViewParametersSchema = () => ({
    type: 'object',
    properties: {
        surfaceId: {
            type: 'string',
            pattern: SURFACE_ID_PATTERN,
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
            'required': ['x', 'y', 'width', 'height'],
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
            minimum: MIN_TIMEOUT_MS,
            maximum: MAX_TIMEOUT_MS,
            description: `Bounds the render session. Default ${DEFAULT_CANVAS_RENDER_TIMEOUT_MS}.`
        }
    },
    additionalProperties: false,
    'required': ['surfaceId']
});

const userViewMetadataFor = (configuration: CanvasToolConfiguration) => ({
    name: USER_VIEW_TOOL_NAME,
    description: userViewDescriptionFor(configuration),
    tags: [...USER_VIEW_TAGS],
    // SEARCHABLE: this row renders, so it can cost seconds, and a harness that declares it
    // on every request would pay for a browser the model may never ask for (§5.3).
    visibility: 'searchable' as const,
    mode: 'sync' as const,
    parameters: userViewParametersSchema()
});

// The static fallback the scanner reads, and the literal
// ../runtime/userView.tool.ts copies byte for byte.
export const USER_VIEW_METADATA = userViewMetadataFor({});

// ---------------------------------------------------------------------------
// The sentences a wrong surface earns (§5.3, §6.4)
// ---------------------------------------------------------------------------

// A browser id (§5.3, verbatim). It names the tool that owns the page camera and the field
// that field means there, so the caller does not have to guess that `screenshot` has a
// `browserId` argument.
const userViewSurfaceMessage = (kind: SurfaceKind, id: string): string =>
    `userView renders canvas surfaces; "${id}" is a ${kind} surface — capture it with screenshot and "browserId".`;

// A kind with no look capability at all. Every configured kind has `view: true` in the v1
// table (./router.ts), so this is the guard for a future kind rather than a live path: a
// `screenshot` sentence would send the caller to a tool that cannot see that surface either.
const userViewCapabilityMessage = (kind: SurfaceKind, id: string): string =>
    `userView needs a surface that can be rendered; "${id}" is a ${kind} surface and has no view capability.`;

// ---------------------------------------------------------------------------
// The factory (§5.3)
// ---------------------------------------------------------------------------

export type UserViewToolOptions = {
    // Required, as in `createUserDrawTool`: the door addresses a surface BY id, and without
    // the router it could not tell a canvas from a browser (§6.5).
    surfaces: SurfaceRouter;
    // Only `maxBytes` is read here: it is the middle clause of `clampTarget` (§7.4 step 2),
    // and the description quotes it when the host set one.
    configuration?: CanvasToolConfiguration;
};

export const createUserViewTool = (
    options: UserViewToolOptions
): Tool<UserViewParameters, ToolMediaEnvelope<UserViewResult>> => {
    const { surfaces, configuration = {} } = options;

    return tool<UserViewParameters, ToolMediaEnvelope<UserViewResult>>({
        ...userViewMetadataFor(configuration),

        execute: async ({ parameters: input, signal }) => {
            const args = argumentRecord(input);

            // 1. Resolve the surface. The router answers the shape, the reserved `game-`
            //    kind, and the "not configured" verdict — the same three sentences
            //    `userDraw` produces, from one source (§6.3).
            const entry: SurfaceEntry = surfaces.resolve(args.surfaceId as string);

            if (!entry.capabilities.view) fail(userViewCapabilityMessage(entry.kind, entry.id));

            // v1 renders canvas and nothing else (D5). A browser DOES have a `view`
            // capability — through `screenshot` — which is exactly why the sentence below
            // names that tool rather than claiming the surface cannot be seen.
            if (entry.kind !== 'canvas') fail(userViewSurfaceMessage(entry.kind, entry.id));

            const registry = entry.canvas;

            if (registry === undefined) {
                fail(
                    `userView cannot reach the canvas registry for "${entry.id}"; this harness resolved a canvas surface with no registry behind it.`
                );
            }

            // The guard above proved the registry exists; the alias is how this family states
            // that fact, because the compiler cannot narrow through a `never`-returning helper
            // (the same posture ../browser/index.ts takes for every bound argument).
            const canvas = registry as CanvasInstanceRegistry;

            const region = args.region as CanvasRegion | undefined;

            // 2. The target bytes, computed the way `screenshot` computes them (§7.4 step 2):
            //    caller → configuration → profile, then clamped to the profile. The fitter is
            //    never asked for a target the transport would drop on the way out.
            const targetBytes = clampTarget(
                readMaxBytes(args.maxBytes),
                configuration.maxBytes,
                MAX_DOWNLOAD_ATTACHMENT_BYTES
            );

            const timeoutMs = readTimeout(args.timeoutMs);

            // 3. The render, ON the canvas' own queue: the ladder, the liveness verdict, the
            //    region validation against the live scene (whose refusal quotes the canvas
            //    dimensions), the session close in a `finally`, and the failure sentence
            //    (`userView could not render <id> (…).`). A render failure never rolls back
            //    the drawing that is already committed.
            //
            // WHY NOTHING READS THE STATE FIRST (review findings F1 and F5)
            // -------------------------------------------------------------
            // An earlier revision of this door called `canvas.list()` here to get the
            // `revision`/geometry for the summary, and that ordering was wrong twice over:
            //
            //   - the summary was a moment stale. Another thread that queued a `userDraw`
            //     between that read and this task gets rasterized AT revision N+1 while the
            //     summary says N, which is exactly the sentence §5.3 forbids ("the revision it
            //     depicts"). Reading after the render instead races the other way — a draw that
            //    lands while the page is open moves the canvas past a picture already captured;
            //   - a disposed harness got the plain unknown-id sentence, which advises
            //     `action "start"` on a harness where `start` also refuses. Going through the
            //     registry means the registry's own disposed-aware `requireEntry` answers
            //     ("this harness is disposed, and a disposed harness does not re-spawn
            //     canvases"), and an id it never issued still gets the unknown-id sentence,
            //     before a Chromium page is opened for it.
            //
            // So the registry's result is the ONLY source of state identity here: `revision`,
            // `width` and `height` come back from inside the same queued task that rendered the
            // committed snapshot (./../canvas/instances.ts `CanvasRenderedImage`).
            const rendered = await canvas.render({
                id: entry.id,
                targetBytes,
                timeoutMs,
                ...(region === undefined ? {} : { region }),
                ...(signal === undefined ? {} : { signal })
            });

            // The image is the observation and the summary is its identity (§5.3): four fields,
            // no prose. With a `region` the geometry is the region's own — which the registry
            // already computed, so the summary and the crop cannot drift — and the same numbers
            // go back in as `region` on the next look.
            const summary: UserViewResult = {
                surfaceId: entry.id,
                revision: rendered.revision,
                width: rendered.width,
                height: rendered.height
            };

            // 4. The media tail, shared with `screenshot` down to the helper: the geometry the
            //    summary reports above, the same attachment shape the validator demands, and
            //    the canvas id as the file stem so one view of `canvas-1` is honestly named
            //    `canvas-1.png` instead of pretending to be a page capture. A second view of
            //    a tiled ladder rung would be `canvas-1-2.png`; a canvas never tiles today
            //    (4096 px is under the 16,384 px capture ceiling), so exactly one attachment
            //    comes back in v1.
            return toolMedia(
                summary,
                rendered.images.map((image, index) => attachmentFor(image, index, entry.id))
            );
        }
    });
};
