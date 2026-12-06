#!/usr/bin/env node
// AQE policy CLI. Reads one JSON evidence packet from stdin and emits one JSON result.
// Exit: 0 ready, 2 blocked, 64 malformed input. No network, filesystem writes or model calls.
import { readFileSync } from 'node:fs';
import { evaluateAqe } from './aqe-lib.mjs';

let packet;
try {
    packet = JSON.parse(readFileSync(0, 'utf8'));
} catch (error) {
    process.stderr.write('AQE input must be one JSON evidence packet: ' + error.message + '\n');
    process.exit(64);
}
try {
    const result = evaluateAqe(packet);
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    if (result.verdict === 'blocked') process.exitCode = 2;
} catch (error) {
    process.stderr.write('AQE packet is invalid: ' + error.message + '\n');
    process.exit(64);
}
