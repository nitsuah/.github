// The feeder's planner: Claude on the owner's plan first, 9router whenever that does not answer. Planning is where the cheap models
// fail (2026-12-03: three slices planned by Claude were three approved PRs, while 9router's drafts were mostly refused), and it is a
// few short calls; the imps still build everything on 9router.
// Opt-in: config.json "claudePlanner": true, or { "model": "...", "callsPerDay": 12 }. Kill switch: IMPS_CLAUDE_PLANNER=0.
import { spawn } from 'node:child_process';

export const PLANNER_DEFAULTS = { model: 'claude-sonnet-5-5', callsPerDay: 12 };
const HOUR = 3600_000;

/** { model, callsPerDay } when Claude may be asked now, else null. `st` is feed.json's `planner`: { day, calls, offUntil }. */
export function plannerReady(config = {}, st = {}, now = Date.now(), env = process.env) {
    if (!config.claudePlanner || env.IMPS_CLAUDE_PLANNER === '0') return null;
    const c = { ...PLANNER_DEFAULTS, ...(typeof config.claudePlanner === 'object' ? config.claudePlanner : {}) };
    if (now < Date.parse(st.offUntil || 0)) return null;
    const used = st.day === new Date(now).toISOString().slice(0, 10) ? st.calls || 0 : 0;
    return used < c.callsPerDay ? c : null;
}

/** The state after one call. A failure stops Claude for a while, so a spent limit or an expired login is not tried on every call. */
export function afterCall(st = {}, r, now = Date.now()) {
    const day = new Date(now).toISOString().slice(0, 10);
    const next = { day, calls: (st.day === day ? st.calls || 0 : 0) + 1 };
    if (r.ok) return next;
    const hours = /auth|log ?in|limit|credit|quota/i.test(r.why) ? 3 : 0.5;
    return { ...next, offUntil: new Date(now + hours * HOUR).toISOString(), why: r.why };
}

/** The CLI's own login, not the router the workers get. */
export function planEnv(env = {}) {
    const { ANTHROPIC_BASE_URL: _url, ANTHROPIC_API_KEY: _key, ...rest } = env;
    return rest;
}

/** One answer with no tools, no MCP and no user settings (those point the CLI at 9router). Never rejects: { ok, text } or { ok: false, why }. */
export function askClaude({ prompt, model, bin, env, cwd, minutes = 6, spawnFn = spawn }) {
    if (!bin) return Promise.resolve({ ok: false, why: 'the claude program was not found' });
    return new Promise((resolve) => {
        const args = ['-p', '--model', model, '--setting-sources', 'project', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence', '--tools', '', '--output-format', 'json'];
        let out = '';
        let err = '';
        let child;
        const timer = setTimeout(() => { done({ ok: false, why: `no answer in ${minutes} min` }); child?.kill(); }, minutes * 60_000);
        const done = (r) => { clearTimeout(timer); resolve(r); };
        try {
            child = spawnFn(bin, args, { cwd, env: planEnv(env), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
        } catch (e) { done({ ok: false, why: String(e.message).slice(0, 200) }); return; }
        child.on('error', (e) => done({ ok: false, why: String(e.message).slice(0, 200) }));
        child.stdin.on('error', () => { /* it exited before reading; 'close' says why */ });
        child.stdout.on('data', (d) => { out += d; });
        child.stderr.on('data', (d) => { err += d; });
        child.on('close', (code) => {
            let j = {};
            try { j = JSON.parse(out); } catch { /* not JSON: reported below */ }
            const text = String(j.result || '');
            done(code === 0 && !j.is_error && text ? { ok: true, text } : { ok: false, why: (text || out || err || `exit ${code}`).trim().slice(0, 200) });
        });
        child.stdin.end(prompt);
    });
}
