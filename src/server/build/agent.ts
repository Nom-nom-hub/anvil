import fs from "node:fs";
import path from "node:path";
import type { ChatMessage, ChatResponse, Provider, ToolSchema } from "../providers/types.js";
import {
  FIX_SYSTEM_PROMPT,
  READ_FILE_TOOL,
  SPEC_SYSTEM_PROMPT,
  WRITE_FILE_TOOL,
  buildFixPrompt,
  buildFixRetryPrompt,
  buildToolPrompt,
  buildWriteSystemPrompt,
  isAllowedFixPath,
} from "./prompts.js";
import { guardUntrusted } from "../untrusted.js";
import { extractJsonObject, normalizeSpec, serverSpecSchema, type ServerSpec } from "./spec.js";
import { routeToolWrite, toolRelPath } from "./source-check.js";

export type LogLevel = "info" | "accent" | "ok" | "warn" | "error" | "dim";
export type LogFn = (level: LogLevel, text: string) => void;
export type EmitWrite = (relPath: string, content: string, source: "model" | "scaffold") => void;

/** Structured entries for the live activity feed. The pipeline adds seq and time. */
export type ActivityKind = "phase" | "model" | "write" | "tool" | "command" | "attempt" | "result" | "info" | "error";
export interface ActivityDraft {
  kind: ActivityKind;
  status?: "run" | "ok" | "fail";
  title: string;
  text?: string;
  detail?: string;
  callId?: string;
  durationMs?: number;
  /** When the work behind this entry started, if it is not the moment the entry is added. */
  startedAt?: number;
  /** The result looked like prompt-injection text and was wrapped as untrusted data. */
  untrusted?: boolean;
}
export type ActivityFn = (entry: ActivityDraft) => void;

