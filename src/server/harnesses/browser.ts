// The catalogue view of the browser family — `screenshot`, `browser`, `userClick`, `userType`.
//
// WHY THIS IS A SEPARATE MODULE (and why it differs from ./webfetch.ts)
// ---------------------------------------------------------------------
// `screenshot` is the third environment-backed tool (2026-11-28 browser-tool spec), and
// it is environment-backed in a DIFFERENT sense than `search`/`fetch`: neither a
// credential nor a flag decides whether this host can run it — a Chromium binary does.
// `fetch`'s entry therefore cannot be the model to copy: its `enabled` default is `true`
// because the native provider needs no key, while the browser capability is OFF until a
// deployment opts in (spec §11: "a default harness must not advertise a dead tool").
//
// THE FAMILY SHARES THE GATE, SO IT SHARES THE ROWS (2026-11-29 browser-instance task)
// ------------------------------------------------------------------------------------
// One opt-in — `browser` — now backs FOUR tools: `screenshot` (pixels), `browser` (the
// live-instance lifecycle), `userClick`, `userType`. This module therefore emits FOUR rows,
// not one, and it builds them from ONE `createBrowserToolset` for the same reason the
// harness does (../../engine/harness.ts `browserOperations`): the four doors share ONE
// instance registry, so an id `browser` reports is an id `userClick`, `userType` and
// `screenshot` all act on. Registering them through four independent factories would hand a
// `POST /tools/browser` id to a `userClick` row that cannot see it, and would open four
// registries where the cap counts one. Both availability axes below therefore decide the
// whole family at once: a host that cannot render cannot click either.
//
// Two axes decide these rows, and they are not the same two:
//   - `enabled` — the host's `browser` OPT-IN (`harness({ browser: true })`, or
//     `toolbox.browser` at the server seams). Default FALSE, deliberately: a browser
//     binary is a deployment dependency.
//   - whether `playwright` is actually installed here — the deployment fact the opt-in
//     alone cannot establish. Advertising `available` + a callable `tool` when the module
//     is absent would be exactly the dishonest row spec §5 forbids: a card the model
//     reaches for and the server then refuses mid-run.
//
// A THIRD QUESTION ARRIVED ON 2026-11-29, and it is posture-shaped: can this host actually
// REACH the browser it means to use? `isPlaywrightInstalled()` settles the module question and
// nothing else, so an endpoint deployment (`browser: { endpoint }`) whose Chromium was down at
// boot used to advertise a clean `available` and fail on the first call. `browserAvailabilityFor`
// below therefore takes the launch configuration as well as the opt-in, and answers per posture:
// an ENDPOINT gets a reachability probe (`GET /json/version` on the DevTools port — the same
// question `connectOverCDP` asks first), and a LOCAL launch posture is reported as UNVERIFIED.
//
// WHY NO PROBE EVER LAUNCHES A BROWSER. That is the fix's central choice, not an oversight:
//   - a launch proves "a binary was unpacked today", which goes stale on the next image
//     rebuild, and it costs a real Chromium per boot per posture to learn it;
//   - a launch says NOTHING about the endpoint posture, which must not launch at all —
//     `endpoint` WINS over `executablePath` precisely so a shared browser is not duplicated
//     (../../engine/types/index.ts:3959), so a launch probe would leak the very process the
//     posture exists to avoid;
//   - and a launch is the TOOL. A capability probe that runs the tool cannot be called at
//     startup cheaply, which is the property every other environment row keeps (`search` costs
//     a key check, `fetch` costs nothing).
// So the probe answers only what each posture can answer without a browser process, and the
// arm it lands on is stated in the row's HINT rather than hidden behind an optimistic
// `available` (./playwright-probe.ts holds the probe, the TTL, and the same reasoning).
//
// Like search and fetch, every entry is ALWAYS LISTED in both states. A host that has not
// opted in sees `unconfigured` plus the opt-in hint; a host that has, without Playwright,
// sees `unconfigured` plus the install hint. `state` has no `'disabled'` arm
// (./types.ts `ToolAvailability`): the difference between "not asked for" and "asked for
// but not installed" is carried by the HINT, because the operator's fix is different in
// each case, and a hint is the one field a UI and a CLI already print verbatim
// (../api-reads.ts, ../cli/index.ts).
//
// NO ENVIRONMENT VARIABLE IS INVOLVED, so `availability.environment` is omitted rather
// than emitted as `[]`. An empty list would claim "these zero variables enable it"; what
// enables it is a boot field and a binary, and the hint names both. `api-reads.ts`
// projects the field only when it is present, so omission is the honest wire shape.
//
// Cross-references:
//   - ../../engine/tools/browser/index.ts — createBrowserToolset + the four *_METADATA copies
//   - ../../engine/tools/browser/instances.ts — the shared instance registry + teardown doors
//   - ../../engine/tools/browser/playwright.ts — the lazy engine and its install error
//   - ./playwright-probe.ts — the `playwright` resolve probe AND the endpoint reachability leg
//                                                (2026-11-29), and the test seam they give
//   - ../harnesses                             — createToolCatalogue, the runtime builder
//   - ./toolbox.ts                             — `browser` resolution (default false) and
//                                                BROWSER_ENVIRONMENT_TOOL_NAMES, the same four
//                                                names projected into `environmentTools`
//   - ../../engine/harness.ts                  — `HarnessConfiguration.browser`
//   - ../api-reads.ts                          — availability projection on the wire

