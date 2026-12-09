// The in-memory harness registry.
//
// WHY THIS EXISTS
// ---------------
// The catalogue used to be a frozen array of presets: the only harnesses a client
// could run were the ones shipped with the package. The registry now starts from
// INDEPENDENT COPIES of the shipped templates (R20.1): every card is an editable
// application entry, a client may create a harness (an explicit roster, optionally
// an entry agent and a rank map), and PATCH produces a new immutable entry.
// Everything is in-memory only: there is no persistence layer, so a restart returns
// to the shipped templates. That limitation is documented in README.md/knowledge.md.
//
// There is NO read-only harness concept. `editable` survives on the wire as a
// compatibility field and is always true; the registry never gates on it, and a
// non-live template (an injected scripted or extra-tool preset) is editable too.
//
// INVARIANTS
// ----------
//   - a NON-EMPTY explicit roster in declaration order; the first name is the entry
//     default when `entry` is omitted, and `entry` must always name a member;
//   - a RANK MAP keyed by agent id with A–Z letter values, RESOLVED so EVERY member
//     is keyed: a request may name fewer, and the rest take one rank BELOW the lowest
//     rank the request stated, entry agent included (./toolbox.ts `resolveRosterRanks`,
//     the host mirror of the kernel's fill at ../harness.ts:1505-1545). There is
//     NO "exactly one primary" invariant any more — the rank model allows ANY
//     NUMBER of Rank A agents, and what each may do follows from its rank alone
//     (../types/index.ts `isLowerRank`: delegation goes strictly downward);
//   - a member is never listed twice, and every name must be a known TRUSTED agent
//     id (src/agents);
//   - names are unique (case-insensitively) and a client may not take a built-in
//     name or a legacy alias;
//   - create() adds a NEW preset object and update() REPLACES one. Nothing is
//     mutated in place, so an already-created session — which captured the preset
//     it was built with — keeps its old factory and descriptor. "Registry changes
//     affect future sessions only" is therefore a structural property, not a
//     convention.
//
// TEMPLATE PRESERVATION
// ---------------------
// A PATCH is split into two kinds:
//   - metadata only (title/description) — keep the captured factory and every
//     executable field, so a scripted fixture stays scripted and a live harness
//     keeps the exact closure a session captured;
//   - executable (the roster, the entry agent, the rank map and the per-agent maps:
//     agentModels, agentInstructions, agentColors) — rebuild from the template:
//       'live'     → createProfiledHarness (unchanged behaviour);
//       'scripted' → upgrade to a LIVE profiled harness and correct the descriptor
//                    (requiresEndpoint, shared toolbox, environmentTools) so the
//                    card stops claiming scripted behaviour it no longer runs;
//       'flaky'    → rebuild the live toolbox with the example extra retained.
// A hand-built/injected preset without a `template` defaults to 'live'.
//
// PER-CARD REBUILD METADATA (B4)
// ------------------------------
// An executable rebuild must replay the posture the CARD was built with, never the
// deployment-wide `HarnessRegistryOptions.creation` default: a boot preset may be
// tool-less, carry its own `extraTools`/`extraToolSources`/`toolFolders`, or a finite
// budget, and `presetFromRecord` must reproduce a frozen session on that same posture.
// `HarnessPreset.creation` (./types.ts `HarnessPresetCreation`) records it in memory;
// `rebuildToolboxOf` is the one rule `update()` and `presetFromRecord` share. Durable
// records still carry no closures and no toolbox columns — the metadata is rebuilt from
// the boot configuration (or the injected preset) on every process start.
//
// A card whose factory was supplied by the host (`creation.factory === 'advanced'`) is
// NOT rebuildable from a roster/map patch. `update()` refuses such a patch with a 409
// naming the boot configuration, and a frozen-session restore reuses the still-available
// factory only when every executable field matches the record. Silently substituting a
// `createProfiledHarness` would run a team/toolbox the host never declared.
//
// EVERY SHIPPED TEMPLATE IS 'live' NOW. 'scripted' and 'flaky' were the markers of the
// `demo` and `flaky` example presets, which are deleted; the branches below stay because
// the value is DURABLE — an installation may hold a saved row or a frozen session that
// names one — and because an injected preset may declare either. What changed is the
// 'scripted' REBUILD: it used to find its factory by name in a shipped superset that no
// longer exists, so a scripted record this build cannot supply is now an explicit error
// (see `presetFromRecord`).
//
// DELETION (T5)
// -------------
// `remove()` takes a harness out of the catalogue for good. Two different problems
// have to stay distinct:
//   - a USER harness (builtin:false): its row is written from `list()`, so removing
//     the entry removes the row and the next restart has nothing to resurrect.
//   - a SHIPPED built-in: the registry always starts from the templates in
//     ./presets.ts, so "the row is gone" is not enough — a restart would ship it
//     again. A deleted built-in therefore leaves an additive TOMBSTONE (the name in
//     `deletedBuiltins`, persisted as `deleted` in the database). Restore replays
//     tombstones BEFORE the saved rows, and `create()` clears the tombstone for the
//     name it takes so a re-created harness survives its own restart.
// Aliases follow their target: `writer` is an alias of `instruct`, so it resolves
// to nothing while `instruct` is deleted and resolves again once it is re-created.
// The alias NAMES themselves stay reserved, deleted target or not.
//
// SHIPPED-DEFAULT REFRESH (T3)
// ----------------------------
// restoreHarnessRegistry() replays a saved built-in row only when it differs from
// what this build ships. To keep an improved default (a wider roster, a moved
// rank map, a new title) from being pinned by an old copy, a row whose executable
// fields still match LEGACY_PRESET_DEFINITIONS (./presets.ts) is treated as an
// unmodified shipped default and refreshed; a row with any executable difference is
// treated as a customisation and replayed. Frozen sessions are unaffected: they
// rebuild from their own record (see ./sessions.ts restoreSession).
//
// The rank pass makes that legacy table HISTORICAL in a new way: it is written in
// the CURRENT `entry`/`ranks` vocabulary, and a row saved before the rank pass
// cannot be read at all — ./persistence.ts refuses the old durable keys outright
// (clean break, no dual read). What the table still does is prove "the operator
// never customised this row" for a row in the rank vocabulary that matches an older
// shipped roster.
//
// VALIDATION OWNERSHIP
// --------------------
// Field/type validation that concerns the wire (unknown properties, non-object
// bodies) lives in src/server/api.ts. Semantic validation — known agents, duplicate
// ids, rank letters, reserved names — lives here, because both the HTTP API and any
// future caller must agree. Registry failures carry an HTTP status so the dispatcher
// can map them without re-deriving one.
//
// Cross-references:
//   - ../src/agents/index.ts — the trusted profile registry
//   - ./presets.ts           — the shipped templates
//   - ./toolbox.ts           — createProfiledHarness / createToolboxHarness
//   - ../sessions.ts  — resolves a session's harness through find()
//   - ../api.ts       — POST/PATCH /harnesses and GET /agents

import { agentProfiles, isAgentProfileName } from '../../engine/agents';
import type { AgentProfile } from '../../engine/agents';
// THE RANK MODEL. `AgentRank` is the A–Z letter union, `AGENT_RANKS` the same union
// as DATA (highest first, so a message can name the range honestly), and
// `isAgentRank` the untrusted-input guard every boundary validator routes through
// (../types/index.ts). This layer validates rank VALUES and their KEYS; the
// ordering and the delegation predicate (`rankIndexOf`/`isLowerRank`) stay with the
// kernel, which is the only place that decides who may hand work to whom.
import { AGENT_RANKS, isAgentRank } from '../../engine/types';
import type { AgentRank, HarnessPrefixTurn } from '../../engine/types';
import type { HarnessPreset, HarnessPresetCreation, HarnessToolboxDefaults } from './types';
import type { HarnessAgentRecord, HarnessPresetRecord } from '../persistence';
import { attachDefaultAgentState, createAgentState } from './agent-state';
import type { AgentProfilePatch, AgentState } from './agent-state';
import { LEGACY_PRESET_DEFINITIONS, presets } from './presets';
import type { LegacyPresetDefinition } from './presets';
import { WEB_FETCH_TOOL_NAME, WEB_SEARCH_TOOL_NAME } from '../../engine/harness';
// The browser family's four wire names (./browser.ts). "Is the browser row on?" is a
// question about ANY of them since 2026-11-29, and this is the second place the answer must
// agree with the first (./toolbox.ts `CORE_ENVIRONMENT_TOOL_NAMES` /
// `declaredToolboxNames`), so both read one array rather than two spellings.
import { BROWSER_TOOL_NAMES } from './browser';
// THE CANVAS FAMILY'S THREE WIRE NAMES (./canvas.ts), read by the restore path below with the
// same `some` rule as the browser family: one `canvas` opt-in registers all three rows over one
// canvas instance registry, so a durable record naming ANY of them is a record whose factory had
// the family ON. This is the third place that answer must agree (./toolbox.ts
// `declaredToolboxNames` projects the same array and ./boot.ts cross-checks against it), so all
// three read one array rather than three spellings.
import { CANVAS_TOOL_NAMES } from './canvas';
import {
    SHARED_TOOL_NAMES,
    agentsFromProfiles,
    createProfiledHarness,
    createToolboxHarness,
    declaredToolboxNames,
    resolveRosterRanks
} from './toolbox';

// Legacy preset identifiers. The catalogue is agent-named now, but a CLI
// invocation, script, or bookmarked API client written against the old names must
// still run. Aliases resolve to the canonical harness and are never listed a
// second time; they are also reserved so a user-created harness cannot shadow
// one. `writer`/`assistant` both meant "one agent" and map to Instruct;
// `researcher` maps to the `research` card, whose title is now "Explore".
//
// TITLES ARE NEVER NAMES, and that is deliberate. `workspace`, `research` and
// `planner` keep their ids while their visible titles moved to Analyst / Explore /
// Manager. No alias was added for any title — old ("Coder") or new — because
// reserving a name could collide with a user-created harness of that name on a
// restart (the row would be rejected and the database restore would fail), and
// because the id, not the title, is what a URL path and a session record carry. The
// picker shows the title and the CLI listing shows the pair, which is the discovery
// path.
//
// WHY `general` AND `debugger` ARE NOT ALIASES EITHER: they are shipped TEMPLATES,
// so their names are taken by `nameTaken` above rather than reserved here. An
// installation that already has a user harness called `general` does not fail to
// restore: the saved row's name matches this build's template, so
// `restoreHarnessRegistry` takes its update branch and replays the operator's fields
// onto the shipped entry (`update` below, with the matching note above
// `LEGACY_PRESET_DEFINITIONS` in ./presets.ts).
export const PRESET_ALIASES: Readonly<Record<string, string>> = {
    writer: 'instruct',
    assistant: 'instruct',
    researcher: 'research'
};

// A harness id appears in a URL path and in a session record. Letters first (so
// it is never confused with a number), then letters/digits/_/-, at most 64.
const NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

// Bounds on human text. There is NO length limit: title and description are the
// bytes the caller saved, and a descriptor is not asked to fit any budget.

// A harness with a huge roster is almost certainly a mistake (and every name
// is a trusted id, so the useful ceiling is tiny). The agent registry has ten
// profiles today (seven real roles, the summarizer, two fixtures), so the largest
// roster a user can even name is ten; 16 leaves room for a few more roles without
// allowing an unbounded array. This is a ROSTER cap, not an allowlist cap: there is
// no allowlist any more, and a roster of any size can hold any number of Rank A
// agents — rank, not headcount, is what limits delegation.
const MAX_ROSTER_AGENTS = 16;

// A model id is an identifier for the session's own provider — the client may
// choose which one, never where it comes from. There is no length bound; control
// characters are still rejected because a provider id with a newline is a
// header-injection smell, not a model.
const MODEL_ID_PATTERN = /^[^\u0000-\u001f\u007f]+$/;

