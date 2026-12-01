// T13: the bounded read model behind the canonical REST surface.
//
// WHY THIS MODULE EXISTS
// ----------------------
// `SessionStore.get()/list()` answer the LEGACY aggregate: a `SessionSnapshot` deep-copies
// every recorded turn, its events, its transcripts, and the harness snapshot (`core`). On a
// server with six long sessions that is the ~50 MB boot cost this task removes. Every read
// here instead walks what the store already keeps incrementally:
//
//   - `session.turns`            (recorded turns; only COUNTS and the bounded projection)
//   - `session.projections`      (the per-turn display cache the recorder maintains, so a
//                                 row/display never costs an event fold)
//   - `session.harness.threads()`(thread RECORDS: identity/lifecycle, no transcript)
//   - `harness.toolSources()` /  `harness.runtime.listTools()` (live toolbox, metadata only)
//
// Nothing in this file calls `store.get()`, `store.list()`, `snapshot()`, or `copyTurns()`.
// A page of 25 turn rows costs 25 projector `summary()` calls against an already-folded
// cache, which is the whole point.
//
// NAMING (spec: src/shared/harness-api.ts header): REST resources/receipts/pages are
// snake_case; the display subtree and the domain payloads (TurnSection, ContextBlock,
// HarnessMessage, HarnessUsage, HarnessActionRequest, ToolMediaDescriptor, …) are verbatim
// camelCase aliases, so they are copied, never renamed.
//
// Cross-references:
//   - ../shared/harness-api.ts  — every DTO produced here (deep import: the shared barrel collides)
//   - ./api-events.ts           — revisions stamped into these projections
//   - ./api.ts                  — the dispatcher that calls these and owns the writes
//   - ./sessions.ts             — the live `Session` record this reads (`SessionRecord`)

import type {
    HarnessActionRequest,
    HarnessAttachment,
    HarnessErrorInfo,
    HarnessEvent,
    HarnessMessage,
    HarnessUsage,
    ToolVisibility
} from '../engine/harness';
// The trusted agent catalogue profile (src/agents), distinct from the wire `AgentProfile`
// below: one is the shipped record, the other is what a client reads.
import type { AgentProfile as TrustedAgentProfile } from '../engine/agents';
import type { TurnProjector } from '../engine/shared/turn-display';
import type {
    AgentProfile,
    HarnessCard,
    HarnessInstructionSummaryEntry,
    HarnessDefinition,
    HarnessInstructionTextResponse,
    AgentSummary,
    ProviderDefaults,
    PendingAction,
    QueuedTask,
    RecordChangeRow,
    RecordEntryRow,
    RecordFieldDescriptor,
    RecordsDeltaResponse,
    RecordsSnapshotResponse,
    RuntimeSettings,
    SessionStatePatch,
    SessionAgentBinding,
    SessionDefinitionResource,
    SessionResource,
    SessionSummary,
    SessionToolDetail,
    SessionToolSourceResponse,
    SessionToolSummary,
    CommandDescriptor,
    ThreadResource,
    ThreadSummary,
    ToolCallResult,
    ToolDetail,
    ToolExecutionScope,
    ToolSummary,
    TranscriptMetadata,
    TranscriptSignal,
    TurnEventRow,
    TurnResource,
    TurnSummary as WireTurnSummary,
    UsageByThread,
    UsagePatch
} from '../engine/shared/harness-api';
import type { AgentResultReference } from '../engine/shared/agent-results';
import { HARNESS_SERVICE_LIMITS } from '../engine/shared/harness-api';
// T4: the engine's own read model for the record store (`records()` / `recordsChanges()`),
// which is what the two projections below turn into wire rows. Domain types come from
// ../types, the same barrel ./sessions.ts reads, never from the runtime entry point.
import type { RecordEntry, RecordFieldDefinition, RecordStoreChange } from '../engine/types';
// The rank vocabulary, imported as a VALUE so the fallback rank below comes from the same
// ordered list every other rank rule in the repo reads (../types/index.ts `AGENT_RANKS`).
import { AGENT_RANKS } from '../engine/types';
import type { AgentRank } from '../engine/types';
import { previewText } from './turn-projector';
import type { SessionRecord, ThreadLaneInfo } from './sessions';
// R19: the roster's invocation joins are keyed by INVOCATION RUN (`id\0epoch` / bare id) inside
// the store, and this file is where they become the wire's bare ids. Value import, because the
// rule is code, not a type — and it lives in ./protocol.ts next to the `invocationIds` field it
// defines (../sessions.ts `invocationIdsOf` strips with the same helper).
import { invocationIdOfRunKey } from './protocol';
import type { CatalogueEntry, HarnessPreset } from './harnesses/types';
import type { ToolCatalogue } from './harnesses';
import { CORE_TOOL_NAMES } from './harnesses/toolbox';
// T19: the global agent overlay type (the one authority behind `has_global_override`,
// `instruction_source: 'global'`, and a roster row's provenance).
import type { AgentState } from './harnesses/agent-state';
import type { ServerRuntimeConfiguration } from './config';
import type { HarnessEventHub } from './api-events';

// ---------------------------------------------------------------------------
// Bounds (contract numbers, restated here so a preview length is one line away)
// ---------------------------------------------------------------------------

/** A queued task's row preview. A queue panel of 100 x 200k-char prompts must stay small. */
export const QUEUE_PREVIEW_CHARS = 160;

/** A roster row's transcript tail. The verbatim text is the transcript route's job. */
export const THREAD_PREVIEW_CHARS = 160;

/** `TurnResource.prompt` is the verbatim task text, which THAT route is allowed to carry. */
export const TURN_PROMPT_PREVIEW_CHARS = 320;

// The shipped harness-owned control tools (`toolRequest`, `tasks`, ...). This is the ONLY
// remaining use of that list on the read side, and after T6 it feeds exactly ONE figure:
// which entries have no standalone implementation, i.e. the `session_required` value of the
// EXECUTION gate below. It no longer decides what a conversation may SWITCH: every registered
// name is switchable there (../harness.ts `applyToolSwitch`, the withheld set), and the row's
// `protected` flag moved to the UNREGISTER axis (`visibility === 'core'`, the kernel's own
// `toolManage remove` rule), which is a property of the entry, not of this list. The GLOBAL
// deployment switch (./tool-settings.ts) never consulted it either: every listed name is
// switchable there.

// ---------------------------------------------------------------------------
// Context
// ---------------------------------------------------------------------------

export type ReadContext = {
    hub: HarnessEventHub;
    catalogue: ToolCatalogue;
    /**
     * The harness-owned rows the GLOBAL Tools surface lists BEFORE the catalogue
     * (`./api.ts` `createCoreToolEntries()`, ./harnesses/core.ts). Session rows need them for
     * the same reason the global routes consult them (`coreEntries.find(name) ?? catalogue
     * .find(name)`): a name like `delegate` or `records` is a RUNTIME entry that
     * `createToolCatalogue()` does not carry, so a session row resolved against the catalogue
     * alone falls back to the "no entry" defaults (`group: 'Created tools'`,
     * `visibility: 'searchable'`, `session_bound: false`) and contradicts the global row for
     * the same name — the pane then shows one tool as two different tools.
     *
     * OPTIONAL for the same reason `agentState` is: a hand-built read context over the
     * projections may legitimately state only the catalogue, and an absent list means
     * "no harness-owned entries", which is exactly what every pre-R3 projection asserted.
     */
    coreEntries?: readonly CatalogueEntry[];
    /** Effective GLOBAL provider defaults (config layer), never a per-session merge. */
    defaults: { baseURL: string; model: string; apiKey: string };
    /** Deployment runtime facts (./config.ts), reported read-only on /config and a session. */
    runtime: ServerRuntimeConfiguration;
    /**
     * Session display titles. The durable session record has NO title field today
     * (persistence.ts is not this owner's), and `SessionSummary.title` /
     * `UpdateSessionRequest.title` are contract-visible, so the title lives in this
     * process-owned map. It is reported on every read that names a title, and the write
     * route documents that a restart drops it.
     */
    titles: Map<string, string>;
    /** The per-session lifetime budget for created tools (HARNESS_SERVICE_LIMITS.created_tools). */
    createdToolLimit: number;
    /**
     * The trusted agent catalogue profiles (the registry's read-only list). Instruction
     * PROVENANCE needs them: a definition stores only an OVERRIDE, so "how long is the text
     * this member actually runs" is answerable only by joining the override with the profile.
     *
     * T19: the GLOBAL agent-override layer travels beside it, because "which layer supplied
     * this text" is a question about the overlay, not about the merged profile. It is
     * OPTIONAL: a hand-built read context (a test over the projections) may legitimately
     * state only the catalogue, and an absent layer means "no global overrides" — exactly
     * what every pre-T19 projection asserted.
     */
    agentState?: AgentState;
    profiles: readonly TrustedAgentProfile[];
};

// ---------------------------------------------------------------------------
// Small shared helpers
// ---------------------------------------------------------------------------

/** Key-free endpoint view: the contract never leaks a credential, only its presence. */
export const providerDefaultsOf = (settings: {
    baseURL: string;
    model: string;
    apiKey?: string;
}): ProviderDefaults => ({
    base_url: settings.baseURL,
    model: settings.model,
    has_api_key: typeof settings.apiKey === 'string' && settings.apiKey.trim().length > 0
});

/** The read-only runtime block, projected snake_case from ./config.ts's deployment config. */
export const runtimeSettingsOf = (runtime: ServerRuntimeConfiguration): RuntimeSettings => ({
    thread_execution: runtime.threadExecution,
    worker_idle_ms: runtime.workerIdleMs,
    max_lane_workers: runtime.maxLaneWorkers,
    worker_handshake_ms: runtime.workerHandshakeMs,
    ...(runtime.workerEntry === undefined ? {} : { worker_entry_configured: runtime.workerEntry.trim().length > 0 })
});

/** Total pending work: the legacy queue plus every lane backlog (same rule as the store). */
const pendingCountOf = (record: SessionRecord): number => {
    let count = record.queue.length;

    for (const lane of record.lanes.values()) count += (lane as ThreadLaneInfo).queue.length;

    return count;
};

// ---------------------------------------------------------------------------
// The ONE retired-conversation rule (R1/R3/R4)
// ---------------------------------------------------------------------------
//
// A conversation DELETE is a soft delete: the store marks the thread row `inactive` and
// RETAINS it, with its turn rows, its transcript, its agent results and its journal lines
// (./sessions.ts `markDeletedThread`, ../harness.ts `deleteThread`). The row stays durable
// for a `shell`/`bash` read of the session's `sessions/<sessionId>/session.json` shard (the
// row) and its `sessions/<sessionId>/threads/<threadId>.json` (the transcript) below
// `<databaseRoot>/harness/`, and for the revival doors
// (`reactivateThreadRow`, `steerIntoThread`, `resumeThread`); what a delete has to remove is
// DISCOVERABILITY. The roster already does that for threads (./api.ts `threadRecordsOf` and
// ./sessions.ts `threadRoster` ~:4639, both `origin === 'host' && inactive !== true`) with no new
// client-visible field on the wire, and these two helpers are the SAME rule written for the
// surfaces that are keyed by a conversation instead of naming one:
//
//   - `GET /sessions/:id/turns` (./api.ts `getSessionTurns`) — the read the frontend's
//     refresh uses, and the reason a deleted conversation used to repaint its card: the
//     page builds one card per distinct `turn.threadId` and never consults the roster;
//   - `thread_count` below, which has to keep matching the roster it counts.
//
// Deliberately NOT filtered here, and why: `usageFoldOf`'s `by_thread` (a cost tally —
// dropping a retired conversation from it would understate what the session spent and break
// `by_thread` summing to `usage`), `queueRowsOf` and the pending-action join (a delete
// refuses queued work with a 409 and drops a lane backlog on the way in, so a retired
// conversation has neither by the time the mark lands — ./sessions.ts `deleteThread`), and
// the identified reads (`GET /turns/:turnId`, `GET /threads/:threadId/transcript*`), which
// address a retained row by name and keep answering it exactly as long as the row exists.
//
// TWO guards, deliberately spelled differently because they read different sources:
// `retiredThreadIdsOf` below reads the store's OWN pair (the retention ledger plus the durable
// `core` rows — the same pair ./sessions.ts `isThreadInactive` answers from), because a turn list
// has to be scoped against what the SESSION knows it retired. `hostThreads` keeps the roster's
// belt-and-braces form (`origin === 'host' && inactive !== true` against the live handle), which
// is a no-op on a runtime that hides retired rows and the whole guard on one that does not —
// ./api.ts `threadRecordsOf` documents that pair the same way.

