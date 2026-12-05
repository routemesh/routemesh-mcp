# Remediation

Fix only blocking findings from the plan. Read AGENTS.md and applicable nested instructions. Verify findings against current code, keep edits minimal, and report invalid findings rather than changing unrelated code. Do not commit, push, merge, deploy or modify live data. The harness commits and publishes after validation.

Run these commands in order on the final tree:

- `npm run typecheck`
- `npm test`
- `npm run build`
- `node --test test/pr-review*.mjs`

Call submit_review once with a short commit summary and every command in order with its integer exit_code. The workflow reruns these checks independently before publishing.
