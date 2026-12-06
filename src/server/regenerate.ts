// Server-side helpers for `POST .../threads/{thread_id}/regenerate` (W1).
//
// The route streams a coordinator-side preview generation and then replaces ONE raw
// transcript entry in place. Three pieces of that are pure and belong beside each other
// so the route stays a wiring job and each rule is testable without a provider:
//
//   1. `projectRegeneratePrefix` — the provider-facing context. It is deliberately
//      NARROWER than the harness's own `projectTranscript` (src/engine/harness.ts):
//      the harness projects a complete run history, while a regeneration only ever
//      sends the literal transcript prefix BEFORE the target. What it MUST share with
//      that projection is tool pairing: an emitted assistant `toolCalls[]` entry left
//      unanswered is provider-invalid, so a withheld result gets the harness's
//      `withheld` placeholder and a call with no result gets its `pending` placeholder
//      (the two shapes at src/engine/harness.ts:12222-12238 and 12262-12278).
//      Cross-reference: `withIncluded` / `withoutWithheldReasoning` in
//      src/engine/core/agent.ts own the same flag-stripping rules for a full history;
//      this module applies the fixed subset described on the route.
//
//   2. `regenerateReplacementOf` — the one transcript entry written back. Identity is
//      the target's: `messageId`, `included: false` and `reasoningIncluded: false` are
//      copied, never re-minted. Everything else (content, reasoning) is the new answer;
//      `toolCalls` are deliberately absent because the route refuses a target that had
//      any (regenerating a tool-calling turn alone would break call/result pairing and
//      this operation never executes tools).
//
//   3. `regenerateErrorOf` — the one place an engine/provider failure becomes the
//      `error` payload of a stream frame. The response status is already 200 by then,
//      so this must never throw. It does NOT redact arbitrary text: `toErrorInfo`
//      (src/engine/util/errors.ts) is only a total formatter, and it relays the message
//      the error carries. Provider diagnostics arrive already redacted by the transport
//      that produced them; a message no transport built is reported verbatim.
//
// Cross-references:
//   - src/server/api.ts `postThreadRegenerate` — validation before streaming, the
//     history-free `createThreadAgent()` preview +
//     `Agent.turn({ transcript, tools: [], signal })` generation, and the frame emitter.
//   - src/server/sessions.ts `replaceThreadTranscriptEntry` — the three-guard
//     (revision / in-memory generation / canonical digest), single-entry write that
//     reuses `updateThreadTranscript`.
//   - src/harness-server.swagger.yaml `RegenerateStreamFrame` /
//     `RegenerateThreadMessageRequest` — the generated wire vocabulary imported below.

import type { HarnessAssistantMessage, HarnessMessage, HarnessToolCall } from '../engine/harness';
import type { RegenerateStreamFrame } from '../engine/shared/harness-api';
import { toErrorInfo } from '../engine/util';

/** The narrow error payload carried by a `RegenerateStreamFrame` of type `error`. */
export type RegenerateErrorPayload = Extract<RegenerateStreamFrame, { type: 'error' }>['error'];

// The harness's own request-only placeholder CONTRACT (src/engine/harness.ts
// `projectTranscript`): an emitted `tool_calls[]` entry must be answered by exactly one
// tool entry, or a strict provider rejects the request. The two notes are copied byte for
// byte from that projector so a regenerated request and a normal run describe the same
// unfinished/withheld call the same way.
const WITHHELD_TOOL_NOTE =
    'The result of this tool call is withheld from your context, so its content is not available to you. The call already finished; do not re-run it just because the answer is missing.';
const PENDING_TOOL_NOTE = 'This tool call has not produced a result yet.';

/** One request-only tool response standing in for a result the transcript withholds. */
const withheldToolPlaceholder = (call: HarnessToolCall): Extract<HarnessMessage, { role: 'tool' }> => ({
    role: 'tool',
    toolCallId: call.id,
    name: call.name,
    content: JSON.stringify({
        status: 'withheld',
        callId: call.id,
        name: call.name,
        note: WITHHELD_TOOL_NOTE
    })
});

/** One request-only tool response standing in for a call that has no committed result. */
const pendingToolPlaceholder = (call: HarnessToolCall): Extract<HarnessMessage, { role: 'tool' }> => ({
    role: 'tool',
    toolCallId: call.id,
    name: call.name,
    content: JSON.stringify({
        status: 'pending',
        callId: call.id,
        name: call.name,
        note: PENDING_TOOL_NOTE
    })
});

