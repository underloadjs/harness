// W1: the harness-backed regenerate operation, server half.
//
// WHAT IS PINNED HERE (the acceptance contract of `POST .../threads/{thread_id}/regenerate`):
//   1. a MID-CONVERSATION assistant entry is regenerated from ONLY the canonical prefix before it
//      — the provider request is exactly the projected prefix (no target, no later turns) — and the
//      final transcript replaces that one entry while every later entry and every id survive;
//   2. the LAST assistant entry regenerates the same way;
//   3. the SSE frame sequence is deltas -> done(revision, message), with `reset` at every retry
//      boundary so a client discards the failed attempt's deltas;
//   4. a provider failure emits an `error` frame and leaves the transcript untouched;
//   5. an aborted stream (consumer disconnect) leaves the transcript untouched;
//   6. a RUNNING conversation is refused with a JSON 409 before any stream is opened;
//   7. a non-assistant target, a tool-calling target and an empty generated answer are refusals with
//      NO mutation (422 pre-stream; `empty-answer` as an SSE frame because the answer is not known
//      until after streaming started);
//   8. a concurrent transcript PUT during generation wins: the commit reports
//      `transcript-conflict` and does not overwrite the concurrent value — including a write
//      that already applied in memory while its durable save is still pending;
//   9. the prefix projection drops `included:false` entries and withheld reasoning, synthesizes
//      the harness's withheld/pending tool placeholders so every emitted call stays paired,
//      and the target's `included:false` / `reasoningIncluded:false` flags and `messageId`
//      survive the replacement;
//  10. the optional `model` override reaches the history-free preview brain for this generation only;
//  11. a failed durable save rolls the in-memory replacement back, and the store's refusal codes
//      (`transcript-conflict`, `thread-running`, `transcript-unsupported`) are distinct.
//
// Conventions follow ./transcript.test.ts and ./threads.test.ts: injected scripted presets (no
// provider, no network), a real database root under repo-root `Temp/W1/`, and every expected value
// written out exactly. The route is exercised through `runtime.api` (the transport-neutral
// dispatcher) and the stream arm is driven directly with an emit collector, which is what
// `createHarnessSseResponse` does in production.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { agent, harness } from '../engine/harness';
import type {
    HarnessAttachment,
    HarnessConfiguration,
    HarnessMessage,
    HarnessPreviewTranscriptContext,
    HarnessProgress,
    HarnessStreamEvent,
    HarnessStreamRequest,
    HarnessStreamTool,
    HarnessToolCall
} from '../engine/harness';
import { HARNESS_ROUTES } from '../engine/shared/harness-api';
import type { RegenerateStreamFrame } from '../engine/shared/harness-api';
import { threadKey } from './api-reads';
import type { HarnessPreset, RunnerSettings } from './harnesses/types';
import { createHarnessRegistry, createToolCatalogue, createWebSearchCatalogueEntry } from './harnesses';
import { projectRegeneratePrefix, regenerateReplacementOf } from './regenerate';
import { createHarnessRuntime } from './runtime';
import type { HarnessRuntime } from './runtime';
import { SessionError } from './sessions';
import type { SessionStore } from './sessions';

const PACKAGE_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const REPO_ROOT = path.resolve(PACKAGE_ROOT, '../../..');
const SCRATCH_ROOT = path.join(REPO_ROOT, 'Temp', 'W1');

fs.mkdirSync(SCRATCH_ROOT, { recursive: true });

const roots: string[] = [];
// Every store this suite builds via `runtimeOf`, so `afterAll` can close its journal fd
// BEFORE deleting the scratch roots. On the repo's ntfs-3g Temp mount an unlinked-but-open
// journal becomes a `.fuse_hidden` entry that `fs.rmSync({ recursive: true })` spins on;
// disposing the store first makes cleanup identical to a capable filesystem.
const runtimeStores: SessionStore[] = [];
const trackStore = (store: SessionStore): SessionStore => {
    if (!runtimeStores.includes(store)) runtimeStores.push(store);

    return store;
};

const tempRoot = (label: string): string => {
    const root = fs.mkdtempSync(path.join(SCRATCH_ROOT, `regenerate-${label}-`));
    roots.push(root);

    return root;
};

afterAll(() => {
    for (const store of runtimeStores) store.dispose();
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

const SETTINGS: RunnerSettings = {
    baseURL: 'http://scripted.invalid/v1',
    apiKey: 'server-secret-key',
    model: 'scripted/test'
};

const DEFAULTS = {
    baseURL: SETTINGS.baseURL,
    model: SETTINGS.model,
    hasApiKey: true
};

// Force the unconfigured search entry so behaviour never depends on a developer's environment.
const CATALOGUE = createToolCatalogue({
    websearch: createWebSearchCatalogueEntry({ configuration: { env: {} } })
});

const THREAD = 'agent:regen';

// The conversation every scenario starts from: five entries, ids minted `msg-1`..`msg-5` by the
// seed writer (the same rule ./transcript.test.ts pins as `withIds`). `assistant1` (`msg-3`) is the
// mid-conversation target; `assistant2` (`msg-5`) is the tail target.
const SEED: HarnessMessage[] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'question one' },
    { role: 'assistant', content: 'old answer one' },
    { role: 'user', content: 'question two' },
    { role: 'assistant', content: 'old answer two' }
];

// The exact stored shape after the seed: the seed writer mints one id per entry.
const SEEDED: HarnessMessage[] = SEED.map((entry, index) => ({ ...entry, messageId: `msg-${index + 1}` }));

// A tool-call turn plus its result: used only to prove the route REFUSES a target whose
// regeneration would break call/result pairing. The preset registers no tools; the transcript
// validator only needs the structural pairing, which is exactly what the refusal protects.
const TOOL_SEED: HarnessMessage[] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'use a tool' },
    {
        role: 'assistant',
        content: 'calling the tool',
        toolCalls: [{ id: 'call-1', name: 'read', arguments: '{}' }]
    },
    { role: 'tool', content: 'tool result', toolCallId: 'call-1', name: 'read' }
];

// A prefix whose tool block is NOT fully paireable on the wire: the assistant call is
// requested but its committed result is WITHHELD. The projector must synthesize the
// withheld placeholder or the provider sees `[assistant(toolCalls), user, …]`.
const WITHHELD_TOOL_PREFIX_SEED: HarnessMessage[] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'use a tool' },
    {
        role: 'assistant',
        content: 'calling the tool',
        toolCalls: [{ id: 'call-1', name: 'read', arguments: '{"path":"a"}' }]
    },
    { role: 'tool', content: 'secret result', toolCallId: 'call-1', name: 'read', included: false },
    { role: 'user', content: 'now answer' },
    { role: 'assistant', content: 'old answer' }
];

type SeenRequest = {
    model: string;
    messages: HarnessMessage[];
    tools: HarnessStreamTool[];
};

type Scripted = {
    preset: HarnessPreset;
    requests: SeenRequest[];
};

