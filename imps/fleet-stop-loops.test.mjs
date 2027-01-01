import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { STOP_TITLE, stopGate } from './fleet-stop.mjs';
import { KIT_DIR } from './kit-files.mjs';

const home = () => mkdtempSync(join(tmpdir(), 'imps-stop-'));
const issue = () => ({ number: 9, title: STOP_TITLE, user: { login: 'nitsuah' } });
const gh = (list) => () => ({ code: 0, out: JSON.stringify(list), err: '' });

test('a gate logs why it did not run; a dry run always runs', () => {
    const lines = [];
    const opts = { run: gh([issue()]), env: { IMPS_HOME: home() }, config: {}, print: (l) => lines.push(JSON.parse(l)) };
    assert.equal(stopGate('feed', { ...opts, argv: [] }), false);
    assert.equal(lines[0].event, 'fleet-stopped');
    assert.equal(stopGate('feed', { ...opts, argv: ['--dry-run'] }), true);
});

// Every loop, as a real process: with this machine stopped it must end without one call to gh or git.
const LOOPS = [['dispatch.mjs'], ['dispatch.mjs', 'busy'], ['bugbot.mjs', 'sweep'], ['bugbot.mjs', 'followup'], ['followup.mjs'],
    ['merge-sweep.mjs'], ['unstick.mjs'], ['feed.mjs'], ['felguard.mjs'], ['splitter.mjs'], ['groom/groom-det.mjs'], ['groom/groom.mjs'], ['rsi/rsi.mjs'],
    ['guards/demonguard.mjs'], ['guards/guard-pins.mjs', '--apply'], ['lockfile-lane.mjs'], ['swarm.mjs'], ['pmo.mjs', '--live'], ['land.mjs', 'o/r#1'], ['risk-ack.mjs', 'o/r', '1']];

for (const [script, ...args] of LOOPS) {
    test(`stopped: ${[script, ...args].join(' ')} does nothing`, { skip: process.platform === 'win32' ? 'the fake tools are shebang scripts' : false }, () => {
        const dir = home();
        const bin = join(dir, 'bin');
        const h = join(dir, 'imps');
        mkdirSync(bin);
        mkdirSync(h);
        for (const tool of ['gh', 'git', 'claude', 'npm']) {
            writeFileSync(join(bin, tool), `#!/bin/sh\necho "${tool} $*" >> "${dir}/calls"\nexit 1\n`);
            chmodSync(join(bin, tool), 0o755);
        }
        writeFileSync(join(h, 'config.json'), JSON.stringify({ feed: true, feedPaused: false, leader: false }));
        writeFileSync(join(h, 'STOP'), 'test');
        // 'busy': a main cycle already holds the lock, so this run is the label-watch sweep tick.
        const busy = args[0] === 'busy';
        if (busy) writeFileSync(join(h, 'dispatch.lock'), JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
        const env = { PATH: `${bin}${delimiter}${process.env.PATH}`, HOME: dir, IMPS_HOME: h, IMPS_CODE: join(dir, 'code'), IMPS_GIT_PULL: '0', NINEROUTER_KEY: 'test', NINEROUTER_URL: 'http://127.0.0.1:1', IMPS_GROOM: '1' };
        const r = spawnSync(process.execPath, [join(KIT_DIR, script), ...(busy ? [] : args)], { env, cwd: dir, encoding: 'utf8', timeout: 60_000 });
        const calls = existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8').split('\n').filter((c) => c && !/^git .*rev-parse/.test(c)) : []; // the log's kit SHA is a local read
        assert.match(r.stdout, /fleet-stopped/, r.stdout + r.stderr); // it was the stop that ended it
        // The main dispatch cycle still beats (heartbeat.mjs), so a stopped machine does not look dead.
        const beat = script === 'dispatch.mjs' && !args.length;
        if (!beat) assert.deepEqual(calls, [], r.stdout + r.stderr);
        assert.ok(!calls.some((c) => / (merge|create) |pr (edit|comment|close)|issue (edit|close)/.test(c) && !/heartbeat|imps heartbeat/.test(c)), calls.join('\n'));
        rmSync(dir, { recursive: true, force: true });
    });
}
