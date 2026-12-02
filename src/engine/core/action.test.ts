// core/action.ts — strict actionRequest parsing (N3, batch T1 2026-12-02).
//
// Pinned contract:
//   - the model may NOT send `allowCustom` (custom answers are always allowed,
//     never a model switch);
//   - `recommended` must name a real option id: there is no silent fallback;
//   - ids/labels/question/custom text are trimmed and exact bounds are enforced;
//   - an owner choice must name an offered option id or carry 1-4000 chars of
//     custom text; unknown properties are rejected at every level;
//   - EXACTLY ONE form per call: the single form (`question`/`recommended`/
//     `options`) or the batch form (`questions`: 1-10 entries, each shaped like
//     the single form). Mixing them, sending neither, or sending 0/11 entries is
//     an explicit error that names both forms.

import { describe, expect, it } from 'vitest';
import { ACTION_REQUEST_LIMITS, validateActionChoice, validateActionRequestParameters } from './action';
import type { HarnessActionRequest } from '../types';

const request = (): HarnessActionRequest => ({
    requestId: 'req-1',
    question: 'Which file?',
    recommended: 'a',
    options: [
        { id: 'a', label: 'Alpha' },
        { id: 'b', label: 'Beta', description: 'Second choice' }
    ],
    allowCustom: true
});

// One canonical batch entry (the same shape as the single form). `id` keeps every
// entry legal on its own; the platform keeps the ids identical ACROSS questions on
// purpose, because uniqueness is scoped to ONE question.
const batchEntry = (index: number) => ({
    question: `Question ${index}?`,
    recommended: 'a',
    options: [
        { id: 'a', label: `A${index}` },
        { id: 'b', label: `B${index}` }
    ]
});

describe('validateActionRequestParameters', () => {
    it('returns a trimmed canonical single-form request with optional descriptions preserved', () => {
        const parsed = validateActionRequestParameters({
            question: '  Which file?  ',
            recommended: ' b ',
            options: [
                { id: ' a ', label: ' Alpha ', description: '  first  ' },
                { id: 'b', label: 'Beta', description: '   ' }
            ]
        });

        expect(parsed).toEqual({
            kind: 'single',
            question: 'Which file?',
            recommended: 'b',
            options: [
                { id: 'a', label: 'Alpha', description: 'first' },
                { id: 'b', label: 'Beta' }
            ]
        });
    });

    it('rejects allowCustom as an unknown model argument and names both forms', () => {
        expect(() =>
            validateActionRequestParameters({
                question: 'Q?',
                recommended: 'a',
                options: [
                    { id: 'a', label: 'A' },
                    { id: 'b', label: 'B' }
                ],
                allowCustom: true
            })
        ).toThrow(
            'actionRequest parameters has unknown property "allowCustom". Allowed properties: question, recommended, options, questions.'
        );
    });

    it('rejects an unknown recommended id instead of falling back', () => {
        expect(() =>
            validateActionRequestParameters({
                question: 'Q?',
                recommended: 'missing',
                options: [
                    { id: 'a', label: 'A' },
                    { id: 'b', label: 'B' }
                ]
            })
        ).toThrow(
            'actionRequest.recommended "missing" is not one of the supplied option ids: a, b.'
        );
    });

    it('enforces the 2-8 option count', () => {
        expect(() =>
            validateActionRequestParameters({
                question: 'Q?',
                recommended: 'a',
                options: [{ id: 'a', label: 'A' }]
            })
        ).toThrow('actionRequest.options must contain 2-8 entries; received 1.');

        expect(() =>
            validateActionRequestParameters({
                question: 'Q?',
                recommended: 'a',
                options: Array.from({ length: 9 }, (_, index) => ({
                    id: `o${index}`,
                    label: `Option ${index}`
                }))
            })
        ).toThrow('actionRequest.options must contain 2-8 entries; received 9.');
    });

    it('rejects duplicate ids after trimming', () => {
        expect(() =>
            validateActionRequestParameters({
                question: 'Q?',
                recommended: 'a',
                options: [
                    { id: 'a', label: 'A' },
                    { id: ' a ', label: 'Again' }
                ]
            })
        ).toThrow('actionRequest.options[1].id duplicates option id "a".');
    });

    it('rejects ids outside the provider-safe grammar and beyond 32 characters', () => {
        expect(() =>
            validateActionRequestParameters({
                question: 'Q?',
                recommended: 'a',
                options: [
                    { id: 'a', label: 'A' },
                    { id: 'bad id', label: 'B' }
                ]
            })
        ).toThrow(
            'actionRequest.options[1].id must contain only letters, digits, "_" or "-"; received "bad id".'
        );

        expect(() =>
            validateActionRequestParameters({
                question: 'Q?',
                recommended: 'a',
                options: [
                    { id: 'a', label: 'A' },
                    { id: 'o'.repeat(33), label: 'B' }
                ]
            })
        ).toThrow('actionRequest.options[1].id is 33 characters; the maximum is 32.');
    });

    it('enforces label, description and question bounds', () => {
        expect(() =>
            validateActionRequestParameters({
                question: 'Q?',
                recommended: 'a',
                options: [
                    { id: 'a', label: 'A' },
                    { id: 'b', label: ' ' }
                ]
            })
        ).toThrow('actionRequest.options[1].label must not be empty.');

        expect(() =>
            validateActionRequestParameters({
                question: 'Q?',
                recommended: 'a',
                options: [
                    { id: 'a', label: 'A' },
                    { id: 'b', label: 'B', description: 'd'.repeat(501) }
                ]
            })
        ).toThrow('actionRequest.options[1].description is 501 characters; the maximum is 500.');

        expect(() =>
            validateActionRequestParameters({
                question: 'q'.repeat(ACTION_REQUEST_LIMITS.question + 1),
                recommended: 'a',
                options: [
                    { id: 'a', label: 'A' },
                    { id: 'b', label: 'B' }
                ]
            })
        ).toThrow('actionRequest.question is 4001 characters; the maximum is 4000.');
    });
});

