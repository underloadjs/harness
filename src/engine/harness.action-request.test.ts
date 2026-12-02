// N6 runtime: actionRequest owner interaction.
//
// Contract pinned here:
//   - ROOT requests are answered only by `interaction.actionRequest`; without a
//     handler the tool fails specifically and NEVER selects `recommended`;
//   - a CHILD/FORK request is answered by a tool-free, one-iteration owner fork of
//     the immediate parent run, whose transcript contains the owner's FULL
//     history plus the requester's FULL history (earlier invocations included);
//   - the answer reaches the requesting model through the normal scheduler as one
//     tool result carrying the resolved label/description (or custom text);
//   - `action_request` is emitted before the host, `action_answer` before
//     `tool_result`; a cancellation/late host answer never becomes a fake answer;
//   - an invalid/blank owner answer is an explicit tool error, never a fallback to
//     the recommendation; at most ten requests may await an owner;
//   - ONE `questions[]` batch call fans out into N ordinary single-question requests
//     (N cards, N answer frames, ONE compact result in input order), reserves all N
//     pending slots atomically, waits for EVERY answer, and is delivered under the
//     larger batch result budget (ten 4,000-character answers arrive intact);
//   - executeTool refuses actionRequest because a manual call has no owner run.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agent, harness } from './index';
// Read verbatim from its own module (the internal-import convention
// src/harness.snapshot.test.ts uses), so the quoted-instruction wording cannot
// drift between the helper and the assertion.
import { quotedBranchSystemInstruction } from './core/branch';
// The REPLAY half of the partial-batch regression: the server folds a recorded turn
// with the same projector a reload uses, and derives the expired set the same way
// (`completed` minus `answered`; server/sessions.ts `expiredActionRequestIds`).
import { projectTurn } from '../server/turn-projector';
import { expiredActionRequestIds } from '../server/sessions';
import type { SessionTurn } from '../server/protocol';
import type { DisplayProjectContext } from '../shared/turn-display';
import type {
    Agent,
    HarnessActionChoice,
    HarnessActionRequest,
    HarnessActionRequestContext,
    HarnessEvent,
    HarnessMessage,
    HarnessStream,
    HarnessStreamEvent,
    HarnessStreamRequest
} from './index';

// Canonical transcript entries now carry a minted `messageId` (context T1,
// src/core/message-id.ts): a stable ADDRESS for a turn, i.e. an identity field like a
// timestamp rather than part of the content these assertions pin. Stripping it DEEPLY
// keeps every expected value here exactly what it was, and the id itself is pinned
// exactly where it is the subject: src/harness.inclusion.test.ts (minting, `entries`,
// addressing by id), src/harness.snapshot.test.ts (persistence and restore-without-ids)
// and src/harness.fork.test.ts (ids COPIED across a fork).
const withoutIds = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(withoutIds);

    if (typeof value === 'object' && value !== null) {
        const entries: [string, unknown][] = [];

        for (const [key, child] of Object.entries(value)) {
            // The only key dropped is the id; `undefined`-valued keys stay, so a
            // `toStrictEqual` comparison keeps its strictness about them.
            if (key === 'messageId') continue;
            entries.push([key, withoutIds(child)]);
        }

        return Object.fromEntries(entries);
    }

    return value;
};

const routed = (
    route: (request: HarnessStreamRequest) => HarnessStreamEvent[],
    seen?: HarnessStreamRequest[]
): HarnessStream =>
    async function* stream(request) {
        seen?.push(request);
        for (const frame of route(request)) yield frame;
    };

const answer = (text: string): HarnessStreamEvent[] => [
    { type: 'text', delta: text },
    { type: 'done', stopReason: 'stop', toolCalls: [] }
];

const calls = (
    ...toolCalls: Array<{ id: string; name: string; arguments: string }>
): HarnessStreamEvent[] => [{ type: 'done', stopReason: 'tool_calls', toolCalls }];

const call = (id: string, name: string, args: string): HarnessStreamEvent[] => [
    { type: 'done', stopReason: 'tool_calls', toolCalls: [{ id, name, arguments: args }] }
];

const latestUser = (request: HarnessStreamRequest): string => {
    for (let index = request.messages.length - 1; index >= 0; index -= 1) {
        const message = request.messages[index];
        if (message.role === 'user') return message.content;
    }
    return '';
};

const toolMessages = (request: HarnessStreamRequest) =>
    request.messages.filter(
        (message): message is Extract<HarnessMessage, { role: 'tool' }> => message.role === 'tool'
    );

// The canonical tool results a scripted turn can branch on.
//
// WHY THE PLACEHOLDER FILTER STILL EXISTS UNDER THE NEW CONTRACT: a run that owns an
// unsettled `actionRequest` no longer gets a turn at all (src/harness.ts
// `waitForActionRequests`), so the `{"status":"pending"}` projection of ITS OWN question
// never reaches a request — that placeholder used to be the whole point of this filter,
// and `src/harness.action-request-hold.test.ts` is what pins it away. The filter stays for
// the placeholder that legitimately still rides along: an ASYNC sibling such as the
// owner's `delegate` call, whose pending card the owner run is still prompted with while
// the child works. Without it, every script below would have to distinguish "the child
// answered" from "the child is still running but printed a pending card".
const realToolContents = (request: HarnessStreamRequest): string[] =>
    toolMessages(request)
        .map((message) => message.content)
        .filter((content) => !content.includes('"status":"pending"'));

const brain = (stream: HarnessStream): Agent =>
    agent({ model: 'merge/ds4-flash', stream });

// The strict pairing invariant an incorporated branch history must keep (the R3
// check of src/harness.background.test.ts `wireIssues`, restated here because that
// oracle is not a package export): every assistant `toolCalls` block is followed
// immediately by exactly one tool message per call, in call order, and no tool
// message sits outside such a run.
const pairIssues = (messages: readonly HarnessMessage[]): string[] => {
    const issues: string[] = [];
    const claimed = new Set<number>();

    messages.forEach((message, index) => {
        if (message.role !== 'assistant') return;
        const requested = message.toolCalls ?? [];
        if (requested.length === 0) return;

        const expected = requested.map((entry) => entry.id);
        const actual: string[] = [];
        let cursor = index + 1;

        while (cursor < messages.length && messages[cursor].role === 'tool') {
            actual.push((messages[cursor] as Extract<HarnessMessage, { role: 'tool' }>).toolCallId);
            claimed.add(cursor);
            cursor += 1;
        }

        if (actual.join(',') !== expected.join(',')) {
            issues.push(
                `assistant#${index}: expected [${expected.join(',')}] but paired [${actual.join(',')}]`
            );
        }
    });

    messages.forEach((message, index) => {
        if (message.role !== 'tool' || claimed.has(index)) return;
        issues.push(
            `orphan tool#${index}: ${(message as Extract<HarnessMessage, { role: 'tool' }>).toolCallId}`
        );
    });

    return issues;
};

