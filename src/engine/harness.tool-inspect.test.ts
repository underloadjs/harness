// D1/D2 bounded inspection (2026-12-01): one oversized row or field must never make a
// model-facing registry answer undeliverable, and every omitted byte must stay
// recoverable at full fidelity.
//
// THE TWO DEFECTS THIS FILE PINS
// ------------------------------
//   - D1: `toolManage details` cloned the whole `parameters` schema into one document,
//     and `source` cloned the whole module text plus captured dependency text. A tool
//     whose schema/description/body exceeds the 32,768-byte model delivery budget
//     (./core/result-budget.ts:231) produced a JSON document that `boundToolResult`
//     REFUSES whole (./core/result-budget.ts:705-740): the caller got a refusal sentence
//     and no bytes. The `offset`/`limit` the schema declared were inert here, and the
//     refusal's generic "narrower fields" named an argument this schema did not have.
//   - D2: `toolManage list` (and `toolList`'s default `name+description` page) dropped
//     rows only while `rows.length > 1`, so a SINGLE oversized row reached delivery
//     as-is. The whole page — cursor included — was then refused, and every row after
//     that index was unreachable by a model following `nextOffset`.
//
// THE CONTRACT PINNED HERE (also documented in ./core/tool-inspect.ts):
//   - small answers are byte-identical to the runtime's own rows (no marker, no key);
//   - an oversized row is bounded by WITHHOLDING whole fields, named in
//     `fieldsWithheld` as `{ bytes, form, fetch }`, never by clipping one into a field a
//     caller could mistake for the value;
//   - `field` + `startByte`/`maxBytes` fetches one field as a resumable UTF-8 BYTE
//     window (`offset`/`bytes`/`totalBytes`/`hasMore`/`nextOffset`, `offsetAligned` when
//     a requested offset was advanced to a character boundary);
//   - every produced page and window is delivered by `boundToolResult` byte for byte,
//     and the walk reaches every tool name exactly once in registration order.
//
// THE FIXTURES ARE BIGGER THAN THE BUG NEEDS ON PURPOSE: 40 KiB of schema, 40 KiB of
// description, 40 KiB of module text and 40 KiB of dependency text are each over the
// delivery cap by themselves, so no assertion depends on the page order accidentally
// isolating a row. Expected content is always derived from the fixture literal, never
// echoed back from the call under test.

import { describe, expect, it } from 'vitest';
import { agent, harness, tool } from './index';
import type { HarnessStream } from './index';
import type { HarnessToolManageParameters } from './types';
import {
    INSPECTION_DELIVERY_BUDGET_BYTES,
    INSPECTION_WINDOW_DEFAULT_BYTES,
    INSPECTION_WINDOW_MAX_BYTES,
    MODEL_TOOL_RESULT_BUDGET_BYTES,
    boundToolResult,
    modelPayloadBytes,
    utf8ByteLength
} from './core';
import {
    TOOL_LIST_MAX_LIMIT,
    TOOL_LIST_PAGE_BUDGET_BYTES
} from './tools/runtime/toolList.tool';
import { TOOL_MANAGE_LIST_MAX_LIMIT, TOOL_MANAGE_LIST_PAGE_BUDGET_BYTES } from './tools/runtime/toolManage.tool';

const stream: HarnessStream = async function* () {
    yield { type: 'text', delta: 'ok' };
    yield { type: 'done', stopReason: 'stop', toolCalls: [] };
};

const brain = () => agent({ model: 'test/model', stream });

// A schema FAR over the delivery cap: 40 properties x ~1 KB of description. Written as
// a literal builder so the expected window reassembly is `JSON.stringify` of THIS value.
const hugeSchema = (tag: string): Record<string, unknown> => ({
    type: 'object',
    properties: Object.fromEntries(
        Array.from({ length: 40 }, (_, index) => [
            `p${index}`,
            { type: 'string', description: `${tag} field ${index} ${'s'.repeat(1000)}` }
        ])
    ),
    required: [],
    additionalProperties: false
});

const HUGE_SCHEMA = hugeSchema('huge');
const HUGE_SCHEMA_TEXT = JSON.stringify(HUGE_SCHEMA);
// UTF-8 bytes, independent of `utf8ByteLength` so the expectation is not the
// implementation measuring itself.
const HUGE_SCHEMA_BYTES = Buffer.byteLength(HUGE_SCHEMA_TEXT, 'utf8');

// 20,000 x U+03A9: 40,000 UTF-8 bytes but 20,000 UTF-16 code units, so a byte cursor and
// a character cursor disagree by construction. Every expected slice below is derived
// from this literal (a 2-byte BMP character slices cleanly by code unit too).
const HUGE_DESCRIPTION = 'Ω'.repeat(20_000);
const HUGE_DESCRIPTION_BYTES = Buffer.byteLength(HUGE_DESCRIPTION, 'utf8');

const unicodeDescription = 'a😀b';

// F2: a lone HIGH surrogate at code unit 5, then 40,000 ASCII units. UTF-8 cannot carry
// the surrogate, but `JSON.stringify` renders it as the six-character `\ud800` escape, so
// the JSON text is lossless. Expected values are derived from this literal with
// `JSON.stringify`/`Buffer.byteLength`, never from a call under test.
const ILL_FORMED_DESCRIPTION = `Omega${'\ud800'}${'A'.repeat(40_000)}`;
const ILL_FORMED_DESCRIPTION_JSON = JSON.stringify(ILL_FORMED_DESCRIPTION);
const ILL_FORMED_DESCRIPTION_BYTES = Buffer.byteLength(ILL_FORMED_DESCRIPTION_JSON, 'utf8');

const wireBytes = (value: unknown): number => modelPayloadBytes(JSON.stringify(value));

// THE ACTUAL MODEL DELIVERY SEAM (./harness.ts:12488-12503 serializes the tool result
// and hands the text to `boundToolResult`). Every produced answer below must come back
// with no rejection and with its content EXACTLY the serialized result.
const deliverExact = (value: unknown): void => {
    const delivered = boundToolResult(JSON.stringify(value));

    expect(delivered.truncated).toBe(false);
    expect(delivered.rejected).toBeUndefined();
    expect(delivered.content).toBe(JSON.stringify(value));
};

// Five fixtures after the 16 harness-owned kernel rows, so the oversized rows sit in the
// MIDDLE of the registry with ordinary rows on both sides (indices 16-20):
//   16 beforeInspect, 17 hugeSchema, 18 hugeText, 19 unicode, 20 afterInspect.
const fixture = () =>
    harness({
        agents: { writer: brain() },
        presets: false,
        tools: {
            beforeInspect: tool({
                name: 'beforeInspect',
                description: 'Before the oversized fixture.',
                tags: ['fixture'],
                execute: () => 'before'
            }),
            hugeSchema: tool({
                name: 'hugeSchema',
                description: 'Huge schema fixture.',
                tags: ['fixture'],
                parameters: HUGE_SCHEMA,
                execute: () => 'schema'
            }),
            hugeText: tool({
                name: 'hugeText',
                description: HUGE_DESCRIPTION,
                tags: ['fixture'],
                execute: () => 'text'
            }),
            unicode: tool({
                name: 'unicode',
                description: unicodeDescription,
                tags: ['fixture'],
                execute: () => 'unicode'
            }),
            afterInspect: tool({
                name: 'afterInspect',
                description: 'After the oversized fixture.',
                tags: ['fixture'],
                execute: () => 'after'
            })
        }
    });

// A second, independent registry for F2 (ill-formed UTF-16). Kept apart from `fixture()`
// so the paging indexes asserted above do not move: kernel rows 0-15, then
// smallIllFormed (16) and illFormed (17).
const illFormedHarness = () =>
    harness({
        agents: { writer: brain() },
        presets: false,
        tools: {
            smallIllFormed: tool({
                name: 'smallIllFormed',
                description: `a${'\ud800'}b`,
                tags: ['fixture'],
                execute: () => 'small'
            }),
            illFormed: tool({
                name: 'illFormed',
                description: ILL_FORMED_DESCRIPTION,
                tags: ['fixture'],
                execute: () => 'big'
            })
        }
    });

