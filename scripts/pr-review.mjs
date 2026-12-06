#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const MARKER = "<!-- routemesh-pr-review-attempts -->";
const LINEAR_URL = "https://api.linear.app/graphql";
const MODEL_INFO_URL = "https://llm.routeme.sh/v1/model/info";
const BASE_URL = "https://llm.routeme.sh/v1";
export const COMMANDS = ["npm run typecheck", "npm test", "npm run build", "node --test test/pr-review*.mjs"];
const DENIED =
  /(^|\/)\.github\/workflows\/|(^|\/)\.agents\/|(^|\/)\.github\/actions\/review-tools\/|(^|\/)scripts\/pr-review\.mjs|(^|\/)AGENTS\.md$|(^|\/)test\/pr-review[^/]*\.mjs$|(^|\/)[Jj][Uu][Ss][Tt][Ff][Ii][Ll][Ee]$|(^|\/)package\.json$|(^|\/)pyproject\.toml$|(^|\/)(pytest|tox)\.ini$|(^|\/)\.golangci\.[^/]+$|(^|\/)scripts\/|(^|\/)tools\/|(^|\/)package-lock\.json$|(^|\/)tsconfig[^/]*\.json$|(^|\/)\.npmrc$|(^|\/)npm-shrinkwrap\.json$|(^|\/)(node_modules|\.venv|venv|vendor)(\/|$)|(^|\/)\.env(\.(?!example$)[^/]*)?$|workflow-policy|workflow_policy/;

// Stop the harness without including credentials in the error.
function fail(message) {
  console.error(message);
  process.exit(1);
}

// Accept JSON objects while excluding arrays and null.
function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Require a nonblank string for structured result fields.
function nonEmpty(value) {
  return typeof value === "string" && value.trim().length > 0;
}

