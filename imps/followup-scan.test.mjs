import { test } from 'node:test';
import assert from 'node:assert/strict';
import { actionableThreads, scanMerged, main } from './followup-scan.mjs';
import { THREAD_MARK, ACCEPTED_MARK } from './bugbot-marks.mjs';

const thread = (body, login = 'nitsuah', over = {}, replies = []) => ({ isResolved: false, path: 'a.js', comments: { nodes: [{ body, author: { login } }, ...replies.map((b) => ({ body: b, author: { login } }))] }, ...over });
const bug = `${THREAD_MARK}\n**major** · breaks`;

test('keeps open bugbot and CodeRabbit findings above nit level', () => {
    const keep = [thread(bug), thread('_⚠️ Potential issue_ x', 'coderabbitai')];
    const drop = [
        thread(bug, 'nitsuah', { isResolved: true }),
        thread(`${THREAD_MARK}\n**nit** · style`),
        thread(bug, 'nitsuah', {}, [`${ACCEPTED_MARK} ok`]),
        thread('_🧹 Nitpick_ x', 'coderabbitai'),
        thread('Potential issue, I think', 'alice'),
        { isResolved: false, comments: { nodes: [] } },
    ];
    assert.deepEqual(actionableThreads([...keep, ...drop]), keep);
});

const NOW = Date.parse('2026-12-20T00:00:00Z');
const merged = [{ number: 1, url: 'u1', mergedAt: '2026-12-19T00:00:00Z' }, { number: 2, url: 'u2', mergedAt: '2026-11-01T00:00:00Z' }, { number: 3, url: 'u3', mergedAt: '2026-12-18T00:00:00Z' }];
const fake = (fail = [], more = false, seen = []) => (args) => {
    seen.push(args);
    if (args[0] === 'pr') return { code: 0, out: JSON.stringify(merged), err: '' };
    const n = Number(args.at(-1).split('=')[1]);
    if (fail.includes(n)) return { code: 1, out: '', err: 'no' };
    return { code: 0, out: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: more }, nodes: n === 1 ? [thread(bug)] : [] } } } } }), err: '' };
};

test('scans only recently merged PRs and reports what it could not read', () => {
    const seen = [];
    const out = scanMerged({ repo: 'nitsuah/fire', since: NOW - 7 * 86400_000, run: fake([3], false, seen) });
    assert.deepEqual(out, { found: [{ ...merged[0], paths: ['a.js'], threads: [thread(bug)] }], unread: [3] });
    assert.ok(seen[0].includes('merged:>=2026-12-13'));
    assert.deepEqual(scanMerged({ repo: 'nitsuah/fire', since: NOW - 7 * 86400_000, run: fake([], true) }).unread, [1, 3]);
});

test('CLI: lists findings, and says when something could not be read', () => {
    const lines = [];
    const print = (l) => lines.push(l);
    assert.equal(main(['nitsuah/fire'], { run: fake(), print, now: NOW }), 0);
    assert.deepEqual(lines, ['#1 1 open finding(s): a.js u1']);
    assert.equal(main(['nitsuah/fire', '--days', '3'], { run: fake([3]), print, now: NOW }), 1);
    assert.equal(main(['nitsuah/fire'], { run: () => ({ code: 1, out: '', err: 'no' }), print, now: NOW }), 1);
    assert.equal(main(['nitsuah/fire', '--dry'], { run: fake(), print, now: NOW }), 2);
});
