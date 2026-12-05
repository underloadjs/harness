# Issue log

Open gaps and improvement requests against `@underload/harness`. Each file is one
issue: a verified gap between what a consumer needs and what the published
surface provides, with the evidence needed to re-check it.

These are **not** bug reports about behaviour that contradicts the docs. Every
entry below describes behaviour the package implements on purpose; the issue is
that the documented design leaves a consumer unable to reach a capability the
package's own model already implies. Where the omission is deliberate (a
security rule, a dependency rule, a gateway-compatibility rule) that is stated in
**Why it is the way it is**, and the proposal works inside the rule instead
of against it.

The log currently holds **one entry**: 0007 (the review list). **No numbered gap is live.**
On **2026-12-05** the last five numbered entries were dispositioned — **0017, 0026, 0037 and
0038** closed as implemented and independently accepted, and **0039** refuted as filed — so their
files and index rows are deleted as the Format section below requires, and 0039's refutation plus
the separate `cloneToolDefinition` residual recorded with it live in 0007. Every other entry these
passes produced has closed —
fixed at HEAD, refuted, or reduced to an alternative the owner declined — and its file and index
row are deleted the same way, with any surviving note moved into 0007. The most recent closures
are **0017, 0026, 0037, 0038 and 0039** (2026-12-05); **0023** and **0036** closed earlier and
their files and index rows are gone too.

**2026-12-05** was also a full re-verification pass over every then-open entry against the tree
at that time (the package re-laid its `src/` out under `src/engine/` since these entries were
filed, and several of the other packages moved too): 0007 lost 13 rows that closed and had 15
more narrowed, 0026 lost three evidence rows whose probes and cites no longer exist, 0039 lost
the row that demanded a correction to the heartbeat task's risk table (that table now carries the
correction itself), and 0017 and 0037 gained dated updates that re-anchor every claim still
standing rather than leaving it on a dead path. That pass closed no entry and weakened none; the
closure pass is recorded below.

The records-store stress test — 7 threads across 5 agents writing the same collections
concurrently — found no defect in the concurrency contract: no lost updates under a
same-`rev` race, `mergeDisjoint` refused an overlapping-field merge, and every batch was
atomic (no partial write on a rejected call). Its entries were the ergonomics and
consistency gaps around that core, not defects in it, and all of them have shipped; the
findings from that run that are doc wording or a wrong unit on one key live in 0007.

The web-tool stress test — 40+ calls against live providers, then re-checked reviewer by
reviewer — has no standalone entry either. Several claims as first filed were **refuted**
(a "mismatch" that was gzip compressed-vs-decoded length, a `pageCharacters` figure that
was correct, a `query`-mode exclusion that would have broken correct answers) and those
refutations are recorded in 0007 so the same claim is not re-filed; what survived that
pass is 0007's web-tools section.

**0032** was the only one of the three entries the 2026-11-14 `delegate`/thread reconciliation pass
filed that outlived the passes after it, and it **closed on 2026-11-26** with the bounded
`toolActivity` tally it proposed — a stopped run's calls, how many of them reached an outcome, and
the up-to-8 busiest names, on `delegate`'s unfinished envelope, the `agentResult` row, the durable
snapshot and the lane archive chain. That pass's stress report is not in this repo, so what the entry
kept as an **unconfirmed** observation (whether a delegated child's own `tool` frames reach the
PARENT turn's session journal) survives as a row in 0007's Operations section rather than as a gap:
it is an operator-side surface, and 0032 itself listed it as out of scope.

## Closure update — 2026-12-05

The last five numbered entries — **0017, 0026, 0037, 0038** (implemented and independently
accepted) and **0039** (refuted as filed) — are closed, and their files and index rows are
deleted. 0039's refutation and the surviving notes/residuals of all five live in 0007 (its
`### Refuted as filed` table and its **Closure update — 2026-12-05** section). The Rust port's
documented limits — the run-boundary trigger and the lane-relevant summarize slice only — live in
`packages/typecrate/harness/knowledge.md` and its README, not as an open issue. No numbered gap is
live, and no deleted entry has a live pointer left in this log; mentions in the dated pass records
above are history.

## Index

| Issue | Area | Severity | One line |
|---|---|---|---|
| [0007](./review-list-improvements-review-list.md) | cross-cutting | Review list | Everything else found during review — plus the records-store stress-test items that are doc wording or a wrong unit on one key — listed separately for the package owner to triage. The live file carries no live numbered cross-reference: the five entries this table used to name were closed/refuted on 2026-12-05, and 0039's refutation plus its one residual are rows in 0007. |

## Format

Every issue file uses the same sections, in this order, so an owner can compare
entries and decide without re-reading the source:

1. **Status / Severity / Area / Date opened.**
2. **Context** — who hit it and what they were building. One paragraph.
3. **Gap** — what the consumer needs, stated as a capability, not as a fix.
4. **Why it is the way it is** — the existing design rule, with the source
   reference that proves it is intentional. If this section is empty the issue
   is an oversight, not a trade-off.
5. **Evidence** — `path:line` facts only. A reader must be able to re-check
   every claim in minutes.
6. **Proposal** — the smallest change that closes the gap, plus alternatives
   considered and why they were rejected.
7. **Acceptance criteria** — observable conditions that close the issue.
8. **Tests to add** — the named test files that must cover it.
9. **Out of scope** — what this issue must not grow into.

Severity vocabulary: **Blocking** (a consumer cannot ship the feature at all
without forking the package), **Significant** (shippable only with meaningful
duplicated code), **Minor** (ergonomics or drift risk), **Review list**
(no single fix, decisions to make).

Rules of the log: an issue is never edited to hide a regression — a correction
goes in a `## Update` section with its own date; **when part of an issue is
closed, that part is deleted outright — from the title, from **Gap**, from the
**Evidence** table, from **Proposal**, from **Acceptance criteria** and from
**Tests to add** — and the header records the reduction with its date. A closed
item is not kept as a footnote or a changelog entry: the log holds only live
gaps, and the history of what was removed is git's, not the file's**; when a
whole issue closes, the file is deleted and its index row dropped, and any
surviving note moves into a sibling issue or into 0007; a claim without a source
reference is marked `unconfirmed`.
