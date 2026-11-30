# 2026-11-30 — `canvas`: retained vector surfaces and the `user*` surface contract

**Status:** **Implemented 2026-11-30 — T1–T12 and T14–T17 landed in the working tree, and the documentation
half (T13's note + T18) landed the same day. Landed record: the canvas row of this index
([`./README.md`](./README.md)), the `knowledge.md` section "Canvas toolset: retained vector
surfaces, and why `userDraw` returns no image", the `harness()` `canvas` configuration row in
`../README.md`, and the activation/source-layout rows in `../runtime-tools.md`.**
**What did NOT land, on purpose:** the global `DROP_DUPLICATE_CALLS_DEFAULT` stayed `false`
(§2/D11 — that flip belongs to `2026-11-15-agentic-loop-context-posture.md`), and because no shipped
preset owns plugin settings, §13/T13 resolved to its documented second branch: the operator doors
(`PATCH /v1/harness/plugins/context-trimmer` for the template,
`PATCH /v1/harness/sessions/{id}/plugins/context-trimmer` for one conversation) and the trade-off are
documented rather than an automatic trim. §15's optional live-Chromium smoke test is also not written,
so every rendering claim here is pinned against the `render` seam, and T19's full-suite run is its own
record. Everything below this block is the historical specification as written on 2026-11-30 —
unmodified, including its line anchors and its acceptance criteria.
**Scope:** `packages/underload/harness` only. No Rust port. No frontend live-canvas panel.
**Method:** read against the current tree on 2026-11-30: the browser family
(`browser`/`userClick`/`userType`/`screenshot`), its per-harness instance registry,
the `toolMedia()` contract, the context trimmer's duplicate rule, and the server
catalogue / toolbox / boot / lane-worker path. Line anchors are current at that date;
re-point them if the tree moves.

This is a specification an implementing agent can follow end to end. It deliberately
states the decisions and the reasons, so a later pass does not "improve" the design by
re-attaching the image to `userDraw` — that would defeat the context economy described
in §2.

---

## 1. Goal

Add a **canvas** capability to the harness:

- `canvas` creates a retained drawing surface and returns an id, `canvas-1`.
- `userDraw` applies a batch of drawing operations to that id.
- `userView` returns the current canvas image.

The intended loop is:

```text
canvas start
  -> userDraw(canvas-1, ops)       # text ack: applied, revision, bounds
  -> userView(canvas-1)            # the image
  -> userDraw(canvas-1, ops)
  -> userView(canvas-1)
  ...
```

The important design choice is in §2: **`userDraw` never returns the image.**
`userView` is a separate, stable-argument observation call. When the context trimmer's
duplicate rule is enabled (`dropDuplicateCalls`; it is **off by default** in the current
tree), it withholds the older copies, keeping the provider context light while still
giving the model eyes after every batch. Without the setting, the loop works but the
images accumulate; §2 states the dependency and the task that enables it where the
preset owns the plugin configuration.

The second half is the `user*` update: introduce a common `surfaceId` convention and a
per-harness `SurfaceRouter`, so a `user*` verb names the human action and the surface id
names what is being acted on. `userDraw` and `userView` are canvas verbs;
`userClick` and `userType` accept `surfaceId` as a backward-compatible alias for
`browserId` and refuse a non-browser surface with a sentence that points at the right
tool. The `game-` id kind is reserved and refused in v1.

---

## 2. Why `userDraw` does not return the image — the context-trimmer contract

This section is load-bearing. Do not change it without changing the acceptance test.

The shipped `context-trimmer` plugin has a **duplicate** rule, separate from
superseded-failure trimming.

**Critical premise check (2026-11-30): the rule exists but is OFF by default in the
current tree.** `DROP_DUPLICATE_CALLS_DEFAULT = false` in
`src/engine/plugins/context-trimmer.plugin.ts:792`, and the server's plugin settings
expose the same `false` (`src/server/plugins.test.ts:464`,
`src/server/plugins-api.test.ts:743`). The 2026-11-15 posture brief
(`2026-11-15-agentic-loop-context-posture.md`) proposes flipping the default, but that
brief is open and outside this canvas plan. The canvas loop is therefore **conditionally
light**: it is light when `dropDuplicateCalls` is enabled, and every `userView` image
stays in context when it is not. This plan does **not** flip the global default. It adds
a task to enable the setting for canvas-enabled presets where the preset owns the plugin
configuration, and to document the operator setting otherwise; the acceptance test
passes the setting explicitly. Do not describe the trim as unconditional in a tool
description.

When the rule is enabled, it:

- matches on `toolCallFingerprint(name, canonicalArguments)`;
- it only touches a **fully answered, healthy** tool unit (all committed results are
  `completed`);
- it withholds the older copy and keeps the **newest** copy;
- `duplicateTurns` — default `2` — is the horizon: the newest N tool turns are protected,
  and an older identical copy becomes eligible once it falls outside that window. The
  design does not depend on the exact keeper count; it depends on identical views being
  deduplicated at all. Pin the actual default in the test rather than assuming a count.
- the whole unit goes: the assistant entry that asked for the call and every result
  answering it, so the request stays pair-clean;
- nothing is deleted; the canonical transcript keeps the withheld entries.

With `dropDuplicateCalls` enabled, that gives us a cheap preview loop:

| Call | Fingerprint | Trim behaviour |
|---|---|---|
| `userView({ surfaceId: "canvas-1" })` repeated | identical every time | older copies are duplicates; the newest copy (within `duplicateTurns`) survives |
| `userDraw({ surfaceId: "canvas-1", ops: [...] })` | different `ops` per batch | never a duplicate; its small text ack stays |
| `userDraw(...)` carrying an image | different `ops` per batch | **every image would survive** — the exact problem this design avoids |

So:

1. **`userDraw` returns text only.** `{ surfaceId, applied, revision, sceneOps, bounds,
   clipped }`. No `toolMedia()`, no attachment, no image field.
2. **`userView` returns the image.** It takes `surfaceId` and stable options, so a
   draw→view loop repeatedly calls the same fingerprint; with `dropDuplicateCalls` on,
   the old images are withheld.
3. **Do not add volatile arguments to `userView`.** No timestamp, request id, random
   nonce, or "now" value. The schema exposes none. `region`/`maxBytes` are allowed but a
   changed region is a different view and is not deduplicated — the description says so.
4. **Do not auto-append a view after `userDraw`.** That would be a hidden second tool
   call with a unique fingerprint and would defeat the rule.
5. **The extra model step is accepted.** The loop pays one inference per observation,
   but the context carries the newest view(s), not the whole drawing history. The
   alternative — image in `userDraw` — removes the step and retains every image.

The exact test to add is in §11. If a blank/attached result does not qualify as a
healthy completed unit, fix the trimmer's candidate classification, not the canvas
tool. The proposed `userView` result carries a small text summary plus the image, so it
is a normal completed result with media; the duplicate rule should classify it exactly
like any other completed unit.

The host may disable the trimmer. The canvas design still works without it; it simply
uses more context. The tool description must not promise trimming as a correctness
property. It may say "older duplicate views may be withheld by the harness."

---

## 3. Non-goals

- Raster/pixel editing: no flood fill, filters, compositing, or pixel buffers.
- Image import (`drawImage`), external fonts, external URLs, or any network resource in
  the canvas scene.
- Undo/redo (the op log makes it possible later; not in v1).
- Durable canvas state across `snapshot()`/`restore()` (explicitly ephemeral in v1; see
  §8.6).
- A live canvas panel in `@loadscript/harness`; the image in the tool result is the UI.
- A dedicated game surface. The `game-` id kind is reserved and refused.
- Browser support in `userView`. A live browser stays observable through
  `screenshot` with `browserId`; `userView` refuses a browser id and names that tool.
- Adding `canvasId` to `screenshot`.
- Any change to the context trimmer's defaults, horizons, or matching rules.
- The Rust port.

---

## 4. Decisions

| # | Decision | Reason |
|---|---|---|
| D1 | Canvas is a **retained vector scene**, not a bitmap. | The agent is the author. A scene is readable, editable, cheap to mutate in batches, deterministic to test, and needs no native canvas dependency. A bitmap makes the agent blind without a view after every stroke. |
| D2 | Observation is a separate `userView` tool. | The duplicate rule (when enabled) can only deduplicate identical fingerprints. A view tool with stable arguments is deduplicated; an image attached to a unique `userDraw` call is not. |
| D3 | `userDraw` returns no media. | §2. This is a hard rule, pinned by a test. |
| D4 | The common id is `surfaceId`; `browserId` remains a supported alias on `userClick`/`userType`. | The `user*` family is now multi-surface by id, but 1.x compatibility forbids renaming the existing field. |
| D5 | `userView` is canvas-first in v1. | Avoids a second catalogue owner for a generic browser camera and keeps the `screenshot` media contract untouched. The schema and router leave room to broaden later. |
| D6 | One canvas registry per harness; cap 8; no idle timer; dispose clears; reset keeps; no snapshot state. | Mirrors the browser instance doctrine: an instance belongs to the harness that minted it, and every owner-death path terminates it. A canvas is cheap, so the cap can be higher than the browser's 4. |
| D7 | A per-canvas FIFO queue serializes `draw`/`clear`/`render`; `userDraw` accepts an optional `expects` revision. | Two threads share the harness. A drawing is a document mutation, so it needs a deterministic order and a stale-write guard. |
| D8 | The renderer is a seam; the default is a lazy Playwright SVG rasterizer. | `canvas`/`userDraw` must work without Chromium. `userView` is the only part that needs the deployment dependency. This is the same posture as the browser family's optional Playwright peer. |
| D9 | The scene is SVG-safe and bounded; no external resources, HTML, or JS. | The model supplies structured primitives, never markup. The renderer generates the SVG. |
| D10 | No context-trimmer code change. Add tests and documentation only. | The existing duplicate rule (when enabled) is the mechanism; the tool contract is what makes it applicable. |
| D11 | The light loop is **conditional** on `dropDuplicateCalls`, which is off by default. | `DROP_DUPLICATE_CALLS_DEFAULT = false` in the current tree. The plan enables the setting for canvas-enabled presets where the preset owns the plugin configuration (or documents the operator setting) and does **not** flip the global default; that is the 2026-11-15 posture brief's decision. Without it the loop works, but every `userView` image stays in context. |

---

## 5. Tool contracts

### 5.1 `canvas` — lifecycle and document state

**Wire name:** `canvas`
**Registration:** `{ group: 'runtime', activation: 'canvas', mode: 'sync', order: 259,
alwaysDeclared: false, listed: true, sessionBound: true }`
**Visibility:** `searchable` (opt-in capability, and `userView` can be expensive).

**Schema:**

```jsonc
{
  "type": "object",
  "properties": {
    "action": { "type": "string", "enum": ["start", "list", "kill", "killAll", "clear"] },
    "id": { "type": "string", "pattern": "^canvas-[0-9]+$" },
    "width": { "type": "integer", "minimum": 64, "maximum": 4096 },
    "height": { "type": "integer", "minimum": 64, "maximum": 4096 },
    "background": { "type": "string", "maxLength": 64 }
  },
  "additionalProperties": false,
  "required": ["action"]
}
```

`action` is the only universally required argument; the per-action rules are enforced
in the body, exactly as `browser` does for `start`/`navigate`/`list`/`kill`/`killAll`.
The schema has several properties, so the tool's single-property rule is not triggered.

**Action rules and results:**

| Action | Accepted | Refused | Result |
|---|---|---|---|
| `start` | `width?`, `height?`, `background?` | `id` | `{ id, width, height, background, revision: 0, ops: 0 }` |
| `list` | nothing else | `id`, `width`, `height`, `background` | `{ canvases: [{ id, width, height, background, revision, ops, startedAt }] }` |
| `kill` | `id` | `width`, `height`, `background` | `{ id, killed: true }` |
| `killAll` | nothing else | `id`, `width`, `height`, `background` | `{ killed: string[] }` |
| `clear` | `id` | `width`, `height`, `background` | `{ id, cleared: true, revision }` |

**Defaults and bounds:**

- `width` 1024, `height` 768; both integers in `[64, 4096]`.
- `background` defaults to `#ffffff`. Accept `#rgb`, `#rrggbb`, or `transparent`; normalize
  to lowercase `#rrggbb` (or `transparent`). Any other spelling is refused with a
  sentence naming the three accepted forms.
- `maxInstances` default **8**. Count live entries; `start` refuses at the cap and names
  `kill`/`killAll` as the remedy.
- No idle timer. A canvas stays until `kill`, `killAll`, `harness.dispose()`, or the
  process ends.
- `start` after `dispose` is a refusal. A disposed harness does not re-spawn canvases.
- `list` order is insertion order, bounded by the cap.
- `kill`/`clear`/`draw`/`render` on an unknown id: `canvas has no live instance
  "<id>"; action "start" opens one, action "list" reports the live ids.`
- `canvas` never returns media.

**Description (configured):** names the cap, dimensions, that the id is passed to
`userDraw`/`userView`, that the scene is retained between calls, that no Chromium is
needed for drawing, and that `userView` is the look door. It must cross-reference the
two user tools the way `browser` cross-references `userClick`/`userType`/`screenshot`.

**Tags:** `canvas`, `draw`, `paint`, `sketch`, `diagram`, `surface`, `instance`, `open`,
`visual`. Keep `eyes` on `userView`, not on the lifecycle tool.

**Configured metadata.** The static `metadata` literal uses the default bounds (64–4096,
cap 8, etc.). The configured operation used at registration builds its schema from
`CanvasToolConfiguration` — the width/height maxima and the cap in the description — and
`createUserDrawTool` uses `maxOpsPerCall` for `ops.maxItems`. The static literal remains
a valid fallback for the scanner and the standalone posture.

### 5.2 `userDraw` — the drawing mutation

**Wire name:** `userDraw`
**Registration:** `{ group: 'runtime', activation: 'canvas', mode: 'sync', order: 260,
alwaysDeclared: false, listed: true, sessionBound: true }`
**Visibility:** `searchable`.

**Schema:**

```jsonc
{
  "type": "object",
  "properties": {
    "surfaceId": { "type": "string", "pattern": "^(browser|canvas|game)-[0-9]+$" },
    "ops": {
      "type": "array",
      "minItems": 1,
      "maxItems": 256,
      "items": {
        "type": "object",
        "properties": {
          "type": { "type": "string", "enum": ["line", "rect", "ellipse", "polygon", "path", "text"] },

          "x": { "type": "number" }, "y": { "type": "number" },
          "x1": { "type": "number" }, "y1": { "type": "number" },
          "x2": { "type": "number" }, "y2": { "type": "number" },
          "cx": { "type": "number" }, "cy": { "type": "number" },
          "rx": { "type": "number" }, "ry": { "type": "number" },
          "width": { "type": "number" }, "height": { "type": "number" },
          "points": { "type": "array", "minItems": 3, "maxItems": 4096,
            "items": { "type": "object", "properties": { "x": { "type": "number" }, "y": { "type": "number" } }, "required": ["x", "y"], "additionalProperties": false } },
          "d": { "type": "string", "minLength": 1, "maxLength": 8192 },
          "text": { "type": "string", "minLength": 1, "maxLength": 4096 },
          "fontSize": { "type": "number", "minimum": 1, "maximum": 512 },
          "fontFamily": { "type": "string", "enum": ["sans-serif", "serif", "monospace"] },
          "anchor": { "type": "string", "enum": ["start", "middle", "end"] },
          "weight": { "type": "string", "enum": ["normal", "bold"] },
          "fill": { "type": "string", "maxLength": 64 },
          "stroke": { "type": "string", "maxLength": 64 },
          "strokeWidth": { "type": "number", "minimum": 0, "maximum": 256 },
          "opacity": { "type": "number", "minimum": 0, "maximum": 1 }
        },
        "additionalProperties": false,
        "required": ["type"]
      }
    },
    "expects": { "type": "integer", "minimum": 0 }
  },
  "additionalProperties": false,
  "required": ["surfaceId", "ops"]
}
```

The schema is deliberately one op object with a `type` discriminator and body-enforced
per-type rules, rather than a six-branch `oneOf`: each refusal can name `ops[i]`, the
field, the op type, and the fix — the same rule the `browser` action body uses.

**Per-type rules (body-enforced):**

| Type | Required | Optional | Defaults |
|---|---|---|---|
| `line` | `x1,y1,x2,y2` | `stroke`, `strokeWidth`, `opacity` | stroke `#000000`, width 1, opacity 1 |
| `rect` | `x,y,width,height` | `rx,ry`, `fill`, `stroke`, `strokeWidth`, `opacity` | fill `#000000`, no stroke, width 1, opacity 1 |
| `ellipse` | `cx,cy,rx,ry` | `fill`, `stroke`, `strokeWidth`, `opacity` | fill `#000000`, no stroke |
| `polygon` | `points` | `fill`, `stroke`, `strokeWidth`, `opacity` | fill `#000000`, no stroke |
| `path` | `d` | `fill`, `stroke`, `strokeWidth`, `opacity` | fill `none`, stroke `#000000`, width 1 |
| `text` | `x,y,text` | `fontSize`, `fontFamily`, `anchor`, `weight`, `fill`, `opacity` | size 16, `sans-serif`, `start`, `normal`, fill `#000000` |

- Any field not listed for that type is refused. Do not silently ignore it.
- All numbers must be finite. Coordinates are bounded to `[-1_000_000, 1_000_000]`;
  widths/heights/radii to `[0, 1_000_000]`.
- `path.d` must match a conservative SVG path grammar: only `MmLlHhVvCcSsQqTtAaZz`,
  digits, `.`, `-`, `+`, `e`, `E`, comma, and whitespace. Any other character is a
  refusal. This is both validation and injection prevention.
- `text` is escaped by the renderer; it must never be inserted as markup.
- Colors accept `#rgb`, `#rrggbb`, `#rrggbbaa`, `none`, `transparent`, and a small named
  allowlist (`black`, `white`, `red`, `green`, `blue`, `yellow`, `orange`, `purple`,
  `gray`, `grey`). Anything else is refused. This avoids `url(...)`, `var(...)`, and CSS
  injection through a color field.
- `strokeWidth` is ignored when there is no stroke; better: refuse `strokeWidth` on an
  op whose `stroke` resolves to `none`, so the model knows it had no effect.
- `text.y` is the **top** of the glyph box; the renderer emits a baseline at
  `y + fontSize` (approximately). State this in the description.
- `fontFamily` is a generic family only. The renderer must not load a font from a URL.

**Batch semantics:**

- All ops validate first, then apply. One invalid op refuses the whole batch; nothing is
  applied, and the sentence names `ops[i].<field>`.
- Ops apply in array order; later ops paint over earlier ops. Array order is z-order.
- `maxOpsPerCall` default 256.
- `maxSceneOps` default 4096. A batch that would exceed it is refused and names the cap,
  the current op count, and `canvas clear` / a new canvas as remedies.
- `maxSceneBytes` default 1 MiB (serialized scene). The same refusal style.
- `expects`: if present and not equal to the current revision, refuse with the current
  revision and a sentence saying to retry without `expects` or with the current value.
  A failed `expects` applies nothing.

**Result:**

```jsonc
{
  "surfaceId": "canvas-1",
  "applied": 3,
  "revision": 7,
  "sceneOps": 42,
  "bounds": { "x": 10, "y": 20, "width": 300, "height": 200 },
  "clipped": false
}
```

- `revision` starts at 0 on `start` and increments by exactly 1 per successful batch.
- `bounds` is the bounding box of the batch's ops, clipped to the canvas; `null` only
  if the batch is empty (which the schema forbids) or all ops are degenerate points.
- `clipped` is true when any op's geometry extended beyond the canvas and the renderer
  clipped it. Out-of-bounds geometry is clipped, not refused, so the model can see and
  correct it; only absurd coordinates (outside the numeric bound) are refused.
- **No media. No image field. No attachment.** This is the rule from §2.

**Surface dispatch:**

- `surfaceId` is resolved through the `SurfaceRouter` (§6).
- `canvas-*` → the canvas registry.
- `browser-*` → refusal: `userDraw draws on canvas surfaces; "browser-1" is a browser
  surface — drive it with userClick/userType, or capture it with screenshot.`
- `game-*` → refusal: game surfaces are reserved and not implemented.
- Unknown live id → the canvas registry's unknown-id sentence.

**Description:** names the batch, atomicity, op vocabulary, the retained scene, the
`revision`/`expects` contract, the cap, and the crucial "**this tool does not return the
image; call `userView` with the same surface id to look**" sentence. The description
must not use the word "preview" as if `userDraw` returned one.

**Tags:** `canvas`, `draw`, `paint`, `sketch`, `stroke`, `shape`, `path`, `rect`,
`circle`, `text`, `diagram`, `visual`.

### 5.3 `userView` — the observation / preview tool

**Wire name:** `userView`
**Registration:** `{ group: 'runtime', activation: 'canvas', mode: 'sync', order: 261,
alwaysDeclared: false, listed: true, sessionBound: true }`
**Visibility:** `searchable` (it renders, so it can cost seconds).

**Schema:**

```jsonc
{
  "type": "object",
  "properties": {
    "surfaceId": { "type": "string", "pattern": "^(browser|canvas|game)-[0-9]+$" },
    "region": {
      "type": "object",
      "properties": {
        "x": { "type": "integer", "minimum": 0 },
        "y": { "type": "integer", "minimum": 0 },
        "width": { "type": "integer", "minimum": 1 },
        "height": { "type": "integer", "minimum": 1 }
      },
      "required": ["x", "y", "width", "height"],
      "additionalProperties": false
    },
    "maxBytes": { "type": "integer", "minimum": 0 },
    "timeoutMs": { "type": "integer", "minimum": 1000, "maximum": 120000 }
  },
  "additionalProperties": false,
  "required": ["surfaceId"]
}
```

**Result:** `toolMedia({ surfaceId, revision, width, height }, images)`.

- `images` is one image for a canvas in v1 (`fitScreenshot` with `fullPage: false`
  never tiles). The attachment shape is the browser family's `attachmentFor` shape
  (shared helper, §7.4): `id`, `kind: 'image'`, `marker`, `name`, `mime`, `size`, `data`.
- The summary is small and carries the state identity: the canvas/region dimensions and
  the revision the image depicts. It is not a description of the image and does not
  replace it.
- The image is the observation. A failure is a `HarnessError` sentence, because there is
  no image to return — the same rule `screenshot` uses.

**Surface dispatch:**

- `canvas-*` → the canvas registry's `render`.
- `browser-*` → refusal: `userView renders canvas surfaces; "browser-1" is a browser
  surface — capture it with screenshot and "browserId".`
- `game-*` → refusal: game surfaces are reserved and not implemented.

**Options:**

- `region` crops the canvas. It must satisfy `x + width <= canvas.width` and
  `y + height <= canvas.height`; otherwise refuse with the canvas dimensions. The
  rendered image is the region at its own size.
- `maxBytes` is an encoding target, clamped by `clampTarget(maxBytes,
  configuration.maxBytes, MAX_DOWNLOAD_ATTACHMENT_BYTES)`. `0` means "the profile".
  The `fitScreenshot` ladder decides the rung.
- `timeoutMs` bounds the render session; default 30 000.

**Duplicate-argument contract (the §2 point):**

- The description says: "Call with the same arguments to refresh the view. The harness
  may withhold older duplicate views, so the newest one is what stays in context. A
  different `region` or `maxBytes` is a different view and is not deduplicated."
- No volatile fields exist in the schema. Do not add any.
- Do not add an implicit view after `userDraw`.

**Description:** names the canvas id, the image result, the `region`/`maxBytes` options,
the fact that it needs Chromium (the install sentence if missing), and the
"same arguments to refresh" rule. It must not promise that the host has the trimmer
enabled.

**Tags:** `canvas`, `view`, `screen`, `preview`, `observe`, `screenshot`, `visual`,
`eyes`.

### 5.4 `userClick` / `userType` — the `surfaceId` alias

These two tools stay browser-only in semantics; the update is the common id.

**Schema changes for both:**

- Keep `browserId?: string` (`^browser-[0-9]+$`).
- Add `surfaceId?: string` (`^(browser|canvas|game)-[0-9]+$`).
- Remove `browserId` from the root `required` array; add a root
  `oneOf: [{ required: ["browserId"] }, { required: ["surfaceId"] }]`. Exactly one
  branch must match; passing both matches two and is refused; passing neither matches
  none and is refused. The root `required` keeps `selector` (and `text` stays optional
  on userType, as today); only the id requirement moves into the `oneOf`. The tool body
  repeats the check for raw `Tool` calls.
- Keep `selector`, `button`, `doubleClick`, `timeoutMs` (userClick) /
  `text`, `pressEnter`, `timeoutMs` (userType).
- `additionalProperties: false` stays.

**Body changes:**

- `const id = args.browserId ?? args.surfaceId`.
- If both are present: `pass exactly one of "browserId" or "surfaceId".`
- If `browserId` is used, validate `^browser-[0-9]+$` exactly as today.
- If `surfaceId` is used, validate the union pattern and resolve through the
  `SurfaceRouter`.
  - `browser-*` → proceed with the browser registry.
  - `canvas-*` → refusal: `userClick needs a browser surface with a CSS selector;
    "canvas-1" is a canvas surface — use userDraw to place a point or a path.`
    (userType: `... use userDraw's "text" op to draw text on a canvas.`)
  - `game-*` → reserved/not implemented.
  - **Standalone posture:** a `createUserClickTool`/`createUserTypeTool` built without
    a `surfaces` router accepts a `surfaceId` only when it matches `^browser-[0-9]+$`;
    any other kind refuses with a sentence saying the tool was built without a surface
    router. The harness always passes the router, so this only affects hosts that build
    the factory alone.
- The result shape is unchanged: `browserId` remains the result field, even when the
  caller used `surfaceId`. This keeps the 1.x result contract. Do not add a new required
  field.
- The descriptions add the alias and the canvas refusal in one sentence. Keep them
  short; the existing descriptions are already long.

**Static + configured metadata:** update both copies:
`src/engine/tools/runtime/userClick.tool.ts` / `userType.tool.ts` (the zero-import
fallback) and `src/engine/tools/browser/index.ts` (`userClickParametersSchema`,
`userTypeParametersSchema`, descriptions). The harness replaces the static copy at
registration, but both must be valid because the scanner and the standalone posture
read the static copy. Tests pin both.

**Backward compatibility:** an existing call with `browserId` is byte-identical. A new
call may use `surfaceId: "browser-1"`. No existing field is renamed or removed.

### 5.5 `screenshot` — unchanged

Do not add `canvasId` to `screenshot`. It remains the one-shot browser renderer and the
live-browser camera (`browserId`). `userView` is the canvas camera. The overlap is
documented in both descriptions, but word the cross-reference **conditionally** because
the two activations are independent: `screenshot` says "for a canvas use `userView` when
this harness has canvas tools"; `userView` says "for a live browser use `screenshot` with
`browserId`". A browser-only harness must not advertise a canvas tool it does not have.
A future `surfaces` camera can unify them; that is not this pass.

---

## 6. The `SurfaceRouter` and the `user*` capability model

### 6.1 Module

New folder `src/engine/tools/surface/`:

- `router.ts` — `createSurfaceRouter`, the id pattern, the capability table.
- `index.ts` — barrel; exports the router and `createUserViewTool` (the view tool lives
  here because it is surface-aware, even though v1 only renders canvas).

The module imports only `HarnessError` and types. It must be reachable from
`src/engine/browser.ts` without a static Node/Playwright import.

### 6.2 Types

```ts
export type SurfaceKind = 'browser' | 'canvas' | 'game';

export type SurfaceCapabilities = {
    // How a pointer reaches this surface. `selector` = CSS selector in a page;
    // `coordinates` = x/y in the surface's own coordinate space.
    pointer: 'selector' | 'coordinates' | 'both' | 'none';
    keyboard: boolean;
    draw: boolean;
    view: boolean;
};

export type SurfaceEntry = {
    id: string;
    kind: SurfaceKind;
    capabilities: SurfaceCapabilities;
    // Exactly one of these is present for a configured kind.
    browser?: BrowserInstanceRegistry;
    canvas?: CanvasInstanceRegistry;
};

export type SurfaceRouter = {
    register(kind: 'browser', registry: BrowserInstanceRegistry): void;
    register(kind: 'canvas', registry: CanvasInstanceRegistry): void;
    resolve(id: string): SurfaceEntry;
    configured(kind: SurfaceKind): boolean;
};
```

**Placement:** `SurfaceKind` and `SurfaceCapabilities` go in
`src/engine/types/index.ts`; `SurfaceEntry` and `SurfaceRouter` live with
`createSurfaceRouter` in `src/engine/tools/surface/router.ts` and are exported from the
tool barrel. That keeps `types/index.ts` from importing the registry modules (a
type-only cycle is avoidable; use `import type` for the registry references either way).
The toolset option types import `SurfaceRouter` from the router module.

### 6.3 Behaviour

- `createSurfaceRouter()` returns a per-harness object with a `Map<SurfaceKind, registry>`.
  A second `register` for the same kind throws: one harness cannot have two browser
  registries.
- `resolve(id)`:
  - malformed id → `HarnessError` naming the accepted shape
    (`browser-1`, `canvas-1`, `game-1`);
  - `game-*` → `HarnessError`: game surfaces are reserved and not implemented;
  - a kind with no registry → `HarnessError`: `browser surfaces are not configured on
    this harness; configure "browser" to use browser-1.` (analogous for canvas);
  - a registered kind → `{ id, kind, capabilities, [kind]: registry }`.
- `resolve` does **not** check that the specific id is live. The typed registry owns
  the unknown-id sentence (`browser has no live instance ...`, `canvas has no live
  instance ...`). This preserves the browser family's exact failures.
- The router owns no lifecycle and has no `dispose`. The registries dispose themselves.

### 6.4 Capability table

| Kind | pointer | keyboard | draw | view | v1 |
|---|---|---|---|---|---|
| `browser` | `selector` | `true` | `false` | `true` (via `screenshot`) | yes |
| `canvas` | `coordinates` | `false` | `true` | `true` (via `userView`) | yes |
| `game` | `both` | `true` | `false` | `true` | reserved, refused |

The verbs check the capability:

- `userClick`: `pointer` must include `selector`.
- `userType`: `keyboard` must be true.
- `userDraw`: `draw` must be true.
- `userView`: `view` must be true and the kind must be canvas in v1.

The refusal sentence names the kind, the id, the missing capability, and the tool that
owns the job. This is the "user* input modality on a surface" contract: the verb is the
human action, the surface is the target, the capability is the check.

### 6.5 Creation and registration

In `src/engine/harness.ts`:

```ts
const surfaces = createSurfaceRouter();
```

Created before the descriptor loop and before the browser/canvas toolsets. It is passed
to `createBrowserToolset({ surfaces })` and `createCanvasToolset({ surfaces })`. The
**harness** registers each toolset's registry with the router
(`surfaces.register('browser', ...)`, `surfaces.register('canvas', ...)`), so the
one-registry-per-kind rule is visible at the construction site; the toolsets themselves
do not register. The runtime closures read the router at call time, so construction
order after the object exists does not matter.

---

## 7. The canvas scene and renderer

### 7.1 Scene

`CanvasScene` (internal):

```ts
type CanvasScene = {
    version: 1;
    width: number;
    height: number;
    background: string; // '#rrggbb' | 'transparent'
    revision: number;   // 0 on start, +1 per successful draw/clear
    ops: CanvasOp[];    // ordered; array order is z-order
};
```

`CanvasOp` is the discriminated union of §5.2. The scene is the source of truth; the
image is a projection.

### 7.2 SVG projection

`src/engine/tools/canvas/svg.ts`:

- `escapeXml(text: string): string` — `&`, `<`, `>`, `"`, `'`.
- `sceneToSvg(scene: CanvasScene, options?: { region?: ScreenshotTile; background?: boolean }): string`
  builds a self-contained `<svg xmlns="http://www.w3.org/2000/svg" ...>`:
  - `width`/`height` = the region or canvas size; `viewBox` = the region or
    `0 0 scene.width scene.height`.
  - A background `<rect>` covering the viewBox when the background is not transparent.
  - One element per op:
    - `line` → `<line x1 y1 x2 y2 stroke stroke-width opacity>`
    - `rect` → `<rect x y width height rx ry fill stroke stroke-width opacity>`
    - `ellipse` → `<ellipse cx cy rx ry fill stroke stroke-width opacity>`
    - `polygon` → `<polygon points="x,y x,y ..." fill ...>`
    - `path` → `<path d="..." fill ...>`
    - `text` → `<text x y font-size font-family text-anchor font-weight fill opacity>`
      with escaped text; `y` becomes `y + fontSize` for a top-left baseline.
  - Omit `fill`/`stroke` when the resolved value is `none`.
  - No `<script>`, `<foreignObject>`, `<use>`, `<image>`, `style` attribute, external
    `href`, CSS `url()`, or `@import`. The renderer generates every attribute; the model
    supplies only validated values.
- `sceneToSvg` is a pure function. Unit tests pin exact SVG strings for fixtures,
  escaping, path rejection, color rejection, background, and region viewBox.

### 7.3 Renderer seam

`src/engine/tools/canvas/render.ts`:

```ts
export type CanvasRenderRequest = {
    scene: CanvasScene;
    region?: ScreenshotTile;
    timeoutMs: number;
    signal?: AbortSignal;
};

export type CanvasRenderSession = {
    capture(spec: ScreenshotCaptureSpec): Promise<ScreenshotCapturedImage>;
    close(): Promise<void>; // idempotent, best-effort, must not throw
};

export type CanvasRenderer = (request: CanvasRenderRequest) => Promise<CanvasRenderSession>;
```

`CanvasToolConfiguration.render?: CanvasRenderer` is the test seam, exactly like
`BrowserToolConfiguration.capture`. A fake renderer returns a session whose `capture`
returns a fixed valid PNG/JPEG fixture for every spec; offline tests never load
Playwright.

Default `createPlaywrightCanvasRenderer(configuration.browser ?? {}, options?)`:

- Lazily imports the browser engine (`../browser/playwright`) inside the returned
  function; no static import.
- Builds `html: sceneToSvg(scene, { region })` and opens the existing Playwright engine
  with:
  - `source: { mode: 'html', html: svg }`
  - `viewport: { width: region?.width ?? scene.width, height: region?.height ?? scene.height, deviceScaleFactor: 1 }`
  - `fullPage: false`, `waitUntil: 'load'`, `delayMs: 0`, `timeoutMs`
  - `colorScheme: 'light'`, `maxBytes: 0`
  - no `baseUrl` (the SVG is self-contained; no network).
- Returns a session whose `capture` delegates to the engine page's capture and whose
  `close` closes the page/context (swallow failures).
- If Playwright is missing, the engine's install sentence is preserved. `userView` is
  the only canvas tool that can fail this way; `canvas`/`userDraw` never load the engine.

**Important:** do not implement a second image pipeline. The image size ladder is the
existing `fitScreenshot` (§7.4): the canvas is just a capture source that produces
`ScreenshotCapturedImage` rungs.

### 7.4 Fitting and attachments

`userView` / the registry's `render`:

1. Resolve the scene and region; compute `width`/`height` (region or canvas).
2. `targetBytes = clampTarget(maxBytes, configuration.maxBytes, MAX_DOWNLOAD_ATTACHMENT_BYTES)`.
3. Open `CanvasRenderSession`.
4. Call `fitScreenshot({ targetBytes, width, height, fullPage: false, capture: session.capture })`.
   `fullPage: false` means no tiling; the canvas max is 4096, below the 16,384 capture
   ceiling, so this is correct.
5. Close the session in `finally`.
6. Map each fitted image through the shared attachment helper and return
   `toolMedia(summary, attachments)`.

Add an optional `labels` argument to `fitScreenshot` (or a small wrapper) so the
failure sentences say `userView`/`canvas` instead of `screenshot`; the default must
preserve the existing screenshot strings byte-for-byte (`fit.test.ts` pins them).

Extract the browser family's private attachment helpers (`encodeBase64`,
`extensionFor`, `attachmentFor`) from `src/engine/tools/browser/index.ts` into
`src/engine/tools/browser/media.ts`, and import them from both `browser/index.ts` and the
canvas/surface code. The output must be byte-identical; the existing
`screenshot-live.test.ts` / `harness.browser.test.ts` pins are the check.

