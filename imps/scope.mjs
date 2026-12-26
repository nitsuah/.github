// The `allow:` list a run was accepted with (.github#829). `run` records it on the ledger row; the gate and the
// fix round use that record instead of whatever the brief file says now, and worktree cleanup refuses anything
// else. The kit can update or roll back between `run` and `gate`, and dispatch rewrites brief files.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** Bump when the record's shape or `normalizeAllow` changes: a record from another version is not acted on. */
export const SCOPE_VERSION = 1;

/** An `allow:` value as git-style path prefixes: split on commas, forward slashes, no leading `./`. */
export function normalizeAllow(allow) {
    return String(allow || '').split(',').map((s) => s.trim().replaceAll('\\', '/'))
        // A bare `./` stays as written: an emptied entry would leave no scope at all.
        .map((s) => s.replace(/^(\.\/)+/, '') || s)
        .filter(Boolean);
}

const briefDigest = (path) => createHash('sha1').update(readFileSync(path, 'utf8').replaceAll('\r\n', '\n')).digest('hex');

export function acceptScope(allow, briefPath) {
    return { version: SCOPE_VERSION, briefHash: briefDigest(briefPath), paths: normalizeAllow(allow) };
}

function shapeProblem(scope) {
    if (!scope) return 'no accepted scope is recorded for this run (it started on a kit that did not record one)';
    if (scope.version !== SCOPE_VERSION) return `the recorded scope has contract version ${scope.version}; this kit reads ${SCOPE_VERSION}`;
    if (!scope.briefHash || !Array.isArray(scope.paths) || !scope.paths.every((p) => typeof p === 'string' && p))
        return 'the recorded scope is malformed';
    return null;
}

/** Why the recorded scope cannot be used with this brief, or null. `allow` is this kit's reading of the brief. */
export function scopeProblem(recorded, allow, briefPath) {
    const bad = shapeProblem(recorded);
    if (bad) return bad;
    if (recorded.briefHash !== briefDigest(briefPath)) return 'the brief file changed after the run started';
    if (JSON.stringify(recorded.paths) !== JSON.stringify(normalizeAllow(allow)))
        return 'this kit reads a different allow list from the brief than the one recorded at launch';
    return null;
}

/** Throws unless `scope` is a usable record; called before anything is deleted or restored. */
export function scopePaths(scope) {
    const bad = shapeProblem(scope);
    if (bad) throw new Error(`cleanup refused: ${bad}`);
    return scope.paths;
}

// `node imps/scope.mjs --backfill [--dry-run]`. Not awaited: scope-backfill.mjs imports this module.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const args = process.argv.slice(2);
    if (args[0] !== '--backfill' || args.slice(1).some((a) => a !== '--dry-run')) {
        console.error('usage: node imps/scope.mjs --backfill [--dry-run]');
        process.exitCode = 2;
    } else import('./scope-backfill.mjs').then(({ backfill }) => backfill({ dryRun: args.includes('--dry-run') }));
}
