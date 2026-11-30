// CANVAS PROJECTION — the pure SVG half of the canvas family (2026-11-30
// canvas-tool brief §7.2, task T2).
//
// WHAT "PURE" MEANS HERE
// ----------------------
// `sceneToSvg(scene, options)` is a total function from a `CanvasScene` to ONE
// self-contained SVG document string: no browser, no Node module, no clock, no
// randomness, and no mutation of the input. That is what makes the whole projection
// pinnable offline (§11.1 pins the exact document for one fixture per op type, the
// background rect, the escaping, and the region `viewBox`), and it is why this module
// imports nothing but `HarnessError` and the type owner — the same rule
// `../browser/fit.ts` follows, for the same reason: a module the offline suite can
// reach must not drag in the optional `playwright` peer.
//
// WHY SVG AND NOT A DRAW-SCRIPT (brief D9)
// ----------------------------------------
// The model supplies STRUCTURED PRIMITIVES and the projection generates every tag and
// every attribute, so there is no `<script>`, `<foreignObject>`, `<use>`, `<image>`,
// `style` attribute, external `href`, CSS `url()` or `@import` anywhere in the output.
// Only three values reach this module from the model at all — a color, a path `d`, and
// text content — and each is gated HERE as well as in the registry: the registry
// validates a batch before it is applied (so a refusal can name `ops[i].<field>`), and
// the projection re-checks the two grammars and escapes the text, because it is the
// LAST thing the scene passes before it becomes markup. A value that reached the scene
// by any other door still cannot break out of an attribute.
//
// GEOMETRY LIVES HERE TOO (`opGeometry`)
// -------------------------------------
// The projection needs each shape's box to draw it, and the registry needs the SAME
// box to compute `userDraw`'s `bounds` and `clipped` (§5.2). One source keeps the two
// from drifting apart: a `clipped: false` that disagrees with the picture the renderer
// painted is worse than no flag at all.
//
// Cross-references:
//   - ./instances.ts  — the caller that owns batch validation, and the consumer of
//                       `opGeometry` / `normalizeCanvasColor` / `isValidPathData`
//   - ./render.ts     — the renderer seam; the Playwright default hands this string to
//                       the browser engine as `source: { mode: 'html' }`
//   - ../types        — `CanvasScene` / `CanvasOp` and its six members

import { HarnessError } from '../../util';
import type { CanvasOp, CanvasOpType, CanvasRegion, CanvasScene, CanvasTextAnchor, CanvasFontFamily, CanvasFontWeight } from '../../types';

// ---------------------------------------------------------------------------
// The bounds of the projection's own grammars
// ---------------------------------------------------------------------------

// The SVG namespace is emitted on every document: the renderer puts this string in an
// HTML page, and an `<svg>` without `xmlns` is only forgiving because a parser
// intervenes — a document saved from the string must be a standalone SVG.
export const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';

// Path `d` and `text` lengths (§5.2's schema bounds). They are enforced HERE as well
// as in the registry, so a hand-built scene cannot project into a megabyte of markup.
export const MAX_PATH_DATA_CHARS = 8_192;
export const MAX_TEXT_CHARS = 4_096;

// A `polygon` needs at least three points to be a polygon, and the op schema's
// 4096-point ceiling is what keeps one op's `points` string bounded.
export const MIN_POLYGON_POINTS = 3;
export const MAX_POLYGON_POINTS = 4_096;

// The named colors (§5.2). Ten entries, deliberately small: a color field that
// accepted an arbitrary CSS keyword would also accept `url(...)` and `var(...)` with
// one more character of laxity, and those are the two that reach into a document.
export const CANVAS_NAMED_COLORS: readonly string[] = [
    'black',
    'white',
    'red',
    'green',
    'blue',
    'yellow',
    'orange',
    'purple',
    'gray',
    'grey'
];

// The three hex spellings a color field accepts, matched AFTER normalization (lowercase
// and trimmed), so `#ABC` and `#abc` are the same color and one pin covers both.
const HEX_SHORT = /^#[0-9a-f]{3}$/;
const HEX_LONG = /^#[0-9a-f]{6}$/;
const HEX_ALPHA = /^#[0-9a-f]{8}$/;

