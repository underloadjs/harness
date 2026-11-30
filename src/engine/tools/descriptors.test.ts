// T24 + T27: the Node tool catalogue is DERIVED LIVE, not read from the generated
// manifest, AND its bodies are compiled from the SAME live entries.
//
// T24 (catalogue): the library scanned `tools/**/*.tool.ts` while
// `presetTools`/`PRESET_TOOLS`/the server shared catalogue served the STALE
// generated rows, so a brand-new entry was registered by `harness({})` but
// invisible (and unloadable) in the catalogue.
//
// T27 (bodies): a manifest-KNOWN label kept the generated `import()` chunk, so one
// row was described by two revisions — live-scan metadata, built-chunk body. Editing
// `src/tools/**/*.tool.ts` without `npm run tools:manifest` + `vite build` served the
// OLD body. `loadPresetTool` now compiles every source-backed row's editable
// `sourcePath`, so metadata and executable body are one revision for every label.
//
// What is mocked here, and why it is the honest simulation of a stale manifest:
//   `../core/tool-manifest` is replaced with the REAL rows MINUS `syntax` —
//   exactly the bytes a manifest generated before `syntax.tool.ts` existed
//   would contain — with `read`'s metadata doctored to stale values. Its
//   generated loader is POISONED: on a source-backed (Node) catalogue reaching it at
//   all is the regression, so it records the label and throws instead of loading a
//   possibly-obsolete build artifact. The filesystem is NOT mocked, so the live
//   scanner sees the real entries. Nothing is written into the package source tree:
//   a fixture `.tool.ts` there would be picked up by every other test in this package.
//
// Deterministic throughout: exact arrays, exact metadata objects, an exact loader
// call log (always empty here), and executions whose results are literals.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it, vi } from 'vitest';
// `read` returns a branded envelope (core/tool-text.ts): the machine result the compiled
// body produces is under `content`, exactly as the harness peels it before delivery.
import { unwrapToolResult } from '../index';
// The delivery cap the tool reports as `contentBudget` and the budget `boundToolResult`
// measures against are THE SAME number (F8): imported, never re-typed, so a cap change
// lands in this pin without a second edit. `modelPayloadBytes` is the budget currency
// itself, so the byte pins below are derived with the producer's own measure.
import { MODEL_TOOL_RESULT_BUDGET_BYTES, modelPayloadBytes } from '../core';

// Every generated-loader label this process resolves, in call order. A source-backed
// catalogue must keep this empty: the generated loader is a BUILD ARTIFACT.
const generatedLoads = vi.hoisted(() => [] as string[]);

// The stale-manifest simulation (see the header). `syntax` is a SHIPPED preset,
// so this is a real row disappearing from the generated table while its file stays on
// disk — the precise T24 failure mode, with no invented tool. `read` keeps its
// row but carries STALE metadata, which proves the catalogue reads the ENTRY, not the
// manifest, when both exist. The loader is poisoned for the same reason: T27 says a
// Node catalogue never executes a generated chunk.
vi.mock('../core/tool-manifest', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../core/tool-manifest')>();

    return {
        ...actual,
        BUILTIN_TOOL_DESCRIPTORS: actual.BUILTIN_TOOL_DESCRIPTORS.filter(
            (descriptor) => descriptor.name !== 'syntax'
        ).map((descriptor) =>
            descriptor.name === 'read'
                ? {
                      ...descriptor,
                      metadata: {
                          ...descriptor.metadata,
                          description: 'STALE MANIFEST DESCRIPTION',
                          tags: ['stale', 'manifest']
                      }
                  }
                : descriptor
        ),
        loadDiscoveredTool: async (label: string) => {
            generatedLoads.push(label);
            // Poisoned on purpose: a source-backed catalogue compiles `sourcePath`,
            // so any call here means a body would have come from an older build.
            throw new Error(
                `The generated tool chunk must not be used for a source-backed catalogue (label "${label}").`
            );
        }
    };
});

const { BUILTIN_TOOL_DESCRIPTORS } = await import('../core/tool-manifest');
const {
    EXTERNAL_DESCRIPTORS,
    PRESET_DESCRIPTORS,
    RUNTIME_DESCRIPTORS,
    TOOL_DESCRIPTORS,
    descriptorMetadata,
    descriptorOf,
    descriptorSourcePath,
    isAlwaysDeclared,
    isCoreRegistered,
    loadPresetTool
} = await import('./descriptors');
const { PRESET_TOOL_NAMES, PRESET_TOOLS } = await import('./catalogue');
const { presetTools } = await import('./index');

