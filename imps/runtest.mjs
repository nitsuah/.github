#!/usr/bin/env node
// The only test command an imp may run: `node <kit>/imps/runtest.mjs`, no
// arguments. It finds the run whose worktree is the current directory and
// runs that brief's `test:` then `lint:` exactly as written, so the imp never
// needs (or gets) a general `docker run` permission. Exit code 0 only if both pass.
import { spawnSync } from 'node:child_process';
import { openSync, closeSync, fstatSync, readSync, rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolve } from 'node:path';
import { rows, git, loadBrief, gateShell, waitForFreeVolumes } from './runner.mjs';
import { exitHint, isNpmEnotempty } from './lib.mjs';
import { impOutput, hiddenTestError } from './failure-excerpt.mjs';
import { movedCheck } from './moved-check.mjs';
import { failureSite, failureSignature, sameFailureNote } from './failure-site.mjs';
import { memoEnabled, fingerprint, memoPath, readMemo, decide, replayText, writeMemo, replayable } from './runtest-memo.mjs';
import { writeRuntestLog, LOG_DIR } from './runtest-log.mjs';
import { FIXABLE, autofix } from './runtest-format.mjs';
import { deriveFormat } from './lib.mjs';

// Publish this invocation's pending state first, before the run lookup and fingerprinting, so a background
// reader never mistakes the previous invocation's result for this one. The id ties the final result to it.
const INVOCATION = process.pid + '-' + Date.now().toString(36);
const PENDING = 'runtest: running (invocation ' + INVOCATION + ')';
const DONE = 'runtest: done (invocation ' + INVOCATION + ')';
try { writeRuntestLog(process.cwd(), PENDING, {}); } catch (e) { console.error('[runtest] could not write pending state:', e?.message || e); }

// The last 256 KiB of a file (enough for 60 lines of any normal log), without reading the whole thing.
function readTail(path, bytes = 256 * 1024) {
    const fd = openSync(path, 'r');
    try {
        const size = fstatSync(fd).size;
        const start = Math.max(0, size - bytes);
        const buf = Buffer.alloc(size - start);
        readSync(fd, buf, 0, buf.length, start);
        return buf.toString('utf8');
    } finally {
        closeSync(fd);
    }
}

const here = resolve(process.cwd()).replaceAll('\\', '/').toLowerCase();
const run = rows()
    .filter((r) => r.worktree && resolve(r.worktree).replaceAll('\\', '/').toLowerCase() === here && r.brief)
    .pop();
