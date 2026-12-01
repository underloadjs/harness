// The unified record engine — the guarantees R3 promises and Decisions B/C/D/G/L/M/N/O/P
// define. Written against the requirements in
// docs/tasks/2026-11-08-records-engine.md, not against the implementation's output: every
// expectation below is an exact value the document or the old store contracts fix.
//
// Why this file drives the ENGINE rather than a harness: the harness integration (one
// store per session, `tasks` core, the routed runtime method) is pinned in
// src/harness.task.test.ts and src/harness.records.test.ts. What lives here is the set of
// rules that only the engine can answer — per-collection revisions and change windows,
// global ids, `define`/`drop` permanence, coded rejections, and the R9 stale payload.
//
// Identity model used throughout: the engine takes `by`/`threadId` from the caller context,
// never from arguments (task's rule, kept). `caller()` below is that context.

import { describe, expect, it } from 'vitest';
import {
    createRecordEngine,
    RECORD_DELIVERY_CAP_BYTES,
    RECORD_ERROR_CODES,
    RECORD_MAX_RESPONSE_BUDGET_BYTES,
    RECORD_MIN_RESPONSE_BUDGET_BYTES,
    RECORD_RESPONSE_BUDGET_BYTES
} from './records';
// The four built-in specs carry their own page budget (they are loaded by ./records.ts, which
// cannot be their source without an import cycle), so F1-6 pins them where they live.
import { CHAPTERS_COLLECTION } from './chapter';
import { LOCATIONS_COLLECTION } from './location';
import { PROFILES_COLLECTION } from './profile';
import { TASKS_COLLECTION } from './task';
// F1-6 pins the RELATION between this engine's page budget and the harness' delivery cap,
// so the cap is imported rather than quoted from memory (./knowledge.test.ts:262 does the
// same for the knowledge engine). F7-4 adds `RECORD_DELIVERY_CAP_BYTES` to that pair: the
// engine's clamp target and the guard's cap are ONE number, and a test that carried its own
// literal would not have caught the drift that caused the defect.
import { MODEL_TOOL_RESULT_BUDGET_BYTES } from './result-budget';
// The clamp measures in PAYLOAD bytes (escaped), which is the unit `boundToolResult` enforces
// the cap in and NOT the same number as `JSON.stringify(...)`'s UTF-8 length. Every "does it
// fit the delivery" assertion below uses this one (./payload-bytes.ts "WHY THIS EXISTS").
import { modelPayloadBytes } from './payload-bytes';
import type { RecordChange, RecordEntry, RecordsResult } from '../types';
// The model-facing schema and its runtime gate: R4/D4's `count` shape is a SCHEMA fact (the
// engine already refused a bad shape, only after the call), so the test drives the same door a
// model does. `RECORDS_METADATA` is the compatibility aggregation over the generated manifest,
// i.e. exactly the bytes the model is shown.
import { RECORDS_METADATA } from './metadata';
import { resolveToolParameters } from './schema-validation';

// One caller identity. `by` is what makes a write guarded and attributed; omit it for the
// identity-less direct/driver call that may still write blind.
const caller = (by?: string, threadId?: string) => ({
    ...(by === undefined ? {} : { by }),
    ...(threadId === undefined ? {} : { threadId })
});

// The engine speaks ToolContext, so these helpers build the minimal context the record
// tools read (`parameters`, `agent?.name`, `threadId`) and call the routed surface — the
// same door the harness routes a lane write through (Decision A).
const run = async (
    engine: ReturnType<typeof createRecordEngine>,
    tool: 'records' | 'tasks' | 'chapters' | 'profiles' | 'locations',
    parameters: Record<string, unknown>,
    by?: string,
    threadId?: string
): Promise<RecordsResult & Record<string, unknown>> =>
    (await engine.executeRecords(tool, {
        parameters,
        ...(by === undefined ? {} : { agent: { name: by } as never }),
        ...(threadId === undefined ? {} : { threadId })
    } as never)) as RecordsResult & Record<string, unknown>;

const tasks = (
    engine: ReturnType<typeof createRecordEngine>,
    parameters: Record<string, unknown>,
    by?: string,
    threadId?: string
) => run(engine, 'tasks', parameters, by, threadId);

const addTasks = async (engine: ReturnType<typeof createRecordEngine>, count: number, by = 'author') => {
    for (let index = 0; index < count; index += 1) {
        await tasks(engine, { tasks: [{ text: `task ${index + 1}` }] }, by);
    }
};

// The stable code a rejection must carry (Decision O): `error.name`, `error.code`, and the
// first token of the message, so a wrapper and a wire consumer can branch without prose.
const expectCode = async (
    call: Promise<unknown>,
    code: string
): Promise<{ message: string; details?: unknown }> => {
    try {
        await call;
    } catch (error) {
        const failure = error as { name: string; code?: string; message: string; details?: unknown };

        expect(failure.code).toBe(code);
        expect(failure.name).toBe(code);
        expect(failure.message.startsWith(`${code}: `)).toBe(true);

        return { message: failure.message, ...(failure.details === undefined ? {} : { details: failure.details }) };
    }

    throw new Error(`expected a ${code} rejection, and the call succeeded`);
};

describe('records engine — one store, one id space (F3)', () => {
    it('draws ids from one counter across collections, so a chapter never reuses a task id', async () => {
        const engine = createRecordEngine();

        await addTasks(engine, 3);
        const chapter = (await run(
            engine,
            'chapters',
            { action: 'add', title: 'Opening', summary: 'Cold open' },
            'author'
        )) as { chapter: RecordEntry };

        // Globally unique: the three tasks took 1..3, so the first chapter is 4 — the
        // consequence Decision K/F3 accept deliberately.
        expect(chapter.chapter.id).toBe('4');
        expect(chapter.chapter.rev).toBe(1);
        expect(chapter.chapter.updatedBy).toBe('author');

        // `afterId` is "ids greater than X" FILTERED TO THE COLLECTION: the tasks live at
        // 1..3, so a task walk from cursor 3 is empty rather than returning chapter 4.
        const after = await tasks(engine, { afterId: '3' });

        expect(after.tasks).toEqual([]);
        expect(after.page).toEqual({ offset: 3, limit: 20, hasMore: false, afterId: '3' });
    });

    it('persists every collection under one snapshot map and restores it whole', async () => {
        const engine = createRecordEngine();

        await addTasks(engine, 1);
        await run(engine, 'profiles', { action: 'add', name: 'Ada', description: 'Engineer' }, 'author');

        const saved = JSON.parse(JSON.stringify(engine.snapshot()));

        expect(Object.keys(saved.collections).sort()).toEqual([
            'chapters',
            'locations',
            'profiles',
            'tasks'
        ]);
        // One store-level counter, not four (T3).
        expect(saved.nextId).toBe(3);

        engine.reset();
        expect((await tasks(engine, {})).counts).toEqual({ total: 0, completed: 0, pending: 0 });

        engine.restore(saved);

        const restoredTasks = await tasks(engine, {});

        expect(restoredTasks.tasks).toEqual([
            {
                id: '1',
                text: 'task 1',
                completed: false,
                rev: 1,
                updatedBy: 'author',
                updatedAt: restoredTasks.tasks![0].updatedAt
            }
        ]);
        expect(saved.nextId).toBe(3);
    });
});

describe('records engine — per-collection revisions and change windows (Decision B)', () => {
    it('keeps `since` on one collection free of another collection events', async () => {
        const engine = createRecordEngine();

        const first = await tasks(engine, { tasks: [{ text: 'Keep an eye on this' }] }, 'author');
        const watermark = first.storeRev as number;

        // Ten unrelated writes somewhere else must not wake a task reader, and must not
        // touch the task collection's storeRev.
        for (let index = 0; index < 10; index += 1) {
            await run(engine, 'chapters', { action: 'add', title: `C${index}`, summary: 's' }, 'editor');
        }

        const feed = await tasks(engine, { since: watermark });

        expect(feed.storeRev).toBe(1);
        expect(feed.changes).toEqual([]);
        expect(feed.changesHasMore).toBe(false);
        expect(feed.changesTruncated).toBe(false);

        // The chapters LIST carries no storeRev (its historical shape), so the
        // collection's own revision is read through the engine surface.
        const chapterFeed = await run(engine, 'records', { collection: 'chapters', since: 0 });

        expect(chapterFeed.storeRev).toBe(10);
        expect((chapterFeed.changes as unknown[]).length).toBe(10);
    });

    it('keeps mergeDisjoint provable after a burst of writes to a DIFFERENT collection', async () => {
        const engine = createRecordEngine();

        const read = await tasks(engine, { tasks: [{ text: 'Base' }] }, 'author');
        const base = (read.tasks as RecordEntry[])[0];

        // The eviction symptom F6 named: with ONE shared window, 240 writes elsewhere
        // would push the task events out of the 200-entry FIFO and turn a provable merge
        // into a refusal. Per-collection windows make the burst irrelevant — spread over
        // TWO collections so neither one hits its own 200-record store bound.
        for (let index = 0; index < 120; index += 1) {
            await run(engine, 'chapters', { action: 'add', title: `Burst ${index}`, summary: 's' }, 'editor');
        }

        for (let index = 0; index < 120; index += 1) {
            await run(engine, 'profiles', { action: 'add', name: `P${index}`, description: 'd' }, 'editor');
        }

        // A concurrent task edit lands (the only change in the task window). It carries
        // its token, because an identified write is guarded (Decision N's CAS rule).
        await tasks(
            engine,
            { tasks: [{ id: base.id, completed: true }], expects: [{ id: base.id, rev: base.rev }] },
            'editor',
            'thread-editor'
        );

        // Now the stale patch that touches a DIFFERENT field must still apply.
        const merged = await tasks(
            engine,
            {
                tasks: [{ id: base.id, text: 'Rewritten' }],
                expects: [{ id: base.id, rev: base.rev }],
                mergeDisjoint: true
            },
            'author',
            'thread-author'
        );

        expect((merged.tasks as RecordEntry[])[0]).toEqual({
            id: '1',
            text: 'Rewritten',
            completed: true,
            // rev 2 came from the concurrent `completed` change and rev 3 from this
            // merged `text` change: a disjoint merge still pays a revision, it only
            // skips the refusal.
            rev: 3,
            updatedBy: 'author',
            updatedThreadId: 'thread-author',
            updatedAt: (merged.tasks as RecordEntry[])[0].updatedAt
        });
    });
});

describe('records engine — no locks, and one complete conflict answer (Decision P, R9)', () => {
    it('accepts every patch unless it is stale, and the refusal carries the current values', async () => {
        const engine = createRecordEngine();

        const read = await tasks(engine, { tasks: [{ text: 'Shared' }] }, 'researcher');
        const base = (read.tasks as RecordEntry[])[0];

        // Thread A wins the race, token in hand.
        await tasks(
            engine,
            { tasks: [{ id: '1', text: 'Thread A won' }], expects: [{ id: '1', rev: 1 }] },
            'coder',
            'thread-a'
        );

        // Thread B sent the same `expects` rev. Nothing about WHO it is blocks the write
        // (Decision N: authorship grants nothing); only staleness does.
        const failure = await expectCode(
            tasks(
                engine,
                { tasks: [{ id: '1', text: 'Thread B late' }], expects: [{ id: '1', rev: base.rev }] },
                'writer',
                'thread-b'
            ),
            RECORD_ERROR_CODES.staleRecord
        );

        // R9: the caller learns the reason AND the current record, so it never re-reads.
        expect(failure.message).toContain('changed since revision 1 (now 2, last edited by "coder"');
        expect(failure.message).toContain('changed fields: text');
        expect(failure.message).toContain(
            'current: {"id":"1","text":"Thread A won","completed":false,"rev":2,"updatedBy":"coder","updatedThreadId":"thread-a"'
        );

        const details = failure.details as {
            expectedRev: number;
            currentRev: number;
            updatedBy: string;
            changedFields: string[];
            entry: RecordEntry;
        };

        expect(details.expectedRev).toBe(1);
        expect(details.currentRev).toBe(2);
        expect(details.updatedBy).toBe('coder');
        expect(details.changedFields).toEqual(['text']);
        expect(details.entry).toEqual({
            id: '1',
            text: 'Thread A won',
            completed: false,
            rev: 2,
            updatedBy: 'coder',
            updatedThreadId: 'thread-a',
            updatedAt: details.entry.updatedAt
        });

        // There is no owner field to strand: after the conflict, ANY thread may write
        // immediately with the current token.
        const retry = await tasks(
            engine,
            { tasks: [{ id: '1', text: 'Thread B retried' }], expects: [{ id: '1', rev: 2 }] },
            'writer',
            'thread-b'
        );

        expect((retry.tasks as RecordEntry[])[0].text).toBe('Thread B retried');
        expect((retry.tasks as RecordEntry[])[0].updatedBy).toBe('writer');
        expect(Object.keys((retry.tasks as RecordEntry[])[0]).sort()).toEqual([
            // Plain lexicographic order: 'updatedAt' sorts before 'updatedBy'.
            'completed',
            'id',
            'rev',
            'text',
            'updatedAt',
            'updatedBy',
            'updatedThreadId'
        ]);
    });

    it('refuses an identified write that skipped its token, and lets an anonymous one through', async () => {
        const engine = createRecordEngine();

        await tasks(engine, { tasks: [{ text: 'Blind' }] });

        const guarded = await expectCode(
            tasks(engine, { tasks: [{ id: '1', completed: true }] }, 'author'),
            RECORD_ERROR_CODES.guardedWrite
        );

        // 0009 — the sentence stays byte-identical (the advice "read it first" is correct);
        // what was added is the record the advice points at, appended in the exact
        // `current: {…}` shape `stale-record` has always used. The tail after `"rev":1,` is
        // the store's `updatedAt`, which this file does not fake, hence `toContain`.
        expect(guarded.message).toContain(
            'guarded-write: guarded write: pass "expects" [{ id, rev }] for task "1" (read it first). ' +
                'current: {"id":"1","text":"Blind","completed":false,"rev":1,'
        );

        // The structured twin, for a caller that branches on the code instead of prose.
        expect((guarded.details as { entry: RecordEntry }).entry).toEqual({
            id: '1',
            text: 'Blind',
            completed: false,
            rev: 1,
            updatedAt: (guarded.details as { entry: RecordEntry }).entry.updatedAt
        });

        // The pre-T1 host/driver path stays: no identity, no token required.
        await tasks(engine, { tasks: [{ id: '1', completed: true }] });
        const page = await tasks(engine, {});

        expect((page.tasks as RecordEntry[])[0].completed).toBe(true);
    });

    // -----------------------------------------------------------------------
    // R-0009 — the guarded-write refusal used to carry `{ id }` and nothing else while
    // `stale-record` on the SAME record returned the whole current entry, so the error
    // that most needed the retry `rev` was the one that omitted it, and every first write
    // to every record cost a third call. Both throw sites now emit the `stale-record`
    // payload through the same budgeted helper (`stalePayloadOf`): no new budget, no new
    // shape, no new sentence.
    // -----------------------------------------------------------------------
    it('0009: a guarded patch carries the record and the rev a one-step retry needs', async () => {
        const engine = createRecordEngine();

        await tasks(engine, { tasks: [{ text: 'Blind' }] }, 'author');

        const failure = await expectCode(
            tasks(engine, { tasks: [{ id: '1', completed: true }] }, 'author'),
            RECORD_ERROR_CODES.guardedWrite
        );
        const details = failure.details as { id: string; projected: boolean; entry: RecordEntry };

        // Acceptance 1, the cheap case: a `getOnly`-free collection fits inside the budget,
        // so the WHOLE record rides the refusal and nothing is withheld.
        expect(details.id).toBe('1');
        expect(details.projected).toBe(false);
        expect(details.entry).toEqual({
            id: '1',
            text: 'Blind',
            completed: false,
            rev: 1,
            updatedBy: 'author',
            updatedAt: details.entry.updatedAt
        });
        expect(failure.message).toContain(
            'current: {"id":"1","text":"Blind","completed":false,"rev":1,"updatedBy":"author",'
        );

        // Acceptance 2: the retry is sent with the rev THIS refusal handed back, with no
        // read in between — refusal then write, two calls where the old shape cost three.
        const retry = await tasks(
            engine,
            { tasks: [{ id: '1', completed: true }], expects: [{ id: '1', rev: details.entry.rev as number }] },
            'author'
        );

        expect((retry.tasks as RecordEntry[])[0].rev).toBe(2);
        expect((retry.tasks as RecordEntry[])[0].completed).toBe(true);
    });

    it('0009: a guarded removal returns the record it is about to delete', async () => {
        const engine = createRecordEngine();

        await tasks(engine, { tasks: [{ text: 'Doomed' }] }, 'author');

        const failure = await expectCode(
            tasks(engine, { remove: ['1'] }, 'author'),
            RECORD_ERROR_CODES.guardedWrite
        );
        const details = failure.details as { id: string; projected: boolean; entry: RecordEntry };

        // The removal site carries it too: an identified caller that named `remove` without
        // a token still learns the id, the rev, and who last touched the record.
        expect(details.id).toBe('1');
        expect(details.projected).toBe(false);
        expect(details.entry).toEqual({
            id: '1',
            text: 'Doomed',
            completed: false,
            rev: 1,
            updatedBy: 'author',
            updatedAt: details.entry.updatedAt
        });
        // Under budget there is no degradation to report, so the key is ABSENT rather than
        // empty — the same rule the engine applies to every optional key.
        expect('note' in details).toBe(false);
        expect(failure.message).toContain(
            'current: {"id":"1","text":"Doomed","completed":false,"rev":1,"updatedBy":"author",'
        );
    });

    it('0009: a guarded patch over the payload budget returns the projection and says what it withheld', async () => {
        const engine = createRecordEngine();

        // Three `getOnly` bodies whose combined size clears RECORD_STALE_PAYLOAD_BUDGET_BYTES
        // (8 KiB, src/core/records.ts:179), so the full entry cannot ride the refusal — the
        // exact case the budget exists for ("a conflict into a second flood").
        await run(
            engine,
            'records',
            {
                define: {
                    name: 'bulky',
                    fields: [
                        { key: 'title', type: 'text', required: true, maxLength: 42 },
                        { key: 'alpha', type: 'text', maxLength: 4000, getOnly: true },
                        { key: 'beta', type: 'text', maxLength: 4000, getOnly: true },
                        { key: 'gamma', type: 'text', maxLength: 2000, getOnly: true }
                    ]
                }
            },
            'author'
        );

        const added = await run(
            engine,
            'records',
            {
                collection: 'bulky',
                entries: [
                    {
                        title: 'Ship',
                        alpha: 'a'.repeat(4000),
                        beta: 'b'.repeat(4000),
                        gamma: 'c'.repeat(2000)
                    }
                ]
            },
            'author'
        );
        const id = (added.entry as RecordEntry).id as string;

        const failure = await expectCode(
            run(engine, 'records', { collection: 'bulky', entries: [{ id, title: 'Ship it' }] }, 'author'),
            RECORD_ERROR_CODES.guardedWrite
        );
        const details = failure.details as {
            projected: boolean;
            entry: RecordEntry;
            note: string;
        };

        expect(details.projected).toBe(true);
        // Acceptance 1's other half: the degradation is the projection a page already
        // uses, and the `note` names what left, in the collection's declaration order.
        expect(details.note).toBe('"alpha", "beta", "gamma"');
        // DROPPED, not emptied: an `alpha: ""` would read as "no body", not "not shown".
        expect(details.entry).toEqual({
            id,
            title: 'Ship',
            rev: 1,
            updatedBy: 'author',
            updatedAt: details.entry.updatedAt
        });
        // The message says it out loud rather than truncating mid-JSON, in the same
        // clause `stale-record` composes.
        expect(failure.message).toContain('(projection: "alpha", "beta", "gamma" omitted)');
        // And the withheld bodies really are gone from what the caller receives.
        expect(failure.message).not.toContain('aaaa');
    });
});

// ---------------------------------------------------------------------------
// R4 — the stale-record advice. `mergeDisjoint` used to be recommended on every
// refusal, including the two calls where it cannot help: a removal (the schemas
// promise it never merges one) and a patch that had already sent it. The advice is
// now composed from what the caller actually sent.
// ---------------------------------------------------------------------------
describe('records engine — the stale refusal only recommends what the caller can use (R4)', () => {
    // Two records, each moved to rev 2 by a third party: id "1" by a `text` change
    // (so a later `text` patch clashes) and id "2" by a `completed` change.
    const raced = async (engine: ReturnType<typeof createRecordEngine>) => {
        await run(engine, 'tasks', { tasks: [{ text: 'One' }, { text: 'Two' }, { text: 'Three' }] }, 'author');
        await run(
            engine,
            'tasks',
            { tasks: [{ id: '1', text: 'One by editor' }], expects: [{ id: '1', rev: 1 }] },
            'editor'
        );
        await run(
            engine,
            'tasks',
            { tasks: [{ id: '2', completed: true }], expects: [{ id: '2', rev: 1 }] },
            'editor'
        );
    };

    it('T4.1: a removal cannot carry mergeDisjoint at all, flagged or not', async () => {
        const engine = createRecordEngine();

        await raced(engine);

        // R11 — the case this test used to pin ("the caller HAD sent the flag, and was told
        // to send it") is now refused at the top of the plan instead: a removal has no patch,
        // so `mergeDisjoint` guards nothing and accepting it silently was the defect. The
        // refusal runs BEFORE any store read, so it does not matter that the token is stale —
        // the malformed argument is reported as the malformed argument it is.
        const flagged = await expectCode(
            run(
                engine,
                'tasks',
                { remove: ['2'], expects: [{ id: '2', rev: 1 }], mergeDisjoint: true },
                'latecomer'
            ),
            RECORD_ERROR_CODES.invalidInput
        );

        expect(flagged.message).toBe(
            'invalid-input: tasks "mergeDisjoint" applies to a patch whose record changed under ' +
                'it; this call sends no patch, so there is nothing for it to merge.'
        );

        // Same call without the flag: the stale removal answers with its own refusal, and the
        // flag is never recommended for it (the R4 rule this test was written for).
        const plain = await expectCode(
            run(engine, 'tasks', { remove: ['2'], expects: [{ id: '2', rev: 1 }] }, 'latecomer'),
            RECORD_ERROR_CODES.staleRecord
        );

        expect(plain.message.includes('mergeDisjoint')).toBe(false);
        expect(plain.message).toContain('retry with "expects" [{ id: "2", rev: 2 }].');
    });

    it('T4.1: a stale patch that already set mergeDisjoint names the clashing field instead of re-recommending it', async () => {
        const engine = createRecordEngine();

        await raced(engine);

        // The provable case: the refusal at `mergeConcurrentFields`'s clash check, which
        // already named the field — now pinned, because R4 asks for it on this path.
        const clash = await expectCode(
            run(
                engine,
                'tasks',
                { tasks: [{ id: '1', text: 'One by the latecomer' }], expects: [{ id: '1', rev: 1 }], mergeDisjoint: true },
                'latecomer'
            ),
            RECORD_ERROR_CODES.staleRecord
        );

        expect(clash.message).toBe(
            'stale-record: tasks "1" changed since revision 1 (now 2, last edited by "editor"); ' +
                '"mergeDisjoint" cannot merge "text" because this patch sets it too.'
        );
        expect(clash.message.includes('or pass "mergeDisjoint": true')).toBe(false);
        expect((clash.details as { clash: string[] }).clash).toEqual(['text']);
    });

    it('T4.1: a stale patch WITHOUT the flag keeps the advice sentence verbatim', async () => {
        const engine = createRecordEngine();

        await raced(engine);

        const failure = await expectCode(
            run(engine, 'tasks', { tasks: [{ id: '1', text: 'late' }], expects: [{ id: '1', rev: 1 }] }, 'latecomer'),
            RECORD_ERROR_CODES.staleRecord
        );

        // Unchanged wording — three existing pins (harness.task.test.ts,
        // server/workers/lane-authority.test.ts) quote this sentence exactly.
        expect(failure.message).toContain(
            'changed fields: text; retry with "expects" [{ id: "1", rev: 2 }] or pass "mergeDisjoint": true. current: '
        );
        expect((failure.details as { changedFields: string[] }).changedFields).toEqual(['text']);
        expect((failure.details as { clash?: string[] }).clash).toBeUndefined();
    });

    it('T4: a stale patch with the flag whose coverage aged out says the flag is spent, and claims no clash', async () => {
        const engine = createRecordEngine();

        // 101 adds, then id "1" moves to rev 2 at event 102, then 300 more events push
        // every id-"1" entry out of the 200-event FIFO window. The token is still stale;
        // the LOG can no longer show why, which is the sub-case where no clash exists.
        await run(engine, 'tasks', { tasks: [{ text: 'target' }, ...Array.from({ length: 100 }, (_, index) => ({ text: `filler ${index}` }))] }, 'author');
        await run(engine, 'tasks', { tasks: [{ id: '1', text: 'target v2' }], expects: [{ id: '1', rev: 1 }] }, 'editor');

        const fillers = Array.from({ length: 100 }, (_, index) => String(index + 2));

        for (let round = 0; round < 3; round += 1) {
            await run(engine, 'tasks', { tasks: fillers.map((id) => ({ id, completed: round % 2 === 0 })) });
        }

        const window = engine.snapshot().collections.tasks as { storeRev: number; changes: RecordChange[] };

        expect(window.storeRev).toBe(402);
        expect(window.changes.some((change) => change.id === '1' && change.op === 'update')).toBe(false);

        const failure = await expectCode(
            run(
                engine,
                'tasks',
                { tasks: [{ id: '1', text: 'holey' }], expects: [{ id: '1', rev: 1 }], mergeDisjoint: true },
                'latecomer'
            ),
            RECORD_ERROR_CODES.staleRecord
        );

        // No re-recommendation, and no invented clash: the sentence states only what the
        // engine knows — the flag is set and the window cannot back a merge up.
        expect(failure.message).toContain(
            'retry with "expects" [{ id: "1", rev: 2 }]; "mergeDisjoint" is already set, ' +
                'and the change window no longer covers every revision since 1, so it cannot prove this patch disjoint. current: '
        );
        expect(failure.message.includes('or pass "mergeDisjoint": true')).toBe(false);
        expect(failure.message.includes('cannot merge')).toBe(false);

        const details = failure.details as { changedFields?: string[]; clash?: string[] };

        expect(details.changedFields).toBeUndefined();
        expect(details.clash).toBeUndefined();
    });
});

// ---------------------------------------------------------------------------
// R5 — a token naming an id that is not in THIS collection used to answer one
// fabricated sentence for every miss: "was removed since revision N; the id is free
// again". The id counter is global, so the record was often live in another
// collection, and ids are never re-claimed inside a session. The three cases are now
// told apart, with the change log as the only evidence for claiming a removal.
// ---------------------------------------------------------------------------
describe('records engine — a token for an absent id tells the truth (R5)', () => {
    it('T5.1: names the collection that owns the id, and never claims a removal or a free id', async () => {
        const engine = createRecordEngine();

        await run(engine, 'tasks', { tasks: [{ text: 'A task' }] }, 'author');

        const profile = (await run(
            engine,
            'profiles',
            { action: 'add', name: 'Ada', description: 'Engineer' },
            'author'
        )) as { profile: RecordEntry };
        const foreignId = profile.profile.id;

        // R-0012 — the CODE is `unknown-record`, not `stale-record`: a token cannot be stale
        // about a record this collection never held, and `stale-record` sent the caller to
        // re-read a `tasks` list that would never contain the id. The SENTENCE is unchanged,
        // because naming the collection that DOES hold it is the actionable half.
        const failure = await expectCode(
            run(
                engine,
                'tasks',
                { tasks: [{ id: foreignId, text: 'mine now' }], expects: [{ id: foreignId, rev: 1 }] },
                'author'
            ),
            RECORD_ERROR_CODES.unknownRecord
        );

        expect(failure.message).toBe(
            `unknown-record: tasks id "${foreignId}" belongs to "profiles" — re-read that collection.`
        );
        expect(failure.message.includes('was removed')).toBe(false);
        expect(failure.message.includes('free again')).toBe(false);
        // No `removed` detail: nothing was removed.
        expect(failure.details).toEqual({
            id: foreignId,
            expectedRev: 1,
            currentRev: 0,
            updatedBy: 'unknown',
            collection: 'profiles'
        });

        // The owner is the truth: the profile is live where the message says it is.
        const owner = (await run(engine, 'profiles', { action: 'get', id: foreignId })) as {
            profile: RecordEntry;
        };

        expect(owner.profile.id).toBe(foreignId);
        expect(owner.profile.rev).toBe(1);

        // The same miss reported through the engine surface names the same owner.
        await expectCode(
            run(
                engine,
                'records',
                { collection: 'tasks', entries: [{ id: foreignId, text: 'mine now' }], expects: [{ id: foreignId, rev: 1 }] },
                'author'
            ),
            RECORD_ERROR_CODES.unknownRecord
        );
    });

    it('T5.2/T5.3: a genuine removal keeps the removed-since wording, minus the free-id promise', async () => {
        const engine = createRecordEngine();

        await run(engine, 'tasks', { tasks: [{ text: 'Doomed' }] }, 'author');
        await run(engine, 'tasks', { remove: ['1'], expects: [{ id: '1', rev: 1 }] }, 'author');

        const failure = await expectCode(
            run(engine, 'tasks', { tasks: [{ id: '1', text: 'ghost' }], expects: [{ id: '1', rev: 1 }] }, 'author'),
            RECORD_ERROR_CODES.staleRecord
        );

        expect(failure.message).toBe(
            'stale-record: tasks "1" was removed since revision 1 — re-read the list and add or retry.'
        );
        expect(failure.message.includes('free again')).toBe(false);
        // T5.3: the detail survives, because the log really does hold the removal.
        expect((failure.details as { removed: boolean }).removed).toBe(true);

        // And the promise that was dropped was false: ids are never re-claimed, so the
        // next add takes a NEW id rather than the removed one.
        const added = (await run(engine, 'tasks', { tasks: [{ text: 'Next' }] }, 'author')) as {
            tasks: RecordEntry[];
        };

        expect(added.tasks.map((task) => task.id)).toEqual(['2']);
    });

    it('T5.2/T5.3: an id this collection never had claims neither a removal nor a free id', async () => {
        const engine = createRecordEngine();

        await run(engine, 'tasks', { tasks: [{ text: 'Only one' }] }, 'author');

        const failure = await expectCode(
            run(engine, 'tasks', { tasks: [{ id: '9999', text: 'never' }], expects: [{ id: '9999', rev: 1 }] }, 'author'),
            RECORD_ERROR_CODES.staleRecord
        );

        // 0011 (proposal step 2) — this refusal used to hedge between two causes in one
        // sentence because it could not tell them apart. It can now: the id was never
        // minted (the counter is global and monotonic), so nothing was ever removed. The
        // aged-out sibling is pinned in the next test.
        expect(failure.message).toBe(
            'stale-record: tasks has no task with id "9999" — "tasks" never held it, and ' +
                "this collection's change log holds no removal for it either. Re-read the list."
        );
        expect(failure.message.includes('was removed')).toBe(false);
        expect(failure.message.includes('free again')).toBe(false);
        // One cause, so the sentence may not offer a choice.
        expect(failure.message.includes(' or ')).toBe(false);
        // No `removed` key at all (T5.3), asserted on the whole details object.
        expect(failure.details).toEqual({
            id: '9999',
            expectedRev: 1,
            currentRev: 0,
            updatedBy: 'unknown'
        });
    });

    // 0011 (issue 0011, acceptance criterion 2) — the two causes of an absent id with no
    // removal in the log now get DIFFERENT sentences, and each states one cause:
    //   - an id this store never minted (the counter never went that high), and
    //   - a record that really was removed, whose removal event has been trimmed out of the
    //     200-event window.
    // The second is provable because the window still says where it starts: `storeRev` runs
    // to 599 while the oldest retained event is 400, and the id was minted (it is below the
    // counter), so the absence is the window's, not the record's.
    it('0011: an id whose removal aged out states that one cause, and names the floor', async () => {
        const engine = createRecordEngine();

        // 200 adds (the batch cap), then id 1 is REMOVED — the removal is event 201.
        await run(
            engine,
            'tasks',
            { tasks: Array.from({ length: 200 }, (_, index) => ({ text: `task ${index + 1}` })) },
            'author'
        );
        await run(engine, 'tasks', { remove: ['1'], expects: [{ id: '1', rev: 1 }] }, 'author');

        // Two rounds of flips across the surviving 199 ids = 398 more events, so the window
        // has dropped everything before revision 400 — including the removal at 201. The
        // writes go through the identity-less driver call: no token churn, no attribution.
        const fillerIds = Array.from({ length: 199 }, (_, index) => String(index + 2));

        for (let round = 0; round < 2; round += 1) {
            await run(engine, 'tasks', {
                tasks: fillerIds.map((id) => ({ id, completed: round === 0 }))
            });
        }

        const window = engine.snapshot().collections.tasks as { storeRev: number; changes: RecordChange[] };

        // 200 adds + 1 remove + 398 updates = 599 recorded events, and the FIFO keeps the
        // last 200: revisions 400..599. Neither of id 1's events (1 and 201) survives.
        expect(window.storeRev).toBe(599);
        expect(window.changes).toHaveLength(200);
        expect(window.changes[0].rev).toBe(400);
        expect(window.changes.some((change) => change.id === '1')).toBe(false);

        const agedOut = await expectCode(
            run(engine, 'tasks', { tasks: [{ id: '1', text: 'ghost' }], expects: [{ id: '1', rev: 1 }] }, 'author'),
            RECORD_ERROR_CODES.staleRecord
        );

        expect(agedOut.message).toBe(
            'stale-record: tasks has no task with id "1" — its removal is older than this ' +
                "collection's retained change window, which now starts at revision 400 (200 events), so the " +
                'log can no longer show it. Re-read the list.'
        );
        expect((agedOut.details as { oldestAvailableRev: number }).oldestAvailableRev).toBe(400);

        // The never-minted id, in the SAME trimmed collection, gets the other sentence —
        // the floor alone would have hedged here, the id counter is what separates them.
        const neverExisted = await expectCode(
            run(engine, 'tasks', { tasks: [{ id: '9999', text: 'ghost' }], expects: [{ id: '9999', rev: 1 }] }, 'author'),
            RECORD_ERROR_CODES.staleRecord
        );

        expect(neverExisted.message).toBe(
            'stale-record: tasks has no task with id "9999" — "tasks" never held it, and this ' +
                "collection's change log (which now starts at revision 400) holds no removal for it either. " +
                'Re-read the list.'
        );
        expect(neverExisted.message).not.toBe(agedOut.message);
        expect((neverExisted.details as { oldestAvailableRev?: number }).oldestAvailableRev).toBeUndefined();
    });
});