Parameterize the file-name stem: the browser default stays `screenshot` (so
`screenshot.png` / `screenshot-2.png` are unchanged), and `userView` passes
`canvas-<id>` so the attachment is honestly named `canvas-1.png`. The attachment id
prefix (`shot-1`) may stay or become `canvas-1`; the validator only requires a unique,
safe id. If a helper signature change would touch the browser pins, add a small wrapper
in the canvas module instead and keep the browser helper untouched.

### 7.5 Laziness and browser safety

- `src/engine/tools/canvas/index.ts`, `instances.ts`, `svg.ts`, and
  `src/engine/tools/surface/router.ts` must not statically import Playwright,
  `node:fs`, `node:path`, `node:url`, or `node:dns`.
- `render.ts` imports the engine lazily inside the renderer function, exactly like
  `browser/playwright.ts` loads Playwright through a non-literal specifier.
- Importing `src/engine/browser.ts` must not evaluate the Playwright graph. The package's
  browser-source test (`scripts/check-package-types.ts` / the browser graph walk) is the
  check.

---

## 8. Canvas registry lifecycle

### 8.1 Module and factory

`src/engine/tools/canvas/instances.ts`:

```ts
export type CanvasInstanceRegistryOptions = {
    configuration: CanvasToolConfiguration;
    render?: CanvasRenderer; // overrides configuration.render
};

export type CanvasInstanceRegistry = {
    start(input: { width: number; height: number; background: string }): Promise<{
        id: string;
        width: number;
        height: number;
        background: string;
        revision: 0;
        ops: 0;
    }>;
    list(): Promise<{ canvases: CanvasInstanceSummary[] }>;
    kill(input: { id: string }): Promise<{ id: string; killed: true }>;
    killAll(): Promise<{ killed: string[] }>;
    clear(input: { id: string }): Promise<{ id: string; cleared: true; revision: number }>;
    draw(input: { id: string; ops: CanvasOp[]; expects?: number; signal?: AbortSignal }): Promise<UserDrawResult>;
    render(input: { id: string; region?: ScreenshotTile; targetBytes: number; timeoutMs: number; signal?: AbortSignal }): Promise<FittedScreenshot>;
    dispose(): Promise<void>;
    size(): number;
};
```

