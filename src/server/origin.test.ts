// Shared origin policy: the loopback list, the GitHub Pages host rule, and the
// runtime API-root trust rule.
//
// The service's inbound Origin gate, the frontend's outbound API-root gate, and
// the frontend's static-host detection all consume this module, so these cases pin
// the semantics for all three:
// - loopback is a HOSTNAME match, never a string prefix;
// - a Pages host is a `*.github.io` SUBDOMAIN over https, never a lookalike;
// - same-origin is scheme + host + port, not just a shared hostname;
// - only http(s) is a usable web origin.

import { describe, expect, it } from 'vitest';
import {
    isLoopbackHostname,
    isPagesHostname,
    isPagesOrigin,
    isRequestOriginAllowed,
    isTrustedRuntimeOrigin,
    LOOPBACK_HOSTNAMES,
    PAGES_HOST_SUFFIX
} from '../engine/shared/origin';

describe('isLoopbackHostname', () => {
    it('accepts the documented loopback spellings', () => {
        expect([...LOOPBACK_HOSTNAMES]).toEqual(['localhost', '127.0.0.1', '[::1]', '::1']);

        expect(isLoopbackHostname('localhost')).toBe(true);
        expect(isLoopbackHostname('LOCALHOST')).toBe(true);
        expect(isLoopbackHostname('127.0.0.1')).toBe(true);
        expect(isLoopbackHostname('[::1]')).toBe(true);
        expect(isLoopbackHostname('::1')).toBe(true);
    });

    it('rejects lookalike hosts and other private addresses', () => {
        // A prefix test would wrongly accept these; hostname equality does not.
        expect(isLoopbackHostname('127.0.0.1.evil.test')).toBe(false);
        expect(isLoopbackHostname('localhost.attacker.test')).toBe(false);
        expect(isLoopbackHostname('192.168.1.20')).toBe(false);
        expect(isLoopbackHostname('0.0.0.0')).toBe(false);
        expect(isLoopbackHostname('')).toBe(false);
    });
});

describe('isTrustedRuntimeOrigin', () => {
    it('accepts the exact page origin', () => {
        expect(isTrustedRuntimeOrigin('https://ui.example/v1/harness', 'https://ui.example')).toBe(true);
        expect(isTrustedRuntimeOrigin('http://127.0.0.1:5180/v1', 'http://127.0.0.1:5180')).toBe(true);
    });

    it('rejects a different scheme or port on the same hostname', () => {
        // Same host is not same origin: an https page must not downgrade to http,
        // and a port difference is a different origin.
        expect(isTrustedRuntimeOrigin('http://ui.example/v1', 'https://ui.example')).toBe(false);
        expect(isTrustedRuntimeOrigin('https://ui.example:8443/v1', 'https://ui.example')).toBe(false);
    });

    it('accepts loopback regardless of the page origin', () => {
        expect(isTrustedRuntimeOrigin('http://localhost:5000/v1/harness', 'https://ui.example')).toBe(true);
        expect(isTrustedRuntimeOrigin('http://127.0.0.1:5000/v1/harness', undefined)).toBe(true);
        expect(isTrustedRuntimeOrigin('https://[::1]:5000/v1/harness', undefined)).toBe(true);
    });

    it('rejects public origins, lookalikes, and non-web schemes', () => {
        expect(isTrustedRuntimeOrigin('https://evil.example/api', 'https://ui.example')).toBe(false);
        expect(isTrustedRuntimeOrigin('https://localhost.attacker.test/api', 'https://ui.example')).toBe(false);
        expect(isTrustedRuntimeOrigin('https://127.0.0.1.evil.test/api', 'https://ui.example')).toBe(false);
        expect(isTrustedRuntimeOrigin('ftp://127.0.0.1/api', undefined)).toBe(false);
        expect(isTrustedRuntimeOrigin('javascript:alert(1)', undefined)).toBe(false);
        expect(isTrustedRuntimeOrigin('not a url', undefined)).toBe(false);
    });

    it('cannot prove same-origin without a page origin', () => {
        // file:// or a sandboxed/opaque page: only loopback is trustworthy.
        expect(isTrustedRuntimeOrigin('https://ui.example/v1', undefined)).toBe(false);
        expect(isTrustedRuntimeOrigin('https://ui.example/v1', '')).toBe(false);
    });
});

