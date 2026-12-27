// One worker run: transcript summary, tool-error kinds, in-run nudges and stream plumbing.
// No I/O beyond reading a transcript file.
// Moved out of lib.mjs unchanged (pure move); lib.mjs re-exports the public names.
import { readFileSync } from 'node:fs';

const LAST_TOOLS = 6;

// One pass over a `claude -p --output-format stream-json` transcript.
// Everything the RSI loop wants per run: turns and their timing, tool use and
// tool errors by kind, permission denials, tokens, served models (and how
// often the router switched model mid-run), and how the run ended.
export function summarizeRun(events, { startedAt, endedAt } = {}) {
    const s = {
        turns: 0, tools: {}, toolErrors: 0, errorKinds: {}, denials: 0,
        served: [], modelSwitches: 0, turnMs: { max: 0, median: 0 },
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        costEstimateUsd: null, end: 'no-result', isError: true, durationMs: null, finalText: '',
        // How big the per-turn context was, and how long the worker explored before its first edit.
        init: null, firstEditTurn: null, unmetered: true,
        // Where the run was when it stopped (#failure-point): the last few tool names (never inputs),
        // how many times it ran the brief's tests, and the last tool-error kind.
        lastTools: [], testRuns: 0, testRepeats: 0, lastErrorKind: null,
    };
    let toolTurn = 0;
    const stamps = [];
    const streamedText = [];
    let last = null;
    for (const e of events) {
        if (e.type === 'assistant') {
            const model = e.message?.model || e.model;
            if (model) {
                if (!s.served.includes(model)) s.served.push(model);
                if (last && model !== last) s.modelSwitches++;
                last = model;
            }
            if (e._ts) stamps.push(e._ts);
            const content = e.message?.content || [];
            for (const block of content) if (block.type === 'text' && block.text) streamedText.push(block.text);
            const uses = content.filter((c) => c.type === 'tool_use');
            if (uses.length) toolTurn++;
            for (const c of uses) {
                s.tools[c.name] = (s.tools[c.name] || 0) + 1;
                if (s.firstEditTurn == null && (c.name === 'Edit' || c.name === 'Write')) s.firstEditTurn = toolTurn;
                s.lastTools.push(String(c.name || '?').slice(0, 40));
                if (s.lastTools.length > LAST_TOOLS) s.lastTools.shift();
                if (c.name === 'Bash' && /runtest\.mjs/.test(String(c.input?.command || ''))) s.testRuns++;
            }
        } else if (e.type === 'user') {
            for (const c of e.message?.content || []) {
                // runtest-memo replays: test runs the imp asked for with no file changed (a per-stage waste metric).
                if (c.type === 'tool_result' && /runtest: no file changed since the last run/.test(typeof c.content === 'string' ? c.content : JSON.stringify(c.content || ''))) s.testRepeats++;
                if (c.type !== 'tool_result' || !c.is_error) continue;
                s.toolErrors++;
                const k = errorKind(typeof c.content === 'string' ? c.content : JSON.stringify(c.content));
                s.errorKinds[k] = (s.errorKinds[k] || 0) + 1;
                s.lastErrorKind = k;
            }
        } else if (e.type === 'system' && e.subtype === 'init') {
            s.init = { tools: (e.tools || []).length, slashCommands: (e.slash_commands || []).length, skills: (e.skills || []).length };
        } else if (e.type === 'system' && e.subtype === 'permission_denied') {
            s.denials++;
        } else if (e.type === 'result') {
            s.turns = e.num_turns ?? s.turns;
            s.end = e.subtype || 'result';
            s.isError = !!e.is_error;
            s.durationMs = e.duration_ms ?? null;
            s.costEstimateUsd = e.total_cost_usd ?? null;
            s.finalText = String(e.result ?? '').slice(0, 2000);
            const u = e.usage || {};
            s.unmetered = false;
            s.tokens = {
                input: u.input_tokens || 0,
                output: u.output_tokens || 0,
                cacheRead: u.cache_read_input_tokens || 0,
                cacheWrite: u.cache_creation_input_tokens || 0,
            };
        }
    }
    // A turn-capped stream has no result event; preserve the tail of its
    // assistant notes so the one-shot salvage step receives the actual findings.
    if (s.end === 'no-result' && streamedText.length) s.finalText = streamedText.join('\n').slice(-6000);
    const gaps = stamps.slice(1).map((t, i) => t - stamps[i]).sort((a, b) => a - b);
    if (gaps.length) s.turnMs = { max: gaps[gaps.length - 1], median: gaps[Math.floor(gaps.length / 2)] };
    if (s.durationMs == null && startedAt && endedAt) s.durationMs = endedAt - startedAt;
    return s;
}

