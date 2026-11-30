// The catalogue shared by the CLI and the HTTP server.
//
// Nothing here is exported from the package root: the published surface stays
// `src/harness.ts`. This folder is the application built on top of that surface —
// it defines the presets the app can run and the tools it can call directly.
//
// RUNTIME, NOT MODULE STATE
// -------------------------
// The direct-call catalogue now includes `search`, which depends on a provider
// key. Keys arrive from `.env`, and the src/server/CLI load that file *after* their
// imports are evaluated. A module-level catalogue would therefore capture whatever
// the environment happened to contain at import time (usually nothing). So the
// catalogue is a factory:
//
//     const { entries, tools, find } = createToolCatalogue();
//
// Call it after `loadEnvironmentFile()` — `src/server/start.ts` does exactly that —
// and pass the result into `createHarnessHandler`. Live sessions are unaffected:
// presets opt into `websearch: true` (the configuration field keeps its name) and read the same environment when the
// harness is constructed, which already happens after the load.
//
// Cross-references:
//   - ./websearch  — the always-listed, conditionally-callable search entry
//   - ./browser    — the four browser doors, gated by the `browser` opt-in and Chromium
//   - ./canvas     — the three canvas doors, gated by the `canvas` opt-in (and `userView`
//                    alone by Chromium)
//   - ./types      — CatalogueEntry / ToolAvailability / ToolGroup
//   - ../handler.ts — GET /api/tools, POST /api/tools/:name
//   - ../cli/index.ts      — `--tools` and `/tools`

import { presetTools } from '../../engine/harness';
import type { Tool } from '../../engine/harness';
import { harnessTools } from './tools';
import { presets, PRESET_MAX_ITERATIONS } from './presets';
// Value import for the local findPreset() below. The barrel also re-exports the
// constant so callers keep importing it from here.
import { PRESET_ALIASES } from './registry';
import { createWebSearchCatalogueEntry } from './websearch';
import type { WebSearchCatalogueEntry } from './websearch';
import { createWebFetchCatalogueEntry } from './webfetch';
import type { WebFetchCatalogueEntry } from './webfetch';
// The browser rows: the whole family (`screenshot`, `browser`, `userClick`, `userType`),
// gated by the `browser` opt-in AND by whether the optional `playwright` module resolves
// here (./browser.ts). One builder, one instance registry, four always-listed rows.
import { createBrowserCatalogueRows } from './browser';
import type { BrowserCatalogueRows } from './browser';
// The canvas rows: the whole family (`canvas`, `userDraw`, `userView`), gated by the `canvas`
// opt-in — and, for `userView` alone, by whether the optional `playwright` module resolves
// here (./canvas.ts). One router, one toolset, one instance registry, three always-listed
// rows, and the ONE family in this catalogue whose rows do not all share one verdict.
import { createCanvasCatalogueRows } from './canvas';
import type { CanvasCatalogueRows } from './canvas';
import type { CatalogueEntry, HarnessPreset, ToolGroup } from './types';

