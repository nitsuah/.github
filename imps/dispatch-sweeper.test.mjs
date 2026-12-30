import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startSweeps, sweepsDetachable } from './dispatch-sweeper.mjs';

test('sweeps are handed off unless switched off, or systemd would kill them', () => {
    assert.equal(sweepsDetachable({}), true);
    assert.equal(sweepsDetachable({ IMPS_SWEEP_DETACHED: '0' }), false);
    assert.equal(sweepsDetachable({}, { sweepDetached: false }), false);
    assert.equal(sweepsDetachable({ INVOCATION_ID: 'abc' }), false);
    assert.equal(sweepsDetachable({ INVOCATION_ID: 'abc', IMPS_SWEEP_DETACHED: '1' }), true);
});

test('startSweeps runs this dispatcher with its own arguments and --sweep, and never throws', (t) => {
    const home = mkdtempSync(join(tmpdir(), 'sweeper-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const seen = [];
    const spawnFn = (cmd, args, opts) => { seen.push({ args, detached: opts.detached }); return { pid: 42, on() {}, unref() {} }; };
    assert.equal(startSweeps({ home, here: '/kit', mode: 'tail', args: ['--owner', 'o'], env: {}, spawnFn }), 42);
    assert.deepEqual(seen, [{ args: [join('/kit', 'dispatch.mjs'), '--owner', 'o', '--sweep', 'tail'], detached: true }]);
    assert.equal(startSweeps({ home, here: '/kit', mode: 'full', env: {}, spawnFn: () => { throw new Error('no'); } }), null);
    assert.equal(startSweeps({ home: join(home, 'missing', 'dir'), here: '/kit', mode: 'full', env: {}, spawnFn }), null);
    assert.equal(startSweeps({ home, here: '/kit', mode: 'full', env: { IMPS_SWEEP_DETACHED: '0' }, spawnFn }), null);
    assert.equal(seen.length, 1);
});
