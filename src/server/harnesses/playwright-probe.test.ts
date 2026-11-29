// The browser capability probe (2026-11-29): the module leg, and the endpoint leg that answers
// whether a shared Chromium is actually answering — WITHOUT ever launching a browser.
//
// WHAT THIS FILE OWNS
// -------------------
// `./browser.test.ts` owns the ROWS: which hint lands on which door, and that the family is
// decided as one capability. It reaches the probe through a `vi.mock` seam, so the endpoint leg
// there runs on SEEDED verdicts and never on a socket. THIS file owns the probe itself, against
// real loopback servers:
//   1. the module leg still resolves here (this repo ships Playwright), and it is still the
//      leg that outranks every other answer;
//   2. what the endpoint probe ASKS (`GET /json/version` on the DevTools port, whatever scheme
//      or path the operator wrote) and what it ANSWERS (any HTTP answer = reachable; a socket
//      failure or a timeout = unreachable, with the failure name as `detail`);
//   3. the cache contract the synchronous catalogue read depends on: one probe per endpoint
//      while one is in flight, a settled verdict readable without starting a socket, and a
//      reset that keeps the suite order-independent;
//   4. the two numbers that bound the probe, pinned as data because a changed timeout or TTL
//      changes what an operator sees in the Tools tab, and a test that only asserted "it
//      eventually goes away" would not notice.
//
// WHY LAUNCHING IS NOT TESTED: it never happens. Nothing in this module imports `playwright`
// (`isPlaywrightInstalled` asks Node's resolver, and the endpoint leg is one HTTP GET), so a
// probe run here starts no browser process — which is the whole property the design rests on
// (./playwright-probe.ts explains why a launch probe would leak a second Chromium on an
// endpoint deployment and buy a verdict that goes stale with the image).
//
// RUNTIME NOTE: every probe here targets `127.0.0.1` on an ephemeral port, so the suite needs
// no network and no DNS. `detail` strings name the socket truth (`TypeError (ECONNREFUSED)` for
// a refused connection, `TimeoutError` for a hung one) because that is what the row's hint
// quotes, and a change in undici's error shape is a change the operator would notice.

import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import {
    BROWSER_ENDPOINT_PROBE_TIMEOUT_MS,
    BROWSER_ENDPOINT_VERDICT_TTL_MS,
    browserEndpointVerdictOf,
    clearBrowserEndpointVerdicts,
    isPlaywrightInstalled,
    probeBrowserEndpoint,
    refreshBrowserEndpointProbe
} from './playwright-probe';

// A loopback origin for an already-listening server, in the bare `host:port` shape an operator
// types when they mean "the Chromium on this machine".
const originOf = (server: Server): string => {
    const address = server.address();

    if (address === null || typeof address === 'string') {
        throw new Error(`The probe server did not get a TCP address (${String(address)}).`);
    }

    return `127.0.0.1:${address.port}`;
};

