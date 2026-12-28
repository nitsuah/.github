import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { bashAnswer, isRuntestForm } from './bash-guard.mjs';

const R = 'node C:/k/imps/runtest.mjs';
const bash = (command) => ({ tool_name: 'Bash', tool_input: { command } });

test('the spellings imps sent are the runtest command', () => {
    for (const c of [
        `BB_CLIENT_ID=test_client_id ${R}`,
        `export BB_CLIENT_ID=test_client_id && ${R}`,
        `set BB_CLIENT_ID=test_client_id && ${R}`,
        `A="x y" B= ${R}`,
        'node /c/k/imps/runtest.mjs',
        'node "C:\\k\\imps\\runtest.mjs"',
        `${R} imps/brief-broken.test.mjs`,
        `bash -c "${R}"`,
        `cd C:\\Users\\x\\wt && ${R} 2>&1 | tail -n 40`,
        `cd /c/Users/x/wt/; ${R} | head -50`,
    ]) assert.equal(isRuntestForm(c, R, 'C:/Users/x/wt'), true, c);
});

test('anything that does more than run runtest is not', () => {
    for (const c of [
        `${R} && git push`,
        `${R}; rm -rf x`,
        `${R}\ngit push`,
        `${R} | sh`,
        `${R} | tail -n 1 > out.txt`,
        `${R} > out.txt`,
        `${R} || npm test`,
        `${R} $(whoami)`,
        `A=$(whoami) ${R}`,
        `A="$(whoami)" ${R}`,
        'A="`id`" ' + R,
        `X=1 npm test`,
        'node C:/k/imps-runners/runtest.mjs',
        'node C:/k/imps/runtest.mjs.bak',
        `bash -c "${R} && git push"`,
        `cd wt | git push`,
        `${R} && ${R}`,
        'cd C:/wt',
        `cd C:/other && ${R}`,
        `cd .. && ${R}`,
        `${R} 2>&1 | tail -n 40 & npm test`,
        `${R} | tail -n 40 (npm test)`,
    ]) assert.equal(isRuntestForm(c, R, 'C:/Users/x/wt'), false, c);
});

test('case matters in a folder name unless it has a drive letter', () => {
    assert.equal(isRuntestForm(`cd /worktree/src && ${R}`, R, '/worktree/src'), true);
    assert.equal(isRuntestForm(`cd /WORKTREE/SRC && ${R}`, R, '/worktree/src'), false);
    assert.equal(isRuntestForm(`cd c:/USERS/x && ${R}`, R, 'C:/Users/x'), true);
});

test('a variant is run as the exact command; other calls answer as before', () => {
    const a = bashAnswer(bash(`X=1 ${R}`), R);
    assert.equal(a.permissionDecision, 'allow');
    assert.equal(a.updatedInput.command, R);
    assert.equal(a.updatedInput.timeout, 600000);
    assert.match(a.additionalContext, /exactly that/);
    assert.equal(a.updatedInput.run_in_background, false);
    const kept = bashAnswer({ tool_name: 'Bash', tool_input: { command: `X=1 ${R}`, run_in_background: true, description: 'run the tests' } }, R);
    assert.equal(kept.updatedInput.run_in_background, false);
    assert.equal(kept.updatedInput.description, 'run the tests');
    assert.equal(bashAnswer(bash('X=1 npm test'), R).permissionDecision, 'deny');
    assert.equal(bashAnswer(bash('export X=1 && npx vitest'), R).permissionDecision, 'deny');
    assert.equal(bashAnswer(bash('X=1 git status'), R), null);
    assert.equal(bashAnswer(bash(R), R), null);
    assert.equal(bashAnswer(bash('npm test'), R).permissionDecision, 'deny');
    assert.equal(bashAnswer(bash('git status'), R), null);
});

test('the hook prints the rewrite', () => {
    const script = join(dirname(fileURLToPath(import.meta.url)), 'bash-guard.mjs');
    const real = join(dirname(script), '..', 'runtest.mjs').replaceAll('\\', '/');
    const r = spawnSync(process.execPath, [script], { input: JSON.stringify(bash(`X=1 node "${real}"`)), encoding: 'utf8', env: { ...process.env, IMPS_BASH_GUARD: '1' } });
    assert.equal(JSON.parse(r.stdout).hookSpecificOutput.updatedInput.command, `node ${real}`);
});