/** Every conversation this session has RETIRED (soft-deleted), by id.
 *
 *  ONE pass, so a caller filters a large turn list with a set lookup per row — never a thread
 *  scan per row.
 *
 *  THE SOURCES are the store's OWN pair (./sessions.ts `isThreadInactive`), in that order:
 *    1. `record.inactiveThreads`, the retention LEDGER — the store's knowledge of what it retired,
 *       and the floor that keeps the marker true in the window between a delete and the next
 *       whole-document re-derive of `core` (./sessions.ts `Session.inactiveThreads`,
 *       `applyInactiveLedger`). Its entries go away when the retention bound prunes the row
 *       (`capThreadRecords`), so a pruned conversation is not hidden by a stale key forever.
 *    2. `record.core.threads`, the durable rows — `inactive: true` being the only field a delete
 *       writes on one (./sessions.ts `markDeletedThread`). The fallback for a session whose ledger
 *       was never hydrated (a document marked by a build that had no ledger).
 *
 *  THE BOUND, stated rather than engineered away (and NO machinery was changed for it). The ledger
 *  is the durable source of retired ids — the row list is the fallback, not the keeper — and BOTH
 *  sources are bounded by the same 256-record thread budget (../core/thread.ts:46
 *  `MAX_THREAD_RECORDS`, enforced by ./sessions.ts `capThreadRecords`, :4909-4925, which may evict
 *  ONLY `inactive` rows). When the cap retires a row, the write funnel deletes that id's LEDGER KEY
 *  with it (./sessions.ts:3462-3466: a key whose row is gone would be re-appended on every
 *  following write and the document could never come back under the bound), and a restore
 *  re-hydrates the ledger FROM the marked rows only, AFTER the cap has already run
 *  (./sessions.ts:4367-4371). So for a session that has passed 256 thread records, the cap removes
 *  the retired conversation from both sources at once, and after the next process restart nothing
 *  hides its retained turns any more: the deleted conversation repaints a card — the original
 *  symptom, surviving in that one corner (>256 thread records AND a restart). Accepted knowingly:
 *  retention is bounded by the same budget as the rows it retains, so no discovery rule can
 *  outlive the fact it keys on, and widening that bound is a retention decision, not a read fix.
 *
 *  NOT a source, on purpose: `record.harness.threads()`. A live handle hands out DETACHED copies,
 *  and the runtime does not name a retired row there at all — which is why the roster filter at
 *  ./api.ts `threadRecordsOf` is a no-op against it, and why a turns filter written against it
 *  would hide nothing (the first attempt at this fix did exactly that, and the turns page kept
 *  serving the deleted conversation). A thread with no row is likewise NOT retired: that is the
 *  shape of an agent's default `agent:<name>` conversation, which is never persisted as a thread
 *  row (../types `HarnessThreadSnapshot`), not the shape of a deletion. */
export const retiredThreadIdsOf = (record: SessionRecord): Set<string> => {
    const retired = new Set<string>();

    // The ledger is keyed by the retired conversation id — the value is the transition stamp and
    // may legitimately be `undefined`, so only the KEYS mean "retired". Read defensively: the
    // store always hydrates it, and a hand-built record for a focused read test may not.
    for (const threadId of (record.inactiveThreads ?? new Map<string, number | undefined>()).keys()) {
        retired.add(threadId);
    }

    for (const thread of record.core.threads ?? []) {
        // `inactive: true` is the only spelling a delete writes; absent means active and a `false`
        // on disk is normalized away by the reader (../types `HarnessThreadSnapshot.inactive`), so
        // the strict `=== true` is the additive-when-absent discipline the type documents.
        if (thread.inactive === true) retired.add(thread.id);
    }

    return retired;
};

/** A turn filter bound to ONE record: the retired set is built once per read, and the
 *  returned predicate only answers "may this row still be DISCOVERED?".
 *
 *  R3 — what it does NOT drop, all of which stay visible:
 *    (a) a turn of an `origin === 'agent'` lane (`agent:<name>` is never marked, and the
 *        rule keys on the marker, never on the origin);
 *    (b) a turn with no conversation at all — `threadId` absent, `undefined` or `null`
 *        (a pre-thread document row or a legacy run);
 *    (c) a turn of a live host conversation;
 *    (d) a turn whose `threadId` names an id the record has no row for (a foreign id is a
 *        gap in the ledger, not a deletion — the filter invents no stricter rule). */
export const discoverableTurnFilterOf = (record: SessionRecord): ((turn: { threadId?: string | null }) => boolean) => {
    const retired = retiredThreadIdsOf(record);

    // The overwhelmingly common case is a session that never deleted anything: an empty set
    // makes every row discoverable, so such a read keeps the single bare predicate pass it
    // always had instead of paying a set lookup per row.
    if (retired.size === 0) return () => true;

    return (turn) => {
        const threadId = turn.threadId;

        // R3(b): no conversation named, nothing retired — including the `null` a restored
        // document can carry, which the `!== undefined` shorthand would let through as a key.
        if (threadId === undefined || threadId === null) return true;

        return !retired.has(threadId);
    };
};

/** Host conversations only: an agent's default `agent:<name>` lane is internal plumbing.
 *  R4: retired conversations are excluded here too, so `thread_count` keeps stating the
 *  number of conversations the roster LISTS (./api.ts `threadRecordsOf`), which is what this
 *  figure has always meant (./api.ts `postSessionReset` spells the same intent out for the
 *  reset receipt: "the conversations this session was listing", not "every row in the
 *  document"). A deleted conversation still counts in `turn_count`, because its retained rows
 *  are still in the ledger — the asymmetry is the retention rule, not an oversight. */
const hostThreads = (record: SessionRecord) =>
    record.harness.threads().filter((thread) => thread.origin === 'host' && thread.inactive !== true);

/** The turn a conversation's run belongs to (the same join the store's roster uses). */
const owningTurnOf = (record: SessionRecord, threadId?: string) =>
    threadId === undefined ? undefined : record.turns.find((turn) => turn.threadId === threadId);

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

/**
 * One session row: metadata + counters. Reads `record.turns.length` for the count, which
 * is an array length, not a copy - that is the whole trick.
 */
export const sessionSummaryOf = (record: SessionRecord, context: ReadContext): SessionSummary => {
    // T16: the durable record field is the source; the process map is only a fallback for a host
    // that set a title through an older surface (and for a store built without persistence).
    const title = record.title ?? context.titles.get(record.id);

    return {
        id: record.id,
        ...(title === undefined ? {} : { title }),
        harness: record.preset.name,
        status: record.status,
        // `queue_depth` is emitted only when there IS pending work: an absent field means
        // "nothing queued", which is also what the spec's optional field means.
        ...(pendingCountOf(record) === 0 ? {} : { queue_depth: pendingCountOf(record) }),
        model: record.harness.agent.model(),
        created_at: record.createdAt,
        updated_at: record.updatedAt,
        ...(record.lastError === undefined ? {} : { last_error: record.lastError }),
        turn_count: record.turns.length,
        thread_count: hostThreads(record).length,
        revision: context.hub.getRevision('session', record.id)
    };
};

/**
 * The identified session read: a row plus the live model map, the key-free endpoint view,
 * the created-tool/pending-action counts, and where turns execute. The heavy children
 * (turns, threads, transcripts, definition, events) stay on their own routes.
 */
export const sessionResourceOf = (record: SessionRecord, context: ReadContext): SessionResource => {
    // F7 (2026-11-17): computed once, so the gate and the value cannot disagree.
    const retired = [...retiredThreadIdsOf(record)].sort((left, right) => left.localeCompare(right));

    return {
        ...sessionSummaryOf(record, context),
        definition_revision: context.hub.getRevision('definition', record.id),
        agent_models: agentModelsOf(record),
        endpoint: providerDefaultsOf(record.settings as { baseURL: string; model: string; apiKey?: string }),
        runtime_execution: context.runtime.threadExecution,
        pending_action_count: record.pendingActions.size,
        created_tool_count: createdToolNames(record).length,
        created_tool_limit: context.createdToolLimit,
        // T1.5's last mile (ADDITIVE, and ABSENT when empty): the plugin diagnostics this session
        // reported — a hook that threw or timed out, an unparseable decision, or a plugin's own
        // `policy` report — each naming its OWNING plugin. This is the surface that makes "the
        // compactor is broken" answerable from the identified session read instead of only from the
        // server's stderr. Emitted only when there IS a journal, so every pre-T4 row keeps its exact
        // key set (the `queue_depth` rule above, and `src/server/sessions.ts`
        // `Session.pluginDiagnostics` for the cap and the durability rule).
        //
        // Verbatim camelCase inside, like every other domain payload on this contract
        // (`HarnessMessage`, the display subtree): these are the library's diagnostic fields plus the
        // receive timestamp, copied so a consumer cannot mutate the stored journal.
        ...(record.pluginDiagnostics.length === 0
            ? {}
            : { plugin_diagnostics: record.pluginDiagnostics.map((entry) => ({ ...entry })) }),
        // F7 (2026-11-17, ADDITIVE and ABSENT when empty): the ids of this session's SOFT-DELETED
        // conversations. The roster (`GET /sessions/:id/threads`, ./api.ts `threadRecordsOf`) HIDES
        // those rows by design, and the turns page hides their turn rows (`retiredThreadIdsOf` IS
        // that filter's predicate) — so on a RELOAD a client that never watched the delete holds no
        // marker at all, and "the roster stopped naming this id" is not evidence: it is
        // indistinguishable from a conversation that never existed, which is why the board renders a
        // retired conversation's sections again after a page reload. The roster filter is the single
        // place every roster comes from and the gate several routes lean on, so the deletion fact
        // travels BESIDE it instead of widening it.
        //
        // Same source the turns page hides with (`retiredThreadIdsOf`: the durable
        // `Session.inactiveThreads` ledger union the `inactive: true` marks on the retained rows),
        // sorted so a repaint is byte-stable. The in-process twins are
        // `SessionSnapshot.inactiveThreads` / `SessionView.inactiveThreads` (./protocol.ts), filled
        // by `SessionStore` from those same two sources.
        ...(retired.length === 0 ? {} : { inactive_thread_ids: retired })
    };
};

/** The live per-agent model map, read from the running brains (never a snapshot copy). */
export const agentModelsOf = (record: SessionRecord): Record<string, string> => {
    const models: Record<string, string> = {};

    for (const [name, brain] of Object.entries(record.harness.agents)) {
        models[name] = brain.model();
    }

    return models;
};

/**
 * Names this session CREATED, as opposed to the tools it was built or configured with.
 *
 * The domain already keeps this accounting, and it is the only honest source: the harness
 * snapshot records `createdTools` / `createdToolCount` for registrations that happened INSIDE
 * the session (model `toolCreate`/`toolRegistry` or a host/REST registration), while
 * `harness.toolSources()` also lists the shared/app tools the toolbox installs (some of them
 * lazily, on first use), which would make a fresh session look as if it had already spent its
 * creation allowance.
 *
 * The store's `core` field is the LAST COMMITTED snapshot, refreshed by the harness state
 * observer at every mutation boundary (a tool registration is one), so reading it costs
 * nothing and is the same figure persistence writes. A REST registration therefore shows up
 * in the receipt it returns, not one request later.
 */
export const createdToolNames = (record: SessionRecord): string[] =>
    (record.core.createdTools ?? []).map((created) => created.name);

// ---------------------------------------------------------------------------
// Turns
// ---------------------------------------------------------------------------

/**
 * A turn row for the paged conversation surface. Comes from the per-turn display cache
 * (`projector.summary()`), which the recorder already maintains, so building a page costs
 * no event fold and no `copyTurns`.
 *
 * The projector's row is the camelCase display model; the wire row is the same field names
 * (spec: the display subtree keeps camelCase) except the task text, which becomes the bounded
 * `promptPreview` + exact `promptChars` pair — for the row's own `prompt` AND for every
 * `steers[i]` entry (spec: `TurnSummary` and `DisplaySteerSummary` are both closed objects with
 * that pair, ../harness-server.swagger.yaml:6108 / :6075).
 */
export const turnRowOf = (projector: TurnProjector, turnId: string): WireTurnSummary => {
    const row = projector.summary() as unknown as Record<string, unknown>;
    const prompt = typeof row.prompt === 'string' ? row.prompt : '';

    const projected: Record<string, unknown> = { ...row };

    delete projected.prompt;
    projected.promptPreview = promptPreview(prompt);
    projected.promptChars = prompt.length;

    // The steer entries ride the same rename (see `steerRowOf`): the projector's row carries the
    // submit's verbatim text under `prompt`, the wire row carries `promptPreview` + `promptChars`.
    if (Array.isArray(projected.steers)) {
        projected.steers = (projected.steers as unknown[]).map((steer) =>
            steer === null || typeof steer !== 'object' ? steer : steerRowOf(steer as Record<string, unknown>)
        );
    }

    // `detail` is a projector-internal one-liner; keep it (the wire row allows it).
    return projected as unknown as WireTurnSummary & { id: string };
};