describe('validateActionRequestParameters — batch form', () => {
    it('accepts one question and returns the batch discriminant', () => {
        expect(validateActionRequestParameters({ questions: [batchEntry(1)] })).toEqual({
            kind: 'batch',
            questions: [
                {
                    question: 'Question 1?',
                    recommended: 'a',
                    options: [
                        { id: 'a', label: 'A1' },
                        { id: 'b', label: 'B1' }
                    ]
                }
            ]
        });
    });

    it('accepts ten questions, trims each entry, and keeps them in input order', () => {
        const questions = Array.from({ length: 10 }, (_, index) => batchEntry(index + 1));

        // One entry padded on every text field, to prove the batch path trims exactly
        // like the single path.
        questions[9] = {
            question: '  Question 10?  ',
            recommended: ' b ',
            options: [
                { id: ' a ', label: ' A10 ', description: '  tenth  ' },
                { id: 'b', label: 'B10', description: '   ' }
            ]
        };

        expect(validateActionRequestParameters({ questions })).toEqual({
            kind: 'batch',
            questions: questions.map((entry, index) =>
                index === 9
                    ? {
                          question: 'Question 10?',
                          recommended: 'b',
                          options: [
                              { id: 'a', label: 'A10', description: 'tenth' },
                              { id: 'b', label: 'B10' }
                          ]
                      }
                    : {
                          question: `Question ${index + 1}?`,
                          recommended: 'a',
                          options: [
                              { id: 'a', label: `A${index + 1}` },
                              { id: 'b', label: `B${index + 1}` }
                          ]
                      }
            )
        });
    });

    it('rejects zero and eleven questions with the 1-10 bound', () => {
        expect(() => validateActionRequestParameters({ questions: [] })).toThrow(
            'actionRequest.questions must contain 1-10 entries; received 0.'
        );

        expect(() =>
            validateActionRequestParameters({
                questions: Array.from({ length: 11 }, (_, index) => batchEntry(index + 1))
            })
        ).toThrow('actionRequest.questions must contain 1-10 entries; received 11.');
    });

    it('rejects a non-array questions value', () => {
        expect(() => validateActionRequestParameters({ questions: 'nope' })).toThrow(
            'actionRequest.questions must be an array.'
        );
    });

    it('rejects a mixed call and an empty call with one sentence naming both forms', () => {
        const mixed = {
            question: 'Q?',
            recommended: 'a',
            options: [
                { id: 'a', label: 'A' },
                { id: 'b', label: 'B' }
            ],
            questions: [batchEntry(1)]
        };
        const expected =
            'actionRequest parameters must declare exactly one form: question/recommended/options for ONE question, or questions for a batch of 1-10 independent questions; the two forms cannot be mixed.';

        expect(() => validateActionRequestParameters(mixed)).toThrow(expected);
        expect(() => validateActionRequestParameters({})).toThrow(expected);
    });

    it('rejects an unknown top-level key, including one beside a batch', () => {
        expect(() =>
            validateActionRequestParameters({ questions: [batchEntry(1)], allowCustom: true })
        ).toThrow(
            'actionRequest parameters has unknown property "allowCustom". Allowed properties: question, recommended, options, questions.'
        );
    });

    it('rejects a non-object entry and unknown keys inside an entry', () => {
        expect(() => validateActionRequestParameters({ questions: [null] })).toThrow(
            'actionRequest.questions[0] must be an object.'
        );

        expect(() =>
            validateActionRequestParameters({
                questions: [{ ...batchEntry(1), extra: true }]
            })
        ).toThrow(
            'actionRequest.questions[0] has unknown property "extra". Allowed properties: question, recommended, options.'
        );
    });

    it('enforces every per-question rule against that entry only', () => {
        expect(() =>
            validateActionRequestParameters({
                questions: [batchEntry(1), { ...batchEntry(2), recommended: 'z' }]
            })
        ).toThrow(
            'actionRequest.questions[1].recommended "z" is not one of the supplied option ids: a, b.'
        );

        expect(() =>
            validateActionRequestParameters({
                questions: [{ ...batchEntry(1), options: [{ id: 'a', label: 'A1' }] }]
            })
        ).toThrow(
            'actionRequest.questions[0].options must contain 2-8 entries; received 1.'
        );

        expect(() =>
            validateActionRequestParameters({
                questions: [
                    {
                        ...batchEntry(1),
                        options: [
                            { id: 'a', label: 'A1' },
                            { id: ' a ', label: 'Again' }
                        ]
                    }
                ]
            })
        ).toThrow('actionRequest.questions[0].options[1].id duplicates option id "a".');

        expect(() =>
            validateActionRequestParameters({
                questions: [
                    {
                        ...batchEntry(1),
                        question: 'q'.repeat(ACTION_REQUEST_LIMITS.question + 1)
                    }
                ]
            })
        ).toThrow(
            'actionRequest.questions[0].question is 4001 characters; the maximum is 4000.'
        );
    });

    it('scopes id uniqueness to one question, so two questions may reuse an id', () => {
        // Both entries use ids a/b: legal, because each card is answered independently.
        expect(
            validateActionRequestParameters({
                questions: [batchEntry(1), batchEntry(2)]
            })
        ).toEqual({
            kind: 'batch',
            questions: [
                {
                    question: 'Question 1?',
                    recommended: 'a',
                    options: [
                        { id: 'a', label: 'A1' },
                        { id: 'b', label: 'B1' }
                    ]
                },
                {
                    question: 'Question 2?',
                    recommended: 'a',
                    options: [
                        { id: 'a', label: 'A2' },
                        { id: 'b', label: 'B2' }
                    ]
                }
            ]
        });
    });
});

