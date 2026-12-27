// The fixed tasks of the model trial (model-trial.mjs). Change one and earlier verdicts stop being comparable.
const lines = (...a) => `${a.join('\n')}\n`;
// Built, not written out: kit.test.mjs would read a literal import in these strings as the kit's own.
const use = (names, from) => `import { ${names} } from '${from}';`;
const testFile = (mod, names, body) => lines(use('test', 'node:test'), "import assert from 'node:assert/strict';", use(names, `../src/${mod}.mjs`), ...body);

// A module too long to guess at: 40 look-alike converters (10 lines each), one with a wrong factor.
const UNITS = ['inch', 'foot', 'yard', 'mile', 'furlong', 'chain', 'rod', 'fathom', 'league', 'hand'];
const METRES = [0.0254, 0.3048, 0.9144, 1609.344, 201.168, 20.1168, 5.0292, 1.8288, 4828.032, 0.1016];
const converters = ['', 'Square', 'Cubic', 'Deci'].flatMap((kind, k) => UNITS.map((u, i) => {
    const name = `${kind.toLowerCase()}${kind ? u[0].toUpperCase() + u.slice(1) : u}ToMetric`;
    const factor = k === 0 && u === 'furlong' ? 210.168 : Number((k === 3 ? METRES[i] * 10 : METRES[i] ** (k + 1)).toPrecision(9));
    return lines(`/** Convert a ${kind.toLowerCase() || 'linear'} ${u} value to metric. */`, `export function ${name}(value) {`,
        '    if (!Number.isFinite(value)) {', `        throw new TypeError('${name} needs a finite number');`, '    }',
        `    const factor = ${factor};`, '    const result = value * factor;', '    return Number(result.toPrecision(9));', '}');
})).join('\n');

export const CODING_TASKS = [
    {
        id: 'fix-one-line', allow: ['src/range.mjs'],
        files: {
            'src/range.mjs': lines('/** Sum of the whole numbers from `from` to `to`, both included. */', 'export function sumRange(from, to) {', '    let total = 0;', '    for (let n = from; n < to; n++) total += n;', '    return total;', '}'),
            'test/range.test.mjs': testFile('range', 'sumRange', ["test('includes both ends', () => { assert.equal(sumRange(1, 4), 10); assert.equal(sumRange(5, 5), 5); });"]),
        },
        brief: '`sumRange(1, 4)` returns 6 and should return 10: the last number is left out. Fix it in `src/range.mjs`.',
    },
    {
        id: 'crlf-edit', allow: ['src/config.mjs'], crlf: 'src/config.mjs',
        files: {
            'src/config.mjs': lines('export const DEFAULTS = {', '    retries: 2,', '    timeoutMs: 500,', "    name: 'worker',", '};', '', 'export const withDefaults = (options = {}) => ({ ...DEFAULTS, ...options });').replaceAll('\n', '\r\n'),
            'test/config.test.mjs': testFile('config', 'withDefaults', ["test('default timeout is 5 seconds', () => assert.deepEqual(withDefaults({ retries: 4 }), { retries: 4, timeoutMs: 5000, name: 'worker' }));"]),
        },
        brief: 'The default timeout in `src/config.mjs` must be 5000 ms, not 500. The file uses CRLF line endings; keep them.',
    },
    {
        id: 'two-files', allow: ['src/text.mjs', 'src/post.mjs'],
        files: {
            'src/text.mjs': lines('export const trimAll = (s) => s.trim().replace(/\\s+/g, \' \');'),
            'src/post.mjs': lines(use('trimAll', './text.mjs'), '', 'export const makePost = (title) => ({ title: trimAll(title) });'),
            'test/post.test.mjs': lines(use('test', 'node:test'), "import assert from 'node:assert/strict';", use('slugify', '../src/text.mjs'), use('makePost', '../src/post.mjs'),
                "test('slugify', () => assert.equal(slugify('  Hello,  Big World! '), 'hello-big-world'));", "test('posts carry a slug', () => assert.deepEqual(makePost(' A  b '), { title: 'A b', slug: 'a-b' }));"),
        },
        brief: 'Add an exported `slugify(text)` to `src/text.mjs` (lower case, every run of other characters than a-z and 0-9 becomes one `-`, no `-` at either end), and give `makePost` in `src/post.mjs` a `slug` made with it.',
    },
    {
        id: 'write-test', allow: ['src/clamp.mjs', 'test/clamp.test.mjs'], newTest: 'test/clamp.test.mjs',
        files: { 'src/clamp.mjs': lines('export function clamp(value, min, max) {', '    if (value < min) return max;', '    if (value > max) return max;', '    return value;', '}') },
        hidden: { 'test/oracle.test.mjs': testFile('clamp', 'clamp', ["test('clamp', () => assert.deepEqual([clamp(-5, 0, 9), clamp(12, 0, 9), clamp(4, 0, 9)], [0, 9, 4]));"]) },
        brief: '`clamp(-5, 0, 9)` returns 9 and should return 0. Fix `src/clamp.mjs`, and create the test file `test/clamp.test.mjs` (node:test) that fails without your fix.',
    },
    {
        id: 'long-file', allow: ['src/units.mjs'],
        files: {
            'src/units.mjs': converters,
            'test/units.test.mjs': testFile('units', 'furlongToMetric', ["test('a furlong is 201.168 m', () => assert.equal(furlongToMetric(10), 2011.68));"]),
        },
        brief: 'Converting furlongs to metres gives a wrong result (one furlong is 201.168 m). Fix the linear furlong converter in `src/units.mjs`; change nothing else.',
    },
];

const diff = (file, head, ...body) => [`diff --git a/${file} b/${file}`, `--- a/${file}`, `+++ b/${file}`, head, ...body].join('\n');

/** `bug`: where the planted bug is in the new file, or null for the clean diff, which must draw no finding. */
export const REVIEW_TASKS = [
    {
        id: 'review-bug', bug: { file: 'src/cart.mjs', line: 4 },
        brief: 'Rewrite `total` in `src/cart.mjs` as a plain loop. Same results as before; existing tests cover it.',
        diff: diff('src/cart.mjs', '@@ -1,3 +1,7 @@', ' /** Total price of the cart lines. */', ' export function total(items) {',
            '-    return items.reduce((sum, i) => sum + i.price * i.qty, 0);', '+    let sum = 0;', '+    for (let i = 0; i <= items.length; i++) {', '+        sum += items[i].price * items[i].qty;', '+    }', '+    return sum;', ' }'),
    },
    {
        id: 'review-clean', bug: null,
        brief: 'Name the magic number in `src/age.mjs`. No behaviour change, no new test needed; existing tests cover it.',
        diff: diff('src/age.mjs', '@@ -1,3 +1,4 @@', '+const DAY_MS = 86_400_000;', ' /** Whole days between two timestamps in milliseconds. */', ' export const daysBetween = (from, to) =>',
            '-    Math.floor((to - from) / 86_400_000);', '+    Math.floor((to - from) / DAY_MS);'),
    },
];