/**
 * One scripted preset whose transport records every provider request and delegates the answer to
 * `script(request, attempt)`. `retry` is deliberately tiny (one retry, 1 ms) so the reset-frame
 * scenario is deterministic and fast; the terminal classes (`provider-rejected`) still make only
 * one request, which the provider-failure test asserts.
 */
type ScriptedOptions = {
    // T1: the generic host seam the online regenerate route applies to its prefix.
    previewTranscript?: HarnessConfiguration['previewTranscript'];
};

const scriptedPreset = (
    name: string,
    script: (request: HarnessStreamRequest, attempt: number) => AsyncIterable<HarnessStreamEvent>,
    options: ScriptedOptions = {}
): Scripted => {
    const requests: SeenRequest[] = [];

    const preset: HarnessPreset = {
        name,
        title: name,
        description: `${name} scripted preset`,
        requiresEndpoint: false,
        entry: name,
        ranks: { [name]: 'A' },
        agents: [name],
        tools: [],
        builtin: true,
        editable: true,
        create: (settings, progress: HarnessProgress) =>
            harness({
                agents: {
                    [name]: agent({
                        model: settings.model,
                        instruction: 'sys',
                        retry: { maxRetries: 1, baseDelayMs: 1 },
                        stream: async function* (request) {
                            // Detached copy: the route's preview reads this array for one request, and
                            // a later write must not rewrite what the test recorded.
                            const messages = JSON.parse(JSON.stringify(request.messages)) as HarnessMessage[];

                            requests.push({ model: request.model, messages, tools: request.tools ?? [] });

                            yield* script(request, requests.length - 1);
                        }
                    })
                },
                entry: name,
                presets: false,
                ...(options.previewTranscript === undefined ? {} : { previewTranscript: options.previewTranscript }),
                report: { progress }
            })
    };

    return { preset, requests };
};

/** A plain successful answer, one text delta per chunk. */
const respond = (chunks: string[]) =>
    async function* (): AsyncGenerator<HarnessStreamEvent> {
        for (const delta of chunks) yield { type: 'text', delta };
        yield { type: 'done', stopReason: 'stop', toolCalls: [] };
    };

/** A successful answer that also carries reasoning text (stored on the replacement). */
const respondWithReasoning = (reasoning: string, chunk: string) =>
    async function* (): AsyncGenerator<HarnessStreamEvent> {
        yield { type: 'reasoning', delta: reasoning };
        yield { type: 'text', delta: chunk };
        yield { type: 'done', stopReason: 'stop', toolCalls: [] };
    };

/** A terminal provider failure; `code` selects the retry class. */
const fail = (message: string, code?: string) =>
    async function* (): AsyncGenerator<HarnessStreamEvent> {
        yield { type: 'error', message, ...(code === undefined ? {} : { code }) };
    };

const gateOf = (): { wait: Promise<void>; release: () => void } => {
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
        release = resolve;
    });

    return { wait, release };
};

// The optional private seam the store's transcript write awaits. Patching it is how these
// tests hold a write in the exact window the reviewer probed: applied in memory, durable
// save still pending. A bound copy is restored afterwards.
type PersistSeam = { persistOrThrow: (...args: unknown[]) => Promise<void> };

const gatePersistence = (
    runtime: HarnessRuntime
): { gate: { wait: Promise<void>; release: () => void }; restore: () => void } => {
    const store = runtime.store as unknown as PersistSeam;
    const original = store.persistOrThrow.bind(runtime.store);
    const gate = gateOf();

    store.persistOrThrow = async (...args: unknown[]) => {
        await gate.wait;

        return original(...args);
    };

    return { gate, restore: () => (store.persistOrThrow = original) };
};

const failPersistenceOnce = (runtime: HarnessRuntime): { restore: () => void } => {
    const store = runtime.store as unknown as PersistSeam;
    const original = store.persistOrThrow.bind(runtime.store);
    let calls = 0;

    store.persistOrThrow = async (...args: unknown[]) => {
        calls += 1;

        // The shape `persistOrThrow` itself throws on a failed durable save.
        if (calls === 1) throw new SessionError(500, 'Could not save the harness database: disk full');

        return original(...args);
    };

    return { restore: () => (store.persistOrThrow = original) };
};

const refusalOf = async (run: () => Promise<unknown>): Promise<SessionError> => {
    try {
        await run();
    } catch (error) {
        if (error instanceof SessionError) return error;

        throw error;
    }

    throw new Error('expected the store to refuse the write');
};

const runtimeOf = (root: string, preset: HarnessPreset): HarnessRuntime => {
    const runtime = createHarnessRuntime({
        root,
        settings: SETTINGS,
        defaults: DEFAULTS,
        registry: createHarnessRegistry([preset]),
        catalogue: CATALOGUE,
        loadEnvironment: false
    });

    trackStore(runtime.store);

    return runtime;
};

type JsonAnswer = { status: number; body: Record<string, any> };

const call = async (
    runtime: HarnessRuntime,
    method: string,
    pathname: string,
    body: unknown = {}
): Promise<JsonAnswer> => {
    // The dispatcher takes the query as a separate channel (the HTTP adapters split it); a
    // `?limit=` left on `pathname` would become part of the last path segment and 404.
    const url = new URL(pathname, 'http://harness.invalid');

    const result = await runtime.api({
        method,
        pathname: url.pathname,
        ...(url.search.length === 0 ? {} : { searchParams: url.searchParams }),
        mount: '/v1/harness',
        readBody: async <T>() => body as T
    });

    if (result.kind !== 'json') throw new Error(`expected a JSON answer from ${method} ${pathname}`);

    return { status: result.status, body: result.body as Record<string, any> };
};

const createSession = async (
    runtime: HarnessRuntime,
    messages: HarnessMessage[] = SEED,
    harness = 'regen'
): Promise<string> => {
    const created = await call(runtime, 'POST', HARNESS_ROUTES.sessions(), { harness, messages });

    expect(created.status).toBe(201);

    return created.body.session.id as string;
};

const transcriptOf = async (runtime: HarnessRuntime, sessionId: string, threadId = THREAD): Promise<HarnessMessage[]> => {
    const page = await call(
        runtime,
        'GET',
        `${HARNESS_ROUTES.sessionsBySessionIdThreadsByThreadIdTranscriptMessages(sessionId, threadId)}?limit=100`
    );

    expect(page.status).toBe(200);

    return page.body.items as HarnessMessage[];
};

const regenerateCall = (
    runtime: HarnessRuntime,
    sessionId: string,
    body: Record<string, unknown>,
    threadId = THREAD
) =>
    runtime.api({
        method: 'POST',
        pathname: HARNESS_ROUTES.sessionsBySessionIdThreadsByThreadIdRegenerate(sessionId, threadId),
        mount: '/v1/harness',
        readBody: async <T>() => body as T
    });

const runStream = async (
    result: Awaited<ReturnType<typeof regenerateCall>>,
    signal?: AbortSignal
): Promise<RegenerateStreamFrame[]> => {
    if (result.kind !== 'stream') throw new Error('expected the regenerate route to open a stream');

    const frames: RegenerateStreamFrame[] = [];
    const controller = new AbortController();

    await result.start(async (item) => {
        frames.push(item as RegenerateStreamFrame);
    }, signal ?? controller.signal);

    return frames;
};

