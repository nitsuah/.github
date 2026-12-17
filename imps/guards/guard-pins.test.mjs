import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePins, bumpPins, isStale } from './guard-pins.mjs';

const OLD = 'c34db982a42a41ee0c05579183186145dc6d1dd7';
const NEW = 'b'.repeat(40);
const yaml = `jobs:
  guard:
    uses: nitsuah/.github/.github/workflows/risk-guard.yml@${OLD} # main
    permissions:
      contents: read
  app:
    uses: nitsuah/.github/.github/workflows/risk-guard-app.yml@${OLD}
  other:
    uses: nitsuah/.github/.github/workflows/sast.yml@${OLD} # main
  steps:
    - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
`;

test('parsePins finds both guard workflows and ignores other uses lines', () => {
    assert.deepEqual(parsePins(yaml), [
        { workflow: 'risk-guard.yml', sha: OLD },
        { workflow: 'risk-guard-app.yml', sha: OLD },
    ]);
});

test('parsePins accepts short SHAs and returns nothing for files without a pin', () => {
    assert.deepEqual(parsePins('uses: nitsuah/.github/.github/workflows/risk-guard.yml@cf8f509'), [
        { workflow: 'risk-guard.yml', sha: 'cf8f509' },
    ]);
    assert.deepEqual(parsePins('uses: actions/checkout@v7\n'), []);
});

test('bumpPins keeps the # main comment and changes nothing else', () => {
    const out = bumpPins(yaml, NEW);
    assert.match(out, new RegExp(`risk-guard\\.yml@${NEW} # main\\n`));
    assert.match(out, new RegExp(`risk-guard-app\\.yml@${NEW}\\n`));
    assert.equal(out.split('\n').length, yaml.split('\n').length);
    // Only the two guard SHAs move: sast.yml and actions/checkout keep their pins.
    assert.equal(out, yaml.replace(`risk-guard.yml@${OLD}`, `risk-guard.yml@${NEW}`)
        .replace(`risk-guard-app.yml@${OLD}`, `risk-guard-app.yml@${NEW}`));
    assert.deepEqual(parsePins(out).map((p) => p.sha), [NEW, NEW]);
});

test('isStale is false at the 20-commit threshold and true past it', () => {
    assert.equal(isStale(20), false);
    assert.equal(isStale(21), true);
    assert.equal(isStale(0), false);
    assert.equal(isStale(5, 4), true);
});

test('parsePins and bumpPins skip branch refs that only start with hex', () => {
    for (const suffix of ['-stable', '+stable', '_x', '.1', '/x', '~1']) {
        const branchRef = `uses: nitsuah/.github/.github/workflows/risk-guard.yml@${OLD}${suffix}\n`;
        assert.deepEqual(parsePins(branchRef), [], suffix);
        assert.equal(bumpPins(branchRef, NEW), branchRef, suffix);
    }
    assert.deepEqual(parsePins(`x: "nitsuah/.github/.github/workflows/risk-guard.yml@${OLD}"`), [{ workflow: 'risk-guard.yml', sha: OLD }]);
});

test('commented-out pins are neither parsed nor bumped', () => {
    const y = '    uses: nitsuah/.github/.github/workflows/risk-guard.yml@' + 'b'.repeat(40) + ' # main\n    # uses: nitsuah/.github/.github/workflows/risk-guard.yml@' + 'a'.repeat(40) + '\n';
    assert.deepEqual(parsePins(y), [{ workflow: 'risk-guard.yml', sha: 'b'.repeat(40) }]);
    const out = bumpPins(y, 'c'.repeat(40));
    assert.ok(out.includes('@' + 'c'.repeat(40) + ' # main'));
    assert.ok(out.includes('# uses: nitsuah/.github/.github/workflows/risk-guard.yml@' + 'a'.repeat(40)));
});

test('owner-prefixed paths are not kit pins; quoted # is not a comment', () => {
    const other = '    uses: other-nitsuah/.github/.github/workflows/risk-guard.yml@' + 'a'.repeat(40) + '\n';
    assert.deepEqual(parsePins(other), []);
    assert.equal(bumpPins(other, 'c'.repeat(40)), other);
    const flow = '  guard: { name: "Guard # 1", uses: "nitsuah/.github/.github/workflows/risk-guard.yml@' + 'a'.repeat(40) + '" } # main';
    assert.deepEqual(parsePins(flow), [{ workflow: 'risk-guard.yml', sha: 'a'.repeat(40) }]);
    assert.ok(bumpPins(flow, 'c'.repeat(40)).endsWith('@' + 'c'.repeat(40) + '" } # main'));
});