`createCanvasInstanceRegistry(options)`.

### 8.2 State

- `entries: Map<string, CanvasEntry>`; `CanvasEntry = { id, scene, startedAt, queue, dead }`.
- `issued` starts at 0; `start` mints `canvas-${++issued}`. Never reuse a number for the
  life of the harness. A killed `canvas-2` means a later start is `canvas-3`.
- `maxInstances` default 8, floored to at least 1.
- `disposed` flag.

### 8.3 Queue

Each entry has a promise chain (`queue: Promise<void>`). `clear`/`draw`/`render` enqueue
work on that chain and return the task's promise:

- the stored chain catches rejections so one failed call does not poison the chain;
- the caller's promise still rejects with the original error;
- tasks run FIFO, so a draw after a clear sees the cleared scene, and a render sees a
  committed revision, never a half-applied batch;
- `kill` awaits the current chain, marks `dead`, removes the entry, and returns;
- `dispose` marks the registry disposed and clears the map; queued tasks may finish
  against their own captured entry, but a new call refuses.

### 8.4 Draw

Inside the queue:

1. If `disposed` or `entry.dead`, throw the disposed/unknown-id sentence.
2. If `input.signal?.aborted`, throw the cancelled sentence; nothing applied.
3. Validate the whole batch (§5.2). Any error → throw; nothing applied.
4. Check `expects` against `entry.scene.revision`; mismatch → throw naming the current
   revision; nothing applied.
