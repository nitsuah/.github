import { judgePrompt, parseJudge, decisionRecord, verifyMachineItem, OWNER_KINDS, DECISIONS } from './felguard-decide.mjs';
import { mayDecide, suspendedKinds } from './felguard-veto.mjs';
import { readFileSync } from 'node:fs';

const readJsonl = (file) => { try { return readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return []; } };

export function enabled(config, env) {
  if (config.felguardDecide === false) return false;
  if (env.IMPS_FELGUARD_DECIDE === '0') return false;
  return true;
}

export async function decideItem({ ev, ref, slug, number, why, config, env, gh, judge, suspended, now, dry, home }) {
  if (!enabled(config, env)) {
    return { outcome: 'off' };
  }

  // Hard guard: owner kinds always go owner (except machine verifier can handle)
  const hardGuardKinds = ['billing', 'destructive', 'credential'];
  if (hardGuardKinds.includes(why)) {
    return { outcome: 'owner', ownerKind: why };
  }

  // Verifier check (handles 'machine' kind)
  const text = [ev.title, ev.body, ...ev.comments.slice(-3)].join('\n');
  const verification = verifyMachineItem({ text, env, config });
  if (verification.done) {
    // Create felguard:decided label
    const labelArgs = ['label', String(number), '-R', slug, '--add-label', 'felguard:decided'];
    if (!dry) {
      const r = await gh(labelArgs);
      if (r.code !== 0) return { outcome: 'skipped', reason: 'gh error' };
    }
    // Post decision record
    const record = decisionRecord({
      ref,
      decision: 'close',
      why: 'the step asks is already done on the machine',
      evidence: verification.evidence,
      at: new Date(now).toISOString()
    });
    if (!dry) {
      const r = await gh(['issue', 'comment', String(number), '-R', slug, '--body', record]);
      if (r.code !== 0) return { outcome: 'skipped', reason: 'gh error' };
    }
    return { outcome: 'closed', reason: verification.evidence };
  }

  // Ask the judge (model) to decide
  const prompt = judgePrompt({ ref, title: ev.title, body: ev.body, comments: ev.comments });
  let result;
  try {
    result = await judge(prompt);
  } catch (e) {
    return { outcome: 'skipped', reason: 'judge error' };
  }
  const parsed = parseJudge(result);

  if (parsed.kind === 'invalid') {
    return { outcome: 'skipped', reason: parsed.reason };
  }

  if (parsed.kind === 'owner') {
    return { outcome: 'owner', ownerKind: parsed.ownerKind, why: parsed.why };
  }

  // parsed.kind === 'decide'
  if (parsed.decision === 'rescope') {
    return { outcome: 'skipped', reason: 'rescope-deferred' };
  }

  if (!mayDecide(parsed.decision, suspended)) {
    return { outcome: 'suspended', decision: parsed.decision };
  }

  // Apply decision
  const decision = parsed.decision;

  if (decision === 'park') {
    const labelArgs = ['label', String(number), '-R', slug, '--add-label', 'parked', '--add-label', 'felguard:decided'];
    if (!dry) {
      const r = await gh(labelArgs);
      if (r.code !== 0) return { outcome: 'skipped', reason: 'gh error' };
    }
    const record = decisionRecord({
      ref,
      decision: 'park',
      why: parsed.why,
      evidence: '',
      at: new Date(now).toISOString()
    });
    if (!dry) {
      const r = await gh(['issue', 'comment', String(number), '-R', slug, '--body', record]);
      if (r.code !== 0) return { outcome: 'skipped', reason: 'gh error' };
    }
    return { outcome: 'parked', why: parsed.why };
  } else if (decision === 'close') {
    const labelArgs = ['label', String(number), '-R', slug, '--add-label', 'felguard:decided'];
    if (!dry) {
      const r = await gh(labelArgs);
      if (r.code !== 0) return { outcome: 'skipped', reason: 'gh error' };
    }
    const record = decisionRecord({
      ref,
      decision: 'close',
      why: parsed.why,
      evidence: '',
      at: new Date(now).toISOString()
    });
    if (!dry) {
      const r = await gh(['issue', 'comment', String(number), '-R', slug, '--body', record]);
      if (r.code !== 0) return { outcome: 'skipped', reason: 'gh error' };
    }
    // Close the issue
    if (!dry) {
      const r = await gh(['issue', 'close', String(number), '-R', slug]);
      if (r.code !== 0) return { outcome: 'skipped', reason: 'gh error' };
    }
    return { outcome: 'closed', why: parsed.why };
  }

  return { outcome: 'skipped', reason: 'unknown decision' };
}

