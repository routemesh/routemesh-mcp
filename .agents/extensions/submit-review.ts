import { writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Type } from "typebox";

const technicalFinding = Type.Object({
  level: Type.Union([
    Type.Literal("Must fix"),
    Type.Literal("Should fix"),
    Type.Literal("Nice to have"),
  ]),
  title: Type.String(),
  location: Type.Optional(
    Type.String({
      description:
        "Repo-root path and line range on the changed lines, such as internal/runecount/len.go:L4-6. Omit for a whole-PR finding.",
    }),
  ),
  what: Type.String(),
  problem: Type.String(),
  fix: Type.String(),
  if_skip: Type.String(),
});

const requirementsFinding = Type.Object({
  level: Type.Union([
    Type.Literal("MUST_FIX"),
    Type.Literal("SUGGESTION"),
    Type.Literal("INFO"),
  ]),
  title: Type.String(),
  requirement: Type.String({ description: "Exact quote from the contract" }),
  location: Type.Optional(
    Type.String({
      description:
        "Repo-root path and line range on the changed lines, such as internal/runecount/len.go:L4-6. Omit for a whole-PR finding.",
    }),
  ),
  detail: Type.String(),
});

const acceptanceResult = Type.Object({
  id: Type.String(),
  quote: Type.String(),
  result: Type.Union([
    Type.Literal("implemented"),
    Type.Literal("missing"),
    Type.Literal("partial"),
  ]),
  evidence: Type.String(),
});

const parameters = Type.Object({
  summary: Type.String({ description: "Short review or edit summary" }),
  findings: Type.Optional(
    Type.Array(Type.Union([technicalFinding, requirementsFinding]), {
      description: "Technical or requirements findings. Omit for remediation.",
    }),
  ),
  acceptance_results: Type.Optional(
    Type.Array(acceptanceResult, {
      description:
        "One result per acceptance criterion. Requirements review only.",
    }),
  ),
  linear_issue_has_no_acceptance_criteria: Type.Optional(
    Type.Boolean({
      description:
        "Requirements only. True when you decide a loaded Linear issue has no acceptance criteria.",
    }),
  ),
  fixed: Type.Optional(
    Type.Array(Type.Integer(), {
      description:
        "Remediation only. The 1-based numbers of the findings you addressed, in the order the user message listed them.",
    }),
  ),
  commands: Type.Optional(
    Type.Array(
      Type.Object({
        command: Type.String({ minLength: 1 }),
        exit_code: Type.Integer(),
      }),
      {
        description:
          "Remediation only. go build ./..., go vet ./..., and go test ./cmd/... ./internal/..., each with its exit code.",
      },
    ),
  ),
});

function resultPath() {
  const configured = process.env.SUBMIT_REVIEW_PATH?.trim();
  if (configured) return configured;
  return path.join(
    process.env.RUNNER_TEMP || os.tmpdir(),
    "submit_review.json",
  );
}

export default function (pi) {
  pi.registerTool({
    name: "submit_review",
    label: "Submit review",
    description:
      "Submit this role's result once. summary is required. Reviewers send findings. The fixer sends commands with exit codes. There is no path or sha.",
    promptSnippet: "Submit the review result once",
    promptGuidelines: [
      "Call submit_review exactly once, as the last action.",
      "Do not pass a path or sha.",
      "Set linear_issue_has_no_acceptance_criteria only when a loaded Linear issue has no acceptance criteria.",
    ],
    parameters,
    async execute(_toolCallId, params) {
      const sha = process.env.REVIEW_SHA?.trim();
      if (!sha) {
        throw new Error("REVIEW_SHA is unset");
      }

      const body = {
        summary: params.summary,
        ...(params.findings !== undefined ? { findings: params.findings } : {}),
        ...(params.acceptance_results !== undefined
          ? { acceptance_results: params.acceptance_results }
          : {}),
        ...(params.linear_issue_has_no_acceptance_criteria !== undefined
          ? {
              linear_issue_has_no_acceptance_criteria:
                params.linear_issue_has_no_acceptance_criteria,
            }
          : {}),
        ...(params.fixed !== undefined ? { fixed: params.fixed } : {}),
        ...(params.commands !== undefined ? { commands: params.commands } : {}),
        sha,
      };

      try {
        writeFileSync(resultPath(), `${JSON.stringify(body)}\n`, {
          encoding: "utf8",
        });
      } catch {
        throw new Error("Could not write the review result");
      }

      return {
        content: [{ type: "text", text: "Review submitted." }],
        details: { submitted: true },
        terminate: true,
      };
    },
  });
}
