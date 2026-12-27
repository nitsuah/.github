#!/usr/bin/env node
// think-cap: a per-run proxy between the CLI and 9router that stops a reply stuck in hidden reasoning.
//
// Why (measured 2026-12-25): nemotron nano sometimes loops inside one reasoning block for 30k+ tokens. 4% of replies ran past
// 8k tokens and used 54% of all model time, and a run could spend its whole time limit in one reply. No request setting
// prevents it: 9router raises max_tokens below 32,000 back to 32,000 when a request has tools, NVIDIA ignores low effort and
// token budgets, and turning reasoning off made answers fast but mostly wrong.
//
// So reasoning stays on, and a reply that reasons past the cap, or ends, without producing text or a tool call is dropped and
// asked once more with reasoning off and a nudge to act. Every other request and reply passes through unchanged.
//
// The router must stream reasoning as it arrives. 9router holds a combo reply until its first visible text, 45 s per combo level by
// default, so through MAX -> nvd the cap fired after 90 s, not 27 (2026-12-26). Its deployment sets EMPTY_PEEK_DEADLINE_MS=4000.
//
// Library: const cap = await startThinkCap({ upstream }); use cap.url as ANTHROPIC_BASE_URL; cap.stats; await cap.close().
// Wrapper: node think-cap.mjs -- <command> [args...]   (runs the command with ANTHROPIC_BASE_URL pointed at the proxy)
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { helpFailedEdits } from './edit-help.mjs';

// 3000 until 2026-12-25: it fired 4-6 times a run at 55-95 s each, about a third of the 15 minutes. In passing runs only 13 of
// 1448 steps thought for 1500-3000 tokens and then acted, so 1500 cuts the wait in half and costs little.
export const THINK_CAP_TOKENS = 1500;
/** How long the second ask may take to answer at all; after that the first reply is delivered. */
export const RETRY_HEADERS_MS = 60_000;
const NUDGE = 'You have deliberated long enough. Take the next concrete step now with one tool call, or give the final answer.';
const HOP = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'keep-alive', 'accept-encoding', 'content-encoding']);
const copyHeaders = (h) => Object.fromEntries([...(h.entries ? h.entries() : Object.entries(h))].filter(([k]) => !HOP.has(k.toLowerCase())));

/** The retry body: reasoning off, plus a nudge at the end of the last user turn. Pure. */
export function actNowBody(body) {
    const messages = [...(body.messages || [])];
    const last = messages.at(-1);
    const nudge = { type: 'text', text: NUDGE };
    if (last?.role === 'user') messages[messages.length - 1] = { ...last, content: [...(Array.isArray(last.content) ? last.content : [{ type: 'text', text: String(last.content ?? '') }]), nudge] };
    else messages.push({ role: 'user', content: [nudge] });
    return { ...body, messages, thinking: { type: 'disabled' }, output_config: { ...(body.output_config || {}), effort: 'none' } };
}

/** Watches SSE text for reasoning-only output. feed() returns 'hold' (only reasoning so far), 'act' (text or a tool call began) or 'over' (past the cap, or ended with nothing but reasoning). */
export function reasoningMeter(capTokens = THINK_CAP_TOKENS) {
    let tail = '', chars = 0, state = 'hold';
    return {
        feed(text) {
            if (state !== 'hold') return state;
            const lines = (tail + text).split('\n');
            tail = lines.pop();
            for (const line of lines) {
                if (!line.startsWith('data:')) continue;
                let e;
                try { e = JSON.parse(line.slice(5)); } catch { continue; }
                if (e.type === 'content_block_start' && !/thinking/.test(e.content_block?.type || '')) return (state = 'act');
                if (e.type === 'error') return (state = 'act');
                if (e.type === 'message_stop') return (state = 'over');
                if (e.type === 'content_block_delta') chars += (e.delta?.thinking || '').length;
                if (chars / 4 > capTokens) return (state = 'over');
            }
            return state;
        },
    };
}

