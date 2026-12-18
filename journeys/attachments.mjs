// The report and its artifact come from the job that ran repo code, so every
// attachment path in them is untrusted. Only a real image that sits inside the
// downloaded artifact, or inside the report job's own clean checkout (where
// Playwright's "expected" snapshot lives), may be published.
import { lstatSync, realpathSync, openSync, readSync, closeSync } from 'node:fs';
import { resolve, sep, extname, basename } from 'node:path';

const MAX_BYTES = 5 * 1024 * 1024;
const BLOCKED = new Set(['..', '.git', '.journeys-kit', '.journeys-artifact']);
const MAGIC = {
    '.png': (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
    '.jpg': (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
    '.jpeg': (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
    '.webp': (b) => b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP',
};

function head(file) {
    const buf = Buffer.alloc(12);
    const fd = openSync(file, 'r');
    try {
        readSync(fd, buf, 0, 12, 0);
    } finally {
        closeSync(fd);
    }
    return buf;
}

// Where the test job's `path` is on this machine, or null if it may not be read.
// workspace: the test job's workspace directory (container paths differ).
export function resolveImage(path, { workspace = '', artifact = '', checkout = '.' } = {}) {
    let rel = String(path).replace(/\\/g, '/');
    if (rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) {
        const root = [workspace, resolve(checkout)]
            .filter(Boolean)
            .map((r) => r.replace(/\\/g, '/').replace(/\/+$/, '') + '/')
            .find((r) => rel.startsWith(r));
        if (!root) return null;
        rel = rel.slice(root.length);
    }
    const magic = MAGIC[extname(rel).toLowerCase()];
    if (!magic || rel.split('/').some((s) => BLOCKED.has(s))) return null;
    for (const base of [artifact, checkout].filter(Boolean)) {
        try {
            const full = resolve(base, rel);
            const st = lstatSync(full); // a symlink is not a file here
            if (!st.isFile() || st.size > MAX_BYTES) continue;
            // A symlinked parent directory must not lead outside the base.
            if (!realpathSync(full).startsWith(realpathSync(base) + sep)) continue;
            if (magic(head(full))) return full;
        } catch {
            // not in this base
        }
    }
    return null;
}

// Safe as a branch path segment, a raw URL and an HTML attribute.
export const safeName = (path) => basename(String(path)).replace(/[^A-Za-z0-9._-]/g, '-');
