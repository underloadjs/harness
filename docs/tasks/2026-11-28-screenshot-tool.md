# 2026-11-28 — `screenshot`: visual input for agents

**Status:** **Implemented 2026-11-28, in the working tree alongside this brief** — §3–§9 all landed,
nothing was left unimplemented; this file is now the record of that work, not an open brief.
**Verified 2026-11-29:** typecheck, the tool/plugin manifest checks, the focused and full vitest suites
(real-Chromium smoke included) and the package tools gate are all green. **Hardened in the same pass:**
launch/CDP-connect failures surface the install-command sentence; the browser pool re-registers a
replacement after a disconnect beside queued captures, so no orphan survives `closeScreenshotBrowsers()`;
the settle delay is abort-aware; the engine-missing catalogue posture is seam-tested; and the `file`
transcript leg plus a real-Chromium JPEG rung are pinned. (No commit hashes cited: this package
directory is untracked.)
**Scope:** `packages/underload/harness` only. The Rust port is specified separately in
`packages/typecrate/harness/docs/tasks/2026-11-28-screenshot-tool.md`.
**Method:** read against the current TypeScript tool/media/transport graph
(`toolMedia`, `unwrapToolResult`, `wireToolMediaMessages`, `DOWNLOAD_ATTACHMENT_LIMITS`,
`registerWebTool`). No implementation was run.

## 1. Goal

Add a `screenshot` tool that renders a URL, raw HTML, or a local `.html` file and returns the
pixels as a model-facing image attachment — the same `image_url` content part a user-pasted image
produces. The tool is a sensor: **the image is the entire result**. No summary, no title, no status,
no dimensions, no "saved to" text.

