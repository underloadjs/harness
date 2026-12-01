// T6: THE HARNESS-WIDE DEFAULT MODEL, over the canonical HTTP surface and a real restart.
//
// This file is the end-to-end half of ./harnesses/default-model.test.ts. It pins:
//   1. POST/PATCH /harnesses carry `default_model`; a blank/null create stores NO field and a
//      null/blank patch clears it;
//   2. the CARD read (list) and the identified definition read both expose the value when set;
//   3. a session freezes the default it was created with: a later harness PATCH moves only
//      FUTURE sessions, and the frozen definition read keeps stating the old value;
//   4. the roster's `model`/`inherited_model` pair resolves explicit `agent_models` first,
//      then the frozen default, then the session settings;
//   5. `PATCH .../agents/{id} {model:null}` restores exactly that inherited baseline,
//      including the per-agent creation-time override case;
//   6. an agent BOUND after creation inherits the frozen default too, and can be reset to it;
//   7. persistence keeps the registry entry, the frozen preset and the frozen descriptor in
//      agreement across `HarnessPersistence.load()`, and the reopened session runs the same
//      models.
//
// No network and no turns: construction never calls the transport.
//
// Cross-references:
//   - ./api.ts             - POST/PATCH /harnesses, null model reset
//   - ./api-reads.ts       - harnessCardOf / sessionDefinitionOf / sessionAgentRowsOf
//   - ./sessions.ts        - addSessionAgent fallback and the frozen preset
//   - ./persistence.ts     - readPresetRecord / readDescriptor round trip

import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHarnessRegistry } from './harnesses';
import type { RunnerSettings } from './harnesses/types';
import { HarnessPersistence, readHarnessDatabase } from './persistence';
import { createHarnessApi } from './api';
import type { HarnessApiRequest, HarnessApiResult } from './api';
import { SessionStore } from './sessions';

const ROOT = path.join(process.cwd(), 'Temp', 't6');
const MOUNT = '/v1/harness';

const SETTINGS: RunnerSettings = {
    baseURL: 'http://provider.test/v1',
    apiKey: 'server-secret',
    model: 'settings/model'
};

const API_DEFAULTS = { baseURL: SETTINGS.baseURL, model: SETTINGS.model, hasApiKey: true };

const call = (
    api: ReturnType<typeof createHarnessApi>,
    method: string,
    pathname: string,
    body: unknown = {}
): Promise<HarnessApiResult> =>
    api({ method, pathname, mount: MOUNT, readBody: async <T,>() => body as T } as HarnessApiRequest);

const jsonOf = (result: HarnessApiResult): { status: number; body: Record<string, any> } => {
    if (result.kind !== 'json') throw new Error(`Expected a JSON result, got ${result.kind}.`);

    return { status: result.status, body: result.body as Record<string, any> };
};