function parseArgs(raw: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(raw && raw.trim().length > 0 ? raw : "{}") as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeRel(requested: string): string {
  return requested.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

function relativeToRoot(requested: string, rootName: string): string | undefined {
  const rel = normalizeRel(requested);
  const index = rel.indexOf(`${rootName}/`);
  if (rel.startsWith(`${rootName}/`)) return rel;
  if (index > 0) return rel.slice(index);
  return undefined;
}

function elapsed(ms: number): string {
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes}m ${seconds}s`;
}

function linesOf(content: string): number {
  return content.split("\n").length;
}

/** A model request that failed on its own (network, HTTP or stream error), with the real reason. */
export class ModelRequestError extends Error {
  constructor(
    message: string,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = "ModelRequestError";
  }
}

interface ModelCallOptions {
  /** Short name of what this call is for, shown in the feed. */
  stage: string;
  messages: ChatMessage[];
  tools?: ToolSchema[];
  maxTokens: number;
  temperature: number;
  activity?: ActivityFn;
  signal?: AbortSignal;
}

let callCounter = 0;

/**
 * Runs one model call and streams what the model sends into the live feed.
 * The feed entry shows "waiting on the model" at once, then model reasoning and
 * text as it arrives, then the duration and the tool calls in the reply.
 */
async function callModel(provider: Provider, model: string, options: ModelCallOptions, log: LogFn): Promise<ChatResponse> {
  const callId = `m${Date.now().toString(36)}-${++callCounter}`;
  const started = Date.now();
  let reasoning = "";
  let text = "";
  let lastEmit = 0;
  let pending: NodeJS.Timeout | undefined;

  const compose = (footer: string): string => {
    const parts: string[] = [];
    if (reasoning.trim().length > 0) parts.push(`Thinking:\n${reasoning.trim()}`);
    if (text.trim().length > 0) parts.push(`Model text:\n${text.trim()}`);
    if (footer.length > 0) parts.push(footer);
    if (parts.length === 0) return "Waiting on the model…";
    return parts.join("\n\n");
  };
  const emit = (status: "run" | "ok" | "fail", footer = "", durationMs?: number): void => {
    options.activity?.({ kind: "model", status, callId, title: options.stage, text: compose(footer), durationMs });
  };
  const progress = (): void => {
    const now = Date.now();
    if (now - lastEmit >= 140) {
      lastEmit = now;
      emit("run");
    } else if (!pending) {
      pending = setTimeout(() => {
        pending = undefined;
        lastEmit = Date.now();
        emit("run");
      }, 150);
    }
  };

  emit("run");
  log("dim", `  waiting on ${model}: ${options.stage}…`);
  try {
    const response = await provider.chat({
      model,
      messages: options.messages,
      tools: options.tools,
      maxTokens: options.maxTokens,
      temperature: options.temperature,
      onDelta: (delta) => {
        text += delta;
        progress();
      },
      onReasoning: (delta) => {
        reasoning += delta;
        progress();
      },
      signal: options.signal,
    });
    if (pending) clearTimeout(pending);
    if (text.trim().length === 0 && response.content.trim().length > 0) text = response.content;
    const durationMs = Date.now() - started;
    const called = response.toolCalls.map((call) => call.name).join(", ");
    const empty = response.content.trim().length === 0 && response.toolCalls.length === 0;
    const footer = empty
      ? "The model replied with no text and no tool call."
      : `Reply: ${response.content.trim().length > 0 ? `${response.content.trim().length} chars of text` : "no text"}${called ? `, tool calls: ${called}` : ""}.`;
    emit("ok", footer, durationMs);
    log("ok", `  ${options.stage}: model answered in ${elapsed(durationMs)}${called ? ` (${called})` : ""}`);
    return response;
  } catch (error) {
    if (pending) clearTimeout(pending);
    const message = messageOf(error);
    const stopped = options.signal?.aborted === true;
    emit("fail", stopped ? "Stopped by the owner." : `Failed: ${message}`, Date.now() - started);
    if (stopped) throw error;
    log("error", `  ${options.stage} failed: ${message}`);
    throw error instanceof ModelRequestError ? error : new ModelRequestError(message, error);
  }
}

/** Step 1: asks the model for a structured spec and validates it. Tries 3 times on a bad reply; a request that dies stops at once. */
export async function designSpec(provider: Provider, model: string, brief: string, log: LogFn, activity?: ActivityFn, signal?: AbortSignal): Promise<ServerSpec> {
  const messages: ChatMessage[] = [
    { role: "system", content: SPEC_SYSTEM_PROMPT },
    { role: "user", content: `BRIEF:\n${brief}\n\nReturn the spec JSON object now.` },
  ];
  let lastError = "";
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    if (signal?.aborted) throw new ModelRequestError("Build stopped.");
    const attemptStarted = Date.now();
    const attemptCallId = `spec-attempt-${attempt}`;
    const attemptTitle = `Spec attempt ${attempt} of 3`;
    log("accent", `> asking ${model} to design the server spec (attempt ${attempt}/3)`);
    activity?.({ kind: "attempt", status: "run", callId: attemptCallId, title: attemptTitle, text: `Asking ${model} for the structured spec JSON.`, startedAt: attemptStarted });
    let response: ChatResponse;
    try {
      response = await callModel(provider, model, { stage: `Design the server spec (attempt ${attempt}/3)`, messages, maxTokens: 8192, temperature: 0.2, activity, signal }, log);
    } catch (error) {
      const message = messageOf(error);
      log("warn", `  spec attempt ${attempt} failed: ${message}`);
      activity?.({ kind: "attempt", status: "fail", callId: attemptCallId, title: attemptTitle, text: "The model request failed.", durationMs: Date.now() - attemptStarted });
      if (signal?.aborted) throw error;
      throw error instanceof ModelRequestError ? error : new ModelRequestError(message, error);
    }
    const content = response.content.trim();
    if (content) log("dim", `  model: ${content.replace(/\s+/g, " ").slice(0, 160)}`);
    const json = extractJsonObject(content);
    if (json === undefined) {
      lastError = content.length === 0
        ? "The reply was empty: the model sent no text and no JSON object."
        : "The reply did not contain a JSON object.";
    } else {
      const parsed = serverSpecSchema.safeParse(json);
      if (parsed.success) {
        try {
          const spec = normalizeSpec(parsed.data);
          activity?.({ kind: "attempt", status: "ok", callId: attemptCallId, title: attemptTitle, text: `Accepted: Spec "${spec.displayName}" with ${spec.tools.length} tools for ${spec.api.name}.`, durationMs: Date.now() - attemptStarted });
          return spec;
        } catch (error) {
          lastError = messageOf(error);
        }
      } else {
        lastError = parsed.error.issues
          .slice(0, 6)
          .map((issue) => `${issue.path.map(String).join(".") || "(root)"}: ${issue.message}`)
          .join("; ");
      }
    }
    log("warn", `  spec attempt ${attempt} was not usable: ${lastError.slice(0, 200)}`);
    activity?.({ kind: "attempt", status: "fail", callId: attemptCallId, title: attemptTitle, text: `The reply could not be used: ${lastError.slice(0, 500)}`, durationMs: Date.now() - attemptStarted });
    messages.push(
      { role: "assistant", content: content || "(empty reply)" },
      { role: "user", content: `That spec is not usable: ${lastError}\nReply with ONE corrected JSON object only, using the exact shape from the system prompt.` },
    );
  }
  throw new Error(`The model did not return a valid spec after 3 attempts. Last error: ${lastError}`);
}

export interface ToolWriteResult {
  written: string[];
  missing: string[];
}

/**
 * Step 2: one model call per tool. The model writes src/tools/<name>.ts through the
 * write_file tool. Nothing from the reply is trusted until it is written to disk and compiled.
 */
export async function writeToolFiles(
  provider: Provider,
  model: string,
  spec: ServerSpec,
  emitWrite: EmitWrite,
  log: LogFn,
  activity?: ActivityFn,
  signal?: AbortSignal,
): Promise<ToolWriteResult> {
  const written: string[] = [];
  const missing: string[] = [];
  const allNames = spec.tools.map((tool) => tool.name);

  for (const tool of spec.tools) {
    if (signal?.aborted) throw new ModelRequestError("Build stopped.");
    const relPath = toolRelPath(tool.name);
    log("accent", `> writing ${relPath}`);
    const messages: ChatMessage[] = [
      { role: "system", content: buildWriteSystemPrompt() },
      { role: "user", content: buildToolPrompt(spec, tool, allNames) },
    ];
    let done = false;
    const toolStarted = Date.now();
    let lastAttemptCallId = `write-${relPath}-1`;

    for (let attempt = 1; attempt <= 2 && !done; attempt += 1) {
      if (signal?.aborted) throw new ModelRequestError("Build stopped.");
      const attemptStarted = Date.now();
      const attemptCallId = `write-${relPath}-${attempt}`;
      lastAttemptCallId = attemptCallId;
      activity?.({ kind: "attempt", status: "run", callId: attemptCallId, title: `Write ${relPath} (attempt ${attempt}/2)`, text: `Asking ${model} to write ${relPath} with the write_file tool.`, startedAt: attemptStarted });
      let response: ChatResponse;
      try {
        response = await callModel(provider, model, { stage: `Write ${relPath} (attempt ${attempt}/2)`, messages, tools: [WRITE_FILE_TOOL], maxTokens: 16000, temperature: 0.1, activity, signal }, log);
      } catch (error) {
        const message = messageOf(error);
        log("warn", `  the model call for ${relPath} failed (attempt ${attempt}/2): ${message}`);
        activity?.({ kind: "attempt", status: "fail", callId: attemptCallId, title: `Write ${relPath} failed (attempt ${attempt}/2)`, text: "The model request failed.", durationMs: Date.now() - attemptStarted });
        if (signal?.aborted) throw error;
        throw error instanceof ModelRequestError ? error : new ModelRequestError(message, error);
      }
      if (response.toolCalls.length === 0) {
        const why = response.content.trim().length > 0 ? "the reply had text but no write_file call" : "the reply was empty";
        log("warn", `  model replied without a write_file call (attempt ${attempt}/2): ${why}`);
        activity?.({ kind: "attempt", status: "fail", callId: attemptCallId, title: `No write_file call for ${relPath} (attempt ${attempt}/2)`, text: `The model answered, but "${why}". Asking again.`, durationMs: Date.now() - attemptStarted });
        messages.push(
          { role: "assistant", content: response.content || "(no tool call)" },
          { role: "user", content: `Do not explain. Call the write_file tool now with path "${relPath}" and the complete file content.` },
        );
        continue;
      }
      messages.push({ role: "assistant", content: response.content, toolCalls: response.toolCalls });
      for (const call of response.toolCalls) {
        const args = parseArgs(call.arguments);
        const requested = typeof args?.path === "string" ? args.path : "";
        const content = typeof args?.content === "string" ? args.content : "";
        activity?.({ kind: "tool", status: "ok", title: call.name, text: `${call.name} → ${requested || "(no path)"}` });
        const target = call.name === "write_file" ? relativeToRoot(requested, "src") : undefined;
        if (!target || !content || !target.startsWith("src/")) {
          log("dim", `  ignored ${call.name}${requested ? ` -> ${requested}` : ""}`);
          const reason = call.name !== "write_file" ? `Anvil asked for write_file, not ${call.name}.` : !requested ? "The tool call had no path." : !content ? "The tool call had no file content." : `Path "${requested}" is not under src/.`;
          const rejected = guardUntrusted(`Rejected. Call write_file with path "${relPath}" and the complete file content.`, `${call.name} result`);
          activity?.({ kind: "result", status: "fail", title: `${call.name} rejected`, text: reason, ...(rejected.untrusted ? { untrusted: true } : {}) });
          messages.push({ role: "tool", toolCallId: call.id, name: call.name, content: rejected.text });
          continue;
        }
        const exactTarget = routeToolWrite(target, content, spec, relPath);
        if (exactTarget !== target) {
          log("warn", `  the model wrote ${requested || target}; saved it as ${exactTarget} (the name the registry imports)`);
          activity?.({ kind: "info", status: "ok", title: "Exact tool path", text: `Model path ${requested || target} was saved as ${exactTarget}.` });
        }
        emitWrite(exactTarget, content, "model");
        const saved = guardUntrusted(`Saved ${exactTarget} (${linesOf(content)} lines).`, `${call.name} result`);
        activity?.({ kind: "result", status: "ok", title: "Saved", text: `${exactTarget} (${linesOf(content)} lines)`, ...(saved.untrusted ? { untrusted: true } : {}) });
        messages.push({ role: "tool", toolCallId: call.id, name: call.name, content: saved.text });
        if (exactTarget === relPath) done = true;
      }
    }

    if (done) {
      written.push(relPath);
      activity?.({ kind: "attempt", status: "ok", callId: lastAttemptCallId, title: `Wrote ${relPath}`, text: `${model} wrote ${relPath}.`, durationMs: Date.now() - toolStarted });
    } else {
      missing.push(relPath);
      log("warn", `  the model did not write ${relPath}`);
      activity?.({ kind: "attempt", status: "fail", callId: lastAttemptCallId, title: `Missing ${relPath}`, text: `The model did not write ${relPath} after 2 attempts. Verification will report the real errors.`, durationMs: Date.now() - toolStarted });
    }
  }
  return { written, missing };
}

function collectFixFiles(projectDir: string, extraPaths: string[]): Array<{ path: string; content: string }> {
  const files: Array<{ path: string; content: string }> = [];
  let budget = 42_000;
  const add = (rel: string, cap = 9_000) => {
    if (budget <= 0) return;
    try {
      const content = fs.readFileSync(path.join(projectDir, rel), "utf8");
      const clipped = content.length > cap ? `${content.slice(0, cap)}\n// ... truncated ...` : content;
      files.push({ path: rel, content: clipped });
      budget -= clipped.length;
    } catch {
      // Missing files are simply not included.
    }
  };
  const toolsDir = path.join(projectDir, "src", "tools");
  const toolFiles: string[] = [];
  try {
    for (const file of fs.readdirSync(toolsDir).filter((name) => name.endsWith(".ts")).sort()) toolFiles.push(`src/tools/${file}`);
  } catch {
    // No tools folder yet.
  }
  const ordered = [...new Set([...extraPaths, ...toolFiles])].filter((rel) => rel.startsWith("src/tools/"));
  for (const rel of ordered) add(rel);
  add("src/registry.ts", 4_000);
  add("test/helpers.ts", 4_000);
  return files;
}

