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

// Lockfile v2 (packages object) - find @playwright/test
if (lock.packages) {
    for (const [, pkg] of Object.entries(lock.packages)) {
        if (pkg.name === '@playwright/test' && pkg.version) {
            pwVersion = pkg.version;
            break;
        }
    }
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

// Compare major.minor.patch
const pwParts = pwVersion.split('.').map(Number);
const imgParts = imageVersion.split('.').map(Number);

if (pwParts[0] !== imgParts[0] || pwParts[1] !== imgParts[1] || pwParts[2] !== imgParts[2]) {
    console.error(`LOCKSTEP FAIL: @playwright/test in lockfile is ${pwVersion} but workflow image is ${imageVersion}`);
    console.error(`Fix: update the image in .github/workflows/journeys.yml to mcr.microsoft.com/playwright:v${pwVersion}-jammy`);
    process.exit(1);
}

console.log(`OK: @playwright/test ${pwVersion} matches workflow image ${imageVersion}`);
process.exit(0);