// Extract distinct RouteMesh issue identifiers without matching embedded words.
export function issueIds(value) {
  const text = String(value ?? "");
  const ids = [];
  const seen = new Set();
  for (const match of text.matchAll(/DREAM-\d+/gi)) {
    const id = match[0].toUpperCase();
    const previous = match.index > 0 ? text[match.index - 1] : "";
    if (previous && /[A-Za-z0-9]/.test(previous)) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

// Prefer branch issues, then body issues, then the PR description itself.
export function selectIssues(branch, body) {
  const fromBranch = issueIds(branch);
  if (fromBranch.length > 0) return { source: "linear", ids: fromBranch };
  const fromBody = issueIds(body);
  if (fromBody.length > 0) return { source: "linear", ids: fromBody };
  return { source: "pr_body", ids: [] };
}

// Load selected issue descriptions without CMP-specific inheritance.
export function issuesFor(selectedIds, byId) {
  return selectedIds.map((id) => {
    const issue = byId.get(id);
    if (!issue) throw new Error(`missing Linear issue ${id}`);
    return {
      id: issue.id,
      title: issue.title,
      url: issue.url,
      description: issue.description ?? "",
    };
  });
}

// Preserve the source requirements for exact-quote validation.
export function buildContract({ source, prBody, selectedIds, byId }) {
  if (source === "pr_body") return { source, issues: [], pr_body: prBody };
  return {
    source: "linear",
    issues: issuesFor(selectedIds, byId),
    pr_body: prBody,
  };
}

// Check that a finding quotes the selected contract verbatim.
function quoted(contract, requirement) {
  const quote = requirement.trim();
  if (contract.source === "pr_body") return contract.pr_body.includes(quote);
  return contract.issues.some((issue) => issue.description.includes(quote));
}

// Normalize a repository path and an inclusive changed-line range.
export function parseLocation(value) {
  if (!nonEmpty(value)) return null;
  const match = /^(.*?):L?(\d+)(?:-L?(\d+))?$/.exec(value.trim());
  if (!match) return null;
  const path = match[1].trim().replace(/^\.\//, "").replace(/^\/+/, "");
  const start = Number(match[2]);
  const end = match[3] === undefined ? start : Number(match[3]);
  if (
    !path ||
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 1 ||
    end < 1
  )
    return null;
  return start <= end ? { path, start, end } : { path, start: end, end: start };
}

// Map review severity to the existing inline comment format.
function commentHeader(level) {
  if (level === "Must fix" || level === "MUST_FIX")
    return "_⚠️ Potential issue_ | _🟠 Major_";
  if (level === "Should fix" || level === "SUGGESTION")
    return "_🛠️ Refactor suggestion_ | _🟡 Minor_";
  return "_🧹 Nitpick_";
}

// Quote contract text safely in a Markdown review.
function blockquote(text) {
  return text
    .trim()
    .split(/\r?\n/)
    .map((line) => `> ${line}`.trimEnd())
    .join("\n");
}

// Join the structured technical explanation into readable text.
function prose(finding) {
  const parts = [finding.problem, finding.fix, finding.detail]
    .filter(nonEmpty)
    .map((part) => part.trim());
  if (parts.length === 0) return "";
  if (parts.every((part) => !part.includes("\n"))) return parts.join(" ");
  return parts.join("\n\n");
}

// Format one finding for a changed-line comment.
function formatInline(finding) {
  const parts = [commentHeader(finding.level), `**${finding.title.trim()}**`];
  if (nonEmpty(finding.requirement))
    parts.push(blockquote(finding.requirement));
  const text = prose(finding);
  if (text) parts.push(text);
  return parts.join("\n\n");
}

// Keep findings outside the diff visible in the review body.
function formatOutside(finding) {
  const parts = [`**${finding.level}** ${finding.title.trim()}`];
  if (nonEmpty(finding.requirement))
    parts.push(blockquote(finding.requirement));
  const text = prose(finding);
  if (text) parts.push(text);
  return parts.join("\n\n");
}

// Limit blocking reviews and remediation to must-fix findings.
function isMajor(level) {
  return level === "Must fix" || level === "MUST_FIX";
}

// Combine the verdict with findings that cannot be posted inline.
function formatBody(summary, outside, posted, notes = []) {
  const parts = [
    String(summary ?? "").trim(),
    `**Actionable comments posted: ${posted}**`,
  ];
  if (outside.length > 0) {
    parts.push(
      `<details>\n<summary>Outside diff range (${outside.length})</summary>\n\n${outside.map(formatOutside).join("\n\n")}\n\n</details>`,
    );
  }
  if (notes.length > 0) {
    parts.push(
      `<details>\n<summary>Notes (${notes.length})</summary>\n\n${notes.map(formatOutside).join("\n\n")}\n\n</details>`,
    );
  }
  return `${parts.join("\n\n")}\n`;
}

// Read changed-line ranges from a unified diff.
function rightSideHunks(patch) {
  const hunks = [];
  if (!nonEmpty(patch)) return hunks;
  let hunk = null;
  let line = 0;
  for (const rawLine of patch.split(/\n/)) {
    const raw = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const header = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(raw);
    if (header) {
      hunk = { lines: new Set() };
      hunks.push(hunk);
      line = Number(header[1]);
      continue;
    }
    if (!hunk || raw.startsWith("-") || raw.startsWith("\\")) continue;
    if (raw.startsWith("+") || raw.startsWith(" ")) {
      hunk.lines.add(line);
      line += 1;
    }
  }
  return hunks;
}

// Index changed-line ranges by repository path.
function hunksByPath(files) {
  const map = new Map();
  for (const file of files ?? []) {
    if (!nonEmpty(file?.filename)) continue;
    map.set(file.filename, rightSideHunks(file.patch));
  }
  return map;
}

// Find a valid changed-line target for an inline finding.
function commentTarget(finding, hunks) {
  const parsed = parseLocation(finding?.location);
  if (!parsed) return null;
  const fileHunks = hunks.get(parsed.path);
  if (!fileHunks || fileHunks.length === 0) return null;
  const startHunk = fileHunks.find((hunk) => hunk.lines.has(parsed.start));
  const endHunk = fileHunks.find((hunk) => hunk.lines.has(parsed.end));
  if (startHunk && startHunk === endHunk)
    return { path: parsed.path, start: parsed.start, end: parsed.end };
  for (let line = parsed.start; line <= parsed.end; line += 1) {
    if (fileHunks.some((hunk) => hunk.lines.has(line)))
      return { path: parsed.path, start: line, end: line };
  }
  return null;
}

// Convert a finding into the GitHub review comment schema.
function toComment(finding, target) {
  const comment = {
    path: target.path,
    body: formatInline(finding),
    line: target.end,
    side: "RIGHT",
  };
  if (target.start !== target.end) {
    comment.start_line = target.start;
    comment.start_side = "RIGHT";
  }
  return comment;
}

// Separate inline findings from findings that belong in the review body.
export function placeReview(
  summary,
  findings,
  files,
  event = "REQUEST_CHANGES",
) {
  if (event === "APPROVE") {
    const notes = (findings ?? []).filter(
      (finding) => !isMajor(finding?.level),
    );
    return { body: formatBody(summary, [], 0, notes), comments: [] };
  }
  const hunks = hunksByPath(files);
  const comments = [];
  const outside = [];
  const advisory = (findings ?? []).filter(
    (finding) => !isMajor(finding?.level),
  );
  for (const finding of findings ?? []) {
    if (!isMajor(finding?.level)) continue;
    const target = commentTarget(finding, hunks);
    if (!target) {
      outside.push(finding);
      continue;
    }
    comments.push(toComment(finding, target));
  }
  return {
    body: formatBody(summary, outside, comments.length, advisory),
    comments,
  };
}

// Resolve only review threads explicitly identified as fixed.
export function threadsToResolve(findings, threads) {
  const titles = (findings ?? [])
    .map((finding) => finding?.title?.trim())
    .filter(Boolean);
  const ids = [];
  for (const thread of threads ?? []) {
    if (!thread?.id || thread.isResolved) continue;
    const body = (thread.comments?.nodes ?? [])
      .map((comment) => comment?.body ?? "")
      .join("\n");
    if (titles.some((title) => body.includes(`**${title}**`)))
      ids.push(thread.id);
  }
  return ids;
}

// Bind a GitHub review to the exact reviewed commit.
function reviewPayload(sha, event, placed) {
  return {
    commit_id: sha,
    event,
    body: placed.body,
    ...(placed.comments.length > 0 ? { comments: placed.comments } : {}),
  };
}

// GitHub rejects the whole review when one comment is off the diff, so the retry carries those findings in the body.
// Retry rejected inline locations by folding findings into the body.
export async function deliverReview(review, files, sha, send) {
  const findings = Array.isArray(review?.findings) ? review.findings : [];
  const summary = typeof review?.summary === "string" ? review.summary : "";
  const placed = placeReview(summary, findings, files, review?.event);
  const first = await send(reviewPayload(sha, review?.event, placed));
  if (first?.ok) return placed;
  if (Number(first?.status) === 422 && placed.comments.length > 0) {
    const folded = placeReview(summary, findings, []);
    const second = await send(reviewPayload(sha, review?.event, folded));
    if (second?.ok) return folded;
    throw new Error(
      `GitHub POST review failed with HTTP ${second?.status ?? "unknown"}`,
    );
  }
  throw new Error(
    `GitHub POST review failed with HTTP ${first?.status ?? "unknown"}`,
  );
}

// Validate role output, contract quotes and the reviewed commit.
export function evaluateReview(role, review, contract, sha, files) {
  if (isObject(review)) {
    const { findings = [], acceptance_results = [] } = review;
    review = { ...review, findings, acceptance_results };
  }
  if (
    !isObject(review) ||
    review.sha !== sha ||
    !nonEmpty(review.summary) ||
    !Array.isArray(review.findings)
  ) {
    throw new Error("malformed review");
  }
  if (role === "requirements") {
    const noAcceptance =
      contract.source === "linear" &&
      contract.issues.length > 0 &&
      review.linear_issue_has_no_acceptance_criteria === true;
    if (!Array.isArray(review.acceptance_results))
      throw new Error("malformed review");
    for (const finding of review.findings) {
      if (
        !["MUST_FIX", "SUGGESTION", "INFO"].includes(finding?.level) ||
        !nonEmpty(finding.title)
      ) {
        throw new Error("malformed requirements finding");
      }
      if (
        (finding.level === "MUST_FIX" || finding.level === "SUGGESTION") &&
        !nonEmpty(finding.requirement)
      ) {
        throw new Error("requirements finding is missing a quote");
      }
      if (
        nonEmpty(finding.requirement) &&
        !quoted(contract, finding.requirement)
      ) {
        throw new Error("requirements finding does not quote the contract");
      }
    }
    const mustFix = review.findings.filter(
      (finding) => finding.level === "MUST_FIX",
    );
    for (const result of review.acceptance_results) {
      if (result?.result !== "missing" && result?.result !== "partial")
        continue;
      const quote = String(result.quote ?? "").trim();
      const matched = mustFix.some(
        (finding) => String(finding?.requirement ?? "").trim() === quote,
      );
      if (!matched)
        throw new Error(
          "acceptance results record missing work without a MUST_FIX",
        );
    }
    const event =
      mustFix.length > 0 || noAcceptance ? "REQUEST_CHANGES" : "APPROVE";
    const placed = placeReview(
      review.summary,
      review.findings,
      files ?? [],
      event,
    );
    return {
      event,
      summary: review.summary.trim(),
      findings: review.findings,
      body: placed.body,
      comments: placed.comments,
      fixer_findings: mustFix,
      linear_issue_has_no_acceptance_criteria: noAcceptance,
      acceptance_results: review.acceptance_results,
    };
  }
  for (const finding of review.findings) {
    if (
      !["Must fix", "Should fix", "Nice to have"].includes(finding?.level) ||
      !nonEmpty(finding.title)
    ) {
      throw new Error("malformed technical finding");
    }
    for (const field of ["what", "problem", "fix", "if_skip"]) {
      if (!nonEmpty(finding[field]))
        throw new Error(`technical finding is missing ${field}`);
    }
    if (finding.location != null && typeof finding.location !== "string") {
      throw new Error("technical finding is missing location");
    }
  }
  const mustFix = review.findings.filter(
    (finding) => finding.level === "Must fix",
  );
  const event = mustFix.length > 0 ? "REQUEST_CHANGES" : "APPROVE";
  const placed = placeReview(
    review.summary,
    review.findings,
    files ?? [],
    event,
  );
  return {
    event,
    summary: review.summary.trim(),
    findings: review.findings,
    body: placed.body,
    comments: placed.comments,
    fixer_findings: mustFix,
    linear_issue_has_no_acceptance_criteria: false,
  };
}

// Collect blocking findings unless the PR has spent its two attempts.
export function planFix({ requirements, technical, attempts }) {
  if (attempts >= 2) return { run: false, reason: "attempt-cap", findings: [] };
  const findings = [
    ...(requirements?.fixer_findings ?? []),
    ...(technical?.fixer_findings ?? []),
  ];
  if (findings.length === 0) {
    const reason = requirements?.linear_issue_has_no_acceptance_criteria
      ? "no-acceptance-criteria"
      : "none";
    return { run: false, reason, findings: [] };
  }
  return { run: true, reason: "findings", findings };
}

// Require the expected successful gates and reject protected file edits.
export function validateFix({ review, sha, headSha, paths }) {
  if (headSha !== sha) return 2;
  if (
    !isObject(review) ||
    review.sha !== sha ||
    !nonEmpty(review.summary) ||
    !Array.isArray(review.commands)
  )
    return 3;
  if (review.commands.length !== COMMANDS.length) return 3;
  for (let i = 0; i < COMMANDS.length; i += 1) {
    const command = review.commands[i];
    if (command?.command !== COMMANDS[i] || command?.exit_code !== 0) return 3;
  }
  for (const file of paths) {
    if (DENIED.test(file)) return 4;
  }
  return 0;
}

// Build pi model metadata from the gateway catalog, requiring xhigh support.
export function smartModel(payload) {
  if (!Array.isArray(payload?.data))
    throw new Error("fleet catalog is missing data");
  let smart;
  for (const entry of payload.data) {
    if (entry?.model_name !== "smart") continue;
    const info = entry.model_info ?? {};
    const pi = info.pi ?? {};
    if (pi.hidden === true) continue;
    const maxInput = info.max_input_tokens;
    const maxTokens = info.max_output_tokens;
    if (
      !Number.isInteger(maxInput) ||
      maxInput <= 0 ||
      !Number.isInteger(maxTokens) ||
      maxTokens <= 0
    ) {
      throw new Error("smart is missing token limits");
    }
    const thinkingLevelMap = { ...(pi.thinking_level_map ?? {}) };
    if (!("off" in thinkingLevelMap) && "false" in thinkingLevelMap) {
      thinkingLevelMap.off = thinkingLevelMap.false;
      delete thinkingLevelMap.false;
    }
    const model = {
      id: "smart",
      name: pi.name || "smart",
      api: "openai-completions",
      baseUrl: BASE_URL,
      reasoning: info.supports_reasoning === true,
      thinkingLevelMap,
      input: info.supports_vision === true ? ["text", "image"] : ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: maxInput + maxTokens,
      maxTokens,
      ...(pi.compat ? { compat: pi.compat } : {}),
    };
    if (
      smart &&
      JSON.stringify(smart.thinkingLevelMap) !==
        JSON.stringify(model.thinkingLevelMap)
    ) {
      throw new Error("smart metadata disagrees");
    }
    smart = smart
      ? {
          ...model,
          contextWindow: Math.min(smart.contextWindow, model.contextWindow),
        }
      : model;
  }
  if (!smart) throw new Error("fleet catalog is missing smart");
  if (typeof smart.thinkingLevelMap?.xhigh !== "string")
    throw new Error("smart is missing thinkingLevelMap.xhigh");
  return {
    providers: {
      "routeme-llm": {
        baseUrl: BASE_URL,
        api: "openai-completions",
        apiKey: "$ROUTEME_LLM_API_KEY",
        models: [smart],
      },
    },
  };
}

// Read named command arguments without evaluating shell text.
function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (!key.startsWith("--")) continue;
    out[key.slice(2)] = argv[i + 1];
    i += 1;
  }
  return out;
}

// Read one structured harness artifact.
function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

// Write a structured artifact with a terminating newline.
function writeJson(file, value) {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

// Call GitHub with a scoped step token without logging its value.
async function githubResult(pathname, { method = "GET", body } = {}) {
  const token = process.env.GH_TOKEN;
  if (!token) fail("GH_TOKEN is empty");
  const response = await fetch(`https://api.github.com${pathname}`, {
    method,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "user-agent": "routemesh-pr-review",
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  if (response.status !== 204) {
    const text = await response.text();
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
  }
  return { ok: response.ok, status: response.status, data };
}

// Require a successful GitHub REST response.
async function github(pathname, options) {
  const result = await githubResult(pathname, options);
  if (!result.ok)
    fail(
      `GitHub ${options?.method ?? "GET"} ${pathname} failed with HTTP ${result.status}`,
    );
  return result.data;
}

// Require a successful GitHub GraphQL response.
async function graphql(query, variables) {
  const token = process.env.GH_TOKEN;
  if (!token) fail("GH_TOKEN is empty");
  const response = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "user-agent": "routemesh-pr-review",
    },
    body: JSON.stringify({ query, variables }),
  });
  const payload = await response.json();
  if (!response.ok || payload.errors?.length) {
    const message =
      payload.errors
        ?.map((error) => error.message)
        .filter(Boolean)
        .join("; ") ?? "";
    fail(
      `GitHub GraphQL failed with HTTP ${response.status}${message ? `: ${message}` : ""}`,
    );
  }
  return payload.data;
}

// Load review threads for explicit fixer-result matching.
async function reviewThreads() {
  const [owner, name] = String(process.env.GITHUB_REPOSITORY ?? "").split("/");
  const number = Number(process.env.PR_NUMBER);
  const data = await graphql(
    `
      query ($owner: String!, $name: String!, $number: Int!) {
        repository(owner: $owner, name: $name) {
          pullRequest(number: $number) {
            reviewThreads(first: 100) {
              nodes {
                id
                isResolved
                comments(first: 10) {
                  nodes {
                    body
                  }
                }
              }
            }
          }
        }
      }
    `,
    { owner, name, number },
  );
  return data?.repository?.pullRequest?.reviewThreads?.nodes ?? [];
}

// Resolve only the selected GitHub thread identifiers.
async function resolveThreads(ids) {
  for (const id of ids) {
    await graphql(
      `
        mutation ($id: ID!) {
          resolveReviewThread(input: { threadId: $id }) {
            thread {
              isResolved
            }
          }
        }
      `,
      { id },
    );
  }
}

// Load paginated PR diffs for inline review placement.
async function pullFiles() {
  const repo = process.env.GITHUB_REPOSITORY;
  const number = process.env.PR_NUMBER;
  const files = [];
  for (let page = 1; page <= 20; page += 1) {
    const batch = await github(
      `/repos/${repo}/pulls/${number}/files?per_page=100&page=${page}`,
    );
    if (!Array.isArray(batch) || batch.length === 0) break;
    files.push(...batch);
    if (batch.length < 100) break;
  }
  return files;
}

// Post a validated review through the role-specific app.
async function postReview(payload) {
  return githubResult(
    `/repos/${process.env.GITHUB_REPOSITORY}/pulls/${process.env.PR_NUMBER}/reviews`,
    {
      method: "POST",
      body: payload,
    },
  );
}

// Read the live head and eligibility immediately before writes.
async function pullRequest() {
  const repo = process.env.GITHUB_REPOSITORY;
  const number = process.env.PR_NUMBER;
  const pull = await github(`/repos/${repo}/pulls/${number}`);
  return {
    sha: pull.head.sha,
    draft: pull.draft === true,
    state: pull.state,
    manualReviewOnly: (pull.labels ?? []).some(
      (label) => label.name === "manual-review-only",
    ),
  };
}

// Read only attempt counters authored by the configured fixer app.
async function attemptComment() {
  const slug = process.env.PR_REVIEW_FIXER_APP_SLUG;
  if (!slug) fail("PR_REVIEW_FIXER_APP_SLUG is empty");
  const login = `${slug}[bot]`;
  const repo = process.env.GITHUB_REPOSITORY;
  const number = process.env.PR_NUMBER;
  const matches = [];
  for (let page = 1; page <= 20; page += 1) {
    const batch = await github(
      `/repos/${repo}/issues/${number}/comments?per_page=100&page=${page}`,
    );
    if (!Array.isArray(batch) || batch.length === 0) break;
    matches.push(
      ...batch.filter(
        (comment) =>
          comment?.user?.login === login &&
          typeof comment.body === "string" &&
          comment.body.includes(MARKER),
      ),
    );
    if (batch.length < 100) break;
  }
  matches.sort((left, right) =>
    String(right.updated_at).localeCompare(String(left.updated_at)),
  );
  return matches[0] ?? null;
}

// Reject malformed attempt counters rather than resetting their limit.
export function parseAttempts(body) {
  if (!body || !String(body).includes(MARKER)) return { count: 0, pending: "" };
  const lines = String(body)
    .slice(String(body).indexOf(MARKER) + MARKER.length)
    .trim()
    .split(/\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!/^\d+$/.test(lines[0] ?? "") || lines.length > 2)
    throw new Error("attempt comment is malformed");
  if (!lines[1]) return { count: Number(lines[0]), pending: "" };
  const pending = /^pending ([0-9a-f]{40})$/.exec(lines[1]);
  if (!pending) throw new Error("attempt comment is malformed");
  return { count: Number(lines[0]), pending: pending[1] };
}

// A pending sha counts only when that commit is the live head. Anything else is a moved or rejected push.
// Count a pending push only when its commit became the live head.
export function settleAttempts(state, liveSha) {
  if (!state.pending) return { count: state.count, pending: "" };
  if (state.pending === liveSha) return { count: state.count + 1, pending: "" };
  return { count: state.count, pending: "" };
}

// Persist the candidate before pushing so cancellation can be reconciled.
export function holdAttempt(state, candidate) {
  return { count: state.count, pending: candidate };
}

// Encode the fixer-owned attempt comment.
function formatAttempts(state) {
  const pending = state.pending ? `\npending ${state.pending}` : "";
  return `${MARKER}\n${state.count}${pending}\n`;
}

// Prefer the merge base to exclude unrelated target-branch changes.
export function diffBase(env) {
  return env.MERGE_BASE_SHA || env.BASE_SHA || "";
}

// Describe the role task and the exact required final-tree gates.
function piMessage(kind) {
  const base = diffBase(process.env);
  const sha = process.env.REVIEW_SHA;
  if (kind === "requirements") {
    return `Read the contract file at ${process.env.CONTRACT_FILE}.\n\nReview the diff between ${base} and ${sha} with: git diff ${base} ${sha}\n\nCall submit_review exactly once.`;
  }
  if (kind === "technical") {
    return `Review the diff between ${base} and ${sha} with: git diff ${base} ${sha}\n\nCall submit_review exactly once.`;
  }
  return `Read the findings file at ${process.env.PLAN_FILE}.\n\nFix only those findings. Before calling submit_review, run every required gate command once more on the final tree: ${COMMANDS.join("; ")}. Do not commit or push. Call submit_review exactly once with their exit codes.`;
}

// Keep model/search credentials while removing workflow control files and other secrets.
export function agentEnvironment(source) {
  const env = { ...source };
  const keep = new Set([
    "EXA_API_KEY", "ROUTEME_LLM_API_KEY", "REVIEW_SHA", "SUBMIT_REVIEW_PATH",
    "PI_CODING_AGENT_DIR", "GOPRIVATE", "TIKTOKEN_CACHE_DIR",
  ]);
  const controls = new Set(["GITHUB_ENV", "GITHUB_OUTPUT", "GITHUB_PATH", "GITHUB_STEP_SUMMARY"]);
  for (const key of Object.keys(env)) {
    if (controls.has(key) || (!keep.has(key) && /TOKEN|SECRET|PASSWORD|PRIVATE|KEY|CREDENTIAL/i.test(key))) delete env[key];
  }
  return env;
}

// Run the pinned agent with only its role tools and model/search credentials.
function runPi() {
  const tools = process.env.PI_TOOLS ?? "";
  if (!tools.split(",").includes("submit_review"))
    fail("pi tools must include submit_review");
  const env = agentEnvironment(process.env);
  const result = spawnSync(
    process.env.PI_BIN,
    [
      "--print",
      "--mode",
      "text",
      "--provider",
      "routeme-llm",
      "--model",
      "smart",
      "--thinking",
      "xhigh",
      "--no-session",
      "--no-skills",
      "--no-context-files",
      "--no-approve",
      "--no-extensions",
    "--no-mcp",
      "--extension",
      process.env.SUBMIT_EXTENSION,
      "--extension",
      process.env.EXA_EXTENSION,
      "--append-system-prompt",
      process.env.BOUNDARIES,
      "--append-system-prompt",
      process.env.ROLE_PROMPT,
      "--tools",
      tools,
      piMessage(process.env.PI_KIND),
    ],
    { cwd: process.env.PI_CWD, env, stdio: "inherit" },
  );
  if (result.status !== 0)
    process.exit(result.status === null ? 1 : result.status);
}

// Import and validate the exact artifact before any candidate code executes.
 export function prepareCandidate({ directory }) {
   const sha = process.env.REVIEW_SHA;
   const result = readJson(`${directory}/outcome.json`);
   if (result.status !== "success") throw new Error("fixer did not succeed");
   if (result.noChanges === true) {
     const review = readJson(`${directory}/submit_review.json`);
     if (validateFix({ review, sha, headSha: sha, paths: [] }) !== 0)
       throw new Error("invalid no-change result");
     return { noChanges: true };
   }
   const candidate = result.candidate;
   if (!/^[0-9a-f]{40}$/.test(candidate ?? "")) throw new Error("invalid candidate sha");
   const git = (args, extra = {}) => {
    const child = spawnSync(
      "git",
      ["-c", "core.hooksPath=/dev/null", "-C", process.env.PR_CWD, ...args],
      {
        encoding: "utf8",
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...extra },
      },
    );
    if (child.status !== 0) throw new Error(`git ${args[0]} failed`);
    return child.stdout.trim();
  };
  let review;
  {
    git([
      "fetch",
      "--no-tags",
      `${directory}/candidate.bundle`,
      "HEAD:refs/review-candidate",
    ]);
    if (
      git(["rev-parse", "refs/review-candidate"]) !== candidate ||
      git(["rev-parse", `${candidate}^`]) !== sha ||
      git(["rev-list", "--parents", "-n", "1", candidate]).split(" ").length !==
        2
    )
      throw new Error("candidate must be one child of the reviewed commit");
    const paths = git([
      "diff",
      "--no-renames",
      "--name-only",
      "-z",
      sha,
      candidate,
    ])
      .split("\0")
      .filter(Boolean);
    review = readJson(`${directory}/submit_review.json`);
    if (validateFix({ review, sha, headSha: sha, paths }) !== 0)
      throw new Error("candidate failed policy validation");
  }
  return { candidate, review, git };
 }

 // Validate candidate Git objects and publish without executing PR code.
