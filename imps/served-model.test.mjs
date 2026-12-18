import test from 'node:test';
import assert from 'node:assert/strict';
import { servedModelId, modelFamily, expectedFamilies, checkServedModel, auditServed, auditLine, probeServedModel, mismatchLine, MODEL_MISMATCH_MARK } from './served-model.mjs';

// Fixture responses shaped like the router's chat completion. No live calls, no keys.
const bodyOnly = { id: 'chatcmpl-1', model: 'nvidia/nemotron-3-super', choices: [{ message: { content: 'o' } }] };
const bodyGlm = { id: 'chatcmpl-2', model: 'glm-4.7-flash', choices: [{ message: { content: 'o' } }] };
const noModelBody = { id: 'chatcmpl-3', choices: [{ message: { content: 'o' } }] };

const fakeFetch = (body, { status = 200, headers = {} } = {}) => async () => ({
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    json: async () => body,
});

test('servedModelId reads the body model field first', () => {
    assert.deepEqual(servedModelId({ body: bodyOnly, headers: new Headers({ 'x-model': 'other' }) }), { id: 'nvidia/nemotron-3-super', source: 'body' });
});

test('servedModelId falls back to x-served-model, then x-model, for Headers and plain objects', () => {
    assert.deepEqual(servedModelId({ body: noModelBody, headers: new Headers({ 'x-served-model': 'glm-4.7-flash' }) }), { id: 'glm-4.7-flash', source: 'header:x-served-model' });
    assert.deepEqual(servedModelId({ body: noModelBody, headers: new Headers({ 'X-Model': 'glm-4.7-flash' }) }), { id: 'glm-4.7-flash', source: 'header:x-model' });
    assert.deepEqual(servedModelId({ body: {}, headers: { 'X-Served-Model': 'abc-1' } }), { id: 'abc-1', source: 'header:x-served-model' });
});

test('servedModelId reports none for malformed or empty responses', () => {
    assert.deepEqual(servedModelId({ body: null, headers: null }), { id: '', source: 'none' });
    assert.deepEqual(servedModelId({ body: { model: 42 }, headers: {} }), { id: '', source: 'none' });
    assert.deepEqual(servedModelId(), { id: '', source: 'none' });
});

test('modelFamily normalizes prefixes, case and versions', () => {
    assert.equal(modelFamily('glm-4.7-flash'), 'glm');
    assert.equal(modelFamily('nvidia/Nemotron-3-super'), 'nemotron');
    assert.equal(modelFamily('cc/claude-sonnet-4-5-20250929'), 'claude');
    assert.equal(modelFamily(''), '');
    assert.equal(modelFamily(undefined), '');
});

test('expectedFamilies reads config, else the env list', () => {
    assert.deepEqual(expectedFamilies({ expectedModelFamilies: ['Nemotron-3', 'claude'] }, {}), ['nemotron', 'claude']);
    assert.deepEqual(expectedFamilies({}, { IMPS_EXPECT_MODEL_FAMILY: 'nemotron, glm' }), ['nemotron', 'glm']);
    assert.deepEqual(expectedFamilies({}, {}), []);
});

test('checkServedModel: match, family mismatch, and cases it cannot judge', () => {
    assert.equal(checkServedModel({ served: 'nvidia/nemotron-3-super', expected: ['nemotron'] }).verdict, 'match');
    const bad = checkServedModel({ served: 'glm-4.7-flash', expected: ['nemotron'] });
    assert.equal(bad.ok, false);
    assert.equal(bad.verdict, 'mismatch');
    assert.equal(bad.family, 'glm');
    assert.equal(checkServedModel({ served: 'glm-4.7-flash', expected: [] }).verdict, 'no-expectation');
    assert.equal(checkServedModel({ served: '', expected: ['nemotron'] }).verdict, 'unknown-served');
    assert.equal(checkServedModel({ served: '', expected: ['nemotron'] }).ok, true);
});

