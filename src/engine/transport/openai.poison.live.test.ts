// Live check (not part of the committed suite): the exact transcript shape that
// killed thread IT3 — an assistant tool call whose `arguments` were cut off by the
// output-token ceiling — replayed through the REAL transport against the running
// local provider. Before the wire guard this request answered
// `500 {"error":"Internal Server Error"}`; the transport now repairs `arguments`
// at the wire boundary while the transcript keeps the raw text.
import { describe, expect, it } from 'vitest';
import { openAICompatible } from '../index';
import type { HarnessMessage, HarnessStreamEvent } from '../index';

const BASE_URL = 'http://localhost:8800/providers/private/v1';
const MODEL = 'local/basalt';

// This is the only test in the package that talks to a real server, and the point
// of it is the SERVER's behaviour (a stubbed transport cannot 500 on us). It is a
// NON-DEFAULT live check: the committed suite must stay offline and deterministic,
// so nothing is dialled unless the operator opts in with
// `UNDERLOAD_HARNESS_LIVE=1`. When opted in, the readiness probe is still bounded by
// an AbortSignal (a dev service on 8800 can accept connections without answering;
// the old unbounded module-top-level fetch hung collection outside testTimeout).
// Run `UNDERLOAD_HARNESS_LIVE=1 yarn vitest run src/engine/transport/openai.poison.live.test.ts`
// against a live endpoint to confirm the wire guard actually clears the failure.
const liveOptIn = process.env.UNDERLOAD_HARNESS_LIVE === '1';
const providerUp = liveOptIn
    ? await fetch(`${BASE_URL}/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1 }),
          signal: AbortSignal.timeout(5_000)
      })
          .then((response) => response.ok)
          .catch(() => false)
    : false;

// The 32,450-character unterminated string from journal line 86565, verbatim shape.
const POISON = '{"command":"echo ' + '0123456789'.repeat(3244);

describe.skipIf(!providerUp)('live provider: replaying a truncated tool call', () => {
    it('does not 500 when the history carries the poison arguments', async () => {
        const messages: HarnessMessage[] = [
            { role: 'user', content: 'Reply with exactly OK.' },
            {
                role: 'assistant',
                content: '',
                toolCalls: [{ id: 'call_poison', name: 'shell', arguments: POISON }]
            },
            {
                role: 'tool',
                toolCallId: 'call_poison',
                name: 'shell',
                content: 'Tool "shell" received malformed JSON arguments: Unterminated string.'
            },
            { role: 'user', content: 'Reply with exactly OK.' }
        ];

        const events: HarnessStreamEvent[] = [];
        const stream = openAICompatible({ baseURL: BASE_URL, apiKey: 'test' });

        for await (const event of stream({ model: MODEL, messages })) {
            events.push(event);
        }

        const terminal = events.at(-1);

        // The transcript still holds the broken text: the guard is wire-only.
        expect((messages[1] as { toolCalls: [{ arguments: string }] }).toolCalls[0].arguments).toBe(
            POISON
        );

        // And the provider answered instead of failing the whole request.
        expect(terminal?.type).toBe('done');
    }, 60_000);
});
