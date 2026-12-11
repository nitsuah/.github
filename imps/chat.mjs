import { foldChatStream } from './lib.mjs';

const TRANSIENT_CODES = new Set([429, 502, 503, 504]);
const TRANSIENT_MESSAGES = ['fetch failed', 'ECONNRESET', 'socket hang up'];
const WAIT_MS = [0, 15_000, 45_000];

function isTransient(err, status) {
    if (status && TRANSIENT_CODES.has(status)) return true;
    if (!err) return false;
    const msg = String(err.message || err);
    if (msg.includes('AbortError') || msg.includes('TimeoutError')) return false;
    return TRANSIENT_MESSAGES.some((m) => msg.includes(m));
}

export async function chat({
    messages,
    model,
    baseUrl,
    apiKey,
    timeoutMs = 120_000,
    fetchImpl = fetch,
    wait = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    let attempts = 0;

    for (let i = 0; i < 3; i++) {
        attempts++;
        try {
            const res = await fetchImpl(`${baseUrl}/chat/completions`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${apiKey}`,
                },
                body: JSON.stringify({ model, messages, stream: true }),
                signal: controller.signal,
            });
            if (!res.ok) {
                if (isTransient(null, res.status) && i < 2) {
                    await wait(WAIT_MS[i + 1]);
                    continue;
                }
                const text = await res.text().catch(() => '');
                return { end: `http-${res.status}`, finalText: text, attempts };
            }
            let state = {};
            let rest = '';
            const decoder = new TextDecoder();
            for await (const chunk of res.body) {
                ({ state, rest } = foldChatStream(state, rest + decoder.decode(chunk, { stream: true })));
            }
            ({ state } = foldChatStream(state, `${rest}\n`));
            return { end: state.finish, finalText: state.content || '', attempts };
        } catch (err) {
            if (isTransient(err) && i < 2) {
                await wait(WAIT_MS[i + 1]);
                continue;
            }
            const kind = err.name === 'AbortError' ? 'timeout' : 'chat-error';
            return { end: kind, finalText: String(err), attempts };
        }
    }
    clearTimeout(timeout);
    return { end: 'chat-error', finalText: 'max retries exceeded', attempts };
}
