import test from 'node:test';
import assert from 'node:assert/strict';
import * as S from './risk-scan.mjs';
const { riskScan, riskClass } = S;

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
    assert.equal(riskClass('.github/workflows/sub/x.yml'), 'workflow');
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

// Regressions from the independent review of the risk-ack path.
const sect = (head, body = '@@ -1 +1 @@\n+x') => `diff --git ${head}\n${body}\n`;

test('riskClass covers every file highRiskReason holds: helper scripts, nested files, disabled workflows', () => {
    for (const p of ['.github/workflows/helper.sh', '.github/workflows/sub/x.yml', '.github/workflows/ci.yml.disabled', '.github/actions/a/b/c.js']) assert.equal(riskClass(p), 'workflow', p);
    for (const p of ['.ENV', 'a/b/.env.production', 'ops/CODEOWNERS']) assert.ok(riskClass(p), p);
    assert.equal(riskClass('src/workflows/x.yml'), null);
});

test('a quoted header with octal escapes is read, and its added lines are scanned', () => {
    const head = '"a/.github/workflows/caf\\303\\251.yml" "b/.github/workflows/caf\\303\\251.yml"';
    const { files, findings } = riskScan(sect(head, '@@ -1 +1 @@\n+permissions: write-all'));
    assert.deepEqual(files, ['.github/workflows/caf\u00e9.yml']);
    assert.deepEqual(findings.map((f) => f.rule), ['write-permission']);
});

test('a header that does not parse is a finding, not a skipped section', () => {
    assert.deepEqual(riskScan('diff --git nonsense\n@@ -1 +1 @@\n+x\n').findings.map((f) => f.rule), ['unparsed-header']);
});

test('CRLF headers parse', () => {
    const { files, findings } = riskScan(`diff --git a/${WF} b/${WF}\r\n--- a/${WF}\r\n+++ b/${WF}\r\n@@ -1 +1 @@\r\n+permissions: write-all\r\n`);
    assert.deepEqual(files, [WF]);
    assert.deepEqual(findings.map((f) => f.rule), ['write-permission']);
    assert.deepEqual(S.sectionPaths(`a/${WF} b/${WF}\r\n`), { a: WF, b: WF });
});

test('a hold-class section with no hunk is refused: pure rename, binary file, mode-only change', () => {
    const rename = 'diff --git a/src/a.yml b/.github/workflows/a.yml\nsimilarity index 100%\nrename from src/a.yml\nrename to .github/workflows/a.yml\n';
    const binary = `diff --git a/${WF} b/${WF}\nBinary files a/${WF} and b/${WF} differ\n`;
    const mode = `diff --git a/${WF} b/${WF}\nold mode 100644\nnew mode 100755\n`;
    for (const d of [rename, binary, mode]) assert.deepEqual(riskScan(d).findings.map((f) => f.rule), ['no-hunk']);
    assert.deepEqual(riskScan(rename).files, ['.github/workflows/a.yml']);
});

test('a rename out of a hold path still lists the old path', () => {
    const out = 'diff --git a/.github/workflows/a.yml b/src/a.yml\nsimilarity index 100%\nrename from .github/workflows/a.yml\nrename to src/a.yml\n';
    assert.deepEqual(riskScan(out).files, ['.github/workflows/a.yml']);
});

test('sectionPaths: a path with " b/" in it, and a rename read from its own lines', () => {
    assert.deepEqual(S.sectionPaths('a/x b/.github/workflows/y.yml b/x b/.github/workflows/y.yml\n'), { a: 'x b/.github/workflows/y.yml', b: 'x b/.github/workflows/y.yml' });
    assert.deepEqual(S.sectionPaths('a/o b/p q b/n\nrename from o b/p q\nrename to n\n'), { a: 'o b/p q', b: 'n' });
    assert.equal(S.sectionPaths('garbage'), null);
});

test('a lone CR inside a changed line does not start a section and hide the lines after it', () => {
    const d = `diff --git a/${WF} b/${WF}\n@@ -1 +1,2 @@\n+ok\rdiff --git a/z b/z\n+permissions: write-all\n`;
    assert.deepEqual(riskScan(d).findings.map((f) => f.rule), ['write-permission']);
});
