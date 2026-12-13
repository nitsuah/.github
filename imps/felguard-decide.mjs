export const OWNER_KINDS = ['credential', 'billing', 'destructive', 'message', 'machine'];
export const DECISIONS = ['rescope', 'park', 'close'];

export function judgePrompt({ ref, title, body, comments = [] }) {
  const kinds = [
    'credential — a credential, token or login',
    'billing — a paid or billing action',
    'destructive — a destructive account action',
    'message — a message sent in the owner\'s name',
    'machine — a step on a machine felguard cannot verify'
  ].join('\n');

  const bodyCut = body.length > 4000 ? body.slice(0, 4000) : body;
  const lastComments = comments.slice(-3).map(c => c.length > 600 ? c.slice(0, 600) : c);

  return `Ref: ${ref}
Title: ${title}
Body:
${bodyCut}
${lastComments.length ? '\nComments:\n' + lastComments.join('\n') : ''}
Owner kinds:
${kinds}
Answer with exactly two lines.
Line 1: OWNER: <kind>   (one of the five kinds) or   DECIDE: rescope|park|close
Line 2: WHY: <one sentence>
Also: pick OWNER only when the issue itself needs one of the five kinds; a list of tasks that merely mentions one is not owner-only.`;
}

export function parseJudge(text) {
  if (!text || typeof text !== 'string' || !text.trim()) {
    return { kind: 'invalid', reason: 'empty' };
  }

  const ownerMatch = text.match(/^\s*OWNER\s*:\s*([A-Za-z-]+)/im);
  const decideMatch = text.match(/^\s*DECIDE\s*:\s*([A-Za-z-]+)/im);
  const whyMatch = text.match(/^\s*WHY\s*:\s*(.+)$/im);

  if (!whyMatch) {
    return { kind: 'invalid', reason: 'no why' };
  }

  const why = whyMatch[1].trim().slice(0, 300);

  if (ownerMatch && decideMatch) {
    return { kind: 'invalid', reason: 'ambiguous' };
  }

  if (ownerMatch) {
    const ownerKind = ownerMatch[1].toLowerCase();
    if (!OWNER_KINDS.includes(ownerKind)) {
      return { kind: 'invalid', reason: 'unknown value' };
    }
    return { kind: 'owner', ownerKind, why };
  }

  if (decideMatch) {
    const decision = decideMatch[1].toLowerCase();
    if (!DECISIONS.includes(decision)) {
      return { kind: 'invalid', reason: 'unknown value' };
    }
    return { kind: 'decide', decision, why };
  }

  return { kind: 'invalid', reason: 'no decision' };
}

export function decisionRecord({ ref, decision, why, evidence = '', at }) {
  if (!DECISIONS.includes(decision)) {
    throw new Error('unknown decision');
  }
  if (typeof ref !== 'string' || !ref.trim()) {
    throw new Error('ref required');
  }

  const undoText = {
    rescope: 'reopen this issue and close the child issue it links',
    park: 'remove the `parked` label',
    close: 'reopen the issue'
  }[decision];

  const lines = [
    `<!-- felguard-decision {"ref":"${ref}","decision":"${decision}","at":"${at}"} -->`,
    `**Felguard decided:** ${decision}`,
    `**Why:** ${why}`
  ];

  if (evidence) {
    lines.push(`**Evidence:** ${evidence}`);
  }

  lines.push(
    `**When:** ${at}`,
    `**Undo:** ${undoText}`,
    `Veto within 7 days: reopen the issue, remove \`felguard:decided\` or \`parked\`, or comment \`veto\`.`
  );

  return lines.join('\n');
}

export function verifyMachineItem({ text, env = {}, config = {} }) {
  const asks = [];
  const secretPattern = /SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE|API_?KEY/i;
  let hasSecret = false;

  const envRegex = /`([A-Z][A-Z0-9_]{1,})=([^`]+)`/g;
  let envMatch;
  while ((envMatch = envRegex.exec(text)) !== null) {
    const [, key, want] = envMatch;
    if (secretPattern.test(key)) {
      hasSecret = true;
      continue;
    }
    const ok = String(env[key] ?? '').toLowerCase() === String(want).toLowerCase();
    asks.push({ type: 'env', key, want, ok });
  }

  const configRegex = /"([a-zA-Z][A-Za-z0-9_]*)":\s*(\{[\s\S]*?\}|\[[\s\S]*?\]|"[^"]*"|true|false|null|\d+(?:\.\d+)?)/g;
  let configMatch;
  while ((configMatch = configRegex.exec(text)) !== null) {
    const [, key, wantStr] = configMatch;
    if (secretPattern.test(key)) {
      hasSecret = true;
      continue;
    }
    let want;
    try {
      want = JSON.parse(wantStr.trim());
    } catch {
      continue;
    }
    const ok = JSON.stringify(config[key]) === JSON.stringify(want);
    asks.push({ type: 'config', key, want, ok });
  }

  const done = asks.length > 0 && asks.every(a => a.ok) && !hasSecret;

  const evidenceParts = asks
    .filter(a => a.ok)
    .map(a => a.type === 'env' ? `\`${a.key}=${a.want}\`` : `"${a.key}": ${JSON.stringify(a.want)}`);

  const evidence = evidenceParts.join(', ');

  return { asks, done, evidence };
}
