// Ledger reports and tables: the RSI report, triage work, and the stats tables used by stats.mjs.
// Pure.
// Moved out of lib.mjs unchanged (pure move); lib.mjs re-exports the public names.

// RSI report over ledger rows: one line per model mix, plus the error kinds and
// gate reasons that keep coming back (those are what the next preamble fixes).
export function report(rows) {
    const out = [];
    const n = rows.length;
    const passed = rows.filter((r) => r.gate?.pass).length;
    const merged = rows.filter((r) => r.outcome === 'merged').length;
    out.push(`runs ${n} · gate pass ${passed} · merged ${merged}`);
    const sum = (k) => rows.reduce((a, r) => a + (r.metrics?.tokens?.[k] || 0), 0);
    out.push(`tokens in ${sum('input')} (cache read ${sum('cacheRead')}) · out ${sum('output')}`);
    const tally = (pick) => {
        const t = {};
        for (const r of rows) for (const [k, v] of Object.entries(pick(r) || {})) t[k] = (t[k] || 0) + v;
        return Object.entries(t).sort((a, b) => b[1] - a[1]);
    };
    out.push('', '| run | issue | brief | model | turns | min | tool err | switches | gate | review | outcome |', '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const r of rows) {
        const m = r.metrics || {};
        out.push(`| ${r.id} | ${r.repo}#${r.issue ?? '?'} | ${r.briefHash?.slice(0, 7) ?? ''} | ${r.model}${m.served?.length > 1 ? ` (${m.served.length} served)` : ''} | ${m.turns ?? ''} | ${m.durationMs ? (m.durationMs / 60000).toFixed(1) : ''} | ${m.toolErrors ?? ''} | ${m.modelSwitches ?? ''} | ${r.gate ? (r.gate.pass ? 'pass' : 'fail') : '…'} | ${r.review ? (r.review.error ? 'error' : `${r.review.verdict}${r.review.counts ? ` (${r.review.counts.blocker}B/${r.review.counts.major}M/${r.review.counts.minor}m)` : ''}`) : ''} | ${r.outcome ?? ''} |`);
    }
    const errs = tally((r) => r.metrics?.errorKinds);
    if (errs.length) out.push('', 'tool errors: ' + errs.map(([k, v]) => `${k} ${v}`).join(' · '));
    const reasons = {};
    for (const r of rows) for (const x of r.gate?.reasons || []) {
        const k = x.replace(/\d+/g, 'N').replace(/ \S+\/\S+$/, ' <path>');
        reasons[k] = (reasons[k] || 0) + 1;
    }
    const rs = Object.entries(reasons).sort((a, b) => b[1] - a[1]);
    if (rs.length) out.push('gate failures: ' + rs.map(([k, v]) => `${k} ×${v}`).join(' · '));
    return out.join('\n');
}

// Does the daily hypervisor have anything to do? Pure, so the model session can be
// skipped (zero tokens) on quiet days. Mirrors the triage prompt's own filters:
//   impPRs: [{ labels: [name] }]   open `imp` PRs
//   issues: [{ repo, title, labels: [name], comments: [body] }]   open bug / bot:review issues
//   failed: [issue]   open `imp:failed` issues
export function triageWork({ impPRs = [], issues = [], failed = [] }) {
    const reasons = [];
    const escalate = impPRs.filter((p) => p.labels.includes('imp:needs-human')).length;
    const mergeable = impPRs.length - escalate;
    if (mergeable) reasons.push(`${mergeable} imp PR(s) to check for merge`);
    if (escalate) reasons.push(`${escalate} imp PR(s) need a human`);
    if (failed.length) reasons.push(`${failed.length} imp:failed issue(s) to re-brief`);
    const unbriefed = issues.filter(
        (i) =>
            i.repo !== 'kryptos' &&
            !i.title.startsWith('Revisit') &&
            !i.labels.some((l) => l.startsWith('imp:')) &&
            !i.comments.some((c) => c.trimStart().startsWith('<!-- imp-')),
    );
    if (unbriefed.length) reasons.push(`${unbriefed.length} issue(s) with no brief or triage note`);
    return { work: reasons.length > 0, reasons, unbriefed: unbriefed.map((i) => `${i.repo}#${i.number}`) };
}

// ── stats tables (used by stats.mjs) ──
export function repoTable(issues, prs) {
    const by = {};
    const row = (n) => (by[n] ||= { repo: n, issues: 0, bugs: 0, prs: 0, impPrs: 0, ready: 0, failed: 0 });
    for (const i of issues) {
        const r = row(i.repository.name);
        const L = i.labels.map((l) => l.name);
        r.issues++;
        if (L.includes('bug')) r.bugs++;
        if (L.includes('imp:ready')) r.ready++;
        if (L.includes('imp:failed')) r.failed++;
    }
    for (const p of prs) {
        const r = row(p.repository.name);
        r.prs++;
        if (p.labels.some((l) => l.name === 'imp')) r.impPrs++;
    }
    const list = Object.values(by).sort((a, b) => b.issues - a.issues || b.prs - a.prs);
    const total = list.reduce((t, r) => { for (const k of Object.keys(r)) if (k !== 'repo') t[k] += r[k]; return t; }, { repo: 'TOTAL', issues: 0, bugs: 0, prs: 0, impPrs: 0, ready: 0, failed: 0 });
    return [...list, total];
}

