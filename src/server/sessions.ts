// In-memory sessions for the harness server, with an optional durable store.
//
// A session owns exactly one harness instance and its conversation. Submitting a
// task appends to that conversation, so the UI can send another task later and the
// model still sees the earlier transcript. Persistence (R3b) is OPTIONAL: when the
// host supplies a database root, every structural mutation is written through
// ./persistence.ts before it returns, background turn transitions (start, tool
// result, terminal) are saved as they happen, and a restart rebuilds the registry,
// then each session's frozen harness, then the core snapshot. With no root the
// store is exactly the previous in-memory behaviour (direct unit tests).
//
// FROZEN CONFIGURATION (R4): create() resolves a harness through the live registry
// exactly once. The preset object and a descriptor snapshot are captured on the
// session, so a later POST/PATCH — even one that rebrands the same built-in —
// affects only FUTURE sessions. This session keeps running (and reporting) what it
// was built with.
//
// The ONE live mutation is a model id (R2): setAgentModels retargets an agent in
// place, so the next request uses the new model while the harness, its history,
// and the frozen `definition` are untouched. Snapshots therefore report the live
// map, and `definition.agentModels` stays the creation-time record.
//
// THREE SUBMIT PATHS (R4, all retained):
//   - LEGACY: run() backs POST /sessions/:id/messages. The run is owned by that SSE
//     response: if its emitter fails the run is aborted, and a busy session is
//     rejected with 409 before a status line is sent.
//   - QUEUE: enqueue() backs POST /sessions/:id/tasks for MODEL work. It answers 202
//     immediately and the private lane pump executes each THREAD's backlog FIFO, so a
//     task keeps running after the browser disconnects. Watchers
//     (GET /sessions/:id/events) only unsubscribe on disconnect; nothing aborts an
//     accepted task except cancel/remove/delete.
//   - COMMAND: dispatch() is what POST /sessions/:id/tasks actually calls, and it is
//     the ONE splitter. A leading "/" is an OPERATOR command, so it runs HERE
//     (`harness.executeCommand`: no model request, no lane, no steering, no pending
//     cap) and its answer is recorded as one ordinary SessionTurn with SYNTHESIZED
//     `start`/`tool_call`/`tool_result` events, which is what lets the existing
//     renderers and a reload show it with zero frontend changes. Every other input
//     falls through to enqueue() untouched, so the queue contract is unchanged.
//
// SINGLE FLIGHT: every operation that mutates a session's harness is mutually
// exclusive: a queue pump turn, a legacy streaming run, a manual `callTool` (R8),
// and a reset all share the private `busy` flag. The pump WAITS for the gate (it
// never runs the harness alongside a legacy run or a manual call), while the
// legacy/manual paths reject with 409. A manual call is NOT a turn, so it never
// changes `status` or appends a SessionTurn; `busy` is released in a `finally` on
// success, failure, and cancellation. cancel() aborts an active run; a manual call
// has no controller.
//
// FRESH BLOCKS + RESULT REFERENCES (R2): a LEGACY `/messages` turn, and each
// unfocused submit (its own new host thread with an empty transcript), is a NEW
// block, not a resumed transcript. For the legacy path executeTurn reseeds every
// agent's conversation (`agent.reset()`, NOT `harness.reset()`), so the previous
// block's user/assistant messages are never inherited while discovery, todos,
// record stores, created tools, and the session's `turns` archive survive. A submit
// that names a thread is a CONTINUATION of that conversation (that is what a
// persistent thread means), and a submit to a RUNNING thread is steered into it.
// A task may
// carry `references` (or type `#LABEL`), which the store binds at enqueue and
// expands at EXECUTION from the referenced turn's recorded terminal `done`
// content; the raw `turn.prompt` stays user-facing. See shared/agent-results.ts
// for the block projection and prompt delimiters.
//
// Record ownership (H3): the server — not the browser — is the source of truth for
// the renderable transcript. Each submitted task becomes one SessionTurn that owns
// the prompt, status, timestamps, and every HarnessEvent the run produced
// (including events from members reached by delegation). `eventTimes` is a
// parallel epoch-ms array, so per-step and per-tool elapsed time survives a
// reload. `usage` is the server's running token tally for the turn, folded from the
// per-request `usage` events (see addUsage) and repeated on every stream frame, so
// a live tile and a reloaded one print the same number. Snapshots clone the turns,
// so a client that mutates a response cannot corrupt the live record.
//
// OWNER INTERACTION (N4): buildHarness installs ONE
// `interaction.actionRequest` handler on every session (fresh and restored, every
// preset). It parks the runtime's awaited promise in this session's
// `pendingActions` map, and answerAction (POST
// /sessions/:id/actions/:requestId/answer) settles exactly one entry after
// validating the choice against the request the model offered. Four unanswered
// questions are allowed at once (the runtime enforces the same bound); a fifth is
// rejected for the model, never auto-selected. cancel(), remove(), dispose(), the
// end of a turn, and the runtime's run signal all reject outstanding promises;
// finished ids stay in a bounded history so a stale card answers 409 rather than
// 404. After a restart nothing is resumed: every recorded question is expired, and
// the events remain the source a client renders question cards from.
//
// PERSISTENT THREADS (R1-R6): the harness owns persistent agent conversations
// (`harness.threads()`); the store owns the TURN records and decides which thread
// an input executes in.
//
//   - POST /tasks WITHOUT threadId opens a NEW standalone host thread for the ENTRY
//     agent (whatever rank it holds). A reference to a prior block is a LINK only (the roster
//     derives `connectedThreadIds`); `ownerThreadId` is reserved for the runtime's
//     delegation lineage, so stopping/deleting a referenced source never aborts or
//     purges the connected conversation.
//   - POST /tasks WITH threadId runs in that thread's own LANE. EVERY
//     thread-capable submit (new or addressed) runs in its lane: two plain submits
//     are CONCURRENT (F1), while one lane's backlog stays FIFO. The legacy
//     `session.queue` + pump survive only for a harness handle that predates the
//     thread API. `queueDepth` counts pending work across every lane, and
//     MAX_PENDING_TASKS spans them all. A legacy run or a manual tool call still
//     owns the session's exclusive gate and parks every lane.
//   - A submit to a RUNNING thread is STEERED (`harness.steerThread`) at the next
//     safe model boundary; no duplicate turn is recorded and the response returns
//     the owning turn with `steered: true`.
//   - Stopping one thread aborts its run and drops its queued turns; stopping all
//     (`/cancel {all:true}`) also stops every host thread and drops every backlog.
//   - Deleting a terminal thread purges its turns, its descendants' turns, the
//     result references that pointed at them, and the persisted copies BEFORE the
//     response. Turn INDICES are monotonic high-water marks and label counters are
//     recorded per turn, so deletion never renumbers a surviving record.
//
// CONSEQUENCES for existing readers (explicit, not silent):
//   - `SessionSnapshot.messages` stays the ENTRY AGENT's default conversation, so
//     it is empty for a threaded submit (the conversation lives in the thread; see
//     `SessionSnapshot.threads[].messages` and the per-turn `threadId`). The legacy
//     `/messages` route keeps appending to it exactly as before;
//   - an attachment-only submit (empty prompt) is a valid task, but a thread run
//     requires non-empty text, so its attachment markers become the run text; the
//     recorded `turn.prompt` stays the raw (empty) user text;
//   - each unfocused submit opens its own thread, which is bounded by the runtime's
//     MAX_THREAD_RECORDS (256). A long unfocused conversation reaches that bound;
//     the UI path (submitting the returned `threadId`) continues ONE thread instead;
//   - a harness handle that predates the thread API keeps the legacy behaviour
//     (see `threadsSupported`): no threads, no roster, fresh blocks on the root.
//
// Progress attribution: the runtime exposes ONE progress hook per harness. Its
// `thread` field is INVOCATION identity (`start` carries the prompt, later frames
// the id), and the same agent can run in two host threads at once, so the field
// alone cannot decide which recorded turn an event belongs to. Concurrent runs are
// therefore routed with AsyncLocalStorage: each run executes inside its own
// context, so the harness's progress callback (and a background tool completion it
// schedules) delivers to exactly that run's turn. A single active run remains a
// safe fallback when a callback escapes the async chain.
//
// Cross-references:
//   - ./protocol.ts — SessionSnapshot.turns/threads, SessionTurn, SessionStreamItem
//   - ./handler.ts  — forwards stream items verbatim; no turn inference there
//   - ./api.ts      — POST /tasks (202), GET /events (watcher), POST /cancel {all},
//                     POST/DELETE /sessions/:id/threads/:threadId[/cancel],
//                     GET/PUT /sessions/:id/threads/:threadId/transcript (C4),
//                     POST /sessions/:id/actions/:requestId/answer
//   - ./harnesses/registry.ts — the in-memory harness registry
//   - ./harnesses/descriptor.ts — describeHarness, the frozen definition
//   - ../shared/agent-results.ts — labels, block projection, reference prompt
//   - ../core/action.ts — validateActionChoice (the one answer parser)
//   - ../harness.ts — threads()/createThread()/sendThreadInput()/steerThread()/
//                     stopThread()/stopAllThreads()/deleteThread()

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type {
    Harness,
    HarnessActionChoice,
    HarnessActionRequest,
    HarnessActionRequestContext,
    HarnessAttachment,
    // R-boot: the per-build carriers the store forwards to every preset factory. Plugin
    // metadata is included because the plugin-settings store seeds its catalogue from the
    // CONFIGURED descriptors, not the generated manifest, when the boot configured a set.
    HarnessCommandConfiguration,
    HarnessCommandResult,
    HarnessDiagnosticEvent,
    HarnessEvent,
    HarnessInteractionConfiguration,
    HarnessKnowledge,
    HarnessKnowledgeStore,
    HarnessMessage,
    HarnessPlugin,
    HarnessPluginMetadata,
    HarnessPluginSettingsProvider,
    HarnessPreviewTranscriptContext,
    HarnessPreviewTranscriptResult,
    HarnessSnapshot,
    HarnessStateChangeEvent,
    HarnessThreadRecord,
    HarnessThreadSnapshot,
    HarnessThreadSteerReceipt,
    KnowledgeEngine
} from '../engine/harness';
// The rank vocabulary, from the type module (../types/index.ts), which is where the contract puts
// it. `AGENT_RANKS` is imported as a VALUE for two reasons: it is the ordered authority list
// (A = highest) that the binding validator reads, and it is the source of the DEFAULT rank this
// store gives a binding that names none — derived, never hard-coded, so a vocabulary change here
// cannot drift from the runtime's own rank rules (`rankIndexOf`/`isLowerRank` live there).
import { AGENT_RANKS, isAgentRank } from '../engine/types';
import type { AgentRank, HarnessPrefixTurn } from '../engine/types';
import type { HarnessPreset, RunnerSettings } from './harnesses/types';
import { validateAttachments } from '../engine/shared/attachments';
import {
    agentCodeOf,
    agentLabelParts,
    collectAgentLabelCounters,
    composeAgentResultPrompt,
    findAgentResultBlock,
    findLatestAgentResultBlock,
    listAgentResultBlocks,
    MAX_AGENT_REFERENCES,
    parseAgentReferenceLabels,
    readAgentResultReferenceList,
    referencedResultDeletedNote,
    referencedResultUnavailableNote
} from '../engine/shared/agent-results';
import type {
    AgentResultBlock,
    AgentResultReference,
    AgentResultSection,
    AgentResultTurn
} from '../engine/shared/agent-results';
// T16: the stream contract's resource-kind vocabulary, deep-imported (the shared barrel collides
// with the server's own names). It is a TYPE-only dependency: the store answers the broker's
// existence question with the same key the hub and REST stamp revisions under.
import type { StreamResourceKind } from '../engine/shared/harness-stream';

/**
 * T16: split a hub composite key (`session:turn`, `session:thread`) into its parts, accepting the
 * plain id form a subscription carries too. The fallback session id comes from the subscription's
 * own `session_id`, which is how a turn/thread resource addressed under a session scope resolves.
 */
const splitStreamKey = (id: string, fallbackSessionId?: string): [string | undefined, string | undefined] => {
    const separator = id.indexOf(':');

    if (separator < 0) {
        // A plain child id is meaningless without its session scope, and a plain session id is a
        // whole id: with a scope present, treat it as the child; without one, as the session.
        return fallbackSessionId === undefined ? [id, undefined] : [fallbackSessionId, id];
    }

    return [id.slice(0, separator), id.slice(separator + 1)];
};
import { ACTION_REQUEST_LIMITS, validateActionChoice } from '../engine/core/action';
// C4: the ONE transcript reader (`readHarnessMessages`) shared by snapshot(),
// restore() and the transcript editor, so the server can never persist a
// transcript its own restore would refuse, and a transcript it refuses is refused
// with the exact same message everywhere. Barrel import (core/index.ts) keeps the
// module graph identical to the rest of the server.
import { MAX_THREAD_RECORDS, readHarnessMessages, THREAD_AGENT_PREFIX } from '../engine/core';
// The ONE slash-line parser (core/command.ts). The store uses it only to DECIDE
// whether a submit is a command; the harness re-parses the same line when it
// executes it, so a host can never disagree with the server about what "/x" means.
import { parseCommandLine } from '../engine/core/command';
import { describeHarness } from './harnesses/descriptor';
// T27: a session-scoped agent binding composes its brain from the SAME trusted profile the
// preset factory uses (./harnesses/toolbox.ts `agentConfigurationFromProfile`), so a member
// added at runtime and a member a restart rebuilds cannot disagree about the prompt, the
// model, or the provider transport. `effectiveAgentProfile`/`agentInstruction` are the two
// halves of clearing an override back to the deployment's current text.
import {
    agentConfigurationForCustom,
    agentConfigurationFromProfile,
    customAgentInstruction
} from './harnesses/toolbox';
import { effectiveAgentProfile } from './harnesses/agent-state';
import { agentInstruction, isAgentProfileName } from '../engine/agents';
import {
    createHarnessRegistry,
    HarnessRegistryError,
    normalizeAgentModels,
    // U6: the ONE preset-history validator (./harnesses/registry.ts). The store re-wraps its
    // HarnessRegistryError into a SessionError the way `setAgentModels` already re-wraps the model
    // map's, so a bad band answers the same 400 wording from a harness PATCH, a session binding,
    // and a binding PATCH.
    requirePrefixTurns,
    presetFromRecord,
    presetRecordEquals,
    presetToRecord
} from './harnesses/registry';
import type { HarnessRegistry } from './harnesses/registry';
// R19/Part C: `resolveNetworkResumeLimit` is NOT imported here. The store reads the ceiling from
// the resolved runtime configuration (`DEFAULT_RUNTIME_CONFIGURATION` / `RunnerSettings`), and the
// parser itself is exercised where it is owned — ./config.test.ts pins its literal default and its
// env grammar, and ./network-resume.test.ts pins the precedence through the store.
import { DEFAULT_NETWORK_RESUME_LIMIT, mergeSettings, NETWORK_RESUME_LIMIT_MAX } from './config';
import type { ServerRuntimeConfiguration } from './config';
import { DEFAULT_RUNTIME_CONFIGURATION } from './config';
// T5 (R1): lane-worker execution. Imported through the subsystem barrel so the session layer
// has ONE boundary to the worker machinery, and never reaches into a primitive directly.
import {
    assessLaneWorkerCapability,
    createLaneAuthority,
    createLaneHost,
    // B6: the ONE rule for the boot posture a replica may rebuild from. It is used
    // twice on purpose — the creation/restore gate reads its `reasons`, and
    // `blueprintFor` ships its fields — so "approved" and "sent" cannot drift.
    laneBootPosture,
    laneWorkerEnvironment,
    laneWorkerUnsupportedMessage,
    planWorkerToolSurfaces,
    // T12: the field-correct scan text (`moduleText` + captured helpers), so the SESSION window
    // is computed from the same bytes the worker report and the authority's created-tool check
    // scan. Without it `memoryKeysFor` saw `undefined` for every shipped core tool.
    toolScanTextOf
} from './workers';
import type {
    LaneAuthority,
    LaneBlueprintSource,
    LaneHost,
    LaneTarget,
    LaneTurnResult,
    // B6: the deployment facts the capability gate and `blueprintFor` hand the same rule.
    LaneWorkerHostConfiguration
} from './workers';
// D4 (R1/R2/R4): the IO worker client, through the same subsystem barrel. `openHarnessIoClient`
// is the SYNCHRONOUS opener: the store constructor cannot await, and the client registers
// every operation issued before the handshake and releases it in call order once the worker
// answers (`./workers/io-client.ts`, "THE INTEGRATION CONTRACT").
import { digestMemoryValue, openHarnessIoClient } from './workers';
import type { HarnessIoClient, IoCloseSummary } from './workers';
import { HarnessPersistenceError } from './persistence';
// F7: THE ONE PLACE a session's downloads folder is spelled. `create` and `restoreSession` hand it
// to `buildHarness`, `blueprintFor` hands the SAME value to a lane replica, and the tool's
// destination is whatever the engine echoes back from `HarnessConfiguration.downloadsDirectory`
// (../engine/harness.ts:12980 / :18665 / :18786). Deleting the session deletes the folder because
// the folder is INSIDE `sessions/<id>/`, which ./journal.ts `remove()` erases recursively — no
// second cleanup path exists, so no second path can leak.
import { HARNESS_DATABASE_VERSION, harnessSessionDownloadsDirectoryOf, repairInterruptedToolCalls } from './persistence';
import type {
    HarnessDatabase,
    HarnessGlobalSettingsRecord,
    HarnessInvalidThreadRecord,
    HarnessPersistence,
    HarnessSessionRecord
} from './persistence';
// T5 (R2/R3): the runtime-level plugin settings store. The store OWNS it (one per SessionStore,
// hence one per HarnessRuntime / standalone listener) because it is durable registry-adjacent
// state written through the same document-header commit (`index.json`, ./persistence.ts:2329)
// as everything else at that scope.
import { createPluginSettingsStore, copyPluginSettingsStore } from './plugins';
import type { HarnessPluginSettingsStore, HarnessPluginSettingValues } from './plugins';
import { createToolSettingsStore } from './tool-settings';
import type { HarnessToolSettingsStore } from './tool-settings';
import type {
    CancelThreadResult,
    HarnessDescriptor,
    HarnessUsage,
    SessionInvalidThread,
    SessionPluginDiagnostic,
    SessionRollbackRecord,
    SessionSnapshot,
    SessionStatus,
    SessionStreamItem,
    SessionThread,
    SessionThreadView,
    SessionTurn,
    SessionTurnEvent,
    SessionView,
    SessionViewStreamItem,
    SessionViewSummary,
    ThreadTranscriptResponse,
    TurnBlockDetail,
    TurnStepDetail,
    UpdateThreadTranscriptResult
} from './protocol';
// T1.5's last mile: the shared cap on one session's plugin-diagnostic journal. Imported as a
// VALUE because `notePluginDiagnostic` trims the journal with it, and ./persistence.ts honours
// the same bound when it restores one (the constant lives in ./protocol.ts for that reason).
//
// R19 (2026-11-17): the same file owns the INVOCATION RUN KEY rule, because the roster's
// `invocationIds` wire shape (bare ids) and the store's join keys are the two ends of one
// contract. `invocationRunKeyOf` is what `noteInvocationThread` writes with, and
// `invocationIdOfRunKey` is what strips a run key back to the id a client can join.
import { invocationIdOfRunKey, invocationRunKeyOf, PLUGIN_DIAGNOSTIC_LIMIT } from './protocol';
// W19 (2026-11-17): the same-leaf helper `invocationRunKeyOf` came from. `noteInvocationThread` needs
// `isRunEpochMismatch` — the one-sided rule that decides whether a runtime record's slot belongs to the
// run being joined (V5 defect 2), and the reason an epoch-less record still binds instead of losing its
// join. `./protocol.ts` re-exports the key builders; this one is used server-internally only, so it is
// imported from its leaf rather than widening the published wire surface.
import { isRunEpochMismatch } from '../engine/shared/run-identity';
// R1/R3/R4: the compiled display surface. The fold is SERVER-only (the browser
// imports the types from ../shared/turn-display.ts and never this runtime), and the
// journal is the per-step durable log the compiled memory is rebuilt from.
import type {
    ContextBlock,
    DisplayProjectContext,
    TurnDisplay,
    TurnDisplayOp,
    TurnInstructionSource,
    TurnProjector
} from '../engine/shared/turn-display';
import { createTurnProjector, refoldTurn, steerBlockKeyOf, steerBlockKeysOf, steerSubmitList } from './turn-projector';
import { HARNESS_JOURNAL_VERSION, HarnessJournal } from './journal';
// Part C: `JournalRewriteRecord` is not imported here any more — the session layer never reads a
// journal rewrite record, and the name is the journal's own business (./journal.ts).
import type { JournalEventRecord, JournalProblem, JournalRollbackEntry, JournalRollbackRecord } from './journal';

const MAX_INPUT_LENGTH = 200_000;

// R7: the name shape of a SESSION-DEFINED agent — one a conversation INVENTS instead of
// selecting from the trusted catalogue (./harnesses/toolbox.ts `agentConfigurationForCustom`).
// The name is simultaneously a delegation id, a runtime agent-registry key, a default-conversation
// thread-id component (`agent:<name>`), and a key of the session's durable preset maps, so the
// rule is deliberately conservative: an alphanumeric first character (which also keeps a name
// like `__proto__` from landing on the PROTOTYPE of the runtime's plain-object agent map), then
// letters, digits, space, `.`, `_` or `-`, at most 64 characters in total, and never a control
// character. A catalogue profile id (`instruct`, `summarizer`, …) is lowercase-and-strict already,
// so this pattern never widens what a PROFILE binding accepts.
const CUSTOM_AGENT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,63}$/;

// The one name a custom agent may never take: `unknown` (any case) is the placeholder the UI
// paints for "no agent at all" (src/frontend/ui/agent-color.ts `UNNAMED_AGENT_PLACEHOLDER`), so
// an agent literally named that would render as a lookup miss everywhere it appears.
const CUSTOM_AGENT_RESERVED_NAME = 'unknown';

// Maximum number of PENDING (queued, not yet started) tasks per session. The
// active turn is not part of the queue, so a session can run one task with this
// many waiting. Exceeding it is a 429, and the submit mutates nothing.
const MAX_PENDING_TASKS = 100;

// Result references (R2) are bounded by the shared reader (MAX_AGENT_REFERENCES).
// The per-submit cap is enforced there, so the store and persistence cannot
// disagree about what a valid reference payload is.

// N4 owner interaction: one session can have at most this many unanswered
// actionRequest questions. The runtime enforces its own bound too, so this is the
// server's independent guard against a host (or a misbehaving runtime) parking
// more promise resolvers than a human could ever answer. A request past the bound
// is REJECTED (the model receives a readable tool error); it is never
// auto-answered.
//
// TEN, not four (T1 2026-12-02): one `actionRequest` call may ask up to ten
// questions, and each question is an ordinary single-question request, so the
// session cap has to admit a full batch or the engine's atomic reservation could be
// splintered by this independent guard. The value is DERIVED from
// `ACTION_REQUEST_LIMITS.questionsMax`, the same literal the engine's
// `MAX_PENDING_ACTION_REQUESTS` uses, so the three cannot drift.
const MAX_PENDING_ACTIONS = ACTION_REQUEST_LIMITS.questionsMax;

// Steered-submit audit bound per turn (F3). Only identity/timing/link metadata is
// kept — never a second copy of the event transcript.
const MAX_STEER_RECORDS = 64;

// This ring is the OPERATIONAL record (and the compact row's list): a rolling last-64. It is
// NOT the retention limit for what the user typed — every accepted submit's text is archived
// on the same turn WITHOUT a cap, so a context-bar segment stays resolvable however long the
// turn was steered (./protocol.ts `SessionTurn.steerTexts`, ./persistence.ts
// `readSteerTexts`). The fold mints, and this store resolves, from the merged list
// (./turn-projector.ts `steerSubmitList`).

// How many no-longer-answerable request ids a session remembers. `answerAction`
// uses this to distinguish "expired/already answered" (409) from "never existed"
// (404) after the pending entry is gone (including after a restart). Bounded so a
// long conversation cannot grow the set without limit; the oldest ids fall out
// first.
const MAX_COMPLETED_ACTIONS = 64;

// Readable rejection texts. The handler promise rejection is turned into a tool
// result by the runtime, so the model — not just a log — sees why no answer came.
const ACTION_CANCELLED_MESSAGE =
    'The action request was cancelled before the owner answered. Ask again only if the question is still required.';
const ACTION_RUN_ENDED_MESSAGE =
    'The run ended before the action request was answered. Ask again if the question is still required.';
const ACTION_SESSION_GONE_MESSAGE = 'The session was removed before the action request was answered.';
const ACTION_DUPLICATE_MESSAGE = 'An action request with this requestId is already pending.';

// The release text of a reference park that THIS turn's stop interrupted (Fix 1).
// `executeTurn` classifies the turn from the abort signal itself — `wasCancelled()` —
// so this string only surfaces if a stop lands while that flag is somehow unset; the
// turn still ends `cancelled`, never `error`.
const REFERENCE_WAIT_CANCELLED_MESSAGE = 'The wait for a referenced block was cancelled.';

// How long `deleteThread` lets the work it just aborted unwind before refusing the
// delete with the F4 atomicity 409 (Fix 2). The wait is event-driven — the drain fan
// wakes it on every settlement — so the bound only ever decides for a transport that
// ignores its abort signal and keeps the runtime's run object alive.
const DELETION_ABORT_SETTLE_MS = 2_000;

/**
 * T16: map an action settlement to the contract's closed `action.closed` reason set
 * (`WsActionClosed.reason`, src/shared/harness-stream.ts). The store's rejection TEXT is written
 * for the model, so the classification is done on the stable phrases above rather than on a
 * guess: cancel wording is `cancelled`, a run that finished without an answer is `ended`, and
 * everything else (a removed session, a stale promise) is `expired`.
 */
const actionClosedReason = (outcome: {
    ok: boolean;
    error?: unknown;
}): 'answered' | 'expired' | 'cancelled' | 'ended' => {
    if (outcome.ok) return 'answered';

    const message = outcome.error instanceof Error ? outcome.error.message : String(outcome.error ?? '');

    if (/cancel/i.test(message)) return 'cancelled';
    if (/ended/i.test(message)) return 'ended';

    return 'expired';
};

// One unanswered owner question, registered by the host callback that the runtime
// awaits. The store owns the resolver: POST /sessions/:id/actions/:requestId/answer
// settles it exactly once, and cancellation/removal rejects it so the runtime's
// tool call can finish instead of hanging a turn forever.
type PendingAction = {
    requestId: string;
    // R1-R6: the persistent thread whose run asked the question. Stopping or
    // deleting THAT thread expires only its own questions; a sibling lane's
    // question stays answerable.
    threadId?: string;
    // The already-validated request this pending answer belongs to. The answer
    // route re-validates the choice against it, so an option id the model never
    // offered is a 400 rather than an answer the runtime must trust.
    request: HarnessActionRequest;
    // T13: the requesting agent and the instant the question opened. The canonical
    // `PendingAction` row (src/shared/harness-api.ts) states `agent` and `received_at`,
    // and this record is the ONLY place those facts exist while the question is live: the
    // recorded `action_request` event belongs to a turn that may already have moved on.
    agent: string;
    openedAt: number;
    // The handler's own promise settlement (exposed so the store can settle it).
    settle: (outcome: HarnessActionOutcome) => void;
    // Run signal the runtime supplied; an abort expires the pending entry.
    signal: AbortSignal;
    // Bound abort listener, removed on settlement so a completed action leaves no
    // listener on a long-lived signal.
    onAbort: () => void;
    // Guard that makes the settlement idempotent (resolve/reject exactly once).
    settled: boolean;
};

// What settles one pending action: either an accepted choice or a rejection.
type HarnessActionOutcome = { ok: true; choice: HarnessActionChoice } | { ok: false; error: Error };

type Emit = (item: SessionStreamItem) => void | Promise<void>;

// One GET /sessions/:id/events subscriber. `emit` never owns a run (a throwing or
// slow watcher must not affect the pump), and `close` is how remove()/dispose()
// ends the stream instead of leaving it open forever. `unsubscribe` is called by
// the route when the client disconnects; it never cancels anything.
type SessionWatcher = {
    emit: Emit;
    close: () => void;
};

// R3: the compact display stream. A view watcher's frames are `SessionViewStreamItem`
// (turn ops / rows / views) and NEVER a raw event, so the browser's default traffic
// carries no step payloads.
type EmitView = (item: SessionViewStreamItem) => void | Promise<void>;

type ViewWatcher = {
    emit: EmitView;
    close: () => void;
};

// R4: how often a RUNNING session may rewrite its checkpoint shards. Every event is
// appended to the journal regardless; the checkpoint exists so a crash between two
// intervals loses at most this many milliseconds of PROGRESS deltas (a tool call,
// commit, start, done or cancellation always checkpoints through the existing
// strict/best-effort calls). 2s is bounded work per turn and far below the old
// per-non-delta-event full-document serialization.
//
// T22 F1 — what this gate now covers, and exactly what that costs. The core
// state-change observer (`noteStateChange`) used to bypass it and rewrite the whole
// document on EVERY committed mutation: two synchronous full writes per settled tool
// call, measured at 816 ms each on the live 110 MB document (279 ms deep-copying the
// recorded events + 407 ms pretty-serializing + 130 ms write/fsync/rename). For the
// 902-tool-call session that is ~1,470 s of blocked event loop — ~36 % of its run, and
// the source of the "sometimes very slow" UI. Every best-effort writer now shares this
// one interval, so the DURABILITY TRADE-OFF has to be read here:
//   - EVENTS: nothing is lost. `./journal.ts` still appends every event, per event,
//     un-throttled, and `mergeJournal` folds the log back over the document on restore.
//   - NON-EVENT state (the `session.core` conversation snapshot, thread rows, the usage
//     tally, labels, the queue): a crash now loses at most ONE interval of it, where the
//     old behaviour lost at most one mutation. Restore does not half-apply anything — it
//     regresses to an earlier COHERENT commit point, the same property `executeTurn`
//     argues for when it commits the fresh-block snapshot at turn start. The bound is
//     enforced, not incidental: a gated state change arms a TRAILING write for the rest of
//     the window (T25, `scheduleCheckpoint`), so a session that goes quiet right after a
//     mutation — a hanging tool, a plugin diagnostic, an idle lane commit — still commits
//     within one interval instead of leaving the document stale indefinitely.
//   - Anything that must be durable BEFORE a response is a strict `persistOrThrow` call
//     (enqueue, callTool, updateThreadTranscript, settings/registry/agents, the cancel
//     terminals), and those are untouched — a successful one also stamps the gate, so it
//     is never followed by a redundant best-effort rewrite of the same state.
const VIEW_CHECKPOINT_INTERVAL_MS = 2_000;

// One host thread's execution lane (R1-R6). Every thread-capable submit runs in a
// lane (F1); it owns:
//   - its own FIFO backlog (never mixed with the legacy `session.queue`);
//   - at most ONE active turn (the harness serializes inside a thread anyway);
//   - the cancellation state of that run, so stopping THIS thread cannot touch a
//     sibling lane's work.
// Independent lanes execute concurrently; the session-level `busy` gate (legacy
// run or manual tool call) parks every lane's pump, exactly like the legacy queue.
export type ThreadLane = {
    threadId: string;
    queue: SessionTurn[];
    active?: SessionTurn;
    controller?: AbortController;
    pumping: boolean;
    // Set by cancelThread/cancel-all BEFORE aborting: the harness rejects the run
    // with its own abort error, and this flag is what classifies the turn as
    // "cancelled" rather than "error" (there is no session-wide flag for lanes).
    stopRequested: boolean;
    // Set by `resumeThread` for exactly the window between its state check and the
    // continuation turn that check produces. Needed because neither durable signal
    // closes that window: `enqueue` pushes its turn only AFTER an await (the steering
    // probe), and the runtime's `stopped` flag is cleared only when the revived run
    // actually starts. Without this claim, two resumes accepted in the same tick each
    // pass the status check and the conversation gets TWO identical continuations.
    // Runtime-only (never persisted) and always released in a finally.
    resumePending?: boolean;
    // THE TURN THAT MUST CONTINUE FROM ITS OWN RECORDED PROMPT (IT19 R2 retention).
    //
    // `requeueTurnInPlace` sets this to the id of the turn it puts back on the lane, and
    // `executeTurn` consumes it once, at the moment the run is about to be dispatched. Why a lane
    // field instead of a field on the turn: the lane is runtime-only (a turn is a durable record
    // whose shape `./persistence.ts` reads back), and the claim is per-(lane, turn) — a stale id
    // left here can only ever match that one terminal row, never a later submit.
    //
    // WHAT IT FIXES: a stopped or interrupted run of a THREAD-bound turn now RETAINS its tail
    // (../harness.ts `runAgentCore`'s retention boundary), so the conversation already holds the
    // `user` message of the turn being re-run. The resume route re-runs THAT row in place, and the
    // runtime's root append (`brain.user(input)`) would add the same prompt a second time — the
    // provider would be billed for a question the transcript already records, and every later
    // request on that conversation would carry the duplicate.
    resumeRecordedInput?: string;
    // Progress recorder of the ACTIVE run. Used only as the fallback when the
    // AsyncLocalStorage context is unavailable (a callback the runtime scheduled
    // outside this run's async chain) and exactly one lane is active.
    sink?: (event: HarnessEvent) => Promise<void>;
};

// What ONE run's async context carries: the turn its events belong to, the
// persistent thread, and the recorder that appends/publishes them. The harness's
// progress hook is global, so this is how two concurrent thread runs keep their
// recorded events apart.
type TurnRunContext = {
    session: Session;
    turn: SessionTurn;
    threadId?: string;
    record: (event: HarnessEvent) => Promise<void>;
};

// Extra execution knobs for executeTurn. The legacy `/messages` path passes none
// of this (fresh block, exclusive, response-owned); a queue submit passes the
// persistent thread it was accepted for.
type TurnExecutionOptions = {
    // The persistent thread this turn runs in. Undefined only for a legacy
    // `/messages` turn (the response-owned fresh block).
    threadId?: string;
    // The lane that owns this turn, when it was addressed through a thread lane.
    lane?: ThreadLane;
    // Reset every agent conversation before the run. TRUE only for the legacy
    // `/messages` path, which keeps the historical fresh-block semantics. A host
    // thread is born with an empty transcript, so it never needs a reset (and a
    // reset would destroy the continuation a threaded submit asked for).
    freshBlock?: boolean;
};

// T13: exported for the canonical REST read model (./api-reads.ts), which needs the LIVE
// record to build bounded pages. The name stays internal otherwise; `SessionRecord` is the
// alias the read layer imports so a reader knows it is a live view, never a detached
// snapshot. Nothing outside this package should treat these fields as a wire contract.
export type Session = {
    id: string;
    // The resolved preset THIS session runs. Captured at creation; the registry
    // replacing its entry later does not reach into this object.
    preset: HarnessPreset;
    // Metadata snapshot of the same preset, so a reload can render the frozen
    // configuration without re-resolving anything (which may have changed).
    definition: HarnessDescriptor;
    settings: RunnerSettings;
    harness: Harness;
    status: SessionStatus;
    createdAt: number;
    updatedAt: number;
    lastError?: string;
    // T16: the session's display title (durable, see `HarnessSessionRecord.title`). The contract
    // names the field on a session row and on a session PATCH, so it lives on the record rather
    // than in a process-only map.
    title?: string;
    // T27: the members BOUND AT SESSION SCOPE (`POST /sessions/{id}/agents`) rather than
    // inherited from the harness definition. Membership itself lives in `definition.agents`
    // and `preset.agents` (the session's own frozen copies), so this list carries exactly the
    // one fact those copies cannot state: which rows the contract reports as
    // `origin: "session"` instead of `origin: "definition"`, and therefore which bindings a
    // later `DELETE` may detach again. Durable (`HarnessSessionRecord.sessionAgents`); a
    // session that never bound anything keeps its pre-T27 document shape with the field
    // absent.
    sessionAgents: string[];
    controller?: AbortController;
    // Assigned only while a run is streaming. A progress event with no sink (the
    // harness should not produce one then) is dropped rather than buffered.
    sink?: (event: HarnessEvent) => Promise<void>;
    // Single-flight gate for EVERY operation that mutates this harness: a
    // streaming run, a queue turn, AND a manual tool call. Manual calls are not
    // turns, so they cannot use `status` (`running`/`idle`/`error` is what the UI
    // renders); this private flag is what makes them mutually exclusive with a
    // run, a reset, or a second manual call. It is set synchronously before the
    // first await and released in a `finally`, so no path can leave it stuck.
    busy: boolean;
    cancelled: boolean;
    // Every task the session has run, oldest first. Cleared by reset(), removed
    // with the session. This is server state, never rebuildable from messages.
    // Queued turns are in this list too (status 'queued'), so the record is
    // complete before execution begins.
    turns: SessionTurn[];
    // FIFO backlog submitted through enqueue(). Every entry is also in `turns`
    // with status 'queued'. A turn leaves the queue when the pump starts it or
    // when cancel({ all: true }) drops it. Pending only: the active turn is not
    // here, which is why queueDepth never counts it.
    queue: SessionTurn[];
    // R1-R6: per-thread execution lanes for turns submitted WITH a threadId (or
    // whose thread was addressed later). Created lazily; a lane with no queued and
    // no active turn is kept (cheap) so steering/stop lookups stay simple.
    lanes: Map<string, ThreadLane>;
    // Monotonic turn-index high-water mark. A turn index is assigned once and never
    // reused, so deleting a thread does not renumber surviving turns; a fresh
    // session starts at 0 and reset() starts a new conversation at 0 again.
    turnSequence: number;
    // Conversation-scoped result-label counters AT THE START of each turn, keyed by
    // turn id (shared/agent-results.ts). Deleting a thread removes its entries but
    // never rewrites a survivor's, so surviving labels stay stable.
    labelSeeds: Map<string, Record<string, number>>;
    // Highest occurrence ever minted per two-letter code (tombstone high-water).
    // Survives deletion of every turn carrying a label, so a retired textual label
    // is never re-minted for different content. Only counters are kept — never the
    // content they described.
    //
    // T14: mirrored with `threadLabelHighWater` (see raiseThreadLabelHighWater).
    // Both are views of the ONE canonical per-code label sequence that legacy
    // `/messages` blocks, nested blocks and conversation names all draw from, so a
    // persisted document that lost either map still recovers the ordinals.
    labelHighWater: Map<string, number>;
    // R8: stable agent-prefixed display label of every persistent conversation,
    // keyed by thread id (`RR1`, `IT1`, …). IDs stay opaque runtime values; this is
    // the ONE user-facing conversation name shared by the roster, the turn badge,
    // the root/child block header and a `#` reference. It is allocated once per
    // thread (never per invocation, run or continuation) and persisted.
    threadLabels: Map<string, string>;
    // Highest conversation label ordinal minted per agent code. Kept when a thread
    // is deleted so a retired display name (`RR3`) is never re-minted for another
    // conversation — the same non-reuse rule as `labelHighWater`.
    //
    // T14: the two maps are MIRRORED views of one canonical per-code sequence, not
    // disjoint namespaces. A legacy `/messages` block reserves its ordinal here too
    // (so the first user conversation after three legacy turns is `RR4`), and a
    // conversation name raises `labelHighWater` (so it can never be re-minted as a
    // block label). Allocation reads the HIGHEST of both.
    threadLabelHighWater: Map<string, number>;
    // F1 (2026-11-17): consecutive NETWORK-CLASS run failures per conversation, keyed by
    // thread id. Raised when a turn settles `error` on a network-class stop reason and cleared
    // by a turn that settles `done`; while it is below `networkResumeLimit` the store
    // auto-resumes the conversation (see the rule at the top of this file, next to
    // `INTERRUPTED_MESSAGE`). Entries are pruned at 0, so an empty map is the common case and
    // the durable field stays absent.
    //
    // DURABLE (./persistence.ts `HarnessSessionRecord.networkFailures`): the whole point is
    // that a provider still down across a restart does not buy the conversation a fresh set of
    // resumes. Read-only for a host — it is projected onto the snapshot, never accepted.
    //
    // ITS KEYS ARE CONVERSATION-LIFETIME (T-W14): a deletion retires the entry with the
    // conversation (`markDeletedThread`), a revival re-arms it at 0 (`reactivateThreadRow`), a reset
    // clears the map, and a restore drops every entry the document still carries for a conversation
    // it names no more or marks retired (`pruneRestoredNetworkStreaks`). Without those, the map is
    // write-mostly: it keeps an id forever after the conversation is gone, and a revived conversation
    // inherits the number its retired life left behind.
    networkFailures: Map<string, number>;
    // F1: the ceiling THIS session enforces, resolved once at creation/restore:
    // the per-provider `settings.networkResumeLimit`, else the deployment runtime's
    // `networkResumeLimit` (`HARNESS_PROVIDER_NETWORK_RESUME_LIMIT`), else
    // `DEFAULT_NETWORK_RESUME_LIMIT`. Stored rather than derived per read because all three
    // inputs are fixed for a session's life, and every surface (the streak rule, the snapshot,
    // the REST resource) must state the SAME number.
    networkResumeLimit: number;
    // F1: the live runaway guard — auto-resumes STARTED for one turn row, keyed by turn id.
    // Never persisted (a restart is a fresh budget) and never consulted for anything but the
    // guard; see the note above `JOURNAL_ROLLBACK_LIMIT`.
    autoResumeClaims: Map<string, number>;
    // F1: conversations whose stop reason was read off the RESTORED document rather than
    // written by a run in this process. This is what bounds the legacy `api-error` acceptance:
    // only a stale row qualifies, and only while the streak is 0 (one shot per conversation).
    // In-memory by design — a restart re-arms the one shot, and a live run of this build
    // removes the entry permanently by rewriting the record's reason.
    legacyNetworkReasons: Set<string>;
    // F4 (2026-11-17): the ROLLBACK lines this session's journal holds, kept in memory so a
    // compaction can re-emit them (`compactJournal` rewrites the whole file, and a rewrite
    // that dropped the evidence lines would delete an abandoned attempt a second time). Loaded
    // from the file at restore (`mergeJournal`) and appended in the file's own order.
    //
    // Inline only: in `ioExecution: 'worker'` the coordinator holds no journal handle and the
    // rewrite frame carries event records alone, so the durable copy there is
    // `Session.rollbacks` below.
    journalRollbacks: JournalRollbackRecord[];
    // F4: the checkpoint-side copy of every abandoned attempt, keyed by turn id (bounded by
    // `TURN_ROLLBACK_LIMIT` per turn). This is the copy that makes "what did the rolled-back
    // attempt die of" answerable after the resume removed its events from `turns[].events`,
    // and the only one that survives a worker-mode compaction.
    //
    // DURABLE (./persistence.ts `HarnessSessionRecord.turnRollbacks`); projected read-only
    // onto `SessionSnapshot.turnRollbacks` / `SessionView.turnRollbacks`.
    rollbacks: Map<string, SessionRollbackRecord[]>;
    // Invocation id recorded by each THREAD turn's root run, keyed by turn id. The
    // roster exposes it as originInvocationId and it survives a restart.
    turnInvocations: Map<string, string>;
    // T9/T10: the system-instruction TEXT each turn's agents actually ran with, keyed
    // by turn id (one entry per agent). No harness event carries an instruction, so
    // this is the only honest source for the context bar's `system` segment: the store
    // freezes it when a turn starts (and again when a new agent's `start` is recorded),
    // and a later instruction edit cannot move a count that is already recorded.
    //
    // Absent for an agent with no recorded evidence (a legacy document), and the fold
    // then emits NO system segment rather than guessing one from today's catalogue.
    turnInstructionSources: Map<string, TurnInstructionSource[]>;
    // F6: every invocation observed in a persistent conversation, mapped to that
    // thread. A child conversation can run many times; the runtime record keeps only
    // the LATEST invocation id, so this map is what lets deletion purge EVERY persisted
    // agent-result record the runtime removes. Persisted, because a restart must still
    // purge correctly.
    //
    // R19 (2026-11-17): THE KEY IS AN INVOCATION RUN, NOT AN ID — `id + "\0" + epoch` when the
    // `start` frame names the process that minted the id, the BARE id when it does not
    // (./protocol.ts `invocationRunKeyOf`, mirroring the client fold's `runKeyOf`,
    // ../frontend/ui/turns.ts:1649). WHY: `id` comes from a per-process counter (../harness.ts
    // `runSequence`:8268, raised — never reset — at restore:8153 and by `reserveIdentity`:8235),
    // so a restarted harness mints `15` again for a DIFFERENT conversation and first-write-wins
    // on a bare-id key silently binds the new run to the old conversation. Measured in the
    // operator's own document: `invocationThreads["15"] = "thread-14"` (a pre-restart delegated
    // child) kept naming the post-restart MAIN conversation, which is how one conversation's name
    // (`IT4`) ended up printed on another conversation's row.
    //
    // READERS MUST FALL BACK TO THE BARE ID (see `invocationThreadOf` / `liveThreadLabel` /
    // ./turn-projector.ts `conversationLabelOf`): every key rule degrades to the bare id, so a
    // document written before this change — no epoch anywhere — resolves byte-identically to
    // today. Nothing migrates, and the persisted `Record<string,string>` shape is unchanged
    // (./persistence.ts `readStringMap` accepts a NUL inside a key).
    invocationThreads: Map<string, string>;
    // C4: conversations whose stored transcript could NOT be read, keyed by thread
    // id. Populated by tolerant restore (one broken thread cannot drop a whole
    // session) and by a PUT that submits a structurally invalid transcript.
    //
    // The thread itself always stays in the harness with a VALID placeholder
    // transcript, so the roster, the model path and persistence keep working;
    // this map is where the raw, unmodified value lives so the visualiser can show
    // it and the operator can fix it. An entry is dropped as soon as a readable
    // transcript replaces it.
    invalidThreads: Map<string, HarnessInvalidThreadRecord>;
    // R2 (retention) — the store's own RETENTION LEDGER: every host conversation this session has
    // marked inactive, mapped to the epoch milliseconds of that transition.
    //
    // WHY A LEDGER AND NOT JUST THE `core.threads` ROW: `session.core` is re-captured wholesale from
    // `harness.snapshot()` at a dozen places in this file (every persist, every stop, every lane
    // commit, every rollback), and every one of those re-derives is a chance to lose the marker even
    // though the kernel DOES write it today (../harness.ts `snapshot()`'s `hostThreads` projection
    // emits `inactive`/`inactiveAt` when the live record holds them — verified, not assumed). What the
    // ledger is the floor UNDER is precisely the cases where a re-derive cannot carry it: the
    // projection taken in the window between this store writing the marked document and the runtime
    // reaching its own boundary, a lane-committed core whose thread rows came from the authority's
    // canonical fold (./workers/lane-authority.ts `threadsOf` rebuilds a row field by field and keeps
    // no soft-delete key), and the row the kernel retires at the retention bound
    // (../harness.ts `capRetiredThreadRecords`) while this store still holds the transcript. The
    // ledger is the one copy of that fact no re-derive can erase, and it has exactly two writers:
    // `markDeletedThread` (adds) and `reactivateThreadRow` (removes, because a host `sendThreadInput`
    // revives — ../harness.ts clears the marker on its own record in the same call).
    //
    // It is applied to the document at the single write funnel (`sessionRecord`) and rehydrated on
    // restore, so the file a `shell` reads always carries the marker, and the read projections
    // (`isThreadInactive`) answer from it rather than from a core copy that may be mid-re-derive.
    // Entries are dropped when the retention bound prunes the row (`capThreadRecords`, through
    // `sessionRecord`), which is what keeps a pruned conversation from being rewritten forever.
    //
    // The value is the transition stamp, and `undefined` is a real value: a document may carry
    // `inactive` without `inactiveAt` (../types documents the pair as independently optional), and
    // the ledger must be able to re-write exactly the shape it read rather than invent a stamp.
    inactiveThreads: Map<string, number | undefined>;
    // pipeline T1.5's last mile: the plugin diagnostics this session produced, OLDEST FIRST,
    // capped at `PLUGIN_DIAGNOSTIC_LIMIT` (the oldest entries are dropped once it is full — a
    // plugin that throws on every turn must not grow the durable document without bound).
    //
    // WHY IT LIVES HERE AND NOT ON A TURN: the diagnostic names a PLUGIN and a lifecycle hook,
    // not a conversation turn — a manual tool call, a slash command, an async wake and a lane
    // commit can all produce one, and the framework failure kinds (`handler-threw`,
    // `handler-timed-out`, `invalid-decision`) describe the host's plugin surface rather than
    // any one run. A host that wants to blame a turn still can: the framework kinds carry the
    // failing `event`, and a `policy` report carries its own structured payload.
    //
    // Durable (`HarnessSessionRecord.pluginDiagnostics`) because "the compactor has been failing
    // since before the restart" is exactly the fact an operator needs after a restart. It is
    // written with the NEXT save rather than scheduling one: a diagnostic is an observation, and
    // scheduling a whole-document rewrite for it would let a chatty plugin drive the save rate
    // (the standing coalescing rule, docs/tasks/2026-11-09-context-inclusion-followups.md F6).
    pluginDiagnostics: SessionPluginDiagnostic[];
    // R4 (session-scoped plugin settings): THIS SESSION'S OWN plugin-settings store — one
    // `Map<plugin, Map<key, value>>` of overrides, per session, and the ONLY thing its
    // harness's live provider reads.
    //
    // It is created by `copyPluginSettingsStore(processStore)` immediately BEFORE
    // `buildHarness` in `create` (so the harness's provider reference is the session's map
    // from its very first read), and by `createPluginSettingsStore({ values:
    // record.pluginSettings })` on a restore (so a restart rehydrates the session's own copy,
    // not today's template). After that, only the session-scoped routes write it.
    //
    // WHY IT RIDES ON THE RECORD (rather than a `Map<sessionId, store>` on the store): the
    // harness's provider closure, `sessionRecord` (the durable projection), `blueprintFor`
    // (the lane replica's snapshot) and the REST row builder all need it, and all of them
    // already hold this object — a side map would be one more thing to keep in step with
    // `sessions.delete` and with a harness replacement. It is runtime state, never serialized
    // directly: `sessionRecord` writes `plugins.snapshot()`, the same way `harness` is
    // serialized as `core`.
    plugins: HarnessPluginSettingsStore;
    // True while a LEGACY /messages run owns this harness. Manual calls set `busy`
    // without changing `status`, so the aggregate status needs its own flag to know
    // when a real run is active.
    legacyRunning: boolean;
    // GET /events subscribers. Only remove()/dispose()/unsubscribe detach one.
    watchers: Set<SessionWatcher>;
    // True while the pump loop owns the queue. Set synchronously before the loop
    // awaits, so a concurrent enqueue never starts a second worker.
    pumping: boolean;
    // Pump iterations waiting for the single-flight gate (a manual call or a
    // legacy run holds it). releaseBusy() wakes them; they re-check `busy` and
    // retry the SAME queue head, so FIFO order is never skipped.
    busyWaiters: (() => void)[];
    // waitForIdle() callers, resolved after the drain snapshot is published.
    drainWaiters: (() => void)[];
    // Result-reference waiters (R2). A turn that references a block belonging to
    // a turn that is still queued/running parks here until that turn reaches a
    // terminal status; every settlement path wakes them and they re-check. FIFO
    // means this is normally a no-op (prior turns finish first), but the wait is
    // explicit so a reference can never expand partial/still-streaming content.
    turnWaiters: (() => void)[];
    // Turn ids whose conversation `deleteThread` is purging RIGHT NOW (Fix 2). A
    // reference waiter parks while its target is queued/running; a forced deletion
    // makes that row terminal long before the purge removes it, and waking the
    // waiter in that window would inject a "ended as cancelled" note for a block
    // that is about to be gone. The mark keeps the waiter parked through the purge,
    // and `deleteThread` releases it (with a final wake) on EVERY exit — success,
    // refusal, or rollback — so a waiter can never be stranded. Runtime-only: the
    // durable record never sees it, because the marked rows themselves are deleted.
    deletingTurnIds: Set<string>;
    // enqueue()'s per-turn completion resolvers, keyed by turn id. Resolved when
    // the turn reaches a terminal status or is dropped by cancel-all.
    settlers: Map<string, () => void>;
    // N4: unanswered actionRequest questions from the ACTIVE run, keyed by the
    // runtime-generated requestId. Populated by the interaction handler below and
    // settled by answerAction (POST .../answer) or by cancellation/teardown.
    pendingActions: Map<string, PendingAction>;
    // N4: bounded FIFO of request ids that can no longer be answered (answered,
    // cancelled, expired, or restored after a restart). A late answer for one of
    // these is a 409, not a 404.
    completedActions: string[];
    // C2/R5: the subset of `completedActions` that reached a HUMAN/FORK ANSWER (an
    // `action_answer` outcome), kept in the same bounded FIFO order. `completedActions`
    // means "no longer answerable" — it is NOT a statement that the question expired,
    // and feeding it to the fold as `expiredRequestIds` is what re-marked an answered
    // card as expired (see `expiredActionRequestIds`).
    answeredActions: string[];
    // Set by remove()/dispose(): the pump stops, pending turns are discarded, and
    // no later frame is published for this session.
    disposed: boolean;
    // Last committed core snapshot (R3b). Refreshed by the state-change observer
    // at every mutation boundary, including inside an active run (core allows a
    // synchronous snapshot there), so a completed tool/store change is durable
    // before the next provider request. A tool that is STILL executing when the
    // process dies has not reached its boundary; that residual is documented and
    // the interrupted turn is never replayed.
    core: HarnessSnapshot;
    // -----------------------------------------------------------------------
    // R1/R3/R4: the compiled DISPLAY surface, maintained AS the run goes.
    //
    // One projector per turn, holding that turn's display tree and row. The recorder
    // folds each stored event through it exactly once (see `executeTurn`), so
    // `getView`/`listViews` read a CACHE instead of re-walking events, and the raw
    // `get()`/`list()` copy of every event is not paid just to build a compact
    // response. A terminal turn is rebuilt from the journal/checkpoint at restore,
    // never lazily per request.
    projections: Map<string, TurnProjector>;
    // `GET /views/:id/events` subscribers. Mirrors `watchers`; a view watcher never
    // sees a raw frame, and a raw watcher never sees a display frame.
    viewWatchers: Set<ViewWatcher>;
    // The per-step durable log for this session (undefined for an in-memory store).
    journal: HarnessJournal | undefined;
    // Journal problems worth telling an operator about: write failures and READ
    // corruption. Surfaced through `journalErrors`, never swallowed silently. A
    // crash-truncated tail is included but flagged as tolerated by the reader.
    journalProblems: string[];
    // Memo for the per-turn result-block projection (labels are the store's). Keyed
    // by turn id; invalidated by the turn's own status/updatedAt/event-count stamp.
    blockCache: Map<string, { stamp: string; blocks: AgentResultBlock[] }>;
    // Last full-document checkpoint for THIS session, so a long run writes the
    // document at a bounded interval instead of once per step (R4).
    checkpointAt: number;
    // T22 F1: the COLD-START ANCHOR. The interval gate starts OPEN for one session, so the
    // first committed mutation boundary after a create or a restore is always made durable —
    // that is the snapshot a crash between two intervals falls back to, and the two
    // mutation-boundary contracts in ./persistence.test.ts (a completed tool's store writes,
    // a hanging tool's transcript ending on its unresolved `tool_call`) depend on it. It
    // costs ONE extra document write per session (and per restore), never per tool call, and
    // strict saves deliberately do NOT clear it: `persistOrThrow` stamps `checkpointAt`, and
    // only this flag survives that stamping, which is what keeps the anchor from being
    // swallowed by the create/turn-start commits that precede the first mutation.
    firstCommitPending: boolean;
    // T25: the TRAILING half of the checkpoint throttle (see `scheduleCheckpoint`). A gated
    // state change arms ONE timer for the rest of the window; the timer performs the write the
    // gate deferred. Absent means "nothing is outstanding".
    checkpointTimer?: ReturnType<typeof setTimeout>;
    // T25: when that timer was armed, i.e. the earliest instant the pending write describes.
    // `persistOrThrow` compares it against the moment its record was built to decide whether
    // the document it just committed already contains the deferred change (cancel the flush)
    // or not (keep it pending).
    checkpointArmedAt?: number;
};

// T13: the two aliases the canonical read model imports (./api-reads.ts). A live view,
// never a detached copy: the read layer must not pay a `snapshot()` to answer a page, and
// it must never write through these. `ThreadLaneInfo` exists for the same reason - the
// per-lane backlog is where `queue_depth` and the queue page actually live.
export type SessionRecord = Session;
export type ThreadLaneInfo = ThreadLane;

// What start.ts/runtime.ts hand the store (R3b). `persistence` owns the file,
// `database` is the document already loaded from it. Both are optional: without
// them the store is the previous in-memory implementation. `onPersistenceError`
// is how a background save failure becomes observable (the core observer swallows
// our callback's exceptions, so we never throw from a notification); the default
// logs to stderr and the last message is also exposed as `persistenceError`.
//
// `onRestoreError` is the same injectable-reporter convention for the OTHER
// direction: one saved session this build cannot rebuild (a snapshot naming a
// tool that has since been renamed, a hand-edited record, a stale model map).
// Such a session is DROPPED, never fatal, and the message is reported here —
// the default is stderr and every message is also kept in `restoreErrors`.
// The one NON-drop report is a session that was KEPT after `pruneStaleEnabledTools`
// switched off an enabled name this build no longer registers: that line states the
// session restored, so a host that counts reports must not read one as a lost
// conversation (`list()` still returns it).
export type SessionStoreOptions = {
    persistence?: HarnessPersistence;
    database?: HarnessDatabase;
    onPersistenceError?: (error: Error) => void;
    onRestoreError?: (error: Error) => void;
    // T1.5's last mile (ADDITIVE): the reporter for a plugin diagnostic this store received on
    // behalf of a session — a hook that threw, timed out, or returned an unparseable decision, or
    // a plugin's own `policy` report (the shipped compaction pass names what it withheld). The
    // journal itself always lands on the session (durable, and projected onto the snapshot and
    // `GET /sessions/{id}`); this hook only replaces the STDERR line the failure kinds print, and
    // only for those kinds, so a host with its own log pipeline can stay quiet without losing the
    // record. The default is stderr, matching `onPersistenceError`/`onRestoreError`.
    onPluginDiagnostic?: (diagnostic: SessionPluginDiagnostic) => void;
    // T5 (R1/R3): the RESOLVED server runtime. `threadExecution: 'worker'` makes every turn,
    // manual tool call and slash command run on a lane worker; the default is today's inline
    // behaviour. Deliberately an OPTION on the store rather than a per-session field: the
    // execution model is a deployment property, and a session cannot opt into a promise the
    // process did not make.
    runtime?: ServerRuntimeConfiguration;
    // THE DEPLOYMENT'S REGENERATE-REQUEST SHAPER FACTORY (T1/C2). The regenerate route
    // bypasses `turn.before`, so a host that owns request-only context needs a policy on
    // that path too. The factory is called for EVERY harness build with THAT SESSION's live
    // `pluginSettings` provider; its result rides `HarnessPresetReport.previewTranscript`
    // into a shipped/toolbox preset, which forwards it to
    // `HarnessConfiguration.previewTranscript`. Absent keeps the library identity default,
    // and a preset that ignores the report keeps it too (the documented report limit).
    //
    // A FACTORY, not a value: the shaper must read the session's own `source_id`/`enabled`
    // values, and a session's provider does not exist until `buildHarness` is running. The
    // second argument is the frozen preset name, so a deployment can return `undefined` for
    // the preset whose factory installs its own SUPPORTED shaper (the `chat` card) and a
    // fail-clear default for every other preset. The returned function is synchronous and
    // request-only by the engine contract.
    //
    // The ROUTE reads this through `SessionStore.previewTranscriptFor`, so the policy also
    // applies to a custom preset whose factory ignored `HarnessPresetReport.previewTranscript`.
    previewTranscript?: (
        provider: HarnessPluginSettingsProvider,
        preset: string
    ) => ((context: HarnessPreviewTranscriptContext) => HarnessPreviewTranscriptResult) | undefined;
    // D4: the IO worker client that owns this store's durable writes. Normally LEFT OUT and
    // created by the constructor when `runtime.ioExecution === 'worker'` (one client per
    // database root). Supplying one is the explicit override: a host that owns the thread's
    // lifecycle injects it, and `inline` + an injected client still means worker semantics,
    // because an injected client IS the write path. In-memory stores (no `persistence`)
    // refuse one: there is nothing off-loop to write.
    io?: HarnessIoClient;
    // T7: the cross-session KNOWLEDGE base every harness this store builds writes through
    // (`HarnessConfiguration.knowledge`, ../types). Accept either form:
    //   - a VALUE (a `KnowledgeStore`, or a bare `KnowledgeEngine`) — a host that owns one
    //     object for the process and hands this store that reference;
    //   - a FUNCTION — what ./runtime.ts passes, because `createHarnessRuntime` is sync while
    //     the store's load is async, and a restored session builds its harness inside THIS
    //     constructor, possibly before the load settles. The build-time read
    //     (`buildHarness`) therefore sees the live answer: the shared engine early, the store
    //     as soon as it lands, one object either way.
    // Absent (an in-memory store, a test, a library host) means each harness gets its own
    // in-memory engine: knowledge still works, and the member carries no durability verbs.
    knowledge?: HarnessKnowledge | (() => HarnessKnowledge | undefined);
    // -------------------------------------------------------------------
    // R-boot — THE DEPLOYMENT'S HARNESS CONFIGURATION
    // -------------------------------------------------------------------
    //
    // These three are the per-BUILD half of `HarnessBootConfiguration` (./harnesses/boot.ts).
    // They live on the store because it is the ONE place every harness is constructed
    // (`buildHarness`, fresh and restored), so a configured plugin set/toolbox reaches a
    // shipped preset, an HTTP-created preset and a frozen record alike — no factory has to
    // know about the deployment.
    //
    // THE `undefined` vs `[]` DISTINCTION IS THE CONTRACT:
    //   - `undefined` = "this host did not configure this axis" (a direct `new SessionStore`,
    //     a test, the CLI), so the factory/library default stays byte-identical;
    //   - `[]` = "this deployment configured ZERO", which is what both server boot seams
    //     always pass, because the boot contract makes omission mean none.
    //
    // The COMPLETE plugin set applied to every harness build. `undefined` keeps each
    // factory's own default (the generated `BUILTIN_PLUGINS`); `[]` applies none; an array
    // applies exactly those entries. Forwarded through `HarnessPresetReport.plugins`, which
    // `createToolboxHarness` turns into `builtinPlugins: []` + `plugins: <list>`.
    plugins?: readonly HarnessPlugin[];
    // The catalogue `GET/PATCH /plugins` reads and validates against. `undefined` keeps the
    // generated manifest; `[]` lists no plugin at all. A boot seam derives this from
    // `plugins` so a row can never describe a plugin the harnesses do not load, or the
    // reverse.
    pluginDescriptors?: readonly HarnessPluginMetadata[];
    // Slash commands this deployment registers on every harness build (after the kernel's).
    // `undefined` = none configured; an empty list is equivalent.
    harnessCommands?: readonly HarnessCommandConfiguration[];
};

// Recovery wording used when a turn was running at save time. The policy is
// "mark interrupted, never replay": the turn keeps its recorded events, the
// session reports an error, and no tool operation is re-executed. A queued
// (never started) backlog is preserved but NOT auto-started; it stays paused
// until an explicit submit starts the pump (FIFO) or cancel({ all: true }) drops it.
const INTERRUPTED_MESSAGE =
    'The previous run was interrupted by a server restart; it was not replayed. Review the recorded events before continuing.';

// ---------------------------------------------------------------------------
// F1 (2026-11-17): AUTO-RECOVERY OF A NETWORK-DROPED THREAD
// ---------------------------------------------------------------------------
//
// THE RULE, stated exactly (the store is the only place that decides it):
//
//   A persistent conversation's consecutive NETWORK-CLASS failure streak is raised when
//   the turn that owns its run settles `error` AND the conversation's runtime record
//   carries a network-class stop reason, and cleared by the next turn that settles `done`.
//   When the streak is RAISED and is still STRICTLY BELOW the session's ceiling
//   (`Session.networkResumeLimit`, default `DEFAULT_NETWORK_RESUME_LIMIT` = 10), the store
//   calls its OWN resume path (`resumeThread`, the same one `POST
//   .../threads/:threadId/resume` serves) for that conversation. At the ceiling it does
//   not resume: the thread rests with its recorded stop reason and only a host action
//   resumes it.
//
// HOW LONG ONE CONVERSATION'S NUMBER MAY LIVE (T-W14): the streak belongs to a conversation's
// life, so it ends with that life. The DELETION of a conversation clears its entry (the soft
// delete is a retirement), a REVIVAL of the same id (a submit on the retained row —
// `reactivateThreadRow`) starts the number again at 0, and a session RESET clears the map. A
// restore therefore drops every restored entry whose conversation the document no longer names
// or records as retired, which is what keeps the durable map bounded across a session's life.
// None of this moves the rule above: it decides how long a number is retained, never when it
// rises, what it unlocks, or where the ceiling sits.
//
// WHAT IS NETWORK-CLASS (Contract D, producer side in ../types + src/harness.ts):
//   - `'provider-network'` — a network/provider-transit failure. Always counts.
//   - `'retries-exhausted'` — a NON-network exhausted ladder. Never counts.
//   - `'api-error'` — a genuine non-network failure, so by itself it NEVER counts, EXCEPT
//     for the legacy acceptance below.
//   - Anything else (`timeout`? no — see the note) is not network-class.
//
// THE LEGACY ACCEPTANCE, and why it cannot re-trigger forever: records written BEFORE this
// build can only say `api-error` for a provider that dropped the connection, so a stale
// record must not strand the conversation the fix exists to heal. The store therefore
// accepts `api-error` as network-class ONLY when BOTH hold:
//   (a) the reason is on a conversation row that was RESTORED FROM DISK in this process
//       (`Session.legacyNetworkReasons`, seeded at restore from the rows the document
//       carried) — i.e. this build did not write that reason; AND
//   (b) the conversation's streak is still 0, so the stale row buys AT MOST ONE auto-resume
//       per conversation, ever per process.
// The moment a run in THIS build terminalizes the conversation, its record carries the new
// vocabulary and (a) is gone for good: from then on `api-error` means exactly what Contract
// D says it means and never resumes anything.
//
// WHY `timeout` IS NOT NETWORK-CLASS: the stop reason `timeout` is "the run outlived the
// wall-clock bound its HOST set for it" (../types `HarnessRunStopReason`), which is an
// operator policy being enforced, not a connection dying. A provider bound that is missed
// arrives as a provider failure class and reaches this rule as `provider-network`.
//
// WHY THE COUNTER LIVES IN THE SESSION RECORD: a provider that is down across a restart
// must not buy the conversation a fresh set of ten resumes just because the streak was in
// memory (./persistence.ts `HarnessSessionRecord.networkFailures`).
//
// The reason string itself is read through a widened type on purpose: `'provider-network'`
// is being ADDED to `HarnessRunStopReason` by a parallel task, and this file must compile
// against the name without owning the union.
const PROVIDER_NETWORK_STOP_REASON = 'provider-network';
// The two spellings the union already has that this rule must treat differently.
const API_ERROR_STOP_REASON = 'api-error';

// F1: the runaway guard. The durable streak is the governing bound (it rises on every failed
// attempt, auto-resumed or not), but a row can be re-run while the streak is being reset by
// a sibling success, so a turn also carries a live cap on how many auto-resumes the store
// will START for that one row. It equals the ceiling, so no turn can ever loop more than the
// operator's number, whatever else moves underneath it. In-memory by design: a restart is a
// fresh budget, and the durable streak still decides at the session layer.
//
// F4: how many journal `rollback` lines one session keeps (see `Session.journalRollbacks`).
// Bounded because the auto-recovery loop can abandon up to `ceiling` attempts per streak, and
// the evidence a compaction re-emits must not grow the log without limit; the OLDEST lines go
// first, since the most recent abandonment is the one an operator debugs.
const JOURNAL_ROLLBACK_LIMIT = 64;

// F4: how many abandoned-attempt records one turn keeps in the checkpoint copy
// (`Session.rollbacks`). Same reasoning, one level down: a turn's own history of failed
// attempts is bounded by the resume ceiling, and anything past that is older than the story.
const TURN_ROLLBACK_LIMIT = 10;

// F4: the reason recorded for an abandoned attempt when the caller has no failure text
// (a host-initiated resume of a stopped run, whose cause is the stop reason rather than an
// error message).
const ROLLBACK_REASON_RESUMED = 'The attempt was rolled back so this turn could be re-run in place.';

// F4: how long one abandoned-attempt reason may run in the CHECKPOINT copy. The journal line
// carries the reason in full; the shard is re-read on every restore, so it keeps the first
// sentence of the failure and nothing else.
const ROLLBACK_REASON_LIMIT = 240;

// An error with an HTTP status, so the request layer can stay a thin mapper.
//
// `code` is OPTIONAL and additive: the regenerate operation is a streaming route, so a
// refusal that happens AFTER the response has started cannot change the HTTP status. It
// carries the machine code the SSE frame reports instead (`transcript-conflict`,
// `thread-running`). Every existing two-argument construction keeps its exact shape.
export class SessionError extends Error {
    constructor(
        readonly status: number,
        message: string,
        readonly code?: string
    ) {
        super(message);
        this.name = 'SessionError';
    }
}

// ---------------------------------------------------------------------------
// B3 R14/R15 — THE ONE RANK VALIDATOR FOR A BINDING.
//
// WHY IT IS MODULE-LEVEL AND EXPORTED: two callers need the SAME verdict with the SAME wording.
// The HTTP edge (./api.ts POST /sessions/:id/agents) runs it BEFORE its durability and idle gates
// so an invalid body answers 400 on any session rather than 409 about a busy one; the store runs it
// again because a binding is also reachable without HTTP. One rule, one message, two call sites.
//
// THE CLEAN BREAK: the accepted values are the letters of the authority scale, read from
// `AGENT_RANKS` (../types/index.ts:1816) so this text can never drift from the scale. An old client
// sending the retired two-value axis lands in the unknown-field refusal at the edge, and an old
// value that does reach here is refused out loud — the validator NEVER reinterprets it as a rank,
// which is the whole point of not keeping a compat shim.
//
// ABSENT IS NOT AN ERROR: `undefined`/`null` means "no authority requested" and returns
// `undefined`, leaving the caller to resolve it. The store does NOT invent a value here — it hands
// the absence to the runtime (`../types` `Harness.addAgent` documents the rank-less default) and
// records whatever the handle resolves, so the durable roster can never disagree with what the run
// enforces. Only a PRESENT value can be wrong.
// ---------------------------------------------------------------------------
export const validateBindingRank = (value: unknown): AgentRank | undefined => {
    if (value === undefined || value === null) {
        return undefined;
    }

    // `isAgentRank` (../types/index.ts:1547) is B1's untrusted-input guard for a rank — the one
    // place the scale is enumerated for a `unknown` value. Using it here means the API, the config
    // resolver and a binding can never disagree about what a rank letter is.
    if (isAgentRank(value)) {
        return value;
    }

    throw new SessionError(
        400,
        `An agent binding takes a "rank": one letter of the authority scale, ${AGENT_RANKS.join(', ')}. The rank is what decides what the agent may reach; the roster alone does not.`
    );
};

// What enqueue() hands its caller. `session`/`turn` are copies (the 202 body);
// `settled` resolves when THIS turn is terminal (or dropped by a cancel-all), so
// tests and tools can await the server's work without polling. The HTTP layer
// ignores it: a submit must never wait for execution.
/**
 * T16: one live change the store announces to the realtime hub (see `SessionStore.setStreamObserver`).
 *
 * Identity only, plus the display ops the recorder already produced. A signal never carries a
 * turn record, a session snapshot, or a view document: the observer rebuilds the one small wire
 * body (a `TurnSummary` row, a `SessionStatePatch`, a `UsagePatch`, a roster row, a transcript
 * signal) from the live record, which keeps a live update's cost proportional to what changed.
 */
export type StoreStreamSignal =
    | { kind: 'turn.upsert'; sessionId: string; turnId: string; at: number }
    | { kind: 'turn.removed'; sessionId: string; turnId: string; at: number }
    | { kind: 'session.state'; sessionId: string; at: number }
    | { kind: 'display.ops'; sessionId: string; turnId: string; ops: TurnDisplayOp[]; at: number }
    | { kind: 'usage.updated'; sessionId: string; turnId: string; at: number }
    | { kind: 'action.opened'; sessionId: string; requestId: string; at: number }
    | {
          kind: 'action.closed';
          sessionId: string;
          requestId: string;
          // Why the question stopped waiting, in the contract's closed vocabulary: answered by an
          // owner, expired with its run, cancelled, or ended when the run finished without one.
          reason: 'answered' | 'expired' | 'cancelled' | 'ended';
          at: number;
      }
    | { kind: 'thread.upsert'; sessionId: string; threadId: string; at: number }
    | { kind: 'thread.removed'; sessionId: string; threadId: string; at: number }
    | { kind: 'transcript.updated'; sessionId: string; threadId: string; at: number }
    // R2a: the session's RECORD STORE moved. Like every other signal here it carries identity
    // plus the store's own watermarks and NO record payload: a committed record mutation is one
    // tool call, whatever it touched, and the client pages `GET .../records?since=<storeRev>` for
    // the entries — which is the receipt philosophy the REST surface already follows, and the
    // reason a 200-record chapter edit cannot cost 200 frames.
    //
    // Emitted SYNCHRONOUSLY inside the mutating call, by the harness subscription installed in
    // `buildHarness`: the engine notifies its owner, and this store turns that into a signal. One
    // notification per call (a batch is one frame), none for a rejected call, and one per
    // `reset()`/`restore()`/`define`/`drop`, where `storeRev` may legitimately go DOWN (a reset
    // rewinds the store) — a client that sees its own watermark above `storeRev`, or
    // `collectionsRev` move, re-bootstraps from the snapshot read instead of replaying.
    | {
          kind: 'records.updated';
          sessionId: string;
          // The store-wide feed watermark after this mutation.
          storeRev: number;
          // The registered-collection-set watermark (define/drop/reset/restore move it).
          collectionsRev: number;
          at: number;
      };

/** The live-change observer shape installed by the REST owner (./api.ts owns the hub). */
export type StoreStreamObserver = (signal: StoreStreamSignal) => void;

/** The resource-existence question the stream broker asks before it accepts a subscription. */
export type StreamScopeIdView = { session_id?: string; thread_id?: string; turn_id?: string };

export type EnqueuedTask = {
    session: SessionSnapshot;
    turn: SessionTurn;
    settled: Promise<void>;
    // R1-R6: present only when the submit was folded into a RUNNING thread. `turn`
    // is then the turn that owns that run, not a newly queued record.
    steered?: true;
    // The conversation the guidance was delivered to (F3). Disambiguates `turn`
    // when the owning turn belongs to a parent conversation.
    steeredThreadId?: string;
};

// What watch() hands the /events route: the snapshot captured atomically with
// registration, plus the detach function.
export type SessionWatch = {
    snapshot: SessionSnapshot;
    unsubscribe: () => void;
};

// What watchView() hands GET /views/:id/events: the compiled view captured
// atomically with registration, plus the detach function. Same contract as
// `SessionWatch`, compact instead of raw.
export type SessionViewWatch = {
    view: SessionView;
    unsubscribe: () => void;
};

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

// Copy a transcript for JSON serialization. `HarnessMessage` is plain data, and a
// snapshot must not expose the live arrays the harness keeps mutating.
const copyMessages = (messages: readonly HarnessMessage[]): HarnessMessage[] =>
    messages.map((message) => JSON.parse(JSON.stringify(message)) as HarnessMessage);

// ---------------------------------------------------------------------------
// C4: tolerant transcripts (one unreadable thread must not cost the session)
// ---------------------------------------------------------------------------
//
// A transcript is fully user-editable JSON, so a hand edit CAN break it. The whole
// session is still worth loading, so a thread whose stored `messages` value fails
// `readHarnessMessages` keeps its identity and gets this VALID placeholder in the
// live transcript, while the raw broken value is retained beside it
// (`Session.invalidThreads`, persisted as `HarnessSessionRecord.invalidThreads`).
//
// Why a `system` entry: it is the only role with no structural partners to satisfy
// (no toolCallId pairing, no attachment validation), so the placeholder can never
// itself become the invalid-transcript problem, and a run of the thread still gets
// a readable explanation in the model's context.
const TRANSCRIPT_UNREADABLE_PREFIX = '[transcript unreadable: ';

const unreadableTranscript = (error: string): HarnessMessage[] => [
    { role: 'system', content: `${TRANSCRIPT_UNREADABLE_PREFIX}${error}]` }
];

// True when `messages` IS one of the placeholders above (and therefore still
// unreadable). Tolerant restore uses this to tell "the operator repaired the
// transcript by hand" (the persisted raw entry is now stale) from "this thread is
// still broken" (the raw entry is the ONLY copy of what the user wrote).
//
// Exact-shape on purpose: `[transcript unreadable: …]` is text this package mints
// and nothing else writes, so matching the prefix + single-entry system shape is a
// reliable signal rather than a heuristic over arbitrary user content.
const isUnreadablePlaceholder = (messages: unknown): boolean => {
    if (!Array.isArray(messages) || messages.length !== 1) return false;

    const entry = messages[0] as { role?: unknown; content?: unknown } | null;
    if (entry === null || typeof entry !== 'object') return false;

    return (
        entry.role === 'system' &&
        typeof entry.content === 'string' &&
        entry.content.startsWith(TRANSCRIPT_UNREADABLE_PREFIX) &&
        entry.content.endsWith(']')
    );
};

// C8-m3: the same "still unreadable?" question for a DEFAULT conversation
// (`agent:<name>`). Those ids never appear in `core.threads` — the persisted thread
// list is host-thread ids only (src/core/snapshot.ts readThreads refuses an
// `agent:` id), and the default transcript lives on the AGENT entry
// (`core.agents[name].messages`, see src/harness.ts `setThreadMessages`, which writes
// through to `target.agent.messages`).
//
// Why the store must ask it at all: `updateThreadTranscript` DOES accept a default
// conversation, so a live PUT of an invalid value records the raw text under
// `agent:<name>` and installs the placeholder on the agent. Tolerant restore then
// has no `core.threads` entry to revalidate, and without this branch the persisted
// raw value is dropped on restart while the placeholder is still what the model is
// sent — the conversation silently reads as healthy and the operator's text is gone.
//
// Strictness is unchanged: this only keeps a raw value while the agent transcript IS
// a placeholder this package minted. A hand-edited `core.agents[name].messages` that
// is invalid is refused by `readHarnessSnapshot` during restore (the session is
// dropped) and never reaches this comparison.
const defaultTranscriptStillUnreadable = (
    threadId: string,
    agents: Record<string, { messages?: unknown }> | undefined
): boolean => {
    if (!threadId.startsWith(THREAD_AGENT_PREFIX)) return false;

    const name = threadId.slice(THREAD_AGENT_PREFIX.length);
    if (name.length === 0 || agents === null || typeof agents !== 'object') return false;

    // Own-key: `agent:` + `constructor` must not resolve to the prototype chain.
    if (!Object.prototype.hasOwnProperty.call(agents, name)) return false;

    const entry = agents[name];

    return entry !== null && typeof entry === 'object' && isUnreadablePlaceholder(entry.messages);
};

// Pretty JSON for the editor. `raw` is what the user reads and edits, so a value
// that cannot be stringified (a circular JS object handed to the store directly,
// never over HTTP) must degrade to readable text instead of failing the request,
// and `undefined` degrades to `null` because JSON has no undefined value.
const transcriptRawJson = (value: unknown): string => {
    try {
        return JSON.stringify(value, null, 2) ?? 'null';
    } catch {
        return String(value);
    }
};

// C8-m7: the raw unreadable value must never be SHARED with a caller. It is
// arbitrary user JSON (an object or array is the common case), so storing/returning
// it by reference lets an in-process host — the API layer, a tool, a test — mutate
// server state through the value it was handed, rewriting the operator's broken text
// without a single write going through `updateThreadTranscript`.
//
// A JSON round trip is the same total deep copy `copyEvent`/`copyTurn` use, and the
// value is only ever read back as JSON (`transcriptRawJson`, the persisted document,
// the snapshot projection), so a round trip loses nothing that matters.
//
// Edge case: a value JSON cannot carry (a circular object built in-process, a bare
// `undefined`, a function). Those keep their original reference — they cannot be
// copied, and the readers above already degrade them to readable text instead of
// refusing the request.
const copyInvalidMessages = (value: unknown): unknown => {
    try {
        return JSON.parse(JSON.stringify(value));
    } catch {
        return value;
    }
};

// One progress event is plain JSON data (message bodies, tool calls, error info),
// so a round trip is a safe deep copy. Events are copied twice on purpose:
// `turn.events` must not alias the object the harness keeps (or a listener
// mutates), and the emitted frame is a third object so a caller cannot mutate the
// stored record through the stream item either.
const copyEvent = (event: HarnessEvent): HarnessEvent => JSON.parse(JSON.stringify(event)) as HarnessEvent;

// Collect the request ids of every actionRequest recorded in a restored turn
// list, oldest first, keeping only the most recent MAX_COMPLETED_ACTIONS. After a
// restart no runtime is awaiting any of them, so every id is EXPIRED: the answer
// route must answer 409 (the question card is stale), never 404 (unknown) and
// never start a new run. Action answers present in the record do not need special
// handling: the request id is no longer answerable either way.
const expiredActionIds = (turns: readonly SessionTurn[]): string[] => {
    const ids: string[] = [];

    for (const turn of turns) {
        for (const event of turn.events) {
            if (event.type !== 'action_request') continue;

            // Persistence keeps events opaque, so a hand-edited/older record can
            // carry a malformed request. Skip it rather than fail the whole restore:
            // an id we cannot read is simply not answerable.
            const requestId = event.request?.requestId;
            if (typeof requestId !== 'string' || requestId.length === 0) continue;
            if (!ids.includes(requestId)) ids.push(requestId);
        }
    }

    return ids.slice(Math.max(0, ids.length - MAX_COMPLETED_ACTIONS));
};

// Collect the request ids of every actionRequest that REACHED AN ANSWER, oldest
// first, with the same bound as `expiredActionIds` (C2/R5).
//
// `completedActions` means "no longer answerable"; an answer and an expiry both land
// there, so on its own it cannot tell the fold which questions expired. After a
// restart the recorded `action_answer` events are the only witness that a human (or a
// fork) answered, and those ids must be EXCLUDED from `expiredRequestIds` — otherwise
// a settled turn re-folds with its answered question marked expired, which is the
// mislabel the question card showed. Ids are opaque, so nothing here depends on the
// `request-N` spelling the runtime mints.
const answeredActionIds = (turns: readonly SessionTurn[]): string[] => {
    const ids: string[] = [];

    for (const turn of turns) {
        for (const event of turn.events) {
            if (event.type !== 'action_answer') continue;

            // Same tolerance as `expiredActionIds`: a malformed record contributes
            // nothing rather than failing the restore.
            const requestId = event.answer?.requestId;
            if (typeof requestId !== 'string' || requestId.length === 0) continue;
            if (!ids.includes(requestId)) ids.push(requestId);
        }
    }

    return ids.slice(Math.max(0, ids.length - MAX_COMPLETED_ACTIONS));
};

// THE expiry set a fold reads (C2/R5): settled ids that never reached an answer.
// `displayContext` feeds this to `DisplayProjectContext.expiredRequestIds`, and
// `expiredRequestIds()` exposes the same derivation for tests and diagnostics. Id
// format is irrelevant — both inputs are opaque recorded strings.
export const expiredActionRequestIds = (
    completed: readonly string[],
    answered: readonly string[]
): Set<string> => new Set(completed.filter((requestId) => !answered.includes(requestId)));

// A turn copy is the only shape a client ever receives. The live SessionTurn stays
// private to the store; list()/get()/terminal frames all go through here.
// `eventTimes` is copied when present, preserving the parallel array contract, and
// `usage` is copied so a client cannot mutate the running tally it was handed.
// `startedAt` is OMITTED while the turn is queued (the server has not started it),
// so a client sees "not started" instead of a fabricated timestamp; the key order
// for a started turn is unchanged from the pre-queue contract.
//
// `shareEvents` (T22 F3) is the DOCUMENT-BUILD mode, and it is the only caller that is
// allowed to use it. The event objects stored in `turn.events` are ALREADY detached
// copies: every recorder pushes `copyEvent(event)` (sessions.ts:8071, :9046) and never
// mutates a stored event afterwards, so the array's elements are append-only,
// store-owned JSON values. A response must still get its own deep copy (a browser
// client may write through what it was handed), but a document that goes straight into
// `JSON.stringify` does not: re-deep-copying 354,613 events per write measured 279 ms
// of a synchronous 816 ms persist. In that mode the array is fresh (`slice()`, so a
// later `turn.events.push` cannot leak into a document that is still being staged) and
// its elements are shared by REFERENCE.
//
// Why the bytes are unchanged (the property the probe hashes, not a hope):
//   - `copyEvent` is `JSON.parse(JSON.stringify(e))`, and JSON round-trips are
//     idempotent and order-preserving — re-serializing a round-tripped value emits the
//     same characters in the same key order as serializing the original, so the
//     document is byte-identical (modulo the F2 whitespace change, which is separate);
//   - the only two lifetimes that see the record are `persistence.save()` (build and
//     stringify in the same synchronous call) and the IO worker's coalesced slot, whose
//     `postMessage` clone runs on a microtask while the stored events are immutable —
//     no mutation window, and no consumer that could write through into the live store.
const copyTurn = (turn: SessionTurn, shareEvents = false): SessionTurn => ({
    id: turn.id,
    index: turn.index,
    prompt: turn.prompt,
    // R1-R6: the owning persistent thread, when the turn has one. Absent for a
    // legacy `/messages` turn, preserving that record's exact shape.
    ...(turn.threadId === undefined ? {} : { threadId: turn.threadId }),
    // R8: the conversation's display name travels WITH the turn, so a client can
    // label the root block even for a default conversation the roster omits.
    ...(turn.threadLabel === undefined ? {} : { threadLabel: turn.threadLabel }),
    // DISPLAY LANE (C1): the lane this turn started on, copied like every other field so
    // a response cannot rewrite the stored record. Copied ONLY when it is non-zero —
    // absence already means lane 0 — which is what keeps a pre-lane (and never-compacted)
    // record's key set byte-identical. Internal metadata: the canonical row/resource
    // projections never read it (./api-reads.ts), so no wire key is added by this.
    ...(turn.lane === undefined || turn.lane === 0 ? {} : { lane: turn.lane }),
    // Attachments are copied too (T3): the validated record is plain data and a
    // client/snapshot consumer must never be able to mutate the stored bytes. The
    // key stays absent for a text-only turn, preserving every old shape.
    ...(turn.attachments === undefined
        ? {}
        : { attachments: turn.attachments.map((attachment) => ({ ...attachment })) }),
    // Result references (R2) are copied for the same reason: a snapshot consumer
    // must not be able to retarget a stored reference through the response it was
    // handed. Absent when the turn references nothing (exact legacy shape).
    ...(turn.references === undefined || turn.references.length === 0
        ? {}
        : { references: turn.references.map((reference) => ({ ...reference })) }),
    // Gap (c): the labels a deletion took away are copied like every other field — a
    // snapshot consumer must not be able to rewrite the record through the response it
    // was handed, and the durable write projects this same copy. Absent otherwise.
    ...(turn.strippedReferences === undefined || turn.strippedReferences.length === 0
        ? {}
        : { strippedReferences: [...turn.strippedReferences] }),
    status: turn.status,
    ...(turn.startedAt === undefined ? {} : { startedAt: turn.startedAt }),
    updatedAt: turn.updatedAt,
    // T22 F3: fresh array, shared elements in document mode (see `shareEvents` above);
    // a deep copy of every event for a client-facing frame or snapshot.
    events: shareEvents ? turn.events.slice() : turn.events.map(copyEvent),
    ...(turn.eventTimes === undefined ? {} : { eventTimes: [...turn.eventTimes] }),
    ...(turn.usage === undefined ? {} : { usage: { ...turn.usage } }),
    // Steered guidance audit (R5). Detached copies for the same reason as the rest:
    // a client must not be able to rewrite the stored record through a response.
    ...(turn.steers === undefined
        ? {}
        : {
              steers: turn.steers.map((steer) => ({
                  // T13 identity, copied like every other field: a response must not be
                  // able to hand back a steer whose segment key differs from the stored
                  // record's, and the fold keys its context segment from it.
                  ...(steer.id === undefined ? {} : { id: steer.id }),
                  at: steer.at,
                  prompt: steer.prompt,
                  ...(steer.threadId === undefined ? {} : { threadId: steer.threadId }),
                  ...(steer.references === undefined
                      ? {}
                      : { references: steer.references.map((reference) => ({ ...reference })) })
              }))
          }),
    // T14: the steer text archive rides with the turn record, because that is what makes a
    // displayed context-bar segment resolvable after the 64-entry audit ring has moved past
    // it — and what makes it disappear correctly when the turn itself is deleted or reset.
    // IT19 R2 note: a CONVERSATION delete no longer removes the turn it owns (the row is marked
    // and retained), so the archive survives that path too — only a turn-level removal, a reset,
    // or the session going away drops it. Detached like every other field: a response may not
    // rewrite the stored text.
    ...(turn.steerTexts === undefined
        ? {}
        : {
              steerTexts: turn.steerTexts.map((entry) => ({
                  id: entry.id,
                  at: entry.at,
                  prompt: entry.prompt,
                  ...(entry.threadId === undefined ? {} : { threadId: entry.threadId })
              }))
          })
});

// Fold one request's usage into a turn's running tally.
//
// The SERVER owns this sum (not the browser) so that a reload, a poll, a second
// client and the live stream all show the same figure: a client only ever prints
// what it was handed (SessionTurn.usage / the stream frame's `usage`). Input token
// accounting is cumulative by nature — request n+1 re-sends the whole transcript,
// so its `input` already contains everything earlier requests sent, and adding the
// requests up is what makes `A+B` then `A+B+C` read as the run's spend.
//
// `cached` follows the reported-vs-absent rule of HarnessUsage: a request that
// reports no cache figure contributes nothing and must not turn the whole tally
// into "(0)". Once ANY request in the turn reports one, the tally carries a sum.
const addUsage = (prior: HarnessUsage | undefined, next: HarnessUsage): HarnessUsage => {
    const cachedReported = prior?.cached !== undefined || next.cached !== undefined;

    return {
        input: (prior?.input ?? 0) + next.input,
        output: (prior?.output ?? 0) + next.output,
        total: (prior?.total ?? 0) + next.total,
        ...(cachedReported ? { cached: (prior?.cached ?? 0) + (next.cached ?? 0) } : {})
    };
};

// A descriptor is plain JSON, so a round trip is a safe deep copy. The session
// keeps the original; every snapshot hands out its own copy so a client cannot
// mutate the frozen definition through a response.
const copyDescriptor = (descriptor: HarnessDescriptor): HarnessDescriptor =>
    JSON.parse(JSON.stringify(descriptor)) as HarnessDescriptor;

// A descriptor for the COMPACT surface (T10, R3): the same object minus
// `agentInstructions`, which is per-agent system-prompt TEXT
// (./protocol.ts `HarnessDescriptor.agentInstructions`). Forwarding it in every view
// frame would put the whole system prompt of every member on the default wire — the
// exact payload class R1/R3 removes, and the reason a `/views` client reads instruction
// content from ONE lazy block instead (`TurnBlockDetail.entries` of a `system`
// segment). U6 adds the SAME reasoning for `agentPrefixes`: a preset-history band is a
// LIST OF PROMPT-LENGTH STRINGS, so a definition that seeds three turns per member would
// multiply the payload the rule exists to avoid. Members, promotion order, models and the
// rest are untouched, so every existing read of this field keeps working. The RAW surface
// (`SessionSnapshot`) still reports the descriptor VERBATIM — only the display surface
// trims it.
const viewDescriptorOf = (descriptor: HarnessDescriptor): HarnessDescriptor => {
    const copy = copyDescriptor(descriptor);

    delete copy.agentInstructions;
    // U6: same trim, same reason, and the dedicated read (`GET …/agents/{id}/prefix`) is the
    // lazy surface a client uses instead.
    delete copy.agentPrefixes;

    return copy;
};

// `shareEvents` is handed straight to `copyTurn`; pass `true` ONLY from a code path
// whose result goes to the writer (`sessionRecord`), never to a client-facing read.
const copyTurns = (turns: readonly SessionTurn[], shareEvents = false): SessionTurn[] =>
    turns.map((turn) => copyTurn(turn, shareEvents));

// F4: the journal's event lines, rebuilt from the store's LIVE rows — every turn of every
// conversation, in ledger order, one record per event at its position index.
//
// WHY THE LIVE ROWS ARE THE SOURCE (and why that is safe, not lucky). The recorder writes
// `turn.events` / `turn.eventTimes` BEFORE it appends the journal line, and a journal append is
// best-effort (a full disk leaves the file behind, never the record). So the live rows are always
// a SUPERSET of what the file can hold: rewriting the file from them can drop a step the disk
// refused, and can never drop a step the store has committed. `eventTimes` is the timestamp of
// record, because a rewrite must not restamp history as "now"; a row without one falls back to
// its `updatedAt`, which is what the previous writer used too.
const journalEventRecordsOf = (session: Session): JournalEventRecord[] => {
    const records: JournalEventRecord[] = [];

    for (const turn of session.turns) {
        for (let index = 0; index < turn.events.length; index += 1) {
            records.push({
                type: 'event',
                v: 1,
                turnId: turn.id,
                index,
                at: turn.eventTimes?.[index] ?? turn.updatedAt,
                event: turn.events[index]
            });
        }
    }

    return records;
};

// A timestamp is usable only when it is a real epoch-ms number. 0 is the projector's
// documented "no timestamp" sentinel (../server/turn-projector.ts
// DISPLAY_NO_TIMESTAMP), and a record without `eventTimes` must never paint a
// duration — the same honesty rule the projector states for a stored replay (./turn-projector.ts:897).
const finiteAt = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0;

// Terminal turn statuses (./protocol.ts SessionTurnStatus). Kept local so the store,
// the frame mirror and the projector agree on one definition.
const isTerminalTurnStatus = (status: SessionTurn['status']): boolean =>
    status === 'done' || status === 'error' || status === 'cancelled';

// The agent a turn's ROOT run executes as: the owner of the host thread it was
// submitted to, else the harness entry agent (a legacy `/messages` turn and the
// default lane both run the entry agent). Threads never change owner
// (../types/index.ts `HarnessThreadRecord.agent`), so the answer is stable for the
// whole life of the turn — which is what makes it safe to freeze the entry agent's
// instruction source at the turn-start boundary.
const runAgentOf = (session: Session, turn: SessionTurn): string => {
    if (turn.threadId === undefined) return session.definition.entry;

    return session.harness.threads().find((thread) => thread.id === turn.threadId)?.agent ?? session.definition.entry;
};

// An index the record can actually address. A segment keeps the event range it was
// folded from, and a range is only usable while the turn still holds those events —
// outside it the payload field stays ABSENT rather than guessing at content.
const recordedEventAt = (turn: SessionTurn, index: number | undefined): HarnessEvent | undefined => {
    if (index === undefined || !Number.isInteger(index) || index < 0 || index >= turn.events.length) return undefined;

    return turn.events[index];
};

// The concatenated `delta` bytes of the recorded events in [from..to] of one kind —
// exactly how a streamed answer or think window was built, so the lazy detail returns
// the same text the projector counted (and never a preview).
//
// EXPORTED for R7 (T4b): the display route stamps the thinking axis onto every `reasoning`
// segment of a turn's bar (./api.ts `contextSegmentIncludedOf`), and it can only resolve the
// entry that streamed a window through the SAME bytes the block detail answers with. Two
// derivations of "this segment's recorded thinking" would let the bar and the dialog name
// different entries for one segment; this one function is what keeps them on one entry.
export const recordedStreamText = (
    turn: SessionTurn,
    type: 'text' | 'reasoning',
    from: number | undefined,
    to: number | undefined
): string | undefined => {
    if (from === undefined || to === undefined) return undefined;
    if (recordedEventAt(turn, from) === undefined || recordedEventAt(turn, to) === undefined) return undefined;

    let text = '';
    let matched = false;

    for (let index = from; index <= to; index += 1) {
        const event = turn.events[index];

        if (event.type !== type || typeof event.delta !== 'string') continue;
        text += event.delta;
        matched = true;
    }

    return matched ? text : undefined;
};

// The EXACT recorded payload of one context segment (../shared/turn-display.ts
// `TurnBlockDetail`). Sourced ONLY from the durable turn record and the recorded
// instruction sources: the events in the segment's own range, the turn's prompt, the
// steer it was minted from. A field is absent when the record holds no such bytes
// (a call with no recorded result), never synthesized.
const blockPayloadOf = (
    turn: SessionTurn,
    agent: string,
    block: ContextBlock,
    sources: readonly TurnInstructionSource[] | undefined
): Pick<TurnBlockDetail, 'text' | 'args' | 'result' | 'entries'> => {
    const payload: Pick<TurnBlockDetail, 'text' | 'args' | 'result' | 'entries'> = {};

    if (block.kind === 'user') {
        if (block.name === 'prompt') {
            if (typeof turn.prompt === 'string') payload.text = turn.prompt;

            return payload;
        }

        // Match the segment's OWN key: an idented submit keys off its durable id
        // (`i${id}`, T13), a submit with no id off its derived `(at, length)` pair, numbered
        // apart from any earlier submit that derives the same pair (./turn-projector.ts
        // `steerBlockKeysOf`). The fold mints from the SAME function, so a clicked segment
        // always resolves to the submit it was drawn from.
        //
        // T14: resolved over the MERGED submit list (archive first, then any ring entry the
        // archive does not name), exactly like `syncSteerBlocks` mints. Searching the
        // 64-entry audit ring alone is what made a 65th steer strand an older segment: the
        // bar kept drawing it while this lookup had no bytes to return.
        const steers = steerSubmitList(
            turn as { steers?: SessionTurn['steers']; steerTexts?: SessionTurn['steerTexts'] }
        );
        const keys = steerBlockKeysOf(steers as { id?: string; at?: number; prompt: string }[]);
        let matched = -1;

        for (let position = 0; position < keys.length; position += 1) {
            const steer = steers[position];

            if (steer === null || typeof steer !== 'object' || typeof steer.prompt !== 'string') continue;
            if (!block.id.endsWith(`-user-${keys[position]}`)) continue;

            matched = position;
            break;
        }

        // LEGACY RECORDS ONLY. A submit that carries an id has a unique key, so a miss above
        // is a real miss and stays an honest absence. Only an id-less ring — where trimming
        // an older colliding submit renumbered the survivors — may fall back to the key
        // WITHOUT its occurrence suffix, and even then it answers with the first submit that
        // still carries that base key.
        const legacyOnly = steers.every((steer) => typeof steer?.id !== 'string' || steer.id.trim().length === 0);

        if (matched === -1 && legacyOnly) {
            const suffix = block.id.slice(block.id.lastIndexOf('-user-') + '-user-'.length);
            const base = suffix.replace(/-\d+$/, '');

            for (let position = 0; position < steers.length; position += 1) {
                const steer = steers[position];

                if (steer === null || typeof steer !== 'object' || typeof steer.prompt !== 'string') continue;
                if (steerBlockKeyOf(steer) !== base) continue;

                matched = position;
                break;
            }
        }

        if (matched !== -1) payload.text = (steers[matched] as { prompt: string }).prompt;

        return payload;
    }

    if (block.kind === 'system') {
        const source = (sources ?? []).find((entry) => entry.agent === agent);

        if (source !== undefined) payload.entries = source.instructions.map((entry) => entry);

        return payload;
    }

    if (block.kind === 'reasoning') {
        const text = recordedStreamText(turn, 'reasoning', block.eventFrom, block.eventTo);

        if (text !== undefined) payload.text = text;

        return payload;
    }

    if (block.kind === 'assistant') {
        const text = recordedStreamText(turn, 'text', block.eventFrom, block.eventTo);

        if (text !== undefined) {
            payload.text = text;

            return payload;
        }

        // The `done` fallback segment (no streamed deltas): its bytes live on the
        // recorded response message, and only there.
        const opening = recordedEventAt(turn, block.eventFrom);

        if (opening?.type === 'done' && typeof opening.message?.content === 'string')
            payload.text = opening.message.content;

        return payload;
    }

    // `tool`: the recorded arguments string and the recorded result text, from the two
    // events the segment names. A call that never settled has NO result bytes, and a
    // result-only segment has no call — both report exactly what exists.
    const opening = recordedEventAt(turn, block.eventFrom);
    const closing = recordedEventAt(turn, block.eventTo);

    if (opening?.type === 'tool_call' && typeof opening.call?.arguments === 'string')
        payload.args = opening.call.arguments;

    const resultEvent =
        opening?.type === 'tool_result' ? opening : closing?.type === 'tool_result' ? closing : undefined;

    if (resultEvent !== undefined && typeof resultEvent.content === 'string') payload.result = resultEvent.content;

    return payload;
};

// Roster WITHOUT the transcript. `SessionThread.messages` is the committed harness
// transcript — every assistant text and every tool result verbatim (a tool result is
// capped only at 64 KiB, ../core/result-budget.ts:42) — so shipping it in every view
// frame is precisely the payload class R1 removes. Identity plus a bounded preview is
// what a strip, a badge and a focus resolution need; the transcript itself is one
// lazy route away (GET /views/:id/threads/:threadId/transcript), which is exactly the
// moment the UI has opened a transcript surface.
const threadViewsOf = (threads: readonly SessionThread[]): SessionThreadView[] =>
    threads.map((thread): SessionThreadView => {
        const last = thread.messages[thread.messages.length - 1];
        const raw = (last as { content?: unknown } | undefined)?.content;

        return {
            id: thread.id,
            agent: thread.agent,
            origin: thread.origin,
            status: thread.status,
            // R3/R4: WHY the last run stopped early travels with the row, on the compact
            // surface too — a strip that paints a halted conversation has to be able to say
            // whether the host halted it or an interruption did (../types
            // `HarnessThreadRecord.stopReason`, whose absence means "concluded or never ran").
            ...(thread.stopReason === undefined ? {} : { stopReason: thread.stopReason }),
            sequence: thread.sequence,
            ...(thread.ownerThreadId === undefined ? {} : { ownerThreadId: thread.ownerThreadId }),
            ...(thread.label === undefined ? {} : { label: thread.label }),
            // F1: the streak rides through from the roster row (`threadRoster`) rather than being
            // re-read here — one allocation per roster, so the snapshot and the compiled view state
            // the SAME number for a conversation. 0 is already absent upstream, and re-stating the
            // "empty means healthy" rule here is what keeps a future caller from painting `0/10`.
            ...(thread.networkFailures === undefined || thread.networkFailures === 0
                ? {}
                : { networkFailures: thread.networkFailures }),
            ...(thread.invocationId === undefined ? {} : { invocationId: thread.invocationId }),
            // W22 (2026-11-17): the conversation's RUN token rides through from the roster row exactly like
            // `invocationId` does, because the compact surface is the roster the browser renders — the
            // transcript join (`../frontend/ui/thread-transcript.ts`) resolves a contested invocation id from
            // whichever plane a document carries, so a field the raw roster publishes and the compact one
            // strips would make the answer depend on which read the client happened to make. `threadRoster`
            // already applied the pairing rule (the key exists only beside an `invocationId`), so re-stating
            // it here is a guard, not a second decision, and a row with no epoch stays byte-identical.
            ...(thread.invocationId === undefined || thread.epoch === undefined || thread.epoch.length === 0
                ? {}
                : { epoch: thread.epoch }),
            ...(thread.originTurnId === undefined ? {} : { originTurnId: thread.originTurnId }),
            ...(thread.originInvocationId === undefined ? {} : { originInvocationId: thread.originInvocationId }),
            ...(thread.invocationIds === undefined ? {} : { invocationIds: [...thread.invocationIds] }),
            ...(thread.references === undefined || thread.references.length === 0
                ? {}
                : { references: thread.references.map((reference) => ({ ...reference })) }),
            ...(thread.connectedThreadIds === undefined || thread.connectedThreadIds.length === 0
                ? {}
                : { connectedThreadIds: [...thread.connectedThreadIds] }),
            messageCount: thread.messages.length,
            ...(typeof raw === 'string' && raw.length > 0
                ? { preview: raw.length > 240 ? `${raw.slice(0, 239).trimEnd()}\u2026` : raw }
                : {}),
            hasTranscript: thread.messages.length > 0
        };
    });

// The F6 guard's normalizer, used by `SessionStore.coresAgreeIgnoringMarker`: a detached copy
// of `core` whose thread rows are keyed by id, and whose soft-delete marker (`inactive`,
// `inactiveAt`) is stripped from the rows `doomed` names. Keying by id makes the compare
// order-insensitive, which the guard needs because a mark is not a reordering of core state.
const normalizeCoreForCompare = (core: HarnessSnapshot, doomed: ReadonlySet<string>): HarnessSnapshot => {
    const copy = JSON.parse(JSON.stringify(core)) as HarnessSnapshot;

    if (copy.threads === undefined) return copy;

    for (const thread of copy.threads) {
        if (!doomed.has(thread.id)) continue;

        delete thread.inactive;
        delete thread.inactiveAt;
    }

    copy.threads = [...copy.threads].sort((left, right) => left.id.localeCompare(right.id));

    return copy;
};

// Trim + bound a task input. Shared by the legacy run() and the queue enqueue()
// so the two submit surfaces cannot disagree about what a valid task is. Throws
// BEFORE any mutation, which is what makes a rejected submit safe to retry.
//
// An empty/whitespace prompt is allowed ONLY when the turn carries attachments
// (T3): an image dropped without text is a real task. The 200k text cap is
// unchanged for either shape.
const validateInput = (rawInput: string, attachmentCount: number): string => {
    const input = rawInput.trim();

    if (input.length === 0 && attachmentCount === 0) {
        throw new SessionError(400, 'A task cannot be empty.');
    }

    if (input.length > MAX_INPUT_LENGTH) {
        throw new SessionError(413, `A task cannot exceed ${MAX_INPUT_LENGTH} characters.`);
    }

    return input;
};

// ---------------------------------------------------------------------------
// SERVER-SIDE SLASH COMMANDS (dispatch / executeCommandTurn)
// ---------------------------------------------------------------------------

// The synthesized `tool_call`/`tool_result` name for one command turn. "command" is
// not a registered TOOL: it is the transcript's label for "the server ran a slash
// line". A real tool would have to be declared to the model to take this name, and
// a command never reaches the model, so the two cannot collide.
const COMMAND_TOOL_NAME = 'command';

// Rejections for the two submit payloads a command line cannot express. Commands
// take ONE contract (a slash line) and silently dropping a clipped image or a
// referenced result block would answer "it worked" while losing user work.
const COMMAND_ATTACHMENT_MESSAGE = 'A slash command cannot carry attachments.';
const COMMAND_REFERENCE_MESSAGE = 'A slash command cannot carry result references.';

// "How many submitted entries are present", for the command rejections and for the
// shared empty-prompt rule. Deliberately total over unvalidated JSON: `undefined`
// and `null` are absent, an array answers its length, and ANY other value the
// dispatcher could not have produced (a bare object, a string) counts as one, so a
// malformed payload is rejected instead of being read as "nothing was submitted".
const submittedCount = (value: unknown): number => {
    if (value === undefined || value === null) return 0;
    if (Array.isArray(value)) return value.length;

    return 1;
};

// The agent a command turn's synthesized events are attributed to, and the model the
// `start` frame reports. Both MUST equal what `snapshot()` already publishes
// (`agentModels[entry]` / `model`), otherwise a live tile and a reloaded tile
// disagree about the same turn. A host handle without the entry-agent member falls
// back to the frozen descriptor and the session model, so these are never empty.
const commandAgentOf = (session: Session): string => {
    const harness = session.harness as Partial<Harness>;
    const name =
        typeof harness.name === 'string' && harness.name.length > 0 ? harness.name : session.definition.entry;

    // `name` and `definition.entry` are the SAME string for every preset built by
    // the registry (HarnessPreset.entry names it), so the fallback only
    // fires for a hand-built handle; the agent-name guard then keeps the frontend's
    // per-agent painting exact instead of attributing a command turn to a delegated member.
    return name;
};

const commandModelOf = (session: Session): string => {
    const harness = session.harness as Partial<Harness>;
    const model = typeof harness.agent?.model === 'function' ? harness.agent.model() : '';

    return model.length > 0 ? model : session.settings.model;
};

// HTTP status for a rejected attachment. The shared validator throws plain
// Errors with descriptive messages; map them onto the three honest HTTP answers
// so a bad clip is never an opaque 500:
//   - 413: any per-attachment/per-turn byte bound was exceeded;
//   - 415: a media type, kind/marker agreement, or magic-signature mismatch;
//   - 400: any other structural problem (missing field, duplicate id, bad base64).
// The match is intentionally narrow; unknown validator wording falls back to 400,
// which is still a clear client error.
const ATTACHMENT_TOO_LARGE = /(?:exceeds|above) the .*byte|byte (?:attachment|per-turn) limit/i;
const ATTACHMENT_MEDIA_TYPE = /\.mime\b|magic signature|does not match its declared MIME|not valid for kind/i;

const attachmentErrorStatus = (message: string): number => {
    if (ATTACHMENT_TOO_LARGE.test(message)) return 413;
    if (ATTACHMENT_MEDIA_TYPE.test(message)) return 415;
    return 400;
};

// Validate one submit's attachments and return detached copies. Exported so the
// HTTP dispatcher can pre-validate BEFORE it opens an SSE response (the legacy
// /messages route): a malformed clip must answer a real 400/413/415 JSON body,
// not a failed frame on an already-started stream. The store calls this again on
// every submit, so no path can reach a turn with unvalidated media.
export const validateAttachmentsForSubmit = (value: unknown): HarnessAttachment[] => {
    try {
        return validateAttachments(value);
    } catch (error) {
        const message = messageOf(error);
        throw new SessionError(attachmentErrorStatus(message), message);
    }
};

export class SessionStore {
    private readonly sessions = new Map<string, Session>();

    // W1/C2 — THE IN-MEMORY TRANSCRIPT GENERATION, one counter per conversation.
    //
    // WHY IT EXISTS. The API hub's `transcript` revision is bumped only AFTER a write is
    // durable (the store's `transcript.updated` signal is emitted after `persistOrThrow`),
    // so it lags a mutation that has already replaced the live array while its save is
    // pending. The regenerate commit compares THAT revision, which let an in-flight manual
    // edit be overwritten in memory while its persistence await was still outstanding
    // (worse in worker mode, where the await is an IPC round trip).
    //
    // THE RULE. Every store-owned transcript mutation advances the counter SYNCHRONOUSLY in
    // the same block that installs the array (`updateThreadTranscript`,
    // `releaseRecordedRootInput`). A guarded commit captures the counter before generation
    // and compares it with no `await` before the apply, then the write path advances it in
    // the same synchronous block — so a change that has landed in memory is observed even
    // when its durable write is still pending. A WeakMap keyed by the live Session keeps the
    // counter off the persisted record shape and drops it with the session object.
    private readonly transcriptGenerations = new WeakMap<Session, Map<string, number>>();

    // IN-FLIGHT SESSION REMOVALS, keyed by session id → canonical harness owner (T11/R1).
    //
    // WHY THIS EXISTS. `remove()` must take the session out of the live map BEFORE its
    // durable deletion is awaited (otherwise a failed write could not roll back cleanly),
    // which leaves a window where `liveSessions()` answers zero for that harness while the
    // session's harness object — and its in-flight teardown — still exists. `DELETE
    // /harnesses/{name}` used to count only the live map, so a harness could be removed (and
    // its knowledge cleaned up) inside that window; if the session's document write then
    // failed, the session was restored under a harness that no longer exists, and on success
    // the cleanup could run while the old harness was still tearing down.
    //
    // The marker is set SYNCHRONOUSLY before the map delete and cleared only when `remove()`
    // has fully settled — after the rollback on a failed write, and after `disposeSession`'s
    // aborts/dispose plus the journal removal on success. It is deliberately NOT part of
    // `liveSessions()`: a deleting session must not reappear in ordinary list/read output.
    // `harnessDeletionBlockers()` is the ONE query that counts it, and only the harness
    // deletion route uses that.
    //
    // THE BOUNDARY IS `disposeSession`, NOT "every tool body has stopped". `harness.dispose()`
    // is explicitly not an abort fence (src/harness.ts): it aborts nothing and defers its event
    // until the last live run settles. The server issues the run/lane aborts first and then
    // disposes, so this marker covers all of the teardown the STORE can observe. A tool body
    // that ignores its abort signal can still write after the marker clears; fencing that would
    // require a run-settlement contract the harness does not provide today, and keeping the
    // marker forever would make the harness permanently undeletable. The residual is reported,
    // not hidden.
    private readonly pendingSessionRemovals = new Map<string, string>();

    // Per-run async context (R1-R6). One harness has one progress callback, so
    // this is what attributes a concurrent thread run's events (and the background
    // deliveries it schedules) to the right SessionTurn. See buildHarness/progress.
    private readonly runContexts = new AsyncLocalStorage<TurnRunContext>();

    // Durable layer, when the host supplied a database root. All writes are
    // synchronous (whole-document atomic replace), so they are serialized without
    // a queue: no two saves can interleave in this process.
    private readonly persistence: HarnessPersistence | undefined;
    private readonly onPersistenceError: ((error: Error) => void) | undefined;
    // Per-session restore reporter (see SessionStoreOptions.onRestoreError).
    private readonly onRestoreError: ((error: Error) => void) | undefined;
    // T1.5 last mile: the plugin-diagnostic reporter (see SessionStoreOptions.onPluginDiagnostic).
    // `undefined` means "print the failure kinds on stderr", the same default shape the two
    // reporters above use; the JOURNAL is written either way.
    private readonly onPluginDiagnostic: ((diagnostic: SessionPluginDiagnostic) => void) | undefined;
    // Every saved session this load dropped, in document order, as the full
    // diagnostic message (file path + session id + the underlying reason). Kept
    // because a dropped session must stay explainable after it stops being
    // addressable: the store no longer holds it, so this is the only record.
    private readonly restoreFailures: string[] = [];
    // Last background save failure. Exposed so a caller/test can observe a write
    // error that must not change a run's outcome (the core observer swallows it).
    private lastPersistenceError: string | undefined;
    // R4: aggregate journal diagnostics — write failures and READ corruption for any
    // session, kept after a session is removed (see the `journalErrors` getter).
    private readonly journalFailures: string[] = [];
    // True while the constructor replays a document: the restored harness emits
    // `restore` state changes, and writing the file back mid-load would be a
    // pointless (and possibly partial) round trip.
    // T5 (R1): the resolved runtime, and the lane machinery it may switch on.
    //
    // `runtime` is kept as ONE object (not scattered flags) because every value in it is a
    // deployment promise that must be reported, not inferred. `host` and `authorities` are
    // created LAZILY: an inline store never touches `node:worker_threads`, and a worker store
    // with no running session spawns nothing.
    private readonly runtime: ServerRuntimeConfiguration;
    // T16: the operator's saved global provider defaults (credential-free; see
    // `HarnessGlobalSettingsRecord`). `undefined` means "the shipped environment defaults".
    private global: HarnessGlobalSettingsRecord | undefined;

    // T5 (R2/R3): the plugin settings store for THIS runtime — the PROCESS/TEMPLATE scope.
    // Built in the constructor from the generated built-in manifest plus the overrides this
    // database's document carried, so a restored process reads exactly what the operator
    // last saved.
    //
    // R4 changed exactly one thing about it: it is no longer the store every harness reads.
    // It is (a) the SEED every new session copies down at creation (see
    // ./plugins.ts `copyPluginSettingsStore`) and (b) the store the two global routes
    // (`GET /v1/harness/plugins`, `PATCH /v1/harness/plugins/{plugin_id}`) read and write,
    // whose meaning is unchanged. A write here therefore reaches the sessions created AFTER
    // it; a session that already exists owns its own copy (`Session.plugins`) and keeps it
    // until it is removed.
    private readonly plugins: HarnessPluginSettingsStore;
    // R3: the global tool switch's store — the deny list this process runs with, and the
    // LIVE provider every harness in this store is built with (./tool-settings.ts).
    private readonly tools: HarnessToolSettingsStore;

    // T7: the CROSS-SESSION knowledge base, as a build-time accessor (see
    // `SessionStoreOptions.knowledge`). Read once per `buildHarness` call, never cached across
    // builds: the durable store may land after this constructor restored its sessions, and the
    // accessor is what makes that a non-event instead of a permanently ephemeral process.
    // Knowledge is NOT stored per session and NOT snapshotted — one object for the whole store
    // (./runtime.ts owns it), which is why deleting a session cannot delete an article.
    private readonly knowledgeOf: () => HarnessKnowledge | undefined;

    // R-boot: the deployment's harness configuration, read by `buildHarness` (every path)
    // and by `blueprintFor` (so a lane replica's factory gets the same toolbox posture).
    // `undefined` on each means "not configured" and is deliberately distinguishable from
    // the empty values the boot seams pass (see `SessionStoreOptions`).
    private readonly harnessPlugins: readonly HarnessPlugin[] | undefined;
    private readonly harnessCommands: readonly HarnessCommandConfiguration[] | undefined;
    // The descriptor list the plugin-settings store seeds from. Kept beside the executable
    // list so a host can inject a catalogue without a matching runtime plugin (a fixture),
    // and so the boot seams can derive it once (./harnesses/boot.ts) instead of twice.
    private readonly pluginDescriptors: readonly HarnessPluginMetadata[] | undefined;
    // T1/C2: the deployment's regenerate-request shaper factory. Captured once by reference
    // (see `SessionStoreOptions.previewTranscript`); `undefined` keeps the library identity.
    private readonly previewTranscriptOf:
        | ((
              provider: HarnessPluginSettingsProvider,
              preset: string
          ) => ((context: HarnessPreviewTranscriptContext) => HarnessPreviewTranscriptResult) | undefined)
        | undefined;

    private host?: LaneHost;

    // D4 (R1/R2/R4): the IO worker client that performs this store's checkpoint and journal
    // WRITES when `runtime.ioExecution === 'worker'`. One client per database root, opened in
    // the constructor. `undefined` means inline writes - the historical path, byte-identical
    // and still the default.
    //
    // The authority does NOT move with it: the store still decides what the next document and
    // the next journal line are, and in what order (./workers/io-client.ts). What moves off
    // this thread is the serialization and the syscalls.
    private readonly io: HarnessIoClient | undefined;

    // Cached so `drainIo()` is idempotent: `dispose()` fires the close and a host that also
    // awaits it (start.ts / the service shutdown) gets the SAME summary, never a second close.
    private ioClosing: Promise<IoCloseSummary> | undefined;

    // One authority per session id. Rebuilt whenever the session's harness object is replaced
    // (a restore, a reset), because the authority's ledgers are counters over THAT harness.
    private readonly authorities = new Map<string, LaneAuthority>();

    // The memory keys each session's tools may reach, computed from the captured tool sources
    // (./workers/capability.ts) and keyed on the registry's CONTENT FINGERPRINT, so a replaced
    // or created tool revision refreshes it instead of keeping the window captured at session
    // build. Absent means "not computed yet"; a stale fingerprint means "recompute".
    private readonly memoryKeys = new Map<string, { fingerprint: string; keys: string[] }>();

    private loading = false;
    // Shutdown guards (T13 / P1-B). `closing` is set by dispose() AFTER the one
    // graceful save and BEFORE any session is aborted or the map is cleared;
    // `closed` is permanent and set once the map is empty. Both block every
    // background save, and persistOrThrow refuses outright: after the map was
    // cleared a write would serialize `sessions: []` over the good document —
    // exactly the data loss reproduced by Temp/T10/probe-dispose.ts.
    private closing = false;
    private closed = false;

    // True once dispose() started tearing the store down. Every writer checks it,
    // because a store with an empty map must never be the source of a save.
    private get shuttingDown(): boolean {
        return this.closing || this.closed;
    }

    // `registry` defaults to a fresh in-memory registry over the shipped presets.
    // It is injectable so tests can run scripted harnesses (including delegated members and
    // failures) without reaching a provider, and so the host can share ONE registry
    // with the API. `describe` captures host-specific availability (search) in
    // the frozen snapshot: the store owns no catalogue, so production injects a
    // describer bound to the runtime catalogue.
    //
    // `options.database` (R3b) is already-validated session state; the registry it
    // refers to must be the SAME one the caller restored from that document.
    constructor(
        readonly defaults: RunnerSettings,
        private readonly registry: HarnessRegistry = createHarnessRegistry(),
        private readonly describe: (preset: HarnessPreset) => HarnessDescriptor = describeHarness,
        options: SessionStoreOptions = {}
    ) {
        this.persistence = options.persistence;
        this.onPersistenceError = options.onPersistenceError;
        this.onRestoreError = options.onRestoreError;
        // T1.5 last mile: the sink `buildHarness` installs on every harness this store creates.
        this.onPluginDiagnostic = options.onPluginDiagnostic;

        // R-boot: captured ONCE, by reference (the lists are deployment constants the host
        // owns and does not mutate). `undefined` stays undefined so a direct store keeps the
        // factory defaults; the boot seams always pass an explicit (possibly empty) value.
        this.harnessPlugins = options.plugins;
        this.harnessCommands = options.harnessCommands;
        this.pluginDescriptors = options.pluginDescriptors;
        // T1/C2: the regenerate shaper factory, resolved per build against that session's
        // live provider. A deployment with no shaper leaves the library identity default.
        this.previewTranscriptOf = options.previewTranscript;

        // T16: the operator's saved GLOBAL provider defaults (base URL + model). Read straight
        // from the document the host already loaded, so a `PATCH /config` survives a restart
        // instead of silently reverting to the environment. The credential is never in here.
        this.global = options.database?.globalSettings;

        // T5 (R2/R3): the plugin settings store, seeded from the document this host already
        // loaded (./persistence.ts `pluginSettings`). Declared defaults come from the generated
        // built-in manifest, so a plugin file stays the single owner of its own settings and a
        // deployment that never touched the Plugins pane stores nothing.
        //
        // R4: this is the TEMPLATE scope. Every session created later copies these overrides
        // down into its own store; nothing here is read by a session's harness any more.
        //
        // R-boot: the CATALOGUE is the deployment's configured descriptor list when it
        // supplied one (`[]` = no rows), and the generated manifest otherwise. The two must
        // be the same set as the executable `plugins` list, or `GET /plugins` would describe
        // a plugin no harness loads — which is exactly what a server boot with zero plugins
        // must not do.
        this.plugins = createPluginSettingsStore({
            ...(this.pluginDescriptors === undefined ? {} : { descriptors: this.pluginDescriptors }),
            ...(options.database === undefined ? {} : { values: options.database.pluginSettings })
        });

        // R3: the GLOBAL tool switch, seeded from the same document (./persistence.ts
        // `toolSettings`). One deny list for the process, exposed to every harness as a live
        // provider, so `PATCH /v1/harness/tools/{tool_id}` applies to a session that is
        // already running — see ./tool-settings.ts for the full rule and how it composes
        // with a session's own enabled set and a delegation's `scope.tools`.
        this.tools = createToolSettingsStore({
            ...(options.database === undefined ? {} : { values: options.database.toolSettings })
        });

        // T7: the knowledge accessor, normalised to ONE shape (a getter) so `buildHarness` has
        // a single read. A value is captured by REFERENCE, never copied: the durable store is
        // the process's one store for one database root (./runtime.ts owns the table), and a
        // copy would be a second `onStoreChange` subscriber committing the same directory.
        //
        // WHY A GETTER EVEN THOUGH MOST HOSTS PASS A VALUE: the restore path builds harnesses
        // inside this constructor, and ./runtime.ts resolves the durable half asynchronously.
        // A captured `undefined` would strand every restored session on a private engine for
        // the whole process; a read at build time gets the store the moment it lands, with the
        // SAME engine underneath either way.
        this.knowledgeOf =
            typeof options.knowledge === 'function'
                ? (options.knowledge as () => HarnessKnowledge | undefined)
                : () => options.knowledge as HarnessKnowledge | undefined;

        // R3: the runtime is already validated (./config.ts resolveRuntimeConfiguration), and
        // ./runtime.ts asserted readiness BEFORE constructing this store. A missing option is
        // inline: the historical behaviour, never a downgrade of an explicit request.
        this.runtime = options.runtime ?? DEFAULT_RUNTIME_CONFIGURATION;

        // D4: open the IO worker when the deployment asked for off-loop durability. This is
        // SYNCHRONOUS on purpose - `new SessionStore(...)` and `createHarnessRuntime` are sync
        // (./runtime.ts:107) - and the client therefore holds every write issued before the
        // handshake instead of dropping it. Whoever may block awaits `ioReady()` before it
        // serves (./start.ts, ./service.ts).
        //
        // Rules this constructor enforces, all of them LOUD:
        //   - `persistence === undefined` (an in-memory store) never opens a thread;
        //   - `ioExecution: 'inline'` never opens one either, unless a client was injected;
        //   - a missing entry, a host without `node:worker_threads`, or a protocol mismatch
        //     THROWS `HarnessIoError` out of the constructor and aborts startup. There is no
        //     inline fallback here, because a store that quietly went back to blocking the
        //     event loop would make the deployment's promise a lie.
        this.io =
            options.io ??
            (this.persistence === undefined || this.runtime.ioExecution !== 'worker'
                ? undefined
                : openHarnessIoClient({
                      // The client commits exactly the file `HarnessPersistence` reads, so a
                      // worker-written database is loadable by the inline reader (and vice
                      // versa) - ./workers/io-worker-loop.ts calls the same primitives.
                      persistence: this.persistence,
                      ...(this.runtime.ioEntry === undefined ? {} : { entry: this.runtime.ioEntry }),
                      // Worker-mode twin of `persistence.lastWriteError` -> the store's sticky
                      // error and reporter. It fires only for a QUEUED save: a strict save
                      // rejects, and `persistOrThrow` reports that itself (one failure, once).
                      onCheckpointError: (error) => this.notePersistenceError(error),
                      // Worker-mode twin of `journal.error`. It arrives with only a session id,
                      // because the reply lands after the call returned - the kinds the store
                      // CAN name (open/append/rewrite) are reported synchronously from
                      // `journalError(id)` at their own call sites, with the inline prefixes.
                      onJournalError: (sessionId, message) => this.noteWorkerJournalError(sessionId, message)
                  }));

        if (options.database !== undefined) {
            this.loading = true;

            try {
                // R6: restore is best-effort PER SESSION. One unusable record (a
                // snapshot that names a tool this build renamed, a queue that
                // points at a turn that is gone, a model map naming a retired
                // agent) must not take the store, the API, or every healthy
                // session down with it — before this loop, it did: the throw
                // escaped the constructor, so createHarnessRuntime/
                // startHarnessServer aborted and the UI reported "server
                // unavailable" with no way to start a new session.
                //
                // Document-level problems (unreadable file, malformed JSON,
                // unknown database version, bad record shape) are still hard
                // failures: they happen in HarnessPersistence.load() BEFORE this
                // loop, and an unparseable document says nothing trustworthy
                // about any session in it.
                for (const record of options.database.sessions) {
                    try {
                        this.restoreSession(record);
                    } catch (error) {
                        this.noteRestoreError(error);
                    }
                }
            } finally {
                this.loading = false;
            }
        }
    }

    // Last failed background write, or undefined after a successful save. A
    // structural mutation THROWS instead (the request must fail); this field is
    // for the turn-transition path, which must not fail a completed run.
    get persistenceError(): string | undefined {
        return this.lastPersistenceError;
    }

    // R4: every event-journal problem this store observed, in first-seen order —
    // append/rewrite/open failures AND read-side corruption (a truncated tail is
    // included and labelled as tolerated). The journal is best-effort for a RUNNING
    // turn (a full disk must not change its outcome), which is exactly why the
    // failures have to be collectible rather than swallowed: the runtime host and the
    // tests read this.
    get journalErrors(): readonly string[] {
        return this.journalFailures;
    }

    // D4: the IO client this store opened (`undefined` = inline writes). A host reads its
    // `stats()`/`lastError()` the way it reads `persistenceError`: the off-loop cost and the
    // last failed commit are deployment facts, not internals.
    get ioWorker(): HarnessIoClient | undefined {
        return this.io;
    }

    // True when THIS store's writes go through the IO worker. Reported rather than inferred,
    // so a health payload can state where durability actually runs.
    get workerIoExecution(): boolean {
        return this.io !== undefined;
    }

    // D4: readiness of the IO worker, or `undefined` when there is nothing to wait for
    // (inline durability / in-memory store). A worker-mode host awaits this BEFORE its first
    // response: it rejects - the thread already terminated - on no worker support, a missing
    // entry, a thread that failed to start, a handshake timeout, or a protocol mismatch.
    //
    // It is the memoized handshake promise, so awaiting it per request (the service host has
    // no separate startup) costs one microtask after the first resolution.
    ioReady(): Promise<void> | undefined {
        return this.io?.ready();
    }

    // D4: graceful durability shutdown (integration contract 7).
    //
    // `dispose()` has already queued the final document; the client's `close()` flushes the
    // coalesced slot, drains everything posted before its `shutdown` frame, and reports the
    // append handles the worker fenced. Idempotent: `dispose()` fires this and a host that
    // also awaits it receives the SAME summary.
    //
    // A non-empty `summary.failures` means those writes are NOT known durable. They are
    // reported through `notePersistenceError` (never thrown: a dispose path cannot act on a
    // failed write, but it must be able to SAY so), and the caller keeps the summary.
    async drainIo(reason = 'store shutdown'): Promise<IoCloseSummary | undefined> {
        if (this.io === undefined) return undefined;

        if (this.ioClosing === undefined) {
            this.ioClosing = this.io.close(reason).then((summary) => {
                for (const failure of summary.failures) {
                    // The sticky error ends up naming the LAST failure, the same way
                    // `persistence.lastWriteError` reports one raw failure. Every failure is
                    // still visible because each line is its own reported error.
                    this.notePersistenceError(
                        new Error(`An IO worker write did not complete: ${failure.kind}: ${failure.message}`)
                    );
                }

                return summary;
            });
        }

        return this.ioClosing;
    }

    // Sessions this load DROPPED, document order, each as the exact diagnostic that was
    // reported (see noteRestoreError). Empty for an in-memory store and for a document whose
    // every session rebuilt successfully.
    //
    // Interleaved in the same order are the TOLERATED lines: one per session that was KEPT
    // but whose enabled set named a tool this build no longer registers, switched off by
    // `pruneStaleEnabledTools`. Those lines name a session that IS still listed and usable,
    // so a caller distinguishes them by text, not by position — a drop always reads
    // `Session "<id>" could not be restored: …`.
    get restoreErrors(): readonly string[] {
        return this.restoreFailures;
    }

    get size(): number {
        return this.sessions.size;
    }

    // -----------------------------------------------------------------------
    // T13: bounded reads for the canonical REST surface (./api-reads.ts).
    //
    // These hand out the LIVE record, never a `snapshot()`. `get()`/`list()` deep-copy
    // every turn, every event, the transcripts, and the core snapshot - which is exactly
    // the multi-megabyte boot cost the target contract removes. A REST page instead reads
    // counters (`turns.length`), the per-turn projection cache, and the harness thread
    // RECORDS, so its cost is the page size and nothing else. Read-only by contract: the
    // read layer never writes through these.
    // -----------------------------------------------------------------------

    /** The live record of one session. Unknown id answers 404, exactly like `get()`. */
    liveSession(id: string): SessionRecord {
        return this.require(id);
    }

    /** Every live record, insertion order. Identity and counters only - no turn is copied. */
    liveSessions(): SessionRecord[] {
        return [...this.sessions.values()];
    }

    /**
     * How many sessions BLOCK deleting this canonical harness (T11/R1): live records whose
     * frozen `preset.name` is `harness`, PLUS sessions whose removal is already in flight and
     * whose harness owner is the same name.
     *
     * This is the harness-deletion guard's query, deliberately separate from `liveSessions()`:
     * a session being removed must stay deletable from the operator's point of view while it
     * still owns a live harness object, but it must NOT reappear in session list/read output.
     * Deduped by session id, because a failed removal puts the record back in the map while
     * its marker is still held for the rollback's synchronous tail — one session is one
     * blocker, never two.
     *
     * The count is synchronous on purpose: `deleteHarness` reads it and removes the registry
     * entry in one event-loop turn, so no session creation or removal can slip between them
     * (server/api.ts).
     */
    harnessDeletionBlockers(harness: string): number {
        const blocking = new Set<string>();

        for (const [id, session] of this.sessions) {
            if (session.preset.name === harness) blocking.add(id);
        }

        for (const [id, owner] of this.pendingSessionRemovals) {
            if (owner === harness) blocking.add(id);
        }

        return blocking.size;
    }

    /** The live record when it exists, without throwing (for reads that answer 404 themselves). */
    peekSession(id: string): SessionRecord | undefined {
        return this.sessions.get(id);
    }

    /**
     * The display projector of one turn: the SAME cached instance the recorder folds every
     * stored event through, so `summary()`/`display()` are cache reads. A turn the store
     * has never projected (a restored document) is folded here once and cached, which is
     * the only case where a request pays for a fold at all.
     */
    turnProjector(id: string, turnId: string): TurnProjector | undefined {
        const session = this.require(id);

        return this.peekTurnProjector(session, turnId);
    }

    /** Projector lookup against a record already in hand (no second id resolution). */
    peekTurnProjector(session: SessionRecord, turnId: string): TurnProjector | undefined {
        const turn = session.turns.find((candidate) => candidate.id === turnId);

        if (turn === undefined) return undefined;

        return this.projectorFor(session, turn);
    }

    /** The live turn record (not copied) for count and ordinal reads. */
    peekTurn(session: SessionRecord, turnId: string): SessionTurn | undefined {
        return session.turns.find((candidate) => candidate.id === turnId);
    }

    /**
     * T16: the stream broker's existence question (`src/server/stream/mount.ts` calls this
     * through `StreamStoreLookups.streamExists`), answered from the live maps.
     *
     * WHY THE STORE OWNS IT: `unknown_resource` is a claim about the server's data, so the
     * component that holds the data answers it. The bridge previously accepted any id because no
     * lookup existed; with this one a subscription to a conversation, turn, or session that is
     * not there is refused honestly.
     *
     * WHY IT IS CHEAP: every branch is a map lookup or an id scan of a bounded list, and nothing
     * here builds a snapshot, folds a projection, or copies a record. The composite hub key
     * (`session:turn`, `session:thread`) and the plain subscription ids are both accepted, so the
     * counter key and the existence question address the same instance.
     */
    streamExists(resource: StreamResourceKind, id: string | null, ids: StreamScopeIdView = {}): boolean {
        // Host-wide kinds have no instance to look up: the registry/catalogue owns them, and a
        // subscription to the collection is always addressable.
        if (id === null) return true;

        if (resource === 'harnesses' || resource === 'agents' || resource === 'tools' || resource === 'config') {
            return true;
        }

        if (resource === 'turn' || resource === 'turn_display' || resource === 'turn_events') {
            const [sessionId, turnId] = splitStreamKey(id, ids.session_id);

            return this.hasTurn(sessionId, turnId);
        }

        if (resource === 'thread' || resource === 'transcript' || resource === 'transcript_messages') {
            const [sessionId, threadId] = splitStreamKey(id, ids.session_id);

            return this.hasThread(sessionId, threadId);
        }

        return this.hasSession(id);
    }

    /** Cheap session existence check (no snapshot, no copy). */
    hasSession(id: string | undefined): boolean {
        return id !== undefined && this.sessions.has(id);
    }

    /** Cheap conversation existence check, including a conversation that is only an unreadable transcript. */
    hasThread(sessionId: string | undefined, threadId: string | undefined): boolean {
        if (sessionId === undefined || threadId === undefined) return false;

        const session = this.sessions.get(sessionId);

        if (session === undefined) return false;
        if (session.invalidThreads.has(threadId)) return true;

        return this.threadsSupported(session) && session.harness.thread(threadId) !== undefined;
    }

    /** Cheap turn existence check. */
    hasTurn(sessionId: string | undefined, turnId: string | undefined): boolean {
        if (sessionId === undefined || turnId === undefined) return false;

        const session = this.sessions.get(sessionId);

        return session !== undefined && session.turns.some((turn) => turn.id === turnId);
    }

    // -----------------------------------------------------------------------
    // T16: the durable fields the canonical contract names
    // -----------------------------------------------------------------------

    /**
     * Rename a session (`PATCH /sessions/{id}` with `title`), durably: the document carrying the
     * new title is written BEFORE the caller answers, which is the store's rule for every
     * structural mutation. `null` (or blank) clears the title. The in-memory store has no
     * persistence, so the same call is a plain state change there - the shape of the answer does
     * not differ between the two modes.
     */
    async renameSession(id: string, title: string | null): Promise<SessionRecord> {
        const session = this.require(id);

        if (title === null) delete session.title;
        else {
            // Bound here rather than in the dispatcher: the field is user text, and the store is
            // the component that decides what its document may hold.
            const trimmed = title.trim();

            if (trimmed.length === 0) delete session.title;
            else session.title = trimmed.slice(0, 200);
        }

        session.updatedAt = Date.now();

        await this.persistOrThrow();

        return session;
    }

    /**
     * The operator's saved global provider defaults, or `undefined` when the deployment has never
     * changed them. Credential-free by construction: the store holds no api key (`index.json`
     * and every session shard are key-free), so a key set
     * over HTTP is PROCESS-ONLY and a restart falls back to the environment (the route says so).
     */
    get globalSettings(): HarnessGlobalSettingsRecord | undefined {
        return this.global;
    }

    /**
     * T5 (R2/R3): the runtime's plugin settings store - the built-in plugin catalogue, the
     * operator's overrides, and the LIVE provider every harness in this store is built with.
     * Reads (`values`, `get`, `snapshot`, `revision`) are synchronous; writes go through
     * `updatePluginSettings` so the durable commit happens before the caller answers.
     *
     * R4 — this is the PROCESS/TEMPLATE scope, not the answer for a session. Reach a
     * session's own copy through its record: `liveSession(id).plugins` (rows, `enabled`,
     * `values`), and write it through `updateSessionPluginSettings` so the same durability
     * rule applies. `GET /v1/harness/plugins` and `PATCH /v1/harness/plugins/{plugin_id}`
     * are exactly this store; `GET/PATCH /v1/harness/sessions/{id}/plugins/**` are the
     * session's (./api.ts).
     */
    get pluginSettings(): HarnessPluginSettingsStore {
        return this.plugins;
    }

    /**
     * T5 (R2/R3): change one plugin's settings (`PATCH /v1/harness/plugins/{plugin_id}`) and
     * make the change durable BEFORE the answer, which is this store's rule for every
     * structural mutation (see `updateGlobalSettings`, the same discipline one feature earlier).
     *
     * R4 — SCOPE. This writes the PROCESS/TEMPLATE store: the value lands in the map every
     * session CREATED AFTER THIS copies down at creation, and in nothing that already exists.
     * The pre-R4 sentence "one click reaches every session, live, with no rebuild" is no
     * longer true of this method; `updateSessionPluginSettings` is the one that moves a live
     * session, and `./plugins-api.test.ts` states both halves.
     *
     * Validation is the store's (`./plugins.ts`), and it throws a status-carrying
     * `HarnessPluginSettingsError` (404 unknown plugin, 400 unknown key / mistyped /
     * out-of-range value) BEFORE anything mutates, so a rejected patch is a no-op.
     *
     * A failed durable write leaves the in-process value applied and reports the 500 - exactly
     * `updateGlobalSettings`' documented behaviour. The value is live for every session from
     * the moment it is applied, so rolling it back on a disk failure would tell an operator
     * "the change failed" while their running sessions kept the value they had just been given.
     */
    async updatePluginSettings(plugin: string, settings: Record<string, unknown>): Promise<HarnessPluginSettingValues> {
        const values = this.plugins.update(plugin, settings);

        await this.persistOrThrow();

        return values;
    }

    /**
     * R4 — change one plugin's settings FOR ONE SESSION
     * (`PATCH /v1/harness/sessions/{session_id}/plugins/{plugin_id}`), durable BEFORE the
     * answer, with the same commit discipline `updatePluginSettings` uses.
     *
     * Three properties the caller can rely on:
     *   - SCOPE. Only this session's store moves. Its harness holds this store's live
     *     provider (./sessions.ts `buildHarness`), so the change is real on the session's
     *     very NEXT turn with no rebuild, and no other session — and not the template —
     *     sees any of it;
     *   - WRITE-ANYTIME. No idle gate, exactly like the global route (./api.ts
     *     `patchPlugin`): a settings write moves no registration and removes no schema the
     *     model was promised, unlike a session TOOL switch (`assertIdleForToolMutation`),
     *     which does mutate one live harness. A run in flight keeps what it was given;
     *   - VALIDATION BEFORE MUTATION. The store throws its status-carrying
     *     `HarnessPluginSettingsError` (404 unknown plugin, 400 unknown key / mistyped /
     *     out-of-range) before touching the map, and an unknown SESSION is a 404
     *     `SessionError` thrown before anything else is read.
     *
     * A failed durable write leaves the value applied and reports the 500, the same honest
     * trade as the two writes above: the session already runs with the new value, so a
     * rollback would claim a failure the running conversation did not have.
     */
    async updateSessionPluginSettings(
        sessionId: string,
        plugin: string,
        settings: Record<string, unknown>
    ): Promise<HarnessPluginSettingValues> {
        const session = this.require(sessionId);

        const values = session.plugins.update(plugin, settings);

        await this.persistOrThrow();

        return values;
    }

    /**
     * R3: the runtime's global TOOL switch store - the disabled-name set and the LIVE
     * provider every harness in this store is built with. Reads (`disabled`, `isEnabled`,
     * `snapshot`, `revision`) are synchronous; writes go through `updateToolEnabled` so the
     * durable commit happens before the caller answers.
     */
    get toolSettings(): HarnessToolSettingsStore {
        return this.tools;
    }

    /**
     * R3: switch one tool on or off for EVERY session (`PATCH /v1/harness/tools/{tool_id}`)
     * and make the change durable BEFORE the answer - the same commit discipline
     * `updatePluginSettings` uses one feature earlier, and for the same reason: the route's
     * response row reports the state the server now applies, so a client that got a 200 must
     * not be able to restart the process and lose it.
     *
     * Validation is the store's (`./tool-settings.ts`): a blank name is 400, thrown BEFORE
     * anything mutates, so a refused write is a no-op. Every listed name is accepted, the
     * harness-owned control tools included (R5). An unknown tool is the ROUTE's 404 - only
     * the route can see the catalogue.
     *
     * There is deliberately NO idle gate here, unlike a session's tool switch
     * (`assertIdleForToolMutation` in ./api.ts): this write moves no registration and
     * invalidates no schema a model was promised - it changes what the NEXT request's tool
     * list is built from (../harness.ts `declared` is rebuilt from live state on every
     * turn). A run in flight keeps running with what it was given.
     *
     * A failed durable write leaves the in-process value applied and reports the 500, the
     * exact `updatePluginSettings` behaviour: the value is live for every session from the
     * moment it is applied, so rolling it back on a disk failure would tell an operator
     * "the change failed" while their running sessions kept the new state.
     */
    async updateToolEnabled(name: string, enabled: boolean): Promise<void> {
        this.tools.setEnabled(name, enabled);

        await this.persistOrThrow();
    }

    /**
     * Change the global defaults (`PATCH /config`) and make the change durable BEFORE the answer.
     * A `null` value resets that field to the shipped default, which is what the contract's
     * `null`-means-reset rule requires, so the reset target survives a restart too.
     */
    async updateGlobalSettings(settings: {
        baseURL?: string | null;
        model?: string | null;
    }): Promise<HarnessGlobalSettingsRecord | undefined> {
        const current: Partial<HarnessGlobalSettingsRecord> = { ...(this.global ?? {}) };

        if (settings.baseURL !== undefined) {
            if (settings.baseURL === null) delete current.baseURL;
            else current.baseURL = settings.baseURL;
        }

        if (settings.model !== undefined) {
            if (settings.model === null) delete current.model;
            else current.model = settings.model;
        }

        this.global = Object.keys(current).length === 0 ? undefined : (current as HarnessGlobalSettingsRecord);

        await this.persistOrThrow();

        return this.global;
    }

    // D4 (worker IO): ASYNC because the write is durable BEFORE the response. Inline this
    // still returns after the synchronous rename; with an IO client it resolves on the
    // worker's receipt for THIS document (./workers/io-client.ts, contract 1). A caller that
    // drops the await cannot claim the mutation survived a restart.
    async create(presetName: string, input?: Partial<RunnerSettings>): Promise<SessionSnapshot> {
        // Alias-aware: `writer`/`assistant` resolve to `instruct` and
        // `researcher` to `research`, so an older client keeps working. The
        // snapshot reports the canonical preset name below. Resolution consults
        // the live registry, so a harness created through POST /harnesses is
        // runnable by name exactly like a built-in.
        const preset = this.registry.find(presetName);
        if (!preset) {
            throw new SessionError(404, `Unknown harness "${presetName}".`);
        }

        // mergeSettings enforces the credential rule: a blank client key means
        // "server key" ONLY for the configured provider's origin+base path, so a
        // foreign base URL creates an unauthenticated session instead of leaking
        // the server credential.
        const settings = mergeSettings(this.defaults, input);

        if (preset.requiresEndpoint && settings.baseURL.length === 0) {
            throw new SessionError(400, `Harness "${presetName}" needs a provider base URL.`);
        }

        let session: Session | undefined;

        // The sink and the persistence observer close over `session`, which is
        // assigned immediately after the harness is built. Construction never
        // reports progress or state changes.
        // T5 (R3): a session whose harness a worker could not rebuild is REFUSED at creation,
        // with the reason and the fix. Worker mode is never approximated by running that
        // session inline (./workers/capability.ts states why).
        this.assertWorkerCapable(preset);

        // F7: THE ID IS MINTED BEFORE THE HARNESS IS BUILT, and its position IS the change. The
        // session's downloads folder is named BY the id (`harnessSessionDownloadsDirectoryOf`,
        // ../persistence.ts:2653), and that folder has to be in `HarnessConfiguration` before the
        // build: `download` reads its destination off the `ToolContext` the engine assembles per
        // call (../engine/harness.ts:12980 / :18665 / :18786), so an id minted AFTER the build —
        // where this value used to live, inside the `session` literal below — could not reach a
        // build option at all, and every session of a durable server got the tool's pre-flight
        // refusal ("download needs a session…") even though it WAS a session.
        //
        // Nothing between here and the literal reads the id, and this is the SAME
        // `randomUUID()` the literal used to mint: `session.id`, the shard path, the journal
        // directory and the 201 body are byte-identical to before.
        const id = randomUUID();

        let harness: Harness;

        // R4 — THE COPY-DOWN, before the harness exists. A new session gets its OWN plugin
        // settings store, seeded from the process/template store
        // (`child.restore(parent.snapshot())`, ./plugins.ts `copyPluginSettingsStore`), and
        // THAT store's live provider is what the harness is built with. Seeding has to happen
        // here rather than when the Session object is assembled, because the provider
        // reference is captured inside the preset factory: a harness built with the template
        // provider would keep reading the template after the session was created, which is
        // exactly the coupling R4 removes.
        //
        // Consequence an operator can rely on (and the one `./plugins-api.test.ts` pins):
        // a `PATCH /v1/harness/plugins/{plugin_id}` changes what a session created AFTER the
        // write starts with, and changes nothing about a session that already exists.
        const plugins = copyPluginSettingsStore(this.plugins);

        try {
            // R1: a session that has NEVER run starts with the whole switchable toolbox
            // enabled. The flag is a build option, so the harness and the Session object are
            // still the only pair that ever disagrees about nothing: `definition` below is
            // described from the same preset, and the snapshot at the bottom of this method
            // captures the seeded enabled set exactly as the live harness states it.
            harness = this.buildHarness(preset, settings, () => session, plugins, {
                enableAllTools: true,
                // F7: the folder this conversation owns, keyed by the id minted above. Absent only
                // when the store has no persistence directory (an ephemeral store has nothing to
                // delete the bytes with), which is exactly when `download` should refuse.
                downloadsDirectory: this.downloadsDirectoryFor(id)
            });
        } catch (error) {
            // T27: a build failure that ALREADY carries an HTTP status is propagated, not
            // re-numbered. The case that matters is a retired agent profile: `agent-state`
            // decides `AgentStateError(409, "…retired…cannot select it")` because the
            // refusal is a deployment decision, not a malformed request, and this catch used
            // to turn it into a 400 with the same text. A client that branches on 409 (the
            // profile is unusable here, so offer another) was told its body was wrong.
            //
            // The rule is by capability, not by class name: anything that states a status
            // (`AgentStateError`, `HarnessRegistryError`, a `SessionError` from deeper in the
            // build) keeps its own status and message, and only a statusless throw — a real
            // configuration bug in the preset factory — becomes the 400 receipt.
            const status = (error as { status?: unknown } | undefined)?.status;

            if (typeof status === 'number' && status >= 400) throw error;

            throw new SessionError(400, `Could not build harness "${presetName}": ${messageOf(error)}`);
        }

        const now = Date.now();
        session = {
            // The id minted BEFORE the build, so the harness and the Session object name the SAME
            // downloads folder (`buildHarness` received it as a build option).
            id,
            preset,
            // Frozen metadata for this session. Built once, from the preset the
            // harness above was constructed from, so the pair can never disagree.
            definition: this.describe(preset),
            settings,
            harness,
            status: 'idle',
            createdAt: now,
            updatedAt: now,
            busy: false,
            cancelled: false,
            turns: [],
            queue: [],
            lanes: new Map(),
            turnSequence: 0,
            labelSeeds: new Map(),
            labelHighWater: new Map(),
            threadLabels: new Map(),
            threadLabelHighWater: new Map(),
            // F1: nothing has failed yet, so the streak map is empty and the ceiling is the
            // one this session will enforce for its whole life (settings → runtime → default).
            networkFailures: new Map(),
            networkResumeLimit: this.networkResumeLimitOf(settings),
            autoResumeClaims: new Map(),
            // F1: no restored rows, so nothing qualifies for the legacy `api-error` reading.
            legacyNetworkReasons: new Set(),
            // F4: a fresh session has abandoned no attempt.
            journalRollbacks: [],
            rollbacks: new Map(),
            turnInvocations: new Map(),
            // T9/T10: nothing has run yet, so no instruction source exists yet.
            turnInstructionSources: new Map(),
            invocationThreads: new Map(),
            // C4: a fresh session has no unreadable transcript by construction.
            invalidThreads: new Map(),
            // R2: a fresh session has retired no conversation yet.
            inactiveThreads: new Map(),
            // T1.5 last mile: no plugin has failed on it yet.
            pluginDiagnostics: [],
            // R4: the session's own plugin settings, seeded from the template store ABOVE and
            // already the provider the harness above holds. Nothing has been edited for this
            // session, so its snapshot equals the seed and its `revision()` is 0.
            plugins,
            // T27: a fresh session has exactly the members its definition shipped with.
            sessionAgents: [],
            legacyRunning: false,
            watchers: new Set(),
            pumping: false,
            busyWaiters: [],
            drainWaiters: [],
            turnWaiters: [],
            deletingTurnIds: new Set(),
            settlers: new Map(),
            pendingActions: new Map(),
            completedActions: [],
            // C2/R5: answers are tracked apart from settlements from the first frame.
            answeredActions: [],
            disposed: false,
            // R1/R3/R4: compiled display state, its observers, and the durable log.
            // A fresh session has no turns, so every map starts empty; the journal is
            // attached lazily (an in-memory store never creates one).
            projections: new Map(),
            viewWatchers: new Set(),
            journal: undefined,
            journalProblems: [],
            blockCache: new Map(),
            checkpointAt: Date.now(),
            // T22: the first mutation boundary of a fresh session is always committed (see
            // `Session.firstCommitPending`).
            firstCommitPending: true,
            // An empty session is a valid commit point: snapshot() succeeds here.
            core: harness.snapshot()
        };

        this.sessions.set(session.id, session);

        // Write-through: the 201 must not report a session the next restart has
        // forgotten. A failed write rolls the in-memory entry back so a retry
        // cannot observe a session that was never durable.
        try {
            await this.persistOrThrow();
        } catch (error) {
            this.sessions.delete(session.id);
            throw error;
        }

        return this.snapshot(session);
    }

    // F7: THE SESSION'S DOWNLOADS FOLDER, or `undefined` when this store has nowhere to put one.
    //
    // The rule is one line and it has no exception: the folder exists exactly when the session
    // directory exists, because the folder IS a child of it (`<root>/harness/sessions/<id>/downloads`,
    // ../persistence.ts:2653). A store built without a `persistence` option keeps sessions in memory
    // only — nothing deletes their directory, so promising a folder would strand bytes in a
    // location the operator never chose, which is the defect F7 closed. Those stores state no
    // folder and `download` says so BEFORE transferring:
    // "../server session" plus the `downloadsDirectory` build option are the two ways to get one.
    //
    // `undefined` (rather than a throw) is deliberate: an ephemeral store is a supported
    // deployment, and refusing a session because it cannot download would be a wider contract
    // change than the feature asks for.
    private downloadsDirectoryFor(sessionId: string): string | undefined {
        if (this.persistence === undefined) return undefined;

        return harnessSessionDownloadsDirectoryOf(this.persistence.directory, sessionId);
    }

    // Build one harness with the store's two host hooks attached: progress goes to
    // whichever turn is currently streaming, and every core state change becomes a
    // durable save. The callbacks read `session` lazily because the harness is
    // constructed before the session object exists.
    //
    // `plugins` is the SESSION'S OWN plugin-settings store (R4), supplied by the caller
    // because the provider reference has to exist before the factory runs: `create` copies
    // the template store down, `restoreSession` rebuilds the session's persisted copy. Both
    // build paths therefore pass a per-session store, and no build path passes the process
    // store's provider any more.
    //
    // `options.enableAllTools` (R1) is set by BOTH store build paths, and both of them mean the
    // same thing: "this harness is one the server treats as a switchable toolbox". It is NOT a
    // statement about the enabled set the conversation starts with — that is decided later, and
    // differently, per path:
    //
    //   - `create`: the seed IS the starting set. A session that has never run gets every
    //     switchable tool ticked instead of making the model spend a discovery round trip first.
    //   - `restoreSession`: the seed is a CAPABILITY FLAG, not a refill. `harness.restore()` ends
    //     by replacing the enabled set wholesale with the persisted `discovery.enabled`
    //     (src/harness.ts `restore` -> `setActiveTools` — it clears first), so the conversation still
    //     comes back with exactly the set it COMMITTED, including an empty one. A restart has
    //     never refilled a session that had switched tools off, and still does not; what the seed
    //     on this path adds is the ability to re-run later.
    //
    // WHY THE RESTORE PATH HAS TO ASK AT ALL: the seed lives in `HarnessConfiguration`, and the
    // reset re-seam (`Harness.enableAllSwitchableTools`, src/harness.ts) is gated on exactly that
    // configuration value. A configuration is per-process, so if only `create` asked, a session
    // reset in the process that created it would get the full toolbox while the SAME session reset
    // after a restart would get none — `create → reset` 22 on, `create → restart → reset` 0 on.
    // The posture therefore travels on the build, on both paths, and nothing else has to: the
    // enabled set itself is already durable as the committed snapshot.
    //
    // The flag is still a per-build OPTION rather than an unconditional `true` in here because it
    // is only one half of the deal: whether it reaches `HarnessConfiguration` is up to the preset
    // factory. A factory that ignores the report (a scripted fixture, a hand-assembled handle)
    // produces a non-seeded harness whose reset stays as empty as its first conversation was
    // (src/server/harnesses/toolbox.ts forwards it; src/server/cli/index.ts never passes a report).
    // Nothing here names a tool: the kernel's own switchability rule, the host deny list, and
    // `maxEnabledTools` decide the seeded set (src/types/index.ts `HarnessConfiguration.enableAllTools`).
    //
    // `options.downloadsDirectory` (F7) is the OTHER per-build fact, and it is per-build for a
    // harsher reason than the seed: the value names a DIRECTORY that only the caller knows, because
    // only the caller knows the session id (`create` mints it, `restoreSession` reads it from the
    // record). It rides the report into `HarnessConfiguration.downloadsDirectory`
    // (./harnesses/toolbox.ts), which is where the engine picks it up for every `ToolContext`
    // (../engine/harness.ts:12980 / :18665 / :18786). Both store build paths pass it when the store
    // has a persistence directory (`downloadsDirectoryFor`), and a build that passes nothing leaves
    // `download` refusing rather than guessing — so this method never invents a path, and no preset
    // factory has to know that the feature exists.
    private buildHarness(
        preset: HarnessPreset,
        settings: RunnerSettings,
        current: () => Session | undefined,
        plugins: HarnessPluginSettingsStore,
        options: { enableAllTools?: boolean; downloadsDirectory?: string } = {}
    ): Harness {
        // Progress routing (R1-R6). The runtime has ONE progress hook per harness,
        // so two concurrent root thread runs would otherwise be indistinguishable
        // (a root event carries no `thread` metadata). The run that emitted this
        // event is the AsyncLocalStorage store set around its `sendThreadInput`
        // call; when no store is visible (a callback the runtime scheduled outside
        // that async chain) fall back to the session's single active recorder.
        const progress = (event: HarnessEvent) => {
            const session = current();
            if (session === undefined) return;

            const scoped = this.runContexts.getStore();

            if (scoped !== undefined && scoped.session === session) return scoped.record(event);

            return this.fallbackRecorder(session)?.(event);
        };

        const stateChange = (event: HarnessStateChangeEvent): void => {
            const session = current();
            if (session !== undefined) this.noteStateChange(session, event);
        };

        // N4: the ONE host answerer every session gets. The closure resolves the
        // session lazily (the harness is constructed before the Session object
        // exists) and registers the promise in that session's pending map. The
        // runtime supplies the requestId/callId, awaits this promise, and emits
        // action_request/action_answer itself; the server only brokers the answer.
        //
        // Passing it on EVERY build (restored and fresh, every preset) is what
        // keeps owner questions available in the main UI instead of only in a
        // hand-picked preset. `autoAnswer` is deliberately left unset: a server
        // host always has an answerer, and this store never picks an option on the
        // user's behalf.
        const interaction: HarnessInteractionConfiguration = {
            actionRequest: (context, signal) => {
                const session = current();

                if (session === undefined) {
                    return Promise.reject(new Error(ACTION_SESSION_GONE_MESSAGE));
                }

                return this.registerActionRequest(session, context, signal);
            }
        };

        // T7: read the knowledge base ONCE per build (see the field for why it is an accessor
        // at all). One read, one object: `create` and every later turn of this session use the
        // SAME engine, so a store that lands mid-build cannot split the session in two.
        const knowledge = this.knowledgeOf();
        // T1/C2: resolve the deployment's regenerate shaper for THIS build. The factory reads
        // the session's live provider, so a `PATCH .../plugins/chat-preload` reaches the next
        // regenerate without rebuilding the harness. A preset that does not forward the report
        // member keeps the library identity default (the documented report limit).
        const previewTranscript = this.previewTranscriptOf?.(plugins.provider, preset.name);

        const harness = preset.create(settings, progress, {
            stateChange,
            interaction,
            // T1.5's last mile: THE SERVER'S DIAGNOSTIC SINK. The library has emitted
            // `report.diagnostic` events since T1.5 (a hook that threw or timed out, an
            // unparseable decision — `src/harness.ts` `notifyPluginDiagnostic` — plus a plugin's
            // own `api.report.diagnostic` policy report), and `HarnessConfiguration.report.diagnostic`
            // is the channel, but until this line no server host PASSED one, so a broken plugin on
            // a durable session was still invisible. Presence here is what makes "the compactor is
            // broken" a fact `GET /sessions` can answer, and it is deliberately NOT routed through
            // `stateChange`: a plugin failure is not a persistence transition, so it must not
            // schedule a whole-document save on its own (src/types/index.ts
            // `HarnessDiagnosticEvent`, and `notePluginDiagnostic` below for the journal rule).
            diagnostic: (event: HarnessDiagnosticEvent): void => this.notePluginDiagnostic(current(), event),
            // T1/C2: the deployment's regenerate shaper, already resolved against this
            // session's provider above. Forwarded by `createToolboxHarness` into
            // `HarnessConfiguration.previewTranscript`; the supported chat card installs its
            // own shaper directly and deliberately does not read this member.
            ...(previewTranscript === undefined ? {} : { previewTranscript }),
            // T5 (R2/R3) + R4: THIS SESSION'S live plugin settings provider. Every build path
            // lands here — `create` (a fresh session, seeded by copying the template store
            // down) and the restore path (a session rebuilt from its own persisted copy) — so
            // both a new conversation and one restored from its `session.json` shard read the
            // values that
            // belong to THEM. The harness stores the REFERENCE and each plugin's
            // `api.settings` re-reads it on every call (../plugin/settings.ts,
            // ../plugin/host.ts:151), which is why a `PATCH /v1/harness/sessions/{id}/plugins/
            // {plugin_id}` takes effect on the next turn with no rebuild. Proven by
            // src/server/plugins-api.test.ts ("a session-scoped PATCH reaches that session's
            // next turn, live, with no rebuild"): with this line back to `this.plugins.provider`,
            // a plugin's `turn.before` read still sees the template value.
            pluginSettings: plugins.provider,
            // R3: the runtime's LIVE global tool provider, on the same by-reference rule as
            // the line above. `harness()` stores the object and calls `isToolDisabled` while
            // it builds every request's tool list, while the launch gate and `toolRequest`'s
            // forbidden report ask the same question per call (../harness.ts) — so a
            // `PATCH /v1/harness/tools/{tool_id}` changes what an existing session can see
            // and call on its very next turn, with no rebuild. Every build path lands here:
            // `create` for a fresh session and the restore path for one rebuilt from
            // its `session.json` shard. Forwarded through `HarnessPresetReport.toolSettings` by the
            // shared toolbox (../harnesses/toolbox.ts), exactly like `pluginSettings`.
            toolSettings: this.tools.provider,
            // T7: THE SESSION'S KNOWLEDGE BASE, read at build time for the reason documented on
            // the field. Presence is what makes two sessions of one server share one article
            // set, and what makes `harness.knowledge` in a session the SAME store the listener
            // flushes on shutdown. The whole cross-session guarantee rests on this line plus the
            // one in ./toolbox.ts: no session owns knowledge, and no session's deletion can
            // touch the store's directory (`remove()` erases `sessions/<id>/` and the journal,
            // and nothing else — ./knowledge-session.test.ts pins it byte-for-byte).
            ...(knowledge === undefined ? {} : { knowledge }),
            // T6: THE CANONICAL OWNER. `preset` here is the frozen preset this session was
            // built from (`session.preset` on a restore), so `preset.name` is exactly the
            // identity `DELETE /harnesses/{name}` counts sessions by and exactly what the
            // knowledge engine stamps on articles this build creates. One source, two uses —
            // create-time attribution and delete-time filtering cannot drift apart.
            //
            // Passed on EVERY build, including a deployment with no durable knowledge store:
            // attribution is a fact about the harness, not about durability, and an ephemeral
            // engine's owner simply dies with the process. A preset factory that does not
            // forward the report produces an unowned build; the shipped toolbox factory does.
            knowledgeOwner: preset.name,
            // R-boot: THE DEPLOYMENT'S HARNESS CONFIGURATION, on every build (fresh, restored,
            // registry-created, or a frozen record). The values are captured by the store at
            // construction, so all sessions see one answer and no factory has to know where
            // the harness came from.
            //
            // The `undefined` spread is the documented "not configured" case: a direct
            // `new SessionStore`/CLI caller keeps the library/factory defaults, while both
            // server boot seams pass an explicit (possibly empty) value — `plugins: []` is
            // how "no plugins" reaches `createToolboxHarness`.
            ...(this.harnessPlugins === undefined ? {} : { plugins: this.harnessPlugins }),
            ...(this.harnessCommands === undefined ? {} : { commands: this.harnessCommands }),
            // R1: the per-build toolbox seed, forwarded verbatim so a preset factory never has
            // to guess whether ITS session is new. Absent (every restore, and every caller that
            // does not ask) means the library default: an empty enabled set.
            ...(options.enableAllTools === true ? { enableAllTools: true } : {}),
            // F7: THE SESSION'S DOWNLOADS FOLDER, forwarded on the identical per-build rule (it is
            // a `HarnessConfiguration` field, ../engine/types/index.ts:5586, and the shared toolbox
            // factory passes it through unchanged — ./harnesses/toolbox.ts). Presence is the whole
            // feature: `download` refuses before a byte moves when its `ToolContext` has no
            // directory (../engine/tools/webdownload/download.tool.ts `downloadsDirectoryOf`), so
            // these lines are what make a download work inside a server session, and the folder
            // being under `sessions/<id>/` is what makes `journal.remove()` take it away with the
            // conversation (./journal.ts:788-797). Absent means an ephemeral store
            // (`downloadsDirectoryFor`), whose refusal is the honest answer.
            ...(options.downloadsDirectory === undefined ? {} : { downloadsDirectory: options.downloadsDirectory })
        });

        // T4 (data plane): the record store's live signal.
        //
        // The engine notifies SYNCHRONOUSLY inside the committed tool call, so this
        // subscription is the whole wiring — no polling, no journal hook, no second
        // read path. It is attached here rather than at the call site because this is
        // the one build path every session takes (fresh create AND restore), and
        // because a record write performed by a lane worker lands on the CANONICAL
        // harness through ../server/workers/lane-authority.ts, so worker mode needs no
        // extra plumbing.
        //
        // The frame carries revisions only, never record payloads: `storeRev` is where
        // the replay feed continues and `collectionsRev` says whether the collection
        // SET moved (define/drop/reset/restore), which is the client's cue to re-fetch
        // the snapshot instead of applying a delta. A dead transport must never fail
        // the write, and the engine already swallows a throwing listener.
        // Guarded, not assumed: `create` is a HOST seam, and a preset authored before
        // this plane (a scripted test preset, an older host harness) returns a handle
        // without it. Presence here is additive — every server-built preset has the
        // method, and one that does not simply stays unobserved.
        if (typeof harness.onRecordsChange === 'function') {
            harness.onRecordsChange((notification) => {
                const session = current();

                // The harness is built before the Session object exists (and survives its
                // removal), so resolve lazily and stay quiet when there is nothing to
                // attribute the change to. Both build paths land here: `create` (line ~2082)
                // and restore (line ~3464).
                if (session === undefined) return;

                this.notifyStream({
                    kind: 'records.updated',
                    sessionId: session.id,
                    storeRev: notification.storeRev,
                    collectionsRev: notification.collectionsRev,
                    at: Date.now()
                });
            });
        }

        return harness;
    }

    // -----------------------------------------------------------------------
    // T5 (R1): lane-worker execution
    // -----------------------------------------------------------------------
    //
    // WHY THESE HELPERS EXIST AS A GROUP
    // ---------------------------------
    // Worker mode changes exactly ONE thing about a session: where a harness body executes.
    // Everything else - the recorder, the journal, the projector, the persistence, the SSE
    // fan-out, the busy gate, the cancellation classification - is the inline code path
    // running against the CANONICAL harness, which the lane's commits keep up to date. So the
    // branch below is always "same turn, different CPU", never a second implementation.
    //
    // Nothing here may fall back to inline silently: `threadExecution: 'worker'` is a
    // deployment promise, so a lane that cannot be created, or a session whose harness a
    // worker could not rebuild, is reported (ServerRuntimeError / SessionError) instead of
    // quietly executed on the event loop.

    // True when THIS store promised CPU isolation.
    get workerExecution(): boolean {
        return this.runtime.threadExecution === 'worker';
    }

    // The host, created on first use. An inline store never calls this, so an inline server
    // never touches `node:worker_threads` at all.
    private lanes(): LaneHost {
        if (this.host === undefined) this.host = createLaneHost(this.runtime);

        return this.host;
    }

    // B6: the deployment half of the boot posture a replica must rebuild — the plugin
    // set and the boot command list. `undefined` vs `[]` is the documented contract
    // (`SessionStoreOptions.plugins`): a direct store leaves the factory default, while
    // both server boot seams always state the configured list, `[]` included. ONE
    // accessor so the capability gate and `blueprintFor` can never approve one thing
    // and ship another.
    private laneHostConfiguration(): LaneWorkerHostConfiguration {
        return {
            ...(this.harnessPlugins === undefined ? {} : { plugins: this.harnessPlugins }),
            ...(this.harnessCommands === undefined ? {} : { commands: this.harnessCommands })
        };
    }

    // The session's own capability decision, taken where the session is BUILT (create and
    // restore), because that is the last moment a refusal costs nobody any work.
    //
    // B6: the deployment's plugin/command configuration is part of the decision now. A
    // custom plugin set or a boot command handler is a closure a lane cannot rebuild, so
    // the session is refused HERE (400 with a code per reason) instead of running a lane
    // with the library defaults or without the commands.
    private assertWorkerCapable(preset: HarnessPreset): void {
        if (!this.workerExecution) return;

        const capability = assessLaneWorkerCapability(
            preset,
            laneWorkerEnvironment(),
            this.laneHostConfiguration()
        );

        if (!capability.supported) {
            throw new SessionError(400, laneWorkerUnsupportedMessage(capability));
        }
    }

    // The memory keys this session's tools may touch, derived from the CAPTURED tool sources
    // (./workers/capability.ts). A tool that reaches the map dynamically is refused at hello
    // rather than given the whole map, so the window stays bounded.
    //
    // T12 hook (from the T11 report): two defects, both of which made the window smaller than
    // the toolbox rather than wider, which is the direction that loses a lane's write:
    //   1. The scan read `source.source` - the LEGACY `format: 'function-body'` field. Every
    //      shipped core tool is registered as `format: 'module'` with its text in `moduleText`
    //      plus captured helper modules in `dependencies`, so all of them scanned as
    //      `undefined` and named no keys. That is T10 finding M5 again, one level up: the
    //      session-level plan now uses `toolScanTextOf`, the same field-correct reader the
    //      worker report (./lane-worker-loop.ts) and the authority's created-tool check
    //      (./lane-authority.ts) use, so the three windows cannot drift.
    //   2. The result was cached per session id FOREVER. `toolCreate`/`toolManage` install a
    //      revision without replacing the harness OBJECT, so neither this cache nor the
    //      authority cache below (keyed by object identity) noticed, and a lane created after
    //      that install got the window from session build - a tool naming a literal key the
    //      window never had would then have no base digest to commit against. The cache key is
    //      now the registry's content fingerprint, built from `ToolSourceRecord.revision`
    //      (../core/tool-source.ts:141, content-addressed over the entry, its helpers, and the
    //      installed metadata), so any revision change recomputes the window on the next call.
    private memoryKeysFor(session: Session): string[] {
        const sources = session.harness.toolSources();

        // Sorted so the fingerprint is stable regardless of registration order; `revision`
        // already covers the content, so no second hash is needed here.
        const fingerprint = sources
            .map((source) => `${source.name}\u0000${source.revision}`)
            .sort()
            .join('\u0001');
        const cached = this.memoryKeys.get(session.id);

        if (cached !== undefined && cached.fingerprint === fingerprint) return cached.keys;

        const texts = new Map(sources.map((source) => [source.name, toolScanTextOf(source)]));
        const plan = planWorkerToolSurfaces(
            Object.keys(session.harness.tools).map((name) => ({ name, source: texts.get(name) }))
        );

        this.memoryKeys.set(session.id, { fingerprint, keys: plan.memoryKeys });

        return plan.memoryKeys;
    }

    // The authority for one session: the canonical harness plus the identity ledger, the
    // writer leases, and the commit journal. Rebuilt whenever the harness OBJECT is replaced
    // (a restore or a reset re-creates it), because the ledgers are counters over that object.
    private authorityOf(session: Session): LaneAuthority {
        const existing = this.authorities.get(session.id);

        if (existing !== undefined && existing.harness === session.harness) return existing;

        const authority = createLaneAuthority({
            harness: session.harness,
            memoryKeys: this.memoryKeysFor(session),
            // An owner question asked from a lane is registered EXACTLY like one asked
            // inline: same pending map, same 409/expiry rules, same view card.
            ask: (request) => this.askFromLane(session, request),
            // A registry change made anywhere (lane, operator, model) is applied here first,
            // then pushed to every live replica so no lane keeps running a replaced revision.
            onRegistryChange: (change) => this.host?.broadcastRegistry(session.id, change),
            // R5b (T10): THE MODEL/PLUGIN DOOR. A lane's own `toolManage enable|disable|remove`,
            // or a `toolRequest` grant, moves the SAME per-session switch state the operator's
            // PATCH moves, and nothing else tells this session's other lanes about it: the routed
            // reply's `sync.enabled` reaches only the lane that asked (./workers/lane-worker-loop.ts
            // `applySync`), while the requirement is that a toggle is session-wide and lands on
            // threads that are already running. The payload is the authority's canonical read
            // (./workers/lane-authority.ts `toolStateNow`), posted exactly like the registry
            // broadcast above, and `notifyToolStateChange` there swallows a dead-lane throw so a
            // settings push can never fault the request that made it.
            onToolStateChange: (tools) => this.host?.broadcastTools(session.id, tools)
        });

        this.authorities.set(session.id, authority);

        return authority;
    }

    // R5b (T10): THE OPERATOR DOOR, as a store method — the one call ./api.ts makes after a tool
    // write lands on the canonical harness. FOUR call sites use it, one per door that moves
    // canonical tool state: the gate-only PATCH (./api.ts:4338), the gate half of a combined PATCH
    // (:4634), a registration, create or update (:4496), and an un-registration (:4740). All four
    // are safe here for the same reason: the harness write has already happened, and this method
    // only reports it.
    //
    // WHY IT LIVES HERE: the two handles it needs are both private to this class, on purpose.
    // `host` is the lane machinery this store owns (created lazily, `lanes()` above), and
    // `authorityOf` is the only canonical reader of the state a lane must land on
    // (./workers/lane-authority.ts `toolStateNow`). A dispatcher that reached both with casts would
    // fork "what should the lanes be told" into a third place — T7 left `broadcastTools` with no
    // production caller precisely because the caller had not been written yet, and this is it.
    //
    // THE TWO DOORS, one push. The operator's route calls THIS method; the model's own switch (a
    // routed `toolManage enable|disable`, or a `toolRequest` grant) reaches the same broadcast
    // through the `onToolStateChange` wiring in `authorityOf` above. Both read canonical state at
    // the moment of the write, so a warm lane reconciles to what the coordinator believes — which
    // is the requirement: "toggling tools is purely for agents/threads of that session, and it can
    // be in real time (when the agent's thread is still running)".
    //
    // FIRE-AND-FORGET AND FAILURE-TOLERANT:
    //   - no `host` (an inline store, or a worker store that has not run a turn yet) is not a
    //     failure — there is no replica to tell, and a lane created later learns the same two lists
    //     from its blueprint (./workers/lane-host.ts `LaneBlueprintSource.withheldTools`, plus the
    //     snapshot's `discovery.withheld`);
    //   - an unknown id means the session was removed between the write and this call;
    //   - a lane that died in between cannot fail the HTTP request that already committed the
    //     switch: `broadcastTools` skips a closed lane, and a post that throws for ONE lane is a
    //     LOST PUSH for that lane, not a lost write — the host names it on its own stderr line
    //     (./workers/lane-host.ts `broadcastTools`) and keeps posting to the siblings. Anything
    //     that throws HERE — before or after the loop reaches a lane — is reported on the store's
    //     own stderr convention (`noteRestoreError` / `notePersistenceError` above) and swallowed,
    //     because the switch is already committed. The next switch, or the next lane, converges.
    pushToolState(sessionId: string): void {
        const host = this.host;
        const session = this.sessions.get(sessionId);

        if (host === undefined || session === undefined) return;

        try {
            host.broadcastTools(sessionId, this.authorityOf(session).toolStateNow());
        } catch (error) {
            console.error(
                `[harness] a tool-switch push for session "${sessionId}" did not reach its lanes: ${messageOf(error)}`
            );
        }
    }

    // Broker a lane's owner question against this session's pending-action machinery.
    private askFromLane(
        session: Session,
        request: { requestId: string; agent: string; threadId?: string; request: HarnessActionRequest }
    ): Promise<HarnessActionChoice> {
        // The inline path inherits the run's signal from AsyncLocalStorage. A lane's run is
        // on another thread, so the owning conversation's controller is named explicitly -
        // and `expireActions` in the turn's finally is what still rejects an unanswered
        // question when its run ends.
        const controller =
            request.threadId === undefined
                ? session.controller
                : (session.lanes.get(request.threadId)?.controller ?? session.controller);

        return this.registerActionRequest(
            session,
            { requestId: request.requestId, request: request.request } as HarnessActionRequestContext,
            controller?.signal ?? new AbortController().signal,
            request.threadId
        );
    }

    // The per-lane rebuild data: the durable preset record, the session's provider settings,
    // and the bounded memory window. The authority's snapshot is taken by the host at hello,
    // because that is the one moment a full document may cross.
    //
    // R3: `disabledTools` joins it for the same reason the other fields are here rather than
    // resolved inside the worker — the value lives in a process-wide store behind a CLOSURE
    // (`this.tools.provider`, ../tool-settings.ts), and a closure cannot cross
    // `worker_threads`. Reading it at THIS moment is what makes the deny list a lane-creation
    // snapshot: a lane that is already running keeps the set it was built with, and a newly
    // created one states the operator's current value, exactly the documented semantics of
    // `PATCH /v1/harness/plugins/{plugin_id}` (../harness-server.swagger.yaml, PATCH /v1/harness/plugins/{plugin_id}) and of every
    // other field below. `disabled()` is the store's sorted snapshot of the SAME names the
    // durable document carries (its `snapshot()`), just unwrapped for the wire.
    //
    // R3 (plugins) + R4: `pluginSettings` is the twin read — a SESSION's OWN override map, in
    // exactly the shape the store keeps it (`HarnessSessionRecord.pluginSettings`,
    // ./persistence.ts:403), so a lane replica's plugin-settings view
    // resolves the SAME `enabled` switch and the SAME numeric/string knobs the SESSION (not
    // the deployment) runs with, and the framework's hook gate
    // (src/plugin/host.ts `settings.boolean('enabled', true)`) decides identically on both
    // sides of the thread boundary. Empty means "this session has changed nothing", and the
    // worker then installs no provider at all.
    //
    // T6 (the SESSION tool switch): `withheldTools` is the third read of that group, and it is
    // the one figure in this object that is PER-CONVERSATION rather than per-deployment — the
    // names this session's user has switched off for its agents
    // (`harness.withheldTools`, ../types/index.ts:4344). `disabledTools` above is the
    // operator's deployment-wide deny and can never carry it: a global deny applies to every
    // session, so a value that lives in ONE harness's withheld Set has no process store to be
    // read from. It joins the blueprint for the same reason as the other two: the Set is behind
    // a getter on a live handle, and a closure cannot cross `worker_threads`, so a replica that
    // never receives it declares and launches tools this conversation has already switched off
    // (the inline coordinator reads the Set per turn, so it does not have that gap). The frame
    // handling is ./workers/lane-host.ts + ./workers/lane-worker-loop.ts.
    //
    // The scope is the point: reading `this.plugins.snapshot()` here (the pre-R4 process
    // store) would give a lane the template's answer while the inline session it mirrors runs
    // with its own, so the same turn would compact in a worker and not inline. `disabledTools`
    // deliberately keeps reading the PROCESS store — the tool deny list is deployment-wide by
    // its own contract (./tool-settings.ts), and only plugin settings moved per session.
    private blueprintFor(session: Session): LaneBlueprintSource {
        // B6: the boot posture this lane may rebuild. Same rule as the create/restore
        // gate, so this call normally returns fields and no reasons; a reason here would
        // mean the configuration moved under a session that was already accepted, which
        // is reported instead of shipping a blueprint a lane would rebuild differently.
        const posture = laneBootPosture(session.preset, this.laneHostConfiguration());

        if (posture.reasons.length > 0) {
            throw new SessionError(
                400,
                laneWorkerUnsupportedMessage({ supported: false, reasons: posture.reasons, notes: [] })
            );
        }

        // F7: read the folder ONCE, so the presence test below and the value it ships can never
        // disagree (the same one-build rule ./lane-worker-loop.ts applies to its two providers).
        const downloadsDirectory = this.downloadsDirectoryFor(session.id);

        return {
            record: presetToRecord(session.preset),
            settings: session.settings,
            apiKey: session.settings.apiKey,
            memoryKeys: this.memoryKeysFor(session),
            disabledTools: this.tools.disabled(),
            // THE CONVERSATION'S SWITCHES, sorted and copied by the handle's getter
            // (../harness.ts:15650). Lane-creation snapshot like every other field here: a lane
            // that is already running keeps the set it was built with, and the CURRENT set
            // reaches the next lane its conversation creates.
            // Spread, not the getter's value: the handle hands back a `readonly string[]`
            // (../types/index.ts:4344) and `LaneBlueprint.withheldTools` is a plain `string[]`
            // (./workers/protocol.ts:177), because the blueprint is serialised into the `hello`
            // frame. The spread is also an explicit ownership boundary — the lane cannot mutate a
            // array that is really this live handle's own state.
            withheldTools: [...session.harness.withheldTools],
            pluginSettings: session.plugins.snapshot(),
            // F7: THE CONVERSATION'S DOWNLOADS FOLDER, by the same one-line rule the inline build uses
            // (`downloadsDirectoryFor`, the id-derived path in ../persistence.ts:2653). This is the
            // parity line: without it a replica built by ./lane-worker-loop.ts `sayHello` has no
            // `HarnessConfiguration.downloadsDirectory`, so its `download` refuses with "download
            // needs a session" while the SAME call inline succeeds — a lane that answers its model
            // something the conversation itself could do. The value is an absolute path string, so
            // unlike `knowledge` (a live object) it crosses `worker_threads` as data, and the worker
            // resolves nothing: one filesystem, one folder, deleted with the session on both sides.
            //
            // Spread CONDITIONALLY on purpose, exactly like `presetRebuild`/`plugins` below: an
            // ephemeral store states no folder, and an absent key is what makes the replica behave
            // byte-for-byte as it did before this field existed.
            ...(downloadsDirectory === undefined ? {} : { downloadsDirectory }),
            // B6: the serializable boot posture. Both fields are ALREADY structured-clone
            // safe by construction (paths, booleans, numbers, names — never a closure),
            // and both are omitted when there is nothing to state:
            //   - `presetRebuild` absent = the preset carries no `creation` metadata, so the
            //     historical record-only rebuild is the honest answer;
            //   - `plugins` absent = the host never configured plugins, so the factory
            //     default (the generated `BUILTIN_PLUGINS`) is what BOTH sides run.
            ...(posture.presetRebuild === undefined ? {} : { presetRebuild: posture.presetRebuild }),
            ...(posture.plugins === undefined ? {} : { plugins: posture.plugins })
        };
    }

    // The lane a turn belongs to: its conversation, or the session's root lane for a legacy
    // `/messages` run (decision D1 - the root run is isolated like any other).
    private laneTargetFor(threadId: string | undefined, agent: string): LaneTarget {
        return threadId === undefined ? { kind: 'root', agent } : { kind: 'thread', threadId };
    }

    // Guidance for a live run goes to the lane that OWNS the run: the authority's copy of this
    // conversation is never executing, so steering it would steer nothing (T3 finding F9).
    //
    // T12: the lane's answer is AWAITED, and the store reports THAT - the retired version
    // returned `queued: true` from the POST alone, which told a client its guidance was accepted
    // by a run that had already refused it (T10 finding M6). Three honest outcomes:
    //   - `undefined` from the host: no live lane owns this conversation, so the run already
    //     ended and the canonical harness gives the answer - `queued: false` with its own
    //     reason, exactly as the inline path does;
    //   - `queued: true`: the worker's `steer.result` receipt says the guidance was taken;
    //   - `queued: false`: the lane refused it, and the lane's reason IS the answer. Falling
    //     back to `steerThread` here would have replaced "the run is not at a steerable point"
    //     with "Thread is idle", a state that is not true while the lane is running.
    private async steerOnLane(session: Session, threadId: string, input: string): Promise<HarnessThreadSteerReceipt> {
        const host = this.host;
        const receipt =
            host === undefined ? undefined : await host.steer(session.id, { kind: 'thread', threadId }, input);

        if (receipt === undefined) return session.harness.steerThread(threadId, input);

        if (receipt.queued) return { threadId, queued: true };

        return { threadId, queued: false, ...(receipt.reason === undefined ? {} : { reason: receipt.reason }) };
    }

    // Register one unanswered question from the runtime. Rejections are the
    // intentional failure mode: the runtime turns a rejected handler into a
    // readable tool result for the model, so an over-full session or a cancelled
    // run never leaves a model turn hanging.
    private registerActionRequest(
        session: Session,
        context: HarnessActionRequestContext,
        signal: AbortSignal,
        // T5: a lane's question names its conversation explicitly, because the store is not
        // inside the run's async context (the run is on another thread).
        threadIdOverride?: string
    ): Promise<HarnessActionChoice> {
        if (session.disposed) {
            return Promise.reject(new Error(ACTION_SESSION_GONE_MESSAGE));
        }

        if (signal.aborted) {
            this.rememberCompletedAction(session, context.requestId);
            return Promise.reject(new Error(ACTION_CANCELLED_MESSAGE));
        }

        if (session.pendingActions.size >= MAX_PENDING_ACTIONS) {
            // The runtime already announced this request before calling us, so the
            // question card exists. Remembering the id makes its eventual answer a
            // 409 (expired) rather than a misleading 404. The runtime turns this
            // rejection into a FAILED tool result for the call, and the display fold
            // expires every card that call announced on that result (see
            // ./turn-projector.ts `expireActionStepsOfCall`), so the card is visibly
            // dead as soon as the refusal is folded — not only when the turn ends.
            this.rememberCompletedAction(session, context.requestId);
            // D3 parity (`engine/harness.ts:15112`): the runtime wraps this sentence as
            // `actionRequest owner handler failed: <message>`, so it must say WHO can clear the
            // cap (the host owner, via the answer route) and that the ASKING model cannot answer
            // its own questions - "answer one before asking another" told the requester to do
            // exactly the thing it has no door to do. The retry hint keeps the request actionable
            // once an answer lands, and a smaller batch can fit the slots that opened.
            return Promise.reject(
                new Error(
                    `This session already has ${MAX_PENDING_ACTIONS} unanswered action requests. The host owner must answer at least one of them before another request can start; this requester cannot answer its own questions. Wait for an answer to land, then retry (optionally with fewer questions).`
                )
            );
        }

        if (session.pendingActions.has(context.requestId)) {
            return Promise.reject(new Error(ACTION_DUPLICATE_MESSAGE));
        }

        return new Promise<HarnessActionChoice>((resolve, reject) => {
            // `settle` is the ONLY place that resolves/rejects or removes the
            // listener, and `pending.settled` makes a second route/abort/teardown
            // a no-op. That is how "settle exactly once" survives a race between
            // an HTTP answer and the run's abort.
            let pending: PendingAction;

            // The run that asks is the one whose async context is active right now
            // (the runtime awaits this handler inside the run's chain), so the
            // owning thread comes from the environment, never from the request.
            const scopedThreadId =
                threadIdOverride ??
                (this.runContexts.getStore()?.session === session ? this.runContexts.getStore()?.threadId : undefined);

            pending = {
                requestId: context.requestId,
                ...(scopedThreadId === undefined ? {} : { threadId: scopedThreadId }),
                request: context.request,
                // T13: the agent the runtime named, plus the accept time of the question.
                agent: context.agent,
                openedAt: Date.now(),
                signal,
                settled: false,
                onAbort: () => {
                    this.finishActionRequest(session, pending, {
                        ok: false,
                        error: new Error(ACTION_CANCELLED_MESSAGE)
                    });
                },
                settle: (outcome) => {
                    if (outcome.ok) {
                        resolve(outcome.choice);
                        return;
                    }

                    reject(outcome.error);
                }
            };

            signal.addEventListener('abort', pending.onAbort, { once: true });
            session.pendingActions.set(context.requestId, pending);
        });
    }

    // Answer one pending question. Allowed while the session is BUSY: the run is
    // by definition awaiting this answer, so rejecting it as a conflict would make
    // the feature unusable. Validation happens before any mutation, and the
    // runtime has already parsed the request, so an option id the model did not
    // offer is a readable 400 (never coerced to the recommendation).
    answerAction(id: string, requestId: string, choice: unknown): void {
        const session = this.require(id);

        const pending = session.pendingActions.get(requestId);

        if (pending === undefined) {
            if (session.completedActions.includes(requestId)) {
                throw new SessionError(409, `Action request "${requestId}" was already answered or has expired.`);
            }

            throw new SessionError(404, `Unknown action request "${requestId}".`);
        }

        let validated: HarnessActionChoice;

        try {
            validated = validateActionChoice(choice, pending.request);
        } catch (error) {
            throw new SessionError(400, messageOf(error));
        }

        this.finishActionRequest(session, pending, { ok: true, choice: validated });
    }

    // The request ids this session's fold marks EXPIRED (C2/R5): settled but never
    // answered. Public so a caller — and the store tests — read the ONE derivation the
    // projection context is built from (`displayContext`), rather than re-deriving it
    // from `completedActions`, which also holds answered ids.
    expiredRequestIds(id: string): ReadonlySet<string> {
        const session = this.require(id);

        return expiredActionRequestIds(session.completedActions, session.answeredActions);
    }

    // Settle one pending entry exactly once, detach its abort listener, and record
    // the id as no-longer-answerable (bounded FIFO) so a repeated/stale answer is a
    // 409 instead of a 404.
    private finishActionRequest(session: Session, pending: PendingAction, outcome: HarnessActionOutcome): void {
        if (pending.settled) return;

        pending.settled = true;
        session.pendingActions.delete(pending.requestId);
        pending.signal.removeEventListener('abort', pending.onAbort);

        this.rememberCompletedAction(session, pending.requestId);

        // C2/R4/R5: an OK settlement IS an answer. The id still belongs in
        // `completedActions` (a repeat answer stays a 409), but it must never be read
        // as an expiry, so it is recorded here as well and excluded downstream.
        if (outcome.ok) this.rememberAnsweredAction(session, pending.requestId);

        // T16: one `action.closed` per settlement, from the ONE settlement point, so a client
        // clears exactly one question card and the `actions` counter moves whether the answer
        // came from an owner, an abort, or the run ending. The reason is the contract's closed
        // vocabulary; the readable text stays in the rejection the runtime already sees.
        this.notifyStream({
            kind: 'action.closed',
            sessionId: session.id,
            requestId: pending.requestId,
            reason: actionClosedReason(outcome),
            at: Date.now()
        });

        pending.settle(outcome);
    }

    // Record one request id as no-longer-answerable, keeping the bounded FIFO. Used
    // by both settlement paths and by rejections that happen BEFORE a pending entry
    // exists (the runtime announced the request, then the host refused it).
    private rememberCompletedAction(session: Session, requestId: string): void {
        // Never record an id twice: an early rejection and a later settlement can
        // both reach here for the same request.
        if (session.completedActions.includes(requestId)) return;

        session.completedActions.push(requestId);
        while (session.completedActions.length > MAX_COMPLETED_ACTIONS) {
            session.completedActions.shift();
        }
    }

    // Record one request id as ANSWERED, with the same bound as
    // `rememberCompletedAction` (C2/R5). Every answered id is also a completed id —
    // this list only says WHY it is completed, and both lists drop their oldest entry
    // at the same cap, so an answer never outlives the settlement it belongs to.
    private rememberAnsweredAction(session: Session, requestId: string): void {
        if (session.answeredActions.includes(requestId)) return;

        session.answeredActions.push(requestId);
        while (session.answeredActions.length > MAX_COMPLETED_ACTIONS) {
            session.answeredActions.shift();
        }
    }

    // Fail every unanswered question of this session. Used by cancel(), remove(),
    // dispose(), and the end of a turn, so no runtime await can outlive the work it
    // belongs to. Idempotent via finishActionRequest.
    // `threadId` scopes the expiry to ONE conversation (stopping a thread must not
    // reject a sibling lane's question); omitted expires every pending question
    // (cancel-all, remove, dispose, end of a legacy run).
    private expireActions(session: Session, message: string, threadId?: string): void {
        for (const pending of [...session.pendingActions.values()]) {
            if (threadId !== undefined && pending.threadId !== threadId) continue;

            this.finishActionRequest(session, pending, {
                ok: false,
                error: new Error(message)
            });
        }
    }

    private require(id: string): Session {
        const session = this.sessions.get(id);
        if (!session) {
            throw new SessionError(404, `Unknown session "${id}".`);
        }

        return session;
    }

    // -----------------------------------------------------------------------
    // R1-R6: thread lanes and the session-wide gates
    // -----------------------------------------------------------------------

    // Whether this session's harness exposes the persistent-thread API (R1-R6).
    //
    // A preset built by `harness()` always does. A HOST-supplied handle built
    // before threads existed (the background/recovery fixtures forward only the
    // historical members) does not, and must keep working exactly as before: its
    // unfocused submits run on the callable root with a fresh block, its turns
    // carry no thread id, and its snapshots have no roster. Guarding the capability
    // keeps the old public surface intact instead of breaking every custom handle.
    private threadsSupported(session: Session): boolean {
        const harness = session.harness as Partial<Harness>;

        return (
            typeof harness.threads === 'function' &&
            typeof harness.thread === 'function' &&
            typeof harness.threadMessages === 'function' &&
            typeof harness.createThread === 'function' &&
            typeof harness.sendThreadInput === 'function' &&
            typeof harness.stopThread === 'function' &&
            typeof harness.stopAllThreads === 'function' &&
            typeof harness.deleteThread === 'function'
        );
    }

    // DISPLAY LANE (C1) — the conversation's CURRENT display lane, the number the recorder
    // stamps onto an event at the moment it is stored (../server/protocol.ts
    // `SessionTurnEvent.lane`, and `SessionTurn.lane` for the lane a turn STARTED on).
    //
    // Always 0 (never `undefined`) so every caller has one canonical "no lane" value, and
    // 0 is what `ContextBlock.lane` / `SessionTurnEvent.lane` omit rather than write.
    //
    // WHY A READ, NOT A CACHED COPY: the recorder calls this per event. A plugin
    // (../plugins/context-compaction.plugin.ts, summarize mode) bumps the lane in the
    // MIDDLE of a run, and the increment must show up on the very next recorded frame —
    // that is the whole point of the feature, because one turn's context bar is what has
    // to paint the pre- and post-compaction segments as two stacked rows. A value read
    // once at turn start would put the boundary in the NEXT turn's bar and no bar would
    // ever show two rows.
    //
    // A non-integer/negative value is treated as "no lane" rather than trusted: a
    // hand-restored document must not put an unsortable number in front of a renderer.
    //
    // WORKER MODE IS NOT PROVEN TO REACH THIS READ. The value lives on the harness record, and
    // the only writer is a plugin call (`setContextLane`, ../harness.ts), which mutates the
    // harness instance that host runs on. `setContextLane` appears nowhere under
    // ../server/workers, and that subsystem's op set carries no lane key (`thread:status` moves
    // `status` alone, guarded by a status+label digest — ./workers/lane-commit.ts:349), so a
    // bump raised on the lane side has no route back to the record read here and the bar stays
    // one row. The lane tests all run the default `inline` engine (../config.ts), so this is an
    // untested deployment shape, not a verified one — see 0017 (../docs/issues/) for the
    // port-side resync of the same field.
    //
    // 0018 ITEM 1 (2026-11-11): the gap is now PUBLISHED where an operator meets the switch —
    // one `LIMITATION (display lane, not routed)` line in the worker-mode capability notes
    // (./workers/capability.ts `WORKER_MODE_NOTES`, pinned verbatim in ./workers/
    // capability.test.ts). It is a NOTE, not a refusal: worker mode still runs the session and
    // the compaction itself, and only the bar's boundary is lost, so a preset stays supported.
    // The real fix stays open, and it is a cross-layer one rather than a worker-side one: the
    // lane commit needs its own op whose authority replay writes the lane on the canonical
    // harness, which means a lane-shaped write seam on the harness handle next to
    // `setThreadStatus` (../harness.ts + its `Harness` contract in ../types/index.ts). Adding
    // the op alone would fold into the coordinator's view without ever moving the number read
    // below, and reading it from the worker's own replica is rejected — two sources for one
    // number is how a bar starts lying.
    private contextLaneOf(session: Session, threadId: string | undefined): number {
        if (threadId === undefined || !this.threadsSupported(session)) return 0;

        const lane = session.harness.thread(threadId)?.contextLane;

        return typeof lane === 'number' && Number.isInteger(lane) && lane > 0 ? lane : 0;
    }

    // True while ANY thread lane is executing. Lanes are independent, so this is
    // an aggregate: the legacy/manual paths use it to keep their exclusive
    // semantics while lanes still run concurrently with each other.
    private laneActive(session: Session): boolean {
        for (const lane of session.lanes.values()) {
            if (lane.active !== undefined) return true;
        }

        return false;
    }

    // Every turn accepted but not yet started, across the legacy backlog and every
    // lane. This is what MAX_PENDING_TASKS bounds, so a session cannot accumulate
    // unbounded work by spreading it over threads.
    private pendingCount(session: Session): number {
        let count = session.queue.length;

        for (const lane of session.lanes.values()) count += lane.queue.length;

        return count;
    }

    // The exclusive gate: a legacy streaming run, a manual tool call, or any live
    // thread run. A manual mutation must not interleave with a thread's shared-store
    // writes, so it is refused while a lane is active (the previous session-wide
    // busy rule, widened to threads).
    private exclusive(session: Session): boolean {
        return session.busy || this.laneActive(session);
    }

    // Anything that makes "reset"/"remove-and-ignore" unsafe: a live operation or
    // accepted-but-unstarted work anywhere in the session.
    private busyOrPending(session: Session): boolean {
        return this.exclusive(session) || this.pendingCount(session) > 0;
    }

    private laneOf(session: Session, threadId: string): ThreadLane {
        const existing = session.lanes.get(threadId);
        if (existing !== undefined) return existing;

        const lane: ThreadLane = {
            threadId,
            queue: [],
            pumping: false,
            stopRequested: false
        };

        session.lanes.set(threadId, lane);
        return lane;
    }

    // The recorder to use when a progress callback runs OUTSIDE any run context.
    // `session.sink` covers the legacy/exclusive run; a single active lane covers
    // the common one-thread case. Ambiguity (two lanes, no context) is dropped
    // rather than attributed to the wrong turn.
    private fallbackRecorder(session: Session): ((event: HarnessEvent) => Promise<void>) | undefined {
        if (session.sink !== undefined) return session.sink;

        let found: ((event: HarnessEvent) => Promise<void>) | undefined;
        let count = 0;

        for (const lane of session.lanes.values()) {
            if (lane.sink === undefined) continue;
            found = lane.sink;
            count += 1;
        }

        return count === 1 ? found : undefined;
    }

    // Registry mutations happen in ./harnesses/registry.ts, outside the store, so
    // the dispatcher calls this after a successful create/patch. It must persist
    // before the HTTP result: a harness the next restart forgets is a lie. With no
    // database root it is a no-op (the previous in-memory behaviour).
    //
    // A caller that needs "the mutation is real only if it is durable" uses
    // `mutateRegistry` below instead; this stays for a host that mutates the
    // registry itself and commits afterwards.
    // D4 (worker IO): ASYNC because the write is durable BEFORE the response. Inline this
    // still returns after the synchronous rename; with an IO client it resolves on the
    // worker's receipt for THIS document (./workers/io-client.ts, contract 1). A caller that
    // drops the await cannot claim the mutation survived a restart.
    async persistRegistry(): Promise<void> {
        // T27: a registry commit is also a SESSION-document commit — `databaseRecord` writes
        // every session's `core` into the same file — so the snapshots it persists have to
        // describe the harnesses as they now are. Before this, a REST tool write
        // (`PATCH/DELETE /sessions/{id}/tools/{name}`, a registration, a `toolManage`
        // enable/disable/remove) mutated the live harness and committed a document whose `core`
        // was whatever the run-boundary observer had last captured, because the registration
        // kernel reports through its own result rather than through `stateChange`. The route
        // worked around that by taking a throwaway snapshot for its receipt, which left the
        // PERSISTED document behind: a restart came back with the pre-write core, and
        // `GET /sessions/{id}` disagreed with the response it had just produced.
        //
        // The refresh is here, in the store's own durable-commit boundary, so no dispatcher can
        // forget it. Sessions with live work are SKIPPED: their `core` is maintained at
        // mutation boundaries by the observer, and snapshotting mid-run here would attribute a
        // half-finished turn's partial state to a registry edit that has nothing to do with it.
        this.refreshIdleCores();

        await this.persistOrThrow();
    }

    // Rewind-proof core refresh: one snapshot per idle session, best-effort. A snapshot that
    // throws (a harness in a state its own snapshot refuses) leaves that session's last good
    // `core` in place rather than failing a registry write for an unrelated session.
    private refreshIdleCores(): void {
        for (const session of this.sessions.values()) {
            if (session.busy || this.laneActive(session)) continue;

            try {
                session.core = session.harness.snapshot();
            } catch {
                // The previous snapshot stays committed; the run-boundary observer is still the
                // owner of this session's state, and a later boundary refreshes it.
            }
        }
    }

    // T5: run a registry mutation (create / patch / DELETE) and commit it as ONE
    // unit. The registry is in-memory and the document is what a restart rebuilds,
    // so a failed write must not leave the mutation applied: that is a catalogue
    // whose next start disagrees with the answer the client just got.
    //
    // The rollback restores the entries AND their listing order AND the deleted
    // built-in tombstones (T5), because `snapshot()` captured all three. It is
    // safe as a wholesale replace because the dispatcher reads the request body
    // BEFORE the mutation and the commit is synchronous, so no other request can
    // have touched the registry in between.
    //
    // Failure is honest: the caller's mutation result is never returned. A write
    // failure throws the 500 from `persistOrThrow` (and a post-shutdown write throws
    // its 503), after the registry is back exactly as it was.
    // D4 (worker IO): ASYNC because the write is durable BEFORE the response. Inline this
    // still returns after the synchronous rename; with an IO client it resolves on the
    // worker's receipt for THIS document (./workers/io-client.ts, contract 1). A caller that
    // drops the await cannot claim the mutation survived a restart.
    //
    // The rollback still compensates exactly once: `mutate()` is synchronous and ONLY the
    // commit is awaited, so a failed write restores the captured snapshot before the
    // rejection reaches the caller.
    async mutateRegistry<T>(mutate: () => T): Promise<T> {
        // In-memory store: nothing to commit, nothing to roll back.
        if (this.persistence === undefined) return mutate();

        const captured = this.registry.snapshot();

        let result: T;

        try {
            result = mutate();
            await this.persistOrThrow();
        } catch (error) {
            // A HarnessRegistryError from `mutate` itself lands here too; that
            // mutation never touched the registry, so restoring the snapshot is a
            // no-op and one path covers both failures.
            this.registry.restore(captured);
            throw error;
        }

        return result;
    }

    // T6: OWNER-BASED KNOWLEDGE CLEANUP, the second half of a harness deletion.
    //
    // WHAT IT DOES: removes every article whose persisted `harness` field is exactly `harness`
    // from the deployment's SHARED knowledge base, through the engine's own `remove` operation.
    // That is deliberate and load-bearing:
    //   - the shared engine (./runtime.ts, one per database root) is NOT reset, and the
    //     `<databaseRoot>/harness/knowledge/` directory is NOT deleted — other harnesses,
    //     unowned articles, and every Storyline-tagged record live in the same store;
    //   - `remove` fires the normal store notification, so the file subscriber erases each
    //     article's file and rewrites `index.json` last. A hand-rolled rmSync would bypass the
    //     index and leave the accelerator describing files that no longer exist.
    //
    // ORDER IS THE CALLER'S CONTRACT. `DELETE /harnesses/{name}` calls this AFTER the registry
    // mutation is durably committed, so a 409 ownership refusal or a failed harness-document
    // write leaves every article untouched. There is NO cross-store transaction: if this method
    // throws after that commit, the harness is already gone and the caller must report the
    // partial outcome instead of inventing a rollback (server/api.ts does exactly that).
    //
    // DURABILITY: `flush` is the contract's durability signal (`HarnessKnowledge`); when the
    // seam carries one it is awaited so a 200 does not precede the erased files. A store whose
    // flush reports a per-file `failure` resolved rather than rejected (the file layer keeps the
    // work dirty for its next pass), so that report is checked and surfaced as an error here —
    // otherwise a successful HTTP answer would claim a cleanup that never reached disk.
    //
    // ATTRIBUTION NUANCE: `flush()` is STORE-WIDE. Its `failure` may belong to any dirty write
    // in the shared base — including one that predates this cleanup — not necessarily to one of
    // the removals above. It is still surfaced (the caller must not claim durability while the
    // store reports a failure), but the message says "the store's flush reported a failure",
    // never "this article's erase failed". This method adds no per-article commit API.
    //
    // Returns the ids it removed, in the engine's projection order (newest change first). An
    // empty list — including "no knowledge seam at all" — is a real answer: nothing was owned.
    async removeKnowledgeOwnedBy(harness: string): Promise<string[]> {
        const knowledge = this.knowledgeOf();

        if (knowledge === undefined) return [];

        // A store-shaped seam carries its engine; a bare engine IS the engine. The same shape
        // discriminator the knowledge tool uses (../tools/runtime/knowledge.tool.ts), so the two
        // cannot disagree about what a seam is.
        const engine: KnowledgeEngine = 'engine' in knowledge ? knowledge.engine : knowledge;

        // `articles()` is the summary projection, so this scan pays for metadata only. `harness`
        // is an exact string compare on purpose: canonical direct names are the only deletable
        // identities, and an article with no owner (undefined) never matches.
        const owned = engine
            .articles()
            .filter((article) => article.harness === harness)
            .map((article) => article.id);

        if (owned.length === 0) return [];

        for (const id of owned) {
            // No `expects` token: this is a host-side removal of an article nobody is editing
            // (a harness with a live session cannot reach this path — the deletion guard
            // refuses it first). A refusal here is a real error and propagates.
            engine.execute({ verb: 'remove', id });
        }

        const flush = (knowledge as HarnessKnowledgeStore).flush;

        if (typeof flush === 'function') {
            const report = (await flush()) as { failure?: string } | undefined;

            if (report?.failure !== undefined) {
                throw new Error(
                    `Knowledge articles owned by harness "${harness}" were removed from the engine, but the shared knowledge store's flush reported a failure (it may concern any pending knowledge write, not only this cleanup): ${report.failure}`
                );
            }
        }

        return owned;
    }

    // -----------------------------------------------------------------------
    // R3b: durable database (read: constructor; write: every mutation)
    // -----------------------------------------------------------------------

    // One session as stored. The live preset is projected WITHOUT its factory; the
    // frozen descriptor is stored verbatim so a later registry PATCH cannot change
    // what an old session reports; `settings` omits the API key on purpose.
    private sessionRecord(session: Session): HarnessSessionRecord {
        return {
            id: session.id,
            harness: session.preset.name,
            preset: presetToRecord(session.preset),
            definition: copyDescriptor(session.definition),
            settings: {
                baseURL: session.settings.baseURL,
                model: session.settings.model,
                // F1: the per-provider ceiling is written only when this session actually has
                // one, so an untouched session keeps its exact `{baseURL, model}` record shape.
                // It is durable because it is a provider fact the session was created with:
                // without it, a restart would fall back to the deployment default and the
                // conversation would auto-resume at a different rate than configured.
                ...(session.settings.networkResumeLimit === undefined
                    ? {}
                    : { networkResumeLimit: session.settings.networkResumeLimit })
            },
            // T16: written only when the session actually has a title, so a document for an
            // untouched session keeps its pre-T16 shape byte for byte.
            ...(session.title === undefined ? {} : { title: session.title }),
            // T27: the session-scoped binding list, written only when there is one (same
            // additive rule as the title). Detached copy: the document handed to the writer is
            // never the live array.
            ...(session.sessionAgents.length === 0 ? {} : { sessionAgents: [...session.sessionAgents] }),
            status: session.status,
            createdAt: session.createdAt,
            updatedAt: session.updatedAt,
            ...(session.lastError === undefined ? {} : { lastError: session.lastError }),
            // T22 F3: the ONE document-build caller. Events are shared by reference
            // because this record is only ever serialized (see `copyTurn.shareEvents`);
            // every other `copyTurns` call hands its result to a client and keeps the
            // deep copy, so the wire shape is untouched.
            turns: copyTurns(session.turns, true),
            // Queue entries must be the same turns; ids keep the document compact
            // and let the loader re-link them to the (already copied) turns. F1:
            // EVERY pending turn is included — the legacy queue and each lane's
            // backlog — ordered by turn index so a restart restores the same paused
            // work (and its thread association).
            queue: [...session.queue, ...[...session.lanes.values()].flatMap((lane) => lane.queue)]
                .sort((left, right) => left.index - right.index)
                .map((turn) => turn.id),
            // R1-R6: the index high-water mark and the label/invocation joins.
            // Recorded only when they carry information, so a session that never
            // opened a host thread keeps the pre-thread document shape.
            ...(session.turnSequence === 0 ? {} : { threadSequence: session.turnSequence }),
            ...(session.labelSeeds.size === 0
                ? {}
                : { labelSeeds: Object.fromEntries([...session.labelSeeds].map(([id, seed]) => [id, { ...seed }])) }),
            ...(session.labelHighWater.size === 0
                ? {}
                : { labelHighWater: Object.fromEntries([...session.labelHighWater]) }),
            ...(session.threadLabels.size === 0 ? {} : { threadLabels: Object.fromEntries([...session.threadLabels]) }),
            ...(session.threadLabelHighWater.size === 0
                ? {}
                : { threadLabelHighWater: Object.fromEntries([...session.threadLabelHighWater]) }),
            // F1: the auto-recovery streaks, written only while a conversation is actually in a
            // streak (entries at 0 are pruned at the point of change, so the map is otherwise
            // empty and the key absent — a healthy session's document keeps its exact shape).
            ...(session.networkFailures.size === 0
                ? {}
                : { networkFailures: Object.fromEntries([...session.networkFailures]) }),
            // F4: the abandoned attempts, keyed by turn id, written only when there is one. The
            // arrays are detached per entry so the document handed to the writer is never the
            // live map's own objects.
            ...(session.rollbacks.size === 0
                ? {}
                : {
                      turnRollbacks: Object.fromEntries(
                          [...session.rollbacks].map(([turnId, entries]) => [
                              turnId,
                              entries.map((entry) => ({ ...entry }))
                          ])
                      )
                  }),
            ...(session.turnInvocations.size === 0
                ? {}
                : { turnInvocations: Object.fromEntries(session.turnInvocations) }),
            // T9/T10: written only when a turn actually recorded a source, so a session
            // that never ran keeps its exact pre-T10 document shape. Detached per entry:
            // the document handed to the writer is never the live map.
            ...(session.turnInstructionSources.size === 0
                ? {}
                : {
                      turnInstructionSources: Object.fromEntries(
                          [...session.turnInstructionSources].map(([turnId, sources]) => [
                              turnId,
                              sources.map((source) => ({
                                  agent: source.agent,
                                  instructions: [...source.instructions],
                                  ...(source.at === undefined ? {} : { at: source.at })
                              }))
                          ])
                      )
                  }),
            ...(session.invocationThreads.size === 0
                ? {}
                : { invocationThreads: Object.fromEntries(session.invocationThreads) }),
            // C4: the raw unreadable transcripts. Written only when present, so a
            // session that never had a broken thread keeps its exact pre-C4
            // document shape. Keyed by thread id; values keep `messages` verbatim.
            ...(session.invalidThreads.size === 0
                ? {}
                : {
                      invalidThreads: Object.fromEntries(
                          [...session.invalidThreads].sort(([left], [right]) => left.localeCompare(right))
                      )
                  }),
            // T1.5 last mile: the plugin-diagnostic journal, written only when it is non-empty,
            // so a healthy session's `session.json` shard keeps its pre-T4 shape exactly like the
            // `invalidThreads` block above. Durable because a restart does not change the fact
            // that a plugin HAS been failing — that is the sentence an operator needs after one.
            ...(session.pluginDiagnostics.length === 0 ? {} : { pluginDiagnostics: this.pluginDiagnosticsOf(session) }),
            // R4 (durability, and the ONLY record of a session's own plugin settings): the
            // SESSION's override map, written only when this session has changed anything, so a
            // session nobody configured keeps its exact pre-R4 `session.json` shape — the same
            // omit-when-empty rule the document-level `pluginSettings` block follows in
            // `databaseRecord` below, and the reason no database version bump is needed. It is
            // also what lets the incremental writer skip this shard at all: an omitted key keeps
            // the bytes identical, and a byte-identical shard is not opened
            // (./persistence.ts:2839-2855).
            //
            // A restore reads THIS and never the process store, which is what makes a
            // per-session edit survive a restart. An absent field therefore means "this session
            // has never edited a plugin setting", and restores at the declared defaults rather
            // than at whatever the template happens to say TODAY — a template edit made after
            // this session was created must not reach it, in either direction.
            ...(() => {
                const pluginSettings = session.plugins.snapshot();

                return Object.keys(pluginSettings).length === 0 ? {} : { pluginSettings };
            })(),
            // The last committed snapshot. During an active run this is the latest
            // mutation boundary the observer captured (a completed tool's store
            // writes and tool-result message together), plus the event log above.
            //
            // R2: written through the retention ledger and then `capThreadRecords` — the ledger is
            // what puts the soft-delete marker back on rows whose copy the runtime re-derived without
            // it, and the cap is the one row loss the retention rule allows (a document over
            // ./core/snapshot.ts's thread cap cannot be restored at all), and it can only ever cost
            // inactive rows. The two are sequenced deliberately: stamp first, then bound, so the
            // bound sees the marked rows it is allowed to retire.
            core: (() => {
                const marked = this.applyInactiveLedger(session, session.core);
                const capped = this.capThreadRecords(marked);

                // F3/S4 (2026-11-25): the write side of the SAME one-authority reconciliation
                // `ensureThreadLabels` performs for reads. Without it a row the runtime handle
                // cannot reach (a soft-deleted row `harness.thread()` refuses) is re-snapshotted
                // with its retired name on every following write, and the persisted document —
                // the copy `harness.restore()` re-seeds the records from after a restart — keeps
                // disagreeing with the map forever. Runs BEFORE the early return below, so the
                // capped and the uncapped path are both covered.
                this.reconcileThreadLabelRecords(session, capped);

                if (capped === marked) return capped;

                // The cap retired rows, so their ledger entries go with them. Without this the
                // pruned ids would be re-appended from the ledger on every following write and the
                // document could never come back under the bound. A row that left for any OTHER
                // reason is dropped on the same rule: the store no longer holds it, so there is no
                // transcript to retain and no point rewriting a marker for it forever.
                const kept = new Set((capped.threads ?? []).map((thread) => thread.id));

                for (const retiredId of [...session.inactiveThreads.keys()]) {
                    if (!kept.has(retiredId)) session.inactiveThreads.delete(retiredId);
                }

                return capped;
            })(),
            // Per-agent models are recorded OUTSIDE the core snapshot so a model
            // PATCH is durable even if it lands between snapshot boundaries.
            agentModels: Object.fromEntries(
                Object.entries(session.harness.agents).map(([name, brain]) => [name, brain.model()])
            )
        };
    }

    // `overrides` replaces one session's projected record, which is how a
    // destructive mutation (thread deletion) can be made DURABLE before the live
    // harness is touched: a failed write leaves both memory and disk untouched.
    private databaseRecord(overrides?: ReadonlyMap<string, HarnessSessionRecord>): HarnessDatabase {
        const deletedBuiltins = this.registry.deletedBuiltins();

        return {
            version: HARNESS_DATABASE_VERSION,
            savedAt: Date.now(),
            registry: this.registry.list().map(presetToRecord),
            // T5: the deleted built-in tombstones, written only when there are any
            // (a document without the field is exactly the pre-T5 shape, and a
            // re-created built-in clears its tombstone so the field disappears
            // again). This is the ONLY way a deletion of a shipped default survives:
            // the row is simply missing from `registry`, and a fresh registry seeds
            // itself from the shipped templates.
            ...(deletedBuiltins.length === 0 ? {} : { deleted: [...deletedBuiltins] }),
            // T16: the operator's global defaults, written only once they have been changed, so a
            // document from a deployment that never touched `/config` keeps its exact shape.
            ...(this.global === undefined ? {} : { globalSettings: { ...this.global } }),
            // T5 (R2/R3): the operator's per-plugin setting OVERRIDES for the PROCESS/TEMPLATE
            // scope, written only once any exist (a deployment that never opened the Plugins
            // pane keeps its exact previous document). The store returns catalogue-ordered,
            // defaults-free maps, so this is a delta and not a copy of anything the shipped
            // plugin metadata already declares.
            //
            // R4 did NOT change this block or the two global routes that read it: it is the
            // seed for the next session, and a session's own values live in that session's
            // record (`sessionRecord.pluginSettings`), never here.
            ...(() => {
                const pluginSettings = this.plugins.snapshot();

                return Object.keys(pluginSettings).length === 0 ? {} : { pluginSettings };
            })(),
            // R3: the global tool deny list, written only once ANY tool has been switched
            // off (a deployment that never opened the Tools pane keeps its exact previous
            // document). The store answers with `{}` when the set is empty, so the same
            // omit-when-empty rule the plugin block above uses applies here.
            ...(() => {
                const toolSettings = this.tools.snapshot();

                return Object.keys(toolSettings).length === 0 ? {} : { toolSettings };
            })(),
            sessions: [...this.sessions.values()].map(
                (session) => overrides?.get(session.id) ?? this.sessionRecord(session)
            )
        };
    }

    // Structural mutations use this: the caller's result is only returned after the
    // document (including this mutation) is durable. Failure becomes a 500 with the
    // underlying message; each caller rolls back what it can.
    //
    // Post-shutdown it refuses instead of writing: the in-memory map was cleared by
    // dispose(), so the document this method would build no longer describes the
    // store, and saving it would destroy the graceful shutdown document. A 503 is
    // the honest answer to a request that raced the shutdown (the caller's rollback
    // then leaves in-memory state exactly as it found it).
    // D4: this method is ASYNC, and that is the whole cost of "durable before the response"
    // in worker mode. Inline it still writes synchronously (the syscall is the commit, exactly
    // as it always was); with an IO client the document is cloned to the thread and the
    // promise resolves only after the worker's own `rename` receipt. A caller that cannot
    // await may NOT claim durability - which is why every strict call site awaits and the
    // synchronous observers use `persistBestEffort`/`checkpoint` instead.
    //
    // `commit.fenceSessions` is the TERMINAL commit shape: the journal tail of those sessions
    // is fsynced ahead of the document that lists those events (`io.commitCheckpoint`, whose
    // queue order is what makes the fence precede the rename). Inline ignores it - the inline
    // path never fsynced here, and a worker-mode fence is strictly stronger than inline, never
    // weaker. Omitting it is byte-for-byte parity in both modes.
    private async persistOrThrow(
        overrides?: ReadonlyMap<string, HarnessSessionRecord>,
        commit?: { fenceSessions?: readonly string[] }
    ): Promise<void> {
        if (this.persistence === undefined) return;

        if (this.shuttingDown) {
            throw new SessionError(503, 'The harness database is closed; nothing was saved.');
        }

        // Built on THIS thread either way: the coordinator owns the state, so it owns the
        // record. What moves off-thread is the stringify and the syscalls.
        const record = this.databaseRecord(overrides);
        // The instant this document's CONTENT is true. The checkpoint gate is stamped from
        // this value, not from `Date.now()` after the await, so a strict save can only ever
        // suppress a best-effort checkpoint whose window is measured from the state the
        // file actually describes (worker mode spends real time between the two).
        const committedAt = Date.now();
        const fences = commit?.fenceSessions;

        try {
            if (this.io === undefined) this.persistence.save(record);
            else if (fences === undefined || fences.length === 0) await this.io.saveCheckpoint(record);
            else await this.io.commitCheckpoint({ document: record, fenceSessions: fences });

            this.lastPersistenceError = undefined;

            // T22 F1: a strict commit wrote the WHOLE document — every session, every field —
            // so an immediately-following best-effort rewrite of the same state is pure cost.
            // Stamping the per-session gate here is what removes the measured turn-start
            // duplicate (the strict save at `executeTurn` and the best-effort commit ~1 ms
            // later were two full rewrites of the same logical change). It costs nothing in
            // durability: the file on disk is at least as fresh as any checkpoint this
            // suppresses. Only a SUCCESSFUL commit stamps, and the journal append is
            // untouched (./journal.ts), so per-event durability is unchanged.
            //
            // T25: the stamp also retires a pending TRAILING write. `checkpointArmedAt` is the
            // instant that write's state became true; when that is at or before `committedAt`
            // (the instant this document's content is true, taken right after the record was
            // built) the file already describes it, so the flush would be a redundant
            // full-document rewrite — measured ~800 ms on the live 110 MB document — paid up
            // to one interval after every strict commit. A flush armed later than that can
            // only describe a change made during the `await` (worker mode), so it stays pending.
            for (const live of this.sessions.values()) {
                live.checkpointAt = committedAt;

                if (live.checkpointArmedAt !== undefined && live.checkpointArmedAt <= committedAt) {
                    this.clearCheckpointTimer(live);
                }
            }
        } catch (error) {
            // The message parity is deliberate: `io.saveCheckpoint` rejects with the exact
            // text `persistence.save` throws (./workers/io-protocol.ts `ioErrorReportOf`), so
            // a 500 body reads identically in both modes.
            this.notePersistenceError(error);
            throw new SessionError(500, `Could not save the harness database: ${messageOf(error)}`);
        }
    }

    // Background transitions use this: a completed run is no longer allowed to
    // change its outcome because the disk is full, but the failure is recorded and
    // reported so it cannot vanish silently.
    //
    // Suppressed while shutting down (P1-B). The aborted run settles only AFTER
    // dispose() cleared the session map, so its terminal save would otherwise
    // rewrite the file with `sessions: []` and lose every session it just
    // committed. Background work may legitimately race a shutdown; it may never
    // overwrite the shutdown document.
    //
    // It STAYS SYNCHRONOUS, in both modes: this is the body of a synchronous core
    // observer (noteStateChange) and of the interval checkpoint, and neither may block.
    // In worker mode the call therefore claims ORDER, not durability - the newest document
    // replaces the pending slot (one commit per burst), and the rename happens later on the
    // worker. Anything that must be durable before a response uses `persistOrThrow`.
    private persistBestEffort(): void {
        if (this.persistence === undefined) return;

        if (this.shuttingDown) return;

        if (this.io !== undefined) {
            this.io.queueCheckpointSave(this.databaseRecord());

            // The worker-mode twin of `persistence.lastWriteError`: what the LAST SETTLED
            // commit says. It can lag this just-queued document by one commit - the honest
            // difference from inline, and the reason a queued failure is reported rather than
            // thrown (`onCheckpointError` covers the case where it settles while nobody is
            // looking).
            this.lastPersistenceError = this.io.lastError();

            return;
        }

        try {
            this.persistence.save(this.databaseRecord());
            this.lastPersistenceError = undefined;
        } catch (error) {
            this.notePersistenceError(error);
        }
    }

    private notePersistenceError(value: unknown): void {
        const error = value instanceof Error ? value : new Error(messageOf(value));
        this.lastPersistenceError = error.message;

        if (this.onPersistenceError !== undefined) {
            try {
                this.onPersistenceError(error);
            } catch {
                // An error reporter must never turn a save failure into a crash.
            }

            return;
        }

        // Default observability: the core observer swallows our callback's throws,
        // so stderr is the only always-on channel. Callers/tests can inject
        // `onPersistenceError` instead and stay quiet.
        console.error(`[harness] failed to persist the harness database: ${error.message}`);
    }

    // The journal as a REPORTABLE list: copied, oldest first, `data` detached so a snapshot or
    // resource consumer cannot mutate what the session stores (the compaction pass hands over an
    // array of withheld units, and `store.get()` hands that to a caller). `structuredClone` is
    // the same transfer rule the lane protocol uses; a value that cannot be cloned is kept by
    // reference rather than dropping the entry — an un-clonable payload is a reason to keep the
    // text, not to lose the fact that the plugin reported something.
    private pluginDiagnosticsOf(session: Session): SessionPluginDiagnostic[] {
        return session.pluginDiagnostics.map((entry) => ({
            ...entry,
            ...(entry.data === undefined
                ? {}
                : {
                      data: (() => {
                          try {
                              return structuredClone(entry.data) as Record<string, unknown>;
                          } catch {
                              return entry.data;
                          }
                      })()
                  })
        }));
    }

    // -----------------------------------------------------------------------
    // T1.5 (last mile): the plugin-diagnostic sink
    // -----------------------------------------------------------------------

    // The kinds that ALSO go to the server log. A `policy` report is deliberately NOT one of
    // them: that is a plugin saying what it DECIDED (the shipped compactor names the units it
    // withheld), which is information an operator reads on the session when they want it, not a
    // problem to print on every turn. The three framework kinds are the "a plugin is broken"
    // signal this whole channel exists for, so they are the ones worth stderr.
    private static readonly LOGGED_DIAGNOSTIC_KINDS: ReadonlySet<HarnessDiagnosticEvent['kind']> = new Set([
        'handler-threw',
        'handler-timed-out',
        'invalid-decision'
    ]);

    // The sink handed to every harness this store builds (`buildHarness`). Two jobs, in this
    // order:
    //
    //   1. JOURNAL it on the session — bounded, durable, and projected onto the snapshot and the
    //      `GET /sessions/{id}` resource, which is the observable surface a broken plugin was
    //      missing. Copied, never aliased: the event object belongs to the framework, and a
    //      consumer of the journal must not be able to write through it into the next report.
    //   2. LOG the failure kinds (see `LOGGED_DIAGNOSTIC_KINDS`) so an operator tailing stderr
    //      sees the same thing, with the plugin NAMED.
    //
    // What it does NOT do: schedule a save. The journal rides the NEXT state-change save, exactly
    // like `session.invalidThreads` does, because a diagnostic is an observation rather than a
    // transition — and letting a chatty or failing plugin drive the whole-document save rate would
    // undo the coalescing rule the persistence layer was built around
    // (docs/tasks/2026-11-09-context-inclusion-followups.md F6/T4).
    //
    // It can never fail a run in either direction (the framework's own fail-open rule,
    // src/plugin/hooks.ts rule 2): the harness already swallows a throw from this callback, and
    // everything below is total — a missing field becomes `''`, an empty message is replaced with
    // a stated placeholder rather than dropped.
    private notePluginDiagnostic(session: Session | undefined, event: HarnessDiagnosticEvent): void {
        const owner = typeof event.owner === 'string' ? event.owner : '';
        const message =
            typeof event.message === 'string' && event.message.trim().length > 0 ? event.message : 'no message';
        const diagnostic: SessionPluginDiagnostic = {
            at: Date.now(),
            kind: event.kind,
            owner,
            // Absent stays absent: a `policy` report is not tied to one hook, and inventing an
            // `event` for it would claim a failure that did not happen.
            ...(typeof event.event === 'string' ? { event: event.event } : {}),
            message,
            ...(event.data === undefined ? {} : { data: event.data })
        };

        if (session !== undefined) {
            session.pluginDiagnostics.push(diagnostic);

            // Bounded, oldest first: the newest entries are the ones that explain a live problem,
            // and a plugin that fails every turn must not grow the session record without limit.
            if (session.pluginDiagnostics.length > PLUGIN_DIAGNOSTIC_LIMIT) {
                session.pluginDiagnostics.splice(0, session.pluginDiagnostics.length - PLUGIN_DIAGNOSTIC_LIMIT);
            }
        }

        if (!SessionStore.LOGGED_DIAGNOSTIC_KINDS.has(diagnostic.kind)) return;

        const line = `[harness] plugin diagnostic${session === undefined ? '' : ` on session ${session.id}`}: ${owner || '(no owner)'} — ${diagnostic.event ?? 'no event'} ${diagnostic.kind}: ${message}`;

        if (this.onPluginDiagnostic === undefined) {
            console.error(line);
            return;
        }

        try {
            this.onPluginDiagnostic(diagnostic);
        } catch {
            // An injected reporter that throws must not become the failure it was reporting.
        }
    }

    // Core state-change observer (attached at construction). Core fires it AFTER a
    // mutation is committed and permits a synchronous snapshot even while the run
    // is active (T16), so this captures a completed tool's store writes together
    // with its tool-result message — exactly the point where an interrupted turn
    // must not lose work. A snapshot failure (defensive: a future core restriction)
    // keeps the previous committed state, records the reason where possible and
    // still attempts the save. Exceptions never escape into the core, which
    // swallows them anyway; write failures go through notePersistenceError so they
    // stay observable.
    private noteStateChange(session: Session, _event: HarnessStateChangeEvent): void {
        // A disposed session and a closing store are both dead ends: taking the
        // snapshot would be wasted work and the save must not happen at all (the
        // map no longer contains it, so the document would be a lie).
        if (this.loading || session.disposed || this.shuttingDown) return;

        try {
            session.core = session.harness.snapshot();
        } catch (error) {
            // Only reachable if a future core refuses a boundary snapshot. Keep the
            // last committed state and surface the failure; the turn is restored as
            // interrupted rather than replayed.
            this.lastPersistenceError = `Could not capture harness state: ${messageOf(error)}`;
        }

        // T22 F1: through the checkpoint gate, not straight at the writer. A settled tool
        // call fires this observer twice (`tool_execute`, then the `agent_message`
        // tool-result commit), and each call used to rewrite the whole `state.json`
        // synchronously: measured 2 writes per settled tool call, 816 ms each on the live
        // 110 MB document — about 36 % of a long run's wall clock. `checkpoint()` calls the
        // SAME `persistBestEffort()` body, so the document build, the atomic staging file,
        // the fsync and the rename are identical; only the FREQUENCY changes, and it becomes
        // the same 2 s interval the recorder already uses (see `VIEW_CHECKPOINT_INTERVAL_MS`
        // for the durability trade-off this accepts).
        this.checkpoint(session);
    }

    // C4: validate every HOST thread transcript in a persisted snapshot and
    // neutralise the unreadable ones. Pure apart from the deliberate in-place
    // replacement, and it must run BEFORE `harness.restore()` (which validates the
    // whole document and refuses it atomically).
    //
    // Returns the threads that failed, keyed by id, with the raw value exactly as
    // stored. A thread with no addressable `id` is left untouched: only
    // `readHarnessSnapshot` can explain that corruption, and the session drop path
    // already reports it, so guessing here would hide the real reason.
    private tolerateThreadTranscripts(core: HarnessSnapshot): Map<string, HarnessInvalidThreadRecord> {
        const invalid = new Map<string, HarnessInvalidThreadRecord>();

        // `core` comes straight off disk, so every field here is `unknown` in
        // practice even though the record type claims a snapshot. Only `threads` is
        // inspected; anything structurally wrong elsewhere is restore's business.
        const threads = core.threads as unknown as
            | { id?: unknown; agent?: unknown; label?: unknown; messages?: unknown }[]
            | undefined;

        if (!Array.isArray(threads)) return invalid;

        for (const thread of threads) {
            if (thread === null || typeof thread !== 'object') continue;

            const id = typeof thread.id === 'string' ? thread.id : undefined;
            if (id === undefined) continue;

            try {
                // The same reader snapshot()/restore() enforce, so a transcript
                // accepted here cannot be refused later, and the message below is
                // exactly what the editor shows the user.
                readHarnessMessages(thread.messages, `thread "${id}" messages`);
            } catch (error) {
                const reason = messageOf(error);

                invalid.set(id, {
                    error: reason,
                    // Opaque on purpose: this is the user's broken value, and the
                    // editor must show precisely what was stored.
                    messages: thread.messages,
                    ...(typeof thread.label === 'string' ? { label: thread.label } : {}),
                    ...(typeof thread.agent === 'string' ? { agent: thread.agent } : {})
                });

                // Replace, do not delete: the thread must keep existing (with its
                // id, agent, label and turn links) so the roster can still address
                // it and the user can still fix it.
                thread.messages = unreadableTranscript(reason);
            }
        }

        return invalid;
    }

    // C4: reconcile the transcripts that failed validation THIS load
    // (`restored`) with the raw values the document already recorded as unreadable
    // (`persisted`). The result lands in `session.invalidThreads`.
    //
    // A persisted entry is only worth keeping while the thread is STILL unreadable,
    // which after `harness.restore()` means its messages are still one of our
    // placeholders:
    //   - thread gone            → stale (the conversation was deleted; ids are
    //     never reused, so nothing can adopt the orphaned raw value);
    //   - thread repaired by hand → stale (its messages are now valid AND not a
    //     placeholder, so the raw value is no longer what the transcript says);
    //   - thread still a placeholder → KEEP. The placeholder is what makes the
    //     session loadable; the raw value only exists here, and it is what the
    //     operator needs in order to fix the thread.
    //
    // C8-m3: a DEFAULT conversation (`agent:<name>`) has no entry in `core.threads`
    // at all, so its "still a placeholder?" test runs against
    // `core.agents[name].messages` instead (see `defaultTranscriptStillUnreadable`).
    // Without that branch a live PUT of an invalid default transcript was a durable
    // record for exactly one process: the restart dropped the raw value and the
    // placeholder started reading as the conversation's real history.
    //
    // A thread that failed THIS load keeps the freshly captured value (`restored`
    // already holds it): the same broken text was re-read from a live transcript,
    // which is authoritative over an older recording of it.
    private mergeInvalidTranscripts(
        session: Session,
        restored: Map<string, HarnessInvalidThreadRecord>,
        persisted: Record<string, HarnessInvalidThreadRecord> | undefined,
        core: HarnessSnapshot
    ): void {
        if (persisted !== undefined) {
            // Addressable threads of the (already neutralised) snapshot.
            const threads = new Map<string, { messages?: unknown }>();
            const entries = core.threads as unknown as { id?: unknown; messages?: unknown }[] | undefined;

            if (Array.isArray(entries)) {
                for (const entry of entries) {
                    if (entry === null || typeof entry !== 'object') continue;
                    if (typeof entry.id !== 'string') continue;

                    threads.set(entry.id, entry);
                }
            }

            // Agent-keyed DEFAULT conversations (C8-m3), read raw off the same
            // (unvalidated) persisted snapshot the thread list above came from.
            const agents = core.agents as unknown as Record<string, { messages?: unknown }> | undefined;

            for (const [id, entry] of Object.entries(persisted)) {
                if (restored.has(id)) continue;

                const thread = threads.get(id);
                const stillUnreadable =
                    thread === undefined
                        ? defaultTranscriptStillUnreadable(id, agents)
                        : isUnreadablePlaceholder(thread.messages);

                if (!stillUnreadable) continue;

                restored.set(id, entry);
            }
        }

        // Assigned in BOTH cases: a document with no `invalidThreads` field can
        // still carry transcripts that failed THIS load, and those fresh entries
        // are the only record of them.
        session.invalidThreads = restored;
    }

    // TOLERATED prune of stale ENABLED TOOL NAMES (and, since T6, of stale WITHHELD ones), run on
    // the snapshot immediately before `harness.restore` (R1 consequence; the lane replica does the
    // identical thing for its rebuilt copy at ./workers/lane-worker-loop.ts:1391).
    //
    // WHY THIS EXISTS NOW: `create` seeds a brand-new session's enabled set with EVERY
    // switchable name (../types/index.ts `HarnessConfiguration.enableAllTools`), so a
    // persisted `discovery.enabled` list is ~22 names instead of the handful a couple of
    // `toolRequest` rounds used to leave behind. The kernel refuses an enabled name the
    // rebuilt harness does not register:
    //   `Snapshot discovery names "X", which is not registered in this harness.`
    //   (../harness.ts:11611-11617)
    // and the store turns that throw into a PER-SESSION DROP (the load loop at :1731-1737 ->
    // `noteRestoreError`), so one vanished registration — a web-search key removed, so
    // `search` is gone; a plugin unregistered; an app tool edited out of a harness — silently
    // deletes a whole conversation. The hazard pre-dates the seed; the seed makes it the
    // common case, and nothing else on this path prunes.
    //
    // WHY HERE AND NOT IN THE KERNEL: `restore()` stays strict. A snapshot handed to the
    // kernel directly (a host, a lane frame, a test) must still fail loudly for an
    // unregistered name — ./restore-isolation.test.ts pins that semantics — while the STORE
    // is the layer that knows a stale name is not worth losing a conversation over.
    //
    // WHAT IS DROPPED is exactly what this rebuilt harness could never call:
    //   - `harness.isToolSwitchable(name)` is false — the kernel's own "a live, switchable
    //     definition resolves under this name" answer (../types/index.ts:3885), the same
    //     predicate `toolManage enable|disable` refuses with; AND
    //   - the snapshot does not re-register it ITSELF. A tool the session CREATED lives only
    //     in `createdTools`, so it is not in the registry yet at this point, and `restore()`
    //     counts such a name as available (../harness.ts:11609) — dropping it would switch a
    //     session's own runtime tool off after a restart.
    // Everything else keeps its switch state verbatim, so a restore that prunes nothing is
    // byte-identical to the previous behaviour.
    //
    // The snapshot is COPIED rather than mutated: `record.core` is the parsed document and a
    // frame that needed no pruning is restored exactly as it arrived (the lane rule again).
    private pruneStaleEnabledTools(core: HarnessSnapshot, harness: Harness, sessionId: string): HarnessSnapshot {
        // Defensive `??`s: `discovery`/`createdTools` are required by the snapshot TYPE, and
        // `discovery.withheld` is OPTIONAL by design (../types/index.ts:3791), but a
        // hand-edited `session.json` shard reaches here after only the document-level shape check
        // (./persistence.ts `readHarnessSnapshot`), and an absent list means "nothing was
        // enabled" / "nothing was switched off", which is a valid state rather than a corruption
        // to report.
        const enabled = core.discovery?.enabled ?? [];
        const withheld = core.discovery?.withheld ?? [];

        if (enabled.length === 0 && withheld.length === 0) return core;

        const recreated = new Set((core.createdTools ?? []).map((created) => created.name));
        const dropped = new Set(enabled.filter((name) => !recreated.has(name) && !harness.isToolSwitchable(name)));
        // THE WITHHELD PRUNE (T6), the same tolerance one level down: a name the conversation
        // switched off that THIS build no longer registers is dropped silently. It is not worth a
        // diagnostic because it asserts nothing dangerous — "do not show the agents a tool we do
        // not have" is a no-op — and the kernel already filters the list the same way on restore
        // (../harness.ts:11843-11845). What this copy guarantees is the STORE's half: the pruned
        // list is what gets restored AND what the next save writes, so a vanished name cannot
        // ride in every later snapshot. Kept names are exactly the ones the rebuilt harness can
        // hold, and the bar is REGISTRATION, not `isToolSwitchable`: a core declaration (`write`)
        // and the pending-only `toolCancel` have no cap slot, yet their switch is the whole
        // reason `discovery.withheld` exists, so pruning by the cap predicate would throw a core
        // disable away on every restart (./session-reset-toolbox.test.ts pins the consequence
        // through the rows). A name the snapshot re-registers itself (`createdTools`) is kept for
        // the same reason the enabled list keeps it — it is not in the registry yet when this
        // decision runs, and `restore()` puts it there.
        const droppedWithheld = new Set(
            withheld.filter(
                (name) => !recreated.has(name) && (harness.tools as Record<string, unknown>)[name] === undefined
            )
        );

        if (dropped.size === 0 && droppedWithheld.size === 0) return core;

        const kept = enabled.filter((name) => !dropped.has(name));

        // Only the ENABLED prune reports: that one is the case where a committed file claimed a
        // capability this build lost, and `restoreErrors` keeps its "what went wrong" meaning (the
        // pins in ./restore-enabled-tool-prune.test.ts state this line verbatim). A dropped switch
        // is a silent no-op, per the paragraph above.
        if (dropped.size > 0) this.noteToleratedRestore(sessionId, kept.length, [...dropped]);

        return {
            ...core,
            discovery: {
                ...core.discovery,
                enabled: kept,
                // Field-preserving: a document that carried `withheld` keeps carrying it (minus
                // the names this build cannot hold), and one that never did is left exactly as it
                // parsed, so the byte shape of every pre-T6 record is untouched.
                ...(withheld.length === 0 ? {} : { withheld: withheld.filter((name) => !droppedWithheld.has(name)) })
            }
        };
    }

    // Observability for the prune above, on the channel that already reports what a saved
    // document named: the aggregate `restoreErrors` list plus the injected restore reporter
    // (stderr when the host injected none) — the same reporter-or-stderr convention as
    // `noteRestoreError` and the plugin-diagnostic path (`notePluginDiagnostic`). It is
    // deliberately NOT a drop: the session survived, so the line STATES that, and a host
    // reading `restoreErrors` still sees its session in `list()`.
    private noteToleratedRestore(sessionId: string, kept: number, dropped: readonly string[]): void {
        const message =
            `Session "${sessionId}" restored with ${kept} enabled tool(s); ` +
            `${dropped.length} name(s) this build does not register were switched off: ${dropped.join(', ')}.`;

        this.restoreFailures.push(message);

        if (this.onRestoreError !== undefined) {
            try {
                this.onRestoreError(new Error(message));
            } catch {
                // Observability only; the restore already succeeded.
            }

            return;
        }

        console.error(`[harness] kept a session whose enabled set named a tool this build lost: ${message}`);
    }

    // Rebuild one session from a validated record. Order matters: the frozen
    // preset decides the harness shape, the harness must be built from it, and only
    // then can the core snapshot be applied (restore validates against the exact
    // agent/registry set before mutating).
    private restoreSession(record: HarnessSessionRecord): void {
        // `HarnessPersistenceError` below prefixes the database file, so the inner
        // message names the SESSION only. Naming the file twice (as `Session "id"
        // in <file>` used to) made the persisted diagnostic unreadable, and this
        // message is now what an operator sees in the server log for a dropped
        // session: `<file>: Session "<id>" could not be restored: <reason>`.
        const location = `Session "${record.id}"`;

        try {
            // Fast path: the registry still has the exactly-matching entry (the
            // common case, including the scripted demo's captured factory). A
            // changed entry falls back to rebuilding from the SESSION's frozen
            // record, which is why a PATCH after creation does not break restart.
            //
            // T5: a name the registry no longer resolves lands in the fallback for the same
            // reason. `current === undefined`, so the frozen record's `template` rebuilds the
            // factory — a 'live'/'flaky' record from its saved team and models, a 'scripted'
            // record from the shipped-template lookup. This remains the recovery path for
            // LEGACY or OUT-OF-BAND removals only: an old document written before the ownership
            // guard, a registry file edited outside this store, or a host that removed a preset
            // before restoring. The HTTP route does NOT create that state any more —
            // `deleteHarness` answers 409 while a live or restored session, or a session removal
            // still in flight, belongs to the harness (`harnessDeletionBlockers`), so a card
            // removed through the API never leaves a session behind. The fallback is a
            // compatibility net, not a licence for the route to cascade or orphan.
            // (An injected factory-less preset is the one case that cannot rebuild without its
            // entry; R6 drops such a session with a named restore error.)
            const current = this.registry.find(record.harness);
            const preset =
                current !== undefined && presetRecordEquals(presetToRecord(current), record.preset)
                    ? current
                    // R-boot: a rebuilt frozen factory must use the SAME toolbox posture as the
                    // registry that owns the catalogue, or a deployment booted with the zero
                    // floor would restore an old session with the shared set it switched off.
                    : presetFromRecord(record.preset, current, this.registry.creationDefaults());

            // No API key is read from disk. mergeSettings re-attaches the server
            // key only when the stored base URL is the configured provider; a
            // foreign endpoint resumes unauthenticated (by design).
            const settings = mergeSettings(this.defaults, {
                baseURL: record.settings.baseURL,
                model: record.settings.model,
                // F1: the conversation's OWN ceiling travels back with it. The whole reason the
                // setting is durable is that a restart must not change how often this conversation
                // is auto-resumed, and `networkResumeLimitOf` reads the explicit layer first — so
                // dropping the key here would let the deployment variable win on the second boot
                // (an operator's 2 silently becomes the environment's 7, and a dead provider gets
                // five more attempts per streak than configured).
                ...(record.settings.networkResumeLimit === undefined
                    ? {}
                    : { networkResumeLimit: record.settings.networkResumeLimit })
            });

            // T25: explicit arrow, not `map(copyTurn)`. `copyTurn` grew the `shareEvents`
            // document-build mode (T22 F3), and `map` would hand it the array INDEX as that
            // boolean; this restore path is not a document build, so it keeps the historical
            // deep copy of every event (the only sharing caller is `sessionRecord`, which passes
            // `true` to `copyTurns`).
            const turns = record.turns.map((turn) => copyTurn(turn));
            const byId = new Map(turns.map((turn) => [turn.id, turn]));
            const queue: SessionTurn[] = [];

            for (const id of record.queue) {
                const turn = byId.get(id);

                if (turn === undefined || turn.status !== 'queued') {
                    throw new Error(`queue names turn "${id}", which is not a queued turn.`);
                }

                queue.push(turn);
            }

            // Recovery policy: an in-flight turn is INTERRUPTED, never replayed.
            // Its recorded events stay; the turn and session become error rows.
            const restoredAt = Date.now();
            let interrupted = record.status === 'running';

            for (const turn of turns) {
                if (turn.status !== 'running') continue;

                turn.status = 'error';
                turn.updatedAt = restoredAt;
                interrupted = true;
            }

            // F1: EVERY accepted-but-unstarted turn is PRESERVED as 'queued' and
            // paused (the historical backlog policy). After the core restore below
            // each one is placed in its thread's lane, so the next explicit submit
            // to that conversation drains it FIFO — it is never auto-started and its
            // prompt/attachments/thread association are all preserved.

            let session: Session | undefined;

            // R4 — rehydrate THIS session's own plugin settings, from its own record, before
            // the harness is built (the same ordering rule `create` follows: the provider
            // reference the factory captures has to be the session's store).
            //
            // TOLERANT by construction: the seed goes through ./plugins.ts `restore`, which
            // drops a plugin this build no longer ships, a key it no longer declares, and a
            // value whose type has since been tightened — none of which may drop the session
            // (the per-session drop policy in the load loop is for a record that cannot be
            // rebuilt at all, not for one stale override).
            //
            // An ABSENT field is restored as an EMPTY store, deliberately. A pre-R4 document
            // never recorded per-session values, and inventing a fallback to today's process
            // store would move a session that had never been configured the moment someone
            // edited the template and restarted — the exact coupling R4 removes. `?? {}` keeps
            // the rule one-sided: the session's own copy is the only source.
            const plugins = createPluginSettingsStore({
                // T1: THE RESTORE CATALOGUE IS THE DEPLOYMENT'S, NOT THE SHIPPED MANIFEST.
                // A session-scoped plugin row (and its durable `pluginSettings` shard) is
                // validated against the descriptors this process booted with. Without this
                // line, restoreSession fell back to BUILTIN_PLUGIN_DESCRIPTORS and dropped
                // every HOST plugin setting as an unknown key — an operator's selected
                // `chat-preload.source_id` vanished on the first restart even though the
                // session file still carried it. Create-time wiring always passed the
                // descriptors (`copyPluginSettingsStore(this.plugins)` shares them), so this
                // is the missing restore twin, not a new scope rule.
                ...(this.pluginDescriptors === undefined ? {} : { descriptors: this.pluginDescriptors }),
                ...(record.pluginSettings === undefined ? {} : { values: record.pluginSettings })
            });

            // T5: a restored session is checked again, because the registry may have replaced
            // the preset this record rebuilds from with an injected one. A refusal here lands
            // in the per-session restore failure (noteRestoreError), not in a dropped database.
            this.assertWorkerCapable(preset);

            // R1 — the SAME seed posture `create` uses, and for one reason that is easy to miss:
            // the reset re-seam is gated on `HarnessConfiguration.enableAllTools` (src/harness.ts
            // `enableAllSwitchableTools`), and that configuration belongs to THIS process's build.
            // Built unseeded, a restored session's `POST /reset` silently returned an empty
            // toolbox — `create → reset` 22 on, `create → restart → reset` 0 — while the same
            // session reset in its own process returned the full set.
            //
            // WHAT THIS DOES NOT DO (the guarantee that made this path unseeded in the first
            // place): it does not switch anything on for the restored conversation. A few lines
            // below `harness.restore(pruned)` ends by calling `setActiveTools(next.discovery.enabled)`
            // (src/harness.ts `restore`), which CLEARS the set and rebuilds it from the snapshot, so
            // whatever this construction seed enabled is discarded before the session is ever
            // published, and the post-restore `harness.snapshot()` re-captured at the bottom of
            // this method is the committed set — not the seed. A restart therefore still keeps
            // "a restored session keeps exactly the set it committed", including a committed empty
            // set; only an explicit reset starts a new conversation and refills.
            //
            // Pinned by src/server/restore-enabled-tool-prune.test.ts and
            // src/server/session-reset-toolbox.test.ts ("a restart alone never refills…").
            const harness = this.buildHarness(preset, settings, () => session, plugins, {
                enableAllTools: true,
                // F7: THE SAME FOLDER THE SESSION ALREADY OWNS. The id comes from the record
                // (`id: record.id` below), so a download committed before the restart sits in the
                // folder this build points at afterwards — the bytes are found again, and
                // `journal.remove()` still erases them with the session because the path is derived
                // from the id, not remembered. `load()` has already refused any id that is not one
                // safe path segment (../persistence.ts:3196), so the join below cannot be a
                // traversal and the folder it names is inside `sessions/<id>/`.
                downloadsDirectory: this.downloadsDirectoryFor(record.id)
            });

            session = {
                id: record.id,
                preset,
                definition: copyDescriptor(record.definition),
                settings,
                harness,
                status: interrupted ? 'error' : record.status === 'error' ? 'error' : 'idle',
                createdAt: record.createdAt,
                updatedAt: interrupted ? restoredAt : record.updatedAt,
                ...(interrupted
                    ? { lastError: INTERRUPTED_MESSAGE }
                    : record.lastError === undefined
                      ? {}
                      : { lastError: record.lastError }),
                // T16: a saved title survives a restart, so a named conversation is still named
                // when the rail comes back.
                ...(record.title === undefined ? {} : { title: record.title }),
                // T27: the session-scoped binding list. The roster itself is rebuilt from
                // `record.preset`/`record.definition` (both copies carry the added member, which
                // is why `presetFromRecord` below re-creates the team), and this list only marks
                // which of those members the contract reports as `origin: "session"`.
                sessionAgents: record.sessionAgents === undefined ? [] : [...record.sessionAgents],
                busy: false,
                cancelled: false,
                turns,
                queue,
                // R1-R6: lanes are rebuilt lazily; restored turns keep their owning
                // thread id so their history stays groupable.
                lanes: new Map(),
                // Old documents have no high-water mark: derive it from the highest
                // recorded index so a restored session never reuses an index.
                turnSequence:
                    record.threadSequence ?? turns.reduce((highest, turn) => Math.max(highest, turn.index + 1), 0),
                // Seeds/invocation joins are restored for turns that still exist;
                // a stale id (from a hand-edited file) is dropped rather than
                // resurrecting a record nobody can address.
                labelSeeds: new Map(
                    Object.entries(record.labelSeeds ?? {}).filter(([turnId]) =>
                        turns.some((turn) => turn.id === turnId)
                    )
                ),
                // The tombstone high-water is NOT filtered by live turns: its whole
                // purpose is to remember labels whose turns are gone.
                labelHighWater: new Map(Object.entries(record.labelHighWater ?? {})),
                // R8 conversation names: restored verbatim; a pre-R8 document has
                // none and the store derives them deterministically on demand.
                threadLabels: new Map(Object.entries(record.threadLabels ?? {})),
                threadLabelHighWater: new Map(Object.entries(record.threadLabelHighWater ?? {})),
                // F1: the streaks come back EXACTLY as they were committed (the loader already
                // validated them as counts), which is what stops a provider that is still down
                // from buying this conversation a fresh set of resumes. THIS filter is only the
                // shape half — a non-positive count or a blank key is dropped, because only a
                // streak in progress is worth carrying. WHETHER THE CONVERSATION STILL EXISTS is
                // not answerable here: this literal runs before the core is repaired/capped and
                // before the retirement ledger is hydrated, and both are what define "still
                // exists". That prune is `pruneRestoredNetworkStreaks`, called below once the row
                // set is final (T-W14).
                networkFailures: new Map(
                    Object.entries(record.networkFailures ?? {}).filter(
                        ([threadId, streak]) => streak > 0 && threadId.trim().length > 0
                    )
                ),
                // F1: the ceiling is re-resolved from the SAME precedence, with the session's
                // persisted per-provider override as the explicit layer, so a restart cannot
                // quietly change how often this conversation is auto-resumed.
                networkResumeLimit: this.networkResumeLimitOf(settings),
                autoResumeClaims: new Map(),
                // F1: seeded below, once the runtime roster exists, from the stop reasons THIS
                // document carried (see `seedLegacyNetworkReasons`).
                legacyNetworkReasons: new Set(),
                // F4: loaded from the journal by `mergeJournal` during `restoreProjections`
                // (the file is the store for the full tails); the checkpoint copy is restored
                // from the shard here, filtered to the turns that survived.
                journalRollbacks: [],
                rollbacks: new Map(
                    Object.entries(record.turnRollbacks ?? {}).filter(([turnId]) =>
                        turns.some((turn) => turn.id === turnId)
                    )
                ),
                turnInvocations: new Map(
                    Object.entries(record.turnInvocations ?? {}).filter(([turnId]) =>
                        turns.some((turn) => turn.id === turnId)
                    )
                ),
                // T9/T10: the frozen instruction sources, keyed by turn id and filtered
                // to the turns that survived (a stale id must not feed a fold for a turn
                // nobody can address). `persistence.readSessionRecord` has already
                // validated the shape; this only detaches the copies so a fold cannot
                // mutate the parsed document.
                turnInstructionSources: new Map(
                    Object.entries(record.turnInstructionSources ?? {})
                        .filter(([turnId]) => turns.some((turn) => turn.id === turnId))
                        .map(([turnId, sources]) => [
                            turnId,
                            (Array.isArray(sources) ? sources : []).map((source) => ({
                                agent: source.agent,
                                instructions: [...source.instructions],
                                ...(source.at === undefined ? {} : { at: source.at })
                            }))
                        ])
                ),
                // F6: invocation → conversation, kept across a restart so a later
                // deletion can purge the runtime's agent-result records exactly.
                invocationThreads: new Map(Object.entries(record.invocationThreads ?? {})),
                // C4: replaced by tolerant restore below (persisted entries are
                // re-validated there, so a stale one cannot survive a restart).
                invalidThreads: new Map(),
                // R2: hydrated from the marked rows of this document below (after the retention
                // cap), so a conversation retired before the restart is still retired in the next
                // document no matter what the runtime re-derives in between.
                inactiveThreads: new Map(),
                // T1.5 last mile: the durable journal this document carried (the loader already
                // dropped malformed entries and re-applied the cap). Absent means "nothing was
                // ever reported", which is every document written before this field existed.
                pluginDiagnostics: [...(record.pluginDiagnostics ?? [])],
                // R4: the session's own plugin settings, rebuilt from `record.pluginSettings`
                // ABOVE — before the harness was built, so the harness this record just rebuilt
                // already holds this store's live provider. A pre-R4 document (no field) rebuilds
                // an empty store: the declared defaults, not today's template.
                plugins,
                legacyRunning: false,
                watchers: new Set(),
                pumping: false,
                busyWaiters: [],
                drainWaiters: [],
                turnWaiters: [],
                deletingTurnIds: new Set(),
                settlers: new Map(),
                pendingActions: new Map(),
                // Nothing from disk may be answered: a restart expires every
                // recorded question (the runtime that was awaiting it is gone).
                // Keeping the ids (bounded) turns a stale UI card's answer into a
                // 409 instead of a misleading 404.
                completedActions: expiredActionIds(turns),
                // C2/R5: the answered subset, rebuilt from the `action_answer` events
                // the record already holds. An answered question stays OUT of the
                // expiry set even after a restart; a recorded request with no answer
                // is genuinely expired (its runtime is gone).
                answeredActions: answeredActionIds(turns),
                disposed: false,
                // R1/R3/R4: the compiled state is rebuilt from the durable records
                // right after registration (`restoreProjections`), so a restart starts
                // with warm compact state and no request-time folding. The journal is
                // attached lazily by that merge.
                projections: new Map(),
                viewWatchers: new Set(),
                journal: undefined,
                journalProblems: [],
                blockCache: new Map(),
                checkpointAt: restoredAt,
                // T22: a restored session re-arms the anchor, so the first boundary after a
                // restart is committed just like a fresh session's first one.
                firstCommitPending: true,
                // Replaced with a fresh snapshot after restore succeeds.
                core: record.core
            };

            // Apply core state last. restore() validates the whole snapshot
            // (schema, version, agents, tool sources) before mutating, so a bad
            // document here leaves the freshly built harness untouched and fails
            // loudly below.
            //
            // T25/T26: a snapshot written after an assistant tool_call commit (but
            // before its results) is schema-valid yet unsafe to resume. Repair the
            // persisted transcript first: keep every completed result, append an
            // explicit interrupted result for each unmatched id, never execute the
            // call. A fully paired transcript is returned unchanged.
            const core = repairInterruptedToolCalls(record.core);

            // C4: make every UNREADABLE THREAD survivable before restore validates
            // the document. `readHarnessSnapshot` refuses a thread whose `messages`
            // is not a valid transcript, and that refusal used to drop the ENTIRE
            // session — one broken hand edit costing every conversation in it. Each
            // bad thread's messages are replaced with a valid placeholder here and
            // the raw value is captured, so `harness.restore` sees a snapshot it
            // accepts and the broken text stays visible/editable.
            //
            // Scope is deliberately per THREAD: an invalid DEFAULT conversation
            // (`core.agents[name].messages`) still fails the restore, because the
            // agent transcript is what the entry point runs and a placeholder there
            // would silently rewrite the entry agent's own conversation.
            const invalidThreads = this.tolerateThreadTranscripts(core);

            // R1: drop only the enabled names THIS rebuilt harness cannot register, so a
            // vanished tool costs a switch, not the conversation (see `pruneStaleEnabledTools`
            // above for the rule and why it lives at the store layer). `session.core` is
            // assigned the pruned snapshot so the value on the Session object is the one that
            // was actually applied; the authoritative re-capture below replaces it again.
            const pruned = this.pruneStaleEnabledTools(core, harness, record.id);

            // R2: a document that grew past the reader's thread-record cap (a long-lived
            // session whose deleted conversations are all RETAINED) is made loadable exactly
            // the way the writer holds a document — `capThreadRecords`, oldest inactive rows
            // first — and the drop is REPORTED rather than swallowed: an operator reading the
            // server log must be able to tell a cap retirement from a session that failed to
            // restore. A hand-edited document may carry a non-numeric `sequence`; the sort is
            // then simply arbitrary, which is why the value is only an ordering, never a fact.
            const capped = this.capThreadRecords(pruned);

            if (capped !== pruned) {
                const retiredCount = (pruned.threads?.length ?? 0) - (capped.threads?.length ?? 0);

                this.noteJournalError(
                    session,
                    `retired ${retiredCount} oldest soft-deleted thread record${
                        retiredCount === 1 ? '' : 's'
                    } so this session stays within the ${MAX_THREAD_RECORDS}-record snapshot cap`
                );
            }

            session.core = capped;

            // R2: rehydrate the retention ledger from the rows this document actually carries, and
            // only AFTER the cap above — a row the cap retired is no longer a conversation the file
            // claims is retired, and a ledger entry for it would fight the bound on every write.
            // `inactiveAt` is read as-is (absent stays absent) so the next document re-writes exactly
            // the shape this one had. Hydrating here is what makes a conversation deleted before the
            // restart stay deleted AFTER it: the runtime re-derives `session.core` from its own
            // snapshot the moment anything changes, and that re-derive is not guaranteed to carry the
            // marker (see `Session.inactiveThreads` for the cases where it cannot).
            for (const thread of capped.threads ?? []) {
                if (thread.inactive !== true) continue;

                session.inactiveThreads.set(thread.id, thread.inactiveAt);
            }

            // F1/T-W14: the streak map is keyed by CONVERSATION, so it is pruned against the same row
            // set the ledger above was hydrated from — after `capThreadRecords` (a row the retirement
            // cap dropped has no conversation left to count for) and before the harness is restored.
            // This is the only point in the restore where "does this conversation still exist, and is
            // it retired?" has one answer: the rows are final, the cap has run, and the ledger is full.
            this.pruneRestoredNetworkStreaks(session);

            harness.restore(capped);

            // Merge what the document recorded as unreadable (C4). A thread that is
            // still a placeholder is the one case where the persisted raw value is
            // the only copy of the user's text, so it wins; anything else is stale.
            this.mergeInvalidTranscripts(session, invalidThreads, record.invalidThreads, core);

            // Re-apply the live per-agent models recorded beside the snapshot. The
            // snapshot usually already carries them; the extra map is what makes a
            // model PATCH accepted during an interrupted run durable.
            if (record.agentModels !== undefined) {
                for (const [agent, model] of Object.entries(record.agentModels)) {
                    const brain = harness.agents[agent];

                    if (brain === undefined) {
                        throw new Error(
                            `the saved agent model map names "${agent}", which is not part of this harness.`
                        );
                    }

                    brain.model(model);
                }
            }

            // F1 distribution: every restored queued turn belongs to the lane of
            // the thread it names (now that `restore` recreated those threads), or
            // to the legacy queue when the harness/thread predates the API. No pump
            // is started: the backlog stays paused until an explicit submit.
            if (queue.length > 0 && this.threadsSupported(session)) {
                const legacy: SessionTurn[] = [];

                for (const turn of queue) {
                    const threadId = turn.threadId;

                    if (threadId !== undefined && harness.thread(threadId) !== undefined) {
                        let lane = session.lanes.get(threadId);

                        if (lane === undefined) {
                            lane = { threadId, queue: [], pumping: false, stopRequested: false };
                            session.lanes.set(threadId, lane);
                        }

                        lane.queue.push(turn);
                        continue;
                    }

                    legacy.push(turn);
                }

                session.queue = legacy;
            }

            // Now idle: capture the authoritative post-restore snapshot (it also
            // records the model map above) as this session's committed state.
            session.core = harness.snapshot();
            this.sessions.set(session.id, session);

            // F1: the stale-vocabulary allowance is decided HERE, from the rows this document
            // carried, before any run of this build can write a reason of its own.
            this.seedLegacyNetworkReasons(session);

            // R4: merge the durable per-step log into the checkpointed turns and fold
            // the compiled display state ONCE here (not per request). A legacy
            // document without a journal directory keeps its checkpoint events exactly
            // as written, so an old database restores unchanged.
            this.restoreProjections(session);
        } catch (error) {
            // R6/R7: the caller decides. `restoreSession` itself stays strict — a
            // direct restore failure is a real error with the file path and the
            // underlying reason in its message — but the load loop turns it into a
            // per-session drop so one stale record cannot abort the whole server.
            //
            // v2 layout: the session's bytes no longer live inside the one document the
            // loader opened, so a failure ABOUT ONE SESSION names that session's own
            // record file (`sessions/<id>/session.json`) — the file an operator has to
            // open. `persistence.file` (the header) is only the fallback for a store with
            // no persistence at all, exactly as before.
            throw new HarnessPersistenceError(
                this.persistence?.sessionFile(record.id) ?? '',
                `${location} could not be restored: ${messageOf(error)}`
            );
        }
    }

    // Reporting for one session the load loop dropped (R7: the failure stays
    // observable even though it no longer throws). Same shape as
    // `notePersistenceError`: keep the message, hand it to the injected reporter,
    // and fall back to stderr when the host did not inject one. A reporter that
    // throws must never turn a dropped session into a startup crash.
    private noteRestoreError(value: unknown): void {
        const error = value instanceof Error ? value : new Error(messageOf(value));
        this.restoreFailures.push(error.message);

        if (this.onRestoreError !== undefined) {
            try {
                this.onRestoreError(error);
            } catch {
                // Observability only; the drop already happened.
            }

            return;
        }

        console.error(`[harness] skipped an unrestorable saved session: ${error.message}`);
    }

    // Called before a stream is opened so a busy session is rejected with a real
    // JSON status, not an SSE frame. `busy` (not `status`) is checked because a
    // manual tool call also holds the session without becoming a turn. A pending
    // queue also rejects the legacy path: /messages owns its run via the response,
    // and it must not jump ahead of, or interleave with, tasks already accepted by
    // POST /tasks. Clients that want to submit while work is pending use /tasks.
    assertRunnable(id: string): void {
        const session = this.require(id);

        // R1-R6: a live thread run (or any accepted-but-unstarted work anywhere)
        // also blocks the legacy response-owned path, which keeps its historical
        // "one fresh block at a time" semantics. Without a thread this is exactly
        // the previous busy/queue check.
        if (this.busyOrPending(session)) {
            throw new SessionError(409, 'A task is already running in this session.');
        }
    }

    // Run one REGISTERED tool inside a session's harness (R8).
    //
    // This is the server path behind `POST /tools/:name` when the caller supplies a
    // sessionId: the core tools (toolRequest/toolCreate/task/delegate) have
    // no standalone implementation, so they must execute against the harness the
    // session owns — a manual discovery or todo call then affects the very
    // conversation the user is looking at. Registered, non-core tools are also
    // reachable here if a client asks (they run the same implementation either
    // way); the API keeps their direct runner for session-less calls.
    //
    // Failure mapping is the caller's job (src/server/api.ts):
    //   - unknown session            → SessionError 404 (require)
    //   - session busy (run/manual)  → SessionError 409 (single-flight gate)
    //   - tool absent from the run   → SessionError 404 (delegate with no member allowed to delegate)
    //   - the tool itself throws     → whatever it throws (reported as ok:false)
    //
    // `parameters` is the value `execute` receives, i.e. already unwrapped by the
    // single-property rule — exactly like the direct tool callable.
    async callTool(id: string, name: string, parameters: unknown): Promise<unknown> {
        const session = this.require(id);

        // A manual core call mutates harness state (enabled tools, created tools,
        // the todo list, a delegated run). Letting it interleave with a streaming
        // run would make that run's transcript internally inconsistent, so it is
        // rejected like a second submitted task rather than queued.
        //
        // The same holds for a SECOND manual call: an async `delegate` holds the
        // session across awaits, so without this check two manual mutations (or a
        // reset) could interleave even though `status` was never `running`.
        //
        // A non-empty QUEUE rejects too: queued tasks are already accepted work for
        // this harness, and a manual mutation would change state they will run
        // against. The pump would otherwise have to interleave two owners.
        if (this.busyOrPending(session)) {
            throw new SessionError(409, 'A task is running in this session; try again when it finishes.');
        }

        // The session's own registry decides what exists. `executeTool` would also
        // throw, but this check gives the caller a lookup status (404) with a
        // sentence that names the real reason instead of a generic harness error.
        // It runs BEFORE the busy flag is taken so a 404 does not touch the gate.
        if (session.harness.tools[name] === undefined) {
            throw new SessionError(404, `Tool "${name}" is not available in this session.`);
        }

        session.busy = true;

        try {
            // A manual call is NOT a turn: no SessionTurn, no events, and no change
            // to `status`. Only the private `busy` flag exists while it runs.
            //
            // T5 (D1): in worker mode the body still runs OFF the event loop - on this
            // session's operator lane - and every shared operation it performs is routed to
            // the authority, so a manual mutation lands in the canonical harness exactly like
            // an inline one and is persisted by the code below.
            const result = this.workerExecution
                ? await this.lanes().invoke({
                      sessionKey: session.id,
                      authority: this.authorityOf(session),
                      request: { op: 'execute:tool', name, parameters },
                      blueprint: this.blueprintFor(session)
                  })
                : await session.harness.executeTool(name, parameters);

            // The tool may have mutated the todo/record stores, discovery, or the
            // created-tool registry. Persist that before the caller sees success:
            // an acknowledged manual mutation must survive a restart.
            session.core = session.harness.snapshot();
            await this.persistOrThrow();

            return result;
        } finally {
            // Success, a throwing tool, and a rejected execute all release the
            // gate here, so a later run/reset/manual call resumes. The queue pump
            // may be parked on this gate, so wake it: it re-checks and continues
            // with the same FIFO head.
            session.busy = false;
            this.releaseBusy(session);
        }
    }

    // Every invocation this server observed running in ONE persistent conversation, oldest
    // first, for the roster's `invocationIds` join (R3).
    //
    // Source of truth is `session.invocationThreads`, written when a run's `start`
    // frame names its invocation (noteInvocationThread, ~11:340) and persisted
    // with the session, so the ORIGINAL delegated run and every later resume are all
    // present — including after a restart. Only this session's map is read, and only
    // entries mapped to THIS thread are kept, so a sibling's or another session's
    // history can never leak into the roster.
    //
    // `record.invocationId` (the latest run) and the roster's `originInvocationId`
    // are folded in when the map does not already name them: a legacy document whose
    // map is empty/absent then still reports what its runtime record knows. The result
    // is deduplicated, because a resume observed twice must not appear twice.
    //
    // R19 (2026-11-17): the map is keyed by INVOCATION RUN (`id\0epoch`), and this is the
    // WIRE boundary — `SessionThread.invocationIds` stays a list of BARE invocation ids,
    // because a client joins it onto `TurnSection.invocationId`, which carries no epoch
    // (./protocol.ts `invocationIdOfRunKey`). Two runs of ONE conversation therefore still
    // list as two ids, and — the part the recycled-id collision used to hide — a conversation
    // that ran in two processes now lists the id each process minted instead of only the one
    // that wrote the shared key first. Deduplication is on the bare id, so a resumed run
    // observed twice cannot appear twice.
    private invocationIdsOf(
        session: Session,
        record: HarnessThreadRecord,
        originInvocationId: string | undefined
    ): string[] {
        const ids: string[] = [];
        const seen = new Set<string>();
        const push = (invocationId: string | undefined): void => {
            if (invocationId === undefined || invocationId.length === 0) return;
            if (seen.has(invocationId)) return;

            seen.add(invocationId);
            ids.push(invocationId);
        };

        // Map iteration order is observation order, so the card's ORIGINAL run comes
        // before the continuations that advanced the single `invocationId` slot.
        for (const [runKey, threadId] of session.invocationThreads) {
            if (threadId === record.id) push(invocationIdOfRunKey(runKey));
        }

        push(record.invocationId);
        push(originInvocationId);

        return ids;
    }

    // R1-R6 roster: every HOST thread (an agent's default conversation is internal
    // plumbing and stays out of the wire shape) that is NOT soft-deleted (R2 — an inactive
    // row is retained in `core.threads` and hidden here; see `hostThreads` below).
    // Each entry joins the runtime
    // record to the recorded turns:
    //   - originTurnId/originInvocationId: the first turn that ran in the thread and
    //     the invocation id its root run reported, so a client can anchor the
    //     conversation in the legacy turn timeline;
    //   - invocationIds: EVERY invocation observed in the thread (oldest first), so
    //     a historical invocation card still joins this conversation after a resume;
    //   - references: the result blocks the thread's turns consumed (the "#" links);
    //   - messages: the thread's own committed transcript, so a focused UI can
    //     render one conversation without filtering the whole turn list.
    private threadRoster(session: Session): SessionThread[] {
        if (!this.threadsSupported(session)) return [];

        // R8: make sure every conversation has its stable display label before the
        // roster is built (a pre-R8 document derives them here, in turn order).
        this.ensureThreadLabels(session);

        // R2/AC2: an INACTIVE (deleted-but-retained) conversation is hidden here, which is
        // the single place every session-facing roster comes from — `snapshot()`, `viewOf()`
        // and `viewSummaryOf()` all call this method, so the SSE frames, `GET /sessions/:id`
        // and both compiled views inherit the filter and no client needs a new field to stop
        // showing a deleted conversation. `shell`/`bash` still find the row in that session's
        // `sessions/<sessionId>/session.json` shard, and its transcript in the
        // `sessions/<sessionId>/threads/<threadId>.json` beside it, under
        // `<databaseRoot>/harness/`.
        //
        // The guard is written against the RECORD (../types `HarnessThreadRecord.inactive`),
        // so it holds whether the runtime excludes inactive rows from `threads()` (then it is
        // a no-op) or keeps handing them back (then this is what hides them).
        const hostThreads = session.harness
            .threads()
            .filter((record) => record.origin === 'host' && record.inactive !== true);

        if (hostThreads.length === 0) return [];

        const ordered = [...session.turns].sort((left, right) => left.index - right.index);

        return hostThreads.map((record: HarnessThreadRecord) => {
            const owned = ordered.filter((turn) => turn.threadId === record.id);
            const first = owned[0];

            // Deduplicate the links by (turn, thread, label): the same block
            // referenced by two turns of this thread is one edge in the graph.
            const references: AgentResultReference[] = [];
            const seen = new Set<string>();

            for (const turn of owned) {
                for (const reference of turn.references ?? []) {
                    const key = `${reference.turnId}\u0000${reference.threadId ?? ''}\u0000${reference.label}`;
                    if (seen.has(key)) continue;

                    seen.add(key);
                    references.push({ ...reference });
                }
            }

            const originInvocationId = first === undefined ? undefined : session.turnInvocations.get(first.id);

            // R3: the FULL invocation roster of this conversation, not just the
            // latest one. A delegated child's card was created by its ORIGINAL run
            // (`invocationId` at the time); once the child is resumed that slot
            // advances, so a client could not join the card any more — and a fresh
            // hydration had no way back. `session.invocationThreads` already records
            // every invocation observed in a conversation (for the F6 purge) and is
            // persisted, which makes it the authoritative, restart-safe join.
            const invocationIds = this.invocationIdsOf(session, record, originInvocationId);

            // F2: reference EDGES, derived from the recorded turns. A connection is
            // never ownership, so it names the source conversations without making
            // this one a child of them.
            const connectedThreadIds = [
                ...new Set(
                    references
                        .map((reference) => session.turns.find((turn) => turn.id === reference.turnId))
                        .map((turn) => turn?.threadId)
                        .filter((threadId): threadId is string => threadId !== undefined)
                )
            ].filter((threadId) => threadId !== record.id);

            // W22 (2026-11-17) — THE EPOCH HALF OF THIS ROW IS NOW DECLARED, NOT ACCIDENTAL.
            // `{ ...record }` has always copied `HarnessThreadRecord.epoch` onto the roster row
            // (`../harness.ts` `threadRecordCopy` is a shallow copy of the live record, and the run-start
            // stamp writes `epoch` in the SAME statement as `invocationId`), so the roster JSON already
            // emitted the key while `SessionThread` refused to name it — the note at ../types/index.ts
            // `HarnessThreadRecord.epoch` used to record that as a decision. W22 reverses it on purpose: the
            // client transcript join needs the fact (../frontend/ui/thread-transcript.ts), and a field a wire
            // emits without declaring is a field no contract can protect.
            //
            // THE RULE, in one line: the key is PRESENT exactly when this record pairs an invocation id with
            // the process that minted it, and the value is the BARE token — never `id\0epoch`, because
            // ./protocol.ts `invocationIdOfRunKey` keeps the composite private and a client that splits a
            // reported id on `\0` would then be reading a key that was never minted.
            const epoch =
                record.invocationId === undefined || typeof record.epoch !== 'string' || record.epoch.length === 0
                    ? undefined
                    : record.epoch;

            const row: SessionThread = {
                ...record,
                // The DISPLAY name is the session's conversation label, never the
                // runtime's optional free-text label and never the global creation
                // ordinal (`T8`). IDs remain opaque; this is what the UI shows.
                label: this.ensureThreadLabel(session, record.id, record.agent),
                ...(first === undefined ? {} : { originTurnId: first.id }),
                ...(originInvocationId === undefined ? {} : { originInvocationId }),
                // Omitted while nothing was recorded (a legacy document), so every
                // pre-existing roster shape stays byte-identical and a client that
                // does not know the field is unaffected.
                ...(invocationIds.length === 0 ? {} : { invocationIds }),
                ...(references.length === 0 ? {} : { references }),
                ...(connectedThreadIds.length === 0 ? {} : { connectedThreadIds }),
                // F1: this conversation's consecutive network failures. Per-row because the strip
                // that paints a halted conversation is the place that has to say "3/10, retrying"
                // versus "resting at the ceiling", and the ceiling is one field away
                // (`SessionSnapshot.networkFailureLimit`). Omitted at 0, exactly like the snapshot
                // map, so an untouched roster keeps its existing shape.
                ...(this.networkStreakOf(session, record.id) === 0
                    ? {}
                    : { networkFailures: this.networkStreakOf(session, record.id) }),
                // Always present (possibly empty): a focused UI can render "no
                // messages yet" without a second request.
                messages: session.harness.threadMessages(record.id)
            };

            // W22 (2026-11-17) — THE ROSTER'S EPOCH, now a stated rule instead of a side effect of the
            // spread. `{ ...record }` has always copied `HarnessThreadRecord.epoch` onto this row, and the
            // type never declared it (`../types/index.ts:3229` used to promise "no roster row reports it" —
            // W22 reverses that decision on purpose, because the client transcript join needs the fact; see
            // ./protocol.ts `SessionThread.epoch`). Normalising here is what makes the wire shape mean one
            // thing: the key survives exactly when the record pairs it with the invocation id that process
            // minted, which is the invariant the writers keep (`../harness.ts` stamps the pair in one
            // statement) and the one ./core/sessions.epoch-discrimination.test.ts pins after a restart.
            //
            // Consequences, all deliberate: a conversation that never ran emits NO `epoch` key, a row
            // restored from a pre-epoch document emits NO `epoch` key, so every legacy roster projects
            // byte-identically; the value is the BARE token, never `id\0epoch` (./protocol.ts
            // `invocationIdOfRunKey` is the strip the id fields use, and the composite must stay private);
            // and the model-facing page keeps its own strip (`../harness.ts` `modelThreadRosterOf`), so the
            // model contract is untouched while the host/UI plane gains the discriminator.
            if (epoch === undefined) {
                delete row.epoch;
            } else {
                row.epoch = epoch;
            }

            return row;
        });
    }

    // C4 + R2: the unreadable-transcript CARDS a projection may show, in the stable order
    // every surface uses (thread id, so a snapshot serialises the same way for SSE repaints
    // and tests) and with the raw value copied — a snapshot consumer must not be able to
    // mutate the stored broken JSON through the object it was handed. An EMPTY array means
    // "omit the field", which is what keeps a healthy session's document byte-identical to
    // its pre-C4 shape (and a session whose only broken thread was deleted identical to a
    // healthy one).
    //
    // R2 hides, it never erases: an entry whose conversation was deleted is EXCLUDED because
    // the transcript surface would otherwise offer a card for a conversation the roster no
    // longer names, while `session.invalidThreads` keeps the user's raw value — it is the
    // only copy of their broken JSON, and the retained row can still be repaired from it by
    // hand. Both readers call this ONE method, so `snapshot()` and `viewOf()` cannot state
    // different sets.
    private invalidThreadViews(session: Session): SessionInvalidThread[] {
        return [...session.invalidThreads]
            .filter(([id]) => !this.isThreadInactive(session, id))
            .sort(([left], [right]) => left.localeCompare(right))
            .map(
                ([id, entry]): SessionInvalidThread => ({
                    id,
                    ...(entry.label === undefined ? {} : { label: entry.label }),
                    ...(entry.agent === undefined ? {} : { agent: entry.agent }),
                    error: entry.error,
                    // Verbatim, never normalised: this is the text the operator has to fix.
                    // C8-m7: copied, so a snapshot consumer (the SSE frame, `store.get()`)
                    // cannot mutate the stored raw value through the object it was handed.
                    messages: copyInvalidMessages(entry.messages)
                })
            );
    }

    // True when the conversation `threadId` is soft-deleted (R2). Read from the DURABLE row,
    // not the live handle: `harness.threads()`/`thread()` hand out detached copies and a
    // runtime that hides inactive rows will not name the row at all, while `session.core`
    // (the snapshot this store persists) always carries it. A thread with no row is not
    // inactive — an absent row means "the runtime never persisted it", which is the shape of
    // an agent's default conversation, not of a deletion.
    private isThreadInactive(session: Session, threadId: string): boolean {
        // The LEDGER answers first: it is the store's own knowledge of what it retired, and
        // `session.core` is re-derived wholesale from `harness.snapshot()` at a dozen sites, so a
        // projection reading only the row could report "active" in the window between a delete and
        // the next write (the kernel DOES stamp the row it writes today — see
        // `Session.inactiveThreads` for what the ledger is the floor under — and a projection can
        // still predate the runtime's own boundary). The row check remains as the fallback for a
        // session whose ledger was never hydrated — e.g. a document marked by a build that had no
        // ledger, loaded into memory that has.
        if (session.inactiveThreads.has(threadId)) return true;

        return (session.core.threads ?? []).some((thread) => thread.id === threadId && thread.inactive === true);
    }

    // F7 (2026-11-17): EVERY soft-deleted conversation id this session retains, sorted. Same two
    // sources as `isThreadInactive` (and the same two the REST layer reads in ./api-reads.ts
    // `retiredThreadIdsOf`): the durable `Session.inactiveThreads` ledger, unioned with the
    // `inactive: true` marks on the retained rows of `session.core`. The union is not paranoia —
    // the ledger is the store's own knowledge and survives a `core` re-derive, while the rows are
    // the only mark a document written before the ledger existed carries (./sessions.ts
    // `isThreadInactive` states the order and why a row alone cannot answer it).
    //
    // WHY IT IS A PROJECTION AND NOT JUST THE LEDGER: a client needs "which conversations are
    // gone", and a ledger that missed one hydration would under-report — an under-reported
    // deletion is the exact bug this field exists to fix, so the projection takes the WIDE answer
    // while the roster filter keeps its narrow one.
    //
    // It does NOT replace the roster filter (./sessions.ts `threadRoster`, ./api.ts
    // `threadRecordsOf`): those rows stay OUT of `threads`/`threadViews`, so every gate that
    // treats the roster as "the conversations this session can run" is untouched.
    private inactiveThreadIdsOf(session: Session): string[] {
        const ids = new Set<string>(session.inactiveThreads.keys());

        for (const thread of session.core.threads ?? []) {
            if (thread.inactive === true) ids.add(thread.id);
        }

        return [...ids].sort((left, right) => left.localeCompare(right));
    }

    // R2 — stamp the retention ledger onto a core that is about to become a document (see
    // `Session.inactiveThreads`, and the cap that follows in `sessionRecord`).
    //
    // WHY THE WRITE FUNNEL: `session.core` is re-derived wholesale from `harness.snapshot()` in a
    // dozen places (every persist, stop, lane commit and rollback). That snapshot does emit the
    // marker when the live record holds it (../harness.ts, the `hostThreads` projection), so this is
    // a FLOOR rather than the only source — but the floor is what makes "deleted, retained, hidden"
    // survive every re-derive that CANNOT carry it (a core whose thread rows came from the lane
    // authority's canonical fold, a projection captured before the runtime marked anything, the row
    // the kernel retires at the retention bound), instead of depending on which of those sites ran
    // last.
    //
    // A marked conversation whose row the fresh snapshot no longer NAMES is re-appended from the
    // store's own current core, transcript included — the same floor `reconcileMarkedThreads` gives at
    // the deletion itself, now held across every later write. If NEITHER side holds the row there is
    // no copy of that transcript left anywhere in the store to restore from, and the entry is dropped
    // by the cap bookkeeping in `sessionRecord` rather than retried on every write (reported as a
    // residual retention risk, not silently solved here).
    //
    // Returns the SAME object when nothing has to change, so a session with no retired conversation
    // pays one map-size check on the hot persist path.
    private applyInactiveLedger(session: Session, core: HarnessSnapshot): HarnessSnapshot {
        if (session.inactiveThreads.size === 0) return core;

        const threads = core.threads ?? [];
        const present = new Set(threads.map((thread) => thread.id));

        // The marker is re-written FROM THE LEDGER, never trusted from the row: a re-derived row may
        // have lost it, and an existing `inactiveAt` the ledger does not carry is left alone (the
        // document's own stamp is the older, truer fact).
        const stamp = (thread: HarnessThreadSnapshot): HarnessThreadSnapshot => {
            const inactiveAt = session.inactiveThreads.get(thread.id);

            return {
                ...thread,
                inactive: true as const,
                ...(thread.inactiveAt === undefined && inactiveAt !== undefined ? { inactiveAt } : {})
            };
        };

        const rewritten = threads.map((thread) =>
            session.inactiveThreads.has(thread.id) && thread.inactive !== true ? stamp(thread) : thread
        );
        const relabelled = rewritten.some((thread, index) => thread !== threads[index]);

        // Rows the ledger remembers that this core no longer NAMES, taken from the store's last-known
        // core and re-stamped, re-appended in `sequence` order (the order `readThreads` validates and
        // the roster sorts by), so the document stays byte-stable instead of depending on when a row
        // vanished. HONEST SCOPE: `sessionRecord` — the only caller today — passes `session.core`
        // itself, so this branch can only fire once the runtime has dropped the row from the store's
        // own core as well, and if BOTH sides have lost it there is no transcript left in the store to
        // re-append (the entry then goes with the cap bookkeeping in `sessionRecord`). It is the floor
        // for a caller that hands in a freshly re-derived snapshot, not a second source of truth.
        const missing = [...session.inactiveThreads.keys()]
            .filter((id) => !present.has(id))
            .map((id) => (session.core.threads ?? []).find((thread) => thread.id === id))
            .filter((thread): thread is HarnessThreadSnapshot => thread !== undefined)
            .map((thread) => stamp(thread))
            .sort((left, right) => left.sequence - right.sequence);

        if (!relabelled && missing.length === 0) return core;

        return { ...core, threads: missing.length === 0 ? rewritten : [...rewritten, ...missing] };
    }

    // R2/AC4: a host `sendThreadInput` into a soft-deleted conversation REACTIVATES it — the
    // `inactive`/`inactiveAt` marker comes off the retained row, so the conversation is in
    // every roster again from the next projection and its record no longer claims "deleted on
    // <date>". Absent marker means active, so this is a no-op for the ordinary turn (the
    // common case: one array scan, no write).
    //
    // WHY THE STORE WRITES ITS OWN ROW: `harness.thread()`/`threads()` hand out DETACHED
    // copies (../harness.ts `threadRecordCopy`), so the store cannot lift the marker on the
    // runtime's record from here — ../harness.ts `sendThreadInput` owns the live record's
    // marker. `session.core` is the store's own copy of the persisted snapshot (what
    // `sessionRecord` writes), so clearing it here makes the reactivation durable with this
    // turn's checkpoint. The kernel clears its own live record in the SAME call (../harness.ts
    // `sendThreadInput` lifts `inactive`/`inactiveAt` before it starts the turn), so the two writers
    // converge on "active" and a later boundary snapshot cannot re-stamp the row: the cross-boundary
    // caveat this method used to report is closed at the kernel door, and the ORDER is what keeps it
    // closed — `executeTurn` calls this before `harness.sendThreadInput`, so no persist during the
    // turn can re-mark a conversation that is already working again.
    private reactivateThreadRow(session: Session, threadId: string): void {
        const row = (session.core.threads ?? []).find((thread) => thread.id === threadId);

        // Either half counts as "this conversation is retired": the row (what a document or a
        // same-call projection shows) or the LEDGER (what the next document is stamped from). The
        // row's marker is the one that can go missing on its own — `session.core` is re-derived from
        // `harness.snapshot()`, which does not emit it — so a guard that required the row would return
        // early here, leave the ledger entry in place, and the next write would retire the
        // conversation AGAIN right after it was revived.
        if (row?.inactive !== true && !session.inactiveThreads.has(threadId)) return;

        // The marker pair is dropped, never written as `false`: ../types documents the
        // additive-when-absent shape, and ./core/snapshot.ts normalises a `false` away on
        // read, so a deleted key is the only spelling that keeps old documents comparable.
        if (row !== undefined) {
            delete row.inactive;
            delete row.inactiveAt;
        }

        // THE LEDGER IS THE POINT: clearing only the in-memory row would be undone by the next
        // document, which `sessionRecord` stamps from this map. Removing the entry here is what makes
        // the reactivation survive every later re-derive — and because `executeTurn` calls this BEFORE
        // `harness.sendThreadInput`, the run this call starts is never re-marked by a persist that
        // happens during it.
        session.inactiveThreads.delete(threadId);

        // F1/T-W14: a revived conversation starts its auto-recovery life again at zero. The clear
        // lives HERE, not at each door, because EVERY revival passes through this method: a submit
        // on the retained id (`enqueue`, which calls this at :10015-ish) and any resume, whose
        // requeued row is run by `executeTurn` — and `executeTurn` calls this immediately before
        // `harness.sendThreadInput` (see its note at :8992). Skipping it hands the revived
        // conversation the number its RETIRED life left behind: with the ceiling at 3 and an
        // inherited 3, `raiseNetworkStreak` saturates at the ceiling on the FIRST fresh failure and
        // `autoResumeAfterNetworkFailure`'s `streak >= limit` test then refuses a resume this
        // conversation has not earned. The streak map is conversation-lifetime state (see
        // `Session.networkFailures`), and a revival is the start of a new one.
        //
        // The runaway guard still holds: `Session.autoResumeClaims` is keyed by TURN id, is not
        // touched here, and is capped at the ceiling, so the row this revival re-runs still cannot
        // be auto-resumed more than `limit` times in this process whatever the streak says.
        this.clearNetworkStreak(session, threadId);

        // The reactivation is a state change an interrupted process must not lose, so it is
        // persisted (best-effort, as every other live-state change here). Only the rare
        // reactivation reaches this line, so ordinary turns pay nothing — `clearNetworkStreak`
        // returns without touching the map when there is no entry, so an ordinary revival (the
        // common case: nothing was failing) pays for that too.
        this.persistBestEffort();
    }

    // R2 retention bound — where a retained thread row is pruned on the SERVER side, and the
    // reason is loadability, not deletion.
    //
    // THE WRITER PAIR: ../harness.ts `capRetiredThreadRecords` applies the IDENTICAL rule to the
    // snapshot the kernel itself produces, and both halves are needed or the document flaps — an
    // over-cap core, a prune, a re-append from the ledger, forever. Same eligibility (`inactive ===
    // true` only), same ordering (`sequence`, never `inactiveAt`), same count (`length - MAX`). A
    // row this method retires also loses its ledger entry in `sessionRecord`, so it cannot come back
    // as a marker the kernel no longer has a transcript for.
    //
    // A deletion is a mark now, so `core.threads` only grows across the life of a session,
    // and ./core/snapshot.ts `readThreads` REFUSES a snapshot holding more than
    // MAX_THREAD_RECORDS rows (../core/thread.ts:46 — 256). One row over and
    // `harness.restore()` throws for the whole document, and the load loop turns that into
    // DROPPING THE ENTIRE SESSION — a far bigger destruction than the cap costs. So the
    // DOCUMENT is held at the reader's bound, and only ever by retiring the OLDEST INACTIVE
    // rows:
    //
    //   - an ACTIVE conversation is never dropped, so a cap hit costs a retained transcript
    //     nobody can list, not a conversation the user is in;
    //   - "oldest" is `sequence` (runtime creation order), never `inactiveAt`: the two agree
    //     in the common case, and `sequence` is the value that stays deterministic across a
    //     restore, which is what keeps the same rows dropped on every write;
    //   - when NOTHING is inactive the document is left over the bound on purpose. Dropping
    //     live conversations to fit would be the destruction this rule forbids, and restore
    //     then refuses loudly instead of losing them silently.
    //
    // Returns the SAME object when nothing had to go, so the ordinary path (under the cap)
    // allocates nothing and changes no document byte for byte.
    private capThreadRecords(core: HarnessSnapshot): HarnessSnapshot {
        const threads = core.threads;

        if (threads === undefined || threads.length <= MAX_THREAD_RECORDS) return core;

        const retired = threads
            .filter((thread) => thread.inactive === true)
            .sort((left, right) => left.sequence - right.sequence)
            .slice(0, threads.length - MAX_THREAD_RECORDS)
            .map((thread) => thread.id);

        if (retired.length === 0) return core;

        const doomed = new Set(retired);

        return { ...core, threads: threads.filter((thread) => !doomed.has(thread.id)) };
    }

    private snapshot(session: Session): SessionSnapshot {
        const threads = this.threadRoster(session);
        // C4/R2: computed once so the gate and the value cannot disagree.
        const invalidThreads = this.invalidThreadViews(session);
        // F7: computed once, like the roster and the unreadable set above, so the gate and the
        // value cannot disagree.
        const inactiveThreads = this.inactiveThreadIdsOf(session);
        // Pending backlog across every lane plus the legacy queue (F1). The active
        // turn is never counted.
        const pending = this.pendingCount(session);

        return {
            id: session.id,
            harness: session.preset.name,
            status: session.status,
            // Omitted when empty so a drained session keeps the pre-queue shape.
            ...(pending === 0 ? {} : { queueDepth: pending }),
            model: session.harness.agent.model(),
            // Per-agent models THIS session runs (R9), frozen with the harness: an
            // override from the preset, otherwise the frozen harness default, otherwise the
            // session's settings.model. A UI can therefore render every agent's model after a
            // reload, and a later PATCH cannot rewrite what this session reports.
            agentModels: Object.fromEntries(
                Object.entries(session.harness.agents).map(([name, brain]) => [name, brain.model()])
            ),
            createdAt: session.createdAt,
            updatedAt: session.updatedAt,
            messages: copyMessages(session.harness.agent.messages),
            turns: copyTurns(session.turns),
            // Omitted entirely when the session owns no host thread, so every
            // pre-thread snapshot keeps its exact shape.
            ...(threads.length === 0 ? {} : { threads }),
            // C4: conversations whose stored transcript could not be read. Omitted
            // when there are none, so a healthy session's snapshot is byte-identical
            // to its pre-C4 shape. Sorted by thread id so the same session always
            // serialises the same way (deterministic tests and SSE repaints), and
            // WITHOUT any soft-deleted conversation (R2 — `invalidThreadViews`).
            ...(invalidThreads.length === 0 ? {} : { invalidThreads }),
            // F7 (2026-11-17): the soft-deleted conversation ids, omitted when the session never
            // deleted one (the additive rule `invalidThreads` immediately above follows). This is
            // the deletion EVIDENCE a client that never watched the delete has to have — on a
            // reload the roster simply stops naming the id, and an omission is not a marker
            // (./protocol.ts `SessionSnapshot.inactiveThreads` for the full rule).
            ...(inactiveThreads.length === 0 ? {} : { inactiveThreads }),
            // T1.5 last mile: the plugin-diagnostic journal (oldest first, capped), omitted when
            // the session has never reported one — the same additive rule as `invalidThreads`
            // immediately above, so a healthy session's snapshot stays byte-identical to the
            // shape every existing client reads.
            ...(session.pluginDiagnostics.length === 0 ? {} : { pluginDiagnostics: this.pluginDiagnosticsOf(session) }),
            ...(session.labelSeeds.size === 0
                ? {}
                : {
                      labelSeeds: Object.fromEntries(
                          [...session.labelSeeds].map(([turnId, seed]) => [turnId, { ...seed }])
                      )
                  }),
            // Tombstone counters only (never content): a client can show that a
            // retired label will not be re-minted after a deletion.
            ...(session.labelHighWater.size === 0
                ? {}
                : { labelHighWater: Object.fromEntries([...session.labelHighWater]) }),
            // F1 (2026-11-17): the consecutive network failures per conversation, plus the
            // ceiling they are measured against, so a client can paint "n/10" from ONE read.
            //
            // Omitted entirely while nothing is failing — `clearNetworkStreak` DELETES the entry
            // rather than writing 0 — so a healthy session's snapshot keeps the exact byte shape
            // every existing client reads, and the presence of the field is itself the signal that
            // a conversation has a failed attempt behind it. The ceiling travels with the counts
            // because it is not a constant: `HARNESS_PROVIDER_NETWORK_RESUME_LIMIT` moves it per
            // deployment and `settings.networkResumeLimit` moves it per provider, so a UI that
            // hard-coded 10 would lie the first time an operator changes either.
            ...(session.networkFailures.size === 0
                ? {}
                : {
                      networkFailures: Object.fromEntries([...session.networkFailures]),
                      networkFailureLimit: session.networkResumeLimit
                  }),
            // F4 (2026-11-17): what the in-place resumes in this session abandoned, keyed by turn
            // id. The FULL dropped tails live in the journal (`Session.journalRollbacks`); this is
            // the bounded checkpoint summary — boundary, count, reason, and every dropped `error`
            // frame — which is the copy that survives `ioExecution: 'worker'` and the copy a surface
            // can render without another route. Copied per record so a snapshot consumer cannot
            // mutate the store's own history through the object it was handed.
            ...(session.rollbacks.size === 0
                ? {}
                : {
                      turnRollbacks: Object.fromEntries(
                          [...session.rollbacks].map(([turnId, records]) => [
                              turnId,
                              records.map((record) => ({ ...record }))
                          ])
                      )
                  }),
            harnessDefinition: copyDescriptor(session.definition),
            discoveredTools: [...session.harness.discoveredTools],
            ...(session.lastError !== undefined ? { lastError: session.lastError } : {})
        };
    }

    get(id: string): SessionSnapshot {
        return this.snapshot(this.require(id));
    }

    list(): SessionSnapshot[] {
        return [...this.sessions.values()].map((session) => this.snapshot(session));
    }

    // -----------------------------------------------------------------------
    // The compiled display surface (R1/R3/R4)
    //
    // Everything below reads the PER-TURN projection cache, never the raw event
    // copy: a compact response must not cost a raw `get()`/`list()`. The cache is
    // updated by the recorder as events are stored, and rebuilt from the durable
    // journal at restore, so no request ever folds anything.
    // -----------------------------------------------------------------------

    // What the fold needs that is NOT inside one turn record: the entry agent (for
    // `role`), the invocation→conversation label join (R8/T14), the invocation→
    // CONVERSATION join (R18/T18), the answer-route expiry set (N4), and the store's
    // own block projection (labels are the store's, so the fold must not re-mint them).
    private displayContext(session: Session): DisplayProjectContext {
        // What the store had already allocated when this fold was built. Every entry is
        // keyed by INVOCATION RUN (the fold's key space — `id\0epoch`, or the bare id when the
        // record names no epoch; see ./protocol.ts `invocationRunKeyOf`), and it covers all three
        // of the store's joins: a delegated conversation's run, a turn's root run, and a host
        // conversation's own latest run (see `labelJoinsOf`).
        const knownLabels = new Map<string, string>();

        // R8/T14: ADOPT persisted conversation labels before anything mints one.
        // `labelJoinsOf` allocates for a thread whose name is not recorded,
        // and a restored document adopts its surviving names on the first roster read
        // (see `ensureThreadLabels` → `adoptPersistedLabels`). Building the fold
        // context without that adoption would consume the ordinal a restored `RR3`
        // still owns and hand the survivor `RR4`.
        this.ensureThreadLabels(session);

        for (const [runKey, label] of Object.entries(this.labelJoinsOf(session))) {
            knownLabels.set(runKey, label);
        }

        // R19: one resolution for BOTH halves of the live view. A caller asks with a run key;
        // an exact hit wins, and anything else — a legacy (epoch-less) row, a row whose run the
        // store never joined, a record written before the epoch field existed — falls back to the
        // BARE invocation id, which is exactly what this file resolved before the join was scoped.
        // `labelOf` is therefore the single legacy door, and it is closed only for a run the map
        // already answers under its own epoch.
        const resolveLabel = (runKey: string): string | undefined => {
            const eager = knownLabels.get(runKey);

            if (eager !== undefined) return eager;

            const bare = invocationIdOfRunKey(runKey);

            if (bare !== runKey) {
                const legacy = knownLabels.get(bare);

                if (legacy !== undefined) return legacy;
            }

            return this.liveThreadLabel(session, runKey);
        };

        // R18/T20: the label join is a LIVE view, exactly like `invocationThreadIds`
        // below, and for the same reason — a projector is built ONCE per turn
        // (`projectorFor`, line ~2867) while a delegated conversation is created in the
        // MIDDLE of that turn.
        //
        // WHY IT MATTERS (the gap this closes): a copied map is frozen at the turn's
        // first event, so `createChild`/`adoptPlaceholder` folded the delegated section
        // with `agentLabel: ''` (`conversationLabelOf` misses), and the row only received
        // `HR1` after a restart, when the cold replay read the fully allocated map. The
        // label is the id a user types (`#HR1`) and the name every later turn, roster row
        // and `#` reference has to repeat (R18), so a live board showing a DIFFERENT name
        // than the durable record shows is not a cosmetic difference.
        //
        // WHY A VIEW AND NOT A SECOND MAP: allocation stays the store's single canonical
        // sequence (`ensureThreadLabel` → `nextConversationOrdinal`, T14/F1). The eager
        // half answers every lookup that was already knowable at fold-build time; the live
        // half (`liveThreadLabel`) resolves a conversation the store joined after that
        // point, reading through the SAME in-place maps (`invocationThreads` →
        // `threadLabels`) that the persisted record is written from. A live fold therefore
        // mints the name at the delegated run's OWN `start` frame (the recorder writes the
        // join immediately before folding, line ~5510/5530) and the persisted document
        // carries that exact value, so a cold replay needs no minting and live ≡ replay by
        // construction rather than by coincidence of read order.
        //
        // The fold reads this map through `get` alone (../turn-projector.ts
        // `conversationLabelOf`); the enumerable half is the frozen snapshot, which is the
        // honest answer for `size`/iteration ("labels allocated when this fold was built")
        // and is documented here because a future consumer that iterates must know it does
        // not see a mid-turn arrival.
        const threadLabels: ReadonlyMap<string, string> = {
            get size(): number {
                return knownLabels.size;
            },
            get: (runKey: string): string | undefined => resolveLabel(runKey),
            has: (runKey: string): boolean => resolveLabel(runKey) !== undefined,
            forEach: (
                callback: (value: string, key: string, map: ReadonlyMap<string, string>) => void,
                thisArg?: unknown
            ): void => {
                for (const [invocationId, label] of knownLabels)
                    callback.call(thisArg, label, invocationId, threadLabels);
            },
            // The iterator members are deliberately left unannotated: the emitted lib
            // types them as `MapIterator<…>` (which carries `Symbol.dispose`), and writing
            // `IterableIterator<…>` here would narrow the interface and fail `tsc`.
            keys: () => knownLabels.keys(),
            values: () => knownLabels.values(),
            entries: () => knownLabels.entries(),
            [Symbol.iterator]: () => knownLabels.entries()
        };

        // R18/T18: the invocation → persistent conversation join, handed to the fold
        // as a LIVE view over the store's own map — deliberately NOT a snapshot copy.
        //
        // WHY LIVE: a projector is created ONCE per turn and cached (`projections`,
        // line ~548), while this map keeps growing during the run — a delegated
        // child's entry is written at ITS OWN `start` frame (line ~5484), long after
        // the root's first event built this context. A copied map would therefore be
        // frozen at turn start, every delegated child of a live turn would be folded
        // without a conversation id, and the fold would have to guess one. Reading
        // through the live instance is also what makes a cold replay produce the
        // value at the SAME point: restore re-folds with the fully loaded map
        // (`foldProjections` → `displayContext`), so live and replay agree exactly.
        //
        // R19 — WHY A VIEW AND NOT THE RAW MAP: the map is keyed by INVOCATION RUN
        // (`id\0epoch` / bare id, ./protocol.ts), while the fold asks with the run key of the
        // frame it is folding. This wrapper is where the exact-then-BARE resolution lives, so
        // the projector never has to know the key rule and a record with no epoch anywhere
        // still resolves through its bare-id keys exactly as it did before the join was
        // scoped. `get`/`has` read through the live map on every call; the enumerable half is
        // the live map itself, which is the honest answer for `size`/iteration and is
        // documented here because a future reader must know iteration sees RUN keys, not ids.
        //
        // WHY SAFE TO SHARE: `invocationThreads` is only ever mutated IN PLACE
        // (`set`/`delete`/`clear`; a purge deletes, a restart rebuilds the Session and
        // its projection cache together, line ~2298/2320) and never reassigned, so a
        // cached projector can never be left holding a detached map. If a future
        // restore ever replaces the field instead of filling it in place — the rule
        // `restoreCounterMap` (:7357) documents for the label maps — the
        // projector cache must be rebuilt in the same step.
        //
        // The fold reads it as a `ReadonlyMap`: the join is the store's authority
        // (the roster's `SessionThreadView.invocationIds`, ./protocol.ts:591, is the
        // same map projected per thread), so the projector adopts it verbatim and
        // mints nothing of its own.
        const threadIds: ReadonlyMap<string, string> = {
            get size(): number {
                return session.invocationThreads.size;
            },
            get: (runKey: string): string | undefined => {
                const exact = session.invocationThreads.get(runKey);

                if (exact !== undefined) return exact;

                const bare = invocationIdOfRunKey(runKey);

                return bare === runKey ? undefined : session.invocationThreads.get(bare);
            },
            has: (runKey: string): boolean => {
                if (session.invocationThreads.has(runKey)) return true;

                return session.invocationThreads.has(invocationIdOfRunKey(runKey));
            },
            forEach: (
                callback: (value: string, key: string, map: ReadonlyMap<string, string>) => void,
                thisArg?: unknown
            ): void => {
                for (const [runKey, threadId] of session.invocationThreads)
                    callback.call(thisArg, threadId, runKey, threadIds);
            },
            // Deliberately unannotated: the emitted lib types these as `MapIterator<…>` (which
            // carries `Symbol.dispose`), and writing `IterableIterator<…>` here would narrow the
            // interface and fail `tsc` — the same caveat as the `threadLabels` view above.
            keys: () => session.invocationThreads.keys(),
            values: () => session.invocationThreads.values(),
            entries: () => session.invocationThreads.entries(),
            [Symbol.iterator]: () => session.invocationThreads.entries()
        };

        return {
            // Routing fact for the fold: which flow is the turn's ROOT one, and the agent an
            // unfocused submit reaches when nothing names one. Renamed from the old axis name
            // because it was never authority — authority travels in `ranks` now, which is what
            // the projector reads to label every section with the rank its OWN agent holds
            // (../shared/turn-display.ts `DisplayProjectContext.ranks`, ../server/turn-projector.ts
            // `rankOfAgent`). Copied, so a later definition edit cannot move a folded turn.
            entry: session.definition.entry,
            // THE ROSTER RANKS for this fold. Preferred: the LIVE harness's resolved map
            // (`../types` `Harness.ranks`, complete for every registered agent), because that is the
            // ranking the run itself enforces — a section must be labelled with the authority its
            // agent actually held, not with a definition copy that a runtime binding or a reconfigure
            // has since moved. The frozen definition's map is the base, so a member the handle does
            // not list still resolves to the lowest rank (./turn-projector.ts `rankOfAgent`). Copied
            // either way, so nothing written after this frame can restamp a folded turn.
            ranks: {
                ...session.definition.ranks,
                ...((session.harness as Partial<Harness>).ranks ?? {})
            },
            threadLabels,
            invocationThreadIds: threadIds,
            // C2/R5: settled ids that never reached an answer. Feeding raw
            // `completedActions` here is what marked an ANSWERED question expired in
            // the fold (and re-marked it after every restart).
            expiredRequestIds: expiredActionRequestIds(session.completedActions, session.answeredActions),
            // The callback is handed the LIVE turn record the projector holds, so the
            // cast is exact (see `DisplayTurnInput`, ../shared/turn-display.ts).
            blocksOf: (turn) => this.blocksFor(session, turn as unknown as SessionTurn),
            // T9/T10: the frozen per-turn instruction sources (see
            // `noteInstructionSource`). A turn with no recorded source gets NO system
            // segment — the fold never substitutes today's catalogue text for evidence
            // the record does not hold (a legacy document therefore has no system
            // segment, honestly, instead of a fabricated count).
            instructionSourcesOf: (turn) => session.turnInstructionSources.get((turn as unknown as SessionTurn).id)
        };
    }

    // Freeze the instruction text an agent ACTUALLY runs with — once per turn, per
    // agent (see the field on `Session`, and `TurnInstructionSource` for why this is
    // recorded instead of derived).
    //
    // Called BEFORE the turn-start checkpoint and again for every recorded `start`
    // frame, so:
    //   - the entry agent's source is durable before provider time is spent, and an
    //     interrupted turn rebuilds its system segment with the same counts after a
    //     restart (R4);
    //   - a delegated child's agent is captured at its own first frame, so a preset
    //     edit made mid-session cannot retro-mutate an older turn's recorded metadata
    //     (R6).
    private noteInstructionSource(session: Session, turnId: string, agent: string): void {
        const recorded = session.turnInstructionSources.get(turnId);

        if (recorded?.some((entry) => entry.agent === agent)) return;

        const instructions = session.harness.agents?.[agent]?.instructions;

        // `undefined`/non-array means NO evidence for this name (an unknown agent, or
        // a runtime without the accessor). An EMPTY list IS evidence — the agent runs
        // with no system message — and is recorded so the segment reports zero
        // characters rather than disappearing.
        if (!Array.isArray(instructions)) return;

        const source: TurnInstructionSource = {
            agent,
            instructions: instructions.map((entry) => (typeof entry === 'string' ? entry : '')),
            at: Date.now()
        };

        session.turnInstructionSources.set(turnId, [...(recorded ?? []), source]);
    }

    // One turn's result blocks, memoized by the inputs the projection reads. Without
    // this, a rail refresh would re-walk every event of every turn — the exact cost
    // the compact surface exists to remove.
    private blocksFor(session: Session, turn: SessionTurn): readonly AgentResultBlock[] {
        const stamp = `${turn.status}:${turn.updatedAt}:${turn.events.length}`;
        const cached = session.blockCache.get(turn.id);

        if (cached !== undefined && cached.stamp === stamp) return cached.blocks;

        const blocks = listAgentResultBlocks(this.projectionTurns(session, [turn]));
        session.blockCache.set(turn.id, { stamp, blocks });

        return blocks;
    }

    // The live projector for one turn, folded on first use so a queued turn (no
    // events yet) and a restored turn (a full history) both have a row immediately.
    private projectorFor(session: Session, turn: SessionTurn): TurnProjector {
        const existing = session.projections.get(turn.id);
        if (existing !== undefined) return existing;

        const projector = createTurnProjector(turn, this.displayContext(session));

        for (let index = 0; index < turn.events.length; index += 1) {
            projector.apply(turn.events[index], turn.eventTimes?.[index] ?? 0, index);
        }

        if (isTerminalTurnStatus(turn.status)) {
            projector.settle(turn.status, turn.updatedAt);
        }

        session.projections.set(turn.id, projector);

        return projector;
    }

    // Compiled artifacts must die with their turn (reset, thread deletion, session
    // removal) or a stale tree could outlive the record it was folded from.
    private forgetProjections(session: Session, turnIds: Iterable<string>): void {
        for (const id of turnIds) {
            session.projections.delete(id);
            session.blockCache.delete(id);
        }
    }

    // Full compiled state of one session: header + rows + node trees.
    private viewOf(session: Session): SessionView {
        const turns: SessionView['turns'] = [];
        const displays: Record<string, TurnDisplay> = {};

        for (const turn of session.turns) {
            const projector = this.projectorFor(session, turn);

            turns.push(projector.summary());
            displays[turn.id] = projector.display();
        }

        const pending = this.pendingCount(session);
        const threads = this.threadRoster(session);
        // C4/R2: the same filtered set `snapshot()` shows (deleted conversations are hidden,
        // never erased) — one helper, so the two surfaces cannot state different sets.
        const invalidThreads = this.invalidThreadViews(session);
        // F7: the soft-deleted ids, computed once for the same reason `snapshot()` computes them
        // once (./protocol.ts `SessionView.inactiveThreads` for why the fact cannot ride on the
        // roster). Both session headers carry it, exactly like `pluginDiagnostics` above.
        const inactiveThreads = this.inactiveThreadIdsOf(session);

        return {
            id: session.id,
            harness: session.preset.name,
            status: session.status,
            ...(pending === 0 ? {} : { queueDepth: pending }),
            model: session.harness.agent.model(),
            agentModels: Object.fromEntries(
                Object.entries(session.harness.agents).map(([name, brain]) => [name, brain.model()])
            ),
            createdAt: session.createdAt,
            updatedAt: session.updatedAt,
            ...(session.lastError !== undefined ? { lastError: session.lastError } : {}),
            // ROSTER, NOT TRANSCRIPT: the view ships the compact thread identity and
            // deliberately OMITS the raw `threads` roster (whose `messages` are the
            // committed transcript, i.e. every tool result verbatim — the payload
            // class this change removes). `SessionThreadView` carries identity + a
            // bounded preview; the transcript itself is one lazy route away
            // (GET /views/:id/threads/:threadId/transcript), which is exactly when the
            // UI has shown a transcript dialog.
            ...(threads.length === 0 ? {} : { threadViews: threadViewsOf(threads) }),
            // T1.5 last mile: the plugin-diagnostic journal, on the COMPILED view too (see
            // `SessionView.pluginDiagnostics` for why both headers carry it).
            ...(session.pluginDiagnostics.length === 0 ? {} : { pluginDiagnostics: this.pluginDiagnosticsOf(session) }),
            ...(invalidThreads.length === 0 ? {} : { invalidThreads }),
            // F7 (2026-11-17): the soft-deleted conversation ids, omitted when the session never
            // deleted one. The compiled view is the header the shell polls, and a reload is exactly
            // the moment the board needs the marker — with only the roster it must guess between
            // "deleted" and "never existed", and it guesses wrong (./protocol.ts
            // `SessionView.inactiveThreads`). Same value `snapshot()` reports, from one helper.
            ...(inactiveThreads.length === 0 ? {} : { inactiveThreads }),
            ...(session.labelSeeds.size === 0
                ? {}
                : {
                      labelSeeds: Object.fromEntries(
                          [...session.labelSeeds].map(([turnId, seed]) => [turnId, { ...seed }])
                      )
                  }),
            ...(session.labelHighWater.size === 0
                ? {}
                : { labelHighWater: Object.fromEntries([...session.labelHighWater]) }),
            // F1/F4: the same three read-only fields `snapshot()` carries (see the notes there for
            // why each is omitted when empty and why the ceiling travels with the counts). The
            // compiled view is what the shell actually polls, so a streak a user can see has to be
            // on this surface too — otherwise "the provider has failed 3 times in a row" is only
            // answerable through `GET /sessions/:id`.
            ...(session.networkFailures.size === 0
                ? {}
                : {
                      networkFailures: Object.fromEntries([...session.networkFailures]),
                      networkFailureLimit: session.networkResumeLimit
                  }),
            ...(session.rollbacks.size === 0
                ? {}
                : {
                      turnRollbacks: Object.fromEntries(
                          [...session.rollbacks].map(([turnId, records]) => [
                              turnId,
                              records.map((record) => ({ ...record }))
                          ])
                      )
                  }),
            // Instruction text is deliberately absent here (see `viewDescriptorOf`):
            // the bar's `system` segment carries the COUNT, and the exact text is one
            // block detail away.
            harnessDefinition: viewDescriptorOf(session.definition),
            discoveredTools: [...session.harness.discoveredTools],
            turns,
            displays
        };
    }

    // The rail document: header + rows, NO trees. This is what makes `listViews()`
    // cheap where `list()` copies every event of every session.
    private viewSummaryOf(session: Session): SessionViewSummary {
        const turns: SessionViewSummary['turns'] = [];

        for (const turn of session.turns) turns.push(this.projectorFor(session, turn).summary());

        const pending = this.pendingCount(session);
        const threads = this.threadRoster(session);

        return {
            id: session.id,
            harness: session.preset.name,
            status: session.status,
            ...(pending === 0 ? {} : { queueDepth: pending }),
            model: session.harness.agent.model(),
            agentModels: Object.fromEntries(
                Object.entries(session.harness.agents).map(([name, brain]) => [name, brain.model()])
            ),
            createdAt: session.createdAt,
            updatedAt: session.updatedAt,
            ...(session.lastError !== undefined ? { lastError: session.lastError } : {}),
            ...(threads.length === 0 ? {} : { threadViews: threadViewsOf(threads) }),
            ...(session.labelHighWater.size === 0
                ? {}
                : { labelHighWater: Object.fromEntries([...session.labelHighWater]) }),
            harnessDefinition: viewDescriptorOf(session.definition),
            discoveredTools: [...session.harness.discoveredTools],
            turns
        };
    }

    getView(id: string): SessionView {
        return this.viewOf(this.require(id));
    }

    listViews(): SessionViewSummary[] {
        return [...this.sessions.values()].map((session) => this.viewSummaryOf(session));
    }

    // The lazy detail lookup: the EXACT recorded opening event and, when one was
    // recorded, the matching settled event. Served from the durable turn record
    // (`turn.events`), so the bytes are verbatim before and after a restart, and the
    // pairing comes from the projection that made them addressable — a `callId`
    // reused by a nested invocation of the same turn resolves to its own pair.
    stepDetail(id: string, turnId: string, stepId: string): TurnStepDetail {
        const session = this.require(id);
        const turn = session.turns.find((candidate) => candidate.id === turnId);

        if (turn === undefined) throw new SessionError(404, `Unknown turn "${turnId}" in session "${id}".`);
        if (typeof stepId !== 'string' || !/^\d+$/.test(stepId)) {
            throw new SessionError(400, 'A step id must be the recorded event index of the step.');
        }

        const index = Number(stepId);

        if (!Number.isInteger(index) || index < 0 || index >= turn.events.length) {
            throw new SessionError(404, `Unknown step "${stepId}" in turn "${turnId}".`);
        }

        // The step's own record supplies the section (identity scoping) and the
        // settled event's index; the events themselves come from the raw record.
        const display = this.projectorFor(session, turn).display();
        let sectionId: string | undefined;
        let resultStepId: string | undefined;
        let callId: string | undefined;

        for (const section of display.sections) {
            for (const node of section.nodes) {
                if (node.kind !== 'tool' && node.kind !== 'action') continue;
                if (node.id !== stepId) continue;

                sectionId = section.id;
                resultStepId = node.detail.resultStepId;
                callId = node.callId;
                break;
            }
            if (sectionId !== undefined) break;
        }

        if (sectionId === undefined) throw new SessionError(404, `Unknown step "${stepId}" in turn "${turnId}".`);

        const event = turn.events[index];
        const times = turn.eventTimes;

        const detail: TurnStepDetail = {
            sessionId: session.id,
            turnId,
            stepId,
            sectionId,
            ...(typeof callId === 'string' && callId.length > 0 ? { callId } : {}),
            opening: {
                index,
                ...(finiteAt(times?.[index]) ? { at: times[index] } : {}),
                event: copyEvent(event)
            }
        };

        const resultIndex = resultStepId === undefined ? undefined : Number(resultStepId);

        if (
            resultIndex !== undefined &&
            Number.isInteger(resultIndex) &&
            resultIndex >= 0 &&
            resultIndex < turn.events.length &&
            resultIndex !== index
        ) {
            detail.result = {
                index: resultIndex,
                ...(finiteAt(times?.[resultIndex]) ? { at: times[resultIndex] } : {}),
                event: copyEvent(turn.events[resultIndex])
            };
        }

        return detail;
    }

    // The lazy context-bar lookup (R8): ONE segment answered with its EXACT recorded
    // bytes. The METADATA comes from the compiled bar itself, so an answer can never
    // disagree with the segment that was clicked; the PAYLOAD comes from the durable
    // turn record (the segment's own recorded event range, the turn's prompt, the steer
    // it was minted from, or the recorded instruction source). Nothing here re-reads a
    // preview, so the route answers identically live, after a restart, and for a session
    // folded from a checkpoint whose journal is gone.
    blockDetail(id: string, turnId: string, blockId: string): TurnBlockDetail {
        const session = this.require(id);
        const turn = session.turns.find((candidate) => candidate.id === turnId);

        if (turn === undefined) throw new SessionError(404, `Unknown turn "${turnId}" in session "${id}".`);

        if (typeof blockId !== 'string' || blockId.length === 0) {
            throw new SessionError(400, 'A context block id must be the server-minted segment id.');
        }

        const display = this.projectorFor(session, turn).display();
        const section = display.sections.find((entry) => entry.context?.some((segment) => segment.id === blockId));
        const block = section?.context?.find((segment) => segment.id === blockId);

        if (section === undefined || block === undefined) {
            // Either it was never minted, or it belonged to a discarded attempt and was
            // removed by id — both are honest 404s, never a synthesized body.
            throw new SessionError(404, `Unknown context block "${blockId}" in turn "${turnId}".`);
        }

        const payload = blockPayloadOf(turn, section.agent, block, session.turnInstructionSources.get(turn.id));

        // T14: a steered segment's ONLY purpose is to answer with the text the user typed.
        // If the record cannot name that submit, this route must not answer "success" with
        // a body-less detail: the reader clicked a segment and got an empty panel. With the
        // durable text archive (../server/protocol.ts `SessionTurn.steerTexts`) every submit
        // the bar draws is resolvable, so this is the legacy-document case — a submit whose
        // audit entry the 64-entry ring has already truncated and that predates the archive.
        // A 404 says "this segment's text is not in this document", which the board shows as
        // an unavailable detail instead of an empty one.
        if (block.kind === 'user' && block.name === 'steer' && !('text' in payload)) {
            throw new SessionError(404, `The text of steered segment "${blockId}" is not in this turn's record.`);
        }

        return {
            ...block,
            sessionId: session.id,
            ...payload
        };
    }

    // The whole recorded turn, verbatim — the transcript copy/export surface, which
    // quotes raw events by design. Never part of the normal render path.
    rawTurn(id: string, turnId: string): SessionTurn {
        const session = this.require(id);
        const turn = session.turns.find((candidate) => candidate.id === turnId);

        if (turn === undefined) throw new SessionError(404, `Unknown turn "${turnId}" in session "${id}".`);

        return copyTurn(turn);
    }

    // Register a display observer. Same contract as `watch()`: the initial frame is
    // captured atomically with registration, `unsubscribe` detaches only, and never
    // cancels a task (the pump owns execution).
    watchView(id: string, emit: EmitView, close: () => void = () => {}): SessionViewWatch {
        const session = this.require(id);
        const watcher: ViewWatcher = { emit, close };

        session.viewWatchers.add(watcher);

        return {
            view: this.viewOf(session),
            unsubscribe: () => {
                session.viewWatchers.delete(watcher);
            }
        };
    }

    // Fan a display frame out. Same isolation rule as `publish`: every watcher gets
    // its OWN deep copy, a throwing or slow watcher is dropped, and nothing here can
    // cancel a turn or block the pump.
    private publishView(session: Session, item: SessionViewStreamItem): void {
        if (session.disposed || session.viewWatchers.size === 0) return;

        for (const watcher of [...session.viewWatchers]) {
            let frame: SessionViewStreamItem;

            try {
                frame = JSON.parse(JSON.stringify(item)) as SessionViewStreamItem;
            } catch {
                continue;
            }

            try {
                const result: unknown = watcher.emit(frame);

                if (result instanceof Promise) {
                    void result.catch(() => {
                        session.viewWatchers.delete(watcher);
                    });
                }
            } catch {
                session.viewWatchers.delete(watcher);
            }
        }
    }

    // The recorder's ops path: one `ops` frame per recorded event group.
    private publishViewOps(session: Session, turnId: string, at: number, ops: TurnDisplayOp[]): void {
        if (ops.length === 0) return;

        // T16: the ops list the recorder ALREADY produced rides to the hub by reference, so a
        // live display update adds no fold, no copy, and no snapshot to the run - and the
        // `turn_display` counter moves in the same instant the frame is fanned out.
        this.notifyStream({ kind: 'display.ops', sessionId: session.id, turnId, ops, at });

        this.publishView(session, { type: 'ops', turnId, at, ops });
    }

    // Mirror a RAW frame to the display surface. The raw stream is untouched (CLI,
    // embedders, existing tests); this is the only place a view frame is derived,
    // which is what keeps every lifecycle transition (queued/running/terminal,
    // command turns, cancel, thread and transcript mutations) covered for free.
    private mirrorView(session: Session, item: SessionStreamItem): void {
        if (session.disposed) return;

        // An observer count only gates the FAN-OUT and the expensive full-view build:
        // the projection state itself must settle on every transition, or a later
        // `getView` (a poll, a reload, a second tab) would serve a turn that already
        // ended with rows still "streaming".
        const watching = session.viewWatchers.size > 0;

        if (item.type === 'turn') {
            // The frame carries a COPY; the projection cache is keyed by the live
            // record (the projector reads status/updatedAt/usage off it).
            const live = session.turns.find((turn) => turn.id === item.turn.id);

            if (live === undefined) return;

            const projector = this.projectorFor(session, live);
            const ops: TurnDisplayOp[] = [];

            // A terminal turn must settle its rows the same way the live run's
            // terminal frame did; `settle` is idempotent, so a repeat emits nothing
            // beyond the row itself.
            if (isTerminalTurnStatus(item.turn.status)) {
                ops.push(...projector.settle(item.turn.status, item.turn.updatedAt));
            } else {
                ops.push({ op: 'turn', turnId: item.turn.id, summary: projector.summary() });
            }

            if (watching) this.publishViewOps(session, item.turn.id, item.turn.updatedAt, ops);

            return;
        }

        // A terminal/drain frame needs the whole compiled view, which is a full deep
        // copy: build it only for an observer that is actually waiting for it.
        if (!watching) return;

        if (item.type === 'snapshot') {
            this.publishView(session, { type: 'view', view: this.viewOf(session) });
            return;
        }

        if (item.type === 'failed') {
            this.publishView(session, { type: 'failed', error: item.error, view: this.viewOf(session) });
        }

        // `item.type === 'event'` needs no mirror: the recorder produced that event's
        // display ops already, and re-deriving them here would double-apply.
    }

    // -----------------------------------------------------------------------
    // Durable per-step journal (R4)
    // -----------------------------------------------------------------------

    // The journal exists only when the host runs with a database root; an in-memory
    // store keeps its previous (memory-only) behaviour exactly.
    private attachJournal(session: Session): HarnessJournal | undefined {
        if (this.persistence === undefined) return undefined;
        if (session.journal !== undefined) return session.journal;

        // D4: in worker mode the coordinator builds a READER only. `open()` is a write (it
        // creates the directory and appends the header line), and `append`/`flush`/`rewrite`
        // need the held fd - which the worker owns. Two append handles on one file are two
        // writers, so the store keeps this instance for `read()`/`exists()` (restore-side
        // merges, which stay synchronous by design) and asks the worker to open the log
        // through the queue.
        if (this.io !== undefined) {
            session.journal = new HarnessJournal(this.persistence.directory, session.id);
            this.io.queueJournalOpen(session.id);

            const queuedError = this.io.journalError(session.id);

            if (queuedError !== undefined)
                this.noteJournalError(session, `could not open the event journal: ${queuedError}`);

            return session.journal;
        }

        const journal = new HarnessJournal(this.persistence.directory, session.id);

        journal.open();
        session.journal = journal;

        const error = journal.error;

        if (error !== undefined) this.noteJournalError(session, `could not open the event journal: ${error}`);

        return journal;
    }

    private journalAppend(session: Session, turnId: string, index: number, at: number, event: HarnessEvent): void {
        // A removed/disposed session must not resurrect its own log: an in-flight run
        // can still record after `remove()` deleted the session (the same rule that
        // suppresses its publishes).
        if (session.disposed) return;

        // D4: the event recorder runs on EVERY progress frame, so this stays synchronous in
        // both modes. The append is posted in call order - the recorder's order IS the file's
        // order - and the receipt ('written', not 'durable') arrives later. Durability of the
        // tail is the terminal commit's fence or a `journal.flush`, never this call.
        if (this.io !== undefined) {
            this.io.queueJournalAppend(session.id, { turnId, index, at, event });

            const queuedError = this.io.journalError(session.id);

            if (queuedError !== undefined)
                this.noteJournalError(session, `could not append to the event journal: ${queuedError}`);

            return;
        }

        const journal = session.journal ?? this.attachJournal(session);

        if (journal === undefined) return;

        journal.append({ turnId, index, at, event });

        const error = journal.error;

        if (error !== undefined) this.noteJournalError(session, `could not append to the event journal: ${error}`);
    }

    private noteJournalError(session: Session, message: string): void {
        // Report each distinct failure once, so a persistently broken disk cannot
        // flood the reporter with one line per token.
        if (session.journalProblems.includes(message)) return;

        session.journalProblems.push(message);

        this.reportJournalFailure(`Session ${session.id}: ${message}`);
    }

    // D4: a worker-mode journal failure can also arrive on the client's reporter, from the
    // reply to an operation the store already forgot about (a queued rewrite or remove whose
    // failure lands a tick later). The store then knows only the session id, so the prefix is
    // the neutral one; the kind-specific prefixes inline uses ("could not append...", "could
    // not rewrite...") are still produced synchronously at each call site from
    // `io.journalError(id)`, and the raw message is identical in both modes.
    private noteWorkerJournalError(sessionId: string, message: string): void {
        const label = `could not write the event journal: ${message}`;
        const session = this.sessions.get(sessionId);

        // A session that is already gone still keeps its failure visible: inline, the last
        // error lives on the `HarnessJournal` instance, which outlives `remove()` the same way.
        if (session === undefined) {
            this.reportJournalFailure(`Session ${sessionId}: ${label}`);

            return;
        }

        this.noteJournalError(session, label);
    }

    // The shared tail of both journal-report paths: the aggregate list (what
    // `journalErrors` exposes) and the host reporter, neither of which may throw.
    private reportJournalFailure(report: string): void {
        if (!this.journalFailures.includes(report)) this.journalFailures.push(report);

        if (this.onPersistenceError === undefined) return;

        try {
            this.onPersistenceError(new Error(report));
        } catch {
            // The reporter is observational; it must never change a run.
        }
    }

    // READ-side problems are reported through the restore channel (they are about
    // what was saved, not about a write that failed now).
    private surfaceJournalProblems(session: Session, problems: readonly JournalProblem[]): void {
        for (const problem of problems) {
            const label = problem.tail
                ? `tolerated truncated tail on line ${problem.line}: ${problem.reason}`
                : `journal corruption at line ${problem.line} (${problem.kind}): ${problem.reason}`;

            this.noteJournalError(session, label);
        }
    }

    // Checkpoint with a bounded interval. Every event is journal-appended
    // unconditionally, so the interval only decides how often the FULL document is
    // rewritten; the strict (`persistOrThrow`) and terminal saves are unchanged and
    // still land at every structural transition.
    //
    // T22 F1: this is now the single throttle for EVERY best-effort document rewrite of a
    // live session — the recorder's per-step checkpoint, the command recorder's, the
    // turn-start commit, and the core state-change observer, which used to bypass the gate
    // completely. Because all of them stamp the SAME `session.checkpointAt`, a burst of
    // state changes inside one interval produces at most ONE whole-document write, however
    // many mutations caused it. `force` is the escape hatch a caller uses when it must
    // commit now without throwing: the trailing timer below (T25) is the only caller today,
    // because the deferred write has already waited out the interval.
    private checkpoint(session: Session, force = false): void {
        if (this.persistence === undefined) return;

        const now = Date.now();

        // T22 F1: the cold-start anchor keeps the FIRST mutation boundary of a session (or of
        // a session after a restore) durable however fast it follows the create/turn-start
        // commits — the interval alone would otherwise swallow it, and with it the two
        // mutation-boundary contracts ./persistence.test.ts pins.
        const anchor = session.firstCommitPending;

        if (!force && !anchor && now - session.checkpointAt < VIEW_CHECKPOINT_INTERVAL_MS) {
            // T25: "gated" must not become "unwritten". The interval decides WHEN the document
            // is rewritten, never WHETHER a committed change ever reaches the file, so the
            // deferred write is scheduled for the rest of the window.
            this.scheduleCheckpoint(session, VIEW_CHECKPOINT_INTERVAL_MS - (now - session.checkpointAt));

            return;
        }

        this.clearCheckpointTimer(session);

        session.firstCommitPending = false;
        session.checkpointAt = now;
        this.persistBestEffort();
    }

    // T25: the trailing write of the throttle (why the gate alone is not enough).
    //
    // A gated change is only "lost for at most one interval" if something eventually writes.
    // Nothing does when the session goes quiet at exactly that moment, and the three real
    // cases are not hypothetical: a tool that hangs (no further event, so not even the
    // recorder's interval checkpoint fires), a plugin diagnostic recorded at `turn.before`
    // (./plugins-api.test.ts pins that the NEXT state change journals it), and an in-place
    // lane commit that lands after its run settled (./workers/lane-worker.test.ts). With a
    // pure gate the document then stays as stale as it was at the last commit for as long as
    // the session lives — an UNBOUNDED regression, not the bounded one this file promises.
    //
    // So the timer performs the deferred write UNCONDITIONALLY rather than re-running the
    // gate: re-evaluating `now - checkpointAt` with a mocked clock (`pinTaskClock` in
    // ./persistence.test.ts freezes `Date.now`) would drop the change again forever, which is
    // exactly how the two mutation-boundary pins broke. One pending timer per session: while a
    // burst runs, the 12 gated state changes of a tool round share the ONE flush, so the
    // write rate stays at most one whole-document commit per interval (the contract
    // ./persistence-coalescing.test.ts counts).
    private scheduleCheckpoint(session: Session, delayMs: number): void {
        if (session.checkpointTimer !== undefined) return;

        session.checkpointArmedAt = Date.now();
        session.checkpointTimer = setTimeout(
            () => {
                session.checkpointTimer = undefined;
                session.checkpointArmedAt = undefined;

                // A session that went away, a store that is restoring, and a store that is closing
                // all refuse a write anyway (`persistBestEffort` guards the last two); say so here
                // so the deferred commit is not attempted into a document that no longer exists.
                if (session.disposed || this.loading || this.shuttingDown) return;

                this.checkpoint(session, true);
            },
            Math.max(0, delayMs)
        );

        // Same rule as the lane drain timer (see the `setTimeout(wake, remaining)` at
        // :10570): a pending checkpoint is work the process may legitimately die with,
        // so it must not hold the event loop open.
        session.checkpointTimer.unref?.();
    }

    // T25: drops a pending trailing write. Called when the state it was going to commit has
    // reached the file some other way (an immediate or forced `checkpoint`, a successful
    // strict commit that already contains it) and at teardown.
    private clearCheckpointTimer(session: Session): void {
        if (session.checkpointTimer === undefined) return;

        clearTimeout(session.checkpointTimer);
        session.checkpointTimer = undefined;
        session.checkpointArmedAt = undefined;
    }

    // Merge the durable log with the loaded checkpoint (see the rules on the method
    // body), then fold the compiled state so the process starts with a warm cache.
    private restoreProjections(session: Session): void {
        this.mergeJournal(session);
        this.foldProjections(session);
    }

    private foldProjections(session: Session): void {
        const context = this.displayContext(session);

        session.projections.clear();
        session.blockCache.clear();

        for (const turn of session.turns) {
            session.projections.set(turn.id, refoldTurn(turn, context));
        }
    }

    private mergeJournal(session: Session): void {
        const journal = this.attachJournal(session);

        if (journal === undefined) return;

        const read = journal.read();

        // No journal directory: a database written before R4. Its checkpoint turns
        // already carry every event, so legacy restore is byte-for-byte unchanged.
        if (read.missing) return;

        this.surfaceJournalProblems(session, read.problems);

        // F4 (2026-11-17): re-adopt the abandoned-attempt records the file holds.
        //
        // WHY THIS IS LOAD-BEARING. The journal is the only store that carries a dropped tail in
        // full, and `compactJournal` publishes EXACTLY what `session.journalRollbacks` holds. So a
        // restore that ignored these lines would delete every earlier abandonment from the file the
        // first time any turn in this session is re-run — the same evidence loss F4 exists to stop,
        // one restart later.
        //
        // WHAT IS DELIBERATELY NOT DONE: these records are never folded into `turn.events` (the
        // fold below reads `read.events` only). A rolled-back attempt's frames staying OUT of the
        // live history is the meaning of the rollback; re-projecting them would resurrect the ghost
        // steps the in-place requeue exists to remove. Capped from the newest end with the same
        // bound `recordRollback` enforces, so a restore cannot hand the next rewrite an unbounded
        // payload.
        session.journalRollbacks = read.rollbacks.slice(-JOURNAL_ROLLBACK_LIMIT);

        const logged = new Map<string, JournalEventRecord[]>();

        for (const record of read.events) {
            const bucket = logged.get(record.turnId);

            if (bucket === undefined) logged.set(record.turnId, [record]);
            else bucket.push(record);
        }

        for (const turn of session.turns) {
            const records = logged.get(turn.id);

            if (records === undefined) continue;

            logged.delete(turn.id);

            // Start from the CHECKPOINT: a turn keeps every record it had, even if
            // the journal never saw it (a truncated or compacted log must never lose
            // a step the document still holds).
            const merged = new Map<number, { event: HarnessEvent; at: number | undefined }>();

            for (let index = 0; index < turn.events.length; index += 1) {
                merged.set(index, { event: turn.events[index], at: turn.eventTimes?.[index] });
            }

            for (const record of records) {
                const existing = merged.get(record.index);

                if (existing === undefined) {
                    merged.set(record.index, { event: record.event, at: record.at });
                    continue;
                }

                // A journal line is written BEFORE the document is rewritten, so on a
                // conflict the journal is the newer byte. Compare cheaply first.
                if (existing.at === record.at && existing.event === record.event) continue;
                if (JSON.stringify(existing.event) === JSON.stringify(record.event) && existing.at === record.at)
                    continue;

                merged.set(record.index, { event: record.event, at: record.at });
            }

            const indexes = [...merged.keys()].sort((left, right) => left - right);
            const events: HarnessEvent[] = [];
            const times: number[] = [];
            let timed = false;

            for (const index of indexes) {
                const entry = merged.get(index) as { event: HarnessEvent; at: number | undefined };

                events.push(entry.event);
                times.push(finiteAt(entry.at) ? (entry.at as number) : 0);
                if (finiteAt(entry.at)) timed = true;
            }

            turn.events = events;
            turn.eventTimes = timed ? times : undefined;
        }

        // A turn the document never saw: its prompt was lost with the write that
        // failed, but its STEPS survived in the log. Recover it as an interrupted
        // turn rather than dropping the work — and say so.
        for (const [turnId, records] of logged) {
            const first = records[0];
            const last = records[records.length - 1];
            const events: HarnessEvent[] = [];
            const times: number[] = [];
            let timed = false;

            for (const record of records) {
                events.push(record.event);
                times.push(record.at);
                if (finiteAt(record.at)) timed = true;
            }

            const recovered: SessionTurn = {
                id: turnId,
                index: session.turnSequence++,
                // The prompt lived only on the turn record, and the record never
                // reached a document. Empty is the honest answer, not a guess.
                prompt: '',
                status: 'error',
                ...(finiteAt(first.at) ? { startedAt: first.at } : {}),
                updatedAt: finiteAt(last.at) ? last.at : first.at,
                events,
                ...(timed ? { eventTimes: times } : {})
            };

            session.turns.push(recovered);
            session.projections.delete(turnId);
            this.noteJournalError(
                session,
                `recovered turn ${turnId} from the event journal: its record was never checkpointed, so its prompt is unknown`
            );
        }

        if (logged.size > 0) {
            session.status = 'error';
            session.lastError = session.lastError ?? INTERRUPTED_MESSAGE;
        }
    }

    // Replace the log with exactly what the live records hold. RETIRED CALLERS (R2): a thread
    // DELETION used to compact after its purge, and a reset used to; neither does any more, because
    // neither removes a turn row — a deletion marks the conversation and keeps every turn, and a reset
    // drops the records wholesale rather than event by event. The one caller left is
    // `requeueTurnInPlace` (both its success path and its rollback), which compacts AFTER the
    // in-memory rollback so its stale steps cannot be replayed onto a restart as ghost steps.
    //
    // WHAT THE NEW FILE CONTAINS (F4 — it no longer holds only the turn being re-run). The old
    // rewrite took a `turnIds` filter and wrote just those turns, which silently dropped every
    // OTHER conversation's event lines (they survived only in the session shard, so a journal
    // rebuild could no longer see them), and it ran BEFORE the rollback while the recorder had
    // already written the abandoned attempt's frames into the live row — so it re-published the
    // tail it was meant to remove, and a persist failure left events beyond the row's `checkpoint`
    // boundary with nothing to explain them. It now emits:
    //   - the live event records of EVERY turn of EVERY conversation, so no turn's history is ever
    //     dropped by someone else's resume, and
    //   - one `rollback` line per recorded abandoned attempt (see `recordRollback`), so the dropped
    //     tail — including its terminal `error` frame — stays recoverable in the file.
    private compactJournal(session: Session): void {
        // D4: which thread holds the handle decides who writes. Inline needs the session's own
        // `HarnessJournal` (and does nothing without one); worker mode has no writer handle on
        // this thread at all, so the rewrite is QUEUED for the thread that owns the fd. The
        // queue keeps it ordered against the checkpoint that follows it, and a rewrite is
        // atomic there (tmp + fsync + rename), so the durability claim is the same.
        const inline = this.io === undefined ? session.journal : undefined;

        if (this.io === undefined && inline === undefined) return;

        const events = journalEventRecordsOf(session);
        const rollbacks = session.journalRollbacks;

        if (this.io === undefined && inline !== undefined) {
            inline.rewrite([...events, ...rollbacks]);

            const error = inline.error;

            if (error !== undefined) this.noteJournalError(session, `could not rewrite the event journal: ${error}`);

            return;
        }

        // Worker mode: the coordinator's rewrite channel carries EVENT records (that is the protocol
        // message this package owns, ./workers/io-protocol.ts), so the abandoned tails cannot travel
        // with them. Their evidence rides in the session shard instead — `session.rollbacks` keeps
        // every dropped `error` frame durably — while a bounded copy of the frames themselves stays
        // in the journal shard (`session.journalRollbacks`), which is the file the io worker will
        // rebuild on demand. The worker's own file keeps every live event record, so the committed
        // head of the attempt is unchanged there.
        this.io?.queueJournalRewrite(session.id, events);

        // The mirror of `journal.error` for the session, read the same instant the inline path
        // would read its own handle: a rewrite that already failed is reported here, and a
        // later one arrives through `onJournalError`.
        const queuedError = this.io?.journalError(session.id);

        if (queuedError !== undefined)
            this.noteJournalError(session, `could not rewrite the event journal: ${queuedError}`);
    }

    // RECORD THE ATTEMPT THAT IS ABOUT TO BE ABANDONED (F4).
    //
    // WHY THIS EXISTS. `requeueTurnInPlace` splices every event after the last `attempt_commit`
    // out of the turn record, and `compactJournal` then rewrites the log from the SURVIVING
    // records. Both were correct about the resumed row and both were destroying the evidence: the
    // abandoned attempt's streamed steps AND its terminal `error` frame left the record and the
    // file at the same instant, so a session that had been auto-resumed twice could no longer
    // answer "what actually killed those runs" — that is the whole reason F1 needs the counter to
    // be durable, and the reason a resumed thread's history was unrecoverable.
    //
    // WHAT IT WRITES, and why the two copies are not the same size:
    //   - the JOURNAL (inline mode) gets the FULL dropped tail, in order, including the terminal
    //     `error` frame, as one `rollback` line (./journal.ts `JournalRollbackRecord`). The file is
    //     the big store; this is what makes the tail recoverable, and the next rewrite re-emits it
    //     (see `compactJournal`) instead of erasing it.
    //   - the CHECKPOINT (the session shard, via `sessionRecord`) gets a BOUNDED summary: the
    //     boundary, the count, the reason, and every dropped `error` frame. Shards are re-read on
    //     every restore, so they must stay small — the `error` frames are the part a human needs.
    //     This copy is also the ONLY one worker mode gets, because the coordinator's rewrite
    //     channel carries event records only (./workers/io-protocol.ts).
    //
    // ORDERING. Called BEFORE the splice's durability fence and BEFORE the rewrite: the line is on
    // disk before the truncation can be observed, and `compactJournal` re-emits every record this
    // method has registered, so the file and the list cannot disagree.
    //
    // WHAT A FAILURE MEANS. A refused append (journal in error state) is noted, never thrown: the
    // resume is the user's recovery action, and it must not fail because the evidence copy could
    // not be written. The checkpoint copy is still taken, so the summary survives.
    private recordRollback(
        session: Session,
        turn: SessionTurn,
        boundary: number,
        droppedEvents: SessionTurnEvent[],
        droppedTimes: number[] | undefined,
        reason?: string
    ): void {
        const at = Date.now();

        // WHY THE ATTEMPT DIED, in the store's own words. A turn record carries no error field
        // (./protocol.ts `SessionTurn`): the failure IS the terminal `error` frame the recorder
        // wrote — and that frame is sitting in the tail being dropped. So the reason is read out of
        // the tail before it leaves; otherwise this method saves the evidence of a failure while
        // throwing away its cause. A host-initiated resume of a run that was STOPPED (not failed)
        // has no such frame and gets the neutral sentence.
        let reasonText = reason;

        for (let index = droppedEvents.length - 1; reasonText === undefined && index >= 0; index -= 1) {
            const frame = droppedEvents[index];

            if (frame.type === 'error') reasonText = frame.error.message;
        }

        if (reasonText === undefined) reasonText = ROLLBACK_REASON_RESUMED;

        // The full tail, keyed by the index each frame held in the abandoned attempt, so a reader
        // can place it against the committed head without guessing the order.
        const entries: JournalRollbackEntry[] = droppedEvents.map((event, index) => ({
            index,
            at: droppedTimes?.[index] ?? at,
            event
        }));

        const journal = this.io === undefined ? session.journal : undefined;

        if (journal !== undefined) {
            const appended = journal.appendRollback({
                turnId: turn.id,
                at,
                boundary,
                reason: reasonText,
                events: entries
            });

            if (!appended) {
                this.noteJournalError(session, 'could not record the abandoned attempt in the event journal');
            } else {
                session.journalRollbacks.push({
                    type: 'rollback',
                    v: HARNESS_JOURNAL_VERSION,
                    turnId: turn.id,
                    at,
                    boundary,
                    reason: reasonText,
                    events: entries
                });

                // Registered so the rewrite that follows (and every rewrite after it) re-emits the
                // line. Capped by dropping the OLDEST evidence: the newest abandoned attempts are
                // the ones an operator is debugging. The caller's `compactJournal` — which always
                // runs next, in the same tick — is what makes the FILE match this list; until it
                // does, the log may hold one line more than the store remembers, and the restore
                // ignores rollback lines entirely, so a duplicate is inert.
                if (session.journalRollbacks.length > JOURNAL_ROLLBACK_LIMIT) {
                    session.journalRollbacks = session.journalRollbacks.slice(-JOURNAL_ROLLBACK_LIMIT);
                }
            }
        }

        // The bounded checkpoint copy. Only a thread's ABANDONED attempts are recorded this way, and
        // only the last `TURN_ROLLBACK_LIMIT` of them per turn; `error` frames are kept verbatim and
        // every other frame is reduced to its count, because the count is all the shard needs to
        // state how much evidence the journal is holding.
        const errors = entries
            .filter((entry) => entry.event.type === 'error')
            .map((entry) => entry.event as SessionTurnEvent)
            .slice(-TURN_ROLLBACK_LIMIT);

        const summary: SessionRollbackRecord = {
            at,
            boundary,
            droppedEvents: droppedEvents.length,
            reason: reasonText.slice(0, ROLLBACK_REASON_LIMIT),
            ...(errors.length === 0 ? {} : { errors })
        };

        const kept = [...(session.rollbacks.get(turn.id) ?? []), summary].slice(-TURN_ROLLBACK_LIMIT);

        session.rollbacks.set(turn.id, kept);
    }

    // UNDO `recordRollback` after a persist failure (see `requeueTurnInPlace`'s catch). The event
    // tail is pushed back onto the row by the caller, so the rollback this record describes did not
    // happen — leaving the line registered would have the next rewrite publish a tail that the live
    // record holds again, i.e. the same double-fold the fix exists to prevent. The journal's copy is
    // dropped by the rewrite that follows (it re-emits only what is registered here); the checkpoint
    // copy is dropped now, because `sessionRecord` is what the next persist writes.
    private undoRollback(session: Session, turnId: string): void {
        session.journalRollbacks = session.journalRollbacks.filter((record) => record.turnId !== turnId);

        const kept = (session.rollbacks.get(turnId) ?? []).slice(0, -1);

        if (kept.length === 0) session.rollbacks.delete(turnId);
        else session.rollbacks.set(turnId, kept);
    }

    // PATCH /sessions/:id — retarget the model of one or more agents in THIS live
    // session (R2: the model of an existing agent may change at any time).
    //
    // Nothing is rebuilt: the harness, its history, its enabled tools, and its
    // turns are untouched, so the change takes effect on the NEXT request of the
    // affected agent (an in-flight request keeps the model it started with; see
    // `requestModel` in ../src/core/agent.ts).
    //
    // Rules:
    //   - MERGE, not replace (unlike PATCH /harnesses/:name): an agent absent from
    //     the map keeps the model it currently runs, so changing one dropdown
    //     cannot silently reset its siblings. An empty map is therefore a 400 —
    //     it would change nothing.
    //   - Every named agent must be a member of this session's harness, and every
    //     value must be a valid model id. Validation reuses the registry's
    //     normalizeAgentModels, so the two mutation surfaces cannot disagree about
    //     what an id is; its HarnessRegistryError is re-wrapped as a SessionError
    //     so callers/tests here only ever see one session error type.
    //   - ALL-OR-NOTHING: the whole map is validated into `resolved` before any
    //     brain is touched, so a rejected patch leaves every agent on its previous
    //     model.
    //   - ALLOWED WHILE BUSY (a streaming run or a manual tool call). Changing a
    //     model does not mutate the harness structure the way a manual tool call
    //     does, so the single-flight gate does not apply and no run is aborted.
    //   - `definition` stays FROZEN: it records what the session was created with.
    //     `model`/`agentModels` in a snapshot are derived from the live brains, so
    //     they report what the session runs NOW.
    // D4 (worker IO): ASYNC because the write is durable BEFORE the response. Inline this
    // still returns after the synchronous rename; with an IO client it resolves on the
    // worker's receipt for THIS document (./workers/io-client.ts, contract 1). A caller that
    // drops the await cannot claim the mutation survived a restart.
    async setAgentModels(id: string, agentModels: unknown): Promise<SessionSnapshot> {
        const session = this.require(id);

        // Members are exactly the agents a snapshot reports, so a key the client
        // can see in `agentModels` is a key this accepts, and nothing else is.
        const members = Object.keys(session.harness.agents);

        let resolved: Record<string, string>;

        try {
            resolved = normalizeAgentModels(agentModels, members);
        } catch (error) {
            // Translate the registry's error into this store's error type; the
            // message (which names the offending agent) is already correct.
            if (error instanceof HarnessRegistryError) {
                throw new SessionError(error.status, error.message);
            }
            throw error;
        }

        // `{}` validates but changes nothing: reject it instead of reporting a
        // success that did not happen.
        if (Object.keys(resolved).length === 0) {
            throw new SessionError(400, 'A patch must change at least one agent model.');
        }

        // Apply only after every entry validated. `agent.model(value)` is the
        // mutable accessor (src/core/agent.ts); it updates the brain in place.
        // Keep the previous models so a failed write can restore them: a PATCH
        // must not report a change the next restart forgets.
        const previous: Record<string, string> = {};

        for (const [name, model] of Object.entries(resolved)) {
            previous[name] = session.harness.agents[name].model();
            session.harness.agents[name].model(model);
        }

        session.updatedAt = Date.now();

        try {
            // Capture a fresh snapshot when the harness has no active operation; a
            // mid-run PATCH is still durable because the record carries the live
            // model map separately from the snapshot.
            if (!session.busy) session.core = session.harness.snapshot();
            await this.persistOrThrow();
        } catch (error) {
            for (const [name, model] of Object.entries(previous)) {
                session.harness.agents[name].model(model);
            }

            if (!session.busy) session.core = session.harness.snapshot();
            throw error;
        }

        return this.snapshot(session);
    }

    // -----------------------------------------------------------------------
    // T27: session-scoped AGENT BINDINGS
    // -----------------------------------------------------------------------
    //
    // WHAT THIS IS, AND WHY IT IS NOT A REBUILD
    // -----------------------------------------
    // A session's team used to be fixed at `POST /sessions`: whatever the harness definition
    // listed. These three operations let one conversation gain a member, lose one, or retune
    // what a member's prompt says, WITHOUT touching the conversation itself. The alternative
    // every caller had was a history reset — the runtime's only wholesale text write was
    // `setThreadMessages`, which replaces a committed transcript to change a prompt — so a
    // retitled member cost the session its memory. It does not any more.
    //
    // THREE COPIES OF THE TRUTH MOVE TOGETHER, IN THIS ORDER:
    //   1. the live runtime (`harness.addAgent`/`removeAgent`/`setAgentInstruction`) — what
    //      the next turn actually runs, and the source every live read reports;
    //   2. `session.preset` (a fresh LOCAL copy, never the registry object) — what a restart
    //      rebuilds the team from, because `restoreSession` falls through to
    //      `presetFromRecord(record.preset, …)` the moment this copy differs from the registry
    //      entry, and that factory seeds each member from its trusted profile with exactly the
    //      `agentModels`/`agentInstructions` maps written here;
    //   3. `session.definition` (also a fresh copy) — what the roster read enumerates
    //      (`api-reads.sessionAgentRowsOf` iterates `definition.agents`, and
    //      `getSessionAgentInstruction` gates membership on it).
    // Doing 1 without 2 gives a session that works until the next restart and then loses the
    // member; 2 without 1 answers a read with a brain that does not exist. 3 is what makes the
    // binding visible to the contract at all.
    //
    // WHAT STAYS FROZEN: `definition.agentModels`/`definition.agentInstructions` are the
    // CREATION-time inherited baseline — that is what `SessionAgentBinding.inherited_model`
    // reports — so a session override writes `preset.agentModels`/`preset.agentInstructions`
    // only. Membership (`agents`) and authority (`ranks`) are the only definition fields a binding
    // is allowed to change, because the roster budget in the contract is defined over `agents` and
    // the delegation graph is derived from `ranks`.
    //
    // THE IDENTITY RULE (`name` must equal `profile`)
    // -----------------------------------------------
    // `CreateSessionAgentRequest` carries both, so a client may ask for a member called
    // `extra` bound to profile `instruct`. That cannot be honoured across a restart: the team
    // a session rebuilds from is the preset's `agents` NAME LIST (with authority from `ranks`),
    // and each name is
    // resolved through `agentFromProfile(name)` (./harnesses/toolbox.ts), so a roster key that
    // is not itself a trusted profile id makes the restored session throw and get DROPPED. A
    // rename would also silently change which profile the next build resolves. The store
    // therefore refuses the mismatch up front instead of creating a session that cannot load.
    //
    // R7 EXCEPTION — A NAME THAT IS NOT A PROFILE AT ALL: the rule above is about a MISMATCH
    // between two spellings, not about an invented identity. A roster key no profile describes
    // (`localizer`, `ops-bot`, …) is now a SESSION-DEFINED agent: its base instruction is stored
    // in `preset.customAgents`, `agentsFromProfiles` builds it from that entry instead of from a
    // profile, and the same map makes the restart rebuild identical. An arbitrary name therefore
    // survives a restart for exactly the same reason a profile binding does — the durable map
    // states it — so the refusal stays reserved for the case that genuinely cannot resolve.
    //
    // PROTECTED MEMBERS: the entry agent is never removable (it is the entry point, and
    // `harness.name`/`handle.agent` point at it), and `session.definition.entry` is never
    // replaced by a binding — promoting a member is a harness-definition edit
    // (`PATCH /harnesses/{name}`), not a session-scoped binding.
    //
    // R6 REMOVAL GUARD — A SAVED SESSION OWNS ITS HISTORY: an agent that still owns a host
    // conversation is NOT detached (`removeSessionAgent` answers 409 naming the ids). Deleting a
    // member used to delete those conversations behind the caller's back, which threw away
    // transcripts the request never named; the user deletes the threads first and the roster
    // second. `api-reads.sessionAgentRowsOf` reports the same predicate as the row's `deletable`
    // flag, and ./harness.ts `removeAgent` states it a third time as the runtime's backstop, so
    // no caller can strand a conversation from either side.
    //
    // WHY THE IDLE GATE IS TOTAL: these writes change structure the run loop reads (the
    // delegate allowlist, the per-request declaration list, the agent roster a snapshot
    // enumerates). `busyOrPending` covers a legacy run, an active lane, AND accepted-but
    // -unstarted turns, so a binding can never land between "a turn has read the roster" and
    // "the same turn calls a member that just left". A 409 is retryable on a settled session;
    // an unsafe history reset would have been silently destructive.

    // The contract's roster budget (src/shared/harness-api.ts:1691 states "the 64-binding
    // roster budget"), and the same instruction ceiling the harness-definition PATCH applies
    // (./harnesses/registry.ts:148). Named here because the store is the component that
    // decides what its own document may hold.
    private readonly maxSessionAgents = 64;
    private readonly maxAgentInstructionChars = 8_000;

    // B3 R15 — the rank recorded for a new member when NEITHER the caller nor the runtime names
    // one: the LOWEST authority in the scale, never an inherited middle rank. The runtime owns the
    // documented default for a rank-less registration (../types `Harness.addAgent` — one rank below
    // the lowest explicitly configured rank), and `addSessionAgent` reads that resolved value back
    // off the handle; this constant is only the fallback for a handle that reports no `ranks` at all
    // (a scripted test harness), and it is the same statement an unlisted name resolves to
    // everywhere else (./api-reads.ts `rankOfMember`, ./turn-projector.ts `rankOfAgent`). Derived
    // from `AGENT_RANKS` (the one source, ../types/index.ts:1501), never a literal.
    private readonly defaultBindingRank: AgentRank = AGENT_RANKS[AGENT_RANKS.length - 1];

    // The gate every binding write shares. `pendingCount` is included deliberately: a queued
    // turn has already been accepted against the CURRENT roster.
    private assertBindingIdle(session: Session, operation: string): void {
        if (this.busyOrPending(session)) {
            throw new SessionError(
                409,
                `Cannot ${operation} while session "${session.id}" has a live run or queued work; wait for it to settle or cancel it first.`
            );
        }
    }

    // Everything a binding write can change, captured BEFORE it mutates. `core` is the runtime
    // half: `harness.restore(previousCore)` is the one structure-level undo the runtime offers,
    // and it is safe precisely because the idle gate above proved no run owns this harness.
    private captureBindingState(session: Session): {
        preset: HarnessPreset;
        definition: HarnessDescriptor;
        sessionAgents: string[];
        core: HarnessSnapshot;
        updatedAt: number;
    } {
        return {
            preset: session.preset,
            definition: session.definition,
            sessionAgents: [...session.sessionAgents],
            core: session.core,
            updatedAt: session.updatedAt
        };
    }

    // Put the session back exactly as it was after a FAILED durable commit. The document was
    // never replaced (`persistOrThrow` throws before the rename), so a restart already agrees
    // with this state; only memory has to be rewound.
    private rollbackBindingState(
        session: Session,
        previous: {
            preset: HarnessPreset;
            definition: HarnessDescriptor;
            sessionAgents: string[];
            core: HarnessSnapshot;
            updatedAt: number;
        }
    ): void {
        session.preset = previous.preset;
        session.definition = previous.definition;
        session.sessionAgents = previous.sessionAgents;
        session.updatedAt = previous.updatedAt;

        try {
            session.harness.restore(previous.core);
        } catch {
            // A restore of a snapshot THIS harness produced cannot reasonably fail; if it does,
            // the caller already has its 500 and the durable document is still the truth. The
            // next restart replays that document, so the failed write is still not observable.
        }

        session.core = previous.core;
    }

    // Rewrite the two metadata copies for one binding change. `removed` drops the member from the
    // roster list, from the RANK map, and from BOTH override maps plus the session-defined agent
    // map; `added` appends it to `agents` and records its rank in `ranks`.
    //
    // RANK REWRITE — the definition's old delegation list is gone, so a binding no longer edits one: the
    // roster is `agents` and authority is `ranks`, and delegation targets are DERIVED from rank
    // (a member may call strictly lower ranks — ../types `isLowerRank`). Order stays entry-first:
    // the ENTRY agent is position 0 by construction, and every bound member is appended after it
    // in binding order. That order is routing/display metadata, NOT authority — any number of
    // members may hold Rank A, and being first does not make a member Rank A.
    //
    // `rank` is stated only when the caller asked for one; this helper never guesses an authority.
    // A REMOVED member's rank goes with it, which is load-bearing for the restart: `ranks` is what
    // rebuilds the delegation graph, and a stale key would hand a detached agent authority it no
    // longer has.
    //
    // R7: `customInstruction` is the BASE text of a session-defined agent — the entry
    // `agentsFromProfiles` rebuilds that member from (./harnesses/toolbox.ts). It is stated only
    // when the member being ADDED is not a catalogue profile; a profile binding leaves it
    // `undefined`, which keeps the map exactly as it was (so a bound profile member never
    // appears in it, and a custom member's base survives a later instruction PATCH — the PATCH
    // records the raw override in `agentInstructions`, and that map wins over the base by the
    // documented precedence).
    private applyBindingMaps(
        session: Session,
        agent: string,
        change: {
            added?: boolean;
            removed?: boolean;
            rank?: AgentRank;
            model?: string | null;
            instruction?: string | null;
            customInstruction?: string;
            // U6: the member's EFFECTIVE preset-history band. This map is the seed source a
            // RESTART rebuilds from (`presetFromRecord` feeds it back to `agent({ prefix })`), so
            // it must always say what the live brain holds. HOW A RESTORE ARRIVES IS THE POINT:
            // the runtime has no inherit layer, so the CALLER resolves one before calling here —
            // `setSessionAgentPrefix` reads the frozen definition's own band (the
            // `HarnessDescriptor` copy, which no session write touches), detaches it turn by turn,
            // and hands THAT ARRAY to this field. A `null` therefore never carries a restore today;
            // it is only the detach half (`removed`) and the belt for a future caller that wants to
            // drop the key without naming a band, and dropping the key is the same statement as
            // "no band at all".
            prefix?: HarnessPrefixTurn[] | null;
        }
    ): void {
        const keep = (list: readonly string[]): string[] =>
            change.removed === true ? list.filter((entry) => entry !== agent) : [...list];

        const withAgent = (list: readonly string[]): string[] => {
            const next = keep(list);

            // Appended after the entry agent, which is already first by construction (order is
            // routing metadata, not authority — see the note above).
            if (change.added === true && !next.includes(agent)) next.push(agent);

            return next;
        };

        const override = (
            map: Record<string, string> | undefined,
            value: string | null | undefined
        ): Record<string, string> => {
            const next: Record<string, string> = { ...(map ?? {}) };

            if (value === null || change.removed === true) delete next[agent];
            else if (typeof value === 'string') next[agent] = value;

            return next;
        };

        const previous = session.preset;
        const models = override(previous.agentModels, change.model);
        const instructions = override(previous.agentInstructions, change.instruction);

        // R7: the session-defined agent map, rebuilt from the previous copy so an unrelated
        // binding never drops another member's base text. `removed` deletes the key — that is
        // what makes a detach final — and `customInstruction` is the only writer of a new entry.
        const customs: Record<string, string> = { ...(previous.customAgents ?? {}) };

        if (change.removed === true) delete customs[agent];

        if (change.removed !== true && change.customInstruction !== undefined) {
            customs[agent] = change.customInstruction;
        }

        // U6: the preset-history map, rebuilt from the previous copy so one member's band write
        // never drops another member's. Two writers reach this field, and neither of them asks the
        // map to "inherit" anything:
        //   - an ARRAY, empty or not, WRITES the key — a band the session owns, and `[]` is the
        //     stated choice "this member seeds no history" (the contract's explicit clear), so it
        //     survives a restart instead of reverting to what the template seeds. This is also how
        //     a `null` request lands: `setSessionAgentPrefix` resolves that request into the
        //     frozen definition's OWN band and writes the resolved array, which is what keeps the
        //     durable preset and the live transcript seeding the same turns after the undo;
        //   - `removed` (a detach) DELETEs the key, so a member this conversation detached leaves
        //     nothing for `presetFromRecord` to rebuild. `null` deletes it too, and no caller
        //     passes one today — it is the same statement as "no band at all", kept as the honest
        //     shape for a caller that wants to drop the key without naming a band.
        // Each surviving band is copied turn-by-turn: the caller's array (a parsed request body)
        // must not stay aliased inside the durable preset.
        const bands: Record<string, HarnessPrefixTurn[]> = Object.fromEntries(
            Object.entries(previous.agentPrefixes ?? {}).map(([member, turns]) => [
                member,
                turns.map((turn) => ({ role: turn.role, content: turn.content }))
            ])
        );

        if (change.removed === true || change.prefix === null) delete bands[agent];

        if (change.removed !== true && Array.isArray(change.prefix)) {
            bands[agent] = change.prefix.map((turn) => ({
                role: turn.role,
                content: turn.content
            }));
        }

        // RANK map, rebuilt from the previous copy so one binding never drops another member's
        // authority. `removed` deletes the key (what makes a detach final) and `rank` is the only
        // writer of a new one — this helper never invents a rank for a member it was not given.
        // Unlike the three override maps above, the map is ALWAYS written: `ranks` is not an
        // override, it is the authority statement for this roster, and an absent key honestly
        // means "the lowest rank" (../types, and ./api-reads.ts `rankOfMember`), never "inherit".
        const ranks: Record<string, AgentRank> = { ...(previous.ranks ?? {}) };

        if (change.removed === true) delete ranks[agent];

        if (change.removed !== true && change.rank !== undefined) ranks[agent] = change.rank;

        // REBUILD, never inherit: the three override maps come ONLY from their computed values,
        // so an emptied map actually leaves the preset instead of surviving as the previous copy
        // through a `...previous` spread. Two real consequences of that stale-key hole, both in
        // the durable half the contract promises:
        //   - `PATCH …/instruction {instruction: null}` clears a session override, and a restart
        //     must not silently re-apply it (the live brain says one thing, the record another);
        //   - detaching a session-defined agent must take its stored base with it, so a restart
        //     has nothing left to rebuild (R6/R7).
        // Every other preset field is carried over unchanged, and the maps are re-written below
        // exactly when they hold something.
        const {
            agentModels: _previousModels,
            agentInstructions: _previousInstructions,
            customAgents: _previousCustoms,
            // U6: carried out of the spread for the same reason as the three above — a cleared
            // override map has to actually leave the preset, or a `null` prefix patch would come
            // back on the next restart and suppress the definition band the live brain no longer
            // carries.
            agentPrefixes: _previousPrefixes,
            ranks: _previousRanks,
            ...carried
        } = previous;

        session.preset = {
            ...carried,
            agents: withAgent(previous.agents),
            // Authority, not membership: `agents` says who is in the roster, `ranks` says what each
            // one may reach (delegation targets are derived from the strict ordering).
            ranks,
            ...(Object.keys(models).length === 0 ? {} : { agentModels: models }),
            ...(Object.keys(instructions).length === 0 ? {} : { agentInstructions: instructions }),
            // Absent vs `{}` are the same statement ("this session defines no extra agent"), and
            // the absent form is what keeps a pre-R7 document's preset byte-identical through a
            // round trip (`presetToRecord` writes no field for an empty map).
            ...(Object.keys(customs).length === 0 ? {} : { customAgents: customs }),
            // U6: the same absent-vs-empty rule on the OUTER map, and the same one exception the
            // registry applies: a member keyed with `[]` is a NON-empty map, so an explicit
            // "no preset history" survives while a wholly untouched map does not.
            ...(Object.keys(bands).length === 0 ? {} : { agentPrefixes: bands })
        };

        const definition = session.definition;

        // The frozen descriptor copy moves with the preset. `entry` is deliberately NOT touched:
        // which agent a session routes unfocused submits to is harness-definition metadata, and a
        // session-scoped binding can never re-target it (see `addSessionAgent`).
        session.definition = {
            ...copyDescriptor(definition),
            agents: withAgent(definition.agents),
            ranks
        };
    }

    /**
     * Bind an agent into THIS session (`POST /sessions/{id}/agents`).
     *
     * Returns the roster binding id, the model it runs, and the instruction source the
     * contract reports, so the caller does not have to re-read the roster to answer 201.
     * A refusal mutates nothing: validation runs before the runtime call, and a failed
     * durable commit rewinds memory (see `rollbackBindingState`).
     *
     * R2: the composed configuration also inherits this definition's display color for the
     * member, so a bound agent and the same agent rebuilt from the durable preset carry one
     * swatch. Colors are definition metadata, not session state: the binding writes no new
     * `agentColors` entry and the receipt keeps its exact pre-R2 shape.
     *
     * R7: the roster key decides which kind of member this is.
     *   - it spells a trusted catalogue profile (`isAgentProfileName`) → the profile path,
     *     unchanged, including the retired-profile 409 and the raw override recorded in
     *     `agentInstructions`;
     *   - anything else (a name this conversation invents) → a SESSION-DEFINED agent: its own
     *     model plus its own instruction text, built by `agentConfigurationForCustom` with no
     *     profile lookup and no guideline composition, and durable as a `preset.customAgents`
     *     entry so `agentsFromProfiles` rebuilds the identical brain on the next start. The
     *     roster is otherwise the same roster: the cap, the duplicate rule and the rank
     *     validation apply to both kinds, and a custom member is detachable exactly like a bound
     *     profile member (R6 gates the removal on the conversations it owns).
     *
     * B3 R15 — THE BINDING CARRIES AUTHORITY, NOT A LABEL: the optional `rank` is one letter of the
     * A-Z scale and is written into the definition's `ranks` map (see `applyBindingMaps`). Any rank
     * is bindable, and several members may hold the same one — the single-structural-role refusal is
     * gone with the axis. An omitted `rank` is the LOWEST rank, so binding is always a safe act. The
     * only structural rule left is the entry rule (`removeSessionAgent`), and the entry agent may
     * itself hold any rank.
     */
    async addSessionAgent(
        id: string,
        input: {
            name?: unknown;
            profile?: unknown;
            model?: unknown;
            instruction?: unknown;
            rank?: unknown;
            prefix?: unknown;
        }
    ): Promise<SessionSnapshot> {
        const session = this.require(id);

        this.assertBindingIdle(session, 'bind an agent to a session');

        const name = typeof input.name === 'string' ? input.name.trim() : '';

        if (name.length === 0) {
            throw new SessionError(400, 'A session agent binding needs a non-blank "name".');
        }

        // An omitted `profile` binds the profile the name already spells, which is the only
        // pair the identity rule below can ever accept anyway.
        const profile =
            typeof input.profile === 'string' && input.profile.trim().length > 0 ? input.profile.trim() : name;

        if (profile !== name) {
            throw new SessionError(
                400,
                `A session agent binding must use its profile's own name: "name" is "${name}" but "profile" is "${profile}". The roster key is the trusted profile id, which is what a restart rebuilds this session's team from.`
            );
        }

        if (session.definition.agents.includes(name)) {
            throw new SessionError(409, `Agent "${name}" is already a member of session "${id}".`);
        }

        if (session.definition.agents.length >= this.maxSessionAgents) {
            throw new SessionError(
                409,
                `A session roster holds at most ${this.maxSessionAgents} agents; session "${id}" already has ${session.definition.agents.length}.`
            );
        }

        // R7: two kinds of member, decided by whether the roster key spells a trusted profile.
        // A profile id keeps the catalogue path byte-for-byte; anything else is a SESSION-DEFINED
        // agent the caller invents here with its own model and instruction (it used to answer
        // 404 `Unknown agent profile`, which is exactly what R7 replaced).
        const isProfile = isAgentProfileName(name);

        if (isProfile) {
            // A RETIRED profile is a deployment decision, not a bad request, and it is the exact
            // 409 text `agentFromProfile` states for a new session that selects one: the profile is
            // out of the selectable catalogue while existing sessions keep what they were built with.
            if (effectiveAgentProfile(name) === undefined) {
                throw new SessionError(
                    409,
                    `Agent "${name}" has been retired on this deployment, so it cannot be bound to a session. Existing sessions keep the agents they were built with.`
                );
            }
        } else {
            // The custom name is validated BEFORE anything moves, because the same string becomes
            // a delegation id, a runtime agent-registry key, a `agent:<name>` conversation id and
            // a key of the session's durable preset maps in one step (see the module note on
            // `CUSTOM_AGENT_NAME_PATTERN` for why the rule is this conservative).
            if (!CUSTOM_AGENT_NAME_PATTERN.test(name)) {
                throw new SessionError(
                    400,
                    `Agent "${name}" is not a trusted profile, so it would be a session-defined agent, and that name must start with a letter or digit and contain only letters, digits, spaces, ".", "_" or "-", at most 64 characters.`
                );
            }

            // `unknown` (any case) is the placeholder a client paints for "no agent at all"
            // (src/frontend/ui/agent-color.ts `UNNAMED_AGENT_PLACEHOLDER`), so a member literally
            // named that would read back as a lookup miss on every surface that shows it.
            if (name.toLowerCase() === CUSTOM_AGENT_RESERVED_NAME) {
                throw new SessionError(
                    400,
                    `"${CUSTOM_AGENT_RESERVED_NAME}" is the placeholder id of an unknown agent, so it cannot name a session-defined agent.`
                );
            }

            // Case-insensitive membership, which the exact-match duplicate check above cannot
            // catch: the runtime's roster is a plain case-SENSITIVE object, so "Ops" next to
            // "ops" would be two registry keys that every human reader (and every delegation
            // sentence) treats as one agent. A profile member is caught here too — "Instruct" is
            // not a profile id, and inventing a second entry point's near-twin would be a silent
            // roster surprise rather than a new agent.
            const clash = session.definition.agents.find((member) => member.toLowerCase() === name.toLowerCase());

            if (clash !== undefined) {
                throw new SessionError(
                    409,
                    `Agent "${name}" differs only in case from the existing member "${clash}", so it cannot be added to session "${id}". A session roster is case-insensitive.`
                );
            }
        }

        const model =
            typeof input.model === 'string' && input.model.trim().length > 0
                ? input.model.trim()
                // T6: a binding without an explicit model inherits the FROZEN harness default
                // before the session model, exactly like a member the definition shipped.
                : session.preset.defaultModel ?? session.settings.model;

        const instruction =
            typeof input.instruction === 'string' && input.instruction.trim().length > 0
                ? input.instruction.trim()
                : undefined;

        if (instruction !== undefined && instruction.length > this.maxAgentInstructionChars) {
            throw new SessionError(
                400,
                `An agent instruction cannot exceed ${this.maxAgentInstructionChars} characters.`
            );
        }

        // U6: the member's PRESET HISTORY. Validated by the ONE band validator
        // (./harnesses/registry.ts `requirePrefixTurns`), re-wrapped into this store's error type
        // exactly like the model map above, so the wire wording cannot drift between surfaces —
        // and validated HERE, before the runtime call, so a malformed band never leaves a half-
        // bound member behind.
        //
        // `undefined` and `null` both mean "this binding states no band of its own", which is not
        // the same as the member having none: the configuration built below then inherits the band
        // the FROZEN definition carries (`preset.agentPrefixes`), so binding a profile member into
        // a session cannot quietly strip the history that definition seeds. An ARRAY — including
        // `[]` — is this session's own statement, and it is written to the preset key so a restart
        // re-seeds exactly that.
        let bindingPrefix: HarnessPrefixTurn[] | undefined;

        if (input.prefix !== undefined && input.prefix !== null) {
            try {
                bindingPrefix = requirePrefixTurns(input.prefix, 'prefix');
            } catch (error) {
                if (error instanceof HarnessRegistryError) {
                    throw new SessionError(error.status, error.message);
                }

                throw error;
            }
        }

        // B3 R15 — the requested authority, validated against the A-Z scale by the ONE validator
        // (./`validateBindingRank`; an absent value stays absent here and is resolved below). ANY rank
        // is bindable, including a top one and including several members at the same level: the
        // refusal this site used to hold — "a binding cannot take the one structural role" — is gone
        // with the axis. What still decides structure is the ENTRY (`entry-governed`).
        const rank = validateBindingRank(input.rank);

        // R7: the base instruction of a SESSION-DEFINED member — the caller's text, or the
        // deterministic identity sentence when the caller named none. This one value is written
        // three times over the agent's life (the live brain below, the durable
        // `preset.customAgents` entry, and the text `agentsFromProfiles` rebuilds from that entry
        // on the next start), so it is computed once here and passed to both halves.
        // `customAgentInstruction` is the shared definition of that fallback
        // (./harnesses/toolbox.ts), which is what makes the live and rebuilt prompts identical.
        const baseInstruction = isProfile ? undefined : customAgentInstruction(name, instruction);

        // Composed from the trusted profile + this session's provider settings, i.e. the same
        // call the preset factory makes, so a bound member and a rebuilt member run byte-identical
        // prompts and the same transport.
        //
        // R2: the 5th argument is the definition's own swatch for this member. The frozen preset
        // map (./harnesses/types.ts `HarnessPreset.agentColors`) is what `agentsFromProfiles` feeds
        // a rebuilt session, and what `describeHarness` projects onto the definition read, so a
        // member bound at runtime must read the same map or the UI would paint one agent two
        // different colors across a restart. Absent entry means "unconfigured": the composer
        // omits the key and the client applies its own derivation, exactly as before.
        //
        // A session-defined member takes the sibling composer instead: same trusted transport, no
        // profile lookup, no guidelines, and the instruction is the base text verbatim. Both
        // builders receive the SAME swatch lookup, so a custom member is painted by the definition
        // exactly like a profile one.
        //
        // U6: the 6th argument is the member's preset history, resolved in the same precedence the
        // swatch above uses — what this binding states wins, otherwise what the FROZEN definition
        // carries (`session.preset.agentPrefixes`, the copy the factory seeds from). Passing the
        // definition's band when the caller named none is what keeps `POST …/agents` from silently
        // binding a member WITHOUT the history the same harness gives its own roster, and an
        // explicit `[]` is the caller's own band, so it wins over the definition and writes the
        // preset key below.
        const bindingBand = bindingPrefix ?? session.preset.agentPrefixes?.[name] ?? [];

        const configuration = isProfile
            ? agentConfigurationFromProfile(
                  profile,
                  session.settings,
                  model,
                  instruction,
                  session.preset.agentColors?.[name],
                  bindingBand
              )
            : agentConfigurationForCustom(
                  name,
                  session.settings,
                  model,
                  baseInstruction,
                  session.preset.agentColors?.[name],
                  bindingBand
              );

        const previous = this.captureBindingState(session);

        try {
            // B3 R15 — the rank rides the RUNTIME call, not a side map. `../types` `Harness.addAgent`
            // takes `options.rank` and derives the delegation allowlist from the resulting roster
            // ranks, so the retired `delegate: true` flag is not passed: with the axis gone, whether
            // this member may delegate follows from its rank against everyone else's, and passing the
            // old flag would suggest an allowlist the runtime no longer keeps. A rank the runtime
            // refuses (not one letter) surfaces through the 409 below, which is the runtime's own
            // wording for a structural conflict.
            session.harness.addAgent(name, configuration, rank === undefined ? {} : { rank });
        } catch (error) {
            // A runtime refusal here is a structural conflict (already registered, roster busy),
            // so it surfaces as 409 with the runtime's own reason.
            throw new SessionError(409, messageOf(error));
        }

        // WHICH RANK THE RUNTIME ACTUALLY GAVE IT. When the caller named one, that is the answer.
        // When it did not, the RUNTIME decided (../types `Harness.addAgent`: the documented default
        // is one rank below the lowest explicitly configured rank), and reading the resolved map back
        // off the handle (`../types` `Harness.ranks`) is what keeps the durable record and the live
        // brain byte-identical — the invariant every other write here obeys — so the roster read
        // (./api-reads.ts `rankOfMember`) can never disagree with what the runtime enforces. The
        // fallback is the lowest rank in the scale, the same statement an unlisted name resolves to
        // everywhere else; it only fires for a handle that reports no `ranks` at all (a scripted
        // test harness).
        const harness = session.harness as Partial<Harness>;
        const bindingRank = rank ?? harness.ranks?.[name] ?? this.defaultBindingRank;

        // R7: a profile member records its RAW text override (or `null` for none) in
        // `agentInstructions`, exactly as before. A custom member records NO override — the text
        // it runs is its own BASE, durable in `customAgents` — which is also why the roster read
        // reports `instruction_source: 'session'` for it rather than `'harness'`.
        this.applyBindingMaps(session, name, {
            added: true,
            model,
            instruction: isProfile ? (instruction ?? null) : null,
            rank: bindingRank,
            customInstruction: baseInstruction,
            // U6: written ONLY when the caller stated a band. An unstated binding inherits the
            // frozen definition's band WITHOUT claiming a session override, which is what keeps
            // `GET …/prefix` able to report `source: harness` for a member that was merely bound.
            ...(bindingPrefix === undefined ? {} : { prefix: bindingPrefix })
        });
        session.sessionAgents = [...previous.sessionAgents, name];
        session.updatedAt = Date.now();

        try {
            // The roster changed, so the persisted snapshot must change with it: a bound member
            // has a default conversation, and `agentModels` in the document enumerates the live
            // brains (see `sessionRecord`).
            session.core = session.harness.snapshot();
            await this.persistOrThrow();
        } catch (error) {
            this.rollbackBindingState(session, previous);

            throw error;
        }

        return this.snapshot(session);
    }

    /**
     * Detach one member of THIS session (`DELETE /sessions/{id}/agents/{agent_id}`).
     *
     * R6: an agent that still owns a conversation is NOT removed — the call answers 409 naming
     * the member, how many conversations it owns, which ids they are, and the remedy.
     *
     * IT19 R2 (2026-11-15) rewrote WHAT THAT REMEDY IS, because deletion changed shape: a thread
     * delete MARKS the record `inactive` and RETAINS it (../harness.ts `deleteThread`, ../types
     * `HarnessThreadRecord.inactive`). This gate reads the DISCOVERY roster (`harness.threads()`,
     * which hides a marked row), so a delete does clear THIS check — and the runtime's own backstop
     * behind it (../harness.ts `removeAgent`, which walks every thread state, retained rows
     * included) still refuses, because the retained document would name a brain it can no longer
     * restore. The remedy is therefore stated as what actually releases the block: the session
     * being deleted, not a thread delete. Removing an agent used to delete its host conversations
     * as a silent side effect, which threw away transcripts the caller never named; a saved
     * session owns its history, so the user decides what goes.
     *
     * `detachedThreads` is therefore 0 on every accepted removal, and it stays in the receipt
     * because the contract declares `detached_threads` (its schema description now states the
     * guard). History already written by the member is never rewritten either way: a delegated
     * answer copied into another transcript stays, and every OTHER member's transcript is
     * untouched. The member's own DEFAULT conversation (`agent:<name>`) is not part of the guard:
     * it is the agent's transcript, and the runtime removes it together with the agent.
     */
    async removeSessionAgent(
        id: string,
        agentId: string
    ): Promise<{ session: SessionSnapshot; detachedThreads: number }> {
        const session = this.require(id);

        this.assertBindingIdle(session, 'remove an agent from a session');

        const agent = typeof agentId === 'string' ? agentId.trim() : '';

        if (!session.definition.agents.includes(agent)) {
            throw new SessionError(404, `Agent "${agent}" is not a member of session "${id}".`);
        }

        // B3 R15 — THE ENTRY RULE, and the only structural rule left in the roster. `entry` is a
        // ROUTING fact (which member a turn addresses when nothing names one), so a session cannot
        // exist without it and it is changed by editing the harness definition, never by a binding
        // write. Rank is NOT part of this rule: the entry agent may hold any rank in the A-Z scale,
        // and several other members may hold the same one — there is no singleton left to protect.
        if (agent === session.definition.entry) {
            throw new SessionError(
                409,
                `Agent "${agent}" is the entry agent of session "${id}" and cannot be detached; every session needs an entry point. Its rank can change, its membership cannot.`
            );
        }

        // R6: the ownership gate. `origin === 'host'` is the whole distinction — a host thread is
        // an independent conversation `harness.createThread` opened (and what the thread routes
        // and the transcript editor address), while an `agent`-origin record is the member's
        // implicit default conversation that belongs to it by definition. Only the first blocks,
        // and NOTHING is deleted by a refusal: the roster, the threads, and the durable document
        // all stay exactly as they were.
        //
        // IT19 R2: the remedy names SESSION deletion rather than a thread delete. This roster hides
        // a soft-deleted row, so a `threadDelete` does move this check out of the way — but the
        // runtime's backstop below counts the RETAINED row and refuses anyway (a document naming a
        // removed agent cannot restore), so promising "delete the threads first" here would send a
        // caller around a loop that ends in the same 409.
        const owned = session.harness.threads().filter((thread) => thread.origin === 'host' && thread.agent === agent);

        if (owned.length > 0) {
            throw new SessionError(
                409,
                `Agent "${agent}" still owns ${owned.length} conversation${owned.length === 1 ? '' : 's'} in session "${id}": ${owned.map((thread) => `"${thread.id}"`).join(', ')}. A deleted thread is retained, so removing this agent needs the session deleted.`
            );
        }

        const previous = this.captureBindingState(session);

        try {
            // The runtime states the same host-thread rule as its own backstop (./harness.ts
            // `removeAgent`), so a roster that moved between the gate above and this call still
            // cannot strand a conversation. A refusal here means nothing was removed, so there is
            // nothing to rewind: `previous` is only for the durable commit below.
            session.harness.removeAgent(agent);
        } catch (error) {
            throw new SessionError(409, messageOf(error));
        }

        // R7: `removed` also deletes this agent's `customAgents` entry, so detaching a
        // session-defined member is final — a restart does not rebuild a brain nobody detached.
        this.applyBindingMaps(session, agent, { removed: true });
        session.sessionAgents = previous.sessionAgents.filter((entry) => entry !== agent);
        session.updatedAt = Date.now();

        try {
            session.core = session.harness.snapshot();
            await this.persistOrThrow();
        } catch (error) {
            // The document was never replaced, so a failed commit rewinds memory (roster lists,
            // both override maps, the custom-agent map, and the harness) back to `previous`.
            this.rollbackBindingState(session, previous);

            throw error;
        }

        // R6: no conversation goes with an accepted removal any more, so the receipt states zero
        // detached threads; the invocation→thread joins and lane entries of the surviving
        // conversations are untouched (they are only purged by `deleteThread`).
        return { session: this.snapshot(session), detachedThreads: 0 };
    }

    /**
     * Set or CLEAR one member's session-scoped INSTRUCTION
     * (`PATCH /sessions/{id}/agents/{agent_id}` with `instruction`).
     *
     * A string REPLACES the text the member runs; `null` clears the session override, which
     * re-seeds the deployment's current effective profile text (global layer first, shipped
     * catalogue second). Either way ONLY the leading system block changes — the member's
     * committed turns, and every other member's transcript, are untouched, and the change is
     * what a later `reset()` returns to, because the runtime also reseeds the agent's baseline.
     *
     * R7: for a SESSION-DEFINED member the same write applies to its own base text: `null`
     * restores the instruction this session created the agent with (no profile, no guidelines),
     * and a string overrides it while the base stays durable in `preset.customAgents`. The
     * retired-profile 409 below is a catalogue rule only — a custom agent has no profile to
     * retire.
     */
    async setSessionAgentInstruction(
        id: string,
        agentId: string,
        instruction: string | null
    ): Promise<SessionSnapshot> {
        const session = this.require(id);

        this.assertBindingIdle(session, 'change an agent instruction in a session');

        const agent = typeof agentId === 'string' ? agentId.trim() : '';

        if (!session.definition.agents.includes(agent)) {
            throw new SessionError(404, `Agent "${agent}" is not a member of session "${id}".`);
        }

        // R7: is this a SESSION-DEFINED member? A custom agent has no `AgentProfile` at all, so
        // the whole catalogue ladder below (effective profile, retirement, guideline composition)
        // is not about it: the text it runs is the base its author gave it
        // (`preset.customAgents[name]`), or the session override layered on that base. `null`
        // therefore restores the BASE, not a profile — which is the only honest undo for an agent
        // this conversation invented.
        const custom = Object.prototype.hasOwnProperty.call(session.preset.customAgents ?? {}, agent)
            ? session.preset.customAgents![agent]
            : undefined;

        // What the member runs after this call. Since T6 the override a caller sends IS the
        // agent's complete system prompt, so the live text and the durable override are the
        // SAME string whenever an override stands. They still differ in one case: `null`
        // restores a profile member's trusted prompt, which `agentInstruction` composes from
        // the effective profile's identity sentence plus its guidelines (src/agents/index.ts).
        // Composing here rather than trusting the request text is what keeps this write and
        // `agentFromProfile`'s rebuild of the same member byte-identical after a restart.
        const profile = custom === undefined ? effectiveAgentProfile(agent) : undefined;

        if (custom === undefined && profile === undefined) {
            // A retired profile has no current text to restore or compose against. The member
            // still runs the text it was seeded with, so the refusal must not pretend the
            // override is gone.
            throw new SessionError(
                409,
                `Agent "${agent}" has been retired on this deployment, so its session instruction cannot be changed here.`
            );
        }

        let override: string | null;

        if (instruction === null) {
            override = null;
        } else {
            if (typeof instruction !== 'string') {
                throw new SessionError(400, 'An agent instruction must be a string or null.');
            }

            override = instruction.trim();

            if (override.length === 0) {
                throw new SessionError(
                    400,
                    custom === undefined
                        ? 'An agent instruction must not be blank. Send null to restore the inherited profile text.'
                        : 'An agent instruction must not be blank. Send null to restore the instruction this session-created agent was given.'
                );
            }

            if (override.length > this.maxAgentInstructionChars) {
                throw new SessionError(
                    400,
                    `An agent instruction cannot exceed ${this.maxAgentInstructionChars} characters.`
                );
            }
        }

        // `null` clears the session override, which means "run the deployment's current
        // effective profile text" — the global agent layer first, the shipped catalogue second
        // (`effectiveAgentProfile`), never the stale text this session happened to start with.
        // T6 is why this is the ONLY undo: a saved override is the complete prompt, so nothing
        // re-adds the profile's guidelines underneath it.
        //
        // R7: a session-defined member has no deployment text to fall back to, so `null` restores
        // the BASE this conversation created it with. `customAgentInstruction` is the same helper
        // `addSessionAgent` used to mint that base and the same one `agentsFromProfiles` uses to
        // rebuild it (./harnesses/toolbox.ts), so the live prompt, the durable record, and the
        // next start are one string — and no guideline block is invented for an agent that has no
        // trusted profile to supply one.
        const liveText =
            custom === undefined
                ? agentInstruction(profile!, override ?? undefined)
                : customAgentInstruction(agent, override ?? custom);

        const previous = this.captureBindingState(session);

        try {
            session.harness.setAgentInstruction(agent, liveText);
        } catch (error) {
            throw new SessionError(409, messageOf(error));
        }

        // The durable half: the session's own preset copy carries the RAW override, which is
        // what `presetFromRecord` feeds back into `agentFromProfile` on the next build. Since T6
        // that stored text IS the member's whole prompt, so the record and the live system
        // message agree character for character. The guideline block is stored only implicitly —
        // as part of an override the operator copied out of the full-prompt box — and a member
        // with NO override re-reads the deployment's effective profile at rebuild time, which is
        // what keeps a later guideline edit reaching it.
        //
        // R7: a session-defined member takes the same route through the sibling branch of
        // `agentsFromProfiles` — `agentInstructions[name] ?? customAgents[name]` — so the raw
        // override recorded here is exactly what the rebuilt brain is seeded with, and clearing it
        // (`null`) returns the rebuild to the stored base.
        this.applyBindingMaps(session, agent, { instruction: override });

        session.updatedAt = Date.now();

        try {
            session.core = session.harness.snapshot();
            await this.persistOrThrow();
        } catch (error) {
            this.rollbackBindingState(session, previous);

            throw error;
        }

        return this.snapshot(session);
    }

    /**
     * Replace or CLEAR one member's PRESET-HISTORY band (U6 — the session-scoped `prefix` write
     * on `PATCH /sessions/{id}/agents/{agent_id}`, and the same write the dedicated prefix
     * subresource reads back).
     *
     * WHAT A BAND IS: the run of transcript turns `agent()` seeded from `AgentConfiguration.prefix`
     * — the preset history immediately AFTER the instruction block and BEFORE the legacy seed
     * messages and every accumulated turn. Like an instruction, it is a SEED with three lives (the
     * live band, the `reset()` baseline, and what a NEW host thread starts from), so the write goes
     * through `harness.setAgentPrefix` and all three move together. Committed turns, the instruction
     * block, and every other member are untouched, and an already-created host thread keeps its own
     * seeded transcript (the same limitation `setSessionAgentInstruction` states).
     *
     * THE REQUEST STATES, exactly as the contract words them:
     *   - an ARRAY (empty or not) is THIS SESSION's band: validated by the ONE band validator
     *     (./harnesses/registry.ts `requirePrefixTurns`), written to the live brain, and recorded in
     *     `preset.agentPrefixes`, which is what a restart re-seeds. `[]` is a real value — "no
     *     preset history" — so it writes the key with an empty array rather than deleting it;
     *   - `null` RESTORES the band the FROZEN harness definition carries, i.e. the copy on
     *     `session.definition.agentPrefixes`, which no session write ever touches. That restored band
     *     is then recorded in the session's own map as well, because `preset.agentPrefixes` is the
     *     seed source `presetFromRecord` rebuilds from — a map that went empty here would rebuild the
     *     member WITHOUT the history the live brain was just given, and a stored `[]` would keep
     *     suppressing it after a restart while the transcript no longer held it. A definition that
     *     seeds nothing therefore lands on an empty band, which is the honest undo;
     *   - `undefined` never reaches this method — the HTTP edge refuses a patch that names no field
     *     with its own 400, like the instruction subresource.
     *
     * WHY THE IDLE GATE: `setAgentPrefix` splices the transcript every running turn reads, and the
     * runtime refuses it (`assertRosterIdle`). The store states the rule up front so a busy session
     * refuses the whole PATCH before any other field of the same request moves.
     */
    async setSessionAgentPrefix(
        id: string,
        agentId: string,
        prefix: HarnessPrefixTurn[] | null
    ): Promise<SessionSnapshot> {
        const session = this.require(id);

        this.assertBindingIdle(session, 'change an agent prefix in a session');

        const agent = typeof agentId === 'string' ? agentId.trim() : '';

        if (!session.definition.agents.includes(agent)) {
            throw new SessionError(404, `Agent "${agent}" is not a member of session "${id}".`);
        }

        // THE BAND THIS WRITE SEEDS, resolved BEFORE anything moves.
        //
        // `null` reads the definition's own copy and detaches it turn-by-turn: the live brain must
        // not end up aliasing the frozen descriptor's array, or a later write to one rewrites the
        // other and the restore stops being idempotent. An array goes through the shared validator,
        // which also returns detached turns, so a parsed request body never stays inside the
        // durable preset.
        let band: HarnessPrefixTurn[];

        if (prefix === null) {
            band = (session.definition.agentPrefixes?.[agent] ?? []).map((turn) => ({
                role: turn.role,
                content: turn.content
            }));
        } else {
            try {
                band = requirePrefixTurns(prefix, 'prefix', agent);
            } catch (error) {
                // The registry validator's wording IS the wire wording for a malformed band (the
                // same re-wrap `addSessionAgent` uses), so a client that PATCHes the same body into
                // a definition and into a session sees one shape of 400.
                if (error instanceof HarnessRegistryError) {
                    throw new SessionError(error.status, error.message);
                }

                throw error;
            }
        }

        const previous = this.captureBindingState(session);

        try {
            session.harness.setAgentPrefix(agent, band);
        } catch (error) {
            // A runtime refusal (a brain with no seeded band, a band the transcript no longer holds
            // where the seed put it, a roster that moved after the gate) is a conflict about LIVE
            // state, so it keeps the runtime's own reason at 409 — and memory is still untouched,
            // because the durable half has not run yet.
            throw new SessionError(409, messageOf(error));
        }

        // THE DURABLE HALF. For `null` that is the DEFINITION band this call just seeded, restated in
        // the session's own map rather than an emptying of it: `preset.agentPrefixes` is the seed
        // source `presetFromRecord` rebuilds the harness from on the next start, so recording nothing
        // would rebuild the member WITHOUT the history the live brain now holds, and the frozen
        // definition's copy (which no session write touches) would survive as display metadata only.
        // The map therefore always says what the live brain seeds — which is also what makes the
        // prefix read's `source` ladder decidable from the record alone.
        this.applyBindingMaps(session, agent, { prefix: band });

        session.updatedAt = Date.now();

        try {
            session.core = session.harness.snapshot();
            await this.persistOrThrow();
        } catch (error) {
            this.rollbackBindingState(session, previous);

            throw error;
        }

        return this.snapshot(session);
    }

    /**
     * Change one member's rank in a session that has NOT started a conversation yet
     * (`PATCH /sessions/{id}/agents/{agent_id}` with `rank`).
     *
     * WHY THIS IS RESTRICTED TO AN UNSTARTED SESSION: a saved conversation runs the rank
     * map its harness template gave it, because that map is the authority the delegation
     * graph and every later turn were built from. A session with no host thread and no
     * turns has no such history, so re-stating its ranks is safe — and it is exactly the
     * window the frontend names when it says "start a new session to change them". Once a
     * conversation has started, the refusal is the server's own honest answer rather than
     * a write that silently changes what an existing turn's team was authorized to do.
     *
     * The runtime call (`harness.setAgentRank`) changes ONLY the rank map: the brain, its
     * default conversation and every host thread stay untouched. The durable preset and
     * the frozen definition copies are rewritten by `applyBindingMaps`, so a restart
     * resolves the same ladder.
     */
    async setSessionAgentRank(id: string, agentId: string, rank: AgentRank): Promise<SessionSnapshot> {
        const session = this.require(id);

        this.assertBindingIdle(session, 'change an agent rank in a session');

        const agent = typeof agentId === 'string' ? agentId.trim() : '';

        if (!session.definition.agents.includes(agent)) {
            throw new SessionError(404, `Agent "${agent}" is not a member of session "${id}".`);
        }

        const resolved = validateBindingRank(rank);

        if (resolved === undefined) {
            throw new SessionError(
                400,
                `An agent rank must be one letter of the authority scale, ${AGENT_RANKS.join(', ')}.`
            );
        }

        // A host thread is the independent conversation the reader started; its presence
        // is the moment this stops being a fresh session. Turns are checked too (a thread
        // that was soft-deleted still leaves history behind).
        const started =
            session.turns.length > 0 || session.harness.threads().some((thread) => thread.origin === 'host');

        if (started) {
            throw new SessionError(
                409,
                'A saved conversation keeps the ranks its harness template defines; start a new session to change them.'
            );
        }

        const previous = this.captureBindingState(session);

        try {
            session.harness.setAgentRank(agent, resolved);
        } catch (error) {
            throw new SessionError(409, messageOf(error));
        }

        this.applyBindingMaps(session, agent, { rank: resolved });

        session.updatedAt = Date.now();

        try {
            session.core = session.harness.snapshot();
            await this.persistOrThrow();
        } catch (error) {
            this.rollbackBindingState(session, previous);

            throw error;
        }

        return this.snapshot(session);
    }

    /**
     * Re-read the live harness into `session.core` and commit the document (T27).
     *
     * WHY THIS EXISTS: a REST tool write (enable/disable/remove/replace an installed revision)
     * mutates the LIVE harness through `harness.toolManage`/`registerTool`, and the runtime's
     * `stateChange` observer only refreshes `core` when it fires for a run boundary. A manual
     * registration reports through the factory's own result instead, so the dispatcher used to
     * answer with a snapshot the persisted document did not have yet, and a caller had to re-read
     * a fresh snapshot itself to see the change. This is the store-side operation: take the
     * snapshot NOW (the harness is idle by construction for these calls — a manual mutation is
     * refused while the session is busy) and make it durable before the response, so every
     * channel — `core`, `GET /sessions/{id}`, and the next restart — agrees.
     */
    async refreshCore(id: string): Promise<SessionSnapshot> {
        const session = this.require(id);

        if (!session.busy) session.core = session.harness.snapshot();

        await this.persistOrThrow();

        return this.snapshot(session);
    }

    // LEGACY submit (POST /sessions/:id/messages): run one task and stream it to
    // the caller. The response owns the run — an emitter failure aborts the harness
    // — and a busy session (or a pending queue) is rejected before mutation.
    //
    // Validation happens BEFORE any mutation. A rejected request (busy, queued
    // backlog, empty, too long) therefore leaves the previous turns untouched,
    // which is what makes the 409 safe for a client to retry on a fresh id.
    //
    // `options.signal` is the caller's disconnect signal (the legacy SSE
    // response). It is forwarded to THIS run only: when it aborts, the store marks
    // this turn cancelled and aborts this run's controller. A disconnect that
    // arrives after the run finished (before the response closed) is a no-op for
    // the forwarder, so it can never cancel a queued task that has since started.
    //
    // `attachments` is a TRAILING optional parameter (T3) so every existing caller
    // keeps its argument positions. It is validated (shared validator, detaching
    // copies) before a turn exists; malformed or oversized media is rejected with
    // 400/413/415 and mutates nothing.
    async run(
        id: string,
        rawInput: string,
        emit: Emit,
        options: { signal?: AbortSignal } = {},
        attachments?: unknown
    ): Promise<void> {
        const session = this.require(id);

        // A manual tool call holds `busy` too, so chat cannot start while one runs.
        // F1: a live THREAD lane (or any accepted-but-unstarted work in any lane)
        // also blocks this path — the legacy response-owned run reseeds the shared
        // agent conversations and must not interleave with thread work.
        if (this.busyOrPending(session)) {
            throw new SessionError(409, 'A task is already running in this session.');
        }

        // Validate media BEFORE text/turn mutation. The validator returns detached
        // copies, so a caller mutating its request body later cannot rewrite this
        // turn's bytes.
        const validated = validateAttachmentsForSubmit(attachments);
        const input = validateInput(rawInput, validated.length);
        const startedAt = Date.now();

        // The turn exists before the harness is called, so the very first progress
        // event already has somewhere to land and the stream can open with it.
        // `index` is assigned here, once, from the monotonic high-water mark: a turn
        // never moves within the session, and a deleted thread never frees an index
        // for reuse.
        const index = session.turnSequence;
        session.turnSequence += 1;

        const turn: SessionTurn = {
            id: randomUUID(),
            index,
            prompt: input,
            // Omitted for a text-only turn so the record keeps its legacy shape.
            ...(validated.length === 0 ? {} : { attachments: validated }),
            // DISPLAY LANE (C1): a legacy `/messages` turn has NO conversation, so its
            // starting lane is 0 and the key is omitted (absent = lane 0). Every event this
            // run records is stamped from the same 0, so the legacy shape stays byte-exact.
            status: 'running',
            startedAt,
            updatedAt: startedAt,
            events: [],
            // Parallel to `events` from the first record on; see the protocol type.
            eventTimes: []
        };

        session.turns.push(turn);

        // T14/F1: number this block in the ONE canonical conversation sequence. The
        // seed is the same per-turn start state an enqueue records, so a later
        // deletion (or a deleted earlier thread) cannot renumber this block, and the
        // reservation settles the ordinal NOW — before a concurrently accepted task
        // could mint the same label for its new conversation.
        const seed = this.labelSeedOf(session);
        if (seed !== undefined) session.labelSeeds.set(turn.id, seed);

        this.reserveLegacyBlockLabel(session);

        // The legacy path keeps the original fresh-block semantics: no thread id,
        // every agent conversation reseeded before the run.
        await this.executeTurn(session, turn, emit, options.signal, { freshBlock: true });
    }

    // -----------------------------------------------------------------------
    // R2 result references: bind at enqueue, expand at execution
    // -----------------------------------------------------------------------

    // Validate and bind one submit's references. `references` is the raw request
    // field; `input` is the trimmed prompt (typed `#LABEL` tokens are resolved from
    // it). Everything here runs BEFORE the turn is created, so a rejected submit
    // mutates nothing.
    //
    // Two sources are merged:
    //   1. EXPLICIT entries from the client (the UI sends the block descriptor it
    //      picked). These carry turnId/threadId, so they are exact.
    //   2. Typed `#LABEL` tokens in the prompt that the explicit list does not
    //      already cover. Each resolves to the LATEST prior block with that label
    //      (server-side, using the shared allocator); an unknown label is rejected
    //      rather than silently ignored.
    //
    // A target may still be running/queued: binding records it, execution waits for
    // completion.
    //
    // R-TREF (2026-11-26) — TERMINAL TARGETS BIND. A target that already ended
    // `error`/`cancelled` used to be a 400 here, which made the rows the operator most
    // wants to name (a failed child, a stopped run, a never-started attempt) impossible
    // to reference: the label is valid and unique, only the RESULT is missing, and
    // `composeReferences` already has the designed mechanism for that — the
    // `referencedResultUnavailableNote` section. Binding is therefore allowed for every
    // status the block projection can produce; what is STILL a clear 400 is a reference
    // that names nothing: an unknown turn, a label/thread pair no block answers, a
    // malformed token, a target that is not EARLIER than this task, or more entries
    // than MAX_AGENT_REFERENCES. An UNSETTLED target is NOT a 400 (it is the case at
    // the top of this note): only a row that cannot be ADDRESSED is refused.
    private normalizeReferences(
        session: Session,
        turnIndex: number,
        input: string,
        raw: unknown
    ): AgentResultReference[] {
        let explicit: AgentResultReference[];

        try {
            explicit = readAgentResultReferenceList(raw) ?? [];
        } catch (error) {
            throw new SessionError(400, messageOf(error));
        }

        const bound: AgentResultReference[] = [];

        for (const reference of explicit) {
            bound.push(this.bindReference(session, turnIndex, reference));
        }

        // Typed tokens are resolved in prompt order. An explicit reference for the
        // same label wins (it is exact), so the same result is never injected twice.
        for (const label of parseAgentReferenceLabels(input)) {
            if (bound.some((reference) => reference.label === label)) continue;

            // Only PRIOR turns are candidates: a reference points backwards, never
            // at the block being submitted or one queued behind it.
            const candidates = this.projectionTurns(
                session,
                session.turns.filter((turn) => turn.index < turnIndex)
            );
            const block = findLatestAgentResultBlock(candidates, label);

            if (block === undefined) {
                throw new SessionError(
                    400,
                    `No earlier block is labelled "#${label}". Type a label from a completed result.`
                );
            }

            // R-TREF: a typed token naming an `error`/`cancelled` row BINDS (see
            // `normalizeReferences`), exactly like the explicit chip path in
            // `bindReference`, so the composer's two spelling of the same address cannot
            // disagree about what is referenceable. The missing RESULT is composition's
            // problem, and `composeReferences` already answers it with the unavailable
            // note; only a label that names NO block stays a 400.
            bound.push({
                turnId: block.turnId,
                ...(block.threadId === undefined ? {} : { threadId: block.threadId }),
                label: block.label
            });
        }

        // The explicit reader rejects duplicate turn+thread pairs; the merge above
        // can still add the same label once per source, which is intended. Return
        // detached copies (the caller stores them on the turn).
        if (bound.length > MAX_AGENT_REFERENCES) {
            throw new SessionError(400, `A task cannot reference more than ${MAX_AGENT_REFERENCES} result blocks.`);
        }

        return bound.map((reference) => ({ ...reference }));
    }

    // Turns from the start of the conversation THROUGH `index`, in recorded order.
    // Compact labels are conversation-scoped (shared/agent-results.ts chains one
    // allocator across turns), so resolving a block must project the PREFIX that
    // consumed earlier occurrences of its two-letter code. Projecting the target
    // turn alone would number it as if it were the first turn and resolve the wrong
    // block (or none) — the duplicate-label defect behind R5/R6.
    private turnsThrough(session: Session, index: number): SessionTurn[] {
        return session.turns
            .filter((candidate) => candidate.index <= index)
            .sort((left, right) => left.index - right.index);
    }

    // The turn records in RECORDED order, projected for the shared result-block
    // helpers with each turn's recorded label seed. Passing the seed makes label
    // numbering deletion-safe: a surviving turn keeps the labels it had before an
    // earlier thread was deleted (see shared/agent-results.ts).
    private projectionTurns(session: Session, turns: readonly SessionTurn[]): AgentResultTurn[] {
        // R8: conversation labels are allocated/loaded BEFORE projecting, so the
        // root block's label is the thread's display name (`RR2`) rather than a new
        // per-invocation number.
        this.ensureThreadLabels(session);
        const threadLabels = this.invocationThreadLabels(session);
        const hasThreadLabels = Object.keys(threadLabels).length > 0;

        return [...turns]
            .sort((left, right) => left.index - right.index)
            .map((turn) => {
                const seed = session.labelSeeds.get(turn.id);
                const threadLabel =
                    turn.threadId === undefined ? turn.threadLabel : this.ensureThreadLabel(session, turn.threadId);

                return {
                    id: turn.id,
                    status: turn.status,
                    events: turn.events,
                    ...(seed === undefined ? {} : { labels: seed }),
                    ...(threadLabel === undefined ? {} : { threadLabel }),
                    ...(hasThreadLabels ? { threadLabels } : {})
                };
            });
    }

    // R8: allocate (once) the stable display label of one persistent conversation.
    //
    // The label is the owning agent's two-letter code plus a PER-AGENT conversation
    // ordinal (`RR1`, `RR2`, …; `IT1`). It belongs to the THREAD, so every turn,
    // run, steer or continuation of that thread repeats it; only a genuinely new
    // conversation consumes the next ordinal. The high-water map is never lowered
    // by deletion, which is what stops a retired name from being re-minted.
    private ensureThreadLabel(session: Session, threadId: string, agentHint?: string): string {
        const known = session.threadLabels.get(threadId);
        if (known !== undefined) {
            this.raiseThreadLabelHighWater(session, known);
            this.mirrorThreadLabel(session, threadId, known);

            return known;
        }

        const record = this.threadsSupported(session) ? session.harness.thread(threadId) : undefined;
        // F8 (2026-11-17): the code comes from the CONVERSATION, not from the entry agent
        // agent, whatever rank it holds. A live record is the authority; then the hint the caller already had; then the
        // conversation's own durable evidence (the retained row / a shown label / an archived run),
        // which is what a soft-deleted or restored conversation still offers; the preset's entry
        // agent is LAST, because it is the fallback that minted `IT*` for conversations that never
        // ran the entry agent (see `threadAgentContextOf` for the dump evidence).
        const agent =
            record?.agent ?? agentHint ?? this.threadAgentContextOf(session, threadId) ?? session.preset.entry;
        const label = this.mintThreadLabel(session, threadId, agentCodeOf(agent));

        this.mirrorThreadLabel(session, threadId, label);

        return label;
    }

    // Mirror one conversation's session label onto its RUNTIME record.
    //
    // WHY THE RUNTIME NEEDS THE NAME: `IT14` is minted HERE (the map plus its monotonic
    // high-water are what make it unique), but a model reaches a conversation through the
    // harness, and the harness only knows what its own records carry. With the label on the
    // record, `threadRead`/`threadList`/`threadSend` can resolve `IT14` as an ADDRESS
    // (core/thread.ts `resolveThreadAddressOf`) instead of forcing the caller to know the
    // opaque `thread-32` it was minted beside — which is exactly the dead end that made a
    // "review the IT14 thread" prompt unanswerable.
    //
    // ONE-WAY MIRROR: the store's map stays the authority for minting and for every display
    // surface (`threadRoster` below overrides `label` from the map, so the UI cannot see this
    // copy disagree). The record only ever receives the value the map already holds, and only
    // when it differs, so a steady session writes nothing.
    //
    // DURABILITY comes free: `snapshot()` writes `label` and `restore()` re-creates it
    // (../core/snapshot.ts already whitelists the key), so after a restart the name is back on
    // the record with no minting and no re-write.
    private mirrorThreadLabel(session: Session, threadId: string, label: string): void {
        if (!this.threadsSupported(session)) return;

        const harness = session.harness as Partial<Harness>;

        // A handle built before this seam has no setter; the map keeps working exactly as it
        // did, and the tools keep refusing the label with their own named sentence.
        if (typeof harness.setThreadLabel !== 'function' || typeof harness.thread !== 'function') return;

        const record = harness.thread(threadId);

        // A conversation this harness does not have (already deleted, or a branch id, which
        // owns no session label) gets nothing: the map entry is the record of the name, and a
        // display read must not fail because a conversation went away.
        if (record === undefined || record.label === label) return;

        harness.setThreadLabel(threadId, label);
    }

    // Mint the next ordinal of `code` for one conversation and record it.
    private mintThreadLabel(session: Session, threadId: string, code: string): string {
        let ordinal = this.nextConversationOrdinal(session, code);

        // F8 (2026-11-17): skip an ordinal a DIFFERENT conversation already shows.
        //
        // WHY THE COUNTERS ARE NOT ENOUGH. `nextConversationOrdinal` reads the two high-water maps,
        // and a name can be live in the session WITHOUT its ordinal being in them: the runtime's own
        // roster copy (`core.threads[].label`) carries labels the store's map never held (the
        // operator's dump: `thread-4` shows `RH1` and `thread-5` shows `GL1` while `threadLabels` has
        // `IT5`/`IT6 for the same ids, and the high-water knows nothing about `RH1`... only because
        // `ensureThreadLabel` mirrored them), and `adoptPersistedLabels` deliberately DROPS a map
        // entry when two conversations claim one name — after which the loser is re-minted from a
        // counter that never saw the winner. Skipping is what makes the mint correct in both shapes:
        // the text a user can already see is never handed to a second conversation.
        //
        // WHY IT TERMINATES. Each skip RAISES both durable counters to the colliding ordinal, so
        // `nextConversationOrdinal` returns a strictly larger number on the next pass. The loop can
        // therefore only walk upward, and it stops at the first ordinal nobody holds — the same
        // "raise, never lower" discipline every other label write uses.
        for (;;) {
            const holder = this.threadLabelHolder(session, `${code}${ordinal}`);

            if (holder === undefined || holder === threadId) break;

            this.raiseThreadLabelHighWater(session, `${code}${ordinal}`);
            ordinal = this.nextConversationOrdinal(session, code);
        }

        const label = `${code}${ordinal}`;

        session.threadLabels.set(threadId, label);
        // Raising through the shared helper writes BOTH durable counters (see
        // raiseThreadLabelHighWater), so the number is retired in the one sequence.
        this.raiseThreadLabelHighWater(session, label);
        return label;
    }

    // F8: which conversation (if any) already shows this exact text label, checked against BOTH
    // places a name can live: the store's allocation map AND the committed roster rows (including a
    // soft-deleted row, which `shell`/`bash` and a `#` reference can still address). Returns the
    // FIRST holder found, or undefined when the name is free.
    //
    // WHY BOTH: the user-visible set is the union (that is precisely why `WE6` appeared twice in the
    // dump's roster, once per store), so a mint is only safe against the union.
    private threadLabelHolder(session: Session, label: string): string | undefined {
        for (const [threadId, value] of session.threadLabels) {
            if (value === label) return threadId;
        }

        for (const row of session.core.threads ?? []) {
            if (row.label === label) return row.id;
        }

        return undefined;
    }

    // F8 (2026-11-17): the agent of a conversation the live roster no longer names.
    //
    // WHY IT EXISTS. `ensureThreadLabel` derives the two-letter CODE from the conversation's agent,
    // and a conversation `harness.thread()` does not name — the ordinary state of a soft-deleted row
    // (R2 retains it) and of every conversation a restored document carries — used to fall back to
    // `session.preset.entry`. That minted the ENTRY agent's code onto conversations that never
    // ran it, irreversibly: the name lands in the map, on the turn records, and in every `#`
    // reference typed afterwards. The operator's dump shows it at scale (Temp/orch-plan/report.md §1
    // and §2: `threadLabels` reads `IT5`…`IT13` for threads whose `core.threads[].agent` is
    // `research`, `general`, `workspace` and `reviewer`).
    //
    // THE EVIDENCE, strongest first:
    //   1. the RETAINED committed row (`core.threads[].agent`) — the durable record of THIS
    //      conversation, and exactly what the soft delete keeps;
    //   2. the CODE of a label a turn of this conversation already showed — the family the user saw
    //      the conversation in, and the name a typed `#WE6` has to keep resolving to;
    //   3. the agent of an ARCHIVED run of this conversation (`core.agentResults[].agent`, joined by
    //      `threadId`) — the runtime's own per-run record, kept for the last 64 runs;
    //   4. nothing, and the caller's own fallback decides (a conversation with no evidence at all is
    //      genuinely the entry agent's, which is what the roster pass guarantees for a host thread).
    private threadAgentContextOf(session: Session, threadId: string): string | undefined {
        const retained = (session.core.threads ?? []).find((row) => row.id === threadId);

        if (retained?.agent !== undefined) return retained.agent;

        for (const turn of session.turns) {
            if (turn.threadId !== threadId) continue;

            const parts = turn.threadLabel === undefined ? undefined : agentLabelParts(turn.threadLabel);

            if (parts === undefined) continue;

            // The code is the only part that survives here; the agent NAME is not recoverable from
            // it, and `ensureThreadLabel` only ever needs the code (`agentCodeOf` maps a name to the
            // same code by rule), so passing the code back through that helper is identity.
            return parts.code;
        }

        const archived = (session.core.agentResults ?? []).find((result) => result.threadId === threadId);

        return archived?.agent;
    }

    // T14/F1: the next ordinal of a code in the ONE canonical sequence.
    //
    // A legacy `/messages` block, a persistent conversation and a nested/threadless
    // block all draw from this sequence, so no two of them can ever show the same
    // text label. `threadLabelHighWater` answers "which conversation numbers are
    // taken" and `labelHighWater` answers "which block numbers are taken"; a
    // persisted document may carry only one of them (a partial/hand-edited write),
    // so the allocation reads the HIGHEST of both instead of trusting one map. The
    // two maps are kept in sync on every mint, which is what makes that fallback
    // safe.
    private nextConversationOrdinal(session: Session, code: string): number {
        return Math.max(session.threadLabelHighWater.get(code) ?? 0, session.labelHighWater.get(code) ?? 0) + 1;
    }

    // Reserve one ordinal of a code in both durable counters WITHOUT binding it to
    // a conversation. Used by the legacy `/messages` path: its single block owns a
    // number, but no thread exists to own the name.
    private reserveConversationOrdinal(session: Session, code: string, ordinal: number): void {
        this.raiseThreadLabelHighWater(session, `${code}${ordinal}`);
    }

    // Raise the high-water from an already known label. A restored/hand-edited
    // label is authoritative, but a later new conversation of the same agent must
    // still continue AFTER it instead of colliding.
    //
    // T14: BOTH counters are raised. `threadLabelHighWater` is the conversation
    // sequence and `labelHighWater` the result-block tombstone; mirroring them is
    // what unifies the two namespaces (a retired conversation name can never come
    // back as a block label, and vice versa) and what lets a document that lost one
    // map still recover the other's numbers.
    private raiseThreadLabelHighWater(session: Session, label: string): void {
        const parts = agentLabelParts(label);
        if (parts === undefined) return;

        const code = parts.code;
        const used = parts.ordinal;

        session.threadLabelHighWater.set(code, Math.max(session.threadLabelHighWater.get(code) ?? 0, used));
        session.labelHighWater.set(code, Math.max(session.labelHighWater.get(code) ?? 0, used));
    }

    // T14/F2: adopt the durable display labels BEFORE any allocation.
    //
    // A document can lose the label MAP (a partial write or a hand edit) while every
    // surviving turn still records the label it showed. Allocating first would mint
    // a fresh `RR1` for a conversation whose turn says `RR3` and only THEN raise the
    // counter to 3 — the surviving name would be lost and the next conversation
    // would collide with the stale turn record. So the recorded evidence is adopted
    // first, in a deterministic, duplicate-free order:
    //   1. `threadLabels` (the per-thread allocation record) in map order; a label
    //      already held by another thread is dropped from the map so that thread is
    //      re-allocated below instead of sharing a name;
    //   2. each recorded turn's label in turn order, for a thread that still has no
    //      name — that turn label is what the user actually saw on the block, so it
    //      is the strongest recovery evidence;
    //   3. every adopted label raises BOTH counters, so the next conversation (or
    //      legacy block) continues AFTER it.
    // A CONFLICT (the map and a turn disagree) is resolved deterministically: the
    // map is the per-thread allocation record and wins, the turn record is rewritten
    // to it, and the stale label still reserves its ordinal so it is never minted
    // for different content.
    private adoptPersistedLabels(session: Session): void {
        // label -> the conversation that owns it, so two threads can never adopt the
        // same text label.
        const owner = new Map<string, string>();

        for (const [threadId, label] of [...session.threadLabels]) {
            const parts = agentLabelParts(label);

            // A label this system can never emit is corruption: forget the entry so
            // the allocation pass mints a fresh name (the turns keep their content).
            if (parts === undefined) {
                session.threadLabels.delete(threadId);
                continue;
            }

            const holder = owner.get(parts.label);

            if (holder !== undefined && holder !== threadId) {
                // Two conversations claim one name. The first owner keeps it; this
                // entry is dropped so the other conversation is re-named below.
                session.threadLabels.delete(threadId);
                continue;
            }

            // Normalise the stored spelling (a hand-edited lowercase value must not
            // survive as the authoritative display name).
            session.threadLabels.set(threadId, parts.label);
            owner.set(parts.label, threadId);
            this.raiseThreadLabelHighWater(session, parts.label);
        }

        const ordered = [...session.turns].sort((left, right) => left.index - right.index);

        for (const turn of ordered) {
            const threadId = turn.threadId;
            const recorded = turn.threadLabel;

            // A legacy turn owns no conversation name (its block label comes from the
            // shared allocator); a turn without a recorded label has no evidence.
            if (threadId === undefined || recorded === undefined) continue;

            const parts = agentLabelParts(recorded);
            if (parts === undefined) continue;

            if (session.threadLabels.has(threadId)) {
                // The map wins the conflict; the differing recorded label still
                // reserves its number.
                this.raiseThreadLabelHighWater(session, parts.label);
                continue;
            }

            const holder = owner.get(parts.label);
            if (holder !== undefined && holder !== threadId) {
                // Another conversation already shows this name. Do not adopt it (that
                // would duplicate a `#` reference); reserve it and let the allocation
                // pass below mint the next free one for this thread.
                this.raiseThreadLabelHighWater(session, parts.label);
                continue;
            }

            session.threadLabels.set(threadId, parts.label);
            owner.set(parts.label, threadId);
            this.raiseThreadLabelHighWater(session, parts.label);
        }
    }

    // Assign a label to every conversation the session already knows, in a
    // DETERMINISTIC order: recorded turns first (so a pre-R8 transcript keeps the
    // names its root blocks showed: RR1, RR2, RR3 …), then any remaining runtime
    // thread in creation order. Called before a snapshot or a projection, so every
    // consumer (roster, turn badge, block header, reference) reads the same value.
    private ensureThreadLabels(session: Session): void {
        // Adopt every persisted name/counter FIRST (T14/F2), so nothing below can
        // mint an ordinal that a surviving turn record already shows.
        this.adoptPersistedLabels(session);

        const ordered = [...session.turns].sort((left, right) => left.index - right.index);
        for (const turn of ordered) {
            if (turn.threadId === undefined) continue;

            const label = this.ensureThreadLabel(session, turn.threadId);

            // The conversation's canonical name is authoritative for every turn that
            // ran in it: an old turn (no label) adopts it, and a turn whose recorded
            // label conflicts with its own conversation is reconciled to it (the map
            // is the allocation record; see adoptPersistedLabels).
            turn.threadLabel = label;
            this.raiseThreadLabelHighWater(session, label);
        }

        if (!this.threadsSupported(session)) return;

        for (const record of [...session.harness.threads()].sort((left, right) => left.sequence - right.sequence)) {
            // Only INDEPENDENT (host) conversations are labelled eagerly. An
            // agent's implicit default conversation is internal plumbing: it takes a
            // number only when a turn actually runs in it, so the first user-opened
            // Researcher thread is `RR1`, not `RR2`.
            if (record.origin !== 'host') continue;

            this.ensureThreadLabel(session, record.id, record.agent);
        }

        // F3/S4 (2026-11-25): every name this pass allocated (or adopted) is now pushed back onto
        // the RUNTIME row copies, so a row and the map stop being able to disagree.
        this.reconcileThreadLabelRecords(session);
    }

    // F3/S4 (2026-11-25) — REPAIR-ON-READ for the ONE label pair that can still drift: the
    // runtime's committed row copy (`core.threads[].label`) vs the store's allocation map
    // (`session.threadLabels`, the documented authority — see `mirrorThreadLabel`).
    //
    // WHY IT IS STILL A DEFECT EVEN THOUGH THE MAP ALREADY OWNS EVERY SERVED SURFACE. Every read
    // path resolves the display name THROUGH the map (`threadRoster` overrides `label` with
    // `ensureThreadLabel`, and `../api-reads.ts` `threadRowOf` builds its row field by field from
    // the label the caller resolved in `../api.ts` `labelOf`, which is a map read), so the API
    // never shows the copy. What the copy drives instead is the MODEL side of the product:
    // `../harness.ts` `modelThreadRosterOf` publishes `HarnessThreadRecord.label`, and
    // `../core/thread.ts` `resolveThreadAddressOf` accepts a `#WE6`-style reference by matching it.
    // A row wearing a retired name therefore answers a `#` reference the store would resolve to a
    // DIFFERENT conversation — the disagreement the operator's dump measures (3 of 70 rows of
    // session `e513eed7…`: `thread-6` `WE1`/map `WE2`, `thread-40` `WE3`/`WE10`, `thread-42`
    // `RH1`/`RH4`) and the class `sessions.ts` :8591 and :8625 already cite.
    //
    // WHY `mirrorThreadLabel` ALONE DOES NOT CLOSE IT. The mirror needs a live handle it can call
    // `setThreadLabel` on, and it deliberately refuses a conversation `harness.thread()` does not
    // return — the ordinary state of a SOFT-DELETED (retained) row, which is exactly where the
    // drift survived. Repairing the committed copy here is the half the handle cannot reach.
    //
    // THIS IS A REPAIR-ON-READ, NOT A MIGRATION: it runs inside `ensureThreadLabels`, the one pass
    // every read already takes, touches only a row whose label differs, and writes no session file
    // by itself — the next ordinary checkpoint simply persists the name the map has held all
    // along. A session that is merely loaded and never written keeps its bytes.
    private reconcileThreadLabelRecords(session: Session, core: HarnessSnapshot = session.core): void {
        if (!this.threadsSupported(session) || session.threadLabels.size === 0) return;

        for (const row of core.threads ?? []) {
            const label = session.threadLabels.get(row.id);

            // No allocation for this conversation (an `agent:<name>` default that never ran, or a
            // row the store never named) and nothing to reconcile; a row that already wears the
            // map's name is left alone, which is what keeps a steady session writing nothing.
            if (label === undefined || row.label === label) continue;

            // Authority travels map → record first (the documented one-way mirror), so the runtime's
            // own address resolution stops answering to the retired name; then the committed copy
            // the persisted document is written from is corrected for the rows no handle reaches.
            this.mirrorThreadLabel(session, row.id, label);
            row.label = label;
        }
    }

    // Invocation RUN → conversation label, for the shared block projection. A
    // delegated child's events carry its runtime invocation id; the shared
    // projector needs that id's CONVERSATION label (not a fresh per-invocation
    // number), so a repeated run in one child conversation keeps one `#` name.
    //
    // R19: this is the map `../shared/agent-results.ts` consumes.
    //
    // W19 (2026-11-17): it is keyed by RUN (`id\0epoch`, bare when the producer named no epoch) — the
    // single view, not the bare-id map this used to hand back. The block projection reads it with the
    // frame's own epoch because a block is created FROM A FRAME, and a frame carries
    // `HarnessThread.epoch`. Keyed by the bare id, the projection merged the two runs of a recycled
    // invocation into ONE result block and printed whichever conversation the join reached first —
    // measured on the operator's document, the block for `15` wore `WE6` (the dead child's
    // conversation) while the post-restart run wearing `15` belongs to `IT4`. The consumer falls back
    // to the bare id, which is all a pre-epoch record holds anyway, so a legacy document's blocks keep
    // the labels they have today.
    private invocationThreadLabels(session: Session): Record<string, string> {
        return this.labelJoinsOf(session);
    }

    // THE join pass, in one place: every invocation this session can name, mapped to its
    // conversation's display label, in AUTHORITY ORDER with FIRST-WRITE-WINS. ONE view comes out of the
    // one pass, keyed by INVOCATION RUN (`id\0epoch`, or the bare id when the producer named no epoch):
    //
    //   - the display fold's key space (./turn-projector.ts resolves a section with the epoch its own
    //     frames carry), and it is what stops one conversation's name being printed on another
    //     conversation's row;
    //   - the block projection's key space too, since W19 (../shared/agent-results.ts `blockForThread`
    //     builds its block key off the frame's epoch). It used to consume a SECOND, bare-id map, and that
    //     map is what merged one recycled id's two runs into one labelled block.
    //
    // Both consumers resolve an exact run key first and only then the bare id, so an epoch-less entry
    // stays reachable without this pass ever having to duplicate every entry under two keys — the
    // duplicate is what reintroduced the misattribution the run key exists to prevent.
    //
    // WHY FIRST-WRITE-WINS, and why the order below is the order: the three sources answer
    // different questions, and until now the weaker ones OVERWROTE the stronger.
    //
    //   1. `session.invocationThreads` — the join written at the run's own `start` frame, and the
    //      only source that carries a process epoch (exact);
    //   2. `session.turnInvocations` — a turn's ROOT invocation id, epoch-less by construction;
    //   3. each host thread's `record.invocationId` — that conversation's LATEST run, epoch-less.
    //
    // Measured on the operator's own document (Temp/orch-plan/session.json, turn 319cfc1c): source
    // 1 said `15 → thread-14` (a pre-restart delegated child, `WE6`) and source 2 said `15` names
    // the post-restart root run of `thread-13` (`IT4`). Both statements are TRUE, of two different
    // runs — the id is a per-process counter — and source 2 used to erase source 1, which is how
    // `IT4` came to label the dead child's row. Under the run key the two entries cannot collide
    // at all; and where the record genuinely cannot tell the runs apart (no epoch anywhere), the
    // entry written from the run's own frame keeps the authority instead of losing to a later loop.
    //
    // Nothing here re-numbers a conversation: `ensureThreadLabel` is still the store's single
    // allocator (T14/F1) and it is still CALLED for every entry — including the ones whose value
    // loses the write — so a conversation whose name is not yet recorded is allocated exactly
    // when it always was, and the label high-water is raised identically.
    private labelJoinsOf(session: Session): Record<string, string> {
        const labels: Record<string, string> = {};

        if (!this.threadsSupported(session)) return labels;

        // The one writer, first-write-wins, so a label that is already resolved from a more precise
        // source can never be re-pointed at another conversation.
        const bind = (runKey: string, threadId: string, agentHint?: string): void => {
            const label = this.ensureThreadLabel(session, threadId, agentHint);

            if (labels[runKey] === undefined) labels[runKey] = label;
        };

        for (const [runKey, threadId] of session.invocationThreads) {
            bind(runKey, threadId);
        }

        for (const [turnId, invocationId] of session.turnInvocations) {
            const turn = session.turns.find((candidate) => candidate.id === turnId);
            if (turn?.threadId === undefined) continue;

            bind(invocationId, turn.threadId);
        }

        for (const record of session.harness.threads()) {
            if (record.invocationId === undefined) continue;

            // T14/F1: only INDEPENDENT (host) conversations own a display name. An
            // agent's DEFAULT conversation (`origin: 'agent'`, id `agent:<name>`) is
            // internal plumbing: minting a number for it would silently consume the
            // ordinal the user's own block or NEXT conversation must show, and no
            // event needs the join — a legacy stream carries no thread metadata, so
            // its blocks are labelled by the shared allocator instead.
            if (record.origin !== 'host') continue;

            // W19 (2026-11-17): bound by the record's OWN RUN, not by the bare id. The record states
            // "`invocationId` was the latest run of THIS conversation", and `record.epoch` (written in
            // the same statement as the id, ../types) says which process minted it — so that is the key
            // the statement belongs on. Bound bare, a conversation restored from a ledger generation that
            // has ENDED claims its dead id for the live run that re-minted it: the same misattribution
            // `noteInvocationThread` refuses at write time (~:11563), arriving by the read side, and
            // first-write-wins then locks the dead conversation's name onto a live row.
            //
            // A record with NO epoch (every conversation restored from a pre-change document, and every
            // host runtime that stamps no epoch) still binds bare, exactly as before, so a legacy
            // document's rows keep the names they have today.
            bind(invocationRunKeyOf(record.invocationId, record.epoch), record.id, record.agent);
        }

        return labels;
    }

    // R18/T20: resolve the conversation label of ONE invocation RUN at LOOKUP time, for the
    // live fold (see `displayContext`). This is the same join the eager
    // `labelJoinsOf` map is built from — invocation run → conversation
    // (`session.invocationThreads`) → conversation label (`session.threadLabels`) — read
    // through the store's own allocator, so nothing here numbers a conversation
    // differently: `ensureThreadLabel` returns the recorded name when there is one and is
    // the single mint for a name that is not.
    //
    // In the normal live path the name already exists by the time this is consulted,
    // because the recorder allocates it in the same step it records the join
    // (`noteInvocationThread`); the mint below is therefore only reached for a
    // host-supplied runtime that binds the roster slot without ever passing through that
    // recorder, and it produces exactly the value the next cold replay would read from
    // disk. A branch invocation is never in the join map, so a branch row still resolves
    // nothing (R18: the fold mints no identity the record does not justify).
    //
    // R19: the argument is a RUN KEY, and the lookup is exact-then-bare: a run the map holds
    // under its own epoch resolves there, and anything else falls back to the BARE id — which is
    // both the legacy key (a record written before the epoch field) and the pre-change answer.
    // The fold performs the same two-step for its eager map (./turn-projector.ts
    // `conversationLabelOf`), so live ≡ replay for a recycled id rather than for an absent one.
    private liveThreadLabel(session: Session, runKey: string): string | undefined {
        if (!this.threadsSupported(session)) return undefined;

        const bare = invocationIdOfRunKey(runKey);

        const threadId =
            session.invocationThreads.get(runKey) ??
            (runKey === bare ? undefined : session.invocationThreads.get(bare));

        if (threadId === undefined) return undefined;

        return this.ensureThreadLabel(session, threadId);
    }

    // The label counters a NEW turn starts from: one chained allocator over the
    // conversation prefix, honouring every recorded seed, raised to the tombstone
    // high-water so a retired textual label is never re-minted after its turns are
    // deleted. Recorded per turn at creation so deleting an earlier thread cannot
    // renumber later blocks.
    //
    // T14/F1: the seed is the union of BOTH durable counters. `mergeLabelHighWater`
    // collects every number the recorded turns show (legacy `/messages` roots,
    // nested blocks, and — through the projector's reservation — each conversation
    // label), while `threadLabelHighWater` carries retired conversation names whose
    // turns are gone. A new block therefore always starts AFTER a conversation name,
    // which is what stops a nested child from being minted the root's number.
    private labelSeedOf(session: Session): Record<string, number> | undefined {
        this.mergeLabelHighWater(session, session.turns);

        const counters: Record<string, number> = Object.fromEntries(session.labelHighWater);

        for (const [code, used] of session.threadLabelHighWater) {
            counters[code] = Math.max(counters[code] ?? 0, used);
        }

        return Object.keys(counters).length === 0 ? undefined : counters;
    }

    // Raise the per-code tombstone high-water from the given turn records. Only
    // counters are recorded; the turns' content is never copied here, so deleting
    // a conversation leaves no recoverable content in the metadata.
    private mergeLabelHighWater(session: Session, turns: readonly SessionTurn[]): void {
        for (const [code, used] of collectAgentLabelCounters(this.projectionTurns(session, turns))) {
            session.labelHighWater.set(code, Math.max(session.labelHighWater.get(code) ?? 0, used));
        }
    }

    // Restore one label counter map IN PLACE from a detached copy. In place on
    // purpose: every reader (and the session record projection) holds a reference to
    // the same Map instance, so replacing `session.threadLabels` would leave a stale
    // view behind.
    private restoreCounterMap<T>(target: Map<string, T>, copy: ReadonlyMap<string, T>): void {
        target.clear();
        for (const [key, value] of copy) target.set(key, value);
    }

    // F8 (2026-11-17): undo ONE unpublished submit's label allocation, DELTA ONLY.
    //
    // WHAT WAS WRONG. The enqueue rollback called `restoreCounterMap` — clear the live map, replay
    // the snapshot — which is only equivalent to an undo when nothing else touched those maps
    // between the snapshot and the catch. It awaits a durable WRITE, and the store is per-LANE
    // concurrent (see the lane note in `enqueue`): a sibling lane's run mints `WE9` for a delegated
    // child inside that window (the recorder allocates in the same step it records the join,
    // `noteInvocationThread`), and the clear then took that name back although the child
    // conversation, its turn rows and its `#WE9` references were all still live. The next mint
    // handed `WE9` to a DIFFERENT conversation — the duplicate-label defect class (R8, R18/T20,
    // T14/F1-F3) the rollback itself was supposed to close.
    //
    // WHAT THIS DOES INSTEAD:
    //   1. release the name THIS submit minted, and only while the map still holds our exact
    //      (thread → label) pair, so an unrelated rollback can never erase a sibling's entry;
    //   2. compare-and-lower each durable counter: it moves only when it is STILL sitting exactly
    //      where our mint left it (nobody else raised it in the window), and never below the
    //      highest ordinal genuinely still allocated to that code, with the pre-submit value as the
    //      floor. Retiring the ordinal the user never saw (T14/F3) is preserved; a sibling's raise
    //      is not;
    //   3. leave every entry a sibling added exactly where the sibling put it — nothing is cleared.
    //
    // WHY A STALE-HIGH COUNTER IS THE SAFE FAILURE. Skipping the lower when the value is not ours
    // can retire one ordinal the user never saw; re-minting a number a live conversation already
    // shows is the opposite kind of error, and this file has always chosen the former.
    private undoSubmitLabels(
        session: Session,
        threadId: string | undefined,
        label: string | undefined,
        previousThreadLabels: ReadonlyMap<string, string>,
        previousThreadHighWater: ReadonlyMap<string, number>,
        previousBlockHighWater: ReadonlyMap<string, number>
    ): void {
        // Nothing was minted: a legacy `/messages` submit (no conversation), or a continuation that
        // reused the name its conversation already owned. The maps need no change either way.
        if (label === undefined || threadId === undefined) return;

        const parts = agentLabelParts(label);

        if (parts === undefined) return;
        if (previousThreadLabels.get(threadId) === parts.label) return;

        // (1) Our name, and only ours. A sibling that re-took the entry (this thread's label was
        // re-allocated after us) is left alone.
        if (session.threadLabels.get(threadId) === parts.label) session.threadLabels.delete(threadId);

        const code = parts.code;
        const ordinal = parts.ordinal;

        // `AgentLabelParts` types these optional even though every label the parser ACCEPTS carries
        // both (../shared/agent-results.ts:205 builds them from the same grammar check), so this
        // guard satisfies the type; it is not a case that can happen.
        if (code === undefined || ordinal === undefined) return;

        // The highest ordinal of THIS code that a live conversation really shows, after our entry is
        // gone. This is the floor a counter may never drop under: a number someone else is wearing
        // is allocated, whatever the counters say.
        let allocated = 0;

        for (const value of session.threadLabels.values()) {
            const held = agentLabelParts(value);

            if (held === undefined || held.code !== code) continue;

            const heldOrdinal = held.ordinal ?? 0;

            if (heldOrdinal <= allocated) continue;

            allocated = heldOrdinal;
        }

        const lowerOne = (counter: Map<string, number>, previous: ReadonlyMap<string, number>) => {
            const before = previous.get(code) ?? 0;
            const current = counter.get(code) ?? 0;

            // CAS: the counter is ours to move only while it still equals what our mint wrote.
            if (current !== Math.max(before, ordinal)) return;

            const floor = Math.max(before, allocated);

            if (floor === 0) counter.delete(code);
            else if (floor < current) counter.set(code, floor);
        };

        lowerOne(session.threadLabelHighWater, previousThreadHighWater);
        lowerOne(session.labelHighWater, previousBlockHighWater);
    }

    // T14/F1: reserve the one ordinal a legacy `/messages` block will show.
    //
    // A legacy run is a single fresh block with no conversation record, so nothing
    // would otherwise take its number until its first event is projected. A task
    // accepted WHILE that run is still starting would then mint the same label for a
    // new conversation (`RR1` + `RR1`), and a typed `#RR1` would resolve the wrong
    // target (latest-wins). Reserving at turn creation settles the number before any
    // concurrent submit can see it; the block's own projection continues from the
    // seed recorded for this turn, so it lands on exactly this ordinal.
    //
    // The legacy path always runs the preset's ENTRY agent (`session.harness(...)` is
    // called with it), so its code is known here even with no events yet.
    //
    // The reservation is deliberately NOT released if the run fails before recording
    // a single event: the turn itself IS published (it stays in the transcript as a
    // terminal error row), and re-offering its number afterwards could re-mint a
    // label a `#` reference already resolved to. Only an UNPUBLISHED submit rolls its
    // counters back (see enqueue's persistence rollback).
    private reserveLegacyBlockLabel(session: Session): void {
        const code = agentCodeOf(session.preset.entry);
        this.reserveConversationOrdinal(session, code, this.nextConversationOrdinal(session, code));
    }

    // Bind one explicit reference against the session record. Returns the exact
    // normalised reference to store. See normalizeReferences, and the R-TREF block
    // below, for the ADDRESSING rules — binding itself is status-blind.
    private bindReference(session: Session, turnIndex: number, reference: AgentResultReference): AgentResultReference {
        const target = session.turns.find((turn) => turn.id === reference.turnId);

        if (target === undefined) {
            throw new SessionError(400, `Referenced turn "${reference.turnId}" does not exist in this session.`);
        }

        // A reference is always BACKWARD: this also makes a queued-target wait
        // safe, because the target precedes the pump head that will expand it.
        if (target.index >= turnIndex) {
            throw new SessionError(
                400,
                `A reference must target an earlier block; turn "${target.id}" is not earlier than this task.`
            );
        }

        // A target whose TURN has not settled yet cannot be read now: its block may not
        // exist, and a queued/running outcome is not an answer. Bind the client's binding
        // and resolve it at EXECUTION, after adoption/completion — which is also the only
        // way a `call:<callId>` alias (a pending delegation) or `inline:<agent>` (a legacy
        // stream) can name a child that has not been given its conversation yet. Nothing
        // partial is read here.
        if (target.status === 'running' || target.status === 'queued') {
            return { ...reference };
        }

        // R-TREF (2026-11-26) — A TERMINAL TARGET BINDS, and the label mandate is why:
        //   "All labels must be valid … all thread that started, regardless of failure
        //    etc… must be assigned a proper label."
        // A label exists so the operator can NAME a row; the rows they name most are the
        // ones that died. What a terminal row lacks is a RESULT, and the composition step
        // already owns that case (`composeReferences` injects
        // `referencedResultUnavailableNote`, or the DELETED note when the conversation was
        // removed). Rejecting here used to make the address useless exactly when the user
        // needed it, while the same reference submitted one second earlier — while the run
        // was still `running` — was accepted and produced the note anyway. Binding is now
        // status-blind; the two doors agree.
        //
        // What stays a 400, because there is nothing to compose:
        //   - a block that has not settled (`queued`/`running`): its outcome is unknown,
        //     and an enqueue-time answer would be a guess (a target that is still running
        //     when the submit is accepted returns above, to be resolved at execution);
        //   - no block at all for this turn/thread/label — an unknown label or a
        //     thread mismatch, i.e. a reference that names nothing.
        //
        // A `done` block with NO recorded content also binds: that is exactly the shape of
        // a never-started `delegate` attempt in a turn that finished (F11 gives the row a
        // label, the projection gives it the turn's status and no answer), and refusing it
        // here while the picker still offers the row would mint a chip that dies at submit.
        //
        // Conversation prefix (not just `[target]`): see `turnsThrough`. The
        // recorded seeds keep a surviving turn's labels stable after a deletion.
        const block = findAgentResultBlock(
            this.projectionTurns(session, this.turnsThrough(session, target.index)),
            reference
        );

        if (block === undefined) {
            throw new SessionError(
                400,
                `Turn "${target.id}" has no block labelled "#${reference.label}"${reference.threadId === undefined ? '' : ` (thread "${reference.threadId}")`}.`
            );
        }

        if (block.status === 'queued' || block.status === 'running') {
            throw new SessionError(
                400,
                `Block "#${reference.label}" cannot be referenced because it is still ${block.status}.`
            );
        }

        return {
            turnId: block.turnId,
            ...(block.threadId === undefined ? {} : { threadId: block.threadId }),
            label: block.label
        };
    }

    // Expand every reference into the prompt the harness actually receives. This
    // runs at EXECUTION, after the fresh-conversation reset, so:
    //   - a target that was still streaming has had time to finish;
    //   - the content is the recorded terminal text, never a delta stream;
    //   - a target that failed/cancelled/was deleted after binding contributes an
    //     informational NOTE (see composeReferences) instead of chaining its death
    //     onto this turn: the user still gets an answer that says what is missing.
    // `signal` is this turn's abort signal, forwarded to the park below so a stop
    // aimed at THIS turn releases it from a wait that will never be satisfied.
    private async expandReferences(session: Session, turn: SessionTurn, signal?: AbortSignal): Promise<string> {
        return this.composeReferences(session, turn.prompt, turn.references, signal, turn.strippedReferences);
    }

    // The shared composer: wait for every referenced target to settle, resolve its
    // recorded block, and inject the terminal `done` content. Used by BOTH an
    // executing turn and a steered submit (F3), so focused guidance carries exactly
    // the same reference context as a normal prompt.
    //
    // `signal` is the EXECUTING turn's own abort signal. A target that dies is not
    // this turn's failure (see the note branches below), but a stop aimed at THIS
    // turn must still release it from the wait instead of leaving it parked until
    // its target happens to settle.
    private async composeReferences(
        session: Session,
        prompt: string,
        references: readonly AgentResultReference[] | undefined,
        signal?: AbortSignal,
        // Gap (c): labels this turn was submitted with that a DELETION stripped (the conversation
        // left the roster; IT19 R2 keeps its turn row, but there is no RESULT to wait on when the
        // deletion aborted it). They contribute the same deleted-result note a mid-park deletion
        // does, so a turn that was still QUEUED when its target's conversation was deleted never
        // runs bare.
        strippedLabels?: readonly string[]
    ): Promise<string> {
        const hasReferences = references !== undefined && references.length > 0;
        const hasStripped = strippedLabels !== undefined && strippedLabels.length > 0;

        if (!hasReferences && !hasStripped) return prompt;

        const entries: AgentResultSection[] = [];

        // A stripped label has NO target to resolve, so it is emitted first and unconditionally:
        // the note is the whole answer for that input. Order matches the labels the user saw.
        if (hasStripped) {
            for (const label of strippedLabels ?? []) {
                entries.push({ label, note: referencedResultDeletedNote(label) });
            }
        }

        if (references === undefined) return composeAgentResultPrompt(prompt, entries);

        for (const reference of references) {
            const target = session.turns.find((candidate) => candidate.id === reference.turnId);

            // The target is gone (its thread was deleted between binding and this
            // read, or before this turn even started): an informational note, NOT a
            // failure. The user asked for an answer, and a dead reference is only
            // one missing input.
            if (target === undefined) {
                entries.push({
                    label: reference.label,
                    note: referencedResultDeletedNote(reference.label)
                });
                continue;
            }

            // Coarse but honest: wait for the whole target TURN to settle. FIFO
            // normally means it already has; this is the explicit guarantee for a
            // target that was streaming when the task was accepted. Throws when this
            // turn is stopped mid-wait (the caller classifies it as cancelled).
            await this.waitForTurnTerminal(session, target, signal);

            if (session.disposed) {
                throw new Error('The session was removed while waiting for a referenced block.');
            }

            // Conversation prefix (not just `[target]`): see `turnsThrough`. The
            // recorded seeds keep a surviving turn's labels stable after a deletion.
            const block = findAgentResultBlock(
                this.projectionTurns(session, this.turnsThrough(session, target.index)),
                reference
            );

            // IT19 R2: the target's ROW survives its conversation's deletion, so "the prefix no
            // longer names it" is no longer how a deletion shows up here. What decides the note is
            // the fact behind the old mechanism: the conversation this reference names was deleted
            // and its run never produced a result. `inactive` is read from the DURABLE row
            // (`isThreadInactive`) because the live roster hides a marked row entirely. A deleted
            // conversation whose turn DID finish still falls through to the content branch below —
            // reusing that retained result is the whole point of retention.
            const deletedConversation =
                target.threadId !== undefined && this.isThreadInactive(session, target.threadId);

            // No block at all: the row left the record (a pre-retention document, or a label the
            // deletion stripped) or the target never recorded one.
            if (block === undefined) {
                entries.push({
                    label: reference.label,
                    note: referencedResultDeletedNote(reference.label)
                });
                continue;
            }

            // R-TREF (2026-11-26) — CONTENT WHEN IT EXISTS, NOTE WHEN IT DOES NOT. A
            // terminal reference now binds (see `bindReference`), so this is where its
            // outcome is reported: whatever recorded content the block carries is injected
            // and the locator line still names the row, and ONLY when there is nothing to
            // reuse does the section become a NOTE. The status is deliberately not the test
            // any more — a run that committed an answer and then died is worth reusing, and
            // a `done` row with no text (the shape of a never-started `delegate` attempt)
            // is not. NOTE: the block projection currently clears `content` for every
            // non-`done` block (../engine/shared/agent-results.ts:1035), so today a terminal
            // target always lands on the note; the content branch is what keeps this door
            // honest the moment the projection keeps partial text.
            //
            // IT19 R2: when the death was a DELETION the note stays the deleted one. "ended
            // as cancelled" would describe the abort the deletion itself caused, while the
            // user has to be told that the conversation they deleted is why the input is
            // missing.
            const content = block.content;

            if (content === undefined || content.length === 0) {
                entries.push({
                    label: block.label,
                    note: deletedConversation
                        ? referencedResultDeletedNote(block.label)
                        : referencedResultUnavailableNote(block.label, block.status)
                });
                continue;
            }

            entries.push({ block, content });
        }

        return composeAgentResultPrompt(prompt, entries);
    }

    // Synchronous variant for a STEERED submit (F3): the runtime's steering API is
    // synchronous and the caller (enqueue) is synchronous too. It returns undefined
    // when a referenced target cannot contribute its RECORDED CONTENT right now — a
    // target that has not settled, or a TERMINAL row that ended without an answer
    // (`error`/`cancelled`, or a `done` block that recorded no content). Since R-TREF
    // those rows are bound and named, but a steer has no execution step to compose
    // them in, so the caller queues a CONTINUATION turn instead of steering without
    // its context, and `expandReferences` writes the content or the unavailable-result
    // note there.
    private composeSteerReferences(
        session: Session,
        prompt: string,
        references: readonly AgentResultReference[]
    ): string | undefined {
        if (references.length === 0) return prompt;

        const entries: { block: AgentResultBlock; content: string }[] = [];

        for (const reference of references) {
            const target = session.turns.find((candidate) => candidate.id === reference.turnId);
            if (target === undefined || target.status !== 'done') return undefined;

            const block = findAgentResultBlock(
                this.projectionTurns(session, this.turnsThrough(session, target.index)),
                reference
            );

            if (block === undefined || block.status !== 'done' || block.content === undefined) {
                return undefined;
            }

            entries.push({ block, content: block.content });
        }

        try {
            return composeAgentResultPrompt(prompt, entries);
        } catch {
            // Over-budget context: a continuation turn fails readably at execution;
            // steering without the context would silently drop it.
            return undefined;
        }
    }

    // Park until one turn is no longer queued/running. `turnWaiters` is woken by
    // every settlement path (executeTurn finally, cancel-all, cancelThread,
    // deleteThread, dispose) and the caller re-checks the status, so a wake for a
    // different turn is harmless.
    //
    // THREE exits, because a bare promise parked a turn that could never be
    // released (T10/Fix 1):
    //   1. the target settled (the historical exit);
    //   2. THIS turn was stopped — its own abort signal fires, so a per-thread stop,
    //      a cancel-all, or a dispose releases the waiter promptly and settles it as
    //      `cancelled` (the caller's `wasCancelled()` reads the same signal);
    //   3. a deletion of the TARGET's conversation is in flight — the row may already
    //      be terminal while the purge has not run yet, and waking there would read
    //      "cancelled" for what is about to become "deleted". Staying parked until
    //      `deleteThread` releases the mark keeps the note the waiter sees honest.
    // The resolver is removed from `session.turnWaiters` and the signal listener is
    // detached on EVERY exit, so a released waiter never leaves an orphan wake or a
    // listener behind.
    private async waitForTurnTerminal(session: Session, turn: SessionTurn, signal?: AbortSignal): Promise<void> {
        while (
            !session.disposed &&
            (turn.status === 'queued' || turn.status === 'running' || session.deletingTurnIds.has(turn.id))
        ) {
            if (signal?.aborted === true) throw new Error(REFERENCE_WAIT_CANCELLED_MESSAGE);

            await new Promise<void>((resolve, reject) => {
                // One cleanup for both exits: the resolver drops out of the wake fan
                // (a broadcast splice is idempotent, but this keeps the array honest
                // for any waiter released by the abort path) and the listener goes.
                const settle = (): void => {
                    const at = session.turnWaiters.indexOf(wake);
                    if (at !== -1) session.turnWaiters.splice(at, 1);
                    signal?.removeEventListener('abort', abort);
                };

                const wake = (): void => {
                    settle();
                    resolve();
                };

                const abort = (): void => {
                    settle();
                    reject(new Error(REFERENCE_WAIT_CANCELLED_MESSAGE));
                };

                session.turnWaiters.push(wake);

                if (signal !== undefined) signal.addEventListener('abort', abort, { once: true });
            });
        }
    }

    private releaseTurnWaiters(session: Session): void {
        const waiters = session.turnWaiters.splice(0);
        for (const wake of waiters) wake();
    }

    // QUEUE submit (POST /sessions/:id/tasks): accept the task now, execute later.
    //
    // Validation and the pending cap run BEFORE any mutation, so a 400/413/429
    // leaves the session exactly as it was. The turn gets its stable id and index
    // here — a client can address it as 'queued' immediately — and `startedAt` is
    // deliberately absent until the pump begins it.
    //
    // The returned promise does NOT wait for execution: the 202 body is ready as
    // soon as the turn is enqueued.
    //
    // `attachments` is a TRAILING optional parameter (T3), so `enqueue(id, input)`
    // keeps working unchanged. `references` is an even later trailing parameter
    // (R2), for the same compatibility reason. Media and reference validation run
    // before the pending-count check and before any mutation, and the accepted
    // copies are persisted with the queued turn so a restart still has the real
    // bytes and the bound reference list.
    //
    // `threadId` is the FINAL trailing parameter (R1-R6). Absent opens a new
    // standalone host thread (this submit's block); a running thread is STEERED; an
    // idle/stopped thread gets a continuation turn. See SubmitTaskRequest.
    // D4 (worker IO): ASYNC because the write is durable BEFORE the response. Inline this
    // still returns after the synchronous rename; with an IO client it resolves on the
    // worker's receipt for THIS document (./workers/io-client.ts, contract 1). A caller that
    // drops the await cannot claim the mutation survived a restart.
    //
    // The 202 still does not wait for EXECUTION (see `settled`); it waits only for the
    // accepted backlog to be durable, which is what a restart needs to keep the prompt.
    async enqueue(
        id: string,
        rawInput: string,
        attachments?: unknown,
        references?: unknown,
        threadId?: unknown
    ): Promise<EnqueuedTask> {
        const session = this.require(id);
        const validated = validateAttachmentsForSubmit(attachments);
        const input = validateInput(rawInput, validated.length);
        const wantedThread = this.normalizeThreadId(threadId);

        // BIND now (R2): the referenced turn/block must EXIST and be EARLIER, so a
        // reference that cannot be ADDRESSED is a 400 before a turn exists. A TERMINAL
        // target binds too (its label is its address). Content is deliberately NOT read
        // here: a target that has not settled yet is bound as-is and expanded at
        // EXECUTION (see expandReferences) once it completes.
        // The prospective index is the monotonic high-water mark (not the array
        // length), so a deletion never lets a new turn sort before a survivor.
        const boundReferences = this.normalizeReferences(session, session.turnSequence, input, references);

        // Pending only. The active turn is not in a queue, so one task per lane can
        // run while this many wait; the cap spans every lane so spreading work over
        // threads cannot bypass the backlog bound.
        if (this.pendingCount(session) >= MAX_PENDING_TASKS) {
            throw new SessionError(429, `A session cannot queue more than ${MAX_PENDING_TASKS} pending tasks.`);
        }

        // STEERING (R5/F3): a submit addressed to a RUNNING thread lands at its next
        // safe model boundary. No new turn is recorded — the response names the turn
        // that owns the run — so a focused follow-up cannot duplicate the transcript.
        // Reference context is expanded into the steered text (the audit keeps the
        // user's prompt and the bound blocks); ATTACHMENTS are never steered (the
        // runtime's steer API is text-only), so such a submit falls through to a
        // queued continuation that keeps its bytes.
        if (wantedThread !== undefined) {
            // Awaited because the lane's steering answer is a frame round-trip (T12): the
            // receipt, not the POST, decides whether this submit steered or became a
            // continuation.
            const steered = await this.steerIntoThread(session, wantedThread, input, validated, boundReferences);
            if (steered !== undefined) return steered;
        }

        const now = Date.now();
        const index = session.turnSequence;
        session.turnSequence += 1;

        // The counters THIS turn starts from, computed over the conversation as it
        // exists BEFORE this submit opens a thread. Recording the pre-thread state
        // keeps a first submit's record exactly as it was (no seed) while a later
        // turn still starts after every label the earlier turns show — the
        // conversation label itself is reserved by the projection, so leaving it out
        // of the seed cannot renumber a nested block.
        const seed = this.labelSeedOf(session);

        // T14/F3: snapshot the label bookkeeping BEFORE this submit mints anything,
        // so a failed write can restore it exactly (see the catch below). Only the
        // three label maps mutate between here and the save, and opening a host
        // thread already allocates its label (the harness notifies the store, which
        // projects the roster), so the capture must precede `createSubmitThread`.
        const previousThreadLabels = new Map(session.threadLabels);
        const previousThreadLabelHighWater = new Map(session.threadLabelHighWater);
        const previousLabelHighWater = new Map(session.labelHighWater);

        // Resolve the execution thread. An explicit id is used as-is (a stopped
        // thread is revived by the explicit host action); an unfocused submit opens
        // a NEW standalone host thread. A reference is a LINK, not ownership: the
        // new conversation is never owned by the thread it references, so stopping
        // or deleting that source cannot destroy it (see SessionThread).
        let createdThreadId: string | undefined;
        const targetThread =
            wantedThread ??
            (this.threadsSupported(session) ? (createdThreadId = this.createSubmitThread(session)) : undefined);

        // R8: bind the conversation's display name at CREATION. A continuation
        // (same thread) reuses the existing label; a new standalone thread consumed
        // exactly one ordinal when it was opened above.
        const targetLabel = targetThread === undefined ? undefined : this.ensureThreadLabel(session, targetThread);

        // `status: 'queued'` and no `startedAt`: this record is complete and
        // renderable before any execution, which is what lets a reload show the
        // backlog. `events`/`eventTimes` start empty and are filled by the pump.
        //
        // DISPLAY LANE (C1): the turn's STARTING lane, read off the conversation this
        // submit is bound to — after `createSubmitThread` above, so a brand-new
        // conversation reports its own (0) and a continuation reports the lane its
        // conversation currently sits on (which a compaction may already have moved).
        // 0 is omitted rather than written, so a first turn and a never-compacted
        // session keep their exact record shape.
        const startingLane = this.contextLaneOf(session, targetThread);
        const turn: SessionTurn = {
            id: randomUUID(),
            index,
            prompt: input,
            threadId: targetThread,
            ...(targetLabel === undefined ? {} : { threadLabel: targetLabel }),
            ...(startingLane === 0 ? {} : { lane: startingLane }),
            // Omitted when nothing was referenced, so a plain task keeps the exact
            // legacy record shape. The bound list is persisted and expanded later.
            ...(boundReferences.length === 0 ? {} : { references: boundReferences }),
            // Omitted for a text-only turn (legacy shape); the validated copies
            // are the ones persisted and later handed to the harness.
            ...(validated.length === 0 ? {} : { attachments: validated }),
            status: 'queued',
            updatedAt: now,
            events: [],
            eventTimes: []
        };

        if (seed !== undefined) session.labelSeeds.set(turn.id, seed);

        session.turns.push(turn);
        // F1: EVERY thread-capable submit runs in its thread's own LANE, so two
        // plain submits are concurrent instead of serialized through the legacy
        // queue (the legacy queue survives only for a harness handle without the
        // thread API). Within one lane the pump stays strictly FIFO.
        const lane = targetThread === undefined ? undefined : this.laneOf(session, targetThread);
        (lane?.queue ?? session.queue).push(turn);
        session.updatedAt = now;

        // Completion for callers that want to await THIS turn (tests, tools). The
        // resolver is settled by the pump's terminal transition or by a cancel-all
        // drop; the HTTP layer never waits on it.
        let settleTurn!: () => void;
        const settled = new Promise<void>((resolve) => {
            settleTurn = resolve;
        });
        session.settlers.set(turn.id, settleTurn);

        // Persist the accepted backlog before the 202: a queued prompt is user work
        // that a restart must preserve. Roll back the in-memory entry on failure so
        // a retry cannot duplicate it (including the host thread this submit opened).
        try {
            await this.persistOrThrow();
        } catch (error) {
            const at = session.turns.indexOf(turn);
            if (at !== -1) session.turns.splice(at, 1);

            const queued = (lane?.queue ?? session.queue).indexOf(turn);
            if (queued !== -1) (lane?.queue ?? session.queue).splice(queued, 1);

            session.labelSeeds.delete(turn.id);
            session.settlers.delete(turn.id);

            // T14/F3: the label this submit minted was NEVER PUBLISHED (the 202 never
            // left, the turn never ran), so the counters must roll back with the
            // thread. Leaving them behind would retire an ordinal the user never saw
            // and the next accepted submit would be numbered past it (RR5 instead of
            // the expected RR4).
            //
            // F8: the rollback is now a DELTA undo, not a map replace. This await is a
            // window, and sibling lanes mint labels inside it (a delegated child's name is
            // allocated by the recorder mid-run), so the old clear-and-replay took back names
            // that other, still-live conversations were wearing. `undoSubmitLabels` releases
            // only this submit's (thread → label) pair and compare-lowers only a counter still
            // sitting where this submit left it.
            this.undoSubmitLabels(
                session,
                targetThread,
                targetLabel,
                previousThreadLabels,
                previousThreadLabelHighWater,
                previousLabelHighWater
            );

            // The new thread was created for this submit only; a failed write must
            // not leave an empty conversation behind.
            if (createdThreadId !== undefined) {
                try {
                    session.harness.deleteThread(createdThreadId);
                } catch {
                    // Already refused/absent: the submit's rollback is complete.
                }
            }

            throw error;
        }

        // Capture the ACCEPTED state before the pump can start the turn: the 202
        // body must report `status: 'queued'` (and the queueDepth that included
        // this submit), even though the pump may begin executing in this same tick.
        const snapshot = this.snapshot(session);
        const queuedTurn = copyTurn(turn);

        // Upsert first, so a watcher that receives it can already count this turn
        // as queued. Then start (or join) the pump, which is decoupled from any
        // response: `void` on purpose, nothing here waits for execution.
        this.publish(session, { type: 'turn', turn: copyTurn(turn) });

        if (lane === undefined) void this.pump(session);
        else void this.pumpLane(session, lane);

        return { session: snapshot, turn: queuedTurn, settled };
    }

    // -----------------------------------------------------------------------
    // SERVER-SIDE SLASH COMMANDS: dispatch() + executeCommandTurn()
    // -----------------------------------------------------------------------
    //
    // WHY A THIRD SUBMIT PATH EXISTS
    // ------------------------------
    // `run()` owns its run in an SSE response and `enqueue()` hands work to a lane
    // pump. Both send the text to a MODEL. A slash command must do neither: it is an
    // operator action whose answer is produced in THIS process by the harness's own
    // command registry (../harness.ts executeCommand, ../core/command.ts grammar).
    // So dispatch() is the ONE submit surface a host calls, and it splits:
    //
    //   - NOT command-shaped text  -> enqueue(), untouched;
    //   - `/name ...`              -> executeCommandTurn(), no model, no lane.
    //
    // The command still becomes a normal SessionTurn with synthesized events, so the
    // transcript, the reload, and GET /events need ZERO frontend changes; and it is
    // terminal BEFORE the 202 body is produced, which is why nothing enters a queue.
    //
    // Commands deliberately bypass the single-flight gate and the pending cap: they
    // are short, they never touch a conversation's transcript, and `/task` has to
    // stay readable while a model run is streaming. A command whose tool call is
    // genuinely unsafe right now is refused by the harness itself, and that refusal
    // becomes an error TURN (a visible answer), not a 500.
    //
    // `attachments`/`references`/`threadId` are typed (not `unknown` like enqueue's):
    // a command has no schema to validate against — all three are refused or ignored,
    // so the only caller is the /tasks route, which already passes those fields.
    async dispatch(
        id: string,
        rawInput: string,
        attachments?: readonly HarnessAttachment[],
        references?: readonly AgentResultReference[],
        threadId?: string
    ): Promise<EnqueuedTask> {
        // NOT a command: hand the submit to enqueue() UNTOUCHED, before validating
        // anything here. enqueue() validates attachments BEFORE the empty/length
        // check, and a malformed clip plus an empty prompt must keep answering the
        // attachment error it answers today (a pre-check here would turn that into
        // "A task cannot be empty."). parseCommandLine also answers undefined for a
        // non-string, so the whole legacy surface is preserved by this one branch.
        if (parseCommandLine(rawInput) === undefined) {
            return this.enqueue(id, rawInput, attachments, references, threadId);
        }

        const session = this.require(id);

        // A host handle built before the command registry has no `executeCommand`
        // (same capability-guard shape as threadsSupported). Sending the line to the
        // model is exactly what such a server did before, so it stays the fallback.
        if (typeof (session.harness as Partial<Harness>).executeCommand !== 'function') {
            return this.enqueue(id, rawInput, attachments, references, threadId);
        }

        // Refuse what a command cannot express, BEFORE any turn exists and before the
        // input is bounded, so a rejected command mutates nothing and a retry is safe
        // (the same rule, and the same order, as enqueue).
        if (submittedCount(attachments) > 0) {
            throw new SessionError(400, COMMAND_ATTACHMENT_MESSAGE);
        }

        if (submittedCount(references) > 0) {
            throw new SessionError(400, COMMAND_REFERENCE_MESSAGE);
        }

        // ONE shared validation (empty/200k), so a command cannot dodge the bounds a
        // prompt is held to. The count only matters for an EMPTY prompt, and a
        // command line is never empty (a leading "/" is required to get here), so it
        // can only ever contribute the 413 — never a different error than enqueue's.
        //
        // ORDER (C8-m5): this runs AFTER the two rejections above, exactly like
        // enqueue(), which validates attachments before `validateInput`. An over-long
        // submit that also carries an attachment must answer the attachment problem it
        // answers on the queue path, not a length 413.
        const input = validateInput(rawInput, submittedCount(attachments));

        // `threadId` is ACCEPTED and ignored on purpose. The command acts on the
        // SESSION (its task list, its tool registry), never on a conversation, so its
        // turn must not join a lane, must not be steered into a running thread, and
        // must not be purged when the focused conversation is later stopped/deleted.
        // Validating the field would only invent a 400 for a value with no meaning.
        return this.executeCommandTurn(session, input);
    }

    // Execute one command line as a single, fully-recorded turn. Called only by
    // dispatch() once the input is known to be command-shaped and `id` resolves.
    //
    // Event shapes are NOT invented: `start` + `tool_call` + `tool_result` are the
    // frames the renderers already switch on (frontend/ui/turns.ts `case 'start'` /
    // `'tool_call'` / `'tool_result'`, ui/activity.ts), paired by `callId`. A command
    // produces no `text`/`usage`/`done` because nothing was generated and nothing was
    // billed.
    private async executeCommandTurn(session: Session, input: string): Promise<EnqueuedTask> {
        const now = Date.now();

        // Monotonic index, exactly like enqueue: the high-water mark moves even if
        // this turn is later rolled back, so no two records ever share an index.
        const index = session.turnSequence;
        session.turnSequence += 1;

        // Born 'running' (never 'queued' — there is no pump in its life) and with NO
        // threadId/threadLabel, which is the record shape the UI already renders for a
        // thread-less turn. No `attachments`/`references`/`usage` keys at all, so the
        // record keeps the plainest historical shape (copyTurn omits absent keys). The
        // DISPLAY LANE follows the same rule: a command acts on the session, not on a
        // conversation, so its lane is 0 and the key stays absent (C1).
        const turn: SessionTurn = {
            id: randomUUID(),
            index,
            prompt: input,
            status: 'running',
            startedAt: now,
            updatedAt: now,
            events: [],
            eventTimes: []
        };

        session.turns.push(turn);
        session.updatedAt = now;

        // DURABILITY BEFORE WORK (R3b): nothing has executed yet, so a failed write
        // means the command simply did not happen, and the record rolls back the same
        // way a failed enqueue does. The 500 from persistOrThrow propagates.
        try {
            await this.persistOrThrow(undefined, { fenceSessions: [session.id] });
        } catch (error) {
            const at = session.turns.indexOf(turn);
            if (at !== -1) session.turns.splice(at, 1);

            throw error;
        }

        // Open the turn frame before ANY event, so a watcher can always attribute what
        // it receives (the rule executeTurn follows for a model run).
        this.publish(session, { type: 'turn', turn: copyTurn(turn) });

        const agent = commandAgentOf(session);
        const model = commandModelOf(session);

        // One synthesized call id pairs the tool_call with its result, which is how
        // the frontend resolves a call row (callId matching, never positional).
        const callId = randomUUID();

        // Record-then-publish for every event: the server's transcript is
        // authoritative even when every watcher is gone, and `at` is the ONE timestamp
        // shared by the frame and the parallel `eventTimes` entry, so a live view and
        // a reload agree exactly.
        const record = (event: HarnessEvent): void => {
            // Same addressing/fold order as the model-run recorder above: the journal
            // and the compiled state describe a COMMAND turn exactly as they describe a
            // model turn, so a slash command's steps survive a restart and render from
            // the compact surface (R4).
            const index = turn.events.length;
            const projector = this.projectorFor(session, turn);
            const stored: SessionTurnEvent = copyEvent(event);
            // DISPLAY LANE (C1): one rule for every recorder — the lane is read from the
            // conversation at record time. A command turn has no conversation, so this is
            // a 0 and the key stays off; the reason it is still written here is that a
            // partially-stamped recorder is how a lane silently disappears from half a
            // turn's events.
            const lane = this.contextLaneOf(session, turn.threadId);

            if (lane !== 0) stored.lane = lane;

            const at = Date.now();

            turn.events.push(stored);
            turn.eventTimes?.push(at);
            turn.updatedAt = at;

            this.journalAppend(session, turn.id, index, at, stored);

            // T10: same freeze as the model-run recorder, so a command turn's section
            // reports the same kind of system segment (and an interrupted command turn
            // still rebuilds it).
            if (stored.type === 'start') this.noteInstructionSource(session, turn.id, stored.agent);

            const ops = projector.apply(stored, at, index);

            // Background durability for a non-delta event (every event here is one),
            // bounded by the same interval so a command never pays one document rewrite
            // per step. A failed write is recorded, never thrown: the command's outcome
            // must not depend on the disk, and the terminal save below is the strict one.
            this.checkpoint(session);
            this.publishViewOps(session, turn.id, at, ops);

            this.publish(session, {
                type: 'event',
                turnId: turn.id,
                event: copyEvent(stored),
                at
            });
        };

        record({ type: 'start', agent, model });

        record({
            type: 'tool_call',
            agent,
            call: {
                id: callId,
                name: COMMAND_TOOL_NAME,
                // `HarnessToolCall.arguments` is a raw JSON STRING (the wire shape —
                // see ../types/index.ts), so the command line rides INSIDE that JSON
                // instead of being an object literal. Echoing the whole line keeps the
                // record re-runnable by hand.
                arguments: JSON.stringify({ input })
            }
        });

        let result: HarnessCommandResult;

        try {
            // THE command. No model request, no lane, no steering, no gate. The
            // harness owns the "unsafe right now" decision (a built-in that calls a
            // tool can be refused mid-run); that refusal throws and lands below as an
            // error turn, which is an answer rather than a transport failure.
            // T5 (D1): a slash command is an operator action, not a model turn - but in
            // worker mode its BODY still runs on a lane worker (the session's operator lane),
            // and the shared operations it performs route to the authority. A command that
            // mutates (e.g. /tools enable) therefore lands canonically, exactly as inline.
            result = this.workerExecution
                ? ((await this.lanes().invoke({
                      sessionKey: session.id,
                      authority: this.authorityOf(session),
                      request: { op: 'execute:command', line: input },
                      blueprint: this.blueprintFor(session)
                  })) as HarnessCommandResult)
                : await session.harness.executeCommand(input);
        } catch (error) {
            // Total, on purpose. `executeCommand` THROWS for an unknown name
            // ("unknown command: /nope") and rethrows whatever a host command throws.
            // A user-visible typo must never become an unhandled rejection or a 500,
            // so it becomes the same error-shaped result a built-in returns.
            result = { content: messageOf(error), isError: true };
        }

        const isError = result.isError === true;

        record({
            type: 'tool_result',
            agent,
            name: COMMAND_TOOL_NAME,
            callId,
            // Always a string: executeCommand normalizes `content`, and the catch
            // above builds one, so a renderer never sees undefined.
            content: result.content,
            isError,
            // Supplied explicitly because `outcome` is authoritative for the UI (an
            // error-shaped call with no outcome reads as 'failed' anyway, but naming it
            // keeps the record self-describing, and 'completed' is the real state).
            outcome: isError ? 'failed' : 'completed'
        });

        // Terminal status. NO `usage` (no provider request happened — an absent tally
        // is the honest "nothing was billed", never a fabricated 0).
        turn.status = isError ? 'error' : 'done';
        turn.updatedAt = Date.now();

        // `session.status` is NOT touched, and neither is `lastError`: a command is
        // not a run, so an idle session stays idle while it executes and a failed
        // `/task bogus` must not raise the session-wide error banner a real run owns.
        // Only the activity timestamp moves.
        session.updatedAt = turn.updatedAt;

        // Commit the harness state the command mutated (a `/task add` changed the task
        // store; the core observer captured that boundary already, this refresh makes
        // the terminal record and the post-command snapshot agree).
        try {
            session.core = session.harness.snapshot();
        } catch {
            // Defensive: keep the last committed snapshot; the turn is terminal either
            // way and the command already produced its answer.
        }

        // The TURN record must be durable before the 202 leaves. Unlike the core
        // refresh above (best effort), a failed terminal save IS an error: the server
        // cannot promise a transcript it did not write.
        //
        // SKIPPED for a disposed session or a closing store (the P1-B rule executeTurn
        // follows): remove()/dispose() already cleared this session from the map, so a
        // save here would rewrite the document WITHOUT it (or with an empty session
        // list) and destroy the graceful-shutdown file. The command already ran, and
        // publish() is a no-op for a disposed session either way.
        //
        // C8-m4: a failed write must still TERMINATE the live turn. The published
        // frames are the only view a watcher has, and the one before this call said
        // `running`; skipping the terminal upsert (the old behaviour: throw first,
        // publish never) left every browser with an in-flight card that no later frame
        // would ever close. So the terminal frames go out FIRST, and the failure is
        // rethrown so the route still answers 500 — the durability problem is
        // reported, never swallowed. The status is downgraded to `error` rather than
        // kept `done`, because "done" would claim a transcript the disk refused.
        if (!session.disposed && !this.shuttingDown) {
            try {
                await this.persistOrThrow(undefined, { fenceSessions: [session.id] });
            } catch (error) {
                turn.status = 'error';
                turn.updatedAt = Date.now();
                session.updatedAt = turn.updatedAt;

                // Same closing sequence as the success path below: one terminal upsert
                // replaces the running row, and the idle snapshot only rides out when
                // nothing else in this session is still live.
                this.publish(session, { type: 'turn', turn: copyTurn(turn) });

                if (this.isIdle(session)) {
                    this.publish(session, { type: 'snapshot', session: this.snapshot(session) });
                }

                throw error;
            }
        }

        // One terminal upsert replaces the running row for every watcher.
        this.publish(session, { type: 'turn', turn: copyTurn(turn) });

        // The drain snapshot rides the SAME rule as the lane pump: publish only when
        // NOTHING else is live, so a sibling conversation that is still executing
        // never receives a premature "everything settled".
        const finished = this.snapshot(session);

        if (this.isIdle(session)) {
            this.publish(session, { type: 'snapshot', session: finished });
        }

        // `settled` is already resolved: the caller (a test, or a host that wants the
        // answer) never has to poll, because the command completed before the response.
        return { session: finished, turn: copyTurn(turn), settled: Promise.resolve() };
    }

    // Validate the optional `threadId` submit field. A non-string or blank value is
    // a 400 BEFORE any mutation; an unknown id is a 404 (an honest "no such
    // conversation" rather than silently opening a new thread).
    //
    // A SOFT-DELETED id is NOT in that 404 set (F-A Defect 2, 2026-11-15): R2 retains the
    // row, and a host that addresses it by id explicitly is reviving it, exactly as
    // `resumeThread` and the harness's own `sendThreadInput` already did. See
    // `steerIntoThread`, which resolves the retained row instead of refusing.
    private normalizeThreadId(value: unknown): string | undefined {
        if (value === undefined) return undefined;

        if (typeof value !== 'string' || value.trim().length === 0) {
            throw new SessionError(400, '`threadId` must be a non-empty string when present.');
        }

        return value.trim();
    }

    // STEER a running thread, or return undefined when it is not running (the
    // caller then enqueues a continuation). The owning turn is returned rather
    // than a duplicate record: its event log is where the steered text lands.
    //
    // ASYNC because of worker mode: in line the runtime answers `steerThread` synchronously,
    // while a lane answers its `steer.result` frame (./workers/lane-host.ts), and the store may
    // only claim the guidance landed once one of those two says so (T12).
    private async steerIntoThread(
        session: Session,
        threadId: string,
        input: string,
        attachments: readonly HarnessAttachment[],
        references: readonly AgentResultReference[]
    ): Promise<EnqueuedTask | undefined> {
        if (!this.threadsSupported(session)) {
            throw new SessionError(400, 'This session does not support persistent threads.');
        }

        const record = session.harness.thread(threadId);

        if (record === undefined) {
            // F-A Defect 2 (2026-11-15) — THE OTHER HOST DOOR REVIVES WHAT THIS ONE REFUSED.
            // `harness.thread()` names only ACTIVE conversations, so a soft-deleted (R2:
            // `inactive`, hidden, RETAINED) thread used to answer 404 here, while the harness
            // door `sendThreadInput` — the very call this submit becomes — revives the same id,
            // and `resumeThread` (below) already resolves the retained row and reactivates it.
            // Two host doors, two contracts for the same explicit address, and
            // `reactivateThreadRow` was unreachable for an inactive thread through the submit
            // route that needs it most. The ruling: a host that names a thread by id gets the
            // SAME contract at both doors, so the retained row is resolved here and the submit
            // proceeds; listings and rosters stay blind, because they never come through this
            // lookup (they read `harness.threads()` / `isThreadInactive`, and both still hide it
            // — pinned in ./threads.test.ts).
            //
            // WHY THE MARK IS LIFTED IN `executeTurn`, NOT HERE: the kernel owns the LIVE
            // record's marker (this handle is a detached copy — ../harness.ts
            // `threadRecordCopy`), and `session.core` is re-derived from `harness.snapshot()` at
            // every persist. Clearing the store's row before the kernel clears its own would
            // flap the document (clear, re-stamp from the still-marked snapshot, clear again).
            // `executeTurn` calls `reactivateThreadRow` IMMEDIATELY BEFORE `sendThreadInput`
            // lifts the kernel mark, which is the ordering that closes it (see that method, and
            // the R2/AC4 note at the `sendThreadInput` call site in `executeTurn`).
            if (this.isThreadInactive(session, threadId)) return undefined;

            throw new SessionError(404, `Unknown thread "${threadId}".`);
        }

        const lane = session.lanes.get(threadId);
        const running = record.status === 'running' || lane?.active !== undefined;
        if (!running) return undefined;

        // F3: the runtime's steering API carries TEXT only. An attachment-only (or
        // attachment-bearing) focused submit must never pretend its bytes were
        // delivered, so it becomes a queued continuation in the same thread and
        // keeps them.
        if (attachments.length > 0) return undefined;

        // Reference context is part of the steered text: a focused follow-up gets
        // exactly what a normal turn prompt would (block content inside the shared
        // delimiters). A target that cannot contribute its RECORDED CONTENT right now
        // cannot be injected safely — that is a row still `queued`/`running`, and after
        // R-TREF also a TERMINAL row that left no answer (`error`/`cancelled`, or a
        // `done` block that recorded no content). Such a submit becomes a queued CONTINUATION
        // instead (it expands at execution, where the content or the unavailable-result
        // note is composed) rather than steering without its context.
        const steeredText = this.composeSteerReferences(session, input, references);
        if (steeredText === undefined) return undefined;

        let receipt;
        try {
            receipt = this.workerExecution
                ? await this.steerOnLane(session, threadId, steeredText)
                : session.harness.steerThread(threadId, steeredText);
        } catch (error) {
            // A runtime refusal is a client/lifecycle error (400/429), never a 500.
            throw this.threadError(error, 'Could not steer the thread');
        }

        if (!receipt.queued) return undefined;

        const owning = this.owningTurnOf(session, threadId);

        if (owning === undefined) {
            // A runtime-driven child run (a delegation) can be running without a
            // server turn of its own; its steering target is the parent turn, which
            // is found through the owner chain. Reaching here means no recorded turn
            // owns the conversation, so there is nothing to report as the accepting
            // record.
            throw new SessionError(
                409,
                `Thread "${threadId}" is running but no recorded turn owns it; stop it before submitting.`
            );
        }

        // Audit WITHOUT duplicating the event transcript: the guidance itself
        // appears in the conversation at the next model boundary; the owning turn
        // keeps what was sent, when, and which blocks it carried.
        const at = Date.now();
        const submit = {
            // T13: the submit's own durable identity, minted ONCE here. The context
            // bar keys one segment per submit, and the two figures it used to derive
            // that key from (`at` + text length) are not unique — a double Enter on two
            // equal-length messages lands in the same millisecond. An id also survives
            // the ring truncation below: trimming an older submit can never renumber a
            // surviving one, and it is the key the T14 text archive is addressed by.
            id: randomUUID(),
            at,
            prompt: input,
            // T12b: attribute the steer to the conversation it actually
            // reached. A parent turn owning a running CHILD records the child
            // id; a normal steer into the owner's own thread omits the field
            // (keeping the pre-T12b wire shape for root conversations).
            ...(owning.threadId !== undefined && owning.threadId !== threadId ? { threadId } : {}),
            ...(references.length === 0 ? {} : { references: references.map((reference) => ({ ...reference })) })
        };

        owning.steers = [...(owning.steers ?? []), submit].slice(-MAX_STEER_RECORDS) as SessionTurn['steers'];

        // T14: the durable TEXT archive, keyed by that same identity. The ring above is the
        // operational audit (and the compact row), so its 65th submit used to strand the
        // context bar's own segment for an older guidance text: the segment stayed on the
        // bar, while its click had nothing left to return. This archive keeps the EXACT
        // submitted text of EVERY submit the server accepted, so any segment the bar draws
        // resolves — now, after a restart, and however long the turn was steered — and it is
        // what the fold mints steered segments from (./turn-projector.ts `syncSteerBlocks`).
        // T15: it is NOT truncated. An accepted submit is the user's own data, so the archive
        // keeps all of it; its volume is bounded at the source instead — one entry per accepted
        // steer, guidance is only accepted while a thread runs (the runtime drains the queue at
        // the next safe boundary), and every submit is already capped at 200,000 characters by
        // `validateInput`/`MAX_INPUT_LENGTH` above (line 1130) before it can reach this line.
        // That is the same reasoning that leaves `turn.events` unbounded. The 64-entry cap
        // above belongs to the rolling audit ring, not to this record. It carries only what a
        // text answer needs (no `references`: the audit ring above is where the bound blocks
        // live).
        owning.steerTexts = [
            ...(owning.steerTexts ?? []),
            {
                id: submit.id,
                at,
                prompt: input,
                ...(submit.threadId === undefined ? {} : { threadId: submit.threadId })
            }
        ] as SessionTurn['steerTexts'];

        session.updatedAt = at;

        // T14: steer the DISPLAY as well as the record. A steered submit is not a recorded
        // event, so the cached fold would otherwise not draw this submit's context segment
        // until the run's next event — while the reader has already typed it and (with the
        // archive above) its text is durable. Adopting here means the segment is on the bar
        // and resolvable through `blockDetail` from the moment the submit is accepted, and
        // the returned ops go to live display watchers exactly like a recorded event's do.
        // No cached projector means nothing to adopt yet: the turn's first event (or its
        // settle) folds the whole submit list anyway.
        const liveProjection = session.projections.get(owning.id);

        if (liveProjection !== undefined) {
            this.publishViewOps(session, owning.id, at, liveProjection.syncSteers(at));
        }

        // Steering is delivered to a LIVE run and is lost on restart by definition
        // (the run is interrupted). The audit record is durable, but a write failure
        // must not claim the guidance was rejected: it IS queued in the runtime, so
        // report the real outcome and surface the write error separately.
        this.persistBestEffort();

        return {
            session: this.snapshot(session),
            turn: copyTurn(owning),
            // Nothing to await: the text is folded into the run already in flight.
            settled: Promise.resolve(),
            steered: true,
            steeredThreadId: threadId
        };
    }

    // The recorded turn that owns a running thread: its own lane, an ancestor
    // lane's turn (a delegated child runs inside its parent), else the newest
    // running turn (a legacy-pump thread turn). Undefined only for runtime-driven
    // work no server turn recorded.
    private owningTurnOf(session: Session, threadId: string): SessionTurn | undefined {
        const own = session.lanes.get(threadId)?.active;
        if (own !== undefined) return own;

        if (!this.threadsSupported(session)) return undefined;

        const records = new Map(session.harness.threads().map((record) => [record.id, record]));
        const seen = new Set<string>([threadId]);
        let current = records.get(threadId)?.ownerThreadId;

        while (current !== undefined && !seen.has(current)) {
            seen.add(current);

            const ancestor = session.lanes.get(current)?.active;
            if (ancestor !== undefined) return ancestor;

            current = records.get(current)?.ownerThreadId;
        }

        const byThread = [...session.turns]
            .sort((left, right) => left.index - right.index)
            .filter((turn) => turn.threadId === threadId && turn.status === 'running')
            .pop();
        if (byThread !== undefined) return byThread;

        return [...session.turns]
            .sort((left, right) => left.index - right.index)
            .filter((turn) => turn.status === 'running')
            .pop();
    }

    // Open the STANDALONE host thread for an unfocused submit (R1-R6).
    //
    // F2: a reference is NOT ownership. `ownerThreadId` is reserved for the
    // runtime's delegation lineage (a child conversation). A "# connected" submit
    // records the relation on the TURN (`references`) and the roster derives
    // `connectedThreadIds` from those links, so stopping/deleting a referenced
    // source can never abort or purge this new conversation.
    //
    // F8: the runtime's host-thread bound is a lifecycle failure, not a server bug.
    // It becomes an actionable 429; any other harness refusal is a 400.
    private createSubmitThread(session: Session): string {
        try {
            return session.harness.createThread(session.preset.entry).id;
        } catch (error) {
            throw this.threadError(error, 'Could not open a new thread');
        }
    }

    // Map a runtime thread error onto a client status. Capacity ("already has N
    // independent threads … delete a terminal one") is a 429; everything else the
    // runtime refuses about a thread operation (unknown agent, blank/oversized
    // label, …) is a 400. The message stays the runtime's actionable text.
    private threadError(error: unknown, context: string): SessionError {
        const message = messageOf(error);

        if (/already has \d+ independent threads|delete a terminal one/i.test(message)) {
            return new SessionError(429, `${context}: ${message}`);
        }

        return new SessionError(400, `${context}: ${message}`);
    }

    // Drain the queue strictly FIFO, one turn at a time (R4).
    //
    // The pump is decoupled from clients: it is started by enqueue(), never by a
    // stream, so work accepted with 202 continues after the browser disconnects.
    // Watchers can neither cancel nor block it (publish never awaits, never
    // throws, and drops a failing watcher).
    //
    // The single-flight gate is shared with run()/callTool()/reset(): while one of
    // those holds `busy`, the pump parks in waitForBusy() and retries the SAME
    // head afterwards, so no turn is skipped and none runs concurrently with a
    // legacy run or a manual call. `pumping` is set synchronously before the first
    // await, so a second enqueue can never start a second worker.
    private async pump(session: Session): Promise<void> {
        if (session.pumping) return;
        session.pumping = true;

        try {
            while (!session.disposed) {
                // Peek, never shift: a turn only leaves the queue when the pump
                // actually starts it (or cancel-all drops it). That is what keeps
                // FIFO intact across waits.
                const head = session.queue[0];
                if (head === undefined) break;

                if (session.busy) {
                    await this.waitForBusy(session);
                    continue;
                }

                session.queue.shift();

                try {
                    // An unfocused submit runs inside the host thread it opened; its
                    // transcript is empty, so no fresh-block reset is needed. The
                    // legacy `/messages` path (threadId undefined) keeps the reset.
                    await this.executeTurn(
                        session,
                        head,
                        undefined,
                        undefined,
                        head.threadId === undefined ? { freshBlock: true } : { threadId: head.threadId }
                    );
                } catch (error) {
                    // executeTurn absorbs harness failures itself; this is the
                    // last-resort guard so an unexpected internal throw can never
                    // park the queue with `pumping` stuck true. The turn is
                    // terminal as an error and the next one still runs.
                    session.status = 'error';
                    session.lastError = messageOf(error);
                    head.status = 'error';
                    head.updatedAt = Date.now();
                    this.publish(session, { type: 'turn', turn: copyTurn(head) });
                    this.settle(head, session);
                    this.releaseDrain(session);
                }
            }
        } finally {
            session.pumping = false;

            // DRAIN: nothing is queued and nothing is executing, so watchers get a
            // self-sufficient final snapshot (the same frame the legacy stream
            // ends with). Suppressed after remove()/dispose().
            if (!session.disposed) {
                this.publish(session, { type: 'snapshot', session: this.snapshot(session) });
            }

            this.releaseDrain(session);
        }
    }

    // Drain ONE thread lane, strictly FIFO, while sibling lanes keep running (R1-R6).
    //
    // The harness already serializes inside a thread, but the server keeps its own
    // backlog so a queued continuation is a recorded turn the client can address
    // before it starts. The session's exclusive gate (a legacy run or a manual call)
    // parks this lane exactly like the legacy pump, so a shared-store mutation never
    // interleaves with a thread's run; lanes never block EACH OTHER.
    private async pumpLane(session: Session, lane: ThreadLane): Promise<void> {
        if (lane.pumping) return;
        lane.pumping = true;

        try {
            while (!session.disposed) {
                const head = lane.queue[0];
                if (head === undefined) break;

                if (session.busy) {
                    await this.waitForBusy(session);
                    continue;
                }

                lane.queue.shift();

                try {
                    await this.executeTurn(session, head, undefined, undefined, {
                        threadId: lane.threadId,
                        lane
                    });
                } catch (error) {
                    // Same last-resort guard as the legacy pump: never leave the
                    // lane parked with a stuck flag.
                    session.status = 'error';
                    session.lastError = messageOf(error);
                    head.status = 'error';
                    head.updatedAt = Date.now();
                    this.publish(session, { type: 'turn', turn: copyTurn(head) });
                    this.settle(head, session);
                    this.releaseDrain(session);
                }
            }
        } finally {
            lane.pumping = false;

            // Drain frame: only when the WHOLE session is idle, so a sibling lane
            // that is still executing does not get a premature "everything done".
            if (!session.disposed && this.isIdle(session)) {
                this.publish(session, { type: 'snapshot', session: this.snapshot(session) });
            }

            this.releaseDrain(session);
        }
    }

    // No accepted-but-unstarted work and no live run anywhere in the session.
    private isIdle(session: Session): boolean {
        if (session.pumping || this.pendingCount(session) > 0) return false;
        if (this.laneActive(session)) return false;

        for (const lane of session.lanes.values()) {
            if (lane.pumping) return false;
        }

        return true;
    }

    // Attach an SSE watcher to a session's queue stream.
    //
    // The snapshot is captured in the SAME synchronous call that registers the
    // watcher, so the client receives a state that is never newer than the frames
    // that follow: publish() can only run in another async tick, and the route
    // buffers frames until the initial snapshot write resolves (see api.ts).
    //
    // `close` ends the stream server-side when the session disappears. The caller
    // must call `unsubscribe` when its client disconnects; that only detaches the
    // watcher and NEVER cancels a task — the pump owns execution, not the stream.
    watch(id: string, emit: Emit, close: () => void = () => {}): SessionWatch {
        const session = this.require(id);
        const watcher: SessionWatcher = { emit, close };
        session.watchers.add(watcher);

        return {
            snapshot: this.snapshot(session),
            unsubscribe: () => {
                session.watchers.delete(watcher);
            }
        };
    }

    // Resolves once the queue has drained (no pending turns, no pump work). Used
    // by tests and tools that want to wait out a submitted backlog; the HTTP
    // contract never blocks on it.
    async waitForIdle(id: string): Promise<void> {
        const session = this.require(id);

        // Wait until EVERY source of work has settled: the legacy pump, every lane
        // pump, its backlog, and any active run. A wake for one lane is harmless —
        // the loop re-checks the whole session.
        while (!session.disposed && !this.isIdle(session)) {
            await new Promise<void>((resolve) => {
                session.drainWaiters.push(resolve);
            });
        }
    }

    // Park until the single-flight gate is released. Resolving early (busy went
    // false before registration) is harmless: the pump re-checks the head.
    private waitForBusy(session: Session): Promise<void> {
        if (!session.busy) return Promise.resolve();

        return new Promise<void>((resolve) => {
            session.busyWaiters.push(resolve);
        });
    }

    private releaseBusy(session: Session): void {
        const waiters = session.busyWaiters.splice(0);
        for (const wake of waiters) wake();
    }

    private releaseDrain(session: Session): void {
        const waiters = session.drainWaiters.splice(0);
        for (const wake of waiters) wake();
    }

    // Resolve the enqueue() completion for one turn exactly once.
    private settle(turn: SessionTurn, session: Session): void {
        const resolve = session.settlers.get(turn.id);
        if (resolve === undefined) return;

        session.settlers.delete(turn.id);
        resolve();
    }

    // -----------------------------------------------------------------------
    // T16: the live-change signal plane (the realtime hub's source of truth).
    //
    // WHY SIGNALS AND NOT A WATCHER
    // ----------------------------
    // The stream owner needs to know WHEN a turn row, a display fold, a usage tally, an
    // owner question, a conversation, or a transcript changed, so the shared epoch/revision
    // hub (./api-events.ts) can move the right counters and the broker can fan a small target
    // update out. It must NOT get that by opening a `watch()`/`watchView()` subscription or
    // calling `get()`/`getView()`: every one of those builds a full snapshot or a whole
    // compiled view document, which is exactly the payload class the target contract removed,
    // and a per-connection observer would pay it again per client.
    //
    // So the store emits an IDENTITY-ONLY signal at the hooks it already has (`publish`,
    // `publishViewOps`, the action settlement, the thread/transcript writes). Nothing here
    // copies a turn, and the display OPS list - which the recorder already computed for the
    // view surface - rides by reference. The observer (installed by ./api.ts, which owns the
    // hub) rebuilds the one small wire body from the live record it is allowed to read, and
    // the counters move in ONE place for both HTTP and WS.
    //
    // The observer is a fan-out, never a gate: it runs synchronously inside the mutation and
    // an observer that throws is ignored, so a broken transport can never fail a run.
    // -----------------------------------------------------------------------

    /**
     * One live change, stated as identity plus (at most) the ops the recorder already made.
     * The payload body is the observer's job; the store only ever names WHAT moved.
     */
    streamObserver: StoreStreamObserver | undefined;

    /** Install (or clear) the live-change observer. One per store, owned by ./api.ts. */
    setStreamObserver(observer?: StoreStreamObserver): void {
        this.streamObserver = observer;
    }

    /** Fan one signal out. Never throws: a dead hub must not break a run or a write. */
    private notifyStream(signal: StoreStreamSignal): void {
        const observer = this.streamObserver;

        if (observer === undefined) return;

        try {
            observer(signal);
        } catch {
            // The hub/transport layer owns its own failures; the mutation already committed.
        }
    }

    /**
     * Derive the signal a raw frame implies. Only the kinds the contract STREAMS are mapped:
     * a `text`/`reasoning` delta is carried by `display.ops`, and a `tool_call`/`tool_result`
     * pair by the display row's step, so per-event frames here stay rare and bounded.
     */
    private signalForFrame(session: Session, item: SessionStreamItem): void {
        if (this.streamObserver === undefined) return;

        const at = Date.now();

        if (item.type === 'turn') {
            this.notifyStream({ kind: 'turn.upsert', sessionId: session.id, turnId: item.turn.id, at });

            // The server-summed tally rides the turn record, so the row transition is the moment
            // the figures are true. `usage.updated` is announced here (once, on the terminal
            // transition) rather than per delta, because it is a figure update and not a stream of
            // figures - a client applies the patch or re-reads, and can never double-count.
            if (
                item.turn.usage !== undefined &&
                (item.turn.status === 'done' || item.turn.status === 'error' || item.turn.status === 'cancelled')
            ) {
                this.notifyStream({ kind: 'usage.updated', sessionId: session.id, turnId: item.turn.id, at });
            }

            return;
        }

        if (item.type === 'snapshot') {
            // A snapshot frame means session metadata (status/queue/last error) moved, which is
            // a `session.updated` patch - never a snapshot transfer.
            this.notifyStream({ kind: 'session.state', sessionId: session.id, at });

            return;
        }

        // Only the two event kinds the contract STREAMS as their own update are mapped here; a
        // `failed` frame carries no event, and text/reasoning deltas ride `display.ops`.
        if (item.type !== 'event') return;

        const event = item.event;

        if (event.type === 'action_request' && event.request !== undefined) {
            this.notifyStream({ kind: 'action.opened', sessionId: session.id, requestId: event.request.requestId, at });

            return;
        }

        if (event.type === 'usage') {
            this.notifyStream({ kind: 'usage.updated', sessionId: session.id, turnId: item.turnId, at });
        }
    }

    // Fan a frame out to every watcher. NEVER throws and never awaits: a dead,
    // slow, or hostile watcher is dropped/ignored, so it can neither cancel a turn
    // nor block the pump. Each watcher gets its OWN deep copy, the same rule
    // copyTurn applies to every client-facing record, so one listener mutating a
    // frame cannot corrupt a sibling's.
    private publish(session: Session, item: SessionStreamItem): void {
        if (session.disposed) return;

        // T16: the hub signal rides the fan-out the store already performs, so a run that
        // nobody is watching over SSE still moves the shared counters the stream needs.
        this.signalForFrame(session, item);

        for (const watcher of [...session.watchers]) {
            let frame: SessionStreamItem;

            try {
                frame = JSON.parse(JSON.stringify(item)) as SessionStreamItem;
            } catch {
                // Non-serializable frame: never send a half-copied record.
                continue;
            }

            try {
                // Typed as `unknown` so the promise check below works for a plain
                // `void` emitter as well as an async one.
                const result: unknown = watcher.emit(frame);

                // A rejected write means the client went away between frames.
                // Detach it; the turn must not be affected.
                if (result instanceof Promise) {
                    void result.catch(() => {
                        session.watchers.delete(watcher);
                    });
                }
            } catch {
                session.watchers.delete(watcher);
            }
        }

        // R3: the compact surface is derived here, so EVERY lifecycle transition that
        // already publishes a raw frame (queued/running/terminal upserts, command
        // turns, cancel, thread and transcript mutations, drain snapshots) automatically
        // produces its display equivalent. Event frames are the one exception: the
        // recorder emitted that event's display ops already.
        this.mirrorView(session, item);
    }

    // Start a NEW block with a fresh conversation. Only agent histories are
    // cleared: `Agent.reset()` reseeds the instruction messages and nothing else.
    // This is the "explicit suitable API" — `harness.reset()` would also wipe
    // discovery, todos, and record stores, which are session capabilities, not the
    // previous conversation's transcript.
    //
    // Historical results remain in `session.turns[].events`, which is exactly what
    // expandReferences and the shared result-block helpers read. A tool that wants
    // prior results must therefore read that archive (or a session-provided view of
    // it), never the live agent transcript this reset clears.
    private resetConversations(session: Session): void {
        for (const brain of Object.values(session.harness.agents)) {
            brain.reset();
        }
    }

    // Execute ONE turn against the harness. Called by run() (legacy, with a
    // per-response emitter) and by the pump (watcher fan-out only).
    //
    // Caller guarantees the single-flight gate is free. `busy` is taken
    // synchronously here and released in `finally`, so a manual call or legacy run
    // can never overlap this harness call.
    //
    // Emitter semantics are deliberately split:
    //   - legacy `emit` failure still aborts the run (the old behaviour: a dead
    //     stream must not keep spending provider time),
    //   - watcher failure only detaches that watcher (publish()).
    //
    // `signal` (optional) is the LEGACY response's disconnect signal. It is
    // forwarded to THIS turn's controller only, and the forwarder is removed in the
    // `finally` below. That identity is what prevents a late disconnect — arriving
    // after this turn released the gate but before its response closed — from
    // aborting a DIFFERENT turn the queue pump has since started.
    private async executeTurn(
        session: Session,
        turn: SessionTurn,
        legacyEmit?: Emit,
        signal?: AbortSignal,
        execution: TurnExecutionOptions = {}
    ): Promise<void> {
        const lane = execution.lane;
        const threadId = execution.threadId;
        const freshBlock = execution.freshBlock === true;

        // Claim the execution slot BEFORE the first await. A LANE turn takes its own
        // lane slot (so sibling lanes keep running). Every other turn — a legacy
        // `/messages` run and an unfocused queued turn — takes the session's
        // exclusive gate, which is what serializes real runs against manual tool
        // calls and each other. Everything below runs inside the try/finally, so no
        // exceptional setup can leave a flag stuck.
        const controller = new AbortController();

        if (lane === undefined) {
            session.busy = true;
            session.legacyRunning = true;
        } else {
            lane.active = turn;
            lane.controller = controller;
            lane.stopRequested = false;
        }

        const usageField = (): { usage?: HarnessUsage } =>
            turn.usage === undefined ? {} : { usage: { ...turn.usage } };

        // Bound to THIS controller and THIS turn: `session.controller` is swapped by
        // the next turn, so the guard below turns a stale signal into a no-op.
        const forwardAbort = (): void => {
            if (session.controller !== controller) return;

            session.cancelled = true;
            controller.abort();
        };

        // A run is cancelled when the store asked THIS run to stop (lane) or the
        // legacy session flag is set, or when its own controller aborted. A lane
        // classification must never inherit a sibling's cancel.
        const wasCancelled = (): boolean =>
            (lane === undefined ? session.cancelled : lane.stopRequested) || controller.signal.aborted;

        let failure: string | undefined;

        // P3: ONE serial write chain for THIS turn's legacy SSE frames.
        //
        // The harness awaits the progress it emits from its main loop, but
        // BACKGROUND deliveries (scheduler wake / tool-completion mailboxes, see
        // harness.ts enqueueMailbox) call the same sink concurrently, and neither
        // adapter serializes an emitter — service.ts createHarnessSseResponse, the ONE
        // writer both adapters now stream through (issue 0006), suspends on
        // backpressure, so two concurrent frames could be flushed out of order.
        // Queuing each frame behind the previous
        // one keeps wire order exact under backpressure: nothing is reordered and
        // nothing is dropped. The /events route already guarantees this with its
        // own `tail` chain (api.ts watchSessionRoute); this is the same rule for
        // the legacy stream. The chain is per turn, so a finished turn can never
        // delay the next one (a legacy response carries exactly one run).
        let legacyChain: Promise<void> = Promise.resolve();

        // Queue one legacy frame. The returned promise rejects for THIS frame only
        // (the caller decides: a dead stream aborts the run, the old contract),
        // while `legacyChain` stays alive so one rejected write cannot wedge the
        // frames behind it — and the rejection is handled here, so it can never
        // surface as an unhandled rejection. A queue turn (no legacy emitter)
        // resolves without writing.
        const writeLegacy = (item: SessionStreamItem): Promise<void> => {
            const write = legacyEmit;

            const written: Promise<void> = legacyChain.then(() => (write === undefined ? undefined : write(item)));

            legacyChain = written.then(
                () => undefined,
                () => undefined
            );

            return written;
        };

        try {
            const startedAt = Date.now();

            // The turn is already in `session.turns` with a stable id/index. Starting
            // it stamps `startedAt` (absent while queued) and makes it the running row.
            turn.status = 'running';
            turn.startedAt = startedAt;
            turn.updatedAt = startedAt;

            // Aggregate status: any live run reports 'running'. A run only clears
            // the error banner when nothing else is executing, so a sibling's
            // failure is not erased by a later start.
            const othersActive = lane === undefined ? this.laneActive(session) : session.legacyRunning;

            session.status = 'running';
            if (!othersActive) session.lastError = undefined;
            if (lane === undefined) {
                session.cancelled = false;
                session.controller = controller;
            }
            session.updatedAt = startedAt;

            // Durability at the turn-start transition: the running row exists before
            // any provider work, so a crash mid-run leaves an explicit interrupted
            // turn instead of a prompt that vanished. A write failure here fails the
            // turn (the catch below) BEFORE it spends provider time.
            //
            // T10: the entry agent's instruction source is frozen INTO that same write,
            // so an interrupted turn still rebuilds its `system` segment with the counts
            // it ran with — and a preset/instruction edit made later cannot silently
            // move a number a client has already been shown (R4/R6).
            this.noteInstructionSource(session, turn.id, runAgentOf(session, turn));
            await this.persistOrThrow(undefined, { fenceSessions: [session.id] });

            // Legacy disconnect → cancel THIS run only. Registered after the
            // controller is published and removed in the finally, so it can never
            // reach the next queued turn.
            if (signal !== undefined) {
                signal.addEventListener('abort', forwardAbort, { once: true });
                if (signal.aborted) forwardAbort();
            }

            // ONE recorder for THIS run: it appends to this turn and fans the frame
            // out. It is published on the session (legacy run) or on the lane and is
            // bound into the run's async context, so concurrent thread runs never
            // record into each other (see buildHarness/progress).
            const record = async (event: HarnessEvent): Promise<void> => {
                // Record first: the server's turn is authoritative even when the client
                // that opened the stream disappeared (a reload, a cancel by disconnect).
                // `at` is the one server timestamp shared by the frame and the parallel
                // `eventTimes` entry, so a client and a reload agree exactly.
                //
                // The event's POSITION is captured before the push: it is the address a
                // display step carries (`DisplayStep.id == String(index)`), which is what
                // lets the lazy detail route resolve one step's request AND response
                // bytes before and after a restart (R2/R4).
                const index = turn.events.length;
                // Fold through THIS turn's projector BEFORE the record grows, so a
                // lazily-created projector folds exactly the prior events — the identical
                // call sequence a restore's cold fold performs (live ≡ replay, the one
                // rule ./turn-projector.ts is built on).
                const projector = this.projectorFor(session, turn);
                const record: SessionTurnEvent = copyEvent(event);
                // DISPLAY LANE (C1): stamped here, at record time, from the conversation's
                // CURRENT lane (see `contextLaneOf` for why it is re-read per event rather
                // than cached at turn start). A lane of 0 is NOT written, so an ordinary
                // turn's events keep the exact bytes — and the exact journal lines — they
                // had before lanes existed, and the display fold omits `ContextBlock.lane`.
                //
                // This is the ONLY place the number enters the record. Nothing in the
                // runtime reports a lane (a `HarnessEvent` knows nothing about the bar), and
                // nothing downstream may invent one: the fold copies it, the journal and the
                // document persist it verbatim, a renderer only groups by it.
                const lane = this.contextLaneOf(session, turn.threadId);

                if (lane !== 0) record.lane = lane;

                const at = Date.now();
                turn.events.push(record);
                turn.eventTimes?.push(at);

                // R4: every step is durable, including text/reasoning deltas (which the
                // old checkpoint policy left unwritten until the terminal save) and a
                // command turn's synthesized pair. Best-effort by POLICY — a full disk
                // must not change a run's outcome — and never silent: the failure is
                // retained on the session and reported through `journalErrors`.
                this.journalAppend(session, turn.id, index, at, record);

                // F6: remember which persistent conversation each invocation ran in.
                // The START frame of a root host run or a delegated child names the
                // invocation; the runtime roster maps it to the conversation. Branch
                // frames are transcript-ephemeral and deliberately skipped.
                //
                // R19: the frame's `epoch` rides along so the entry is keyed to THIS RUN
                // (../types/index.ts:3042 `HarnessThread.epoch`, optional by contract). An
                // epoch-less frame writes the bare-id key it always wrote, and a document
                // full of those resolves exactly as it did before this change.
                if (
                    record.type === 'start' &&
                    record.thread !== undefined &&
                    record.thread.kind === undefined &&
                    record.thread.branchId === undefined
                ) {
                    this.noteInvocationThread(session, record.thread.id, record.thread.epoch);
                }

                // T10: freeze every agent's instruction source the moment its first
                // frame is recorded — BEFORE the display fold reads it, so the section's
                // `system` segment counts the bytes this run really carried, and before
                // the next checkpoint makes them durable (live ≡ replay).
                if (record.type === 'start') this.noteInstructionSource(session, turn.id, record.agent);

                // Token tally, accumulated here so every client reads the SERVER's
                // figure. Only the per-request `usage` event counts: the harness also
                // repeats the final request's usage on `done`, and adding that too
                // would double the last step. Folded BEFORE the display fold, because the
                // turn-level token figures come off this tally.
                if (record.type === 'usage') turn.usage = addUsage(turn.usage, record.usage);

                turn.updatedAt = at;

                // The compiled display fold: one event in, bounded display ops out. This
                // is the cache every `/views` read serves, so nothing recomputes it.
                const ops = projector.apply(record, at, index);

                // Durable transitions: the journal above carries every step, so the full
                // document is rewritten on a bounded interval rather than once per step
                // (R4). The strict turn-start save and the terminal save below are
                // unchanged, so no structural transition ever relies on the interval.
                this.checkpoint(session);

                // Display frames go out even to a run that was just cancelled: a second
                // tab's board must not lose rows the server still recorded. The RAW
                // stream keeps its historical "stop sending when aborted" rule.
                this.publishViewOps(session, turn.id, at, ops);

                // A cancelled run keeps recording but stops sending: the stream is gone
                // or the client asked to stop. No progress event is buffered.
                if (controller.signal.aborted) return;

                // LEGACY stream first: a failed write aborts the run (old contract).
                // Queued on the per-turn chain, so concurrent deliveries keep wire
                // order (P3); a failed legacy write (or a dead stream) still aborts
                // this run instead of keeping provider time running for nobody.
                if (legacyEmit !== undefined) {
                    try {
                        // The emitted frame is another copy so a stream listener cannot
                        // mutate the record the snapshot will hand to the next client.
                        // The running tally rides along (when there is one) so a live
                        // tile never has to accumulate usage itself.
                        await writeLegacy({
                            type: 'event',
                            turnId: turn.id,
                            event: copyEvent(record),
                            at,
                            ...usageField()
                        });
                    } catch {
                        // The client went away mid-run. Abort the harness instead of
                        // letting it keep spending provider time on a dead stream.
                        session.cancelled = true;
                        controller.abort();
                        return;
                    }
                }

                // QUEUE watchers afterwards: fan-out never aborts, never blocks.
                this.publish(session, {
                    type: 'event',
                    turnId: turn.id,
                    event: copyEvent(record),
                    at,
                    ...usageField()
                });
            };

            if (lane === undefined) session.sink = record;
            else lane.sink = record;

            // Open the turn frame before the harness emits anything, so a client never
            // sees an event it cannot attribute. A failed legacy write means the stream
            // is already gone: abort rather than run for nobody.
            const opening = (): SessionStreamItem => ({ type: 'turn', turn: copyTurn(turn) });

            if (legacyEmit !== undefined) {
                try {
                    await writeLegacy(opening());
                } catch {
                    session.cancelled = true;
                    controller.abort();
                }
            }

            // Watchers get the SAME shape as an upsert (the turn just became running).
            this.publish(session, opening());

            // R2 FRESH BLOCK — LEGACY PATH ONLY. A `/messages` turn is a new block:
            // the previous block's user/assistant transcript must not be inherited
            // (its results stay available through the SESSION turn record and the
            // reference expansion below). `agent.reset()` reseeds only the
            // conversation from the agent's instructions — it deliberately leaves
            // discovery, the todo list, record stores, created tools, and the
            // session's `turns` archive untouched, so historical results are not
            // discarded. This is why `harness.reset()` is NOT used here.
            //
            // A THREAD turn never resets: a host thread is born with an empty
            // transcript (a fresh block by construction), and a further submit to
            // the same thread is a CONTINUATION that must keep its history.
            if (freshBlock) this.resetConversations(session);

            // Commit the transcript as the active state. A crash during this block
            // then restores a coherent conversation rather than replaying the
            // previous block's history into it.
            try {
                session.core = session.harness.snapshot();
            } catch {
                // Defensive: keep the previous committed snapshot; the turn is
                // still valid because the live harness was reset above.
            }

            // T22 F1: this used to be an UNGATED `persistBestEffort()`, ~1 ms after the
            // strict turn-start commit above (`persistOrThrow`), i.e. a second full-document
            // rewrite of the same logical change — one measured write thrown away at every
            // single turn start. Gating it keeps the guarantee the comment above states (a
            // turn that starts more than an interval after the last commit still writes its
            // coherent fresh-block snapshot immediately) and drops the duplicate; the strict
            // save at `persistOrThrow` also stamps the gate, so the duplicate cannot come
            // back through the side door.
            this.checkpoint(session);

            // Expand AFTER the reset and only once every referenced turn is
            // terminal, so the injected text is the recorded `done` content. With
            // no references this is the user's prompt by identity. THIS run's
            // controller is handed to the park: a stop aimed at this turn aborts the
            // wait (the signal is the lane's/legacy controller's, which every stop
            // path aborts) instead of stranding the turn until its target settles.
            const composed = await this.expandReferences(session, turn, controller.signal);

            // An attachment-only task has an EMPTY prompt, which the legacy root
            // call accepts (the media parts travel separately). A persistent thread
            // run requires non-empty text, so its submit markers become the run text
            // — the same labels the composer would insert. The recorded
            // `turn.prompt` stays the user's raw (empty) text.
            const runPrompt =
                threadId !== undefined &&
                composed.trim().length === 0 &&
                turn.attachments !== undefined &&
                turn.attachments.length > 0
                    ? turn.attachments.map((attachment) => attachment.marker).join(' ')
                    : composed;

            // Root prompt + its composer attachments (T3). The attachments ride
            // ONLY on this run's root user message; core validates them once more
            // before appending history (so a corrupted restored record is rejected
            // without mutating the transcript). A text-only turn passes no key.
            const options = {
                signal: controller.signal,
                ...(turn.attachments === undefined ? {} : { attachments: turn.attachments })
            };

            // R1-R6: a turn that names a persistent thread runs IN that thread
            // (`sendThreadInput`), so its transcript, steering, and stop/delete are
            // the runtime's; the legacy `/messages` turn keeps the callable root.
            //
            // The async context is what attributes this run's progress events when
            // a sibling lane is emitting at the same time (see buildHarness).
            //
            // D4 (T14): SAME-TICK STOP GUARD, the one branch above the dispatch. When a
            // referenced target settles in the SAME macrotask a stop arrives, this turn's
            // park resolves normally instead of rejecting: `releaseTurnWaiters` runs the
            // parked resolver, and that resolver's cleanup removes the abort listener, so
            // the `controller.abort()` that follows has nothing left to reject. The turn is
            // therefore still flagged stopped (`stopRequested` / an aborted signal) while
            // `expandReferences` above returned a composed prompt, and dispatching the run
            // here would spend provider time on an answer the classification below throws
            // away. Settle it as `cancelled` WITHOUT starting the run; the classification
            // below is reached unchanged and states the same outcome.
            const stoppedBeforeRun = wasCancelled();

            // THE RESUME DEDUP (IT19 R2). A row put back on its lane by `resumeThread` carries a
            // lane-scoped claim that its root prompt is ALREADY the last committed entry of this
            // conversation; the claim is consumed here, once, by the run that earns it, so neither a
            // normal submit nor a second stop of this same row can trip the drop. It is skipped when
            // the stop guard below is going to settle the turn without dispatching a run — then the
            // recorded prompt stays where it is and a later resume claims it again.
            if (lane !== undefined && lane.resumeRecordedInput === turn.id) {
                delete lane.resumeRecordedInput;

                if (!stoppedBeforeRun && threadId !== undefined) {
                    this.releaseRecordedRootInput(session, threadId, runPrompt, turn);
                }
            }

            if (stoppedBeforeRun) {
                failure = 'The run was cancelled.';
                turn.status = 'cancelled';
            } else if (this.workerExecution) {
                // T5 (R1/D1): the whole turn - agent loop, provider stream handling, and
                // every synchronous tool body - runs on this conversation's lane worker. The
                // recorder `record` above is the lane's event sink, so the durable turn record,
                // the display fold, the journal, and both SSE streams are filled by the SAME
                // code the inline path uses; only the CPU moved.
                const result = await this.lanes().runTurn({
                    sessionKey: session.id,
                    authority: this.authorityOf(session),
                    turnId: turn.id,
                    target: this.laneTargetFor(threadId, runAgentOf(session, turn)),
                    prompt: runPrompt,
                    ...(turn.attachments === undefined ? {} : { attachments: turn.attachments }),
                    // The fresh-block rule is mirrored into the replica so both sides reset
                    // identically; an append against a transcript the two disagree about would
                    // otherwise be refused.
                    ...(freshBlock ? { reset: true } : {}),
                    signal: controller.signal,
                    onEvent: record,
                    blueprint: this.blueprintFor(session)
                });

                // Cancellation is decided HERE, from the store's own stop request - never from
                // the lane's word - so a sibling lane's cancel cannot classify this turn.
                if (result.cancelled === true) {
                    if (lane === undefined) session.cancelled = true;
                    else lane.stopRequested = true;
                }

                const fault = result.failure;
                const commitFault = result.commitFaults?.[0];

                // A lane failure is the turn's failure. A refused commit is reported with it,
                // because "the answer arrived but the state behind it was not accepted" must
                // never read as a clean success (T3 finding F8).
                if (fault !== undefined && !controller.signal.aborted) {
                    throw new Error(commitFault === undefined ? fault : `${fault} (${commitFault})`);
                }

                if (fault === undefined && commitFault !== undefined) {
                    throw new Error(`The run answered, but the lane's state was not accepted: ${commitFault}`);
                }
            } else if (threadId === undefined) {
                await this.runContexts.run({ session, turn, record }, () => session.harness(runPrompt, options));
            } else {
                // R2/AC4: an explicit host input IS the spec's reactivation. A conversation
                // that was deleted (soft: `inactive`, hidden from every roster but retained
                // with its transcript) comes back for exactly this act — the run about to
                // start proves the conversation is live again, so the marker is lifted before
                // the run is dispatched and the turn the run records cannot be read as work
                // inside a deleted conversation.
                this.reactivateThreadRow(session, threadId);

                await this.runContexts.run({ session, turn, threadId, record }, () =>
                    session.harness.sendThreadInput(threadId, runPrompt, options)
                );
            }

            // Record the run's invocation identity for the roster join. A root run
            // may report none; the thread record's latest invocation id is the
            // fallback the roster already exposes. Skipped for a turn the guard
            // above never dispatched (D4): its conversation has no NEW invocation,
            // and joining the row to the previous run's invocation would put an
            // answer this turn never produced on the roster.
            if (threadId !== undefined && !stoppedBeforeRun) {
                const invocationId = session.harness.thread(threadId)?.invocationId;
                if (invocationId !== undefined) session.turnInvocations.set(turn.id, invocationId);
            }

            // A run that settled as an abort is terminal as `cancelled` even if the
            // transport returned instead of throwing.
            if (wasCancelled()) {
                failure = 'The run was cancelled.';
                turn.status = 'cancelled';
            } else {
                turn.status = 'done';
            }
        } catch (error) {
            // A cancelled turn is terminal as `cancelled`, even though the session
            // keeps its existing error/lastError contract for the UI banner. A setup
            // failure lands here too: the finally below still releases the gate.
            const cancelled = wasCancelled();
            failure = cancelled ? 'The run was cancelled.' : messageOf(error);
            session.lastError = failure;
            turn.status = cancelled ? 'cancelled' : 'error';
        } finally {
            // Remove the legacy forwarder BEFORE the gate is released, so the next
            // queued turn can never inherit this response's abort signal.
            signal?.removeEventListener('abort', forwardAbort);

            // The slot is released exactly once, in this run's finally: no other run
            // could have replaced the recorder/controller while this one held the
            // exclusive gate or its lane.
            if (lane === undefined) {
                session.sink = undefined;
                session.controller = undefined;
                session.busy = false;
                session.legacyRunning = false;
            } else {
                lane.sink = undefined;
                lane.active = undefined;
                lane.controller = undefined;
                lane.stopRequested = false;
            }

            // N4: an unanswered question cannot outlive its run. The runtime
            // normally resolves or aborts every handler it awaits, so this is a
            // backstop; finishActionRequest makes it a no-op when there is nothing
            // left. Scoped to THIS conversation, so a sibling lane's question stays
            // answerable.
            this.expireActions(session, ACTION_RUN_ENDED_MESSAGE, threadId);

            // Release the gate on success, failure, and cancellation alike: a stuck
            // gate would reject every later chat/reset/manual call and park every
            // pump forever.
            session.updatedAt = Date.now();
            turn.updatedAt = session.updatedAt;

            // Aggregate session status: only the LAST live run decides idle/error.
            const others = this.laneActive(session) || session.legacyRunning;

            // The historical banner contract: a successful run leaves the session
            // idle, while failure AND cancellation report an error with lastError
            // (the turn itself still records 'cancelled'). With concurrent lanes the
            // LAST settled run decides, and a success clears a sibling's banner —
            // the same "later success resets the banner" rule as before.
            if (others) {
                session.status = 'running';
            } else if (turn.status === 'done') {
                session.status = 'idle';
                session.lastError = undefined;
            } else {
                session.status = 'error';
            }

            // The turn's terminal status is now visible; a turn parked while
            // referencing it may continue (and re-check) on its next tick.
            this.releaseTurnWaiters(session);
            this.releaseBusy(session);
            this.releaseDrain(session);
        }

        // F1: the DURABLE streak moves here, BEFORE the terminal checkpoint a moment below, so
        // the number that goes to disk is the number this run decided. A run that reached its
        // answer clears its conversation's network-failure streak; a run that errored on a
        // NETWORK-class cause raises it. The auto-resume decision itself is taken at the very
        // end of this method (see `autoResumeAfterNetworkFailure`), after the row is published
        // and settled.
        this.observeTerminalTurn(session, threadId, turn);

        // One terminal upsert replaces the running row for every watcher, whatever
        // the outcome. Its events array is the complete record (a client can also
        // rely on the event frames it already applied).
        //
        // The run has settled (runStack is empty), so this is the first point where
        // a fresh core snapshot is legal: capture the completed tool/discovery/
        // record state, then save before any terminal frame is sent.
        //
        // SKIPPED for a disposed session or a closing store (P1-B): the run was
        // aborted by remove()/dispose(), so this continuation lands after the
        // session left the map. Its save would serialize an empty (or
        // session-less) document and destroy the graceful shutdown file. The
        // publish() below is already a no-op for a disposed session, and the
        // settler must still resolve (asserted by the shutdown contracts).
        if (!session.disposed && !this.shuttingDown) {
            try {
                session.core = session.harness.snapshot();
                // Remember the label occurrences this turn minted, so deleting it
                // later cannot make a NEW turn re-mint the same textual label.
                this.mergeLabelHighWater(session, session.turns);
            } catch {
                // Defensive: a run that somehow still owns the harness keeps the last
                // committed snapshot. The turn is terminal either way.
            }

            this.persistBestEffort();
        }

        this.publish(session, { type: 'turn', turn: copyTurn(turn) });
        this.settle(turn, session);

        // F1: the auto-recovery attempt, LAST: the row is published, settled, and durable, so a
        // resume that re-queues it is a new accepted attempt of a terminal row rather than a
        // race with the one still being announced. Synchronous up to the requeue's first await,
        // so the lane still holds work when this returns and a `waitForIdle()` caller never
        // sees an idle window between a network failure and its retry.
        this.autoResumeAfterNetworkFailure(session, threadId, turn);

        // Legacy terminal frame: `failed` for an error/cancel, `snapshot` on
        // success. Both carry the complete session, so the last frame a response
        // sees is self-sufficient.
        //
        // Queued on the same per-turn chain (P3) so a terminal frame can never
        // overtake an event frame that is still waiting on backpressure, and a
        // failed write is swallowed exactly like the previous safeEmit helper
        // (the stream is already gone; the run is over either way).
        if (legacyEmit === undefined) return;

        if (failure !== undefined) {
            await writeLegacy({
                type: 'failed',
                error: { message: failure },
                session: this.snapshot(session)
            }).catch(() => {});
            return;
        }

        await writeLegacy({ type: 'snapshot', session: this.snapshot(session) }).catch(() => {});
    }

    // Cancel work in a session.
    //
    //   - default (no body / `{}`): cancel the ACTIVE run only, exactly as before.
    //     A manual tool call has no AbortController and is not a turn, so it is not
    //     cancellable here (its request stays open and releases the gate when it
    //     settles); the queued backlog is untouched.
    //   - `{ all: true }` (the UI Stop button): also DROP every queued turn. The
    //     dropped turns stay in `turns` as 'cancelled' records (the server record
    //     is append-only until reset), so a reload still shows what was stopped.
    //     The active turn keeps running until its abort lands; the pump then
    //     publishes the drain snapshot and exits.
    //
    // Returns true when anything was cancelled (an active run or at least one
    // queued turn). An unknown id is false; the API looks the session up first.
    // D4 (worker IO): ASYNC because the write is durable BEFORE the response. Inline this
    // still returns after the synchronous rename; with an IO client it resolves on the
    // worker's receipt for THIS document (./workers/io-client.ts, contract 1). A caller that
    // drops the await cannot claim the mutation survived a restart.
    //
    // A cancel is TERMINAL: the document names the journal tail this call just recorded, so
    // it commits through the fenced path (`fenceSessions`), not a bare save.
    async cancel(id: string, options: { all?: boolean } = {}): Promise<boolean> {
        const session = this.sessions.get(id);
        if (!session) return false;

        let cancelled = false;

        // The LEGACY active run (response-owned `/messages` or an unfocused queued
        // turn). Its controller is the session's.
        if (session.status === 'running' && session.controller !== undefined) {
            session.cancelled = true;
            session.controller.abort();
            // N4: a cancelled run can no longer receive an owner answer. Reject
            // the awaited promise now (the abort signal also reaches it, but this
            // makes the outcome explicit and settles exactly once).
            this.expireActions(session, ACTION_CANCELLED_MESSAGE);
            cancelled = true;
        }

        // Every live THREAD lane. Stopping the active run is the default cancel
        // contract; marking the threads themselves stopped is reserved for `all`.
        // A stop-all also flags IDLE lanes, so a pump parked on the exclusive gate
        // cannot start a conversation that is being stopped.
        for (const lane of session.lanes.values()) {
            if (options.all === true) lane.stopRequested = true;
            if (lane.active === undefined) continue;

            lane.stopRequested = true;
            lane.controller?.abort();
            this.expireActions(session, ACTION_CANCELLED_MESSAGE, lane.threadId);
            cancelled = true;
        }

        if (options.all !== true) {
            // Write-through: an accepted cancel survives a restart (the turn is
            // restored as cancelled, not as a phantom running turn).
            if (cancelled) await this.persistOrThrow(undefined, { fenceSessions: [session.id] });
            return cancelled;
        }

        const now = Date.now();
        const dropped = session.queue.splice(0);

        for (const turn of dropped) {
            turn.status = 'cancelled';
            turn.updatedAt = now;

            // Upsert the terminal record and release the enqueue() completion:
            // a queued turn can never run, so it must not leave a caller waiting.
            this.publish(session, { type: 'turn', turn: copyTurn(turn) });
            this.settle(turn, session);
        }

        // STOP-ALL (R6): mark every HOST thread stopped and drop every lane backlog.
        // The default `agent:<name>` conversations are internal plumbing — a legacy
        // root call and delegation keep using them — so they are left usable; the
        // host threads are exactly what the roster exposes and what a user can
        // resume/delete.
        let stopped = 0;
        if (this.threadsSupported(session)) {
            for (const record of session.harness.threads()) {
                if (record.origin !== 'host') continue;

                try {
                    if (session.harness.stopThread(record.id, 'All threads were stopped.')) stopped += 1;
                } catch {
                    // Already stopped/deleted: nothing to abort for it.
                }
            }
        }

        for (const lane of session.lanes.values()) {
            for (const turn of lane.queue.splice(0)) {
                turn.status = 'cancelled';
                turn.updatedAt = now;
                this.publish(session, { type: 'turn', turn: copyTurn(turn) });
                this.settle(turn, session);
                cancelled = true;
            }
        }

        if (stopped > 0) cancelled = true;

        if (cancelled) {
            session.updatedAt = now;
            // Dropped turns are terminal without an executeTurn finally, so wake
            // reference waiters here too.
            this.releaseTurnWaiters(session);

            // With nothing executing, no pump is left to publish the drain
            // snapshot, so send it here. When a turn IS active the pump sends it.
            if (this.isIdle(session)) {
                this.publish(session, { type: 'snapshot', session: this.snapshot(session) });
            }
        }

        // The dropped turns are terminal records: make that durable before the
        // response claims they were cancelled.
        if (cancelled) await this.persistOrThrow(undefined, { fenceSessions: [session.id] });

        return cancelled;
    }

    // STOP ONE THREAD (R6, POST /sessions/:id/threads/:threadId/cancel).
    //
    // Aborts that thread's live work — a run inside the harness OR a turn parked in a
    // reference wait (Fix 1: the lane's own controller is aborted, not just the
    // runtime's) — drops its queued turns (they can never run now), marks it stopped,
    // and cascades to any thread it owns. A sibling lane is untouched, and a turn in
    // ANOTHER thread that merely references this one keeps running: it is woken and
    // composes an informational note (see composeReferences).
    //
    // `cancelled` is the store's honest result: true when this call terminated real
    // work (an aborted run, a released park, or dropped queued turns), false for a
    // thread that only got marked stopped with nothing in flight.
    // D4 (worker IO): ASYNC because the write is durable BEFORE the response. Inline this
    // still returns after the synchronous rename; with an IO client it resolves on the
    // worker's receipt for THIS document (./workers/io-client.ts, contract 1). A caller that
    // drops the await cannot claim the mutation survived a restart.
    async cancelThread(id: string, threadId: string, reason?: string): Promise<CancelThreadResult> {
        const session = this.require(id);

        if (!this.threadsSupported(session)) {
            throw new SessionError(404, `Unknown thread "${threadId}".`);
        }

        const record = session.harness.thread(threadId);

        if (record === undefined) {
            throw new SessionError(404, `Unknown thread "${threadId}".`);
        }

        const lane = session.lanes.get(threadId);
        let cancelled = false;

        // D2 (T14): every lane THIS call pre-flags, with the value it held before, so the
        // runtime-refusal path below can restore it (see the catch).
        const flagged: { lane: ThreadLane; previous: boolean }[] = [];

        // The thread itself plus every conversation it owns: the runtime's stop
        // cascades, and the server drops the matching backlogs.
        const stoppedThreads = new Set<string>([threadId]);
        for (const child of session.harness.threads()) {
            if (this.isDescendantThread(session, child.id, threadId)) stoppedThreads.add(child.id);
        }

        // Signal OUR classification BEFORE aborting (F7): the runtime rejects the
        // run with its own abort error, and this flag is what records the turn as
        // "cancelled" instead of "error". Set it on EVERY lane the runtime stop
        // cascades to (the thread and its owner-linked children), so a cascaded
        // child run is never misclassified. An idle lane needs no flag.
        //
        // `cancelled` is the honest answer (Fix 2 / R4): a lane holding a turn — a live
        // run OR a turn parked in a reference wait — is real work this call terminates,
        // whether or not the runtime had a run object to abort. `harness.stopThread`
        // returns false for a parked turn (the runtime never started it), so it alone
        // under-reported exactly the state this fix is about.
        for (const targetId of stoppedThreads) {
            const target = session.lanes.get(targetId);
            if (target === undefined || target.active === undefined) continue;

            // D2 (T14): remember the lane and the value it had BEFORE this call, so the
            // refusal below can hand it back exactly as it was found. Only lanes this call
            // actually flipped appear here, and a lane that was already flagged keeps that
            // flag (restoring `false` would erase another stop's still-pending request).
            flagged.push({ lane: target, previous: target.stopRequested });
            target.stopRequested = true;
            cancelled = true;
        }

        try {
            if (session.harness.stopThread(threadId, reason)) cancelled = true;
        } catch (error) {
            // D2 (T14): the RUNTIME refused the stop, so nothing this call started has
            // happened — no abort ran (the abort loop below is never reached) and the turn
            // keeps running. Every flag pre-set above must therefore go back, or a turn that
            // completes normally is later misclassified `cancelled` by `wasCancelled()`
            // (./sessions.ts ~:7576) even though nothing was stopped. Newly reachable
            // because `deleteThread` calls this method internally.
            for (const flaggedLane of flagged) flaggedLane.lane.stopRequested = flaggedLane.previous;

            throw new SessionError(400, messageOf(error));
        }

        // Fix 1: abort each stopped lane's OWN controller too, mirroring the
        // session-wide `cancel()` lane loop. `harness.stopThread` only aborts a
        // conversation the runtime is actually running; a turn that is parked in
        // `waitForTurnTerminal` (its prompt references another turn) has no runtime
        // run yet, so without this its lane stays claimed until the TARGET settles —
        // which may never happen if the target was itself stopped. The abort releases
        // that park immediately; the `stopRequested` flag above is what then records
        // the turn as `cancelled` rather than `error`.
        for (const targetId of stoppedThreads) {
            const target = session.lanes.get(targetId);
            if (target !== undefined && target.active !== undefined) target.controller?.abort();
        }

        // An UNFOCUSED submit runs on the session's exclusive gate (no lane). When
        // the turn being aborted is the one for a stopped thread, the legacy flag
        // and controller are what classify/abort it.
        if (session.status === 'running' && session.controller !== undefined) {
            const active = [...session.turns]
                .sort((left, right) => left.index - right.index)
                .filter((turn) => turn.status === 'running')
                .pop();

            if (active?.threadId !== undefined && stoppedThreads.has(active.threadId)) {
                session.cancelled = true;
                session.controller.abort();
                cancelled = true;
            }
        }

        const now = Date.now();
        for (const targetId of stoppedThreads) {
            // A lane's own backlog.
            const target = session.lanes.get(targetId);
            if (target !== undefined) {
                for (const turn of target.queue.splice(0)) {
                    turn.status = 'cancelled';
                    turn.updatedAt = now;
                    this.publish(session, { type: 'turn', turn: copyTurn(turn) });
                    this.settle(turn, session);
                    cancelled = true;
                }
            }

            // The LEGACY serialized backlog: only a harness handle that predates
            // the thread API parks thread turns there (`threadsSupported` false).
            // A thread-capable session queues per lane instead (see the lane loop
            // above), but a legacy handle's backlog is still addressable, so a
            // stop must drop its turns too.
            const legacyQueued = session.queue.filter(
                (turn) => turn.threadId !== undefined && stoppedThreads.has(turn.threadId)
            );

            for (const turn of legacyQueued) {
                const at = session.queue.indexOf(turn);
                if (at === -1) continue;

                session.queue.splice(at, 1);
                turn.status = 'cancelled';
                turn.updatedAt = now;
                this.publish(session, { type: 'turn', turn: copyTurn(turn) });
                this.settle(turn, session);
                cancelled = true;
            }
        }

        // Only THIS conversation's questions expire; a sibling lane may still be
        // waiting for its owner's answer.
        for (const targetId of stoppedThreads) {
            this.expireActions(session, ACTION_CANCELLED_MESSAGE, targetId);
        }

        // A run whose thread is stopped but that has not settled yet keeps the
        // session 'running' until its abort lands; the terminal frame then fixes it.
        session.updatedAt = now;
        // Dropped turns are terminal without an executeTurn finally: wake reference
        // waiters and any waitForIdle() caller here too.
        this.releaseTurnWaiters(session);
        this.releaseDrain(session);
        await this.persistOrThrow(undefined, { fenceSessions: [session.id] });
        this.publish(session, { type: 'snapshot', session: this.snapshot(session) });

        // T16: the conversation itself changed state (stopped), so the roster row is what a
        // client needs again - identity only, the observer reads the one row.
        this.notifyStream({ kind: 'thread.upsert', sessionId: session.id, threadId, at: Date.now() });

        return { cancelled, session: this.snapshot(session) };
    }

    // -----------------------------------------------------------------------
    // F1 (2026-11-17): the auto-recovery bookkeeping
    // -----------------------------------------------------------------------
    //
    // The full rule — what counts, what resets, when the store resumes and when it stops —
    // is written once, next to `INTERRUPTED_MESSAGE` at the top of this file. These methods
    // only implement the parts of it, in the order the terminal path needs them.

    // The ceiling one session enforces, resolved once and stored (see
    // `Session.networkResumeLimit`): the per-provider `settings.networkResumeLimit` beats the
    // deployment runtime's `networkResumeLimit` (`HARNESS_PROVIDER_NETWORK_RESUME_LIMIT`),
    // which beats `DEFAULT_NETWORK_RESUME_LIMIT` (10). A persisted value outside the accepted
    // range is CLAMPED rather than refused: the settings surface already refused it with a 400
    // on the way in, so an out-of-range number in a document is a hand edit, and a session the
    // operator can still run beats a session that fails to load.
    private networkResumeLimitOf(settings: RunnerSettings): number {
        const explicit = settings.networkResumeLimit;

        if (explicit !== undefined) {
            const clamped = Math.min(Math.max(Math.trunc(explicit), 0), NETWORK_RESUME_LIMIT_MAX);

            return clamped;
        }

        // The runtime value is optional on the type (only an operator who SET the variable
        // has it), so the shipped default is applied here rather than in the loader — which
        // keeps every existing runtime configuration object byte-identical.
        const runtime = this.runtime.networkResumeLimit;

        if (runtime === undefined) return DEFAULT_NETWORK_RESUME_LIMIT;

        return Math.min(Math.max(Math.trunc(runtime), 0), NETWORK_RESUME_LIMIT_MAX);
    }

    // Why the LAST RUN of one conversation stopped, in the runtime's own vocabulary.
    //
    // The live record is the authority: the runtime clears `stopReason` when a run concludes
    // and writes the cause on every exit that did not conclude
    // (../harness.ts `applyNonConcludedTerminal`), so this is the machine-readable fact rather
    // than a re-derivation from the error text. A conversation `thread()` does not name (a
    // soft-deleted row) falls back to the retained committed row, which carries the same
    // field. Absent means "concluded or never ran" — never guess.
    private threadStopReason(session: Session, threadId: string): string | undefined {
        const harness = session.harness as Partial<Harness>;

        if (typeof harness.thread === 'function') {
            const reason = harness.thread(threadId)?.stopReason;

            if (reason !== undefined) return reason;
        }

        const row = (session.core.threads ?? []).find((thread) => thread.id === threadId) as
            | { stopReason?: unknown }
            | undefined;

        return typeof row?.stopReason === 'string' ? row.stopReason : undefined;
    }

    // THE network-class test, in one place (the vocabulary note at the top of this file
    // states why each spelling lands where it does).
    //
    // `'provider-network'` is compared through a widened string on purpose: the name is being
    // ADDED to `HarnessRunStopReason` by a parallel task, and this file must compile against
    // the name without owning the union.
    private isNetworkClassFailure(session: Session, threadId: string, reason: string | undefined): boolean {
        if (reason === undefined) return false;

        if (reason === PROVIDER_NETWORK_STOP_REASON) return true;

        // Contract D: `'api-error'` is a genuine NON-network failure and `'retries-exhausted'`
        // is a non-network exhausted ladder — neither resumes anything, unless the legacy
        // acceptance below applies.
        if (reason !== API_ERROR_STOP_REASON) return false;

        // LEGACY ACCEPTANCE. (a) the reason was carried in from disk rather than written by
        // this build, and (b) the conversation has not already spent its one shot. Both are
        // required, and consuming (a) on use is what makes it impossible for pre-existing
        // records to keep re-triggering.
        if (!session.legacyNetworkReasons.has(threadId)) return false;

        return (session.networkFailures.get(threadId) ?? 0) === 0;
    }

    // F1: seed the one-shot stale-vocabulary allowance for a RESTORED session.
    //
    // WHY IT EXISTS. `'api-error'` predates this build's network vocabulary. The evidence dump for
    // the operator's store (Temp/orch-plan/report.md, session a4a6f913) shows the mismatch
    // directly: `thread-1` and `thread-9` are restored idle with `stopReason: "api-error"`, while
    // the error prose of those same rows reads `provider-timeout: the provider delivered … chunk(s)
    // … and then went silent` — i.e. a stream that died mid-body, written before the runtime had a
    // word for it. Contract D says that spelling is NON-network, and it stays the rule.
    //
    // WHY NOT A PLAIN REFUSAL. A refusal would judge every pre-existing record by a vocabulary its
    // writer never had. So the store grants ONE exception per conversation, only for a reason that
    // came off disk, and `isNetworkClassFailure` is the only reader. Consuming it (and the durable
    // streak rising with it) is what bounds it: the exception cannot be spent twice in a row, and a
    // restart that re-seeds it still sees the restored streak, which blocks a second raise.
    //
    // WHY IT IS SEEDED AT RESTORE AND NOWHERE ELSE: only rows THIS document carried qualify. A
    // reason a run of THIS build writes is judged by Contract D alone — that is the difference
    // between a legacy allowance and a permanent reclassification of `'api-error'`.
    private seedLegacyNetworkReasons(session: Session): void {
        for (const row of session.core.threads ?? []) {
            // The SAME accessor the live rule uses, so the live roster and the committed row cannot
            // disagree about which reason a conversation carries.
            if (this.threadStopReason(session, row.id) !== API_ERROR_STOP_REASON) continue;

            session.legacyNetworkReasons.add(row.id);
        }
    }

    // F1: THE STREAK PRUNE AT RESTORE (T-W14) — the map's bounded-life half.
    //
    // WHY IT EXISTS. `Session.networkFailures` gains an entry whenever a run dies of a network
    // failure and is only ever removed by an answer, a reset, or (now) a deletion. A document
    // written by a build without the deletion rule keeps the entry of a conversation that is
    // retired for good, and a hand-edited or long-lived document can carry ids the record stopped
    // naming (the 256-record retention cap `capThreadRecords` drops old retired rows, and their
    // transcripts with them). Nothing else in the restore reads that map, so an orphan is
    // invisible: it is projected onto the snapshot as a number for a conversation no roster lists,
    // it rides into every later document, and the map only ever grows.
    //
    // WHY THESE TWO TESTS AND NO OTHER. An entry survives exactly when its conversation is still a
    // conversation this session can run:
    //   - the capped document names a row for the id (`isThreadInactive`'s own reading of "the row
    //     is what makes it a persisted conversation"; an absent row means the runtime never
    //     persisted it, which for this map means an id nobody can address), AND
    //   - that conversation is NOT retired (ledger ∪ marked row — the same wide answer
    //     `inactiveThreadIdsOf` gives the snapshot, so the prune cannot disagree with the deletion
    //     evidence the same reload publishes).
    // A LIVE conversation's streak is therefore untouched, byte for byte, which is what keeps the
    // durability half of F1 (a provider still down across a restart must not buy a fresh set of
    // resumes) exactly as ./network-resume.test.ts pins it.
    //
    // WHY IT IS SAFE TO DROP A RETIRED ENTRY. A retired conversation cannot run, so its number can
    // only ever be spent by a REVIVAL — and a revival (`reactivateThreadRow`) resets it anyway. The
    // prune and the revival rule are the same decision read from two sides.
    private pruneRestoredNetworkStreaks(session: Session): void {
        for (const threadId of [...session.networkFailures.keys()]) {
            if (this.isThreadInactive(session, threadId)) {
                session.networkFailures.delete(threadId);
                continue;
            }

            const known = (session.core.threads ?? []).some((thread) => thread.id === threadId);

            if (!known) session.networkFailures.delete(threadId);
        }
    }

    // The streak as a client sees it ("n/10"); 0 when the conversation is healthy.
    private networkStreakOf(session: Session, threadId: string): number {
        return session.networkFailures.get(threadId) ?? 0;
    }

    // Raise one conversation's streak, saturating at its ceiling. The ceiling is the only
    // reading that matters, and a number that kept climbing past it would make the "n/10"
    // surface lie about what is in control.
    private raiseNetworkStreak(session: Session, threadId: string): number {
        const next = Math.min(this.networkStreakOf(session, threadId) + 1, session.networkResumeLimit);

        session.networkFailures.set(threadId, next);

        return next;
    }

    // Clear one conversation's streak. THE THREE CALLING EVENTS, and only these (the rule block at
    // the top of this file states why each one ends the number):
    //   1. `observeTerminalTurn` — the run reached its answer (`done`);
    //   2. `markDeletedThread` — the conversation was retired, so the number retires with it, and
    //      `reactivateThreadRow` — a revival starts a conversation's F1 life from scratch;
    //   3. `reset()` — the whole session's ledger is dropped, map included.
    // It DELETES the entry rather than writing 0, which is what keeps an untouched session's
    // `networkFailures` field absent on every surface (./persistence.ts keeps an absent field
    // absent, ./protocol.ts documents it as optional).
    private clearNetworkStreak(session: Session, threadId: string): void {
        if (!session.networkFailures.has(threadId)) return;

        session.networkFailures.delete(threadId);
    }

    // STREAK BOOKKEEPING for one settled turn. Called from `executeTurn` BEFORE the terminal
    // checkpoint, so the number a resume or a restart reads is the one this run decided.
    //
    // `done` clears; `error` on a network-class reason raises; anything else (notably
    // `cancelled`, which is a stop by intent) touches nothing — a cancel is neither evidence
    // that the network recovered nor a failure to count against it.
    private observeTerminalTurn(session: Session, threadId: string | undefined, turn: SessionTurn): void {
        // A legacy `/messages` turn has no conversation, so there is no streak to move and no
        // conversation to auto-resume (the resume route is a THREAD route).
        if (threadId === undefined) return;

        if (turn.status === 'done') {
            this.clearNetworkStreak(session, threadId);
            // A run that answered rewrote the record's reason, so the stale-vocabulary
            // allowance is gone whether or not it was used.
            session.legacyNetworkReasons.delete(threadId);

            return;
        }

        if (turn.status !== 'error') return;

        // The ceiling is the whole feature: `0` means the operator turned auto-recovery off, and
        // then there is nothing to track and nothing to report.
        if (session.networkResumeLimit === 0) return;

        if (!this.isNetworkClassFailure(session, threadId, this.threadStopReason(session, threadId))) return;

        // Consumed. A second stale reason from the same conversation is a reason THIS build
        // wrote, and Contract D settles what it means.
        session.legacyNetworkReasons.delete(threadId);
        this.raiseNetworkStreak(session, threadId);
    }

    // THE AUTO-RESUME itself — the store calling its OWN resume path, which is what keeps the
    // recovery honest: the same status gates, the same in-place requeue, the same lane pump,
    // the same durability fence and the same journal handling as `POST …/threads/:threadId/
    // resume`. `requeueTurnInPlace` writes the `rollback` line for the attempt it abandons
    // (F4), so the auto-resume is itself recorded and replayable, and the resumed run appends
    // its steps under the turn's ordinary indices.
    //
    // Called at the very END of `executeTurn`, synchronously up to the requeue's first await,
    // so `lane.queue` holds the row again before this method returns — which is what makes a
    // `waitForIdle()` caller see one continuous run of work instead of an idle window between
    // the failure and the retry.
    //
    // WHAT NEVER REACHES A RESUME:
    //   - a cancel/abort (the row settled `cancelled`, and `observeTerminalTurn` never raised
    //     the streak, so the `streak === 0` guard below refuses);
    //   - a manual stop (`user-stopped` is not network-class, same guard);
    //   - the ceiling (a conversation at `n === limit` rests with its recorded reason);
    //   - a disposed session, a store that is shutting down, or one that is still restoring
    //     (a restart must not spend provider time by itself);
    //   - the per-row runaway cap (`Session.autoResumeClaims`).
    private autoResumeAfterNetworkFailure(session: Session, threadId: string | undefined, turn: SessionTurn): void {
        if (threadId === undefined || turn.status !== 'error') return;
        if (session.disposed || this.shuttingDown || this.loading) return;

        const limit = session.networkResumeLimit;

        if (limit === 0) return;

        const streak = this.networkStreakOf(session, threadId);

        // `streak === 0` is the "this failure was not network-class" test; `streak >= limit` is
        // the ceiling. Strictly BELOW, per the rule at the top of this file.
        if (streak === 0 || streak >= limit) return;

        const claims = session.autoResumeClaims.get(turn.id) ?? 0;

        if (claims >= limit) return;

        session.autoResumeClaims.set(turn.id, claims + 1);

        // Fire-and-forget, and DELIBERATELY silent on refusal: every refusal this can get is a
        // state guard the store already states correctly (a run in flight, nothing recorded to
        // replay, the answer already reached, or a revive already claimed), and the conversation
        // keeps its `stopReason` plus its streak, which is the honest explanation of why it is
        // resting. Retrying a refusal would only re-run the same guard.
        void this.resumeThread(session.id, threadId).catch(() => undefined);
    }

    // RESUME ONE HALTED THREAD (R1 rev2, POST /sessions/:id/threads/:threadId/resume).
    //
    // WHY IT EXISTS. `cancelThread` leaves the conversation `stopped` and marks the run it
    // aborted (plus its backlog) `cancelled`, so the answer the user asked for never
    // arrived. The stop is not the end of the work: this route re-runs THAT turn, in place.
    // Rev2 widens the SAME mechanism to every other way an answer can fail to arrive: a run
    // interrupted by a server restart (its row is restored `error`, its conversation `idle`)
    // and a run that errored or was cancelled outright. What is resumable is therefore "a
    // conversation this server is not currently working on, whose newest recorded turn ended
    // without an answer" — see the status gate below and the newest-turn guards after it.
    // The interrupted row IS the resumed row — same id, same index, same anchor in the
    // transcript — so the ledger keeps the two rows the user acted on (the question and its
    // answer) and never grows a third one that repeats the question.
    //
    // WHY IN PLACE AND NOT A NEW ROW (the revision this route now implements). A new
    // continuation row read as a duplicate prompt: the transcript showed the same question
    // twice, once `cancelled` and once running, and the second one is not new work — it is
    // the SAME work, retried. The row is therefore put back the way `enqueue` first created
    // it (status `queued`, no `startedAt`, no events from the attempt that is being retried)
    // and handed to the SAME lane, which runs it as soon as it is free.
    //
    // WHAT IT COMPOSES (R3: no new runtime verb, no new queue, no new status). The requeued
    // row is drained by the ordinary `pumpLane` -> `executeTurn` path, which calls
    // `harness.sendThreadInput` — the runtime's documented host-revival path (an explicit
    // host turn flips `stopped` back to `idle` and runs, and it is what captures a NEW M1
    // generation so this run is not refused by the stop that preceded it). Everything a
    // normal run owns comes along for free: the lane's single active turn, worker-mode lane
    // execution (`threadExecution: 'worker'`, which addresses the run by THIS turn's id and
    // clears its slot at settle, so reusing the id is safe), the recorder closure that binds
    // to the same row object, the display fold, and the stop classification flags. The only
    // thing this route adds is the status transition back to `queued` on a row that had
    // already gone terminal — the state `executeTurn` consumes unchanged.
    //
    // FIDELITY (what makes an in-place retry honest). The row keeps the `prompt`,
    // `attachments` and `references` it was submitted with — the same bytes ./persistence.ts
    // revalidates on load (attachments at :650-665, references at :670-682) — so the resumed
    // run is the run the interrupted one would have had, reference expansion included. What
    // the aborted attempt wrote INTO the row is what a retry must not keep: its events are
    // rolled back to the last committed boundary, its `usage` tally is reset (the row now
    // reports the resumed attempt's spend, not the spend of a run that was stopped), and its
    // `startedAt` is cleared because `executeTurn` restamps it when the resumed run opens.
    // See `requeueTurnInPlace` for the two durability steps that make the rollback stick.
    //
    // THE ONE CASE THAT STILL TAKES A NEW ROW. An interrupted input that is COMMAND-SHAPED
    // (`/name …`) has no lane row to requeue: a command turn is born `running`, never
    // queued, and carries no thread (see `executeCommandTurn`), so re-running it means the
    // command path, which always mints its own record. That input goes through `dispatch`
    // exactly as this route used to send every one, so a slash command still re-runs as a
    // command rather than as a prompt that starts with `/`.
    //
    // REFUSALS. 404 for an unknown session or thread, in `cancelThread`'s exact wording.
    // Every 409 is a state guard and says "this conversation is not in the one state this
    // route is for": a run in flight (`running`) or a plugin park (`paused`); nothing recorded
    // for it to replay; the answer already reached (`done`); a turn still queued or running;
    // or a revive already claimed by an
    // earlier call in the same tick (the claim only ever fires on the command path now — a
    // prompt requeue flips the row synchronously, so the next caller is refused by the
    // `queued` guard above, which is the state this call really produced).
    // D4 (worker IO): ASYNC for the same reason `enqueue` is — the requeued row is durable
    // before this resolves, so the response that claims a revival happened cannot be undone
    // by a crash.
    async resumeThread(id: string, threadId: string): Promise<EnqueuedTask> {
        const session = this.require(id);

        if (!this.threadsSupported(session)) {
            throw new SessionError(404, `Unknown thread "${threadId}".`);
        }

        // R1 (rev2): a HALTED conversation is resumable, and two roster statuses say that.
        //
        // `stopped` (R4, widened): the conversation was HALTED BEFORE ITS CONCLUSION — by
        // the host (`cancelThread`, a delete's forced stop) OR by an interruption. The
        // record's `stopReason` (../types `HarnessThreadRecord.stopReason`, projected onto
        // ./protocol.ts `SessionThread.stopReason`) is what names which: `user-stopped` is a
        // host halt, `api-error`/`retries-exhausted`/`timeout`/`turn-cap`/
        // `budget-exhausted`/`caller-released`/`parent-closed`/`plugin-parked` are not. A
        // client that reads the status alone must not claim the user stopped it, and a
        // `stopped` thread with a resummable reason is resumable by THIS route.
        //
        // `idle` joins it for two reasons. (1) It is what an INTERRUPTED run leaves behind:
        // the runtime persists a thread record as `stopped` or `idle` only (../harness.ts:14000),
        // so a run that was in flight when the process died comes back on an `idle`
        // conversation whose newest turn the restore marked `error` (see `restoreSession`'s
        // recovery policy below) — the transcript is RETAINED, and under R2 so is every turn
        // row and every soft-deleted conversation. (2) A run that simply FAILED on the
        // provider settles its turn `error` while its conversation returns to `idle`. In
        // both cases the answer was never reached and the recorded row is the input, so this
        // route is what puts it back to work; the newest-turn guards below are what decide.
        //
        // A SOFT-DELETED conversation is resumable too (R2/AC4). `harness.thread()` names
        // only ACTIVE conversations (../types `HarnessThreadRecord.inactive` excludes a
        // deleted one from the tooling's discovery) while its row is retained durably, so an
        // explicit host resume addresses the RETAINED row and reactivates it — the marker is
        // lifted by the run this call starts (see `reactivateThreadRow`), which is the spec's
        // "the only way a thread is permanently gone is that the session was deleted".
        //
        // WHAT STILL REFUSES. `running` has a run in flight — the wording of that refusal is
        // unchanged, because it is the state the sentence still describes (two tests pin it and
        // the route's own contract names it). `paused` is a PLUGIN park (a compacting or
        // awaiting-control thread the runtime unparks on its own), not a halt, and this route
        // has no authority over it, so it states its own reason rather than hiding behind the
        // running sentence. Anything outside the roster's four statuses is refused with the
        // running wording as the general form.
        const record = session.harness.thread(threadId);

        // The retained row, read from the store's own committed snapshot (`session.core` is
        // what `sessionRecord` writes, and it carries soft-deleted rows), used only when the
        // live handle does not name the conversation.
        const retired =
            record === undefined
                ? (session.core.threads ?? []).find((thread) => thread.id === threadId && thread.inactive === true)
                : undefined;

        if (record === undefined && retired === undefined) {
            throw new SessionError(404, `Unknown thread "${threadId}".`);
        }

        // One status to judge: the live handle's when it names the conversation, otherwise
        // the retained row's (the runtime persists `idle`/`stopped` only, so a retained row
        // never invents a state the live roster would contradict).
        const haltedStatus = record?.status ?? retired?.status;

        if (haltedStatus === 'paused') {
            throw new SessionError(
                409,
                `Thread "${threadId}" is paused; the plugin that parked it unpauses it, not this route.`
            );
        }

        if (haltedStatus !== 'stopped' && haltedStatus !== 'idle') {
            throw new SessionError(
                409,
                `Thread "${threadId}" is ${haltedStatus}; only a stopped thread can be resumed.`
            );
        }

        // THE TURN TO RE-RUN: this conversation's most recent recorded turn, newest by the
        // monotonic `index` rather than by array position (a deletion or a restore can
        // reorder the array; the index is the figure that always states the order).
        const last = [...session.turns]
            .filter((turn) => turn.threadId === threadId)
            .sort((left, right) => left.index - right.index)
            .pop();

        if (last === undefined) {
            // A runtime-driven child conversation has no recorded turn of its own: its runs
            // are recorded inside its PARENT's turn (see `owningTurnOf`), so a cascaded child
            // stop has no input the server durably holds to replay. Refusing is honest;
            // inventing a per-child prompt would be new persistence, which this route is not
            // allowed to add.
            throw new SessionError(409, `Thread "${threadId}" has no recorded turn to resume.`);
        }

        // "As long as the answer isn't reached": `done` means it was reached, so re-running
        // the same prompt would duplicate an answer the user already has.
        //
        // F-A Defect 2 (2026-11-15) ruled this 409 STAYS. It is not the soft-delete refusal the
        // defect was about: this guard reads the TURN's status, and a `done` turn means the
        // conversation reached its answer — deleted or not. A host that wants to keep talking to
        // a finished (even soft-deleted) conversation uses the SUBMIT door (`enqueue` with this
        // thread id), which now resolves the retained row and revives it like `resumeThread`
        // does; re-RUNNING an answer that already exists is the case this sentence refuses.
        if (last.status === 'done') {
            throw new SessionError(
                409,
                `Thread "${threadId}" already reached its answer (turn ${last.index} is done).`
            );
        }

        // `queued`/`running` means work is already in flight — a stop never leaves either
        // behind on this thread, so reaching here is a concurrent submit, not a resume.
        if (last.status === 'queued' || last.status === 'running') {
            throw new SessionError(409, `Thread "${threadId}" still has turn ${last.index} ${last.status}.`);
        }

        // What is left is exactly the two "no answer" terminal states: `cancelled` (the
        // stop's own mark, including a backlog entry that never started) and `error` (a run
        // that failed before an answer). Both are re-runnable in place; the record itself is
        // the input, which is why no new row is needed.
        const lane = this.laneOf(session, threadId);

        // DOUBLE-RESUME CLAIM, taken synchronously before the first await below. Two resumes
        // dispatched in the same tick both pass the status check above, so the SECOND caller
        // must be refused rather than re-run the turn twice. For a PROMPT requeue the newest-turn
        // guards above already close the window — `requeueTurnInPlace` flips the row to `queued`
        // before its first await, so the second caller reads a queued turn and is refused with
        // its own state — and this claim is what closes it for the COMMAND path, whose new row
        // exists only after `dispatch` has awaited. Cheap insurance either way; runtime-only,
        // always released in a finally.
        if (lane.resumePending === true) {
            throw new SessionError(409, `Thread "${threadId}" is already being resumed.`);
        }

        lane.resumePending = true;

        let submitted: EnqueuedTask;

        try {
            // THE FALLBACK (see the header): an interrupted input that WAS a command re-runs
            // as the same command, on the command path, which always mints a new record.
            // Everything else — the ordinary prompt turn a stop actually interrupts — is put
            // back into this lane and run in place.
            submitted =
                parseCommandLine(last.prompt) === undefined
                    ? await this.requeueTurnInPlace(session, last, lane)
                    : await this.dispatch(id, last.prompt, last.attachments, last.references, threadId);
        } finally {
            // Released as soon as the requeue is accepted or refused, so a later call is
            // refused by the newest-turn guards above (they read the row this call requeued)
            // rather than by this flag; a failed requeue rolls its row back, leaving the
            // conversation halted (stopped or idle) and fully resumable again.
            lane.resumePending = false;
        }

        // T16 (the stop's own rule, run in reverse): the conversation's ROW changed — it went
        // from parked to holding accepted work — so the roster row is what a client needs
        // again, and this is the only signal that says so. The projected row carries the
        // conversation's real status at the moment the frame is written (a lane pump that has
        // already revived the record reads `running`; one that has not yet reads `stopped`),
        // which is why the store publishes the row rather than a REST-side hint claiming a
        // status this call did not itself set.
        this.notifyStream({ kind: 'thread.upsert', sessionId: session.id, threadId, at: Date.now() });

        return submitted;
    }

    // PUT ONE TERMINAL TURN BACK ON ITS OWN LANE AND RUN IT IN PLACE.
    //
    // This is the whole requeue: the row keeps its id, index, thread, label, prompt,
    // attachments and references, and loses everything the aborted attempt wrote into it.
    // It is deliberately SYNCHRONOUS up to the durability fence, so no second caller can
    // observe the old terminal state (see the claim note in `resumeThread`), and every step
    // below is rolled back if the write fails — the caller's `finally` then releases the
    // claim and the conversation is halted (stopped or idle) and resumable again, exactly as
    // it was.
    //
    // THE TWO STEPS THAT MAKE THE ROLLBACK STICK (skipping either one is a visible bug):
    //   - `forgetProjections` — the compiled display cache holds a SETTLED projector for a
    //     terminal turn (`settledStatus` is sticky and every section is `terminal`, see
    //     ./turn-projector.ts `settle`). Without dropping it, the cold fold never happens
    //     again and the live tile freezes at `cancelled` while the resumed run streams into
    //     a row nobody renders.
    //   - `compactJournal` — the per-step journal is append-only keyed by `(turnId, index)`,
    //     and ./sessions.ts `mergeJournal` UNIONS it into the checkpoint on restore. So a
    //     truncated record whose log still holds the dropped indices would resurrect every
    //     event of the aborted attempt on the next start, complete with its stale stop error.
    // Both are the same helpers a thread deletion already uses for the same reason.
    private async requeueTurnInPlace(session: Session, turn: SessionTurn, lane: ThreadLane): Promise<EnqueuedTask> {
        const now = Date.now();

        // ROLL THE ABORTED ATTEMPT OUT OF THE RECORD. `attempt_commit` is the runtime's own
        // "this response is in history" boundary (../harness.ts:9231-9252 emits it exactly
        // when a request commits without a `done`, and ../core/agent.ts keeps every committed
        // message); everything after it belongs to the request that was abandoned, and a cold
        // fold would render it as if it were the answer. A run stopped before its first commit
        // has nothing to keep, so the boundary is "empty" — which is also the shape `enqueue`
        // mints, so the resumed row is indistinguishable from a fresh submit's.
        let boundary = -1;

        for (let index = 0; index < turn.events.length; index += 1) {
            if (turn.events[index]?.type === 'attempt_commit') boundary = index;
        }

        // The tail is kept aside (not discarded) so a failed write can put the record back
        // exactly as it was. `eventTimes` stays parallel to `events` in both directions.
        const droppedEvents = turn.events.splice(boundary + 1);
        const droppedTimes = turn.eventTimes === undefined ? undefined : turn.eventTimes.splice(boundary + 1);

        // F4 (2026-11-17): WRITE THE ABANDONED ATTEMPT DOWN BEFORE FORGETTING IT. Everything after
        // `boundary` is now out of the record, and `compactJournal` (below) rebuilds the log from
        // what is left — which used to mean the attempt's steps AND its terminal `error` frame were
        // gone from both stores the instant a resume ran. The record this call takes is what makes
        // the truncation recoverable; see `recordRollback` for the two copies it writes and their
        // bounds. It runs BEFORE the persist fence so the evidence is on disk no matter how the
        // checkpoint itself lands, and the catch below takes it back if the requeue is rolled back.
        this.recordRollback(session, turn, boundary, droppedEvents, droppedTimes);

        // BACK TO THE PRE-EXECUTION SHAPE. `startedAt` is cleared because `executeTurn`
        // restamps it when the resumed run opens (./sessions.ts:7526) and a queued record must
        // not carry one (./protocol.ts, and `copyTurn` omits the key). `usage` resets because
        // the row now represents the resumed attempt: keeping the stopped run's spend would bill
        // the same prompt twice in the row AND in the session fold, which is a sum of the
        // per-turn tallies (./api-reads.ts `usageFoldOf`). What survives of the abandoned attempt
        // is exactly its COMMITTED prefix — its `usage` frames before the boundary stay in the
        // record and in the journal — and the steps after the boundary leave both, which is the
        // same deal the runtime itself makes when it splices an aborted run out of the
        // transcript (../harness.ts:9412).
        const previousStatus = turn.status;
        const previousStartedAt = turn.startedAt;
        const previousUpdatedAt = turn.updatedAt;
        const previousUsage = turn.usage;
        // The lane this row carried, so the rollback below can put it back exactly.
        const previousLane = turn.lane;

        turn.status = 'queued';
        delete turn.startedAt;
        delete turn.usage;
        // DISPLAY LANE (C1): restamped from the conversation as it is NOW, because the row
        // is being put back in the shape a fresh submit mints (the paragraph above) and a
        // fresh submit reads the thread's current lane. A compaction that landed while the
        // run was being stopped has therefore moved the resumed row's starting point too;
        // 0 clears the key, the same normalization every other write of this field uses.
        const startingLane = this.contextLaneOf(session, turn.threadId);

        if (startingLane === 0) delete turn.lane;
        else turn.lane = startingLane;
        // Clients order rows by a monotonic `updatedAt` (./turn-projector.ts and the view
        // guards), so the requeue must stamp newer than the stop did or its upsert would drop.
        turn.updatedAt = now;
        session.updatedAt = now;

        // THE RESTART BANNER (rev2 R2). The restore's recovery policy is a PAIR of session-level
        // writes, not a per-turn one: the in-flight row becomes `error` AND the session becomes
        // `status: 'error'` with `lastError: INTERRUPTED_MESSAGE` (:3286-3297, and the journal
        // recovery at :4673 does the same). That pair — never a turn field — is what the shell
        // paints as the pane's red failure note (../frontend/main.ts `sessionFailureOf` reads
        // `status === 'error'` and prints `lastError`), and because it is a PERSISTED session
        // record the requeue would otherwise leave it in place: the note keeps stating "it was
        // not replayed" until the resumed run opens (`executeTurn` clears the banner at :7535).
        // The requeue IS the replay, so the same write that makes the requeued row durable
        // retires the note. Scoped deliberately: only the restart sentence, and only while no
        // other lane is working, so a failure some sibling run is still reporting keeps its
        // banner (that run's own transition owns it, exactly as before).
        const previousSessionStatus = session.status;
        const previousSessionLastError = session.lastError;
        const clearsRestartNote =
            session.lastError === INTERRUPTED_MESSAGE && !this.laneActive(session) && !session.legacyRunning;

        if (clearsRestartNote) {
            session.lastError = undefined;
            // BOTH halves of the pair. Clearing only the text would leave `status: 'error'`,
            // which the same rule renders as its fallback 'session error' — a worse version of
            // the banner this exists to remove. Nothing is running here (that is the guard
            // above), so `idle` is the honest status for a session whose only run is queued.
            if (session.status === 'error') session.status = 'idle';
        }

        // THE "CONTINUE FROM THE RECORDED PROMPT" CLAIM (`ThreadLane.resumeRecordedInput`). Set here,
        // with the other per-attempt mutations and BEFORE the durability fence, because the run this
        // requeue starts is the one that must not re-append the prompt the retained transcript
        // already holds. Released in the rollback below: a requeue that never became durable did not
        // re-run anything, so the lane must not tell a later attempt to skip its root append.
        lane.resumeRecordedInput = turn.id;

        // A FRESH settler under the SAME id: `settle` resolved and DELETED the interrupted
        // run's promise, so the caller of a resume needs its own handle on this row's next
        // terminal transition (`settle` resolves and deletes the map entry, ./sessions.ts:8710-8716).
        // One promise per turn id at a time — the old one is already gone.
        let settleTurn!: () => void;
        const settled = new Promise<void>((resolve) => {
            settleTurn = resolve;
        });

        session.settlers.set(turn.id, settleTurn);

        // BACK ON ITS OWN LANE, at the tail (FIFO, the same slot a fresh submit takes). It is
        // NOT pushed into `session.turns` again — the row has been in that ledger since
        // `enqueue` and the list is the record, not the backlog (./sessions.ts:555-559).
        lane.queue.push(turn);

        // Compiled artifacts die before the row is re-announced, so the very next read (this
        // method's own `publish` -> `mirrorView`, a poll, a reload) cold-folds the truncated
        // record instead of serving the settled one. See the header for the journal rule.
        this.forgetProjections(session, [turn.id]);
        this.compactJournal(session);

        // DURABILITY BEFORE THE RESPONSE (the same fence `enqueue` and the turn-start
        // transition use, ./sessions.ts:7552): a requeued row the disk does not know about is
        // a prompt the user already watched disappear once.
        try {
            await this.persistOrThrow();
        } catch (error) {
            // Full rollback, in the reverse order of the steps above. The re-derived
            // projector and the compacted log are rebuilt from the restored record, which is
            // what they were computed from before, so the row is byte-for-byte the interrupted
            // one again when this path is done.
            const at = lane.queue.indexOf(turn);
            if (at !== -1) lane.queue.splice(at, 1);

            // The claim goes back with the row: nothing was re-run, so no run is owed the
            // "prompt already recorded" treatment.
            if (lane.resumeRecordedInput === turn.id) lane.resumeRecordedInput = undefined;

            session.settlers.delete(turn.id);

            turn.status = previousStatus;
            if (previousStartedAt !== undefined) turn.startedAt = previousStartedAt;
            if (previousUsage !== undefined) turn.usage = previousUsage;
            turn.updatedAt = previousUpdatedAt;
            // The lane goes back with the rest of the row: a requeue that never became
            // durable did not move the conversation, so its starting lane is the one the
            // interrupted record carried (C1).
            if (previousLane === undefined) delete turn.lane;
            else turn.lane = previousLane;

            turn.events.push(...droppedEvents);
            if (turn.eventTimes !== undefined && droppedTimes !== undefined) turn.eventTimes.push(...droppedTimes);

            // The restart note goes back with the row: a requeue that never became durable did
            // NOT replay anything, so the banner that says so is true again, and the session is
            // an error record again — the exact state the restore wrote.
            if (clearsRestartNote) {
                session.status = previousSessionStatus;
                session.lastError = previousSessionLastError;
            }

            // F4: the abandoned-attempt record goes back with the tail it described. The events are
            // on the row again, so a rewrite that also carried the rollback line would publish the
            // same steps twice — once as live history, once as evidence of a truncation that did
            // not happen. `undoRollback` drops both copies (journal list + checkpoint summary); the
            // rewrite below is what takes the line out of the file.
            this.undoRollback(session, turn.id);

            this.compactJournal(session);

            throw error;
        }

        // Capture the ACCEPTED state before the pump can start the row again: the receipt must
        // state `queued` even though execution may begin in this same tick (the rule and the
        // shape of `enqueue`'s snapshot, ./sessions.ts:919-922).
        const snapshot = this.snapshot(session);
        const queuedTurn = copyTurn(turn);

        // One upsert naming the SAME turn id replaces the cancelled row for every watcher, and
        // the lane pump is fired, never awaited — execution is server-owned.
        this.publish(session, { type: 'turn', turn: copyTurn(turn) });

        if (clearsRestartNote) {
            // The banner is SESSION-scoped, so the row's upsert and this route's `thread.upsert`
            // can neither state nor retire it: `session.state` is the signal whose patch carries
            // `status` + `last_error` (./api-reads.ts:1849 -> `sessionStatePatchOf`), and it is what
            // repaints the pane note on every open view the moment the replay is accepted — not
            // at the next poll. Only sent when this call actually cleared the note.
            this.notifyStream({ kind: 'session.state', sessionId: session.id, at: now });
        }

        void this.pumpLane(session, lane);

        return { session: snapshot, turn: queuedTurn, settled };
    }

    // CONTINUE A RESUMED TURN FROM THE PROMPT IT ALREADY RECORDED (IT19 R2 retention).
    //
    // THE DEFECT. A thread-bound run that ends without an answer keeps its whole tail (the
    // retention boundary in ../harness.ts `runAgentCore`'s catch), so after a stop the conversation
    // still holds the `user` message of the turn that was just halted. `resumeThread` re-runs THAT
    // row in place, and `runAgentCore` opens every run by appending its root prompt
    // (`brain.user(input)`, ../harness.ts). Retention plus in-place retry therefore asked the same
    // question twice: the provider request after a resume carried `[..., 'question', 'question']`,
    // the user paid for the prompt twice, and the duplicate stayed in the transcript for every later
    // turn. The pre-retention runtime hid this by splicing the tail out on failure — a fix nobody
    // wants back, because splicing is how retained turns were destroyed.
    //
    // THE RULE, stated narrowly: when the conversation's committed transcript ENDS with the very
    // `user` message this run is about to send, the run CONTINUES from that recorded message instead
    // of asking again. Nothing else moves: no truncation of the retained tail, no rewrite of an
    // earlier row, and the crash-repair pairing (./persistence.ts `repairInterruptedToolCalls`)
    // stays intact because the assistant→tool block sits BEHIND the tail entry this drops. When the
    // last row is not that user message — a run that committed an assistant turn, or one whose
    // transcript ends on a synthesized interrupted-tool result — the re-run legitimately asks again,
    // exactly as before.
    //
    // WHY A DROP AND NOT AN OPTION ON THE RUN. The runtime offers no "input already appended" seam:
    // the root append is unconditional, and threading one through `HarnessRunOptions` would have to
    // reach the lane worker's request protocol too (./workers/protocol.ts), i.e. four files and a
    // wire field for one server-side retry. `setThreadMessages` is the one sanctioned host door that
    // removes a transcript entry (../types "the transcript editor's write primitive"), it works
    // identically inline and in worker mode (the replica re-reads the canonical transcript, and the
    // `transcript:sync` contract already answers a canonical that got SHORTER by rebasing the lane),
    // and it replaces the array IN PLACE, so no live reader is left holding a stale reference.
    //
    // WHAT THE DROP COSTS, honestly: the re-run mints the root message under a fresh `messageId`
    // (../core/message-id.ts derives it from the highest id already present). Content, attachments,
    // position and count are identical; only the address of that one entry moves. The alternative —
    // leaving both copies — is the defect.
    //
    // A REFUSAL IS NOT FATAL. The runtime refuses a transcript write on a conversation with live
    // work; if one arrives between the lane opening this turn and this call, the run simply appends
    // its prompt as it always did. Failing a resume because an optimisation could not be applied is
    // worse than the duplicate it prevents.
    private releaseRecordedRootInput(session: Session, threadId: string, prompt: string, turn: SessionTurn): void {
        const harness = session.harness as Partial<Harness>;

        if (typeof harness.threadMessages !== 'function' || typeof harness.setThreadMessages !== 'function') {
            return;
        }

        let transcript: HarnessMessage[];

        try {
            // The HOST read (no caller id): an explicit host resume is the revival path for a
            // soft-deleted conversation, and `threadMessages` answers for a retained row while the
            // roster does not. The value is a detached copy, so this array is ours to slice.
            transcript = harness.threadMessages(threadId);
        } catch {
            return;
        }

        const last = transcript[transcript.length - 1];

        // Exactly the tail, and exactly this prompt. Reference expansion runs BEFORE this call
        // (`expandReferences`), so `prompt` is the bytes the run is about to send — the same bytes
        // the interrupted attempt appended, because the durable record re-expands the same
        // references. A turn that references a still-changing answer can compose differently; then
        // the texts differ and the run asks again, which is the honest outcome.
        if (last === undefined || last.role !== 'user' || last.content !== prompt) return;

        // Attachments are compared by PRESENCE, not by bytes: the run re-attaches what the durable
        // turn record holds (./sessions.ts passes `turn.attachments` on every dispatch, and
        // ./persistence.ts revalidates those exact bytes on load), so dropping a recorded row that
        // carries them cannot lose them — but a recorded row WITH them beside a record WITHOUT them
        // is a mismatch this drop must not paper over.
        const recordedHasAttachments = Array.isArray(last.attachments) && last.attachments.length > 0;
        const replayHasAttachments = Array.isArray(turn.attachments) && turn.attachments.length > 0;

        if (recordedHasAttachments !== replayHasAttachments) return;

        try {
            harness.setThreadMessages(threadId, transcript.slice(0, transcript.length - 1));
            // W1/C2: this is a store-owned transcript mutation too (it removes the retained
            // root prompt before a resume), so it must move the same in-memory generation a
            // guarded regeneration captured — otherwise that write would be invisible until
            // its own save landed.
            this.advanceTranscriptGeneration(session, threadId);
        } catch {
            // See the header: the historical re-append is the fallback.
        }
    }

    // True when `candidate` is (transitively) owned by `ancestor` in the runtime
    // roster. Used to cascade a stop/drop over a deleted owner's children; a cyclic
    // hand-edited link terminates instead of looping.
    private isDescendantThread(session: Session, candidate: string, ancestor: string): boolean {
        if (!this.threadsSupported(session)) return false;

        const records = new Map(session.harness.threads().map((record) => [record.id, record]));
        const seen = new Set<string>([candidate]);
        let current = records.get(candidate)?.ownerThreadId;

        while (current !== undefined && !seen.has(current)) {
            if (current === ancestor) return true;

            seen.add(current);
            current = records.get(current)?.ownerThreadId;
        }

        return false;
    }

    // Record invocation-RUN → persistent conversation for the F6 purge and the R19 label/roster
    // joins. The runtime sets the thread record's `invocationId` before the run emits `start`, so
    // a lookup at that moment is exact; an invocation already mapped IN THIS PROCESS is left
    // alone, because the epoch-scoped key makes "already mapped" mean the same RUN, not merely the
    // same recycled journal id.
    //
    // R19 (2026-11-17) — the key is `invocationRunKeyOf(invocationId, epoch)` (./protocol.ts):
    //   - a frame that names its process (`HarnessThread.epoch`, ../types/index.ts:3042) binds
    //     THAT RUN, so a post-restart run wearing an id a dead conversation used gets its own
    //     entry instead of being swallowed by the older one;
    //   - a frame that names nothing (every record written before the epoch field, and a
    //     hand-written reporter) binds the BARE id exactly as before, which is what a reader's
    //     bare-id fallback resolves — so pre-change documents keep resolving unchanged.
    //
    // WHY THE ROSTER SCAN STAYS: a delegated child's conversation is the runtime record whose slot
    // this invocation id was just written into, and no frame carries a CONVERSATION id. The scan
    // is therefore the only witness for a child, and it is the same witness the bare-id join used;
    // what changed is that a stale slot from a DEAD process can no longer shadow the live one,
    // because the two runs no longer compete for one key.
    private noteInvocationThread(session: Session, invocationId: string, epoch?: string): void {
        if (!this.threadsSupported(session)) return;

        const runKey = invocationRunKeyOf(invocationId, epoch);

        if (session.invocationThreads.has(runKey)) return;

        for (const record of session.harness.threads()) {
            if (record.invocationId !== invocationId) continue;

            // V5 defect 2 (2026-11-17) — the slot must be the slot of THIS RUN. `record.invocationId`
            // is the LATEST id that conversation ran, and the id is a per-process counter, so a record
            // restored from a process that died can wear the same bare id the current process just
            // minted for somebody else's run. Binding that join to the dead conversation is how the
            // reference artifact came to name a dead child's conversation for a post-restart run
            // (`../Temp/orch-plan/w16/fold.ts` measured `15 → thread-14` while `15` named `thread-13`).
            //
            // `HarnessThreadRecord.epoch` (../types/index.ts) is what makes the two distinguishable: it
            // is written in the same statement as the record's `invocationId`, by the process that
            // minted it. A KNOWN mismatch is a different run, so the slot is skipped and the scan keeps
            // looking — the live record of the same bare id is later in the list, and finding it is the
            // whole point of continuing.
            //
            // The one-sided cases stay PERMISSIVE, deliberately: either side naming nothing is "the
            // producer said nothing" (a record written before the field existed, a reporter that never
            // stamps an epoch), and refusing those would strip the join from every pre-change document
            // — a legacy conversation would lose its label rather than gain a discriminator. That is the
            // documented residual: an epoch-less restored record still binds a new run of the same bare
            // id, and NOTHING on that record can tell the two apart.
            // `src/server/sessions.epoch-discrimination.test.ts` pins both halves.
            if (isRunEpochMismatch(record.epoch, epoch)) continue;

            session.invocationThreads.set(runKey, record.id);
            // R18/T20: allocate the conversation's DISPLAY NAME in the same step that
            // records the join, through the store's existing allocator (`ensureThreadLabel`,
            // NOT a second numbering scheme). This is the earliest moment the conversation
            // is known to exist, and the recorder folds this frame right after (line
            // ~5530), so the delegated section is BORN with the same `agentLabel` the cold
            // replay reads back from `threadLabels` after a restart — live ≡ replay for the
            // label, not only for the id. A name that already exists is returned untouched,
            // so a resumed run of one conversation never consumes another ordinal.
            this.ensureThreadLabel(session, record.id, record.agent);
            return;
        }
    }

    // RETIRED (R2): `doomedInvocationIds` used to sit here. A thread deletion used to purge
    // the doomed conversations' `core.agentResults` rows, and this was the only way to NAME
    // them: the persisted snapshot carries no thread per result, so the ids had to be
    // reconstructed from the server's own joins — the invocation→conversation map, each
    // doomed thread's latest invocation, every ROOT invocation of a doomed turn, and every
    // invocation named in those turns' events (branch runs included: a branch record is
    // owned by the conversation that forked it, see src/harness.ts `runThreadId` and the M2
    // pin in src/server/threads.test.ts). A retention rule leaves every one of those rows
    // in place, so the scan has no consumer and was removed with the filter that used it.

    // -----------------------------------------------------------------------
    // C4: the per-thread transcript editor
    //     (GET / PUT /sessions/:id/threads/:threadId/transcript)
    // -----------------------------------------------------------------------

    // Whether this session's harness can REPLACE a thread transcript (C4).
    //
    // Deliberately NOT folded into `threadsSupported`: a host-supplied handle that
    // predates the transcript editor must keep its exact roster/queue behaviour, so
    // only the transcript write is unavailable to it (a 409 below, never a changed
    // snapshot shape).
    private transcriptSupported(session: Session): boolean {
        return (
            this.threadsSupported(session) &&
            typeof (session.harness as Partial<Harness>).setThreadMessages === 'function'
        );
    }

    // W1/C2 — THE GUARD A REGENERATION CAPTURES BEFORE IT GENERATES.
    //
    // Two observations of the SAME live transcript, captured in one synchronous read:
    //   - `generation` is the store-owned counter every store transcript write advances
    //     synchronously with the in-memory apply (see `transcriptGenerations`). It is the
    //     primary CAS token: it moves even when the writer's `persistOrThrow` is still
    //     pending, i.e. in exactly the window the API revision lags.
    //   - `fingerprint` is `digestMemoryValue` (./workers/lane-memory.ts) of the canonical
    //     messages. It is the safety net for a transcript write that BYPASSES the store
    //     (the compaction plugin writes through `harness.setThreadMessages` /
    //     `api.threads.replaceMessages`), which no counter here can see.
    //
    // The commit re-reads both with `replaceThreadTranscriptEntry` synchronously before it
    // applies anything. A caller must pass the pair back verbatim; the values are opaque.
    threadTranscriptGuard(id: string, threadId: string): { generation: number; fingerprint: string } {
        const session = this.require(id);

        return {
            generation: this.transcriptGenerationOf(session, threadId),
            fingerprint: digestMemoryValue(session.harness.threadMessages(threadId))
        };
    }

    /** This conversation's in-memory transcript generation (0 for a thread never written). */
    private transcriptGenerationOf(session: Session, threadId: string): number {
        return this.transcriptGenerations.get(session)?.get(threadId) ?? 0;
    }

    /** Advance the counter in the same synchronous block as the array install; returns the new value. */
    private advanceTranscriptGeneration(session: Session, threadId: string): number {
        const generations = this.transcriptGenerationsOf(session);
        const next = (generations.get(threadId) ?? 0) + 1;

        generations.set(threadId, next);

        return next;
    }

    /** Put a rolled-back write's counter back exactly as it was (0 is the default, so drop the key). */
    private restoreTranscriptGeneration(session: Session, threadId: string, value: number): void {
        const generations = this.transcriptGenerationsOf(session);

        if (value === 0) generations.delete(threadId);
        else generations.set(threadId, value);
    }

    private transcriptGenerationsOf(session: Session): Map<string, number> {
        const existing = this.transcriptGenerations.get(session);

        if (existing !== undefined) return existing;

        const created = new Map<string, number>();

        this.transcriptGenerations.set(session, created);

        return created;
    }

    /**
     * T1/C2 — THE REGENERATE REQUEST SHAPER FOR THIS SESSION, installed policy first.
     *
     * The deployment factory is resolved against the session's own preset/provider, so a
     * preset that never forwarded `HarnessPresetReport.previewTranscript` (a custom card,
     * or a card written before that report member existed) still receives the deployment's
     * fail-clear policy on the preview path. This is deliberately the ROUTE's read:
     * `harness.previewTranscript` remains the per-built configuration for direct library
     * callers, while the server path cannot silently omit a deployment policy because a
     * preset factory ignored a report field.
     *
     * THE BUILT HARNESS'S SHAPER WINS WHEN IT DID ANYTHING. The supported `chat` card (and
     * a custom card wired through the same helper) installs a real shaper; its `{ stop }` or
     * non-identity transcript is authoritative, so the deployment default never overrides or
     * duplicates it. Only an IDENTITY answer (the library default, or a policy that chose to
     * do nothing) falls through to the deployment factory, whose purpose is exactly the
     * fail-clear a preset that ignored the report member would otherwise miss. The identity
     * test compares message REFERENCES, which every shipped identity shaper preserves
     * (`[...context.transcript]`), so a real re-projection is never mistaken for "no policy".
     */
    previewTranscriptFor(
        session: Session,
        context: HarnessPreviewTranscriptContext
    ): HarnessPreviewTranscriptResult {
        const installed = session.harness.previewTranscript(context);

        if ('stop' in installed) return installed;

        const identity =
            installed.transcript.length === context.transcript.length &&
            installed.transcript.every((message, index) => message === context.transcript[index]);

        if (!identity) return installed;

        const deployment = this.previewTranscriptOf?.(session.plugins.provider, session.preset.name);

        return deployment === undefined ? installed : deployment(context);
    }

    // C4: one thread's transcript in the shape the visualiser edits.
    //
    //   - readable thread  → `messages` is the live transcript and `raw` is its
    //     pretty JSON (the value to edit), with no `invalid`;
    //   - unreadable thread → `messages` is the live PLACEHOLDER (what the model
    //     would actually be sent) and `raw`/`invalid` carry the broken value
    //     verbatim, so the UI can show the error plus the text to fix;
    //   - unknown thread    → 404. A thread that exists ONLY in the invalid map
    //     (a stale record with no harness thread) is still readable here, because
    //     the raw value is the useful part.
    threadTranscript(id: string, threadId: string): ThreadTranscriptResponse {
        const session = this.require(id);

        const invalid = session.invalidThreads.get(threadId);
        const record = this.threadsSupported(session) ? session.harness.thread(threadId) : undefined;

        if (invalid === undefined && record === undefined) {
            throw new SessionError(404, `Unknown thread "${threadId}".`);
        }

        // `threadMessages` throws for a thread the harness does not have, which is
        // exactly the stale-map case above; stay empty then.
        const messages = record === undefined ? [] : session.harness.threadMessages(threadId);
        const agent = record?.agent ?? invalid?.agent ?? '';

        if (invalid === undefined) {
            return { threadId, agent, messages, raw: transcriptRawJson(messages) };
        }

        return {
            threadId,
            agent,
            messages,
            raw: transcriptRawJson(invalid.messages),
            // C8-m7: returned by VALUE — the caller gets its own object, so mutating
            // `transcript.invalid.messages` cannot rewrite what the store holds.
            invalid: { error: invalid.error, messages: copyInvalidMessages(invalid.messages) }
        };
    }

    // C4: replace one thread's transcript with a value the user edited.
    //
    // THE CONTRACT that makes this safe (and why a broken value is a 200):
    //   - a structurally invalid `messages` is ACCEPTED and PERSISTED: the raw
    //     value is recorded as unreadable and the live transcript becomes a valid
    //     placeholder, so the session stays runnable, snapshot-able and restorable
    //     while the user keeps fixing the JSON;
    //   - a valid value clears the unreadable record and is installed as-is
    //     (validated + detached by the shared reader, in place, so every existing
    //     reference to the transcript array stays correct);
    //   - a RUNNING thread is refused (409): the run loop appends to the array
    //     being replaced, and a lost mid-run edit is worse than a refusal;
    //   - the write is DURABLE before the response (`persistOrThrow`), and watchers
    //     get one `snapshot` frame so a focused conversation repaints.
    // D4 (worker IO): ASYNC because the write is durable BEFORE the response. Inline this
    // still returns after the synchronous rename; with an IO client it resolves on the
    // worker's receipt for THIS document (./workers/io-client.ts, contract 1). A caller that
    // drops the await cannot claim the mutation survived a restart.
    async updateThreadTranscript(
        id: string,
        threadId: string,
        messages: unknown,
        options?: {
            /**
             * W1/C2 — restore the pre-write array when the durable save fails. The regenerate
             * commit asks for this so its SSE `error` frame's "nothing was written" stays
             * true; the shared PUT path passes nothing and keeps its historical
             * "applied, 500 reported" behaviour (a failed save there leaves the edit live,
             * which the operator can see and re-save).
             */
            rollbackOnPersistFailure?: boolean;
            /**
             * W1/C2 — read the live transcript revision synchronously after THIS write's
             * `transcript.updated` signal, so the regenerate `done` frame reports the
             * revision this write landed at instead of a figure a later concurrent write
             * may already have moved.
             */
            revisionOf?: () => number;
        }
    ): Promise<UpdateThreadTranscriptResult> {
        const session = this.require(id);

        if (!this.transcriptSupported(session)) {
            throw new SessionError(
                409,
                `This session's harness does not support replacing a thread transcript.`,
                'transcript-unsupported'
            );
        }

        const record = session.harness.thread(threadId);

        if (record === undefined) {
            throw new SessionError(404, `Unknown thread "${threadId}".`);
        }

        // Live work owns the transcript. The record's status plus a lane still
        // holding an active run is THIS route's own live-work gate (a stopped-but-
        // still-unwinding run reports 'stopped', which is why the lane is checked
        // too). D6 (T14): it is no longer "the same predicate `deleteThread` uses" —
        // a delete now STOPS the conversation first and only then purges it, so a
        // live row is the normal input to a delete; the purge's remaining 409s cover
        // only the live state a stop cannot release (a `threadSend` revival this
        // server has no row for). See `deleteThread` / `markDeletedThread`.
        if (record.status === 'running' || session.lanes.get(threadId)?.active !== undefined) {
            throw new SessionError(
                409,
                `Thread "${threadId}" is running; stop it before replacing its transcript.`,
                'thread-running'
            );
        }

        // W1/C2 — THE ROLLBACK SNAPSHOT. Captured SYNCHRONOUSLY before the apply below, so it
        // is exactly the value this write is about to replace. Only the regenerate commit
        // asks for it; the shared PUT path does not pay for the clone.
        const rollback = options?.rollbackOnPersistFailure === true;
        const previousMessages = rollback ? session.harness.threadMessages(threadId) : undefined;
        const previousInvalid = rollback ? session.invalidThreads.get(threadId) : undefined;
        const previousUpdatedAt = session.updatedAt;
        const generationBefore = this.transcriptGenerationOf(session, threadId);

        // One validation attempt, using the reader the runtime itself enforces. A
        // refusal is data here, not a failure: it becomes `transcript.invalid`.
        let validated: HarnessMessage[] | undefined;
        let reason: string | undefined;

        try {
            validated = readHarnessMessages(messages, `thread "${threadId}" messages`);
        } catch (error) {
            reason = messageOf(error);
        }

        let generation: number;

        try {
            if (validated !== undefined) {
                session.harness.setThreadMessages(threadId, validated);
                session.invalidThreads.delete(threadId);
            } else {
                // Order matters: the placeholder is installed FIRST so the harness
                // can never be left holding the broken value (which its own
                // snapshot() would refuse), and only then is the raw value recorded.
                const error = reason ?? 'the transcript failed validation.';

                session.harness.setThreadMessages(threadId, unreadableTranscript(error));
                session.invalidThreads.set(threadId, {
                    error,
                    // C8-m7: stored by VALUE. `messages` is the caller's object, and
                    // an in-process host keeps a reference to what it submitted.
                    messages: copyInvalidMessages(messages),
                    ...(record.label === undefined ? {} : { label: record.label }),
                    agent: record.agent
                });
            }

            // W1/C2 — THE CAS TOKEN MOVES WITH THE ARRAY, in this same synchronous block and
            // BEFORE the first `await` below. A guarded commit that captured the previous
            // counter therefore observes THIS write immediately, even while its save is
            // pending (the API revision cannot: it is bumped only after `persistOrThrow`).
            generation = this.advanceTranscriptGeneration(session, threadId);
        } catch (error) {
            // Unreachable for validation (already checked) or an unknown id (already
            // resolved). The one live case is the runtime's own running refusal — a
            // run that started between the check above and this call — so the
            // caller's 409 stays honest instead of becoming a 500.
            throw new SessionError(409, messageOf(error), 'thread-running');
        }

        // Fingerprint of the value INSTALLED by this write, used only by a rollback-capable
        // caller: if a compaction (a write that never touches this counter) lands while the
        // save is pending, the diff below sees it and refuses to roll over it.
        const appliedFingerprint = rollback
            ? digestMemoryValue(session.harness.threadMessages(threadId))
            : undefined;

        session.core = session.harness.snapshot();
        session.updatedAt = Date.now();

        try {
            await this.persistOrThrow();
        } catch (error) {
            // W1/C2 — ROLLBACK FOR THE REGENERATE COMMIT. The stream's error frame promises the
            // transcript was not changed; without this the array stayed replaced after a failed
            // save. The restore is attempted ONLY while this write is still the live value:
            // a later store write advanced the counter (its own memory is the truth), and a
            // bypass writer (compaction) changed the digest. In both cases the newer value
            // wins and nothing is rolled over.
            if (
                rollback &&
                previousMessages !== undefined &&
                this.transcriptGenerationOf(session, threadId) === generation &&
                appliedFingerprint !== undefined &&
                digestMemoryValue(session.harness.threadMessages(threadId)) === appliedFingerprint
            ) {
                try {
                    session.harness.setThreadMessages(threadId, previousMessages);

                    if (previousInvalid === undefined) session.invalidThreads.delete(threadId);
                    else session.invalidThreads.set(threadId, previousInvalid);

                    session.core = session.harness.snapshot();
                    session.updatedAt = previousUpdatedAt;
                    // The memory is the pre-write value again, so the generation it exposes is
                    // the pre-write generation: a concurrent guarded write captured before this
                    // attempt must not be refused by a write that never happened.
                    this.restoreTranscriptGeneration(session, threadId, generationBefore);
                } catch {
                    // Best effort by contract: the runtime can refuse the restore (a run that
                    // started while the save was pending). Leaving the applied value is the
                    // honest fallback — the route still reports the save failure and a client
                    // re-reads canonical state.
                }
            }

            throw error;
        }

        this.publish(session, { type: 'snapshot', session: this.snapshot(session) });

        // T16: the transcript's counts/revision moved (valid draft or unreadable raw), which is
        // exactly the `transcript.updated` signal - message bodies never ride the stream, so an
        // editor re-pages the messages route instead of receiving them.
        this.notifyStream({ kind: 'transcript.updated', sessionId: session.id, threadId, at: Date.now() });

        // W1/C2: read synchronously after the signal THIS write just emitted, so `done.revision`
        // names the counter value this write produced. Without an accessor the result keeps its
        // historical shape (the PUT receipt reads the hub itself).
        const revision = options?.revisionOf?.();

        return {
            session: this.snapshot(session),
            transcript: this.threadTranscript(id, threadId),
            ...(revision === undefined ? {} : { revision })
        };
    }

    // REGENERATE (W1/C2): replace exactly ONE assistant transcript entry, guarded by the
    // live transcript state the generation was started from.
    //
    // WHY THIS IS A STORE OPERATION AND NOT A CHECK IN THE ROUTE:
    // the regenerate route streams for as long as the model takes, so its "read the
    // transcript, generate, write" sequence has a real gap. A check performed by the
    // route before this call would be a check-then-await-then-write race: a concurrent
    // transcript write can land in that gap and the generation would overwrite it. This
    // method resolves the target entry, compares, builds the next array and calls the
    // existing write path with NO `await` in between — JavaScript cannot interleave
    // another request's mutation across that synchronous run — so the comparison is
    // immediately before the apply.
    //
    // THREE GUARDS, because one is not enough:
    //   1. the hub's transcript revision (`expectedRevision`) — the public optimistic
    //      counter a client can read. It is bumped only AFTER a write is durable, so it
    //      cannot see a write whose save is still pending;
    //   2. the store-owned in-memory GENERATION (`expectedGeneration`) — advanced
    //      synchronously with every store transcript apply, which is what closes that
    //      pending-persistence window (and is the only guard that does so in worker mode);
    //   3. the transcript FINGERPRINT (`expectedFingerprint`) — a canonical digest of the
    //      live messages, which also catches a write that bypasses the store (the
    //      compaction plugin's `replaceMessages`).
    // All three are read synchronously after the last await and compared before the apply.
    //
    // IT DELEGATES TO `updateThreadTranscript` ON PURPOSE. That is the ONE durable
    // transcript write: it validates through `readHarnessMessages`, refuses a running
    // conversation, replaces the live array in place, advances the generation in the
    // same block, persists before returning, publishes `transcript.updated`, and (when
    // asked) rolls the array back on a failed save. Re-implementing any of that here
    // would create a second writer whose semantics could drift. The next array is a copy
    // with ONE index replaced; every later entry is PRESERVED BY VALUE AND ID after
    // `readHarnessMessages` normalizes the whole document, not by object identity (the
    // reader builds fresh entry objects).
    //
    // WHAT THE CALLER MUST HAVE ALREADY DECIDED (the route does these before streaming):
    //   - the target is an assistant entry with no tool calls (regenerating a
    //     tool-calling turn alone would break the call/result pairing);
    //   - the conversation is not running (re-checked here and again by the write path);
    //   - the replacement preserves the target's `messageId` and its `false` flags.
    //
    // ERRORS: 404 unknown session/thread/message, 409 running conversation
    // (`thread-running`), a stale revision/generation/digest (`transcript-conflict`) or a
    // harness without the transcript write (`transcript-unsupported`), 422 a target that
    // stopped being a tool-free assistant entry (`transcript-unsupported`). The route maps
    // the code onto its SSE error frame; every refusal happens before any mutation.
    async replaceThreadTranscriptEntry(
        id: string,
        threadId: string,
        write: {
            /** The stable address (`messageId`) the caller resolved before generating. */
            messageId: string;
            /** The complete replacement entry, identity flags included. */
            replacement: HarnessMessage;
            /** The hub transcript revision captured BEFORE generation started. */
            expectedRevision: number;
            /** The in-memory transcript generation captured BEFORE generation started. */
            expectedGeneration: number;
            /** The canonical transcript digest captured BEFORE generation started. */
            expectedFingerprint: string;
            /** The live revision accessor (the API event hub's `transcript` counter). */
            revisionOf: () => number;
        }
    ): Promise<UpdateThreadTranscriptResult> {
        const session = this.require(id);

        if (!this.transcriptSupported(session)) {
            throw new SessionError(
                409,
                `This session's harness does not support replacing a thread transcript.`,
                'transcript-unsupported'
            );
        }

        const record = session.harness.thread(threadId);

        if (record === undefined) {
            throw new SessionError(404, `Unknown thread "${threadId}".`);
        }

        // The same live-work gate the whole-document write applies. It is repeated here
        // so the streaming caller can report `thread-running` as its own code instead of
        // the write path's generic 409 sentence.
        if (record.status === 'running' || session.lanes.get(threadId)?.active !== undefined) {
            throw new SessionError(
                409,
                `Thread "${threadId}" is running; stop it before regenerating a message.`,
                'thread-running'
            );
        }

        // ONE synchronous read of the LIVE transcript, never the snapshot the generation was
        // started from. It feeds both the CAS digest and the target lookup, so the two can
        // never disagree about which document they described.
        const messages = session.harness.threadMessages(threadId);

        // THE CAS. Synchronous, immediately before the write path applies the value; the
        // revision is checked first so the public optimistic-lock message keeps its exact
        // wording, then the two in-memory guards close the window that counter cannot see.
        const currentRevision = write.revisionOf();

        if (currentRevision !== write.expectedRevision) {
            throw new SessionError(
                409,
                `This transcript is at revision ${currentRevision}; the regeneration expected ${write.expectedRevision}. Re-read before regenerating.`,
                'transcript-conflict'
            );
        }

        // W1/C2 — THE IN-MEMORY GENERATION. A store write that already applied its array
        // but is still awaiting persistence bumped this counter synchronously; comparing it
        // here (no await since the capture) makes that write win instead of being overwritten.
        const currentGeneration = this.transcriptGenerationOf(session, threadId);

        if (currentGeneration !== write.expectedGeneration) {
            throw new SessionError(
                409,
                `This transcript changed during the regeneration (generation ${currentGeneration}, expected ${write.expectedGeneration}). Re-read before regenerating.`,
                'transcript-conflict'
            );
        }

        // W1/C2 — THE FINGERPRINT. The generation only moves for store-owned writes; a
        // compaction writes through the harness directly, so the canonical digest is the
        // one check that observes it. Same synchronous read as the target lookup below.
        const currentFingerprint = digestMemoryValue(messages);

        if (currentFingerprint !== write.expectedFingerprint) {
            throw new SessionError(
                409,
                `This transcript changed during the regeneration; re-read before regenerating.`,
                'transcript-conflict'
            );
        }

        // The transcript this commit will replace is the one all three guards just approved,
        // so a concurrent write is reported as a conflict above instead of as a missing or
        // reshaped target below.
        const index = messages.findIndex((entry) => entry.messageId === write.messageId);

        if (index === -1) {
            throw new SessionError(404, `Unknown message "${write.messageId}" in session "${id}".`);
        }

        const target = messages[index];

        // The route enforced both rules before streaming; re-checking here closes the
        // window where a direct runtime edit (one that moves no counter this store owns)
        // could have changed the entry. A refusal is still no mutation. The code is the
        // honest remedy: the transcript's SHAPE is unsupported, not its revision.
        if (target.role !== 'assistant') {
            throw new SessionError(
                422,
                `Message "${write.messageId}" is not an assistant message; only an assistant entry can be regenerated.`,
                'transcript-unsupported'
            );
        }

        if ((target.toolCalls?.length ?? 0) > 0) {
            throw new SessionError(
                422,
                `Message "${write.messageId}" has tool calls; regenerating it alone would break tool pairing.`,
                'transcript-unsupported'
            );
        }

        // One copy, one replaced index. No `await` between the checks above and this call:
        // `updateThreadTranscript` performs its validation and `setThreadMessages` in the
        // synchronous prefix of its async body, before its own first `await`. The rollback
        // option is what lets the route's `error` frame honestly say nothing was written,
        // and `revisionOf` returns the counter value THIS write lands at.
        const next = messages.slice();
        next[index] = write.replacement;

        return this.updateThreadTranscript(id, threadId, next, {
            rollbackOnPersistFailure: true,
            revisionOf: write.revisionOf
        });
    }

    // Rows in `session.turns` that still describe queued/running work for one of the
    // conversations being deleted, marked so a reference waiter parked on them stays
    // parked through the purge (see `Session.deletingTurnIds`). Returns the marked ids
    // so the caller can release them on EVERY exit.
    private markTurnsForDeletion(session: Session, doomed: ReadonlySet<string>): string[] {
        const marked: string[] = [];

        // A queued turn IS a row here (enqueue pushes the row and the backlog entry),
        // so this one scan covers both live runs and accepted-but-unstarted work —
        // including a turn parked in a reference wait, whose row reads 'running' from
        // the moment its lane claimed it (see executeTurn).
        for (const turn of session.turns) {
            if (turn.threadId === undefined || !doomed.has(turn.threadId)) continue;
            if (turn.status !== 'running' && turn.status !== 'queued') continue;

            session.deletingTurnIds.add(turn.id);
            marked.push(turn.id);
        }

        return marked;
    }

    // Release the deletion marks and wake every parked waiter: a waiter that re-parked
    // because of the mark needs one more read, which now sees the rows either gone (the
    // deletion succeeded → the "was deleted" note) or terminal in a live conversation
    // (the deletion was refused → the "ended as cancelled" note).
    private releaseDeletingTurnIds(session: Session, marked: readonly string[]): void {
        if (marked.length === 0) return;

        for (const turnId of marked) session.deletingTurnIds.delete(turnId);
        this.releaseTurnWaiters(session);
    }

    // Bounded, event-driven wait for the rows a forced deletion just aborted to reach a
    // terminal status. The park rides the session's drain fan-out — released by every
    // settlement path, exactly like `waitForIdle` — so the happy path costs one wake;
    // the deadline only ever decides for a transport that ignores its abort signal, and
    // a deadline miss falls through to the existing F4 409 instead of purging under a
    // live run.
    private async waitForTurnsSettled(
        session: Session,
        turnIds: readonly string[],
        timeoutMs: number
    ): Promise<boolean> {
        const deadline = Date.now() + timeoutMs;

        const stillLive = (): boolean =>
            session.turns.some(
                (turn) => turnIds.includes(turn.id) && (turn.status === 'queued' || turn.status === 'running')
            );

        while (!session.disposed && stillLive()) {
            const remaining = deadline - Date.now();
            if (remaining <= 0) return false;

            await new Promise<void>((resolve) => {
                // A wake for unrelated work is harmless: the loop re-checks the rows.
                // The timer is the bound for a run that never settles at all.
                const timer = setTimeout(wake, remaining);

                function wake(): void {
                    clearTimeout(timer);

                    const at = session.drainWaiters.indexOf(wake);
                    if (at !== -1) session.drainWaiters.splice(at, 1);
                    resolve();
                }

                session.drainWaiters.push(wake);
            });
        }

        return true;
    }

    // DELETE ONE THREAD (R6, DELETE /sessions/:id/threads/:threadId).
    //
    // R2 (Fix 2): a thread is deletable whatever is happening in it. Any live or
    // queued work — a run inside the harness, a turn parked in a reference wait, or an
    // accepted backlog — is stopped FIRST (the same cascade `cancelThread` performs,
    // descendants included), the aborted rows are awaited, and only then does the MARK
    // run. A conversation that merely REFERENCEs one of these turns is never
    // stopped by this call; its parked waiter is released with the "was deleted" note.
    //
    // What the mark leaves behind is everything: the conversation's row (with its
    // transcript), its turn rows, its agent results and its journal frames. See
    // `markDeletedThread` for the retention contract and what is hidden rather than gone.
    //
    // The refusals that survive the force are the ones a stop cannot answer for, and
    // they keep the historical 409 message: a conversation the RUNTIME reports running
    // with no server row to wait on (a tool-started `threadSend` run — the store has no
    // settler to await, so marking it mid-run would be refused inside the runtime and
    // surface as a 500), a descendant in that state, and a doomed row that refuses to
    // settle within `DELETION_ABORT_SETTLE_MS` (the F4 atomicity rule: marking under a
    // live run would write the document while the runtime still writes the conversation).
    // D4 (worker IO): ASYNC because the write is durable BEFORE the response. Inline this
    // still returns after the synchronous rename; with an IO client it resolves on the
    // worker's receipt for THIS document (./workers/io-client.ts, contract 1). A caller that
    // drops the await cannot claim the mutation survived a restart.
    async deleteThread(id: string, threadId: string): Promise<SessionSnapshot> {
        const session = this.require(id);

        // The same pre-checks the purge itself makes, up here because the forced stop
        // must not run for a thread that does not exist or is not deletable at all.
        if (!this.threadsSupported(session)) throw new SessionError(404, `Unknown thread "${threadId}".`);

        const record = session.harness.thread(threadId);
        if (record === undefined) throw new SessionError(404, `Unknown thread "${threadId}".`);

        if (record.origin === 'agent') {
            throw new SessionError(
                400,
                `Thread "${threadId}" is the agent's own conversation and cannot be deleted; use reset to clear the session.`
            );
        }

        // The conversation plus everything it OWNS (delegation lineage) — the exact
        // set the purge computes, so the stop cascades over the same threads.
        const doomed = new Set<string>([threadId]);
        for (const candidate of session.harness.threads()) {
            if (this.isDescendantThread(session, candidate.id, threadId)) doomed.add(candidate.id);
        }

        const marked = this.markTurnsForDeletion(session, doomed);

        try {
            if (marked.length > 0) {
                // Stop-then-delete: `cancelThread` already does the whole job — the
                // runtime stop (with its cascade), the lane/legacy backlog drop, the
                // lane aborts that release any parked waiter, the durable write, and
                // the roster notification. Re-implementing it here would fork the rules.
                // The reason text names the deletion, so the stopped rows say why the
                // conversation went away.
                await this.cancelThread(id, threadId, `Thread "${threadId}" was deleted.`);

                // The abort is async: the run rejects, `executeTurn` settles the row, and
                // only then is the conversation free. A forced delete that skipped this
                // would be refused INSIDE the runtime (its own live-run predicate) and
                // read as a 500 after a durable projection had already been written.
                await this.waitForTurnsSettled(session, marked, DELETION_ABORT_SETTLE_MS);
            }

            return await this.markDeletedThread(id, threadId);
        } finally {
            this.releaseDeletingTurnIds(session, marked);
        }
    }

    // R2 reconciliation of the marked rows: the runtime is the authority for every field of
    // a conversation it still reports, so a live row is taken as-is; a doomed row it no
    // longer reports is put back from `projected` — the marked durable row this call just
    // wrote.
    //
    // WHY THE RECORD OWNS RETENTION: `session.core` is re-captured from
    // `harness.snapshot()` on every persist (see `noteStateChange`), so if the runtime still
    // PHYSICALLY removed a conversation, its purge would be written back into that session's
    // `session.json` shard by the very next checkpoint — and the transcript shard that row
    // names would be erased with it, because the row is what names it
    // (`eraseVanishedShards`, ./persistence.ts:3025-3052) — so the delete response
    // would promise retention for one tick and then lose it. Restoring the projected row
    // here keeps the retention promise in the one place the spec is about (the shard set a
    // shell reads). A runtime that marks instead of purges (../harness.ts `deleteThread`) never
    // takes this branch, so this is not a second source of truth in the normal case — it is
    // the floor under it.
    private reconcileMarkedThreads(
        live: HarnessSnapshot,
        projected: HarnessSnapshot,
        doomed: ReadonlySet<string>
    ): HarnessSnapshot {
        const liveThreads = live.threads;
        const projectedThreads = projected.threads;

        // No thread section on either side means this harness never persisted a host thread,
        // so the projection marked nothing and the live answer stands unchanged.
        if (liveThreads === undefined || projectedThreads === undefined) return live;

        const present = new Set(liveThreads.map((thread) => thread.id));
        const missing = projectedThreads
            .filter((thread) => doomed.has(thread.id) && !present.has(thread.id))
            // `sequence` is the runtime's creation order, which is the order `readThreads`
            // validates and the roster sorts by — re-appending in that order keeps a restored
            // session byte-stable instead of depending on the order a purge happened to leave.
            .sort((left, right) => left.sequence - right.sequence);

        if (missing.length === 0) return live;

        return { ...live, threads: [...liveThreads, ...missing] };
    }

    // The F6 guard's equality test, R2 edition. It answers the guard's original question —
    // does the runtime disagree with the durable projection about the core state (threads,
    // high-water counters, agent results)? — while ignoring the ONE difference this call
    // creates by design: the soft-delete marker on the rows it just marked.
    //
    // `inactiveAt` is a wall-clock stamp of the transition and the runtime stamps its own copy
    // a few milliseconds after the projection did, so a raw `JSON.stringify` compare would
    // fire on every delete and answer it with a redundant extra write of the runtime's
    // snapshot — which, worse, would be the copy WITHOUT the marker if the runtime had not
    // written one. `inactive` is ignored for the same doomed rows for the same reason: the
    // projection writes it, and `reconcileMarkedThreads` guarantees the row itself survives.
    // Everything else still has to match, so the guard keeps catching a genuine divergence.
    //
    // Threads are keyed by id before the compare so a row that simply moved in the array is
    // not read as a divergence; row ORDER is not core state (the roster re-sorts by
    // `sequence` on every read).
    private coresAgreeIgnoringMarker(
        left: HarnessSnapshot,
        right: HarnessSnapshot,
        doomed: ReadonlySet<string>
    ): boolean {
        return (
            JSON.stringify(normalizeCoreForCompare(left, doomed)) ===
            JSON.stringify(normalizeCoreForCompare(right, doomed))
        );
    }

    // THE MARK (R2, the lead spec: "all turns must be recorded… even deleted marks the
    // thread 'inactive'"). This used to be a PURGE; it is now a soft delete, and the ONLY
    // durable thing it changes is the marker on the conversation's own row:
    //
    //   - the `core.threads` row SURVIVES with its transcript and gains
    //     `inactive: true` + `inactiveAt` (../types `HarnessThreadRecord.inactive`): the row in
    //     the session's `session.json` shard, and its `messages` in the
    //     `threads/<threadId>.json` that row still names (only the 256-record cap
    //     `capThreadRecords` (:4924) retires a row, and a shard is erased only when its row
    //     goes, ./persistence.ts:3025-3052), so a `shell` user can still read the conversation;
    //   - the conversation's TURN ROWS survive, in the session record and in memory, and every
    //     link that pointed at them keeps resolving (they were never removed);
    //   - their `core.agentResults` rows survive (../types `HarnessAgentResultSnapshot` —
    //     the kernel keeps its invocation records too, so the durable registry and the
    //     live harness agree without a filter here);
    //   - `events.jsonl` is NOT compacted. The append-only per-step log is the
    //     shell-reachable truth about what the conversation did, and compaction is a
    //     rewrite (`journal.rewrite`), i.e. destruction.
    //
    // What DOES change, and why it is not destruction: the lane is closed (a runtime
    // worker, not a record), the conversation's DISPLAY name is retired into the
    // per-code label high-water (R8 tombstone — the counter survives, only the text
    // leaves the map), and every read projection HIDES the row (`threadRoster` here,
    // `threadRowsOf` in ./api.ts), which is what "not discovered within the session
    // tooling" means while `shell` still finds it.
    //
    // The only destructive path left is the SESSION's: `reset` and session removal, which
    // do truncate/remove the journal. That is the spec's single spelling of "permanently
    // gone". The default `agent:<name>` conversation is a 400 (use reset).
    //
    // ORDERING: the new document is written BEFORE the live harness is touched, so a
    // failed write rolls back cleanly with nothing lost (the in-memory state and the
    // disk still describe the same session).
    //
    // Preflights that do NOT depend on stopping work first stay here: the agent
    // conversation, a conversation the RUNTIME reports running with no server row to
    // wait on (a `threadSend` revival — nothing here can prove when it frees the
    // conversation), and a descendant the runtime still owns. Those keep the historical
    // 409; every live/queued ROW the store can address is stopped by the caller first.
    // D4 (worker IO): ASYNC because the write is durable BEFORE the response. Inline this
    // still returns after the synchronous rename; with an IO client it resolves on the
    // worker's receipt for THIS document (./workers/io-client.ts, contract 1). A caller that
    // drops the await cannot claim the mutation survived a restart.
    private async markDeletedThread(id: string, threadId: string): Promise<SessionSnapshot> {
        const session = this.require(id);

        if (!this.threadsSupported(session)) {
            throw new SessionError(404, `Unknown thread "${threadId}".`);
        }

        const record = session.harness.thread(threadId);

        if (record === undefined) {
            throw new SessionError(404, `Unknown thread "${threadId}".`);
        }

        if (record.origin === 'agent') {
            throw new SessionError(
                400,
                `Thread "${threadId}" is the agent's own conversation and cannot be deleted; use reset to clear the session.`
            );
        }

        // The conversation plus every conversation it OWNS (delegation lineage).
        const doomed = new Set<string>([threadId]);
        for (const candidate of session.harness.threads()) {
            if (this.isDescendantThread(session, candidate.id, threadId)) doomed.add(candidate.id);
        }

        // F4: a STOPPED-but-still-unwinding run (an abort-ignoring transport) is a
        // live run. Deleting it now would leave the durable file purged while the
        // runtime still owns the conversation. Every such turn is a 409, whether it
        // runs in a lane, the legacy gate, or a conversation the caller just
        // stopped (the runtime's `status` may already read 'stopped', which is why
        // the TURN is authoritative here).
        //
        // D3 (T14): this is the ONLY copy of that preflight. It used to appear a
        // second time after the queued-backlog check below, verbatim and unreachable
        // — the loop here already refuses every live/queued doomed row.
        for (const turn of session.turns) {
            if (turn.threadId === undefined || !doomed.has(turn.threadId)) continue;
            if (turn.status !== 'running' && turn.status !== 'queued') continue;

            throw new SessionError(
                409,
                `Thread "${threadId}" still has live work; wait for it to stop before deleting it.`
            );
        }

        // A conversation the runtime still reports as running (for example one a
        // `threadSend` revived without a server turn) is live too.
        if (record.status === 'running') {
            throw new SessionError(
                409,
                `Thread "${threadId}" still has live work; wait for it to stop before deleting it.`
            );
        }

        // The runtime refuses a partial delete when a linked child is live; make
        // that a 409 with the same meaning instead of a generic harness error.
        for (const candidate of session.harness.threads()) {
            if (candidate.id === threadId) continue;
            if (!this.isDescendantThread(session, candidate.id, threadId)) continue;

            if (candidate.status === 'running' || session.lanes.get(candidate.id)?.active !== undefined) {
                throw new SessionError(
                    409,
                    `Thread "${candidate.id}" is running; stop it before deleting "${threadId}".`
                );
            }
        }

        // Queued work in EITHER backlog counts: a lane's own queue and the legacy
        // serialized queue (used only by a harness handle that predates the thread
        // API — a thread-capable session queues per lane). Deleting accepted
        // prompts would discard user work silently.
        for (const targetId of doomed) {
            const laneQueued = session.lanes.get(targetId)?.queue.length ?? 0;
            const legacyQueued = session.queue.filter((turn) => turn.threadId === targetId).length;

            if (laneQueued + legacyQueued > 0) {
                throw new SessionError(
                    409,
                    `Thread "${targetId}" still has queued work; stop it before deleting "${threadId}".`
                );
            }
        }

        // A LIVE task in ANOTHER thread that references a doomed turn used to be a
        // refusal here ("stop that work first"), because the waiter would wake to a
        // vanished row and park forever. Fix 1 + Fix 3 removed both halves: the waiter
        // is abort-aware, and a target that disappears mid-wait composes the "was
        // deleted" note and keeps running. Deleting a conversation therefore never
        // needs the reader to stop the conversations that merely point at it.

        // D3 (T14): the live/queued doomed-row preflight is the ONE loop above (the
        // comment there names this spot as where the duplicate used to sit); the
        // exclusive-gate check below covers the legacy run that owns no lane.
        if (session.status === 'running' && session.controller !== undefined) {
            const active = [...session.turns]
                .sort((left, right) => left.index - right.index)
                .filter((turn) => turn.status === 'running')
                .pop();

            if (active?.threadId !== undefined && doomed.has(active.threadId)) {
                throw new SessionError(
                    409,
                    `Thread "${threadId}" still has live work; wait for it to stop before deleting it.`
                );
            }
        }

        // Retire the labels this deletion removes BEFORE the content goes: only the
        // counters survive, never the text they described (R6 tombstone).
        this.mergeLabelHighWater(
            session,
            session.turns.filter((turn) => turn.threadId !== undefined && doomed.has(turn.threadId))
        );

        // R2: NO turn row leaves the record. The retired projection filtered the doomed
        // conversations' turns out of the document and out of memory; under the retention
        // rule the turn list is untouched, so `removedIds` is EMPTY BY CONSTRUCTION — and
        // that is what makes every unlink below (references, label seeds, invocation
        // joins, instruction snapshots) a no-op instead of a deletion, and what makes the
        // journal compaction unnecessary: the document still lists every turn, so
        // `mergeJournal` can never meet a journal record for a turn the document forgot
        // (the ghost-step case the retired compaction existed for, see the note above
        // `compactJournal`).
        const survivors = session.turns;
        const removedIds = new Set<string>();

        // Gap (c) used to compute, here, the `#LABEL`s each surviving turn LOSES to this
        // deletion and record them as `strippedReferences` so the composer could say which
        // input vanished. Nothing is lost any more: the referenced rows are still in the
        // document, so the link keeps resolving and no note is owed. Detached copies only.
        const projectedTurns = survivors.map((turn) => copyTurn(turn));

        // R2: ONE stamp for the whole cascade, declared out here so the durable projection below and
        // the retention ledger cannot claim two conversations retired at two different instants.
        const inactiveAt = Date.now();

        // THE LEDGER WRITE (see `Session.inactiveThreads`): the doomed set is exactly what this
        // deletion retires, so it is exactly what the ledger has to remember — and remembering it in
        // the store, not only in the rows, is what keeps the marker in the next document whatever the
        // runtime re-derives in between (`harness.snapshot()` rebuilds thread rows without the marker,
        // ../harness.ts:13424-13451).
        //
        // An id already in the ledger KEEPS its original stamp: the kernel's own rule for a repeated
        // delete is that the FIRST transition is the fact a host renders (../harness.ts `deleteThread`
        // restates the receipt without re-marking), so a cascade that sweeps up an already-retired
        // child must not quietly move its deletion date forward.
        for (const retiredId of doomed) {
            if (!session.inactiveThreads.has(retiredId)) session.inactiveThreads.set(retiredId, inactiveAt);
        }

        const projectedCore = ((): HarnessSnapshot => {
            // Project from the LIVE snapshot, not the cached one: the answer must be
            // exactly what the runtime will return after the mark.
            const core = JSON.parse(JSON.stringify(session.harness.snapshot())) as HarnessSnapshot;

            // R2: the rows are MARKED, never filtered out. `inactive` is the only field a
            // deletion writes, and `inactiveAt` is the transition stamp the type documents
            // as pure metadata (../types `HarnessThreadRecord.inactiveAt`: ordering uses
            // `sequence`, never this clock, so a restored session stays deterministic).
            //
            // A row that is ALREADY inactive keeps the stamp it had (the same first-transition rule
            // the ledger above follows), so a repeated delete is idempotent on the document too; a
            // row the runtime itself marked carries its own `inactiveAt`, which is the truer instant
            // and is kept ahead of this call's clock.
            if (core.threads !== undefined) {
                core.threads = core.threads.map((thread): HarnessThreadSnapshot => {
                    if (!doomed.has(thread.id)) return thread;

                    // Spread-then-mark keeps every other field verbatim (the transcript
                    // included), and the `inactive: true` literal matches the type's
                    // additive-when-absent discipline (absent means active).
                    return {
                        ...thread,
                        inactive: true,
                        inactiveAt: thread.inactiveAt ?? inactiveAt
                    };
                });
            }

            // R2/decision 3: `core.agentResults` is RETIRED as a deletion target. The
            // retired code rebuilt the doomed invocation ids here and filtered the registry
            // to match the runtime's purge, because a lookup the live session had dropped
            // must not come back on a restart. The runtime now keeps those records too
            // (./harness.ts `deleteThread` is a mark, and the invocation records ride with
            // it), so BOTH sides retain and no filter is needed — and `doomedInvocationIds`,
            // which existed only to name the rows to drop, is gone with it.
            return core;
        })();

        // R2: every per-turn map keeps its entries, because no turn row left the record
        // (`removedIds` is empty): a label seed, an invocation join and an instruction
        // snapshot all still describe a turn the document lists, and dropping them would
        // destroy the very evidence the retention rule protects. The durable-row entries
        // keyed by TURN id are therefore copied whole.
        const seedEntries = [...session.labelSeeds];
        const invocationEntries = [...session.turnInvocations];
        const highWaterEntries = [...session.labelHighWater];
        // R8 (unchanged by R2): a deleted conversation's DISPLAY NAME leaves the map, while
        // the per-code high-water STAYS so the retired name is never minted again. A display
        // name is not a record — the row is still addressable by id — and re-minting a taken
        // ordinal would be the visible bug this tombstone exists to prevent.
        const threadLabelEntries = [...session.threadLabels].filter(([id]) => !doomed.has(id));
        const threadLabelHighWaterEntries = [...session.threadLabelHighWater];
        // C4: an unreadable transcript's RAW value belongs to a conversation that still
        // exists durably, so the entry is RETAINED (hiding it from the read projections is
        // `record.invalidThreads`'s job — ./api-reads.ts:672, :809 — not deleting the user's broken JSON).
        const invalidEntries = [...session.invalidThreads];
        // T10: an instruction snapshot belongs to a TURN, and every doomed turn's row is
        // retained, so its snapshot is retained with it.
        const instructionEntries = [...session.turnInstructionSources];

        // F1/T-W14: the ONE per-conversation map a deletion DOES retire. Every entry above keys a
        // record the retention rule protects; a streak keys nothing. It is a live count of how many
        // consecutive runs of THIS conversation the provider dropped, and `clearNetworkStreak`'s own
        // contract lists a deletion among the three events that end it. Leaving it behind costs:
        //   - an orphan that survives every restart — the row is hidden from every roster while the
        //     shard keeps publishing "n failures" for a conversation nobody lists, and the map can
        //     only ever grow across a session's life;
        //   - a REVIVED conversation inheriting a number it did not earn — the revival door is a
        //     submit on the retained id (`reactivateThreadRow`), and an inherited streak sitting AT
        //     the ceiling makes `autoResumeAfterNetworkFailure` refuse the very first resume of a
        //     conversation that is starting over.
        //
        // Filtered HERE, before `previous` and `projected` are built, so the document this deletion
        // writes is already clean: a crash right after the response cannot bring the orphan back.
        // Iteration order is preserved by the same `[...map]` spelling `sessionRecord` uses (:3572),
        // so for streaks disjoint from this deletion the record's bytes do not move at all. The LIVE
        // map is cleared further below, only once the runtime mark has succeeded — a refusal or a
        // rollback restores `previous`, streak entries included, and a conversation that was NOT
        // deleted must keep counting exactly where it was.
        const streakEntries = [...session.networkFailures].filter(([id]) => !doomed.has(id));

        const previous = this.sessionRecord(session);

        const projected: HarnessSessionRecord = {
            ...previous,
            turns: projectedTurns,
            queue: session.queue.map((turn) => turn.id).filter((turnId) => !removedIds.has(turnId)),
            core: projectedCore,
            ...(seedEntries.length === 0 ? {} : { labelSeeds: Object.fromEntries(seedEntries) }),
            ...(invocationEntries.length === 0 ? {} : { turnInvocations: Object.fromEntries(invocationEntries) }),
            ...(instructionEntries.length === 0
                ? {}
                : {
                      turnInstructionSources: Object.fromEntries(
                          instructionEntries.map(([turnId, sources]) => [
                              turnId,
                              sources.map((source) => ({
                                  agent: source.agent,
                                  instructions: [...source.instructions],
                                  ...(source.at === undefined ? {} : { at: source.at })
                              }))
                          ])
                      )
                  }),
            ...(highWaterEntries.length === 0 ? {} : { labelHighWater: Object.fromEntries(highWaterEntries) }),
            ...(threadLabelEntries.length === 0 ? {} : { threadLabels: Object.fromEntries(threadLabelEntries) }),
            ...(threadLabelHighWaterEntries.length === 0
                ? {}
                : { threadLabelHighWater: Object.fromEntries(threadLabelHighWaterEntries) }),
            ...(invalidEntries.length === 0 ? {} : { invalidThreads: Object.fromEntries(invalidEntries) }),
            // F1/T-W14: the streak map MINUS the conversations this deletion retires (see
            // `streakEntries` above). The explicit key overrides whatever `previous` carried at the
            // same position, so the record's key order — and therefore its bytes, for a session whose
            // streaks are disjoint from this deletion — do not move.
            ...(streakEntries.length === 0 ? {} : { networkFailures: Object.fromEntries(streakEntries) })
        };

        // Drop the stale keys from the override when they are absent in the
        // projection (sessionRecord may have included them above).
        if (seedEntries.length === 0) delete projected.labelSeeds;
        if (invocationEntries.length === 0) delete projected.turnInvocations;
        if (instructionEntries.length === 0) delete projected.turnInstructionSources;
        if (highWaterEntries.length === 0) delete projected.labelHighWater;
        if (threadLabelEntries.length === 0) delete projected.threadLabels;
        if (threadLabelHighWaterEntries.length === 0) delete projected.threadLabelHighWater;
        if (invalidEntries.length === 0) delete projected.invalidThreads;
        // F1/T-W14: `networkFailures` is additive in BOTH directions (./persistence.ts:1469 keeps an
        // absent field absent, and ./protocol.ts declares it optional), so a map emptied by this
        // deletion must drop the KEY rather than publish `{}` — a session that was healthy before the
        // delete has to read byte-identically after it.
        if (streakEntries.length === 0) delete projected.networkFailures;

        await this.persistOrThrow(new Map([[session.id, projected]]));

        // Durable: now change the runtime. Preflight above rejects every live or
        // queued conversation, so this call has nothing left to refuse. If the
        // runtime still fails (a future/core contract change), ROLL THE FILE BACK to
        // the document it had before this call: memory and disk then both describe
        // the pre-delete state, and the caller gets an honest 500.
        try {
            session.harness.deleteThread(threadId);
        } catch (error) {
            try {
                await this.persistOrThrow(new Map([[session.id, previous]]));
            } catch {
                // The rollback write failed; report the original refusal.
            }

            throw new SessionError(500, `Could not delete thread "${threadId}": ${messageOf(error)}`);
        }

        // T5: the conversation is gone, so its worker is gone with it. Preflight above
        // refused a live or queued turn, so nothing is mid-flight here; the epoch is retired
        // in the authority's journal, which is what makes any late frame from that worker a
        // no-op instead of a write into a deleted conversation.
        this.host?.closeLane(id, { kind: 'thread', threadId }, 'thread deleted');

        // R2: `session.turns` is deliberately NOT reassigned. The conversation's turn rows
        // are the record the retention rule protects, and `survivors` above is the same
        // array the store already holds, so reassigning it would only invite a drift.
        //
        // R1/R4: neither `forgetProjections` nor `compactJournal` runs any more, and both
        // were pure destruction here:
        //   - `compactJournal` rewrites the per-step log (./journal.ts:447
        //     `journal.rewrite`) down to the surviving turns. The log is the append-only,
        //     shell-reachable truth about what the conversation did, and the spec keeps it.
        //   - the ghost-step hazard the compaction existed for cannot arise while the
        //     document still lists every turn the journal names, which is exactly what the
        //     retention above guarantees (`mergeJournal` replays records ONTO turns).
        //   - `forgetProjections` only ever cleared the compiled trees of REMOVED turns;
        //     with no removed turn it is a no-op, so the retained rows keep their warm
        //     fold instead of being re-compiled from the journal on the next view read.
        //
        // Gap (c) and the per-turn cleanup that used to follow it are gone by construction
        // too: no row left, so no reference was stripped, no label seed / invocation join /
        // instruction snapshot was orphaned, and no parked waiter needs releasing (every
        // turn it awaits is still recorded and will still settle).

        // R8 (unchanged by R2): the doomed conversations' DISPLAY names leave the map; the
        // per-code high-water stays, so a retired name is never minted for a new one.
        for (const id of doomed) session.threadLabels.delete(id);

        // F1/T-W14: the streak leaves with the conversation, and this is the LIVE half (the durable
        // half went with the document written above, which already omits these entries — the two
        // cannot disagree). It sits AFTER `harness.deleteThread` on purpose: a refusal there rolls the
        // file back to `previous` (streak entries included) and this map was never touched, so a
        // conversation that was not deleted keeps counting exactly where it was. Same helper as the
        // `done` path, so all three clearing events keep one writer.
        //
        // `session.legacyNetworkReasons` is deliberately NOT touched here. That allowance is bound by
        // (a) a reason carried off disk and (b) streak 0, and it is CONSUMED on use (:10630), so a
        // delete/revive cannot make a stale record re-trigger more than once per conversation per
        // process; clearing its streak only means a revived conversation is judged by the same rule a
        // restored one is.
        for (const targetId of doomed) this.clearNetworkStreak(session, targetId);

        // Forget every lane of the deleted conversations. Its queued turns were
        // refused above (409), so the queue is empty by construction. A lane is a live
        // worker (and its epoch in the authority's journal), not a record, so closing it
        // destroys nothing the spec protects.
        for (const targetId of doomed) session.lanes.delete(targetId);

        // R2: the invocation→conversation joins are RETAINED. They are how a historical
        // result card names the conversation that produced it
        // (`invocationThreadLabels`/`liveThreadLabel`), and the conversation still exists —
        // only hidden — so dropping the join would break a retained row's own history.

        // C4: an unreadable transcript's raw value is retained with its conversation; the
        // durable projection above kept the entry, so the live map matches the file.

        session.updatedAt = Date.now();

        // R2: what the runtime reports wins for every conversation it still reports, and a
        // conversation it no longer reports is restored from the marked projection — see
        // `reconcileMarkedThreads` for why the document, not the runtime, owns retention.
        session.core = this.reconcileMarkedThreads(session.harness.snapshot(), projectedCore, doomed);

        // F6 consistency guard: the durable projection and the runtime's post-mark snapshot
        // must describe the same core state (threads, high-water, agent results). If they
        // ever differ, persist the runtime's answer so a restart cannot resurrect a lookup
        // the live session already lost. The comparison ignores ONLY the soft-delete marker
        // this call wrote by design — see `coresAgreeIgnoringMarker`, because a
        // millisecond-later `inactiveAt` on the runtime's own copy is not a divergence.
        if (!this.coresAgreeIgnoringMarker(session.core, projectedCore, doomed)) this.persistBestEffort();

        // Nothing is executing for a deleted thread; wake parked waiters so a
        // `waitForIdle`/reset request can observe the new state.
        this.releaseTurnWaiters(session);
        this.releaseDrain(session);

        this.publish(session, { type: 'snapshot', session: this.snapshot(session) });

        // T16: every deleted conversation is an invalidation the stream states by id -
        // clients re-page the roster rather than being handed a snapshot of what is left.
        // `turn.removed` is NOT signalled any more (R2): the loop below iterates an empty
        // set by construction, and a client that dropped a turn row on this frame would be
        // discarding a record the server still holds.
        for (const targetId of removedIds) {
            this.notifyStream({ kind: 'turn.removed', sessionId: session.id, turnId: targetId, at: Date.now() });
        }

        for (const targetId of doomed) {
            this.notifyStream({ kind: 'thread.removed', sessionId: session.id, threadId: targetId, at: Date.now() });
        }

        return this.snapshot(session);
    }

    // D4 (worker IO): ASYNC because the write is durable BEFORE the response. Inline this
    // still returns after the synchronous rename; with an IO client it resolves on the
    // worker's receipt for THIS document (./workers/io-client.ts, contract 1). A caller that
    // drops the await cannot claim the mutation survived a restart.
    //
    // The truncate queued below is ordered AHEAD of this save by the queue, so the document
    // that no longer lists the forgotten turns can never land before the log stopped
    // replaying them.
    async reset(id: string): Promise<SessionSnapshot> {
        const session = this.require(id);

        // `busy`, not `status`: a manual delegate/toolCreate call holds the
        // session without a turn, and resetting its harness mid-call would clear
        // state the tool is still mutating. A pending queue is also refused: those
        // tasks were accepted against this harness, so the caller must stop them
        // first (cancel { all: true }) rather than silently discarding them.
        // A live LANE run or a lane backlog is refused for the same reason: those
        // tasks were accepted against this harness, so the caller must stop them
        // first (cancel { all: true }).
        if (this.busyOrPending(session)) {
            throw new SessionError(409, 'Cancel the running task before resetting the session.');
        }

        // `harness.reset()` only resets the entry agent. A session is the whole
        // conversation, so sibling agents (the researcher's summarizer) are reset
        // too, then discovery is cleared by the harness call.
        for (const agent of Object.values(session.harness.agents)) {
            agent.reset();
        }
        session.harness.reset();

        // R1's SEED, RE-APPLIED — a reset starts a NEW conversation, so it gets the toolbox a
        // NEW conversation gets.
        //
        // WHY: `harness.reset()` empties the enabled set (src/harness.ts; README's `reset()` row
        // and src/types/index.ts `discoveredTools` both say so), and the construction seed is
        // NOT snapshot state, so a reset conversation used to sit at 0 on / 22 off-but-clickable
        // rows — byte-for-byte the brand-new harness the report objected to, one reset later.
        // `create` seeds above (`:2204`); this is the same promise, on the same ONE condition
        // (a conversation that has never run), reached through the kernel's own re-seam so the
        // cap, the deployment deny list and the registration order decide it exactly as they did
        // at construction (src/types/index.ts `Harness.enableAllSwitchableTools`). The seam is
        // GATED on that same build option inside the kernel, so a session whose harness build never
        // asked for a seeded toolbox — a preset whose factory drops the store's report, or a host
        // handle assembled without `enableAllTools` — resets to the same empty set it was created
        // with. `reset` and `create` stay two names for ONE posture either way. BOTH store build
        // paths now ask (`create` at `:2204`, `restoreSession` at `:3843`), which is what makes the
        // gate hold across a restart instead of only in the process that created the session: the
        // gate reads a per-process configuration, so an unseeded restore used to disarm this call
        // and a reset after a restart landed on 0 enabled.
        //
        // WHAT IT DELIBERATELY DOES NOT DO: it does not touch the RESTORE itself. A restart still
        // re-applies the set that conversation committed, because `harness.restore()` replaces the
        // enabled set wholesale after construction (src/harness.ts `restore` -> `setActiveTools`) —
        // the seed on that path only re-arms this seam, it never refills a conversation that had
        // switched tools off. That is the guarantee the prune note below protects, and it is still
        // true. Only an explicit reset starts over — and it starts over MEANING the same thing in
        // every process now.
        //
        // Guarded, not assumed: a host handle assembled without the seam keeps the previous
        // behaviour instead of failing the reset.
        session.harness.enableAllSwitchableTools?.();

        // T5: a reset restarts record ids, the tool budget view, and the archive, so the
        // session's identity ledger and memory plan are rebuilt from the fresh harness on the
        // next turn rather than continuing counters over a conversation that no longer exists.
        this.authorities.delete(id);
        this.memoryKeys.delete(id);

        // Start over on the renderable record too: the todo list is cleared by the
        // harness reset above, and the turns belong to the same conversation, so
        // keeping them would make the UI show prompts history no longer contains.
        session.turns = [];
        // R1-R6: `harness.reset()` removed every HOST thread, so their lanes and
        // joins go with them. Turn indices and label numbering restart with the new
        // conversation (a reset is a new record, not a deletion).
        session.lanes.clear();
        session.turnSequence = 0;
        session.labelSeeds.clear();
        // A reset starts a NEW conversation, so retired labels are forgotten with it
        // (unlike deletion, which keeps the tombstone counters).
        session.labelHighWater.clear();
        // R8: a reset opens a NEW conversation, so conversation names restart too
        // (deletion, by contrast, keeps the high-water to retire a name forever).
        session.threadLabels.clear();
        session.threadLabelHighWater.clear();
        session.turnInvocations.clear();
        // F1/F4: the network-failure streaks and the abandoned-attempt evidence belong to the
        // conversation that just ended, exactly like the labels and the joins above. A reset starts
        // a NEW conversation, so its provider relationship starts with a clean budget (and a UI
        // showing "7/10" over an empty transcript would be reporting a history it just deleted).
        // The rollback records go with the turns they describe: the `truncate()` below has already
        // dropped the journal lines, so keeping the list would have the NEXT rewrite publish
        // evidence for turn rows the record no longer holds — the ghost-step bug in a new costume.
        session.networkFailures.clear();
        session.legacyNetworkReasons.clear();
        session.autoResumeClaims.clear();
        session.rollbacks.clear();
        session.journalRollbacks = [];
        // T10: the recorded instruction snapshots belong to the conversation that just
        // ended. The NEXT turn re-freezes them from the agent it actually runs with, so
        // a reset is also the one moment a historical `system` count is allowed to
        // change — there is no historical turn left to hold it.
        session.turnInstructionSources.clear();
        session.invocationThreads.clear();
        // C4: every conversation is gone, so an unreadable transcript from this
        // conversation has nothing left to describe. A reset starts the raw-JSON
        // editing over too.
        session.invalidThreads.clear();
        // T1.5 last mile: the plugin-diagnostic journal deliberately SURVIVES a reset. It
        // describes this session's plugin HEALTH, not the conversation that was just cleared —
        // an operator who resets a broken compactor's session and then reads `GET /sessions`
        // must still be able to see that it was failing, or the reset would look like a fix.
        // (Its cap is what bounds the growth, not the conversation's lifetime.)
        // N4: a reset forgets the conversation, so a question from it is no longer
        // answerable. No pending entry exists here (reset refuses a busy session,
        // and a run expires its own questions), but the bounded history is cleared
        // so an old card cannot claim a 409 for a session that no longer knows it.
        session.pendingActions.clear();
        session.completedActions = [];
        // C2/R5: the answered list is the same history, so it is forgotten together.
        session.answeredActions = [];
        // R1/R4: the compiled state and the durable per-step log start over with the
        // conversation. A truncate is required, not optional: without it a restart
        // would replay the OLD turns' events onto the new record as ghost steps, and
        // without the cache clear a stale tree could be served until the next event.
        session.projections.clear();
        session.blockCache.clear();
        // D4: the log restarts on whichever thread owns the append handle. The strict save
        // below is posted AFTER this queue op, so the FIFO order is what guarantees the
        // truncated log reaches the disk before the document that no longer lists the dropped
        // turns (the rule ./journal.ts has always relied on, enforced by the queue).
        if (this.io === undefined) session.journal?.truncate();
        else this.io.queueJournalTruncate(session.id);
        session.status = 'idle';
        session.cancelled = false;
        session.lastError = undefined;
        session.updatedAt = Date.now();
        session.core = session.harness.snapshot();

        // The cleared transcript/records are the new durable state: persist before
        // acknowledging the reset (the old file must not come back on restart).
        await this.persistOrThrow();

        // Watchers would otherwise keep rendering turns the server just forgot.
        // A snapshot is enough: a reset deletes rows, so no upsert can express it.
        this.publish(session, { type: 'snapshot', session: this.snapshot(session) });

        return this.snapshot(session);
    }

    // F7: erase ONE SESSION'S OWN DIRECTORY (`<root>/harness/sessions/<id>/`) when no journal
    // instance exists to do it — see the third branch of `remove()` for the case that needs it.
    //
    // WHY A JOURNAL OBJECT AND NOT A PLAIN `rmSync`: the journal already owns this exact footprint
    // (`HARNESS_JOURNAL_DIRECTORY` is `HARNESS_SESSION_DIRECTORY` by construction — the log lives IN
    // the session directory, and `journal.remove()` deletes the directory, ./journal.ts:788-797).
    // Building one for the id is therefore the same primitive the journaled branch calls, with one
    // path derivation instead of two, and `force: true` makes a directory that was never created a
    // no-op. It is also what the IO worker does for the identical case
    // (./workers/io-worker-loop.ts:265-281), so inline and worker mode cannot disagree about what a
    // deleted session leaves behind — which for F7 means: nothing.
    //
    // Best-effort, on the store's own journal channel: the header has ALREADY dropped this session
    // by the time this runs, so a directory that refuses to die costs disk, not correctness
    // (the same policy `HarnessPersistence.eraseVanishedShards` states, ./persistence.ts:3455-3458)
    // — but it is reported, because an operator comparing a DELETE's 204 with a surviving folder is
    // entitled to the reason.
    private eraseSessionDirectory(sessionId: string): void {
        if (this.persistence === undefined) return;

        const journal = new HarnessJournal(this.persistence.directory, sessionId);

        journal.remove();

        if (journal.error === undefined) return;

        this.reportJournalFailure(`Session ${sessionId}: could not remove its directory: ${journal.error}`);
    }

    // Deleting a session never waits for an in-flight operation: an active run is
    // aborted, pending queue turns are discarded, and attached /events watchers
    // are closed. A manual call is detached but allowed to settle against the
    // removed harness (its result is simply no longer listed). `disposed` makes
    // the pump stop and suppresses every later publish, so a removed session can
    // never leak frames.
    async remove(id: string): Promise<boolean> {
        const session = this.sessions.get(id);
        if (!session) return false;

        // T11/R1: OWNERSHIP MARKER FIRST, before the live-map delete and before any await.
        // From this instant the harness-deletion guard sees this session even though ordinary
        // list/read output does not. The marker lives until the whole removal has settled: the
        // finally below covers BOTH the rollback path (the record is put back on a failed
        // write) and the success path (abort/dispose plus journal removal have completed).
        this.pendingSessionRemovals.set(id, session.preset.name);

        // Persist the deletion BEFORE tearing the session down, so a failed write
        // rolls back cleanly (the in-memory session is still fully usable) and the
        // server never reports a delete it could not make durable.
        this.sessions.delete(id);

        try {
            try {
                await this.persistOrThrow();
            } catch (error) {
                // Restore the record BEFORE the finally clears the marker, so there is no
                // observable turn where neither the live map nor the marker names this id.
                this.sessions.set(id, session);
                throw error;
            }

            // The per-step log is part of this session's durable footprint: a deleted
            // session must not leave events behind that a restart could replay as ghost
            // turns. Captured BEFORE `disposeSession` (which closes and clears the handle).
            const journal = session.journal;

            // `disposeSession` is synchronous and total (it swallows a throwing harness
            // dispose); its aborts and the harness's dispose/emit are the teardown work the
            // marker keeps guarded. No await may be introduced between the durable delete and
            // this point, or the guard would reopen.
            this.disposeSession(session);

            // D4: same order as inline (close, then remove), because the worker's `remove` also
            // drops its cached handle - and in worker mode the coordinator may never have held one
            // at all, so the queue op is issued by session id, not by handle.
            //
            // F7 CONTAINMENT — the THIRD branch is the case that used to leak: it did not exist, so
            // a session with no journal object was simply left on disk. A session that never ran a
            // turn has NO `HarnessJournal` instance (`attachJournal` creates one lazily, only when
            // something is appended), so `journal?.remove()` was a no-op and the session's own
            // DIRECTORY survived its DELETE. Before F7 that directory could only ever hold
            // `events.jsonl` (which the journaled branch removes anyway) or nothing; the `download`
            // tool gave it real bytes to leave behind — `<root>/harness/sessions/<id>/downloads/`
            // after a conversation that created a session, downloaded something, and was deleted
            // without a model turn. The manual
            // `POST /sessions/{id}/tools/download/executions` door is exactly that shape, and it is
            // the door this feature is for.
            //
            // Worker IO mode already answers this correctly: its `journal.remove` op opens a journal
            // BY ID when the coordinator never held a handle and deletes the whole session directory
            // (./workers/io-worker-loop.ts:265-281 — "journal.remove() deletes it wholesale"). The
            // third branch is that parity, inline, through the SAME primitive.
            if (this.io !== undefined) this.io.queueJournalRemove(id);
            else if (journal !== undefined) journal.remove();
            else this.eraseSessionDirectory(id);

            return true;
        } finally {
            // Clear LAST, after rollback or after teardown. `finally` also covers an unexpected
            // throw from teardown: the session is already out of the live map at that point, so
            // keeping an invisible marker forever would make the harness permanently undeletable.
            this.pendingSessionRemovals.delete(id);
        }
    }

    dispose(): void {
        // Idempotent: once the store is closing/closed the map is empty and the
        // graceful document is already on disk, so a second call must not save.
        if (this.shuttingDown) return;

        // 1. Commit BEFORE the guard is raised: disposeSession drops the accepted
        //    backlog (appropriate for remove(), not for a graceful shutdown), so
        //    saving first is what preserves queued prompts and the active turn as
        //    an interrupted record. This is the ONLY write dispose() performs.
        this.persistBestEffort();

        // 2. Close the store to further saves BEFORE aborting anything (P1-B).
        //    The abort below settles asynchronously, so the aborted run's sink
        //    (~sink persistBestEffort) and its post-finally save would otherwise
        //    serialize `sessions: []` over the document just written and destroy
        //    the database (repro: Temp/T10/probe-dispose.ts).
        this.closing = true;

        // 3. Tear down: abort active runs, discard accepted work, end watchers.
        //    Nothing here waits for an uncooperative harness; the guards above
        //    make its late continuations harmless.
        for (const session of this.sessions.values()) {
            this.disposeSession(session);
        }

        this.sessions.clear();
        this.closed = true;

        // T5: the workers go last, after the document is on disk. Termination is async and a
        // shutdown must not wait on an uncooperative lane, so this is fire-and-forget - and
        // every lane's epoch was already retired by disposeSession above, which is what makes
        // a late frame from a dying worker harmless rather than merely unlikely.
        void this.host?.close('store disposed').catch(() => undefined);

        // D4: the IO queue goes last as well, after the graceful document has been queued.
        // `close()` flushes the coalesced slot and drains every frame posted before its
        // `shutdown`, so the document dispose() just wrote is on disk before the thread stops,
        // and `drainIo` reports any write that did not make it.
        //
        // It is fire-and-forget HERE for the same reason the lane close is: `dispose()` is
        // synchronous by contract. It is still safe - a live Worker keeps the process alive
        // until it is terminated, so the drain cannot be truncated by an exit - and a host that
        // must not proceed before the disk is settled awaits `drainIo()` itself (./start.ts's
        // close path, and the worker-mode tests). Same cached promise either way.
        void this.drainIo('store disposed').catch(() => undefined);
    }

    // Shared teardown for remove()/dispose(): stop execution, drop accepted work,
    // release every waiter, and end every watcher. Idempotent: a second call finds
    // empty collections.
    private disposeSession(session: Session): void {
        // T5: a session that goes away takes its lane workers with it. The epochs are retired
        // FIRST (inside closeSession), so a frame from a worker that has not stopped yet
        // cannot move state that is on its way out, and the authority for this id is rebuilt
        // if the same id is ever restored again.
        this.host?.closeSession(session.id, 'session disposed');
        this.authorities.delete(session.id);
        this.memoryKeys.delete(session.id);

        // Set BEFORE aborting: the aborted run's terminal publish is then
        // suppressed (the session no longer exists for any client).
        session.disposed = true;

        // T25: no trailing checkpoint for a session that no longer exists — the write would
        // rebuild the whole document to say "this session is gone", which remove()/dispose()
        // have already committed strictly.
        this.clearCheckpointTimer(session);

        // N4: no owner question can be answered for a removed/gone session. Reject
        // the runtime's await before the abort so teardown never leaves a pending
        // promise (and its abort listener) behind.
        this.expireActions(session, ACTION_SESSION_GONE_MESSAGE);

        // Detach the sink with the session. A provider that ignores its abort
        // signal can still yield progress frames; with no sink they are dropped
        // instead of being recorded into a turn nobody will ever read (and asking
        // for a save the store now refuses anyway).
        session.sink = undefined;

        if (session.status === 'running') {
            session.cancelled = true;
            session.controller?.abort();
        }

        // R1-R6: every live lane is aborted too. Each lane's recorder is detached
        // (its sink would otherwise keep recording into a turn nobody reads), and
        // the request to stop is recorded so the terminal frame cannot claim a
        // plain failure.
        for (const lane of session.lanes.values()) {
            lane.sink = undefined;
            lane.stopRequested = true;
            lane.controller?.abort();
        }

        // Discard pending work instead of running it, but release any enqueue()
        // completion so a caller awaiting `settled` does not hang.
        for (const turn of session.queue.splice(0)) {
            this.settle(turn, session);
        }

        for (const lane of session.lanes.values()) {
            for (const turn of lane.queue.splice(0)) this.settle(turn, session);
        }

        // The ACTIVE turn (never in `queue`) is released here too: this session can
        // no longer publish a terminal state, so its logical work is over now
        // rather than whenever — or whether — the harness finally settles. Any
        // later settle() for the same turn is a no-op (the map lookup fails).
        const settlers = [...session.settlers.values()];
        session.settlers.clear();
        for (const resolve of settlers) resolve();

        const watchers = [...session.watchers];
        session.watchers.clear();

        for (const watcher of watchers) {
            try {
                watcher.close();
            } catch {
                // The stream is already gone; nothing to close.
            }
        }

        // R3: display observers end exactly like raw ones — the stream closes, and no
        // later frame is published for a disposed session.
        const viewWatchers = [...session.viewWatchers];
        session.viewWatchers.clear();

        for (const watcher of viewWatchers) {
            try {
                watcher.close();
            } catch {
                // Same rule: the stream is already gone.
            }
        }

        // R4: flush and release the append handle. The LOG ITSELF stays on disk — a
        // store shutdown must never discard durable steps — and only an explicit
        // session removal deletes it (see `remove`).
        //
        // D4: in worker mode the handle is the worker's, so this queues a `journal.close`
        // (fsync + release) instead of touching the fd from here. It is ordered ahead of every
        // later frame for this session, and `drainIo()`/`close()` fences the whole queue on the
        // way out, so nothing recorded before a dispose can be lost silently.
        const journal = session.journal;

        if (this.io === undefined) journal?.close();
        else this.io.queueJournalClose(session.id);

        session.journal = undefined;
        session.projections.clear();
        session.blockCache.clear();

        // Wake a pump parked on the gate (it will see `disposed` and exit) and any
        // waitForIdle()/reference waiter.
        this.releaseBusy(session);
        this.releaseDrain(session);
        this.releaseTurnWaiters(session);

        // T1.6 — a session going away is the harness's teardown point. `dispose()` is
        // idempotent and never aborts, so the runs the aborts above just cancelled still
        // get their terminal hooks: `harness.dispose` is emitted by the LAST run to
        // settle (the harness owns that ordering), which is exactly the guarantee the
        // handle documents rather than something the server may guess at.
        //
        // Read as `Partial<Harness>` and called optionally because `session.harness` is
        // the harness a session OWNS, and some fixtures hand the store a partial one
        // (the same defensive read `threadsSupported`/`agentModels` already use elsewhere
        // in this file, e.g. `session.harness as Partial<Harness>`). A real session always
        // carries the full handle, so `dispose` is present; the `?.` is what keeps a
        // reduced fixture from turning a teardown into a TypeError.
        try {
            (session.harness as Partial<Harness>).dispose?.();
        } catch {
            // Nothing to do: the session is gone, and every later frame is suppressed.
            // The bus already swallows a throwing dispose handler (plugin/hooks.ts
            // rule 2), so nothing a plugin does can land here.
        }
    }
}
