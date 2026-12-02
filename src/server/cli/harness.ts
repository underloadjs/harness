// D8 (2026-12-02) — the CLI builds its harness WITHOUT an owner interaction.
//
// WHY THIS MODULE: `./index.ts` executes `main()` at import time (it IS the process), so
// a test cannot import it to see how a run is built — the same reason `./options.ts` and
// `./serve.ts` exist. Both CLI run modes (the interactive REPL and the one-shot prompt)
// go through this one function, so the product rule below is pinned against the exact
// call the process makes.
//
// THE DEFECT THIS CLOSES: the CLI used to install an `interaction.actionRequest` handler
// that always threw ("The CLI has no owner UI to answer an actionRequest"). Tool
// registration is PRESENCE-ALONE (`../../engine/harness.ts:2128-2130`
// `case 'interaction': return interaction !== undefined`), and the descriptor is
// `searchable` (`:2116-2132`), so every root CLI run advertised an unanswerable tool and
// burned a turn learning it cannot work. Omitting the interaction configuration removes
// the tool from the registry outright instead of answering every call with a refusal.
//
// THE CONSEQUENCE, stated rather than hidden: `actionRequest` is ONE tool for both owner
// paths, and there is no root-only registration switch today. A harness with no
// interaction therefore also loses the CLI child/fork auto-answer leg — a child that asks
// is refused by `launchActionRequest`'s missing-handler guard
// (`../../engine/harness.ts:14871-14878`). That is the honest CLI posture: no owner UI means
// no owner questions, at any rank. Adding a root-only capability flag is a runtime
// change, not a CLI one.
//
// Cross-references:
//   - ./index.ts                       two call sites (interactive, oneShot)
//   - ../harnesses/toolbox.ts:1139     `interaction` forwarded into the build
//   - ../harnesses/types.ts:170-179    `HarnessPresetReport.interaction`
//   - ../actions.test.ts:186-191       the no-interaction → no-`actionRequest` pin
//   - ../../engine/harness.ts:2128     the registration gate this relies on
import type { Harness } from '../../engine/harness';
import type { HarnessPreset, RunnerSettings } from '../harnesses/types';
import type { Renderer } from './render';

// One call, no report: the CLI supplies no owner interaction, no state-change observer
// and no plugin-settings provider. Keeping the third argument absent (rather than an
// empty object) is deliberate — the presence of `interaction` is the registration switch
// (see the header), so an empty report would be harmless today only by luck.
export const createCliHarness = (preset: HarnessPreset, settings: RunnerSettings, progress: Renderer): Harness =>
    preset.create(settings, progress);
