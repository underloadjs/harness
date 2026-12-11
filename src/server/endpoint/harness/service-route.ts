// Every canonical harness route below `/v1/harness`.
//
// This file is discovered by @underload/service: it scans endpoint folders from
// the repository root for `service-route*.ts` modules whose default export is
// `{ route, handler }`. The loader installs `app.all(route)`, parses the body,
// and calls the handler with `(context, parameters, variables)`.
//
// No port is declared on purpose. A port would move this endpoint onto an
// isolated worker server and the gateway would answer with a 307 redirect; the
// harness API is cheap to host in-process and must share the service's single
// listener. It also must not open a listener of its own (the runtime is a store,
// not a server).
//
// Cross-references:
//   - ./service-route-root.ts — the bare `/v1/harness` bootstrap document
//   - ../../service.ts — adapter, unrestricted wildcard CORS, raw SSE response
//   - ../../runtime.ts — lazy singleton runtime created on first request
//
// The sibling root module exists because Hono's `/v1/harness/*` wildcard does
// not match the bare `/v1/harness` path; both use the same handler factory and
// therefore the same shared runtime.

import { createHarnessServiceHandler, SERVICE_WILDCARD_ROUTE } from '../../service';

export default {
    route: SERVICE_WILDCARD_ROUTE,
    handler: createHarnessServiceHandler(),
    // T15: the loader must NOT pre-buffer and pre-parse the submit bodies this route serves (a
    // 16 MiB base64 attachment is allocated twice when it does). With `raw`, the harness reads the
    // stream itself and rejects at the route cap instead — see ../../service.ts "BODY BOUNDS".
    body: 'raw' as const
};
