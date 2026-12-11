// The harness package's ONE CORS policy.
//
// POLICY (explicit product decision): EVERY origin is allowed on every listener and every
// endpoint. The response always carries the literal `Access-Control-Allow-Origin: *`; no
// request Origin is parsed, reflected, allowlisted or rejected. This is deliberate
// trusted-LAN/no-auth behaviour: the user explicitly authorised unauthenticated LAN access,
// and a browser origin check on a server that accepts every origin was never a boundary.
//
// WHAT THIS MODULE DOES NOT DO:
//   - It never reads the request's `Origin`, so `null`, malformed and repeated origin
//     headers cannot change server access.
//   - It never sets `Access-Control-Allow-Credentials`; a wildcard origin with credentials
//     is invalid per the CORS spec and the API has no cookie/session scheme anyway.
//   - It emits no `Vary: Origin`, because the response is identical for every Origin and a
//     cache has nothing to separate.
//
// WHAT THE BROWSER STILL ENFORCES (outside server control): a page on https cannot mix in
// an http API, and Private Network Access may still gate a public page's request to a
// private address. The server advertises PNA on actual responses and preflights so a
// browser that runs PNA sees the permission, and nothing else.
//
// CROSS-REFERENCES:
//   - ./handler.ts   — direct Node handler: stamps this before JSON/errors/SSE
//   - ./start.ts     — outer listener: stamps EVERY path (static/SPA/404 included)
//   - ./service.ts   — @underload/service JSON headers and raw SSE Responses
//   - ./stream/mount.ts — default WS policy allows every Origin; no CORS applies to 101
//   - ../../../chat/src/server/{chat-assistant,service}.ts — chat reuses this module

import type { IncomingMessage, ServerResponse } from 'node:http';

// The wildcard. Exported so a host/test can pin the exact value instead of re-typing it.
export const CORS_ALLOW_ORIGIN = '*';

// Every method the harness dispatcher answers, plus HEAD (treated as GET by Node) and
// OPTIONS (the preflight itself). The preflight advertises the union so a browser never
// has to preflight twice for a method it already validated.
export const CORS_ALLOW_METHODS = 'GET, HEAD, POST, PATCH, PUT, DELETE, OPTIONS';

// The harness-stamped headers a browser client must be able to read: the process epoch and
// resource revision are what a stream client reconciles REST against. The chat facade also
// stamps X-Harness-Epoch, which this list already covers.
export const CORS_EXPOSE_HEADERS = 'X-Harness-Epoch, X-Harness-Revision';

// Permissive preflight fallback when the request names no headers, or names a value that is
// not a legal header field-name. `*` is the loader's existing wildcard convention; a valid
// requested list is echoed instead so a credential-bearing request's `Authorization` is
// covered on browsers that do not treat `*` permissively.
export const CORS_ALLOW_HEADERS = '*';

// RFC 9110 field-name token. Used only to decide whether the preflight's requested names
// are safe to echo; a malformed name (CR/LF, spaces inside a token) must never become an
// invalid response header value.
const HEADER_NAME_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * The three actual-response CORS headers, as a fresh object.
 *
 * Fresh per call because these are handed to response writers that may add epoch/revision
 * beside them; a shared frozen-ish literal would invite accidental mutation.
 */
export const corsResponseHeaders = (): Record<string, string> => ({
    'Access-Control-Allow-Origin': CORS_ALLOW_ORIGIN,
    // Private Network Access: a dashboard on a LAN hostname calling the API port is a
    // cross-origin private-network request in Chromium, so the ACTUAL response must carry
    // the allowance as well as the preflight.
    'Access-Control-Allow-Private-Network': 'true',
    'Access-Control-Expose-Headers': CORS_EXPOSE_HEADERS
});

/**
 * Merge CORS over caller headers. CORS wins on a name collision: the policy is literal
 * `*` and a dispatcher/extension header must never turn it into a reflected origin.
 */
export const withCorsHeaders = (headers?: Record<string, string>): Record<string, string> => ({
    ...(headers ?? {}),
    ...corsResponseHeaders()
});

/** Apply the CORS headers directly to a Node ServerResponse. Idempotent. */
export const applyCorsHeaders = (response: ServerResponse): void => {
    for (const [name, value] of Object.entries(corsResponseHeaders())) response.setHeader(name, value);
};

/**
 * Echo the preflight's requested header names when they are legal field-names; fall back
 * to `*` otherwise. `origin` is untouched: it is not read here (or anywhere) for policy.
 */
export const requestedHeaderNames = (request: IncomingMessage): string => {
    const raw = request.headers['access-control-request-headers'];

    if (typeof raw !== 'string' || raw.trim().length === 0) return CORS_ALLOW_HEADERS;

    const names = raw
        .split(',')
        .map((name) => name.trim())
        .filter((name) => HEADER_NAME_TOKEN.test(name));

    return names.length > 0 ? names.join(', ') : CORS_ALLOW_HEADERS;
};

/**
 * True for EVERY OPTIONS request. There is no route-specific preflight: the listener answers
 * a preflight globally before the runtime, an extension, static files or the 404, so an
 * unknown path's preflight is still a 204 (the browser then sees the eventual 404).
 */
export const isCorsPreflight = (request: IncomingMessage): boolean =>
    (request.method ?? 'GET').toUpperCase() === 'OPTIONS';

/**
 * Answer a preflight with 204 and the unrestricted grants. The requested METHOD is not
 * reflected; the fixed union is safer and already covers every route. The requested HEADERS
 * are echoed only after token validation (`requestedHeaderNames`), never raw.
 */
export const answerCorsPreflight = (request: IncomingMessage, response: ServerResponse): void => {
    if (response.headersSent) {
        response.end();
        return;
    }

    response.statusCode = 204;

    for (const [name, value] of Object.entries(corsResponseHeaders())) response.setHeader(name, value);

    response.setHeader('Access-Control-Allow-Methods', CORS_ALLOW_METHODS);
    response.setHeader('Access-Control-Allow-Headers', requestedHeaderNames(request));
    response.end();
};