// Coarse buckets so errors aggregate across runs.
export function errorKind(text = '') {
    if (/pre-commit|FatalError: git failed|husky|hook (?:failed|exited)/i.test(text)) return 'hook-fail';
    if (/String to replace not found/i.test(text)) return 'edit-miss';
    if (/File has not been read yet|must read/i.test(text)) return 'edit-unread';
    if (/InputValidationError|No changes to make/i.test(text)) return 'bad-tool-call';
    if (/permission|not allowed|denied|requires approval/i.test(text)) return 'denied';
    if (/No such file|ENOENT|does not exist/i.test(text)) return 'missing-path';
    if (/exit code [1-9]|Exit code [1-9]/.test(text)) return 'command-failed';
    if (/timed? ?out/i.test(text)) return 'timeout';
    return 'other';
}

// Allowed error kinds the repeat-failure guard tracks.
export const REPEAT_GUARD_KINDS = ['edit-miss', 'edit-unread', 'bad-tool-call', 'missing-path', 'command-failed', 'timeout'];

/**
 * Pure per-run guard for repeated tool failures.
 * Counts occurrences of allowlisted error kinds; on the 3rd occurrence of the same kind,
 * returns a nudge message containing only the normalized kind. State is local to one run.
 * - Saturates each counter at 5.
 * - Tracks at most REPEAT_GUARD_KINDS.length signatures.
 * - Emits at most one nudge per kind.
 * - Unknown/other kinds are ignored.
 * @param {string} kind - The errorKind value (must be in REPEAT_GUARD_KINDS).
 * @param {Object} state - Mutable state object { counts: Map<kind, number>, nudged: Set<kind> }.
 * @returns {string|null} Nudge message or null.
 */
export function repeatFailureGuard(kind, state = { counts: new Map(), nudged: new Set() }) {
    if (!REPEAT_GUARD_KINDS.includes(kind)) return null;
    const counts = state.counts;
    const nudged = state.nudged;
    const current = (counts.get(kind) || 0) + 1;
    counts.set(kind, Math.min(current, 5)); // saturate at 5
    if (current === 3 && !nudged.has(kind)) {
        nudged.add(kind);
        return `Repeated ${kind}: stop repeating the same failed operation, inspect current state, and change approach.`;
    }
    return null;
}

/**
 * Progress nudges for a streaming worker (opt-in with the repeat-failure guard). Pure: returns the
 * message to send after this tool turn, or null. At most one of each per run (tracked in `sent`).
 * - edit: at half the no-edit budget with no Edit/Write yet. Passing runs edit by turn 4 (p50) / 9 (p90);
 *   41% of failed runs (2026-11-17..12-01) never edited and were stopped at turn 21.
 * - budget: at 75% of maxTurns, a remaining-turns reminder ("More with Less", arXiv 2510.16786).
 * Text names no path, input or output. Kill switch: IMPS_PROGRESS_NUDGE=0.
 */
export function progressNudge({ toolTurns, edited, noEditByTurn = 0, maxTurns = 0, elapsedMs = 0, budgetMs = 0, sent = new Set() } = {}) {
    if (noEditByTurn > 0 && !edited && !sent.has('edit')) {
        const at = Math.max(4, Math.ceil(noEditByTurn / 2));
        if (toolTurns >= at && toolTurns < noEditByTurn) {
            sent.add('edit');
            const left = noEditByTurn - toolTurns;
            return `Progress check: ${toolTurns} tool turns and no file edited yet. The run is stopped if there is still no edit in ${left} more turns. Stop exploring: open the file named in "## The fix", make that change with Edit now, then run the runtest command and commit.`;
        }
    }
    if (maxTurns > 0 && !sent.has('budget') && toolTurns >= Math.ceil(maxTurns * 0.75) && toolTurns < maxTurns) {
        sent.add('budget');
        return `Budget check: ${maxTurns - toolTurns} tool turns left of ${maxTurns}. Finish the smallest change that makes the brief's test pass, run the runtest command, and commit. Do not start new exploration.`;
    }
    if (budgetMs > 0 && !sent.has('time') && elapsedMs >= budgetMs * 0.7 && elapsedMs < budgetMs) {
        sent.add('time');
        return `Time check: about ${Math.max(1, Math.round((budgetMs - elapsedMs) / 60000))} min left of ${Math.round(budgetMs / 60000)}. Stop exploring, run the runtest command on what you have, and commit now.`;
    }
    return null;
}