describe('records engine — coded rejections (Decision O)', () => {
    it('refuses an unknown collection naming what IS defined, never an empty page', async () => {
        const engine = createRecordEngine();

        const failure = await expectCode(
            run(engine, 'records', { collection: 'tsak' }),
            RECORD_ERROR_CODES.unknownCollection
        );

        expect(failure.message).toContain('records has no collection "tsak"');
        expect(failure.message).toContain('defined collections: tasks, chapters, profiles, locations');
        expect((failure.details as { defined: string[] }).defined).toEqual([
            'tasks',
            'chapters',
            'profiles',
            'locations'
        ]);
    });

    it('codes a field over its cap and an over-cap add, and burns no id for either', async () => {
        const engine = createRecordEngine();

        await addTasks(engine, 200);

        const tooLong = await expectCode(
            tasks(engine, { tasks: [{ text: 'x'.repeat(4_001) }] }, 'author'),
            RECORD_ERROR_CODES.fieldTooLong
        );

        // 0012 (F-STORE 11) — the count named in the message is now labelled honestly: it
        // is a UTF-16 code-unit count (`.length`), not a code-point/grapheme count. A string
        // of astral emoji reports double its visible length, and the message says so.
        expect(tooLong.message).toBe(
            'field-too-long: tasks "text" is 4001 characters, counted as UTF-16 code units; the limit is 4000. Shorten it and retry.'
        );

        const full = await expectCode(
            tasks(engine, { tasks: [{ text: 'One too many' }] }, 'author'),
            RECORD_ERROR_CODES.storeFull
        );

        // 0012 (R7) — the advice is count-aware now (see the new batch case below). At
        // exactly one over the cap it stays singular and keeps the code prefix, so this
        // single-add refusal is still told apart byte-for-byte.
        expect(full.message).toBe(
            'store-full: tasks would hold 201 tasks; the maximum is 200. Remove one before adding.'
        );

        // A rejected add never consumes an id (the profile store's stance, kept engine-wide).
        const page = await tasks(engine, { limit: 1, offset: 199 });

        expect((page.tasks as RecordEntry[])[0].id).toBe('200');

        // Removals ARE netted off the capacity check, so one call may restate a full list.
        const restated = await tasks(
            engine,
            { tasks: [{ text: 'Replacement' }], remove: ['200'], expects: [{ id: '200', rev: 1 }] },
            'author'
        );

        expect(restated.counts).toEqual({ total: 200, completed: 0, pending: 200 });
    });
});

describe('records engine — collections are declared, extensible, and permanent (Decisions C, M)', () => {
    const definition = {
        name: 'notes',
        fields: [
            { key: 'body', type: 'text', required: true, maxLength: 500 },
            { key: 'pinned', type: 'boolean', default: false }
        ]
    };

    it('registers a new collection and serves it under the name the agent chose', async () => {
        const engine = createRecordEngine();

        const defined = await run(engine, 'records', { define: definition }, 'author');

        expect(defined.collection).toBe('notes');

        const added = await run(
            engine,
            'records',
            { collection: 'notes', entries: [{ body: 'Ship the engine' }] },
            'author'
        );

        expect(added.entries).toEqual([
            {
                id: '1',
                body: 'Ship the engine',
                pinned: false,
                rev: 1,
                updatedBy: 'author',
                updatedAt: (added.entries as RecordEntry[])[0].updatedAt
            }
        ]);
        expect(added.counts).toEqual({ total: 1 });
    });

    it('refuses to re-define a name that exists, and to drop a collection that is not empty', async () => {
        const engine = createRecordEngine();

        await run(engine, 'records', { define: definition }, 'author');

        // A silent merge would let an agent change a live contract mid-session.
        await expectCode(
            run(engine, 'records', { define: { ...definition, maxRecords: 5 } }, 'author'),
            RECORD_ERROR_CODES.collectionExists
        );

        await expectCode(
            run(engine, 'records', { collection: 'tasks', drop: true }, 'author'),
            RECORD_ERROR_CODES.collectionPermanent
        );

        await run(engine, 'records', { collection: 'notes', entries: [{ body: 'one' }] }, 'author');
        await expectCode(
            run(engine, 'records', { collection: 'notes', drop: true }, 'author'),
            RECORD_ERROR_CODES.collectionNotEmpty
        );

        // Empty, and defined by an agent: droppable.
        await run(engine, 'records', { collection: 'notes', remove: ['1'], expects: [{ id: '1', rev: 1 }] }, 'author');
        const dropped = await run(engine, 'records', { collection: 'notes', drop: true }, 'author');

        expect(dropped.collection).toBe('notes');
        await expectCode(run(engine, 'records', { collection: 'notes' }), RECORD_ERROR_CODES.unknownCollection);
    });

    it('rediscovera a defined collection after snapshot/restore, with its entries', async () => {
        const engine = createRecordEngine();

        await run(engine, 'records', { define: definition }, 'author');
        await run(engine, 'records', { collection: 'notes', entries: [{ body: 'kept' }] }, 'author');

        const saved = JSON.parse(JSON.stringify(engine.snapshot()));

        engine.restore(saved);

        const reread = await run(engine, 'records', { collection: 'notes' });

        expect((reread.entries as RecordEntry[])[0].body).toBe('kept');
        // The definition persisted too, so the caps still bind after a restart.
        await expectCode(
            run(engine, 'records', { collection: 'notes', entries: [{ body: 'x'.repeat(501) }] }, 'author'),
            RECORD_ERROR_CODES.fieldTooLong
        );
    });

    // -----------------------------------------------------------------------
    // R-0010 — `define` beside a `collection` was refused by the engine's own guard as
    // "ambiguous and refused, not merged", and silently consumed by the entry point that
    // actually runs: the live session sent `{ collection: "unicode", define: { name:
    // "verifyG", … } }`, got a SUCCESS, and read back `"collection": "verifyG"` — a
    // different name than the one it sent, with no warning. The pair is now refused at
    // that entry point too, in the engine guard's exact wording.
    // -----------------------------------------------------------------------
    const VERIFY = {
        name: 'verifyG',
        fields: [{ key: 'note', type: 'text', maxLength: 40 }]
    };

    const BUILT_INS = ['chapters', 'locations', 'profiles', 'tasks'];

    it('0010: records refuses define beside a collection and registers nothing', async () => {
        const engine = createRecordEngine();

        const before = await run(engine, 'records', {}, 'author');
        const pair = await expectCode(
            run(engine, 'records', { collection: 'unicode', define: VERIFY }, 'author'),
            RECORD_ERROR_CODES.invalidInput
        );

        // Acceptance 1: one wording, the engine's own sentence, reused verbatim.
        expect(pair.message).toBe(
            'invalid-input: records "define" registers a NEW collection, so it takes no "collection" beside it.'
        );

        // Acceptance 2: the refusal registers nothing, so the name list is what it was
        // before the call — and the caller's `unicode` typo is still reported as the typo
        // it is on the next call, not papered over by a new collection.
        expect(before).toEqual(await run(engine, 'records', {}, 'author'));
        expect((await run(engine, 'records', {}, 'author')).collections).toEqual(BUILT_INS);
    });

    it('0010: the wrapper path answers the identical refusal and changes nothing', async () => {
        const engine = createRecordEngine();

        // The batch wrapper copies the caller's parameters verbatim into the engine input
        // (`{ ...raw }` at src/core/records.ts:3551), so this is the one path that still
        // reaches `executeCollection`'s own guard (`:2903`) — it must not answer with a
        // second wording, and it must not merge the pair into the wrapper's collection.
        const pair = await expectCode(
            tasks(engine, { tasks: [{ text: 'Ride' }], define: VERIFY }, 'author'),
            RECORD_ERROR_CODES.invalidInput
        );

        expect(pair.message).toBe(
            'invalid-input: records "define" registers a NEW collection, so it takes no "collection" beside it.'
        );
        expect((await tasks(engine, {})).tasks).toEqual([]);
        expect((await run(engine, 'records', {}, 'author')).collections).toEqual(BUILT_INS);
    });

    it('0010: define on its own still registers — the call the rule protects is unchanged', async () => {
        const engine = createRecordEngine();

        const defined = await run(engine, 'records', { define: VERIFY }, 'author');

        expect(defined.collection).toBe('verifyG');
        expect((await run(engine, 'records', {}, 'author')).collections).toEqual([
            ...BUILT_INS,
            'verifyG'
        ]);
    });
});

// ---------------------------------------------------------------------------
// R2 — offset pages and keyset pages enumerate DIFFERENT orders on a sortable
// collection, and the seam between them is where records used to be lost. The doc's
// fixture is used verbatim: five records whose prio order is not their id order.
// Nothing here hardcodes an id: the engine mints them from one global counter
// (F3), so the add result is the only trustworthy source.
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// R1/T1.1 — the `tasks` batch reshape. For a single-id answer the engine DELETES
// `entries` and sets `entry` (src/core/records.ts, `plan.lookups.length === 1`), and
// for a one-record mutation it sets `entry` beside the page. The batch branch of
// `toWrapperResult` read only `entries`, so `?? []` turned a FOUND record into
// `{"tasks":[]}` and threw the record away — the opposite of what the tool's own
// schema promises at src/tools/runtime/tasks.tool.ts:70.
// ---------------------------------------------------------------------------
describe('records engine — the batch wrapper keeps the single-record answer (R1)', () => {
    it('T1.1: tasks with one id answers with entry, and several ids with entries', async () => {
        const engine = createRecordEngine();

        const added = await run(engine, 'tasks', { tasks: [{ text: 'Read me' }, { text: 'And me' }] }, 'author');
        const records = added.tasks as RecordEntry[];

        // A two-record add carries the page only: `entry` stays conditional on the
        // engine having exactly one affected record, so the fix is not "always emit it".
        expect(records).toHaveLength(2);
        expect(added.entry).toBeUndefined();

        const [first, second] = records;
        const single = await run(engine, 'tasks', { ids: [first.id as string] });

        // The record is back, whole: the projection a single-record `get` uses.
        expect(single.entry).toEqual({
            id: first.id,
            text: 'Read me',
            completed: false,
            rev: 1,
            updatedBy: 'author',
            updatedAt: first.updatedAt
        });
        // The plural stays an empty list for a one-id answer — that is the engine's
        // "entries deleted" contract, not the lost record.
        expect(single.tasks).toEqual([]);
        // Nothing else in the shape moved.
        expect(single.counts).toEqual({ total: 2, completed: 0, pending: 2 });
        expect(single.page).toEqual({ offset: 0, limit: 20, hasMore: false });
        expect(single.storeRev).toBe(2);

        // Several ids still answer with the list, and no `entry`.
        const several = await run(engine, 'tasks', { ids: [first.id as string, second.id as string] });

        expect(several.entry).toBeUndefined();
        expect((several.tasks as RecordEntry[]).map((task) => task.id)).toEqual([first.id, second.id]);

        // `entry` survives alongside a change feed too (the doc noted `records` already
        // did this; the wrapper must not lose it the way it lost the record).
        const withFeed = await run(engine, 'tasks', { ids: [first.id as string], since: 1 });

        expect((withFeed.entry as RecordEntry).id).toBe(first.id);
        expect((withFeed.changes as RecordChange[]).map((change) => [change.rev, change.op, change.id])).toEqual([
            [2, 'add', second.id]
        ]);
        expect(withFeed.changesHasMore).toBe(false);
        expect(withFeed.changesTruncated).toBe(false);

        // A single-record ADD carries `entry` as well as the page (R1's second half).
        const oneAdd = await run(engine, 'tasks', { tasks: [{ text: 'Just one' }] }, 'author');

        expect((oneAdd.entry as RecordEntry).text).toBe('Just one');
        expect((oneAdd.tasks as RecordEntry[])).toHaveLength(3);

        // A nonexistent id is still the loud `unknown-record`, never an empty list.
        await expectCode(
            run(engine, 'tasks', { ids: ['404'] }),
            RECORD_ERROR_CODES.unknownRecord
        );
    });

    // T1.1 EXTENSION — the batch branch dropped `result.removed` the same way it dropped
    // `entry`. The engine answers ANY call that deleted ≥1 record with `removed`, an ARRAY
    // of full copies (src/core/records.ts:2804-2813 mint the copies, :2853 attaches them);
    // `toWrapperResult` now surfaces ONE record — the singular `removed` — only when
    // exactly one was deleted, mirroring both `entry` (`affected.length === 1`, :2857) and
    // the action-wrapper branch (`removed: (result.removed ?? [])[0]`, :3253).
    it('T1.1 extension: tasks removing one record answers with removed, and a multi-record call never does', async () => {
        const engine = createRecordEngine();

        const added = await run(engine, 'tasks', { tasks: [{ text: 'Keep' }, { text: 'Drop' }] }, 'author');
        const [keep, drop] = added.tasks as RecordEntry[];

        // A removal by an identified caller is a guarded write, so it carries the token
        // it read (the same rule harness.task.test.ts pins).
        const single = await run(
            engine,
            'tasks',
            { remove: [drop.id as string], expects: [{ id: drop.id as string, rev: 1 }] },
            'author'
        );

        // The deleted record comes back WHOLE — text, `rev` and the writer attribution
        // included — beside the survivor page. This is the body the caller used to lose.
        expect(single.removed).toEqual({
            id: drop.id,
            text: 'Drop',
            completed: false,
            rev: 1,
            updatedBy: 'author',
            updatedAt: drop.updatedAt
        });
        expect((single.tasks as RecordEntry[]).map((task) => task.id)).toEqual([keep.id]);
        expect(single.counts).toEqual({ total: 1, completed: 0, pending: 1 });
        expect(single.page).toEqual({ offset: 0, limit: 20, hasMore: false });
        // Two adds + one removal = three recorded events.
        expect(single.storeRev).toBe(3);

        // `entry` and `removed` are SEPARATE facts: a removal puts nothing in `affected`
        // (:2857), so this one-record answer arrives as `removed` and not as `entry`.
        expect(single.entry).toBeUndefined();

        // MULTI-RECORD keeps the historical page-only shape — exactly as a two-record add
        // and a several-id read keep it for `entry`. The key is conditional, not always on.
        const twoMore = await run(engine, 'tasks', { tasks: [{ text: 'X' }, { text: 'Y' }] }, 'author');
        // A mutation answers with a PAGE of the whole collection, so the add result also
        // carries the surviving `keep` at the head — the two NEW records are the tail.
        const extra = (twoMore.tasks as RecordEntry[]).slice(-2);
        const multi = await run(
            engine,
            'tasks',
            {
                remove: extra.map((task) => task.id as string),
                expects: extra.map((task) => ({ id: task.id as string, rev: 1 }))
            },
            'author'
        );

        expect(multi.removed).toBeUndefined();
        expect(multi.entry).toBeUndefined();
        expect((multi.tasks as RecordEntry[]).map((task) => task.id)).toEqual([keep.id]);
        expect(multi.counts).toEqual({ total: 1, completed: 0, pending: 1 });

        // Nothing is LOST to a caller that removes several records: the un-wrapped
        // `records` surface returns the engine result verbatim (:3183), where `removed`
        // stays the full array of every record the call deleted.
        const seeded = await run(
            engine,
            'records',
            { collection: 'tasks', entries: [{ text: 'Z' }, { text: 'W' }] },
            'author'
        );
        const pair = (seeded.entries as RecordEntry[]).slice(-2);
        const engineRemoved = await run(
            engine,
            'records',
            {
                collection: 'tasks',
                remove: pair.map((entry) => entry.id as string),
                expects: pair.map((entry) => ({ id: entry.id as string, rev: 1 }))
            },
            'author'
        );

        expect((engineRemoved.removed as RecordEntry[]).map((entry) => [entry.id, entry.text])).toEqual([
            [pair[0].id, 'Z'],
            [pair[1].id, 'W']
        ]);
    });
});

describe('records engine — the two page orders and the cursor between them (R2)', () => {
    const SORTABLE_FIXTURE = {
        name: 'd2fixture',
        fields: [
            { key: 'label', type: 'text', required: true },
            { key: 'prio', type: 'integer', sortable: true }
        ]
    };

    // Builds the fixture and reports both orders, with the ids read out of the add.
    const sortableFixture = async (engine: ReturnType<typeof createRecordEngine>) => {
        await run(engine, 'records', { define: SORTABLE_FIXTURE }, 'author');

        const added = await run(
            engine,
            'records',
            {
                collection: 'd2fixture',
                entries: [
                    { label: 'A', prio: 5 },
                    { label: 'B', prio: 1 },
                    { label: 'C', prio: 9 },
                    { label: 'D', prio: 3 },
                    { label: 'E', prio: 7 }
                ]
            },
            'author'
        );

        // The mutation answer is an ordered PAGE, so it hands back the five records in
        // prio order — the labels are what map them to their minted ids.
        const byLabel = new Map(
            (added.entries as RecordEntry[]).map((entry) => [entry.label as string, entry.id])
        );
        const idOf = (label: string): string => byLabel.get(label) as string;

        return {
            idOf,
            // Page order = `prio` ascending; id order = insertion order (A..E).
            pageOrder: ['B', 'D', 'A', 'E', 'C'].map(idOf),
            idOrder: ['A', 'B', 'C', 'D', 'E'].map(idOf)
        };
    };

    // Walks to exhaustion in ONE mode and reports the ids seen plus every page object.
    const offsetWalk = async (
        engine: ReturnType<typeof createRecordEngine>,
        collection: string,
        limit: number
    ) => {
        const seen: string[] = [];
        const pages: RecordsResult['page'][] = [];
        let offset = 0;

        for (let guard = 0; guard < 10; guard += 1) {
            const result = await run(engine, 'records', { collection, offset, limit });

            seen.push(...(result.entries as RecordEntry[]).map((entry) => entry.id));
            pages.push(result.page);

            if (!result.page.hasMore) break;

            offset = result.page.nextOffset as number;
        }

        return { seen, pages };
    };

    const keysetWalk = async (
        engine: ReturnType<typeof createRecordEngine>,
        collection: string,
        afterId: string,
        limit: number
    ) => {
        const seen: string[] = [];
        const pages: RecordsResult['page'][] = [];

        for (let guard = 0; guard < 10; guard += 1) {
            const result = await run(engine, 'records', { collection, afterId, limit });

            seen.push(...(result.entries as RecordEntry[]).map((entry) => entry.id));
            pages.push(result.page);

            if (!result.page.hasMore) break;

            afterId = result.page.nextAfterId as string;
        }

        return { seen, pages };
    };

    it('T2.3a: walks a sortable collection to exhaustion by offset, seeing each record once in page order', async () => {
        const engine = createRecordEngine();
        const { pageOrder } = await sortableFixture(engine);

        const { seen, pages } = await offsetWalk(engine, 'd2fixture', 2);

        // Every record exactly once, in PAGE order (prio ascending) — the order R2 must
        // not silently turn into id order.
        expect(seen).toEqual(pageOrder);
        expect([...seen].sort()).toEqual([...pageOrder].sort());
        // The three pages, exactly: cursors only while `hasMore`, and `nextAfterId`
        // present on the two pages that offer one because this collection is sortable.
        expect(pages).toEqual([
            { offset: 0, limit: 2, hasMore: true, nextOffset: 2, nextAfterId: pageOrder[1] },
            { offset: 2, limit: 2, hasMore: true, nextOffset: 4, nextAfterId: pageOrder[3] },
            { offset: 4, limit: 2, hasMore: false }
        ]);
    });

    it('T2.3b: walks a sortable collection to exhaustion by keyset from below the smallest id, seeing each record once in id order', async () => {
        const engine = createRecordEngine();
        const { idOrder } = await sortableFixture(engine);

        // "Below the minimum id" is derived, not guessed: one below the smallest id the
        // fixture actually got.
        const belowMin = String(Math.min(...idOrder.map(Number)) - 1);

        const { seen, pages } = await keysetWalk(engine, 'd2fixture', belowMin, 2);

        // Every record exactly once, in ID order — the complete walk the reworded
        // `afterId` description promises (T2.2).
        expect(seen).toEqual(idOrder);
        expect(pages).toEqual([
            { offset: 0, limit: 2, hasMore: true, afterId: belowMin, nextAfterId: idOrder[1] },
            { offset: 2, limit: 2, hasMore: true, afterId: idOrder[1], nextAfterId: idOrder[3] },
            { offset: 4, limit: 2, hasMore: false, afterId: idOrder[3] }
        ]);
    });

    it('T2.3c: sets an offset page\'s nextAfterId to the MAXIMUM id it returned, not its last element', async () => {
        const engine = createRecordEngine();
        const { idOf, pageOrder, idOrder } = await sortableFixture(engine);

        const first = await run(engine, 'records', { collection: 'd2fixture', limit: 3 });
        const entries = first.entries as RecordEntry[];

        // limit 3 cuts the page after the prio-5 record, so the LAST element is that
        // record's id while the LARGEST id on the page belongs to the prio-3 record.
        // `nextAfterId` must be the largest one, or T2.1 is cosmetic.
        expect(entries.map((entry) => entry.id)).toEqual(pageOrder.slice(0, 3));
        expect(entries[entries.length - 1].id).toBe(idOf('A'));
        expect(first.page.nextAfterId).toBe(idOf('D'));
        expect(first.page.nextAfterId).not.toBe(entries[entries.length - 1].id);

        // The cursor is an id the walk has already returned, and it is the maximum of
        // the whole fixture's first three page-order records — i.e. resuming keyset
        // from it cannot skip a record this page carried with a smaller id.
        expect(idOrder.includes(first.page.nextAfterId as string)).toBe(true);
        expect(Number(first.page.nextAfterId)).toBe(
            Math.max(...pageOrder.slice(0, 3).map(Number))
        );

        // Page 2 (offset 3) reports the rest, and the last page carries no cursor.
        const second = await run(engine, 'records', {
            collection: 'd2fixture',
            offset: 3,
            limit: 3
        });

        expect((second.entries as RecordEntry[]).map((entry) => entry.id)).toEqual(
            pageOrder.slice(3)
        );
        expect(second.page).toEqual({ offset: 3, limit: 3, hasMore: false });
    });

    it('T2.3d: leaves an offset page of a NON-sortable collection without nextAfterId', async () => {
        const engine = createRecordEngine();

        await run(engine, 'tasks', { tasks: [{ text: 'one' }, { text: 'two' }, { text: 'three' }] }, 'author');

        const page = await run(engine, 'tasks', { limit: 2 });

        // `tasks` declares no sortable field, so its page order IS its id order and
        // `nextOffset` stays sufficient on its own — the exact page shape, which is the
        // assertion that `nextAfterId` is absent rather than merely unset-to-nothing.
        expect(page.page).toEqual({ offset: 0, limit: 2, hasMore: true, nextOffset: 2 });

        // A keyset page there is unchanged too: it keeps its own cursor and nothing else.
        const keyset = await run(engine, 'tasks', { afterId: '0', limit: 2 });

        expect(keyset.page).toEqual({
            offset: 0,
            limit: 2,
            hasMore: true,
            afterId: '0',
            nextAfterId: '2'
        });
    });
});

// ---------------------------------------------------------------------------
// R3 — `drop` + re-`define` used to rebuild the collection at storeRev 0, which
// stranded every client cursor and answered a perfectly good watermark with
// "ahead of the store". The engine now keeps a per-NAME high-water mark (runtime
// only; the snapshot keys stay exactly as they were) and gives a stranded token its
// own code.
// ---------------------------------------------------------------------------
describe('records engine — drop + re-define keeps the revision epoch (R3)', () => {
    const NOTES = {
        name: 'notes',
        fields: [{ key: 'body', type: 'text', required: true }]
    };

    // Emptying a collection is the only way to drop it (Decision M), so the epoch has
    // to be spent on adds and removals before the drop.
    const fillThenDrop = async (engine: ReturnType<typeof createRecordEngine>) => {
        await run(engine, 'records', { define: NOTES }, 'author');

        const added = await run(
            engine,
            'records',
            {
                collection: 'notes',
                entries: [{ body: 'one' }, { body: 'two' }, { body: 'three' }]
            },
            'author'
        );
        const ids = (added.entries as RecordEntry[]).map((entry) => entry.id);

        const emptied = await run(
            engine,
            'records',
            { collection: 'notes', remove: ids, expects: ids.map((id) => ({ id, rev: 1 })) },
            'author'
        );

        await run(engine, 'records', { collection: 'notes', drop: true }, 'author');

        // 3 adds + 3 removals, one event each, all in the collection's own window.
        expect(emptied.storeRev).toBe(6);

        return emptied.storeRev as number;
    };

    it('T3.1: continues storeRev across a drop and a re-define of the same name', async () => {
        const engine = createRecordEngine();

        const strandedAt = await fillThenDrop(engine);

        const redefined = await run(engine, 'records', { define: NOTES }, 'author');

        // Exactly one past the highest revision the DROPPED epoch reached, so no client
        // can hold a token that the new epoch has to call "the future", and no revision
        // number is ever re-used under the same name.
        expect(redefined.storeRev).toBe(strandedAt + 1);
        expect(redefined.storeRev).toBe(7);

        // A first-time name is untouched by all of this: storeRev 0, as before R3.
        expect(
            (
                await run(
                    engine,
                    'records',
                    { define: { name: 'fresh', fields: [{ key: 'body', type: 'text', required: true }] } },
                    'author'
                )
            ).storeRev
        ).toBe(0);
    });

    it('T3.2: a stranded token gets revision-epoch-reset, and invalid-input stays reserved for the future', async () => {
        const engine = createRecordEngine();

        await fillThenDrop(engine);
        await run(engine, 'records', { define: NOTES }, 'author');

        // The doc's reproduction: the watermark a client saved before the drop. It is
        // NOT ahead of the store (the store is now ahead of IT), so `invalid-input` was
        // the wrong diagnosis and the token could never be accepted again.
        const stranded = await expectCode(
            run(engine, 'records', { collection: 'notes', since: 3 }, 'author'),
            RECORD_ERROR_CODES.revisionEpochReset
        );

        expect(stranded.message).toBe(
            'revision-epoch-reset: notes "since" 3 predates the current change log ' +
                '(the collection was dropped and re-defined; storeRev is now 7) — resync from scratch.'
        );
        expect(stranded.details).toEqual({
            collection: 'notes',
            since: 3,
            epochFloor: 7,
            storeRev: 7
        });

        // The last revision of the dropped epoch is stranded for the same reason.
        await expectCode(
            run(engine, 'records', { collection: 'notes', since: 6 }, 'author'),
            RECORD_ERROR_CODES.revisionEpochReset
        );

        // `invalid-input` keeps its original meaning and wording: a revision the store
        // has genuinely not produced yet.
        const future = await expectCode(
            run(engine, 'records', { collection: 'notes', since: 8 }, 'author'),
            RECORD_ERROR_CODES.invalidInput
        );

        expect(future.message).toBe(
            'invalid-input: notes "since" is revision 8, ahead of the store (storeRev 7); read the list first.'
        );

        // A token AT the floor is accepted and resolves against the new log: the write
        // below is the only event after it.
        const wrote = await run(engine, 'records', { collection: 'notes', entries: [{ body: 'after' }] }, 'author');

        expect(wrote.storeRev).toBe(8);

        const feed = await run(engine, 'records', { collection: 'notes', since: 7 }, 'author');

        expect((feed.changes as RecordChange[]).map((change) => [change.rev, change.op, change.id])).toEqual(
            [[8, 'add', (wrote.entries as RecordEntry[])[0].id]]
        );
        expect(feed.changesTruncated).toBe(false);
        expect(feed.changesHasMore).toBe(false);
    });

    it('T3 stop-condition 4: reset() still rewinds every revision to 0 by design', async () => {
        const engine = createRecordEngine();

        await fillThenDrop(engine);
        expect((await run(engine, 'records', { define: NOTES }, 'author')).storeRev).toBe(7);

        engine.reset();

        // A reset is a declared clean start, not a drop: the defined collection goes
        // with it, and so does the epoch bookkeeping — otherwise a reset would refuse
        // the `since: 0` that is correct again by definition.
        await expectCode(
            run(engine, 'records', { collection: 'notes' }),
            RECORD_ERROR_CODES.unknownCollection
        );
        expect((await run(engine, 'records', { define: NOTES }, 'author')).storeRev).toBe(0);
        expect((await run(engine, 'records', { collection: 'notes', since: 0 })).storeRev).toBe(0);
        expect((await tasks(engine, {})).storeRev).toBe(0);
    });

    it('T3: the epoch is runtime-only — the snapshot keys stay exact and a restore reseeds it', async () => {
        const engine = createRecordEngine();

        await fillThenDrop(engine);
        await run(engine, 'records', { define: NOTES }, 'author');

        const saved = JSON.parse(JSON.stringify(engine.snapshot())) as {
            nextId: number;
            collections: Record<string, { definition: unknown; items: unknown[]; storeRev: number; changes: unknown[] }>;
        };

        // No new persisted key, so `readRecordsStoreState`'s exact-key validation (and
        // every snapshot written before R3) keeps working unchanged.
        expect(Object.keys(saved)).toEqual(['nextId', 'collections']);
        expect(Object.keys(saved.collections.notes)).toEqual([
            'definition',
            'items',
            'storeRev',
            'changes'
        ]);
        expect(saved.collections.notes.storeRev).toBe(7);

        engine.reset();
        engine.restore(saved);

        // Restored into a fresh engine, the persisted revision is answerable...
        expect((await run(engine, 'records', { collection: 'notes', since: 7 })).changes).toEqual([]);

        // ...and it seeds the high-water mark, so the NEXT drop + re-`define` stays
        // monotonic across the restart rather than falling back to 0.
        await run(engine, 'records', { collection: 'notes', drop: true }, 'author');
        expect((await run(engine, 'records', { define: NOTES }, 'author')).storeRev).toBe(8);
    });
});

