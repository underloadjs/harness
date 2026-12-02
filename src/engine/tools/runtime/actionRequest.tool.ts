// actionRequest — standalone baseline entry; runtime dispatch owns the owner run.
import type { CoreToolMetadata } from '../../core';

// N3 owner interaction and private history forks. Both are CONDITIONAL core
// tools (registered only when interaction/forks are configured), like
// toolCancel, so they are deliberately not part of coreToolMetadata().
export const ACTION_REQUEST_NAME = 'actionRequest';

// N3 owner interaction. The model MUST offer alternatives and a recommendation,
// and the owner can ALWAYS answer with free text; there is deliberately no
// `allowCustom` argument for the model to switch off. The description states the
// recommendation contract because the model reads the description, not this file.
//
// D2/D4 (2026-12-02) — two runtime facts the MODEL must know, so they live in the
// description rather than only in the docs:
//   - a child/delegated run's question can be answered by an automatic owner fork
//     (an LLM), and `answeredBy: "auto"` says so;
//   - there is NO timeout. A pending question is settled only by an owner answer,
//     `toolCancel`, an abort, the end of the run, or session teardown, so waiting
//     for a clock is waiting forever. The model-facing sentence deliberately avoids
//     the substring "time" (e.g. "timeout"): discovery scores a name/description
//     substring hit, and the recorded toolRequest discovery case in
//     src/server/api.test.ts pins that a `{"tags":["time"]}` query must NOT enable
//     actionRequest. Say "no deadline and no clock" instead.
//
// D4 (2026-12-02) — the runtime counts JS `String.length`, i.e. UTF-16 CODE UNITS,
// while a JSON Schema `maxLength` counts Unicode CODE POINTS. The gate is the
// stricter one for astral text (core/action.ts:125-148), so every model-facing
// text bound states its unit explicitly; a schema-legal 4,000-emoji question must
// not be advertised as accepted. The wording is repeated per bounded field because
// a provider may project only a property description, and stated once at the top
// so the whole schema is unambiguous. Kept in sync with the Rust mirror
// (packages/typecrate/harness/src/action_wire.rs:21-23, UTF-16 by design).
export const ACTION_REQUEST_METADATA: CoreToolMetadata = {
    name: ACTION_REQUEST_NAME,
    description:
        'Ask the owner bounded questions when the request is genuinely ambiguous and guessing would be unsafe or wasteful. All length limits in this schema are UTF-16 code units rather than Unicode code points, so one astral character such as an emoji counts as 2. For ONE question supply `question`, 2-8 distinct options (each an id plus a short label and optional description), and `recommended` set to the id of the option you suggest. For 1-10 INDEPENDENT questions in one go supply `questions: [...]`, each entry shaped exactly like the single form; every question becomes its own card and the run resumes only after EVERY question is answered. Never mix the two forms. The owner may still answer any question with free text, so never assume your recommendation was accepted; the tool result tells you exactly which answer was chosen. Never use this for a decision you can make safely yourself. A child or delegated run\'s question may be answered automatically by an owner fork (an LLM reading that owner\'s history); such an answer is real, and `answeredBy: "auto"` in the result means exactly that. A pending question has no deadline and no clock: it is settled only by an owner answer, `toolCancel`, an abort, the end of the run, or session teardown, and the run stays paused until then.',
    tags: ['question', 'ask', 'clarify', 'owner', 'user', 'choice', 'interaction'],
    // R9-R11 demand discovery: searchable, so the model finds it through toolRequest
    // and enables it for this session instead of seeing it declared on every request.
    // Registration itself is unchanged (the entry still joins the harness registry),
    // so toolRequest always has something to surface.
    visibility: 'searchable',
    // TWO FORMS, ONE WIRE SHAPE (T1 2026-12-02). Every single-form property is the
    // historical declaration byte for byte; `questions` is the batch spelling, and a
    // top-level `anyOf` states that exactly one form is expected. NO top-level
    // `required`: neither form may be forced on the other. The runtime validator
    // (core/schema-validation.ts) treats `anyOf` as an unknown keyword, so the
    // authoritative form check is core/action.ts `validateActionRequestParameters`,
    // which rejects a mixed or empty call and every per-question rule.
    parameters: {
        type: 'object',
        properties: {
            question: {
                type: 'string',
                minLength: 1,
                maxLength: 4000,
                description:
                    'The one question to ask. Be specific about the decision and why it matters. Maximum 4000 UTF-16 code units (one astral character such as an emoji counts as 2).'
            },
            recommended: {
                type: 'string',
                minLength: 1,
                maxLength: 32,
                pattern: '^[A-Za-z0-9_-]+$',
                description:
                    'Id of the option you recommend, at most 32 UTF-16 code units (one astral character such as an emoji counts as 2). MUST exactly match one of the supplied option ids; an unknown id is rejected (there is no automatic fallback).'
            },
            options: {
                type: 'array',
                minItems: 2,
                maxItems: 8,
                description:
                    'Alternative answers, 2-8 entries with unique ids. The owner can still reply with free text.',
                items: {
                    type: 'object',
                    properties: {
                        id: {
                            type: 'string',
                            minLength: 1,
                            maxLength: 32,
                            pattern: '^[A-Za-z0-9_-]+$',
                            description:
                                'Stable id, 1-32 UTF-16 code units of letters, digits, "_" or "-" (one astral character such as an emoji counts as 2). Unique within this request.'
                        },
                        label: {
                            type: 'string',
                            minLength: 1,
                            maxLength: 120,
                            description:
                                'Short human-visible label, 1-120 UTF-16 code units (one astral character such as an emoji counts as 2).'
                        },
                        description: {
                            type: 'string',
                            maxLength: 500,
                            description:
                                'Optional supporting detail, at most 500 UTF-16 code units (one astral character such as an emoji counts as 2).'
                        }
                    },
                    required: ['id', 'label'],
                    additionalProperties: false
                }
            },
            questions: {
                type: 'array',
                minItems: 1,
                maxItems: 10,
                description:
                    'Batch form: 1-10 independent questions asked in ONE call. Each entry has the same {question, recommended, options} shape as the single form and the same limits in UTF-16 code units: 4000 per question, 2-8 options, 32 per id, 120 per label and 500 per option description (one astral character such as an emoji counts as 2). Every entry becomes its own card and the run resumes only after EVERY entry is answered. Do not send question/recommended/options alongside this key.',
                items: {
                    type: 'object',
                    properties: {
                        question: {
                            type: 'string',
                            minLength: 1,
                            maxLength: 4000,
                            description:
                                'One question of the batch. Be specific about the decision and why it matters. Maximum 4000 UTF-16 code units (one astral character such as an emoji counts as 2).'
                        },
                        recommended: {
                            type: 'string',
                            minLength: 1,
                            maxLength: 32,
                            pattern: '^[A-Za-z0-9_-]+$',
                            description:
                                'Id of the option you recommend for THIS question, at most 32 UTF-16 code units (one astral character such as an emoji counts as 2). MUST exactly match one of this entry\'s option ids; an unknown id is rejected.'
                        },
                        options: {
                            type: 'array',
                            minItems: 2,
                            maxItems: 8,
                            description:
                                'Alternative answers for THIS question, 2-8 entries with unique ids inside the entry. The owner can still reply with free text.',
                            items: {
                                type: 'object',
                                properties: {
                                    id: {
                                        type: 'string',
                                        minLength: 1,
                                        maxLength: 32,
                                        pattern: '^[A-Za-z0-9_-]+$',
                                        description:
                                            'Stable id, 1-32 UTF-16 code units of letters, digits, "_" or "-" (one astral character such as an emoji counts as 2). Unique within this question.'
                                    },
                                    label: {
                                        type: 'string',
                                        minLength: 1,
                                        maxLength: 120,
                                        description:
                                            'Short human-visible label, 1-120 UTF-16 code units (one astral character such as an emoji counts as 2).'
                                    },
                                    description: {
                                        type: 'string',
                                        maxLength: 500,
                                        description:
                                            'Optional supporting detail, at most 500 UTF-16 code units (one astral character such as an emoji counts as 2).'
                                    }
                                },
                                required: ['id', 'label'],
                                additionalProperties: false
                            }
                        }
                    },
                    required: ['question', 'recommended', 'options'],
                    additionalProperties: false
                }
            }
        },
        // Exactly one form: the batch key, or the complete single form. A call
        // that sends both (or neither) is rejected by the parser with a sentence
        // naming both forms; this keyword tells a schema-aware provider the same.
        anyOf: [
            { required: ['questions'] },
            { required: ['question', 'recommended', 'options'] }
        ],
        additionalProperties: false
    }
};