if (!run) {
    const text = `runtest: no imp run uses ${process.cwd()} as its worktree`;
    console.error(text);
    let commonDir;
    try {
        const g = git(run?.worktree || process.cwd(), 'rev-parse', '--git-common-dir');
        if (g.code === 0 && g.out.trim()) commonDir = resolve(g.out.trim());
    } catch (_) {}
    writeRuntestLog(process.cwd(), DONE + '\n' + text, { commonDir });
    process.exit(2);
}
const { meta } = loadBrief(run.brief, run.worktree);
// Nothing changed since the last run: hand back that result instead of running the tests again (runtest-memo.mjs).
const memoOn = memoEnabled() && (meta.test || meta.lint);
let fp = memoOn ? fingerprint(run.worktree, [meta.test || '', meta.lint || '']) : null;
const mpath = fp ? memoPath(run.worktree) : null;
const memo = mpath ? readMemo(mpath) : null;
const seen = decide(memo, fp);
if (seen.replay) {
    const text = replayText(seen);
    console.log(text);
    writeMemo(mpath, { ...memo, repeats: seen.repeats });
    try {
        const commonDir = resolve(git(run.worktree, 'rev-parse', '--git-common-dir').out.trim());
        writeRuntestLog(run.worktree, DONE + '\n' + text, { commonDir });
    } catch (e) { console.error('[runtest] could not write result log:', e?.message || e); }
    process.exit(seen.code);
}
const printed = [];
const say = (line) => { console.log(line); printed.push(line); };
let code = 0;
let infra = false;
const steps = [['test', meta.test], ['lint', meta.lint]];
let formatted = false;
for (let step = 0; step < steps.length; step++) {
    const [name, cmd] = steps[step];
    if (!cmd) continue;
    say(`── ${name}: ${cmd}`);
    // Only the tail is printed: a full vitest/eslint log per re-run is what filled the imps' context and turn budget.
    // Output goes to a file in a private temp directory, not a pipe: no buffer limit can turn a passing command into a failure,
    // the file is created exclusively and owner-only, and only the end is read back.
    const dir = mkdtempSync(join(tmpdir(), 'runtest-'));
    const outPath = join(dir, `${name}.log`);
    let tail = '';
    let status;
    let spawnError;
    let rerun = false;
    try {
        // Bounded to 90 s here: the imp's Bash call has its own timeout, and the gate waits longer.
        waitForFreeVolumes(cmd, { maxMs: 90_000 });
        for (let attempt = 1; attempt <= 2; attempt++) {
            const fd = openSync(outPath, attempt === 1 ? 'wx' : 'w', 0o600);
            const r = spawnSync(cmd, { cwd: run.worktree, shell: gateShell(), stdio: ['ignore', fd, fd], windowsHide: true, env: { ...process.env, MSYS_NO_PATHCONV: '1' } }); // nosemgrep: javascript.lang.security.audit.spawn-shell-true.spawn-shell-true -- runs the brief's own command; that is the tool's job
            closeSync(fd);
            status = r.status;
            spawnError = r.error;
            tail = readTail(outPath);
            if (status === 0 && hiddenTestError(tail)) status = 1;
            // npm ENOTEMPTY (exit 217): another npm is rewriting the shared node_modules volume. Wait and rerun once
            // so the imp does not spend turns "fixing" a race it cannot see (same rule as the gate).
            if (attempt === 1 && process.env.IMPS_ENOTEMPTY_RETRY !== '0' && isNpmEnotempty(status, tail)) {
                console.log(`── ${name}: npm ENOTEMPTY (exit ${status}); waiting 45s and running it once more`);
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 45_000);
                continue;
            }
            if (name === 'lint' && status !== 0 && !formatted && process.env.IMPS_RUNTEST_FORMAT !== '0' && FIXABLE.test(tail)) {
                formatted = true;
                const { files: fixed, problem } = autofix({ wt: run.worktree, baseSha: run.baseSha, cmd: meta.format || deriveFormat(meta.lint), shell: gateShell(), git });
                if (problem) say(`── runtest: the formatter ${problem}.`);
                if (fixed.length) {
                    say(`── runtest ran the repo formatter on ${fixed.join(', ')}. Read a file again before you Edit it, and commit these changes.`);
                    if (memoOn) fp = fingerprint(run.worktree, [meta.test || '', meta.lint || '']);
                    rerun = true;
                }
            }
            break;
        }
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
    // The tests ran on the unformatted files: run everything again on what will be committed.
    if (rerun) {
        step = -1;
        code = 0;
        continue;
    }
    say(impOutput(tail, status));
    say(`── ${name} exit ${status}`);
    const hint = status !== 0 ? exitHint(status, spawnError) : null;
    if (hint) say(`── ${name} hint: ${hint}`);
    if (!replayable(status, { spawnError: !!spawnError })) infra = true;
    if (status !== 0) code = status ?? 1;
}
// The gate's own check for copied code, so the imp hears about it while it can still fix it.
const copied = code === 0 && meta.test ? movedCheck({ wt: run.worktree, baseSha: run.baseSha, allow: String(meta.allow || '').split(','), git }) : '';
if (copied) {
    say(`── ${copied}`);
    code = 1;
}
if (code === 0 && (meta.test || meta.lint)) say('── all checks pass. Commit if you have not, then give your final answer. Do not run this again.');
if (!meta.test && !meta.lint) console.log('runtest: this brief has no test or lint command');
// The last thing the imp reads about a failure: the code it points at. Never let this break the test result.
let sig = '';
let same = 0;
if (code !== 0 && !infra) {
    try {
        const failed = printed.join('\n');
        const site = failureSite(run.worktree, failed);
        if (site) say(site);
        sig = failureSignature(failed);
        same = sig ? (memo?.sig === sig ? (memo.same || 1) + 1 : 1) : 0;
        const again = sameFailureNote(same);
        if (again) say(again);
    } catch (e) { console.error('[runtest] could not point at the failure:', e?.message || e); }
}
// Publish result for background readers regardless of memo eligibility / infra / fingerprint.
const fullText = printed.join('\n').slice(-12_000);
try {
    const commonDir = resolve(git(run.worktree, 'rev-parse', '--git-common-dir').out.trim());
    writeRuntestLog(run.worktree, DONE + '\n' + fullText, { commonDir });
} catch (e) { console.error('[runtest] could not write result log:', e?.message || e); }
// Store this result only if the tree is still what was tested (a test that rewrites files is never replayed).
if (mpath && !infra && fingerprint(run.worktree, [meta.test || '', meta.lint || '']) === fp) {
    writeMemo(mpath, { fp, code, output: fullText, runs: (memo?.runs || 0) + 1, repeats: memo?.fp === fp ? memo.repeats || 0 : 0, sig, same });
}
process.exit(code);
