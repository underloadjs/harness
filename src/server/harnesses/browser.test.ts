// The browser row of the direct-call catalogue (2026-11-28 screenshot spec §9).
//
// WHAT THIS SUITE OWNS
// --------------------
// Three facts, all of them about the SERVER's advertisement rather than the render:
//   1. the row is ALWAYS listed, in both opt-in states, and the two `unconfigured` hints
//      carry the two different fixes (./browser.ts explains why `ToolAvailability` has no
//      'disabled' arm);
//   2. the row is DEFAULT-OFF — the deliberate divergence from `fetch`, whose default is
//      enabled — so an unconfigured host lists `screenshot` and cannot call it;
//   3. the toolbox posture and the live factory agree about the row: `browser: true`
//      projects `screenshot` into `environmentTools` AND registers a searchable tool, and
//      `sharedToolbox: true` alone projects NEITHER (the `?? shared` fallback the web pair
//      uses is not this row's rule);
//   4. the third posture — opted in but `playwright` unresolvable — reports `unconfigured`
//      with the INSTALL hint and advertises NO callable `tool`, while the row stays listed
//      (spec §5's dishonest-row rule, and the arm that needs the probe seam below because
//      this host cannot fail the resolve on its own).
//
// The probe is part of the contract, so it is pinned rather than stubbed: this repo DOES
// ship Playwright (`playwright` is a dev dependency plus an optional peer, and the
// Chromium build lives in the Playwright cache), so an enabled row must read `available`
// here. That is the assertion the spec's dishonest-row rule turns on: an `available` state
// with no installed engine would advertise a capability the host cannot run.
//
// THE SEAM (2026-11-29). That same host fact makes ONE arm unreachable naturally: with
// Playwright installed, the probe cannot answer false, so spec §5's posture — "opted in but
// `playwright` cannot be resolved → the row reports `unconfigured` instead of advertising a
// callable capability" — had no test. `isPlaywrightInstalled` therefore lives in
// ./playwright-probe.ts, which is what `vi.mock` below targets (./browser.ts re-exports the
// symbol unchanged, and `browserAvailabilityFor` calls it through the same binding). The mock
// only OVERRIDES the answer while a test asks for it: `probeState.installed === undefined` is
// the default, and the state every test is left in, and it falls through to the REAL probe —
// so the production posture stays pinned un-mocked by the tests that follow.
//
// The full tool-name list of a live toolbox stays pinned in ./webfetch.test.ts (it is the
// registration ORDER contract); this suite asserts MEMBERSHIP and visibility only, so
// adding the browser row cannot silently reorder the rest.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { agent } from '../../engine/index';
import { SCREENSHOT_METADATA } from '../../engine/harness';
import { createToolCatalogue } from './index';
import { createToolboxHarness, declaredToolboxNames } from './toolbox';
import type { ToolboxHarnessConfiguration } from './toolbox';
import { createWebSearchCatalogueEntry } from './websearch';
import {
    BROWSER_ENGINE_MISSING_HINT,
    BROWSER_UNCONFIGURED_HINT,
    browserAvailabilityFor,
    createBrowserCatalogueEntry,
    isPlaywrightInstalled
} from './browser';

// Which answer the probe gives: `false` = "this host cannot resolve `playwright`", `true` =
// "it can", `undefined` = "ask the real probe" (the production posture). `vi.hoisted` because
// the mock factory below runs before the imports of this file.
const probeState = vi.hoisted(() => ({ installed: undefined as boolean | undefined }));

// The seam. It replaces ONE symbol of ./playwright-probe.ts, spreads the rest of the real
// module back in, and delegates to the real `isPlaywrightInstalled` unless a test has set an
// answer. Nothing else is stubbed: the hints, the entry builder, the metadata and the engine
// stay the shipped code, so every assertion below is against production behaviour.
vi.mock('./playwright-probe', async (importOriginal) => {
    const actual = await importOriginal<typeof import('./playwright-probe')>();

    return {
        ...actual,
        isPlaywrightInstalled: () => probeState.installed ?? actual.isPlaywrightInstalled()
    };
});

// A simulated host must not leak into the next test: clearing the flag returns the suite to
// the un-mocked posture, which is what the honesty pins (and the row's default) depend on.
afterEach(() => {
    probeState.installed = undefined;
});

const TAGS = [
    'browser',
    'screenshot',
    'snapshot',
    'render',
    'visual',
    'page',
    'html',
    'url',
    'image',
    'eyes'
];

const SETTINGS = { baseURL: 'http://provider.test/v1', apiKey: '', model: 'test-model' };
const progress = async () => undefined;