5. Check `maxSceneOps` / `maxSceneBytes`; over → throw; nothing applied.
6. Append ops, increment `revision`, compute bounds/clipped, return the result.

### 8.5 Clear / render

- `clear`: inside the queue, replace the scene with a fresh one (same dimensions,
  background, ops `[]`), increment `revision`, return `{ id, cleared: true, revision }`.
- `render`: **inside the queue**, so no draw can interleave while the page is open. A
  render can be slow; a draw waits. That is the deterministic choice. The render calls
  the renderer session + `fitScreenshot`; close in `finally`.
- `kill`: `await entry.queue`, mark dead, delete, return. A pending render finishes
  first; a later call gets the unknown-id sentence.
- `killAll`: snapshot the entries and run `await Promise.all(snapshot.map(kill))`. The
  per-entry queue means each waits for its own work; the kills do not wait on each other.
  Return the ids.

### 8.6 Persistence and reset

- **No snapshot state.** Do not add a `canvases` field to `HARNESS_SNAPSHOT_VERSION`.
  A restored harness starts with an empty registry; `canvas list` is empty; an old
  `canvas-1` quoted by the restored transcript gets the unknown-id sentence. Document
  this in the description and in `knowledge.md`. The `userView` images already committed
  to the transcript are ordinary tool media and persist with the transcript (the media
  contract survives snapshot/restore); they are history, not a live canvas. Do not
  rehydrate a registry from them.