// ---------------------------------------------------------------------------
// R6 — the read surface could answer "what records are here" but never "what IS this
// collection": a `define`d spec was write-only, which in the reported session cost four
// failed `define` calls discovering the accepted `count` shapes. `describe` reads the
// stored definition back, and a `records` call with no `collection` now lists the names
// instead of only being able to throw them.
// ---------------------------------------------------------------------------
describe('records engine — reading a collection\'s own spec back (R6)', () => {
    // Every cap a `define` may set, all non-default, so a describe answer that merely
    // echoed the engine defaults would fail this.
    const PROBEG = {
        name: 'probeg1',
        maxRecords: 7,
        fields: [
            { key: 'title', type: 'text', required: true, maxLength: 42 },
            { key: 'body', type: 'text', maxLength: 500, getOnly: true },
            { key: 'rank', type: 'integer', sortable: true, max: 999 },
            { key: 'kind', type: 'enum', values: ['note', 'task', 'someday'], count: true },
            { key: 'done', type: 'boolean', default: false, count: { key: 'done', complement: 'open' } }
        ]
    };

    // The shape `readFieldDefinition` actually STORES: it omits a key that was never
    // sent rather than storing it empty, and it normalizes nothing else.
    const STORED_PROBEG = {
        name: 'probeg1',
        fields: [
            { key: 'title', type: 'text', required: true, maxLength: 42 },
            { key: 'body', type: 'text', maxLength: 500, getOnly: true },
            { key: 'rank', type: 'integer', sortable: true, max: 999 },
            { key: 'kind', type: 'enum', values: ['note', 'task', 'someday'], count: true },
            { key: 'done', type: 'boolean', default: false, count: { key: 'done', complement: 'open' } }
        ],
        maxRecords: 7,
        // The verbatim answer here is the engine default, i.e. the number the store
        // enforces: 64 KiB (`RECORD_RESPONSE_BUDGET_BYTES`, ./records.ts). F7-4 (2026-11-25)
        // restored it after F1-6 had lowered it to 24,576 — the budget is the CALLER's
        // request, and the 32,768-byte harness cap is enforced separately, at serve time, by
        // `clampToDeliveryCap` (./records.ts).
        responseBudgetBytes: 65_536
    };

    it('T6.1: describe returns the stored definition verbatim, caps included', async () => {
        const engine = createRecordEngine();

        await run(engine, 'records', { define: PROBEG }, 'author');
        await run(engine, 'records', { collection: 'probeg1', entries: [{ title: 'Ship it', kind: 'task' }] }, 'author');

        const described = await run(engine, 'records', { collection: 'probeg1', describe: true }, 'author');

        expect(described.collection).toBe('probeg1');
        expect(described.definition).toEqual(STORED_PROBEG);

        // The envelope is the engine's own single shape: an empty page, the collection's
        // real counts and revision, and NOTHING written by the call.
        expect(described.entries).toEqual([]);
        expect(described.page).toEqual({ offset: 0, limit: 20, hasMore: false });
        expect(described.storeRev).toBe(1);
        expect(described.counts).toEqual({ total: 1, note: 0, task: 1, someday: 0, done: 0, open: 1 });

        // The answer is the TRUTH, not a copy of a wish: the caps it reports are the caps
        // the store enforces.
        await expectCode(
            run(engine, 'records', { collection: 'probeg1', entries: [{ title: 'x'.repeat(43), kind: 'note' }] }, 'author'),
            RECORD_ERROR_CODES.fieldTooLong
        );

        // And the returned object is DETACHED — widening a cap on an answer must not
        // widen it in the store (the same copy-on-the-way-out rule as an entry).
        (described.definition as { maxRecords: number }).maxRecords = 99;
        (described.definition as { fields: { values?: string[] }[] }).fields[3].values?.push('accidental');

        expect(
            (
                await run(engine, 'records', { collection: 'probeg1', describe: true }, 'author')
            ).definition
        ).toEqual(STORED_PROBEG);
    });

    it('T6.1: describe is a read on its own — a batch beside it and a non-boolean are refused', async () => {
        const engine = createRecordEngine();

        await run(engine, 'records', { define: PROBEG }, 'author');

        const mixed = await expectCode(
            run(engine, 'records', { collection: 'probeg1', describe: true, entries: [{ title: 'quiet', kind: 'note' }] }, 'author'),
            RECORD_ERROR_CODES.invalidInput
        );

        expect(mixed.message).toBe(
            'invalid-input: probeg1 "describe" reads a collection\'s definition on its own; send it without "entries", "remove", "ids", "since", "offset", "limit", "afterId" or "where".'
        );

        // Nothing was written by the refused call — and the facet keys are always present,
        // so an empty collection answers zeros rather than a bare `{ total: 0 }`.
        expect((await run(engine, 'records', { collection: 'probeg1' })).counts).toEqual({
            total: 0,
            note: 0,
            task: 0,
            someday: 0,
            done: 0,
            open: 0
        });

        await expectCode(
            run(engine, 'records', { collection: 'probeg1', describe: 'yes' }, 'author'),
            RECORD_ERROR_CODES.invalidInput
        );

        // `describe: false` is an ordinary read, not an error and not an answer.
        const plain = await run(engine, 'records', { collection: 'probeg1', describe: false }, 'author');

        expect(plain.definition).toBeUndefined();
        expect(plain.entries).toEqual([]);
    });

    // Review F5 — the guard used to refuse only `entries`/`remove`/`ids`, so every READ
    // control beside `describe: true` rode along unvalidated and silently did nothing.
    // `since: 999` was the worst case: the very same value is a loud "ahead of the store"
    // refusal on an ordinary read, and a refusal the caller never heard while asking for a
    // definition. All five controls are now refused, and only beside `describe: true`.
    it('T6.1/F5: describe refuses since, offset, limit, afterId and where beside it', async () => {
        const engine = createRecordEngine();

        await run(engine, 'records', { define: PROBEG }, 'author');

        const message =
            `invalid-input: probeg1 "describe" reads a collection's definition on its own; ` +
            'send it without "entries", "remove", "ids", "since", "offset", "limit", "afterId" or "where".';

        // The exact reported case: garbage `since` beside a describe.
        const stranded = await expectCode(
            run(engine, 'records', { collection: 'probeg1', describe: true, since: 999 }, 'author'),
            RECORD_ERROR_CODES.invalidInput
        );

        expect(stranded.message).toBe(message);

        // Every other read control, one at a time, so no single guard can be the only one
        // that fires. `offset`/`limit`/`afterId` are all VALID page values here — the
        // refusal is the combination, never the value.
        await expectCode(
            run(engine, 'records', { collection: 'probeg1', describe: true, offset: 0 }, 'author'),
            RECORD_ERROR_CODES.invalidInput
        );
        await expectCode(
            run(engine, 'records', { collection: 'probeg1', describe: true, limit: 5 }, 'author'),
            RECORD_ERROR_CODES.invalidInput
        );
        await expectCode(
            run(engine, 'records', { collection: 'probeg1', describe: true, afterId: '1' }, 'author'),
            RECORD_ERROR_CODES.invalidInput
        );

        // `where` is refused BEFORE its value is validated, so this never reaches the
        // field-name check: the combination is the caller's error.
        const filtered = await expectCode(
            run(engine, 'records', { collection: 'probeg1', describe: true, where: { kind: 'nope' } }, 'author'),
            RECORD_ERROR_CODES.invalidInput
        );

        expect(filtered.message).toBe(message);

        // The guard is scoped to `describe: true`. Off, the same `since: 999` is answered
        // by the ordinary rule and the same message, and the `limit` still pages.
        const stillFuture = await expectCode(
            run(engine, 'records', { collection: 'probeg1', describe: false, since: 999 }, 'author'),
            RECORD_ERROR_CODES.invalidInput
        );

        expect(stillFuture.message).toBe(
            'invalid-input: probeg1 "since" is revision 999, ahead of the store (storeRev 0); read the list first.'
        );

        const paged = await run(engine, 'records', { collection: 'probeg1', describe: false, limit: 5 }, 'author');

        expect(paged.page).toEqual({ offset: 0, limit: 5, hasMore: false });

        // A describe with NOTHING beside it still answers — the refusals above cost the
        // call nothing.
        expect(((await run(engine, 'records', { collection: 'probeg1', describe: true }, 'author')).definition as { name: string }).name).toBe('probeg1');
    });

    it('T6.2: a records call with no collection lists the names, and every unknown-collection wording is unchanged', async () => {
        const engine = createRecordEngine();

        const bare = await run(engine, 'records', {});

        // Sorted, so two harnesses answer identically; the built-ins are the whole set.
        expect(bare.collections).toEqual(['chapters', 'locations', 'profiles', 'tasks']);
        expect(bare.entries).toEqual([]);
        expect(bare.counts).toEqual({ total: 4 });
        // No single collection is addressed, so there is no store revision to report.
        expect(bare.storeRev).toBe(0);

        await run(engine, 'records', { define: PROBEG }, 'author');

        expect((await run(engine, 'records', {})).collections).toEqual([
            'chapters',
            'locations',
            'probeg1',
            'profiles',
            'tasks'
        ]);

        // A defined collection shows up in the list without tripping an error, and the
        // `unknown-collection` sentence keeps quoting names in DECLARATION order.
        const unknown = await expectCode(run(engine, 'records', { collection: 'tsak' }), RECORD_ERROR_CODES.unknownCollection);

        expect(unknown.message).toBe(
            'unknown-collection: records has no collection "tsak"; defined collections: tasks, chapters, profiles, locations, probeg1. Pass "define" to create a new one.'
        );
        expect(unknown.details).toEqual({
            collection: 'tsak',
            defined: ['tasks', 'chapters', 'profiles', 'locations', 'probeg1']
        });

        // `drop` with no collection is still the "requires a non-empty" refusal — the
        // bare-call listing is only for a call that sent neither `collection` nor `drop`.
        const dropped = await expectCode(run(engine, 'records', { drop: true }), RECORD_ERROR_CODES.unknownCollection);

        expect(dropped.message).toBe(
            'unknown-collection: records requires a non-empty "collection" string; defined collections: tasks, chapters, profiles, locations, probeg1.'
        );

        // An empty string is not an absent collection either.
        expect(
            (
                await expectCode(run(engine, 'records', { collection: '' }), RECORD_ERROR_CODES.unknownCollection)
            ).message
        ).toBe(dropped.message);
    });
});

// ---------------------------------------------------------------------------
// R7/T7.1 — a list read used to be `offset`/`limit`/`afterId`/`since` only, so
// `counts` said "2 of 55 are done" and finding those two still meant paging all 55.
// `where` is an equality map applied BEFORE ordering and paging, and a filtered read
// counts the FILTERED set — the only way a facet count and a page can be reconciled.
// An unfiltered read is untouched, which is what the last test below pins.
// ---------------------------------------------------------------------------
describe('records engine — equality filtering on a list read (R7)', () => {
    // No sortable field here, so page order IS id order and the page expectations below
    // are exact. Both facets (`kind` enum, `pinned` boolean) exist to show that the
    // FACET counts move with the filter, not just `total`.
    const ISSUES = {
        name: 'issues',
        fields: [
            { key: 'title', type: 'text', required: true },
            { key: 'kind', type: 'enum', values: ['open', 'done'], count: true },
            { key: 'pinned', type: 'boolean', default: false, count: { key: 'pinned', complement: 'loose' } }
        ]
    };

    const seedIssues = async (engine: ReturnType<typeof createRecordEngine>) => {
        await run(engine, 'records', { define: ISSUES }, 'author');

        const added = await run(
            engine,
            'records',
            {
                collection: 'issues',
                entries: [
                    { title: 'one', kind: 'open', pinned: true },
                    { title: 'two', kind: 'open' },
                    { title: 'three', kind: 'done', pinned: true },
                    { title: 'four', kind: 'open' },
                    { title: 'five', kind: 'done' },
                    { title: 'six', kind: 'done' }
                ]
            },
            'author'
        );

        return added.entries as RecordEntry[];
    };

    it('T7.1: a filtered page returns only the matching records', async () => {
        const engine = createRecordEngine();

        await seedIssues(engine);

        const filtered = await run(engine, 'records', { collection: 'issues', where: { kind: 'open' } });

        expect((filtered.entries as RecordEntry[]).map((entry) => entry.title)).toEqual(['one', 'two', 'four']);

        // AND across the keys.
        const both = await run(engine, 'records', {
            collection: 'issues',
            where: { kind: 'open', pinned: false }
        });

        expect((both.entries as RecordEntry[]).map((entry) => entry.title)).toEqual(['two', 'four']);

        // A filter that matches nothing is an empty page, not an error — and `total` says
        // so instead of quoting the collection's size.
        const none = await run(engine, 'records', { collection: 'issues', where: { kind: 'done', pinned: true, title: 'nope' } });

        expect(none.entries).toEqual([]);
        expect(none.counts).toEqual({ total: 0, open: 0, done: 0, pinned: 0, loose: 0 });
        expect(none.page).toEqual({ offset: 0, limit: 20, hasMore: false });
    });

    it('T7.1: hasMore and nextOffset are computed against the filtered set', async () => {
        const engine = createRecordEngine();

        await seedIssues(engine);

        // Three of six match `kind: open`, so limit 3 is the WHOLE filtered set: an
        // unfiltered read of six would report hasMore: true here, and the doc's complaint
        // was exactly a cursor that disagreed with the counts.
        const lastPage = await run(engine, 'records', { collection: 'issues', where: { kind: 'open' }, limit: 3 });

        expect((lastPage.entries as RecordEntry[]).map((entry) => entry.title)).toEqual(['one', 'two', 'four']);
        expect(lastPage.page).toEqual({ offset: 0, limit: 3, hasMore: false });

        // Walk the filtered set to exhaustion: two pages, and the offsets count MATCHES,
        // not the collection.
        const first = await run(engine, 'records', { collection: 'issues', where: { kind: 'done' }, limit: 2 });

        expect(first.page).toEqual({ offset: 0, limit: 2, hasMore: true, nextOffset: 2 });

        const second = await run(engine, 'records', {
            collection: 'issues',
            where: { kind: 'done' },
            offset: 2,
            limit: 2
        });

        expect((second.entries as RecordEntry[]).map((entry) => entry.title)).toEqual(['six']);
        expect(second.page).toEqual({ offset: 2, limit: 2, hasMore: false });

        // The same two modes over a collection that DECLARES a sortable field — R2's
        // fixture — so the filter and the page orders are exercised together rather than
        // one at a time.
        const sortable = createRecordEngine();

        await run(sortable, 'records', {
            define: {
                name: 'd2fixture',
                fields: [
                    { key: 'label', type: 'text', required: true },
                    { key: 'prio', type: 'integer', sortable: true }
                ]
            }
        }, 'author');
        await run(
            sortable,
            'records',
            {
                collection: 'd2fixture',
                entries: [
                    { label: 'A', prio: 5 },
                    { label: 'B', prio: 1 },
                    { label: 'C', prio: 9 },
                    { label: 'D', prio: 3 },
                    { label: 'E', prio: 7 }
                ]
            },
            'author'
        );

        // The same filter over a SORTABLE collection. Each `prio` in this fixture is
        // unique, so an equality term matches EXACTLY ONE record: both modes answer with
        // a one-record page, `hasMore: false`, and NO cursor at all. The case where a
        // filtered offset page does have matches behind it — and must then report
        // `nextAfterId` as the maximum id of the MATCHING page — is the F4 test below.
        const singleMatch = await run(sortable, 'records', {
            collection: 'd2fixture',
            where: { prio: 5 },
            limit: 1
        });

        expect((singleMatch.entries as RecordEntry[]).map((entry) => entry.label)).toEqual(['A']);
        expect(singleMatch.counts).toEqual({ total: 1 });
        expect(singleMatch.page).toEqual({ offset: 0, limit: 1, hasMore: false });

        // The keyset form of the same single match: the cursor is echoed, and a page that
        // is not truncated sets no `nextAfterId`.
        const singleMatchKeyset = await run(sortable, 'records', {
            collection: 'd2fixture',
            where: { prio: 1 },
            afterId: '0',
            limit: 1
        });

        expect((singleMatchKeyset.entries as RecordEntry[]).map((entry) => entry.label)).toEqual(['B']);
        expect(singleMatchKeyset.page).toEqual({
            offset: 0,
            limit: 1,
            hasMore: false,
            afterId: '0'
        });
    });

    // Review F4 — R2's cursor rule and R7's filter meet in ONE page shape neither group
    // pinned: a filtered OFFSET page of a SORTABLE collection that still has matches
    // behind it. `hasMore: true` must then carry `nextAfterId`, and it must be the MAXIMUM
    // id among the FILTERED page's entries — not its last element, and computed over the
    // matching records, not the whole collection.
    it('T7.1/F4: a filtered offset page of a sortable collection sets nextAfterId to the maximum id among the matches it returned', async () => {
        const engine = createRecordEngine();

        // `prio` is the sort key and is unique per record, so the equality term needs its
        // own field — `tag` splits the six into four matches and two non-matches.
        await run(
            engine,
            'records',
            {
                define: {
                    name: 'd2tags',
                    fields: [
                        { key: 'label', type: 'text', required: true },
                        { key: 'prio', type: 'integer', sortable: true },
                        { key: 'tag', type: 'text', required: true }
                    ]
                }
            },
            'author'
        );

        const added = await run(
            engine,
            'records',
            {
                collection: 'd2tags',
                entries: [
                    { label: 'A', prio: 6, tag: 'x' },
                    { label: 'B', prio: 7, tag: 'x' },
                    { label: 'C', prio: 9, tag: 'y' },
                    { label: 'D', prio: 3, tag: 'x' },
                    { label: 'E', prio: 8, tag: 'y' },
                    { label: 'F', prio: 1, tag: 'x' }
                ]
            },
            'author'
        );

        // Ids are minted, never guessed: the labels map them.
        const ids = new Map((added.entries as RecordEntry[]).map((entry) => [entry.label as string, entry.id as string]));
        const idOf = (label: string): string => ids.get(label) as string;
        const labels = (result: RecordsResult & Record<string, unknown>) =>
            (result.entries as RecordEntry[]).map((entry) => entry.label);

        // Four of six match `tag: x`. In PAGE order (prio ascending) they run F(1), D(3),
        // A(6), B(7) with ids 6, 4, 1, 2 — so a three-record page ENDS on the smallest id
        // it carries. A cursor taken from the last element would re-emit F and D.
        const first = await run(engine, 'records', { collection: 'd2tags', where: { tag: 'x' }, limit: 3 });

        expect(labels(first)).toEqual(['F', 'D', 'A']);
        // The counts are the FILTERED ones, so page and counts reconcile (R7's rule).
        expect(first.counts).toEqual({ total: 4 });
        expect(first.page).toEqual({
            offset: 0,
            limit: 3,
            hasMore: true,
            nextOffset: 3,
            nextAfterId: idOf('F')
        });

        // MAXIMUM, and explicitly not the last element, and not some id the filter had
        // thrown away: every id on this page is at or below the cursor.
        const pageIds = (first.entries as RecordEntry[]).map((entry) => Number(entry.id));

        expect(Number(first.page.nextAfterId)).toBe(Math.max(...pageIds));
        expect(first.page.nextAfterId).not.toBe((first.entries as RecordEntry[])[2].id);

        // What the cursor is FOR: resuming above it repeats nothing this page carried.
        const resumed = await run(engine, 'records', {
            collection: 'd2tags',
            where: { tag: 'x' },
            afterId: first.page.nextAfterId as string,
            limit: 3
        });

        expect(resumed.entries).toEqual([]);
        expect(resumed.page).toEqual({
            // Keyset mode reports the effective index — here the END of the four matches.
            offset: 4,
            limit: 3,
            hasMore: false,
            afterId: first.page.nextAfterId as string
        });

        // And the COMPLETE walk over a filtered set is still R2's: keyset from below the
        // smallest id, in ID order, every match exactly once. (Switching modes part-way is
        // the documented limit — a match that sorts later but carries a smaller id, B here,
        // is not reachable by the switch, which is why one walk must not mix the modes.)
        const belowMin = String(Math.min(...['A', 'B', 'D', 'F'].map((label) => Number(idOf(label)))) - 1);
        const walk = await run(engine, 'records', { collection: 'd2tags', where: { tag: 'x' }, afterId: belowMin, limit: 3 });

        expect(labels(walk)).toEqual(['A', 'B', 'D']);
        expect(walk.page).toEqual({
            offset: 0,
            limit: 3,
            hasMore: true,
            afterId: belowMin,
            nextAfterId: idOf('D')
        });

        const tail = await run(engine, 'records', {
            collection: 'd2tags',
            where: { tag: 'x' },
            afterId: walk.page.nextAfterId as string,
            limit: 3
        });

        expect(labels(tail)).toEqual(['F']);
        expect(tail.page).toEqual({
            offset: 3,
            limit: 3,
            hasMore: false,
            afterId: walk.page.nextAfterId as string
        });
    });

    it('T7.1: counts reflect the filter, and an unfiltered read still counts the whole collection', async () => {
        const engine = createRecordEngine();

        await seedIssues(engine);

        // The unfiltered shape, exactly as it was before R7: whole-collection facets while
        // the page is a slice. Stop-condition 5 — this must not move.
        const unfiltered = await run(engine, 'records', { collection: 'issues', limit: 2 });

        expect(unfiltered.counts).toEqual({ total: 6, open: 3, done: 3, pinned: 2, loose: 4 });
        expect((unfiltered.entries as RecordEntry[])).toHaveLength(2);
        expect(unfiltered.page).toEqual({ offset: 0, limit: 2, hasMore: true, nextOffset: 2 });

        // Filtered: `total` AND both facets are over the matching set, so the page and the
        // counts can finally be reconciled.
        const filtered = await run(engine, 'records', { collection: 'issues', where: { kind: 'open' }, limit: 2 });

        expect(filtered.counts).toEqual({ total: 3, open: 3, done: 0, pinned: 1, loose: 2 });
        expect(filtered.storeRev).toBe(unfiltered.storeRev);
    });

    it('T7.1: where and since cannot be combined, and a bad key or value type is refused by name', async () => {
        const engine = createRecordEngine();

        await seedIssues(engine);

        const combined = await expectCode(
            run(engine, 'records', { collection: 'issues', where: { kind: 'open' }, since: 0 }, 'author'),
            RECORD_ERROR_CODES.invalidInput
        );

        expect(combined.message).toBe(
            'invalid-input: issues "where" and "since" cannot be combined: the change feed is the unfiltered log of the whole collection.'
        );

        // A typo in a key must be a refusal naming the typo, never an empty page — the
        // collection's fields are invisible to the JSON Schema of a `define`d collection.
        const unknownKey = await expectCode(
            run(engine, 'records', { collection: 'issues', where: { status: 'open' } }, 'author'),
            RECORD_ERROR_CODES.invalidInput
        );

        expect(unknownKey.message).toBe(
            'invalid-input: issues "where" has no field "status"; filterable fields: title, kind, pinned.'
        );

        const wrongType = await expectCode(
            run(engine, 'records', { collection: 'issues', where: { pinned: 'yes' } }, 'author'),
            RECORD_ERROR_CODES.invalidInput
        );

        expect(wrongType.message).toBe(
            'invalid-input: issues "where.pinned" must be a boolean to filter a boolean field; got "yes".'
        );

        // An enum term has to be one the field declares.
        const wrongEnum = await expectCode(
            run(engine, 'records', { collection: 'issues', where: { kind: 'archived' } }, 'author'),
            RECORD_ERROR_CODES.invalidInput
        );

        expect(wrongEnum.message).toBe(
            'invalid-input: issues "where.kind" must be one of: open, done; got "archived".'
        );

        // An integer field will not accept a string term.
        await run(
            engine,
            'records',
            { define: { name: 'd2', fields: [{ key: 'prio', type: 'integer', sortable: true }] } },
            'author'
        );

        const wrongInteger = await expectCode(
            run(engine, 'records', { collection: 'd2', where: { prio: '5' } }, 'author'),
            RECORD_ERROR_CODES.invalidInput
        );

        expect(wrongInteger.message).toBe(
            'invalid-input: d2 "where.prio" must be an integer to filter an integer field; got "5".'
        );

        // `where` itself must be a map, and an array is not one.
        const notAMap = await expectCode(
            run(engine, 'records', { collection: 'issues', where: ['kind', 'open'] }, 'author'),
            RECORD_ERROR_CODES.invalidInput
        );

        expect(notAMap.message).toBe(
            'invalid-input: issues "where" must be an object of { field: value } equality terms when provided.'
        );

        // A `strings` field has no scalar equality term.
        const strings = createRecordEngine();

        await run(strings, 'records', {
            define: { name: 'tags', fields: [{ key: 'names', type: 'strings', maxItems: 4 }] }
        }, 'author');

        const stringsFilter = await expectCode(
            run(strings, 'records', { collection: 'tags', where: { names: 'brave' } }, 'author'),
            RECORD_ERROR_CODES.invalidInput
        );

        expect(stringsFilter.message).toBe(
            'invalid-input: tags "where" cannot filter the strings field "names"; an equality term is a text, integer, enum or boolean value.'
        );
    });

    // Review F3 — `where` beside `ids` was neither refused nor documented: `readIds`
    // answers with exactly the ids named, while `project` had already filtered the page
    // and the counts beside them, so one envelope carried two different sets.
    it('T7.1/F3: where cannot be combined with ids, the one lookup that answers without a page', async () => {
        const engine = createRecordEngine();

        const seeded = await seedIssues(engine);

        const combined = await expectCode(
            run(engine, 'records', { collection: 'issues', where: { kind: 'open' }, ids: [seeded[0].id as string] }, 'author'),
            RECORD_ERROR_CODES.invalidInput
        );

        expect(combined.message).toBe(
            'invalid-input: issues "where" and "ids" cannot be combined: "ids" answers with the records it names, ' +
                'so a filter would narrow only the page and the counts beside them.'
        );

        // Same rule through the WRAPPERS, which is where it is most likely to be hit by
        // accident: `tasks { where, ids }`, and an `action`-style `get`, whose schema
        // already calls `where` "For 'list' only" and which maps to `ids: [id]`.
        await expectCode(
            run(engine, 'tasks', { where: { completed: true }, ids: ['1'] }, 'author'),
            RECORD_ERROR_CODES.invalidInput
        );

        await run(engine, 'chapters', { action: 'add', title: 'One', summary: 'a' }, 'author');

        const throughGet = await expectCode(
            run(engine, 'chapters', { action: 'get', id: '1', where: { status: 'draft' } }, 'author'),
            RECORD_ERROR_CODES.invalidInput
        );

        expect(throughGet.message).toBe(
            'invalid-input: chapters "where" and "ids" cannot be combined: "ids" answers with the records it names, ' +
                'so a filter would narrow only the page and the counts beside them.'
        );

        // NOT refused: `entries`/`remove` are writes, and a mutation still answers with a
        // page — the one mode where a filter means something. Refusing them would have
        // taken R7's filtered mutation page away, so this pins the boundary. `seven` is
        // `done`, so it is NOT in the filtered set of three (`one` is the only pinned one).
        const mutated = await run(
            engine,
            'records',
            { collection: 'issues', entries: [{ title: 'seven', kind: 'done' }], where: { kind: 'open' } },
            'author'
        );

        expect(mutated.counts).toEqual({ total: 3, open: 3, done: 0, pinned: 1, loose: 2 });
        expect((mutated.entries as RecordEntry[]).map((entry) => entry.title)).toEqual(['one', 'two', 'four']);
    });

    it('T7.1: a getOnly field is withheld from the page but still filterable, and text terms meet the stored form', async () => {
        const engine = createRecordEngine();

        await run(engine, 'chapters', { action: 'add', title: 'Late', summary: 'z', content: 'Body B' }, 'author');
        await run(
            engine,
            'chapters',
            { action: 'add', title: 'First', summary: 'a', content: 'Body A', status: 'draft' },
            'author'
        );

        // `content` never rides a page, yet it is a declared field, so it is filterable.
        const byBody = await run(engine, 'chapters', { action: 'list', where: { content: 'Body A' } });

        expect((byBody.chapters as RecordEntry[]).map((chapter) => chapter.title)).toEqual(['First']);
        expect(byBody.counts).toEqual({ total: 1, planned: 0, draft: 1, complete: 0 });

        // A stored text is trimmed on the way in, so the term is trimmed to meet it —
        // otherwise a filter copied out of a prose context would silently match nothing.
        const padded = await run(engine, 'chapters', { action: 'list', where: { title: '  Late  ' } });

        expect((padded.chapters as RecordEntry[]).map((chapter) => chapter.title)).toEqual(['Late']);
        expect(padded.counts).toEqual({ total: 1, planned: 1, draft: 0, complete: 0 });

        // A term that is not a declared field is still refused through the WRAPPER, whose
        // own schema cannot know the engine's field set.
        await expectCode(
            run(engine, 'chapters', { action: 'list', where: { body: 'Body A' } }, 'author'),
            RECORD_ERROR_CODES.invalidInput
        );
    });
});