import {
    BROWSER_METADATA,
    BROWSER_TOOL_NAME,
    createBrowserToolset,
    SCREENSHOT_METADATA,
    SCREENSHOT_TOOL_NAME,
    USER_CLICK_METADATA,
    USER_CLICK_TOOL_NAME,
    USER_TYPE_METADATA,
    USER_TYPE_TOOL_NAME
} from '../../engine/harness';
import type { BrowserToolConfiguration, Tool } from '../../engine/harness';
// The probe lives in its own module — ./playwright-probe.ts explains why (a `vi.mock`
// target for the arm this host cannot reach naturally). Imported as a binding, and
// re-exported unchanged below, so the row's behaviour is the same call it always made.
// The endpoint leg (2026-11-29) comes from the same module: the row builder below is the
// place that KNOWS the configured posture, so it is the place that starts the probe and
// turns its verdict into the hint an operator reads.
import {
    browserEndpointVerdictOf,
    isPlaywrightInstalled,
    refreshBrowserEndpointProbe
} from './playwright-probe';
import type { CatalogueEntry, ToolAvailability } from './types';

// Not enabled on this server: the rows are listed, and the fix is a configuration edit.
// Same voice as WEBFETCH_UNCONFIGURED_HINT (./webfetch.ts:45) — name the setting, never a
// value, and say a restart is required because `browser` is resolved once per harness.
// It says "browser tools" (plural) because the sentence now covers the whole family: one
// flag decides all four rows, so one fix applies to all four.
export const BROWSER_UNCONFIGURED_HINT =
    'Browser tools are not enabled on this server. Set `browser: true` (optionally with a launch configuration) and restart the harness server; they need the optional `playwright` dependency and `yarn playwright install chromium`.';

// Enabled here, but the engine is not installed. The opt-in is NOT the problem, so the
// hint says so and names the one command that fixes it (spec §5). Plural for the same
// reason: an unresolvable `playwright` disables the renders AND the instance lifecycle.
export const BROWSER_ENGINE_MISSING_HINT =
    'Browser tools are enabled on this server, but the optional `playwright` package cannot be resolved here. Install it and run `yarn playwright install chromium`, then restart the harness server; the launch posture may also point at a running Chromium with `browser: { endpoint }`.';

// The family's wire names, in the kernel's REGISTRATION order (`screenshot` first, then the
// three instance doors — ../../engine/harness.ts builds them in that order, and a catalogue
// whose rows are in a different order than a harness registers its tools is a catalogue
// whose Tools tab disagrees with the wire). This is the one list every consumer of "the
// browser row" means: ./toolbox.ts projects it into `environmentTools`, ./registry.ts
// re-derives the posture from it on a restore, and ./boot.ts refuses a card that states one
// of these names and a `browser` posture that disagrees.
export const BROWSER_TOOL_NAMES = [
    SCREENSHOT_TOOL_NAME,
    BROWSER_TOOL_NAME,
    USER_CLICK_TOOL_NAME,
    USER_TYPE_TOOL_NAME
] as const;

