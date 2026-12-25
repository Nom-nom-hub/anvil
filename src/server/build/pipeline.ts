import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { listMcpTools, type McpToolInfo } from "../mcp.js";
import { requireProvider } from "../model-config.js";
import { ensureDir, serversDir } from "../paths.js";
import { listProjectFiles, writeMeta, type ServerMeta, type ServerStatus } from "../projects.js";
import type { Provider, ProviderId } from "../providers/types.js";
import { designSpec, fixProject, writeToolFiles, type EmitWrite, type LogLevel, type LogFn } from "./agent.js";
import { writeDocs } from "./docs.js";
import { scaffoldProject, writeRegistry } from "./scaffold.js";
import { scanProject, type SecurityReport } from "./security.js";
import { slugify, type ServerSpec } from "./spec.js";
import { buildProject, installProject, runProjectTests, summarizeFailures, type TestSummary } from "./verify.js";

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
  error: string | null;
  startedAt: number;
  endedAt: number | null;
  files: string[];
}

export type BuildEvent =
  | { seq: number; type: "log"; level: LogLevel; text: string; at: number }
  | { seq: number; type: "step"; step: BuildStepState }
  | { seq: number; type: "metrics"; metrics: BuildMetrics }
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

  /** `override` lets tests and CI inject a deterministic provider instead of the saved model API. */
  start(input: { brief: string; options?: BuildOptions }, override?: ProviderBundle): { buildId: string } {
    const brief = (input.brief ?? "").trim();
    if (brief.length < 10) throw new Error("Describe what the server should do first. Use at least 10 characters.");
    if (brief.length > 8000) throw new Error("The brief is too long. Keep it under 8000 characters.");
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
      error: null,
      startedAt: Date.now(),
      endedAt: null,
      files: [],
    };
    this.views.set(buildId, view);
    this.histories.set(buildId, []);
    this.sequences.set(buildId, 0);

    void this.run(view, provider, model, providerId, label, input.options ?? {}).catch((error: unknown) => {
      const message = errorMessage(error);
      this.log(view, "error", `build failed: ${message}`);
      this.failRunningStep(view);
      this.finishWithFailure(view, message);
    });
    return { buildId };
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

  private emit(view: BuildView, event: DistributiveOmit<BuildEvent, "seq">): void {
    const seq = (this.sequences.get(view.id) ?? 0) + 1;
    this.sequences.set(view.id, seq);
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
    view.logs.push({ level, text, at });
    this.emit(view, { type: "log", level, text, at });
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

  private async run(view: BuildView, provider: Provider, model: string, providerId: ProviderId, providerLabel: string, options: BuildOptions): Promise<void> {
    const log: LogFn = (level, text) => this.log(view, level, text);

    // ---------- 1. Spec ----------
    this.setStep(view, "spec", "running");
    log("accent", `> reading brief (${view.brief.length} chars)`);
    log("dim", `  provider: ${providerLabel} · model ${model}`);
    const rawSpec = await designSpec(provider, model, view.brief, log);

    const slug = uniqueSlug(rawSpec.slug);
    const spec: ServerSpec = { ...rawSpec, slug, packageName: `@anvil/${slug}` };
    const projectDir = ensureDir(path.join(serversDir(), slug));
    view.slug = slug;

    log("ok", `  spec: ${spec.displayName} · ${spec.tools.length} tools · API ${spec.api.baseUrl}`);
    log("dim", `  tools: ${spec.tools.map((tool) => `${tool.name} (${tool.kind})`).join(", ")}`);
    log("dim", `  auth: ${spec.auth.secretName} via ${spec.auth.header} (${spec.auth.scheme}) · read from the OS keychain or environment`);
    ensureDir(path.join(projectDir, ".anvil"));
    fs.writeFileSync(path.join(projectDir, ".anvil", "spec.json"), JSON.stringify(spec, null, 2), "utf8");
    this.setMetrics(view, { tools: spec.tools.length });
    this.setStep(view, "spec", "done");

    // ---------- 2. Implementation ----------
    this.setStep(view, "implementation", "running");
    const scaffolded = scaffoldProject(projectDir, spec);
    log("dim", `  scaffolded ${scaffolded.files.length} files: server.ts (stdio + streamable HTTP), http.ts (timeouts, retries, rate limits), auth.ts (keychain), errors.ts, redact.ts, tests, Dockerfile`);
    log("accent", "> writing TypeScript tool files with the model");
    const emitWrite: EmitWrite = (relPath, content, source) => {
      const target = path.join(projectDir, relPath);
      ensureDir(path.dirname(target));
      fs.writeFileSync(target, content, "utf8");
      if (source === "model") log("ok", `  model wrote ${relPath} (${content.split("\n").length} lines)`);
    };
    const writes = await writeToolFiles(provider, model, spec, emitWrite, log);
    writeRegistry(projectDir, spec);
    log("dim", "  wrote src/registry.ts");
    if (writes.missing.length > 0) {
      log("warn", `  the model did not write: ${writes.missing.join(", ")}. Verification will report the real errors.`);
    }
    this.setStep(view, "implementation", "done");

    // ---------- 3. Install, build, test, fix ----------
    this.setStep(view, "tests", "running");
    let tests: TestSummary | null = null;
    let feedback = "";
    let verified = false;

    for (let attempt = 1; attempt <= MAX_ATTEMPTS && !verified; attempt += 1) {
      this.setMetrics(view, { attempts: attempt });
      log("accent", `> attempt ${attempt}/${MAX_ATTEMPTS}: npm install`);
      const install = await installProject(projectDir, (line) => log("dim", `  ${line}`));
      if (install.timedOut || install.code !== 0) {
        feedback = `npm install failed (exit ${install.code}${install.timedOut ? ", timed out" : ""}):\n${install.output.slice(-4000)}`;
        log("error", `  npm install failed (exit ${install.code})`);
      } else {
        log("ok", "  dependencies installed");
        log("accent", "> npm run build (tsc --strict)");
        const build = await buildProject(projectDir, (line) => log("dim", `  ${line}`));
        if (build.timedOut || build.code !== 0) {
          feedback = `npm run build failed (TypeScript, exit ${build.code}${build.timedOut ? ", timed out" : ""}):\n${build.output.slice(-5000)}`;
          log("error", `  TypeScript build failed (exit ${build.code})`);
          for (const line of build.output.split(/\r?\n/).filter((item) => /error TS\d+/.test(item)).slice(0, 8)) log("error", `  ${line.trim()}`);
        } else {
          log("ok", "  TypeScript build passed");
          log("accent", "> npm test (vitest: contract, snapshot, errors, security)");
          const { result, tests: summary } = await runProjectTests(projectDir);
          tests = summary;
          if (summary) {
            this.setMetrics(view, { testsPassed: summary.passed, testsTotal: summary.total });
            log(summary.ok ? "ok" : "warn", `  ${summary.suites.map((suite) => `${suite.key} ${suite.passed}/${suite.total}`).join("  ")}`);
            if (summary.ok && result.code === 0) {
              verified = true;
            } else {
              feedback = summarizeFailures(summary, result.output);
              log("warn", `  ${summary.failed} test(s) failed, ${summary.passed} passed`);
            }
          } else {
            feedback = `npm test failed before writing a report (exit ${result.code}${result.timedOut ? ", timed out" : ""}):\n${result.output.slice(-5000)}`;
            log("error", `  the test runner failed (exit ${result.code})`);
          }
        }
      }

      if (!verified && attempt < MAX_ATTEMPTS) {
        log("accent", `> sending the real error back to ${model} (fix ${attempt}/${MAX_ATTEMPTS - 1})`);
        const changed = await fixProject(provider, model, spec, projectDir, feedback, emitWrite, log);
        if (changed === 0) log("warn", "  the model did not change any file. Running verification again as-is.");
      }
    }

    if (!verified) {
      log("error", `verification failed after ${MAX_ATTEMPTS} attempts`);
      view.error = feedback.slice(0, 2000);
      this.setStep(view, "tests", "failed");
      for (const step of view.steps) if (step.status === "pending") this.setStep(view, step.key, "skipped");
      this.writeFinalMeta(view, projectDir, spec, providerId, providerLabel, model, "failed", tests);
      view.status = "failed";
      view.endedAt = Date.now();
      log("error", `done. ${slug} failed verification. Open its folder to inspect the real errors.`);
      this.emit(view, { type: "done", status: "failed", slug, error: view.error });
      return;
    }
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
    this.setStep(view, "docs", "running");
    log("accent", "> docs + packaging: asking the built server for tools/list");
    let mcpTools: McpToolInfo[] = [];
    try {
      mcpTools = await listMcpTools(projectDir);
      log("ok", `  tools/list answered with ${mcpTools.length} tools over MCP stdio`);
    } catch (error) {
      log("warn", `  tools/list failed: ${errorMessage(error)}. Docs fall back to the spec.`);
    }
    const docFiles = writeDocs(projectDir, spec, mcpTools);
    log("dim", `  wrote ${docFiles.join(", ")}, Dockerfile`);
    this.setStep(view, "docs", "done");

    const status: ServerStatus = security.findings.length === 0 ? "ready" : "needs_review";
    const meta = this.writeFinalMeta(view, projectDir, spec, providerId, providerLabel, model, status, tests, security);
    view.files = meta.files;
    view.status = status;
    view.endedAt = Date.now();
    if (status === "ready") log("ok", `done. ${slug} is verified and ready to export.`);
    else log("warn", `done. ${slug} is built and tested, with ${security.findings.length} security finding(s) to review.`);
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