export const metadata = ACTION_REQUEST_METADATA;
// Harness registration policy (T19 / R9). A SEPARATE literal from `metadata`:
// these fields are harness bookkeeping, not part of the Tool wire contract, so
// they never reach the schema a model sees. `../../core/tool-discovery.ts` READS
// this literal through the TypeScript AST (it never executes the module), so the
// activation/order/flags here are what actually drive registration.
export const registration = {
    group: 'runtime',
    activation: 'interaction',
    // T2/R2: SYNC — the question is directed AT the owner, so the run that raised it has
    // nothing to look at until the answer lands. The Rust mirror states the same
    // semantics (packages/typecrate/harness/src/store/actions.rs:7-13: "the run
    // that raised the question is blocked inside the tool call until its owner answers"),
    // and the host integration contract is the run-level hold, not a placeholder turn:
    // while this run owns an unsettled request the turn loop issues NO further model
    // request (see `waitForActionRequests` in ../harness.ts), so the pending card stays
    // the only thing on screen and the model never answers its own question with a
    // `{"status":"pending"}` placeholder. A batch of questions in one message therefore
    // costs ONE turn after the last answer, which is the normal sync-group contract.
    //
    // It is deliberately NOT a block on a thread or a lane: the owner fork that answers a
    // CHILD request is a distinct agent (actor key `branch:<id>`, its own scope), and the
    // hold is per run, so a child never waits on itself and a lane never head-of-lines.
    mode: 'sync',
    order: 140,
    sessionBound: true,
    alwaysDeclared: false,
    listed: true,
    control: 'action'
} as const;

export const execute = () => {
    throw new Error(
        'actionRequest requires the harness run that owns the conversation; call it from a model tool call.'
    );
};
