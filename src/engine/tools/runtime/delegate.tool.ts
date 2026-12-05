// delegate — standalone source entry for one-level bounded delegation.
//
// The target list is per-caller (it is the CALLER'S rank that decides who is a
// legal target), so the kernel registration supplies the exact description/schema
// while this entry owns the execution contract. The runtime operation enforces the
// caller's RANK against the target's and invokes the invocation-bound `context.run`,
// never a captured child implementation.
//
// Metadata is a pure literal (T19 / R9)
// -------------------------------------
// `metadata` below is a literal object with no computation, no interpolation and
// no call. That is what lets the startup metadata reader
// (../../core/tool-scan.ts) extract it from the file's TypeScript AST without
// evaluating the module. The dynamic, allowlist-aware form lives in
// `agentDelegateMetadata(targets)` (the parameter is the CALLER'S legal target set, derived
// from its rank), which the harness calls at registration time
// to override description/schema; its no-targets branch is derived FROM the
// literal, so the two cannot drift (pinned by core/metadata.ownership.test.ts).
//
// The two new literals are annotated `as const` rather than with the
// ToolMetadata/ToolRegistration types: a runtime entry must keep
// `dependencies: []` (scripts/check-package-tools.mjs), and only the `core` /
// `tools/catalogue` specifiers resolve LIVE — a leaf type import would be captured
// as a local dependency. The shape is enforced at read time by
// core/tool-scan.ts.
//
// T28 RESULT CONTRACT (why the description is long)
// -------------------------------------------------
// The result is no longer `{ agent, content }`. It carries the SAME identity
// agentManage/agentResult report (`invocationId`, `threadId`, `status`,
// `durationMs`), pages `content` with `maxChars`/`truncated`/`nextOffset`, and
// returns a cancelled/failed child as a STRUCTURED result with `partialContent`
// and `cancelledAtMessage` instead of an empty record. The model reads the
// description, not this file, so the description states all three facts: a caller
// that assumes the old two-field shape would silently drop the identity and the
// continuation offset.
//
// DURABILITY OF THE PARTIAL (issue 0033, 2026-11-14): `partialContent` and
// `cancelledAtMessage` are not only fields of THIS envelope. They are written onto the
// child's terminal RECORD, which the snapshot projection carries (`src/types/index.ts`
// `HarnessAgentResultSnapshot`) and a server persists verbatim in its `core`, so the same
// partial is still readable by `invocationId` after a save/restart/reload. Before that,
// an unfinished child's answer lived only in the running process: the caller had been
// shown it, and the durable ledger answered the same id with an empty `content`.
//
// B2 (2026-11-13, corrected in the same review wave): the identity is OBSERVED, never
// invented, so it is CONDITIONAL. `src/harness.ts:4353-4363` omits `invocationId`,
// `threadId` and `status` when the child's ledger record cannot be resolved — its
// record was purged with its thread (a `threadDelete`/cascade mid-run) or the bounded
// result ledger evicted it. The description used to list all four keys
// unconditionally, which promised an address a caller could not address; it now names
// the condition instead. The allowlist wording is duplicated verbatim in
// `core/metadata.ts`, so BOTH copies change together (core/metadata.ownership.test.ts
// compares the two projections).
//
// C4 (2026-11-14, independent review) — FOUR COPIES, TWO BYTE CHAINS. The `callCancelled`
// clause added to BOTH description forms (abandoning a live child with `toolCancel` still
// delivers the child's terminal envelope, and the `toolCancel` result stays an
// acknowledgement) travels down two chains that must each stay byte-identical:
//   - the NO-TARGETS literal (the catalogue row a host lists while no agent has a strictly
//     lower-ranked peer) -> regenerated into `core/tool-manifest.ts` by
//     `yarn tools:manifest` (pinned byte-identically by core/tool-discovery.test.ts) ->
//     hand-mirrored into the Rust row packages/typecrate/harness/src/tools/catalogue.rs;
//   - the ALLOWLIST template here -> hand-duplicated in `core/metadata.ts`
//     (pinned by core/metadata.ownership.test.ts).
// The clause therefore carries NO backticks: it also lives inside two template literals,
// where a backtick would need escaping, and one canonical sentence is easier to keep equal
// across four copies than two spellings of it.
//
// IT19 R1 (2026-11-15, issue 0036, closed)
// — THE ROLLBACK PROMISE IS GONE, in all four copies. The sentence this entry used to carry —
// "its tool calls and tool results are rolled back and never retained" — described a runtime
// that spliced a cancelled child's own turns out of its transcript. It no longer does: a
// thread-bound run keeps its whole tail (`runAgentCore`'s retention boundary in
// `../../harness.ts` — kept when `run.threadState !== undefined`, spliced only for a
// branch/ephemeral run), and the only thing written in is ONE synthesized `tool` result per
// unanswered call (`core/transcript-repair.ts`, `SYNTHESIZED_INTERRUPTED_TOOL_RESULT_TEXT`).
// So the description now states retention plus the placeholder, and promises nothing about the
// RESULT BODY of a call that was cut off — that body really is absent, which is the half that
// stays true. A branch run (a `threadFork` child) still rolls its own tail back, and
// `threadFork.tool.ts` says so; this entry's promise is about the child conversation a
// delegation mints, which is a thread.
//
// Beware the AST scanner when editing the literal: it must stay a plain literal, and a
// single-quoted string cannot contain an unescaped apostrophe.
//
// TIME POLICY (2026-11-09, docs/tasks/2026-11-09-thread-timeout-policy.md)
// ------------------------------------------------------------------------
// `timeoutMs` used to default to 300000 (5 minutes). The DEFAULT is now "no time
// limit" and `timeoutMs` is an optional, caller-set bound; the property description
// below says so, in the order the policy doc requires (unbounded default → optional
// bound → the structured `cancelled` envelope on expiry → `toolCancel` as the
// recovery for a stuck child → the child's TOOLS keep their own clocks).
// Two constraints keep that text exactly where it is:
//   - it must stay a plain literal holding number LITERALS, because the startup
//     scanner reads this object out of the AST and scripts/check-package-tools.mjs
//     requires `dependencies: []` for this entry — so it cannot import
//     `DELEGATE_TIMEOUT_MS` from ../core;
//   - src/core/metadata.ownership.test.ts pins the inlined ceiling against the
//     canonical constants, which is the fix for that duplication.
// The schema `maximum` bounds a MODEL argument only; `runtime.delegate` (the host
// path) is not schema-validated and may pass any finite bound.
//
// TURNS POLICY (2026-11-13, finding C1 + the `maxTurns` addition)
// ---------------------------------------------------------------
// `maxTurns` is a second OPTIONAL, caller-set bound next to `timeoutMs`: a count of
// MODEL REQUESTS instead of a wall clock. It is deliberately not a "tool rounds"
// count (stress report #7, 2026-11-14): the gate is `run.iteration >= turnLimit`
// checked BEFORE the increment — see the `turnLimit` computation in `runAgentCore`
// (src/harness.ts), referenced by symbol because the line number drifts — so
// `maxTurns: N` permits exactly N model requests and the child's ANSWER must be one
// of them; N allows at most N-1 tool rounds. Omitting it is the default and
// means "the harness-wide limit" (`maxIterations`, itself unarmed unless a host
// names one), so this argument can only LOWER what one child may do. Its ceiling
// equals `DELEGATE_MAX_TURNS_MAX` in core/agent-limits.ts, restated here as the
// literal `64` for the same zero-captured-dependency reason as the timeout ceiling
// (which equals `MODEL_TIMEOUT_MAX_MS`), and the pin step asserts the equality.
//
// The other half of C1 is pure prose: the envelope has always carried `threadId`,
// and it is the HANDLE for follow-up work (threadSend / threadRead on the child
// conversation, threadDelete to release it). Nothing in the schema says so, so both
// description forms below do — a model only ever reads the description.
import type { CoreToolMetadata } from '../../core';
import type { ToolContext } from '../../types';

