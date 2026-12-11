// The unrestricted contract, checked against the canonical spec AND the runtime constants.
//
// Why this file exists: the swagger/generated contract and the runtime drifted once
// already. The runtime had already removed upload/result-reference caps and the 100-row
// page ceiling, while the spec still published `maxItems: 4`, `maxItems: 16`,
// `maxItems: 100`, a 200,000-character submit bound, 4 MiB/8 MiB attachment bounds, and
// an Origin gate. `generate-harness-contract.ts --check` only proves the generated TS is
// byte-identical to the spec; it cannot notice that the spec is wrong about the build.
// These assertions therefore read the spec directly and compare the relevant constants
// with the runtime's own exported limits.
//
// Cross-references:
//   - ../harness-server.swagger.yaml - the canonical contract this test reads
//   - ./engine/shared/harness-api.ts  - generated REST types + HARNESS_SERVICE_LIMITS
//   - ./engine/shared/harness-stream.ts - generated stream types + limits
//   - ./engine/shared/attachments.ts  - MAX_ATTACHMENT* upload-profile constants
//   - ./engine/shared/agent-results.ts - MAX_AGENT_REFERENCES
//   - ./server/references.test.ts / ./server/attachments.test.ts - the HTTP roundtrip proof

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

import { MAX_AGENT_REFERENCES } from './engine/shared/agent-results';
import {
    MAX_ATTACHMENT_BYTES,
    MAX_ATTACHMENTS_PER_TURN,
    MAX_TOTAL_ATTACHMENT_BYTES
} from './engine/shared/attachments';
import { HARNESS_PAGE_LIMIT, HARNESS_SERVICE_LIMITS } from './engine/shared/harness-api';
import { HARNESS_WS_STREAM_LIMITS } from './engine/shared/harness-stream';

const SPEC_PATH = join(dirname(fileURLToPath(import.meta.url)), 'harness-server.swagger.yaml');
const spec = parse(readFileSync(SPEC_PATH, 'utf8')) as any;

const schema = (name: string): any => spec.components.schemas[name];

// Every page shape that returns `items`. The page limit is unbounded at runtime, so a
// published `maxItems: 100` would make the contract reject a response the server can
// actually produce.
const PAGE_SCHEMAS = [
    'HarnessCardPage',
    'AgentSummaryPage',
    'PluginSummaryPage',
    'ToolSummaryPage',
    'SessionSummaryPage',
    'SessionToolPage',
    'QueuedTaskPage',
    'CommandPage',
    'ThreadSummaryPage',
    'TranscriptMessagePage',
    'TurnEventPage',
    'TurnSummaryPage'
] as const;

describe('the public submit contract has no attachment or reference count cap', () => {
    it('omits maxItems from SubmitTaskRequest attachments and references', () => {
        const submit = schema('SubmitTaskRequest').properties;

        expect(submit.attachments.maxItems).toBeUndefined();
        expect(submit.references.maxItems).toBeUndefined();
        // The runtime's own constants are the unrestricted sentinel, not merely larger.
        expect(MAX_ATTACHMENTS_PER_TURN).toBe(Number.MAX_SAFE_INTEGER);
        expect(MAX_ATTACHMENT_BYTES).toBe(Number.MAX_SAFE_INTEGER);
        expect(MAX_TOTAL_ATTACHMENT_BYTES).toBe(Number.MAX_SAFE_INTEGER);
        expect(MAX_AGENT_REFERENCES).toBe(Number.MAX_SAFE_INTEGER);
    });

    it('keeps the REST response resources equally uncapped', () => {
        // Every emitted resource a submit can reach. A cap here would make a valid
        // recorded turn invalid on read even though the write was accepted.
        expect(schema('ThreadResource').allOf[1].properties.references.maxItems).toBeUndefined();
        expect(schema('SteerRecord').properties.references.maxItems).toBeUndefined();
        expect(schema('TurnResource').properties.references.maxItems).toBeUndefined();
        expect(schema('TurnResource').properties.attachments.maxItems).toBeUndefined();
        expect(schema('DisplaySteerSummary').properties.references.maxItems).toBeUndefined();
        expect(schema('TurnSummary').properties.references.maxItems).toBeUndefined();
        expect(schema('TurnSummary').properties.attachments.maxItems).toBeUndefined();
        // The display projection emits one block row per recorded block, unbounded.
        expect(schema('TurnSummary').properties.blocks.maxItems).toBeUndefined();
        // The USER transcript variant carries upload attachments, so it is unbounded too.
        expect(schema('HarnessMessage').oneOf[1].properties.attachments.maxItems).toBeUndefined();
        // The TOOL variant keeps the trusted download profile's 4-file aggregate bound.
        expect(schema('HarnessMessage').oneOf[3].properties.attachments.maxItems).toBe(4);
        // Steer audit records keep their real 64-entry ring budget.
        expect(schema('TurnResource').properties.steers.maxItems).toBe(64);
        expect(schema('TurnSummary').properties.steers.maxItems).toBe(64);
    });
});