export type BrowserToolName = (typeof BROWSER_TOOL_NAMES)[number];

// The three INSTANCE doors, as a membership test for the row builder below. Written as "the
// screenshot row is the exception" rather than as a positive list of three, because the
// distinction is exactly one tool wide and a fifth door added under this activation has to
// make the same argument about ids before it joins the set. See the long note on
// `BrowserCatalogueOptions` for why the flag is unconditional.
const isInstanceDoor = (name: BrowserToolName): boolean => name !== SCREENSHOT_TOOL_NAME;

// The static metadata per name, used for the LISTED-but-not-callable state (no tool
// exists, so the descriptor comes from the generated copy the runtime registration reads —
// the same rule `createScreenshotTool`'s absence used to fall back to). Reading no
// environment and touching no browser is what makes the disabled rows free. The value type
// is the FOUR fields a row projects (not the whole metadata object) so the four copies,
// each of which carries its own literal `name` and schema shape, sit in one record without a
// cast — and so a row can never advertise a field the catalogue does not have.
const STATIC_METADATA: Record<BrowserToolName, Pick<CatalogueEntry, 'description' | 'tags' | 'visibility' | 'parameters'>> = {
    [SCREENSHOT_TOOL_NAME]: SCREENSHOT_METADATA,
    [BROWSER_TOOL_NAME]: BROWSER_METADATA,
    [USER_CLICK_TOOL_NAME]: USER_CLICK_METADATA,
    [USER_TYPE_TOOL_NAME]: USER_TYPE_METADATA
};

export type BrowserCatalogueOptions = {
    // Whether this deployment asks for the family at all. Defaults to FALSE — the
    // deliberate divergence from `createWebFetchCatalogueEntry`, whose default is true
    // because the native fetch provider needs no credential. A host that runs
    // `harness({ browser: true })` passes `enabled: true` (or the launch posture below).
    enabled?: boolean;
    // Forwarded to createBrowserToolset: the launch posture (binary, CDP endpoint, SSRF
    // allowlist, `maxBytes`, `maxInstances`). Building the tools costs four closures only —
    // Playwright loads lazily inside the first capture or the first `start`
    // (`loadPlaywrightModule`, ../../engine/tools/browser/playwright.ts:341, behind the
    // non-literal specifier at :332) — so this module stays importable on a host with no
    // browser at all.
    configuration?: BrowserToolConfiguration;
};

// The three instance rows are SESSION-BOUND, unconditionally (2026-11-29 review, F3).
//
// WHY UNCONDITIONALLY. `sessionBound` on a row is what `POST /api/v1/tools/{name}` reads at
// ../api.ts:2911 to answer 403 instead of running a session-less call, and the argument for
// the flag does not depend on whether this host built the family: `browser_start`/
// `browser_click`/`browser_type` address a `browser-N` id that resolves only inside the
// harness that minted it (../../engine/tools/browser/instances.ts mints and stores per
// harness), so there is NO body a session-less call could run against the shared engine. An
// un-built family's row is therefore no more session-less-callable than an idle one — the
// row is `unconfigured` in that state anyway, and a flag that contradicts it in the other
// state is the lying one. This mirrors the harness-owned precedent, which hard-codes the flag
// for the runtime rows it builds regardless of state (./core.ts:126).
//
// WHAT THE FLAG DOES WITHOUT A TOOL. A row keeps its `tool` when the family is configured,
// because the callable map is keyed on it (./index.ts:327, and ../api.ts:2924-2938 invokes
// `entry.tool`); the gate is a CHECK, not a removal. The detail read
// (`toolDetailOf`, ../api-reads.ts:1829-1837) projects `execution.scope: 'session_required'`
// from the same flag — as does the list projection at ../api-reads.ts:1824 — so a UI reading
// the catalogue can grey the button out rather than discover the 403 by clicking it.
//
// `browser_screenshot` is NOT session-bound, and that is a real distinction rather than an
// omission: its one-shot capture takes a url/html/file, not an instance id, so it runs
// perfectly well with no session — which is exactly the shape the global route needs.

