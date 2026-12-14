# Repository-local PR review

GK Reviewers replaced this CI lane. `.github/workflows/pr-review.yml` is removed, so the requirements reviewer, technical reviewer, and fixer no longer run. The notes below describe the retired setup.

The requirements and technical reviewers run in parallel on same-repository,
non-draft PRs. The contract comes from a DREAM issue in the branch name, then
issues in the PR body, otherwise the body. Only must-fix findings reach the fixer.
Raw reviewer jobs have no App credentials. Fresh publishing jobs rebuild the
trusted requirements context and validate results before posting App reviews.
The fixer has at most two attempts. A fresh verification job installs dependencies
from the reviewed commit before checking out the candidate and running the final-tree checks. A separate publisher validates Git objects,
protected paths, gates, commit parent and live PR state without executing PR code.
Normal fast-forward pushes trigger ordinary CI. There is no automatic merge.
Forks and the `manual-review-only` label skip the lane.

This is the next rollout after the core gateway, Atlas, API and frontend pilot.
Activation requires verified App installation scope and all twelve PR_REVIEW_*
Actions secrets. Preparation of this branch alone is not a live deployment.
The Apps are routemesh-requirements-reviewer, routemesh-technical-reviewer and
routemesh-pr-fixer. Reviewers have Contents read and Pull requests write. The
fixer also has Contents and Issues write. No webhook receiver is required.

Configure these exact Actions secrets:

- `PR_REVIEW_REQUIREMENTS_APP_ID`
- `PR_REVIEW_REQUIREMENTS_APP_PRIVATE_KEY`
- `PR_REVIEW_TECHNICAL_APP_ID`
- `PR_REVIEW_TECHNICAL_APP_PRIVATE_KEY`
- `PR_REVIEW_FIXER_APP_ID`
- `PR_REVIEW_FIXER_APP_PRIVATE_KEY`
- `PR_REVIEW_FIXER_APP_SLUG`
- `PR_REVIEW_LINEAR_TOKEN`
- `PR_REVIEW_EXA_KEY`
- `PR_REVIEW_REQUIREMENTS_ROUTEMESH_KEY`
- `PR_REVIEW_TECHNICAL_ROUTEMESH_KEY`
- `PR_REVIEW_FIXER_ROUTEMESH_KEY`

The gateway model is smart with advertised xhigh metadata. Tool dependencies
are lockfile-pinned to pi 1.7.0 and pi-exa 7.1.1. Runners must be ephemeral per job.

## Final-tree checks

- `npm run typecheck`
- `npm test`
- `npm run build`
- `node --test test/pr-review*.mjs`

Checks run without deployment credentials or access to live databases. Go module
downloads use the existing GH_TOKEN in a separate setup step without persisting
it in git config. Neither the agent nor the product checks receives an App write
token. Read AGENTS.md for repository-specific restrictions before modifying code.

Run `node --test test/pr-review*.mjs` and actionlint before merging. Then exercise
both reviews on a non-draft PR and record the app-authored review URLs and any
validated fixer commit. Keep ordinary product CI required as appropriate.
Rollback reverts the lane and restores the old trigger workflows only if their
service is intentionally still available. The retained Kodus infrastructure
cleanup remains separate from this repository's activation.

Automatic remediation also cannot commit dependency installation directories
(`node_modules`, `.venv`, `venv`, `vendor`) or environment files (except the editable `.env.example` template). Fresh verification
dependencies therefore cannot be overwritten by files from the candidate bundle.

The reviewer Apps retain Contents read access. GitHub does not count their
approvals toward rules requiring a reviewer with write access; the existing
required reviewer remains necessary. Normal automated remediation never approves
its own commits or merges a PR.
