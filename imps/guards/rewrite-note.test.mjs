import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { rewriteNote, rewriteNoteHook } from './rewrite-note.mjs';

const file = (n) => Array.from({ length: n }, (_, i) => `line ${i}`).join('\n');
const patch = (n) => [{ lines: [' context', ...Array.from({ length: n }, (_, i) => `-old ${i}`), ...Array.from({ length: n }, (_, i) => `+new ${i}`)] }];
const write = (content, response) => ({ tool_name: 'Write', tool_input: { file_path: 'C:/w/src/a.js', content }, tool_response: { type: 'update', structuredPatch: [], originalFile: 'before', ...response } });

test('a rewrite that changed nothing is named as such', () => {
    assert.match(rewriteNote(write(file(5), { originalFile: file(5) })), /changed nothing: a\.js already had this content/);
    assert.match(rewriteNote(write('a\nb', { originalFile: 'a\r\nb\r\n', structuredPatch: patch(1) })), /changed nothing/, 'only line endings and the last newline differ');
    assert.equal(rewriteNote(write('a\nb', { originalFile: 'a\nc', structuredPatch: patch(1) })), '');
    assert.equal(rewriteNote(write('a', { originalFile: undefined })), '', 'not known');
});

test('a small change to a big file points to Edit', () => {
    assert.match(rewriteNote(write(file(600), { structuredPatch: patch(14) })), /all 600 lines of a\.js to change 14\..*use Edit/);
    assert.equal(rewriteNote(write(file(600), { structuredPatch: patch(300) })), '', 'a real rewrite');
    assert.equal(rewriteNote(write(file(30), { structuredPatch: patch(1) })), '', 'a short file costs little');
});

test('new files, other tools and odd input say nothing', () => {
    assert.equal(rewriteNote(write(file(600), { type: 'create' })), '');
    assert.equal(rewriteNote({ ...write(file(5), { originalFile: file(5) }), tool_name: 'Edit' }), '');
    for (const odd of [undefined, {}, { tool_name: 'Write' }, { tool_name: 'Write', tool_response: 'ok' }]) assert.equal(rewriteNote(odd), '');
});

test('run as a hook: the note is added context, junk is ignored, and the switch removes it', () => {
    const run = (input) => spawnSync(process.execPath, [fileURLToPath(new URL('./rewrite-note.mjs', import.meta.url))], { input, encoding: 'utf8' });
    const out = JSON.parse(run(JSON.stringify(write(file(5), { originalFile: file(5) }))).stdout).hookSpecificOutput;
    assert.equal(out.hookEventName, 'PostToolUse');
    assert.match(out.additionalContext, /changed nothing/);
    assert.deepEqual([run('not json').status, run('not json').stdout], [0, '']);
    assert.match(rewriteNoteHook({}).hooks[0].command, /rewrite-note\.mjs"$/);
    assert.equal(rewriteNoteHook({ IMPS_REWRITE_NOTE: '0' }), null);
});
