// R4: the no-write chat sampling route, server half.
//
// WHAT IS PINNED HERE (the acceptance contract of `POST /sessions/{session_id}/sample`):
//   1. the provider request is the addressed conversation's COMPLETE committed history,
//      projected by the regenerate preview rules (canonical fields stripped, excluded
//      entries withheld, withheld reasoning omitted, tool calls paired with request-only
//      placeholders), followed by the caller's `messages` in exactly the order given;
//   2. an empty `messages` array is legal and is a pure "continue this history" sample;
//   3. the JSON answer is the exact `{ content, reasoning?, model, usage? }` projection,
//      with a blank reasoning block omitted rather than sent as `""`;
//   4. NOTHING is written: the source transcript, conversation roster, turn roster, and
//      every relevant revision counter are identical before and after a successful sample;
//   5. malformed bodies (missing/blank `thread_id`, missing/non-array `messages`,
//      non-object entries, unknown fields, a non-user/assistant role, a non-string
//      content) are 400 refusals with their exact sentences and make NO provider request;
//   6. an unknown conversation is a 404 and an unreadable transcript is a 422, both with
//      no provider request;
//   7. the host `previewTranscript` shaper is applied exactly as the regenerate route
//      applies it: it sees the projected history plus the appended entries, its rewritten
//      transcript is what the provider receives, `{ stop }` refuses with 422 before any
//      request, and a shaper that throws is an unclassified 500;
//   8. a provider failure is a 502 error envelope (the JSON route's status channel) and
//      changes nothing, while an empty generated answer is a 422 refusal;
//   9. the generated contract publishes the exact path template and client builder the
//      dashboard dials.
//
// Conventions follow ./regenerate.test.ts: injected scripted presets (no provider, no
// network), a real database root under repo-root `Temp/`, and every expected value written
// out exactly. The route is exercised through `runtime.api` (the transport-neutral
// dispatcher), with `searchParams` passed as its own channel exactly as the HTTP adapters do.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { agent, harness } from '../engine/harness';
import type {
    HarnessConfiguration,
    HarnessMessage,
    HarnessPreviewTranscriptContext,
    HarnessProgress,
    HarnessStreamEvent,
    HarnessStreamRequest,
    HarnessStreamTool,
    HarnessToolCall,
    HarnessUsage
} from '../engine/harness';
import { HARNESS_PATH_TEMPLATES, HARNESS_ROUTES } from '../engine/shared/harness-api';
import type { SampleStreamFrame, SampleThreadMessage } from '../engine/shared/harness-api';
import { HarnessError } from '../engine/util';
import { threadKey } from './api-reads';
import { createHarnessRegistry, createToolCatalogue, createWebSearchCatalogueEntry } from './harnesses';
import type { HarnessPreset, RunnerSettings } from './harnesses/types';
import { createHarnessRuntime } from './runtime';
import type { HarnessRuntime } from './runtime';
import { sampleAnswerOf, sampleFailureOf, sampleTranscriptOf } from './sample';

const PACKAGE_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const REPO_ROOT = path.resolve(PACKAGE_ROOT, '../../..');
const SCRATCH_ROOT = path.join(REPO_ROOT, 'Temp', 'T1-sample');

fs.mkdirSync(SCRATCH_ROOT, { recursive: true });

const roots: string[] = [];

const tempRoot = (label: string): string => {
    const root = fs.mkdtempSync(path.join(SCRATCH_ROOT, `sample-${label}-`));
    roots.push(root);

    return root;
};

afterAll(() => {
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

const THREAD = 'agent:sample';

// The conversation every route scenario starts from. The seed writer mints `msg-1`..`msg-3`.
const SEED: HarnessMessage[] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'question one' },
    { role: 'assistant', content: 'old answer one' }
];

const SEEDED: HarnessMessage[] = SEED.map((entry, index) => ({ ...entry, messageId: `msg-${index + 1}` }));

const CALL: HarnessToolCall = { id: 'call-1', name: 'read', arguments: '{"path":"a"}' };

const WITHHELD_PLACEHOLDER_CONTENT = JSON.stringify({
    status: 'withheld',
    callId: 'call-1',
    name: 'read',
    note: 'The result of this tool call is withheld from your context, so its content is not available to you. The call already finished; do not re-run it just because the answer is missing.'
});

type SeenRequest = {
    model: string;
    messages: HarnessMessage[];
    tools: HarnessStreamTool[];
};

type Scripted = {
    preset: HarnessPreset;
    requests: SeenRequest[];
};

type ScriptedOptions = {
    // T1: the same generic host seam the regenerate route applies to its preview request.
    previewTranscript?: HarnessConfiguration['previewTranscript'];
};

