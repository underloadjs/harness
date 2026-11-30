# Runtime tools

> **Status:** Integration documentation for the self-modifying tool runtime.
> The source implementation and package check are present, but this document
> does not assert a passing production verification run. The release gate
> `npm run test:package:tools` must pass after a successful build.
> **Source of truth:** this document plus `knowledge.md` and `README.md` in this
> package, pinned by `src/harness.self-modifying.test.ts` and the production gate
> `scripts/check-package-tools.ts`. The original requirements brief
> (`tasks/task-harness-self-modifying-tools.md`, sections 1–8 and 10) was retired
> from the tree once the gate went green; it remains readable in git history.

---

## Scope

A running Node harness can compile, register, replace, and retest its own tools
without rebuilding the package or restarting the process. The editable source
ships beside the generated build, so an agent can inspect and edit the same files
the runtime compiles.

This feature is intentionally a production self-modification surface. It is not
a sandbox, a type checker, or a browser feature. See **Platform and limits**
before relying on it.

## Platform and limits

- **Runtime:** Node.js `>=18` (the package `engines` range) supports source
  compilation. The harness exposes an explicit supports flag to the source
  runtime: it is true on Node and false in the browser build. A missing Node
  source therefore fails loudly instead of falling back to a stale definition.
  `toolRegistry` source registration and `toolSource`/`toolSources` are
  unavailable in the browser and return an actionable error; the browser alias
  keeps harness construction on descriptor metadata plus the GENERATED lazy loader
  (one `import()` per entry), so it registers the same declaration shape without
  compiling source and never fabricates browser source records.
- **Compiler:** synchronous TypeScript transpilation only
  (`ts.transpileModule`), not semantic type checking. Syntax is checked; type
  errors that TypeScript would report in a project build are not. Before loading,
  the compiler walks the TypeScript AST statically: static imports/exports and
  literal `import()`/`require()` calls are resolved recursively. Non-literal
  `import()`/`require()` calls are rejected.
- **Evaluation:** captured source bytes override the current disk contents for
  that revision. Each registration evaluates a fresh CommonJS module graph with
  no shared ESM module cache; importing a new revision really evaluates new code.
  Changing only the file on disk is not what invalidates a cache.
- **External dependencies:** `node:` built-ins and bare package imports resolve
  through Node's CommonJS resolution from the package root. External packages
  that are ESM-only cannot be loaded by this synchronous path and are not
  supported.
- **Source side effects:** loading a candidate evaluates its top-level code.
  Compilation/loading is not side-effect-free, and failed registration cannot
  roll back arbitrary side effects from candidate code. The failed-registration
  guarantee covers registry publication only.
- **Authority:** loaded code runs with the process's permissions. There is no
  per-tool isolation or security boundary. Sandboxing is separate work.

## Baseline registration (metadata first)

`harness({})` holds **no hand-written registration inventory**. Construction
scans the package's `tools/**/*.tool.ts` entries and reads each entry's exported
`metadata` and `registration` literals through the TypeScript AST
(`core/tool-discovery.ts`). No `.tool.ts` module is imported or evaluated to build
that list, so a metadata-only entry (or one whose imports would fail) is still
discoverable — the failure only matters when the body is loaded for execution.

Each discovered row carries `{ name, metadata, sourcePath, label, origin,
group, activation, mode?, order, pendingOnly?, control?,
answerExtraction?, sessionBound?, listed?, alwaysDeclared? }` — exactly
`ToolRegistration` plus the resolved row, `src/core/tool-metadata.ts:95-151`. NO field carries
authority: the rank model REMOVED `primaryOnly` from both types, so a descriptor can no longer
name the agent allowed to use it (see the policy-flag paragraph below). `mode` is the
resolved DEFAULT turn policy — WHEN a completion may re-enter the model — bound to
the published DEFINITION rather than the wire name, and ABSENT when the
entry declared none so a consumer can tell "defaulted" (the runtime applies
`DEFAULT_TOOL_MODE`, `'sync'`) from "stated". Since 2026-11-27 that is the WHOLE truth
about the row and not the whole truth about a call: the row states the policy a call
DEFAULTS to, and every call may override it with the reserved `async` argument
(`src/engine/core/tool.ts:129`), which lives on the model-facing declaration copy, not on
this row — `mode` is a per-call DEFAULT, never a per-call verdict; `alwaysDeclared` is a
DECLARATION classification (membership in the always-declared core
projection from `coreToolMetadata()`), not a registration condition. One
loop in `src/harness.ts` registers every row whose `activation` the current
configuration satisfies, in `order` (scan order):

