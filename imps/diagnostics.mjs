// Why a run failed: secret redaction, output tails, test/lint diagnostics, exit hints and the failure point.
// Pure.
// Moved out of lib.mjs unchanged (pure move); lib.mjs re-exports the public names.
import { basename, isAbsolute, relative, resolve, sep, win32 } from 'node:path';

// Test output can echo credentials (a failed assertion that prints a request, a .env dump). Blank the common
// shapes before anything is stored or posted; this is a safety net, not a guarantee.
export function redactSecrets(text = '') {
    return String(text)
        .replace(/\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{16,}/g, '[redacted]')
        .replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, '[redacted]')
        .replace(/\bsk-[A-Za-z0-9_-]{16,}/g, '[redacted]')
        .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[redacted]')
        .replace(/\b([A-Z][A-Z0-9_]*_(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD))(\s*[:=]\s*)(?!\[redacted\])("[^"\n]*"|'[^'\n]*'|[^\s,;&]+)/g, '$1$2[redacted]')
        .replace(/\bBearer\s+[A-Za-z0-9._~+\/=-]{12,}/gi, 'Bearer [redacted]')
        .replace(/\b([A-Za-z0-9_.-]*(?:token|secret|passw(?:or)?d|api[_-]?key|authorization))(["']?\s*[:=]\s*)(?!\[redacted\])("[^"\n]*"|'[^'\n]*'|[^\s,;&]+)/gi, '$1$2[redacted]');
}

// The gate only kept `tests exit 1`, never why, so a repeating failure could not be diagnosed afterwards.
// Keep the tail of the output (ANSI stripped, cut at a line boundary) in the local ledger.
// Full tail posting is opt-in via IMPS_COMMENT_OUTPUT=1; passing steps remain silent.
export function tailOutput(text = '', max = 2000) {
    const plain = redactSecrets(String(text)).replace(/\u001b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b[\\])?)/g, '').replace(/\r/g, '').trim();
    if (plain.length <= max) return plain;
    const cut = plain.slice(-max);
    const nl = cut.indexOf('\n');
    return (nl > -1 && nl < cut.length - 1 ? cut.slice(nl + 1) : cut).trim();
}

/** A comment fragment with the failing command's output, or '' when there is none or the step passed. */
export function outputSection(label, exit, tail, max = 900) {
    if (!exit || !tail) return '';
    return `\n\n${label} output (tail):\n\`\`\`\n${tailOutput(tail, max).replace(/\`\`\`/g, "'''")}\n\`\`\``;
}

/** The last `n` lines of command output, with a marker for what was cut, so a re-run does not flood an imp's context. */
export function lastLines(text = '', n = 60) {
    const lines = String(text).replace(/\r/g, '').replace(/\n+$/, '').split('\n');
    if (lines.length <= n) return lines.join('\n');
    return `... ${lines.length - n} earlier lines omitted\n${lines.slice(-n).join('\n')}`;
}

// ── failure diagnostic extractor ────────────────────────────────────────────
// Recognizes known test/lint output shapes and returns a bounded summary.
// Never invents a cause; unknown output is explicitly unavailable.
export function extractFailureDiagnostic(output = '', runId = '', worktree = '') {
    // Strip ANSI before redacting: a token split by a colour sequence would otherwise slip past
    // redactSecrets and be reassembled when the sequence is removed.
    const stripped = String(output || '')
        .replace(/\u001b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b[\\])?)/g, '')
        .replace(/\r/g, '');
    const plain = String(sanitizeDiagnostic({ output: stripped }, worktree).output || '');
    if (!plain.trim()) return { kind: 'unknown', runId, note: 'diagnostic summary unavailable' };

    // Brief error: vitest's own no-collection line means the test path wasn't collected. Not anchored to the first
    // line (vitest prints its RUN banner, and docker/npm print noise, before it); the full vitest phrase keeps other output out.
    if (/^[ \t]*No test files found, exiting with code \d+/im.test(plain)) return { kind: 'brief', runId, test: '', error: 'test path not collected (No test files found): fix the brief test: command' };

    // Node TAP / Vitest: strip terminal colors before matching anchored output.
    // Vitest indents its FAIL lines (" FAIL  file > suite > test"), so allow leading whitespace.
    const tapFail = plain.match(/^[ \t]*(?:not ok \d+ - |FAIL\s+.+ > )(.+)$/m);
    if (tapFail) {
        const assertion = /\bAssertionError\b|\bERR_ASSERTION\b|\bassert(?:ion)?\s+(?:failed|failure|error)\b/i.test(plain);
        return {
            kind: 'test',
            runId,
            test: tapFail[1].slice(0, 120),
            error: assertion ? 'assertion failure' : 'test failure',
        };
    }

    // Vitest suite/error summary: "FAIL file.test.ts" or similar.
    const vitestFail = plain.match(/^[ \t]*FAIL\s+(\S+)/m);
    if (vitestFail) return { kind: 'test', runId, test: vitestFail[1].slice(0, 120), error: 'test failure' };

    // Playwright: "  1) [chromium] › tests/x.spec.js:12:5 › suite › test ───" or the
    // "N failed" summary line "    [chromium] › tests/x.spec.js:12:5 › suite › test".
    // The "[project] ›" prefix is omitted when the project has no name.
    const playwrightFail = plain.match(/^[ \t]*(?:\d+\)[ \t]+)?(?:\[[^\]\n]+\][ \t]+›[ \t]+)?\S+:\d+:\d+[ \t]+›[ \t]+(.+?)(?:[ \t]+─+)?[ \t]*$/m);
    if (playwrightFail) {
        // Classify only the selected failure's block: it ends at the next "N) " header or the "N failed" summary.
        const rest = plain.slice(playwrightFail.index + playwrightFail[0].length);
        const end = rest.search(/^[ \t]*(?:\d+\)[ \t]+\S|\d+ failed\b)/m);
        const assertion = /^\s*Error: expect\(/m.test(end < 0 ? rest : rest.slice(0, end));
        return { kind: 'test', runId, test: playwrightFail[1].slice(0, 120), error: assertion ? 'assertion failure' : 'test failure' };
    }

    // ESLint: "error  'x' is defined but never used  no-unused-vars".
    const eslintMatch = plain.match(/^\s*\d+:\d+\s+(error|warning)\s+(.+?)\s{2,}(\S+)$/m);
    if (eslintMatch) {
        const [, severity, message, rule] = eslintMatch;
        return { kind: 'lint', runId, rule: rule.slice(0, 60), severity: severity.slice(0, 10) };
    }

    // ESLint compact: "path/file.js:1:1 error 'x' is defined but never used no-unused-vars".
    const eslintCompact = plain.match(/^(.+?):\d+:\d+\s+(error|warning)\s+(.+?)\s+(\S+)$/m);
    if (eslintCompact) {
        const [, file, severity, message, rule] = eslintCompact;
        return { kind: 'lint', runId, file: file.slice(0, 80), rule: rule.slice(0, 60), severity: severity.slice(0, 10) };
    }

    const prettierMatch = plain.match(/(Insert|Delete|Replace)\s+[•·→]/);
    if (prettierMatch) return { kind: 'lint', runId, tool: 'prettier', issue: prettierMatch[1].toLowerCase() };
    if (/Code style issues found/i.test(plain)) return { kind: 'lint', runId, tool: 'prettier', issue: 'style' };

    // An exit code alone is not a diagnostic.
    if (/exit code \d+/i.test(plain)) return { kind: 'unknown', runId, note: 'diagnostic summary unavailable' };
    return { kind: 'unknown', runId, note: 'diagnostic summary unavailable' };
}

