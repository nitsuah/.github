// Deterministic risk scan of a PR diff: workflow, environment-file and CODEOWNERS changes. Pure, stdlib only, no model.
// `riskScan(diff)` returns { files, findings: [{ path, line, rule, text }] }. Rules read added (`+`) or removed (`-`) lines.
// A hold-class section the scan cannot read (bad header, no hunk) is a finding too: it fails closed.
import { highRiskReason } from './gate.mjs';
import { decodeGitQuotedPath } from './git-paths.mjs';

const CLASS_OF = { 'CI workflow or action': 'workflow', CODEOWNERS: 'codeowners', 'environment file': 'env' };

/** `'workflow' | 'env' | 'codeowners' | null` for a repo-relative path: everything gate.mjs `highRiskReason` holds, and more. */
export function riskClass(path) {
    return CLASS_OF[highRiskReason(path)] || (path.endsWith('.env') ? 'env' : /^docs\/CODEOWNERS$/.test(path) ? 'codeowners' : null);
}

const QUOTED = /^(?:"(a\/(?:[^"\\]|\\.)*)"|(a\/.*?)) (?:"(b\/(?:[^"\\]|\\.)*)"|(b\/.*))$/;

/** `{ a, b }` for one diff section (the text after `diff --git `): quoted paths decoded, CRLF tolerated, renames and copies read from their own lines. Null when the header does not parse. */
export function sectionPaths(section) {
    const lines = String(section).split('\n').map((l) => l.replace(/\r$/, ''));
    const same = lines[0].slice(2, 2 + (lines[0].length - 5) / 2);
    let a;
    let b;
    if (lines[0] === `a/${same} b/${same}`) a = b = `a/${same}`.slice(2);
    else {
        const m = QUOTED.exec(lines[0]);
        if (!m) return null;
        const dec = (q, u) => (q === undefined ? u : decodeGitQuotedPath(`"${q}"`));
        [a, b] = [dec(m[1], m[2]), dec(m[3], m[4])].map((p) => p?.slice(2));
    }
    const hunk = lines.findIndex((l) => l.startsWith('@@'));
    const head = lines.slice(1, hunk < 0 ? undefined : hunk);
    const named = (key) => { const l = head.find((x) => x.startsWith(`${key} `)); return l ? decodeGitQuotedPath(l.slice(key.length + 1)) : undefined; };
    a = named('rename from') ?? named('copy from') ?? a;
    b = named('rename to') ?? named('copy to') ?? b;
    return a && b ? { a, b } : null;
}

const UNTRUSTED = /github\.(event\b|head_ref|ref_name)|github\[|\binputs\.|steps\.[\w-]+\.outputs|head_commit\.message|toJSON\(github/;
const SAFE_KEY = /^(-\s*)?(if|name|ref|concurrency|group|key):/;
const SECRET_KEY = /(SECRET|TOKEN|PASS|CRED|AUTH|ACCESS_?KEY|API_?KEY|_KEY|PRIVATE)/i;
// Only these exact shapes are placeholders; anything else with a secret-looking name is a value.
const PLACEHOLDER = /^(your[-_][\w-]*|<[^>]*>|\$\{[^}]*\}|changeme|change-me|example|x{3,})$/i;
const URL_CREDENTIAL = /^[a-z][\w+.-]*:\/\/[^\s/:@]+:(?!\$\{|<)[^\s/@]+@/i;

function envSecret(line) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m) return false;
    const value = m[2].replace(/^(['"])(.*)\1$/, '$2');
    if (/URL$/i.test(m[1]) && URL_CREDENTIAL.test(value)) return true;
    return SECRET_KEY.test(m[1]) && value !== '' && !PLACEHOLDER.test(value);
}

function unpinned(line) {
    const m = /\buses\s*:\s*['"]?([^\s'"#]+)/.exec(line);
    if (!m || m[1].startsWith('./')) return false;
    return !(m[1].startsWith('docker://') ? /@sha256:[0-9a-f]{64}$/i : /@[0-9a-f]{40}$/i).test(m[1]);
}

const SHELL = '(?:(?:ba|z|da|k|a)?sh|python[\\d.]*|perl|ruby|node)';
const PIPED = new RegExp(`\\b(?:curl|wget)\\b.*\\|\\s*(?:sudo\\s+(?:-\\S+\\s+)*)?(?:\\S*/)?${SHELL}\\b`);
const SUBST = /\b(?:(?:ba|z|da|k|a)?sh|eval|source)\b[^|;&]*?(?:<\(|\$\(|`)\s*(?:curl|wget)\b/;
const noComment = (l) => l.replace(/\s+#.*$/, '');
const codeownersEntry = (l) => l.trim() !== '' && !l.trim().startsWith('#');

const RULES = [
    { cls: 'workflow', side: '+', rule: 'pull-request-target', test: (l) => /\bpull_request_target\b/.test(l) },
    { cls: 'workflow', side: '+', rule: 'workflow-run', test: (l) => /\bworkflow_run\b/.test(l) },
    { cls: 'workflow', side: '+', rule: 'issue-comment', test: (l) => /\bissue_comment\b/.test(l) },
    { cls: 'workflow', side: '+', rule: 'write-permission', test: (l) => /^\s*["']?[a-z-]+["']?\s*:\s*["']?write(-all)?["']?\s*$/.test(noComment(l)) },
    { cls: 'workflow', side: '+', rule: 'write-permission-flow', test: (l) => /\bpermissions["']?\s*:\s*\{[^}]*\bwrite\b/.test(l) },
    { cls: 'workflow', side: '+', rule: 'untrusted-interpolation', test: (l) => l.includes('${{') && UNTRUSTED.test(l) && !SAFE_KEY.test(l.trim()) },
    { cls: 'workflow', side: '+', rule: 'unpinned-action', test: unpinned },
    { cls: 'workflow', side: '+', rule: 'inherit-secrets', test: (l) => /["']?secrets["']?\s*:\s*["']?inherit\b/.test(l) },
    { cls: 'workflow', side: '+', rule: 'pipe-to-shell', test: (l) => PIPED.test(l) || SUBST.test(l) },
    { cls: 'env', side: '+', rule: 'env-secret-value', test: envSecret },
    { cls: 'codeowners', side: '-', rule: 'codeowners-removed', test: codeownersEntry },
    { cls: 'codeowners', side: '+', rule: 'codeowners-added', test: codeownersEntry },
];

/** Scan a unified diff. `files` is every touched path (old and new) in a risk class; `line` is the new-file line number. */
export function riskScan(diffText = '') {
    const files = [];
    const findings = [];
    const flag = (path, rule, text = '') => findings.push({ path, line: 0, rule, text });
    for (const section of String(diffText).split(/(?:^|\n)diff --git /).slice(1)) {
        const p = sectionPaths(section);
        if (!p) { flag('(unparsed diff header)', 'unparsed-header', section.split('\n', 1)[0].slice(0, 120)); continue; }
        const path = p.b;
        const cls = riskClass(p.b) || riskClass(p.a);
        if (!cls) continue;
        files.push(...new Set([p.b, p.a].filter(riskClass)));
        let at = 0;
        let inHunk = false;
        for (const raw of section.split('\n').slice(1)) {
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
        if (!inHunk) flag(path, 'no-hunk', 'no @@ hunk: a rename, binary or mode-only change');
    }
    return { files, findings };
}
