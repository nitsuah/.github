// node --test journeys/pins.test.mjs   (no deps)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const PINNED = /^(?:[0-9a-f]{40}|KIT_SHA)$/;
const USES = /^\s*(?:-\s*)?uses:\s*["']?nitsuah\/\.github\/\.github\/workflows\/journeys\.yml@([^\s"'#]+)/gm;
const KIT_REF = /^\s*kit-ref:[ \t]+["']?([^\s"'#]+)/gm;
/** Every ref in a caller snippet that could move under the caller. */
const moving = (text) => [USES, KIT_REF].flatMap((re) => [...text.matchAll(re)].map((m) => m[1])).filter((ref) => !PINNED.test(ref));

test('the check catches a moving ref and accepts a commit or the placeholder', () => {
    const uses = '    uses: nitsuah/.github/.github/workflows/journeys.yml@';
    assert.deepEqual(moving(`${uses}main\n      kit-ref: v1\n`), ['main', 'v1']);
    assert.deepEqual(moving(`${uses}${'a1'.repeat(20)} # pinned\n      kit-ref: KIT_SHA\n`), []);
    assert.deepEqual(moving(`${uses}abc1234\n`), ['abc1234']);
});

test('every caller template and documented snippet pins a commit', () => {
    const files = readdirSync(new URL('./templates/', import.meta.url)).filter((f) => f.endsWith('.yml'));
    assert.ok(files.length > 0);
    for (const file of files) {
        const text = read(`./templates/${file}`);
        assert.ok([...text.matchAll(USES)].length > 0, `${file} calls the reusable workflow`);
        assert.deepEqual(moving(text), [], file);
    }
    assert.deepEqual(moving(read('./STANDARD.md')), [], 'STANDARD.md');
});

test('the reusable workflow takes the reporter from its own commit by default', () => {
    const workflow = read('../.github/workflows/journeys.yml');
    assert.match(workflow, /^ {6}kit-ref:\n(?: {8}.*\n)*? {8}default: ''$/m);
    assert.ok(workflow.includes('ref: ${{ inputs.kit-ref || job.workflow_sha }}'));
});
