// The standalone listener's OPTIONAL host-extension seam (additive) and the exported Node
// helpers a chat-specific handler reuses.
//
// WHAT IS PINNED HERE:
//   1. `createHarnessHandler` exposes the ACTUAL dispatcher it answers through (`handler.api`):
//      callable, with the listener's own event hub/epoch, and returning the exact health JSON.
//   2. `startHarnessServer({ requestHandler })` builds the extension around that dispatcher and
//      tries it in the contract order: `/v1/harness` first (an extension cannot shadow it), then
//      the extension's own namespace, then static files and the 404.
//   3. the exported standalone helpers (`applyCorsHeaders`, `isCorsPreflight`,
//      `answerCorsPreflight`, `sendJson`) let an extension apply the SAME unrestricted CORS
//      policy: literal `*`, PNA, expose list, a 204 preflight, and no Origin parsing.
//   4. omitting `requestHandler` leaves the listener byte-identical: the harness mount and the
//      static fallback answer exactly as before, and the extension namespace simply 404s/serves
//      static.
//
// The listener is real (`startHarnessServer`) and the requests use `node:http` because the LAN
// cases need a Host header that differs from the socket address — the same reason ./cors.test.ts
// does it. No provider is contacted: the health/static/extension routes never start a session.

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HARNESS_ROUTES } from '../engine/shared/harness-api';
import type { HarnessApi } from './api';
import { sendJson } from './handler';
import { answerCorsPreflight, applyCorsHeaders, isCorsPreflight } from './cors';
import type { HarnessHandler } from './handler';
import { startHarnessServer } from './start';
import type { HarnessServer } from './start';

const PACKAGE_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const REPO_ROOT = path.resolve(PACKAGE_ROOT, '../../..');
const STATIC_ROOT = path.join(REPO_ROOT, 'Temp', 'N-T1', 'extension-static');
const INDEX_HTML = '<!doctype html><html><body>static fallback</body></html>';

// The deployment's exact dashboard origin, deliberately unrelated to the listener's hostname.
const DASHBOARD = 'https://dashboard.example';

let server: HarnessServer;
let plainServer: HarnessServer;
let extendedApi: HarnessApi | undefined;

// Every path the extension was actually handed. A `/v1/harness` path in here would mean the
// extension ran before the canonical mount, which the ordering tests below forbid.
const extendedPaths: string[] = [];

type ProbeResponse = { status: number; headers: http.IncomingHttpHeaders; body: string };

const request = (
    target: HarnessServer,
    options: { method?: string; path?: string; headers?: Record<string, string> } = {}
): Promise<ProbeResponse> =>
    new Promise<ProbeResponse>((resolve, reject) => {
        const outgoing = http.request(
            {
                host: '127.0.0.1',
                port: target.port,
                method: options.method ?? 'GET',
                path: options.path ?? HARNESS_ROUTES.health(),
                headers: options.headers ?? {}
            },
            (incoming) => {
                let body = '';

                incoming.on('data', (chunk: Buffer) => {
                    body += chunk.toString('utf8');
                });
                incoming.on('end', () => resolve({ status: incoming.statusCode ?? 0, headers: incoming.headers, body }));
            }
        );

        outgoing.on('error', reject);
        outgoing.end();
    });

// The extension a chat facade would build: claim `/v1/chat-assistant`, apply the SAME
// unrestricted CORS helpers, answer preflight exactly like the harness mount, and otherwise
// report the captured dispatcher's epoch. It also claims `/v1/harness/health` ON PURPOSE so
// the ordering test can prove the harness mount wins.
const extensionFor = (api: HarnessApi): HarnessHandler => async (requestMessage, responseMessage) => {
    const url = new URL(requestMessage.url ?? '/', 'http://localhost');

    if (!url.pathname.startsWith('/v1/chat-assistant') && url.pathname !== HARNESS_ROUTES.health()) return false;

    extendedPaths.push(url.pathname);

    if (url.pathname === HARNESS_ROUTES.health()) {
        sendJson(responseMessage, 200, { shadow: true });
        return true;
    }

    applyCorsHeaders(responseMessage);

    if (isCorsPreflight(requestMessage)) {
        answerCorsPreflight(requestMessage, responseMessage);
        return true;
    }

    sendJson(responseMessage, 200, {
        scope: 'chat-assistant',
        pathname: url.pathname,
        // Proof the closure holds the listener's REAL dispatcher: this epoch is the server hub's.
        epoch: api.epoch
    });
    return true;
};

beforeAll(async () => {
    fs.mkdirSync(STATIC_ROOT, { recursive: true });
    fs.writeFileSync(path.join(STATIC_ROOT, 'index.html'), INDEX_HTML, 'utf8');

    server = await startHarnessServer({
        port: 0,
        staticRoot: STATIC_ROOT,
        requestHandler: (api) => {
            extendedApi = api;
            return extensionFor(api);
        }
    });

    plainServer = await startHarnessServer({ port: 0, staticRoot: STATIC_ROOT });
});

afterAll(async () => {
    await server.close();
    await plainServer.close();
    fs.rmSync(STATIC_ROOT, { recursive: true, force: true });
});

