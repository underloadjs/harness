// THE LIVE-INSTANCE REGISTRY — one per harness, the whole of the 2026-11-29
// browser-instance task's lifecycle (R1/R2/R3/R5).
//
// WHAT THIS FILE OWNS
// -------------------
// Everything that makes a `browser-N` id MEAN something for as long as the agent wants
// it: the id counter, the cap, the kill switches, the disconnect eviction, the per-op
// error sentences, and the live capture that `screenshot browserId` runs. It owns no
// Chromium: the launch posture lives in ./playwright.ts
// (`createPlaywrightInstanceLauncher`) and a host (or a test) replaces it through
// `BrowserToolConfiguration.launch`.
//
// WHY PER-HARNESS CLOSURE STATE
// -----------------------------
// Same rule as the lazy capture engine in ./index.ts: an instance is a per-harness
// resource, so an id is only meaningful inside the harness that issued it. Two harnesses
// in one process each count from `browser-1`, and a harness's `dispose()` can kill
// exactly ITS instances without touching another session's. The one process-wide thing
// here is `closeBrowserInstances()` below — the host door, mirroring
// `closeScreenshotBrowsers()` in ./playwright.ts.
//
// NO IDLE CLOSE, ON PURPOSE (R2)
// ------------------------------
// A capture pool browser is garbage between captures, so it idles out after 60 s. An
// instance is not: the agent named it and expects the page (its scroll position, its
// cookies, its half-filled form) to be there when it comes back. So there is no timer of
// any kind in this file. The three ways an instance dies are the agent's `kill`/`killAll`,
// the harness's `dispose()`, and Chromium dying — and `maxInstances` (default 4) is what
// bounds the machine while none of those has happened.
//
// WHY IT MUST NOT RESURRECT (R5)
// ------------------------------
// Nothing here is persisted and nothing here is started at construction: the registry
// launches nothing until a `start` action asks it to, and a disposed registry REFUSES to
// launch. A session that died is therefore gone for good — a `snapshot()`/`restore()`
// rebuilds a harness with a fresh registry and an empty map, so no browser comes back on
// its own.
//
// Cross-references:
//   - ./playwright.ts   — `createPlaywrightInstanceLauncher` (the real handle), and
//                         `settlePage`/`createPageCapturer` the live capture shares with
//                         the one-shot engine
//   - ./fit.ts          — `fitScreenshot`, the same §7 ladder a `browserId` capture runs
//   - ./index.ts        — the four tool factories that call this, and the attachments
//   - ../../types       — `BrowserInstanceHandle` (the seam), `BrowserParameters`,
//                         `BrowserToolResult`, `UserClickResult`, `UserTypeResult`
//   - ../../harness.ts  — registration under activation `browser`, and the dispose hook
//                         that calls `dispose()` below

import { HarnessError } from '../../util';
import type {
    BrowserInstanceHandle,
    BrowserInstanceLauncher,
    BrowserInstanceSummary,
    BrowserInstanceViewport,
    BrowserToolConfiguration,
    ScreenshotCapturedImage,
    ScreenshotCaptureSpec,
    ScreenshotLocalSource,
    UserClickResult,
    UserTypeResult
} from '../../types';
import type { DnsLookup } from '../webfetch/request';
import { MAX_DOWNLOAD_ATTACHMENT_BYTES } from '../../shared/attachments';
import { fitLabelsForTarget, fitScreenshot } from './fit';
import type { FittedScreenshot } from './fit';
import {
    DEFAULT_INSTANCE_TIMEOUT_MS,
    createAddressResolver,
    createPlaywrightInstanceLauncher,
    gatePageUrl
} from './playwright';

// The cap default (R2). Four Chromium-scale processes is what a session can hold while a
// machine still has room for the pool and for a second session; below that an agent has
// no real workspace, above it a runaway loop of `start` calls is a memory problem the
// operator sees only when the box swaps.
export const DEFAULT_BROWSER_MAX_INSTANCES = 4;

// A title is REPORTED, never stored: `list` and `start` quote the page's own text, which
// an untrusted page controls. 200 characters is enough to recognise a page and keeps
// `list` of a full instance set far below the 32 KiB result budget.
const TITLE_REPORT_CHARS = 200;

// A registry the caller never named. `dispose()` runs it, and `closeBrowserInstances()`
// runs it for every registry in the process — the host door a CLI or a lane-worker
// teardown needs, exactly like `closeScreenshotBrowsers()` does for the pool.
const registries = new Set<BrowserInstanceRegistry>();