// A stand-in for Chromium's DevTools server. It records the exact request paths it received —
// that record is the pin for "the probe asks the question `connectOverCDP` asks", and it is what
// makes a `ws://` endpoint's websocket path disappear from the claim rather than sit in it.
const devToolsServer = async (
    responder: (path: string) => { status: number; body?: string } = () => ({
        status: 200,
        body: JSON.stringify({ Browser: 'Chromium/141.0.7390.0', webSocketDebuggerUrl: 'ws://127.0.0.1/devtools/browser/id' })
    })
): Promise<{ server: Server; paths: string[] }> => {
    const paths: string[] = [];
    const server = createServer((request, response) => {
        const path = request.url ?? '';

        paths.push(path);

        const answer = responder(path);

        response.writeHead(answer.status, { 'content-type': 'application/json' });
        response.end(answer.body ?? '{}');
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    return { server, paths };
};

// A port that is closed: bound, then released, so the next connection is refused by the kernel
// rather than by a server that might answer late.
const closedPortOrigin = async (): Promise<string> => {
    const { server } = await devToolsServer();
    const origin = originOf(server);

    await new Promise<void>((resolve) => server.close(() => resolve()));

    return origin;
};

// The verdicts are process-wide by design (two harnesses, one Chromium, one probe), so a test
// that leaves one behind would make the next test's `browserEndpointVerdictOf` read a stale
// answer. Every case starts from an empty cache.
afterEach(() => {
    clearBrowserEndpointVerdicts();
});

describe('the playwright module leg', () => {
    it('resolves the optional peer here, and stays free of the engine', () => {
        // The pin the catalogue's honesty rule turns on: this repo installs Playwright as a dev
        // dependency plus an optional peer, so the resolve probe answers true and an enabled
        // row may claim the module is here.
        expect(isPlaywrightInstalled()).toBe(true);
    });

    it('bounds the probe with the two numbers an operator’s wait depends on', () => {
        // Pinned as exact values, not ranges. `BROWSER_ENDPOINT_PROBE_TIMEOUT_MS` is how long a
        // hung endpoint can sit in the background of a Tools tab; `BROWSER_ENDPOINT_VERDICT_TTL_MS`
        // is how long a settled verdict stays authoritative before a read may replace it.
        // Both are load-bearing numbers behind ./browser.ts's dead-endpoint sentence ("… the
        // probe's snapshot from the moment this row was built … once the rows are rebuilt") and
        // behind the TTL note in ./playwright-probe.ts, so a silent change to either changes what
        // a deployment reads.
        expect(BROWSER_ENDPOINT_PROBE_TIMEOUT_MS).toBe(2000);
        expect(BROWSER_ENDPOINT_VERDICT_TTL_MS).toBe(30_000);
    });
});

describe('the endpoint leg: reachability, never a launch', () => {
    it('probes the DevTools version document and reports a listening port as reachable', async () => {
        const { server, paths } = await devToolsServer();

        try {
            const origin = originOf(server);
            const verdict = await probeBrowserEndpoint(`http://${origin}`);

            // `checkedAt` is a clock reading; everything else is exact.
            expect(verdict).toEqual({ endpoint: `http://${origin}`, reachable: true, checkedAt: expect.any(Number) });

            // The exact question the probe asks. NOT the websocket path and not `/`: a port that
            // answers `/json/version` is a port `connectOverCDP` can connect to.
            expect(paths).toEqual(['/json/version']);

            // The settled verdict is readable without starting anything (the synchronous
            // catalogue read uses exactly this, ./browser.ts `browserAvailabilityFor`).
            expect(browserEndpointVerdictOf(`http://${origin}`)).toEqual(verdict);
        } finally {
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    });

    it('reads every endpoint shape an operator writes as the same DevTools origin', async () => {
        // The four spellings below all mean ONE browser. `createBrowserToolset` forwards the
        // string to `connectOverCDP` untouched; the probe normalises the same set so the ROW and
        // the TOOL agree about which browser they are talking about — including the websocket
        // form, whose long path must not become part of the request.
        const { server, paths } = await devToolsServer();

        try {
            const origin = originOf(server);

            for (const endpoint of [
                `http://${origin}`,
                `ws://${origin}`,
                `ws://${origin}/devtools/browser/0123456789abcdef`,
                origin
            ]) {
                const verdict = await probeBrowserEndpoint(endpoint);

                expect(verdict).toEqual({ endpoint, reachable: true, checkedAt: expect.any(Number) });
            }

            // Four probes, four identical requests — the websocket path was dropped, as designed.
            expect(paths).toEqual(['/json/version', '/json/version', '/json/version', '/json/version']);
        } finally {
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    });

    it('counts any HTTP answer as reachable, because the claim is about the port', async () => {
        // A DevTools server behind an authenticating proxy answers 401, and a proxy in front of
        // a container may answer 404. Both PROVE a process is listening, which is the entire
        // claim this leg makes; the tool call is where authentication actually bites.
        const { server, paths } = await devToolsServer(() => ({ status: 404, body: '{}' }));

        try {
            const verdict = await probeBrowserEndpoint(`http://${originOf(server)}`);

            expect(verdict.reachable).toBe(true);
            expect(verdict.detail).toBeUndefined();
            expect(paths).toEqual(['/json/version']);
        } finally {
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    });

    it('reports a refused port as unreachable, with the socket error as the reason', async () => {
        const origin = await closedPortOrigin();
        const verdict = await probeBrowserEndpoint(`http://${origin}`);

        // `detail` is how a socket truth survives a probe that never throws: ./browser.ts puts
        // it in the row's hint, so an operator reads `ECONNREFUSED` instead of `TypeError`.
        expect(verdict).toEqual({
            endpoint: `http://${origin}`,
            reachable: false,
            checkedAt: expect.any(Number),
            detail: 'TypeError (ECONNREFUSED)'
        });

        // And the refusal is cached like any other answer: a dead endpoint costs one probe per
        // TTL, not one per page render.
        expect(browserEndpointVerdictOf(`http://${origin}`)).toEqual(verdict);
    });

    it('reports an endpoint that never answers as unreachable when the timeout fires', async () => {
        // A server that accepts the connection and says NOTHING is the hung case (a container
        // that is up but wedged). The probe must settle on its own — it is never awaited, so a
        // probe that hangs would leak a socket per read.
        const hanging = createServer(() => undefined);

        await new Promise<void>((resolve) => hanging.listen(0, '127.0.0.1', resolve));

        try {
            const verdict = await probeBrowserEndpoint(`http://${originOf(hanging)}`, 50);

            expect(verdict).toEqual({
                endpoint: `http://${originOf(hanging)}`,
                reachable: false,
                checkedAt: expect.any(Number),
                detail: 'TimeoutError'
            });
        } finally {
            // `close` would wait for the pending socket; `closeAllConnections` is what lets the
            // suite finish instead of holding the process open.
            hanging.closeAllConnections();
            await new Promise<void>((resolve) => hanging.close(() => resolve()));
        }
    });

    it('answers a malformed endpoint as an unreachable verdict, never a throw', async () => {
        // `browserAvailabilityFor` runs on every catalogue read, and the read must render even
        // when the posture is nonsense. `''` is the empty string an unset field becomes after a
        // trim, and `ftp:` is a scheme this probe cannot speak.
        for (const endpoint of ['', 'ftp://127.0.0.1:9222']) {
            expect(await probeBrowserEndpoint(endpoint)).toEqual({
                endpoint,
                reachable: false,
                checkedAt: expect.any(Number),
                detail: 'malformed-endpoint'
            });
        }

        // Nothing was started for them, either: the cache holds the answer, which is what keeps
        // a repeated read from re-parsing the same nonsense.
        expect(browserEndpointVerdictOf('')).toEqual({
            endpoint: '',
            reachable: false,
            checkedAt: expect.any(Number),
            detail: 'malformed-endpoint'
        });
    });

    it('runs one probe per endpoint while one is in flight, and resets on request', async () => {
        const { server, paths } = await devToolsServer();

        try {
            const origin = `http://${originOf(server)}`;

            // No verdict and no probe yet: `browserEndpointVerdictOf` is a pure read and starts
            // nothing on its own.
            expect(browserEndpointVerdictOf(origin)).toBeUndefined();

            const first = refreshBrowserEndpointProbe(origin);
            const second = refreshBrowserEndpointProbe(origin);

            // The dedupe is what lets the row builder ask once per door (four doors, one
            // socket). Same promise object, so a caller that awaits gets the same answer.
            expect(first).toBeDefined();
            expect(second).toBe(first);

            await first;

            expect(paths).toEqual(['/json/version']);
            expect(browserEndpointVerdictOf(origin)?.reachable).toBe(true);

            // The reset seam: after clearing, the cache is empty again and the next refresh is a
            // NEW probe. Without this the endpoint arms of ./browser.test.ts would be
            // order-dependent against whatever this file left behind.
            clearBrowserEndpointVerdicts();
            expect(browserEndpointVerdictOf(origin)).toBeUndefined();

            const third = refreshBrowserEndpointProbe(origin);

            expect(third).toBeDefined();
            expect(third).not.toBe(first);

            await third;

            expect(paths).toEqual(['/json/version', '/json/version']);
        } finally {
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    });
});