// The configured tools (if any) and the always-present catalogue rows, one per family name.
// PLURAL by construction since 2026-11-29: the family is one capability, so one builder
// describes all four rows and the catalogue appends them together (./index.ts).
export type BrowserCatalogueRows = {
    entries: CatalogueEntry[];
    tools: Record<string, Tool>;
};

// The probe, re-exported unchanged (../harnesses/index.ts and ./browser.test.ts import it
// from here). `browserAvailabilityFor` below calls the same binding, so a test that mocks
// ./playwright-probe changes the rows and nothing else. The endpoint leg is re-exported
// beside it for the same reason: a host that knows its Chromium just came up can
// `refreshBrowserEndpointProbe(endpoint)` and the next read carries the real verdict, and a
// test can read the settled verdict without touching a module-private map.
export {
    browserEndpointVerdictOf,
    clearBrowserEndpointVerdicts,
    isPlaywrightInstalled,
    probeBrowserEndpoint,
    refreshBrowserEndpointProbe
} from './playwright-probe';

// Enabled here with a LOCAL posture (`browser: true`, or a configuration with no `endpoint`).
// The module resolves, and that is ALL this row can claim: no process was launched to check
// that a Chromium binary is actually unpacked, because a launch on every boot would spend a
// browser on a verdict that goes stale the moment the image is rebuilt (the reasoning is in
// ./playwright-probe.ts, and `chromium.executablePath()` needs the engine's async
// initializer, so it is not a cheap synchronous question either). The honest shape is
// `available` WITH the statement that nobody looked: an operator reading the Tools tab sees a
// capability that may still fail its first call, and the fix is named in advance.
export const BROWSER_LOCAL_UNVERIFIED_HINT =
    'The browser tools are enabled here and the optional `playwright` package resolves, but startup does not launch a browser to confirm one can start; the first call is where a missing local Chromium binary reports itself, and `yarn playwright install chromium` is the fix. A deployment that shares a running Chromium instead (`browser: { endpoint }`) is probed for reachability on that endpoint.';

// Enabled here with an ENDPOINT posture whose DevTools port is not answering. The posture is
// NOT the problem, so the hint says which of the two settings to touch and names the endpoint
// it tried, because "enabled but pointed at a dead browser" is a different fix from both
// other arms. `detail` is the probe's own failure name (`TimeoutError`, `TypeError
// (ECONNREFUSED)`, `malformed-endpoint`) — the socket truth, carried here rather than
// swallowed (./playwright-probe.ts never throws).
export const BROWSER_ENDPOINT_UNREACHABLE_HINT = (endpoint: string, detail?: string): string =>
    `The browser tools are enabled here and the optional \`playwright\` package resolves, but the Chromium at \`${endpoint}\` is not answering${
        detail === undefined ? '' : ` (${detail})`
    }. Nothing is launched as a fallback — an endpoint deployment shares the one browser it points at, and a second launch would leak it — so start that browser or point \`browser: { endpoint }\` at the DevTools port that is answering; this verdict is the probe's snapshot from the moment this row was built, and a browser that comes up later shows up once the rows are rebuilt.`;

// Enabled, endpoint posture, probe started by THIS read and not settled yet. The honest shape
// (an optimistic `available` here is the lie this whole section exists to remove: the row would
// otherwise claim a verdict the process has not earned). It is transient ONLY for a host that
// rebuilds its catalogue rows — the shipped wirings build them once per process, so on those the
// row carries THIS sentence for the rest of its life, and the answer arrives with the next build.
export const BROWSER_ENDPOINT_PENDING_HINT = (endpoint: string): string =>
    `The browser tools are enabled here, and the reachability probe for \`${endpoint}\` has not answered yet; this row is unverified until it does, and no read waits for it.`;