test('escaped double quote keeps the string open', () => {
    const pin = 'nitsuah/.github/.github/workflows/risk-guard.yml@' + 'a'.repeat(40);
    const esc = '  guard: { name: "Guard \\" # 1", uses: "' + pin + '" } # main';
    assert.equal(parsePins(esc).length, 1);
    assert.ok(bumpPins(esc, 'c'.repeat(40)).endsWith('@' + 'c'.repeat(40) + '" } # main'));
});

test('flow delimiters end a pin; an apostrophe in a plain scalar is not a quote', () => {
    const pin = 'nitsuah/.github/.github/workflows/risk-guard.yml@' + 'a'.repeat(40);
    assert.equal(parsePins('  guard: {uses: ' + pin + '}').length, 1);
    assert.equal(parsePins('  guard: {uses: ' + pin + ', with: {}}').length, 1);
    assert.equal(parsePins('    uses: ' + pin + '-branch').length, 0);
    const plain = "  name: don't # uses: " + pin;
    assert.equal(parsePins(plain).length, 0);
    assert.equal(bumpPins(plain, 'c'.repeat(40)), plain);
});

test('isUnreadable matches 403/404 style errors only', async () => {
    const { isUnreadable } = await import('./guard-pins.mjs');
    for (const t of ['gh: Not Found (HTTP 404)', 'HTTP 403: Forbidden', 'Resource not accessible by integration']) assert.equal(isUnreadable(t), true, t);
    for (const t of ['HTTP 500: server error', 'connect ETIMEDOUT', 'HTTP 4031']) assert.equal(isUnreadable(t), false, t);
});

test('guardPinsDue runs at most once per 7 days, with kill switches', async () => {
    const { guardPinsDue, GUARD_PINS_EVERY_MS: W } = await import('./guard-pins.mjs');
    const now = Date.UTC(2026, 11, 13);
    assert.equal(guardPinsDue({ now }), true, 'never run');
    assert.equal(guardPinsDue({ now, lastRunMs: now - W + 1000 }), false, 'just under 7 days');
    assert.equal(guardPinsDue({ now, lastRunMs: now - W }), true, 'exactly 7 days');
    assert.equal(guardPinsDue({ now, lastRunMs: now - 3600_000 }), false, 'an hour ago');
    assert.equal(guardPinsDue({ now, env: { IMPS_GUARD_PINS: '0' } }), false);
    assert.equal(guardPinsDue({ now, config: { guardPins: false } }), false);
    assert.equal(guardPinsDue({ now, config: { guardPins: true }, lastRunMs: now - W - 1 }), true);
});

// execFileSync('gh') does not resolve a .cmd shim on Windows, so the fake-gh run is POSIX only; the pure parts are covered above.
test('main skips repos the token cannot read and exits 0', { skip: process.platform === 'win32' }, async () => {
    const { mkdtempSync, writeFileSync, chmodSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { fileURLToPath } = await import('node:url');
    const { join, delimiter } = await import('node:path');
    const { spawnSync } = await import('node:child_process');
    const dir = mkdtempSync(join(tmpdir(), 'ghfake-'));
    // Fake gh: kit main + compare work, repo list returns two repos, one readable guard file, one 403.
    writeFileSync(join(dir, 'gh.mjs'), `
const a = process.argv.slice(2).join(' ');
const out = (s) => process.stdout.write(s);
if (a.includes('commits/main')) out('${NEW}');
else if (a.includes('compare/')) out('3');
else if (a.startsWith('repo list nitsuah')) out(JSON.stringify([{nameWithOwner:'nitsuah/open'},{nameWithOwner:'nitsuah/priv'}]));
else if (a.startsWith('repo list')) { console.error('HTTP 404: Not Found'); process.exit(1); }
else if (a.includes('nitsuah/priv/')) { console.error('HTTP 403: Resource not accessible by integration'); process.exit(1); }
else if (a.includes('risk-guard-app.yml')) { console.error('HTTP 404: Not Found'); process.exit(1); }
else if (a.includes('nitsuah/open/')) out(JSON.stringify({ sha: 'x', content: Buffer.from('uses: nitsuah/.github/.github/workflows/risk-guard.yml@${OLD}').toString('base64') }));
else { console.error('unexpected: ' + a); process.exit(1); }
`);
    writeFileSync(join(dir, 'gh'), `#!/bin/sh\nexec node "$(dirname "$0")/gh.mjs" "$@"\n`);
    chmodSync(join(dir, 'gh'), 0o755);
    const r = spawnSync(process.execPath, [fileURLToPath(new URL('./guard-pins.mjs', import.meta.url))], { encoding: 'utf8', env: { ...process.env, PATH: dir + delimiter + process.env.PATH } });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /nitsuah\/open c34db98 behind=3/);
    assert.match(r.stdout, /nitsuah\/priv skipped/);
    assert.match(r.stdout, /skipped 1 unreadable repo/);
    assert.match(r.stdout, /skip: cannot list Nitsuah-Labs/);
});