- **`harness.reset()` keeps the canvas.** The toolset closure is built once at
  construction, exactly like the browser toolset. A reset clears conversations and the
  enabled set but not the canvas scenes. Use `canvas clear`/`kill`/`killAll` for an
  explicit canvas reset. Pin this in a test.
- **`harness.dispose()` clears the canvas.** Push the toolset's `dispose` into
  `harnessDisposers` with label `canvas-instances`, after the browser disposer so the
  canvas renderer (if it shares the browser engine) is torn down first. The browser
  disposer runs in reverse registration order; register canvas after browser.
- There is no process-wide `closeCanvasInstances()`: a canvas has no external process.
  `dispose` just drops the scenes.

### 8.7 Cap and failure sentences

- `start` at the cap: `canvas keeps at most N live instances; kill one with action
  "kill" or action "killAll" before starting another.`
- unknown id: `canvas has no live instance "<id>"; action "start" opens one, action
  "list" reports the live ids.`
- disposed: `canvas cannot start an instance: this harness is disposed, and a disposed
  harness does not re-spawn canvases.`
- render without Playwright: the engine's install sentence (the browser family's
  existing text), not a new one.
- render failure: `userView could not render <id> (<detail>).` The draw itself already
  succeeded; a render failure never rolls it back.

---

## 9. Types, configuration, and public surface

### 9.1 `CanvasToolConfiguration` (`src/engine/types/index.ts`)

```ts
export type CanvasToolConfiguration = {
    // Live canvases one harness may hold. Default 8.
    maxInstances?: number;
    // Geometry ceiling for `start`. Default 4096 each.
    maxWidth?: number;
    maxHeight?: number;
    // Batch/scene bounds. Defaults 256 / 4096 / 1 MiB.
    maxOpsPerCall?: number;
    maxSceneOps?: number;
    maxSceneBytes?: number;
    // Encoding target for `userView`, the middle clause of clampTarget. 0/absent means
    // "no tool target beyond the media profile".
    maxBytes?: number;
    // Launch posture for the DEFAULT SVG rasterizer only: the same launch fields the
    // browser engine understands (binary / CDP endpoint / headed / concurrency / DNS).
    // A canvas-only deployment that shares a running Chromium sets `canvas.browser.endpoint`
    // here. `render` replaces the engine entirely.
    browser?: Pick<BrowserToolConfiguration, 'executablePath' | 'endpoint' | 'headless' | 'maxConcurrency' | 'dns'>;
    // The renderer seam: replaces the Playwright SVG rasterizer. Tests use a fake.
    render?: CanvasRenderer;
};
```

`HarnessConfiguration.canvas?: boolean | CanvasToolConfiguration` beside `browser`
(`src/engine/types/index.ts:5896` area). `true` means defaults; an object is the
configuration; absent/false means off.

### 9.2 Public types

Add to `src/engine/types/index.ts`:

- `CanvasAction`, `CanvasParameters`, `CanvasToolResult`
- `CanvasOp` union (`CanvasLineOp`, `CanvasRectOp`, `CanvasEllipseOp`,
  `CanvasPolygonOp`, `CanvasPathOp`, `CanvasTextOp`)
- `CanvasScene`, `CanvasInstanceSummary`
- `UserDrawParameters`, `UserDrawResult`
- `UserViewParameters`, `UserViewResult`
  (`{ surfaceId: string; revision: number; width: number; height: number }`)
- `CanvasRenderRequest`, `CanvasRenderSession`, `CanvasRenderer`
- `CanvasToolConfiguration`
- `CanvasInstanceRegistry`, `CanvasInstanceRegistryOptions`
- `SurfaceKind`, `SurfaceCapabilities`

`SurfaceEntry` / `SurfaceRouter` live in `src/engine/tools/surface/router.ts` (with
`createSurfaceRouter`) and are exported from the tool barrel, per §6.2.

`CanvasToolset` / `CanvasToolsetOptions` follow the browser family's placement: they
live in `src/engine/tools/canvas/index.ts` and are re-exported from the tool barrel, not
`types/index.ts`. `CanvasInstanceRegistry` is the public seam (the browser registry is
exported the same way) and may live in `tools/canvas/instances.ts` with a type-only
re-export from `types/index.ts` if the factory needs it.

Add to `HarnessToolRuntime` (`src/engine/types/index.ts:1561` area):

```ts
canvas: (context: ToolContext) => Promise<unknown>;
userDraw: (context: ToolContext) => Promise<unknown>;
userView: (context: ToolContext) => Promise<unknown>;
```

### 9.3 Exports

- `src/engine/tools/index.ts`: export `createCanvasToolset` plus its types
  `CanvasToolset` / `CanvasToolsetOptions`, `createCanvasTool`, `createUserDrawTool`,
  `createUserViewTool`, `createSurfaceRouter` plus the `SurfaceRouter` / `SurfaceEntry`
  types, `createCanvasInstanceRegistry`, `createPlaywrightCanvasRenderer`, the
  wire-name constants (`CANVAS_TOOL_NAME`, `USER_DRAW_TOOL_NAME`, `USER_VIEW_TOOL_NAME`),
  the id pattern, and the metadata fallbacks (`CANVAS_METADATA`, `USER_DRAW_METADATA`,
  `USER_VIEW_METADATA`).
- `src/engine/harness.ts` public barrel (~20239): export the same factories/constants
  beside `createBrowserToolset`.
