import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { validateEstimate } from "../cost-estimate.mjs";

export const DEFAULT_STEP_TIMEOUT_MS = 720_000; // 12 minutes per step
export const DEFAULT_MAX_TIMEOUT_RETRIES = 1;

export const CANARY_STEPS = [
  { id: "1", label: "Requirements", owner: "apex:02-requirements" },
  { id: "2", label: "Architect", owner: "apex:03-architect" },
  { id: "3_5", label: "Governance", owner: "apex:04g-governance" },
  { id: "4", label: "IaC Planner", owner: "apex:05-iac-planner" },
  { id: "5", label: "CodeGen", owner: "apex:06-codegen" },
];

/**
 * Spawns a command and terminates its entire process tree on timeout, awaiting
 * full exit before returning so retries never overlap orphaned child processes.
 */
export function runProcessTreeSafe(cmd, args, { cwd, env, timeoutMs = DEFAULT_STEP_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    const isWin = process.platform === "win32";
    const isWinCmd = isWin && /\.(cmd|bat)$/i.test(cmd);
    const child = spawn(cmd, args, {
      cwd,
      env,
      shell: isWinCmd,
      detached: !isWin,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    let timedOut = false;
    let spawnErr = null;
    let settled = false;

    const killTree = () => {
      if (!child.pid) return;
      try {
        if (isWin) {
          spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
            windowsHide: true,
            stdio: "ignore",
            timeout: 15_000,
          });
        } else {
          process.kill(-child.pid, "SIGKILL");
        }
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          /* Process already exited. */
        }
      }
    };

    const timer =
      Number.isFinite(timeoutMs) && timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            killTree();
          }, timeoutMs)
        : null;

    child.stdout?.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr?.on("data", (chunk) => stderrChunks.push(chunk));
    child.on("error", (err) => {
      spawnErr = err;
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      const error = timedOut
        ? Object.assign(new Error(`spawn ${cmd} ETIMEDOUT after ${timeoutMs}ms`), { code: "ETIMEDOUT" })
        : spawnErr;
      const ok = !timedOut && !error && code === 0;
      resolve({
        ok,
        status: code ?? 1,
        stdout,
        stderr,
        error,
        timedOut,
      });
    });
  });
}