// The three toolbox knobs this suite moves. `ToolboxHarnessConfiguration`'s other members
// are required or irrelevant here, so the helper takes exactly what a posture statement is.
type ToolboxPosture = Pick<
    ToolboxHarnessConfiguration,
    'sharedToolbox' | 'websearch' | 'webfetch' | 'browser'
>;

// A two-agent roster so the toolbox is built the way a live preset builds it. Only
// construction matters here: the assertions are about what got REGISTERED.
const toolboxHarness = (toolbox: ToolboxPosture) =>
    createToolboxHarness(
        {
            agents: {
                instruct: agent({ model: 'test/model', provider: { baseURL: SETTINGS.baseURL } }),
                research: agent({ model: 'test/model', provider: { baseURL: SETTINGS.baseURL } })
            },
            entry: 'instruct',
            ranks: { instruct: 'A', research: 'B' },
            ...toolbox
        },
        SETTINGS,
        progress
    );

// A keyless search entry: the catalogue tests below are about the browser row, and an
// EXA key in this machine's environment would otherwise change `search`'s availability.
const keylessSearch = () => createWebSearchCatalogueEntry({ configuration: { env: {} } });

describe('browser catalogue entry', () => {
    it('lists the row as unconfigured with the opt-in hint when the host has not opted in', () => {
        const { entry, tool } = createBrowserCatalogueEntry();

        // DEFAULT FALSE: no `enabled` option means the deployment never asked for the row.
        expect(entry).toEqual({
            name: 'screenshot',
            group: 'Browser',
            description: SCREENSHOT_METADATA.description,
            tags: TAGS,
            // SEARCHABLE in both states, unlike the web pair's `core`: the capability is
            // reached through discovery, so enabling it never widens a request's
            // declarations by itself.
            visibility: 'searchable',
            parameters: SCREENSHOT_METADATA.parameters,
            // No `environment` key: NO variable enables this row, and an empty array would
            // claim "these zero variables enable it". The hint carries the two real
            // requirements (the boot field, the binary).
            availability: {
                state: 'unconfigured',
                hint: BROWSER_UNCONFIGURED_HINT
            }
        });
        expect(tool).toBeUndefined();

        // `enabled: false` states the same posture explicitly, and the disabled hint names
        // the CONFIGURATION fix rather than the install.
        expect(createBrowserCatalogueEntry({ enabled: false })).toEqual({ entry });
        expect(entry.availability?.hint).toContain('browser: true');
        expect(entry.availability?.hint).toContain('yarn playwright install chromium');
    });

    it('reports the probe honestly: Playwright resolves here, so an enabled row is available', () => {
        // The pin the spec's honesty rule turns on. This repo installs Playwright, so the
        // synchronous `createRequire(...).resolve('playwright')` probe has to answer true
        // and an enabled row must be callable — a false here means the catalogue would
        // advertise `screenshot` as unconfigured on a host that CAN render.
        expect(isPlaywrightInstalled()).toBe(true);
        expect(browserAvailabilityFor(true)).toEqual({ state: 'available' });
        expect(browserAvailabilityFor(false)).toEqual({
            state: 'unconfigured',
            hint: BROWSER_UNCONFIGURED_HINT
        });

        // The two unconfigured sentences are DIFFERENT fixes and must not collapse into
        // one string: the missing-engine hint never mentions the flag (the flag is already
        // on), and the disabled hint never claims the engine is missing.
        expect(BROWSER_ENGINE_MISSING_HINT).not.toBe(BROWSER_UNCONFIGURED_HINT);
        expect(browserAvailabilityFor(true).hint).toBeUndefined();
    });

    it('reports the engine-missing posture for an enabled row on a host without Playwright', () => {
        // SPEC §5's ARM, unreachable on this host while Playwright is installed (see the
        // header): the operator HAS opted in and the resolve fails. The row must degrade to
        // `unconfigured` with the INSTALL hint — the opt-in hint would send the operator to a
        // flag that is already on, and `available` would advertise a capability the machine
        // cannot run.
        probeState.installed = false;

        const { entry, tool } = createBrowserCatalogueEntry({
            enabled: true,
            configuration: { allowedHosts: ['localhost'] }
        });

        // The row is still LISTED, with the descriptor it carries whenever no tool exists. The
        // `allowedHosts` posture is deliberately non-default: the configured description comes
        // from the CONFIGURED TOOL, and there is no tool on this arm, so the static metadata's
        // sentence is what the model reads.
        expect(entry).toEqual({
            name: 'screenshot',
            group: 'Browser',
            description: SCREENSHOT_METADATA.description,
            tags: TAGS,
            visibility: 'searchable',
            parameters: SCREENSHOT_METADATA.parameters,
            availability: { state: 'unconfigured', hint: BROWSER_ENGINE_MISSING_HINT }
        });

        // NO CALLABLE CAPABILITY on either shape a caller reads: `tool` is undefined on the
        // wrapper, and the row carries no `tool` KEY at all (`toEqual` ignores an explicit
        // `undefined`, so the key check is what pins its absence).
        expect(tool).toBeUndefined();
        expect(entry.tool).toBeUndefined();
        expect(entry).not.toHaveProperty('tool');

        // The same verdict without building a tool: `browserAvailabilityFor` is the sentence a
        // deployment dashboard renders, and on this arm it must be the install sentence.
        expect(browserAvailabilityFor(true)).toEqual({
            state: 'unconfigured',
            hint: BROWSER_ENGINE_MISSING_HINT
        });

        // THE TWO `unconfigured` ARMS MUST NOT COLLAPSE. The identical unresolvable engine on a
        // host that never opted in still gets the OPT-IN hint: `enabled` is checked first, so
        // the probe is not even consulted for a row nobody asked for.
        const optedOut = createBrowserCatalogueEntry({ enabled: false });

        expect(optedOut.tool).toBeUndefined();
        expect(optedOut.entry.availability).toEqual({
            state: 'unconfigured',
            hint: BROWSER_UNCONFIGURED_HINT
        });
    });

    it('lists the engine-missing row in the catalogue without a callable tool', () => {
        probeState.installed = false;

        const missing = createToolCatalogue({
            websearch: keylessSearch(),
            browser: createBrowserCatalogueEntry({ enabled: true })
        });

        // An uninstalled engine never DROPS a row — it refuses to advertise it as ready. The
        // Browser row is still last (the catalogue's order is the descriptor's, not the
        // availability's), and `POST /tools/screenshot` on this boot is an `unconfigured`
        // refusal rather than a call into a missing binary.
        const entries = [...missing.entries];

        expect(entries[entries.length - 1]?.name).toBe('screenshot');
        expect(missing.find('screenshot')?.availability).toEqual({
            state: 'unconfigured',
            hint: BROWSER_ENGINE_MISSING_HINT
        });
        expect(missing.tools.screenshot).toBeUndefined();
    });

    it('names the install command and the endpoint alternative in the engine-missing hint', () => {
        // Mirrors the disabled-hint pins above: a hint is the one field a UI and a CLI print
        // verbatim, so it has to carry the runnable fix (`yarn playwright install chromium`)
        // and the escape hatch spec §5 offers a host that will never install a local browser —
        // a running Chromium reached through `browser: { endpoint }`.
        expect(BROWSER_ENGINE_MISSING_HINT).toContain('yarn playwright install chromium');
        expect(BROWSER_ENGINE_MISSING_HINT).toContain('browser: { endpoint }');

        // And it must NOT send the operator to the flag: on this arm `browser` is already on,
        // which is exactly what makes this sentence a different fix from the disabled one.
        expect(BROWSER_ENGINE_MISSING_HINT).not.toContain('browser: true');
    });

    it('returns to the un-mocked posture once the simulated host is released', () => {
        // The `afterEach` hook cleared the flag, so everything below is the REAL probe on the
        // REAL host. `isPlaywrightInstalled` is imported from ./browser.ts, so this also pins
        // that the re-export routes through the same binding the row uses — the seam cannot
        // fork the answer between the catalogue and a caller.
        expect(probeState.installed).toBeUndefined();
        expect(isPlaywrightInstalled()).toBe(true);

        const enabled = createBrowserCatalogueEntry({ enabled: true });

        expect(enabled.tool).toBeDefined();
        expect(enabled.entry.tool).toBe(enabled.tool);
        expect(enabled.entry.availability).toEqual({ state: 'available' });

        // Callable through the catalogue again, with the same availability: the mock leaves no
        // residue in the row, the wrapper, or the tools map.
        const restored = createToolCatalogue({
            websearch: keylessSearch(),
            browser: enabled
        });

        expect(restored.find('screenshot')?.availability).toEqual({ state: 'available' });
        expect(restored.tools.screenshot).toBeDefined();
    });

    it('carries an executable tool and the configured description when enabled', () => {
        const { entry, tool } = createBrowserCatalogueEntry({
            enabled: true,
            configuration: { allowedHosts: ['localhost'] }
        });

        expect(tool).toBeDefined();
        expect(entry.tool).toBe(tool);
        expect(entry.availability).toEqual({ state: 'available' });
        expect(entry.name).toBe('screenshot');
        expect(entry.group).toBe('Browser');
        expect(entry.tags).toEqual(TAGS);
        expect(entry.visibility).toBe('searchable');
        expect(entry.parameters).toEqual(SCREENSHOT_METADATA.parameters);

        // The description is the CONFIGURED tool's, not the static metadata's: a host that
        // allowlists a local dev server says so in the sentence the model reads (the
        // escape-hatch clause of ../../engine/tools/browser/index.ts `descriptionFor`), and
        // the catalogue must not repaint it with the default copy.
        expect(entry.description).toContain(
            'This harness allows these hosts even when they are private: localhost.'
        );
        expect(entry.description).not.toBe(SCREENSHOT_METADATA.description);
    });

    it('appends the row to the shared catalogue, callable only under the opt-in', () => {
        const enabled = createToolCatalogue({
            websearch: keylessSearch(),
            browser: createBrowserCatalogueEntry({ enabled: true })
        });

        // The last row is the Browser row. Indexed access, not `.at(-1)`: the package
        // `lib` omits es2022, so `Array.prototype.at` is not in the programme's types
        // (and `tsconfig` excludes `**/*.test.ts`, so `yarn typecheck` would never say so).
        const enabledEntries = [...enabled.entries];

        expect(enabledEntries[enabledEntries.length - 1]?.name).toBe('screenshot');
        expect(enabled.find('screenshot')?.availability).toEqual({ state: 'available' });
        expect(enabled.tools.screenshot).toBeDefined();
        expect(enabled.find('screenshot')?.tool).toBe(enabled.tools.screenshot);

        // The default catalogue an unconfigured host gets: listed, not callable.
        const disabled = createToolCatalogue({ websearch: keylessSearch() });
        const disabledEntries = [...disabled.entries];

        expect(disabledEntries[disabledEntries.length - 1]?.name).toBe('screenshot');
        expect(disabled.find('screenshot')?.availability).toEqual({
            state: 'unconfigured',
            hint: BROWSER_UNCONFIGURED_HINT
        });
        expect(disabled.tools.screenshot).toBeUndefined();

        // The duplicate-name guard is the catalogue's, not the entry's: an injected row
        // that reuses a shipped name is a bug, and the sentence names it.
        expect(() =>
            createToolCatalogue({
                websearch: keylessSearch(),
                browser: { entry: { ...disabled.find('screenshot')!, name: 'fetch' } }
            })
        ).toThrow('The tool catalogue has two entries named "fetch".');
    });
});

