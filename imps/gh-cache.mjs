import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync, renameSync, readFileSync, unlinkSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

export const CACHE_TTL_MS = 600_000;

export function cacheKey(args) {
  return createHash('sha1').update(JSON.stringify(args)).digest('hex').slice(0, 16);
}

export function isReadOnlyCall(args) {
  if (!args.length) return false;
  const [cmd, sub, ...rest] = args;
  if (cmd === 'search') return true;
  if (cmd === 'repo' && (sub === 'list' || sub === 'view')) return true;
  if ((cmd === 'issue' || cmd === 'pr') && ['view', 'list', 'diff', 'checks', 'status'].includes(sub)) return true;
  if (cmd === 'label' && sub === 'list') return true;
  if (cmd === 'api') {
    // Separate (--method DELETE), equals (--method=DELETE) and attached short (-XDELETE, -ftitle=x) forms all write.
    const hasWriteFlag = [sub, ...rest].some((a) => typeof a === 'string' && (/^--(?:method|field|raw-field|input)(?:=|$)/.test(a) || /^-[XfF]/.test(a)));
    return !hasWriteFlag;
  }
  return false;
}

export function isStableLookup(args) {
  if (!args.length) return false;
  const [cmd, sub, ...rest] = args;
  if (cmd === 'repo' && sub === 'list') return true;
  // Queue and claim searches change every cycle: never treat them as stable, whatever else they filter on.
  if (rest.some((a) => /imp:(?:ready|working)/.test(String(a)))) return false;
  if (cmd === 'search' && sub === 'issues' && rest.includes('imp-brief')) return true;
  return false;
}

export function ghCache({ dir, ttlMs = CACHE_TTL_MS, now = Date.now }) {
  function fileFor(args) {
    return join(dir, `${cacheKey(args)}.json`);
  }
  function get(args) {
    try {
      const path = fileFor(args);
      const { at, out } = JSON.parse(readFileSync(path, 'utf8'));
      if (now() - at < ttlMs) return out;
    } catch {}
    return null;
  }
  function put(args, text) {
    // A private temp file per write (created exclusively), so concurrent writers never share one before the rename.
    const tmp = join(dir, `.${cacheKey(args)}.${randomUUID()}.tmp`);
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(tmp, JSON.stringify({ at: now(), out: text }), { encoding: 'utf8', flag: 'wx' });
      renameSync(tmp, fileFor(args));
    } catch {
      try { unlinkSync(tmp); } catch {}
    }
  }
  // Bumped by every clear: a read that started before a clear must not store its pre-write result.
  let gen = 0;
  function generation() {
    return gen;
  }
  function clear() {
    gen++;
    try {
      for (const f of readdirSync(dir)) {
        if (f.endsWith('.json')) unlinkSync(join(dir, f));
      }
    } catch {}
  }
  return { get, put, clear, generation };
}

export function withCache(run, { cache, match = isStableLookup, shape = 'string' }) {
  return async function (args) {
    if (match(args)) {
      const hit = cache.get(args);
      if (hit !== null) {
        return shape === 'result' ? { code: 0, out: hit } : hit;
      }
      try {
        const g = cache.generation?.();
        const res = await run(args);
        if (cache.generation?.() !== g) return res;
        if (shape === 'result') {
          if (res.code === 0) cache.put(args, res.out);
        } else {
          cache.put(args, res);
        }
        return res;
      } catch (e) {
        throw e;
      }
    }
    // Any call that may write clears the cache once it finishes, even when it throws (#690).
    try {
      return await run(args);
    } finally {
      if (!isReadOnlyCall(args)) cache.clear();
    }
  };
}

/** withCache for a synchronous runner returning { code, out }. An async wrapper hands a sync caller a promise, which parses as "no results". */
export function withCacheSync(run, { cache, match = isStableLookup }) {
  return function (args) {
    if (match(args)) {
      const hit = cache.get(args);
      if (hit !== null) return { code: 0, out: hit };
      const res = run(args);
      if (res.code === 0) cache.put(args, res.out);
      return res;
    }
    try {
      return run(args);
    } finally {
      if (!isReadOnlyCall(args)) cache.clear();
    }
  };
}

export async function cachedJson(cache, args, getJson) {
  const hit = cache.get(args);
  if (hit !== null) return JSON.parse(hit);
  try {
    const g = cache.generation?.();
    const value = await getJson(args);
    if (cache.generation?.() === g) cache.put(args, JSON.stringify(value));
    return value;
  } catch (e) {
    throw e;
  }
}