/**
 * One steer entry of the projector's row -> the WIRE `DisplaySteerSummary`.
 *
 * The contract (../shared/harness-api.ts:1718-1726, from ../harness-server.swagger.yaml:6075-6107) is a
 * CLOSED object whose text field is `promptPreview` beside the EXACT `promptChars`; it requires
 * `[at, promptPreview, promptChars]` and sends nothing outside that set. The projector instead
 * keeps the submit's verbatim text under `prompt` (./turn-projector.ts:2794-2808, whose member
 * type is the INTERNAL render model ../shared/turn-display.ts:281-296), so copying the row's steer
 * list verbatim shipped a field the spec forbids and omitted both fields the spec requires — a
 * consumer that followed the spec would have read `undefined`.
 *
 * This is the identical delta `turnRowOf` applies to the row's own prompt one line above, per
 * entry: same bound (`TURN_PROMPT_PREVIEW_CHARS`), same exact length. WIRE PROJECTION ONLY — the
 * projector, the audit record (`SessionSteerRecord`, ./protocol.ts:224-246) and every event/domain
 * shape keep `prompt`, and the client's render model keeps `prompt`
 * (../frontend/display-project.ts `projectSteers`).
 */
export const steerRowOf = (steer: Record<string, unknown>): Record<string, unknown> => {
    const text = typeof steer.prompt === 'string' ? steer.prompt : '';

    const projected: Record<string, unknown> = { ...steer };

    delete projected.prompt;
    projected.promptPreview = promptPreview(text);
    projected.promptChars = text.length;

    return projected;
};

/** A bounded preview of a task text, with the exact length reported separately. */
export const promptPreview = (prompt: string, limit = TURN_PROMPT_PREVIEW_CHARS): string =>
    prompt.length <= limit ? prompt : previewText(prompt, limit);

/**
 * The identified turn read: metadata plus COUNTS. `events`, `eventTimes`, `steerTexts`, and
 * attachment bytes are counted, never inlined; the verbatim prompt lives here because this
 * route is the one place the contract says the full task text is readable.
 */
export const turnResourceOf = (
    record: SessionRecord,
    turn: SessionRecord['turns'][number],
    context: ReadContext,
    opts: { verbatimPrompt?: boolean } = {}
): TurnResource => {
    const attachments = turn.attachments ?? [];
    const steers = turn.steers ?? [];
    const steerTexts = (turn as { steerTexts?: unknown[] }).steerTexts ?? [];
    const thread = turn.threadId === undefined ? undefined : record.harness.thread(turn.threadId);

    return {
        session_id: record.id,
        id: turn.id,
        index: turn.index,
        status: turn.status,
        prompt: opts.verbatimPrompt === false ? promptPreview(turn.prompt) : turn.prompt,
        ...(turn.threadId === undefined ? {} : { thread_id: turn.threadId }),
        ...(turn.threadLabel === undefined ? {} : { thread_label: turn.threadLabel }),
        ...(turn.startedAt === undefined ? {} : { started_at: turn.startedAt }),
        updated_at: turn.updatedAt,
        ...(turn.usage === undefined ? {} : { usage: { ...turn.usage } }),
        ...(turnErrorOf(turn) === undefined ? {} : { error: turnErrorOf(turn)! }),
        ...(turn.references === undefined || turn.references.length === 0
            ? {}
            : { references: turn.references.map((reference) => ({ ...reference })) }),
        ...(attachments.length === 0
            ? {}
            : { attachments: attachments.map((attachment) => attachmentDescriptorOf(attachment)) }),
        event_count: turn.events.length,
        ...(turn.eventTimes === undefined ? {} : { event_time_count: turn.eventTimes.length }),
        attachment_count: attachments.length,
        steer_count: steers.length,
        ...(steerTexts.length === 0 ? {} : { steer_text_count: steerTexts.length }),
        ...(steers.length === 0
            ? {}
            : {
                  steers: steers.map((steer) => ({
                      ...(steer.id === undefined ? {} : { id: steer.id }),
                      at: steer.at,
                      prompt_preview: promptPreview(steer.prompt, QUEUE_PREVIEW_CHARS),
                      prompt_chars: steer.prompt.length,
                      // A steer delivered to the owning turn's own conversation is not
                      // restated (spec: only when it is NOT the owning thread).
                      ...(steer.threadId === undefined || steer.threadId === turn.threadId
                          ? {}
                          : { thread_id: steer.threadId }),
                      ...(steer.references === undefined || steer.references.length === 0
                          ? {}
                          : {
                                references: steer.references.map((reference: AgentResultReference) => ({
                                    ...reference
                                }))
                            })
                  }))
              }),
        revision: context.hub.getRevision('turn', turnKey(record.id, turn.id))
    };
};

/** The thread id a conversation-scoped revision key carries (`session:turn`). */
export const turnKey = (sessionId: string, turnId: string): string => `${sessionId}:${turnId}`;

/** The thread key half of a transcript/thread revision (`session:thread`). */
export const threadKey = (sessionId: string, threadId: string): string => `${sessionId}:${threadId}`;

/** The recorded failure of a turn, read off the LAST recorded `error` event, verbatim. */
const turnErrorOf = (turn: SessionRecord['turns'][number]): HarnessErrorInfo | undefined => {
    for (let index = turn.events.length - 1; index >= 0; index -= 1) {
        // Read through a loose shape: the recorded event union narrows `error` to the
        // variants that carry one, and this scan intentionally looks at every entry.
        const event = turn.events[index] as { type?: string; error?: unknown };

        if (event.type === 'error' && event.error !== undefined) {
            return event.error as HarnessErrorInfo;
        }
    }

    return undefined;
};

/** One attachment without its bytes (the chips a composer and a transcript render). */
export const attachmentDescriptorOf = (attachment: HarnessAttachment) => ({
    id: attachment.id,
    kind: attachment.kind,
    marker: attachment.marker,
    name: attachment.name,
    mime: attachment.mime,
    size: attachment.size,
    has_bytes: typeof attachment.data === 'string' && attachment.data.length > 0
});

/**
 * A page of one turn's verbatim recorded events, paired with their recorded times.
 * `partial` is true while the turn still runs, which is what tells a client to keep
 * paging from `next_cursor` instead of treating the record as final.
 */
export const turnEventRowsOf = (
    turn: SessionRecord['turns'][number],
    offset: number,
    limit: number,
    typeFilter?: string
): { rows: TurnEventRow[]; total: number; partial: boolean } => {
    const times = turn.eventTimes ?? [];
    const rows: TurnEventRow[] = [];

    // The filter runs over the ORDINAL space, not the filtered array: a cursor addresses
    // recorded positions (spec: "an event or message ordinal"), so skipping non-matching
    // events must not shift what the next cursor means.
    let served = 0;
    let collected = 0;

    for (let index = 0; index < turn.events.length; index += 1) {
        const event = turn.events[index] as HarnessEvent;

        if (typeFilter !== undefined && event.type !== typeFilter) continue;

        if (served < offset) {
            served += 1;
            continue;
        }

        if (collected >= limit) break;

        const time = times[index];

        rows.push({
            index,
            ...(typeof time === 'number' && Number.isFinite(time) ? { at: time } : {}),
            event
        });

        served += 1;
        collected += 1;
    }

    const matchingTotal =
        typeFilter === undefined
            ? turn.events.length
            : turn.events.reduce((count, event) => (event.type === typeFilter ? count + 1 : count), 0);

    return {
        rows,
        total: matchingTotal,
        partial: turn.status === 'running' || turn.status === 'queued'
    };
};

// ---------------------------------------------------------------------------
// Threads (conversations)
// ---------------------------------------------------------------------------

/**
 * A roster row. Built from the harness thread RECORDS plus the store's labels, so no
 * transcript travels: `message_count`/`chars`/`preview` are the signals a client uses to
 * decide whether a transcript read is worth asking for.
 */
export const threadRowOf = (
    record: SessionRecord,
    thread: ReturnType<SessionRecord['harness']['threads']>[number],
    label: string | undefined,
    messages: HarnessMessage[] | undefined,
    opts: { withPreview?: boolean } = {}
): ThreadSummary => {
    const invalid = record.invalidThreads.get(thread.id);
    const unreadable = invalid !== undefined;
    const entries = messages ?? [];
    const preview = opts.withPreview === true ? lastEntryPreview(entries) : undefined;
    // W26: the conversation's recorded invocation ids, resolved once for this row (see
    // `rosterInvocationIdsOf` below for the source rule and the cap).
    const invocationIds = rosterInvocationIdsOf(record, thread);

    return {
        id: thread.id,
        agent: thread.agent,
        origin: thread.origin,
        status: thread.status,
        sequence: thread.sequence,
        ...(thread.ownerThreadId === undefined ? {} : { owner_thread_id: thread.ownerThreadId }),
        ...(label === undefined ? {} : { label }),
        // W26 (2026-11-17) — THE ID HALF OF THE PAIR `epoch` DESCRIBES, now on this row.
        //
        // WHY IT HAD TO COME: W22 published the PROCESS (`epoch`) on this plane while the row itself stayed
        // id-free by the R1 compact-roster decision, and that left the token unpairable exactly where it is
        // needed. `../frontend/view-shell.ts` `getRawSession` (the transcript dialog and the JSON export,
        // called from `../frontend/main.ts` on the explicit export action) builds its roster rows from THIS
        // page, so on that path `epoch` arrived as a process with no invocation id beside it and the
        // invocation -> conversation join still could not key a contested id
        // (`../frontend/ui/thread-transcript.ts` `attributedThreadOf`, door 1). The discriminator worked only
        // on the planes that already publish ids — `./protocol.ts` `SessionThread.invocationIds` and
        // `SessionThreadView.invocationIds` — which made the answer depend on which read the client made.
        //
        // THE EMIT RULE, in one line: `invocation_id` appears exactly when this conversation's record names a
        // run, `invocation_ids` exactly when anything was recorded for it, and `epoch` exactly when the record
        // pairs that id with the process that minted it. A conversation that never ran therefore names NONE of
        // the three; a document whose runs predate the epoch field gains the two id keys and stays epoch-free.
        // Never `[]`, never an empty string — a key that exists here always carries a value worth reading.
        //
        // THE VALUES ARE BARE, NEVER THE RUN KEY. The persisted join map is keyed by `id\0epoch` (R19), and
        // `invocationIdOfRunKey` strips it at this boundary exactly as `uniqueInvocationIds` has always done
        // for the full resource below, so a reported id can be sent straight back to the transcript routes
        // (`./api-mutations.ts` `parseTranscriptInvocationId`) and no composite leaks to a client
        // (`../shared/run-identity.ts` keeps the composite private).
        ...(thread.invocationId === undefined || thread.invocationId.length === 0
            ? {}
            : { invocation_id: thread.invocationId }),
        ...(invocationIds.length === 0 ? {} : { invocation_ids: invocationIds }),
        // W22 (2026-11-17) — the conversation's RUN discriminator, on the host/UI roster plane
        // (`../harness-server.swagger.yaml` `ThreadSummary.epoch`). Emitted under exactly ONE condition: the runtime
        // record pairs an invocation id with the process that minted it (`../types/index.ts`
        // `HarnessThreadRecord.epoch`, which travels with `invocationId` and never ahead of it). A
        // conversation that never ran, and every conversation restored from a document written before the
        // field, therefore emits NO key — a legacy roster row projects byte-identically.
        //
        // WHAT THE TOKEN MEANS ON THIS ROW: "the process this conversation's LATEST recorded run executed
        // in" — i.e. the process that minted the `invocation_id` right above it. The two keys are ONE fact,
        // and that is what lets the browser rebuild `invocationRunKeyOf(invocation_id, epoch)`
        // (`../shared/run-identity.ts`) from two bare wire fields instead of guessing between two claimants
        // of a recycled id. The value is the BARE token, never `id\0epoch` — the run key is derived, and is
        // not a wire value anywhere. The field is host/UI-only — the model-facing `threadList` page strips it
        // (`../harness.ts` `modelThreadRosterOf`) and the turn/display plane never carries it.
        ...(thread.invocationId === undefined || typeof thread.epoch !== 'string' || thread.epoch.length === 0
            ? {}
            : { epoch: thread.epoch }),
        transcript_state: unreadable ? 'unreadable' : 'ok',
        ...(unreadable ? { transcript_error: invalid.error } : {}),
        message_count: unreadable ? 0 : entries.length,
        ...(entries.length === 0 ? {} : { chars: entryChars(entries) }),
        has_transcript: unreadable ? false : entries.length > 0,
        ...(preview === undefined ? {} : { preview })
    };
};

