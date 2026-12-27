// node --test imps/groom-det.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { skipReason, issueFiles, templateBrief, partText, wholeSuite, decide, runGroomDet, briefHash, GROOM_MARK, groomCap, cachedGh } from './groom-det.mjs';
import { BRIEF_MARK, parseBrief } from '../lib.mjs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TEST = 'docker run --rm -v {wt}:/app -v imp-nm-merman:/app/node_modules -w /app node:22 sh -c "npm ci --no-audit --no-fund && npx tsx --test tests/unit/parse-helpers.test.ts"';
const LINT = 'docker run --rm -v {wt}:/app -v imp-nm-merman:/app/node_modules -w /app node:22 sh -c "npm ci --no-audit --no-fund && npm run typecheck"';
const example = `---\nrepo: merman\nissue: 54\nmaxLines: 30\nallow: tests/unit/parse-helpers.test.ts\ntest: ${TEST}\nlint: ${LINT}\n---\n## Goal\nx in \`tests/unit/parse-helpers.test.ts\`\n`;
const tree = ['package.json', 'src/app/utils/routeEdge.ts', 'src/app/utils/parseMermaid.ts', 'tests/unit/parse-helpers.test.ts'];
const issue = (over = {}) => ({ repo: 'merman', number: 55, author: 'nitsuah', labels: [], title: 'test(route): cover reconnect-anchor overlap fallback',
    body: 'Add focused unit coverage for reconnectAnchors in routeEdge.ts. Test-only.', ...over });
const posted = (brief, extra = '') => ({ author: { login: 'nitsuah' }, body: `${BRIEF_MARK}\n\`\`\`markdown\n${brief}\n\`\`\`${extra}` });
const goodBrief = `---\nrepo: kryptos\nissue: 381\nmaxLines: 60\nallow: tests/unit/test_logging.py\ntest: docker run --rm -v "{wt}:/app" -w /app python:3.12-slim sh -c "pip install pytest && pytest -q tests/unit/test_logging.py"\n---\n## Goal\nCover setup_logging in \`tests/unit/test_logging.py\`.\n`;

test('skipReason: exclusion labels, Austin-only, bookkeeping and research stay out', () => {
    for (const l of ['parked', 'safety-critical', 'ux-review', 'security', 'vuln:needs-human', 'bot:repo-health', 'felguard:lane-verify', 'imp:failed'])
        assert.ok(skipReason(issue({ labels: [{ name: l }] })), l);
    assert.match(skipReason(issue({ title: 'Deploy fails: Cloudflare token has no access to the Worker' })), /Austin/);
    assert.match(skipReason(issue({ title: 'Set the price in the Stripe dashboard.' })), /Austin/);
    assert.match(skipReason(issue({ title: 'Set price at https://dashboard.stripe.com/products' })), /Austin/);
    assert.match(skipReason(issue({ title: 'Fix the billing-portal settings' })), /Austin/);
    // vigil#769: a repo path is not a third-party console.
    assert.equal(skipReason(issue({ body: 'Add `components/dashboard/BranchModal.tsx` and lib/billing/plan.ts' })), null);
    assert.match(skipReason(issue({ title: 'imps heartbeat: YOKAI' })), /bookkeeping/);
    assert.match(skipReason(issue({ title: 'research: verify Sanborn K4 statements against primary sources' })), /browser/);
    assert.match(skipReason(issue({ repo: 'security-program' })), /never groomed/);
    assert.equal(skipReason(issue()), null);
    assert.equal(skipReason(issue({ labels: ['imp', 'testing', 'felguard:triaged'] })), null);
});

test('issueFiles resolves bare file names with exactly one match in the tree', () => {
    assert.deepEqual(issueFiles('fix routeEdge.ts and src/app/utils/parseMermaid.ts', tree), ['src/app/utils/parseMermaid.ts', 'src/app/utils/routeEdge.ts']);
    assert.deepEqual(issueFiles('touch index.ts', ['a/index.ts', 'b/index.ts']), []);
});