/** The provider shape of one INCLUDED tool entry (outcome/inclusion/address stripped). */
const toolWireEntry = (message: Extract<HarnessMessage, { role: 'tool' }>): Extract<HarnessMessage, { role: 'tool' }> => {
    const { included: _included, messageId: _messageId, outcome: _outcome, attachments, content, toolCallId, name } =
        message;

    return {
        role: 'tool',
        content,
        toolCallId,
        name,
        ...(attachments === undefined ? {} : { attachments })
    };
};

/**
 * Project the transcript PREFIX (everything before the target) into the request transcript
 * the preview agent is given.
 *
 * The rules are the fixed wire contract for this operation:
 *   - an entry flagged `included === false` is withheld entirely (it is not context, and
 *     the target/later-turn exclusion is expressed by simply not passing those entries);
 *   - `included`, `messageId` and `reasoningIncluded` are canonical storage/address fields
 *     and NEVER travel to a provider, exactly as `withIncluded` strips them for a normal run;
 *   - an assistant entry with `reasoningIncluded === false` is still SENT (same position,
 *     same content, same tool calls) but its `reasoning` key is omitted — the absence of
 *     the text is the provider-side signal (`withoutWithheldReasoning` owns the same rule);
 *   - a tool entry carries only its wire fields (`content`, `toolCallId`, `name`) plus any
 *     recorded media attachments; `outcome` is a server-side classification the provider
 *     never reads, so it is dropped;
 *   - user attachments are kept verbatim; the canonical transcript has already validated
 *     them, and the provider request only reads the bytes, so the array is shared rather
 *     than copied (the same shallow-copy policy `withIncluded` uses for a normal run);
 *   - TOOL PAIRING is preserved request-only. After an emitted assistant entry with
 *     `toolCalls`, every call is followed by exactly one tool entry: its real INCLUDED
 *     result when the prefix holds one (attachments kept), the harness's `withheld`
 *     placeholder when the result exists but is `included: false`, or its `pending`
 *     placeholder when the prefix holds no result at all. A real result is emitted once,
 *     never duplicated beside its call, and an included tool entry with no answering
 *     call keeps its own position (the harness projection's ownerless-result rule).
 *
 * The function never mutates its input and always returns detached ENTRY objects. It
 * refuses nothing: pairing is repaired structurally, and the route separately refuses a
 * TARGET with tool calls (regenerating half a call/result pair is a different hazard).
 */
export const projectRegeneratePrefix = (prefix: readonly HarnessMessage[]): HarnessMessage[] => {
    const projected: HarnessMessage[] = [];

    // One pass over the CANONICAL prefix, before emitting anything, classifies every tool
    // result by its answering call id:
    //   - an excluded result means "the call finished and its answer is withheld" (the
    //     harness's `withheldResultCallIds` rule, src/engine/harness.ts:12169-12175);
    //   - an included result is a real answer, remembered by position so an assistant entry
    //     can emit it directly after its call and the main loop can skip it later.
    // A result that appears BEFORE its call is not paired: the harness projects forward
    // history, and emitting it out of order would rewrite the transcript.
    const withheldCallIds = new Set<string>();
    const resultIndexByCallId = new Map<string, number>();

    for (let index = 0; index < prefix.length; index += 1) {
        const message = prefix[index];

        if (message.role !== 'tool') continue;

        if (message.included === false) {
            withheldCallIds.add(message.toolCallId);
            continue;
        }

        // FIRST included result wins; a duplicate answer to one call is already
        // transcript-invalid, and the loop below must not emit one twice.
        if (!resultIndexByCallId.has(message.toolCallId)) {
            resultIndexByCallId.set(message.toolCallId, index);
        }
    }

    // Included tool entries already emitted beside their answering assistant call. They
    // are skipped in the main loop so the same result never appears twice.
    const consumedResults = new Set<number>();

    for (let index = 0; index < prefix.length; index += 1) {
        const message = prefix[index];

        // The per-entry inclusion verdict is the only exclusion rule. Nothing cascades:
        // a withheld entry skips only itself, matching the harness projection's rule.
        if (message.included === false) continue;

        if (message.role === 'assistant') {
            // Destructure the canonical-only fields away; the three that remain are the
            // complete provider shape for an assistant entry.
            const { included: _included, messageId: _messageId, reasoningIncluded, reasoning, content, toolCalls } =
                message;

            projected.push({
                role: 'assistant',
                content,
                // Present ONLY when the turn requested tools; an empty array was never
                // stored, so `undefined` is the honest shape.
                ...(toolCalls === undefined ? {} : { toolCalls }),
                // A withheld-thinking entry still travels, just without the text.
                ...(reasoning === undefined || reasoningIncluded === false ? {} : { reasoning })
            });

            // Answer every emitted call exactly once, in call order, exactly like the
            // harness projector does. `tools: []` means this operation never RUNS one; the
            // entries below are context-only.
            if (toolCalls !== undefined && toolCalls.length > 0) {
                for (const call of toolCalls) {
                    const found = resultIndexByCallId.get(call.id);

                    if (found !== undefined && found > index) {
                        consumedResults.add(found);
                        projected.push(toolWireEntry(prefix[found] as Extract<HarnessMessage, { role: 'tool' }>));
                        continue;
                    }

                    projected.push(
                        withheldCallIds.has(call.id) ? withheldToolPlaceholder(call) : pendingToolPlaceholder(call)
                    );
                }
            }

            continue;
        }

        if (message.role === 'tool') {
            // A result already emitted beside its answering assistant call is not emitted
            // again here. An included result with no answering call keeps its own position
            // (the harness projection's ownerless-result rule, src/engine/harness.ts).
            if (consumedResults.has(index)) continue;

            projected.push(toolWireEntry(message));

            continue;
        }

        if (message.role === 'user') {
            const { included: _included, messageId: _messageId, attachments, content } = message;

            projected.push({
                role: 'user',
                content,
                ...(attachments === undefined ? {} : { attachments })
            });

            continue;
        }

        // `system` is the only remaining variant: role + content, nothing canonical.
        projected.push({ role: 'system', content: message.content });
    }

    return projected;
};

