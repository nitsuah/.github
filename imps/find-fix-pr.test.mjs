import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { findOpenFixPrs, main } from './find-fix-pr.mjs';

const pr = (number, path, over = {}) => ({ number, url: `u${number}`, headRefName: `fix/${number}`, isCrossRepository: false, files: [{ path }], ...over });
const WF = '.github/workflows/visual-docs.yml';
const prs = [pr(1, WF), pr(2, 'src/a.js'), pr(3, WF), pr(4, WF, { isCrossRepository: true }), pr(5, 'docs/visual-docs.yml')];

test('finds same-repository PRs that change the workflow, newest first', () => {
    assert.deepEqual(findOpenFixPrs(prs, 'visual-docs.yml').map((p) => p.number), [3, 1]);
    assert.deepEqual(findOpenFixPrs(prs, WF).map((p) => p.number), [3, 1]);
    assert.deepEqual(findOpenFixPrs(prs, 'ci.yml'), []);
});

const cli = (argv, res) => {
    const lines = [];
    const code = main(argv, { run: () => res, print: (l) => lines.push(l) });
    return { code, lines };
};

test('exit 0 lists what to push to, 3 says open one, 1 and 2 say neither', () => {
    const ok = { code: 0, out: JSON.stringify(prs), err: '' };
    assert.deepEqual(cli(['nitsuah/kryptos', 'visual-docs.yml'], ok), { code: 0, lines: ['#3 fix/3 u3', '#1 fix/1 u1'] });
    assert.equal(cli(['nitsuah/kryptos', 'ci.yml'], ok).code, 3);
    assert.equal(cli(['nitsuah/kryptos', 'ci.yml'], { code: 1, out: '', err: 'rate limited' }).code, 1);
    assert.equal(cli(['nitsuah/kryptos', 'ci.yml'], { code: 0, out: 'x', err: '' }).code, 1);
    assert.equal(cli(['nitsuah/kryptos'], ok).code, 2);
});

test('the imp skill tells agents to look before opening a fix PR', () => {
    assert.match(readFileSync(new URL('../skills/imp/SKILL.md', import.meta.url), 'utf8'), /find-fix-pr\.mjs <owner\/repo> <workflow\.yml>/);
});