test('probeServedModel: served id in the body matches', async () => {
    const r = await probeServedModel({ baseUrl: 'http://router.test/v1/', key: 'k', expected: ['nemotron'], fetchImpl: fakeFetch(bodyOnly) });
    assert.equal(r.ok, true);
    assert.equal(r.verdict, 'match');
    assert.equal(r.source, 'body');
});

test('probeServedModel: served id only in a header is accepted', async () => {
    const ok = await probeServedModel({ baseUrl: 'http://router.test', expected: ['glm'], fetchImpl: fakeFetch(noModelBody, { headers: { 'x-served-model': 'glm-4.7-flash' } }) });
    assert.equal(ok.verdict, 'match');
    assert.equal(ok.source, 'header:x-served-model');
    const bad = await probeServedModel({ baseUrl: 'http://router.test', expected: ['nemotron'], fetchImpl: fakeFetch(noModelBody, { headers: { 'x-model': 'glm-4.7-flash' } }) });
    assert.equal(bad.ok, false);
    assert.equal(bad.source, 'header:x-model');
});

test('probeServedModel: family mismatch in the body hard-fails with the dispatch marker', async () => {
    const r = await probeServedModel({ baseUrl: 'http://router.test', model: 'MAX', expected: ['nemotron'], fetchImpl: fakeFetch(bodyGlm) });
    assert.equal(r.ok, false);
    assert.equal(r.verdict, 'mismatch');
    const line = mismatchLine(r);
    assert.ok(line.startsWith(MODEL_MISMATCH_MARK));
    assert.match(line, /requested MAX, served glm-4\.7-flash \(family glm\), expected nemotron/);
});

