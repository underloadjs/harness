// Shared OUTBOUND origin helpers for the harness browser client.
//
// This module used to also carry an INBOUND request-origin gate shared by the server
// adapters. That gate is deliberately deleted: the server product decision is that every
// Origin is allowed on every path/listener, so there is no request-side predicate to share.
// The server's actual-response policy lives in `src/server/cors.ts` (literal `*`, no
// reflection) and the WebSocket mount accepts every Origin by default.
//
// What remains here is outbound/runtime trust:
//   - isTrustedRuntimeOrigin — decides which ABSOLUTE API root a runtime source
//     (?apiRoot= or an injected __HARNESS_CONFIG__/meta value) may use. The UI
//     posts the saved provider key to that root, so an arbitrary origin there
//     would be a credential-exfiltration path;
//   - isPagesHostname / isPagesOrigin — the GitHub Pages static-deployment detection
//     (no API on its own origin, so it dials a local/LAN chain instead).
//
// Loopback is matched by URL.hostname, never by string prefix: values such as
// "http://127.0.0.1.evil.test" or "http://localhost.attacker.test" must not
// pass. `URL.hostname` keeps IPv6 brackets, hence '[::1]'; the bare '::1' form
// is accepted defensively. This module is transport-free (no node: imports) so
// the browser bundle can include it without pulling server dependencies.
//
// Cross-references:
//   - ../../server/cors.ts — the server's unrestricted CORS policy (NOT an inbound gate)
//   - ../../server/stream/mount.ts — WS default accepts every Origin
//   - ../frontend/api.ts — outbound API-root gate for runtime overrides
//   - ../frontend/deployment.ts — the local/LAN chain a Pages page dials

export const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set([
    'localhost',
    '127.0.0.1',
    '[::1]',
    '::1'
]);

// True for a hostname that denotes this machine. The caller already parsed the
// URL; this only compares the normalized hostname.
export const isLoopbackHostname = (hostname: string): boolean =>
    LOOPBACK_HOSTNAMES.has(hostname.toLowerCase());

// True when `candidate` (an absolute http(s) URL) is the SAME origin as
// `pageOrigin` or a loopback host.
//
// `pageOrigin` is the page's `location.origin`, i.e. scheme + host + port. A
// missing or opaque origin (file://, a sandboxed iframe, a test without a
// location) cannot prove same-origin, so only loopback passes in that case.
// Throwing on a malformed candidate is deliberately avoided: callers treat
// "not trusted" and "unparseable" the same way.
export const isTrustedRuntimeOrigin = (candidate: string, pageOrigin: string | undefined): boolean => {
    let parsed: URL;

    try {
        parsed = new URL(candidate);
    } catch {
        return false;
    }

    // Only web origins can be a harness API root; a scheme such as data: or
    // file: has no meaningful origin and must never be trusted.
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;

    if (pageOrigin !== undefined && pageOrigin.length > 0 && parsed.origin === pageOrigin) return true;

    return isLoopbackHostname(parsed.hostname);
};

// A GitHub Pages host (`https://<user>.github.io/<repo>/`) is the static
// deployment target of this package's UI (`.github/workflows/ci.yml` publishes
// `src/frontend/dist` there). Two consumers must agree on what that host is:
//   - ../frontend/api.ts — a Pages-hosted page has NO API on its own origin, so
//     the client dials the compiled local/LAN service chain instead of the
//     origin-relative `/api` fallback, which 404s on github.io;
//   - ../frontend/deployment.ts — the same detection decides that chain.
// The server side no longer consumes this for access: every request Origin is
// allowed, so a Pages page needs no special server arm.
// The `github.io` zone is operated by GitHub, so a `*.github.io` origin is a
// known static host — a user cannot register `github.io.attacker.test` the way
// they can register `localhost.attacker.test`.
export const PAGES_HOST_SUFFIX = 'github.io';

// Hostname test, anchored on a label boundary: every `<user>.github.io` subdomain
// passes, while `github.io.attacker.test` does not. The apex `github.io` is not a
// Pages site (it is GitHub's own host), so it is deliberately excluded.
export const isPagesHostname = (hostname: string): boolean =>
    hostname.toLowerCase().endsWith(`.${PAGES_HOST_SUFFIX}`);

// True for an https GitHub Pages ORIGIN. HTTPS is required: Pages serves the
// deployed UI over https only, so an `http://<user>.github.io` Origin is a
// redirect artifact or a spoofed header. This is an OUTBOUND deployment check
// (which chain the client dials), not an inbound access rule. The frontend's own
// page test is the hostname form above — a page cannot spoof its own hostname,
// and the chain it dials is compiled into the bundle, not derived from the scheme.
export const isPagesOrigin = (origin: string | undefined): boolean => {
    if (origin === undefined || origin.length === 0) return false;

    let parsed: URL;

    try {
        parsed = new URL(origin);
    } catch {
        return false;
    }

    return parsed.protocol === 'https:' && isPagesHostname(parsed.hostname);
};