test('templateBrief: a test issue gets a new test file beside the repo test naming, and the copied commands target it', () => {
    const t = templateBrief({ ...issue(), tree, example });
    assert.match(t.brief, /^allow: tests\/unit\/routeEdge\.test\.ts$/m);
    assert.match(t.brief, /npx tsx --test tests\/unit\/routeEdge\.test\.ts"$/m);
    assert.match(t.brief, /^lint: .*typecheck"$/m);
    assert.match(t.brief, /`src\/app\/utils\/routeEdge\.ts`/);
    assert.match(t.brief, /Test-only: no runtime/);
});

test('templateBrief: "split <file>" becomes a move brief that may add a file beside the old one', () => {
    const files = [...tree, 'tests/unit/parseMermaid.test.ts', 'tests/unit/big.test.ts'];
    const t = templateBrief({ ...issue({ title: 'refactor: split parseMermaid.ts (631 lines) into modules', body: 'Add tests. See src/app/utils/routeEdge.ts.' }), tree: files, example });
    const { meta, body } = parseBrief(t.brief);
    assert.equal(meta.move, 'true');
    assert.equal(String(meta.maxMovedLines), '800');
    assert.equal(meta.allow, 'src/app/utils/parseMermaid.ts,src/app/utils/,tests/unit/parseMermaid.test.ts');
    assert.match(meta.test, /parseMermaid\.test\.ts/);
    assert.match(body, /exactly as they are/);
    assert.equal(decide({ issue: issue({ title: 'refactor: split parseMermaid.ts (631 lines) into modules', body: 'x' }), tree: files, example }).action, 'promote');
    assert.match(templateBrief({ ...issue({ title: 'refactor: split tests/unit/big.test.ts (1025 lines)', body: '' }), tree: files, example }).reason, /splits a test file/);
});

test('templateBrief: one part of a split issue is briefed from that part, new file included', () => {
    const body = ['<!-- imp-split-child {"parent":503,"n":1,"of":6} -->', 'Part 1 of 6 of #503', '', '## Do this part only', 'Create src/app/shapes/body.tsx and move the body out of src/app/utils/routeEdge.ts.', '',
        '## Context from #503', 'Add tests. Also touches src/app/utils/parseMermaid.ts.'].join('\n');
    const t = templateBrief({ ...issue({ title: 'Extract bodies (part 1 of 6)', body }), tree: [...tree, 'tests/unit/routeEdge.test.ts'], example });
    const { meta } = parseBrief(t.brief);
    assert.match(meta.allow, /^src\/app\/utils\/routeEdge\.ts,src\/app\/shapes\/body\.tsx/);
    assert.doesNotMatch(meta.allow, /parseMermaid/);
    assert.equal(meta.move, 'true');
    assert.match(t.brief, /body\.tsx` \(new file\)/);
    assert.equal(partText('## Do this part only\nx'), null, 'only a split child');
});

test('templateBrief: an ordinary code issue still gets a brief for its source file and test', () => {
    const t = templateBrief({ ...issue({ title: 'Fix parseMermaid.ts label handling', body: 'Labels are cut off.' }), tree: [...tree, 'tests/unit/parseMermaid.test.ts'], example });
    const { meta } = parseBrief(t.brief);
    assert.equal(meta.allow, 'src/app/utils/parseMermaid.ts,tests/unit/parseMermaid.test.ts');
    assert.equal(meta.move, undefined);
});

test('templateBrief: a pnpm repo never gets the npm ci of an older brief', () => {
    const t = templateBrief({ ...issue(), tree: [...tree, 'pnpm-lock.yaml'], example });
    const { meta } = parseBrief(t.brief);
    assert.doesNotMatch(`${meta.test} ${meta.lint}`, /npm ci/);
    assert.match(meta.test, /pnpm install --frozen-lockfile/);
});

test('templateBrief holds issues that name no real file or have no example', () => {
    assert.match(templateBrief({ ...issue({ body: 'make it faster' }), tree, example }).reason, /names no file/);
    assert.match(templateBrief({ ...issue(), tree, example: null }).reason, /no earlier brief/);
});

test('templateBrief: example whose test command ends in tests/__init__.py gives a reason', () => {
    const exWithInit = `---\nrepo: merman\nissue: 54\nmaxLines: 30\nallow: tests/unit/parse-helpers.test.ts\ntest: docker run --rm npx tsx --test tests/__init__.py\nlint: docker run --rm npm run typecheck\n---\n## Goal\nx in \`tests/unit/parse-helpers.test.ts\`\n`;
    const result = templateBrief({ ...issue(), tree, example: exWithInit });
    assert.ok(result.reason);
    assert.match(result.reason, /earlier brief test command selects no test file/);
});

test('templateBrief: example whose lint command names a file in tree that the issue does not name gives a brief with no lint line', () => {
    const exWithExtraLint = `---\nrepo: merman\nissue: 54\nmaxLines: 30\nallow: tests/unit/parse-helpers.test.ts\ntest: ${TEST}\nlint: docker run --rm eslint src/app/utils/routeEdge.ts src/app/utils/parseMermaid.ts\n---\n## Goal\nx in \`tests/unit/parse-helpers.test.ts\`\n`;
    const result = templateBrief({ ...issue(), tree, example: exWithExtraLint });
    assert.ok(result.brief);
    assert.equal(result.brief.includes('lint:'), false);
});

test('templateBrief: issue naming src/pkg/__init__.py never puts tests/__init__.py in allow', () => {
    const treeWithPkg = [...tree, 'src/pkg/__init__.py', 'tests/__init__.py'];
    const issueWithInit = issue({ body: 'Change src/pkg/__init__.py' });
    const result = templateBrief({ ...issueWithInit, tree: treeWithPkg, example });
    assert.ok(result.brief);
    assert.equal(result.brief.includes('tests/__init__.py'), false);
});

test('templateBrief: a conftest.py the issue names stays out of allow and the test command', () => {
    const result = templateBrief({ ...issue({ body: 'Change src/app/utils/routeEdge.ts; fixtures live in tests/conftest.py' }), tree: [...tree, 'tests/conftest.py'], example });
    assert.ok(result.brief);
    const { meta } = parseBrief(result.brief);
    assert.equal(meta.allow.includes('conftest'), false, meta.allow);
    assert.equal(meta.test.includes('conftest'), false, meta.test);
});

test('templateBrief: a lint tool path is not a target, so a lint naming only the issue file is kept', () => {
    const ex = example.replace(/^lint: .*$/m, 'lint: docker run --rm node_modules/.bin/eslint src/app/utils/routeEdge.ts');
    const result = templateBrief({ ...issue({ body: 'Change src/app/utils/routeEdge.ts' }), tree, example: ex });
    assert.match(result.brief, /^lint: .*node_modules\/\.bin\/eslint src\/app\/utils\/routeEdge\.ts$/m);
});

test('decide: a clear brief-less issue is promoted with a brief that passes the groomer checks', () => {
    const d = decide({ issue: issue(), tree, example });
    assert.equal(d.action, 'promote', JSON.stringify(d));
    assert.equal(d.hash, briefHash(d.brief));
});

test('decide: failed lookups skip (retry next cycle) instead of labelling', () => {
    assert.equal(decide({ issue: issue(), tree, example: null }).action, 'skip');
    assert.equal(decide({ issue: issue(), tree: null, example }).action, 'skip');
});

test('decide: a dropped brief (commit recovery failed) is requeued once, then held', () => {
    const fell = { author: { login: 'nitsuah' }, body: '<!-- imp-commit-recovery-failed -->\nCommit recovery failed.' };
    const comments = [posted(goodBrief), fell];
    const i = issue({ repo: 'kryptos', number: 381, labels: ['imp', 'testing'] });
    assert.equal(decide({ issue: i, comments }).action, 'requeue');
    const again = [...comments, { author: { login: 'nitsuah' }, body: `${GROOM_MARK} {"action":"requeue","hash":"${briefHash(goodBrief)}"} -->` }, fell];
    assert.match(decide({ issue: i, comments: again }).reasons[0], /fell out of the queue again/);
});

test('decide: briefs on parents or followed by discussion are left alone', () => {
    const i = issue({ repo: 'kryptos', number: 381 });
    assert.match(decide({ issue: i, comments: [posted(goodBrief), { author: { login: 'nitsuah' }, body: 'Holding this until #400 lands.' }] }).reason, /discussion/);
    assert.match(decide({ issue: { ...i, body: 'Tracking issue for the TASKS item' }, comments: [posted(goodBrief)] }).reason, /parent/);
});

test('decide: a brief that fails brieflint is held with the lint problems', () => {
    const d = decide({ issue: issue({ repo: 'kryptos', number: 381 }), comments: [posted(goodBrief.replace(/^test: .*$/m, 'test: pytest -q'))] });
    assert.equal(d.action, 'hold');
    assert.ok(d.reasons.some((r) => /docker command/.test(r)));
});

function fakeGh(issues, { comments = {}, fail = () => false } = {}) {
    const calls = [];
    const gh = (args) => {
        calls.push(args);
        const [a, b] = args;
        if (a === 'api' && b === 'user') return { code: 0, out: 'nitsuah' };
        if (a === 'api') return { code: 0, out: tree.join('\n') };
        if (a === 'repo') return { code: 0, out: JSON.stringify([{ name: 'merman' }, { name: 'kryptos' }]) };
        if (a === 'search' && args.includes('--owner')) return { code: 0, out: JSON.stringify(issues) };
        if (a === 'search') return { code: 0, out: JSON.stringify([{ number: 54, state: 'closed' }]) };
        if (a === 'issue' && b === 'view') return { code: 0, out: JSON.stringify({ comments: args[2] === '54' ? [posted(example)] : comments[args[2]] || [] }) };
        return { code: fail(args) ? 1 : 0, out: '' };
    };
    return { gh, calls };
}
const hit = (over = {}) => ({ repository: { name: 'merman' }, number: 55, title: issue().title, body: issue().body, labels: [], author: { login: 'nitsuah' }, ...over });

test('runGroomDet posts a brief and labels imp:ready; dry run writes nothing', () => {
    const { gh, calls } = fakeGh([hit(), hit({ number: 56, repository: { name: 'fork-repo' } })]);
    const r = runGroomDet({ gh, max: 3 });
    assert.equal(r.promoted, 1);
    const post = calls.find((c) => c[0] === 'issue' && c[1] === 'comment');
    assert.ok(post[post.indexOf('--body') + 1].startsWith(BRIEF_MARK));
    assert.ok(calls.some((c) => c[1] === 'edit' && c.includes('imp:ready')));
    const dry = fakeGh([hit()]);
    assert.equal(runGroomDet({ gh: dry.gh, dry: true }).promoted, 1);
    assert.ok(!dry.calls.some((c) => ['comment', 'edit'].includes(c[1])));
});

test('runGroomDet caps promotions per cycle and holds with imp:needs-brief', () => {
    const many = [55, 57, 58].map((n) => hit({ number: n }));
    assert.equal(runGroomDet({ gh: fakeGh(many).gh, max: 2 }).promoted, 2);
    const { gh, calls } = fakeGh([hit({ title: 'make routes faster', body: 'in routeEdge.ts' })]);
    const r = runGroomDet({ gh });
    assert.equal(r.held, 1);
    assert.ok(calls.some((c) => c[1] === 'edit' && c.includes('imp:needs-brief')));
});

test('runGroomDet holds a brief whose base check says it cannot pass, and never checks on a dry run', () => {
    const { gh, calls } = fakeGh([hit()]);
    const r = runGroomDet({ gh, check: () => 'base check (exit 1): the test command names an npm script that does not exist.' });
    assert.deepEqual([r.promoted, r.held], [0, 1]);
    assert.ok(!calls.some((c) => c[1] === 'edit' && c.includes('imp:ready')));
    const post = calls.find((c) => c[0] === 'issue' && c[1] === 'comment');
    assert.match(post[post.indexOf('--body') + 1], /not queued for an imp yet[\s\S]*npm script that does not exist/);
    assert.equal(runGroomDet({ gh: fakeGh([hit()]).gh, dry: true, check: () => assert.fail('dry') }).promoted, 1);
});

test('runGroomDet works higher-tier repos first (WSJF), not the oldest issue number', () => {
    const first = (wsjf) => {
        const { gh, calls } = fakeGh([hit({ number: 50, repository: { name: 'kryptos' } }), hit({ number: 55, repository: { name: 'merman' } })]); // fakeGh lists both repos
        runGroomDet({ gh, max: 1, wsjf });
        const c = calls.find((x) => x[0] === 'issue' && x[1] === 'comment');
        return c[c.indexOf('-R') + 1];
    };
    assert.equal(first(true), 'nitsuah/merman', 'merman is Tier 2, kryptos Tier 3');
    assert.equal(first(false), 'nitsuah/kryptos', 'IMPS_WSJF=0: oldest issue number first, as before');
});

test('runGroomDet ranks every owner together before the shared cap, and keeps owner order with WSJF off', () => {
    const per = { nitsuah: [hit({ number: 50, repository: { name: 'kryptos' } })], 'Nitsuah-Labs': [hit({ number: 60, repository: { name: 'nitsuah-io' } })] };
    const first = (wsjf) => {
        const { gh, calls } = fakeGh([]);
        const owned = (args) => {
            if (args[0] === 'repo') return { code: 0, out: JSON.stringify([{ name: 'kryptos' }, { name: 'nitsuah-io' }]) };
            if (args[0] === 'search' && args.includes('--owner')) return { code: 0, out: JSON.stringify(per[args[args.indexOf('--owner') + 1]]) };
            return gh(args);
        };
        runGroomDet({ gh: owned, config: { owners: ['nitsuah', 'Nitsuah-Labs'] }, max: 1, wsjf });
        const c = calls.find((x) => x[0] === 'issue' && x[1] === 'view' && x[2] !== '54'); // the first issue groomed
        return c[c.indexOf('-R') + 1];
    };
    assert.equal(first(true), 'Nitsuah-Labs/nitsuah-io', 'Tier 1 under the second owner beats Tier 3 under the first');
    assert.equal(first(false), 'nitsuah/kryptos', 'WSJF off: the first owner goes first');
});

test('groomCap: 0 is a real cap; missing or invalid values fall back', () => {
    assert.equal(groomCap(0, 3), 0);
    assert.equal(groomCap('0', 3), 0);
    assert.equal(groomCap(undefined, 3), 3);
    assert.equal(groomCap('', 3), 3);
    assert.equal(groomCap('nope', 5), 5);
    assert.equal(groomCap(2, 3), 2);
});

test('decide: a brief dropped by felguard split or an imp-run is requeued', () => {
    const i = issue({ repo: 'kryptos', number: 381, labels: ['imp', 'testing'] });
    const split = { author: { login: 'nitsuah' }, body: '<!-- felguard {"cls":"too-big","remedy":"split","sig":"abc"} -->\nHanded back to the groomer.' };
    const run = { author: { login: 'nitsuah' }, body: '<!-- imp-run {"v":1,"phase":"explore","end":"killed-timeout"} -->\nThe imp did not pass the gate.' };
    assert.equal(decide({ issue: i, comments: [posted(goodBrief), split] }).action, 'requeue');
    assert.equal(decide({ issue: i, comments: [posted(goodBrief), run] }).action, 'requeue');
});

test('decide: body brief with valid repo/issue reuses brief, allow keeps package.json', () => {
    const bodyBrief = `<!-- imp-brief -->\n---\nrepo: merman\nissue: 55\nmaxLines: 30\nallow: package.json\ntest: ${TEST}\nlint: ${LINT}\n---\n## Goal\nx in \`package.json\`\n`;
    const i = issue({ body: bodyBrief, labels: [] });
    const d = decide({ issue: i, comments: [], tree, example });
    assert.equal(d.action, 'promote');
    assert.match(d.brief, /^allow: package\.json$/m);
    assert.ok(!d.brief.includes('tests/unit/routeEdge.test.ts'));
});

test('decide: body brief with CHANGELOG.md in allow drops it', () => {
    const bodyBrief = `<!-- imp-brief -->\n---\nrepo: merman\nissue: 55\nmaxLines: 30\nallow: package.json, CHANGELOG.md\ntest: ${TEST}\nlint: ${LINT}\n---\n## Goal\nx in \`package.json\`\n`;
    const i = issue({ body: bodyBrief, labels: [] });
    const d = decide({ issue: i, comments: [], tree, example });
    assert.equal(d.action, 'promote');
    assert.match(d.brief, /^allow: package\.json$/m);
    assert.ok(!d.brief.includes('CHANGELOG.md'));
});

test('decide: body brief with mismatched issue number falls back to templating', () => {
    const bodyBrief = `<!-- imp-brief -->\n---\nrepo: merman\nissue: 999\nmaxLines: 30\nallow: package.json\ntest: ${TEST}\nlint: ${LINT}\n---\n## Goal\nx in \`package.json\`\n`;
    const i = issue({ body: bodyBrief, labels: [] });
    const d = decide({ issue: i, comments: [], tree, example });
    // Falls through to templating, and the mismatched body brief is not reused.
    assert.equal(d.action, 'promote');
    assert.ok(d.brief, 'templated brief exists');
    assert.ok(!/^allow: package\.json$/m.test(d.brief), 'mismatched body brief is not reused');
});

test('decide: trusted comment brief still requeues when the issue fell out', () => {
    const i = issue({ repo: 'kryptos', number: 381, labels: [] });
    const fell = { author: { login: 'nitsuah' }, body: '<!-- imp-run {"v":1,"phase":"explore","end":"killed-timeout"} -->\nThe imp did not pass the gate.' };
    const d = decide({ issue: i, comments: [posted(goodBrief), fell] });
    assert.equal(d.action, 'requeue');
});

test('decide: body brief from an untrusted issue author is not reused', () => {
    const bodyBrief = '<!-- imp-brief -->\n---\nrepo: merman\nissue: 55\nmaxLines: 30\nallow: package.json\ntest: ' + TEST + '\nlint: ' + LINT + '\n---\n## Goal\nx in package.json\n';
    const i = issue({ body: bodyBrief, labels: [], author: 'someone-else' });
    const d = decide({ issue: i, comments: [], tree, example });
    assert.notEqual(d.action, 'promote');
    assert.ok(!d.brief || !/^allow: package\.json$/m.test(d.brief), 'untrusted body brief is not reused');
});

const bodyOf = (fm) => [BRIEF_MARK, '---', 'repo: merman', 'issue: 55', 'maxLines: 30', fm, 'test: ' + TEST, 'lint: ' + LINT, '---', '## Goal', 'x in package.json', ''].join('\n');

test('decide: a marker that is not first in the body is not a body brief', () => {
    const i = issue({ body: 'Earlier prose.\n\n' + bodyOf('allow: package.json'), labels: [] });
    const d = decide({ issue: i, comments: [], tree, example });
    assert.ok(!d.brief || !/^allow: package\.json$/m.test(d.brief), 'embedded marker is not reused');
});

test('decide: duplicate allow: lines all drop CHANGELOG.md', () => {
    const i = issue({ body: bodyOf('allow: package.json\nallow: package.json, CHANGELOG.md'), labels: [] });
    const d = decide({ issue: i, comments: [], tree, example });
    assert.ok(!String(d.brief || '').includes('CHANGELOG.md'), 'no allow line keeps CHANGELOG.md');
});

test('decide: an empty allow: does not swallow the next front-matter field', () => {
    const i = issue({ body: bodyOf('allow:\ndepends: #318'), labels: [] });
    const d = decide({ issue: i, comments: [], tree, example });
    assert.notEqual(d.action, 'promote');
});

test('decide: body brief on a needs-human or parent issue is not promoted', () => {
    for (const l of ['needs-human', 'parent']) {
        const d = decide({ issue: issue({ body: bodyOf('allow: package.json'), labels: [l] }), comments: [], tree, example });
        assert.equal(d.action, 'skip', l);
    }
});

test('decide: body brief with an unsafe host-side format: command is held', () => {
    const i = issue({ body: bodyOf('allow: package.json\nformat: echo probe'), labels: [] });
    const d = decide({ issue: i, comments: [], tree, example });
    assert.notEqual(d.action, 'promote');
});

test('cachedGh: repo list is cached', async () => {
    let calls = 0;
    const run = (args) => { calls++; return { code: 0, out: '[]' }; };
    const dir = mkdtempSync(join(tmpdir(), 'gh-cache-test-'));
    const gh = cachedGh(run, dir);
    await gh(['repo', 'list', 'nitsuah', '--source']);
    await gh(['repo', 'list', 'nitsuah', '--source']);
    assert.equal(calls, 1);
});

test('cachedGh: search issues imp-brief is cached', async () => {
    let calls = 0;
    const run = (args) => { calls++; return { code: 0, out: '[]' }; };
    const dir = mkdtempSync(join(tmpdir(), 'gh-cache-test-'));
    const gh = cachedGh(run, dir);
    await gh(['search', 'issues', 'imp-brief', '--repo', 'nitsuah/fire']);
    await gh(['search', 'issues', 'imp-brief', '--repo', 'nitsuah/fire']);
    assert.equal(calls, 1);
});

test('cachedGh: all-issues search is NOT cached', async () => {
    let calls = 0;
    const run = (args) => { calls++; return { code: 0, out: '[]' }; };
    const dir = mkdtempSync(join(tmpdir(), 'gh-cache-test-'));
    const gh = cachedGh(run, dir);
    await gh(['search', 'issues', '--owner', 'nitsuah', '--state', 'open']);
    await gh(['search', 'issues', '--owner', 'nitsuah', '--state', 'open']);
    assert.equal(calls, 2);
});

test('cachedGh: mutating call clears cache for subsequent repo list', async () => {
    let calls = 0;
    const run = (args) => { calls++; return { code: 0, out: '[]' }; };
    const dir = mkdtempSync(join(tmpdir(), 'gh-cache-test-'));
    const gh = cachedGh(run, dir);
    await gh(['repo', 'list', 'nitsuah', '--source']);
    await gh(['issue', 'comment', '1', '-R', 'nitsuah/fire', '--body', 'x']);
    await gh(['repo', 'list', 'nitsuah', '--source']);
    assert.equal(calls, 3);
});

test('skipReason: kit-generated tracker issues and never-groom labels are skipped (#571)', () => {
    for (const l of ['parked', 'imp:epic', 'imp:split', 'imp:needs-human', 'felguard:needs-austin']) assert.ok(skipReason(issue({ labels: [{ name: l }] })), l);
    for (const m of ['<!-- felguard-digest -->', '<!-- imp-heartbeat -->']) assert.match(skipReason(issue({ body: `${m}\nrebuilt` })), /generated tracker/, m);
    assert.ok(skipReason(issue({ labels: [{ name: 'imp:ready' }, { name: 'parked' }], body: '<!-- felguard-digest -->\nx' })));
});

test('cachedGh answers synchronously, like the runner it wraps', () => {
    let calls = 0;
    const gh = cachedGh(() => { calls++; return { code: 0, out: '[{"name":"a"}]' }; }, mkdtempSync(join(tmpdir(), 'gh-cache-test-')));
    const args = ['repo', 'list', 'nitsuah', '--source'];
    assert.deepEqual([gh(args).out, gh(args).out, calls], ['[{"name":"a"}]', '[{"name":"a"}]', 1]);
    assert.equal(cachedGh(() => ({ code: 1, out: 'x' }), mkdtempSync(join(tmpdir(), 'gh-cache-test-')))(args).code, 1);
});

test('runGroomDet reports failed lookups instead of looking idle', () => {
    const rows = [];
    const sum = runGroomDet({ gh: () => ({ code: 1, out: 'HTTP 403' }), config: { owners: ['nitsuah'] }, dry: true, log: (r) => rows.push(r) });
    assert.ok(sum.errors >= 2);
    assert.equal(rows[0].event, 'groom-lookup-error');
    assert.match(rows[0].error, /403/);
});

test('runGroomDet sends an issue that names no file to the feeder instead of parking it', () => {
    const { gh, calls } = fakeGh([hit({ body: 'make the route faster' })]);
    assert.equal(runGroomDet({ gh }).held, 1);
    const edit = calls.find((c) => c[1] === 'edit');
    assert.ok(edit.includes('imp:split') && !edit.includes('imp:needs-brief'), edit.join(' '));
});

test('runGroomDet re-checks issues it held for want of a brief, quietly, and leaves other holds alone', () => {
    const mark = (hash) => [{ author: { login: 'nitsuah' }, body: `${GROOM_MARK} ${JSON.stringify({ action: 'hold', hash })} -->\nheld` }];
    const held = (over) => hit({ labels: [{ name: 'imp:needs-brief' }], ...over });
    const run = (h, comments) => { const g = fakeGh([h], { comments: { 55: comments } }); const r = runGroomDet({ gh: g.gh }); return { r, writes: g.calls.filter((c) => ['comment', 'edit'].includes(c[1])) }; };
    const now = run(held(), mark(null));
    assert.equal(now.r.promoted, 1);
    assert.ok(now.writes.some((c) => c[1] === 'edit' && c.includes('imp:ready') && c[c.indexOf('--remove-label') + 1] === 'imp:needs-brief'));
    assert.deepEqual(run(held({ title: 'make routes faster', body: 'in routeEdge.ts' }), mark(null)).writes, [], 'still held: no second comment');
    assert.deepEqual(run(held(), mark('abc')).writes, [], 'held over a brief: a person sharpens it');
    assert.deepEqual(run(held(), []).writes, [], 'not held by the groomer');
    assert.deepEqual(run(held({ labels: ['imp:needs-brief', 'imp:failed'].map((name) => ({ name })) }), mark(null)).writes, []);
});

test('a split with no test of its own runs the whole suite', () => {
    assert.equal(wholeSuite('npx vitest run --config c.ts src/a.test.ts src/b.test.ts"', ['src/a.test.ts', 'src/b.test.ts']), 'npx vitest run --config c.ts"');
    assert.equal(wholeSuite('node --test tests/a.test.mjs"', ['tests/a.test.mjs']), 'node --test tests/*.test.mjs"');
    assert.equal(wholeSuite('npx tsx --test tests/a.test.ts', ['tests/a.test.ts']), null, 'unknown runner: hold');
    const ex = example.replace('npx tsx --test', 'node --test');
    const { brief } = templateBrief({ ...issue({ title: 'refactor: split routeEdge.ts (900 lines)', body: 'Move whole functions.' }), tree, example: ex });
    assert.match(parseBrief(brief).meta.test, /node --test tests\/unit\/\*\.test\.ts/);
    assert.match(brief, /whole test suite must pass unchanged/);
});

test('decide: a part that only adds a new file in a real folder is not a guessed path', () => {
    const body = '<!-- imp-split-child {} -->\n## Do this part only\nExtract the edge math into `src/app/utils/edgeMath.ts` and cover it in `tests/unit/parse-helpers.test.ts`.\n';
    const only = (b) => decide({ issue: issue({ title: 'edge math', body: b }), comments: [], tree, example });
    assert.equal(only(body).action, 'promote', JSON.stringify(only(body)));
});
