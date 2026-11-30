/**
 * `laziness.test.ts` — the canvas/surface slice must stay loadable without a browser.
 *
 * Finding F6. `createCanvasTools` hands the server three tool METADATA entries on boot,
 * before anything renders, and `harness.ts` registers them on every harness that enables
 * the canvas. So the modules behind those entries — `./index.ts` (the factories),
 * `./instances.ts` (the registry), `./render.ts` (the adapter), `./svg.ts` (the projector)
 * and `../surface/index.ts` (`userView`) — sit on the boot path of a browser-less harness.
 * They may reach the browser machinery only through the seams built for it: a non-literal
 * `await import(CANVAS_ENGINE_MODULE)` inside the renderer (`./render.ts:76,193`) and the
 * dynamic `node:*` loads inside that seam (`../browser/playwright.ts:347,381,397,458`).
 *
 * `scripts/check-package-types.ts` proves only that the BROWSER slice avoids
 * `src/index.ts`/`src/server/index.ts`; it does not police a static `playwright` or
 * `node:fs` edge leaving a canvas module. This test is that missing gate. It walks the
 * STATIC import closure of the canvas/surface modules and fails if any edge on it pulls the
 * driver or a bare Node module. Roots are discovered from the directory, not listed, so a
 * file added later is covered automatically — and the pinned edge list below is what makes
 * an author notice the gate when they add one.
 */

import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// ─── the slice under test ─────────────────────────────────────────────────────────

const toolsRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..'); // src/engine/tools
const engineRoot = resolve(toolsRoot, '..'); // src/engine

/** Every non-test `.ts` directly under `directory`: the roots, discovered rather than listed. */
const sourcesIn = (directory: string): string[] =>
    readdirSync(directory)
        .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
        .map((name) => join(directory, name))
        .filter((path) => statSync(path).isFile())
        .sort();

const roots = [...sourcesIn(join(toolsRoot, 'canvas')), ...sourcesIn(join(toolsRoot, 'surface'))];

// The shared leaves the lazy slice may import statically. They are enumerated on purpose:
// `fit.ts`, `media.ts` and `attachments.ts` are Playwright-free and Node-free by design (the
// browser entry imports them too, and that entry has to stay light), so a future `node:fs` in
// one of them would break a browser-less boot as loudly as one in a canvas module. Every
// other relative edge LEAVES the slice and is not claimed here: `../../core`, `../../util`
// and `../../types` are the harness-wide base, and `../../core` may legitimately use Node (its
// knowledge ledger reads files, `../core/knowledge.ts:95`). Those edges are the package graph's
// business, and `scripts/check-package-types.ts` is where that is enforced.
const sharedLeaves = new Set([
    resolve(toolsRoot, 'browser/fit.ts'),
    resolve(toolsRoot, 'browser/media.ts'),
    resolve(engineRoot, 'shared/attachments.ts'),
]);

/** Whether `path` is inside the slice this test guards. */
const inside = (path: string): boolean => {
    // Compared by SEGMENT, not by string prefix: the package is developed on Windows too, where a
    // prefix check against `join(...)` would be separator-fragile and an empty closure would read
    // as "clean". A path outside `toolsRoot` resolves to something with another first segment.
    const kind = relative(toolsRoot, path).split(sep)[0];

    return kind === 'canvas' || kind === 'surface' || sharedLeaves.has(path);
};

// The package publishes extensionless TypeScript source, so a relative specifier resolves
// through the two candidates a bundler would try. Anything else is not a module edge.
const moduleFor = (from: string, specifier: string): string | null => {
    const base = resolve(dirname(from), specifier);
    for (const candidate of [`${base}.ts`, join(base, 'index.ts')]) {
        try {
            if (statSync(candidate).isFile()) return candidate;
        } catch {
            // Not a file: try the next candidate.
        }
    }
    return null;
};

// ─── the scanner: top-level statements only ───────────────────────────────────────

// A static edge is an `import` / `export … from` at the top level of the module. Anything
// nested — inside a function, a method, a block — is deferred work, which is exactly the
// posture `./render.ts` uses. So the scanner tracks brace depth and treats a statement as
// static only when it starts at depth 0, right after `;`, `}`, `{`, or the start of the
// file. That is the distinction between `import { chromium } from 'playwright'` (fails) and
// `await import(CANVAS_ENGINE_MODULE)` inside the returned renderer (fine).
// Comments are blanked first, index-for-index, so a quoted word in a header comment — these
// files describe `import` statements in prose constantly — can never read as an edge.
const blankComments = (source: string): string => {
    let code = '';
    let index = 0;

    const stringEnd = (quote: string): number => {
        let cursor = index + 1;
        while (cursor < source.length) {
            if (source[cursor] === '\\') cursor += 2;
            else if (source[cursor] === quote) return cursor + 1;
            else cursor += 1;
        }
        return cursor;
    };

    while (index < source.length) {
        const char = source[index];

        if (char === '"' || char === "'" || char === '`') {
            const end = stringEnd(char);
            code += source.slice(index, end); // strings stay verbatim: one of them is the specifier
            index = end;
            continue;
        }
        if (char === '/' && source[index + 1] === '/') {
            const found = source.indexOf('\n', index);
            const stop = found === -1 ? source.length : found;
            code += ' '.repeat(stop - index);
            index = stop;
            continue;
        }
        if (char === '/' && source[index + 1] === '*') {
            const found = source.indexOf('*/', index + 2);
            const stop = found === -1 ? source.length : found + 2;
            code += source.slice(index, stop).replace(/[^\n]/g, ' ');
            index = stop;
            continue;
        }

        code += char;
        index += 1;
    }

    return code;
};

