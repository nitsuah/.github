#!/usr/bin/env node
// What needs attention across every repo, in one call, each line with its next command. Replaces listing PRs, checks
// and loop logs by hand (about 700 shell calls in the week to 2026-12-26). Read-only on GitHub; no model.
// Usage: node imps/agenda.mjs [--all] [--json]. Prints only what changed since the last call; --all prints everything.
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { resolveQueueOwners } from './checkout.mjs';
import { homeConfig } from './roles.mjs';
import { collect, headline } from './watch.mjs';

/** The command (or the one who acts) for a merge-sweep verdict. Pure. */
export function nextFor(ref, reason) {
    if (/draft|pending|already merged one|swarm|unknown\)/.test(reason)) return null; // moves on its own
    if (/^checks failing/.test(reason)) return `gh pr checks ${ref.split('#')[1]} -R ${ref.split('#')[0]}`;
    if (/threads/.test(reason)) return 'answer the open threads';
    if (/conflict/.test(reason)) return 'merge the default branch into it';
    if (/review asked for changes/.test(reason)) return 'fix it, or reply <!-- imp-decision --> with the reason';
    if (/by a human/.test(reason)) return 'a person asked for changes';
    return `node imps/land.mjs ${ref}`;
}

/** `[dry] owner/repo#1 skip: reason` lines -> items. Pure. */
export const prItems = (out) => String(out).split('\n').map((l) => l.match(/^\[dry\] (\S+#\d+) (\S+): (.*)$/)).filter(Boolean)
    .map(([, ref, action, reason]) => ({ id: `pr ${ref}`, text: `${ref} ${action === 'skip' ? reason : `${action}: the hourly sweep takes it`}`, next: action === 'skip' ? nextFor(ref, reason) : null }));

/** Default branches whose newest commit is red. Pure. */
export const redItems = (repos) => repos.filter((r) => ['FAILURE', 'ERROR'].includes(r.defaultBranchRef?.target?.statusCheckRollup?.state))
    .map((r) => ({ id: `red ${r.nameWithOwner}`, text: `${r.nameWithOwner} default branch is red`, next: `gh run list -R ${r.nameWithOwner} -b ${r.defaultBranchRef.name} -s failure -L 3` }));

const HELD = { 'imp:needs-brief': 'write its brief from the evidence in the issue', 'imp:failed': 'read its last run, then brief or split it', 'imp:needs-human': 'decide it' };
export const issueItems = (label, hits) => hits.map((h) => ({ id: `${label} ${h.repository.nameWithOwner}#${h.number}`, text: `${h.repository.nameWithOwner}#${h.number} ${label}: ${String(h.title).slice(0, 70)}`, next: HELD[label] }));

/** What is new, what changed, what is gone since `old` ({ id: text }). Pure. */
export function changes(items, old = {}) {
    const now = new Set(items.map((i) => i.id));
    const fresh = items.filter((i) => old[i.id] !== i.text);
    return { fresh, same: items.length - fresh.length, gone: Object.keys(old).filter((id) => !now.has(id)) };
}

const sh = (bin, args) => { const r = spawnSync(bin, args, { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 }); if (r.status) throw new Error((r.stderr || '').trim().split('\n').pop() || `${args[0]} failed`); return r.stdout; };
const REPOS_Q = 'query($o:String!){repositoryOwner(login:$o){repositories(first:100,isArchived:false,isFork:false,ownerAffiliations:OWNER){nodes{nameWithOwner defaultBranchRef{name target{... on Commit{statusCheckRollup{state}}}}}}}}';

export function gather({ run = sh, owners, sweep = fileURLToPath(new URL('./merge-sweep.mjs', import.meta.url)) } = {}) {
    const items = [];
    // A source that cannot be read is an item itself: a short agenda must never mean "nobody looked".
    const from = (name, get) => { try { items.push(...get()); } catch (e) { items.push({ id: `unread ${name}`, text: `could not read ${name}: ${String(e.message).slice(0, 120)}`, next: null }); } };
    for (const o of owners) {
        from(`${o} default branches`, () => redItems(JSON.parse(run('gh', ['api', 'graphql', '-f', `query=${REPOS_Q}`, '-f', `o=${o}`])).data.repositoryOwner.repositories.nodes));
        for (const l of Object.keys(HELD)) from(`${o} ${l}`, () => issueItems(l, JSON.parse(run('gh', ['search', 'issues', '--owner', o, '--state', 'open', '--label', l, '--limit', '100', '--json', 'repository,number,title']))));
    }
    from('open PRs', () => prItems(run(process.execPath, [sweep, '--dry-run'])));
    return items;
}

export function main(argv = process.argv.slice(2)) {
    const { values: o } = parseArgs({ args: argv, options: { all: { type: 'boolean', default: false }, json: { type: 'boolean', default: false } } });
    const home = process.env.IMPS_HOME || join(homedir(), '.imps');
    const file = join(home, 'agenda.json');
    let old = {};
    try { old = JSON.parse(readFileSync(file, 'utf8')); } catch { /* first call */ }
    const items = gather({ owners: resolveQueueOwners(homeConfig(), null, 'nitsuah') });
    const { fresh, same, gone } = changes(items, o.all ? {} : old);
    mkdirSync(home, { recursive: true });
    writeFileSync(file, JSON.stringify(Object.fromEntries(items.map((i) => [i.id, i.text])), null, 1) + '\n');
    if (o.json) return console.log(JSON.stringify({ items, fresh: fresh.map((i) => i.id), gone }));
    console.log(headline(collect(home), { color: false }));
    for (const i of fresh) console.log(`- ${i.text}${i.next ? `\n    next: ${i.next}` : ''}`);
    if (gone.length) console.log(`cleared: ${gone.join(', ')}`);
    console.log(`${fresh.length} new or changed, ${same} unchanged${same ? ' (--all shows them)' : ''}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
