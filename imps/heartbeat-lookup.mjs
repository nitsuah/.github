// Find this machine's open heartbeat issue. Lists open `imp`-labelled issues
// and matches the exact title; it does not use `gh --search`, whose index lags
// and can still return an issue that was just closed.
export function findHeartbeatIssue(gh, repo, title) {
    const res = gh(['issue', 'list', '-R', repo, '--state', 'open', '--label', 'imp', '--json', 'number,title,state', '--limit', '200']);
    if (res.status !== 0) return null;
    try {
        return JSON.parse(res.stdout || '[]').find((i) => i.title === title && i.state === 'OPEN') || null;
    } catch {
        return null;
    }
}
