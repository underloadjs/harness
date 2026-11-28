// The ONE host fact the browser catalogue row turns on (2026-11-28 screenshot spec §5).
//
// WHAT THIS MODULE IS
// -------------------
// `isPlaywrightInstalled` was written inside ./browser.ts; it moved here unchanged. The
// move exists for one reason: this repo SHIPS Playwright (a dev dependency plus an optional
// peer), so on a real host the probe can only ever answer `true`, and the catalogue arm the
// spec's honesty rule is about — "opted in, engine unresolvable" — could not be reached by a
// test. A separate module is a `vi.mock()` target (./browser.test.ts), which is the least
// invasive seam available: no option flag, no parameter, no public-signature change, and no
// conditional in production code. ./browser.ts re-exports the symbol, so both of its
// consumers (../harnesses/index.ts and ./browser.test.ts) keep importing it from there.
//
// `createRequire(import.meta.url)` is now evaluated from THIS file. Same directory as
// ./browser.ts, so Node's `node_modules` walk starts in the same folder and reaches the same
// answer; the un-mocked posture test in ./browser.test.ts pins that (probe true here, an
// enabled row `available`).
//
// Cross-references:
//   - ./browser.ts                                 — the row this verdict feeds
//   - ../../engine/tools/browser/playwright.ts     — the lazy engine this mirrors at call time
//   - package.json `peerDependenciesMeta.playwright.optional`

import { createRequire } from 'node:module';

// The optional dependency the render needs. It is an optional PEER (package.json
// `peerDependenciesMeta.playwright.optional`), so a published consumer that never turns
// `browser` on never installs it — and the probe below, not an import, is what keeps that
// posture honest in both directions.
const PLAYWRIGHT_MODULE = 'playwright';

// Whether the optional engine module can be resolved from THIS file's location.
//
// `createRequire(import.meta.url).resolve()` is the mechanism: it is synchronous (the
// catalogue is built synchronously — ./index.ts `createToolCatalogue`), it asks Node's own
// resolver rather than guessing a path, and a miss throws ERR_MODULE_NOT_FOUND, which is
// the answer we want as a boolean. Verified under both runners this package uses
// (`yarn vite-node` and `yarn vitest run`): it resolves
// `<repo>/node_modules/playwright/index.js` here and throws on a host without it.
//
// WHY THIS IS THE WHOLE PROBE, and the binary check is not. Playwright's
// `chromium.executablePath()` needs the module's async initializer, so checking the binary
// synchronously means loading the entire engine (measured ~120 ms here, and it throws under
// a transformed runner). Worse, "no local binary" is not "cannot render": a deployment
// pointed at a running Chromium (`browser: { endpoint }`, spec §5's connectOverCDP mode)
// needs no local browser at all, so a binary check on the catalogue path would report
// `unconfigured` for a host whose tool works. A missing binary is therefore left to the
// call, where it fails with the install command (spec §5) — and the row's hint says the
// same sentence in advance.
export const isPlaywrightInstalled = (): boolean => {
    try {
        createRequire(import.meta.url).resolve(PLAYWRIGHT_MODULE);

        return true;
    } catch {
        // Any resolution failure — ERR_MODULE_NOT_FOUND, a malformed `exports` map, a
        // runner that cannot answer — is "this host cannot render today". Degrading to
        // `unconfigured` is the safe direction: the tool is still LISTED, the hint names
        // the fix, and nothing calls a capability the machine does not have.
        return false;
    }
};
