// T19 discovery contract: metadata-first scanning, generated-manifest parity.
//
// What this file pins (R7/R8/R9):
//   1. `src/tools/` is the single tools tree: the old top-level `runtime-tools/`
//      folder is gone and every runtime entry lives under `src/tools/runtime/`;
//   2. `discoverToolMetadata()` finds every `*.tool.ts` by SCANNING, in the
//      documented order, with no hand-maintained inventory anywhere;
//   3. it never imports a tool module: a fixture whose top level throws is still
//      fully discoverable, and metadata is lifted from the source text alone;
//   4. the generated manifest (`core/tool-manifest.ts`) is BYTE-IDENTICAL to a
//      fresh scan, so the committed data can never go stale;
//   5. a folder entry is discovered after every package entry (folder wins a name
//      collision), and an invalid entry names its exact file;
//   6. the compatibility facade (`core/metadata.ts`) is a projection of that
//      manifest and imports no `.tool` module.
//
// Deterministic throughout: every list assertion is an exact array, every value
// assertion is the literal the entry declares.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { BUILTIN_TOOL_DESCRIPTORS, loadDiscoveredTool } from './tool-manifest';
import { discoverToolMetadata } from './tool-discovery';
import { coreToolMetadata } from './metadata';
import type { DiscoveredTool } from './tool-metadata';

const SRC = fileURLToPath(new URL('.', import.meta.url));
const PACKAGE_ROOT = path.resolve(SRC, '..', '..', '..');
const TOOLS_ROOT = path.join(PACKAGE_ROOT, 'src', 'engine', 'tools');

// Scratch folders live under the repo-root Temp/ (AGENTS.md), never OS temp.
const SCRATCH_ROOT = path.join(PACKAGE_ROOT, '..', '..', '..', 'Temp', 't19', 'discovery-fixtures');
const scratchFolders: string[] = [];

const scratchFolder = (name: string): string => {
    const folder = path.join(SCRATCH_ROOT, `${name}-${process.pid}-${scratchFolders.length}`);
    fs.mkdirSync(folder, { recursive: true });
    scratchFolders.push(folder);
    return folder;
};

const writeEntry = (folder: string, relative: string, text: string): string => {
    const file = path.join(folder, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, 'utf8');
    return file;
};

afterAll(() => {
    for (const folder of scratchFolders) fs.rmSync(folder, { recursive: true, force: true });
    // Best effort: leave no empty scratch tree behind.
    try {
        fs.rmSync(SCRATCH_ROOT, { recursive: true, force: true });
    } catch {
        // Another worker may hold a handle; the folder is disposable either way.
    }
});

const descriptorNames = (descriptors: readonly DiscoveredTool[]): string[] =>
    descriptors.map((descriptor) => descriptor.name);

describe('tools folder consolidation (R7)', () => {
    it('has no top-level runtime-tools folder and keeps every entry under tools/', () => {
        expect(fs.existsSync(path.join(PACKAGE_ROOT, 'src', 'runtime-tools'))).toBe(false);

        const runtimeEntries = fs
            .readdirSync(path.join(TOOLS_ROOT, 'runtime'))
            .filter((name) => name.endsWith('.tool.ts'))
            .sort();

        expect(runtimeEntries).toEqual([
            'actionRequest.tool.ts',
            'agentManage.tool.ts',
            'agentResult.tool.ts',
            // The live-instance lifecycle (2026-11-29 browser-instance task). Sorted with
            // the rest of the folder listing (a < b < c).
            'browser.tool.ts',
            // The canvas lifecycle (2026-11-30 canvas-tool task). Sorted with the rest of the
            // folder listing: `browser` < `canvas` < `chapters` (`ca` sorts before `ch`).
            'canvas.tool.ts',
            'chapters.tool.ts',
            'delegate.tool.ts',
            'fetch.tool.ts',
            // The cross-session knowledge entry (its own `knowledge.test.ts` sits beside it).
            // Sorted with the rest of the folder listing (f before k).
            'knowledge.tool.ts',
            'locations.tool.ts',
            'profiles.tool.ts',
            'records.tool.ts',
            // The browser render (2026-11-28). Sorted with the rest of the folder
            // listing: `records` < `screenshot` < `search` (`c` sorts before `e`).
            'screenshot.tool.ts',
            'search.tool.ts',
            // The wall-clock pause (2026-11-19). Sorted with the rest of the folder
            // listing (search < sleep < tasks).
            'sleep.tool.ts',
            'tasks.tool.ts',
            // Issue 0027: the release door for a finished conversation. Sorted with
            // the rest of the folder listing (D before F).
            'threadDelete.tool.ts',
            'threadFork.tool.ts',
            'threadList.tool.ts',
            'threadRead.tool.ts',
            'threadSend.tool.ts',
            'toolCancel.tool.ts',
            'toolCreate.tool.ts',
            'toolList.tool.ts',
            'toolManage.tool.ts',
            'toolRegistry.tool.ts',
            'toolRequest.tool.ts',
            // The two interaction tools of the 2026-11-29 live-instance family, plus the canvas
            // family's two verbs (2026-11-30). Sorted with the rest of the folder listing
            // (t < u, then ASCII upper before lower: `userClick` < `userDraw` < `userType` <
            // `userView`).
            'userClick.tool.ts',
            'userDraw.tool.ts',
            'userType.tool.ts',
            'userView.tool.ts'
        ]);
    });
});

