// core/metadata.ts — actionRequest / threadFork declarative contracts (N3).
//
// Pinned contract:
//   - wire names are `actionRequest` and `threadFork`;
//   - actionRequest advertises 2-8 unique options, a recommended id, and NO
//     allowCustom model argument;
//   - actionRequest also advertises the BATCH form: a `questions` array of 1-10
//     entries, each shaped exactly like the single form, with a top-level `anyOf`
//     and NO top-level `required` (neither form may be forced);
//   - threadFork requires a non-empty input, an optional 120-char label, and an
//     optional caller-set branch clock (no schema default — "omit it" means no limit);
//   - both are CONDITIONAL core tools, so coreToolMetadata() (the
//     always-registered set) must not list them.

import { describe, expect, it } from 'vitest';
import {
    ACTION_REQUEST_METADATA,
    ACTION_REQUEST_NAME,
    THREAD_FORK_METADATA,
    THREAD_FORK_NAME,
    coreToolMetadata
} from './metadata';
import { ACTION_REQUEST_LIMITS } from './action';

type Schema = {
    type?: string;
    description?: string;
    anyOf?: unknown[];
    properties?: Record<string, Schema>;
    required?: string[];
    additionalProperties?: boolean;
    minItems?: number;
    maxItems?: number;
    minLength?: number;
    maxLength?: number;
    pattern?: string;
    items?: Schema;
};