// Every BARE invocation id this conversation recorded, oldest first, capped at `MAX_ROSTER_INVOCATIONS`.
//
// THE SOURCE RULE, stated because the two sources are not interchangeable:
//   1. the store's persisted invocation join (`record.invocationThreads`, keyed by RUN so a recycled id is
//      not shared by two generations — `../shared/run-identity.ts`, written by `./sessions.ts`
//      `noteInvocationThread`). Iteration order is OBSERVATION order, so the card's original run comes
//      before the continuations that advanced the record's single slot;
//   2. the runtime record's OWN slot (`HarnessThreadRecord.invocationId`, the id of its latest run, and the
//      half `epoch` is paired with). It is appended only when the join does not already name it, because a
//      conversation can legitimately hold a run its durable join never names: a reset CLEARS the map
//      (`../sessions.ts:12473`), and the roster scan that writes the join is one-sided when the record
//      carries no epoch — the residual `./sessions.epoch-discrimination.test.ts` D2 pins, where the live
//      child's own record is the only thing that can identify its run.
//
// This is the roster-row twin of the store's own rule (`../sessions.ts` `invocationIdsOf`, which widens
// `SessionThread.invocationIds` the same way) and of `uniqueInvocationIds` below, from which it takes the
// bare-id strip, the dedup and the cap. Widening matters here and only here: the transcript join reads this
// list to find the CLAIMANTS of an id, so a row that omits the run its own record carries makes a contested
// id invisible on the export plane.
const rosterInvocationIdsOf = (record: SessionRecord, thread: { id: string; invocationId?: string }): string[] => {
    const ids = uniqueInvocationIds(record, thread.id, undefined);

    if (
        typeof thread.invocationId === 'string' &&
        thread.invocationId.length > 0 &&
        ids.length < MAX_ROSTER_INVOCATIONS &&
        !ids.includes(thread.invocationId)
    ) {
        ids.push(thread.invocationId);
    }

    return ids;
};

/** A bounded tail of the last transcript entry (never the whole transcript). */
const lastEntryPreview = (messages: readonly HarnessMessage[]): string | undefined => {
    const last = messages[messages.length - 1];

    if (last === undefined) return undefined;

    const content = typeof last.content === 'string' ? last.content : '';

    if (content.length === 0) return undefined;

    return previewText(content, THREAD_PREVIEW_CHARS);
};

/** Summed content length of a transcript, reported as a size signal only. */
const entryChars = (messages: readonly HarnessMessage[]): number =>
    messages.reduce((total, entry) => total + (typeof entry.content === 'string' ? entry.content.length : 0), 0);

/** The full thread resource: a row plus the invocation roster and the reference graph. */
export const threadResourceOf = (
    record: SessionRecord,
    row: ThreadSummary,
    messages: readonly HarnessMessage[],
    context: ReadContext,
    opts: { transcriptBytes?: number; transcriptRevision?: number } = {}
): ThreadResource => {
    const turn = owningTurnOf(record, row.id);
    const invocationIds = uniqueInvocationIds(record, row.id, turn);

    // W26 (2026-11-17) — the row this resource is built ON now seeds `invocation_id`/`invocation_ids`
    // (`threadRowOf` above), so the two writes below are OVERWRITES, not insertions: the keys keep the
    // position the row gave them (JSON key order follows first insertion) and the resource's rule wins the
    // value. That is deliberate and it is narrow: the resource keeps the JOIN-derived answer — `latestInvocationId`
    // and the map-only list, unchanged since R19 and pinned by ./threads.test.ts — and those agree with the
    // row's record-slot answer on every document whose join names the conversation, which is every document a
    // normal run writes. The two can differ only where the durable join does not name the run the record
    // carries (a reset cleared the map, or the one-sided roster scan of the D2 residual), and there the
    // resource simply keeps whatever the row stated.
    return {
        ...row,
        session_id: record.id,
        ...(turn === undefined ? {} : { origin_turn_id: turn.id }),
        ...(turn === undefined ? {} : { origin_invocation_id: record.turnInvocations.get(turn.id) }),
        ...(latestInvocationId(record, row.id) === undefined
            ? {}
            : { invocation_id: latestInvocationId(record, row.id) }),
        invocation_ids: invocationIds,
        // The roster budget is the store's own cap on the persisted invocation map; a
        // longer history reports `true` so a client never reads a truncated list as total.
        invocation_ids_truncated: invocationIds.length >= MAX_ROSTER_INVOCATIONS,
        ...(turn?.references === undefined || turn.references.length === 0
            ? {}
            : { references: turn.references.map((reference) => ({ ...reference })) }),
        ...(connectedThreadsOf(record, row.id).length === 0
            ? {}
            : { connected_thread_ids: connectedThreadsOf(record, row.id) }),
        transcript_revision: context.hub.getRevision('transcript', threadKey(record.id, row.id)),
        ...(opts.transcriptBytes === undefined ? {} : { transcript_bytes: opts.transcriptBytes }),
        revision: context.hub.getRevision('thread', threadKey(record.id, row.id))
    };
};

/** Cap on the invocation ids one roster row reports (bounded wire, same rule as the store). */
export const MAX_ROSTER_INVOCATIONS = 64;

// R19 (2026-11-17): the persisted `invocationThreads` map is keyed by INVOCATION RUN
// (`id\0epoch`, or the bare id for a document written before the epoch field existed) — see
// ./protocol.ts `invocationRunKeyOf`. These readers sit at the WIRE boundary, so every id they
// report goes through `invocationIdOfRunKey`: `invocation_ids`/`invocation_id` stay bare
// invocation ids, because a client joins them onto `TurnSection.invocationId`, which carries no
// epoch. A legacy document holds bare keys only and comes back unchanged, byte for byte.
const invocationIdOfEntry = (runKey: string): string => invocationIdOfRunKey(runKey);

/** Every invocation id recorded in this conversation, oldest first, capped. */
const uniqueInvocationIds = (record: SessionRecord, threadId: string, turn: { id: string } | undefined): string[] => {
    const ids: string[] = [];
    const seen = new Set<string>();

    for (const [runKey, mapped] of record.invocationThreads) {
        if (mapped !== threadId) continue;

        // One conversation that ran in two processes can hold the SAME bare id twice — once under
        // each epoch — so the cap and the uniqueness rule are both stated on the id, not the key.
        const invocationId = invocationIdOfEntry(runKey);

        if (seen.has(invocationId)) continue;

        seen.add(invocationId);
        ids.push(invocationId);

        if (ids.length >= MAX_ROSTER_INVOCATIONS) break;
    }

    return ids;
};

/** The most recent invocation observed in this conversation. */
const latestInvocationId = (record: SessionRecord, threadId: string): string | undefined => {
    let latest: string | undefined;

    for (const [runKey, mapped] of record.invocationThreads) {
        // Map order is observation order, so the last matching entry is the newest run this
        // document recorded — including a run of the same conversation in a later process.
        if (mapped === threadId) latest = invocationIdOfEntry(runKey);
    }

    return latest;
};

/** Reference EDGES out of this conversation (a link, not ownership). */
const connectedThreadsOf = (record: SessionRecord, threadId: string): string[] => {
    const connected = new Set<string>();

    for (const turn of record.turns) {
        if (turn.threadId !== threadId) continue;

        for (const reference of turn.references ?? []) {
            if (reference.threadId === undefined || reference.threadId === threadId) continue;

            connected.add(reference.threadId);
        }
    }

    return [...connected].sort();
};

// ---------------------------------------------------------------------------
// Transcript
// ---------------------------------------------------------------------------

/** The cheap head of one transcript: counts/size/validity, no content. */
export const transcriptMetadataOf = (
    record: SessionRecord,
    threadId: string,
    agent: string,
    messages: readonly HarnessMessage[],
    context: ReadContext
): TranscriptMetadata => {
    const invalid = record.invalidThreads.get(threadId);
    const roleCounts = { system: 0, user: 0, assistant: 0, tool: 0 };

    for (const entry of messages) {
        if (entry.role in roleCounts) {
            roleCounts[entry.role as keyof typeof roleCounts] += 1;
        }
    }

    const chars = entryChars(messages);

    return {
        session_id: record.id,
        thread_id: threadId,
        agent,
        transcript_state: invalid === undefined ? 'ok' : 'unreadable',
        message_count: messages.length,
        chars,
        // Serialized size signal: `chars` is what an editor shows, `bytes` what a client
        // would download. They differ only for non-ASCII content, which is honest.
        bytes: Buffer.byteLength(JSON.stringify(messages), 'utf8'),
        revision: context.hub.getRevision('transcript', threadKey(record.id, threadId)),
        role_counts: roleCounts,
        ...(invalid === undefined
            ? {}
            : { unreadable_reason: invalid.error, stored_type: storedTypeOf(invalid.messages) })
    };
};

/** The JSON type name of a stored unreadable value (the editor shows what it found). */
export const storedTypeOf = (value: unknown): 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null' => {
    if (value === null) return 'null';
    if (Array.isArray(value)) return 'array';

    const type = typeof value;

    if (type === 'string' || type === 'number' || type === 'boolean') return type;

    return 'object';
};

/** Counts + state for the `transcript.updated` stream signal (never the bodies). */
export const transcriptSignalOf = (
    threadId: string,
    revision: number,
    messages: readonly HarnessMessage[],
    unreadable: boolean
): TranscriptSignal => ({
    thread_id: threadId,
    revision,
    message_count: messages.length,
    transcript_state: unreadable ? 'unreadable' : 'ok'
});

// ---------------------------------------------------------------------------
// Queue / actions / usage / commands
// ---------------------------------------------------------------------------

/**
 * Every pending task, in pump order (legacy queue first, then each lane's backlog, then
 * the active run of each lane): the same ordering the store's own snapshots use, built from
 * the queue arrays themselves so no turn is copied.
 */
export const queueRowsOf = (record: SessionRecord): QueuedTask[] => {
    const ordered: SessionRecord['queue'][number][] = [...record.queue];

    for (const lane of record.lanes.values()) ordered.push(...(lane as ThreadLaneInfo).queue);

    ordered.sort((left, right) => left.index - right.index);

    return ordered.map((turn, position) => {
        const attachments = turn.attachments ?? [];

        return {
            turn_id: turn.id,
            index: turn.index,
            position,
            status: turn.status,
            prompt_preview: promptPreview(turn.prompt, QUEUE_PREVIEW_CHARS),
            prompt_chars: turn.prompt.length,
            ...(turn.threadId === undefined ? {} : { thread_id: turn.threadId }),
            ...(turn.threadLabel === undefined ? {} : { thread_label: turn.threadLabel }),
            ...(turn.references === undefined || turn.references.length === 0
                ? {}
                : { reference_labels: turn.references.map((reference) => reference.label) }),
            ...(attachments.length === 0 ? {} : { attachment_count: attachments.length }),
            // A queued turn has no `startedAt` yet, and its `updatedAt` IS the instant the
            // server accepted it, which is the figure this field states.
            ...(turn.startedAt === undefined ? { accepted_at: turn.updatedAt } : { accepted_at: turn.startedAt })
        };
    });
};

/** The usage fold: server-summed per-turn tallies, honest about providers that report none. */
export const usageFoldOf = (record: SessionRecord, context: ReadContext) => {
    const totals: HarnessUsage = { input: 0, output: 0, total: 0 };
    const byThread = new Map<string, HarnessUsage>();
    let reported = 0;

    for (const turn of record.turns) {
        const usage = turn.usage;

        if (usage === undefined) continue;

        reported += 1;
        totals.input += usage.input ?? 0;
        totals.output += usage.output ?? 0;
        totals.total += usage.total ?? 0;

        if (turn.threadId === undefined) continue;

        const share = byThread.get(turn.threadId) ?? { input: 0, output: 0, total: 0 };

        share.input += usage.input ?? 0;
        share.output += usage.output ?? 0;
        share.total += usage.total ?? 0;
        byThread.set(turn.threadId, share);
    }

    const perThread: UsageByThread[] = [...byThread.entries()].map(([thread_id, usage]) => ({
        thread_id,
        usage
    }));

    return {
        session_id: record.id,
        turn_count: record.turns.length,
        reported_turns: reported,
        // Absent, not zero: "the provider never reported" is not "the session cost 0".
        ...(reported === 0 ? {} : { usage: totals }),
        by_thread: perThread,
        // The per-thread fold is bounded by the thread budget, so a session at the cap
        // says so instead of implying its roster is complete.
        truncated: byThread.size >= HARNESS_SERVICE_LIMITS.thread_records,
        revision: context.hub.getRevision('usage', record.id)
    };
};