const waitUntil = async (condition: () => boolean): Promise<void> => {
    for (let attempt = 0; attempt < 1000; attempt += 1) {
        if (condition()) return;
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }

    throw new Error('condition was not met in time');
};

// The exact `role`/`content` shape of a recorded provider request (ids and flags are pinned in the
// projector test, not here).
const plain = (messages: readonly HarnessMessage[]): { role: string; content: string }[] =>
    messages.map((message) => ({ role: message.role, content: String(message.content) }));

const ATTACHMENT: HarnessAttachment = {
    id: 'att-1',
    kind: 'image',
    marker: '[Image 1]',
    name: 'pixel.png',
    mime: 'image/png',
    size: 5,
    data: 'aGVsbG8='
};

const CALL: HarnessToolCall = { id: 'call-1', name: 'read', arguments: '{"path":"a"}' };
const CALL_TWO: HarnessToolCall = { id: 'call-2', name: 'read', arguments: '{"path":"b"}' };

// The two request-only placeholder bodies, spelled EXACTLY as the harness projector
// synthesizes them (src/engine/harness.ts `projectTranscript`, lines 12222-12278). A
// regeneration must never hand a provider a `tool_calls[]` entry it cannot pair.
const WITHHELD_PLACEHOLDER_CONTENT = JSON.stringify({
    status: 'withheld',
    callId: 'call-1',
    name: 'read',
    note: 'The result of this tool call is withheld from your context, so its content is not available to you. The call already finished; do not re-run it just because the answer is missing.'
});
const PENDING_PLACEHOLDER_CONTENT = JSON.stringify({
    status: 'pending',
    callId: 'call-1',
    name: 'read',
    note: 'This tool call has not produced a result yet.'
});

// The same two bodies for an arbitrary call, so multi-call expectations stay exact
// without repeating the notes.
const withheldPlaceholderOf = (call: HarnessToolCall): HarnessMessage => ({
    role: 'tool',
    content: JSON.stringify({
        status: 'withheld',
        callId: call.id,
        name: call.name,
        note: 'The result of this tool call is withheld from your context, so its content is not available to you. The call already finished; do not re-run it just because the answer is missing.'
    }),
    toolCallId: call.id,
    name: call.name
});
const pendingPlaceholderOf = (call: HarnessToolCall): HarnessMessage => ({
    role: 'tool',
    content: JSON.stringify({
        status: 'pending',
        callId: call.id,
        name: call.name,
        note: 'This tool call has not produced a result yet.'
    }),
    toolCallId: call.id,
    name: call.name
});

// THE PAIRING ORACLE. A provider-valid projected prefix must answer every emitted
// assistant tool call with exactly one tool entry carrying that call id, and must never
// carry one tool result twice. Returned as a list so an assertion can show the violation
// instead of only a boolean.
const toolPairingViolations = (messages: readonly HarnessMessage[]): string[] => {
    const violations: string[] = [];
    const counts = new Map<string, number>();

    for (const message of messages) {
        if (message.role !== 'tool') continue;

        counts.set(message.toolCallId, (counts.get(message.toolCallId) ?? 0) + 1);
    }

    for (const [callId, count] of counts) {
        if (count !== 1) violations.push(`tool result "${callId}" appears ${count} times`);
    }

    for (const message of messages) {
        if (message.role !== 'assistant' || message.toolCalls === undefined) continue;

        for (const call of message.toolCalls) {
            const count = counts.get(call.id) ?? 0;

            if (count !== 1) violations.push(`call "${call.id}" has ${count} matching tool entries`);
        }
    }

    return violations;
};

describe('regenerate prefix projection (pure helper)', () => {
    it('drops excluded entries, canonical fields and withheld reasoning while keeping wire fields', () => {
        const prefix: HarnessMessage[] = [
            { role: 'system', content: 'hidden system', included: false, messageId: 'msg-1' },
            { role: 'user', content: 'shown user', attachments: [ATTACHMENT], included: true, messageId: 'msg-2' },
            {
                role: 'assistant',
                content: 'shown assistant',
                toolCalls: [CALL],
                reasoning: 'withheld thinking',
                reasoningIncluded: false,
                messageId: 'msg-3'
            },
            {
                role: 'tool',
                content: 'hidden result',
                toolCallId: 'call-1',
                name: 'read',
                outcome: 'failed',
                included: false,
                messageId: 'msg-4'
            },
            {
                role: 'tool',
                content: 'shown result',
                toolCallId: 'call-2',
                name: 'read',
                outcome: 'completed',
                attachments: [ATTACHMENT],
                messageId: 'msg-5'
            }
        ];

        const projected = projectRegeneratePrefix(prefix);

        // The withheld result of `call-1` becomes the harness's request-only placeholder:
        // the assistant block stays pairable. The INCLUDED `call-2` result has no answering
        // assistant call in this prefix, so it keeps its own position with attachments.
        expect(projected).toEqual([
            { role: 'user', content: 'shown user', attachments: [ATTACHMENT] },
            { role: 'assistant', content: 'shown assistant', toolCalls: [CALL] },
            {
                role: 'tool',
                content: WITHHELD_PLACEHOLDER_CONTENT,
                toolCallId: 'call-1',
                name: 'read'
            },
            { role: 'tool', content: 'shown result', toolCallId: 'call-2', name: 'read', attachments: [ATTACHMENT] }
        ]);
        expect(toolPairingViolations(projected)).toEqual([]);
    });

    it('answers a withheld result with exactly one withheld placeholder', () => {
        const projected = projectRegeneratePrefix([
            { role: 'assistant', content: 'calling the tool', toolCalls: [CALL] },
            {
                role: 'tool',
                content: 'hidden result',
                toolCallId: 'call-1',
                name: 'read',
                outcome: 'failed',
                included: false,
                messageId: 'msg-2'
            }
        ]);

        expect(projected).toEqual([
            { role: 'assistant', content: 'calling the tool', toolCalls: [CALL] },
            {
                role: 'tool',
                content: WITHHELD_PLACEHOLDER_CONTENT,
                toolCallId: 'call-1',
                name: 'read'
            }
        ]);
        expect(toolPairingViolations(projected)).toEqual([]);
    });

    it('answers a call with no result with exactly one pending placeholder', () => {
        const projected = projectRegeneratePrefix([
            { role: 'assistant', content: 'calling the tool', toolCalls: [CALL] }
        ]);

        expect(projected).toEqual([
            { role: 'assistant', content: 'calling the tool', toolCalls: [CALL] },
            { role: 'tool', content: PENDING_PLACEHOLDER_CONTENT, toolCallId: 'call-1', name: 'read' }
        ]);
        expect(toolPairingViolations(projected)).toEqual([]);
    });

    it('emits an included result exactly once with its attachments', () => {
        const projected = projectRegeneratePrefix([
            { role: 'assistant', content: 'calling the tool', toolCalls: [CALL] },
            {
                role: 'tool',
                content: 'shown result',
                toolCallId: 'call-1',
                name: 'read',
                outcome: 'completed',
                attachments: [ATTACHMENT],
                messageId: 'msg-2'
            }
        ]);

        expect(projected).toEqual([
            { role: 'assistant', content: 'calling the tool', toolCalls: [CALL] },
            {
                role: 'tool',
                content: 'shown result',
                toolCallId: 'call-1',
                name: 'read',
                attachments: [ATTACHMENT]
            }
        ]);
        expect(toolPairingViolations(projected)).toEqual([]);
    });

    it('keeps an ownerless included result in its own position exactly once', () => {
        const projected = projectRegeneratePrefix([
            { role: 'assistant', content: 'plain answer', messageId: 'msg-1' },
            {
                role: 'tool',
                content: 'orphan result',
                toolCallId: 'call-9',
                name: 'read',
                outcome: 'completed',
                messageId: 'msg-2'
            }
        ]);

        expect(projected).toEqual([
            { role: 'assistant', content: 'plain answer' },
            { role: 'tool', content: 'orphan result', toolCallId: 'call-9', name: 'read' }
        ]);
        expect(toolPairingViolations(projected)).toEqual([]);
    });

    it('pairs a mixed call block exactly (real, withheld, pending)', () => {
        const CALL_THREE: HarnessToolCall = { id: 'call-3', name: 'read', arguments: '{"path":"c"}' };

        const projected = projectRegeneratePrefix([
            { role: 'user', content: 'run all three' },
            { role: 'assistant', content: 'three calls', toolCalls: [CALL, CALL_TWO, CALL_THREE] },
            {
                role: 'tool',
                content: 'real result',
                toolCallId: 'call-1',
                name: 'read',
                outcome: 'completed',
                attachments: [ATTACHMENT],
                messageId: 'msg-3'
            },
            {
                role: 'tool',
                content: 'hidden result',
                toolCallId: 'call-2',
                name: 'read',
                included: false,
                messageId: 'msg-4'
            }
        ]);

        expect(projected).toEqual([
            { role: 'user', content: 'run all three' },
            { role: 'assistant', content: 'three calls', toolCalls: [CALL, CALL_TWO, CALL_THREE] },
            {
                role: 'tool',
                content: 'real result',
                toolCallId: 'call-1',
                name: 'read',
                attachments: [ATTACHMENT]
            },
            withheldPlaceholderOf(CALL_TWO),
            pendingPlaceholderOf(CALL_THREE)
        ]);
        expect(toolPairingViolations(projected)).toEqual([]);
    });

    it('keeps reasoning when it is not withheld and returns no canonical field', () => {
        expect(
            projectRegeneratePrefix([
                { role: 'assistant', content: 'answer', reasoning: 'thinking', messageId: 'msg-9', included: false }
            ])
        ).toEqual([]);

        expect(
            projectRegeneratePrefix([
                { role: 'assistant', content: 'answer', reasoning: 'thinking', messageId: 'msg-9' }
            ])
        ).toEqual([{ role: 'assistant', content: 'answer', reasoning: 'thinking' }]);
    });
});

