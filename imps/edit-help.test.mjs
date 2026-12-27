import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { editHelp, helpFailedEdits, REMOVED, SHOWN_CHARS } from './edit-help.mjs';
import { startThinkCap } from './think-cap.mjs';

const src = ["import x from 'x';", '', 'export function total(items) {', '    const sum = items.reduce((a, i) => a + i.price, 0);', '    return sum;', '}', '',
    'export function count(items) {', '    return items.length;', '}', ''].join('\n');
const at = (f) => resolve('/w', f);
const fs = (files) => ({ read: (f) => { if (!(f in files)) throw new Error('ENOENT'); return files[f]; } });
const verdict = (old_string, new_string, more = {}, text = src) => editHelp({ file_path: 'a.js', old_string, new_string, ...more }, { cwd: '/w', ...fs({ [at('a.js')]: text }) });

test('identical strings: says whether the text is in the file', () => {
    assert.match(verdict('    return sum;', '    return sum;'), /identical.*is already in a\.js.*run the test command/);
    assert.match(verdict('return nope;', 'return nope;'), /identical.*is not in a\.js.*different change/);
});

test('a missing old_string shows the current lines to copy from', () => {
    const why = verdict('    const sum = items.reduce((acc, item) => acc + item.price, 0);\n    return sum;', 'x');
    assert.match(why, /lines 2-7/);
    assert.ok(why.includes('\n    const sum = items.reduce((a, i) => a + i.price, 0);\n    return sum;\n'), 'exact text, no line numbers in it');
    assert.doesNotMatch(why, /already made/);
    assert.match(verdict('zzz qqq', 'x'), /Nothing in the file resembles it/);
    assert.match(verdict('return total;', '    const sum = items.reduce((a, i) => a + i.price, 0);'), /change is already made/);
    assert.doesNotMatch(verdict('return total;', 'return sum;'), /already made/, 'too short to tell');
});

test('several matches without replace_all list each with a neighbouring line', () => {
    const why = verdict('(items) {', 'y');
    assert.match(why, /matches 2 places/);
    assert.match(why, /line 3; the line before it is:\n\n/);
    assert.match(why, /line 8;/);
    assert.match(verdict('a', 'y', {}, 'a\nb\na\n'), /line 1; the line after it is:\nb/);
});

test('large files stay fast and the reply stays small', () => {
    const big = Array.from({ length: 100_000 }, (_, i) => `const value${i} = compute(${i}); // ${'x'.repeat(i % 7)}`).join('\n');
    const started = Date.now();
    const why = verdict(Array.from({ length: 200 }, (_, i) => `const value${i + 5000} = computed(${i + 5000});`).join('\n'), 'y', {}, big);
    assert.ok(Date.now() - started < 3000);
    assert.ok(why.length < SHOWN_CHARS + 500, String(why.length));
    assert.match(why, /const value50\d\d = compute/);
});

test('nothing to say: odd input, a missing file, a file outside the worktree, one match', () => {
    const files = { [at('a.js')]: src, [resolve('/other/a.js')]: src };
    const help = (args) => editHelp(args, { cwd: '/w', ...fs(files) });
    for (const args of [undefined, {}, { file_path: 'a.js' }, { file_path: 'a.js', old_string: '', new_string: 'y' }]) assert.equal(help(args), '');
    assert.equal(help({ file_path: 'none.js', old_string: 'x', new_string: 'y' }), '');
    assert.equal(help({ file_path: '../other/a.js', old_string: 'x', new_string: 'y' }), '');
    assert.equal(help({ file_path: 'a.js', old_string: '    return sum;', new_string: 'y' }), '');
});

const edit = (id, input) => ({ role: 'assistant', content: [{ type: 'tool_use', id, name: 'Edit', input }] });
const failed = (tool_use_id, content) => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id, is_error: true, content }] });
const MISS = '<tool_use_error>String to replace not found in file.</tool_use_error>';