/** The slash commands this session's live registry answers, projected for a composer. */
export const commandRowsOf = (record: SessionRecord): CommandDescriptor[] => {
    const registry = record.harness.commands as Record<string, { name: string; description: string; usage?: string }>;

    return Object.values(registry ?? {})
        .map((command) => ({
            name: command.name,
            invocation: `/${command.name}`,
            description: command.description,
            ...(command.usage === undefined ? {} : { usage: command.usage })
        }))
        .sort((left, right) => left.name.localeCompare(right.name));
};

// ---------------------------------------------------------------------------
// Record store (the records/tasks panels' bootstrap and delta reads)
// ---------------------------------------------------------------------------

// T4 (data plane): the two projections behind
// `GET /v1/harness/sessions/{session_id}/records`. They are pure and live here rather
// than in ./api.ts because they are the ONLY place the engine's camelCase read model
// becomes the contract's snake_case wire rows — the same rule every other resource in
// this file follows (see the NAMING note at the top).
//
// WHY THE ENGINE'S `view()` AND NOT A `records list` CALL: a tool call answers the
// MODEL, so its output carries count facets, previews of `strings` fields, and a
// page cursor. A panel wants the declared field spec plus the rows, with no
// decoration; `view()` is that projection, built from the same entries, and it costs
// one synchronous read of state the engine already holds.

/** One declared field, projected for a renderer: the vocabulary a panel draws columns from. */
const recordFieldRowOf = (field: RecordFieldDefinition): RecordFieldDescriptor => ({
    key: field.key,
    type: field.type,
    // The engine treats an absent `required` as optional; the wire field is a plain
    // boolean, so a missing flag becomes `false` rather than an absent key.
    required: field.required === true,
    // Only an `enum` has a closed value set, and a panel needs it to build the filter
    // control. `readonly string[]` becomes a fresh mutable array: the engine's copy is
    // its own spec object and a response body must not hand out a live reference.
    ...(field.values === undefined || field.values.length === 0 ? {} : { values: [...field.values] })
});

// One stored entry, projected key by key in the COLLECTION's canonical order:
//   - `id` first, then the declared fields, then `rev`, then the attribution triple;
//   - a field the entry does not carry is ABSENT, never null — "not set" and "set to
//     nothing" are different facts for a renderer, and a `getOnly` field (a chapter
//     body) is excluded by the engine's list projection before it ever reaches here;
//   - an undeclared key is dropped, so a store edited by an older build cannot leak a
//     field the current collection spec does not describe.
const recordEntryRowOf = (fields: readonly RecordFieldDefinition[], entry: RecordEntry): RecordEntryRow => {
    const row: Record<string, unknown> = { id: entry.id };

    for (const field of fields) {
        if (entry[field.key] !== undefined) row[field.key] = entry[field.key];
    }

    // `rev` is the CAS token a guarded `records` write echoes as `expects: [{id, rev}]`.
    // It is NOT the stream revision and never a cursor for one.
    row.rev = entry.rev;

    // Attribution comes from the calling CONTEXT, never from tool arguments, and the
    // keys stay absent when the store has no such fact (an engine restored from a
    // snapshot written before attribution, or a caller with no agent identity).
    if (entry.updatedBy !== undefined) row.updated_by = entry.updatedBy;
    if (entry.updatedThreadId !== undefined) row.updated_thread_id = entry.updatedThreadId;
    if (entry.updatedAt !== undefined) row.updated_at = entry.updatedAt;

    return row as RecordEntryRow;
};

// One feed entry. `rev` inside it stays the COLLECTION's revision (Decision B's window),
// while `seq` is the store-wide position the client cursors on — the two are deliberately
// kept apart rather than flattened into one number, because a per-collection log is what a
// `records since:` read answers with.
const recordChangeRowOf = (change: RecordStoreChange): RecordChangeRow => ({
    seq: change.seq,
    collection: change.collection,
    rev: change.rev,
    id: change.id,
    op: change.op,
    ...(change.by === undefined ? {} : { by: change.by }),
    ...(change.threadId === undefined ? {} : { thread_id: change.threadId }),
    at: change.at,
    ...(change.fields === undefined ? {} : { fields: [...change.fields] }),
    ...(change.itemRev === undefined ? {} : { item_rev: change.itemRev })
});

/**
 * The bootstrap read: every collection, whole, plus the retained store-wide feed.
 *
 * `revision` is the caller's hub counter for the `records` resource, stamped so a client
 * can order this response against a `records.updated` frame it received at the same time
 * (a read at or above a frame's revision supersedes that frame — the stream contract's
 * staleness rule, identical to every other collection here).
 */
export const recordsSnapshotOf = (record: SessionRecord, revision: number): RecordsSnapshotResponse => {
    const view = record.harness.records();

    return {
        session_id: record.id,
        revision,
        store_rev: view.storeRev,
        collections_rev: view.collectionsRev,
        collections: view.collections.map((collection) => ({
            name: collection.name,
            store_rev: collection.storeRev,
            count: collection.count,
            fields: collection.fields.map(recordFieldRowOf),
            entries: collection.entries.map((entry) => recordEntryRowOf(collection.fields, entry))
        })),
        changes: view.changes.map(recordChangeRowOf)
    };
};

/**
 * The delta read: the feed after `since` and nothing else, plus the engine's honest
 * `reset` flag when that position has aged out of the retained window (or the store was
 * replaced by a reset/restore/restart). The flag is the engine's decision, never this
 * projection's — a client comparing two revision numbers cannot see a trimmed gap.
 */
export const recordsDeltaOf = (record: SessionRecord, since: number, revision: number): RecordsDeltaResponse => {
    const delta = record.harness.recordsChanges(since);

    return {
        session_id: record.id,
        revision,
        store_rev: delta.storeRev,
        collections_rev: delta.collectionsRev,
        changes: delta.changes.map(recordChangeRowOf),
        reset: delta.reset
    };
};

// ---------------------------------------------------------------------------
// Session toolbox
// ---------------------------------------------------------------------------

/**
 * Whether a name is one of the harness-owned control tools the runtime ships (`toolRequest`,
 * `tasks`, ...). SESSION semantics only, and today ONLY for the execution gate below: these
 * entries have no standalone implementation, so the session route is the one that can run
 * them. It is deliberately NOT the source of a session row's `protected` figure any more —
 * that is the kernel's own switchability answer, see `sessionToolRowsOf` — because the two
 * sets genuinely differ: `delegate` is refused by the kernel without being in this list, and
 * `syntax`/`files`/`shell` are in neither list and ARE switchable. The GLOBAL deployment
 * switch does not consult it either — every listed tool is switchable there
 * (./tool-settings.ts).
 */
const isCoreToolName = (name: string): boolean => CORE_TOOL_NAMES.includes(name);

/**
 * The catalogue entry one tool name resolves to, using the SAME lookup the global Tools
 * routes use (./api.ts resolves a name as `coreEntries.find(name) ?? catalogue.find(name)`).
 *
 * WHY THE HARNESS-OWNED HALF MATTERS: `createToolCatalogue()` carries the directly callable
 * tools, so a runtime name (`delegate`, `records`, `threadSend`, ...) is invisible to
 * `catalogue.find` and every row metadata field falls back to its "no entry" default —
 * `group: 'Created tools'`, `visibility: 'searchable'`, `session_bound: false`. That made the
 * session pane call `delegate` a created, searchable, non-session-bound tool while the global
 * Tools list called the same name a core, session-bound one. One resolver for both surfaces
 * is what keeps those two rows about one tool, and ./api.ts calls THIS function for its global
 * name lookups so the rule cannot be restated differently on either side.
 */
export const toolEntryOf = (name: string, context: ReadContext): CatalogueEntry | undefined =>
    context.coreEntries?.find((entry) => entry.name === name) ?? context.catalogue.find(name);

/**
 * Every live registry entry as a session row.
 *
 * The state a catalogue row CANNOT state comes from the running harness:
 *   - `declared`  - the frozen definition's `coreTools` carries the name, i.e. it is in
 *                   context on every request (NOT `definition.tools`, which is the larger set
 *                   this card REGISTERS and most of which still has to be discovered);
 *   - `enabled`   - THE CALL AXIS, T6's redefinition: "may an agent in THIS conversation call
 *                   it right now", which is TWO kernel states, not one:
 *                     `!withheldTools.has(name) && (isToolSwitchable(name) ? discoveredTools.has(name) : true)`
 *                   The first half is the conversation's own switch (../harness.ts
 *                   `withheldTools`, ../types/index.ts `Harness.withheldTools`) and it applies to
 *                   EVERY registered name, core ones included — that is the only way a row for
 *                   `write` can say "off". The second half is cap arithmetic
 *                   (`isToolSwitchable` means "holds one of the `maxEnabledTools` slots",
 *                   ../types/index.ts:3908-3933): a name with a slot is on exactly while the
 *                   capped set holds it, and a name with NO slot (a core declaration, or the
 *                   pending-only `toolCancel`) is in context through the declaration list, so it
 *                   is on unless this conversation switched it off.
 *                   THE TWO FALSES ARE NOT THE SAME FACT and a client must not merge them: a
 *                   WITHHELD name is one the operator turned off and `toolRequest` cannot even
 *                   list; an OFF-SLOT name is one `maxEnabledTools` evicted (or a name the
 *                   conversation has not discovered yet), which is not the user's decision and
 *                   stays discoverable — one `toolRequest` round puts it back. Neither half
 *                   states the DEPLOYMENT's switch, which outranks both and is only ever on the
 *                   global row (./tool-settings.ts, `GET /tools`); a ticked row is therefore a
 *                   statement about this conversation, not a capability promise
 *                   (./session-tools-deployment-deny.test.ts pins both directions);
 *   - `origin`    - `created` when a source revision is installed, `discovered` when the
 *                   enabled set contains a non-declared name, `catalogue` otherwise. It stays
 *                   keyed on the CAPPED SET (`discoveredTools`), NOT on the `enabled` figure
 *                   above: `discovered` means "this conversation holds a slot for a name it did
 *                   not declare", and a core declaration has no slot to hold, so `enabled: true`
 *                   on `write` must not relabel it `discovered`;
 *   - `protected` - the UNREGISTER axis, and after T6 nothing else: "this name cannot be
 *                   unregistered". It is the kernel's own `toolManage remove` rule read from the
 *                   live registry map (../harness.ts:3045 tests
 *                   `tools[removed].visibility === 'core'`, and this row tests the same map the
 *                   same way), so DELETE's 403 and this flag are one fact stated twice — even
 *                   for a created tool whose REGISTERED visibility differs from the catalogue
 *                   entry's. What it used to claim is gone: it was
 *                   `!harness.isToolSwitchable(name)`, the cap-slot predicate, and since every
 *                   registered name became switchable that predicate stopped being the
 *                   switchability story — reading it here hid the switch the user most wants
 *                   (a core name) while calling `toolCancel` un-registerable, which the kernel
 *                   disagrees with (`toolCancel` registers at `visibility: 'searchable'`, so
 *                   `remove` accepts it). It is NOT a claim about the PATCH: an `enabled`-only
 *                   patch answers 200 for every row, protected ones included. It is also not a
 *                   claim that DELETE succeeds: an INHERITED name with no session-local
 *                   registration answers 400 whatever this flag says (./api.ts
 *                   `deleteSessionTool`);
 *   - `source_*`  - the installed source revision, which is what makes the source route
 *                   worth calling.
 */