// Instruction text keeps its prose shape: tab, newline and CR are allowed (a role
// definition is often multi-line), every other control character is rejected. The
// text itself has NO length bound.
const INSTRUCTION_TEXT_PATTERN = /^[^\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+$/;

// Accepted per-agent identity COLOR (R2): a CSS hex color, 3/4/6/8 digits, either
// case. This is deliberately the SAME expression the library validates at agent
// construction (src/core/agent.ts `AGENT_COLOR_PATTERN`) and the same expression the
// HTTP contract publishes (`harness-server.swagger.yaml` `agent_colors.pattern`): a color the
// edge accepts is always one `agent()` accepts and a UI can always paint. The
// duplication is only about the ERROR, not the rule — here a rejection must be a 400
// that names the offending agent, while `agent()` names the agent it was configuring.
// src/server/harnesses/registry.test.ts pins the two layers to one shared
// accepted/rejected sample set so they cannot drift.
const AGENT_COLOR_PATTERN = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

// What a client may supply when creating a harness. No provider settings, tools,
// or model: those are trusted/configured server-side. `agentInstructions` (T3) is
// the one text-shaped field, and it is an OVERRIDE stored on this harness — the
// trusted profile in src/agents is never rewritten by it.
//
// THE RANK MODEL replaced `primary` + `subagents`:
//   - `agents` is now an EXPLICIT roster (it used to be derived as
//     [primary, ...subagents]). Its ORDER is load-bearing: the first name is the
//     entry agent when `entry` is omitted, so a client that cares about routing
//     states the order it means, and a PATCH that restates the roster keeps the
//     entry it already had whenever that agent is still a member;
//   - `entry` is optional ROUTING. Omitted means "the first name of `agents`";
//     stated means it must name a member. It says nothing about authority — two
//     members may both hold Rank A, and the entry may hold any rank;
//   - `ranks` is the AUTHORITY map, agent id → A–Z letter (A highest). Delegation
//     is derived from it alone: an agent may hand work only to a STRICTLY lower
//     rank, so there is no allowlist field left to send. Keys must name members, and
//     the stored map covers EVERY member (a request may name fewer — the server fills
//     them; see `resolveRosterRanks` in ./toolbox.ts).
export type HarnessRegistration = {
    name: string;
    title?: string;
    description?: string;
    // THE ROSTER, in declaration order (first = the entry default). Required: a
    // definition with no agents is not a harness, so an empty or missing roster is
    // a 400 rather than a silent single-agent default.
    agents: readonly string[];
    entry?: string;
    ranks?: Readonly<Record<string, AgentRank>>;
    // Per-agent model overrides (R9): agent id → model id. Optional; an omitted
    // member uses the session's model. Only ids are client-supplied — never a
    // provider, base URL, or credential.
    agentModels?: Readonly<Record<string, string>>;
    // THE HARNESS-WIDE DEFAULT MODEL (T6). Optional; a non-blank model id sets it and a
    // blank/null value on create means "no default" (the same optional-scalar convention
    // as an omitted title). It is the model every member without an explicit
    // `agentModels` entry inherits; see ./types.ts `HarnessPreset.defaultModel` for the
    // resolution order and the frozen-session rule.
    defaultModel?: string | null;
    // Per-agent instruction overrides (T3): agent id → instruction text. Optional;
    // an omitted member runs its trusted catalogue instruction.
    agentInstructions?: Readonly<Record<string, string>>;
    // Per-agent identity colors (R2): agent id → CSS hex color. Optional, and
    // display-only — it changes what a host paints, never what an agent runs. Values
    // must be a hex color (`#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`) and keys must name
    // a member, exactly like the two maps above.
    agentColors?: Readonly<Record<string, string>>;
    // Per-agent PRESET HISTORY (U6): agent id → that member's complete ordered band of seeded
    // `system` / `user` / `assistant` turns. Optional, and the fourth map of the same shape:
    // keys must name a member, and a supplied band REPLACES the whole history rather than
    // appending to one. An EMPTY array is a value, not an omission — it states "this member
    // starts with no preset history" — so the map is normalized key-by-key rather than by
    // emptiness (see `normalizeAgentPrefixes`).
    agentPrefixes?: Readonly<Record<string, readonly HarnessPrefixTurn[]>>;
};

// What a client may change on an existing harness. `name` is immutable: a rename
// would break sessions, bookmarks, and the UI's selected card.
//
// THE THREE ROSTER FIELDS ARE INDEPENDENT, which is what a PATCH needs:
//   - `agents` REPLACES the roster (order included). Members are the only thing
//     that decides whether an override key or a rank key is legal;
//   - `entry` re-targets routing alone. An omitted `entry` keeps the current entry
//     when the same patch leaves it a member; when the patch REMOVES it, the entry
//     falls back to the first name of the new roster — the same default create()
//     uses, so a patch can never leave a harness pointing at an agent it dropped;
//   - `ranks` REPLACES the authority map (`{}` clears every rank). An omitted
//     `ranks` keeps the current map restricted to the surviving members.
export type HarnessPatch = {
    title?: string;
    description?: string;
    agents?: readonly string[];
    entry?: string;
    ranks?: Readonly<Record<string, AgentRank>>;
    // REPLACE semantics when present (not merge): the patch states the map the
    // harness should have afterwards, so `{}` clears every override, and an agent
    // the patch omits falls back to the session model. Keys must name a FINAL
    // member; an existing key for a member the same patch removed is dropped
    // silently (it can no longer apply) rather than rejected.
    agentModels?: Readonly<Record<string, string>>;
    // THE HARNESS-WIDE DEFAULT MODEL (T6). An omitted field leaves the current default
    // untouched; `null` or a blank string CLEARS it; a non-blank model id sets it. Unlike
    // the per-agent maps this is a scalar, so the value itself states the change instead
    // of a whole-map replacement. Like every other executable field, a stated value
    // rebuilds the factory and changes FUTURE sessions only.
    defaultModel?: string | null;
    // Same REPLACE semantics as `agentModels` (T3): `{}` clears every instruction
    // override so every member runs its trusted instruction again.
    agentInstructions?: Readonly<Record<string, string>>;
    // Same REPLACE semantics as the two maps above (R2): `{}` clears every color, so
    // every member falls back to the host's own swatch. A color is display-only, but
    // it is still EXECUTABLE in the registry's sense: the map is captured by the
    // factory closure, so a stated map rebuilds the factory (see `update`) and an
    // existing session keeps the colors it was built with.
    agentColors?: Readonly<Record<string, string>>;
    // Same REPLACE semantics as the three maps above (U6): the stated map is what the harness
    // has afterwards, `{}` clears every band, and a band for a member this patch removed is
    // dropped rather than rejected. An explicit `[]` on a surviving member is a valid band
    // meaning "no preset history", which is why clearing ONE member's history keeps its key.
    // A prefix change is EXECUTABLE in the same sense a color change is: the map is captured by
    // the factory closure, so a stated map rebuilds the factory and an existing session keeps
    // the history it was seeded with.
    agentPrefixes?: Readonly<Record<string, readonly HarnessPrefixTurn[]>>;
};

// A synchronous capture of everything a registry mutation can change: the entries
// (in listing order) and the deleted-builtin tombstones (T5). Entries hold the SAME
// preset objects the registry holds — a preset is never mutated in place (update()
// replaces it), so a capture is cheap and restoring one cannot disagree with what
// an existing session already captured.
//
// WHY THIS EXISTS: a harness mutation is only real once it is durable, so the
// dispatcher's create/patch/delete route commits through the session store, which
// writes the whole document. If that write fails, an in-memory registry that still
// shows the mutation is a lie the next restart will undo. Snapshot/restore gives
// that commit path ONE rollback mechanism for all three mutations instead of a
// hand-written undo per mutation (and it preserves insertion order, which a
// "re-create it" rollback would not).
export type HarnessRegistrySnapshot = {
    entries: readonly (readonly [string, HarnessPreset])[];
    deletedBuiltins: readonly string[];
    // T19: the global agent overlay travels with the registry snapshot, because the agent
    // layer is registry-owned state committed through the SAME durable unit. A store that
    // rolls a failed commit back with `restore(snapshot)` therefore rolls an agent edit
    // back too, without any change to the store's commit code.
    agents: readonly HarnessAgentRecord[];
};

export type HarnessRegistry = {
    // Shipped harnesses first (preset order), then user-created ones in creation
    // order. Overrides replace an entry in place, so ordering is stable. A deleted
    // built-in (T5) is absent here and stays absent across restarts.
    list: () => readonly HarnessPreset[];
    // Resolve a name, including a legacy alias. Undefined means 404 for a session
    // request.
    find: (name: string) => HarnessPreset | undefined;
    // The trusted agent profiles a client may select as a roster member. T19: these are
    // the EFFECTIVE profiles — the shipped catalogue with the global override layer merged
    // and retired profiles removed — so every existing reader of `agents()` (harness
    // validation, instruction projections, the agent catalogue) states the operator's
    // configuration without knowing the layer exists.
    agents: () => readonly AgentProfile[];
    // T19: the global agent overlay itself (./agent-state.ts). Exposed so the API can state
    // `has_global_override` / `instruction_source` from ONE authority instead of re-deriving
    // it, and so a host can persist `agentRecords()` without reaching into the layer.
    agentState: () => AgentState;
    // T19: declarative text override of one trusted profile. Never touches the shipped
    // catalogue object; affects FUTURE sessions only. Throws AgentStateError (400/404).
    patchAgent: (name: string, patch: AgentProfilePatch) => AgentProfile;
    // T19: retire one profile (the DELETE route): it leaves the selectable catalogue for
    // new sessions and new member selections, and leaves a durable tombstone.
    retireAgent: (name: string) => string;
    // T19: the durable projection of the overlay (overrides + retirement).
    agentRecords: () => HarnessAgentRecord[];
    // T19: retired profile ids, in retirement order.
    deletedAgents: () => readonly string[];
    // T19: whether one id may be SELECTED by new work (known and not retired).
    isAgentSelectable: (name: string) => boolean;
    // T19: replay the durable overlay onto a freshly built registry (startup restore).
    // Idempotent and never throws.
    restoreAgentRecords: (records: readonly HarnessAgentRecord[]) => void;
    create: (registration: HarnessRegistration) => HarnessPreset;
    update: (name: string, patch: HarnessPatch) => HarnessPreset;
    // T5: remove one harness. Direct name only, like update() — a legacy alias is a
    // read compatibility redirect, not an identity that can be deleted. Throws 404
    // for an unknown or already-deleted name. A deleted BUILT-IN leaves a tombstone
    // (see `deletedBuiltins`); a deleted user harness leaves nothing, because its
    // saved row is simply gone. Sessions are untouched: an existing session runs the
    // preset it captured, and a saved session restores from its own frozen record.
    remove: (name: string) => HarnessPreset;
    // The built-in names the operator deleted (T5), in deletion order. This is
    // durable state: ./persistence.ts writes it as `deleted` so a restart does not
    // resurrect a shipped card the operator removed.
    deletedBuiltins: () => readonly string[];
    // Replay durable deletions onto a freshly built registry (startup restore). The
    // entry is dropped when this build ships it, and the tombstone is recorded even
    // when it does not, so the decision survives a build that renames a default.
    // Idempotent and never throws — a startup replay has no request to answer.
    restoreDeletedBuiltins: (names: readonly string[]) => void;
    // Rollback support for the durable commit path (see HarnessRegistrySnapshot).
    snapshot: () => HarnessRegistrySnapshot;
    restore: (snapshot: HarnessRegistrySnapshot) => void;
    // THE CREATION DEFAULTS this registry builds new/rebuilds restored harnesses with
    // (R-boot). Exposed because the session store's restore path (`presetFromRecord`)
    // must rebuild a frozen preset with the SAME toolbox posture the registry used —
    // otherwise a boot that set the zero-toolbox floor would restore old sessions with
    // the shared set. An injected registry keeps its own answer; the boot resolver
    // passes the deployment's `HarnessBootConfiguration.toolbox` at construction.
    creationDefaults: () => HarnessToolboxDefaults;
};

// A registry failure with an HTTP status, so the dispatcher maps it like
// HttpError/SessionError instead of guessing. 400 = invalid input, 404 = unknown
// harness, 409 = name conflict. There is no 403: no harness is read-only (R20.1).
export class HarnessRegistryError extends Error {
    constructor(
        readonly status: number,
        message: string
    ) {
        super(message);
        this.name = 'HarnessRegistryError';
    }
}

const requireString = (value: unknown, field: string): string => {
    if (typeof value !== 'string') {
        throw new HarnessRegistryError(400, `\`${field}\` must be a string.`);
    }

    return value;
};

// Trim, then enforce a non-empty title. A blank title would render as an unnamed
// card, so it is rejected rather than silently replaced.
const normalizeTitle = (value: unknown): string => {
    const title = requireString(value, 'title').trim();

    if (title.length === 0) {
        throw new HarnessRegistryError(400, '`title` cannot be empty.');
    }

    return title;
};

const normalizeDescription = (value: unknown): string => {
    return requireString(value, 'description').trim();
};

// Validate a trusted agent id. The message lists the known set so a client (and
// its user) can correct a typo without a second discovery call.
//
// T19: `selectable` is the GLOBAL agent overlay's gate. The id must always be a
// catalogue identity; when a checker is supplied, a RETIRED profile is refused too,
// because an HTTP write that selected it could never run in a new session. A restored
// saved row deliberately passes no checker: a harness that already selects a profile the
// operator retired stays replayable (its own sessions keep working), and the refusal
// happens when someone tries to select it NEW.
//
// B2: `known` is THE REGISTRY'S OWN effective catalogue, not the frozen module array.
// A registry over an injected `AgentState` (a different catalogue source, a host's own
// profiles) must validate against exactly the profiles it will build agents from;
// checking `isAgentProfileName` alone validated against a detached shipped snapshot and
// could accept an id the registry's own layer cannot resolve. The default keeps every
// existing caller (and `agentProfiles()` in the error) unchanged.
const requireAgent = (
    value: unknown,
    field: string,
    known: (name: string) => boolean = isAgentProfileName,
    knownNames: () => readonly string[] = () => agentProfiles().map((profile) => profile.name),
    selectable?: (name: string) => boolean
): string => {
    const name = requireString(value, field);

    if (!known(name)) {
        throw new HarnessRegistryError(
            400,
            `\`${field}\` names unknown agent "${name}". Known agents: ${knownNames().join(', ')}.`
        );
    }

    if (selectable !== undefined && !selectable(name)) {
        throw new HarnessRegistryError(
            409,
            `Agent "${name}" is retired and can no longer be selected. Existing harnesses and sessions that already select it are unaffected.`
        );
    }

    return name;
};

// THE ROSTER: an explicit, NON-EMPTY list of trusted agent ids in declaration
// order. It replaces the old `[primary, ...subagents]` derivation, so the rules it
// carries are the ones the allowlist used to enforce plus one more:
//   - it must be a non-empty array — a harness with no agent cannot run a turn, and
//     silently defaulting to someone would make the entry default (the first name)
//     depend on a value the client never sent;
//   - at most MAX_ROSTER_AGENTS entries;
//   - every name must be a known TRUSTED agent id, and a name being SELECTED NEW
//     must not be retired (same `selectable` gate as before);
//   - duplicates are an error rather than silently collapsed: a roster that names
//     an agent twice is ambiguous, and the registry should not guess which
//     occurrence — and which rank entry — was meant.
//
// There is deliberately NO rule about which name comes first, and no rule that the
// first name outranks the others: rank says authority, order says only which agent
// is the routing default.
const normalizeRoster = (
    value: unknown,
    known?: (name: string) => boolean,
    knownNames?: () => readonly string[],
    selectable?: (name: string) => boolean
): string[] => {
    if (!Array.isArray(value)) {
        throw new HarnessRegistryError(400, '`agents` must be a non-empty array of agent names.');
    }

    if (value.length === 0) {
        throw new HarnessRegistryError(
            400,
            '`agents` must name at least one agent; a harness with no agent cannot run a turn.'
        );
    }

    if (value.length > MAX_ROSTER_AGENTS) {
        throw new HarnessRegistryError(
            400,
            `\`agents\` cannot exceed ${MAX_ROSTER_AGENTS} entries.`
        );
    }

    const resolved: string[] = [];

    for (const entry of value) {
        const name = requireAgent(entry, 'agents', known, knownNames, selectable);

        if (resolved.includes(name)) {
            throw new HarnessRegistryError(400, `Agent "${name}" is listed in \`agents\` more than once.`);
        }

        resolved.push(name);
    }

    return resolved;
};

// THE ENTRY AGENT: routing, so the only rule is membership. It is resolved
// separately from the roster (never derived from it inside this helper) because the
// caller has to say which default applies when the client omitted it, and because a
// PATCH needs to distinguish "the client restated routing" from "the roster moved
// under it".
//
// A non-member is a 400 that names the roster: the common mistake is a client that
// renamed an agent, or one that sent `entry` for a member it forgot to add.
const normalizeEntry = (value: unknown, roster: readonly string[]): string => {
    const name = requireString(value, 'entry');

    if (!roster.includes(name)) {
        throw new HarnessRegistryError(
            400,
            `\`entry\` names "${name}", which is not a member of this harness. Members: ${roster.join(', ')}.`
        );
    }

    return name;
};

// THE RANK MAP: agent id → A–Z letter. Two rules, both a 400, both named exactly:
//   - every KEY must name a member of the final roster. A rank for an agent this
//     harness does not select can never apply, so accepting it would leave the
//     client believing it configured something (the identical reasoning
//     `normalizeAgentModels` gives the model map);
//   - every VALUE must be a rank letter, checked with the shared `isAgentRank`
//     guard rather than a re-spelled letter set, so this edge and the kernel can
//     never disagree about what a rank is. Case matters: `'a'` is not a rank, and
//     the message says so instead of quietly upper-casing the client's intent.
//
// A member the map OMITS is not an error, and it does NOT mean "no rank": the CALLER
// fills it with `resolveRosterRanks` (./toolbox.ts), which is the kernel's own rule — one
// rank below the lowest rank this map states, entry agent included. Nothing here requires a
// Rank A agent either: several members may hold A, and a roster with none is a team whose
// entry agent was simply ranked like its peers.
const normalizeRanks = (
    value: unknown,
    roster: readonly string[]
): Record<string, AgentRank> => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new HarnessRegistryError(
            400,
            '`ranks` must be an object mapping agent ids to rank letters.'
        );
    }

    const resolved: Record<string, AgentRank> = {};

    for (const [agent, rank] of Object.entries(value as Record<string, unknown>)) {
        if (!roster.includes(agent)) {
            throw new HarnessRegistryError(
                400,
                `\`ranks\` names "${agent}", which is not a member of this harness. Members: ${roster.join(', ')}.`
            );
        }

        if (!isAgentRank(rank)) {
            throw new HarnessRegistryError(
                400,
                `\`ranks.${agent}\` must be a single rank letter from ${AGENT_RANKS[0]} (highest) to ${
                    AGENT_RANKS[AGENT_RANKS.length - 1]
                } (lowest), upper-case. Received ${JSON.stringify(rank)}.`
            );
        }

        resolved[agent] = rank;
    }

    return resolved;
};