describe('isPagesHostname', () => {
    it('accepts every Pages subdomain of the zone it publishes to', () => {
        expect(PAGES_HOST_SUFFIX).toBe('github.io');

        // The deployment target of this package's UI (ci.yml).
        expect(isPagesHostname('underloadjs.github.io')).toBe(true);
        expect(isPagesHostname('UNDERLOADJS.GITHUB.IO')).toBe(true);
        expect(isPagesHostname('any-user.github.io')).toBe(true);
    });

    it('rejects the apex, lookalikes, and every other host', () => {
        // The apex is GitHub's own host, not a Pages site.
        expect(isPagesHostname('github.io')).toBe(false);
        // A prefix/suffix test without a label boundary would accept these.
        expect(isPagesHostname('github.io.attacker.test')).toBe(false);
        expect(isPagesHostname('underloadjs.github.io.attacker.test')).toBe(false);
        expect(isPagesHostname('mygithub.io')).toBe(false);
        expect(isPagesHostname('localhost')).toBe(false);
        expect(isPagesHostname('192.168.50.109')).toBe(false);
        expect(isPagesHostname('')).toBe(false);
    });
});

describe('isPagesOrigin', () => {
    it('accepts an https Pages origin whatever path the UI is served under', () => {
        expect(isPagesOrigin('https://underloadjs.github.io')).toBe(true);
        expect(isPagesOrigin('https://underloadjs.github.io/harness/')).toBe(true);
    });

    it('rejects an http Pages origin', () => {
        // Pages serves the deployed UI over https only, so an http Pages Origin is
        // a redirect artifact or a spoofed header, and the gate must not widen for it.
        expect(isPagesOrigin('http://underloadjs.github.io')).toBe(false);
    });

    it('rejects a missing, opaque, malformed, or foreign origin', () => {
        expect(isPagesOrigin(undefined)).toBe(false);
        expect(isPagesOrigin('')).toBe(false);
        expect(isPagesOrigin('null')).toBe(false);
        expect(isPagesOrigin('https://evil.example')).toBe(false);
        expect(isPagesOrigin('https://localhost:5180')).toBe(false);
    });
});

