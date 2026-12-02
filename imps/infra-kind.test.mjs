// node --test imps/*.test.mjs
// isApiInfraError / infraKind after the 2026-12-01 outage (.github#499/#500): router stalls requeue, brief failures don't.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { infraKind, isApiInfraError, transientText } from './lib.mjs';

const m = (over = {}) => ({ isError: true, toolTurns: 0, firstEditTurn: null, served: [], finalText: '', end: 'killed-timeout', ...over });

test('a 15-minute kill with no tool use and no served model is a silent router timeout', () => {
    assert.equal(infraKind(m()), 'silent-timeout');
    assert.equal(infraKind(m({ end: 'no-result' })), 'silent-timeout');
    assert.equal(infraKind(m({ end: 'exit-1' })), 'silent-timeout');
    assert.equal(isApiInfraError(m()), true);
});

test('the watchdog stall counts as infra only before the first edit', () => {
    assert.equal(infraKind(m({ end: 'router-stall', toolTurns: 3, served: ['x'] })), 'router-stall');
    assert.equal(infraKind(m({ end: 'router-stall', toolTurns: 3, firstEditTurn: 2, served: ['x'] })), null);
});

test('one exploratory turn then a 429 storm on stderr is transport infra; more turns or an edit is not', () => {
    const tail = 'API Error: 429 Too Many Requests · retrying in 32s';
    assert.equal(infraKind(m({ toolTurns: 1, served: ['x'], stderrTail: tail })), 'transport');
    assert.equal(infraKind(m({ toolTurns: 2, served: ['x'], stderrTail: tail })), null);
    assert.equal(infraKind(m({ toolTurns: 1, firstEditTurn: 1, served: ['x'], stderrTail: tail })), null);
    assert.equal(infraKind(m({ toolTurns: 1, served: ['x'], stderrTail: 'all quiet' })), null);
});

test('the original API-error cases still behave', () => {
    assert.equal(infraKind(m({ end: 'success', finalText: 'API Error: upstream connection lost', served: ['x'] })), 'api-error');
    assert.equal(infraKind(m({ end: 'success', finalText: 'API Error: 400 prompt is too long', served: ['x'] })), null);
    assert.equal(infraKind(m({ end: 'success', finalText: 'API Error: 503', toolTurns: 3, served: ['x'] })), null);
    // A permanent request error with no served model is still not infra.
    assert.equal(infraKind(m({ finalText: 'API Error: 401 invalid x-api-key' })), null);
});

test('real work that timed out is not infra (the gate judges it)', () => {
    assert.equal(infraKind(m({ toolTurns: 8, firstEditTurn: 2, served: ['ultra'] })), null);
    assert.equal(infraKind(m({ end: 'success', isError: false, toolTurns: 0, served: ['x'] })), null);
    assert.equal(infraKind(null), null);
});

test('transientText is exported from lib for both runner and dispatch', () => {
    assert.equal(transientText('ECONNRESET'), true);
});