// The availability verdict for one opt-in state, and — since 2026-11-29 — for one LAUNCH
// POSTURE as well. Exported because the probe is a host fact a caller (or a test) may want
// without building a tool: the hints are the difference between "set the flag", "install the
// package", "start the browser you point at" and "nobody has launched one here yet", and a
// deployment dashboard renders exactly these sentences. It is a verdict on the CAPABILITY, so
// it applies to all four rows at once — a host without a browser can neither render nor click.
//
// THE FOUR ARMS, in the order the questions actually get answered:
//   1. not opted in          → `unconfigured` + the opt-in hint.
//   2. opted in, no module   → `unconfigured` + the install hint (spec §5's honesty rule).
//   3. opted in, endpoint    → `available`, and the hint carries the reachability verdict:
//        no verdict yet        → pending hint, and THIS read starts the probe
//        reachable             → a clean `available` (the only arm that claims it)
//        not reachable         → `available` + the dead-endpoint hint
//   4. opted in, local       → `available` + the unverified-here hint.
//
// WHY THE READ STARTS THE PROBE (arms 3). The catalogue is built synchronously
// (./index.ts `createToolCatalogue`), so a verdict cannot be awaited on the path that prints
// it, and a dedicated startup hook would have to learn the posture of every card from the
// registry — the same information this function is already handed. Starting the probe here is
// one call site, it costs at most ONE socket per endpoint however many rows ask (the probe
// module dedupes in-flight probes and honours a verdict TTL), and it degrades to a hint
// instead of a blocked read. Two truths about the word "transient": the socket is spent when the
// ROW is built, not when it is served, and the pending arm is only transient for a host that
// rebuilds its rows — a process that builds them once (the shipped wirings) keeps printing the
// sentence the build produced. A row that is never built costs no socket at all.
export const browserAvailabilityFor = (
    enabled: boolean,
    configuration?: BrowserToolConfiguration
): ToolAvailability => {
    if (!enabled) {
        return { state: 'unconfigured', hint: BROWSER_UNCONFIGURED_HINT };
    }

    // The opt-in is necessary but not sufficient: an `available` row promises the tool
    // RUNS, and a callable `tool` is attached below only under the same condition.
    if (!isPlaywrightInstalled()) {
        return { state: 'unconfigured', hint: BROWSER_ENGINE_MISSING_HINT };
    }

    // An `endpoint` of whitespace is "no endpoint": `createBrowserToolset` reads the same
    // field and connects only when it is set, so the row and the tool must agree about what
    // counts as an endpoint posture.
    const endpoint = configuration?.endpoint?.trim();

    if (endpoint === undefined || endpoint.length === 0) {
        return { state: 'available', hint: BROWSER_LOCAL_UNVERIFIED_HINT };
    }

    const verdict = browserEndpointVerdictOf(endpoint);

    // No verdict in this process: start the probe and report the gap. The returned promise is
    // dropped on purpose — a catalogue read that awaited a socket would hang the Tools tab
    // behind a hung endpoint.
    if (verdict === undefined) {
        refreshBrowserEndpointProbe(endpoint);

        return { state: 'available', hint: BROWSER_ENDPOINT_PENDING_HINT(endpoint) };
    }

    // A verdict exists. Refresh it in the background if it has aged past the TTL — the expiry is
    // what stops a Chromium that starts after the server from staying reported as down FOR A HOST
    // THAT BUILDS ITS ROWS PER READ (../playwright-probe.ts states the shipped-wiring limit) —
    // and print the answer this process actually observed.
    refreshBrowserEndpointProbe(endpoint);

    return verdict.reachable
        ? { state: 'available' }
        : { state: 'available', hint: BROWSER_ENDPOINT_UNREACHABLE_HINT(endpoint, verdict.detail) };
};