// The full package catalogue, in registration order. Duplicated literally on
// purpose: this is the contract a stale manifest must not be able to shorten.
const ALL_PACKAGE_NAMES = [
    'toolRegistry',
    'toolRequest',
    'toolList',
    'toolManage',
    'toolCreate',
    'records',

    'tasks',
    'profiles',
    'chapters',
    'locations',
    'knowledge',
    'agentManage',
    'agentResult',
    'delegate',
    'threadFork',
    'actionRequest',
    // The wall-clock pause (2026-11-19): `order: 145`, so it registers after
    // actionRequest (140) and before toolCancel (150).
    'sleep',
    'toolCancel',
    'syntax',
    'read',
    'write',
    'edit',
    'files',
    'glob',
    'grep',
    'shell',
    'gitDiff',
    // R3/R4 core byte retrieval: registered always, declared core, order 235.
    'download',
    'search',
    'fetch',
    // The browser render (2026-11-28): `order: 255`, activation `browser`, so it
    // registers immediately after `fetch` (250).
    'screenshot',
    // Issue 0027: the 'threads'-group release door, order 255.
    'threadDelete',
    // The live-instance family (2026-11-29 browser-instance task), same activation as
    // `screenshot`. `order` is the primary key of registration order, so 256/257/258 land
    // right after the 255 rows above: open the instance, click in it, type into it.
    'browser',
    'userClick',
    'userType',
    // The canvas family (2026-11-30 canvas-tool brief §5/§10.6): `canvas` 259 sorts right
    // after `userType` 258, `userDraw` 260 shares its `order` with `threadSend` and loses the
    // label tie-break to it, and `userView` 261 closes the family before `threadRead` 265.
    'canvas',
    'threadSend',
    'userDraw',
    'userView',
    'threadRead',
    'threadList'
];

const PRESET_NAMES = [
    'syntax',
    'read',
    'write',
    'edit',
    'files',
    'glob',
    'grep',
    'shell',
    'gitDiff',
    'download'
];

// Scratch fixtures live under the repo-root Temp/ (AGENTS.md), never OS temp.
const PACKAGE_ROOT = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..');
const SCRATCH_ROOT = path.join(PACKAGE_ROOT, '..', '..', '..', 'Temp', 't27', 'catalogue-fixtures');

afterAll(() => {
    fs.rmSync(SCRATCH_ROOT, { recursive: true, force: true });
});

