// CANVAS SVG PROJECTION (spec §7.2) — the pure module, offline.
//
// Why this file exists at all: `svg.ts` is the ONLY place a scene becomes markup, and it
// is pure — scene in, string out, no browser, no Playwright, no I/O (spec §9). So every
// byte of the emitted document, every geometry box, and both injection grammars are
// pinable here as exact literals. A pin that only checked "contains `<line`" would let a
// stray attribute, a dropped `viewBox`, or an unescaped quote through.
//
// What each block pins, in the spec's own words:
//   §7.2 document shape     → the exact header (xmlns, width, height, viewBox), one
//                             element per line with two spaces of indent, `</svg>` last
//   §7.2 region crop        → a region becomes the viewBox AND the emitted size, so a
//                             crop renders at its own size rather than scaled down
//   §5.2 injection safety   → `d` and every paint go through a grammar BEFORE they reach
//                             an attribute, so `url(#g)`, `javascript:` and `"` cannot get in
//   §5.2 z-order            → the background rect is FIRST, ops follow in scene order
//   §8.4 reported bounds    → `opGeometry` is the same function the registry calls, so the
//                             box `userDraw` reports and the box the projection paints
//                             cannot drift apart (that is why it is exported)
//
// Deterministic throughout: every expected value is a literal the module produces — the
// whole document, the whole box, the whole sentence.

import { describe, expect, it } from 'vitest';
import {
    CANVAS_OP_TYPES,
    escapeXml,
    isValidPathData,
    normalizeCanvasColor,
    opGeometry,
    sceneToSvg
} from './svg';
import type { CanvasOp, CanvasScene } from '../../types';

// A 1024x768 white scene — the default a `canvas action:"start"` with no arguments gets.
// `ops` is the only part any pin below varies, so the fixture is one call.
const scene = (ops: CanvasOp[], over: Partial<CanvasScene> = {}): CanvasScene => ({
    version: 1,
    width: 1024,
    height: 768,
    background: '#ffffff',
    revision: 0,
    ops,
    ...over
});

// One op on a TRANSPARENT scene: the background rect would add a line every pin has to
// repeat, and the rect's own bytes are pinned separately below.
const one = (op: CanvasOp): string => sceneToSvg(scene([op], { background: 'transparent' }));

// The exact refusal of `run()`, so a sentence is pinned whole rather than as a substring.
const refuse = (run: () => unknown): string => {
    try {
        run();
    } catch (error) {
        return (error as Error).message;
    }

    throw new Error('expected the projection to refuse, and it did not');
};

describe('escapeXml — the text content door', () => {
    it('escapes all five XML metacharacters, ampersand first so entities survive', () => {
        // `&` MUST go first: escaping it last would re-escape the `&` of every entity
        // this function just produced. `hi &amp;` (not `hi &amp;amp;`) is the pin.
        expect(escapeXml(`a & b < c > d " e ' f`)).toBe(
            'a &amp; b &lt; c &gt; d &quot; e &apos; f'
        );
    });

    it('leaves an already-escaped string alone, because it is content, not markup', () => {
        // A model that writes `&amp;` in its own text gets a literal `&amp;` on screen —
        // the scene reports what the model wrote, and the projection does not interpret it.
        expect(escapeXml('&amp;')).toBe('&amp;amp;');
        expect(escapeXml('')).toBe('');
    });
});

describe('CANVAS_OP_TYPES — the op vocabulary', () => {
    it('is exactly the six §5.2 ops, in the order the refusal sentences quote', () => {
        expect(CANVAS_OP_TYPES).toEqual(['line', 'rect', 'ellipse', 'polygon', 'path', 'text']);
    });
});

