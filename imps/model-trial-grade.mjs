// Grading for the model trial (model-trial.mjs): fixture repos, the code checks (run only in Docker, no network),
// the review checks and the verdict. No model judges anything here.
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseReview } from './review-parse.mjs';
import { CODING_TASKS, REVIEW_TASKS } from './model-trial-tasks.mjs';

/** `code` needs this many of the 5 coding tasks: one miss is run-to-run noise, two are a model that fails too many briefs. */
export const CODING_MIN_PASS = 4;
/** `review` needs every review task: a reviewer that misses a plain bug, or invents one, is worse than none. */
export const VERDICTS = {
    code: { exit: 0, next: 'This machine may run imps (and reviews and briefs).' },
    review: { exit: 3, next: 'Use this model for reviews and briefs only, not for imps.' },
    none: { exit: 4, next: 'Do not give this model work; try another model.' },
};

/** 'code' | 'review' | 'none' once the results so far settle it, else null. Results are { id, status: 'pass'|'fail'|... }. */
export function verdictOf(results) {
    const count = (tasks, status) => tasks.filter((t) => results.some((r) => r.id === t.id && r.status === status)).length;
    if (count(CODING_TASKS, 'pass') >= CODING_MIN_PASS) return 'code';
    if (count(CODING_TASKS, 'fail') <= CODING_TASKS.length - CODING_MIN_PASS) return null;
    if (count(REVIEW_TASKS, 'fail')) return 'none';
    return count(REVIEW_TASKS, 'pass') === REVIEW_TASKS.length ? 'review' : null;
}

const git = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=model-trial', '-c', 'user.email=trial@localhost',
    '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();

export function write(dir, files = {}) {
    for (const [path, body] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), body);
    }
}

/** A fresh git repo holding the task's files; returns the base commit. */
export function materialize(task, dir) {
    write(dir, task.files);
    git(dir, 'init', '-q');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'fixture');
    return git(dir, 'rev-parse', 'HEAD');
}

export const changedFiles = (dir, base) => [...new Set([git(dir, 'diff', '--name-only', base), git(dir, 'ls-files', '--others', '--exclude-standard')]
    .join('\n').split('\n').filter((f) => f && !f.startsWith('.imp/')))];

/** The shell line that tests a read-only mount of a fixture on a copy of it. */
export const TEST_SH = 'cp -r /s/. /tmp/w && cd /tmp/w && timeout 60 node --test';

/** `node --test` on model-written code, only ever in a container with no network. Rejects when Docker itself fails. */
export const dockerTest = (dir) => new Promise((done, fail) => {
    execFile('docker', ['run', '--rm', '--network', 'none', '--memory', '512m', '-v', `${dir}:/s:ro`, 'node:22', 'sh', '-c', TEST_SH],
        { windowsHide: true, timeout: 180_000, maxBuffer: 8 << 20 }, (e) => {
            if (e && (e.killed || typeof e.code !== 'number' || e.code === 125)) fail(new Error(`docker run failed: ${e.message.slice(0, 300)}`));
            else done(!e);
        });
});

const no = (reason) => ({ pass: false, reason });

/** Grade what a run left in `dir`: only allowed files changed, endings kept, the tests pass, and a new test really tests. */
export async function gradeCoding(task, dir, base, { test = dockerTest } = {}) {
    const changed = changedFiles(dir, base);
    if (!changed.length) return no('no file changed');
    const outside = changed.filter((f) => !task.allow.includes(f));
    if (outside.length) return no(`changed outside scope: ${outside.join(', ')}`);
    if (task.crlf && /(^|[^\r])\n/.test(readFileSync(join(dir, task.crlf), 'utf8'))) return no(`CRLF lost in ${task.crlf}`);
    if (task.newTest) {
        if (!changed.includes(task.newTest)) return no(`${task.newTest} not created`);
        const before = mkdtempSync(`${dir}-before-`);
        try {
            write(before, { ...task.files, [task.newTest]: readFileSync(join(dir, task.newTest), 'utf8') });
            if (await test(before)) return no('the new test also passes without the fix');
        } finally { rmSync(before, { recursive: true, force: true }); }
    }
    write(dir, task.hidden);
    return (await test(dir)) ? { pass: true, reason: 'tests pass' } : no('tests fail');
}

/** A planted bug must be reported as blocker or major at its file and line (±2); a clean diff must have no finding. */
export function gradeReview(task, text) {
    const rv = parseReview(text);
    if (rv.error) return no(rv.error);
    if (!task.bug) return rv.findings.length ? no(`finding on a clean diff: ${rv.findings[0].title.slice(0, 80)}`) : { pass: true, reason: 'no findings' };
    const hit = rv.findings.some((f) => ['blocker', 'major'].includes(f.severity) && f.file.endsWith(task.bug.file) && Math.abs(f.line - task.bug.line) <= 2);
    return hit ? { pass: true, reason: 'planted bug found' } : no(rv.findings.length ? 'planted bug not at file/line as blocker or major' : 'planted bug missed');
}
