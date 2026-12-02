// D7 (2026-12-02) — a REFUSED owner question is expired by its OWN failed tool result,
// before the turn ends.
//
// THE DEFECT (stress-test finding D7): the runtime announces an `action_request` frame
// BEFORE it invokes the owner handler (../engine/harness.ts:15135-15155, schedule at
// :15177), and the server's per-session cap can then REFUSE that handler
// (./sessions.ts:3604-3614 -> rememberCompletedAction + reject). The answer route returns
// 409 for the refused id (:3674-3680), but the card the announcement already minted kept
// `action.expired: false` and `state: 'running'` until the turn settled — a live-looking,
// interactive card whose every answer fails.
//
// THE FIX under test (./turn-projector.ts `expireActionStepsOfCall`): every card minted
// by an `actionRequest` call is indexed by that call's `callId`; when the call's
// `tool_result` is NOT `completed` (failed/rejected/cancelled), every still-running card
// of that call is patched with `action.expired: true` at the fold that lands the result.
// The frontend treats exactly that field as the dead-card switch (`paintCompiledAction`
// in packages/loadscript/harness/src/frontend/ui/turns.ts:11192-11195), so the card is
// dead while the turn is still running.
//
// WHAT THE ASSERTIONS PIN, and deliberately do NOT:
//   - the whole refused card object, BEFORE `settle` — state stays `running` (the settle
//     pass owns the terminal state and timestamps, exactly as before), only
//     `action.expired` moves;
//   - the wire patch (`step:set`) that carried the expiry, so a live watcher (what the
//     browser applies) sees it, not only a cold read;
//   - a sibling question from a DIFFERENT call keeps its own liveness (the join is per
//     `callId`, never a board-wide sweep);
//   - a card already ANSWERED in a partial batch is never downgraded by the call's later
//     failure (`state !== 'running'` is the guard);
//   - live ≡ replay (`projectTurn`) on both the running and the settled record.
//
// RESIDUAL LIMITATION (accepted for this task): the `action_request` frame is still
// emitted before the handler runs, so a slow observer can sample one paint between the
// announcement and the refusal's result. The fix removes the SUSTAINED lie, not the
// one-frame window; closing that needs a preflight/reservation protocol change.
//
// Run: yarn vitest run src/server/turn-projector-action-expiry.test.ts   (cwd packages/underload/harness)

import { describe, expect, it } from 'vitest';
import type { HarnessEvent } from '../engine/harness';
import type { DisplayProjectContext, TurnDisplayOp, TurnSection } from '../engine/shared/turn-display';
import type { SessionTurn } from './protocol';
import { createTurnProjector, projectTurn } from './turn-projector';

const CONTEXT: DisplayProjectContext = { entry: 'one' };

const turnOf = (overrides: Partial<SessionTurn> = {}): SessionTurn => ({
    id: 'turn-1',
    index: 0,
    prompt: 'ask the owner',
    status: 'running',
    startedAt: 1_000,
    updatedAt: 1_000,
    events: [],
    eventTimes: [],
    ...overrides
});

// One recorded event per 10 ms, so every stamp below is an index the reader can count.
const timeOf = (index: number): number => 1_000 + index * 10;

const SETTLE_AT = 5_000;

type Folded = {
    turn: SessionTurn;
    ops: TurnDisplayOp[][];
    display: () => ReturnType<ReturnType<typeof createTurnProjector>['display']>;
    summary: () => ReturnType<ReturnType<typeof createTurnProjector>['summary']>;
    settle: (status: 'done') => TurnDisplayOp[];
};

const fold = (events: HarnessEvent[]): Folded => {
    const turn = turnOf();
    const projector = createTurnProjector(turn, CONTEXT);
    const ops: TurnDisplayOp[][] = [];

    events.forEach((event, index) => {
        turn.events.push(event);
        turn.eventTimes?.push(timeOf(index));
        ops.push(projector.apply(event, timeOf(index), index));
    });

    return {
        turn,
        ops,
        display: () => projector.display(),
        summary: () => projector.summary(),
        settle: (status) => {
            turn.status = status;
            turn.updatedAt = SETTLE_AT;

            return projector.settle(status, SETTLE_AT);
        }
    };
};

const nodesOf = (result: Folded): unknown[] => result.display().sections[0].nodes;

const cardOf = (result: Folded, cardId: string): unknown =>
    (nodesOf(result) as Record<string, unknown>[]).find((node) => node.id === cardId);

// The `step:set` patches one frame emitted, narrowed to the shape a live watcher applies.
const stepPatchesOf = (ops: TurnDisplayOp[]): Extract<TurnDisplayOp, { op: 'step:set' }>[] =>
    ops.filter((op): op is Extract<TurnDisplayOp, { op: 'step:set' }> => op.op === 'step:set');

const patchesFor = (ops: TurnDisplayOp[], cardId: string): unknown[] =>
    stepPatchesOf(ops)
        .filter((op) => op.step.id === cardId)
        .map((op) => ({ sectionId: op.sectionId, step: op.step }));

