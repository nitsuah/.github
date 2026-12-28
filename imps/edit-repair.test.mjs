import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { repairedText, repairEdit } from './edit-repair.mjs';
import { helpFailedEdits } from './edit-help.mjs';

const FILE = 'function f() {\n    if (a) {\n        return 1;\n    }\n}\n';

test('shifts new_string with old_string when the file is only indented further', () => {
    const done = repairedText(FILE, 'if (a) {\n    return 1;\n}', 'if (a) {\n    for (;;) {\n        log();\n    }\n}');
    assert.equal(done.text, 'function f() {\n    if (a) {\n        for (;;) {\n            log();\n        }\n    }\n}\n');
});

test('with another indent style it places known indents and refuses to guess the rest', () => {
    const tabs = 'f {\n\tif {\n\t\ta = 1;\n\t\tb = 2;\n\t}\n}\n';
    assert.equal(repairedText(tabs, 'a = 1;\nb = 2;', 'a = 1;\nb = 3;').text, tabs.replace('b = 2', 'b = 3'));
    assert.equal(repairedText(tabs, 'a = 1;\nb = 2;', 'a = 1;\n  b = 3;'), null);
});

test('strips pasted line numbers', () => {
    assert.match(repairedText(FILE, '3\t        return 1;', '3\t        return 5;').text, /return 5;/);
});

test('does nothing when the place is ambiguous, absent or unchanged', () => {
    assert.equal(repairedText('  x();\n    x();\n', 'x() ;', 'y();'), null);
    assert.equal(repairedText('  x();\n  x();\n', 'x();\n', 'y();'), null);
    assert.equal(repairedText('a\n  b();\nc\n  b();\n', '      b();', 'z();'), null);
    assert.equal(repairedText(FILE, 'return 9;', 'return 2;'), null);
    assert.equal(repairedText(FILE, 'return 1;', 'return 1;'), null);
});

test('writes the file, keeps CRLF, and stays inside the worktree', () => {
    const wt = mkdtempSync(join(tmpdir(), 'repair-'));
    writeFileSync(join(wt, 'a.txt'), FILE.replaceAll('\n', '\r\n'));
    const args = { file_path: 'a.txt', old_string: 'if (a) {\n return 1;', new_string: 'if (b) {\n return 1;' };
    assert.equal(repairEdit({ ...args, file_path: '../a.txt' }, { cwd: wt, env: {} }), null);
    assert.equal(repairEdit(args, { cwd: wt, env: { IMPS_EDIT_REPAIR: '0' } }), null);
    assert.match(repairEdit(args, { cwd: wt, env: {} }).note, /from line 2/);
    assert.equal(readFileSync(join(wt, 'a.txt'), 'utf8'), FILE.replace('(a)', '(b)').replaceAll('\n', '\r\n'));
    rmSync(wt, { recursive: true, force: true });
});

test('a repaired Edit reaches the model as a successful call with the real text, in every later request', () => {
    const wt = mkdtempSync(join(tmpdir(), 'repair-'));
    writeFileSync(join(wt, 'a.txt'), FILE);
    const body = () => ({ messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: 'a.txt', old_string: '\treturn 1;', new_string: '\treturn 2;' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'String to replace not found in file.' }] },
    ] });
    const seen = new Map();
    for (const request of [body(), body()]) {
        helpFailedEdits(request, { seen, cwd: wt });
        const [use] = request.messages[0].content, [result] = request.messages[1].content;
        assert.equal(use.input.old_string, '        return 1;');
        assert.equal(result.is_error, undefined);
        assert.match(result.content, /has been updated/);
    }
    rmSync(wt, { recursive: true, force: true });
});