function normalizeDiagnosticPath(value, worktree) {
    const windowsAbsolute = /^[A-Za-z]:[\\/]/.test(value);
    const posixAbsolute = value.startsWith('/') && !value.startsWith('//');
    if (!windowsAbsolute && !posixAbsolute) return value;

    if (typeof worktree === 'string' && worktree.trim()) {
        try {
            const normalized = windowsAbsolute
                ? win32.relative(win32.resolve(worktree), win32.resolve(value))
                : relative(resolve(worktree), resolve(value));
            const outside = windowsAbsolute
                ? normalized === '..' || normalized.startsWith('..' + win32.sep) || win32.isAbsolute(normalized)
                : normalized === '..' || normalized.startsWith('..' + sep) || isAbsolute(normalized);
            if (!outside) return normalized ? normalized.split(/[\\/]/).join('/') : '[repo-root]';
        } catch {
            // Fall through to a basename-only external path.
        }
    }

    const fileName = windowsAbsolute ? win32.basename(value) : basename(value);
    return '<path>';
}

// Redact secret-like strings and normalize absolute paths before any issue comment.
const absolutePathPattern = /(?<![A-Za-z0-9_.:/\\-])(?:[A-Za-z]:[\\/][^\\/\s:]+(?:[\\/][^\\/\s:]+)*|\/(?:[^/\s:]+\/)*[^/\s:]+)/g;
export function sanitizeDiagnostic(diag, worktree = '') {
    if (!diag || typeof diag !== 'object') return diag;
    const out = { ...diag };
    for (const key of Object.keys(out)) {
        if (typeof out[key] === 'string') {
            out[key] = redactSecrets(out[key]).replace(absolutePathPattern, (value) => normalizeDiagnosticPath(value, worktree));
        }
    }
    return out;
}

