import test from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { riskHunks, riskPrompt, parseRiskReview, riskDecision, HUNK_CAP } from './bugbot-risk.mjs';

const HEAD = 'c'.repeat(40);
const WF = '.github/workflows/x.yml';
const section = (path, body = '+x') => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n${body}\n`;
const items = (n, answer = 'NO') => Array.from({ length: n }, (_, i) => ({ answer, line: `${i + 1}. ${answer} - \`x\`` }));
const CLEAN = { findings: [], files: [WF] };
const PASS = { verdict: 'pass', items: items(8) };

test('riskHunks keeps the listed sections with headers and drops the rest', () => {
    const { text, truncated } = riskHunks(section('src/a.js') + section(WF, '+on: push') + section('src/b.js'), [WF]);
    assert.ok(text.startsWith(`diff --git a/${WF} b/${WF}`));
    assert.ok(text.includes('+on: push') && !text.includes('src/a.js') && !text.includes('src/b.js'));
    assert.equal(truncated, false);
});

test('riskHunks caps the text and says so', () => {
    const big = riskHunks(section(WF, `+${'a'.repeat(HUNK_CAP)}`), [WF]);
    assert.equal(big.text.length, HUNK_CAP);
    assert.equal(big.truncated, true);
    assert.deepEqual(riskHunks('', [WF]), { text: '', truncated: false });
});

test('parseRiskReview reads the last verdict line', () => {
    assert.equal(parseRiskReview('1. NO - `a`\nVERDICT: pass\n').verdict, 'pass');
    assert.equal(parseRiskReview('VERDICT: pass\nreconsidering\nVERDICT: fail').verdict, 'fail');
    assert.equal(parseRiskReview('verdict: PASS  ').verdict, 'pass');
    assert.equal(parseRiskReview('1. NO - `a`\nall fine').verdict, null);
    assert.equal(parseRiskReview('the VERDICT: pass is implied').verdict, null);
});

test('parseRiskReview collects only bulleted or numbered answer lines', () => {
    const { items: got } = parseRiskReview('Summary: NO problems\n1. YES - `x`\n2) N/A - nothing\n- NO - `y`\n3. maybe\nVERDICT: fail');
    assert.deepEqual(got.map((i) => i.answer), ['YES', 'N/A', 'NO']);
});

test('riskDecision is ok for a clean scan, a pass and a full checklist, and carries the head', () => {
    assert.deepEqual(riskDecision({ scan: CLEAN, review: PASS, truncated: false, headSha: HEAD }).ok, true);
    assert.equal(riskDecision({ scan: CLEAN, review: PASS, headSha: HEAD }).sha, HEAD);
});

test('riskDecision names the first failing condition', () => {
    const bad = (over) => riskDecision({ scan: CLEAN, review: PASS, truncated: false, headSha: HEAD, ...over });
    const found = { files: [WF], findings: [{ path: WF, line: 3, rule: 'write-permission', text: 'contents: write' }] };
    assert.equal(bad({ scan: found }).ok, false);
    assert.match(bad({ scan: found }).reason, /^rule scan: write-permission in \.github\/workflows\/x\.yml/);
    assert.equal(bad({ review: { verdict: 'fail', items: items(8) } }).reason, 'model verdict fail');
    assert.equal(bad({ review: { verdict: null, items: items(8) } }).reason, 'no verdict');
    assert.equal(bad({ truncated: true }).reason, 'diff truncated');
    assert.equal(bad({ review: { verdict: 'pass', items: items(3) } }).reason, 'checklist incomplete');
    assert.equal(bad({ review: undefined }).ok, false);
    assert.equal(bad({ scan: undefined }).ok, false);
});

test('riskDecision refuses a pass that still answers YES', () => {
    const review = { verdict: 'pass', items: [...items(7), { answer: 'YES', line: '8. YES - `contents: write`' }] };
    const d = riskDecision({ scan: CLEAN, review, headSha: HEAD });
    assert.equal(d.ok, false);
    assert.match(d.reason, /^checklist answered YES: 8\. YES/);
});

test('riskPrompt carries the checklist, the PR, the head, every finding and the hunks', () => {
    const scan = { files: [WF], findings: [{ path: WF, line: 3, rule: 'write-permission', text: 'contents: write' }, { path: WF, line: 9, rule: 'unpinned-action', text: 'uses: a/b@v1' }] };
    const p = riskPrompt({ slug: 'nitsuah/.github', number: 7, title: 'a\nb', headSha: HEAD, hunks: { text: '+on: push' }, scan });
    assert.ok(p.includes(readFileSync(new URL('./BUGBOT-RISK.md', import.meta.url), 'utf8').trim()));
    for (const s of [HEAD, 'nitsuah/.github#7: a b', 'write-permission in .github/workflows/x.yml:3', 'unpinned-action', '```diff\n+on: push\n```']) assert.ok(p.includes(s), s);
    assert.ok(riskPrompt({ slug: 's', number: 1, title: 't', headSha: HEAD, hunks: '', scan: CLEAN }).includes('## Rule-scan findings\n\nnone'));
});

test('riskPrompt fences past a backtick run inside the diff', () => {
    const p = riskPrompt({ slug: 's', number: 1, title: 't', headSha: HEAD, hunks: '+echo ```` hi', scan: CLEAN });
    assert.ok(p.includes('`````diff\n+echo ```` hi\n`````'));
});

test('the prompt keeps all eight checklist items and a strict verdict line', () => {
    const md = readFileSync(new URL('./BUGBOT-RISK.md', import.meta.url), 'utf8');
    for (let n = 1; n <= 8; n++) assert.match(md, new RegExp(`^${n}\\. `, 'm'));
    for (const s of ['write permissions', 'pull_request_target', 'full 40-character commit SHA', 'CODEOWNERS lose', 'approve, merge or label', 'VERDICT: pass', 'VERDICT: fail']) assert.ok(md.includes(s), s);
});