describe('metadata: actionRequest', () => {
    it('pins the name and core visibility', () => {
        expect(ACTION_REQUEST_NAME).toBe('actionRequest');
        expect(ACTION_REQUEST_METADATA.name).toBe('actionRequest');
        expect(ACTION_REQUEST_METADATA.visibility).toBe('searchable');
        expect(ACTION_REQUEST_METADATA.tags).toEqual([
            'question',
            'ask',
            'clarify',
            'owner',
            'user',
            'choice',
            'interaction'
        ]);
    });

    it('advertises both forms: the single question/options/recommended keys and a 1-10 questions batch', () => {
        const schema = ACTION_REQUEST_METADATA.parameters as Schema;
        const properties = schema.properties!;

        expect(schema.type).toBe('object');
        // NEITHER form may be forced: `required` is absent and the exactly-one-form
        // rule is the top-level `anyOf`. The runtime parser (core/action.ts) is the
        // authority; this keyword is what a schema-aware provider reads.
        expect('required' in schema).toBe(false);
        expect((schema as Record<string, unknown>).anyOf).toEqual([
            { required: ['questions'] },
            { required: ['question', 'recommended', 'options'] }
        ]);
        expect(schema.additionalProperties).toBe(false);
        expect(Object.keys(properties)).toEqual([
            'question',
            'recommended',
            'options',
            'questions'
        ]);

        expect(properties.question).toMatchObject({
            type: 'string',
            minLength: 1,
            maxLength: ACTION_REQUEST_LIMITS.question
        });
        expect(properties.recommended).toMatchObject({
            type: 'string',
            minLength: ACTION_REQUEST_LIMITS.optionIdMin,
            maxLength: ACTION_REQUEST_LIMITS.optionIdMax,
            pattern: '^[A-Za-z0-9_-]+$'
        });
        expect(properties.options).toMatchObject({
            type: 'array',
            minItems: ACTION_REQUEST_LIMITS.optionsMin,
            maxItems: ACTION_REQUEST_LIMITS.optionsMax
        });

        const option = properties.options.items!;
        expect(option.required).toEqual(['id', 'label']);
        expect(option.additionalProperties).toBe(false);
        expect(option.properties!.id).toMatchObject({
            type: 'string',
            minLength: ACTION_REQUEST_LIMITS.optionIdMin,
            maxLength: ACTION_REQUEST_LIMITS.optionIdMax,
            pattern: '^[A-Za-z0-9_-]+$'
        });
        expect(option.properties!.label).toMatchObject({
            type: 'string',
            minLength: ACTION_REQUEST_LIMITS.optionLabelMin,
            maxLength: ACTION_REQUEST_LIMITS.optionLabelMax
        });
        expect(option.properties!.description).toMatchObject({
            type: 'string',
            maxLength: ACTION_REQUEST_LIMITS.optionDescriptionMax
        });

        // THE BATCH FORM: 1-10 entries, each the SAME object shape as the single form
        // (its own required set and closed property list).
        expect(properties.questions).toMatchObject({
            type: 'array',
            minItems: ACTION_REQUEST_LIMITS.questionsMin,
            maxItems: ACTION_REQUEST_LIMITS.questionsMax
        });

        const entry = properties.questions.items!;
        expect(entry.type).toBe('object');
        expect(entry.required).toEqual(['question', 'recommended', 'options']);
        expect(entry.additionalProperties).toBe(false);
        expect(Object.keys(entry.properties!)).toEqual([
            'question',
            'recommended',
            'options'
        ]);
        expect(entry.properties!.question).toMatchObject({
            type: 'string',
            minLength: 1,
            maxLength: ACTION_REQUEST_LIMITS.question
        });
        expect(entry.properties!.recommended).toMatchObject({
            type: 'string',
            minLength: ACTION_REQUEST_LIMITS.optionIdMin,
            maxLength: ACTION_REQUEST_LIMITS.optionIdMax,
            pattern: '^[A-Za-z0-9_-]+$'
        });
        expect(entry.properties!.options).toMatchObject({
            type: 'array',
            minItems: ACTION_REQUEST_LIMITS.optionsMin,
            maxItems: ACTION_REQUEST_LIMITS.optionsMax
        });
        // The nested option object repeats the SAME shape (required set, closed
        // properties, bounds), with the batch wording scoped to "this question":
        // uniqueness is per entry, not per call.
        const batchOption = entry.properties!.options.items!;
        expect(batchOption.required).toEqual(['id', 'label']);
        expect(batchOption.additionalProperties).toBe(false);
        expect(Object.keys(batchOption.properties!)).toEqual(
            Object.keys(option.properties!)
        );
        expect(batchOption.properties!.id).toMatchObject({
            type: 'string',
            minLength: ACTION_REQUEST_LIMITS.optionIdMin,
            maxLength: ACTION_REQUEST_LIMITS.optionIdMax,
            pattern: '^[A-Za-z0-9_-]+$'
        });
        expect(batchOption.properties!.id.description).toBe(
            'Stable id, 1-32 UTF-16 code units of letters, digits, "_" or "-" (one astral character such as an emoji counts as 2). Unique within this question.'
        );
        expect(batchOption.properties!.label).toMatchObject({
            type: 'string',
            minLength: ACTION_REQUEST_LIMITS.optionLabelMin,
            maxLength: ACTION_REQUEST_LIMITS.optionLabelMax
        });
        expect(batchOption.properties!.description).toMatchObject({
            type: 'string',
            maxLength: ACTION_REQUEST_LIMITS.optionDescriptionMax
        });

        // There is no model-facing switch for free text, in either form.
        expect('allowCustom' in properties).toBe(false);
        expect('allowCustom' in entry.properties!).toBe(false);
    });

    it('pins the description that tells the model how to batch', () => {
        expect(ACTION_REQUEST_METADATA.description).toBe(
            'Ask the owner bounded questions when the request is genuinely ambiguous and guessing would be unsafe or wasteful. All length limits in this schema are UTF-16 code units rather than Unicode code points, so one astral character such as an emoji counts as 2. For ONE question supply `question`, 2-8 distinct options (each an id plus a short label and optional description), and `recommended` set to the id of the option you suggest. For 1-10 INDEPENDENT questions in one go supply `questions: [...]`, each entry shaped exactly like the single form; every question becomes its own card and the run resumes only after EVERY question is answered. Never mix the two forms. The owner may still answer any question with free text, so never assume your recommendation was accepted; the tool result tells you exactly which answer was chosen. Never use this for a decision you can make safely yourself. A child or delegated run\'s question may be answered automatically by an owner fork (an LLM reading that owner\'s history); such an answer is real, and `answeredBy: "auto"` in the result means exactly that. A pending question has no deadline and no clock: it is settled only by an owner answer, `toolCancel`, an abort, the end of the run, or session teardown, and the run stays paused until then.'
        );

        // D2 — the model must be told that an automatic owner fork is a real answer and
        // how the result identifies it.
        expect(ACTION_REQUEST_METADATA.description).toContain(
            'answered automatically by an owner fork (an LLM reading that owner\'s history)'
        );
        expect(ACTION_REQUEST_METADATA.description).toContain('`answeredBy: "auto"`');

        // D4 — no clock, no promised expiry: the settlement doors are named instead.
        // (`deadline`, not `timeout`: the description must not contain "time", or a
        // {"tags":["time"]} discovery query would enable actionRequest — see
        // src/server/api.test.ts's recorded toolRequest case.)
        expect(ACTION_REQUEST_METADATA.description).toContain('no deadline and no clock');
        expect(ACTION_REQUEST_METADATA.description).toContain(
            'settled only by an owner answer, `toolCancel`, an abort, the end of the run, or session teardown'
        );
        expect(ACTION_REQUEST_METADATA.description).toContain('the run stays paused until then');

        const questions = (ACTION_REQUEST_METADATA.parameters as Schema).properties!
            .questions!;
        expect(questions.description).toBe(
            'Batch form: 1-10 independent questions asked in ONE call. Each entry has the same {question, recommended, options} shape as the single form and the same limits in UTF-16 code units: 4000 per question, 2-8 options, 32 per id, 120 per label and 500 per option description (one astral character such as an emoji counts as 2). Every entry becomes its own card and the run resumes only after EVERY entry is answered. Do not send question/recommended/options alongside this key.'
        );
    });

    // D4 (2026-12-02) — JSON Schema `maxLength` counts Unicode code points, but the
    // runtime gate counts UTF-16 code units (core/action.ts:125-148), so a schema-legal
    // 4000-emoji question is rejected at 8000 units. The unit is stated in every bounded
    // field (a provider may project only that description) and once at the top.
    it('states every text bound in UTF-16 code units', () => {
        const schema = ACTION_REQUEST_METADATA.parameters as Schema;
        const batchOption = schema.properties!.questions!.items!.properties!.options!
            .items!.properties!;
        const descriptions = [
            ACTION_REQUEST_METADATA.description,
            schema.properties!.question!.description,
            schema.properties!.recommended!.description,
            schema.properties!.options!.items!.properties!.id!.description,
            schema.properties!.options!.items!.properties!.label!.description,
            schema.properties!.options!.items!.properties!.description!.description,
            schema.properties!.questions!.description,
            schema.properties!.questions!.items!.properties!.question!.description,
            schema.properties!.questions!.items!.properties!.recommended!.description,
            batchOption.id!.description,
            batchOption.label!.description,
            batchOption.description!.description
        ];

        expect(descriptions).toHaveLength(12);
        for (const description of descriptions) {
            expect(description).toContain('UTF-16 code units');
            expect(description).toContain(
                'one astral character such as an emoji counts as 2'
            );
        }

        // The schema-wide sentence says the limits are NOT code points, so a provider
        // cannot read its own `maxLength` count as the runtime count.
        expect(ACTION_REQUEST_METADATA.description).toContain(
            'All length limits in this schema are UTF-16 code units rather than Unicode code points'
        );
        // The 4,000-unit question is the field D4 reported; pin the whole sentence.
        expect(schema.properties!.question!.description).toBe(
            'The one question to ask. Be specific about the decision and why it matters. Maximum 4000 UTF-16 code units (one astral character such as an emoji counts as 2).'
        );
    });
});