// The exact marker shape. `fetch` is EXECUTABLE (F1): `fetch.tool` names the entry and
// `fetch.arguments` is its parameter object, so `executeTool(fetch.tool,
// fetch.arguments)` is window 0. Every key inside `arguments` exists in the toolManage
// schema (F14's rule for refusal advice, ./core/result-budget.ts:527-568).
const withheldMarker = (
    operation: 'details' | 'source',
    name: string,
    field: string,
    bytes: number,
    form: 'text' | 'json'
) => ({
    bytes,
    form,
    fetch: {
        tool: 'toolManage' as const,
        arguments: { operation, name, field }
    }
});

describe('registry inspection bounds (D1/D2)', () => {
    it('leaves a small details/source answer byte-identical to the runtime row', async () => {
        const writer = fixture();

        // BACKWARD COMPATIBILITY: a row inside the delivery budget gets no marker, no
        // extra key, no paging envelope — exactly the runtime's own detached answer.
        const details = await writer.executeTool('toolManage', {
            operation: 'details',
            name: 'beforeInspect'
        });

        expect(details).toEqual(
            writer.runtime.manageTool(undefined, { operation: 'details', name: 'beforeInspect' })
        );
        expect(details).toEqual({
            name: 'beforeInspect',
            description: 'Before the oversized fixture.',
            tags: ['fixture'],
            visibility: 'searchable',
            enabled: false,
            hasSource: false
        });
        deliverExact(details);

        // Shipped tools whose details row already fit stay whole too: the largest row in
        // the whole catalogue is `records` at 27,206 payload bytes, under the 32,768-byte
        // delivery cap, and it must not grow a `parameters` marker it never needed.
        const shipped = harness({ agents: { writer: brain() } });
        const records = await shipped.executeTool('toolManage', {
            operation: 'details',
            name: 'records'
        });

        expect(records).toEqual(
            shipped.runtime.manageTool(undefined, { operation: 'details', name: 'records' })
        );
        expect(records).not.toHaveProperty('fieldsWithheld');
        // T5 (2026-12-01, records defects D1-D7): +1,803 — the `records` row's own entry
        // description (+39, the `required` + `default` sentence) plus its schema leg
        // (+1,764: the typed `count` `oneOf`, the `required`/`default` and `getOnly`
        // wording, and `drop`'s exclusive-operation rule). 24,817 -> 26,620.
        // T11 (2026-12-01, D2 wording review): +586 = +446 (the row's `since` PARAMETER
        // description now defines `oldestAvailableRev` as the RESUME FLOOR — the oldest
        // retained event, or the collection's `storeRev` when the window is EMPTY — instead
        // of only "the oldest revision the retained window holds", and says the value is "a
        // legal `since`" rather than "you are current": `since` is exclusive at the floor, so
        // a non-empty window's floor resumes one event late) + 140 (the same correction in the
        // row's own entry description, which repeats the claim). 26,620 -> 27,206, re-probed
        // deterministically with `Temp/t11/probe-inspect.ts`. The row is still under the
        // delivery cap, which is the property this assertion protects.
        expect(wireBytes(records)).toBe(27206);
        deliverExact(records);

        // `source` is the same contract: a small captured revision is returned as-is.
        const source = await writer.executeTool('toolManage', {
            operation: 'source',
            name: 'toolList'
        });

        expect(source).toEqual(
            writer.runtime.manageTool(undefined, { operation: 'source', name: 'toolList' })
        );
        deliverExact(source);
    });

    it('declares the window bounds and units the runtime actually applies', async () => {
        const writer = fixture();
        const properties = (writer.tools.toolManage.parameters as Record<string, any>).properties;

        // The schema IS the wire contract: these literals are what the manifest ships, and
        // the constants `execute` clamps to are pinned equal to them here — the same rule
        // the toolList schema test applies to its paging bounds (the manifest generator
        // reads this file through the AST and never evaluates an identifier).
        expect(properties.field).toEqual({
            type: 'string',
            description:
                'details/source only: return ONE top-level field as a bounded byte window instead of the whole row - e.g. "description", "parameters", "moduleText", "source", "dependencies". An oversized answer names each omitted field in `fieldsWithheld` with its byte size and an executable `fetch` envelope: call `executeTool(fetch.tool, fetch.arguments)` for window 0. A `form: "json"` window is JSON text (an object/array field, or a string that is not well-formed UTF-16): concatenate the windows, then `JSON.parse`.'
        });
        expect(properties.startByte).toEqual({
            type: 'integer',
            minimum: 0,
            description:
                'With `field` (details/source): 0-based UTF-8 BYTE offset into the field\'s text (a string is its own text; any other value is its compact JSON text). Default 0. An offset inside a multi-byte character advances to the next character boundary and `offset` reports the byte used (`offsetAligned: true`); an offset past the end is an error quoting `totalBytes`. Continue with the previous answer\'s `nextOffset`.'
        });
        expect(properties.maxBytes).toEqual({
            type: 'integer',
            minimum: 1,
            maximum: 65536,
            description:
                'With `field` (details/source): most UTF-8 bytes to return, 1-65536 (default 16384). The window is also capped so the answer fits delivery, so `bytes` can be smaller than this. `bytes`, `totalBytes`, `hasMore` and `nextOffset` are UTF-8 bytes of the field text, not characters.'
        });

        // No `default` keyword on either window cursor: a client that auto-fills defaults
        // would then attach `maxBytes` to an ordinary `details` call, which the runtime
        // refuses (a window needs an explicit `field`). The defaults live in the prose.
        expect(properties.startByte).not.toHaveProperty('default');
        expect(properties.maxBytes).not.toHaveProperty('default');

        expect(INSPECTION_WINDOW_DEFAULT_BYTES).toBe(16384);
        expect(INSPECTION_WINDOW_MAX_BYTES).toBe(65536);
        expect(properties.maxBytes.maximum).toBe(INSPECTION_WINDOW_MAX_BYTES);
        expect(INSPECTION_DELIVERY_BUDGET_BYTES).toBe(MODEL_TOOL_RESULT_BUDGET_BYTES);

        // F3: the UNDERLOAD parameter TYPE mirrors the schema, so a lane/host that forwards
        // the same object can name the window arguments without a cast. Exercised by a real
        // call so the type is part of a compiling, running contract rather than a comment.
        const typedWindow: HarnessToolManageParameters = {
            operation: 'details',
            name: 'hugeText',
            field: 'description',
            startByte: 0,
            maxBytes: INSPECTION_WINDOW_DEFAULT_BYTES
        };

        expect(await writer.executeTool('toolManage', typedWindow)).toMatchObject({
            form: 'text',
            offset: 0,
            bytes: INSPECTION_WINDOW_DEFAULT_BYTES,
            totalBytes: HUGE_DESCRIPTION_BYTES,
            hasMore: true
        });
    });

    it('bounds a schema over the delivery cap and reassembles it exactly through windows', async () => {
        const writer = fixture();

        // THE PREMISE, measured: the runtime's own details row is over the cap and the
        // delivery seam refuses the whole document (the pre-fix answer).
        const raw = writer.runtime.manageTool(undefined, {
            operation: 'details',
            name: 'hugeSchema'
        });

        expect(wireBytes(raw)).toBeGreaterThan(MODEL_TOOL_RESULT_BUDGET_BYTES);
        expect(boundToolResult(JSON.stringify(raw)).rejected?.reason).toBe('oversized-json');

        // THE FIX: the model-facing row is bounded and DELIVERABLE. The 42,255-byte schema
        // is ABSENT (not clipped) and named with its size, text form and the exact call
        // that windows it.
        const details = await writer.executeTool('toolManage', {
            operation: 'details',
            name: 'hugeSchema'
        });

        expect(details).toEqual({
            name: 'hugeSchema',
            description: 'Huge schema fixture.',
            tags: ['fixture'],
            visibility: 'searchable',
            enabled: false,
            hasSource: false,
            fieldsWithheld: {
                parameters: withheldMarker('details', 'hugeSchema', 'parameters', HUGE_SCHEMA_BYTES, 'json')
            },
            budgetTruncated: true
        });
        // F1 (T10): the marker's executable `fetch` envelope nests the argument object
        // (`{ tool, arguments: {...} }`), which costs the 16 payload bytes of
        // `"arguments":{}` on any row carrying one marker.
        expect(wireBytes(details)).toBe(381);
        deliverExact(details);

        // THE RECOVERY: three default windows reassemble the schema's exact JSON text.
        const window0 = await writer.executeTool('toolManage', {
            operation: 'details',
            name: 'hugeSchema',
            field: 'parameters'
        });

        expect(window0).toEqual({
            name: 'hugeSchema',
            field: 'parameters',
            form: 'json',
            offset: 0,
            // The schema text is pure ASCII, so 16,384 bytes are 16,384 code units: the
            // expected slice is derivable from the fixture literal without re-slicing
            // by UTF-8 in the test.
            bytes: INSPECTION_WINDOW_DEFAULT_BYTES,
            totalBytes: HUGE_SCHEMA_BYTES,
            hasMore: true,
            nextOffset: INSPECTION_WINDOW_DEFAULT_BYTES,
            text: HUGE_SCHEMA_TEXT.slice(0, INSPECTION_WINDOW_DEFAULT_BYTES)
        });
        expect(wireBytes(window0)).toBe(17049);
        deliverExact(window0);

        // The marker's `fetch` is a real, executable call: both halves are used verbatim.
        const marker = (details as {
            fieldsWithheld: Record<string, { fetch: { tool: string; arguments: Record<string, unknown> } }>;
        }).fieldsWithheld.parameters;

        expect(marker.fetch.tool).toBe('toolManage');
        expect(await writer.executeTool(marker.fetch.tool, marker.fetch.arguments)).toEqual(window0);

        // F1 (T10): the ENVELOPE itself is not a parameter object. Passing it verbatim —
        // the way a caller might read `fetch` as "the arguments" — fails cleanly on the
        // closed schema (`operation` lives under `arguments`) instead of silently
        // inspecting something else.
        await expect(
            writer.executeTool('toolManage', marker.fetch as unknown as Record<string, unknown>)
        ).rejects.toThrow('$.operation is required.');

        // The exact defect T8 measured: the OLD flat marker spread its arguments beside
        // `tool`. That shape still fails on the closed schema, so the fix is a shape
        // change, not merely a convention note.
        const legacyFlatFetch = { tool: 'toolManage', ...marker.fetch.arguments };

        await expect(writer.executeTool('toolManage', legacyFlatFetch)).rejects.toThrow(
            '$ must not include the additional property "tool".'
        );

        const window1 = (await writer.executeTool('toolManage', {
            operation: 'details',
            name: 'hugeSchema',
            field: 'parameters',
            startByte: (window0 as { nextOffset: number }).nextOffset
        })) as Record<string, unknown>;

        expect(window1).toEqual({
            name: 'hugeSchema',
            field: 'parameters',
            form: 'json',
            offset: INSPECTION_WINDOW_DEFAULT_BYTES,
            bytes: INSPECTION_WINDOW_DEFAULT_BYTES,
            totalBytes: HUGE_SCHEMA_BYTES,
            hasMore: true,
            nextOffset: 2 * INSPECTION_WINDOW_DEFAULT_BYTES,
            text: HUGE_SCHEMA_TEXT.slice(INSPECTION_WINDOW_DEFAULT_BYTES, 2 * INSPECTION_WINDOW_DEFAULT_BYTES)
        });
        deliverExact(window1);

        const window2 = (await writer.executeTool('toolManage', {
            operation: 'details',
            name: 'hugeSchema',
            field: 'parameters',
            startByte: (window1 as { nextOffset: number }).nextOffset
        })) as Record<string, unknown>;

        expect(window2).toEqual({
            name: 'hugeSchema',
            field: 'parameters',
            form: 'json',
            offset: 2 * INSPECTION_WINDOW_DEFAULT_BYTES,
            bytes: HUGE_SCHEMA_BYTES - 2 * INSPECTION_WINDOW_DEFAULT_BYTES,
            totalBytes: HUGE_SCHEMA_BYTES,
            hasMore: false,
            text: HUGE_SCHEMA_TEXT.slice(2 * INSPECTION_WINDOW_DEFAULT_BYTES)
        });
        expect(window2).not.toHaveProperty('nextOffset');
        deliverExact(window2);

        // Full fidelity: the concatenation IS the schema text, and parsing it gives back
        // the fixture's own value key for key.
        const reassembled = [window0, window1, window2]
            .map((window) => (window as { text: string }).text)
            .join('');

        expect(reassembled).toBe(HUGE_SCHEMA_TEXT);
        expect(JSON.parse(reassembled)).toEqual(HUGE_SCHEMA);
    });

    it('windows a multibyte description by byte, with honest boundaries and cursors', async () => {
        const writer = fixture();

        // The details row is bounded the same way, and the withheld marker's byte count
        // is the field's UTF-8 size (40,000), not its 20,000 code units.
        const details = (await writer.executeTool('toolManage', {
            operation: 'details',
            name: 'hugeText'
        })) as Record<string, unknown>;

        expect(details).toEqual({
            name: 'hugeText',
            tags: ['fixture'],
            visibility: 'searchable',
            enabled: false,
            hasSource: false,
            fieldsWithheld: {
                description: withheldMarker('details', 'hugeText', 'description', HUGE_DESCRIPTION_BYTES, 'text')
            },
            budgetTruncated: true
        });
        expect(HUGE_DESCRIPTION_BYTES).toBe(40000);
        deliverExact(details);

        // DEFAULT WINDOW: 16,384 bytes = 8,192 of the 2-byte characters.
        const window0 = await writer.executeTool('toolManage', {
            operation: 'details',
            name: 'hugeText',
            field: 'description'
        });

        expect(window0).toEqual({
            name: 'hugeText',
            field: 'description',
            form: 'text',
            offset: 0,
            bytes: INSPECTION_WINDOW_DEFAULT_BYTES,
            totalBytes: HUGE_DESCRIPTION_BYTES,
            hasMore: true,
            nextOffset: INSPECTION_WINDOW_DEFAULT_BYTES,
            text: HUGE_DESCRIPTION.slice(0, INSPECTION_WINDOW_DEFAULT_BYTES / 2)
        });
        expect((window0 as { text: string }).text.length).toBe(8192);
        expect(wireBytes(window0)).toBe(16553);
        deliverExact(window0);

        // Walking the cursor reassembles the field exactly; each page starts where the
        // previous `nextOffset` said, so no byte is skipped or repeated.
        let cursor = (window0 as { nextOffset: number }).nextOffset;
        let reassembled = (window0 as { text: string }).text;
        const pages: Record<string, unknown>[] = [window0 as Record<string, unknown>];

        while (cursor < HUGE_DESCRIPTION_BYTES) {
            const page = (await writer.executeTool('toolManage', {
                operation: 'details',
                name: 'hugeText',
                field: 'description',
                startByte: cursor
            })) as Record<string, unknown>;

            pages.push(page);
            const text = page.text as string;

            reassembled += text;
            expect(page.offset).toBe(cursor);
            expect(page.bytes).toBe(Buffer.byteLength(text, 'utf8'));
            expect(cursor + (page.bytes as number)).toBeLessThanOrEqual(HUGE_DESCRIPTION_BYTES);
            cursor = page.hasMore ? (page.nextOffset as number) : HUGE_DESCRIPTION_BYTES;
        }

        expect(pages).toHaveLength(3);
        expect(pages[1]).toEqual({
            name: 'hugeText',
            field: 'description',
            form: 'text',
            offset: 16384,
            bytes: 16384,
            totalBytes: 40000,
            hasMore: true,
            nextOffset: 32768,
            text: HUGE_DESCRIPTION.slice(8192, 16384)
        });
        expect(pages[2]).toEqual({
            name: 'hugeText',
            field: 'description',
            form: 'text',
            offset: 32768,
            bytes: 7232,
            totalBytes: 40000,
            hasMore: false,
            text: HUGE_DESCRIPTION.slice(16384)
        });
        expect(reassembled).toBe(HUGE_DESCRIPTION);

        // A request for "the whole field" is still bounded by the DELIVERY budget, so an
        // escape-free 40,000-byte field comes back as the largest window that fits: 32,400
        // bytes, with the envelope overhead included in the measured 32,569 payload bytes.
        const wide = await writer.executeTool('toolManage', {
            operation: 'details',
            name: 'hugeText',
            field: 'description',
            maxBytes: INSPECTION_WINDOW_MAX_BYTES
        });

        expect(wide).toEqual({
            name: 'hugeText',
            field: 'description',
            form: 'text',
            offset: 0,
            bytes: 32400,
            totalBytes: 40000,
            hasMore: true,
            nextOffset: 32400,
            text: HUGE_DESCRIPTION.slice(0, 16200)
        });
        expect(wireBytes(wide)).toBe(32569);
        expect(wireBytes(wide)).toBeLessThanOrEqual(MODEL_TOOL_RESULT_BUDGET_BYTES);
        deliverExact(wide);

        // A ONE-CHARACTER request still moves the cursor (the floor rule): maxBytes 1 asks
        // for half of the first 2-byte character, so the answer carries that whole
        // character rather than stalling on `bytes: 0`.
        const floor = await writer.executeTool('toolManage', {
            operation: 'details',
            name: 'hugeText',
            field: 'description',
            maxBytes: 1
        });

        expect(floor).toEqual({
            name: 'hugeText',
            field: 'description',
            form: 'text',
            offset: 0,
            bytes: 2,
            totalBytes: 40000,
            hasMore: true,
            nextOffset: 2,
            text: 'Ω'
        });

        // AN OFFSET INSIDE A CHARACTER advances to the next boundary and reports the byte
        // it actually used. Byte 1 is inside the first Ω (bytes 0-1).
        expect(
            await writer.executeTool('toolManage', {
                operation: 'details',
                name: 'hugeText',
                field: 'description',
                startByte: 1,
                maxBytes: 8
            })
        ).toEqual({
            name: 'hugeText',
            field: 'description',
            form: 'text',
            offset: 2,
            offsetAligned: true,
            bytes: 8,
            totalBytes: 40000,
            hasMore: true,
            nextOffset: 10,
            text: HUGE_DESCRIPTION.slice(1, 5)
        });

        // The SAME rule on an astral character: the emoji occupies bytes 1-4, so an
        // offset of 2 (inside it) advances to 'b' at byte 5, and a 3-byte request that
        // cannot hold the emoji returns the whole emoji instead of a replacement char.
        expect(
            await writer.executeTool('toolManage', {
                operation: 'details',
                name: 'unicode',
                field: 'description',
                startByte: 2,
                maxBytes: 16
            })
        ).toEqual({
            name: 'unicode',
            field: 'description',
            form: 'text',
            offset: 5,
            offsetAligned: true,
            bytes: 1,
            totalBytes: 6,
            hasMore: false,
            text: 'b'
        });
        expect(
            await writer.executeTool('toolManage', {
                operation: 'details',
                name: 'unicode',
                field: 'description',
                startByte: 1,
                maxBytes: 3
            })
        ).toEqual({
            name: 'unicode',
            field: 'description',
            form: 'text',
            offset: 1,
            bytes: 4,
            totalBytes: 6,
            hasMore: true,
            nextOffset: 5,
            text: '😀'
        });

        // EOF is a TERMINAL empty window at the exact end and a clean refusal past it:
        // an empty answer can never be mistaken for an empty field because `totalBytes`
        // is still reported.
        expect(
            await writer.executeTool('toolManage', {
                operation: 'details',
                name: 'unicode',
                field: 'description',
                startByte: 6
            })
        ).toEqual({
            name: 'unicode',
            field: 'description',
            form: 'text',
            offset: 6,
            bytes: 0,
            totalBytes: 6,
            hasMore: false,
            text: ''
        });
        await expect(
            writer.executeTool('toolManage', {
                operation: 'details',
                name: 'unicode',
                field: 'description',
                startByte: 7
            })
        ).rejects.toThrow('Window offset 7 is past the end of "description" (6 bytes). Use an offset from 0 to 6.');

        // INVALID/NARROWING INPUT: a field the row does not carry is named against the
        // fields it DOES carry, and the window arguments are refused where they would be
        // inert rather than silently ignored.
        await expect(
            writer.executeTool('toolManage', {
                operation: 'details',
                name: 'hugeText',
                field: 'moduleText'
            })
        ).rejects.toThrow(
            'toolManage details has no field "moduleText". Available fields: name, description, tags, visibility, enabled, hasSource.'
        );
        await expect(
            writer.executeTool('toolManage', { operation: 'details', name: 'hugeText', startByte: 0 })
        ).rejects.toThrow(
            'toolManage `startByte`/`maxBytes` window one field and require `field` (details/source only).'
        );
        await expect(
            writer.executeTool('toolManage', { operation: 'list', field: 'description' })
        ).rejects.toThrow(
            'toolManage `field`/`startByte`/`maxBytes` apply to operation "details" or "source" only; use `offset`/`limit` for a "list" page.'
        );
        await expect(
            writer.executeTool('toolManage', { operation: 'details', name: 'hugeText', field: '' })
        ).rejects.toThrow(
            'toolManage `field` must be a non-empty string naming one field of the details/source answer.'
        );

        // Schema bounds are literal and enforced before the tool runs.
        await expect(
            writer.executeTool('toolManage', {
                operation: 'details',
                name: 'hugeText',
                field: 'description',
                maxBytes: 0
            })
        ).rejects.toThrow('$.maxBytes must be >= 1.');
        await expect(
            writer.executeTool('toolManage', {
                operation: 'details',
                name: 'hugeText',
                field: 'description',
                maxBytes: INSPECTION_WINDOW_MAX_BYTES + 1
            })
        ).rejects.toThrow(`$.maxBytes must be <= ${INSPECTION_WINDOW_MAX_BYTES}.`);
        await expect(
            writer.executeTool('toolManage', {
                operation: 'details',
                name: 'hugeText',
                field: 'description',
                startByte: -1
            })
        ).rejects.toThrow('$.startByte must be >= 0.');

    });

    it('keeps ill-formed UTF-16 lossless through JSON-form windows (F2)', async () => {
        const writer = illFormedHarness();

        // THE PLATFORM CONSTRAINT the JSON form exists for: UTF-8 has no encoding for an
        // unpaired surrogate, so a text-form window would deliver U+FFFD instead of the
        // code unit. `JSON.stringify`'s ES2019 escaping is lossless, which is what
        // `form: "json"` uses.
        const lossy = new TextDecoder().decode(new TextEncoder().encode(ILL_FORMED_DESCRIPTION));

        expect(lossy).not.toBe(ILL_FORMED_DESCRIPTION);
        expect(lossy).toContain('\ufffd');
        expect(JSON.parse(ILL_FORMED_DESCRIPTION_JSON)).toBe(ILL_FORMED_DESCRIPTION);
        expect(ILL_FORMED_DESCRIPTION.length).toBe(40_006);
        expect(ILL_FORMED_DESCRIPTION_BYTES).toBe(40_013);

        // A SMALL ill-formed description is UNCHANGED: returned whole, exactly the runtime
        // row, no marker. The harness's own serializer escapes the lone surrogate, so
        // delivery is still byte-for-byte.
        const runtimeSmall = writer.runtime.manageTool(undefined, {
            operation: 'details',
            name: 'smallIllFormed'
        });
        const small = await writer.executeTool('toolManage', {
            operation: 'details',
            name: 'smallIllFormed'
        });

        expect(small).toEqual(runtimeSmall);
        expect((small as { description: string }).description).toBe(`a${'\ud800'}b`);
        expect((small as { description: string }).description.charCodeAt(1)).toBe(0xd800);
        expect(small).not.toHaveProperty('fieldsWithheld');
        deliverExact(small);

        // The same row in `toolList`'s default projection is unchanged too.
        const listed = await writer.executeTool('toolList', { offset: 16, limit: 1 });

        expect(listed).toEqual({
            tools: [{ name: 'smallIllFormed', description: `a${'\ud800'}b` }],
            page: { offset: 16, limit: 1, hasMore: true, nextOffset: 17 }
        });
        deliverExact(listed);

        // PREMISE: the 40,006-code-unit description is over the delivery cap and refused.
        const raw = writer.runtime.manageTool(undefined, {
            operation: 'details',
            name: 'illFormed'
        });

        expect(boundToolResult(JSON.stringify(raw)).rejected?.reason).toBe('oversized-json');

        // BOUNDED ROW: `form: "json"` (the text form cannot carry the code unit) and
        // `bytes` is the JSON TEXT's UTF-8 size — 40,013, not the 40,006 code units and
        // not the 40,008 UTF-8 bytes a lossy encode reports. The marker and the window
        // `totalBytes` therefore agree by construction.
        const details = await writer.executeTool('toolManage', {
            operation: 'details',
            name: 'illFormed'
        });

        expect(details).toEqual({
            name: 'illFormed',
            tags: ['fixture'],
            visibility: 'searchable',
            enabled: false,
            hasSource: false,
            fieldsWithheld: {
                description: withheldMarker(
                    'details',
                    'illFormed',
                    'description',
                    ILL_FORMED_DESCRIPTION_BYTES,
                    'json'
                )
            },
            budgetTruncated: true
        });
        deliverExact(details);

        // WINDOWS: JSON text. The fixture is ASCII ONCE stringified (the surrogate is the
        // six-character escape), so a byte offset and a code-unit slice agree and the
        // expected prefix comes straight from `JSON.stringify` of the fixture.
        const window0 = await writer.executeTool('toolManage', {
            operation: 'details',
            name: 'illFormed',
            field: 'description'
        });

        expect(window0).toEqual({
            name: 'illFormed',
            field: 'description',
            form: 'json',
            offset: 0,
            bytes: INSPECTION_WINDOW_DEFAULT_BYTES,
            totalBytes: ILL_FORMED_DESCRIPTION_BYTES,
            hasMore: true,
            nextOffset: INSPECTION_WINDOW_DEFAULT_BYTES,
            text: ILL_FORMED_DESCRIPTION_JSON.slice(0, INSPECTION_WINDOW_DEFAULT_BYTES)
        });
        expect(wireBytes(window0)).toBe(16560);
        deliverExact(window0);

        let cursor = (window0 as { nextOffset: number }).nextOffset;
        let jsonText = (window0 as { text: string }).text;
        let pages = 1;

        while (cursor < ILL_FORMED_DESCRIPTION_BYTES) {
            const page = (await writer.executeTool('toolManage', {
                operation: 'details',
                name: 'illFormed',
                field: 'description',
                startByte: cursor
            })) as Record<string, unknown>;

            expect(page.form).toBe('json');
            expect(page.offset).toBe(cursor);
            expect(page.bytes).toBeGreaterThan(0);
            deliverExact(page);

            jsonText += page.text as string;
            cursor = page.hasMore ? (page.nextOffset as number) : ILL_FORMED_DESCRIPTION_BYTES;
            pages += 1;
        }

        expect(pages).toBe(3);
        expect(jsonText).toBe(ILL_FORMED_DESCRIPTION_JSON);

        // EXACT CODE UNITS, not merely "some string": equality compares UTF-16 units, and
        // the surrogate itself is named by its code unit. No U+FFFD appears anywhere.
        const restored = JSON.parse(jsonText) as string;

        expect(restored).toBe(ILL_FORMED_DESCRIPTION);
        expect(restored.length).toBe(40_006);
        expect(restored.charCodeAt(5)).toBe(0xd800);
        expect(restored).not.toContain('\ufffd');

        // TOOLLIST (F2 + F1): the compacted DEFAULT row for the same description carries
        // the JSON-form marker, keeps the name, and its executable fetch is the same
        // window 0 — so the ill-formed description is reachable from the inventory too.
        const listedIllFormed = (await writer.executeTool('toolList', {
            offset: 17,
            limit: 1
        })) as {
            tools: {
                name: string;
                fieldsWithheld?: Record<
                    string,
                    { fetch: { tool: string; arguments: Record<string, unknown> } }
                >;
            }[];
            page: Record<string, unknown>;
        };

        expect(listedIllFormed).toEqual({
            tools: [
                {
                    name: 'illFormed',
                    fieldsWithheld: {
                        description: withheldMarker(
                            'details',
                            'illFormed',
                            'description',
                            ILL_FORMED_DESCRIPTION_BYTES,
                            'json'
                        )
                    },
                    budgetTruncated: true
                }
            ],
            // The page flag says the BYTE CAP (not `limit`) shaped this page.
            page: { offset: 17, limit: 1, hasMore: false, budgetTruncated: true }
        });
        deliverExact(listedIllFormed);
        expect(
            await writer.executeTool(
                listedIllFormed.tools[0].fieldsWithheld!.description.fetch.tool,
                listedIllFormed.tools[0].fieldsWithheld!.description.fetch.arguments
            )
        ).toEqual(window0);

        // SOURCE TEXT: a >32 KiB captured module whose comment holds the lone surrogate.
        // The `source` row withholds it as JSON text and the same concatenate-then-parse
        // walk restores the exact bytes the module was registered from.
        const illFormedModuleText = `/* ${'\ud800'} ${'z'.repeat(40_000)} */\nexport const metadata = { name: 'illFormedSource', description: 'Ill-formed source.', tags: ['fixture'] };\nexport const execute = () => 'ok';\n`;
        const illFormedModuleJson = JSON.stringify(illFormedModuleText);
        const illFormedModuleBytes = Buffer.byteLength(illFormedModuleJson, 'utf8');

        const moduleReceipt = (await writer.executeTool('toolManage', {
            operation: 'create',
            name: 'illFormedSource',
            persist: 'runtime',
            moduleText: illFormedModuleText
        })) as { revision: string; checks: string[] };

        const source = await writer.executeTool('toolManage', {
            operation: 'source',
            name: 'illFormedSource'
        });

        expect(source).toMatchObject({
            name: 'illFormedSource',
            format: 'module',
            revision: moduleReceipt.revision,
            checks: moduleReceipt.checks,
            fieldsWithheld: {
                moduleText: withheldMarker(
                    'source',
                    'illFormedSource',
                    'moduleText',
                    illFormedModuleBytes,
                    'json'
                )
            },
            budgetTruncated: true
        });
        expect(source).not.toHaveProperty('moduleText');
        deliverExact(source);

        let moduleCursor = 0;
        let moduleJson = '';

        while (moduleCursor < illFormedModuleBytes) {
            const page = (await writer.executeTool('toolManage', {
                operation: 'source',
                name: 'illFormedSource',
                field: 'moduleText',
                startByte: moduleCursor
            })) as Record<string, unknown>;

            expect(page.form).toBe('json');
            deliverExact(page);

            moduleJson += page.text as string;
            moduleCursor = page.hasMore ? (page.nextOffset as number) : illFormedModuleBytes;
        }

        const restoredModule = JSON.parse(moduleJson) as string;

        expect(restoredModule).toBe(illFormedModuleText);
        expect(restoredModule.charCodeAt(3)).toBe(0xd800);
        expect(restoredModule).not.toContain('\ufffd');

        // LEGACY BODY: a small body is returned whole (small responses unchanged); an
        // explicit window is still JSON text, and parses back to the exact code units.
        const legacyBody = `/* ${'\ud800'} */\nreturn 1;`;
        const legacyReceipt = (await writer.executeTool('toolManage', {
            operation: 'create',
            name: 'illFormedLegacy',
            persist: 'runtime',
            description: 'Ill-formed legacy body.',
            tags: ['fixture'],
            source: legacyBody
        })) as { revision: string; checks: string[] };

        const legacySource = await writer.executeTool('toolManage', {
            operation: 'source',
            name: 'illFormedLegacy'
        });

        expect(legacySource).toEqual({
            name: 'illFormedLegacy',
            source: legacyBody,
            dependencies: [],
            format: 'function-body',
            revision: legacyReceipt.revision,
            checks: legacyReceipt.checks
        });
        deliverExact(legacySource);

        const legacyJson = JSON.stringify(legacyBody);
        const legacyBytes = Buffer.byteLength(legacyJson, 'utf8');
        const legacyWindow = await writer.executeTool('toolManage', {
            operation: 'source',
            name: 'illFormedLegacy',
            field: 'source',
            maxBytes: INSPECTION_WINDOW_MAX_BYTES
        });

        expect(legacyWindow).toEqual({
            name: 'illFormedLegacy',
            field: 'source',
            form: 'json',
            offset: 0,
            bytes: legacyBytes,
            totalBytes: legacyBytes,
            hasMore: false,
            text: legacyJson
        });
        expect(JSON.parse((legacyWindow as { text: string }).text)).toBe(legacyBody);
        deliverExact(legacyWindow);
    });

    it('bounds a runtime-only source and reassembles module and dependency text', async () => {
        const writer = fixture();

        // A module whose text alone is over the cap (40,000 escaped quotes in a comment)
        // plus a captured helper whose text is over the cap too. Registered through the
        // MODEL-FACING create with persist "runtime", which is the D1 case: no disk path,
        // no second door, and the captured revision must still be recoverable.
        const helperText = `export const pad = ${JSON.stringify('y'.repeat(40_000))};`;
        const moduleText = `// ${'"'.repeat(40_000)}
import { pad } from './helper';
export const metadata = {
    name: 'hugeSource',
    description: 'Huge source fixture.',
    tags: ['fixture'],
    parameters: { type: 'object', properties: {}, additionalProperties: false }
};
export const execute = () => pad.length;
`;

        // The same runtime-only create also carries a `parameters` OVERRIDE. That is the
        // other half of D1: a disk `path` + `read` cannot reach an override at all, because
        // the schema exists only in the registry.
        const receipt = (await writer.executeTool('toolManage', {
            operation: 'create',
            name: 'hugeSource',
            persist: 'runtime',
            moduleText,
            dependencies: [{ path: 'helper.ts', text: helperText }],
            parameters: HUGE_SCHEMA
        })) as { name: string; revision: string; checks: string[]; persisted: boolean };

        expect(receipt).toMatchObject({
            name: 'hugeSource',
            created: true,
            persisted: false
        });

        // PREMISE: the captured revision itself is a 200,563-byte document, refused whole.
        const rawSource = writer.toolSource('hugeSource');

        expect(rawSource?.sourcePath).toBeUndefined();
        expect(rawSource?.format).toBe('module');
        expect(wireBytes(rawSource)).toBe(200563);
        expect(boundToolResult(JSON.stringify(rawSource)).rejected?.reason).toBe('oversized-json');

        // THE FIX: both oversized fields are withheld by name, and `revision`/`checks`
        // (the facts the caller needs to address the revision again) stay.
        const source = (await writer.executeTool('toolManage', {
            operation: 'source',
            name: 'hugeSource'
        })) as Record<string, unknown>;

        expect(source).toEqual({
            name: 'hugeSource',
            format: 'module',
            revision: receipt.revision,
            checks: receipt.checks,
            fieldsWithheld: {
                // Largest text form first: the 40,274-byte module text, then the
                // 40,056-byte JSON text of the captured dependency.
                moduleText: withheldMarker('source', 'hugeSource', 'moduleText', Buffer.byteLength(moduleText, 'utf8'), 'text'),
                dependencies: withheldMarker(
                    'source',
                    'hugeSource',
                    'dependencies',
                    Buffer.byteLength(JSON.stringify([{ path: 'helper.ts', text: helperText }]), 'utf8'),
                    'json'
                )
            },
            budgetTruncated: true
        });
        expect(receipt.checks).toEqual(['transpile:syntax', 'load:module', 'contract:tool', 'schema:json']);
        deliverExact(source);

        // The module text comes back through escape-heavy windows: every character in the
        // first 40,000 is a `"`, so a 16,384-byte request would escape to 32,768 payload
        // bytes before the envelope and is capped at 7,834 bytes (15,668 escaped bytes).
        const moduleWindow0 = await writer.executeTool('toolManage', {
            operation: 'source',
            name: 'hugeSource',
            field: 'moduleText'
        });

        expect(moduleWindow0).toEqual({
            name: 'hugeSource',
            field: 'moduleText',
            form: 'text',
            offset: 0,
            bytes: 7834,
            totalBytes: Buffer.byteLength(moduleText, 'utf8'),
            hasMore: true,
            nextOffset: 7834,
            // The module text opens with `// ` and then the escaped-quote comment, so the
            // first window is the fixture's own prefix rather than a synthetic string.
            text: moduleText.slice(0, 7834)
        });
        expect(wireBytes(moduleWindow0)).toBe(31495);
        deliverExact(moduleWindow0);

        // F1: the SOURCE marker is executable the same way — both halves verbatim, and the
        // answer is byte-identical to the explicitly addressed window 0 pinned above.
        const sourceMarker = (source as {
            fieldsWithheld: Record<string, { fetch: { tool: string; arguments: Record<string, unknown> } }>;
        }).fieldsWithheld.moduleText;

        expect(sourceMarker.fetch.tool).toBe('toolManage');
        expect(
            await writer.executeTool(sourceMarker.fetch.tool, sourceMarker.fetch.arguments)
        ).toEqual(moduleWindow0);

        let moduleCursor = (moduleWindow0 as { nextOffset: number }).nextOffset;
        let moduleText2 = (moduleWindow0 as { text: string }).text;
        let modulePages = 1;

        while (moduleCursor < Buffer.byteLength(moduleText, 'utf8')) {
            const page = (await writer.executeTool('toolManage', {
                operation: 'source',
                name: 'hugeSource',
                field: 'moduleText',
                startByte: moduleCursor
            })) as Record<string, unknown>;

            expect(page.offset).toBe(moduleCursor);
            expect(page.bytes).toBeGreaterThan(0);
            // Every window survives delivery on its own.
            deliverExact(page);

            moduleText2 += page.text as string;
            moduleCursor = page.hasMore ? (page.nextOffset as number) : Buffer.byteLength(moduleText, 'utf8');
            modulePages += 1;
        }

        expect(modulePages).toBe(6);
        expect(moduleText2).toBe(moduleText);

        // Captured dependency text is recoverable the same way: the reassembled JSON text
        // parses back to the exact dependency pair the registration supplied.
        let depsCursor = 0;
        let depsText = '';

        while (depsCursor < Buffer.byteLength(JSON.stringify([{ path: 'helper.ts', text: helperText }]), 'utf8')) {
            const page = (await writer.executeTool('toolManage', {
                operation: 'source',
                name: 'hugeSource',
                field: 'dependencies',
                startByte: depsCursor
            })) as Record<string, unknown>;

            deliverExact(page);
            depsText += page.text as string;
            depsCursor = page.hasMore
                ? (page.nextOffset as number)
                : Buffer.byteLength(JSON.stringify([{ path: 'helper.ts', text: helperText }]), 'utf8');
        }

        expect(JSON.parse(depsText)).toEqual([{ path: 'helper.ts', text: helperText }]);

        // The OVERRIDE is inspectable through the same door: `details` withholds the 42,255
        // -byte schema under the revision the create reported, and one window proves the
        // content is reachable (the full reassembly walk is the earlier schema test's job).
        const overrideDetails = await writer.executeTool('toolManage', {
            operation: 'details',
            name: 'hugeSource'
        });

        expect(overrideDetails).toEqual({
            name: 'hugeSource',
            description: 'Huge source fixture.',
            tags: ['fixture'],
            visibility: 'searchable',
            enabled: true,
            hasSource: true,
            revision: receipt.revision,
            format: 'module',
            checks: receipt.checks,
            fieldsWithheld: {
                parameters: withheldMarker('details', 'hugeSource', 'parameters', HUGE_SCHEMA_BYTES, 'json')
            },
            budgetTruncated: true
        });
        deliverExact(overrideDetails);

        const overrideWindow = await writer.executeTool('toolManage', {
            operation: 'details',
            name: 'hugeSource',
            field: 'parameters'
        });

        expect(overrideWindow).toEqual({
            name: 'hugeSource',
            field: 'parameters',
            form: 'json',
            offset: 0,
            bytes: INSPECTION_WINDOW_DEFAULT_BYTES,
            totalBytes: HUGE_SCHEMA_BYTES,
            hasMore: true,
            nextOffset: INSPECTION_WINDOW_DEFAULT_BYTES,
            text: HUGE_SCHEMA_TEXT.slice(0, INSPECTION_WINDOW_DEFAULT_BYTES)
        });
        deliverExact(overrideWindow);

        // THE LEGACY FUNCTION-BODY FORM cannot be the oversized case: the creation kernel
        // rejects a body over 20,000 characters (./core/creation.ts `MAX_SOURCE_LENGTH`),
        // which is under the delivery cap, so `source` is never large enough to withhold.
        // A body at that ceiling is returned whole, and an explicit window over it still
        // works (`field` is legitimate for any field) — the same wire shape, at a size the
        // upstream cap already bounds.
        const legacyBody = `/* ${'z'.repeat(19_970)} */\nreturn 41 + 1;`;

        expect(Buffer.byteLength(legacyBody, 'utf8')).toBe(19991);
        await expect(
            writer.executeTool('toolManage', {
                operation: 'create',
                name: 'tooLongLegacy',
                persist: 'runtime',
                description: 'Too long.',
                tags: ['fixture'],
                source: legacyBody + 'z'.repeat(10)
            })
        ).rejects.toThrow('Tool "tooLongLegacy" source is longer than 20000 characters; split the work instead.');

        const legacyReceipt = (await writer.executeTool('toolManage', {
            operation: 'create',
            name: 'hugeLegacy',
            persist: 'runtime',
            description: 'Huge legacy source fixture.',
            tags: ['fixture'],
            source: legacyBody
        })) as { revision: string; checks: string[] };

        const legacySource = await writer.executeTool('toolManage', {
            operation: 'source',
            name: 'hugeLegacy'
        });

        expect(legacySource).toEqual({
            name: 'hugeLegacy',
            source: legacyBody,
            dependencies: [],
            format: 'function-body',
            revision: legacyReceipt.revision,
            checks: legacyReceipt.checks
        });
        deliverExact(legacySource);

        expect(
            await writer.executeTool('toolManage', {
                operation: 'source',
                name: 'hugeLegacy',
                field: 'source',
                maxBytes: INSPECTION_WINDOW_MAX_BYTES
            })
        ).toEqual({
            name: 'hugeLegacy',
            field: 'source',
            form: 'text',
            offset: 0,
            bytes: 19991,
            totalBytes: 19991,
            hasMore: false,
            text: legacyBody
        });
    });

    it('pages toolManage list through a middle oversized row without a dead-end cursor', async () => {
        const writer = fixture();
        const registry = writer.runtime.listTools().map((entry) => entry.name);

        // PREMISE: the un-paged inventory is refused whole, and the oversized row is a
        // MIDDLE one (index 17 of 21) with ordinary rows on both sides.
        const unpaged = writer.runtime.manageTool(undefined, { operation: 'list' });

        expect(boundToolResult(JSON.stringify(unpaged)).rejected?.reason).toBe('oversized-json');
        expect(registry.slice(16)).toEqual([
            'beforeInspect',
            'hugeSchema',
            'hugeText',
            'unicode',
            'afterInspect'
        ]);

        // THE CURSOR JOURNEY across the oversized row. Pages are cut by the 24 KiB page
        // budget (never by a refusal), the oversized row comes back COMPACTED with its
        // name intact, and `nextOffset` always advances past it.
        const page16 = await writer.executeTool('toolManage', { operation: 'list', offset: 16, limit: 5 });

        expect(page16).toEqual({
            tools: [
                {
                    name: 'beforeInspect',
                    description: 'Before the oversized fixture.',
                    tags: ['fixture'],
                    visibility: 'searchable',
                    enabled: false,
                    hasSource: false
                }
            ],
            page: { offset: 16, limit: 5, hasMore: true, nextOffset: 17, budgetTruncated: true }
        });
        expect(wireBytes(page16)).toBe(280);
        deliverExact(page16);

        const page17 = await writer.executeTool('toolManage', { operation: 'list', offset: 17, limit: 5 });

        expect(page17).toEqual({
            tools: [
                {
                    name: 'hugeSchema',
                    description: 'Huge schema fixture.',
                    tags: ['fixture'],
                    visibility: 'searchable',
                    enabled: false,
                    hasSource: false,
                    fieldsWithheld: {
                        parameters: withheldMarker('details', 'hugeSchema', 'parameters', HUGE_SCHEMA_BYTES, 'json')
                    },
                    budgetTruncated: true
                }
            ],
            page: { offset: 17, limit: 5, hasMore: true, nextOffset: 18, budgetTruncated: true }
        });
        expect(wireBytes(page17)).toBe(492);
        deliverExact(page17);

        const page18 = await writer.executeTool('toolManage', { operation: 'list', offset: 18, limit: 5 });

        expect(page18).toEqual({
            tools: [
                {
                    name: 'hugeText',
                    tags: ['fixture'],
                    visibility: 'searchable',
                    enabled: false,
                    hasSource: false,
                    fieldsWithheld: {
                        description: withheldMarker('details', 'hugeText', 'description', HUGE_DESCRIPTION_BYTES, 'text')
                    },
                    budgetTruncated: true
                }
            ],
            page: { offset: 18, limit: 5, hasMore: true, nextOffset: 19, budgetTruncated: true }
        });
        expect(wireBytes(page18)).toBe(449);
        deliverExact(page18);

        // The rows AFTER the oversized one are reachable without guessing an index: the
        // page at the returned `nextOffset` carries them.
        const page19 = await writer.executeTool('toolManage', { operation: 'list', offset: 19, limit: 5 });

        expect(page19).toEqual({
            tools: [
                {
                    name: 'unicode',
                    description: 'a😀b',
                    tags: ['fixture'],
                    visibility: 'searchable',
                    enabled: false,
                    hasSource: false
                },
                {
                    name: 'afterInspect',
                    description: 'After the oversized fixture.',
                    tags: ['fixture'],
                    visibility: 'searchable',
                    enabled: false,
                    hasSource: false
                }
            ],
            page: { offset: 19, limit: 5, hasMore: false }
        });
        deliverExact(page19);

        // A marker from a LIST row is directly actionable too: its `bytes` equals the
        // `totalBytes` the window reports, so the two numbers cannot disagree.
        const compactSchema = (page17 as {
            tools: Record<string, Record<string, { fetch: { tool: string; arguments: Record<string, unknown> } }>>;
        }).tools[0];
        const window0 = (await writer.executeTool(
            compactSchema.fieldsWithheld.parameters.fetch.tool,
            compactSchema.fieldsWithheld.parameters.fetch.arguments
        )) as { totalBytes: number };

        expect(compactSchema.fieldsWithheld.parameters.fetch.tool).toBe('toolManage');
        expect(window0.totalBytes).toBe(HUGE_SCHEMA_BYTES);
        deliverExact(window0);

        // THE WHOLE WALK: every name exactly once, in registration order, with every page
        // inside the producer budget AND delivered byte for byte by the harness seam.
        const walked: string[] = [];
        const marked: { name: string; fields: string[] }[] = [];
        let offset = 0;
        let pages = 0;

        for (;;) {
            const page = (await writer.executeTool('toolManage', {
                operation: 'list',
                offset,
                limit: TOOL_MANAGE_LIST_MAX_LIMIT
            })) as {
                tools: { name: string; fieldsWithheld?: Record<string, unknown> }[];
                page: { offset: number; hasMore: boolean; nextOffset?: number; budgetTruncated?: boolean };
            };

            expect(page.page.offset).toBe(offset);
            expect(wireBytes(page)).toBeLessThanOrEqual(TOOL_MANAGE_LIST_PAGE_BUDGET_BYTES);
            deliverExact(page);

            walked.push(...page.tools.map((row) => row.name));

            for (const row of page.tools) {
                if (row.fieldsWithheld !== undefined) {
                    marked.push({ name: row.name, fields: Object.keys(row.fieldsWithheld) });
                }
            }

            if (!page.page.hasMore) {
                expect(page.page).not.toHaveProperty('nextOffset');
                break;
            }

            const nextOffset = page.page.nextOffset as number;

            expect(nextOffset).toBeGreaterThan(offset);
            expect(page.page.budgetTruncated).toBe(true);
            offset = nextOffset;
            pages += 1;

            if (pages > registry.length) throw new Error('the toolManage page walk did not terminate');
        }

        expect(walked).toEqual(registry);
        // Only the two oversized details rows are compacted; every other row is whole.
        expect(marked).toEqual([
            { name: 'records', fields: ['parameters'] },
            { name: 'hugeSchema', fields: ['parameters'] },
            { name: 'hugeText', fields: ['description'] }
        ]);
    });

    it('pages toolList through a middle oversized description and keeps fields "name" unchanged', async () => {
        const writer = fixture();
        const registry = writer.runtime.listTools();

        // PREMISE: one raw `name+description` row this size cannot be delivered. This is
        // exactly the page the pre-fix producer emitted when that row was a page of one.
        const hugeRow = registry.find((entry) => entry.name === 'hugeText');

        expect(hugeRow?.description).toBe(HUGE_DESCRIPTION);
        expect(
            boundToolResult(
                JSON.stringify({ tools: [hugeRow], page: { offset: 18, limit: 1, hasMore: true, nextOffset: 19 } })
            ).rejected?.reason
        ).toBe('oversized-json');

        // The oversized row sits in the MIDDLE of the fixture block (18 of 21), so both
        // sides of the walk matter.
        const page16 = await writer.executeTool('toolList', { offset: 16, limit: 5 });

        expect(page16).toEqual({
            tools: [
                { name: 'beforeInspect', description: 'Before the oversized fixture.' },
                { name: 'hugeSchema', description: 'Huge schema fixture.' }
            ],
            page: { offset: 16, limit: 5, hasMore: true, nextOffset: 18, budgetTruncated: true }
        });
        expect(wireBytes(page16)).toBe(256);
        deliverExact(page16);

        const page17 = await writer.executeTool('toolList', { offset: 17, limit: 5 });

        expect(page17).toEqual({
            tools: [{ name: 'hugeSchema', description: 'Huge schema fixture.' }],
            page: { offset: 17, limit: 5, hasMore: true, nextOffset: 18, budgetTruncated: true }
        });
        deliverExact(page17);

        // The compacted row: the NAME is kept (it must remain enumerable), the description
        // is ABSENT and named with its size, text form and the exact call that windows it.
        const page18 = await writer.executeTool('toolList', { offset: 18, limit: 5 });

        expect(page18).toEqual({
            tools: [
                {
                    name: 'hugeText',
                    fieldsWithheld: {
                        description: withheldMarker('details', 'hugeText', 'description', HUGE_DESCRIPTION_BYTES, 'text')
                    },
                    budgetTruncated: true
                }
            ],
            page: { offset: 18, limit: 5, hasMore: true, nextOffset: 19, budgetTruncated: true }
        });
        expect(wireBytes(page18)).toBe(358);
        deliverExact(page18);

        // Rows after the oversized one are reachable from the returned cursor.
        expect(await writer.executeTool('toolList', { offset: 19, limit: 5 })).toEqual({
            tools: [
                { name: 'unicode', description: 'a😀b' },
                { name: 'afterInspect', description: 'After the oversized fixture.' }
            ],
            page: { offset: 19, limit: 5, hasMore: false }
        });

        // THE WHOLE WALK: every name exactly once, every page deliverable and inside the
        // producer budget, with the marker only on the oversized description.
        const walked: string[] = [];
        const marked: string[] = [];
        let offset = 0;
        let pages = 0;

        for (;;) {
            const page = (await writer.executeTool('toolList', {
                offset,
                limit: TOOL_LIST_MAX_LIMIT
            })) as {
                tools: { name: string; fieldsWithheld?: Record<string, unknown> }[];
                page: { offset: number; hasMore: boolean; nextOffset?: number };
            };

            expect(page.page.offset).toBe(offset);
            expect(wireBytes(page)).toBeLessThanOrEqual(TOOL_LIST_PAGE_BUDGET_BYTES);
            deliverExact(page);

            walked.push(...page.tools.map((row) => row.name));

            for (const row of page.tools) {
                if (row.fieldsWithheld !== undefined) marked.push(row.name);
            }

            if (!page.page.hasMore) break;

            offset = page.page.nextOffset as number;
            pages += 1;

            if (pages > registry.length) throw new Error('the toolList page walk did not terminate');
        }

        expect(walked).toEqual(registry.map((entry) => entry.name));
        expect(marked).toEqual(['hugeText']);

        // The names-only projection is UNCHANGED by all of this: one page, every name,
        // no markers and no description keys.
        const names = (await writer.executeTool('toolList', {
            fields: 'name',
            limit: TOOL_LIST_MAX_LIMIT
        })) as { tools: Record<string, unknown>[]; page: Record<string, unknown> };

        expect(names.tools).toEqual(registry.map((entry) => ({ name: entry.name })));
        expect(names.page).toEqual({ offset: 0, limit: TOOL_LIST_MAX_LIMIT, hasMore: false });

        for (const row of names.tools) expect(Object.keys(row)).toEqual(['name']);
    });

    it('names only declared arguments in a delivery refusal for these two tools', () => {
        const writer = fixture();
        const manageProperties = (writer.tools.toolManage.parameters as Record<string, any>).properties;
        const listProperties = (writer.tools.toolList.parameters as Record<string, any>).properties;

        // The pre-fix advice was the generic "(smaller limit, fewer ids, narrower fields)",
        // and neither tool declares `ids` or a general `fields`-narrowing for details. The
        // per-tool clause now names the real cursor: `limit`/`offset` page a list, and one
        // `field` + `startByte`/`maxBytes` windows a details/source field.
        const document = JSON.stringify({ id: 'thing-1', body: 'z'.repeat(80) });

        const expectRefusal = (name: string, advice: string): void => {
            expect(boundToolResult(document, 40, { source: { name, callId: 'c1' } }).content).toBe(
                `Tool result too large to deliver: ${utf8ByteLength(
                    document
                )} bytes against a 40-byte budget. The result was discarded, not truncated: no part of it reached this transcript. Re-run tool '${name}' (call c1) with narrower arguments ${advice} to fetch it. If this call could have written anything, that write may already be applied — re-read before retrying.`
            );
        };

        expectRefusal(
            'toolManage',
            '(a smaller `limit` or an `offset` for `list`, or one `field` with `startByte`/`maxBytes`)'
        );
        expectRefusal('toolList', '(a smaller `limit`, or `fields: "name"`)');

        // Every argument those clauses name is actually declared by the tool. A future
        // reword that names a non-existent argument fails here, not in a model's turn.
        for (const key of ['limit', 'offset', 'field', 'startByte', 'maxBytes']) {
            expect(manageProperties).toHaveProperty(key);
        }
        for (const key of ['limit', 'fields']) {
            expect(listProperties).toHaveProperty(key);
        }
    });
});
