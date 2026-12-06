import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  COMMANDS,
  agentEnvironment,
  buildContract,
  deliverReview,
  evaluateReview,
  issuesFor,
  holdAttempt,
  parseAttempts,
  parseLocation,
  placeReview,
  planFix,
  selectIssues,
  settleAttempts,
  smartModel,
  threadsToResolve,
  validateFix,
  diffBase,
} from "../scripts/pr-review.mjs";

const sha = "a".repeat(40);
const other = "b".repeat(40);

function issue(id, description) {
  return { id, title: id, url: `https://linear.app/${id}`, description };
}

test("branch issue wins, otherwise the body, otherwise the body itself", () => {
  assert.deepEqual(selectIssues("feature/dream-298-x", "DREAM-1").ids, [
    "DREAM-298",
  ]);
  assert.deepEqual(
    selectIssues("feature/no-id", "see DREAM-10 and DREAM-10").ids,
    ["DREAM-10"],
  );
  assert.equal(selectIssues("feature/no-id", "no issue").source, "pr_body");
  assert.deepEqual(issueIdsSafe("notDREAM-4 DREAM-4"), ["DREAM-4"]);
});

function issueIdsSafe(text) {
  return selectIssues("", text).ids;
}

test("the review diff base prefers the merge base", () => {
  assert.equal(
    diffBase({ BASE_SHA: "a".repeat(40), MERGE_BASE_SHA: "b".repeat(40) }),
    "b".repeat(40),
  );
  assert.equal(diffBase({ BASE_SHA: "a".repeat(40) }), "a".repeat(40));
  assert.equal(diffBase({}), "");
});

test("the selected issue is its own contract without CMP-specific inheritance", () => {
  const selected = issue(
    "DREAM-298",
    "Keep the review scoped to this repository.",
  );
  assert.deepEqual(
    issuesFor([selected.id], new Map([[selected.id, selected]])),
    [selected],
  );
  assert.throws(
    () => issuesFor(["DREAM-999"], new Map()),
    /missing Linear issue/,
  );
});

test("the reviewer decides that a Linear issue has no acceptance criteria", () => {
  const description =
    "## Acceptance criteria\n\n- both reviewers comment on the changed line\n";
  const byId = new Map([["DREAM-323", issue("DREAM-323", description)]]);
  const contract = buildContract({
    source: "linear",
    prBody: "",
    selectedIds: ["DREAM-323"],
    byId,
  });
  assert.equal(contract.issues[0].description, description);
  assert.equal(contract.issues[0].acceptance_criteria, undefined);
  const missing = evaluateReview(
    "requirements",
    {
      sha,
      summary: "Loaded Linear issue DREAM-1 has no acceptance criteria.",
      findings: [],
      acceptance_results: [],
      linear_issue_has_no_acceptance_criteria: true,
    },
    contract,
    sha,
  );
  assert.equal(missing.event, "REQUEST_CHANGES");
  assert.deepEqual(missing.fixer_findings, []);
});

test("an issue without criteria preserves fixable findings from another issue", () => {
  const requirement = "Reject empty input";
  const contract = buildContract({
    source: "linear",
    prBody: "",
    selectedIds: ["DREAM-1", "DREAM-2"],
    byId: new Map([
      ["DREAM-1", issue("DREAM-1", "")],
      ["DREAM-2", issue("DREAM-2", requirement)],
    ]),
  });
  const finding = {
    level: "MUST_FIX",
    title: "Empty input accepted",
    requirement,
  };
  const review = evaluateReview(
    "requirements",
    {
      sha,
      summary: "DREAM-1 has no criteria. DREAM-2 is missing validation.",
      findings: [finding],
      acceptance_results: [],
      linear_issue_has_no_acceptance_criteria: true,
    },
    contract,
    sha,
  );
  assert.deepEqual(planFix({ requirements: review, attempts: 0 }).findings, [
    finding,
  ]);
});