// Validate one model id. Trimmed, non-empty, bounded, and free of control
// characters; anything else is a 400 that names the agent so the UI can point at
// the offending dropdown.
const requireModelId = (value: unknown, agent: string): string => {
    if (typeof value !== 'string') {
        throw new HarnessRegistryError(
            400,
            `\`agentModels.${agent}\` must be a model id string.`
        );
    }

    const model = value.trim();

    if (model.length === 0) {
        throw new HarnessRegistryError(400, `\`agentModels.${agent}\` cannot be empty.`);
    }

    if (!MODEL_ID_PATTERN.test(model)) {
        throw new HarnessRegistryError(
            400,
            `\`agentModels.${agent}\` contains control characters.`
        );
    }

    return model;
};

// Validate the HARNESS-WIDE default model (T6). It follows the same safety rules as a
// per-agent model id (trimmed, non-empty when set, bounded, no control characters), but
// the messages name `defaultModel` instead of `agentModels.<agent>` so a client can point
// at the right editor. `null` and a blank string both mean "no default": create treats
// that as unset, and update treats it as the explicit clear. Returning `undefined` for
// both is what keeps an empty string out of every persisted record.
const normalizeDefaultModel = (value: unknown): string | undefined => {
    if (value === undefined || value === null) return undefined;

    if (typeof value !== 'string') {
        throw new HarnessRegistryError(400, '`defaultModel` must be a model id string or null.');
    }

    const model = value.trim();

    if (model.length === 0) return undefined;

    if (!MODEL_ID_PATTERN.test(model)) {
        throw new HarnessRegistryError(400, '`defaultModel` contains control characters.');
    }

    return model;
};

// Validate a per-agent model map against the FINAL member set (R9).
//
// Every key must be a member of this harness — an override for an agent that is
// not selected could never apply, and accepting it would leave a client believing
// it configured something. Unknown keys are therefore rejected explicitly; the
// caller (update) drops keys that became non-members because the SAME patch
// changed the membership, which is a legitimate consequence rather than a typo.
//
// Exported because the session store validates the same map for
// PATCH /sessions/:id (a live per-agent model change). One validator keeps the
// two mutation surfaces from disagreeing about what a model id is, and the
// message a client sees is identical. It throws HarnessRegistryError (400); a
// non-registry caller re-wraps it into its own error type.
export const normalizeAgentModels = (
    value: unknown,
    members: readonly string[]
): Record<string, string> => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new HarnessRegistryError(
            400,
            '`agentModels` must be an object mapping agent ids to model ids.'
        );
    }

    const resolved: Record<string, string> = {};

    for (const [agent, model] of Object.entries(value as Record<string, unknown>)) {
        if (!members.includes(agent)) {
            throw new HarnessRegistryError(
                400,
                `\`agentModels\` names "${agent}", which is not a member of this harness. Members: ${members.join(', ')}.`
            );
        }

        resolved[agent] = requireModelId(model, agent);
    }

    return resolved;
};

// Validate one instruction override. Trimmed, non-empty, bounded, and free of
// control characters other than tab/newline/CR. A blank value is rejected rather
// than treated as "no override" for exactly the reason an empty model id is: a
// client that means "revert to the trusted instruction" must OMIT the key (or send
// `{}`), so an accidental paste of whitespace cannot silently discard a saved
// override while the UI still shows the old text.
const requireInstruction = (value: unknown, agent: string): string => {
    if (typeof value !== 'string') {
        throw new HarnessRegistryError(
            400,
            `\`agentInstructions.${agent}\` must be an instruction string.`
        );
    }

    const instruction = value.trim();

    if (instruction.length === 0) {
        throw new HarnessRegistryError(
            400,
            `\`agentInstructions.${agent}\` cannot be empty. Omit the key to run the trusted instruction.`
        );
    }

    if (!INSTRUCTION_TEXT_PATTERN.test(instruction)) {
        throw new HarnessRegistryError(
            400,
            `\`agentInstructions.${agent}\` contains control characters.`
        );
    }

    return instruction;
};

// Validate a per-agent instruction map against the FINAL member set (T3).
//
// Mirrors `normalizeAgentModels` deliberately: the same key-membership rule (an
// override for an agent this harness does not select can never apply, so it is a
// visible 400 rather than a stored no-op) and the same all-or-nothing shape. The
// value rule differs only in bounds, because instruction text is prose rather than
// an identifier. Exported for the same reason as the model validator: one place
// decides what a legal instruction override is, so the wire message cannot drift.
export const normalizeAgentInstructions = (
    value: unknown,
    members: readonly string[]
): Record<string, string> => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new HarnessRegistryError(
            400,
            '`agentInstructions` must be an object mapping agent ids to instruction text.'
        );
    }

    const resolved: Record<string, string> = {};

    for (const [agent, instruction] of Object.entries(value as Record<string, unknown>)) {
        if (!members.includes(agent)) {
            throw new HarnessRegistryError(
                400,
                `\`agentInstructions\` names "${agent}", which is not a member of this harness. Members: ${members.join(', ')}.`
            );
        }

        resolved[agent] = requireInstruction(instruction, agent);
    }

    return resolved;
};

// Validate one color override. Trimmed, then matched against the hex shape. A blank
// value is a rejection rather than "no color", for the same reason a blank model id
// and blank instruction are: a client that means "drop this swatch" must omit the key
// (or send `{}`), so an accidental paste cannot silently discard a saved color while
// the UI still paints the old one.
const requireAgentColor = (value: unknown, agent: string): string => {
    if (typeof value !== 'string') {
        throw new HarnessRegistryError(
            400,
            `\`agentColors.${agent}\` must be a CSS hex color string.`
        );
    }

    const color = value.trim();

    if (color.length === 0) {
        throw new HarnessRegistryError(
            400,
            `\`agentColors.${agent}\` cannot be empty. Omit the key to leave this agent uncolored.`
        );
    }

    if (!AGENT_COLOR_PATTERN.test(color)) {
        throw new HarnessRegistryError(
            400,
            `\`agentColors.${agent}\` must be a CSS hex color (#rgb, #rgba, #rrggbb or #rrggbbaa). Received ${JSON.stringify(value)}.`
        );
    }

    return color;
};

// Validate a per-agent color map against the FINAL member set (R2).
//
// The third map of the same shape, with the same two rules as `normalizeAgentModels`
// and `normalizeAgentInstructions`: an entry for an agent this harness does not select
// can never be painted, so it is a visible 400 rather than a stored no-op, and the
// whole map is validated all-or-nothing. Exported for the same reason as the other
// two: one place decides what a legal color is, so the wire message cannot drift
// between the harness routes and any later caller that re-validates a color map.
export const normalizeAgentColors = (
    value: unknown,
    members: readonly string[]
): Record<string, string> => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new HarnessRegistryError(
            400,
            '`agentColors` must be an object mapping agent ids to CSS hex colors.'
        );
    }

    const resolved: Record<string, string> = {};

    for (const [agent, color] of Object.entries(value as Record<string, unknown>)) {
        if (!members.includes(agent)) {
            throw new HarnessRegistryError(
                400,
                `\`agentColors\` names "${agent}", which is not a member of this harness. Members: ${members.join(', ')}.`
            );
        }

        resolved[agent] = requireAgentColor(color, agent);
    }

    return resolved;
};

// THE PRESET-HISTORY BOUND: a turn COUNT. The content itself has NO length bound —
// a band is many short transcript entries rather than one prompt, and the bytes a
// client saved are the bytes the model reads.
const MAX_PREFIX_TURNS = 64;

// THE ONE ROLE SET a preset history admits. It is the contract's `HarnessPrefixTurn.role` enum
// spelled as a value, and it deliberately excludes `tool`/`toolResult`: a tool turn is the
// record of a call that actually ran, so a preset that seeded one would promise the model an
// exchange whose tool execution never happened (the engine refuses the same roles on
// construction and on `setAgentPrefix`, see ../../engine/core/agent.ts).
const PREFIX_TURN_ROLES: readonly string[] = ['system', 'user', 'assistant'];

// Validate one band and return DETACHED text-only turns (U6).
//
// `path` names the field in a message (`agentPrefixes.writer` on a definition, `prefix` on a
// session request) so every refusal points at the exact element a client sent; `member` is the
// agent the band belongs to, used only for that label.
//
// WHY THIS COPIES rather than passing the input through: a wire value arrives as untyped JSON
// and the band is captured by a FACTORY CLOSURE that runs on every session build for the life
// of a registry entry. Holding the caller's array (and its objects) would let a later mutation
// of a parsed request body rewrite what a saved definition seeds, so each turn becomes a fresh
// `{ role, content }` and the array becomes a plain one. This is also the single place the
// "only a role and its text" rule is enforced: `toolCalls`, `attachments`, `id`, and an unknown
// key are dropped or refused here, so nothing below this function has to re-check them.
export const requirePrefixTurns = (value: unknown, path: string, member = ''): HarnessPrefixTurn[] => {
    const label = member.length === 0 ? `\`${path}\`` : `\`${path}.${member}\``;

    if (!Array.isArray(value)) {
        throw new HarnessRegistryError(
            400,
            `${label} must be an ARRAY of preset-history turns ({ role, content }).`
        );
    }

    if (value.length > MAX_PREFIX_TURNS) {
        throw new HarnessRegistryError(
            400,
            `${label} cannot hold more than ${MAX_PREFIX_TURNS} turns. Received ${value.length}.`
        );
    }

    return value.map((entry, index) => {
        const at = `${label}[${String(index)}]`;

        if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
            throw new HarnessRegistryError(
                400,
                `${at} must be an object with a "role" and a "content" string.`
            );
        }

        const turn = entry as Record<string, unknown>;

        // The role check is deliberately an ALLOW-list rather than "not a tool role": an
        // unknown role string is a typo the client should see, and the engine would refuse it
        // at construction anyway.
        if (typeof turn.role !== 'string' || !PREFIX_TURN_ROLES.includes(turn.role)) {
            throw new HarnessRegistryError(
                400,
                `${at} has role ${JSON.stringify(turn.role)}. A preset history turn is "system", "user", or "assistant" — a tool turn belongs to a conversation, not to a preset.`
            );
        }

        // Content is VERBATIM: no trim, because the bytes a client saved are the bytes the
        // model reads. An empty string is a real transcript entry and stays legal; a non-string
        // (a content-block array, a number, null) is refused, because narrowing content to text
        // is what keeps one band shape across every layer that stores it. There is no length cap.
        if (typeof turn.content !== 'string') {
            throw new HarnessRegistryError(
                400,
                `${at} needs a string "content". Received ${JSON.stringify(turn.content)}.`
            );
        }

        return { role: turn.role as HarnessPrefixTurn['role'], content: turn.content };
    });
};

// Validate a per-agent preset-history map against the FINAL member set (U6).
//
// The fourth map of the same shape, and it follows the same all-or-nothing key-membership rule
// as `normalizeAgentModels`/`normalizeAgentInstructions`/`normalizeAgentColors`: a band for an
// agent this harness does not select can never be seeded, so it is a visible 400 rather than a
// stored no-op.
//
// THE ONE DIFFERENCE, and the reason this function does not just map values: an EMPTY array is a
// meaningful band ("this member seeds no history"), so an empty VALUE must not be treated as an
// empty MAP. `{ writer: [] }` therefore keeps its key — the read echoes the client's own choice
// back — while `{}` still clears every band.
export const normalizeAgentPrefixes = (
    value: unknown,
    members: readonly string[]
): Record<string, HarnessPrefixTurn[]> => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new HarnessRegistryError(
            400,
            '`agentPrefixes` must be an object mapping agent ids to arrays of preset-history turns.'
        );
    }

    const resolved: Record<string, HarnessPrefixTurn[]> = {};

    for (const [agent, turns] of Object.entries(value as Record<string, unknown>)) {
        if (!members.includes(agent)) {
            throw new HarnessRegistryError(
                400,
                `\`agentPrefixes\` names "${agent}", which is not a member of this harness. Members: ${members.join(', ')}.`
            );
        }

        resolved[agent] = requirePrefixTurns(turns, 'agentPrefixes', agent);
    }

    return resolved;
};

// Detached copy of a preset-history map (U6). Every caller that stores one — a registry entry
// copied out of a template, a durable record, a factory closure — needs this instead of a
// one-level spread, because a band is an ARRAY OF OBJECTS: `{ ...map }` still shares each turn
// with the object it came from, and a saved definition whose turns alias a request body (or a
// shipped template constant) can be rewritten through a reference nobody expects. Turns become
// fresh text-only objects, so what a registry holds can never change underneath it.
const copyPrefixMap = (
    map: Readonly<Record<string, readonly HarnessPrefixTurn[]>>
): Record<string, HarnessPrefixTurn[]> =>
    Object.fromEntries(
        Object.entries(map).map(([agent, turns]) => [
            agent,
            turns.map((turn) => ({ role: turn.role, content: turn.content })),
        ])
    );

