import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classify, count, weeks, nudgeProposals } from './nudges.mjs';

const NOW = Date.parse('2026-12-26T12:00:00Z');
const call = (command, day = '2026-12-26', name = 'Bash') => JSON.stringify({ type: 'assistant', timestamp: `${day}T10:00:00Z`, message: { content: [{ type: 'tool_use', name, input: { command } }] } });

test('classify: shell calls only, by category', () => {
    assert.deepEqual(classify(call('gh pr view 5 -R o/r')), { day: '2026-12-26', cats: ['PR status polling'] });
    assert.deepEqual(classify(call('gh pr merge 5 && gh pr view 5')).cats, ['PR status polling', 'merging a PR']);
    assert.equal(classify(call('gh pr view 5', '2026-12-26', 'Read')), null);
    assert.equal(classify(call('npm test')), null);
    assert.equal(classify('{"tool_use" half a line'), null);
    // The user quoting a command is not a call.
    assert.equal(classify(JSON.stringify({ type: 'user', timestamp: '2026-12-26T10:00:00Z', message: { content: 'gh pr view "tool_use"' } })), null);
});

test('count: recounts the window, keeps older days, skips the runners\' own folders, stores no command text', async () => {
    const root = mkdtempSync(join(tmpdir(), 'nudges-'));
    try {
        for (const [dir, lines] of [['C--code', [call('gh pr view 5 -R o/secret-name'), call('gh pr list', '2026-12-10')]], ['C--Users-x--imps-wt-1', [call('gh pr view 5')]]]) {
            mkdirSync(join(root, dir));
            writeFileSync(join(root, dir, 's.jsonl'), lines.join('\n'));
        }
        const old = { '2026-12-10': { 'PR status polling': 9 }, '2026-12-26': { 'PR status polling': 50 } };
        const out = await count({ root, now: NOW, old });
        assert.deepEqual(out, { '2026-12-10': { 'PR status polling': 9 }, '2026-12-26': { 'PR status polling': 1 } });
        assert.ok(!JSON.stringify(out).includes('secret-name'));
        assert.deepEqual(await count({ root: join(root, 'missing'), now: NOW }), {});
    } finally { rmSync(root, { recursive: true, force: true }); }
});

test('weeks and proposals: only work that is frequent and not already falling, once a month', () => {
    const days = { '2026-12-25': { 'PR status polling': 80, 'merging a PR': 70, 'editing labels': 59 }, '2026-12-15': { 'PR status polling': 90, 'merging a PR': 200 } };
    const top = weeks(days, NOW)[0];
    assert.deepEqual([top.name, top.week, top.before], ['PR status polling', 80, 90]);
    const p = nudgeProposals(days, NOW);
    assert.deepEqual(p.map((x) => x.key), ['nudge:PR status polling:2026-12']);
    assert.equal(p[0].brief, null);
    assert.match(p[0].body, /\*\*80\*\* times.*agenda\.mjs/s);
});
