// Auto-update-branch for mergeable:dirty PRs
// Deterministic, no LLM. Runs on schedule or PR event.

import { execSync } from 'node:child_process';
import { isSwarmBranch } from './lease.mjs';
import { stopGate } from './fleet-stop.mjs';

const GH = 'gh';

function gh(args) {
  return execSync(`${GH} ${args}`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function getDirtyPRs(repo) {
  const [owner, name] = repo.split('/');
  if (!owner || !name || repo.split('/').length !== 2) throw new Error(`Invalid repository: ${repo}`);
  const query = 'query($owner:String!, $name:String!, $endCursor:String) { repository(owner:$owner,name:$name) { pullRequests(first:100,after:$endCursor,states:OPEN) { pageInfo { hasNextPage endCursor } nodes { number title mergeable mergeStateStatus headRefName } } } }';
  const out = gh(`api graphql --paginate --slurp -f query='${query}' -F owner=${owner} -F name=${name}`);
  const prs = JSON.parse(out).flatMap((page) => page.data.repository.pullRequests.nodes);
  return prs
    .filter(p => ['DIRTY', 'BEHIND', 'UNSTABLE', 'BLOCKED'].includes(p.mergeStateStatus))
    .map(p => ({ number: p.number, branch: p.headRefName, state: p.mergeStateStatus }))
    .filter(p => !isSwarmBranch(p.branch)); // the swarm lead owns swarm/* branches
}

function updateBranch(repo, number) {
  try {
    gh(`pr update-branch ${number} -R ${repo}`);
    console.log(`Updated branch for ${repo}#${number}`);
    return true;
  } catch (e) {
    console.error('Failed to update %s#%s:', repo, number, e.message);
    return false;
  }
}

function main() {
  if (!process.env.GH_TOKEN) {
    console.log('::warning::Set IMPS_GITHUB_TOKEN with pull-request read/write access to the target repositories; skipping.');
    return;
  }
  const repos = process.argv.slice(2);
  if (!repos.length) {
    console.error('Usage: node auto-update-branch.mjs <repo1> [repo2...]');
    process.exit(1);
  }

  if (!stopGate('auto-update-branch', { argv: [] })) return;

  let updated = 0;
  for (const repo of repos) {
    const prs = getDirtyPRs(repo);
    for (const pr of prs) {
      if (updateBranch(repo, pr.number)) updated++;
    }
  }
  console.log(`Updated ${updated} PR(s) across ${repos.length} repo(s)`);
}

main();