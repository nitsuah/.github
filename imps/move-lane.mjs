// Pure-move briefs (`move: true`) are done by code, not by a model: move-code.mjs moves the named declarations exactly.
// When the brief names none ("move ONE cohesive group"), the model only picks the names (one short reply). The gate runs as
// usual. A move this cannot do falls back to the imp, unless no imp could do it either. Kill switch: IMPS_MOVE_LANE=0.
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { chat } from './chat.mjs';
import { epicPrompt, parseMove } from './feed-epic.mjs';
import { moveCode, movable } from './move-code.mjs';
import { git } from './runner.mjs';

const CODE = /\.(?:[cm]?js|jsx|tsx?)$/;

/** { source, create, names } from the brief: `create` and `names` are empty when the brief leaves the choice open. Null when it is not a move. */
export function moveJob(meta = {}, body = '') {
    if (String(meta.move) !== 'true') return null;
    const named = /Move these top-level names from `([^`]+)` into a new file `([^`]+)`, verbatim: (.+)/.exec(body);
    if (named) return { source: named[1], create: named[2], names: [...named[3].matchAll(/`([\w$]+)`/g)].map((m) => m[1]) };
    const open = /Move ONE cohesive group of top-level [^`]*? out of `([^`]+)`/.exec(body);
    return open ? { source: open[1], create: '', names: [] } : null;
}

/** How the old file imports the new one, in the style its own relative imports use. */
export function specifierFor(create, text) {
    const file = create.split('/').pop();
    if (!/\.tsx?$/.test(file)) return `./${file}`;
    return `./${file.replace(/\.tsx?$/, '')}${/from\s+['"]\.{1,2}\/[^'"]+\.js['"]/.test(text) ? '.js' : ''}`;
}

/** Runs the move in the worktree and commits it. Returns run metrics, or null to let the imp try. */
export async function moveRun({ wt, meta, body, ask = chat, log = console.log, env = process.env }) {
    const job = env.IMPS_MOVE_LANE === '0' ? null : moveJob(meta, body);
    if (!job || !CODE.test(job.source) || !existsSync(join(wt, job.source))) return null;
    const t0 = Date.now(), text = readFileSync(join(wt, job.source), 'utf8');
    const maxLines = Math.floor((Number(meta.maxMovedLines) || 800) / 2);
    const done = (end, isError, finalText, extra = {}) => ({ end, isError, turns: 0, toolTurns: 0, toolErrors: 0, tools: {}, served: [], durationMs: Date.now() - t0, finalText, unmetered: true, ...extra });
    let why = '', options;
    try { options = movable(text, maxLines); } catch (e) { log(`move lane: ${e.message}`); return done('brief-broken', true, `${job.source}: ${e.message}`); }
    for (let n = job.names.length ? 0 : 1; n < 4; n++) { // 0 is the brief's own names; a group that cannot move gets a new pick
        try {
            const m = n ? await pick({ job, meta, text, why, ask, options, maxLines }) : job;
            // The model likes snake_case; keep to dashes where no file beside it uses underscores.
            if (n && !readdirSync(dirname(join(wt, job.source))).some((f) => f.includes('_'))) m.create = join(dirname(m.create), m.create.split('/').pop().replaceAll('_', '-')).replaceAll('\\', '/');
            if (dirname(m.create) !== dirname(job.source) || extname(m.create) !== extname(job.source) || !/^[\w./@-]+$/.test(m.create)) throw new Error(`${m.create || 'no path'} must sit beside ${job.source} with the same extension`);
            if (existsSync(join(wt, m.create))) throw new Error(`${m.create} exists already`);
            const r = moveCode({ text, names: m.names, specifier: specifierFor(m.create, text), maxLines });
            writeFileSync(join(wt, m.create), r.moved);
            writeFileSync(join(wt, job.source), r.source);
            git(wt, 'add', '--', m.create, job.source);
            const c = git(wt, 'commit', '-q', '-m', `refactor: move ${r.names.length} declarations out of ${job.source.split('/').pop()}\n\nMoved unchanged into ${m.create}; ${job.source} re-exports what it exported before.\n\nRefs #${meta.issue}\n\nCo-Authored-By: 9router imp <noreply@anthropic.com>`);
            if (c.code) throw new Error('git commit failed');
            log(`move lane: ${r.names.length} declarations (${r.lines} lines) to ${m.create}`);
            return done('script', false, `Moved ${r.names.join(', ')} to ${m.create}.`, { moveLane: { names: r.names.length, lines: r.lines } });
        } catch (e) {
            git(wt, 'reset', '-q', '--hard');
            git(wt, 'clean', '-qfd');
            why = String(e.message).slice(0, 300);
            log(`move lane: ${why}`);
        }
    }
    return null;
}

/** Ask the model which names to move and what to call the file; no code is written by it. */
async function pick({ job, meta, text, why, ask, options, maxLines }) {
    const prompt = epicPrompt({ repo: meta.repo, file: job.source, text, recipe: { ext: '.test.js' } })
        + `\n\n# What can be moved\nHelpers a name needs move with it; the total may be at most ${maxLines} lines. Pick only from these names (lines with helpers): ${options.map((x) => `${x.name} ${x.lines}`).join(', ')}.`
        + (why ? `\n\nYour last pick could not be moved: ${why}. Pick another group.` : '');
    const r = await ask({ prompt, maxTokens: 8000, minutes: 4, stream: true });
    if (r?.end !== 'success') throw new Error(`the pick failed: ${r?.end || 'no reply'}`);
    const m = parseMove(r.finalText || '');
    if (m.none) throw new Error(`no group picked: ${m.none}`);
    return m;
}