test("a missing criterion without a MUST_FIX is malformed", () => {
  const contract = buildContract({
    source: "linear",
    prBody: "",
    selectedIds: ["DREAM-1"],
    byId: new Map([
      [
        "DREAM-1",
        issue("DREAM-1", "# Acceptance Criteria\n\n- count runes, not bytes\n"),
      ],
    ]),
  });
  assert.throws(() =>
    evaluateReview(
      "requirements",
      {
        sha,
        summary: "Aligned.",
        findings: [],
        acceptance_results: [
          {
            id: "x",
            quote: "count runes, not bytes",
            result: "missing",
            evidence: "No evidence in the diff or the files read",
          },
        ],
      },
      contract,
      sha,
    ),
  );
  const review = evaluateReview(
    "requirements",
    {
      sha,
      summary: "Missing.",
      findings: [
        {
          level: "MUST_FIX",
          title: "X",
          requirement: "count runes, not bytes",
          detail: "absent",
        },
      ],
      acceptance_results: [
        {
          id: "x",
          quote: "count runes, not bytes",
          result: "missing",
          evidence: "No evidence in the diff or the files read",
        },
      ],
    },
    contract,
    sha,
  );
  assert.equal(review.event, "REQUEST_CHANGES");
  assert.deepEqual(review.acceptance_results.length, 1);
  assert.throws(
    () =>
      evaluateReview(
        "requirements",
        {
          sha,
          summary: "One blocker cannot stand in for two missing criteria.",
          findings: [
            {
              level: "MUST_FIX",
              title: "X",
              requirement: "count runes, not bytes",
              detail: "absent",
            },
          ],
          acceptance_results: [
            {
              id: "x",
              quote: "count runes, not bytes",
              result: "missing",
              evidence: "No evidence in the diff or the files read",
            },
            {
              id: "y",
              quote: "another criterion",
              result: "partial",
              evidence: "No evidence in the diff or the files read",
            },
          ],
        },
        contract,
        sha,
      ),
    /missing work without a MUST_FIX/,
  );
});

test("a PR body ignores the Linear missing-criteria flag", () => {
  const contract = buildContract({
    source: "pr_body",
    prBody: "ship the parser",
    selectedIds: [],
    byId: new Map(),
  });
  assert.equal(contract.issues.length, 0);
  const review = evaluateReview(
    "requirements",
    {
      sha,
      summary: "No contradiction.",
      findings: [],
      acceptance_results: [],
      linear_issue_has_no_acceptance_criteria: true,
    },
    contract,
    sha,
  );
  assert.equal(review.event, "APPROVE");
  assert.equal(review.linear_issue_has_no_acceptance_criteria, false);
});

test("MUST_FIX must quote the contract and requests changes; a suggestion does not", () => {
  const contract = buildContract({
    source: "linear",
    prBody: "",
    selectedIds: ["DREAM-1"],
    byId: new Map([
      [
        "DREAM-1",
        issue(
          "DREAM-1",
          "# Acceptance Criteria\n\n- the parser rejects empty input\n",
        ),
      ],
    ]),
  });
  const must = evaluateReview(
    "requirements",
    {
      sha,
      summary: "Missing.",
      findings: [
        {
          level: "MUST_FIX",
          title: "Empty",
          requirement: "the parser rejects empty input",
          detail: "absent",
        },
      ],
      acceptance_results: [],
    },
    contract,
    sha,
  );
  assert.equal(must.event, "REQUEST_CHANGES");
  assert.equal(must.fixer_findings.length, 1);
  assert.throws(() =>
    evaluateReview(
      "requirements",
      {
        sha,
        summary: "Nope.",
        findings: [
          {
            level: "MUST_FIX",
            title: "Guess",
            requirement: "invented rule",
            detail: "",
          },
        ],
        acceptance_results: [],
      },
      contract,
      sha,
    ),
  );
  const suggestion = evaluateReview(
    "requirements",
    {
      sha,
      summary: "Noted.",
      findings: [
        {
          level: "SUGGESTION",
          title: "Note",
          requirement: "the parser rejects empty input",
          detail: "later",
        },
      ],
      acceptance_results: [],
    },
    contract,
    sha,
  );
  assert.equal(suggestion.event, "APPROVE");
  assert.deepEqual(suggestion.fixer_findings, []);
  assert.deepEqual(suggestion.comments, []);
  assert.match(suggestion.body, /\*\*Actionable comments posted: 0\*\*/);
});

