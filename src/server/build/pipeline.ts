import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { listMcpTools, type McpToolInfo } from "../mcp.js";
import { requireProvider } from "../model-config.js";
import { ensureDir, serversDir } from "../paths.js";
import { guardUntrusted } from "../untrusted.js";
import { listProjectFiles, writeMeta, type ServerMeta, type ServerStatus } from "../projects.js";
import type { Provider, ProviderId } from "../providers/types.js";
import { ModelRequestError, designSpec, fixProject, writeToolFiles, type ActivityDraft, type ActivityFn, type ActivityKind, type EmitWrite, type LogLevel, type LogFn } from "./agent.js";
import { writeDocs } from "./docs.js";
import { scaffoldProject, writeProjectFile, writeRegistry } from "./scaffold.js";
import { plainBuildError } from "./templates.js";
import { scanProject, type SecurityReport } from "./security.js";
import {
  checkGeneratedToolSet,
  failureSignature,
  findMissingSourceImports,
  formatMissingImports,
  formatToolSetIssues,
  parseMissingFile,
  plainBuildFailureMessage,
  repairHelperMisuse,
  repairToolFiles,
  type HelperRepair,
  type ToolRepair,
} from "./source-check.js";
import { slugify, type ServerSpec } from "./spec.js";
import { buildProject, installProject, runProjectTests, summarizeFailures, type RunResult, type TestSummary } from "./verify.js";

export interface BuildOptions {
  securityReview?: boolean;
}

export type StepKey = "spec" | "implementation" | "tests" | "security" | "docs";
export type StepStatus = "pending" | "running" | "done" | "failed" | "skipped";

export interface BuildStepState {
  key: StepKey;
  label: string;
  status: StepStatus;
  startedAt?: number;
  endedAt?: number;
}

export interface LogEntry {
  level: LogLevel;
  text: string;
  at: number;
  durationMs: number;
}

/** One entry in the live activity feed shown in the build log panel. */
export interface ActivityEntry {
  seq: number;
  at: number;
  kind: ActivityKind;
  status?: "run" | "ok" | "fail";
  title: string;
  text: string;
  detail?: string;
  callId?: string;
  durationMs: number;
  untrusted?: boolean;
}

export interface BuildMetrics {
  tools: number;
  testsPassed: number;
  testsTotal: number;
  securityFindings: number;
  attempts: number;
}

export interface BuildView {
  id: string;
  slug: string | null;
  status: "running" | ServerStatus;
  brief: string;
  providerLabel: string;
  model: string;
  steps: BuildStepState[];
  metrics: BuildMetrics;
  logs: LogEntry[];
  activity: ActivityEntry[];
  error: string | null;
  startedAt: number;
  endedAt: number | null;
  files: string[];
}

export type BuildEvent =
  | { seq: number; type: "log"; level: LogLevel; text: string; at: number; durationMs: number }
  | { seq: number; type: "step"; step: BuildStepState }
  | { seq: number; type: "metrics"; metrics: BuildMetrics }
  | { seq: number; type: "activity"; entry: ActivityEntry }
  | { seq: number; type: "done"; status: ServerStatus; slug: string; error?: string };

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export interface ProviderBundle {
  provider: Provider;
  model: string;
  providerId: ProviderId;
  label: string;
}

export const STEP_DEFS: Array<{ key: StepKey; label: string }> = [
  { key: "spec", label: "Spec and tool design" },
  { key: "implementation", label: "Implementation with typed schemas" },
  { key: "tests", label: "Contract and snapshot tests" },
  { key: "security", label: "Security review and secret scan" },
  { key: "docs", label: "Docs, changelog and packaging" },
];

const MAX_ATTEMPTS = 3;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function uniqueSlug(base: string): string {
  const root = ensureDir(serversDir());
  const clean = slugify(base);
  let slug = clean;
  let counter = 2;
  while (fs.existsSync(path.join(root, slug))) {
    slug = `${clean}-${counter}`;
    counter += 1;
  }
  return slug;
}

/**
 * Runs builds and publishes real events: model calls, file writes, command exit codes,
 * test counts and security findings. Nothing is timer-driven.
 */
export class BuildManager {
  private views = new Map<string, BuildView>();
  private histories = new Map<string, BuildEvent[]>();
  private listeners = new Map<string, Set<(event: BuildEvent) => void>>();
  private sequences = new Map<string, number>();
  private controllers = new Map<string, AbortController>();
  private commandCalls = 0;

