// toolManage — canonical `*.tool.ts` management entry.
//
// All mutation (create/update/reload) is delegated to the harness runtime, which
// calls the SAME acceptTool/prepareToolCandidate kernel as toolCreate and
// toolRegistry. This module owns only the model-facing contract; it never writes a
// file or publishes a definition itself.
import type { CoreToolMetadata } from '../../core';
import {
    INSPECTION_DELIVERY_BUDGET_BYTES,
    INSPECTION_WINDOW_DEFAULT_BYTES,
    INSPECTION_WINDOW_MAX_BYTES,
    inspectionFits,
    inspectionWindow,
    modelPayloadBytes,
    withholdFields
} from '../../core';
import type { HarnessToolManageParameters, ToolContext } from '../../types';

// Active management surface: inspect source/path, create/update folder entries,
// and reload an installed revision. All mutation still goes through the same
// acceptTool kernel as toolCreate/toolRegistry.
export const TOOL_MANAGE_NAME = 'toolManage';

// ---------------------------------------------------------------------------
// The `list` page (defect F2, 2026-11-25)
// ---------------------------------------------------------------------------
//
// `operation: "list"` used to answer with EVERY row of `toolDetailsFor`
// (../../harness.ts:3263, reached from the un-paged list at :3567), and a details row
// carries the tool's whole `parameters` JSON Schema on top of its description. Measured
// on this repo's real registry as it stood at F2 (26 rows): the payload serialized at
// 131,925 payload bytes — 134,218 once the paging wording below is in the rows it lists —
// i.e. rows averaging 5,162 bytes, against MODEL_TOOL_RESULT_BUDGET_BYTES = 32,768
// (../../core/result-budget.ts:231) — so `boundToolResult`'s JSON rule
// (../../core/result-budget.ts:557-578) discarded the whole answer
// (`rejected: oversized-json`, :576). It was strictly larger than the un-paged `toolList`
// it was proposed as a workaround for, which is why it needs the same treatment. The
// shipped catalogue is 33 entries today: the same measurement now gives rows averaging
// 4,668 payload bytes and a largest row of 21,986 (`records`, whose `parameters` schema is
// 14,933 of that) — two thirds of THIS page budget in a single row, which is why the
// loop below can stop at one row and the five-row default is a budget decision, not a
// courtesy.
//
// Only `list` pages by ROW. `details`/`source` answer about ONE tool and the mutations
// return their own receipts, so a row cursor would move a shape a caller already parses
// for no benefit. `offset`/`limit` are therefore accepted by the schema (otherwise
// `additionalProperties: false` rejects a `{operation:"list", limit:5}` call) and
// applied to `list` only.
//
// D1 (2026-12-01): details/source are still unbounded in their CONTENT, which is the
// separate defect. One `parameters` schema, description, module body or captured
// dependency can exceed the 32,768-byte delivery cap by itself, and `boundToolResult`
// REFUSES an oversized JSON document whole (../../core/result-budget.ts:705-740), so
// `details` and `source` on such a tool answered nothing at all — the `offset`/`limit`
// the schema declared were inert here, and the refusal's "narrower fields" named an
// argument this schema did not have.
//
// The contract that closes it (implemented by `inspectResultFor` below, wire helpers in
// ../../core/tool-inspect.ts):
//   - a row that fits the DELIVERY budget is returned BYTE FOR BYTE as before;
//   - an oversized row keeps every field it can and WITHHOLDS the largest ones, naming
//     each in `fieldsWithheld` ({ bytes, form, fetch }) and setting `budgetTruncated`.
//     A withheld field is ABSENT, never clipped: a preview in `description` would be the
//     one thing a caller must never mistake for the full description;
//   - `field` (+ optional `startByte`/`maxBytes`) fetches ONE field as a resumable UTF-8
//     byte window with `bytes`/`totalBytes`/`hasMore`/`nextOffset`, so every withheld
//     byte stays recoverable at full fidelity, runtime-only tools and captured
//     dependencies included. The marker's `fetch` is an EXECUTABLE envelope
//     (`{ tool, arguments }`): `executeTool(fetch.tool, fetch.arguments)` answers window 0
//     with no key to strip, so the recovery advice always consists of arguments this
//     schema declares (T10/F1 — a flat marker failed `additionalProperties: false`).
//
// NEW ARGUMENT NAMES, not a second meaning for `offset`/`limit`: `limit` is bounded 1-100
// for a ROW page (../toolList.tool.ts's schema and this one), and a byte window needs a
// different bound. `startByte`/`maxBytes` are the names the `read` tool already
// publishes for a byte window (../../tools/files/read.tool.ts:890-916), so the unit and
// the alignment rule are the ones a model has already been taught elsewhere.
//
// SAME LITERAL DISCIPLINE as ./toolList.tool.ts's `TOOL_LIST_*` constants: the budget is a module-local
// number strictly under the 32,768-byte delivery cap (the 24 KiB margin
// ../core/knowledge.ts:211 keeps), and the schema below states the bounds as literals
// because the manifest generator reads this file through the TypeScript AST
// (../../scripts/generate-tool-manifest.ts → ../core/tool-scan.ts), it never
// evaluates an identifier.
export const TOOL_MANAGE_LIST_DEFAULT_LIMIT = 5;
export const TOOL_MANAGE_LIST_MAX_LIMIT = 100;
export const TOOL_MANAGE_LIST_PAGE_BUDGET_BYTES = 24 * 1024;