describe('regenerate replacement (pure helper)', () => {
    it('preserves the target id and the two false flags, drops tool calls, and stores reasoning', () => {
        expect(
            regenerateReplacementOf(
                {
                    role: 'assistant',
                    content: 'old',
                    reasoning: 'old thinking',
                    toolCalls: [CALL],
                    included: false,
                    reasoningIncluded: false,
                    messageId: 'msg-3'
                },
                { content: 'new', reasoning: 'new thinking' }
            )
        ).toEqual({
            role: 'assistant',
            content: 'new',
            reasoning: 'new thinking',
            included: false,
            reasoningIncluded: false,
            messageId: 'msg-3'
        });
    });

    it('omits empty reasoning and an absent id rather than inventing either', () => {
        expect(regenerateReplacementOf({ role: 'assistant', content: 'old' }, { content: 'new', reasoning: '' })).toEqual(
            { role: 'assistant', content: 'new' }
        );
    });
});

describe('regenerate endpoint', () => {
    it('regenerates a mid-conversation answer from the prefix only, in place, and keeps later entries', async () => {
        const scripted = scriptedPreset('regen', respond(['new ', 'answer one']));
        const runtime = runtimeOf(tempRoot('mid'), scripted.preset);
        const sessionId = await createSession(runtime);

        expect(await transcriptOf(runtime, sessionId)).toEqual(SEEDED);

        const before = await transcriptOf(runtime, sessionId);
        const result = await regenerateCall(runtime, sessionId, { message_id: 'msg-3' });

        expect(result.kind).toBe('stream');

        const frames = await runStream(result);

        // THE PROVIDER SAW EXACTLY THE PROJECTED PREFIX: no target entry, no later turns.
        expect(scripted.requests).toEqual([
            {
                model: 'scripted/test',
                messages: [
                    { role: 'system', content: 'sys' },
                    { role: 'user', content: 'question one' }
                ] as HarnessMessage[],
                tools: []
            }
        ]);

        // The streamed answer and the post-write revision. The seed write was revision 1; this write
        // lands at 2. The `done.message` carries only content/model here (no reasoning, no usage).
        expect(frames).toEqual([
            { type: 'delta', delta: 'new ' },
            { type: 'delta', delta: 'answer one' },
            { type: 'done', revision: 2, message: { content: 'new answer one', model: 'scripted/test' } }
        ]);

        // The conversation ROW moved too, exactly like the transcript PUT: a client holding
        // the thread row must be able to tell its transcript content changed.
        expect(runtime.events.getRevision('thread', threadKey(sessionId, THREAD))).toBe(2);

        const after = await transcriptOf(runtime, sessionId);

        expect(after).toEqual([
            { role: 'system', content: 'sys', messageId: 'msg-1' },
            { role: 'user', content: 'question one', messageId: 'msg-2' },
            { role: 'assistant', content: 'new answer one', messageId: 'msg-3' },
            { role: 'user', content: 'question two', messageId: 'msg-4' },
            { role: 'assistant', content: 'old answer two', messageId: 'msg-5' }
        ]);
        // Later raw entries are untouched in structure, not only in this projection's fields.
        expect(after.slice(3)).toEqual(before.slice(3));
    });

    it('regenerates the final answer and keeps the prefix entries', async () => {
        const scripted = scriptedPreset('regen', respond(['replacement two']));
        const runtime = runtimeOf(tempRoot('tail'), scripted.preset);
        const sessionId = await createSession(runtime);

        const result = await regenerateCall(runtime, sessionId, { message_id: 'msg-5' });

        const frames = await runStream(result);

        expect(plain(scripted.requests[0]!.messages)).toEqual([
            { role: 'system', content: 'sys' },
            { role: 'user', content: 'question one' },
            { role: 'assistant', content: 'old answer one' },
            { role: 'user', content: 'question two' }
        ]);
        expect(frames).toEqual([
            { type: 'delta', delta: 'replacement two' },
            { type: 'done', revision: 2, message: { content: 'replacement two', model: 'scripted/test' } }
        ]);
        expect(await transcriptOf(runtime, sessionId)).toEqual([
            { role: 'system', content: 'sys', messageId: 'msg-1' },
            { role: 'user', content: 'question one', messageId: 'msg-2' },
            { role: 'assistant', content: 'old answer one', messageId: 'msg-3' },
            { role: 'user', content: 'question two', messageId: 'msg-4' },
            { role: 'assistant', content: 'replacement two', messageId: 'msg-5' }
        ]);
    });

    it('projects a withheld tool result into a pairable provider request', async () => {
        const scripted = scriptedPreset('regen', respond(['regenerated tail']));
        const runtime = runtimeOf(tempRoot('withheld-prefix'), scripted.preset);
        const sessionId = await createSession(runtime, WITHHELD_TOOL_PREFIX_SEED);

        const frames = await runStream(await regenerateCall(runtime, sessionId, { message_id: 'msg-6' }));

        expect(scripted.requests).toHaveLength(1);
        // EXACT provider context: assistant call answered by the withheld placeholder, and
        // no duplicated result for the call anywhere else in the request.
        expect(scripted.requests[0]!.messages).toEqual([
            { role: 'system', content: 'sys' },
            { role: 'user', content: 'use a tool' },
            { role: 'assistant', content: 'calling the tool', toolCalls: [CALL] },
            { role: 'tool', content: WITHHELD_PLACEHOLDER_CONTENT, toolCallId: 'call-1', name: 'read' },
            { role: 'user', content: 'now answer' }
        ]);
        expect(toolPairingViolations(scripted.requests[0]!.messages)).toEqual([]);
        expect(frames).toEqual([
            { type: 'delta', delta: 'regenerated tail' },
            { type: 'done', revision: 2, message: { content: 'regenerated tail', model: 'scripted/test' } }
        ]);
    });

    it('emits reset at a retry boundary and done with the final attempt only', async () => {
        const scripted = scriptedPreset('regen', async function* (_request, attempt) {
            if (attempt === 0) {
                yield { type: 'text', delta: 'partial ' };
                yield { type: 'error', message: 'temporary failure' };
                return;
            }

            yield { type: 'text', delta: 'final answer' };
            yield { type: 'done', stopReason: 'stop', toolCalls: [] };
        });
        const runtime = runtimeOf(tempRoot('retry'), scripted.preset);
        const sessionId = await createSession(runtime);

        const frames = await runStream(await regenerateCall(runtime, sessionId, { message_id: 'msg-3' }));

        expect(frames).toEqual([
            { type: 'delta', delta: 'partial ' },
            { type: 'reset' },
            { type: 'delta', delta: 'final answer' },
            { type: 'done', revision: 2, message: { content: 'final answer', model: 'scripted/test' } }
        ]);
        // The failed attempt's text never reaches the transcript.
        expect((await transcriptOf(runtime, sessionId))[2]).toEqual({
            role: 'assistant',
            content: 'final answer',
            messageId: 'msg-3'
        });
    });

    it('emits a provider-failed error frame and leaves the transcript unchanged', async () => {
        const scripted = scriptedPreset('regen', fail('provider refused the request', 'provider-rejected'));
        const runtime = runtimeOf(tempRoot('provider-failure'), scripted.preset);
        const sessionId = await createSession(runtime);
        const before = await transcriptOf(runtime, sessionId);

        const frames = await runStream(await regenerateCall(runtime, sessionId, { message_id: 'msg-3' }));

        expect(scripted.requests).toHaveLength(1);
        expect(frames).toEqual([
            {
                type: 'error',
                error: { message: 'provider refused the request', code: 'provider-failed' }
            }
        ]);
        expect(await transcriptOf(runtime, sessionId)).toEqual(before);
    });

    it('aborts silently on a consumer disconnect and leaves the transcript unchanged', async () => {
        const gate = gateOf();

        const scripted = scriptedPreset('regen', async function* (request) {
            yield { type: 'text', delta: 'partial' };
            await gate.wait;

            // Once the consumer is gone, the run is cancelled by its signal; throwing an abort is
            // what a transport that honours the signal does, and the route must swallow it.
            if (request.signal?.aborted === true) throw new DOMException('aborted', 'AbortError');

            yield { type: 'done', stopReason: 'stop', toolCalls: [] };
        });
        const runtime = runtimeOf(tempRoot('abort'), scripted.preset);
        const sessionId = await createSession(runtime);
        const before = await transcriptOf(runtime, sessionId);
        const controller = new AbortController();

        const result = await regenerateCall(runtime, sessionId, { message_id: 'msg-3' });

        if (result.kind !== 'stream') throw new Error('expected a stream');

        const frames: RegenerateStreamFrame[] = [];

        await result.start(async (item) => {
            frames.push(item as RegenerateStreamFrame);

            if ((item as RegenerateStreamFrame).type === 'delta') {
                controller.abort();
                gate.release();
            }
        }, controller.signal);

        expect(frames).toEqual([{ type: 'delta', delta: 'partial' }]);
        expect(await transcriptOf(runtime, sessionId)).toEqual(before);
    });

    it('refuses a running conversation before opening a stream', async () => {
        const gate = gateOf();

        const scripted = scriptedPreset('regen', async function* () {
            yield { type: 'text', delta: 'live' };
            await gate.wait;
            yield { type: 'text', delta: ' answer' };
            yield { type: 'done', stopReason: 'stop', toolCalls: [] };
        });
        const runtime = runtimeOf(tempRoot('running'), scripted.preset);
        const sessionId = await createSession(runtime);
        const before = await transcriptOf(runtime, sessionId);

        // The submit MUST address the target thread: an unfocused submit opens a NEW host
        // conversation, which would leave `agent:regen` idle and prove nothing.
        const submitted = await call(runtime, 'POST', HARNESS_ROUTES.sessionsBySessionIdTasks(sessionId), {
            input: 'continue the conversation',
            thread_id: THREAD
        });

        expect(submitted.status).toBe(202);

        // The run has reached the provider, so the thread is genuinely running.
        await waitUntil(() => scripted.requests.length === 1);

        expect(await regenerateCall(runtime, sessionId, { message_id: 'msg-3' })).toEqual({
            kind: 'json',
            status: 409,
            body: {
                error: { message: `Thread "${THREAD}" is running; stop it before regenerating a message.` }
            }
        });

        gate.release();
        await runtime.store.waitForIdle(sessionId);

        // The running conversation's own turn appended a user entry; the pre-existing block is
        // untouched and the refused regenerate wrote nothing.
        expect((await transcriptOf(runtime, sessionId)).slice(0, before.length)).toEqual(before);
    });

    it('refuses a worker-lane deployment before opening a stream', async () => {
        const scripted = scriptedPreset('regen', respond(['never used']));
        const runtime = runtimeOf(tempRoot('worker'), scripted.preset);
        const sessionId = await createSession(runtime);
        const before = await transcriptOf(runtime, sessionId);

        // The deployment promise is a store getter; shadow it on THIS store only. Starting a real
        // worker lane here would test the lane host, not this route's refusal.
        Object.defineProperty(runtime.store, 'workerExecution', { configurable: true, value: true });

        expect(await regenerateCall(runtime, sessionId, { message_id: 'msg-3' })).toEqual({
            kind: 'json',
            status: 409,
            body: {
                error: {
                    message:
                        'Regenerating a message requires inline thread execution; this deployment runs threads in worker lanes.'
                }
            }
        });
        expect(scripted.requests).toEqual([]);
        expect(await transcriptOf(runtime, sessionId)).toEqual(before);
    });

    it('refuses a non-assistant target, a tool-calling target and an unknown message without mutating', async () => {
        const scripted = scriptedPreset('regen', respond(['never used']));
        const runtime = runtimeOf(tempRoot('refusals'), scripted.preset);
        const sessionId = await createSession(runtime);

        expect(await regenerateCall(runtime, sessionId, { message_id: 'msg-2' })).toEqual({
            kind: 'json',
            status: 422,
            body: {
                error: {
                    message: 'Message "msg-2" is not an assistant message; only an assistant entry can be regenerated.'
                }
            }
        });

        expect(await regenerateCall(runtime, sessionId, { message_id: 'msg-999' })).toEqual({
            kind: 'json',
            status: 404,
            body: { error: { message: `Unknown message "msg-999" in session "${sessionId}".` } }
        });

        expect(await regenerateCall(runtime, sessionId, { message_id: '' })).toEqual({
            kind: 'json',
            status: 400,
            body: { error: { message: 'A regenerate request requires a non-empty "message_id" string.' } }
        });

        // The tool-call target lives in its own conversation, because a seed is a whole document.
        const toolSession = await createSession(runtime, TOOL_SEED);

        expect(await regenerateCall(runtime, toolSession, { message_id: 'msg-3' })).toEqual({
            kind: 'json',
            status: 422,
            body: {
                error: {
                    message: 'Message "msg-3" has tool calls; regenerating it alone would break tool pairing.'
                }
            }
        });

        // No generation was ever attempted and neither transcript changed.
        expect(scripted.requests).toEqual([]);
        expect(await transcriptOf(runtime, sessionId)).toEqual(SEEDED);
        expect(await transcriptOf(runtime, toolSession)).toEqual(
            TOOL_SEED.map((entry, index) => ({ ...entry, messageId: `msg-${index + 1}` }))
        );
    });

    it('refuses an empty generated answer with no mutation', async () => {
        const scripted = scriptedPreset('regen', async function* () {
            yield { type: 'done', stopReason: 'stop', toolCalls: [] };
        });
        const runtime = runtimeOf(tempRoot('empty'), scripted.preset);
        const sessionId = await createSession(runtime);
        const before = await transcriptOf(runtime, sessionId);

        const frames = await runStream(await regenerateCall(runtime, sessionId, { message_id: 'msg-3' }));

        expect(frames).toEqual([
            {
                type: 'error',
                error: {
                    message: 'The model returned an empty answer; the transcript was not changed.',
                    code: 'empty-answer'
                }
            }
        ]);
        expect(await transcriptOf(runtime, sessionId)).toEqual(before);
    });

    it('reports transcript-conflict when a concurrent PUT moves the revision during generation', async () => {
        const gate = gateOf();

        const scripted = scriptedPreset('regen', async function* () {
            await gate.wait;
            yield { type: 'text', delta: 'generated answer' };
            yield { type: 'done', stopReason: 'stop', toolCalls: [] };
        });
        const runtime = runtimeOf(tempRoot('conflict'), scripted.preset);
        const sessionId = await createSession(runtime);
        const before = await transcriptOf(runtime, sessionId);

        const result = await regenerateCall(runtime, sessionId, { message_id: 'msg-3' });

        if (result.kind !== 'stream') throw new Error('expected a stream');

        const frames: RegenerateStreamFrame[] = [];
        const running = result.start(async (item) => {
            frames.push(item as RegenerateStreamFrame);
        }, new AbortController().signal);

        await waitUntil(() => scripted.requests.length === 1);

        // A concurrent editor replaces the whole document while the model is still "generating".
        const concurrent = before.map((entry, index) =>
            index === 2 ? { ...entry, content: 'concurrent edit' } : entry
        );
        const put = await call(
            runtime,
            'PUT',
            HARNESS_ROUTES.sessionsBySessionIdThreadsByThreadIdTranscript(sessionId, THREAD),
            { messages: concurrent }
        );

        expect(put.status).toBe(200);

        gate.release();
        await running;

        // The PUT was revision 2; the regeneration captured revision 1. Nothing is overwritten.
        expect(frames).toEqual([
            { type: 'delta', delta: 'generated answer' },
            {
                type: 'error',
                error: {
                    message:
                        'This transcript is at revision 2; the regeneration expected 1. Re-read before regenerating.',
                    code: 'transcript-conflict'
                }
            }
        ]);
        expect(await transcriptOf(runtime, sessionId)).toEqual(concurrent);
    });

    it('refuses a concurrent write whose save is still pending and preserves that value', async () => {
        const modelGate = gateOf();

        const scripted = scriptedPreset('regen', async function* () {
            await modelGate.wait;
            yield { type: 'text', delta: 'generated answer' };
            yield { type: 'done', stopReason: 'stop', toolCalls: [] };
        });
        const runtime = runtimeOf(tempRoot('pending-conflict'), scripted.preset);
        const sessionId = await createSession(runtime);
        const before = await transcriptOf(runtime, sessionId);
        const persistence = gatePersistence(runtime);

        const result = await regenerateCall(runtime, sessionId, { message_id: 'msg-3' });

        if (result.kind !== 'stream') throw new Error('expected a stream');

        const frames: RegenerateStreamFrame[] = [];
        const running = result.start(async (item) => {
            frames.push(item as RegenerateStreamFrame);
        }, new AbortController().signal);

        await waitUntil(() => scripted.requests.length === 1);

        // The concurrent editor's write lands in memory SYNCHRONOUSLY, then its durable save
        // is held open. The transcript and the revision it will eventually bump are already
        // different from what the regeneration captured.
        const concurrent = before.map((entry, index) =>
            index === 2 ? { ...entry, content: 'concurrent in-memory edit' } : entry
        );
        let concurrentSettled = false;
        const pending = runtime.store.updateThreadTranscript(sessionId, THREAD, concurrent).then(() => {
            concurrentSettled = true;
        });

        // `updateThreadTranscript` applied its array before its first `await`, so the write
        // is visible even though its promise has not settled.
        expect(concurrentSettled).toBe(false);
        expect(await transcriptOf(runtime, sessionId)).toEqual(concurrent);

        modelGate.release();
        await running;

        // The seed write was generation 1. The in-flight edit moved the store's generation to
        // 2 while the hub revision is still 1, so THIS is the guard that refuses the commit.
        expect(frames).toEqual([
            { type: 'delta', delta: 'generated answer' },
            {
                type: 'error',
                error: {
                    message:
                        'This transcript changed during the regeneration (generation 2, expected 1). Re-read before regenerating.',
                    code: 'transcript-conflict'
                }
            }
        ]);

        persistence.gate.release();
        await pending;
        persistence.restore();

        // The concurrent value survives: the generation did not overwrite an in-memory write.
        expect(await transcriptOf(runtime, sessionId)).toEqual(concurrent);
    });

    it('rolls the in-memory replacement back when the durable save fails', async () => {
        const scripted = scriptedPreset('regen', respond(['new answer']));
        const runtime = runtimeOf(tempRoot('rollback'), scripted.preset);
        const sessionId = await createSession(runtime);
        const before = await transcriptOf(runtime, sessionId);
        const persistence = failPersistenceOnce(runtime);

        const frames = await runStream(await regenerateCall(runtime, sessionId, { message_id: 'msg-3' }));

        persistence.restore();

        expect(frames).toEqual([
            { type: 'delta', delta: 'new answer' },
            {
                type: 'error',
                error: { message: 'Could not save the harness database: disk full' }
            }
        ]);
        // The array, the unreadable map and the generation all went back with the failure.
        expect(await transcriptOf(runtime, sessionId)).toEqual(before);

        // The failed write did not bump the transcript revision: the next successful
        // regeneration lands at 2, exactly as if the failed attempt had never run.
        const second = await runStream(await regenerateCall(runtime, sessionId, { message_id: 'msg-3' }));

        expect(second).toEqual([
            { type: 'delta', delta: 'new answer' },
            { type: 'done', revision: 2, message: { content: 'new answer', model: 'scripted/test' } }
        ]);
        expect((await transcriptOf(runtime, sessionId))[2]).toEqual({
            role: 'assistant',
            content: 'new answer',
            messageId: 'msg-3'
        });
    });

    it('does not materialize the full thread through Agent.fork()', async () => {
        const scripted = scriptedPreset('regen', respond(['fresh answer']));
        const runtime = runtimeOf(tempRoot('no-fork'), scripted.preset);
        const sessionId = await createSession(runtime);
        const owner = runtime.store.liveSession(sessionId).harness.agents.regen!;
        const originalFork = owner.fork;

        // The route must build a history-free preview brain; `fork()` would clone the whole
        // transcript (and fail a large thread under the 8 MiB fork-history cap).
        owner.fork = () => {
            throw new Error('fork must not materialize the thread');
        };

        try {
            const frames = await runStream(await regenerateCall(runtime, sessionId, { message_id: 'msg-3' }));

            expect(frames).toEqual([
                { type: 'delta', delta: 'fresh answer' },
                { type: 'done', revision: 2, message: { content: 'fresh answer', model: 'scripted/test' } }
            ]);
            expect((await transcriptOf(runtime, sessionId))[2]).toEqual({
                role: 'assistant',
                content: 'fresh answer',
                messageId: 'msg-3'
            });
        } finally {
            owner.fork = originalFork;
        }
    });

    it('preserves the target id and flags, stores new reasoning, and withholds it from later requests', async () => {
        const flaggedSeed: HarnessMessage[] = [
            { role: 'system', content: 'sys' },
            { role: 'user', content: 'question one' },
            {
                role: 'assistant',
                content: 'old answer one',
                reasoning: 'old thinking',
                included: false,
                reasoningIncluded: false
            },
            { role: 'user', content: 'question two' },
            { role: 'assistant', content: 'old answer two' }
        ];

        const scripted = scriptedPreset('regen', respondWithReasoning('new thinking', 'new answer one'));
        const runtime = runtimeOf(tempRoot('flags'), scripted.preset);
        const sessionId = await createSession(runtime, flaggedSeed);

        const frames = await runStream(await regenerateCall(runtime, sessionId, { message_id: 'msg-3' }));

        expect(frames).toEqual([
            { type: 'delta', delta: 'new answer one' },
            {
                type: 'done',
                revision: 2,
                message: {
                    content: 'new answer one',
                    reasoning: 'new thinking',
                    model: 'scripted/test'
                }
            }
        ]);

        expect((await transcriptOf(runtime, sessionId))[2]).toEqual({
            role: 'assistant',
            content: 'new answer one',
            reasoning: 'new thinking',
            included: false,
            reasoningIncluded: false,
            messageId: 'msg-3'
        });

        // The replaced entry preserved `included: false`, so the NEXT regeneration's prefix drops it
        // as excluded context (the independent withheld-reasoning rule is pinned by the pure helper
        // test above; here the point is that the stored flag keeps its exact meaning).
        const second = await regenerateCall(runtime, sessionId, { message_id: 'msg-5' });

        await runStream(second);

        expect(scripted.requests[1]!.messages).toEqual([
            { role: 'system', content: 'sys' },
            { role: 'user', content: 'question one' },
            { role: 'user', content: 'question two' }
        ]);
    });

    it('applies the model override to the preview brain for this generation only', async () => {
        const scripted = scriptedPreset('regen', respond(['override answer']));
        const runtime = runtimeOf(tempRoot('model'), scripted.preset);
        const sessionId = await createSession(runtime);

        const frames = await runStream(
            await regenerateCall(runtime, sessionId, { message_id: 'msg-3', model: 'override/model' })
        );

        expect(scripted.requests[0]!.model).toBe('override/model');
        expect(frames.at(-1)).toEqual({
            type: 'done',
            revision: 2,
            message: { content: 'override answer', model: 'override/model' }
        });

        // The session's registered agent is untouched: the override lived on the preview only.
        expect(runtime.store.liveSession(sessionId).harness.agents.regen.model()).toBe('scripted/test');
    });
});

