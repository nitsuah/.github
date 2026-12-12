import test from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import * as R from './bugbot-risk.mjs';
import { riskHunks, riskPrompt, parseRiskReview, riskDecision, HUNK_CAP } from './bugbot-risk.mjs';
import { riskScan } from './risk-scan.mjs';

const HEAD = 'c'.repeat(40);
const WF = '.github/workflows/x.yml';
const section = (path, body = '+x') => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n${body}\n`;
const items = (n, answer = 'NO') => Array.from({ length: n }, (_, i) => ({ answer, n: i + 1, line: `${i + 1}. ${answer} - \`x\`` }));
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

test('parseRiskReview collects only the numbered 1-8 answer lines, YES in any case', () => {
    const { items: got } = parseRiskReview('Summary: NO problems\n1. yes - `x`\n2. N/A - nothing\n3. **NO** - `y`\n- NO - `z`\n9. NO - `w`\n4. maybe\nVERDICT: fail');
    assert.deepEqual(got.map((i) => [i.n, i.answer]), [[1, 'YES'], [2, 'N/A'], [3, 'NO']]);
});

test('parseRiskReview: the verdict comes only from the last non-empty line; any earlier fail wins', () => {
    assert.equal(parseRiskReview('1. NO - `a`\nVERDICT: pass\n\n  \n').verdict, 'pass');
    assert.equal(parseRiskReview('VERDICT: pass\nbut wait, on reflection this widens a permission').verdict, null);
    assert.equal(parseRiskReview('VERDICT: fail\nreconsidered\nVERDICT: pass').verdict, 'fail');
    assert.equal(parseRiskReview('VERDICT: pass\r\n').verdict, 'pass');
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
    const review = { verdict: 'pass', items: [...items(7), { n: 8, answer: 'YES', line: '8. YES - `contents: write`' }] };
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

// Regressions from the independent review of the risk-ack path.
const nums = (...n) => n.map((k) => ({ n: k, answer: 'NO', line: `${k}. NO - \`x\`` }));

test('riskDecision needs items 1 to 8 exactly once each', () => {
    const bad = (its) => riskDecision({ scan: CLEAN, review: { verdict: 'pass', items: its }, headSha: HEAD });
    assert.equal(R.MIN_ITEMS, 8);
    assert.equal(bad(nums(1, 2, 3, 4, 5, 6, 7, 8)).ok, true);
    assert.equal(bad(nums(1, 2, 3, 4, 5, 6)).reason, 'checklist incomplete');
    assert.equal(bad(nums(1, 1, 1, 1, 1, 1, 1, 1)).reason, 'checklist incomplete');
    assert.equal(bad(nums(1, 2, 3, 4, 5, 6, 7, 8, 8)).reason, 'checklist incomplete');
});

test('riskDecision refuses a scan with no files, a missing scan and a falsy head', () => {
    const ok = { review: PASS, headSha: HEAD };
    assert.equal(riskDecision({ ...ok, scan: { files: [], findings: [] } }).ok, false);
    assert.equal(riskDecision({ ...ok, scan: { findings: [] } }).ok, false);
    for (const headSha of [undefined, '', null]) assert.equal(riskDecision({ scan: CLEAN, review: PASS, headSha }).ok, false);
});

test('modelText accepts only a call that ended in success', () => {
    assert.equal(R.modelText({ end: 'success', finalText: 'hi' }), 'hi');
    for (const end of ['length', 'timeout', 'no-result', undefined]) assert.throws(() => R.modelText({ end, finalText: 'VERDICT: pass' }), /risk model ended/, String(end));
    assert.throws(() => R.modelText(null));
});

test('coverageGap: every PR path needs a section and every hold-class path a scanned one', () => {
    const d = section(WF) + section('src/a.js');
    const scan = riskScan(d);
    assert.equal(R.coverageGap({ paths: [WF, 'src/a.js'], diff: d, scan }), null);
    assert.match(R.coverageGap({ paths: [WF, 'src/gone.js'], diff: d, scan }), /no section for src\/gone\.js/);
    for (const p of ['.github/workflows/helper.sh', '.github/workflows/sub/x.yml', '.github/workflows/ci.yml.disabled']) {
        assert.match(R.coverageGap({ paths: [p], diff: section(p), scan: { files: [], findings: [] } }), /hold-class path not scanned/, p);
    }
    assert.match(R.coverageGap({ paths: ['.github/workflows/helper.sh'], diff: '', scan: CLEAN }), /no section/);
});

test('coverageGap sees a renamed file under its old and new name, and a quoted header', () => {
    const rename = 'diff --git a/.github/workflows/a.yml b/src/a.yml\nrename from .github/workflows/a.yml\nrename to src/a.yml\n';
    assert.equal(R.coverageGap({ paths: ['src/a.yml', '.github/workflows/a.yml'], diff: rename, scan: riskScan(rename) }), null);
    const q = 'diff --git "a/.github/workflows/caf\\303\\251.yml" "b/.github/workflows/caf\\303\\251.yml"\n@@ -1 +1 @@\n+x\n';
    assert.equal(R.coverageGap({ paths: ['.github/workflows/caf\u00e9.yml'], diff: q, scan: riskScan(q) }), null);
});

test('riskHunks keeps a quoted-path section and ignores a lone CR in a line', () => {
    const q = 'diff --git "a/.github/workflows/caf\\303\\251.yml" "b/.github/workflows/caf\\303\\251.yml"\n@@ -1 +1 @@\n+a\rdiff --git a/z b/z\n+permissions: write-all\n';
    const { text } = riskHunks(q, ['.github/workflows/caf\u00e9.yml']);
    assert.ok(text.includes('+permissions: write-all'));
});

test('bugbot.mjs reads the diff pinned to the head and re-reads the head before the record and the label', () => {
    const src = readFileSync(new URL('./bugbot.mjs', import.meta.url), 'utf8');
    assert.match(src, /compare\/\$\{pr\.baseRef\}\.\.\.\$\{pr\.headSha\}`, '-H', 'Accept: application\/vnd\.github\.diff'/);
    assert.doesNotMatch(src.slice(src.indexOf('async function riskReviewFor'), src.indexOf('async function unjam')), /'pr', 'diff'/);
    assert.match(src, /parseRiskReview\(modelText\(await chat\(/);
    assert.match(src, /coverageGap\(\{ paths: files\.paths, diff: d\.out, scan \}\)/);
    assert.match(src, /ghOnHead\(pr, pr\.headSha, \['pr', 'comment'/);
    assert.match(src, /ghOnHead\(pr, pr\.headSha, \['pr', 'edit'[^\n]*'--add-label', 'risk-ack'/);
});