describe('browser toolbox posture', () => {
    it('projects the screenshot row only when the browser is opted in', () => {
        // The exact projection, order included: `screenshot` joins AFTER the web pair
        // because that is the kernel's registration order (descriptor order 255).
        expect(declaredToolboxNames({ browser: true }).environmentTools).toEqual([
            'search',
            'fetch',
            'screenshot'
        ]);

        // THE DIVERGENCE, pinned from both sides: an untouched toolbox (the shared
        // defaults) and a card that clears only the shared toolbox both project NO browser
        // row, because this row's fallback is FALSE and not `sharedToolbox`.
        expect(declaredToolboxNames({}).environmentTools).toEqual(['search', 'fetch']);
        expect(declaredToolboxNames({ sharedToolbox: true }).environmentTools).toEqual([
            'search',
            'fetch'
        ]);
        expect(declaredToolboxNames({ sharedToolbox: false }).environmentTools).toEqual([]);
        expect(
            declaredToolboxNames({ sharedToolbox: true, browser: false }).environmentTools
        ).toEqual(['search', 'fetch']);

        // An OBJECT posture is an opt-in too, and it adds exactly one row.
        expect(
            declaredToolboxNames({ browser: { allowedHosts: ['localhost'] } }).environmentTools
        ).toEqual(['search', 'fetch', 'screenshot']);

        // `tools` is unaffected: the browser row is an environment row, never a shared
        // source, so a card's tool list stays the shared set plus its own extras.
        expect(declaredToolboxNames({ browser: true }).tools).toEqual(
            declaredToolboxNames({}).tools
        );
    });

    it('registers the tool only for a harness that asked for the browser', () => {
        const without = toolboxHarness({});

        expect(Object.keys(without.tools)).not.toContain('screenshot');

        const withBrowser = toolboxHarness({ browser: true });

        expect(Object.keys(withBrowser.tools)).toContain('screenshot');
        expect(withBrowser.tools.screenshot.visibility).toBe('searchable');

        // A shared toolbox on its own must not widen the harness: this is the assertion
        // that fails the moment someone "fixes" `useBrowser` back to `?? useSharedToolbox`.
        const sharedOnly = toolboxHarness({ sharedToolbox: true });

        expect(Object.keys(sharedOnly.tools)).not.toContain('screenshot');
    });
});
