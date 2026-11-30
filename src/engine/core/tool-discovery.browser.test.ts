// T19 browser fallback contract (R10: preserve the browser/package surface).
//
// The browser build aliases `core/tool-source` to its stub, so
// `supportsToolCompilation` is false there and no filesystem or TypeScript compiler
// exists. Discovery must then answer from the GENERATED manifest (data only) and
// refuse a folder scan with an actionable error instead of pretending it scanned.
//
// This file mocks BOTH capability flags so the two branches are exercised on Node,
// where the real compiler is present. Everything else (`tool-manifest`) is real, so
// the assertions are against the shipped data.

import { describe, expect, it, vi } from 'vitest';

// The browser capability boundary: no source compiler, no scanner.
vi.mock('./tool-source', async (importOriginal) => {
    const actual = await importOriginal<typeof import('./tool-source')>();

    return {
        ...actual,
        supportsToolCompilation: false,
        resolveToolFolders: (): never => {
            throw new Error('browser build must not resolve tool folders');
        },
        discoverToolFolderSources: (): never => {
            throw new Error('browser build must not scan tool folders');
        }
    };
});

vi.mock('./tool-scan', async (importOriginal) => {
    const actual = await importOriginal<typeof import('./tool-scan')>();

    return { ...actual, supportsToolScan: false };
});

const { discoverToolMetadata } = await import('./tool-discovery');
const { BUILTIN_TOOL_DESCRIPTORS } = await import('./tool-manifest');

describe('browser discovery fallback', () => {
    it('returns the generated manifest as data', () => {
        const descriptors = discoverToolMetadata();

        expect(descriptors.map((descriptor) => descriptor.name)).toEqual(
            BUILTIN_TOOL_DESCRIPTORS.map((descriptor) => descriptor.name)
        );
        // 41 package rows: the 31 harness-owned runtime entries (21 before issue 0027
        // added the `threadDelete` door, 22 before the `knowledge` entry at order 95, 23
        // before the `sleep` entry at order 145, 24 before the `screenshot` entry at
        // order 255, 25 before the live-instance family at orders 256/257/258, and 28 before
        // the canvas family at orders 259/260/261)
        // plus the 10 presets (the 9 historical ones
        // plus the R3/R4 `download` entry, order 235).
        expect(descriptors).toHaveLength(41);
    });

    it('returns detached copies, not the manifest rows themselves', () => {
        const descriptors = discoverToolMetadata();

        expect(descriptors[0]).not.toBe(BUILTIN_TOOL_DESCRIPTORS[0]);
        expect(descriptors[0].metadata).not.toBe(BUILTIN_TOOL_DESCRIPTORS[0].metadata);
        expect(descriptors[0].metadata.tags).not.toBe(BUILTIN_TOOL_DESCRIPTORS[0].metadata.tags);
    });

    it('honours includePresets without touching the filesystem', () => {
        // 21 runtime rows + the `threadDelete` release door (issue 0027) + the
        // `knowledge` entry (order 95) + the `sleep` pause (order 145) + the
        // `screenshot` browser render (order 255) + the live-instance family
        // (`browser` 256, `userClick` 257, `userType` 258 — the 2026-11-29 task) + the canvas
        // family (`canvas` 259, `userDraw` 260, `userView` 261 — the 2026-11-30 brief) = 31.
        expect(discoverToolMetadata({ includePresets: false })).toHaveLength(31);
    });

    it('rejects a folder request with a clear unsupported error', () => {
        expect(() => discoverToolMetadata({ folders: ['/tmp/does-not-matter'] })).toThrow(
            'discoverToolMetadata cannot scan tool folders in this build: the browser root exposes prebuilt descriptors only. Construct the harness on Node to scan *.tool.ts folders.'
        );
    });
});
