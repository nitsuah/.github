/**
 * Circuit breaker for agent-given risk-ack.
 * When the owner undoes an agent's ack, that kind of ack is paused.
 */

function parseISO(dateString) {
  const d = new Date(dateString);
  return isNaN(d.getTime()) ? null : d.getTime();
}

export function ackLoss({ ack, event, owner }) {
  if (!ack || !event || !owner) {
    return null;
  }

  const ackTime = parseISO(ack.at);
  const eventTime = parseISO(event.at);

  if (ackTime === null || eventTime === null) {
    return null;
  }

  if (!ack.reasons || ack.reasons.length === 0) {
    return null;
  }

  const isReverted = event.type === 'reverted';
  const isAckRemoved = event.type === 'ack-removed';

  if (!isReverted && !isAckRemoved) {
    return null;
  }

  // Event time must not be before ack time
  if (eventTime < ackTime) {
    return null;
  }

  // Event must be within 14 days of ack
  const FOURTEEN_DAYS_MS = 14 * 24 * 60 * 60 * 1000;
  if (eventTime - ackTime > FOURTEEN_DAYS_MS) {
    return null;
  }

  if (isAckRemoved) {
    // For ack-removed, actor must equal owner (case-insensitive)
    if (event.actor?.toLowerCase() !== owner.toLowerCase()) {
      return null;
    }
  }

  return {
    reasons: ack.reasons,
    at: event.at,
    type: event.type
  };
}

export function suspendedReasons(losses, now, { max = 2, days = 30 } = {}) {
  if (!losses || losses.length === 0) {
    return [];
  }

  const cutoff = now - days * 24 * 60 * 60 * 1000;
  const counts = new Map();

  for (const loss of losses) {
    if (!loss || !loss.reasons || loss.reasons.length === 0) {
      continue;
    }

    const lossTime = parseISO(loss.at);
    if (lossTime === null || lossTime < cutoff || lossTime > now) {
      continue;
    }

    for (const reason of new Set(loss.reasons)) {
      counts.set(reason, (counts.get(reason) || 0) + 1);
    }
  }

  const suspended = [];
  for (const [reason, count] of counts) {
    if (count >= max) {
      suspended.push(reason);
    }
  }

  return suspended.sort();
}

export function mayAck({ reasons, suspended }) {
  if (!reasons || reasons.length === 0) {
    return { ok: true, blocked: [] };
  }

  const suspendedSet = new Set(suspended || []);
  const blocked = reasons.filter(r => suspendedSet.has(r));

  return {
    ok: blocked.length === 0,
    blocked
  };
}
