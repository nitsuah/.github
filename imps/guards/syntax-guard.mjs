#!/usr/bin/env node
// PostToolUse hook for the worker's Edit and Write tools. Of the 27 imp runs that ended red on 2026-12-26, at least 12 had
// broken syntax or a bad import, and the imp only learned it from a slow test run. This says so right after the edit.
// It parses and never runs: `node --check` / `ast.parse` on a temp copy, and imports and calls are only read. A problem that HEAD's
// version of the file already had is not reported, and anything unexpected or unclear is silent. Kill switch: IMPS_SYNTAX_GUARD=0.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { importProblems, uncalledProblems } from './import-check.mjs';

// A child's cwd is never the worktree: Windows looks there for `git` and `python` first.
const run = (cmd, args, options) => spawnSync(cmd, args, { cwd: tmpdir(), encoding: 'utf8', windowsHide: true, timeout: 5000, ...options });
const git = (dir, ...args) => run('git', ['-C', dir, ...args]);
// Outside the repo or ignored (build output, local config), a missing file may well appear later.
const ignored = (dir, spec) => git(dir, 'check-ignore', '-q', '--', spec).status !== 1;
const kind = (path) => { try { return statSync(path).isDirectory() ? 'dir' : 'file'; } catch { return ''; } };

/** The working tree, and the same questions asked of HEAD. */
const TREE = { kind, read: (path) => { try { return readFileSync(path, 'utf8'); } catch { return null; } } };
const atHead = (dir) => {
    const spec = (path) => `HEAD:./${relative(dir, path).replaceAll('\\', '/')}`;
    return {
        kind: (path) => ({ blob: 'file', tree: 'dir' })[git(dir, 'cat-file', '-t', spec(path)).stdout?.trim()] || '',
        read: (path) => { const r = git(dir, 'show', spec(path)); return r.status === 0 ? r.stdout : null; },
    };
};

/** Parse a temp copy of `src` without running it: null when it parses or cannot be judged. */
function parseError(src, ext, command, args) {
    const dir = mkdtempSync(join(tmpdir(), 'syntax-guard-'));
    try {
        const copy = join(dir, `check${ext}`);
        writeFileSync(copy, src);
        const r = run(command, [...args, copy], { env: { ...process.env, NODE_OPTIONS: '' } });
        const message = r.stderr?.match(/^(?:SyntaxError|IndentationError|TabError): (.*)$/m)?.[1]?.trim();
        return r.status && message ? { line: Number(r.stderr.match(/(?:check\.[a-z]+:|line )(\d+)/)?.[1]) || 1, message } : null;
    } finally { rmSync(dir, { recursive: true, force: true }); }
}

function moduleType(file) {
    for (let dir = dirname(file); ; dir = dirname(dir)) {
        const text = TREE.read(join(dir, 'package.json'));
        if (text !== null) { try { return JSON.parse(text).type; } catch { return undefined; } }
        if (dirname(dir) === dir) return undefined;
    }
}

const PY_PARSE = 'import ast,sys,traceback\ntry: ast.parse(open(sys.argv[1],"rb").read())\nexcept SyntaxError as e: sys.stderr.write("line %s\\n%s: %s\\n" % (e.lineno, type(e).__name__, e.msg)); sys.exit(1)';
const JSON_WITH_COMMENTS = /(^|\/)(\.vscode|\.devcontainer)\/|(^|\/)([tj]sconfig[^/]*|devcontainer|\.eslintrc|api-extractor|turbo|wrangler)\.json$/;

/** The syntax error in `src` as the file `file`, or null. */
function syntaxError(file, src) {
    const ext = extname(file);
    if (ext === '.json') {
        if (JSON_WITH_COMMENTS.test(file.replaceAll('\\', '/'))) return null;
        const text = src.replace(/^\uFEFF/, '');
        try { JSON.parse(text); return null; } catch (e) {
            const at = e.message.match(/position (\d+)/)?.[1];
            return { line: text.slice(0, at === undefined ? text.trimEnd().length : Number(at)).split('\n').length, message: e.message.split('\n')[0] };
        }
    }
    if (ext === '.py') {
        const bad = parseError(src, ext, process.platform === 'win32' ? 'python' : 'python3', ['-I', '-c', PY_PARSE]);
        return bad && !/f-string/.test(bad.message) ? bad : null; // newer Pythons allow more in f-strings than the host's may
    }
    if (!['.js', '.mjs', '.cjs'].includes(ext)) return null;
    const check = (goal) => parseError(src, goal, process.execPath, ['--check']);
    let bad;
    if (ext === '.mjs' || (ext === '.js' && moduleType(file) === 'module')) bad = check('.mjs');
    else if (ext === '.cjs') bad = check('.cjs');
    else { // a bundler may take either kind of .js, so it is broken only when it is neither
        const script = check('.cjs');
        const esm = script && check('.mjs');
        bad = esm && (/^\s*(import|export)\b/m.test(src) ? esm : script);
    }
    return bad && bad.message !== "Unexpected token '<'" ? bad : null; // JSX
}

/** Every problem in one file of the repo at `root`, with no HEAD comparison. */
export function checkFile(file, root, io = TREE) {
    const src = io.read(file);
    if (src === null || src.length > 1_000_000 || /[\\/]node_modules[\\/]/.test(file)) return [];
    const bad = syntaxError(file, src);
    if (bad) return [{ ...bad, key: 'syntax', message: `syntax error: ${bad.message}` }];
    return /\.([mc]?[jt]s|[jt]sx)$/.test(file) ? [...importProblems(file, src, { root, io, ignored }), ...uncalledProblems(file, src)] : [];
}

/** What to tell the model after an Edit or Write, or '' for nothing. */
export function syntaxVerdict(input = {}) {
    if (!['Edit', 'Write'].includes(input.tool_name) || !input.tool_input?.file_path) return '';
    const file = realpathSync.native(resolve(input.cwd || '.', input.tool_input.file_path));
    const top = git(dirname(file), 'rev-parse', '--show-toplevel');
    if (top.status !== 0) return '';
    const root = realpathSync.native(top.stdout.trim());
    let found = checkFile(file, root);
    if (!found.length) return '';
    const head = atHead(dirname(file));
    if (head.read(file) !== null) {
        const old = new Set(checkFile(file, root, head).map((p) => p.key));
        found = found.filter((p) => !old.has(p.key));
    }
    if (!found.length) return '';
    const name = relative(root, file).replaceAll('\\', '/') || basename(file);
    return `The edit was saved, but ${name} now has a problem:\n${found.slice(0, 5).map((p) => `  ${name}:${p.line}: ${p.message}`).join('\n')}\n`
        + 'If you are in the middle of a multi-step change, finish it. Either way, fix this before you run tests.';
}

/** The PostToolUse entry for `claude -p --settings`, or null when the guard is off. */
export function syntaxGuardHook(env = process.env, script = fileURLToPath(import.meta.url)) {
    if (env.IMPS_SYNTAX_GUARD === '0') return null;
    return { matcher: 'Edit|Write', hooks: [{ type: 'command', command: `node "${script.replaceAll('\\', '/')}"`, timeout: 15 }] };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
    let reason = '';
    try { reason = syntaxVerdict(JSON.parse(readFileSync(0, 'utf8'))); } catch { /* say nothing */ }
    if (reason) console.log(JSON.stringify({ decision: 'block', reason }));
}
