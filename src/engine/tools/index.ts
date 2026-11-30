// @underload/harness tools — the preset catalogue, grouped by capability.
//
// One file per tool, one folder per capability, so the folder reads as the list of
// what ships out of the box:
//
//   syntax/   syntax (javascript, typescript, tsx, jsx, json or python, named by
//             the caller)
//   files/    read, write, edit, files (list, move, copy, delete, mkdir), glob, grep
//   command/  shell, gitDiff
//   runtime/  the harness-owned core entries (toolRequest, toolCreate, …) — moved
//             here from the old top-level `runtime-tools/` folder (T21)
//   websearch/ search — opt-in, per-harness (NOT in `presetTools`: it needs a
//             provider key, which belongs to one harness; Exa / Tavily / Linkup,
//             default provider exa > tavily > linkup; see createWebSearchTool)
//   webfetch/  fetch — opt-in, per-harness (the `native` GET is ALWAYS the
//             default and needs no key; the `exa` / `linkup` crawler providers
//             appear only when that provider's key exists; see createWebFetchTool)
//   webdownload/ download — always-registered, searchable file retrieval
//             (<=20 MiB, any content type) whose bytes travel to the model as
//             multimodal input through the `toolMedia()` envelope
//
// NAMING: a tool is named for what it does best — a single action when the action is
// the capability (read, write, edit, glob, grep, shell), the domain it owns when one verb
// would undersell it (files manages files and folders: list, move, copy, delete, mkdir).
// See the NAMING note in ./catalogue.ts. Renames (fileWrite -> write, fileGlob ->
// glob + grep, syntaxCheck -> syntax, fileList -> files) have NO aliases, because two
// names for one tool makes discovery ambiguous.
//
// Lazy, not eager (R1b)
// --------------------
// Importing this module does NOT import any implementation, and therefore does not
// load `node:fs`, `node:child_process`, `node:vm`, or a Python probe. Each export is
// a callable Tool proxy whose metadata comes from the discovered descriptor
// catalogue (via ./descriptors) and whose body is fetched by a generated `import()`
// — or compiled from its editable source when the entry is newer than the generated
// manifest (T24) — on first execution. That keeps a harness cheap to construct and a
// catalogue cheap to enumerate, while preserving the exact Tool contract the
// registry relies on:
//
//     await syntax({ code: 'print(1)', language: 'python' });    // true
//     await read(['package.json']);                            // { files: […], truncated, bytes, contentBudget }
//     await write([{ path: 'a.txt', content: 'hi' }]);          // [{ path, bytes }]
//     await grep({ pattern: 'TODO', patterns: ['*.ts'] });      // { matches, truncated, bytes, contentBudget }
//     harness({ tools: { syntax, read } });                    // the model calls them
//
// DERIVED TABLE, HAND-WRITTEN API (T21 → T24)
// -------------------------------------------
// `presetTools` is BUILT from the discovered descriptors: no row here names a
// metadata constant or an implementation module. The named exports below are the
// package's API surface (`@underload/harness` re-exports them by name), so they stay
// spelled out — they are a contract, not an inventory. Each one reads the SAME proxy
// instance the table holds, so `presetTools.read === read`.
//
// Adding a tool therefore means adding one `.tool.ts` file. T24: `./descriptors`
// derives its catalogue from a LIVE scan on Node, so a cold process already lists
// and loads the new entry; the generated manifest is only the browser fallback and
// no longer has to be regenerated for the Node surface to see the file. This file
// only needs a named export if the tool is meant to be part of the public import
// surface.
//
// R18: read/write/edit/glob/grep are **core** and declared up front; download,
// files, syntax, shell, and gitDiff stay **searchable**, so the model asks
// toolRequest for `download`, `files`/`list`/`move`/`delete`, `shell`, `git`, … and
// discovery enables the matches. The opt-in web tools stay out of this table entirely
// (see the two factory notes below). A harness preloads `presetTools` unless it is
// created with `presets: false`.
//
// They are deliberately opinionated about *shape* and unopinionated about
// *policy*: no sandboxing, no confirmation prompts, no allowlists. A harness that
// needs a fence wraps `execute`, or runs the process inside one.
//
// Build note: the generated dynamic imports turn into separate chunks. The
// published `dist/` must ship them next to `underload-harness.mjs` (package.json
// includes all of dist), and `inlineDynamicImports` must stay off — inlining would
// hoist the Node built-in imports back into the entry and defeat the split.
import { lazyTool } from './lazy';
import { PRESET_DESCRIPTORS } from './descriptors';
import type {
    FileEditParameters,
    FileEditResult,
    FileGlobParameters,
    FileGlobResult,
    FileGrepParameters,
    FileGrepResult,
    FilesOperation,
    FilesParameters,
    FilesResult,
    FileReadParameters,
    FileReadResult,
    FileWriteResult
} from './files';
import type { CommandRunParameters, CommandRunResult, GitDiffParameters, GitDiffResult } from './command';
import type { SyntaxCheckParameters } from './syntax';
// `download`'s argument/result shapes are owned by ../types (the single type
// owner), not by the entry, because the harness and the server both name them.
import type { DownloadParameters, DownloadResult, Tool } from '../types';

