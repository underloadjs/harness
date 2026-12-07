// T1 — a HOST plugin's session-scoped setting survives a restart.
//
// THE BUG THIS PINS: `SessionStore.restoreSession` built its per-session plugin settings
// store without `this.pluginDescriptors`, so the store fell back to the generated built-in
// manifest. A deployment plugin (chat-preload is the first one) was then "unknown" at
// restore, and its durable override — the selected source conversation — was silently
// DROPPED even though the session shard still carried it. Creation was always correct
// (`copyPluginSettingsStore` shares the parent's catalogue); only restore was missing the
// catalogue.
//
// The fixture is deliberately generic: a string-setting host plugin on a scripted preset,
// with the same `report.plugins` / `report.pluginSettings` forwarding a real deployment uses.
// No provider call, no socket.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { agent, harness } from '@underload/harness';
import type { HarnessPlugin, HarnessStreamEvent } from '@underload/harness';
import { createHarnessRegistry, createHarnessRuntime } from '@underload/harness/server';
import type { HarnessPreset, RunnerSettings } from '@underload/harness/server';

const PACKAGE_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const REPO_ROOT = path.resolve(PACKAGE_ROOT, '../../..');
const SCRATCH_ROOT = path.join(REPO_ROOT, 'Temp', 'T1-session-plugin-restore');

fs.mkdirSync(SCRATCH_ROOT, { recursive: true });

const roots: string[] = [];

const tempRoot = (): string => {
    const root = fs.mkdtempSync(path.join(SCRATCH_ROOT, 'restore-'));

    roots.push(root);

    return root;
};

afterEach(() => {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const SETTINGS: RunnerSettings = {
    baseURL: 'http://scripted.invalid/v1',
    apiKey: 'scripted-key',
    model: 'scripted/model'
};

const DEFAULTS = { baseURL: SETTINGS.baseURL, model: SETTINGS.model, hasApiKey: true };

const HOST_PLUGIN = 'restore-probe';

const restorePlugin: HarnessPlugin = {
    name: HOST_PLUGIN,
    metadata: {
        name: HOST_PLUGIN,
        title: 'Restore probe',
        settings: [
            {
                key: 'source',
                label: 'Source',
                type: 'string',
                default: '',
                description: 'A host plugin string setting that must survive a restart.'
            }
        ]
    }
};

const scriptedChatPreset = (): HarnessPreset => ({
    name: 'restore-probe-chat',
    title: 'Restore probe chat',
    description: 'Scripted preset that forwards the deployment plugin set and settings provider.',
    requiresEndpoint: false,
    entry: 'instruct',
    ranks: { instruct: 'A' },
    agents: ['instruct'],
    tools: [],
    builtin: true,
    editable: true,
    create: (settings, progress, report) =>
        harness({
            agents: {
                instruct: agent({
                    model: settings.model,
                    instruction: 'Restore probe instructions.',
                    stream: async function* (): AsyncGenerator<HarnessStreamEvent> {
                        yield { type: 'done', stopReason: 'stop', toolCalls: [] };
                    }
                })
            },
            entry: 'instruct',
            ranks: { instruct: 'A' },
            presets: false,
            ...(report?.pluginSettings === undefined ? {} : { pluginSettings: report.pluginSettings }),
            // The same authoritative-list rule the shipped toolbox factory applies.
            ...(report?.plugins === undefined ? {} : { builtinPlugins: [], plugins: report.plugins }),
            report: { progress }
        })
});

const runtimeOf = (root: string) =>
    createHarnessRuntime({
        root,
        settings: SETTINGS,
        defaults: DEFAULTS,
        registry: createHarnessRegistry([scriptedChatPreset()]),
        harness: { plugins: [restorePlugin] },
        loadEnvironment: false
    });

describe('session plugin settings — restore', () => {
    it('restores a HOST plugin override that the boot catalogue declares', async () => {
        const root = tempRoot();
        const first = runtimeOf(root);
        const created = await first.store.create('restore-probe-chat');
        const sessionId = created.id;

        // The write edge validates against the boot-derived descriptor and commits durably.
        const values = await first.store.updateSessionPluginSettings(sessionId, HOST_PLUGIN, {
            source: 'source-conversation-1'
        });

        expect(values).toEqual({ source: 'source-conversation-1' });
        expect(first.store.peekSession(sessionId)?.plugins.get(HOST_PLUGIN, 'source')).toBe(
            'source-conversation-1'
        );

        first.store.dispose();

        const second = runtimeOf(root);
        const restored = second.store.peekSession(sessionId);

        // THE REGRESSION: without `descriptors: this.pluginDescriptors` in restoreSession this
        // was `undefined` (the built-in manifest does not know the host plugin).
        expect(restored).toBeDefined();
        expect(restored?.plugins.get(HOST_PLUGIN, 'source')).toBe('source-conversation-1');
        expect(restored?.plugins.values(HOST_PLUGIN)).toEqual({
            source: 'source-conversation-1'
        });
    });

    it('drops a host override the CURRENT boot catalogue no longer declares (tolerance stays)', async () => {
        const root = tempRoot();
        const first = runtimeOf(root);
        const created = await first.store.create('restore-probe-chat');

        await first.store.updateSessionPluginSettings(created.id, HOST_PLUGIN, { source: 'stale' });
        first.store.dispose();

        // A later build without the plugin: the value is not an error, it is simply unknown.
        const second = createHarnessRuntime({
            root,
            settings: SETTINGS,
            defaults: DEFAULTS,
            registry: createHarnessRegistry([scriptedChatPreset()]),
            harness: { plugins: [] },
            loadEnvironment: false
        });
        const restored = second.store.peekSession(created.id);

        expect(restored).toBeDefined();
        expect(restored?.plugins.metadata(HOST_PLUGIN)).toBeUndefined();
        expect(restored?.plugins.get(HOST_PLUGIN, 'source')).toBeUndefined();
    });
});