const median = (xs) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] : 0);

export function tokenTable(all, { sinceMs = 0, now = Date.now() } = {}) {
    const runs = all.filter((r) => r.startedAt && /^imp_\d/.test(r.id) && (!sinceMs || now - Date.parse(r.startedAt) < sinceMs));
    const metered = runs.filter((r) => r.metrics && !r.metrics.unmetered && r.metrics.tokens?.input);
    const inPerTurn = median(metered.map((r) => r.metrics.tokens.input / Math.max(1, r.metrics.turns || 1)));
    const lines = runs.map((r) => {
        const m = r.metrics || {};
        const input = m.tokens?.input || 0;
        const est = !input && (m.toolTurns || m.turns);
        const turns = m.turns || m.toolTurns || 0;
        return {
            id: r.id, issue: `${r.repo}#${r.issue}`, turns, input: input || Math.round((m.toolTurns || 0) * inPerTurn),
            estimated: !!est, inPerTurn: input ? Math.round(input / Math.max(1, turns)) : Math.round(inPerTurn),
            minutes: m.durationMs ? +(m.durationMs / 60000).toFixed(1) : null, firstEdit: m.firstEditTurn ?? null,
            ctxTools: m.init?.tools ?? null, end: m.end, gate: r.gate ? (r.gate.pass ? 'pass' : 'fail') : '-',
            switches: m.modelSwitches ?? 0,
        };
    });
    const sum = (xs) => xs.reduce((a, b) => a + b, 0);
    const wasted = lines.filter((l) => l.gate !== 'pass');
    const rv = runs.map((r) => r.review).filter((v) => v?.tokens);
    const reviews = {};
    for (const v of rv) {
        const k = v.mode || 'agent';
        reviews[k] ||= { n: 0, input: 0, output: 0 };
        reviews[k].n++;
        reviews[k].input += v.tokens.input || 0;
        reviews[k].output += v.tokens.output || 0;
    }
    return {
        medianInPerTurn: Math.round(inPerTurn), lines,
        totals: { runs: runs.length, input: sum(lines.map((l) => l.input)), wastedInput: sum(wasted.map((l) => l.input)), wastedRuns: wasted.length, pass: lines.filter((l) => l.gate === 'pass').length },
        reviews: Object.entries(reviews).map(([mode, v]) => ({ mode, runs: v.n, avgInput: Math.round(v.input / v.n), avgOutput: Math.round(v.output / v.n) })),
    };
}

// Did a kit change help? Groups imp runs by the kit commit they ran on so a merged PR shows up as
// a before/after in PR rate and in which gate failures appear or disappear (`kitSha` is on every row).
export function kitTable(all, { sinceMs = 0, now = Date.now() } = {}) {
    const runs = all.filter((r) => r.startedAt && r.kitSha && /^imp_\d/.test(r.id) && (!sinceMs || now - Date.parse(r.startedAt) < sinceMs));
    const by = new Map();
    for (const r of runs) {
        const k = by.get(r.kitSha) || { kit: r.kitSha, first: r.startedAt, runs: 0, gated: 0, pass: 0, pr: 0, reasons: {} };
        k.runs++;
        if (r.startedAt < k.first) k.first = r.startedAt;
        if (r.gate) {
            k.gated++;
            if (r.gate.pass) k.pass++;
            else for (const why of r.gate.reasons || []) k.reasons[why.replace(/\d+/g, 'N')] = (k.reasons[why.replace(/\d+/g, 'N')] || 0) + 1;
        }
        if (r.pr) k.pr++;
        by.set(r.kitSha, k);
    }
    const kits = [...by.values()].sort((a, b) => (a.first < b.first ? -1 : 1)).map((k) => ({
        kit: k.kit, first: k.first, runs: k.runs, gated: k.gated, pass: k.pass, pr: k.pr,
        top: Object.entries(k.reasons).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([why, n]) => `${why} x${n}`),
    }));
    const seen = new Set();
    for (const k of kits) {
        k.newReasons = Object.keys(by.get(k.kit).reasons).filter((why) => !seen.has(why));
        for (const why of Object.keys(by.get(k.kit).reasons)) seen.add(why);
    }
    for (let i = 1; i < kits.length; i++) {
        const prev = Object.keys(by.get(kits[i - 1].kit).reasons);
        const cur = new Set(Object.keys(by.get(kits[i].kit).reasons));
        kits[i].gone = prev.filter((why) => !cur.has(why));
    }
    return kits;
}