describe('regenerate commit refusals (store)', () => {
    // The route maps a store `SessionError`'s code onto its SSE frame. These pin the codes
    // that must NOT be reported as `transcript-conflict`: the remedy is different.
    it('tags a stale in-memory generation as transcript-conflict', async () => {
        const scripted = scriptedPreset('regen', respond(['never used']));
        const runtime = runtimeOf(tempRoot('code-generation'), scripted.preset);
        const sessionId = await createSession(runtime);
        const guard = runtime.store.threadTranscriptGuard(sessionId, THREAD);
        const before = await transcriptOf(runtime, sessionId);
        const concurrent = before.map((entry, index) =>
            index === 2 ? { ...entry, content: 'concurrent edit' } : entry
        );

        await runtime.store.updateThreadTranscript(sessionId, THREAD, concurrent);

        // The revision accessor is pinned to the captured figure so the revision check
        // passes and the generation check is the one that refuses.
        const error = await refusalOf(() =>
            runtime.store.replaceThreadTranscriptEntry(sessionId, THREAD, {
                messageId: 'msg-3',
                replacement: { role: 'assistant', content: 'replacement', messageId: 'msg-3' },
                expectedRevision: 1,
                expectedGeneration: guard.generation,
                expectedFingerprint: guard.fingerprint,
                revisionOf: () => 1
            })
        );

        expect({ status: error.status, code: error.code, message: error.message }).toEqual({
            status: 409,
            code: 'transcript-conflict',
            message:
                'This transcript changed during the regeneration (generation 2, expected 1). Re-read before regenerating.'
        });
        expect(await transcriptOf(runtime, sessionId)).toEqual(concurrent);
    });

    it('tags a direct (compaction) transcript change as transcript-conflict', async () => {
        const scripted = scriptedPreset('regen', respond(['never used']));
        const runtime = runtimeOf(tempRoot('code-digest'), scripted.preset);
        const sessionId = await createSession(runtime);
        const guard = runtime.store.threadTranscriptGuard(sessionId, THREAD);
        const before = await transcriptOf(runtime, sessionId);

        // A write through the harness API is what the compaction plugin does: neither the
        // store generation nor the hub revision moves, so only the digest can see it.
        runtime.store
            .liveSession(sessionId)
            .harness.setThreadMessages(
                THREAD,
                before.map((entry, index) => (index === 2 ? { ...entry, content: 'compacted edit' } : entry))
            );

        const error = await refusalOf(() =>
            runtime.store.replaceThreadTranscriptEntry(sessionId, THREAD, {
                messageId: 'msg-3',
                replacement: { role: 'assistant', content: 'replacement', messageId: 'msg-3' },
                expectedRevision: 1,
                expectedGeneration: guard.generation,
                expectedFingerprint: guard.fingerprint,
                revisionOf: () => 1
            })
        );

        expect({ status: error.status, code: error.code, message: error.message }).toEqual({
            status: 409,
            code: 'transcript-conflict',
            message: 'This transcript changed during the regeneration; re-read before regenerating.'
        });
    });

    it('tags a running conversation with thread-running', async () => {
        const scripted = scriptedPreset('regen', respond(['never used']));
        const runtime = runtimeOf(tempRoot('code-running'), scripted.preset);
        const sessionId = await createSession(runtime);
        const guard = runtime.store.threadTranscriptGuard(sessionId, THREAD);
        const session = runtime.store.liveSession(sessionId);

        // The live-work gate reads the lane's active turn; a placeholder value is enough to
        // reach the refusal, and the code is what the streaming route reports.
        session.lanes.set(THREAD, { active: { turn: { id: 'fake' } } } as never);

        const error = await refusalOf(() =>
            runtime.store.replaceThreadTranscriptEntry(sessionId, THREAD, {
                messageId: 'msg-3',
                replacement: { role: 'assistant', content: 'replacement', messageId: 'msg-3' },
                expectedRevision: 1,
                expectedGeneration: guard.generation,
                expectedFingerprint: guard.fingerprint,
                revisionOf: () => 1
            })
        );

        session.lanes.delete(THREAD);

        expect({ status: error.status, code: error.code }).toEqual({ status: 409, code: 'thread-running' });
    });

    it('tags a harness without the transcript write with transcript-unsupported', async () => {
        const scripted = scriptedPreset('regen', respond(['never used']));
        const runtime = runtimeOf(tempRoot('code-unsupported'), scripted.preset);
        const sessionId = await createSession(runtime);
        const harness = runtime.store.liveSession(sessionId).harness as unknown as {
            setThreadMessages?: unknown;
        };
        const original = harness.setThreadMessages;

        const guard = runtime.store.threadTranscriptGuard(sessionId, THREAD);

        harness.setThreadMessages = undefined;

        try {
            const error = await refusalOf(() =>
                runtime.store.replaceThreadTranscriptEntry(sessionId, THREAD, {
                    messageId: 'msg-3',
                    replacement: { role: 'assistant', content: 'replacement', messageId: 'msg-3' },
                    expectedRevision: 1,
                    expectedGeneration: guard.generation,
                    expectedFingerprint: guard.fingerprint,
                    revisionOf: () => 1
                })
            );

            expect({ status: error.status, code: error.code, message: error.message }).toEqual({
                status: 409,
                code: 'transcript-unsupported',
                message: `This session's harness does not support replacing a thread transcript.`
            });
        } finally {
            harness.setThreadMessages = original;
        }
    });
});