- Update `BrowserToolsetOptions` / `BrowserToolOptions` with `surfaces?: SurfaceRouter`;
  `createBrowserToolset` passes it to `createUserClickTool` / `createUserTypeTool`.
- The canvas module must stay value-exported from `tools/index.ts` without a static
  Playwright import.

---

## 10. Harness registration and runtime wiring

### 10.1 Activation

- Add `case 'canvas': return false;` to the `activeDescriptors` switch beside `browser`
  (`src/engine/harness.ts:2014`). Canvas rows are registered on their own trigger, after
  the toolsets are built, exactly like the browser family.
- Extend the unknown-activation error sentence (`:2040`) with `canvas`.
- No `surfaces` activation in v1. `userView` is a canvas row.

### 10.2 Runtime object

Near `webOperations` (`:4822`), add:

```ts
const surfaceOperations: {
    canvas?: Tool;
    userDraw?: Tool;
    userView?: Tool;
} = {};
```

In the `runtime` object (`:4833`), add `canvas`, `userDraw`, `userView` closures that
read `surfaceOperations` and throw the "not configured" sentence when absent, exactly
like `screenshot`/`browser`/`userClick`/`userType`.

### 10.3 Browser toolset

- `const surfaces = createSurfaceRouter();` before the descriptor loop.
- `createBrowserToolset(browserConfiguration, { surfaces })`.
- `surfaces.register('browser', browserToolset.instances)`.
- The existing four-row registration loop stays; `userClick`/`userType` now receive the
  router through the toolset and accept `surfaceId`.
- No change to `screenshot`.

### 10.4 Canvas toolset

After the browser block (so a browser engine exists before the canvas renderer may share
it), add:

```ts
if (configuration.canvas !== undefined && configuration.canvas !== false) {
    const canvasConfiguration =
        configuration.canvas === true ? {} : (configuration.canvas as CanvasToolConfiguration);

    const canvasToolset = createCanvasToolset(canvasConfiguration, { surfaces });

    harnessDisposers.push({ label: 'canvas-instances', dispose: canvasToolset.dispose });

    surfaces.register('canvas', canvasToolset.instances);

    const canvasOperations: Record<string, Tool> = {
        canvas: canvasToolset.canvas,
        userDraw: canvasToolset.userDraw,
        userView: canvasToolset.userView
    };

    for (const [name, operation] of Object.entries(canvasOperations)) {
        const descriptor = descriptorsFor('canvas').find((row) => row.name === name);
        if (descriptor === undefined) continue;
        if (tools[name] !== undefined) continue; // host override wins
        if (name === 'canvas') surfaceOperations.canvas = operation;
        else if (name === 'userDraw') surfaceOperations.userDraw = operation;
        else surfaceOperations.userView = operation;
        registerDescriptor(descriptor, () => operation, {
            description: operation.description,
            tags: operation.tags,
            parameters: operation.parameters,
            visibility: operation.visibility
        });
    }
}
```

`createCanvasToolset(configuration, { surfaces, render? })` returns
`{ canvas, userDraw, userView, instances, dispose }`. It does **not** register the
registry: the harness does it explicitly (`surfaces.register('canvas', ...)`) beside the
browser registration, so the router's one-registry-per-kind rule is visible in one
place. The toolset creates `userView` with the canvas configuration (for `maxBytes`).

### 10.5 Toolset factory shape

```ts
export type CanvasToolsetOptions = {
    surfaces: SurfaceRouter;
    render?: CanvasRenderer; // overrides configuration.render
};

export type CanvasToolset = {
    canvas: Tool<CanvasParameters, CanvasToolResult>;
    userDraw: Tool<UserDrawParameters, UserDrawResult>;
    userView: Tool<UserViewParameters, ToolMediaEnvelope<UserViewResult>>;
    instances: CanvasInstanceRegistry;
    dispose: () => Promise<void>;
};

export const createCanvasToolset = (
    configuration: CanvasToolConfiguration = {},
    options: CanvasToolsetOptions
): CanvasToolset => {
    const instances = createCanvasInstanceRegistry({
        configuration,
        ...(options.render === undefined ? {} : { render: options.render })
    });

    return {
        canvas: createCanvasTool( configuration, { instances }),
        userDraw: createUserDrawTool({ surfaces: options.surfaces }),
        userView: createUserViewTool({ surfaces: options.surfaces, configuration }),
        instances,
        dispose: () => instances.dispose()
    };
};
```

`createUserDrawTool` / `createUserViewTool` resolve `surfaceId` through the router,
check the kind/capability, and call the canvas registry. They do not own lifecycle.

### 10.6 Descriptor files

New zero-import runtime entries:

- `src/engine/tools/runtime/canvas.tool.ts` — metadata fallback + registration
  `{ group: 'runtime', activation: 'canvas', mode: 'sync', order: 259,
  sessionBound: true, alwaysDeclared: false, listed: true }`; `execute` calls
  `harness.runtime.canvas(context)`.
- `src/engine/tools/runtime/userDraw.tool.ts` — same activation, order 260.
- `src/engine/tools/runtime/userView.tool.ts` — same activation, order 261.

Each is a literal copy of the §5 schema/metadata for the scanner and fallback; each
throws `... requires the live harness reference.` when `context.harness` is absent.
`scripts/check-package-tools.ts` asserts `dependencies === []`; do not import anything.

### 10.7 Descriptor scan / manifest

- `src/engine/core/tool-manifest.ts` is generated. Run `yarn tools:manifest` after the
  entries exist and commit the generated table.
- The browser-source graph must remain Playwright-free; the renderer's lazy import is the
  only path to it.
- `src/structure.test.ts` pins the manifest/config/tsconfig; update its expected
  descriptor count if it pins one.

---

## 11. Tests

All tests run through `yarn vitest run`; no raw `node`, no `ts-node`, no `tsx`.

### 11.1 Pure scene / SVG (`src/engine/tools/canvas/svg.test.ts`)

- exact SVG for one fixture per op type;
- background rect present/absent for `transparent`;
- text escaping (`<`, `&`, quotes);
- path charset rejection (`url(`, `javascript:`, `"`, `<`);
- color allowlist rejection (`url(...)`, `var(...)`, `expression(...)`);
- region viewBox and dimensions;
- z-order is array order.

### 11.2 Registry (`src/engine/tools/canvas/instances.test.ts`)

- start/list/kill/killAll/clear/dispose;
- ids monotonic, never reused; unknown-id sentence;
- cap default 8, configurable, floor 1; `start` at cap refuses and names the kill
  switches;
- disposed harness refuses start/draw/render;
- revision 0 on start, +1 per draw/clear;
- batch atomicity: one bad op applies nothing;
- per-type field refusals name the index/field;
- `maxSceneOps` / `maxSceneBytes` / `maxOpsPerCall` refusals;
- `expects` mismatch refuses; matching applies;
- queue order: draw after clear sees the clear; two draws append in order;
- render sees a committed scene, not a half-batch;
- kill awaits the queue and a later call is unknown;
- no media in draw results.

### 11.3 Renderer + userView

Files: `src/engine/tools/canvas/render.test.ts`, `userView.test.ts`.

- fake renderer session returns a fixture; `userView` returns `toolMedia` with one valid
  attachment (marker/name/mime/size/data), and the summary carries the revision and
  dimensions;
- `region` produces the region dimensions and the SVG viewBox; out-of-bounds region
  refuses with the canvas dimensions;
- `maxBytes` clamps to the media profile; the fitter ladder is driven (fake returns
  oversized images then a fit; assert the ladder calls);
- render failure is a `HarnessError` with the `userView`/canvas label; the draw result
  is unchanged;
- browser id refuses and names `screenshot`; game id refuses;
- no base64 in the `tool_result` event (the existing media tests pin the descriptor
  projection).

### 11.4 Surface router (`src/engine/tools/surface/router.test.ts`)

- register browser/canvas; duplicate register throws;
- resolve valid ids; malformed id names the shape;
- game id refuses "not implemented";
- unconfigured kind refuses naming the configuration key;
- capabilities table exact.

### 11.5 Tool contracts

- `canvas` per-action refusals, defaults, metadata, tags, order 259, sessionBound true;
- `userDraw` schema/body, batch, no media, order 260;
- `userView` schema/body, media, order 261;
- `userClick`/`userType` alias: `browserId` only is unchanged; `surfaceId:
  "browser-1"` works; both/neither refused; canvas id refuses with the capability
  sentence; result keeps `browserId`;
- static metadata and configured metadata agree; the scanner sees the new entries.

### 11.6 Harness (`src/engine/harness.canvas.test.ts`)

- `harness({ canvas: true })` registers `canvas`, `userDraw`, `userView`; without it none;
- `harness({ browser: true })` still registers the four browser tools and the
  `surfaceId` alias works; browser-only has no canvas tools;
- `harness({ canvas: true, browser: true })` shares one router; a `canvas-1` id is
  refused by `userClick` and a `browser-1` id by `userDraw`;
- reset keeps the canvas; dispose clears; a disposed harness refuses;
- no snapshot field; restore starts empty; old id refuses;
- the runtime closures throw "not configured" when a source row is dispatched without
  the toolset (the lane-worker safety case).

### 11.7 Context trimmer (`src/engine/plugin/context-trimmer.test.ts`)

Add to the duplicate fixture family (near the existing duplicate fixtures around
`:5556`/`:5654`). Set `dropDuplicateCalls: true` explicitly in these fixtures: the
shipped default is `false` (`DROP_DUPLICATE_CALLS_DEFAULT`, plugin line 792), so a test
that relies on the ambient default would silently test nothing.

