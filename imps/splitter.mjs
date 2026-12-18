// Slice filing, model-free: for each tastemaker `imp:split` issue with its own `## Slices` plan, file the next slice as a plain child issue,
// one at a time, and file the one after only when the last closed. State is the plan marks on the parent (split-state.mjs); the child is
// groomed by groom-det.mjs. Tested in splitter.test.mjs. Kill switch: IMPS_SPLIT=0 or config split:false.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { planItem, childIssue } from './split-plan.mjs';
import { nextStep, planMark, planMarks, splitDue } from './split-state.mjs';
import { DEFAULTS } from './defaults.mjs';
import { resolveQueueOwners } from './lib.mjs';
import { withLeases } from './lease.mjs';
import { roleGate } from './roles.mjs';

const parse = (out, d) => { try { return JSON.parse(out); } catch { return d; } };

/** One pass. `gh(args)` returns `{ code, out }`. At most `max` writes (file, finish, stop) per pass; `dry` makes none but counts them. */
export function runSplitter({ gh, owners, excluded = new Set(), max = 3, dry = false, log = () => {} }) {
    const sum = { filed: 0, finished: 0, stopped: 0, waiting: 0, ignored: 0, rows: [] };
    let writes = 0;
    for (const owner of owners) {
        const found = gh(['search', 'issues', '--owner', owner, '--state', 'open', '--label', 'imp:split', '--limit', '100', '--json', 'repository,number,title,labels,author,body']);
        if (found.code) continue;
        for (const h of parse(found.out, [])) {
            const slug = `${owner}/${h.repository.name}`;
            if (excluded.has(slug.toLowerCase())) continue;
            const plan = planItem(h, owner);
            if (!plan) { sum.ignored++; continue; }
            const { slices, context } = plan;
            const read = gh(['issue', 'view', String(h.number), '-R', slug, '--json', 'comments']);
            if (read.code) continue;
            const comments = parse(read.out, {}).comments || [];
            const marks = planMarks(comments);
            const last = marks.filter((m) => typeof m.n === 'number').reduce((a, b) => (!a || b.n > a.n ? b : a), null);
            const halted = marks.some((m) => m.stopped || m.done);
            const cv = last && !halted ? gh(['issue', 'view', String(last.issue), '-R', slug, '--json', 'state,stateReason']) : null;
            const step = nextStep({ total: slices.length, comments, child: cv && !cv.code ? parse(cv.out, null) : null });
            const row = (action) => { sum.rows.push({ event: 'split', ref: `${slug}#${h.number}`, action, dry }); log(sum.rows.at(-1)); };
            if (step.action === 'wait') sum.waiting++;
            if (step.action === 'wait' || step.action === 'halted') { row(step.action); continue; }
            if (writes >= max) { row('deferred'); continue; }
            writes++;
            const sayParent = (body) => (dry ? { code: 0 } : gh(['issue', 'comment', String(h.number), '-R', slug, '--body', body]));
            if (step.action === 'file') {
                const { title, body } = childIssue({ parent: h.number, parentTitle: h.title, slices, n: step.n, context });
                const made = dry ? { code: 0, out: '' } : gh(['issue', 'create', '-R', slug, '--title', title, '--body', body]);
                const child = String(made.out).trim().split('/').pop();
                if (made.code || (!dry && !/^\d+$/.test(child))) continue;
                const said = sayParent(`${planMark({ n: step.n, issue: Number(child), at: new Date().toISOString() })}\nPart ${step.n} of ${slices.length} filed as #${child}. The next part is filed when it closes.`);
                // A part with no mark on the parent would be filed again next pass, so it is closed rather than left.
                if (said.code) { gh(['issue', 'close', child, '-R', slug, '--reason', 'not planned']); continue; }
                sum.filed++;
            } else if (step.action === 'finish') {
                if (sayParent(`${planMark({ done: true })}\nAll ${slices.length} parts are done.`).code) continue;
                if (!dry) gh(['issue', 'close', String(h.number), '-R', slug, '--reason', 'completed']);
                sum.finished++;
            } else {
                if (!dry) gh(['label', 'create', 'felguard:needs-austin', '-R', slug, '-c', 'b60205', '--force']);
                if (sayParent(`${planMark({ stopped: true })}\n${step.why}. Splitting stopped; the owner decides.`).code) continue;
                if (!dry) gh(['issue', 'edit', String(h.number), '-R', slug, '--remove-label', 'imp:split', '--add-label', 'felguard:needs-austin']);
                sum.stopped++;
            }
            row(step.action);
        }
    }
    return sum;
}

export async function main() {
    const { values: o } = parseArgs({ options: { 'dry-run': { type: 'boolean' } } });
    const { HOME, sh } = await import('./runner.mjs');
    const baseConfig = (() => { try { return JSON.parse(readFileSync(join(HOME, 'config.json'), 'utf8')); } catch { return {}; } })();
    if (process.env.IMPS_SPLIT === '0' || baseConfig.split === false || !roleGate('warlocks', { name: 'splitter', config: baseConfig })) process.exit(0);
    const dry = Boolean(o['dry-run']);
    const stateFile = join(HOME, 'split.json');
    const lastAt = (() => { try { return JSON.parse(readFileSync(stateFile, 'utf8')).lastAt; } catch { return undefined; } })();
    if (!dry && !splitDue(lastAt, Date.now(), Number(baseConfig.splitEveryMinutes) || 15)) process.exit(0);
    const gh = (args) => { const r = sh('gh', args); return { code: r.code, out: r.out }; };
    const config = withLeases(baseConfig, gh, { owners: resolveQueueOwners(baseConfig, null, DEFAULTS.owner) }); // leased repos join excludeRepos
    const r = runSplitter({ gh, owners: resolveQueueOwners(config, null, DEFAULTS.owner), excluded: new Set((config.excludeRepos || []).map((x) => String(x).toLowerCase())),
        dry, log: (row) => console.log(JSON.stringify(row)) });
    if (!dry) writeFileSync(stateFile, JSON.stringify({ lastAt: new Date().toISOString() }));
    console.log(`split: filed ${r.filed}, finished ${r.finished}, stopped ${r.stopped}, waiting ${r.waiting}`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) await main();