describe('regenerate previewTranscript seam (T1)', () => {
    it('sends the host-shaped request and writes only the regenerated entry', async () => {
        const contexts: HarnessPreviewTranscriptContext[] = [];
        const scripted = scriptedPreset('regen-shaped', respond(['shaped answer']), {
            previewTranscript: (context) => {
                contexts.push(context);

                return {
                    transcript: [{ role: 'system', content: 'injected preload' }, ...context.transcript]
                };
            }
        });
        const runtime = runtimeOf(tempRoot('shaped'), scripted.preset);
        const threadId = `agent:${scripted.preset.name}`;
        const sessionId = await createSession(runtime, SEED, 'regen-shaped');

        const frames = await runStream(await regenerateCall(runtime, sessionId, { message_id: 'msg-3' }, threadId));

        // The request carries the host block before the target's prefix, and the shaper saw the
        // exact thread identity + projected prefix the route had.
        expect(plain(scripted.requests[0]?.messages ?? [])).toEqual([
            { role: 'system', content: 'injected preload' },
            { role: 'system', content: 'sys' },
            { role: 'user', content: 'question one' }
        ]);
        expect(contexts).toEqual([
            {
                agent: 'regen-shaped',
                threadId,
                transcript: [
                    { role: 'system', content: 'sys' },
                    { role: 'user', content: 'question one' }
                ]
            }
        ]);
        expect(frames[frames.length - 1]).toMatchObject({
            type: 'done',
            message: { content: 'shaped answer' }
        });

        // The committed transcript is unchanged except for the ONE regenerated entry.
        expect(plain(await transcriptOf(runtime, sessionId, threadId))).toEqual([
            { role: 'system', content: 'sys' },
            { role: 'user', content: 'question one' },
            { role: 'assistant', content: 'shaped answer' },
            { role: 'user', content: 'question two' },
            { role: 'assistant', content: 'old answer two' }
        ]);
    });

    it('refuses the generation before any provider request when the shaper stops', async () => {
        const scripted = scriptedPreset('regen-stop', respond(['never used']), {
            previewTranscript: () => ({ stop: '[test] the selected source is gone' })
        });
        const runtime = runtimeOf(tempRoot('stop'), scripted.preset);
        const threadId = `agent:${scripted.preset.name}`;
        const sessionId = await createSession(runtime, SEED, 'regen-stop');
        const before = plain(await transcriptOf(runtime, sessionId, threadId));

        const frames = await runStream(await regenerateCall(runtime, sessionId, { message_id: 'msg-3' }, threadId));

        expect(frames).toEqual([
            { type: 'error', error: { message: '[test] the selected source is gone', code: 'preload-unavailable' } }
        ]);
        expect(scripted.requests).toEqual([]);
        expect(plain(await transcriptOf(runtime, sessionId, threadId))).toEqual(before);
    });
});