export { presets, harnessTools, PRESET_MAX_ITERATIONS };
// The fixture presets are DELETED, so `presets` is the whole catalogue and there is no
// superset to export. A host or a test that wants an offline or extra-tool harness
// declares its own `HarnessPreset` and passes it to
// `createHarnessRegistry([...presets, mine])`.
// The derived roster (T3): one specialist list, and the previous shipped definitions
// the restore policy compares against. Exported so tests and any caller can reason
// about the same data the registry uses. (`teamOf` is GONE with the rank model: a
// card states its roster and rank map explicitly, so there is no derivation left to
// export.)
export { LEGACY_PRESET_DEFINITIONS, SPECIALIST_AGENT_NAMES } from './presets';
export type { LegacyPresetDefinition } from './presets';
export {
    CORE_ENVIRONMENT_TOOL_NAMES,
    CORE_PRESET_TOOL_NAMES,
    CORE_TOOL_NAMES,
    SHARED_APP_TOOL_FOLDER,
    SHARED_APP_TOOL_NAMES,
    SHARED_APP_TOOL_SOURCES,
    SHARED_APP_TOOLS,
    SHARED_TOOL_FOLDERS,
    SHARED_TOOL_NAMES,
    SHARED_TOOL_SOURCES,
    SHARED_TOOLS,
    agentFromProfile,
    agentsFromProfiles,
    coreToolNames,
    createProfiledHarness,
    createToolboxHarness,
    // R-boot: the card/descriptor projection of a toolbox posture, so a host that computes
    // its own declaration uses the SAME rule the factory registers with.
    declaredToolboxNames,
    providerOf,
    ranksDeclareDelegation,
    // The rank FILL (R1): exported so a test and any host can see the exact map a sparse
    // request resolves to, rather than re-implementing the rule to assert it.
    resolveRosterRanks
} from './toolbox';
export type { ToolboxHarnessConfiguration } from './toolbox';
// The discovered app catalogue (T25). Exported so a host/test can see the exact
// folder-derived entries and source paths without importing a tool module.
// `EXAMPLE_APP_TOOL_FOLDER` is gone with the examples folder it named.
export { SERVER_TOOLS_DIRECTORY, SHARED_APP_TOOLS as HARNESS_APP_TOOLS } from './tools';
export {
    createHarnessRegistry,
    HarnessRegistryError,
    isLegacyShippedDefinition,
    PRESET_ALIASES,
    presetFromRecord,
    presetRecordEquals,
    presetToRecord,
    restoreHarnessRegistry
} from './registry';
export type { HarnessPatch, HarnessRegistration, HarnessRegistry, HarnessRegistryOptions, HarnessRegistrySnapshot } from './registry';
// T19: the global agent-override layer (the one place that knows how a trusted catalogue
// profile and an operator's stored decision combine). Exported so the server, a host, and
// tests all resolve profile text through the SAME authority.
export {
    AgentStateError,
    attachDefaultAgentState,
    createAgentState,
    defaultAgentState,
    effectiveAgentProfile,
    shippedAgentProfile
} from './agent-state';
export type { AgentOverrideFields, AgentProfilePatch, AgentState } from './agent-state';
export { describeAgent, describeAgents, describeHarness } from './descriptor';
export type { DescriptorCatalogue } from './descriptor';
export {
    CORE_TOOL_GROUP,
    CORE_TOOL_SESSION_HINT,
    createCoreToolEntries
} from './core';
export { createWebSearchCatalogueEntry, WEBSEARCH_ENVIRONMENT, WEBSEARCH_UNCONFIGURED_HINT } from './websearch';
export type { WebSearchCatalogueEntry, WebSearchCatalogueOptions } from './websearch';
// R9-R11: the fetch half of the environment-backed core pair. A host swaps its own
// entry through `createToolCatalogue({ webfetch })` exactly like websearch.
export { createWebFetchCatalogueEntry, WEBFETCH_ENVIRONMENT, WEBFETCH_UNCONFIGURED_HINT } from './webfetch';
export type { WebFetchCatalogueEntry, WebFetchCatalogueOptions } from './webfetch';
// The browser rows (2026-11-28 screenshot spec, widened to the four-door family on
// 2026-11-29). Both hints are exported because they are two DIFFERENT fixes (turn the flag
// on / install the engine), and the availability state alone cannot tell them apart.
// `browserAvailabilityFor`/`isPlaywrightInstalled` let a host report the same verdict its
// rows carry, and `BROWSER_TOOL_NAMES` is the one list of the four wire names every consumer
// of "the browser row" means (./toolbox.ts projects it, ./registry.ts re-derives the posture
// from it, ./boot.ts cross-checks a card against it). The endpoint leg (2026-11-29) is
// exported for the same reason a hint is: `probeBrowserEndpoint`/`refreshBrowserEndpointProbe`
// let an operator drive or refresh the reachability verdict from a script,
// `browserEndpointVerdictOf` reads the settled answer without starting a socket,
// `clearBrowserEndpointVerdicts` resets the process cache, and the three posture hints are the
// sentences a dashboard prints for the arms `state: 'available'` alone cannot distinguish.
export {
    browserAvailabilityFor,
    BROWSER_ENGINE_MISSING_HINT,
    BROWSER_ENDPOINT_PENDING_HINT,
    BROWSER_ENDPOINT_UNREACHABLE_HINT,
    BROWSER_LOCAL_UNVERIFIED_HINT,
    BROWSER_TOOL_NAMES,
    BROWSER_UNCONFIGURED_HINT,
    browserEndpointVerdictOf,
    clearBrowserEndpointVerdicts,
    createBrowserCatalogueRows,
    isPlaywrightInstalled,
    probeBrowserEndpoint,
    refreshBrowserEndpointProbe
} from './browser';
export type { BrowserCatalogueRows, BrowserCatalogueOptions, BrowserToolName } from './browser';
// The canvas rows (2026-11-30 canvas-tool spec §12.1). Both hints are exported because they
// are two DIFFERENT fixes, and this family states them on DIFFERENT ROWS of the same enabled
// posture: `CANVAS_UNCONFIGURED_HINT` is the flag, `CANVAS_VIEW_ENGINE_MISSING_HINT` is the
// renderer, and a host with the flag on and no Chromium shows one on two rows and the other on
// the third. `CANVAS_TOOL_NAMES` is the one list of the three wire names every consumer of "the
// canvas row" means (./toolbox.ts projects it, ./registry.ts re-derives the posture from it,
// ./boot.ts cross-checks a card against it), exported beside the two hints for exactly the
// reason the browser barrel exports its equivalents.
export {
    CANVAS_UNCONFIGURED_HINT,
    CANVAS_VIEW_ENGINE_MISSING_HINT,
    CANVAS_TOOL_NAMES,
    createCanvasCatalogueRows
} from './canvas';
export type { CanvasCatalogueRows, CanvasCatalogueOptions, CanvasToolName } from './canvas';
export type {
    CatalogueEntry,
    HarnessPreset,
    // B4: the in-memory rebuild metadata a card carries (`factory` + effective toolbox).
    // Exported because it is a field of the public `HarnessPreset` shape, so a host or a
    // worker-facing task can read/construct it.
    HarnessPresetCreation,
    HarnessToolboxDefaults,
    RunnerSettings,
    ToolAvailability,
    ToolGroup
} from './types';
// R-boot: THE SHARED BOOT CONTRACT. Both server seams consume it (../start.ts,
// ../runtime.ts) and the service adapter forwards it from `variables.harness`.
export { harnessBootSignature, resolveHarnessBootConfiguration } from './boot';
export type {
    HarnessBootConfiguration,
    HarnessBootPresetConfiguration,
    ResolvedHarnessBootConfiguration
} from './boot';