/**
 * One scripted preset whose transport records every provider request and delegates the
 * answer to `script`. `retry` is deliberately tiny so a terminal provider failure makes
 * exactly one request and the test stays fast.
 */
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
                            // Detached copy: the test's expected value is fixed before a later
                            // request can rewrite the recorded array.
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

/** A plain successful answer, one text delta per chunk, with optional usage. */
const respond = (chunks: string[], usage?: HarnessUsage) =>
    async function* (): AsyncGenerator<HarnessStreamEvent> {
        for (const delta of chunks) yield { type: 'text', delta };
        yield { type: 'done', stopReason: 'stop', toolCalls: [], ...(usage === undefined ? {} : { usage }) };
    };

/** A successful answer that also carries reasoning text. */
const respondWithReasoning = (reasoning: string, chunk: string, usage?: HarnessUsage) =>
    async function* (): AsyncGenerator<HarnessStreamEvent> {
        yield { type: 'reasoning', delta: reasoning };
        yield { type: 'text', delta: chunk };
        yield { type: 'done', stopReason: 'stop', toolCalls: [], ...(usage === undefined ? {} : { usage }) };
    };

/** A terminal provider failure. */
const fail = (message: string, code?: string) =>
    async function* (): AsyncGenerator<HarnessStreamEvent> {
        yield { type: 'error', message, ...(code === undefined ? {} : { code }) };
    };

const runtimeOf = (root: string, preset: HarnessPreset): HarnessRuntime =>
    createHarnessRuntime({
        root,
        settings: SETTINGS,
        defaults: DEFAULTS,
        registry: createHarnessRegistry([preset]),
        catalogue: CATALOGUE,
        loadEnvironment: false
    });

type JsonAnswer = { status: number; body: Record<string, any> };

const call = async (
    runtime: HarnessRuntime,
    method: string,
    pathname: string,
    body: unknown = {}
): Promise<JsonAnswer> => {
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

const createSession = async (runtime: HarnessRuntime, messages: HarnessMessage[] = SEED): Promise<string> => {
    const created = await call(runtime, 'POST', HARNESS_ROUTES.sessions(), { harness: 'sample', messages });

    expect(created.status).toBe(201);

    return created.body.session.id as string;
};

const sampleCall = (runtime: HarnessRuntime, sessionId: string, body: unknown) =>
    call(runtime, 'POST', HARNESS_ROUTES.sessionsBySessionIdSample(sessionId), body);

// R4 streaming: the SSE arm of the same route. Like regenerate, validation happens before
// the stream opens, so the dispatcher answers `{kind:'json'}` for every pre-stream refusal
// and `{kind:'stream'}` only once the request is approved.
const sampleStreamCall = (runtime: HarnessRuntime, sessionId: string, body: unknown) =>
    runtime.api({
        method: 'POST',
        pathname: HARNESS_ROUTES.sessionsBySessionIdSampleStream(sessionId),
        mount: '/v1/harness',
        readBody: async <T>() => body as T
    });

// Drive one stream arm to completion and collect its frames. The signal is the CONSUMER's
// (the writer's abort wiring feeds the same controller in production).
const runStream = async (
    result: Awaited<ReturnType<typeof sampleStreamCall>>,
    signal?: AbortSignal
): Promise<SampleStreamFrame[]> => {
    if (result.kind !== 'stream') throw new Error('expected the sample route to open a stream');

    const frames: SampleStreamFrame[] = [];
    const controller = new AbortController();

    await result.start(async (item) => {
        frames.push(item as SampleStreamFrame);
    }, signal ?? controller.signal);

    return frames;
};

// One reusable gate: the abort test parks the scripted transport until the consumer hangs up.
const gateOf = (): { wait: Promise<void>; release: () => void } => {
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
        release = resolve;
    });

    return { wait, release };
};

const transcriptOf = async (runtime: HarnessRuntime, sessionId: string): Promise<HarnessMessage[]> => {
    const page = await call(
        runtime,
        'GET',
        `${HARNESS_ROUTES.sessionsBySessionIdThreadsByThreadIdTranscriptMessages(sessionId, THREAD)}?limit=100`
    );

    expect(page.status).toBe(200);

    return page.body.items as HarnessMessage[];
};

// Every counter a write COULD move on this route. A sample is expected to move none.
const revisionSnapshot = (runtime: HarnessRuntime, sessionId: string) => ({
    session: runtime.events.getRevision('session', sessionId),
    turns: runtime.events.getRevision('turns', sessionId),
    threads: runtime.events.getRevision('threads', sessionId),
    thread: runtime.events.getRevision('thread', threadKey(sessionId, THREAD)),
    transcript: runtime.events.getRevision('transcript', threadKey(sessionId, THREAD)),
    transcriptMessages: runtime.events.getRevision('transcript_messages', threadKey(sessionId, THREAD))
});

