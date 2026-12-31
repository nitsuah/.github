// Used by windows-smoke.test.ps1. `setup <root> <kit>` writes a stand-in dispatcher that takes the real sweep lock and
// works for a while, and a wrapper that starts it through the real startSweeps() and exits, as a cycle does.
// `check <root> <kit>` waits and proves the sweep outlived the scheduled task that started it. Not a node:test file
// when run by `node --test`: without arguments it does nothing.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [mode, root, kit] = process.argv.slice(2);
const at = (name) => join(root ?? '', name);
const url = (file) => JSON.stringify(pathToFileURL(join(kit ?? '', file)).href);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const taskState = () => execFileSync('powershell', ['-NoProfile', '-Command', "(Get-ScheduledTask -TaskName 'imps-smoke-sweep').State"], { encoding: 'utf8' }).trim();
async function until(what, ok, ms = 90_000) {
    for (const end = Date.now() + ms; !ok(); await sleep(500)) assert.ok(Date.now() < end, `timed out waiting until ${what}`);
}

if (mode === 'setup') {
    mkdirSync(at('stub'), { recursive: true });
    // Asks each child for its console window, with and without windowsHide: a detached parent has no console to share.
    const probe = "Add-Type -Namespace W -Name C -MemberDefinition '[DllImport(\"kernel32\")] public static extern System.IntPtr GetConsoleWindow(); [DllImport(\"user32\")] public static extern bool IsWindowVisible(System.IntPtr h);'; $h = [W.C]::GetConsoleWindow(); \"$($h -ne [System.IntPtr]::Zero) $([W.C]::IsWindowVisible($h))\"";
    writeFileSync(at('stub/dispatch.mjs'), `import ${url('dispatch-lock.mjs')};
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const window = (windowsHide) => spawnSync('powershell', ['-NoProfile', '-Command', ${JSON.stringify(probe)}], { encoding: 'utf8', windowsHide }).stdout.trim();
console.log('sweep running', process.argv.slice(2).join(' '));
writeFileSync(${JSON.stringify(at('sweep.started'))}, String(process.pid));
const windows = { plain: window(false), hidden: window(true) };
await new Promise((r) => setTimeout(r, 30000));
writeFileSync(${JSON.stringify(at('sweep.done'))}, JSON.stringify(windows));
`);
    writeFileSync(at('stub/cycle.mjs'), `import { startSweeps } from ${url('dispatch-sweeper.mjs')};
import { writeFileSync } from 'node:fs';
const pid = startSweeps({ home: process.env.IMPS_HOME, here: ${JSON.stringify(at('stub'))}, mode: 'full', args: [] });
writeFileSync(${JSON.stringify(at('cycle.json'))}, JSON.stringify({ pid }));
`);
    const q = (s) => s.replaceAll('%', '%%');
    writeFileSync(at('sweep-probe.cmd'), `@echo off\r\nchcp 65001 >nul\r\nset "IMPS_HOME=${q(process.env.IMPS_HOME)}"\r\n"${q(process.execPath)}" "${q(at('stub/cycle.mjs'))}" > "${q(at('cycle.log'))}" 2>&1\r\n`);
} else if (mode === 'check') {
    const lock = join(process.env.IMPS_HOME, 'dispatch-sweep.lock');
    await until('the cycle starts the sweep', () => existsSync(at('cycle.json')) && existsSync(at('sweep.started')));
    const { pid } = JSON.parse(readFileSync(at('cycle.json'), 'utf8'));
    assert.equal(Number(readFileSync(at('sweep.started'), 'utf8')), pid);
    await until('the scheduled task has ended', () => taskState() === 'Ready', 20_000);
    assert.ok(alive(pid) && !existsSync(at('sweep.done')), 'the sweep is still running after its task ended');
    assert.equal(JSON.parse(readFileSync(lock, 'utf8')).pid, pid, 'and holds the sweep lock');
    await until('the sweep finishes and clears its lock', () => existsSync(at('sweep.done')) && !existsSync(lock));
    assert.match(readFileSync(join(process.env.IMPS_HOME, 'sweep.log'), 'utf8'), /sweep running --sweep full/);
    console.log(`console window (exists visible), children of the sweep: ${readFileSync(at('sweep.done'), 'utf8')}`);
}