/**
 * Write one JSONL message to a streaming worker's stdin.
 * A false write result means Node accepted the chunk but needs backpressure relief;
 * disable subsequent guard messages and let the worker continue.
 * @param {import('node:stream').Writable} stream
 * @param {Object} message
 * @param {{disabled:boolean, closed:boolean}} state
 * @returns {boolean} true only when the stream accepted the write without backpressure
 */
export function writeStreamJsonMessage(stream, message, state) {
    if (!state || state.disabled || state.closed) return false;
    if (!stream?.writable) {
        state.disabled = true;
        return false;
    }
    try {
        const accepted = stream.write(JSON.stringify(message) + '\n');
        if (!accepted) state.disabled = true;
        return accepted;
    } catch {
        state.disabled = true;
        return false;
    }
}

/**
 * The agent's own words for the salvage step, untruncated: the full `result`
 * event when there is one (summarizeRun keeps only its first 2,000 characters,
 * and the JSON block is usually at the end), else its streamed assistant text.
 * The last 6,000 characters are kept.
 */
export function agentNotes(file, fallback = '') {
    let result = '';
    const texts = [];
    try {
        for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
            if (!line.trim()) continue;
            let e;
            try { e = JSON.parse(line); } catch { continue; }
            if (e.type === 'result' && typeof e.result === 'string') result = e.result;
            else if (e.type === 'assistant') for (const b of e.message?.content || []) if (b?.type === 'text' && b.text) texts.push(b.text);
        }
    } catch { /* no transcript */ }
    const text = result || texts.join('\n') || String(fallback || '');
    return text.slice(-6000);
}

/**
 * A follow-up for an Edit that failed again. `state` is a Map local to one run; `read` returns a file's text.
 * Returns the message to send, or null.
 */
export function editRetryNudge(input = {}, error = '', state = new Map(), read = (f) => readFileSync(f, 'utf8')) {
    const same = /No changes to make/i.test(error);
    if (!same && !/String to replace not found/i.test(error)) return null;
    const { file_path: file = '', old_string: old = '' } = input;
    const key = `${file}\n${old}`;
    const n = (state.get(key) || 0) + 1;
    state.set(key, n);
    if (n !== 2 && n !== 4) return null;
    if (same) return 'old_string and new_string are identical, so this Edit can never change anything: the file already holds that text. Do not send it again. Run the runtest command, or change a different line.';
    let lines;
    try { lines = String(read(file)).split(/\r?\n/); } catch { return null; }
    const words = new Set(String(old).match(/\w+/g) || []);
    const score = (l) => (l.match(/\w+/g) || []).filter((w) => words.has(w)).length;
    let best = 0;
    lines.forEach((l, i) => { if (score(l) > score(lines[best])) best = i; });
    const from = Math.max(0, best - 3);
    const excerpt = lines.slice(from, from + 12).join('\n');
    return `That exact Edit has failed ${n} times and will fail again. These are the current lines of the file from line ${from + 1}:\n${excerpt}\nCopy old_string from these lines exactly, or make a different change.`;
}

/**
 * Fold OpenAI-style server-sent events into a chat result. `buffer` is the text
 * received so far; returns the updated state and the unfinished tail to keep.
 * Pure, so `chat({ stream: true })` can be tested without a network.
 */
export function foldChatStream(state, buffer) {
    const next = { content: '', finish: null, model: null, usage: null, ...state };
    const lines = String(buffer).split('\n');
    const rest = lines.pop(); // possibly a partial line
    for (const raw of lines) {
        const line = raw.trim();
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        let ev;
        try {
            ev = JSON.parse(data);
        } catch {
            continue;
        }
        const choice = ev.choices?.[0];
        if (choice?.delta?.content) next.content += choice.delta.content;
        if (choice?.finish_reason) next.finish = choice.finish_reason;
        if (ev.model) next.model = ev.model;
        if (ev.usage) next.usage = ev.usage;
    }
    return { state: next, rest };
}
