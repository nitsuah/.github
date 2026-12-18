import test from 'node:test';
import assert from 'node:assert/strict';
import { sh } from './runner.mjs';

const node = (code, opts) => sh(process.execPath, ['-e', code], opts);

test('sh: output past maxBuffer is a failure with code 1, not a null that reads as success', () => {
    const r = node('process.stdout.write("x".repeat(5000))', { maxBuffer: 1000 });
    assert.equal(r.code, 1);
});

test('sh: a child killed by a signal or a spawn error is code 1; a real exit code passes through', () => {
    assert.equal(node('process.kill(process.pid, "SIGKILL")').code, 1);
    assert.equal(sh('definitely-not-a-binary-xyz', []).code, 1);
    assert.equal(node('process.exit(3)').code, 3);
    assert.equal(node('process.stdout.write("ok")').code, 0);
});

test('sh: a diff over the old 1 MB default is read whole', () => {
    const r = node('process.stdout.write("x".repeat(3e6))');
    assert.equal(r.code, 0);
    assert.equal(r.out.length, 3e6);
});
