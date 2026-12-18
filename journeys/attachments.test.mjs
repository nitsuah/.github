// node --test journeys/*.test.mjs   (no deps)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveImage, safeName } from './attachments.mjs';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

function setup() {
    const root = mkdtempSync(join(tmpdir(), 'jr-'));
    const checkout = join(root, 'repo');
    const artifact = join(checkout, '.journeys-artifact');
    const put = (p, data = PNG) => {
        mkdirSync(join(p, '..'), { recursive: true });
        writeFileSync(p, data);
        return p;
    };
    put(join(artifact, 'test-results/a/x-actual.png'));
    put(join(checkout, 'tests/journeys/__screenshots__/x.png'));
    put(join(checkout, '.git/x.png'));
    put(join(root, 'outside.png'));
    put(join(artifact, 'test-results/secret.txt'), 'token');
    put(join(artifact, 'test-results/fake.png'), 'token=abc, not an image');
    const opts = { workspace: '/__w/repo/repo', artifact, checkout };
    return { root, checkout, artifact, opts };
}

test('resolveImage rebases container paths onto the artifact, then the checkout', () => {
    const { checkout, artifact, opts } = setup();
    assert.equal(
        resolveImage('/__w/repo/repo/test-results/a/x-actual.png', opts),
        join(artifact, 'test-results/a/x-actual.png'),
    );
    assert.equal(
        resolveImage('/__w/repo/repo/tests/journeys/__screenshots__/x.png', opts),
        join(checkout, 'tests/journeys/__screenshots__/x.png'),
    );
});

test('resolveImage refuses anything that is not an image inside those two trees', () => {
    const { opts } = setup();
    for (const bad of [
        '/etc/passwd',
        '/proc/self/environ',
        '/__w/repo/repo/../../outside.png',
        '../outside.png',
        '/__w/repo/repo/.git/x.png',
        '.journeys-artifact/test-results/a/x-actual.png',
        '/__w/repo/repo/test-results/secret.txt',
        '/__w/repo/repo/test-results/fake.png',
        '/__w/repo/repo/test-results/missing.png',
    ])
        assert.equal(resolveImage(bad, opts), null, bad);
});

test('resolveImage does not follow symlinks out', { skip: process.platform === 'win32' }, () => {
    const { root, artifact, opts } = setup();
    symlinkSync(join(root, 'outside.png'), join(artifact, 'test-results/link.png'));
    symlinkSync(root, join(artifact, 'test-results/dir'));
    assert.equal(resolveImage('test-results/link.png', opts), null);
    assert.equal(resolveImage('test-results/dir/outside.png', opts), null);
});

test('safeName cannot break out of a path or an attribute', () => {
    assert.equal(safeName('/a/b/x-actual.png'), 'x-actual.png');
    assert.equal(safeName('a/"><img src=y>.png'), '---img-src-y-.png');
});
