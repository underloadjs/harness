// Tool lifecycle regressions (D4-D7).
//
// Contract pinned here:
//   - a function-body/toolCreate revision reloads with its installed
//     description/tags/parameters/visibility intact;
//   - a runtime legacy-source UPDATE treats metadata fields as optional
//     overrides, inheriting omitted values from the live definition, while
//     explicit overrides still win;
//   - a failed disk-backed reload is atomic: the old definition stays live;
//   - model-authored registrations cannot create or promote a name to `core`
//     through toolManage or toolRegistry, including core declared in module
//     metadata, while host registration, existing-core replacement, and
//     snapshot restore are untouched;
//   - an unknown nested `type` is rejected at creation/registration on every
//     route with the schema path, and supported type-list forms remain callable.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { agent, harness, tool } from './index';
import type { HarnessStream } from './index';

// Repo-root Temp/ keeps every probe out of the OS temp directory (AGENTS.md).
const TEMP_ROOT = fileURLToPath(new URL('../../../../../Temp/', import.meta.url));

const createdDirectories: string[] = [];

afterEach(() => {
    for (const directory of createdDirectories.splice(0)) {
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

const scratch = (): string => {
    fs.mkdirSync(TEMP_ROOT, { recursive: true });
    const directory = fs.mkdtempSync(path.join(TEMP_ROOT, 'harness-tool-lifecycle-'));
    createdDirectories.push(directory);
    return directory;
};

const stream: HarnessStream = async function* () {
    yield { type: 'text', delta: 'ok' };
    yield { type: 'done', stopReason: 'stop', toolCalls: [] };
};

const writer = () => agent({ model: 'test/model', stream });

const makeHarness = () => harness({ agents: { writer: writer() }, presets: false });

// The runtime-tools export shape, with optional metadata fields so a test can
// state exactly which declaration it is exercising.
const moduleText = (options: {
    name: string;
    description?: string;
    tags?: string[];
    parameters?: Record<string, unknown>;
    visibility?: 'core' | 'searchable';
    body?: string;
}): string => `
export const metadata = {
    name: ${JSON.stringify(options.name)},
    description: ${JSON.stringify(options.description ?? `${options.name} tool`)},
    tags: ${JSON.stringify(options.tags ?? ['test', 'lifecycle'])},
    ${options.parameters === undefined ? '' : `parameters: ${JSON.stringify(options.parameters)},`}
    ${options.visibility === undefined ? '' : `visibility: ${JSON.stringify(options.visibility)},`}
};

export const execute = async (context) => {
    ${options.body ?? "return 'ok';"}
};
`;

const schemaPathMessage =
    'parameters at $.properties.count.type declares unsupported JSON Schema type "not-a-real-type"; supported types are: null, boolean, object, array, number, integer, string.';

// A chain deeper than the runtime validator's own depth ceiling (24). The first
// unreachable node is at depth 25, which is `$` + 25 `.items` segments.
const deepSchema = (): Record<string, unknown> => {
    let schema: Record<string, unknown> = { type: 'string' };

    for (let level = 0; level < 30; level++) {
        schema = { type: 'array', items: schema };
    }

    return schema;
};

const deepSchemaPath = `at ${'$' + '.items'.repeat(25)} is nested deeper than the runtime validator can validate (maximum 24 levels).`;

describe('tool lifecycle metadata inheritance', () => {
    it('reloads a function-body revision with its installed metadata intact', async () => {
        const writerHandle = makeHarness();
        const parameters = {
            type: 'object',
            properties: { text: { type: 'string' } },
            required: ['text'],
            additionalProperties: false
        };

        await writerHandle.executeTool('toolCreate', {
            name: 'repeatReload',
            description: 'Repeat text.',
            tags: ['text', 'reload'],
            parameters,
            source: 'return args.repeat(2);'
        });

        const reloaded = await writerHandle.executeTool('toolManage', {
            operation: 'reload',
            name: 'repeatReload'
        });
        expect(reloaded).toMatchObject({
            name: 'repeatReload',
            operation: 'reload',
            reloaded: true,
            fromDisk: false,
            created: false,
            replaced: true
        });

        const details = (await writerHandle.executeTool('toolManage', {
            operation: 'details',
            name: 'repeatReload'
        })) as Record<string, unknown>;

        expect(details.description).toBe('Repeat text.');
        expect(details.tags).toEqual(['text', 'reload']);
        expect(details.parameters).toEqual(parameters);
        expect(details.visibility).toBe('searchable');
        expect(details.format).toBe('function-body');
        expect(await writerHandle.executeTool('repeatReload', { text: 'ab' })).toBe('abab');
    });

    it('lets moduleText metadata and schema win on reload instead of retaining installed overrides', async () => {
        const writerHandle = makeHarness();
        const installedParameters = {
            type: 'object',
            properties: { value: { type: 'string' } },
            required: ['value']
        };
        const moduleParameters = {
            type: 'object',
            properties: { value: { type: 'number' } },
            required: ['value']
        };

        await writerHandle.executeTool('toolRegistry', {
            name: 'moduleReload',
            description: 'Installed override.',
            tags: ['override'],
            parameters: installedParameters,
            moduleText: moduleText({
                name: 'moduleReload',
                description: 'Module description.',
                tags: ['module'],
                parameters: moduleParameters,
                body: "return 'v1:' + context.parameters;"
            })
        });

        const installed = (await writerHandle.executeTool('toolManage', {
            operation: 'details',
            name: 'moduleReload'
        })) as Record<string, unknown>;

        expect(installed.description).toBe('Installed override.');
        expect(installed.parameters).toEqual(installedParameters);

        await writerHandle.executeTool('toolManage', { operation: 'reload', name: 'moduleReload' });

        const details = (await writerHandle.executeTool('toolManage', {
            operation: 'details',
            name: 'moduleReload'
        })) as Record<string, unknown>;

        // The module's own metadata is authoritative on a module reload: installed
        // candidate overrides are not inherited.
        expect(details.description).toBe('Module description.');
        expect(details.tags).toEqual(['module']);
        expect(details.parameters).toEqual(moduleParameters);
        expect(details.visibility).toBe('searchable');
        expect(await writerHandle.executeTool('moduleReload', { value: 7 })).toBe('v1:7');
        await expect(writerHandle.executeTool('moduleReload', { value: 'x' })).rejects.toThrow(
            '$.value must be of type number.'
        );
    });

    it('reloads edited disk metadata and schema instead of retaining the installed values', async () => {
        const folder = scratch();
        const writerHandle = harness({
            agents: { writer: writer() },
            presets: false,
            toolFolders: [folder]
        });
        const file = path.join(folder, 'moduleReloadDisk.tool.ts');

        await writerHandle.executeTool('toolManage', {
            operation: 'create',
            path: 'moduleReloadDisk.tool.ts',
            moduleText: moduleText({
                name: 'moduleReloadDisk',
                description: 'Disk v1 description.',
                tags: ['disk', 'v1'],
                parameters: {
                    type: 'object',
                    properties: { value: { type: 'string' } },
                    required: ['value']
                },
                body: "return 'v1:' + context.parameters;"
            })
        });

        fs.writeFileSync(
            file,
            moduleText({
                name: 'moduleReloadDisk',
                description: 'Disk v2 description.',
                tags: ['disk', 'v2'],
                parameters: {
                    type: 'object',
                    properties: { value: { type: 'number' } },
                    required: ['value']
                },
                body: "return 'v2:' + context.parameters;"
            }),
            'utf8'
        );

        const reloaded = await writerHandle.executeTool('toolManage', {
            operation: 'reload',
            name: 'moduleReloadDisk'
        });
        expect(reloaded).toMatchObject({
            name: 'moduleReloadDisk',
            operation: 'reload',
            reloaded: true,
            fromDisk: true
        });

        const details = (await writerHandle.executeTool('toolManage', {
            operation: 'details',
            name: 'moduleReloadDisk'
        })) as Record<string, unknown>;

        expect(details.description).toBe('Disk v2 description.');
        expect(details.tags).toEqual(['disk', 'v2']);
        expect(details.parameters).toEqual({
            type: 'object',
            properties: { value: { type: 'number' } },
            required: ['value']
        });
        expect(await writerHandle.executeTool('moduleReloadDisk', { value: 7 })).toBe('v2:7');
        await expect(
            writerHandle.executeTool('moduleReloadDisk', { value: 'x' })
        ).rejects.toThrow('$.value must be of type number.');
    });

    it('treats omitted metadata as inherited on a legacy runtime update, while explicit overrides win', async () => {
        const writerHandle = makeHarness();
        const parameters = {
            type: 'object',
            properties: { text: { type: 'string' } },
            required: ['text'],
            additionalProperties: false
        };

        writerHandle.createTool({
            name: 'legacyUpdate',
            description: 'Original description.',
            tags: ['text', 'original'],
            parameters,
            source: 'return args;'
        });

        const inherited = await writerHandle.executeTool('toolManage', {
            operation: 'update',
            name: 'legacyUpdate',
            persist: 'runtime',
            source: "return args + '!';"
        });
        expect(inherited).toMatchObject({
            name: 'legacyUpdate',
            operation: 'update',
            persisted: false,
            replaced: true
        });

        const afterInheritance = (await writerHandle.executeTool('toolManage', {
            operation: 'details',
            name: 'legacyUpdate'
        })) as Record<string, unknown>;

        expect(afterInheritance.description).toBe('Original description.');
        expect(afterInheritance.tags).toEqual(['text', 'original']);
        expect(afterInheritance.parameters).toEqual(parameters);
        expect(afterInheritance.visibility).toBe('searchable');
        expect(await writerHandle.executeTool('legacyUpdate', { text: 'hi' })).toBe('hi!');

        const overrideParameters = {
            type: 'object',
            properties: { text: { type: 'string' } },
            required: ['text']
        };

        await writerHandle.executeTool('toolManage', {
            operation: 'update',
            name: 'legacyUpdate',
            persist: 'runtime',
            source: 'return args.toUpperCase();',
            description: 'Shout text.',
            tags: ['text', 'shout'],
            parameters: overrideParameters
        });

        const afterOverride = (await writerHandle.executeTool('toolManage', {
            operation: 'details',
            name: 'legacyUpdate'
        })) as Record<string, unknown>;

        expect(afterOverride.description).toBe('Shout text.');
        expect(afterOverride.tags).toEqual(['text', 'shout']);
        expect(afterOverride.parameters).toEqual(overrideParameters);
        expect(afterOverride.visibility).toBe('searchable');
        expect(await writerHandle.executeTool('legacyUpdate', { text: 'hi' })).toBe('HI');
    });

    it('preserves core visibility on a legacy runtime update of an existing core tool', async () => {
        const writerHandle = makeHarness();

        await writerHandle.registerTool({
            definition: tool({
                name: 'legacyCore',
                description: 'Core tool.',
                tags: ['core'],
                visibility: 'core',
                parameters: {
                    type: 'object',
                    properties: { text: { type: 'string' } },
                    required: ['text']
                },
                execute: () => 'old'
            })
        });

        await writerHandle.executeTool('toolManage', {
            operation: 'update',
            name: 'legacyCore',
            persist: 'runtime',
            source: "return 'new:' + args;"
        });

        const details = (await writerHandle.executeTool('toolManage', {
            operation: 'details',
            name: 'legacyCore'
        })) as Record<string, unknown>;

        expect(details.visibility).toBe('core');
        expect(await writerHandle.executeTool('legacyCore', { text: 'x' })).toBe('new:x');
    });

    it('keeps module metadata authoritative on a module-form runtime update', async () => {
        const writerHandle = makeHarness();

        await writerHandle.executeTool('toolRegistry', {
            name: 'moduleUpdate',
            moduleText: moduleText({
                name: 'moduleUpdate',
                description: 'First description.',
                tags: ['first'],
                body: "return 'v1';"
            })
        });

        await writerHandle.executeTool('toolManage', {
            operation: 'update',
            name: 'moduleUpdate',
            persist: 'runtime',
            moduleText: moduleText({
                name: 'moduleUpdate',
                description: 'Second description.',
                tags: ['second'],
                body: "return 'v2';"
            })
        });

        const details = (await writerHandle.executeTool('toolManage', {
            operation: 'details',
            name: 'moduleUpdate'
        })) as Record<string, unknown>;

        // The module's own metadata is authoritative for an update: no value is
        // inherited from the previously installed definition, unlike the legacy
        // function-body form above.
        expect(details.description).toBe('Second description.');
        expect(details.tags).toEqual(['second']);
        expect(await writerHandle.executeTool('moduleUpdate', {})).toBe('v2');
    });

    it('leaves the old definition live when a disk-backed reload fails to rebuild', async () => {
        const folder = scratch();
        const writerHandle = harness({
            agents: { writer: writer() },
            presets: false,
            toolFolders: [folder]
        });

        await writerHandle.executeTool('toolManage', {
            operation: 'create',
            path: 'atomic.tool.ts',
            moduleText: moduleText({ name: 'atomic', body: "return 'disk-v1';" })
        });

        const before = writerHandle.tools.atomic;
        fs.writeFileSync(path.join(folder, 'atomic.tool.ts'), 'export const execute = ;', 'utf8');

        await expect(
            writerHandle.executeTool('toolManage', { operation: 'reload', name: 'atomic' })
        ).rejects.toThrow(/could not be transpiled/);

        expect(writerHandle.tools.atomic).toBe(before);
        expect(await writerHandle.executeTool('atomic', {})).toBe('disk-v1');
    });
});

describe('model-authored visibility policy', () => {
    it('refuses a new core tool through toolManage, whether from the argument or module metadata', async () => {
        const writerHandle = makeHarness();

        await expect(
            writerHandle.executeTool('toolManage', {
                operation: 'create',
                name: 'badCoreArgument',
                persist: 'runtime',
                moduleText: moduleText({ name: 'badCoreArgument' }),
                visibility: 'core'
            })
        ).rejects.toThrow(/cannot be made core by a model-facing registration/);

        await expect(
            writerHandle.executeTool('toolManage', {
                operation: 'create',
                name: 'badCoreMetadata',
                persist: 'runtime',
                moduleText: moduleText({ name: 'badCoreMetadata', visibility: 'core' })
            })
        ).rejects.toThrow(/cannot be made core by a model-facing registration/);

        expect(writerHandle.tools.badCoreArgument).toBeUndefined();
        expect(writerHandle.tools.badCoreMetadata).toBeUndefined();
    });

    it('refuses a new core tool through toolRegistry, whether from the argument or module metadata', async () => {
        const writerHandle = makeHarness();

        await expect(
            writerHandle.executeTool('toolRegistry', {
                name: 'badRegistryArgument',
                moduleText: moduleText({ name: 'badRegistryArgument' }),
                visibility: 'core'
            })
        ).rejects.toThrow(/cannot be made core by a model-facing registration/);

        await expect(
            writerHandle.executeTool('toolRegistry', {
                name: 'badRegistryMetadata',
                moduleText: moduleText({ name: 'badRegistryMetadata', visibility: 'core' })
            })
        ).rejects.toThrow(/cannot be made core by a model-facing registration/);

        expect(writerHandle.tools.badRegistryArgument).toBeUndefined();
        expect(writerHandle.tools.badRegistryMetadata).toBeUndefined();
    });

    it('refuses a module reload that would promote an existing searchable tool to core', async () => {
        const folder = scratch();
        const writerHandle = harness({
            agents: { writer: writer() },
            presets: false,
            toolFolders: [folder]
        });
        const file = path.join(folder, 'promotionReload.tool.ts');

        await writerHandle.executeTool('toolManage', {
            operation: 'create',
            path: 'promotionReload.tool.ts',
            moduleText: moduleText({
                name: 'promotionReload',
                visibility: 'searchable',
                body: "return 'searchable-v1';"
            })
        });

        const before = writerHandle.tools.promotionReload;
        fs.writeFileSync(
            file,
            moduleText({
                name: 'promotionReload',
                visibility: 'core',
                body: "return 'core-v2';"
            }),
            'utf8'
        );

        await expect(
            writerHandle.executeTool('toolManage', {
                operation: 'reload',
                name: 'promotionReload'
            })
        ).rejects.toThrow(/cannot be made core by a model-facing registration/);

        expect(writerHandle.tools.promotionReload).toBe(before);
        expect(writerHandle.tools.promotionReload.visibility).toBe('searchable');
        expect(await writerHandle.executeTool('promotionReload', {})).toBe('searchable-v1');
    });

    it('does not let a model-authored update promote an existing searchable tool to core', async () => {
        const writerHandle = makeHarness();

        await writerHandle.executeTool('toolRegistry', {
            name: 'promotionTarget',
            moduleText: moduleText({ name: 'promotionTarget', body: "return 'searchable';" })
        });

        await expect(
            writerHandle.executeTool('toolRegistry', {
                name: 'promotionTarget',
                moduleText: moduleText({
                    name: 'promotionTarget',
                    visibility: 'core',
                    body: "return 'core';"
                })
            })
        ).rejects.toThrow(/cannot be made core by a model-facing registration/);

        expect(writerHandle.tools.promotionTarget.visibility).toBe('searchable');
        expect(await writerHandle.executeTool('promotionTarget', {})).toBe('searchable');
    });

    it('keeps existing-core replacement, trusted host registration, and restore working', async () => {
        const writerHandle = makeHarness();

        // A model-facing replacement of an EXISTING core tool is supported.
        const replaced = await writerHandle.executeTool('toolRegistry', {
            name: 'tasks',
            moduleText: moduleText({
                name: 'tasks',
                visibility: 'core',
                body: "return 'tasks-replaced';"
            })
        });
        expect(replaced).toMatchObject({ name: 'tasks', created: false, replaced: true });
        expect(writerHandle.tools.tasks.visibility).toBe('core');
        expect(await writerHandle.executeTool('tasks', {})).toBe('tasks-replaced');

        // A trusted host registration is unmarked and may create a new core name.
        const hostCore = writerHandle.createTool({
            name: 'hostCore',
            description: 'Host core tool.',
            tags: ['core'],
            visibility: 'core',
            moduleText: moduleText({ name: 'hostCore', visibility: 'core' })
        });
        expect(hostCore.visibility).toBe('core');

        // Snapshot restore replays the created record without the model marker.
        const snapshot = writerHandle.snapshot();
        const restored = makeHarness();
        restored.restore(snapshot);

        expect(restored.tools.hostCore.visibility).toBe('core');
        expect(await restored.executeTool('hostCore', {})).toBe('ok');
    });
});

describe('schema-definition validation at registration', () => {
    it('rejects an unknown nested type on every route with the schema path', async () => {
        const writerHandle = makeHarness();
        const badSchema = {
            type: 'object',
            properties: { count: { type: 'not-a-real-type' } }
        };

        await expect(
            writerHandle.registerTool({
                name: 'moduleBadSchema',
                moduleText: moduleText({ name: 'moduleBadSchema', parameters: badSchema })
            })
        ).rejects.toThrow(`Tool "moduleBadSchema" ${schemaPathMessage}`);

        await expect(
            writerHandle.registerTool({
                name: 'definitionBadSchema',
                definition: tool({
                    name: 'definitionBadSchema',
                    description: 'Bad definition.',
                    tags: ['bad'],
                    parameters: badSchema,
                    execute: () => 'never'
                })
            })
        ).rejects.toThrow(`Tool "definitionBadSchema" ${schemaPathMessage}`);

        expect(() =>
            writerHandle.createTool({
                name: 'createdBadSchema',
                description: 'Bad creation.',
                tags: ['bad'],
                parameters: badSchema,
                source: 'return 1;'
            })
        ).toThrow(`Tool "createdBadSchema" ${schemaPathMessage}`);

        await expect(
            writerHandle.executeTool('toolCreate', {
                name: 'modelBadSchema',
                description: 'Bad model creation.',
                tags: ['bad'],
                parameters: badSchema,
                source: 'return 1;'
            })
        ).rejects.toThrow(`Tool "modelBadSchema" ${schemaPathMessage}`);

        expect(writerHandle.tools.moduleBadSchema).toBeUndefined();
        expect(writerHandle.tools.definitionBadSchema).toBeUndefined();
        expect(writerHandle.tools.createdBadSchema).toBeUndefined();
        expect(writerHandle.tools.modelBadSchema).toBeUndefined();
    });

    it('rejects recognized always-uncallable declarations through registration with their paths', async () => {
        const writerHandle = makeHarness();

        await expect(
            writerHandle.registerTool({
                name: 'enumBadSchema',
                moduleText: moduleText({
                    name: 'enumBadSchema',
                    parameters: {
                        type: 'object',
                        properties: { choice: { enum: [] } }
                    }
                })
            })
        ).rejects.toThrow(
            'Tool "enumBadSchema" parameters at $.properties.choice.enum must contain at least one allowed value; an empty enum rejects every value.'
        );

        await expect(
            writerHandle.registerTool({
                name: 'oneOfBadDefinition',
                definition: tool({
                    name: 'oneOfBadDefinition',
                    description: 'Empty oneOf.',
                    tags: ['bad'],
                    parameters: { oneOf: [] },
                    execute: () => 'never'
                })
            })
        ).rejects.toThrow(
            'Tool "oneOfBadDefinition" parameters at $.oneOf must contain at least one alternative; an empty oneOf matches no value.'
        );

        await expect(
            writerHandle.registerTool({
                name: 'requiredBadSchema',
                moduleText: moduleText({
                    name: 'requiredBadSchema',
                    parameters: {
                        type: 'object',
                        properties: { present: { type: 'string' } },
                        required: ['missing'],
                        additionalProperties: false
                    }
                })
            })
        ).rejects.toThrow(
            'Tool "requiredBadSchema" parameters at $.required names "missing", which is not declared in $.properties while additionalProperties is false; every call is rejected.'
        );

        expect(writerHandle.tools.enumBadSchema).toBeUndefined();
        expect(writerHandle.tools.oneOfBadDefinition).toBeUndefined();
        expect(writerHandle.tools.requiredBadSchema).toBeUndefined();
    });

    it('rejects schemas beyond the runtime validator depth through module and host registration', async () => {
        const writerHandle = makeHarness();

        await expect(
            writerHandle.registerTool({
                name: 'deepBadModule',
                moduleText: moduleText({ name: 'deepBadModule', parameters: deepSchema() })
            })
        ).rejects.toThrow(`Tool "deepBadModule" parameters ${deepSchemaPath}`);

        await expect(
            writerHandle.registerTool({
                name: 'deepBadDefinition',
                definition: tool({
                    name: 'deepBadDefinition',
                    description: 'Deep definition.',
                    tags: ['bad'],
                    parameters: deepSchema(),
                    execute: () => 'never'
                })
            })
        ).rejects.toThrow(`Tool "deepBadDefinition" parameters ${deepSchemaPath}`);

        expect(writerHandle.tools.deepBadModule).toBeUndefined();
        expect(writerHandle.tools.deepBadDefinition).toBeUndefined();
    });

    it('keeps a supported type-list schema callable through registration', async () => {
        const writerHandle = makeHarness();

        await writerHandle.registerTool({
            name: 'unionSchema',
            moduleText: moduleText({
                name: 'unionSchema',
                parameters: {
                    type: 'object',
                    properties: { value: { type: ['string', 'null'] } },
                    required: ['value']
                },
                body: "return context.parameters === null ? 'null' : context.parameters;"
            })
        });

        expect(await writerHandle.executeTool('unionSchema', { value: 'x' })).toBe('x');
        expect(await writerHandle.executeTool('unionSchema', { value: null })).toBe('null');
    });
});
