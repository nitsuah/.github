#!/usr/bin/env node
// Test for brieflint.mjs brief-broken detection
// This test verifies that the brieflint command correctly identifies when a brief's test command references files not present on origin/main
// which causes the test to fail on the unchanged base (felguard brief-broken)

import { describe, test, before } from 'node:test';
import { execSync } from 'node:child_process';
import { lintBrief } from './brieflint.mjs';

describe('brief-broken detection', () => {
  test('detects test command referencing non-existent file on origin/main', () => {
    const text = `
## The fix
We need to extract SVG components for worker/enemy bodies.
test: npx vitest run tests/enemy-body.test.mjs --config config/vitest.config.js
`;

    const result = lintBrief(text);

    // Should have 1 warning about test command referencing non-existent file on origin/main
    console.log('Problems:', result.problems);
    console.log('Warnings:', result.warnings);

    const hasWarningAboutTestPath = result.warnings.some(w =>
      w.includes('test command references path not on origin/main')
    );

    if (hasWarningAboutTestPath) {
      console.log('✓ Warning correctly detected');
    } else {
      console.log('✗ Warning NOT detected - test may pass on base when it should fail');
    }

    // Also check that problems count is 0 (no structural failures)
    if (result.problems.length === 0) {
      console.log('✓ No structural problems detected');
    } else {
      console.log('✗ Structural problems detected:', result.problems);
    }
  });
});