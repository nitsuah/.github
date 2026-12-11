import { test } from 'node:test';
import assert from 'node:assert/strict';
import { finishDraft } from './groom-normalize.mjs';
import { lintBrief } from './groom-lib.mjs';
import { profileTest } from './groom-profile.mjs';

const draft = (allow, testLine, body = '## Goal\nDo the thing.\n') =>
    `---\nrepo: .github\nissue: 1\nmaxLines: 40\ntest: ${testLine}\nallow: ${allow}\n---\n${body}`;

test('drops denied allow entries and CHANGELOG, keeping order', () => {
    const out = finishDraft(draft('imps/x.mjs,.github/workflows/ci.yml,CHANGELOG.md,package-lock.json', 'npm test'), '.github');
    assert.match(out.text, /^allow: imps\/x\.mjs$/m);
    assert.deepEqual(out.dropped, ['.github/workflows/ci.yml', 'CHANGELOG.md', 'package-lock.json']);
});

test('replaces a .github test command with the canonical profile command', () => {
    const bad = 'docker run --rm -v "{wt}:/app" -w /app node:22 sh -c "npm ci && npm test"';
    const out = finishDraft(draft('imps/x.mjs,imps/x.test.mjs', bad), '.github');
    const canonical = profileTest('.github', ['imps/x.mjs', 'imps/x.test.mjs']);
    assert.equal(canonical, 'docker run --rm -v {wt}:/app -w //app node:22 node --test imps/x.test.mjs');
    assert.match(out.text, new RegExp('^test: ' + canonical.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', 'm'));
    assert.equal(out.testReplaced, true);
});

test('leaves the test line unchanged when the repo has no profile', () => {
    const line = 'docker run --rm -v "{wt}:/app" -w /app node:22 sh -c "npm ci && npm test"';
    const src = draft('imps/x.mjs,imps/x.test.mjs', line);
    const out = finishDraft(src, 'fire');
    assert.match(out.text, new RegExp('^test: ' + line.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', 'm'));
    assert.equal(out.testReplaced, false);
});

test('text with no front matter comes back identical', () => {
    const src = 'repo: .github\nallow: .github/workflows/x.yml\n';
    const out = finishDraft(src, '.github');
    assert.equal(out.text, src);
    assert.deepEqual(out.dropped, []);
    assert.equal(out.testReplaced, false);
});

test('body after the closing front matter is unchanged', () => {
    const body = '## Goal\nKeep this.\nallow: not front matter\n';
    const out = finishDraft(draft('imps/x.mjs,.github/workflows/x.yml', 'npm test', body), '.github');
    assert.ok(out.text.endsWith(body));
});

test('a .github draft with a denied allow and a bad test passes lintBrief after finishDraft', () => {
    const bad = 'docker run --rm -v "{wt}:/app" -w /app node:22 sh -c "npm ci && npm test"';
    const src = draft('imps/x.mjs,imps/x.test.mjs,.github/workflows/x.yml', bad);
    assert.equal(lintBrief(src, 180).ok, false);
    const out = finishDraft(src, '.github');
    assert.equal(lintBrief(out.text, 180).ok, true);
});
