import fs from "node:fs";
import path from "node:path";
import type { ChatMessage, Provider } from "../providers/types.js";
import {
  FIX_SYSTEM_PROMPT,
  READ_FILE_TOOL,
  SPEC_SYSTEM_PROMPT,
  WRITE_FILE_TOOL,
  buildFixPrompt,
  buildToolPrompt,
  buildWriteSystemPrompt,
  isAllowedFixPath,
} from "./prompts.js";
import { extractJsonObject, normalizeSpec, serverSpecSchema, type ServerSpec } from "./spec.js";

export type LogLevel = "info" | "accent" | "ok" | "warn" | "error" | "dim";
export type LogFn = (level: LogLevel, text: string) => void;
export type EmitWrite = (relPath: string, content: string, source: "model" | "scaffold") => void;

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

/** Step 1: asks the model for a structured spec and validates it. Retries twice on bad JSON. */
export async function designSpec(provider: Provider, model: string, brief: string, log: LogFn): Promise<ServerSpec> {
  const messages: ChatMessage[] = [
    { role: "system", content: SPEC_SYSTEM_PROMPT },
    { role: "user", content: `BRIEF:\n${brief}\n\nReturn the spec JSON object now.` },
  ];
  let lastError = "";
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    log("accent", `> asking ${model} to design the server spec (attempt ${attempt}/3)`);
    const response = await provider.chat({ model, messages, maxTokens: 4096, temperature: 0.2 });
    const content = response.content.trim();
    if (content) log("dim", `  model: ${content.replace(/\s+/g, " ").slice(0, 160)}`);
    const json = extractJsonObject(content);
    if (json === undefined) {
      lastError = "The reply did not contain a JSON object.";
    } else {
      const parsed = serverSpecSchema.safeParse(json);
      if (parsed.success) {
        try {
          return normalizeSpec(parsed.data);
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
): Promise<ToolWriteResult> {
  const written: string[] = [];
  const missing: string[] = [];
  const allNames = spec.tools.map((tool) => tool.name);

  for (const tool of spec.tools) {
    const relPath = `src/tools/${tool.name}.ts`;
    log("accent", `> writing ${relPath}`);
    const messages: ChatMessage[] = [
      { role: "system", content: buildWriteSystemPrompt() },
      { role: "user", content: buildToolPrompt(spec, tool, allNames) },
    ];
    let done = false;

    for (let attempt = 1; attempt <= 2 && !done; attempt += 1) {
      const response = await provider.chat({ model, messages, tools: [WRITE_FILE_TOOL], maxTokens: 6000, temperature: 0.1 });
      if (response.toolCalls.length === 0) {
        log("warn", `  model replied without a write_file call (attempt ${attempt}/2)`);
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
        const target = call.name === "write_file" ? relativeToRoot(requested, "src") : undefined;
        if (!target || !content || !target.startsWith("src/")) {
          log("dim", `  ignored ${call.name}${requested ? ` -> ${requested}` : ""}`);
          messages.push({ role: "tool", toolCallId: call.id, name: call.name, content: `Rejected. Call write_file with path "${relPath}" and the complete file content.` });
          continue;
        }
        emitWrite(target, content, "model");
        messages.push({ role: "tool", toolCallId: call.id, name: call.name, content: `Saved ${target} (${content.split("\n").length} lines).` });
        if (target === relPath) done = true;
      }
    }

    if (done) written.push(relPath);
    else {
      missing.push(relPath);
      log("warn", `  the model did not write ${relPath}`);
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
 * Sends the real build or test error back to the model. The model can read files and
 * rewrite them. Returns the number of files the model rewrote.
 */
export async function fixProject(
  provider: Provider,
  model: string,
  spec: ServerSpec,
  projectDir: string,
  feedback: string,
  emitWrite: EmitWrite,
  log: LogFn,
): Promise<number> {
  const mentioned = [...feedback.matchAll(/src\/tools\/[a-z0-9_]+\.ts|[a-z0-9_]+\.test\.ts/g)].map((match) => match[0]);
  const extra = mentioned.filter((rel) => rel.startsWith("src/tools/"));
  const files = collectFixFiles(projectDir, extra);
  const messages: ChatMessage[] = [
    { role: "system", content: FIX_SYSTEM_PROMPT },
    { role: "user", content: buildFixPrompt(spec, files, feedback) },
  ];
  let writes = 0;

  for (let round = 1; round <= 6; round += 1) {
    const response = await provider.chat({ model, messages, tools: [WRITE_FILE_TOOL, READ_FILE_TOOL], maxTokens: 8000, temperature: 0.1 });
    if (response.toolCalls.length === 0) {
      log("dim", `  fix round ${round}: the model requested no file changes`);
      break;
    }
    messages.push({ role: "assistant", content: response.content, toolCalls: response.toolCalls });
    let roundWrites = 0;
    for (const call of response.toolCalls) {
      const args = parseArgs(call.arguments);
      const rel = typeof args?.path === "string" ? normalizeRel(args.path) : "";
      if (call.name === "read_file") {
        const safe = isAllowedFixPath(rel) && fs.existsSync(path.join(projectDir, rel));
        const content = safe ? fs.readFileSync(path.join(projectDir, rel), "utf8").slice(0, 24_000) : "";
        messages.push({ role: "tool", toolCallId: call.id, name: call.name, content: safe ? content : `File not found or not readable: ${rel || "(empty path)"}` });
        continue;
      }
      const content = typeof args?.content === "string" ? args.content : "";
      if (call.name === "write_file" && rel && content && isAllowedFixPath(rel)) {
        emitWrite(rel, content, "model");
        writes += 1;
        roundWrites += 1;
        log("ok", `  model rewrote ${rel} (${content.split("\n").length} lines)`);
        messages.push({ role: "tool", toolCallId: call.id, name: call.name, content: `Saved ${rel}.` });
      } else {
        messages.push({ role: "tool", toolCallId: call.id, name: call.name, content: "Rejected: invalid arguments or path not allowed." });
      }
    }
    if (roundWrites === 0) {
      log("dim", `  fix round ${round}: no files changed`);
      break;
    }
  }
  return writes;
}
