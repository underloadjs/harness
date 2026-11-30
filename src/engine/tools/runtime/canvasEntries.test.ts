// tools/runtime/canvasEntries.test.ts — the three canvas-family source entries
// (`canvas` 259, `userDraw` 260, `userView` 261): their literals, their startup discipline,
// and the one line of body each is allowed to have.
//
// WHY A LITERAL AT ALL, AND WHY IT HAS TO MATCH
// ----------------------------------------------------------------
// A `runtime/*.tool.ts` entry is compiled on its own: `scripts/check-package-tools.ts` asserts
// `dependencies: []` on the startup source record, so an entry may not import ANYTHING — not
// the factory that builds this tool, not a shared constant. Its `metadata` is therefore a copy,
// and a copy is a liability unless something pins it. That is this file: for each row, the entry
// literal must deep-equal the metadata `tools/canvas/index.ts` (or `tools/surface/index.ts` for
// `userView`) builds with the DEFAULT configuration, byte for byte. The one difference is
// `mode`, which lives in `metadata` for a configured door and in `registration` for an entry —
// the scanner reads the registration literal through the TypeScript AST and never executes the
// module, so the two halves are read by different readers.
//
// The literal is a FALLBACK, not the value a live model reads: at registration the harness
// replaces description, tags, schema and visibility with the configured operation's, which is
// how `canvas: { maxInstances: 4, maxWidth: 2048 }` says so in the sentence the model sees.
// Hence the two-sided pin below — the entry quotes the SHIPPED DEFAULTS (8 canvases, 4096 x
// 4096, 256 ops), and the configured sentences are pinned in ./../canvas/index.test.ts.
//
// WHAT ELSE IS FIXED HERE
// ----------------------------------------------------------------
//   - `activation: 'canvas'` on all three: the family registers only when `configuration.canvas`
//     is set, and it is one activation, not three, so a partial opt-in cannot leave a door
//     without its siblings;
//   - `sessionBound: true`, the browser precedent: every action addresses an instance of the
//     harness that minted the id, so a session-less call has no body to run and the server
//     answers 403 (§ src/server/api.ts reads this flag);
//   - the orders, against their neighbours: the two visual families stay adjacent (255
//     `screenshot`, 256-258 the browser family, 259-261 the canvas family), and within the
//     canvas family the rows go open -> draw -> look;
//   - the zero-import contract, asserted as the exact specifier list of the source text;
//   - the body, which is one indirection: `harness.runtime.<name>(context)` with the context
//     handed over untouched, and a refusal naming the tool when there is no harness.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { CANVAS_METADATA, USER_DRAW_METADATA } from '../canvas';
import { USER_VIEW_METADATA } from '../surface';
import {
    metadata as canvasMetadata,
    execute as canvasExecute,
    registration as canvasRegistration
} from './canvas.tool';
import {
    metadata as userDrawMetadata,
    execute as userDrawExecute,
    registration as userDrawRegistration
} from './userDraw.tool';
import {
    metadata as userViewMetadata,
    execute as userViewExecute,
    registration as userViewRegistration
} from './userView.tool';
import { registration as browserRegistration } from './browser.tool';
import { registration as userClickRegistration } from './userClick.tool';
import { registration as userTypeRegistration } from './userType.tool';

const sourceOf = (file: string): string =>
    readFileSync(fileURLToPath(new URL(file, import.meta.url)), 'utf8');

// The configured metadata, minus the field that moves into `registration` on an entry.
const withoutMode = (metadata: { mode?: string }): Record<string, unknown> => {
    const copy = { ...metadata } as Record<string, unknown>;

    delete copy.mode;

    return copy;
};