export const sessionToolRowsOf = (record: SessionRecord, context: ReadContext): SessionToolSummary[] => {
    const declared = new Set<string>(record.definition.coreTools ?? []);
    const enabled = new Set<string>(record.harness.discoveredTools ?? []);
    // THE CONVERSATION'S SWITCHES. Read once per projection (the handle's getter copies and
    // sorts the live Set), so every row in this page is stated against one moment. `?? []`
    // rather than a bare read: `withheldTools` is required on the `Harness` type, and a store
    // built over a hand-rolled handle (the read-context fusions in ./api.test.ts) may predate
    // the field — an absent list means "nothing switched off", which is the pre-T6 state and a
    // valid one, not a crash.
    const withheld = new Set<string>(record.harness.withheldTools ?? []);
    const sources = new Map(record.harness.toolSources().map((source) => [source.name, source]));
    // One rule decides `origin` and the budget, so a row and the page's budget can never
    // disagree about which revisions belong to this session.
    const created = new Set(createdToolNames(record));
    const live = liveToolNames(record);

    return live.map((name) => {
        const entry = toolEntryOf(name, context);
        const source = sources.get(name);
        const isDeclared = declared.has(name);
        const isEnabled = enabled.has(name);
        // THE KERNEL'S CAP-SLOT ANSWER, not a guess from `visibility`: `true` means this name
        // competes for one of the `maxEnabledTools` slots and is therefore in context ONLY while
        // the capped set holds it; `false` means a core declaration or a pending-only control,
        // which is in context through the declaration list and has no slot to lose.
        const holdsSlot = record.harness.isToolSwitchable(name);

        return {
            ...toolSummaryOf(entry, name, liveToolDescription(record, name)),
            session_id: record.id,
            declared: isDeclared,
            // The call axis: off if this conversation switched it off (any name), or if it holds
            // a slot that is currently not held. A slotless name that nobody switched off is in
            // context on every request, so `false` there would be a lie about a live tool.
            enabled: !withheld.has(name) && (!holdsSlot || isEnabled),
            // `created` is what this session registered; `discovered` is an enabled name this
            // session did not declare (a `toolRequest` match, or the host's new-session toolbox
            // seed — same slot in the same capped set); `catalogue` is everything else.
            origin: created.has(name) ? 'created' : !isDeclared && isEnabled ? 'discovered' : 'catalogue',
            // The unregister axis, read from the SAME live map the kernel's `remove` refuses
            // with (`src/harness.ts:3045` tests `tools[removed].visibility === 'core'`), so
            // DELETE's 403 and this flag are one fact stated twice — for a name whose REGISTERED
            // visibility differs from the catalogue's (a created tool declared `core`) the live
            // definition is the one that answers, and a stale catalogue guess would be the lie.
            protected: record.harness.tools[name]?.visibility === 'core',
            source_available: source !== undefined,
            ...(source === undefined ? {} : { source_revision: source.revision })
        };
    });
};

/** The live registry's names, in insertion order (the order the model sees them). */
const liveToolNames = (record: SessionRecord): string[] => {
    const listed = record.harness.runtime.listTools() as { name: string }[];

    return listed.map((entry) => entry.name);
};

/** The live description of one registry entry (a replaced implementation owns its text). */
const liveToolDescription = (record: SessionRecord, name: string): string | undefined => {
    const listed = record.harness.runtime.listTools() as { name: string; description?: string }[];
    const entry = listed.find((candidate) => candidate.name === name);

    return entry?.description;
};

/** One session tool's detail row: the summary plus the schema and the execution gate. */
export const sessionToolDetailOf = (record: SessionRecord, name: string, context: ReadContext): SessionToolDetail => {
    const rows = sessionToolRowsOf(record, context);
    const row = rows.find((candidate) => candidate.name === name);

    // A name the live registry does not hold cannot be addressed by this route: every caller
    // answers 404 from the row list first (`./api.ts` `getSessionTool`, `patchSessionTool`,
    // `deleteSessionTool`), so the row below is a type-complete fallback, not a claim a client
    // ever sees. What it states must still be TRUE for the name, which is why both figures are
    // the kernel's own answers rather than literals: `enabled: false` because an unregistered
    // name can be called by nobody, and `protected` from the SAME live-map expression
    // `sessionToolRowsOf` uses (../harness.ts `toolManage remove` refuses a name that is not
    // registered at all, so it is not the harness-owned core case this flag names). A fallback
    // that said `protected: true` would claim an un-registerable entry that does not exist.
    if (row === undefined) {
        return {
            ...toolSummaryOf(toolEntryOf(name, context), name),
            session_id: record.id,
            declared: false,
            enabled: false,
            origin: 'catalogue',
            protected: record.harness.tools[name]?.visibility === 'core',
            source_available: false,
            execution: toolExecutionScopeOf(name)
        };
    }

    const details = toolDetailsOf(record, name);

    return {
        ...row,
        ...(details.parameters === undefined ? {} : { parameters: details.parameters }),
        execution: toolExecutionScopeOf(name)
    };
};

/** Per-tool metadata the live registry states for itself (schema/visibility/parameters). */
const toolDetailsOf = (
    record: SessionRecord,
    name: string
): { parameters?: Record<string, unknown>; visibility?: ToolVisibility } => {
    try {
        const details = record.harness.runtime.manageTool(undefined, {
            operation: 'details',
            name
        }) as { parameters?: Record<string, unknown>; visibility?: ToolVisibility } | undefined;

        return details ?? {};
    } catch {
        // A registry that predates `toolManage details` still answers the row; only the
        // schema is missing, and the catalogue projection below supplies it.
        return {};
    }
};

/** How one entry may be called over HTTP, stated rather than inferred by the client. */
export const toolExecutionScopeOf = (name: string): ToolExecutionScope => ({
    // THIS IS THE EXECUTION AXIS, and it is a DIFFERENT predicate from the row's `protected`
    // flag and from `enabled`. `session_required` names the control-plane entries the runtime
    // ships that have NO standalone implementation (`CORE_TOOL_NAMES` = `toolRequest` and
    // `tasks`, ./harnesses/toolbox.ts:194-196), because only a live conversation can run them.
    // `protected` now answers the UNREGISTER question (`visibility: 'core'` — can this name be
    // removed at all), and `enabled` answers the CALL question (may an agent here call it); a
    // name can be all three at once. Concretely after T6: `read`, `write`, `edit`, `glob`,
    // `grep` and `fetch` are `protected: true` (harness-owned, so DELETE 403s) AND
    // `enabled: true` until this conversation switches them off, AND `session_only` here —
    // while `toolRequest`/`tasks` are `session_required` because no global route can run them.
    // `toolCancel` is `protected: false` (its registered visibility is `searchable`), which is
    // yet another combination. The three figures disagree ON PURPOSE; none may be derived from
    // another (see the `isCoreToolName` note above and `sessionToolRowsOf`).
    scope: isCoreToolName(name) ? 'session_required' : 'session_only',
    // Manual execution is the documented session surface for every live entry. T6's session
    // switch does NOT reach this: `store.callTool` -> `harness.executeTool` bypasses discovery by
    // design, so a row the operator switched off is still executable over REST (and still callable
    // by a nested `context.callTool` from inside another tool).
    manual: true
});

/** The installed source revision of one session tool (the editor's payload). */
export const sessionToolSourceOf = (record: SessionRecord, name: string): SessionToolSourceResponse | undefined => {
    const source = record.harness.toolSource(name);

    if (source === undefined) return undefined;

    return {
        session_id: record.id,
        name: source.name,
        revision: source.revision,
        ...(source.sourcePath === undefined ? {} : { source_path: source.sourcePath }),
        ...(source.moduleText === undefined ? {} : { module_text: source.moduleText }),
        ...(source.source === undefined ? {} : { source: source.source }),
        ...(source.dependencies.length === 0
            ? {}
            : { dependencies: source.dependencies.map((dependency) => ({ ...dependency })) })
    };
};

// ---------------------------------------------------------------------------
// Session agents
// ---------------------------------------------------------------------------

// The LOWEST rank in the vocabulary, derived (never hard-coded) from the ordered list in
// ../types/index.ts so a vocabulary change needs no edit here.
const LOWEST_RANK = AGENT_RANKS[AGENT_RANKS.length - 1];

/**
 * The RANK one member holds in a harness.
 *
 * The definition's `ranks` map is the ONLY authority: this read never derives a rank from a
 * name, from roster order, or from "is this the entry agent" (entry is routing — which
 * conversation an unfocused submit opens — and the entry agent may hold any rank). A member the
 * map does not name holds `LOWEST_RANK`, because authority exists only where the definition
 * grants it. Any number of members may hold the same rank, including 'A'.
 *
 * The map is read as a partial because the harness DEFINITION's `ranks` is
 * `Partial<Record<string, AgentRank>>` (../types, B1's contract); a resolved descriptor map is
 * the same shape with every member named, and both read identically here.
 */
const rankOfMember = (ranks: Partial<Record<string, AgentRank>> | undefined, name: string): AgentRank =>
    ranks?.[name] ?? LOWEST_RANK;

/**
 * The live roster: what the session was BUILT with (the frozen definition) joined with
 * what it RUNS now (the running brains). Instruction TEXT is absent - it is one named
 * subresource away - so a roster read is constant-size however long the prompts are.
 *
 * R6 adds the removal guard to the row: `deletable` is false while the member owns a host
 * conversation, because `DELETE /sessions/{id}/agents/{agent_id}` answers 409 on exactly that
 * condition (./sessions.ts `removeSessionAgent`). Stating it here is what lets a client disable
 * the button instead of discovering the rule with a failing call.
 *
 * IT19 R2 ASYMMETRY, stated because the flag and the write are no longer the same predicate: this
 * read keys off `harness.threads()`, which hides a SOFT-DELETED (retained) conversation, while the
 * write behind it also refuses on a retained row — the runtime's backstop (../harness.ts
 * `removeAgent`) counts every thread state, because a retained document naming a removed agent
 * cannot restore. So `deletable: true` next to a deleted-but-retained thread is "the roster no
 * longer names a conversation", NOT a promise the DELETE succeeds; the refusal then states the
 * remedy that does release it (the session being deleted). Surfaced rather than hidden: a flag
 * computed from the discovery roster and a guard computed from the durable rows disagree, and the
 * client is better off meeting the 409 than a read model that pretends otherwise.
 *
 * R7 adds the session-defined members: a name in `preset.customAgents` was invented by THIS
 * conversation, so its text has no catalogue provenance — the row reports
 * `instruction_source: 'session'` for it and never asks the profile ladder about it.
 */
export const sessionAgentRowsOf = (record: SessionRecord, context: ReadContext): SessionAgentBinding[] => {
    const definition = record.definition;
    const members = [...definition.agents];
    const brains = record.harness.agents as Record<string, { model: () => string; instructions: readonly string[] }>;
    const overrides = record.preset.agentInstructions ?? {};

    // R6: the agents that own at least one independent conversation. One pass over the thread
    // records for the whole roster, and `origin === 'host'` is the whole distinction: a member's
    // DEFAULT conversation (`agent:<name>`) travels with it and never blocks a removal.
    //
    // NOT "the same predicate the runtime enforces" (it was, before IT19 R2): this roster skips a
    // soft-deleted row, ../harness.ts `removeAgent` does not — see the asymmetry note on this
    // function's header. The two deliberately stay different reads of the same fact, and the 409
    // from the stricter one is the honest answer.
    const threadUsers = new Set(
        record.harness
            .threads()
            .filter((thread) => thread.origin === 'host')
            .map((thread) => thread.agent)
    );

    // R7: the members this session invented (agent id → base instruction). Absent for every
    // harness definition and every session saved before R7, which is what keeps the existing
    // provenance ladder untouched for them.
    const customs = record.preset.customAgents ?? {};

    return members.map((name) => {
        const brain = brains[name];
        const inherited = definition.agentModels?.[name];
        // T6: the harness-wide default sits between a creation-time per-agent override and
        // the session/model fallback. It is the same frozen descriptor the agent was built
        // from, so this row and the brain cannot disagree about the baseline.
        const inheritedModel = inherited ?? definition.defaultModel ?? record.settings.model;
        const instructionText = (brain?.instructions ?? []).join('\n');
        const isCustom = Object.prototype.hasOwnProperty.call(customs, name);

        // A custom member's text can only have come from this conversation, so the ladder below
        // (harness override → global layer → shipped profile) is not asked: a custom name has no
        // profile, and `overridesOf`/`effective` would answer for a profile that does not exist.
        const source = isCustom
            ? 'session'
            : instructionSourceOf(name, overrides, record.preset.agentModels, context.agentState, instructionText);

        return {
            agent_id: name,
            profile: name,
            // The member's RANK ('A'–'Z', A highest). Preferred: what the LIVE harness resolves
            // (`../types` `Harness.ranks`, complete for every registered agent) — this roster already
            // reports what the session RUNS, not only what it was built with (see `model` below), and
            // the rank the runtime holds is the one that decides delegation. The frozen definition's
            // map is the fallback for a handle that reports no ranks (a scripted harness). This
            // replaces `role: 'primary' | 'subagent'`; several members may report the same rank, the
            // entry agent is NOT necessarily Rank A (entry is routing, see `deletable`), and a member
            // no map names holds the lowest rank.
            rank: record.harness.ranks?.[name] ?? rankOfMember(definition.ranks, name),
            // T27: the roster lists BOTH kinds of member, and the contract distinguishes them.
            // A member the harness definition shipped is `definition`; one bound into THIS
            // conversation by `POST /sessions/{id}/agents` is `session` — same trusted profile,
            // same live brain, but a binding this conversation made and may detach again. The
            // store keeps that provenance list on the record (durable, `sessionAgents`) rather
            // than inferring it from the preset, which a session-local override also mutates.
            origin: (record.sessionAgents ?? []).includes(name) ? 'session' : 'definition',
            model: brain?.model() ?? inheritedModel,
            inherited_model: inheritedModel,
            instruction_source: source,
            instruction_chars: instructionText.length,
            // R7: for a session-defined member the flag states the narrower truth: this
            // conversation re-wrote the agent's own base text (`PATCH …/instruction`). A profile
            // member keeps the pre-existing rule, which keys off the override source.
            ...(isCustom
                ? overrides[name] === undefined
                    ? {}
                    : { has_instruction_override: true }
                : source === 'harness' || source === 'session'
                  ? { has_instruction_override: true }
                  : {}),
            ...(brain === undefined ? {} : { guidelines_count: brain.instructions.length }),
            editable: true,
            // Detachability is governed by the ENTRY agent, not by rank: every session needs an
            // entry point, so the entry member is never detachable, while ANY other member is —
            // whatever its rank (several Rank A members can coexist and detach freely). R6: a
            // member that still owns a DISCOVERABLE conversation cannot be detached either — its
            // history would go with it. A soft-deleted conversation is not counted here (the
            // roster hides it) yet still blocks the write; see the asymmetry note on this
            // function's header.
            deletable: name !== definition.entry && !threadUsers.has(name),
            // A custom member always has a stated undo (`null` restores its stored base), and an
            // inherited member has one as soon as its text is not the plain shipped profile.
            restorable: isCustom ? true : source !== 'catalogue',
            ...(isAgentBusy(record, name) ? { busy: true } : {}),
            revision: context.hub.getRevision('session_agents', record.id)
        };
    });
};