// ---------------------------------------------------------------------------
// The bounds and the sentences
// ---------------------------------------------------------------------------

const fail = (message: string): never => {
    throw new HarnessError(message);
};

// The detail of a raw Playwright/Chromium failure, collapsed and bounded the same way
// ./playwright.ts bounds a launch failure: one readable clause, and the actionable word
// (`Timeout`, `net::ERR_`, `has been closed`) survives the slice.
const detailOf = (error: unknown): string =>
    (error instanceof Error ? error.message : String(error)).replace(/\s+/gu, ' ').trim().slice(0, 200);

// The verdict order of the capture engine's own `fail()` (./playwright.ts), applied per
// op: THE CALLER first. An aborted tool call whose sentence says "timed out" sends the
// reader to `timeoutMs`, a remedy that does not apply to a call they cancelled.
//
// A `HarnessError` passes through UNTOUCHED: the install sentence, the §6 gate refusal,
// and `FIT_FAILURE_MESSAGE` are each already one honest sentence with their own remedy,
// and re-wrapping them would bury it in a second one.
const opFailure = (
    error: unknown,
    signal: AbortSignal | undefined,
    sentences: { failed: string; cancelled: string }
): HarnessError => {
    if (error instanceof HarnessError) return error;
    if (signal?.aborted === true) return new HarnessError(sentences.cancelled);

    const detail = detailOf(error);

    return new HarnessError(
        `${sentences.failed}${detail.length === 0 ? '' : ` (${detail})`}.`
    );
};

// THE INTERACTION SENTENCES (R7/R8, 2026-11-30 diagnostics pass).
//
// `userClick` and `userType` run through Playwright's auto-waiting locator actions, whose
// failures are the two most common things an agent hits: a selector that never becomes
// actionable (a `TimeoutError` whose payload is a `Call log` plus a locator dump) and a
// selector that matches several elements (a `strict mode violation` carrying every match).
// Both raw messages are long, multi-line, and mostly Playwright internals, and both were
// previously sliced to 200 characters and pasted into the sentence — which kept the first
// fragment of a `Call log` and dropped the fact that the caller can fix its own selector.
//
// The verdict order is `opFailure`'s, because it is the same rule: caller first, a
// `HarnessError` untouched (a missing-API sentence, the §6 gate refusal), then the two
// diagnostics this pass adds, and only then the generic bounded detail. Detection is
// name-first (`error.name === 'TimeoutError'`); the narrow message fallback exists because a
// host or a wrapper can RESHAPE a Playwright error into a plain `Error`, and the one stable
// part of a timeout then is its `Timeout Nms exceeded` clause. Strict mode is detected from
// the ORIGINAL, untruncated message so the count survives.
const interactionFailure = (
    error: unknown,
    signal: AbortSignal | undefined,
    context: {
        tool: 'userClick' | 'userType';
        selector: string;
        browserId: string;
        // The ceiling the handle really ran with (`input.timeoutMs ?? default`), not the
        // caller's raw argument: an omitted `timeoutMs` is still a named 30 000 ms deadline.
        timeoutMs: number;
        // The existing generic sentence and the existing cancelled sentence, reused so
        // unrelated failures keep their exact wording.
        failed: string;
        cancelled: string;
    }
): HarnessError => {
    if (error instanceof HarnessError) return error;
    if (signal?.aborted === true) return new HarnessError(context.cancelled);

    const full = error instanceof Error ? error.message : String(error);

    // R8 — `strict mode violation: locator('p') resolved to 6 elements:`. The count is read
    // from the untruncated message; when a build words it differently the dump is still
    // suppressed and the sentence still says the truth ("more than one element").
    if (/strict mode violation/iu.test(full)) {
        const resolved = /resolved to (\d+) elements?/iu.exec(full);
        const count = resolved === null ? Number.NaN : Number(resolved[1]);

        return new HarnessError(
            Number.isFinite(count) && count > 1
                ? `${context.tool} ${JSON.stringify(context.selector)} matched ${count} elements in ${context.browserId}; use a more specific selector.`
                : `${context.tool} ${JSON.stringify(context.selector)} matched more than one element in ${context.browserId}; use a more specific selector.`
        );
    }

    // R7 — the per-call deadline Playwright already enforced. The sentence names the tool,
    // the selector, the instance and the EFFECTIVE timeout, and recommends the two levers a
    // caller owns: raise `timeoutMs`, or make the selector/element state match. No `Call
    // log`, no locator dump.
    const namedTimeout = error instanceof Error && error.name === 'TimeoutError';
    const plainTimeout = /Timeout \d+ms exceeded/u.test(full);

    if (namedTimeout || plainTimeout) {
        return new HarnessError(
            `${context.tool} timed out after ${context.timeoutMs} ms waiting for ${JSON.stringify(context.selector)} in ${context.browserId}; raise "timeoutMs" or check the selector and the element's state.`
        );
    }

    // Anything else keeps the pre-existing behaviour byte-for-byte: `opFailure` re-applies the
    // same verdict order and the same collapsed, 200-character-bounded detail (a `net::ERR_`
    // word survives), so there is exactly one generic interaction sentence, not a copy.
    return opFailure(error, signal, { failed: context.failed, cancelled: context.cancelled });
};