describe('records engine — chapters: declared facets, sort and projection (F9)', () => {
    it('projects the body out of a page and back into a single get, and counts by status', async () => {
        const engine = createRecordEngine();

        await run(engine, 'chapters', { action: 'add', title: 'Late', summary: 'z', order: 20 }, 'author');
        const first = (await run(
            engine,
            'chapters',
            { action: 'add', title: 'First', summary: 'a', content: 'a whole body', order: 1, status: 'draft' },
            'author'
        )) as { chapter: RecordEntry };

        // `content` is getOnly: a mutation result carries the summary, not the body.
        expect(Object.keys(first.chapter)).toEqual([
            'id',
            'title',
            'summary',
            'status',
            'order',
            'rev',
            'updatedBy',
            'updatedAt'
        ]);
        // Ids come from the store-level counter in insertion order: 'Late' was added
        // first, so it is 1 and 'First' is 2 — the sort below reorders the VIEW only.
        expect(first.chapter.id).toBe('2');

        const list = await run(engine, 'chapters', { action: 'list' });

        // `order` ascending (ordered first, then insertion order), and the page counts come
        // from the whole collection.
        expect((list.chapters as RecordEntry[]).map((entry) => entry.title)).toEqual(['First', 'Late']);
        expect(list.counts).toEqual({ total: 2, planned: 1, draft: 1, complete: 0 });

        const got = await run(engine, 'chapters', { action: 'get', id: '2' });

        // The documented wrapper shape for `get` is `{ chapter, content, counts }`
        // (knowledge.md:2243 and the tool's own description): the body is a SIBLING of the
        // summary, and the summary carries no body. Key order is the canonical field order
        // minus `content`.
        const chapter = got.chapter as RecordEntry;

        expect(got.content).toBe('a whole body');
        expect(Object.keys(chapter)).toEqual(['id', 'title', 'summary', 'status', 'order', 'rev', 'updatedBy', 'updatedAt']);
        expect(chapter.id).toBe('2');
        expect(got.counts).toEqual({ total: 2, planned: 1, draft: 1, complete: 0 });
    });
});

// The read-surface fixes M1/M3/M10/m11. Each pins a behaviour the LIVE session could not
// get: a page cut by the byte budget was indistinguishable from one cut by `limit` (M10),
// a removal of two or more records named nothing it deleted (M3), an `expects` coverage
// refusal said which id was wrong but not what the call DID change (m11), and the fact
// that `limit` bounds a MUTATION's echo — the single biggest cost lever on this tool —
// was unstated (M1, pinned here so the prose cannot rot).
describe('records engine — page-budget marker, bulk-removal ids, and the mutation echo (M1/M3/M10/m11)', () => {
    it('M10: marks a page the byte budget cut short of `limit`, and only such a page', async () => {
        const engine = createRecordEngine();

        await run(
            engine,
            'records',
            {
                define: {
                    name: 'bulky',
                    fields: [{ key: 'body', type: 'text', required: true }],
                    responseBudgetBytes: 1024
                }
            },
            'author'
        );

        const wide = 'x'.repeat(600);

        for (let index = 0; index < 4; index += 1) {
            await run(engine, 'records', { collection: 'bulky', entries: [{ body: wide }] }, 'author');
        }

        const cut = await run(engine, 'records', { collection: 'bulky', limit: 20 }, 'author');

        // `limit` asked for 20 and 4 exist, so a short page here can ONLY be the budget.
        expect((cut.entries as RecordEntry[]).length).toBe(1);
        expect(cut.page).toEqual({
            offset: 0,
            limit: 20,
            hasMore: true,
            nextOffset: 1,
            budgetTruncated: true
        });

        // A page that fits is byte-identical to before: the key is absent, not false, so
        // every whole-object `page` assertion on small records stays exact.
        const small = await run(engine, 'records', { collection: 'bulky', limit: 1 }, 'author');

        expect(small.page).toEqual({ offset: 0, limit: 1, hasMore: true, nextOffset: 1 });
        expect('budgetTruncated' in (small.page as Record<string, unknown>)).toBe(false);
    });

    it('M3: a removal of two or more records answers with the ids it deleted', async () => {
        const engine = createRecordEngine();

        await addTasks(engine, 3);
        const all = (await tasks(engine, {})).tasks as RecordEntry[];
        const doomed = all.slice(0, 2);

        const multi = await tasks(
            engine,
            {
                remove: doomed.map((task) => task.id as string),
                expects: doomed.map((task) => ({ id: task.id as string, rev: 1 })),
                limit: 1
            },
            'author'
        );

        // The confirmation gap this closes: before, this call carried NEITHER `removed`
        // (singular-only) nor anything else naming what it deleted.
        expect(multi.removed).toBeUndefined();
        expect(multi.removedIds).toEqual(doomed.map((task) => task.id));
        expect(multi.counts).toEqual({ total: 1, completed: 0, pending: 1 });

        // At exactly one deletion `removed` already names the record, so `removedIds`
        // stays absent — the two keys never describe the same fact twice.
        const [last] = (await tasks(engine, {})).tasks as RecordEntry[];
        const single = await tasks(
            engine,
            { remove: [last.id as string], expects: [{ id: last.id as string, rev: 1 }] },
            'author'
        );

        expect((single.removed as RecordEntry).id).toBe(last.id);
        expect(single.removedIds).toBeUndefined();
    });

    // -------------------------------------------------------------------------
    // 0008 (issue 0008) — M3's remedy, extended to the two writes it never reached.
    // Every case pins the DOCUMENTED cheap-write recipe (`limit: 1`) and asserts the exact
    // ids, because the whole point of the key is that the caller confirms its own write
    // without a second round trip. The rule mirrored from `removedIds` is: emit per key,
    // only when that key's count is more than one, whatever `limit` says.
    // -------------------------------------------------------------------------
    it('0008: a batch that mints two records answers with `addedIds`, in mint order, whatever `limit` says', async () => {
        const engine = createRecordEngine();

        const added = await tasks(engine, { tasks: [{ text: 'First' }, { text: 'Second' }], limit: 1 }, 'author');

        // Mint order is caller order — the ids come off the global counter in the order the
        // batch named them (F3).
        expect(added.addedIds).toEqual(['1', '2']);
        // The page stays exactly as `limit` bounded it: the key is not a widened page.
        expect((added.tasks as RecordEntry[]).length).toBe(1);
        // The sibling keys stay out when they describe nothing.
        expect(added.changedIds).toBeUndefined();
        expect(added.removedIds).toBeUndefined();
        expect(added.entry).toBeUndefined();
        expect(added.counts).toEqual({ total: 2, completed: 0, pending: 2 });
        expect(added.storeRev).toBe(2);
    });

    it('0008: a batch that patches two records answers with `changedIds`, in caller order', async () => {
        const engine = createRecordEngine();

        await addTasks(engine, 3);

        const patched = await tasks(
            engine,
            {
                tasks: [{ id: '3', completed: true }, { id: '1', completed: true }],
                expects: [
                    { id: '3', rev: 1 },
                    { id: '1', rev: 1 }
                ],
                limit: 1
            },
            'author'
        );

        // CALLER order, not id order — the batch named 3 first, and the apply loop walked
        // the list in that order.
        expect(patched.changedIds).toEqual(['3', '1']);
        expect(patched.addedIds).toBeUndefined();
        expect(patched.entry).toBeUndefined();
        expect((patched.tasks as RecordEntry[]).length).toBe(1);
        expect(patched.counts).toEqual({ total: 3, completed: 2, pending: 1 });
    });

    // 0012 (R1) re-opened this case and reversed its second half. The old rule suppressed
    // each list at a count of one, on the theory that `entry` already said everything; the
    // consequence was that a batch of ONE ADD PLUS ONE PATCH named nothing at all (two
    // affected records rule `entry` out, and each list was still under its own bar). The
    // rule now is one key per kind of write, present whenever that kind happened, so a
    // single-record batch carries a one-element list beside `entry` and a caller branches
    // on which KEY is present rather than on a count. `entry` itself is unchanged: it is the
    // one-record convenience the action wrappers depend on, not a suppression condition.
    it('0012: one affected record answers with `entry` AND names that id in its list', async () => {
        const engine = createRecordEngine();

        const added = await tasks(engine, { tasks: [{ text: 'Solo' }], limit: 1 }, 'author');

        expect((added.entry as RecordEntry).id).toBe('1');
        // The list is present at one, naming exactly the id `entry` carries — and the
        // sibling keys stay out because that kind of write did not happen at all.
        expect(added.addedIds).toEqual(['1']);
        expect(added.changedIds).toBeUndefined();
        expect(added.noopIds).toBeUndefined();

        const patched = await tasks(
            engine,
            { tasks: [{ id: '1', completed: true }], expects: [{ id: '1', rev: 1 }], limit: 1 },
            'author'
        );

        expect((patched.entry as RecordEntry).rev).toBe(2);
        expect(patched.changedIds).toEqual(['1']);
        expect(patched.addedIds).toBeUndefined();
        expect(patched.noopIds).toBeUndefined();
    });

    it('0008: a no-op patch batch is not a change, so it names no `changedIds`', async () => {
        const engine = createRecordEngine();

        await addTasks(engine, 2);

        const untouched = await tasks(
            engine,
            {
                tasks: [{ id: '1', completed: false }, { id: '2', completed: false }],
                expects: [
                    { id: '1', rev: 1 },
                    { id: '2', rev: 1 }
                ]
            },
            'author'
        );

        // Neither field moved, so neither record was written: no rev bump, no change event,
        // and no `changedIds`. The key names what the call WROTE, not what it mentioned.
        expect(untouched.changedIds).toBeUndefined();
        expect(untouched.entry).toBeUndefined();
        expect(untouched.storeRev).toBe(2);
    });

    it('0008: the un-wrapped `records` surface answers with each list on its own kind', async () => {
        const engine = createRecordEngine();

        await addTasks(engine, 3);

        // Two patches AND one add in one call. 0012: each key follows ITS OWN KIND, not a
        // count shared with the others, so `changedIds` names the two patches while
        // `addedIds` names the single minted id — the case the old "more than one" gate left
        // with no key at all (see the mixed-batch case below).
        const mixed = await run(
            engine,
            'records',
            {
                collection: 'tasks',
                entries: [{ id: '1', completed: true }, { id: '2', completed: true }, { text: 'minted' }],
                expects: [
                    { id: '1', rev: 1 },
                    { id: '2', rev: 1 }
                ],
                limit: 1
            },
            'author'
        );

        expect(mixed.changedIds).toEqual(['1', '2']);
        expect(mixed.addedIds).toEqual(['4']);
        expect(mixed.noopIds).toBeUndefined();
        expect(mixed.entry).toBeUndefined();
        // The `limit: 1` page cannot name the new record — the row it shows is id 1 — which
        // is exactly the shape a caller used to have to re-read for.
        expect((mixed.entries as RecordEntry[]).map((entry) => entry.id)).toEqual(['1']);
        expect(mixed.counts).toEqual({ total: 4, completed: 2, pending: 2 });

        // Two adds through the engine surface: same key, same mint order, ids continuing the
        // global counter (F3).
        const added = await run(
            engine,
            'records',
            { collection: 'tasks', entries: [{ text: 'a' }, { text: 'b' }], limit: 1 },
            'author'
        );

        expect(added.addedIds).toEqual(['5', '6']);
        expect(added.changedIds).toBeUndefined();
    });

    it('m11: an `expects` token for an untouched id names what the call DID change', async () => {
        const engine = createRecordEngine();

        await addTasks(engine, 2);

        const failure = await expectCode(
            tasks(
                engine,
                {
                    tasks: [{ id: '1', text: 'renamed' }],
                    expects: [
                        { id: '1', rev: 1 },
                        { id: '2', rev: 1 }
                    ]
                },
                'author'
            ),
            RECORD_ERROR_CODES.invalidInput
        );

        expect(failure.message).toContain('expects" names id "2", which this call does not change');
        expect(failure.message).toContain('this call changes id "1"');

        // A READ must never be named as a change: `ids` registers nothing in `touched`
        // (`:1652-1661`), so a call that only reads a record guards nothing, and the
        // refusal must say it changed nothing rather than listing the record it read.
        const readOnly = await expectCode(
            tasks(engine, { ids: ['2'], expects: [{ id: '2', rev: 1 }] }, 'author'),
            RECORD_ERROR_CODES.invalidInput
        );

        expect(readOnly.message).toContain('this call changes no record.');
        expect(readOnly.message.includes('changes id "2"')).toBe(false);

        // An ADDITION mints its id, so an empty `touched` beside one is not "changes no
        // record" — the wording has to name the add. The token must name an EXISTING id:
        // STEP 3 (`:1665+`) rejects a token for an unknown id as `stale-record` before
        // STEP 5 ever reaches the coverage check.
        const added = await expectCode(
            tasks(engine, { tasks: [{ text: 'fresh' }], expects: [{ id: '1', rev: 1 }] }, 'author'),
            RECORD_ERROR_CODES.invalidInput
        );

        expect(added.message).toContain('changes no existing record — it adds 1.');
        expect(added.message.includes('changes no record.')).toBe(false);
    });

    it('M1: `limit` bounds the page a mutation echoes, and the changed record still arrives', async () => {
        const engine = createRecordEngine();

        await addTasks(engine, 5);

        const loud = await tasks(
            engine,
            { tasks: [{ id: '1', completed: true }], expects: [{ id: '1', rev: 1 }] },
            'author'
        );
        const quiet = await tasks(
            engine,
            {
                tasks: [{ id: '2', completed: true }],
                expects: [{ id: '2', rev: 1 }],
                limit: 1
            },
            'author'
        );

        // Default page vs `limit: 1` — the claim the schema now states.
        expect((loud.tasks as RecordEntry[]).length).toBe(5);
        expect((quiet.tasks as RecordEntry[]).length).toBe(1);

        // The echo shrinks; the answer does not. `entry` is the record the call changed.
        expect((quiet.entry as RecordEntry).id).toBe('2');
        expect((quiet.entry as RecordEntry).completed).toBe(true);
    });
});

// ---------------------------------------------------------------------------
// 0012 (R1, R4-R7) — every id a batch touched, whatever the counts.
//
// The rule each case pins: ONE key per KIND of write, present whenever that kind happened,
// at any count, independently of the others (`entry` included). The old gate was
// "more than one per key", and its worst case is the first test below: one add plus one
// patch has two affected records, so `entry` was out, and both lists were still under
// their own bar — a batch that wrote two records named neither.
//
// Every expectation is derived from the documented apply order (patches, then removals,
// then additions — the batch header in `executeCollection`) and from the ids the global
// counter hands out (`addTasks` above mints 1..n in call order). Nothing here is a value
// read back off the implementation.
// ---------------------------------------------------------------------------
describe('records engine — a batch names every id it touched, whatever the counts (0012)', () => {
    // T12.1 (AC1) — the case the old rule could not express, on BOTH surfaces: the engine
    // answers the caller that sent `collection`, and the `tasks` wrapper answers the caller
    // that sent `tasks[]`. A batch of one add plus one patch must name BOTH ids.
    it('T12.1: a batch of one add plus one patch names both ids, on the engine and on `tasks`', async () => {
        const engine = createRecordEngine();

        await addTasks(engine, 1);

        const mixed = await run(
            engine,
            'records',
            {
                collection: 'tasks',
                // Caller order: the ADD first, the PATCH second. The apply order is
                // patches-then-additions, and each list keeps ITS OWN order (caller order
                // for a patch, mint order for an addition), so the two never have to agree.
                entries: [{ text: 'minted' }, { id: '1', completed: true }],
                expects: [{ id: '1', rev: 1 }],
                limit: 1
            },
            'author'
        );

        expect(mixed.addedIds).toEqual(['2']);
        expect(mixed.changedIds).toEqual(['1']);
        // Nothing else happened, so nothing else is named.
        expect(mixed.noopIds).toBeUndefined();
        expect(mixed.removed).toBeUndefined();
        // Two affected records → no singular `entry`, exactly as before; the page is still
        // the one row `limit` allowed, which cannot name the minted id.
        expect(mixed.entry).toBeUndefined();
        expect((mixed.entries as RecordEntry[]).map((entry) => entry.id)).toEqual(['1']);
        expect(mixed.counts).toEqual({ total: 2, completed: 1, pending: 1 });
        // One event for the patch, one for the mint, on top of the one `addTasks` wrote.
        expect(mixed.storeRev).toBe(3);

        // The wrapper half of AC1: the same shape through `tasks` rebuilds the envelope
        // (`toWrapperResult`), so the lists have to ride it explicitly.
        const wrapped = await tasks(
            engine,
            {
                tasks: [{ text: 'minted again' }, { id: '2', completed: true }],
                expects: [{ id: '2', rev: 1 }],
                limit: 1
            },
            'author'
        );

        expect(wrapped.addedIds).toEqual(['3']);
        expect(wrapped.changedIds).toEqual(['2']);
        expect(wrapped.noopIds).toBeUndefined();
        expect(wrapped.entry).toBeUndefined();
        expect((wrapped.tasks as RecordEntry[]).map((entry) => entry.id)).toEqual(['1']);
        expect(wrapped.counts).toEqual({ total: 3, completed: 2, pending: 1 });
        expect(wrapped.storeRev).toBe(5);
    });

    // T12.2 — the lists are independent: two mints and one patch carry BOTH, each in its
    // own order, and neither suppresses the other.
    it('T12.2: two adds and one patch carry both lists, each in its own order', async () => {
        const engine = createRecordEngine();

        await addTasks(engine, 2);

        const result = await run(
            engine,
            'records',
            {
                collection: 'tasks',
                entries: [{ text: 'c' }, { text: 'd' }, { id: '2', completed: true }],
                expects: [{ id: '2', rev: 1 }],
                limit: 1
            },
            'author'
        );

        // Mint order = caller order (the global counter hands ids out in the order the
        // batch named them, F3).
        expect(result.addedIds).toEqual(['3', '4']);
        expect(result.changedIds).toEqual(['2']);
        expect(result.noopIds).toBeUndefined();
        expect(result.entry).toBeUndefined();
        expect(result.counts).toEqual({ total: 4, completed: 1, pending: 3 });
        // 2 events from `addTasks`, then the patch and the two mints.
        expect(result.storeRev).toBe(5);
    });

    // T12.3 — all three kinds in one call. The engine names a removal with the full copies
    // in `removed` (`removedIds` is the wrapper's key, and it stays absent here); the
    // wrapper names them with `removedIds` because its `removed` is singular-only.
    it('T12.3: a batch that adds, patches and removes names all three kinds', async () => {
        const engine = createRecordEngine();

        await addTasks(engine, 4);

        const result = await run(
            engine,
            'records',
            {
                collection: 'tasks',
                entries: [{ text: 'minted' }, { id: '1', completed: true }],
                remove: ['3', '4'],
                expects: [
                    { id: '1', rev: 1 },
                    { id: '3', rev: 1 },
                    { id: '4', rev: 1 }
                ],
                limit: 1
            },
            'author'
        );

        expect(result.addedIds).toEqual(['5']);
        expect(result.changedIds).toEqual(['1']);
        expect((result.removed as RecordEntry[]).map((entry) => entry.id)).toEqual(['3', '4']);
        expect(result.removedIds).toBeUndefined();
        expect(result.noopIds).toBeUndefined();
        expect(result.entry).toBeUndefined();
        // Removals apply BEFORE additions, and the new id continues the global counter —
        // 3 and 4 are never re-used (F3).
        expect((result.entries as RecordEntry[]).map((entry) => entry.id)).toEqual(['1']);
        expect(result.counts).toEqual({ total: 3, completed: 1, pending: 2 });
        // 4 events from `addTasks`, then this call's patch, two removals and mint.
        expect(result.storeRev).toBe(8);

        // The same call through the wrapper, on its own store so the ids are the same.
        const second = createRecordEngine();

        await addTasks(second, 4);

        const wrapped = await tasks(
            second,
            {
                tasks: [{ text: 'minted' }, { id: '1', completed: true }],
                remove: ['3', '4'],
                expects: [
                    { id: '1', rev: 1 },
                    { id: '3', rev: 1 },
                    { id: '4', rev: 1 }
                ],
                limit: 1
            },
            'author'
        );

        expect(wrapped.addedIds).toEqual(['5']);
        expect(wrapped.changedIds).toEqual(['1']);
        expect(wrapped.removedIds).toEqual(['3', '4']);
        // Two deletions: the singular `removed` stays out (its one-record rule is unchanged).
        expect(wrapped.removed).toBeUndefined();
        expect(wrapped.counts).toEqual({ total: 3, completed: 1, pending: 2 });
    });

    // T12.4 (AC2) — a patch that names a field and sends the stored value writes nothing:
    // it is a SUCCESS, it moves no `rev`, it records no event, and it is named in `noopIds`
    // and nowhere else. This is the `same → continue` route (`records.ts:3171` before this
    // change) landing on the one gate that decides "wrote nothing".
    it('T12.4: a patch that re-sends the stored value names its id in `noopIds` and moves nothing', async () => {
        const engine = createRecordEngine();

        await addTasks(engine, 2);

        const untouched = await tasks(
            engine,
            { tasks: [{ id: '1', text: 'task 1' }], expects: [{ id: '1', rev: 1 }] },
            'author'
        );

        expect(untouched.noopIds).toEqual(['1']);
        // It is not in the other lists: `noopIds` and `changedIds` are disjoint by
        // construction, so a caller never has to reconcile two answers about one id.
        expect(untouched.changedIds).toBeUndefined();
        expect(untouched.addedIds).toBeUndefined();
        expect(untouched.entry).toBeUndefined();
        // No `pushChange` ran, and it is the only writer of `storeRev`.
        expect(untouched.storeRev).toBe(2);
        expect((untouched.tasks as RecordEntry[]).map((task) => task.rev)).toEqual([1, 1]);
        expect(untouched.counts).toEqual({ total: 2, completed: 0, pending: 2 });

        // The feed says the same thing: nothing was recorded, so a poll from the watermark
        // this call returned is empty and reports no loss.
        const feed = await tasks(engine, { since: 2, limit: 1 });

        expect(feed.changes).toEqual([]);
        expect(feed.changesHasMore).toBe(false);
        expect(feed.changesTruncated).toBe(false);
        expect(feed.droppedEvents).toBe(0);
    });

    // T12.5 — the OTHER no-op shape the issue named (an entry that names an id and no
    // field) never reaches the apply loop at all: `readEntryInput` refuses it, so
    // `noopIds` can never be produced by a patch the caller did not actually write.
    it('T12.5: an entry naming an id and no field is a refusal, so it cannot dilute `noopIds`', async () => {
        const engine = createRecordEngine();

        await addTasks(engine, 1);

        const refusal = await expectCode(
            tasks(engine, { tasks: [{ id: '1' }], expects: [{ id: '1', rev: 1 }] }, 'author'),
            RECORD_ERROR_CODES.invalidField
        );

        expect(refusal.message).toBe(
            'invalid-field: tasks "tasks[0]" names id "1" but sets no field; read it with "ids" instead.'
        );
        expect((await tasks(engine, { limit: 1 })).storeRev).toBe(1);
    });

    // T12.6 — one call, one real write and one no-op: each id appears in exactly one list,
    // and the single REAL write still gets `entry` (the no-op is not an affected record, so
    // `affected.length` is 1).
    it('T12.6: a batch with one write and one no-op keeps the lists disjoint and `entry` on the write', async () => {
        const engine = createRecordEngine();

        await addTasks(engine, 2);

        const mixed = await tasks(
            engine,
            {
                tasks: [{ id: '1', completed: true }, { id: '2', text: 'task 2' }],
                expects: [
                    { id: '1', rev: 1 },
                    { id: '2', rev: 1 }
                ],
                limit: 1
            },
            'author'
        );

        expect(mixed.changedIds).toEqual(['1']);
        expect(mixed.noopIds).toEqual(['2']);
        expect(mixed.addedIds).toBeUndefined();
        expect((mixed.entry as RecordEntry).id).toBe('1');
        expect((mixed.entry as RecordEntry).rev).toBe(2);
        expect(mixed.storeRev).toBe(3);
        expect(mixed.counts).toEqual({ total: 2, completed: 1, pending: 1 });
    });

    // T12.7 (R5, AC4) — `define` answers with the spec it ACCEPTED, so the caps the
    // collection was born with are readable without a `describe` round trip.
    it('T12.7: `define` echoes the accepted definition, engine defaults included', async () => {
        const engine = createRecordEngine();

        const defined = await run(
            engine,
            'records',
            {
                define: {
                    name: 'probeg12',
                    fields: [{ key: 'body', type: 'text', required: true, maxLength: 500 }]
                }
            },
            'author'
        );

        // Key set and order pinned: the echo is an addition to the existing envelope, not a
        // reshaping of it.
        expect(Object.keys(defined)).toEqual([
            'entries',
            'counts',
            'page',
            'storeRev',
            'collection',
            'definition'
        ]);
        // What the caller omitted is filled in here, and only here — this is the number the
        // collection actually enforces.
        expect(defined.definition).toEqual({
            name: 'probeg12',
            fields: [{ key: 'body', type: 'text', required: true, maxLength: 500 }],
            maxRecords: 200,
            // F7-4 (2026-11-25): the engine default is 65,536 (64 KiB) again — F1-6 had
            // lowered it to 24,576 to dodge the delivery cap, and the cap is now enforced at
            // serve time by `clampToDeliveryCap` instead.
            responseBudgetBytes: 65_536
        });

        // It is the SAME spec `describe` answers with, and it is a detached copy: widening a
        // cap on the answer must not widen the live collection.
        const described = await run(engine, 'records', { collection: 'probeg12', describe: true }, 'author');

        expect(described.definition).toEqual(defined.definition);

        ((defined.definition as Record<string, unknown>).fields as Record<string, unknown>[])[0].maxLength = 1;

        const reread = await run(engine, 'records', { collection: 'probeg12', describe: true }, 'author');

        expect(((reread.definition as Record<string, unknown>).fields as Record<string, unknown>[])[0].maxLength).toBe(
            500
        );
    });

    // T12.8 (R6, AC4) — the success marker. Without it a `drop` answer is byte-equal to a
    // read of an empty collection, so the caller cannot tell the two apart from the result.
    it('T12.8: `drop` echoes `dropped: true`, and the collection stays gone', async () => {
        const engine = createRecordEngine();

        await run(
            engine,
            'records',
            { define: { name: 'probeg12', fields: [{ key: 'body', type: 'text' }] } },
            'author'
        );

        const dropped = await run(engine, 'records', { collection: 'probeg12', drop: true }, 'author');

        expect(Object.keys(dropped)).toEqual([
            'entries',
            'counts',
            'page',
            'storeRev',
            'collection',
            'dropped'
        ]);
        expect(dropped.dropped).toBe(true);
        expect(dropped.collection).toBe('probeg12');
        expect(dropped.counts).toEqual({ total: 0 });

        // The marker is not a promise the engine can break: the name really is gone, and a
        // second `drop` is the same named refusal rather than a second `dropped: true`.
        const gone = await expectCode(
            run(engine, 'records', { collection: 'probeg12' }, 'author'),
            RECORD_ERROR_CODES.unknownCollection
        );

        expect(gone.message).toContain('records has no collection "probeg12"');

        await expectCode(
            run(engine, 'records', { collection: 'probeg12', drop: true }, 'author'),
            RECORD_ERROR_CODES.unknownCollection
        );

        // And the name is re-`define`able, which is the state `dropped: true` describes.
        const again = await run(
            engine,
            'records',
            { define: { name: 'probeg12', fields: [{ key: 'body', type: 'text' }] } },
            'author'
        );

        expect(again.collection).toBe('probeg12');
        expect(again.dropped).toBeUndefined();
    });

    // T12.9 (R7, AC5) — the capacity advice counts the batch. The old sentence said
    // "Remove one before adding another." for every over-cap call, so the documented fix
    // failed again on each retry; `over = resulting - maxRecords` is the count that has to
    // go, and the removals the same call sends are already netted off `resulting`.
    it('T12.9: the store-full advice counts the batch, singular and plural', async () => {
        const engine = createRecordEngine();
        const body = (count: number) =>
            Array.from({ length: count }, (_, index) => ({ body: `b${index + 1}` }));

        await run(
            engine,
            'records',
            { define: { name: 'tiny12', fields: [{ key: 'body', type: 'text' }], maxRecords: 3 } },
            'author'
        );

        // The issue's case: FIVE adds onto a 3-record cap. Five cannot fit, and the advice
        // says how many must go — 2, because 5 - 3 is the overhang.
        const fiveOntoEmpty = await expectCode(
            run(engine, 'records', { collection: 'tiny12', entries: body(5) }, 'author'),
            RECORD_ERROR_CODES.storeFull
        );

        expect(fiveOntoEmpty.message).toBe(
            'store-full: tiny12 would hold 5 records; the maximum is 3. Remove 2 more before adding.'
        );

        // At the cap already, five more adds means five have to go — the count the issue
        // names, and never "one".
        await run(engine, 'records', { collection: 'tiny12', entries: body(3) }, 'author');

        const fiveOntoCap = await expectCode(
            run(engine, 'records', { collection: 'tiny12', entries: body(5) }, 'author'),
            RECORD_ERROR_CODES.storeFull
        );

        expect(fiveOntoCap.message).toBe(
            'store-full: tiny12 would hold 8 records; the maximum is 3. Remove 5 more before adding.'
        );

        // Singular stays singular, and keeps the wording the single-add refusal is pinned to.
        const single = await expectCode(
            run(engine, 'records', { collection: 'tiny12', entries: body(1) }, 'author'),
            RECORD_ERROR_CODES.storeFull
        );

        expect(single.message).toBe(
            'store-full: tiny12 would hold 4 records; the maximum is 3. Remove one before adding.'
        );

        // The removals in the same call ARE netted off: 3 held - 1 removed + 5 added = 7,
        // so the advice counts 4 and not 5.
        const netted = await expectCode(
            run(
                engine,
                'records',
                {
                    collection: 'tiny12',
                    entries: body(5),
                    remove: ['1'],
                    expects: [{ id: '1', rev: 1 }]
                },
                'author'
            ),
            RECORD_ERROR_CODES.storeFull
        );

        expect(netted.message).toBe(
            'store-full: tiny12 would hold 7 records; the maximum is 3. Remove 4 more before adding.'
        );
    });
});