// ---------------------------------------------------------------------------
// Frame builders (the shapes the runtime records)
// ---------------------------------------------------------------------------

const ROOT = { id: 'inv-root' };

const start = (): HarnessEvent => ({ type: 'start', agent: 'one', model: 'gpt-x', thread: ROOT });

// The call the model made. Its name is what the viewer would associate with the result;
// the expiry join itself is the call id, which the runtime stamps on both frames.
const actionCall = (callId: string): HarnessEvent => ({
    type: 'tool_call',
    agent: 'one',
    call: { id: callId, name: 'actionRequest', arguments: '{"questions":[{"question":"Which target?"}]}' }
});

const actionRequest = (requestId: string, callId: string): HarnessEvent =>
    ({
        type: 'action_request',
        agent: 'one',
        callId,
        request: {
            requestId,
            question: 'Which target?',
            recommended: 'b',
            options: [
                { id: 'a', label: 'Alpha' },
                { id: 'b', label: 'Beta', description: 'preferred' }
            ],
            allowCustom: true
        }
    }) as HarnessEvent;

const actionAnswer = (requestId: string): HarnessEvent =>
    ({
        type: 'action_answer',
        agent: 'one',
        requestId,
        answer: { requestId, choice: { kind: 'option', optionId: 'b' }, source: 'owner' }
    }) as HarnessEvent;

// The runtime's conversion of a thrown/released handler: a non-`completed` tool result
// carrying the refusal text the model reads on its next request.
const refusedResult = (callId: string, content: string): HarnessEvent =>
    ({
        type: 'tool_result',
        agent: 'one',
        name: 'actionRequest',
        callId,
        content,
        isError: true,
        outcome: 'failed'
    }) as HarnessEvent;

// The server's per-session cap sentence after D3: the host owner answers, the asking model cannot
// answer its own questions, and the retry waits for an answer — the projector only keys on the
// failed result, but the fixture must not carry the retired misdirection.
const REFUSAL =
    'This session already has 10 unanswered action requests. The host owner must answer at least one of them before another request can start; this requester cannot answer its own questions. Wait for an answer to land, then retry (optionally with fewer questions).';

// ---------------------------------------------------------------------------
// The refused-card journals
// ---------------------------------------------------------------------------

// One refused call plus one UNRELATED pending question, so the per-call join is visible.
const refused = (): HarnessEvent[] => [
    start(), // 0 -> 1_000
    actionCall('call-1'), // 1 -> 1_010
    actionRequest('req-1', 'call-1'), // 2 -> 1_020  the card the server refuses
    actionRequest('req-2', 'call-2'), // 3 -> 1_030  a different call; still live
    refusedResult('call-1', REFUSAL), // 4 -> 1_040  the refusal's result
    { type: 'text', agent: 'one', delta: 'proceeding without an owner answer' }, // 5 -> 1_050
    {
        type: 'done',
        agent: 'one',
        message: {
            role: 'assistant',
            content: 'proceeding without an owner answer',
            reasoning: '',
            toolCalls: [],
            model: 'gpt-x',
            stopReason: 'stop'
        }
    } // 6 -> 1_060
];

// A batch that shares ONE call id: the first question was answered, then the call failed
// (a partial-batch replay). An answered card must never be downgraded.
const partiallyAnswered = (): HarnessEvent[] => [
    start(), // 0 -> 1_000
    actionCall('call-1'), // 1 -> 1_010
    actionRequest('req-1', 'call-1'), // 2 -> 1_020
    actionRequest('req-2', 'call-1'), // 3 -> 1_030
    actionAnswer('req-1'), // 4 -> 1_040  answered before the call's result arrived
    refusedResult('call-1', REFUSAL) // 5 -> 1_050  the refused remainder
];

const OPTIONS = [
    { id: 'a', label: 'Alpha' },
    { id: 'b', label: 'Beta', description: 'preferred' }
];

