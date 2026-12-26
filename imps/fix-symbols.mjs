// Functions a brief's "## The fix" says to change that the repo does not contain. Pure; `has(name)` answers "is it in the repo".
// A name is new only when a creation verb introduces it: "Add `x()`", "create a new helper `x()`", not "In `x()` add logging".
const INTRODUCES = /\b(?:add|adds|create|creates|new|introduce|write|implement|extract|export|rename|define)\b(?:\s+(?:a|an|the|new|pure|small|private|module[-\u2010\u2011 ]level|helper|function|method|named|called))*\s*$/i;

// "Create `x.py` with `A` class: `run()`, `step()`": everything the sentence lists belongs to the new thing (osrs#104, 2026-12-26).
const CREATES_WITH = /^\s*(?:[-*]\s+|\d+\.\s+)?create\s+`[^`]+`\s+(?:with|containing|exporting)\b(?:(?!\.\s).)*$/i;

/** The "The fix" section (## or ###), up to the next heading of the same or a higher level. */
function fixSection(body) {
    const lines = String(body).split('\n');
    const at = lines.findIndex((l) => /^#{2,3} The fix\s*$/.test(l));
    if (at < 0) return '';
    const level = lines[at].match(/^#+/)[0].length;
    const end = lines.findIndex((l, i) => i > at && /^(#+) /.test(l) && l.match(/^#+/)[0].length <= level);
    return lines.slice(at + 1, end < 0 ? undefined : end).join('\n');
}

/** Backticked `name()` mentions in "The fix" prose that the brief does not itself add. */
export function fixSymbols(body = '') {
    const fix = fixSection(body);
    const code = [...fix.matchAll(/^~~~[\s\S]*?^~~~/gm)].map((m) => m[0]).join('\n');
    const defined = new Set([...code.matchAll(/(?:function\*?|def|class|const|let|var)\s+([A-Za-z_]\w+)/g)].map((m) => m[1]));
    const prose = fix.replace(/^~~~[\s\S]*?^~~~/gm, '');
    const out = [];
    for (const m of prose.matchAll(/`([A-Za-z_]\w{3,})\(\)`/g)) {
        const name = m[1];
        if (defined.has(name) || out.includes(name)) continue;
        const before = prose.slice(prose.lastIndexOf('\n', m.index) + 1, m.index);
        if (INTRODUCES.test(before) || CREATES_WITH.test(before)) continue;
        out.push(name);
    }
    return out;
}

/** Names from fixSymbols that `has` does not find; [] when all exist. */
export function missingFixSymbols(body, has) {
    return fixSymbols(body).filter((n) => !has(n));
}