// ---------------------------------------------------------------------------
// 0011 — the floor watermark of a collection's retained change window.
//
// `changesTruncated` told a poller THAT it had lost events and never WHERE the retained
// window starts; the floor was computed in the head-loss test and thrown away
// (`src/core/records.ts` reads `state.changes[0].rev` there). Every number below is derived,
// not observed: 300 recorded events against a `RECORD_MAX_CHANGES` = 200 window
// (`src/core/records.ts:165`) leaves exactly revs 101..300, and the result shows the first
// `RECORD_MAX_CHANGES_IN_RESULT` = 50 of them (`:166`).
// ---------------------------------------------------------------------------
describe('records engine — the change feed names its floor (0011)', () => {
    // 100 adds + 2 real patches per record = 300 events in one collection. A patch counts
    // only when a field actually changes, so the two passes flip `completed` rather than
    // repeating themselves (knowledge.md:1899 — a no-op records nothing).
    const fillThreeHundredEvents = async (engine: ReturnType<typeof createRecordEngine>) => {
        await tasks(engine, { tasks: Array.from({ length: 100 }, (_, index) => ({ text: `t${index + 1}` })) });

        for (const completed of [true, false]) {
            await tasks(engine, {
                tasks: Array.from({ length: 100 }, (_, index) => ({ id: `${index + 1}`, completed }))
            });
        }
    };

    it('0011: a trimmed feed reports the oldest retained revision, equal to its first entry', async () => {
        const engine = createRecordEngine();

        await fillThreeHundredEvents(engine);

        const feed = await tasks(engine, { since: 0, limit: 1 });

        expect(feed.storeRev).toBe(300);
        // Every add has aged out of the window: the feed starts at 101 and runs 50 deep.
        expect((feed.changes as RecordChange[]).map((change) => change.rev)).toEqual(
            Array.from({ length: 50 }, (_, index) => 101 + index)
        );
        expect(feed.changesHasMore).toBe(true);
        expect(feed.changesTruncated).toBe(true);
        // Acceptance criterion 1: the key is there, and it is the revision the reader can
        // resume from — the same number the first entry already carries.
        expect(feed.oldestAvailableRev).toBe(101);
        expect(feed.oldestAvailableRev).toBe((feed.changes as RecordChange[])[0].rev);

        // A watermark INSIDE the window is the same collection read from a covered point:
        // the floor does not move, and nothing is truncated.
        const inside = await tasks(engine, { since: 150, limit: 1 });

        expect(inside.changesTruncated).toBe(false);
        expect(inside.changesHasMore).toBe(true);
        expect(inside.oldestAvailableRev).toBe(101);
        expect((inside.changes as RecordChange[]).map((change) => change.rev)).toEqual(
            Array.from({ length: 50 }, (_, index) => 151 + index)
        );

        // A watermark at the floor itself is still answerable — the reader is one event
        // from the oldest thing the log holds, so it loses nothing.
        const atFloor = await tasks(engine, { since: 100, limit: 1 });

        expect(atFloor.changesTruncated).toBe(false);
        expect((atFloor.changes as RecordChange[])[0].rev).toBe(101);
    });

    it('0011: a fresh collection answers with the floor at 0, feed or no feed', async () => {
        const engine = createRecordEngine();

        const fresh = await tasks(engine, { since: 0, limit: 1 });

        // The empty feed is the case the key exists for: it is now distinguishable from a
        // lost head without arithmetic — floor 0 beside storeRev 0 means "caught up". R2
        // (D2): the floor is the RESUME cursor, so a never-written collection answers 0
        // (the old `storeRev + 1` sentinel answered 1, which a caller could not send back).
        expect(fresh.changes).toEqual([]);
        expect(fresh.changesHasMore).toBe(false);
        expect(fresh.changesTruncated).toBe(false);
        expect(fresh.storeRev).toBe(0);
        expect(fresh.oldestAvailableRev).toBe(0);

        await tasks(engine, { tasks: [{ text: 'first' }] }, 'author');

        const oneEvent = await tasks(engine, { since: 0, limit: 1 });

        expect(oneEvent.changes).toHaveLength(1);
        expect(oneEvent.oldestAvailableRev).toBe(1);
    });

    it('0011: a plain read carries the floor on the engine surface; the wrapper envelope is untouched', async () => {
        const engine = createRecordEngine();

        await tasks(engine, { tasks: [{ text: 'one' }] }, 'author');

        const read = await run(engine, 'records', { collection: 'tasks' }, 'author');

        // Proposal step 1 also covers a plain read of a collection, where the key costs one
        // integer and tells a cold reader where its `since` may start.
        expect(read.oldestAvailableRev).toBe(1);
        // It is not a feed: `changes` still requires `since`, and so does 0012's
        // `droppedEvents` — the gap size is a statement about a feed that is not here.
        expect(read.changes).toBeUndefined();
        expect(read.droppedEvents).toBeUndefined();
        // A receipt key never rides a read either.
        expect(read.noopIds).toBeUndefined();

        // The batch wrapper's historical page envelope is pinned elsewhere byte-for-byte, so
        // the floor rides the wrapper only beside `changes` (`toWrapperResult`).
        const wrapper = await tasks(engine, {});

        expect(wrapper.oldestAvailableRev).toBeUndefined();
        expect(wrapper.droppedEvents).toBeUndefined();
        expect(Object.keys(wrapper).sort()).toEqual(['counts', 'page', 'storeRev', 'tasks']);
    });

    // T12.10 (AC3) — the byte budget, not the entry cap, cutting the feed. This is the case
    // `changesHasMore` alone cannot diagnose: it says "more exist" for BOTH a reader that
    // lost events and one that was simply handed 50 of them. Here nothing is lost — the
    // window still holds every event since `since` — and `droppedEvents: 0` is what says so.
    it('0012: a byte-budget feed cut says `more to read` with zero loss', async () => {
        const engine = createRecordEngine();

        await run(
            engine,
            'records',
            {
                define: {
                    name: 'feeds12',
                    fields: [{ key: 'text', type: 'text', required: true }],
                    responseBudgetBytes: 1024
                }
            }
        );

        // 20 events, and the smallest budget `define` admits, so the feed cannot fit.
        await run(engine, 'records', {
            collection: 'feeds12',
            entries: Array.from({ length: 20 }, (_, index) => ({ text: `f${index + 1}` }))
        });

        const feed = await run(engine, 'records', { collection: 'feeds12', since: 0, limit: 1 });

        expect(feed.storeRev).toBe(20);
        expect(feed.oldestAvailableRev).toBe(1);
        // 11 of 20 events fit the budget after the page was counted (an identity-less change
        // entry is 73 bytes serialized), and 20 is well under the 50-entry cap
        // (`RECORD_MAX_CHANGES_IN_RESULT`), so the short feed here can ONLY be the budget.
        expect((feed.changes as RecordChange[]).map((change) => change.rev)).toEqual(
            Array.from({ length: 11 }, (_, index) => 1 + index)
        );
        expect(feed.changesHasMore).toBe(true);
        // The whole point of the pair: more to read, and nothing lost.
        expect(feed.changesTruncated).toBe(false);
        expect(feed.droppedEvents).toBe(0);
        // The page itself still fits, so the budget marker stays off the page.
        expect(feed.page).toEqual({ offset: 0, limit: 1, hasMore: true, nextOffset: 1 });
    });

    // T12.11 (AC3) — the count itself, at every watermark shape that exists on a trimmed
    // window: fully behind it, one event behind, exactly at the boundary, inside it, and at
    // the watermark itself. All five are `max(0, oldestAvailableRev - since - 1)`, i.e. the
    // events between `since` and the floor, and `records.test.ts`'s at-floor case pins the
    // off-by-one: `since = floor - 1` loses nothing.
    it('0012: `droppedEvents` is exactly the events below the floor, at every watermark', async () => {
        const engine = createRecordEngine();

        await fillThreeHundredEvents(engine);

        // 300 events, a 200-window, so revs 1..100 are gone: behind the floor by exactly 100.
        const behind = await tasks(engine, { since: 0, limit: 1 });

        expect(behind.oldestAvailableRev).toBe(101);
        expect(behind.droppedEvents).toBe(100);
        expect(behind.changesTruncated).toBe(true);

        // One event behind: the count moves by one, it does not snap to a boolean.
        expect((await tasks(engine, { since: 99, limit: 1 })).droppedEvents).toBe(1);

        // `since = floor - 1` — the reader resumes exactly where the log starts: zero.
        const atFloor = await tasks(engine, { since: 100, limit: 1 });

        expect(atFloor.droppedEvents).toBe(0);
        expect(atFloor.changesTruncated).toBe(false);
        expect((atFloor.changes as RecordChange[])[0].rev).toBe(101);

        // Inside the window and at the watermark: nothing was ever lost.
        expect((await tasks(engine, { since: 101, limit: 1 })).droppedEvents).toBe(0);
        expect((await tasks(engine, { since: 150, limit: 1 })).droppedEvents).toBe(0);

        const current = await tasks(engine, { since: 300, limit: 1 });

        expect(current.changes).toEqual([]);
        expect(current.changesHasMore).toBe(false);
        expect(current.droppedEvents).toBe(0);

        // Through the `tasks` wrapper the key rides the feed and nothing else (AC3): the
        // whole envelope, because the wrapper rebuilds it key by key.
        expect(behind.droppedEvents).toBe(100);
        expect(Object.keys(behind).sort()).toEqual([
            'changes',
            'changesHasMore',
            'changesTruncated',
            'counts',
            'droppedEvents',
            'oldestAvailableRev',
            'page',
            'storeRev',
            'tasks'
        ]);
    });

    // T12.12 (AC3) — the two empty-window shapes. R2 (D2): both report the floor as
    // `storeRev`, the revision a caller hands straight back as `since`, and both therefore
    // report zero loss: a reader at the watermark is current, and a reader below a
    // re-`define`'s epoch floor is refused outright (`revision-epoch-reset`) rather than
    // being handed a made-up gap.
    it('0012: an empty window reports zero loss, fresh or after a re-`define`', async () => {
        const engine = createRecordEngine();

        const idle = await tasks(engine, { since: 0, limit: 1 });

        expect(idle.changes).toEqual([]);
        // R2 (D2) — `0`, not `1`: the resume cursor of a never-written collection is the
        // store's own revision, so `since: 0` is an ordinary empty feed (see the dedicated
        // R2 tests below for the return trip).
        expect(idle.oldestAvailableRev).toBe(0);
        expect(idle.droppedEvents).toBe(0);

        // 2 events, then a drop + re-`define` of a DEFINED name: the new window is empty
        // while `storeRev` carries the old epoch's high-water mark, so the floor is
        // `storeRev` — the epoch's own first revision. (`tasks` cannot be dropped — it is a
        // built-in and permanent.)
        const notes = createRecordEngine();

        await run(
            notes,
            'records',
            { define: { name: 'epoch12', fields: [{ key: 'body', type: 'text' }] } },
            'author'
        );
        await run(notes, 'records', { collection: 'epoch12', entries: [{ body: 'one' }] }, 'author');
        await run(
            notes,
            'records',
            { collection: 'epoch12', remove: ['1'], expects: [{ id: '1', rev: 1 }] },
            'author'
        );
        const dropped = await run(notes, 'records', { collection: 'epoch12', drop: true }, 'author');

        expect(dropped.dropped).toBe(true);

        const redefined = await run(
            notes,
            'records',
            { define: { name: 'epoch12', fields: [{ key: 'body', type: 'text' }] } },
            'author'
        );

        expect(redefined.storeRev).toBe(3);

        const epoch = await run(notes, 'records', { collection: 'epoch12', since: 3, limit: 1 });

        expect(epoch.changes).toEqual([]);
        expect(epoch.oldestAvailableRev).toBe(3);
        expect(epoch.droppedEvents).toBe(0);
        expect(epoch.changesTruncated).toBe(false);

        // Anything below the epoch floor is a named refusal, not a fabricated count.
        await expectCode(
            run(notes, 'records', { collection: 'epoch12', since: 0, limit: 1 }, 'author'),
            RECORD_ERROR_CODES.revisionEpochReset
        );
    });

    // T12.13 (AC3) — the key stops at the per-collection feed. The store-wide observation
    // plane keeps its boolean `reset` and its `oldestAvailableRev`, and grows nothing: the
    // REST delta and the swagger stay as published.
    it('0012: `droppedEvents` never reaches the store-wide plane', async () => {
        const engine = createRecordEngine();

        await tasks(engine, { tasks: [{ text: 'one' }] }, 'author');

        const delta = engine.changesSince(0);

        expect(delta.reset).toBe(false);
        expect(delta.oldestAvailableRev).toBe(1);
        expect(Object.keys(delta).sort()).toEqual([
            'changes',
            'collectionsRev',
            'oldestAvailableRev',
            'reset',
            'storeRev'
        ]);

        const snapshot = engine.view();

        expect('droppedEvents' in snapshot).toBe(false);
        expect(Object.keys(snapshot).sort()).toEqual([
            'changes',
            'collections',
            'collectionsRev',
            'storeRev'
        ]);
    });
});

// ---------------------------------------------------------------------------
// F-STORE — one response budget, honest caps, and a feed that names values.
//
// This is the records-engine half of the F-STORE review (M1-M4 plus the minors 5-12) — the
// same work the production comments call R-0012 (see the fitters' header at
// src/engine/core/records.ts:483). Every expectation below is the exact observed answer,
// captured against the shipped engine by Temp/fix-store/probe2.ts, probe4.ts, probe5.ts and
// probe6.ts, so a regression shows up as a byte count or a quoted message, not as a vague
// "it got shorter".
// ---------------------------------------------------------------------------

// The budget is a BYTE budget, so the tests measure the unit the engine charges
// (`rowBytes`, src/engine/core/records.ts:504) — what the caller actually receives. The
// calls that WRITE also send `threadId: 'thread-1'`, because an attributed row carries
// `updatedThreadId` and every byte count pinned below was captured in that context.
const wireBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');

// The currency the DELIVERY cap is enforced in. `wireBytes` is the tool's own text; the
// number `boundToolResult` compares against `MODEL_TOOL_RESULT_BUDGET_BYTES` is that text
// after JSON escaping (`modelPayloadBytes`, ./payload-bytes.ts — the T3 finding is that the
// first number under-counts the second by ~5% on an escape-heavy body). Every "does this
// answer fit what the harness can deliver" assertion below uses THIS one, so the test asks
// the same question the guard asks, in the same unit.
const deliveryBytes = (value: unknown): number => modelPayloadBytes(JSON.stringify(value));

// The complete offset walk of the `legacy` fixture the restore-softening pin uses, spelled
// `id:a:b`. It is the pair that proves a stripped `sortable` costs nothing: the walk must be
// identical on the engine that never saw the bad option and the one that restored it.
const walkLegacy = async (engine: ReturnType<typeof createRecordEngine>): Promise<string[]> => {
    const seen: string[] = [];
    let offset = 0;

    for (;;) {
        const page = await run(engine, 'records', { collection: 'legacy', offset, limit: 3 }, 'reader');

        seen.push(...(page.entries as RecordEntry[]).map((entry) => `${entry.id}:${entry.a}:${entry.b}`));

        if ((page.page as Record<string, unknown>).hasMore !== true) break;

        offset = (page.page as Record<string, number>).nextOffset as number;
    }

    return seen;
};

