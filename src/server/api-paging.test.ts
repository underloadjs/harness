// The request-admission half of paging: the page default stays 25, but there is no
// service-enforced maximum page size any more. A `limit` above the old 100 cap is a valid
// safe integer and returns every available row.

import { describe, expect, it } from 'vitest';
import { HARNESS_PAGE_LIMIT } from '../engine/shared/harness-api';
import { HttpError } from './api-errors';
import { resolveLimit, slicePage } from './api-paging';

describe('paging admission limits', () => {
    it('keeps the contract default at 25', () => {
        expect(HARNESS_PAGE_LIMIT).toEqual({ min: 1, default: 25, max: 9007199254740991 });
        expect(resolveLimit(undefined)).toBe(25);
        expect(resolveLimit(null)).toBe(25);
    });

    it('accepts explicit limits above the old 100 cap', () => {
        expect(resolveLimit('101')).toBe(101);
        expect(resolveLimit(150)).toBe(150);
        expect(resolveLimit(500)).toBe(500);
        expect(resolveLimit(Number.MAX_SAFE_INTEGER)).toBe(Number.MAX_SAFE_INTEGER);
    });

    it('returns every available item when the requested limit exceeds the collection', () => {
        const entries = Array.from({ length: 120 }, (_, index) => index);

        expect(slicePage(entries, 0, 150)).toEqual({ items: entries, next: null });
        expect(slicePage(entries, 0, HARNESS_PAGE_LIMIT.max)).toEqual({ items: entries, next: null });
    });

    it('refuses zero, non-safe, and non-numeric limits by naming the contract bounds', () => {
        const message = `Query parameter "limit" must be an integer between 1 and ${HARNESS_PAGE_LIMIT.max}.`;

        for (const value of [0, '0', -1, Number.MAX_SAFE_INTEGER + 1, 'nope', true]) {
            let thrown: unknown;

            try {
                resolveLimit(value);
            } catch (error) {
                thrown = error;
            }

            expect(thrown).toBeInstanceOf(HttpError);
            expect({ status: (thrown as HttpError).status, message: (thrown as HttpError).message }).toEqual({
                status: 400,
                message
            });
        }
    });
});
