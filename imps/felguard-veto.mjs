import { suspendedReasons } from './risk-ack-breaker.mjs';

export const VETO_DAYS = 7;
export const SUSPEND = { max: 2, days: 14 };

export function parseDecisionRecord(body) {
  if (!body || typeof body !== 'string') return null;

  const match = body.match(/<!-- felguard-decision (\{[\s\S]*?\}) -->/);
  if (!match) return null;

  let parsed;
  try {
    parsed = JSON.parse(match[1]);
  } catch {
    return null;
  }

  const { ref, decision, at } = parsed;
  if (!DECISIONS.includes(decision)) return null;

  return { ref, decision, at };
}

const DECISIONS = ['rescope', 'park', 'close'];

export function detectVeto({ record, issue, now, owner }) {
  if (!record || !record.at) return { vetoed: false };

  const recordTime = Date.parse(record.at);
  if (isNaN(recordTime)) return { vetoed: false };

  if (recordTime > now || now - recordTime > VETO_DAYS * 24 * 60 * 60 * 1000) {
    return { vetoed: false };
  }

  const ownerLower = String(owner).toLowerCase();

  // Check for veto comment by owner after record.at
  if (issue.comments && Array.isArray(issue.comments)) {
    for (const comment of issue.comments) {
      if (!comment || !comment.body || !comment.author || !comment.createdAt) continue;
      const commentTime = Date.parse(comment.createdAt);
      if (isNaN(commentTime)) continue;
      if (commentTime <= recordTime || commentTime > now) continue;
      if (String(comment.author).toLowerCase() !== ownerLower) continue;
      if (/^\s*veto\b/i.test(comment.body)) {
        return { vetoed: true, how: 'comment', at: comment.createdAt };
      }
    }
  }

  // Check for reopened issue (for close/rescope decisions)
  if ((record.decision === 'close' || record.decision === 'rescope') && issue.state === 'OPEN') {
    return { vetoed: true, how: 'reopened', at: new Date(now).toISOString() };
  }

  // Check for label removal
  const labels = issue.labels || [];
  if (!labels.includes('felguard:decided')) {
    return { vetoed: true, how: 'label-removed', at: new Date(now).toISOString() };
  }
  if (record.decision === 'park' && !labels.includes('parked')) {
    return { vetoed: true, how: 'label-removed', at: new Date(now).toISOString() };
  }

  return { vetoed: false };
}

export function pendingDecisions(log, now) {
  if (!log || !Array.isArray(log)) return [];

  const decisions = log
    .filter(row => row.event === 'decision')
    .filter(row => {
      const time = Date.parse(row.at);
      return !isNaN(time) && time <= now && now - time <= VETO_DAYS * 24 * 60 * 60 * 1000;
    });

  // Keep only newest decision per ref
  const byRef = new Map();
  for (const d of decisions) {
    const existing = byRef.get(d.ref);
    const existingTime = existing ? Date.parse(existing.at) : -1;
    const thisTime = Date.parse(d.at);
    if (!existing || thisTime > existingTime) {
      byRef.set(d.ref, d);
    }
  }

  // Filter out those with a veto after the decision
  const vetoes = new Set(
    log
      .filter(row => row.event === 'veto')
      .map(row => `${row.ref}|${row.decision}|${row.at}`)
  );

  const result = [];
  for (const d of byRef.values()) {
    const hasVeto = log.some(v => v.event === 'veto' && v.ref === d.ref && v.decision === d.decision && Date.parse(v.at) >= Date.parse(d.at) && Date.parse(v.at) <= now);
    if (!hasVeto) {
      result.push(d);
    }
  }

  return result.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

export function suspendedKinds(log, now) {
  if (!log || !Array.isArray(log)) return [];

  const losses = log
    .filter(row => row.event === 'veto' && row.source !== 'verifier')
    .map(row => ({
      reasons: [row.decision],
      at: row.at,
      type: 'veto'
    }));

  return suspendedReasons(losses, now, SUSPEND);
}

export function mayDecide(decision, suspended) {
  if (!suspended || !Array.isArray(suspended)) return true;
  return !suspended.includes(decision);
}
