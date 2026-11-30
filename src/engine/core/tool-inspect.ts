// Shared bounded-inspection helpers for the two model-facing registry entries
// (../tools/runtime/toolList.tool.ts and ../tools/runtime/toolManage.tool.ts).
//
// WHY THIS MODULE EXISTS (D1/D2, 2026-12-01)
// ------------------------------------------
// `boundToolResult` REFUSES a JSON document it cannot fit rather than cutting it
// (./result-budget.ts:705-740), so BOTH defects have the same shape: one
// oversized row or field makes the WHOLE model-facing answer undeliverable, and the
// caller loses the cursor with it.
//   - D2: a `toolManage list` page whose single row exceeds the producer budget. The
//     page loop only drops rows while `rows.length > 1`, so a lone 40 KiB details row
//     reaches delivery and the 32,768-byte cap (./result-budget.ts:231) throws
//     the whole page away — `nextOffset` included (../tools/runtime/toolManage.tool.ts list loop).
//   - The same defect in `toolList`'s default `name+description` projection: one huge
//     description is enough.
//   - D1: `toolManage details` / `source` clone the whole schema / module text into one
//     document, and `parameters`, descriptions, module bodies and captured dependency
//     text can all exceed the cap by themselves.
//
// Both entries therefore need the SAME two primitives, which live here so the wire
// contract cannot drift between them:
//   1. `withholdFields` — an explicit, bounded PROJECTION. The field is ABSENT from the
//      row (never clipped, so a caller can never mistake a preview for the value) and
//      NAMED in `fieldsWithheld` with its size and the EXECUTABLE call that fetches it
//      (`fetch: { tool, arguments }`; `executeTool(fetch.tool, fetch.arguments)` is window
//      0 verbatim). This is ./records.ts's `fieldsWithheld` doctrine — an absent
//      field must read as a NAMED omission, never as a cleared/empty one — applied to a
//      tool row instead of a record (./records.ts:794-807).
//   2. `inspectWindow` — a bounded, resumable WINDOW over one field's canonical text
//      form, so the omitted content stays recoverable at full fidelity.
//
// UNITS (part of the wire contract; mirrored by the Rust port)
// ------------------------------------------------------------
//   - `offset`, `nextOffset`, `bytes`, `totalBytes` are UTF-8 BYTES of the field's TEXT
//     FORM: a well-formed string field is its own text, any other value (including an
//     ill-formed string — see the losslessness bullet) is its compact JSON text
//     (`JSON.stringify`). Bytes are the unit the `read` tool already publishes for its
//     own `startByte`/`nextByte` windows (../tools/files/read.tool.ts:890-916), and the unit a
//     UTF-8-native implementation can slice without a transcoding table.
//   - An offset that lands INSIDE a multi-byte character is advanced to the next
//     character boundary and the answer reports the offset it actually used plus
//     `offsetAligned: true` — the same rule `read` publishes for `startByte`.
//   - `bytes` is the number of UTF-8 bytes in `text`; the answer always advances
//     (`nextOffset > offset`) whenever `hasMore` is true, so a paging loop cannot stall.
//   - LOSSLESSNESS (F2): a string that is not well-formed UTF-16 cannot travel as UTF-8
//     — TextEncoder/TextDecoder replace an unpaired surrogate with U+FFFD. Such a field
//     uses `form: "json"` instead: its text is `JSON.stringify(value)`, whose ES2019
//     escaping renders an unpaired surrogate as `\udXXX`, so the bytes survive the
//     window and `JSON.parse` of the concatenated windows restores the EXACT code units.
//     A `form: "json"` window is therefore never the value itself: concatenate first,
//     parse second. (Window text is always well-formed for the same reason: a JSON text
//     escapes its lone surrogates.)
//   - A window, and a withheld details/source row, is measured in
//     `modelPayloadBytes(JSON.stringify(result))` — the escaped payload currency every
//     delivery budget in this package uses (./payload-bytes.ts:1-28,
//     ./result-budget.ts:676-703) — against `INSPECTION_DELIVERY_BUDGET_BYTES`. A LIST
//     page passes its own 24 KiB budget through the `fits` callback instead. Raw text
//     bytes are NOT the gate: 16 KiB of `"` characters escapes to 32 KiB.
//
// WHY THIS LIVES IN `core/` AND NOT BESIDE THE TWO ENTRIES: the kernel resolves
// harness-internal modules (`core/*`) to LIVE package modules and leaves them out of a
// candidate's captured `dependencies` (./tool-source.ts:71-78). A sibling `./inspect.ts`
// beside the entries would instead become a CAPTURED local helper, and
// scripts/check-package-tools.ts requires `dependencies: []` for every startup entry —
// the contract that lets `toolList`/`toolManage` be replaced one file at a time. The
// entries already value-import `modelPayloadBytes` from `../../core` for the same reason.
import { modelPayloadBytes } from './payload-bytes';
import { utf8ByteLength } from './result-budget';