describe('normalizeCanvasColor — the paint grammar', () => {
    it('accepts the documented set and folds it to lowercase, without rewriting the hex form', () => {
        // One table, whole. Note what does NOT happen: `#FAB` stays `#fab`, it is not
        // expanded to `#ffaabb`. The door's job is to say "this is a color, and here is its
        // canonical CASE"; the short form is legal SVG and the projection emits it as
        // written. Expanding to the 6-digit form is the REGISTRY's job, because the stored
        // scene and `canvas action:"list"` promise `#rrggbb` — see the `background`
        // normalizer in ./instances.ts, which expands and is pinned there.
        const accepted = ['#fff', '#FAB', '#00FF00', '#00000000', 'NONE', 'transparent', 'Red', 'GREY'];

        expect(accepted.map((value) => normalizeCanvasColor(value))).toEqual([
            '#fff',
            '#fab',
            '#00ff00',
            '#00000000',
            'none',
            'transparent',
            'red',
            'grey'
        ]);
    });

    it('returns undefined for anything outside the grammar, so the caller reports the value', () => {
        // `undefined` means "not a color" (as opposed to `null` in the projection's own
        // door), and the rejected set is the injection set: a function call, a reference,
        // an alpha-less 8-digit hex, and a color name the vocabulary does not carry.
        const rejected = ['url(#g)', 'var(--x)', 'expression(alert(1))', 'rebeccapurple', '#ff', '#ff00ff00ff', 'rgb(1,2,3)', '', ' ', 4, null, undefined, { fill: 'red' }];

        expect(rejected.map((value) => normalizeCanvasColor(value as unknown))).toEqual(
            rejected.map(() => undefined)
        );
    });
});

describe('isValidPathData — the path door (§5.2)', () => {
    // This is a CHARACTER door, not a path parser, and that split is deliberate (see the
    // comment on `isValidPathData` in ./svg.ts): whether path data is WELL-FORMED is
    // Chromium's question, and it answers it by ignoring what it cannot read. Whether path
    // data can ESCAPE its attribute is OURS, and it is answered by the charset: `(`, `)`,
    // `:`, `;`, `&`, `#`, `|`, `'`, `"`, `<` and `>` are not in it. So a malformed-but-safe
    // string like `L10 20` is accepted HERE — refusing it would be a stricter contract than
    // the tool promises, and would reject drawings Chromium renders fine.
    it('accepts every string whose characters are commands, numbers and separators', () => {
        const accepted = [
            // The shapes a model actually draws.
            'M10 20H40',
            'M 10 20 L 40 40 Z',
            'M10,20L40,40Z',
            'm10 20 h30',
            'M10 20 Q20 30 30 40 T50 60',
            'M10 20 C1 2 3 4 5 6 7 8 9 10 11 12',
            'M10 20 A5 5 0 0 1 20 20 Z',
            'M10 20L40.5 40.5',
            // Legal SVG the door must not choke on: an implicit repeat of the last command,
            // an exponent, a leading sign, and a bare dot for a fraction.
            'M10 20 30 40',
            'M1e1 2E1',
            'M+10-20',
            'M-0.5.5',
            // Tabs and newlines are separators, and whitespace-only data is safe (Chromium
            // draws nothing); the empty string is refused by the length door below.
            'M10\t20\n30,40',
            '   ',
            // The exact top of the length bound: `MAX_PATH_DATA_CHARS` is 8192.
            `M${'0'.repeat(8_191)}`
        ];

        expect(accepted.map((data) => isValidPathData(data))).toEqual(accepted.map(() => true));
    });

    it('rejects one character outside the charset, and everything that is not a string', () => {
        // Each entry differs from an accepted one by exactly the character that makes it
        // hostile or meaningless: `X` is not a command (the case-insensitive set is
        // `MmLlHhVvCcSsQqTtAaZz`), and the rest are the injection payloads.
        const rejected = [
            'M10 20 X30',
            'url(#g)',
            'javascript:alert(1)',
            'M0 0" onmouseover=x',
            '<path/>',
            'M0 0 url(#g)',
            'fill:red',
            'M10 20;drop',
            'M10 20&amp;',
            'M10 20|30',
            "M10 20'30",
            'M10 20#30',
            // The length bound, from the other side: 8193 characters is one too many.
            `M${'0'.repeat(8_192)}`,
            // And the non-string door.
            '',
            5,
            null,
            undefined,
            { d: 'M0 0' },
            ['M0 0']
        ];

        expect(rejected.map((data) => isValidPathData(data as unknown))).toEqual(rejected.map(() => false));
    });
});

