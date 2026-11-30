// Production end-to-end check for self-modifying tools (acceptance 20).
//
// WHY THIS EXISTS
// ---------------
// Unit tests exercise the kernel through the development source tree. This check
// exercises the INSTALLED package shape instead:
//
//   published `files` -> copied package under repository Temp/
//   copied `src/index.ts` entry -> the production runtime (no rebuild, no bundle)
//   the same copied `src/` tree -> the editable tool sources a deployed agent inspects
//
// The scenario edits real files in the copied `src/` tree, registers them through
// the ORDINARY model-facing `toolRegistry` tool via `harness.executeTool`, invokes
// the installed revision, replaces it repeatedly (including editing a local helper
// only), and finally drives a scripted model conversation that discovers
// `toolRegistry`, registers a tool through it, and calls that tool on the very next
// request without a second discovery round.
//
// WHAT IT ASSERTS (acceptance map)
// --------------------------------
//   §2/§8  the published source IS the package (no build layer); TypeScript is a runtime dependency.
//   §3/§5  every captured tool context receives the exact same harness reference;
//          agents, conversation state, and harness memory survive replacement.
//   §5     successful registration is a completion barrier and publishes metadata,
//          schema, and implementation together; the result names the revision.
//   §5     syntax, top-level-load, and invalid-export failures never publish:
//          the old definition object, metadata, schema, and source revision stay;
//          a failed NEW name creates no entry.
//   §6/§15/§16  toolRegistry replaces itself twice; the old invocation completes;
//          the replacement registers another tool and remains usable after a
//          failed attempt to replace itself.
//   §7     tool-to-tool calls resolve through H.callTool at CALL time, so a later
//          definition is observed (no fixed imported implementation).
//   §11    the registering agent can call a newly registered tool on the next
//          model request without a second toolRequest/discovery round (the core
//          `toolRegistry` itself needs the first one: it is searchable since R9-R11).
//
// WHAT IT DOES NOT DO
// -------------------
// - It does not build, typecheck, or run the repository test suite. Nothing has to be
//   built first: the entry it imports is the published source itself, and a packed
//   tree that lost an entry fails loudly before the scenario runs.
// - It does not perform a clean `npm pack` + `npm install --omit=dev`. Runtime
//   dependencies are linked from the already-installed node_modules so no network
//   is required; the output states this explicitly. A clean production install is
//   a stronger packaging check, not a prerequisite for the runtime scenario.
// - It does not claim transpilation is semantic type checking. The kernel reports
//   `transpile:syntax`; this script asserts that exact report.
//
// USAGE
//     yarn vite-node scripts/check-package-tools.ts           # no build step needed
//     yarn vite-node scripts/check-package-tools.ts --scratch <dir> --keep
//
// Scratch always lives under repository-root Temp/ (see ./scratch.ts), and
// TEMP/TMP/TMPDIR are redirected there for this process and any child.
//
// Cross-references:
//   - ./package-files.ts        — published-file resolution + copy helper
//   - ./scratch.ts              — repository Temp scratch root
//   - ./check-package-runtime.ts — non-self-modifying package smoke
//   - ../src/core/tool-source.ts — compiler and source-record contract
//   - ../src/harness.ts          — registerTool/executeTool/callTool kernel
//   - ../src/harness.ts:1899     — visibleCoreTools: only 'core' definitions are declared
//   - ../src/harness.ts:2228     — a newly registered searchable tool is enabled at once
//   - ../src/tools/runtime/toolRegistry.tool.ts — the searchable row the model must
//                                  discover before it may call the registry
//   - ../src/tools/runtime/toolRegistry.tool.ts — ordinary registration tool

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
    copyFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    rmSync,
    symlinkSync,
    writeFileSync
} from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
    EDITABLE_SOURCE_ROOT,
    PACKAGE_ROOT,
    copyPublishedPackage,
    isBuiltArtifact,
    publishedFiles,
    readPackageManifest
} from './package-files.ts';
import { applyScratchEnvironment, resolveScratchRoot } from './scratch.ts';

// The production entry of a source-only publish IS the published source entry: `main`
// and `exports["."].default` both name `src/index.ts`, so there is no built artifact to
// resolve ahead of the tree and nothing to `yarn build` before this scenario runs.
const SOURCE_ENTRY = path.join(PACKAGE_ROOT, EDITABLE_SOURCE_ROOT, 'index.ts');
const EXPECTED_CHECKS = ['transpile:syntax', 'load:module', 'contract:tool', 'schema:json'];
// Known shipped source entries. The runtime list is the harness-owned core
// surface (src/tools/runtime/, moved out of the old top-level `runtime-tools/`
// folder by T21); the app list is the server catalogue's independent entries. The
// list is kept explicit so a missing published entry is a failure rather than
// silent coverage loss. The inventory below also reports dynamically discovered
// files, so a newly landed entry is counted without this script inventing its name.
const RUNTIME_SOURCE_ENTRIES = [
    'actionRequest.tool.ts',
    'delegate.tool.ts',
    'agentManage.tool.ts',
    'agentResult.tool.ts',
    'chapters.tool.ts',
    'locations.tool.ts',
    'profiles.tool.ts',
    'records.tool.ts',
    'threadFork.tool.ts',
    'threadList.tool.ts',
    'threadSend.tool.ts',
    'tasks.tool.ts',
    'toolCancel.tool.ts',
    'toolCreate.tool.ts',
    'toolList.tool.ts',
    'toolManage.tool.ts',
    'toolRegistry.tool.ts',
    'toolRequest.tool.ts',
    'fetch.tool.ts',
    'search.tool.ts',
    // The browser render (2026-11-28 spec). Listed, so its absence is now a FAILURE rather
    // than a line in `additionalRuntime`: the opt-in entry ships and must compile in the
    // copied package exactly like the two web rows. It has ZERO imports — the launch
    // posture lives in `harness.runtime.screenshot`, never in editable source — so the
    // `dependencies: []` assertion in the web-entry check below holds.
    'screenshot.tool.ts',
    // The live-instance family (2026-11-29 browser-instance task, R1/R3). Same rule and the
    // same shape: three zero-import rows whose posture lives in
    // `harness.runtime.browser|userClick|userType`. Listing them makes a missing entry a
    // FAILURE, and the web-entry check below compiles and registers each one.
    'browser.tool.ts',
    'userClick.tool.ts',
    'userType.tool.ts',
    // The canvas family (2026-11-30 canvas-tool brief §10.6). Same rule and the same shape:
    // three zero-import rows whose state lives in `harness.runtime.canvas|userDraw|userView`
    // and in the per-harness canvas registry behind it. Listing them makes a missing entry a
    // FAILURE rather than a line in `additionalRuntime`, and the web-entry check below compiles
    // and registers each one without ever minting a surface.
    'canvas.tool.ts',
    'userDraw.tool.ts',
    'userView.tool.ts'
];
// The opt-in rows this gate compiles and registers without invoking: each needs a
// configured harness (a provider closure for `fetch`/`search`, a Chromium launch posture
// for `screenshot` and for the three live-instance rows, and a `canvas` opt-in for the three
// surface rows), so the check proves independent loadability and a source record, and never
// makes a network call, starts a browser, or renders an image.
const WEB_SOURCE_ENTRIES = [
    'fetch.tool.ts',
    'search.tool.ts',
    'screenshot.tool.ts',
    'browser.tool.ts',
    'userClick.tool.ts',
    'userType.tool.ts',
    'canvas.tool.ts',
    'userDraw.tool.ts',
    'userView.tool.ts'
];
// App tool entries (T25): DERIVED from the server tools folders, never a hand list.
// The layout is the contract: `src/server/tools/shared` IS the shared toolbox. There used
// to be a second, opt-in folder — `src/server/tools/examples`, which held the one file the
// deleted `flaky` example preset advertised (`testFlaky.tool.ts`). A scanned folder is
// load-bearing (`resolveToolFolders` rejects one that is missing), so the folder went with
// its only entry rather than being left empty. A new `*.tool.ts` under `shared` is counted
// here without this script knowing its name.
const APP_TOOLS_ROOT = ['server', 'tools'];
const APP_TOOL_FOLDERS = ['shared'];
// Preset implementation entries. These are shipped and independently loadable, but
// the default harness registers the lazy catalogue proxies rather than source
// revisions, so this check inventories their files without claiming a startup
// source record for them.
const PRESET_SOURCE_ENTRIES = [
    'tools/command/shell.tool.ts',
    'tools/command/gitDiff.tool.ts',
    'tools/files/edit.tool.ts',
    'tools/files/glob.tool.ts',
    'tools/files/grep.tool.ts',
    'tools/files/files.tool.ts',
    'tools/files/read.tool.ts',
    'tools/files/write.tool.ts',
    'tools/syntax/syntax.tool.ts',
    // R3/R4: the byte-retrieval preset. Shipped and independently loadable, like
    // the other presets; it is registered by descriptor discovery, not by this
    // inventory (which only proves the file ships and is non-empty).
    'tools/webdownload/download.tool.ts'
];
// Runtime entries that this no-subagent/no-interaction harness registers at
// startup. Each must have a source record captured by the SAME operation runtime
// registration uses. Paths are relative to the package source root and point at
// the shipped `src/tools/runtime/` tree (T21 moved them from `runtime-tools/`).
const STARTUP_SOURCE_ENTRIES = {
    toolRegistry: 'tools/runtime/toolRegistry.tool.ts',
    toolRequest: 'tools/runtime/toolRequest.tool.ts',
    toolList: 'tools/runtime/toolList.tool.ts',
    toolManage: 'tools/runtime/toolManage.tool.ts',
    toolCreate: 'tools/runtime/toolCreate.tool.ts',
    // The record family (records-engine T3): the engine surface and its four
    // wrappers. Every one registers from source at startup, so the gate needs the
    // name → path row for each; a missing row is a silent coverage loss.
    records: 'tools/runtime/records.tool.ts',
    tasks: 'tools/runtime/tasks.tool.ts',
    profiles: 'tools/runtime/profiles.tool.ts',
    chapters: 'tools/runtime/chapters.tool.ts',
    locations: 'tools/runtime/locations.tool.ts',
    // The cross-session knowledge base (T6/T7): `activation: 'always'` and
    // `alwaysDeclared: false` (src/tools/runtime/knowledge.tool.ts:503-510), so it
    // registers from source at startup exactly like the record family. Without this
    // row its source record would be the one startup registration this gate never
    // looks at — the silent coverage loss the header above warns about.
    knowledge: 'tools/runtime/knowledge.tool.ts',
    agentManage: 'tools/runtime/agentManage.tool.ts',
    agentResult: 'tools/runtime/agentResult.tool.ts',
    // The wall-clock pause (2026-11-19): `group: 'runtime'` + `activation: 'always'`
    // (src/tools/runtime/sleep.tool.ts), so it registers from source on EVERY harness
    // at startup exactly like the record family, and the gate needs its row — a missing
    // row is the silent coverage loss the header above warns about. The entry is
    // self-contained (type-only `../../core` + `../../types`, plus the value import of
    // `tool` that knowledge.tool.ts and download.tool.ts already ship), so the
    // `dependencies: []` assertion below holds.
    sleep: 'tools/runtime/sleep.tool.ts'
};

