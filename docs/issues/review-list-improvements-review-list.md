# 0007 — Improvements review list (not gaps)

> **Status:** Open — **re-verified row by row on 2026-12-05** against the tree as it stands: **13 rows
> closed and deleted outright** (the UTF-16-unit and `recordLabel` refusals, the tool-less `chat` PATCH
> posture, the README mount/restore-repair sentences, the `getOnly` boundary, the two SSE writers — now
> one —, the `ids` dedup, the `frontend/index.ts` barrel row (obsolete: the client left this package),
> the `webfetch` header bounds, the `declaredBytes` disclosure, the filename-extension append, the
> Exa-gated `category` guards, and the typecrate "two built-ins" row), **15 rows narrowed or corrected in
> place** (each names this date and states the half that closed), **24 of the 39 live rows left exactly as
> filed**; all ten `### Refuted as filed` refutations were re-checked and still hold (the table gained
> **0039**'s refutation later on 2026-12-05). The five live cross-references this banner named —
> **0017, 0026, 0037, 0038, 0039** — were all dispositioned later that day: 0017/0026/0037/0038
> closed as implemented and independently accepted, 0039 refuted as filed; **no live numbered
> cross-reference remains** (see the **Closure update — 2026-12-05** at the end). **0023** closed
> 2026-11-25 with the F8 delegate-diagnostics pass and **0036**'s file is deleted with its surviving
> notes held here — and `DELEGATE_FLOOR` 16,101 in the 2026-11-26 section below is that date's
> figure (**17,389** today). The evidence for this pass is the
> **Update — 2026-12-05** section at the end of this file. Earlier: re-audited and reduced on
> **2026-11-26** against the tree as it stands (the
> delegate / agents-control defects in `docs/tasks/2026-11-26-delegate-defects-verified-fix-list.md`):
> the Contract P1 `delegate` description row is cut to its surviving **pending-placeholder** half (the
> "neither names … the `invocationId`/`threadId` it carries" clause is refuted and deleted outright,
> because both description forms now name the two ids as HANDLES); three IT3 claims are recorded as
> refuted in the `### Refuted as filed` table (the `threadSend` "a run is in flight" refusal, IT3's own
> two retractions, and the `agentManage` `64 / 7 / 57` arithmetic); and one advisory sentence landed in
> `delegate`'s `timeoutMs` description — **prose only**, no bound and no behaviour change, and it opens
> no row. Every cite in this file is one directory move stale (`src/tools/…` and `src/core/…` are now
> `src/engine/tools/…` and `src/engine/core/…`); the row above was re-anchored, the rest were not — that
> banner still governs every row the 2026-12-05 pass did NOT touch, and not the rows it did (see that
> Update's closing anchor-policy bullet). The
> evidence for this pass is the **Update (2026-11-26)** section at the end of this file. Earlier:
> reduced again on **2026-11-17** against the tree as it stands after the
> records-receipt, change-window and running-row-age work (0008-0012 and M1): three rows closed and
> deleted (the mixed-batch receipt row, the change-feed floor-and-blind-spot row, and the
> "`oldestAvailableRev` is undocumented in `knowledge.md`" row — the prose landed, with the
> `storeRev + 1` vs `1` split, the `droppedEvents` gate and the cross-collection disclosure), and one
> Code-health row cut to its surviving halves (the stale engine comment is gone; the drifted cites and
> the missing exact-wording pins are not). The evidence for all four is the **Update (2026-11-17)**
> section at the end of this file. Earlier: audited and pruned on **2026-11-16** against the current
> tree: four rows closed
> and deleted (two Contract, one Documentation, one Packaging), the surviving residuals of every
> issue deleted in that sweep folded into the sections below as their own one-or-two-line rows, each
> tagged **"(ex-00NN, closed 2026-11-16)"** so it does not read as a live cross-reference, and one
> live gap added that no surviving issue owns (the search-side transport-cause collapse, the
> `websearch/request.ts` half of ex-0015). The only live cross-references left were **0017, 0023,
> 0026, 0032** — 0032 closed 2026-11-26 with the `toolActivity` tally, so the live set is now
> **0017, 0023, 0026** and its surviving notes are the Operations journalled-child row and the
> 2026-11-26 correction row. Earlier: extended on 2026-11-10 with the web-tools stress test (search / fetch /
> download): five items became 0012-0016 (all closed 2026-11-16) and the rest are below; extended on
> 2026-11-09 with the records-store stress-test findings that are doc fixes or wording, not gaps (the
> four that are gaps became 0008-0011, also closed 2026-11-16); reduced earlier the same day (closed
> parts deleted; the Security-P2 `.env` item trimmed to the escape hatch that is still undocumented);
> for the package owner to triage
> **Severity:** Review list
> **Area:** cross-cutting
> **Date opened:** 2026-11-02

Everything below was found in the same review pass as the ex-0001–0006 capability issues (closed
2026-11-16) but is **not** a capability gap: each item is a decision, a cleanup, a doc fix, or an
ergonomics change. They were listed separately so the capability work was not held hostage to
judgement calls; since every one of those issue files is now deleted, the surviving halves of that
work live here as their own rows.

Priority vocabulary: **P1** = cheap and prevents a consumer making a wrong assumption; **P2**
= worth scheduling; **P3** = tidy-up.

## Contract and types

| P | Item | Evidence | Suggested action |
|---|---|---|---|
| P1 | `HarnessError` now carries a stable machine `code` (+ `details`, `name = code`) but still no HTTP `status`, so every library validation failure thrown inside a host route (bad tool name, `createThread` on an unknown agent, a construction-time provider error) still maps to **HTTP 500** in the package's own classifier, and in any host that copies it. The sibling error classes carry `.status`, and a coded rejection can be branched on by `code` — but nothing maps code→status. (The "carries no status **or code**" half of this item closed 2026-11-09 under the records engine's stable machine-code convention, established when every engine rejection gained a coded error: `HarnessError` gained `code`/`details` and `toErrorInfo` passes `code` through when present.) | `src/util/errors.ts` (the class body: `code?` at `:21`, `details?: unknown` at `:24`, and **no** `status` member anywhere in the file — grep 0 hits; `toErrorInfo` adds `code` only when present), `src/server/api.ts`'s classifier reports `error.status` for the sibling classes at `:5682` and `:5695` and everything else falls to `status: 500` at `:5712` (re-anchored 2026-11-16: the former `:4888-4928` cites have drifted) | Add an optional `status` to `HarnessError` (or a documented code→status map), or state in README that hosts must map codes themselves. |
| P2 | A standalone `agent.turn()` caller reads per-request `usage` only from the `done` event's message; the per-request `usage` **event** is a harness-level synthesis, which is easy to miss when writing an endpoint. | `src/types/index.ts:762-777` (`AgentStreamEvent` = `text` \| `reasoning` \| `retry` \| `done` \| `error` — no `usage`) vs the harness-level `{ type: 'usage' }` event, the only one in the file (re-anchored 2026-11-16 from `:561-577`/`:2637`) | One paragraph in README "Retries"/usage section, or add `usage` to the agent-level event union. |
| P3 | `HarnessUsage` uses `input`/`output`/`total`/`cached` while OpenAI-compatible hosts speak `prompt_tokens`/`completion_tokens`/`total_tokens`. Intentional, but every consumer writes the mapping. **Narrowed 2026-12-05:** the consumer cite is deleted — `distribution/chat-assistant` no longer exists in this workspace, so the row rests on the missing helper alone, which is the half that was always the ask. | `src/engine/types/index.ts:398-411` (`HarnessUsage`: `input`/`output`/`total` + optional `cached`; re-anchored 2026-12-05); no `usageFromOpenAI`/`toOpenAIUsage` anywhere in this package (grep → 0 matches), and the only reader of the OpenAI spelling is the transport's PRIVATE mapping at `src/engine/transport/openai.ts:920-930` (`prompt_tokens`/`completion_tokens`/`total_tokens` → `input`/`output`/`total`), which is not exported — so there is nothing for a host to reuse | Ship a `usageFromOpenAI`/`toOpenAIUsage` pair in `shared`, or state the rename rule in README "Tool names"-style prose. |
| P3 | A snapshot deliberately holds no provider config or credential, so a host must persist `baseURL`/`model` beside it. Stated once in a type comment — and still ONLY there (re-verified 2026-12-05: `grep -c "no provider configuration" README.md knowledge.md` → **0 / 0**). | `src/engine/types/index.ts:5662` ("no provider configuration, API key, header, or other credential"; re-anchored 2026-12-05 from the pre-reorg `src/types/index.ts:3431`); `src/server/persistence.ts`; `HARNESS_SNAPSHOT_VERSION` is defined at `src/engine/core/snapshot.ts:109`, value **3** — **corrected 2026-12-05: the row said 2**, at the pre-reorg `src/core/snapshot.ts:87` — and re-exported from `src/harness.ts` (the version's own break is argued at `src/engine/core/snapshot.ts:105-108`) | Say the same in README's persistence section, where a host will look. |
| P1 | The records `counts.total` changes unit between the two shapes of the same call: on an unscoped read it is the **collection count**, on a scoped read the **record count** — same key, no disambiguation, and the unscoped `page {offset:0, limit:20, hasMore:false}` and `storeRev: 0` are inert beside a list of 60+ names. | `src/core/records.ts:3367-3372` (`listCollections` at `:3367`, `counts: { total: names.length }` at `:3372`, its default `page` and `storeRev: 0` a line or two below) vs the scoped record-count projection the same module builds for a one-collection read (re-anchored 2026-11-16 from `:3139-3151`; the scoped projection's `:3033-3041`/`:356` cites were **not** re-located this pass) | Rename to `counts.collections` on the unscoped shape (or drop `counts`/`page` there and say so), so one key never means two things. |
| P1 | `toolCancel`'s release **races the child**: a child that answers a moment after the release reports `status: 'completed'` with **no** `error`, and `callCancelled: true` is the only marker that the caller let go — AC2's third cause (a caller-aborted child) still has no discriminator on the result type. **Narrowed 2026-12-05:** the half "`callCancelled` is asserted exactly once in the suite" is **closed and deleted** — it is now asserted at TWO sites, both the cancelled shape (`src/engine/harness.delegation.test.ts:2214`, `:2315`); what stays open is that NEITHER pins the answered-after-release branch this row names (completed + no `error` + the marker), because both cases end in a cancelled answer. (ex-0021, closed 2026-11-16.) | `src/engine/harness.ts:6870-6878` (re-anchored 2026-12-05: `record.status === 'completed' ? undefined : …` plus `{ …envelope, callCancelled: true }`), `src/engine/types/index.ts:1889-1894` (`callCancelled?: boolean`, "its absence never means 'not cancelled'"; re-anchored from the pre-reorg `src/types/index.ts:1424-1431`), the two assertions at `src/engine/harness.delegation.test.ts:2214`, `:2315` | Pin the answered-after-release shape (completed + no `error` + `callCancelled: true`) with a test, and either add a `caller-aborted` discriminator to `HarnessDelegationResult` or say in the description that `callCancelled` is the only signal. |
| P1 | The catalogue / zero-subagent `delegate` description teaches a **smaller** contract than the allowlist description the model actually reads: it carries **no pending-placeholder paragraph**, so a caller that only ever sees the catalogue row never learns that a delegation's first tool message may be a `{ status: "pending", … }` receipt instead of the envelope. (ex-0024, closed 2026-11-16.) **Reduced 2026-11-26** — the clause "neither names … the `invocationId`/`threadId` it carries" is deleted outright: both description forms now name the two ids as HANDLES, so that half is refuted (evidence below; refutation recorded in the Update section). | Cites re-anchored 2026-11-26 **by symbol** — the whole `src/tools/` + `src/core/` tree this row was filed against now lives under `src/engine/`. `src/engine/tools/runtime/delegate.tool.ts:142-143` (the base `description:` — it already says "The envelope names two HANDLES: `threadId` is the conversation the child ran in … and `invocationId` is what agentResult pages by", and a whole-file grep for `pending` matches ONLY `:186` — the `timeoutMs` **property** text, not the tool description — and `:283` — the entry's own allowlist template; so the base tool description genuinely carries no placeholder sentence) vs the "DELIVERY: … `{ status: "pending", callId, name, invocationId, threadId, elapsedMs, note }` paragraph at `src/engine/tools/runtime/delegate.tool.ts:283`, hand-duplicated at `src/engine/core/metadata.ts:250`; `src/engine/core/tool-manifest.ts` carries the base text verbatim (it is generated from that literal by `yarn tools:manifest`, and `src/engine/core/tool-discovery.test.ts` pins it byte-identically) | Give the base form the placeholder paragraph (or point at it), regenerate with `yarn tools:manifest` and verify with `yarn tools:manifest:check`, and pin the wording the way `src/engine/core/metadata.ownership.test.ts` pins the rest of the delegate prose. |
| P2 | Delegation identity has three steps and only the first two are proof: the discovery fallback's step 3 — the set-difference "new since dispatch" — is still discovery and can adopt a **concurrent same-agent run**; it is unpinned. **Reduced 2026-12-05:** the second half of this row — "the 64-record live-eviction envelope test is also still owed" — is **closed and deleted**: that case was written on 2026-11-26 (70 live runs through the ring, with the evicted id's refusal asserted at `src/engine/harness.agent-results.test.ts:1885-1889`), and the neighbouring no-ledger-record branch is pinned whole at `:2481-2512` against the source, with its unreachability argued in the test's own comment. (ex-0029, closed 2026-11-16.) | `src/engine/harness.ts:7246` (re-anchored 2026-12-05 — the fallback's `records.find(record => !knownInvocations.has(record.invocationId))`, reached after the owned-by-pair lookup at `:7240-7244`), `src/engine/harness.agent-results.test.ts:1868` (`retains at most 64 results and snapshot restores that bound`) | Replace the set-difference with an identity handed back by the dispatch, or pin the race with a concurrent-run test. |
| P2 | A **restored** record carries no `parentScope`/`parentCallId`, while `delegatedRecordOf` matches on exactly that pair — so pair-addressed doors (the `delegate` envelope, `agentResult`'s parent lookup) go quiet after a reload even though the record is back. (ex-0027 / ex-0033, closed 2026-11-16.) | `grep -c "parentScope" src/core/snapshot.ts` → **0**; `src/harness.ts:14290-14345` rebuilds only `partialContent` (`:14330-14336`), `cancelledAtMessage`, `stopReason` and `threadId` (`:14344`); `src/harness.ts:4716-4723` (`delegatedRecordOf` skips a record when `record.parentCallId !== parentCallId \\|\\| record.parentScope !== parentScope`); `src/harness.agent-results.test.ts:1184` pins the 64-record bound with **completed** rows only | Persist the pair on the snapshot record and restore it (the projection-idempotence argument that carries `threadId` applies verbatim), then extend the agent-results suite to reach a restored record by pair. |
| P3 | `partialContent`'s `min: 1` snapshot reader bound is load-bearing for "absent means silent". **Reduced 2026-12-05 to its residue:** the BOUND is now documented where a contributor reads it (`knowledge.md:3409` states the answer stays ABSENT rather than becoming a synthetic `""`, "which is what keeps the reader's `min: 1` bound meaningful", and `knowledge.md:3605` restates the validator rule), so that half of this row is closed and deleted. What survives is one sentence short: the **declined** shape itself — a stable PRESENT-AND-EMPTY `partialContent` key, which the original acceptance criterion asked for and the owner declined by design — is recorded nowhere outside this file (`grep -c "AC2" knowledge.md` → **0**), and capture and the reader bound have to move together if anyone ever takes it up. (ex-0020, closed 2026-11-16.) | `src/engine/core/snapshot.ts:442-447` (`readSnapshotString(record.partialContent, …, { min: 1 })`; the writer-mirroring rationale is the comment at `:427-431`), capture at `src/engine/harness.ts:18200-18204` ("The empty case stays empty (no synthetic empty string), which is what keeps the snapshot reader's `min: 1` guard meaningful") — both re-anchored 2026-12-05 from the pre-reorg `src/core/snapshot.ts:301-306` / `src/harness.ts:12909-12916` | Add the ONE missing sentence to the cancellation-forensics prose that already carries the bound (`knowledge.md:3409`): the present-and-empty key was considered and **declined**, so a reader bound of `min: 1` is the contract and not an oversight. |
| P2 | The transport still has **no per-model wire-dialect capability flag** for choosing the `reasoning_content` vs `reasoning` echo spelling (it emits `reasoning_content` only), and `harness()` / the server preset still do not expose `structured` — it stays agent-level. A real need the closed ex-0001 never actually proposed. (ex-0001, closed 2026-11-16.) | `src/transport/openai.ts:353-367` ("the transport has no per-model capability flag to pick a dialect with"; the read side already accepts `delta.reasoning_content ?? delta.reasoning`), `grep -c reasoning src/transport/models.ts` → **0** | Add the dialect flag with a per-model default table, and surface `structured` on `harness()`/the preset. |
| P1 | On a **lane** rejection the message text is the entire record of the fact: the worker forwards `error.message` with no `code` and no `threadId`, so any wording change there is a contract change a caller cannot absorb — and the reply-boundary pin is still owed. The structured lane rejection stays **declined**. (ex-0034, closed 2026-11-16.) | `src/server/workers/lane-worker-loop.ts:1925-1930` (`kind: 'invoke.done'`, `ok: false`, `error: error instanceof Error ? error.message : String(error)` — no code, no thread id on the reply) | Pin the reply boundary with an exact-message test, and keep wording changes in that throw site treated as breaking. |

## Operations and scaling

| P | Item | Evidence | Suggested action |
|---|---|---|---|
| P1 | Durability is **no longer one whole-document rewrite** (CORRECTED IN PLACE 2026-11-17: database version 2 commits a shard tree — `index.json`, one `sessions/<id>/session.json` per session and one `sessions/<id>/threads/<threadId>.json` per conversation, each staged + fsynced + renamed per shard, no longer one `state.json`). What the split did **not** change: every commit still fans the **whole store** into shard units, so per-commit serialization stays the same shape and only the syscall extent and the failure radius shrank. CORRECTED IN PLACE AGAIN 2026-11-17 (same day): worker-mode parity landed after that correction — the per-shard digest skip is decided **on the worker** (`committedShards`) and a `shard.erase` frame carries the vanished-shard removal there too, so the gate and the erase are no longer inline-only; the inline/worker difference left is *where* the skip is decided and *when* the erase is awaited, and what stays whole-store per commit is the fan-out, the clone and the stringify (a restarted worker re-commits each shard once). The scaling half of this row stands: **no session count bound and no TTL/pruning policy**, a shared LAN host accumulates transcripts forever, and the session-delete route is the only removal. `turn.events` is still explicitly unbounded — and it stays **inline** in `session.json` while transcripts are sharded, so it is the field that grows next. (Re-checked 2026-11-11 under the single-file store: two things had landed since filing — the same commit can now run on the IO worker thread (worker-IO mode) and there is a per-conversation event journal; neither bounds the store or retires a session, so the scaling row still stands.) | `commitHarnessFile` and `writeHarnessShardFile` (`src/server/persistence.ts`: staging file + fsync + rename over the canonical name, per shard), `harnessShardUnitsOf` + `commitShardEntries` and the `WHAT WORKER MODE REPLICATES SOMEWHERE ELSE` section (`src/server/workers/io-client.ts`: the whole-document fan-out per commit, and where each mode decides the skip and when it awaits the erase), `committedShards` + `runShardErase` (`src/server/workers/io-worker-loop.ts`: the worker-side gate and the erase handler), the `shard.erase` operation kind (`src/server/workers/io-protocol.ts`: the reason `IO_PROTOCOL_VERSION` is 3, with the additive `skipped` flag on a `result`), and `eraseHarnessShardPaths` (`src/server/persistence.ts`: the one removal primitive the inline collector and the worker both call), `SessionTurn.events` with its "unbounded on purpose" note (`src/server/protocol.ts`), `SessionStore.size` (no cap) and `SessionStore.remove` (the one store-level session removal), both `src/server/sessions.ts` — the former `:38-45`/`:1747-1753`/`:47-64`/`:882`/`:1903`/`:11049` line cites had drifted by the v2 split, so this row is anchored on symbols | Document the write model, and consider a bounded-retention policy (a per-session turn cap, and a bound on a session's inline `turns[].events` — transcripts are already one file each). |
| P1 | REST still cannot tell a client whether a **stopped thread is resumable**: the REST thread contract omits the field entirely. **Rewritten 2026-12-05** — the clause "the read-model contract carries no stop reason at all" is **false and deleted**: the snapshot / thread-VIEW plane ships it (`SessionThread.stopReason` at `src/server/protocol.ts:644`, with the "absent means never ran or concluded, never guess from `status`" rule at `:640-643`, and the compact surface carries it too at `:779`). What survives is the REST half, plus the two honest caveats on the vocabulary: `budget-exhausted` is typed and listed as resumable but never produced, and `api-error` is a fallback branch rather than a verified transport failure. Retention is bounded rather than absolute and the journal is absent without a persistence root, both unchanged. (ex-0036, closed 2026-11-16, and ex-0036's own file is deleted 2026-12-05 — these are its surviving notes.) | `grep -c "stopReason\|resumable" src/engine/shared/harness-api.ts` → **0** (the REST `ThreadSummary` is `src/engine/shared/harness-api.ts:3013-3109`, and `ThreadResource` is that same interface at `:3109`), against `src/server/protocol.ts:644` and `:779` (the plane that DOES ship it); `src/server/sessions.ts` `capThreadRecords` (defined `:5893`, applied at `:4261` and `:5211` — it prunes the oldest **inactive** rows) and `attachJournal` (`:6695`, which answers `undefined` with no persistence root); `src/engine/harness.ts:962-980` (`RESUMMABLE_RUN_STOP_REASONS` lists `budget-exhausted`), `classifyRunStopReason` at `src/engine/harness.ts:17681-17733` (never emits it; `api-error` is the catch-all arm at `:17733`) | Put the thread's stop reason (or a derived `resumable: boolean`) on the REST read route — the VIEW plane already proves the field is safe to publish — and separate a verified transport failure from the fallback. |
| P2 | An owed delegation account is paid at the **first act of the next model turn**; if the session never starts another turn the debt lives until `restore()`/`reset()` drops it, and only the **restore** half is pinned — no `reset()` case reads the register. (ex-0019, closed 2026-11-16.) | `src/harness.ts:9578` (`deliverOwedAccounts`), one call site at `:12662`; `accountsFor` appears only in `src/harness.delegation.test.ts` (grep over `src/` → that file plus the trimmer plugin), and no reset-path assertion reads it | Add the `reset()` counterpart to the owed-account test and state the lifetime where the delegation delivery rules are documented. |
| P2 | The display-lane op-set route is still unimplemented. Seam list unchanged: the `harness.ts` handle beside `setThreadStatus`, the `Harness` member in `types/index.ts`, `lane-commit.ts`'s `CanonicalThread.contextLane` + op + `leaseScopeOf` + fold/digest, `lane-authority.ts`'s `threadsOf` / live replay / `liveRejectionCodeOf`, `lane-worker-loop.ts`'s `ReplicaReadView` + `deriveOperations`. Measured blocker, verbatim: "`thread:status` is declared and folded but **never SENT** … the boundary needs its own commit, the way `transcript:patch` does." (ex-0018, closed 2026-11-16; the crate-side lane drift it pointed at was issue 0017, closed 2026-12-05.) | `src/server/workers/lane-commit.ts:348` (the `{ kind: 'thread:status' }` op) + `:607` (fold) + `:734`, `src/server/workers/lane-authority.ts:1140` (fold arm) and `:1243`, `src/server/workers/lane-worker-loop.ts:981` (`ReplicaReadView`) + `:1020` (`deriveOperations`); `'thread:status'` is named nowhere outside the lane layer and the capability comments — no route or store file sends it | Land the op-set route with its own commit arm (the `transcript:patch` shape is the precedent), pin the reply boundary, and note that the crate-side lane RAISE is no longer open (0017 closed 2026-12-05; the op-set route is this package's remaining half). |

| P2 | **Documentation question, not a consumer gap (relabelled 2026-12-05).** Whether a delegated CHILD's own `tool` frames reach the **PARENT turn's** session journal is **unconfirmed**, and answering it needs a runtime trace nobody has run — so the action is "trace it, then write the answer down", not "ship a capability". Carried here from ex-0032 (closed 2026-11-26), which listed the journal as out of scope and marked this observation the same way. What is established: a server deployment keeps one append-only journal per session (`<databaseRoot>/harness/sessions/<sessionId>/events.jsonl`, `src/server/journal.ts:12`, `HARNESS_JOURNAL_FILE` at `:105`), the append is a single site keyed by TURN id (`journal.append({ turnId, index, at, event })`, `src/server/sessions.ts:6754`, re-anchored 2026-12-05), and the read route is turn-addressed (`GET …/turns/:turnId/events`) — so the journal is operator-facing, absent without a persistence root, and unreachable by the model. What was never traced is which `turnId` a delegated child's frames carry. Since the tally shipped, the model-facing question ("what did the stopped child DO?") no longer depends on this: `toolActivity` answers it from the ledger in both execution modes. | `src/server/journal.ts:12`, `:105`; `src/server/sessions.ts:6754`; **unconfirmed** for the delegation path — no recorder on the child-run path was traced to a `turnId` (a live worker-mode trace is the missing evidence) | Trace the `turnId` a child's event is stamped with — a runtime observation, not a read — and state the answer in the journal's own doc so an operator knows what a journal dump does and does not contain; until then treat the journal as turn-scoped evidence only, and read the ledger for invocation-scoped facts |

## Security and trust posture

| P | Item | Evidence | Suggested action |
|---|---|---|---|
| P1 | The service Origin gate admits **every** `https://<user>.github.io` site, and there is no authentication or session ownership: any allowed browser can read and drive every session on the host. Correct for the intended single-operator deployment, surprising for a shared one. | `src/server/service.ts:18-40` (the gate table, and "It does NOT add authentication: the service still listens on 0.0.0.0 by default" at `:34-36`); `src/shared/origin.ts:76-82` (`PAGES_HOST_SUFFIX` at `:76`, the label-boundary test at `:78-82`); no `HARNESS_ALLOWED_ORIGINS` anywhere in `src/` (grep → 0 matches) | Operator-configurable allow-list (e.g. `HARNESS_ALLOWED_ORIGINS`), or state "single-trust-domain host" in README's access-control paragraph. |
| P2 | The `loadEnvironment: false` escape hatch on the first-request `.env` load is still reachable only through an options comment: a host that must not have `process.env` mutated has no documented way to turn the load off. (The side effect itself is now documented where a consumer reads it, so only the hatch remains.) | `src/server/runtime.ts:127-129` (`loadEnvironment` option), `:139-142` (`if (options.loadEnvironment !== false) loadEnvironmentFile()` at `:142`); the documented side effect: `README.md:2171-2173` (the `.env` rules bullet) and `README.md:4074-4078` ("**Secrets and restart.**") | Name `loadEnvironment: false` next to the README:4074 paragraph, where the side effect is already described. |
| P3 | The environment surface is inconsistently named: the gateway UI flag is spelled with a different prefix (`UNDERLOAD_HARNESS_UI`) from every harness variable (`HARNESS_*`), and `HARNESS_SERVICE_DATABASE_ROOT` exists only in a test fixture. | `README.md:2140-2152` (one table: `HARNESS_BASE_URL`/`_API_KEY`/`_MODEL`, the search keys, `HARNESS_THREAD_EXECUTION`, the worker bounds, `HARNESS_IO_*`); `packages/underload/service/src/server/harness-ui.ts` (`HARNESS_UI_ENV === 'UNDERLOAD_HARNESS_UI'` at `:25`); `HARNESS_SERVICE_DATABASE_ROOT` exists only in a test fixture: `src/server/service-start.test.ts:107`, `:123`, `:256` | Settle on one prefix, and note the launcher-only flags in the same table. |

## Documentation

| P | Item | Evidence | Suggested action |
|---|---|---|---|
| P1 | There is no README/`docs` path for the audience the ex-0001–0005 capability issues were written for (closed 2026-11-16): a host building **its own** endpoint on `agent()`/`harness()`/`tool()`. The README documents the library and the shipped app; the third option is implied only by the exports table. | `README.md:192-262` (Layout), `:276-287` (the specifier table) — both re-check needed, the export map they were quoted against is now `package.json:9-39`; grep `build your own endpoint` over `README.md` and `docs/` → re-run 2026-11-16, the only hit is still this row's own proposed filename, so no such document exists | Add `docs/build-your-own-endpoint.md`: what is reusable, what is app-private, worked example of an `agent()`-backed SSE route. |
| P3 | The honest-status banner style used in `docs/runtime-tools.md:3-8` ("does not assert a passing production verification run") is a good pattern that appears in only one other place. (`docs/plugins.md` adopted it 2026-11-09; the two logs still open with prose, not a banner.) | `docs/runtime-tools.md:3-8`, `docs/plugins.md:3-15`; `docs/issues/README.md` and `docs/tasks/README.md` open with prose, not a status banner (re-checked 2026-11-16: both still open in prose) | Reuse it for any doc that describes an unreleased surface. |
| P1 | The `records` headline contradicts its own guard: "EVERY PATCH IS ACCEPTED UNLESS IT IS STALE" — but a patch from an agent with no `expects` token is **refused**, not accepted, and the refusal is a different code (`guarded-write`, not `stale-record`). | `src/tools/runtime/records.tool.ts:40` (the headline clause, re-confirmed 2026-11-16) vs the guarded-write refusal (the former `src/core/records.ts:1765-1788`/`:1768`/`:1771-1775`/`:1781-1785` cites have drifted and were not re-located this pass) | Qualify the clause: "…unless it is stale, and an agent write with no token is refused until you read the record". |
| P1 | The guarded-write payload has **no named wire type**. **Reduced 2026-12-05 to that residue** — the row's other two halves closed and are deleted outright: the **doc home shipped** (`grep -c 'guarded-write' knowledge.md` is now **1**, at `knowledge.md:2507`, inside the stale/guarded refusal bullet at `:2500-2516` which spells out the shared `stalePayloadOf` projection and the `details` keys), and the **message-append is recorded as an accepted decision** in the source that makes it (`src/engine/core/records.ts:2061-2075` — the R-0009 note states the sentence stays byte-identical, why the record rides along, and why the `note` goes in the structured twin). So the interpretation is no longer "flagged for owner review, never recorded". What is left is one type: `HarnessError.details` is still `unknown` and no `*Details` type exists anywhere in the package (`grep -n "type .*Details\b" src/engine/types/index.ts src/engine/util/errors.ts` → **0**), so the payload shape a caller must recover from is documented only in prose. (ex-0009, closed 2026-11-16.) | `src/engine/util/errors.ts:24` (`readonly details?: unknown`); `knowledge.md:2500-2516` (the doc home, now present); `src/engine/core/records.ts:2061-2075` (the accepted message-append, up to the `guardedWriteError` declaration); the render at `src/engine/harness.ts:12616-12619` (`Tool "${call.name}" failed: ${toErrorInfo(task.error).message}`, with the branch-preview variant — `error.details` never reaches the model; re-anchored 2026-12-05 from the pre-reorg `src/harness.ts:9252-9253`) | Give the payload a named type in `src/engine/types` (or a documented `details` union beside `HarnessError`) and reference it from the prose that already describes it. |
| P2 | `requireClarification` is still undocumented in the places a host or a contributor reads — `knowledge.md` (`grep -c requireClarification knowledge.md` → **0**) and `README.md` (0) — and the `delegate` property text still promises only "target … or no acceptance criterion": it never says an output shape or a count **satisfies** the gate. **Anchored 2026-12-05:** the row's "documented nowhere outside the issue log" claim is now too strong — one prose home exists, `docs/tasks/2026-11-26-delegate-defects-verified-fix-list.md:84-101`, which records that the gate is **lexical** (`missingBriefParts` and its acceptance-word list), that the label `Acceptance criterion: …` flips a refused brief to accepted with no semantic change, and the new prose-completion pin at `src/engine/harness.delegation.test.ts:1370`. That is a task record, not the package doc, so both halves of the ask stand. (ex-0025, closed 2026-11-16.) | `src/engine/tools/runtime/delegate.tool.ts:168-171` (the property description; re-anchored 2026-12-05 from the pre-reorg `src/tools/runtime/delegate.tool.ts:159`), mirrored verbatim at `src/engine/core/tool-manifest.ts:1649`; the flag itself is implemented in `src/engine/harness.ts` and `src/engine/core/metadata.ts` with no prose; the gate's real shape is pinned at `src/engine/harness.delegation.test.ts:1370` | Document the gate in `knowledge.md` — including that it is a WORD LIST, which the task doc already states — and reword the property to name what counts as an acceptance criterion (a target, an acceptance clause, a `done when` marker); a prompt-contract change, so regenerate with `yarn tools:manifest:check`. |

## Packaging and consumer ergonomics

| P | Item | Evidence | Suggested action |
|---|---|---|---|
| P2 | Breaking renames are documented as a table, but there is no CHANGELOG or migration guide, so a consumer cannot tell what changed in the version they just installed. | re-checked 2026-11-16: still no `CHANGELOG.md` at the package root; the "no aliases: the old names are gone from the wire surface" sentence the row quoted is no longer at `README.md:984` (exact-string grep → 0 hits), so the renames table needs re-anchoring by heading, not line | Add `CHANGELOG.md` with per-version migration notes; keep the table as the long-form reference. |

## Code health

| P | Item | Evidence | Suggested action |
|---|---|---|---|
| P2 | Four persisted label maps express one sequence: `labelSeeds`, `labelHighWater`, `threadLabels`, `threadLabelHighWater`. High invariant load for the next contributor; the sequence itself is pinned by a test, but the four maps remain. | `src/server/sessions.ts:609-633` (the four maps: `labelSeeds` `:609`, `labelHighWater` `:619`, `threadLabels` `:625`, `threadLabelHighWater` `:633`; re-anchored 2026-11-16 from `:593-619`/`:2127-2130`); `src/server/persistence.ts`; pinned by `src/server/labels.test.ts` (its header lists the eight requirements, including "deletion retires a name across a restart") | Extract one documented label-allocator module. |
| P3 | Modules that have outgrown review, and growing — **re-measured 2026-12-05**: `src/engine/harness.ts` **21,781** lines · `src/server/sessions.ts` **13,857** · `packages/loadscript/harness/src/frontend/main.ts` **17,703** · `packages/loadscript/harness/src/frontend/ui/turns.ts` **14,142**. **Two facts the previous figures could not say:** the two frontend modules are no longer in this package at all (the client left `@underload/harness` for `@loadscript/harness`, which is also why this package has no `src/frontend/` any more), so two of the four oversized files now belong to a different owner; and every one of the four still grew — `harness.ts` 15,869 → 21,781 and `sessions.ts` 11,255 → 13,857 since 2026-11-16, `main.ts` 15,755 → 17,703 and `turns.ts` 10,652 → 14,142 across the move (earlier series, same four: 2026-11-11 12,136 / 10,118 / 13,467 / 10,415; first filed 11,551 / 9,522 / 12,211 / 9,722). | `wc -l` on the current tree (2026-12-05): `src/engine/harness.ts`, `src/server/sessions.ts`, `../loadscript/harness/src/frontend/main.ts`, `../loadscript/harness/src/frontend/ui/turns.ts` | Split by concern (`threads`, `tools`, `runs` in `harness.ts`; per-panel modules in the frontend) — only when the tests make the seams safe. The frontend half of that work is now `@loadscript/harness`'s call to make. |
| P2 | Stale in-source claims worth one sweep (reduced 2026-11-17 for the "do not expose" comment; **reduced again 2026-12-05**: the `case 'subagents'` half is **deleted outright** — that surface no longer exists, and `src/engine/harness.ts:2037-2040` now states the opposite rule in prose: "THERE IS NO DELEGATION ALLOWLIST ANY MORE … targets are now PURELY rank-derived", with `grep -n "case 'subagents'" src/engine/harness.ts` → **0**. So `src/engine/agents/guidelines.ts` cannot be citing that arm any more, and the `stringContaining('Subagents: alpha, beta.')` pin this row named is gone with it). What still stands: (a) `src/engine/harness.task.test.ts` narrows a `TaskResult` for a key the type already has at **7** sites (`:451`, `:732`, `:940`, `:1113`, `:1140`, `:1170`, `:1192` — re-anchored 2026-12-05 from the pre-reorg `src/harness.task.test.ts:447…:1184`); (b) `src/engine/agents/guidelines.ts:96-102` line-cites `src/harness.ts:2623` / `:6079` / `:2640` / `:14589-14593`, and the two it names as declaration sites are now `delegateDeclarationFor` (`src/engine/harness.ts:3133`) and `declaredForDiscovery` (`:3150`); (c) `src/engine/harness.delegation.test.ts` line-cits drift throughout — its 2026-11-17 example is itself dead (the `:1372` cite is now the A2 prose-completion pin at `:1370-1374`); and (d) the `delegate` conversation-per-delegation sentence ("EACH delegation starts a NEW conversation") still has **no** wording pin — `grep -c "starts a NEW conversation" src/engine/core/metadata.ownership.test.ts` → **0**, and the file's ONE remaining `stringContaining` is the roster line, now `Agents you may delegate to: alpha, beta.` at `:538`. | cites as listed, each re-verified 2026-12-05 (`grep -rn "do not expose" src/` still 0; the 7 `as TaskResult &` sites; `grep -n "case 'subagents'"` → 0 and the no-allowlist rule at `src/engine/harness.ts:2037`) | Drop the redundant test narrowing, re-anchor the drifted cites **by symbol** rather than line (`guidelines.ts` is the one that matters — it is the line an agent contributor reads), and add the exact-wording pin for the conversation-per-delegation sentence beside the roster pin at `metadata.ownership.test.ts:538`. |
| P2 | Standing test-gap line (consolidated) — **narrowed 2026-12-05 to the THREE pins still missing.** Deleted from this row: (i) the general "wording pins for model-facing descriptions" item — it is no longer a gap: `src/engine/core/metadata.ownership.test.ts` asserts whole description strings and whole schema objects with **27** exact `toBe`/`toEqual` pins (its one `stringContaining` is the roster line at `:538`), which is the abundance this item asked for; (ii) the "`callCancelled` is asserted once" sub-cite, now two sites (`src/engine/harness.delegation.test.ts:2214`, `:2315` — see the Contract `toolCancel` row); and (iii) the former `delegate` `maxChars` ceiling trio — issue **0026** shipped and was accepted on 2026-12-05 (schema/prose/cross-copy equality pins plus the visible host clamp), so it is closed and deleted. Still owed: **(1)** the threadless-caller `threadSend` note — the candidates filter and its note wording are unchanged byte for byte, now at `src/engine/harness.ts:8858-8860` and the note builder `liveSiblingNoteFor` `:8931` (re-anchored 2026-12-05 from the pre-reorg `src/harness.ts:6170-6182`); **(2)** the lane reply-boundary message pin (Operations row); **(3)** the `reset()` owed-account register read (Operations row). (consolidates ex-0031 / ex-0034 / ex-0024 / ex-0028, all closed 2026-11-16.) | the three cites above | One test-authoring pass over the three, each with an exact-value assertion rather than a `stringContaining`. |

## Web tools — search, fetch, download

Found 2026-11-10 by stress-testing the three web tools (~40 calls), then independently re-checked
by six reviewers who each reproduced what they could. Several items as first filed were **refuted
or re-scoped**; the refutations are recorded here so the same claim is not re-filed. The five that
were gaps became 0012-0016; all five closed **2026-11-16** and their issue files are deleted, so
whatever survived them is a row of this list now — see the transport-cause, `selectSections`,
converter and `category` rows below.

| P | Item | Evidence | Suggested action |
|---|---|---|---|
| P2 | `fetch`'s fit loop stops at the FIRST 5% step that fits, so a truncated result can throw away up to ~5% of the content room it was entitled to, and the result never states the byte bound it met. **Reframed 2026-12-05 — the filed numbers are moot.** This row measured a 64 KiB result cap and reported "truncates at 60,314 characters against a 63,488-byte budget"; the **F1** rework replaced that arithmetic: the cap is now **32 KiB** (`MAX_RESULT_BYTES = 32 * 1024`) and the budget is measured in the harness's own **escaped-byte currency** against the envelope the call will actually ship (`src/engine/tools/webfetch/request.ts:107`, `:118`, `:127`; the envelope pricing is `fitResult`'s own comment at `src/engine/tools/webfetch/index.ts:453-465`). So neither `60,314` nor `63,488` is a current figure and neither is asserted here. What survives is the loop's shape and the missing field: `src/engine/tools/webfetch/index.ts:452-491` starts at `keep = min(value.length, budget)` and steps `keep − floor(keep × 0.05)` until the escaped form fits (`:485-488`), then RETURNS — no byte-level refinement afterwards, so a page that overshoots by one unit still loses the whole step; and the payload has no `bytes:` key (`grep -n "bytes:" src/engine/tools/webfetch/*.ts` → **0**). `contentBudget` exists only as a **`stopReason` value** (`index.ts:1051`, `:1088`), which names the bound but never states its size. | `src/engine/tools/webfetch/request.ts:107` (`MAX_RESULT_BYTES = 32 * 1024`), `:118` (`RESULT_OVERHEAD_BYTES = 2_048`), `:127` (`MAX_RESULT_CONTENT_BYTES = MAX_RESULT_BYTES - RESULT_OVERHEAD_BYTES`); `src/engine/tools/webfetch/index.ts:485-488` (the step-and-return) | Either refine by 1 byte (or a shrinking step) after the geometric fit, or state in the description that a truncated page can be up to 5% short of the advertised budget; and add `bytes: <escaped byte length>` beside `characters`, so a caller can compare against the cap that `stopReason: 'contentBudget'` only names. |
| P3 | `search` returns no `note` when a filter produces zero results, so "domain is not indexed" and "nothing matched" look identical. Unlike `glob`/`grep`, `search` has no local ground truth (it is a thin proxy for a third-party API), so it cannot honestly emit `searched`/`excluded` — but it can name the active filters as the likely cause. | runtime 2026-11-10: `includeDomains:["example.invalid"]` → `{"results": [], "includeDomains":["example.invalid"]}`, no `note`; `src/tools/websearch/index.ts` (re-verified 2026-11-16: `grep -n "note:\\|returned:"` over the file → **0** hits, so neither field exists anywhere in it; the `:548-562` `result`-literal cite itself was not re-located); contrast `src/tools/files/glob.tool.ts:140` / `grep.tool.ts:250` (`note`, `stopReason`) | When `results.length === 0`, add a `note` naming any active filters as the likely cause. |
| P3 | `search` reports no `returned` count and no signal when `maxResults` was clamped. `requested` is **not** missing — `maxResults` is already echoed in the result — and `returned` is just `results.length`, so the valuable half is the clamp note. Behaviour **above** the documented clamp of 20 is unverified by both claimant and reviewer. | `src/tools/websearch/index.ts:469` (the `maxResults` description: "Defaults to …; larger values are clamped to 20") with the same claim in the module header at `:37` — re-anchored 2026-11-16 from `:419-423`; `:296` (the reject message) and the echo cite were not re-located; runtime: 2→2, 3→3, 5→5, 12→12, 20→20 verified; `maxResults: 50` never transmitted cleanly in either session | Add `returned: results.length` and a `note` when the input exceeded the clamp; pin the >20 case with a test so the doc claim stops being unverified. |
| P3 | `download`'s `mediaId` is always `dl-1`. Deterministic and per-invocation by design, and **not** a costing collision: each call carries a distinct call id and the harness names every attachment separately, and the tool description points at `path` as the handle. It is a misleading field, nothing more. | `src/tools/webdownload/download.tool.ts:718-722` (`id: 'dl-1'`, with the comment "the transport re-suffixes it only when one tool block aggregates several downloads whose ids would otherwise collide"), `:559` (the description reports “the saved path” as the handle); runtime 2026-11-10: 8 downloads across 7 turns, all `dl-1`, including 3 in one turn — all individually addressable by call id and by `path` | Drop the field, or make it session-monotonic. Low value either way. |
| P1 | The **search-side / hosted-provider** transport leg still collapses DNS, a refused connection and TLS into one sentence: `networkFailure()` discriminates only `controller.signal.aborted`, so every unreachable cause reads "… search could not be reached (network error)." That is exactly the collapse the native `fetch` leg fixed — the classifier already exists in this package and is simply unreused here. Reachable from `search` **and** from `fetch` with `provider: "exa" \| "linkup"`. (The residual ex-0015's closing note recorded; ex-0015, closed 2026-11-16.) | `src/tools/websearch/request.ts:415-419` (`controller.signal.aborted ? … timed out after … : … could not be reached (network error).`), reusable classifier `src/tools/webfetch/request.ts:269` (`transportFailureMessage`, exported and unit-pinned at `src/tools/webfetch/webfetch.test.ts:1561-1583`), reached from `src/tools/webfetch/exa.ts:27` and `src/tools/webfetch/linkup.ts:33` via `requestSearch`; the three assertions that pin the generic string today: `src/tools/websearch/websearch.test.ts:627` and `:892`, `src/tools/webfetch/webfetch.test.ts:789` | Call `transportFailureMessage` from `networkFailure()`, keep the timeout branch as-is, and move those three assertions off the one sentence. **New detail (2026-11-16):** the advice this leg's own failure text gives is now half-misleading — `src/tools/webfetch/request.ts:217` tells the caller that `"provider": "exa"` "fetches through a different client", and that client **is** the leg this row names, the one with no transport classification (`:214` and `:215` repeat the same advice); reusing the classifier is also what makes the advice true. |
| P2 | `selectSections` bounds block **count** only, so one long `## References` section can still dominate a `query` answer; density ranking has landed, so a per-section length cap is the remaining payload-bloat lever. (ex-0016, closed 2026-11-16.) | `src/tools/webfetch/sections.ts:134` ("`maxBlocks` bounds the answer"), `:151` (the `maxBlocks` parameter), `:186` (`ranked.slice(0, maxBlocks)` — each `text` is returned whole, no length bound anywhere in the function) | Cap each matched section's length (with a per-section `truncated` marker) so the count bound also bounds characters. |
| P2 | Replacing the regex converter — or recovering LaTeX from the MediaWiki `data-mw` `extsrc` round-trip attribute — remains open now that the disclosure has shipped, and markdown verbosity (one link per citation identifier) still inflates `query` payloads. (ex-0012, closed 2026-11-16.) | `src/tools/webfetch/native.ts:29` ("MediaWiki `data-mw` round-trip attributes are **dropped** before conversion"), `:229`, `:236` (the per-page miscount that motivated dropping them) | Either parse `data-mw` `extsrc` instead of dropping it, or keep dropping it and keep the disclosure honest; collapse repeated citation links into footnotes. |

### Refuted as filed — do not re-file without new evidence

| Claim | Why it fails |
|---|---|
| `search` echoes un-normalized domains, so you cannot tell whether the filter was honored. | **False.** `index.ts:230` normalizes: `.replace(/^https?:\/\//, '').replace(/\/$/, '')`. Runtime 2026-11-10: `includeDomains:["https://arxiv.org", "arxiv.org/"]` echoes `["arxiv.org","arxiv.org"]` and every result is on arxiv.org. Filtering works in both directions (an `excludeDomains` list visibly displaced its targets). No fix needed. |
| `fetch` has no retry, so a transient blip becomes a terminal failure. | **Re-scoped, and the flagship evidence did not reproduce.** The claimed Wikipedia fail-then-succeed reproduced only intermittently; the deterministic failures were one host (`httpbin.org`) reachable by curl and unreachable by `fetch` 5/5 times, including its **HTTP 200** endpoints — so "HTTP status codes are swallowed" is confounded by host unreachability, and status classification demonstrably works elsewhere (`example.com/<missing>` → `could not find the page (HTTP 404)`). The transport-cause collapse is real and is open as its own row in the table above (the search-side / hosted-provider leg; ex-0015, closed 2026-11-16); a general retry contradicts the deliberate no-retry rule at `request.ts:39-40`. |
| `fetch` mis-served a `.png` as a network error instead of the clean binary refusal. | **Wrong.** It returns exactly the documented refusal: `fetch does not read .png files: use the \`download\` tool for binary content.` (`request.ts:583-586`). |
| `download` silently accepted a 3.6× truncation / lying proxy. | **Wrong mechanism.** The file is complete and byte-exact; the "mismatch" is gzip compressed-vs-decoded length (see the P2 row above). Genuine truncation already hard-errors (`download could not read the response body.`). One real silent case remains unproven either way: a server declaring *less* than it sends is truncated to the declared size and reported as success. |
| `fetch` `query` mode should exclude References / External links / See also by default. | **Would break correct answers.** The contract is "the sections whose heading or text contain it" and it is met; `query="Bibcode"` returns exactly those sections as its entire correct answer, so blanket exclusion becomes a "no section matching" error. The payload-bloat half is real and stays open above (the `selectSections` per-section length cap, and the citation-link markdown verbosity; ex-0016, closed 2026-11-16); the unresumable-truncation half shipped with that issue and closed 2026-11-16. |
| `fetch` reported `pageCharacters: 123456` — suspiciously round, likely a placeholder bug. | **Correct value.** That wikitext file is 185,358 **bytes** but exactly 123,456 **characters** (verified twice with curl + `python3 len()`). The field is genuinely character-based, as documented. |
| `threadSend` into an agent's own **idle** default conversation refuses by claiming a run is in flight (IT3 defect 0038, which quoted `"agent:instruct" already has a run in flight`). | **False today — fixed since IT3 ran, or misquoted.** The verbatim refusal is `Tool "threadSend" failed: "agent:instruct" is agent "instruct"'s own conversation and is idle: a message into it would start a second turn of the agent that is asking. Use this turn, or address a thread you created (see threadList).` — it names the real state (`idle`) and the remedy. Source: the `ownThread \|\| ownDefault` branch in `src/engine/harness.ts` (re-anchored **by symbol** 2026-11-26 — that file is under concurrent edit, so every `harness.ts` number in this pass moves; grep for `own conversation and is idle`), and the quoted string `already has a run in flight` is nowhere in `src/` (grep → **0** hits). No action. |
| IT3's follow-up that the `threadSend` default-conversation **note** names the wrong thread, and the reviewer objection that a `queued` receipt should read `started`. | **Both were withdrawn by their own authors — keep them withdrawn.** The note cannot name a dead thread: `liveSiblingNoteFor` (`src/engine/harness.ts:7688`; the candidate filter requires `entry.record.status === 'running'` at `:7709`, numbers as of this pass) returns `undefined` when nothing is running, and IT3 re-tested against a provably mid-run child and retracted the finding in full. The `queued` vs `started` objection misreads a deliberately three-valued field: `delivered: 'queued' \| 'started' \| 'resumed'` (`src/engine/types/index.ts:4176`) — `queued` steers a run already in flight, `started` begins one where none exists, `resumed` continues a cut-short run (`src/engine/harness.ts:7657-7666`), so a message into an in-flight run is `queued`, not `started`. |
| `agentManage` under-reports: `totalResults: 64` while the per-agent `invocationCount` values sum to 7. | **Correct arithmetic — the observed numbers ARE the documented rule, not a shortfall.** Observed 2026-11-26: `totalResults: 64`, per-agent `invocationCount` summing to **7**, `hiddenResults: 57`, and `64 − 7 = 57` exactly. `agentManageView` (`src/engine/harness.ts`, re-anchored by symbol: `totalResults: records.length`, per-agent `invocationCount: recent.length`, `hiddenResults: records.length - listed`) defines `hiddenResults` as the retained ring minus the rows the page lists, and both relations are published in prose at `src/engine/tools/runtime/agentManage.tool.ts:60-71` ("`totalResults` EQUALS the sum of the `invocationCount`s while nothing is retired and is strictly greater once something is"; "`hiddenResults` is `totalResults` minus the rows this listing shows"). The 57 are rows retired with a released conversation: still readable by id through `agentResult`, listed by no agent, by design. Not a defect — IT3 reached the same conclusion independently. |
| `threadFork`'s answer carries no `contentLength`/`truncated`/`nextOffset` (IT3 defect 0039) — and its transcript showed `contentLength: 16,015`, which proves the key exists. | **False on both halves.** `contentLength` is **not a fork key at any size**: `HarnessForkResult` is `{ branchId, threadId, content }` (`src/engine/types/index.ts:1967-1971`), and IT3's `16,015` is the **byte size of the serialized fork document** (15,957 characters + 58 bytes of envelope), not a field the fork emitted. And an **over-cap** fork emits **no keys at all** — `truncated` and `nextOffset` included — because the delivery seam refuses the **whole JSON document** instead of truncating it: `Tool result too large to deliver: 40058 bytes against a 32768-byte budget…`, `outcome: failed` (message prefix and cap `MODEL_TOOL_RESULT_BUDGET_BYTES`, both in `src/engine/core/result-budget.ts`). The branch keeps its full 40,000 characters and stays pageable by branch id through `agentResult` (`contentLength: 40000`, cursors accepted), so nothing was lost — only undeliverable in one frame. **Wrong mechanism, real gap underneath**: the refusal named no `branch-N` handle and prescribed `smaller limit, fewer ids, narrower fields`, arguments `threadFork` does not take, and the entry description never stated the delivery cap — that half was fixed by owner decision on 2026-11-26 (Update below, second wave). |
| A `toolFolders` entry's `registration.mode` is a documented policy the runtime ignores (issue **0039**). | **Refuted as filed (2026-12-05) — the premise is not the published contract.** `registration: { mode }` is documented only for the shipped built-ins (`knowledge.md` "Turn modes: sync vs async (T2)" declaration table; `README.md`'s `### tool()` mode bullets say the same). Every custom tool — a host `tools: {…}` entry, a `toolSources` / `toolFolders` module, a `toolCreate` / `toolRegistry` revision — declares its policy with `tool({ mode })` (same `knowledge.md` table). A folder module's `registration.mode` is therefore an undocumented channel, and the measured folder loop not consuming the scanner row (`src/engine/harness.ts` folder loop → `registerAtStartup`; `modeDefinitions` is bound only inside `registerDescriptor`) violates no published contract. Proposal 1 would be a spec extension, not a fix. **SEPARATE, newly discovered residual — not implemented, and not 0039's claim:** `cloneToolDefinition` (`src/engine/core/tool-source.ts:1672-1696`) copies name/description/tags/visibility/parameters/execute but drops `mode`, so a documented `tool({ mode })` definition that passes source compilation (`:2033`, `:2398`, `:2485`) loses its declared policy. Pointer retained here so the next pass starts from the real contract gap. |

## Requests against other packages (out of this repo's hands)

| P | Item | Evidence | Suggested action |
|---|---|---|---|
| P2 | `@underload/service` still parses the JSON body **before** the handler in its default mode, swallows a parse failure into `{}`, and offers `streamSSE` without an abort signal — so an endpoint that must cancel a run on client disconnect has to reach for `{ raw: Response }` and re-implement the writer. The harness works around all three (`body: 'raw'`, its own bounded reader, its own writer); a host has to discover the workaround. The `{ stream }` passthrough still gives the handler no `AbortSignal`. Carried here rather than in a deleted file: this is the ex-0006 item (closed 2026-11-16) and the ask is upstream. **Corrected 2026-12-05 — one sub-claim is now FALSE and deleted:** "since T15 no in-package route reaches either writer". Both are route-reachable again: `createHarnessSseResponse` answers the service route at `src/server/service.ts:691` and `runHarnessSseStream` answers the Node route at `src/server/handler.ts:309`, and since the two writers were merged into one (`handler.ts:155-171` consumes `service.ts`'s writer) the "should it stay published at all" question is moot for the frame contract — one implementation, two callers. | `packages/underload/service/src/server/start.ts:811-850` (re-anchored 2026-12-05: `:811` `config.body === 'raw' ? undefined : {}` — the pre-buffer default; `:815` and `:817` `catch { body = {} }` — a malformed JSON body becomes an empty object with nothing said to the handler; `:839` the `{ stream }` arm → `streamSSE(context, …)`; `:850` `if (stream.aborted) break;` — the abort is observed **outside** the handler, which gets no signal); harness workaround: `src/server/service.ts:42-57`, `:16`; the two route callers: `src/server/service.ts:691`, `src/server/handler.ts:309`; the merged writer: `src/server/handler.ts:155-171` | Ask for `(context, parameters, variables, { signal })`, or a documented `stream` contract that carries an abort signal the handler can forward, and for a parse failure that reaches the handler instead of becoming `{}`. |
| P2 | The Rust crate still models the **pre-IT19** rollback and has no `inactive` / thread-`stopReason` model. **Corrected 2026-12-05:** the clause "its mirrored catalogue rows are text-verified only — `cargo` has not been run" is **deleted**: this file's own 2026-11-26 second-wave record ran the crate (`cargo test` in `packages/typecrate/harness` → **22 suites / 486 tests passed, 0 failed**, and `cargo check --tests` → exit **0**), so the numbers current at that date are compiled-and-run verified, not text-only. What survives is the drift itself, which that green run did not touch: the crate still rolls a cancelled run back and has no soft-delete or thread-level stop cause, and **no test in either package pins a `file:NNN` citation**, so a TS line cite restated into a Rust doc comment is unguarded. (ex-0036, closed 2026-11-16, and its file is deleted 2026-12-05 — this row is one of its surviving notes.) | `packages/typecrate/harness/src/turn.rs:43` ("THIS CRATE STILL IMPLEMENTS THE ROLLBACK ABOVE AND HAS NO `inactive` MODEL" — re-anchored 2026-12-05 from `:44`; the divergence narrative it points at is that crate's `knowledge.md:668-709`), `src/store/turns.rs`; order parity stays measured-not-fixed (`packages/typecrate/harness/tests/tools.rs:341`, `the_catalogue_lists_every_group_in_the_published_order` — re-anchored from `:184`) | Run `cargo test` before restating any mirrored number, and carry the durability-shape drift as its own crate-side item (the lane drift was issue **0017**, closed 2026-12-05 when the production pump wired the lane raise). |

## Out of scope

- The capability changes argued in the ex-0001–0006 and ex-0012–0016 issues (all closed
  2026-11-16); whatever survived them is a row in the sections above.
- Any product decision about which surfaces of the package should be published at all
  (splitting `server`/`frontend` into separate packages is a bigger call than this list).

## Update (2026-11-11)

Doc pass over this list against the current tree. **Nothing closed, so nothing was deleted**;
every item here is still open. The `README.md` and `knowledge.md` realignment landed earlier
the same day, so cites into those two files were re-located by grep rather than trusted.
Items are named by subject because these tables carry no numbering.

- **Re-anchored** (the range moved, the claim did not): `HarnessError`'s classifier is now
  `src/server/api.ts:4888-4928` (the sibling classes report `error.status` at `:4896-4916`,
  the 500 fallback is `:4927`); the registration-candidate comment is
  `src/types/index.ts:853-868` (the `definition` promise at `:855-857`) with its internal twin
  at `src/core/tool-source.ts:165-179`; the durability row's removal pair is
  `src/server/sessions.ts:1786-1788` (`get size()`) and `:9912` (`remove`), reached from the
  session-delete route at `src/server/api.ts:2634-2646` — the cite it carried,
  `sessions.ts:9351-9397`, is `deleteThread`, not `remove`; the persistence row's mount
  evidence is `src/server/service.ts:70-77` and `src/server/runtime.ts:100-104`, and its
  README cites are `README.md:4068-4072`/`:3504-3506`; the build-your-own-endpoint, bundler,
  and env-var rows now point at `README.md:192-262`/`:276-287`, `:305-312`, and `:2140-2152`
  respectively; the export map quoted by the build-prerequisite and `package.json` rows spans
  `package.json:9-58` (line 9 is `"exports": {`, `:58` closes it, and the `./package.json`
  export is at `:57`); the `search` zero-result row cites the whole `result` literal at
  `src/tools/websearch/index.ts:548-562`; the `mediaId` row's description cite is
  `src/tools/webdownload/download.tool.ts:559`, not the wording NOTE at `:556`.
- **Corrections, not re-anchoring.** Durability row: a worker-IO write mode
  (`src/server/persistence.ts:47-64`) and a per-conversation event journal have landed since
  filing; neither bounds the document or retires a session, so the row stands as written.
  Persistence row: the flat README claim it was filed against is gone — the README is now
  conditional on a database root — so that row is narrowed to the missing **mount naming**
  and the restore repair (`src/server/sessions.ts:3635`) no consumer-facing doc mentions.
  The `webfetch/request.ts` header row: only the byte cap now carries an up-to-date rationale
  (`:62-70`, with the "10x" admissions at `:68`/`:73`); the top-of-file Bounds block still
  quotes the retired numbers, so the row stands. The banner row: `docs/plugins.md` has since
  adopted the honest-status banner (`docs/plugins.md:3-15`); the two logs still open in prose.
- **Re-verified exact, no edit needed**: the `declaredBytes` row
  (`src/tools/webdownload/download.tool.ts:697-698`, `:761`), the `returned`/clamp row
  (`src/tools/websearch/index.ts:419-423`, `:296`, `:551`), every refuted-table cite
  (`src/tools/websearch/index.ts:230`; `src/tools/webfetch/request.ts:39-40`, `:583-586`),
  and the cross-package row (`packages/underload/service/src/server/start.ts:147-148`, `:339`,
  `:363-387` against the harness workaround at `src/server/service.ts:42-57`, `:16`).
- **Residuals re-measured today, still true:** no `prepare` script in `package.json`; no
  `CHANGELOG.md`; `grep -i bundler README.md` → 0 matches; `usageFromOpenAI`/`toOpenAIUsage`
  in `src/shared/` → 0 matches; `HARNESS_ALLOWED_ORIGINS` in `src/` → 0 matches;
  `contextWindow`/`maxPromptTokens` in `src/types/index.ts` → 0 matches.
- Status stays **Open**.

## Update (2026-11-16)

Audit and prune against the current tree. **`**Date opened:**` stays 2026-11-02** (the file's own
opening date); this pass is recorded in the Status line above. Method: every bullet was re-checked by
**symbol** grep, never by its cited line numbers — every line cite in this package has drifted again
since the 2026-11-11 pass above, so that section's re-anchored numbers are themselves stale today and
were re-located only where a row was touched. Rows that were left alone kept their (now stale)
cites; the row text says which were re-anchored.

- **Rows closed and deleted (4), with the evidence that closes them.**
  - Contract P2, `HarnessToolRegistrationCandidate` "promises a `definition` the type does not
    declare": the field **exists** — `src/types/index.ts:1092-1104`, with the header comment
    ("`definition` is accepted for host/plugin compatibility … published through the SAME registry
    commit path") and `definition?: Tool` carrying the "published as-is (never cloned)" note. The
    internal-twin half is worth a separate look by the tool-source owner: `ToolRegistrationCandidate`
    is now `src/core/tool-source.ts:189-202` and still declares no `definition`, while
    `ToolCompileCandidate` adds it at `:219-221` **by design** ("supplying one selects the no-load
    path"), and the row's `:165-179` cite now lands on `ToolSourceRecord`. The row also pointed at
    issue 0003 (**ex-0003, closed 2026-11-16**), whose file is deleted, so that pointer would have
    dangled.
  - Contract P2, the hedged unknown-id cause: `src/core/records.ts:1832-1868` now throws **one**
    cause per provable branch (NEVER EXISTED `:1853-1861`, AGED OUT `:1863-1868`) and puts the floor
    (`oldestAvailableRev`) in the details payload at `:1867` and in the message. The `ownerOf`
    blind spot that refusal still discloses is kept as its own new Contract row.
  - Documentation P2, "bundler consumers are not covered by the TypeScript consumer table": the
    README row shipped **and** the mechanism it describes is gone — `README.md:345-349` covers
    `moduleResolution: "bundler"`, `:352-354` states `node16`/`nodenext` is NOT supported (TS2834 on
    the published extensionless sources), `:362` is the `customConditions: ["browser"]` row, and
    `:376-377` claims both consumers are type-checked by `yarn test:package`.
    `grep -c "dist/index.d.ts\|dist/browser.d.ts" README.md` → **0**; the same `bundler` grep the
    2026-11-11 pass measured at 0 matches now returns 6.
  - Packaging P1, "every published entry point's `default` target points into `dist/`": the package
    publishes TypeScript sources — `package.json:6-8` (`main`/`module`/`types` → `./src/index.ts`)
    and every export condition names a `.ts` (`:15-16` root, `:19-20` `/server`, `:31-32`
    `/frontend`); the only `dist` left in the file is the `files`-ignore at `:47`. That is the
    repo-wide rule in root `AGENTS.md` ("libraries publish TypeScript source, never build output"),
    so there is no build prerequisite left to document.
- **Rows kept, re-verified today (spot checks):** `HarnessError` still has no `status` member (0
  hits in `src/util/errors.ts`, `code?` `:21` / `details?` `:24`); the `getOnly` wording
  (`src/tools/runtime/records.tool.ts:247`) and the `records` headline (`:40`) are unchanged; the
  `webfetch/request.ts` Bounds block still quotes 100 KiB / 24,000 (`:16`, `:19`) against constants of
  1 MiB / 240,000 (`:73`, `:77`); `HARNESS_ALLOWED_ORIGINS` still 0 hits in `src/`; `loadEnvironment`
  is still options-only (`src/server/runtime.ts:129`, `:142`); `HARNESS_SERVICE_DATABASE_ROOT` is
  still test-only (`src/server/stream/service-stream.test.ts:77`, `:90`, `:145`); still no
  `CHANGELOG.md`; still no `docs/build-your-own-endpoint.md`; both logs still open in prose, not a
  banner; `src/frontend/index.ts` still re-exports exactly 14 `./ui/*` modules; `search` still emits
  no `note`/`returned` (0 hits in `src/tools/websearch/index.ts`); the four oversized modules are
  now 15,869 / 15,755 / 10,652 / 11,255 lines; `HARNESS_SNAPSHOT_VERSION` is still **2**
  (`src/core/snapshot.ts:87`).
- **Rows added: 24** (23 relocated residuals landed as rows + the search-side transport-cause collapse
  this list newly owns; the 24th residual was **merged** into the existing cross-package SSE row
  instead of duplicating it). Contract and types **+10**, Operations and scaling **+3**, Documentation
  **+3**, Code health **+2**, Web tools **+4**, Requests against other packages **+2**. Nothing was
  added outside that set.
- **Cross-reference hygiene.** Every mention of a deleted issue is written **"(ex-00NN, closed
  2026-11-16)"**; the live cross-references named at that pass were **0017, 0023, 0026, 0032**, and
  0032 has since closed (2026-11-26, the `toolActivity` tally), so the live set is **0017, 0023,
  0026** — see the 2026-11-26 hygiene bullet for where 0032's surviving notes went.
- **Not re-verified this pass** (recorded rather than asserted): the `frontend/index.ts` "16,717
  lines across those 14 files" figure; the `src/server/persistence.ts` staging-write (`:38-45`,
  `:1747-1753`) and worker-IO (`:47-64`) cites; the records engine's scoped `counts` projection
  (`:3033-3041`/`:356`) and guarded-write guard (`:1765-1788`) cites; the files-tools byte-field
  cites (`read.tool.ts:445`, `glob.tool.ts:170`, `grep.tool.ts:291`, `files.tool.ts:229`); the
  `src/tools/websearch/index.ts` `:548-562`/`:419-423`/`:296`/`:230` cites (the clamp wording is now
  `:469`, with the module-header claim at `:37`); the `distribution/chat-assistant` consumer paths;
  the exact range of the `docs/plugins.md` banner (the file does open with a `> **Status:**` banner,
  just not confirmed at `:3-15`); and which provider the `category` combination stubs in
  `src/tools/websearch/websearch.test.ts:1075-1097` stand in for.
- Status stays **Open**.

## Update (2026-11-17)

A **docs-only** pass over `README.md` and `knowledge.md`, scoped to the receipt / change-window /
`define`-`drop` / store-cap / agent-results keys that shipped while those two files were not updated.
No code and no test file was touched, and no test or typecheck was run for this pass; every statement
below was read at source and is quoted with the pin that proves it.

- **Rows closed and deleted (3).**
  - Contract P3, "a batch of one `add` plus one `patch` names **nothing**": the `> 1` gate is gone —
    `src/core/records.ts:3358-3362` emits `addedIds` / `changedIds` / `noopIds` on `length > 0`, one
    key per kind of write at any count, and `:3336-3349` records why 0008's bar was the wrong gate.
    The batch wrapper re-spells all three (`toWrapperResult`, `:3827-3834`) instead of swallowing
    `noopIds`. Pinned byte-for-byte at the tool door: `src/harness.task.test.ts:274-279` (a
    one-record add answers `entry` AND `addedIds: ["1"]`), `:395-433` (one add plus one patch answers
    `addedIds: ['3']` and `changedIds: ['1']`; the patch that wrote nothing answers `noopIds: ['2']`
    alone) and `:438-440` (a read carries none of them).
  - Contract P1, the two change-feed facts and the cross-collection blind spot: both floor branches
    are now stated where the feed is explained — an empty window answers `storeRev + 1`, a non-empty
    one answers its oldest entry's revision, so a never-written collection answers `1`
    (`windowFloor`, `src/core/records.ts:1517-1525`, values pinned at
    `src/core/records.test.ts:3145-3163`, `:3292-3337`, `:3123-3132`) — and the `ownerOf` disclosure
    (an id minted AND removed in ANOTHER collection stays invisible to this one) is written into the
    refusal prose beside the code comment that discloses it (`src/core/records.ts:1859-1861`).
  - Documentation P1, "`knowledge.md` never names `oldestAvailableRev`": `grep -c oldestAvailableRev
    knowledge.md` is now **13** (and **6** in `README.md`), `droppedEvents` is named beside it, and
    the resume rule sits with the window and `changesTruncated` — the `knowledge.md:1456`/`:1489`
    anchors this row quoted have themselves drifted, so the prose carries current numbers and symbols.
- **Row reduced (1).** Code health P2, "stale in-source claims": the engine comment claiming the
  published types "do not expose the new key yet" is gone (`grep -rn "do not expose" src/` → **0**),
  so the row keeps only what still stands — the 7 `as TaskResult &` narrowings, the
  `src/agents/guidelines.ts:100-103` → `src/harness.ts:1390` arm, the
  `src/harness.delegation.test.ts:1372` → `src/harness.ts:13450-13467` cite and the missing
  exact-wording pin at `src/core/metadata.ownership.test.ts:385`.
- **What landed in the prose** (every clause verifiable at the cite given): the three id receipts and
  their count-independent presence rule, against the `removed` / `removedIds` rule that did NOT change
  (`README.md`'s envelope bullet plus an add / patch / no-op worked example; `knowledge.md`'s envelope
  bullet); `noopIds`' single producer at a tool door and the no-field refusal that keeps the other
  shape unreachable (`src/core/records.ts:1676-1681`); the five change-feed keys with the
  `changesHasMore` / `changesTruncated` / `droppedEvents` distinction and the
  `max(0, oldestAvailableRev - since - 1)` formula; the planes that project the low-water keys
  differently — the per-collection feed, the `tasks` batch wrapper (feed keys ONLY beside `changes`,
  `:3837-3857`) and the un-wrapped `records` surface (floor on a plain read, never `droppedEvents`);
  the store-wide plane's unchanged **boolean `reset`** with its three provable cases and its refusal to
  grow `droppedEvents` (`src/core/records.ts:4143-4172`, `src/core/records.test.ts:3349-3373`, the
  closed REST delta object `src/shared/harness-api.ts:2553-2607` with the projection at
  `src/server/api-reads.ts:1040-1076`, and the panel's re-bootstrap on `reset` at
  `src/frontend/extensions/records-client.ts:865-876`); the three story wrappers stripping receipts and
  feed keys because their action branch rebuilds the shape (`:3863-3913`) and their schemas are closed
  over the actions they declare; `define`'s `definition` echo and `drop`'s `dropped: true` with the
  gates that keep both verbs out of `tasks` (`:3426-3443`, `:3505-3527`,
  `src/harness.records.test.ts:689-699`, `:739-746`); the count-aware store-full advice
  (`src/core/records.ts:2013-2036`, pinned at `src/core/records.test.ts:867`, `:3034`, `:3047`,
  `:3057`); and the `startedAt` / `ageMs` pair a RUNNING agent-results row carries, its absence on
  every other envelope and on archived/restored rows, and the `delegate` unfinished-child envelope
  answering `durationMs` instead (`src/harness.ts:4126-4160`, `:4434-4458`, `:4627-4665`; pinned at
  `src/harness.agent-results.test.ts:2586-2653`, `:2695-2807`, `:2810-2900`).
- **Alignment, not invention:** the pinned model-facing text already said all of this —
  `src/harness.metadata.test.ts:262` / `:308` pin the `tasks` description (from
  `src/tools/runtime/tasks.tool.ts:47-48`) including the "AT ANY COUNT and independently of the
  others" rule and the "`oldestAvailableRev` and `droppedEvents` ride ONLY beside `changes`" caveat,
  and `src/tools/runtime/records.tool.ts:40` says the same for the store surface. The docs were the
  stale half; nothing in the contract moved, and no prompt text was touched.
- **Not touched.** The other `docs/issues/` numbered files: 0008 / 0011 / 0012 are deleted while their
  `0008:` / `0011:` / `0012:` test names survive, which is the log's own convention — a test name is
  not renamed to match a deleted file, so those keys are cited here as history, not as live
  cross-references. And every prose claim outside the five surfaces this pass was scoped to.
- Status stays **Open**.

## Update (2026-11-26)

A verification pass over the delegate / agents-control defects filed by
`docs/tasks/2026-11-26-delegate-defects-verified-fix-list.md`, scoped to the parts of that list that
fold **here**: its Group C refutations and the one Contract row it points back at. Method: every claim
re-checked **by symbol**, never by its cited line number — the entire `src/tools/` + `src/core/` tree
has moved under `src/engine/` since the 2026-11-17 pass, so every number this file carries is stale,
and rows left alone keep their stale cites and say so. `src/engine/harness.ts` was being edited
concurrently during this pass, so its numbers were taken as of this date and re-locating them by
symbol is stated wherever one is used.

- **Row reduced (1), the closed part deleted outright.** Contract P1, the catalogue / zero-subagent
  `delegate` description vs the allowlist description: the clause "neither names … the
  `invocationId`/`threadId` it carries" is **gone**, because both forms now name the ids as HANDLES —
  the base `description:` at `src/engine/tools/runtime/delegate.tool.ts:142-143` ("The envelope names
  two HANDLES: `threadId` is the conversation the child ran in … and `invocationId` is what agentResult
  pages by") and the entry's allowlist template at `:283`, hand-duplicated at
  `src/engine/core/metadata.ts:250`. What survives — and is now the whole row — is the
  **pending-placeholder** half: the base tool description carries no DELIVERY paragraph, shown by a
  whole-file grep for `pending` in that entry, which matches only `:186` (the `timeoutMs` **property**
  text) and `:283` (the template).
- **Claims refuted and recorded (3), so they are not re-filed.** All three are IT3 findings the work
  order re-tested (its Group C), now rows of the `### Refuted as filed` table: (1) `threadSend` into an
  agent's own idle default "claims a run is in flight" — the refusal in force names the state and the
  remedy verbatim (`… is agent "instruct"'s own conversation and is idle: a message into it would start
  a second turn of the agent that is asking …`, the `ownThread \|\| ownDefault` branch of
  `src/engine/harness.ts`), and the string IT3 quoted, `already has a run in flight`, is **0** hits in
  `src/`; (2) IT3's own two retractions — the wrong-thread note and the `queued` vs `started` reviewer
  objection — kept retracted against the code that makes each impossible (`liveSiblingNoteFor` and its
  `status === 'running'` filter; `delivered: 'queued' \| 'started' \| 'resumed'` at
  `src/engine/types/index.ts:4176`); (3) `agentManage`'s `totalResults: 64` against per-agent
  `invocationCount` summing to 7 — `hiddenResults: 57` is `64 − 7` exactly, the rule published at
  `src/engine/tools/runtime/agentManage.tool.ts:60-71` and computed in `agentManageView`
  (`hiddenResults: records.length - listed`). That table is this log's **only** refutation table, so it
  now carries non-web-tool rows; its heading is unchanged, and the scope note belongs here.
- **Wording that landed today, recorded so it is not mistaken for a closed gap.** `delegate`'s
  `timeoutMs` description gained one advisory sentence (work-order item B3, the prose-only half, owner
  decision): a bound under roughly 1000 ms almost always cancels the child before it answers, that
  cancellation still mints a child conversation and still costs a provider request, and the cancelled
  child leaves the caller a thread to release with `threadDelete`. The owner chose the sentence over
  auto-release, so the release duty that the descriptions already placed on the caller for a **finished**
  child now covers a **timed-out** one too — by prose, not by code. `minimum: 1` is unchanged: the
  suites pass sub-second bounds deliberately (`timeoutMs: 30` in `src/engine/harness.delegation.test.ts`
  and `src/engine/harness.fork.test.ts`, 1-5 ms in plugin bounds), so the work order's "500 ms standing
  case" — a **live probe**, not a test, corrected here against the tree — still does not license raising
  the floor. The sentence is byte-identical across the three text copies the entry header names (the
  entry literal, the generated `src/engine/core/tool-manifest.ts`, and the hand-mirrored Rust row
  `packages/typecrate/harness/src/tools/catalogue.rs`), and is pinned in all three by
  `src/engine/core/metadata.ownership.test.ts`; `yarn tools:manifest:check` passes, and no `cargo` run
  was performed here (the crate rows stay text-verified, as the Requests section says).
- **Shipped, and the entry it belonged to closed.** B4 landed the same day: `toolActivity`
  (`HarnessToolActivity`, `src/engine/types/index.ts:1700`) is the bounded tally issue **0032**
  proposed, and its acceptance criteria are pinned end to end — `src/engine/harness.delegation.test.ts`
  (the cancelled, turn-cap, cap-at-eight and zero-call cases), `src/engine/harness.agent-results.test.ts`
  (both doors, the persisted row, the reload, and the archive seam), `src/server/workers/lane-commit.test.ts`
  (the lane fold, its receipt digest and its refusals), `src/server/workers/lane-worker-correctness.test.ts`
  (worker mode, the zero-call case) and `src/engine/core/metadata.ownership.test.ts` (the four
  description forms stated against `TOOL_ACTIVITY_NAME_CAP` rather than a second literal). **0032 is
  therefore closed 2026-11-26**, its file deleted and its index row dropped; the surviving notes are
  this list's Operations row on the journalled-child question and the correction below.
- **Two further doors pinned, and the price of the prose, both measured.** The acceptance evidence
  above is not the whole of it, and the final suite found what the first pass had left unpinned.
  `src/server/threads.test.ts:3815`, `:3839` and `:3906` now carry the tally on all THREE doors of
  the same child — the live `agentResult` call, the row the server wrote, and the row that same
  file answers with after a restart — which is the `restore -> snapshot` idempotency pin 0032's
  update demanded of the new key (a row that re-emitted a different tally, or dropped it and
  re-added it, fails the byte-for-byte `rewritten` comparison that closes that case).
  `src/engine/harness.background.test.ts:2570` pins the fourth route: the owed-account delivery an
  ABANDONED scope finally pays at the next turn carries the same tally inside the placeholder it
  upgrades in place. And the prose has a cost this list states rather than rediscovers: two byte
  pins moved because the descriptions grew — `src/engine/harness.tool-list.test.ts:415` (+484
  payload bytes, +476 UTF-8, the whole of it the `agentResult` row, since `delegate` is peer-gated
  and absent from that registry) and `:524` (+794, the same row in DETAILS form, which also carries
  its `offset` schema text) — and a delegating roster's request floor moved **16,362 → 16,567**
  (probed by printing `measureRequestFloor` on the case), which is why `DELEGATE_FLOOR` moved
  **15,896 → 16,101** at `src/engine/plugin/context-compaction.test.ts:4154` with its documented
  466-token offset intact. A wording change that does NOT move that cap does not fail on a number:
  the compaction pass declines to park at all, and the case dies as
  `Thread "thread-1" never reached "paused" (last: running)` — the shape this regression actually
  took, recorded so the next wording pass reads a token figure instead of a thread-state mystery.
- **Correction to B4's own framing, recorded so the refutation is not re-filed backwards.** The work
  order filed the turn-cap case as "a turn-capped child's envelope is EMPTY even though its tool work
  survived", with the `maxTurns: 1` case as its evidence. The envelope is not the empty half: a capped
  child that committed PROSE reports it as `content` AND `partialContent` (pinned in
  `src/engine/harness.delegation.test.ts`, `cuts a child that would have answered one turn later` —
  `content: 'pass 1'`, `partialContent: 'pass 1'`, `cancelledAtMessage: 3`), and a capped child whose
  rounds were all tools reports an empty answer with NO `partialContent` and with
  `stopReason: 'turn-cap'` naming the bound that fired (observed by this pass:
  `{"status":"failed","content":"","cancelledAtMessage":3,"durationMs":10214,"stopReason":"turn-cap"}`;
  the child behind it was a probe, not a fixture, so the count is this pass's own account). The claim
  that survives — and is what B4 actually found — is the **ledger** half: before the tally a stopped,
  prose-less, tool-heavy child left no addressable account of what it DID, and the `turn-cap` child is
  the cleanest reproduction of that gap.
- **B5 stays unconfirmed** — no live async reproduction of a placeholder omitting
  `invocationId`/`threadId` exists, so the reduced P1 row above is not enlarged by it. Group A, B1 and
  B2, the other issues, and the Operations, Security, Documentation, Packaging, Code-health and
  Requests sections of this list were **not** re-audited this pass.
  **Corrected later the same day (2026-11-26, second wave, below):** B5 **is confirmed** — and the P1 row
  is still **not** enlarged by it, for a reason that replaced this one. Group A's pins were confirmed
  passing and B1 and B2 **did** ship after that sentence was written, so what genuinely stayed
  unaudited is the other issues and the Operations, Security, Documentation, Packaging, Code-health and
  Requests sections.

### Second wave of the same pass (2026-11-26)

The parts the wave above left open, landed the same day against the same tree
(`packages/underload/harness` `cabfeff`, every change uncommitted; `packages/typecrate/harness` `39090d0`
and `packages/loadscript/harness` also touched). Recorded as a sub-section of this update rather than a
second same-dated one: it is one pass, split only by when each half was written. The work-order file
`docs/tasks/2026-11-26-delegate-defects-verified-fix-list.md` is now that pass's completed record.

- **B1 shipped — `agentResult` now reports the clamp it used to swallow.** `offsetClamped: true` plus a
  one-sentence `note` whenever the requested offset **strictly exceeds** the stored length, computed once
  as `requested > total` and applied on BOTH the completed row and the failed / cancelled `partialContent`
  branch, by `agentResultClampNote` above `agentResultFor` in `src/engine/harness.ts` (cited by symbol —
  that file moved throughout). Pinned at `src/engine/harness.agent-results.test.ts:672`
  (`reports an offset past the end as a clamp, and an in-range offset as nothing at all`), `:739`
  (`reports the same clamp when paging a stopped child partialContent`) and `:1360`
  (`does not report a surrogate-boundary repair as an offset clamp`) — the last one is why the flag
  cannot lie: a lead-surrogate pull-back changes `page.offset` without ever satisfying `requested > total`.
  Two deliberate deviations from the work order, both recorded there: **`offset === contentLength` carries
  no flag** (that is the honest empty tail, and it is webfetch's own rule —
  `startOffset !== invocation.offset`, `src/engine/tools/webfetch/index.ts:690`), and **no shared constant
  was invented** — the note is a noun-swapped mirror of `src/engine/tools/webfetch/index.ts:871-876`, and
  one constant would churn webfetch's pinned wording because the two tools name their unit differently.
  The work order's "add the field to the agent-result type beside `contentLength`/`hasMore`" is
  **impossible**: that door is untyped — `HarnessToolRuntime.agentResult: (parameters) => unknown`,
  `src/engine/types/index.ts:1456` — so the documented-shape comment precedent beside `partialContent`
  (`src/engine/types/index.ts:1778-1793`) was followed instead, and the `offset` parameter description now
  advertises the clamp (`src/engine/tools/runtime/agentResult.tool.ts:174`).
- **B2 shipped — two refusals, two remedies.** `…; it belongs to agent "X".` when the id is real and
  owned elsewhere (and `…it belongs to agents "A", "B".` when a recycled id sits under two agents),
  `…: no such invocation in this harness.` when it exists nowhere; both built by `agentResultRefusalFor`
  in `src/engine/harness.ts`, pinned byte-for-byte at
  `src/engine/harness.agent-results.test.ts:833`, `:872`, `:939` (the plural) and `:964`. The
  unregistered-agent refusal is unchanged. **The cross-agent lookup the work order asked to be built
  already existed** — `invocationRecordOfInvocationId` (`src/engine/harness.ts:4849`) has no agent filter
  and its record carries `.agent`. The documented **ring behaviour is preserved and newly pinned**: an id
  retired with its transcript stays readable by id and names its owner instead of reading as unknown
  (`:968`), and the pre-existing "a flag is not a deletion" pins still hold (`:407-418`, `:517-523`).
- **`toolCancel`'s enumeration corrected across all three copies** — the follow-on the B4 audit found,
  against 0032's AC7: the tally rides the `toolCancel` door (the released child's envelope carries it)
  but the description never enumerated `toolActivity`, and a field a caller cannot discover is a field it
  will not ask for. Fixed in the entry `src/engine/tools/runtime/toolCancel.tool.ts`, the generated
  `src/engine/core/tool-manifest.ts`, and the hand-mirrored Rust row
  `packages/typecrate/harness/src/tools/catalogue.rs:293`. `toolCancel` is `pendingOnly: true`
  (`src/engine/tools/runtime/toolCancel.tool.ts:77`), so its text rides **no** request catalogue and
  `DELEGATE_FLOOR` is unmoved by it — stated in that constant's own comment.
- **B5: CONFIRMED, by a different mechanism than either explanation, and the contract sentence that
  explained it was false.** A live probe (2/2 round trips, `http://localhost:8800/providers/private/v1`
  with `local/basalt`) showed the **single-child** placeholder carrying **both** ids — so the omission
  needed more than one child. The real path is **two or more `delegate` calls to the same agent in one
  assistant message**: the queued sibling has no child record yet, `delegatedRecordOf` finds nothing, and
  both keys are dropped from its placeholder; after release both children had real ids. Two consequences
  this log owns: the in-source comment's two named causes are wrong **as routes** (a pre-dispatch refusal
  never reaches a pending projection, and `pruneInvocationRecords` skips `status === 'running'`, so
  eviction can never hit an in-flight child), and the sentence *"a missing id means no run, not an unknown
  one"* is **false for a queued sibling** — replaced in both allowlist copies
  (`src/engine/tools/runtime/delegate.tool.ts`, `src/engine/core/metadata.ts`). **No manifest or Rust
  mirror of that text exists** — `grep -c "DELIVERY:"` is **0** in `src/engine/core/tool-manifest.ts` and
  **0** in `packages/typecrate/harness/src/tools/catalogue.rs` (re-measured) — and a new pin in
  `src/engine/core/metadata.ownership.test.ts:810` asserts that absence so a future mirror fails loudly.
  Pinned at runtime by an exact-key case, `src/engine/harness.delegation.test.ts:3326` (`gives the
  started child both ids and the queued sibling neither, then gives that sibling a real id`); the runtime
  was **deliberately not changed** — no invented identity.
- **The Contract P1 row above is CORRECTED but stays OPEN — the honest status.** Its **runtime half is
  done**: the omission is reproduced, pinned, and the false "a missing id means no run" clause is gone
  from both allowlist copies. The row does **not** close, because the half it was filed for is untouched:
  the **base / zero-subagent description still carries no placeholder paragraph at all**, and the
  generated manifest and the Rust row carry **0 occurrences of `DELIVERY:`** — so the catalogue a
  zero-subagent consumer reads still teaches the smaller contract than the allowlist description. The
  row's suggested action (give the base form the paragraph, regenerate, pin it) is unchanged; a
  description edit there moves the byte pins named in the measured-cost bullet above.
- **C2: refuted as filed, and the gap underneath fixed by owner decision.** The refuted row is in the
  table above (an over-cap fork emits no `truncated`/`nextOffset` because the **whole document** is
  refused; `contentLength` is no fork key at any size, `src/engine/types/index.ts:1967-1971`). The
  **owner authorised implementing in this pass**, overriding the work order's own "do not implement" for
  Group C: the over-cap refusal now names the **retained handles** and points at `agentResult` on the
  branch rather than a re-run, and `threadFork`'s description now states the 32,768-byte delivery cap
  (`MODEL_TOOL_RESULT_BUDGET_BYTES`, `src/engine/core/result-budget.ts`), the whole-document refusal, and
  that the branch stays pageable by id — read today at `src/engine/tools/runtime/threadFork.tool.ts:65`,
  with the retained-handle clause sitting above `RetainedHandleKey` in `src/engine/core/result-budget.ts`
  (a `branchId`/`invocationId` earns the "we kept it, page it" clause; a bare `threadId` deliberately does
  not, because a thread addresses a conversation rather than the discarded document —
  `src/engine/core/result-budget.ts:455-461`). **`corrected` — the "`unconfirmed` at line level until the
  final verification pass lands" marking is spent** (the shipped wording was still moving when this was
  written, and the over-cap shape has still never been observed live). The final pass re-anchored the
  clause: `refusalMessage` has two arms (`src/engine/core/result-budget.ts:524`) over
  `parseJsonDocument` (`:420`), `retainedHandleOf` (`:476`) and `REFUSAL_HANDLE_MAX_CHARS` (`:470`);
  **five** refusal rows are pinned whole in `src/engine/core/result-budget.test.ts:177` (a fork
  `branchId`, a delegation `invocationId`, a no-key object, an array, and an over-long handle that falls
  back to the re-run sentence); the refusal is pinned end to end in
  `src/engine/harness.fork.test.ts:307` — delivered whole as the only tool frame with
  `outcome: 'failed'`, then paged back through `agentResult` under the branch id — and the description
  cap is pinned **through `MODEL_TOOL_RESULT_BUDGET_BYTES`, never a bare literal**, across the entry,
  `src/engine/core/metadata.ts`, `src/engine/core/tool-manifest.ts` and
  `packages/typecrate/harness/src/tools/catalogue.rs` by
  `src/engine/core/metadata.ownership.test.ts:867`. The clause is ported in Rust as `retained_handle`
  and a two-arm `refusal_message` (`packages/typecrate/harness/src/tools/result.rs:288`, `:327`) with a
  Rust test (`a_refused_document_that_names_a_retained_branch_is_pointed_at_that_branch`, `:1388`) that
  caught a real defect the TS pins could not — the handle arm's missing sentence terminator — while the
  non-handle arm stayed **byte-identical**. The work order's C2 section carries the shipped refusal
  verbatim.
- **Out-of-package fix — LANDED, and verified on the final tree.** `packages/loadscript/harness/src/types/index.ts`
  mirrors the delegation envelope **without** `toolActivity` and asserted that a stopped child's tool
  calls "are gone for good — 0020's leak boundary and 0032" (`:1735`, and again at `:4460`) — false once
  0032 closed. Corrected here under the same owner decision. **`corrected` on the state of the tree:**
  this entry first recorded the correction as **decided and in flight**, because that file reported a
  clean working tree when the sentence was written — two source workers finished after it, and the change
  is now in the tree: `HarnessToolActivity` (`src/types/index.ts:1695`) plus an optional `toolActivity`
  on all three doors that carry it (`HarnessDelegationResult` `:1798`, `HarnessAgentResultSnapshot`
  `:4547`, `HarnessInvocationArchiveInput` `:4657`), and the forensic sentence rewritten in BOTH places
  it sat (`:1782-1786` and `:4517-4522`) so the client says what the engine says — the calls and their
  result bodies / text stay unretained, the **bounded** tally is retained on a stopped run. The last pass
  closed the two comments this wave had deliberately left out, which still asserted the opposite
  ("a rolled-back run's tool activity is deliberately not retained") in `partialContent`'s note in each
  package — `packages/underload/harness/src/engine/types/index.ts:4629-4634` and the same sentence in
  `packages/loadscript/harness/src/types/index.ts:4517-4522`; both now distinguish the tool calls and
  result bodies that 0020's leak boundary keeps out (so `partialContent` stays text-only) from the
  bounded `toolActivity` tally — `calls`, `settled` and up to `TOOL_ACTIVITY_NAME_CAP` (8) names — that
  0032 does retain. **Comments only, in identical wording on both sides** of the mirror; no type or
  behaviour change. **Nothing makes that file a contractual mirror**: no generator, no test, no document
  pins it to `src/engine/types/index.ts`, which is exactly why no check failed when 0032 shipped — and
  that caveat survives the fix. The mirror-with-guard-test alternative was declined; recorded in the work
  order's Out-of-scope section so the next pass reads it as a decision, not an oversight. **Verification
  on the final tree:** `yarn typecheck` exit **0**, `yarn test` → **183 files / 2,626 tests passed** (in
  `packages/loadscript/harness`).
- **What this wave still did NOT observe** (so none of the above is read as more than it is):
  worker-mode **positive** `toolActivity` is pinned only at the fold / archive-door level, never through a
  live tool-using lane stub; no `cargo test` pins the mirrored Rust **catalogue-row** text (the guards
  for that text are TS-side `sourceOf` greps in `metadata.ownership.test.ts`) — narrowed in the final
  pass, because the crate's **refusal sentence** IS now pinned by Rust
  (`a_refused_document_that_names_a_retained_branch_is_pointed_at_that_branch`,
  `packages/typecrate/harness/src/tools/result.rs:1388`, both arms byte for byte); on-disk persistence and a lane restart were exercised
  **in-process**, not through `src/server/persistence.ts` or a respawned worker; B5's queued-sibling shape
  and the over-cap fork are both pinned **scripted, not live**; and no live multi-sibling `threadFork`
  refusal-naming check was run. **Verification figures, replaced by the final pass.** The figures this
  entry first recorded — full suite **272 files / 5,121 tests**, `yarn typecheck` exit **0**, both
  manifest checks current, `cargo check --tests` exit **0** — were taken **before the last wording
  edits**, exactly as the entry said; the final pass re-ran every check on the final tree: full suite
  **272 files / 5,124 tests passed** (`yarn vitest run`, exit **0**), `yarn typecheck` exit **0**,
  `yarn tools:manifest:check` (34 descriptors) and `yarn plugins:manifest:check` (3 plugins) both
  current and exit **0**, `cargo test` in `packages/typecrate/harness` → **22 suites / 486 tests passed,
  0 failed**, and `cargo check --tests` → exit **0**. The out-of-package mirror re-ran too:
  `yarn typecheck` exit **0** and `yarn test` → **183 files / 2,626 tests** in
  `packages/loadscript/harness`.
- **For the next pass (recorded, not fixed).** Issue **0026** records the **absence** of a `maxChars`
  description pin; it does not contain one. The Code-health "standing test-gap line" already lists that
  trio as still owed, so it stayed open at that date and the work order's citation of 0026 as a
  precedent was wrong. **It closed 2026-12-05 with the trio shipped — see the closure update at the end.**
- **Cross-reference hygiene (as of that pass; superseded by the 2026-12-05 closure update):** the live cross-references are now **0017, 0023, 0026**; the 0032
  mentions in this file were rewritten as **"(ex-0032, closed 2026-11-26)"** — its live gap shipped,
  and what survived moved here (the Operations journalled-child row, and the B4 framing correction
  above).
- Status stays **Open**.

## Update — 2026-12-05 (re-verification; 13 rows closed)

A full re-verification pass over **every row of this list** against the working tree, after the
`src/` → `src/engine/` reorg. Method: each claim was re-checked at source by symbol and grep, never by
the line number the row carried; a row was deleted only where the tree as it stands no longer exhibits
what the row was filed for, and a row whose ask had shrunk was narrowed in place with the closed half
**deleted outright**, per the log's Format rule. **Outcome: 13 rows deleted, 15 rows narrowed or
corrected, 24 rows left exactly as filed** (52 originally open − 13 deleted = 39 live: 15 narrowed, 24
untouched; the 10-row `### Refuted as filed` table was re-checked as a whole and **all ten refutations
still hold**, so it is unchanged). Documentation only: no source file, no test file, no `knowledge.md`
and no `docs/tasks/` file was touched by this pass, and no test or build was run — every figure below was
read or measured directly.

- **Rows closed and deleted (13), with the evidence that closes each.**
  - Contract, the `field-too-long` refusal that said **characters** while the cap counted UTF-16 units:
    both sites now say the unit — `src/engine/core/records.ts:1406` (a list entry) and `:1475` (a plain
    field) each end "…characters, **counted as UTF-16 code units**; the limit is …", and the counting
    rule is argued in the comment at `:1297`.
  - Contract, a `define`d collection naming itself twice (`unicode has no unicode with id "9999"`):
    the fallback is a generic noun now — `recordLabel` returns `'record'` when a collection declares no
    wrapper (`src/engine/core/records.ts:372-373`), with the plural twin at `:377-379`, so the sentence
    is `unicode has no record with id "9999"`; every built-in wrapper noun is untouched and its
    sentences stay byte-identical.
  - Contract, the tool-less `chat` posture not surviving an executable PATCH: **B4** shipped — the
    registry rebuild for a `live` template uses the card's own recorded `creation.toolbox`, recorded in
    presets' own "WHAT AN EXECUTABLE PATCH DOES" note (`src/server/harnesses/presets.ts:608-614`), which
    also states that the durable `HarnessPresetRecord` carries no toolbox column **by design**. The
    row's second half was already corrected in place: `PRESET_MAX_ITERATIONS = Number.POSITIVE_INFINITY`
    at `src/server/harnesses/toolbox.ts:157`.
  - Documentation, the README that never named a mount and never mentioned the interrupted-tool repair:
    both sentences exist now — the persistence section names the service mount
    (`variables: { root: DATABASE_ROOT }`) and the standalone option (`startHarnessServer({ databaseRoot })`)
    at `README.md:5019-5029`, and the restore repair is described at `README.md:5275-5280` (one honest
    caveat: the README still never prints the symbol `repairInterruptedToolCalls` — grep → 0 — but the
    row asked for a **sentence** where a consumer looks, and the behaviour has one).
  - Documentation, the `getOnly` field description stating the wrong boundary: it now says the truth at
    `src/engine/tools/runtime/records.tool.ts:258` — "Only a read that NAMES ids returns it: an `ids`
    read is answered per record, so one id and several ids alike carry the `getOnly` fields whole".
  - Code health, two independent SSE writers with one frame contract: **merged** — the Node adapter
    consumes the single published writer (`src/server/handler.ts:155-171` consumes
    `createHarnessSseResponse`, `src/server/service.ts:221`), so the frame contract, preamble, header
    set, backpressure rule and cancel→abort wiring have exactly one implementation. The WebSocket third
    stays exactly as this row itself ruled it: a separate, deliberate transport.
  - Code health, `ids` mapped without deduplication while the wrapper promised otherwise: **R-0011**
    dedups the read list first-occurrence-wins and refuses the read/write overlap in the same pass
    (`src/engine/core/records.ts:2582-2605`), and the door's own description says so now
    ("A repeated id is read once", `src/engine/tools/runtime/tasks.tool.ts:106`).
  - Code health, `frontend/index.ts` publishing the DOM panels without saying `ui/*` owns the DOM:
    **obsolete, and recorded as such rather than as a fix** — the frontend left this package entirely
    (this package has no `src/frontend/` at all; the client is `packages/loadscript/harness`). The
    residual concern travels with the code and is `@loadscript/harness`'s to answer; it is written here
    so the next pass does not re-file it against this package.
  - Web tools, the `webfetch/request.ts` header quoting 10× stale bounds: the Bounds block states the
    live figures — 1 MiB of response body and 240,000 characters of content, each naming the constant
    below it (`src/engine/tools/webfetch/request.ts:16-22`).
  - Web tools, `declaredBytes` being misnamed: **mitigated by disclosure, and the rename was
    deliberately not adopted** — `contentEncoding` is emitted immediately beside it with the reason
    ("`declaredBytes` stays exactly what the host put in `content-length` (wire size)", D3,
    `src/engine/tools/webdownload/download.tool.ts:1546-1551`). The row's other alternative — a `note`
    when the two differ with no encoding present — is still open as an idea; the misleading-name half is
    answered where a caller reads the result.
  - Web tools, the filename extension appended to a name that already had one: `resolveName` appends
    ONLY when the name has no extension (`hasExtension` guard,
    `src/engine/tools/webdownload/download.tool.ts:1041-1051`), so `CHANGELOG.md` stays `CHANGELOG.md`
    whatever the MIME says, and the 200-character budget shortens the BASE rather than the extension.
  - Web tools, the provider-agnostic `category` combination guard: **F11** gated all three combination
    refusals on the one provider they were measured against — `provider === 'exa' &&` at
    `src/engine/tools/websearch/index.ts:451`, `:457`, `:463` — so a Tavily or Linkup call is no longer
    refused on Exa's behaviour.
  - Requests (typecrate), the README claiming "the two built-ins" while the crate ships three: both rows
    say three now — `packages/typecrate/harness/README.md:32` ("the **three** shipped built-ins as a
    `static` table (`BUILTIN_PLUGINS: [PluginMetadata; 3]`)") and `:220` ("**three** built-ins' metadata").
- **Rows narrowed or corrected (15), what changed in each.** The row text carries the full evidence;
  this is the index of the pass.
  1. `HarnessUsage` naming vs OpenAI — the dead `distribution/chat-assistant` consumer cite is deleted
     (that package no longer exists); the row rests on the missing helper, re-anchored at
     `src/engine/types/index.ts:398-411` against the transport's private, unexported reader at
     `src/engine/transport/openai.ts:920-930`.
  2. Snapshot holds no provider config — the snapshot version is corrected **2 → 3**
     (`src/engine/core/snapshot.ts:109`); the rule is still stated in a type comment ONLY
     (`grep -c "no provider configuration" README.md knowledge.md` → 0 / 0), so the ask stands.
  3. `toolCancel` release race — "asserted exactly once" is closed (two assertions now,
     `src/engine/harness.delegation.test.ts:2214` and `:2315`, BOTH the cancelled shape), so what stays
     open is the ANSWERED-after-release branch; race re-anchored at `src/engine/harness.ts:6870-6878`.
  4. Delegation identity step 3 — the owed 64-record live-eviction case was answered on 2026-11-26
     (`src/engine/harness.agent-results.test.ts:1868`, the evicted-id refusal at `:1885-1889`, the
     unreachable no-ledger branch pinned whole at `:2481-2512`); the set-difference half stays, at
     `src/engine/harness.ts:7246`.
  5. `partialContent` `min: 1` — narrowed to its residue: the BOUND is documented
     (`knowledge.md:3409`, restated at `:3605`), the **declined** present-and-empty key is not
     (`grep -c "AC2" knowledge.md` → 0).
  6. REST resumability (Operations) — "carries no stop reason at all" was FALSE and is deleted: the
     view/snapshot plane ships it (`src/server/protocol.ts:644`, with its absent-means-nothing rule at
     `:640-643`, and the compact surface at `:779`). The surviving gap is REST-only: `ThreadSummary` /
     `ThreadResource` (`src/engine/shared/harness-api.ts:3013-3109`, `:3109`) carry neither
     `stopReason` nor `resumable` (grep → 0), `budget-exhausted` is typed and resumable but never
     produced, and `api-error` is the classifier's catch-all arm (`src/engine/harness.ts:17681-17733`).
  7. Journalled child frames (Operations) — **relabelled an open documentation question**: still
     `unconfirmed`, and answering it needs a runtime trace, so the action is now "trace, then write it
     down"; append site re-anchored to `src/server/sessions.ts:6754`.
  8. Guarded-write payload — reduced to the named-wire-type residue: the `knowledge.md` home shipped
     (`knowledge.md:2500-2516`, `guarded-write` named at `:2507`) and the message-append is recorded as
     an accepted decision in source (`src/engine/core/records.ts:2061-2075`); `details?: unknown`
     (`src/engine/util/errors.ts:24`) and the absence of any `*Details` type is all that is left.
  9. `requireClarification` — kept in full (knowledge.md and README still name it 0 times), with the
     home that now exists recorded honestly as a TASK record, not package doc
     (`docs/tasks/2026-11-26-delegate-defects-verified-fix-list.md:84-101`, which also supplies the
     prose-completion pin `src/engine/harness.delegation.test.ts:1370`); property cite re-anchored to
     `src/engine/tools/runtime/delegate.tool.ts:168-171` and `src/engine/core/tool-manifest.ts:1649`.
  10. Oversized modules — re-measured with `wc -l` today: `src/engine/harness.ts` **21,781** ·
      `src/server/sessions.ts` **13,857** · `packages/loadscript/harness/src/frontend/main.ts`
      **17,703** · `packages/loadscript/harness/src/frontend/ui/turns.ts` **14,142**, with the fact that
      two of the four moved to `@loadscript/harness` recorded in the row.
  11. Stale in-source claims — the `case 'subagents'` half deleted (that surface is gone;
     `src/engine/harness.ts:2037-2040` now states "THERE IS NO DELEGATION ALLOWLIST ANY MORE"), the
     `stringContaining('Subagents: …')` cite corrected to the wording that replaced it
     (`src/engine/core/metadata.ownership.test.ts:538`), and the seven `as TaskResult &` narrowings
     re-anchored (`src/engine/harness.task.test.ts:451`, `:732`, `:940`, `:1113`, `:1140`, `:1170`,
     `:1192`), with the `src/engine/agents/guidelines.ts:96-102` line cites re-anchored to
     `delegateDeclarationFor` (`src/engine/harness.ts:3133`) and `declaredForDiscovery` (`:3150`).
  12. Standing test-gap line — the general "wording pins for model-facing descriptions" item is
     **deleted as no longer a gap** (`src/engine/core/metadata.ownership.test.ts` carries **27** exact
     `toBe`/`toEqual` description-and-schema pins against one `stringContaining`); the row now lists the
     FOUR still owed — threadless-caller `threadSend` note (re-anchored to `src/engine/harness.ts:8858`
     and `liveSiblingNoteFor` `:8931`), lane reply boundary, `reset()` owed-account read, and the
     `delegate` `maxChars` trio owned by **0026** (closed 2026-12-05; the trio shipped — see the
     closure update at the end).
  13. webfetch truncation — **reframed**, because the filed arithmetic is moot after the F1 rework: the
      cap is `MAX_RESULT_BYTES = 32 * 1024` and the budget is priced in the harness's escaped-byte
      currency against the real envelope (`src/engine/tools/webfetch/request.ts:107`, `:118`, `:127`), so
      neither 60,314 nor 63,488 is asserted any more. What survives: the fit loop still returns at the
      FIRST 5% step that fits, with no byte-level refinement
      (`src/engine/tools/webfetch/index.ts:485-488`), and the result has no `bytes:` key — `contentBudget`
      exists only as a `stopReason` VALUE (`index.ts:1051`, `:1088`), which names the bound but not its
      size.
  14. `@underload/service` pre-parses the body — the sub-claim "since T15 no in-package route reaches
      either writer" is **false and deleted** (both writers are route-reachable:
      `src/server/service.ts:691`, `src/server/handler.ts:309`, and since the writers merged there is one
      implementation with two callers); pre-parse, swallowed-parse-failure and no-handler-signal are kept
      and re-anchored to `packages/underload/service/src/server/start.ts:811-850`.
  15. Rust crate pre-IT19 rollback — "cargo has not been run" is **deleted**, superseded by this file's
      own 2026-11-26 record (`cargo test` → 22 suites / 486 tests passed, `cargo check --tests` exit 0);
      the rollback / no-`inactive` drift stays at `packages/typecrate/harness/src/turn.rs:43`, and the
      order-parity test is re-anchored to `packages/typecrate/harness/tests/tools.rs:341`.
- **Figures in this file that are historical — read them as dated, not as current.** `DELEGATE_FLOOR`
  **16,101**, recorded by the 2026-11-26 wave, is that day's value; the constant is **17,389** today at
  `src/engine/plugin/context-compaction.test.ts:4374`, and its documented 466-token offset to the plain
  summarize floor is unchanged. The same caution covers the byte-pin deltas (`+484` / `+794`) and the
  `16,362 → 16,567` request floor from that wave: they describe the descriptions as they stood on
  2026-11-26. And this package ships no `src/frontend/` at all now, so any row that cites a frontend
  path is describing `@loadscript/harness`.
- **Cross-reference hygiene (as of that pass; superseded by the Closure update — 2026-12-05 at the end of this file).** The live cross-references are **0017, 0026, 0037, 0038, 0039**.
  **0023 closed 2026-11-25** with the F8 delegate-diagnostics pass: an unrecognised `scope.tools` entry
  is now named back to the caller on `HarnessDelegationResult.notes` (`delegateScopeNotesOf` at
  `src/engine/harness.ts:6941-6960`, `unrecognisedScopeToolsOf` `:7780-7799`, pinned by
  `src/engine/harness.delegate-diagnostics.test.ts:147-282`) — that entry's own minimum acceptance
  criterion — and **0036** (Fixed 2026-11-15) had already been recorded closed here. Both files are
  deleted, so the **0023**/**0036** mentions in the Status header and in the dated sections above are
  history, not live pointers; their surviving notes are the rows this list already carries (the
  Operations "(ex-0036)" row and the Requests "(ex-0036)" row).
- **Anchor policy for this pass, stated so the next one reads it correctly.** Every row this pass
  touched carries **2026-12-05** anchors. Every row it did not touch keeps the anchors it was filed
  with — most of them pre-reorg `src/tools/…`, `src/core/…`, `src/harness.ts:…` — and the Status
  header's one-move-stale banner still governs them. This pass deliberately did NOT attempt a
  whole-file re-anchor: a re-anchored cite nobody re-verified would read as stronger evidence than a
  stale one that says it is stale.
- Status stays **Open**.

## Closure update — 2026-12-05 (0017 / 0026 / 0037 / 0038 closed; 0039 refuted)

The five numbered entries the 2026-12-05 re-verification pass still carried were dispositioned later
the same day. Their files and index rows are deleted; this section is the list's dated record of the
closures and of the live rows that had to move because of them. **No row was deleted by this
closure pass and the list stays at 39 live rows (plus this record); the `### Refuted as filed` table
now holds eleven rows.** The issue log's own `README.md` carries the current live-state closure line.

- **0017 — CLOSED, accepted by an independent review.** The Rust port's production pump
  (`packages/typecrate/harness/src/store/turns.rs` `pump_loop` / `dispatch_turn_before`) emits
  `turn.before`; the store-backed `PluginRuntime` (`src/store/plugin_runtime.rs`) writes the durable
  lane, and `src/plugin/context_compaction.rs` commits the summarize instruction once, raises the
  lane at that commit, and keeps/reverts on the run/idle hooks. Full crate rerun on the accepted
  tree: **744 passed, 0 failed, 1 ignored**. Limits kept: run-boundary trigger, not every model
  round; full summarize request/range finalization, per-model trigger, overflow ladder and
  exclude-mode prune remain outside that port.
  - Live rows moved: the Operations display-lane row no longer calls the crate drift "surviving";
    the Requests (typecrate) row records the closure and keeps only the durability-shape drift.
- **0026 — CLOSED, accepted; one review-found edge corrected.** `maxCharsClamped` + a truthful
  `note` now ride the completed envelope, the unfinished/timeout envelope and the `toolCancel`
  reprint; the model schema refuses over-ceiling values; the schema/prose/cross-copy equality pins
  landed. The T9 fractional-in-range edge (a floored `1.5` no longer claims the 8,000-character
  ceiling) was corrected in this pass. Full TS suite before that one-line correction: **308 files /
  6,011 tests passed**.
  - Live row moved: the Code-health standing test-gap row lost the `maxChars` ceiling trio (its
    former item 4) and now lists THREE missing pins, not four.
- **0037 — CLOSED, accepted by an independent review.** Request-scoped tracked relay identity,
  pre/post-head silence rotation, the thrown/graceful-cut log distinction, and the AC3 documented
  fallback shipped in the owning packages (route **19/19** shuffled included, Strata **21/21**, new
  Basalt tracking **6/6**). Two Basalt cost expectations and the other catalogue/vault failures were
  demonstrated pre-existing and out of scope.
- **0038 — CLOSED, code accepted; caller/operator docs landed in this pass.**
  `provider.totalTimeoutMs` / `HARNESS_PROVIDER_TOTAL_TIMEOUT_MS` (default `0`, per-attempt
  `attempt-total`, existing 4-attempt ladder, unchanged defaults) is documented in the README,
  `.env.example` and `knowledge.md`, including that the server's `providerTimeouts` readout has no
  `RunnerSettings` mirror.
- **0039 — REFUTED AS FILED** (row added to `### Refuted as filed` above). `registration: { mode }`
  is the shipped-built-ins channel; a custom/folder tool's documented channel is `tool({ mode })`,
  so the folder loop not binding the scanner row is not a contract violation. The separate
  `cloneToolDefinition` mode-drop residual is retained as a pointer in that refutation row only.
- **Cross-reference hygiene.** No live numbered cross-reference remains. Every mention of the five
  in the dated sections above is historical and marked as such; no file path to a deleted issue is
  left as a live citation in this list.

- Status stays **Open** (0007 is the only live file).