// The trusted agent registry is re-exported through the app barrel because the
// server and the CLI both need the same ids when they validate a harness request
// or build an agent. The profiles themselves live in src/agents.
export {
    AGENT_PROFILES,
    AGENT_PROFILE_NAMES,
    agentInstruction,
    agentProfile,
    agentProfiles,
    isAgentProfileName
} from '../../engine/agents';
export type { AgentProfile } from '../../engine/agents';

// One catalogue built for one host. `entries` is the display order (grouped, and
// stable so a UI never has to sort); `tools` holds only executable definitions;
// `find` answers "is this name known, and can it run?" in one lookup.
export type ToolCatalogue = {
    entries: readonly CatalogueEntry[];
    tools: Readonly<Record<string, Tool>>;
    find: (name: string) => CatalogueEntry | undefined;
};

// THE SMALLEST DIRECT-CALL CATALOGUE: no entries, no callable tools. This is the
// zero-default the SERVER BOOT SEAMS (`startHarnessServer`/`createHarnessRuntime`) use
// when the host supplies no `catalogue`, so an omitted catalogue cannot expose the
// package's shared preset/web rows over `/tools` (R-boot's "no additional tools" rule).
// The harness-owned CORE entries are NOT part of this shape: the dispatcher adds them from
// `createCoreToolEntries()` and routes calls through a session, which is a different
// mechanism from a direct-call row.
//
// `createToolCatalogue()` itself is unchanged: a production host (or the CLI) that wants
// the shared rows passes it explicitly.
export const EMPTY_TOOL_CATALOGUE: ToolCatalogue = Object.freeze({
    entries: Object.freeze([]) as readonly CatalogueEntry[],
    tools: Object.freeze({}) as Readonly<Record<string, Tool>>,
    find: () => undefined
});

