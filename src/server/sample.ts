// Server-side helpers for `POST /v1/harness/sessions/{session_id}/sample` (R4) and its
// streaming form `POST .../sample/stream`.
//
// WHAT THE ROUTE IS. `sample` answers ONE question without a side effect: "if this
// conversation had these extra entries appended, what would the assistant say next?"
// The request-only transcript is the thread's complete CURRENT committed history
// projected by the same rules a regeneration preview uses
// (./regenerate.ts `projectRegeneratePrefix`: inclusion flags, canonical-field
// stripping, tool pairing), plus the caller's `messages` appended VERBATIM.
// `SessionStore.previewTranscriptFor` then gets its ONE shaping chance (the chat
// preload seam the regenerate route also applies), and a history-free sibling brain
// answers with no tool loop.
//
// NO-WRITE INVARIANT. Nothing in this module addresses a transcript write, a turn, a
// display op, a journal row, an attachment, or a revision counter. The appended
// entries exist only in the array handed to `Agent.turn({ transcript })`, and the
// preview brain commits its answer to its own throwaway history. A client decides
// whether to accept the preview; this server never does.
//
// Cross-references:
//   - src/server/api.ts `postSessionSample` — body validation, source-state refusals,
//     the history-free preview brain, and the JSON response.
//   - src/server/regenerate.ts `projectRegeneratePrefix` — the shared projection rules
//     and the request-only withheld/pending tool placeholders.
//   - src/server/sessions.ts `previewTranscriptFor` — the store's shaper policy, which
//     prefers the built harness's shaper and falls back to the deployment's fail-clear
//     one (the regenerate path uses exactly the same read).
//   - src/harness-server.swagger.yaml `SampleThreadRequest` / `SampleThreadResponse` —
//     the generated wire vocabulary imported below.

import type { HarnessAssistantMessage, HarnessMessage } from '../engine/harness';
import type { SampleThreadAnswer, SampleThreadMessage } from '../engine/shared/harness-api';
import { toErrorInfo } from '../engine/util';
import { HttpError } from './api-errors';
import { projectRegeneratePrefix } from './regenerate';

/**
 * Validate the closed `messages` array of a `SampleThreadRequest`.
 *
 * The body's OBJECT shape (allowed top-level keys) is the route's job; this function
 * owns the nested array so no route reader has to know its rules. The rules are the
 * fixed request contract:
 *   - required and an array, but an EMPTY array is legal ("continue the history");
 *   - every entry is an OBJECT with EXACTLY `role` and `content` (unknown keys are
 *     refused, matching the contract's closed-object convention everywhere else);
 *   - `role` is `user` or `assistant` only — no `system`/`tool` escape hatch;
 *   - `content` is any string, including a blank one, and is copied VERBATIM.
 *
 * The returned entries are detached `{role, content}` values, so a later caller-side
 * mutation of the parsed body cannot rewrite a request that is about to be sent.
 */
export const sampleMessagesOf = (value: unknown): SampleThreadMessage[] => {
    if (!Array.isArray(value)) {
        throw new HttpError(400, 'A sample request requires a "messages" array.');
    }

    return value.map((entry: unknown, index: number) => {
        if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
            throw new HttpError(400, `"messages[${index}]" must be an object with "role" and "content".`);
        }

        // Per-entry closed object. The field path names the index so a dashboard can
        // point at the offending message, and the sentence repeats the allowed set.
        for (const key of Object.keys(entry)) {
            if (key !== 'role' && key !== 'content') {
                throw new HttpError(
                    400,
                    `Unknown field "${key}" in "messages[${index}]". Allowed fields: role, content.`
                );
            }
        }

        const { role, content } = entry as { role?: unknown; content?: unknown };

        if (role !== 'user' && role !== 'assistant') {
            throw new HttpError(400, `"messages[${index}].role" must be "user" or "assistant".`);
        }

        if (typeof content !== 'string') {
            throw new HttpError(400, `"messages[${index}].content" must be a string.`);
        }

        return { role, content };
    });
};

