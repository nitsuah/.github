// Functions a brief's "## The fix" says to change that the repo does not contain. Pure; `has(name)` answers "is it in the repo".
const NEW_WORD = /\b(?:add|adds|create|creates|new|introduce|write|implement|extract|export|rename|define)\b/i;

/** Backticked `name()` mentions in "## The fix" prose that the brief does not itself add. */
export function fixSymbols(body = '') {
    const fix = (String(body).match(/## The fix([\s\S]*?)(?=\n## |$)/) || [])[1] || '';
    const code = [...fix.matchAll(/^~~~[\s\S]*?^~~~/gm)].map((m) => m[0]).join('\n');
    const defined = new Set([...code.matchAll(/(?:function\*?|def|class|const|let|var)\s+([A-Za-z_]\w+)/g)].map((m) => m[1]));
    const prose = fix.replace(/^~~~[\s\S]*?^~~~/gm, '');
    const out = [];
    for (const m of prose.matchAll(/`([A-Za-z_]\w{3,})\(\)`/g)) {
        const name = m[1];
        if (defined.has(name) || out.includes(name)) continue;
        const end = prose.indexOf('\n', m.index);
        const line = prose.slice(prose.lastIndexOf('\n', m.index) + 1, end < 0 ? undefined : end);
        if (NEW_WORD.test(line)) continue;
        out.push(name);
    }
    return out;
}

/** Names from fixSymbols that `has` does not find; [] when all exist. */
export function missingFixSymbols(body, has) {
    return fixSymbols(body).filter((n) => !has(n));
}