test("an approval posts no inline comments and leaves a major finding out", () => {
  const file = { filename: "a.go", patch: "@@ -1 +1 @@\n-old\n+new\n" };
  const contract = { source: "pr_body", issues: [], pr_body: "" };
  const review = evaluateReview(
    "technical",
    {
      sha,
      summary: "Ship.",
      findings: [
        {
          level: "Should fix",
          title: "Name",
          location: "a.go:1",
          what: "var",
          problem: "unclear",
          fix: "rename",
          if_skip: "readers guess",
        },
      ],
    },
    contract,
    sha,
    [file],
  );
  assert.equal(review.event, "APPROVE");
  assert.deepEqual(review.comments, []);
  assert.match(review.body, /\*\*Actionable comments posted: 0\*\*/);
  assert.match(review.body, /Name/);
  const placed = placeReview(
    "Ship.",
    [
      {
        level: "Must fix",
        title: "Race",
        problem: "two writers",
        fix: "one lock",
      },
      { level: "Nice to have", title: "Name", problem: "unclear" },
    ],
    [file],
    "APPROVE",
  );
  assert.deepEqual(placed.comments, []);
  assert.doesNotMatch(placed.body, /Race/);
  assert.match(placed.body, /Name/);
});

test("thread resolution follows the fixer's fixed list", () => {
  const plan = {
    findings: [{ title: "One" }, { title: "Two" }, { title: "Three" }],
  };
  const threads = [
    { id: "t1", isResolved: false, comments: { nodes: [{ body: "**One**" }] } },
    { id: "t2", isResolved: false, comments: { nodes: [{ body: "**Two**" }] } },
    {
      id: "t3",
      isResolved: false,
      comments: { nodes: [{ body: "**Three**" }] },
    },
  ];
  assert.deepEqual(
    threadsToResolve([plan.findings[0], plan.findings[2]], threads),
    ["t1", "t3"],
  );
  assert.deepEqual(threadsToResolve([], threads), []);
});

test("the fixer resolves only the threads it was given", () => {
  assert.deepEqual(
    threadsToResolve(
      [{ title: "Len counts bytes" }],
      [
        {
          id: "t1",
          isResolved: false,
          comments: { nodes: [{ body: "**Len counts bytes**\n\nbad" }] },
        },
        {
          id: "t2",
          isResolved: false,
          comments: { nodes: [{ body: "**No caller**" }] },
        },
        {
          id: "t3",
          isResolved: true,
          comments: { nodes: [{ body: "**Len counts bytes**" }] },
        },
      ],
    ),
    ["t1"],
  );
});

test("only a technical Must fix is fixer eligible", () => {
  const contract = { source: "pr_body", issues: [], pr_body: "" };
  const review = evaluateReview(
    "technical",
    {
      sha,
      summary: "Fix one.",
      findings: [
        {
          level: "Must fix",
          title: "Race",
          location: "a.go:1",
          what: "lock",
          problem: "two writers",
          fix: "one lock",
          if_skip: "lost write",
        },
        {
          level: "Should fix",
          title: "Name",
          location: "a.go:2",
          what: "var",
          problem: "unclear",
          fix: "rename",
          if_skip: "readers guess",
        },
      ],
    },
    contract,
    sha,
  );
  assert.equal(review.event, "REQUEST_CHANGES");
  assert.deepEqual(
    review.fixer_findings.map((finding) => finding.level),
    ["Must fix"],
  );
});

test("a cancelled push counts only when that commit is still the head", () => {
  const marker = "<!-- routemesh-pr-review-attempts -->";
  const held = holdAttempt(parseAttempts(`${marker}\n1\n`), sha);
  assert.equal(held.pending, sha);
  assert.equal(settleAttempts(held, sha).count, 2);
  assert.equal(settleAttempts(held, other).count, 1);
  assert.equal(settleAttempts(held, other).pending, "");
  assert.equal(settleAttempts(parseAttempts(`${marker}\n2\n`), sha).count, 2);
  assert.throws(() => parseAttempts(`${marker}\nnope\n`));
});