describe('opGeometry — the box the tool reports and the projection paints', () => {
    it('answers the exact box for every op kind', () => {
        // This is the single source for BOTH the `userDraw` bounds and the projection, so
        // the boxes below are the answer the model sees. Values are the literals the module
        // produces, including the 0.6em text estimate (16px x 2 chars = 19.2) and the
        // anchor shift (`middle` moves a 60x20 box 30 left, `end` moves it all 60).
        expect({
            line: opGeometry({ type: 'line', x1: 300, y1: 20, x2: 10, y2: 400 }),
            rect: opGeometry({ type: 'rect', x: 10, y: 20, width: 300, height: 200 }),
            rectNegative: opGeometry({ type: 'rect', x: 10, y: 20, width: -30, height: -40 }),
            ellipse: opGeometry({ type: 'ellipse', cx: 100, cy: 200, rx: 50, ry: 25 }),
            polygon: opGeometry({ type: 'polygon', points: [{ x: 10, y: 10 }, { x: 60, y: 10 }, { x: 35, y: 60 }] }),
            path: opGeometry({ type: 'path', d: 'M 10 20 L 30 40' }),
            pathOdd: opGeometry({ type: 'path', d: 'M10 20H40' }),
            pathZ: opGeometry({ type: 'path', d: 'z' }),
            textStart: opGeometry({ type: 'text', x: 10, y: 20, text: 'hi' }),
            textMiddle: opGeometry({ type: 'text', x: 100, y: 20, text: 'hello', fontSize: 20, anchor: 'middle' }),
            textEnd: opGeometry({ type: 'text', x: 100, y: 20, text: 'hello', fontSize: 20, anchor: 'end' }),
            textEmpty: opGeometry({ type: 'text', x: 0, y: 0, text: '' })
        }).toEqual({
            line: { x: 10, y: 20, width: 290, height: 380 },
            rect: { x: 10, y: 20, width: 300, height: 200 },
            // A negative width/height is normalized into the box, never reported flipped.
            rectNegative: { x: -20, y: -20, width: 30, height: 40 },
            ellipse: { x: 50, y: 175, width: 100, height: 50 },
            polygon: { x: 10, y: 10, width: 50, height: 50 },
            path: { x: 10, y: 20, width: 20, height: 20 },
            // A horizontal run has height 0 — and a reported box of 0 is still a box.
            pathOdd: { x: 10, y: 20, width: 30, height: 0 },
            pathZ: { x: 0, y: 0, width: 0, height: 0 },
            textStart: { x: 10, y: 20, width: 19.2, height: 16 },
            textMiddle: { x: 70, y: 20, width: 60, height: 20 },
            textEnd: { x: 40, y: 20, width: 60, height: 20 },
            // An empty string still occupies one em of height: the baseline exists.
            textEmpty: { x: 0, y: 0, width: 0, height: 16 }
        });
    });
});

