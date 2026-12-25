import { test } from 'node:test';
import assert from 'node:assert/strict';
import { repoStats, repoNotes, curatedMemory, docsDigest, memorySection, strugglingRepos, isoWeek, CURATED_CAP, vaultDigest, VAULT_CAP, resolveVaultRoot } from './memory.mjs';

const run = (i, over = {}) => ({ id: `r${i}`, repo: 'fire', issue: 100 + i, startedAt: `2026-11-0${i}T00:00:00Z`, metrics: { turns: 10 + i, end: 'success', errorKinds: {} }, ...over });

test('repoStats counts merges, gate passes and recurring reasons for one repo only', () => {
    const rows = [
        run(1, { outcome: 'merged', gate: { pass: true, reasons: [] } }),
        run(2, { gate: { pass: false, reasons: ['no commits'] }, metrics: { turns: 40, end: 'killed-max-turns', errorKinds: { denied: 6 } } }),
        run(3, { gate: { pass: false, reasons: ['diff 300 lines > 180', 'outside scope config/eslint.config.mjs'] } }),
        { ...run(4), repo: 'vhs' },
    ];
    const s = repoStats(rows, 'fire');
    assert.equal(s.runs, 3);
    assert.equal(s.merged, 1);
    assert.equal(s.passed, 1);
    assert.equal(s.gated, 3);
    assert.equal(s.reasons['diff N lines > N'], 1);
    assert.equal(s.reverted['config/eslint.config.mjs'], 1);
    assert.equal(s.errs.denied, 6);
});

test('repoNotes turns recurring failures into concrete rules and stays capped', () => {
    const rows = [1, 2, 3, 4, 5].map((i) => run(i, {
        gate: { pass: false, reasons: ['no commits', 'tests exit 1', 'diff 400 lines > 180'] },
        outOfScopeReverted: ['config/eslint.config.mjs'],
        strayRemoved: ['test-output.txt'],
        metrics: { turns: 60, end: 'killed-max-turns', errorKinds: { denied: 3, 'missing-path': 2, 'edit-miss': 1 } },
    }));
    const notes = repoNotes(rows, 'fire');
    assert.match(notes[0], /^Last 5 runs here: 0 merged, 0\/5 passed the gate/);
    assert.ok(notes.some((n) => /not committed/.test(n)));
    assert.ok(notes.some((n) => /failed their tests/.test(n)));
    assert.ok(notes.some((n) => /size cap/.test(n)));
    assert.ok(notes.some((n) => /config\/eslint\.config\.mjs/.test(n)));
    assert.ok(notes.some((n) => /turn cap/.test(n)));
    assert.ok(notes.length <= 8);
    assert.deepEqual(repoNotes([], 'fire'), []);
});

test('curatedMemory reads imps/memory/<repo>.md, strips comments, caps, and refuses odd names', () => {
    const files = { 'kit/memory/fire.md': '<!-- note -->\n- lesson one\n' + 'x'.repeat(2000) };
    const read = (p) => files[p.replaceAll('\\', '/')];
    const exists = (p) => p.replaceAll('\\', '/') in files;
    const text = curatedMemory('kit', 'fire', read, exists);
    assert.ok(text.startsWith('- lesson one'));
    assert.equal(text.length, CURATED_CAP);
    assert.equal(curatedMemory('kit', '../etc', read, exists), '');
    assert.equal(curatedMemory('kit', 'vhs', read, exists), '');
});

test('docsDigest keeps rule-like bullets from agent docs and names the files', () => {
    const files = {
        'wt/AGENTS.md': '# Intro\n- not kept\n## Conventions\n- Use escHtml for innerHTML\n- No build step\n## History\n- not kept either\n',
    };
    const read = (p) => files[p.replaceAll('\\', '/')];
    const exists = (p) => p.replaceAll('\\', '/') in files;
    const d = docsDigest('wt', read, exists);
    assert.match(d, /`AGENTS\.md`/);
    assert.match(d, /- Use escHtml for innerHTML/);
    assert.doesNotMatch(d, /not kept/);
    assert.equal(docsDigest('none', read, exists), '');
});