describe('live Node descriptor catalogue (T24)', () => {
    it('is not shortened by a stale generated manifest', () => {
        // The mock really is stale: the generated table no longer knows syntax.
        expect(BUILTIN_TOOL_DESCRIPTORS.map((descriptor) => descriptor.name)).not.toContain(
            'syntax'
        );
        // The generated manifest ships 41 package rows (the historical entries, plus
        // the `threadDelete` runtime entry at order 255, the `knowledge`
        // runtime entry at order 95, the `sleep` runtime entry at order 145, the
        // `screenshot` browser render at order 255, the live-instance family of the
        // 2026-11-29 browser-instance task — `browser` 256, `userClick` 257, `userType`
        // 258 — and the canvas family of the 2026-11-30 brief — `canvas` 259, `userDraw` 260,
        // `userView` 261); the
        // filter above removes `syntax`, so 40 is the stale table this simulation really
        // contains. Kept exact on purpose: a row count that silently moves is how a
        // new `.tool.ts` stops being covered by this file.
        expect(BUILTIN_TOOL_DESCRIPTORS).toHaveLength(40);

        // The live scan still reports the whole package tree, in scan order. The
        // generated table is one row shorter: it lost `syntax` to the filter above.
        expect(TOOL_DESCRIPTORS.map((descriptor) => descriptor.name)).toEqual(ALL_PACKAGE_NAMES);
        expect(PRESET_TOOL_NAMES).toEqual(PRESET_NAMES);
        expect(Object.keys(presetTools)).toEqual(PRESET_NAMES);
    });

    it('reads entry literals, not stale manifest metadata, for a row both know', () => {
        // read EXISTS in the stale manifest, with a doctored description/tags.
        // The catalogue must publish the entry's own literal: the manifest is a
        // build artifact and can be arbitrarily old. Comparing against the entry's
        // exported constant is the exact statement of that contract (importing a
        // `.tool` module is safe in this Node test and is what pins the equality).
        const staleRow = BUILTIN_TOOL_DESCRIPTORS.find(
            (descriptor) => descriptor.name === 'read'
        );
        expect(staleRow?.metadata.description).toBe('STALE MANIFEST DESCRIPTION');
        expect(staleRow?.metadata.tags).toEqual(['stale', 'manifest']);

        return import('./files/read.tool').then((entry) => {
            expect(PRESET_TOOLS.read).toEqual({
                name: entry.FILE_READ_METADATA.name,
                description: entry.FILE_READ_METADATA.description,
                tags: [...entry.FILE_READ_METADATA.tags],
                parameters: entry.FILE_READ_METADATA.parameters,
                visibility: entry.FILE_READ_METADATA.visibility
            });
            expect(PRESET_TOOLS.read.tags).toEqual(['files', 'read', 'filesystem']);
            expect(descriptorOf('read')!.metadata.tags).toEqual([
                'files',
                'read',
                'filesystem'
            ]);
        });
    });

    it('derives the exact descriptor row of a manifest-unknown entry', () => {
        // Field-for-field against the entry's own literals; the whole row is
        // asserted, not a subset, so a drifted projection fails here.
        expect(descriptorOf('syntax')).toEqual({
            name: 'syntax',
            metadata: PRESET_TOOLS.syntax,
            sourcePath: 'tools/syntax/syntax.tool.ts',
            label: 'tools/syntax/syntax.tool.ts',
            origin: 'package',
            group: 'preset',
            activation: 'always',
            order: 160,
            sessionBound: false,
            listed: false,
            alwaysDeclared: false
        });
        expect(descriptorSourcePath('syntax')).toBe('tools/syntax/syntax.tool.ts');
    });

    it('lists the new grep row beside glob, and write in fileWrite\'s slot', () => {
        // R1/R2 registration contract: the rename kept every historical `order` slot
        // (read 170, write 180, edit 190, files 200, glob 210, syntax 160) and grep
        // sits at 215, directly beside the name search, so discovery order does not
        // move for anything else.
        expect(descriptorOf('grep')).toEqual({
            name: 'grep',
            metadata: PRESET_TOOLS.grep,
            sourcePath: 'tools/files/grep.tool.ts',
            label: 'tools/files/grep.tool.ts',
            origin: 'package',
            group: 'preset',
            activation: 'always',
            order: 215,
            sessionBound: false,
            listed: false,
            alwaysDeclared: false
        });

        expect(descriptorSourcePath('write')).toBe('tools/files/write.tool.ts');
        expect(descriptorSourcePath('glob')).toBe('tools/files/glob.tool.ts');
        expect(descriptorOf('write')!.order).toBe(180);
        expect(descriptorOf('glob')!.order).toBe(210);
        expect(descriptorOf('grep')!.order).toBe(215);

        // Both search presets are core, so a fresh harness declares grep without any
        // toolRequest round.
        expect(descriptorMetadata('grep').visibility).toBe('core');
        expect(descriptorMetadata('glob').visibility).toBe('core');
    });

    it('agrees with the harness, which registers the same fresh entry', async () => {
        // The whole point of the correction: catalogue and harness must not disagree.
        // The harness scans on construction, so the entry it registers is exactly the
        // row the catalogue publishes — no manifest involved on either side.
        const { agent, harness } = await import('../harness');

        const writer = harness({
            agents: {
                writer: agent({
                    model: 'test/model',
                    stream: async function* () {
                        return;
                    }
                })
            }
        });

        expect(writer.tools.syntax).toBeDefined();
        expect(writer.tools.syntax.description).toBe(PRESET_TOOLS.syntax.description);
        expect(writer.tools.syntax.tags).toEqual([
            'code',
            'syntax',
            'javascript',
            'typescript',
            'json',
            'python',
            'validation'
        ]);
        // Registered from the same editable entry the catalogue lists.
        expect(writer.toolSource('syntax')?.sourcePath).toBe(
            'tools/syntax/syntax.tool.ts'
        );
        await expect(
            writer.executeTool('syntax', { code: 'let x = 1;', language: 'javascript' })
        ).resolves.toBe(true);
    });

    it('keeps the preset and runtime projections disjoint and correctly grouped', () => {
        expect(PRESET_DESCRIPTORS.map((descriptor) => descriptor.name)).toEqual(PRESET_NAMES);
        // RUNTIME_DESCRIPTORS is the server's listable core set: `listed !== false`
        // and no session-only capability rows.
        expect(RUNTIME_DESCRIPTORS.map((descriptor) => descriptor.name)).toEqual([
        'toolRegistry',
        'toolRequest',
        'toolList',
        'toolManage',
        'toolCreate',
        'records',

        'tasks',
        'profiles',
        'chapters',
        'locations',
        'knowledge',
        'agentManage',
        'agentResult',
        // `sleep` is listable (`listed: true`) with a BASELINE activation ('always'),
        // so it keeps descriptor order — after agentResult (110), before the
        // capability rows the ordering puts last.
        'sleep',
        'delegate',
        'actionRequest',
        'threadFork',
        // The browser render is listable (`listed: true`) with the `browser`
        // activation, the second-to-LAST entry of `ACTIVATION_ORDER` (descriptors.ts:304-320),
        // so it sorts after every capability row except the canvas family. The 2026-11-29
        // live-instance family joined that same activation and sorts after `screenshot` by its
        // own `order` values (256/257/258): open the instance, click in it, type in it.
        'screenshot',
        'browser',
        'userClick',
        'userType',
        // The canvas family (2026-11-30 brief §10.1) is listable too and its activation is the
        // LAST entry of `ACTIVATION_ORDER`, so the three rows close the list in `order`
        // sequence: mint the surface, draw on it, look at it.
        'canvas',
        'userDraw',
        'userView',
        ]);
        // A package catalogue can never contain a host-folder row.
        expect(EXTERNAL_DESCRIPTORS).toEqual([]);
    });

    it('classifies rows from their own registration literals', () => {
        const row = (name: string) => {
            const descriptor = descriptorOf(name);
            expect(descriptor).toBeDefined();
            return descriptor!;
        };

        // R9-R11: `isCoreRegistered` is the DECLARED projection, so it now respects
        // visibility. toolRegistry is always-registered but searchable, so it is in
        // neither core list. toolCreate was demoted with it.
        expect(isCoreRegistered(row('toolRegistry'))).toBe(false);
        expect(isAlwaysDeclared(row('toolRegistry'))).toBe(false);
        expect(isCoreRegistered(row('toolCreate'))).toBe(false);
        expect(isAlwaysDeclared(row('toolCreate'))).toBe(false);
        // Capability rows are neither.
        expect(isCoreRegistered(row('delegate'))).toBe(false);
        expect(isAlwaysDeclared(row('delegate'))).toBe(false);
    });

    it('executes a manifest-unknown preset through its editable source', async () => {
        // No generated `import()` branch exists for this label, so the loader must
        // compile it from source instead of rejecting with
        // `No generated tool loader for ...`. This is the half that made the T24 bug
        // visible to a caller rather than just to a catalogue listing.
        expect(presetTools.syntax.description).toBe(PRESET_TOOLS.syntax.description);
        expect(presetTools.syntax.tags).toEqual([
            'code',
            'syntax',
            'javascript',
            'typescript',
            'json',
            'python',
            'validation'
        ]);

        await expect(
            presetTools.syntax({ code: 'const a = 1;', language: 'javascript' })
        ).resolves.toBe(true);

        // The generated loader was never consulted for it: source compilation was
        // used, exactly once per call (the proxy caches a successful resolve).
        expect(generatedLoads).toEqual([]);

        // `loadPresetTool` is the same seam the proxy uses; a direct call resolves
        // to a callable Tool carrying the entry's own metadata.
        const loaded = await loadPresetTool('syntax');
        expect(loaded.name).toBe('syntax');
        expect(loaded.description).toBe(PRESET_TOOLS.syntax.description);
        expect(await loaded({ code: 'const b = 2;', language: 'javascript' })).toBe(true);
        expect(generatedLoads).toEqual([]);
    });

    it('keeps metadata and body on ONE source revision for a manifest-known preset (T27)', async () => {
        // The T27 correction, stated in both halves for a label the generated manifest
        // DOES know (read). The manifest copy of this row is doctored and the
        // generated loader is poisoned, so either half coming from the build artifact
        // fails this test loudly.
        const entry = await import('./files/read.tool');

        // Half 1 — metadata: the entry's own literal, never the doctored manifest row.
        expect(PRESET_TOOLS.read).toEqual({
            name: entry.FILE_READ_METADATA.name,
            description: entry.FILE_READ_METADATA.description,
            tags: [...entry.FILE_READ_METADATA.tags],
            parameters: entry.FILE_READ_METADATA.parameters,
            visibility: entry.FILE_READ_METADATA.visibility
        });
        expect(presetTools.read.tags).toEqual(['files', 'read', 'filesystem']);
        // The compiled path IS the row's scanned entry, which is what makes the two
        // halves one revision.
        expect(descriptorSourcePath('read')).toBe('tools/files/read.tool.ts');

        // Half 2 — executable body: the REAL implementation, not a generated chunk.
        // A fixture under Temp/ keeps the assertion independent of the repository.
        const folder = path.join(SCRATCH_ROOT, 'fresh-body');
        fs.mkdirSync(folder, { recursive: true });
        const target = path.join(folder, 'alpha.txt');
        fs.writeFileSync(target, 'alpha', 'utf8');

        // `wireBytes` depends on the length of the per-run scratch path, so it is
        // matched rather than hardcoded; every other field is asserted exactly.
        const expected = {
            files: [
                {
                    path: target,
                    content: 'alpha',
                    startLine: 1,
                    endLine: 1,
                    truncated: false,
                    limit: null,
                    startByteAligned: null,
                    nextLine: null,
                    nextColumn: null,
                    nextByte: null,
                    bytes: 5,
                    sizeBytes: 5,
                    // The window reached EOF, so the whole-file line count (the `wc -l`
                    // number, +1 for this unterminated line) is published.
                    lineCount: 1
                }
            ],
            truncated: false,
            bytes: 5,
            wireBytes: expect.any(Number),
            // The entry's own `FILE_READ_WIRE_BUDGET`, restated in the result as
            // `contentBudget`. T5 lowered that envelope from 256 KiB to the harness's
            // per-result model budget — 32 KiB, asserted equal in ./files/read.test.ts —
            // and this row of the compiled body's output follows the constant, which is the
            // point: the manifest row and the compiled body are ONE source revision.
            contentBudget: 32768,
            // M7 (./files/read.tool.ts:1026-1032): the bytes actually left to split. It
            // is `contentBudget` minus the serialized scaffolding of the result and of
            // every entry, so it embeds the per-run scratch path and cannot be a literal
            // any more than `wireBytes` can; matched like it. What this test pins is that
            // the COMPILED BODY returns the entry's full result shape, so the key being
            // present and numeric is the load-bearing part.
            budgetPool: expect.any(Number),
            // The projection's byte length; it scales with the per-run scratch path too,
            // like `wireBytes`.
            modelBytes: expect.any(Number),
            skipped: 0
        };

        const readCompiled = async (tool: (paths: unknown) => unknown) =>
            unwrapToolResult(await (tool as (paths: unknown) => unknown)([target])).content;

        // Proxy path (what `presetTools` exposes) and the direct seam both run the
        // entry body compiled from `tools/files/read.tool.ts`.
        expect(await readCompiled(presetTools.read)).toEqual(expected);
        const loaded = await loadPresetTool('read');
        expect(loaded.name).toBe('read');
        expect(loaded.description).toBe(entry.FILE_READ_METADATA.description);
        expect(await readCompiled(loaded)).toEqual(expected);

        // The build artifact was never consulted, in either half.
        expect(generatedLoads).toEqual([]);
    });

    it('executes a manifest-known preset from its editable source, not the generated chunk', async () => {
        // Previously this label kept its generated `import()`; T27 moved it to source
        // compilation because the generated chunk is a build artifact of an OLDER
        // revision (live metadata + stale body = the incoherence T27 removes). The
        // poisoned loader above turns any regression into a failure here.
        generatedLoads.length = 0;
        const folder = path.join(SCRATCH_ROOT, 'listing');
        fs.mkdirSync(folder, { recursive: true });
        fs.writeFileSync(path.join(folder, 'alpha.txt'), 'a', 'utf8');
        fs.writeFileSync(path.join(folder, 'beta.txt'), 'b', 'utf8');
        fs.writeFileSync(path.join(folder, 'gamma.txt'), 'c', 'utf8');

        const listing = await presetTools.files([{ op: 'list', path: folder, limit: 2 }]);

        const posixFolder = folder.replace(/\\/g, '/');
        const first = `${posixFolder}/alpha.txt`;
        const second = `${posixFolder}/beta.txt`;
        // F8: `bytes` is charged in the PAYLOAD currency `boundToolResult` measures —
        // the escaping-aware size of each entry AS IT APPEARS inside the serialized result
        // (quoted by `JSON.stringify`, then quoted again as the JSON string the provider
        // bills), plus the byte each entry's position in the array costs. This is the
        // EXACT expression production uses — `entryWireBytes` in files.tool.ts:454 — so the
        // pin is derived from the contract instead of a hand-typed byte count, and it stays
        // correct on Windows where a path's separators are escaped on the wire.
        const entryWireBytes = (value: string) => modelPayloadBytes(JSON.stringify(value)) + 1;
        const pageBytes = entryWireBytes(first) + entryWireBytes(second);

        // `bytes` is the delivery size of THIS page's entries (the strings above), not
        // of the files they name. The cursor lives inside the `list` entry's receipt,
        // and the envelope's own `bytes` totals what the call charged to the budget.
        expect(listing).toEqual({
            results: [
                {
                    op: 'list',
                    path: posixFolder,
                    entries: [first, second],
                    truncated: true,
                    nextOffset: 2,
                    offset: 0,
                    limit: 2,
                    bytes: pageBytes
                }
            ],
            bytes: pageBytes,
            // The cap the WHOLE serialized result is measured against: the shared
            // delivery cap (core/result-budget.ts:62), not a producer-side 64 KiB view.
            contentBudget: MODEL_TOOL_RESULT_BUDGET_BYTES
        });

        // The generated loader resolved NOTHING: the body came from the entry source.
        expect(generatedLoads).toEqual([]);
    });
});