// The page envelope, identical in shape to ./toolList.tool.ts's and to
// ../core/records.ts:3525-3541: `offset` is the index this page ACTUALLY starts at
// (the requested cursor, clamped to the registry length when it points past the end),
// `limit` echoes the (clamped) page size, `hasMore` counts against the FULL registry,
// `nextOffset` is where to resume, and `budgetTruncated` appears only when the byte
// cap ended the page rather than `limit`.
export type ToolManageListPage = {
    offset: number;
    limit: number;
    hasMore: boolean;
    nextOffset?: number;
    budgetTruncated?: boolean;
};

export type ToolManageListResult = { tools: Record<string, unknown>[]; page: ToolManageListPage };

// Management/inspection. Read operations (list/details/source/path) are always
// available. Mutations (create/update/reload) compile through the same kernel as
// toolCreate/toolRegistry: a candidate is prepared before publication, so a
// failed edit leaves the previous registration untouched.
//
// Persistence default (T13/T12 cross-contract): `create` and `update` PERSIST by
// default. A create without `path` derives a safe `<name>.tool.ts` filename in the
// LAST configured toolFolders entry; an update without `path` rewrites the tool's
// owning source path. `persist: "runtime"` is the explicit opt-out: it keeps the
// candidate in the registry only and cannot be combined with `path`/`folder`. The
// schema below is the model-facing contract the runtime implements (harness.ts
// `persistentTargetFor` / `persistAndRegister`); keep the default and the enum in
// step with that lifecycle.
export const TOOL_MANAGE_METADATA: CoreToolMetadata = {
    name: TOOL_MANAGE_NAME,
    description:
        'Inspect and edit registered tools. `list` returns registry metadata a PAGE at a time - at most `limit` rows (default 5, 1-100) starting at `offset` (default 0), and each page is byte-budgeted, so it can be shorter than `limit`: `page.hasMore` and `page.nextOffset` say where to resume and `page.budgetTruncated: true` says the byte cap rather than `limit` ended it - one call never returns the whole registry, because a details row carries the tool\'s full `parameters` schema. `details` inspects one tool, `source` returns its captured module text and local dependencies, `path` resolves a tool source path or a candidate path inside the configured toolFolders, `create` and `update` register a module and, by default, persist it: `create` writes a safe `<name>.tool.ts` filename in the LAST configured toolFolders entry, and `update` rewrites the tool\'s owning source path (an explicit `path` overrides either). Set `persist: "runtime"` to opt out of disk writes explicitly; that mode keeps the module in this session\'s registry only and cannot be combined with `path` or `folder`. `reload` recompiles the installed source revision. Every mutation is validated and published atomically through the same kernel as toolCreate/toolRegistry; a failed compile leaves the previous tool registered. Loaded tool code runs with this process\'s full permissions - there is no sandbox.',
    tags: ['tools', 'manage', 'source', 'edit', 'reload'],
    // R9-R11 demand discovery: searchable, so the model finds it through toolRequest
    // and enables it for this session instead of seeing it declared on every request.
    // Registration itself is unchanged (the entry still joins the harness registry),
    // so toolRequest always has something to surface.
    visibility: 'searchable',
    parameters: {
        type: 'object',
        properties: {
            operation: {
                type: 'string',
                enum: ['list', 'details', 'source', 'path', 'create', 'update', 'reload'],
                description: 'What to do.'
            },
            name: {
                type: 'string',
                description: 'Registered tool name (details/source/path/reload, optional expected name on create/update).'
            },
            path: {
                type: 'string',
                description:
                    'Explicit *.tool.ts file path, absolute or relative to `folder`. Overrides the default create filename or the update owning path; not allowed with persist "runtime".'
            },
            folder: {
                type: 'string',
                description:
                    'Configured toolFolders entry that a relative `path` resolves against; requires `path`. A pathless create targets the LAST configured entry.'
            },
            persist: {
                type: 'string',
                enum: ['folder', 'runtime'],
                default: 'folder',
                description:
                    'Where create/update persist the module. "folder" (default) writes it to disk: a safe `<name>.tool.ts` in the last configured toolFolders entry for create, or the owning source path for update. "runtime" explicitly keeps it in this session\'s registry only and cannot be combined with `path` or `folder`.'
            },
            moduleText: {
                type: 'string',
                description: 'Full TypeScript/JavaScript module text for create/update/reload when not reading a path.'
            },
            source: {
                type: 'string',
                description: 'Legacy async function-body form for create/update (mutually exclusive with moduleText).'
            },
            description: {
                type: 'string',
                description: 'Optional metadata override installed with the candidate.'
            },
            tags: {
                type: 'array',
                items: { type: 'string' },
                description: 'Optional tag override installed with the candidate.'
            },
            parameters: {
                type: 'object',
                description: 'Optional JSON Schema override installed with the candidate.'
            },
            visibility: {
                type: 'string',
                enum: ['core', 'searchable'],
                description: 'Optional visibility override for the installed candidate.'
            },
            dependencies: {
                type: 'array',
                description:
                    'Optional captured local helper modules for moduleText: [{ path, text }].',
                items: {
                    type: 'object',
                    properties: {
                        path: { type: 'string' },
                        text: { type: 'string' }
                    },
                    required: ['path', 'text'],
                    additionalProperties: false
                }
            },
            // Paging for `operation: "list"` ONLY (see the header above). They are
            // declared, not merely tolerated, because `additionalProperties: false`
            // means an undeclared `limit` is a schema error rather than an ignored key.
            offset: {
                type: 'integer',
                minimum: 0,
                description:
                    'Zero-based row of the `list` page to start from (default 0). Pass `page.nextOffset` back for the next page; ignored by every other operation.'
            },
            limit: {
                type: 'integer',
                minimum: 1,
                maximum: 100,
                description:
                    'Rows in the `list` page, 1-100 (default 5). Each details row carries the tool\'s full schema, so a page is also byte-budgeted and can carry fewer rows: `page.budgetTruncated` says when it did. Ignored by every other operation.'
            },
            // details/source bounded inspection (D1). These three are the smallest
            // contract that makes an omitted field recoverable: a projection (`field`)
            // plus a resumable byte window (`startByte`/`maxBytes`). They are refused on
            // any other operation rather than silently ignored — an inert `field` on a
            // `list` call would read as "list this field" and is not one.
            field: {
                type: 'string',
                description:
                    'details/source only: return ONE top-level field as a bounded byte window instead of the whole row - e.g. "description", "parameters", "moduleText", "source", "dependencies". An oversized answer names each omitted field in `fieldsWithheld` with its byte size and an executable `fetch` envelope: call `executeTool(fetch.tool, fetch.arguments)` for window 0. A `form: "json"` window is JSON text (an object/array field, or a string that is not well-formed UTF-16): concatenate the windows, then `JSON.parse`.'
            },
            startByte: {
                type: 'integer',
                minimum: 0,
                description:
                    'With `field` (details/source): 0-based UTF-8 BYTE offset into the field\'s text (a string is its own text; any other value is its compact JSON text). Default 0. An offset inside a multi-byte character advances to the next character boundary and `offset` reports the byte used (`offsetAligned: true`); an offset past the end is an error quoting `totalBytes`. Continue with the previous answer\'s `nextOffset`.'
            },
            maxBytes: {
                type: 'integer',
                minimum: 1,
                maximum: 65536,
                description:
                    'With `field` (details/source): most UTF-8 bytes to return, 1-65536 (default 16384). The window is also capped so the answer fits delivery, so `bytes` can be smaller than this. `bytes`, `totalBytes`, `hasMore` and `nextOffset` are UTF-8 bytes of the field text, not characters.'
            }
        },
        required: ['operation'],
        additionalProperties: false
    }
};