- **DUP-VIEW:** turn 1 `userView({surfaceId:"canvas-1"})` → completed with media;
  turn 2 `userDraw({surfaceId:"canvas-1", ops:[...]})` → completed text;
  turn 3 `userView({surfaceId:"canvas-1"})` → completed with media.
  With `duplicatesOnly` and `duplicateTurns: 0`, the older `userView` unit is withheld
  and the newer one is kept; the `userDraw` unit stays (different fingerprint). Also
  assert the shipped-default (`duplicateTurns: 2`) result as the trimmer actually
  produces it — the requirement is that identical views are deduplicated and the newest
  is kept, not a particular keeper count. Do not change the default to make the test
  easier.
- **DUP-VIEW-REGION:** a different `region` is not a duplicate.
- **DUP-DRAW:** two `userDraw` calls with different `ops` are not duplicates; a repeated
  `userDraw` with identical args is a duplicate (the same rule as any tool).
- **NO MEDIA ON DRAW:** assert the `userDraw` result has no `attachments`; this is the
  §2 rule. If a future change adds media, this test fails.

If the trimmer's candidate classification does not admit the `userView` unit, fix the
classification (the result is a healthy completed unit with media), not the tool.

### 11.8 Server catalogue / toolbox / boot

- `src/server/harnesses/canvas.test.ts`: rows always listed; enabled → `canvas`/
  `userDraw` available; `userView` available only when Playwright resolves; enabled but
  no Playwright → `canvas`/`userDraw` available, `userView` unconfigured with the engine
  hint; disabled → all three unconfigured with the opt-in hint; all three
  `sessionBound: true`; the call map adds tools exactly when available.
- `src/server/harnesses/boot.test.ts`: `toolbox.canvas: true` enables; `false`
  disables; `sharedToolbox: true` does not enable (false floor); a card that lists a
  canvas name with `canvas: false` is refused; a card's recorded `creation.toolbox.canvas`
  outranks the deployment floor; the boot signature changes with the canvas posture.
- `src/server/harnesses/presets.test.ts`: the live cards' `environmentTools` include the
  three canvas names next to the four browser names; `chat` lists none; exact lists.
- `src/server/harnesses/toolbox-sources.test.ts` / `tools.test.ts`: `declaredToolboxNames`
  projection; `createToolboxHarness` forwards `canvas`.
- `src/server/harnesses/registry.test.ts`: restore re-derives the canvas posture from the
  environment list and rebuilds with it.
- `src/server/api.test.ts`: sessionless `POST /api/v1/tools/canvas_start` → 403; the detail
  read reports `execution.scope: 'session_required'`; the list read reports
  `session_bound: true`.
- `src/server/workers/capability.test.ts`: `LOCAL_RUNTIME_METHODS` includes `canvas`,
  `userDraw`, `userView`; the lane classifier accepts them.

### 11.9 Package / structure

- `yarn typecheck` (manifest checks + `tsc --noEmit`);
- `yarn vite-node scripts/check-package-tools.ts` (zero-import entries);
- `yarn tools:manifest:check`;
- `src/structure.test.ts` (manifest/config/tsconfig/paths);
- `scripts/check-package-types.ts` browser graph: no static Playwright/Node import.

### 11.10 Full suite

`yarn vitest run` green. The browser family's existing tests must stay green, especially
`screenshot-live.test.ts` / `harness.browser.test.ts` after the attachment-helper
extraction.

---

## 12. Server, catalogue, toolbox, and lane-worker integration

The canvas family is a second environment-backed capability, so it must walk the same
server path the browser family walks. Use `src/server/harnesses/browser.ts` as the
template; the differences are stated below.

### 12.1 New `src/server/harnesses/canvas.ts`

- `CANVAS_TOOL_NAMES = [CANVAS_TOOL_NAME, USER_DRAW_TOOL_NAME, USER_VIEW_TOOL_NAME]`.
- `CANVAS_UNCONFIGURED_HINT`: "Canvas tools are not enabled on this server. Set
  `canvas: true` and restart the harness server. `canvas` and `userDraw` need no browser;
  `userView` needs the optional `playwright` package and `yarn playwright install
  chromium`."
- `CANVAS_VIEW_ENGINE_MISSING_HINT`: "Canvas drawing is enabled, but `userView` needs the
  optional `playwright` package and Chromium. Install it and run
  `yarn playwright install chromium`, then restart; `canvas` and `userDraw` still work
  without it."
- `createCanvasCatalogueRows(options?: { enabled?: boolean; configuration?:
  CanvasToolConfiguration })`:
  - create ONE `const surfaces = createSurfaceRouter()`.
  - when `enabled`, build `const toolset = createCanvasToolset(configuration, { surfaces })`
    and call `surfaces.register('canvas', toolset.instances)`. Building the toolset loads
    no Playwright; only `userView` does, lazily.
  - `canvas` and `userDraw` rows are `available` whenever enabled, with the toolset's
    tools. They need no Chromium.
  - `userView` is the one family member with a deployment dependency: its row is
    `available` only when enabled AND `isPlaywrightInstalled()`; otherwise it is
    `unconfigured` with `CANVAS_VIEW_ENGINE_MISSING_HINT` and no tool enters the call
    map. The row is still listed with `sessionBound: true`. Reuse the browser family's
    `isPlaywrightInstalled` probe from `./browser`/`./playwright-probe`; do not add a
    second probe.
  - rows:
    - `canvas`: available when enabled; tool present when enabled.
    - `userDraw`: same.
    - `userView`: available only when enabled AND `isPlaywrightInstalled()`; tool present
      only in that state.
  - all three `sessionBound: true`; `execution.scope: 'session_required'` is projected
    from that flag by the existing read path.
  - descriptions/tags/parameters from the metadata fallbacks/configured operation.
- The catalogue rows are always listed in both states, like the browser rows.

### 12.2 `src/server/harnesses/index.ts`

- `ToolCatalogueOptions.canvas?: CanvasCatalogueRows`.
- `const canvas = options.canvas ?? createCanvasCatalogueRows();`
- Push `canvas.entries` after the browser rows, with the same duplicate-name check.
- Add `canvas.tools` to the call map.

### 12.3 `src/server/harnesses/toolbox.ts` and `types.ts`

- `HarnessToolboxDefaults.canvas?: boolean | CanvasToolConfiguration`.
- `ToolboxHarnessConfiguration.canvas?: boolean | CanvasToolConfiguration`.
- `const useCanvas = configuration.canvas !== undefined && configuration.canvas !== false;`
- Forward `canvas` into `liveConfiguration` verbatim when enabled (like `browser`).
- `declaredToolboxNames` adds `... (canvas ? CANVAS_TOOL_NAMES : [])` after the browser
  names. The order is the kernel's: browser 255-258, canvas 259-261.
- The canvas floor is **false**, never `sharedToolbox`, for the same deployment-
  dependency reason as browser. Note in the comment that `canvas`/`userDraw` don't need
  Chromium but `userView` does; the family is still one switch.

### 12.4 `src/server/harnesses/boot.ts`

Mirror the browser posture exactly:

- `optionalCanvas(value, where)` validates `boolean |
  CanvasToolConfiguration` (the configuration object is opaque here, like browser).
- `resolveToolbox` reads `source.canvas` or it is lost (the same silent-drop bug class).
- `resolvePresetDeclaration`: `statedCanvas`, `recordedCanvas` (from
  `creation.toolbox.canvas` for a profiled creation), `cardCanvas`.
- `wantsCanvasRows` is true when `environmentTools` lists ANY of the three canvas names,
  the same `some` rule as the four browser names.
- The contradiction rule: a stated canvas name list and a `canvas` posture that disagree
  is a configuration error; the sentence names `CANVAS_TOOL_NAMES`.
- The inheritance chain: `wantsCanvasRows === false` → `false`; otherwise
  `cardCanvas ?? bootToolbox.canvas ?? wantsCanvasRows ?? false`.
- Materialize `canvas` in the returned toolbox.

### 12.5 `src/server/harnesses/registry.ts`

The restore path re-derives the posture from `environmentTools` for the browser family.
Add the canvas counterpart: if the restored `environmentTools` names any canvas row, the
rebuilt `toolbox.canvas` is `true` (or the recorded configuration); otherwise false. The
canvas family is one switch, so the `some` rule is correct.

### 12.6 Presets

Add `canvas: true` to the same shipped live cards that set `browser: true`, and add the
three canvas names to their `environmentTools` lists beside the four browser names.
`chat` stays `canvas: false` and lists none. Update the exact-list tests. If a card
declares `browser` as an object (launch posture), declare `canvas: true` separately;
there is no shared posture object.

### 12.7 Lane worker

- `src/server/workers/capability.ts` `LOCAL_RUNTIME_METHODS` add `canvas`, `userDraw`,
  `userView` after the four browser doors. They are lane-local because the registries
  live in the session's harness.
- `src/server/workers/lane-worker-loop.ts`'s runtime-key classifier reads that list; no
  second name list is introduced.
- Mirror `browser` in the lane boot wire (`HarnessToolboxDefaults` serialization and any
  `browser` key in the worker protocol) so a lane-hosted session receives the canvas
  posture. Grep `browser` in `src/server/workers` and `src/server/protocol.ts`; every
  place that carries the browser family needs the canvas counterpart, with the same
  three-state semantics.