test("the fixer runs only for eligible findings and stops after two attempts", () => {
  const technical = {
    fixer_findings: [{ level: "Must fix" }],
    linear_issue_has_no_acceptance_criteria: false,
  };
  const noAc = {
    fixer_findings: [],
    linear_issue_has_no_acceptance_criteria: true,
  };
  assert.equal(
    planFix({
      requirements: noAc,
      technical: { fixer_findings: [] },
      attempts: 0,
    }).reason,
    "no-acceptance-criteria",
  );
  assert.equal(
    planFix({ requirements: noAc, technical, attempts: 0 }).run,
    true,
  );
  assert.equal(
    planFix({ requirements: noAc, technical, attempts: 2 }).reason,
    "attempt-cap",
  );
});

test("a moved head does not consume an attempt; a bad file or a workflow path does", () => {
  const review = {
    sha,
    summary: "fixed the race",
    commands: COMMANDS.map((command) => ({ command, exit_code: 0 })),
  };
  assert.equal(
    validateFix({ review, sha, headSha: other, paths: ["a.go"] }),
    2,
  );
  assert.equal(validateFix({ review, sha, headSha: sha, paths: ["a.go"] }), 0);
  assert.equal(
    validateFix({
      review: { ...review, commands: [{ command: COMMANDS[0], exit_code: 1 }] },
      sha,
      headSha: sha,
      paths: [],
    }),
    3,
  );
  assert.equal(validateFix({ review: null, sha, headSha: sha, paths: [] }), 3);
  assert.equal(
    validateFix({
      review,
      sha,
      headSha: sha,
      paths: [".github/workflows/pr-review.yml"],
    }),
    4,
  );
  assert.equal(
    validateFix({
      review,
      sha,
      headSha: sha,
      paths: ["scripts/pr-review.mjs"],
    }),
    4,
  );
  assert.equal(
    validateFix({
      review,
      sha,
      headSha: sha,
      paths: [".agents/reviewers/technical.md"],
    }),
    4,
  );
  assert.equal(
    validateFix({
      review,
      sha,
      headSha: sha,
      paths: [".github/actions/review-tools/action.yml"],
    }),
    4,
  );
});

test("candidate-commit stages the fixer's edits as one child commit", () => {
  const dir = mkdtempSync(join(tmpdir(), "candidate-"));
  const repo = join(dir, "repo");
  mkdirSync(repo, { recursive: true });
  const run = (args, env = {}) => {
    const result = spawnSync("git", args, {
      cwd: repo,
      encoding: "utf8",
      env: { ...process.env, ...env },
    });
    assert.equal(
      result.status,
      0,
      `git ${args.join(" ")} failed: ${result.stderr}`,
    );
    return result.stdout.trim();
  };
  run(["init", "-q"]);
  run(["config", "user.email", "author@example.com"]);
  run(["config", "user.name", "author"]);
  writeFileSync(join(repo, "fix.txt"), "one\n");
  run(["add", "-A"]);
  run(["commit", "-m", "reviewed"]);
  const reviewed = run(["rev-parse", "HEAD"]);
  const reviewFile = join(dir, "submit_review.json");
  writeFileSync(
    reviewFile,
    JSON.stringify({
      sha: reviewed,
      summary: "Apply the smallest fix\n\nFixes finding 1.",
      commands: COMMANDS.map((command) => ({ command, exit_code: 0 })),
    }),
  );
  const script = fileURLToPath(
    new URL("../scripts/pr-review.mjs", import.meta.url),
  );

  // no staged edits: exit 3, no commit
  const none = spawnSync(process.execPath, [script, "candidate-commit"], {
    cwd: repo,
    encoding: "utf8",
    env: {
      ...process.env,
      REVIEW_SHA: reviewed,
      SUBMIT_REVIEW_PATH: reviewFile,
      PR_REVIEW_FIXER_APP_SLUG: "routemesh-fixer",
    },
  });
  assert.equal(none.status, 3);
  assert.equal(run(["rev-parse", "HEAD"]), reviewed);

  // staged edits but no result file: exit 5, no commit
  // (stage the edit so the reorder of the result check is guarded: a clean
  // tree exits non-zero under either order and proves nothing)
  writeFileSync(join(repo, "fix.txt"), "two\n");
  const silent = spawnSync(process.execPath, [script, "candidate-commit"], {
    cwd: repo,
    encoding: "utf8",
    env: {
      ...process.env,
      REVIEW_SHA: reviewed,
      SUBMIT_REVIEW_PATH: join(dir, "absent.json"),
      PR_REVIEW_FIXER_APP_SLUG: "routemesh-fixer",
    },
  });
  assert.equal(silent.status, 5);
  assert.equal(run(["rev-parse", "HEAD"]), reviewed);

  // a staged fixer edit becomes exactly one child commit with the summary
  writeFileSync(join(repo, "fix.txt"), "two\n");
  const made = spawnSync(process.execPath, [script, "candidate-commit"], {
    cwd: repo,
    encoding: "utf8",
    env: {
      ...process.env,
      REVIEW_SHA: reviewed,
      SUBMIT_REVIEW_PATH: reviewFile,
      PR_REVIEW_FIXER_APP_SLUG: "routemesh-fixer",
    },
  });
  assert.equal(made.status, 0, made.stderr);
  const candidate = made.stdout.trim();
  assert.notEqual(candidate, reviewed);
  assert.equal(run(["rev-parse", "HEAD^"]), reviewed);
  assert.match(run(["log", "-1", "--format=%B"]), /Apply the smallest fix/);
  assert.equal(run(["show", "--name-only", "--format="]), "fix.txt");

  // a moved head refuses to commit
  const moved = spawnSync(process.execPath, [script, "candidate-commit"], {
    cwd: repo,
    encoding: "utf8",
    env: {
      ...process.env,
      REVIEW_SHA: reviewed,
      SUBMIT_REVIEW_PATH: reviewFile,
      PR_REVIEW_FIXER_APP_SLUG: "routemesh-fixer",
    },
  });
  assert.notEqual(moved.status, 0);
});