  /** `override` lets tests and CI inject a deterministic provider instead of the saved model API. */
  start(input: { brief: string; options?: BuildOptions }, override?: ProviderBundle): { buildId: string } {
    const brief = (input.brief ?? "").trim();
    if (brief.length < 10) throw new Error("Describe what the server should do first. Use at least 10 characters.");
    const { provider, model, providerId, label } = override ?? requireProvider();
    const buildId = randomUUID();
    const view: BuildView = {
      id: buildId,
      slug: null,
      status: "running",
      brief,
      providerLabel: label,
      model,
      steps: STEP_DEFS.map((step) => ({ key: step.key, label: step.label, status: "pending" })),
      metrics: { tools: 0, testsPassed: 0, testsTotal: 0, securityFindings: 0, attempts: 0 },
      logs: [],
      activity: [],
      error: null,
      startedAt: Date.now(),
      endedAt: null,
      files: [],
    };
    this.views.set(buildId, view);
    this.histories.set(buildId, []);
    this.sequences.set(buildId, 0);
    const controller = new AbortController();
    this.controllers.set(buildId, controller);

    void this.run(view, provider, model, providerId, label, input.options ?? {}, controller.signal)
      .catch((error: unknown) => {
        if (controller.signal.aborted) {
          this.log(view, "warn", "build stopped by the owner.");
          this.addActivity(view, { kind: "error", status: "fail", title: "Build stopped", text: "You pressed Stop. The build was cancelled." });
          this.failRunningStep(view);
          this.finishWithFailure(view, "Build stopped.");
          return;
        }
        const { message, detail } = plainBuildError(error);
        this.log(view, "error", `build failed: ${message}`);
        // The technical cause (missing path, errno) goes to the log only, never to the feed or error panel.
        if (detail) {
          this.log(view, "dim", `  cause: ${detail}`);
          console.error(`Anvil build failed: ${message} (${detail})`);
        }
        if (error instanceof ModelRequestError) {
          // The failed model call already showed the real reason once in the feed.
          this.failRunningStep(view);
          this.finishWithFailure(view, message);
          return;
        }
        this.addActivity(view, { kind: "error", status: "fail", title: "Build failed", text: message });
        this.failRunningStep(view);
        this.finishWithFailure(view, message);
      })
      .finally(() => {
        this.controllers.delete(buildId);
      });
    return { buildId };
  }

  /** Stops a running build at once: aborts its active model call or child command. */
  cancel(buildId: string): boolean {
    const view = this.views.get(buildId);
    if (!view || view.status !== "running") return false;
    const controller = this.controllers.get(buildId);
    if (!controller || controller.signal.aborted) return false;
    controller.abort();
    return true;
  }

  get(buildId: string): BuildView | undefined {
    return this.views.get(buildId);
  }

  history(buildId: string): BuildEvent[] {
    return this.histories.get(buildId) ?? [];
  }

  subscribe(buildId: string, listener: (event: BuildEvent) => void): () => void {
    let set = this.listeners.get(buildId);
    if (!set) {
      set = new Set();
      this.listeners.set(buildId, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
    };
  }

  private emit(view: BuildView, event: DistributiveOmit<BuildEvent, "seq">, reuseSeq?: number): void {
    let seq = reuseSeq;
    if (seq === undefined) {
      seq = (this.sequences.get(view.id) ?? 0) + 1;
      this.sequences.set(view.id, seq);
    }
    const full = { ...event, seq } as BuildEvent;
    this.histories.get(view.id)?.push(full);
    const set = this.listeners.get(view.id);
    if (set) {
      for (const listener of set) {
        try {
          listener(full);
        } catch {
          // A broken SSE listener must not stop the build.
        }
      }
    }
  }

  private log(view: BuildView, level: LogLevel, text: string): void {
    const at = Date.now();
    const durationMs = 0;
    view.logs.push({ level, text, at, durationMs });
    this.emit(view, { type: "log", level, text, at, durationMs });
  }

  /**
   * Adds one entry to the live feed. Entries with the same callId update in place, so a
   * model reply streams into one feed line instead of hundreds.
   */
  private addActivity(view: BuildView, draft: ActivityDraft): void {
    const now = Date.now();
    const existing = draft.callId !== undefined ? view.activity.find((item) => item.callId === draft.callId) : undefined;
    if (existing) {
      existing.kind = draft.kind;
      existing.status = draft.status;
      existing.title = draft.title;
      existing.text = draft.text ?? "";
      existing.detail = draft.detail;
      existing.durationMs = Math.max(0, draft.durationMs ?? now - existing.at);
      if (draft.untrusted !== undefined) existing.untrusted = draft.untrusted;
      this.emit(view, { type: "activity", entry: { ...existing } }, existing.seq);
      return;
    }
    const seq = (this.sequences.get(view.id) ?? 0) + 1;
    this.sequences.set(view.id, seq);
    const at = draft.startedAt ?? now;
    const entry: ActivityEntry = {
      seq,
      at,
      kind: draft.kind,
      status: draft.status,
      title: draft.title,
      text: draft.text ?? "",
      ...(draft.detail !== undefined ? { detail: draft.detail } : {}),
      ...(draft.callId !== undefined ? { callId: draft.callId } : {}),
      durationMs: Math.max(0, draft.durationMs ?? now - at),
      ...(draft.untrusted ? { untrusted: true } : {}),
    };
    view.activity.push(entry);
    this.emit(view, { type: "activity", entry: { ...entry } }, seq);
  }

  /** Runs one child command and records it in the feed with its exit code and duration. */
  private async runCommandStep(
    view: BuildView,
    title: string,
    command: string,
    log: LogFn,
    run: () => Promise<RunResult>,
    signal?: AbortSignal,
  ): Promise<RunResult> {
    if (signal?.aborted) throw new Error("Build stopped.");
    const started = Date.now();
    const callId = `cmd-${++this.commandCalls}`;
    log("accent", `> ${command}`);
    this.addActivity(view, { kind: "command", status: "run", callId, title, text: command, startedAt: started });
    const result = await run();
    if (signal?.aborted) {
      this.addActivity(view, { kind: "command", status: "fail", callId, title, text: command, detail: "stopped by owner", durationMs: Date.now() - started });
      throw new Error("Build stopped.");
    }
    const ok = !result.timedOut && result.code === 0;
    const tail = result.output
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0)
      .slice(-6)
      .join("\n");
    const detail = `exit ${result.code}${result.timedOut ? " (stopped by timeout)" : ""}${tail ? `\n${tail}` : ""}`;
    const guarded = guardUntrusted(result.output, `${title} output`);
    this.addActivity(view, { kind: "command", status: ok ? "ok" : "fail", callId, title, text: command, detail, durationMs: Date.now() - started, ...(guarded.untrusted ? { untrusted: true } : {}) });
    if (result.timedOut) log("error", `  ${command} was stopped after ${Math.round((Date.now() - started) / 1000)}s without finishing`);
    return result;
  }