// THE BOUND FOR A SINGLE INSPECTION ANSWER: the delivery cap itself (32,768 payload
// bytes, ./result-budget.ts:231), NOT the 24 KiB a LIST page reserves for its
// envelope. A details/source row and a field window are single answers with no page
// wrapper around them, so the honest bound is the number the harness enforces on the
// exact serialized text — the same budget the `read` tool spends on one window
// (../tools/files/read.tool.ts:686-700, `FILE_READ_WIRE_BUDGET`). Keeping the shipped rows
// whole matters: `details records` measures 24,817 payload bytes, under this cap but
// over a 24 KiB page budget, and it must not grow a marker it never needed.
export const INSPECTION_DELIVERY_BUDGET_BYTES = 32 * 1024;

// Window defaults. 16 KiB keeps one window readable on its own and still reassembles a
// 40 KiB body in three calls rather than two dozen. 64 KiB is the request ceiling: the
// delivery budget still caps the ANSWER (a 64 KiB window of ASCII text is ~64 KiB of
// payload, over the 32 KiB cap), so a larger request only asks for "the biggest window
// that fits" — it never lets a caller defeat the cap.
export const INSPECTION_WINDOW_DEFAULT_BYTES = 16 * 1024;
export const INSPECTION_WINDOW_MAX_BYTES = 64 * 1024;

// The two canonical text forms. `text` = a well-formed string as itself (description,
// moduleText, legacy source body); `json` = compact JSON text (an object/array/number
// such as `parameters`/`dependencies`/`checks`, OR a string that is not well-formed
// UTF-16 — see `inspectionFieldText`). A `json` field is reassembled by concatenating
// every window and then `JSON.parse`ing the result.
export type InspectionFieldForm = 'text' | 'json';

// One withheld field. `bytes` and `form` describe the WHOLE field in its canonical text
// form (see `inspectionFieldText`), so a caller can plan its windows before the first
// call and `bytes` always equals the `totalBytes` a window reports.
//
// `fetch` is an EXECUTABLE envelope, not a bare argument bag: `fetch.tool` names the
// entry and `fetch.arguments` is that entry's exact parameter object, so
// `executeTool(fetch.tool, fetch.arguments)` answers window 0 with no key to strip and no
// second spelling to remember. The two halves are nested because `tool` is NOT a
// toolManage parameter — `additionalProperties: false` means it cannot sit beside the
// arguments — so passing the envelope itself to `executeTool` fails validation instead
// of silently inspecting something else. Every key inside `arguments`
// exists in ../tools/runtime/toolManage.tool.ts's published schema — the rule F14
// established for refusal advice (./result-budget.ts:527-568).
export type InspectionWithheldField = {
    bytes: number;
    form: InspectionFieldForm;
    fetch: {
        tool: 'toolManage';
        arguments: { operation: 'details' | 'source'; name: string; field: string };
    };
};

// One bounded window over a field's text form. `offset` is the byte the window ACTUALLY
// started at (see the alignment rule above), `bytes` the bytes it carries, `totalBytes`
// the whole field. `hasMore`/`nextOffset` are recomputed from those numbers, so a caller
// that follows `nextOffset` neither skips nor repeats a byte.
export type InspectionWindow = {
    name: string;
    field: string;
    form: InspectionFieldForm;
    offset: number;
    // Present ONLY when the requested offset fell inside a multi-byte character and was
    // advanced. Absent for an ordinary window, so a small answer stays noise-free.
    offsetAligned?: true;
    bytes: number;
    totalBytes: number;
    hasMore: boolean;
    nextOffset?: number;
    text: string;
};

// The payload currency, exported so both entries measure a page and a window the same
// way `boundToolResult` measures delivery (./result-budget.ts:703).
export const inspectionPayloadBytes = (value: unknown): number => modelPayloadBytes(JSON.stringify(value));

// True when `value` alone fits `budget` in the payload currency.
export const inspectionFits = (value: unknown, budget: number): boolean =>
    inspectionPayloadBytes(value) <= budget;

