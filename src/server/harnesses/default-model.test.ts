// T6: THE HARNESS-WIDE DEFAULT MODEL, at the registry/factory/boot/persistence layers.
//
// What this file pins, in the order the construction path reaches it:
//   1. create/update/set/clear/unchanged: the scalar has three states on PATCH and the
//      blank/null spellings on create all mean "no default";
//   2. validation reuses the model-id safety rules but names `defaultModel` in the error;
//   3. an explicit `agentModels` entry beats the default, the default beats
//      `RunnerSettings.model`, and no default preserves the historical settings fallback;
//   4. a harness PATCH rebuilds only FUTURE factories - a factory captured earlier keeps the
//      old default, which is the frozen-session guarantee at this layer;
//   5. `presetToRecord`/`presetFromRecord` round-trip the value, and an OLD record with no key
//      rebuilds a preset with no key (and therefore the old settings fallback);
//   6. `describeHarness` emits the domain field only when set;
//   7. the boot compiler carries the default onto the compiled card, into its factory, and
//      into `harnessBootSignature` so two replicas cannot silently disagree.
//
// Cross-references:
//   - ./registry.ts       - normalizeDefaultModel, liveFactory, presetToRecord/FromRecord
//   - ./toolbox.ts        - agentsFromProfiles resolution order
//   - ./descriptor.ts     - HarnessDescriptor.defaultModel
//   - ./boot.ts           - HarnessBootPresetConfiguration.defaultModel + canonical signature

import { describe, expect, it } from 'vitest';
import { createHarnessRegistry, presetFromRecord, presetToRecord } from './registry';
import { describeHarness } from './descriptor';
import { harnessBootSignature, resolveHarnessBootConfiguration } from './boot';
import { laneBootPosture } from '../workers/capability';
import type { RunnerSettings } from './types';
import type { HarnessPresetRecord } from '../persistence';
import type { HarnessProgress } from '../../engine/harness';

const SETTINGS: RunnerSettings = {
    baseURL: 'http://provider.test/v1',
    apiKey: 'server-secret',
    model: 'settings/model'
};

const progress: HarnessProgress = async () => undefined;

// One map of the models the live brains actually run, which is the only honest way to assert
// the construction precedence: reading the preset maps back would only restate the input.
type BrainLike = { model: () => string };
const modelMapOf = (value: { agents: Record<string, BrainLike> }): Record<string, string> =>
    Object.fromEntries(Object.entries(value.agents).map(([name, brain]) => [name, brain.model()]));

const registryError = (run: () => unknown): { status: number; message: string } => {
    try {
        run();
    } catch (error) {
        const failure = error as { status?: number; message: string };
        return { status: failure.status ?? 0, message: failure.message };
    }

    throw new Error('expected the registry to throw');
};