export const metadata = TOOL_MANAGE_METADATA;
// Harness registration policy (T19 / R9). A SEPARATE literal from `metadata`:
// these fields are harness bookkeeping, not part of the Tool wire contract, so
// they never reach the schema a model sees. `../../core/tool-discovery.ts` READS
// this literal through the TypeScript AST (it never executes the module), so the
// activation/order/flags here are what actually drive registration.
export const registration = {
    group: 'runtime',
    activation: 'always',
    order: 40,
    sessionBound: true,
    alwaysDeclared: false,
    listed: true
} as const;

// Same clamping contract as ./toolList.tool.ts's `pageCursorOf`: the schema gates the
// model path (../core/schema-validation.ts enforces `integer`, `minimum`, `maximum`),
// so this is the direct-caller path — a host calling with `offset: -5` or
// `limit: 5000` gets the nearest legal page instead of a negative slice, and a
// non-number falls back to the default rather than to `NaN` (which would poison
// `nextOffset` and stall a paging loop).
const pageCursorOf = (value: unknown, fallback: number, minimum: number, maximum: number): number => {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;

    const integer = Math.floor(value);

    if (integer < minimum) return minimum;
    if (integer > maximum) return maximum;

    return integer;
};

// details/source bounding (D1, 2026-12-01). `result` is the runtime's full, detached
// inspection row; this layer decides whether the MODEL can receive it whole. The row is
// freshly built by the runtime per call (`toolDetailsFor` / `toolSourceForManage`,
// ../../harness.ts:3519-3597), so mutating it here cannot reach the registry.
//
// THREE ANSWERS, and only the first is a pre-D1 shape:
//   1. fits the DELIVERY budget + no window arguments -> the row BYTE FOR BYTE (no new
//      key, no marker, nothing to learn);
//   2. fits -> unchanged; does NOT fit -> the largest fields are withheld and NAMED
//      (`fieldsWithheld`, `budgetTruncated`) so the answer is deliverable and every
//      omitted byte has a named window call;
//   3. `field` requested -> a resumable UTF-8 byte window envelope, the recovery door
//      for every withheld field (and a legitimate call for a field that was never
//      withheld: a caller may prefer a window to a whole schema).
const inspectResultFor = (
    operation: 'details' | 'source',
    values: Record<string, unknown>,
    result: unknown
): unknown => {
    // A runtime refusal is not a row: forward it exactly as the runtime wrote it.
    if (result === null || typeof result !== 'object' || Array.isArray(result)) return result;

    const row = result as Record<string, unknown>;
    const requestedField = values.field;

    if (requestedField === undefined && values.startByte === undefined && values.maxBytes === undefined) {
        // Small answers are EXACT — the same rule ../core/result-budget.ts:699-703 applies
        // to delivery, and the reason every existing details/source assertion in
        // ./harness.tool-folders.test.ts still sees the shape it pinned.
        if (inspectionFits(row, INSPECTION_DELIVERY_BUDGET_BYTES)) return row;

        // Oversized: withhold the LARGEST fields, never clip one. A clipped description
        // in the `description` key is the single thing a caller must not mistake for the
        // full description; an ABSENT key named in `fieldsWithheld` cannot be misread.
        withholdFields(row, { operation, name: String(row.name) }, () =>
            inspectionFits(row, INSPECTION_DELIVERY_BUDGET_BYTES)
        );

        return row;
    }

    // `startByte`/`maxBytes` without `field` is a caller mistake, not an inert key: there
    // is no implicit field for a window to start in. Naming the missing argument is the
    // recovery (the F14 rule in ../core/result-budget.ts:527-568).
    if (requestedField === undefined) {
        throw new Error(
            'toolManage `startByte`/`maxBytes` window one field and require `field` (details/source only).'
        );
    }

    if (typeof requestedField !== 'string' || requestedField.length === 0) {
        throw new Error(
            'toolManage `field` must be a non-empty string naming one field of the details/source answer.'
        );
    }

    // The field set is the runtime's own row, not a second enum that can drift from it.
    // A name the row does not carry is refused with the names it does carry, so an
    // unavailable field (e.g. `moduleText` on a prepared definition, or `parameters` on a
    // tool with no schema) is a clean, actionable error rather than an empty window.
    if (!Object.prototype.hasOwnProperty.call(row, requestedField) || row[requestedField] === undefined) {
        const available = Object.keys(row).filter((key) => row[key] !== undefined);

        throw new Error(
            `toolManage ${operation} has no field "${requestedField}". Available fields: ${available.join(', ')}.`
        );
    }

    // Cursor clamping mirrors `offset`/`limit`: the schema gates the model path, and the
    // direct-caller path gets the nearest legal window instead of a NaN cursor. An offset
    // PAST the end is deliberately NOT clamped — ../../core/tool-inspect.ts throws with `totalBytes`,
    // because an empty window would read as an empty field (../files/read.tool.ts:963-972
    // makes the same call for `startByte`).
    const startByte = pageCursorOf(values.startByte, 0, 0, Number.MAX_SAFE_INTEGER);
    const maxBytes = pageCursorOf(
        values.maxBytes,
        INSPECTION_WINDOW_DEFAULT_BYTES,
        1,
        INSPECTION_WINDOW_MAX_BYTES
    );

    return inspectionWindow(
        { name: String(row.name), field: requestedField },
        row[requestedField],
        startByte,
        maxBytes
    );
};

