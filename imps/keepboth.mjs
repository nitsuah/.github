#!/usr/bin/env node
// keepboth: a git merge driver for the files every sibling PR edits (CHANGELOG.md, docs/CHANGELOG.md, TASKS.md).
// It keeps both sides: ours in order, plus each line the other side added, placed after the line that preceded it there,
// with exact duplicates dropped. Lines the other side only deleted stay (a changelog does not lose entries to a merge).
//
//   driver   node imps/keepboth.mjs %O %A %B %P     (git calls it; result is written over %A)
//   args     node imps/keepboth.mjs args            (prints the per-command `git -c ...` flags, one per line)
//
// Never repo-wide config: callers pass the flags with `git -c` for one command, e.g.
//   git $(node imps/keepboth.mjs args | tr '\n' ' ') merge origin/main
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const HERE = dirname(fileURLToPath(import.meta.url));
export const KEEPBOTH_FILES = ['CHANGELOG.md', 'docs/CHANGELOG.md', 'TASKS.md'];
export const ATTRIBUTES = join(HERE, 'keepboth.gitattributes');

const split = (t) => { const eol = t.includes('\r\n') ? '\r\n' : '\n'; const l = t.split(/\r?\n/); if (l.at(-1) === '') l.pop(); return { eol, lines: l }; };

/** Union of `ours` and `theirs` relative to `base`, as text. Blank and heading lines may repeat; every other duplicate is dropped. */
export function keepBoth(base, ours, theirs) {
    const o = split(ours), t = split(theirs), b = new Set(split(base).lines);
    const out = [...o.lines];
    const has = new Set(out), theirSet = new Set(t.lines);
    const repeatable = (l) => l.trim() === '' || /^#{1,6}\s/.test(l) || /^[-*_]{3,}\s*$/.test(l);
    let anchor = -1; // index in `out` after which the next addition goes
    for (const line of t.lines) {
        const at = out.indexOf(line, Math.max(anchor, 0));
        if (has.has(line) && (!repeatable(line) || at !== -1)) { if (at !== -1) anchor = at; continue; }
        if (b.has(line) && !repeatable(line)) continue; // theirs kept an old line that ours dropped: ours wins
        let at2 = anchor + 1;
        while (at2 < out.length && !b.has(out[at2]) && !theirSet.has(out[at2]) && !repeatable(out[at2])) at2++; // ours' own additions at this spot come first
        out.splice(at2, 0, line);
        anchor = at2;
        has.add(line);
    }
    return out.join(o.eol) + o.eol;
}

/** `git -c` flags that switch the driver on for one command only (no repo-wide config, no edit to the repo's .gitattributes). */
export function keepbothArgs(script = join(HERE, 'keepboth.mjs')) {
    const q = (p) => `"${p.replace(/\\/g, '/')}"`;
    return ['-c', `merge.keepboth.driver=node ${q(script)} %O %A %B %P`, '-c', 'merge.keepboth.name=keep both sides', '-c', `core.attributesFile=${ATTRIBUTES.replace(/\\/g, '/')}`];
}

export function main(argv = process.argv.slice(2), { print = (s) => console.log(s) } = {}) {
    if (argv[0] === 'args') { for (const a of keepbothArgs()) print(a); return 0; }
    const [base, ours, theirs] = argv;
    if (!base || !ours || !theirs) { print('usage: keepboth.mjs %O %A %B %P | args'); return 2; }
    writeFileSync(ours, keepBoth(readFileSync(base, 'utf8'), readFileSync(ours, 'utf8'), readFileSync(theirs, 'utf8')));
    return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main();
