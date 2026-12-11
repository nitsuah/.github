#!/usr/bin/env node
// Simple test for bash-guard.mjs without vitest

import { bashVerdict, TOOLCHAIN } from './bash-guard.mjs';

// Test 1: allows the runtest command
const R = 'node C:/k/imps/runtest.mjs';
const input1 = { tool_name: 'Bash', tool_input: { command: R } };
const result1 = bashVerdict(input1, R);
if (result1 !== '') {
    console.error('Test 1 failed: expected empty string, got', result1);
    process.exit(1);
}

// Test 2: denies docker run
const input2 = { tool_name: 'Bash', tool_input: { command: 'docker run --rm x' } };
const result2 = bashVerdict(input2, R);
if (!result2.includes('will be denied every time') || !result2.includes(R)) {
    console.error('Test 2 failed: expected to contain "will be denied every time" and R');
    process.exit(1);
}

// Test 3: denies python pytest
const input3 = { tool_name: 'Bash', tool_input: { command: 'cd C:/wt && python -m pytest -q' } };
const result3 = bashVerdict(input3, R);
if (result3 === '') {
    console.error('Test 3 failed: expected to deny python pytest');
    process.exit(1);
}

// Test 4: denies sleep
const input4 = { tool_name: 'Bash', tool_input: { command: 'sleep 30 && cat x' } };
const result4 = bashVerdict(input4, R);
if (!result4.includes('Don\'t sleep')) {
    console.error('Test 4 failed: expected to contain "Don\'t sleep"');
    process.exit(1);
}

// Test 5: allows git commit
const input5 = { tool_name: 'Bash', tool_input: { command: 'git commit -m "x"' } };
const result5 = bashVerdict(input5, R);
if (result5 !== '') {
    console.error('Test 5 failed: expected empty string, got', result5);
    process.exit(1);
}

// Test 6: ignores non-Bash tools
const input6 = { tool_name: 'Write' };
const result6 = bashVerdict(input6, R);
if (result6 !== '') {
    console.error('Test 6 failed: expected empty string, got', result6);
    process.exit(1);
}

console.log('All tests passed!');
process.exit(0);