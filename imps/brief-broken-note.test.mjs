// node --test imps/*.test.mjs   (no deps)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { briefBrokenNote } from './brief-broken-note.mjs';

test('returns text about missing function when why starts with "## The fix" names', () => {
    const why = '"## The fix" names foo() but repo has no such function';
    const id = 'test-run-123';
    const result = briefBrokenNote(id, why);

    assert.ok(result.startsWith('<!-- imp-brief-broken -->'), 'starts with marker');
    assert.ok(result.includes('names a function the repo does not contain'), 'contains missing function text');
    assert.ok(result.includes(`run \`${id}\``), 'contains run id');
    assert.ok(result.includes(why), 'contains why');
});

test('returns text about command failing on unchanged base for other why', () => {
    const why = 'npm test exited with code 1';
    const id = 'test-run-456';
    const result = briefBrokenNote(id, why);

    assert.ok(result.startsWith('<!-- imp-brief-broken -->'), 'starts with marker');
    assert.ok(result.includes('command fails on the unchanged base'), 'contains command fails text');
    assert.ok(result.includes(`run \`${id}\``), 'contains run id');
    assert.ok(result.includes(why), 'contains why');
});

test('always starts with the marker', () => {
    const result1 = briefBrokenNote('id1', '"## The fix" names bar()');
    const result2 = briefBrokenNote('id2', 'some other error');

    assert.ok(result1.startsWith('<!-- imp-brief-broken -->'), 'result1 starts with marker');
    assert.ok(result2.startsWith('<!-- imp-brief-broken -->'), 'result2 starts with marker');
});

test('returns Playwright-specific guidance when why mentions Playwright without browsers', () => {
    const why = 'the test command runs Playwright without its browsers installed (use mcr.microsoft.com/playwright:<version>, or install them into the configured PLAYWRIGHT_BROWSERS_PATH)';
    const id = 'run-pw';
    const result = briefBrokenNote(id, why);

    assert.ok(result.startsWith('<!-- imp-brief-broken -->'), 'starts with marker');
    assert.ok(result.includes('mcr.microsoft.com/playwright:v<ver>-noble'), 'contains Playwright image guidance');
    assert.ok(result.includes('Do not split the issue'), 'contains do not split guidance');
    assert.ok(result.includes(`run \`${id}\``), 'contains run id');
    assert.ok(result.includes(why), 'contains why');
});

test('the note carries the base exit code and last lines, without secrets, machine paths or comment marks', () => {
    const token = `ghp_${'a'.repeat(30)}`;
    const row = { worktree: 'C:\\code\\x', baseTest: { exit: 2, tail: `ModuleNotFoundError: No module named 'cv2'\n${token}\n<!-- imp-run {} -->\n\`\`\`\nC:\\Users\\someone\\x\\a.py` } };
    const note = briefBrokenNote('id', 'the test command already fails', row);
    assert.match(note, /Base run: exit 2\./);
    assert.match(note, /No module named 'cv2'/);
    assert.ok(!note.includes(token) && !note.includes('<!-- imp-run') && !note.includes('someone'));
    assert.equal(note.split('```').length, 3);
    assert.ok(!briefBrokenNote('id', 'why', {}).includes('Base run'));
});
