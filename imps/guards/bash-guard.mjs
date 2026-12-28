#!/usr/bin/env node
// PreToolUse hook for worker's Bash tool. Answers denied test/build commands with a clear reason
// pointing to the runtest command so the imp stops retrying them.
// A test command that only spells runtest another way (env prefix, /c/ path, `cd x &&`, `| tail`) is run as runtest.
// Kill switch: IMPS_BASH_GUARD=0.

import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

export const TOOLCHAIN = /^(?:docker|npm|npx|pnpm|yarn|corepack|python3?|py|pip3?|pytest|mypy|ruff|tsc|vitest|jest|eslint|prettier|playwright|go|cargo)\b/;

const VALUE = `(?:"[^"]*"|'[^']*'|[^\\s"';&|]*)`;
const ASSIGN = new RegExp(`^(?:(?:export|set)\\s+)?[A-Za-z_]\\w*=${VALUE}(?:\\s+|$)`);
// One spelling per path. Only a drive-letter path ignores case; any other may name a different folder.
const samePath = (p) => {
    const s = p.replace(/^["']|["']$/g, '').replaceAll('\\', '/').replace(/^\/([a-z])\//i, '$1:/');
    return /^[a-z]:/i.test(s) ? s.toLowerCase() : s;
};

const folder = (p) => samePath(p).replace(/\/+$/, '');

/** Is this Bash command the runtest command written another way? Imps sent `X=1 node …/runtest.mjs` and `node /c/…` and were refused. */
export function isRuntestForm(command = '', runtest = '', cwd = '') {
    const want = samePath(runtest.replace(/^node\s+/, ''));
    if (!want) return false;
    const cmd = String(command).trim().replace(/^(?:bash|sh)\s+-l?c\s+(["'])(.*)\1$/s, '$2');
    let runs = 0;
    for (let part of cmd.split(/&&|;|\n/).map((p) => p.trim()).filter(Boolean)) {
        // runtest picks its run by the folder it starts in, so only a `cd` that stays there may be dropped.
        const cd = part.match(/^cd\s+(?:\/d\s+)?("[^"]*"|'[^']*'|[^\s|&]+)$/i);
        if (cd) {
            if (!cwd || folder(cd[1]) !== folder(cwd)) return false;
            continue;
        }
        for (let set; (set = part.match(ASSIGN)); part = part.slice(set[0].length)) if (/\$\(|`/.test(set[0])) return false;
        if (!part) continue;
        // Output trimming and extra arguments go: runtest takes none and prints only what matters.
        const m = part.replace(/\s*2>&1/g, '').replace(/(\s*\|\s*(?:tail|head)(?:\s+(?:[-+]?\d+|-[a-z]+))*)+$/, '').match(/^node\s+("[^"]+"|'[^']+'|[^\s"'|<>`$&]+)(?:\s+[\w./\\:=-]+)*$/);
        if (!m || samePath(m[1]) !== want) return false;
        runs++;
    }
    return runs === 1;
}

/** The hook's answer for one call, or null to leave it to the permission rules. */
export function bashAnswer(input = {}, runtest = '') {
    const call = input.tool_input || {};
    if (input.tool_name === 'Bash' && call.command !== runtest && isRuntestForm(call.command, runtest, input.cwd)) {
        return {
            permissionDecision: 'allow',
            updatedInput: { ...call, command: runtest, timeout: 600000, run_in_background: false },
            additionalContext: `This ran as \`${runtest}\`. It takes no arguments or variables: send exactly that next time.`,
        };
    }
    const reason = bashVerdict(input, runtest);
    return reason ? { permissionDecision: 'deny', permissionDecisionReason: reason } : null;
}

/** The reason to refuse a Bash call, or '' to let the normal permission rules decide. */
export function bashVerdict(input = {}, runtest = '') {
    if (input.tool_name !== 'Bash') return '';
    const cmd = String(input.tool_input?.command || '').trim();
    if (!cmd || (runtest && cmd === runtest)) return '';
    // A variable in front does not change what runs: `X=1 npm test` is refused like `npm test`.
    const bare = (p) => { for (let set; (set = p.match(ASSIGN)); p = p.slice(set[0].length)); return p; };
    const parts = cmd.split(/&&|\|\||;|\|/).map((p) => bare(p.trim().replace(/^cd\s+\S+$/, ''))).filter(Boolean);
    if (parts.some((p) => /^sleep\b/.test(p))) return `Don't sleep or wait. Run \`${runtest}\` in the foreground with a Bash timeout of 600000 and read its output.`;
    if (parts.some((p) => TOOLCHAIN.test(p) || (/^node\b/.test(p) && p !== runtest))) return `Denied, and it will be denied every time: tests, lint and type checks run only through \`${runtest}\` (no arguments). It runs this brief's test and lint commands. Run it, read the output, then edit. Nobody will approve other commands.`;
    return '';
}

// Entry point computes runtest path and prints permissionDecision JSON on denial
if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
    if (process.env.IMPS_BASH_GUARD === '0') {
        process.exit(0);
    }
    let answer = null;
    try {
        const runtestPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'runtest.mjs').split('\\').join('/');
        const runtest = `node ${runtestPath}`;
        const input = JSON.parse(await new Promise((resolve) => {
            const chunks = [];
            process.stdin.on('data', (c) => chunks.push(c));
            process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        }));
        answer = bashAnswer(input, runtest);
    } catch (e) {
        // log error to stderr before allowing
        console.error('[bash-guard] stdin parse error:', e);
    }
    if (answer) console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', ...answer } }));
}
