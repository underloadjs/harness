// The screenshot REQUEST GATE (spec §6) — SSRF verdicts, and the Chromium wiring that
// makes them apply to every request.
//
// Why the two halves of this file are here together: §6's rule is "gate EVERY request,
// not only the top-level URL", and that rule has two independent failure modes. The
// verdict function can be right while the wiring only covers the navigation, or the
// wiring can be right while the verdict table is wrong. So:
//
//   1. `createScreenshotRouteGate` is URL-in / decision-out, so its whole truth table is
//      pinned offline with literal URLs and an INJECTED resolver (the same
//      `dns.lookup` seam `fetch` uses — the suite never touches the network or DNS).
//   2. The wiring is pinned against a FAKE Playwright (the structural
//      `PlaywrightModuleLike` the engine already defines, which is exactly the shape a
//      test implements — playwright.ts:71-80 says so). A fake ROUTE object carries the
//      tiny surface the engine actually touches (`route.request().url()`,
//      `route.abort()`, `route.continue()`), and a fake CONTEXT records when
//      `context.route('**/*', …)` was installed relative to the navigation. Driving the
//      REAL `createPlaywrightEngine` over a REAL `createBrowserPool` is what proves the
//      gate runs per request, before navigation, and that a refusal reaches the model as
//      the RULE rather than as Chromium's `net::ERR_FAILED` (§10 criteria 5 and 6 are
//      about the answer, not only the block).
//
// Everything is exact: decisions are whole `{action, reason}` objects, the reason
// constants are re-typed here (they are module-private in playwright.ts:367-372, which
// is deliberate — they are model-facing prose) so a wording change fails this file, and
// the fake's event log is an exact array.

import { describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { chmod, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { probeModeBlocksFileRead } from '../files/fs-capabilities.test-support';
import {
    PLAYWRIGHT_INSTALL_MESSAGE,
    assertFileSourceReadable,
    createAddressResolver,
    createBrowserPool,
    createPlaywrightEngine,
    createScreenshotRouteGate,
    fileSourceFailureMessage,
    isHostAllowed,
    isPathInside,
    launchKeyFor,
    resolveFileSource
} from './playwright';
import type {
    BrowserPool,
    PlaywrightBrowserLike,
    PlaywrightContextLike,
    PlaywrightModuleLike,
    PlaywrightPageLike,
    PlaywrightRouteLike,
    ScreenshotRouteDecision
} from './playwright';
import type { ScreenshotCaptureSpec, ScreenshotResolvedRequest } from '../../types';
import { HarnessError } from '../../util';

// The four gate sentences, mirrored from playwright.ts:367-372. They are NOT exported
// there (they are model-facing text, not an API), so the test owns a copy and a drift in
// either direction fails here — which is the point.
const PRIVATE_HOST_REASON =
    'the address is private or loopback, which screenshot refuses unless the host is in `allowedHosts`';
const RESOLVED_PRIVATE_REASON =
    'the name resolves to a private or loopback address, which screenshot refuses unless the host is in `allowedHosts`';
const FILE_SCOPE_REASON = "a file: request left the captured file's own directory";
const SCHEME_REASON = 'the request scheme is not allowed for a screenshot';

// The §5 sentence an `endpoint` posture produces when the CDP peer is not there, mirrored
// from playwright.ts by the same rule as the four reasons above (module-private prose the
// model reads, so a wording change in either direction has to fail a test).
const endpointFailure = (endpoint: string, detail: string): string =>
    `screenshot could not connect to the Chromium at "${endpoint}": make sure a browser is really listening there with a remote debugging port, or drop \`browser.endpoint\` to launch one here instead; this host also needs the optional "playwright" package and a Chromium build, so install the package and run \`yarn playwright install chromium\` if they are missing (the browser said: ${detail}).`;

// The §5 sentence a rejected `chromium.launch` produces: the install command the missing
// MODULE gives, plus the browser's own collapsed reason. Mirrored from playwright.ts by the
// same rule as `endpointFailure` above — module-private prose the reader acts on, so a
// wording change in either direction has to fail a test.
const launchFailure = (detail: string): string =>
    `${PLAYWRIGHT_INSTALL_MESSAGE} (the browser said: ${detail}).`;

// ---------------------------------------------------------------------------
// 1. The verdict table
// ---------------------------------------------------------------------------

describe('createScreenshotRouteGate — the http(s) table', () => {
    it('refuses every private, loopback, link-local and metadata address form', async () => {
        // One gate, default posture: no allowlist, no `allowPrivateHosts`, no resolver —
        // i.e. the address-FORM gate that runs even when `dns: { off: true }`.
        const gate = createScreenshotRouteGate({ mode: 'url' });
        const expected: ScreenshotRouteDecision = { action: 'abort', reason: PRIVATE_HOST_REASON };

        for (const url of [
            'http://127.0.0.1:8765/x',
            'http://localhost/x',
            // The cloud metadata endpoint, the reason §6 exists.
            'http://169.254.169.254/latest/meta-data/',
            'http://10.0.0.5/x',
            'http://[::1]/x',
            // CGNAT (RFC 6598 100.64.0.0/10) — the range a `100.64.` prefix test misses.
            'http://100.127.255.255/x',
            // An IPv4-mapped literal: WHATWG normalises it to `::ffff:7f00:1`, so the
            // verdict has to survive the notation change.
            'http://[::ffff:127.0.0.1]/x',
            // Private FORMS beyond the brief's list, pinned because each is a distinct
            // branch of `isPrivateHost`.
            'http://192.168.4.1/x',
            'http://0.0.0.0/x',
            'http://app.localhost/x',
            'https://[fd00::1]/x'
        ]) {
            expect(await gate(url)).toEqual(expected);
        }
    });

    it('allows a public host with no resolver wired, and records that as the documented F16 state', async () => {
        // With `resolve` omitted the second gate does not run at all, so a public NAME
        // whose A record is private still passes. That is `resolvePublicHost`'s
        // documented OPTIONAL gate (webfetch/request.ts:778-786) and the honest limit of
        // a `dns: { off: true }` posture — pinned as a decision, not prose.
        const gate = createScreenshotRouteGate({ mode: 'url' });

        expect(await gate('https://example.com/')).toEqual({ action: 'continue' });
        expect(await gate('https://cdn.example.org:8443/a/b.png')).toEqual({ action: 'continue' });
    });

    it('refuses a public name whose resolved address is private, once per host', async () => {
        // The rebinding second gate. The resolver is injected, so this stays offline.
        const lookup = vi.fn(async () => ['169.254.169.254']);
        const gate = createScreenshotRouteGate({ mode: 'url', resolve: lookup });

        expect(await gate('https://metadata.example/latest')).toEqual({
            action: 'abort',
            reason: RESOLVED_PRIVATE_REASON
        });

        // Per-capture DNS cache (playwright.ts:376-379): subresource fan-out hits the same
        // host dozens of times, and re-resolving each one both costs a round-trip and lets
        // a round-robin name answer differently mid-capture.
        expect(await gate('https://metadata.example/one.png')).toEqual({
            action: 'abort',
            reason: RESOLVED_PRIVATE_REASON
        });
        expect(lookup).toHaveBeenCalledTimes(1);
        expect(lookup).toHaveBeenCalledWith('metadata.example');
    });

    it('lets a public name with a public address through the resolver gate', async () => {
        const lookup = vi.fn(async () => ['93.184.216.34']);
        const gate = createScreenshotRouteGate({ mode: 'url', resolve: lookup });

        expect(await gate('https://example.com/')).toEqual({ action: 'continue' });
        expect(lookup).toHaveBeenCalledTimes(1);
    });

    it('fails OPEN when the resolver throws — a DNS failure is never a private verdict', async () => {
        // §6's last line and `resolvePublicHost`'s contract: "a resolver failure is
        // fail-open, not a private verdict". A suite (or a runtime) without a working
        // `node:dns` must not read as "everything is localhost".
        const gate = createScreenshotRouteGate({
            mode: 'url',
            resolve: vi.fn(async () => {
                throw new Error('ENOTFOUND');
            })
        });

        expect(await gate('https://example.com/')).toEqual({ action: 'continue' });

        // An empty answer is "no addresses", which is also not a private verdict.
        const empty = createScreenshotRouteGate({ mode: 'url', resolve: async () => [] });

        expect(await empty('https://example.com/')).toEqual({ action: 'continue' });
    });

    it('lets an allowed host through whether or not it is private', async () => {
        // §6: "A private host must match the allowlist" — the allowlist outranks the
        // posture, and that is the local-dev escape hatch (§10 criterion 5).
        const gate = createScreenshotRouteGate({ mode: 'url', allowedHosts: ['127.0.0.1'] });

        expect(await gate('http://127.0.0.1:8765/x')).toEqual({ action: 'continue' });
        expect(await gate('http://10.0.0.5/x')).toEqual({
            action: 'abort',
            reason: PRIVATE_HOST_REASON
        });
    });

    it('does not let a `*.suffix` entry claim the apex, and does let a leading-dot entry', async () => {
        // The security-relevant question ("does `*.corp.internal` cover the corp apex?")
        // answered with an executable difference, using hosts that are private by FORM
        // (`.localhost`) so the allowlist is the ONLY thing that could allow them.
        const wildcard = createScreenshotRouteGate({ mode: 'url', allowedHosts: ['*.localhost'] });

        expect(await wildcard('http://app.localhost/x')).toEqual({ action: 'continue' });
        expect(await wildcard('http://localhost/x')).toEqual({
            action: 'abort',
            reason: PRIVATE_HOST_REASON
        });

        const dotted = createScreenshotRouteGate({ mode: 'url', allowedHosts: ['.localhost'] });

        expect(await dotted('http://localhost/x')).toEqual({ action: 'continue' });
        expect(await dotted('http://app.localhost/x')).toEqual({ action: 'continue' });
    });

    it('allows anything private when the operator set allowPrivateHosts', async () => {
        // The blunt override, and it also short-circuits the resolver gate: an operator
        // who allows private addresses has no use for a second DNS round-trip.
        const gate = createScreenshotRouteGate({
            mode: 'url',
            allowPrivateHosts: true,
            resolve: vi.fn(async () => ['127.0.0.1'])
        });

        expect(await gate('http://127.0.0.1:8765/x')).toEqual({ action: 'continue' });
        expect(await gate('https://metadata.example/latest')).toEqual({ action: 'continue' });
    });
});

describe('isHostAllowed — the allowlist vocabulary', () => {
    it('matches an exact host case- and bracket-insensitively, and ignores a trailing dot', () => {
        expect(isHostAllowed('example.com', ['example.com'])).toBe(true);
        expect(isHostAllowed('EXAMPLE.com.', ['example.com'])).toBe(true);
        expect(isHostAllowed('example.com', ['EXAMPLE.COM.'])).toBe(true);
        // An IPv6 literal is compared with its brackets stripped, which is how
        // `URL#hostname` spells it and how `isPrivateHost` reads it.
        expect(isHostAllowed('[::1]', ['::1'])).toBe(true);
        expect(isHostAllowed('::1', ['[::1]'])).toBe(true);
        // Whitespace in a hand-written config entry is not part of the host.
        expect(isHostAllowed('  example.com  ', ['example.com'])).toBe(true);
    });

    it('matches every subdomain of a `*.suffix` entry but never the suffix itself', () => {
        // The rule, stated in the code comment at playwright.ts:288-297 and pinned here in
        // all four directions: children yes, apex no, deeper children yes, lookalikes no.
        expect(isHostAllowed('dev.example.com', ['*.example.com'])).toBe(true);
        expect(isHostAllowed('a.b.example.com', ['*.example.com'])).toBe(true);
        expect(isHostAllowed('example.com', ['*.example.com'])).toBe(false);
        expect(isHostAllowed('notexample.com', ['*.example.com'])).toBe(false);
        expect(isHostAllowed('example.community', ['*.example.com'])).toBe(false);
    });

    it('takes the apex for a leading-dot entry, the DNS idiom for "this domain and under"', () => {
        expect(isHostAllowed('example.com', ['.example.com'])).toBe(true);
        expect(isHostAllowed('dev.example.com', ['.example.com'])).toBe(true);
        expect(isHostAllowed('notexample.com', ['.example.com'])).toBe(false);
    });

    it('answers false for no entries, empty entries, and an empty host', () => {
        expect(isHostAllowed('example.com', undefined)).toBe(false);
        expect(isHostAllowed('example.com', [])).toBe(false);
        expect(isHostAllowed('example.com', ['', '   '])).toBe(false);
        expect(isHostAllowed('', ['example.com'])).toBe(false);
        expect(isHostAllowed('[]', ['example.com'])).toBe(false);
    });
});

describe('createScreenshotRouteGate — schemes and file: confinement', () => {
    it('allows the page-internal schemes unconditionally', async () => {
        // `about:` is the blank document and `data:`/`blob:` are bytes the page already
        // holds: no network and no disk reach. Refusing `data:` would break most real
        // pages while adding nothing to the surface.
        const gate = createScreenshotRouteGate({ mode: 'url' });

        for (const url of [
            'about:blank',
            'about:srcdoc',
            'data:image/svg+xml,%3Csvg%3E',
            'blob:https://example.com/5f2e-1',
            // A `data:` URL whose payload mentions a private host is still just bytes.
            'data:text/html;base64,MTI3LjAuMC4x'
        ]) {
            expect(await gate(url)).toEqual({ action: 'continue' });
        }
    });

    it('aborts every other scheme, and anything with no scheme at all', async () => {
        // §6: "abort every other scheme". A one-shot render has no use for ws:/ftp:, and
        // each extra scheme is a channel the operator did not consider.
        const gate = createScreenshotRouteGate({ mode: 'url' });
        const expected: ScreenshotRouteDecision = { action: 'abort', reason: SCHEME_REASON };

        for (const url of [
            'ftp://example.com/pub/file.txt',
            'ws://example.com/socket',
            'wss://example.com/socket',
            'chrome-extension://abcdefgh/background.html',
            // No scheme: a scheme-relative or bare host, neither of which a gate can read
            // an authority out of.
            'example.com/x',
            '//example.com/x',
            // An unparseable authority of an otherwise legal scheme.
            'https://'
        ]) {
            expect(await gate(url)).toEqual(expected);
        }

        // The scheme is case-insensitive, and an uppercase spelling must not smuggle a
        // private literal past the address check.
        expect(await gate('HTTP://127.0.0.1/x')).toEqual({ action: 'abort', reason: PRIVATE_HOST_REASON });
    });

    it('refuses file: outside file mode, because a url or html page has no reason to read the disk', async () => {
        for (const mode of ['url', 'html'] as const) {
            const gate = createScreenshotRouteGate({ mode });

            expect(await gate('file:///etc/passwd')).toEqual({ action: 'abort', reason: SCHEME_REASON });
        }
    });

    it('confines file: to the captured file\'s own directory in file mode', async () => {
        // The §6 rule with its two worked examples: the sibling `.css` next to the
        // captured `.html` is THE common case, and `../escape` is what the boundary is for.
        // T8: the boundary is the REAL directory, so the fixtures have to exist on disk.
        const root = join(repositoryRoot(), 'Temp', 't8-route-gate-prefix');
        const granted = join(root, 'pages');
        const siblingDirectory = `${granted}.secret`;

        await rm(root, { recursive: true, force: true });
        await mkdir(join(granted, 'assets'), { recursive: true });
        await mkdir(siblingDirectory, { recursive: true });
        await writeFile(join(granted, 'report.html'), '<p>x</p>', 'utf8');
        await writeFile(join(granted, 'style.css'), 'body{}', 'utf8');
        await writeFile(join(granted, 'assets', 'app.js'), '1;', 'utf8');
        await writeFile(join(root, 'escape.css'), 'body{}', 'utf8');
        await writeFile(join(siblingDirectory, 'style.css'), 'body{}', 'utf8');

        const gate = createScreenshotRouteGate({
            mode: 'file',
            fileDirectory: granted
        });
        const url = (path: string): string => pathToFileURL(path).href;

        try {
            expect(await gate(url(join(granted, 'report.html')))).toEqual({ action: 'continue' });
            expect(await gate(url(join(granted, 'style.css')))).toEqual({ action: 'continue' });
            expect(await gate(url(join(granted, 'assets', 'app.js')))).toEqual({ action: 'continue' });

            // `../escape.css` resolves out of the directory, and so does a sibling of the
            // directory itself. The prefix carries the trailing separator precisely so a
            // directory name that is a string-prefix of a FILE name cannot leak: `/srv/pages`
            // is inside the prefix, `/srv/pages.secret` is not.
            for (const outside of [join(root, 'escape.css'), join(siblingDirectory, 'style.css')]) {
                expect(await gate(url(outside))).toEqual({ action: 'abort', reason: FILE_SCOPE_REASON });
            }

            // A hand-written subresource URL that disagrees about percent-encoding fails
            // CLOSED — an abort, never an accidental disk read (playwright.ts:393-398).
            expect(await gate(`${url(granted)}%2Fstyle.css`)).toEqual({
                action: 'abort',
                reason: FILE_SCOPE_REASON
            });
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('refuses every file: request when the containment directory is unknown', async () => {
        // No boundary means no containment claim, so the narrower answer is to refuse
        // rather than to trust the page's own file paths.
        const gate = createScreenshotRouteGate({ mode: 'file' });

        expect(await gate('file:///srv/pages/style.css')).toEqual({
            action: 'abort',
            reason: FILE_SCOPE_REASON
        });
    });
});

// ---------------------------------------------------------------------------
// 1c. The REAL-PATH containment rule (T8 / R2)
// ---------------------------------------------------------------------------
//
// The URL prefix alone was a symlink bypass: `link.css -> ../outside/secret.css` has an
// in-grant URL and reads a file outside the grant. These pins create the real fixtures —
// symlinks cannot be faked by a URL — and assert the filesystem verdict, including the
// fail-closed answer for a target that cannot be resolved.

describe('createScreenshotRouteGate — file: real-path containment (T8)', () => {
    const url = (path: string): string => pathToFileURL(path).href;

    // Resolved inside the test bodies: `repositoryRoot` is declared below this describe, and
    // a describe callback runs during module evaluation.
    const prepare = async (): Promise<{ root: string; granted: string; outside: string }> => {
        const root = join(repositoryRoot(), 'Temp', 't8-route-gate');
        const granted = join(root, 'granted');
        const outside = join(root, 'outside');

        await rm(root, { recursive: true, force: true });
        await mkdir(join(granted, 'assets'), { recursive: true });
        await mkdir(join(granted, 'linked-inside'), { recursive: true });
        await mkdir(outside, { recursive: true });
        await writeFile(join(granted, 'report.html'), '<p>x</p>', 'utf8');
        await writeFile(join(granted, 'style.css'), 'body{}', 'utf8');
        await writeFile(join(granted, 'assets', 'app.js'), '1;', 'utf8');
        await writeFile(join(granted, 'linked-inside', 'inside.css'), 'body{}', 'utf8');
        await writeFile(join(outside, 'secret.css'), 'body{}', 'utf8');
        // In-grant symlinks whose real targets stay in the grant.
        await symlink(join(granted, 'linked-inside', 'inside.css'), join(granted, 'inside-link.css'));
        await symlink(join(granted, 'linked-inside'), join(granted, 'inside-link-dir'));
        // In-grant symlinks whose real targets escape it — the demonstrated bypass.
        await symlink(join(outside, 'secret.css'), join(granted, 'outside-link.css'));
        await symlink(outside, join(granted, 'outside-link-dir'));

        return { root, granted, outside };
    };

    it('allows real files and internal symlinks, and refuses every escaping symlink', async () => {
        const { root, granted, outside } = await prepare();
        const gate = createScreenshotRouteGate({ mode: 'file', fileDirectory: granted });

        try {
            // The ordinary case, the subdirectory case, and both internal-link spellings.
            for (const inside of [
                join(granted, 'report.html'),
                join(granted, 'style.css'),
                join(granted, 'assets', 'app.js'),
                join(granted, 'inside-link.css'),
                join(granted, 'inside-link-dir', 'inside.css')
            ]) {
                expect(await gate(url(inside))).toEqual({ action: 'continue' });
            }

            // A symlinked FILE and a symlinked DIRECTORY: the URL is inside the grant, the
            // real target is not. Both are refused, and the sentence is the file-scope one
            // rather than a host error.
            for (const escape of [
                join(granted, 'outside-link.css'),
                join(granted, 'outside-link-dir', 'secret.css'),
                join(outside, 'secret.css')
            ]) {
                expect(await gate(url(escape))).toEqual({ action: 'abort', reason: FILE_SCOPE_REASON });
            }

            // A target the filesystem cannot resolve is containment UNPROVEN, so it fails
            // closed with the same actionable sentence.
            expect(await gate(url(join(granted, 'missing.css')))).toEqual({
                action: 'abort',
                reason: FILE_SCOPE_REASON
            });
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('answers the path-aware containment question directly', async () => {
        const base = join(process.cwd(), 'Temp', 't8-path-inside');

        // `path.relative`, not `startsWith`: the sibling whose NAME shares the prefix is
        // outside, and an `..` hop is outside even after textual normalisation.
        expect(await isPathInside(base, base)).toBe(true);
        expect(await isPathInside(base, join(base, 'a', 'b.css'))).toBe(true);
        expect(await isPathInside(base, `${base}.secret`)).toBe(false);
        expect(await isPathInside(base, join(base, '..', 'outside.css'))).toBe(false);
    });
});

describe('resolveFileSource — the boundary the file gate enforces', () => {
    it('resolves a relative path against the working directory and derives url + directory together', async () => {
        // `path`, `url` and `directory` come from ONE resolution, which is what keeps the
        // gate's boundary from disagreeing with the path that was navigated to
        // (playwright.ts:211-236).
        const resolved = await resolveFileSource('docs/page.html');

        expect(resolved.path).toBe(`${process.cwd()}/docs/page.html`);
        expect(resolved.url).toBe(`file://${process.cwd()}/docs/page.html`);
        expect(resolved.directory).toBe(`${process.cwd()}/docs`);
    });

    it('keeps an absolute path absolute, with its own directory as the boundary', async () => {
        const resolved = await resolveFileSource('/srv/pages/report.html');

        expect(resolved.path).toBe('/srv/pages/report.html');
        expect(resolved.url).toBe('file:///srv/pages/report.html');
        expect(resolved.directory).toBe('/srv/pages');
    });

    it('answers the same resolver shape `createAddressResolver` promises', async () => {
        // What the harness wires into `createPlaywrightEngine({ resolver })` is a FACTORY:
        // it yields the `DnsLookup` the gate holds, or `undefined` when there is no
        // resolver to hold. `off: true` and an injected lookup are the two branches that
        // settle without ever importing `node:dns`, so they are pinned as exact values.
        const off = createAddressResolver({ off: true });

        expect(await off()).toBeUndefined();

        const lookup = async () => ['93.184.216.34'];

        expect(await createAddressResolver({ lookup })()).toBe(lookup);

        // The third branch is the lazy `node:dns/promises` import, which DOES exist in
        // this Node runtime: the factory settles to a function, and the gate then runs the
        // second pass for real. A runtime whose import throws settles to `undefined`
        // instead, which the gate reads as "no second gate" — the same fail-open answer
        // `off: true` gives, pinned above. Nothing below calls the lookup, so the suite
        // never asks DNS a question.
        expect(typeof (await createAddressResolver()())).toBe('function');
    });
});

// ---------------------------------------------------------------------------
// 1b. The `file` PREFLIGHT (R4) and the gate's tool-neutral wording
// ---------------------------------------------------------------------------

// Repo-root `Temp/` — resolved by walking up to the repo root, because Vite's module URL in a
// test transform is not guaranteed to be a `file:` URL. Scratch never lands in OS temp and
// never depends on the runner's cwd (root run vs package run).
const repositoryRoot = (): string => {
    let current = process.cwd();

    for (;;) {
        if (existsSync(join(current, 'packages', 'underload', 'harness'))) return current;

        const parent = dirname(current);

        if (parent === current) return process.cwd();

        current = parent;
    }
};

const PREFLIGHT_DIRECTORY = join(repositoryRoot(), 'Temp', 't5-route-gate');

const coded = (code: string | undefined): Error => {
    const error = new Error(`synthetic ${code ?? 'uncoded'} failure`);

    if (code !== undefined) (error as { code?: string }).code = code;

    return error;
};

describe('the file preflight (R4)', () => {
    it('classifies every errno the caller can act on, and preserves an unknown one', () => {
        // The classifier is the ONE place the four sentences are decided; the real doors call
        // it from `assertFileSourceReadable`. `ENOENT` and `ENOTDIR` mean "the path is not
        // there" (a missing parent directory is the second), `EACCES`/`EPERM` mean "it is
        // there and this process may not read it", and anything else keeps its errno.
        expect(fileSourceFailureMessage('screenshot', '/srv/a.html', coded('ENOENT'))).toBe(
            'screenshot "file" does not exist: /srv/a.html'
        );
        expect(fileSourceFailureMessage('screenshot', '/srv/a.html', coded('ENOTDIR'))).toBe(
            'screenshot "file" does not exist: /srv/a.html'
        );
        expect(fileSourceFailureMessage('browser', '/srv/a.svg', coded('EACCES'))).toBe(
            'browser "file" is not readable: /srv/a.svg'
        );
        expect(fileSourceFailureMessage('browser', '/srv/a.svg', coded('EPERM'))).toBe(
            'browser "file" is not readable: /srv/a.svg'
        );
        expect(fileSourceFailureMessage('screenshot', '/srv/a.html', coded('EIO'))).toBe(
            'screenshot "file" could not be read (EIO): /srv/a.html'
        );
        // No errno is still one bounded, actionable sentence rather than a raw stack.
        expect(fileSourceFailureMessage('screenshot', '/srv/a.html', new Error('boom'))).toBe(
            'screenshot "file" could not be read: /srv/a.html'
        );
    });

    it('refuses a missing path, a directory, and a missing parent with the exact sentence', async () => {
        await mkdir(PREFLIGHT_DIRECTORY, { recursive: true });

        const missing = join(PREFLIGHT_DIRECTORY, 'missing.html');

        try {
            await expect(assertFileSourceReadable('screenshot', missing)).rejects.toThrow(
                `screenshot "file" does not exist: ${missing}`
            );
            await expect(assertFileSourceReadable('browser', PREFLIGHT_DIRECTORY)).rejects.toThrow(
                `browser "file" is not a regular file: ${PREFLIGHT_DIRECTORY}`
            );
            await expect(assertFileSourceReadable('browser', join(PREFLIGHT_DIRECTORY, 'missing', 'child.html'))).rejects.toThrow(
                `browser "file" does not exist: ${join(PREFLIGHT_DIRECTORY, 'missing', 'child.html')}`
            );
        } finally {
            await rm(PREFLIGHT_DIRECTORY, { recursive: true, force: true });
        }
    });

    // `chmod 000` denies the open only as a non-root POSIX user on a mount whose mode bits
    // bind; on Windows, as root, or on a permission-ignoring mount (the repo's fuseblk Temp
    // reports 0777 for every chmod) the kernel still reads it. The EACCES classifier is
    // pinned exactly above, independently, so this real-door case is the one
    // environment-dependent leg; probe the actual `access(R_OK)` denial before asserting it.
    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
        'refuses an unreadable file with the same sentence',
        async () => {
            await mkdir(PREFLIGHT_DIRECTORY, { recursive: true });

            const unreadable = join(PREFLIGHT_DIRECTORY, 'unreadable.html');

            try {
                // Capability probe: only on a host whose 0000 file really fails R_OK is
                // there an unreadable fixture to refuse; skip just this leg elsewhere.
                if (!(await probeModeBlocksFileRead(PREFLIGHT_DIRECTORY))) return;

                await writeFile(unreadable, '<p>secret</p>', 'utf8');
                await chmod(unreadable, 0o000);

                await expect(assertFileSourceReadable('browser', unreadable)).rejects.toThrow(
                    `browser "file" is not readable: ${unreadable}`
                );
            } finally {
                await chmod(unreadable, 0o600).catch(() => undefined);
                await rm(PREFLIGHT_DIRECTORY, { recursive: true, force: true });
            }
        }
    );

    it('preflights BEFORE the pool is acquired, so a missing file pays for no browser', async () => {
        const acquire = vi.fn(async () => {
            throw new Error('the pool must not be acquired for a missing file');
        });
        const pool: BrowserPool = {
            acquire,
            closeAll: async () => undefined,
            size: () => 0
        };
        const engine = createPlaywrightEngine({}, { pool, resolver: noResolver });
        const resolved = await resolveFileSource(join(repositoryRoot(), 'Temp', 't5-route-gate', 'missing.html'));
        const message = await engine
            .open(urlRequest({ source: { mode: 'file', ...resolved } }))
            .then(
                () => 'resolved',
                (error: unknown) => (error as Error).message
            );

        expect(message).toBe(`screenshot "file" does not exist: ${resolved.path}`);
        expect(acquire).not.toHaveBeenCalled();
    });

    it('lets the live gate name the `browser` tool instead of `screenshot`', async () => {
        const gate = createScreenshotRouteGate({ mode: 'url', label: 'browser' });

        expect(await gate('http://127.0.0.1/x')).toEqual({
            action: 'abort',
            reason:
                'the address is private or loopback, which browser refuses unless the host is in `allowedHosts`'
        });
        expect(await gate('file:///etc/passwd')).toEqual({
            action: 'abort',
            reason: 'the request scheme is not allowed for browser'
        });
        expect(await gate('https://example.com/')).toEqual({ action: 'continue' });
    });
});

// ---------------------------------------------------------------------------
// 2. The wiring: a fake Chromium driven by the REAL engine and the REAL pool
// ---------------------------------------------------------------------------

// What the fake records, in the order it happened. `route` is the `context.route`
// registration itself; the gate is only real if it lands BEFORE the navigation.
// `context:on:<event>` / `page:on:<event>` are the EVENT-listener registrations
// (`context.on('page')` for popups, `page.on('dialog')` for dialogs,
// playwright.ts:1069-1077) — recorded rather than no-oped so a deleted registration
// fails an assertion instead of passing silently.
type FakeEvent = string;

type FakeRoute = PlaywrightRouteLike & {
    url: string;
    aborts: number;
    continues: number;
};

// The tiny route object the engine's handler touches: `route.request().url()`,
// `route.abort()`, `route.continue()` — nothing else (playwright.ts:81-85).
const fakeRoute = (url: string): FakeRoute => {
    const route: FakeRoute = {
        url,
        aborts: 0,
        continues: 0,
        request: () => ({ url: () => url }),
        abort: () => {
            route.aborts += 1;
        },
        continue: () => {
            route.continues += 1;
        }
    };

    return route;
};

type FakeOptions = {
    // What `page.goto`/`setContent` does on top of the interception. A real Chromium whose
    // navigation was aborted by the route handler rejects the navigation with
    // `net::ERR_FAILED`, and the test that pins the failure SENTENCE needs to reproduce
    // exactly that.
    navigate?: (url: string) => void;
    // What `page.screenshot` returns; throwing is how the clip-fallback path is provoked.
    shot?: (options: Record<string, unknown>) => Uint8Array;
    // What `page.evaluate` answers (the geometry script for `measure`).
    geometry?: { width: number; height: number };
    // What `chromium.launch` RESOLVES with, replacing the fake's single shared browser.
    // A rejected promise is how §5's launch-failure sentence is provoked, and a fresh
    // browser per call (see `newBrowser` below) is how the pool's disconnect race is driven
    // — the default one-browser-per-fake is what the "launches once per key" pin needs, so
    // both stay.
    launch?: () => PlaywrightBrowserLike | Promise<PlaywrightBrowserLike>;
    // The `connectOverCDP` twin, for an endpoint that is not listening.
    connect?: (endpoint: string) => PlaywrightBrowserLike | Promise<PlaywrightBrowserLike>;
    // The §5 selector wait's answer, with the coupling the R5 diagnostics need: the call
    // watchdog closes the CONTEXT, and a real Chromium then rejects a still-pending
    // `waitForSelector` with a closed-target error instead of `TimeoutError`. `onClose`
    // registers a rejecter that `context.close()` fires, so "the watchdog won the race" is
    // reproducible offline instead of by timing.
    waitForSelector?: (
        selector: string,
        options: Record<string, unknown> | undefined,
        onClose: (reject: (error: Error) => void) => void
    ) => Promise<unknown> | unknown;
};

const createFakeChromium = (events: FakeEvent[], options: FakeOptions = {}) => {
    const pageCalls: Array<{ method: string; options: Record<string, unknown> }> = [];
    const contextOptions: Array<Record<string, unknown>> = [];
    const launchOptions: Array<Record<string, unknown>> = [];
    const viewportSizes: Array<{ width: number; height: number }> = [];
    const routes: FakeRoute[] = [];
    // Rejecters for waits still pending when the engine's abort handler closes the context.
    const closeWaiters: Array<(error: Error) => void> = [];
    let routeHandler: ((route: PlaywrightRouteLike) => void | Promise<void>) | undefined;
    let scrollY: number | undefined;

    // An `on()` registration: the label lands in `events` (so ORDER relative to the route
    // and the navigation is pinned), and the handler is kept so a test can fire it the way
    // Chromium does. A no-op `on` would let §6's popup-closing and dialog-dismissal be
    // deleted from playwright.ts:1069-1077 with this whole file still green.
    const listeners: Array<{ target: 'context' | 'page'; event: string; handler: (...args: any[]) => void }> = [];
    const on = (target: 'context' | 'page') => (event: string, handler: (...args: any[]) => void) => {
        events.push(`${target}:on:${event}`);
        listeners.push({ target, event, handler });
    };

    // One interception: build the fake route, hand it to the handler the engine installed,
    // and report whether the gate aborted it. Both `page.goto` (the navigation, which
    // Playwright routes BEFORE it resolves) and the explicit per-request feeds below use
    // this one path, so a test cannot accidentally pin a wiring that real Chromium does not
    // have.
    const intercept = async (url: string): Promise<FakeRoute> => {
        const route = fakeRoute(url);

        routes.push(route);
        await Promise.resolve(routeHandler?.(route));

        return route;
    };

    const page: PlaywrightPageLike = {
        goto: async (url) => {
            events.push('goto');
            pageCalls.push({ method: 'goto', options: { url } });

            const route = await intercept(url);

            if (route.aborts > 0) throw new Error(`page.goto: net::ERR_FAILED at ${url}`);

            options.navigate?.(url);
        },
        setContent: async (html) => {
            events.push('setContent');
            pageCalls.push({ method: 'setContent', options: { html } });
            options.navigate?.(html);
        },
        screenshot: async (init) => {
            const spec = (init ?? {}) as Record<string, unknown>;

            events.push(spec.clip === undefined ? 'screenshot' : 'screenshot:clip');
            pageCalls.push({ method: 'screenshot', options: spec });

            if (options.shot === undefined) return new Uint8Array([1]);

            return options.shot(spec);
        },
        evaluate: async (script, ...args) => {
            events.push('evaluate');

            if (typeof script === 'string' && script.includes('scrollHeight')) {
                return options.geometry ?? { width: 1280, height: 720 };
            }

            // The `window.scrollTo(0, y)` of the tile fallback, recorded so the fallback
            // can be pinned as "it did scroll to the band".
            if (typeof script === 'function' && String(script).includes('scrollTo')) {
                scrollY = args[0] as number;
            }

            return undefined;
        },
        setViewportSize: async (size) => {
            viewportSizes.push(size);
        },
        waitForSelector: async (selector, waitOptions) => {
            events.push(`waitForSelector:${selector}`);

            if (options.waitForSelector === undefined) return;

            return await options.waitForSelector(selector, waitOptions, (reject) => closeWaiters.push(reject));
        },
        // `page.on('dialog', …)` — recorded, see `on` above (playwright.ts:1075).
        on: on('page'),
        close: async () => {
            events.push('page:close');
        }
    };

    const context: PlaywrightContextLike = {
        newPage: async () => {
            events.push('newPage');

            return page;
        },
        route: async (pattern, handler) => {
            events.push(`route:${pattern}`);
            routeHandler = handler;
        },
        // `context.on('page', …)` — recorded, see `on` above (playwright.ts:1069).
        on: on('context'),
        close: async () => {
            events.push('context:close');

            // Closing a context rejects every pending operation on it, which is the mechanism
            // the one-shot watchdog relies on (`abortHandler` in playwright.ts). The R5 engine
            // tests use this to reproduce a `waitForSelector` the watchdog interrupted.
            for (const reject of closeWaiters.splice(0)) {
                reject(new Error('waitForSelector: Target page, context or browser has been closed'));
            }
        }
    };

    // One `newContext`, shared by the default browser and by every `newBrowser` below: the
    // engine only ever needs a context that answers, and the fake's whole page/route
    // machinery lives at that level.
    const newContext = async (init?: Record<string, unknown>): Promise<PlaywrightContextLike> => {
        events.push('newContext');
        contextOptions.push(init ?? {});

        return context;
    };

    const browser: PlaywrightBrowserLike = {
        newContext,
        close: async () => {
            events.push('browser:close');
        }
    };

    // A SEPARATE browser object, for the pool pins that need more than one: the default
    // fake hands every launch the same object, which is exactly what "launches once per
    // key, shares the browser" proves, but the disconnect race needs one object per launch
    // so a test can tell the corpse from the replacement.
    //
    // `on` is recorded rather than no-oped: the pool registers a `disconnected` listener on
    // every browser it opens (playwright.ts:769), and `emitDisconnected` is Chromium firing
    // it. `closes()` counts the closes THIS browser got, which is the only way to prove a
    // replacement is really registered in the pool — `closeAll()` closing it is the claim.
    //
    // `disconnectOnClose` fires that listener FROM `close()`, because that is the order a
    // real Chromium gives: closing a browser IS the disconnect, so the pool's own
    // `closeAll()` wakes its queue mid-await. A test that needs that ordering gets it from
    // the fake rather than by hand-firing an event inside an await.
    const newBrowser = (label: string, options: { disconnectOnClose?: boolean } = {}) => {
        const listeners: Array<{ event: string; handler: (...args: any[]) => void }> = [];
        let closes = 0;

        const emitDisconnected = (): void => {
            for (const listener of listeners) {
                if (listener.event === 'disconnected') listener.handler();
            }
        };

        const fresh: PlaywrightBrowserLike = {
            newContext,
            close: async () => {
                closes += 1;
                events.push(`browser:close:${label}`);

                if (options.disconnectOnClose === true) emitDisconnected();
            },
            on: (event, handler) => {
                listeners.push({ event, handler });
            }
        };

        return { browser: fresh, closes: () => closes, emitDisconnected };
    };

    const module: PlaywrightModuleLike = {
        chromium: {
            launch: async (init) => {
                events.push('launch');
                launchOptions.push(init ?? {});

                if (options.launch !== undefined) return await options.launch();

                return browser;
            },
            connectOverCDP: async (endpoint) => {
                events.push(`connectOverCDP:${endpoint}`);

                if (options.connect !== undefined) return await options.connect(endpoint);

                return browser;
            }
        }
    };

    return {
        module,
        newBrowser,
        // The engine's own capture page, so a test can hand the popup handler the SAME
        // object and prove the `popup === page` guard.
        page,
        contextOptions,
        launchOptions,
        pageCalls,
        viewportSizes,
        routes,
        scrollYOf: () => scrollY,
        // Feeds one URL through the handler the engine installed, and waits for the
        // decision to have been applied — Playwright awaits the handler the same way.
        gate: async (url: string) => {
            const route = fakeRoute(url);

            routes.push(route);
            await Promise.resolve(routeHandler?.(route));

            return route;
        },
        handlerInstalled: () => routeHandler !== undefined,
        // The handler registered for one `target`+`event`, or undefined when the engine
        // never registered one. The `events` order below pins WHICH registrations exist
        // (exactly `page` on the context and `dialog` on the page); this accessor lets a
        // test prove each handler still DOES something (closes the popup, dismisses the
        // dialog) rather than merely being present.
        listener: (target: 'context' | 'page', event: string) =>
            listeners.find((entry) => entry.target === target && entry.event === event)?.handler
    };
};

// A browser the fake made, with the two probes the pool pins need: how many times THIS
// object was closed (`closeAll()` reaching it is the claim every one of those pins makes),
// and the `disconnected` event Chromium fires. Named because five pool pins need it.
type FakeBrowserHandle = ReturnType<ReturnType<typeof createFakeChromium>['newBrowser']>;

// One canonical resolved request (the shape `tools/browser/index.ts` builds after
// validation), written literally so the pins below are about the engine, not the tool.
const urlRequest = (init: Partial<ScreenshotResolvedRequest> = {}): ScreenshotResolvedRequest => ({
    source: { mode: 'url', url: 'https://example.com/' },
    viewport: { width: 1280, height: 720, deviceScaleFactor: 1 },
    fullPage: false,
    waitUntil: 'load',
    delayMs: 0,
    timeoutMs: 30_000,
    colorScheme: 'light',
    maxBytes: 0,
    ...init
});

const fakePool = (fake: ReturnType<typeof createFakeChromium>) =>
    createBrowserPool({ loadModule: async () => fake.module });

// A resolver that never asks DNS, so the fake captures stay offline whatever the host.
const noResolver = async () => undefined;

// Drains the microtask queue. The pool and the capture are ENTIRELY promise-based, so a test
// that wants to state a state ("the launch is in flight", "the route handler is installed")
// rather than race it takes a MACROTASK tick: a bare `await` buys one microtask turn, which
// is not enough to settle a chain of them, and a fixed 25 ms sleep would be a race that
// happens to pass. Nothing in these fakes waits on a timer, so one tick settles everything.
const settled = async (): Promise<void> => {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
};

describe('createPlaywrightEngine — the wiring §6 and §5 require', () => {
    it('installs the gate on the context before any navigation, and opens the context with the requested posture', async () => {
        const events: FakeEvent[] = [];
        const fake = createFakeChromium(events);
        const pool = fakePool(fake);
        const engine = createPlaywrightEngine({}, { pool, resolver: noResolver });

        const session = await engine.open(urlRequest());

        // §5 step 2 + §6 "gate EVERY request": the `**/*` handler exists before the
        // navigation, on the CONTEXT (so popups and frames are covered too), and the
        // settlement script runs after it. The two `on:` entries are §6's popup-closing
        // and dialog-dismissal registrations (playwright.ts:1069-1077), pinned as EXACTLY
        // these two on these two objects and in this order: AFTER `newPage` —
        // `context.on('page')` also fires for the page `newPage()` just made, so a handler
        // installed before it would close the capture target — and BEFORE the route and the
        // navigation, so a popup or dialog raised during the load already has one.
        expect(events).toEqual([
            'launch',
            'newContext',
            'newPage',
            'context:on:page',
            'page:on:dialog',
            'route:**/*',
            'goto',
            'evaluate'
        ]);
        expect(fake.handlerInstalled()).toBe(true);

        // The context posture of §5 step 1 + the service-worker/download refusals of §6:
        // a service worker is a bypass route around `context.route`, and a download would
        // stall a call nobody is waiting for.
        expect(fake.contextOptions).toEqual([
            {
                viewport: { width: 1280, height: 720 },
                deviceScaleFactor: 1,
                colorScheme: 'light',
                serviceWorkers: 'block',
                acceptDownloads: false
            }
        ]);
        expect(fake.launchOptions).toEqual([{ headless: true }]);

        // The navigation carries §3's `waitUntil` and the call's hard bound.
        expect(fake.pageCalls[0]).toEqual({ method: 'goto', options: { url: 'https://example.com/' } });

        // The registrations are not decorative — the fake RECORDS the handlers, so each is
        // fired here the way Chromium fires it. Deleting a registration, registering it on
        // the wrong object, or emptying its body all fail below.
        const popupHandler = fake.listener('context', 'page');
        expect(popupHandler).toBeTypeOf('function');

        const closed: string[] = [];
        popupHandler?.({ close: () => closed.push('popup') });
        expect(closed).toEqual(['popup']);

        // The `popup === page` guard (playwright.ts:1070): the handler also sees the page
        // `newPage()` made, and closing THAT would destroy the capture target — so the
        // engine's own page must not be closed.
        popupHandler?.(fake.page);
        expect(events).not.toContain('page:close');

        const dialogHandler = fake.listener('page', 'dialog');
        expect(dialogHandler).toBeTypeOf('function');

        const dismissed: string[] = [];
        dialogHandler?.({ dismiss: () => dismissed.push('dialog') });
        expect(dismissed).toEqual(['dialog']);

        await session.close();
        await pool.closeAll();
    });

    it('refuses a private top-level URL with the RULE, not with net::ERR_FAILED', async () => {
        // §10 criteria 5 and 6 are about the ANSWER the model gets. Chromium reports a
        // blocked navigation as `net::ERR_FAILED`, which names neither the rule nor the
        // `allowedHosts` escape hatch, so the engine keeps the first gate refusal and
        // puts it in the sentence (playwright.ts:905-917).
        const events: FakeEvent[] = [];
        const fake = createFakeChromium(events, {
            // What Chromium really does once the route handler aborted the document.
            navigate: () => {
                throw new Error('page.goto: net::ERR_FAILED at http://127.0.0.1:8765/x');
            }
        });
        const pool = fakePool(fake);
        const engine = createPlaywrightEngine({}, { pool, resolver: noResolver });

        await expect(engine.open(urlRequest({ source: { mode: 'url', url: 'http://127.0.0.1:8765/x' } }))).rejects.toThrow(
            `screenshot refused the page: ${PRIVATE_HOST_REASON}.`
        );

        await pool.closeAll();
    });

    it('applies the gate per request: a public page continues and a private subresource is aborted', async () => {
        // §6 R6: the whole point of routing on the CONTEXT. One capture, one gate
        // instance, three requests — the fake routes observe exactly the actions the real
        // browser would take.
        const events: FakeEvent[] = [];
        const fake = createFakeChromium(events);
        const pool = fakePool(fake);
        const engine = createPlaywrightEngine({}, { pool, resolver: noResolver });

        const session = await engine.open(urlRequest());

        expect((await fake.gate('https://example.com/')).continues).toBe(1);
        expect((await fake.gate('https://cdn.example.com/app.js')).continues).toBe(1);

        const sub = await fake.gate('http://evil.example/img.png');

        // `evil.example` is public by FORM, so without a resolver it continues; the
        // private literal is the case that must abort mid-capture.
        expect(sub.continues).toBe(1);

        const privateSub = await fake.gate('http://169.254.169.254/latest/meta-data/');

        expect(privateSub.aborts).toBe(1);
        expect(privateSub.continues).toBe(0);

        // A redirect hop re-enters routing per hop (§6 "follows redirects"), and the hop
        // to a private address is refused on its own verdict — the public origin does not
        // license the destination.
        const hop = await fake.gate('http://10.0.0.5/redirected');

        expect(hop.aborts).toBe(1);

        // The allowlist posture is per harness configuration, so the SAME capture with
        // `allowedHosts` lets the local dev server in (§10 criterion 5, at the engine
        // level rather than only at the tool's argument check).
        const allowedEvents: FakeEvent[] = [];
        const allowedFake = createFakeChromium(allowedEvents);
        const allowedPool = fakePool(allowedFake);
        const allowedEngine = createPlaywrightEngine(
            { allowedHosts: ['127.0.0.1'] },
            { pool: allowedPool, resolver: noResolver }
        );

        const allowedSession = await allowedEngine.open(urlRequest({ source: { mode: 'url', url: 'http://127.0.0.1:8765/x' } }));
        const local = await allowedFake.gate('http://127.0.0.1:8765/x');

        expect(local.continues).toBe(1);
        expect(local.aborts).toBe(0);

        await session.close();
        await allowedSession.close();
        await pool.closeAll();
        await allowedPool.closeAll();
    });

    it('captures each rung with §5 step 7, and makes a tile clip document-relative via fullPage', async () => {
        const events: FakeEvent[] = [];
        const fake = createFakeChromium(events);
        const pool = fakePool(fake);
        const engine = createPlaywrightEngine({}, { pool, resolver: noResolver });

        const session = await engine.open(urlRequest({ fullPage: true }));

        // A rung of the fitter's ladder, spelled with the engine's OWN contract type so a
        // future drift in `ScreenshotCaptureSpec` is a compile error here rather than a
        // silent widening of what the tool may ask for.
        const tileRung: ScreenshotCaptureSpec = {
            type: 'png',
            scale: 'device',
            clip: { x: 0, y: 10_000, width: 1_280, height: 10_000 }
        };

        const rung = await session.capture({ type: 'jpeg', scale: 'css', quality: 70 });

        // `animations: 'disabled'` and `caret: 'hide'` are determinism, not decoration: a
        // looping animation makes the image a frame nobody chose. `timeout` carries the
        // call's bound so a hung capture cannot outlive `timeoutMs`.
        // (`pageCalls[pageCalls.length - 1]` rather than `.at(-1)`: the package's tsconfig
        // lib list stops before es2022, so `.at` is not in the type environment.)
        expect(fake.pageCalls[fake.pageCalls.length - 1]).toEqual({
            method: 'screenshot',
            options: {
                type: 'jpeg',
                scale: 'css',
                animations: 'disabled',
                caret: 'hide',
                timeout: 30_000,
                quality: 70,
                fullPage: true
            }
        });
        // The MIME follows the RUNG, never the request, and the bytes are handed through.
        expect(rung.mime).toBe('image/jpeg');

        // THE BANDED SHAPE, as ./playwright.ts:1196-1213 now emits it: a tile clip travels WITH
        // `fullPage: true`, because that is what makes `clip` DOCUMENT-relative and bounding.
        // The shape this replaces — `clip` without `fullPage` — is viewport-relative on this
        // Chromium build: band 1 came back a 720 px scrap and band 2 was refused outright, the
        // silent under-capture §5 warns about. A PNG rung still never carries `quality`.
        await session.capture(tileRung);

        expect(fake.pageCalls[fake.pageCalls.length - 1]).toEqual({
            method: 'screenshot',
            options: {
                type: 'png',
                scale: 'device',
                animations: 'disabled',
                caret: 'hide',
                timeout: 30_000,
                fullPage: true,
                clip: { x: 0, y: 10_000, width: 1_280, height: 10_000 }
            }
        });

        await session.close();
        await pool.closeAll();
    });

    it('falls back to a resized viewport when a clip beyond the viewport is refused', async () => {
        // §5's clip caveat, honoured rather than assumed: some Chromium/Playwright
        // pairings cannot clip outside the initial viewport. The PRIMARY path is the clip,
        // which ./playwright.smoke.test.ts proves on a real Chromium for both bands, and
        // forces THIS fallback there too (a clip the build accepts but renders at the wrong
        // size); the fallback the spec prescribes is "resize the viewport to the band, scroll
        // to its y, capture the viewport with neither `clip` nor `fullPage`", with the
        // viewport restored afterwards — otherwise every later rung of the ladder would see a
        // different layout.
        const events: FakeEvent[] = [];
        const fake = createFakeChromium(events, {
            shot: (spec) => {
                if (spec.clip !== undefined) throw new Error('Clipped area is either larger than scroll size or inside invisible content');

                return new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
            }
        });
        const pool = fakePool(fake);
        const engine = createPlaywrightEngine({}, { pool, resolver: noResolver });

        const session = await engine.open(urlRequest({ fullPage: true }));
        const shot = await session.capture({
            type: 'png',
            scale: 'device',
            clip: { x: 0, y: 10_000, width: 1_280, height: 10_000 }
        });

        expect(shot.data).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
        // Clipped attempt, then the unclipped viewport capture of the same rung.
        expect(events.filter((event) => event.startsWith('screenshot'))).toEqual([
            'screenshot:clip',
            'screenshot'
        ]);
        // Band-sized viewport, scroll to the band's y, then the ORIGINAL viewport restored.
        expect(fake.viewportSizes).toEqual([
            { width: 1_280, height: 10_000 },
            { width: 1_280, height: 720 }
        ]);
        expect(fake.scrollYOf()).toBe(10_000);

        await session.close();
        await pool.closeAll();
    });

    it('releases the page, the context and the concurrency slot from close(), whatever happened', async () => {
        // §5: "close the context in `finally`" and "release the concurrency slot in
        // `finally`". With `maxConcurrency: 1` an unreleased lease is a permanent deadlock,
        // so the pin that matters is not "close was called" but "a second capture starts".
        const events: FakeEvent[] = [];
        const fake = createFakeChromium(events);
        const pool = fakePool(fake);
        const engine = createPlaywrightEngine({ maxConcurrency: 1 }, { pool, resolver: noResolver });

        const first = await engine.open(urlRequest());

        await first.close();

        expect(events.filter((event) => event === 'page:close')).toEqual(['page:close']);
        expect(events.filter((event) => event === 'context:close')).toEqual(['context:close']);
        // The shared browser is still open — that is the pool's job, not the session's.
        expect(events.filter((event) => event === 'browser:close')).toEqual([]);

        const second = await engine.open(urlRequest());

        expect(events.filter((event) => event === 'launch')).toHaveLength(1);
        await second.close();
        await pool.closeAll();
    });
});

// ---------------------------------------------------------------------------
// The selector wait's diagnostics (R5, 2026-11-30)
// ---------------------------------------------------------------------------
//
// `settlePage` wraps ONLY the selector wait (./playwright.ts). The engine is the one-shot
// caller that merges the CALLER's signal and its own watchdog into a single controller, so
// these pins are about the predicate split: a caller's cancellation keeps the cancelled
// sentence, a watchdog that closes the context under the wait is the selector's deadline, and
// a page crash or an invalid selector still gets the generic render sentence.

describe('createPlaywrightEngine — the waitForSelector diagnostics (R5)', () => {
    // Read the rejection message, so the assertion is ONE exact sentence rather than a partial
    // match that a raw Playwright payload could also satisfy.
    const rejectionOf = async (run: Promise<unknown>): Promise<string> =>
        await run.then(
            () => {
                throw new Error('the capture was expected to fail');
            },
            (error: unknown) => (error as Error).message
        );

    it('reports Playwright\'s own selector timeout as the waitForSelector sentence, with no Call log', async () => {
        const events: FakeEvent[] = [];
        const fake = createFakeChromium(events, {
            waitForSelector: async () => {
                const error = new Error(
                    "waitForSelector: Timeout 9000ms exceeded.\nCall log:\n  - waiting for locator('#app') to be attached"
                );

                // The NAME is the stable field a real Playwright error carries.
                error.name = 'TimeoutError';

                throw error;
            }
        });
        const engine = createPlaywrightEngine({}, { pool: fakePool(fake), resolver: noResolver });

        const message = await rejectionOf(engine.open(urlRequest({ waitForSelector: '#app', timeoutMs: 9_000 })));

        expect(message).toBe('screenshot "waitForSelector" never matched "#app" within 9000 ms.');
        expect(message).not.toContain('Call log');
        expect(message).not.toContain('locator');
    });

    it('blames the selector when the call watchdog closes the context under the wait (R5)', async () => {
        // The watchdog starts BEFORE navigation, so it can win the race: it aborts the merged
        // controller, the context closes, and the pending wait rejects with a closed-target
        // error rather than `TimeoutError`. The caller did not abort, so the sentence is the
        // selector's deadline — the exact shape a model with `waitForSelector` can act on.
        const events: FakeEvent[] = [];
        const fake = createFakeChromium(events, {
            waitForSelector: (_selector, _options, onClose) =>
                new Promise<unknown>((_resolve, reject) => onClose(reject))
        });
        const engine = createPlaywrightEngine({}, { pool: fakePool(fake), resolver: noResolver });

        const message = await rejectionOf(engine.open(urlRequest({ waitForSelector: '#app', timeoutMs: 25 })));

        expect(message).toBe('screenshot "waitForSelector" never matched "#app" within 25 ms.');
        // The watchdog really did the teardown: closing the context is what rejects the wait.
        expect(events).toContain('context:close');
    });

    it('keeps the caller\'s cancellation ahead of the selector sentence (R5)', async () => {
        const events: FakeEvent[] = [];
        const fake = createFakeChromium(events, {
            waitForSelector: (_selector, _options, onClose) =>
                new Promise<unknown>((_resolve, reject) => onClose(reject))
        });
        const engine = createPlaywrightEngine({}, { pool: fakePool(fake), resolver: noResolver });
        const controller = new AbortController();

        // Let the capture reach the selector wait, then cancel it.
        const opening = engine.open(urlRequest({ waitForSelector: '#app', timeoutMs: 25 }), controller.signal);

        setTimeout(() => controller.abort(), 5);

        const message = await rejectionOf(opening);

        // The cancellation sentence, never "waitForSelector never matched": the caller owns a
        // remedy (`timeoutMs`) that does not apply to a call they stopped.
        expect(message).toBe('screenshot was cancelled.');
    });

    it('keeps a non-timeout selector failure on the generic render sentence (R5)', async () => {
        const events: FakeEvent[] = [];
        const fake = createFakeChromium(events, {
            waitForSelector: () => {
                // No `name`, no timeout clause: an invalid selector is not a deadline, and the
                // existing generic handling is what reports it.
                throw new Error('Unexpected token "!" while parsing css selector');
            }
        });
        const engine = createPlaywrightEngine({}, { pool: fakePool(fake), resolver: noResolver });

        const message = await rejectionOf(engine.open(urlRequest({ waitForSelector: '#app' })));

        expect(message).toBe('screenshot could not render the page; the browser navigation or capture failed.');
    });
});

describe('the browser pool and the launch key (R9)', () => {
    it('keys the pool by launch identity, so a headed run never shares a headed-and-headless binary', () => {
        expect(launchKeyFor({})).toBe('["","",true]');
        expect(launchKeyFor({ endpoint: 'http://cdp.test' })).toBe('["http://cdp.test","",true]');
        expect(launchKeyFor({ executablePath: '/bin/chrome' })).toBe('["","/bin/chrome",true]');
        expect(launchKeyFor({ headless: false })).toBe('["","",false]');
        // Security posture is NOT part of the key: two harnesses that differ only in their
        // SSRF allowlist share one browser and pass their own gate per capture.
        expect(launchKeyFor({ allowedHosts: ['example.com'] })).toBe(launchKeyFor({}));
    });

    it('launches once per key, shares the browser across harnesses, and closes it on idle', async () => {
        const events: FakeEvent[] = [];
        const fake = createFakeChromium(events);
        const pool = createBrowserPool({ loadModule: async () => fake.module });
        const launch = async () => await fake.module.chromium.launch({ headless: true });

        const first = await pool.acquire('k', launch, { idleTimeoutMs: 5 });
        const second = await pool.acquire('k', launch);

        expect(events.filter((event) => event === 'launch')).toHaveLength(1);
        expect(first.browser).toBe(second.browser);
        expect(pool.size()).toBe(1);

        first.release();
        // Idempotent: a double release must not hand the slot to a third capture as well.
        first.release();

        expect(pool.size()).toBe(1);

        second.release();

        // The idle timer is short here (5 ms) and `unref()`ed in the real pool, so this
        // wait is deterministic and cannot hold the process.
        await new Promise<void>((resolve) => setTimeout(resolve, 25));

        expect(events.filter((event) => event === 'browser:close')).toHaveLength(1);
        expect(pool.size()).toBe(0);

        // A key with no browser left re-opens rather than handing back a corpse, which is
        // the state after an idle close or a `disconnected` event.
        const third = await pool.acquire('k', launch);

        expect(events.filter((event) => event === 'launch')).toHaveLength(2);
        third.release();

        await pool.closeAll();
        expect(pool.size()).toBe(0);
    });

    it('connects over CDP when an endpoint is configured, and an endpoint outranks executablePath', async () => {
        // §5's documented precedence: "connect to the browser this host already owns" is
        // the deliberate posture, and launching a second Chromium instead would leak a
        // process (playwright.ts:854-867).
        const events: FakeEvent[] = [];
        const fake = createFakeChromium(events);
        const pool = fakePool(fake);
        const engine = createPlaywrightEngine(
            { endpoint: 'http://cdp.test:9222', executablePath: '/bin/chrome' },
            { pool, resolver: noResolver }
        );

        const session = await engine.open(urlRequest());

        expect(events).toContain('connectOverCDP:http://cdp.test:9222');
        expect(events).not.toContain('launch');
        expect(fake.launchOptions).toEqual([]);

        await session.close();
        await pool.closeAll();
    });

    it('reports a headless launch with the binary when executablePath is set', async () => {
        const events: FakeEvent[] = [];
        const fake = createFakeChromium(events);
        const pool = fakePool(fake);
        const engine = createPlaywrightEngine(
            { executablePath: '/bin/chrome', headless: false },
            { pool, resolver: noResolver }
        );

        const session = await engine.open(urlRequest());

        expect(fake.launchOptions).toEqual([{ headless: false, executablePath: '/bin/chrome' }]);

        await session.close();
        await pool.closeAll();
    });

    it('turns a rejected launch into the install sentence, never the sliced Playwright error', async () => {
        // §5: "If the module or a browser cannot be resolved, the first call throws a
        // `HarnessError` naming the install command." The MODULE half is pinned in
        // ./screenshot.test.ts; this is the BINARY half. The rejection below is what
        // Playwright really answers, and unmapped it escaped the pool as a plain Error and
        // was re-wrapped by ./index.ts:444-451 with the message sliced to 200 characters —
        // which is how the install command disappeared from the sentence an operator can act
        // on. `launch` and `connectOverCDP` are inside the pool, above every capture-level
        // handler, so the mapping has to happen there.
        const events: FakeEvent[] = [];
        const fake = createFakeChromium(events, {
            launch: () =>
                Promise.reject(
                    new Error(
                        "browserType.launch: Failed to launch chromium because executable doesn't exist at /definitely/not/a/browser"
                    )
                )
        });
        const pool = fakePool(fake);
        const engine = createPlaywrightEngine(
            { executablePath: '/definitely/not/a/browser' },
            { pool, resolver: noResolver }
        );

        const failure = await engine.open(urlRequest()).then(
            (): Error => new Error('the capture was expected to fail'),
            (error: unknown) => error as Error
        );

        expect(failure).toBeInstanceOf(HarnessError);
        // The install sentence, WHOLE — a `HarnessError` passes through the generic wrap
        // untouched, so nothing has to survive a slice — plus the browser's own reason, which
        // the unqualified `catch` used to throw away. "The binary is there and cannot start"
        // (a missing shared library, a sandbox refusal, no DISPLAY) is the same remedy with a
        // different diagnosis, and the reason is the only word that tells them apart.
        expect(failure.message).toBe(
            launchFailure(
                "browserType.launch: Failed to launch chromium because executable doesn't exist at /definitely/not/a/browser"
            )
        );
        expect(failure.message).toContain('yarn playwright install chromium');
        // One attempted launch and nothing after it — no context on a browser that never
        // came up — and the failed launch is not memoized, so the key can re-open.
        expect(events).toEqual(['launch']);

        await pool.closeAll();
        expect(pool.size()).toBe(0);
    });

    it('turns a rejected connectOverCDP into one sentence naming the endpoint and the remedy', async () => {
        // The OTHER launch mode, the same §5 duty. Chromium's own text here is a multi-line
        // call log; the sentence collapses it (the `ECONNREFUSED` is the useful part) and
        // states both remedies — the peer that is not listening, and the package/build this
        // host may be missing — in the posture `BROWSER_ENGINE_MISSING_HINT` uses
        // (../../../server/harnesses/browser.ts:61).
        const events: FakeEvent[] = [];
        const fake = createFakeChromium(events, {
            connect: () =>
                Promise.reject(
                    new Error(
                        'connectOverCDP: connect ECONNREFUSED 127.0.0.1:9222\nCall log:\n  - navigating to "http://127.0.0.1:9222/json/version"'
                    )
                )
        });
        const pool = fakePool(fake);
        const engine = createPlaywrightEngine({ endpoint: 'http://127.0.0.1:9222' }, { pool, resolver: noResolver });

        const failure = await engine.open(urlRequest()).then(
            (): Error => new Error('the capture was expected to fail'),
            (error: unknown) => error as Error
        );

        expect(failure).toBeInstanceOf(HarnessError);
        expect(failure.message).toBe(
            endpointFailure(
                'http://127.0.0.1:9222',
                // The whitespace of the call log, collapsed: the sentence stays ONE sentence.
                'connectOverCDP: connect ECONNREFUSED 127.0.0.1:9222 Call log: - navigating to "http://127.0.0.1:9222/json/version"'
            )
        );
        expect(failure.message).toContain('yarn playwright install chromium');
        expect(events).toEqual(['connectOverCDP:http://127.0.0.1:9222']);

        await pool.closeAll();

        // THE BOUND. A real CDP call log is LONGER than 200 characters (the whole `Call log:`
        // block, with `<launching>` and `<ws-connect>` lines), and the parenthetical has to be
        // collapsed AND cut at 200 — otherwise one actionable sentence becomes a paragraph, and
        // the 200 that ./index.ts:444-451 would have kept is exactly what a caller used to lose.
        // The expected string below is the literal 200 characters, ending mid-word at `devto`:
        // a wider bound, or a dropped `.replace(/\s+/)`, changes it and fails here.
        const longEvents: FakeEvent[] = [];
        const longFake = createFakeChromium(longEvents, {
            connect: () =>
                Promise.reject(
                    new Error(`connectOverCDP: connect ECONNREFUSED 127.0.0.1:9222
Call log:
  - <launching> /root/.cache/ms-playwright/chromium_headless_shell-1255/chrome-linux/headless_shell
  - <ws-connect> ws://127.0.0.1:9222/devtools/browser/0e9b0a2c-0000-4000-8000-000000000000
  - navigating to "http://127.0.0.1:9222/json/version", waiting until "load"`)
                )
        });
        const longPool = fakePool(longFake);
        const longEngine = createPlaywrightEngine(
            { endpoint: 'http://127.0.0.1:9222' },
            { pool: longPool, resolver: noResolver }
        );

        const longFailure = await longEngine.open(urlRequest()).then(
            (): Error => new Error('the capture was expected to fail'),
            (error: unknown) => error as Error
        );

        expect(longFailure).toBeInstanceOf(HarnessError);
        expect(longFailure.message).toBe(
            endpointFailure(
                'http://127.0.0.1:9222',
                'connectOverCDP: connect ECONNREFUSED 127.0.0.1:9222 Call log: - <launching> /root/.cache/ms-playwright/chromium_headless_shell-1255/chrome-linux/headless_shell - <ws-connect> ws://127.0.0.1:9222/devto'
            )
        );
        // The detail inside the sentence is exactly 200 characters of the collapsed log: the
        // cut lands mid-word (`devto`), the lines past it are gone, and no newline survives —
        // so removing the bound, or the collapse, changes the string above and fails here.
        expect(longFailure.message).toContain('ws://127.0.0.1:9222/devto');
        expect(longFailure.message).not.toContain('navigating to');
        expect(longFailure.message).not.toContain('\n');

        await longPool.closeAll();
    });

    it('registers the browser that replaces one which disconnected beside a queued capture', async () => {
        // THE DROP RACE. `maxConcurrency: 1` parks the second acquire in the pool's queue
        // while the first capture still holds the only slot — the only state the race needs.
        // When the browser then disconnects, `dropEntry` deletes the entry and wakes the
        // waiter, and the waiter used to open its replacement INTO that dead entry: never in
        // `entries`, so `armIdleClose` bailed on `entry.closed` and `closeAll()` never saw
        // it — a Chromium that outlived every harness in the process.
        const events: FakeEvent[] = [];
        const launched: Array<ReturnType<ReturnType<typeof createFakeChromium>['newBrowser']>> = [];
        const fake = createFakeChromium(events, {
            // One browser OBJECT per launch, so the corpse and the replacement are
            // distinguishable and each close is attributable.
            launch: () => {
                const browser = fake.newBrowser(`b${launched.length}`);

                launched.push(browser);

                return browser.browser;
            }
        });
        const pool = createBrowserPool({ loadModule: async () => fake.module });
        const launch = async () => await fake.module.chromium.launch({ headless: true });

        const first = await pool.acquire('drop-race', launch, { maxConcurrency: 1, idleTimeoutMs: 0 });
        let woken = false;
        const secondOpening = pool.acquire('drop-race', launch, { maxConcurrency: 1, idleTimeoutMs: 0 }).then((lease) => {
            woken = true;

            return lease;
        });

        // Parked, not racing: the queue is what the drop has to wake.
        expect(woken).toBe(false);
        expect(launched).toHaveLength(1);

        launched[0]!.emitDisconnected();

        const second = await secondOpening;

        expect(woken).toBe(true);
        expect(launched).toHaveLength(2);
        expect(second.browser).toBe(launched[1]!.browser);
        // THE CLAIM: the replacement is in the pool, so the idle close and `closeAll()` can
        // reach it. The defect left this at 0 while a browser was really running.
        expect(pool.size()).toBe(1);
        // And it is not a husk: a context opens on it, which is the first thing the next
        // capture does. `contextOptions` is the fake's own ledger of every `newContext`.
        await second.browser.newContext({ viewport: { width: 320, height: 240 } });

        expect(fake.contextOptions[fake.contextOptions.length - 1]).toEqual({ viewport: { width: 320, height: 240 } });

        first.release();
        second.release();

        // `closeAll()` is the whole of `closeScreenshotBrowsers()`
        // (playwright.ts:857-859 delegates to this exact method on the process-level pool —
        // the pool here is local because only `loadModule` is injectable, and the shared
        // pool's own door on a real Chromium is pinned in ./playwright.smoke.test.ts).
        await pool.closeAll();

        // Closed through the pool, once, and the key is empty again.
        expect(launched[1]!.closes()).toBe(1);
        expect(events.filter((event) => event === 'browser:close:b1')).toEqual(['browser:close:b1']);
        expect(pool.size()).toBe(0);

        // And the key re-opens rather than handing back the corpse it already closed.
        const third = await pool.acquire('drop-race', launch, { maxConcurrency: 1, idleTimeoutMs: 0 });

        expect(launched).toHaveLength(3);
        expect(third.browser).toBe(launched[2]!.browser);
        third.release();

        await pool.closeAll();
        expect(launched[2]!.closes()).toBe(1);
        expect(pool.size()).toBe(0);
    });

    it('closes the browser a launch hands back AFTER `closeAll()` has already run (R9)', async () => {
        // THE OTHER WINDOW ON THE SAME ORPHAN, this one open DURING the launch. `closeEntry`
        // drops the entry and returns early when `entry.browser` is undefined — which is what
        // an in-flight launch looks like — so the Chromium that resolved next was parked on a
        // dead entry: `armIdleClose` bails on `entry.closed`, `closeAll()` walks a map it is no
        // longer in, and `pool.size()` read 0 while a browser was really running. The fake's
        // launch stays pending until THIS test resolves it, so the ordering is a fact rather
        // than a race, and `closes()` is what proves the pool closed it.
        const events: FakeEvent[] = [];
        const launched: FakeBrowserHandle[] = [];
        let settleLaunch: (browser: PlaywrightBrowserLike) => void = () => undefined;
        const fake = createFakeChromium(events, {
            launch: () =>
                new Promise<PlaywrightBrowserLike>((resolve) => {
                    const browser = fake.newBrowser(`b${launched.length}`);

                    launched.push(browser);
                    // The TEST answers this promise, at the moment it wants Chromium to answer.
                    settleLaunch = resolve;
                })
        });
        const pool = createBrowserPool({ loadModule: async () => fake.module });
        const launch = async () => await fake.module.chromium.launch({ headless: true });

        const acquiring = pool.acquire('close-mid-launch', launch, { maxConcurrency: 1, idleTimeoutMs: 0 });

        // The launch has been attempted and is still pending: one entry, no browser, nothing
        // closed. `closeAll()` therefore has nothing to shut down — the shutdown completes.
        await settled();

        expect(events).toEqual(['launch']);
        expect(launched).toHaveLength(1);
        expect(pool.size()).toBe(1);

        await pool.closeAll();

        expect(pool.size()).toBe(0);
        expect(launched[0]!.closes()).toBe(0);

        // Chromium answers AFTER the pool gave up on the entry — the state that leaked.
        settleLaunch(launched[0]!.browser);

        const failure = await acquiring.then(
            (): Error => new Error('the acquire was expected to fail'),
            (error: unknown) => error as Error
        );

        expect(failure).toBeInstanceOf(HarnessError);
        // The caller of a pool that is closing gets a retry remedy, not a lease on a browser
        // that has already been shut down.
        expect(failure.message).toBe('screenshot is closing; retry the capture.');
        // THE CLAIM: the late browser was CLOSED by the pool that no longer holds it, and
        // `size()` 0 now means no Chromium.
        expect(launched[0]!.closes()).toBe(1);
        expect(events.filter((event) => event === 'browser:close:b0')).toEqual(['browser:close:b0']);
        expect(pool.size()).toBe(0);
    });

    it('keeps the entry a woken capture re-opens DURING `closeAll()` registered and closable (R9)', async () => {
        // THE THIRD WINDOW, on the shutdown side. `closeAll()` used to `entries.clear()` after
        // closing its snapshot — but `dropEntry` wakes the key's queued waiter before the
        // `browser.close()` awaits complete, and that waiter re-opens the key through a FRESH
        // entry while the call is still awaiting. Clearing the map evicted that fresh entry
        // UNCLOSED: `closed` stayed false, so it self-closed only after its own idle timeout
        // (60 s by default), a Chromium outlived `closeScreenshotBrowsers()`, and the next
        // capture for the key started a SECOND live browser beside it. The invariant restored
        // here is not "nothing opens during a close" — a browser a concurrent capture opens
        // during this close is allowed to live — it is that every registered browser stays
        // REACHABLE, so the next `closeAll()` (or its idle timer) gets it.
        const events: FakeEvent[] = [];
        const launched: FakeBrowserHandle[] = [];
        const fake = createFakeChromium(events, {
            launch: () => {
                const browser = fake.newBrowser(`b${launched.length}`, {
                    // Closing a real Chromium IS the disconnect, so the wake the queued
                    // capture sees arrives from inside `close()` — the fake fires it the same
                    // way instead of hand-firing an event mid-await.
                    disconnectOnClose: true
                });

                launched.push(browser);

                return browser.browser;
            }
        });
        const pool = createBrowserPool({ loadModule: async () => fake.module });
        const launch = async () => await fake.module.chromium.launch({ headless: true });

        const first = await pool.acquire('close-all-race', launch, { maxConcurrency: 1, idleTimeoutMs: 0 });
        const secondOpening = pool.acquire('close-all-race', launch, { maxConcurrency: 1, idleTimeoutMs: 0 });

        // Parked behind the one slot, so the close is what wakes it.
        expect(launched).toHaveLength(1);

        await pool.closeAll();

        // E1 is closed and gone; the entry its waiter re-opened is STILL REGISTERED — clearing
        // the whole map is what used to take it away.
        expect(launched[0]!.closes()).toBe(1);
        expect(pool.size()).toBe(1);

        const second = await secondOpening;

        // One replacement launch, and it is the entry the pool holds.
        expect(launched).toHaveLength(2);
        expect(second.browser).toBe(launched[1]!.browser);

        first.release();
        second.release();

        // THE NEXT CLOSE GETS IT: `closeAll()` is idempotent per browser, not per map.
        await pool.closeAll();

        expect(launched[1]!.closes()).toBe(1);
        expect(events.filter((event) => event === 'browser:close:b1')).toEqual(['browser:close:b1']);
        expect(pool.size()).toBe(0);
    });

    it('serves every waiter of a dropped entry from ONE replacement browser (single-flight)', async () => {
        // THE QUEUE, TIMES TWO. `dropEntry` wakes ALL the waiters of the dead entry, and each
        // re-enters the acquire loop; the pool's single-flight discipline says they must not
        // each start a Chromium. The first to run re-creates the key, and the other lands on
        // that fresh entry's queue (its cap is 1) and is served by the SAME browser when the
        // slot comes back. One launch for two woken waiters is the claim; a third object in
        // `launched` is the bug.
        const events: FakeEvent[] = [];
        const launched: FakeBrowserHandle[] = [];
        const fake = createFakeChromium(events, {
            launch: () => {
                const browser = fake.newBrowser(`b${launched.length}`);

                launched.push(browser);

                return browser.browser;
            }
        });
        const pool = createBrowserPool({ loadModule: async () => fake.module });
        const launch = async () => await fake.module.chromium.launch({ headless: true });

        const first = await pool.acquire('multi-waiter', launch, { maxConcurrency: 1, idleTimeoutMs: 0 });
        let served = 0;
        const secondOpening = pool.acquire('multi-waiter', launch, { maxConcurrency: 1, idleTimeoutMs: 0 }).then((lease) => {
            served += 1;

            return lease;
        });
        const thirdOpening = pool.acquire('multi-waiter', launch, { maxConcurrency: 1, idleTimeoutMs: 0 }).then((lease) => {
            served += 1;

            return lease;
        });

        // Both parked behind the one slot: the queue is what the drop has to wake.
        expect(served).toBe(0);
        expect(launched).toHaveLength(1);

        launched[0]!.emitDisconnected();

        const second = await secondOpening;

        expect(served).toBe(1);
        expect(launched).toHaveLength(2);
        // The third is queued on the REPLACEMENT entry rather than starting its own Chromium.
        expect(served).toBe(1);

        second.release();

        const third = await thirdOpening;

        expect(served).toBe(2);
        // THE CLAIM: exactly ONE replacement launch for two woken waiters, ONE registered
        // entry, and both of them served by the same browser object.
        expect(launched).toHaveLength(2);
        expect(events.filter((event) => event === 'launch')).toEqual(['launch', 'launch']);
        expect(pool.size()).toBe(1);
        expect(second.browser).toBe(launched[1]!.browser);
        expect(third.browser).toBe(launched[1]!.browser);

        first.release();
        third.release();

        await pool.closeAll();

        expect(launched[1]!.closes()).toBe(1);
        expect(pool.size()).toBe(0);
    });

    it('arms the replacement entry idle timer, so a re-opened key cannot outlive the drop', async () => {
        // THE DROP RACE, IDLE SIDE. The pin above proves `closeAll()` can reach the
        // replacement; the other door a host actually uses is the idle timer, which only
        // `armIdleClose` can arm and which bails on `entry.closed` — exactly why an orphan
        // that was never registered survived forever. With `idleTimeoutMs: 5` on the acquirer
        // that re-opens the key, the replacement must be gone without anybody calling
        // `closeAll()`.
        const events: FakeEvent[] = [];
        const launched: FakeBrowserHandle[] = [];
        const fake = createFakeChromium(events, {
            launch: () => {
                const browser = fake.newBrowser(`b${launched.length}`);

                launched.push(browser);

                return browser.browser;
            }
        });
        const pool = createBrowserPool({ loadModule: async () => fake.module });
        const launch = async () => await fake.module.chromium.launch({ headless: true });

        const first = await pool.acquire('idle-replacement', launch, { maxConcurrency: 1, idleTimeoutMs: 5 });
        const secondOpening = pool.acquire('idle-replacement', launch, { maxConcurrency: 1, idleTimeoutMs: 5 });

        launched[0]!.emitDisconnected();

        const second = await secondOpening;

        expect(launched).toHaveLength(2);
        expect(pool.size()).toBe(1);

        second.release();

        // Registered, and about to be reaped on its OWN timer: this is the state an orphan
        // escaped through, because the entry it had opened into was already `closed`.
        expect(pool.size()).toBe(1);

        // The idle timer is 5 ms and `unref()`ed, so this wait is deterministic and cannot
        // hold the process.
        await new Promise<void>((resolve) => setTimeout(resolve, 25));

        expect(events.filter((event) => event === 'browser:close:b1')).toEqual(['browser:close:b1']);
        expect(launched[1]!.closes()).toBe(1);
        expect(pool.size()).toBe(0);

        first.release();

        await pool.closeAll();
        expect(pool.size()).toBe(0);
    });
});

describe('the settle delay and the call bound (§5)', () => {
    it('ends the settle delay the moment the caller aborts, with the cancellation sentence', async () => {
        // §5: "Link `context.signal` and `timeoutMs` to an `AbortController` … The call's
        // hard bound is `timeoutMs`." The delay step used to be a bare timer: the abort
        // closed the page and the context, and the call still waited out `delayMs` (up to
        // the §3 maximum, 10 s) before saying so.
        const events: FakeEvent[] = [];
        const fake = createFakeChromium(events);
        const pool = fakePool(fake);
        const engine = createPlaywrightEngine({}, { pool, resolver: noResolver });
        const controller = new AbortController();

        const started = Date.now();
        const opening = engine.open(urlRequest({ delayMs: 10_000 }), controller.signal);

        setTimeout(() => controller.abort(), 50);

        const failure = await opening.then(
            (): Error => new Error('the capture was expected to fail'),
            (error: unknown) => error as Error
        );
        const elapsed = Date.now() - started;

        expect(failure).toBeInstanceOf(HarnessError);
        // The cancellation sentence, not a render error: the abort is the reason, and it is
        // not reported as a timeout the caller never hit.
        expect(failure.message).toBe('screenshot was cancelled.');
        // A MARGIN rather than an exact duration, because wall-clock is the thing under
        // test: 50 ms of wait against a 10 000 ms delay, so this can only pass if the sleep
        // itself was interrupted (an un-raced timer would land at ~10 s, far past the bound).
        expect(elapsed).toBeLessThan(1_000);
        // And the abort really did the teardown §5 asks for — the context is closed, which
        // is what makes a pending Playwright operation reject at all.
        expect(events).toContain('context:close');

        await pool.closeAll();
    });

    it('ends the settle delay at `timeoutMs` when the watchdog fires first', async () => {
        // The bound is the SAME wait seen from the other trigger. `timeoutMs: 250` with a
        // 10 000 ms delay: the watchdog has to win, and the sentence has to be the timeout
        // one — the caller never cancelled, so this branch stays behind the cancellation
        // check in `fail()` (playwright.ts:1037-1050).
        const events: FakeEvent[] = [];
        const fake = createFakeChromium(events);
        const pool = fakePool(fake);
        const engine = createPlaywrightEngine({}, { pool, resolver: noResolver });

        const started = Date.now();
        const opening = engine.open(urlRequest({ delayMs: 10_000, timeoutMs: 250 }));

        const failure = await opening.then(
            (): Error => new Error('the capture was expected to fail'),
            (error: unknown) => error as Error
        );
        const elapsed = Date.now() - started;

        expect(failure).toBeInstanceOf(HarnessError);
        expect(failure.message).toBe('screenshot timed out after 250 ms; raise "timeoutMs" or capture a smaller page.');
        // The watchdog, not the delay: a bare timer would answer at ~10 s.
        expect(elapsed).toBeLessThan(2_000);
        expect(events).toContain('context:close');

        await pool.closeAll();
    });

    it('reports the cancellation, not a mid-page refusal, when the caller aborts a page that had one blocked subresource', async () => {
        // THE VERDICT ORDER, third branch down. A blocked subresource is a fact about the PAGE
        // and the right sentence for a navigation the gate broke — but on a call the CALLER
        // stopped, the refusal is not the thing that failed it, and answering with the refusal
        // hands the reader an `allowedHosts` remedy for a capture they cancelled themselves.
        // That is the same mislabel class this file already pins one step up (a cancelled call
        // reported as a timeout), so the caller's verdict outranks the gate's.
        const events: FakeEvent[] = [];
        const fake = createFakeChromium(events);
        const pool = fakePool(fake);
        const engine = createPlaywrightEngine({}, { pool, resolver: noResolver });
        const controller = new AbortController();

        const opening = engine.open(urlRequest({ delayMs: 10_000 }), controller.signal);

        // Navigation behind us, settle delay running, so the cancel arrives mid-capture.
        await settled();

        // ONE refused subresource, recorded by the gate before the cancel.
        expect((await fake.gate('http://169.254.169.254/latest/meta-data/')).aborts).toBe(1);

        controller.abort();

        const failure = await opening.then(
            (): Error => new Error('the capture was expected to fail'),
            (error: unknown) => error as Error
        );

        expect(failure).toBeInstanceOf(HarnessError);
        expect(failure.message).toBe('screenshot was cancelled.');
        // The gate HAD a reason to offer — `screenshot refused the page: ${PRIVATE_HOST_REASON}.`
        // — and it lost to the caller's verdict.
        expect(failure.message).not.toContain('screenshot refused the page');
        expect(events).toContain('context:close');

        await pool.closeAll();
    });

    it('refuses a call whose signal was already aborted before it started, and hands back no image', async () => {
        // THE PRE-ABORTED CALLER. A cancelled signal aborts the controller SYNCHRONOUSLY,
        // before the `abort` listener is attached, and an `abort` event never re-fires for a
        // late listener — so the handler that closes the context never ran. With every wait
        // already settled (`delayMs: 0`) the capture used to sail straight through: navigate,
        // capture, and hand the caller an image for a call it had already cancelled. The exact
        // event array is the pin, in both directions: the context this call opened IS closed,
        // and the dialog listener, the route gate and the navigation never happened, so there
        // is no attachment to return.
        const events: FakeEvent[] = [];
        const fake = createFakeChromium(events);
        const pool = fakePool(fake);
        const engine = createPlaywrightEngine({}, { pool, resolver: noResolver });
        const controller = new AbortController();

        controller.abort();

        const failure = await engine.open(urlRequest({ delayMs: 0 }), controller.signal).then(
            (): Error => new Error('the capture was expected to fail'),
            (error: unknown) => error as Error
        );

        expect(failure).toBeInstanceOf(HarnessError);
        expect(failure.message).toBe('screenshot was cancelled.');
        // The capture stops at the FIRST await: the context it had opened is closed by the
        // failure path, and the page, the dialog listener, the route gate and the navigation
        // never happen — so there is no image and nothing to attach.
        expect(events).toEqual(['launch', 'newContext', 'context:close']);
        // And the slot is back: a call that never started cannot hold the pool's concurrency,
        // and the pool closes cleanly.
        await pool.closeAll();
        expect(pool.size()).toBe(0);
    });
});

describe('createAddressResolver and the module contract', () => {
    it('yields no lookup at all when the operator turned the second gate off', async () => {
        // `createAddressResolver` is a FACTORY, not a lookup (./playwright.ts:245-259):
        // the engine holds `() => Promise<DnsLookup | undefined>` and calls it once. An
        // `off` factory therefore yields `undefined`, the gate gets no `resolve`, and a
        // name that WOULD resolve to loopback stays allowed — F16's documented fail-open.
        const off = createAddressResolver({ off: true });

        expect(await off()).toBeUndefined();

        const gate = createScreenshotRouteGate({ mode: 'url', resolve: await off() });

        expect(await gate('https://loopback.example/')).toEqual({ action: 'continue' });
    });

    it('routes an injected lookup through the same gate the resolver would drive', async () => {
        // The gate holds a `DnsLookup`, and `createAddressResolver` is what turns an
        // operator's `dns.lookup` into one, so the pair is wired exactly as the harness
        // wires them and the injected answer decides the verdict.
        const lookup = async () => ['10.0.0.5'];
        const resolve = await createAddressResolver({ lookup })();

        // The factory is a pass-through for an injected lookup, so the gate sees the
        // operator's own function rather than a wrapper with different semantics.
        expect(resolve).toBe(lookup);

        const gate = createScreenshotRouteGate({ mode: 'url', resolve });

        expect(await gate('https://private-name.example/x')).toEqual({
            action: 'abort',
            reason: RESOLVED_PRIVATE_REASON
        });
    });
});
