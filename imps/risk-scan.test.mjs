import test from 'node:test';
import assert from 'node:assert/strict';
import { riskScan, riskClass } from './risk-scan.mjs';

const WF = '.github/workflows/x.yml';
/** A one-file unified diff with the given added and removed lines in a single hunk. */
const diff = (path, added = [], removed = []) => [
    `diff --git a/${path} b/${path}`, 'index 111..222 100644', `--- a/${path}`, `+++ b/${path}`,
    `@@ -1,${removed.length + 1} +1,${added.length + 1} @@`, ' ctx',
    ...removed.map((l) => `-${l}`), ...added.map((l) => `+${l}`),
].join('\n') + '\n';
const rules = (path, added, removed) => riskScan(diff(path, added, removed)).findings.map((f) => f.rule);

test('pull_request_target is flagged with its path and new-file line', () => {
    const { files, findings } = riskScan(diff(WF, ['on: pull_request_target']));
    assert.deepEqual(files, [WF]);
    assert.deepEqual(findings, [{ path: WF, line: 2, rule: 'pull-request-target', text: 'on: pull_request_target' }]);
});

test('write permissions are flagged, read is not', () => {
    assert.deepEqual(rules(WF, ['  contents: write']), ['write-permission']);
    assert.deepEqual(rules(WF, ['permissions: write-all']), ['write-permission']);
    assert.deepEqual(rules(WF, ['  contents: read']), []);
});

test('untrusted interpolation is flagged in run lines, not in if lines', () => {
    assert.deepEqual(rules(WF, ['        run: echo "${{ github.event.pull_request.title }}"']), ['untrusted-interpolation']);
    assert.deepEqual(rules(WF, ['        if: ${{ github.event.pull_request.draft == false }}']), []);
    assert.deepEqual(rules(WF, ['      - name: ${{ github.event.action }}']), []);
});

test('actions must be pinned to a full commit SHA', () => {
    assert.deepEqual(rules(WF, ['      - uses: actions/checkout@v4']), ['unpinned-action']);
    assert.deepEqual(rules(WF, [`      - uses: actions/checkout@${'a'.repeat(40)}`]), []);
    assert.deepEqual(rules(WF, ['      - uses: ./local', '      - uses: docker://alpine:3']), []);
});

test('secrets: inherit and curl-to-shell are flagged', () => {
    assert.deepEqual(rules(WF, ['    secrets: inherit']), ['inherit-secrets']);
    assert.deepEqual(rules(WF, ['        run: curl -fsSL x | bash']), ['pipe-to-shell']);
    assert.deepEqual(rules(WF, ['        run: curl -fsSL x -o y']), []);
});

test('a removed workflow line and a non-risk file give no finding', () => {
    assert.deepEqual(rules(WF, [], ['on: pull_request_target']), []);
    assert.deepEqual(riskScan(diff('src/a.js', ['uses: x@v1'])), { files: [], findings: [] });
});

test('action files and composite actions count as workflow paths', () => {
    assert.equal(riskClass('.github/actions/a/run.sh'), 'workflow');
    assert.equal(riskClass('tools/action.yaml'), 'workflow');
    assert.equal(riskClass('.github/workflows/sub/x.yml'), null);
});

test('env-secret-value flags a real credential, not an empty or placeholder one', () => {
    assert.deepEqual(rules('.env.example', ['API_TOKEN=abc123real']), ['env-secret-value']);
    for (const v of ['API_TOKEN=', 'API_TOKEN=your-token', 'STORE_SECRET=change-me', 'API_TOKEN="<token>"', 'DB_PASSWORD=${DB_PASSWORD}', 'PLAIN=value']) assert.deepEqual(rules('.env.example', [v]), [], v);
    assert.deepEqual(rules('config/prod.env', ['export API_KEY="live-key"']), ['env-secret-value']);
});

test('codeowners-removed flags a lost entry, not a comment or an addition', () => {
    assert.deepEqual(rules('.github/CODEOWNERS', [], ['* @nitsuah']), ['codeowners-removed']);
    assert.deepEqual(rules('.github/CODEOWNERS', [], ['# comment', '']), []);
    assert.deepEqual(rules('.github/CODEOWNERS', ['* @nitsuah']), []);
});

test('riskClass names env, codeowners and null paths', () => {
    assert.equal(riskClass('.env.local'), 'env');
    assert.equal(riskClass('CODEOWNERS'), 'codeowners');
    assert.equal(riskClass('docs/CODEOWNERS'), 'codeowners');
    assert.equal(riskClass('src/env.js'), null);
});