/** Whether one member agent currently has a run in flight (a lane active turn names it). */
const isAgentBusy = (record: SessionRecord, agent: string): boolean => {
    for (const lane of record.lanes.values()) {
        const active = (lane as ThreadLaneInfo).active;

        if (active === undefined) continue;

        const thread = record.harness.thread((lane as ThreadLaneInfo).threadId);

        if (thread !== undefined && thread.agent === agent) return true;
    }

    return record.status === 'running' && record.harness.agent.name === agent;
};

/** Which layer supplies the text one member runs: the most specific override that exists. */
const instructionSourceOf = (
    agent: string,
    overrides: Record<string, string>,
    models?: Record<string, string>,
    state?: AgentState,
    liveText?: string
): 'catalogue' | 'global' | 'harness' | 'session' => {
    void models;

    // A per-HARNESS override is the more specific decision (it names this team), so it wins
    // over the deployment-wide layer; the layer is next, and only then the shipped profile.
    if (Object.prototype.hasOwnProperty.call(overrides, agent)) return 'harness';

    if (state === undefined) return 'catalogue';

    // T19: the global agent layer is a REAL source now (`PATCH /agents/:id`), so a roster row
    // says which text this member actually runs. Containment, not existence: a session created
    // BEFORE the operator edit runs the text its agents were seeded with, and calling that
    // "global" would credit a layer this conversation never ran on.
    const globalInstruction = state.overridesOf(agent).instruction;

    if (globalInstruction === undefined) return 'catalogue';

    if (liveText === undefined || liveText.length === 0 || liveText.includes(globalInstruction)) return 'global';

    return 'catalogue';
};

// ---------------------------------------------------------------------------
// Harness definitions and instructions
// ---------------------------------------------------------------------------

/** A definition card: identity, membership, declared tools, and the revision counter. */
export const harnessCardOf = (preset: HarnessPreset, hub: HarnessEventHub, tools: readonly string[]): HarnessCard => ({
    name: preset.name,
    title: preset.title,
    description: preset.description,
    requires_endpoint: preset.requiresEndpoint,
    // The ENTRY agent (routing: the agent an unfocused submit opens a conversation for) plus the
    // RANK map. These replace `primary` + `subagents`: membership is `agents`, authority is
    // `ranks`, and delegation targets are derived from rank rather than from a list. The map is
    // emitted whole — an empty one honestly states "no member was granted authority", which under
    // the rank rules means every member holds the lowest rank.
    entry: preset.entry,
    ranks: { ...preset.ranks },
    agents: [...preset.agents],
    tools: [...tools],
    // T6: the harness-wide inherited model baseline, present only when configured. A card is
    // where the harness-scope editor reads it; the same field flows into the identified
    // definition and a session's frozen definition.
    ...(preset.defaultModel === undefined ? {} : { default_model: preset.defaultModel }),
    builtin: preset.builtin,
    definition_revision: hub.getRevision('definition', preset.name)
});

/**
 * The identified definition read: a card plus the per-agent model overrides, the resolved
 * core-tool set, and the instruction SUMMARY (provenance + length, never the text).
 */
export const harnessDefinitionOf = (
    preset: HarnessPreset,
    hub: HarnessEventHub,
    registeredTools: readonly string[],
    coreTools: readonly string[],
    summary: HarnessInstructionSummaryEntry[]
): HarnessDefinition => ({
    ...harnessCardOf(preset, hub, registeredTools),
    core_tools: [...coreTools],
    ...(Object.keys(preset.agentModels ?? {}).length === 0 ? {} : { agent_models: { ...preset.agentModels } }),
    // T6: `default_model` rides the card above (`harnessCardOf`) and therefore this read too.
    // R2: the per-agent display colors, emitted under the same non-empty rule as
    // `agent_models`, so an uncolored definition keeps its exact pre-R2 shape. This is
    // the field the UI paints swatches from (`HarnessDescriptor.agentColors` in the
    // internal model, `agent_colors` on the wire); a member it omits is uncolored and
    // the host applies its own derivation.
    ...(Object.keys(preset.agentColors ?? {}).length === 0 ? {} : { agent_colors: { ...preset.agentColors } }),
    // U6 + F2: the per-agent PRESET-HISTORY bands this definition seeds (`agent_prefixes` on the
    // wire, `HarnessPreset.agentPrefixes` in the domain model). This field is the ONE map that is
    // ALWAYS stated by the identified read, `{}` included, and the reason is capability
    // negotiation rather than data: the harness PATCH REPLACES `agent_prefixes` and a present `{}`
    // is the explicit clear of every stored band, so a client may only send the map it has SEEN.
    // A pre-U6 backend answers this route 200 with no such property, and a client that read "the
    // GET worked" as "prefixes exist" would then show an editor whose save is a 400 ("Unknown field
    // agent_prefixes"). Presence is therefore the flag: ABSENT = a server with no preset editor,
    // `{}` = a server whose editor exists and seeds nothing. That negotiation only holds while an
    // empty map really is emitted, which is why the two text maps keep their non-empty omission
    // rule above (restating an empty TEXT map costs a client nothing) and the durable record keeps
    // the non-empty rule too (./harnesses/descriptor.ts `describeHarness` — a pre-U6 registry row
    // stays byte-identical through a restart round trip).
    //
    // A member keyed with `[]` still makes the map NON-empty (the contract's "this member seeds no
    // history"), so an explicit clear is echoed back rather than collapsing into "unconfigured".
    // The copy is turn-by-turn for the same reason ./harnesses/descriptor.ts projects a deep copy:
    // a band is an array of objects, and a response must not hand out the registry's own turn
    // references. A LIST card omits the field entirely (`harnessCardOf` is the card, and this read
    // is its only publisher), so the card row keeps its pre-U6 shape.
    agent_prefixes: Object.fromEntries(
        Object.entries(preset.agentPrefixes ?? {}).map(([agent, turns]) => [
            agent,
            turns.map((turn) => ({ role: turn.role, content: turn.content }))
        ])
    ),
    instruction_summary: summary
});

/**
 * One row per member with instruction provenance and length, no text.
 *
 * `source` is `harness` when THIS definition overrides the prompt, `global` when the
 * deployment-wide agent layer does (T19: `PATCH /agents/{id}` made that a real layer), and
 * `catalogue` when the trusted profile supplies it. The most specific layer wins, which is also
 * the order `./toolbox.ts` composes the prompt in, so a row cannot name a layer whose text the
 * next session will not actually run.
 */
export const instructionSummaryOf = (
    preset: HarnessPreset,
    profiles: readonly TrustedAgentProfile[],
    state?: AgentState
): HarnessInstructionSummaryEntry[] => {
    const overrides = preset.agentInstructions ?? {};

    return [...preset.agents].map((agent) => {
        const override = overrides[agent];
        const profile = profiles.find((candidate) => candidate.name === agent);
        const chars = typeof override === 'string' ? override.length : (profile?.instruction ?? '').length;
        const harnessOverride = typeof override === 'string';
        const globalOverride = !harnessOverride && state?.overridesOf(agent).instruction !== undefined;

        return {
            agent,
            source: harnessOverride ? 'harness' : globalOverride ? 'global' : 'catalogue',
            overridden: harnessOverride,
            chars
        };
    });
};

/** One member's effective instruction text plus its provenance and guideline rules. */
export const instructionTextOf = (
    preset: HarnessPreset,
    agent: string,
    profiles: readonly TrustedAgentProfile[],
    state?: AgentState
): HarnessInstructionTextResponse | undefined => {
    // A retired profile is absent from the selectable list but is still named by an existing
    // definition, so the shipped catalogue entry is the fallback for the text and guideline
    // rules that definition runs on.
    const profile = profiles.find((candidate) => candidate.name === agent) ?? state?.shipped(agent);
    const override = (preset.agentInstructions ?? {})[agent];

    if (profile === undefined && typeof override !== 'string') return undefined;

    const instruction = typeof override === 'string' ? override : (profile?.instruction ?? '');
    const harnessOverride = typeof override === 'string';

    return {
        harness_name: preset.name,
        agent,
        source: harnessOverride
            ? 'harness'
            : state?.overridesOf(agent).instruction !== undefined
              ? 'global'
              : 'catalogue',
        instruction,
        guidelines: [...(profile?.guidelines ?? [])],
        chars: instruction.length
    };
};

// ---------------------------------------------------------------------------
// Catalogue rows (global tools and agents)
// ---------------------------------------------------------------------------

/**
 * A catalogue row. `session_bound` is the entry's own flag (the harness-owned control
 * tools have no standalone implementation), projected snake_case.
 *
 * R3 — `enablement` is the state a Tools pane switches on, and the CALLER decides it
 * because only the caller can see the live deployment:
 *   - `enabled` - the global switch (./tool-settings.ts `isEnabled`, read per row so a row
 *                 reflects a click that happened after this request started).
 * It DEFAULTS to "on" — the state of a deployment with no global store consulted, and what
 * a caller that does not care (a session row, which states its OWN `enabled` after this
 * spread) gets. There is no `protected` field on a catalogue row: the global switch applies
 * to EVERY listed entry, core tools included (R5), so a row has nothing to withhold.
 */
export const toolSummaryOf = (
    entry: CatalogueEntry | undefined,
    name: string,
    liveDescription?: string,
    enablement?: { enabled: boolean }
): ToolSummary => ({
    name,
    group: entry?.group ?? 'Created tools',
    description: liveDescription ?? entry?.description ?? '',
    tags: entry === undefined ? [] : [...entry.tags],
    visibility: entry?.visibility ?? 'searchable',
    ...(entry?.availability === undefined
        ? {}
        : {
              availability: {
                  state: entry.availability.state,
                  ...(entry.availability.environment === undefined
                      ? {}
                      : { environment: [...entry.availability.environment] }),
                  ...(entry.availability.hint === undefined ? {} : { hint: entry.availability.hint })
              }
          }),
    session_bound: entry?.sessionBound === true,
    enabled: enablement?.enabled ?? true
});

/** A catalogue entry plus the schema and the execution gate only the detail read carries. */
export const toolDetailOf = (
    entry: CatalogueEntry | undefined,
    name: string,
    enablement?: { enabled: boolean }
): ToolDetail => ({
    ...toolSummaryOf(entry, name, undefined, enablement),
    ...(entry?.parameters === undefined ? {} : { parameters: { ...entry.parameters } }),
    execution: {
        scope: entry?.sessionBound === true ? 'session_required' : 'global',
        // Only an entry with a real implementation can run standalone.
        manual: entry?.tool !== undefined
    }
});

/**
 * A trusted profile as a list row: identity plus whether anything overrides it.
 *
 * T19: `profile` is the EFFECTIVE profile (the harness registry hands the merged view to
 * every reader), and the two flags come from the global overlay itself — a stated field,
 * not a guess from the text. `has_instruction_override` is the instruction specifically,
 * because that is the field a prompt editor highlights; `has_global_override` is any stated
 * field, because that is what makes a "restore the shipped profile" affordance meaningful.
 */
