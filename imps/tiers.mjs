#!/usr/bin/env node
// Tier-aware priority for imps dispatch, swarm queue and bugbot.
// Loads from vigil's API/DB, caches to ~/.imps/tiers.json for 24h, falls back to checked-in imps/tiers.default.json.
// Unknown repos default to T3. .github is T1.
// Usage: node imps/tiers.mjs --order <repo...> for swarm queue CLI.

import { readFileSync, writeFileSync, existsSync, mkdirSync, statSync, renameSync } from "node:fs"; 
import { homedir, hostname } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

const HERE = dirname(fileURLToPath(import.meta.url));
const HOME = process.env.IMPS_HOME || join(homedir(), '.imps');
const CACHE_FILE = join(HOME, 'tiers.json');
const DEFAULT_FILE = join(HERE, 'tiers.default.json');
const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

const TIER_ORDER = { T1: 1, T2: 2, T3: 3, T4: 4 };

/** Load tiers from vigil, cache, or default. Returns { tiers: { repo: tierNum }, source: 'vigil' | 'cache' | 'default' }. */
export async function loadTiers() {
  // 1. Try vigil's API/DB (if reachable)
  const vigilTiers = await fetchFromVigil();
  if (vigilTiers) {
    await writeCache(vigilTiers, 'vigil');
    return { tiers: vigilTiers, source: 'vigil' };
  }

  // 2. Try cache (if < 24h old)
  const cached = readCache();
  if (cached) {
    return { tiers: cached.tiers, source: 'cache' };
  }

  // 3. Fallback to checked-in default
  const defaultTiers = readDefault();
  await writeCache(defaultTiers, 'default');
  return { tiers: defaultTiers, source: 'default' };
}

/** Fetch tiers from vigil's API. Returns { repo: tierNum } or null on failure. */
async function fetchFromVigil() {
  // Try vigil's gh API first (assuming vigil exposes a tiers endpoint or we query its DB via gh)
  // If vigil is not reachable or has no endpoint, return null to fall back.
  try {
    // Option A: vigil has a gh API endpoint for tiers
    // const r = spawnSync('gh', ['api', 'repos/nitsuah/vigil/contents/tiers.json'], { encoding: 'utf8', windowsHide: true });
    // if (r.status === 0 && r.stdout) { ... }

    // Option B: vigil has a CLI or endpoint we can call
    // For now, return null to use cache/default. Implement when vigil exposes tiers.
    return null;
  } catch {
    return null;
  }
}

/** Read cache if it exists and is < 24h old. Returns { tiers, savedAt } or null. */
function readCache() {
  try {
    const st = statSync(CACHE_FILE);
    if (Date.now() - st.mtimeMs > CACHE_TTL_MS) return null;
    const data = JSON.parse(readFileSync(CACHE_FILE, 'utf8'));
    if (!data?.tiers) return null;
    return data;
  } catch {
    return null;
  }
}

/** Write cache atomically. */
function writeCache(tiers, source) {
  try {
    mkdirSync(HOME, { recursive: true });
    const tmp = CACHE_FILE + ".tmp";
    writeFileSync(tmp, JSON.stringify({ tiers, source, savedAt: new Date().toISOString() }, null, 2));
    // Atomic rename - use sync to avoid async issues in tests
    renameSync(tmp, CACHE_FILE);
  } catch {
    // Non-fatal: cache write failure just means next run re-fetches
  }
}

/** Read checked-in default tiers. Returns { repo: tierNum }. */
function readDefault() {
  try {
    const data = JSON.parse(readFileSync(DEFAULT_FILE, 'utf8'));
    const tiers = {};
    for (const [tierName, repos] of Object.entries(data)) {
      const tierNum = TIER_ORDER[tierName] ?? 3;
      for (const repo of repos) {
        tiers[repo.toLowerCase()] = tierNum;
      }
    }
    // .github is always T1
    tiers['.github'] = 1;
    tiers['nitsuah/.github'] = 1;
    return tiers;
  } catch {
    // Ultimate fallback: minimal T1 for .github
    return { '.github': 1, 'nitsuah/.github': 1 };
  }
}

/** Get tier number for a repo (case-insensitive). Unknown repos default to T3 (3). */
export function getTier(repo, tiers) {
  const key = String(repo).toLowerCase();
  return tiers[key] ?? 3;
}

/** Order repos by tier (T1 first), then by age (oldest first). */
export function orderByTier(repos, tiers, ages = {}) {
  return [...repos].sort((a, b) => {
    const ta = getTier(a, tiers);
    const tb = getTier(b, tiers);
    if (ta !== tb) return ta - tb;
    // Same tier: older (larger age) first
    const ageA = ages[a] ?? 0;
    const ageB = ages[b] ?? 0;
    return ageB - ageA;
  });
}

/** CLI: node imps/tiers.mjs --order <repo...> */
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const orderIdx = args.indexOf('--order');
  if (orderIdx >= 0 && orderIdx + 1 < args.length) {
    const repos = args.slice(orderIdx + 1);
    loadTiers().then(({ tiers }) => {
      const ordered = orderByTier(repos, tiers);
      console.log(JSON.stringify(ordered));
    }).catch((e) => {
      console.error(e);
      process.exit(1);
    });
  } else {
    // Default: print all tiers
    loadTiers().then(({ tiers, source }) => {
      console.log(JSON.stringify({ tiers, source }, null, 2));
    }).catch((e) => {
      console.error(e);
      process.exit(1);
    });
  }
}