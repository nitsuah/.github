// node --test imps/json-lenient.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseJsonLenient, parseReview } from './lib.mjs';
import { parseThreadJudgement } from './bugbot-lib.mjs';

const NL = String.fromCharCode(10);
const TAB = String.fromCharCode(9);

test('parseJsonLenient: strict JSON passes through unchanged', () => {
    assert.deepEqual(parseJsonLenient('{"a":"b\\nc","n":1}'), { a: `b${NL}c`, n: 1 });
});

test('parseJsonLenient: raw newlines and tabs inside strings are escaped (bb-mcp#189)', () => {
    const raw = `{"verdict":"comment","summary":"line one${NL}line two${TAB}tabbed","findings":[]}`;
    assert.throws(() => JSON.parse(raw), /control character/i);
    assert.deepEqual(parseJsonLenient(raw), { verdict: 'comment', summary: `line one${NL}line two${TAB}tabbed`, findings: [] });
});

test('parseJsonLenient: whitespace between tokens is left alone, and real garbage still throws', () => {
    assert.deepEqual(parseJsonLenient(`{${NL}  "a": 1${NL}}`), { a: 1 });
    assert.throws(() => parseJsonLenient('{"a": }'));
});

test('parseReview and parseThreadJudgement accept a block with a raw newline in a string', () => {
    const review = `x${NL}\`\`\`json${NL}{"verdict":"approve","summary":"ok${NL}fine","findings":[]}${NL}\`\`\``;
    assert.equal(parseReview(review).verdict, 'approve');
    const judge = `\`\`\`json${NL}{"decision":"accept","reply":"fixed${NL}in abc"}${NL}\`\`\``;
    assert.equal(parseThreadJudgement(judge).decision, 'accept');
});

test('parseJsonLenient: lone backslash before letter kept as literal', () => {
    assert.deepEqual(parseJsonLenient('{"a":"\\x"}'), { a: '\\x' });
    assert.deepEqual(parseJsonLenient('{"a":"\\z"}'), { a: '\\z' });
    assert.deepEqual(parseJsonLenient('{"a":"\\q"}'), { a: '\\q' });
});

test('parseJsonLenient: valid escapes unchanged', () => {
    assert.deepEqual(parseJsonLenient('{"a":"\\n"}'), { a: '\n' });
    assert.deepEqual(parseJsonLenient('{"a":"\\t"}'), { a: '\t' });
    assert.deepEqual(parseJsonLenient('{"a":"\\r"}'), { a: '\r' });
    assert.deepEqual(parseJsonLenient('{"a":"\\b"}'), { a: '\b' });
    assert.deepEqual(parseJsonLenient('{"a":"\\f"}'), { a: '\f' });
    assert.deepEqual(parseJsonLenient('{"a":"\\""}'), { a: '"' });
    assert.deepEqual(parseJsonLenient('{"a":"\\\\"}'), { a: '\\' });
    assert.deepEqual(parseJsonLenient('{"a":"\\/"}'), { a: '/' });
    assert.deepEqual(parseJsonLenient('{"a":"\\u0041"}'), { a: 'A' });
    assert.deepEqual(parseJsonLenient('{"a":"\\u00e9"}'), { a: 'é' });
    assert.deepEqual(parseJsonLenient('{"a":"\\uABCD"}'), { a: 'ꯍ' });
});

test('parseJsonLenient: escaped backslash + letter parsed as escaped backslash + letter', () => {
    assert.deepEqual(parseJsonLenient('{"a":"\\\\x"}'), { a: '\\x' });
    assert.deepEqual(parseJsonLenient('{"a":"\\\\n"}'), { a: '\\n' });
    assert.deepEqual(parseJsonLenient('{"a":"\\\\t"}'), { a: '\\t' });
});

test('parseJsonLenient: raw control after lone backslash still repaired', () => {
    const input = '{"a":"\\' + NL + '"}'; // backslash followed by raw newline
    assert.deepEqual(parseJsonLenient(input), { a: '\\\n' }); // backslash stays literal
    const input2 = '{"a":"\\' + TAB + '"}'; // backslash followed by raw tab
    assert.deepEqual(parseJsonLenient(input2), { a: '\\\t' }); // backslash stays literal
});

test('parseJsonLenient: other broken input still throws the first error', () => {
    const input = '{"a":1,}'; // trailing comma - still broken after repair
    try {
        JSON.parse(input);
    } catch (first) {
        try {
            parseJsonLenient(input);
            assert.fail('should have thrown');
        } catch (e) {
            assert.equal(e.message, first.message);
        }
    }
    // another case: missing closing brace
    const input2 = '{"a":1';
    try {
        JSON.parse(input2);
    } catch (first) {
        try {
            parseJsonLenient(input2);
            assert.fail('should have thrown');
        } catch (e) {
            assert.equal(e.message, first.message);
        }
    }
});