// One sentence per shape, each naming the id, because an agent holding several instances
// has to be told WHICH one to re-open.
const unknownIdFailure = (label: 'browser' | 'screenshot' | 'userClick' | 'userType', id: string): string =>
    label === 'browser'
        ? `browser has no live instance "${id}"; action "start" opens one, action "list" reports the live ids.`
        : `${label} needs a live browser instance: "${id}" is not one, and the browser tool's action "list" reports the live ids.`;

// THE ROUTE GATE'S NEWS FOR A CALL THAT SUCCEEDED (2026-11-29 independent review, F2).
//
// The gate can abort a request WITHOUT failing the verb that caused it: a `click` on a link
// pointing outside the allowlist, or a `pressEnter` submitting a form there, returns with
// Playwright reporting no error at all — the click landed — while the page underneath the
// agent has become Chromium's error page. Before this clause the agent read `clicked: true`
// plus a url it could not tell was an error page, and re-clicked. So the launcher records the
// refusal per OPERATION (`beginOp`/`blockedNavigation` in ./playwright.ts) and every op that
// can move the page reports it here.
//
// Two honesty rules in the wording. It names the RULE, never the refused URL — an internal
// address must not leak through a row whose posture is that the model does not probe the
// network. And it does NOT claim the page is dead: a refused stylesheet aborts one subresource
// and leaves a working page, which is why the second clause is conditional.
const blockedNavigationNote = (reason: string): string =>
    `the browser refused a request this call triggered: ${reason}; ` +
    'if that request was the navigation itself, the instance is now on the browser\'s error ' +
    'page, and its cookies, scroll position, and form state are gone.';

// Reads the handle's per-op refusal and projects it as an ABSENT-or-present field, so a call
// with nothing refused has the byte-identical result it had before F2. The verb is optional on
// `BrowserInstanceHandle` (a hand-written fake may omit it) and a throw from a half-dead page
// is no reason to lose a result the op already earned — both read as "nothing was refused".
const blockedNavigationOf = (handle: BrowserInstanceHandle): { blockedNavigation?: string } => {
    let reason: string | undefined;

    try {
        reason = handle.blockedNavigation?.();
    } catch {
        return {};
    }

    return reason === undefined ? {} : { blockedNavigation: blockedNavigationNote(reason) };
};

// ---------------------------------------------------------------------------
// The registry's own argument and result shapes (the tool layer resolves the model's
// arguments into these; see ./index.ts)
// ---------------------------------------------------------------------------

export type BrowserInstanceRegistryOptions = {
    // The launch posture: `maxInstances`, the SSRF posture an instance navigation passes,
    // and the `launch` seam that replaces Chromium.
    configuration: BrowserToolConfiguration;
    // The SAME resolver factory the capture engine was given (R6). Two resolvers would
    // mean two DNS round-trips per host and two chances to disagree about it; ./index.ts
    // builds one per harness and hands it to both.
    resolver?: () => Promise<DnsLookup | undefined>;
    // Default: `createPlaywrightInstanceLauncher(configuration, { resolver })`. Supply it
    // (or `configuration.launch`) and Chromium is never loaded — which is how the offline
    // suite drives the whole lifecycle.
    launch?: BrowserInstanceLauncher;
};

export type BrowserInstanceStartInput = {
    // Already shaped/gated by `gatePageUrl` inside `start`; absent means `about:blank`.
    // Mutually exclusive with `source`: zero or one page source.
    url?: string;
    // A local `html` (rendered with `setContent` on a fresh `about:blank` page) or `file`
    // (navigated through its resolved `file://` URL). Requires the launcher handle's optional
    // `navigateSource`; the registry closes the new handle and refuses when it is absent.
    source?: ScreenshotLocalSource;
    viewport: BrowserInstanceViewport;
    timeoutMs?: number;
    signal?: AbortSignal;
};