describe('sceneToSvg — the §7.2 document', () => {
    it('emits the header, one line per element with two spaces, and the closing tag', () => {
        // The whole document, byte for byte: an attribute that appears in a different
        // order, or a default that stops being written, is a diff a reader can see here.
        // A `line` with no paint resolves to the default stroke `#000000` at width 1.
        expect(one({ type: 'line', x1: 10, y1: 20, x2: 300, y2: 400 })).toBe(
            '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="768" viewBox="0 0 1024 768">\n' +
                '  <line x1="10" y1="20" x2="300" y2="400" stroke="#000000" stroke-width="1" opacity="1"/>\n' +
                '</svg>'
        );
    });

    it('drops stroke and stroke-width together when the stroke resolves to none', () => {
        // `stroke-width` WITHOUT a stroke is markup noise Chromium ignores; and the reason
        // the registry refuses `strokeWidth` on an unpainted op is exactly this fact.
        expect(one({ type: 'line', x1: 1, y1: 2, x2: 3, y2: 4, stroke: 'none' })).toBe(
            '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="768" viewBox="0 0 1024 768">\n' +
                '  <line x1="1" y1="2" x2="3" y2="4" opacity="1"/>\n' +
                '</svg>'
        );
    });

    it('paints a rect with the colors as written, folded to lowercase, and the given opacity', () => {
        // `RED` -> `red`: the projection normalizes case so the document is stable for the
        // same scene, and an explicit `opacity: 0.5` is written, not defaulted.
        expect(
            one({ type: 'rect', x: 10, y: 20, width: 300, height: 200, fill: 'RED', stroke: '#00ff00', strokeWidth: 4, opacity: 0.5 })
        ).toBe(
            '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="768" viewBox="0 0 1024 768">\n' +
                '  <rect x="10" y="20" width="300" height="200" fill="red" stroke="#00ff00" stroke-width="4" opacity="0.5"/>\n' +
                '</svg>'
        );
    });

    it('omits a paint that resolves to none, and writes rx/ry when the op asks for them', () => {
        // `fill: "none"` plus no stroke -> NEITHER paint attribute. `rect` does not default
        // to a stroke the way `line` does, which is the difference these two pins hold.
        expect(one({ type: 'rect', x: 0, y: 0, width: 8, height: 8, rx: 2, ry: 3, fill: 'none' })).toBe(
            '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="768" viewBox="0 0 1024 768">\n' +
                '  <rect x="0" y="0" width="8" height="8" rx="2" ry="3" opacity="1"/>\n' +
                '</svg>'
        );
    });

    it('projects an ellipse from its center, which is what the op contract says it means', () => {
        // The op is `cx/cy/rx/ry`, and so is the element — no conversion, no surprises.
        expect(one({ type: 'ellipse', cx: 100, cy: 200, rx: 50, ry: 25 })).toBe(
            '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="768" viewBox="0 0 1024 768">\n' +
                '  <ellipse cx="100" cy="200" rx="50" ry="25" fill="#000000" opacity="1"/>\n' +
                '</svg>'
        );
    });

    it('writes polygon points as "x,y x,y" pairs', () => {
        // `transparent` is a legal paint and is written as written; a polygon has no
        // default stroke, so `gray` only appears because the op asked for it.
        expect(
            one({
                type: 'polygon',
                points: [
                    { x: 10, y: 10 },
                    { x: 60, y: 10 },
                    { x: 35, y: 60 }
                ],
                fill: 'transparent',
                stroke: 'gray',
                strokeWidth: 2
            })
        ).toBe(
            '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="768" viewBox="0 0 1024 768">\n' +
                '  <polygon points="10,10 60,10 35,60" fill="transparent" stroke="gray" stroke-width="2" opacity="1"/>\n' +
                '</svg>'
        );
    });

    it('passes a grammar-checked path through verbatim', () => {
        // The `d` bytes are the model's own, which is the whole point of checking the
        // grammar instead of rewriting the data.
        expect(one({ type: 'path', d: 'M 10 10 L 110 110 Z', stroke: 'blue', strokeWidth: 3 })).toBe(
            '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="768" viewBox="0 0 1024 768">\n' +
                '  <path d="M 10 10 L 110 110 Z" stroke="blue" stroke-width="3" opacity="1"/>\n' +
                '</svg>'
        );
    });

    it('writes fill without stroke for a path whose stroke resolves to none', () => {
        // A `path` defaults to NO stroke (unlike a `line`), and `stroke: "none"` says the
        // same thing twice.
        expect(one({ type: 'path', d: 'M0 0H10', fill: '#0f0f0f', stroke: 'none' })).toBe(
            '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="768" viewBox="0 0 1024 768">\n' +
                '  <path d="M0 0H10" fill="#0f0f0f" opacity="1"/>\n' +
                '</svg>'
        );
    });

    it('escapes text content and puts the baseline at y + font size', () => {
        // The five metacharacters in one string, and the baseline rule (§7.2): an op at
        // y=20 with fontSize 16 draws at y=36, because SVG text is baseline-anchored and
        // the model thinks in top-left corners.
        expect(one({ type: 'text', x: 10, y: 20, text: `hi & "bye" <3> it's` })).toBe(
            '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="768" viewBox="0 0 1024 768">\n' +
                '  <text x="10" y="36" font-size="16" font-family="sans-serif" text-anchor="start" font-weight="normal" fill="#000000" opacity="1">hi &amp; &quot;bye&quot; &lt;3&gt; it&apos;s</text>\n' +
                '</svg>'
        );
    });

    it('carries the text style fields the op sets', () => {
        // Every text knob in one pin: size, family, anchor, weight, fill.
        expect(
            one({
                type: 'text',
                x: 100,
                y: 50,
                text: 'centered',
                fontSize: 24,
                fontFamily: 'monospace',
                anchor: 'middle',
                weight: 'bold',
                fill: 'purple'
            })
        ).toBe(
            '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="768" viewBox="0 0 1024 768">\n' +
                '  <text x="100" y="74" font-size="24" font-family="monospace" text-anchor="middle" font-weight="bold" fill="purple" opacity="1">centered</text>\n' +
                '</svg>'
        );
    });

    it('draws the background first and the ops after it, in scene order', () => {
        // Z-order IS scene order (§5.2): the background is the bottom layer, and two ops
        // that overlap must appear in the order they were drawn, or the capture lies.
        expect(
            sceneToSvg(
                scene([
                    { type: 'rect', x: 0, y: 0, width: 100, height: 100, fill: '#111111' },
                    { type: 'rect', x: 50, y: 50, width: 100, height: 100, fill: '#222222' }
                ])
            )
        ).toBe(
            '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="768" viewBox="0 0 1024 768">\n' +
                '  <rect x="0" y="0" width="1024" height="768" fill="#ffffff"/>\n' +
                '  <rect x="0" y="0" width="100" height="100" fill="#111111" opacity="1"/>\n' +
                '  <rect x="50" y="50" width="100" height="100" fill="#222222" opacity="1"/>\n' +
                '</svg>'
        );
    });

    it('writes no background rect for a transparent canvas, and none on demand', () => {
        // Two ways to get no `<rect>`: the scene says transparent, or the caller asks.
        // The first is what a `userView` of a transparent canvas must produce, or the
        // capture would carry white pixels the scene never had.
        expect(sceneToSvg(scene([], { background: 'transparent' }))).toBe(
            '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="768" viewBox="0 0 1024 768">\n</svg>'
        );

        // `background: false` on a WHITE scene: the pixels differ from the pin above, and
        // that is the point — the caller, not the scene, decided to drop the paint.
        expect(sceneToSvg(scene([]), { background: false })).toBe(
            '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="768" viewBox="0 0 1024 768">\n</svg>'
        );
    });

    it('crops to a region: the region is the viewBox AND the emitted size', () => {
        // §7.2/§7.3: a region must render at ITS size (256x128), not as a whole canvas
        // scaled down — that is what makes a `userView` region a real crop. The background
        // rect covers the region, not the surface, and the line is emitted UNSCAVED:
        // Chromium clips it, which is why §5.2 clips geometry instead of refusing it.
        expect(
            sceneToSvg(scene([{ type: 'line', x1: 10, y1: 10, x2: 900, y2: 900 }]), {
                region: { x: 64, y: 32, width: 256, height: 128 }
            })
        ).toBe(
            '<svg xmlns="http://www.w3.org/2000/svg" width="256" height="128" viewBox="64 32 256 128">\n' +
                '  <rect x="64" y="32" width="256" height="128" fill="#ffffff"/>\n' +
                '  <line x1="10" y1="10" x2="900" y2="900" stroke="#000000" stroke-width="1" opacity="1"/>\n' +
                '</svg>'
        );
    });

    it('writes a fractional coordinate with the exact JS spelling, and rounds only the model-facing box', () => {
        // The split is deliberate (`format` in ./svg.ts): the DOCUMENT is Chromium's input,
        // so it carries `String(value)` — an invented rounding would move pixels the model
        // asked for. The REPORTED geometry is a float estimate, and THAT is rounded to three
        // decimals, because `width: 19.200000000000003` is the same number a model cannot
        // use, wearing a costume. Both halves of that rule are pinned here, same op.
        const third = { type: 'line', x1: 10 / 3, y1: 0, x2: 20 / 3, y2: 1 } as const;

        expect(sceneToSvg(scene([third], { background: 'transparent' }))).toBe(
            '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="768" viewBox="0 0 1024 768">\n' +
                '  <line x1="3.3333333333333335" y1="0" x2="6.666666666666667" y2="1" stroke="#000000" stroke-width="1" opacity="1"/>\n' +
                '</svg>'
        );

        // The same op, as the tool reports it: 20/3 - 10/3 is 3.3333333333333344 in float,
        // and the model is told `3.333`.
        expect(opGeometry(third)).toEqual({ x: 3.333, y: 0, width: 3.333, height: 1 });

        // And the `-0` door: a degenerate reverse sweep would otherwise emit `-0`, which is
        // legal SVG that nobody asked for.
        expect(
            sceneToSvg(scene([{ type: 'line', x1: 0, y1: 0, x2: -0, y2: 0 }], { background: 'transparent' }))
        ).toBe(
            '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="768" viewBox="0 0 1024 768">\n' +
                '  <line x1="0" y1="0" x2="0" y2="0" stroke="#000000" stroke-width="1" opacity="1"/>\n' +
                '</svg>'
        );
    });
});