test("a failed Linear fetch writes nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "pr-review-"));
  const body = join(dir, "body.md");
  const out = join(dir, "contract.json");
  writeFileSync(body, "");
  const result = spawnSync(
    process.execPath,
    [
      "scripts/pr-review.mjs",
      "contract",
      "--branch",
      "feature/dream-1",
      "--body-file",
      body,
      "--out",
      out,
    ],
    {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: { ...process.env, PR_REVIEW_LINEAR_TOKEN: "" },
    },
  );
  assert.notEqual(result.status, 0);
  assert.throws(() => readFileSync(out, "utf8"));
});

test("smart must advertise xhigh", () => {
  assert.throws(() =>
    smartModel({
      data: [
        {
          model_name: "smart",
          model_info: { max_input_tokens: 1, max_output_tokens: 1, pi: {} },
        },
      ],
    }),
  );
  const doc = smartModel({
    data: [
      {
        model_name: "smart",
        model_info: {
          max_input_tokens: 8,
          max_output_tokens: 4,
          supports_reasoning: true,
          pi: { thinking_level_map: { xhigh: "xhigh" } },
        },
      },
    ],
  });
  assert.equal(doc.providers["routeme-llm"].apiKey, "$ROUTEME_LLM_API_KEY");
  assert.equal(
    doc.providers["routeme-llm"].models[0].thinkingLevelMap.xhigh,
    "xhigh",
  );
});

const runePatch = [
  "@@ -4,3 +4,3 @@",
  " func Len(s string) int {",
  "-	return len(s)",
  "+	return utf8.RuneCountInString(s)",
  " }",
].join("\n");
const runeFile = { filename: "internal/agent/quote.go", patch: runePatch };
const technicalContract = { source: "pr_body", issues: [], pr_body: "" };

function technicalFinding(overrides) {
  return {
    level: "Must fix",
    title: "Len counts bytes, not runes.",
    location: "internal/agent/quote.go:L5",
    what: "Len is the exported rune count",
    problem: '`len(s)` returns the byte count. `Len("é")` returns 2, not 1.',
    fix: "```go\nreturn utf8.RuneCountInString(s)\n```",
    if_skip: "the rune test stays red",
    ...overrides,
  };
}

test("location is a repo-root path and a line range", () => {
  assert.deepEqual(parseLocation("internal/agent/quote.go:L4-6"), {
    path: "internal/agent/quote.go",
    start: 4,
    end: 6,
  });
  assert.deepEqual(parseLocation("internal/agent/quote.go:4-6"), {
    path: "internal/agent/quote.go",
    start: 4,
    end: 6,
  });
  assert.deepEqual(parseLocation("a.go:L4-L6"), {
    path: "a.go",
    start: 4,
    end: 6,
  });
  assert.deepEqual(parseLocation("a.go:1"), { path: "a.go", start: 1, end: 1 });
  assert.equal(parseLocation(""), null);
  assert.equal(parseLocation("not a path"), null);
});

