// Wire descriptors for the harness catalogue and the agent registry.
//
// WHY THIS IS A SEPARATE MODULE
// -----------------------------
// Two consumers need the same projection:
//   - src/server/api.ts      — GET /harnesses, GET /agents, POST/PATCH responses;
//   - src/server/sessions.ts — the frozen `harnessDefinition` a session records at
//                          creation, so a UI can render the configuration it was
//                          built with even after the registry changes.
// Keeping one `describeHarness()` means the card a client sees before creating a
// session and the frozen definition inside that session can never disagree.
//
// `catalogue` is optional. It says WHICH environment-backed tools this host can
// actually run (search today). The session store does not own a catalogue, so
// the host injects a bound describer (src/server/start.ts, src/server/runtime.ts); a
// describer without one is honest about only the statically declared tools.
//
// Cross-references:
//   - ./types.ts          — HarnessPreset (the source of the fields)
//   - ./toolbox.ts        — coreToolNames / CORE_PRESET_TOOL_NAMES / SHARED_TOOL_NAMES
//   - ../src/agents       — AgentProfile (the trusted agent definitions)
//   - ../protocol  — HarnessDescriptor / AgentDescriptor (wire tuples)

import type { AgentProfile } from '../../engine/agents';
import type { AgentDescriptor, HarnessDescriptor } from '../protocol';
import type { HarnessPreset } from './types';
import { coreToolNames } from './toolbox';

// The only part of the runtime tool catalogue a descriptor reads: whether a name
// has an executable definition. Structural so this module never imports the
// catalogue factory (which imports the presets → a cycle).
export type DescriptorCatalogue = {
    tools: Readonly<Record<string, unknown>>;
};

// Project one agent profile onto the wire. Only metadata: the instruction and
// guidelines are trusted catalogue text, and they are exposed because the UI
// renders what an agent is told. No secrets exist in a profile.
export const describeAgent = (profile: AgentProfile): AgentDescriptor => ({
    name: profile.name,
    title: profile.title,
    description: profile.description,
    instruction: profile.instruction,
    guidelines: [...profile.guidelines]
});

export const describeAgents = (profiles: readonly AgentProfile[]): AgentDescriptor[] =>
    profiles.map(describeAgent);

// Project one harness onto the wire.
//
// `tools` is the declared list plus the environment-backed names
// (`environmentTools`, see types.ts) that this host can ACTUALLY run: a name is
// appended only when the runtime catalogue has an executable definition for it. A
// keyless host therefore advertises exactly what it can call and never claims a
// search tool that would answer `ok: false`.
//
// `coreTools` is the exact set this card's runs declare up front (R18): the four
// core package file tools, a configured search, the harness-owned
// toolRequest/toolCreate/task, and delegate when the rank map holds two or more
// distinct ranks (someone with a strictly-lower agent to hand work to). It is
// computed from the REGISTERED names, not a static "all core"
// list, so the scripted fixture (timeNow only) does not claim file tools and a keyless
// host does not claim search. A UI core dropdown can therefore trust it instead
// of hard-coding the harness-owned names.
//
// `agentModels` (R9) is emitted only when at least one agent has an override, so
// every existing card keeps its exact descriptor shape. It is the OVERRIDE map,
// not the effective one: an agent it omits uses `defaultModel` and then the
// session's model.
//
// `defaultModel` (T6) is the harness-wide inherited baseline. It is emitted only when
// SET, under the same non-empty omission rule as the maps below, so an unconfigured
// card keeps its pre-T6 descriptor shape. It is a baseline, not an effective map: an
// agent named by `agentModels` still runs its explicit override.
//
// `agentColors` (R2) follows the identical rule for the identical reason: the map of
// explicitly configured swatches, emitted only when the harness configures at least
// one. A member it omits has NO configured color, and the host applies its own
// derivation for that one — which is why this is the override map and never a
// "resolved palette".
export const describeHarness = (
    preset: HarnessPreset,
    catalogue?: DescriptorCatalogue
): HarnessDescriptor => {
    // The exact names this card registers: the declarative preset list plus every
    // environment-backed name THIS host can actually run. search and fetch are the
    // two entries there today (R9-R11), and each is added only when the runtime
    // catalogue carries an executable definition — a key for search, the `webfetch`
    // opt-in for fetch. Without that pairing a card could advertise (or omit) a
    // declaration its harness would not actually make.
    const registered = [
        ...preset.tools,
        ...(preset.environmentTools ?? []).filter(
            (name) => catalogue?.tools[name] !== undefined && !preset.tools.includes(name)
        )
    ];

    return {
        name: preset.name,
        title: preset.title,
        description: preset.description,
        requiresEndpoint: preset.requiresEndpoint,
        // The routing agent and the authority map, projected as declared. `agents`
        // order is authoritative for the entry default; ranks are keyed by agent id.
        entry: preset.entry,
        ranks: { ...preset.ranks },
        agents: [...preset.agents],
        tools: registered,
        coreTools: coreToolNames(preset.ranks, registered),
        ...(Object.keys(preset.agentModels ?? {}).length > 0
            ? { agentModels: { ...preset.agentModels } }
            : {}),
        // T6: the harness-wide default, present only when configured. The descriptor is the
        // frozen definition a session stores, so a restored session reads the value it was
        // created with rather than the live registry entry.
        ...(preset.defaultModel === undefined ? {} : { defaultModel: preset.defaultModel }),
        // T3: the instruction OVERRIDE map, emitted only when the harness actually
        // overrides something — exactly the `agentModels` rule, so a card that
        // changes nothing keeps its pre-T3 shape. It is the OVERRIDE map, not the
        // effective text: a member it omits runs the trusted `GET /agents`
        // instruction, and the UI pairs the two to show what an agent really runs.
        ...(Object.keys(preset.agentInstructions ?? {}).length > 0
            ? { agentInstructions: { ...preset.agentInstructions } }
            : {}),
        // R2: the per-agent COLOR map, emitted under the same non-empty rule as the two
        // maps above, so an uncolored card keeps its exact pre-R2 shape. It is the
        // explicit override map, not a resolved palette: a member it omits has no
        // configured color, and the host applies its own derivation for that one.
        ...(Object.keys(preset.agentColors ?? {}).length > 0
            ? { agentColors: { ...preset.agentColors } }
            : {}),
        // U6: the per-agent PRESET-HISTORY map, emitted under the same non-empty rule as the
        // three maps above — a definition that seeds nothing keeps its exact pre-U6 shape. The
        // outer rule has ONE exception, and it is the contract's `[]`: a member keyed with an
        // empty band is a NON-empty map ("this member seeds no history"), so that statement
        // survives the projection instead of collapsing into "unconfigured".
        //
        // The copy is turn-by-turn, not a one-level spread: `{ ...map }` still shares every turn
        // object with the shipped template constant (or the request body a registry entry was
        // created from), and a descriptor handed to a client could then be rewritten through a
        // reference nobody expects. Same discipline as ./harnesses/registry.ts `copyPrefixMap`.
        ...(Object.keys(preset.agentPrefixes ?? {}).length > 0
            ? {
                  agentPrefixes: Object.fromEntries(
                      Object.entries(preset.agentPrefixes ?? {}).map(([agent, turns]) => [
                          agent,
                          turns.map((turn) => ({ role: turn.role, content: turn.content }))
                      ])
                  )
              }
            : {}),
        builtin: preset.builtin,
        editable: preset.editable
    };
};