describe('records engine — the budget bounds every answer and every refusal names its cap (F-STORE)', () => {
    // M1 — `responseBudgetBytes` was ONE budget with three uncharged spenders. `project`
    // trimmed the page echo and nothing else was measured: the patched record arrived a
    // SECOND time in `entry` (a 1,024-byte collection answered a patch with 60,409 bytes),
    // an `ids` read added every body it named after the page was already cut, and removals
    // echoed whole records. One meter now runs across the response in charge order
    // page -> `entry` -> `removed` (`echoMeter`, src/engine/core/records.ts:547).
    it('M1: one budget covers the page echo, the patched record, and the removal bodies', async () => {
        const engine = createRecordEngine();

        await run(
            engine,
            'records',
            {
                define: {
                    name: 'notes',
                    fields: [{ key: 'body', type: 'text' }],
                    maxRecords: 10,
                    responseBudgetBytes: 1024
                }
            },
            'author'
        );

        const body = 'x'.repeat(600);
        const seeded = await run(
            engine,
            'records',
            { collection: 'notes', entries: [{ body }, { body }, { body }, { body }] },
            'author',
            'thread-1'
        );

        // One row is already over a 1,024-byte budget, and it is still admitted: the first
        // row of every KIND always is, because an answer with no content and a `hasMore`
        // promise is a loop that never terminates. The four ids are named in full even
        // though three bodies were withheld — `addedIds` is never metered.
        expect(seeded.addedIds).toEqual(['1', '2', '3', '4']);
        expect((seeded.entries as RecordEntry[]).map((entry) => entry.id)).toEqual(['1']);
        expect(seeded.entry).toBeUndefined();
        expect(seeded.page).toEqual({
            offset: 0,
            limit: 20,
            hasMore: true,
            budgetTruncated: true,
            nextOffset: 1
        });
        expect(seeded.budgetTruncated).toBe(true);
        expect(wireBytes(seeded)).toBe(924);

        const patched = await run(
            engine,
            'records',
            { collection: 'notes', entries: [{ id: '1', body: `q${body}` }], expects: [{ id: '1', rev: 1 }] },
            'author',
            'thread-1'
        );

        // The headline number: this same call returned 60,409 bytes before the fix. The
        // page echo is cut to what fits, and the patched record rides in `entry` WHOLE —
        // `entry` is the only place a one-record write shows its content, so it gets the
        // one allowance per KIND (src/engine/core/records.ts:570).
        expect(patched.changedIds).toEqual(['1']);
        expect(patched.entry).toEqual({
            id: '1',
            body: `q${body}`,
            rev: 2,
            updatedBy: 'author',
            updatedThreadId: 'thread-1',
            updatedAt: (patched.entry as RecordEntry).updatedAt
        });
        expect(patched.page).toEqual({
            offset: 0,
            limit: 20,
            hasMore: true,
            budgetTruncated: true,
            nextOffset: 1
        });
        // The two flags mean two different things and both are on: the page flag says "the
        // echo stopped short of `limit`", the top-level one says "this answer withheld
        // something" (the removed bodies below are withheld with the page intact).
        expect(patched.budgetTruncated).toBe(true);
        expect(wireBytes(patched)).toBe(1642);

        const pair = await run(
            engine,
            'records',
            { collection: 'notes', remove: ['2', '3'], expects: [{ id: '2', rev: 1 }, { id: '3', rev: 1 }] },
            'author',
            'thread-1'
        );

        // A removal used to echo the WHOLE deleted record per id. Only the first body is
        // admitted now (src/engine/core/records.ts:572); the next collapses to `{ id, rev }`
        // — the two keys the caller needs for its next write — with the body ABSENT rather
        // than blanked, so "no body" never reads as "the body was cleared".
        expect(pair.removed).toEqual([
            {
                id: '2',
                body,
                rev: 1,
                updatedBy: 'author',
                updatedThreadId: 'thread-1',
                updatedAt: (pair.removed as RecordEntry[])[0].updatedAt
            },
            { id: '3', rev: 1 }
        ]);
        expect('body' in (pair.removed as RecordEntry[])[1]).toBe(false);
        expect(pair.budgetTruncated).toBe(true);
        expect(wireBytes(pair)).toBe(1645);

        const multi = await run(engine, 'records', { collection: 'notes', ids: ['1', '4'] }, 'author', 'thread-1');

        // The other half of M1: an `ids` read was the one answer with no budget at all
        // (3,586 bytes here, past the 32,768-byte delivery cap once records get bigger).
        // It is metered by the same number now, and `nextOffset` counts positions in the
        // DEDUPED requested-id list, not in the collection.
        expect((multi.entries as RecordEntry[]).map((entry) => entry.id)).toEqual(['1']);
        expect(multi.budgetTruncated).toBe(true);
        expect(multi.page).toEqual({
            offset: 0,
            limit: 20,
            hasMore: true,
            nextOffset: 1,
            budgetTruncated: true
        });
        expect(wireBytes(multi)).toBe(896);

        // ...which is what makes the cursor usable: replaying the SAME ids call at
        // `nextOffset` continues the caller's own list (id 4, body intact) instead of
        // pointing at a record it already holds. Nothing was withheld here, so the marker
        // is absent, not `false`.
        const next = await run(engine, 'records', { collection: 'notes', ids: ['1', '4'], offset: 1 }, 'author');
        expect((next.entries as RecordEntry[]).map((entry) => ({ id: entry.id, body: entry.body }))).toEqual([
            { id: '4', body }
        ]);
        expect(next.page).toEqual({ offset: 1, limit: 20, hasMore: false });
        expect('budgetTruncated' in next).toBe(false);

        // And the one read that is never cut: a single-id get IS its record, so `entry`
        // keeps the body whatever the budget says.
        const single = await run(engine, 'records', { collection: 'notes', ids: ['1'] }, 'author');
        expect((single.entry as RecordEntry).body).toBe(`q${body}`);
        expect(single.page).toEqual({ offset: 0, limit: 20, hasMore: false });
        expect('budgetTruncated' in single).toBe(false);
    });

    // D-A (independent review) — the echo meter charged the singular `entry` body TWICE. Its
    // baseline was `Buffer.byteLength(JSON.stringify(result))` read AFTER `result.entry` had been
    // assigned, and `fitOne` then debited that same body again through `admit(copy, first = true)`
    // — so every judgement about the `removed` bodies was made one entry-row too poor, and a
    // batch whose response fitted comfortably was reported truncated anyway. The rule the file
    // states (and the tool description publishes) is that a record body is never paid for twice.
    //
    // THE FIXTURE MUST BE HONEST ABOUT WHERE THE ENTRY BODY LIVES. A mutation echoes the whole
    // collection in `entries`, so a naive batch repeats the patched record IN THE PAGE as well —
    // bytes the envelope really does carry and the baseline must count. Here the batch removes two
    // of the four records, so the page echoes the patched record and the survivor, and the `entry`
    // body is the response's own single copy: 2,000 bytes of budget against a 1,746-byte response
    // leaves 254 bytes of genuine room that the phantom second charge (a full 300-byte row) ate.
    //
    // NOTE THE DIRECTION: the correct answer is BIGGER than the defective one (1,746 > 1,470
    // bytes), so no "stays under budget" check can pin this — that passed on the broken code too.
    it('D-A: a batch that mixes an `entry` with `removed` bodies pays for the entry once', async () => {
        const seed = ['a', 'b', 'c', 'd'].map((lead) => ({ note: `${lead}${'x'.repeat(199)}` }));
        const patched = { note: `e${'y'.repeat(199)}` };

        // `mixedAt` runs the SAME mixed batch against a collection budgeted at `budget`: one
        // patched record (so `entry` exists — the row that used to be charged twice) plus two
        // removals (so `removed` exists — the rows that judgement withheld).
        const mixedAt = async (budget: number) => {
            const engine = createRecordEngine();

            await run(engine, 'records', {
                define: {
                    name: 'echoes',
                    fields: [{ key: 'note', type: 'text' }],
                    maxRecords: 10,
                    responseBudgetBytes: budget
                }
            });

            await run(engine, 'records', { collection: 'echoes', entries: seed }, 'author', 'thread-1');

            return await run(
                engine,
                'records',
                {
                    collection: 'echoes',
                    entries: [{ id: '1', ...patched }],
                    remove: ['2', '3'],
                    expects: [
                        { id: '1', rev: 1 },
                        { id: '2', rev: 1 },
                        { id: '3', rev: 1 }
                    ]
                },
                'author',
                'thread-1'
            );
        };

        const mixed = await mixedAt(2000);

        // THE FLAG IS ABSENT, not false: this answer withheld nothing. On the double-charging code
        // the same call read `budgetTruncated: true` with `removed[1]` collapsed to `{ id, rev }`
        // — 1,470 delivered bytes against a 2,000-byte budget.
        expect('budgetTruncated' in mixed).toBe(false);
        expect('budgetTruncated' in (mixed.page as Record<string, unknown>)).toBe(false);

        // Every echo kept its body: the entry, and BOTH removals.
        expect(mixed.changedIds).toEqual(['1']);
        expect(mixed.entry).toEqual({
            id: '1',
            ...patched,
            rev: 2,
            updatedBy: 'author',
            updatedThreadId: 'thread-1',
            updatedAt: (mixed.entry as RecordEntry).updatedAt
        });
        expect(mixed.removed).toEqual([
            {
                id: '2',
                note: seed[1].note,
                rev: 1,
                updatedBy: 'author',
                updatedThreadId: 'thread-1',
                updatedAt: (mixed.removed as RecordEntry[])[0].updatedAt
            },
            {
                id: '3',
                note: seed[2].note,
                rev: 1,
                updatedBy: 'author',
                updatedThreadId: 'thread-1',
                updatedAt: (mixed.removed as RecordEntry[])[1].updatedAt
            }
        ]);
        expect((mixed.removed as RecordEntry[]).map((row) => 'note' in row)).toEqual([true, true]);
        // The page is the survivor only — proof the `entry` row is not also riding in it, which is
        // what makes the double charge spurious rather than a second real copy.
        expect((mixed.entries as RecordEntry[]).map((row) => row.id)).toEqual(['1', '4']);
        expect(mixed.counts).toEqual({ total: 2 });

        // THE DEFECT'S FINGERPRINT: what the double-charged meter delivered instead, pinned as a
        // number — the same envelope with `removed[1]`'s 300-byte body traded for an 18-byte stub
        // and the flag it did not earn switched on (the flag key lands last, as the engine writes
        // it, so this reconstruction is byte-for-byte the withheld answer).
        expect(
            wireBytes({
                ...mixed,
                removed: [(mixed.removed as RecordEntry[])[0], { id: '3', rev: 1 }],
                budgetTruncated: true
            })
        ).toBe(1470);

        // THE SAFE DIRECTION SURVIVES THE FIX: at 1,600 the same response (1,746 bytes whole)
        // genuinely does not fit, and the meter still withholds — it never admits a response past
        // the budget it was metered against. Same fixture, same bodies, one withheld, the wire
        // inside the cap, and the page still whole (only echoes are ever traded away, never ids).
        const tight = await mixedAt(1600);

        expect(tight.budgetTruncated).toBe(true);
        expect('budgetTruncated' in (tight.page as Record<string, unknown>)).toBe(false);
        expect((tight.removed as RecordEntry[]).map((row) => 'note' in row)).toEqual([true, false]);
        expect((tight.removed as RecordEntry[])[1]).toEqual({ id: '3', rev: 1 });
        expect(wireBytes(tight)).toBe(1470);
        expect(wireBytes(tight)).toBeLessThanOrEqual(1600);
    });

    // M1(e) — the fitters run inside `executeCollection`, so the wrappers inherit them; what
    // was broken is that `toWrapperResult` rebuilt the answer key-by-key and dropped both
    // flags, telling the model its truncated `tasks` answer was complete.
    it('M1: the `tasks` wrapper forwards `budgetTruncated` on a read and on a write', async () => {
        const engine = createRecordEngine();

        const chunk = 'x'.repeat(600);
        const seeded = await tasks(
            engine,
            { tasks: Array.from({ length: 20 }, () => ({ text: chunk.repeat(6) })) },
            'author',
            'thread-1'
        );

        // M1's contract, unchanged: `page.budgetTruncated` and the envelope flag both reach
        // the model. The ARITHMETIC is F7-4's: the built-in `tasks` budget is 65,536 again
        // (core/task.ts), so the producer admits 17 of these 20 tasks of 3,600 characters and
        // the DELIVERY CLAMP (`clampToDeliveryCap`, core/records.ts) stops the answer at 8
        // rows, because 30,493 payload bytes is what fits the 32,768-byte cap. The other 12
        // ids are still named in `addedIds`, and the cursor says where to read them.
        expect(seeded.addedIds).toHaveLength(20);
        expect((seeded.tasks as RecordEntry[]).length).toBe(8);
        expect(seeded.page).toEqual({
            offset: 0,
            limit: 20,
            hasMore: true,
            budgetTruncated: true,
            nextOffset: 8,
            // F7-4's additive marker: this page was cut by the harness' delivery cap, not by
            // the collection's 64 KiB budget. Raising `responseBudgetBytes` would not lengthen
            // it; only a smaller `limit` would.
            deliveryBudgetBytes: 32_768
        });
        expect(seeded.budgetTruncated).toBe(true);
        // THE POINT, pinned in the currency the guard enforces in: the same answer measured
        // 63,806 BYTES under the pre-F1-6 budget, i.e. it serialized past
        // MODEL_TOOL_RESULT_BUDGET_BYTES and the guard REFUSED the whole document (no page,
        // no cursor, `rejected: oversized-json`). 30,493 payload bytes — inside 32,768 by 2,275
        // — is a page that arrives, parses, and can be paged from.
        expect(wireBytes(seeded)).toBe(30_229);
        expect(deliveryBytes(seeded)).toBe(30_493);
        expect(deliveryBytes(seeded) <= RECORD_DELIVERY_CAP_BYTES).toBe(true);

        const read = await tasks(engine, { ids: seeded.addedIds as string[] }, 'author');

        // An `ids` read of all 20 through the wrapper: same 8 rows, and the marker reaches
        // the model instead of dying in the envelope rebuild.
        expect((read.tasks as RecordEntry[]).length).toBe(8);
        expect(read.entry).toBeUndefined();
        expect(read.page).toEqual({
            offset: 0,
            limit: 20,
            hasMore: true,
            nextOffset: 8,
            budgetTruncated: true,
            deliveryBudgetBytes: 32_768
        });
        expect(read.budgetTruncated).toBe(true);
        expect(wireBytes(read)).toBe(30_125);
        expect(deliveryBytes(read)).toBe(30_347);
        expect(deliveryBytes(read) <= RECORD_DELIVERY_CAP_BYTES).toBe(true);

        const patched = await tasks(
            engine,
            { tasks: [{ id: '1', text: `${chunk}!`.repeat(6) }], expects: [{ id: '1', rev: 1 }] },
            'author',
            'thread-1'
        );

        // The write branch: 7 page rows plus the patched record whole in `entry`. The clamp
        // spends its budget in the documented charge order — the page, then the echoes — so
        // the one thing this call exists to report (the record it just wrote) keeps its body,
        // and the row that had to go is a row the cursor still hands back.
        expect((patched.tasks as RecordEntry[]).length).toBe(7);
        expect((patched.entry as RecordEntry).text).toBe(`${chunk}!`.repeat(6));
        expect(patched.changedIds).toEqual(['1']);
        expect(patched.budgetTruncated).toBe(true);
        expect(patched.page).toEqual({
            offset: 0,
            limit: 20,
            hasMore: true,
            budgetTruncated: true,
            nextOffset: 7,
            deliveryBudgetBytes: 32_768
        });
        expect(wireBytes(patched)).toBe(30_164);
        expect(deliveryBytes(patched)).toBe(30_392);
        expect(deliveryBytes(patched) <= RECORD_DELIVERY_CAP_BYTES).toBe(true);
    });

    // -----------------------------------------------------------------------
    // DEFECT F7-4 (2026-11-25) — THE THREE NUMBERS, separated by test.
    //   1. the CONFIGURED budget (`responseBudgetBytes`, 1,024..65,536, the caller's choice);
    //   2. the DELIVERY CAP (32,768 payload bytes, the harness' choice,
    //      ./result-budget.ts:231 — over which a JSON tool result is DISCARDED,
    //      ./result-budget.ts:557-578);
    //   3. the CLAMP (`RECORD_DELIVERY_CAP_BYTES`, the cap re-applied by the engine at its own
    //      delivery seam so the guard never gets the document in the first place).
    // F1-6 collapsed 1 into 2 by lowering the budget; that refused previously valid `define`s,
    // rewrote persisted values, and still left one big record over the cap. These pins keep the
    // three apart and make each one checkable.
    // -----------------------------------------------------------------------

    // The relation F1-6 tried to enforce BY NUMBER is now enforced at serve time, so the
    // numbers are free to be what the caller asked for. Pinned in the style of
    // ./knowledge.test.ts:262, which pins the sibling engine's (different) choice.
    it('F7-4: the configured budget sits ABOVE the delivery cap on purpose, and the cap is one imported number', () => {
        // 2. The cap, and the clamp target: the SAME number from the SAME module. This is the
        //    drift that made the old comment a lie — the engine quoted a cap it did not import.
        expect(MODEL_TOOL_RESULT_BUDGET_BYTES).toBe(32_768);
        expect(RECORD_DELIVERY_CAP_BYTES).toBe(MODEL_TOOL_RESULT_BUDGET_BYTES);

        // 1. The configurable range: 1,024..65,536 — the range the engine shipped with before
        //    F1-6 narrowed it, and the range every persisted document already satisfies.
        expect(RECORD_MIN_RESPONSE_BUDGET_BYTES).toBe(1_024);
        expect(RECORD_MAX_RESPONSE_BUDGET_BYTES).toBe(65_536);
        expect(RECORD_RESPONSE_BUDGET_BYTES).toBe(65_536);

        // THE DELIBERATE INVERSION, stated as an assertion so nobody "fixes" it back: the
        // default is a caller's request, not a delivery promise, and 65,536 > 32,768.
        expect(RECORD_RESPONSE_BUDGET_BYTES > RECORD_DELIVERY_CAP_BYTES).toBe(true);

        // The four built-ins, which are the collections that actually flood a session. They
        // declare 64 KiB each and rely on the clamp for the cap, like any `define`d collection.
        expect([
            TASKS_COLLECTION.responseBudgetBytes,
            CHAPTERS_COLLECTION.responseBudgetBytes,
            PROFILES_COLLECTION.responseBudgetBytes,
            LOCATIONS_COLLECTION.responseBudgetBytes
        ]).toEqual([65_536, 65_536, 65_536, 65_536]);
    });

    // AC1. No `define` that used to work is refused: the endpoints of the restored range
    // define, echo verbatim, and the refusal is back to naming the range the schema states
    // (1024-65536 in `tools/runtime/records.tool.ts`), not the one F1-6 narrowed it to.
    it('F7-4: a `define` anywhere in the restored 1024..65536 range is accepted verbatim', async () => {
        const engine = createRecordEngine();

        for (const budget of [1_024, 24_577, 32_768, 65_536]) {
            const defined = await run(engine, 'records', {
                define: {
                    name: `edge${budget}`,
                    fields: [{ key: 'q', type: 'text' }],
                    responseBudgetBytes: budget
                }
            });

            // Echoed verbatim — including the two values F1-6 refused (24,577 and 32,768) and
            // the ceiling itself. 24,577 is the exact value that used to answer `record-cap`.
            expect(defined.definition).toEqual({
                name: `edge${budget}`,
                fields: [{ key: 'q', type: 'text' }],
                maxRecords: 200,
                responseBudgetBytes: budget
            });
        }

        // Outside the range only at the ends, with the range quoted in the sentence.
        expect(
            (
                await expectCode(
                    run(engine, 'records', {
                        define: { name: 'over', fields: [{ key: 'q', type: 'text' }], responseBudgetBytes: 65_537 }
                    }),
                    RECORD_ERROR_CODES.recordCap
                )
            ).message
        ).toBe(
            'record-cap: records "define".responseBudgetBytes is 65537; a page budget must be between 1024 and 65536 bytes.'
        );

        expect(
            (
                await expectCode(
                    run(engine, 'records', {
                        define: { name: 'under', fields: [{ key: 'q', type: 'text' }], responseBudgetBytes: 1_023 }
                    }),
                    RECORD_ERROR_CODES.recordCap
                )
            ).message
        ).toBe(
            'record-cap: records "define".responseBudgetBytes is 1023; a page budget must be between 1024 and 65536 bytes.'
        );

        // A budget above the cap is not merely tolerated, it is the CONFIGURED page size:
        // a 65,536-budget collection still trims its page at the cap and says which bound
        // fired. Pinned below in `F7-4: a configured budget over the cap still delivers inside
        // it`; here the point is that the DEFINITION is not the thing that gets bent.
    });

    // AC2. A persisted budget comes back EXACTLY as stored. F1-6 rewrote 65,536 -> 24,576 on
    // restore, which (a) lost information across a version with no error and (b) would have
    // invalidated the `typecrate/harness` lane-compaction fixture, whose durable `state.json`
    // carries 65,536 for every collection.
    it('F7-4: a snapshot carrying 65536 restores it verbatim and re-saves it unchanged', async () => {
        const writer = createRecordEngine();

        await run(writer, 'records', { define: { name: 'asWritten', fields: [{ key: 'q', type: 'text' }] } }, 'author');
        await run(writer, 'records', { collection: 'asWritten', entries: [{ q: 'kept' }] }, 'author');

        const state = writer.snapshot() as unknown as {
            collections: Record<string, { definition: { responseBudgetBytes: number } }>;
        };

        // Every stored definition, exactly as a document written under the original 64 KiB
        // default has it — including a `define`d collection that took the default.
        for (const collection of Object.values(state.collections)) collection.definition.responseBudgetBytes = 65_536;

        const reader = createRecordEngine();

        reader.restore(state as unknown as never);

        expect(await run(reader, 'records', { collection: 'asWritten', describe: true }, 'reader')).toEqual({
            entries: [],
            counts: { total: 1 },
            page: { offset: 0, limit: 20, hasMore: false },
            storeRev: 1,
            collection: 'asWritten',
            definition: {
                name: 'asWritten',
                fields: [{ key: 'q', type: 'text' }],
                maxRecords: 200,
                // VERBATIM. Not the 24,576 F1-6 lowered it to.
                responseBudgetBytes: 65_536
            }
        });

        // And it does not migrate out on the next save: a restore that rewrites nothing is the
        // difference between "the document is accepted as written" and "the document is
        // silently edited by whatever the engine's current default happens to be".
        const resaved = reader.snapshot() as unknown as {
            collections: Record<string, { definition: { responseBudgetBytes: number } }>;
        };

        expect(Object.values(resaved.collections).map((collection) => collection.definition.responseBudgetBytes)).toEqual(
            [65_536, 65_536, 65_536, 65_536, 65_536]
        );

        // What a restore still refuses is a number NO `define` could have produced: verbatim
        // restore is not a widened validation that swallows a corrupt document.
        const corrupt = writer.snapshot() as unknown as {
            collections: Record<string, { definition: { responseBudgetBytes: number } }>;
        };

        corrupt.collections.tasks.definition.responseBudgetBytes = 65_537;

        const broken = createRecordEngine();

        expect(() => broken.restore(corrupt as unknown as never)).toThrow(/responseBudgetBytes/);
    });

    // -----------------------------------------------------------------------
    // AC3 + AC4 — THE GUARANTEE, MEASURED. Everything above this line bounds the ANSWER
    // against the caller's budget; this is the bound on the DELIVERED bytes. A records
    // answer that exceeds 32,768 payload bytes is not a short answer, it is NO answer:
    // `boundToolResult` refuses a JSON document past the cap (./result-budget.ts:557-578),
    // which costs the page, the cursor and the write receipts at once. So the assertion
    // every case below makes first is a measurement in the guard's own unit.
    // -----------------------------------------------------------------------
    it('F7-4: a page sized by a 64 KiB budget is delivered inside the cap, and still pages losslessly', async () => {
        // The aggregate flood F1-6 named: 200 rows, none of them individually large.
        const engine = createRecordEngine();

        await run(
            engine,
            'records',
            { define: { name: 'notes', fields: [{ key: 'q', type: 'text' }], responseBudgetBytes: 65_536 } },
            'author'
        );

        for (let index = 0; index < 200; index += 1) {
            await run(engine, 'records', { collection: 'notes', entries: [{ q: `n${index}`.padEnd(600, 'y') }] }, 'author', 'thread-1');
        }

        const page = await run(engine, 'records', { collection: 'notes', limit: 100 }, 'reader');

        // MEASURED, not inferred from the constant: 32,730 of the 32,768 the guard allows,
        // 44 whole rows of the 100 the caller asked for.
        expect((page.entries as RecordEntry[]).length).toBe(44);
        expect(deliveryBytes(page)).toBe(32_730);
        expect(deliveryBytes(page) <= RECORD_DELIVERY_CAP_BYTES).toBe(true);

        // AC4 — the page tells the truth about what it withheld, and the cursor resumes AT the
        // first withheld row (offset 44), not past it.
        expect(page.page).toEqual({
            offset: 0,
            limit: 100,
            hasMore: true,
            budgetTruncated: true,
            nextOffset: 44,
            deliveryBudgetBytes: 32_768
        });
        expect(page.budgetTruncated).toBe(true);

        // LOSSLESS, proven by walking: every row the clamped page did not carry arrives on a
        // later page, each page inside the cap, and the walk terminates.
        const ids = new Set<string>(((page.entries as RecordEntry[]) ?? []).map((entry) => entry.id));
        let offset = page.page.nextOffset as number;
        let guard = 0;

        while (guard < 20) {
            const step = await run(engine, 'records', { collection: 'notes', offset, limit: 100 }, 'reader');

            expect(deliveryBytes(step) <= RECORD_DELIVERY_CAP_BYTES).toBe(true);

            for (const entry of step.entries as RecordEntry[]) ids.add(entry.id);

            if ((step.page as Record<string, unknown>).hasMore !== true) break;

            offset = (step.page as Record<string, number>).nextOffset as number;
            guard += 1;
        }

        expect(ids.size).toBe(200);
    });

    it('F7-4: the SINGLE maximal record — 16 fields x 4000 chars, larger than the cap — is delivered inside it', async () => {
        // F1's own residual, stated in F1's report and left unfixed: "the first row of each
        // kind is always admitted", so one record near the field caps is bigger than any budget
        // and a one-row page could still be discarded by the guard. The clamp is what closes
        // it: rows the caller can page to go first, and only then the FIELDS of the row that
        // cannot be split any further.
        const engine = createRecordEngine();

        await run(
            engine,
            'records',
            {
                define: {
                    name: 'monsters',
                    fields: Array.from({ length: 16 }, (_unused, index) => ({ key: `f${index}`, type: 'text' }))
                }
            },
            'author'
        );

        await run(
            engine,
            'records',
            {
                collection: 'monsters',
                entries: [
                    Object.fromEntries(
                        Array.from({ length: 16 }, (_unused, index) => [`f${index}`, `${index}`.padEnd(4000, 'x')])
                    )
                ]
            },
            'author',
            'thread-1'
        );

        // (a) a ONE-ROW PAGE. The record serializes at ~64,300 bytes — twice the cap — and the
        // delivered answer measures 32,505 payload bytes, i.e. it FITS, with the leading 9
        // fields of the row delivered and the rest NAMED rather than silently gone.
        const page = await run(engine, 'records', { collection: 'monsters' }, 'reader');

        expect((page.entries as RecordEntry[]).length).toBe(1);
        expect(deliveryBytes(page)).toBe(32_505);
        expect(deliveryBytes(page) <= RECORD_DELIVERY_CAP_BYTES).toBe(true);

        const delivered = page.entries as RecordEntry[];

        // The identity keys survive (`id` to address it, `rev` for the next CAS token), and
        // the withheld keys are exactly the ones the ledger names: nothing is emptied.
        expect(Object.keys(delivered[0]).sort()).toEqual(
            ['id', 'rev', 'f0', 'f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7'].sort()
        );
        expect(delivered[0].rev).toBe(1);
        expect(delivered[0].f0).toBe('0'.padEnd(4000, 'x'));
        expect(page.fieldsWithheld).toEqual({
            '1': ['updatedAt', 'updatedThreadId', 'updatedBy', 'f15', 'f14', 'f13', 'f12', 'f11', 'f10', 'f9', 'f8']
        });
        expect(page.budgetTruncated).toBe(true);
        // `hasMore: false` is TRUE here — this is the only record — while the truncation flag
        // still fires, because what was withheld was FIELDS of the delivered row, not rows.
        expect(page.page).toEqual({ offset: 0, limit: 20, hasMore: false, budgetTruncated: true, deliveryBudgetBytes: 32_768 });

        // (b) the same record through a SINGLE-ID read: `entry`, no page rows to trade, so the
        // echo ladder trims it. Still inside the cap, still naming what it withheld, and the
        // PAGE beside it keeps `hasMore: false` because no row was ever withheld.
        const single = await run(engine, 'records', { collection: 'monsters', ids: ['1'] }, 'reader');

        expect(deliveryBytes(single)).toBe(32_446);
        expect(deliveryBytes(single) <= RECORD_DELIVERY_CAP_BYTES).toBe(true);
        expect(Object.keys(single.entry as RecordEntry).sort()).toEqual(
            ['id', 'rev', 'f0', 'f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7'].sort()
        );
        expect(single.budgetTruncated).toBe(true);
        expect(single.fieldsWithheld).toEqual({
            '1': ['updatedAt', 'updatedThreadId', 'updatedBy', 'f15', 'f14', 'f13', 'f12', 'f11', 'f10', 'f9', 'f8']
        });
        expect(single.page).toEqual({ offset: 0, limit: 20, hasMore: false });

        // (c) the WRITE echo of that same record — the case F1's report called out for the
        // write path, where the body rides TWICE: the page row plus the singular `entry`.
        // The engine's own 64 KiB budget admits one such row and the echo, so what reaches
        // this clamp is ~96,700 bytes; what leaves measures 32,751.
        const added = await run(
            engine,
            'records',
            {
                collection: 'monsters',
                entries: [
                    Object.fromEntries(
                        Array.from({ length: 16 }, (_unused, index) => [`f${index}`, `${index}`.padEnd(4000, 'x')])
                    )
                ]
            },
            'author',
            'thread-1'
        );

        expect(deliveryBytes(added)).toBe(32_751);
        expect(deliveryBytes(added) <= RECORD_DELIVERY_CAP_BYTES).toBe(true);
        // LADDER ORDER, pinned by the shape of the answer: the echo — prose the caller just
        // wrote itself — collapses ALL the way to `{ id, rev }` (19 keys withheld), and only
        // the row that survives carries fields (8 of them, 11 keys withheld). The receipts,
        // `counts` and the store watermarks are never candidates, which is why the caller can
        // still address what it just wrote.
        expect(added.entry).toEqual({ id: '2', rev: 1 });
        expect(Object.keys(added.entries as never[]).length).toBe(1);
        expect(Object.keys((added.entries as RecordEntry[])[0]).sort()).toEqual(
            ['id', 'rev', 'f0', 'f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7'].sort()
        );
        expect(added.addedIds).toEqual(['2']);
        expect(added.fieldsWithheld).toEqual({
            '1': ['updatedAt', 'updatedThreadId', 'updatedBy', 'f15', 'f14', 'f13', 'f12', 'f11', 'f10', 'f9', 'f8'],
            '2': [
                'updatedAt',
                'updatedThreadId',
                'updatedBy',
                'f15',
                'f14',
                'f13',
                'f12',
                'f11',
                'f10',
                'f9',
                'f8',
                'f7',
                'f6',
                'f5',
                'f4',
                'f3',
                'f2',
                'f1',
                'f0'
            ]
        });
        // The cursor is the ENGINE's, untouched: the second row was already withheld by the
        // collection's 64 KiB budget, and the clamp reports that loss rather than overwriting
        // it with its own arithmetic.
        expect(added.page).toEqual({
            offset: 0,
            limit: 20,
            hasMore: true,
            nextOffset: 1,
            budgetTruncated: true,
            deliveryBudgetBytes: 32_768
        });
        expect(added.budgetTruncated).toBe(true);
        expect(added.deliveryBudgetBytes).toBe(32_768);
    });

    it('F7-4: the clamp spends the cheapest loss first — the change feed gives way before any page row', async () => {
        const engine = createRecordEngine();

        await run(engine, 'records', { define: { name: 'notes', fields: [{ key: 'q', type: 'text' }] } }, 'author');

        // 200 records, because `limit` tops out at 100 and only a 200-revision feed is large
        // enough to force a real choice between the feed and the page.
        for (let index = 0; index < 200; index += 1) {
            await run(engine, 'records', { collection: 'notes', entries: [{ q: `n${index}`.padEnd(600, 'y') }] }, 'author', 'thread-1');
        }

        // THE CONTROL: the same page WITHOUT a feed. The collection's own 64 KiB budget admits
        // 44 rows, and the clamp takes one more byte off than that is worth, stopping at 44 for
        // 32,730 payload bytes.
        const plain = await run(engine, 'records', { collection: 'notes', limit: 100 }, 'reader');

        expect(deliveryBytes(plain)).toBe(32_730);
        expect((plain.entries as RecordEntry[]).length).toBe(44);
        expect('changesHasMore' in plain).toBe(false);

        // THE SAME PAGE WITH THE FEED: 32,078 bytes, 43 rows, and a WHOLE 200-row feed
        // withheld. The feed cost more than the page row it bought back — the ladder spends the
        // loss a caller can recover from (`since`) before it spends page rows, which is the
        // same priority the byte budget uses (./records.ts `project`).
        const fed = await run(engine, 'records', { collection: 'notes', limit: 100, since: 0 }, 'reader');

        expect(deliveryBytes(fed)).toBe(32_078);
        expect(deliveryBytes(fed) <= RECORD_DELIVERY_CAP_BYTES).toBe(true);
        expect((fed.entries as RecordEntry[]).length).toBe(43);
        expect((fed.changes as RecordChange[])).toEqual([]);
        // The feed reports ITS OWN loss, and only its own: `changesHasMore` is "more events
        // exist past what this answer shows", which is exactly what a withheld feed means.
        expect(fed.changesHasMore).toBe(true);
        // `changesTruncated` is the RETENTION-FLOOR flag (./records.ts:999) — events gone
        // for good. The clamp withheld rows that are still in the window, so this stays false:
        // a reader that resumes from its own watermark loses nothing.
        expect(fed.changesTruncated).toBe(false);
        expect(fed.droppedEvents).toBe(0);
        // The PAGE half: it did lose rows (44 → 43), so the page says so and its cursor counts
        // the 43 that survived.
        expect(fed.page).toEqual({
            offset: 0,
            limit: 100,
            hasMore: true,
            nextOffset: 43,
            budgetTruncated: true,
            deliveryBudgetBytes: 32_768
        });
        expect(fed.budgetTruncated).toBe(true);
        expect(fed.deliveryBudgetBytes).toBe(32_768);
    });

    it('F7-4: a keyset walk across a clamped page resumes at the last DELIVERED id, not past it', async () => {
        // `nextAfterId` is the seam R2/T2.1 built so a caller can switch page orders without
        // losing records. A clamp that dropped rows and left the engine's cursor standing would
        // have resumed AFTER the withheld rows and skipped them — silent data loss wearing a
        // truthful-looking cursor.
        const engine = createRecordEngine();

        const chunk = 'x'.repeat(600);
        const seeded = await tasks(engine, { tasks: Array.from({ length: 20 }, () => ({ text: chunk.repeat(6) })) }, 'author', 'thread-1');

        expect((seeded.tasks as RecordEntry[]).length).toBe(8);

        const ids: string[] = (seeded.tasks as RecordEntry[]).map((entry) => entry.id);
        let afterId = '0';
        let guard = 0;

        for (;;) {
            const step = await tasks(engine, { afterId, limit: 20 }, 'author', 'thread-1');

            expect(deliveryBytes(step) <= RECORD_DELIVERY_CAP_BYTES).toBe(true);

            for (const entry of step.tasks as RecordEntry[]) if (!ids.includes(entry.id)) ids.push(entry.id);

            if ((step.page as Record<string, unknown>).hasMore !== true) break;

            const page = step.page as Record<string, string>;

            // The cursor is the MAXIMUM id actually on this page — not of the page the engine
            // had loaded before the clamp trimmed it.
            const delivered = (step.tasks as RecordEntry[]).map((entry) => Number(entry.id));

            expect(Number(page.nextAfterId)).toBe(Math.max(...delivered));
            afterId = page.nextAfterId;
            guard += 1;

            if (guard > 20) break;
        }

        // The walk saw all 20, in id order, and terminated.
        expect(ids.sort((left, right) => Number(left) - Number(right))).toEqual(
            Array.from({ length: 20 }, (_unused, index) => String(index + 1))
        );
    });

    it('F7-4: an answer that fits the cap is byte-exact — the clamp never adds a marker to one', async () => {
        // The additive contract: `deliveryBudgetBytes` and `fieldsWithheld` appear ONLY on a
        // clamped answer. Every existing whole-object `page` assertion in these suites depends
        // on this, and so does a caller that diffs answers between turns.
        const engine = createRecordEngine();

        await addTasks(engine, 3);

        const read = await tasks(engine, {}, 'author', 'thread-1');

        expect(deliveryBytes(read) <= RECORD_DELIVERY_CAP_BYTES).toBe(true);
        expect('deliveryBudgetBytes' in (read.page as Record<string, unknown>)).toBe(false);
        expect('deliveryBudgetBytes' in read).toBe(false);
        expect('fieldsWithheld' in read).toBe(false);
        expect('budgetTruncated' in read).toBe(false);
        expect(read.page).toEqual({ offset: 0, limit: 20, hasMore: false });
    });

    // F1-6 (2026-11-25) — THE RELATION, pinned by number instead of by prose. The comment on
    // `RECORD_RESPONSE_BUDGET_BYTES` has claimed since the F13 pass that the page budget stays
    // under `MODEL_TOOL_RESULT_BUDGET_BYTES`, and the constant sat at 64 KiB against a
    // 32,768-byte cap, so the claim was false — and silently so, because a JSON tool result
    // past the cap is DISCARDED, not cut (./result-budget.ts:557-578): the caller loses the
    // page AND the `page.nextOffset` it would have paged with. Pinned in the style of
    // ./knowledge.test.ts:262, which pins the same relation for the sibling engine.
    // F1-6 (2026-11-25) pinned the relation `page budget < delivery cap` by NUMBER, after the
    // comment on `RECORD_RESPONSE_BUDGET_BYTES` had claimed it for a pass while the constant sat
    // at 64 KiB against a 32,768-byte cap — a false claim, and silently so, because a JSON tool
    // result past the cap is DISCARDED, not cut (./result-budget.ts:557-578), so the caller loses
    // the page AND the `page.nextOffset` it would have paged with. F1 fixed that by narrowing the
    // budget to 24,576; F7-4 fixes the same hazard at the delivery seam and restores the wider
    // range, so the relation the pin asserts is now the OTHER one — the configured budget sits
    // above the cap on purpose, and `clampToDeliveryCap` is what guarantees the delivered answer
    // sits under it. Pinned in the style of ./knowledge.test.ts:262, which pins the sibling
    // engine's relation.
    it('F7-4: every budget and the cap it is clamped to, pinned by number', () => {
        expect(MODEL_TOOL_RESULT_BUDGET_BYTES).toBe(32_768);
        expect(RECORD_DELIVERY_CAP_BYTES).toBe(MODEL_TOOL_RESULT_BUDGET_BYTES);
        expect(RECORD_RESPONSE_BUDGET_BYTES).toBe(65_536);
        expect(RECORD_RESPONSE_BUDGET_BYTES > RECORD_DELIVERY_CAP_BYTES).toBe(true);

        // The four built-ins are the collections that actually flood a session, and each one
        // hardcoded its budget independently of the engine default — which is why F1 moving the
        // constant alone changed them and why F7-4 restores them verbatim rather than scaling
        // them: the clamp, not the number, is the guarantee.
        expect([
            TASKS_COLLECTION.responseBudgetBytes,
            CHAPTERS_COLLECTION.responseBudgetBytes,
            PROFILES_COLLECTION.responseBudgetBytes,
            LOCATIONS_COLLECTION.responseBudgetBytes
        ]).toEqual([65_536, 65_536, 65_536, 65_536]);
    });

    // M2 — the field options were read type-blind: `maxItems` on an `enum` or `values` on an
    // `integer` was accepted, stored, and then never applied, so the cap the model saw in
    // `describe` was a lie. `readFieldDefinition` refuses each option off-type
    // (src/engine/core/records.ts, FIELD_OPTION_TYPES / refuseInapplicableOption), the same
    // way it already refused `getOnly` and `sortable` off-type.
    it('M2: a field option declared on a type that cannot honour it is refused by name', async () => {
        const engine = createRecordEngine();

        const refused = async (fields: unknown[], name: string) =>
            expectCode(
                run(engine, 'records', { define: { name, fields } }),
                RECORD_ERROR_CODES.definitionInvalid
            );

        expect((await refused([{ key: 'flag', type: 'boolean', maxLength: 4 }], 'm2a')).message).toBe(
            'definition-invalid: records "define".fields[0].maxLength is only valid on a text or strings field.'
        );
        expect((await refused([{ key: 'pick', type: 'enum', values: ['a'], maxItems: 2 }], 'm2b')).message).toBe(
            'definition-invalid: records "define".fields[0].maxItems is only valid on a strings field.'
        );
        expect((await refused([{ key: 'list', type: 'strings', max: 5 }], 'm2c')).message).toBe(
            'definition-invalid: records "define".fields[0].max is only valid on an integer field.'
        );
        expect((await refused([{ key: 'level', type: 'integer', values: [1, 2] }], 'm2d')).message).toBe(
            'definition-invalid: records "define".fields[0].values is only valid on an enum field.'
        );

        // The two options that ARE applicable stay accepted — the refusal is per option,
        // not a blanket ban on declaring caps.
        const legal = await run(
            engine,
            'records',
            {
                define: {
                    name: 'm2_legal',
                    fields: [
                        { key: 'pick', type: 'enum', values: ['a', 'b'] },
                        { key: 'list', type: 'strings', maxLength: 4, maxItems: 2 }
                    ]
                }
            }
        );
        expect((legal.definition as { name: string }).name).toBe('m2_legal');
    });

    // M4 — `sortable` marks THE sort key, and a second one used to be stored silently, which
    // made `describe` report two sort keys for a collection that sorts by one.
    it('M4: a second `sortable` field is refused and names the one that already has it', async () => {
        const engine = createRecordEngine();

        const failure = await expectCode(
            run(engine, 'records', {
                define: {
                    name: 'm4_two',
                    fields: [
                        { key: 'a', type: 'integer', sortable: true },
                        { key: 'b', type: 'integer', sortable: true }
                    ]
                }
            }),
            RECORD_ERROR_CODES.definitionInvalid
        );

        expect(failure.message).toBe(
            `definition-invalid: records "define".fields[1].sortable is only valid on the collection's one sort key; "a" (fields[0]) is already the sortable field.`
        );

        const one = await run(engine, 'records', {
            define: { name: 'm4_one', fields: [{ key: 'a', type: 'integer', sortable: true }] }
        });
        expect((one.definition as { name: string }).name).toBe('m4_one');
    });

    // M3 — a `strings` value over `maxItems` was silently truncated, so the model wrote five
    // tags, saw a green result, and read back three. The value still trims and de-duplicates
    // quietly (it always has), but the count that no longer fits is REFUSED, and the count
    // that fits is reported in `droppedEntries` (src/engine/core/records.ts:3623) — charged
    // only by a write that really stored something.
    it('M3: array entries trimmed away are counted, and entries beyond the cap are refused', async () => {
        const engine = createRecordEngine();

        await run(engine, 'records', {
            define: {
                name: 'tag10',
                fields: [{ key: 'tags', type: 'strings', maxItems: 3, maxLength: 8 }]
            }
        });

        const added = await run(
            engine,
            'records',
            { collection: 'tag10', entries: [{ tags: ['x', 'x', '  x  ', 'yy', 'zz'] }] },
            'author'
        );

        // 5 sent, 3 stored: the duplicate and the whitespace-collapsed duplicate are the two
        // the ledger names. The write is still a success — the ledger is the disclosure.
        expect((added.entry as RecordEntry).tags).toEqual(['x', 'yy', 'zz']);
        expect(added.addedIds).toEqual(['1']);
        expect(added.droppedEntries).toEqual({ tags: 2 });

        const patched = await run(
            engine,
            'records',
            { collection: 'tag10', entries: [{ id: '1', tags: ['a', 'a', 'b'] }], expects: [{ id: '1', rev: 1 }] },
            'author'
        );
        expect(patched.changedIds).toEqual(['1']);
        expect(patched.droppedEntries).toEqual({ tags: 1 });

        // A patch that stores nothing contributes nothing to the ledger — an untouched
        // record cannot have dropped an entry.
        const noop = await run(
            engine,
            'records',
            { collection: 'tag10', entries: [{ id: '1', tags: ['a', 'a', 'b'] }], expects: [{ id: '1', rev: 2 }] },
            'author'
        );
        expect(noop.noopIds).toEqual(['1']);
        expect('droppedEntries' in noop).toBe(false);

        // A removal carries no values at all, so it never grows the ledger either.
        const removed = await run(
            engine,
            'records',
            { collection: 'tag10', remove: ['1'], expects: [{ id: '1', rev: 2 }] },
            'author'
        );
        expect('droppedEntries' in removed).toBe(false);

        // Beyond the cap the answer is a refusal, and its wording separates the two counts so
        // the caller can tell "you sent too many" from "you sent enough distinct ones".
        const overPlain = await expectCode(
            run(engine, 'records', { collection: 'tag10', entries: [{ tags: ['a', 'b', 'c', 'd', 'e'] }] }, 'author'),
            RECORD_ERROR_CODES.fieldTooManyItems
        );
        expect(overPlain.message).toBe(
            'field-too-many-items: tag10 "tags" has 5 entries; the limit is 3.'
        );

        const overTrimmed = await expectCode(
            run(
                engine,
                'records',
                { collection: 'tag10', entries: [{ tags: ['q', 'q', 'w', 'e', 'r'] }] },
                'author'
            ),
            RECORD_ERROR_CODES.fieldTooManyItems
        );
        expect(overTrimmed.message).toBe(
            'field-too-many-items: tag10 "tags" has 4 entries after trimming and de-duplication (5 sent); the limit is 3.'
        );
    });

    // M5 — `max` on an `integer` field was declared, echoed by `describe`, and never
    // enforced: 99 landed in a field capped at 10.
    it('M5: an integer outside its declared magnitude is refused with the value it sent', async () => {
        const engine = createRecordEngine();

        await run(engine, 'records', {
            define: { name: 'num10', fields: [{ key: 'n', type: 'integer', max: 10 }] }
        });

        const failure = await expectCode(
            run(engine, 'records', { collection: 'num10', entries: [{ n: 99 }] }, 'author'),
            RECORD_ERROR_CODES.fieldOutOfRange
        );

        expect(failure.message).toBe('field-out-of-range: num10 "n" is 99; its magnitude limit is 10.');

        const inside = await run(engine, 'records', { collection: 'num10', entries: [{ n: 10 }] }, 'author');
        expect((inside.entry as RecordEntry).n).toBe(10);
    });

    // M7 — one id repeated in `ids` used to be read N times, and an id that appeared in
    // `ids` twice was also free to collide with `expects`. `ids` de-duplicates first, so
    // `['1','1','1']` is a one-record read and answers through `entry`.
    it('M7: repeated ids collapse into one lookup, and a read that resolves to one record answers with `entry`', async () => {
        const engine = createRecordEngine();

        const seeded = await run(
            engine,
            'records',
            { collection: 'tasks', entries: [{ text: 'one' }, { text: 'two' }] },
            'author'
        );
        const ids = seeded.addedIds as string[];

        const dupes = await run(engine, 'records', { collection: 'tasks', ids: [ids[0], ids[0], ids[0]] }, 'author');

        expect(dupes.entry).toBeDefined();
        expect((dupes.entry as RecordEntry).id).toBe(ids[0]);
        expect(dupes.entries).toBeUndefined();
        // The page describes the ONE record the deduped list resolved to, so `hasMore` is
        // honestly false — the walk is over, not truncated.
        expect(dupes.page).toEqual({ offset: 0, limit: 20, hasMore: false });
    });

    // M8 — `mergeDisjoint` was accepted by any call shape, including the three that have no
    // patch to merge. Accepting it there meant a caller could believe it had opted into a
    // merge it never got.
    it('M8: `mergeDisjoint` beside a call with no patch is refused, and changes nothing', async () => {
        const engine = createRecordEngine();

        await tasks(engine, { tasks: [{ text: 'a' }] }, 'author');

        const refusal =
            'invalid-input: tasks "mergeDisjoint" applies to a patch whose record changed under it; this call sends no patch, so there is nothing for it to merge.';

        // The flag is refused on all three shapes at once: a read, an addition, and a
        // removal. Each answer is the same bytes, because each is the same mistake.
        for (const parameters of [
            { ids: ['1'], mergeDisjoint: true },
            { tasks: [{ text: 'b' }], mergeDisjoint: true },
            { remove: ['1'], expects: [{ id: '1', rev: 1 }], mergeDisjoint: true }
        ]) {
            const failure = await expectCode(
                tasks(engine, parameters, 'author'),
                RECORD_ERROR_CODES.invalidInput
            );
            expect(failure.message).toBe(refusal);
        }

        // A refused call is a call that never happened.
        expect((await tasks(engine, {})).counts).toEqual({ total: 1, completed: 0, pending: 1 });
    });

    // M9 — a token AHEAD of the store (rev 99 against a record at rev 1, the shape a stale
    // client cache or a botched retry produces) took the ordinary stale branch and told the
    // caller the record "changed since revision 99" — the opposite of the truth, plus advice
    // to retry with a rev it had just been given.
    it('M9: a token ahead of the store says nothing has moved, and the behind wording is untouched', async () => {
        const engine = createRecordEngine();

        await tasks(engine, { tasks: [{ text: 'a' }] }, 'author');
        const read = await tasks(engine, { ids: ['1'] }, 'author');
        const current = read.entry as RecordEntry;

        const ahead = await expectCode(
            tasks(engine, { tasks: [{ id: '1', text: 'b' }], expects: [{ id: '1', rev: 99 }] }, 'author'),
            RECORD_ERROR_CODES.staleRecord
        );

        // Exact bytes: the record's revision, why the token cannot be stale, and the token
        // the retry actually needs — never a promise that something changed.
        expect(ahead.message).toBe(
            `stale-record: tasks "1" is at revision 1 — revision 99 has not been reached, so nothing has changed since you read it (last edited by "author" at ${current.updatedAt}); retry with "expects" [{ id: "1", rev: 1 }]. current: ${JSON.stringify(current)}`
        );
        expect(ahead.message).not.toContain('changed fields');
        expect(ahead.message).not.toContain('mergeDisjoint');

        // The BEHIND branch — the one agents hit constantly — is byte-identical to the
        // sentence `harness.task.test.ts` pins verbatim.
        await tasks(engine, { tasks: [{ id: '1', text: 'b' }], expects: [{ id: '1', rev: 1 }] }, 'editor');
        const moved = await tasks(engine, { ids: ['1'] }, 'author');

        const behind = await expectCode(
            tasks(engine, { tasks: [{ id: '1', text: 'c' }], expects: [{ id: '1', rev: 1 }] }, 'author'),
            RECORD_ERROR_CODES.staleRecord
        );
        expect(behind.message).toBe(
            `stale-record: tasks "1" changed since revision 1 (now 2, last edited by "editor" at ${(moved.entry as RecordEntry).updatedAt}); changed fields: text; retry with "expects" [{ id: "1", rev: 2 }] or pass "mergeDisjoint": true. current: ${JSON.stringify(moved.entry)}`
        );
    });

    // M10 — the store-full advice: reviewed and found already correct (it counts the batch
    // and nets it against the cap), so this is a pin, not a fix. What the review DID find in
    // the same call shape is that a mixed batch at a tiny budget keeps every id list whole
    // while its echo is cut — which is what makes a cheap write confirmable at all.
    it('M10: the capacity refusal counts the batch, and a cut echo still names every id', async () => {
        const engine = createRecordEngine();

        await run(engine, 'records', {
            define: {
                name: 'tiny10',
                fields: [{ key: 'note', type: 'text' }],
                maxRecords: 5,
                responseBudgetBytes: 1024
            }
        });

        const batch = await run(
            engine,
            'records',
            {
                collection: 'tiny10',
                entries: Array.from({ length: 4 }, () => ({ note: 'q'.repeat(1200) }))
            },
            'author',
            'thread-1'
        );

        // 4 rows of 1,200 characters against 1,024 bytes: one body survives, all four ids
        // are named, and nothing about the write is a mystery to the caller.
        expect(batch.addedIds).toEqual(['1', '2', '3', '4']);
        expect(batch.entry).toBeUndefined();
        expect((batch.entries as RecordEntry[]).length).toBe(1);
        expect(batch.budgetTruncated).toBe(true);
        expect(batch.page).toEqual({
            offset: 0,
            limit: 20,
            hasMore: true,
            budgetTruncated: true,
            nextOffset: 1
        });
        expect(wireBytes(batch)).toBe(1524);

        const full = await expectCode(
            run(engine, 'records', { collection: 'tiny10', entries: [{ note: 'z' }, { note: 'z' }] }, 'author'),
            RECORD_ERROR_CODES.storeFull
        );

        // Already-correct wording, pinned: the count is the batch total (4 stored + 2 sent),
        // so the advice matches the call the caller actually made.
        expect(full.message).toBe('store-full: tiny10 would hold 6 records; the maximum is 5. Remove one before adding.');
        expect((await run(engine, 'records', { collection: 'tiny10' })).counts).toEqual({ total: 4 });
    });

    // M11 — the cap is enforced on `.length`, i.e. UTF-16 code units, while the message said
    // "characters". The engine keeps counting code units (it is the number the cap is
    // declared in); the message now says what it counted.
    it('M11: a length refusal says the count is UTF-16 code units, on text and on `strings` entries', async () => {
        const engine = createRecordEngine();

        await run(engine, 'records', {
            define: {
                name: 'many12',
                fields: [{ key: 'alpha', type: 'text' }, { key: 'tags', type: 'strings', maxLength: 4 }]
            }
        });

        // '🎬🎬🎬' is 3 visible characters and 6 code units, and 6 is the number that tripped
        // a cap of 4 — the message names the unit so the caller can count the same way.
        const entry = await expectCode(
            run(engine, 'records', { collection: 'many12', entries: [{ alpha: 'x', tags: ['ab', '🎬🎬🎬'] }] }, 'author'),
            RECORD_ERROR_CODES.fieldTooLong
        );
        expect(entry.message).toBe(
            'field-too-long: many12 "tags" entry 2 is 6 characters, counted as UTF-16 code units; the limit is 4.'
        );
    });

    // M12 — the change feed is an EVENT envelope: it names which fields moved so a caller
    // can PROVE a concurrent edit is disjoint, and it carries no values. Reviewed and found
    // correct; pinned so a future "helpful" value in the event row is caught, plus the
    // canonical field order an update reports.
    it('M12: a feed row names the fields an update changed, in declaration order, and carries no values', async () => {
        const engine = createRecordEngine();

        // Declared out of alphabetical order on purpose: the update row must report the
        // collection's CANONICAL order (zeta, alpha, tags, mid), not the caller's key order.
        await run(engine, 'records', {
            define: {
                name: 'feed12',
                fields: [
                    { key: 'zeta', type: 'text' },
                    { key: 'alpha', type: 'text' },
                    { key: 'tags', type: 'strings', maxItems: 3, maxLength: 4 },
                    { key: 'mid', type: 'text' }
                ]
            }
        });

        await run(
            engine,
            'records',
            { collection: 'feed12', entries: [{ alpha: 'first', zeta: 'z1', tags: ['a', 'b'], mid: 'm' }] },
            'author',
            'thread-1'
        );
        await run(
            engine,
            'records',
            { collection: 'feed12', entries: [{ id: '1', mid: 'm2', alpha: 'second' }], expects: [{ id: '1', rev: 1 }] },
            'author',
            'thread-1'
        );
        await run(
            engine,
            'records',
            { collection: 'feed12', remove: ['1'], expects: [{ id: '1', rev: 2 }] },
            'author',
            'thread-1'
        );

        const feed = await run(engine, 'records', { collection: 'feed12', since: 0 }, 'reader');
        const changes = feed.changes as RecordChange[];

        expect(changes.map((change) => change.op)).toEqual(['add', 'update', 'remove']);
        expect(changes[1].fields).toEqual(['alpha', 'mid']);
        // `add` and `remove` name no fields: an addition changed everything and a removal
        // changed the record's existence, so a field list would claim precision it lacks.
        expect('fields' in changes[0]).toBe(false);
        expect('fields' in changes[2]).toBe(false);
        // The whole window is the event envelope — these are ALL the keys any row may carry,
        // which is the assertion that keeps a value from ever riding along.
        const keys = new Set(changes.flatMap((change) => Object.keys(change)));
        expect([...keys].sort()).toEqual(['at', 'by', 'fields', 'id', 'itemRev', 'op', 'rev', 'threadId']);
        expect(JSON.stringify(changes)).not.toContain('second');
    });

    // R-0012 follow-up — the restore softening. M2's and M4's refusals are right at DEFINE
    // time, but a live session can hold a snapshot written before them (`rvxrev_*` fixtures,
    // probe collections, every pre-fix `define`), and bricking that session's restore over
    // an option that was never enforced costs more than the misreport the refusal fixes. So
    // a RESTORE strips the never-enforced options instead of failing, and it provably costs
    // nothing: `orderedFor`/`project` take the FIRST `sortable`, and no code path ever read
    // an off-type `maxLength`/`maxItems`/`max`/`values`, so the stripped keys are the keys
    // the engine already ignored. Pre-existing off-type refusals (`getOnly`, `sortable`,
    // `count: true`) are NOT part of this channel and still refuse a restore byte-identically.
    it('R-0012: a snapshot carrying inert field options restores with them stripped, and `define` stays strict', async () => {
        const writer = createRecordEngine();

        // A definition that satisfies the strict reader on purpose: the inert options are
        // added to the PERSISTED copy afterwards, which is exactly what a pre-fix snapshot
        // looks like on disk.
        await run(
            writer,
            'records',
            {
                define: {
                    name: 'legacy',
                    fields: [
                        { key: 'title', type: 'text', maxLength: 20 },
                        { key: 'flag', type: 'boolean' },
                        { key: 'pick', type: 'enum', values: ['x', 'y'] },
                        { key: 'a', type: 'integer', sortable: true },
                        { key: 'b', type: 'integer' }
                    ],
                    maxRecords: 10
                }
            },
            'author'
        );

        for (const [a, b] of [[3, 1], [1, 2], [2, 3], [4, 4]] as [number, number][]) {
            await run(
                writer,
                'records',
                { collection: 'legacy', entries: [{ title: `t${a}`, flag: a % 2 === 0, pick: 'x', a, b }] },
                'author',
                'thread-1'
            );
        }

        // The page order the second sort key never got to influence, captured pre-restore.
        expect(await walkLegacy(writer)).toEqual(['2:1:2', '3:2:3', '1:3:1', '4:4:4']);

        const state = writer.snapshot() as unknown as {
            collections: { legacy: { definition: { fields: Record<string, unknown>[] } } };
        };
        const stored = state.collections.legacy.definition.fields;

        stored[1].maxLength = 4; // boolean -> never enforced
        stored[2].maxItems = 2; // enum -> never enforced
        stored[3].max = 9; // integer -> APPLICABLE, must survive
        stored[4].values = ['q']; // integer -> never enforced
        stored[4].sortable = true; // the second sort key -> never enforced

        // The restore is a void mutation, so the proof that it did not throw is that the
        // line below is reached at all.
        const reader = createRecordEngine();

        reader.restore(state as unknown as never);

        const described = await run(reader, 'records', { collection: 'legacy', describe: true }, 'reader');

        // Stripped, in the engine's own key order, with the APPLICABLE cap kept: an
        // applicable-but-unusual `max` on the sort key is data, not debris.
        expect(described.definition).toEqual({
            name: 'legacy',
            fields: [
                { key: 'title', type: 'text', maxLength: 20 },
                { key: 'flag', type: 'boolean' },
                { key: 'pick', type: 'enum', values: ['x', 'y'] },
                { key: 'a', type: 'integer', max: 9, sortable: true },
                { key: 'b', type: 'integer' }
            ],
            maxRecords: 10,
            // The budget this collection was defined with, which F7-4 (2026-11-25) restored
            // to the 65,536 engine default (F1-6 had moved the default to 24,576; the
            // 32,768-byte delivery cap is enforced at serve time, not by this number).
            responseBudgetBytes: 65_536
        });
        // `toEqual` reads an absent key and an `undefined` key alike, so the absence is
        // asserted directly: the stripped options are gone from the live definition, not
        // blanked in it.
        expect('maxLength' in (described.definition as { fields: Record<string, unknown>[] }).fields[1]).toBe(false);
        expect('sortable' in (described.definition as { fields: Record<string, unknown>[] }).fields[4]).toBe(false);
        expect(described.counts).toEqual({ total: 4 });

        // THE COST OF THE STRIP IS ZERO: the same walk the un-restored store produced, in the
        // same order, records and revisions intact.
        expect(await walkLegacy(reader)).toEqual(['2:1:2', '3:2:3', '1:3:1', '4:4:4']);

        // Idempotent — the re-snapshot is already clean, so a second restore mutates nothing.
        const again = reader.snapshot() as unknown as {
            collections: { legacy: { definition: { fields: Record<string, unknown>[] } } };
        };

        expect(again.collections.legacy.definition).toEqual(described.definition);

        const third = createRecordEngine();

        third.restore(again as unknown as never);
        expect((await run(third, 'records', { collection: 'legacy', describe: true }, 'reader')).definition).toEqual(
            described.definition
        );

        // Define-time strictness is untouched: the same shapes are still refused, with the
        // same bytes this section pinned.
        const strictOption = await expectCode(
            run(writer, 'records', { define: { name: 'fresh1', fields: [{ key: 'f', type: 'boolean', maxLength: 4 }] } }),
            RECORD_ERROR_CODES.definitionInvalid
        );

        expect(strictOption.message).toBe(
            'definition-invalid: records "define".fields[0].maxLength is only valid on a text or strings field.'
        );

        const strictSort = await expectCode(
            run(writer, 'records', {
                define: {
                    name: 'fresh2',
                    fields: [
                        { key: 'p', type: 'integer', sortable: true },
                        { key: 'q', type: 'integer', sortable: true }
                    ]
                }
            }),
            RECORD_ERROR_CODES.definitionInvalid
        );

        expect(strictSort.message).toBe(
            `definition-invalid: records "define".fields[1].sortable is only valid on the collection's one sort key; "p" (fields[0]) is already the sortable field.`
        );

        // And the softening is bounded: `getOnly` on a boolean was refused by a restore
        // BEFORE this change, and it still is, with the same sentence.
        const legacySnapshot = writer.snapshot() as unknown as {
            collections: { legacy: { definition: { fields: Record<string, unknown>[] } } };
        };

        legacySnapshot.collections.legacy.definition.fields[1].getOnly = true;

        let refused = '';

        try {
            createRecordEngine().restore(legacySnapshot as unknown as never);
        } catch (error) {
            refused = (error as { message: string }).message;
        }

        expect(refused).toBe(
            'definition-invalid: records state.collections.legacy.definition.fields[1].getOnly is only valid on a text or strings field.'
        );
    });
});