test("a finding on a changed line is one comment and is absent from the body", () => {
  const inline = technicalFinding();
  const outside = technicalFinding({
    level: "Should fix",
    title: "New package has no caller",
    location: "",
    what: "a package with no imports",
    problem: "Nothing imports `internal/agent`.",
    fix: "Delete both files.",
    if_skip: "dead code stays",
  });
  const review = evaluateReview(
    "technical",
    {
      sha,
      summary:
        "Len counts bytes, so the rune test fails.\n\nVerdict: fix 1 first.",
      findings: [inline, outside],
    },
    technicalContract,
    sha,
    [runeFile],
  );
  assert.equal(review.comments.length, 1);
  assert.equal(review.comments[0].path, "internal/agent/quote.go");
  assert.equal(review.comments[0].line, 5);
  assert.equal(review.comments[0].side, "RIGHT");
  assert.equal(review.comments[0].start_line, undefined);
  assert.equal(
    review.comments[0].body,
    `_⚠️ Potential issue_ | _🟠 Major_

**Len counts bytes, not runes.**

\`len(s)\` returns the byte count. \`Len("é")\` returns 2, not 1.

\`\`\`go
return utf8.RuneCountInString(s)
\`\`\``,
  );
  assert.equal(
    review.comments[0].body.includes("Committable suggestion"),
    false,
  );
  assert.equal(review.comments[0].body.includes("Prompt for AI"), false);
  assert.equal(review.comments[0].body.includes(inline.what), false);
  assert.equal(review.comments[0].body.includes(inline.if_skip), false);
  assert.equal(
    review.body,
    `Len counts bytes, so the rune test fails.

Verdict: fix 1 first.

**Actionable comments posted: 1**

<details>
<summary>Notes (1)</summary>

**Should fix** New package has no caller

Nothing imports \`internal/agent\`. Delete both files.

</details>
`,
  );
  assert.equal(review.body.includes(inline.title), false);
  assert.deepEqual(review.fixer_findings, [inline]);
});

test("a finding with no path or a line outside the diff stays in the body", () => {
  const findings = [
    technicalFinding({ title: "No path", location: "not a path" }),
    technicalFinding({
      title: "Off the diff",
      location: "internal/agent/quote.go:L80-90",
    }),
    technicalFinding({ title: "Deleted line", location: "old.yaml:L9" }),
  ];
  const files = [
    runeFile,
    { filename: "old.yaml", patch: "@@ -9 +9,0 @@\n-\tonlyOld()\n" },
  ];
  assert.doesNotThrow(() =>
    evaluateReview(
      "technical",
      {
        sha,
        summary: "Verdict: fix 1 first.",
        findings,
      },
      technicalContract,
      sha,
      files,
    ),
  );
  const review = evaluateReview(
    "technical",
    {
      sha,
      summary: "Verdict: fix 1 first.",
      findings,
    },
    technicalContract,
    sha,
    files,
  );
  assert.deepEqual(review.comments, []);
  assert.match(review.body, /\*\*Actionable comments posted: 0\*\*/);
  assert.match(review.body, /Outside diff range \(3\)/);
  assert.match(review.body, /\*\*Must fix\*\* No path/);
  assert.match(review.body, /\*\*Must fix\*\* Off the diff/);
  assert.match(review.body, /\*\*Must fix\*\* Deleted line/);
  assert.deepEqual(review.fixer_findings, findings);
});

