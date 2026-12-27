import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { editVerdict, SHOWN_CHARS } from './edit-guard.mjs';

const src = ["import x from 'x';", '', 'export function total(items) {', '    const sum = items.reduce((a, i) => a + i.price, 0);', '    return sum;', '}', '',
    'export function count(items) {', '    return items.length;', '}', ''].join('\n');
const at = (f) => resolve('/w', f);
const fs = (files) => ({ read: (f) => { if (!(f in files)) throw new Error('ENOENT'); return files[f]; } });
const call = (old_string, new_string, more = {}) => ({ tool_name: 'Edit', cwd: '/w', tool_input: { file_path: 'a.js', old_string, new_string, ...more } });
const verdict = (old, fresh, more, text = src) => editVerdict(call(old, fresh, more), fs({ [at('a.js')]: text }));

test('identical strings are refused, saying whether the text is in the file', () => {
    assert.match(verdict('    return sum;', '    return sum;'), /identical.*is already in a\.js.*run the test command/);
    assert.match(verdict('return nope;', 'return nope;'), /identical.*is not in a\.js.*different change/);
});

test('a missing old_string shows the current lines to copy from', () => {
    const why = verdict('    const sum = items.reduce((acc, item) => acc + item.price, 0);\n    return sum;', 'x');
    assert.match(why, /old_string is not in a\.js/);
    assert.match(why, /lines 2-7/);
    assert.ok(why.includes('\n    const sum = items.reduce((a, i) => a + i.price, 0);\n    return sum;\n'), 'exact text, no line numbers in it');
    assert.doesNotMatch(why, /already made/);
    assert.match(verdict('zzz qqq', 'x'), /Nothing in the file resembles it/);
    assert.match(verdict('return total;', '    const sum = items.reduce((a, i) => a + i.price, 0);'), /change is already made/);
    assert.doesNotMatch(verdict('return total;', 'return sum;'), /already made/, 'too short to tell');
});

test('what the Edit tool accepts goes through', () => {
    const crlf = src.replaceAll('\n', '\r\n');
    assert.equal(verdict('    return sum;\n}', 'y', {}, crlf), '', 'LF old_string, CRLF file');
    assert.equal(verdict('    return sum;\r\n}', 'y'), '', 'CRLF old_string, LF file');
    assert.equal(verdict("say('it')", 'y', {}, 'say(‘it’)\n'), '', 'curly quotes in the file');
    assert.equal(verdict('say(“it”)', 'y', {}, 'say("it")\n'), '', 'curly quotes in old_string');
    assert.equal(verdict('a = 1;\nb', 'y', {}, 'a = 1;  \nb\n'), '', 'trailing blanks');
    assert.equal(verdict('“x”', 'y', {}, '\\u201cx\\u201d\n'), '', 'escapes');
    assert.equal(verdict('<fnr>', 'y'), '', 'escaped tag');
    assert.equal(verdict('return', 'give', { replace_all: true }), '');
    assert.equal(verdict('return', 'give', { replace_all: 'true' }), '');
    assert.equal(verdict('    return sum;', 'y'), '', 'one match');
});

test('several matches without replace_all list each with a neighbouring line', () => {
    const why = verdict('(items) {', 'y');
    assert.match(why, /matches 2 places/);
    assert.match(why, /line 3; the line before it is:\n\n/);
    assert.match(why, /line 8;/);
    assert.match(verdict('a', 'y', {}, 'a\nb\na\n'), /line 1; the line after it is:\nb/);
});

test('new files, empty old_string, unread files, other tools and odd input are allowed', () => {
    const files = { [at('a.js')]: src };
    assert.equal(editVerdict(call('x', 'y'), fs({})), '');
    assert.equal(verdict('', 'y'), '');
    assert.equal(editVerdict({ ...call('x', 'y'), tool_name: 'Write' }, fs(files)), '');
    for (const odd of [{}, undefined, null, { tool_name: 'Edit' }, call(1, 2)]) assert.equal(editVerdict(odd, fs(files)), '');
    const log = (name, file_path) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name, input: { file_path } }] } });
    const seen = (text) => editVerdict({ ...call('nope', 'y'), transcript_path: '/t' }, fs({ ...files, '/t': text }));
    assert.equal(seen(log('Edit', at('a.js'))), '', 'never read');
    assert.match(seen(log('Read', at('a.js'))), /not in a\.js/);
    assert.match(seen(log('Write', 'a.js')), /not in a\.js/);
    assert.match(seen(''), /not in a\.js/, 'an empty transcript tells nothing');
});

test('large files stay fast and the reply stays small', () => {
    const big = Array.from({ length: 100_000 }, (_, i) => `const value${i} = compute(${i}); // ${'x'.repeat(i % 7)}`).join('\n');
    const started = Date.now();
    const why = verdict(Array.from({ length: 200 }, (_, i) => `const value${i + 5000} = computed(${i + 5000});`).join('\n'), 'y', {}, big);
    assert.ok(Date.now() - started < 3000);
    assert.ok(why.length < SHOWN_CHARS + 500, String(why.length));
    assert.match(why, /const value50\d\d = compute/);
});

test('run as a hook: refuses a miss in a file on disk, allows a hit and junk', () => {
    const dir = mkdtempSync(join(tmpdir(), 'edit guard-'));
    const hook = (input) => spawnSync(process.execPath, [fileURLToPath(new URL('./edit-guard.mjs', import.meta.url))], { input, encoding: 'utf8' });
    const edit = (old_string) => JSON.stringify({ tool_name: 'Edit', cwd: dir, tool_input: { file_path: join(dir, 'a.js'), old_string, new_string: 'y' } });
    try {
        writeFileSync(join(dir, 'a.js'), src.replaceAll('\n', '\r\n'));
        assert.equal(hook(edit('    return sum;\n}')).stdout, '');
        const out = JSON.parse(hook(edit('    return total;\n}')).stdout).hookSpecificOutput;
        assert.equal(out.permissionDecision, 'deny');
        assert.match(out.permissionDecisionReason, /    return sum;\n\}/);
        const junk = hook('not json');
        assert.deepEqual([junk.status, junk.stdout], [0, '']);
    } finally { rmSync(dir, { recursive: true, force: true }); }
});