test('help is added once to a new failure and stays the same later; other results are left alone', () => {
    const files = { [at('a.js')]: src }, seen = new Map(), opts = { seen, cwd: '/w', ...fs(files) };
    const input = { file_path: 'a.js', old_string: '    return total;', new_string: '    return 1;' };
    const first = { messages: [edit('1', input), failed('1', MISS), { role: 'system', content: 'USD budget: $0.03/$1' }] };
    assert.equal(helpFailedEdits(first, opts), 1, 'also with the budget note the CLI adds after a result');
    const said = first.messages[1].content[0].content;
    assert.ok(said.startsWith(MISS) && said.includes('    return sum;'));
    files[at('a.js')] = 'changed';
    const later = { messages: [edit('1', input), failed('1', [{ type: 'text', text: MISS }]), edit('2', input), failed('2', 'File has not been read yet')] };
    assert.equal(helpFailedEdits(later, opts), 0);
    assert.equal(later.messages[1].content[0].content, said);
    assert.equal(later.messages[3].content[0].content, 'File has not been read yet');
    const old = { messages: [edit('9', input), failed('9', MISS), edit('10', input), failed('10', 'other')] };
    assert.equal(helpFailedEdits(old, { ...opts, seen: new Map() }), 0, 'an old failure is not judged by the file of today');
    assert.equal(helpFailedEdits(null, opts), 0);
});

test('a wrong old_string is taken out of the history, in this and every later request; an ambiguous one stays', () => {
    const seen = new Map(), opts = { seen, cwd: '/w', ...fs({ [at('a.js')]: src }) };
    const input = { file_path: 'a.js', old_string: 'return totals;', new_string: 'return 2;' };
    const echo = '<tool_use_error>String to replace not found in file.\nString: return totals;</tool_use_error>';
    for (const added of [1, 0]) {
        const body = { messages: [edit('1', { ...input }), failed('1', echo)] };
        assert.equal(helpFailedEdits(body, opts), added);
        assert.deepEqual(body.messages[0].content[0].input, { file_path: 'a.js', old_string: REMOVED, new_string: REMOVED });
        assert.doesNotMatch(body.messages[1].content[0].content, /return totals|return 2/);
        assert.match(body.messages[1].content[0].content, /not found in file\.<\/tool_use_error>\n/);
    }
    const two = { messages: [edit('2', { file_path: 'a.js', old_string: '(items) {', new_string: 'y' }), failed('2', 'Found 2 matches of the string to replace')] };
    helpFailedEdits(two, opts);
    assert.equal(two.messages[0].content[0].input.old_string, '(items) {');
});

test('through the proxy: the model gets the help, and requests without a failed Edit are forwarded byte for byte', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'edit-help-')), got = [];
    const up = createServer(async (req, res) => { let b = ''; for await (const c of req) b += c; got.push(b); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); });
    await new Promise((ok) => { up.listen(0, '127.0.0.1', ok); });
    writeFileSync(join(dir, 'a.js'), src);
    const upstream = `http://127.0.0.1:${up.address().port}`;
    const cap = await startThinkCap({ upstream, cwd: dir, editHelp: true }), off = await startThinkCap({ upstream, cwd: dir, editHelp: false });
    try {
        const send = (url, body) => fetch(`${url}/v1/messages`, { method: 'POST', body });
        const plain = '{ "messages": [ {"role":"user","content":"hi"} ] }';
        const miss = JSON.stringify({ messages: [edit('1', { file_path: join(dir, 'a.js'), old_string: 'return total;', new_string: 'x' }), failed('1', MISS)] });
        await send(cap.url, plain); await send(cap.url, miss); await send(off.url, miss);
        assert.equal(got[0], plain);
        assert.match(JSON.parse(got[1]).messages[1].content[0].content, /current file\n[\s\S]*return sum;/);
        assert.equal(got[2], miss, 'the switch turns it off');
        assert.deepEqual([cap.stats.editHelp, off.stats.editHelp], [1, undefined]);
    } finally { await cap.close(); await off.close(); await new Promise((ok) => { up.close(ok); }); rmSync(dir, { recursive: true, force: true }); }
});