const FIXTURE_ROOT = 'self-modify-fixture';
const PROBE_PATH = `${FIXTURE_ROOT}/probe.ts`;
const HELPER_PATH = `${FIXTURE_ROOT}/helper.ts`;
const NESTED_PATH = `${FIXTURE_ROOT}/nested.ts`;
const MODEL_PROBE_PATH = `${FIXTURE_ROOT}/model-probe.ts`;
const REGISTRY_V2_PATH = `${FIXTURE_ROOT}/registry-v2.ts`;
const REGISTRY_V3_PATH = `${FIXTURE_ROOT}/registry-v3.ts`;
const REGISTRY_CHILD_PATH = `${FIXTURE_ROOT}/registry-child.ts`;
const REGISTRY_BROKEN_PATH = `${FIXTURE_ROOT}/registry-broken.ts`;

const fail = (message: string): never => {
    console.error(`package tools: ${message}`);
    process.exit(1);
};

if (!existsSync(SOURCE_ENTRY)) {
    fail(`${EDITABLE_SOURCE_ROOT}/index.ts — the entry every consumer resolves — is missing`);
}

const scratchRoot = resolveScratchRoot({ kind: 'package-tools' });
applyScratchEnvironment(scratchRoot);
const keep = process.argv.includes('--keep');
const work = mkdtempSync(path.join(scratchRoot, 'run-'));
const packageRoot = path.join(work, 'package');
const copiedSourceRoot = path.join(packageRoot, EDITABLE_SOURCE_ROOT);
// The scenario imports THIS entry, not the repository tree: the copied package is the
// installed layout under test, and inside it `src/` is BOTH the production entry and the
// editable source root a deployed agent rewrites — one directory, not a built twin.
const copiedEntry = path.join(copiedSourceRoot, 'index.ts');