// The scene's background, as the registry stores it (§5.1 normalizes on `start`):
// lowercase `#rrggbb` or the literal `transparent`. A `#rrggbbaa` or a keyword is
// refused here because the background is the one field whose canonical spelling the
// tool contract fixes.
const BACKGROUND = /^(#[0-9a-f]{6}|transparent)$/;

// The conservative path grammar (§5.2), as a SET of allowed single characters rather
// than one regex: the sentence that refuses has to name the charset, and keeping the
// charset in one readable place is what makes the sentence and the check agree.
const PATH_COMMANDS = 'MmLlHhVvCcSsQqTtAaZz';
const PATH_SEPARATORS = ', \t\r\n';
const PATH_NUMBER_CHARS = '0123456789.-+eE';

// The generic families and the two text enums, as DATA, so the projection cannot
// invent a fourth spelling that the registry would refuse (and vice versa).
const FONT_FAMILIES: readonly CanvasFontFamily[] = ['sans-serif', 'serif', 'monospace'];
const TEXT_ANCHORS: readonly CanvasTextAnchor[] = ['start', 'middle', 'end'];
const FONT_WEIGHTS: readonly CanvasFontWeight[] = ['normal', 'bold'];

// The op vocabulary, as DATA, in the order both refusal sentences quote it. Exported
// because ./instances.ts refuses an unknown `ops[i].type` with the SAME list, and a
// second copy of the vocabulary is how a projection and a validator start disagreeing
// about what a canvas can draw.
export const CANVAS_OP_TYPES: readonly CanvasOpType[] = ['line', 'rect', 'ellipse', 'polygon', 'path', 'text'];

// ---------------------------------------------------------------------------
// The shared vocabulary checks (the registry imports these, so ONE rule governs
// both doors)
// ---------------------------------------------------------------------------

// The one throw site. The explicit `never` type ANNOTATION on the variable is load-
// bearing: TypeScript only prunes a branch for a never-returning arrow when the
// variable carrying it is annotated (the same reason `../browser/index.ts` returns
// instead of throwing for its `fail`), and every guard below relies on the pruning to
// narrow a `string | undefined` color or an `unknown` number.
const fail: (message: string) => never = (message) => {
    throw new HarnessError(message);
};

// How a value is quoted back in a refusal. `JSON.stringify` keeps a string's quotes
// (so an empty color reads as `""`, not nothing) and answers `null`/`true` legibly.
// A NON-FINITE number is spelled out before JSON gets it: `JSON.stringify(NaN)` is the
// string `"null"`, and "the coordinate is null" points a reader at the wrong mistake.
// A symbol or a bigint, which `JSON.stringify` THROWS on, degrade to `String(...)`,
// because a refusal that throws is a refusal nobody reads.
const quoted = (value: unknown): string => {
    if (typeof value === 'number' && !Number.isFinite(value)) return String(value);

    try {
        const json = JSON.stringify(value);
        return json === undefined ? String(value) : json;
    } catch {
        return String(value);
    }
};

// XML text/attribute escaping. `&` FIRST: escaping it last would re-escape the `&lt;`
// the previous passes produced and turn `<` into `&amp;lt;`.
//
// All five characters go, including inside an element's TEXT: `&` and `<` are required
// there, and `"`/`'` are escaped as well so a caller may reuse this helper for an
// attribute value without a second rule (and so a future change in how text is emitted
// cannot make an apostrophe significant).
export const escapeXml = (text: string): string =>
    text
        .replace(/&/gu, '&amp;')
        .replace(/</gu, '&lt;')
        .replace(/>/gu, '&gt;')
        .replace(/"/gu, '&quot;')
        .replace(/'/gu, '&apos;');

// One color, canonicalized: lowercase and trimmed, exactly as the projection emits it.
// Returns `undefined` when the value is NOT a canvas color — the caller owns the
// sentence, because the registry's refusal must name `ops[i].stroke` while the
// projection's must name the scene index, and only the caller knows which index it is.
//
// What is accepted (§5.2): `none`, `transparent`, `#rgb`, `#rrggbb`, `#rrggbbaa`, and
// the ten named colors. What that deliberately excludes: every CSS functional form
// (`rgb(...)`, `url(...)`, `var(...)`), every length, and every keyword outside the
// list — the color field stays a color, never a stylesheet.
//
// Note the SHORT hex is kept short (`#abc` projects as `#abc`): §5.1 expands `#rgb`
// only for the background, whose canonical spelling the tool contract fixes.
export const normalizeCanvasColor = (value: unknown): string | undefined => {
    if (typeof value !== 'string') return undefined;

    const text = value.trim().toLowerCase();

    // 64 is the schema's `maxLength` for a color field; a longer string is not a color
    // no matter what it contains, and bounding it here bounds the projected document.
    if (text.length === 0 || text.length > 64) return undefined;

    if (text === 'none' || text === 'transparent') return text;

    if (HEX_SHORT.test(text) || HEX_LONG.test(text) || HEX_ALPHA.test(text)) return text;

    return CANVAS_NAMED_COLORS.indexOf(text) === -1 ? undefined : text;
};

export const isCanvasColor = (value: unknown): value is string =>
    normalizeCanvasColor(value) !== undefined;

// The path `d` charset (§5.2): commands, digits, the number characters, commas and
// whitespace. This is a CHARSET check, not a path parser — the shape of a path is
// Chromium's question, and the injection answer is ours: `url(#g)`, `javascript:`,
// `"`, `<` and `>` all fail here because no character they need is in the charset.
export const isValidPathData = (value: unknown): value is string => {
    if (typeof value !== 'string') return false;

    if (value.length === 0 || value.length > MAX_PATH_DATA_CHARS) return false;

    for (const glyph of value) {
        if (PATH_COMMANDS.indexOf(glyph) !== -1) continue;
        if (PATH_NUMBER_CHARS.indexOf(glyph) !== -1) continue;
        if (PATH_SEPARATORS.indexOf(glyph) !== -1) continue;

        return false;
    }

    return true;
};

// The sentence that names the path charset. Exported so the registry's refusal and the
// projection's refusal cannot drift apart while they name the same grammar.
export const PATH_DATA_RULE =
    'only M m L l H h V v C c S s Q q T t A a Z z, digits, ".", "-", "+", "e", "E", commas and spaces are allowed';

// The same shape for colors, in prose.
export const CANVAS_COLOR_RULE =
    'use "#rgb", "#rrggbb", "#rrggbbaa", "none", "transparent", or one of ' +
    `${CANVAS_NAMED_COLORS.join(', ')}`;

// ---------------------------------------------------------------------------
// Numbers
// ---------------------------------------------------------------------------

// A number the projection may emit. The registry bounds every coordinate to
// [-1e6, 1e6] and every length to [0, 1e6] before a batch is applied, so the finite
// check here is the SECOND door: it turns a hand-written scene with `NaN` into one
// readable sentence instead of an SVG document full of `NaN` that Chromium renders as
// nothing at all (and that a test could not tell apart from a correct empty picture).
const number = (value: unknown, label: string): number => {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        fail(`canvas scene ${label} is ${quoted(value)}, which is not a finite number; the scene must be validated before it is projected.`);
    }

    return value;
};

// `String(number)` is the SVG spelling — `10` stays `10` and `10.5` stays `10.5`,
// which is what lets the tests pin exact documents. `-0` is folded to `0`, because an
// attribute of `-0` is legal SVG that no reader asked for.
const format = (value: number): string => (Object.is(value, -0) ? '0' : String(value));

// Rounding for the MODEL-FACING geometry (never for the projected attributes): the
// estimates below are float arithmetic, and a tool result reading
// `width: 19.200000000000003` is the same number the model cannot use, wearing a
// costume.
const round3 = (value: number): number => Math.round(value * 1000) / 1000;

// One attribute, with its value escaped on the way out. A validated color or path
// cannot contain `"` in the first place, so the escape is the belt behind the grammar.
const attribute = (name: string, value: string | number): string =>
    `${name}="${escapeXml(typeof value === 'number' ? format(number(value, name)) : value)}"`;

const attributes = (pairs: readonly (readonly [string, string | number])[]): string =>
    pairs.map(([name, value]) => attribute(name, value)).join(' ');

// ---------------------------------------------------------------------------
// Paint resolution (the defaults of §5.2's table, in one place)
// ---------------------------------------------------------------------------

// Resolved paint for one op. `fill`/`stroke` are `undefined` when the resolved value
// is `none`, because §7.2 says the projection OMITS the attribute rather than emitting
// `fill="none"` — and `strokeWidth` is only ever present with a stroke, so the model is
// never shown a stroke width it did not ask for.
type Paint = {
    fill?: string;
    stroke?: string;
    strokeWidth?: number;
    opacity: number;
};

// A paint field: the color, or the default, or `none`.
const paintValue = (value: unknown, label: string, fallback: string): string | undefined => {
    if (value === undefined) return resolveNone(fallback, label);

    const color = normalizeCanvasColor(value);

    if (color === undefined) fail(`${label} is ${quoted(value)}, which is not a canvas color; ${CANVAS_COLOR_RULE}.`);

    return resolveNone(color, label);
};

// `none` becomes `undefined` (omit the attribute); everything else is a color.
const resolveNone = (value: string, label: string): string | undefined => {
    if (value === 'none') return undefined;

    if (normalizeCanvasColor(value) === undefined) fail(`${label} is ${quoted(value)}, which is not a canvas color; ${CANVAS_COLOR_RULE}.`);

    return value;
};

// A stroke width, legal only when a stroke exists.
const paintWidth = (value: unknown, label: string, stroke: string | undefined, fallback: number): number | undefined => {
    if (stroke === undefined) return undefined;

    if (value === undefined) return fallback;

    return number(value, label);
};

// `opacity` is the one field every emitted element carries: the default is 1 and
// §7.2's element list names it on all six shapes.
const paintOpacity = (value: unknown, label: string): number =>
    value === undefined ? 1 : number(value, label);

const resolvePaint = (op: CanvasOp, label: (field: string) => string): Paint => {
    switch (op.type) {
        // A line has no fill: it IS a stroke, and its default color is black so a
        // model that only gives coordinates still gets a visible line.
        case 'line': {
            const stroke = paintValue(op.stroke, label('stroke'), '#000000');

            return {
                stroke,
                strokeWidth: paintWidth(op.strokeWidth, label('strokeWidth'), stroke, 1),
                opacity: paintOpacity(op.opacity, label('opacity'))
            };
        }

        // A filled shape, no outline until the model asks for one (§5.2).
        case 'rect':
        case 'ellipse':
        case 'polygon': {
            const stroke = paintValue(op.stroke, label('stroke'), 'none');

            return {
                fill: paintValue(op.fill, label('fill'), '#000000'),
                stroke,
                strokeWidth: paintWidth(op.strokeWidth, label('strokeWidth'), stroke, 1),
                opacity: paintOpacity(op.opacity, label('opacity'))
            };
        }

        // The mirror image: a path is the outline tool, so it fills nothing and
        // strokes black by default.
        case 'path': {
            const stroke = paintValue(op.stroke, label('stroke'), '#000000');

            return {
                fill: paintValue(op.fill, label('fill'), 'none'),
                stroke,
                strokeWidth: paintWidth(op.strokeWidth, label('strokeWidth'), stroke, 1),
                opacity: paintOpacity(op.opacity, label('opacity'))
            };
        }

        // Text paints a fill only: there is no stroke field on a `text` op, which is
        // why §5.2 gives it no `stroke`/`strokeWidth` at all.
        case 'text':
            return {
                fill: paintValue(op.fill, label('fill'), '#000000'),
                opacity: paintOpacity(op.opacity, label('opacity'))
            };

        // Unreachable for a scene the registry produced (it refuses an unknown `type`
        // before the batch is applied), and the honest answer for a hand-written scene:
        // without this branch TypeScript believes the switch is exhaustive, the function
        // quietly returns `undefined`, and the reader gets a `TypeError` about `fill`
        // instead of the sentence naming the op type.
        default:
            return fail(
                `${label('type')} is ${quoted((op as { type?: unknown }).type)}; the canvas ops are ${CANVAS_OP_TYPES.join(', ')}.`
            );
    }
};

// The paint attributes, in the fixed order §7.2's element list uses: fill, stroke,
// stroke-width, opacity.
const paintAttributes = (paint: Paint): (readonly [string, string | number])[] => {
    const pairs: (readonly [string, string | number])[] = [];

    if (paint.fill !== undefined) pairs.push(['fill', paint.fill]);
    if (paint.stroke !== undefined) {
        pairs.push(['stroke', paint.stroke]);

        // A stroke width of 1 is what SVG would use anyway, but it is EMITTED: the
        // model asked for a stroke, and an explicit width is the difference between
        // "the renderer chose 1" and "this document says 1".
        pairs.push(['stroke-width', paint.strokeWidth === undefined ? 1 : paint.strokeWidth]);
    }

    pairs.push(['opacity', paint.opacity]);

    return pairs;
};

// ---------------------------------------------------------------------------
// One element per op
// ---------------------------------------------------------------------------

// A required coordinate of one op. `number`'s failure names the field path, which is
// how a projection failure on a hand-built scene still points at the value.
const coord = (value: unknown, label: string): number => number(value, label);

// A polygon's `points` attribute: `x,y x,y ...`, the compact SVG spelling §7.2 names.
const pointsAttribute = (points: readonly { x: number; y: number }[], label: string): string => {
    if (!Array.isArray(points)) fail(`${label} is ${quoted(points)}, which is not an array of points.`);

    if (points.length < MIN_POLYGON_POINTS) {
        fail(`${label} has ${points.length} points; a polygon needs at least ${MIN_POLYGON_POINTS}.`);
    }

    if (points.length > MAX_POLYGON_POINTS) {
        fail(`${label} has ${points.length} points, over the ${MAX_POLYGON_POINTS} cap.`);
    }

    return points
        .map((point, at) => `${format(coord(point?.x, `${label}[${at}].x`))},${format(coord(point?.y, `${label}[${at}].y`))}`)
        .join(' ');
};

// A `text` op's font fields, each validated against the enum it belongs to (§5.2:
// generic families only, and never a font loaded from a URL).
const textField = <T extends string>(value: unknown, label: string, allowed: readonly T[], fallback: T): T => {
    if (value === undefined) return fallback;

    if (typeof value !== 'string' || allowed.indexOf(value as T) === -1) {
        fail(`${label} is ${quoted(value)}; use one of ${allowed.join(', ')}.`);
    }

    return value as T;
};

// ONE op, one element. Self-closing for the six shapes that have no content, and a
// text element whose ONLY content is the escaped string — never markup, never a
// second element, whatever the model sent.
const elementFor = (op: CanvasOp, index: number): string => {
    const label = (field: string): string => `ops[${index}].${field}`;

    if (op === null || typeof op !== 'object') fail(`ops[${index}] is ${quoted(op)}, which is not an op object.`);

    const paint = resolvePaint(op, label);
    const style = paintAttributes(paint);

    switch (op.type) {
        case 'line':
            return `<line ${attributes([
                ['x1', coord(op.x1, label('x1'))],
                ['y1', coord(op.y1, label('y1'))],
                ['x2', coord(op.x2, label('x2'))],
                ['y2', coord(op.y2, label('y2'))],
                ...style
            ])}/>`;

        case 'rect': {
            // `rx`/`ry` are optional GEOMETRY (unlike the paint fields), so they are
            // emitted only when the op carries them; SVG's own rounded-rect default is
            // a square corner, which is what omitting them means.
            const geometry: (readonly [string, string | number])[] = [
                ['x', coord(op.x, label('x'))],
                ['y', coord(op.y, label('y'))],
                ['width', coord(op.width, label('width'))],
                ['height', coord(op.height, label('height'))]
            ];

            if (op.rx !== undefined) geometry.push(['rx', coord(op.rx, label('rx'))]);
            if (op.ry !== undefined) geometry.push(['ry', coord(op.ry, label('ry'))]);

            return `<rect ${attributes([...geometry, ...style])}/>`;
        }

        case 'ellipse':
            return `<ellipse ${attributes([
                ['cx', coord(op.cx, label('cx'))],
                ['cy', coord(op.cy, label('cy'))],
                ['rx', coord(op.rx, label('rx'))],
                ['ry', coord(op.ry, label('ry'))],
                ...style
            ])}/>`;

        case 'polygon':
            return `<polygon ${attributes([
                ['points', pointsAttribute(op.points, label('points'))],
                ...style
            ])}/>`;

        case 'path': {
            // The grammar check is re-run here (the registry already refused the batch
            // if it failed): the path is the one field whose value becomes an attribute
            // VERBATIM, so this is the last place it can be stopped.
            if (!isValidPathData(op.d)) {
                fail(`ops[${index}].d is ${quoted(op.d)}, which is outside the SVG path grammar; ${PATH_DATA_RULE}.`);
            }

            return `<path ${attributes([['d', op.d], ...style])}/>`;
        }

        case 'text': {
            const size = op.fontSize === undefined ? 16 : coord(op.fontSize, label('fontSize'));

            if (typeof op.text !== 'string' || op.text.length === 0) {
                fail(`${label('text')} is ${quoted(op.text)}; a text op needs at least one character.`);
            }

            if (op.text.length > MAX_TEXT_CHARS) {
                fail(`${label('text')} is ${op.text.length} characters, over the ${MAX_TEXT_CHARS} cap.`);
            }

            // `y` is the TOP of the glyph box in the tool contract, and SVG's `y` is
            // the BASELINE, so the projection moves it down by one em (§5.2). The
            // approximation is Chromium's to refine — the CONTRACT is that "text at
            // 10,20" means the box starts there.
            const baseline = coord(op.y, label('y')) + size;

            const content = escapeXml(op.text);

            return (
                `<text ${attributes([
                    ['x', coord(op.x, label('x'))],
                    ['y', baseline],
                    ['font-size', size],
                    ['font-family', textField(op.fontFamily, label('fontFamily'), FONT_FAMILIES, 'sans-serif')],
                    ['text-anchor', textField(op.anchor, label('anchor'), TEXT_ANCHORS, 'start')],
                    ['font-weight', textField(op.weight, label('weight'), FONT_WEIGHTS, 'normal')],
                    ...style
                ])}>${content}</text>`
            );
        }

        default:
            return fail(
                `ops[${index}].type is ${quoted((op as { type?: unknown }).type)}; the canvas ops are line, rect, ellipse, polygon, path and text.`
            );
    }
};

// ---------------------------------------------------------------------------
// Geometry (the same boxes, for `bounds` and `clipped`)
// ---------------------------------------------------------------------------

// An axis-aligned box in the canvas' own coordinate space.
export type CanvasGeometry = { x: number; y: number; width: number; height: number };

// Corners to a rounded box. Every model-facing geometry figure goes through `round3`
// here, so no caller has to remember to round and no projection pin can show float
// noise.
const box = (xMin: number, yMin: number, xMax: number, yMax: number): CanvasGeometry => ({
    x: round3(xMin),
    y: round3(yMin),
    width: round3(xMax - xMin),
    height: round3(yMax - yMin)
});

// The conventional average advance width of a generic family, in em. Chromium owns the
// real number, and the projection cannot measure text without it, so the geometry the
// model is told about is an ESTIMATE: `0.6em` per character is the usual figure for a
// sans-serif, and the alternative — reporting a point for a word — would make
// `clipped: false` a lie about text near the right edge.
const TEXT_AVG_CHAR_EM = 0.6;

// One op's painted box, UCLIPPED: the registry clips it for `bounds` and reads the
// overhang for `clipped` (§5.2).
//
// Two honest approximations, both stated rather than hidden:
//   - `text` uses the advance estimate above, and the anchor decides where the box
//     sits relative to `x`;
//   - `path` reads the NUMBERS in `d` as x/y pairs, which bounds the curve's control
//     points and is exact for the paired commands (`M`, `L`, `C`, `S`, `Q`, `T`) and
//     may shift for `H`/`V` and arc radii. Bézier math is Chromium's job; a flag whose
//     job is to tell the model "your stroke left the canvas" does not need it.
//
// Stroke width is deliberately NOT folded in. A 1 px default would round every box by
// half a pixel and make `clipped` depend on a field the model did not set; the shape's
// own geometry is the answer the model can act on.
export const opGeometry = (op: CanvasOp): CanvasGeometry => {
    if (op === null || typeof op !== 'object') fail(`canvas geometry needs an op object, got ${quoted(op)}.`);

    switch (op.type) {
        case 'line': {
            const x1 = coord(op.x1, 'line.x1');
            const y1 = coord(op.y1, 'line.y1');
            const x2 = coord(op.x2, 'line.x2');
            const y2 = coord(op.y2, 'line.y2');

            return box(Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2));
        }

        case 'rect': {
            const x = coord(op.x, 'rect.x');
            const y = coord(op.y, 'rect.y');
            const width = coord(op.width, 'rect.width');
            const height = coord(op.height, 'rect.height');

            // A negative width/height still has a box: SVG would clamp it, and the
            // registry reports the same rectangle the projection would show.
            return box(Math.min(x, x + width), Math.min(y, y + height), Math.max(x, x + width), Math.max(y, y + height));
        }

        case 'ellipse': {
            const cx = coord(op.cx, 'ellipse.cx');
            const cy = coord(op.cy, 'ellipse.cy');
            const rx = Math.abs(coord(op.rx, 'ellipse.rx'));
            const ry = Math.abs(coord(op.ry, 'ellipse.ry'));

            return box(cx - rx, cy - ry, cx + rx, cy + ry);
        }

        case 'polygon': {
            if (!Array.isArray(op.points) || op.points.length === 0) {
                fail(`polygon.points is ${quoted(op.points)}, which is not a list of points.`);
            }

            let xMin = Number.POSITIVE_INFINITY;
            let yMin = Number.POSITIVE_INFINITY;
            let xMax = Number.NEGATIVE_INFINITY;
            let yMax = Number.NEGATIVE_INFINITY;

            for (const point of op.points) {
                const x = coord(point?.x, 'polygon.points.x');
                const y = coord(point?.y, 'polygon.points.y');

                if (x < xMin) xMin = x;
                if (y < yMin) yMin = y;
                if (x > xMax) xMax = x;
                if (y > yMax) yMax = y;
            }

            return box(xMin, yMin, xMax, yMax);
        }

        case 'path': {
            if (!isValidPathData(op.d)) fail(`path.d is ${quoted(op.d)}, which is outside the SVG path grammar.`);

            // The numeric tokens only; the commands are skipped. An ODD count means the
            // last token belongs to an `H`/`V`/arc parameter, and it is read as an x
            // (the reading that costs nothing when the path is all paired commands).
            let xMin = Number.POSITIVE_INFINITY;
            let yMin = Number.POSITIVE_INFINITY;
            let xMax = Number.NEGATIVE_INFINITY;
            let yMax = Number.NEGATIVE_INFINITY;
            let at = 0;
            let token = '';

            const push = (value: string): void => {
                const parsed = Number(value);

                if (!Number.isFinite(parsed)) return;

                if (at % 2 === 0) {
                    if (parsed < xMin) xMin = parsed;
                    if (parsed > xMax) xMax = parsed;
                } else {
                    if (parsed < yMin) yMin = parsed;
                    if (parsed > yMax) yMax = parsed;
                }

                at += 1;
            };

            for (const glyph of op.d) {
                if (PATH_NUMBER_CHARS.indexOf(glyph) === -1) {
                    if (token.length > 0) {
                        push(token);
                        token = '';
                    }

                    continue;
                }

                // A number may start with `-`/`+` right after a digit (`M10-5` is a legal
                // path), so a sign that follows a completed number starts a new token.
                // A sign AFTER `e`/`E` does not: `1e-5` is one number, and splitting it
                // would throw the mantissa away as an unparseable token.
                if ((glyph === '-' || glyph === '+') && token.length > 0 && !/[eE]$/.test(token)) {
                    push(token);
                    token = glyph;
                    continue;
                }

                token += glyph;
            }

            if (token.length > 0) push(token);

            // `Z` alone, or a path of only commands, has no numbers at all: the box is
            // the degenerate one at the origin, which the registry reports as `null`.
            if (at === 0) return { x: 0, y: 0, width: 0, height: 0 };

            // A path with ONE number (`M5`) has a y range of nothing: fall back to the x
            // figure for both so the box stays a point rather than an infinite range.
            if (yMin > yMax) {
                yMin = xMin;
                yMax = xMax;
            }

            if (xMin > xMax) {
                xMin = yMin;
                xMax = yMax;
            }

            return box(xMin, yMin, xMax, yMax);
        }

        case 'text': {
            const size = op.fontSize === undefined ? 16 : coord(op.fontSize, 'text.fontSize');
            const x = coord(op.x, 'text.x');
            const y = coord(op.y, 'text.y');

            // Code points, not UTF-16 units: an emoji is one character to the model and
            // should cost one character's width.
            const characters = Array.from(typeof op.text === 'string' ? op.text : '').length;
            const width = size * TEXT_AVG_CHAR_EM * characters;

            // The anchor decides where the estimated box sits around `x` (§5.2's
            // `anchor` field): `start` is the left edge, `middle` centres on x, `end`
            // puts the right edge on x.
            const left = op.anchor === 'middle' ? x - width / 2 : op.anchor === 'end' ? x - width : x;

            return { x: round3(left), y: round3(y), width: round3(width), height: round3(size) };
        }

        default:
            return fail(`canvas geometry does not know the op type ${quoted((op as { type?: unknown }).type)}.`);
    }
};

// ---------------------------------------------------------------------------
// The projection
// ---------------------------------------------------------------------------

export type SceneToSvgOptions = {
    // The crop. Structurally a `ScreenshotTile`, so a caller that already has one
    // hands it over unchanged: `viewBox` becomes the region and the emitted
    // `width`/`height` are the region's, which is what makes a `userView` region a
    // render at its own size rather than a scaled-down whole canvas.
    region?: CanvasRegion;
    // Default true. False drops the background rect entirely, which is how a
    // transparent-background capture differs from a white one without the caller
    // touching the scene.
    background?: boolean;
};

// The scene, as one self-contained SVG document (§7.2).
//
// The document is one line per element with two spaces of indent — cheap to diff in a
// test, cheap to read in a bug report, and irrelevant to a renderer. The attribute
// ORDER is fixed per element type (never insertion order), so a projection pin stays
// green when an unrelated field is added and the failure of a real change reads as one
// line, not as a reshuffle.
//
// Nothing here clips: the emitted `width`/`height` ARE the crop, and Chromium clips
// what falls outside them, which is why the tool contract can CLIP out-of-bounds
// geometry instead of refusing it (§5.2).
export const sceneToSvg = (scene: CanvasScene, options: SceneToSvgOptions = {}): string => {
    if (scene === null || typeof scene !== 'object') fail(`canvas scene is ${quoted(scene)}, which is not a scene object.`);

    if (scene.version !== 1) fail(`canvas scene version ${quoted(scene.version)} is not supported; this projection emits version 1.`);

    const width = number(scene.width, 'scene.width');
    const height = number(scene.height, 'scene.height');

    if (width <= 0 || height <= 0) fail(`canvas scene is ${format(width)} x ${format(height)}; a canvas has positive dimensions.`);

    if (typeof scene.background !== 'string' || !BACKGROUND.test(scene.background)) {
        fail(`canvas scene background is ${quoted(scene.background)}; store "#rrggbb" (lowercase) or "transparent".`);
    }

    if (!Array.isArray(scene.ops)) fail(`canvas scene ops is ${quoted(scene.ops)}, which is not an array.`);

    const region = options.region;

    // The region needs no bounds check HERE: the registry refuses a region that does
    // not fit the canvas before it calls this, and a projection that silently clamped
    // would hide a caller bug behind a correct-looking picture.
    const boxOf = {
        x: region === undefined ? 0 : number(region.x, 'region.x'),
        y: region === undefined ? 0 : number(region.y, 'region.y'),
        width: region === undefined ? width : number(region.width, 'region.width'),
        height: region === undefined ? height : number(region.height, 'region.height')
    };

    if (boxOf.width <= 0 || boxOf.height <= 0) {
        fail(`canvas region is ${format(boxOf.width)} x ${format(boxOf.height)}; a region has positive dimensions.`);
    }

    const lines: string[] = [
        `<svg xmlns="${SVG_NAMESPACE}" width="${format(boxOf.width)}" height="${format(boxOf.height)}" viewBox="${format(boxOf.x)} ${format(boxOf.y)} ${format(boxOf.width)} ${format(boxOf.height)}">`
    ];

    // The background rect covers the VIEWBOX, not the whole canvas: a region capture of
    // a canvas with a background must show that background, and a capture of a
    // transparent canvas must show nothing (a white page would be a lie about the
    // scene the model drew).
    if (options.background !== false && scene.background !== 'transparent') {
        lines.push(
            `  <rect ${attributes([
                ['x', boxOf.x],
                ['y', boxOf.y],
                ['width', boxOf.width],
                ['height', boxOf.height],
                ['fill', scene.background]
            ])}/>`
        );
    }

    // ARRAY ORDER IS Z-ORDER (§7.1): the ops are emitted in scene order and nothing
    // sorts them, so a later op paints over an earlier one exactly as the tool
    // description promises.
    scene.ops.forEach((op, index) => {
        lines.push(`  ${elementFor(op, index)}`);
    });

    lines.push('</svg>');

    return lines.join('\n');
};