// The one line of body an entry is allowed: delegate to the harness closure, or refuse.
const delegation = (execute: (context: unknown) => unknown, runtimeKey: string, name: string): void => {
    const body = vi.fn(() => 'body-ran');
    const context = { harness: { runtime: { [runtimeKey]: body } } };

    expect(execute(context)).toBe('body-ran');

    // The context object is handed over UNTOUCHED: the closure reads `parameters`, `signal`,
    // `sessionId` and the tool id from it, and an entry that reshaped it would be re-deciding
    // what a tool call means.
    expect(body).toHaveBeenCalledTimes(1);
    expect(body.mock.calls[0][0]).toBe(context);

    // Without a harness there is no instance registry and no session, so the entry says so by
    // name rather than throwing a property access.
    expect(() => execute({})).toThrow(new Error(`${name} requires the live harness reference.`));
    expect(() => execute(undefined)).toThrow(new Error(`${name} requires the live harness reference.`));
};

describe('canvas family entries — the metadata literal is the configured one', () => {
    it('canvas: the default-configured fallback, byte for byte', () => {
        // `toEqual` on the whole object, not a field list: `visibility`, `tags`, the schema and
        // the description all reach the model, and a silent extra field is as wrong as a
        // missing one.
        expect(canvasMetadata).toEqual(withoutMode(CANVAS_METADATA));
        expect(canvasMetadata.description).toBe(CANVAS_METADATA.description);
        expect(canvasMetadata.parameters).toEqual(CANVAS_METADATA.parameters);
        expect(canvasMetadata.name).toBe('canvas');
        expect(canvasMetadata.visibility).toBe('searchable');

        // The fallback quotes the SHIPPED DEFAULTS, because that is the only configuration an
        // entry can honestly claim.
        expect(canvasMetadata.description).toContain('This harness keeps at most 8 live canvases at a time, each at most 4096 x 4096 pixels');
        expect(canvasMetadata.parameters).toMatchObject({
            properties: {
                width: { minimum: 64, maximum: 4_096 },
                height: { minimum: 64, maximum: 4_096 },
                background: { maxLength: 64 }
            },
            required: ['action'],
            additionalProperties: false
        });
    });

    it('userDraw: the default-configured fallback, byte for byte', () => {
        expect(userDrawMetadata).toEqual(withoutMode(USER_DRAW_METADATA));
        expect(userDrawMetadata.description).toBe(USER_DRAW_METADATA.description);
        expect(userDrawMetadata.parameters).toEqual(USER_DRAW_METADATA.parameters);
        expect(userDrawMetadata.name).toBe('userDraw');
        expect(userDrawMetadata.visibility).toBe('searchable');

        expect(userDrawMetadata.description).toContain('This harness takes at most 256 ops per call');
        expect(userDrawMetadata.parameters).toMatchObject({
            properties: {
                surfaceId: { pattern: '^(browser|canvas|game)-[0-9]+$' },
                ops: { minItems: 1, maxItems: 256 }
            },
            required: ['surfaceId', 'ops']
        });
    });

    it('userView: the default-configured fallback, byte for byte', () => {
        expect(userViewMetadata).toEqual(withoutMode(USER_VIEW_METADATA));
        expect(userViewMetadata.description).toBe(USER_VIEW_METADATA.description);
        expect(userViewMetadata.parameters).toEqual(USER_VIEW_METADATA.parameters);
        expect(userViewMetadata.name).toBe('userView');
        expect(userViewMetadata.visibility).toBe('searchable');

        // The static fallback promises no byte cap: only a configured harness may quote one, and
        // a number the host never set would be a ceiling this entry cannot enforce.
        expect(userViewMetadata.description).not.toContain('This harness caps');
        expect(userViewMetadata.description).toContain('the harness may withhold older duplicate views');
        expect(userViewMetadata.parameters).toMatchObject({
            properties: {
                surfaceId: { pattern: '^(browser|canvas|game)-[0-9]+$' },
                maxBytes: { minimum: 0 },
                timeoutMs: { minimum: 1_000, maximum: 120_000 }
            },
            required: ['surfaceId']
        });
    });

    it('keeps the load-bearing sentences in each description, so prose cannot be rewritten by accident', () => {
        // A model chooses tools by reading these strings; `toolRequest` scores a description
        // substring too. The clauses below are the contracts §5.1, §5.2 and §5.3 require the
        // description to carry, and they are what a standalone (harness-less) reader sees.
        expect(canvasMetadata.description).toContain('get its id, like "canvas-1"');
        expect(canvasMetadata.description).toContain('The scene is RETAINED between calls');
        expect(canvasMetadata.description).toContain('Drawing needs no browser');

        expect(userDrawMetadata.description).toContain('The batch is ATOMIC');
        expect(userDrawMetadata.description).toContain('This tool does NOT return the image');

        expect(userViewMetadata.description).toContain('Render a retained drawing surface');
        expect(userViewMetadata.description).toContain('the `revision` it depicts');
        expect(userViewMetadata.description).toContain('`yarn playwright install chromium`');
    });
});

