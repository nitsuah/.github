import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSlices, contextOf, planItem, childIssue } from './split-plan.mjs';

const body = `<!-- imp-taste -->
**Decision** (tastemaker, 2026-12-11): ambient volume gets its own slider.
**In:** a slider in the HUD.
**Out:** no new sounds.

## Acceptance
- [ ] The slider moves the ambient volume.

## Slices
1. Extend \`components/rts/game/sound.ts\` and test it in \`components/rts/game/sound.test.ts\`: add getAmbientVolume().
2. Add the slider markup to the HUD.
3. Wire it in \`components/rts/hud/ResourceBar.tsx\`.
4) Persist it in \`lib/settings.ts\` and \`lib/settings.test.ts\`.

From TASKS.md: ambient volume.
`;
const issue = { labels: [{ name: 'taste' }, { name: 'imp:split' }], body, author: { login: 'nitsuah' } };

test('parseSlices reads four slices and stops at the next paragraph', () => {
    const s = parseSlices(body);
    assert.deepEqual(s.map((x) => x.n), [1, 2, 3, 4]);
    assert.deepEqual(s[0].files, ['components/rts/game/sound.ts', 'components/rts/game/sound.test.ts']);
    assert.deepEqual(s[1].files, []);
    assert.deepEqual(s[2].files, ['components/rts/hud/ResourceBar.tsx']);
    assert.ok(!s[3].text.includes('From TASKS'));
});

test('parseSlices: no heading gives []; n is the position, not the printed number', () => {
    assert.deepEqual(parseSlices('## Acceptance\n- [ ] x'), []);
    assert.deepEqual(parseSlices('## Slices\n5. a\n7. b\n## Other\n9. c').map((x) => x.n), [1, 2]);
});

test('contextOf returns only the three marked lines', () => {
    const c = contextOf(body).split('\n');
    assert.equal(c.length, 3);
    assert.ok(c[0].startsWith('**Decision**') && c[1].startsWith('**In:**') && c[2].startsWith('**Out:**'));
    assert.equal(contextOf('nothing'), '');
});

test('planItem accepts a tastemaker plan and rejects every other shape', () => {
    const r = planItem(issue, 'Nitsuah');
    assert.equal(r.slices.length, 4);
    assert.equal(r.context, contextOf(body));
    assert.equal(planItem({ ...issue, author: 'nitsuah' }, 'nitsuah').slices.length, 4);
    assert.equal(planItem({ ...issue, author: { login: 'other' } }, 'nitsuah'), null);
    assert.equal(planItem({ ...issue, labels: [{ name: 'imp:split' }] }, 'nitsuah'), null);
    for (const l of ['taste:veto', 'imp:ready']) assert.equal(planItem({ ...issue, labels: [...issue.labels, { name: l }] }, 'nitsuah'), null);
    assert.equal(planItem({ ...issue, body: body.replace('<!-- imp-taste -->', '') }, 'nitsuah'), null);
    assert.equal(planItem({ ...issue, body: '<!-- imp-taste -->\n## Slices\n1. only one' }, 'nitsuah'), null);
});

test('childIssue for part 2 of 4 names its marker, its slice and the later parts only', () => {
    const { slices, context } = planItem(issue, 'nitsuah');
    const c = childIssue({ parent: 505, parentTitle: 'Add a slider', slices, n: 2, context });
    assert.deepEqual(JSON.parse(c.body.split('\n')[0].match(/\{.*\}/)[0]), { parent: 505, n: 2, of: 4 });
    assert.equal(c.title, 'Add a slider (part 2 of 4)');
    assert.match(c.body, /## Do this part only\nAdd the slider markup/);
    const rest = c.body.split('## Not in this issue')[1];
    assert.match(rest, /- part 3: Wire it/);
    assert.match(rest, /- part 4: Persist it/);
    assert.ok(!rest.includes('part 1') && !c.body.includes('Filed by the imps feeder'));
    assert.ok(childIssue({ parent: 1, parentTitle: 'x'.repeat(200), slices, n: 1, context }).title.length <= 120);
});

test('childIssue for the last part has no Not-in-this-issue section', () => {
    const { slices } = planItem(issue, 'nitsuah');
    assert.ok(!childIssue({ parent: 505, parentTitle: 't', slices, n: 4, context: '' }).body.includes('## Not in this issue'));
});
