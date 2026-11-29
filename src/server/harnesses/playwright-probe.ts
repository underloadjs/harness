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
// WHY THE RESOLVE IS THE ONLY LOCAL CHECK, and the binary check is not. Playwright's
// `chromium.executablePath()` needs the module's async initializer, so checking the binary
// synchronously means loading the entire engine (measured ~120 ms here, and it throws under
// a transformed runner). Worse, "no local binary" is not "cannot render": a deployment
// pointed at a running Chromium (`browser: { endpoint }`, spec §5's connectOverCDP mode)
// needs no local browser at all, so a binary check on the catalogue path would report
// `unconfigured` for a host whose tool works. A missing binary is therefore left to the
// call, where it fails with the install command (spec §5) — and the row's hint says the
// same sentence in advance. SINCE 2026-11-29 this is no longer the WHOLE probe: the
// endpoint posture gets its own cheap leg below (`probeBrowserEndpoint`), and the local
// posture is reported as UNVERIFIED rather than as a clean `available` — this leg answers
// "is the engine here", it never claims "a browser will start", and ./browser.ts is what
// keeps that distinction on the wire.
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

// ---------------------------------------------------------------------------
// The endpoint leg (2026-11-29): reachability, never a launch.
// ---------------------------------------------------------------------------
//
// WHY THIS LEG EXISTS. `isPlaywrightInstalled()` above answers the MODULE question, and a
// deployment that points at an ALREADY-RUNNING Chromium (`browser: { endpoint }`,
// `connectOverCDP`) has a second question no module resolve can settle: is that Chromium
// answering right now? Before this leg such a host advertised the whole browser family as a
// clean `available` while its endpoint was down, and the operator learned that from the first
// tool call — the exact dishonest row spec §5 rules out ("a card the model reaches for and
// the server then refuses mid-run").
//
// WHY REACHABILITY AND NOT A LAUNCH — the point of the whole design. A launch probe would
// spawn a Chromium on every boot for a verdict that is only true until the binary is
// upgraded, and it would say NOTHING about an endpoint deployment (that posture must not
// launch at all: launching instead of connecting leaks a second browser, see
// `BrowserToolConfiguration.endpoint` in ../../engine/types/index.ts:3959). So the startup
// probe asks only what each posture can answer cheaply:
//   - endpoint posture → does the DevTools port answer. That is this leg.
//   - local posture → nothing cheap to ask, so ./browser.ts reports UNVERIFIED and the first
//     call stays the real answer.
// A probe that starts a browser is not a capability probe, it is the tool; the row must not
// pay for it.
//
// ASYNC + CACHED, because the catalogue is synchronous. `createToolCatalogue` (./index.ts)
// builds rows synchronously, so a verdict cannot be awaited on that path. Instead the read
// STARTS the probe and reports "no verdict yet", and every later read prints whatever verdict
// this process has settled by then (`VERDICT LIFETIME` below says who that really serves). Nothing
// awaits a probe, nothing throws, and a server that never serves a browser row opens no socket.
//
// WHAT COUNTS AS REACHABLE. Chromium's DevTools server answers `GET /json/version` on the
// same port as its websocket, and `connectOverCDP` asks it that same question first, so ANY
// HTTP answer — 200, 401, 404 — proves a process is listening. A socket error, a refused
// connection, or the timeout is "not answering", and `detail` carries the failure name so a
// hint can quote the real reason instead of guessing one. The three failure arms stay distinct
// in the hint text, and all three are verdicts rather than exceptions: `malformed-endpoint` is a
// configuration error that still settles as a verdict (`cdpOriginOf` returns `undefined`, and the
// row builder turns it into an `available` row whose hint carries the detail — nothing here
// throws, and nothing here rewrites the row's `state`), `TypeError (ECONNREFUSED)` is a socket
// fact an operator can verify with curl, and a timeout is its own arm because a hung endpoint is
// a different failure than a refused one.
//
// VERDICT LIFETIME — AND WHO IT ACTUALLY SERVES (2026-11-29 final review). A settled verdict
// goes stale after `BROWSER_ENDPOINT_VERDICT_TTL_MS`, and a read only ever REPLACES a stale one
// in the background: it never blocks, never re-probes a fresh one, and never throws, so N reads
// cost one socket. Expiry is NOT the same thing as a row that updates itself. This map is a
// PROCESS cache; the catalogue ROW is built once per `createToolCatalogue()` call, and the
// shipped wirings make that call once per process (`../cli/serve.ts` builds it at module scope,
// `../api.ts` receives it as a default parameter) and pass no browser rows at all today — so
// what an operator reads there is the snapshot taken when those rows were built, and a row built
// while the endpoint was down keeps that answer until the rows are rebuilt. A host that rebuilds
// its rows per read is the host the TTL serves; anywhere else the refresh is a rebuild (optionally
// after `refreshBrowserEndpointProbe`), not another read.