const flush = async (): Promise<void> => {
    for (let pass = 0; pass < 32; pass += 1) {
        await vi.advanceTimersByTimeAsync(0);
        await Promise.resolve();
    }
};

const deferred = <T>() => {
    let settle!: (value: T) => void;
    const promise = new Promise<T>((resolve) => {
        settle = resolve;
    });
    return { promise, resolve: settle };
};

const REQUEST_ARGS = JSON.stringify({
    question: 'Which path should I take?',
    recommended: 'fast',
    options: [
        { id: 'fast', label: 'Fast path', description: 'Ship quickly.' },
        { id: 'slow', label: 'Slow path' }
    ]
});

// One canonical BATCH entry (T1 2026-12-02): the same {question, recommended,
// options} shape as the single form, with ids unique INSIDE the entry only.
const questionArgs = (index: number) => ({
    question: `Question ${index}?`,
    recommended: 'yes',
    options: [
        { id: 'yes', label: `Yes ${index}`, description: `why yes ${index}` },
        { id: 'no', label: `No ${index}` }
    ]
});

// The batch argument object. 1-10 entries; the runtime fans it out into that many
// ordinary single-question requests.
const batchArgs = (...entries: Array<ReturnType<typeof questionArgs>>): string =>
    JSON.stringify({ questions: entries });

// A request id is `<prefix><process epoch>-<sequence>` (src/harness.ts
// `launchActionRequest`): the epoch is minted once per process (`core/agent-limits.ts`
// `HARNESS_PROCESS_EPOCH`), because a bare per-harness counter restarts at 1 and a fresh
// `request-1` after a restart collides with a DEAD id the owner still remembers. The id is
// opaque everywhere downstream (the server routes and the Rust mirror only re-validate it
// against the recorded options), so a test pins its exact SHAPE here and then pins its
// VALUE by carrying it from the frame that first reports it into every later assertion.
const REQUEST_ID = /^request-[0-9a-z]+-[0-9a-z]+-\d+$/;

const requestOf = (requestId: string): HarnessActionRequest => ({
    requestId,
    question: 'Which path should I take?',
    recommended: 'fast',
    options: [
        { id: 'fast', label: 'Fast path', description: 'Ship quickly.' },
        { id: 'slow', label: 'Slow path' }
    ],
    allowCustom: true
});

const rootRoute = (request: HarnessStreamRequest): HarnessStreamEvent[] => {
    const results = realToolContents(request);
    if (results.some((content) => content.includes('"answeredBy"'))) return answer('root done');
    if (!request.messages.some((message) => message.role === 'assistant')) {
        return call('q1', 'actionRequest', REQUEST_ARGS);
    }
    return answer('waiting');
};

const isDirective = (request: HarnessStreamRequest): boolean =>
    latestUser(request).startsWith('You are the OWNER');