- Acceptance: a lane-hosted session can call `canvas start` and `userDraw`; the frame is
  not proxied/refused.

### 12.8 `src/server/api.ts`

No code change. The rows set `sessionBound: true`; the existing gate at `../api.ts:2911`
answers 403 for a sessionless canvas call. Add the test in §11.8.

---

## 13. Task list

Each task names the files it touches and the check that closes it. Work in order; the
pure scene first, the registry second, the tools third, the server last.

1. **T1 — Types and configuration.** Add §9 types to `src/engine/types/index.ts`;
   `HarnessConfiguration.canvas`; `HarnessToolRuntime` keys. *Closing check:* `yarn
   typecheck` (only type errors from not-yet-existing modules are acceptable at this
   stage; do not leave them at the end).
2. **T2 — Pure SVG scene.** Add `src/engine/tools/canvas/svg.ts` and its test. *Closing
   check:* `yarn vitest run src/engine/tools/canvas/svg.test.ts`.
3. **T3 — Registry.** Add `src/engine/tools/canvas/instances.ts` with §8 semantics and
   `instances.test.ts`. Use a fake renderer for render cases. *Closing check:* the focused
   test file green; no media in draw results.
4. **T4 — Renderer seam.** Add `src/engine/tools/canvas/render.ts`, the default lazy
   Playwright renderer, the fake-session test, and the `fitScreenshot` label hook.
   *Closing check:* render tests green; the browser `fit.test.ts` still green.
5. **T5 — Attachment helper extraction.** Move `encodeBase64`/`extensionFor`/
   `attachmentFor` to `src/engine/tools/browser/media.ts`; update `browser/index.ts`.
   *Closing check:* `screenshot-live.test.ts` and `harness.browser.test.ts` green;
   attachment bytes unchanged.
6. **T6 — `canvas` tool.** Add `src/engine/tools/canvas/index.ts` (canvas factory,
   metadata, description, tags) and the `runtime/canvas.tool.ts` entry. *Closing check:*
   tool tests green; order/sessionBound/visibility pinned.
7. **T7 — `userDraw`.** Add the factory and `runtime/userDraw.tool.ts`; batch
   validation, surface dispatch, no media. *Closing check:* tool tests green; the
   no-media assertion passes.
8. **T8 — `userView`.** Add `src/engine/tools/surface/index.ts` `createUserViewTool` and
   `runtime/userView.tool.ts`; media result, region, maxBytes, browser/game refusals.
   *Closing check:* `userView.test.ts` green; the `tool_result` descriptor path is
   tested.
9. **T9 — Surface router.** Add `src/engine/tools/surface/router.ts` and its test; wire
   the capability table. *Closing check:* router tests green.
10. **T10 — `userClick` / `userType` alias.** Update the two runtime entries and the
    configured factories in `browser/index.ts`; add the alias/refusal tests. *Closing
    check:* existing instance-tools tests green plus the new alias cases.
11. **T11 — Harness wiring.** Add `createSurfaceRouter`, the canvas toolset block, the
    runtime closures, the `canvas` activation case, the disposer, and the public
    exports. *Closing check:* `harness.canvas.test.ts` green; `harness({ canvas: true })`
    registers exactly the three rows.
12. **T12 — Descriptor/manifest.** Generate the tool manifest; ensure the runtime entries
    are zero-import. *Closing check:* `yarn tools:manifest:check` and
    `yarn vite-node scripts/check-package-tools.ts`.
13. **T13 — Context trimmer dependency, tests, and docs.** Add §11.7 fixtures **with
    `dropDuplicateCalls: true` explicitly**; add the §2 note to the `userView`
    description and the future `knowledge.md` canvas section. Then make the dependency
    real where the preset owns the plugin configuration: enable
    `dropDuplicateCalls: true` in the canvas-enabled preset's `context-trimmer` settings
    (or, if the preset does not own those settings, document the operator setting and
    the trade-off in the same section). Do **not** flip the global
    `DROP_DUPLICATE_CALLS_DEFAULT` in this pass; that is the 2026-11-15 posture brief's
    decision. *Closing check:* the focused trimmer test green with the setting; the
    duplicate view is withheld and the `userDraw` unit stays; a preset test pins the
    canvas preset's trimmer setting or the docs name the operator setting.
14. **T14 — Server catalogue.** Add `src/server/harnesses/canvas.ts`, wire
    `createToolCatalogue`, add `canvas.test.ts`. *Closing check:* the catalogue test
    green; `session_bound: true` on all three rows.
15. **T15 — Server toolbox/boot/registry/presets.** Mirror the browser posture in
    `toolbox.ts`, `types.ts`, `boot.ts`, `registry.ts`, `presets.ts`; update the exact
    list tests. *Closing check:* `boot.test.ts`, `presets.test.ts`, `registry.test.ts`,
    `tools.test.ts` green.
16. **T16 — Lane worker.** Add the three local runtime methods and the canvas posture to
    the lane boot wire; add the capability test. *Closing check:* a lane-hosted session
    calls `canvas start`/`userDraw`; `capability.test.ts` green.
17. **T17 — API gate.** Add the sessionless 403 test for `canvas_start` and the detail
    `execution.scope` assertion. *Closing check:* `api.test.ts` green.
18. **T18 — Docs.** Update `README.md`'s tool catalogue/`user*` table and add a
    `knowledge.md` section ("Canvas toolset: retained vector surfaces, and why
    userDraw returns no image") after the code lands. Update `docs/tasks/README.md`
    index. *Closing check:* the docs describe the shipped behavior and the §2 rule.
19. **T19 — Full verification.** Run `yarn typecheck`, `yarn vite-node
    scripts/check-package-tools.ts`, `yarn vitest run`, and the package runtime/tool
    checks the package's `prepublishOnly` runs. *Closing check:* all green; no browser
    regression.

---

## 14. Acceptance criteria

An implementing agent is done when all of these are true:

1. `harness({ canvas: true })` registers `canvas`, `userDraw`, `userView`; a default
   harness registers none; `harness({ browser: true })` keeps the four browser tools and
   no canvas tools.
2. `canvas start` returns `canvas-1` (or the next id), dimensions, background, revision
   0, ops 0; `canvas list` reports it; `canvas kill`/`killAll` remove it; `canvas clear`
   empties it and bumps the revision.
3. `userDraw({ surfaceId: "canvas-1", ops: [...] })` applies a batch atomically and
   returns `{ applied, revision, sceneOps, bounds, clipped }` with **no attachments**.
4. `userView({ surfaceId: "canvas-1" })` returns one valid image attachment plus the
   `{ surfaceId, revision, width, height }` summary; the transport sends the image as a
   labelled user part; no base64 in the event.
5. Two `userView` calls with identical arguments are duplicate units; with
   `dropDuplicateCalls` on, the older is withheld and the newer is kept. The shipped
   default is **false**, so the acceptance test passes `dropDuplicateCalls: true`
   explicitly. `userDraw` calls with different ops are not duplicates. This is pinned
   offline, not inferred.
6. `userDraw` with `browser-1` refuses and names `userClick`/`userType`/`screenshot`;
   `userClick`/`userType` with `canvas-1` refuses and names `userDraw`;
   `userView` with `browser-1` refuses and names `screenshot`.
7. `userClick`/`userType` still accept `browserId` byte-identically; `surfaceId:
   "browser-1"` works; both/neither is refused.
8. `canvas` works without Playwright; `userView` fails with the install sentence when
   Playwright/Chromium is absent. `canvas`/`userDraw` never load the engine.
9. The cap, unknown-id sentence, disposed refusal, reset-keeps, dispose-clears, and
   no-snapshot behaviors are pinned.
10. The server lists the three canvas rows in both states; `canvas`/`userDraw` are
    available when enabled without Playwright; `userView` is unconfigured with the engine
    hint; all three are session-bound and a sessionless `canvas_start` is 403.
11. A lane-hosted session can call the three tools locally.
12. `yarn typecheck`, `yarn vite-node scripts/check-package-tools.ts`,
    `yarn tools:manifest:check`, and `yarn vitest run` are green.

---

## 15. Not tested / open decisions

These are deliberately left to the implementing pass or a later one:

- **Live Chromium renderer smoke.** The offline suite uses `CanvasToolConfiguration.render`.
  A live smoke test (one canvas, one rect, one `userView`) is optional but recommended
  in the style of `playwright.smoke.test.ts`; it must not run in the default suite.
- **Real provider vision cost.** The duplicate-rule economy is pinned offline with the
  trimmer planner. The actual token cost of a canvas image at a provider is not measured
  here; the design assumes one image per current view, not the whole history.
- **Durable canvas state.** v1 is ephemeral by decision D6. If a later pass snapshots
  scenes, it must persist the id counter too (otherwise `canvas-1` can be re-minted over
  an existing scene) and bump `HARNESS_SNAPSHOT_VERSION`. Do not half-persist.
- **Browser `userView`.** v1 refuses a browser id. A future `surfaces` camera can reuse
  the browser registry's `capture` and the same duplicate-rule argument; it should not
  add a second media contract.
- **Game surfaces.** The `game-` kind is reserved in the router and refused. A real game
  surface needs a concrete state/step contract; a real-time game does not fit the
  per-call tool loop. Do not design it from this entry.
- **Undo/redo.** The op log supports it; not v1. If added, keep the history bounded and
  make a batch the undo unit.
- **Text font availability.** Generic families only. Chromium's font stack may render
  differently across hosts; the renderer must not load a font from a URL. A future
  bundled font is a deployment decision, not a tool argument.