test("a two-line range in one hunk sets start_line and line, and a range across hunks uses one line", () => {
  const ranged = technicalFinding({
    level: "Must fix",
    location: "internal/agent/quote.go:L4-6",
  });
  const same = placeReview("Verdict: ship.", [ranged], [runeFile]);
  assert.equal(same.comments[0].start_line, 4);
  assert.equal(same.comments[0].line, 6);
  assert.equal(same.comments[0].start_side, "RIGHT");
  assert.equal(same.comments[0].side, "RIGHT");
  assert.equal(same.body.includes(ranged.title), false);

  const crossPatch = [
    "@@ -1,3 +1,3 @@",
    " alpha",
    "-old",
    "+new",
    " omega",
    "@@ -10,3 +10,3 @@",
    " alpha",
    "-old",
    "+new",
    " omega",
  ].join("\n");
  const crossed = placeReview(
    "Verdict: fix 1 first.",
    [
      technicalFinding({
        level: "Must fix",
        title: "Crosses",
        location: "pkg/a.go:L3-10",
      }),
    ],
    [{ filename: "pkg/a.go", patch: crossPatch }],
  );
  assert.equal(crossed.comments.length, 1);
  assert.equal(crossed.comments[0].line, 3);
  assert.equal(crossed.comments[0].start_line, undefined);
  assert.equal(crossed.body.includes("Crosses"), false);

  const onlyEnd = placeReview(
    "Verdict: fix 1 first.",
    [
      technicalFinding({
        level: "Must fix",
        title: "Only the end",
        location: "pkg/a.go:L8-10",
      }),
    ],
    [{ filename: "pkg/a.go", patch: crossPatch }],
  );
  assert.equal(onlyEnd.comments[0].line, 10);
  assert.equal(onlyEnd.comments[0].start_line, undefined);
});

