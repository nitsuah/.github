export const ROUTER_SWITCH_PARK_MARK = '<!-- imp-router-switch-parked -->';
export const ROUTER_SWITCH_COOLDOWN_MS = 30 * 60_000;

/** Human-readable diagnostic plus a machine-readable cooldown deadline. */
export function routerSwitchParkNote({ models = [], at = Date.now(), cooldownMs = ROUTER_SWITCH_COOLDOWN_MS } = {}) {
    const when = new Date(at).toISOString();
    const due = new Date(at + cooldownMs).toISOString();
    return `${ROUTER_SWITCH_PARK_MARK}
Router infrastructure switched models mid-run: ${models.join(' → ') || 'unknown model pair'} at ${when}. This is not a brief failure. The dispatcher will automatically re-queue this issue at ${due} (${Math.round(cooldownMs / 60_000)}-minute cooldown) if no PR has resolved it.
requeue-after: ${due}`;
}

/** Read the latest park marker; a later park resets the cooldown. */
export function routerSwitchRequeueAt(comments = []) {
    const marked = comments.filter((c) => String(c.body || '').includes(ROUTER_SWITCH_PARK_MARK));
    const latest = marked.at(-1)?.body || '';
    const match = latest.match(/^requeue-after:\s*(.+)$/m);
    const at = match ? Date.parse(match[1].trim()) : NaN;
    return Number.isFinite(at) ? at : null;
}

/** Parse the structured completion line emitted after imp.mjs has persisted its metrics. */
export function parseImpResult(output = '') {
    const match = String(output).match(/^imp-result: (\\{.*\\})$/m);
    if (!match) return null;
    try {
        const value = JSON.parse(match[1]);
        return value && typeof value.end === 'string' ? value : null;
    } catch {
        return null;
    }
}