export const AGENT_DELEGATE_NAME = 'delegate';

// The canonical, AST-extractable declaration. Deliberately literal (see header).
// This is the NO-TARGETS catalogue form: a host that lists the capability
// before any session exists sees this description and a free-form agent name. The same
// shape is what a session whose roster has no strictly lower-ranked peer keeps, because
// `agentDelegateMetadata([])` returns exactly this literal (see the factory below).
//
// T28: the literal carries the FULL argument surface (every property except the
// allowlist enum). The allowlist form below is derived from it, so a new delegate
// argument is declared ONCE and both forms — the catalogue row and the live
// declaration — advertise it. The previous split (a two-property literal plus a
// hand-retyped allowlist schema) meant every added argument had to be written twice
// and the catalogue silently advertised a smaller surface than the runtime.
export const metadata = {
    name: AGENT_DELEGATE_NAME,
    // issue 0032 (2026-11-26, AC7) — the unfinished-child sentence now NAMES `toolActivity` and its
    // bound, because a field a caller cannot discover is a field it will not ask for. The wording
    // states the cap (up to 8 names), what `truncated` does and does not mean, and the leak
    // boundary (counts and names, never bodies). This entry is `visibility: 'core'`, so its
    // description is never scored by discovery (`./core/discovery.ts` ranks only `searchable`
    // rows and scores a declared tool by NAME and tags only) — the pinned fragments in
    // src/harness.metadata.test.ts are the constraint here, not ranking drift.
    description:
        'Delegate a self-contained task to a lower-ranked agent and return its answer. Delegation follows the harness RANK model: you may delegate only to an agent ranked strictly below you (a Rank A agent may delegate to Rank B and below), a same-rank or a higher-rank target is refused with an error naming your rank and the legal targets, and a harness registers this tool only while at least one of its agents has a lower-ranked peer - a session whose harness has none answers 404. EACH delegation starts a NEW conversation with that agent: the child sees neither this conversation nor an earlier child\'s - unless the call comes from the host rather than one of your conversations, and then the child re-enters that agent\'s default conversation (`agent:<name>`), where it may remember what it answered for you before - so the brief must carry everything it needs. The envelope names two HANDLES: `threadId` is the conversation the child ran in, so a follow-up goes through threadSend (another message into it) or threadRead (its transcript), and `invocationId` is what agentResult pages by; a finished child stays addressable until it is released with threadDelete. `maxChars` pages the answer (default 8000) - when the page is truncated, continue with agentResult by that `invocationId` and pass `limit`, whose own default is 4000, to keep your page size. `timeoutMs` optionally bounds the child\'s wall clock (omit it for no limit), and `maxTurns` optionally caps how many model REQUESTS the child may make at 1-64 (its answer must be one of them, so N allows at most N-1 tool rounds; omit it for the harness-wide limit). A child that did not finish keeps its error plus the last assistant TEXT it committed as `partialContent` - the run keeps every turn it committed and its transcript stays readable with threadRead, where only a tool call left without an answer is recorded as interrupted - and `cancelledAtMessage`, which counts committed messages rather than measuring progress. A stopped child also reports `toolActivity` whenever it registered any tool call: how many calls it made, how many reached an outcome, and the up-to-8 most-called names with their counts ordered by count (name breaking ties), where `truncated: true` says that cap closed the name list - not that the run ended there. Counts and names only: no call arguments, no result bodies, and the key is ABSENT for a child that never got as far as registering a call, so "did nothing" and "reported nothing" stay different. Abandoning a live child with toolCancel does not discard its outcome: the tool message of that call carries the same envelope, built from the child\'s terminal record - status, any partialContent/cancelledAtMessage/toolActivity - plus callCancelled: true, which marks that you released the call while the child\'s result stayed readable. The toolCancel result itself is an acknowledgement, not the delegation\'s answer. A threadFork branch may not delegate from inside its run - a child of a branch is a conversation in the family the branch was forked away from - unless the threadFork that created the branch passed allowFamilyWrites: true.',
    tags: ['agents', 'delegate', 'delegation', 'rank', 'team'],
    visibility: 'core',
    parameters: {
        type: 'object',
        properties: {
            agent: {
                type: 'string',
                description: 'Agent name, one of the lower-ranked agents this harness resolved for your rank.'
            },
            input: { type: 'string', description: 'The full brief the child agent should act on.' },
            maxChars: {
                type: 'integer',
                minimum: 1,
                maximum: 8000,
                // issue 0026 (2026-12-05): `maximum` IS `AGENT_RESULT_PAGE_MAX_CHARS`
                // (../../core/agent-limits.ts). It stays a LITERAL for the same zero-captured-
                // dependency reason as the timeout ceiling above (the AST scanner reads it without
                // evaluating the module), and the three-way pin in
                // ../../core/metadata.ownership.test.ts compares this number, the description
                // below, and the "(default 8000)" prose in both tool descriptions against that
                // constant. That pin is also what covers the generated manifest and the
                // hand-mirrored Rust row. Do not "solve" the duplication with an import.
                description:
                    'Page size in characters for the returned answer, 1-8000. Defaults to 8000; a longer answer reports truncated and nextOffset.'
            },
            requireClarification: {
                type: 'boolean',
                description:
                    'When true, refuse the delegation BEFORE the child runs if the brief names no concrete target (file, symbol, URL, or id) or no acceptance criterion. Use it for a write-capable child so an under-specified brief cannot spend a run mutating the workspace.'
            },
            // B3 (2026-11-26) — PROSE ONLY, no schema and no behaviour change: the `minimum: 1`
            // floor stays, because the package's own suites pass sub-second bounds on purpose
            // (`harness.delegation.test.ts` and `harness.fork.test.ts` use `timeoutMs: 30`, plugin
            // tests use 1-5 ms), so a higher floor would break tests rather than models. The
            // appended sentence is an ADVISORY and it is deliberately LAST: the policy order in the
            // TIME POLICY block above (unbounded default -> optional bound -> `cancelled` envelope
            // -> `toolCancel` recovery -> the child's own tool clocks) must stay untouched, and the
            // caller-facing cost note belongs after it. Owner decision recorded with the fix: a
            // timeout-cancelled child keeps its thread and the CALLER releases it with `threadDelete`
            // (no auto-release), which is why the sentence names threadDelete instead of promising
            // cleanup. The clause travels the four-copy chain (here -> core/tool-manifest.ts via
            // `yarn tools:manifest` -> the Rust row at packages/typecrate/harness/src/tools/
            // catalogue.rs, hand-mirrored; and into the allowlist form in core/metadata.ts, which
            // COPIES this property object rather than restating it), so it stays apostrophe-free and
            // backtick-free — pinned by core/metadata.ownership.test.ts.
            timeoutMs: {
                type: 'integer',
                minimum: 1,
                maximum: 3600000,
                description:
                    'Optional wall-clock bound for the child run, in integer milliseconds (1-3600000). OMIT IT FOR NO TIME LIMIT, which is the default: the child runs until it gives its own final answer, and nothing external ends it on a clock. Set a value only when you believe a limit is warranted; the 1-3600000 range bounds what you may ask for, never the absence of a bound. On expiry the child is stopped and the result reports status "cancelled" with its partialContent and cancelledAtMessage, exactly as for any other unfinished child. A child that is still running is abandoned with toolCancel using the callId from its pending placeholder. The tools the child calls carry their own time bounds, which is what keeps an unbounded child from hanging on I/O. A bound below roughly 1000 ms will almost always cancel the child before it can answer, and that cancellation still mints a child conversation and still costs a provider request, so the cancelled child leaves you a thread to release with threadDelete: omit the bound rather than setting a tiny one.'
            },
            // A COUNT bound next to the clock bound: 1-64 MODEL REQUESTS. The answer
            // must be one of them, so N buys at most N-1 tool rounds (see the TURNS
            // POLICY block above).
            // Omitted means the harness-wide `maxIterations` limit, which a host owns
            // and a model cannot raise. Hitting the cap means the child never
            // answered, so the result is the unfinished-run envelope (status
            // "failed"/"cancelled" with partialContent), never a truncated answer
            // presented as one.
            maxTurns: {
                type: 'integer',
                minimum: 1,
                maximum: 64,
                description:
                    'Optional cap on how many model REQUESTS the child run may make, 1-64. The cap counts model requests, not tool rounds: the child\'s answer has to land inside it, so N allows at most N-1 tool rounds and 1 only suits a child that answers with no tool call at all. OMIT IT to use the harness-wide limit for this session, which is what normally applies; set it to keep a quick lookup cheap or to bound a long research run. A child that runs out of turns has not answered, so its result is reported like any other unfinished run - its status plus the partialContent it had produced - instead of a final answer it never gave.'
            },
            scope: {
                type: 'object',
                description:
                    'Restrict what the child may do. `tools` is an allowlist of wire names: the child neither sees nor can call anything outside it, so a planning or review delegation can be read-only by construction instead of by instruction. One door is never restricted BY THE SCOPE: toolRequest stays available to a scoped child so it can report what it is missing instead of looping - unless the user of this conversation has switched toolRequest off, which is a session switch and applies to every child. Omit for the historical unrestricted child.',
                properties: {
                    tools: {
                        type: 'array',
                        items: { type: 'string' },
                        // F9 (2026-11-25) — one added clause advertising F8's diagnostic. F8 made
                        // an unresolvable name VISIBLE (`HarnessDelegationResult.notes`,
                        // ../../types/index.ts; the exact sentences are pinned in
                        // ../../harness.delegate-diagnostics.test.ts:166-168) without changing the
                        // grant, so until now a misspelling was a silent narrowing the caller could
                        // only read as a missing capability. Wording only, and it belongs HERE (the
                        // `scope.tools` property) rather than in the tool description: a property
                        // description never reaches the discovery scorer, which charges NAME and
                        // DESCRIPTION substrings (../../core/discovery.ts:128-141) — the trap that
                        // cost F2 time when the bare word `delegate` went into `agentResult`'s
                        // description and moved its capability-tag answers.
                        description:
                            'Wire names the child may use (e.g. ["read", "glob", "grep"] for a read-only review). An empty array declares no tools at all; toolRequest is still available to it as the discovery door, unless the user of this conversation has switched toolRequest off. A name this harness has no tool for grants nothing and is not an error - the envelope then carries a `notes` entry naming it, so a misspelling reaches you instead of only narrowing the child\'s toolbox.'
                    }
                },
                additionalProperties: false
            }
        },
        required: ['agent', 'input'],
        additionalProperties: false
    }
} as const;

