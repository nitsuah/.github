"""Line-count hotspots for one repo (deterministic replacement for the eng-loc Phase 0/1 report).

Usage: python loc.py <repo-dir> [--max-lines 650] [--top 15] [--issue-body PATH]
Prints markdown. Always exits 0: hotspots are advice, not a gate.
--issue-body writes the over-limit table to PATH and the verdict to PATH.status: "over", "clean", or "incomplete"
(some file could not be read, so a clean result cannot be trusted and the workflow must leave the issue alone).
"""
import argparse
import os

EXTENSIONS = {
    ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".go", ".rs", ".cs", ".java", ".rb", ".php",
    ".swift", ".kt", ".scala", ".cpp", ".cc", ".c", ".h", ".hpp", ".vue", ".svelte", ".ps1", ".sh",
}
EXCLUDE_DIRS = {
    "node_modules", ".git", "dist", "build", ".next", ".turbo", "coverage", ".pnpm-store", "vendor",
    "target", "bin", "obj", ".gradle", "out", ".claude", ".venv", "venv", ".obsidian", "env",
    "__pycache__", ".repo-health-kit",
}


UNREADABLE = []


def count_lines(path):
    try:
        with open(path, encoding="utf-8", errors="ignore") as f:
            return sum(1 for _ in f)
    except OSError:
        UNREADABLE.append(path)
        return 0


def scan(root):
    """Return [(relative path, lines)] for source files, largest first."""
    out = []
    del UNREADABLE[:]
    for dirpath, dirs, files in os.walk(root):
        dirs[:] = [d for d in dirs if d not in EXCLUDE_DIRS]
        for name in files:
            ext = os.path.splitext(name)[1].lower()
            if ext not in EXTENSIONS or name.endswith(".min.js"):
                continue
            full = os.path.join(dirpath, name)
            out.append((os.path.relpath(full, root).replace(os.sep, "/"), count_lines(full)))
    return sorted(out, key=lambda t: (-t[1], t[0]))


def render(files, max_lines, top):
    total = sum(n for _, n in files)
    over = [(p, n) for p, n in files if n > max_lines]
    lines = ["## LOC hotspots", "",
             f"{len(files)} source files, {total} lines. {len(over)} over {max_lines} lines.", ""]
    if over:
        lines += ["| File | Lines |", "|---|---|"]
        lines += [f"| `{p}` | {n} |" for p, n in over[:top]]
        if len(over) > top:
            lines.append(f"\n...and {len(over) - top} more.")
    else:
        lines.append("No file is over the limit.")
    return "\n".join(lines) + "\n"


def issue_body(files, max_lines, top):
    """Markdown for the standing LoC issue, or None when no file is over the limit."""
    over = [(p, n) for p, n in files if n > max_lines]
    if not over:
        return None
    lines = [f"{len(over)} source file(s) are over {max_lines} lines. Split each by responsibility, "
             "moving whole functions verbatim into a new module and re-exporting, so no caller changes.", "",
             "| File | Lines |", "|---|---|"]
    lines += [f"| `{p}` | {n} |" for p, n in over[:top]]
    if len(over) > top:
        lines.append(f"\n...and {len(over) - top} more.")
    lines += ["", "Refreshed weekly by the repo-health workflow; closed when no file is over the limit."]
    return "\n".join(lines) + "\n"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("repo")
    ap.add_argument("--max-lines", type=int, default=650)
    ap.add_argument("--top", type=int, default=15)
    ap.add_argument("--issue-body")
    args = ap.parse_args()
    files = scan(args.repo)
    print(render(files, args.max_lines, args.top), end="")
    if args.issue_body:
        body = issue_body(files, args.max_lines, args.top)
        if body is not None:
            status = "over"
            with open(args.issue_body, "w", encoding="utf-8") as f:
                f.write(body)
        else:
            status = "incomplete" if UNREADABLE else "clean"
            if os.path.exists(args.issue_body):
                os.remove(args.issue_body)
        with open(args.issue_body + ".status", "w", encoding="utf-8") as f:
            f.write(status + "\n")

if __name__ == "__main__":
    main()
