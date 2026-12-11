// Real-listener CORS evidence for the unrestricted policy (trusted-LAN/no-auth).
//
// PRODUCT CONTRACT PINNED HERE:
//   - EVERY path on the listener carries literal `Access-Control-Allow-Origin: *` (never a
//     reflected/rejected origin), `Access-Control-Allow-Private-Network: true`, the
//     epoch/revision expose list, and NO Allow-Credentials;
//   - arbitrary public, different-LAN, `null`, malformed and repeated Origins are treated
//     exactly like a missing Origin (200/400/403-domain/404/405), because no request Origin
//     is parsed for access;
//   - ANY OPTIONS preflight is a 204 before runtime dispatch, including unknown and static
//     paths, with the fixed method union and a validated requested-header echo;
//   - static/SPA/404 answers and an extension's 500 carry the same headers (the outer
//     listener stamps before every branch);
//   - the shared SSE writer carries them on its raw `Response` too.
//
// Requests use node:http (not fetch) so the LAN cases can send a Host header that differs
// from the socket address, the way a reverse proxy/dashboard produces one. The server is
// the REAL `startHarnessServer`.

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarnessServer, type HarnessServer } from './start';
import { createHarnessSseResponse } from './service';

const STATIC_ROOT = path.join(process.cwd(), 'Temp', 'L-T1', 'cors-static');
const INDEX_HTML = '<!doctype html><html><body>spa fallback</body></html>';
const ASSET_JS = 'export const asset = 1;\n';

let server: HarnessServer;
let failingServer: HarnessServer;

beforeAll(async () => {
    fs.mkdirSync(STATIC_ROOT, { recursive: true });
    fs.writeFileSync(path.join(STATIC_ROOT, 'index.html'), INDEX_HTML, 'utf8');
    fs.writeFileSync(path.join(STATIC_ROOT, 'asset.js'), ASSET_JS, 'utf8');

    server = await startHarnessServer({ port: 0, staticRoot: STATIC_ROOT });
    failingServer = await startHarnessServer({
        port: 0,
        staticRoot: null,
        requestHandler: () => async (request) => {
            if ((request.url ?? '').startsWith('/boom')) throw new Error('extension exploded');

            return false;
        }
    });
});

afterAll(async () => {
    await server.close();
    await failingServer.close();
    fs.rmSync(STATIC_ROOT, { recursive: true, force: true });
});

type ProbeResponse = { status: number; headers: http.IncomingHttpHeaders; body: string };

