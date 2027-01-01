import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LEADER_LEASE, TTL_MS, elect, main, routerLost, stepDown } from './leader.mjs';
import { leading, roleGate, roleOn } from './roles.mjs';
import { main as stopMain } from './fleet-stop.mjs';

const T0 = Date.parse('2027-01-01T00:00:00Z');
const MIN = 60_000;

/** One GitHub shared by every machine in a test: open issues with a label, as lease.mjs and fleet-stop.mjs read them. */
function github() {
    const issues = [];
    const gh = { issues, down: false, calls: 0 };
    gh.run = (args) => {
        gh.calls++;
        if (gh.down) return { code: 1, out: '', err: 'no network' };
        const flag = (f) => args[args.indexOf(f) + 1];
        const open = issues.filter((i) => i.state === 'open');
        if (args[0] === 'api' && args[1] === 'user') return { code: 0, out: 'nitsuah' };
        if (args[0] === 'api') {
            const q = new URL(`https://x/${args[1]}`).searchParams;
            const list = q.get('labels') ? open.filter((i) => i.label === q.get('labels')) : open.filter((i) => i.user.login === q.get('creator'));
            return { code: 0, out: JSON.stringify(list) };
        }
        if (args[0] === 'label') return { code: 0, out: '' };
        if (args[1] === 'create') {
            const number = issues.length + 1;
            issues.push({ number, state: 'open', title: flag('--title'), label: args.includes('--label') ? flag('--label') : null, body: flag('--body'), user: { login: 'nitsuah' } });
            return { code: 0, out: `https://github.com/nitsuah/.github/issues/${number}` };
        }
        const issue = issues.find((i) => i.number === Number(args[2]));
        if (args[1] === 'edit') issue.body = flag('--body');
        if (args[1] === 'close') issue.state = 'closed';
        return { code: 0, out: '' };
    };
    return gh;
}