  private setStep(view: BuildView, key: StepKey, status: StepStatus): void {
    const step = view.steps.find((item) => item.key === key);
    if (!step) return;
    step.status = status;
    if (status === "running") {
      step.startedAt = Date.now();
      step.endedAt = undefined;
    } else if (status !== "pending") {
      step.endedAt = Date.now();
    }
    this.emit(view, { type: "step", step: { ...step } });
  }

  private setMetrics(view: BuildView, patch: Partial<BuildMetrics>): void {
    view.metrics = { ...view.metrics, ...patch };
    this.emit(view, { type: "metrics", metrics: { ...view.metrics } });
  }

  private recordToolRepairs(view: BuildView, repairs: ToolRepair[], log: LogFn, activity: ActivityFn): void {
    for (const repair of repairs) {
      if (repair.action === "rename") {
        log("warn", `  repaired tool file: renamed ${repair.from} to ${repair.to}`);
        activity({ kind: "write", status: "ok", title: "Rename tool file", text: `${repair.to} (renamed from ${repair.from})` });
      } else if (repair.action === "write") {
        log("warn", `  repaired tool file: wrote ${repair.to} from the tool spec`);
        activity({ kind: "write", status: "ok", title: "Repair tool file", text: `${repair.to} (written from the tool spec)` });
      } else {
        log("warn", `  removed drifted tool file ${repair.from}`);
        activity({ kind: "write", status: "ok", title: "Remove drifted tool file", text: repair.from });
      }
    }
  }

  private recordHelperRepairs(view: BuildView, repairs: HelperRepair[], log: LogFn, activity: ActivityFn): void {
    for (const repair of repairs) {
      log("warn", `  repaired helper misuse in ${repair.path} (line ${repair.line}): ${repair.change}`);
      activity({ kind: "write", status: "ok", title: "Repair helper usage", text: `${repair.path} (${repair.change})` });
    }
  }

  private failRunningStep(view: BuildView): void {
    for (const step of view.steps) {
      if (step.status === "running") this.setStep(view, step.key, "failed");
    }
    for (const step of view.steps) {
      if (step.status === "pending") this.setStep(view, step.key, "skipped");
    }
  }

  private finishWithFailure(view: BuildView, message: string): void {
    if (view.status !== "running") return;
    view.status = "failed";
    view.error = message.slice(0, 2000);
    view.endedAt = Date.now();
    if (view.slug) {
      const projectDir = path.join(serversDir(), view.slug);
      try {
        const existing = listProjectFiles(projectDir);
        const meta: ServerMeta = {
          slug: view.slug,
          packageName: `@anvil/${view.slug}`,
          displayName: view.slug,
          description: "",
          brief: view.brief,
          status: "failed",
          provider: "unknown",
          providerLabel: view.providerLabel,
          model: view.model,
          createdAt: new Date(view.startedAt).toISOString(),
          lastBuildAt: new Date().toISOString(),
          durationMs: view.endedAt - view.startedAt,
          tools: [],
          tests: null,
          testsRanAt: null,
          buildAttempts: view.metrics.attempts,
          security: { findings: [], scannedFiles: 0 },
          spec: {
            slug: view.slug,
            displayName: view.slug,
            description: "",
            packageName: `@anvil/${view.slug}`,
            api: { name: "", baseUrl: "" },
            auth: { secretName: "", header: "authorization", scheme: "Bearer" },
            tools: [],
          },
          files: existing,
          secretName: "",
          lastError: view.error,
        };
        writeMeta(projectDir, meta);
      } catch {
        // The folder may not have been created yet.
      }
    }
    this.emit(view, { type: "done", status: "failed", slug: view.slug ?? "", error: view.error });
  }