// True when every UTF-16 code unit is either a non-surrogate or part of a valid pair.
// `String.prototype.isWellFormed` is ES2024 and this package supports Node 18, so the
// walk is explicit. An unpaired surrogate has NO UTF-8 encoding.
const isWellFormedUtf16 = (value: string): boolean => {
    for (let index = 0; index < value.length; index += 1) {
        const code = value.charCodeAt(index);

        if (code < 0xd800 || code > 0xdfff) continue;

        // High surrogate: legal only when a low surrogate follows, and the pair consumes
        // both units.
        if (code <= 0xdbff) {
            const next = value.charCodeAt(index + 1);

            if (next >= 0xdc00 && next <= 0xdfff) {
                index += 1;
                continue;
            }

            return false;
        }

        // A low surrogate with no high surrogate before it.
        return false;
    }

    return true;
};

// The canonical text form of one field value.
//   - a WELL-FORMED string is its own text (`form: "text"`, unchanged behaviour);
//   - everything else is compact JSON (`form: "json"`), the same serialization the
//     harness applies to a non-string tool result (../harness.ts:12488-12498) — and that
//     includes a string that is NOT well-formed UTF-16 (F2): UTF-8 cannot carry a lone
//     surrogate, while modern `JSON.stringify` escapes it as `\udXXX` (ES2019), which is
//     lossless. A caller reassembles `form: "json"` windows by concatenating then
//     `JSON.parse`.
// `undefined` cannot be windowed: it has no text form, and pretending it were `"null"`
// would state a value the tool never had.
export const inspectionFieldText = (
    value: unknown
): { text: string; form: InspectionFieldForm } => {
    if (typeof value === 'string') {
        return isWellFormedUtf16(value)
            ? { text: value, form: 'text' }
            : { text: JSON.stringify(value), form: 'json' };
    }

    const text = JSON.stringify(value);

    if (text === undefined) {
        throw new Error('This field has no text form to window (its value is undefined).');
    }

    return { text, form: 'json' };
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// A UTF-8 continuation byte is 10xxxxxx. Aligning a START offset forward is what keeps
// a window from beginning in the middle of a code point (`decoder` would otherwise
// replace it with U+FFFD, silently changing the content the caller is reassembling).
const alignStart = (data: Uint8Array, offset: number): number => {
    let index = Math.min(Math.max(offset, 0), data.length);

    while (index < data.length && (data[index] & 0xc0) === 0x80) index += 1;

    return index;
};

// Aligning an END offset backward to the nearest boundary. `index === data.length` is
// already a boundary, which is why the loop stops there rather than reading past it.
const alignEnd = (data: Uint8Array, end: number): number => {
    let index = Math.min(Math.max(end, 0), data.length);

    while (index > 0 && index < data.length && (data[index] & 0xc0) === 0x80) index -= 1;

    return index;
};

// The byte just past the FIRST code point at/after `offset`. A budget-shrunk window may
// never collapse to zero bytes while `hasMore` is true: a window of `bytes: 0` with
// `nextOffset === offset` is a cursor that cannot advance, the one failure mode the
// page loops in both entries are written to avoid (../tools/runtime/toolList.tool.ts:240-251).
const nextBoundary = (data: Uint8Array, offset: number): number => {
    let index = offset + 1;

    while (index < data.length && (data[index] & 0xc0) === 0x80) index += 1;

    return index;
};

// One resumable window over `value`'s text form, capped by BOTH the caller's `maxBytes`
// and the delivery budget (the window envelope is a single answer with nothing wrapped
// around it, so the cap the harness enforces is the honest bound).
//
// INVALID INPUT, deliberately loud rather than clamped:
//   - a `startByte` past the end of the field throws. A silent empty window would read
//     as "the field is empty", which is a fact about the field that is not true — the
//     same reasoning `read` gives for ERANGE (../tools/files/read.tool.ts:963-972). The message
//     quotes `totalBytes` so the caller can retry at a legal offset. An offset EXACTLY
//     at `totalBytes` is legal and answers a terminal empty window (`bytes: 0`,
//     `hasMore: false`), which is how a caller confirms it consumed every byte.
//   - `maxBytes` below 1 never reaches here from the model path (the schema declares
//     `minimum: 1`); the direct-caller path clamps it up to 1 instead of returning a
//     zero-byte window.
// A legal offset inside a character is NOT an error: it advances and reports.
//
// LOSSLESSNESS: the window never carries an unpaired surrogate. A well-formed string is
// served as itself (`form: "text"`); an ill-formed one is served as its JSON text
// (`form: "json"`, `\udXXX` escapes intact), so concatenating the windows and parsing
// them restores the EXACT code units the field held (F2).
export const inspectionWindow = (
    target: { name: string; field: string },
    value: unknown,
    requestedStart: number,
    requestedMaxBytes: number
): InspectionWindow => {
    const { text, form } = inspectionFieldText(value);
    const data = encoder.encode(text);

    if (requestedStart > data.length) {
        throw new Error(
            `Window offset ${requestedStart} is past the end of "${target.field}" (${data.length} bytes). ` +
                `Use an offset from 0 to ${data.length}.`
        );
    }

    const offset = alignStart(data, requestedStart);
    const maxBytes = Math.max(1, Math.floor(requestedMaxBytes));
    // The first legal END: one code point past `offset`, or `offset` itself at EOF.
    // Clamping to `data.length` is what keeps an offset EXACTLY at the end a terminal
    // empty window (`bytes: 0`, `hasMore: false`) rather than a one-byte lie; an offset
    // PAST the end was rejected above.
    const firstEnd = Math.min(nextBoundary(data, offset), data.length);
    let end = alignEnd(data, Math.min(offset + maxBytes, data.length));

    if (end < firstEnd) end = firstEnd;

    const build = (windowEnd: number): InspectionWindow => {
        const windowText = decoder.decode(data.subarray(offset, windowEnd));
        const bytes = windowEnd - offset;
        const hasMore = windowEnd < data.length;

        return {
            name: target.name,
            field: target.field,
            form,
            offset,
            ...(offset === requestedStart ? {} : { offsetAligned: true as const }),
            bytes,
            totalBytes: data.length,
            hasMore,
            ...(hasMore ? { nextOffset: windowEnd } : {}),
            text: windowText
        };
    };

    let window = build(end);

    // The delivery budget owns the final say. Shrink geometrically toward the requested
    // start (the exact loop shape the page producers use, ../tools/runtime/toolList.tool.ts:230-251
    // and ../tools/runtime/toolManage.tool.ts:281-296), then keep at least one code point so the cursor can
    // always advance. The text is re-decoded per pass because the budget is measured on
    // the ASSEMBLED envelope: its own JSON syntax and the escaping of the text are part
    // of what the provider is billed (./payload-bytes.ts:55-72).
    while (inspectionPayloadBytes(window) > INSPECTION_DELIVERY_BUDGET_BYTES && end > firstEnd) {
        end = alignEnd(data, offset + Math.floor((end - offset) * 0.9));

        if (end < firstEnd) end = firstEnd;

        window = build(end);
    }

    return window;
};

// Withhold the LARGEST remaining field until `fits()` reports the surrounding answer is
// deliverable. Field order is deterministic (largest UTF-8 text form first, ties broken
// by key order), so the same row always degrades the same way.
//
// WHAT IS NEVER WITHHELD: `name` (how the caller addresses the tool again — the same
// reason ./records.ts:809-814 never drops `id`/`rev`), the marker keys
// themselves, and an `undefined` value (nothing to recover, nothing to name). The
// marker's `bytes` is the field's UTF-8 text size, which equals the `totalBytes` a
// window answer reports for the same field, so the two numbers cannot disagree.
export const withholdFields = (
    row: Record<string, unknown>,
    target: { operation: 'details' | 'source'; name: string },
    fits: () => boolean
): void => {
    while (!fits()) {
        const candidates = Object.keys(row).filter(
            (key) =>
                key !== 'name' &&
                key !== 'fieldsWithheld' &&
                key !== 'budgetTruncated' &&
                row[key] !== undefined
        );

        // Every recoverable field is already gone. The remaining envelope is the name
        // plus the markers — a few hundred bytes, far under any answer budget — so this
        // break is a mathematical guard, not a path a real row reaches.
        if (candidates.length === 0) return;

        let largest = candidates[0];
        let largestBytes = -1;

        for (const key of candidates) {
            const { text } = inspectionFieldText(row[key]);
            const bytes = utf8ByteLength(text);

            if (bytes > largestBytes) {
                largest = key;
                largestBytes = bytes;
            }
        }

        const { text, form } = inspectionFieldText(row[largest]);

        delete row[largest];

        const withheld = (row.fieldsWithheld as Record<string, InspectionWithheldField> | undefined) ?? {};

        withheld[largest] = {
            bytes: utf8ByteLength(text),
            form,
            // EXECUTABLE: `executeTool(fetch.tool, fetch.arguments)` is window 0.
            fetch: {
                tool: 'toolManage',
                arguments: { operation: target.operation, name: target.name, field: largest }
            }
        };
        row.fieldsWithheld = withheld;
        // The envelope-level "this answer withheld something it owes you" flag, the name
        // ./records.ts:770-781 gives the same fact.
        row.budgetTruncated = true;
    }
};