describe('the page limit has no 100-row ceiling', () => {
    it('publishes the same unbounded maximum the runtime resolves', () => {
        expect(HARNESS_PAGE_LIMIT).toEqual({ min: 1, default: 25, max: 9007199254740991 });
        expect(HARNESS_SERVICE_LIMITS.page_limit_default).toBe(25);
        expect(HARNESS_SERVICE_LIMITS.page_limit_max).toBe(Number.MAX_SAFE_INTEGER);

        const serviceLimits = schema('ServiceLimits').properties;
        expect(serviceLimits.page_limit_default.maximum).toBeUndefined();
        expect(serviceLimits.page_limit_max.maximum).toBe(Number.MAX_SAFE_INTEGER);
        expect(spec.components.parameters.Limit.schema.maximum).toBe(Number.MAX_SAFE_INTEGER);
    });

    it('omits the stale maxItems: 100 from every page item array', () => {
        for (const name of PAGE_SCHEMAS) {
            expect(schema(name).allOf[1].properties.items.maxItems, name).toBeUndefined();
        }
    });
});

describe('submit prose and the 413 model describe the current build', () => {
    it('does not claim a 200,000-character input, 4 MiB/8 MiB media, or a 16-reference bound', () => {
        const taskDescription = spec.paths['/v1/harness/sessions/{session_id}/tasks'].post.description;
        const payloadTooLarge = spec.components.responses.PayloadTooLarge.description;

        expect(taskDescription).not.toContain('200,000 characters');
        expect(taskDescription).not.toContain('more than 16');
        expect(taskDescription).not.toContain('4,194,304');
        expect(taskDescription).not.toContain('8,388,608');
        expect(payloadTooLarge).not.toContain('200,000 characters');
        expect(payloadTooLarge).not.toContain('4,194,304');
        expect(payloadTooLarge).not.toContain('8,388,608');
        expect(payloadTooLarge).toContain('NO content bound');
    });

    it('keeps the meaningful download/tool budgets that were not removed', () => {
        // The public upload profile is unbounded, but the download profile's own ceilings
        // remain contract (the aggregate block bound is the 4 in HarnessMessage.oneOf[3]).
        expect(schema('HarnessMessage').oneOf[3].properties.attachments.maxItems).toBe(4);
        expect(HARNESS_SERVICE_LIMITS.steer_records).toBe(64);
        expect(HARNESS_SERVICE_LIMITS.pending_actions).toBe(10);
        expect(HARNESS_SERVICE_LIMITS.created_tools).toBe(32);
        expect(HARNESS_SERVICE_LIMITS.tool_result_bytes).toBe(32768);
    });
});

describe('the public transport has no Origin gate', () => {
    it('states wildcard/no-rejection semantics on REST and WebSocket', () => {
        const authentication = spec.info.description;
        const forbidden = spec.components.responses.Forbidden.description;
        const handshake = spec.paths['/v1/harness/stream'].get['x-websocket'].handshake.authentication;

        for (const text of [authentication, forbidden, handshake]) {
            // Old claims: a host gate refusing cross-origin requests, or a required
            // client-hint header. The new text may (and does) say "NO Origin gate", so
            // the assertions target the stale refusal/header claims, not the phrase.
            expect(text).not.toContain("host's Origin gate");
            expect(text).not.toContain('refuses a cross-origin');
            expect(text).not.toContain('Cross-origin requests are not allowed');
            expect(text).not.toContain('Origin check for its own browser client');
        }

        expect(authentication).toContain('NO Origin gate');
        expect(authentication).toContain('Access-Control-Allow-Origin: *');
        expect(forbidden).toContain('NO Origin gate');
        expect(handshake).toContain('accepted from every Origin');
    });

    it('has no policy close code that only a custom embedder could produce', () => {
        const closeCodes = spec.paths['/v1/harness/stream'].get['x-websocket'].close_codes as Array<{
            code: number;
            meaning: string;
        }>;

        expect(closeCodes.some((entry) => entry.code === 1008)).toBe(false);
        expect(closeCodes.some((entry) => entry.meaning.includes('Origin'))).toBe(false);
    });

    it('publishes the same unbounded default stream budgets the runtime ships', () => {
        expect(HARNESS_WS_STREAM_LIMITS.subscriptions_per_connection).toBe(Number.MAX_SAFE_INTEGER);
        expect(HARNESS_WS_STREAM_LIMITS.client_messages_per_second).toBe(Number.MAX_SAFE_INTEGER);
        expect(HARNESS_WS_STREAM_LIMITS.max_client_frame_bytes).toBe(Number.MAX_SAFE_INTEGER);
        // Frame-shape and server-output budgets stay real and fixed.
        expect(HARNESS_WS_STREAM_LIMITS.max_server_frame_bytes).toBe(65536);
        expect(HARNESS_WS_STREAM_LIMITS.ops_per_update_frame).toBe(32);
        expect(HARNESS_WS_STREAM_LIMITS.events_per_update_frame).toBe(16);
        expect(HARNESS_WS_STREAM_LIMITS.ids_per_invalidation_frame).toBe(64);
    });
});