// THE inbound request-origin rule the standalone listener, service mount and stream
// handshake share. The cases below pin the exact widening the dashboard needs (same
// HOSTNAME across ports) and, just as importantly, the boundary that must not widen.
describe('isRequestOriginAllowed', () => {
    it('allows a missing or empty Origin (curl, native, server-to-server)', () => {
        expect(isRequestOriginAllowed(undefined, '192.168.1.20:5181')).toBe(true);
        expect(isRequestOriginAllowed(undefined, undefined)).toBe(true);
        expect(isRequestOriginAllowed('', '192.168.1.20:5181')).toBe(true);
        expect(isRequestOriginAllowed('', undefined)).toBe(true);
    });

    it('allows the same hostname across ports and schemes', () => {
        // The dashboard case: static UI on :8899 dialing chat REST on :5181 of the
        // same LAN host. Hostname equality is the rule; port and scheme do not split it.
        expect(isRequestOriginAllowed('http://192.168.1.20:8899', '192.168.1.20:5181')).toBe(true);
        expect(isRequestOriginAllowed('https://192.168.1.20:8899', '192.168.1.20:5181')).toBe(true);
        expect(isRequestOriginAllowed('http://ui.example', 'ui.example:443')).toBe(true);
        // Host may be bare (no port) or carry any port; both normalize to the hostname.
        expect(isRequestOriginAllowed('https://ui.example:8443', 'ui.example')).toBe(true);
        expect(isRequestOriginAllowed('https://UI.EXAMPLE', 'ui.example:5181')).toBe(true);
    });

    it('keeps loopback allowed across ports and without a usable Host', () => {
        expect(isRequestOriginAllowed('http://localhost:5173', '192.168.1.20:5181')).toBe(true);
        expect(isRequestOriginAllowed('http://127.0.0.1:8800', '10.0.0.5:5000')).toBe(true);
        expect(isRequestOriginAllowed('https://[::1]:8899', undefined)).toBe(true);
        // A Host of loopback also lets a loopback origin through; the loopback arm alone
        // would already allow it, which is the existing dev-UI trust.
        expect(isRequestOriginAllowed('http://[::1]:8899', '[::1]:5181')).toBe(true);
    });

    it('retains the https GitHub Pages allowance', () => {
        expect(isRequestOriginAllowed('https://underloadjs.github.io', '127.0.0.1:5000')).toBe(true);
        expect(isRequestOriginAllowed('https://any-user.github.io', '192.168.50.109:5181')).toBe(true);
        expect(isRequestOriginAllowed('https://underloadjs.github.io/harness/', '127.0.0.1:5000')).toBe(true);
    });

    it('rejects a different LAN/public hostname, well-known lookalikes, and spoofed hosts', () => {
        // Different LAN host: the dashboard widening must not become "any private address".
        expect(isRequestOriginAllowed('http://192.168.1.21:8899', '192.168.1.20:5181')).toBe(false);
        expect(isRequestOriginAllowed('http://192.168.1.20.evil.test:8899', '192.168.1.20:5181')).toBe(false);
        expect(isRequestOriginAllowed('https://evil.example', '127.0.0.1:5000')).toBe(false);
        expect(isRequestOriginAllowed('https://127.0.0.1.evil.test', '127.0.0.1:5000')).toBe(false);
        expect(isRequestOriginAllowed('https://localhost.attacker.test', '127.0.0.1:5000')).toBe(false);
        // A same-hostname origin with no usable Host cannot prove the hostname arm.
        expect(isRequestOriginAllowed('http://192.168.1.20:8899', undefined)).toBe(false);
        expect(isRequestOriginAllowed('http://192.168.1.20:8899', 'not a host')).toBe(false);
    });

    it('rejects malformed, opaque, non-http(s), and credential-bearing origins', () => {
        expect(isRequestOriginAllowed('null', '192.168.1.20:5181')).toBe(false);
        expect(isRequestOriginAllowed('not a url', '192.168.1.20:5181')).toBe(false);
        expect(isRequestOriginAllowed('ftp://192.168.1.20:8899', '192.168.1.20:5181')).toBe(false);
        expect(isRequestOriginAllowed('javascript:alert(1)', '192.168.1.20:5181')).toBe(false);
        expect(isRequestOriginAllowed('file://192.168.1.20', '192.168.1.20:5181')).toBe(false);
        // A serialized Origin never carries userinfo; do not trust/reflect the form.
        expect(isRequestOriginAllowed('http://user:pass@192.168.1.20:8899', '192.168.1.20:5181')).toBe(false);
        expect(isRequestOriginAllowed('http://user@ui.example', 'ui.example:5181')).toBe(false);
    });

    it('keeps the Pages allowance to the https subdomain zone only', () => {
        expect(isRequestOriginAllowed('http://underloadjs.github.io', '127.0.0.1:5000')).toBe(false);
        expect(isRequestOriginAllowed('https://github.io', '127.0.0.1:5000')).toBe(false);
        expect(isRequestOriginAllowed('https://github.io.attacker.test', '127.0.0.1:5000')).toBe(false);
        expect(isRequestOriginAllowed('https://underloadjs.github.io.attacker.test', '127.0.0.1:5000')).toBe(false);
        expect(isRequestOriginAllowed('https://mygithub.io', '127.0.0.1:5000')).toBe(false);
    });

    it('parses bracketed IPv6 Hosts and never lets another address shadow one', () => {
        expect(isRequestOriginAllowed('http://[::1]:8899', '[::1]:5181')).toBe(true);
        expect(isRequestOriginAllowed('https://[::1]:8899', '[::1]')).toBe(true);
        expect(isRequestOriginAllowed('http://[::2]:8899', '[::1]:5181')).toBe(false);
        // A bare IPv6 Host (no brackets) is malformed for HTTP; the loopback origin still
        // passes through the loopback arm, but a non-loopback IPv6 does not.
        expect(isRequestOriginAllowed('http://[2001:db8::1]:8899', '2001:db8::1:5181')).toBe(false);
    });
});