export type BrowserInstanceNavigateInput = {
    id: string;
    // EXACTLY ONE of `url` or `source`.
    url?: string;
    source?: ScreenshotLocalSource;
    timeoutMs?: number;
    signal?: AbortSignal;
};

export type BrowserInstanceClickInput = {
    id: string;
    selector: string;
    button?: 'left' | 'right' | 'middle';
    doubleClick?: boolean;
    timeoutMs?: number;
    signal?: AbortSignal;
};

export type BrowserInstanceTypeInput = {
    id: string;
    selector: string;
    text: string;
    pressEnter?: boolean;
    timeoutMs?: number;
    signal?: AbortSignal;
};

// A live capture: the §5 waits, then the §7 ladder, run against the instance's own page.
// The target is already clamped by the caller (`clampTarget` in ./index.ts), because the
// media profile belongs to the attachment pipeline, not to the registry.
export type BrowserInstanceCaptureInput = {
    id: string;
    fullPage: boolean;
    waitForSelector?: string;
    delayMs?: number;
    timeoutMs?: number;
    targetBytes: number;
    signal?: AbortSignal;
};

export type BrowserInstanceRegistry = {
    start(input: BrowserInstanceStartInput): Promise<{ id: string; url: string; title: string; blockedNavigation?: string }>;
    navigate(input: BrowserInstanceNavigateInput): Promise<{ id: string; url: string; title: string; blockedNavigation?: string }>;
    list(): Promise<{ instances: BrowserInstanceSummary[] }>;
    kill(input: { id: string }): Promise<{ id: string; killed: true }>;
    killAll(): Promise<{ killed: string[] }>;
    click(input: BrowserInstanceClickInput): Promise<UserClickResult>;
    type(input: BrowserInstanceTypeInput): Promise<UserTypeResult>;
    capture(input: BrowserInstanceCaptureInput): Promise<FittedScreenshot>;
    // Best-effort, idempotent, NEVER throws — `harness.dispose` runs it from a finally
    // block, where a throw would replace the teardown it is part of.
    dispose(): Promise<void>;
    // Live instances, including one whose launch is still in flight. The test and host
    // door for "am I leaking a browser".
    size(): number;
};

// One instance, and the flag that keeps a double-accounting bug from corrupting the cap.
// `evicted` means "this entry has already been taken out of the live count", whichever
// of the three deaths got there first (`kill`, `killAll`, or Chromium's `disconnected`).
type InstanceEntry = {
    id: string;
    handle: BrowserInstanceHandle;
    // The context's geometry, which a `fullPage: false` capture reports as its own box.
    viewport: { width: number; height: number; deviceScaleFactor: number };
    startedAt: number;
    evicted: boolean;
};

// ---------------------------------------------------------------------------
// The factory
// ---------------------------------------------------------------------------

