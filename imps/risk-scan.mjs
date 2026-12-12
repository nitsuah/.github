// Deterministic risk scan of a PR diff: workflow, environment-file and CODEOWNERS changes. Pure, stdlib only, no model.
// `riskScan(diff)` returns { files, findings: [{ path, line, rule, text }] }. Rules read added (`+`) or removed (`-`) lines.

/** `'workflow' | 'env' | 'codeowners' | null` for a repo-relative path. */
export function riskClass(path) {
    const base = path.split('/').pop();
    if (/^\.github\/workflows\/[^/]+\.ya?ml$/.test(path) || path.startsWith('.github/actions/') || /^action\.ya?ml$/.test(base)) return 'workflow';
    if (base === '.env' || base.startsWith('.env.') || base.endsWith('.env')) return 'env';
    if (/^((\.github|docs)\/)?CODEOWNERS$/.test(path)) return 'codeowners';
    return null;
}

const UNTRUSTED = /github\.event\.|github\.head_ref|inputs\./;
const SAFE_KEY = /^(-\s*)?(if|name|ref|concurrency|group|key):/;
const SECRET_KEY = /(SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|PRIVATE)/i;
const PLACEHOLDER = /^(your|<|\$|changeme|change-me|example|xxx)/i;

function envSecret(line) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m || !SECRET_KEY.test(m[1])) return false;
    const value = m[2].replace(/^(['"])(.*)\1$/, '$2');
    return value !== '' && !PLACEHOLDER.test(value);
}

function unpinned(line) {
    const m = /\buses:\s*['"]?([^\s'"#]+)/.exec(line);
    return !!m && !/^(\.\/|docker:\/\/)/.test(m[1]) && !/@[0-9a-f]{40}$/i.test(m[1]);
}

const RULES = [
    { cls: 'workflow', side: '+', rule: 'pull-request-target', test: (l) => /\bpull_request_target\b/.test(l) },
    { cls: 'workflow', side: '+', rule: 'write-permission', test: (l) => /^\s*(permissions:\s*write-all|[a-z-]+:\s*write)\s*$/.test(l) },
    { cls: 'workflow', side: '+', rule: 'untrusted-interpolation', test: (l) => l.includes('${{') && UNTRUSTED.test(l) && !SAFE_KEY.test(l.trim()) },
    { cls: 'workflow', side: '+', rule: 'unpinned-action', test: unpinned },
    { cls: 'workflow', side: '+', rule: 'inherit-secrets', test: (l) => /secrets:\s*inherit/.test(l) },
    { cls: 'workflow', side: '+', rule: 'pipe-to-shell', test: (l) => /\b(curl|wget)\b[^|]*\|\s*(ba|z)?sh\b/.test(l) },
    { cls: 'env', side: '+', rule: 'env-secret-value', test: envSecret },
    { cls: 'codeowners', side: '-', rule: 'codeowners-removed', test: (l) => l.trim() !== '' && !l.trim().startsWith('#') },
];

/** Scan a unified diff. `files` is every touched path in a risk class; `line` is the new-file line number. */
export function riskScan(diffText = '') {
    const files = [];
    const findings = [];
    for (const section of String(diffText).split(/^diff --git /m).slice(1)) {
        const lines = section.split('\n');
        const path = /^a\/.* b\/(.*)$/.exec(lines[0])?.[1];
        const cls = path && riskClass(path);
        if (!cls) continue;
        files.push(path);
        let at = 0;
        let inHunk = false;
        for (const raw of lines.slice(1)) {
            const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(raw);
            if (hunk) { at = Number(hunk[1]); inHunk = true; continue; }
            if (!inHunk || raw.startsWith('\\')) continue;
            const side = raw[0];
            if (side === ' ') { at++; continue; }
            if (side !== '+' && side !== '-') continue;
            const text = raw.slice(1);
            for (const r of RULES) if (r.cls === cls && r.side === side && r.test(text)) findings.push({ path, line: at, rule: r.rule, text: text.trim() });
            if (side === '+') at++;
        }
    }
    return { files, findings };
}
