// Service-seam origin evidence for T5/V3 findings F2 and F3.
//
// The harness adapter's REST gate used to run before runtime work, but the UPGRADE hook
// resolved the root-keyed runtime first: with a corrupt database a foreign Origin got a
// readable 503 naming the absolute store path instead of the generic policy 403. These
// tests pin the ordering (same shared predicate as REST), the no-path-leak property, the
// allowed/native compatibility, and the new CORS expose stamp on JSON and raw SSE
// responses. The chat wrapper's parity regressions live in
// packages/underload/chat/src/server/service-origin.test.ts.

import fs from 'node:fs';
import path from 'node:path';
import { Duplex } from 'node:stream';
import { afterAll, describe, expect, it } from 'vitest';
import { HARNESS_EPOCH_HEADER, HARNESS_REVISION_HEADER } from '../engine/shared/harness-api';
import { createHarnessRuntime } from './runtime';
import type { HarnessRuntime } from './runtime';
import {
    createHarnessServiceHandler,
    createHarnessServiceUpgrade,
    decideServiceOrigin,
    refuseServiceUpgradeOrigin
} from './service';
import type { ServiceEndpointContext } from './service';

const REPO_ROOT = path.resolve(process.cwd());
const WORK_ROOT = fs.mkdtempSync(path.join(REPO_ROOT, 'Temp', 'harness-service-origin-'));
const CORRUPT_ROOT = path.join(WORK_ROOT, 'corrupt');
const CORRUPT_INDEX = path.join(CORRUPT_ROOT, 'harness', 'index.json');
const CROSS_ORIGIN_UPGRADE_BODY = JSON.stringify({
    error: { message: 'Cross-origin stream upgrades are not allowed.' }
});

fs.mkdirSync(path.dirname(CORRUPT_INDEX), { recursive: true });
fs.writeFileSync(CORRUPT_INDEX, '{ not json', 'utf8');

afterAll(() => {
    fs.rmSync(WORK_ROOT, { recursive: true, force: true });
});

const contextFor = (headers: Record<string, string>, target: string): ServiceEndpointContext => ({
    req: {
        path: target,
        header: (name) => headers[name.toLowerCase()],
        raw: { method: 'GET' }
    }
});

