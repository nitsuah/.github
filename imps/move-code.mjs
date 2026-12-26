// Move named top-level declarations of an ES module into a new file, exactly. A model given this work retyped up to 800
// lines, ran out of time and left duplicates behind (ats-fill#420, fire#889, vigil#707). Private helpers the moved code
// needs move along, so the new file never imports the old one. Anything unclear throws. Pure.
const DECL = /^(export\s+)?(default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(function\*?|class|const|let|var|interface|type|enum)\s+([A-Za-z_$][\w$]*)/;
const REGEX_AFTER = /(?:^|[(,=:[!&|?{};+\-*%~^<>]|=>|\b(?:return|typeof|case|in|of|do|else|throw|void|new|delete|await|yield))\s*$/;

/** The text with strings, comments and regexes blanked (same length), and for each line whether it starts at top level. */
export function scan(text) {
    const out = text.split(''), top = [true], stack = [];
    let i = 0;
    const blank = (to) => { for (; i < to && i < text.length; i++) { if (text[i] === '\n') top.push(false); else out[i] = ' '; } };
    const template = () => { // from after a backtick or a closing `}` to the next `${` or the closing backtick
        let j = i;
        while (j < text.length && text[j] !== '`' && !(text[j] === '$' && text[j + 1] === '{')) j += text[j] === '\\' ? 2 : 1;
        const open = text[j] === '$';
        blank(j + (open ? 2 : 1));
        if (open) stack.push('`');
    };
    while (i < text.length) {
        const c = text[i], two = text.slice(i, i + 2);
        if (two === '//') { const e = text.indexOf('\n', i); blank(e < 0 ? text.length : e); }
        else if (two === '/*') { const e = text.indexOf('*/', i + 2); blank(e < 0 ? text.length : e + 2); }
        else if (c === '`') { out[i++] = ' '; template(); }
        else if (c === '"' || c === "'") { let j = i + 1; while (j < text.length && text[j] !== c && text[j] !== '\n') j += text[j] === '\\' ? 2 : 1; blank(text[j] === c ? j + 1 : j); }
        else if (c === '/' && REGEX_AFTER.test(out.slice(Math.max(0, i - 12), i).join(''))) {
            let j = i + 1, set = false;
            while (j < text.length && text[j] !== '\n' && (set || text[j] !== '/')) { if (text[j] === '[') set = true; if (text[j] === ']') set = false; j += text[j] === '\\' ? 2 : 1; }
            if (text[j] === '/') blank(j + 1); else i++;
        } else {
            if ('({['.includes(c)) stack.push(c);
            else if (')}]'.includes(c)) { if (stack.pop() === '`') { out[i++] = ' '; template(); continue; } }
            if (c === '\n') top.push(stack.length === 0);
            i++;
        }
    }
    if (stack.length) throw new Error('could not read the file: unbalanced brackets');
    return { code: out.join(''), top };
}

/** Top-level statements: { start, end, name, kind, exported } in line numbers, end exclusive, own comment included. */
export function statements(text) {
    const src = text.split('\n'), { code, top } = scan(text), masked = code.split('\n');
    const starts = src.flatMap((l, n) => (top[n] && /^[^\s})\].?:|&+=]/.test(l) && masked[n].trim() ? [n] : []));
    return starts.map((s, k) => {
        let end = s + 1;
        for (let n = s + 1; n < (starts[k + 1] ?? src.length); n++) if (masked[n].trim()) end = n + 1;
        // The last line of a multi-line template or comment is blank once masked; it still belongs to the statement.
        while (end < src.length && !top[end]) end++;
        let start = s;
        while (start > 0 && start > (k ? starts[k - 1] + 1 : 0) && src[start - 1].trim() && !masked[start - 1].trim() && top[start - 1] !== undefined && /^(?:\/\/|\/\*| \*|\s*\*)/.test(src[start - 1])) start--;
        const m = DECL.exec(src[s]);
        return { start, end, line: s, name: m?.[4], kind: m?.[3], exported: Boolean(m?.[1]), isDefault: Boolean(m?.[2]), code: masked.slice(s, end).join('\n'), text: src.slice(s, end).join('\n') };
    });
}

