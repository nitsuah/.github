// Kit-wide guards for the bug class seen in dispatch.jsonl: a name used but never
// imported or declared (`isGitDirty is not defined`, `MACHINE is not defined`)
// only blows up at runtime, mid-cycle. Plus the no-edit fail-fast knob.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULTS } from './defaults.mjs';
import { kitFiles } from './kit-files.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const src = (f) => readFileSync(join(HERE, f), 'utf8');
// The dispatcher: the script and the modules split from it (dispatch-ctx.mjs holds the shared state).
const DISPATCH = ['dispatch.mjs', 'dispatch-router.mjs', 'dispatch-github.mjs', 'dispatch-proc.mjs', 'dispatch-claims.mjs', 'dispatch-sweeps.mjs', 'dispatch-work.mjs', 'dispatch-lock.mjs', 'dispatch-pick.mjs'];
// Follows `export * from './x.mjs'` and `export { a, b as c } from './x.mjs'`, so a module split into
// siblings (pure moves + re-exports, e.g. lib.mjs -> claims.mjs) still satisfies every importer.
// `f` is a kit-relative POSIX path (`lib.mjs`, `groom/groom-lib.mjs`); specifiers resolve against the importing file's folder, so `./sub/x.mjs` and `../x.mjs` work.
const resolveSpec = (from, spec) => posix.normalize(posix.join(posix.dirname(from), spec));
const exported = (f, seen = new Set()) => {
    if (seen.has(f)) return new Set();
    seen.add(f);
    const text = src(f);
    const names = new Set([...text.matchAll(/^export\s+(?:async\s+)?(?:function\*?|const|let|class)\s+(\w+)/gm)].map((m) => m[1]));
    // `export const { values: o } = parseArgs(...)`: the destructured names are exports too.
    for (const m of text.matchAll(/^export\s+(?:const|let)\s+\{([^}]*)\}\s*=/gm)) for (const part of m[1].split(',')) if (part.trim()) names.add(part.split(':').pop().trim());
    for (const m of text.matchAll(/^export\s+(?:const|let)\s+\[([^\]]*)\]\s*=/gm)) for (const part of m[1].split(',')) if (part.trim()) names.add(part.trim().replace(/^\.\.\./, ''));
    for (const m of text.matchAll(/^export\s*\*\s*from\s*'(\.{1,2}\/[\w./-]+\.mjs)'/gm)) for (const n of exported(resolveSpec(f, m[1]), seen)) names.add(n);
    for (const m of text.matchAll(/^export\s*\{([^}]*)\}\s*from\s*'\.{1,2}\/[\w./-]+\.mjs'/gm))
        for (const part of m[1].split(',').map((x) => x.trim()).filter(Boolean)) names.add(part.split(/\s+as\s+/).pop());
    return names;
};

test('every named import from a sibling module resolves to an export', () => {
    const files = kitFiles({ ext: '.mjs', tests: false });
    for (const f of readdirSync(HERE).filter((x) => x.endsWith('.mjs') && !x.endsWith('.test.mjs'))) assert.ok(files.includes(f), `${f} is not scanned`);
    assert.ok(files.includes('groom/groom-lib.mjs'), 'modules in subfolders are scanned');
    for (const f of files) {
        for (const m of src(f).matchAll(/import\s*\{([^}]*)\}\s*from\s*'(\.{1,2}\/[\w./-]+\.mjs)'/g)) {
            const have = exported(resolveSpec(f, m[2]));
            for (const name of m[1].split(',').map((s) => s.trim().split(/\s+as\s+/)[0]).filter(Boolean))
                assert.ok(have.has(name), `${f} imports ${name} from ${m[2]}, which does not export it`);
        }
    }
});

test('import resolution follows ./sub/x.mjs and ../x.mjs', () => {
    assert.equal(resolveSpec('groom/groom-lib.mjs', '../lib.mjs'), 'lib.mjs');
    assert.equal(resolveSpec('lib.mjs', './groom/groom-lib.mjs'), 'groom/groom-lib.mjs');
    assert.ok(exported('groom/groom-lib.mjs').has('runGroom'));
    assert.ok(exported('groom/groom-select.mjs').has('groomEligible'));
});

test('re-exports count as exports, and a split module is reachable through lib.mjs', async () => {
    const lib = await import('./lib.mjs');
    const claims = await import('./claims.mjs');
    for (const name of Object.keys(claims)) assert.equal(lib[name], claims[name], `lib.mjs re-exports ${name}`);
    assert.ok(exported('lib.mjs').has('parseClaim'));
    assert.ok(exported('lib.mjs').has('COMMIT_RECOVERY_FAILED'));
});