describe('sample pure helpers', () => {
    it('projects the complete history and appends the request entries verbatim, in order', () => {
        const history: HarnessMessage[] = [
            { role: 'system', content: 'sys', messageId: 'msg-1' },
            { role: 'assistant', content: 'hidden answer', included: false, messageId: 'msg-2' },
            { role: 'user', content: 'shown question', attachments: [], messageId: 'msg-3' },
            {
                role: 'assistant',
                content: 'calling the tool',
                toolCalls: [CALL],
                reasoning: 'withheld thinking',
                reasoningIncluded: false,
                messageId: 'msg-4'
            },
            {
                role: 'tool',
                content: 'hidden result',
                toolCallId: 'call-1',
                name: 'read',
                outcome: 'completed',
                included: false,
                messageId: 'msg-5'
            }
        ];
        const appended: SampleThreadMessage[] = [
            { role: 'user', content: 'field draft' },
            { role: 'assistant', content: '' }
        ];

        expect(sampleTranscriptOf(history, appended)).toEqual([
            { role: 'system', content: 'sys' },
            { role: 'user', content: 'shown question', attachments: [] },
            { role: 'assistant', content: 'calling the tool', toolCalls: [CALL] },
            {
                role: 'tool',
                content: WITHHELD_PLACEHOLDER_CONTENT,
                toolCallId: 'call-1',
                name: 'read'
            },
            { role: 'user', content: 'field draft' },
            { role: 'assistant', content: '' }
        ]);
    });

    it('projects the answer exactly, omitting absent metadata instead of inventing it', () => {
        const usage: HarnessUsage = { input: 1, output: 2, total: 3 };

        expect(sampleAnswerOf({ content: 'answer', reasoning: '', model: 'scripted/test', usage: undefined })).toEqual({
            content: 'answer',
            model: 'scripted/test'
        });
        expect(sampleAnswerOf({ content: 'answer', reasoning: 'think', model: 'scripted/test', usage })).toEqual({
            content: 'answer',
            reasoning: 'think',
            model: 'scripted/test',
            usage: { input: 1, output: 2, total: 3 }
        });
    });

    it('maps provider failures to 502, context overflow to 422, and unknown failures to 500', () => {
        expect(sampleFailureOf(new HarnessError('provider went away', { code: 'provider-connection' }))).toEqual({
            status: 502,
            message: 'provider went away'
        });
        expect(sampleFailureOf(new HarnessError('input too long', { code: 'context-overflow' }))).toEqual({
            status: 422,
            message: 'input too long'
        });
        expect(sampleFailureOf(new Error('boom'))).toEqual({ status: 500, message: 'boom' });
    });
});

describe('sample generated contract', () => {
    it('publishes the exact path template and client builder', () => {
        expect(HARNESS_PATH_TEMPLATES.sessionsBySessionIdSample).toBe('/v1/harness/sessions/{session_id}/sample');
        expect(HARNESS_ROUTES.sessionsBySessionIdSample('session-1')).toBe('/v1/harness/sessions/session-1/sample');
        // R4 streaming: the sibling SSE template, and it renders like every other session child.
        expect(HARNESS_PATH_TEMPLATES.sessionsBySessionIdSampleStream).toBe(
            '/v1/harness/sessions/{session_id}/sample/stream'
        );
        expect(HARNESS_ROUTES.sessionsBySessionIdSampleStream('session-1')).toBe(
            '/v1/harness/sessions/session-1/sample/stream'
        );
    });
});

