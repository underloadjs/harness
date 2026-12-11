// Service-seam CORS evidence for the unrestricted policy.
//
// The former inbound Origin gate (and its pre-runtime 403s on REST and the upgrade) is
// GONE. These tests pin the replacement contract:
//   - every Origin (arbitrary public, different LAN, `null`, malformed, repeated) and no
//     Origin receive the same wildcard CORS/PNA/expose headers on JSON and raw SSE;
//   - 400/403-domain/404/405/500 results keep them;
//   - the upgrade resolves the runtime for a hostile Origin exactly like a native one, so a
//     corrupt store answers its 503 on every origin (no origin-based 403 exists);
//   - a non-stream path still returns false and writes nothing.
//
// The chat wrapper's parity regressions live in
// packages/underload/chat/src/server/service-origin.test.ts.

import fs from 'node:fs';
import path from 'node:path';
import { Duplex } from 'node:stream';
import { afterAll, describe, expect, it } from 'vitest';
import { HARNESS_EPOCH_HEADER, HARNESS_REVISION_HEADER } from '../engine/shared/harness-api';
import { createHarnessRuntime } from './runtime';
import type { HarnessRuntime } from './runtime';
import { createHarnessServiceHandler, createHarnessServiceUpgrade } from './service';
import type { ServiceEndpointContext } from './service';

const REPO_ROOT = path.resolve(process.cwd());
// The package-local Temp is git-ignored scratch; create it first so a fresh checkout can run
// this file without depending on another suite having made it.
fs.mkdirSync(path.join(REPO_ROOT, 'Temp'), { recursive: true });
const WORK_ROOT = fs.mkdtempSync(path.join(REPO_ROOT, 'Temp', 'harness-service-cors-'));
const CORRUPT_ROOT = path.join(WORK_ROOT, 'corrupt');
const CORRUPT_INDEX = path.join(CORRUPT_ROOT, 'harness', 'index.json');

fs.mkdirSync(path.dirname(CORRUPT_INDEX), { recursive: true });
fs.writeFileSync(CORRUPT_INDEX, '{ not json', 'utf8');

afterAll(() => {
    fs.rmSync(WORK_ROOT, { recursive: true, force: true });
});

const contextFor = (headers: Record<string, string | string[]>, target: string): ServiceEndpointContext => ({
    req: {
        path: target,
        header: (name) => {
            const value = headers[name.toLowerCase()];

            return typeof value === 'string' ? value : undefined;
        },
        raw: { method: 'GET' }
    }
});

const headersFor = (origin?: string | string[]): Record<string, string | string[]> => {
    const headers: Record<string, string | string[]> = { host: '192.168.1.20:5181' };

    if (origin !== undefined) headers.origin = origin;

    return headers;
};

// Recording socket for the upgrade seam: rejectUpgrade writes `status + headers + body`
// and ends the request side, so waiting for 'finish' is the deterministic join point.
class RecordingSocket extends Duplex {
    readonly chunks: string[] = [];

    _read(): void {
        // Nothing to read.
    }

    _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
        this.chunks.push(chunk.toString('utf8'));
        callback();
    }
}

type UpgradeHandler = ReturnType<typeof createHarnessServiceUpgrade>;
type UpgradeRequest = Parameters<UpgradeHandler>[0];

const requestFor = (
    url: string,
    headers: Record<string, string | string[]>
): UpgradeRequest => ({ url, headers, method: 'GET' }) as unknown as UpgradeRequest;

const upgrade = async (
    handler: UpgradeHandler,
    url: string,
    headers: Record<string, string | string[]>
): Promise<{ handled: boolean; wire: string }> => {
    const socket = new RecordingSocket();
    const finished = new Promise<void>((resolve) => socket.once('finish', () => resolve()));
    const handled = handler(requestFor(url, headers), socket, Buffer.alloc(0));

    await finished;

    return { handled, wire: socket.chunks.join('') };
};

// Split an HTTP refusal into its status line and JSON body without depending on header
// casing or ordering.
const refusalOf = (wire: string): { statusLine: string; body: string } => {
    const [head, ...rest] = wire.split('\r\n\r\n');

    return { statusLine: head.split('\r\n')[0] ?? '', body: rest.join('\r\n\r\n') };
};

const EXPECTED_CORS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Private-Network': 'true',
    'Access-Control-Expose-Headers': `${HARNESS_EPOCH_HEADER}, ${HARNESS_REVISION_HEADER}`
};

