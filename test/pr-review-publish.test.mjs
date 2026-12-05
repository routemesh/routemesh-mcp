import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { COMMANDS, MARKER, publishCandidate } from "../scripts/pr-review.mjs";

// Exercise the publisher against real Git bundles and a local bare remote. Only
// GitHub HTTP is mocked; git's fast-forward and bundle checks are real.
test("publishing requires passing gates, a current head, protected paths and a valid child commit", async (t) => {
  const realGit = spawnSync("which", ["git"], {
    encoding: "utf8",
  }).stdout.trim();
  const cases = [
    { name: "valid candidate pushes exactly once", prepare: true, pushes: 1, count: 1 },
    { name: "an accepted push finishes while the PR API still reports the old head", staleAfterPush: true, pushes: 1, count: 1 },
    {
      name: "a failed job cannot pass off a success artifact",
      trustedFailure: true,
      error: /fixer failed/,
      pushes: 0,
      count: 1,
    },
    {
      name: "a malformed no-change result consumes an attempt",
      noChanges: true,
      badCommands: true,
      error: /invalid no-change result/,
      pushes: 0,
      count: 1,
    },
    {
      name: "failed gate consumes an attempt without a push",
      status: "failure",
      error: /fixer failed/,
      pushes: 0,
      count: 1,
    },
    {
      name: "missing result consumes an attempt without a push",
      missing: true,
      error: /fixer failed/,
      pushes: 0,
      count: 1,
    },
    {
      name: "invalid command report is never published",
      badCommands: true,
      error: /policy validation/,
      pushes: 0,
      count: 1,
    },
    {
      name: "workflow changes are never published",
      file: ".github/workflows/ci.yml",
      error: /policy validation/,
      pushes: 0,
      count: 1,
    },
    {
      name: "agent instructions cannot be rewritten",
      file: "AGENTS.md",
      error: /policy validation/,
      pushes: 0,
      count: 1,
    },
    {
      name: "a candidate with two commits is rejected",
      extraCommit: true,
      error: /one child/,
      pushes: 0,
      count: 1,
    },
    { name: "a newer head is left alone", moved: true, pushes: 0, count: 0 },
    {
      name: "the attempt cap is enforced again at publication",
      countBefore: 2,
      pushes: 0,
      count: 2,
    },
    {
      name: "manual-review-only skips publication",
      manual: true,
      pushes: 0,
      count: 0,
    },
    {
      name: "draft pull requests skip publication",
      draft: true,
      pushes: 0,
      count: 0,
    },
    {
      name: "closed pull requests skip publication",
      closed: true,
      pushes: 0,
      count: 0,
    },
    {
      name: "no edits do not consume an attempt",
      noChanges: true,
      pushes: 0,
      count: 0,
    },
    {
      name: "late head movement never overwrites the author",
      lateMove: true,
      pushes: 0,
      count: 0,
    },
  ];
  for (const scenario of cases)
    await t.test(scenario.name, async () => {
      const dir = mkdtempSync(join(tmpdir(), "review-publish-"));
      const originalEnv = { ...process.env };
      const originalFetch = globalThis.fetch;
      const git = (args, cwd = dir) => {
        const result = spawnSync(realGit, args, {
          cwd,
          encoding: "utf8",
          env: { ...process.env, GIT_CONFIG_COUNT: "0" },
        });
        assert.equal(result.status, 0, result.stderr);
        return result.stdout.trim();
      };
      try {
        const author = join(dir, "author"),
          remote = join(dir, "remote.git"),
          pr = join(dir, "pr"),
          artifact = join(dir, "candidate");
        mkdirSync(author);
        mkdirSync(artifact);
        git(["init", "-q"], author);
        git(["config", "user.name", "Author"], author);
        git(["config", "user.email", "author@example.com"], author);
        writeFileSync(join(author, "code.txt"), "before\n");
        if (scenario.prepare) writeFileSync(join(author, "go.sum"), "original checksums\n");
        git(["add", "-A"], author);
        git(["commit", "-qm", "reviewed"], author);
        const reviewed = git(["rev-parse", "HEAD"], author);
        git(["init", "--bare", "-q", remote]);
        git(["push", remote, `${reviewed}:refs/heads/change`], author);
        git(["clone", "-q", "--no-checkout", remote, pr]);
        // Simulate Actions checkout's shallow, detached PR head.
        git(["fetch", "--depth=1", remote, reviewed], pr);
        git(["checkout", "--detach", reviewed], pr);
        const file = scenario.file ?? "code.txt";
        mkdirSync(join(author, file, ".."), { recursive: true });
        writeFileSync(join(author, file), "after\n");
        if (scenario.prepare) writeFileSync(join(author, "go.sum"), "fixed checksums\n");
        git(["add", "-A"], author);
        git(["commit", "-qm", "Fix finding"], author);
        if (scenario.extraCommit) {
          writeFileSync(join(author, "extra.txt"), "extra\n");
          git(["add", "-A"], author);
          git(["commit", "-qm", "Extra"], author);
        }
        const candidate = git(["rev-parse", "HEAD"], author);
        git(
          [
            "bundle",
            "create",
            join(artifact, "candidate.bundle"),
            "HEAD",
            `^${reviewed}`,
          ],
          author,
        );
        if (!scenario.missing)
          writeFileSync(
            join(artifact, "outcome.json"),
            JSON.stringify({
              status: scenario.status ?? "success",
              candidate,
              noChanges: scenario.noChanges === true,
            }),
          );
        writeFileSync(
          join(artifact, "submit_review.json"),
          JSON.stringify({
            sha: reviewed,
            summary: "Fix finding",
            commands: scenario.badCommands
              ? []
              : COMMANDS.map((command) => ({ command, exit_code: 0 })),
          }),
        );
        const plan = join(dir, "plan.json");
        writeFileSync(plan, JSON.stringify({ findings: [] }));
        const bin = join(dir, "bin"),
          log = join(dir, "pushes.log");
        mkdirSync(bin);
        const wrapper = join(bin, "git");
        writeFileSync(
          wrapper,
          `#!${process.execPath}\nimport{spawnSync}from'node:child_process';import{appendFileSync}from'node:fs';const a=process.argv.slice(2);if(a.includes('push')){appendFileSync(${JSON.stringify(log)},'push\\n');const i=a.findIndex(x=>x.startsWith('https://github.com/'));a[i]=${JSON.stringify(remote)};}const r=spawnSync(${JSON.stringify(realGit)},a,{stdio:'inherit'});process.exit(r.status??1);\n`,
        );
        chmodSync(wrapper, 0o755);
        Object.assign(process.env, {
          PATH: `${bin}:${process.env.PATH}`,
          GITHUB_REPOSITORY: "routemesh/fixture",
          PR_NUMBER: "1",
          REVIEW_SHA: reviewed,
          PR_REVIEW_FIXER_APP_SLUG: "review-fixer",
          PR_CWD: pr,
          HEAD_REF: "change",
          GH_TOKEN: "fixture-only",
          REMEDIATION_RESULT: scenario.trustedFailure ? "failure" : "success",
        });
        let count = scenario.countBefore ?? 0,
          body = `${MARKER}\n${count}\n`,
          reads = 0;
        globalThis.fetch = async (url, options = {}) => {
          const path = new URL(url).pathname;
          if (path.endsWith("/pulls/1")) {
            reads += 1;
            const live =
              scenario.moved || (scenario.lateMove && reads > 1)
                ? "b".repeat(40)
                : scenario.staleAfterPush && reads >= 3
                  ? reviewed
                  : git(["rev-parse", "refs/heads/change"], remote);
            return Response.json({
              head: { sha: live },
              draft: scenario.draft,
              state: scenario.closed ? "closed" : "open",
              labels: scenario.manual ? [{ name: "manual-review-only" }] : [],
            });
          }
          if (path.endsWith("/issues/1/comments"))
            return Response.json([
              {
                id: 7,
                body,
                updated_at: "2026-12-05",
                user: { login: "review-fixer[bot]" },
              },
            ]);
          if (
            path.endsWith("/issues/comments/7") &&
            options.method === "PATCH"
          ) {
            body = JSON.parse(options.body).body;
            count = Number(body.split("\n")[1]);
            return Response.json({ id: 7 });
          }
          if (path === "/graphql")
            return Response.json({
              data: {
                repository: { pullRequest: { reviewThreads: { nodes: [] } } },
              },
            });
          throw new Error(
            `unexpected GitHub request: ${options.method ?? "GET"} ${path}`,
          );
        };
        if (scenario.prepare) {
          const output = join(dir, "prepare-output");
          const prepared = spawnSync(process.execPath, [
            fileURLToPath(new URL("../scripts/pr-review.mjs", import.meta.url)),
            "prepare-candidate", "--directory", artifact,
          ], { env: { ...process.env, GITHUB_OUTPUT: output }, encoding: "utf8" });
          assert.equal(prepared.status, 0, prepared.stderr);
          assert.match(readFileSync(output, "utf8"), new RegExp(`candidate=${candidate}\\n`));
          assert.equal(git(["rev-parse", "HEAD"], pr), reviewed,
            "preparation must leave dependency installation on the reviewed commit");
          // Reproduce dependency installation rewriting a tracked checksum file.
          writeFileSync(join(pr, "go.sum"), "installer-generated checksums\n");
          const tool = join(pr, "node_modules", "fixture-tool");
          mkdirSync(join(pr, "node_modules"));
          writeFileSync(tool, "fresh verification dependency\n");
          writeFileSync(join(pr, ".git", "info", "exclude"), "node_modules/\n");
          const workflow = readFileSync(new URL("../.github/workflows/pr-review.yml", import.meta.url), "utf8");
          const checkout = workflow.split("      - name: Checkout verified candidate")[1]
            .split("      - name: Re-run gates on the final candidate")[0].match(/run: (.+)/)[1];
          const checked = spawnSync("bash", ["-c", checkout], {
            cwd: pr, env: { ...process.env, CANDIDATE: candidate }, encoding: "utf8",
          });
          assert.equal(checked.status, 0, checked.stderr);
          assert.equal(git(["rev-parse", "HEAD"], pr), candidate);
          assert.equal(readFileSync(join(pr, "go.sum"), "utf8"), "fixed checksums\n");
          assert.equal(readFileSync(tool, "utf8"), "fresh verification dependency\n");
          // The publisher has a separate reviewed-head checkout in the actual workflow.
          git(["checkout", "--force", "--detach", reviewed], pr);
        }
        const run = () =>
          publishCandidate({ directory: artifact, planFile: plan });
        if (scenario.error) await assert.rejects(run, scenario.error);
        else await run();
        let pushes = 0;
        try {
          pushes = readFileSync(log, "utf8").trim().split("\n").length;
        } catch {}
        assert.equal(pushes, scenario.pushes);
        assert.equal(count, scenario.count);
        assert.equal(
          git(["rev-parse", "refs/heads/change"], remote),
          scenario.pushes ? candidate : reviewed,
        );
        // Publisher must leave the checkout on the reviewed head: it only pushes objects.
        assert.equal(git(["rev-parse", "HEAD"], pr), reviewed);
      } finally {
        globalThis.fetch = originalFetch;
        for (const key of Object.keys(process.env))
          if (!(key in originalEnv)) delete process.env[key];
        Object.assign(process.env, originalEnv);
        rmSync(dir, { recursive: true, force: true });
      }
    });
});