function sha256File(filePath) {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function readJsonIfExists(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function findNonEmptyCandidate(workspace, relCandidates) {
  for (const rel of relCandidates) {
    const abs = path.join(workspace, rel);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile() && fs.statSync(abs).size > 0) {
      return { rel: rel.replaceAll("\\", "/"), abs };
    }
  }
  return null;
}

function findMatchingCostEstimate(workspace, projectName) {
  const projectDir = path.join(workspace, "agent-output", projectName);
  const dirs = [
    { dir: path.join(projectDir, "contracts"), prefix: `agent-output/${projectName}/contracts` },
    { dir: projectDir, prefix: `agent-output/${projectName}` },
  ];
  const candidates = [];
  for (const { dir, prefix } of dirs) {
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      if (!/^02-cost-estimate(?:[-a-z0-9._]*)?\.json$/i.test(name)) continue;
      const abs = path.join(dir, name);
      const stat = fs.statSync(abs);
      if (!stat.isFile() || stat.size === 0) continue;
      candidates.push({ rel: `${prefix}/${name}`, abs, mtimeMs: stat.mtimeMs });
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (candidates.length === 0) return { found: null, validationError: null };

  // Validate only the most recent authoritative estimate so a stale older file cannot mask a broken current one
  const latest = candidates[0];
  const parsed = readJsonIfExists(latest.abs);
  if (!parsed || parsed.status !== "COMPLETE") {
    return {
      found: null,
      validationError: `${latest.rel} has status=${parsed?.status ?? "unreadable"} (expected COMPLETE)`,
    };
  }
  const validation = validateEstimate(parsed, { cwd: workspace });
  if (!validation.ok) {
    return {
      found: null,
      validationError: `${latest.rel} failed validateEstimate: ${validation.errors.slice(0, 3).join("; ")}`,
    };
  }
  return { found: latest, validationError: null };
}

export function requiredArtifactsForStep(stepId, { projectName, track }) {
  const base = `agent-output/${projectName}`;
  if (stepId === "1") {
    return [
      { key: "requirements", candidates: [`${base}/01-requirements.md`] },
      { key: "sku_manifest", candidates: [`${base}/contracts/sku-manifest.json`, `${base}/sku-manifest.json`] },
    ];
  }
  if (stepId === "2") {
    return [
      { key: "architecture", candidates: [`${base}/02-architecture-assessment.md`] },
      { key: "cost_estimate", costComplete: true },
    ];
  }
  if (stepId === "3_5") {
    return [{ key: "governance", candidates: [`${base}/04-governance-constraints.md`] }];
  }
  if (stepId === "4") {
    return [{ key: "plan", candidates: [`${base}/04-implementation-plan.md`] }];
  }
  if (stepId === "5") {
    const entry =
      track === "terraform"
        ? `infra/terraform/${projectName}/main.tf`
        : `infra/bicep/${projectName}/main.bicep`;
    return [
      { key: "iac_entrypoint", candidates: [entry] },
      { key: "iac_handoff", candidates: [`${base}/05-iac-handoff.json`] },
    ];
  }
  return [];
}

/**
 * Validates whether a workflow step actually completed against persisted
 * 00-session-state.json and required non-empty artifacts (never trusts exit code 0 alone).
 */
export function validateStepCompletionReceipt({ workspace, projectName, track, stepId }) {
  const statePath = path.join(workspace, "agent-output", projectName, "_meta", "00-session-state.json");
  const sessionState = readJsonIfExists(statePath);
  const stepRecord = sessionState?.steps?.[stepId] ?? null;
  const stepStatus = stepRecord?.status ?? "missing";
  const currentStep = sessionState?.current_step ?? null;

  const required = requiredArtifactsForStep(stepId, { projectName, track });
  const missingArtifacts = [];
  const artifactHashes = {};

  for (const spec of required) {
    if (spec.costComplete) {
      const { found, validationError } = findMatchingCostEstimate(workspace, projectName);
      if (!found) {
        missingArtifacts.push(
          validationError || `COMPLETE validated agent-output/${projectName}/[contracts/]02-cost-estimate*.json`,
        );
      } else {
        artifactHashes[found.rel] = sha256File(found.abs);
      }
    } else {
      const found = findNonEmptyCandidate(workspace, spec.candidates);
      if (!found) {
        missingArtifacts.push(spec.candidates[0]);
      } else {
        artifactHashes[found.rel] = sha256File(found.abs);
      }
    }
  }

  const stateComplete = stepStatus === "complete";
  return {
    complete: stateComplete && missingArtifacts.length === 0,
    stepId,
    stepStatus,
    stateComplete,
    currentStep,
    missingArtifacts,
    artifactHashes,
  };
}

function collectEventsFiles(rootDir) {
  if (!rootDir || !fs.existsSync(rootDir)) return [];
  const results = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name === "events.jsonl") results.push(full);
    }
  };
  walk(rootDir);
  return results.sort();
}

export function summarizeEventsTelemetry(isolatedHome) {
  const files = collectEventsFiles(isolatedHome);
  let turnCount = 0;
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  let llmDurationMs = 0;
  const completedReviews = [];
  const inFlightSubagents = new Map();

  for (const file of files) {
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
    for (const line of lines) {
      if (!line.trim()) continue;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      const d = ev.data || {};
      if (ev.type === "session.usage_record") {
        const u = d.usage || {};
        turnCount += 1;
        inputTokens += Number(u.inputTokens || 0);
        cachedInputTokens += Number(u.cacheReadTokens || 0);
        outputTokens += Number(u.outputTokens || 0);
        llmDurationMs += Number(u.duration || 0);
      } else if (ev.type === "subagent.started") {
        const cid = d.toolCallId || d.agentName;
        if (cid) inFlightSubagents.set(cid, { agentName: d.agentName || "unknown", toolCallId: cid });
      } else if (ev.type === "subagent.completed" || ev.type === "subagent.failed") {
        const cid = d.toolCallId || d.agentName;
        const started = cid ? inFlightSubagents.get(cid) : null;
        if (cid) inFlightSubagents.delete(cid);
        const agentName = d.agentName || started?.agentName || "unknown";
        if (ev.type === "subagent.completed" && /rubber-duck/i.test(agentName)) {
          completedReviews.push({ toolCallId: cid || null, agentName, timestamp: ev.timestamp || null });
        }
      }
    }
  }

  return {
    eventsFilesCount: files.length,
    turnCount,
    inputTokens,
    cachedInputTokens,
    outputTokens,
    llmDurationMs,
    completedReviews,
    inFlightSubagents: [...inFlightSubagents.values()],
  };
}