describe('canvas family entries — registration', () => {
    it('registers all three on the canvas activation, session-bound, never always-declared', () => {
        // Each literal, whole: these seven fields ARE the registration policy, and a new one
        // (a `pendingOnly`, a `control`) has to be a deliberate edit here.
        expect(canvasRegistration).toEqual({
            group: 'runtime',
            activation: 'canvas',
            mode: 'sync',
            order: 259,
            sessionBound: true,
            alwaysDeclared: false,
            listed: true
        });
        expect(userDrawRegistration).toEqual({
            group: 'runtime',
            activation: 'canvas',
            mode: 'sync',
            order: 260,
            sessionBound: true,
            alwaysDeclared: false,
            listed: true
        });
        expect(userViewRegistration).toEqual({
            group: 'runtime',
            activation: 'canvas',
            mode: 'sync',
            order: 261,
            sessionBound: true,
            alwaysDeclared: false,
            listed: true
        });
    });

    it('carries the mode the configured door carries, on the row that declares it', () => {
        // SYNC on all three: every one of them is an instance call whose result the next call
        // needs (the id, the revision, the image), so the round cannot continue without it.
        expect(canvasRegistration.mode).toBe(CANVAS_METADATA.mode);
        expect(userDrawRegistration.mode).toBe(USER_DRAW_METADATA.mode);
        expect(userViewRegistration.mode).toBe(USER_VIEW_METADATA.mode);
        expect(CANVAS_METADATA.mode).toBe('sync');
    });

    it('slots the family next to the live-instance family, in door order', () => {
        // 255 `screenshot`, then the browser family 256-258, then this family 259-261: two
        // visual families that stay neighbours in the catalogue, and inside this one the rows
        // read open -> draw -> look.
        expect(browserRegistration.order).toBe(256);
        expect(userClickRegistration.order).toBe(257);
        expect(userTypeRegistration.order).toBe(258);
        expect([canvasRegistration.order, userDrawRegistration.order, userViewRegistration.order]).toEqual([
            259,
            260,
            261
        ]);
    });
});

describe('canvas family entries — startup discipline and body', () => {
    it('imports nothing, so the startup source record stays empty', () => {
        // The exact specifier list is the statement of the contract
        // `scripts/check-package-tools.ts` asserts as `dependencies: []`. Not even a TYPE-only
        // import: `ToolContext` would be a resolved specifier in the record.
        for (const file of ['./canvas.tool.ts', './userDraw.tool.ts', './userView.tool.ts']) {
            const specifiers = [...sourceOf(file).matchAll(/from '([^']+)'/g)].map((match) => match[1]);

            expect(specifiers, file).toEqual([]);
        }
    });

    it('runs the harness closure with the context it was handed, and refuses without one', () => {
        delegation(canvasExecute, 'canvas', 'canvas');
        delegation(userDrawExecute, 'userDraw', 'userDraw');
        delegation(userViewExecute, 'userView', 'userView');
    });
});