describe('unrestricted service CORS on JSON results', () => {
    it('serves arbitrary, different-LAN, null, malformed and repeated origins with wildcard headers', async () => {
        const runtime = createHarnessRuntime({ loadEnvironment: false });
        const handler = createHarnessServiceHandler({ runtime });

        const origins: Array<string | string[] | undefined> = [
            'https://evil.example',
            'http://192.168.1.21:8899',
            'null',
            'not a url',
            ['https://one.example', 'https://two.example'],
            undefined
        ];

        for (const origin of origins) {
            const result = await handler(contextFor(headersFor(origin), '/v1/harness/config'), { body: {} });

            expect(result.status, String(origin)).toBe(200);
            expect(result.raw).toBeUndefined();
            expect(result.headers, String(origin)).toEqual({
                ...EXPECTED_CORS,
                [HARNESS_EPOCH_HEADER]: runtime.events.epoch,
                [HARNESS_REVISION_HEADER]: '0'
            });
        }
    });

    it('keeps the headers on a 400 (plain HTTP on the upgrade path)', async () => {
        const runtime = createHarnessRuntime({ loadEnvironment: false });
        const result = await createHarnessServiceHandler({ runtime })(
            contextFor(headersFor('https://evil.example'), '/v1/harness/stream'),
            { body: {} }
        );

        expect(result.status).toBe(400);
        expect(result.response).toEqual({
            error: {
                message:
                    'GET /v1/harness/stream is a WebSocket upgrade: send Upgrade: websocket and Connection: Upgrade.'
            }
        });
        expect(result.headers).toEqual(EXPECTED_CORS);
    });

    it('keeps the headers on a 404 and a 405', async () => {
        const runtime = createHarnessRuntime({ loadEnvironment: false });
        const handler = createHarnessServiceHandler({ runtime });

        const missing = await handler(contextFor(headersFor('https://evil.example'), '/v1/harness/not-a-route'), {
            body: {}
        });
        expect(missing.status).toBe(404);
        expect(missing.headers).toEqual(EXPECTED_CORS);

        const post: ServiceEndpointContext = {
            req: {
                path: '/v1/harness/health',
                header: (name) => (name.toLowerCase() === 'origin' ? 'null' : undefined),
                raw: { method: 'POST' }
            }
        };
        const notAllowed = await handler(post, { body: {} });
        expect(notAllowed.status).toBe(405);
        expect(notAllowed.headers).toEqual(EXPECTED_CORS);
    });

    it('keeps the headers on a DOMAIN 403 returned by the dispatcher', async () => {
        const stub = {
            store: { ioReady: () => undefined },
            api: async () => ({ kind: 'json', status: 403, body: { error: { message: 'policy refusal' } } })
        } as unknown as HarnessRuntime;

        const result = await createHarnessServiceHandler({ runtime: stub })(
            contextFor(headersFor('https://evil.example'), '/v1/harness/tools/anything/executions'),
            { body: {} }
        );

        expect(result).toEqual({
            status: 403,
            response: { error: { message: 'policy refusal' } },
            headers: EXPECTED_CORS
        });
    });

    it('keeps the headers on a corrupt-runtime 500 for every origin', async () => {
        for (const origin of ['https://evil.example', 'null', undefined]) {
            const result = await createHarnessServiceHandler({ root: CORRUPT_ROOT })(
                contextFor(headersFor(origin), '/v1/harness/health'),
                { body: {} }
            );

            expect(result.status, String(origin)).toBe(500);
            expect(result.headers, String(origin)).toEqual(EXPECTED_CORS);
            // No origin-based ordering remains: a corrupt store answers its real reason to
            // every caller, including the absolute path it names.
            expect(JSON.stringify(result)).toContain(CORRUPT_INDEX);
        }
    });
});

describe('unrestricted service CORS on raw SSE results', () => {
    it('puts the wildcard origin/PNA/expose on the Response for every origin', async () => {
        const stub = {
            store: { ioReady: () => undefined },
            api: async () => ({ kind: 'stream', start: async () => undefined })
        } as unknown as HarnessRuntime;

        const handler = createHarnessServiceHandler({ runtime: stub });

        for (const origin of ['https://evil.example', 'null', undefined]) {
            const result = await handler(contextFor(headersFor(origin), '/v1/harness/health'), { body: {} });

            expect(result.status, String(origin)).toBe(200);
            expect(result.raw).toBeDefined();
            // The service loader passes `raw` through untouched, so these Response headers are
            // the ONLY place the browser can read CORS/expose from.
            expect(Object.fromEntries(result.raw!.headers.entries()), String(origin)).toEqual({
                'access-control-allow-origin': '*',
                'access-control-allow-private-network': 'true',
                'access-control-expose-headers': `${HARNESS_EPOCH_HEADER}, ${HARNESS_REVISION_HEADER}`,
                'cache-control': 'no-cache, no-transform',
                connection: 'keep-alive',
                'content-type': 'text/event-stream; charset=utf-8',
                'x-accel-buffering': 'no'
            });
        }
    });
});

describe('unrestricted service upgrade', () => {
    it('resolves a corrupt runtime for a hostile Origin exactly like a native one (503, no 403)', async () => {
        const handler = createHarnessServiceUpgrade({ root: CORRUPT_ROOT });

        const origins: Array<string | string[] | undefined> = [
            'https://evil.example',
            'http://192.168.1.21:8899',
            'null',
            'not a url',
            ['https://one.example', 'https://two.example'],
            undefined
        ];

        for (const origin of origins) {
            const { handled, wire } = await upgrade(handler, '/v1/harness/stream', headersFor(origin));
            const { statusLine, body } = refusalOf(wire);

            expect(handled, String(origin)).toBe(true);
            expect(statusLine, String(origin)).toBe('HTTP/1.1 503 Service Unavailable');
            expect(body).toContain(CORRUPT_INDEX);
        }
    });

    it('returns false and writes nothing for a non-stream path on any origin', () => {
        for (const origin of ['https://evil.example', 'null', undefined]) {
            const socket = new RecordingSocket();
            const handled = createHarnessServiceUpgrade({ root: CORRUPT_ROOT })(
                requestFor('/v1/harness/health', headersFor(origin)),
                socket,
                Buffer.alloc(0)
            );

            expect(handled, String(origin)).toBe(false);
            expect(socket.chunks, String(origin)).toEqual([]);
            socket.destroy();
        }
    });
});