test("blocking findings go inline with the CodeRabbit header; advisory ones stay in the body", () => {
  const headers = [
    ["Must fix", "_⚠️ Potential issue_ | _🟠 Major_"],
    ["MUST_FIX", "_⚠️ Potential issue_ | _🟠 Major_"],
  ];
  for (const [level, header] of headers) {
    const placed = placeReview(
      "Verdict: fix 1 first.",
      [technicalFinding({ level, title: "Title", fix: "rename the helper" })],
      [runeFile],
    );
    assert.equal(placed.comments[0].body.split("\n")[0], header);
    assert.equal(placed.comments[0].body.includes("```"), false);
  }
  const advisory = [
    ["Should fix", "**Should fix** Title"],
    ["SUGGESTION", "**SUGGESTION** Title"],
    ["Nice to have", "**Nice to have** Title"],
    ["INFO", "**INFO** Title"],
  ];
  for (const [level, line] of advisory) {
    const placed = placeReview(
      "Verdict: fix 1 first.",
      [technicalFinding({ level, title: "Title", fix: "rename the helper" })],
      [runeFile],
    );
    assert.deepEqual(placed.comments, []);
    assert.match(
      placed.body,
      new RegExp(line.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
    );
  }
});

test("a requirements finding keeps its quote and the fixer object", () => {
  const contract = buildContract({
    source: "linear",
    prBody: "",
    selectedIds: ["DREAM-1"],
    byId: new Map([
      [
        "DREAM-1",
        issue("DREAM-1", "# Acceptance Criteria\n\n- count runes, not bytes\n"),
      ],
    ]),
  });
  const inline = {
    level: "MUST_FIX",
    title: "Len still counts bytes",
    requirement: "count runes, not bytes",
    location: "internal/agent/quote.go:L5",
    detail: "The new test never calls Len.",
  };
  const whole = {
    level: "MUST_FIX",
    title: "The pull request misses the contract",
    requirement: "count runes, not bytes",
    detail: "No acceptance criterion is implemented.",
  };
  const review = evaluateReview(
    "requirements",
    {
      sha,
      summary: "Partially aligned. DREAM-1.",
      findings: [inline, whole],
      acceptance_results: [],
    },
    contract,
    sha,
    [runeFile],
  );
  assert.equal(review.comments.length, 1);
  assert.equal(
    review.comments[0].body.startsWith("_⚠️ Potential issue_ | _🟠 Major_"),
    true,
  );
  assert.match(
    review.comments[0].body,
    /\n\n> count runes, not bytes\n\nThe new test never calls Len\./,
  );
  assert.equal(review.body.includes(inline.title), false);
  assert.match(
    review.body,
    /\*\*MUST_FIX\*\* The pull request misses the contract/,
  );
  assert.deepEqual(review.fixer_findings, [inline, whole]);
});

test("a 422 posts the same event with the findings folded into the body", async () => {
  const finding = technicalFinding();
  const review = {
    event: "REQUEST_CHANGES",
    summary: "Verdict: fix 1 first.",
    findings: [finding],
  };
  const sent = [];
  const posted = await deliverReview(
    review,
    [runeFile],
    sha,
    async (payload) => {
      sent.push(payload);
      return { ok: sent.length > 1, status: sent.length > 1 ? 200 : 422 };
    },
  );
  assert.equal(sent.length, 2);
  assert.equal(sent[0].event, "REQUEST_CHANGES");
  assert.equal(sent[0].commit_id, sha);
  assert.equal(sent[0].comments.length, 1);
  assert.equal(sent[1].comments, undefined);
  assert.equal(sent[1].event, "REQUEST_CHANGES");
  assert.match(sent[1].body, /Len counts bytes, not runes/);
  assert.match(sent[1].body, /\*\*Actionable comments posted: 0\*\*/);
  assert.equal(posted.comments.length, 0);
  assert.deepEqual(review.findings, [finding]);
});


test("omitted empty arrays are valid but explicit malformed fields are rejected", () => {
 const contract = { source: "pr_body", issues: [], pr_body: "No behavior change." };
 for (const role of ["technical", "requirements"]) {
  assert.equal(evaluateReview(role, { sha, summary: "Aligned." }, contract, sha).event, "APPROVE");
  assert.throws(() => evaluateReview(role, { sha, summary: "Aligned.", findings: null }, contract, sha), /malformed/);
 }
 const linear = { source: "linear", issues: [{ id: "DREAM-1", description: "No criteria." }], pr_body: "" };
 const result = evaluateReview("requirements", { sha, summary: "No acceptance criteria.", linear_issue_has_no_acceptance_criteria: true }, linear, sha);
 assert.equal(result.event, "REQUEST_CHANGES");
 assert.deepEqual(result.fixer_findings, []);
 assert.throws(() => evaluateReview("requirements", { sha, summary: "Aligned.", acceptance_results: null }, contract, sha), /malformed/);
});

test("the agent cannot write workflow control files or inherit unrelated credentials", () => {
 const source = { PATH: "/bin", GITHUB_ENV: "/env", GITHUB_OUTPUT: "/output", GITHUB_PATH: "/path", GITHUB_STEP_SUMMARY: "/summary", GH_TOKEN: "github", ACTIONS_RUNTIME_TOKEN: "runtime", PRIVATE_KEY: "private", ROUTEME_LLM_API_KEY: "model", EXA_API_KEY: "search", SUBMIT_REVIEW_PATH: "/result", REVIEW_SHA: sha, GOPRIVATE: "github.com/routemesh/*", TIKTOKEN_CACHE_DIR: "/cache" };
 assert.deepEqual(agentEnvironment(source), { PATH: "/bin", ROUTEME_LLM_API_KEY: "model", EXA_API_KEY: "search", SUBMIT_REVIEW_PATH: "/result", REVIEW_SHA: sha, GOPRIVATE: "github.com/routemesh/*", TIKTOKEN_CACHE_DIR: "/cache" });
 assert.equal(source.GITHUB_ENV, "/env");
});

test("automatic fixes cannot weaken repository validation entrypoints", () => {
 const review = { sha, summary: "Fix", commands: COMMANDS.map(command => ({ command, exit_code: 0 })) };
 for (const path of ["Justfile", "JUSTFILE", ".npmrc", "nested/.npmrc", "npm-shrinkwrap.json", "nested/npm-shrinkwrap.json", "node_modules/.bin/tsc", "nested/node_modules/tool/index.js", ".venv/bin/python", "vendor/modules.txt", ".env", ".env.local", ".env.example.local", "package-lock.json", "tsconfig.json", "tsconfig.build.json", "scripts/test-cms.ts", "tools/render.py", "package.json", "pyproject.toml", "pytest.ini", "tox.ini", ".golangci.yml"]) assert.equal(validateFix({ review, sha, headSha: sha, paths: [path] }), 4, path);
 for (const path of [".env.example", "config/.env.example"]) assert.equal(validateFix({ review, sha, headSha: sha, paths: [path] }), 0, path);
});

 test("smart rejects a hidden null xhigh mapping", () => {
  assert.throws(() => smartModel({data:[{model_name:"smart",model_info:{max_input_tokens:100,max_output_tokens:10,pi:{thinking_level_map:{xhigh:null}}}}]}), /xhigh/);
 });
