# Shared visual-docs

One reusable workflow, one comparison script and one patch validator replace the per-repo copies of
`scripts/visual-diff.mjs`, `visual-docs.yml` and `VISUAL_DIFF_POLICY.md`.

- `.github/workflows/visual-docs.yml`: the reusable workflow (`on: workflow_call`).
- `visual-diff.mjs`: before/after comparison. Writes `report.json` and an HTML gallery.
- `validate-patch.mjs`: trusted-job gate for the generated patch.
- Tests: `node --test visual-docs/*.test.mjs` after `npm ci --prefix visual-docs`.

## Adopting it

Add `.github/workflows/visual-docs.yml` to the repo. Pin the workflow to a commit SHA of
`nitsuah/.github`; the tooling is fetched from that same commit automatically.

```yaml
name: Visual docs
on:
  push:
    branches: [main]
    paths-ignore: ['docs/screenshots/**', 'docs/diagrams/**/*.svg', '**/*.md']
  workflow_dispatch:
concurrency: { group: visual-docs, cancel-in-progress: true }
jobs:
  visual-docs:
    permissions: { contents: write, pull-requests: write }
    uses: nitsuah/.github/.github/workflows/visual-docs.yml@<sha>
    with:
      capture_command: npm run capture:screenshots   # omit for diagrams-only repos
      viewport: 1280x720                              # provenance; must match the capture config
```

One-time repo setting: Settings, Actions, General, "Allow GitHub Actions to create and approve pull
requests".

### Inputs

| Input | Default | Meaning |
| --- | --- | --- |
| `capture_command` | empty | Shell that writes images into `screenshot_dir`. Empty skips capture. Include `npx playwright install --with-deps chromium` here if needed. |
| `install_command` | empty | Empty runs `npm ci` or `npm install` when a `package.json` exists. |
| `readme_command` | empty | Rewrites the README visual-docs block. |
| `screenshot_dir`, `diagram_dir`, `readme_path` | `docs/screenshots`, `docs/diagrams`, `README.md` | The only paths the patch may touch. Diagrams: every `*.mmd` below `diagram_dir` is rendered to `.svg` beside it. |
| `clean_screenshots` | `true` | Deletes existing screenshot images before capture, so a removed journey is a missing (RED) image, not a stale unchanged one. |
| `expected_images` | empty | Comma/newline list that capture must produce. Absent ones are RED. |
| `browser`, `viewport` | `chromium`, empty | Provenance recorded in the report. |
| `node_version`, `mermaid_cli_version`, `max_patch_bytes`, `pr_branch`, `pr_title` | see workflow | |

## Decisions

The baseline is the committed tree at the triggering commit, so the gallery shows exactly what the
generated PR changes. It is read from git objects already in the checkout, before repo code runs.

- GREEN: every image decodes, and is byte-identical or (raster only) pixel-identical.
- AMBER: changed, new or resized image; an SVG whose source changed; an empty comparison. Human review.
- RED: missing or expected-but-absent image, malformed or oversized image. The step fails, and the
  `visual-review` artifact is still uploaded.

Pixel counts and boxes are evidence, not approval. Do not auto-approve any pixel-diff threshold for
text, data, controls or layout. Only GREEN, generated-only PRs may use auto-merge, and only after
branch protection, CI and risk checks pass.

## Security

- `regenerate` runs the repo's own capture code with `contents: read` and no persisted credentials.
  It uploads a patch and the review evidence.
- `open-pr` holds the write token and runs only `validate-patch.mjs` from the pinned tooling (no npm,
  no repo or artifact code). The validator applies the patch, then checks the result: every touched
  path (both sides of renames) against the allowlist, old and new modes must be `100644` or absent,
  plus size and file-count limits. It does not rely on early-exit pipes.
- Gallery file names are hashed, never taken from image names, and everything else is HTML-escaped.
- Images are capped at `VISUAL_MAX_PIXELS` (40M) and compared with memory proportional to the changed
  runs, not the pixel count.