/**
 * Sends the real build or test error back to the model. One fix step gets up to two
 * model calls: a read-only reply is shown its file contents back in the same step and
 * then asked for the edit; an empty reply gets an immediate retry with the file
 * contents and exact error. Returns the number of files whose content really changed.
 */
export async function fixProject(
  provider: Provider,
  model: string,
  spec: ServerSpec,
  projectDir: string,
  feedback: string,
  emitWrite: EmitWrite,
  log: LogFn,
  activity?: ActivityFn,
  signal?: AbortSignal,
): Promise<number> {
  const mentioned = [...feedback.matchAll(/src\/tools\/[a-z0-9_]+\.ts|[a-z0-9_]+\.test\.ts/g)].map((match) => match[0]);
  const extra = mentioned.filter((rel) => rel.startsWith("src/tools/"));
  const files = collectFixFiles(projectDir, extra);
  const guardedFeedback = guardUntrusted(feedback, "command output");
  const messages: ChatMessage[] = [
    { role: "system", content: FIX_SYSTEM_PROMPT },
    { role: "user", content: buildFixPrompt(spec, files, guardedFeedback.text) },
  ];
  const changedFiles = new Set<string>();
  let readAny = false;

  for (let callIndex = 1; callIndex <= 2; callIndex += 1) {
    if (signal?.aborted) throw new ModelRequestError("Build stopped.");
    const callStarted = Date.now();
    let response: ChatResponse;
    try {
      response = await callModel(
        provider,
        model,
        {
          stage: `Fix the build errors (fix call ${callIndex} of 2)`,
          messages,
          // Call 1 can read and write. Call 2 asks for the edit only: read results are already in the conversation.
          tools: callIndex === 1 ? [WRITE_FILE_TOOL, READ_FILE_TOOL] : [WRITE_FILE_TOOL],
          maxTokens: 16000,
          temperature: 0.1,
          activity,
          signal,
        },
        log,
      );
    } catch (error) {
      if (signal?.aborted) throw error;
      const message = messageOf(error);
      throw error instanceof ModelRequestError ? error : new ModelRequestError(message, error);
    }

    if (response.toolCalls.length === 0) {
      const why =
        response.content.trim().length > 0
          ? `the reply had text but no tool call: ${response.content.trim().replace(/\s+/g, " ").slice(0, 200)}`
          : "the reply was empty";
      log("dim", `  fix call ${callIndex}/2: the model requested no file changes (${why})`);
      activity?.({
        kind: "result",
        status: "fail",
        title: `Fix call ${callIndex}/2: no file changes`,
        text: `The model did not ask for a file change: ${why}`,
        startedAt: callStarted,
        durationMs: Date.now() - callStarted,
      });
      messages.push({ role: "assistant", content: response.content || "(no tool call)" });
      if (callIndex === 1) {
        messages.push({ role: "user", content: buildFixRetryPrompt(spec, guardedFeedback.text, files) });
        continue;
      }
      break;
    }

    messages.push({ role: "assistant", content: response.content, toolCalls: response.toolCalls });
    let callWrites = 0;
    let callReads = 0;
    for (const call of response.toolCalls) {
      const args = parseArgs(call.arguments);
      const rel = typeof args?.path === "string" ? normalizeRel(args.path) : "";
      if (call.name === "read_file") {
        if (callIndex > 1) {
          const rejected = guardUntrusted(
            "Rejected. The file contents are already shown above. Call write_file now with the corrected file content.",
            `${call.name} result`,
          );
          activity?.({ kind: "result", status: "fail", title: "read_file rejected", text: "Call write_file now; the file contents are already shown above.", ...(rejected.untrusted ? { untrusted: true } : {}) });
          messages.push({ role: "tool", toolCallId: call.id, name: call.name, content: rejected.text });
          continue;
        }
        const safe = isAllowedFixPath(rel) && fs.existsSync(path.join(projectDir, rel));
        const content = safe ? fs.readFileSync(path.join(projectDir, rel), "utf8").slice(0, 24_000) : "";
        const missing = `File not found or not readable: ${rel || "(empty path)"}`;
        const guarded = guardUntrusted(safe ? content : missing, `read_file ${rel || "(empty path)"}`);
        activity?.({ kind: "tool", status: "ok", title: call.name, text: `${call.name} → ${rel || "(no path)"}`, ...(guarded.untrusted ? { untrusted: true } : {}) });
        activity?.({ kind: "result", status: safe ? "ok" : "fail", title: safe ? "Read" : "Read rejected", text: safe ? `${rel} (${linesOf(content)} lines)` : missing });
        messages.push({ role: "tool", toolCallId: call.id, name: call.name, content: guarded.text });
        callReads += 1;
        readAny = true;
        continue;
      }
      activity?.({ kind: "tool", status: "ok", title: call.name, text: `${call.name} → ${rel || "(no path)"}` });
      const content = typeof args?.content === "string" ? args.content : "";
      if (call.name === "write_file" && rel && content && isAllowedFixPath(rel)) {
        const exactRel = rel.startsWith("src/tools/") ? routeToolWrite(rel, content, spec) : rel;
        let existing: string | undefined;
        try {
          existing = fs.readFileSync(path.join(projectDir, exactRel), "utf8");
        } catch {
          existing = undefined;
        }
        if (existing === content) {
          log("dim", `  ignored unchanged write to ${exactRel}`);
          activity?.({ kind: "result", status: "fail", title: "No file change", text: `${exactRel} already has this content.` });
          const unchanged = guardUntrusted(
            `No change: ${exactRel} already has this content. Write the corrected complete file content.`,
            `${call.name} result`,
          );
          messages.push({ role: "tool", toolCallId: call.id, name: call.name, content: unchanged.text });
          continue;
        }
        if (exactRel !== rel) log("warn", `  the model wrote ${rel}; saved it as ${exactRel} (the name the registry imports)`);
        emitWrite(exactRel, content, "model");
        changedFiles.add(exactRel);
        callWrites += 1;
        log("ok", `  model rewrote ${exactRel} (${linesOf(content)} lines)`);
        const saved = guardUntrusted(`Saved ${exactRel}.`, `${call.name} result`);
        activity?.({ kind: "result", status: "ok", title: "Saved", text: `${exactRel} (${linesOf(content)} lines)`, ...(saved.untrusted ? { untrusted: true } : {}) });
        messages.push({ role: "tool", toolCallId: call.id, name: call.name, content: saved.text });
      } else {
        const reason =
          call.name !== "write_file"
            ? `Anvil only accepts write_file and read_file here, not ${call.name}.`
            : !rel
              ? "The tool call had no path."
              : !content
                ? "The tool call had no file content."
                : `Path "${rel}" is not allowed for fixes.`;
        const rejected = guardUntrusted("Rejected: invalid arguments or path not allowed.", `${call.name} result`);
        activity?.({ kind: "result", status: "fail", title: `${call.name} rejected`, text: reason, ...(rejected.untrusted ? { untrusted: true } : {}) });
        messages.push({ role: "tool", toolCallId: call.id, name: call.name, content: rejected.text });
      }
    }

    if (callWrites > 0) {
      activity?.({
        kind: "result",
        status: "ok",
        title: `Fix call ${callIndex}/2 done`,
        text: `The model rewrote ${callWrites} file(s).`,
        startedAt: callStarted,
        durationMs: Date.now() - callStarted,
      });
      break;
    }

    log("dim", `  fix call ${callIndex}/2: no files changed`);
    activity?.({
      kind: "result",
      status: "fail",
      title: `Fix call ${callIndex}/2: no files changed`,
      text:
        callIndex === 1
          ? callReads > 0
            ? "The model read files and made no change. The read contents stay in the conversation; Anvil asks for the edit in one more model call."
            : "The model made no file change. Anvil retries once with the file contents and the exact error."
          : "The model still made no file change after the retry with the file contents and exact error.",
      startedAt: callStarted,
      durationMs: Date.now() - callStarted,
    });
    if (callIndex === 1) {
      messages.push({ role: "user", content: buildFixRetryPrompt(spec, guardedFeedback.text, files) });
      continue;
    }
    break;
  }
  void readAny;
  return changedFiles.size;
}