// One lazy proxy per discovered preset, keyed by wire name, in descriptor order.
// Built once at module evaluation: metadata only, so no implementation is loaded.
const presetProxies: Readonly<Record<string, Tool>> = Object.fromEntries(
    PRESET_DESCRIPTORS.map((descriptor) => [descriptor.name, lazyTool(descriptor.name)])
);

// Read a discovered proxy for a NAMED export below. Throws at module evaluation
// when the generated manifest has no such entry, so a renamed/removed tool fails
// loudly at import time instead of publishing an undefined export.
const presetProxy = <TParameters, TResult>(name: string): Tool<TParameters, TResult> => {
    const proxy = presetProxies[name];

    if (proxy === undefined) {
        throw new Error(`No tool descriptor was generated for the preset "${name}".`);
    }

    return proxy as Tool<TParameters, TResult>;
};

// The named exports. Type parameters are spelled out so a direct call keeps its
// precise signature even though the implementation is loaded lazily.
export const syntax = presetProxy<SyntaxCheckParameters, boolean>('syntax');

// The four batched file tools: each takes the array its single schema property
// declares, so a direct call and a model call reach `execute` identically.
export const read = presetProxy<FileReadParameters, FileReadResult>('read');
export const write = presetProxy<{ path: string; content: string }[], FileWriteResult>('write');
export const edit = presetProxy<FileEditParameters, FileEditResult>('edit');
// The file/folder manager (list, move, copy, delete, mkdir). It replaced `fileList`:
// the paged listing is now the `list` operation, and paging state travels inside that
// entry's receipt, so the one tool declares ONE array property (`ops`) like the rest of
// the batch instead of being the catalogue's batching exception.
export const files = presetProxy<FilesParameters, FilesResult>('files');
// The two search presets, split from the old `fileGlob` mode switch. Each declares
// several properties, so both receive the whole object; glob answers with file names
// and grep answers with matching lines.
export const glob = presetProxy<FileGlobParameters, FileGlobResult>('glob');
export const grep = presetProxy<FileGrepParameters, FileGrepResult>('grep');

export const shell = presetProxy<CommandRunParameters, CommandRunResult>('shell');
export const gitDiff = presetProxy<GitDiffParameters, GitDiffResult>('gitDiff');

// `download` is a preset like the file tools, but its payload is BYTES: it
// returns a `toolMedia()` envelope whose attachments the harness stores on the
// committed tool message (core/tool-media.ts). It is registered always and
// declared as core, because the user asked for file retrieval to be a standing
// capability, not something discovery has to find.
export const download = presetProxy<DownloadParameters, DownloadResult>('download');

// NOTE: the bounded-read constants live in ./files/read and are deliberately
// NOT re-exported here. A VALUE re-export from './files' would statically evaluate
// the implementation module and destroy the lazy-loading contract this file tests
// (the folder barrels are therefore type-only — see ./files/index.ts).
export type { SyntaxCheckLanguage, SyntaxCheckParameters } from './syntax';
export type {
    FileEditEntry,
    FileEditParameters,
    FileEditResult,
    FileEditResultEntry,
    FileGlobParameters,
    FileGlobResult,
    FileGrepMatch,
    FileGrepParameters,
    FileGrepResult,
    FilesOperation,
    FilesOperationResult,
    FilesParameters,
    FilesResult,
    FileReadEntry,
    FileReadParameters,
    FileReadResult,
    FileReadTarget,
    FileWriteEntry,
    FileWriteParameters,
    FileWriteResult,
    FileWriteResultEntry
} from './files';
export type {
    CommandRunParameters,
    CommandRunResult,
    GitDiffParameters,
    GitDiffResult
} from './command';