function machine(t, gh, name, config = {}) {
    const home = mkdtempSync(join(tmpdir(), 'imps-leader-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    writeFileSync(join(home, 'config.json'), '{}');
    const env = { IMPS_HOME: home };
    const cfg = { machine: name, ...config };
    return {
        name, env, cfg, home,
        tick: (now, pause = () => {}) => elect({ run: gh.run, env, config: cfg, now, pause }),
        leads: (now) => leading(cfg, env, now),
    };
}

test('of several full machines exactly one leads, and it stays the same one', (t) => {
    const gh = github();
    const all = ['desk-1', 'desk-2', 'laptop'].map((n) => machine(t, gh, n));
    assert.deepEqual(all.map((m) => m.leads(T0)), [false, false, false], 'nobody leads before an election');
    for (let now = T0; now < T0 + 6 * 60 * MIN; now += 5 * MIN) {
        for (const m of all) m.tick(now);
        assert.deepEqual(all.map((m) => m.leads(now)), [true, false, false]);
    }
    assert.equal(gh.issues.length, 1, 'one leader issue, edited in place');
});

test('a dead leader is replaced after its lead expires, never before, and stands by when it comes back', (t) => {
    const gh = github();
    const [a, b] = ['desk-1', 'desk-2'].map((n) => machine(t, gh, n));
    a.tick(T0);
    for (let now = T0; now < T0 + TTL_MS; now += 5 * MIN) {
        b.tick(now);
        assert.ok(!(a.leads(now) && b.leads(now)), `both lead ${(now - T0) / MIN} min in`);
        assert.equal(b.leads(now), false);
    }
    const later = T0 + TTL_MS + MIN;
    assert.equal(a.leads(later), false, 'its own copy expired: a machine waking from sleep does nothing as leader');
    assert.equal(b.tick(later).event, 'leader-elected');
    assert.deepEqual(a.tick(later + MIN), { leading: false, holder: 'desk-2' });
    assert.equal(b.leads(later + MIN), true);
});

test('two machines taking an expired lead in the same seconds: the last write has it, the other stands by', (t) => {
    const gh = github();
    const [a, b] = ['desk-1', 'desk-2'].map((n) => machine(t, gh, n));
    const old = machine(t, gh, 'laptop');
    old.tick(T0);
    const now = T0 + TTL_MS + MIN;
    a.tick(now, () => { gh.issues[0].body = gh.issues[0].body.replaceAll('desk-1', 'desk-2'); }); // b writes while a settles
    b.tick(now);
    assert.deepEqual([a.leads(now), b.leads(now)], [false, true]);
});

test('two machines creating the first lead at once: the older issue wins', (t) => {
    const gh = github();
    const [a, b] = ['desk-1', 'desk-2'].map((n) => machine(t, gh, n));
    let first = true;
    const run = gh.run;
    gh.run = (args) => {
        if (args[1] === 'create' && args[0] === 'issue' && first) { first = false; b.tick(T0); } // b gets in just before a's create
        return run(args);
    };
    a.tick(T0);
    assert.deepEqual([a.leads(T0), b.leads(T0)], [false, true]);
    assert.equal(gh.issues.filter((i) => i.state === 'open').length, 1);
});

test('GitHub down: the leader leads until its own expiry and then stands by; a standby never promotes itself', (t) => {
    const gh = github();
    const [a, b] = ['desk-1', 'desk-2'].map((n) => machine(t, gh, n));
    a.tick(T0); b.tick(T0);
    gh.down = true;
    const during = T0 + 30 * MIN;
    a.tick(during); b.tick(during);
    assert.deepEqual([a.leads(during), b.leads(during)], [true, false]);
    const after = T0 + 2 * TTL_MS;
    a.tick(after); b.tick(after);
    assert.deepEqual([a.leads(after), b.leads(after)], [false, false]);
});

test('a stopped leader hands over at once: a local stop, or `imps stop: NAME` opened from anywhere', (t) => {
    for (const stop of ['local', 'machine']) {
        const gh = github();
        const [a, b] = ['desk-1', 'desk-2'].map((n) => machine(t, gh, n));
        a.tick(T0); b.tick(T0);
        if (stop === 'local') writeFileSync(join(a.home, 'STOP'), '');
        else assert.equal(stopMain(['on', '--machine', 'DESK-1'], { run: gh.run, env: b.env, config: b.cfg, print: () => {} }), 0);
        const now = T0 + 10 * MIN;
        assert.equal(a.tick(now).event, 'leader-stepped-down');
        assert.equal(b.tick(now).event, 'leader-elected');
        assert.deepEqual([a.leads(now), b.leads(now)], [false, true]);
    }
});

test('a fleet-wide stop leaves the lead where it is', (t) => {
    const gh = github();
    const a = machine(t, gh, 'desk-1');
    a.tick(T0);
    gh.run(['issue', 'create', '--title', 'imps fleet stop', '--body', 'x']);
    assert.match(a.tick(T0 + 10 * MIN).why, /github/);
    assert.equal(a.leads(T0 + 10 * MIN), true);
});

test('a worker never stands, and with the election off every machine has its configured roles', (t) => {
    const gh = github();
    const worker = machine(t, gh, 'worker', { roles: ['dispatch'] });
    worker.tick(T0);
    assert.equal(gh.calls, 0);
    const off = machine(t, gh, 'solo', { leader: false });
    off.tick(T0);
    assert.equal(gh.calls, 0);
    assert.equal(roleOn('merge', off.cfg, off.env), true);
});

test('a standby still runs imps; its controller loops stop at the role gate and say why', (t) => {
    const gh = github();
    const [a, b] = ['desk-1', 'desk-2'].map((n) => machine(t, gh, n));
    const now = Date.now();
    a.tick(now); b.tick(now);
    for (const role of ['warlocks', 'bugbot', 'merge', 'swarm']) assert.deepEqual([a, b].map((m) => roleOn(role, m.cfg, m.env)), [true, false], role);
    assert.equal(roleOn('dispatch', b.cfg, b.env), true);
    const lines = [];
    assert.equal(roleGate('bugbot', { config: b.cfg, env: b.env, print: (s) => lines.push(JSON.parse(s)) }), false);
    assert.equal(lines[0].event, 'not-leader');
});

test('no fleet machine (no config, no election) is not held back; an unreadable answer is', (t) => {
    const home = mkdtempSync(join(tmpdir(), 'imps-leader-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    assert.equal(leading({}, { IMPS_HOME: home }), true);
    writeFileSync(join(home, 'leader.json'), '{"lead');
    assert.equal(leading({}, { IMPS_HOME: home }), false);
});

test('release hands over and holds off for an hour; status names the leader', (t) => {
    const gh = github();
    const [a, b] = ['desk-1', 'desk-2'].map((n) => machine(t, gh, n));
    a.tick(T0);
    const said = [];
    const cli = (argv, m, now) => main(argv, { run: gh.run, env: m.env, config: m.cfg, print: (s) => said.push(s), now });
    assert.equal(cli(['release'], a, T0 + MIN), 0);
    assert.equal(a.tick(T0 + 2 * MIN).leading, false);
    b.tick(T0 + 2 * MIN);
    assert.equal(cli([], b, T0 + 3 * MIN), 0);
    assert.match(said.at(-1), /^desk-2 \(this machine\) leads until /);
    // A machine that is not leading must not close another's lead.
    stepDown({ run: gh.run, env: a.env, config: a.cfg, now: T0 + 4 * MIN });
    assert.equal(gh.issues.filter((i) => i.state === 'open' && i.label === LEADER_LEASE.label).length, 1);
    assert.ok(existsSync(join(b.home, 'leader.json')) && JSON.parse(readFileSync(join(b.home, 'leader.json'), 'utf8')).leading);
});

test('a leader whose 9router is gone hands over; alone, it leads again after 75 minutes', (t) => {
    const gh = github();
    const [a, b] = [machine(t, gh, 'DESK-A'), machine(t, gh, 'DESK-B')];
    const lost = (m, now, on = gh) => routerLost({ run: on.run, env: m.env, config: m.cfg, now });
    assert.equal(a.tick(T0).leading, true);
    assert.equal(b.tick(T0).leading, false);
    assert.equal(lost(b, T0), false, 'a standby has nothing to hand over');
    assert.equal(lost(a, T0 + 11 * MIN), true);
    assert.equal(a.tick(T0 + 60 * MIN).leading, false, 'its next hourly tick does not take the lead back');
    assert.equal(b.tick(T0 + 61 * MIN).leading, true);
    assert.equal(a.tick(T0 + 90 * MIN).leading, false, 'the new leader keeps it');

    const alone = github();
    const c = machine(t, alone, 'DESK-C');
    c.tick(T0);
    lost(c, T0 + 11 * MIN, alone);
    assert.equal(alone.issues.filter((i) => i.state === 'open').length, 0, 'its lead is closed');
    assert.equal(c.tick(T0 + 87 * MIN).leading, true);
});

test('a hand-over GitHub refused is tried again at the next tick', (t) => {
    const gh = github();
    const [a, b] = [machine(t, gh, 'DESK-A'), machine(t, gh, 'DESK-B')];
    a.tick(T0);
    gh.down = true;
    routerLost({ run: gh.run, env: a.env, config: a.cfg, now: T0 + 11 * MIN });
    gh.down = false;
    assert.equal(b.tick(T0 + 12 * MIN).leading, false, 'the lead is still open');
    assert.equal(a.tick(T0 + 15 * MIN).leading, false);
    assert.equal(b.tick(T0 + 20 * MIN).leading, true);
});

test('a step-down during an election of the same machine stands', (t) => {
    const gh = github();
    const a = machine(t, gh, 'DESK-A');
    const r = a.tick(T0, () => stepDown({ run: gh.run, env: a.env, config: a.cfg, now: T0 }));
    assert.equal(r.leading, false);
    assert.equal(a.leads(T0), false);
    assert.equal(gh.issues.filter((i) => i.state === 'open').length, 0);
    assert.equal(a.tick(T0 + 5 * MIN).leading, false);
});
