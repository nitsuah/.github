#!/usr/bin/env node
// PreToolUse hook for worker's Bash tool. Answers denied test/build commands with a clear reason
// pointing to the runtest command so the imp stops retrying them.
// Kill switch: IMPS_BASH_GUARD=0.

import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

export const TOOLCHAIN = /^(?:docker|npm|npx|pnpm|yarn|corepack|python3?|py|pip3?|pytest|mypy|ruff|tsc|vitest|jest|eslint|prettier|playwright|go|cargo)\b/;

/** The reason to refuse a Bash call, or '' to let the normal permission rules decide. */
export function bashVerdict(input = {}, runtest = '') {
    if (input.tool_name !== 'Bash') return '';
    const cmd = String(input.tool_input?.command || '').trim();
    if (!cmd || (runtest && cmd === runtest)) return '';
    const parts = cmd.split(/&&|\|\||;|\|/).map((p) => p.trim().replace(/^cd\s+\S+$/, '')).filter(Boolean);
    if (parts.some((p) => /^sleep\b/.test(p))) return `Don't sleep or wait. Run \`${runtest}\` in the foreground with a Bash timeout of 600000 and read its output.`;
    if (parts.some((p) => TOOLCHAIN.test(p) || (/^node\b/.test(p) && p !== runtest))) return `Denied, and it will be denied every time: tests, lint and type checks run only through \`${runtest}\` (no arguments). It runs this brief's test and lint commands. Run it, read the output, then edit. Nobody will approve other commands.`;
    return '';
}

// Entry point computes runtest path and prints permissionDecision JSON on denial
if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
    if (process.env.IMPS_BASH_GUARD === '0') {
        process.exit(0);
    }
    let reason = '';
    try {
        const runtestPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'runtest.mjs').split('\\').join('/');
        const runtest = `node ${runtestPath}`;
        const input = JSON.parse(await new Promise((resolve) => {
            const chunks = [];
            process.stdin.on('data', (c) => chunks.push(c));
            process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        }));
        reason = bashVerdict(input, runtest);
    } catch (e) {
        // log error to stderr before allowing
        console.error('[bash-guard] stdin parse error:', e);
    }
    if (reason) {
        console.log(JSON.stringify({
            hookSpecificOutput: {
                hookEventName: 'PreToolUse',
                permissionDecision: 'deny',
                permissionDecisionReason: reason
            }
        }));
    }
}