describe('sample endpoint', () => {
    it('appends both roles to the exact projected history and answers without writing anything', async () => {
        const usage: HarnessUsage = { input: 1, output: 2, total: 3 };
        const scripted = scriptedPreset(
            'sample',
            respondWithReasoning('generated thinking', 'generated answer', usage)
        );
        const runtime = runtimeOf(tempRoot('success'), scripted.preset);
        const sessionId = await createSession(runtime);
        const beforeTranscript = await transcriptOf(runtime, sessionId);
        const beforeRevisions = revisionSnapshot(runtime, sessionId);
        const beforeThreads = runtime.store.liveSession(sessionId).harness.threads().length;

        expect(beforeTranscript).toEqual(SEEDED);

        const answer = await sampleCall(runtime, sessionId, {
            thread_id: THREAD,
            messages: [
                { role: 'user', content: 'field draft' },
                { role: 'assistant', content: 'prior proposed answer' },
                // A blank string is a legal provider message and must survive untouched.
                { role: 'user', content: '' }
            ]
        });

        expect(answer.status).toBe(200);
        expect(answer.body).toEqual({
            session_id: sessionId,
            thread_id: THREAD,
            message: {
                content: 'generated answer',
                reasoning: 'generated thinking',
                model: 'scripted/test',
                usage: { input: 1, output: 2, total: 3 }
            }
        });

        // THE PROVIDER SAW EXACTLY the projected committed history plus the appended entries.
        expect(scripted.requests).toEqual([
            {
                model: 'scripted/test',
                messages: [
                    { role: 'system', content: 'sys' },
                    { role: 'user', content: 'question one' },
                    { role: 'assistant', content: 'old answer one' },
                    { role: 'user', content: 'field draft' },
                    { role: 'assistant', content: 'prior proposed answer' },
                    { role: 'user', content: '' }
                ] as HarnessMessage[],
                tools: []
            }
        ]);

        // NO-WRITE INVARIANT: the transcript, roster, turn ledger and every counter are identical.
        expect(await transcriptOf(runtime, sessionId)).toEqual(beforeTranscript);
        expect(runtime.store.liveSession(sessionId).harness.threads().length).toBe(beforeThreads);
        expect(runtime.store.liveSession(sessionId).turns).toEqual([]);
        expect(revisionSnapshot(runtime, sessionId)).toEqual(beforeRevisions);

        const turns = await call(runtime, 'GET', HARNESS_ROUTES.sessionsBySessionIdTurns(sessionId));

        expect(turns.body.items).toEqual([]);
    });

    it('accepts an empty messages array and samples the projected history alone', async () => {
        const scripted = scriptedPreset('sample', respond(['bare sample']));
        const runtime = runtimeOf(tempRoot('empty-messages'), scripted.preset);
        const sessionId = await createSession(runtime);
        const before = await transcriptOf(runtime, sessionId);

        const answer = await sampleCall(runtime, sessionId, { thread_id: THREAD, messages: [] });

        expect(answer).toEqual({
            status: 200,
            body: {
                session_id: sessionId,
                thread_id: THREAD,
                message: { content: 'bare sample', model: 'scripted/test' }
            }
        });
        expect(scripted.requests).toEqual([
            {
                model: 'scripted/test',
                messages: [
                    { role: 'system', content: 'sys' },
                    { role: 'user', content: 'question one' },
                    { role: 'assistant', content: 'old answer one' }
                ] as HarnessMessage[],
                tools: []
            }
        ]);
        expect(await transcriptOf(runtime, sessionId)).toEqual(before);
    });

    it('applies the optional model override to one sample only and leaves the conversation model untouched', async () => {
        const scripted = scriptedPreset('sample', respond(['override answer']));
        const runtime = runtimeOf(tempRoot('model'), scripted.preset);
        const sessionId = await createSession(runtime);
        const beforeTranscript = await transcriptOf(runtime, sessionId);
        const beforeRevisions = revisionSnapshot(runtime, sessionId);
        // The one configured/live model this route must never move.
        const ownerModel = runtime.store.liveSession(sessionId).harness.agents.sample.model();

        expect(ownerModel).toBe('scripted/test');

        // Present and padded: the trimmed id is what reaches the provider and the answer metadata.
        const overridden = await sampleCall(runtime, sessionId, {
            thread_id: THREAD,
            messages: [],
            model: '  override/model  '
        });

        expect(overridden).toEqual({
            status: 200,
            body: {
                session_id: sessionId,
                thread_id: THREAD,
                message: { content: 'override answer', model: 'override/model' }
            }
        });
        expect(scripted.requests[0]!.model).toBe('override/model');

        // A following sample WITHOUT the field uses the conversation's own model again: the
        // override lived on the transient preview brain, not on the session or the thread agent.
        const next = await sampleCall(runtime, sessionId, { thread_id: THREAD, messages: [] });

        expect(next).toEqual({
            status: 200,
            body: {
                session_id: sessionId,
                thread_id: THREAD,
                message: { content: 'override answer', model: 'scripted/test' }
            }
        });
        expect(scripted.requests[1]!.model).toBe('scripted/test');

        // NO source/session-model/transcript/revision write survives either sample.
        expect(runtime.store.liveSession(sessionId).harness.agents.sample.model()).toBe('scripted/test');
        expect(await transcriptOf(runtime, sessionId)).toEqual(beforeTranscript);
        expect(revisionSnapshot(runtime, sessionId)).toEqual(beforeRevisions);
    });

    it('projects excluded entries and withheld reasoning out of the request prefix', async () => {
        const flagSeed: HarnessMessage[] = [
            { role: 'system', content: 'sys' },
            { role: 'user', content: 'shown question' },
            { role: 'assistant', content: 'hidden answer', included: false },
            { role: 'user', content: 'second question' },
            { role: 'assistant', content: 'shown answer', reasoning: 'withheld thinking', reasoningIncluded: false }
        ];
        const scripted = scriptedPreset('sample', respond(['projected answer']));
        const runtime = runtimeOf(tempRoot('flags'), scripted.preset);
        const sessionId = await createSession(runtime, flagSeed);

        const answer = await sampleCall(runtime, sessionId, { thread_id: THREAD, messages: [] });

        expect(answer.status).toBe(200);
        expect(scripted.requests[0]!.messages).toEqual([
            { role: 'system', content: 'sys' },
            { role: 'user', content: 'shown question' },
            { role: 'user', content: 'second question' },
            { role: 'assistant', content: 'shown answer' }
        ]);
    });

    it('refuses every malformed body with its exact sentence and makes no provider request', async () => {
        const scripted = scriptedPreset('sample', respond(['never requested']));
        const runtime = runtimeOf(tempRoot('malformed'), scripted.preset);
        const sessionId = await createSession(runtime);

        const cases: { body: unknown; status: number; message: string }[] = [
            {
                body: {},
                status: 400,
                message: 'A sample request requires a non-empty "thread_id" string.'
            },
            {
                body: { messages: [] },
                status: 400,
                message: 'A sample request requires a non-empty "thread_id" string.'
            },
            {
                body: { thread_id: '   ', messages: [] },
                status: 400,
                message: 'A sample request requires a non-empty "thread_id" string.'
            },
            {
                body: { thread_id: 7, messages: [] },
                status: 400,
                message: 'A sample request requires a non-empty "thread_id" string.'
            },
            {
                body: { thread_id: THREAD },
                status: 400,
                message: 'A sample request requires a "messages" array.'
            },
            {
                body: { thread_id: THREAD, messages: {} },
                status: 400,
                message: 'A sample request requires a "messages" array.'
            },
            {
                body: { thread_id: THREAD, messages: ['user'] },
                status: 400,
                message: '"messages[0]" must be an object with "role" and "content".'
            },
            {
                body: { thread_id: THREAD, messages: [{ role: 'system', content: 'x' }] },
                status: 400,
                message: '"messages[0].role" must be "user" or "assistant".'
            },
            {
                body: { thread_id: THREAD, messages: [{ role: 'assistant', content: 7 }] },
                status: 400,
                message: '"messages[0].content" must be a string.'
            },
            {
                body: { thread_id: THREAD, messages: [{ role: 'user' }] },
                status: 400,
                message: '"messages[0].content" must be a string.'
            },
            {
                body: { thread_id: THREAD, messages: [{ role: 'user', content: 'x', extra: true }] },
                status: 400,
                message: 'Unknown field "extra" in "messages[0]". Allowed fields: role, content.'
            },
            {
                body: { thread_id: THREAD, messages: [], model: '' },
                status: 400,
                message: '"model" must be a non-empty string when present.'
            },
            {
                body: { thread_id: THREAD, messages: [], model: '   ' },
                status: 400,
                message: '"model" must be a non-empty string when present.'
            },
            {
                body: { thread_id: THREAD, messages: [], model: 7 },
                status: 400,
                message: '"model" must be a non-empty string when present.'
            },
            {
                body: { thread_id: THREAD, messages: [], modle: 'typo' },
                status: 400,
                message: 'Unknown field "modle". Allowed fields: thread_id, messages, model.'
            },
            {
                body: null,
                status: 400,
                message: 'The request body must be a JSON object.'
            },
            {
                body: { thread_id: 'missing', messages: [] },
                status: 404,
                message: `Unknown thread "missing" in session "${sessionId}".`
            }
        ];

        for (const { body, status, message } of cases) {
            expect(await sampleCall(runtime, sessionId, body)).toEqual({ status, body: { error: { message } } });
        }

        expect(scripted.requests).toEqual([]);
    });

    it('refuses an unreadable transcript with 422 and makes no provider request', async () => {
        const scripted = scriptedPreset('sample', respond(['never requested']));
        const runtime = runtimeOf(tempRoot('unreadable'), scripted.preset);
        const sessionId = await createSession(runtime);

        // A structurally broken document is stored RAW as unreadable (the transcript PUT
        // contract), which is exactly the source state this route must refuse.
        const written = await call(
            runtime,
            'PUT',
            HARNESS_ROUTES.sessionsBySessionIdThreadsByThreadIdTranscript(sessionId, THREAD),
            { messages: [{ role: 'nonsense', content: 'x' }] }
        );

        expect(written.status).toBe(200);
        expect(written.body.accepted_as).toBe('raw');

        expect(await sampleCall(runtime, sessionId, { thread_id: THREAD, messages: [] })).toEqual({
            status: 422,
            body: {
                error: {
                    message: `Thread "${THREAD}" has an unreadable transcript; repair it before sampling a reply.`
                }
            }
        });
        expect(scripted.requests).toEqual([]);
    });

    it('applies the host preview shaper to the projected history plus the appended entries', async () => {
        const seen: HarnessPreviewTranscriptContext[] = [];
        const scripted = scriptedPreset('sample', respond(['shaped answer']), {
            previewTranscript: (context) => {
                seen.push(context);

                return { transcript: [{ role: 'system', content: 'preloaded context' }, ...context.transcript] };
            }
        });
        const runtime = runtimeOf(tempRoot('shaper'), scripted.preset);
        const sessionId = await createSession(runtime);

        const answer = await sampleCall(runtime, sessionId, {
            thread_id: THREAD,
            messages: [{ role: 'user', content: 'field draft' }]
        });

        expect(answer.status).toBe(200);
        expect(seen).toEqual([
            {
                agent: 'sample',
                threadId: THREAD,
                transcript: [
                    { role: 'system', content: 'sys' },
                    { role: 'user', content: 'question one' },
                    { role: 'assistant', content: 'old answer one' },
                    { role: 'user', content: 'field draft' }
                ]
            }
        ]);
        expect(scripted.requests[0]!.messages).toEqual([
            { role: 'system', content: 'preloaded context' },
            { role: 'system', content: 'sys' },
            { role: 'user', content: 'question one' },
            { role: 'assistant', content: 'old answer one' },
            { role: 'user', content: 'field draft' }
        ]);
    });

    it('refuses the generation before any provider request when the shaper stops', async () => {
        const scripted = scriptedPreset('sample', respond(['never requested']), {
            previewTranscript: () => ({ stop: 'The selected preload source is missing.' })
        });
        const runtime = runtimeOf(tempRoot('shaper-stop'), scripted.preset);
        const sessionId = await createSession(runtime);

        expect(await sampleCall(runtime, sessionId, { thread_id: THREAD, messages: [] })).toEqual({
            status: 422,
            body: { error: { message: 'The selected preload source is missing.' } }
        });
        expect(scripted.requests).toEqual([]);
    });

    it('reports a shaper that throws as an unclassified 500 before any provider request', async () => {
        const scripted = scriptedPreset('sample', respond(['never requested']), {
            previewTranscript: () => {
                throw new Error('shaper broke');
            }
        });
        const runtime = runtimeOf(tempRoot('shaper-throw'), scripted.preset);
        const sessionId = await createSession(runtime);

        expect(await sampleCall(runtime, sessionId, { thread_id: THREAD, messages: [] })).toEqual({
            status: 500,
            body: { error: { message: 'shaper broke' } }
        });
        expect(scripted.requests).toEqual([]);
    });

    it('reports a provider failure as 502 and leaves the transcript and counters unchanged', async () => {
        const scripted = scriptedPreset('sample', fail('provider refused the request', 'provider-rejected'));
        const runtime = runtimeOf(tempRoot('provider-failure'), scripted.preset);
        const sessionId = await createSession(runtime);
        const beforeTranscript = await transcriptOf(runtime, sessionId);
        const beforeRevisions = revisionSnapshot(runtime, sessionId);

        expect(await sampleCall(runtime, sessionId, { thread_id: THREAD, messages: [] })).toEqual({
            status: 502,
            body: { error: { message: 'provider refused the request' } }
        });
        expect(scripted.requests).toHaveLength(1);
        expect(await transcriptOf(runtime, sessionId)).toEqual(beforeTranscript);
        expect(revisionSnapshot(runtime, sessionId)).toEqual(beforeRevisions);
    });

    it('refuses an empty generated answer with 422 and writes nothing', async () => {
        const scripted = scriptedPreset('sample', respond(['   ']));
        const runtime = runtimeOf(tempRoot('empty-answer'), scripted.preset);
        const sessionId = await createSession(runtime);
        const beforeTranscript = await transcriptOf(runtime, sessionId);
        const beforeRevisions = revisionSnapshot(runtime, sessionId);

        expect(await sampleCall(runtime, sessionId, { thread_id: THREAD, messages: [] })).toEqual({
            status: 422,
            body: { error: { message: 'The model returned an empty answer.' } }
        });
        expect(await transcriptOf(runtime, sessionId)).toEqual(beforeTranscript);
        expect(revisionSnapshot(runtime, sessionId)).toEqual(beforeRevisions);
    });
});

