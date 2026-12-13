import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findHeartbeatIssue } from './heartbeat-lookup.mjs';

const TITLE = 'imps heartbeat: box';
const stub = (rows, status = 0) => {
    const calls = [];
    const gh = (args) => {
        calls.push(args);
        return { status, stdout: JSON.stringify(rows) };
    };
    return { gh, calls };
};

test('lists open imp issues without using search', () => {
    const { gh, calls } = stub([{ number: 5, title: TITLE, state: 'OPEN' }]);
    assert.equal(findHeartbeatIssue(gh, 'o/r', TITLE).number, 5);
    const args = calls[0];
    assert.ok(!args.includes('--search'));
    assert.equal(args[args.indexOf('--label') + 1], 'imp');
    assert.equal(args[args.indexOf('--state') + 1], 'open');
    assert.match(args[args.indexOf('--json') + 1], /state/);
});

test('ignores a closed issue that a lagging listing still returns', () => {
    const { gh } = stub([{ number: 289, title: TITLE, state: 'CLOSED' }]);
    assert.equal(findHeartbeatIssue(gh, 'o/r', TITLE), null);
});

test('requires an exact title match', () => {
    const { gh } = stub([{ number: 1, title: `${TITLE} 2`, state: 'OPEN' }, { number: 2, title: 'other', state: 'OPEN' }]);
    assert.equal(findHeartbeatIssue(gh, 'o/r', TITLE), null);
});

test('returns null on gh failure or bad JSON', () => {
    assert.equal(findHeartbeatIssue(stub([], 1).gh, 'o/r', TITLE), null);
    assert.equal(findHeartbeatIssue(() => ({ status: 0, stdout: 'nope' }), 'o/r', TITLE), null);
});
