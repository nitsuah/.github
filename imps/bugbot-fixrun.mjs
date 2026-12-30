// bugbot's auto-fix run: one 9router call for a patch or edit blocks, applied in a fresh clone of the PR branch,
// focused sibling tests, then a normal push. Split from bugbot.mjs; the gate (canAutoFix) and the attempt log stay with the caller.
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOME, sh, git, chat } from './runner.mjs';
import { editBlocksEnabled, applyEdits } from './edit-blocks.mjs';
import { askForFix, saveRejected } from './bugbot-reply.mjs';
import { DEFAULT_MODEL } from './job-model.mjs';
import { canAutoFix, patchStats, promptFindings } from './bugbot-lib.mjs';
import { o, log, gh } from './bugbot-ctx.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

function cheapTests(dir, files) {
    return [...new Set((files || []).flatMap((f) => { const s = f.replace(/\.[^.]+$/, ''); return [`${s}.test.mjs`, `${s}.test.js`]; }))].filter((rel) => existsSync(join(dir, rel)));
}

/** The file every finding names, or '' when they name none or several. A model often drops the FILE line of an otherwise right edit. */
export const singleFile = (findings = []) => {
    const files = new Set(findings.map((x) => x.file || ''));
    return files.size === 1 ? [...files][0] : '';
};

/** Did the model or the router fail to answer, as opposed to answering with something that could not be used? */
export const routerFailed = ({ end, finalText } = {}) => !end || /^(timeout|chat-error|http-(402|408|429|5\d\d))$/.test(end) || (end === 'success' && !String(finalText || '').trim());

export async function applyAutoFix(pr, findings, prPaths, defaultBranch) {
    log({ event: 'bugbot-autofix-attempt', pr: pr.url, sha: pr.headSha });
    const diff = gh(['pr', 'diff', String(pr.number), '-R', pr.slug]).out || '';
    const asked = promptFindings(findings || [], prPaths);
    const list = asked
        .map((f) => `- **${f.severity}** \`${f.file}:${f.line || '?'}\` ${f.title}\n  ${String(f.detail || '').slice(0, 800)}`).join('\n');
    const useEdits = editBlocksEnabled(); // picks both the prompt and the parser
    const prompt = `${readFileSync(join(HERE, useEdits ? 'BUGBOT-FIX.md' : 'BUGBOT-FIX-DIFF.md'), 'utf8')}\n\n## Findings\n\n${list}\n\n## The diff (head ${pr.headSha})\n\n\`\`\`diff\n${diff.slice(0, 60_000)}\n\`\`\``;
    const ask = { model: DEFAULT_MODEL, maxTokens: 8000, minutes: 8, stream: true, prompt };
    const save = (reason, m) => saveRejected({ home: HOME, pr, reason, metrics: m });
    // Edit blocks first (exact SEARCH/REPLACE, applied in code); a unified diff stays accepted as the fallback.
    let { metrics, edits, patch, problem, retried } = await askForFix({ chat, ask, useEdits, onlyFile: singleFile(asked), failed: routerFailed, save });
    if (retried) log({ event: 'bugbot-autofix-retry', pr: pr.url, sha: pr.headSha, ...retried });
    const format = edits.length ? 'edits' : 'diff';
    // A cut-off or unparseable reply has neither edits nor a patch: pass '' so it is refused as empty (null means "edits, no patch yet").
    const check = canAutoFix({ fork: false, isDefaultBranch: false, findings, prPaths, patch: edits.length ? null : patch || '', attemptsThisHead: 0, attemptsToday: 0 });
    if (!check.ok) {
        const outage = routerFailed(metrics);
        const reason = (check.reason === 'empty patch' && problem) || check.reason;
        const reply = outage ? undefined : save(reason, metrics);
        log({ event: 'bugbot-autofix-failed', pr: pr.url, sha: pr.headSha, reply, reason, format, served: metrics.served, tokens: metrics.tokens, outage: outage || undefined, end: metrics.end, said: String(metrics.finalText || '').trim().slice(0, 200) || undefined });
        return { ok: false, reason: outage ? `no reply from the model (${metrics.end || 'cut off'})` : reason, outage };
    }
    if (!pr.headRef || pr.headRef === defaultBranch) return { ok: false, reason: 'default branch' };
    const dir = mkdtempSync('/tmp/bugbot-fix-XXXXXX');
    const fail = (reason) => { log({ event: 'bugbot-autofix-failed', pr: pr.url, sha: pr.headSha, reason, format, reply: save(reason, metrics) }); return { ok: false, reason }; };
    try {
        const clone = gh(['repo', 'clone', pr.slug, dir, '--', '--depth', '1', '--branch', pr.headRef]);
        if (clone.code) return fail(`clone failed: ${clone.err.slice(0, 120)}`);
        if ((git(dir, 'rev-parse', '--abbrev-ref', 'HEAD').out || '') === defaultBranch) return fail('default branch');
        if (edits.length) {
            // Resolve every path and keep it inside the clone, so a symlink named like a PR file can't reach outside.
            const root = realpathSync(dir);
            const inClone = (f) => { try { const p = realpathSync(join(dir, f)); return p.startsWith(root + sep) ? p : null; } catch { return null; } };
            const read = (f) => { const p = inClone(f); try { return p ? readFileSync(p, 'utf8') : null; } catch { return null; } };
            const res = applyEdits(edits, read, { allowed: new Set(prPaths), resolve: inClone });
            if (!res.ok) return fail(`edits not applied: ${res.reason}`);
            for (const [f, text] of Object.entries(res.files)) { const p = inClone(f); if (!p) return fail(`edits not applied: ${f} resolves outside the clone`); writeFileSync(p, text); }
            patch = git(dir, 'diff').out || '';
            const after = canAutoFix({ fork: false, isDefaultBranch: false, findings, prPaths, patch, attemptsThisHead: 0, attemptsToday: 0 });
            if (!after.ok) return fail(after.reason);
        } else {
            writeFileSync(join(dir, '.bugbot.patch'), patch);
            let applied = git(dir, 'apply', '--whitespace=nowarn', '.bugbot.patch');
            // Miscounted hunk headers are the usual "corrupt patch"; --recount rebuilds them from the body.
            if (applied.code) applied = git(dir, 'apply', '--recount', '--whitespace=nowarn', '.bugbot.patch');
            rmSync(join(dir, '.bugbot.patch'), { force: true });
            if (applied.code) return fail(`apply failed: ${applied.err.slice(0, 120)}`);
        }
        const tests = cheapTests(dir, patchStats(patch).files);
        if (tests.length && sh('node', ['--test', ...tests], { cwd: dir }).code) return fail('focused tests failed');
        git(dir, 'add', '-u');
        if (git(dir, 'commit', '-m', `fix: bugbot auto-fix on ${pr.slug}#${pr.number}`).code) return fail('nothing to commit');
        const push = git(dir, 'push', 'origin', `HEAD:${pr.headRef}`);
        if (push.code) return fail(`push failed: ${push.err.slice(0, 120)}`);
        log({ event: 'bugbot-autofix', pr: pr.url, sha: pr.headSha, format, files: patchStats(patch).files, lines: patchStats(patch).lines, tests: tests.length || undefined, served: metrics.served, tokens: metrics.tokens });
        return { ok: true };
    } finally { try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } }
}