export async function publishCandidate({ directory, planFile }) {
  const repo = process.env.GITHUB_REPOSITORY;
  const number = process.env.PR_NUMBER;
  const sha = process.env.REVIEW_SHA;
  const pull = await pullRequest();
  if (
    pull.sha !== sha ||
    pull.draft ||
    pull.state !== "open" ||
    pull.manualReviewOnly
  ) {
    console.log(
      "pull request moved or is no longer eligible; no attempt consumed",
    );
    return;
  }
  const comment = await attemptComment();
  const state = settleAttempts(parseAttempts(comment?.body), pull.sha);
  if (state.count >= 2) {
    console.log("attempt cap reached");
    return;
  }
  const addAttempt = async () => {
    const body = formatAttempts({ count: state.count + 1, pending: "" });
    if (comment)
      await github(`/repos/${repo}/issues/comments/${comment.id}`, {
        method: "PATCH",
        body: { body },
      });
    else
      await github(`/repos/${repo}/issues/${number}/comments`, {
        method: "POST",
        body: { body },
      });
  };
  let result;
  try {
    result = readJson(`${directory}/outcome.json`);
  } catch {
    result = null;
  }
  // Setup failures, missing results, and gate failures are failed attempts too.
  if (
    result?.status !== "success" ||
    process.env.REMEDIATION_RESULT !== "success"
  ) {
    await addAttempt();
    throw new Error(
      "fixer failed or produced no valid result; attempt consumed",
    );
  }
  let prepared;
   try {
     prepared = prepareCandidate({ directory });
   } catch (error) {
     await addAttempt();
     throw error;
   }
   if (prepared.noChanges) {
     console.log("fixer made no edits");
     return;
   }
   const { candidate, review, git } = prepared;
   const live = await pullRequest();
  if (
    live.sha !== sha ||
    live.draft ||
    live.state !== "open" ||
    live.manualReviewOnly
  ) {
    console.log(
      "pull request moved or is no longer eligible; no attempt consumed",
    );
    return;
  }
  const pendingBody = formatAttempts(holdAttempt(state, candidate));
  let commentId = comment?.id;
  if (commentId)
    await github(`/repos/${repo}/issues/comments/${commentId}`, {
      method: "PATCH",
      body: { body: pendingBody },
    });
  else
    commentId = (
      await github(`/repos/${repo}/issues/${number}/comments`, {
        method: "POST",
        body: { body: pendingBody },
      })
    ).id;
  let pushed = false;
  try {
    const token = Buffer.from(
      `x-access-token:${process.env.GH_TOKEN}`,
    ).toString("base64");
    git(
      [
        "push",
        `https://github.com/${repo}.git`,
        `${candidate}:refs/heads/${process.env.HEAD_REF}`,
      ],
      {
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
        GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${token}`,
      },
    );
    pushed = true;
  } catch {
    /* Read live state before deciding whether a rejected push counts. */
  }
  const landed = await pullRequest();
  // An accepted fast-forward push counts even while the PR API is stale.
  const published = pushed || landed.sha === candidate;
  const next = published
    ? { count: state.count + 1, pending: "" }
    : landed.sha !== sha
      ? { count: state.count, pending: "" }
      : { count: state.count + 1, pending: "" };
  await github(`/repos/${repo}/issues/comments/${commentId}`, {
    method: "PATCH",
    body: { body: formatAttempts(next) },
  });
  if (published) {
    const plan = readJson(planFile);
    await resolveThreads(
      threadsToResolve(plan.findings, await reviewThreads()),
    );
    console.log("published validated remediation");
    return;
  }
  if (landed.sha !== sha) {
    console.log("head moved; no attempt consumed");
    return;
  }
  throw new Error("push failed; attempt consumed");
}

// Dispatch the trusted harness commands used by the workflow.
async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const flag = args(rest);
  if (command === "contract") {
    const body = readFileSync(flag["body-file"], "utf8");
    const selected = selectIssues(flag.branch, body);
    let contract;
    try {
      if (selected.source === "pr_body") {
        contract = buildContract({
          source: "pr_body",
          prBody: body,
          selectedIds: [],
          byId: new Map(),
        });
      } else {
        const ids = [...selected.ids];
        const token = process.env.PR_REVIEW_LINEAR_TOKEN;
        if (!token) throw new Error("PR_REVIEW_LINEAR_TOKEN is empty");
        const byId = new Map();
        for (const id of ids) {
          const response = await fetch(LINEAR_URL, {
            method: "POST",
            headers: {
              accept: "application/json",
              "content-type": "application/json",
              authorization: token,
            },
            body: JSON.stringify({
              query:
                "query Issue($id: String!) { issue(id: $id) { identifier title url description } }",
              variables: { id },
            }),
          });
          if (!response.ok) throw new Error(`Linear HTTP ${response.status}`);
          const payload = await response.json();
          if (payload.errors?.length || !payload.data?.issue)
            throw new Error(`Linear issue ${id} failed`);
          const issue = payload.data.issue;
          byId.set(id, {
            id: String(issue.identifier ?? id).toUpperCase(),
            title: issue.title ?? "",
            url: issue.url ?? "",
            description: issue.description ?? "",
          });
        }
        contract = buildContract({
          source: "linear",
          prBody: body,
          selectedIds: selected.ids,
          byId,
        });
      }
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    }
    writeJson(flag.out, contract);
    return;
  }
  if (command === "validate-review") {
    const contract = readJson(flag.contract);
    let review;
    try {
      review = readJson(flag.file);
      const event = evaluateReview(flag.role, review, contract, flag.sha);
      writeJson(flag.out, event);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    }
    return;
  }
  if (command === "plan") {
    const requirements = readJson(flag.requirements);
    const technical = readJson(flag.technical);
    const plan = planFix({
      requirements,
      technical,
      attempts: Number(flag.attempts),
    });
    writeJson(flag.out, plan);
    if (process.env.GITHUB_OUTPUT)
      appendFileSync(
        process.env.GITHUB_OUTPUT,
        `run=${plan.run ? "true" : "false"}\n`,
      );
    return;
  }
  if (command === "write-models") {
    const key = process.env.ROUTEME_LLM_API_KEY;
    if (!key) fail("ROUTEME_LLM_API_KEY is empty");
    const response = await fetch(MODEL_INFO_URL, {
      headers: { accept: "application/json", authorization: `Bearer ${key}` },
    });
    if (!response.ok) fail(`model info HTTP ${response.status}`);
    writeJson(flag.out, smartModel(await response.json()));
    return;
  }
  if (command === "pi") {
    runPi();
    return;
  }
  if (command === "post") {
    const pull = await pullRequest();
    if (
      pull.sha !== process.env.REVIEW_SHA ||
      pull.draft ||
      pull.state !== "open" ||
      pull.manualReviewOnly
    ) {
      console.log("skipping review write");
      return;
    }
    const review = readJson(process.env.REVIEW_FILE);
    const files = await pullFiles();
    const posted = await deliverReview(
      review,
      files,
      process.env.REVIEW_SHA,
      postReview,
    );
    writeJson(process.env.REVIEW_FILE, {
      ...review,
      body: posted.body,
      comments: posted.comments,
      posted_sha: process.env.REVIEW_SHA,
    });
    return;
  }
  if (command === "attempts") {
    const comment = await attemptComment();
    const current = parseAttempts(comment?.body);
    const live = await pullRequest();
    const next = settleAttempts(current, live.sha);
    if (next.count !== current.count || next.pending !== current.pending) {
      const body = formatAttempts(next);
      if (comment) await github(`/repos/${process.env.GITHUB_REPOSITORY}/issues/comments/${comment.id}`, { method: "PATCH", body: { body } });
      else await github(`/repos/${process.env.GITHUB_REPOSITORY}/issues/${process.env.PR_NUMBER}/comments`, { method: "POST", body: { body } });
    }
    process.stdout.write(String(next.count));
    return;
  }
  if (command === "prepare-candidate") {
     const prepared = prepareCandidate({ directory: flag.directory });
      appendFileSync(process.env.GITHUB_OUTPUT, `candidate=${prepared.candidate ?? ""}\nno_changes=${prepared.noChanges === true}\n`);
     return;
   }
   if (command === "publish-candidate") {
    await publishCandidate({ directory: flag.directory, planFile: flag.plan });
    return;
  }
  if (command === "candidate-commit") {
    const sha = process.env.REVIEW_SHA;
    if (!sha) fail("REVIEW_SHA is empty");
    const git = (args) => {
      const result = spawnSync("git", args, { encoding: "utf8" });
      if (result.status !== 0)
        fail(`git ${args[0]} failed: ${(result.stderr ?? "").trim()}`);
      return result.stdout.trim();
    };
    const head = git(["rev-parse", "HEAD"]);
    if (head !== sha) fail(`head is ${head}, not the reviewed sha`);
    let review = null;
    try {
      review = readJson(process.env.SUBMIT_REVIEW_PATH ?? "");
    } catch {
      review = null;
    }
    // A missing or malformed result consumed the run: exit 5 so the caller
    // records the attempt per the contract ("does not push and consumes one attempt").
    if (validateFix({ review, sha, headSha: sha, paths: [] }) !== 0)
      process.exit(5);
    const summary = String(review.summary).trim();
    git(["add", "-A"]);
    if (spawnSync("git", ["diff", "--cached", "--quiet"]).status === 0)
      process.exit(3);
    const slug = process.env.PR_REVIEW_FIXER_APP_SLUG ?? "";
    if (!slug) fail("PR_REVIEW_FIXER_APP_SLUG is empty");
    git([
      "-c",
      `user.name=${slug}[bot]`,
      "-c",
      `user.email=${slug}[bot]@users.noreply.github.com`,
      "commit",
      "-m",
      summary,
    ]);
    process.stdout.write(`${git(["rev-parse", "HEAD"])}\n`);
    return;
  }
  fail(`unknown command ${command ?? ""}`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) =>
    fail(error instanceof Error ? error.message : String(error)),
  );
}