describe('D7 — a refused actionRequest card is expired by the call\'s own failed result', () => {
    it('expires the card of the refused call before settle, and leaves a sibling call alone', () => {
        const result = fold(refused());

        // THE WHOLE CARD, folded but NOT settled: only `action.expired` moved. The state,
        // start and end are untouched so the existing turn-end settle behaviour keeps
        // owning them (T-W24 pins the settled face below).
        expect(cardOf(result, '2')).toEqual({
            kind: 'action',
            id: '2',
            turnId: 'turn-1',
            sectionId: 'turn-1:0',
            callId: 'call-1',
            name: 'Which target?',
            state: 'running',
            startedAt: 1_020,
            action: {
                requestId: 'req-1',
                question: 'Which target?',
                options: OPTIONS,
                recommended: 'b',
                allowCustom: true,
                expired: true
            },
            detail: { stepId: '2', hasResult: false, truncated: false }
        });

        // THE WIRE PATCH from the result frame (index 4): exactly ONE `step:set` for the
        // card, and its step carries the expiry. A live watcher (what the browser applies)
        // reads this, not the cold view.
        expect(patchesFor(result.ops[4], '2')).toEqual([
            {
                sectionId: 'turn-1:0',
                step: {
                    kind: 'action',
                    id: '2',
                    turnId: 'turn-1',
                    sectionId: 'turn-1:0',
                    callId: 'call-1',
                    name: 'Which target?',
                    state: 'running',
                    startedAt: 1_020,
                    action: {
                        requestId: 'req-1',
                        question: 'Which target?',
                        options: OPTIONS,
                        recommended: 'b',
                        allowCustom: true,
                        expired: true
                    },
                    detail: { stepId: '2', hasResult: false, truncated: false }
                }
            }
        ]);

        // THE SIBLING CALL is not touched by another call's refusal: still running, still
        // answerable (`expired: false`), and the result frame emitted no patch for it.
        expect(cardOf(result, '3')).toMatchObject({
            callId: 'call-2',
            state: 'running',
            action: { requestId: 'req-2', expired: false }
        });
        expect(patchesFor(result.ops[4], '3')).toEqual([]);

        // The refusal itself is still a failed tool card (the model's evidence), and the
        // action card did not consume the result: it has no result step.
        expect(cardOf(result, '1')).toMatchObject({ name: 'actionRequest', state: 'error', outcome: 'failed' });
    });

    it('preserves the existing turn-end settle face on the refused card', () => {
        const result = fold(refused());
        const settleOps = result.settle('done');

        // The T-W24 face, unchanged: the still-`running` card ends at its own stamp
        // (`startedAt`, the only card-plane stamp it ever had) with `error`, and its
        // expiry survives. This asserts the D7 patch did not disturb the settle rule.
        expect(cardOf(result, '2')).toEqual({
            kind: 'action',
            id: '2',
            turnId: 'turn-1',
            sectionId: 'turn-1:0',
            callId: 'call-1',
            name: 'Which target?',
            state: 'error',
            preview: 'the turn ended before this call returned',
            startedAt: 1_020,
            endedAt: 1_020,
            action: {
                requestId: 'req-1',
                question: 'Which target?',
                options: OPTIONS,
                recommended: 'b',
                allowCustom: true,
                expired: true
            },
            detail: { stepId: '2', hasResult: false, truncated: false }
        });

        // Two still-running cards (req-1 refused, req-2 never resolved), so settle patches
        // both — the refused card keeps the expiry D7 already wrote, and the sibling gets
        // the same terminal expired representation. The settled tool card is not patched.
        expect(patchesFor(settleOps, '2')).toHaveLength(1);
        expect(patchesFor(settleOps, '3')).toHaveLength(1);
        expect(stepPatchesOf(settleOps).map((op) => op.step.id)).toEqual(['2', '3']);

    });

    it('never downgrades a card that was already answered when the same call later fails', () => {
        const result = fold(partiallyAnswered());

        // req-1: its OWN answer frame settled it before the failure. The card is answered
        // (`state: 'ok'`) and the call's failed result left it byte-identical.
        expect(cardOf(result, '2')).toEqual({
            kind: 'action',
            id: '2',
            turnId: 'turn-1',
            sectionId: 'turn-1:0',
            callId: 'call-1',
            name: 'Which target?',
            state: 'ok',
            startedAt: 1_020,
            endedAt: 1_040,
            action: {
                requestId: 'req-1',
                question: 'Which target?',
                options: OPTIONS,
                recommended: 'b',
                allowCustom: true,
                answered: { choice: { kind: 'option', optionId: 'b' }, source: 'owner', at: 1_040 },
                expired: false
            },
            detail: { stepId: '2', resultStepId: '4', hasResult: true, truncated: false }
        });
        expect(patchesFor(result.ops[5], '2')).toEqual([]);

        // req-2: never answered, so the same result expires it — one call, per-card rule.
        expect(cardOf(result, '3')).toMatchObject({
            state: 'running',
            action: { requestId: 'req-2', expired: true }
        });
        expect(patchesFor(result.ops[5], '3')).toHaveLength(1);
    });

    it('serves the same expiry on the cold fold, running and settled', () => {
        const live = fold(refused());
        const runningCold = projectTurn(
            turnOf({
                status: 'running',
                events: [...live.turn.events],
                eventTimes: [...(live.turn.eventTimes ?? [])]
            }),
            CONTEXT
        );

        expect(runningCold.display).toEqual(live.display());
        expect(runningCold.summary).toEqual(live.summary());
        expect(
            (runningCold.display.sections[0] as TurnSection).nodes.find((node) => node.id === '2')
        ).toMatchObject({ state: 'running', action: { expired: true } });

        live.settle('done');

        const settledCold = projectTurn(live.turn, CONTEXT);

        expect(settledCold.display).toEqual(live.display());
        expect(settledCold.summary).toEqual(live.summary());
        expect(settledCold.display.sections[0].nodes.find((node) => node.id === '2')).toMatchObject({
            state: 'error',
            action: { expired: true }
        });
    });
});