test('memorySection is empty with nothing to say and headed otherwise', () => {
    assert.equal(memorySection({ rows: [], repo: 'fire', kitDir: 'nowhere', wt: 'nowhere', exists: () => false }), '');
    const s = memorySection({ rows: [run(1, { outcome: 'merged', gate: { pass: true, reasons: [] } })], repo: 'fire', exists: () => false });
    assert.match(s, /^## What we know about this repo/);
    assert.match(s, /### From earlier imp runs in fire/);
});

test('strugglingRepos flags low merge rates with enough runs, worst first, weekly key', () => {
    const rows = [
        ...[1, 2, 3, 4].map((i) => run(i, { gate: { pass: false, reasons: ['no commits'] } })),
        ...[1, 2, 3, 4].map((i) => ({ ...run(i, { outcome: 'merged', gate: { pass: true, reasons: [] } }), repo: 'stash' })),
        { ...run(1), repo: 'gcp' },
    ];
    const s = strugglingRepos(rows, { now: Date.UTC(2026, 10, 19) });
    assert.deepEqual(s.map((x) => x.repo), ['fire']);
    assert.equal(s[0].week, '2026-W47');
    assert.ok(s[0].samples.length > 0);
    assert.equal(isoWeek(Date.UTC(2026, 0, 1)), '2026-W01');
});

test('strugglingRepos ignores runs that died before the imp could start', () => {
    const dead = [1, 2, 3, 4, 5].map((i) => ({ ...run(i), baseTest: { exit: 1 } }));
    assert.deepEqual(strugglingRepos([...dead, { ...run(6), metrics: { end: 'brief-broken' } }, run(7)]), []);
});

test('strugglingRepos skips a repo that already has its lessons file', () => {
    const rows = [1, 2, 3, 4].map((i) => run(i));
    assert.equal(strugglingRepos(rows).length, 1);
    assert.deepEqual(strugglingRepos(rows, { hasLessons: (r) => r === 'fire' }), []);
});

test('stripComments leaves no comment opener behind, even nested or unterminated', async () => {
    const { stripComments } = await import('./memory.mjs');
    assert.equal(stripComments('a<!-- x -->b'), 'ab');
    assert.equal(stripComments('a<!<!-- x -->-- y -->b'), 'ab');
    assert.equal(stripComments('a<!-- open'), 'a open');
    assert.ok(!stripComments('<!<!--- -->-- -->--').includes('<!--'));
});

test('vaultDigest reads only fresh public-safe repo hub sections and strips Obsidian links', () => {
    const files = {
        'vault/repos/fire.md': [
            '---',
            'kind: repo-hub',
            'repo: fire',
            '---',
            '',
            '# fire',
            '',
            '> Reviewed: 2026-12-04',
            '',
            '## Overview',
            'Self-hosted tracker with [[docs/API|API docs]].',
            '',
            '## Current Goals / Roadmap Focus',
            '- Keep OAuth callbacks session-backed.',
            '',
            '## Open P0/P1 Tasks',
            '- [ ] Verify Drive backup round trip.',
            '',
            '## Private Raw Notes',
            'Never inject this section.',
            '',
            '## Recent Changes (Unreleased)',
            '- Added tests.',
        ].join('\n'),
    };
    const read = (p) => files[p.replaceAll('\\', '/')];
    const exists = (p) => p.replaceAll('\\', '/') in files;
    const d = vaultDigest('vault', 'fire', { read, exists, now: Date.parse('2026-12-06T12:00:00Z') });
    assert.match(d, /Vault hub reviewed 2026-12-04/);
    assert.match(d, /API docs/);
    assert.match(d, /Verify Drive backup round trip/);
    assert.match(d, /Added tests/);
    assert.doesNotMatch(d, /\[\[/);
    assert.doesNotMatch(d, /Private Raw Notes|Never inject/);
    assert.ok(d.length <= VAULT_CAP);
});

test('vaultDigest stops at private parent headings and ignores fenced fake headings', () => {
    const source = [
        '> Reviewed: 2026-12-04',
        '## Overview',
        'Public architecture summary.',
        '',
        '# Private Raw Notes',
        'Secret family and credential notes.',
        '',
        '~~~markdown',
        '## Overview',
        'Fake public heading inside a private code example.',
        '~~~',
    ].join('\n');
    const files = { 'vault/repos/fire.md': source };
    const read = (p) => files[p.replaceAll('\\', '/')];
    const exists = (p) => p.replaceAll('\\', '/') in files;
    const d = vaultDigest('vault', 'fire', {
        read,
        exists,
        now: Date.parse('2026-12-06T12:00:00Z'),
    });
    assert.match(d, /Public architecture summary/);
    assert.doesNotMatch(d, /Private Raw Notes|Secret family|Fake public heading/);
});

test('vaultDigest drops fenced blocks and the headings inside them', () => {
    const source = [
        '> Reviewed: 2026-12-04',
        '## Overview',
        'Before the fence.',
        '```text',
        'SECRET_PAYLOAD',
        '## Open P0/P1 Tasks',
        '```',
        '~~~',
        'TILDE_PAYLOAD',
        '~~~',
        'After the fence.',
    ].join('\n');
    const files = { 'vault/repos/fire.md': source };
    const read = (p) => files[p.replaceAll('\\', '/')];
    const exists = (p) => p.replaceAll('\\', '/') in files;
    const d = vaultDigest('vault', 'fire', { read, exists, now: Date.parse('2026-12-06T12:00:00Z') });
    assert.match(d, /Before the fence\.\nAfter the fence\./);
    assert.doesNotMatch(d, /PAYLOAD|Open P0|```|~~~/);
});

test('vaultDigest refuses stale, unreviewed, missing and unsafe repo names', () => {
    const files = {
        'vault/repos/fire.md': '# fire\n> Reviewed: 2026-10-01\n## Overview\nStale.',
        'vault/repos/vhs.md': '# vhs\n## Overview\nNo review date.',
    };
    const read = (p) => files[p.replaceAll('\\', '/')];
    const exists = (p) => p.replaceAll('\\', '/') in files;
    const opts = { read, exists, now: Date.parse('2026-12-06T12:00:00Z') };
    assert.equal(vaultDigest('vault', 'fire', opts), '');
    assert.equal(vaultDigest('vault', 'vhs', opts), '');
    assert.equal(vaultDigest('vault', '../fire', opts), '');
    assert.equal(vaultDigest('vault', 'missing', opts), '');
});

test('memorySection includes Obsidian context only when a vault root is configured', () => {
    const files = {
        'vault/repos/fire.md': '# fire\n> Reviewed: 2026-12-04\n## Overview\nCurrent architecture summary.',
    };
    const read = (p) => files[p.replaceAll('\\', '/')];
    const exists = (p) => p.replaceAll('\\', '/') in files;
    const without = memorySection({ repo: 'fire', vaultDir: '', read, exists });
    const withVault = memorySection({ repo: 'fire', vaultDir: 'vault', read, exists, now: Date.parse('2026-12-06T12:00:00Z') });
    assert.equal(without, '');
    assert.match(withVault, /### Obsidian vault context/);
    assert.match(withVault, /Current architecture summary/);
});


test('resolveVaultRoot accepts an explicit agent directory or derives it from the Stash playbook', () => {
    const files = new Set(['vault/repos', 'vault/prompts/IMPS.md']);
    const exists = (p) => files.has(p.replaceAll('\\', '/'));
    assert.equal(resolveVaultRoot({ vaultDir: 'vault', exists }), 'vault');
    assert.equal(resolveVaultRoot({ promptPath: 'vault/prompts/IMPS.md', exists }), 'vault');
    assert.equal(resolveVaultRoot({ vaultDir: 'missing', exists }), null);
    assert.equal(resolveVaultRoot({ exists }), null);
});

test('repoNotes no RUNTEST in output and runtest command present', () => {
    const rows = [
        run(1, { gate: { pass: false, reasons: ['no commits', 'tests exit 1', 'lint exit 2'] }, metrics: { turns: 20, end: 'killed-max-turns', errorKinds: { denied: 5 } } }),
        run(2, { gate: { pass: false, reasons: ['no commits', 'tests exit 1'] }, metrics: { turns: 30, end: 'killed-max-turns', errorKinds: { denied: 3 } } }),
    ];
    const notes = repoNotes(rows, 'fire');
    for (const note of notes) {
        assert.doesNotMatch(note, /RUNTEST/);
        if (/runtest|test|lint|commit/.test(note)) {
            assert.match(note, /runtest command/);
        }
    }
});