describe('metadata: threadFork', () => {
    it('pins the name, input requirement and optional label bound', () => {
        expect(THREAD_FORK_NAME).toBe('threadFork');
        expect(THREAD_FORK_METADATA.name).toBe('threadFork');
        expect(THREAD_FORK_METADATA.visibility).toBe('searchable');
        expect(THREAD_FORK_METADATA.tags).toEqual([
            'fork',
            'thread',
            'branch',
            'history',
            'summarize',
            'research'
        ]);

        const schema = THREAD_FORK_METADATA.parameters as Schema;

        expect(schema.required).toEqual(['input']);
        expect(schema.additionalProperties).toBe(false);
        // B1 (2026-11-13): `timeoutMs` joined the surface — an OPTIONAL wall clock for
        // the branch, so it is not in `required` and carries no schema `default`
        // ("omit it" resolves to the harness option, never to a number invented here).
        // F1 (2026-11-27): `allowFamilyWrites` is the third optional lever, and it follows the
        // same rule — an omitted boolean is the `false` default the fork contract promises, so it
        // is not in `required` and the schema carries no `default` either. The flag is read ONCE,
        // at branch creation, and recorded on the branch record (../harness.ts `launchThreadFork`).
        expect(Object.keys(schema.properties!)).toEqual([
            'input',
            'label',
            'timeoutMs',
            'allowFamilyWrites'
        ]);
        expect(schema.properties!.input).toMatchObject({
            type: 'string',
            minLength: 1
        });
        expect(schema.properties!.label).toMatchObject({
            type: 'string',
            minLength: 1,
            maxLength: ACTION_REQUEST_LIMITS.forkLabelMax
        });
        expect(schema.properties!.timeoutMs).toMatchObject({
            type: 'integer',
            minimum: 1,
            maximum: 3600000
        });
        expect(schema.properties!.timeoutMs).not.toHaveProperty('default');
        expect(schema.properties!.allowFamilyWrites).toMatchObject({ type: 'boolean' });
        expect(schema.properties!.allowFamilyWrites).not.toHaveProperty('default');
    });
});

describe('conditional core registration', () => {
    it('does not put the conditional tools in the always-registered core set', () => {
        expect(coreToolMetadata().map((metadata) => metadata.name)).toEqual([
            'toolRequest',
            'tasks',
            'search',
            'fetch',
        ]);
    });
});