describe('actionRequest runtime', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('awaits a root handler, then resolves the option with its label and description', async () => {
        const events: HarnessEvent[] = [];
        const seen: HarnessStreamRequest[] = [];
        const handler = deferred<HarnessActionChoice>();
        let context: HarnessActionRequestContext | undefined;

        const entry = brain(routed(rootRoute, seen));
        const writer = harness({
            agents: { writer: entry },
            presets: false,
            interaction: {
                actionRequest: async (received, signal) => {
                    expect(signal.aborted).toBe(false);
                    context = received;
                    return handler.promise;
                }
            },
            report: { progress: (event) => void events.push(event) }
        });

        const running = writer('go');
        await flush();

        // The id's value is minted per process (see `REQUEST_ID`), so the shape is pinned
        // here and the value is pinned by carrying it into every later assertion, where it
        // must agree with the frames that echo it.
        const requestId = context!.requestId;
        expect(requestId).toMatch(REQUEST_ID);

        expect(context).toEqual({
            requestId,
            agent: 'writer',
            callId: 'q1',
            request: requestOf(requestId)
        });

        expect(events.some((event) => event.type === 'action_request')).toBe(true);
        expect(events.some((event) => event.type === 'action_answer')).toBe(false);

        handler.resolve({ kind: 'option', optionId: 'slow' });
        await running;
        await flush();

        const requestIndex = events.findIndex((event) => event.type === 'action_request');
        const answerIndex = events.findIndex((event) => event.type === 'action_answer');
        const resultIndex = events.findIndex(
            (event) => event.type === 'tool_result' && event.name === 'actionRequest'
        );

        expect(requestIndex).toBeGreaterThanOrEqual(0);
        expect(requestIndex).toBeLessThan(answerIndex);
        expect(answerIndex).toBeLessThan(resultIndex);

        expect(events[answerIndex]).toMatchObject({
            type: 'action_answer',
            agent: 'writer',
            requestId,
            answer: {
                requestId,
                choice: { kind: 'option', optionId: 'slow' },
                source: 'owner'
            }
        });

        const result = entry.messages.find(
            (message): message is Extract<HarnessMessage, { role: 'tool' }> =>
                message.role === 'tool' && message.name === 'actionRequest'
        );

        expect(JSON.parse(result!.content)).toEqual({
            requestId,
            answeredBy: 'owner',
            choice: { kind: 'option', optionId: 'slow', label: 'Slow path' }
        });

        // The root declaration list includes both branch controls.
        expect((seen[0].tools ?? []).map((declaration) => declaration.name)).toEqual([
            'toolRequest',
            'tasks'
        ]);
    });

    it('returns a custom answer unchanged', async () => {
        const entry = brain(routed(rootRoute));
        // The handler's context is where a process-minted id is readable (see `REQUEST_ID`).
        let requestId = '';

        const writer = harness({
            agents: { writer: entry },
            presets: false,
            interaction: {
                actionRequest: async (context) => {
                    requestId = context.requestId;
                    return { kind: 'custom', text: 'Neither — split it.' };
                }
            }
        });

        await writer('go');
        await flush();

        const result = entry.messages.find(
            (message): message is Extract<HarnessMessage, { role: 'tool' }> =>
                message.role === 'tool' && message.name === 'actionRequest'
        );

        expect(requestId).toMatch(REQUEST_ID);
        expect(JSON.parse(result!.content)).toEqual({
            requestId,
            answeredBy: 'owner',
            choice: { kind: 'custom', text: 'Neither — split it.' }
        });
    });

    it('fails a root request specifically when no handler exists and never recommends', async () => {
        const events: HarnessEvent[] = [];
        const entry = brain(
            routed((request) => {
                const results = realToolContents(request);
                if (results.some((content) => content.includes('no interaction.actionRequest'))) {
                    return answer('recovered');
                }
                if (!request.messages.some((message) => message.role === 'assistant')) {
                    return call('q1', 'actionRequest', REQUEST_ARGS);
                }
                return answer('waiting');
            })
        );

        const writer = harness({
            agents: { writer: entry },
            presets: false,
            // interaction without a handler is exactly the "no owner" root case.
            interaction: {},
            report: { progress: (event) => void events.push(event) }
        });

        expect(writer.tools.actionRequest).toBeDefined();

        const message = await writer('go');
        await flush();

        expect(message.content).toBe('recovered');
        const result = entry.messages.find(
            (entryMessage): entryMessage is Extract<HarnessMessage, { role: 'tool' }> =>
                entryMessage.role === 'tool' && entryMessage.name === 'actionRequest'
        );
        expect(result?.content).toContain(
            'actionRequest cannot be answered: this root run has no interaction.actionRequest handler. The recommendation is never selected automatically.'
        );
        expect(result?.content).not.toContain('"answeredBy"');
        expect(events.some((event) => event.type === 'action_answer')).toBe(false);
    });

    it('aborts a pending root request and ignores a late host answer', async () => {
        const events: HarnessEvent[] = [];
        const handler = deferred<HarnessActionChoice>();
        let observed: AbortSignal | undefined;

        const entry = brain(routed(rootRoute));
        const writer = harness({
            agents: { writer: entry },
            presets: false,
            interaction: {
                actionRequest: async (_context, signal) => {
                    observed = signal;
                    return handler.promise;
                }
            },
            report: { progress: (event) => void events.push(event) }
        });

        const controller = new AbortController();
        const running = writer('go', { signal: controller.signal });

        await flush();
        expect(observed?.aborted).toBe(false);

        controller.abort(new Error('stop now'));

        await expect(running).rejects.toThrow('stop now');
        await flush();

        const beforeLateAnswer = events.filter((event) => event.type === 'action_answer');
        expect(beforeLateAnswer).toEqual([]);

        // A handler that ignores its signal may still resolve; the result must not
        // be inserted into the (now retained) transcript or reported as an answer.
        handler.resolve({ kind: 'option', optionId: 'fast' });
        await flush();

        expect(events.filter((event) => event.type === 'action_answer')).toEqual([]);
        // Issue 0036 R1: an aborted thread-bound run is RETAINED, so the actionRequest
        // call is still on the record — answered by exactly one synthesized interrupted
        // placeholder, because the run died while the host was still deciding.
        // The original purpose survives in the CONTENT of that row: a real host answer
        // would have serialized an `{"answeredBy":"owner","choice":{...}}` payload, and
        // the late answer must not have produced it. Asserting the interrupted marker AND
        // the absence of `answeredBy` proves the placeholder stands for an unanswered
        // call, while `action_answer` staying unemitted (above) proves it was not
        // reported as an answer either.
        const retainedRequests = entry.messages.filter(
            (message) => message.role === 'tool' && message.name === 'actionRequest'
        );

        expect(retainedRequests).toHaveLength(1);
        expect(retainedRequests[0]).toMatchObject({
            role: 'tool',
            toolCallId: 'q1',
            name: 'actionRequest',
            content: expect.stringContaining('cancelled or interrupted')
        });
        expect(String(retainedRequests[0]?.content)).not.toContain('answeredBy');
        expect(observed?.aborted).toBe(true);
    });

    it('auto-answers a lower-ranked delegation request from the owner fork with both full histories', async () => {
        const events: HarnessEvent[] = [];
        const writerSeen: HarnessStreamRequest[] = [];

        const helper = brain(
            routed((request) => {
                const results = realToolContents(request);
                if (results.some((content) => content.includes('"answeredBy":"auto"'))) {
                    return answer('child done');
                }
                if (latestUser(request) === 'previous task') return answer('previous answer');
                if (latestUser(request) === 'do work') return call('q1', 'actionRequest', REQUEST_ARGS);
                return answer('waiting');
            })
        );
        // A system instruction on the requester is what the incorporation helper
        // must demote to quoted user data inside the owner fork.
        helper.system('HELPER SYS');

        const lead = brain(
            routed((request) => {
                if (isDirective(request)) return answer('option:fast');

                const results = realToolContents(request);
                if (results.some((content) => content.includes('child done'))) {
                    return answer('owner done');
                }
                if (results.some((content) => content.includes('previous answer'))) {
                    return call('d2', 'delegate', '{"agent":"helper","input":"do work"}');
                }
                if (!request.messages.some((message) => message.role === 'assistant')) {
                    return call('d1', 'delegate', '{"agent":"helper","input":"previous task"}');
                }
                return answer('waiting');
            }, writerSeen)
        );

        const writer = harness({
            agents: { writer: lead, helper },
            entry: 'writer',
            presets: false,
            interaction: { actionRequest: async () => ({ kind: 'option', optionId: 'fast' }) },
            report: { progress: (event) => void events.push(event) }
        });
        lead.system('OWNER SYS');

        await writer('owner start');
        await flush();

        const autoRequest = writerSeen.find(isDirective);
        expect(autoRequest).toBeDefined();
        expect(autoRequest?.tools).toEqual([]);

        const messages = autoRequest!.messages;
        const contents = messages.map((message) => message.content).join('\n');

        // Owner history and the requester's ENTIRE history (previous invocation
        // included) are both present, separated by the quoted-data boundary.
        expect(contents).toContain('owner start');
        expect(contents).toContain('BEGIN BRANCH HISTORY');
        expect(contents).toContain('previous task');
        expect(contents).toContain('previous answer');
        expect(contents).toContain('do work');
        expect(contents).toContain('Which path should I take?');

        // The helper's system instruction is quoted user DATA, never a new system
        // message in the owner's transcript.
        const quotedSystem = messages.find(
            (message) =>
                message.role === 'user' &&
                message.content.startsWith('[Quoted system instruction from branch')
        );
        expect(quotedSystem).toBeDefined();
        expect(messages.filter((message) => message.role === 'system')).toHaveLength(1);

        // ONE id, minted per process (see `REQUEST_ID`), and every frame that names the
        // request must carry that same value: the request event, the answer event, the
        // branch record, and the tool result the child reads.
        const requestEvent = events.find((event) => event.type === 'action_request');
        const requestId = (requestEvent as Extract<HarnessEvent, { type: 'action_request' }>).request
            .requestId;
        expect(requestId).toMatch(REQUEST_ID);

        const answerEvent = events.find((event) => event.type === 'action_answer');
        expect(answerEvent).toMatchObject({
            type: 'action_answer',
            requestId,
            answer: {
                requestId,
                choice: { kind: 'option', optionId: 'fast' },
                source: 'auto'
            }
        });

        const autoBranch = writer.branches()[0];
        expect(autoBranch.kind).toBe('autoanswer');
        // The autoanswer branch inherits the OWNER's rank (`actorRanks`), and the entry agent
        // of a two-rank roster holds Rank A. This replaces `role: 'primary'`.
        // The autoanswer branch inherits the OWNER's rank (`actorRanks`), and the entry agent
        // of a two-rank roster holds Rank A. This replaces `role: 'primary'`.
        // The autoanswer branch inherits the OWNER's rank (`actorRanks`), and the entry agent
        // of a two-rank roster holds Rank A. This replaces `role: 'primary'`.
        expect(autoBranch.rank).toBe('A');
        expect(autoBranch.requestId).toBe(requestId);
        expect(autoBranch.status).toBe('completed');
        expect((answerEvent as Extract<HarnessEvent, { type: 'action_answer' }>).answer.branchId).toBe(
            autoBranch.branchId
        );

        // Every autoanswer frame carries kind + branchId.
        const autoFrames = events.filter(
            (event) => event.thread?.branchId === autoBranch.branchId
        );
        expect(autoFrames.length).toBeGreaterThan(0);
        expect(autoFrames.every((event) => event.thread?.kind === 'autoanswer')).toBe(true);

        const helperResult = helper.messages.find(
            (message): message is Extract<HarnessMessage, { role: 'tool' }> =>
                message.role === 'tool' && message.name === 'actionRequest'
        );
        expect(JSON.parse(helperResult!.content)).toEqual({
            requestId,
            answeredBy: 'auto',
            choice: { kind: 'option', optionId: 'fast', label: 'Fast path', description: 'Ship quickly.' }
        });

        // The owner transcript is untouched by the fork: no branch history, no
        // question, no directive.
        expect(
            lead.messages
                .filter((message) => message.role === 'user')
                .map((message) => message.content)
        ).toEqual(['owner start']);
        expect(lead.messages.some((message) => message.content.includes('Which path'))).toBe(false);
    });

    it('carries the context-inclusion flag into the autoanswer owner fork and keeps disabled turns off its request', async () => {
        const writerSeen: HarnessStreamRequest[] = [];

        const helper = brain(
            routed((request) => {
                const results = realToolContents(request);
                if (results.some((content) => content.includes('"answeredBy":"auto"'))) {
                    return answer('child done');
                }
                if (latestUser(request) === 'do work') return call('q1', 'actionRequest', REQUEST_ARGS);
                return answer('waiting');
            })
        );
        // A DISABLED child instruction. Incorporation demotes it to a quoted USER
        // wrapper, and the wrapper has to inherit the flag or a turn the user turned
        // off would ride into the owner's context as a fresh, enabled message.
        helper.system('HELPER SYS');
        (helper.messages[helper.messages.length - 1] as HarnessMessage).included = false;

        const lead = agent({
            model: 'merge/ds4-flash',
            stream: routed((request) => {
                if (isDirective(request)) return answer('option:fast');

                const results = realToolContents(request);
                if (results.some((content) => content.includes('child done'))) {
                    return answer('owner done');
                }
                if (!request.messages.some((message) => message.role === 'assistant')) {
                    return call('d1', 'delegate', '{"agent":"helper","input":"do work"}');
                }
                return answer('waiting');
            }, writerSeen),
            // A disabled OWNER turn: the owner fork reads the owner's full history,
            // so the copy must carry the flag and the projection must withhold it.
            messages: [
                { role: 'user', content: 'owner seed' },
                { role: 'user', content: 'owner seed disabled', included: false }
            ]
        });

        const writer = harness({
            agents: { writer: lead, helper },
            entry: 'writer',
            presets: false,
            interaction: { actionRequest: async () => ({ kind: 'option', optionId: 'fast' }) }
        });
        lead.system('OWNER SYS');

        await writer('owner start');
        await flush();

        const autoBranch = writer.branches().find((record) => record.kind === 'autoanswer');
        expect(autoBranch).toBeDefined();

        // (1) The autoanswer branch transcript is the incorporated history, flags
        //     included: the disabled owner turn kept its flag, and the disabled child
        //     instruction became a flagged quoted wrapper instead of an enabled one.
        expect(withoutIds(
            autoBranch!.messages.filter(
                (message) =>
                    message.content === 'owner seed disabled' ||
                    message.content.startsWith('[Quoted system instruction from branch')
            )
        )).toEqual([
            { role: 'user', content: 'owner seed disabled', included: false },
            {
                role: 'user',
                content: quotedBranchSystemInstruction(autoBranch!.branchId, 'HELPER SYS'),
                included: false
            }
        ]);
        expect(JSON.stringify(autoBranch!.messages)).not.toContain('"included":true');

        // (2) The owner fork's provider request withholds both disabled entries, and
        //     the incorporated tool-call blocks stay pair-complete (a branch history
        //     is exactly the transcript where a missing result would hurt).
        const autoRequest = writerSeen.find(isDirective);
        expect(autoRequest).toBeDefined();

        expect(autoRequest!.messages.some((message) => message.content === 'owner seed disabled')).toBe(
            false
        );
        expect(
            autoRequest!.messages.some((message) =>
                message.content.startsWith('[Quoted system instruction from branch')
            )
        ).toBe(false);
        expect(pairIssues(autoRequest!.messages)).toEqual([]);
        expect(JSON.stringify(autoRequest!.messages)).not.toContain('included');

        // (3) Only the owner's own system instruction keeps system privilege, and it
        //     was never flagged.
        expect(autoRequest!.messages.filter((message) => message.role === 'system')).toEqual([
            { role: 'system', content: 'OWNER SYS' }
        ]);
    });

    it('fails an invalid or blank owner answer instead of selecting the recommendation', async () => {
        const build = (directive: string) => {
            const helper = brain(
                routed((request) => {
                    const results = realToolContents(request);
                    if (results.some((content) => content.includes('did not answer') || content.includes('blank'))) {
                        return answer('after invalid');
                    }
                    if (!request.messages.some((message) => message.role === 'assistant')) {
                        return call('q1', 'actionRequest', REQUEST_ARGS);
                    }
                    return answer('waiting');
                })
            );

            const owner = brain(
                routed((request) => {
                    if (isDirective(request)) return answer(directive);
                    const results = realToolContents(request);
                    if (results.length > 0) return answer('owner done');
                    if (!request.messages.some((message) => message.role === 'assistant')) {
                        return call('d1', 'delegate', '{"agent":"helper","input":"go"}');
                    }
                    return answer('waiting');
                })
            );

            return { helper, owner };
        };

        const invalid = build('I think fast is best.');
        const invalidHarness = harness({
            agents: { writer: invalid.owner, helper: invalid.helper },
            entry: 'writer',
            presets: false,
            interaction: { actionRequest: async () => ({ kind: 'option', optionId: 'fast' }) }
        });

        await invalidHarness('go');
        await flush();

        const invalidResult = invalid.helper.messages.find(
            (message): message is Extract<HarnessMessage, { role: 'tool' }> =>
                message.role === 'tool' && message.name === 'actionRequest'
        );
        expect(invalidResult?.content).toContain('did not answer with exactly "option:<id>"');
        expect(invalidResult?.content).not.toContain('"answeredBy"');
        expect(invalidHarness.branches()[0].status).toBe('failed');

        const blank = build('   ');
        const blankHarness = harness({
            agents: { writer: blank.owner, helper: blank.helper },
            entry: 'writer',
            presets: false,
            interaction: { actionRequest: async () => ({ kind: 'option', optionId: 'fast' }) }
        });

        await blankHarness('go');
        await flush();

        const blankResult = blank.helper.messages.find(
            (message): message is Extract<HarnessMessage, { role: 'tool' }> =>
                message.role === 'tool' && message.name === 'actionRequest'
        );
        expect(blankResult?.content).toContain('blank action answer');
        expect(blankHarness.branches()[0].status).toBe('failed');
    });

    it('emits one cancelled autoanswer branch_end when the run aborts during branch_start', async () => {
        const events: HarnessEvent[] = [];
        const controller = new AbortController();
        let aborted = false;
        let hostCalled = false;

        const helper = brain(
            routed((request) => {
                const results = realToolContents(request);
                if (results.length > 0) return answer('child done');
                if (!request.messages.some((message) => message.role === 'assistant')) {
                    return call('q1', 'actionRequest', REQUEST_ARGS);
                }
                return answer('waiting');
            })
        );

        const lead = brain(
            routed((request) => {
                if (isDirective(request)) return answer('option:fast');
                const results = realToolContents(request);
                if (results.length > 0) return answer('owner done');
                if (!request.messages.some((message) => message.role === 'assistant')) {
                    return call('d1', 'delegate', '{"agent":"helper","input":"go"}');
                }
                return answer('waiting');
            })
        );

        const writer = harness({
            agents: { writer: lead, helper },
            entry: 'writer',
            presets: false,
            interaction: {
                actionRequest: async () => {
                    hostCalled = true;
                    return { kind: 'option', optionId: 'fast' };
                }
            },
            report: {
                progress: (event) => {
                    events.push(event);
                    if (
                        event.type === 'branch_start' &&
                        event.thread?.kind === 'autoanswer' &&
                        !aborted
                    ) {
                        aborted = true;
                        controller.abort(new Error('abort at auto branch start'));
                    }
                }
            }
        });

        await expect(writer('go', { signal: controller.signal })).rejects.toThrow(
            'abort at auto branch start'
        );
        await flush();

        const starts = events.filter(
            (event) => event.type === 'branch_start' && event.thread?.kind === 'autoanswer'
        );
        const ends = events.filter(
            (event) => event.type === 'branch_end' && event.thread?.kind === 'autoanswer'
        );

        expect(starts).toHaveLength(1);
        expect(ends).toHaveLength(1);
        expect(ends[0]).toMatchObject({
            type: 'branch_end',
            branchId: (starts[0] as Extract<HarnessEvent, { type: 'branch_start' }>).branch.branchId,
            status: 'cancelled'
        });

        const record = writer.branches()[0];
        expect(record.kind).toBe('autoanswer');
        expect(record.status).toBe('cancelled');
        expect(record.error).toEqual({
            message:
                'The requesting run ended before this branch could start; the branch was cancelled.'
        });
        expect(hostCalled).toBe(false);
        expect(events.filter((event) => event.type === 'action_answer')).toHaveLength(0);

        await flush();
        expect(
            events.filter(
                (event) => event.type === 'branch_end' && event.thread?.kind === 'autoanswer'
            )
        ).toHaveLength(1);
    });

    it('bounds concurrent pending requests at ten and refuses the eleventh question', async () => {
        // ELEVEN single questions in one message, with every handler GATED so none can
        // settle while the turn is still dispatching. Ten are announced and await an
        // owner; the eleventh is refused by the cap with its exact free-slot sentence.
        // The cap is 10, not 4 (T1 2026-12-02), because one batch call may ask ten
        // questions and must be able to reserve them all.
        const events: HarnessEvent[] = [];
        const gates: Array<{ resolve: (choice: HarnessActionChoice) => void }> = [];

        const entry = brain(
            routed((request) => {
                const results = realToolContents(request);
                if (results.length >= 10) return answer('all answered');
                if (!request.messages.some((message) => message.role === 'assistant')) {
                    return calls(
                        ...Array.from({ length: 11 }, (_, index) => ({
                            id: `q${index + 1}`,
                            name: 'actionRequest',
                            arguments: JSON.stringify({
                                question: `Question ${index + 1}?`,
                                recommended: 'yes',
                                options: [
                                    { id: 'yes', label: 'Yes' },
                                    { id: 'no', label: 'No' }
                                ]
                            })
                        }))
                    );
                }
                return answer('waiting');
            })
        );

        const writer = harness({
            agents: { writer: entry },
            presets: false,
            interaction: {
                actionRequest: () =>
                    new Promise<HarnessActionChoice>((resolve) => {
                        gates.push({ resolve });
                    })
            },
            report: { progress: (event) => void events.push(event) }
        });

        const running = writer('go');
        await flush();

        // Exactly ten host promises and ten cards; the eleventh never started.
        expect(gates).toHaveLength(10);
        expect(events.filter((event) => event.type === 'action_request')).toHaveLength(10);

        const refused = entry.messages.find(
            (message): message is Extract<HarnessMessage, { role: 'tool' }> =>
                message.role === 'tool' &&
                message.name === 'actionRequest' &&
                message.content.includes('cannot start')
        );
        expect(refused?.content).toBe(
            'actionRequest cannot start: it asks 1 question but only 0 of the 10 pending owner-question slots are free. Answer an open question first.'
        );
        expect((refused as { outcome?: string } | undefined)?.outcome).toBe('rejected');

        // Release the ten so the run can take its next turn and finish.
        for (const gate of gates) gate.resolve({ kind: 'option', optionId: 'yes' });
        await running;
        await flush();

        const results = entry.messages.filter(
            (message): message is Extract<HarnessMessage, { role: 'tool' }> =>
                message.role === 'tool' && message.name === 'actionRequest'
        );
        expect(results).toHaveLength(11);
        expect(results.filter((message) => message.content.includes('"answeredBy":"owner"'))).toHaveLength(10);

        await expect(writer.executeTool('actionRequest', JSON.parse(REQUEST_ARGS))).rejects.toThrow(
            'Tool "actionRequest" is not available through executeTool: it requires the harness run that owns the conversation.'
        );
    });

    it('refuses a child request when autoAnswer is disabled or forks are disabled', async () => {
        const build = (configuration: Record<string, unknown>) => {
            const helper = brain(
                routed((request) => {
                    const results = realToolContents(request);
                    if (results.some((content) => content.includes('cannot be answered'))) {
                        return answer('after refusal');
                    }
                    if (!request.messages.some((message) => message.role === 'assistant')) {
                        return call('q1', 'actionRequest', REQUEST_ARGS);
                    }
                    return answer('waiting');
                })
            );
            const owner = brain(
                routed((request) => {
                    if (isDirective(request)) return answer('option:fast');
                    const results = realToolContents(request);
                    if (results.length > 0) return answer('owner done');
                    if (!request.messages.some((message) => message.role === 'assistant')) {
                        return call('d1', 'delegate', '{"agent":"helper","input":"go"}');
                    }
                    return answer('waiting');
                })
            );
            return { helper, owner, configuration };
        };

        for (const config of [
            { interaction: { autoAnswer: false } },
            { interaction: {}, forks: { enabled: false } }
        ]) {
            const built = build(config as Record<string, unknown>);
            const writer = harness({
                agents: { writer: built.owner, helper: built.helper },
                entry: 'writer',
                presets: false,
                ...(config as object)
            });

            await writer('go');
            await flush();

            const result = built.helper.messages.find(
                (message): message is Extract<HarnessMessage, { role: 'tool' }> =>
                    message.role === 'tool' && message.name === 'actionRequest'
            );
            expect(result?.content).toContain('cannot be answered');
            expect(result?.content).not.toContain('"answeredBy"');
        }
    });

    // ------------------------------------------------------------------
    // T1 2026-12-02 — the BATCH form (one call, 1-10 questions)
    // ------------------------------------------------------------------

    it('fans a root batch out into one request per question and returns ONE compact result', async () => {
        const events: HarnessEvent[] = [];
        const contexts: HarnessActionRequestContext[] = [];

        const entry = brain(
            routed((request) => {
                const results = realToolContents(request);
                if (results.some((content) => content.includes('"answers"'))) return answer('root done');
                if (!request.messages.some((message) => message.role === 'assistant')) {
                    return call('q1', 'actionRequest', batchArgs(questionArgs(1), questionArgs(2)));
                }
                return answer('waiting');
            })
        );

        const writer = harness({
            agents: { writer: entry },
            presets: false,
            interaction: {
                actionRequest: async (context) => {
                    contexts.push(context);
                    // First question: an option (its resolved label must be carried, its
                    // description must NOT be); second: free text, trimmed.
                    return context.request.question === 'Question 1?'
                        ? { kind: 'option', optionId: 'no' }
                        : { kind: 'custom', text: '  the second answer  ' };
                }
            },
            report: { progress: (event) => void events.push(event) }
        });

        await writer('go');
        await flush();

        const frames = events.filter(
            (event): event is Extract<HarnessEvent, { type: 'action_request' }> =>
                event.type === 'action_request'
        );

        // N frames, SAME callId, distinct request ids, in input order.
        expect(frames.map((frame) => frame.callId)).toEqual(['q1', 'q1']);
        expect(frames.map((frame) => frame.request.question)).toEqual([
            'Question 1?',
            'Question 2?'
        ]);
        const requestIds = frames.map((frame) => frame.request.requestId);
        expect(requestIds[0]).toMatch(REQUEST_ID);
        expect(requestIds[1]).toMatch(REQUEST_ID);
        expect(requestIds[0]).not.toBe(requestIds[1]);

        // The host saw one context per question, same call, in the same order.
        expect(contexts.map((context) => context.callId)).toEqual(['q1', 'q1']);
        expect(contexts.map((context) => context.requestId)).toEqual(requestIds);

        // Both cards are announced before BOTH answers are reported, and the result
        // lands after every answer.
        expect(
            events
                .filter((event) =>
                    ['action_request', 'action_answer', 'tool_result'].includes(event.type)
                )
                .map((event) => (event.type === 'tool_result' ? `${event.type}:${event.name}` : event.type))
        ).toEqual([
            'action_request',
            'action_request',
            'action_answer',
            'action_answer',
            'tool_result:actionRequest'
        ]);

        expect(
            events
                .filter(
                    (event): event is Extract<HarnessEvent, { type: 'action_answer' }> =>
                        event.type === 'action_answer'
                )
                .map((event) => event.answer)
        ).toEqual([
            { requestId: requestIds[0], choice: { kind: 'option', optionId: 'no' }, source: 'owner' },
            {
                requestId: requestIds[1],
                choice: { kind: 'custom', text: 'the second answer' },
                source: 'owner'
            }
        ]);

        const results = entry.messages.filter(
            (message): message is Extract<HarnessMessage, { role: 'tool' }> =>
                message.role === 'tool' && message.name === 'actionRequest'
        );
        expect(results).toHaveLength(1);
        expect(JSON.parse(results[0].content)).toEqual({
            answers: [
                {
                    requestId: requestIds[0],
                    answeredBy: 'owner',
                    choice: { kind: 'option', optionId: 'no', label: 'No 1' }
                },
                {
                    requestId: requestIds[1],
                    answeredBy: 'owner',
                    choice: { kind: 'custom', text: 'the second answer' }
                }
            ]
        });
        // Compact means compact: the option description the model already sent is not
        // repeated in a batch answer.
        expect(results[0].content).not.toContain('No 1 —');
    });

    it('delivers ten 4,000-character custom answers intact (R5 result budget)', async () => {
        // The largest legal batch: ten custom answers at the per-choice ceiling. The
        // JSON document is ~41 KB, ABOVE the 32 KiB per-result cap, so this is the
        // regression that proves the per-call `ACTION_BATCH_RESULT_BUDGET_BYTES` raise is
        // real: a JSON document over budget is REFUSED, never cut, so a missing raise
        // would deliver the refusal sentence instead of these answers.
        const events: HarnessEvent[] = [];
        const seen: HarnessStreamRequest[] = [];
        const total = 10;
        // EXACTLY 4,000 characters for every index: two index characters + 3,998.
        const longAnswer = (index: number): string =>
            `${String(index).padStart(2, '0')}${'x'.repeat(3998)}`;

        const entry = brain(
            routed((request) => {
                const results = realToolContents(request);
                if (results.some((content) => content.includes('"answers"'))) return answer('root done');
                if (!request.messages.some((message) => message.role === 'assistant')) {
                    return call(
                        'q1',
                        'actionRequest',
                        batchArgs(...Array.from({ length: total }, (_, index) => questionArgs(index + 1)))
                    );
                }
                return answer('waiting');
            }, seen)
        );

        const writer = harness({
            agents: { writer: entry },
            presets: false,
            interaction: {
                actionRequest: async (context) => {
                    const index = Number(/\d+/.exec(context.request.question)?.[0] ?? '0');
                    return { kind: 'custom', text: longAnswer(index) };
                }
            },
            report: { progress: (event) => void events.push(event) }
        });

        await writer('go');
        await flush();

        const requestIds = events
            .filter(
                (event): event is Extract<HarnessEvent, { type: 'action_request' }> =>
                    event.type === 'action_request'
            )
            .map((frame) => frame.request.requestId);
        expect(requestIds).toHaveLength(total);

        const result = entry.messages.find(
            (message): message is Extract<HarnessMessage, { role: 'tool' }> =>
                message.role === 'tool' && message.name === 'actionRequest'
        );

        // Byte size above the 32 KiB default cap and below the 64 KiB batch budget.
        expect(Buffer.byteLength(String(result?.content), 'utf8')).toBeGreaterThan(32_768);
        expect((result as { outcome?: string } | undefined)?.outcome).toBeUndefined();

        // EVERY answer, exactly, in input order — not a refusal sentence, not a cut.
        expect(JSON.parse(String(result?.content))).toEqual({
            answers: requestIds.map((requestId, index) => ({
                requestId,
                answeredBy: 'owner' as const,
                choice: { kind: 'custom' as const, text: longAnswer(index + 1) }
            }))
        });
        for (let index = 1; index <= total; index += 1) {
            expect(String(result?.content)).toContain(longAnswer(index));
        }

        // AND it is what the NEXT provider request actually carries: the projection and
        // the committed message are byte-identical (the whole point of a delivery budget).
        expect(seen).toHaveLength(2);
        const deliveredToModel = toolMessages(seen[1])
            .map((message) => message.content)
            .find((content) => content.includes('"answers"'));
        expect(deliveredToModel).toBe(String(result?.content));
    });

    it('refuses an eleven-question batch before emitting any frame', async () => {
        const events: HarnessEvent[] = [];

        const entry = brain(
            routed((request) => {
                const results = realToolContents(request);
                if (results.length > 0) return answer('recovered');
                if (!request.messages.some((message) => message.role === 'assistant')) {
                    return call(
                        'q1',
                        'actionRequest',
                        batchArgs(...Array.from({ length: 11 }, (_, index) => questionArgs(index + 1)))
                    );
                }
                return answer('waiting');
            })
        );

        const writer = harness({
            agents: { writer: entry },
            presets: false,
            interaction: { actionRequest: async () => ({ kind: 'option', optionId: 'yes' }) },
            report: { progress: (event) => void events.push(event) }
        });

        const message = await writer('go');
        await flush();

        expect(message.content).toBe('recovered');
        // The schema bounds `questions` at 10, so the call never reaches the runtime:
        // no card exists for a question the cap would have to refuse.
        expect(events.filter((event) => event.type === 'action_request')).toHaveLength(0);

        const result = entry.messages.find(
            (message): message is Extract<HarnessMessage, { role: 'tool' }> =>
                message.role === 'tool' && message.name === 'actionRequest'
        );
        expect(result?.content).toContain('$.questions must contain at most 10 items.');
        expect((result as { outcome?: string } | undefined)?.outcome).toBe('rejected');
    });

    it('refuses a batch whole when only some of its slots are free', async () => {
        // Nine single questions are still OPEN when the two-question batch is
        // dispatched (the handler gates them, so they cannot drain mid-turn). The batch
        // must reserve BOTH slots atomically: it is refused whole, and neither of its
        // cards is emitted, so a client never sees half a batch.
        const events: HarnessEvent[] = [];
        const gates: Array<{ resolve: (choice: HarnessActionChoice) => void }> = [];

        const entry = brain(
            routed((request) => {
                const results = realToolContents(request);
                if (results.length >= 9) return answer('all answered');
                if (!request.messages.some((message) => message.role === 'assistant')) {
                    return calls(
                        ...Array.from({ length: 9 }, (_, index) => ({
                            id: `s${index + 1}`,
                            name: 'actionRequest',
                            arguments: JSON.stringify(questionArgs(index + 1))
                        })),
                        {
                            id: 'q1',
                            name: 'actionRequest',
                            arguments: batchArgs(questionArgs(10), questionArgs(11))
                        }
                    );
                }
                return answer('waiting');
            })
        );

        const writer = harness({
            agents: { writer: entry },
            presets: false,
            interaction: {
                actionRequest: () =>
                    new Promise<HarnessActionChoice>((resolve) => {
                        gates.push({ resolve });
                    })
            },
            report: { progress: (event) => void events.push(event) }
        });

        const running = writer('go');
        await flush();

        // Nine host promises exist; the batch never called the handler at all.
        expect(gates).toHaveLength(9);
        expect(events.filter((event) => event.type === 'action_request')).toHaveLength(9);

        const refused = entry.messages.find(
            (message): message is Extract<HarnessMessage, { role: 'tool' }> =>
                message.role === 'tool' &&
                message.name === 'actionRequest' &&
                message.content.includes('cannot start')
        );
        expect(refused?.content).toBe(
            'actionRequest cannot start: it asks 2 questions but only 1 of the 10 pending owner-question slots are free. Answer an open question first.'
        );
        expect((refused as { outcome?: string } | undefined)?.outcome).toBe('rejected');

        // Let the nine answered questions release the run so the test can finish.
        for (const gate of gates) gate.resolve({ kind: 'option', optionId: 'yes' });
        await running;
        await flush();

        const results = entry.messages.filter(
            (message): message is Extract<HarnessMessage, { role: 'tool' }> =>
                message.role === 'tool' && message.name === 'actionRequest'
        );
        expect(results).toHaveLength(10);
        expect(results.filter((message) => message.content.includes('"answeredBy"'))).toHaveLength(9);
    });

    it('fails a batch with the failing question named and aborts every sibling handler', async () => {
        const aborted: string[] = [];

        const entry = brain(
            routed((request) => {
                const results = realToolContents(request);
                if (results.length > 0) return answer('recovered');
                if (!request.messages.some((message) => message.role === 'assistant')) {
                    return call('q1', 'actionRequest', batchArgs(questionArgs(1), questionArgs(2), questionArgs(3)));
                }
                return answer('waiting');
            })
        );

        const writer = harness({
            agents: { writer: entry },
            presets: false,
            interaction: {
                actionRequest: (context, signal) => {
                    if (context.request.question === 'Question 2?') {
                        return Promise.reject(new Error('owner said no'));
                    }

                    return new Promise<HarnessActionChoice>((_resolve, reject) => {
                        signal.addEventListener('abort', () => {
                            aborted.push(context.request.question);
                            reject(new Error('aborted by the failed sibling'));
                        });
                    });
                }
            }
        });

        await writer('go');
        await flush();

        const result = entry.messages.find(
            (message): message is Extract<HarnessMessage, { role: 'tool' }> =>
                message.role === 'tool' && message.name === 'actionRequest'
        );
        // The FIRST failure by time is named — not the sibling it aborted (a cascade
        // rejection would otherwise be reported as the cause).
        expect(result?.content).toBe(
            'Tool "actionRequest" failed: actionRequest owner handler failed for question 2 of 3: owner said no'
        );
        expect((result as { outcome?: string } | undefined)?.outcome).toBe('failed');
        expect(aborted).toEqual(['Question 1?', 'Question 3?']);
    });

    it('cancels a whole batch through toolCancel and settles every host promise', async () => {
        const events: HarnessEvent[] = [];
        const aborted: string[] = [];

        const entry = brain(
            routed((request) => {
                const results = realToolContents(request);
                if (results.some((content) => content.includes('was cancelled before it completed'))) {
                    return answer('cancelled done');
                }
                if (!request.messages.some((message) => message.role === 'assistant')) {
                    return calls(
                        {
                            id: 'q1',
                            name: 'actionRequest',
                            arguments: batchArgs(questionArgs(1), questionArgs(2), questionArgs(3))
                        },
                        { id: 'k2', name: 'toolCancel', arguments: '{"callId":"q1"}' }
                    );
                }
                return answer('placeholder turn');
            })
        );

        const writer = harness({
            agents: { writer: entry },
            presets: false,
            interaction: {
                actionRequest: (context, signal) =>
                    new Promise<HarnessActionChoice>((_resolve, reject) => {
                        signal.addEventListener('abort', () => {
                            aborted.push(context.request.question);
                            reject(new Error('aborted'));
                        });
                    })
            },
            report: { progress: (event) => void events.push(event) }
        });

        const message = await writer('go');
        await flush();

        expect(message.content).toBe('cancelled done');
        expect(events.filter((event) => event.type === 'action_request')).toHaveLength(3);
        expect(events.filter((event) => event.type === 'action_answer')).toHaveLength(0);
        // The ONE linked batch controller aborts EVERY handler, in registration order.
        expect(aborted).toEqual(['Question 1?', 'Question 2?', 'Question 3?']);
        // The call settled exactly once, as the cancelled control outcome.
        expect(
            entry.messages.filter(
                (entryMessage) =>
                    entryMessage.role === 'tool' && entryMessage.name === 'actionRequest'
            )
        ).toHaveLength(1);
        // No hold is left behind, so the run took its next turn.
        expect(events.filter((event) => event.type === 'action_answer')).toEqual([]);
    });

    // REGRESSION (T1 partial-batch replay). The first batch implementation emitted every
    // `action_answer` only after ALL N settled, so answering Q1 and then losing the run
    // before Q2 left the recorded turn with both `action_request` frames and NO answer
    // frame for Q1; a reload re-projected BOTH cards as expired and the compiled group
    // said "0 of 2 answered". Answers are now reported per question as they settle.
    it('keeps a partial batch answer when the run dies before the last question', async () => {
        const events: HarnessEvent[] = [];
        const gates = Array.from({ length: 2 }, () => deferred<HarnessActionChoice>());
        let started = 0;

        const entry = brain(
            routed((request) => {
                const results = realToolContents(request);
                if (results.some((content) => content.includes('"answers"'))) return answer('after batch');
                if (!request.messages.some((message) => message.role === 'assistant')) {
                    return call('q1', 'actionRequest', batchArgs(questionArgs(1), questionArgs(2)));
                }
                return answer('waiting');
            })
        );

        const writer = harness({
            agents: { writer: entry },
            presets: false,
            interaction: { actionRequest: () => gates[started++].promise },
            report: { progress: (event) => void events.push(event) }
        });

        const controller = new AbortController();
        const running = writer('go', { signal: controller.signal });
        await flush();

        const requestIds = events
            .filter(
                (event): event is Extract<HarnessEvent, { type: 'action_request' }> =>
                    event.type === 'action_request'
            )
            .map((frame) => frame.request.requestId);
        expect(requestIds).toHaveLength(2);
        expect(started).toBe(2);

        // Answer ONLY Q1 and let its own frame land (the fix: it is reported now, not
        // after Q2).
        gates[0].resolve({ kind: 'option', optionId: 'yes' });
        await flush();

        expect(
            events
                .filter((event) => event.type === 'action_answer')
                .map((event) => event.requestId)
        ).toEqual([requestIds[0]]);

        // The turn is cancelled/expired before Q2 is answered.
        controller.abort(new Error('turn cancelled after the first answer'));
        await expect(running).rejects.toThrow('turn cancelled after the first answer');
        await flush();

        // PERSISTED: exactly one answer frame, for Q1; both questions were announced.
        expect(
            events
                .filter((event) => event.type === 'action_answer')
                .map((event) => event.requestId)
        ).toEqual([requestIds[0]]);
        expect(events.filter((event) => event.type === 'action_request')).toHaveLength(2);

        // REPLAY through the SAME projector a reload uses. The expired set is the
        // server's derivation (sessions.ts:1505): recorded/completed ids minus answered.
        const answerIndex = events.findIndex((event) => event.type === 'action_answer');
        const record = {
            id: 'turn-1',
            index: 0,
            prompt: 'ask both',
            status: 'cancelled',
            startedAt: 1,
            updatedAt: 2,
            events,
            eventTimes: events.map((_event, index) => index + 1)
        } as unknown as SessionTurn;

        const display = projectTurn(record, {
            entry: 'writer',
            expiredRequestIds: expiredActionRequestIds(requestIds, [requestIds[0]])
        } as DisplayProjectContext).display;

        type ActionNode = {
            state: string;
            action?: {
                requestId?: string;
                answered?: { choice: unknown; source: string; at: number };
                expired?: boolean;
            };
        };
        const steps = display.sections.flatMap((section) =>
            section.nodes.filter((node) => node.kind === 'action')
        ) as ActionNode[];

        expect(
            steps.map((step) => ({
                requestId: step.action?.requestId,
                state: step.state,
                answered: step.action?.answered,
                expired: step.action?.expired
            }))
        ).toEqual([
            {
                requestId: requestIds[0],
                state: 'ok',
                answered: {
                    choice: { kind: 'option', optionId: 'yes' },
                    source: 'owner',
                    at: answerIndex + 1
                },
                expired: false
            },
            {
                requestId: requestIds[1],
                state: 'cancelled',
                answered: undefined,
                expired: true
            }
        ]);

        // GROUP PROGRESS is derived from those card states
        // (packages/loadscript/harness/src/frontend/ui/turns.ts:7938-7959, mirrored here
        // byte for byte): one answered + one expired, never "0 of 2 answered".
        const answered = steps.filter(
            (step) => step.state === 'ok' && step.action?.answered !== undefined
        ).length;
        const expired = steps.filter((step) => step.action?.expired === true).length;
        const total = steps.length;
        const progress =
            answered === total
                ? `All ${total} questions answered`
                : expired > 0
                  ? `${answered} of ${total} answered — some questions expired before they were answered`
                  : answered === 0
                    ? `0 of ${total} answered — answer all to continue`
                    : `${answered} of ${total} answered — ${total - answered - expired} remaining`;

        expect({ answered, expired, total }).toEqual({ answered: 1, expired: 1, total: 2 });
        expect(progress).toBe('1 of 2 answered — some questions expired before they were answered');
        expect(progress).not.toBe('0 of 2 answered — answer all to continue');
    });
});