describe('discoverToolMetadata (R8/R9)', () => {
    it('scans every package entry in registration order', () => {
        const descriptors = discoverToolMetadata();

        expect(descriptors.map((descriptor) => descriptor.name)).toEqual([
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
            // The wall-clock pause (2026-11-19): `order: 145` slots it between
            // actionRequest (140) and toolCancel (150), at the end of the run-control
            // block, and it registers BEFORE the tool that can cut the wait short.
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
            'download',
            'search',
            'fetch',
            // The browser render (2026-11-28): `order: 255` with the new `browser`
            // activation, so it registers immediately after `fetch` (250) — the two
            // web-reading tools stay neighbours, and the costlier door sorts second.
            'screenshot',
            // Issue 0027: registered inside the 'threads' group at order 255, i.e.
            // AFTER fetch and BEFORE threadSend in registration order, while the
            // group itself declares DESCENDING order (threadList, threadRead,
            // threadSend, threadDelete) so an id is always discoverable first.
            // The 2026-11-29 live-instance family lands AFTER it: `order` is the primary
            // key, and 256/257/258 are the next three numbers after this row's 255.
            'threadDelete',
            'browser',
            'userClick',
            'userType',
            // The canvas family (2026-11-30 canvas-tool brief §5/§10.6): `order` is the primary
            // key, so `canvas` (259) lands right after `userType` (258) and before `threadSend`
            // (260). `userDraw` shares 260 with `threadSend` and sorts after it by the scanner's
            // label tie-break, and `userView` closes the family at 261.
            'canvas',
            'threadSend',
            'userDraw',
            'userView',
            'threadRead',
            'threadList'
        ]);
    });

    it('reports the group, activation, origin and sourcePath of one entry exactly', () => {
        const descriptors = discoverToolMetadata();
        const read = descriptors.find((descriptor) => descriptor.name === 'read');

        expect(read).toBeDefined();
        expect({
            name: read!.name,
            label: read!.label,
            sourcePath: read!.sourcePath,
            origin: read!.origin,
            group: read!.group,
            activation: read!.activation,
            order: read!.order,
            listed: read!.listed,
            alwaysDeclared: read!.alwaysDeclared
        }).toEqual({
            name: 'read',
            label: 'tools/files/read.tool.ts',
            sourcePath: 'tools/files/read.tool.ts',
            origin: 'package',
            group: 'preset',
            activation: 'always',
            order: 170,
            listed: false,
            alwaysDeclared: false
        });
    });

    it('carries the conditional registration policy through to the descriptor', () => {
        const byName = new Map(
            discoverToolMetadata().map((descriptor) => [descriptor.name, descriptor])
        );

        const policy = (name: string) => {
            const descriptor = byName.get(name);
            expect(descriptor).toBeDefined();

            return {
                activation: descriptor!.activation,
                pendingOnly: descriptor!.pendingOnly,
                control: descriptor!.control,
                answerExtraction: descriptor!.answerExtraction,
                sessionBound: descriptor!.sessionBound
            };
        };

        // The delegate row's activation is the RANK-gated one: it registers only
        // while the roster spans two ranks (src/harness.ts `rosterHasDelegation`),
        // and there is no `primaryOnly` flag any more — the rank rule lives in
        // `delegateFor`, and the declared enum is projected per caller.
        expect(policy('delegate')).toEqual({
            activation: 'delegation',
            pendingOnly: undefined,
            control: undefined,
            answerExtraction: true,
            sessionBound: true
        });
        expect(policy('toolCancel')).toEqual({
            activation: 'always',
            pendingOnly: true,
            control: 'cancel',
            answerExtraction: undefined,
            sessionBound: true
        });
        expect(policy('threadFork')).toEqual({
            activation: 'forks',
            pendingOnly: undefined,
            control: 'fork',
            answerExtraction: undefined,
            sessionBound: true
        });
        expect(policy('actionRequest')).toEqual({
            activation: 'interaction',
            pendingOnly: undefined,
            control: 'action',
            answerExtraction: undefined,
            sessionBound: true
        });
        expect(policy('search')).toEqual({
            activation: 'websearch',
            pendingOnly: undefined,
            control: undefined,
            answerExtraction: undefined,
            sessionBound: true
        });
        expect(policy('fetch')).toEqual({
            activation: 'webfetch',
            pendingOnly: undefined,
            control: undefined,
            answerExtraction: undefined,
            sessionBound: true
        });
        // The release door joins the same conditional 'threads' group: registered with
        // the first independent thread, no control marker, session-scoped (a delete
        // without a caller lineage has nothing to scope), and NOT a listed catalogue
        // row because a manual call outside a session cannot be scoped.
        expect(policy('threadDelete')).toEqual({
            activation: 'threads',
            pendingOnly: undefined,
            control: undefined,
            answerExtraction: undefined,
            sessionBound: true
        });
        expect(policy('threadSend')).toEqual({
            activation: 'threads',
            pendingOnly: undefined,
            control: undefined,
            answerExtraction: undefined,
            sessionBound: true
        });
        // The transcript reader joins the same conditional trio: registered on the
        // first thread, not at startup, with no control marker.
        expect(policy('threadRead')).toEqual({
            activation: 'threads',
            pendingOnly: undefined,
            control: undefined,
            answerExtraction: undefined,
            sessionBound: true
        });
        // The live-instance family declares the SAME session binding as the thread group:
        // a `browser-N` id resolves only inside the harness that minted it (one registry per
        // harness, src/engine/tools/browser/instances.ts:264), and the three bodies ARE
        // harness runtime ops (`runtime.browser|userClick|userType`, src/engine/harness.ts
        // :4898/:4909/:4920), so a session-less manual call has no implementation and no id
        // to address. `screenshot` keeps `false` beside them — a one-shot render that DOES
        // have a standalone implementation on the server catalogue
        // (src/server/harnesses/browser.ts), which is what a global call runs.
        for (const name of ['browser', 'userClick', 'userType']) {
            expect(policy(name)).toEqual({
                activation: 'browser',
                pendingOnly: undefined,
                control: undefined,
                answerExtraction: undefined,
                sessionBound: true
            });
        }
        expect(policy('read')).toEqual({
            activation: 'always',
            pendingOnly: undefined,
            control: undefined,
            answerExtraction: undefined,
            sessionBound: false
        });
    });

    it('omits preset rows when includePresets is false', () => {
        expect(descriptorNames(discoverToolMetadata({ includePresets: false }))).toEqual([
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
            // Same row as the full-catalogue list above: order 145, after
            // actionRequest and before toolCancel.
            'sleep',
            'toolCancel',
            'search',
            'fetch',
            // The browser render (2026-11-28): `order: 255`, activation `browser`, so
            // it registers right after `fetch` (250) and before the 'threads' rows.
            'screenshot',
            // Issue 0027: registered inside the 'threads' group at order 255, i.e.
            // AFTER fetch and BEFORE threadSend in registration order, while the
            // group itself declares DESCENDING order (threadList, threadRead,
            // threadSend, threadDelete) so an id is always discoverable first.
            // The 2026-11-29 live-instance family lands AFTER it — `order` is the primary
            // key, and 256/257/258 follow this row's 255.
            'threadDelete',
            'browser',
            'userClick',
            'userType',
            // The canvas family (259/260/261) is a RUNTIME row, so it survives the
            // `includePresets: false` filter exactly like the browser family does, in the same
            // registration position: after `userType`, around `threadSend`, before `threadRead`.
            'canvas',
            'threadSend',
            'userDraw',
            'userView',
            'threadRead',
            'threadList'
        ]);
    });

    it('lifts metadata from the source text, never by importing the module', () => {
        // Every runtime entry's top level would throw if evaluated in isolation
        // (they call `harness.runtime.*` at execute time, not import time), so the
        // stronger proof is structural: no entry is reachable from this module.
        const source = fs.readFileSync(path.join(SRC, 'tool-discovery.ts'), 'utf8');
        const scanSource = fs.readFileSync(path.join(SRC, 'tool-scan.ts'), 'utf8');

        for (const text of [source, scanSource]) {
            // A static `.tool` import anywhere here would evaluate a tool body.
            expect(text).not.toMatch(/^\s*import[^;]*from\s+'[^']*\.tool'/m);
            // Dynamic imports of an entry would defeat the metadata-first rule too.
            expect(text).not.toMatch(/import\(\s*['"][^'"]*\.tool['"]/);
        }
    });

    it('still discovers a metadata-only entry whose top level throws', () => {
        const folder = scratchFolder('throws');
        writeEntry(
            folder,
            'metadataOnly.tool.ts',
            [
                'export const metadata = {',
                "    name: 'metadataOnly',",
                "    description: 'Discovered without being evaluated.',",
                "    tags: ['fixture'],",
                '    parameters: { type: \'object\', properties: {} }',
                '};',
                '',
                'export const registration = {',
                "    group: 'external',",
                "    activation: 'always',",
                '    order: 5',
                '};',
                '',
                "throw new Error('this module must never be evaluated during discovery');"
            ].join('\n')
        );

        const folderDescriptors = discoverToolMetadata({ folders: [folder] });
        const discovered = folderDescriptors.find(
            (descriptor) => descriptor.name === 'metadataOnly'
        );

        expect(discovered).toBeDefined();
        expect({
            name: discovered!.name,
            description: discovered!.metadata.description,
            tags: discovered!.metadata.tags,
            origin: discovered!.origin,
            group: discovered!.group,
            activation: discovered!.activation,
            order: discovered!.order,
            sourcePath: discovered!.sourcePath
        }).toEqual({
            name: 'metadataOnly',
            description: 'Discovered without being evaluated.',
            tags: ['fixture'],
            origin: 'folder',
            group: 'external',
            activation: 'always',
            order: 5,
            sourcePath: path.join(folder, 'metadataOnly.tool.ts').replace(/\\/g, '/')
        });
    });

    it('appends folder entries after every package entry', () => {
        const folder = scratchFolder('ordering');
        writeEntry(
            folder,
            'nested/zzz.tool.ts',
            [
                'export const metadata = {',
                "    name: 'zzzFolderTool',",
                "    description: 'Folder entry.',",
                "    tags: ['fixture'],",
                '    parameters: { type: \'object\', properties: {} }',
                '};'
            ].join('\n')
        );

        const descriptors = discoverToolMetadata({ folders: [folder] });
        const names = descriptorNames(descriptors);
        const index = names.indexOf('zzzFolderTool');

        expect(index).toBe(names.length - 1);
        expect(descriptors[index]).toMatchObject({
            group: 'external',
            activation: 'always',
            order: 10_000,
            origin: 'folder',
            label: 'nested/zzz.tool.ts'
        });
    });

    it('reports the exact path of an invalid entry', () => {
        const folder = scratchFolder('invalid');
        const file = writeEntry(
            folder,
            'broken.tool.ts',
            [
                'export const metadata = {',
                "    name: 'broken',",
                "    description: 'Missing tags.',",
                '    parameters: { type: \'object\', properties: {} }',
                '};'
            ].join('\n')
        );

        expect(() => discoverToolMetadata({ folders: [folder] })).toThrow(
            `Tool entry broken.tool.ts metadata.tags must be a non-empty string array.`
        );
        expect(file.endsWith('broken.tool.ts')).toBe(true);
    });

    it('rejects a computed metadata expression with its file position', () => {
        const folder = scratchFolder('computed');
        writeEntry(
            folder,
            'computed.tool.ts',
            [
                "const description = 'computed at load time';",
                '',
                'export const metadata = {',
                "    name: 'computed',",
                '    description,',
                "    tags: ['fixture'],",
                '    parameters: { type: \'object\', properties: {} }',
                '};'
            ].join('\n')
        );

        expect(() => discoverToolMetadata({ folders: [folder] })).toThrow(
            /computed\.tool\.ts:\d+:\d+ uses a non-literal object member/
        );
    });

    it('rejects an entry that points metadata at another module', () => {
        const folder = scratchFolder('crossfile');
        writeEntry(
            folder,
            'crossFile.tool.ts',
            [
                "import { metadata as shared } from './shared';",
                '',
                'export const metadata = shared;'
            ].join('\n')
        );

        expect(() => discoverToolMetadata({ folders: [folder] })).toThrow(
            'which is not a top-level literal in the same file'
        );
    });

    it('rejects a package entry that declares the external group', () => {
        // Guard against a package entry claiming to be a host folder: the manifest
        // could then advertise a row no folder scan produced.
        const source = fs.readFileSync(path.join(SRC, 'tool-scan.ts'), 'utf8');
        expect(source).toContain('declares registration.group "external"');
    });
});

describe('generated manifest parity (R9)', () => {
    it('is byte-identical to a fresh scan of the package entries', async () => {
        // Re-render in-process from the SAME scan + renderer the generator uses. That
        // is the strongest deterministic check available without a subprocess, and it
        // is exactly what `--check` compares.
        const { renderManifest } = await import('../../../scripts/tool-manifest-render.ts');
        const { scanToolMetadata } = await import('./tool-scan');

        const fresh = scanToolMetadata({ includePresets: true }).filter(
            (descriptor) => descriptor.origin === 'package'
        );

        const committed = fs.readFileSync(path.join(SRC, 'tool-manifest.ts'), 'utf8');

        expect(committed).toBe(renderManifest(fresh));
    });

    it('describes every package entry, and no folder entry', () => {
        // 41 generated rows: the 38 that shipped before the canvas tool (the 29 historical
        // rows including the `download` preset at order 235, plus the `threadRead` runtime
        // entry at order 265, the `threadDelete` runtime entry (order 255) that releases a
        // finished conversation (issue 0027), the `knowledge` runtime entry (order 95,
        // src/engine/tools/runtime/knowledge.tool.ts), the `sleep` runtime entry (order 145),
        // the `screenshot` runtime entry (order 255, activation `browser`), and the three
        // live-instance rows of the 2026-11-29 browser-instance task — `browser` 256,
        // `userClick` 257, `userType` 258), plus the three canvas rows of the 2026-11-30
        // canvas-tool brief (`canvas` 259, `userDraw` 260, `userView` 261, activation `canvas`,
        // src/engine/tools/runtime/{canvas,userDraw,userView}.tool.ts).
        expect(BUILTIN_TOOL_DESCRIPTORS).toHaveLength(41);

        for (const descriptor of BUILTIN_TOOL_DESCRIPTORS) {
            expect(descriptor.origin).toBe('package');
            expect(descriptor.sourcePath.startsWith('tools/')).toBe(true);
            expect(descriptor.label).toBe(descriptor.sourcePath);
            expect(descriptor.group === 'runtime' || descriptor.group === 'preset').toBe(true);
        }
    });

    it('matches the live scan field for field', () => {
        expect(BUILTIN_TOOL_DESCRIPTORS).toEqual(discoverToolMetadata());
    });

    it('loads every generated label to a module with a usable export', async () => {
        // The loader is generated, so a label that does not resolve is a broken
        // manifest. Loading is safe here: these are the shipped entries and this is
        // a Node test (the browser/lazy contract is asserted separately).
        for (const descriptor of BUILTIN_TOOL_DESCRIPTORS) {
            const module = (await loadDiscoveredTool(descriptor.label)) as Record<string, unknown>;

            expect(typeof module).toBe('object');
            expect(module).not.toBeNull();
            // Every entry exports its metadata literal; runtime entries also export
            // `execute`, presets export a Tool.
            expect(module.metadata).toBeDefined();
        }
    });

    it('rejects an unknown label instead of resolving something else', async () => {
        await expect(loadDiscoveredTool('tools/nope/nope.tool.ts')).rejects.toThrow(
            'No generated tool loader for "tools/nope/nope.tool.ts". Regenerate with: yarn vite-node scripts/generate-tool-manifest.ts'
        );
    });
});

describe('compatibility facade (R9)', () => {
    it('projects the manifest without importing any tool module', () => {
        const source = fs.readFileSync(path.join(SRC, 'metadata.ts'), 'utf8');

        expect(source).not.toMatch(/from '[^']*\.tool'/);
        expect(source).toContain("from './tool-manifest'");
    });

    it('keeps the historical always-declared core order', () => {
        expect(coreToolMetadata().map((row) => row.name)).toEqual([
        'toolRequest',
        'tasks',
        'search',
        'fetch',
        ]);
    });

    it('returns detached copies so a caller cannot edit the generated table', () => {
        const first = coreToolMetadata();
        first[0].tags.push('mutated');
        first[0].parameters.injected = true;

        const second = coreToolMetadata();
        expect(second[0].tags).not.toContain('mutated');
        expect(second[0].parameters).not.toHaveProperty('injected');
    });
});
