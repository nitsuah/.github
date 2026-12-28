// Briefs that spell out their edits (`In \`file\`, find: ~~~ … ~~~ and replace it with: ~~~ … ~~~`, `Create \`file\` with exactly
// this content: ~~~ … ~~~`) get those edits applied by code; a model retyping them only adds mistakes. When they are all the
// brief asks for and its test passes, the run is done without a model. Otherwise the imp starts from the edited files and
// does the rest, usually the tests. Kill switch: IMPS_APPLY_LANE=0.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { applyEdits } from './edit-blocks.mjs';
import { isTestFile } from './git-paths.mjs';
import { briefShell } from './imp-worktree.mjs';
import { moveRun } from './move-lane.mjs';
import { git } from './runner.mjs';

// Blank lines around a block are fine: one after "exactly this content:" sent farm-3j#576 to a model for 61 turns (2026-12-27).
const STEP = /^\d+\. (?:In `([^`\n]+)`, find:\n\s*?^~~~[^\n]*\n([\s\S]*?)\n~~~[ \t]*\n\s*?(?:^and replace it with:\n\s*?^~~~[^\n]*\n([\s\S]*?)\n~~~|^and delete it\.)|Create `([^`\n]+)` with exactly this content:\n\s*?^~~~[^\n]*\n([\s\S]*?)\n~~~)[ \t]*$/gm;
const TEST = /\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)test_\w+\.py$|_test\.py$|(?:^|\/)tests?\//;

/** { edits, creates, complete }: the exact steps, and whether they are everything the brief asks for. */
export function exactSteps(body = '') {
    const text = String(body).replace(/\r\n/g, '\n'), edits = [], creates = [];
    const rest = text.replace(STEP, (_, file, search, replace, create, content) => {
        if (create) creates.push({ file: create, content: `${content}\n` });
        else edits.push({ file, search, replace: replace ?? '' });
        return '';
    });
    const testWritten = [...edits, ...creates].some((e) => TEST.test(e.file));
    return { edits, creates, complete: !/^\d+\. /m.test(rest) && (testWritten || !/^## Tests\b/m.test(rest)) };
}

/** Numbers of the steps in "## The fix" that show a code block no code can apply, so a model retypes it. */
export function retypedSteps(body = '') {
    const fix = (String(body).replace(/\r\n/g, '\n').match(/^## The fix\b[^\n]*\n([\s\S]*)/m) || [])[1] || '';
    return fix.replace(STEP, '').split(/^(?=\d+\. )/m).filter((s) => /^\d+\. /.test(s) && /^~~~/m.test(s.split(/^## /m)[0])).map((s) => Number.parseInt(s, 10));
}

/** Applies the steps in the worktree. Returns { complete, files } or null when there are none or one does not fit (nothing is changed then). */
export function applySteps({ wt, meta, body, log }) {
    const { edits, creates, complete } = exactSteps(body);
    if (!edits.length && !creates.length) return null;
    const allowed = new Set(String(meta.allow || '').split(',').map((s) => s.trim()).filter(Boolean));
    const read = (f) => (existsSync(join(wt, f)) ? readFileSync(join(wt, f), 'utf8') : null);
    const r = edits.length ? applyEdits(edits, read, { allowed }) : { ok: true, files: {} };
    const clash = creates.find((c) => !allowed.has(c.file) || c.file.includes('..') || read(c.file) !== null)?.file;
    const bad = !r.ok ? r.reason : clash && `cannot create ${clash}: ${allowed.has(clash) ? 'it already exists' : 'not in allow:'}`;
    if (bad) { log(`apply lane: not used (${bad})`); return null; }
    const files = { ...r.files, ...Object.fromEntries(creates.map((c) => [c.file, c.content])) };
    for (const [f, text] of Object.entries(files)) { mkdirSync(dirname(join(wt, f)), { recursive: true }); writeFileSync(join(wt, f), text); }
    log(`apply lane: ${edits.length} edit(s) and ${creates.length} new file(s) applied${complete ? '' : '; the imp does the rest'}`);
    return { complete, testWritten: creates.some((c) => isTestFile(c.file)), files: Object.keys(files) };
}

/** Everything code can do before the model: { metrics } when the run is finished, else { note } to add to the imp's prompt. */
export async function codeLanes({ wt, meta, body, env = process.env, log = console.log, shell = briefShell, move = moveRun }) {
    const moved = await move({ wt, meta, body });
    if (moved) return { metrics: moved, note: '' };
    const t0 = Date.now(), done = env.IMPS_APPLY_LANE === '0' ? null : applySteps({ wt, meta, body, log });
    if (!done) return { note: '' };
    let failed = '';
    if (done.complete && meta.test) {
        const p = shell(wt, meta.test, 10 * 60_000);
        if (p.status === 0) {
            for (const f of done.files) git(wt, 'add', '--', f);
            const c = git(wt, 'commit', '-q', '-m', `imp: apply the exact change for #${meta.issue}\n\nRefs #${meta.issue}\n\nCo-Authored-By: 9router imp <noreply@anthropic.com>`);
            if (!c.code) return { note: '', metrics: { end: 'script', isError: false, turns: 0, toolTurns: 0, toolErrors: 0, tools: {}, served: [], durationMs: Date.now() - t0, finalText: `Applied the brief's exact edits to ${done.files.join(', ')}; its test passes.`, unmetered: true, applyLane: { files: done.files.length } } };
            failed = ' The commit was refused, probably by a hook; run `git commit` to see why.';
        } else failed = ' The test still fails with them: run it, and fix what it reports.';
    }
    const keep = done.testWritten ? ' The new test file is finished: do not change it.' : '';
    return { note: `\n\nNote: the runner has already applied the exact edits this brief lists, to ${done.files.map((f) => `\`${f}\``).join(', ')}. Do not make them again; \`git diff\` shows them.${keep}${failed || ` Do the remaining steps${keep ? '' : ' (the tests)'}, run the test until it passes and commit everything.`}` };
}
