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
