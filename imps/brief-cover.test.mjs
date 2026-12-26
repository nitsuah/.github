import { test } from 'node:test';
import assert from 'node:assert/strict';
import { uncoveredNewFile } from './brief-cover.mjs';
import { briefProblem } from './brief.mjs';

const FILE = 'components/ui/HungerBar.tsx';
const meta = (over = {}) => ({ allow: FILE, test: 'docker run x vitest run lib/__tests__/gameLogic', ...over });
const body = `## Do this part only\nCreate \`${FILE}\` with a React component.\n`;

test('a new source file no test reaches is held (farm-3j#586)', () => {
    assert.equal(uncoveredNewFile(meta(), body), FILE);
    const brief = `---\nrepo: x\nissue: 1\nallow: ${FILE}\ntest: ${meta().test}\n---\n${body}`;
    assert.match(briefProblem(brief), /Brief creates .*HungerBar\.tsx/);
    assert.equal(briefProblem(brief.replace('gameLogic', 'HungerBar')), null);
});

test('not held: a test in allow or named in test:, a move, a script, a types file, a new test, a quoted issue', () => {
    assert.equal(uncoveredNewFile(meta({ allow: `${FILE}, components/__tests__/HungerBar.test.tsx` }), body), null);
    assert.equal(uncoveredNewFile(meta({ test: 'vitest run HungerBar' }), body), null);
    assert.equal(uncoveredNewFile(meta({ mode: 'script' }), body), null);
    assert.equal(uncoveredNewFile(meta(), body + 'Move the markup out of Panel.tsx.'), null);
    assert.equal(uncoveredNewFile(meta(), 'Create `lib/hunger/types.ts` with the props.'), null);
    assert.equal(uncoveredNewFile(meta(), 'Create `tests/unit/hunger.test.ts`.'), null);
    assert.equal(uncoveredNewFile(meta(), `Edit Panel.tsx.\n\n## From the issue\n${body}`), null);
});