/** Specifiers imported statically by `source`, exactly as written. */
const staticEdgesOf = (source: string): string[] => {
    const code = blankComments(source);
    const found: string[] = [];
    let depth = 0;
    let index = 0;
    let boundary = ''; // last meaningful token before the one being read

    while (index < code.length) {
        const char = code[index];

        if (char === '"' || char === "'" || char === '`') {
            let cursor = index + 1;
            while (cursor < code.length && code[cursor] !== char) cursor += code[cursor] === '\\' ? 2 : 1;
            index = cursor + 1;
            boundary = char;
            continue;
        }
        if (char === '{' || char === '(' || char === '[') {
            depth += 1;
            index += 1;
            boundary = char;
            continue;
        }
        if (char === '}' || char === ')' || char === ']') {
            depth -= 1;
            index += 1;
            boundary = char;
            continue;
        }
        if (!/[A-Za-z_$]/.test(char)) {
            if (char === ';') boundary = char;
            index += 1;
            continue;
        }

        let wordEnd = index;
        while (wordEnd < code.length && /[A-Za-z0-9_$]/.test(code[wordEnd])) wordEnd += 1;
        const word = code.slice(index, wordEnd);
        const atStatementStart =
            depth === 0 && (boundary === '' || boundary === ';' || boundary === '}' || boundary === '{');

        if ((word === 'import' || word === 'export') && atStatementStart) {
            // The statement runs to its `;`, from the keyword itself so a bare `import 'x'`
            // can be recognised. A bare import is a side-effect edge with no `from`; everything
            // else needs one, which is also what keeps
            // `const CANVAS_ENGINE_MODULE = '../browser/playwright'` from reading as an import:
            // an assignment has no `from` before the quote.
            const stop = code.indexOf(';', wordEnd);
            const text = code.slice(index, stop === -1 ? code.length : stop);
            const quoted = /['"]([^'"]+)['"]/.exec(text);
            if (quoted !== null && (text.slice(0, quoted.index).trimEnd().endsWith('from') || /^import\s+['"]/.test(text)))
                found.push(quoted[1]);

            index = stop === -1 ? code.length : stop + 1;
            boundary = ';';
            continue;
        }

        boundary = word;
        index = wordEnd;
    }

    return found;
};

/**
 * Every static edge of every module in the slice — the full inventory, sorted for a stable
 * assertion. Bare specifiers are recorded too (a static `from 'playwright'` is the failure
 * this test exists for), and relative edges are followed only while they stay inside.
 */
const closureEdges = (): string[] => {
    const seen = new Set<string>();
    const edges = new Set<string>();

    const queue = [...roots];
    while (queue.length > 0) {
        const path = queue.shift() as string;
        if (seen.has(path)) continue;
        seen.add(path);

        for (const specifier of staticEdgesOf(readFileSync(path, 'utf8'))) {
            // One entry per (module, specifier): a value import and a type import of the same
            // module are two statements but ONE edge. Both are listed, because a type edge is
            // erased at runtime yet still marks the module as part of the slice for a bundler
            // and for whoever reads the list below.
            edges.add(`${relative(engineRoot, path)} -> ${specifier}`);

            if (!specifier.startsWith('.')) continue;
            const target = moduleFor(path, specifier);
            if (target !== null && inside(target)) queue.push(target);
        }
    }

    return [...edges].sort((left, right) => left.localeCompare(right));
};

const readToolSource = (path: string): string => readFileSync(join(toolsRoot, path), 'utf8');

// Runtime modules that must not sit on a static canvas/surface edge. `playwright-core/browser`
// is absent on purpose: it is the TYPE-only seam the browser slice uses, and a type edge is
// erased before anything runs. `node:crypto` is absent too — it is legal elsewhere in the
// engine and irrelevant to a browser-less boot.
const forbidden = /^(?:playwright|playwright-core|node:(?:fs|path|os|url|net|dns|child_process))$/;

describe('canvas tool laziness', () => {
    it('guards the canvas and surface modules', () =>
        expect(roots.map((path) => relative(toolsRoot, path))).toEqual([
            'canvas/index.ts',
            'canvas/instances.ts',
            'canvas/render.ts',
            'canvas/svg.ts',
            'surface/index.ts',
            'surface/router.ts',
        ]));

    it('sees the static edges the slice is allowed to have', () =>
        // The gate would pass on a blind scanner, so the inventory itself is pinned. This is the
        // whole browser-free reach of the canvas toolset: the harness base (`core`, `types`,
        // `util`), the two Playwright-free browser leaves (`fit`, `media`), the attachment
        // ledger, and the slice itself. `../browser/instances` is the one browser module named
        // and it is a TYPE-only edge (`../surface/router.ts:53`), so it never loads the driver;
        // it is not followed any further for that reason. Adding a file to the slice, or an
        // import to one, means editing this list on purpose.
        expect(closureEdges()).toEqual([
            'shared/attachments.ts -> ../types',
            'tools/browser/fit.ts -> ../../types',
            'tools/browser/fit.ts -> ../../util',
            'tools/browser/media.ts -> ../../types',
            'tools/canvas/index.ts -> ../../core',
            'tools/canvas/index.ts -> ../../types',
            'tools/canvas/index.ts -> ../../util',
            'tools/canvas/index.ts -> ../surface/index',
            'tools/canvas/index.ts -> ../surface/router',
            'tools/canvas/index.ts -> ./instances',
            'tools/canvas/index.ts -> ./svg',
            'tools/canvas/instances.ts -> ../../types',
            'tools/canvas/instances.ts -> ../../util',
            'tools/canvas/instances.ts -> ../browser/fit',
            'tools/canvas/instances.ts -> ./render',
            'tools/canvas/instances.ts -> ./svg',
            'tools/canvas/render.ts -> ../../types',
            'tools/canvas/render.ts -> ../browser/fit',
            'tools/canvas/render.ts -> ./svg',
            'tools/canvas/svg.ts -> ../../types',
            'tools/canvas/svg.ts -> ../../util',
            'tools/surface/index.ts -> ../../core',
            'tools/surface/index.ts -> ../../shared/attachments',
            'tools/surface/index.ts -> ../../types',
            'tools/surface/index.ts -> ../../util',
            'tools/surface/index.ts -> ../browser/fit',
            'tools/surface/index.ts -> ../browser/media',
            'tools/surface/index.ts -> ../canvas/instances',
            'tools/surface/index.ts -> ../canvas/render',
            'tools/surface/index.ts -> ./router',
            'tools/surface/router.ts -> ../../types',
            'tools/surface/router.ts -> ../../util',
            'tools/surface/router.ts -> ../browser/instances',
            'tools/surface/router.ts -> ../canvas/instances',
        ]));

    it('never imports Playwright or a bare node module statically', () => {
        const offenders = closureEdges().filter((edge) => forbidden.test(edge.slice(edge.indexOf(' -> ') + 4)));

        // Exact, not a count: the fix is that this list stays empty, and an entry in it names
        // the module to defer and the module to defer it from.
        expect(offenders).toEqual([]);
    });

    it('proves the scanner reads real import statements', () => {
        // A negative control, from a module OUTSIDE the slice that really does load a Node
        // builtin statically (`../core/knowledge.ts:95`). Without this, an empty offender list
        // could mean "clean" or it could mean "blind".
        expect(staticEdgesOf(readFileSync(join(engineRoot, 'core/knowledge.ts'), 'utf8'))).toEqual([
            'node:crypto',
            '../util',
            '../types',
            '../types',
            './snapshot-validation',
            './payload-bytes',
        ]);
        expect(staticEdgesOf("import { chromium } from 'playwright';")).toEqual(['playwright']);
        expect(staticEdgesOf("import type { Browser } from 'playwright';")).toEqual(['playwright']);
        expect(staticEdgesOf("import 'playwright';")).toEqual(['playwright']);
        expect(staticEdgesOf("export { pool } from './browser/pool';")).toEqual(['./browser/pool']);
        // Deferred, so not an edge: the shape the renderer actually uses.
        expect(staticEdgesOf('export const open = async () => await import(ENGINE);')).toEqual([]);
        expect(staticEdgesOf("const load = async () => await import('playwright');")).toEqual([]);
        // And a prose quote inside a leading comment is not an edge either, which matters in a
        // package whose headers describe imports in prose constantly.
        expect(staticEdgesOf("// it used to `import { readFileSync } from 'node:fs'`\nexport const x = 1;")).toEqual([]);
    });

    it('keeps the engine load inside the renderer', () => {
        const renderSource = readToolSource('canvas/render.ts');

        // The escape hatch is a VARIABLE specifier: a literal `import('playwright')` would be
        // picked up by a bundler and by the package graph walk. Both halves are pinned
        // together, because swapping the variable for a literal silently un-fixes this.
        expect(renderSource).toContain("const CANVAS_ENGINE_MODULE = '../browser/playwright';");
        expect(renderSource).toContain('await import(CANVAS_ENGINE_MODULE)');
        expect(renderSource).not.toContain("from '../browser/playwright'");

        // …and the seam it defers to really does load the driver and the Node helpers on
        // demand, which is what keeps a browser-less harness from paying for them at boot.
        const seam = readToolSource('browser/playwright.ts');
        expect(seam).toContain('await import(PLAYWRIGHT_MODULE)');
        expect(seam).toContain("await import('node:path')");
        expect(seam).not.toMatch(/^\s*import\s+(?:type\s+)?\S.*from\s+['"](?:playwright|node:(?:fs|path|url|net|dns))['"]/m);
    });
});