export function summarizePricingLedger(workspace, projectName) {
  const projectDir = path.join(workspace, "agent-output", projectName);
  const candidates = [
    path.join(projectDir, "contracts", "pricing-evidence", "request-ledger.json"),
    path.join(projectDir, "pricing-evidence", "request-ledger.json"),
  ].filter((p) => fs.existsSync(p));
  candidates.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  const ledgerPath = candidates[0] ?? null;
  const ledger = ledgerPath ? readJsonIfExists(ledgerPath) : null;
  if (!ledger || !Array.isArray(ledger.attempts)) {
    return { present: false, ledgerPath: null, reservedCount: 0, completedCount: 0, errorCount: 0, outstandingReservations: [] };
  }
  const attempts = ledger.attempts;
  const completedCount = attempts.filter((a) => a.state === "completed").length;
  const errorCount = attempts.filter((a) => a.state === "error").length;
  const outstandingReservations = attempts
    .filter((a) => !a.issued_confirmed && (a.state === "planned" || a.state === "issued"))
    .map((a) => ({ call_id: a.call_id, state: a.state, issued_at: a.issued_at ?? null }));
  return {
    present: true,
    ledgerPath: path.relative(workspace, ledgerPath).replaceAll("\\", "/"),
    reservedCount: attempts.length,
    completedCount,
    errorCount,
    outstandingReservations,
  };
}

/**
 * Reconciles persisted session state, step-scoped events.jsonl review completions,
 * and request-ledger.json pricing reservations before advancing or retrying a step.
 */
export function reconcileStepState({
  workspace,
  projectName,
  track,
  stepId,
  isolatedHome,
  priorReviewIds = new Set(),
}) {
  const receipt = validateStepCompletionReceipt({ workspace, projectName, track, stepId });
  const events = summarizeEventsTelemetry(isolatedHome);
  const pricingLedger = summarizePricingLedger(workspace, projectName);
  const stepReviews = events.completedReviews.filter((r) => !r.toolCallId || !priorReviewIds.has(r.toolCallId));

  const notes = [];
  if (receipt.complete) {
    notes.push(`Step ${stepId} is already COMPLETE in persisted state; do not repeat or re-dispatch.`);
  } else {
    notes.push(
      `Resuming Step ${stepId} after interruption (persisted step status: ${receipt.stepStatus}; missing: ${receipt.missingArtifacts.join(", ") || "none"}).`,
    );
    if (stepReviews.length > 0) {
      const ids = stepReviews.map((r) => r.toolCallId || r.agentName).join(", ");
      notes.push(
        `Detected ${stepReviews.length} completed rubber-duck review(s) in this step's session events (toolCallIds: ${ids}) — reconcile via apex_session(action="show") and apex_review(action="record"/"validate") using these exact IDs before ever dispatching a new review.`,
      );
    }
    if (events.inFlightSubagents.length > 0) {
      const active = events.inFlightSubagents.map((s) => `${s.agentName}(${s.toolCallId})`).join(", ");
      notes.push(
        `Interrupted in-flight subagent(s): ${active}. Inspect persisted workspace artifacts and session state before repeating their work.`,
      );
    }
    if (pricingLedger.present && pricingLedger.reservedCount > 0) {
      notes.push(
        `Pricing ledger (${pricingLedger.ledgerPath}) has ${pricingLedger.reservedCount} reservation(s) (${pricingLedger.completedCount} completed, ${pricingLedger.outstandingReservations.length} outstanding: ${pricingLedger.outstandingReservations.map((r) => r.call_id).join(", ") || "none"}). Reuse completed evidence and never redispatch already_issued_call_ids.`,
      );
    }
  }

  return {
    receipt,
    events,
    stepReviews,
    pricingLedger,
    resumeGuidance: notes.join("\n"),
  };
}

