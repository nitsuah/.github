import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateAqe } from './aqe-lib.mjs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const good = {
    criteria: [{ id: 'behavior', description: 'Preserves expected behavior' }],
    evidence: [{ criterionId: 'behavior', type: 'test', status: 'pass', artifact: 'ci://run/123#test' }],
    checks: [{ name: 'CI', status: 'success' }],
    review: { author: 'imp-bot', reviewer: 'independent-reviewer', verdict: 'approve' },
    risk: 'low',
};

test('ready requires inspectable evidence, green checks and independent approval', () => {
    const result = evaluateAqe(good);
    assert.equal(result.verdict, 'ready');
    assert.deepEqual(result.blockers, []);
    assert.equal(result.mergeAuthority, false);
});

test('missing criterion evidence blocks acceptance', () => {
    const result = evaluateAqe({ ...good, evidence: [] });
    assert.equal(result.verdict, 'blocked');
    assert.ok(result.blockers.some((x) => x.includes('no passing, inspectable evidence')));
});

test('author cannot independently review its own work', () => {
    const result = evaluateAqe({ ...good, review: { ...good.review, reviewer: 'imp-bot' } });
    assert.ok(result.blockers.some((x) => x.includes('matches the author')));
});

test('red required checks and scope violations block acceptance', () => {
    const result = evaluateAqe({ ...good, checks: [{ name: 'tests', status: 'failure' }], scopeViolations: ['src/private.js'] });
    assert.ok(result.blockers.some((x) => x.includes('required check tests')));
    assert.ok(result.blockers.some((x) => x.includes('scope violation')));
});

test('non-object check entries are ignored, failed required checks still block', () => {
    assert.equal(evaluateAqe({ ...good, checks: [null] }).verdict, 'ready');
    assert.equal(evaluateAqe({ ...good, checks: [null, { name: 'CI', status: 'failure' }] }).verdict, 'blocked');
});

test('high and unknown risk require explicit owner acknowledgement', () => {
    assert.ok(evaluateAqe({ ...good, risk: 'high' }).blockers.some((x) => x.includes('owner acknowledgement')));
    assert.equal(evaluateAqe({ ...good, risk: 'high', ownerRiskAck: true }).verdict, 'ready');
});

test('owner acknowledgement must be boolean true for high or unrecognized risk', () => {
    assert.ok(evaluateAqe({ ...good, risk: 'high', ownerRiskAck: 'false' }).blockers.some((x) => x.includes('owner acknowledgement')));
    assert.ok(evaluateAqe({ ...good, risk: 'critical', ownerRiskAck: false }).blockers.some((x) => x.includes('owner acknowledgement')));
    assert.equal(evaluateAqe({ ...good, risk: 'high', ownerRiskAck: true }).verdict, 'ready');
});

test('manual evidence cannot replace automated tests', () => {
    const result = evaluateAqe({
        ...good,
        evidence: [{ criterionId: 'behavior', type: 'manual', status: 'pass', artifact: 'notes://manual-check' }],
    });
    assert.ok(result.blockers.includes('no passing test or CI evidence'));
    assert.ok(result.warnings.some((x) => x.includes('manual evidence')));
});

test('duplicate and empty criterion ids are rejected', () => {
    const result = evaluateAqe({ ...good, criteria: [{ id: 'x' }, { id: 'x' }] });
    assert.ok(result.blockers.includes('acceptance criteria must have unique, non-empty ids'));
});


test('CLI emits JSON and uses exit 2 for blocked packets', () => {
    const cli = fileURLToPath(new URL('./aqe.mjs', import.meta.url));
    const ok = spawnSync(process.execPath, [cli], { input: JSON.stringify(good), encoding: 'utf8' });
    assert.equal(ok.status, 0);
    assert.equal(JSON.parse(ok.stdout).verdict, 'ready');

    const blocked = spawnSync(process.execPath, [cli], { input: JSON.stringify({}), encoding: 'utf8' });
    assert.equal(blocked.status, 2);
    assert.equal(JSON.parse(blocked.stdout).verdict, 'blocked');
});