const headersFor = (origin?: string): Record<string, string> => {
    const headers: Record<string, string> = { host: '192.168.1.20:5181' };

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

describe('harness service origin ordering', () => {
    it('answers a foreign Origin on a corrupt REST store with the exact policy 403 and no store path', async () => {
        const result = await createHarnessServiceHandler({ root: CORRUPT_ROOT })(
            contextFor(headersFor('https://evil.example'), '/v1/harness/health'),
            { body: {} }
        );

        // The whole result: no headers, unlike the allowed-origin runtime failure below.
        expect(result).toEqual({
            status: 403,
            response: { error: { message: 'Cross-origin requests are not allowed.' } }
        });
        // A corrupt store would throw a message containing CORRUPT_ROOT if it were touched.
        expect(JSON.stringify(result)).not.toContain(CORRUPT_ROOT);
    });

    it('rejects a foreign upgrade Origin before runtime creation, with no path leak', async () => {
        const { handled, wire } = await upgrade(
            createHarnessServiceUpgrade({ root: CORRUPT_ROOT }),
            '/v1/harness/stream',
            headersFor('https://evil.example')
        );
        const { statusLine, body } = refusalOf(wire);

        expect(handled).toBe(true);
        expect(statusLine).toBe('HTTP/1.1 403 Forbidden');
        expect(body).toBe(CROSS_ORIGIN_UPGRADE_BODY);
        expect(wire.includes(CORRUPT_ROOT)).toBe(false);
    });

    it('treats a repeated Origin header as present-but-malformed, not as absent', async () => {
        const { handled, wire } = await upgrade(
            createHarnessServiceUpgrade({ root: CORRUPT_ROOT }),
            '/v1/harness/stream',
            {
                host: '192.168.1.20:5181',
                origin: ['http://192.168.1.20:8899', 'https://evil.example']
            }
        );
        const { statusLine, body } = refusalOf(wire);

        expect(handled).toBe(true);
        expect(statusLine).toBe('HTTP/1.1 403 Forbidden');
        expect(body).toBe(CROSS_ORIGIN_UPGRADE_BODY);
        expect(wire.includes(CORRUPT_ROOT)).toBe(false);
    });

    it('still resolves a corrupt runtime for allowed same-host and native upgrades (503 convention preserved)', async () => {
        const handler = createHarnessServiceUpgrade({ root: CORRUPT_ROOT });

        for (const headers of [
            headersFor('http://192.168.1.20:8899'),
            { host: '192.168.1.20:5181' } as Record<string, string | string[]>
        ]) {
            const { handled, wire } = await upgrade(handler, '/v1/harness/stream', headers);
            const { statusLine, body } = refusalOf(wire);
            const message = (JSON.parse(body) as { error: { message: string } }).error.message;

            expect(handled).toBe(true);
            expect(statusLine).toBe('HTTP/1.1 503 Service Unavailable');
            // The allowed/native path reaches the SAME pre-existing failure convention:
            // the real message naming the corrupt file. This is what makes the 403 above
            // proof that runtime creation did not run for a hostile Origin.
            expect(message.slice(0, CORRUPT_INDEX.length)).toBe(CORRUPT_INDEX);
        }
    });

    it('returns false and writes nothing for a non-stream path even with a hostile Origin', () => {
        const socket = new RecordingSocket();
        const handled = createHarnessServiceUpgrade({ root: CORRUPT_ROOT })(
            requestFor('/v1/harness/health', headersFor('https://evil.example')),
            socket,
            Buffer.alloc(0)
        );

        expect(handled).toBe(false);
        expect(socket.chunks).toEqual([]);
        socket.destroy();
    });
});

describe('harness service exposed headers', () => {
    it('adds the expose stamp beside the dispatcher epoch/revision headers for an allowed Origin', async () => {
        const runtime = createHarnessRuntime({ loadEnvironment: false });
        const handler = createHarnessServiceHandler({ runtime });
        const allowed = await handler(
            contextFor(headersFor('http://192.168.1.20:8899'), '/v1/harness/config'),
            { body: {} }
        );

        expect(allowed.status).toBe(200);
        expect(allowed.raw).toBeUndefined();
        expect(allowed.headers).toEqual({
            'Access-Control-Expose-Headers': `${HARNESS_EPOCH_HEADER}, ${HARNESS_REVISION_HEADER}`,
            [HARNESS_EPOCH_HEADER]: runtime.events.epoch,
            [HARNESS_REVISION_HEADER]: '0'
        });

        const native = await handler(
            contextFor(headersFor(), '/v1/harness/config'),
            { body: {} }
        );

        // No-Origin callers have no CORS response to expose anything on: the contract
        // headers are byte-identical to the pre-change shape.
        expect(native.status).toBe(200);
        expect(native.headers).toEqual({
            [HARNESS_EPOCH_HEADER]: runtime.events.epoch,
            [HARNESS_REVISION_HEADER]: '0'
        });
    });

    it('keeps the denied result header-free', async () => {
        const runtime = createHarnessRuntime({ loadEnvironment: false });
        const result = await createHarnessServiceHandler({ runtime })(
            contextFor(headersFor('https://evil.example'), '/v1/harness/config'),
            { body: {} }
        );

        expect(result).toEqual({
            status: 403,
            response: { error: { message: 'Cross-origin requests are not allowed.' } }
        });
        expect(result.headers).toBeUndefined();
    });

    it('puts the same expose stamp on the raw SSE Response, and only for an allowed Origin', async () => {
        const stub = {
            store: { ioReady: () => undefined },
            api: async () => ({ kind: 'stream', start: async () => undefined })
        } as unknown as HarnessRuntime;

        const handler = createHarnessServiceHandler({ runtime: stub });
        const allowed = await handler(
            contextFor(headersFor('http://192.168.1.20:8899'), '/v1/harness/health'),
            { body: {} }
        );

        expect(allowed.status).toBe(200);
        expect(allowed.raw).toBeDefined();
        // The service loader passes `raw` through untouched, so these Response headers are
        // the ONLY place the browser can read the expose list from.
        expect(Object.fromEntries(allowed.raw!.headers.entries())).toEqual({
            'access-control-expose-headers': `${HARNESS_EPOCH_HEADER}, ${HARNESS_REVISION_HEADER}`,
            'cache-control': 'no-cache, no-transform',
            connection: 'keep-alive',
            'content-type': 'text/event-stream; charset=utf-8',
            'x-accel-buffering': 'no'
        });

        const native = await handler(
            contextFor(headersFor(), '/v1/harness/health'),
            { body: {} }
        );

        expect(Object.fromEntries(native.raw!.headers.entries())).toEqual({
            'cache-control': 'no-cache, no-transform',
            connection: 'keep-alive',
            'content-type': 'text/event-stream; charset=utf-8',
            'x-accel-buffering': 'no'
        });
    });
});

// The optional EXACT-origin allowlist chat's facade passes for its configured dashboard. A
// caller that omits it must stay on the historical policy; a supplied list only adds full
// scheme+host+port equality and is applied identically to REST and the upgrade pre-gate.
describe('harness service exact-origin allowlist', () => {
    const DASHBOARD = 'https://dashboard.example';
    const ALLOW = [DASHBOARD];

    it('accepts the configured origin only when the exact allowlist is supplied', () => {
        const context = contextFor(headersFor(DASHBOARD), '/v1/chat-assistant/conversations');

        // Old caller: unchanged generic policy 403 (the host is a different name).
        expect(decideServiceOrigin(context)).toEqual({
            allowed: false,
            result: {
                status: 403,
                response: { error: { message: 'Cross-origin requests are not allowed.' } }
            }
        });

        expect(decideServiceOrigin(context, ALLOW)).toEqual({ allowed: true, origin: DASHBOARD });
        // URL normalization, same as the shared predicate: case/default port are one origin.
        expect(
            decideServiceOrigin(contextFor(headersFor('https://DASHBOARD.example:443'), '/v1/chat-assistant/models'), ALLOW)
        ).toEqual({ allowed: true, origin: 'https://DASHBOARD.example:443' });
    });

    it('keeps wrong scheme/port, lookalikes, and path-shaped configuration denied', () => {
        const denied = {
            allowed: false,
            result: {
                status: 403,
                response: { error: { message: 'Cross-origin requests are not allowed.' } }
            }
        };
        const targets = [
            'http://dashboard.example',
            'https://dashboard.example:8443',
            'https://dashboard.example.attacker.test'
        ];

        for (const origin of targets) {
            expect(decideServiceOrigin(contextFor(headersFor(origin), '/v1/chat-assistant/models'), ALLOW)).toEqual(denied);
        }

        // A configured URL is not an origin and must not be normalized down to one.
        expect(
            decideServiceOrigin(
                contextFor(headersFor(DASHBOARD), '/v1/chat-assistant/models'),
                ['https://dashboard.example/app']
            )
        ).toEqual(denied);
    });

    it('applies the same allowlist to the upgrade pre-gate before any runtime work', () => {
        const before = new RecordingSocket();
        const refused = refuseServiceUpgradeOrigin(
            requestFor('/v1/chat-assistant/stream', headersFor(DASHBOARD)),
            before
        );

        expect(refused).toBe(true);
        expect(refusalOf(before.chunks.join('')).statusLine).toBe('HTTP/1.1 403 Forbidden');
        before.destroy();

        const after = new RecordingSocket();
        const allowed = refuseServiceUpgradeOrigin(
            requestFor('/v1/chat-assistant/stream', headersFor(DASHBOARD)),
            after,
            ALLOW
        );

        expect(allowed).toBe(false);
        expect(after.chunks).toEqual([]);
        after.destroy();
    });

    it('keeps native (no Origin) service calls allowed beside an allowlist', () => {
        expect(decideServiceOrigin(contextFor(headersFor(), '/v1/chat-assistant/conversations'), ALLOW)).toEqual({
            allowed: true,
            origin: undefined
        });
    });
});