/**
 * Build the request-only transcript: the projected committed history, then the
 * caller's entries in order.
 *
 * `projectRegeneratePrefix` is reused with the COMPLETE history rather than a prefix
 * before a target: its rules are not target-specific (a withheld entry stays withheld,
 * canonical fields are storage-only, and emitted tool calls are answered exactly once),
 * so the request a sample sends describes the same unfinished/withheld work a normal
 * run or a regeneration would describe. Appending the caller's plain `user`/`assistant`
 * entries afterwards is safe: they carry no tool calls or attachments, so they cannot
 * disturb the pairing the projection repaired.
 *
 * NO entry is trimmed, merged, reordered, or dropped: an empty `content` is a legal
 * provider message, and preserving the bytes is what lets a dashboard preview exactly
 * the field text it is about to accept. The result is a new array of detached entries;
 * neither the committed history nor the validated request is mutated.
 */
export const sampleTranscriptOf = (
    history: readonly HarnessMessage[],
    messages: readonly SampleThreadMessage[]
): HarnessMessage[] => [
    ...projectRegeneratePrefix(history),
    ...messages.map((message) => ({ role: message.role, content: message.content }))
];

/**
 * Project one completed preview answer into the response's `message` object.
 *
 * The shape is the regenerate `done.message` shape, so a client that renders a
 * regenerated answer can render a sampled one with the same code:
 *   - `reasoning` is present only when the model actually produced text (an empty
 *     thinking block is omitted, never stored as `""`; the engine's canonical commit
 *     shape has the same rule);
 *   - `model` is always present — the provider request always names one and the engine
 *     always records it, exactly as the regenerate `done.message` does;
 *   - `usage` is present only when the provider reported it, and is passed through
 *     (including an optional `cached` figure) with no recomputation.
 */
export const sampleAnswerOf = (
    answer: Pick<HarnessAssistantMessage, 'content' | 'reasoning' | 'model' | 'usage'>
): SampleThreadAnswer => ({
    content: answer.content,
    ...(answer.reasoning.length === 0 ? {} : { reasoning: answer.reasoning }),
    model: answer.model,
    ...(answer.usage === undefined ? {} : { usage: answer.usage })
});

// The provider-failure family the regenerate route reports as `provider-failed`
// (./regenerate.ts `PROVIDER_FAILURE_CODES`). This route has an HTTP status channel,
// so the same family becomes 502 (BadGateway: "an upstream provider could not be
// reached or answered unusably") while the original sentence still explains the cause.
// `context-overflow` is kept separate and maps to 422: the caller's remedy is a
// shorter request, not a retry of the same bytes. The code set is copied rather than
// imported because the regenerate module owns it for its stream-frame vocabulary;
// keeping the two lists adjacent in review is cheaper than widening that module's API.
const PROVIDER_FAILURE_CODES = new Set([
    'provider-timeout',
    'provider-connection',
    'provider-rejected',
    'provider-aborted',
    'provider-transit'
]);

/**
 * Map a thrown preview-generation failure to the status and message of the JSON
 * error envelope.
 *
 * Unlike the regenerate route there is no response committed yet, so this function
 * must never throw and never needs a frame vocabulary; it returns plain values the
 * route wraps in `HttpError`. `toErrorInfo` is total (../engine/util/errors.ts), and
 * its message is the transport's already-redacted sentence. A class this route does
 * not recognize is an UNCLASSIFIED server failure, which the contract answers with
 * 500 rather than pretending it is a retryable conflict.
 */
export const sampleFailureOf = (error: unknown): { status: number; message: string } => {
    const info = toErrorInfo(error);

    if (info.code === 'context-overflow') {
        return { status: 422, message: info.message };
    }

    if (info.code !== undefined && PROVIDER_FAILURE_CODES.has(info.code)) {
        return { status: 502, message: info.message };
    }

    return { status: 500, message: info.message };
};
