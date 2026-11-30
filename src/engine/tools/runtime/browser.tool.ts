// browser — independently compiled source entry for the opt-in live-browser-instance tool.
//
// Zero imports, on purpose: `scripts/check-package-tools.ts` asserts a runtime entry
// compiles with `dependencies === []` (./screenshot.tool.ts:1-9 states the same rule), so
// everything below is a literal and the implementation lives in `harness.runtime.browser`
// — the per-harness closure that owns the instance registry, the cap, the SSRF posture, and
// the kill switches. A launch posture belongs to ONE harness and cannot live in editable
// source any more than a credential can.
//
// The static metadata below is a valid FALLBACK. At registration the harness replaces
// description, tags, schema, and visibility with the configured operation's
// (`harness.ts` `registerDescriptor`), which is how a harness with
// `browser: { maxInstances: 8, allowedHosts: [...] }` says so in the sentence the model
// reads (`./browser/index.ts` `browserDescriptionFor`).
export const metadata = {
    name: 'browser',
    description:
        'Open a dedicated browser instance that stays open across calls and get its id, like "browser-1". Actions: "start" opens one (optionally at a `url`), "navigate" opens a `url` in the instance named by `id`, "list" reports the live ids with their url and title, "kill" closes the instance named by `id`, "killAll" closes every instance this harness owns. With an id in hand, `userClick` and `userType` drive the page and `screenshot` captures it with `browserId`. With "start" or "navigate" you can also pass raw `html` (rendered with `page.setContent` on a fresh `about:blank` page; `baseUrl` may supply the base) or a local `file` ending in .html, .htm, .xhtml, or .svg. A url is http(s) only. An instance keeps its page between calls — cookies, scroll position, logged-in state. Only public pages are opened: loopback and private address forms are refused for the page AND for every subresource it loads, and a public name whose address is private is refused too whenever names can be resolved here. The gate judges the address a request asks for, so a page that reaches a private address through a redirect hop is the one thing it cannot see — the url a call reports is the fact, not the url you asked for. An instance is never closed for being idle; the harness closes them when it shuts down. This generic revision is replaceable source: the configured browser posture is supplied at registration.',
    tags: [
        'browser',
        'browse',
        'instance',
        'session',
        'open',
        'window',
        'tabs',
        'click',
        'type',
        'navigate',
        'web',
        'eyes'
    ],
    // SEARCHABLE, like `screenshot`: it needs a Chromium binary and costs seconds per call,
    // so it is reached through `toolRequest('browser')` (or the server session's
    // `enableAllTools` seed) rather than declared on every request.
    visibility: 'searchable' as const,
    parameters: {
        type: 'object',
        properties: {
            action: {
                type: 'string',
                enum: ['start', 'navigate', 'list', 'kill', 'killAll'],
                description: 'What to do: open, move, report, or close live browser instances.'
            },
            id: {
                type: 'string',
                pattern: '^browser-[0-9]+$',
                description: 'The instance to act on, by the id this tool reported ("browser-1").'
            },
            url: {
                type: 'string',
                description:
                    'With "start": the page to open first. With "navigate": the page to open in the instance. Http(s) only.'
            },
            html: {
                type: 'string',
                description:
                    'With "start" or "navigate": raw HTML to render in the instance with page.setContent() on a fresh about:blank page, so no previous origin or base survives.'
            },
            file: {
                type: 'string',
                description:
                    'With "start" or "navigate": path to a local .html/.htm/.xhtml/.svg file, relative to the working directory. Relative same-directory assets, and same-directory symlinks whose real target stays there, remain readable; nothing outside that directory does.'
            },
            baseUrl: {
                type: 'string',
                description:
                    'With "html" only: absolute http(s) base URL for relative assets. It is not a navigation and does not prove the page\'s origin.'
            },
            viewport: {
                type: 'object',
                properties: {
                    width: { type: 'integer', minimum: 320, maximum: 4096 },
                    height: { type: 'integer', minimum: 240, maximum: 4096 },
                    deviceScaleFactor: { type: 'number', minimum: 1, maximum: 3 }
                },
                additionalProperties: false,
                description: 'With "start" only: the viewport the instance renders at.'
            },
            timeoutMs: { type: 'integer', minimum: 1000, maximum: 120000 }
        },
        additionalProperties: false,
        // `action` is the only universally required argument. Which OTHER arguments each
        // action accepts is enforced in the tool body (`./browser/index.ts`), the same
        // division §3 uses for `screenshot`: five branches of `oneOf` would say nothing the
        // refusal sentences do not say better — each one names the action, the argument, and
        // the fix.
        'required': ['action']
    }
};

// Harness registration policy. A SEPARATE literal from `metadata` — these fields are
// harness bookkeeping and never reach the schema a model sees (the reading contract is
// `../../core/tool-scan.ts`, which reads this literal through the TypeScript AST and
// never executes this module).
export const registration = {
    group: 'runtime',
    // The same activation as `screenshot`: registered only when `configuration.browser` is
    // set, through `registerWebTool`. No opt-in, no Chromium advertised, no catalogue row
    // that would fail on call.
    activation: 'browser',
    // SYNC, like `screenshot` and `fetch`: the result is the input to the next turn.
    mode: 'sync',
    // Immediately after `screenshot` at 255: the four web-visual tools stay neighbours in
    // the catalogue, ordered by cost — `browser` opens the window `screenshot` photographs.
    order: 256,
    // SESSION-BOUND, the `actionRequest`/`threadDelete` precedent: the ids this tool mints
    // (`browser-N`) resolve ONLY inside the harness that minted them — one registry per
    // harness (./browser/instances.ts:264), and `kill`/`navigate`/`userClick` all address an
    // entry of THAT registry — and the implementation is the harness's own
    // `runtime.browser` (../harness.ts `browserOperations`), so there is no standalone body a
    // session-less call could run. `screenshot` is the deliberate contrast: it declares `false`
    // (./screenshot.tool.ts:118) because a one-shot url render has a REAL implementation on the
    // server catalogue (src/server/harnesses/browser.ts) and needs no session — which is exactly
    // what the global route requires.
    //
    // THIS FLAG IS A GATE, and it became one on 2026-11-29 (review F3). Two halves had to meet:
    // the 403 at src/server/api.ts:2911 reads `CatalogueEntry.sessionBound`, and the browser rows
    // are the rows whose entry is written as a literal — src/server/harnesses/browser.ts now sets
    // the flag on the three instance rows, and src/server/harnesses/index.ts:316-323 pushes those
    // entries into the catalogue unchanged (every other row goes through `entryOf`,
    // src/server/harnesses/index.ts:240-248, which copies no such field). Measured through the
    // route handler: the list read reports `session_bound: true`, the detail read reports
    // `execution.scope: 'session_required'`, and a session-less `POST /api/v1/tools/browser_start`
    // answers 403 — where before the flag it answered 200 and started an orphan Chromium on the
    // shared engine. `download` remains the non-gated case (a preset row, no entry-level flag);
    // knowledge.md's browser section and its `download` notes state both.
    sessionBound: true,
    alwaysDeclared: false,
    listed: true
} as const;

export const execute = (context: any) => {
    const harness = context?.harness;

    if (harness === undefined) {
        throw new Error('browser requires the live harness reference.');
    }

    return harness.runtime.browser(context);
};
