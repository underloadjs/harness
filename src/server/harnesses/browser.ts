// The catalogue view of the browser render.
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
// Two axes decide this row, and they are not the same two:
//   - `enabled` — the host's `browser` OPT-IN (`harness({ browser: true })`, or
//     `toolbox.browser` at the server seams). Default FALSE, deliberately: a browser
//     binary is a deployment dependency.
//   - whether `playwright` is actually installed here — the deployment fact the opt-in
//     alone cannot establish. Advertising `available` + a callable `tool` when the module
//     is absent would be exactly the dishonest row spec §5 forbids: a card the model
//     reaches for and the server then refuses mid-run.
//
// Like search and fetch, the entry is ALWAYS LISTED in both states. A host that has not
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
//   - ../../engine/tools/browser/index.ts — createScreenshotTool + SCREENSHOT_METADATA
//   - ../../engine/tools/browser/playwright.ts — the lazy engine and its install error
//   - ../harnesses                             — createToolCatalogue, the runtime builder
//   - ./toolbox.ts                             — `browser` resolution (default false)
//   - ../../engine/harness.ts                  — `HarnessConfiguration.browser`
//   - ../api-reads.ts                          — availability projection on the wire

import { createRequire } from 'node:module';
import { createScreenshotTool, SCREENSHOT_METADATA, SCREENSHOT_TOOL_NAME } from '../../engine/harness';
import type { BrowserToolConfiguration, Tool } from '../../engine/harness';
import type { CatalogueEntry, ToolAvailability } from './types';

// The optional dependency the render needs. It is an optional PEER (package.json
// `peerDependenciesMeta.playwright.optional`), so a published consumer that never turns
// `browser` on never installs it — and the probe below, not an import, is what keeps that
// posture honest in both directions.
const PLAYWRIGHT_MODULE = 'playwright';

// Not enabled on this server: the row is listed, and the fix is a configuration edit.
// Same voice as WEBFETCH_UNCONFIGURED_HINT (./webfetch.ts:45) — name the setting, never a
// value, and say a restart is required because `browser` is resolved once per harness.
export const BROWSER_UNCONFIGURED_HINT =
    'Browser screenshot is not enabled on this server. Set `browser: true` (optionally with a launch configuration) and restart the harness server; it needs the optional `playwright` dependency and `yarn playwright install chromium`.';

// Enabled here, but the engine is not installed. The opt-in is NOT the problem, so the
// hint says so and names the one command that fixes it (spec §5).
export const BROWSER_ENGINE_MISSING_HINT =
    'Browser screenshot is enabled on this server, but the optional `playwright` package cannot be resolved here. Install it and run `yarn playwright install chromium`, then restart the harness server; the launch posture may also point at a running Chromium with `browser: { endpoint }`.';

export type BrowserCatalogueOptions = {
    // Whether this deployment asks for the tool at all. Defaults to FALSE — the
    // deliberate divergence from `createWebFetchCatalogueEntry`, whose default is true
    // because the native fetch provider needs no credential. A host that runs
    // `harness({ browser: true })` passes `enabled: true` (or the launch posture below).
    enabled?: boolean;
    // Forwarded to createScreenshotTool: the launch posture (binary, CDP endpoint, SSRF
    // allowlist, `maxBytes`). Building the tool costs a closure only — Playwright loads
    // lazily inside the first capture (../../engine/tools/browser/playwright.ts:136) — so
    // this module stays importable on a host with no browser at all.
    configuration?: BrowserToolConfiguration;
};

// The configured tool (if any) and the always-present catalogue entry.
export type BrowserCatalogueEntry = {
    entry: CatalogueEntry;
    tool?: Tool;
};