describe('sceneToSvg — the second door (§5.2)', () => {
    // The registry validates first, but the projection is also reachable directly (the
    // renderer takes a committed scene), so every hostile string below is refused HERE too.
    // The sentences are pinned whole: they are what a model reads when a scene is wrong.

    it('refuses path data outside the grammar, naming the value and the allowed set', () => {
        const grammar =
            'only M m L l H h V v C c S s Q q T t A a Z z, digits, ".", "-", "+", "e", "E", commas and spaces are allowed.';

        expect(refuse(() => one({ type: 'path', d: 'url(#g)', stroke: '#000000' }))).toBe(
            `ops[0].d is "url(#g)", which is outside the SVG path grammar; ${grammar}`
        );
        expect(refuse(() => one({ type: 'path', d: 'javascript:alert(1)' }))).toBe(
            `ops[0].d is "javascript:alert(1)", which is outside the SVG path grammar; ${grammar}`
        );
        // The two that would break OUT of the attribute, and so are the reason the grammar
        // exists at all rather than a nicer color check.
        expect(refuse(() => one({ type: 'path', d: 'M0 0" onmouseover=x' }))).toBe(
            `ops[0].d is "M0 0\\" onmouseover=x", which is outside the SVG path grammar; ${grammar}`
        );
        expect(refuse(() => one({ type: 'path', d: '<path/>' }))).toBe(
            `ops[0].d is "<path/>", which is outside the SVG path grammar; ${grammar}`
        );
    });

    it('refuses a paint outside the color grammar, naming the vocabulary it may choose from', () => {
        const vocabulary =
            'use "#rgb", "#rrggbb", "#rrggbbaa", "none", "transparent", or one of black, white, red, green, blue, yellow, orange, purple, gray, grey.';

        expect(refuse(() => one({ type: 'rect', x: 0, y: 0, width: 1, height: 1, fill: 'url(#g)' }))).toBe(
            `ops[0].fill is "url(#g)", which is not a canvas color; ${vocabulary}`
        );
        expect(refuse(() => one({ type: 'rect', x: 0, y: 0, width: 1, height: 1, fill: 'var(--x)' }))).toBe(
            `ops[0].fill is "var(--x)", which is not a canvas color; ${vocabulary}`
        );
        expect(refuse(() => one({ type: 'ellipse', cx: 0, cy: 0, rx: 1, ry: 1, fill: 'expression(alert(1))' }))).toBe(
            `ops[0].fill is "expression(alert(1))", which is not a canvas color; ${vocabulary}`
        );
    });

    it('refuses a scene that is not the scene it was promised', () => {
        // Each of these is an internal-consistency failure, not a model error: the registry
        // could not have produced it, so the sentence says what the scene must be.
        expect(refuse(() => sceneToSvg(scene([], { background: 'rebeccapurple' })))).toBe(
            'canvas scene background is "rebeccapurple"; store "#rrggbb" (lowercase) or "transparent".'
        );
        expect(
            refuse(() => one({ type: 'line', x1: Number.NaN, y1: 0, x2: 1, y2: 1 }))
        ).toBe(
            'canvas scene ops[0].x1 is NaN, which is not a finite number; the scene must be validated before it is projected.'
        );
        expect(refuse(() => sceneToSvg(scene([], { version: 2 as unknown as 1 })))).toBe(
            'canvas scene version 2 is not supported; this projection emits version 1.'
        );
        expect(refuse(() => one({ type: 'circle', cx: 1 } as unknown as CanvasOp))).toBe(
            'ops[0].type is "circle"; the canvas ops are line, rect, ellipse, polygon, path, text.'
        );
        expect(refuse(() => sceneToSvg({ ...scene([]), width: 0 }))).toBe(
            'canvas scene is 0 x 768; a canvas has positive dimensions.'
        );
    });
});
