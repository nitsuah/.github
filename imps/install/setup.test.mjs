import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const ps1 = ['setup.ps1', 'setup-wrappers.ps1'].map((f) => readFileSync(join(__dirname, f), 'utf8')).join('\n'); // setup.ps1 dot-sources the second
const sh = readFileSync(join(__dirname, 'setup.sh'), 'utf8');

test('setup.ps1 contains -AtLogOn', () => {
  assert.match(ps1, /-AtLogOn/);
});

test('the 5-minute task may overlap itself, with a log each (2026-12-03: IgnoreNew left only hourly ticks)', () => {
  assert.match(ps1, /\$w\.Settings\.MultipleInstances = 'Parallel'/);
  const body = ps1.slice(ps1.indexOf('$watchBody = @"'), ps1.indexOf('Set-Content -LiteralPath $watch'));
  assert.match(body, /for %%N in \(label-watch label-watch-2 label-watch-3 label-watch-4\) do if not defined WLOG/);
  assert.equal((body.match(/>> "%WLOG%" 2>&1/g) || []).length, 2);
});

test('setup.ps1 contains PT2M', () => {
  assert.match(ps1, /PT2M/);
});

test('setup.ps1 contains Set-ScheduledTask', () => {
  assert.match(ps1, /Set-ScheduledTask/);
});

test('setup.ps1 does not contain $TaskName-boot', () => {
  assert.doesNotMatch(ps1, /\$TaskName-boot/);
});

test('setup.ps1 does not contain /SC ONSTART', () => {
  assert.doesNotMatch(ps1, /\/SC ONSTART/);
});

test('setup.sh contains @reboot sleep 120 && $HOURLY', () => {
  assert.match(sh, /@reboot sleep 120 && \$HOURLY/);
});
test('setup.ps1 never hard-codes a backslash-quote in a task command (cmd.exe ignores it, so the task silently did nothing)', () => {
  const lines = ps1.split(/\r?\n/).filter((l) => !l.includes('Write-Hint') && /New-ScheduledTaskAction|schtasks .*\/Create/.test(l));
  assert.ok(lines.length >= 3, 'task registration lines not found');
  for (const l of lines) assert.doesNotMatch(l, /\\[`"]/, l);
});
test('setup.ps1 uses a finite repetition duration (TimeSpan.MaxValue is out of range for the task XML)', () => {
  assert.doesNotMatch(ps1, /\[TimeSpan\]::MaxValue/);
});

test('setup.ps1 persists the repeat guard only behind the explicit switch', () => {
  assert.match(ps1, /\[switch\]\$EnableRepeatFailureGuard/);
  assert.match(ps1, /if \(\$EnableRepeatFailureGuard\) \{[\s\S]*?\[Environment\]::SetEnvironmentVariable\('IMPS_REPEAT_FAILURE_GUARD', '1', 'User'\)[\s\S]*?\}/);
  assert.match(ps1, /\$\(if \(\$EnableRepeatFailureGuard\) \{ 'set IMPS_REPEAT_FAILURE_GUARD=1' \} else \{ '' \}\)/);
  assert.equal((ps1.match(/SetEnvironmentVariable\('IMPS_REPEAT_FAILURE_GUARD'/g) || []).length, 1);
});

test('setup.sh generated hourly wrapper enables the guard only for exact value 1', () => {
  const match = sh.match(/cat >"\$HOURLY" <<EOF\n([\s\S]*?)\nEOF/);
  assert.ok(match, 'hourly wrapper heredoc not found');
  const command = 'cat <<EOF\n' + match[1] + '\nEOF';
  const render = (value) => {
    const env = { ...process.env, PATH: process.env.PATH || '/usr/bin', IMPS_HOME_DIR: '/tmp/imps', CODE: '/tmp/code', RUNNER: '/tmp/runner', BRANCH: 'main', WRAPPED_FROM: 'test' };
    if (value === undefined) delete env.IMPS_REPEAT_FAILURE_GUARD;
    else env.IMPS_REPEAT_FAILURE_GUARD = value;
    return execFileSync('bash', ['-c', command], { encoding: 'utf8', env });
  };
  for (const value of [undefined, '', '0', 'false']) {
    assert.doesNotMatch(render(value), /^export IMPS_REPEAT_FAILURE_GUARD=1$/m, String(value));
  }
  assert.match(render('1'), /^export IMPS_REPEAT_FAILURE_GUARD=1$/m);
});