export function buildScopedStepPrompt({ basePrompt, step, projectName, reconciliation = null }) {
  const lines = [
    basePrompt,
    "",
    `## Step-Scoped Execution Boundary (MANDATORY)`,
    `- Execute ONLY Step ${step.id} (${step.label}, owner ${step.owner}) for project "${projectName}" and stop immediately once Step ${step.id} is marked complete in 00-session-state.json.`,
    `- Do NOT advance into later workflow steps in this invocation (subsequent steps run in their own bounded invocations).`,
    `- Start by inspecting current state with apex_session(action="show", args=["${projectName}"]) so you resume cleanly from persisted artifacts and decisions without repeating completed work.`,
  ];
  if (reconciliation && !reconciliation.receipt.complete) {
    lines.push("", "## Post-Interruption Reconciliation Context", reconciliation.resumeGuidance);
  }
  return lines.join("\n");
}

export function isTimeoutResult(res) {
  if (!res) return false;
  if (res.timedOut === true) return true;
  if (res.error?.code === "ETIMEDOUT") return true;
  return /ETIMEDOUT/i.test(`${res.error?.message ?? ""}\n${res.stderr ?? ""}`);
}

/**
 * Executes Steps 1 -> 2 -> 3.5 -> 4 -> 5 in separate bounded step-scoped
 * invocations with validated completion receipts and reconciliation-first
 * bounded retry on transient timeouts.
 */