export const createBrowserInstanceRegistry = (
    options: BrowserInstanceRegistryOptions
): BrowserInstanceRegistry => {
    const { configuration } = options;

    // A configuration may name any number; a non-positive or fractional one is a mistake,
    // and the honest reading of a mistake is "one at a time", never "unbounded".
    const maxInstances = Math.max(
        1,
        Math.floor(
            Number.isFinite(configuration.maxInstances)
                ? (configuration.maxInstances as number)
                : DEFAULT_BROWSER_MAX_INSTANCES
        )
    );

    const resolver = options.resolver ?? createAddressResolver(configuration.dns);

    const launcher =
        options.launch ??
        configuration.launch ??
        createPlaywrightInstanceLauncher(configuration, { resolver });

    const entries = new Map<string, InstanceEntry>();

    // Per-harness and monotonic for as long as THIS harness lives: an agent that killed
    // `browser-2` and starts again gets `browser-3`, so a stale id in its own transcript can
    // never point at a different page (the failure mode an unbounded id space hides). The
    // scope is stated because it is a real limit (review 2026-11-29): the counter is per-harness
    // AND in-memory, so a RESTORED harness re-mints `browser-1` — one more reason a transcript
    // id is not durable, alongside the registry itself not being restored (task doc §8).
    let issued = 0;

    // A launch in flight is counted too, so two `start` calls in one round cannot both
    // pass the cap and land one Chromium over it.
    let launching = 0;

    let disposed = false;

    // R5's "later ops fail with a clear error": a browser that died takes its entry with
    // it, so the next call reports the unknown-id sentence naming that id rather than a
    // Playwright corpse.
    const evict = (entry: InstanceEntry): void => {
        if (entries.get(entry.id) === entry) entries.delete(entry.id);
    };

    const reportTitle = async (entry: InstanceEntry): Promise<string> => {
        try {
            const title = await entry.handle.title();

            return title.length > TITLE_REPORT_CHARS ? `${title.slice(0, TITLE_REPORT_CHARS)}…` : title;
        } catch {
            // A wedged renderer is reported as an untitled page rather than failing a
            // result whose whole job is "here is what is live".
            return '';
        }
    };

    const reportUrl = (entry: InstanceEntry): string => {
        try {
            return entry.handle.url();
        } catch {
            return '';
        }
    };

    const requireEntry = (
        id: string,
        label: 'browser' | 'screenshot' | 'userClick' | 'userType'
    ): InstanceEntry => {
        const entry = entries.get(id);

        if (entry === undefined) fail(unknownIdFailure(label, id));

        return entry as InstanceEntry;
    };

    // page → context → browser, inside the handle (`closeQuietly` in ./playwright.ts).
    // Best-effort here: an instance that is already dying has nothing left to tell the
    // agent about it.
    const closeEntry = async (entry: InstanceEntry): Promise<void> => {
        if (entry.evicted) return;
        entry.evicted = true;
        evict(entry);

        try {
            await entry.handle.close();
        } catch {
            // Swallowed on purpose: `kill` reports the instance as killed, and a close
            // that failed on the way out cannot make that claim false.
        }
    };

    const start = async (
        input: BrowserInstanceStartInput
    ): Promise<{ id: string; url: string; title: string }> => {
        if (disposed) {
            fail('browser cannot start an instance: this harness is disposed, and a disposed harness does not re-spawn browsers.');
        }

        if (entries.size + launching >= maxInstances) {
            fail(
                `browser keeps at most ${maxInstances} live instances; kill one with action "kill" or action "killAll" before starting another.`
            );
        }

        // Zero or one source, enforced here too because the registry is directly callable
        // (a raw tool/host door skips the tool body's check).
        if (input.url !== undefined && input.source !== undefined) {
            fail('browser action "start" accepts either a "url" or a local page source, not both.');
        }

        const source = input.source;

        if (source !== undefined && source.mode !== 'html' && source.mode !== 'file') {
            fail('browser action "start" accepts an "html" or "file" local source, or a "url".');
        }

        // R6 — the SAME posture a capture runs: `fetchableUrl`'s shape (absolute http(s),
        // no credentials), then `isHostAllowed`, then the address-form check, then the
        // resolved-address check through the harness's own resolver. A `ws:`, `file:` or
        // `javascript:` start url never reaches a browser, because anything that is not
        // http(s) is refused by that first clause. No `url` means `about:blank`, which
        // needs no posture at all (it has no network reach). A LOCAL source is not a URL and
        // takes no gate: its disk reach is the launcher's per-source route grant.
        const target =
            input.url === undefined
                ? 'about:blank'
                : await gatePageUrl(input.url, {
                    label: 'browser',
                    allowPrivateHosts: configuration.allowPrivateHosts,
                    allowedHosts: configuration.allowedHosts,
                    resolve: resolver
                });

        const id = `browser-${(issued += 1)}`;

        launching += 1;

        try {
            // A LOCAL SOURCE LAUNCHES BLANK on purpose. The launch options keep their
            // original `url`-only shape, so an existing custom launcher cannot silently
            // accept a `source`; the explicit source navigation below needs the handle's
            // `navigateSource` capability instead.
            const handle = await launcher({
                ...(source === undefined ? { url: target } : {}),
                viewport: input.viewport,
                ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
                ...(input.signal === undefined ? {} : { signal: input.signal })
            });

            const entry: InstanceEntry = {
                id,
                handle,
                viewport: {
                    width: input.viewport.width,
                    height: input.viewport.height,
                    deviceScaleFactor: input.viewport.deviceScaleFactor ?? 1
                },
                startedAt: Date.now(),
                evicted: false
            };

            // A launch that resolved AFTER this harness was disposed is closed, not
            // parked: the harness is gone, so the instance would be an orphan nobody can
            // kill. (R5: nothing re-spawns after a session dies.)
            if (disposed) {
                await closeEntry(entry);

                fail('browser cannot start an instance: this harness is disposed, and a disposed harness does not re-spawn browsers.');
            }

            // THE LOCAL START (R1/R2). The blank Chromium is already open at this point, so
            // every failure below CLOSES it and leaves the registry with no entry. The
            // missing-capability case is a refusal, never a silent fall-through to the blank
            // page: a model told "opened" would capture the wrong document.
            if (source !== undefined) {
                const navigateSource = handle.navigateSource;

                if (navigateSource === undefined) {
                    await closeEntry(entry);

                    fail(
                        'browser action "start" cannot render a local page here: the configured browser launcher has no `navigateSource` capability; pass a "url" or no source to start on about:blank.'
                    );
                }

                try {
                    const runNavigateSource = navigateSource as NonNullable<BrowserInstanceHandle['navigateSource']>;

                    await runNavigateSource.call(handle, source, {
                        ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
                        ...(input.signal === undefined ? {} : { signal: input.signal })
                    });
                } catch (error) {
                    // A local file preflight can fail (missing/unreadable/non-regular): the
                    // actionable sentence is the registry's answer, and no instance survives.
                    await closeEntry(entry);

                    throw error;
                }
            }

            entries.set(id, entry);

            // Registered AFTER the entry exists: a browser that dies in the same tick as
            // its own launch must still find the entry to evict.
            handle.onDisconnect(() => {
                evict(entry);
                entry.evicted = true;
            });

            // The refusal window opened by the launcher's `start` covers the FIRST navigation,
            // so a start url whose subresources the gate refused is reported here too — the
            // page loaded, and one of its requests did not.
            return {
                id,
                url: reportUrl(entry),
                title: await reportTitle(entry),
                ...blockedNavigationOf(handle)
            };
        } catch (error) {
            throw opFailure(error, input.signal, {
                failed: 'browser could not start an instance — action "start" launches a dedicated Chromium, so check that the browser is installed and the url is reachable',
                cancelled: 'browser start was cancelled.'
            });
        } finally {
            launching -= 1;
        }
    };

    const navigate = async (
        input: BrowserInstanceNavigateInput
    ): Promise<{ id: string; url: string; title: string }> => {
        const entry = requireEntry(input.id, 'browser');

        // EXACTLY ONE source, enforced at the registry door as well as the tool body.
        if ((input.url === undefined) === (input.source === undefined)) {
            fail(
                input.url === undefined && input.source === undefined
                    ? 'browser action "navigate" needs exactly one page source: "url", "html", or "file".'
                    : 'browser action "navigate" accepts only one page source: pass one of "url", "html", or "file".'
            );
        }

        const source = input.source;

        if (source !== undefined && source.mode !== 'html' && source.mode !== 'file') {
            fail('browser action "navigate" accepts an "html" or "file" local source, or a "url".');
        }

        // R6 again, on every URL navigation: an instance that started on an allowed host may
        // not be walked to a private one by the page's own redirect chain (the route gate
        // stops those), and a model argument must not be able to. A LOCAL source has no URL
        // to gate; its disk reach is the launcher's per-source route grant.
        const target =
            input.url === undefined
                ? undefined
                : await gatePageUrl(input.url, {
                    label: 'browser',
                    allowPrivateHosts: configuration.allowPrivateHosts,
                    allowedHosts: configuration.allowedHosts,
                    resolve: resolver
                });

        try {
            if (source !== undefined) {
                const navigateSource = entry.handle.navigateSource;

                // A REFUSED EXISTING INSTANCE IS NOT KILLED. The capability is about the
                // configured launcher, not about the page: the instance is still live on the
                // page it already had, so the model can retry with a url.
                if (navigateSource === undefined) {
                    fail(
                        `browser cannot open a local page in ${entry.id}: the configured browser launcher has no \`navigateSource\` capability; the instance is still on its current page.`
                    );
                }

                await (navigateSource as NonNullable<BrowserInstanceHandle['navigateSource']>).call(entry.handle, source, {
                    ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
                    ...(input.signal === undefined ? {} : { signal: input.signal })
                });
            } else {
                await entry.handle.navigate({
                    url: target as string,
                    ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
                    ...(input.signal === undefined ? {} : { signal: input.signal })
                });
            }

            // A navigation that RESOLVED while the gate aborted one of its requests is the
            // same news as above: the url reported is the page the browser committed, and the
            // clause says a request this call triggered was refused on the way in.
            return {
                id: entry.id,
                url: reportUrl(entry),
                title: await reportTitle(entry),
                ...blockedNavigationOf(entry.handle)
            };
        } catch (error) {
            throw opFailure(error, input.signal, {
                failed:
                    target === undefined
                        ? `browser could not render the local page in ${entry.id}`
                        : `browser could not open "${target}" in ${entry.id}`,
                cancelled: `browser navigate in ${entry.id} was cancelled.`
            });
        }
    };

    const list = async (): Promise<{ instances: BrowserInstanceSummary[] }> => {
        const instances: BrowserInstanceSummary[] = [];

        // Insertion order — the order the agent started them in, which is the order it
        // reads its own transcript in. Bounded by `maxInstances`, so the result is small
        // whatever the pages contain.
        for (const entry of entries.values()) {
            instances.push({
                id: entry.id,
                url: reportUrl(entry),
                title: await reportTitle(entry),
                startedAt: entry.startedAt
            });
        }

        return { instances };
    };

    const kill = async (input: { id: string }): Promise<{ id: string; killed: true }> => {
        const entry = requireEntry(input.id, 'browser');

        await closeEntry(entry);

        return { id: entry.id, killed: true };
    };

    const killAll = async (): Promise<{ killed: string[] }> => {
        const snapshot = [...entries.values()];

        // In parallel on purpose: a hung renderer must not make the other instances wait
        // behind it, and `killAll` is the sentence the agent uses to mean "all of them
        // gone now".
        await Promise.all(snapshot.map((entry) => closeEntry(entry)));

        return { killed: snapshot.map((entry) => entry.id) };
    };

    const click = async (input: BrowserInstanceClickInput): Promise<UserClickResult> => {
        const entry = requireEntry(input.id, 'userClick');
        // The deadline the handle will really enforce. Read here (not only in the catch) so
        // the timeout sentence names the EFFECTIVE value: `undefined` is Playwright's own
        // `DEFAULT_INSTANCE_TIMEOUT_MS`, not "no timeout".
        const timeoutMs = input.timeoutMs ?? DEFAULT_INSTANCE_TIMEOUT_MS;

        try {
            await entry.handle.click({
                selector: input.selector,
                ...(input.button === undefined ? {} : { button: input.button }),
                ...(input.doubleClick === undefined ? {} : { doubleClick: input.doubleClick }),
                ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
                ...(input.signal === undefined ? {} : { signal: input.signal })
            });

            // The POST-click facts: a click may navigate, and an agent that asked for a
            // click wants to know where the page ended up. The gate clause rides along when
            // the navigation this click triggered was refused — the click landed, and the page
            // it landed on may be an error page (F2).
            return {
                browserId: entry.id,
                clicked: true,
                url: reportUrl(entry),
                title: await reportTitle(entry),
                ...blockedNavigationOf(entry.handle)
            };
        } catch (error) {
            // R7/R8: a locator timeout or a strict-mode violation is shaped into one
            // actionable sentence here; every other failure keeps `opFailure`'s wording.
            throw interactionFailure(error, input.signal, {
                tool: 'userClick',
                selector: input.selector,
                browserId: entry.id,
                timeoutMs,
                failed: `userClick could not click "${input.selector}" in ${entry.id}`,
                cancelled: `userClick in ${entry.id} was cancelled.`
            });
        }
    };

    const type = async (input: BrowserInstanceTypeInput): Promise<UserTypeResult> => {
        const entry = requireEntry(input.id, 'userType');
        // Same effective deadline as `click`, and it covers BOTH legs of the verb: the
        // keystrokes and the optional `pressEnter` share one `handle.type` call and therefore
        // one catch, so a strict-mode or timeout failure on the Enter leg is shaped here too.
        const timeoutMs = input.timeoutMs ?? DEFAULT_INSTANCE_TIMEOUT_MS;

        try {
            await entry.handle.type({
                selector: input.selector,
                text: input.text,
                ...(input.pressEnter === undefined ? {} : { pressEnter: input.pressEnter }),
                ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
                ...(input.signal === undefined ? {} : { signal: input.signal })
            });

            // Same clause as `click`, and the more likely case of the two: `pressEnter` is how
            // a model submits a form, and a submit is a navigation this call triggered.
            return {
                browserId: entry.id,
                typed: true,
                url: reportUrl(entry),
                title: await reportTitle(entry),
                ...blockedNavigationOf(entry.handle)
            };
        } catch (error) {
            throw interactionFailure(error, input.signal, {
                tool: 'userType',
                selector: input.selector,
                browserId: entry.id,
                timeoutMs,
                failed: `userType could not type into "${input.selector}" in ${entry.id}`,
                cancelled: `userType in ${entry.id} was cancelled.`
            });
        }
    };

    // THE LIVE CAPTURE (R4). Waits, then geometry, then the SAME §7 ladder a url/html/file
    // capture runs — through the SAME page-capture code in ./playwright.ts. The only thing
    // this path does not have is a navigation: the page is the one the instance is already
    // showing, which is the entire point of the `browserId` argument.
    const capture = async (input: BrowserInstanceCaptureInput): Promise<FittedScreenshot> => {
        const entry = requireEntry(input.id, 'screenshot');
        const handle = entry.handle;
        const timeoutMs = input.timeoutMs ?? DEFAULT_INSTANCE_TIMEOUT_MS;
        const signalOptions = input.signal === undefined ? {} : { signal: input.signal };

        try {
            await handle.settle({
                ...(input.waitForSelector === undefined ? {} : { waitForSelector: input.waitForSelector }),
                delayMs: input.delayMs ?? 0,
                timeoutMs,
                ...signalOptions
            });

            // A viewport capture IS the viewport, exactly as the one-shot path decides,
            // and skipping the geometry read also skips a round-trip into a page that
            // could stall it.
            const box = input.fullPage ? await handle.measure() : entry.viewport;

            return await fitScreenshot({
                targetBytes: input.targetBytes,
                width: box.width,
                height: box.height,
                fullPage: input.fullPage,
                // R6: the same target-aware sentence the one-shot path passes. The caller
                // (`./index.ts captureLiveInstance`) already clamped `targetBytes` against the
                // profile, so this compares the EFFECTIVE target — a configured lower
                // `maxBytes` gets the `maxBytes` wording too, not the attachment-limit one.
                labels: fitLabelsForTarget(input.targetBytes, MAX_DOWNLOAD_ATTACHMENT_BYTES),
                capture: (spec: ScreenshotCaptureSpec): Promise<ScreenshotCapturedImage> =>
                    handle.capture(spec, {
                        fullPage: input.fullPage,
                        timeoutMs,
                        ...signalOptions
                    })
            });
        } catch (error) {
            throw opFailure(error, input.signal, {
                failed: `screenshot could not capture the live page of ${entry.id}`,
                cancelled: `screenshot of ${entry.id} was cancelled.`
            });
        }
    };

    const dispose = async (): Promise<void> => {
        // Idempotent and total: `harness.dispose` may run it from a finally block, and a
        // second dispose (the latch in harness.ts plus a process-wide close) must not
        // double-close or throw.
        registries.delete(registry);

        disposed = true;

        const snapshot = [...entries.values()];

        entries.clear();

        try {
            // page → context → browser per entry, in parallel, each one swallowed. The
            // SHARED capture pool is NOT touched here: it is a documented machine
            // resource (`closeScreenshotBrowsers` owns it), and one session's teardown
            // must not close another session's renders.
            await Promise.all(snapshot.map((entry) => closeEntry(entry)));
        } catch {
            // `closeEntry` already swallows; this is the belt for a rejection that
            // escapes the map itself.
        }
    };

    const registry: BrowserInstanceRegistry = {
        start,
        navigate,
        list,
        kill,
        killAll,
        click,
        type,
        capture,
        dispose,
        size: () => entries.size + launching
    };

    // A registry is process-visible the moment it exists, so `closeBrowserInstances()`
    // can reach an instance a harness started and never disposed (a CLI that exits
    // without calling `harness.dispose`).
    registries.add(registry);

    return registry;
};

// ---------------------------------------------------------------------------
// The host door (R5) — the instance twin of `closeScreenshotBrowsers()`
// ---------------------------------------------------------------------------

// Kills EVERY instance in EVERY registry in this process, and disposes each registry so
// a later start is a refusal rather than a resurrection. The lane-worker dispose frame
// and a CLI host that must exit promptly need this: an instance has no idle timer, so
// nothing else in the package will close one on its own, and an un-killed Chromium keeps
// the process's own children alive.
//
// Best-effort by construction (every entry close swallows its own failure), and it
// resolves even when there is nothing to close.
export const closeBrowserInstances = async (): Promise<void> => {
    const snapshot = [...registries];

    await Promise.all(
        snapshot.map(async (registry) => {
            try {
                await registry.dispose();
            } catch {
                // `dispose` does not throw; a fake that ignores the contract cannot make
                // the door fail.
            }
        })
    );
};
