import { foldChatStream } from './lib.mjs';
import { resolveRouter } from './router-config.mjs';

const TRANSIENT_CODES = new Set([429, 502, 503, 504]);
const TRANSIENT_MESSAGES = ['fetch failed', 'ECONNRESET', 'socket hang up', 'AbortError', 'TimeoutError'];
const WAIT_MS = [0, 15_000, 45_000];

function isTransient(err, status) {
    if (status && TRANSIENT_CODES.has(status)) return true;
    if (!err) return false;
    const msg = String(err.message || err);
    return TRANSIENT_MESSAGES.some((m) => msg.includes(m));
}

function toMessages(prompt, messages) {
    if (messages && messages.length) return messages;
    if (prompt) return [{ role: 'user', content: prompt }];
    return [];
}

export async function chat({
    prompt,
    messages,
    model,
    baseUrl,
    apiKey,
    minutes,
    timeoutMs,
    maxTokens,
    effort,
    fetchImpl = fetch,
    wait = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
    const resolved = resolveRouter({});
    const url = baseUrl || resolved.baseUrl;
    const key = apiKey || resolved.key;
    if (!url) throw new Error('No router URL configured');
    if (!key) throw new Error('No router key configured');

    const deadlineMs = timeoutMs ?? (minutes ? minutes * 60_000 : 120_000);
    const msgs = toMessages(prompt, messages);
    let attempts = 0;

    for (let i = 0; i < 3; i++) {
        attempts++;
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), deadlineMs);
        try {
            const body = { model, messages: msgs, stream: true };
            if (maxTokens !== undefined) body.max_tokens = maxTokens;
            if (effort !== undefined) body.reasoning_effort = effort;
            const res = await fetchImpl(`${url}/chat/completions`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${key}`,
                },
                body: JSON.stringify(body),
                signal: controller.signal,
            });
            if (!res.ok) {
                if (isTransient(null, res.status) && i < 2) {
                    await res.body?.cancel?.().catch(() => {});
                    await wait(WAIT_MS[i + 1]);
                    continue;
                }
                const text = await res.text().catch(() => '');
                clearTimeout(timeout);
                return {
                    end: `http-${res.status}`,
                    finalText: text,
                    attempts,
                    model: null,
                    usage: null,
                    durationMs: null,
                    turns: 0,
                    toolErrors: 0,
                };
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
                attempts,
                model: state.model || null,
                usage: state.usage || null,
                durationMs,
                turns: 0,
                toolErrors: 0,
            };
        } catch (err) {
            if (isTransient(err) && i < 2) {
                clearTimeout(timeout);
                await wait(WAIT_MS[i + 1]);
                continue;
            }
            clearTimeout(timeout);
            const kind = err.name === 'AbortError' ? 'timeout' : 'chat-error';
            return {
                end: kind,
                finalText: String(err),
                attempts,
                model: null,
                usage: null,
                durationMs: null,
                turns: 0,
                toolErrors: 0,
            };
        } finally {
            clearTimeout(timeout);
        }
    }
    return {
        end: 'chat-error',
        finalText: 'max retries exceeded',
        attempts,
        model: null,
        usage: null,
        durationMs: null,
        turns: 0,
        toolErrors: 0,
    };
}
