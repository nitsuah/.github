import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bodyFindings } from './followup-body.mjs';
import { buildBugbotReview } from './bugbot-lib.mjs';
import { REFUSED_ANCHORS_HEADING } from './bugbot-marks.mjs';
import { followupSweep } from './followup.mjs';
import { routerFailed } from './bugbot-fixrun.mjs';

const TRUSTED = new Set(['nitsuah']);
const PIC = '<picture><img src="https://x/major-16.svg" alt=""></picture>';
// The shape CodeRabbit posts for a comment outside the diff (darkmoon#592), quoted like the real one.
const entry = (where, severity, title, extra = '') => `> <details>\n> <summary>${severity} · ${title}</summary><blockquote>\n> \n> \`${where}\`\n> **${PIC} ${severity}** · **Functional Correctness** · **Quick win**\n> \n> **${title}**\n> \n> It breaks the thing.\n> ${extra}\n> <!-- cr-comment:v1:abc -->\n> </blockquote></details>`;
const review = (body, login = 'coderabbitai') => ({ body, author: { login }, commit: { oid: 'head1' } });
const CR = review(['> **⚠️ Outside diff range comments (3)**', entry('src/a.js:2-3', 'Major', 'Keep the sum.'), entry('src/a.js:40', 'Critical', 'Check the input.'), entry('src/a.js:60', 'Minor', 'Rename it.')].join('\n> \n'));
const summary = buildBugbotReview({ verdict: 'request_changes', summary: 's', findings: [{ severity: 'major', title: 'Lost | value', detail: 'It is dropped.', file: 'b.js', line: 9 }, { severity: 'minor', title: 'Small', detail: 'x', file: 'b.js', line: 30 }] }, { diff: '', headSha: 'head1' }).body;

test('reads blocker and major findings from both reviewers', () => {
    const got = bodyFindings([CR, review(summary, 'Nitsuah')], [], TRUSTED);
    assert.deepEqual(got.map((f) => [f.severity, f.file, f.start, f.line, f.title]), [
        ['major', 'src/a.js', 2, 3, 'Keep the sum.'], ['blocker', 'src/a.js', 40, 40, 'Check the input.'], ['major', 'b.js', 9, 9, 'Lost \\| value'],
    ]);
    assert.match(got[0].detail, /It breaks the thing/);
    assert.equal(got[0].commit, 'head1');
    const refused = `<!-- bugbot sha=x -->\n\n${REFUSED_ANCHORS_HEADING}\n\n#### \`c.js:4\`\n\n**blocker** · Gone\n\nWhy.`;
    assert.deepEqual(bodyFindings([review(refused, 'nitsuah')], [], TRUSTED).map((f) => [f.file, f.line, f.title, f.detail]), [['c.js', 4, 'Gone', 'Why.']]);
});

test('leaves out outsiders, addressed entries and what a thread already covers', () => {
    assert.deepEqual(bodyFindings([review(summary, 'alice'), review(CR.body, 'alice')], [], TRUSTED), []);
    assert.deepEqual(bodyFindings([review(entry('a.js:2', 'Major', 'Done.', '✅ Addressed in commit abc'))], [], TRUSTED), []);
    const threads = [{ isResolved: true, path: 'src/a.js', originalLine: 5, comments: { nodes: [{ body: 'other' }] } }, { path: 'z', comments: { nodes: [{ body: '**Check the input.**' }] } }];
    assert.deepEqual(bodyFindings([CR], threads, TRUSTED), []);
});

const NOW = Date.parse('2026-12-20T00:00:00Z');
const URL = 'https://github.com/nitsuah/fire/pull/7';
const CODE = 'function add(a, b) {\n    const sum = a - b;\n    return sum;\n}\n';

/** One merged PR with a body finding and no thread. `now` is what the default branch holds. */
async function sweep({ now = CODE, rows = [], outcome = { ok: true } } = {}) {
    const fixed = [], ok = (out) => ({ code: 0, out: typeof out === 'string' ? out : JSON.stringify(out), err: '' });
    const gh = (args) => {
        const [a, b] = args;
        if (a === 'pr' && b === 'list') return ok(args.includes('--head') ? [] : [{ number: 7, url: URL, mergedAt: '2026-12-19T00:00:00Z', headRefName: 'feat/x', labels: [] }]);
        if (a === 'pr' && b === 'view') return ok('bugbot:followup');
        if (b === 'graphql') return ok({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: {}, nodes: [] }, reviews: { nodes: [CR] } } } } });
        if (b === 'repos/nitsuah/fire') return ok({ default_branch: 'main' });
        if (b?.endsWith('/commits/main')) return ok('abc123');
        if (b?.endsWith('/files')) return ok('src/a.js\t\tmodified\n');
        if (b?.includes('/contents/')) return ok(b.endsWith('ref=head1') ? CODE : now);
        return ok('');
    };
    const { results } = await followupSweep({ repo: 'nitsuah/fire', gh, rows, log: (e) => rows.push({ at: new Date(NOW).toISOString(), ...e }), config: { skipRepos: [] },
        fix: async (...args) => { fixed.push(args); return outcome; }, env: {}, print: () => {}, now: NOW });
    return { action: results[0]?.action, fixed, rows };
}

test('a body finding drives a follow-up only while its lines are unchanged', async () => {
    const done = await sweep();
    assert.equal(done.action, 'opened');
    assert.deepEqual(done.fixed[0][1].map((f) => [f.file, f.line]), [['src/a.js', 3]]); // line 40 is past the end of the file
    assert.match(done.fixed[0][1][0].detail, /const sum = a - b;/);
    assert.equal((await sweep({ now: CODE.replace('a - b', 'a + b') })).action, 'skip');
});

test('only an unanswered model or router is tried again, once, after 6 h', async () => {
    const old = (rows) => rows.map((r) => ({ ...r, at: new Date(NOW - 7 * 3600_000).toISOString() }));
    const down = await sweep({ outcome: { ok: false, reason: 'no reply', outage: true } });
    assert.equal(down.action, 'failed');
    assert.equal((await sweep({ rows: [...down.rows] })).action, 'skip'); // too soon
    const again = await sweep({ rows: old(down.rows), outcome: { ok: false, reason: 'no reply', outage: true } });
    assert.equal(again.action, 'failed');
    assert.equal((await sweep({ rows: old(again.rows) })).action, 'skip'); // the one retry is used
    const refused = await sweep({ outcome: { ok: false, reason: 'focused tests failed' } });
    assert.equal((await sweep({ rows: old(refused.rows) })).action, 'skip');
});

test('tells an unanswered request from an unusable answer', () => {
    for (const m of [{ end: 'timeout' }, { end: 'chat-error' }, { end: 'http-503' }, { end: 'http-429' }, { finalText: 'cut' }, { end: 'success', finalText: ' ' }]) assert.equal(routerFailed(m), true, JSON.stringify(m));
    for (const m of [{ end: 'success', finalText: 'no edits' }, { end: 'length', finalText: 'half' }, { end: 'http-400' }]) assert.equal(routerFailed(m), false, JSON.stringify(m));
});