export async function startThinkCap({ upstream, capTokens = THINK_CAP_TOKENS, retryHeadersMs = RETRY_HEADERS_MS, fetchImpl = fetch, cwd = process.cwd(), editHelp = process.env.IMPS_EDIT_HELP !== '0' } = {}) {
    const base = new URL(upstream);
    const stats = { requests: 0, capped: 0, retryFailed: 0 };
    const seen = new Map(); // failed Edits already explained in this run
    const server = createServer(async (req, res) => {
        const gone = new AbortController();
        res.on('close', () => { if (!res.writableEnded) gone.abort(); });
        let beat = null;
        try {
            const chunks = [];
            for await (const c of req) chunks.push(c);
            let raw = Buffer.concat(chunks);
            const headers = copyHeaders(req.headers);
            const call = (body, signal) => fetchImpl(base.origin + req.url, { method: req.method, headers, signal, ...(body?.length ? { body } : {}) });
            const pipe = async (r) => { for await (const c of r.body || []) res.write(c); };
            let body = null;
            if (req.method === 'POST' && /\/messages(\?|$)/.test(req.url)) try { body = JSON.parse(raw); } catch { /* passed through as is */ }
            stats.requests++;
            if (body && editHelp) try {
                const added = helpFailedEdits(body, { seen, cwd });
                if (added) stats.editHelp = (stats.editHelp || 0) + added;
                if ([...seen.values()].some(Boolean)) raw = Buffer.from(JSON.stringify(body));
            } catch { /* the request goes on as it was */ }
            const first = new AbortController();
            const r = await call(raw, AbortSignal.any([gone.signal, first.signal]));
            const sse = /event-stream/.test(r.headers.get('content-type') || '');
            res.writeHead(r.status, copyHeaders(r.headers));
            if (!body?.stream || !sse || r.status !== 200) { await pipe(r); return res.end(); }

            // Reasoning is held back until the model acts, so a dropped reply leaves nothing half-sent. Pings keep the CLI waiting.
            beat = setInterval(() => res.write('event: ping\ndata: {"type":"ping"}\n\n'), 5000);
            const meter = reasoningMeter(capTokens), decode = new TextDecoder();
            const held = [];
            let state = 'hold';
            const reader = r.body.getReader();
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                if (state === 'act') { res.write(value); continue; }
                held.push(value);
                state = meter.feed(decode.decode(value, { stream: true }));
                if (state === 'over') break;
                if (state === 'act') { clearInterval(beat); for (const h of held.splice(0)) res.write(h); }
            }
            if (state === 'over') {
                stats.capped++;
                const late = new AbortController(), timer = setTimeout(() => late.abort(), retryHeadersMs); // headers only: a long answer is not cut
                const again = await call(JSON.stringify(actNowBody(body)), AbortSignal.any([gone.signal, late.signal]))
                    .catch((e) => { if (gone.signal.aborted) throw e; return null; }).finally(() => clearTimeout(timer));
                if (again?.status === 200) {
                    first.abort();
                    clearInterval(beat);
                    await pipe(again);
                } else { // a fallback provider can refuse "no reasoning": let the first reply finish instead
                    stats.retryFailed++;
                    clearInterval(beat);
                    for (const h of held.splice(0)) res.write(h);
                    for (;;) { const { done, value } = await reader.read(); if (done) break; res.write(value); }
                }
            } else for (const h of held) res.write(h);
            res.end();
        } catch (e) {
            if (gone.signal.aborted) return;
            if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
            else res.write('event: error\ndata: ');
            res.end(`${JSON.stringify({ type: 'error', error: { type: 'api_error', message: `think-cap: upstream connection lost (${e.cause?.code || e.name})` } })}\n\n`);
        } finally { clearInterval(beat); }
    });
    await new Promise((ok, bad) => { server.once('error', bad); server.listen(0, '127.0.0.1', ok); });
    server.unref(); // the run keeps the process alive, not the proxy
    return {
        url: `http://127.0.0.1:${server.address().port}${base.pathname.replace(/\/$/, '')}`,
        stats,
        close: () => new Promise((done) => { server.close(() => done()); server.closeAllConnections(); }),
    };
}

/** { env, stats, close } for one run: `env` goes through a cap when it can. A cap that cannot start never stops the run; IMPS_THINK_CAP=0 turns it off. */
export async function capFor(env, { start = startThinkCap, src = process.env, cwd } = {}) {
    const plain = { env, stats: null, close: async () => {} };
    if (src.IMPS_THINK_CAP === '0' || !env.ANTHROPIC_BASE_URL) return plain;
    try {
        const cap = await start({ upstream: env.ANTHROPIC_BASE_URL, capTokens: Number(src.IMPS_THINK_CAP_TOKENS) || THINK_CAP_TOKENS, cwd });
        return { env: { ...env, ANTHROPIC_BASE_URL: cap.url }, stats: cap.stats, close: cap.close };
    } catch (e) {
        console.error(`think-cap not started (${e.message}); running without it`);
        return plain;
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const [cmd, ...args] = process.argv.slice(process.argv.indexOf('--') + 1);
    const upstream = process.env.ANTHROPIC_BASE_URL;
    if (!process.argv.includes('--') || !cmd || !upstream) { console.error('usage: ANTHROPIC_BASE_URL=<router> node think-cap.mjs -- <command> [args...]'); process.exit(2); }
    const cap = await startThinkCap({ upstream, capTokens: Number(process.env.THINK_CAP_TOKENS) || THINK_CAP_TOKENS });
    const child = spawn(cmd, args, { stdio: 'inherit', windowsHide: true, env: { ...process.env, ANTHROPIC_BASE_URL: cap.url } });
    for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => child.kill(s));
    const code = await new Promise((done) => { child.on('error', (e) => { console.error(`think-cap: ${e.message}`); done(127); }); child.on('close', (c) => done(c ?? 1)); });
    console.error(`[think-cap] ${JSON.stringify(cap.stats)}`);
    await cap.close();
    process.exit(code);
}
