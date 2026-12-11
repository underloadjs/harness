// Shared, isomorphic modules used by BOTH the server and the browser client.
//
// Only code that is safe to evaluate in either runtime belongs here. Today that
// is `origin.ts`: the loopback/same-origin and Pages rules shared by the browser
// client's outbound API-root/deployment checks. The SERVER's request-origin gate
// and CORS policy are NOT here — every request Origin is allowed, and the wire
// headers live in `../server/cors.ts` (Node-only).
//
// Cross-references:
//   - ./origin.ts            — LOOPBACK_HOSTNAMES, isLoopbackHostname, isTrustedRuntimeOrigin,
//                              isPagesHostname/isPagesOrigin (outbound trust only)
//   - ./attachments.ts       — the one attachment validator, its size constants,
//                              and the marker helper shared by composer + server
//   - ./agent-results.ts     — block labels, result-block projection, reference
//                              parsing/validation, and delimited prompt composition
//   - ./harness-api.ts       — GENERATED REST contract for `/v1/harness`: DTO/resource types,
//                              route tables, and the published limit constants. Deliberately NOT
//                              re-exported here: its names are the spec's, so they collide with the
//                              domain names the root barrels (`src/index.ts`, `src/browser.ts`)
//                              already star-export from `./harness` (TS2308 ambiguity). Import it by
//                              path, or add a package `exports` subpath when owners need it external.
//   - ./harness-stream.ts    — GENERATED WebSocket frame unions and the stream constants (same rule)
//   - ../server/cors.ts      — the unrestricted wire CORS policy (not an inbound gate)
//   - ../server/service.ts   — service adapter consuming that policy
//   - ../frontend/api.ts     — outbound gate
//   - ../shared             — also reachable as `@underload/harness/shared`
export * from './origin';
export * from './attachments';
export * from './agent-results';