const tempRoot = (label: string): string => {
    const root = path.join(ROOT, `default-model-${label}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);

    fs.mkdirSync(root, { recursive: true });

    return root;
};

const openInMemory = () => {
    const registry = createHarnessRegistry();
    const store = new SessionStore(SETTINGS, registry);
    const api = createHarnessApi({ store, defaults: API_DEFAULTS, registry });

    return { api, store, registry };
};

const createHarness = async (
    api: ReturnType<typeof createHarnessApi>,
    name: string,
    body: Record<string, unknown> = {}
): Promise<Record<string, any>> => {
    const created = jsonOf(
        await call(api, 'POST', `${MOUNT}/harnesses`, {
            name,
            agents: ['general', 'instruct'],
            ...body
        })
    );

    expect(created.status).toBe(201);

    return created.body.harness;
};

const createSession = async (api: ReturnType<typeof createHarnessApi>, harness: string): Promise<string> => {
    const created = jsonOf(await call(api, 'POST', `${MOUNT}/sessions`, { harness }));

    expect(created.status).toBe(201);

    return created.body.session.id as string;
};

const rosterOf = async (
    api: ReturnType<typeof createHarnessApi>,
    sessionId: string
): Promise<Record<string, any>[]> => {
    const roster = jsonOf(await call(api, 'GET', `${MOUNT}/sessions/${sessionId}/agents`));

    expect(roster.status).toBe(200);

    return roster.body.agents as Record<string, any>[];
};

const rowOf = (roster: Record<string, any>[], agentId: string): Record<string, any> => {
    const row = roster.find((entry) => entry.agent_id === agentId);

    if (row === undefined) throw new Error(`roster did not contain "${agentId}"`);

    return row;
};

/** The two model fields this file pins, isolated from revision/instruction counters. */
const modelsOf = (row: Record<string, any>): { model: string; inherited_model: string } => ({
    model: row.model,
    inherited_model: row.inherited_model
});

describe('harness default_model — wire reads and frozen sessions', () => {
    it('creates, reads, patches, clears, and freezes the harness-wide baseline', async () => {
        const { api } = openInMemory();
        const created = await createHarness(api, 'defaulted', {
            default_model: 'shared/default',
            agent_models: { instruct: 'pinned/model' }
        });

        expect(created.default_model).toBe('shared/default');
        expect(created.agent_models).toEqual({ instruct: 'pinned/model' });

        // The list CARD and the identified definition both carry the value.
        const cards = jsonOf(await call(api, 'GET', `${MOUNT}/harnesses`));
        const card = (cards.body.items as Record<string, any>[]).find((entry) => entry.name === 'defaulted');

        expect(card?.default_model).toBe('shared/default');
        const shippedCard = (cards.body.items as Record<string, any>[]).find((entry) => entry.name === 'general');

        expect('default_model' in (shippedCard ?? {})).toBe(false);

        const definition = jsonOf(await call(api, 'GET', `${MOUNT}/harnesses/defaulted`));

        expect(definition.body.harness.default_model).toBe('shared/default');

        const sessionId = await createSession(api, 'defaulted');
        const session = jsonOf(await call(api, 'GET', `${MOUNT}/sessions/${sessionId}`));
        const frozen = jsonOf(await call(api, 'GET', `${MOUNT}/sessions/${sessionId}/definition`));

        expect(session.body.session.model).toBe('shared/default');
        expect(frozen.body.definition.default_model).toBe('shared/default');

        // Explicit per-agent override beats the default; the un-overridden member inherits it.
        expect(modelsOf(rowOf(await rosterOf(api, sessionId), 'general'))).toEqual({
            model: 'shared/default',
            inherited_model: 'shared/default'
        });
        expect(modelsOf(rowOf(await rosterOf(api, sessionId), 'instruct'))).toEqual({
            model: 'pinned/model',
            inherited_model: 'pinned/model'
        });

        // A later harness PATCH changes only FUTURE sessions.
        const patched = jsonOf(
            await call(api, 'PATCH', `${MOUNT}/harnesses/defaulted`, { default_model: 'next/model' })
        );

        expect(patched.status).toBe(200);
        expect(patched.body.harness.default_model).toBe('next/model');
        expect(modelsOf(rowOf(await rosterOf(api, sessionId), 'general'))).toEqual({
            model: 'shared/default',
            inherited_model: 'shared/default'
        });

        const frozenAfter = jsonOf(await call(api, 'GET', `${MOUNT}/sessions/${sessionId}/definition`));

        expect(frozenAfter.body.definition.default_model).toBe('shared/default');

        const futureId = await createSession(api, 'defaulted');

        expect(modelsOf(rowOf(await rosterOf(api, futureId), 'general'))).toEqual({
            model: 'next/model',
            inherited_model: 'next/model'
        });
        // The existing per-agent override is not migrated or cleared by the default change.
        expect(modelsOf(rowOf(await rosterOf(api, futureId), 'instruct'))).toEqual({
            model: 'pinned/model',
            inherited_model: 'pinned/model'
        });

        // Clearing the default removes the property and restores the settings fallback for a
        // session created afterwards; no empty string survives anywhere.
        const cleared = jsonOf(
            await call(api, 'PATCH', `${MOUNT}/harnesses/defaulted`, { default_model: null })
        );

        expect(cleared.status).toBe(200);
        expect('default_model' in cleared.body.harness).toBe(false);

        const afterClearId = await createSession(api, 'defaulted');

        expect(modelsOf(rowOf(await rosterOf(api, afterClearId), 'general'))).toEqual({
            model: 'settings/model',
            inherited_model: 'settings/model'
        });
    });

    it('treats a blank or null create value as no default and persists no field', async () => {
        const { api, registry } = openInMemory();
        const blank = await createHarness(api, 'blank-default', { default_model: '' });
        const nulled = await createHarness(api, 'null-default', { default_model: null });

        expect('default_model' in blank).toBe(false);
        expect('default_model' in nulled).toBe(false);

        const blankSession = await createSession(api, 'blank-default');

        expect(modelsOf(rowOf(await rosterOf(api, blankSession), 'general'))).toEqual({
            model: 'settings/model',
            inherited_model: 'settings/model'
        });
        expect('defaultModel' in (registry.find('blank-default') ?? {})).toBe(false);
        expect('defaultModel' in (registry.find('null-default') ?? {})).toBe(false);
    });

    it('resets one agent to its inherited baseline, including a creation-time override', async () => {
        const { api } = openInMemory();

        await createHarness(api, 'resettable', {
            default_model: 'shared/default',
            agent_models: { instruct: 'pinned/model' }
        });

        const sessionId = await createSession(api, 'resettable');

        // Un-overridden member: the frozen default is the reset target.
        const overridden = jsonOf(
            await call(api, 'PATCH', `${MOUNT}/sessions/${sessionId}/agents/general`, { model: 'local/model' })
        );

        expect(overridden.status).toBe(200);
        expect(modelsOf(overridden.body.agent)).toEqual({
            model: 'local/model',
            inherited_model: 'shared/default'
        });

        const reset = jsonOf(
            await call(api, 'PATCH', `${MOUNT}/sessions/${sessionId}/agents/general`, { model: null })
        );

        expect(reset.status).toBe(200);
        expect(modelsOf(reset.body.agent)).toEqual({
            model: 'shared/default',
            inherited_model: 'shared/default'
        });

        // Overridden member: the frozen creation-time map entry is the reset target.
        const pinnedOverride = jsonOf(
            await call(api, 'PATCH', `${MOUNT}/sessions/${sessionId}/agents/instruct`, { model: 'local/instruct' })
        );

        expect(modelsOf(pinnedOverride.body.agent)).toEqual({
            model: 'local/instruct',
            inherited_model: 'pinned/model'
        });

        const pinnedReset = jsonOf(
            await call(api, 'PATCH', `${MOUNT}/sessions/${sessionId}/agents/instruct`, { model: null })
        );

        expect(modelsOf(pinnedReset.body.agent)).toEqual({
            model: 'pinned/model',
            inherited_model: 'pinned/model'
        });
    });

    it('gives an agent bound after creation the frozen default, and resets it to that baseline', async () => {
        const { api } = openInMemory();

        await createHarness(api, 'bindable', { default_model: 'shared/default' });

        const sessionId = await createSession(api, 'bindable');
        const bound = jsonOf(
            await call(api, 'POST', `${MOUNT}/sessions/${sessionId}/agents`, {
                name: 'research',
                model: 'local/research'
            })
        );

        expect(bound.status).toBe(201);
        expect(modelsOf(bound.body.agent)).toEqual({
            model: 'local/research',
            inherited_model: 'shared/default'
        });

        const reset = jsonOf(
            await call(api, 'PATCH', `${MOUNT}/sessions/${sessionId}/agents/research`, { model: null })
        );

        expect(reset.status).toBe(200);
        expect(modelsOf(reset.body.agent)).toEqual({
            model: 'shared/default',
            inherited_model: 'shared/default'
        });

        // A binding with no model of its own already inherits the default.
        const secondId = await createSession(api, 'bindable');
        const inherited = jsonOf(
            await call(api, 'POST', `${MOUNT}/sessions/${secondId}/agents`, { name: 'research' })
        );

        expect(inherited.status).toBe(201);
        expect(modelsOf(inherited.body.agent)).toEqual({
            model: 'shared/default',
            inherited_model: 'shared/default'
        });
    });
});

describe('harness default_model — persistence across a restart', () => {
    it('keeps the registry entry, the frozen preset and the frozen descriptor in agreement', async () => {
        const root = tempRoot('restart');
        const persistence = new HarnessPersistence(root);
        const registry = createHarnessRegistry();
        const store = new SessionStore(SETTINGS, registry, undefined, { persistence });
        const api = createHarnessApi({ store, defaults: API_DEFAULTS, registry });

        await createHarness(api, 'persisted', {
            default_model: 'persisted/default',
            agent_models: { instruct: 'persisted/pinned' }
        });

        const sessionId = await createSession(api, 'persisted');

        await call(api, 'PATCH', `${MOUNT}/sessions/${sessionId}/agents/general`, { model: 'live/model' });

        const database = persistence.load();
        const registryRow = database?.registry.find((entry) => entry.name === 'persisted');
        const savedSession = database?.sessions.find((entry) => entry.id === sessionId);

        expect(registryRow?.defaultModel).toBe('persisted/default');
        expect(savedSession?.preset.defaultModel).toBe('persisted/default');
        expect(savedSession?.definition.defaultModel).toBe('persisted/default');
        // No empty-string default can appear in a persisted record.
        expect(registryRow?.defaultModel).not.toBe('');

        // An OLD document (the field absent everywhere) still loads unchanged: the loader
        // must not synthesize a default, and the rebuilt preset therefore keeps the
        // historical settings.model fallback.
        const legacyDocument = structuredClone(database);

        for (const row of legacyDocument?.registry ?? []) delete row.defaultModel;

        for (const session of legacyDocument?.sessions ?? []) {
            delete session.preset.defaultModel;
            delete session.definition.defaultModel;
        }

        const legacyLoaded = readHarnessDatabase(legacyDocument);
        const legacyRegistryRow = legacyLoaded.registry.find((entry) => entry.name === 'persisted');
        const legacySession = legacyLoaded.sessions.find((entry) => entry.id === sessionId);

        expect('defaultModel' in (legacyRegistryRow ?? {})).toBe(false);
        expect('defaultModel' in (legacySession?.preset ?? {})).toBe(false);
        expect('defaultModel' in (legacySession?.definition ?? {})).toBe(false);

        const restoreProblems: string[] = [];
        const nextRegistry = createHarnessRegistry();
        const nextStore = new SessionStore(SETTINGS, nextRegistry, undefined, {
            persistence,
            database: database ?? undefined,
            onRestoreError: (error) => restoreProblems.push(error.message)
        });
        const nextApi = createHarnessApi({ store: nextStore, defaults: API_DEFAULTS, registry: nextRegistry });

        expect(restoreProblems).toEqual([]);

        const reopenedDefinition = jsonOf(
            await call(nextApi, 'GET', `${MOUNT}/sessions/${sessionId}/definition`)
        );
        const reopenedRoster = await rosterOf(nextApi, sessionId);

        expect(reopenedDefinition.body.definition.default_model).toBe('persisted/default');
        expect(modelsOf(rowOf(reopenedRoster, 'general'))).toEqual({
            model: 'live/model',
            inherited_model: 'persisted/default'
        });
        expect(modelsOf(rowOf(reopenedRoster, 'instruct'))).toEqual({
            model: 'persisted/pinned',
            inherited_model: 'persisted/pinned'
        });
    });
});