export const createBrowserCatalogueRows = (
    options: BrowserCatalogueOptions = {}
): BrowserCatalogueRows => {
    // DEFAULT FALSE. `!== false` would be the webfetch spelling; `=== true` is this one.
    const enabled = options.enabled === true;

    // THE POSTURE TRAVELS WITH THE OPT-IN. An enabled family without an `endpoint` is a local
    // launch posture, and the honest verdict is "verified up to the module, nobody launched
    // one"; with an `endpoint` the verdict is the reachability probe's. Passing
    // `configuration` here is what stops the row from claiming a clean `available` for a
    // Chromium that is not answering (./playwright-probe.ts).
    const availability = browserAvailabilityFor(enabled, options.configuration);

    // ONE toolset, ONE instance registry, four callable rows. A toolset exists only when
    // BOTH the opt-in and the engine do: `createBrowserToolset` itself never touches
    // Playwright (its engine import is lazy, and its registry launches nothing until a
    // `start`), so this is four closures — but a `tool` on a row is what makes it directly
    // callable through `POST /tools/<name>`, and an uninstalled engine would turn that into
    // a call-time HarnessError on a row the catalogue advertised as ready.
    //
    // A DEAD ENDPOINT STILL GETS CALLABLE TOOLS. Only `state` decides that, and an
    // unreachable endpoint is `available` with a hint, not `unconfigured`: the probe is a
    // snapshot of one moment (its TTL refreshes it), and removing the tools because Chromium
    // was not up when the catalogue was built would need a restart to put them back — which is
    // exactly what the endpoint posture is for (../harnesses/registry.ts restores the posture,
    // and the next call connects).
    const toolset =
        enabled && availability.state === 'available'
            ? createBrowserToolset(options.configuration ?? {})
            : undefined;

    // The configured tools keyed by wire name, in family order. Written out rather than
    // read off the toolset with a dynamic key so a fifth row under this activation cannot
    // silently land in another tool's slot (the same reasoning as the explicit chain in
    // ../../engine/harness.ts).
    const configured: Record<BrowserToolName, Tool> | undefined =
        toolset === undefined
            ? undefined
            : {
                  [SCREENSHOT_TOOL_NAME]: toolset.screenshot,
                  [BROWSER_TOOL_NAME]: toolset.browser,
                  [USER_CLICK_TOOL_NAME]: toolset.userClick,
                  [USER_TYPE_TOOL_NAME]: toolset.userType
              };

    const entries: CatalogueEntry[] = [];
    const tools: Record<string, Tool> = {};

    for (const name of BROWSER_TOOL_NAMES) {
        const tool = configured?.[name];

        // Metadata comes from the tool when it exists, so the descriptor and the callable
        // definition cannot disagree (a CONFIGURED description carries the launch posture,
        // e.g. the `allowedHosts` clause); from the static copy otherwise. Visibility is
        // `searchable` in both states — unlike the web pair this capability is not declared
        // on every request, so an enabled row joins the declaration set only through
        // discovery (spec §1).
        const metadata = STATIC_METADATA[name];

        entries.push({
            name,
            // One group for the whole family, so the Tools tab shows four rows that belong
            // to one capability rather than four capabilities.
            group: 'Browser',
            ...(tool === undefined ? {} : { tool }),
            description: tool?.description ?? metadata.description,
            tags: [...(tool?.tags ?? metadata.tags)],
            visibility: tool?.visibility ?? metadata.visibility ?? 'searchable',
            parameters: tool?.parameters ?? metadata.parameters ?? { type: 'object', properties: {} },
            // THE GATE FIELD, set here rather than copied by `entryOf` (./index.ts:240-248
            // snapshots other rows' metadata and never a `sessionBound`; these four entries
            // are pushed as literals at ./index.ts:316-323, so this line IS the wire value —
            // ../api-reads.ts:1824 `session_bound` and the 403 at ../api.ts:2911). The three
            // instance doors carry it; `browser_screenshot` omits it, and omitting is
            // deliberate rather than a default: a row with no `sessionBound` key reads as
            // `session_bound: false`, which is the truth about a one-shot url render.
            ...(isInstanceDoor(name) ? { sessionBound: true } : {}),
            availability
        });

        // Only a row with a tool is callable; `tools` is the map `createToolCatalogue`
        // merges into its call map, so an entry-less name never appears there.
        if (tool !== undefined) tools[name] = tool;
    }

    return { entries, tools };
};