// R1 — an optional boolean is THREE-STATE (absent, explicit false, explicit true), and the
// two consumers of that value disagree when the field may be absent:
//   - a `count: { key, complement }` facet counts only stored `true`, so `complement` is
//     `total - trueCount` and includes absent values exactly like explicit false;
//   - `where` is STRICT equality, so absent never matches and `where: { flag: false }`
//     selects only an explicitly stored false.
// `default: false` (tasks' `completed`) is what makes the facet and the false filter agree,
// and the defaulted control below pins that difference so the docs cannot describe it as a
// two-state field without contradicting this test.
describe('records engine — optional boolean facets and equality filters are three-state (R1)', () => {
    it('counts absent values in the complement and filters only explicitly stored booleans', async () => {
        const engine = createRecordEngine();

        await run(
            engine,
            'records',
            {
                define: {
                    name: 'flags',
                    fields: [{ key: 'flag', type: 'boolean', count: { key: 'yes', complement: 'no' } }]
                }
            },
            'author'
        );

        // Two absent and one explicit false: `yes` counts stored true only, and `no` is
        // total - yes, so all three land in the complement even though only one stored false.
        const first = await run(
            engine,
            'records',
            { collection: 'flags', entries: [{}, {}, { flag: false }] },
            'author'
        );

        expect(first.counts).toEqual({ total: 3, yes: 0, no: 3 });

        const firstEntries = first.entries as RecordEntry[];

        // Absence is a DIFFERENT stored shape from false: the two absent rows have no
        // `flag` key at all, while the explicit false row carries `flag: false`.
        expect(firstEntries.map((entry) => 'flag' in entry)).toEqual([false, false, true]);
        expect(firstEntries[2].flag).toBe(false);

        // Later true: the facet separates the one stored true from the three in the
        // complement (two absent + one explicit false).
        const later = await run(engine, 'records', { collection: 'flags', entries: [{ flag: true }] }, 'author');

        expect(later.counts).toEqual({ total: 4, yes: 1, no: 3 });

        // Strict equality: false matches the explicit false row only, not the absent ones.
        const explicitFalse = await run(engine, 'records', { collection: 'flags', where: { flag: false } }, 'author');

        expect(explicitFalse.counts).toEqual({ total: 1, yes: 0, no: 1 });
        expect((explicitFalse.entries as RecordEntry[]).map((entry) => entry.id)).toEqual(['3']);

        const explicitTrue = await run(engine, 'records', { collection: 'flags', where: { flag: true } }, 'author');

        expect(explicitTrue.counts).toEqual({ total: 1, yes: 1, no: 0 });
        expect((explicitTrue.entries as RecordEntry[]).map((entry) => entry.id)).toEqual(['4']);

        // `null` is not an equality term for a boolean (and the wire schema refuses it too):
        // a nullable database predicate is not the engine's contract.
        const nullTerm = await expectCode(
            run(engine, 'records', { collection: 'flags', where: { flag: null } }, 'author'),
            RECORD_ERROR_CODES.invalidInput
        );

        expect(nullTerm.message).toBe(
            'invalid-input: flags "where.flag" must be a boolean to filter a boolean field; got null.'
        );
    });

    it('a `default: false` boolean keeps the facet and the false filter in agreement', async () => {
        const engine = createRecordEngine();

        await run(
            engine,
            'records',
            {
                define: {
                    name: 'checks',
                    fields: [
                        { key: 'done', type: 'boolean', default: false, count: { key: 'done', complement: 'open' } }
                    ]
                }
            },
            'author'
        );

        // The ADD omits `done`, but the declared default MATERIALIZES false, so the field is
        // never absent and the facet/filter pair describes the same two-state set.
        const added = await run(engine, 'records', { collection: 'checks', entries: [{}, {}] }, 'author');

        expect(added.counts).toEqual({ total: 2, done: 0, open: 2 });

        const open = await run(engine, 'records', { collection: 'checks', where: { done: false } }, 'author');

        expect(open.counts).toEqual({ total: 2, done: 0, open: 2 });
        expect((open.entries as RecordEntry[]).map((entry) => entry.id)).toEqual(['1', '2']);
        // Both rows carry the materialized false, rather than an absent key.
        expect((open.entries as RecordEntry[]).map((entry) => entry.done)).toEqual([false, false]);
    });
});

// R2 — `afterId` beside a NON-MUTATING, non-empty `ids` lookup would be inert: `readIds`
// replaces the projected page with exactly the named records (one -> `entry`, several ->
// `entries`), so the cursor never shapes the answer. It is refused instead of silently
// ignored, while the two boundaries that still give the cursor meaning are preserved:
// `ids: []` is an ordinary keyset page and a MUTATING call still projects a page.
describe('records engine — `ids` + `afterId` is refused only where the cursor would be inert (R2)', () => {
    it('refuses a single- and multi-id non-mutating read on `tasks`', async () => {
        const engine = createRecordEngine();

        await addTasks(engine, 3);

        const single = await expectCode(
            tasks(engine, { ids: ['1'], afterId: '0' }, 'author'),
            RECORD_ERROR_CODES.invalidInput
        );

        expect(single.message).toBe(
            'invalid-input: tasks "ids" and "afterId" cannot be combined: "ids" answers with the records it names, so the cursor would be ignored.'
        );

        const several = await expectCode(
            tasks(engine, { ids: ['1', '3'], afterId: '0' }, 'author'),
            RECORD_ERROR_CODES.invalidInput
        );

        expect(several.message).toBe(
            'invalid-input: tasks "ids" and "afterId" cannot be combined: "ids" answers with the records it names, so the cursor would be ignored.'
        );
    });

    it('refuses a single- and multi-id non-mutating read on `records`, labelled by the collection', async () => {
        const engine = createRecordEngine();

        await run(
            engine,
            'records',
            { define: { name: 'notes', fields: [{ key: 'body', type: 'text' }] } },
            'author'
        );

        for (const body of ['one', 'two']) {
            await run(engine, 'records', { collection: 'notes', entries: [{ body }] }, 'author');
        }

        const single = await expectCode(
            run(engine, 'records', { collection: 'notes', ids: ['1'], afterId: '0' }, 'author'),
            RECORD_ERROR_CODES.invalidInput
        );

        expect(single.message).toBe(
            'invalid-input: notes "ids" and "afterId" cannot be combined: "ids" answers with the records it names, so the cursor would be ignored.'
        );

        const several = await expectCode(
            run(engine, 'records', { collection: 'notes', ids: ['1', '2'], afterId: '0' }, 'author'),
            RECORD_ERROR_CODES.invalidInput
        );

        expect(several.message).toBe(
            'invalid-input: notes "ids" and "afterId" cannot be combined: "ids" answers with the records it names, so the cursor would be ignored.'
        );
    });

    it('keeps `afterId` alone and `ids` alone working through `tasks`', async () => {
        const engine = createRecordEngine();

        await addTasks(engine, 3);

        const keyset = await tasks(engine, { afterId: '1', limit: 2 }, 'author');

        expect((keyset.tasks as RecordEntry[]).map((task) => task.id)).toEqual(['2', '3']);
        expect(keyset.page).toEqual({ offset: 1, limit: 2, hasMore: false, afterId: '1' });

        const single = await tasks(engine, { ids: ['1'] }, 'author');

        expect((single.entry as RecordEntry).id).toBe('1');
        expect(single.page).toEqual({ offset: 0, limit: 20, hasMore: false });

        const several = await tasks(engine, { ids: ['1', '3'] }, 'author');

        expect((several.tasks as RecordEntry[]).map((task) => task.id)).toEqual(['1', '3']);
    });

    it('keeps `ids: []` as an ordinary keyset page and a mutation beside `afterId` as a page', async () => {
        const engine = createRecordEngine();

        await addTasks(engine, 3);

        // An empty lookup is not an answer of named records, so `afterId` is not inert.
        const emptyIds = await tasks(engine, { ids: [], afterId: '1', limit: 2 }, 'author');

        expect((emptyIds.tasks as RecordEntry[]).map((task) => task.id)).toEqual(['2', '3']);
        expect(emptyIds.page).toEqual({ offset: 1, limit: 2, hasMore: false, afterId: '1' });

        // A mutating call still answers with the projected page; the cursor shapes that page
        // while `entry` echoes the record the patch changed.
        const mutated = await tasks(
            engine,
            {
                tasks: [{ id: '1', completed: true }],
                expects: [{ id: '1', rev: 1 }],
                afterId: '1',
                limit: 1
            },
            'author'
        );

        expect((mutated.tasks as RecordEntry[]).map((task) => task.id)).toEqual(['2']);
        expect(mutated.page).toEqual({ offset: 1, limit: 1, hasMore: true, afterId: '1', nextAfterId: '2' });
        expect((mutated.entry as RecordEntry).id).toBe('1');
        expect((mutated.entry as RecordEntry).completed).toBe(true);
    });

    it('keeps the same compatibility boundaries on `records`', async () => {
        const engine = createRecordEngine();

        await run(
            engine,
            'records',
            { define: { name: 'notes', fields: [{ key: 'body', type: 'text' }] } },
            'author'
        );

        for (const body of ['one', 'two', 'three']) {
            await run(engine, 'records', { collection: 'notes', entries: [{ body }] }, 'author');
        }

        const emptyIds = await run(
            engine,
            'records',
            { collection: 'notes', ids: [], afterId: '1', limit: 2 },
            'author'
        );

        expect((emptyIds.entries as RecordEntry[]).map((entry) => entry.id)).toEqual(['2', '3']);
        expect(emptyIds.page).toEqual({ offset: 1, limit: 2, hasMore: false, afterId: '1' });

        const mutated = await run(
            engine,
            'records',
            {
                collection: 'notes',
                entries: [{ id: '1', body: 'renamed' }],
                expects: [{ id: '1', rev: 1 }],
                afterId: '1',
                limit: 1
            },
            'author'
        );

        expect((mutated.entries as RecordEntry[]).map((entry) => entry.id)).toEqual(['2']);
        expect(mutated.page).toEqual({ offset: 1, limit: 1, hasMore: true, afterId: '1', nextAfterId: '2' });
        expect((mutated.entry as RecordEntry).id).toBe('1');
        expect((mutated.entry as RecordEntry).body).toBe('renamed');
    });
});

