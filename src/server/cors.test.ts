// Real-listener CORS evidence for the standalone harness API (T3/R6).
//
// The dashboard performs direct REST calls from a static page, so the Node adapter
// must answer browser CORS itself: an allowed Origin is reflected (never `*`), the
// epoch/revision headers are exposed, PNA is allowed, and an OPTIONS preflight is
// answered before dispatch. A foreign Origin must still see the service mount's 403
// policy message and no ACAO.
//
// The requests use node:http rather than fetch on purpose: the LAN cases need to send
// a Host header that differs from the socket's 127.0.0.1 address (the same trick a
// reverse proxy/real dashboard produces), and undici may not let us override Host.
// The server is the REAL `startHarnessServer`, not a mocked handler.
//
// SSE: the only dispatcher route that still returns `kind: 'stream'` is thread
// regenerate, which needs a live thread and provider fixture. The adapter stamps the
// allow headers before dispatch by construction; that code path is shared with every
// error response below, so it is not re-proven here with a fragile setup.

import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarnessServer, type HarnessServer } from './start';

let server: HarnessServer;

beforeAll(async () => {
    server = await startHarnessServer({ port: 0, staticRoot: null });
});

afterAll(async () => {
    await server.close();
});

type ProbeResponse = { status: number; headers: http.IncomingHttpHeaders; body: string };

const request = (options: {
    method?: string;
    path?: string;
    headers?: Record<string, string>;
}): Promise<ProbeResponse> =>
    new Promise<ProbeResponse>((resolve, reject) => {
        const outgoing = http.request(
            {
                host: '127.0.0.1',
                port: server.port,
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
        outgoing.end();
    });

describe('standalone API CORS', () => {
    it('reflects an allowed same-hostname cross-port Origin and exposes the harness headers', async () => {
        const response = await request({
            headers: { Origin: 'http://192.168.1.20:8899', Host: '192.168.1.20:5181' }
        });

        expect(response.status).toBe(200);
        // Exact reflection, not `*`: the no-auth API stays readable only by the origin the
        // shared predicate accepted. No Allow-Credentials is set anywhere.
        expect(response.headers['access-control-allow-origin']).toBe('http://192.168.1.20:8899');
        expect(response.headers['access-control-allow-private-network']).toBe('true');
        expect(response.headers['access-control-expose-headers']).toBe('X-Harness-Epoch, X-Harness-Revision');
        expect(response.headers.vary).toBe('Origin');
        expect(response.headers['access-control-allow-credentials']).toBeUndefined();
    });

    it('rejects a different hostname with the policy 403 and no ACAO', async () => {
        const response = await request({
            headers: { Origin: 'http://192.168.1.21:8899', Host: '192.168.1.20:5181' }
        });

        expect(response.status).toBe(403);
        expect(response.body).toBe(JSON.stringify({ error: { message: 'Cross-origin requests are not allowed.' } }));
        expect(response.headers['access-control-allow-origin']).toBeUndefined();
        expect(response.headers['access-control-expose-headers']).toBeUndefined();
        expect(response.headers['access-control-allow-private-network']).toBeUndefined();
        // Vary is still emitted on the refusal so a shared cache cannot reuse it.
        expect(response.headers.vary).toBe('Origin');
    });

    it('answers an allowed preflight with 204, methods, echoed headers and preflight Vary', async () => {
        const response = await request({
            method: 'OPTIONS',
            headers: {
                Origin: 'http://192.168.1.20:8899',
                Host: '192.168.1.20:5181',
                'Access-Control-Request-Method': 'POST',
                'Access-Control-Request-Headers': 'content-type, x-custom'
            }
        });

        expect(response.status).toBe(204);
        expect(response.body).toBe('');
        expect(response.headers['access-control-allow-origin']).toBe('http://192.168.1.20:8899');
        expect(response.headers['access-control-allow-methods']).toBe('GET, POST, PATCH, PUT, DELETE, OPTIONS');
        // The browser's requested names are echoed, not replaced with a wildcard that
        // would not cover e.g. Authorization on a credential-bearing request.
        expect(response.headers['access-control-allow-headers']).toBe('content-type, x-custom');
        expect(response.headers['access-control-allow-private-network']).toBe('true');
        expect(response.headers['access-control-expose-headers']).toBe('X-Harness-Epoch, X-Harness-Revision');
        expect(response.headers.vary).toBe('Origin, Access-Control-Request-Method, Access-Control-Request-Headers');
    });

    it('refuses a foreign preflight with 403 and no CORS headers', async () => {
        const response = await request({
            method: 'OPTIONS',
            headers: {
                Origin: 'https://evil.example',
                Host: '127.0.0.1:5181',
                'Access-Control-Request-Method': 'POST'
            }
        });

        expect(response.status).toBe(403);
        expect(response.headers['access-control-allow-origin']).toBeUndefined();
        expect(response.headers['access-control-allow-methods']).toBeUndefined();
        expect(response.headers['access-control-allow-headers']).toBeUndefined();
    });

    it('keeps a no-Origin request unchanged and emits only the cache-separating Vary', async () => {
        const response = await request({});

        expect(response.status).toBe(200);
        // The epoch is generated per process; pin the exact known fields and the
        // serialized prefix rather than pretending the clock value is deterministic.
        expect(Object.keys(JSON.parse(response.body) as Record<string, unknown>).sort()).toEqual([
            'epoch',
            'ok',
            'sessions'
        ]);
        expect(response.body.startsWith('{"ok":true,"sessions":0,"epoch":"')).toBe(true);
        expect(response.headers['access-control-allow-origin']).toBeUndefined();
        expect(response.headers['access-control-expose-headers']).toBeUndefined();
        expect(response.headers.vary).toBe('Origin');
    });

    it('keeps the allow headers on an allowed-origin error response', async () => {
        const response = await request({
            path: '/v1/harness/not-a-route',
            headers: { Origin: 'http://localhost:8899', Host: `127.0.0.1:${server.port}` }
        });

        expect(response.status).toBe(404);
        expect(JSON.parse(response.body)).toEqual({
            error: { message: 'Unknown API route: GET /v1/harness/not-a-route' }
        });
        // The headers were stamped before dispatch, so the JSON error arm cannot lose them.
        expect(response.headers['access-control-allow-origin']).toBe('http://localhost:8899');
        expect(response.headers['access-control-allow-private-network']).toBe('true');
        expect(response.headers['access-control-expose-headers']).toBe('X-Harness-Epoch, X-Harness-Revision');
        expect(response.headers.vary).toBe('Origin');
    });

    it('leaves non-API paths outside the CORS gate', async () => {
        const response = await request({
            path: '/asset.js',
            headers: { Origin: 'https://evil.example', Host: '127.0.0.1:5181' }
        });

        expect(response.status).toBe(404);
        expect(response.body).toBe('Not found');
        expect(response.headers['access-control-allow-origin']).toBeUndefined();
        expect(response.headers['access-control-expose-headers']).toBeUndefined();
        expect(response.headers.vary).toBeUndefined();
    });
});
