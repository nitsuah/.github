import { test } from 'node:test';
import assert from 'node:assert/strict';
import { acceptedOutside, buildBugbotReview, canClearVerdict, outsideFindings, outsideMark, outsideWaiting, withoutDisproven } from './bugbot-lib.mjs';

// .github#1036: a "missing import" blocker at imps/runner.mjs:646, a 346-line file that imports the name on line 5.
const file = "import { a } from 'node:fs';\n\n\n\nimport { applyRepoChecks } from './repo-checks.mjs';\nexport function loadBrief() { return applyRepoChecks(a); }\n";
const claim = { severity: 'blocker', file: 'imps/runner.mjs', line: 6, title: 'Missing import causing loadBrief to fail', detail: '`loadBrief` calls `applyRepoChecks` but the import was removed.', quote: '' };
const review = (findings) => ({ verdict: 'request_changes', findings });
const check = (f, text = file) => withoutDisproven(review([f]), { read: () => text });

test('an outside finding the file at the head disproves is dropped and the verdict recomputed', () => {
    for (const [f, why] of [[{ ...claim, line: 646, detail: 'x' }, /past the end/], [{ ...claim, detail: 'x', title: 'Bad call', quote: 'return nothing();' }, /not in the file/], [claim, /imported there/]]) {
        const out = check(f);
        assert.equal(out.rv.verdict, 'approve');
        assert.match(out.dropped[0].why, why);
    }
});

test('an outside finding that may be true stays', () => {
    for (const f of [{ ...claim, detail: '`loadBrief` calls `resolveThing` but it is not imported.' }, { ...claim, title: 'Bad call', detail: 'x', quote: '+return applyRepoChecks(a);' }])
        assert.equal(check(f).rv.findings.length, 1);
    assert.equal(check({ ...claim, line: 646 }, null).rv.findings.length, 1); // an unread file proves nothing
    const diff = 'diff --git a/imps/runner.mjs b/imps/runner.mjs\n--- a/imps/runner.mjs\n+++ b/imps/runner.mjs\n@@ -5,2 +5,2 @@\n x\n+y\n';
    assert.equal(withoutDisproven(review([claim]), { diff, read: () => file }).rv.findings.length, 1); // inline: a thread answers it
});

test('a finding about code the PR deletes stays: it quotes a removed line, or its line number is the old one', () => {
    const diff = 'diff --git a/imps/runner.mjs b/imps/runner.mjs\n--- a/imps/runner.mjs\n+++ b/imps/runner.mjs\n@@ -600,3 +5,2 @@\n x\n-    checkQuota(model);\n y\n';
    const gone = { ...claim, title: 'Quota check removed', detail: 'x', line: 646, quote: '-    checkQuota(model);' };
    for (const f of [gone, { ...gone, quote: 'checkQuota(model);' }, { ...gone, quote: '' }])
        assert.equal(withoutDisproven(review([f]), { diff, read: () => file }).rv.findings.length, 1);
    // Removed lines do not excuse an invented quote, another file's removal, or the #1036 import claim.
    for (const f of [{ ...gone, quote: 'return nothing();' }, { ...gone, file: 'imps/other.mjs' }, { ...claim, line: 646 }])
        assert.equal(withoutDisproven(review([f]), { diff, read: () => file }).rv.findings.length, 0);
});

const posted = buildBugbotReview({ verdict: 'request_changes', summary: 's', findings: [{ ...claim, title: 'Missing | import in loadBrief' }] }, { headSha: 'abc' }).body;
const found = outsideFindings(posted);
const reply = (body, at, author = 'owner') => ({ author, createdAt: `2026-12-26T0${at}:00:00Z`, body });
const opts = (comments) => ({ sha: 'abc', since: '2026-12-26T00:00:00Z', trusted: ['Owner'], comments });
const quoting = reply('> Missing | import in loadBrief\n\nIt is imported on line 5.', 1);

test('the posted list reads back, and only a trusted reply quoting the title waits for judgement', () => {
    assert.deepEqual([found[0].title, found[0].file, found[0].line, found[0].severity], ['Missing | import in loadBrief', 'imps/runner.mjs', 6, 'blocker']);
    assert.match(found[0].detail, /applyRepoChecks/);
    assert.equal(outsideWaiting(found, opts([quoting])).length, 1);
    for (const c of [reply('unrelated', 1), { ...quoting, author: 'stranger' }, { ...quoting, createdAt: '2026-12-25T00:00:00Z' }, reply(`<!-- bugbot x --> ${quoting.body}`, 1)])
        assert.equal(outsideWaiting(found, opts([c])).length, 0);
    const kept = reply(outsideMark('abc', found[0].title, 'keep'), 2);
    assert.equal(outsideWaiting(found, opts([quoting, kept])).length, 0);
    assert.equal(outsideWaiting(found, opts([quoting, kept, { ...quoting, createdAt: '2026-12-26T03:00:00Z' }])).length, 1);
});

test('an accepted answer clears the verdict for that head only', () => {
    const accept = reply(outsideMark('abc', found[0].title, 'accept'), 2);
    const accepted = acceptedOutside(found, opts([quoting, accept]));
    assert.deepEqual(accepted, [found[0].title]);
    assert.equal(outsideWaiting(found, opts([quoting, accept])).length, 0);
    assert.equal(canClearVerdict({ verdict: 'request_changes', reviewBody: posted }), false);
    assert.equal(canClearVerdict({ verdict: 'request_changes', reviewBody: posted, accepted }), true);
    assert.deepEqual(acceptedOutside(found, { ...opts([accept]), sha: 'def' }), []);
});