describe('createHarnessHandler dispatcher exposure', () => {
    it('is the same callable handler with the actual dispatcher attached', () => {
        // The extension factory received the listener's dispatcher, not a lookalike.
        expect(extendedApi).toBeDefined();
        expect(extendedApi!.events).toBe(server.events);
        expect(extendedApi!.epoch).toBe(server.events.epoch);
    });

    it('invokes the exact dispatcher directly and receives the contract health document', async () => {
        const result = await extendedApi!({
            method: 'GET',
            pathname: HARNESS_ROUTES.health(),
            mount: '/v1/harness',
            readBody: async <T>() => ({}) as T
        });

        expect(result).toEqual({
            kind: 'json',
            status: 200,
            body: { ok: true, sessions: 0, epoch: server.events.epoch },
            headers: { 'X-Harness-Epoch': server.events.epoch }
        });
    });
});

describe('listener extension ordering', () => {
    it('lets the canonical harness mount answer before the extension', async () => {
        const before = extendedPaths.length;
        const response = await request(server);

        expect(response.status).toBe(200);
        expect(JSON.parse(response.body)).toEqual({
            ok: true,
            sessions: 0,
            epoch: server.events.epoch
        });
        // The extension would have answered `{ shadow: true }` if it had run first.
        expect(extendedPaths.length).toBe(before);
    });

    it('lets the extension claim its own namespace before the static fallback', async () => {
        const response = await request(server, {
            path: '/v1/chat-assistant/ping',
            headers: { Origin: DASHBOARD, Host: `127.0.0.1:${server.port}` }
        });

        expect(response.status).toBe(200);
        expect(response.headers['content-type']).toBe('application/json; charset=utf-8');
        expect(response.headers['access-control-allow-origin']).toBe('*');
        expect(JSON.parse(response.body)).toEqual({
            scope: 'chat-assistant',
            pathname: '/v1/chat-assistant/ping',
            epoch: server.events.epoch
        });
    });

    it('serves the same path from static files when the extension is omitted', async () => {
        const response = await request(plainServer, { path: '/v1/chat-assistant/ping' });

        // `/v1/chat-assistant/ping` is extensionless, so the SPA fallback serves index.html.
        expect(response.status).toBe(200);
        expect(response.headers['content-type']).toBe('text/html; charset=utf-8');
        expect(response.body).toBe(INDEX_HTML);
    });

    it('keeps the no-extension listener behavior identical for the harness mount and a 404', async () => {
        const health = await request(plainServer);

        expect(health.status).toBe(200);
        expect(JSON.parse(health.body)).toEqual({
            ok: true,
            sessions: 0,
            epoch: plainServer.events.epoch
        });

        const missing = await request(plainServer, { path: '/v1/chat-assistant/missing.js' });

        expect(missing.status).toBe(404);
        expect(missing.body).toBe('Not found');
    });
});

describe('extension CORS reuses the unrestricted policy', () => {
    it('answers a preflight with 204 and the wildcard grants', async () => {
        const response = await request(server, {
            method: 'OPTIONS',
            path: '/v1/chat-assistant/conversations',
            headers: {
                Origin: DASHBOARD,
                Host: `127.0.0.1:${server.port}`,
                'Access-Control-Request-Method': 'POST',
                'Access-Control-Request-Headers': 'content-type, authorization'
            }
        });

        expect(response.status).toBe(204);
        expect(response.body).toBe('');
        expect(response.headers['access-control-allow-origin']).toBe('*');
        expect(response.headers['access-control-allow-methods']).toBe('GET, HEAD, POST, PATCH, PUT, DELETE, OPTIONS');
        expect(response.headers['access-control-allow-headers']).toBe('content-type, authorization');
        expect(response.headers['access-control-allow-private-network']).toBe('true');
        expect(response.headers['access-control-expose-headers']).toBe('X-Harness-Epoch, X-Harness-Revision');
        expect(response.headers['access-control-allow-credentials']).toBeUndefined();
        expect(response.headers.vary).toBeUndefined();
    });

    it('serves every origin with the wildcard and never reflects the request Origin', async () => {
        for (const origin of [DASHBOARD, 'https://evil.example', 'null', 'not a url']) {
            const response = await request(server, {
                path: '/v1/chat-assistant/models',
                headers: { Origin: origin, Host: `127.0.0.1:${server.port}` }
            });

            expect(response.status, origin).toBe(200);
            expect(response.headers['access-control-allow-origin']).toBe('*');
            expect(response.headers['access-control-allow-credentials']).toBeUndefined();
        }

        const native = await request(server, { path: '/v1/chat-assistant/models' });

        expect(native.status).toBe(200);
        expect(native.headers['access-control-allow-origin']).toBe('*');
    });

    it('does not give the harness mount a different policy: both are wildcard', async () => {
        const response = await request(server, {
            path: HARNESS_ROUTES.health(),
            headers: { Origin: DASHBOARD, Host: `127.0.0.1:${server.port}` }
        });

        expect(response.status).toBe(200);
        expect(response.headers['access-control-allow-origin']).toBe('*');
        expect(JSON.parse(response.body)).toEqual({
            ok: true,
            sessions: 0,
            epoch: server.events.epoch
        });
    });
});
