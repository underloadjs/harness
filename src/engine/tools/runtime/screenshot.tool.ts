// screenshot — independently compiled source entry for the opt-in browser render tool.
//
// Zero imports, on purpose: `scripts/check-package-tools.ts` asserts a runtime entry
// compiles with `dependencies === []` (`../webfetch`'s `fetch.tool.ts:44-52` is the
// sibling this mirrors), so everything below is a literal and the implementation lives
// in `harness.runtime.screenshot` — the per-harness closure that owns the launch
// posture, the SSRF allowlist, and the optional capture seam. A launch configuration
// belongs to ONE harness and cannot live in editable source any more than a credential
// can.
//
// The static metadata below is a valid FALLBACK. At registration the harness replaces
// description, tags, schema, and visibility with the configured operation's
// (`harness.ts` `registerDescriptor`), which is how a harness with
// `browser: { allowedHosts: [...] }` or an injected `capture` can say so in the
// sentence the model reads (`./browser/index.ts` `descriptionFor`).
export const metadata = {
    name: 'screenshot',
    // The cross-reference at the end is the 2026-11-30 canvas brief's §5.5 rule, and it is
    // CONDITIONAL on purpose (review finding F3): `browser` and `canvas` are independent
    // activations, so a browser-only harness must not advertise a `userView` it never registered —
    // hence "when this harness has canvas tools" rather than "use `userView`". `screenshot` itself
    // is unchanged: no `canvasId` was added, and it stays the page camera. The clause is spelled
    // identically in the configured description (`./../browser/index.ts` `descriptionFor`), and the
    // manifest carries this copy, so `yarn tools:manifest` has to be re-run when either moves.
    description:
        'Render a web page or HTML document and return a screenshot image. Pass exactly one of `url`, `html`, `file`, or `browserId`; the result is the image, not a text summary. The `file` source reads a local .html, .htm, .xhtml, or .svg document. `browserId` is a live browser instance the `browser` tool opened — the page it is showing, its cookies and its scroll position — and it replaces the render source. Private and loopback URLs are blocked unless the host allows them, and a public name whose address is private is refused too whenever names can be resolved here. A page taller than the capture ceiling comes back as up to 4 stacked images in reading order. For the TEXT of a page use `fetch`; for a canvas use `userView` when this harness has canvas tools. This generic revision is replaceable source: the configured browser posture is supplied at registration.',
    tags: [
        'browser',
        'screenshot',
        'snapshot',
        'render',
        'visual',
        'page',
        'html',
        'url',
        'image',
        'eyes'
    ],
    // SEARCHABLE, not `core` like `search`/`fetch`: this tool needs a Chromium binary
    // and costs seconds per call, so it is reached through `toolRequest('screenshot')`
    // (or the server session's `enableAllTools` seed) instead of being declared on
    // every request of a harness that happens to have a browser.
    visibility: 'searchable' as const,
    parameters: {
        type: 'object',
        properties: {
            url: { type: 'string', description: 'Absolute http(s) URL to render.' },
            html: { type: 'string', description: 'Raw HTML to render.' },
            file: {
                type: 'string',
                description:
                    'Path to a local .html/.htm/.xhtml/.svg file, relative to the working directory. Relative same-directory assets remain readable; a same-directory symlink is read only when its real target also stays there.'
            },

            // A live `browser` instance to capture instead of rendering a page. It sits in
            // the same `oneOf` as the three render sources because it IS a source and the
            // shapes are mutually exclusive; the tool body refuses the combinations the
            // schema cannot see (`browserId` + `baseUrl`, `browserId` + `viewport`).
            browserId: {
                type: 'string',
                pattern: '^browser-[0-9]+$',
                description:
                    'Live browser instance to capture, by the id the `browser` tool reported ("browser-1"). Mutually exclusive with url, html, and file.'
            },

            baseUrl: {
                type: 'string',
                description: 'Base URL for relative assets when html is used.'
            },

            viewport: {
                type: 'object',
                properties: {
                    width: { type: 'integer', minimum: 320, maximum: 4096 },
                    height: { type: 'integer', minimum: 240, maximum: 4096 },
                    deviceScaleFactor: { type: 'number', minimum: 1, maximum: 3 }
                },
                additionalProperties: false
            },

            fullPage: { type: 'boolean' },
            waitUntil: { type: 'string', enum: ['load', 'domcontentloaded', 'networkidle'] },
            waitForSelector: { type: 'string' },
            delayMs: { type: 'integer', minimum: 0, maximum: 10000 },
            timeoutMs: { type: 'integer', minimum: 1000, maximum: 120000 },
            colorScheme: { type: 'string', enum: ['light', 'dark'] },
            maxBytes: {
                type: 'integer',
                minimum: 0,
                description:
                    'Encoded-size target in bytes; 0 means no target beyond the harness media profile.'
            }
        },
        additionalProperties: false,
        // Exactly one source. The validator requires exactly ONE branch to match
        // (`../../core/schema-validation.ts`), which is what makes two sources a
        // refusal rather than a precedence rule; the tool body repeats the check for a
        // raw Tool-object call, which bypasses validation entirely.
        oneOf: [
            { required: ['url'] },
            { required: ['html'] },
            { required: ['file'] },
            { required: ['browserId'] }
        ]
    }
};

// Harness registration policy. A SEPARATE literal from `metadata` — these fields are
// harness bookkeeping and never reach the schema a model sees (the reading contract is
// `../../core/tool-scan.ts`, which reads this literal through the TypeScript AST and
// never executes this module).
export const registration = {
    group: 'runtime',
    // The new activation: registered only when `configuration.browser` is set, through
    // the same `registerWebTool` path `websearch`/`webfetch` use. With no opt-in there
    // is no tool, no declaration, and no catalogue callable.
    activation: 'browser',
    // SYNC, same policy as `fetch`: the pixels are the input to the next turn, so the
    // round does not continue until the image is in the transcript.
    mode: 'sync',
    // Immediately after `fetch` at 250: the two web-reading tools stay neighbours in
    // the catalogue, and `screenshot` sorts second because it is the costlier door.
    order: 255,
    // The media needs no session folder — v1 never writes the PNG to disk.
    sessionBound: false,
    alwaysDeclared: false,
    listed: true
} as const;

export const execute = (context: any) => {
    const harness = context?.harness;

    if (harness === undefined) {
        throw new Error('screenshot requires the live harness reference.');
    }

    return harness.runtime.screenshot(context);
};