/** The places masked code names `name`, as [text before, text after]; `.name` and an object key `{ name: …` do not count. */
const places = (code, name) => [...code.matchAll(/[A-Za-z_$][\w$]*/g)].filter((m) => m[0] === name && !/[\w$]/.test(code[m.index - 1] || ''))
    .map((m) => [code.slice(Math.max(0, m.index - 200), m.index).trimEnd(), code.slice(m.index + name.length, m.index + name.length + 200)])
    .filter(([before, after]) => !/(?<!\.\.)\.$/.test(before) && !(/[{,]$/.test(before) && /^\s*\??:/.test(after)));
export const uses = (code, name) => places(code, name).length > 0;
const reassigns = (code, name) => places(code, name).some(([before, after]) => /^\s*(?:(?:[-+*/%&|^?]|\*\*|&&|\|\||\?\?|<<|>>>?)?=(?![=>])|\+\+|--)/.test(after) || /(?:\+\+|--)$/.test(before));

/** An import statement as { from, typeOnly, parts: [{ local, text, kind }] }; null for a side-effect import. */
export function parseImport(text) {
    const m = /^import\s+(type\s+)?([\s\S]+?)\s+from\s+(['"][^'"]+['"])([^;\n]*);?\s*$/.exec(text.replace(/\/\/.*$/gm, ''));
    if (!m) return null;
    const named = /\{([\s\S]*)\}/.exec(m[2]), parts = [];
    for (const p of (named ? named[1] : '').split(',').map((x) => x.trim().replace(/\s+/g, ' ')).filter(Boolean)) parts.push({ local: p.replace(/^type /, '').split(' as ').pop(), text: p, kind: 'named' });
    for (const p of m[2].replace(/\{[\s\S]*\}/, '').split(',').map((x) => x.trim()).filter(Boolean)) parts.push({ local: p.split(/\s+as\s+/).pop(), text: p, kind: p.startsWith('*') ? 'star' : 'default' });
    return { from: m[3] + m[4].trimEnd(), typeOnly: Boolean(m[1]), parts };
}

const writeImport = (im, parts) => {
    const named = parts.filter((p) => p.kind === 'named').map((p) => p.text);
    return `import ${im.typeOnly ? 'type ' : ''}${[...parts.filter((p) => p.kind !== 'named').map((p) => p.text), ...(named.length ? [`{ ${named.join(', ')} }`] : [])].join(', ')} from ${im.from};`;
};

/** { source, moved, names, lines } or throws why this move is not exact. `specifier` is how the old file imports the new one. */
export function moveCode({ text, names, specifier, maxLines = 400 }) {
    const crlf = text.includes('\r\n'), all = statements(text.replace(/\r\n/g, '\n')), src = text.replace(/\r\n/g, '\n').split('\n');
    if (!all.some((s) => /^(?:import|export)\b/.test(s.code))) throw new Error('not an ES module: it has no import or export, so nothing can be moved to a module file');
    const decls = new Map();
    for (const s of all.filter((x) => x.name)) { if (decls.has(s.name)) throw new Error(`${s.name} is declared twice`); decls.set(s.name, s); }
    const want = new Set(names);
    for (const n of want) { // a Set visits what is added while it is walked, so helpers of helpers come along too
        const s = decls.get(n);
        if (!s) throw new Error(`${n} is not a top-level declaration`);
        if (s.isDefault) throw new Error(`${n} is the default export`);
        if (/^(?:const|let|var)$/.test(s.kind) && !/^(?:export\s+)?(?:declare\s+)?(?:const|let|var)\s+[\w$]+\s*[:=;]/.test(s.code)) throw new Error(`${n} is not a plain declaration`);
        for (const d of decls.keys()) if (!want.has(d) && uses(s.code, d)) want.add(d);
    }
    const moved = all.filter((s) => want.has(s.name)), rest = all.filter((s) => !want.has(s.name));
    const size = moved.reduce((t, s) => t + s.end - s.start, 0);
    if (size > maxLines) throw new Error(`the move with its helpers is ${size} lines (max ${maxLines})`);
    const imports = rest.filter((s) => /^import\b/.test(s.code) && !/^import\s*\(/.test(s.code)).map((s) => ({ s, im: parseImport(s.text) }));
    const body = rest.filter((s) => !imports.some((x) => x.s === s));
    const movedCode = moved.map((s) => s.code).join('\n'), restCode = body.map((s) => s.code).join('\n');
    for (const s of moved) if (/^(?:let|var)$/.test(s.kind) && reassigns(restCode, s.name)) throw new Error(`${s.name} is reassigned by code that stays`);
    const drop = new Set(), swap = new Map(), head = [];
    for (const { s, im } of imports) {
        if (!im) continue; // a side-effect import stays where it is
        const need = im.parts.filter((p) => uses(movedCode, p.local));
        const keep = im.parts.filter((p) => !need.includes(p) || uses(restCode, p.local));
        if (need.length) head.push(writeImport(im, need));
        if (keep.length < im.parts.length) { for (let n = s.line; n < s.end; n++) drop.add(n); if (keep.length) swap.set(s.line, writeImport(im, keep)); }
    }
    for (const s of moved) for (let n = s.start; n < s.end; n++) drop.add(n);
    const isType = (s) => /^(?:interface|type)$/.test(s.kind);
    const wire = (list, word) => [false, true].flatMap((t) => { const n = list.filter((s) => isType(s) === t).map((s) => s.name); return n.length ? [`${word}${t ? ' type' : ''} { ${n.join(', ')} } from '${specifier}';`] : []; });
    const wiring = [...wire(moved.filter((s) => uses(restCode, s.name) || body.some((b) => /^export\s*(?:type\s*)?\{/.test(b.code) && uses(b.code, s.name))), 'import'), ...wire(moved.filter((s) => s.exported), 'export')];
    const at = Math.max(-1, ...imports.map((x) => x.s.end - 1));
    const directive = /^['"]use (?:client|server)['"];?$/.test(src[all[0].line].trim()) ? all[0].end - 1 : -1;
    const kept = src.flatMap((l, n) => [...(at < 0 && directive < 0 && n === all[0].start ? wiring : []), ...(swap.has(n) ? [swap.get(n)] : drop.has(n) ? [] : [l]), ...(n === (at < 0 ? directive : at) && n >= 0 ? wiring : [])]);
    const globals = src.slice(0, 10).filter((l) => /^\/\*\s*(?:global|globals|eslint-env)\b.*\*\/$/.test(l));
    const blocks = moved.map((s) => src.slice(s.start, s.end).map((l, k) => (s.start + k === s.line && !s.exported ? `export ${l}` : l)).join('\n'));
    const file = [...(directive >= 0 ? [src[all[0].line], ''] : []), ...globals, ...head, ...(globals.length + head.length ? [''] : []), blocks.join('\n\n'), ''].join('\n');
    const old = kept.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
    const eol = (t) => (crlf ? t.replace(/\n/g, '\r\n') : t);
    return { source: eol(old), moved: eol(file), names: moved.map((s) => s.name), lines: size };
}

/** The names that can be moved on their own: [{ name, lines }], where lines counts the helpers that come along. Throws like moveCode. */
export function movable(text, maxLines = 400) {
    const names = statements(text.replace(/\r\n/g, '\n')).filter((s) => s.name && !s.isDefault).map((s) => s.name);
    let why = 'it has no top-level declarations';
    const out = names.flatMap((name) => { try { return [{ name, lines: moveCode({ text, names: [name], specifier: './x', maxLines }).lines }]; } catch (e) { why = e.message; return []; } });
    if (!out.length) throw new Error(`nothing in it can be moved: ${why}`);
    return out;
}