describe('harness defaultModel — registry scalar', () => {
    it('sets the default on create and writes it to the durable record', () => {
        const registry = createHarnessRegistry();
        const preset = registry.create({
            name: 'defaulted',
            agents: ['general', 'instruct'],
            defaultModel: 'shared/default'
        });

        expect(preset.defaultModel).toBe('shared/default');
        expect(preset.agentModels).toEqual({});
        expect(presetToRecord(preset).defaultModel).toBe('shared/default');
    });

    it('treats an omitted, null, or blank create value as no default and stores no key', () => {
        const registry = createHarnessRegistry();

        for (const [name, value] of [
            ['omitted', undefined],
            ['nulled', null],
            ['blank', ''],
            ['spaced', '   ']
        ] as const) {
            const preset = registry.create({
                name,
                agents: ['general'],
                ...(value === undefined ? {} : { defaultModel: value })
            });
            const record = presetToRecord(preset);

            expect('defaultModel' in preset).toBe(false);
            expect('defaultModel' in record).toBe(false);
        }
    });

    it('keeps the default when a patch omits it, sets it, and clears it with null or blank', () => {
        const registry = createHarnessRegistry();
        const created = registry.create({
            name: 'edited',
            agents: ['general'],
            defaultModel: 'first/model'
        });

        // Omitted = unchanged, including a metadata-only patch that preserves the factory.
        const titled = registry.update('edited', { title: 'Edited' });
        expect(titled.defaultModel).toBe('first/model');

        const replaced = registry.update('edited', { defaultModel: 'second/model' });
        expect(replaced.defaultModel).toBe('second/model');

        const cleared = registry.update('edited', { defaultModel: null });
        expect('defaultModel' in cleared).toBe(false);

        // The blank spelling is the same clear, and it never persists an empty string.
        registry.update('edited', { defaultModel: 'third/model' });
        const clearedBlank = registry.update('edited', { defaultModel: '   ' });
        expect('defaultModel' in clearedBlank).toBe(false);
        expect('defaultModel' in presetToRecord(clearedBlank)).toBe(false);

        // Sanity: the created value was real before the edits.
        expect(created.defaultModel).toBe('first/model');
    });

    it('validates the id with field-appropriate errors', () => {
        const registry = createHarnessRegistry();

        expect(
            registryError(() =>
                registry.create({ name: 'bad-type', agents: ['general'], defaultModel: 42 as never })
            )
        ).toEqual({ status: 400, message: '`defaultModel` must be a model id string or null.' });

        expect(
            registryError(() =>
                registry.create({
                    name: 'bad-length',
                    agents: ['general'],
                    defaultModel: `model/${'x'.repeat(195)}`
                })
            )
        ).toEqual({
            status: 400,
            message: '`defaultModel` cannot exceed 200 characters.'
        });

        expect(
            registryError(() =>
                registry.create({
                    name: 'bad-control',
                    agents: ['general'],
                    defaultModel: 'model/\u0000hidden'
                })
            )
        ).toEqual({ status: 400, message: '`defaultModel` contains control characters.' });

        const created = registry.create({ name: 'edited-bad', agents: ['general'] });

        expect(created.defaultModel).toBeUndefined();
        expect(registryError(() => registry.update('edited-bad', { defaultModel: 7 as never }))).toEqual({
            status: 400,
            message: '`defaultModel` must be a model id string or null.'
        });
    });
});

describe('harness defaultModel — construction precedence', () => {
    it('uses explicit override, then the default, then settings.model', () => {
        const registry = createHarnessRegistry();
        const preset = registry.create({
            name: 'precedence',
            agents: ['general', 'instruct'],
            defaultModel: 'shared/default',
            agentModels: { instruct: 'pinned/override' }
        });

        // The entry agent has no override, so the harness default wins over settings.model.
        expect(modelMapOf(preset.create(SETTINGS, progress))).toEqual({
            general: 'shared/default',
            instruct: 'pinned/override'
        });

        // A completely different session/global model changes neither decision.
        expect(modelMapOf(preset.create({ ...SETTINGS, model: 'session/other' }, progress))).toEqual({
            general: 'shared/default',
            instruct: 'pinned/override'
        });
    });

    it('preserves the historical settings.model fallback when no default is configured', () => {
        const registry = createHarnessRegistry();
        const preset = registry.create({ name: 'no-default', agents: ['general', 'instruct'] });

        expect(modelMapOf(preset.create(SETTINGS, progress))).toEqual({
            general: 'settings/model',
            instruct: 'settings/model'
        });
    });

    it('freezes the factory a patch replaced: only future sessions see the new default', () => {
        const registry = createHarnessRegistry();
        const created = registry.create({
            name: 'frozen',
            agents: ['general'],
            defaultModel: 'old/model'
        });
        const capturedFactory = created.create;

        const updated = registry.update('frozen', { defaultModel: 'new/model' });

        expect(modelMapOf(capturedFactory(SETTINGS, progress))).toEqual({ general: 'old/model' });
        expect(modelMapOf(updated.create(SETTINGS, progress))).toEqual({ general: 'new/model' });
    });
});

