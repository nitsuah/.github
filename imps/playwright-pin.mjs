#!/usr/bin/env node
// Playwright image pin lockstep checker: verifies the caller's @playwright/test version matches the workflow image.
// Run in CI from the caller's repo. Exits 0 if in lockstep, 1 with a clear error if not.
//   node playwright-pin.mjs --image mcr.microsoft.com/playwright:v1.66.0-jammy --lockfile package-lock.json
import { readFileSync, existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { join } from 'node:path';

const { values: o, positionals } = parseArgs({
    options: {
        'image': { type: 'string', short: 'i' },
        'lockfile': { type: 'string', short: 'l', default: 'package-lock.json' },
    },
    allowPositionals: true,
});

const image = o.image;
const lockfilePath = o.lockfile;
if (!image) {
    console.error('ERROR: --image is required (e.g., mcr.microsoft.com/playwright:v1.66.0-jammy)');
    process.exit(1);
}
if (!existsSync(lockfilePath)) {
    console.error(`ERROR: lockfile not found at ${lockfilePath}`);
    process.exit(1);
}

const lock = JSON.parse(readFileSync(lockfilePath, 'utf8'));
let pwVersion = null;

// Lockfile v2/v3 (packages map, keyed by install path; entries carry no `name`) - find @playwright/test
if (lock.packages) {
    const entry = lock.packages['node_modules/@playwright/test']
        ?? Object.values(lock.packages).find((pkg) => pkg.name === '@playwright/test');
    if (entry?.version) pwVersion = entry.version;
}
// Lockfile v3 (dependencies) - find @playwright/test
if (!pwVersion && lock.dependencies && lock.dependencies['@playwright/test']) {
    pwVersion = lock.dependencies['@playwright/test'];
}

if (!pwVersion) {
    console.error('ERROR: @playwright/test not found in lockfile');
    process.exit(1);
}

// Parse image tag: mcr.microsoft.com/playwright:v1.66.0-jammy -> 1.66.0
const imageMatch = image.match(/:v?(\d+\.\d+\.\d+)/);
if (!imageMatch) {
    console.error(`ERROR: could not parse version from image tag: ${image}`);
    process.exit(1);
}
const imageVersion = imageMatch[1];

// Compare major.minor.patch. Prerelease package versions (1.67.0-beta.1) have no matching browser image,
// so they fail with a clear message instead of comparing NaN.
const pwMatch = pwVersion.match(/^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?/);
if (!pwMatch) {
    console.error(`ERROR: could not parse @playwright/test version from lockfile: ${pwVersion}`);
    process.exit(1);
}
if (pwMatch[4]) {
    console.error(`LOCKSTEP FAIL: @playwright/test in lockfile is prerelease ${pwVersion}; no browser image matches a prerelease`);
    process.exit(1);
}
const pwParts = pwMatch.slice(1, 4).map(Number);
const imgParts = imageVersion.split('.').map(Number);

if (pwParts[0] !== imgParts[0] || pwParts[1] !== imgParts[1] || pwParts[2] !== imgParts[2]) {
    console.error(`LOCKSTEP FAIL: @playwright/test in lockfile is ${pwVersion} but workflow image is ${imageVersion}`);
    console.error(`Fix: update the image in .github/workflows/journeys.yml to mcr.microsoft.com/playwright:v${pwVersion}-jammy`);
    process.exit(1);
}

console.log(`OK: @playwright/test ${pwVersion} matches workflow image ${imageVersion}`);
process.exit(0);