// Copy one template into an independent registry entry. Arrays and the model map
// are copied so nothing a registry (or a caller holding list()[i]) does can reach
// the shipped module constants. The factory is shared: it is immutable (a closure
// over its own configuration), and sharing it is exactly what lets a metadata-only
// PATCH preserve demo's script / flaky's extra tool.
//
// `editable` is forced true: R20.1 removes the read-only concept, and the field is
// kept only so an existing client still sees its familiar wire shape.
const copyTemplate = (preset: HarnessPreset): HarnessPreset => ({
    ...preset,
    // The rank map is copied like the arrays and the three override maps: a registry
    // entry (or a caller holding list()[i]) must never reach the shipped module
    // constant. `entry` and `agents` need no special copy beyond the array below.
    ranks: { ...preset.ranks },
    agents: [...preset.agents],
    tools: [...preset.tools],
    ...(preset.environmentTools === undefined
        ? {}
        : { environmentTools: [...preset.environmentTools] }),
    ...(preset.agentModels === undefined ? {} : { agentModels: { ...preset.agentModels } }),
    ...(preset.agentInstructions === undefined
        ? {}
        : { agentInstructions: { ...preset.agentInstructions } }),
    ...(preset.agentColors === undefined ? {} : { agentColors: { ...preset.agentColors } }),
    // U6: copied DEEPLY, not with a one-level spread — a band is an array of objects, and a
    // registry entry that shared its turns with the shipped template constant (or with a parsed
    // request body) could have one rewritten through a reference nobody owns.
    ...(preset.agentPrefixes === undefined
        ? {}
        : { agentPrefixes: copyPrefixMap(preset.agentPrefixes) }),
    // R7: a session template's invented agents are copied like the three maps above, so a
    // registry entry (or an injected preset) that carries them never shares one mutable object
    // with the caller. Harness DEFINITIONS declare none — the create/PATCH surface has no field
    // for it — so in practice this key is absent on every registry entry.
    ...(preset.customAgents === undefined ? {} : { customAgents: { ...preset.customAgents } }),
    // B4: the card's rebuild metadata travels with the registry entry. The toolbox half is
    // copied like every other map/array, so neither the shipped template constant nor the
    // caller's object can be reached (or mutated) through a registry entry.
    ...(preset.creation === undefined
        ? {}
        : {
              creation: {
                  factory: preset.creation.factory,
                  ...(preset.creation.toolbox === undefined
                      ? {}
                      : {
                            toolbox: {
                                ...preset.creation.toolbox,
                                ...(preset.creation.toolbox.extraToolSources === undefined
                                    ? {}
                                    : {
                                          extraToolSources: {
                                              ...preset.creation.toolbox.extraToolSources
                                          }
                                      }),
                                ...(preset.creation.toolbox.extraTools === undefined
                                    ? {}
                                    : { extraTools: { ...preset.creation.toolbox.extraTools } }),
                                ...(preset.creation.toolbox.toolFolders === undefined
                                    ? {}
                                    : { toolFolders: [...preset.creation.toolbox.toolFolders] })
                            }
                        })
              }
          }),
    editable: true
});

// Build the factory for a template's LIVE form. 'flaky' keeps the example-only
// extra tools; everything else is the shared profiled harness. The model, instruction,
// and color maps are captured by the closure (via createProfiledHarness /
// agentsFromProfiles), which is what makes a later PATCH invisible to an existing
// session. `customAgents` (R7) is captured the same way, and it is the map that tells
// `agentsFromProfiles` which members are session-defined rather than catalogue roles; a
// harness-definition PATCH passes none (default `{}`), because a registry entry cannot
// declare one — only a session's frozen record carries it, and `presetFromRecord` below is
// the caller that hands it back.
const liveFactory = (
    template: 'live' | 'flaky',
    entry: string,
    roster: readonly string[],
    ranks: Readonly<Record<string, AgentRank>>,
    agentModels: Readonly<Record<string, string>>,
    agentInstructions: Readonly<Record<string, string>> = {},
    agentColors: Readonly<Record<string, string>> = {},
    customAgents: Readonly<Record<string, string>> = {},
    // THE PRESET HISTORY MAP (U6). Another agent map, captured by the rebuilt closure like the
    // four above, so an executable PATCH or a restored record rebuilds a factory that seeds the
    // SAME history the card states. It is inserted before `toolbox`, which is the argument
    // order `createProfiledHarness` now takes.
    agentPrefixes: Readonly<Record<string, readonly HarnessPrefixTurn[]>> = {},
    // THE REGISTRY'S CREATION DEFAULTS (R-boot). Captured by the new closure, exactly like
    // the maps above: a harness created (or a saved row rebuilt) by this registry keeps the
    // deployment's toolbox posture and extra sources. Absent = the historical shared
    // toolbox, so every existing `createHarnessRegistry()` caller is unchanged.
    toolbox?: HarnessToolboxDefaults,
    // THE HARNESS-WIDE DEFAULT MODEL (T6). Trailing rather than beside `agentModels` so every
    // historical positional call (the shipped presets, the boot compiler, a hand-built
    // fixture) keeps its exact argument list; new callers that have a default state it here.
    // Captured by the closure, so a rebuilt factory freezes the value it was built with.
    defaultModel?: string
): HarnessPreset['create'] => {
    // A registry-level posture that omits `sharedToolbox` keeps the historical shared set and
    // SAYS SO, so the rebuilt factory states the same posture its card declares (see
    // `create()`'s `profileToolbox`). A boot-created registry always passes the resolved
    // boolean, so a zero-toolbox deployment cannot be widened by a rebuild.
    const resolvedToolbox: HarnessToolboxDefaults | undefined =
        toolbox === undefined ? undefined : { ...toolbox, sharedToolbox: toolbox.sharedToolbox ?? true };

    if (template === 'live') {
        return createProfiledHarness(
            entry,
            roster,
            ranks,
            agentModels,
            agentInstructions,
            agentColors,
            customAgents,
            agentPrefixes,
            resolvedToolbox,
            defaultModel
        );
    }

    return (settings, progress, report) =>
        createToolboxHarness(
            {
                agents: agentsFromProfiles(
                    // Entry FIRST, then the rest of the roster in order — the same
                    // ordering rule `createProfiledHarness` applies, so a 'flaky'
                    // rebuild and a 'live' rebuild cannot disagree about which key the
                    // kernel's entry default would read.
                    [entry, ...roster.filter((name) => name !== entry)],
                    settings,
                    agentModels,
                    agentInstructions,
                    agentColors,
                    customAgents,
                    agentPrefixes,
                    // T6: the harness wide default sits between the explicit per-agent
                    // overrides and `settings.model` inside `agentsFromProfiles`.
                    defaultModel
                ),
                entry,
                ranks: { ...ranks },
                // The 'flaky' template used to mean "the live toolbox PLUS the example
                // tool, compiled from its editable source entry". The example preset and
                // its folder are deleted, so there is no shipped extra left to attach and
                // this rebuilds as a plain live toolbox. The branch stays for two reasons:
                // a durable record still names the template, and a host that injects its
                // own extra-tool preset declares the template and expects the
                // createToolboxHarness path rather than createProfiledHarness. A saved
                // 'flaky' session therefore restores and runs, minus a tool this build no
                // longer ships — which is the same outcome as any other deleted tool.
                //
                // `toolbox` is spread FIRST and the extra-source map is restated from it,
                // so the historical "no example tools" statement holds for a registry
                // without creation defaults while a deployment's configured extras still
                // reach the factory.
                ...(resolvedToolbox ?? {}),
                extraToolSources: { ...(resolvedToolbox?.extraToolSources ?? {}) }
            },
            settings,
            progress,
            report
        );
};

// THE REBUILD METADATA FOR A PROFILED FACTORY (B4). `sharedToolbox` is materialized on
// the same historical rule `liveFactory` uses, so the recorded posture says what the
// closure actually registers — and an executable patch or a frozen-session restore can
// replay it instead of the deployment-wide default. The maps/arrays are copied so a
// registry entry never aliases the caller's toolbox object.
const profiledCreation = (toolbox?: HarnessToolboxDefaults): HarnessPresetCreation => ({
    factory: 'profiled',
    toolbox: {
        ...(toolbox ?? {}),
        sharedToolbox: toolbox?.sharedToolbox ?? true,
        ...(toolbox?.extraToolSources === undefined
            ? {}
            : { extraToolSources: { ...toolbox.extraToolSources } }),
        ...(toolbox?.extraTools === undefined ? {} : { extraTools: { ...toolbox.extraTools } }),
        ...(toolbox?.toolFolders === undefined ? {} : { toolFolders: [...toolbox.toolFolders] })
    }
});

// The posture an executable rebuild must use for ONE entry: the card's own recorded
// posture when it has one, otherwise the registry's creation defaults (the historical
// behaviour for a hand-injected preset). B4: this is the single rule `update()` and
// `presetFromRecord` both follow, which is what keeps a per-card `extraTools` map from
// being replaced by the deployment's on a title/agent edit or a restart.
const rebuildToolboxOf = (
    preset: HarnessPreset | undefined,
    creation: HarnessToolboxDefaults
): HarnessToolboxDefaults =>
    preset?.creation?.factory === 'profiled' && preset.creation.toolbox !== undefined
        ? preset.creation.toolbox
        : creation;

// The message an executable patch/restore produces for a card built by a host factory.
// 409 (not 400): the request is well-formed, but THIS entry cannot express the change —
// the host owns the factory, so the honest fix is to change the boot configuration and
// restart, not to silently swap in a profiled harness the host never declared.
const advancedFactoryError = (name: string): HarnessRegistryError =>
    new HarnessRegistryError(
        409,
        `Harness "${name}" was configured with a custom \`create\` factory, which the registry cannot rebuild from a roster, rank or agent-map change. Update the host's boot configuration (the preset's \`create\` and its declared team) and restart instead of patching this entry.`
    );

// ---------------------------------------------------------------------------
// Durable registry records (R3b)
// ---------------------------------------------------------------------------
//
// These helpers keep the persistence layer out of the registry's internals: a
// record is a preset WITHOUT its factory, and the functions below are the only
// place that knows how to turn one back into a preset. That matters because a
// restart must reproduce a session's captured harness even after the registry
// entry was patched (a session freezes its creation-time preset).

// Project a preset onto durable metadata. Arrays/maps are copied so a caller
// (or a saved document) can never alias the live registry entry.

// The rank map in SORTED KEY ORDER. `presetRecordEquals` compares JSON strings, so
// two maps holding the SAME ranks written in a different insertion order — a client
// that sent `{ reviewer: 'B', planner: 'A' }` against a template that declares them
// the other way round, or a document a human edited — would otherwise read as an
// executable difference and pin a shipped default that was never customised. Sorting
// is the same trick `presetToRecordShape` already applies to FIELD order, extended
// to the one map whose key order carries no meaning: `agents` keeps its order
// untouched, because there the order IS the entry default.
const sortedRanks = (ranks: Readonly<Record<string, AgentRank>>): Record<string, AgentRank> =>
    Object.fromEntries(
        Object.entries(ranks).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    );

export const presetToRecord = (preset: HarnessPreset): HarnessPresetRecord => ({
    name: preset.name,
    title: preset.title,
    description: preset.description,
    requiresEndpoint: preset.requiresEndpoint,
    entry: preset.entry,
    ranks: sortedRanks(preset.ranks),
    agents: [...preset.agents],
    tools: [...preset.tools],
    ...(preset.environmentTools === undefined
        ? {}
        : { environmentTools: [...preset.environmentTools] }),
    ...(preset.agentModels === undefined || Object.keys(preset.agentModels).length === 0
        ? {}
        : { agentModels: { ...preset.agentModels } }),
    // T6: a harness-wide default is written only when it is SET, so a harness that never
    // configured one (and every document saved before T6) keeps its exact record shape.
    ...(preset.defaultModel === undefined ? {} : { defaultModel: preset.defaultModel }),
    ...(preset.agentInstructions === undefined ||
      Object.keys(preset.agentInstructions).length === 0
        ? {}
        : { agentInstructions: { ...preset.agentInstructions } }),
    // R2: same absent/empty equivalence — a harness with no colors writes no field, so
    // every document saved before colors is byte-identical.
    ...(preset.agentColors === undefined || Object.keys(preset.agentColors).length === 0
        ? {}
        : { agentColors: { ...preset.agentColors } }),
    // R7: same absent/empty equivalence — a harness with no session-defined agents writes no
    // field, so every document saved before R7 (and every harness DEFINITION, which never has
    // any) is byte-identical.
    ...(preset.customAgents === undefined || Object.keys(preset.customAgents).length === 0
        ? {}
        : { customAgents: { ...preset.customAgents } }),
    // U6: the preset-history map, with the same absent/empty equivalence on the OUTER map — a
    // harness that seeds no history writes no field, so every document saved before U6 stays
    // byte-identical. Note which emptiness is the test: `{ writer: [] }` is a statement a client
    // made ("no history for writer") and is written out WITH its key, because a band the
    // operator chose to clear has to come back the way it went in.
    ...(preset.agentPrefixes === undefined || Object.keys(preset.agentPrefixes).length === 0
        ? {}
        : { agentPrefixes: copyPrefixMap(preset.agentPrefixes) }),
    builtin: preset.builtin,
    editable: preset.editable,
    ...(preset.template === undefined ? {} : { template: preset.template }),
    ...(preset.live === undefined ? {} : { live: { ...preset.live } })
});

// Deterministic equality for records this module builds (fixed key order), used
// to skip re-applying an unmodified shipped template on restore.
export const presetRecordEquals = (left: HarnessPresetRecord, right: HarnessPresetRecord): boolean =>
    JSON.stringify(presetToRecordShape(left)) === JSON.stringify(presetToRecordShape(right));

// Normalize field ORDER so equality is structural rather than insertion-order
// dependent (the validator returns keys in a fixed order, while presetToRecord
// spreads optionals; both must compare equal).
const presetToRecordShape = (record: HarnessPresetRecord): HarnessPresetRecord => ({
    name: record.name,
    title: record.title,
    description: record.description,
    requiresEndpoint: record.requiresEndpoint,
    entry: record.entry,
    ranks: sortedRanks(record.ranks),
    agents: [...record.agents],
    tools: [...record.tools],
    ...(record.environmentTools === undefined
        ? {}
        : { environmentTools: [...record.environmentTools] }),
    ...(record.agentModels === undefined || Object.keys(record.agentModels).length === 0
        ? {}
        : { agentModels: { ...record.agentModels } }),
    // T6: part of the fixed key order for the same two reasons as the maps below: a row
    // that carries a default compares equal to the registry entry rebuilt from it, and a
    // frozen session whose entry later gained or changed a default compares UNEQUAL,
    // which routes its restore through `presetFromRecord` and preserves the old baseline.
    ...(record.defaultModel === undefined ? {} : { defaultModel: record.defaultModel }),
    ...(record.agentInstructions === undefined ||
      Object.keys(record.agentInstructions).length === 0
        ? {}
        : { agentInstructions: { ...record.agentInstructions } }),
    // R2: part of the fixed key order, so a saved row that carries colors compares
    // equal to the registry entry rebuilt from it (and one that carries none keeps the
    // pre-R2 shape on both sides).
    ...(record.agentColors === undefined || Object.keys(record.agentColors).length === 0
        ? {}
        : { agentColors: { ...record.agentColors } }),
    // R7: same treatment for the session-defined agent map. This is the comparison that makes
    // a session restore rebuild its factory (`./sessions.ts` `restoreSession` compares the
    // registry entry against the session's frozen record), so a record that carries a custom
    // agent NEVER matches an entry that does not — which is exactly the outcome that routes the
    // rebuild through `presetFromRecord` and back through `agentsFromProfiles`.
    ...(record.customAgents === undefined || Object.keys(record.customAgents).length === 0
        ? {}
        : { customAgents: { ...record.customAgents } }),
    // U6: part of the fixed key order like the maps above. Two consequences matter: a saved row
    // that carries a band compares EQUAL to the entry rebuilt from it (so a restore is not
    // pinned by key order), and a frozen session whose record names a band the current entry no
    // longer holds compares UNEQUAL — which is the outcome that routes the restore through
    // `presetFromRecord` and rebuilds a factory that seeds the saved history instead of replaying
    // one that would seed something else.
    ...(record.agentPrefixes === undefined || Object.keys(record.agentPrefixes).length === 0
        ? {}
        : { agentPrefixes: copyPrefixMap(record.agentPrefixes) }),
    builtin: record.builtin,
    editable: record.editable,
    ...(record.template === undefined ? {} : { template: record.template }),
    ...(record.live === undefined ? {} : { live: { ...record.live } })
});