describe('harness defaultModel — descriptor and durable round trips', () => {
    it('emits the primitive only when set', () => {
        const registry = createHarnessRegistry();
        const withDefault = registry.create({
            name: 'described',
            agents: ['general'],
            defaultModel: 'described/model'
        });
        const withoutDefault = registry.create({ name: 'undescribed', agents: ['general'] });

        expect(describeHarness(withDefault)).toMatchObject({ defaultModel: 'described/model' });
        expect('defaultModel' in describeHarness(withoutDefault)).toBe(false);
    });

    it('round-trips through presetToRecord and rebuilds the same brains', () => {
        const registry = createHarnessRegistry();
        const preset = registry.create({
            name: 'rebuilt',
            agents: ['general', 'instruct'],
            defaultModel: 'recorded/default',
            agentModels: { instruct: 'recorded/override' }
        });
        const record = presetToRecord(preset);
        const rebuilt = presetFromRecord(record);

        expect(rebuilt.defaultModel).toBe('recorded/default');
        expect(presetToRecord(rebuilt)).toEqual(record);
        expect(modelMapOf(rebuilt.create(SETTINGS, progress))).toEqual({
            general: 'recorded/default',
            instruct: 'recorded/override'
        });
    });

    it('loads an old record with no key unchanged and keeps the settings fallback', () => {
        const registry = createHarnessRegistry();
        const preset = registry.create({
            name: 'legacy-record',
            agents: ['general'],
            defaultModel: 'not/legacy'
        });
        const legacy: HarnessPresetRecord = { ...presetToRecord(preset) };

        delete legacy.defaultModel;

        const rebuilt = presetFromRecord(legacy);

        expect('defaultModel' in rebuilt).toBe(false);
        expect(modelMapOf(rebuilt.create(SETTINGS, progress))).toEqual({ general: 'settings/model' });
    });

    it('rebuilds a worker-lane replica with the same default as the canonical factory', () => {
        const registry = createHarnessRegistry();
        const preset = registry.create({
            name: 'lane-replica',
            agents: ['general', 'instruct'],
            defaultModel: 'lane/default',
            agentModels: { instruct: 'lane/pinned' }
        });
        const posture = laneBootPosture(preset);

        expect(posture.reasons).toEqual([]);
        // The worker builds `presetFromRecord(blueprint.record, undefined, presetRebuild.toolbox)`
        // (workers/lane-worker-loop.ts), so this call is the replica's exact reconstruction path.
        const rebuilt = presetFromRecord(
            presetToRecord(preset),
            undefined,
            posture.presetRebuild?.toolbox
        );

        expect(modelMapOf(rebuilt.create(SETTINGS, progress))).toEqual(
            modelMapOf(preset.create(SETTINGS, progress))
        );
        expect(modelMapOf(rebuilt.create(SETTINGS, progress))).toEqual({
            general: 'lane/default',
            instruct: 'lane/pinned'
        });
    });
});

describe('harness defaultModel — boot compiler and signature', () => {
    const bootOf = (defaultModel?: string) => ({
        presets: [
            {
                name: 'booted',
                agents: ['general'],
                ...(defaultModel === undefined ? {} : { defaultModel })
            }
        ]
    });

    it('carries the default onto the compiled card, its factory, and its record', () => {
        const resolved = resolveHarnessBootConfiguration(bootOf('boot/default'));
        const preset = resolved.presets[0];

        expect(preset.defaultModel).toBe('boot/default');
        expect(presetToRecord(preset).defaultModel).toBe('boot/default');
        expect(modelMapOf(preset.create(SETTINGS, progress))).toEqual({ general: 'boot/default' });
    });

    it('hashes a different default as a different boot configuration, and a blank as absent', () => {
        expect(harnessBootSignature(bootOf('one/model'))).not.toBe(harnessBootSignature(bootOf('two/model')));
        expect(harnessBootSignature(bootOf(''))).toBe(harnessBootSignature(bootOf()));
        // The registry TRIMS a create value, so the signature must trim too: whitespace-
        // padded and bare spellings are one executable configuration, not a cache conflict.
        expect(harnessBootSignature(bootOf('  one/model  '))).toBe(harnessBootSignature(bootOf('one/model')));
        expect(harnessBootSignature(bootOf('  one/model  '))).not.toBe(
            harnessBootSignature(bootOf('two/model'))
        );
    });
});
