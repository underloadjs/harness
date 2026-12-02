// D8 (2026-12-02) — the CLI must not register the owner-question tool.
//
// THE DEFECT: `cli/index.ts` used to install an `interaction.actionRequest` handler that
// always threw for root calls. Registration is PRESENCE-ALONE
// (../../engine/harness.ts:2128-2130), so the CLI advertised the searchable
// `actionRequest` tool on every run and burned a turn learning it cannot work.
//
// THE RULE under test (`./harness.ts` `createCliHarness`, the ONE builder both CLI modes
// use): no interaction configuration, so the tool is absent from the registry.
//
// THE CONTROL is deliberate and is the same preset: interaction presence STILL registers
// the tool (that is the server's posture, ../../engine/harness.ts:2116-2132). If the
// registration gate ever changes to "a handler that throws is as good as none", these two
// assertions disagree and the CLI fix must be revisited rather than silently passing.
//
// Run: yarn vitest run src/server/cli/harness.test.ts   (cwd packages/underload/harness)

import { describe, expect, it } from 'vitest';
import type { Harness } from '../../engine/harness';
import { findPreset } from '../harnesses';
import type { HarnessPreset, RunnerSettings } from '../harnesses/types';
import { createCliHarness } from './harness';

const SETTINGS: RunnerSettings = {
    baseURL: 'http://provider.test/v1',
    apiKey: 'unused',
    model: 'test/model'
};

const general = (): HarnessPreset => {
    const preset = findPreset('general');

    if (preset === undefined) throw new Error('the shipped catalogue must offer the general preset');

    return preset;
};

const toolNames = (harness: Harness): string[] => Object.keys(harness.tools).sort();

describe('D8 — the CLI harness registers no actionRequest', () => {
    it('builds the general preset with no owner-question tool and no handler', () => {
        const cli = createCliHarness(general(), SETTINGS, () => undefined);

        // ABSENT, not merely unlisted: the tool is never registered, so the model cannot
        // call it and no turn is spent discovering the refusal.
        expect(cli.tools.actionRequest).toBeUndefined();

        // The rest of the shared toolbox is intact — the omission is targeted, not a
        // consequence of an empty registry. `timeNow` is a deterministic core row.
        expect(toolNames(cli)).toContain('timeNow');
    });

    it('still registers actionRequest when the same preset is built with an interaction (server posture)', () => {
        const server = general().create(SETTINGS, () => undefined, {
            interaction: { actionRequest: async () => ({ kind: 'custom', text: 'answered' }) }
        });

        // The presence gate works exactly as the CLI relies on: with a handler the tool is
        // searchable; without it (the assertion above) it does not exist.
        expect(server.tools.actionRequest?.visibility).toBe('searchable');
        expect(server.tools.actionRequest?.name).toBe('actionRequest');
    });
});