// Rebuild a preset from durable metadata. The factory is chosen from `template`
// exactly like update() does:
//   - 'live'     → the standard profiled factory;
//   - 'flaky'    → live toolbox with testFlaky retained;
//   - 'scripted' → the shipped scripted factory for that name, looked up in
//                  ALL_PRESET_TEMPLATES so a fixture that left the shipped
//                  catalogue still rebuilds for an old session;
//
// THE 'scripted' BRANCH NO LONGER HAS A SHIPPED FACTORY TO FIND. It used to resolve the
// name against a shipped superset, because `demo` was the only scripted template and a
// frozen session recorded only its name. That preset is deleted, so a scripted record can
// now mean exactly one of two things: the host INJECTED a scripted preset this build still
// has (the `fallback` argument, which is the registry's current entry for that name), or
// the record names the deleted `demo` and nothing in this build can run it. The second is
// an explicit error rather than a silent substitution: rebuilding a scripted session on a
// live factory would send turns to a provider the user never configured, and the session's
// own transcript would then disagree with the card that produced it. ./sessions.ts catches
// per record and reports it, so one unresolvable session does not abort startup.
//   - absent     → an injected/custom preset. Its factory is not serializable, so
//                  a caller must pass the still-available entry as `fallback`; a
//                  mismatch is an error instead of a silently different harness.
// THE FROZEN RECORD'S TOOLBOX POSTURE (R-boot). A durable record carries no `sharedToolbox`
// boolean (widening the schema is out of scope), but it DOES carry the card's declared
// `tools`/`environmentTools`, which is the projection the factory was built against. Inferring
// the posture from that declaration is what keeps a rebuilt frozen session faithful:
//   - a shipped card declares the shared set, so it rebuilds WITH the shared toolbox even when
//     the deployment's creation default is the zero floor (the deletion/restore path);
//   - a zero-toolbox boot preset declares `[]`, so it rebuilds with the floor;
//   - the environment rows follow the record's `environmentTools`, because `fetch` in
//     particular registers without a credential and a declaration that names it must be kept.
// `creation` still supplies what the record cannot express (extra sources/tools/folders,
// `maxIterations`), and the inferred booleans win over its deployment defaults — the frozen
// card is the more specific statement.
const recordToolbox = (
    record: HarnessPresetRecord,
    creation?: HarnessToolboxDefaults
): HarnessToolboxDefaults => {
    const declared = new Set(record.tools);
    const environment = new Set(record.environmentTools ?? []);
    const sharedToolbox = SHARED_TOOL_NAMES.some((name) => declared.has(name));

    return {
        ...(creation ?? {}),
        sharedToolbox,
        // STATED, not defaulted: the record's declaration decides the environment rows, so a
        // deployment's creation default cannot add `search`/`fetch` to a frozen card that
        // never declared them.
        websearch: environment.has(WEB_SEARCH_TOOL_NAME),
        webfetch: environment.has(WEB_FETCH_TOOL_NAME),
        // THE BROWSER FAMILY, reconstructed the same symmetric way — with one documented
        // loss. The durable record can state only that the rows EXIST; since 2026-11-29 the
        // family is FOUR names (`screenshot`, `browser`, `userClick`, `userType`), so ANY of
        // them in `environmentTools` means the card's factory had `browser` on (the kernel
        // registers all four from the one field, so a record naming one of them is a record
        // whose harness registered all four). Reading `some` rather than one name is also
        // what keeps a record written BEFORE the family existed honest: a pre-2026-11-29
        // card declares `screenshot` alone, and that still restores as `browser: true`.
        // The launch posture lives in the `browser` OBJECT, which is
        // not part of the record schema and never was. So a restored card comes back with
        // the rows ON and Chromium DEFAULTS when its record declares one of them, and OFF
        // when it does not — and the `creation` posture spread above cannot supply the
        // missing object either, because the record's declaration is the more specific
        // statement (the same rule that keeps a deployment default from adding `search` to
        // a card that never declared it). A deployment that booted with
        // `toolbox.browser = { allowedHosts: [...] }` therefore gets its frozen cards back
        // enabled but relaxed: the rows work, the SSRF allowlist is gone. Restoring the
        // FULL object is a direct-factory feature — a host that passes its own
        // `HarnessPreset`, or a boot card, keeps its posture because the posture is still
        // in scope there — and widening the record schema for it is a contract change.
        browser: BROWSER_TOOL_NAMES.some((name) => environment.has(name)),
        // THE CANVAS FAMILY, re-derived the same symmetric way (§12.5) — and with the same
        // documented loss, and one extra reason the `some` rule is not just backward-compatible
        // but the ONLY correct reading. The durable record can state only that the rows EXIST:
        // one `canvas` opt-in registers `canvas`, `userDraw` and `userView` together (the kernel
        // builds all three from that one field over one canvas registry and one surface router),
        // so a record naming ANY of them is a record whose harness registered all three, and a
        // record naming none is a record with the family off. The configuration lives in the
        // `canvas` OBJECT, which is not part of the record schema and never was — and its one
        // function member (`render`) could not cross anyway. So a restored card comes back with
        // the three rows ON and the ENGINE'S DEFAULT BOUNDS when its record declares one of them,
        // and OFF when it does not: the rows work, the configured caps are gone, exactly as a
        // browser record restores the doors without its launch posture. The lane replica makes
        // the same reconstruction from the same record (../workers/lane-worker-loop.ts
        // `assertLaneRebuildPosture` compares the two), which is why a boolean rather than the
        // object is the honest wire form (../workers/protocol.ts `LaneToolboxPosture.canvas`).
        canvas: CANVAS_TOOL_NAMES.some((name) => environment.has(name))
    };
};

// THE INJECTED/ADVANCED FACTORY GUARD (B4). A durable record holds no closure, so a
// record whose factory is host-supplied can only be restored by the STILL-AVAILABLE entry
// for that name. Everything executable must match — a same-named entry whose team, ranks,
// maps or session-defined agents moved is a different harness, and replaying a saved
// transcript through it would be the silent substitution this guard prevents.
//
// Shared by the injected-preset branch and the advanced boot-factory branch (a boot
// preset with `create` deliberately carries no `template`, and one that declared
// `template: 'live'` through an injected `HarnessPreset` reaches the same rule when its
// rebuild metadata says 'advanced').
const assertFallbackMatchesRecord = (record: HarnessPresetRecord, fallback: HarnessPreset): void => {
    const current = presetToRecord(fallback);

    if (
        current.entry !== record.entry ||
        // The ROSTER is compared in order (it is the entry default), and the RANK MAP
        // in sorted key order (the same canonical form `presetToRecord` writes), so an
        // injected factory that really still describes this team is not rejected over
        // JSON key order — and one that moved a member's rank IS rejected, because
        // rank is executable authority, not decoration.
        JSON.stringify(sortedRanks(current.ranks)) !== JSON.stringify(sortedRanks(record.ranks)) ||
        JSON.stringify(current.agents) !== JSON.stringify(record.agents) ||
        JSON.stringify(current.agentModels ?? {}) !== JSON.stringify(record.agentModels ?? {}) ||
        // T6: a harness-wide default is executable state too (it decides what every
        // un-overridden member runs), so an injected factory that no longer carries the
        // saved value is a different harness rather than a harmless omission.
        current.defaultModel !== record.defaultModel ||
        // T3: a saved instruction override is part of the executable
        // definition. An injected preset that no longer carries it would
        // silently restore a different prompt, so the mismatch is an error.
        JSON.stringify(current.agentInstructions ?? {}) !== JSON.stringify(record.agentInstructions ?? {}) ||
        // R2: a saved color is part of the frozen definition too. An injected preset
        // that no longer carries it would restore a differently painted harness, so
        // the mismatch is an error rather than a silent repaint.
        JSON.stringify(current.agentColors ?? {}) !== JSON.stringify(record.agentColors ?? {}) ||
        // R7: a saved session-defined agent is part of the frozen roster in the strongest
        // sense — an injected factory has no way to build a brain the catalogue does not
        // know about, so a record that names one while the factory's preset does not would
        // silently restore a team missing that member.
        JSON.stringify(current.customAgents ?? {}) !== JSON.stringify(record.customAgents ?? {}) ||
        // U6: a saved band is part of the executable definition exactly like a saved instruction —
        // it is transcript the next session's agents are seeded with — so a host factory that no
        // longer seeds the same history is a DIFFERENT harness, and replaying a saved transcript
        // through it would silently change what the model reads.
        JSON.stringify(current.agentPrefixes ?? {}) !== JSON.stringify(record.agentPrefixes ?? {})
    ) {
        throw new Error(
            `Harness "${record.name}" changed incompatibly while its session was saved; the frozen definition cannot be rebuilt.`
        );
    }
};

export const presetFromRecord = (
    record: HarnessPresetRecord,
    fallback?: HarnessPreset,
    // THE CREATION DEFAULTS of the registry this preset belongs to (R-boot). A rebuilt
    // 'live'/'flaky' factory must use the SAME toolbox posture and extras as the registry
    // that created the entry, or a zero-toolbox boot would restore an old session with the
    // shared set the deployment switched off. Absent keeps the historical shared toolbox —
    // every existing caller (a worker replica, a hand-built preset) is unchanged.
    creation?: HarnessToolboxDefaults
): HarnessPreset => {
    // See `recordToolbox`: the frozen declaration decides the shared/environment posture, and
    // the card's OWN recorded posture (B4) — not the deployment-wide default — supplies the
    // extras/budget/folders a record cannot carry. `fallback` is the live registry entry for
    // this name; a boot-compiled card carries `creation.toolbox`, so a frozen session keeps
    // its per-card extra tools instead of widening to the deployment's.
    const toolbox = recordToolbox(record, rebuildToolboxOf(fallback, creation ?? {}));
    let create: HarnessPreset['create'];
    let resultCreation: HarnessPresetCreation | undefined;

    if (record.template === 'scripted') {
        // An injected scripted preset is the only way this build can still hold the
        // factory, and the registry hands it over as `fallback`. The name and the
        // template must both match: a same-named entry that is no longer scripted is a
        // different harness, and running a saved transcript through it would be the
        // silent substitution the error below exists to prevent.
        if (fallback !== undefined && fallback.name === record.name && fallback.template === 'scripted') {
            create = fallback.create;
            // A scripted factory is host-supplied in every build that still has one, so its
            // rebuild metadata (if any) travels with it unchanged.
            resultCreation = fallback.creation;
        } else {
            throw new Error(
                `Scripted harness "${record.name}" is not shipped in this build; the session cannot be restored.`
            );
        }
    } else if (
        record.template === 'flaky' &&
        fallback?.creation?.factory === 'advanced'
    ) {
        // B4: a durable 'flaky' record names a factory this build cannot reconstruct, and
        // the only honest source is the host-supplied entry. Reuse it when its executable
        // fields still describe the record; otherwise fail loudly (never silently replace
        // the host's factory with a profiled one).
        assertFallbackMatchesRecord(record, fallback);
        create = fallback.create;
        resultCreation = fallback.creation;
    } else if (record.template === 'flaky') {
        create = liveFactory(
            'flaky',
            record.entry,
            record.agents,
            record.ranks,
            record.agentModels ?? {},
            // R7: the session's invented agents go back into the same closure the roster is
            // built from, so a rebuilt member runs the same prompt and model it was bound with.
            record.agentInstructions ?? {},
            record.agentColors ?? {},
            record.customAgents ?? {},
            // U6: the saved bands go back into the same closure the roster is built from, so a
            // rebuilt factory seeds the history the record states rather than the one the current
            // registry entry happens to hold.
            record.agentPrefixes ?? {},
            toolbox,
            // T6: the frozen default travels back into the rebuilt closure, so a restored
            // session keeps the baseline it was created with.
            record.defaultModel
        );
        resultCreation = profiledCreation(toolbox);
    } else if (record.template === 'live' && fallback?.creation?.factory === 'advanced') {
        // See the 'flaky' note above: the host's factory is the only rebuild source.
        assertFallbackMatchesRecord(record, fallback);
        create = fallback.create;
        resultCreation = fallback.creation;
    } else if (record.template === 'live') {
        create = liveFactory(
            'live',
            record.entry,
            record.agents,
            record.ranks,
            record.agentModels ?? {},
            record.agentInstructions ?? {},
            record.agentColors ?? {},
            record.customAgents ?? {},
            record.agentPrefixes ?? {},
            toolbox,
            // T6: see the 'flaky' branch above.
            record.defaultModel
        );
        resultCreation = profiledCreation(toolbox);
    } else {
        if (fallback === undefined) {
            throw new Error(
                `Harness "${record.name}" was injected in memory and cannot be rebuilt from disk; provide it in the registry before restoring.`
            );
        }

        // The still-available entry is the ONLY source of a host factory (see the guard).
        assertFallbackMatchesRecord(record, fallback);
        create = fallback.create;
        resultCreation = fallback.creation;
    }

    // Metadata comes from the RECORD (the session's frozen view), the factory from
    // the template. `editable` is normalized true by the registry everywhere.
    return {
        name: record.name,
        title: record.title,
        description: record.description,
        requiresEndpoint: record.requiresEndpoint,
        entry: record.entry,
        ranks: { ...record.ranks },
        agents: [...record.agents],
        tools: [...record.tools],
        ...(record.environmentTools === undefined
            ? {}
            : { environmentTools: [...record.environmentTools] }),
        ...(record.agentModels === undefined
            ? {}
            : { agentModels: { ...record.agentModels } }),
        // T6: absent stays absent, so a record saved before the harness default existed
        // rebuilds a preset with no key and therefore keeps the historical
        // `settings.model` fallback.
        ...(record.defaultModel === undefined ? {} : { defaultModel: record.defaultModel }),
        ...(record.agentInstructions === undefined
            ? {}
            : { agentInstructions: { ...record.agentInstructions } }),
        ...(record.agentColors === undefined ? {} : { agentColors: { ...record.agentColors } }),
        // R7: the session-defined agent map is metadata the rebuilt entry must keep, or the
        // NEXT session created from this preset (and the roster read of the restored one) would
        // lose the member. Absent stays absent, so a pre-R7 record produces a preset with no
        // key at all — the exact shape it had before this field existed.
        ...(record.customAgents === undefined ? {} : { customAgents: { ...record.customAgents } }),
        // U6: absent stays absent, so a record saved before preset history exists rebuilds a
        // preset with no key at all — the exact shape it had before this field. A record that
        // DOES carry bands rebuilds with them, which is what keeps the rebuilt card, the rebuilt
        // factory, and the session's frozen transcript stating the same history.
        ...(record.agentPrefixes === undefined
            ? {}
            : { agentPrefixes: copyPrefixMap(record.agentPrefixes) }),
        builtin: record.builtin,
        editable: true,
        ...(record.template === undefined ? {} : { template: record.template }),
        ...(record.live === undefined ? {} : { live: { ...record.live } }),
        // B4: the rebuilt card states what ITS factory was built with, so a further rebuild
        // (another restore, a PATCH on the restored entry) cannot fall back to the
        // deployment's defaults.
        ...(resultCreation === undefined ? {} : { creation: resultCreation }),
        create
    };
};