export type ToolCatalogueOptions = {
    // Inject the credential-dependent entry. Defaults to a fresh entry built from
    // the current process environment — at call time, never at import time.
    // Tests pass an explicitly configured or keyless entry.
    websearch?: WebSearchCatalogueEntry;
    // R9-R11: the web fetch entry. Defaults to enabled (every live preset builds
    // its toolbox with `webfetch: true`, so a real server DOES register and declare
    // fetch). Pass `createWebFetchCatalogueEntry({ enabled: false })` for a host that
    // never opts in: fetch stays listed with an actionable `unconfigured` state and
    // no card advertises it.
    webfetch?: WebFetchCatalogueEntry;
    // The browser rows (2026-11-28 screenshot spec, four doors since 2026-11-29). Defaults
    // to the DISABLED family, which is the deliberate opposite of `webfetch` above:
    // `browser` is a server-wide default-off opt-in because Chromium is a deployment
    // dependency, and every caller that builds the production rows (../api.ts,
    // ../cli/index.ts, ../cli/serve.ts, ../dev.ts) states no toolbox posture of its own, so
    // the default IS the right answer for an unconfigured host — four listed rows with the
    // opt-in hint. A host that enabled the browser passes
    // `createBrowserCatalogueRows({ enabled: true, configuration })`; the configuration is not
    // only forwarded to the tools, it decides the AVAILABILITY arm as well — an `endpoint`
    // posture gets a reachability verdict, a local one is reported as unverified
    // (./browser.ts `browserAvailabilityFor`).
    browser?: BrowserCatalogueRows;
    // THE CANVAS ROWS (2026-11-30 canvas-tool spec §12.2). Defaults to the DISABLED family,
    // the same default as `browser` above and for the same reason: `canvas` is a server-wide
    // opt-in, and the rows must be LISTED on a host that never asked for them. Note the
    // difference a caller must not "fix": an enabled canvas family lists THREE rows whose
    // availability is not uniform — `canvas` and `userDraw` are callable with no Chromium,
    // `userView` is not (./canvas.ts). So `createCanvasCatalogueRows({ enabled: true })` is a
    // valid production posture on a headless host, and the two rows that work really are
    // callable through `POST /tools/{name}`.
    canvas?: CanvasCatalogueRows;
};

// Copy a Tool into a catalogue entry. The metadata is snapshotted so a disabled
// entry (which has no Tool) can be rendered by the same code path, and so a
// later rename of the definition cannot make the catalogue disagree with itself.
const entryOf = (name: string, tool: Tool, group: ToolGroup): CatalogueEntry => ({
    name,
    group,
    tool,
    description: tool.description,
    tags: [...tool.tags],
    visibility: tool.visibility,
    parameters: tool.parameters ?? { type: 'object', properties: {} }
});

