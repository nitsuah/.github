// What an imp (and the next attempt) gets to see of a failing command. The last 60 lines of a test run are usually the tests
// that passed after the one that failed: in ats-fill#336 the failure was test 4 of 22, the imp never saw it, and it ran
// the tests 41 times. Pure text functions; callers redact before anything is stored or posted.
import { lastLines, redactSecrets, tailOutput } from './lib.mjs';
import { headline, stripNoise } from './failure-noise.mjs';

const ANSI = /\u001b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b[\\])?)/g;
// Node TAP, vitest/jest, pytest, tsc, eslint, ruff, Python and JS errors, GitHub Actions.
const FAIL_LINE = /^\s*not ok \d+|^\s*(?:✖|✗|×|●|❯) \S|^\s*FAIL\b|^FAILED |^_{3,} .+ _{3,}$|^E {2,}\S|\berror TS\d+|^\s*\d+:\d+\s+error\b|^\S+:\d+:\d+: \w+\d+:? |^[A-Z]{1,4}\d{3} |##\[error\]|^npm (?:error|ERR!) /;
// An error message on its own line. A passing test can log these too, so they get a small share and never crowd out a failure.
const ERROR_LINE = /^(?:# )?\s*(?:\w+\.)*\w*(?:Error|Exception)\b(?: \[\w+\])?:/;
const ERROR_LINES_MAX = 20;
const BEFORE = 1;
const AFTER = 14;

/**
 * True when Node 22's test runner reports a failure but counts none and exits 0: a `describe` block that throws while loading,
 * so none of its tests ran (merman#100 merged that way). A failing `todo` test is allowed.
 */
export function hiddenTestError(text = '') {
    const out = String(text).replace(ANSI, '').replace(/\r/g, '');
    if (!/^(?:#|ℹ) fail 0$/m.test(out)) return false;
    return /^ *not ok \d+ - (?!.*# TODO)/m.test(out) || /^✖ (?!failing tests:)(?!.*# TODO).*\(\d[\d.]*ms\)$/m.test(out.split('✖ failing tests:')[1] || '');
}

/** The failing parts of an output with a little context, or '' when none are recognised. Keeps the first ones. */
export function failureExcerpt(text = '', maxLines = 70, maxChars = 6000) {
    const lines = stripNoise(text).split('\n');
    const keep = new Set();
    const take = (pattern, limit) => {
        for (let i = 0; i < lines.length && keep.size < limit; i++) {
            if (!pattern.test(lines[i])) continue;
            for (let j = Math.max(0, i - BEFORE); j <= Math.min(lines.length - 1, i + AFTER) && keep.size < limit; j++) {
                // The next passing test ends this failure's block.
                if (j > i && /^\s*(?:ok \d+|✓|√|PASS\b|PASSED\b)/.test(lines[j])) break;
                keep.add(j);
            }
        }
    };
    take(FAIL_LINE, maxLines - ERROR_LINES_MAX);
    take(ERROR_LINE, Math.min(maxLines, keep.size + ERROR_LINES_MAX));
    const out = [];
    let prev = null;
    for (const i of [...keep].sort((a, b) => a - b)) {
        if (prev !== null && i !== prev + 1) out.push('...');
        out.push(lines[i]);
        prev = i;
    }
    return out.join('\n').slice(0, maxChars).trim();
}

const UNKNOWN = 'No failure line recognised; end of the output without npm and warning noise:';
const ALL_NOISE = 'Only npm and warning noise was captured; raw end of the output:';

/** What runtest prints: a short tail when the command passed, the failures and then the summary when it did not. */
export function impOutput(text, status) {
    if (status === 0) return lastLines(text, 15);
    const excerpt = failureExcerpt(text);
    const clean = stripNoise(text);
    if (excerpt) return `Failures:\n${excerpt}\n\nEnd of the output:\n${lastLines(clean, 20)}`;
    return clean ? `${UNKNOWN}\n${lastLines(clean)}` : `${ALL_NOISE}\n${lastLines(text)}`;
}

// The failures within `max` characters. When they do not fit, names, messages and file:line come first.
function fitFailures(text, max) {
    const excerpt = redactSecrets(failureExcerpt(text));
    if (excerpt.length <= max) return excerpt;
    const head = redactSecrets(headline(stripNoise(text))).slice(0, max);
    const rest = max - head.length - 5;
    if (!head) return excerpt.slice(0, max).trim();
    return (rest > 200 ? `${head}\n---\n${excerpt.slice(0, rest)}` : head).trim();
}

/** The bounded, redacted text kept in the ledger and handed to the next attempt: the failures, or else the filtered tail. */
export function failureTail(text, max) {
    const failures = fitFailures(text, max);
    if (failures) return failures;
    const clean = stripNoise(text);
    const note = clean ? UNKNOWN : ALL_NOISE;
    const tail = tailOutput(clean || text, max - note.length - 1);
    return tail ? `${note}\n${tail}` : '';
}

/**
 * A gate step's stored output, at most about 1500 characters: the next attempt's brief keeps only the last 1500
 * (attempts.mjs), so anything longer loses the failure that leads it. Both streams are searched together.
 */
export function gateTail({ status, stdout, stderr }) {
    if (status === 0) return [tailOutput(stdout || '', 900), tailOutput(stderr || '', 500)].filter(Boolean).join('\n');
    const failures = fitFailures(`${stdout || ''}\n${stderr || ''}`, 1150);
    if (failures) {
        // A stderr without a failure line of its own can still say why (killed, command not found).
        const extra = failureExcerpt(stderr || '') ? '' : tailOutput(stripNoise(stderr || ''), 300);
        return [failures, extra].filter(Boolean).join('\n');
    }
    const out = stripNoise(stdout || '');
    const err = stripNoise(stderr || '');
    const note = out || err ? UNKNOWN : ALL_NOISE;
    const tails = out || err ? [tailOutput(out, 900), tailOutput(err, 450)] : [tailOutput(stdout || '', 900), tailOutput(stderr || '', 450)];
    return tails.some(Boolean) ? [note, ...tails].filter(Boolean).join('\n') : '';
}

/** A failed Actions job log, without gh's "job<TAB>step<TAB>timestamp" prefix: the failures, or else the last lines. */
export function ciLogExcerpt(log, max = 3000) {
    const plain = String(log).split('\n').map((l) => l.replace(/^[^\t\n]*\t[^\t\n]*\t\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z ?/, '')).join('\n');
    return failureTail(plain, max);
}
