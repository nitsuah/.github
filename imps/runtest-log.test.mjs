import { describe, it, beforeEach, afterEach } from 'node:test';
import * as assert from 'node:assert';
import { mkdtempSync, rmSync, readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { writeRuntestLog, LOG_DIR } from './runtest-log.mjs';

describe('writeRuntestLog', () => {
    let wt, commonDir;

    beforeEach(() => {
        wt = mkdtempSync(join(tmpdir(), 'imp-test-wt-'));
        commonDir = mkdtempSync(join(tmpdir(), 'imp-test-common-'));
    });

    afterEach(() => {
        rmSync(wt, { recursive: true, force: true });
        rmSync(commonDir, { recursive: true, force: true });
    });

    it('writes runtest.log to .imp/ and adds /.imp/ to commonDir/info/exclude', () => {
        writeRuntestLog(wt, 'hello', { commonDir });
        const logPath = join(wt, LOG_DIR, 'runtest.log');
        const exPath = join(commonDir, 'info', 'exclude');
        assert.ok(existsSync(logPath), 'runtest.log should exist');
        assert.strictEqual(readFileSync(logPath, 'utf8'), 'hello');
        assert.ok(existsSync(exPath), 'info/exclude should exist');
        const ex = readFileSync(exPath, 'utf8');
        assert.ok(ex.includes('/.imp/'), 'exclude should contain /.imp/');
    });

    it('calling twice leaves exactly one /.imp/ line in exclude', () => {
        writeRuntestLog(wt, 'first', { commonDir });
        writeRuntestLog(wt, 'second', { commonDir });
        const exPath = join(commonDir, 'info', 'exclude');
        const ex = readFileSync(exPath, 'utf8');
        const lines = ex.split(/\r?\n/).filter(l => l === '/.imp/');
        assert.strictEqual(lines.length, 1, 'should have exactly one /.imp/ line');
    });

    it('preserves existing exclude content without trailing newline', () => {
        const exPath = join(commonDir, 'info', 'exclude');
        // Pre-create exclude with content but no trailing newline
        mkdirSync(join(commonDir, 'info'), { recursive: true });
        writeFileSync(exPath, 'existing-line');
        writeRuntestLog(wt, 'hello', { commonDir });
        const ex = readFileSync(exPath, 'utf8');
        const lines = ex.split(/\r?\n/);
        assert.strictEqual(lines[0], 'existing-line', 'first line preserved');
        assert.strictEqual(lines[1], '/.imp/', 'second line is /.imp/');
    });
});
