// Output that says nothing about a failure (npm notices, deprecations, Node warnings, stack frames in dependencies) and the
// short "what broke where" summary used when a failure does not fit its bound. Three imp runs (darkmoon#706, farm-3j#591,
// ats-fill#382) had stored tails taken up by npm's upgrade notice and warning lines. Pure text functions.
const ANSI = /\u001b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b[\\])?)/g;
const NOISE = [
    /^npm notice\b/,
    /^npm warn (?:deprecated|EBADENGINE)\b/i,
    /^\(node:\d+\) (?:\[DEP\d+\] )?(?:ExperimentalWarning|DeprecationWarning):/,
    /^\(Use `node --trace-(?:warnings|deprecation)/,
    /^\[notice\] (?:A new release of pip|To update)/,
    /^added \d+ packages\b|^\d+ packages are looking for funding|^\s*run `npm fund`|^found 0 vulnerabilities/,
    // Stack frames inside dependencies or Node itself.
    /^#?\s*(?:at |❯ )(?:.*[ (])?(?:node:[\w/]+:\d+|\S*node_modules[\\/]\S*:\d+)/,
];

/** The output without colour codes and noise lines. */
export function stripNoise(text = '') {
    return String(text).replace(ANSI, '').replace(/\r/g, '').split('\n')
        .filter((l) => !NOISE.some((p) => p.test(l))).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

const NAME = /^\s*not ok \d+(?!.*# TODO)|^\s*(?:✖|✗|×|●) (?!failing tests:)|^\s*FAIL\b|^FAILED |\berror TS\d+|^npm (?:error|ERR!) /;
const MESSAGE = /^(?:# )?\s*(?:\w+\.)*\w*(?:Error|Exception)\b(?: \[\w+\])?:|^E {2,}\S|^\s*(?:error|expected|actual):/;
const LOCATION = /^#?\s*(?:at |❯ |location: ).*:\d+:\d+|^\S+\.py:\d+:/;

/** Failing test names, messages and the first file:line of each, in order, without repeats. '' when there are none. */
export function headline(text = '') {
    const lines = String(text).split('\n');
    const seen = new Set();
    const out = [];
    let wantLocation = true;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const location = LOCATION.test(line);
        const name = !location && NAME.test(line);
        if (name) wantLocation = true;
        else if (location ? !wantLocation : !MESSAGE.test(line)) continue;
        if (location) wantLocation = false;
        // A YAML block ("error: |-") holds its text on the next lines.
        const block = /:\s*\|-?\s*$/.test(line) ? lines.slice(i + 1, i + 5).filter((l) => l.trim()).slice(0, 2) : [];
        const key = [line, ...block].join('\n').replace(/\s*\(?\d[\d.]*ms\)?/g, '').trim();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(line, ...block);
    }
    return out.join('\n');
}