test('dispatch.mjs has MACHINE, which the claim heartbeat and stranded-claim sweep use (declared in dispatch-ctx.mjs)', () => {
    assert.match(src('dispatch-ctx.mjs'), /^export const MACHINE\b/m);
    for (const f of ['dispatch.mjs', 'dispatch-claims.mjs']) assert.match(src(f), /^import \{[^}]*\bMACHINE\b[^}]*\} from '\.\/dispatch-ctx\.mjs';\r?$/m, f);
});

test('dispatch-ctx.mjs holds the moved state, and the dispatcher no longer declares it', () => {
    const ctx = src('dispatch-ctx.mjs');
    for (const name of ['HOME', 'HOME_CONFIG', 'MACHINE', 'PROVENANCE', 'LOG', 'dry', 'perRepo', 'queueOwners', 'excludedRepos', 'lastIssueEvent', 'log', 'gh', 'ghJson']) {
        assert.match(ctx, new RegExp(`^export (?:const|let) ${name}\\b`, 'm'), name);
        for (const f of DISPATCH) assert.doesNotMatch(src(f), new RegExp(`^(?:export\\s+)?(?:const|let) ${name}\\b`, 'm'), `${f}: ${name}`);
    }
    assert.match(ctx, /^export const \{ values: o \} = parseArgs\(/m);
    assert.ok(exported('dispatch-ctx.mjs').has('o'));
});

test('imp.mjs imports isGitDirty, which the ledger row provenance calls', () => {
    assert.match(src('imp.mjs'), /import \{[^}]*\bisGitDirty\b[^}]*\} from '\.\/runner\.mjs'/);
    assert.ok(exported('runner.mjs').has('isGitDirty'));
});

test('no-edit fail-fast is on by default and configurable', async () => {
    assert.equal(DEFAULTS.noEditTurns, 20);
    const { resolveNoEditTurns } = await import('./runner.mjs');
    assert.equal(resolveNoEditTurns({}, {}), 20);
    assert.equal(resolveNoEditTurns({ noEditTurns: 12 }, {}), 12);
    assert.equal(resolveNoEditTurns({ noEditTurns: 12 }, { IMPS_NO_EDIT_TURNS: '5' }), 5);
    assert.equal(resolveNoEditTurns({ noEditTurns: 0 }, {}), 0); // 0 turns it off
    assert.equal(resolveNoEditTurns({}, { IMPS_NO_EDIT_TURNS: '' }), 20); // empty is unset, not 0
    assert.equal(resolveNoEditTurns({ noEditTurns: 7 }, { IMPS_NO_EDIT_TURNS: '  ' }), 7);
    assert.equal(resolveNoEditTurns({}, { IMPS_NO_EDIT_TURNS: '0' }), 0); // explicit 0 still disables
    assert.equal(resolveNoEditTurns({ noEditTurns: 'x' }, {}), 20); // junk falls back
});

test('max-turn cap is configurable and zero disables it', async () => {
    assert.equal(DEFAULTS.maxTurns, 60);
    const { resolveMaxTurns } = await import('./runner.mjs');
    assert.equal(resolveMaxTurns({}, {}), 60);
    assert.equal(resolveMaxTurns({ maxTurns: 25 }), 25);
    assert.equal(resolveMaxTurns({ maxTurns: 0 }), 0);
    assert.equal(resolveMaxTurns({ maxTurns: '0' }), 0);
    assert.equal(resolveMaxTurns({ maxTurns: '' }), 60);
    assert.equal(resolveMaxTurns({ maxTurns: 'invalid' }), 60);
});


test('dispatch skips missing target checkouts before pickIssues and logs only locally', () => {
    const dispatch = src('dispatch.mjs');
    const preflightAt = dispatch.indexOf('targetCheckout(i.repo');
    const pickAt = dispatch.indexOf('= pickCycle(queued, repos)');
    assert.match(src('dispatch-pick.mjs'), /const batch = pickIssues/);
    assert.ok(preflightAt >= 0, 'dispatcher invokes the checkout preflight');
    assert.ok(pickAt > preflightAt, 'preflight occurs before pickIssues slot accounting');
    assert.match(dispatch, /event: 'skip-missing-checkout'/);
    assert.match(dispatch, /const codeRoot = resolveImpsCodeRoot\(\)/);
    assert.match(dispatch, /queuedBeforePreflight: queuedRaw\.length/);
    const preflightBlock = dispatch.slice(preflightAt, pickAt);
    assert.doesNotMatch(preflightBlock, /\b(?:comment|relabel|work)\s*\(/, 'missing checkout handling must not comment, relabel, or claim');
});

test('imp gate attaches failure diagnostics to non-zero test/lint command results', () => {
    const imp = src('imp-gate.mjs');
    assert.match(imp, /extractFailureDiagnostic/);
    assert.match(imp, /if \(p\.status !== 0 \|\| p\.signal \|\| p\.error\)/);
    assert.match(imp, /diagnostic:\s*extractFailureDiagnostic\(/);
    assert.match(imp, /ends\[key\]\s*=/);
});
