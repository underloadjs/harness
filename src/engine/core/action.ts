// actionRequest wire parsing (N3).
//
// This module is the SINGLE semantic gate for the shapes the actionRequest tool
// exchanges:
//
//   validateActionRequestParameters(value) — the tool ARGUMENTS the model sent.
//   validateActionChoice(value, request)   — the answer an owner/host returns.
//
// TWO MODEL FORMS, ONE WIRE SHAPE (`questions[]` batch, T1 2026-12-02):
//   - SINGLE: exact keys `question`/`recommended`/`options`. This form is
//     byte-compatible with every pre-batch model call and produces exactly the
//     one `HarnessActionRequest` the runtime has always emitted.
//   - BATCH: the only key is `questions`, an array of 1-10 entries each shaped
//     exactly like the single form. A batch is NOT a new wire shape: the runtime
//     fans it out into N ordinary single-question requests (one requestId, one
//     `action_request` frame, one card, one answer route call each), so
//     HarnessActionRequest / Choice / Answer stay single-question types.
// Mixing the two forms, or sending neither, is an explicit error that names both
// forms. `ACTION_REQUEST_LIMITS.questionsMax` (10) is the batch bound AND the
// runtime's pending-request cap, so one full batch always fits.
//
// The JSON Schema in core/metadata.ts bounds types and lengths, but a schema
// cannot say "recommended must name one of these option ids" or "an option id is
// unique within this request". Both rules are enforced here, because a server
// route, the frontend card, and the harness runtime must agree exactly.
//
// Deliberate contract choices (frozen for N3 consumers):
//   - there is NO `allowCustom` model argument: custom answers are always
//     allowed, and a supplied allowCustom key is rejected as unknown;
//   - an unknown `recommended` id is an ERROR, never a silent fallback to the
//     first option;
//   - ids/labels/texts are trimmed before validation, so surrounding whitespace
//     can never create two "different" ids that render identically;
//   - unknown properties are rejected at every level (strict, like the tool
//     schema's additionalProperties: false);
//   - the schema's `anyOf` is advisory for a provider; THIS parser is the gate
//     that decides which form a call is, so a mixed/empty call can never reach
//     the runtime.
//
// Cross-references:
//   - ../types/index.ts   — HarnessActionRequest / Choice / Result / Question / BatchResult
//   - ./metadata.ts       — ACTION_REQUEST_METADATA / THREAD_FORK_METADATA
//   - ./branch.ts         — branches that may answer a request automatically
//   - ../harness.ts       — runtime emitter/answerer (`launchActionRequest` + its batch fan-out)

import { HarnessError } from '../util';
import type {
    HarnessActionChoice,
    HarnessActionOption,
    HarnessActionQuestion,
    HarnessActionRequest
} from '../types';

// Every bound is exported so the metadata schemas and any server/frontend
// re-validation quote one number instead of drifting.
export const ACTION_REQUEST_LIMITS = {
    question: 4000,
    // The batch form: 1-10 independent questions in ONE call. The maximum is also
    // the runtime's `MAX_PENDING_ACTION_REQUESTS` and the server's
    // `MAX_PENDING_ACTIONS`, so a full batch reserves exactly the whole slot budget
    // and can never be refused by the cap it was sized to fill.
    questionsMin: 1,
    questionsMax: 10,
    optionsMin: 2,
    optionsMax: 8,
    optionIdMin: 1,
    optionIdMax: 32,
    optionLabelMin: 1,
    optionLabelMax: 120,
    optionDescriptionMax: 500,
    customTextMin: 1,
    customTextMax: 4000,
    // threadFork's display label shares the option-label ceiling.
    forkLabelMax: 120
} as const;

// The two top-level forms, spelled once so the error messages and the metadata
// description cannot drift about what is allowed.
const SINGLE_FORM_KEYS = ['question', 'recommended', 'options'] as const;
const BATCH_FORM_KEY = 'questions';
const FORM_MISMATCH_MESSAGE =
    `actionRequest parameters must declare exactly one form: ` +
    `question/recommended/options for ONE question, or questions for a batch of ` +
    `${ACTION_REQUEST_LIMITS.questionsMin}-${ACTION_REQUEST_LIMITS.questionsMax} independent questions; ` +
    `the two forms cannot be mixed.`;

// One canonical question body: the model-facing single form and ONE batch item
// share this exact shape, and therefore these exact bounds and errors (see
// `validateQuestion` below). Re-exported under a parser-local name so a caller
// reading this module does not have to jump to ../types for the shape.
export type HarnessActionRequestQuestion = HarnessActionQuestion;

// The parser's discriminated answer. The runtime dispatches on `kind`; a single
// request keeps the historical body verbatim, a batch fans out into N of them.
export type ActionRequestParameters =
    | ({ kind: 'single' } & HarnessActionQuestion)
    | { kind: 'batch'; questions: HarnessActionQuestion[] };