// Result bookkeeping mirrors check-package-runtime.ts: every assertion runs
// inside a check, so one failure is reported and the remaining checks still
// produce evidence instead of crashing the process on an unhandled rejection.
const results: Array<{ name: string; ok: boolean; error?: string }> = [];
const check = async (name: string, fn: () => unknown): Promise<void> => {
    try {
        const detail = await fn();
        results.push({ name, ok: true });
        console.log(`  OK   ${name}${detail === undefined ? '' : `: ${JSON.stringify(detail)}`}`);
    } catch (error) {
        results.push({ name, ok: false, error: String(error) });
        console.error(`  FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
};

// Return the rejection reason; a resolved action is itself a failed expectation.
// `any` on purpose: callers assert on `.message`/`.code` of whatever the kernel threw,
// and the shape differs per failure mode (transpile diagnostic, load error, contract error).
const rejectionOf = async (action: () => Promise<unknown>): Promise<any> => {
    try {
        await action();
    } catch (error) {
        return error;
    }
    throw new Error('expected the registration to fail, but it resolved');
};

const writeSource = (relative: string, text: string): string => {
    const target = path.join(copiedSourceRoot, relative);
    assert.ok(target.startsWith(copiedSourceRoot + path.sep), `fixture escaped src/: ${relative}`);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, text, 'utf8');
    return target;
};

// ---------------------------------------------------------------------------
// Fixture sources
// ---------------------------------------------------------------------------
//
// The probe is split into an entry and a local helper so the check can prove a
// helper-only edit changes the captured revision and the executed behaviour. The
// entry text stays IDENTICAL between V1 and V2; only helper.ts changes. V3 edits
// both. Every implementation records the context it actually received in a global
// sink so the host test (not the tool) decides whether identity was preserved.

const probeSource = (entryComment = '') => `// Editable fixture entry for scripts/check-package-tools.ts.
import { tool } from '../core';
import { helperTag, probeRevision } from './helper';

const sink = (entry: Record<string, unknown>) => {
    const captures = (globalThis as any).__UNDERLOAD_TOOL_CHECK__;
    if (Array.isArray(captures)) captures.push(entry);
};

export const probe = tool({
    name: 'probe',
    description: 'Fixture probe V1',
    tags: ['fixture', 'self-modifying'],
    parameters: {
        type: 'object',
        properties: {
            payload: { type: 'string' },
            nested: { type: 'boolean' }
        },
        required: ['payload'],
        additionalProperties: false
    },
    execute: async (context: any) => {
        const harness = context.harness;
        const previous = harness.memory.get('probe-runs') ?? [];
        sink({
            kind: 'probe',
            revision: probeRevision,
            helper: helperTag,
            payload: context.parameters.payload,
            harness,
            agent: context.agent,
            agents: context.agents,
            messages: context.agent ? context.agent.messages.length : -1,
            memoryRuns: previous,
            contextCallTool: typeof context.callTool,
            harnessCallTool: typeof harness.callTool
        });
        harness.memory.set('probe-runs', [...previous, context.parameters.payload]);

        const result: any = {
            revision: probeRevision,
            helper: helperTag,
            payload: context.parameters.payload
        };

        // Resolve the sibling at CALL time through the live harness. Replacing
        // nested.ts after this source was installed must be observed here.
        if (context.parameters.nested === true) {
            result.nested = await harness.callTool('nested', {
                payload: context.parameters.payload,
                mode: 'live'
            });
        }

        return result;
    }
});
${entryComment}`;

const helperSource = (version: number): string => `// Local helper captured with the editable entry revision.
export const probeRevision = ${version};
export const helperTag = 'helper-v${version}';
// helper edit ${version}
`;

const nestedSource = (version: number): string => `// Editable sibling resolved through the LIVE registry, never imported.
import { tool } from '../core';

export const nested = tool({
    name: 'nested',
    description: 'Fixture nested tool V${version}',
    tags: ['fixture', 'nested'],
    parameters: {
        type: 'object',
        properties: {
            payload: { type: 'string' },
            mode: { type: 'string' }
        },
        required: ['payload']
    },
    execute: async (context: any) => ({
        version: 'nested-v${version}',
        payload: context.parameters.payload,
        mode: context.parameters.mode
    })
});
`;

const modelProbeSource = `// Editable fixture registered by the MODEL through toolRegistry.
import { tool } from '../core';

const sink = (entry: Record<string, unknown>) => {
    const captures = (globalThis as any).__UNDERLOAD_TOOL_CHECK__;
    if (Array.isArray(captures)) captures.push(entry);
};

export const modelProbe = tool({
    name: 'modelProbe',
    description: 'Fixture tool registered during a scripted model turn',
    tags: ['fixture', 'model'],
    parameters: {
        type: 'object',
        properties: {
            payload: { type: 'string' },
            note: { type: 'string' }
        },
        required: ['payload']
    },
    execute: async (context: any) => {
        const harness = context.harness;
        sink({
            kind: 'model-probe',
            harness,
            agent: context.agent,
            agents: context.agents,
            messages: context.agent ? context.agent.messages.length : -1,
            memoryRuns: harness.memory.get('probe-runs'),
            payload: context.parameters.payload
        });
        return { revision: 'model-probe', payload: context.parameters.payload };
    }
});
`;

// Replacement registries are ordinary editable modules. They delegate to the
// kernel method, never to the currently registered model-facing tool (that would
// recurse through the tool being replaced).
const registrySource = (version: number): string => `// Replacement toolRegistry fixture V${version}.
import { TOOL_REGISTRY_METADATA } from '../core/metadata';
import type { HarnessToolRegistrationCandidate, ToolContext } from '../types';

export const metadata = TOOL_REGISTRY_METADATA;

export const execute = async (context: ToolContext) => {
    const harness = context.harness;

    if (harness === undefined) {
        throw new Error('fixture toolRegistry V${version} requires the live harness reference');
    }

    const parameters = (context.parameters ?? {}) as Record<string, unknown>;

    if (parameters.definition !== undefined) {
        throw new Error('fixture toolRegistry V${version} rejects prebuilt definitions');
    }

    const candidate: HarnessToolRegistrationCandidate = {
        ...(typeof parameters.name === 'string' ? { name: parameters.name } : {}),
        ...(typeof parameters.description === 'string' ? { description: parameters.description } : {}),
        ...(Array.isArray(parameters.tags) ? { tags: parameters.tags as string[] } : {}),
        ...(typeof parameters.parameters === 'object' && parameters.parameters !== null
            ? { parameters: parameters.parameters as Record<string, unknown> }
            : {}),
        ...(parameters.visibility === 'core' || parameters.visibility === 'searchable'
            ? { visibility: parameters.visibility as 'core' | 'searchable' }
            : {}),
        ...(typeof parameters.source === 'string' ? { source: parameters.source } : {}),
        ...(typeof parameters.moduleText === 'string' ? { moduleText: parameters.moduleText } : {}),
        ...(typeof parameters.sourcePath === 'string' ? { sourcePath: parameters.sourcePath } : {})
    };

    const result = await harness.registerTool(candidate);
    return { ...result, registry: 'v${version}' };
};
`;

const registryChildSource = `// Fixture registered BY a replacement toolRegistry, not by the original.
import { tool } from '../core';

export const registryChild = tool({
    name: 'registryChild',
    description: 'Fixture child registered by a replacement registry',
    tags: ['fixture', 'registry-child'],
    parameters: {
        type: 'object',
        properties: {
            payload: { type: 'string' },
            note: { type: 'string' }
        },
        required: ['payload']
    },
    execute: async (context: any) => ({ ok: true, payload: context.parameters.payload })
});
`;

// ---------------------------------------------------------------------------
// Published package fixture
// ---------------------------------------------------------------------------

const manifest = readPackageManifest(PACKAGE_ROOT);
const published = publishedFiles({ root: PACKAGE_ROOT, manifest });
const copied = copyPublishedPackage({
    sourceRoot: PACKAGE_ROOT,
    targetRoot: packageRoot,
    manifest
});

// npm always includes the root manifest; copyPublishedPackage models `files`, so
// write package.json explicitly. Without it, module resolution and package-root
// discovery from the installed copy would not reflect a real install.
copyFileSync(path.join(PACKAGE_ROOT, 'package.json'), path.join(packageRoot, 'package.json'));

// Walks up from the package root to the installed copy of a runtime dependency
// (hoisted workspace installs put it in an ancestor `node_modules`).
const findInstalledDependency = (dependency: string): string => {
    let current = PACKAGE_ROOT;

    while (true) {
        const candidate = path.join(current, 'node_modules', dependency);
        if (existsSync(path.join(candidate, 'package.json'))) return candidate;

        const parent = path.dirname(current);
        if (parent === current) break;
        current = parent;
    }

    throw new Error(`runtime dependency "${dependency}" is not installed`);
};

// Explicit dependency resolution: link exactly the production dependencies named
// by the manifest into the copied package's node_modules. This avoids relying on
// an incidental parent-directory lookup, while still using installed packages and
// no network. A clean `--omit=dev` install is intentionally NOT performed here.
const dependencyNames = Object.keys(manifest.dependencies ?? {});
const linkedDependencies = dependencyNames.map((dependency) => {
    const target = findInstalledDependency(dependency);
    const link = path.join(packageRoot, 'node_modules', dependency);
    mkdirSync(path.dirname(link), { recursive: true });
    symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
    return { dependency, target };
});

console.log(
    `package tools: copied ${published.length} published file(s); linked runtime dependencies ${dependencyNames.join(', ')}; clean production install NOT performed`
);

// Fixture files are written into the COPIED src/ tree, which is the same tree the
// copied production entry loads and compiles at registration time. The repository
// source tree is never modified and never imported by this script.
writeSource(HELPER_PATH, helperSource(1));
writeSource(PROBE_PATH, probeSource());
writeSource(NESTED_PATH, nestedSource(1));
writeSource(MODEL_PROBE_PATH, modelProbeSource);
writeSource(REGISTRY_V2_PATH, registrySource(2));
writeSource(REGISTRY_V3_PATH, registrySource(3));
writeSource(REGISTRY_CHILD_PATH, registryChildSource);
writeSource(REGISTRY_BROKEN_PATH, 'export const toolRegistry = (\n');

// ---------------------------------------------------------------------------
// Production entry
// ---------------------------------------------------------------------------

await check('published shape is editable source, with the entry the manifest names', () => {
    const sourceEntry = path.join(copiedSourceRoot, 'index.ts');
    const registrySourcePath = path.join(copiedSourceRoot, 'engine', 'tools', 'runtime', 'toolRegistry.tool.ts');

    assert.ok(existsSync(sourceEntry), 'copied src/index.ts is missing');
    assert.ok(existsSync(registrySourcePath), 'copied src/engine/engine/tools/runtime/toolRegistry.tool.ts is missing');
    // The production entry and the editable source root are the SAME directory: this is
    // the source-only contract, and the scenario below depends on it (it edits the
    // copied src tree and then executes what the entry loaded).
    assert.equal(copiedEntry, sourceEntry, 'the production entry is not the published source entry');

    // "with the entry the manifest names" is the contract, so read the manifest rather
    // than trusting the constant above: this scenario imports the copied FILE, so a root
    // condition that regressed to `./dist/underload-harness.mjs` or an emitted
    // `./dist/index.d.ts` would install a path no consumer can load while every runtime
    // assertion here still passed. Four targets: the nested `browser` group's types +
    // default, then the Node `types` + `default` the scenario imports through.
    const collectTargets = (conditions: unknown): string[] =>
        Object.entries((conditions ?? {}) as Record<string, unknown>).flatMap(([, value]) =>
            typeof value === 'string' ? [value] : collectTargets(value)
        );

    const rootTargets = collectTargets(manifest.exports?.['.']);
    assert.deepEqual(
        rootTargets,
        ['./src/engine/browser.ts', './src/engine/browser.ts', './src/index.ts', './src/index.ts'],
        `the root export conditions do not name the published source entry (collected: ${rootTargets.join(', ')})`
    );
    assert.deepEqual(
        [manifest.main, manifest.module, manifest.types],
        ['./src/index.ts', './src/index.ts', './src/index.ts'],
        'the legacy main/module/types fields do not name the published source entry'
    );

    const publishedTests = copied.filter((file) => /\.(?:test|spec)\.(?:ts|tsx)$/.test(file));
    assert.deepEqual(publishedTests, [], 'test files were published as source');

    // A built artifact in the install would mean a stale bundle is answering instead of
    // the sources this scenario edits.
    const built = copied.filter((file) => isBuiltArtifact(file, new Set(copied)));
    assert.deepEqual(built, [], `the install carries a built artifact: ${built.join(', ')}`);

    return {
        files: copied.length,
        entry: `${EDITABLE_SOURCE_ROOT}/index.ts`,
        source: `${EDITABLE_SOURCE_ROOT}/`
    };
});

await check('TypeScript is a resolvable runtime dependency of the copied package', () => {
    assert.equal(typeof manifest.dependencies?.typescript, 'string', 'typescript is not a runtime dependency');

    const requireFromCopied = createRequire(path.join(packageRoot, 'package.json'));
    const resolved = requireFromCopied.resolve('typescript');
    const loaded = requireFromCopied('typescript');
    // Read the linked dependency's manifest directly: package `exports` maps are
    // allowed to hide package.json, and the dependency version is packaging
    // evidence this check reports rather than behaviour under test.
    // The manifest declares `typescript` as a runtime dependency; asserting the link
    // exists keeps the strict-mode `.target` read honest if that ever changes.
    const typescriptLink = linkedDependencies.find((entry) => entry.dependency === 'typescript');
    assert.ok(typescriptLink, 'typescript is not among the linked runtime dependencies');
    const typescriptDirectory = typescriptLink.target;
    const version = JSON.parse(
        readFileSync(path.join(typescriptDirectory, 'package.json'), 'utf8')
    ).version;

    assert.equal(typeof loaded.transpileModule, 'function');
    assert.match(version, /^\d+\.\d+\.\d+/);

    return {
        dependencies: linkedDependencies.map(({ dependency }) => dependency),
        typescript: path.relative(packageRoot, resolved).split(path.sep).join('/'),
        version
    };
});

// The three long-lived handles the scenario threads through every check. All three come
// from the COPIED published source (`src/index.ts`), which this script imports through
// an untyped `import()`, so they stay `any`: the assertions below are runtime behaviour
// checks, and `H` alone is read at 100+ call sites (`H.callTool`, `H.toolSource`,
// `H.tools.*`, ...).
let production: any;
let writer: any;
let H: any;

try {
    // Import the COPIED production entry. Importing the repository source would let
    // package-root discovery fall back to the repository src tree and would not
    // prove the installed shape works.
    production = await import(pathToFileURL(copiedEntry).href);
    assert.equal(typeof production.agent, 'function', 'production entry does not export agent');
    assert.equal(typeof production.harness, 'function', 'production entry does not export harness');
} catch (error) {
    fail(`production entry could not be imported from the copied package: ${error instanceof Error ? error.message : String(error)}`);
}

// Capture sink shared with every dynamically loaded fixture. The fixture modules
// run in this process (the kernel evaluates them with new Function); this is an
// observation channel for the check, not part of the public tool contract.
// Each entry is one fixture's `{ name, context, ... }` registration capture.
const captures: any[] = [];
(globalThis as any).__UNDERLOAD_TOOL_CHECK__ = captures;

// One scripted model turn sequence, fully offline:
//   1. discover/enable `toolRegistry` through the always-declared `toolRequest`;
//   2. register modelProbe through that now-enabled toolRegistry;
//   3. call modelProbe on the NEXT request, with NO second discovery round;
//   4. finish with text.
// Requests are recorded so the check can assert what the model was actually
// offered, rather than trusting that "registration made it available".
//
// WHY THE FIRST TURN IS A DISCOVERY ROUND (not an accident of this script):
// R9-R11 demoted eleven runtime rows, `toolRegistry` included, from declared core
// to `visibility: 'searchable'` (src/tools/runtime/toolRegistry.tool.ts:45-49).
// src/harness.ts `visibleCoreTools` (src/harness.ts:1899-1916) declares ONLY
// `visibility === 'core'` definitions, and the call gate (src/harness.ts:7453-7463)
// rejects a searchable call that the current enabled set does not contain with
// `Tool "toolRegistry" is registered but not enabled yet.` So a published-source
// harness that never ran toolRequest cannot have the model call toolRegistry at
// all. Registration itself is unchanged, and a tool the model registers is
// auto-enabled for it immediately (src/harness.ts:2228-2238), which is exactly the
// "no second discovery round" behaviour asserted below.
const modelRequests: any[] = [];
const scriptedStream = async function* stream(request: any) {
    modelRequests.push(request);
    const turn = modelRequests.length;

    if (turn === 1) {
        // Exact-name selector: deterministic, and independent of how many
        // searchable fixtures the earlier host-side checks left registered.
        yield {
            type: 'done',
            stopReason: 'tool_calls',
            toolCalls: [
                {
                    id: 'model-discover',
                    name: 'toolRequest',
                    arguments: JSON.stringify({ names: ['toolRegistry'] })
                }
            ]
        };
        return;
    }

    if (turn === 2) {
        yield {
            type: 'done',
            stopReason: 'tool_calls',
            toolCalls: [
                {
                    id: 'model-register',
                    name: 'toolRegistry',
                    arguments: JSON.stringify({ name: 'modelProbe', sourcePath: MODEL_PROBE_PATH })
                }
            ]
        };
        return;
    }

    if (turn === 3) {
        yield {
            type: 'done',
            stopReason: 'tool_calls',
            toolCalls: [
                {
                    id: 'model-invoke',
                    name: 'modelProbe',
                    arguments: JSON.stringify({ payload: 'from-model' })
                }
            ]
        };
        return;
    }

    if (turn === 4) {
        yield { type: 'text', delta: 'model finished' };
        yield { type: 'done', stopReason: 'stop', toolCalls: [] };
        return;
    }

    throw new Error(`unexpected scripted model request ${turn}`);
};

try {
    writer = production.agent({ model: 'offline/scripted', stream: scriptedStream });
    H = production.harness({ agents: { writer }, presets: false });
} catch (error) {
    fail(`production harness could not start from the copied package: ${error instanceof Error ? error.message : String(error)}`);
}

// Fail with one actionable list before running the scenario. These are the
// contracts the kernel owner must expose for the self-modification loop; a packed
// tree that predates the feature (a stale `files` payload) is the most likely cause.
await check('production harness exposes the self-modification API', () => {
    assert.equal(typeof H.registerTool, 'function', 'H.registerTool is missing');
    assert.equal(typeof H.callTool, 'function', 'H.callTool is missing');
    assert.equal(typeof H.toolSource, 'function', 'H.toolSource is missing');
    assert.equal(typeof H.toolSources, 'function', 'H.toolSources is missing');
    assert.equal(typeof H.executeTool, 'function', 'H.executeTool is missing');
    assert.equal(typeof H.memory?.get, 'function', 'H.memory is missing');
    assert.equal(H.agent, writer);
    assert.equal(H.agents.writer, writer);

    const registrySource = H.toolSource('toolRegistry');
    assert.ok(registrySource, 'toolRegistry has no captured source revision');
    assert.equal(registrySource.sourcePath, 'tools/runtime/toolRegistry.tool.ts');
    assert.deepEqual(registrySource.dependencies, []);

    return { tool: 'toolRegistry', source: registrySource.sourcePath };
});

// Shipped source inventory. This is deliberately file-based (the copied src tree)
// rather than an import: the production package is the subject, and a source tree
// that lost an entry must fail before the synthetic fixtures divert attention.
await check('shipped source entry inventory is present in the copied package', () => {
    const runtimeDirectory = path.join(copiedSourceRoot, 'engine', 'tools', 'runtime');
    const runtimeEntries = readdirSync(runtimeDirectory)
        .filter((name) => name.endsWith('.ts'))
        .sort();

    // T25: app entries are discovered, not listed. Each folder is scanned
    // recursively for `*.tool.ts`; the inventory reports what is actually shipped,
    // so a new entry needs no edit here and a DELETED one still fails the
    // non-empty/`*.tool.ts` assertions below.
    const appDirectories = APP_TOOL_FOLDERS.map((folder) =>
        path.join(copiedSourceRoot, ...APP_TOOLS_ROOT, folder)
    );
    const appEntries = appDirectories
        .flatMap((directory) =>
            readdirSync(directory)
                .filter((name) => name.endsWith('.tool.ts'))
                .map((name) => `${path.basename(directory)}/${name}`)
        )
        .sort();

    // Known entries must exist. Extra entries are reported, not rejected: a future
    // source entry landing in the same directory is not a regression in this check.
    for (const name of RUNTIME_SOURCE_ENTRIES) {
        assert.ok(runtimeEntries.includes(name), `runtime source entry is missing: ${name}`);
    }

    // The app folder is the whole exclusion contract: `shared` IS the shared toolbox. It
    // must exist and must ship at least one `*.tool.ts`, or the toolbox silently loses a
    // tool — the same failure an empty scanned folder would cause.
    for (const folder of APP_TOOL_FOLDERS) {
        const directory = path.join(copiedSourceRoot, ...APP_TOOLS_ROOT, folder);
        assert.ok(existsSync(directory), `app tools folder is missing: ${folder}`);
        assert.ok(
            appEntries.some((entry) => entry.startsWith(`${folder}/`)),
            `app tools folder ships no *.tool.ts entry: ${folder}`
        );
    }

    const additionalRuntime = runtimeEntries.filter(
        (name) => !RUNTIME_SOURCE_ENTRIES.includes(name)
    );

    for (const relative of [
        ...RUNTIME_SOURCE_ENTRIES.map((name) => `tools/runtime/${name}`),
        ...appEntries.map((name) => `${APP_TOOLS_ROOT.join('/')}/${name}`),
        ...PRESET_SOURCE_ENTRIES
    ]) {
        const file = path.join(copiedSourceRoot, relative.startsWith('tools/') ? 'engine' : '', relative);
        assert.ok(existsSync(file), `shipped source entry is missing: ${relative}`);
        assert.ok(readFileSync(file, 'utf8').trim().length > 0, `shipped source entry is empty: ${relative}`);
    }

    // T14 web entries are not established yet. Report any dynamically discovered
    // web-looking app entries instead of inventing names or failing their absence.
    const webEntries = appEntries.filter((name) => /web/i.test(name));
    return {
        runtime: runtimeEntries.length,
        app: appEntries.length,
        preset: PRESET_SOURCE_ENTRIES.length,
        additionalRuntime,
        appEntries,
        webEntries
    };
});

// Startup registration (server/application bootstrap) must expose the exact source
// records the shared kernel captured. No direct source import is used: these are
// records on the live production harness.
await check('startup registration exposes source records for harness-owned core entries', () => {
    const records = Object.entries(STARTUP_SOURCE_ENTRIES).map(([name, sourcePath]) => {
        const source = H.toolSource(name);
        assert.ok(source, `startup tool "${name}" has no source record`);
        assert.equal(source.name, name);
        assert.equal(source.format, 'module');
        assert.equal(source.sourcePath, sourcePath);
        assert.deepEqual(source.dependencies, []);
        assert.deepEqual(source.checks, EXPECTED_CHECKS);
        assert.match(source.revision, /^[0-9a-f]{16}$/);
        return { name, sourcePath, revision: source.revision };
    });

    return { entries: records.length };
});

// Actual shipped app tool source (not a synthetic fixture). It is registered by the
// ordinary toolRegistry from the copied src path, gets a source record, and executes
// with its exact standalone result. T25: the path is the discovered app entry
// (server/tools/shared/textCount.tool.ts), not the old tool-sources copy.
await check('shipped app source entry compiles, registers, invokes, and keeps its record', async () => {
    const sourcePath = 'server/tools/shared/textCount.tool.ts';
    const result = await H.executeTool('toolRegistry', { name: 'textCount', sourcePath });

    assert.equal(result.name, 'textCount');
    assert.equal(result.created, true);
    assert.equal(result.replaced, false);
    assert.equal(result.sourcePath, sourcePath);
    assert.deepEqual(result.checks, EXPECTED_CHECKS);

    const source = H.toolSource('textCount');
    assert.ok(source, 'textCount has no source record');
    assert.equal(source.format, 'module');
    assert.equal(source.sourcePath, sourcePath);
    assert.deepEqual(source.dependencies, []);
    assert.deepEqual(source.checks, EXPECTED_CHECKS);

    assert.deepEqual(H.tools.textCount.tags, ['text', 'words', 'count']);
    assert.deepEqual(await H.executeTool('textCount', { text: 'héllo 😀' }), {
        words: 2,
        characters: 8
    });

    return { name: 'textCount', source: sourcePath };
});

// T14 web entries are opt-in at runtime: credentials/provider closure belong to a
// configured harness. Compile/register the shipped source entries to prove they are
// independently loadable without making a network call or inventing a provider.
await check('opt-in web source entries compile and keep source records', async () => {
    const installed = [];

    for (const file of WEB_SOURCE_ENTRIES) {
        const name = file.replace(/\.tool\.ts$/, '');
        const sourcePath = `tools/runtime/${file}`;
        // These rows are HARNESS-OWNED core declarations (`search`/`fetch`) or
        // opt-in rows registered by the host. A MODEL-facing new core name is now
        // refused by the shared kernel (D6: model-authored tools are searchable,
        // core is harness-owned), so this package check uses the trusted host
        // registration API. The compile/load/record assertions are the same kernel
        // path; only the model/provenance marker differs.
        const result = await H.registerTool({ name, sourcePath });

        assert.equal(result.name, name);
        assert.equal(result.created, true);
        assert.equal(result.replaced, false);
        assert.equal(result.sourcePath, sourcePath);
        assert.deepEqual(result.checks, EXPECTED_CHECKS);

        const source = H.toolSource(name);
        assert.ok(source, `${name} has no source record`);
        assert.equal(source.format, 'module');
        assert.equal(source.sourcePath, sourcePath);
        assert.deepEqual(source.dependencies, []);
        assert.deepEqual(source.checks, EXPECTED_CHECKS);
        installed.push(name);
    }

    // The entries are registered but not invoked: execution needs the configured
    // provider closure and would be a network operation.
    return { compiled: installed };
});

// ---------------------------------------------------------------------------
// Inventory freedom: a brand-new .tool.ts needs no catalogue/registry edit
// ---------------------------------------------------------------------------
//
// T21: the public preset surface is derived from the generated descriptor
// manifest, and discovery reads the filesystem. So a tool that simply LANDS in the
// package's default tools tree must be discoverable — and loadable — without any
// hand-maintained inventory being touched. This probe writes such a file into the
// COPIED package (never the repository source tree) and proves both halves.
// The editable label the source record carries (relative to the engine root), and
// the disk path the copied package writes it to.
const BRAND_NEW_PATH = 'tools/probe-auto/brandNew.tool.ts';
const BRAND_NEW_DISK_PATH = `engine/${BRAND_NEW_PATH}`;

await check('a brand-new .tool.ts is discovered and loadable with no inventory edit', async () => {
    writeSource(
        BRAND_NEW_DISK_PATH,
        `// Brand-new package entry written by scripts/check-package-tools.ts (T21).
import { tool } from '../../core';

// TWO properties on purpose: the single-property rule would hand \`execute\` the
// bare \`value\` string, and this fixture asserts the whole-object path.
export const metadata = {
    name: 'brandNew',
    description: 'A tool that only exists because its file exists.',
    tags: ['fixture', 'inventory-free'],
    visibility: 'searchable' as const,
    parameters: {
        type: 'object',
        properties: {
            value: { type: 'string' },
            note: { type: 'string' }
        },
        required: ['value'],
        additionalProperties: false
    }
};

export const registration = { group: 'preset', activation: 'always', order: 950 };

export const execute = async (context: any) => ({ echoed: context.parameters.value });

export const brandNew = tool({ ...metadata, execute });

export default brandNew;
`
    );

    // The public preset table is the GENERATED one: it must NOT contain the new
    // name, which is the proof that nothing regenerated and no inventory was edited.
    assert.equal(
        Object.prototype.hasOwnProperty.call(production.presetTools, 'brandNew'),
        false,
        'the shipped preset table already contained the fixture name'
    );

    // THE PROOF: a default harness (presets enabled) SCANS the copied package's
    // tools tree at construction. If the brand-new entry needed any hand-maintained
    // inventory — a catalogue row, a name list, a manual import switch — it would be
    // absent here, because none of those were touched.
    const scanWriter = production.agent({ model: 'offline/scripted', stream: scriptedStream });
    const scanning = production.harness({ agents: { writer: scanWriter } });

    const discovered = scanning.tools.brandNew;
    assert.ok(discovered, 'a brand-new .tool.ts was not discovered by a default harness');
    assert.equal(discovered.description, 'A tool that only exists because its file exists.');
    assert.deepEqual(discovered.tags, ['fixture', 'inventory-free']);

    // The source record proves the entry was compiled from ITS OWN path, not from a
    // generated manifest row (the manifest is a build artifact of the repository and
    // cannot know about a file added to an installed copy).
    const record = scanning.toolSource('brandNew');
    assert.ok(record, 'the brand-new entry has no source record');
    assert.equal(record.sourcePath, BRAND_NEW_PATH);

    // And it is loadable and callable through the ordinary startup path.
    assert.deepEqual(await scanning.executeTool('brandNew', { value: 'inventory-free' }), {
        echoed: 'inventory-free'
    });

    // A preset the package DOES ship keeps working in the same harness, so the new
    // row joined the catalogue rather than replacing it.
    assert.ok(scanning.tools.read, 'the shipped preset catalogue is missing read');

    return { discovered: BRAND_NEW_PATH, executed: 'brandNew' };
});

// ---------------------------------------------------------------------------
// Host path: register V1, invoke, then replace from the same editable path
// ---------------------------------------------------------------------------

const initialRegistryDefinition = H.tools.toolRegistry;
// Guard the inspection call against a packed tree that predates the feature: the API
// check above reports the
// missing method, and the scenario then fails per-check instead of crashing here.
const initialRegistryRevision =
    typeof H.toolSource === 'function' ? H.toolSource('toolRegistry')?.revision : undefined;

// Cross-check hand-off: each scenario step publishes what the next step must compare
// against. The definition object comes from the untyped built bundle, so it stays `any`;
// the revision is the kernel's source-record revision number, unset until its check runs.
let probeV1Definition: any;
let probeV1Revision: number | undefined;

await check('H.executeTool registers a shipped editable source through toolRegistry', async () => {
    const result = await H.executeTool('toolRegistry', {
        name: 'probe',
        sourcePath: PROBE_PATH
    });

    assert.equal(result.name, 'probe');
    assert.equal(result.created, true);
    assert.equal(result.replaced, false);
    assert.equal(result.sourcePath, PROBE_PATH);
    assert.equal(result.previousRevision, undefined);
    assert.deepEqual(result.checks, EXPECTED_CHECKS);

    const source = H.toolSource('probe');
    assert.ok(source, 'installed probe has no source record');
    assert.equal(source.name, 'probe');
    assert.equal(source.format, 'module');
    assert.equal(source.sourcePath, PROBE_PATH);
    assert.deepEqual(source.checks, EXPECTED_CHECKS);
    assert.equal(source.revision, result.revision);
    assert.match(source.revision, /^[0-9a-f]{16}$/);
    assert.deepEqual(
        source.dependencies.map((dependency: any) => dependency.path),
        [HELPER_PATH]
    );
    assert.match(source.dependencies[0].text, /helper-v1/);
    assert.deepEqual(H.tools.probe.tags, ['fixture', 'self-modifying']);
    assert.deepEqual(H.tools.probe.parameters, {
        type: 'object',
        properties: {
            payload: { type: 'string' },
            nested: { type: 'boolean' }
        },
        required: ['payload'],
        additionalProperties: false
    });

    probeV1Definition = H.tools.probe;
    probeV1Revision = result.revision;
    assert.ok(probeV1Definition);
    return { revision: result.revision, files: [PROBE_PATH, HELPER_PATH] };
});

await check('V1 invocation receives the exact live harness and writes harness memory', async () => {
    const result = await H.executeTool('probe', { payload: 'host-v1' });
    // Indexing, not `.at(-1)`: this package's tsconfig `lib` stops at es2015.collection,
    // so `Array.prototype.at` is outside the checked surface while the built bundle runs
    // on a Node that has it. Same value, and it type-checks for a published consumer.
    const captured = captures[captures.length - 1];

    assert.deepEqual(result, { revision: 1, helper: 'helper-v1', payload: 'host-v1' });
    assert.ok(captured && captured.kind === 'probe');
    assert.equal(captured.harness, H);
    assert.equal(captured.agent, writer);
    assert.equal(captured.agents, H.agents);
    assert.equal(captured.messages, 0);
    assert.deepEqual(captured.memoryRuns, []);
    assert.equal(captured.contextCallTool, 'function');
    assert.equal(captured.harnessCallTool, 'function');
    assert.deepEqual(H.memory.get('probe-runs'), ['host-v1']);

    return { harnessIdentity: captured.harness === H, memory: ['host-v1'] };
});

await check('replacing nested from the same source path is observed by a live call', async () => {
    const first = await H.executeTool('toolRegistry', {
        name: 'nested',
        sourcePath: NESTED_PATH
    });
    assert.equal(first.created, true);
    const nestedV1 = H.tools.nested;
    const nestedV1Revision = first.revision;

    const v1Result = await H.executeTool('nested', { payload: 'before', mode: 'host' });
    assert.deepEqual(v1Result, { version: 'nested-v1', payload: 'before', mode: 'host' });

    // Edit the SAME path. The probe was installed before this replacement and
    // must resolve the new definition at call time through H.callTool.
    writeSource(NESTED_PATH, nestedSource(2));
    const second = await H.executeTool('toolRegistry', {
        name: 'nested',
        sourcePath: NESTED_PATH
    });

    assert.equal(second.created, false);
    assert.equal(second.replaced, true);
    assert.equal(second.previousRevision, nestedV1Revision);
    assert.notEqual(second.revision, nestedV1Revision);
    assert.notEqual(H.tools.nested, nestedV1);

    const result = await H.executeTool('probe', { payload: 'host-v2', nested: true });
    assert.deepEqual(result, {
        revision: 1,
        helper: 'helper-v1',
        payload: 'host-v2',
        nested: { version: 'nested-v2', payload: 'host-v2', mode: 'live' }
    });
    assert.deepEqual(H.memory.get('probe-runs'), ['host-v1', 'host-v2']);

    return { nestedRevisions: [nestedV1Revision, second.revision], observed: 'nested-v2' };
});

// Hand-off for the helper-only edit step (same shape as the V1 pair above).
let probeV2Definition: any;
let probeV2Revision: number | undefined;

await check('helper-only edit changes the source revision and the installed behaviour', async () => {
    // Entry text is untouched between V1 and V2; only helper.ts changes. A source
    // record that ignored dependencies would keep the old revision and old text.
    const entryBefore = readFileSync(path.join(copiedSourceRoot, PROBE_PATH), 'utf8');
    writeSource(HELPER_PATH, helperSource(2));
    const entryAfter = readFileSync(path.join(copiedSourceRoot, PROBE_PATH), 'utf8');
    assert.equal(entryAfter, entryBefore, 'the helper-only step changed the entry text');

    const result = await H.executeTool('toolRegistry', {
        name: 'probe',
        sourcePath: PROBE_PATH,
        description: 'Fixture probe V2',
        parameters: {
            type: 'object',
            properties: {
                payload: { type: 'string' },
                nested: { type: 'boolean' },
                label: { type: 'string' }
            },
            required: ['payload']
        }
    });

    assert.equal(result.name, 'probe');
    assert.equal(result.created, false);
    assert.equal(result.replaced, true);
    assert.equal(result.previousRevision, probeV1Revision);
    assert.notEqual(result.revision, probeV1Revision);
    assert.equal(result.sourcePath, PROBE_PATH);
    assert.deepEqual(result.checks, EXPECTED_CHECKS);

    const source = H.toolSource('probe');
    assert.equal(source.revision, result.revision);
    assert.match(source.dependencies[0].text, /helper-v2/);

    assert.notEqual(H.tools.probe, probeV1Definition);
    assert.equal(H.tools.probe.description, 'Fixture probe V2');
    assert.deepEqual(H.tools.probe.parameters, {
        type: 'object',
        properties: {
            payload: { type: 'string' },
            nested: { type: 'boolean' },
            label: { type: 'string' }
        },
        required: ['payload']
    });

    const invocation = await H.executeTool('probe', { payload: 'host-v3' });
    const captured = captures[captures.length - 1];
    assert.deepEqual(invocation, { revision: 2, helper: 'helper-v2', payload: 'host-v3' });
    assert.equal(captured.harness, H);
    assert.deepEqual(captured.memoryRuns, ['host-v1', 'host-v2']);
    assert.deepEqual(H.memory.get('probe-runs'), ['host-v1', 'host-v2', 'host-v3']);

    probeV2Definition = H.tools.probe;
    probeV2Revision = result.revision;
    return { revision: result.revision, helper: 'helper-v2' };
});

// Hand-off for the V3 edit step (same shape as the V1 pair above).
let probeV3Definition: any;
let probeV3Revision: number | undefined;

await check('V3 edits entry and helper on the same path and preserves harness state', async () => {
    writeSource(HELPER_PATH, helperSource(3));
    writeSource(PROBE_PATH, probeSource('// V3 entry edit: the same path is recompiled, not cached.'));

    const result = await H.executeTool('toolRegistry', {
        name: 'probe',
        sourcePath: PROBE_PATH,
        description: 'Fixture probe V3',
        parameters: {
            type: 'object',
            properties: {
                payload: { type: 'string' },
                nested: { type: 'boolean' },
                label: { type: 'string' },
                note: { type: 'string' }
            },
            required: ['payload']
        }
    });

    assert.equal(result.name, 'probe');
    assert.equal(result.created, false);
    assert.equal(result.replaced, true);
    assert.equal(result.previousRevision, probeV2Revision);
    assert.notEqual(result.revision, probeV2Revision);
    assert.deepEqual(result.checks, EXPECTED_CHECKS);

    const source = H.toolSource('probe');
    assert.equal(source.revision, result.revision);
    assert.match(source.dependencies[0].text, /helper-v3/);

    assert.notEqual(H.tools.probe, probeV2Definition);
    assert.equal(H.tools.probe.description, 'Fixture probe V3');

    const invocation = await H.executeTool('probe', { payload: 'host-v4' });
    const captured = captures[captures.length - 1];
    assert.deepEqual(invocation, { revision: 3, helper: 'helper-v3', payload: 'host-v4' });
    assert.equal(captured.harness, H);
    assert.equal(captured.agent, writer);
    assert.equal(captured.messages, 0);
    assert.deepEqual(captured.memoryRuns, ['host-v1', 'host-v2', 'host-v3']);
    assert.deepEqual(H.memory.get('probe-runs'), ['host-v1', 'host-v2', 'host-v3', 'host-v4']);
    assert.equal(H.agents.writer, writer);
    assert.equal(H.agent, writer);

    probeV3Definition = H.tools.probe;
    probeV3Revision = result.revision;
    return {
        revisions: [probeV1Revision, probeV2Revision, probeV3Revision],
        memory: H.memory.get('probe-runs')
    };
});

// ---------------------------------------------------------------------------
// Failed registration must never publish
// ---------------------------------------------------------------------------

await check('syntax failure, top-level throw, and invalid exports preserve V3', async () => {
    const failures = [];

    // 1. TypeScript/JavaScript syntax failure.
    writeSource(PROBE_PATH, 'export const probe = (\n');
    const syntax = await rejectionOf(() =>
        H.executeTool('toolRegistry', { name: 'probe', sourcePath: PROBE_PATH })
    );
    assert.match(String(syntax.message), /^Tool source could not be transpiled:/);
    assert.ok(String(syntax.message).includes(PROBE_PATH), 'diagnostic omitted the editable source path');
    failures.push(String(syntax.message).split('\n')[0]);

    // 2. Valid syntax, top-level evaluation throws before exports are usable.
    writeSource(PROBE_PATH, "throw new Error('fixture-top-level');\nexport const probe = 1;\n");
    const loading = await rejectionOf(() =>
        H.executeTool('toolRegistry', { name: 'probe', sourcePath: PROBE_PATH })
    );
    assert.equal(
        String(loading.message),
        `Tool source "${PROBE_PATH}" could not be loaded: fixture-top-level`
    );
    failures.push(String(loading.message));

    // 3. Valid module, no acceptable tool export and no metadata + execute pair.
    writeSource(PROBE_PATH, 'export const probe = 1;\nexport default 42;\n');
    const invalid = await rejectionOf(() =>
        H.executeTool('toolRegistry', { name: 'probe', sourcePath: PROBE_PATH })
    );
    assert.equal(
        String(invalid.message),
        'Tool module did not export a tool: expected a named/default Tool, or `metadata` + `execute` exports.'
    );
    failures.push(String(invalid.message));

    // Registry entry itself: same definition object, same metadata, same schema,
    // same captured revision. Publication never partially replaced it.
    assert.equal(H.tools.probe, probeV3Definition);
    assert.equal(H.tools.probe.description, 'Fixture probe V3');
    assert.deepEqual(H.tools.probe.parameters, {
        type: 'object',
        properties: {
            payload: { type: 'string' },
            nested: { type: 'boolean' },
            label: { type: 'string' },
            note: { type: 'string' }
        },
        required: ['payload']
    });
    assert.equal(H.toolSource('probe').revision, probeV3Revision);

    // The old implementation is still runnable after all three failures.
    const invocation = await H.executeTool('probe', { payload: 'after-failures' });
    assert.deepEqual(invocation, { revision: 3, helper: 'helper-v3', payload: 'after-failures' });

    return { failures: failures.length, revision: probeV3Revision };
});

await check('failed registration of a NEW name creates no entry', async () => {
    // Inline source with a syntax error: the candidate is named by the request,
    // not by a readable module, so this exercises the new-name path directly.
    const error = await rejectionOf(() =>
        H.executeTool('toolRegistry', {
            name: 'candidateOnly',
            moduleText: 'export const candidateOnly = (\n'
        })
    );

    assert.match(String(error.message), /^Tool source could not be transpiled:/);
    assert.equal(H.tools.candidateOnly, undefined);
    assert.equal(H.toolSource('candidateOnly'), undefined);

    return { name: 'candidateOnly', registered: false };
});

// ---------------------------------------------------------------------------
// Model path: discover toolRegistry, register a tool, then call it without a
// second discovery round
// ---------------------------------------------------------------------------

await check('scripted model discovers toolRegistry, registers a tool, and invokes it without a second discovery round', async () => {
    const answer = await H('go');

    assert.equal(answer.content, 'model finished');
    assert.equal(answer.stopReason, 'stop');
    assert.deepEqual(answer.toolCalls, []);
    assert.equal(modelRequests.length, 4);

    // The declared names are part of the failure message on purpose: whether a core tool
    // is missing entirely or was evicted by the session's enabled-tool cap changes the
    // diagnosis, and this scenario has to say which one happened.
    const declaredNames = (index: number): string[] => (modelRequests[index]?.tools ?? []).map((declaration: any) => declaration.name);
    const declares = (index: number, name: string): boolean =>
        modelRequests[index].tools.some((declaration: any) => declaration.name === name);

    // Request 1: only the standing core set is declared. `toolRequest` is the entry
    // point for everything else, and `toolRegistry` is deliberately NOT declared here
    // (R9-R11 searchable demotion; see the scriptedStream comment above).
    assert.equal(
        declares(0, 'toolRequest'),
        true,
        `the first request did not declare the core toolRequest tool (declared: ${declaredNames(0).join(', ')})`
    );
    assert.equal(
        declares(0, 'toolRegistry'),
        false,
        `toolRegistry is searchable and must not be declared before it is enabled (declared: ${declaredNames(0).join(', ')})`
    );

    // Request 2: the toolRequest enable took effect, so the registry is now declared.
    assert.equal(
        declares(1, 'toolRegistry'),
        true,
        `toolRegistry was not declared after toolRequest enabled it (declared: ${declaredNames(1).join(', ')})`
    );

    // Request 3: the tool the model just registered is declared WITHOUT another
    // discovery round, which is the self-modification contract this check exists for.
    assert.equal(
        declares(2, 'modelProbe'),
        true,
        `modelProbe was not declared on the request immediately after registration (declared: ${declaredNames(2).join(', ')})`
    );
    assert.equal(
        declares(2, 'toolRequest'),
        true,
        'the core discovery tool disappeared from the request'
    );

    // Request 4: the enabled searchable set is stable across the finishing turn; the
    // cap is per turn, so nothing may have been evicted mid-scenario.
    assert.deepEqual(
        declaredNames(3),
        declaredNames(2),
        'the declared tool set changed between the invocation turn and the finishing turn'
    );

    const registration = JSON.parse(
        writer.messages.find((message: any) => message.role === 'tool' && message.toolCallId === 'model-register').content
    );
    assert.equal(registration.name, 'modelProbe');
    assert.equal(registration.created, true);
    assert.equal(registration.replaced, false);
    assert.equal(registration.sourcePath, MODEL_PROBE_PATH);
    assert.deepEqual(registration.checks, EXPECTED_CHECKS);

    const invocation = writer.messages.find(
        (message: any) => message.role === 'tool' && message.toolCallId === 'model-invoke'
    );
    assert.equal(invocation.name, 'modelProbe');
    assert.equal(invocation.content, '{"revision":"model-probe","payload":"from-model"}');

    // The discovery turn is part of the transcript, so the modelProbe fixture sees
    // two more messages than the registration turn alone would produce.
    const modelProbeCaptures = captures.filter((entry) => entry.kind === 'model-probe');
    const captured = modelProbeCaptures[modelProbeCaptures.length - 1];
    assert.ok(captured, 'modelProbe did not record its execution context');
    assert.equal(captured.harness, H);
    assert.equal(captured.agent, writer);
    assert.equal(captured.agents, H.agents);
    assert.equal(captured.messages, 6);
    assert.deepEqual(captured.memoryRuns, [
        'host-v1',
        'host-v2',
        'host-v3',
        'host-v4',
        'after-failures'
    ]);

    assert.deepEqual(
        writer.messages.map((message: any) => message.role),
        ['user', 'assistant', 'tool', 'assistant', 'tool', 'assistant', 'tool', 'assistant']
    );
    assert.equal(writer.messages[0].content, 'go');
    assert.equal(writer.messages[7].content, 'model finished');
    assert.equal(H.memory.get('probe-runs').length, 5);

    return {
        requests: modelRequests.length,
        declaredAfterRegistration: declares(2, 'modelProbe'),
        result: invocation.content
    };
});

// ---------------------------------------------------------------------------
// toolRegistry replaces itself twice, registers tools, survives failure
// ---------------------------------------------------------------------------

await check('toolRegistry V1 replaces itself with V2 while its invocation completes', async () => {
    const v1Definition = H.tools.toolRegistry;
    assert.equal(v1Definition, initialRegistryDefinition);

    // This call executes the ORIGINAL registry tool. Inside that invocation the
    // kernel publishes V2; V1 must still return a normal success result.
    const result = await H.executeTool('toolRegistry', {
        name: 'toolRegistry',
        sourcePath: REGISTRY_V2_PATH
    });

    assert.equal(result.name, 'toolRegistry');
    assert.equal(result.created, false);
    assert.equal(result.replaced, true);
    assert.equal(result.previousRevision, initialRegistryRevision);
    assert.notEqual(result.revision, initialRegistryRevision);
    assert.equal(result.sourcePath, REGISTRY_V2_PATH);
    assert.deepEqual(result.checks, EXPECTED_CHECKS);

    assert.notEqual(H.tools.toolRegistry, v1Definition);
    const source = H.toolSource('toolRegistry');
    assert.equal(source.sourcePath, REGISTRY_V2_PATH);
    assert.equal(source.revision, result.revision);

    return { from: initialRegistryRevision, to: result.revision };
});

// Hand-off for the registry-replacement step (same shape as the probe pairs above).
let registryV2Definition: any;
let registryV2Revision: number | undefined;

await check('replacement registry V2 registers another tool through the harness kernel', async () => {
    registryV2Definition = H.tools.toolRegistry;
    registryV2Revision = H.toolSource('toolRegistry').revision;

    const result = await H.executeTool('toolRegistry', {
        name: 'registryChild',
        sourcePath: REGISTRY_CHILD_PATH
    });

    assert.equal(result.registry, 'v2');
    assert.equal(result.name, 'registryChild');
    assert.equal(result.created, true);
    assert.equal(result.replaced, false);
    assert.equal(result.sourcePath, REGISTRY_CHILD_PATH);
    assert.deepEqual(result.checks, EXPECTED_CHECKS);
    assert.ok(H.tools.registryChild);
    assert.equal(H.toolSource('registryChild').sourcePath, REGISTRY_CHILD_PATH);

    const invocation = await H.executeTool('registryChild', { payload: 'child-v2' });
    assert.deepEqual(invocation, { ok: true, payload: 'child-v2' });

    return { registry: result.registry, child: result.name };
});

await check('a failed self-replacement leaves V2 installed and usable', async () => {
    const result = await rejectionOf(() =>
        H.executeTool('toolRegistry', {
            name: 'toolRegistry',
            sourcePath: REGISTRY_BROKEN_PATH
        })
    );

    assert.match(String(result.message), /^Tool source could not be transpiled:/);
    assert.equal(H.tools.toolRegistry, registryV2Definition);
    assert.equal(H.toolSource('toolRegistry').revision, registryV2Revision);
    assert.equal(H.toolSource('toolRegistry').sourcePath, REGISTRY_V2_PATH);

    // V2 must still be able to register after its own failed replacement.
    const child = await H.executeTool('toolRegistry', {
        name: 'registryChildTwo',
        sourcePath: REGISTRY_CHILD_PATH
    });
    assert.equal(child.registry, 'v2');
    assert.equal(child.created, true);
    assert.ok(H.tools.registryChildTwo);

    return { preserved: REGISTRY_V2_PATH, stillUsable: child.registry };
});

await check('replacement registry V2 replaces itself with V3, then V3 registers another tool', async () => {
    const v2Definition = H.tools.toolRegistry;

    // Second self-replacement: V2 executes and publishes V3.
    const replacement = await H.executeTool('toolRegistry', {
        name: 'toolRegistry',
        sourcePath: REGISTRY_V3_PATH
    });

    assert.equal(replacement.registry, 'v2');
    assert.equal(replacement.name, 'toolRegistry');
    assert.equal(replacement.created, false);
    assert.equal(replacement.replaced, true);
    assert.equal(replacement.previousRevision, registryV2Revision);
    assert.notEqual(replacement.revision, registryV2Revision);
    assert.equal(replacement.sourcePath, REGISTRY_V3_PATH);
    assert.notEqual(H.tools.toolRegistry, v2Definition);
    assert.equal(H.toolSource('toolRegistry').sourcePath, REGISTRY_V3_PATH);

    const registryV3Revision = replacement.revision;
    assert.equal(H.toolSource('toolRegistry').revision, registryV3Revision);

    // V3 now registers a third child, proving the second replacement's tool is
    // itself an ordinary registration entry and can reach the kernel.
    const child = await H.executeTool('toolRegistry', {
        name: 'registryChildThree',
        sourcePath: REGISTRY_CHILD_PATH
    });
    assert.equal(child.registry, 'v3');
    assert.equal(child.name, 'registryChildThree');
    assert.equal(child.created, true);
    assert.equal(child.replaced, false);
    assert.ok(H.tools.registryChildThree);

    const invocation = await H.executeTool('registryChildThree', { payload: 'child-v3' });
    assert.deepEqual(invocation, { ok: true, payload: 'child-v3' });

    const sources = H.toolSources();
    assert.ok(sources.some((source: any) => source.name === 'toolRegistry' && source.sourcePath === REGISTRY_V3_PATH));
    assert.ok(sources.some((source: any) => source.name === 'registryChild'));
    assert.ok(sources.some((source: any) => source.name === 'registryChildTwo'));
    assert.ok(sources.some((source: any) => source.name === 'registryChildThree'));

    return {
        registry: ['tools/runtime/toolRegistry.tool.ts', REGISTRY_V2_PATH, REGISTRY_V3_PATH],
        children: ['registryChild', 'registryChildTwo', 'registryChildThree']
    };
});

// ---------------------------------------------------------------------------
// Final invariants across the whole scenario
// ---------------------------------------------------------------------------

await check('all tool contexts saw one strict-identical harness and intact state', () => {
    const probeCaptures = captures.filter((entry) => entry.kind === 'probe');
    const modelCaptures = captures.filter((entry) => entry.kind === 'model-probe');

    assert.equal(probeCaptures.length, 5);
    assert.equal(modelCaptures.length, 1);
    assert.deepEqual(
        probeCaptures.map((entry) => entry.revision),
        [1, 1, 2, 3, 3]
    );
    assert.deepEqual(
        probeCaptures.map((entry) => entry.helper),
        ['helper-v1', 'helper-v1', 'helper-v2', 'helper-v3', 'helper-v3']
    );

    for (const entry of [...probeCaptures, ...modelCaptures]) {
        assert.equal(entry.harness, H, 'a tool received a different harness reference');
        assert.equal(entry.agent, writer, 'a tool received a different primary agent');
        assert.equal(entry.agents, H.agents, 'a tool received a different agents record');
    }

    assert.equal(H.agent, writer);
    assert.equal(H.agents.writer, writer);
    assert.deepEqual(H.memory.get('probe-runs'), [
        'host-v1',
        'host-v2',
        'host-v3',
        'host-v4',
        'after-failures'
    ]);
    assert.deepEqual(
        writer.messages.map((message: any) => message.role),
        ['user', 'assistant', 'tool', 'assistant', 'tool', 'assistant', 'tool', 'assistant']
    );

    const probeSource = H.toolSource('probe');
    assert.equal(probeSource.sourcePath, PROBE_PATH);
    assert.match(probeSource.dependencies[0].text, /helper-v3/);
    assert.equal(H.toolSource('probe').revision, probeV3Revision);
    assert.equal(new Set([probeV1Revision, probeV2Revision, probeV3Revision]).size, 3);

    return {
        captures: probeCaptures.length + modelCaptures.length,
        harness: 'strict-identical',
        memory: H.memory.get('probe-runs')
    };
});

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

if (!keep) rmSync(work, { recursive: true, force: true });

const failed = results.filter((result) => !result.ok);
if (failed.length > 0) {
    fail(`${failed.length} check(s) failed: ${failed.map((result) => result.name).join(', ')}`);
}

console.log(`package tools: ${results.length} check(s) OK`);