const request = (
    target: HarnessServer,
    options: { method?: string; path?: string; headers?: Record<string, string | string[]>; body?: string } = {}
): Promise<ProbeResponse> =>
    new Promise<ProbeResponse>((resolve, reject) => {
        const outgoing = http.request(
            {
                host: '127.0.0.1',
                port: target.port,
                method: options.method ?? 'GET',
                path: options.path ?? '/v1/harness/health',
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

        if (options.body === undefined) outgoing.end();
        else outgoing.end(options.body);
    });

const expectUnrestrictedCors = (headers: http.IncomingHttpHeaders): void => {
    expect(headers['access-control-allow-origin']).toBe('*');
    expect(headers['access-control-allow-private-network']).toBe('true');
    expect(headers['access-control-expose-headers']).toBe('X-Harness-Epoch, X-Harness-Revision');
    expect(headers['access-control-allow-credentials']).toBeUndefined();
    expect(headers.vary).toBeUndefined();
};

describe('unrestricted actual-response CORS', () => {
    it('serves an arbitrary public origin with literal wildcard headers', async () => {
        const response = await request(server, {
            headers: { Origin: 'https://evil.example', Host: '192.168.1.20:5181' }
        });

        expect(response.status).toBe(200);
        expectUnrestrictedCors(response.headers);
        expect(JSON.parse(response.body)).toEqual({
            ok: true,
            sessions: 0,
            epoch: server.events.epoch
        });
    });

    it('serves a different-LAN origin, a null origin and a malformed origin identically', async () => {
        for (const origin of ['http://192.168.1.21:8899', 'null', 'not a url', 'ftp://192.168.1.20:8080']) {
            const response = await request(server, {
                headers: { Origin: origin, Host: '192.168.1.20:5181' }
            });

            expect(response.status, origin).toBe(200);
            expectUnrestrictedCors(response.headers);
        }
    });

    it('serves a repeated Origin header without parsing or rejecting it', async () => {
        const response = await request(server, {
            headers: { Origin: ['https://one.example', 'https://two.example'], Host: '127.0.0.1:5181' }
        });

        expect(response.status).toBe(200);
        expectUnrestrictedCors(response.headers);
    });

    it('serves a no-Origin request with the same wildcard headers', async () => {
        const response = await request(server, {});

        expect(response.status).toBe(200);
        expectUnrestrictedCors(response.headers);
    });
});

describe('unrestricted CORS on non-success paths', () => {
    it('keeps the headers on a 400 (plain HTTP request for the upgrade path)', async () => {
        const response = await request(server, {
            path: '/v1/harness/stream',
            headers: { Origin: 'https://evil.example' }
        });

        expect(response.status).toBe(400);
        expect(JSON.parse(response.body)).toEqual({
            error: {
                message:
                    'GET /v1/harness/stream is a WebSocket upgrade: send Upgrade: websocket and Connection: Upgrade.'
            }
        });
        expectUnrestrictedCors(response.headers);
    });

    it('keeps the headers on a 404', async () => {
        const response = await request(server, {
            path: '/v1/harness/not-a-route',
            headers: { Origin: 'https://evil.example' }
        });

        expect(response.status).toBe(404);
        expect(JSON.parse(response.body)).toEqual({
            error: { message: 'Unknown API route: GET /v1/harness/not-a-route' }
        });
        expectUnrestrictedCors(response.headers);
    });

    it('keeps the headers on a 405', async () => {
        const response = await request(server, {
            method: 'DELETE',
            path: '/v1/harness/health',
            headers: { Origin: 'https://evil.example' }
        });

        expect(response.status).toBe(405);
        expectUnrestrictedCors(response.headers);
    });

    it('keeps the headers on an extension 500', async () => {
        const response = await request(failingServer, {
            path: '/boom',
            headers: { Origin: 'https://evil.example' }
        });

        expect(response.status).toBe(500);
        expect(JSON.parse(response.body)).toEqual({ error: { message: 'extension exploded' } });
        expectUnrestrictedCors(response.headers);
    });
});

describe('unrestricted CORS on static/SPA/404 paths', () => {
    it('stamps the SPA fallback, a real asset and an unknown asset alike', async () => {
        const spa = await request(server, { path: '/', headers: { Origin: 'https://evil.example' } });
        expect(spa.status).toBe(200);
        expect(spa.body).toBe(INDEX_HTML);
        expectUnrestrictedCors(spa.headers);

        const asset = await request(server, { path: '/asset.js', headers: { Origin: 'https://evil.example' } });
        expect(asset.status).toBe(200);
        expect(asset.body).toBe(ASSET_JS);
        expectUnrestrictedCors(asset.headers);

        // `/v1/chat-assistant/ping` is outside both API mounts and extensionless, so the SPA
        // fallback answers it; the header stamp is outside every route decision.
        const fallback = await request(server, {
            path: '/v1/chat-assistant/ping',
            headers: { Origin: 'https://evil.example' }
        });
        expect(fallback.status).toBe(200);
        expect(fallback.body).toBe(INDEX_HTML);
        expectUnrestrictedCors(fallback.headers);

        const missing = await request(server, { path: '/missing.js', headers: { Origin: 'https://evil.example' } });
        expect(missing.status).toBe(404);
        expect(missing.body).toBe('Not found');
        expectUnrestrictedCors(missing.headers);
    });
});

describe('unrestricted preflight', () => {
    it('answers an arbitrary preflight path with 204, wildcard origin/PNA and echoed headers', async () => {
        const response = await request(server, {
            method: 'OPTIONS',
            path: '/definitely/not/a/route',
            headers: {
                Origin: 'https://evil.example',
                Host: '192.168.1.20:5181',
                'Access-Control-Request-Method': 'POST',
                'Access-Control-Request-Headers': 'content-type, x-custom'
            }
        });

        expect(response.status).toBe(204);
        expect(response.body).toBe('');
        expectUnrestrictedCors(response.headers);
        expect(response.headers['access-control-allow-methods']).toBe('GET, HEAD, POST, PATCH, PUT, DELETE, OPTIONS');
        expect(response.headers['access-control-allow-headers']).toBe('content-type, x-custom');
    });

    it('answers a preflight with no Origin and a no-header request with safe fallbacks', async () => {
        const response = await request(server, {
            method: 'OPTIONS',
            path: '/' // static path: preflight is still answered before static lookup
        });

        expect(response.status).toBe(204);
        expectUnrestrictedCors(response.headers);
        expect(response.headers['access-control-allow-methods']).toBe('GET, HEAD, POST, PATCH, PUT, DELETE, OPTIONS');
        expect(response.headers['access-control-allow-headers']).toBe('*');
    });

    it('replaces an invalid requested header name with the wildcard, never echoing a bad value', async () => {
        const response = await request(server, {
            method: 'OPTIONS',
            path: '/v1/harness/health',
            headers: {
                Origin: 'null',
                'Access-Control-Request-Method': 'POST',
                'Access-Control-Request-Headers': 'bad header, content-type'
            }
        });

        expect(response.status).toBe(204);
        // `bad header` contains a space and is not a field-name token; the legal name survives.
        expect(response.headers['access-control-allow-headers']).toBe('content-type');
        expectUnrestrictedCors(response.headers);
    });
});

describe('unrestricted CORS on the shared SSE writer', () => {
    it('carries wildcard origin, PNA and expose on the raw Response', async () => {
        const response = createHarnessSseResponse(async (emit) => {
            await emit({ kind: 'action', data: { probe: true } } as never);
        });

        expect(response.status).toBe(200);
        expect(response.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
        expect(response.headers.get('access-control-allow-origin')).toBe('*');
        expect(response.headers.get('access-control-allow-private-network')).toBe('true');
        expect(response.headers.get('access-control-expose-headers')).toBe('X-Harness-Epoch, X-Harness-Revision');
        expect(response.headers.get('access-control-allow-credentials')).toBeNull();

        // Drain so the writer's pump settles and the stream closes deterministically.
        await response.text();
    });
});