// Web search is intentionally outside `presetTools`: a preset is shared by every
// harness, while a search tool closes over that harness's key. harness.ts calls
// this factory only when `websearch` is configured (the configuration property
// keeps its name; only the TOOL is called search), and the factory returns
// undefined when no provider key is available.
export { createWebSearchTool, WEB_SEARCH_METADATA, WEB_SEARCH_TOOL_NAME } from './websearch';
export type { WebSearchMetadata } from './websearch';
export type {
    WebsearchConfiguration,
    WebSearchMatch,
    WebSearchParameters,
    WebsearchProvider,
    WebsearchProviderConfiguration,
    WebSearchResult
} from '../types';

// Page fetch sits beside web search for the same reason: it is opt-in per
// harness (the `exa` and `linkup` providers close over that harness's keys).
// Unlike search, the factory always returns a tool, because its default provider
// (`native`) needs no credential and is never replaced by a hosted one silently —
// `provider` picks the crawler per call. harness.ts registers it only when
// `webfetch` is set.
export { createWebFetchTool, WEB_FETCH_METADATA, WEB_FETCH_TOOL_NAME } from './webfetch';
export type {
    WebFetchConfiguration,
    WebFetchParameters,
    WebFetchProvider,
    WebFetchResult
} from '../types';

// The browser family sits beside the web pair for the same reason: each tool is opt-in per
// harness, and what it closes over is that harness's launch posture (binary or CDP
// endpoint, SSRF allowlist, concurrency, the optional `capture` seam, and the cap on live
// instances) rather than a credential. None of them is in `presetTools` — a preset is
// shared by every harness, and a browser is a deployment dependency the default harness
// must not advertise.
//
// The factories themselves import nothing external: Playwright, `node:path`, `node:url`,
// and `node:dns/promises` all load lazily inside `./playwright`, because this line makes
// the module statically reachable from `src/engine/browser.ts`.
export {
    BROWSER_METADATA,
    BROWSER_TOOL_NAME,
    closeBrowserInstances,
    closeScreenshotBrowsers,
    createBrowserTool,
    createBrowserToolset,
    createUserClickTool,
    createUserTypeTool,
    createScreenshotTool,
    SCREENSHOT_METADATA,
    SCREENSHOT_TOOL_NAME,
    USER_CLICK_METADATA,
    USER_CLICK_TOOL_NAME,
    USER_TYPE_METADATA,
    USER_TYPE_TOOL_NAME
} from './browser';
export type {
    BrowserInstanceAction,
    BrowserInstanceHandle,
    BrowserInstanceLauncher,
    BrowserInstanceSummary,
    BrowserInstanceViewport,
    BrowserParameters,
    BrowserToolConfiguration,
    BrowserToolResult,
    ScreenshotCapture,
    ScreenshotCaptureSpec,
    ScreenshotCapturedImage,
    ScreenshotParameters,
    ScreenshotResolvedRequest,
    ScreenshotTile,
    ScreenshotViewport,
    UserClickParameters,
    UserClickResult,
    UserTypeParameters,
    UserTypeResult
} from '../types';
export type {
    BrowserInstanceRegistry,
    BrowserInstanceRegistryOptions,
    BrowserToolOptions,
    BrowserToolset,
    BrowserToolsetOptions,
    ScreenshotToolOptions
} from './browser';

