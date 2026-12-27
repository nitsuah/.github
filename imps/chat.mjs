import { foldChatStream } from './lib.mjs';
import { machineModel, withFallback } from './job-model.mjs';
import { RAW_ROUTE_HEADERS, resolveRouter } from './router-config.mjs';

const TRANSIENT_CODES = new Set([429, 502, 503, 504]);
const TRANSIENT_MESSAGES = ['fetch failed', 'ECONNRESET', 'socket hang up', 'AbortError', 'TimeoutError'];
const TRANSIENT_NET_CODES = new Set(['UND_ERR_SOCKET', 'ECONNRESET']);
const WAIT_MS = [0, 15_000, 45_000];

// Same metrics shape the review path reads from runClaude (what runner.mjs chat returned before the extraction).
const metrics = (model, usage) => {
    const u = usage || {};
    return {
        served: model ? [model] : [],
        tokens: { input: u.prompt_tokens || 0, output: u.completion_tokens || 0, cacheRead: u.prompt_tokens_details?.cached_tokens || 0, cacheWrite: 0 },
    };
};

function isTransient(err, status) {
    if (status && TRANSIENT_CODES.has(status)) return true;
    if (!err) return false;
    if (err.name === 'AbortError' || err.name === 'TimeoutError') return true;
    if (TRANSIENT_NET_CODES.has(err.code) || TRANSIENT_NET_CODES.has(err.cause?.code)) return true;
    const msg = String(err.message || err);
    return TRANSIENT_MESSAGES.some((m) => msg.includes(m));
}

function toMessages(prompt, messages) {
    if (messages && messages.length) return messages;
    if (prompt) return [{ role: 'user', content: prompt }];
    return [];
}

/** One completion. A review or brief model from config.json falls back to the machine's (job-model.mjs). */
export const chat = withFallback(chatOnce);

export async function chatOnce({
    prompt,
    messages,
    model = machineModel(),
    baseUrl,
    apiKey,
    minutes,
    timeoutMs,
    maxTokens = 6000,
    effort,
    tries = 3,
    fetchImpl = fetch,
    wait = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
    const resolved = resolveRouter({});
    const url = baseUrl || resolved.baseUrl;
    const key = apiKey || resolved.key;

    const deadlineMs = timeoutMs ?? (minutes ? minutes * 60_000 : 120_000);
    const deadline = Date.now() + deadlineMs;
    const left = () => deadline - Date.now();
    const msgs = toMessages(prompt, messages);
    let attempts = 0;
    let last;

    for (let i = 0; i < tries; i++) {
        if (left() <= 0) break;
        attempts++;
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), left());
        try {
            const body = { model, messages: msgs, stream: true };
            if (maxTokens !== undefined) body.max_tokens = maxTokens;
            if (effort !== undefined) body.reasoning_effort = effort;
            const res = await fetchImpl(`${url}/chat/completions`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${key}`,
                    ...RAW_ROUTE_HEADERS, // else 9router adds "respond ultra-terse" to the prompt, and MAX often answers nothing
                },
                body: JSON.stringify(body),
                signal: controller.signal,
            });
            if (!res.ok) {
                if (isTransient(null, res.status) && i < tries - 1 && left() > WAIT_MS[i + 1]) {
                    last = { end: 'http-' + res.status, finalText: '', ...metrics(null, null), attempts, model: null, usage: null, durationMs: null, turns: 0, toolErrors: 0 };
                    // Bound cancellation by the shared deadline; a slow cancel must not extend the call.
                    let bound;
                    await Promise.race([Promise.resolve(res.body?.cancel?.()).catch(() => {}), new Promise((r) => { bound = setTimeout(r, Math.max(0, left())); })]);
                    clearTimeout(bound);
                    if (left() <= WAIT_MS[i + 1]) return last;
                    await wait(WAIT_MS[i + 1]);
                    continue;
                }
                const text = await res.text().catch(() => '');
                clearTimeout(timeout);
                return { end: `http-${res.status}`, finalText: text, ...metrics(null, null), attempts, model: null, usage: null, durationMs: null, turns: 0, toolErrors: 0 };
            }
            let state = {};
            let rest = '';
            const decoder = new TextDecoder();
            const start = Date.now();
            for await (const chunk of res.body) {
                ({ state, rest } = foldChatStream(state, rest + decoder.decode(chunk, { stream: true })));
            }
            ({ state } = foldChatStream(state, `${rest}\n`));
            clearTimeout(timeout);
            const durationMs = Date.now() - start;
            let end = state.finish;
            if (end === 'stop') end = 'success';
            return {
                end,
                finalText: state.content || '',
                ...metrics(state.model, state.usage),
                attempts,
                model: state.model || null,
                usage: state.usage || null,
                durationMs,
                turns: 0,
                toolErrors: 0,
            };
        } catch (err) {
            clearTimeout(timeout);
            const kind = err.name === 'AbortError' ? 'timeout' : 'chat-error';
            last = { end: kind, finalText: String(err), ...metrics(null, null), attempts, model: null, usage: null, durationMs: null, turns: 0, toolErrors: 0 };
            if (isTransient(err) && i < tries - 1 && left() > WAIT_MS[i + 1]) {
                await wait(WAIT_MS[i + 1]);
                continue;
            }
            return last;
        } finally {
            clearTimeout(timeout);
        }
    }
    return last || { end: 'chat-error', finalText: 'max retries exceeded', ...metrics(null, null), attempts, model: null, usage: null, durationMs: null, turns: 0, toolErrors: 0 };
}
