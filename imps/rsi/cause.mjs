// Why a gate failed, read from the run's transcript, so one gate reason does not lump different causes into one issue (#1112).
// Pure. An id and a label hold only fixed words and a hash (they go into titles of public issues); `text` is raw output.
import { createHash } from 'node:crypto';
import { runSignature } from '../run-signature.mjs';
import { errorKind } from '../run-summary.mjs';
import { headline, stripNoise } from '../failure-noise.mjs';
import { publicOutput } from '../timeouts.mjs';

const EDIT = { 'edit-miss': 'text not found', 'edit-unread': 'file not read', 'bad-tool-call': 'no change or bad input' };
// A refused command is named by its program only when it is a common one: anything else may name a private script.
const PROGRAMS = /^(?:npm|npx|pnpm|yarn|node|git|gh|docker|python3?|pip|pytest|go|cargo|curl|wget|rm|mv|cp|cat|sed|grep|find|ls|mkdir|chmod|pwsh|bash|sh)$/;

/** The line that says what broke, with what varies between runs (paths, hashes, numbers) taken out. */
function normalize(text) {
    const clean = stripNoise(text).replace(/<\/?tool_use_error>/g, '');
    const named = headline(clean).split('\n');
    const line = named.find((l) => /error|ERR!|fatal/i.test(l)) || named.find(Boolean)
        || clean.split('\n').find((l) => l.trim() && !/^\s*(?:Exit code \d+|Failures:)\s*$/i.test(l)) || '';
    return line.replace(/\(?\d[\d.]*ms\)?/g, '').replace(/(?:[A-Za-z]:)?\S*[\\/]\S+/g, '<path>')
        .replace(/\b[0-9a-f]{7,}\b/gi, 'H').replace(/\d+/g, 'N').replace(/\s+/g, ' ').trim().slice(0, 160);
}
const hash = (s) => createHash('sha1').update(s).digest('hex').slice(0, 8);

/** Failed tool calls in a transcript (JSONL text), each with the call that failed. */
function failedCalls(transcript) {
    const calls = new Map(), failed = [];
    for (const line of String(transcript).split('\n')) {
        let e;
        try { e = JSON.parse(line); } catch { continue; }
        for (const c of Array.isArray(e?.message?.content) ? e.message.content : []) {
            if (c.type === 'tool_use') calls.set(c.id, c);
            else if (c.type === 'tool_result' && c.is_error) {
                const text = Array.isArray(c.content) ? c.content.map((x) => x.text || '').join('\n') : String(c.content ?? '');
                failed.push({ call: calls.get(c.tool_use_id), text });
            }
        }
    }
    return failed;
}

function classify({ call, text }) {
    const kind = errorKind(text), tool = /^(Bash|Edit|MultiEdit|Write|Read|Grep|Glob)$/.test(call?.name) ? call.name : 'tool';
    if (/Edit$/.test(tool) && EDIT[kind]) return { id: `edit:${kind}`, label: `failed Edit (${EDIT[kind]})`, text };
    if (kind === 'denied') {
        const word = String(call?.input?.command || '').replace(/^\s*cd\s+[^&;]+(?:&&|;)\s*/, '').trim().split(/\s+/)[0];
        const what = tool === 'Bash' ? `Bash ${PROGRAMS.test(word) ? word : 'command'}` : tool;
        return { id: `denied:${what.replace(' ', ':')}`, label: `refused ${what}`, text };
    }
    const line = normalize(text);
    if (!line) return null;
    const id = hash(`${kind}:${line}`);
    return { id: `error:${kind}:${id}`, label: `repeated ${kind} error ${id}`, text };
}

/** `{id, label, text}` for a failed run, or null when nothing names a cause (the gate reason then stands alone). */
export function runCause(row, transcript = '') {
    const found = failedCalls(transcript).map(classify).filter(Boolean);
    const sig = runSignature(row)?.sig;
    if (sig) return { id: `sig:${sig}`, label: sig, text: found.at(-1)?.text || row.gate?.testTail || '' };
    const seen = new Map();
    for (const f of found) seen.set(f.id, { ...f, n: (seen.get(f.id)?.n || 0) + 1 });
    const top = [...seen.values()].sort((a, b) => b.n - a.n)[0];
    if (top?.n >= 2) return { id: top.id, label: top.label, text: top.text };
    const tail = row.gate?.testTail || row.gate?.lintTail || '';
    const line = normalize(tail);
    return line ? { id: `output:${hash(line)}`, label: `failing output ${hash(line)}`, text: tail } : null;
}

/** Fenced failing lines fit for a public issue, or '' (anything like a credential withholds them all). */
export function causeLines(text, max = 8) {
    // ANSI goes first: a colour code inside a token or a marker would hide it from the checks.
    const lines = publicOutput(stripNoise(text)).split('\n').filter((l) => l.trim()).slice(0, max);
    return lines.length ? `\`\`\`text\n${lines.map((l) => l.slice(0, 200).replace(/`{3,}/g, "'''")).join('\n')}\n\`\`\`` : '';
}