  private async run(view: BuildView, provider: Provider, model: string, providerId: ProviderId, providerLabel: string, options: BuildOptions, signal: AbortSignal): Promise<void> {
    const log: LogFn = (level, text) => this.log(view, level, text);
    const activity: ActivityFn = (draft) => this.addActivity(view, draft);
    const abortIfStopped = (): void => {
      if (signal.aborted) throw new Error("Build stopped.");
    };

    // ---------- 1. Spec ----------
    const specStarted = Date.now();
    this.setStep(view, "spec", "running");
    log("accent", `> reading brief (${view.brief.length} chars)`);
    log("dim", `  provider: ${providerLabel} · model ${model}`);
    activity({ kind: "phase", status: "run", callId: "phase-spec", title: "Spec and tool design", text: `Reading the brief (${view.brief.length} characters) with ${providerLabel} · ${model}.`, startedAt: specStarted });
    const rawSpec = await designSpec(provider, model, view.brief, log, activity, signal);
    abortIfStopped();

    const slug = uniqueSlug(rawSpec.slug);
    const spec: ServerSpec = { ...rawSpec, slug, packageName: `@anvil/${slug}` };
    const projectDir = ensureDir(path.join(serversDir(), slug));
    view.slug = slug;

    log("ok", `  spec: ${spec.displayName} · ${spec.tools.length} tools · API ${spec.api.baseUrl}`);
    log("dim", `  tools: ${spec.tools.map((tool) => `${tool.name} (${tool.kind})`).join(", ")}`);
    log("dim", `  auth: ${spec.auth.secretName} via ${spec.auth.header} (${spec.auth.scheme}) · read from the OS keychain or environment`);
    const specWrite = writeProjectFile(projectDir, ".anvil/spec.json", JSON.stringify(spec, null, 2));
    activity({ kind: "write", status: "ok", title: "Write file", text: `${specWrite.path} (${specWrite.lines} lines)`, startedAt: specWrite.at, durationMs: specWrite.durationMs });
    this.setMetrics(view, { tools: spec.tools.length });
    this.setStep(view, "spec", "done");
    activity({ kind: "phase", status: "ok", callId: "phase-spec", title: "Spec and tool design", text: `Spec: ${spec.displayName} · ${spec.tools.length} tools · API ${spec.api.baseUrl}`, durationMs: Date.now() - specStarted });

    // ---------- 2. Implementation ----------
    const implementationStarted = Date.now();
    this.setStep(view, "implementation", "running");
    const scaffolded = scaffoldProject(projectDir, spec);
    for (const write of scaffolded.writes) {
      activity({ kind: "write", status: "ok", title: "Write file", text: `${write.path} (${write.lines} lines)`, startedAt: write.at, durationMs: write.durationMs });
    }
    log("dim", `  scaffolded ${scaffolded.files.length} files: server.ts (stdio + streamable HTTP), http.ts (timeouts, retries, rate limits), auth.ts (keychain), errors.ts, redact.ts, tests, Dockerfile`);
    log("accent", "> writing TypeScript tool files with the model");
    const emitWrite: EmitWrite = (relPath, content, source) => {
      const saved = writeProjectFile(projectDir, relPath, content);
      if (source === "model") {
        log("ok", `  model wrote ${saved.path} (${saved.lines} lines)`);
        activity({ kind: "write", status: "ok", title: "Write file", text: `${saved.path} (${saved.lines} lines)`, startedAt: saved.at, durationMs: saved.durationMs });
      }
    };
    const writes = await writeToolFiles(provider, model, spec, emitWrite, log, activity, signal);
    abortIfStopped();
    const registryWrite = writeRegistry(projectDir, spec);
    log("dim", "  wrote src/registry.ts");
    activity({ kind: "write", status: "ok", title: "Write file", text: `${registryWrite.path} (generated from the spec)`, startedAt: registryWrite.at, durationMs: registryWrite.durationMs });
    if (writes.missing.length > 0) {
      log("warn", `  the model did not write: ${writes.missing.join(", ")}. The build will repair the missing tool files itself.`);
    }
    const initialRepairs = repairToolFiles(projectDir, spec);
    this.recordToolRepairs(view, initialRepairs, log, activity);
    const initialHelperRepairs = repairHelperMisuse(projectDir);
    this.recordHelperRepairs(view, initialHelperRepairs, log, activity);
    this.setStep(view, "implementation", "done");
    activity({ kind: "phase", status: "ok", title: "Implementation with typed schemas", text: `The model wrote ${writes.written.length} of ${spec.tools.length} tool files${writes.missing.length > 0 ? `; missing: ${writes.missing.join(", ")}` : ""}.`, startedAt: implementationStarted, durationMs: Date.now() - implementationStarted });

    // ---------- 3. Install, build, test, fix ----------
    this.setStep(view, "tests", "running");
    const testHolder: { summary: TestSummary | null } = { summary: null };
    let feedback = "";
    let verified = false;
    let emptyFix = false;
    const seenSignatures = new Set<string>();
    let repeatedFailure = false;

    // Set-wide tool check before the first verification: every generated tool file is
    // checked against the scaffold's real helper shapes. Known missing-.content misuse
    // was already repaired directly above; deeper helper misuse goes to one fix step now.
    const preIssues = checkGeneratedToolSet(projectDir);
    if (preIssues.length === 0) {
      log("dim", "  tool set compile check passed: all generated tool files are consistent as one set");
      activity({ kind: "tool", status: "ok", title: "Tool set compile check", text: "All generated tool files compile as one set." });
    } else {
      let issueText = formatToolSetIssues(preIssues);
      log("warn", `  tool set compile check failed before verification: ${preIssues.length} helper misuse(s) in generated tool files`);
      for (const line of issueText.split("\n").slice(0, 8)) log("warn", `  ${line}`);
      activity({ kind: "tool", status: "fail", title: "Tool set compile check failed", text: issueText.slice(0, 900) });
      feedback = `Tool set compile check failed before verification:\n${issueText}`;
      log("accent", `> sending the tool set compile error back to ${model} for a fix before verification`);
      const preFixStarted = Date.now();
      const preChanged = await fixProject(provider, model, spec, projectDir, feedback, emitWrite, log, activity, signal);
      abortIfStopped();
      if (preChanged === 0) {
        emptyFix = true;
        activity({ kind: "attempt", status: "fail", title: "Pre-verification fix done", text: "The model did not change any file after the read and retry, so Anvil stopped instead of running verification.", startedAt: preFixStarted, durationMs: Date.now() - preFixStarted });
        log("error", "  the model did not change any file after the retry; stopping now");
      } else {
        activity({ kind: "attempt", status: "ok", title: "Pre-verification fix done", text: `The model rewrote ${preChanged} file(s).`, startedAt: preFixStarted, durationMs: Date.now() - preFixStarted });
        const postRepairs = repairToolFiles(projectDir, spec);
        this.recordToolRepairs(view, postRepairs, log, activity);
        const postHelperRepairs = repairHelperMisuse(projectDir);
        this.recordHelperRepairs(view, postHelperRepairs, log, activity);
        const remainingIssues = checkGeneratedToolSet(projectDir);
        if (remainingIssues.length === 0) {
          log("ok", "  tool set compile check passed after the fix");
          activity({ kind: "tool", status: "ok", title: "Tool set compile check", text: "All generated tool files compile as one set after the fix." });
        } else {
          issueText = formatToolSetIssues(remainingIssues);
          const remainingLines = issueText.split("\n").slice(0, 8);
          for (const line of remainingLines) log("warn", `  ${line}`);
          log("warn", `  tool set compile check still reports ${remainingIssues.length} issue(s); verification will feed them back`);
          activity({ kind: "tool", status: "fail", title: "Tool set compile check", text: issueText.slice(0, 900) });
          feedback = `Tool set compile check failed before verification:\n${issueText}`;
        }
      }
    }

    for (let attempt = 1; attempt <= MAX_ATTEMPTS && !verified && !emptyFix; attempt += 1) {
      abortIfStopped();
      const attemptStarted = Date.now();
      const attemptCallId = `verify-${attempt}-${attemptStarted}`;
      this.setMetrics(view, { attempts: attempt });
      feedback = "";
      activity({ kind: "attempt", status: "run", callId: attemptCallId, title: `Verification attempt ${attempt} of ${MAX_ATTEMPTS}`, text: "Checking tool files and imports, installing dependencies, building with tsc, starting the server and running the generated tests.", startedAt: attemptStarted });

      // Direct repair and the hard source gate: every tool file, helper use and relative import must be valid before commands run.
      const repairs = repairToolFiles(projectDir, spec);
      this.recordToolRepairs(view, repairs, log, activity);
      const helperRepairs = repairHelperMisuse(projectDir);
      this.recordHelperRepairs(view, helperRepairs, log, activity);
      const missingImports = findMissingSourceImports(projectDir);
      const toolSetIssues = missingImports.length === 0 ? checkGeneratedToolSet(projectDir) : [];
      if (missingImports.length > 0) {
        feedback = `Source check failed before build:\n${formatMissingImports(missingImports)}`;
        log("error", `  source check failed: ${missingImports.length} relative import(s) point at files that do not exist`);
        for (const item of missingImports.slice(0, 8)) {
          log("error", `  ${item.importer}(${item.line},${item.column}): missing module '${item.specifier}' (expected ${item.expectedFile})`);
        }
      } else if (toolSetIssues.length > 0) {
        const issueText = formatToolSetIssues(toolSetIssues);
        feedback = `Tool set compile check failed:\n${issueText}`;
        log("error", `  tool set compile check failed: ${toolSetIssues.length} helper misuse(s) remain in generated tool files`);
        for (const line of issueText.split("\n").slice(0, 8)) log("error", `  ${line}`);
        activity({ kind: "tool", status: "fail", title: "Tool set compile check", text: issueText.slice(0, 900) });
      } else {
        log("accent", `> attempt ${attempt}/${MAX_ATTEMPTS}: npm install`);
        const install = await this.runCommandStep(view, "Install dependencies", "npm install", log, () => installProject(projectDir, (line) => log("dim", `  ${line}`), signal), signal);
        abortIfStopped();
        if (install.timedOut || install.code !== 0) {
          feedback = `npm install failed (exit ${install.code}${install.timedOut ? ", timed out" : ""}):\n${install.output.slice(-4000)}`;
          log("error", `  npm install failed (exit ${install.code})`);
        } else {
          log("ok", "  dependencies installed");
          log("accent", "> npm run build (tsc --strict)");
          const build = await this.runCommandStep(view, "TypeScript build", "npm run build", log, () => buildProject(projectDir, (line) => log("dim", `  ${line}`), signal), signal);
          abortIfStopped();
          if (build.timedOut || build.code !== 0) {
            feedback = `npm run build failed (TypeScript, exit ${build.code}${build.timedOut ? ", timed out" : ""}):\n${build.output.slice(-5000)}`;
            log("error", `  TypeScript build failed (exit ${build.code})`);
            for (const line of build.output.split(/\r?\n/).filter((item) => /error TS\d+/.test(item)).slice(0, 8)) log("error", `  ${line.trim()}`);
          } else {
            log("ok", "  TypeScript build passed");
            log("accent", "> checking that the built server starts and answers tools/list");
            const mcpStarted = Date.now();
            const serverCallId = `server-check-${attempt}-${mcpStarted}`;
            activity({ kind: "tool", status: "run", callId: serverCallId, title: "Server startup check", text: "Starting the built server over stdio and asking for tools/list.", startedAt: mcpStarted });
            let listedTools: McpToolInfo[] = [];
            let serverCheckError: string | null = null;
            try {
              listedTools = await listMcpTools(projectDir);
            } catch (error) {
              serverCheckError = errorMessage(error);
            }
            abortIfStopped();
            if (!serverCheckError) {
              const expectedNames = spec.tools.map((tool) => tool.name);
              const actualNames = listedTools.map((tool) => tool.name);
              const missingNames = expectedNames.filter((name) => !actualNames.includes(name));
              const extraNames = actualNames.filter((name) => !expectedNames.includes(name));
              const duplicates = actualNames.filter((name, index) => actualNames.indexOf(name) !== index);
              if (missingNames.length > 0 || extraNames.length > 0 || duplicates.length > 0) {
                const parts: string[] = [];
                if (missingNames.length > 0) parts.push(`missing tools: ${missingNames.join(", ")}`);
                if (extraNames.length > 0) parts.push(`unexpected tools: ${extraNames.join(", ")}`);
                if (duplicates.length > 0) parts.push(`duplicate tools: ${[...new Set(duplicates)].join(", ")}`);
                serverCheckError = `The server started but tools/list did not match the spec (${parts.join("; ")}).`;
              }
            }
            if (serverCheckError) {
              feedback = `Server startup check failed:\n${serverCheckError}`;
              log("error", `  server startup check failed: ${serverCheckError.replace(/\s+/g, " ").slice(0, 600)}`);
              activity({ kind: "tool", status: "fail", callId: serverCallId, title: "Server startup check", text: serverCheckError, durationMs: Date.now() - mcpStarted });
            } else {
              log("ok", `  server started and tools/list answered with ${listedTools.length} tools over MCP stdio`);
              activity({ kind: "tool", status: "ok", callId: serverCallId, title: "Server startup check", text: `The built server started and listed ${listedTools.length} tools over MCP stdio.`, durationMs: Date.now() - mcpStarted });
              log("accent", "> npm test (vitest: contract, snapshot, errors, security)");
              const testRun = await this.runCommandStep(
                view,
                "Generated project tests",
                "npm test",
                log,
                async () => {
                  const outcome = await runProjectTests(projectDir, (line) => log("dim", `  ${line}`), signal);
                  testHolder.summary = outcome.tests;
                  return outcome.result;
                },
                signal,
              );
              abortIfStopped();
              const summary = testHolder.summary;
              if (summary) {
                this.setMetrics(view, { testsPassed: summary.passed, testsTotal: summary.total });
                log(summary.ok ? "ok" : "warn", `  ${summary.suites.map((suite) => `${suite.key} ${suite.passed}/${suite.total}`).join("  ")}`);
                if (summary.ok && testRun.code === 0) {
                  // Hard gate before the build is called done: repairs and checks run once more.
                  const lateRepairs = repairToolFiles(projectDir, spec);
                  this.recordToolRepairs(view, lateRepairs, log, activity);
                  const lateMissing = findMissingSourceImports(projectDir);
                  if (lateMissing.length > 0) {
                    feedback = `Source check failed before the build was called done:\n${formatMissingImports(lateMissing)}`;
                    log("error", `  source check failed before done: ${lateMissing.length} relative import(s) point at files that do not exist`);
                  } else {
                    verified = true;
                  }
                } else {
                  feedback = summarizeFailures(summary, testRun.output);
                  log("warn", `  ${summary.failed} test(s) failed, ${summary.passed} passed`);
                }
              } else {
                feedback = `npm test failed before writing a report (exit ${testRun.code}${testRun.timedOut ? ", timed out" : ""}):\n${testRun.output.slice(-5000)}`;
                log("error", `  the test runner failed (exit ${testRun.code})`);
              }
            }
          }
        }
      }

      if (verified) {
        activity({ kind: "attempt", status: "ok", callId: attemptCallId, title: `Verification attempt ${attempt} of ${MAX_ATTEMPTS} passed`, text: "The generated project installed, compiled, started its MCP server, listed its tools and passed all its tests.", durationMs: Date.now() - attemptStarted });
        continue;
      }

      const signature = failureSignature(feedback);
      if (seenSignatures.has(signature)) {
        repeatedFailure = true;
        activity({ kind: "attempt", status: "fail", callId: attemptCallId, title: `Verification attempt ${attempt} of ${MAX_ATTEMPTS} failed`, text: "The same error happened again, so Anvil stopped instead of repeating it.", detail: feedback.slice(0, 900), durationMs: Date.now() - attemptStarted });
        log("error", `  the same error happened again on attempt ${attempt}; stopping now`);
        break;
      }
      seenSignatures.add(signature);
      if (attempt < MAX_ATTEMPTS) {
        activity({ kind: "attempt", status: "fail", callId: attemptCallId, title: `Verification attempt ${attempt} of ${MAX_ATTEMPTS} failed`, text: `Sending the real error back to ${model} for fix ${attempt} of ${MAX_ATTEMPTS - 1}.`, detail: feedback.slice(0, 900), durationMs: Date.now() - attemptStarted });
        log("accent", `> sending the real error back to ${model} (fix ${attempt}/${MAX_ATTEMPTS - 1})`);
        const fixStarted = Date.now();
        const changed = await fixProject(provider, model, spec, projectDir, feedback, emitWrite, log, activity, signal);
        abortIfStopped();
        if (changed === 0) {
          emptyFix = true;
          activity({ kind: "attempt", status: "fail", title: `Fix ${attempt} of ${MAX_ATTEMPTS - 1} done`, text: "The model did not change any file after the read and retry with the file contents and exact error, so Anvil stopped instead of running verification again.", startedAt: fixStarted, durationMs: Date.now() - fixStarted });
          log("error", "  the model did not change any file after the retry; stopping now");
          break;
        }
        activity({ kind: "attempt", status: "ok", title: `Fix ${attempt} of ${MAX_ATTEMPTS - 1} done`, text: `The model rewrote ${changed} file(s).`, startedAt: fixStarted, durationMs: Date.now() - fixStarted });
      } else {
        activity({ kind: "attempt", status: "fail", callId: attemptCallId, title: `Verification attempt ${attempt} of ${MAX_ATTEMPTS} failed`, text: "No fix attempts left.", detail: feedback.slice(0, 900), durationMs: Date.now() - attemptStarted });
      }
    }

    if (!verified) {
      const attemptsMade = view.metrics.attempts;
      const plainMessage = plainBuildFailureMessage(projectDir, feedback, { repeated: repeatedFailure, attempts: attemptsMade, emptyFix });
      const missingFile = parseMissingFile(feedback, projectDir);
      log(
        "error",
        repeatedFailure
          ? `verification stopped after ${attemptsMade} attempts: the same error happened again`
          : emptyFix
            ? "verification stopped: the model did not change any file after the retry"
            : `verification failed after ${attemptsMade} attempts`,
      );
      log("error", `  ${plainMessage}`);
      activity({
        kind: "error",
        status: "fail",
        title: repeatedFailure
          ? missingFile
            ? `Build stopped: the same error happened again; ${missingFile} is missing`
            : "Build stopped: the same error happened again"
          : emptyFix
            ? "Build stopped: the model did not change any file"
            : `Build failed after ${attemptsMade} attempts`,
        text: plainMessage,
        detail: feedback.slice(0, 1200),
      });
      view.error = plainMessage.slice(0, 2000);
      this.setStep(view, "tests", "failed");
      for (const step of view.steps) if (step.status === "pending") this.setStep(view, step.key, "skipped");
      this.writeFinalMeta(view, projectDir, spec, providerId, providerLabel, model, "failed", testHolder.summary);
      view.status = "failed";
      view.endedAt = Date.now();
      log("error", `done. ${slug} failed verification. The project folder is ${projectDir}.`);
      this.emit(view, { type: "done", status: "failed", slug, error: view.error });
      return;
    }
    abortIfStopped();
    this.setStep(view, "tests", "done");

    // ---------- 4. Security review ----------
    let security: SecurityReport = { findings: [], scannedFiles: 0 };
    if (options.securityReview === false) {
      for (const step of view.steps) if (step.key === "security" && step.status === "pending") this.setStep(view, "security", "skipped");
      log("dim", "> security review skipped by request");
    } else {
      this.setStep(view, "security", "running");
      log("accent", "> security review: secret scan, forbidden APIs, unsafe calls");
      security = scanProject(projectDir, spec);
      this.setMetrics(view, { securityFindings: security.findings.length });
      log("dim", `  scanned ${security.scannedFiles} files (source, docs, config and dist)`);
      if (security.findings.length === 0) {
        log("ok", "  no secrets in code, logs or build output");
        log("ok", "  injection, SSRF and redaction tests passed; every tool file uses ctx.request and strict schemas");
      } else {
        for (const finding of security.findings.slice(0, 15)) {
          log(finding.severity === "high" ? "error" : "warn", `  [${finding.severity}] ${finding.file}: ${finding.message}`);
        }
      }
      this.setStep(view, "security", "done");
    }

    // ---------- 5. Docs and packaging ----------
    const docsStarted = Date.now();
    this.setStep(view, "docs", "running");
    log("accent", "> docs + packaging: asking the built server for tools/list");
    let mcpTools: McpToolInfo[] = [];
    const mcpStarted = Date.now();
    activity({ kind: "tool", status: "run", callId: "mcp-tools-list", title: "MCP tools/list", text: "Asking the built server for its tools/list over stdio.", startedAt: mcpStarted });
    try {
      mcpTools = await listMcpTools(projectDir);
      abortIfStopped();
      log("ok", `  tools/list answered with ${mcpTools.length} tools over MCP stdio`);
      activity({ kind: "tool", status: "ok", callId: "mcp-tools-list", title: "MCP tools/list", text: `The built server listed ${mcpTools.length} tools over MCP stdio.`, durationMs: Date.now() - mcpStarted });
    } catch (error) {
      log("warn", `  tools/list failed: ${errorMessage(error)}. Docs fall back to the spec.`);
      activity({ kind: "tool", status: "fail", callId: "mcp-tools-list", title: "MCP tools/list", text: `tools/list failed: ${errorMessage(error)}. Docs fall back to the spec.`, durationMs: Date.now() - mcpStarted });
    }
    const docs = writeDocs(projectDir, spec, mcpTools);
    for (const write of docs.writes) {
      activity({ kind: "write", status: "ok", title: "Write file", text: `${write.path} (${write.lines} lines)`, startedAt: write.at, durationMs: write.durationMs });
    }
    log("dim", `  wrote ${docs.files.join(", ")}`);
    this.setStep(view, "docs", "done");
    activity({ kind: "phase", status: "ok", title: "Docs, changelog and packaging", text: `Wrote ${docs.files.join(", ")}.`, startedAt: docsStarted, durationMs: Date.now() - docsStarted });

    const status: ServerStatus = security.findings.length === 0 ? "ready" : "needs_review";
    const meta = this.writeFinalMeta(view, projectDir, spec, providerId, providerLabel, model, status, testHolder.summary, security);
    view.files = meta.files;
    view.status = status;
    view.endedAt = Date.now();
    if (status === "ready") log("ok", `done. ${slug} is verified and ready to export.`);
    else log("warn", `done. ${slug} is built and tested, with ${security.findings.length} security finding(s) to review.`);
    activity({ kind: "info", status: "ok", title: "Build finished", text: status === "ready" ? `${slug} is verified and ready to export.` : `${slug} is built and tested, with ${security.findings.length} security finding(s) to review.` });
    this.emit(view, { type: "done", status, slug });
  }

  private writeFinalMeta(
    view: BuildView,
    projectDir: string,
    spec: ServerSpec,
    providerId: ProviderId,
    providerLabel: string,
    model: string,
    status: ServerStatus,
    tests: TestSummary | null,
    security: SecurityReport = { findings: [], scannedFiles: 0 },
  ): ServerMeta {
    const now = Date.now();
    const meta: ServerMeta = {
      slug: spec.slug,
      packageName: spec.packageName,
      displayName: spec.displayName,
      description: spec.description,
      brief: view.brief,
      status,
      provider: providerId,
      providerLabel,
      model,
      createdAt: new Date(view.startedAt).toISOString(),
      lastBuildAt: new Date(now).toISOString(),
      durationMs: now - view.startedAt,
      tools: spec.tools.map((tool) => tool.name),
      tests,
      testsRanAt: tests ? new Date(now).toISOString() : null,
      buildAttempts: view.metrics.attempts,
      security,
      spec,
      files: listProjectFiles(projectDir),
      secretName: spec.auth.secretName,
      ...(view.error ? { lastError: view.error } : {}),
    };
    writeMeta(projectDir, meta);
    return meta;
  }
}

export const buildManager = new BuildManager();