| `activation` | registered when |
| --- | --- |
| `always` | every harness |
| `creation` | `toolCreation !== false` |
| `delegation` | the RESOLVED rank map spans two or more DISTINCT letters, i.e. some agent holds a strictly-lower-ranked peer (`rosterHasDelegation`, `src/harness.ts:1579`, honoured at `:1712`) — one letter anywhere means nowhere to delegate, so the tool would only ever answer with a rank refusal |
| `interaction` | `interaction` is configured |
| `forks` | `forks.enabled` |
| `threads` | the session opens its first independent thread |
| `websearch` | `websearch` is configured AND a provider key resolved (`createWebSearchTool` returned a tool) |
| `webfetch` | `webfetch` is configured (the factory always returns a tool: the `native` provider needs no key) |
| `browser` | `configuration.browser` is set to anything other than `false`. ONE `createBrowserToolset()` per harness (`src/engine/harness.ts:7359`) registers FOUR rows over one instance registry — `screenshot` 255, `browser` 256, `userClick` 257, `userType` 258 — and, like the web rows, a host-registered tool of the same wire name wins and the configured operation replaces the entry's description, tags, schema and visibility at registration. Chromium is NOT probed at registration: a missing module or binary fails the first CALL with the install-command sentence, which is the honest posture for a deployment dependency |
| `canvas` | `configuration.canvas` is `true` or a configuration object. `false`, an absent field, and anything outside the two shapes the field takes (`HarnessConfiguration.canvas` is `boolean | CanvasToolConfiguration`, `src/engine/types/index.ts:6329`) all register NOTHING: there is no third posture to document — `'auto'` is not a canvas value anywhere in the shipped surface (the server's own toolbox posture for the family is a plain boolean, `src/server/workers/protocol.ts:180`) — and the registration test is POSITIVE (`src/engine/harness.ts:7420-7425` lists the two enabled shapes), so a fourth spelling of "off" cannot silently open three rows. ONE `createCanvasToolset()` per harness (`:7437`) registers THREE rows over one canvas instance registry and one `SurfaceRouter` — `canvas` 259, `userDraw` 260, `userView` 261 — with the same host-tool-wins and configured-metadata replacement as the web and browser rows. All three declare `sessionBound: true`: a `canvas-N` id resolves only inside the harness that minted it. Chromium is NOT probed at registration, and two of the three rows never need it — `canvas` and `userDraw` move a vector scene, and only `userView` lazy-loads the optional Playwright engine at the first render (`src/engine/tools/canvas/render.ts:193`), failing the CALL with the install sentence |

For both web rows a host-registered tool of the same wire name wins, and the
provider surface (description, tags, and the per-harness `provider` enum)
replaces the entry's generic literal at registration — credentials and the
configured provider list never enter editable source. The `download` entry needs
neither credential nor per-tool configuration, but it does need a DESTINATION: it
is a `preset`-group row with
`activation: always`, `sessionBound: true` (F7 — its bytes are saved in the
harness session's own downloads folder, so a call with no session has nowhere to
write them) and `visibility: searchable`, so every harness registers it and
opens it through `toolRequest` (order 235, between `gitDiff` 230 and `search` 240) —
or finds it already open in a harness built with `enableAllTools`, which is what the
server does for a session it creates (`src/server/sessions.ts`) and for one it resets.
The two web rows are the opposite: `search.tool.ts` and `fetch.tool.ts` are
`visibility: core` (R9-R11), so a harness that REGISTERED them declares them on every
request - the gate is activation, never a discovery round. The server mirrors that
pair with one catalogue module per name (`src/server/harnesses/websearch.ts` and
`webfetch.ts`), and `describeHarness` advertises each environment name only when that
catalogue carries an executable definition for it.
The `browser` activation is the family case of that same rule, and the only activation that
registers FOUR rows: `screenshot.tool.ts`, `browser.tool.ts`, `userClick.tool.ts` and
`userType.tool.ts` at orders 255-258 — neighbours in the catalogue because they are one
capability ordered by cost (open the window, photograph it, click it, type in it). All four are
`visibility: searchable`: a Chromium call costs seconds, so the family is reached through
`toolRequest` (or a session's `enableAllTools` seed), never declared on every request. The state
they share belongs to ONE `createBrowserToolset()` closure: one instance registry
(`src/engine/tools/browser/instances.ts:264`) mints every `browser-N` id, caps a harness at four
live instances (`:76`), and is released by a per-harness disposer pushed beside the registration
(`src/engine/harness.ts:7361`) — an instance has no idle timer, so nothing else in this package
would ever close one. The rows split on `sessionBound`: `screenshot` declares `false` (a one-shot
render with a real server-catalogue implementation, so a session-less call has something to run)
and the three instance rows declare `true` (their ids resolve only inside the harness that minted
them, and there is no standalone body for a session-less call). What that flag does NOT do yet is
gate the global route — the scope is recorded in `docs/tasks/2026-11-29-browser-tool.md` §9.5 and
in the `download` note in `knowledge.md`, which is in the same position.
The `canvas` activation (2026-11-30 canvas-tool spec §10.1) is the same family rule applied to a
cheaper resource, and the activation that registers THREE rows: `canvas.tool.ts`,
`userDraw.tool.ts`, `userView.tool.ts` at orders **259-261** — immediately after the browser four,
because the two families read as one list (open a surface, change it, look at it). All three are
`visibility: searchable`, `mode: sync` and `sessionBound: true`; unlike `screenshot`, this family has
no session-independent member, since every one of them addresses a `canvas-N` id in the harness that
minted it. The state they share belongs to ONE `createCanvasToolset()` closure
(`src/engine/harness.ts:7435`): one canvas instance registry (`src/engine/tools/canvas/instances.ts:417`)
mints every `canvas-N` id, caps a harness at eight live scenes (`:90`), serializes every
`clear`/`draw`/`render` onto that canvas' own queue, and is released by a per-harness disposer pushed
AFTER the browser one and labelled `canvas-instances` (`src/engine/harness.ts:7440`) — disposers run
in reverse registration order (`:2387`), so a canvas rasterizer sharing the browser engine is torn
down before the browsers are. What this activation does NOT do is load Chromium to decide anything:
`canvas` and `userDraw` never touch the engine, and the only path to Playwright is a non-literal
`import()` inside the default renderer at the first `userView` (`src/engine/tools/canvas/render.ts:193`).
Both families register their registry on ONE per-harness `SurfaceRouter` at their own construction
site (`src/engine/harness.ts:7363` and `:7442`), which is what turns a `canvas-1` id handed to
`userClick` into a capability refusal naming `userDraw` rather than an unknown-id miss; the router
itself owns no lifecycle and disposes nothing (`src/engine/tools/surface/router.ts`).
The `knowledge` row (`src/tools/runtime/knowledge.tool.ts`) is the runtime-group
counterpart of the `download` sentence: `group: runtime`, `activation: always`, `order: 95`
(after the five per-session stores at 55-90 and before `agentManage` 100 — registration order
only, which is also the reading order an operator sees when listing `/tools`),
`sessionBound: true`, `alwaysDeclared: false` and `listed: true`, with
`visibility: searchable` — so it registers on every harness, is declared only once something
asks for it by name through `toolRequest`, and appears in the host-wide catalogue.
`sessionBound` here describes the CALL, not the data: the base is deployment-scoped and is
never session state, but a tool invocation needs a harness to take the seam from, so a
session-less call on the global route is refused with the pointer to the session route
(`src/server/api.ts:2749-2754`) instead of running against a harness that does not exist. It
needs no closure and no configuration: its state arrives through the `harness.knowledge` seam
on the `ToolContext` (`src/types/index.ts:4935`), passed by reference from the host, which is
why its compiled source keeps `dependencies: []` while still writing a durable base
(`src/tools/runtime/knowledge.tool.ts:953-1004`).
Ownership is an OPTIONAL article field, not a second store: `create` stamps the trusted
`harness.knowledgeOwner` (the canonical preset name `SessionStore.buildHarness` supplies) as
`KnowledgeArticle.harness`, so `DELETE /v1/harness/harnesses/{name}` can later remove all and
only that harness's articles. The base stays deployment-scoped and shared — read visibility is
unchanged, deleting a session still changes nothing, and unowned/legacy articles plus every
other consumer's articles survive a harness delete. A model operation can neither set nor
change the owner, and the cleanup never resets the engine or deletes the knowledge directory.

The policy flags are bound to the published **definition object**, not the wire
name, so replacing a tool publishes an ordinary tool that inherits nothing:
`answerExtraction` (delegation
answer parsing), `control` (`cancel`/`fork`/`action` run dispatch), `pendingOnly`
(declared only while the agent has work in flight). NOTHING in this list gates by
authority any more: `primaryOnly` — the role gate that filtered the DECLARATION and refused
the LAUNCH for one named agent — is deleted from `ToolRegistration` and `DiscoveredTool`
(`src/core/tool-metadata.ts:95-151`) and from the dispatch path. Rank behaviour is two
RUNTIME projections over the same registered row, not a descriptor field: `delegate` is
withheld from a caller with no strictly-lower-ranked target (`rankProjectedDefinitions`,
`src/engine/harness.ts:2052`, and its `activation: 'delegation'` row above), and `toolCreate` is
withheld below the `toolCreation` letter (`creationGatedDefinitions`, `:2058`). Every other
registered tool is declared and callable by EVERY agent, whatever its rank.

The turn policy is the one flag with a SECOND, per-call half that this page's registry view
cannot show. The definition-bound chain (`modeDefinitions` `src/engine/harness.ts:2073` →
`definition.mode` → `DEFAULT_TOOL_MODE`, `effectiveToolMode` `:2082-2083`) decides only what a
call DEFAULTS to; the reserved `async` argument rides on the CALL, is injected into the offered
declaration copy (`:7008`, `:7037`), and is stripped centrally before validation (`:1213` →
`src/engine/core/schema-validation.ts:353`). So no row, descriptor or registry object carries
it, and a consumer reading `registration.mode` — or the plugin-visible `api.tools[name].mode` —
can be right about the default and wrong about the call. One consequence lives on this page
because it is a registry fact rather than a schema one: the lone-`delegate` refinement counts
the async-resolving calls of ONE assistant message, so two `delegate` calls the model writes in
**separate** messages both refine and the children run sequentially — the block under "The one
key the published literal does NOT carry" below states the rule and its boundaries.

`presets: false` filters the `preset` **group** and nothing else; the runtime
(harness-owned) rows stay registered. Configured `toolSources`, `toolFolders`,
`tools`, and plugins keep their historical precedence: they are committed after
the baseline, so an override of a baseline name intentionally wins.

Adding a tool therefore means adding one `*.tool.ts` entry with its `metadata`
and `registration` literals. No registry edit, no static import, and no manual
inventory. `src/tools/descriptors.ts` derives the package catalogue from the SAME
scanner `harness({})` uses (T24), so a cold Node process already lists and loads a
brand-new entry; regenerating the data-only manifest (`yarn tools:manifest`) is
only needed for the BROWSER build, which cannot scan or parse TypeScript.

## Production source model

The published package has ONE root:

```text
<installed-package>/
  src/    the TypeScript source — the runtime entry points AND the editable tool entries
```

There is no generated sibling any more: the manifest resolves every exported subpath
straight into `src/`, so the file a consumer imports is the file this repository edits
(`src/structure.test.ts` pins that, and `scripts/check-package-types.ts` fails the release
if any built artifact — a `.mjs`/`.cjs`/`.js`/`.map` or an emitted `foo.d.ts` twin —
appears in the packed tree).

`sourcePath` values are resolved relative to the installed `src/` root (or may be
absolute). `harness.toolSource(name).sourcePath` therefore reports a package-
relative label such as `tools/runtime/toolRegistry.tool.ts`, and that label names the
same editable file in development and after install. TypeScript is a runtime dependency
of the package because the compiler is needed in production.

The package `files` allow-list includes `src` and excludes tests. The runtime
compiler must remain able to read these editable entries after a production
install; that read is the production model, not a fallback to a generated file.

The opt-in web tools also ship independently as `tools/runtime/search.tool.ts`
and `tools/runtime/fetch.tool.ts`; their editable provider implementations are shipped
too — `tools/websearch/` (`exa.ts`, `tavily.ts`, `linkup.ts`) and
`tools/webfetch/` (`native.ts`, `exa.ts`, `linkup.ts`). The browser family ships the same way:
four zero-import entries (`tools/runtime/screenshot.tool.ts`, `browser.tool.ts`,
`userClick.tool.ts`, `userType.tool.ts`) plus `tools/browser/` (`index.ts`, `playwright.ts`,
`instances.ts`, `fit.ts`, and since the canvas pass `media.ts` — the `encodeBase64`/`extensionFor`/
`attachmentFor` helpers extracted out of `index.ts` so the canvas family attaches images through the
same code instead of a second pipeline), the launch posture, instance registry and SSRF posture all living in
the harness closure instead of in the entry — which is what
`scripts/check-package-tools.ts:131-138` pins when it compiles those four rows and asserts
`dependencies: []`. The canvas family ships the same shape: three zero-import entries
(`tools/runtime/canvas.tool.ts`, `userDraw.tool.ts`, `userView.tool.ts` — listed at `:144-146` so a
missing row is a FAILURE, and compiled by the same opt-in check at `:160-162`) plus
`tools/canvas/` (`index.ts`, `instances.ts`, `svg.ts`, `render.ts`) and `tools/surface/`
(`router.ts`, `index.ts` — `userView` lives with the router because its first act is resolving a
surface, not rendering a canvas). The scene caps, the per-canvas queue and the rasterizer live in the
harness closure behind `harness.runtime.canvas|userDraw|userView`, and `render.ts` is the family's
only link to Playwright, reached through a non-literal `import()` inside the renderer, so a compiled
revision of any of the three entries still loads no browser. The registered entries
delegate provider/credential operations to the harness that owns them; startup
supplies the configured metadata/runtime closure. `download` is different:
`tools/webdownload/download.tool.ts` is a self-contained preset entry with no
harness-owned closure (no credential, and its bounds and MIME tables are inline
literals so a compiled revision keeps `dependencies: []` — that figure counts
captured LOCAL modules, so the entry's `node:fs/promises`/`node:path` imports and
the one dynamic `import('node:dns/promises')` behind a literal specifier do not
change it). A replacement
registered under those names is an ordinary source revision and
does not inherit the original harness's configured provider closure. Module-local
provider state is not migrated between revisions. Credentials remain harness
configuration, never candidate source or source records.

A runtime-group entry reaches its state a third way, and the knowledge entry shows what that
means for a compiled revision. `tools/runtime/knowledge.tool.ts` has no harness closure and no
inline data: the base arrives at call time as `context.harness.knowledge`, which the host passed
by reference, so a source revision of that entry reads and writes the deployment's
`<databaseRoot>/harness/knowledge/` through the store the process already owns
(`src/server/knowledge-file-store.ts`, shipped in the same `src/` tree). The limit that comes
with it is the live-module boundary, not a style choice: a `.tool.ts` resolves `../../core` to
the framework namespace the compiler assembles by hand, and that namespace covers
agent/tool/discovery/creation/result-budget/schema-validation/task/profile/chapter/location/
snapshot/tool-ui/tool-media/tool-text/scheduler/metadata/action/branch/thread — **not**
`core/knowledge` (`src/core/tool-source.ts:463-499`, `:504-523`). A compiled revision therefore
cannot import the engine's bounds or its 24576-byte response cap; it restates them as literals,
and `src/tools/runtime/knowledge.test.ts` pins each literal against the engine's own export
(`:1043` asserts the figure, `:206-210` asserts the source still does NOT import it) so drift
fails a test instead of ageing as prose.

The published `parameters` literal is not decoration: it is what `GET /v1/harness/tools` shows a
model AND the door those arguments pass (`validateSchemaValue`,
`src/engine/core/schema-validation.ts:124`, reached through `resolveToolParameters` `:336`, runs BEFORE
`execute`), and the validator implements only `type`/`enum`/bounds/`items`/`required`/
`additionalProperties:false` — no `if`, `then` or `allOf` (`:124`, `:200`, `:221`). So a
per-verb difference a flat union schema cannot state has to be resolved on the single shared
bound, and `knowledge` resolves it in the direction the model can trust: never wider than the
engine (a bound that admits a call the engine then refuses is a late, confusing refusal), and
where verbs share a property, the smallest bound that is safe for all of them — `limit` is 64
because the `read` window is 64 even though the page verbs would take 100
(`src/core/knowledge.ts:496-507` vs `:467-478`), and the `tag` filter is 16 because the engine
checks it with the same reader as create's `tags` (`:557-569`, from `:1923`). The one place the
schema is deliberately TIGHTER is `expects` (1 entry where the engine parses up to 64), because
one call guards one article and a second token is either a duplicate the engine folds or a
different article it refuses (`:2020-2036`). The rule itself is stated where the schema is
written (`src/tools/runtime/knowledge.tool.ts:153-174`) and pinned digit-by-digit, door included,
in `src/tools/runtime/knowledge.test.ts:342-491`.

**The one key the published literal does NOT carry is the one every model call may send.** The
harness offers each tool an extra optional `async` argument
(`src/engine/core/tool.ts:129`), and it is injected into the model-facing DECLARATION copy only —
`withToolAsyncSwitch` at `src/engine/harness.ts:7008` (ordinary rows) and `:7037` (the pending-only
`toolCancel` row) — never into `definition.parameters`, which is the validation schema and the
catalogue row. So an asymmetry is the contract, and both halves of it are deliberate:
`GET /v1/harness/tools` shows the published literal WITHOUT the key, while the tools array in the
request shows it WITH the key. A consumer comparing the two must not read the difference as a
missing field, and a tool author must not add the key by hand — one that does (`toolOwnsAsyncParameter`,
`src/engine/core/tool.ts:144`) owns it: the harness neither injects, strips, nor honours it as a
mode. The reason the copy exists at all is the single-property rule: `parameters` is ALSO the
schema `resolveToolParameters` unwraps through `toolParameterKey` (`src/engine/core/tool.ts:66`),
so a second property there would hand `execute` a wrapper instead of the value for every one-property
tool. Injection is therefore paired with the strip that is the FIRST statement of
`resolveToolParameters` (`src/engine/core/schema-validation.ts:353`, `stripToolAsyncSwitch`,
`src/engine/core/tool.ts:206`), which every door passes through — the model wire
(`src/engine/harness.ts:1213`), `callTool` (`:17549`), `executeTool` (`:17650`) and the server's
manual tool route (`src/server/api.ts:2937`). Consequences worth
stating: a closed `additionalProperties:false` schema still accepts the call; the key never reaches
`context.parameters` or an implementation; a non-boolean value is refused as `$.async must be a
boolean (true for async, false for sync); received <type>.`; and `call.arguments` in the transcript
KEEPS the key — only the resolved value is stripped, so provider replay stays byte-exact
(`src/engine/types/index.ts:100-123`).

**What the lone-`delegate` refinement does to a registry, in one paragraph a model author can
act on.** The gate counts async-resolving calls **per assistant message**
(`countAsyncResolvedCalls`, `src/engine/harness.ts:2104`, computed once per message at the
launch loop `:15444`), so a model that asks for a child in one message and another child in the
NEXT message gets **no fan-out**: both calls resolve `sync` and the children run strictly one
after the other (measured in this tree 2026-11-27, `Temp/docfinal/probe-sequential.ts`:
`child#0 START @358ms → ANSWER @609ms → child#1 START @612ms → ANSWER @863ms`; a probe figure,
reproduced by no test). Parallel children therefore need BOTH calls in a single
message, or an explicit `"async": true`. Two boundaries of the count, both conservative: a name
the request never advertised contributes 0 — the counter reads the same offered map the launches
resolve through and skips a miss (`:2113`, pinned at
`src/engine/harness.tool-async-switch.test.ts:963`) — and a call that is advertised but later
refused (bad arguments, a withheld name) was already counted, since the count precedes every
launch gate (`:15444`; `launchToolCall` `:11782`, its withheld-name gate `:11898`), so a doomed
sibling suppresses the refinement rather than stranding the `delegate` beside it. And the
refinement is keyed to the BASELINE definition, not the wire name
(`rankProjectedDefinitions.has(definition)`, `:11964`): a host that re-registers `delegate`
with an ordinary tool has opted that session out of the refinement entirely.

## External tool folders and `toolManage`

`toolFolders` accepts an ordered list of absolute or cwd-relative directories. The
harness recursively discovers `*.tool.ts` entries in deterministic order (folder
order, then a byte-wise sort of each folder's relative POSIX paths) and publishes each through the same kernel; a later
folder wins a name collision. An invalid folder or module fails harness
construction with the exact path. Folder modules are trusted code: they load with
the process's permissions and there is no sandbox.

Canonical `*.tool.ts` entry:

```ts
// tools/example.tool.ts
export const metadata = {
    name: 'example',
    description: 'Return a greeting.',
    tags: ['example', 'greeting'],
    parameters: {
        type: 'object',
        properties: { name: { type: 'string' } },
        required: ['name'],
        additionalProperties: false
    }
};

export const execute = ({ parameters }: ToolContext) => `Hello, ${parameters.name}!`;
```

`toolManage` is the model-facing management surface (the host can call
`harness.runtime.manageTool` directly with the same parameters):

- `list` — registry metadata for every live tool;
- `details` — one tool's metadata, cloned `parameters` schema, enabled/state,
  source revision, and any preserved `owningPath`;
- `source` — captured `moduleText`, local dependencies, format, revision, checks;
- `path` — configured folders plus an installed `sourcePath`/preserved
  `owningPath`, or the deterministic `createPath` an unowned name would use, or
  validate an explicit candidate path inside the write fence (never writes);
- `create` / `update` — compile/validate/publish through the shared kernel.
  **Persistent by default:** a pathless `create` requires `name` and writes
  `<name>.tool.ts` in the LAST configured folder (later folders win startup
  collisions); a pathless `update` reuses the tool's captured owning `sourcePath`
  when it is inside a configured root. An explicit `path` inside a configured root
  overrides; the file must end in `.tool.ts`. `persist: "runtime"` is the explicit
  no-disk mode (snapshot-persisted only) and cannot be combined with `path`/`folder`.
  No configured root is a clear error for persistent operations;
- `reload` — re-read a disk-backed revision, or recompile captured bytes.

Traversal, symlink escapes, and implicit outside-folder writes are rejected. A
failed registration rolls the just-written file back to its previous contents (or
removes a newly created file), reports a rollback failure explicitly, and leaves the
prior registry entry untouched. Disk-backed create/update is disk-owned catalogue
state: it does not enter `createdToolRecords` or spend `maxCreatedTools`; restart
re-scans the folder. Path fencing is not a sandbox: the compiler still executes
trusted candidate code with process permissions.

## API

All paths below are properties of the live harness created at startup. Every tool
invocation receives that same object as `context.harness`; it is never a clone,
snapshot, or replacement harness.

### Inspect an installed revision

```ts
const source = harness.toolSource('toolRegistry');
// source: {
//   name, revision, sourcePath?, moduleText?, dependencies,
//   format: 'module' | 'function-body', source?, checks
// }
// undefined means the tool was registered from an already-built definition with no
// source attachment (a bare configured tool or a plugin) and has no editable source
// revision. A configured tool that ALSO carries its bytes — `tools: { name: { tool,
// source: { moduleText | sourcePath } } }` — does have one: the revision the compile
// derived from those bytes, with the definition itself never re-evaluated. Its
// `checks` report what construction actually established for the pair
// (`transpile:syntax`, `contract:tool`, `schema:json`), never `'load:module'`.

const allSources = harness.toolSources(); // every installed source revision
```

`revision` is content-addressed from the captured entry/helper bytes, the
installed metadata and input schema, and the identities of live package
dependencies. `dependencies` records captured local helper modules as
`{ path, text }`; their bytes are what the revision and snapshot retain, not a
promise to re-read the same disk file later. A source entry that imports another
registered tool instead of resolving it through the harness can bake a fixed copy
into its own revision; use `context.callTool`/`harness.callTool` for live
tool-to-tool resolution.

### Compile a candidate without touching the registry

Answering "is this definition valid?" with a harness is expensive and ambiguous:
constructing one builds agents and a transport, and a throw from inside that build is not
the same fact as "the candidate does not transpile". The root export
`compileToolSourceModule(candidate, options?)` is the read-only half of the same kernel —
no harness, no registry, no registration semantics changed:

```ts
import { compileToolSourceModule, supportsToolCompilation } from '@underload/harness';

const compiled = compileToolSourceModule({
    name: 'example',
    description: 'Return a greeting.',
    parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
    moduleText: 'export default { … }'
    // sourcePath: 'tools/example.tool.ts'   // alternative: an editable entry on disk
    // dependencies: [{ path, text }]        // virtual local helpers for moduleText
    // definition                            // an already-built Tool to publish instead
});
// compiled: { name, description, tags, parameters?, visibility,
//             revision, record, checks, definition? }
```

- `revision`/`record` are the SAME content-addressed identity `harness.toolSource()`
  reports for that source, because both sides derive it from the same captured bytes:
  `compileToolSourceModule({ name, moduleText })` and
  `tools: { name: { tool, source: { moduleText } } }` produce the same revision.
- `definition` is callable and registered **nowhere**. The caller may run it, publish it
  into a harness with `registerTool({ definition, … })`, or drop it.
- `evaluate` selects how far the compile goes. `'load'` (default) transpiles, resolves the
  static import graph, and EVALUATES the module to take the definition it exports — so the
  candidate's top-level code runs, with the side-effect cost stated in **Platform and
  limits**. `'syntax'` stops after the transpile (plus the JSON-shape check of a supplied
  `parameters`), which is what an endpoint validating untrusted source wants: the answer
  costs no side effects. `'syntax'` with no supplied `definition` must be given `name`,
  because nothing is evaluated to read it from, and the metadata reported is then the
  candidate's own.
- A supplied `definition` selects the no-load path in EITHER mode: the module is not
  evaluated, the caller's object is what `definition` holds, and the revision still comes
  from the bytes beside it.
- `checks` is the whole claim, and it is mode-honest:
  `['transpile:syntax']` (plus `'schema:json'` for a supplied schema) in `'syntax'` mode,
  `['transpile:syntax', 'contract:tool', 'schema:json']` for a supplied definition with
  source, and `'load:module'` with `'load'`.
  **No mode performs semantic type checking** — the compiler is `ts.transpileModule`, so a
  type error a project build would report is not a compile failure here, exactly as with
  registration.
- Repeated compiles of the SAME input are served from a process-level compile cache
  (bounded FIFO, 128 entries; failures are not cached, and a disk-path candidate is never
  cached, because an edited helper would move the revision under unchanged entry bytes).
  `{ cache: false }` re-transpiles and re-evaluates every call. The cache is compile-side
  only: the registration path never consults it, so
  `toolRegistry`/`toolFolders` still evaluate fresh bytes every time.
- `supportsToolCompilation` is the flag to branch on instead of probing an error string:
  true on Node, false in the browser build, where this entry throws the same actionable
  error `toolSource` does.

### Register or replace a tool

The ordinary model-facing tool is `toolRegistry`. The host can call the same
implementation explicitly:

```ts
const result = await harness.executeTool('toolRegistry', {
    name: 'example',                         // optional if the module exports it
    sourcePath: 'tools/example.tool.ts'      // relative to installed src/, or absolute
    // moduleText: '...'                     // alternative: full inline module text
    // dependencies: [{ path, text }]        // virtual local helpers for moduleText
});

// result:
// {
//   name: 'example',
//   revision: '0123456789abcdef',
//   created: false,
//   replaced: true,
//   previousRevision?: '...',
//   sourcePath?: 'tools/example.tool.ts',
//   checks: ['transpile:syntax', 'load:module', 'contract:tool', 'schema:json']
// }
```

A module must export a usable tool in one of the supported shapes: a named Tool
matching the requested name, a default Tool, a `tool` export, a `metadata` +
`execute` pair, or a single Tool-like named export. Metadata from the module can
be overridden by the registration candidate. Successful publication makes the
tool available to the registering agent immediately; no extra `toolRequest`
discovery round is required.

`harness.registerTool(candidate)` is the underlying kernel operation and accepts
the same candidate shape. `toolRegistry` is an ordinary tool that delegates to
it. Startup registration uses the same compile/load/validate publication path;
startup may call the kernel directly before `toolRegistry` exists.

The legacy `source` form (the body of an async function) remains accepted by
`toolCreate`/`createTool` for compatibility. New editable tools should use a
module `sourcePath` or `moduleText`.

### Tool-contributed commands

A tool package does not have to stop at tools. The same plugin that calls
`api.addTool` can call `api.addCommand`, so a tool and the operator command that
drives it ship as one unit — and a host that owns the harness can declare the same
command declaratively through `commands` with no plugin at all. A command is an
**operator action, never a prompt**: `execute` receives the tokenized line
(`{ harness, name, args, rest, input }`, grammar in `src/core/command.ts`) and returns
`{ content, isError?, data? }`, and the model is never called. The command below calls
the tool this same package registered, through the live registry.

```ts
import type { HarnessPluginApi } from '@underload/harness';

// A tool package exports the plugin; the host passes it to harness().
export const deployPlugin = {
    name: 'deploy',
    setup: (api: HarnessPluginApi) => {
        api.addTool('deployStatus', {
            description: 'Report deployment status for an environment.',
            parameters: { type: 'object', properties: { env: { type: 'string' } } },
            execute: async ({ parameters }) => status(parameters)
        });

        api.addCommand('deploy', {
            description: 'Report deployment status.',
            usage: '/deploy [env]',
            execute: async ({ harness, args }) =>
                ({ content: JSON.stringify(await harness.executeTool('deployStatus', { env: args[0] ?? 'dev' })) })
        });
    }
};

// Equivalent from the host, no plugin involved.
const writer = harness({
    agents: { /* … */ },
    commands: [
        {
            name: 'deploy',
            description: 'Report deployment status.',
            usage: '/deploy [env]',
            execute: async ({ harness, args }) =>
                ({ content: JSON.stringify(await harness.executeTool('deployStatus', { env: args[0] ?? 'dev' })) })
        }
    ]
});

await writer.executeCommand('/deploy staging');   // no model request, no progress event
```

Names follow `COMMAND_NAME_PATTERN` (`/^[a-z][a-z0-9-]{0,31}$/`): one lowercase letter,
then lowercase letters, digits, or `-`, at most 32 characters. An optional leading slash
and any case are stripped first, so `addCommand('/Deploy', …)` registers `deploy`.
`description` is required and `usage` is optional (shown by `/help`).

**Collision policy is registration order, and it is asymmetric on purpose.** Built-ins
(`/help`, `/tools`, `/task`, `/websearch`, `/webfetch`) install first, then
`configuration.commands` — a name that collides inside that declarative phase throws at
construction. A plugin's `addCommand` and a runtime `harness.registerCommand()` run
later and therefore REPLACE by name, exactly like `addTool`: overriding `/task` is the
supported way to change a built-in, and a tool package that contributes a NEW verb
should pick a name nothing else uses, because it silently takes precedence over a
configured entry of the same name. The registry is read at call time, so the
replacement is live for the next command and never for one already in flight.

Because commands are harness-side, the CLI and the server execute the contributed
command with no per-front-end wiring: the terminal forwards every unrecognized `/name`
to `harness.executeCommand`, and `POST /sessions/:id/tasks` records the result as a
terminal turn (see `README.md`, “Slash commands”).

### Invoke through the live registry

```ts
// Host/manual invocation; bypasses model discovery but still validates the schema.
const value = await harness.executeTool('example', { input: 'hello' });

// A tool calling another registered tool at CALL time. The current definition is
// resolved then, so a later replacement is observed.
const nestedByContext = await context.callTool!('otherTool', { input: 'hello' });

// Equivalent public handle method for host/other callers.
const nestedByHarness = await harness.callTool('otherTool', { input: 'hello' }, {
    agent: writer,
    runDepth: 1
});
```

The context also exposes the current `agent`, `agents`, `runDepth`, optional
cancellation `signal`, and optional `threadId`. Persistent tool state that must
survive implementation replacement belongs in `harness.memory`:

```ts
harness.memory.set('example:state', { count: 1 });
const state = harness.memory.get('example:state');
harness.memory.has('example:state');
harness.memory.delete('example:state');
harness.memory.keys();
harness.memory.clear();
```

Module-local variables and closures belong to one loaded revision and are not
migrated when that revision is replaced.

## Compilation and dependency resolution

For a module candidate:

1. The entry source is captured first. `sourcePath` reads the installed source
   file; `moduleText` uses the supplied text.
2. The compiler parses the TypeScript AST and resolves the dependency graph
   BEFORE loading or hashing: static imports/exports and literal
   `import()`/`require()` calls are followed recursively. Non-literal dynamic
   imports/requires are rejected.
3. Relative imports resolve to real source files (TS/TSX/JS/MJS/CJS) or to
   virtual `dependencies` entries. Every recursively discovered local helper's
   bytes are captured into the revision; captured bytes override later disk
   edits for that revision.
4. Harness-internal modules (`core`, `util`, `types`, `tools/catalogue`) resolve
   to the live package modules rather than a second copy of the framework. Their
   identities are part of the revision; package/catalogue changes are re-resolved
   on restore rather than stored as helper source.
5. `node:` imports and package dependencies resolve through the package's Node
   CommonJS resolver. ESM-only packages are unsupported.
6. The module is transpiled to CommonJS and evaluated as a fresh module graph.
   New revisions do not reuse Node's ESM cache.
7. The resulting tool contract and metadata/schema are validated before
   publication.

The exact checks reported on success are:

```text
transpile:syntax
load:module
contract:tool
schema:json
```

These checks prove that the source transpiled, the module loaded, the exported
tool contract is usable, and its schema is JSON-serialisable. They do **not**
prove semantic type correctness, behavioural correctness, security, or absence of
top-level side effects.

Compilation diagnostics are actionable errors from the registration operation:

- syntax: `Tool source could not be transpiled: <path>:<line>:<character>: <message>`
- load/top-level throw: `Tool source "<path>" could not be loaded: <message>`
- invalid exports: ``Tool module did not export a tool: expected a named/default Tool, or `metadata` + `execute` exports.``

A failed new registration leaves the name unregistered. A failed replacement
leaves the previous implementation, metadata, schema, source record, and enabled
state unchanged through the registration operation.

## Publication and ordering

The kernel operation is synchronous from capture through publication:

```text
capture source -> transpile -> load -> validate contract -> publish registry entry
```

No compilation is deferred to a background task. For one harness, registrations
therefore complete in synchronous submission order; a later submission wins if it
replaces the same name. `registerTool` returns a Promise, but the work has already
committed before that Promise is created, so awaiting it is a completion barrier,
not a queue wait.

Successful publication replaces a definition object. Already-started or scheduled
invocations keep the definition they captured. Model requests capture the
definitions they advertise, so a tool call returned by an outstanding request is
validated and executed against that advertised revision rather than silently
against an incompatible replacement. Later requests see the published replacement.

## Server integration

Every shipped preset's tool source routes are compiled through the
shared source operation (a test fixture that opts into extra source tools goes through
the same operation). The `toolRegistry` catalogue entry is session-bound: a
call with a `sessionId` runs against that session's live harness registry and
accepts any registered name, including a source revision just published there.

The no-session static direct runner is intentionally not tied to any harness
instance. It has no live `H` to mutate or register into; session-bound tools must
be invoked with a session. This is a deliberate boundary, not a second harness or
a detached copy of one.

## Source records and revision lifecycle

`toolSource(name)` returns a detached inspection copy. The revision covers the
captured entry/helper bytes, metadata/schema, and live dependency identities.
Replacing a revision publishes a new definition object and updates the source
record; later disk edits do not change an already-captured revision.

Every registration evaluates a fresh CommonJS module graph from captured bytes;
no ESM module cache is consulted. Old revisions remain reachable only through
already-captured definitions/in-flight invocations and are not explicitly
unloaded. Replacing a registry entry does not imply that an old module is removed
from memory or that the runtime will eventually recycle it.

## Snapshots and persistence

The existing snapshot schema records runtime-created tool names in
`createdTools` (and the lifetime creation count). A new source registration and a
replacement of a previously runtime-created name are persisted there, including
captured local-helper bytes (and inline module text where the record uses that
form). Replacing a baseline preset/core tool is runtime-only and is not carried
across a snapshot restore, because a fresh harness already supplies that baseline.

Restore validates and re-prepares persisted records through the same compiler
operation before mutating live state, then republishes the restored records.
Captured helper bytes come from the snapshot; package/live dependency identities
and the current catalogue are recomputed against the restoring installation,
rather than trusting stale serialized copies. As with any module load, candidate
top-level evaluation is not a guarantee of a side-effect-free operation.
Cross-process restoration beyond the existing snapshot contract is not added by
this feature.

## Usage check

The package check exercises the copied published package shape:

```powershell
npm run test:package:tools
# equivalent from the package root:
yarn vite-node scripts/check-package-tools.ts
```

It:

- copies the resolved `files` set — the `src/` tree, because the runtime entries and
  the editable tool sources are the same directory — into repository `Temp/`, and
  refuses to run the scenario if that install carries a built artifact beyond the one
  permitted `src/server/workers/worker-boot.mjs`;
- links the declared runtime dependencies from installed `node_modules` (no
  network; this is **not** a clean `npm install --omit=dev`);
- imports the copied production entry and creates a scripted, offline harness;
- verifies startup source records for harness-owned core entries — the record family and
  `knowledge` included, each checked against its `src/tools/runtime/<name>.tool.ts` path, with
  `dependencies: []` and the exact check list asserted
  (`STARTUP_SOURCE_ENTRIES`, `scripts/check-package-tools.ts:160-181`, `:797-809`);
- compiles and invokes an actual shipped app source entry from the copied `src/`;
- compiles the shipped opt-in web source entries without invoking them (provider
  credentials are a harness configuration concern, not a package-check network
  call);
- edits synthetic source/helper fixtures in the copied tree at the same path,
  registers through `toolRegistry`, invokes without a second discovery round,
  replaces, and checks failed-publication invariance;
- checks self-replacement of `toolRegistry`, live nested lookup, memory and
  conversation continuity, and strict live-harness identity.

The command is wired into `package.json` as `test:package:tools` and is the last
package check in `prepublishOnly`, after the published-file list, the published-source
type check and the published-source runtime smoke.

## Accepted risk

- Agents may install behaviourally broken tools or break their own registration
  capability; the design does not prevent that.
- There is no automatic behavioural rollback, human approval workflow, per-tool
  isolation, security sandbox, or external-side-effect protection.
- Browser runtime compilation is not supported in this implementation.
- Compilation success is not a guarantee of type correctness or runtime
  correctness; agents must retest and iterate.
