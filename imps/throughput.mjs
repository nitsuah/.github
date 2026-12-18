#!/usr/bin/env node
// Cycle time and throughput of every merged imp PR, rebuilt from GitHub and the local ledger on each run.
//   node imps/throughput.mjs [--range all|30d|7d] [--json]
// Prints histograms and writes throughput.json and the chart page throughput.html to ~/.imps/metrics. Definitions: throughput-lib.mjs.
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { DEFAULTS } from './defaults.mjs';
import { HOME, rows as ledgerRows } from './runner.mjs';
import { fmt, pageWith, prRow, summarize, textHistogram } from './throughput-lib.mjs';

const { values: o } = parseArgs({ options: { range: { type: 'string', default: 'all' }, json: { type: 'boolean', default: false }, owner: { type: 'string', default: DEFAULTS.owner } } });
if (!['all', '30d', '7d'].includes(o.range)) throw new Error('--range must be all, 30d or 7d');

const QUERY = `query($q:String!,$c:String){search(query:$q,type:ISSUE,first:50,after:$c){issueCount pageInfo{hasNextPage endCursor} nodes{... on PullRequest{
number createdAt mergedAt repository{name} closingIssuesReferences(first:10){nodes{number timelineItems(itemTypes:[LABELED_EVENT],first:100){nodes{... on LabeledEvent{createdAt label{name}}}}}}}}}}`;

/** GitHub search returns at most 1,000 results, so fetch month by month. */
function mergedPrs(owner, since = '2026-10-01') {
    const out = [];
    for (const d = new Date(`${since}T00:00:00Z`); d <= new Date(); d.setUTCMonth(d.getUTCMonth() + 1)) {
        const month = d.toISOString().slice(0, 7);
        const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
        let cursor = null;
        let want = 0;
        const got = [];
        do {
            const r = spawnSync('gh', ['api', 'graphql', '-f', `query=${QUERY}`, '-f', `q=owner:${owner} label:imp is:pr is:merged merged:${month}-01..${month}-${last}`, ...(cursor ? ['-f', `c=${cursor}`] : [])], { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
            if (r.status !== 0) throw new Error(`gh api graphql: ${String(r.stderr || r.error?.message).trim().slice(0, 300)}`);
            const s = JSON.parse(r.stdout).data.search;
            want = s.issueCount;
            got.push(...s.nodes);
            cursor = s.pageInfo.hasNextPage ? s.pageInfo.endCursor : null;
        } while (cursor);
        // A short answer would silently move every number, so it is an error.
        if (got.length < want) throw new Error(`${month}: GitHub reports ${want} merged PRs but returned ${got.length}`);
        out.push(...got);
    }
    return out;
}

const ledger = ledgerRows().filter((r) => r.startedAt);
const prs = mergedPrs(o.owner).map((p) => prRow(p, ledger));
const s = { ...summarize(prs, ledger), prs };
const dir = join(HOME, 'metrics');
mkdirSync(dir, { recursive: true });
const write = (name, text) => { const p = join(dir, name); writeFileSync(`${p}.tmp`, text); renameSync(`${p}.tmp`, p); return p; };
write('throughput.json', `${JSON.stringify(s)}\n`);
// The page needs the totals only, not each PR.
const page = write('throughput.html', pageWith(readFileSync(new URL('./throughput.html', import.meta.url), 'utf8'), { ...s, prs: undefined }));

if (o.json) console.log(JSON.stringify(s, null, 2));
else {
    const r = s.ranges[o.range];
    console.log([
        `${s.merged} merged imp PRs since ${s.daily[0]?.day}; range: ${o.range}`, '',
        textHistogram('Cycle time (queued to merged)', r.cycle), '', textHistogram('Waiting for an imp', r.wait), '',
        textHistogram('First run to PR', r.build), '', textHistogram('PR open to merged', r.review), '',
        'Week to       merged  median     p90', ...s.weekly.map((w) => `${w.to}  ${String(w.merged).padStart(6)}  ${fmt(w.median).padStart(6)}  ${fmt(w.p90).padStart(6)}`), '', `chart: ${page}`,
    ].join('\n'));
}