// THE CANVAS FAMILY (the 2026-11-30 canvas-tool brief §9.3). It sits beside the browser block
// for the same reason: three opt-in tools that close over ONE per-harness registry (the ids,
// the cap, the retained vector scenes, the per-entry queue) rather than a credential, and none
// of them is in `presetTools` — a preset is shared by every harness, and a canvas is a
// capability the default harness must not advertise.
//
// WHY `userView` COMES FROM './surface' AND NOT './canvas': the door's first act is to resolve
// `surfaceId` through the router and its second is the capability check, so it lives with the
// router (§6.1). `createCanvasToolset` still builds all three doors, and this barrel is the
// single place a host reaches for the whole family.
//
// LAZINESS (§7.5): the value exports below evaluate ./canvas and ./surface, and NEITHER may
// statically import Playwright or a `node:` builtin — `canvas/render.ts` loads the engine
// through a non-literal `import()` inside the returned renderer, which is the only path to it.
// THE GATE FOR THAT RULE IS `./canvas/laziness.test.ts`: it walks the STATIC import closure of
// the canvas and surface modules (roots discovered from the directories) and fails on any edge
// that pulls the Playwright driver or a bare `node:` module.
// `scripts/check-package-types.ts` §2 is a different graph and does NOT police this: it walks the
// REAL source graph from `src/engine/browser.ts` (this barrel is on it) and fails only if that
// graph becomes able to reach the Node root (`src/index.ts`) or the server barrel
// (`src/server/index.ts`) — the browser-root/server-surface seam of the published source.
export {
    CANVAS_ID_PATTERN,
    CANVAS_METADATA,
    CANVAS_TOOL_NAME,
    createCanvasTool,
    createCanvasToolset,
    createUserDrawTool,
    USER_DRAW_METADATA,
    USER_DRAW_TOOL_NAME
} from './canvas';
// The registry factory comes from the module that owns it: `createCanvasToolset` builds the
// registry, but the registry TYPE is the public seam a host registers on the router and a
// catalogue reads, exactly as `BrowserInstanceRegistry` is for the browser family (§9.2).
export { createCanvasInstanceRegistry } from './canvas/instances';
// The DEFAULT rasterizer, exported so a host that wants a canvas-only deployment pointing at a
// running Chromium can build the renderer itself and pass it as `configuration.render`.
export { createPlaywrightCanvasRenderer } from './canvas/render';
export {
    createSurfaceRouter,
    createUserViewTool,
    SURFACE_CAPABILITIES,
    SURFACE_ID_PATTERN,
    SURFACE_KINDS,
    USER_VIEW_METADATA,
    USER_VIEW_TOOL_NAME
} from './surface';
export type {
    CanvasToolOptions,
    CanvasToolset,
    CanvasToolsetOptions,
    UserDrawToolOptions
} from './canvas';
export type { SurfaceEntry, SurfaceRouter, UserViewToolOptions } from './surface';
// `CanvasRenderedImage` joins them: it is the `render` result — the fitted ladder plus the
// identity of the scene snapshot it depicts (review finding F1) — and a host that implements the
// registry seam has to be able to name it.
export type {
    CanvasInstanceRegistry,
    CanvasInstanceRegistryOptions,
    CanvasRenderedImage
} from './canvas/instances';
export type { PlaywrightCanvasRendererOptions } from './canvas/render';
// The family's public vocabulary: the op union and the scene/receipt shapes the §9.2 brief
// puts in ../types, re-exported here so a host typing a `createCanvasToolset` result never
// reaches past the barrel. (The registry TYPES above are the one exception to the rule, because
// `CanvasInstanceRegistry` is the seam the harness registers on the router.)
export type {
    CanvasAction,
    CanvasInstanceSummary,
    CanvasOp,
    CanvasParameters,
    CanvasRegion,
    CanvasRenderer,
    CanvasRenderRequest,
    CanvasRenderSession,
    CanvasScene,
    CanvasToolConfiguration,
    CanvasToolResult,
    SurfaceCapabilities,
    SurfaceKind,
    UserDrawParameters,
    UserDrawResult,
    UserViewParameters,
    UserViewResult
} from '../types';

// `download` IS in `presetTools` (no credential, no per-harness closure), but its
// types are re-exported here like the web tools' so a direct caller can type the
// envelope result without reaching into an internal path.
export type { DownloadParameters, DownloadResult } from '../types';

// The preload catalogue, keyed by the name the model calls. `harness()` spreads
// this into its registry by default, and the harness app's server uses it to offer
// direct calls without building a harness. Values are lazy proxies, so spreading
// this object costs no implementation imports, and the key set is exactly the
// discovered preset descriptors — never a hand-written list.
export const presetTools: Readonly<Record<string, Tool>> = presetProxies;