The tool is config-gated like `fetch`: `harness({ browser: true })` registers it. Once registered,
every agent in that harness (including delegated children) can reach it through discovery
(`toolRequest('screenshot')`, or the server session's `enableAllTools` seed) and call it; it is
searchable, not an always-declared core tool. With no opt-in there is no tool, no declaration, and
no catalogue callable.

**Client discovery is server-driven.** `@loadscript/harness` has no static tool registry: its tools
pane reads `GET /v1/harness/sessions/{id}/tools` when a conversation is bound, and the global
catalogue `GET /v1/harness/tools` otherwise, following `next_cursor` to the end. A new server row
appears without a client change; the pane's group badge is `entry.group` (a free string), so the
new `'Browser'` group needs no client union. In a conversation the row appears only when the
session harness registered it (the `browser` opt-in); the model's declaration list is separate and
a `searchable` row waits for `toolRequest` or the `enableAllTools` seed.

## 2. Non-goals

- Browser interaction (click, type, scroll, evaluate). This is one-shot rendering.
- Authentication, cookies, storage state, custom headers. Every capture is a fresh anonymous
  context.
- PDF output, DOM/accessibility snapshots, text extraction. Use `fetch` for text and `download` for
  bytes.
- An external HTTP route that returns the image bytes. The existing manual tool routes return media
  descriptors only; see §4.
- Inline image rendering in the client UI. The model-facing path is the deliverable; the client
  currently counts tool media but does not paint it.

## 3. Tool contract

**Wire name:** `screenshot`. **Visibility:** `searchable`. **Mode:** `sync`. **Order:** `255`
(after `fetch` at 250). **Group:** `runtime`. **Catalogue display group:** `Browser`.

```jsonc
{
  "type": "object",
  "properties": {
    "url":  { "type": "string", "description": "Absolute http(s) URL to render." },
    "html": { "type": "string", "description": "Raw HTML to render." },
    "file": { "type": "string", "description": "Path to a local .html/.htm/.xhtml file, relative to the working directory." },

    "baseUrl": { "type": "string", "description": "Base URL for relative assets when html is used." },

    "viewport": {
      "type": "object",
      "properties": {
        "width":  { "type": "integer", "minimum": 320, "maximum": 4096 },
        "height": { "type": "integer", "minimum": 240, "maximum": 4096 },
        "deviceScaleFactor": { "type": "number", "minimum": 1, "maximum": 3 }
      },
      "additionalProperties": false
    },

    "fullPage": { "type": "boolean" },
    "waitUntil": { "type": "string", "enum": ["load", "domcontentloaded", "networkidle"] },
    "waitForSelector": { "type": "string" },
    "delayMs": { "type": "integer", "minimum": 0, "maximum": 10000 },
    "timeoutMs": { "type": "integer", "minimum": 1000, "maximum": 120000 },
    "colorScheme": { "type": "string", "enum": ["light", "dark"] },
    "maxBytes": { "type": "integer", "minimum": 0 }
  },
  "additionalProperties": false,
  "oneOf": [
    { "required": ["url"] },
    { "required": ["html"] },
    { "required": ["file"] }
  ]
}
```

Rules:

- Exactly one of `url`, `html`, `file`. The root `oneOf` is enforced by the runtime schema
  validator; the tool body repeats the check for direct callers.
- Defaults: `viewport` 1280×720 at DPR 1; `fullPage` false; `waitUntil: "load"`; `delayMs: 300`;
  `timeoutMs: 30000`; `colorScheme: "light"`; `maxBytes: 0` (no tool target).
- `baseUrl` is accepted only with `html`. A `file` derives its own base from the file's URL.
- `file` must end in `.html`, `.htm`, or `.xhtml` (case-insensitive), resolve against
  `process.cwd()`, and have no NUL. There is no file-size read in Node: the browser navigates to
  `file://` and streams it.
- `maxBytes` is a **target**, not a truncation. `0` means "no tool target beyond the harness
  profile". It is clamped to the profile's per-attachment ceiling.

Draft description (discovery surface; `core/discovery.ts` scores description substrings):

> Render a web page or HTML document and return a screenshot image. Pass exactly one of `url`,
> `html`, or `file`; the result is the image, not a text summary. Private and loopback URLs are
> blocked unless the host allows them.

Tags: `browser`, `screenshot`, `snapshot`, `render`, `visual`, `page`, `html`, `url`, `image`,
`eyes`.

## 4. Result and delivery

```ts
return toolMedia('', attachments);
```

`attachments` is one or more `HarnessAttachment` values:

```ts
{
  id: 'shot-1',
  kind: 'image',
  marker: '[Image 1]',
  name: 'screenshot.png',   // or screenshot-2.png for tiles
  mime: 'image/png',        // or image/jpeg
  size: png.byteLength,
  data: png.toString('base64')
}
```

Consequences, all existing behaviour:

- The committed `tool` message has **empty content** and the attachments. If a provider rejects an
  empty tool content, the fallback is a single space — never a summary. Pin the empty transcript
  form in the test.
- `deliverTask` unwraps the envelope at `harness.ts` `unwrapToolResult`.
- `transport/openai.ts` collects the tool block's attachments and flushes them **after the block**
  as a synthetic user message. The model sees `[Image 1]` plus
  `{ "type": "image_url", "image_url": { "url": "data:image/png;base64,..." } }` — the same part a
  pasted image produces.
- The `tool_result` event carries `ToolMediaDescriptor[]`, never base64.
- The manual HTTP tool route peels the envelope and returns descriptors only. A remote HTTP agent
  does not receive the pixels; that needs a separate route and is out of scope.

**Attachment ceiling.** `toolMedia()` validates against `DOWNLOAD_ATTACHMENT_LIMITS`
(`shared/attachments.ts`): 20 MiB per attachment, 4 attachments, 80 MiB total. A single call
therefore returns **at most 4 images**. The fitter prefers one image; tall pages may tile to at most
4. If a page needs more than 4 tiles, fail with a message that names the limit and suggests a
narrower viewport or a section capture. Lifting the 4-image limit is a media-profile change, not a
tool change.

**No summary.** On success the tool returns no JSON object, no title/status/console/dimensions, and
no "saved" path. On failure it throws a `HarnessError` with one actionable sentence; a failure has
no image to return, so text is unavoidable there.

## 5. Rendering

**Engine:** Playwright Chromium, loaded with `await import('playwright')` inside `execute`. No static
`playwright`, `node:fs`, or `node:path` import in a module reachable from `src/engine/browser.ts`.
Add `playwright` as an optional peer dependency and a dev dependency for tests. Deployment command:
`yarn playwright install chromium`. If the module or a browser cannot be resolved, the first call
throws a `HarnessError` naming the install command; the server catalogue reports the tool as
`unconfigured` instead of advertising a callable capability.

**Browser lifetime.** One process-level browser per launch configuration
(`executablePath`/`endpoint`/`headless`), stored in a module-level pool and shared by every harness.
Per call: `browser.newContext(...)`, `newPage()`, close the context in `finally`. A simple
semaphore bounds captures (`maxConcurrency`, default 2). After `idleTimeoutMs` (default 60 s) with
no captures, close the browser; the timer is `unref()`ed. Export
`closeScreenshotBrowsers()` for tests and CLI hosts that must exit promptly.

**Launch modes:** `chromium.launch({ headless })`, `chromium.launch({ executablePath })`, or
`chromium.connectOverCDP(endpoint)` for a shared browser. Do not bundle a browser.

**Capture steps:**

1. Validate the source; open the context with the requested viewport/DPR/color scheme.
2. Install `context.route('**/*', gate)` before navigation (see §6).
3. `url`: `page.goto(url, { waitUntil, timeout })`.
4. `html`: inject `<base href="...">` when `baseUrl` is present and the document has no `<base>`;
   then `page.setContent(html, { waitUntil, timeout })`.
5. `file`: `page.goto(pathToFileURL(file).href, { waitUntil, timeout })`.
6. Wait for `waitForSelector` when given; wait for `document.fonts.ready` and for images'
   `decode()`; then `delayMs`.
7. Screenshot with `animations: 'disabled'`, `caret: 'hide'`, `scale: 'device'`.
8. Close the context.

**Dialogs and side effects.** Dismiss `dialog` events, cancel downloads, and close popups
(`context.on('page', ...)`) so a page cannot stall the call. Disable service workers
(`serviceWorkers: 'block'`) so they cannot bypass routing.

**Full page.** Default `fullPage: false`. With `fullPage: true`, measure
`document.documentElement.scrollHeight`/`scrollWidth`. If the height is at most 16,384 CSS px, take
one `fullPage` screenshot. If it is taller, tile vertically at 16,384 CSS px (max 4 tiles) using
`clip`; verify with a tall fixture that the pinned Playwright can capture a clip beyond the initial
viewport. If a clip cannot, scroll to the tile's `y` and capture the viewport; report the chosen
method in the implementation notes, not to the model. More than 4 tiles fails per §4.

**Cancellation and bounds.** Link `context.signal` and `timeoutMs` to an `AbortController`; close the
page/context on abort so a pending Playwright operation rejects. The call's hard bound is
`timeoutMs` (max 120 s). Release the concurrency slot in `finally`.

## 6. Security

The browser is a much larger SSRF surface than `fetch`: it loads subresources, follows redirects,
and executes page JavaScript. Gate **every** request, not only the top-level URL.

- Reuse `safeFetchUrl` and `resolvePublicHost` from `tools/webfetch/request.ts` (the factory is not
  a captured preset source, so it may value-import them).
- `context.route('**/*')`:
  - allow `about:`, `data:`, `blob:`;
  - for `http:`/`https:`, reject private/loopback/link-local/metadata hosts unless the host is
    explicitly allowed; cache resolution per host for the capture;
  - for `file:`, allow only in `file` mode and only paths inside `dirname(file)`;
  - abort every other scheme.
- Block service workers; keep `--allow-file-access-from-files` off.
- Config: `allowPrivateHosts` (default false), `allowedHosts` (exact host or `*.suffix`). A private
  host must match the allowlist. Screenshotting a local dev server is an explicit host decision.
- URL shape: absolute http(s), no userinfo, at most 2,048 characters. `file` path: cwd-relative or
  absolute, no NUL.
- Page scripts run in a fresh incognito-like context with no cookies or storage. Do not pass
  harness environment variables or credentials into the browser.
- State the DNS-rebinding residual in the tool description and the implementation notes, exactly as
  `fetch` does. A resolver failure is fail-open (`resolvePublicHost`), not a private verdict.

Raw HTML and local `.html` files are trusted host input at the same level as `read`; no size cap is
imposed. URL content is untrusted network input; the route gate is mandatory.

## 7. Size policy

The image is an attachment, not text. The 32 KiB/96 KiB tool-result budgets do not apply to it.
The only hard ceiling is `DOWNLOAD_ATTACHMENT_LIMITS` (20 MiB per image, 4 images).

The tool must fit the encoded image to a **target**, never truncate it:

```
target = min(perCallMaxBytes > 0 ? perCallMaxBytes
           : configuration.maxBytes > 0 ? configuration.maxBytes
           : profile,
           profile)
```

Fitter order, cheapest and least destructive first:

1. PNG at the requested viewport/DPR. If it fits, use it.
2. PNG at `scale: 'css'` (1×) from the same page. If it fits, use it.
3. JPEG q90 at the requested DPR, then 1×; then q80, q70, q60.
4. Tiling: if `fullPage` and the page is taller than 16,384 px, or the single image cannot fit,
   capture up to 4 tiles and fit each independently.
5. If a tile still exceeds the target, fail with a clear message; do not silently drop the image.

No native image dependency in v1: Playwright's PNG/JPEG encoders and `scale` are the levers. A later
pass may add `sharp`/`pngquant` for palette PNGs, but that is not required for this spec.

For text/UI pages, prefer the 1× PNG step before JPEG. For photo-heavy pages, the JPEG steps are
acceptable. Do not add a per-format/quality argument to the model schema in v1; the fitter chooses.
No summary or "compressed" note is returned.

## 8. Integration checklist

| File | Change |
|---|---|
| `src/engine/types/index.ts` | Add `BrowserToolConfiguration`, `ScreenshotParameters`, `HarnessConfiguration.browser`, `HarnessToolRuntime.screenshot`. |
| `src/engine/core/tool-metadata.ts` | Add `'browser'` to `ToolActivation`. |
| `src/engine/tools/browser/index.ts` | `createScreenshotTool(configuration)`, metadata/schema, factory like `webfetch`. |
| `src/engine/tools/browser/playwright.ts` | Lazy Playwright import, pool, launch/connect, context, route gate, capture, cleanup. |
| `src/engine/tools/browser/fit.ts` | `fitScreenshot` policy from §7 and the tile planner. |
| `src/engine/tools/runtime/screenshot.tool.ts` | Runtime entry: `metadata` + `registration` (`activation: 'browser'`, order 255, searchable, sync) + `execute` calling `context.harness.runtime.screenshot(context)`. |
| `src/engine/tools/index.ts` | Export `createScreenshotTool`, `SCREENSHOT_METADATA`, `SCREENSHOT_TOOL_NAME`; re-export config/parameter types. |
| `src/engine/harness.ts` | Add the `screenshot` operation to `HarnessToolRuntime`; widen `registerWebTool`/`descriptorsFor` for `'browser'`; register `configuration.browser`; add `browser` to the activation validation list. |
| `src/server/harnesses/browser.ts` | `createBrowserCatalogueEntry({ enabled, configuration })`, always-listed, `availability: 'unconfigured'` with an install/opt-in hint. |
| `src/server/harnesses/types.ts` | Add `'Browser'` to `ToolGroup`; add `browser?: boolean | BrowserToolConfiguration` to `ToolboxHarnessConfiguration`/`HarnessToolboxDefaults`. |
| `src/server/harnesses/toolbox.ts` | Resolve `browser` (default `false`), pass it to `createToolboxHarness`, add `screenshot` to `declaredToolboxNames().environmentTools` when enabled. |
| `src/server/harnesses/index.ts` | Add the browser catalogue entry to `createToolCatalogue`. |
| `src/server/workers/capability.ts` | Add `'screenshot'` to `LOCAL_RUNTIME_METHODS`; update `capability.test.ts`. |
| `scripts/check-package-tools.ts` | Add `screenshot.tool.ts` to the runtime/web source inventory. |
| `package.json` | Optional peer `playwright`; dev dependency for tests; keep source-only publishing. |
| `src/core/tool-manifest.ts` | Regenerate with `yarn tools:manifest`. |
| `knowledge.md` | Add a "Browser screenshot" section: contract, caps, security, direct-route limitation. |

Registration shape for the runtime row:

```ts
export const registration = {
    group: 'runtime',
    activation: 'browser',
    mode: 'sync',
    order: 255,
    listed: true,
    sessionBound: false,
    alwaysDeclared: false
} as const;
```

`sessionBound: false` is deliberate: the media needs no session folder. The tool never writes the
PNG to disk in v1. If a later pass saves it, use `ToolContext.downloadsDirectory` and the same
unique-name rules as `download`; do not invent a folder.

## 9. Tests

- **`src/engine/tools/browser/screenshot.test.ts`** — fake engine: source exclusivity, defaults,
  viewport/DPR bounds, `.html` extension, `baseUrl` injection, tile cap, error wording, empty
  content + `toolMedia` envelope.
- **`src/engine/tools/browser/fit.test.ts`** — fitter policy with synthetic buffers: PNG fits, 1×
  fallback, JPEG quality ladder, tile planner, target clamping.
- **`src/engine/tools/browser/route-gate.test.ts`** — private/loopback/metadata URLs, subresource
  requests, redirects, `file:` in URL vs file mode, `allowedHosts`.
- **`src/engine/harness.browser.test.ts`** — `harness({ browser: true })` registers `screenshot`;
  `harness({})` does not; `toolRequest('screenshot')` finds it; a stub engine's image reaches the
  committed `tool` message and `wireToolMediaMessages` emits `image_url`.
- **`src/server/harnesses/browser.test.ts`** — catalogue row is always listed; enabled/disabled
  availability and hint; the toolbox posture projects `screenshot`.
- **`src/server/workers/capability.test.ts`** — `'screenshot'` is a local runtime method; the lane
  replica classifies it.
- **Real Chromium smoke** — `src/engine/tools/browser/playwright.smoke.test.ts`, skipped when
  Playwright or a browser is unavailable: URL fixture, raw HTML, local `.html` with a sibling CSS
  file. Assert PNG/JPEG magic bytes, non-zero size, and a valid `toolMedia` attachment. Do not
  compare pixels across OS/font stacks.
- **Package gates** — `yarn typecheck`, `yarn tools:manifest:check`, `yarn test:package:tools`,
  focused `yarn vitest run`.

## 10. Acceptance criteria

1. `harness({ browser: true })` registers `screenshot`; `harness({})` does not.
2. `toolRequest('screenshot')` finds and enables it; a delegated child can call it.
3. `screenshot({ url })`, `screenshot({ html })`, and `screenshot({ file })` each commit a tool
   message with an image attachment and empty content.
4. The next provider request contains a synthetic user message with `[Image N]` and an
   `image_url` data URL — exactly the pasted-image part.
5. A private/loopback URL is refused by default; an explicit `allowedHosts` entry permits it.
6. A subresource pointing at a private host is blocked even when the top-level URL is public.
7. An image over `maxBytes` is re-encoded/downscaled/tiled to the target; no summary is returned.
8. A page requiring more than 4 tiles fails with a limit sentence, not a silently dropped image.
9. No browser process survives an idle close or `closeScreenshotBrowsers()`.
10. `yarn typecheck`, the tool-manifest check, the focused tests, and the package tool check pass.

## 11. Decisions recorded

- **Name `screenshot`.** One verb, one capability. A future interactive tool can be `browser`.
- **Config-gated, default off.** A browser binary is a deployment dependency; a default harness must
  not advertise a dead tool. The catalogue lists it as unconfigured with an actionable hint.
- **No summary.** The model's vision encoder gets pixels; a summary would be a lossy,
  model-specific interpretation. The tool message text is empty; the image part is the result.
- **No new hard size cap.** The harness media profile is the ceiling. `maxBytes` is an optional
  target; the fitter spends dimensions and compression to meet it.
- **Max 4 images per call.** This is `DOWNLOAD_ATTACHMENT_LIMITS`, not a tool choice. Lifting it
  requires a core media-profile change.
- **Private hosts blocked by default.** `allowedHosts` is the explicit local-dev escape hatch.
- **No auth/cookies in v1.** A future `storageState` option is a separate security review.
- **Direct HTTP callers get descriptors only.** The image is a transcript/model channel, not a REST
  byte channel. A byte route is a separate contract change.