// Register every shipped harness as an independent, editable application copy.
//
// A SHIPPED DEFAULT vs A USER EDIT (T3 restore policy)
// ----------------------------------------------------
// A saved built-in record is a copy of what shipped at the time it was saved. Some
// builds change a shipped default — T3 widened the real presets' rosters and
// retitled research/workspace, and the rank pass restates every shipped team as an
// `entry` + `ranks` pair — and replaying such a row verbatim
// would pin the old build's defaults forever.
//
// The rule is CONSERVATIVE and provable: refresh a built-in row only when its
// executable fields still match a recorded previous shipped definition
// (LEGACY_PRESET_DEFINITIONS in ./presets.ts). That means the operator never
// changed the executable configuration, so the row is a shipped default, not a
// decision. A row that differs in ANY executable field (or carries per-agent
// models) is a real customisation and is replayed exactly as saved. Prose edits
// survive a refresh: a saved title/description that differs from BOTH the legacy
// and the current shipped text is re-applied with a metadata-only patch.
//
// FROZEN SESSIONS ARE NEVER TOUCHED: this function only rebuilds registry entries.
// A session restores through ./sessions.ts `restoreSession`, which rebuilds from
// the session's OWN frozen preset record, so an old conversation keeps the team it
// started with no matter what the registry now ships.
export const isLegacyShippedDefinition = (
    definition: LegacyPresetDefinition,
    record: HarnessPresetRecord
): boolean => {
    const sameList = (left: readonly string[] | undefined, right: readonly string[] | undefined): boolean =>
        JSON.stringify(left ?? []) === JSON.stringify(right ?? []);

    // RANK comparison, canonicalised the way `presetToRecord` writes it: the legacy
    // table states an older shipped ROSTER plus its ranks, and a saved row matches it
    // only when both the roster order and the rank assignment are untouched. Rank is
    // executable authority — a row whose planner sits at Rank B instead of Rank A is a
    // real customisation and must be replayed, not refreshed away.
    const sameRanks = (
        left: Readonly<Record<string, AgentRank>> | undefined,
        right: Readonly<Record<string, AgentRank>> | undefined
    ): boolean =>
        JSON.stringify(sortedRanks(left ?? {})) === JSON.stringify(sortedRanks(right ?? {}));

    return (
        record.requiresEndpoint === definition.requiresEndpoint &&
        record.entry === definition.entry &&
        sameRanks(record.ranks, definition.ranks) &&
        sameList(record.agents, definition.agents) &&
        sameList(record.tools, definition.tools) &&
        sameList(record.environmentTools, definition.environmentTools) &&
        (record.template ?? 'live') === (definition.template ?? 'live') &&
        // A per-agent model map is a customisation, even when the team matches.
        Object.keys(record.agentModels ?? {}).length === 0 &&
        // T6: a harness-wide default is a real executable choice too. No shipped template
        // declares one, and the refresh below replays prose only, so a row that states a
        // default must be replayed rather than refreshed away.
        record.defaultModel === undefined &&
        // T3: so is a saved instruction override — it is executable text, not prose.
        Object.keys(record.agentInstructions ?? {}).length === 0 &&
        // R2: and so is a saved color. Shipped templates carry none, and a refresh would
        // drop the row's map (the refresh replays prose only), so an operator who colored
        // one member of a built-in keeps that decision instead of losing it to an upgrade.
        Object.keys(record.agentColors ?? {}).length === 0 &&
        // U6: so is a saved preset history. No shipped template seeds one, and a row that
        // states a band — even an empty one — records an executable decision about what the
        // next session's transcript starts with, so it is replayed rather than refreshed.
        Object.keys(record.agentPrefixes ?? {}).length === 0 &&
        // R7: and so is a saved session-defined agent (a registry row never has one, so this
        // only ever fires on a document a foreign writer produced — where dropping the custom
        // roster on a prose refresh would be a silent roster change).
        Object.keys(record.customAgents ?? {}).length === 0
    );
};

// Replay a saved registry onto a freshly built in-memory registry.
//
// Built-ins are patched through update() so the template rules (scripted demo
// keeps its script on a metadata-only edit; an executable edit promotes it) run
// exactly as they did originally. User-created entries are re-created in saved
// order, which is also their listing order. An untouched entry is skipped.
//
// A `builtin` record absent from the target registry is a seeded/injected preset
// this build does not ship; it is left to the caller (its sessions still restore
// from their own frozen preset record).
//
// T5 `deletedBuiltins`: the names the operator deleted, replayed FIRST so this
// build's shipped copy of one of them is gone before the record loop can compare or
// patch it. A deleted built-in has no saved row (the document is written from
// `list()`), so the two lists never disagree about the same name; a row that DOES
// name a tombstoned entry is the newer decision and re-creates it (which clears the
// tombstone in `create()`).
export const restoreHarnessRegistry = (
    registry: HarnessRegistry,
    records: readonly HarnessPresetRecord[],
    deletedBuiltins: readonly string[] = [],
    // T19 (ADDITIVE): the durable global agent overlay (`agents.json`). Replayed first, so
    // the entry loop below compares and patches against the EFFECTIVE profiles rather than
    // the shipped ones.
    agentRecords: readonly HarnessAgentRecord[] = []
): void => {
    registry.restoreDeletedBuiltins(deletedBuiltins);

    if (Array.isArray(agentRecords) && agentRecords.length > 0) {
        registry.restoreAgentRecords(agentRecords);
    }

    const known = new Map(registry.list().map((preset) => [preset.name, presetToRecord(preset)]));

    for (const record of records) {
        const existing = known.get(record.name);

        if (existing === undefined) {
            if (record.builtin) continue;

            registry.create({
                name: record.name,
                title: record.title,
                description: record.description,
                // The saved ROSTER goes back in its saved ORDER, and the saved ENTRY is
                // restated explicitly rather than left to the order default: a row
                // written by a build whose entry was not roster[0] must still come back
                // with the same routing. `ranks` is the row's authority map, replayed in
                // full. A stored map is already RESOLVED — every member keyed — so the
                // restart reproduces the SAME ranks instead of re-deriving them.
                agents: [...record.agents],
                entry: record.entry,
                ranks: { ...record.ranks },
                ...(record.agentModels === undefined ? {} : { agentModels: { ...record.agentModels } }),
                // T6: replay the saved harness-wide default, or state none. `undefined` would
                // leave create's own "no default" answer, which is the same outcome, but the
                // spread keeps a record without the field byte-identical in intent.
                ...(record.defaultModel === undefined ? {} : { defaultModel: record.defaultModel }),
                ...(record.agentInstructions === undefined
                    ? {}
                    : { agentInstructions: { ...record.agentInstructions } }),
                ...(record.agentColors === undefined ? {} : { agentColors: { ...record.agentColors } })
                // R7: no `customAgents` half here, deliberately. `HarnessRegistration`
                // (./registry.ts) declares no custom agents — they are session state, written
                // only into a session's own frozen preset copy — so a replayed DEFINITION row
                // rebuilds its factory with `{}`. A session that carries customs never takes
                // this path: it rebuilds through `presetFromRecord` (./sessions.ts
                // `restoreSession`), which does hand the map to the factory.
            });
            known.set(record.name, record);
            continue;
        }

        if (presetRecordEquals(existing, record)) continue;

        // Shipped-default refresh (see the header note). `existing` is the CURRENT
        // template as this build ships it, and a legacy match proves the saved row
        // is an unmodified older default.
        const legacy = record.builtin ? LEGACY_PRESET_DEFINITIONS[record.name] : undefined;

        if (legacy !== undefined && isLegacyShippedDefinition(legacy, record)) {
            // Only prose the operator actually wrote is carried across: text that
            // still equals the legacy shipped text is the shipped text, so the new
            // template's wording wins.
            const keepTitle = record.title !== legacy.title && record.title !== existing.title;
            const keepDescription =
                record.description !== legacy.description && record.description !== existing.description;

            if (keepTitle || keepDescription) {
                registry.update(record.name, {
                    ...(keepTitle ? { title: record.title } : {}),
                    ...(keepDescription ? { description: record.description } : {})
                });
            }

            const refreshed = registry.find(record.name);
            if (refreshed !== undefined) known.set(record.name, presetToRecord(refreshed));
            continue;
        }

        // Executable fields are replayed only for templates whose factory is
        // derivable from them. A scripted/unknown (injected) template keeps its
        // captured factory, so only its human metadata is applied.
        const executable = record.template === 'live' || record.template === 'flaky';

        registry.update(record.name, {
            title: record.title,
            description: record.description,
            ...(executable
                ? {
                      // Roster, routing and authority replay together: the saved row is
                      // the definition, so the factory this patch rebuilds must see the
                      // same agents, the same entry agent and the same rank map the row
                      // carried. `agents` order is preserved for the same reason.
                      agents: [...record.agents],
                      entry: record.entry,
                      ranks: { ...record.ranks },
                      agentModels: { ...record.agentModels },
                      // T6: the saved row is the definition, so its default is replayed with
                      // it. `null` when the row had none is the explicit clear of a default a
                      // newer shipped template might declare (shipped templates declare none
                      // today); an omitted field would keep that newer value.
                      defaultModel: record.defaultModel ?? null,
                      // T3: instruction overrides are executable state, so a saved
                      // row replays them through the same patch that rebuilds the
                      // factory. `{}` is correct when the row has none: it clears
                      // overrides a newer template might ship.
                      agentInstructions: { ...record.agentInstructions },
                      // R2: colors replay through the same patch for the same reason —
                      // the map is captured by the factory, and `{}` is the explicit
                      // "this row had none", which clears colors a newer template might
                      // ship. A scripted/injected row keeps its captured factory, so it
                      // stays metadata-only exactly like the two maps above.
                      agentColors: { ...record.agentColors }
                      // R7: `customAgents` is NOT part of `HarnessPatch`, for the same reason it is not part of
                      // `HarnessRegistration`: a harness DEFINITION cannot declare one (only a session's frozen
                      // preset copy carries them), so a definition row replays with none and the factory it
                      // rebuilds needs no custom-agent map. A restored SESSION never takes this path: it rebuilds
                      // through ./sessions.ts `restoreSession` -> `presetFromRecord`, which does pass the map.
                  }
                : {})
        });
        known.set(record.name, record);
    }
};

export type HarnessRegistryOptions = {
    // T5: built-in names the operator deleted, already recorded in the durable database
    // header (`deleted` in <root>/harness/index.json, ./persistence.ts:2299). A template whose
    // name appears here is NOT inserted, so a shipped default stays removed across
    // restarts. Order is preserved, which keeps the saved document stable.
    deletedBuiltins?: readonly string[];
    // T19: the durable global agent overlay (`<root>/harness/agents.json`), replayed
    // before the first read so a restart does not resurrect a retired profile or forget
    // an operator's text override.
    agentRecords?: readonly HarnessAgentRecord[];
    // T19: inject an existing overlay layer instead of building one. A host that keeps
    // several registries (or a test that wants an isolated catalogue) passes one; without
    // it, this registry's layer also becomes the PROCESS default that ./toolbox.ts
    // resolves profile text through — see the note in ./agent-state.ts.
    agentState?: AgentState;
    // B2: whether this registry's agent layer also becomes the PROCESS default that
    // `effectiveAgentProfile` resolves through (./agent-state.ts). Default true: a real
    // server registry IS the process catalogue, and every captured factory needs it.
    //
    // A SHORT-LIVED VALIDATION REGISTRY MUST PASS false. `resolveHarnessBootConfiguration`
    // compiles its declarations through a scratch registry (the HTTP validator), and before
    // this option existed that scratch instance silently replaced the running server's
    // layer with an EMPTY one — erasing every operator agent edit for the rest of the
    // process (a Storyline resolution inside the shared service process did exactly that).
    // Resolution is now side-effect free.
    attachAgentState?: boolean;
    // THE TOOLBOX POSTURE THIS REGISTRY CREATES/REBUILDS WITH (R-boot). Used by
    // `create()` for the factory AND for the card's declared tool names, and by every
    // executable rebuild (`update()`, a restored live row, `presetFromRecord` through
    // `creationDefaults()`), so a deployment that booted with the zero-toolbox floor
    // cannot regain the shared set through the generic HTTP path. Absent is the
    // historical shared toolbox for every existing caller.
    creation?: HarnessToolboxDefaults;
    // PRESETS THIS DEPLOYMENT REQUIRES (host-declared). A name here is never removed by a
    // durable deletion tombstone and cannot be deleted through `remove()`.
    //
    // WHY IT EXISTS: a host that injects its own card and creates every client session from
    // it (the chat deployment's `chat`) would otherwise be bricked by a tombstone written
    // from ANOTHER UI that happens to serve the same database — the card disappears on the
    // next boot and the client's only create path answers `Unknown harness "chat".`, with
    // no way back through the API. The tombstone records a decision about a SHIPPED card;
    // a required card is a statement by THIS host about its own catalogue, so it wins.
    // Every other tombstone still applies: this protects exactly the names the host states,
    // not the shipped catalogue as a whole.
    //
    // The option is in-process policy, not durable state: `/harnesses` still reports the
    // card as `builtin`, and a durable document never records a tombstone for a required
    // name while this registry exists (a stale one already on disk is ignored and is
    // dropped by the next save).
    requiredPresets?: readonly string[];
};

