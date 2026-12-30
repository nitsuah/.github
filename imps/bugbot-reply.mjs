// bugbot: asking the model for an auto-fix, and what happens to a reply that cannot be used. The whole reply is kept in a
// local file under the imps home (never posted to GitHub: the repo is public and a reply can quote anything in the diff),
// and a reply that does not parse is asked for once more, told why. Until 2026-12-30 only 200 characters were logged, so
// 35 "empty patch" failures could not be read back (#1109).
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { extractEdits } from './edit-blocks.mjs';
import { extractPatch } from './bugbot-autofix.mjs';

export const KEEP_REPLIES = 40;
export const DECLINED = 'the model declined to fix this';

/** Write one rejected reply under `home` and drop the oldest past `keep`. Returns its path, or undefined: never throws. */
export function saveRejected({ home, pr, reason, metrics = {}, now = new Date(), keep = KEEP_REPLIES }) {
    try {
        const dir = join(home, 'bugbot-rejected');
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const path = join(dir, `${now.toISOString()}_${pr.slug}_${pr.number}.txt`.replace(/[^\w.-]/g, '-'));
        const head = { pr: pr.url, head: pr.headSha, reason, end: metrics.end, served: (metrics.served || []).join(', '), tokens: JSON.stringify(metrics.tokens) };
        writeFileSync(path, `${Object.entries(head).map(([k, v]) => `${k}: ${v}`).join('\n')}\n\n${metrics.finalText || ''}`, { mode: 0o600 });
        for (const old of readdirSync(dir).filter((f) => f.endsWith('.txt')).sort().slice(0, -keep)) rmSync(join(dir, old), { force: true });
        return path;
    } catch {
        return undefined;
    }
}

/** The edits or patch in a reply. A truncated reply may stop between blocks, so only a finished one gives edits. */
export function parseReply(metrics, { useEdits, onlyFile = '' }) {
    const done = metrics.end === 'success';
    const edits = useEdits && done ? extractEdits(metrics.finalText || '', { onlyFile }) : [];
    return { edits, patch: edits.length || !done ? null : extractPatch(metrics.finalText || '') };
}

/** Why a reply holds no fix, or null when it does, or when the model never answered (routerFailed's case). Carries no model text. */
export function parseProblem(metrics, { edits, patch }) {
    if (edits.length || patch) return null;
    if (metrics.end === 'length') return 'the reply was cut off at the length limit';
    const text = String(metrics.finalText || '').trim();
    if (metrics.end !== 'success' || !text) return null;
    if (/<{5,}\s*SEARCH/.test(text)) return 'an edit block could not be read (unfinished, or no FILE line)';
    if (/^```text\b/.test(text)) return DECLINED; // what the prompt asks for when it cannot fix safely
    return 'the reply had no edit block or diff';
}

export const retryPrompt = (prompt, problem, useEdits) => `${prompt}\n\n## Your last reply was not used\n\nReason: ${problem}. Answer again, with no explanation and only ${useEdits
    ? 'complete edit blocks, each with its `FILE:` line, `=======` and `>>>>>>> REPLACE`' : 'one fenced `diff` block'}.`;

/**
 * Ask for the fix, and once more when the reply does not parse. `save(reason, metrics)` keeps the first reply when it is replaced.
 * A second call that gets no answer leaves the first reply as the result, so it still counts as the model's answer.
 */
export async function askForFix({ chat, ask, useEdits, onlyFile, failed, save = () => {} }) {
    let metrics = await chat(ask);
    let parsed = parseReply(metrics, { useEdits, onlyFile });
    const problem = parseProblem(metrics, parsed);
    let retried;
    if (problem && problem !== DECLINED) {
        const again = await chat({ ...ask, prompt: retryPrompt(ask.prompt, problem, useEdits), minutes: 5, maxTokens: metrics.end === 'length' ? ask.maxTokens * 2 : ask.maxTokens });
        if (!failed(again)) {
            retried = { after: problem, reply: save(problem, metrics) };
            metrics = again;
            parsed = parseReply(metrics, { useEdits, onlyFile });
        }
    }
    return { metrics, ...parsed, problem: parseProblem(metrics, parsed), retried };
}