export const execute = (context: ToolContext) => {
    const harness = context.harness;

    if (harness === undefined) {
        throw new Error('toolManage requires the live harness reference.');
    }

    // The runtime stays the richer host surface it always was (`enable`/`disable`/
    // `remove` are operator-only operations ../harness.ts:3510-3525 answers, and the
    // lane RPC calls `manageTool` directly, ../../server/workers/lane-authority.ts).
    // The raw parameters go through UNchanged, including `offset`/`limit`: the runtime
    // `list` branch reads `operation` only, so the paging keys are inert there, and
    // the page is cut below, in the model-facing layer.
    const values = context.parameters ?? { operation: 'list' };

    // The window arguments belong to details/source and are REFUSED elsewhere. `offset`/
    // `limit` keep their documented "ignored outside list" behaviour (a caller that
    // attaches them to `details` gets the same answer it always did), but an ignored
    // `field` would read as "project this row to one field", which is a different call
    // than the one this tool would make.
    if (
        values.operation !== 'details' &&
        values.operation !== 'source' &&
        (values.field !== undefined || values.startByte !== undefined || values.maxBytes !== undefined)
    ) {
        throw new Error(
            'toolManage `field`/`startByte`/`maxBytes` apply to operation "details" or "source" only; use `offset`/`limit` for a "list" page.'
        );
    }

    // INTERNAL PROVENANCE (D6). This entry is the model-facing surface, so every
    // mutation it forwards is model-authored. The marker is stamped on a COPY and
    // cannot be supplied by the caller: the model schema is closed, and this
    // assignment overrides anything that arrived. It travels inside `parameters`
    // so the worker-lane route forwards it to the canonical harness unchanged,
    // where `acceptTool` enforces the searchable-only policy for new names.
    const parameters: HarnessToolManageParameters = {
        ...(values as HarnessToolManageParameters),
        modelAuthored: true
    };
    const result = harness.runtime.manageTool(context.agent, parameters);

    // details/source answer about ONE row and can be oversized by themselves (D1): the
    // bound is applied to the model-facing copy, never to `harness.runtime.manageTool`,
    // which stays the whole host/RPC surface (../../server/api-reads.ts reads it).
    if (parameters.operation === 'details' || parameters.operation === 'source') {
        return inspectResultFor(parameters.operation, values as Record<string, unknown>, result);
    }

    // Everything else keeps its existing shape exactly: `path`, `create`, `update`,
    // `reload` and the operator operations are untouched, and a runtime refusal
    // (anything that is not the `{ tools: [...] }` envelope) is forwarded as-is rather
    // than paged.
    if (parameters.operation !== 'list') return result;

    const listed = result as { tools?: unknown };

    if (listed === null || typeof listed !== 'object' || !Array.isArray(listed.tools)) return result;

    const rows0 = listed.tools as Record<string, unknown>[];
    const limit = pageCursorOf(
        values.limit,
        TOOL_MANAGE_LIST_DEFAULT_LIMIT,
        1,
        TOOL_MANAGE_LIST_MAX_LIMIT
    );
    const offset = pageCursorOf(values.offset, 0, 0, rows0.length);

    let rows = rows0.slice(offset, offset + limit);
    let budgetTruncated = false;

    // Re-assembled from the live `rows` on every attempt, so the envelope can never
    // disagree with the array it ships (the `assemble` pattern in
    // ../core/knowledge.ts:1762-1789). `hasMore` counts against the FULL registry, and
    // `nextOffset` is the index after the last row actually carried — after a budget
    // cut that is not `offset + limit`, and inventing `offset + limit` here is the
    // mistake that silently skips rows.
    const assemble = (): ToolManageListResult => {
        const consumed = offset + rows.length;
        const hasMore = consumed < rows0.length;
        const page: ToolManageListPage = { offset, limit, hasMore };

        if (hasMore) page.nextOffset = consumed;
        if (budgetTruncated) page.budgetTruncated = true;

        return { tools: rows, page };
    };

    let paged = assemble();

    // Drop WHOLE trailing rows, never a mid-document cut: ../core/result-budget.ts:559-578
    // refuses a JSON document it cannot fit rather than truncating it, so a page that
    // crossed the cap would be discarded and the model would get a refusal with no
    // cursor. Measured in `modelPayloadBytes` — the escaped bytes the provider bills
    // and the number `boundToolResult` gates on (../core/result-budget.ts:557).
    //
    // `rows.length > 1` keeps the first row of a non-empty page so `nextOffset` always
    // advances. Measured on the shipped 33-entry catalogue, one details row averages 4,668
    // payload bytes and the largest is 21,986 (`records`), so a page can legitimately stop at
    // ONE row inside this 24 KiB budget — and a page of one is still a page a caller can page
    // FROM (../core/records.ts:615, `fitRowsToBudget` admits its first row at :627 — same rule).
    while (rows.length > 1 && modelPayloadBytes(JSON.stringify(paged)) > TOOL_MANAGE_LIST_PAGE_BUDGET_BYTES) {
        rows = rows.slice(0, -1);
        budgetTruncated = true;
        paged = assemble();
    }

    // D2 (2026-12-01): THE LONE-ROW DEAD END. The loop above is a no-op on a page of one,
    // so a single row larger than the page budget used to reach delivery as-is and be
    // REFUSED whole — which threw away the page, the cursor and every row after it. That
    // row is now COMPACTED instead of dropped: its largest fields are withheld and NAMED
    // (`fieldsWithheld` + `budgetTruncated` on the row), the row keeps its name, and
    // `nextOffset` advances past it, so the walk continues and the omitted bytes stay
    // reachable through the `fetch` call the marker carries.
    //
    // Compaction is the LAST resort on purpose: the loop above first sheds trailing rows,
    // which loses nothing a cursor cannot recover and keeps every other row whole. This
    // branch runs only when the page is down to the one row that cannot be shed.
    if (rows.length > 0 && modelPayloadBytes(JSON.stringify(paged)) > TOOL_MANAGE_LIST_PAGE_BUDGET_BYTES) {
        budgetTruncated = true;
        withholdFields(
            rows[0],
            { operation: 'details', name: String(rows[0].name) },
            () => modelPayloadBytes(JSON.stringify(assemble())) <= TOOL_MANAGE_LIST_PAGE_BUDGET_BYTES
        );
        paged = assemble();
    }

    return paged;
};
