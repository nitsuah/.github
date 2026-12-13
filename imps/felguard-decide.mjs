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
  if (!text || typeof text !== 'string' || !text.trim()) return { kind: 'invalid', reason: 'empty' };
  const ownerMatch = text.match(/^\s*OWNER[ \t]*:[ \t]*([^\r\n]*)/im); // whole value: close123 or close/park is unknown
  const decideMatch = text.match(/^\s*DECIDE[ \t]*:[ \t]*([^\r\n]*)/im);
  const whyMatch = text.match(/^\s*WHY[ \t]*:[ \t]*([^\r\n]*)/im); // same line only
  const why = whyMatch ? whyMatch[1].trim().slice(0, 300) : '';
  if (!why) return { kind: 'invalid', reason: 'no why' }; // a whitespace-only WHY is no reason
  if (ownerMatch && decideMatch) return { kind: 'invalid', reason: 'ambiguous' };
  if (ownerMatch) {
    const ownerKind = ownerMatch[1].trim().replace(/\.$/, '').toLowerCase();
    if (!OWNER_KINDS.includes(ownerKind)) return { kind: 'invalid', reason: 'unknown value' };
    return { kind: 'owner', ownerKind, why };
  }
  if (decideMatch) {
    const decision = decideMatch[1].trim().replace(/\.$/, '').toLowerCase();
    if (!DECISIONS.includes(decision)) return { kind: 'invalid', reason: 'unknown value' };
    return { kind: 'decide', decision, why };
  }
  return { kind: 'invalid', reason: 'no decision' };
}

// Free text rendered on one line with markup characters neutralized, so it cannot start a second marker or block.
const oneLine = (v) => String(v).replace(/\s+/g, ' ').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function decisionRecord({ ref, decision, why, evidence = '', at }) {
  if (!DECISIONS.includes(decision)) throw new Error('unknown decision');
  if (typeof ref !== 'string' || !ref.trim()) throw new Error('ref required');
  if (typeof at !== 'string' || !at.trim()) throw new Error('at required');
  const undoText = {
    rescope: 'reopen this issue and close the child issue it links',
    park: 'remove the `parked` label',
    close: 'reopen the issue'
  }[decision];
  const lines = [
    // JSON.stringify escapes quotes, backslashes and newlines; < and > are escaped so no payload can close the comment.
    `<!-- felguard-decision ${JSON.stringify({ ref, decision, at }).replace(/</g, '\\u003c').replace(/>/g, '\\u003e')} -->`,
    `**Felguard decided:** ${decision}`,
    `**Why:** ${oneLine(why)}`
  ];
  if (evidence) lines.push(`**Evidence:** ${oneLine(evidence)}`);
  lines.push(
    `**When:** ${oneLine(at)}`,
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
  const keyRegex = /"([a-zA-Z][A-Za-z0-9_]*)":\s*/g;
  let keyMatch;
  while ((keyMatch = keyRegex.exec(text)) !== null) {
    const key = keyMatch[1];
    const end = jsonValueEnd(text, keyRegex.lastIndex);
    if (end < 0) {
      const nl = text.indexOf('\n', keyRegex.lastIndex); // skip the rest of the line so a quoted `"k": v` inside the bad value is not read as a key
      keyRegex.lastIndex = nl < 0 ? text.length : nl;
      if (secretPattern.test(key)) hasSecret = true;
      else asks.push({ type: 'config', key, want: undefined, ok: false });
      continue;
    }
    const wantStr = text.slice(keyRegex.lastIndex, end);
    keyRegex.lastIndex = end;
    let want;
    try {
      // 1e400 parses to Infinity, which JSON.stringify writes as null: fail the ask rather than compare it.
      want = JSON.parse(wantStr, (k, v) => { if (typeof v === 'number' && !Number.isFinite(v)) throw new Error('non-finite'); return v; });
    } catch {
      asks.push({ type: 'config', key, want: undefined, ok: false });
      continue;
    }
    if (secretPattern.test(key) || hasSecretKey(want, secretPattern)) {
      hasSecret = true;
      continue;
    }
    const ok = JSON.stringify(config[key]) === JSON.stringify(want);
    asks.push({ type: 'config', key, want, ok });
  }
  const done = asks.length > 0 && asks.every(a => a.ok) && !hasSecret;
  const evidence = asks
    .filter(a => a.ok)
    .map(a => a.type === 'env' ? `\`${a.key}=${a.want}\`` : `"${a.key}": ${JSON.stringify(a.want)}`)
    .join(', ');
  return { asks, done, evidence };
}

// End index of the complete JSON value starting at i (objects and arrays balanced, strings escaped), or -1.
// -1 too past MAX_DEPTH nesting (hasSecretKey recurses per level) or for a cut-off number such as `1e`.
const MAX_DEPTH = 64;
function jsonValueEnd(text, i) {
  const ch = text[i];
  if (ch === '{' || ch === '[') {
    let depth = 0;
    for (let j = i; j < text.length; j++) {
      const c = text[j];
      if (c === '"') {
        j++;
        while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      } else if (c === '{' || c === '[') {
        if (++depth > MAX_DEPTH) return -1;
      } else if (c === '}' || c === ']') {
        depth--;
        if (depth === 0) return j + 1;
      }
    }
    return -1;
  }
  const m = /^(?:"(?:[^"\\]|\\.)*"|true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?(?![\w+-]|\.\d))/.exec(text.slice(i));
  return m ? i + m[0].length : -1;
}

function hasSecretKey(value, pattern) {
  if (Array.isArray(value)) return value.some((v) => hasSecretKey(v, pattern));
  if (value && typeof value === 'object') {
    return Object.entries(value).some(([k, v]) => pattern.test(k) || hasSecretKey(v, pattern));
  }
  return false;
}
