#!/usr/bin/env node
/**
 * Fail-closed, worktree-isolated self-healing E2E runner for APEX vNext.
 *
 * Contracts:
 * - Runs `check-e2e.mjs` (deterministic suite + optional `--bicep-preview`, zero cloud writes).
 * - Conservative failure classification: only `code_or_prompt` enters the repair loop.
 *   `azure_env` and `non_healable` never patch repository code.
 * - Global live-deployment budget = 1 (healing retries NEVER execute live Azure deployments).
 * - Bootstraps both Node dependency trees (`npm ci` + `apex-mcp`) and Python test env inside
 *   each isolated git worktree before invoking the repair agent.
 * - Scrubs `AZURE_*` / `ARM_*` / `AZD_*` credentials before invoking the repair agent.
 * - Fail-closed protected-path gate inspects `git status --porcelain=v1 -z` (staged, unstaged,
 *   untracked, renames, symlinks) and rejects ANY touch to protected test/schema/validator/07-deploy files.
 * - Opens a Draft PR (`gh pr create --draft`) on verified fixes; never pushes to `main` or auto-merges.
 *
 * Usage:
 *   node tools/scripts/e2e-self-heal.mjs [--bicep-preview] [--max-attempts 2]
 *     [--timeout-minutes 30] [--base main] [--keep-worktree] [--no-push]
 */

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { npmExecutable, pythonExecutable, runCheckE2e } from "./check-e2e.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

export const PROTECTED_PATH_RULES = [
  { label: "tools/tests/**", re: /^tools\/tests\// },
  { label: "tools/apex-recall/tests/**", re: /^tools\/apex-recall\/tests\// },
  { label: "tools/schemas/**", re: /^tools\/schemas\// },
  { label: "tools/scripts/validate-plugins.mjs", re: /^tools\/scripts\/validate-plugins\.mjs$/ },
  {
    label: "plugins/apex/com.github.copilot/agents/07-deploy.agent.md",
    re: /^plugins\/apex\/com\.github\.copilot\/agents\/07-deploy\.agent\.md$/,
  },
];

export function parsePorcelainZ(raw) {
  const text = Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw ?? "");
  if (!text) return [];
  const tokens = text.split("\0");
  const entries = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) continue;
    const status = token.slice(0, 2);
    const filePath = token.slice(3).replaceAll("\\", "/");
    entries.push({ status, path: filePath });
    if (status[0] === "R" || status[0] === "C" || status[1] === "R" || status[1] === "C") {
      const origPath = (tokens[++i] ?? "").replaceAll("\\", "/");
      if (origPath) entries.push({ status, path: origPath });
    }
  }
  return entries;
}

export function validateProtectedPaths(entries, { worktreeDir = null } = {}) {
  const violations = [];
  for (const entry of entries) {
    const rel = String(entry?.path ?? entry).replaceAll("\\", "/").replace(/^\.\/+/, "");
    for (const rule of PROTECTED_PATH_RULES) {
      if (rule.re.test(rel)) {
        violations.push({ path: rel, reason: `Protected path modified (${rule.label})` });
        break;
      }
    }
    if (worktreeDir) {
      const full = path.join(worktreeDir, rel);
      try {
        if (fs.existsSync(full) && fs.lstatSync(full).isSymbolicLink()) {
          violations.push({ path: rel, reason: "Symlink created or modified by repair agent" });
        }
      } catch {
        // ignore stat races on deleted files
      }
    }
  }
  return { ok: violations.length === 0, violations };
}

export function scrubAzureEnv(baseEnv = process.env) {
  const clean = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (/^(AZURE_|ARM_|AZD_|MSI_|IDENTITY_)/i.test(k)) continue;
    clean[k] = v;
  }
  return clean;
}

export function classifyHealEligibility(report) {
  if (!report || report.ok) return { eligible: false, failureClass: null, transientRetry: false };
  const fc = report.failureClass || "non_healable";
  if (fc === "azure_env") {
    const failed = (report.steps || []).find((s) => !s.ok);
    const transient = /\b(429|503|TooManyRequests|Throttling|ServiceUnavailable)\b/i.test(failed?.outputTail ?? "");
    return { eligible: false, failureClass: "azure_env", transientRetry: transient };
  }
  if (fc === "code_or_prompt") {
    return { eligible: true, failureClass: "code_or_prompt", transientRetry: false };
  }
  return { eligible: false, failureClass: "non_healable", transientRetry: false };
}