// Harness registration policy (T19 / R9). A SEPARATE literal from `metadata`:
// these fields are not part of the Tool wire contract, and the discovery reader
// only ever READS them (never executes anything) to reproduce the historical
// registration order and conditional policy.
export const registration = {
    group: 'runtime',
    activation: 'delegation',
    // T2/R2: ASYNC, deliberately. A delegation is a whole child run, so the parent must
    // stay free (its own turn is not held by the child), a completion triggers its own
    // turn the moment the child answers, and `toolCancel` / the periodic heartbeat keep
    // working exactly as before. Grouping it would serialize the delegation model.
    //
    // WHAT THIS DECLARATION DOES NOT DECIDE ALONE (the reserved `async` switch, see
    // ../../core/tool.ts): the model may put `async: false` on a single `delegate` call to
    // wait for that child, or `async: true` to force the freedom below; and when a message
    // contains EXACTLY ONE async-resolving call, the harness refines this lone delegation to
    // 'sync', because the spawner is waiting on that one answer and a placeholder turn costs
    // it a request for nothing. Two delegates in one message — the actual fan-out this row
    // exists for — keep this declared policy untouched. The row stays 'async' for that
    // reason: the registration is the FAN-OUT default, and the manifest must keep saying so.
    mode: 'async',
    order: 120,
    answerExtraction: true,
    sessionBound: true,
    listed: true,
    alwaysDeclared: false
} as const;