// Ids are provider/model-facing keys, so the grammar is intentionally narrow:
// letters, digits, underscore and hyphen. The same grammar applies to every
// option id and to the `recommended` value.
const OPTION_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

// Narrow unknown to a plain object. Arrays and null are not objects for this
// parser: both would otherwise pass `typeof value === 'object'`.
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

// Reject every property the shape does not declare. This is what turns "no
// allowCustom model argument" from a documentation claim into an enforced rule.
const assertExactKeys = (
    value: Record<string, unknown>,
    allowed: readonly string[],
    context: string
): void => {
    for (const key of Object.keys(value)) {
        if (!allowed.includes(key)) {
            throw new HarnessError(
                `${context} has unknown property "${key}". Allowed properties: ${allowed.join(', ')}.`
            );
        }
    }
};

// A required text field: string, trimmed, non-empty, and within the limit below.
// NOTE: this measures JavaScript string length, i.e. UTF-16 CODE UNITS. JSON
// Schema `maxLength` counts Unicode CODE POINTS, so these agree for BMP text but
// NOT for astral characters: an emoji is one code point and two code units, so
// this gate is the stricter one for such inputs. A client that mirrors the JSON
// Schema must not assume the two counts are identical; this module is
// authoritative at runtime.
const requiredText = (value: unknown, field: string, max: number): string => {
    if (typeof value !== 'string') {
        throw new HarnessError(`${field} must be a string.`);
    }

    const trimmed = value.trim();

    if (trimmed.length === 0) {
        throw new HarnessError(`${field} must not be empty.`);
    }

    if (trimmed.length > max) {
        throw new HarnessError(`${field} is ${trimmed.length} characters; the maximum is ${max}.`);
    }

    return trimmed;
};

// One option id: grammar + length. Kept separate so `recommended` and each
// option id cannot diverge.
const optionId = (value: unknown, field: string): string => {
    const id = requiredText(value, field, ACTION_REQUEST_LIMITS.optionIdMax);

    if (!OPTION_ID_PATTERN.test(id)) {
        throw new HarnessError(
            `${field} must contain only letters, digits, "_" or "-"; received "${id}".`
        );
    }

    return id;
};

// Validate ONE question body (the single form's whole argument object, or one
// `questions[]` entry) and return its canonical, detached value. `field` is the
// JSON path every message names, so the single form keeps the historical
// `actionRequest.…` sentences byte for byte and a batch item says exactly which
// index failed (`actionRequest.questions[2].options...`).
const validateQuestion = (
    value: Record<string, unknown>,
    field: string
): HarnessActionQuestion => {
    // allowCustom is intentionally absent from this list: it is not a model
    // argument, and sending it is a schema violation rather than a harmless extra.
    assertExactKeys(value, SINGLE_FORM_KEYS, field);

    const question = requiredText(
        value.question,
        `${field}.question`,
        ACTION_REQUEST_LIMITS.question
    );

    if (!Array.isArray(value.options)) {
        throw new HarnessError(`${field}.options must be an array.`);
    }

    if (
        value.options.length < ACTION_REQUEST_LIMITS.optionsMin ||
        value.options.length > ACTION_REQUEST_LIMITS.optionsMax
    ) {
        throw new HarnessError(
            `${field}.options must contain ${ACTION_REQUEST_LIMITS.optionsMin}-${ACTION_REQUEST_LIMITS.optionsMax} entries; received ${value.options.length}.`
        );
    }

    const options: HarnessActionOption[] = [];
    const seen = new Set<string>();

    for (let index = 0; index < value.options.length; index += 1) {
        const raw = value.options[index];
        const optionField = `${field}.options[${index}]`;

        if (!isPlainObject(raw)) {
            throw new HarnessError(`${optionField} must be an object.`);
        }

        assertExactKeys(raw, ['id', 'label', 'description'], optionField);

        const id = optionId(raw.id, `${optionField}.id`);

        if (seen.has(id)) {
            throw new HarnessError(`${optionField}.id duplicates option id "${id}".`);
        }
        seen.add(id);

        const label = requiredText(
            raw.label,
            `${optionField}.label`,
            ACTION_REQUEST_LIMITS.optionLabelMax
        );

        // Description is optional. When supplied it is trimmed; an all-whitespace
        // description is omitted rather than stored as an empty string, so the
        // canonical shape never carries meaningless detail.
        let description: string | undefined;
        if (raw.description !== undefined) {
            if (typeof raw.description !== 'string') {
                throw new HarnessError(`${optionField}.description must be a string.`);
            }

            const trimmed = raw.description.trim();
            if (trimmed.length > ACTION_REQUEST_LIMITS.optionDescriptionMax) {
                throw new HarnessError(
                    `${optionField}.description is ${trimmed.length} characters; the maximum is ${ACTION_REQUEST_LIMITS.optionDescriptionMax}.`
                );
            }

            if (trimmed.length > 0) description = trimmed;
        }

        options.push(
            description === undefined ? { id, label } : { id, label, description }
        );
    }

    const recommended = optionId(value.recommended, `${field}.recommended`);

    // No silent recommended fallback: a model that names a missing option is
    // told exactly what it did wrong and must retry.
    if (!seen.has(recommended)) {
        throw new HarnessError(
            `${field}.recommended "${recommended}" is not one of the supplied option ids: ${[...seen].join(', ')}.`
        );
    }

    return { question, recommended, options };
};

