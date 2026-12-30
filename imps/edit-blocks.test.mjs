import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { extractEdits, applyEdits, editBlocksEnabled } from './edit-blocks.mjs';
import { parseReply } from './bugbot-reply.mjs';

const reply = [
    'Fixing the null check.',
    '```',
    'FILE: `src/a.js`',
    '<<<<<<< SEARCH',
    'if (x) {',
    '  run(x);',
    '=======',
    'if (x != null) {',
    '  run(x);',
    '>>>>>>> REPLACE',
    '```',
].join('\n');
const src = { 'src/a.js': 'const x = get();\nif (x) {\n  run(x);\n}\n', 'src/b.js': 'a\na\n' };
const read = (f) => (f in src ? src[f] : null);

test('extractEdits reads FILE + SEARCH/REPLACE, fenced or not', () => {
    const e = extractEdits(reply);
    assert.deepEqual(e, [{ file: 'src/a.js', search: 'if (x) {\n  run(x);', replace: 'if (x != null) {\n  run(x);' }]);
    assert.equal(extractEdits(reply.replace(/```\n?/g, '')).length, 1);
    assert.deepEqual(extractEdits('FILE: src/a.js\n<<<<<<< SEARCH\nx\n=======\ny\n'), []); // unterminated: no guess
    assert.deepEqual(extractEdits(reply + '\n<<<<<<< SEARCH\nx\n=======\ny\n'), []); // a partial batch is rejected whole
    assert.deepEqual(extractEdits(reply + '\n<<<<<<< SEARCH\nx\n'), []);
    // `<<<<<<< REPLACE` as the divider, ended by the marker or by the reply's last fence; never by a fence inside the text.
    const slip = (end) => extractEdits(`\`\`\`\nFILE: a.md\n<<<<<<< SEARCH\nx\n<<<<<<< REPLACE\ny\n${end}`);
    for (const end of ['>>>>>>> REPLACE\n```', '```', '```\n\n']) assert.deepEqual(slip(end), [{ file: 'a.md', search: 'x', replace: 'y' }]);
    assert.deepEqual(slip('```\nmore'), []);
    assert.deepEqual(slip('```\n```\nFILE: b.md\n<<<<<<< SEARCH\nu\n<<<<<<< REPLACE\nv\n```'), [], 'two blocks are never merged into one');
    assert.equal(slip('>>>>>>> REPLACE\nFILE: b.md\n<<<<<<< SEARCH\nu\n<<<<<<< REPLACE\nv\n>>>>>>> REPLACE').length, 2);
    assert.deepEqual(slip(''), []);
    assert.deepEqual(extractEdits('FILE: a.md\n<<<<<<< SEARCH\nx\n=======\ny\n```'), []);
    const bare = '<<<<<<< SEARCH\nx\n=======\ny\n>>>>>>> REPLACE';
    assert.equal(extractEdits(bare, { onlyFile: 'src/a.js' })[0].file, 'src/a.js'); // the one file the findings name
    assert.equal(extractEdits(`FILE: src/b.js\n${bare}`, { onlyFile: 'src/a.js' })[0].file, 'src/b.js');
    assert.equal(extractEdits('FILE: ./src/a.js\n<<<<<<< SEARCH\nx\n=======\ny\n>>>>>>> REPLACE')[0].file, 'src/a.js');
});

test('applyEdits replaces a unique match and reports the new text', () => {
    const r = applyEdits(extractEdits(reply), read, { allowed: new Set(['src/a.js']) });
    assert.equal(r.ok, true);
    assert.equal(r.files['src/a.js'], 'const x = get();\nif (x != null) {\n  run(x);\n}\n');
});

test('applyEdits tolerates trailing whitespace drift only', () => {
    const drift = { 'src/a.js': 'if (x) {   \n  run(x);\t\n}\n' };
    const r = applyEdits(extractEdits(reply), (f) => drift[f] ?? null);
    assert.equal(r.ok, true);
    assert.equal(r.files['src/a.js'], 'if (x != null) {\n  run(x);\n}\n');
    const indent = { 'src/a.js': 'if (x) {\n    run(x);\n}\n' };
    assert.match(applyEdits(extractEdits(reply), (f) => indent[f] ?? null).reason, /matched 0 times/);
});

test('applyEdits refuses ambiguous, missing, out-of-PR and no-op edits, all or nothing', () => {
    const amb = [{ file: 'src/b.js', search: 'a', replace: 'b' }];
    assert.match(applyEdits(amb, read).reason, /matched 2 times/);
    assert.match(applyEdits([{ file: 'nope.js', search: 'a', replace: 'b' }], read).reason, /not found/);
    assert.match(applyEdits(extractEdits(reply), read, { allowed: new Set(['src/b.js']) }).reason, /outside the PR/);
    assert.match(applyEdits([{ file: 'src/a.js', search: 'run(x);', replace: 'run(x);' }], read).reason, /change nothing/);
    assert.match(applyEdits([{ file: 'src/a.js', search: '  ', replace: 'z' }], read).reason, /empty SEARCH/);
    assert.match(applyEdits([], read).reason, /no edit blocks/);
    const two = [...extractEdits(reply), { file: 'src/a.js', search: 'missing', replace: 'z' }];
    const r = applyEdits(two, read);
    assert.equal(r.ok, false); assert.deepEqual(r.files, {});
});

test('a/ b/ prefixes are stripped only when the written path is not in the PR', () => {
    const files = { 'config.json': '{"a":1}\n', 'a/config.json': '{"a":2}\n' };
    const r1 = (f) => files[f] ?? null;
    const e = [{ file: 'a/config.json', search: '"a"', replace: '"b"' }];
    assert.deepEqual(Object.keys(applyEdits(e, r1, { allowed: new Set(['config.json', 'a/config.json']) }).files), ['a/config.json']);
    assert.deepEqual(Object.keys(applyEdits(e, r1, { allowed: new Set(['config.json']) }).files), ['config.json']);
});

test('CRLF files match LF blocks and keep CRLF; a block with no FILE rejects the reply', () => {
    const crlf = { 'src/a.js': 'const x = get();\r\nif (x) {\r\n  run(x);\r\n}\r\n' };
    const r = applyEdits(extractEdits(reply), (f) => crlf[f] ?? null);
    assert.equal(r.ok, true);
    assert.equal(r.files['src/a.js'], 'const x = get();\r\nif (x != null) {\r\n  run(x);\r\n}\r\n');
    assert.deepEqual(extractEdits('<<<<<<< SEARCH\na\n=======\nb\n>>>>>>> REPLACE\n' + reply), []);
});

test('later edits see earlier edits to the same file', () => {
    const r = applyEdits([{ file: 'src/a.js', search: 'get()', replace: 'load()' }, { file: 'src/a.js', search: 'load();', replace: 'load(1);' }], read);
    assert.equal(r.files['src/a.js'].split('\n')[0], 'const x = load(1);');
});

test('kill switch and bugbot wiring', () => {
    assert.equal(editBlocksEnabled({}), true);
    assert.equal(editBlocksEnabled({ IMPS_EDIT_BLOCKS: '0' }), false);
    const bot = readFileSync(new URL('./bugbot-fixrun.mjs', import.meta.url), 'utf8');
    assert.match(bot, /askForFix\(\{ chat, ask, useEdits,/);
    assert.match(bot, /useEdits \? 'BUGBOT-FIX\.md' : 'BUGBOT-FIX-DIFF\.md'/);
    assert.match(bot, /realpathSync\(join\(dir, f\)\)/);
    assert.match(readFileSync(new URL('./BUGBOT-FIX-DIFF.md', import.meta.url), 'utf8'), /unified `diff --git` patch/);
    assert.match(bot, /'apply', '--recount'/);
    assert.match(readFileSync(new URL('./BUGBOT-FIX.md', import.meta.url), 'utf8'), /<<<<<<< SEARCH/);
});

test('whitespace drift in a CRLF file keeps the last line CRLF', () => {
    const text = 'if (x) {   \r\n  run(x);\t\r\n}\r\n';
    const r = applyEdits([{ file: 'a.js', search: 'if (x) {\n  run(x);', replace: 'if (x) {\n  run(y);' }], () => text);
    assert.equal(r.ok, true);
    assert.equal(r.files['a.js'], 'if (x) {\r\n  run(y);\r\n}\r\n');
    const lf = applyEdits([{ file: 'a.js', search: 'a\nb', replace: 'a\nc' }], () => 'a  \nb\t\nz\n');
    assert.equal(lf.files['a.js'], 'a\nc\nz\n');
});

test('a PR file named like an Object key is read, and two paths to one file reject the reply', () => {
    const r = applyEdits([{ file: 'constructor', search: 'x=1', replace: 'x=2' }], () => 'x=1\n', { allowed: new Set(['constructor']) });
    assert.equal(r.ok, true);
    assert.equal(r.files.constructor, 'x=2\n');
    const same = { 'alias.js': '/clone/target.js', 'target.js': '/clone/target.js' };
    const two = applyEdits([
        { file: 'target.js', search: 'a=1', replace: 'a=2' },
        { file: 'alias.js', search: 'b=1', replace: 'b=2' },
    ], () => 'a=1;\nb=1;\n', { allowed: new Set(Object.keys(same)), resolve: (f) => same[f] });
    assert.equal(two.ok, false);
    assert.match(two.reason, /alias\.js and target\.js are the same file/);
    const again = applyEdits([
        { file: 'target.js', search: 'a=1', replace: 'a=2' },
        { file: 'target.js', search: 'b=1', replace: 'b=2' },
    ], () => 'a=1;\nb=1;\n', { allowed: new Set(['target.js']), resolve: (f) => same[f] });
    assert.equal(again.files['target.js'], 'a=2;\nb=2;\n');
});

test('bugbot never parses a truncated auto-fix reply', () => {
    const block = 'FILE: a.js\n<<<<<<< SEARCH\nx\n=======\ny\n>>>>>>> REPLACE';
    for (const end of ['length', 'timeout']) assert.deepEqual(parseReply({ end, finalText: block }, { useEdits: true }), { edits: [], patch: null });
    const src = readFileSync(new URL('./bugbot-fixrun.mjs', import.meta.url), 'utf8');
    assert.match(src, /applyEdits\(edits, read, \{ allowed: new Set\(prPaths\), resolve: inClone \}\)/);
});