function runCmd(cmd, args, { cwd = REPO_ROOT, env = process.env, timeoutMs = 300_000, allowFail = false } = {}) {
  const isWinCmd = process.platform === "win32" && /\.(cmd|bat)$/i.test(cmd);
  const res = spawnSync(cmd, args, {
    cwd,
    env,
    encoding: "utf8",
    shell: isWinCmd,
    windowsHide: true,
    timeout: timeoutMs,
    maxBuffer: 20 * 1024 * 1024,
  });
  const ok = !res.error && res.status === 0;
  if (!ok && !allowFail) {
    throw new Error(
      `${cmd} ${args.join(" ")} failed (exit ${res.status}):\n${res.stdout ?? ""}\n${res.stderr ?? ""}${res.error ? `\n${res.error.message}` : ""}`,
    );
  }
  return { ok, status: res.status ?? 1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

function preflightGitAndGh({ baseBranch, branchName, noPush }) {
  const remote = runCmd("git", ["remote", "get-url", "origin"], { allowFail: true });
  if (!noPush && !remote.ok) {
    throw new Error("Git remote 'origin' is not configured.");
  }
  const baseExists = runCmd("git", ["rev-parse", "--verify", baseBranch], { allowFail: true });
  if (!baseExists.ok) {
    throw new Error(`Base branch "${baseBranch}" not found locally.`);
  }
  const branchExists = runCmd("git", ["rev-parse", "--verify", branchName], { allowFail: true });
  if (branchExists.ok) {
    throw new Error(`Autofix branch "${branchName}" already exists.`);
  }
  if (!noPush) {
    const ghAuth = runCmd("gh", ["auth", "status"], { allowFail: true, timeoutMs: 20_000 });
    if (!ghAuth.ok) {
      throw new Error(`GitHub CLI is not authenticated:\n${ghAuth.stderr || ghAuth.stdout}`);
    }
  }
}

function bootstrapWorktreeDeps(worktreeDir) {
  const npm = npmExecutable();
  const py = pythonExecutable();
  runCmd(npm, ["ci"], { cwd: worktreeDir, timeoutMs: 300_000 });
  runCmd(npm, ["--prefix", "tools/mcp-servers/apex-mcp", "ci"], { cwd: worktreeDir, timeoutMs: 300_000 });
  runCmd(py, ["-m", "pytest", "--version"], { cwd: worktreeDir, timeoutMs: 30_000 });
  runCmd(py, ["-m", "pip", "install", "--quiet", "-e", "tools/apex-recall"], {
    cwd: worktreeDir,
    timeoutMs: 120_000,
  });
}

function writeDiagnosticBundle(diagDir, payload) {
  fs.mkdirSync(diagDir, { recursive: true });
  const file = path.join(diagDir, "diagnostic-report.json");
  fs.writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  return file;
}

export function runSelfHeal({
  bicepPreview = false,
  maxAttempts = 2,
  timeoutMinutes = 30,
  baseBranch = "main",
  keepWorktree = false,
  noPush = false,
} = {}) {
  const runId = `${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
  const deadline = Date.now() + timeoutMinutes * 60 * 1000;
  const diagDir = path.join(os.tmpdir(), "apex-e2e-heal", `run-${runId}`);

  let initialReport = runCheckE2e({
    cwd: REPO_ROOT,
    bicepPreview,
    reportPath: path.join(diagDir, "initial-report.json"),
  });

  if (initialReport.ok) {
    return { ok: true, healed: false, runId, message: "All E2E checks already passing." };
  }

  const eligibility = classifyHealEligibility(initialReport);
  if (eligibility.transientRetry) {
    initialReport = runCheckE2e({
      cwd: REPO_ROOT,
      bicepPreview,
      reportPath: path.join(diagDir, "transient-retry-report.json"),
    });
    if (initialReport.ok) {
      return { ok: true, healed: false, runId, message: "Transient azure_env failure cleared on retry." };
    }
  }

  if (!eligibility.eligible) {
    const diagFile = writeDiagnosticBundle(diagDir, { runId, eligibility, initialReport });
    return {
      ok: false,
      healed: false,
      runId,
      failureClass: eligibility.failureClass,
      diagnosticFile: diagFile,
      message: `Failure classified as ${eligibility.failureClass}; repository code was not modified.`,
    };
  }

  const branchName = `autofix/e2e-${runId}`;
  preflightGitAndGh({ baseBranch, branchName, noPush });

  const worktreeDir = path.join(os.tmpdir(), "apex-e2e-heal", `wt-${runId}`);
  let worktreeCreated = false;
  let preserveWorktree = keepWorktree;
  let healed = false;
  let prUrl = null;
  let lastReport = initialReport;
  const attempts = [];

  try {
    runCmd("git", ["worktree", "add", "-b", branchName, worktreeDir, baseBranch], { cwd: REPO_ROOT });
    worktreeCreated = true;
    bootstrapWorktreeDeps(worktreeDir);

    const safeEnv = scrubAzureEnv(process.env);
    const cappedAttempts = Math.min(Math.max(1, maxAttempts), 3);

    for (let attempt = 1; attempt <= cappedAttempts; attempt++) {
      if (Date.now() > deadline) {
        throw new Error(`Self-heal wall-clock budget (${timeoutMinutes}m) exceeded.`);
      }

      const failedStep = (lastReport.steps || []).find((s) => !s.ok);
      const prompt = [
        `Fix the failing APEX vNext E2E check in ${worktreeDir}.`,
        `Failing step: ${failedStep?.label || lastReport.failedStepId}`,
        `Command: ${failedStep?.command || "npm run check:e2e"}`,
        `Output tail:\n${failedStep?.outputTail || ""}`,
        `Rules:`,
        `- Make a minimal, surgical root-cause fix.`,
        `- NEVER modify tools/tests/**, tools/apex-recall/tests/**, tools/schemas/**, tools/scripts/validate-plugins.mjs, or plugins/apex/com.github.copilot/agents/07-deploy.agent.md.`,
        `- Do not run git push or any cloud/Azure write commands.`,
      ].join("\n\n");

      runCmd("copilot", ["-p", prompt, "--allow-all-tools"], {
        cwd: worktreeDir,
        env: safeEnv,
        timeoutMs: Math.max(60_000, Math.min(600_000, deadline - Date.now())),
        allowFail: true,
      });

      const statusRes = spawnSync("git", ["status", "--porcelain=v1", "-z"], {
        cwd: worktreeDir,
        windowsHide: true,
      });
      const changedEntries = parsePorcelainZ(statusRes.stdout);
      const protectedCheck = validateProtectedPaths(changedEntries, { worktreeDir });
      if (!protectedCheck.ok) {
        runCmd("git", ["reset", "--hard", "HEAD"], { cwd: worktreeDir });
        runCmd("git", ["clean", "-fd"], { cwd: worktreeDir });
        attempts.push({
          attempt,
          ok: false,
          reason: "protected-path-violation",
          violations: protectedCheck.violations,
        });
        continue;
      }

      if (changedEntries.length === 0) {
        attempts.push({ attempt, ok: false, reason: "no-changes-produced" });
        continue;
      }

      lastReport = runCheckE2e({
        cwd: worktreeDir,
        bicepPreview,
        reportPath: path.join(diagDir, `attempt-${attempt}-report.json`),
      });
      attempts.push({ attempt, ok: lastReport.ok, changedFiles: changedEntries.map((e) => e.path) });

      if (lastReport.ok) {
        healed = true;
        break;
      }
    }

    if (healed) {
      runCmd("git", ["add", "-A"], { cwd: worktreeDir });
      runCmd(
        "git",
        [
          "commit",
          "-m",
          `fix(e2e): auto-heal ${initialReport.failedStepId || "check-e2e"} failure\n\nCo-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>`,
        ],
        { cwd: worktreeDir },
      );

      if (!noPush) {
        const pushRes = runCmd("git", ["push", "-u", "origin", branchName], {
          cwd: worktreeDir,
          allowFail: true,
        });
        if (!pushRes.ok) {
          preserveWorktree = true;
          const diagFile = writeDiagnosticBundle(diagDir, {
            runId,
            healed: true,
            branchName,
            worktreeDir,
            pushError: pushRes.stderr || pushRes.stdout,
            recovery: `cd "${worktreeDir}" && git push -u origin ${branchName} && gh pr create --draft --base ${baseBranch}`,
          });
          return {
            ok: false,
            healed: true,
            branchName,
            worktreeDir,
            diagnosticFile: diagFile,
            message: "Fix verified locally, but git push failed. Worktree preserved.",
          };
        }

        const prBody = [
          `## Automated E2E Self-Heal (Draft)`,
          `- **Run ID:** \`${runId}\``,
          `- **Failed step:** \`${initialReport.failedStepId}\``,
          `- **Verification:** \`check-e2e.mjs${bicepPreview ? " --bicep-preview" : ""}\` passed in isolated worktree.`,
          `- **Protected-path gate:** Verified zero edits to tests, schemas, \`validate-plugins.mjs\`, or \`07-deploy.agent.md\`.`,
          ``,
          `> Draft PR — review and cross-OS CI required before merging.`,
        ].join("\n");

        const prRes = runCmd(
          "gh",
          [
            "pr",
            "create",
            "--draft",
            "--base",
            baseBranch,
            "--head",
            branchName,
            "--title",
            `fix(e2e): auto-heal ${initialReport.failedStepId || "check-e2e"} failure`,
            "--body",
            prBody,
          ],
          { cwd: worktreeDir, allowFail: true },
        );
        if (!prRes.ok) {
          preserveWorktree = true;
          const diagFile = writeDiagnosticBundle(diagDir, {
            runId,
            healed: true,
            branchName,
            worktreeDir,
            prError: prRes.stderr || prRes.stdout,
            recovery: `gh pr create --draft --base ${baseBranch} --head ${branchName}`,
          });
          return {
            ok: false,
            healed: true,
            branchName,
            worktreeDir,
            diagnosticFile: diagFile,
            message: "Fix pushed, but Draft PR creation failed. Worktree preserved.",
          };
        }
        prUrl = prRes.stdout.trim();
      } else {
        preserveWorktree = true;
      }
    }
  } finally {
    if (worktreeCreated && !preserveWorktree) {
      runCmd("git", ["worktree", "remove", "--force", worktreeDir], { cwd: REPO_ROOT, allowFail: true });
      if (!healed) {
        runCmd("git", ["branch", "-D", branchName], { cwd: REPO_ROOT, allowFail: true });
      }
    }
  }

  const diagFile = writeDiagnosticBundle(diagDir, { runId, healed, branchName, prUrl, attempts, lastReport });
  return {
    ok: healed,
    healed,
    runId,
    branchName: healed ? branchName : null,
    prUrl,
    attempts,
    diagnosticFile: diagFile,
  };
}

if (
  !globalThis.__APEX_MCP_BUNDLED__ &&
  process.argv[1] &&
  path.basename(process.argv[1]) === "e2e-self-heal.mjs" &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const { values } = parseArgs({
    options: {
      "bicep-preview": { type: "boolean", default: false },
      "max-attempts": { type: "string", default: "2" },
      "timeout-minutes": { type: "string", default: "30" },
      base: { type: "string", default: "main" },
      "keep-worktree": { type: "boolean", default: false },
      "no-push": { type: "boolean", default: false },
    },
  });

  try {
    const result = runSelfHeal({
      bicepPreview: values["bicep-preview"],
      maxAttempts: Number(values["max-attempts"]),
      timeoutMinutes: Number(values["timeout-minutes"]),
      baseBranch: values.base,
      keepWorktree: values["keep-worktree"],
      noPush: values["no-push"],
    });
    console.log(JSON.stringify(result, null, 2));
    process.exit(result.ok ? 0 : 1);
  } catch (err) {
    console.error(JSON.stringify({ ok: false, error: err.message }, null, 2));
    process.exit(1);
  }
}