/**
 * Build the single transcript entry a successful generation writes back.
 *
 * The target is the canonical assistant entry addressed before generation; the answer is
 * the `done.message` the preview `Agent.turn` produced. The replacement preserves:
 *   - `messageId` — the block's stable address, so every client that was showing it keeps
 *     the same identity after the text changes (an edit, not a delete + insert);
 *   - `included: false` — an excluded block stays excluded after regeneration;
 *   - `reasoningIncluded: false` — the new thinking text is stored but still withheld from
 *     later provider requests.
 *
 * It deliberately drops the old `toolCalls`: the route required the target to have none.
 * `reasoning` is stored only when the model actually produced text, matching the canonical
 * commit shape in src/engine/core/agent.ts (empty reasoning is omitted, never stored as "").
 */
export const regenerateReplacementOf = (
    target: Extract<HarnessMessage, { role: 'assistant' }>,
    answer: Pick<HarnessAssistantMessage, 'content' | 'reasoning'>
): Extract<HarnessMessage, { role: 'assistant' }> => ({
    role: 'assistant',
    content: answer.content,
    ...(answer.reasoning.length === 0 ? {} : { reasoning: answer.reasoning }),
    // The storage rule is "only `false` is stored"; copying the target's exact `false`
    // preserves the two independent exclusion axes without inventing a `true` key.
    ...(target.included === false ? { included: false } : {}),
    ...(target.reasoningIncluded === false ? { reasoningIncluded: false } : {}),
    ...(target.messageId === undefined ? {} : { messageId: target.messageId })
});

// Error classes that mean "the provider itself failed". The route reports ONE stable
// machine name for that family (`provider-failed`), because a transcript client retries
// or surfaces the failure the same way whatever the transport called it; the original
// sentence still explains the exact cause. `context-overflow` is kept separate because
// the caller's remedy is different (shorten the context, do not retry the same bytes).
const PROVIDER_FAILURE_CODES = new Set([
    'provider-timeout',
    'provider-connection',
    'provider-rejected',
    'provider-aborted',
    'provider-transit'
]);

/**
 * Map any thrown value to the terminal `error` payload of a regenerate stream.
 *
 * The frames are already flowing, so this function MUST be total: it never throws and
 * always returns a printable `{ message }`. `fallbackCode` is the route's own machine
 * name for a class the store reports (`transcript-conflict`, `thread-running`,
 * `transcript-unsupported`) — the store's `SessionError` is not a `HarnessError`, so
 * `toErrorInfo` cannot read its status/code. A caller that passes no fallback gets the
 * engine's own code when there is one, and a codeless payload otherwise (the historical
 * error-frame shape).
 *
 * Cross-reference: src/engine/util/errors.ts `toErrorInfo` / `errorCodeOf`; the provider
 * class names are the closed vocabulary documented on `HarnessProviderAttemptDiagnostics`
 * (src/engine/types/index.ts).
 */
export const regenerateErrorOf = (error: unknown, fallbackCode?: string): RegenerateErrorPayload => {
    const info = toErrorInfo(error);

    if (info.code === 'context-overflow') {
        return { message: info.message, code: 'context-overflow' };
    }

    if (info.code !== undefined && PROVIDER_FAILURE_CODES.has(info.code)) {
        return { message: info.message, code: 'provider-failed' };
    }

    const code = fallbackCode ?? info.code;

    return code === undefined ? { message: info.message } : { message: info.message, code };
};
