import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixRoundHolds } from './fix-lock.mjs';
import { mergePr } from './merge.mjs';

const home = (t, lock) => {
    const dir = mkdtempSync(join(tmpdir(), 'fix-lock-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    if (lock) writeFileSync(join(dir, 'dispatch-sweep.lock'), JSON.stringify({ pid: process.pid, host: hostname(), startedAt: new Date().toISOString(), ...lock }));
    return { IMPS_HOME: dir };
};

test('a live sweep lock holds the repos its fix round works in, and no others', (t) => {
    const env = home(t, { busy: ['vhs'] });
    assert.equal(fixRoundHolds('nitsuah/vhs', env), true);
    assert.equal(fixRoundHolds('nitsuah/skyview', env), false);
    assert.equal(fixRoundHolds('nitsuah/vhs', home(t)), false, 'no sweep running');
    assert.equal(fixRoundHolds('nitsuah/vhs', home(t, { busy: ['vhs'], pid: 2 ** 22 + 1 })), false, 'the sweep process died');
});

test('mergePr waits for a fix round in the repo instead of merging under it', (t) => {
    const env = home(t, { busy: ['vhs'] });
    const calls = [];
    const run = (a) => { calls.push(a); return { code: 0, out: JSON.stringify(/\/issues\?/.test(a[1]) ? [] : { labels: [], reviews: [], isCrossRepository: false }) }; };
    const r = mergePr({ run, repo: 'nitsuah/vhs', pr: 1, headSha: 'abc', body: 'b', config: {}, env });
    assert.equal(r.held, true);
    assert.match(r.err, /fix round/);
    assert.ok(!calls.some((a) => a[1] === 'merge'));
});