// One probe. A DevTools server on localhost answers in single-digit milliseconds; 2 000 ms
// covers a container on the same network and is short enough that a dead endpoint cannot hold
// anything (nothing awaits this probe).
export const BROWSER_ENDPOINT_PROBE_TIMEOUT_MS = 2000;

// How long a settled verdict stays authoritative. A server that boots before its Chromium
// container is healthy is a normal docker-compose race, and 30 s is well inside that race
// while keeping a steady-state server at ~2 sockets a minute.
export const BROWSER_ENDPOINT_VERDICT_TTL_MS = 30_000;

// The path Chromium's DevTools server answers on. `connectOverCDP` reads the websocket URL
// out of this same document, so a port that answers it is a port the tool can connect to.
const CDP_VERSION_PATH = '/json/version';

export type BrowserEndpointVerdict = {
    endpoint: string;
    // Whether the DevTools port answered at all. Deliberately not "answered correctly": the
    // probe's whole claim is reachability, and a 401 from an authenticated proxy IS that.
    reachable: boolean;
    // `Date.now()` when the probe settled — the field that makes the TTL above meaningful,
    // and the timestamp an operator reads to know how old the answer on screen is.
    checkedAt: number;
    // The failure name (`TimeoutError`, `TypeError` + its `cause.code`, e.g.
    // 'ECONNREFUSED') or 'malformed-endpoint'. Projected into the row's hint, and the only
    // place the underlying socket error survives, since the probe never throws.
    detail?: string;
};

// Settled verdicts, keyed by the endpoint STRING the deployment configured. Two harnesses
// pointing at one Chromium therefore share one probe, and a read after the first is free.
const endpointVerdicts = new Map<string, BrowserEndpointVerdict>();

// Probes in flight, same key. This is what keeps a page that renders the Tools tab 20 times a
// second from opening 20 sockets: the first read owns the probe and the rest read the cache.
const endpointProbes = new Map<string, Promise<BrowserEndpointVerdict>>();

// The DevTools origin behind a CDP endpoint string, or `undefined` when it cannot parse.
// `ws://h:9222`, `ws://h:9222/devtools/browser/<id>`, `http://h:9222` and a bare `h:9222` all
// name the same DevTools server; `new URL()` needs a scheme, so a bare host:port gets
// `http://` first and a `ws(s)` scheme is re-pointed at its HTTP twin (the DevTools server
// speaks both on one port). A string that will not parse is answered as unreachable by the
// caller — the same way the tool itself reports a bad endpoint, and with no throw.
const cdpOriginOf = (endpoint: string): URL | undefined => {
    const stated = endpoint.trim();

    if (stated.length === 0) return undefined;

    // The schemeless form is what an operator actually types (`9222` is not a URL, and
    // `new URL('h:9222')` parses as a scheme named `h`, which is worse than failing).
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(stated) ? stated : `http://${stated}`;

    try {
        const parsed = new URL(withScheme);

        if (parsed.protocol === 'ws:') parsed.protocol = 'http:';
        else if (parsed.protocol === 'wss:') parsed.protocol = 'https:';
        else if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;

        return new URL(parsed.origin);
    } catch {
        return undefined;
    }
};

// The one error shape worth reporting: undici wraps a refused connection or an aborted socket
// in a `TypeError` whose `cause` carries the real code, and an operator reading the Tools tab
// needs `ECONNREFUSED`, not `TypeError`.
const failureDetailOf = (error: unknown): string => {
    const name = error instanceof Error ? error.name : 'unknown-error';
    const cause = error instanceof Error ? (error as Error & { cause?: { code?: string } }).cause : undefined;
    const code = typeof cause?.code === 'string' ? cause.code : undefined;

    return code === undefined ? name : `${name} (${code})`;
};