export const createToolCatalogue = (options: ToolCatalogueOptions = {}): ToolCatalogue => {
    // Built here, after the caller has had a chance to load `.env`.
    const websearch = options.websearch ?? createWebSearchCatalogueEntry();

    const entries: CatalogueEntry[] = [];
    const tools: Record<string, Tool> = {};
    const seen = new Set<string>();

    // Package presets come first so a harness-level tool can never silently
    // shadow one of them; a duplicate name anywhere is a catalogue bug.
    const addGroup = (group: ToolGroup, definitions: Readonly<Record<string, Tool>>): void => {
        for (const [name, tool] of Object.entries(definitions)) {
            if (seen.has(name)) {
                throw new Error(`The tool catalogue has two entries named "${name}".`);
            }

            seen.add(name);
            entries.push(entryOf(name, tool, group));

            // Only executable definitions go in the call map. `entries` may also
            // hold an unconfigured descriptor, which has no `tool`.
            tools[name] = tool;
        }
    };

    addGroup('Package presets', presetTools);
    addGroup('Harness tools', harnessTools);

    // Web search is always listed, configured or not. The entry carries static
    // metadata when no key exists; `tool` stays absent so nothing can call it and
    // `availability` tells the client exactly why.
    if (seen.has(websearch.entry.name)) {
        throw new Error(`The tool catalogue has two entries named "${websearch.entry.name}".`);
    }

    seen.add(websearch.entry.name);
    entries.push(websearch.entry);

    if (websearch.tool !== undefined) tools[websearch.entry.name] = websearch.tool;

    // R9-R11: web fetch joins the same environment-backed pair. It is always listed
    // (enabled or not), and it carries a callable `tool` exactly when the host opted
    // into `webfetch` — the native provider needs no key, so unlike search the
    // default IS enabled, which is what the shipped preset factories do. A card can
    // only advertise fetch because this entry exists: see ./descriptor.ts.
    const webfetch = options.webfetch ?? createWebFetchCatalogueEntry();

    if (seen.has(webfetch.entry.name)) {
        throw new Error(`The tool catalogue has two entries named "${webfetch.entry.name}".`);
    }

    seen.add(webfetch.entry.name);
    entries.push(webfetch.entry);

    if (webfetch.tool !== undefined) tools[webfetch.entry.name] = webfetch.tool;

    // THE BROWSER ROWS (2026-11-28 screenshot spec, four doors since 2026-11-29): always
    // listed, callable only when the host opted in AND `playwright` resolves here. They come
    // last because the display order is grouped by provenance — package presets, app tools,
    // the two credential/flag-backed web rows, then the capability that needs a browser
    // binary — and because a client that ignores `availability` must not suddenly find a
    // non-callable row in the middle of the list it executes. Inside the family the order is
    // the kernel's registration order (./browser.ts `BROWSER_TOOL_NAMES`), so the Tools tab
    // and a live harness's `tools` record read the same way.
    const browser = options.browser ?? createBrowserCatalogueRows();

    for (const entry of browser.entries) {
        if (seen.has(entry.name)) {
            throw new Error(`The tool catalogue has two entries named "${entry.name}".`);
        }

        seen.add(entry.name);
        entries.push(entry);
    }

    // A row's callable tool comes from the SAME builder that produced the row, so a name is
    // in the call map exactly when its row was advertised as `available` (./browser.ts).
    for (const [name, tool] of Object.entries(browser.tools)) tools[name] = tool;

    // THE CANVAS ROWS (2026-11-30 canvas-tool spec §12.2): always listed, appended AFTER the
    // browser rows because the display order is the kernel's registration order and the canvas
    // family is descriptor order 259-261, immediately after the browser family's 255-258. That
    // ordering is what keeps the Tools tab and a live harness's `tools` record reading the same
    // way (§12.3 states the same order for `declaredToolboxNames`), and it keeps the property
    // the browser block above states: a client that ignores `availability` meets a possibly
    // non-callable row only at the END of the list. The duplicate-name check is the same one,
    // for the same reason: two rows for one name is a catalogue bug, and `createCoreToolEntries`
    // filters the whole `canvas` activation (./core.ts) so each of these three appears exactly
    // once.
    const canvas = options.canvas ?? createCanvasCatalogueRows();

    for (const entry of canvas.entries) {
        if (seen.has(entry.name)) {
            throw new Error(`The tool catalogue has two entries named "${entry.name}".`);
        }

        seen.add(entry.name);
        entries.push(entry);
    }

    // Same rule as the browser map: a name is callable exactly when its row advertised
    // `available`, which for this family is PER ROW — on a headless host `canvas` and
    // `userDraw` are in this map and `userView` is not (./canvas.ts).
    for (const [name, tool] of Object.entries(canvas.tools)) tools[name] = tool;

    return {
        entries,
        tools,
        find: (name) => entries.find((entry) => entry.name === name)
    };
};

// Resolve a preset name, including an alias, against any static catalogue. The default
// is `presets`, the shipped production catalogue: with the fixtures deleted there is
// nothing behind it to resolve to, so a listing and a lookup agree by construction. A
// host that injected its own presets passes its own list. Aliases themselves are
// re-exported from ./registry.ts above.
export const findPreset = (
    name: string,
    catalogue: readonly HarnessPreset[] = presets
): HarnessPreset | undefined => {
    const direct = catalogue.find((preset) => preset.name === name);
    if (direct !== undefined) return direct;

    const canonical = PRESET_ALIASES[name];
    if (canonical === undefined) return undefined;

    return catalogue.find((preset) => preset.name === canonical);
};