describe('validateActionChoice', () => {
    it('accepts a known option id', () => {
        expect(validateActionChoice({ kind: 'option', optionId: ' b ' }, request())).toEqual({
            kind: 'option',
            optionId: 'b'
        });
    });

    it('accepts trimmed custom text', () => {
        expect(validateActionChoice({ kind: 'custom', text: '  use src/a.ts  ' }, request())).toEqual({
            kind: 'custom',
            text: 'use src/a.ts'
        });
    });

    it('rejects an option id the request never offered', () => {
        expect(() => validateActionChoice({ kind: 'option', optionId: 'z' }, request())).toThrow(
            'actionRequest choice optionId "z" is not one of the request\'s option ids: a, b.'
        );
    });

    it('rejects empty and oversized custom text', () => {
        expect(() => validateActionChoice({ kind: 'custom', text: '   ' }, request())).toThrow(
            'actionRequest.choice.text must not be empty.'
        );

        expect(() =>
            validateActionChoice({ kind: 'custom', text: 'x'.repeat(4001) }, request())
        ).toThrow('actionRequest.choice.text is 4001 characters; the maximum is 4000.');
    });

    it('rejects unknown kinds and properties', () => {
        expect(() => validateActionChoice({ kind: 'maybe' }, request())).toThrow(
            'actionRequest choice.kind must be "option" or "custom".'
        );

        expect(() =>
            validateActionChoice({ kind: 'option', optionId: 'a', text: 'extra' }, request())
        ).toThrow(
            'actionRequest option choice has unknown property "text". Allowed properties: kind, optionId.'
        );
    });
});