export const createHarnessRegistry = (
    initial: readonly HarnessPreset[] = presets,
    options: HarnessRegistryOptions = {}
): HarnessRegistry => {
    // Insertion-ordered map: list() is stable, and update() preserves position.
    const entries = new Map<string, HarnessPreset>();

    // T19: the global agent overlay this registry resolves profiles through. Built from
    // the durable records BEFORE anything reads `agents()`, so a restart cannot serve a
    // retired profile for one request. It also becomes the PROCESS default
    // (./agent-state.ts `attachDefaultAgentState`), which is what lets a captured harness
    // factory — a shipped template included — resolve the operator's text at the moment a
    // NEW session is built. One server process therefore owns one registry; a host that
    // keeps several passes its own `agentState` and pins the default itself.
    const agentState = options.agentState ?? createAgentState(options.agentRecords ?? []);

    // B2: only a registry that OWNS the process catalogue installs itself as the default.
    // A validation-only registry (the boot resolver's scratch instance) must not clobber
    // the live server's overlay; see `HarnessRegistryOptions.attachAgentState`.
    if (options.attachAgentState !== false) attachDefaultAgentState(agentState);

    // THE REGISTRY'S EFFECTIVE CATALOGUE, used for validation AND as the known-set message
    // (B2). `shipped` is catalogue membership: an overlay can retire or reword a profile but
    // cannot invent one, so the shipped set is exactly what a name may be. This is the
    // authority a harness built by THIS registry resolves, never the frozen module array.
    const knownAgent = (name: string): boolean => agentState.shipped(name) !== undefined;
    const knownAgentNames = (): readonly string[] =>
        agentState.profiles().map((profile) => profile.name);

    // Selectability gate for NEW selections only (see `requireAgent`): the id must be a
    // catalogue identity AND not retired. A name this harness already selects bypasses the
    // check, so a saved row that keeps a retired member stays replayable and patchable.
    const selectableAgent = (name: string): boolean => agentState.isKnown(name);

    // THE CREATION DEFAULTS (R-boot): one object captured by every factory this registry
    // builds and handed to every executable rebuild. Never mutated by this module, and
    // returned by reference through `creationDefaults()` so a session restore can pass the
    // SAME value into `presetFromRecord`.
    const creation: HarnessToolboxDefaults = options.creation ?? {};

    // Deleted built-in tombstones (T5). An insertion-ordered Set, so
    // `deletedBuiltins()` — and therefore the saved document — does not reshuffle
    // between restarts.
    const deleted = new Set<string>();

    // The host's required preset names (see `HarnessRegistryOptions.requiredPresets`).
    // Trimmed at construction, exactly like the tombstone names, so `requiredPresets: [' chat ']`
    // states the same identity as the card it protects.
    const required = new Set<string>();

    for (const value of options.requiredPresets ?? []) {
        if (typeof value !== 'string') continue;

        const name = value.trim();

        if (name.length > 0) required.add(name);
    }

    // Seed the tombstones BEFORE the templates are copied in, because a tombstoned
    // template must never appear in `entries` at all. A required name is the one
    // exception: a stale tombstone from another host must not remove the card this
    // deployment's own client creates sessions from.
    for (const value of options.deletedBuiltins ?? []) {
        if (typeof value !== 'string') continue;

        const name = value.trim();

        if (name.length > 0 && !required.has(name)) deleted.add(name);
    }

    // R20.1: start from independent template copies, never the module constants.
    for (const preset of initial) {
        if (deleted.has(preset.name)) continue;

        entries.set(preset.name, copyTemplate(preset));
    }

    // The shipped title/description per template. An executable upgrade of a
    // non-live template adopts its `live` metadata only while these strings are
    // still untouched, so an operator's earlier title/description edit survives.
    const shippedMetadata = new Map(
        initial.map((preset) => [
            preset.name,
            { title: preset.title, description: preset.description }
        ])
    );

    const find = (name: string): HarnessPreset | undefined => {
        const direct = entries.get(name);
        if (direct !== undefined) return direct;

        const canonical = PRESET_ALIASES[name];
        return canonical === undefined ? undefined : entries.get(canonical);
    };

    // Case-insensitive lookup: "Instruct" would be a distinct map key but the
    // same card to a user, so a new name must not shadow an existing one that way.
    const nameTaken = (name: string): boolean =>
        [...entries.keys()].some((existing) => existing.toLowerCase() === name.toLowerCase());

    const create = (registration: HarnessRegistration): HarnessPreset => {
        const name = requireString(registration?.name, 'name').trim();

        if (!NAME_PATTERN.test(name)) {
            throw new HarnessRegistryError(
                400,
                '`name` must start with a letter and contain only letters, digits, "_" or "-", at most 64 characters.'
            );
        }

        if (Object.prototype.hasOwnProperty.call(PRESET_ALIASES, name)) {
            throw new HarnessRegistryError(
                400,
                `Harness name "${name}" is reserved as an alias of "${PRESET_ALIASES[name]}".`
            );
        }

        if (nameTaken(name)) {
            throw new HarnessRegistryError(409, `Harness "${name}" already exists.`);
        }

        // THE ROSTER IS RESOLVED FIRST, because both other roster fields are
        // validated against it: `entry` must be a member, and every `ranks` key must
        // be a member. `agents` was DERIVED here before ([primary, ...subagents]); it
        // is now the client's own explicit list, and its order is load-bearing (see
        // ./types.ts).
        const roster = normalizeRoster(
            registration?.agents,
            knownAgent,
            knownAgentNames,
            selectableAgent
        );

        // THE ENTRY AGENT: optional, and the default is the first name of the roster.
        // It is a ROUTING default only — the rank map says authority, and nothing here
        // requires the entry to hold Rank A, or to be the only Rank A member. A
        // two-Rank-A harness is a normal shape in this model, not an invariant to
        // police, so there is no "exactly one" check left to fail.
        const entry =
            registration?.entry === undefined
                ? roster[0]
                : normalizeEntry(registration.entry, roster);

        // THE RANK MAP, RESOLVED INTO THE MAP THE HARNESS RUNS WITH. An omitted map is the
        // kernel's rule-1 default (../harness.ts:1540): the ENTRY agent at 'A' and every other
        // member one below at 'B' — the ordinary two-level team, and the direct successor of
        // the old `primary` + `subagents` shape. A stated map is validated, then filled by the
        // rule the kernel itself applies (one rank below the lowest rank named, entry agent
        // included), which gives `ranks: {}` the flat team it reads as: every member at 'B', no
        // delegation anywhere. Storing the RESOLVED map is what keeps the durable record, the
        // card, and the construction argument stating the same ranks — the operator's map is
        // resolved ONCE, here, instead of re-derived at every start (./toolbox.ts
        // `resolveRosterRanks`).
        const ranks = resolveRosterRanks(
            roster,
            entry,
            registration?.ranks === undefined ? undefined : normalizeRanks(registration.ranks, roster)
        );

        // The final member set. The per-agent model / instruction / color maps are
        // validated against exactly this, so a key can never name an agent the harness
        // does not contain.
        const agents = roster;
        const agentModels =
            registration.agentModels === undefined
                ? {}
                : normalizeAgentModels(registration.agentModels, agents);

        // T6: the harness-wide default. `undefined`/null/blank on create all mean "no
        // default", and the value is stored only when set, so an unset default never
        // writes an empty string (or any key at all) into the durable record.
        const defaultModel = normalizeDefaultModel(registration.defaultModel);

        // Instruction overrides (T3) are validated against the same final member
        // set: an override for an unselected agent could never apply.
        const agentInstructions =
            registration.agentInstructions === undefined
                ? {}
                : normalizeAgentInstructions(registration.agentInstructions, agents);

        // Colors (R2) are validated against the same final member set: a swatch for an
        // unselected agent could never be painted, so it is a 400 rather than a stored
        // no-op. The value rule is the library's hex shape, so a saved harness can never
        // hold a color `agent()` would reject.
        const agentColors =
            registration.agentColors === undefined
                ? {}
                : normalizeAgentColors(registration.agentColors, agents);

        // Preset history (U6) is validated against the same final member set for the same
        // reason: a band for an unselected agent could never be seeded. Note the asymmetry this
        // creates with the three maps above — an EMPTY band is a value, so `agentPrefixes: { x:
        // [] }` is a stored key, not an empty map, and a definition that clears one member keeps
        // stating that member (see `normalizeAgentPrefixes`).
        const agentPrefixes =
            registration.agentPrefixes === undefined
                ? {}
                : normalizeAgentPrefixes(registration.agentPrefixes, agents);

        // THE CARD'S TOOL DECLARATION, DERIVED FROM THE FACTORY'S OWN POSTURE (R-boot).
        // `declaredToolboxNames` is the same authority `createToolboxHarness` uses, so a
        // registry booted with the zero-toolbox floor creates a card advertising NO
        // catalogue tool (an empty `tools`, no environment rows) instead of the previous
        // unconditional shared promise. With no creation defaults it returns exactly the
        // old `SHARED_TOOL_NAMES` + `['search', 'fetch']`.
        //
        // `sharedToolbox` is MATERIALISED here: a registry that configures no posture keeps
        // the historical shared set, and it states so to the factory as well, so its card and
        // its executable harness can never disagree even when the deployment's per-build
        // fallback says otherwise. A boot-created registry passes the resolved `false`.
        const profileToolbox: HarnessToolboxDefaults = {
            ...creation,
            sharedToolbox: creation.sharedToolbox ?? true
        };
        const declared = declaredToolboxNames(profileToolbox);

        const preset: HarnessPreset = {
            name,
            title:
                registration.title === undefined
                    ? name
                    : normalizeTitle(registration.title),
            description:
                registration.description === undefined
                    ? ''
                    : normalizeDescription(registration.description),
            // A user-created harness selects trusted live agents, so it needs a
            // provider exactly like the live built-ins do.
            requiresEndpoint: true,
            // Routing and authority, stored as the two separate fields they are: the
            // entry agent (a member, defaulted from roster order) and the rank map.
            entry,
            ranks,
            agents,
            // One toolbox for every live harness, user-created included. The declared
            // names come from the SAME creation posture as the factory (see `declared`
            // above): the shared file tools up front (R18) and the searchable remainder
            // waiting for toolRequest, or nothing at all on a zero-toolbox deployment.
            // Copied so no registry entry aliases the shared module array.
            tools: [...declared.tools],
            ...(declared.environmentTools.length === 0
                ? {}
                : { environmentTools: [...declared.environmentTools] }),
            // Absent vs `{}` are the same thing: no overrides. Stored as a plain
            // object so update() has one shape to reason about.
            agentModels,
            // T6: absent means "no harness default" (the pre-T6 behaviour); a stated
            // value is the inherited baseline for every member without an override.
            ...(defaultModel === undefined ? {} : { defaultModel }),
            // T3: same absent-vs-empty equivalence as `agentModels`. The factory
            // closure captures it, so an existing session keeps the instruction its
            // agents were built with.
            agentInstructions,
            // R2: same absent-vs-empty equivalence, and captured by the same factory
            // closure, so an existing session keeps the colors its agents were built with.
            agentColors,
            // U6: stored like the maps above, with one difference worth stating — an EMPTY band a
            // client supplied keeps its key (`{ writer: [] }`), because "this member seeds no
            // history" is a choice the read must echo back rather than a key to drop. Only an
            // entirely empty MAP is equivalent to absence.
            agentPrefixes,
            builtin: false,
            editable: true,
            // A created harness is a live profiled harness; later PATCHes treat
            // it like the live built-ins.
            template: 'live',
            // B4: record the posture this factory is compiled with, so a later executable
            // PATCH rebuilds THIS card's toolbox (the registry default here) rather than a
            // wider one, and a frozen-session restore can find it again.
            creation: profiledCreation(profileToolbox),
            // The factory closure captures the rank map, the model/instruction/color maps
            // AND the registry's creation toolbox, so a later PATCH builds a NEW closure:
            // an existing session keeps the team, ranks, models and toolbox it was created
            // with (R-boot).
            create: createProfiledHarness(
                entry,
                agents,
                ranks,
                agentModels,
                agentInstructions,
                agentColors,
                {},
                // U6: the created card's factory seeds the bands the request stated, captured in
                // the same closure as the models, instructions, and colors.
                agentPrefixes,
                profileToolbox,
                // T6: a created card's default is captured by the same closure, so this
                // session's agents all start on it.
                defaultModel
            )
        };

        entries.set(name, preset);

        // T5: taking a deleted built-in's NAME is an explicit decision to have that
        // harness again, so the tombstone goes with it. Without this the document
        // would carry the new row AND the tombstone, and the next restore would
        // remove the harness the operator just created. The commit order is what
        // keeps the two consistent: the dispatcher persists AFTER this returns, and
        // a failed write restores the tombstone through `restore()`.
        deleted.delete(name);

        return preset;
    };

    const update = (name: string, patch: HarnessPatch): HarnessPreset => {
        // Direct lookup, not find(): a legacy alias is a compatibility redirect for
        // session creation, not an editable identity. PATCHing /harnesses/writer
        // must not silently rewrite instruct.
        const current = entries.get(name);

        if (current === undefined) {
            throw new HarnessRegistryError(404, `Unknown harness "${name}".`);
        }

        // R20.1: no read-only gate. Every entry is an editable application copy;
        // the previous 403 branch is intentionally gone, and `editable` is a wire
        // compatibility field only.
        //
        // T19 selectability: a name this entry ALREADY selects stays valid after the
        // operator retires the profile (that is what keeps a saved row restorable and an
        // existing team runnable), while a name the patch INTRODUCES must be selectable.
        const previouslySelected = new Set(current.agents);
        const selectableHere = (name: string): boolean =>
            selectableAgent(name) || previouslySelected.has(name);

        // THE ROSTER. A stated roster REPLACES the member list (order included, since
        // order is the entry default); an omitted one keeps the current members in their
        // current order.
        const roster =
            patch.agents === undefined
                ? [...current.agents]
                : normalizeRoster(
                      patch.agents,
                      knownAgent,
                      knownAgentNames,
                      selectableHere
                  );

        // THE ENTRY AGENT. Stated: it must name a member of the FINAL roster (a 400
        // otherwise). Omitted: the current entry survives whenever the same patch left
        // it a member — re-targeting routing is a separate decision from changing the
        // team — and when the patch dropped it, the entry falls back to the first name
        // of the new roster, the same default create() applies. A patch can therefore
        // never leave a harness routed at an agent it no longer contains, which is the
        // guarantee the old "changing the primary removes it from subagents" rule was
        // reaching for from the other direction.
        const entry =
            patch.entry === undefined
                ? roster.includes(current.entry)
                    ? current.entry
                    : roster[0]
                : normalizeEntry(patch.entry, roster);

        // THE RANK MAP, RESOLVED THE SAME WAY. A stated map REPLACES the stored one and is
        // filled for every member it does not name; an omitted one keeps the current ranks
        // RESTRICTED TO THE SURVIVING MEMBERS, and a member this patch ADDED takes the filled
        // value the kernel would give it — one rank below the lowest rank that survives, so a
        // newcomer never lands at 'A' by accident and a flat harness stays flat. A rank for an
        // agent this patch removed can no longer apply — it is not a target and not a delegator
        // — so it is dropped rather than rejected, exactly like a model, instruction or color
        // override for the same member below.
        //
        // THE EMPTY-MAP DISTINCTION IS THE CLIENT'S, NOT THE HOST'S. `ranks: {}` in the PATCH
        // BODY is an explicit statement ("make this team flat") and reaches the fill as an empty
        // map, which is what puts every member on 'B'. An OMITTED map is "no opinion", and when a
        // roster swap drops every member the retained map is legitimately empty — that must NOT
        // read as "flat", because the client never said so: passing `undefined` here applies the
        // SAME rule-1 default create() uses (entry 'A', every other member 'B'), so replacing a
        // roster wholesale gives the team the shape an equivalent POST would, and a two-member
        // new roster keeps a delegation surface instead of silently losing one.
        const retainedRanks = Object.fromEntries(
            Object.entries(current.ranks).filter(([agent]) => roster.includes(agent))
        );

        const ranks = resolveRosterRanks(
            roster,
            entry,
            patch.ranks === undefined
                ? Object.keys(retainedRanks).length === 0
                    ? undefined
                    : retainedRanks
                : normalizeRanks(patch.ranks, roster)
        );

        // The FINAL member set. The three override maps and the rank map are all
        // validated against this, so no key can name an agent the harness does not
        // contain.
        const agents = roster;

        // Per-agent models (R9) follow the FINAL membership:
        //   - existing overrides for a member this patch removed are dropped: the
        //     model cannot apply to an agent that is no longer selected, and
        //     carrying it would silently resurrect when the agent returned;
        //   - a stated map REPLACES the overrides (so `{}` clears them all);
        //   - keys in a stated map must be final members — an explicit unknown key
        //     is a typo the client should see, not something to discard.
        const retainedModels = Object.fromEntries(
            Object.entries(current.agentModels ?? {}).filter(([agent]) =>
                agents.includes(agent)
            )
        );

        const agentModels =
            patch.agentModels === undefined
                ? retainedModels
                : normalizeAgentModels(patch.agentModels, agents);

        // T6: the harness-wide default is a SCALAR, so its three states are stated by the
        // value itself: absent (`undefined`) keeps the current default, `null`/blank clears
        // it, and a non-blank id sets it. `normalizeDefaultModel` trims and validates the
        // set case; clearing never stores an empty string.
        const defaultModel =
            patch.defaultModel === undefined
                ? current.defaultModel
                : normalizeDefaultModel(patch.defaultModel);

        // Instruction overrides (T3) follow the identical rule, for the identical
        // reason: an override for an agent this patch removed can never apply, so it
        // is dropped, and a stated map REPLACES the stored one (`{}` clears it).
        const retainedInstructions = Object.fromEntries(
            Object.entries(current.agentInstructions ?? {}).filter(([agent]) =>
                agents.includes(agent)
            )
        );

        const agentInstructions =
            patch.agentInstructions === undefined
                ? retainedInstructions
                : normalizeAgentInstructions(patch.agentInstructions, agents);

        // Colors (R2) follow the identical rule for the identical reason: a swatch for an
        // agent this patch removed can never be painted, so it is dropped, and a stated
        // map REPLACES the stored one (`{}` clears every color).
        const retainedColors = Object.fromEntries(
            Object.entries(current.agentColors ?? {}).filter(([agent]) =>
                agents.includes(agent)
            )
        );

        const agentColors =
            patch.agentColors === undefined
                ? retainedColors
                : normalizeAgentColors(patch.agentColors, agents);

        // Preset history (U6) follows the identical drop-or-replace rule, with the one
        // asymmetry `normalizeAgentPrefixes` documents: an empty BAND survives as a key
        // (`{ x: [] }` means "no history for x"), while an empty MAP clears every band. Both
        // are the client's stated choice, so neither is collapsed away here.
        const retainedPrefixes = Object.fromEntries(
            Object.entries(current.agentPrefixes ?? {}).filter(([agent]) =>
                agents.includes(agent)
            )
        );

        const agentPrefixes =
            patch.agentPrefixes === undefined
                ? retainedPrefixes
                : normalizeAgentPrefixes(patch.agentPrefixes, agents);

        // R20.1 template handling. A metadata-only patch keeps the exact factory
        // the entry already captured (demo's script, flaky's testFlaky, a live
        // closure). An executable patch rebuilds from the template:
        //   - 'scripted' upgrades to a live profiled factory AND corrects the
        //     descriptor fields that would otherwise still advertise the offline
        //     fixture (requiresEndpoint/tools/environmentTools), then becomes a
        //     'live' entry for any later patch;
        //   - 'flaky' rebuilds the live toolbox with testFlaky retained;
        //   - everything else uses the standard profiled factory.
        const template = current.template ?? 'live';

        // An instruction edit is EXECUTABLE, not prose: it changes the system
        // messages the next session's agents are seeded with, so it must rebuild the
        // factory exactly like a model or team change (and, on the scripted demo,
        // upgrade it to a live harness rather than storing text the script ignores).
        const executable =
            patch.entry !== undefined ||
            patch.ranks !== undefined ||
            patch.agents !== undefined ||
            patch.agentModels !== undefined ||
            // T6: a default change is executable in the same sense — the value is captured
            // by the factory closure that builds every un-overridden member.
            patch.defaultModel !== undefined ||
            patch.agentInstructions !== undefined ||
            // R2: a color is display-only, but it is still EXECUTABLE in this sense: the
            // map is captured by the factory closure and reaches every `Agent` built from
            // it, so a stated color must rebuild the factory (and, on the scripted demo,
            // upgrade it to a live harness exactly like an instruction edit does). Keeping
            // it metadata-only would store a swatch that no agent ever carries.
            patch.agentColors !== undefined ||
            // U6: a preset band is executable for the same reason and then some — it is not
            // display data, it is transcript the next session's agents are seeded with, so a
            // stated map must rebuild the factory or the new band would never run.
            patch.agentPrefixes !== undefined;

        const upgradedScripted = executable && template === 'scripted';

        // Honest prose on upgrade: only when the current values are still the
        // shipped template's (an operator edit is never overwritten).
        const shipped = shippedMetadata.get(current.name);
        const untouched = (field: 'title' | 'description'): boolean =>
            shipped !== undefined && current[field] === shipped[field];
        const upgradedTitle =
            upgradedScripted && current.live !== undefined && untouched('title')
                ? current.live.title
                : current.title;
        const upgradedDescription =
            upgradedScripted && current.live !== undefined && untouched('description')
                ? current.live.description
                : current.description;

        // B4: AN EXECUTABLE PATCH REBUILDS THIS CARD, NOT THE DEPLOYMENT. `rebuildToolbox`
        // is the posture the current factory was compiled with (a boot card's per-preset
        // extras/tool-less floor, a created card's creation defaults), so a title-only edit
        // keeps the closure and an executable one rebuilds the SAME toolbox instead of
        // widening to the registry default.
        const rebuildToolbox = rebuildToolboxOf(current, creation);

        // AN ADVANCED HOST FACTORY CANNOT BE RECONSTRUCTED. Refuse the executable patch
        // loudly: silently falling back to `createProfiledHarness` would hand the session a
        // team/toolbox the host never declared. A metadata-only patch above is still fine.
        if (executable && current.creation?.factory === 'advanced') {
            throw advancedFactoryError(current.name);
        }

        const create = executable
            ? liveFactory(
                  template === 'scripted' || template === 'live' ? 'live' : 'flaky',
                  entry,
                  agents,
                  ranks,
                  agentModels,
                  agentInstructions,
                  agentColors,
                  {},
                  // U6: the rebuilt factory seeds the bands this patch stated (or the retained
                  // ones it did not touch) — passing nothing here would silently drop every
                  // preset history the card had.
                  agentPrefixes,
                  rebuildToolbox,
                  // T6: the rebuilt closure freezes the (possibly cleared) default so the
                  // NEXT session starts on the operator's current choice.
                  defaultModel
              )
            : current.create;

        // Honest tools on a 'flaky' rebuild. That template's factory used to re-attach the
        // example-only tools from `src/server/tools/examples`; the folder and its one tool
        // are deleted, so the rebuilt harness registers the plain shared toolbox. A card
        // that still advertised `testFlaky` would promise a tool its next session cannot
        // call, so the declaration follows the factory — exactly the reasoning that already
        // rewrites `requiresEndpoint`/`tools` when a scripted entry goes live.
        const downgradedFlaky = executable && template === 'flaky';

        // The declaration a TEMPLATE-CHANGING rebuild must carry. It is the SAME derivation
        // `create()` uses, over the posture the rebuild actually runs with (`rebuildToolbox`,
        // B4): a per-card extra tool stays declared, and an upgraded scripted card on a
        // tool-less card must not promise a shared set its new factory does not register.
        const rebuiltDeclaration = declaredToolboxNames(rebuildToolbox);

        // A new object: an existing session keeps the preset it captured, so it
        // continues to run (and report) the old configuration — including the old
        // per-agent models and harness default. This is the frozen-session guarantee.
        //
        // T6: `defaultModel` is pulled OUT of the spread so a clear (`null`/blank) really
        // removes the key instead of leaving `defaultModel: undefined` behind, and the
        // conditional spread below re-adds it only when set.
        const { defaultModel: _previousDefaultModel, ...currentWithoutDefaultModel } = current;
        const preset: HarnessPreset = {
            ...currentWithoutDefaultModel,
            title:
                patch.title === undefined ? upgradedTitle : normalizeTitle(patch.title),
            description:
                patch.description === undefined
                    ? upgradedDescription
                    : normalizeDescription(patch.description),
            entry,
            ranks,
            agents,
            agentModels,
            // T6: the scalar default is stated the same way: `...current` was stripped of
            // it above, so this conditional is the ONLY place the new value can enter.
            ...(defaultModel === undefined ? {} : { defaultModel }),
            // T3: stated explicitly (not inherited from `...current`) so a patch that
            // replaces or clears the map is what the new entry carries.
            agentInstructions,
            // R2: same explicit statement — `{}` from a patch means "no colors", which
            // `...current` would not produce on its own.
            agentColors,
            // U6: same explicit statement, and the same reason — `{}` from a patch means "no
            // bands at all", and a patch naming one member with `[]` must land as that exact
            // map. `...current` would keep the old key either way.
            agentPrefixes,
            ...(downgradedFlaky
                ? {
                      tools: [...rebuiltDeclaration.tools],
                      ...(rebuiltDeclaration.environmentTools.length === 0
                          ? {}
                          : { environmentTools: [...rebuiltDeclaration.environmentTools] })
                  }
                : {}),
            ...(upgradedScripted
                ? {
                      // The upgrade replaces the script with the live toolbox, whose
                      // declaration follows the SAME creation posture (R-boot). Its
                      // environment rows are core when registered (R9-R11).
                      requiresEndpoint: true,
                      tools: [...rebuiltDeclaration.tools],
                      ...(rebuiltDeclaration.environmentTools.length === 0
                          ? {}
                          : { environmentTools: [...rebuiltDeclaration.environmentTools] }),
                      template: 'live' as const
                  }
                : {}),
            // B4: an executable rebuild records the posture it used, so the NEXT rebuild of
            // this entry (another patch, a restore) stays on the same toolbox. A
            // metadata-only patch keeps the existing metadata through `...current`.
            ...(executable ? { creation: profiledCreation(rebuildToolbox) } : {}),
            create
        };

        entries.set(current.name, preset);
        return preset;
    };

    // T5: remove one harness. Returns the entry that was removed (the dispatcher's
    // DELETE route answers `{ deleted: true }`, but a host that rolls back or logs
    // the removal needs to know what it removed).
    const remove = (name: string): HarnessPreset => {
        // Direct lookup, like update(): `PATCH/DELETE /harnesses/writer` must never
        // rewrite `instruct` through a compatibility redirect.
        const current = entries.get(name);

        if (current === undefined) {
            // A repeat DELETE is 404, not a second success: the caller believed it
            // removed something. The wording says which kind of miss this is, so a
            // UI cannot confuse "never existed" with "already deleted".
            throw new HarnessRegistryError(
                404,
                deleted.has(name)
                    ? `Harness "${name}" has already been deleted.`
                    : `Unknown harness "${name}".`
            );
        }

        // THE HOST'S REQUIRED CARD. This is the one DELETEs a deployment refuses: its own
        // client creates sessions from this name, so removing it would leave the product
        // answering 404 to every create until a restart. Checked AFTER the unknown-name
        // 404 so a typo still reads as a typo.
        if (required.has(name)) {
            throw new HarnessRegistryError(
                409,
                `Harness "${name}" is required by this deployment and cannot be deleted.`
            );
        }

        entries.delete(name);

        // Only a built-in needs a tombstone, because only a built-in comes back on
        // the next start (the registry always seeds from ./presets.ts). A user
        // harness is durable-absent as soon as it is absent from `list()`, which is
        // what the saved document is written from.
        if (current.builtin) deleted.add(name);

        return current;
    };

    // Startup replay of durable deletions (restoreHarnessRegistry). Deliberately
    // total: an unknown or already-deleted name is a no-op rather than an error,
    // because a tombstone may name a built-in this build stopped shipping (a
    // re-shipped default must still come back deleted) and a restart has no request
    // to answer with a status.
    const restoreDeletedBuiltins = (names: readonly string[]): void => {
        for (const value of Array.isArray(names) ? names : []) {
            if (typeof value !== 'string') continue;

            const name = value.trim();

            if (name.length === 0) continue;

            // A required preset survives the durable document's tombstone (see
            // `HarnessRegistryOptions.requiredPresets`). Skipping BOTH the removal and the
            // tombstone record is what makes the next save drop the stale name.
            if (required.has(name)) continue;

            entries.delete(name);
            deleted.add(name);
        }
    };

    // T19: agent-layer operations, exposed through the registry so the dispatcher's commit
    // unit (`store.mutateRegistry`) covers them with the SAME snapshot/restore it already
    // uses for a harness create/patch/delete: `snapshot()` captures the overlay, and a
    // failed durable write restores it, so an agent edit is never half-applied.
    const patchAgent = (name: string, patch: AgentProfilePatch): AgentProfile =>
        agentState.patch(name, patch);

    const retireAgent = (name: string): string => agentState.retire(name);

    // A repeat DELETE of an already-retired profile is 404 (`Unknown agent`), which is what
    // `agentState.retire` already answers; a repeat DELETE of an unknown id is the same.

    const snapshot = (): HarnessRegistrySnapshot => ({
        entries: [...entries.entries()],
        deletedBuiltins: [...deleted],
        // A detached copy (the layer returns fresh records), so a later mutation cannot
        // write through the captured rollback value.
        agents: agentState.snapshot()
    });

    // Replace the whole mutable state with a captured one. Order is rebuilt from the
    // snapshot's entry list, so a rolled-back registry lists exactly what it listed
    // before the failed commit. Safe as a wholesale replace because a registry
    // mutation and its commit are one synchronous block in the dispatcher (the body
    // is read before the mutation), so no other request can have changed the map in
    // between; a preset object itself is never mutated in place, so an existing
    // session's captured preset is identical either way.
    const restore = (captured: HarnessRegistrySnapshot): void => {
        entries.clear();

        for (const [name, preset] of captured.entries) entries.set(name, preset);

        deleted.clear();

        // A rollback snapshot is derived from this registry, so it never holds a required
        // name in its tombstone list. The filter keeps that invariant even for a snapshot a
        // caller assembled by hand: restoring one can never re-tombstone a required card.
        for (const name of captured.deletedBuiltins) {
            if (!required.has(name)) deleted.add(name);
        }

        // T19: the overlay rolls back with the entries. Guarded, because a snapshot
        // captured by a caller built before the agent layer carries no `agents` field, and
        // wiping the overlay in that case would silently un-apply an operator's decisions.
        if (Array.isArray(captured.agents)) agentState.restoreSnapshot(captured.agents);
    };

    return {
        list: () => [...entries.values()],
        find,
        // T19: the EFFECTIVE profiles (catalogue + global overlay, retired ones removed).
        agents: () => agentState.profiles(),
        agentState: () => agentState,
        patchAgent,
        retireAgent,
        agentRecords: () => agentState.records(),
        deletedAgents: () => agentState.retired(),
        isAgentSelectable: (name: string) => agentState.isKnown(name),
        restoreAgentRecords: (records: readonly HarnessAgentRecord[]) => agentState.restore(records),
        create,
        update,
        remove,
        deletedBuiltins: () => [...deleted],
        restoreDeletedBuiltins,
        snapshot,
        restore,
        // The exact object every factory this registry build captured. Read-only by
        // convention: a mutation would change what a LATER build gets while the existing
        // closures keep their copy, which is the drift this accessor exists to prevent.
        creationDefaults: () => creation
    };
};