// Delegation (R4). Capability-by-configuration: the harness registers delegate
// only while some agent of the roster has a strictly-lower-ranked peer, so this
// metadata has two honest forms:
//   - with delegable targets - the runtime declaration, whose `agent` enum is that
//     target set and whose description names it;
//   - without - the catalogue-only literal above (the server lists the capability
//     and a session with no lower-ranked peer answers a clear 404 when it is called).
//
// A fresh object is returned every call: the harness spreads it into a Tool and a
// caller may mutate that Tool, so the module-level literal is never handed out.
export const agentDelegateMetadata = (targets: readonly string[] = []): CoreToolMetadata => {
    const listed = [...targets];

    if (listed.length === 0) {
        return {
            name: metadata.name,
            description: metadata.description,
            tags: [...metadata.tags],
            visibility: 'core',
            parameters: JSON.parse(JSON.stringify(metadata.parameters)) as Record<string, unknown>
        };
    }

    return {
        name: AGENT_DELEGATE_NAME,
        // The allowlist wording is DUPLICATED verbatim in core/metadata.ts
        // `agentDelegateMetadata` (the manifest-backed projection the server
        // catalogue reads), because the two modules may not import each other. Keep
        // the two in step when this changes — core/metadata.ownership.test.ts
        // compares the two projections for equality.
        //
        // B5 (2026-11-26, delegate-defects work order) — PROSE ONLY, in BOTH allowlist copies. The
        // placeholder paragraph used to claim the two ids "are ABSENT when the child never started,
        // so a missing id means no run, not an unknown one". That is FALSE for the only shape that
        // really omits them: two `delegate` calls to the SAME agent in one assistant message
        // serialize behind one another, so the QUEUED sibling's child run has not begun and
        // `delegatedRecordOf` (../../harness.ts) has no record to project — yet that call DOES
        // become a run, and its terminal envelope carries a real `invocationId`/`threadId`. The two
        // causes the runtime comment named are both wrong routes, so neither stayed in the prose: a
        // pre-dispatch refusal settles as an ERROR result and never reaches a pending projection,
        // and `pruneInvocationRecords` skips a `running` child, so eviction cannot drop an
        // in-flight id. The sentence was replaced at the SAME length (-2 characters), because this
        // string is what a delegating roster's model pays for. The runtime is honest and unchanged:
        // minting an id for a run that has not started is the invented identity 0029 forbids. Pinned
        // by ../../harness.delegation.test.ts (`pending delegation placeholder` — started sibling
        // carries both keys, queued sibling carries neither, both settle with real ids) and by the
        // description pin in ../../core/metadata.ownership.test.ts.
        description: `Delegate a self-contained task to a lower-ranked agent and return its answer. Agents you may delegate to: ${listed.join(', ')}. You may delegate only to a strictly lower-ranked agent (a Rank A agent reaches Rank B and below); your own rank and every rank above it are refused, by an error that names your rank and the legal targets. That child does not see this conversation, and each delegation starts a NEW conversation with it, so it remembers no earlier one either - unless the call comes from the host rather than one of your conversations, and then the child re-enters that agent's default conversation (agent:<name>), where it may remember what it answered for you before: the brief must carry everything it needs. Delegation never widens upward: the targets above are the whole set for your rank, and a rank change is a harness reconfiguration, not a call. The result carries agent, content, contentLength, offset, limit, truncated, nextOffset and durationMs, and - when the run is identifiable - invocationId, threadId and status; a child whose ledger entry cannot be resolved (released with its thread, or aged out of the bounded result ledger) reports its answer with those three keys ABSENT rather than inventing an identity, and a run that did not complete adds error, plus the forensic fields it has: partialContent - only the LAST assistant TEXT that run committed; the run keeps every turn it committed and its transcript stays readable with threadRead, where only a tool call left without an answer is recorded as interrupted - and cancelledAtMessage, which counts the messages that run had committed and is not a measure of progress. threadId and invocationId are HANDLES, not bookkeeping: threadId is the conversation the child ran in, so post a follow-up message into it with threadSend and read its transcript with threadRead, while agentResult pages that answer by invocationId; a finished child thread stays addressable until it is released with threadDelete, which is also how a session frees a thread slot. content is ONE page of at most maxChars characters (default 8000): when truncated is true, read the rest with agentResult using invocationId and nextOffset as offset - and pass limit, because agentResult's own page is at most 8000 and DEFAULTS TO 4000, so following the cursor without it silently halves your page - or delegate again with a larger maxChars. A cancelled or failed child is reported as a structured result rather than an empty record: its error, plus partialContent whenever it had committed assistant text. That partial is one assistant message, so work the child did through tools is not recoverable from it, and cancelledAtMessage counts committed messages - durationMs is the field that scales with the work. A stopped child also reports toolActivity whenever it registered any tool call: how many calls it made, how many reached an outcome, and the up-to-8 most-called names with their counts ordered by count (the name breaking ties), where "truncated": true says that cap closed the name list rather than the run ending there; counts and names only, no call arguments and no result bodies, and the key is ABSENT for a child that never registered a call, so "did nothing" and "reported nothing" stay different. maxTurns caps how many model REQUESTS the child may make (1-64) when you want a deliberately short run; its answer must land inside the cap, so N leaves room for at most N-1 tool rounds and 1 only suits a child that answers with no tool call. Omit it and the harness-wide limit applies. DELIVERY: a delegation is background work, so the RESULT SHAPE is always the envelope above, but WHEN it arrives depends on the child. A child that finishes without real I/O has its result in the tool message of your next turn; a child that is still running leaves a { status: "pending", callId, name, invocationId, threadId, elapsedMs, note } placeholder there instead, and the real envelope arrives in a later turn (use toolCancel with that callId to abandon it). The two ids appear once the child has started: while it runs, agentResult pages it by invocationId and threadRead / threadSend address it by threadId. They are ABSENT while the call is still queued behind sibling delegations, which is not the same as never starting, so wait for the real envelope or abandon it with toolCancel on this callId. Never treat the placeholder as an answer, and never assume the envelope is missing just because the first turn showed a placeholder. Abandoning a live child with toolCancel does not discard its outcome: the tool message of that call carries the same envelope, built from the child's terminal record - status, any partialContent/cancelledAtMessage/toolActivity - plus callCancelled: true, which marks that you released the call while the child's result stayed readable. The toolCancel result itself is an acknowledgement, not the delegation's answer.`,
        tags: ['agents', 'delegate', 'delegation', 'rank', 'team'],
        visibility: 'core',
        parameters: {
            type: 'object',
            // T28: derived from the literal above, so the allowlist form advertises
            // exactly the same argument surface — only `agent` is replaced.
            properties: {
                ...(metadata.parameters.properties as Record<string, unknown>),
                agent: {
                    type: 'string',
                    enum: listed,
                    description: 'Agent name, one of the lower-ranked targets listed above.'
                }
            },
            required: [...metadata.parameters.required],
            additionalProperties: false
        }
    };
};

export const execute = (context: ToolContext) => {
    if (context.harness === undefined) {
        throw new Error('delegate requires the live harness reference.');
    }

    return context.harness.runtime.delegate(
        context.agent,
        (context.parameters ?? {}) as {
            agent?: string;
            input?: string;
            maxChars?: number;
            requireClarification?: boolean;
            timeoutMs?: number;
            maxTurns?: number;
            scope?: { tools?: readonly string[] };
        },
        context.run,
        context.runDepth,
        // The CALLING run's signal, so the runtime can tell a child cancellation
        // (a structured result) from a caller rollback (which must propagate).
        context.signal,
        // The CALLING tool call's id, so the runtime reports THIS child's identity
        // even while a sibling delegation to the same agent is in flight.
        context.callId,
        // The CALLING run's scope: a call id is unique only within one run.
        context.runScope
    );
};
