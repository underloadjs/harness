// Shared origin policy for the harness HTTP boundary.
//
// One definition, several callers that must not drift:
//   - server/service.ts — decides which browser `Origin` may call the service
//     mount at all (the service loader's CORS is permissive, so this is the
//     boundary);
//   - server/handler.ts — the same gate plus the standalone listener's CORS
//     reflection/preflight headers;
//   - server/stream/mount.ts — the same gate on the WebSocket handshake;
//   - src/frontend/api.ts — decides which ABSOLUTE API root a runtime source
//     (?apiRoot= or an injected __HARNESS_CONFIG__/meta value) may use. The UI
//     posts the saved provider key to that root, so an arbitrary origin there
//     would be a credential-exfiltration path;
//   - both of those plus src/frontend/deployment.ts — decide whether a host is a
//     GitHub Pages host, i.e. the static deployment of this UI with no API of its
//     own (see ./isPagesHostname).
//
// Loopback is matched by URL.hostname, never by string prefix: values such as
// "http://127.0.0.1.evil.test" or "http://localhost.attacker.test" must not
// pass. `URL.hostname` keeps IPv6 brackets, hence '[::1]'; the bare '::1' form
// is accepted defensively. This module is transport-free (no node: imports) so
// the frontend bundle can include it without pulling server dependencies.
//
// Cross-references:
//   - ../../server/service.ts — inbound Origin gate on the @underload/service mount
//   - ../../server/handler.ts — inbound Origin gate + CORS on the standalone listener
//   - ../../server/stream/mount.ts — the same inbound rule on the WebSocket handshake
//   - ../src/frontend/api.ts — outbound API-root gate for runtime overrides
//   - ../src/frontend/deployment.ts — the local/LAN chain a Pages page dials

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
//   - src/frontend/api.ts — a Pages-hosted page has NO API on its own origin, so
//     the client dials the compiled local/LAN service chain instead of the
//     origin-relative `/api` fallback, which 404s on github.io;
//   - src/server/service.ts — that same page must be allowed to call the service
//     cross-origin, or the deployed UI only ever sees a 403.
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
// redirect artifact or a spoofed header, and the service gate must not widen for
// it. The frontend's own page test is the hostname form above — a page cannot
// spoof its own hostname, and the chain it dials is compiled into the bundle,
// not derived from the scheme.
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

// Parse the HTTP `Host` header into a normalized hostname. The header is
// `host[:port]` (IPv6 is bracketed, `[::1]:5181`), never a URL, so it is parsed
// through a synthetic http URL: URL normalizes case and IPv6 brackets for us. A
// value URL would reinterpret as credentials / a path / a query is not a Host
// header and yields `undefined`, which makes the same-hostname arm inapplicable
// (loopback and Pages still apply without a usable Host).
const hostnameOfHostHeader = (host: string | undefined): string | undefined => {
    if (host === undefined) return undefined;

    const value = host.trim();
    if (value.length === 0) return undefined;

    let parsed: URL;

    try {
        parsed = new URL(`http://${value}`);
    } catch {
        return undefined;
    }

    if (parsed.username !== '' || parsed.password !== '') return undefined;
    if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') return undefined;

    return parsed.hostname.toLowerCase();
};

// Parse an inbound `Origin` header. Only http(s) is a browser origin; an opaque
// `null` (sandboxed iframe / file://), a non-web scheme, or a malformed value has
// no trustworthy hostname and yields `undefined`. Userinfo is rejected because a
// serialized Origin never carries credentials, and reflecting one as ACAO would
// be invalid (and the credential-bearing form must not be trusted).
const parseRequestOrigin = (origin: string): URL | undefined => {
    let parsed: URL;

    try {
        parsed = new URL(origin);
    } catch {
        return undefined;
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    if (parsed.username !== '' || parsed.password !== '') return undefined;

    return parsed;
};

// Normalize ONE configured allowlist entry to its serialized http(s) origin.
//
// The allowlist is a deployment's own exact-origin configuration (e.g. the chat
// facade's dashboard origin), NOT a pattern language: wildcard/suffix/prefix forms
// do not parse as URLs and are ignored, and a path, query or fragment means the
// value is a URL rather than an origin and is ignored too. Ignoring an invalid
// entry (instead of throwing) keeps a typo from crashing the request gate while
// failing CLOSED: an ignored entry admits nothing.
//
// Userinfo is refused because a serialized Origin never carries credentials, and
// default ports/case are normalized by `URL.origin`, so `https://UI.example:443`
// and `https://ui.example` are the same exact origin.
const normalizeAllowlistedOrigin = (candidate: unknown): string | undefined => {
    if (typeof candidate !== 'string') return undefined;

    const parsed = parseRequestOrigin(candidate);

    if (parsed === undefined) return undefined;
    if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') return undefined;

    return parsed.origin;
};

// THE inbound browser-origin rule, shared by every HTTP/WS boundary in the
// package (standalone CORS gate, service mount, stream handshake). Missing/empty
// Origin is allowed: that is curl, a native client, or server-to-server traffic,
// none of which a browser CORS check applies to.
//
// A present Origin is accepted only when:
//   - it is a valid http(s) origin whose HOSTNAME equals the request Host
//     hostname — across ports, so a dashboard on :8899 may call an API on :5181
//     on the same LAN host, while a different LAN/public hostname stays denied;
//   - its hostname is loopback (any port, http or https) — the local dev UI;
//   - it is an https `*.github.io` Pages origin — the package's static deployment;
//   - it EXACTLY equals one of the caller-supplied `allowOrigins`, when a
//     deployment passes them (normalized serialized origins only; see
//     `normalizeAllowlistedOrigin` above). Omitted stays the historical policy.
//
// Everything else (malformed, `null`, non-http(s), unrelated LAN/public,
// apex/lookalike/insecure github.io) is denied. This is a policy rule, not
// authentication: a non-browser client can spoof Host/Origin, and no credential
// scheme is added here. Callers must not set `Access-Control-Allow-Credentials`.
export const isRequestOriginAllowed = (
    origin: string | undefined,
    host: string | undefined,
    allowOrigins?: readonly string[]
): boolean => {
    if (origin === undefined || origin.length === 0) return true;

    const parsed = parseRequestOrigin(origin);
    if (parsed === undefined) return false;

    // Exact-origin allowlist BEFORE the default arms. It only ever adds a full
    // scheme+host+port equality; it cannot admit a wrong scheme, a different port,
    // a lookalike host, a wildcard entry, or a path-bearing configuration value.
    if (allowOrigins !== undefined && allowOrigins.some((entry) => normalizeAllowlistedOrigin(entry) === parsed.origin)) {
        return true;
    }

    const requestHostname = hostnameOfHostHeader(host);

    if (requestHostname !== undefined && parsed.hostname.toLowerCase() === requestHostname) return true;
    if (isLoopbackHostname(parsed.hostname)) return true;

    // isPagesOrigin re-parses; it is the one definition of the https Pages rule,
    // deliberately shared with the frontend's deployment detection.
    return isPagesOrigin(origin);
};