export async function runAgentDrivenStepPipeline({
  workspace,
  projectName,
  track,
  isolatedHome,
  basePrompt,
  steps = CANARY_STEPS,
  stepTimeoutMs = DEFAULT_STEP_TIMEOUT_MS,
  maxTimeoutRetries = DEFAULT_MAX_TIMEOUT_RETRIES,
  invokeStep,
  onStepUpdate = null,
}) {
  if (typeof invokeStep !== "function") {
    throw new Error("runAgentDrivenStepPipeline requires an invokeStep function");
  }

  const pipelineStart = Date.now();
  const stepReports = {};
  let prevUsage = summarizeEventsTelemetry(isolatedHome);

  for (const step of steps) {
    const preReceipt = validateStepCompletionReceipt({ workspace, projectName, track, stepId: step.id });
    if (preReceipt.complete) {
      stepReports[step.id] = {
        stepId: step.id,
        label: step.label,
        ok: true,
        outcome: "already_complete",
        durationMs: 0,
        attempts: [],
        receipt: preReceipt,
      };
      if (onStepUpdate) onStepUpdate(stepReports);
      continue;
    }

    const priorReviewIds = new Set(
      prevUsage.completedReviews.map((r) => r.toolCallId).filter(Boolean),
    );
    const attempts = [];
    let reconciliation = null;
    let stepPassed = false;
    let finalOutcome = "failed";
    let lastError = null;
    const stepStart = Date.now();

    for (let attemptNum = 1; attemptNum <= maxTimeoutRetries + 1; attemptNum++) {
      const prompt = buildScopedStepPrompt({ basePrompt, step, projectName, reconciliation });
      const attemptStart = Date.now();
      const res = await invokeStep({ step, attempt: attemptNum, prompt, timeoutMs: stepTimeoutMs });
      const attemptDurationMs = Date.now() - attemptStart;
      const combinedOut = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;

      reconciliation = reconcileStepState({
        workspace,
        projectName,
        track,
        stepId: step.id,
        isolatedHome,
        priorReviewIds,
      });
      const timedOut = isTimeoutResult(res);
      const blockedOnUser = /USER_INPUT_REQUIRED/i.test(combinedOut);

      const deltaUsage = {
        turnCount: Math.max(0, reconciliation.events.turnCount - prevUsage.turnCount),
        inputTokens: Math.max(0, reconciliation.events.inputTokens - prevUsage.inputTokens),
        cachedInputTokens: Math.max(0, reconciliation.events.cachedInputTokens - prevUsage.cachedInputTokens),
        outputTokens: Math.max(0, reconciliation.events.outputTokens - prevUsage.outputTokens),
        llmDurationMs: Math.max(0, reconciliation.events.llmDurationMs - prevUsage.llmDurationMs),
      };
      prevUsage = reconciliation.events;

      attempts.push({
        attempt: attemptNum,
        ok: Boolean(res.ok),
        exitCode: res.status ?? (res.ok ? 0 : 1),
        timedOut,
        error: res.error?.message ?? null,
        durationMs: attemptDurationMs,
        usage: deltaUsage,
        stepStatusAfter: reconciliation.receipt.stepStatus,
        missingArtifactsAfter: reconciliation.receipt.missingArtifacts,
        stepReviews: reconciliation.stepReviews,
        pricingLedger: reconciliation.pricingLedger,
        stdoutTail: String(res.stdout ?? "").slice(-8_000),
        stderrTail: String(res.stderr ?? "").slice(-4_000),
      });

      if (blockedOnUser) {
        finalOutcome = "blocked_user_input";
        lastError = `Agent-driven canary Step ${step.id} (${step.label}) blocked on USER_INPUT_REQUIRED.`;
        break;
      }

      // Non-timeout process failure MUST fail closed even if persisted state looks complete
      if (!res.ok && !timedOut) {
        finalOutcome = "process_failed";
        const errSuffix = res.error?.message ? `\n${res.error.message}` : "";
        lastError = `Agent-driven copilot -p failed in Step ${step.id} (${step.label}, exit ${res.status}):\n${res.stderr || res.stdout}${errSuffix}`;
        break;
      }

      // Accept validated completion receipt on clean exit or timeout-after-completion
      if (reconciliation.receipt.complete) {
        stepPassed = true;
        finalOutcome = timedOut ? "completed_after_timeout" : "completed";
        break;
      }

      if (timedOut && attemptNum <= maxTimeoutRetries) {
        finalOutcome = "retrying_after_timeout";
        continue;
      }

      if (timedOut) {
        finalOutcome = "timeout_exhausted";
        lastError = `Agent-driven canary Step ${step.id} (${step.label}) timed out after ${attemptNum} attempt(s) (status=${reconciliation.receipt.stepStatus}, missing=${reconciliation.receipt.missingArtifacts.join(", ") || "none"}).`;
      } else {
        finalOutcome = "incomplete_receipt";
        lastError = `Agent-driven canary Step ${step.id} (${step.label}) exited 0 without valid completion receipt (status=${reconciliation.receipt.stepStatus}, missing=${reconciliation.receipt.missingArtifacts.join(", ") || "none"}).`;
      }
      break;
    }

    stepReports[step.id] = {
      stepId: step.id,
      label: step.label,
      ok: stepPassed,
      outcome: finalOutcome,
      durationMs: Date.now() - stepStart,
      attempts,
      receipt: reconciliation?.receipt ?? preReceipt,
      pricingLedger: reconciliation?.pricingLedger ?? null,
    };
    if (onStepUpdate) onStepUpdate(stepReports);

    if (!stepPassed) {
      const err = new Error(lastError || `Agent-driven canary failed at Step ${step.id}`);
      err.stepReports = stepReports;
      throw err;
    }
  }

  const finalUsage = summarizeEventsTelemetry(isolatedHome);
  return {
    ok: true,
    durationMs: Date.now() - pipelineStart,
    steps: stepReports,
    totals: {
      turnCount: finalUsage.turnCount,
      inputTokens: finalUsage.inputTokens,
      cachedInputTokens: finalUsage.cachedInputTokens,
      outputTokens: finalUsage.outputTokens,
      llmDurationMs: finalUsage.llmDurationMs,
    },
  };
}