// Whether a key carries a VALUE on this object. A JSON call cannot send
// `undefined`, but a direct caller can, and such a key must read as "not this
// form" rather than as a form with a missing body.
const hasValue = (value: Record<string, unknown>, key: string): boolean =>
    Object.prototype.hasOwnProperty.call(value, key) && value[key] !== undefined;

// Validate the model-facing actionRequest arguments and return the CANONICAL
// arguments (without requestIds; the runtime mints those). The return value is a
// detached copy: the caller's arrays/objects are never aliased.
//
// FORM SELECTION is decided HERE, not by the JSON Schema: a provider may ignore
// `anyOf`, so exactly one form must be declared and every rule below is enforced
// on the chosen form only.
export function validateActionRequestParameters(value: unknown): ActionRequestParameters {
    if (!isPlainObject(value)) {
        throw new HarnessError('actionRequest parameters must be an object.');
    }

    // The union of both forms' top-level keys. An unknown key is rejected with
    // the full allowed list, so a model that invents a key sees both spellings.
    assertExactKeys(
        value,
        [...SINGLE_FORM_KEYS, BATCH_FORM_KEY],
        'actionRequest parameters'
    );

    const hasBatch = hasValue(value, BATCH_FORM_KEY);
    const hasSingle = SINGLE_FORM_KEYS.some((key) => hasValue(value, key));

    // Both or neither: the call does not name a form, so it cannot be answered.
    if (hasBatch === hasSingle) {
        throw new HarnessError(FORM_MISMATCH_MESSAGE);
    }

    if (!hasBatch) {
        // SINGLE — the historical form, validated with the historical field path
        // (`actionRequest.…`), so every existing error sentence is unchanged.
        return { kind: 'single', ...validateQuestion(value, 'actionRequest') };
    }

    // BATCH — `questions` only.
    if (!Array.isArray(value.questions)) {
        throw new HarnessError('actionRequest.questions must be an array.');
    }

    if (
        value.questions.length < ACTION_REQUEST_LIMITS.questionsMin ||
        value.questions.length > ACTION_REQUEST_LIMITS.questionsMax
    ) {
        throw new HarnessError(
            `actionRequest.questions must contain ${ACTION_REQUEST_LIMITS.questionsMin}-${ACTION_REQUEST_LIMITS.questionsMax} entries; received ${value.questions.length}.`
        );
    }

    const questions: HarnessActionQuestion[] = [];

    for (let index = 0; index < value.questions.length; index += 1) {
        const raw = value.questions[index];
        const field = `actionRequest.questions[${index}]`;

        if (!isPlainObject(raw)) {
            throw new HarnessError(`${field} must be an object.`);
        }

        questions.push(validateQuestion(raw, field));
    }

    return { kind: 'batch', questions };
}

// Validate one owner/host answer against the request it answers. `request` is
// expected to be the already-canonicalised value (validateActionRequestParameters
// plus a runtime-generated requestId); this function never mutates it.
export function validateActionChoice(
    value: unknown,
    request: HarnessActionRequest
): HarnessActionChoice {
    if (!isPlainObject(value)) {
        throw new HarnessError('actionRequest choice must be an object.');
    }

    const kind = value.kind;

    if (kind === 'option') {
        assertExactKeys(value, ['kind', 'optionId'], 'actionRequest option choice');

        const chosen = optionId(value.optionId, 'actionRequest.choice.optionId');
        const match = request.options.find((option) => option.id === chosen);

        // Choosing an id the model never offered is a programming error in the
        // host/UI, not a free-text answer: reject it instead of coercing.
        if (match === undefined) {
            throw new HarnessError(
                `actionRequest choice optionId "${chosen}" is not one of the request's option ids: ${request.options.map((option) => option.id).join(', ')}.`
            );
        }

        return { kind: 'option', optionId: chosen };
    }

    if (kind === 'custom') {
        assertExactKeys(value, ['kind', 'text'], 'actionRequest custom choice');

        const text = requiredText(
            value.text,
            'actionRequest.choice.text',
            ACTION_REQUEST_LIMITS.customTextMax
        );

        // `allowCustom` is a type-level `true` on HarnessActionRequest, so there
        // is no request-side flag to check here. A future host that wants to
        // forbid free text must reject it before calling this parser.
        return { kind: 'custom', text };
    }

    throw new HarnessError(
        'actionRequest choice.kind must be "option" or "custom".'
    );
}