// R4 STREAMING ARM: the same no-write sample, delivered as `SampleStreamFrame` SSE.
//
// These tests drive the dispatcher's stream arm directly (the `runStream` helper), exactly
// like ./regenerate.test.ts: the bytes on the wire are the writer's
// (`createHarnessSseResponse`), and what is pinned HERE is the frame ordering, the exact
// frame bodies, the pre-stream JSON refusals, and the no-write invariant after a full run.
describe('sample stream endpoint', () => {
    it('streams exact deltas then the done aggregate, and writes nothing', async () => {
        const usage: HarnessUsage = { input: 1, output: 2, total: 3 };
        const scripted = scriptedPreset('sample', async function* () {
            yield { type: 'reasoning', delta: 'streamed thinking' };
            yield { type: 'text', delta: 'streamed ' };
            yield { type: 'text', delta: 'answer' };
            yield { type: 'done', stopReason: 'stop', toolCalls: [], usage };
        });
        const runtime = runtimeOf(tempRoot('stream-success'), scripted.preset);
        const sessionId = await createSession(runtime);
        const beforeTranscript = await transcriptOf(runtime, sessionId);
        const beforeRevisions = revisionSnapshot(runtime, sessionId);
        const beforeThreads = runtime.store.liveSession(sessionId).harness.threads().length;

        const frames = await runStream(
            await sampleStreamCall(runtime, sessionId, {
                thread_id: THREAD,
                messages: [
                    { role: 'user', content: 'field draft' },
                    { role: 'assistant', content: 'prior proposed answer' },
                    { role: 'user', content: '' }
                ]
            })
        );

        // EXACT frame sequence: one delta per text event (reasoning has no frame), then ONE
        // done with the public addresses and the aggregate. No revision: nothing was written.
        expect(frames).toEqual([
            { type: 'delta', delta: 'streamed ' },
            { type: 'delta', delta: 'answer' },
            {
                type: 'done',
                session_id: sessionId,
                thread_id: THREAD,
                message: {
                    content: 'streamed answer',
                    reasoning: 'streamed thinking',
                    model: 'scripted/test',
                    usage: { input: 1, output: 2, total: 3 }
                }
            }
        ]);

        // The provider request is the projected committed history plus the appended entries,
        // byte for byte what the JSON arm sends for the same inputs.
        expect(scripted.requests).toEqual([
            {
                model: 'scripted/test',
                messages: [
                    { role: 'system', content: 'sys' },
                    { role: 'user', content: 'question one' },
                    { role: 'assistant', content: 'old answer one' },
                    { role: 'user', content: 'field draft' },
                    { role: 'assistant', content: 'prior proposed answer' },
                    { role: 'user', content: '' }
                ] as HarnessMessage[],
                tools: []
            }
        ]);

        // NO-WRITE INVARIANT, asserted AFTER the stream completed.
        expect(await transcriptOf(runtime, sessionId)).toEqual(beforeTranscript);
        expect(runtime.store.liveSession(sessionId).harness.threads().length).toBe(beforeThreads);
        expect(runtime.store.liveSession(sessionId).turns).toEqual([]);
        expect(revisionSnapshot(runtime, sessionId)).toEqual(beforeRevisions);
    });

    it('emits reset at a retry boundary and done with the final attempt only', async () => {
        const scripted = scriptedPreset('sample', async function* (_request, attempt) {
            if (attempt === 0) {
                yield { type: 'text', delta: 'partial ' };
                yield { type: 'error', message: 'temporary failure' };
                return;
            }

            yield { type: 'text', delta: 'final answer' };
            yield { type: 'done', stopReason: 'stop', toolCalls: [] };
        });
        const runtime = runtimeOf(tempRoot('stream-retry'), scripted.preset);
        const sessionId = await createSession(runtime);

        const frames = await runStream(await sampleStreamCall(runtime, sessionId, { thread_id: THREAD, messages: [] }));

        expect(frames).toEqual([
            { type: 'delta', delta: 'partial ' },
            { type: 'reset' },
            { type: 'delta', delta: 'final answer' },
            {
                type: 'done',
                session_id: sessionId,
                thread_id: THREAD,
                message: { content: 'final answer', model: 'scripted/test' }
            }
        ]);
        // The engine retried exactly once; the failed attempt's text is not the aggregate.
        expect(scripted.requests).toHaveLength(2);
    });

    it('emits an empty-answer error frame instead of a done with empty content', async () => {
        const scripted = scriptedPreset('sample', respond(['   ']));
        const runtime = runtimeOf(tempRoot('stream-empty'), scripted.preset);
        const sessionId = await createSession(runtime);
        const beforeTranscript = await transcriptOf(runtime, sessionId);
        const beforeRevisions = revisionSnapshot(runtime, sessionId);

        const frames = await runStream(await sampleStreamCall(runtime, sessionId, { thread_id: THREAD, messages: [] }));

        // The whitespace text still streamed; the terminal frame refuses it as an answer.
        expect(frames).toEqual([
            { type: 'delta', delta: '   ' },
            {
                type: 'error',
                error: { message: 'The model returned an empty answer.', code: 'empty-answer' }
            }
        ]);
        expect(await transcriptOf(runtime, sessionId)).toEqual(beforeTranscript);
        expect(revisionSnapshot(runtime, sessionId)).toEqual(beforeRevisions);
    });

    it('emits a provider-failed error frame and writes nothing', async () => {
        const scripted = scriptedPreset('sample', fail('provider refused the request', 'provider-rejected'));
        const runtime = runtimeOf(tempRoot('stream-provider-failure'), scripted.preset);
        const sessionId = await createSession(runtime);
        const beforeTranscript = await transcriptOf(runtime, sessionId);
        const beforeRevisions = revisionSnapshot(runtime, sessionId);

        const frames = await runStream(await sampleStreamCall(runtime, sessionId, { thread_id: THREAD, messages: [] }));

        expect(frames).toEqual([
            {
                type: 'error',
                error: { message: 'provider refused the request', code: 'provider-failed' }
            }
        ]);
        expect(await transcriptOf(runtime, sessionId)).toEqual(beforeTranscript);
        expect(revisionSnapshot(runtime, sessionId)).toEqual(beforeRevisions);
    });

    it('aborts silently on a consumer disconnect and leaves everything unchanged', async () => {
        const gate = gateOf();
        const scripted = scriptedPreset('sample', async function* (request) {
            yield { type: 'text', delta: 'partial' };
            await gate.wait;

            // Once the consumer is gone the run is cancelled by its signal; throwing an abort
            // is what a transport that honours the signal does, and the route must swallow it.
            if (request.signal?.aborted === true) throw new DOMException('aborted', 'AbortError');

            yield { type: 'done', stopReason: 'stop', toolCalls: [] };
        });
        const runtime = runtimeOf(tempRoot('stream-abort'), scripted.preset);
        const sessionId = await createSession(runtime);
        const beforeTranscript = await transcriptOf(runtime, sessionId);
        const beforeRevisions = revisionSnapshot(runtime, sessionId);
        const controller = new AbortController();
        const result = await sampleStreamCall(runtime, sessionId, { thread_id: THREAD, messages: [] });

        if (result.kind !== 'stream') throw new Error('expected a stream');

        const frames: SampleStreamFrame[] = [];

        await result.start(async (item) => {
            frames.push(item as SampleStreamFrame);

            if ((item as SampleStreamFrame).type === 'delta') {
                controller.abort();
                gate.release();
            }
        }, controller.signal);

        // No error frame and no done: a disconnect is not a failure to report, and the client
        // keeps whatever text it already painted.
        expect(frames).toEqual([{ type: 'delta', delta: 'partial' }]);
        expect(await transcriptOf(runtime, sessionId)).toEqual(beforeTranscript);
        expect(revisionSnapshot(runtime, sessionId)).toEqual(beforeRevisions);
    });

    it('keeps every pre-stream refusal an ordinary JSON envelope', async () => {
        const scripted = scriptedPreset('sample', respond(['never requested']));
        const runtime = runtimeOf(tempRoot('stream-pre-stream'), scripted.preset);
        const sessionId = await createSession(runtime);

        // Narrow once per refusal: the dispatcher's JSON arm also carries the epoch header,
        // which is not this route's contract under test.
        const jsonOf = async (result: Awaited<ReturnType<typeof sampleStreamCall>>) => {
            if (result.kind !== 'json') throw new Error('expected a pre-stream JSON refusal');

            return { status: result.status, body: result.body };
        };

        // Malformed nested body: the JSON arm's exact 400 sentence, and no stream is opened.
        expect(
            await jsonOf(
                await sampleStreamCall(runtime, sessionId, {
                    thread_id: THREAD,
                    messages: [{ role: 'system', content: 'trusted?' }]
                })
            )
        ).toEqual({
            status: 400,
            body: { error: { message: '"messages[0].role" must be "user" or "assistant".' } }
        });

        // Unknown conversation.
        expect(
            await jsonOf(await sampleStreamCall(runtime, sessionId, { thread_id: 'missing', messages: [] }))
        ).toEqual({
            status: 404,
            body: { error: { message: `Unknown thread "missing" in session "${sessionId}".` } }
        });
        expect(scripted.requests).toEqual([]);

        // The shaper runs BEFORE the stream opens on this route, so `{ stop }` is a 422
        // envelope (not an error frame), and the provider is never asked.
        const stopping = scriptedPreset('sample', respond(['never requested']), {
            previewTranscript: () => ({ stop: 'The selected preload source is missing.' })
        });
        const stopRuntime = runtimeOf(tempRoot('stream-shaper-stop'), stopping.preset);
        const stopSession = await createSession(stopRuntime);

        expect(
            await jsonOf(await sampleStreamCall(stopRuntime, stopSession, { thread_id: THREAD, messages: [] }))
        ).toEqual({
            status: 422,
            body: { error: { message: 'The selected preload source is missing.' } }
        });
        expect(stopping.requests).toEqual([]);
    });
});
