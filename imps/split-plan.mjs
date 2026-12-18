// Tastemaker slice plan: read the ordered `## Slices` list that tastemaker.mjs `tasteBody` writes into an `imp:split` issue and render one
// child issue per slice, with no model call. Pure; tested in split-plan.test.mjs. The state machine is split-state.mjs, the loop splitter.mjs.
const PATH = /`([\w@.[\]-]+(?:\/[\w@.[\]-]+)+\.[A-Za-z0-9]{1,5})`/g;

export const SKIP_LABELS = /^security$|^ux-review$|^parked$|^taste:veto$|^imp:(?:ready|working|pr)$/;

/** The numbered items under `## Slices`: `n` is the 1-based position, `files` the distinct backticked repo paths. */
export function parseSlices(body) {
    const lines = String(body || '').split(/\r?\n/);
    const at = lines.findIndex((l) => /^##\s+Slices\s*$/.test(l));
    if (at < 0) return [];
    const out = [];
    for (let i = at + 1; i < lines.length; i++) {
        const m = /^\s*(\d+)[.)]\s+(.+)$/.exec(lines[i]);
        if (m) {
            const text = m[2].trim();
            out.push({ n: out.length + 1, text, files: [...new Set([...text.matchAll(PATH)].map((p) => p[1]))] });
        } else if (/^##\s/.test(lines[i]) || (lines[i].trim() === '' && out.length && !/^\s*\d+[.)]\s+\S/.test(lines[i + 1] ?? ''))) break;
    }
    return out;
}

/** The tastemaker's decision lines, which every child carries so its imp does not make its own product calls. */
export const contextOf = (body) => String(body || '').split(/\r?\n/).filter((l) => /^\*\*(?:Decision\*\*|In:\*\*|Out:\*\*)/.test(l)).join('\n').slice(0, 1200);

/** `{ slices, context }` for a tastemaker plan that the splitter owns, else null. */
export function planItem(issue = {}, owner) {
    const labels = (issue.labels || []).map((l) => (typeof l === 'string' ? l : l.name));
    const login = typeof issue.author === 'string' ? issue.author : issue.author?.login;
    if (!labels.includes('imp:split') || !labels.includes('taste') || labels.some((l) => SKIP_LABELS.test(l))) return null;
    if (String(login).toLowerCase() !== String(owner).toLowerCase() || !String(issue.body || '').includes('<!-- imp-taste -->')) return null;
    const slices = parseSlices(issue.body);
    return slices.length >= 2 && slices.length <= 8 ? { slices, context: contextOf(issue.body) } : null;
}

/** Slice `n` (1-based) as a child issue. The marker line ties it to its parent; the later parts are named so the imp leaves them alone. */
export function childIssue({ parent, parentTitle, slices, n, context }) {
    const of = slices.length;
    const later = slices.slice(n);
    return {
        title: `${parentTitle} (part ${n} of ${of})`.slice(0, 120),
        body: [`<!-- imp-split-child ${JSON.stringify({ parent, n, of })} -->`, `Part ${n} of ${of} of #${parent}: ${parentTitle}`, '', '## Do this part only', slices[n - 1].text,
            ...(context ? ['', `## Context from #${parent}`, context] : []),
            ...(later.length ? ['', '## Not in this issue', ...later.map((s) => `- part ${s.n}: ${s.text}`)] : [])].join('\n'),
    };
}