export async function runDecideCycle({ gh, home, config = {}, now = Date.now(), dry = false, log = () => {}, judge = null }) {
  if (!enabled(config, process.env)) {
    return { processed: 0, closed: 0, parked: 0, owner: 0, errors: [] };
  }

  const { readJsonl: _readJsonl } = await import('./felguard.mjs');
  const logFile = join(home, 'felguard.jsonl');
  const history = readJsonl(logFile);

  // Get suspended kinds from vetoes
  const suspended = suspendedKinds(history, now);

  // Find items with felguard:needs-austin or felguard:triaged that are still open
  const kitRepo = config.kitRepo || 'nitsuah/.github';
  const kitOwner = kitRepo.split('/')[0];

  // Search for items with felguard labels
  const searchLabels = ['felguard:needs-austin', 'felguard:triaged'];
  const items = new Map();

  for (const label of searchLabels) {
    const r = gh(['search', 'issues', '--repo', kitRepo, '--state', 'open', '--label', label, '--limit', '100', '--json', 'number,title,body,labels,comments,updatedAt']);
    if (r.code) continue;
    const j = JSON.parse(r.out || '[]');
    for (const hit of j) {
      const ref = `${kitRepo}#${hit.number}`;
      items.set(ref, { ref, number: hit.number, repo: kitRepo, title: hit.title, body: hit.body, labels: hit.labels.map(l => l.name), comments: hit.comments || [], updatedAt: hit.updatedAt });
    }
  }

  let processed = 0;
  let closed = 0;
  let parked = 0;
  let owner = 0;
  const errors = [];
  const decided = [];

  for (const item of items.values()) {
    processed++;
    const { number, repo, title, body, labels, comments, updatedAt } = item;
    const slug = repo;
    const ref = `${repo}#${number}`;

    const ev = { kind: 'issue', repo, number, title, body, labels, comments: comments.map(c => c.body || ''), mergeState: null, checks: { failed: 0 } };

    // Check if we already have a decision for this
    const existingDecision = history.find(e => e.event === 'decision' && e.ref === ref && Date.parse(e.at) > now - VETO_DAYS * 24 * 60 * 60 * 1000);
    if (existingDecision) continue;

    try {
      const result = await decideItem({
        ev, ref, slug, number, why: 'needs-austin', config, env: process.env, gh, judge,
        suspended, now, dry, home
      });

      if (result.outcome === 'closed') {
        closed++;
        log({ event: 'decision', ref, decision: 'close', why: result.why, at: new Date(now).toISOString(), source: 'verifier' });
        decided.push({ ref, outcome: 'closed', why: result.why });
      } else if (result.outcome === 'parked') {
        parked++;
        log({ event: 'decision', ref, decision: 'park', why: result.why, at: new Date(now).toISOString() });
        decided.push({ ref, outcome: 'parked', why: result.why });
      } else if (result.outcome === 'owner') {
        owner++;
        log({ event: 'decision', ref, decision: 'owner', ownerKind: result.ownerKind, why: result.why, at: new Date(now).toISOString() });
      } else if (result.outcome !== 'off' && result.outcome !== 'skipped' && result.outcome !== 'suspended') {
        errors.push({ ref, outcome: result.outcome, reason: result.reason });
      }
    } catch (e) {
      errors.push({ ref, error: String(e) });
    }
  }

  return { processed, closed, parked, owner, errors, decided };
}

const { join } = await import('node:path');
const { VETO_DAYS } = await import('./felguard-veto.mjs');