// One probe, never a throw, always a recorded verdict. Exported so a host that KNOWS its
// Chromium just came up can refresh the verdict without waiting for the TTL, and so a test
// can await the exact socket it started.
export const probeBrowserEndpoint = (
    endpoint: string,
    timeoutMs: number = BROWSER_ENDPOINT_PROBE_TIMEOUT_MS
): Promise<BrowserEndpointVerdict> => {
    const origin = cdpOriginOf(endpoint);

    // A malformed endpoint is a settled verdict, not an exception: the row must still render,
    // and its hint must name the endpoint it could not read.
    if (origin === undefined) {
        const verdict: BrowserEndpointVerdict = {
            endpoint,
            reachable: false,
            checkedAt: Date.now(),
            detail: 'malformed-endpoint'
        };

        endpointVerdicts.set(endpoint, verdict);

        return Promise.resolve(verdict);
    }

    // No duration is recorded: the probe runs at most twice a minute per endpoint, the Tools tab
    // is where an operator looks, and `checkedAt` is the only timestamp the hint quotes.
    //
    // `AbortSignal.timeout` settles even if the socket never opens, which is what a dead endpoint
    // actually produces (a hung TCP handshake, not a clean refusal). Resolving AT ALL — any
    // status — is the reachable answer, so the `.then` above deliberately ignores the response.
    return fetch(new URL(CDP_VERSION_PATH, origin), { signal: AbortSignal.timeout(timeoutMs) })
        .then(() => ({ endpoint, reachable: true, checkedAt: Date.now() }))
        .catch((error: unknown) => ({
            endpoint,
            reachable: false,
            checkedAt: Date.now(),
            // The socket truth, kept as a string so a probe that never throws can still carry it
            // into the row's hint (`ECONNREFUSED` beats `TypeError` to a human).
            detail: failureDetailOf(error)
        }))
        .then((verdict) => {
            endpointVerdicts.set(endpoint, verdict);

            return verdict;
        })
        .finally(() => {
            endpointProbes.delete(endpoint);
        });
};

// Whether a probe for this endpoint is already running or has an unexpired verdict — the
// guard a synchronous read uses before starting one.
const endpointProbeCurrent = (endpoint: string): boolean => {
    if (endpointProbes.has(endpoint)) return true;

    const verdict = endpointVerdicts.get(endpoint);

    return verdict !== undefined && Date.now() - verdict.checkedAt < BROWSER_ENDPOINT_VERDICT_TTL_MS;
};

// The settled verdict a synchronous catalogue read can print, or `undefined` when this process
// has never probed that endpoint. Reading does NOT start a probe — that is
// `refreshBrowserEndpointProbe` — so this stays a pure read for a test or a dashboard.
export const browserEndpointVerdictOf = (endpoint: string): BrowserEndpointVerdict | undefined =>
    endpointVerdicts.get(endpoint);

// Start a probe without waiting for it. Called by the row builder (./browser.ts) on the first
// read that has no current verdict, and by any host that wants a verdict before the first
// request. Fire-and-forget by contract: the promise is returned for callers that DO want to
// await (a test, a startup script), and dropped by callers that do not.
export const refreshBrowserEndpointProbe = (
    endpoint: string,
    timeoutMs: number = BROWSER_ENDPOINT_PROBE_TIMEOUT_MS
): Promise<BrowserEndpointVerdict> | undefined => {
    if (endpointProbeCurrent(endpoint)) return endpointProbes.get(endpoint);

    const probe = probeBrowserEndpoint(endpoint, timeoutMs);

    endpointProbes.set(endpoint, probe);

    return probe;
};

// Test/host seam: drop every cached verdict so the next read probes again. A process-wide
// cache with no reset would make the endpoint arms of ./browser.test.ts order-dependent.
export const clearBrowserEndpointVerdicts = (): void => {
    endpointVerdicts.clear();
    endpointProbes.clear();
};
