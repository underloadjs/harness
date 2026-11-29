# 2026-11-29 — `browser`: live instances an agent can come back to

**Status:** **Implemented 2026-11-29, in the working tree alongside this record** — §3–§7 all
landed, nothing was left unimplemented; this file is the record of that work, not an open brief.
**Verified 2026-11-29:** `yarn typecheck` (manifest checks + `tsc --noEmit`),
`yarn vite-node scripts/check-package-tools.ts` (21 checks), and the full `yarn vitest run`
suite are green. The LATEST battery — after the independent-review fixes and the capability-probe
amendment — is the table in **§12** (289 files / 5,518 tests, 0 failed); §11 keeps the
implementation pass's own figures (287 / 5,497) as history. **The docs pass that wrote
`knowledge.md`'s browser section re-ran typecheck and the package tools gate only** — the
full-suite figures in each section are that section's own record. (No commit hashes cited: this
package directory is untracked.)
**Scope:** `packages/underload/harness` only. The Rust port is not part of this pass.
**Method:** read against the current TypeScript graph (the instance registry, the four source
entries, the harness disposer list, the server catalogue/toolbox/boot/restore chain, and the lane
worker's exit path), plus ONE measurement against a live Chromium (§6). The 2026-11-28
one-shot pass (`2026-11-28-screenshot-tool.md`) is the base this builds on; its §8 names
`createBrowserCatalogueEntry`, which this pass renamed to `createBrowserCatalogueRows` when one
catalogue entry had to carry four rows — the older file keeps its historical wording.

## 1. Goal

Turn the one-shot `screenshot` into a **browser family behind one activation**.
`harness({ browser: true })` now registers four tools over one Chromium spine:

| Order | Tool | What it answers |
|---|---|---|
| 255 | `screenshot` | "what does this page look like" — one render, or the page a live instance is on (`browserId`) |
| 256 | `browser` | "open a page I can come back to" — mints `browser-N`, then `navigate` / `list` / `kill` / `killAll` |
| 257 | `userClick` | "click that" — a real mouse event in the instance's page |
| 258 | `userType` | "type that" — `pressSequentially`, one real key event per character |

The one-shot posture could never reach a page behind a login, a JS-gated render, or a
multi-step flow, and it could not answer "click the third row and show me what happened". An
instance keeps its cookies, scroll position and logged-in state between calls, which is the
whole capability. The engine spine — lazy import, route gate, settle, fitter, media envelope —
is **reused, not forked**; what is new is the thing that owns a page across calls.

## 2. Non-goals

- **No idle timeout for an instance.** A capture pool entry is a resource; an instance is a
  workspace. Reaping one the model still references would lose a logged-in page for no benefit,
  because the cap already bounds the set (§4).
- **No session/auth surface.** No `storageState`, no profile reuse, no cookie import. An
  instance keeps the cookies IT collected in its own context, and that is all.
- **No multi-page/tab model.** One context, one page per instance; an unhandled popup is closed
  (`src/engine/tools/browser/playwright.ts:2034-2043`) and a modal is dismissed
  (`:2045-2049`), because an interactive instance with nobody in the loop must not hang.
- **No DOM/text snapshot.** `browser` reports `url` and `title`; reading a page is still
  `screenshot` + vision, or `webfetch`.
- **No per-tool activation split.** One `browser` switch, four rows (§10 records why).
- **No byte-returning HTTP route.** Unchanged from 2026-11-28: the manual tool route answers
  `ToolMediaDescriptor[]`.

## 3. Tool contract

**Four scanned source entries, one activation.**
`src/engine/tools/runtime/{screenshot,browser,userClick,userType}.tool.ts` — each is
zero-import (the launch posture belongs to one harness and cannot live in editable source),
`group: 'runtime'`, `activation: 'browser'`, `mode: 'sync'`, `alwaysDeclared: false`,
`listed: true`, `visibility: 'searchable'`, orders 255-258. `sessionBound` is `false` for
`screenshot` (`screenshot.tool.ts:118`) and `true` for the three instance rows
(`browser.tool.ts:113`, `userClick.tool.ts:64`, `userType.tool.ts:68`) — with the scope note in
§9.5.

**One registry, four doors.** `createBrowserToolset()`
(`src/engine/tools/browser/index.ts:1674`) builds ONE `createBrowserInstanceRegistry()`
(`src/engine/tools/browser/instances.ts:264`) and hands the same object to all four tools, so
they share one id space and one teardown (`dispose: () => instances.dispose()`,
`src/engine/tools/browser/index.ts:1699`).
`harness.ts:7274` builds that toolset once per harness and registers the four rows by literal
name (`:7278-7282` for the `browserOperations` record, `:7300-7303` for the explicit name-keyed
chain that assigns each one into `webOperations`, so a fifth row under this activation cannot
land in another tool's slot), replacing each entry's generic description/tags/schema with the
configured operation's while keeping the compiled entry as the dispatch target
(`harness.runtime.screenshot` `:4875`, `.browser` `:4898`, `.userClick` `:4909`,
`.userType` `:4920`).

**`browser` actions.** `action` is the only universally required argument
(`browser.tool.ts:37-74`); the per-action rules are refused in the body
(`src/engine/tools/browser/index.ts:1328`) rather than encoded as a five-branch `oneOf`,
because each refusal names the action, the argument, and the fix:

| Action | Arguments | Result |
|---|---|---|
| `start` | `url?`, `viewport?`, `timeoutMs?` (an `id` or `maxBytes` here is refused) | `{ id, url, title, blockedNavigation? }` |
| `navigate` | `id`, `url` (a `viewport` here is refused: the instance keeps the one it opened with) | `{ id, url, title, blockedNavigation? }` |
| `list` | nothing else | `{ instances: [{ id, url, title, … }] }`, plain JSON, no media |
| `kill` | `id` | `{ id, killed: true }` |
| `killAll` | nothing else | `{ killed: string[] }` |

`start` issues its own id; `list` answers "which ids do I have" and never attaches an image;
`title` is REPORTED, never stored, and bounded at 200 characters because the page controls it
(`src/engine/tools/browser/instances.ts:78-81`).

**`blockedNavigation` is an absent-or-present field, not a status.** The route gate can refuse a
request WITHOUT failing the verb that caused it — a `click` on a link outside the allowlist
resolves with Playwright reporting no error, while the page underneath the agent becomes
Chromium's error page. So the launcher records the refusal per operation — `beginOp` opens the
refusal window for one call only (`src/engine/tools/browser/playwright.ts:2000-2002`) and the
handle exposes it as the optional `blockedNavigation()` verb (`:2254`). Every op that can move the
page reports it: `start` and `navigate`
(`src/engine/types/index.ts:4090-4097`), `userClick` (`:4107-4118`) and `userType`
(`:4122-4128`). The projection is `blockedNavigationOf`
(`src/engine/tools/browser/instances.ts:154-164`) — a handle without the verb, or one that throws
from a half-dead page, reads as "nothing refused", so a clean call keeps the byte-identical result
it had before this clause. Two wording rules: the sentence names the RULE and never the refused
URL (an internal address must not leak through a row whose posture is that the model does not
probe the network), and it does not claim the page is dead, because a refused stylesheet aborts one
subresource and leaves a working page.

**`screenshot` gains a fourth source.** `browserId` joins the root `oneOf`
(`src/engine/tools/browser/index.ts:415-424`) and the body repeats the count for doors that skip
schema validation (`:677-700`, three sentences: none / more than one / malformed id). The
render-mode arguments are then refused beside an id — `baseUrl`, `viewport`, `waitUntil`,
`colorScheme` all describe a page being loaded and the instance is already on its page
(`:743-772`) — while `fullPage`, `waitForSelector`, `delayMs`, `timeoutMs` and `maxBytes` still
apply. The live route (`captureLiveInstance`, `:618-658`) runs the SAME settle, fitter, ceiling
and `toolMedia('', attachments)` path, so the committed `tool` message and the transport's
post-block `image_url` flush are byte-identical to a one-shot capture.

**`userClick` / `userType`.** `{ browserId, selector, button?, doubleClick?, timeoutMs? }` and
`{ browserId, selector, text, timeoutMs? }`; both report the url and title AFTER the action
(`src/engine/types/index.ts:4107-4118`, `:4122-4128`) because a click can navigate. `selector` is a CSS
selector resolved in the page — the description says so in the negative, because that is the
argument a model gets wrong the same way every time
(`src/engine/tools/browser/index.ts:1462`).

**The id is a shape, not a secret.** `BROWSER_ID_PATTERN` (`:169`) is
`^browser-[0-9]+$`, stated in every schema that accepts an id, so an invented id is refused by
the schema instead of by an opaque registry lookup. The registry mints
`browser-${(issued += 1)}` (`src/engine/tools/browser/instances.ts:386`).

## 4. The instance doctrine

**An instance belongs to the harness that minted it, and every owner-death path terminates it.**

- **No pool, no timer.** One `chromium.launch()` (or one CDP connection) per instance, outside
  `createBrowserPool` (`src/engine/tools/browser/playwright.ts:841`) entirely — the pool comment that
  explains why an instance is not a pool entry is at `:1806-1813`,
  `:1939`), because `kill` on a shared browser would close somebody else's page. `idleTimeoutMs`
  is documented pool-only (`src/engine/types/index.ts:3970-3974`).
- **The cap is the only guard against a runaway loop of `start` calls.**
  `DEFAULT_BROWSER_MAX_INSTANCES = 4` (`src/engine/tools/browser/instances.ts:76`), counted over
  `entries.size + launching` (`:364`) so a parallel burst cannot slip past a counter checked
  after the fact; the refusal sentence names the remedy (`:365-367`), and a nonsense
  `maxInstances` floors to 1 rather than reading "unbounded" (`:271-278`).
- **Three deaths, one eviction flag.** `kill`/`killAll` (`:504-521`, closing in parallel on
  purpose), the harness's `dispose()` (`:626-648`, idempotent, never throwing), and Chromium's own
  `disconnected` (`src/engine/tools/browser/playwright.ts:2263-2269` → eviction at
  `src/engine/tools/browser/instances.ts:423-426`). A single `evicted` flag
  (`:248-257`, guard at `:344-347`) keeps whichever death arrives first from double-counting.
- **A dead or invented id FAILS, with the id in the sentence** (`unknownIdFailure` `:126`,
  thrown by `requireEntry` `:330-339`) — including `kill` of an id that is already gone. An agent
  holding several instances has to be told which one to re-open.
- **A disposed harness does not re-spawn browsers**: `start` after `dispose()` is a refusal
  (`:360-362`, and a launch that resolves after the dispose is closed and refused at
  `:413-417`), not a resurrection.
- **A session RESET keeps the browser.** `harness.reset()` (`src/engine/harness.ts:19796`)
  clears conversations, the enabled set and the session stores; the toolset closure was built
  once at construction (`:7274`), so a logged-in page survives a reset even when the transcript
  that found it is gone.
- **An instance is not snapshot state, and nothing respawns one.** No browser field exists in
  `src/engine/core/snapshot.ts`, so a restored harness starts with an EMPTY registry and a
  `browser-1` quoted by the restored transcript answers with the naming refusal until the model
  calls `start` again. A fresh Chromium would have no cookies and would cost a launch per
  restore; a stale id is one cheap, recoverable refusal.
- **Session death and lane death are different doors.** `harness.dispose()` fires the registry
  through `harnessDisposers` (`src/engine/harness.ts:2346-2394`, pushed at `:7276` as
  `browser-instances`) in reverse registration order, swallowing a synchronous throw and a
  rejected promise; the emit is synchronous by contract, so the Playwright closes are
  fire-and-forget IN PROCESS. A host that needs them FINISHED awaits the process-wide
  `closeBrowserInstances()` (`src/engine/tools/browser/instances.ts:683-696`, re-exported at
  `src/engine/harness.ts:20248`) — which is what the lane worker does: its dispose frame awaits
  `closeOwnedBrowsers()` (`src/server/workers/lane-worker-loop.ts:1993-2013`, 2 s budget at
  `:1961`) before `process.exit(0)` (`:2339-2341`). The pool's `closeScreenshotBrowsers()` stays
  a SIBLING door, not a merged one: pooling session death to every session's browser would be a
  worse failure mode than two functions.

## 5. Security posture

The instance path reuses the 2026-11-28 primitives rather than inventing a second policy:
`createAddressResolver` (`src/engine/tools/browser/playwright.ts:439`), `isHostAllowed` (`:492`),
`gatePageUrl` (`:568`, order of checks at `:588-601`), and a per-instance
`createScreenshotRouteGate` (`:653`) built at `:2056` and installed on the CONTEXT before the
first navigation (`:2066-2078`, first navigation `:2122`). `start`/`navigate` take the target
through `gatePageUrl` with `label: 'browser'`
(`src/engine/tools/browser/instances.ts:376-384`, `:455`) so the sentence names the
tool the model is holding, and the toolset's `resolver` option is how "the SAME address resolver"
reads in code — one DNS stub, one cache, one verdict per host for both postures
(`src/engine/tools/browser/index.ts:1653-1656`, default at `:1685`).

One deliberate difference: an instance's gate records the FIRST refusal of the OPERATION in flight
— `blockedReason` at `src/engine/tools/browser/playwright.ts:2071` — and turns it into that
operation's failure (`:2109-2110`), because Chromium reports a blocked navigation as
`net::ERR_FAILED` — which names neither the rule nor the `allowedHosts` escape hatch — and a live
page whose committed URL is outside the policy would let the model act on a page the policy never
approved. The window is ONE call, not one instance (`beginOp`, `:2000-2002`), and a verb that
resolves anyway reports the refusal instead of failing it (§3's `blockedNavigation`). A one-shot
capture may instead settle and
re-read. Loopback and private address forms stay refused for the page AND for every subresource;
`allowedHosts` is the explicit escape hatch and `allowPrivateHosts` the blunt one. The DNS
rebinding residual stays fail-open and stated, and the browser process still inherits the
server's environment (`HTTP_PROXY` and friends) — both carried unchanged from the 2026-11-28
section of `knowledge.md`.

## 6. What `close()` means — measured, not assumed

The teardown claims above rest on a measurement, recorded in the launcher's block comment
(`src/engine/tools/browser/playwright.ts:1815-1828`): **Playwright 1.65.1 with chromium-1255 /
chromium_headless_shell-1255**, probe `Temp/t1-browser/cdp-close-probe.ts` (a throwaway script
run under `yarn vite-node`, not a test — it needs a live endpoint and an OS-level pid check).

- `chromium.launch()`: `close()` force-quits the Chromium WE started; the process is gone and
  `disconnected` fires (the documented "closes the browser and all of its pages" branch,
  `node_modules/playwright-core/types/types.d.ts:11213-11219`).
- `connectOverCDP(endpoint)`: `close()` **closes every context THIS connection created and
  disconnects; the host's browser process keeps running** — measured: the Chrome pid was alive
  1.5 s after `close()`. A later op on the handle rejects with `Target page, context or browser
  has been closed`. That asymmetry is the correct one: a browser the operator started is not
  ours to kill, so a `kill` of a CDP-backed instance means "this instance is gone", which is
  exactly what the tool reports.
- `close()` twice resolves, so `dispose()` and a `kill` racing it cannot produce an error
  sentence.

The measurement did NOT settle whether a CDP `close()` closes only the calling connection's
contexts or every context in a shared browser, and nothing in this feature depends on the
answer: each instance owns its browser, and the launcher's `close()` is the only teardown it
claims.

## 7. Integration checklist

| File | Change |
|---|---|
| `src/engine/types/index.ts` | `BrowserToolConfiguration.maxInstances` (`:3979`) and `launch` (`:4013`, the instance-launch seam); `BrowserInstanceHandle` / `BrowserInstanceLauncher`; `UserClickResult` (`:4107`) / `UserTypeResult` (`:4122`); `HarnessToolRuntime.browser`/`userClick`/`userType`. |
| `src/engine/tools/browser/instances.ts` | NEW: the registry — ids, cap, `start`/`navigate`/`list`/`kill`/`killAll`/`click`/`type`/`capture`, eviction, `dispose`, and the process-wide `closeBrowserInstances()` (`:623-636`). |
| `src/engine/tools/browser/playwright.ts` | `createPlaywrightInstanceLauncher` (`:1939`) with the two launch postures, popup/dialog handling, the per-instance route gate, `close()` and `onDisconnect`; the measured-close comment (`:1815-1828`). |
| `src/engine/tools/browser/index.ts` | `createBrowserTool` (`:1319`), `createUserClickTool` (`:1502`), `createUserTypeTool` (`:1605`), `createBrowserToolset` (`:1674`); `screenshot`'s fourth `oneOf` arm and the live capture route. |
| `src/engine/tools/runtime/{browser,userClick,userType}.tool.ts` | NEW source entries: `metadata` + `registration` (`activation: 'browser'`, orders 256-258, searchable, sync, `sessionBound: true`) + `execute` calling `harness.runtime.<name>(context)`. |
| `src/engine/harness.ts` | One toolset per harness (`:7274`), the disposer push (`:7276`), the `browserOperations` record (`:7278-7282`) and the `webOperations` chain that registers its four closures (`:7300-7303`), the three new runtime operations, the `harnessDisposers` list (`:2363-2391`), and the `createBrowserToolset` / `closeBrowserInstances` re-exports (`:20239`, `:20248`). |
| `src/server/harnesses/browser.ts` | `createBrowserCatalogueRows` (`:319-405`) — one entry, four rows — with `BROWSER_TOOL_NAMES` (`:127-132`) as the single name list every consumer means, and ONE availability verdict and ONE static-metadata record for all four (`STATIC_METADATA` `:150-155`, `browserAvailabilityFor` `:274-317`). `createBrowserCatalogueEntry` is the 2026-11-28 name; it became `…Rows` when the entry grew. |
| `src/server/harnesses/{index,core,registry,boot,presets,toolbox}.ts` | The browser barrel re-exports (`index.ts:137-151`) and the four rows they feed, inserted last and in kernel order (`:316-323`); `CATALOGUE_REPRESENTED_ACTIVATIONS` (`core.ts:100-104`); the restore-side capability read (`registry.ts:1369-1389`); the boot chain's false floor and inherited posture object (`boot.ts:586-606`); all six environment names on the seven shipped cards (`presets.ts:229`); `CORE_ENVIRONMENT_TOOL_NAMES` (`toolbox.ts:271-274`) and the `useBrowser` comment (`:913-916`). |
| `src/server/workers/{capability,lane-worker-loop}.ts` | The three new names in `LOCAL_RUNTIME_METHODS` (`capability.ts:475-486`); `closeOwnedBrowsers()` awaiting BOTH doors before the worker exits (`lane-worker-loop.ts:1993-2011`, `:2339-2341`). |
| `src/engine/core/tool-manifest.ts` | Regenerated: four browser rows (`:2613`, `:2790`, `:2878`, `:2945`), 38 rows total. |
| `scripts/check-package-tools.ts` | The three new runtime rows in the shipped-source inventory (`:131`, `:136-138`). |
| `knowledge.md` | The "Browser screenshot" section became **"Browser toolset: one-shot captures and live instances"** (`:4486`), with the index line and the top register updated. |
| `docs/runtime-tools.md` | The `activation` table (`:86-96`) gained its `browser` row and the family paragraph. |
| `README.md` | The `harness()` field table gained the `browser` row beside `websearch`/`webfetch` (`:2079`). |

## 8. Tests

90 cases across five new files. Every offline file drives the registry through the `launch`
seam with a hand-written handle — no browser, no network, no DNS — and the model-facing
sentences are re-typed verbatim with literal expected values (they are prose the model acts on,
not an API). Each file's header states the ownership split, and §8 repeats it so the next pass
does not have to re-derive it:

- **`src/engine/tools/browser/instances.test.ts`** (39) — the registry itself: which id is
  minted, the cap (including a launch still in flight and a launch that resolves AFTER
  `dispose`), the gate CALL every `start`/`navigate` passes, dispatch, `list`, `kill`,
  disconnect eviction, `dispose`, the process-wide `closeBrowserInstances()`, and the REAL §7
  ladder running over a fake handle's bytes — a state a real Chromium cannot be made to produce
  on schedule (a close that rejects, a browser that dies mid-call).
- **`src/engine/tools/browser/instance-tools.test.ts`** (24) — the three tool doors and the
  toolset: which arguments each action accepts with the one-sentence refusal for each mistake,
  the result shapes the model reads (NOT the registry's internal values), what each tool passes
  DOWN to the registry including the defaults it fills in — the handle's call log is the evidence
  that `button: 'left'` is a tool decision and not a browser one — and that all four doors share
  ONE id space, through both the direct door and `resolveToolParameters`.
- **`src/engine/tools/browser/screenshot-live.test.ts`** (12) — `screenshot` with `browserId`:
  the schema branch (a validating door refuses `browserId` + `url` exactly as it refuses
  `url` + `html`), the body's render-mode refusals against the arguments that DO apply, and the
  media tail compared **byte-for-byte** against a one-shot capture of the same geometry through
  the same toolset — same `clampTarget`, same ladder, same `attachmentFor` names, same
  `toolMedia('', attachments)` — plus the negative: a `browserId` call never touches the
  `capture` seam.
- **`src/engine/harness.instances.test.ts`** (9) — four rows share ONE `browser` activation and
  are bound BY NAME (each row's own schema and description is asserted, not merely "four rows
  appeared"); the rows close over one registry, proven by the fake handle's ledger (the id
  `browser start` minted is the object `userClick` and `screenshot` reach); and
  `harness.dispose()` kills live instances — the close is POLLED, not awaited, because
  `emitDispose` is synchronous by contract.
- **`src/engine/tools/browser/instances.smoke.test.ts`** (6) — the four things only a real
  Chromium can answer, skipped when Playwright or a browser is unavailable: one id surviving the
  whole ladder (start → navigate → `userType` → `userClick` → `screenshot` → kill) with the
  page's own url and title changing exactly when the interaction should have changed them; the
  viewport `start` opened being the pixels `screenshot browserId` answers, read out of the PNG's
  IHDR; the §5 posture refusing a loopback page BEFORE a Chromium is paid for, on both the start
  and the navigate leg, leaking no process; and a browser that goes away on its own being evicted
  by Playwright's real `disconnected` event, polled at the OS level rather than stubbed.

Added by the independent-review pass and the capability-probe amendment that followed it (so the
split stays in one place):

- **`src/engine/tools/browser/launcher.test.ts`** (8) — the REAL launcher
  (`createPlaywrightInstanceLauncher`) against a hand-written `playwright` module, the only place
  two findings can be pinned offline: the abandoned call of an aborted verb must not take the
  process down (`raceAbort`'s loser, asserted against a `process.on('unhandledRejection')`
  listener that must observe NOTHING), and the gate's news that a call resolved anyway — a refused
  SUBRESOURCE of a committed navigation, and a click whose triggered navigation was refused, both
  read back through the handle's per-op `blockedNavigation()`, cleared by the next call. Plus the
  two error sentences: a launch Chromium refuses is wrapped in the install message WITH the
  browser's reason inside it, and an injected loader's rejection passes through unwrapped (the
  bare message belongs to the default loader).
- **`src/server/harnesses/browser.test.ts`** (12, +1 here) — the four POSTURE arms of
  `browserAvailabilityFor` (pending / reachable / dead endpoint / no-endpoint-unverified), the rule
  that the module leg outranks the posture, the pin that a local posture starts NO socket, and the
  re-pinned `available` rows: what used to be a bare `{ state: 'available' }` on all four doors is
  now `available` plus the sentence that says what was and was not checked.
- **`src/server/harnesses/playwright-probe.test.ts`** (9) — the startup capability probe of §12,
  against real loopback servers rather than mocks: the exact path it asks (`/json/version`), the
  four endpoint spellings that mean one DevTools origin, any HTTP status counting as reachable,
  `TypeError (ECONNREFUSED)` / `TimeoutError` / `malformed-endpoint` as the three refusal details,
  and the cache contract the synchronous catalogue read depends on (one probe per endpoint while
  one is in flight, a settled verdict readable without starting a socket, and the reset seam).

## 9. Acceptance criteria

1. `harness({ browser: true })` registers FOUR tools; `harness({})` registers none.
2. `browser { action: 'start' }` returns an id matching `^browser-[0-9]+$`; `list` reports it;
   `kill` closes it; `killAll` closes the rest; a fifth `start` is refused with a sentence that
   names `kill`/`killAll`.
3. `userClick` and `userType` act on the same id, and each reports the url and title AFTER the
   action; `screenshot` with `browserId` photographs that page and commits an empty-content tool
   message with the image attachment, exactly as a one-shot capture does.
4. A render-mode argument beside `browserId` (`baseUrl`, `viewport`, `waitUntil`, `colorScheme`)
   is refused; `fullPage`/`waitForSelector`/`delayMs`/`timeoutMs`/`maxBytes` still apply.
5. Loopback and private targets are refused for the page and for every subresource, in BOTH
   postures, with the `allowedHosts` escape hatch; the same resolver serves both.
6. No Chromium owned by this harness survives `harness.dispose()`, and no Chromium owned by a
   lane worker survives its exit (`dispose` frame awaited before `process.exit(0)`).
7. A restored session does not resurrect an instance: the old id answers with the naming refusal
   and a `start` mints a new one.
8. A missing `playwright` install or Chromium binary fails the first CALL with the
   install-command sentence, in both postures — never at construction.
9. `yarn typecheck`, `yarn tools:manifest:check`,
   `yarn vite-node scripts/check-package-tools.ts`, and the focused suites pass.

### 9.5 Known limits, recorded rather than papered over

- **`sessionBound: true` is a declaration, not a REST gate.** The 403 at `src/server/api.ts:2911-2915`
  reads `sessionBound` off a `CatalogueEntry`; browser rows are filtered out of the core-entry set
  (`src/server/harnesses/core.ts:100-104`, which hard-codes the flag for the runtime rows it does
  build at `:126`), and `entryOf` (`src/server/harnesses/index.ts:240-248`) copies metadata only —
  the identical situation `knowledge.md:4387-4396` documents for `download`. The flag stops the
  rows claiming a session-less callability they do not have; it changes no REST behaviour yet.
- **A frozen card comes back "enabled but relaxed".** The durable harness-card record states only
  which environment rows EXIST, so a card that booted with `browser: { allowedHosts: [...] }`
  restores on Chromium defaults — the posture object was never part of the record schema
  (`src/server/harnesses/registry.ts:1369-1389`). Widening the schema is a contract change.
- **A browser that dies on its own is detected through `disconnected`, not through a health
  probe**; between the death and the event, an op on the handle fails on the wire.
- **The endpoint probe's verdict is a build-time snapshot.** `createToolCatalogue()` builds the
  rows synchronously, and BOTH shipped wirings build them once per process
  (`src/server/cli/serve.ts:83`, and `src/server/api.ts:1090` as a default parameter) and pass no
  browser rows at all today, so an `endpoint` row's availability is the reachability answer from
  the moment it was built: the first read after boot carries the pending hint, and a row built
  while the endpoint was down keeps its `ECONNREFUSED` hint until the rows are rebuilt. The
  `BROWSER_ENDPOINT_VERDICT_TTL_MS` expiry is real, and it serves a host that rebuilds its rows per
  read; it is not a promise that a row this server already built will change its mind
  (`src/server/harnesses/playwright-probe.ts:110-120`).
- **`blockedNavigation` is best-effort on `userClick`/`userType`.** The gate's refusal is recorded
  when the refused REQUEST arrives, and the page schedules that arrival, so it can land after the
  verb has already resolved — the clause then rides the NEXT call's result instead. The
  `start`/`navigate` leg is deterministic, because `waitUntil: 'load'` settles only after every
  request that navigation started has been judged (`src/engine/tools/browser/playwright.ts:1991-2002`).

## 10. Decisions recorded

- **Session-owned instances, not a pool.** A pool entry is keyed by launch posture, capped by
  concurrency and idle-closed; an instance is named by an agent and must survive being unused.
  One browser per instance is the only posture in which `kill` means what the model thinks it
  means.
- **No idle timer.** The set is bounded by `maxInstances`, and losing a logged-in page to a timer
  is a worse failure than holding up to four Chromium processes.
- **The cap is 4.** Four Chromium-scale processes is what one session can hold while the machine
  still has room for the pool and a second session (`instances.ts:72-76`).
- **`sessionBound: true` on the three instance rows, `false` on `screenshot`.** The ids resolve
  only inside the harness that minted them, and there is no standalone body a session-less call
  could run; `screenshot` is the deliberate contrast because the server catalogue has a real
  one-shot implementation for it.
- **The refusal sentence is part of the contract.** Every cap, every dead id, every misplaced
  argument names the tool, the argument and the fix — the model acts on that sentence next turn,
  so a generic `invalid_input` would be a wasted call.
- **`launch` is the test seam, mirroring `capture`.** The whole lifecycle is pinned offline, and
  the smoke file owns the one leg that needs a real process.
- **`closeBrowserInstances()` and `closeScreenshotBrowsers()` stay two doors.** Different owners,
  different lifetimes; the lane worker awaits both.
- **`screenshot` keeps ONE name** even though it now has four sources. Splitting "photograph a
  URL" from "photograph an instance" would ask the model to choose between two tools that answer
  the same question.

## 11. Verification record

Implementation pass, 2026-11-29, `packages/underload/harness`:

| Check | Result |
|---|---|
| `yarn vitest run` | **287 files / 5,497 tests, 0 failed, 0 pending** |
| `yarn typecheck` (`tools:manifest:check` + `plugins:manifest:check` + `tsc --noEmit`) | clean |
| `yarn tools:manifest:check` | current — 38 descriptors, four browser rows (`:2613`, `:2790`, `:2878`, `:2945`) |
| `yarn vite-node scripts/check-package-tools.ts` | `package tools: 21 check(s) OK` |
| New tests | 90 cases in 5 files (§8) |

Docs pass, 2026-11-29 (`knowledge.md`, `docs/runtime-tools.md`, `README.md`, this file,
`docs/tasks/README.md`): `yarn typecheck` exit 0, and `yarn vite-node scripts/check-package-tools.ts`
still reports 21 checks OK. No `.ts` byte was touched by the docs pass, and the full suite was not
re-run by it.

**Citation sweep — closed by the follow-up pass (2026-11-29).** Every anchor the note above
declared stale has now been checked against the tree and corrected, because a stale line number in
a comment about a SECURITY gate is worse than no comment:

| Claim | Was cited | Is |
|---|---|---|
| `entryOf`, the copier that carries no `sessionBound` | `harnesses/index.ts:195`, `:225-234` | `src/server/harnesses/index.ts:240-248` |
| the place the four browser rows enter the catalogue | `harnesses/index.ts:301-308` | `src/server/harnesses/index.ts:316-323` (the `for (const entry of browser.entries)` loop) |
| the core rows' `sessionBound` + `availability` pair | `harnesses/core.ts:87` | `src/server/harnesses/core.ts:126-127` |
| the lazy engine and its non-literal specifier | `playwright.ts:136` | `src/engine/tools/browser/playwright.ts:341`, specifier const `:332`, `await import` `:347` |
| the session-scope 403 | `api.ts:2572-2574` | `src/server/api.ts:2911-2915` |
| the unconfigured-tool `200 { ok: false }` carrying the catalogue hint | `api.ts:2587-2589` | `src/server/api.ts:2926-2928` |
| the lane's runtime-method classification | `workers/lane-worker.ts:614` (a 49-line file) | `src/server/workers/lane-worker-loop.ts:552-560`, with `LOCAL_RUNTIME_METHODS` at `src/server/workers/capability.ts:475-486` |
| `createBrowserToolset`, the one toolset that owns all four doors | `browser/index.ts:1643-1661` | `src/engine/tools/browser/index.ts:1674` |
| `createBrowserTool` / `createUserClickTool` / `createUserTypeTool` | `:1302` / `:1471` / `:1574` | `:1319` / `:1502` / `:1605` |
| the toolset's `dispose` (one teardown for the four doors) | `:1659` | `:1699` |
| `createPlaywrightInstanceLauncher` | `playwright.ts:1916` | `src/engine/tools/browser/playwright.ts:1939` |
| `createBrowserInstanceRegistry` | `instances.ts:229` | `src/engine/tools/browser/instances.ts:264` |
| the per-harness toolset build, its disposer push, the `browserOperations` record, and the `webOperations` chain that registers the four closures | `harness.ts:7271`, `:7273`, `:7279-7282`, `:7297-7300` | `src/engine/harness.ts:7274`, `:7276`, `:7278-7282`, `:7300-7303` |
| the `harnessDisposers` list `dispose()` unwinds | `harness.ts:2346-2394` | `src/engine/harness.ts:2363-2391` |
| the `userClick` / `userType` runtime dispatches | `harness.ts:4906` / `:4917` | `src/engine/harness.ts:4909` / `:4920` |
| `browser.tool.ts`'s `sessionBound` declaration and its reasoning block | `:108`, `92-108` | `:113`, `92-113` |
| the instance route gate's install and the first navigation it must precede | `playwright.ts:2021-2042`, first nav `:2068` | `:2057` (gate), `:2066-2078` (install on the CONTEXT), `:2122` (first `goto`) |
| `start`/`navigate` gating the target through `gatePageUrl` | `instances.ts:333-346` | `src/engine/tools/browser/instances.ts:376-384`, `:455` |
| the toolset `resolver` option (R6 / F5's one-resolver rule) | `index.ts:1622-1625` | `src/engine/tools/browser/index.ts:1653-1656`, default `:1685` |
| the schema's four-source `oneOf` and the body's count re-check | `index.ts:415-424`, `:677-700` | `:415-420`, `:693-708` |
| the render-mode-beside-`browserId` refusals and the live capture route | `:743-772`, `captureLiveInstance` `:618-658` | `:749-772`, `:625-665` |
| the `download` row's "declared, not gated" note this file points at | `knowledge.md:8484-8500` | `knowledge.md:4387-4396` |
| the map that keys a row's CALLABLE tool (why the gate removes nothing) | `harnesses/index.ts:312` | `src/server/harnesses/index.ts:327` |

Corrected in `knowledge.md`, `README.md`, `docs/runtime-tools.md`, `docs/tasks/README.md`, this
file, `src/server/harnesses/browser.ts`, `src/server/harnesses/browser.test.ts`,
`src/engine/tools/runtime/browser.tool.ts`, `src/engine/tools/runtime/userType.tool.ts`,
`src/engine/tools/webdownload/download.tool.ts` and `src/engine/core/tool-discovery.test.ts`.
The RULE the anchors serve did not move: the
browser rows are the only entries their own builder pushes as literals, so `sessionBound` is
decided in `createBrowserCatalogueRows` and copying helpers cannot undo it.

## 12. Amendment (2026-11-29): the startup capability probe answers per launch posture

**What was wrong.** The Tools tab and `GET /api/v1/tools` decided the whole browser family from
ONE question — can `playwright` be resolved (`src/server/harnesses/playwright-probe.ts:54`) — and
answered `available` with nothing else checked. That was fine while the family had one launch
posture. With `browser: { endpoint }` (share an already-running Chromium over CDP) there is a
second question the module resolve cannot settle: **is that Chromium answering?** A deployment
whose endpoint was down at boot advertised a callable capability, and the operator found out from
the first tool call — the same dishonest row §5 of the screenshot spec forbids. The probe also
never spawned a browser, which is the property that makes the endpoint posture work at all; the
fix had to keep that.

**What it does now.** `browserAvailabilityFor(enabled, configuration)`
(`src/server/harnesses/browser.ts:274-317`) reads the LAUNCH POSTURE as well as the opt-in, and the
row's hint carries the verdict:

| Posture | Probe | Row |
|---|---|---|
| opted in, no module | `createRequire().resolve('playwright')` (sync) | `unconfigured` + install hint |
| opted in, `endpoint` set | `GET /json/version` on that port — the same question `connectOverCDP` asks | no verdict yet → `available` + pending hint (and THIS read starts the probe); answering (any HTTP status) → clean `available`; refused/hung → `available` + a hint naming the endpoint and the socket error |
| opted in, no `endpoint` (local launch) | nothing — no browser is started | `available` + `BROWSER_LOCAL_UNVERIFIED_HINT`, which says startup launched nothing and names `yarn playwright install chromium` |

The endpoint probe lives in `src/server/harnesses/playwright-probe.ts:68-285`: `ws://`, `wss://`,
`http(s)://` and bare `host:port` are normalised to one DevTools origin (`cdpOriginOf` `:164-184`)
and the websocket path is dropped; the budget is 2 000 ms (`:125`); a settled verdict is cached per
endpoint for 30 s (`:130`) and deduplicated while in flight (`endpointProbes` `:156`, and a second
probe starts only while `endpointProbeCurrent` `:249-255` says the cached answer is no longer
current), so N harnesses pointing at one Chromium cost one socket per TTL. The catalogue is
synchronous, so the probe is fire-and-forget: the first read starts it and reports the gap, later
reads carry the answer, and nothing ever awaits a socket. **The consequence of that, stated
plainly: in the shipped wirings this verdict is a build-time snapshot.** Both launchers call
`createToolCatalogue()` once per process (`src/server/cli/serve.ts:83`, and `src/server/api.ts:1090`
as a default parameter) and neither passes browser rows at all, so the row an operator reads carries
whatever the probe state was AT THE BUILD — the first build after boot says "unverified", a build
made while the endpoint was down keeps its `ECONNREFUSED` hint, and neither changes until the rows
are rebuilt. The TTL refresh is real; it serves a host that rebuilds its rows per read, and a row
this server has already printed is not updated by it. That is the trade a synchronous catalogue
makes, and the hint the operator reads now says so. `clearBrowserEndpointVerdicts` (`:282-285`) is
the reset seam the tests use.

**Decisions taken, and why.**
- **Reachability, never a launch.** A launch would (a) spend a real Chromium per boot for a
  verdict that goes stale with the image, (b) say nothing about the endpoint posture — where
  `endpoint` deliberately WINS over `executablePath` (`src/engine/types/index.ts:3959`) so a
  shared browser is not duplicated, and a probe that launches leaks exactly that process — and
  (c) run the TOOL inside a capability probe, which no other environment row does (`search` costs
  a key check, `fetch` costs nothing). This was the user's call when the options were put to
  them: probe the module, probe endpoint reachability when an endpoint is configured, and report
  the local-binary case as UNVERIFIED rather than as `available`.
- **A dead endpoint keeps its callable tools.** The verdict is a snapshot; dropping the rows would
  need a restart to restore a browser that came up on its own, and the whole point of the posture
  is not to restart. The hint therefore never says "restart".
- **The module leg still outranks the posture.** With no `playwright` to load, a reachable
  endpoint is not a dependency: the operator needs the install sentence.
- **The residual, stated rather than papered over:** the probe gates the catalogue ROW. A live
  harness with `toolbox.browser: true` (`src/server/harnesses/toolbox.ts:923`) registers the four
  doors on the opt-in alone, so on a host without the module a model can still reach a door and
  gets the install sentence at call time — the posture §5 of the screenshot spec chose.

**Coverage: which tools have a startup verdict at all.** The set the server declares as
environment-backed is exactly `CORE_ENVIRONMENT_TOOL_NAMES`
(`src/server/harnesses/toolbox.ts:274-278`) — `search`, `fetch`, and the four browser doors — and
that is the set whose existence depends on something outside the process. After this amendment
every one of them is answered at startup: `search` by the provider-key resolution
(`src/server/harnesses/websearch.ts`), `fetch` by the keyless-native rule
(`src/server/harnesses/webfetch.ts`, so it is `available` without a probe), and the browser family
per posture as above. The rest of the catalogue has nothing outside the process to ask about: the
harness-owned core rows state `available` plus the session hint (`src/server/harnesses/core.ts:127`
— a statement about WHO may call them, not about what is installed), and a package preset carries
no `availability` field at all (`entryOf` in `src/server/harnesses/index.ts:240-249` copies
metadata, never an environment verdict). That asymmetry is the design, and it is the honest answer to "is
every tool probed at startup": the environment-backed set is fully answered, and everything else
is either scope-limited or dependency-free.

**Verification.**

**The measured before/after.** `Temp/t7-fixes/probe-capability.ts` drives the production row
builder against real loopback listeners (`yarn vite-node Temp/t7-fixes/probe-capability.ts`,
output in `Temp/t7-fixes/probe-capability.log`):

| Case | Row an operator reads |
|---|---|
| `browser: true`, no endpoint | `available` + "…startup does not launch a browser to confirm one can start…" — where before this pass the row was the bare `{ state: 'available' }` with nothing behind it |
| `browser: { endpoint }`, first read | `available` + "the reachability probe for `http://127.0.0.1:38557` has not answered yet" |
| same, after the probe settles against a live DevTools server | `available`, no hint — and the server logged exactly one request, `/json/version` |
| same, port bound and released (nothing listening) | `available` + "…the Chromium at `http://127.0.0.1:42713` is not answering (TypeError (ECONNREFUSED))… start that browser or point `browser: { endpoint }` at the DevTools port that is answering", and all four tools still callable |

The "before" column is not inference: the tests that pinned the old contract
(`src/server/harnesses/browser.test.ts`, three assertions over four doors) failed with exactly
`- Expected { "hint": … }` / `+ { state: 'available' }` when the change landed, which is the
shape the Tools tab used to print.

Battery, this pass, `packages/underload/harness`, run after the last production edit:

| Check | Result |
|---|---|
| `yarn vitest run` (whole package) | **289 files / 5,518 tests, 0 failed, 0 skipped** (log `Temp/t7-fixes/t7-final5-suite.log`, re-run after the last `.ts` byte of this pass; `t7-final4-suite.log` is the same numbers one edit earlier) — 9 browser files (207 tests) including BOTH real-Chromium smoke suites ran rather than skipped |
| `yarn typecheck` (`tools:manifest:check` + `plugins:manifest:check` + `tsc --noEmit`) | clean; manifests current (38 descriptors, 3 plugins) |
| `yarn test:contract` | 1 file / 7 tests, 0 failed |
| `yarn test:package:tools` (`vite-node scripts/check-package-tools.ts`) | `package tools: 21 check(s) OK` |
| `yarn vitest run src/server/harnesses` | 13 files / 235 tests, 0 failed |
| `yarn vitest run src/engine/tools/browser` | 9 files / 207 tests, 0 failed |
| `yarn vitest run src/server/harnesses/playwright-probe.test.ts` | 9 passed |
| `yarn vitest run src/engine/tools/browser/launcher.test.ts` | 8 passed — **was 6 failing** when this pass started (the file had been left mid-edit: a renamed fake option, a `localhost`-vs-`127.0.0.1` allowlist, and `AbortSignal.abort()` which is not a function) |
| `yarn vitest run src/engine/tools/browser/{instances.smoke,playwright.smoke,screenshot-live}.test.ts` | 3 files / 29 tests passed against a **real Chromium** — nothing skipped, so the F2 refusal-reporting pin and the §5 posture pins are live-verified, not faked |
| `Temp/t7-fixes/probe-capability.ts` (`yarn vite-node`) | the four posture arms, printed above |
| `Temp/t7-fixes/anchor-verify.sh` + `anchor-verify2.sh` (`bash`) | **52 anchors pass** — each corrected `file:line` in the table below prints the construct it names |
| the citation sweeps below, re-verified | `yarn typecheck` clean (comment-only edits, but they landed in six `.ts` files: `src/server/harnesses/browser.ts`, `src/server/harnesses/browser.test.ts`, `src/engine/tools/runtime/browser.tool.ts`, `src/engine/tools/runtime/userType.tool.ts`, `src/engine/tools/webdownload/download.tool.ts`, `src/engine/core/tool-discovery.test.ts`), `yarn test:package:tools` 21 checks OK, and the whole-package suite re-run after them: **289 files / 5,518 tests, 0 failed** |

**Two full-suite runs before that one were NOT evidence, and are recorded so nobody re-reads them
as regressions:** running this package's suite while a second heavy suite is live on the same
machine produced 134 and 138 failures spread over ~60 unrelated files, all of them
`Error: Test timed out in 15000ms` rather than assertion mismatches. A third run gave 3 timeouts
(`harness.plugin.test.ts:1569`, `restore-enabled-tool-prune.test.ts:384`,
`registry.test.ts:1765`), and those three files pass 116/116 when run alone. The clean
isolated run above is the authoritative one. Nothing in that pattern touches the browser family.

