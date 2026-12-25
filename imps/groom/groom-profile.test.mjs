import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { profileTest, isKitTest, fitInstall, fitVitest } from './groom-profile.mjs';
import { unsafeCommand } from './groom-promote.mjs';

test('fitVitest adds the config a repo keeps outside its root, and nothing else', () => {
    const cmd = 'sh -c "npx tsc --noEmit && npx vitest run src/a.test.ts"';
    assert.match(fitVitest(cmd, ['config/vitest.config.ts', 'config/vite.config.js']), /vitest run --config config\/vitest\.config\.ts src\/a\.test\.ts/);
    const own = 'sh -c "npx vitest run --config config/vitest.config.ts a.test.ts"';
    assert.equal(fitVitest(own, ['config/vitest.config.ts']), own);
    for (const tree of [['vitest.config.ts'], ['config/vitest.config.ts', 'vite.config.ts'], ['a/vitest.config.ts', 'b/vitest.config.ts'], [], null]) assert.equal(fitVitest(cmd, tree), cmd);
});

describe('fitInstall', () => {
    const cmd = 'docker run --rm -v "{wt}:/app" -v imp-nm-farm-3j:/app/node_modules -w /app node:22 sh -c "npm ci --no-audit --no-fund && npx tsc --noEmit && npm test"';
    test('uses the package manager the repo locks with, in a command the groomer may still promote', () => {
        const out = fitInstall(cmd, ['package.json', 'pnpm-lock.yaml']);
        assert.match(out, /sh -c "corepack enable && pnpm install --frozen-lockfile && pnpm exec tsc --noEmit && npm test"$/);
        assert.equal(unsafeCommand(out, 'farm-3j'), null);
        assert.match(fitInstall(cmd, ['yarn.lock']), /yarn install --frozen-lockfile && yarn run tsc --noEmit/);
    });
    test('leaves npm repos, unknown trees and commands that already fit alone', () => {
        for (const tree of [['package-lock.json'], ['package-lock.json', 'pnpm-lock.yaml'], [], null]) assert.equal(fitInstall(cmd, tree), cmd);
        for (const c of [cmd.replace('npm ci', 'cd frontend && npm ci'), cmd.replace('-w /app', '-w /app/frontend'), cmd.replace('--no-fund', '--registry=https://packages.example')])
            assert.equal(fitInstall(c, ['pnpm-lock.yaml', 'frontend/package-lock.json']), c);
        const fits = 'sh -c "corepack enable && pnpm install --frozen-lockfile && pnpm test"';
        assert.equal(fitInstall(fits, ['pnpm-lock.yaml']), fits);
    });
});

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
