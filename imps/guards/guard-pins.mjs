#!/usr/bin/env node
// Find consumer repos whose Risk guard kit pin is behind kit main, and optionally bump them.
//
//   node imps/guard-pins.mjs           dry run: print `<repo> <pin7> behind=<n>` per repo, write nothing
//   node imps/guards/guard-pins.mjs --apply   open one bump PR per stale repo (labels risk-ack, no-changelog)
//
// Why: consumers pin `risk-guard.yml@<sha>`, so kit guard fixes never reach them unless the pin moves (#648).
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { stopGate } from '../fleet-stop.mjs';

const KIT = 'nitsuah/.github';
// Consumers may call the App guard from its own file; both callers are read and bumped together.
const PATHS = ['.github/workflows/risk-guard.yml', '.github/workflows/risk-guard-app.yml'];
// The ref must end right after the hex (whitespace, quote, or end of text), so branch refs
// that merely start with hex (`<sha>-stable`, `<sha>+stable`) are left alone.
const PIN_RE = /(?<![\w./-])nitsuah\/\.github\/\.github\/workflows\/(risk-guard(?:-app)?\.yml)@([0-9a-f]{7,40})(?=[\s'",}\]]|$)/g;

/** Every kit guard reference in a workflow file: `[{ workflow, sha }]`. Other `uses:` lines are ignored. */
export function parsePins(yamlText) {
    return String(yamlText).split('\n').flatMap((line) => [...splitComment(line)[0].matchAll(PIN_RE)].map((m) => ({ workflow: m[1], sha: m[2] })));
}

/** [active, comment]: a YAML comment starts at a # at line start or after whitespace, outside quotes, so
 * commented-out pins are never read or bumped while quoted values such as name: "Guard # 1" stay active.
 * Quotes open only at a scalar boundary (so don't stays plain); backslash escapes inside double quotes ("a \" # b") do not close the string; a # glued to text (abc#def) is not a comment, per YAML. */
function splitComment(line) {
    let quote = '';
    for (let i = 0; i < line.length; i++) {
        const c = line[i];
        if (quote) { if (c === '\\' && quote === '"') i++; else if (c === quote) quote = ''; }
        else if ((c === '"' || c === "'") && (i === 0 || /[\s[{,:]/.test(line[i - 1]))) quote = c;
        else if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) return [line.slice(0, i), line.slice(i)];
    }
    return [line, ''];
}

/** Replace only the SHA after `@` in kit guard references; comments and everything else stay as-is. */
export function bumpPins(yamlText, newSha) {
    return String(yamlText).split('\n').map((line) => {
        const [active, comment] = splitComment(line);
        return active.replace(PIN_RE, (whole, _wf, sha) => whole.slice(0, -sha.length) + newSha) + comment;
    }).join('\n');
}

/** A repo the token cannot see: private in another org (default CI token), deleted, or no write access. */
export function isUnreadable(text) {
    return /\b(403|404)\b|Not Found|Forbidden|Resource not accessible/i.test(String(text));
}

/** Weekly local run (dispatch hook): at most once per 7 days, off with IMPS_GUARD_PINS=0 or config guardPins:false. */
export const GUARD_PINS_EVERY_MS = 7 * 24 * 3600_000;
export function guardPinsDue({ env = {}, config = {}, lastRunMs = 0, now = Date.now() } = {}) {
    if (env.IMPS_GUARD_PINS === '0' || env.IMPS_GUARD_PINS === 'false' || config.guardPins === false) return false;
    return !(Number(lastRunMs) > 0) || now - Number(lastRunMs) >= GUARD_PINS_EVERY_MS;
}

/** A pin is stale once it trails kit main by more than `maxBehind` commits. */
export function isStale(behindBy, maxBehind = 20) {
    return Number(behindBy) > maxBehind;
}

const gh = (args) => execFileSync('gh', args, { windowsHide: true, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] }).trim();
const ghJson = (args) => JSON.parse(gh(args) || 'null');
const errText = (e) => String(e.stderr || e.message);

function listRepos() {
    const out = [];
    for (const owner of ['nitsuah', 'Nitsuah-Labs']) {
        let rows;
        try {
            rows = ghJson(['repo', 'list', owner, '--source', '--no-archived', '--limit', '1000', '--json', 'nameWithOwner']);
        } catch (e) {
            if (!isUnreadable(errText(e))) throw e;
            console.log(`skip: cannot list ${owner} repos (${errText(e).split('\n')[0]})`);
            continue;
        }
        for (const r of rows) if (r.nameWithOwner.toLowerCase() !== 'nitsuah-labs/.github') out.push(r.nameWithOwner);
    }
    return out;
}

function readGuard(repo, path, ref) {
    try {
        const q = ref ? `?ref=${encodeURIComponent(ref)}` : '';
        const f = ghJson(['api', `repos/${repo}/contents/${path}${q}`]);
        return { text: Buffer.from(f.content, 'base64').toString('utf8'), sha: f.sha };
    } catch (e) {
        if (/404|Not Found/i.test(errText(e))) return null; // 403 propagates; main() reports the repo as unreadable
        throw e;
    }
}

function applyBump(repo, guards, mainSha) {
    const sha7 = mainSha.slice(0, 7);
    const branch = `chore/guard-pin-${sha7}`;
    for (const [name, color] of [['risk-ack', 'd93f0b'], ['no-changelog', 'cccccc']]) {
        try { gh(['label', 'create', name, '-R', repo, '--color', color]); } catch (e) { if (!/already exists/i.test(errText(e))) throw e; }
    }
    const open = ghJson(['pr', 'list', '-R', repo, '--head', branch, '--state', 'open', '--json', 'number']);
    if (open.length) {
        // gh pr create opens the PR before labeling it, so a retry repairs labels a failed run left off.
        gh(['pr', 'edit', String(open[0].number), '-R', repo, '--add-label', 'risk-ack', '--add-label', 'no-changelog']);
        return console.log(`  skip: PR #${open[0].number} already open from ${branch} (labels ensured)`);
    }
    const base = ghJson(['repo', 'view', repo, '--json', 'defaultBranchRef']).defaultBranchRef.name;
    const baseSha = gh(['api', `repos/${repo}/git/ref/heads/${base}`, '--jq', '.object.sha']);
    try {
        gh(['api', '-X', 'POST', `repos/${repo}/git/refs`, '-f', `ref=refs/heads/${branch}`, '-f', `sha=${baseSha}`]);
    } catch (e) {
        if (!/already exists/i.test(errText(e))) throw e;
    }
    for (const guard of guards) {
        // The branch starts at base, so a missing file here was removed since the scan; skip rather than PUT a stale sha.
        const current = readGuard(repo, guard.path, branch);
        if (!current) continue;
        const next = bumpPins(current.text, mainSha);
        if (next === current.text) continue;
        gh(['api', '-X', 'PUT', `repos/${repo}/contents/${guard.path}`,
            '-f', `message=ci: bump risk-guard kit pin to ${sha7}`,
            '-f', `content=${Buffer.from(next).toString('base64')}`,
            '-f', `sha=${current.sha}`, '-f', `branch=${branch}`]);
    }
    const url = gh(['pr', 'create', '-R', repo, '--base', base, '--head', branch,
        '--title', `ci: bump risk-guard kit pin to ${sha7}`,
        '--body', `Moves the ${KIT} Risk guard pin(s) to kit main \`${mainSha}\` so kit guard fixes land here.\n\nOpened by \`imps/guard-pins.mjs --apply\` (${KIT}#648).`,
        '--label', 'risk-ack', '--label', 'no-changelog']);
    console.log(`  opened ${url}`);
}

function main(argv = process.argv.slice(2)) {
    const apply = argv.includes('--apply');
    if (apply && !stopGate('guard-pins', { argv })) return;
    const mainSha = gh(['api', `repos/${KIT}/commits/main`, '--jq', '.sha']);
    console.log(`kit main ${mainSha.slice(0, 7)}${apply ? '' : ' (dry run; --apply to open PRs)'}`);
    const behindCache = new Map();
    const behind = (sha) => {
        if (!behindCache.has(sha)) behindCache.set(sha, Number(gh(['api', `repos/${KIT}/compare/${sha}...${mainSha}`, '--jq', '.ahead_by'])));
        return behindCache.get(sha);
    };
    let failures = 0;
    const skipped = [];
    for (const repo of listRepos()) {
        let guards;
        try {
            guards = PATHS.map((path) => ({ path, ...readGuard(repo, path) })).filter((g) => g.text);
        } catch (e) {
            // Only listing and reading are "unreadable"; compare and apply errors below still count as failures.
            if (!isUnreadable(errText(e))) { failures++; console.error(`${repo}: ${errText(e).split('\n')[0]}`); continue; }
            skipped.push(repo);
            console.log(`${repo} skipped: not readable with this token`);
            continue;
        }
        try {
            const pins = guards.flatMap((g) => parsePins(g.text));
            if (!pins.length) continue;
            // Several jobs or caller files can pin different SHAs; the oldest one decides.
            const worst = pins.map((p) => ({ ...p, behind: behind(p.sha) })).sort((a, b) => b.behind - a.behind)[0];
            console.log(`${repo} ${worst.sha.slice(0, 7)} behind=${worst.behind}`);
            if (apply && isStale(worst.behind)) applyBump(repo, guards, mainSha);
        } catch (e) {
            failures++;
            console.error(`${repo}: ${errText(e).split('\n')[0]}`);
        }
    }
    if (skipped.length) console.log(`skipped ${skipped.length} unreadable repo(s): ${skipped.join(', ')}`);
    if (failures) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) main();
