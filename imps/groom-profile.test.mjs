import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { profileTest, isKitTest } from './groom-profile.mjs';

describe('isKitTest', () => {
    test('matches imps/*.test.mjs', () => {
        assert.ok(isKitTest('imps/a.test.mjs'));
        assert.ok(isKitTest('imps/foo-bar.test.mjs'));
        assert.ok(isKitTest('imps/x_y.test.mjs'));
    });
    test('matches tests in subfolders of imps/', () => {
        assert.ok(isKitTest('imps/feed/feed.test.mjs'));
        assert.ok(isKitTest('imps/guards/deep/x_y.test.mjs'));
    });
    test('rejects non-matches', () => {
        assert.ok(!isKitTest('imps//a.test.mjs'));
        assert.ok(!isKitTest('imps/feed/a.mjs'));
        assert.ok(!isKitTest('other/imps/feed/a.test.mjs'));
        assert.ok(!isKitTest('tests/x.test.mjs'));
        assert.ok(!isKitTest('imps/a.mjs'));
        assert.ok(!isKitTest('imps/a.test.js'));
    });
});

describe('profileTest', () => {
    test('.github with kit test files returns docker command', () => {
        const allow = ['imps/a.mjs', 'imps/a.test.mjs', 'imps/b.test.mjs'];
        const expected = 'docker run --rm -v {wt}:/app -w //app node:22 node --test imps/a.test.mjs imps/b.test.mjs';
        assert.equal(profileTest('.github', allow), expected);
    });

    test('.github with no kit test files returns null', () => {
        assert.equal(profileTest('.github', ['imps/a.mjs', 'src/b.ts']), null);
    });

    test('.github with tests/x.test.mjs (non-kit) returns null', () => {
        assert.equal(profileTest('.github', ['tests/x.test.mjs']), null);
    });

    test('unknown repo returns null', () => {
        assert.equal(profileTest('fire', ['imps/a.test.mjs']), null);
    });

    test('toString does not match via prototype', () => {
        // repo param is passed to Object.hasOwn, so 'toString' should not match TEST_PROFILES
        assert.equal(profileTest('toString', ['imps/a.test.mjs']), null);
    });
});

describe('profileTest promotes safely', () => {
    test('unsafeCommand returns null for valid .github profile', async () => {
        const { unsafeCommand } = await import('./groom-promote.mjs');
        const cmd = profileTest('.github', ['imps/a.test.mjs']);
        assert.ok(cmd);
        assert.equal(unsafeCommand(cmd, '.github'), null);
    });
});