// ---------------------------------------------------------------------------
// R1 (D1) — A COLLECTION NAME IS NOT AN ENGLISH NOUN.
//
// `recordLabel` answered with `definition.name` for a `define`d collection, so every
// message built from it read as a typo: `notes has no notes with id "9"`, `add a notes`,
// `would hold 5 notes`, `it still holds 3 notes`. The noun is now the wrapper's own
// (`task`, `chapter`, …) or the generic `record`, and the count agrees with it. Every
// built-in sentence stays byte-identical — those are pinned all over this file and in
// harness.records.test.ts — so the cases below are the CUSTOM-collection forms.
// ---------------------------------------------------------------------------
describe('records engine — messages use the collection noun, never the collection name (R1)', () => {
    const notes = (engine: ReturnType<typeof createRecordEngine>, maxRecords?: number) =>
        run(
            engine,
            'records',
            {
                define: {
                    name: 'notes',
                    fields: [{ key: 'body', type: 'text', required: true }],
                    ...(maxRecords === undefined ? {} : { maxRecords })
                }
            },
            'author'
        );

    it('names the generic noun in an unknown-record refusal', async () => {
        const engine = createRecordEngine();

        await notes(engine);
        await run(engine, 'records', { collection: 'notes', entries: [{ body: 'one' }] }, 'author');

        const failure = await expectCode(
            run(engine, 'records', { collection: 'notes', ids: ['9'] }, 'author'),
            RECORD_ERROR_CODES.unknownRecord
        );

        expect(failure.message).toBe('unknown-record: notes has no record with id "9".');
        // The collection name still identifies WHICH store; it just is not the noun.
        expect(failure.message.includes('has no notes')).toBe(false);
    });

    it('names the generic noun in a required-field add refusal', async () => {
        const engine = createRecordEngine();

        await notes(engine);

        const failure = await expectCode(
            run(engine, 'records', { collection: 'notes', entries: [{}] }, 'author'),
            RECORD_ERROR_CODES.invalidField
        );

        // `add a notes` was the defect; the singular generic noun is `record`, and the
        // quoted field path is unchanged.
        expect(failure.message).toBe(
            'invalid-field: notes "entries[0]" needs "body" to add a record, or an existing "id" to change one.'
        );
    });

    it('counts records with singular/plural agreement in the store-full and drop refusals', async () => {
        const engine = createRecordEngine();

        await notes(engine, 2);

        // Store-full: always > 1 over the cap here, so the plural noun.
        const full = await expectCode(
            run(engine, 'records', { collection: 'notes', entries: [{ body: 'a' }, { body: 'b' }, { body: 'c' }] }, 'author'),
            RECORD_ERROR_CODES.storeFull
        );

        expect(full.message).toBe(
            'store-full: notes would hold 3 records; the maximum is 2. Remove one before adding.'
        );

        await run(engine, 'records', { collection: 'notes', entries: [{ body: 'a' }] }, 'author');

        // Drop refusal at ONE record: the singular noun, which is exactly the sentence the
        // name-substitution broke twice (`1 notes`).
        const one = await expectCode(
            run(engine, 'records', { collection: 'notes', drop: true }, 'author'),
            RECORD_ERROR_CODES.collectionNotEmpty
        );

        expect(one.message).toBe(
            'collection-not-empty: records cannot drop "notes": it still holds 1 record. Remove them first — dropping a non-empty collection would delete history.'
        );
        expect(one.details).toEqual({ collection: 'notes', count: 1 });

        await run(engine, 'records', { collection: 'notes', entries: [{ body: 'b' }] }, 'author');

        const two = await expectCode(
            run(engine, 'records', { collection: 'notes', drop: true }, 'author'),
            RECORD_ERROR_CODES.collectionNotEmpty
        );

        expect(two.message).toBe(
            'collection-not-empty: records cannot drop "notes": it still holds 2 records. Remove them first — dropping a non-empty collection would delete history.'
        );
        expect(two.details).toEqual({ collection: 'notes', count: 2 });
    });

    it('counts records in the restore cap refusal', async () => {
        const engine = createRecordEngine();

        await notes(engine, 2);
        await run(engine, 'records', { collection: 'notes', entries: [{ body: 'a' }, { body: 'b' }] }, 'author');

        // A persisted document whose items exceed its own cap: the restore is the third site
        // that named the collection; a name is not a noun there either.
        const snapshot = JSON.parse(JSON.stringify(engine.snapshot())) as {
            nextId: number;
            collections: Record<string, { definition: { maxRecords: number }; items: unknown[] }>;
        };

        // A third persisted item, with the counter moved past it so the document is otherwise
        // valid: this refusal is about the collection's OWN cap, not the id counter.
        snapshot.collections.notes.items.push({
            id: '99',
            body: 'third',
            rev: 1,
            updatedBy: 'author',
            updatedAt: '2026-11-30T00:00:00.000Z'
        });
        snapshot.collections.notes.definition.maxRecords = 2;
        snapshot.nextId = 100;

        let refused = '';

        try {
            createRecordEngine().restore(snapshot as unknown as never);
        } catch (error) {
            refused = (error as { message: string }).message;
        }

        expect(refused).toBe(
            'store-full: records state.collections.notes.items holds 3 records; the maximum is 2.'
        );
    });

    it('preserves the built-in wrapper nouns exactly', async () => {
        const engine = createRecordEngine();

        // Two built-in messages in one place: the task noun and the chapter noun, both
        // byte-identical to their pre-R1 pins elsewhere in this file.
        await run(engine, 'tasks', { tasks: [{ text: 'one' }] }, 'author');

        const task = await expectCode(
            run(engine, 'tasks', { ids: ['9'] }, 'author'),
            RECORD_ERROR_CODES.unknownRecord
        );

        expect(task.message).toBe('unknown-record: tasks has no task with id "9".');

        const chapter = await expectCode(
            run(engine, 'chapters', { action: 'add', title: 'T' }, 'author'),
            RECORD_ERROR_CODES.invalidField
        );

        expect(chapter.message).toBe(
            'invalid-field: chapters "entries[0]" needs "summary" to add a chapter, or an existing "id" to change one.'
        );
    });
});

// ---------------------------------------------------------------------------
// R2 (D2) — THE FLOOR IS A CURSOR THE CALLER CAN SEND BACK.
//
// The empty-window floor used to be `storeRev + 1`: a fresh collection answered `1` beside
// `storeRev: 0`, and handing that back as `since` was refused as AHEAD of the store. The
// rule now is "empty window ⇒ `storeRev`", and these cases walk every window shape through
// the round trip a poller actually makes: read the floor, then poll from it.
// ---------------------------------------------------------------------------
describe('records engine — the window floor is a usable resume cursor (R2)', () => {
    it('a never-written collection answers floor 0 and `since: 0` is an ordinary empty feed', async () => {
        const engine = createRecordEngine();

        const read = await run(engine, 'records', { collection: 'tasks' }, 'author');

        expect(read.storeRev).toBe(0);
        expect(read.oldestAvailableRev).toBe(0);

        const feed = await run(engine, 'records', { collection: 'tasks', since: read.oldestAvailableRev as number }, 'author');

        expect(feed.changes).toEqual([]);
        expect(feed.changesHasMore).toBe(false);
        expect(feed.changesTruncated).toBe(false);
        expect(feed.oldestAvailableRev).toBe(0);
        expect(feed.droppedEvents).toBe(0);
        expect(feed.storeRev).toBe(0);
    });

    it('a non-empty untrimmed window still reports its own oldest retained event', async () => {
        const engine = createRecordEngine();

        await run(engine, 'tasks', { tasks: [{ text: 'one' }, { text: 'two' }] }, 'author');

        const read = await run(engine, 'records', { collection: 'tasks' }, 'author');

        expect(read.storeRev).toBe(2);
        expect(read.oldestAvailableRev).toBe(1);

        // The floor is a legitimate `since` value on a non-empty window too: the feed starts
        // one past it, and nothing was lost.
        const feed = await run(engine, 'records', { collection: 'tasks', since: 1 }, 'author');

        expect((feed.changes as RecordChange[]).map((change) => change.rev)).toEqual([2]);
        expect(feed.changesTruncated).toBe(false);
        expect(feed.droppedEvents).toBe(0);
        expect(feed.oldestAvailableRev).toBe(1);
    });

    it('a trimmed window reports the oldest retained event, and that value is a legal cursor', async () => {
        const engine = createRecordEngine();

        // Identity-less driver calls: no `expects` churn, which is what the 300-event
        // filler above this block does for the same reason.
        await run(engine, 'tasks', {
            tasks: Array.from({ length: 200 }, (_, index) => ({ text: `t${index + 1}` }))
        });
        // 10 more recorded events push revs 1..10 out of the 200-entry window.
        await run(engine, 'tasks', {
            tasks: Array.from({ length: 10 }, (_, index) => ({ id: String(index + 1), completed: true }))
        });

        const feed = await run(engine, 'tasks', { since: 0, limit: 1 }, 'author');

        expect(feed.storeRev).toBe(210);
        expect(feed.oldestAvailableRev).toBe(11);
        expect(feed.oldestAvailableRev).toBe((feed.changes as RecordChange[])[0].rev);

        // The reported floor is accepted, not refused, and continues the feed from the event
        // after it (`since: 10` is the lossless resume: the log's first event is 11).
        const resumed = await run(engine, 'records', { collection: 'tasks', since: 11, limit: 1 }, 'author');

        expect(resumed.changesTruncated).toBe(false);
        expect(resumed.droppedEvents).toBe(0);
        expect((resumed.changes as RecordChange[])[0].rev).toBe(12);
        expect(resumed.oldestAvailableRev).toBe(11);
    });

    it('an emptied window at a raised storeRev reports storeRev, sizes the loss, and resumes empty', async () => {
        const engine = createRecordEngine();

        await run(engine, 'records', { define: { name: 'notes', fields: [{ key: 'body', type: 'text' }] } }, 'author');
        await run(engine, 'records', { collection: 'notes', entries: [{ body: 'a' }, { body: 'b' }, { body: 'c' }] }, 'author');

        // A persisted collection that kept its revision but not its log: an empty window with
        // `storeRev: 3` — the shape a restore or a wiped feed produces. `since: 0` therefore
        // lost all three events, which a `storeRev + 1` floor would have reported as two.
        const snapshot = JSON.parse(JSON.stringify(engine.snapshot())) as {
            collections: Record<string, { changes: unknown[] }>;
        };

        snapshot.collections.notes.changes = [];

        engine.restore(snapshot as unknown as never);

        const feed = await run(engine, 'records', { collection: 'notes', since: 0, limit: 1 }, 'author');

        expect(feed.storeRev).toBe(3);
        expect(feed.changes).toEqual([]);
        expect(feed.oldestAvailableRev).toBe(3);
        expect(feed.droppedEvents).toBe(3);
        expect(feed.changesTruncated).toBe(true);

        // The round trip: the reported floor IS the cursor, and it answers an ordinary empty
        // feed with nothing lost rather than "ahead of the store" or a fake gap.
        const resumed = await run(engine, 'records', { collection: 'notes', since: 3, limit: 1 }, 'author');

        expect(resumed.changes).toEqual([]);
        expect(resumed.oldestAvailableRev).toBe(3);
        expect(resumed.droppedEvents).toBe(0);
        expect(resumed.changesTruncated).toBe(false);
    });

    it('a dropped and re-defined collection resumes at its epoch storeRev', async () => {
        const engine = createRecordEngine();

        await run(engine, 'records', { define: { name: 'epoch', fields: [{ key: 'body', type: 'text' }] } }, 'author');
        await run(engine, 'records', { collection: 'epoch', entries: [{ body: 'one' }] }, 'author');
        // Empty first: a drop only accepts an empty collection.
        await run(
            engine,
            'records',
            { collection: 'epoch', remove: ['1'], expects: [{ id: '1', rev: 1 }] },
            'author'
        );
        await run(engine, 'records', { collection: 'epoch', drop: true }, 'author');

        const redefined = await run(engine, 'records', { define: { name: 'epoch', fields: [{ key: 'body', type: 'text' }] } }, 'author');

        // add + remove = 2 events, so the drop's high-water mark is 2 and the new epoch
        // starts at 3 (`define`'s `priorHighWater + 1`).
        expect(redefined.storeRev).toBe(3);

        const read = await run(engine, 'records', { collection: 'epoch' }, 'author');

        expect(read.oldestAvailableRev).toBe(3);

        // `since: storeRev` is the epoch's own first revision, so it is neither ahead of the
        // store nor below the epoch floor: an ordinary empty feed.
        const feed = await run(engine, 'records', { collection: 'epoch', since: read.oldestAvailableRev as number }, 'author');

        expect(feed.changes).toEqual([]);
        expect(feed.oldestAvailableRev).toBe(3);
        expect(feed.droppedEvents).toBe(0);
        expect(feed.changesTruncated).toBe(false);

        // ONE past the head is still the bad number it always was.
        const ahead = await expectCode(
            run(engine, 'records', { collection: 'epoch', since: 4 }, 'author'),
            RECORD_ERROR_CODES.invalidInput
        );

        expect(ahead.message).toBe(
            'invalid-input: epoch "since" is revision 4, ahead of the store (storeRev 3); read the list first.'
        );
    });

    it('the store-wide delta reports the same usable floor', async () => {
        const engine = createRecordEngine();

        // Empty feed, storeRev 0: the floor is the store's own revision.
        expect(engine.changesSince(0)).toEqual({
            storeRev: 0,
            collectionsRev: 0,
            changes: [],
            reset: false,
            oldestAvailableRev: 0
        });

        await run(engine, 'tasks', { tasks: [{ text: 'one' }] }, 'author');

        // Non-empty feed: the oldest retained seq, unchanged.
        expect(engine.changesSince(0).oldestAvailableRev).toBe(1);

        // An emptied feed at a raised storeRev (the restore shape): the floor is `storeRev`,
        // and polling from it is a clean empty delta — no eternal `reset`.
        const snapshot = JSON.parse(JSON.stringify(engine.snapshot())) as {
            collections: Record<string, unknown>;
        };

        engine.reset();
        engine.restore(snapshot as unknown as never);

        const idle = engine.changesSince(engine.view().storeRev);

        expect(idle.changes).toEqual([]);
        expect(idle.reset).toBe(false);
        expect(idle.oldestAvailableRev).toBe(1);
    });
});

// ---------------------------------------------------------------------------
// R3 (D3) — A `default` SATISFIES `required`.
//
// The add path refused a required field the caller omitted even when the field declared a
// default, which is the one value the add would have used. The apply loop and
// `readStoredEntry` both already behaved this way, so the check was the outlier.
// ---------------------------------------------------------------------------
describe('records engine — a required field with a default is satisfied by omitting it (R3)', () => {
    it('stores the default for an omitted required boolean, and an explicit value overrides it', async () => {
        const engine = createRecordEngine();

        await run(
            engine,
            'records',
            {
                define: {
                    name: 'checks',
                    fields: [
                        { key: 'label', type: 'text' },
                        { key: 'done', type: 'boolean', required: true, default: false }
                    ]
                }
            },
            'author'
        );

        const omitted = await run(engine, 'records', { collection: 'checks', entries: [{ label: 'a' }] }, 'author');
        const explicit = await run(engine, 'records', { collection: 'checks', entries: [{ label: 'b', done: true }] }, 'author');

        // The falsy default really stores: absent would fail this exact shape.
        expect(omitted.entries).toEqual([
            {
                id: '1',
                label: 'a',
                done: false,
                rev: 1,
                updatedBy: 'author',
                updatedAt: (omitted.entries as RecordEntry[])[0].updatedAt
            }
        ]);
        // The one-record add also answers `entry`; the page's FIRST row is the earlier
        // record, so the override is asserted on the row it describes.
        expect((explicit.entry as RecordEntry).done).toBe(true);
        expect((explicit.entries as RecordEntry[]).map((entry) => entry.done)).toEqual([false, true]);
    });

    it('stores a text default for an omitted required text field', async () => {
        const engine = createRecordEngine();

        await run(
            engine,
            'records',
            {
                define: {
                    name: 'tickets',
                    fields: [
                        { key: 'title', type: 'text', required: true },
                        { key: 'status', type: 'text', required: true, default: 'open' }
                    ]
                }
            },
            'author'
        );

        const added = await run(engine, 'records', { collection: 'tickets', entries: [{ title: 'T' }] }, 'author');

        expect((added.entries as RecordEntry[])[0].status).toBe('open');

        // The field WITHOUT a default still has to be sent: `required` keeps its meaning.
        const missing = await expectCode(
            run(engine, 'records', { collection: 'tickets', entries: [{}] }, 'author'),
            RECORD_ERROR_CODES.invalidField
        );

        expect(missing.message).toBe(
            'invalid-field: tickets "entries[0]" needs "title" to add a record, or an existing "id" to change one.'
        );
    });

    it('agrees with snapshot restore, which materializes the same default for a missing key', async () => {
        const engine = createRecordEngine();

        await run(
            engine,
            'records',
            {
                define: {
                    name: 'checks',
                    fields: [{ key: 'done', type: 'boolean', required: true, default: false }]
                }
            },
            'author'
        );
        await run(engine, 'records', { collection: 'checks', entries: [{}] }, 'author');

        // A persisted entry that predates this rule (or was hand-edited) omits the required
        // key; the restore reader has always filled the default, and it still does.
        const snapshot = JSON.parse(JSON.stringify(engine.snapshot())) as {
            collections: Record<string, { items: Array<Record<string, unknown>> }>;
        };

        delete snapshot.collections.checks.items[0].done;

        const restored = createRecordEngine();

        restored.restore(snapshot as unknown as never);

        const read = await run(restored, 'records', { collection: 'checks' }, 'author');

        expect((read.entries as RecordEntry[])[0]).toEqual({
            id: '1',
            done: false,
            rev: 1,
            updatedBy: 'author',
            updatedAt: (read.entries as RecordEntry[])[0].updatedAt
        });
    });
});

// ---------------------------------------------------------------------------
// R4 (D4) — THE COUNT OPTION IS FACET NAMES, AND THE WIRE SCHEMA SAYS SO.
//
// The engine has always taken `true` (enum) or `{ key, complement }` (boolean) and refused
// anything else; the model-facing schema declared no type at all, so a model could send
// `{ key: true }` and learn the truth only from a failed call. The schema is now an
// unambiguous `oneOf` whose branches are disjoint by JSON type.
// ---------------------------------------------------------------------------
describe('records engine — the `count` define option is typed as facet names (R4)', () => {
    const schema = RECORDS_METADATA.parameters as Record<string, unknown>;
    const defineCall = (count: unknown) => ({
        define: {
            name: 'faceted',
            fields: [{ key: 'flag', type: 'boolean', ...(count === undefined ? {} : { count }) }]
        }
    });
    const gate = (count: unknown) => () =>
        resolveToolParameters(schema, defineCall(count), 'model');

    it('accepts the literal `true` on an enum and an object of string names on a boolean', () => {
        const enumCount = {
            define: {
                name: 'faceted',
                fields: [{ key: 'state', type: 'enum', values: ['open', 'done'], count: true }]
            }
        };

        expect(resolveToolParameters(schema, enumCount, 'model')).toEqual(enumCount);
        expect(resolveToolParameters(schema, defineCall({ key: 'yes', complement: 'no' }), 'model')).toEqual(
            defineCall({ key: 'yes', complement: 'no' })
        );
        // `complement` is optional; `key` is not.
        expect(resolveToolParameters(schema, defineCall({ key: 'yes' }), 'model')).toEqual(
            defineCall({ key: 'yes' })
        );
    });

    it('rejects a boolean where a facet NAME belongs', () => {
        // `{ key: true }` was the report's case: the old schema had no type, so only the engine
        // caught it — after the call. Both branches fail, so `oneOf` reports zero matches.
        expect(gate({ key: true })).toThrow(
            '$.define.fields[0].count must match exactly one of the allowed shapes (matched 0).'
        );
    });

    it('rejects a non-string complement, an empty name and an unknown property', () => {
        expect(gate({ key: 'yes', complement: 5 })).toThrow(
            '$.define.fields[0].count must match exactly one of the allowed shapes (matched 0).'
        );
        expect(gate({ key: '' })).toThrow(
            '$.define.fields[0].count must match exactly one of the allowed shapes (matched 0).'
        );
        expect(gate({ key: 'yes', extra: 'no' })).toThrow(
            '$.define.fields[0].count must match exactly one of the allowed shapes (matched 0).'
        );
        // `false` is not the enum facet either: the enum branch admits exactly `true`.
        expect(gate(false)).toThrow(
            '$.define.fields[0].count must match exactly one of the allowed shapes (matched 0).'
        );
    });

    it('the declaration itself is the documented oneOf', () => {
        const define = (schema.properties as Record<string, Record<string, unknown>>).define;
        const fields = define.properties as Record<string, Record<string, unknown>>;
        const items = fields.fields.items as Record<string, Record<string, unknown>>;
        const count = (items.properties as Record<string, Record<string, unknown>>).count;

        expect(Object.keys(count).sort()).toEqual(['description', 'oneOf']);
        expect(count.oneOf).toEqual([
            {
                type: 'boolean',
                enum: [true],
                description: 'Enum facet: one count per declared value.'
            },
            {
                type: 'object',
                properties: {
                    key: {
                        type: 'string',
                        minLength: 1,
                        description: 'The `counts` key for records whose stored value is `true`.'
                    },
                    complement: {
                        type: 'string',
                        minLength: 1,
                        description: 'Optional `counts` key for `total` minus the `key` count.'
                    }
                },
                required: ['key'],
                additionalProperties: false,
                description: 'Boolean facet: { key, complement? } naming the two output keys.'
            }
        ]);
    });
});

// ---------------------------------------------------------------------------
// R5 (D5) — A WRITE REFUSAL NEVER DISCLOSES A `getOnly` FIELD.
//
// `stalePayloadOf` returned the FULL entry whenever it fitted the 8 KiB budget, so a small
// chapter body (or any `define`d body) rode the refusal that only asked for a retry token.
// Both refusal families share the helper, so both are covered here, and the legitimate read
// that is ALLOWED to return the field is pinned beside them.
// ---------------------------------------------------------------------------
describe('records engine — a conflict refusal withholds `getOnly` fields (R5)', () => {
    const seedChapter = async (engine: ReturnType<typeof createRecordEngine>) => {
        const added = await run(
            engine,
            'chapters',
            { action: 'add', title: 'Opening', summary: 'Cold open', content: 'THE-SECRET-BODY' },
            'author'
        );

        return (added.chapter as RecordEntry).id as string;
    };

    it('guarded-write: the message, the structured entry and the note all exclude the body', async () => {
        const engine = createRecordEngine();
        const id = await seedChapter(engine);

        const failure = await expectCode(
            run(engine, 'chapters', { action: 'update', id, summary: 'Edited' }, 'author'),
            RECORD_ERROR_CODES.guardedWrite
        );
        const details = failure.details as {
            id: string;
            projected: boolean;
            entry: RecordEntry;
            note: string;
        };

        // The leak case: the body is far under the 8 KiB budget, so the OLD shape returned it.
        expect(failure.message.includes('THE-SECRET-BODY')).toBe(false);
        expect(details.entry).toEqual({
            id,
            title: 'Opening',
            summary: 'Cold open',
            status: 'planned',
            rev: 1,
            updatedBy: 'author',
            updatedAt: details.entry.updatedAt
        });
        expect('content' in details.entry).toBe(false);
        // The projection is flagged and NAMED, so an absent body reads as withheld, never cleared.
        expect(details.projected).toBe(true);
        expect(details.note).toBe('"content"');
        expect(failure.message).toContain('current: {"id":');
        expect(failure.message).toContain('(projection: "content" omitted)');
        // The retry token still rides the refusal.
        expect(details.entry.rev).toBe(1);
    });

    it('stale-record: the same body stays out of the message and the structured entry', async () => {
        const engine = createRecordEngine();
        const id = await seedChapter(engine);

        // Move the record past the token the caller holds, so the refusal is `stale-record`.
        await run(engine, 'chapters', { action: 'update', id, summary: 'Moved', expects: [{ id, rev: 1 }] }, 'author');

        const failure = await expectCode(
            run(engine, 'chapters', { action: 'update', id, title: 'Late', expects: [{ id, rev: 1 }] }, 'author'),
            RECORD_ERROR_CODES.staleRecord
        );
        const details = failure.details as { projected: boolean; entry: RecordEntry };

        expect(failure.message.includes('THE-SECRET-BODY')).toBe(false);
        expect('content' in details.entry).toBe(false);
        expect(details.entry.summary).toBe('Moved');
        expect(details.projected).toBe(true);
        // `stale-record` has no `note` key: the withheld names are composed into the MESSAGE
        // (the guarded-write twin is the one that keeps a pinned sentence and puts them in
        // `details.note`), so the disclosure is asserted where this refusal states it.
        expect('note' in details).toBe(false);
        expect(failure.message).toContain('(projection: "content" omitted)');
    });

    it('a refusal on a collection with no `getOnly` field keeps its exact historic payload', async () => {
        const engine = createRecordEngine();

        await run(engine, 'tasks', { tasks: [{ text: 'Blind' }] }, 'author');

        const failure = await expectCode(
            run(engine, 'tasks', { tasks: [{ id: '1', completed: true }] }, 'author'),
            RECORD_ERROR_CODES.guardedWrite
        );
        const details = failure.details as { projected: boolean; entry: RecordEntry };

        // Nothing is withheld, so nothing is flagged: the pre-R5 sentence and entry are intact.
        expect(details.projected).toBe(false);
        expect('note' in details).toBe(false);
        expect(details.entry).toEqual({
            id: '1',
            text: 'Blind',
            completed: false,
            rev: 1,
            updatedBy: 'author',
            updatedAt: details.entry.updatedAt
        });
        expect(failure.message).toContain(
            'current: {"id":"1","text":"Blind","completed":false,"rev":1,"updatedBy":"author",'
        );
    });

    it('`ids` still returns the body — for one id and for several', async () => {
        const engine = createRecordEngine();
        const first = await seedChapter(engine);
        const second = await run(
            engine,
            'chapters',
            { action: 'add', title: 'Second', summary: 's', content: 'OTHER-BODY' },
            'author'
        );

        const one = await run(engine, 'records', { collection: 'chapters', ids: [first] }, 'author');
        const several = await run(
            engine,
            'records',
            { collection: 'chapters', ids: [first, (second.chapter as RecordEntry).id as string] },
            'author'
        );

        expect((one.entry as RecordEntry).content).toBe('THE-SECRET-BODY');
        expect((several.entries as RecordEntry[]).map((entry) => entry.content)).toEqual([
            'THE-SECRET-BODY',
            'OTHER-BODY'
        ]);
    });
});

// ---------------------------------------------------------------------------
// R6 (D6) — `drop` IS AN EXCLUSIVE OPERATION.
//
// The drop guard refused the three batch keys and silently ignored every read control, so
// `drop: true, since: 999` dropped a storeRev-0 collection where the same `since` on any
// other call is an `invalid-input`. The exhaustive list below is the contract; presence is
// what counts.
// ---------------------------------------------------------------------------
describe('records engine — `drop` is exclusive (R6)', () => {
    const DROP_MESSAGE =
        'invalid-input: records "drop" removes a collection on its own; send it without "entries", "remove", "ids", "since", "offset", "limit", "afterId", "where" or "describe".';

    it('refuses every write, feed, page and filter control beside `drop: true`', async () => {
        const controls: Array<Record<string, unknown>> = [
            { entries: [] },
            { remove: [] },
            { ids: [] },
            { since: 0 },
            { offset: 0 },
            { limit: 1 },
            { afterId: '0' },
            { where: {} },
            { describe: true }
        ];

        for (const control of controls) {
            const engine = createRecordEngine();

            await run(engine, 'records', { define: { name: 'temp', fields: [{ key: 'q', type: 'text' }] } }, 'author');

            const failure = await expectCode(
                run(engine, 'records', { collection: 'temp', drop: true, ...control }, 'author'),
                RECORD_ERROR_CODES.invalidInput
            );

            expect(failure.message).toBe(DROP_MESSAGE);
            // The refusal dropped nothing: the collection is still registered.
            expect((await run(engine, 'records', {})).collections).toContain('temp');
        }
    });

    it('presence, not truthiness: `where`, `describe` and a page control all count', async () => {
        const engine = createRecordEngine();

        await run(engine, 'records', { define: { name: 'temp', fields: [{ key: 'q', type: 'text' }] } }, 'author');

        // `describe: false` is still a sent control: the drop answer has no definition to shape.
        const described = await expectCode(
            run(engine, 'records', { collection: 'temp', drop: true, describe: false }, 'author'),
            RECORD_ERROR_CODES.invalidInput
        );

        expect(described.message).toBe(DROP_MESSAGE);

        // An empty filter object is a filter.
        const filtered = await expectCode(
            run(engine, 'records', { collection: 'temp', drop: true, where: {} }, 'author'),
            RECORD_ERROR_CODES.invalidInput
        );

        expect(filtered.message).toBe(DROP_MESSAGE);

        // `offset: 0` is the default page start, and it is still a control beside a drop.
        const paged = await expectCode(
            run(engine, 'records', { collection: 'temp', drop: true, offset: 0 }, 'author'),
            RECORD_ERROR_CODES.invalidInput
        );

        expect(paged.message).toBe(DROP_MESSAGE);

        // And the bare call still succeeds, so the guard is not a blanket refusal of `drop`.
        expect((await run(engine, 'records', { collection: 'temp', drop: true }, 'author')).dropped).toBe(true);
    });

    it('leaves the built-in and non-empty refusals exactly as they were', async () => {
        const engine = createRecordEngine();

        const builtin = await expectCode(
            run(engine, 'records', { collection: 'tasks', drop: true }, 'author'),
            RECORD_ERROR_CODES.collectionPermanent
        );

        expect(builtin.message).toBe(
            'collection-permanent: records cannot drop "tasks": it is a built-in collection and is permanent.'
        );

        await run(engine, 'records', { define: { name: 'temp', fields: [{ key: 'q', type: 'text' }] } }, 'author');
        await run(engine, 'records', { collection: 'temp', entries: [{ q: 'x' }] }, 'author');

        const nonEmpty = await expectCode(
            run(engine, 'records', { collection: 'temp', drop: true }, 'author'),
            RECORD_ERROR_CODES.collectionNotEmpty
        );

        expect(nonEmpty.message).toBe(
            'collection-not-empty: records cannot drop "temp": it still holds 1 record. Remove them first — dropping a non-empty collection would delete history.'
        );
    });
});

// ---------------------------------------------------------------------------
// R7 (D7) — `getOnly` IS VALID ONLY ON `text`/`strings`, AND A DEFINE SAYS SO.
//
// The runtime restriction already existed; what was silent was the DOCUMENTATION (the model
// was told nothing about which types may carry it). The define-time refusal is pinned here so
// the documented rule and the enforced one cannot part ways; the restore-side refusal is
// pinned above (the `legacy` fixture).
// ---------------------------------------------------------------------------
describe('records engine — `getOnly` is a text/strings option (R7)', () => {
    it('refuses `getOnly` on a boolean, an integer and an enum field', async () => {
        const engine = createRecordEngine();

        for (const field of [
            { key: 'flag', type: 'boolean', getOnly: true },
            { key: 'rank', type: 'integer', getOnly: true },
            { key: 'kind', type: 'enum', values: ['a'], getOnly: true }
        ]) {
            const failure = await expectCode(
                run(engine, 'records', { define: { name: 'bad', fields: [field] } }, 'author'),
                RECORD_ERROR_CODES.definitionInvalid
            );

            expect(failure.message).toBe(
                'definition-invalid: records "define".fields[0].getOnly is only valid on a text or strings field.'
            );
        }

        // Nothing was registered by the refused defines.
        expect((await run(engine, 'records', {})).collections).toEqual([
            'chapters',
            'locations',
            'profiles',
            'tasks'
        ]);
    });
});