function diagnosticAtom(value) {
    // Redact again at post time: ledger rows written before redact-after-strip may hold a raw token.
    return redactSecrets(String(value))
        .replace(/[\r\n\t]+/g, ' ')
        .replace(/\s+/g, ' ')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/[\\\x60*_{}\[\]()#+.!|~]/g, '\\$&')
        .replace(/@/g, '&#64;')
        .slice(0, 120);
}

export function formatFailureDiagnostic(diag) {
    if (!diag || typeof diag !== 'object') return 'diagnostic summary unavailable';
    if (diag.kind === 'test') {
        const parts = [];
        if (diag.test) parts.push('test="' + diagnosticAtom(diag.test) + '"');
        if (diag.error) parts.push('error="' + diagnosticAtom(diag.error) + '"');
        return parts.join(' ') || 'test failure';
    }
    if (diag.kind === 'lint') {
        const parts = [];
        if (diag.rule) parts.push('rule="' + diagnosticAtom(diag.rule) + '"');
        if (diag.severity) parts.push(diagnosticAtom(diag.severity));
        if (diag.tool) parts.push('tool="' + diagnosticAtom(diag.tool) + '"');
        if (diag.file) parts.push('file="' + diagnosticAtom(diag.file) + '"');
        if (diag.issue) parts.push('issue="' + diagnosticAtom(diag.issue) + '"');
        return parts.join(' ') || 'lint failure';
    }
    if (diag.kind === 'brief') {
        const parts = [];
        if (diag.error) parts.push('error="' + diagnosticAtom(diag.error) + '"');
        return parts.join(' ') || 'brief error';
    }
    return 'diagnostic summary unavailable';
}

export function failureDiagnosticSummary(gate) {
    const parts = [];
    // Ledger rows written before testExit was recorded carry the exit only on the step end
    // (gate.testEnd.exitCode); an explicit null still means "not run".
    const exitOf = (exit, end) => exit === undefined ? end?.exitCode : exit;
    const failedStep = (exit, end) => exit != null ? exit !== 0 : Boolean(end?.signal || end?.error);
    const testDiag = failedStep(exitOf(gate?.testExit, gate?.testEnd), gate?.testEnd) ? gate?.testEnd?.diagnostic : null;
    const lintDiag = failedStep(exitOf(gate?.lintExit, gate?.lintEnd), gate?.lintEnd) ? gate?.lintEnd?.diagnostic : null;
    if (testDiag?.kind === 'test') parts.push('test: ' + formatFailureDiagnostic(testDiag));
    if (lintDiag?.kind === 'lint') parts.push('lint: ' + formatFailureDiagnostic(lintDiag));
    if (testDiag?.kind === 'brief') parts.push('brief: ' + formatFailureDiagnostic(testDiag));
    // No parsed diagnostic: a known exit code still says what kind of failure it was (127, 125, 137, 217).
    for (const [name, exit, diag] of [['test', exitOf(gate?.testExit, gate?.testEnd), testDiag], ['lint', exitOf(gate?.lintExit, gate?.lintEnd), lintDiag]]) {
        // A brief diagnostic is rendered for the test step only; a lint step keeps its exit hint (e.g. 127).
        if (diag?.kind === name || (name === 'test' && diag?.kind === 'brief') || exit == null || exit === 0) continue;
        const hint = exitHint(exit);
        if (hint) parts.push(`${name}: ${hint}`);
    }
    if (!parts.length) return '\n\n**Diagnostic summary unavailable** — run ID retained for debugging.';
    return '\n\n**Diagnostic summary (untrusted command output):**\n' + parts.map((part) => '- ' + part).join('\n');
}


// npm exits 217 (256 - 39) on ENOTEMPTY: a second `npm ci` on the shared imp-nm-<repo> volume (24 gate failures, 2026-11-17..12-01).
export const NPM_ENOTEMPTY_EXIT = 217;
/** The shared `imp-nm-*` named volumes a brief command mounts (`-v imp-nm-vigil:/app/node_modules`). */
export function nmVolumes(cmd = '') {
    return [...new Set([...String(cmd).matchAll(/(?:-v|--volume|--mount\s+\S*source=)\s*=?\s*["']?(imp-nm-[A-Za-z0-9_.-]+)(?=[:,"'\s])/g)].map((m) => m[1]))];
}

/** True when a test/lint step failed on npm's ENOTEMPTY race rather than on the code. */
export function isNpmEnotempty(status, output = '') {
    return status === NPM_ENOTEMPTY_EXIT || (status !== 0 && status != null && /\bENOTEMPTY\b/.test(String(output)));
}

/** One-line reading of a test/lint exit the imp would otherwise guess at (friction #20-#28: exit-only failures with no first diagnostic). */
export function exitHint(status, error) {
    if (error) return `could not start the command: ${error.code || ''} ${error.message}`.replace(/\s+/g, ' ').trim();
    if (status == null) return 'the command was killed by a signal or timeout; no exit code';
    if (status === 127) return 'exit 127 = command not found: check the executable name and that the tool/image exists; this is not a test assertion';
    if (status === 126) return 'exit 126 = command found but not executable (permissions or wrong platform)';
    if (status === 125) return 'exit 125 = docker itself failed (daemon down, bad flag or mount), not the tests';
    if (status === 137) return 'exit 137 = killed (out of memory or docker stop)';
    if (status === NPM_ENOTEMPTY_EXIT) return 'exit 217 = npm ENOTEMPTY (errno -39): another npm process was changing the shared node_modules volume (often a container left running after a timed-out command); not a test assertion';
    return null;
}

/** Where a failed run stopped, from the ledger row alone: router | explore | commit | test | lint | scope | unknown, plus why. */
export function failurePoint(row = {}) {
    const m = row.metrics || {};
    const g = row.gate || {};
    const reasons = Array.isArray(g.reasons) ? g.reasons : [];
    const served = Array.isArray(m.served) ? m.served : [];
    const tools = m.tools || {};
    const reads = (tools.Read || 0) + (tools.Grep || 0) + (tools.Glob || 0) + (tools.LS || 0);
    const edits = (tools.Edit || 0) + (tools.Write || 0) + (tools.MultiEdit || 0);
    const has = (re) => reasons.some((r) => re.test(String(r)));
    const switched = served.includes('<synthetic>') || new Set(served.filter((x) => x !== '<synthetic>')).size > 1;
    // A model switch explains the failure only when no gate reason names what actually failed.
    const explained = reasons.some((r) => !/^(no commits|tests not run|served model mismatch)/.test(String(r)));
    const modelSwitch = switched || has(/^served model mismatch/);
    if (modelSwitch && !explained)
        return { phase: 'router', why: `served ${served.join(' → ') || '?'}` };
    if (has(/^(denied path|outside scope|diff \d+ lines)/)) return { phase: 'scope', why: reasons.filter((r) => /^(denied path|outside scope|diff )/.test(r)).join('; ') };
    if (has(/^guard:/)) return { phase: 'guard', why: reasons.filter((r) => /^guard:/.test(r)).join('; ').slice(0, 300) };
    if (has(/^split first:/)) return { phase: 'size', why: reasons.filter((r) => /^split first:/.test(r)).join('; ').slice(0, 300) };
    // No Edit/Write and no commit evidence: a run that committed through Bash falls through to test/lint below.
    if (m.firstEditTurn == null && !edits && (!reasons.length || has(/^no commits$/))) {
        const why = m.end === 'no-edit-timeout'
            ? `no Edit/Write in ${m.noEditTurns ?? '?'} tool turns (watchdog stop)`
            : `no Edit/Write before the run ended (${m.end || '?'})`;
        return { phase: 'explore', why: `${why}; ${reads} reads/searches, ${tools.Bash || 0} shell calls` };
    }
    if (has(/^edits left uncommitted$/) || (has(/^no commits$/) && edits))
        return { phase: 'commit', why: `first edit at turn ${m.firstEditTurn ?? '?'}, ${edits} edits, never committed` };
    const testExit = g.testExit ?? g.testEnd?.exitCode;
    if (has(/^tests (exit|not run)/)) {
        const hint = exitHint(testExit);
        return { phase: 'test', why: `tests exit ${testExit ?? '?'} after ${m.testRuns ?? '?'} runtest call(s) in the run${hint ? ` (${hint.split(':')[0]})` : ''}` };
    }
    if (has(/^lint (exit|not run)/)) return { phase: 'lint', why: reasons.filter((r) => /^lint /.test(r)).join('; ') };
    return { phase: 'unknown', why: reasons.join('; ').slice(0, 200) || (m.end || 'no gate result') };
}

/** "Failure point" line plus one `<!-- imp-run {...} -->` record: counts and tool names only, never inputs, paths or output. */
export function failurePointBlock(row = {}) {
    const m = row.metrics || {};
    const g = row.gate || {};
    const fp = failurePoint(row);
    const num = (x) => (x != null && Number.isFinite(Number(x)) ? Number(x) : null);
    const topTools = Object.entries(m.tools || {}).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, v]) => `${k}:${v}`).join(' ');
    const record = {
        // Which run and which brief (timeouts.mjs counts limit hits per brief across machines).
        run: row.id || undefined, brief: row.sourceBriefHash ? String(row.sourceBriefHash).slice(0, 16) : undefined,
        v: 1, phase: fp.phase, end: String(m.end || '').slice(0, 40) || null,
        turns: num(m.turns), toolTurns: num(m.toolTurns), firstEditTurn: num(m.firstEditTurn), noEditTurns: num(m.noEditTurns),
        toolErrors: num(m.toolErrors), errorKinds: m.errorKinds || {}, lastErrorKind: m.lastErrorKind || null,
        lastTools: Array.isArray(m.lastTools) ? m.lastTools.slice(-6) : [], testRuns: num(m.testRuns), testRepeats: num(m.testRepeats),
        diffLines: num(g.lines), files: Array.isArray(g.files) ? g.files.length : null,
        testExit: num(g.testExit ?? g.testEnd?.exitCode), lintExit: num(g.lintExit ?? g.lintEnd?.exitCode),
        minutes: m.durationMs ? +(m.durationMs / 60000).toFixed(1) : null,
        // Router-stall diagnostics (.github#499/#500): time to first model reply, pace, and the watchdog verdict.
        firstReplySec: m.firstReplyMs != null && Number.isFinite(Number(m.firstReplyMs)) ? Math.round(Number(m.firstReplyMs) / 1000) : null,
        dirty: g.dirtyKinds ? { inScope: num(g.dirtyKinds.inScope), trackedOutside: num(g.dirtyKinds.trackedOutside), untrackedOutside: num(g.dirtyKinds.untrackedOutside) } : null,
        secPerTurn: num(m.secPerTurn), watchdog: m.watchdog?.kind ? String(m.watchdog.kind).slice(0, 20) : null,
    };
    const json = JSON.stringify(record).replace(/--/g, '-\\u002d');
    const last = record.lastTools.length ? `; last tools: ${record.lastTools.join(' → ')}` : '';
    return `\n\n**Failure point:** ${fp.phase} — ${fp.why}${last}${topTools ? `\n<sub>tools ${topTools}</sub>` : ''}\n<!-- imp-run ${json} -->`;
}