// Whether the optional engine module can be resolved from THIS file's location.
//
// `createRequire(import.meta.url).resolve()` is the mechanism: it is synchronous (the
// catalogue is built synchronously — ./index.ts `createToolCatalogue`), it asks Node's own
// resolver rather than guessing a path, and a miss throws ERR_MODULE_NOT_FOUND, which is
// the answer we want as a boolean. Verified under both runners this package uses
// (`yarn vite-node` and `yarn vitest run`): it resolves
// `<repo>/node_modules/playwright/index.js` here and throws on a host without it.
//
// WHY THIS IS THE WHOLE PROBE, and the binary check is not. Playwright's
// `chromium.executablePath()` needs the module's async initializer, so checking the binary
// synchronously means loading the entire engine (measured ~120 ms here, and it throws under
// a transformed runner). Worse, "no local binary" is not "cannot render": a deployment
// pointed at a running Chromium (`browser: { endpoint }`, spec §5's connectOverCDP mode)
// needs no local browser at all, so a binary check on the catalogue path would report
// `unconfigured` for a host whose tool works. A missing binary is therefore left to the
// call, where it fails with the install command (spec §5) — and the row's hint says the
// same sentence in advance.
export const isPlaywrightInstalled = (): boolean => {
    try {
        createRequire(import.meta.url).resolve(PLAYWRIGHT_MODULE);

        return true;
    } catch {
        // Any resolution failure — ERR_MODULE_NOT_FOUND, a malformed `exports` map, a
        // runner that cannot answer — is "this host cannot render today". Degrading to
        // `unconfigured` is the safe direction: the tool is still LISTED, the hint names
        // the fix, and nothing calls a capability the machine does not have.
        return false;
    }
};

// The availability verdict for one opt-in state. Exported because the probe is a host
// fact a caller (or a test) may want without building a tool: the two `unconfigured` hints
// are the difference between "set the flag" and "install the package", and a deployment
// dashboard renders exactly this sentence.
export const browserAvailabilityFor = (enabled: boolean): ToolAvailability => {
    if (!enabled) {
        return { state: 'unconfigured', hint: BROWSER_UNCONFIGURED_HINT };
    }

    // The opt-in is necessary but not sufficient: an `available` row promises the tool
    // RUNS, and a callable `tool` is attached below only under the same condition.
    return isPlaywrightInstalled()
        ? { state: 'available' }
        : { state: 'unconfigured', hint: BROWSER_ENGINE_MISSING_HINT };
};

export const createBrowserCatalogueEntry = (
    options: BrowserCatalogueOptions = {}
): BrowserCatalogueEntry => {
    // DEFAULT FALSE. `!== false` would be the webfetch spelling; `=== true` is this one.
    const enabled = options.enabled === true;
    const availability = browserAvailabilityFor(enabled);

    // A tool exists only when BOTH the opt-in and the engine do. `createScreenshotTool`
    // itself never touches Playwright (its engine import is lazy), so this is a closure —
    // but a `tool` on the entry is what makes the row directly callable through
    // `POST /tools/screenshot`, and an uninstalled engine would turn that into a call-time
    // HarnessError on a row the catalogue advertised as ready.
    const tool = enabled && availability.state === 'available'
        ? createScreenshotTool(options.configuration ?? {})
        : undefined;

    // Metadata comes from the tool when it exists, so the descriptor and the callable
    // definition cannot disagree; from SCREENSHOT_METADATA otherwise (the same copy
    // without an `execute`). Visibility is `searchable` in both states — unlike the web
    // pair this capability is not declared on every request, so an enabled row joins the
    // declaration set only through discovery (spec §1).
    const entry: CatalogueEntry = tool
        ? {
              name: tool.name,
              group: 'Browser',
              tool,
              description: tool.description,
              tags: [...tool.tags],
              visibility: tool.visibility,
              parameters: tool.parameters ?? { type: 'object', properties: {} },
              availability
          }
        : {
              name: SCREENSHOT_TOOL_NAME,
              group: 'Browser',
              description: SCREENSHOT_METADATA.description,
              tags: [...SCREENSHOT_METADATA.tags],
              visibility: SCREENSHOT_METADATA.visibility,
              parameters: SCREENSHOT_METADATA.parameters,
              availability
          };

    return tool === undefined ? { entry } : { entry, tool };
};