test('probeServedModel: network failure, http error and unreadable body do not read as a mismatch', async () => {
    const down = await probeServedModel({ baseUrl: 'http://router.test', expected: ['nemotron'], fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
    assert.equal(down.verdict, 'unreachable');
    assert.equal(down.ok, true);
    const http = await probeServedModel({ baseUrl: 'http://router.test', expected: ['nemotron'], fetchImpl: fakeFetch({}, { status: 503 }) });
    assert.equal(http.verdict, 'unreachable');
    const bad = await probeServedModel({ baseUrl: 'http://router.test', expected: ['nemotron'], fetchImpl: async () => ({ ok: true, status: 200, headers: new Headers(), json: async () => { throw new Error('bad json'); } }) });
    assert.equal(bad.verdict, 'unknown-served');
    assert.equal(bad.ok, true);
});

test('probeServedModel sends a minimal bounded request and never returns the key', async () => {
    let seen;
    const r = await probeServedModel({
        baseUrl: 'http://router.test/v1', key: 'secret-key', model: 'MAX', expected: ['nemotron'],
        fetchImpl: async (url, init) => { seen = { url, init }; return { ok: true, status: 200, headers: new Headers(), json: async () => bodyOnly }; },
    });
    assert.equal(seen.url, 'http://router.test/v1/chat/completions');
    assert.equal(JSON.parse(seen.init.body).max_tokens, 1);
    assert.ok(!JSON.stringify(r).includes('secret-key'));
});

test('imp.mjs stops before quota and dispatch puts a mismatch back on imp:ready', async () => {
    const { readFileSync } = await import('node:fs');
    const imp = readFileSync(new URL('./imp.mjs', import.meta.url), 'utf8');
    assert.ok(imp.indexOf('probeCandidates(pinned') < imp.indexOf('reserveQuota(quotaPool(o.model'), 'probe runs before quota is reserved');
    const work = readFileSync(new URL('./dispatch-work.mjs', import.meta.url), 'utf8');
    assert.match(work, /run\.out\.includes\(MODEL_MISMATCH_MARK\)[\s\S]{0,400}relabel\(repo, number, 'imp:ready', \['imp:working'\]\)/);
    assert.match(readFileSync(new URL('./dispatch.mjs', import.meta.url), 'utf8'), /await work\(i\);/);
});

test('auditServed: records every served model and flags families outside the expectation (#256)', () => {
    const expected = ['nemotron', 'laguna'];
    const ok = auditServed({ served: ['nvidia/nemotron-3-ultra', 'poolside/laguna-s-2.1', 'nvidia/nemotron-3-ultra'], expected });
    assert.equal(ok.ok, true);
    assert.equal(ok.verdict, 'match');
    assert.deepEqual(ok.models, ['nvidia/nemotron-3-ultra', 'poolside/laguna-s-2.1']);
    const bad = auditServed({ served: ['nvidia/nemotron-3-ultra', 'recursive/flint-v1.0', 'baidu/ernie-5'], expected });
    assert.equal(bad.ok, false);
    assert.equal(bad.verdict, 'mismatch');
    assert.deepEqual(bad.unexpected, ['recursive/flint-v1.0', 'baidu/ernie-5']);
    const line = auditLine(bad);
    assert.ok(line.startsWith(MODEL_MISMATCH_MARK));
    assert.ok(line.includes('flint') && line.includes('nemotron/laguna'));
});

test('auditServed: cannot judge without an expectation or a served id, and does not fail', () => {
    assert.deepEqual(auditServed({ served: ['x/flint-1'], expected: [] }), { ok: true, verdict: 'no-expectation', models: ['x/flint-1'] });
    const none = auditServed({ served: [], expected: ['nemotron'] });
    assert.equal(none.ok, true);
    assert.equal(none.verdict, 'unknown-served');
});

test("auditServed: the CLI's <synthetic> error turns are not a served model (#421)", () => {
    const expected = ['nemotron'];
    assert.deepEqual(auditServed({ served: ['<synthetic>'], expected }), { ok: true, verdict: 'unknown-served', models: [], expected });
    assert.deepEqual(auditServed({ served: ['nvidia/nemotron-3-ultra', '<synthetic>'], expected }), { ok: true, verdict: 'match', models: ['nvidia/nemotron-3-ultra'], expected });
    // A real unexpected model beside it still fails, and so does any other family-less id.
    const bad = auditServed({ served: ['<synthetic>', 'recursive/flint-v1.0', '<other>'], expected });
    assert.equal(bad.ok, false);
    assert.deepEqual(bad.unexpected, ['recursive/flint-v1.0', '<other>']);
});

test('modelSwitched: two distinct models or a synthetic turn next to a real one', async () => {
    const { modelSwitched } = await import('./served-model.mjs');
    const U = 'nvidia/nemotron-3-ultra-550b-a55b';
    assert.equal(modelSwitched([U, U, U]), null);
    assert.equal(modelSwitched([]), null);
    assert.equal(modelSwitched(['<synthetic>']), null, 'nothing served at all is an api error, handled elsewhere');
    assert.deepEqual(modelSwitched([U, `${U}:free`]), [U, `${U}:free`]);
    assert.deepEqual(modelSwitched([U, '<synthetic>', U]), [U, '<synthetic>']);
    assert.equal(modelSwitched(U), null);
});


test('model switch before the first edit continues; after an edit it aborts', async () => {
    const { shouldAbortModelSwitch, isModelSwitchInfrastructureFailure } = await import('./served-model.mjs');
    assert.equal(shouldAbortModelSwitch({ edited: false }), false);
    assert.equal(shouldAbortModelSwitch({ edited: true }), true);
    assert.equal(shouldAbortModelSwitch({ edited: true, continuedAfterSwitch: true, transitioned: false }), false,
        'stable responses from the continued model remain valid after edits');
    assert.equal(shouldAbortModelSwitch({ edited: true, continuedAfterSwitch: true, transitioned: true }), true,
        'a new model transition after edits aborts the run');
    const models = ['nvidia/nemotron-3-ultra-550b-a55b', 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning'];
    assert.equal(isModelSwitchInfrastructureFailure({ served: models, continuedAfterSwitch: true }), false);
    assert.equal(isModelSwitchInfrastructureFailure({ served: models, continuedAfterSwitch: false }), true);
    assert.equal(isModelSwitchInfrastructureFailure({ served: models }), true);
});