// The optional deployment allowlist is an EXACT configured origin (chat's dashboard origin),
// never a pattern. These cases pin both the intended widening and every boundary it must not
// cross, including that old callers without the argument keep the historical policy.
describe('isRequestOriginAllowed exact allowlist', () => {
    it('accepts an exact configured origin beyond the default policy, normalized', () => {
        const allow = ['https://dashboard.example'];

        expect(isRequestOriginAllowed('https://dashboard.example', '192.168.1.20:5181', allow)).toBe(true);
        // URL normalization: case and the default https port are the same serialized origin.
        expect(isRequestOriginAllowed('https://DASHBOARD.example:443', '192.168.1.20:5181', allow)).toBe(true);
        // Configured default-port/case spellings normalize the same way.
        expect(
            isRequestOriginAllowed('https://dashboard.example', '192.168.1.20:5181', ['https://DASHBOARD.example:443/'])
        ).toBe(true);
    });

    it('rejects a wrong scheme, a different port, and lookalike hosts', () => {
        const allow = ['https://dashboard.example'];

        expect(isRequestOriginAllowed('http://dashboard.example', '192.168.1.20:5181', allow)).toBe(false);
        expect(isRequestOriginAllowed('https://dashboard.example:8443', '192.168.1.20:5181', allow)).toBe(false);
        expect(isRequestOriginAllowed('https://dashboard.example.attacker.test', '192.168.1.20:5181', allow)).toBe(false);
        expect(isRequestOriginAllowed('https://dashboard.example.evil', '192.168.1.20:5181', allow)).toBe(false);
    });

    it('ignores pattern, malformed, credential-bearing, and path-shaped entries', () => {
        // A configured entry is an origin, not a URL or a pattern. None of these may widen the
        // gate; in particular a path-shaped entry must not degrade into its origin prefix.
        expect(isRequestOriginAllowed('https://dashboard.example', undefined, ['*'])).toBe(false);
        expect(isRequestOriginAllowed('https://dashboard.example', undefined, ['https://*.dashboard.example'])).toBe(
            false
        );
        expect(isRequestOriginAllowed('https://dashboard.example', undefined, ['not a url'])).toBe(false);
        expect(isRequestOriginAllowed('https://dashboard.example', undefined, ['https://user:pass@dashboard.example'])).toBe(
            false
        );
        expect(isRequestOriginAllowed('https://dashboard.example', undefined, ['https://dashboard.example/app'])).toBe(
            false
        );
        expect(
            isRequestOriginAllowed('https://dashboard.example', undefined, ['https://dashboard.example?token=1'])
        ).toBe(false);
    });

    it('leaves every caller that omits the allowlist on the historical policy', () => {
        expect(isRequestOriginAllowed('https://dashboard.example', '192.168.1.20:5181')).toBe(false);
        expect(isRequestOriginAllowed('https://dashboard.example', '192.168.1.20:5181', [])).toBe(false);
        // The default arms still work beside an unrelated allowlist entry.
        expect(
            isRequestOriginAllowed('http://192.168.1.20:8899', '192.168.1.20:5181', ['https://dashboard.example'])
        ).toBe(true);
        expect(isRequestOriginAllowed('http://localhost:8899', undefined, ['https://dashboard.example'])).toBe(true);
        expect(
            isRequestOriginAllowed('https://underloadjs.github.io', '192.168.1.20:5181', ['https://dashboard.example'])
        ).toBe(true);
    });

    it('still allows an absent Origin and refuses a malformed one beside an allowlist', () => {
        const allow = ['https://dashboard.example'];

        expect(isRequestOriginAllowed(undefined, '192.168.1.20:5181', allow)).toBe(true);
        expect(isRequestOriginAllowed('', '192.168.1.20:5181', allow)).toBe(true);
        expect(isRequestOriginAllowed('null', '192.168.1.20:5181', allow)).toBe(false);
        expect(isRequestOriginAllowed('not a url', '192.168.1.20:5181', allow)).toBe(false);
    });
});