export const agentSummaryOf = (profile: TrustedAgentProfile, state?: AgentState): AgentSummary => {
    const overrides = state?.overridesOf(profile.name) ?? {};

    return {
        name: profile.name,
        title: profile.title,
        description: profile.description,
        has_instruction_override: overrides.instruction !== undefined,
        has_global_override: Object.keys(overrides).length > 0
    };
};

/**
 * The full trusted profile.
 *
 * T19: `instruction_source` says which layer the text the client is looking at came from —
 * `global` when the deployment's override layer states an instruction, `catalogue` when it
 * is the shipped profile's own text. `overridden_fields` names every field the global layer
 * currently replaces, so a UI can offer "restore" per field instead of overwriting the whole
 * profile with one PATCH. Both are stated from the overlay, never inferred from a string
 * comparison against the shipped text (an override that happens to equal the shipped value
 * is dropped by the layer, so an absent field genuinely means "catalogue").
 */
export const agentProfileOf = (
    profile: TrustedAgentProfile,
    hub: HarnessEventHub,
    referencedBy: readonly string[],
    state?: AgentState
): AgentProfile => {
    const overrides = state?.overridesOf(profile.name) ?? {};
    const overridden = (['title', 'description', 'instruction', 'guidelines'] as const).filter(
        (field) => overrides[field] !== undefined
    );

    return {
        name: profile.name,
        title: profile.title,
        description: profile.description,
        instruction: profile.instruction,
        guidelines: [...profile.guidelines],
        instruction_source: overrides.instruction === undefined ? 'catalogue' : 'global',
        ...(overridden.length === 0 ? {} : { overridden_fields: [...overridden] }),
        referenced_by: [...referencedBy],
        revision: hub.getRevision('agents', profile.name)
    };
};

/**
 * The frozen definition copy one session runs, with its source/current bookkeeping.
 *
 * The per-agent override maps it emits are the FROZEN ones, read off `record.definition`
 * (the `HarnessDescriptor` captured at creation): `agent_models` (R9), `agent_colors`
 * (R2) and `agent_prefixes` (U6/F1) appear only when the definition actually configured
 * something — the same non-empty rule `describeHarness` follows, and (unlike
 * `harnessDefinitionOf`, which states `agent_prefixes` even when it is empty to advertise the
 * template capability) the rule the SESSION read keeps, because a session client negotiates the
 * prefix feature from its own route instead. That is what lets the saved-session UI paint the
 * swatches and the seeded history this conversation was built with, rather than whatever
 * the live registry entry says after a later recolor.
 */
export const sessionDefinitionOf = (
    record: SessionRecord,
    context: ReadContext,
    source: { current: boolean }
): SessionDefinitionResource => {
    const definition = record.definition;

    // R7: the agents THIS session invented (name → base instruction). They are not catalogue
    // profiles, so the provenance ladder below cannot answer anything about them, and the frozen
    // `HarnessDescriptor` carries no field for them — the session's own preset copy is the only
    // authority. Reading it here is what keeps the summary honest (and keeps it from throwing) for
    // a roster that contains a member no profile defines.
    const customs = record.preset.customAgents ?? {};
    const sessionInstructions = record.preset.agentInstructions ?? {};
    const brains = record.harness.agents as Record<string, { instructions: readonly string[] }>;
    const definesCustomAgent = Object.keys(customs).length > 0;

    return {
        name: definition.name,
        title: definition.title,
        description: definition.description,
        requires_endpoint: definition.requiresEndpoint,
        // The frozen copy's ENTRY agent and RANK map — what this conversation was built with, so
        // a client paints the authority layout it actually runs, not whatever the live registry
        // entry says after a later rank edit. Replaces `primary`/`subagents`.
        entry: definition.entry,
        ranks: { ...definition.ranks },
        agents: [...definition.agents],
        tools: [...definition.tools],
        builtin: definition.builtin,
        definition_revision: context.hub.getRevision('definition', record.id),
        ...(definition.coreTools === undefined ? {} : { core_tools: [...definition.coreTools] }),
        ...(definition.agentModels === undefined || Object.keys(definition.agentModels).length === 0
            ? {}
            : { agent_models: { ...definition.agentModels } }),
        // T6: the frozen harness-wide default, so a saved session read states the baseline its
        // un-overridden members carry. Emitted only when the captured copy set one, which is
        // the same non-empty/additive rule the override maps above follow.
        ...(definition.defaultModel === undefined ? {} : { default_model: definition.defaultModel }),
        // R2/R1: the frozen definition's per-agent display COLORS, emitted under the exact
        // non-empty rule `harnessDefinitionOf` above and `describeHarness` use, so a session
        // built from an uncolored definition keeps its pre-R2 wire shape (and a document
        // saved before colors existed restores with no key at all). `record.definition` is the
        // frozen `HarnessDescriptor`, whose `agentColors` map (./harnesses/descriptor.ts
        // `describeHarness`) is copied from the same preset map that colored the agents this
        // session was built with — so the swatch a saved-session UI reads here is byte-identical
        // to the one the live conversation paints. A member the map omits has NO configured
        // color, and the client applies its own derivation for it.
        ...(definition.agentColors === undefined || Object.keys(definition.agentColors).length === 0
            ? {}
            : { agent_colors: { ...definition.agentColors } }),
        // U6/F1: the frozen definition's per-agent PRESET-HISTORY bands, so a saved-session UI can
        // show the history this conversation actually seeds and the preset editor can paint its
        // rows from the same bytes the factory re-seeds. `record.definition.agentPrefixes` is the
        // copy the registry wrote at creation (./harnesses/descriptor.ts `describeHarness`), and no
        // session write touches it — a band this conversation re-wrote lives in
        // `record.preset.agentPrefixes`, which is what `GET …/agents/{id}/prefix` reads.
        //
        // THE PRESENCE RULE DIFFERS FROM THE IDENTIFIED HARNESS READ ON PURPOSE. `api-reads.ts
        // harnessDefinitionOf` above always states `agent_prefixes` (`{}` included) because a
        // template client negotiates the capability from that property. A session client does not
        // need the property to answer the question: the session half of the feature is a ROUTE
        // (`GET /sessions/{id}/agents/{agentId}/prefix`), and a pre-U6 backend answers THAT with a
        // 404/405, which is what every session client already treats as "no preset editor". So the
        // map keeps the non-empty omission rule `agent_models`/`agent_colors` use here — with the
        // contract's one exception, a member keyed `[]` makes the map NON-empty and is echoed — and
        // a session frozen on a definition that seeds nothing keeps the exact pre-U6 wire row
        // (additive-compatible: an old client never sees a key it does not understand).
        ...(definition.agentPrefixes === undefined || Object.keys(definition.agentPrefixes).length === 0
            ? {}
            : {
                  // Turn-by-turn copy, same discipline as `harnessDefinitionOf`: the frozen
                  // descriptor is the durable authority for this session, and a response must not
                  // hand out its turn objects for a caller to rewrite.
                  agent_prefixes: Object.fromEntries(
                      Object.entries(definition.agentPrefixes).map(([agent, turns]) => [
                          agent,
                          turns.map((turn) => ({ role: turn.role, content: turn.content }))
                      ])
                  )
              }),
        ...(definition.agentInstructions === undefined && !definesCustomAgent
            ? {}
            : {
                  // T19: the provenance ladder matches ./toolbox.ts and the roster rows: a
                  // per-harness override first, then the global agent layer, then the shipped
                  // profile. `chars` is the length of the text the NEXT session on this
                  // definition runs, which is why it is taken from the effective profile rather
                  // than the catalogue constant.
                  instruction_summary: [...definition.agents].map((agent) => {
                      // R7: a session-defined member answers from THIS conversation, not from the
                      // ladder: `source: 'session'` states that the text is the agent's own base,
                      // `overridden` reports whether a later `PATCH …/instruction` re-wrote that
                      // base, and `chars` is the length of the text the live brain actually runs
                      // (falling back to the stored base when the roster exposes no brain). A
                      // custom name never resolves in `context.profiles`, so this branch also
                      // removes the `effectiveInstruction === undefined` hole the ladder below has
                      // for it.
                      if (Object.prototype.hasOwnProperty.call(customs, agent)) {
                          const live = brains[agent] === undefined ? undefined : brains[agent]!.instructions.join('\n');

                          return {
                              agent,
                              source: 'session',
                              overridden: Object.prototype.hasOwnProperty.call(sessionInstructions, agent),
                              chars: live === undefined ? (customs[agent] ?? '').length : live.length
                          };
                      }

                      const harnessOverride = Object.prototype.hasOwnProperty.call(
                          definition.agentInstructions ?? {},
                          agent
                      );
                      const globalInstruction = context.agentState?.overridesOf(agent).instruction;
                      const effectiveInstruction = context.profiles.find(
                          (profile) => profile.name === agent
                      )?.instruction;

                      return {
                          agent,
                          source: harnessOverride
                              ? 'harness'
                              : globalInstruction !== undefined
                                ? 'global'
                                : 'catalogue',
                          overridden: harnessOverride,
                          chars:
                              (definition.agentInstructions ?? {})[agent]?.length ?? (effectiveInstruction ?? '').length
                      };
                  })
              }),
        session_id: record.id,
        revision: context.hub.getRevision('definition', record.id),
        frozen_at: record.createdAt,
        source_revision: context.hub.getRevision('definition', definition.name),
        current_revision: context.hub.getRevision('definition', definition.name),
        current: source.current,
        ...(record.harness.discoveredTools.length === 0
            ? {}
            : { discovered_tools: [...record.harness.discoveredTools] })
    };
};

/** The session-visible failure envelope of a tool call, snake_case per the contract. */
export const toolCallFailure = (message: string, durationMs: number): ToolCallResult => ({
    ok: false,
    error: { message },
    duration_ms: durationMs
});

// ---------------------------------------------------------------------------
// Live stream bodies (T16)
//
// Each of these is the ONE small payload a stream update carries, rebuilt from the live
// record. Nothing here copies a turn, folds a projection, or builds a snapshot: a live update
// costs what it states. The key spelling matches the generated `WsUpdate*` payload field names.
// ---------------------------------------------------------------------------

/** The `session.updated` patch: metadata and counters, never turns/threads/transcripts. */
export const sessionStatePatchOf = (record: SessionRecord, context: ReadContext): SessionStatePatch => {
    const pending = pendingCountOf(record);

    return {
        id: record.id,
        ...(context.titles.get(record.id) === undefined ? {} : { title: context.titles.get(record.id)! }),
        status: record.status,
        ...(pending === 0 ? {} : { queue_depth: pending }),
        model: record.harness.agent.model(),
        agent_models: agentModelsOf(record),
        ...(record.lastError === undefined ? {} : { last_error: record.lastError }),
        revision: context.hub.getRevision('session', record.id)
    };
};

/** One live owner question as `action.opened` ships it (the recorded request plus the routing join). */
export const pendingActionRowOf = (
    record: SessionRecord,
    pending: { requestId: string; request: HarnessActionRequest; threadId?: string; agent: string; openedAt: number }
): PendingAction => {
    const turn =
        pending.threadId === undefined
            ? record.turns.find((entry) => entry.status === 'running')
            : [...record.turns].reverse().find((entry) => entry.threadId === pending.threadId);

    return {
        request: pending.request,
        turn_id: turn?.id ?? '',
        ...(pending.threadId === undefined ? {} : { thread_id: pending.threadId }),
        agent: pending.agent,
        received_at: pending.openedAt
    };
};

/** The server-summed token figures for one turn (`usage.updated`'s body). */
export const usagePatchOf = (
    record: SessionRecord,
    turnId: string,
    context: ReadContext,
    // The turn's display row, when the caller already has it cached (it carries the input
    // figures). Optional by design: reading a row is a cache read, never a fold.
    row?: { latestInput?: number }
): UsagePatch | undefined => {
    const turn = record.turns.find((entry) => entry.id === turnId);

    if (turn === undefined) return undefined;

    const usage = turn.usage;

    return {
        ...(turnId === undefined ? {} : { turn_id: turnId }),
        ...(usage === undefined ? {} : { usage: { ...usage } }),
        // `latest_input` is the figure a display ROW carries (`TurnSummary.latestInput`), so the
        // patch states it only when the caller hands that row in; `cached_input` is the provider's
        // own cache figure, present only when the provider reported one.
        ...(row?.latestInput === undefined ? {} : { latest_input: row.latestInput }),
        ...(usage?.cached === undefined ? {} : { cached_input: usage.cached }),
        revision: context.hub.getRevision('turn', turnKey(record.id, turnId))
    };
};