describe('descriptor mutation isolation (T24)', () => {
    it('hands out detached metadata from descriptorMetadata and descriptorOf', () => {
        const first = descriptorMetadata('read');
        first.tags.push('mutated');
        (first.parameters.properties as Record<string, unknown>).injected = true;

        // A later read is the entry's literal again: the process snapshot was never
        // exposed.
        expect(descriptorMetadata('read').tags).toEqual(['files', 'read', 'filesystem']);
        expect(descriptorMetadata('read').parameters).not.toHaveProperty(
            'properties.injected'
        );

        const row = descriptorOf('read')!;
        row.metadata.tags.push('mutated-row');
        row.metadata.parameters.extra = 1;

        expect(descriptorOf('read')!.metadata.tags).toEqual([
            'files',
            'read',
            'filesystem'
        ]);
        expect(descriptorOf('read')!.metadata.parameters).not.toHaveProperty('extra');
    });

    it('does not alias the exported lists to each other', () => {
        // Every projection is built from the PRIVATE snapshot with a fresh clone, so
        // editing one exported list cannot reach another list, and cannot reach the
        // snapshot that later reads resolve from.
        const before = TOOL_DESCRIPTORS.map((descriptor) => descriptor.name);

        PRESET_DESCRIPTORS[0].metadata.tags.push('mutated-preset');
        PRESET_DESCRIPTORS[0].order = -1;
        TOOL_DESCRIPTORS[0].metadata.tags.push('mutated-all');

        // toolRegistry is row 0 of BOTH exported lists, and the two rows are
        // different objects: the runtime list never sees the TOOL_DESCRIPTORS edit.
        expect(RUNTIME_DESCRIPTORS[0].name).toBe('toolRegistry');
        expect(RUNTIME_DESCRIPTORS[0].metadata.tags).toEqual([
            'tools',
            'registry',
            'source',
            'self-modifying',
            'compile'
        ]);
        expect(TOOL_DESCRIPTORS.map((descriptor) => descriptor.name)).toEqual(before);
        expect(descriptorOf('syntax')!.order).toBe(160);
        expect(descriptorMetadata('syntax').tags).toEqual([
            'code',
            'syntax',
            'javascript',
            'typescript',
            'json',
            'python',
            'validation'
        ]);
    });

    it('does not let a mutated catalogue row corrupt a freshly built proxy', () => {
        // `lazyTool` copies name/description/tags/schema from a detached row, so a
        // consumer editing PRESET_TOOLS cannot change what a later proxy declares.
        PRESET_TOOLS.read.tags.push('mutated-catalogue');
        (PRESET_TOOLS.read.parameters.properties as Record<string, unknown>).injected = true;

        expect(presetTools.read.tags).toEqual(['files', 'read', 'filesystem']);
        expect(presetTools.read.parameters).not.toHaveProperty('properties.injected');
        expect(descriptorMetadata('read').tags).toEqual(['files', 'read', 'filesystem']);
    });
});
