# Secret and static-analysis coverage

The reusable SAST workflow is `.github/workflows/sast.yml`. It runs Semgrep CE (default + secrets rules) and Gitleaks without requiring GitHub Advanced Security.

## Adoption

Each repository should have a small caller at `.github/workflows/sast.yml`:

```yaml
name: SAST
on:
  pull_request:
  schedule:
    - cron: '17 9 * * 1'
  workflow_dispatch:
permissions:
  contents: read
jobs:
  sast:
    uses: nitsuah/.github/.github/workflows/sast.yml@<full-commit-sha>
```

Pin callers to a full commit SHA. Update the pin when the reusable workflow changes. The weekly scheduled run has no PR base and therefore scans the complete Git history; pull requests scan their introduced commits and Semgrep findings against the PR base.

## Required checks

After the caller has run successfully, configure the default branch's ruleset/branch protection to require both `sast / Semgrep` and `sast / Gitleaks`. The repository automation cannot safely change required-check settings through a code PR; verify the exact check names after the first run.

## Triage

Do not add broad allowlists. Confirm a finding is a non-secret, scope any exception to a specific path and pattern, and document the reason. If a real credential was committed, revoke/rotate it; removing it from the current tree does not invalidate historical exposure.

## Local hygiene

Ignore local environment variants and runtime credential caches. Keep only explicit example templates (for example `.env.example`) tracked. Never commit real OAuth client files, cloud credentials, SSO caches, or private keys.
