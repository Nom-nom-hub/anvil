import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ReadBuffer, serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { McpToolInfo } from "./mcp.js";
import { getServer } from "./projects.js";
import {
  MASKED_SECRET,
  readSavedServerKey,
  serverCommand,
  serverSecretNames,
} from "./use-server.js";

/** The whole test run (start, handshake, tool list and every sample call) stops after 60 seconds. */
export const SERVER_TEST_TIMEOUT_MS = 60_000;

export type ServerTestToolStatus = "passed" | "failed" | "needs-key" | "needs-input";

export interface ServerTestToolResult {
  name: string;
  status: ServerTestToolStatus;
  /** One plain line for this tool, without the check or cross mark. */
  line: string;
  reason: string;
  durationMs: number;
  /** "example" for the tool's stored exampleInput, "schema" for the smallest schema input, null when skipped. */
  inputSource: "example" | "schema" | null;
  input: Record<string, unknown> | null;
  /** Set when status is "needs-key". */
  missingKey?: string;
  /** Set when status is "needs-input". */
  missingInput?: string[];
  /** How the real reply matched the declared output schema; null when the tool was skipped. */
  schemaFit?: "fits" | "mismatch" | "missing" | null;
}

export interface ServerTestResult {
  slug: string;
  status: "passed" | "failed";
  /** Short summary such as "5 tools, 4 answered, 1 needs a key". Empty when the server could not be tested. */
  summary: string;
  total: number;
  answered: number;
  passed: number;
  failed: number;
  needsKey: number;
  needsInput: number;
  handshake: "ok" | "failed" | "timeout";
  timedOut: boolean;
  /** One plain line when the server stopped, the handshake failed or the run hit the time limit. */
  failureLine: string | null;
  tools: ServerTestToolResult[];
  /** The real command and folder used to start the server, like a client entry. */
  command: { command: string; args: string[]; cwd: string };
  /** Saved key names that were passed in the env block. Values here are always masked. */
  env: Record<string, string>;
  envKeys: string[];
  /** Required key names that are not saved. */
  missingKeys: string[];
  /** Full text for "Copy details" and "Show details". Raw output is included and key values are masked. */
  detailsText: string;
  durationMs: number;
}

export interface TestServerOptions {
  /** Tests can shorten the deadline. The app always uses SERVER_TEST_TIMEOUT_MS (60 seconds). */
  timeoutMs?: number;
  /** Tests can supply the saved key store directly. Default reads the real store. */
  readSecret?: (name: string) => string | undefined;
}

type SmallestInput = { ok: true; value: Record<string, unknown> } | { ok: false; missing: string[] };

type SmallValue = { ok: true; value: unknown } | { ok: false; missing: string };

const MAX_RAW_BYTES = 32 * 1024;
let importCounter = 0;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function oneLine(text: string, secrets: string[] = [], max = 320): string {
  let clean = sanitizeText(text, secrets).replace(/\s+/g, " ").trim();
  if (clean.length > max) clean = `${clean.slice(0, max - 3)}...`;
  return clean;
}

function sentence(text: string): string {
  const clean = text.trim().replace(/[.\s]+$/, "");
  return clean.length > 0 ? `${clean}.` : "";
}

function sanitizeText(text: string, secrets: string[]): string {
  let output = text;
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length > 0) output = output.split(secret).join(MASKED_SECRET);
  }
  return output;
}

function resolveSchema(raw: unknown, root: Record<string, unknown>, depth = 0): Record<string, unknown> | null {
  if (!isPlainObject(raw) || depth > 12) return null;
  if (typeof raw.$ref === "string" && raw.$ref.startsWith("#/")) {
    let node: unknown = root;
    for (const part of raw.$ref.slice(2).split("/")) {
      const key = part.replace(/~1/g, "/").replace(/~0/g, "~");
      if (!isPlainObject(node)) return null;
      node = node[key];
    }
    const resolved = resolveSchema(node, root, depth + 1);
    if (!resolved) return null;
    const extras = Object.fromEntries(Object.entries(raw).filter(([key]) => key !== "$ref"));
    return { ...resolved, ...extras };
  }
  return raw;
}

function stringSample(schema: Record<string, unknown>, path: string): SmallValue {
  if (typeof schema.pattern === "string") return { ok: false, missing: path };
  const format = typeof schema.format === "string" ? schema.format : "";
  if (format) {
    const known: Record<string, string> = {
      email: "ada@example.com",
      uri: "https://example.com",
      url: "https://example.com",
      uuid: "00000000-0000-4000-8000-000000000000",
      date: "2026-01-01",
      "date-time": "2026-01-01T00:00:00.000Z",
      time: "00:00:00",
      hostname: "example.com",
      ipv4: "127.0.0.1",
      ipv6: "::1",
    };
    const sample = known[format];
    if (sample === undefined) return { ok: false, missing: path };
    return { ok: true, value: sample };
  }
  const min = typeof schema.minLength === "number" ? Math.max(0, Math.trunc(schema.minLength)) : 0;
  const max = typeof schema.maxLength === "number" ? Math.max(0, Math.trunc(schema.maxLength)) : Number.POSITIVE_INFINITY;
  if (min > max) return { ok: false, missing: path };
  const length = Math.min(min, max);
  if (!Number.isFinite(length)) return { ok: false, missing: path };
  return { ok: true, value: "a".repeat(Math.min(length, 4096)) };
}

function numberSample(schema: Record<string, unknown>, path: string): SmallValue {
  const integer = schema.type === "integer";
  const min = typeof schema.minimum === "number" ? schema.minimum : undefined;
  const max = typeof schema.maximum === "number" ? schema.maximum : undefined;
  const exMin =
    typeof schema.exclusiveMinimum === "number"
      ? schema.exclusiveMinimum + (integer ? 1 : 0.1)
      : schema.exclusiveMinimum === true && min !== undefined
        ? min + (integer ? 1 : 0.1)
        : undefined;
  let value = min ?? exMin ?? 0;
  if (max !== undefined) {
    if (value > max) value = max;
    if ((min !== undefined && max < min) || (exMin !== undefined && max < exMin)) return { ok: false, missing: path };
  }
  if (integer) value = Math.ceil(value);
  if (!Number.isFinite(value)) return { ok: false, missing: path };
  return { ok: true, value };
}

function smallestValue(rawSchema: unknown, root: Record<string, unknown>, path: string, depth = 0): SmallValue {
  const schema = resolveSchema(rawSchema, root, depth);
  if (!schema) return { ok: false, missing: path };
  if ("const" in schema) return { ok: true, value: schema.const };
  if (Array.isArray(schema.enum)) {
    if (schema.enum.length === 0) return { ok: false, missing: path };
    return { ok: true, value: schema.enum[0] };
  }
  if ("default" in schema && schema.default !== undefined) return { ok: true, value: schema.default };

  for (const unionKey of ["anyOf", "oneOf"] as const) {
    const branches = schema[unionKey];
    if (Array.isArray(branches)) {
      for (const branch of branches) {
        const candidate = resolveSchema(branch, root, depth + 1);
        if (!candidate) continue;
        if (candidate.type === "null") continue;
        if (Array.isArray(candidate.type) && candidate.type.every((item) => item === "null")) continue;
        const rest = Object.fromEntries(Object.entries(schema).filter(([key]) => key !== unionKey && key !== "anyOf" && key !== "oneOf"));
        return smallestValue({ ...rest, ...candidate }, root, path, depth + 1);
      }
      return { ok: false, missing: path };
    }
  }

  const typeRaw = schema.type;
  const type = Array.isArray(typeRaw) ? typeRaw.find((item) => item !== "null") : typeRaw;
  const inferred =
    type ??
    (isPlainObject(schema.properties) || Array.isArray(schema.required)
      ? "object"
      : schema.items !== undefined
        ? "array"
        : undefined);
  if (inferred === "string") return stringSample(schema, path);
  if (inferred === "integer" || inferred === "number") return numberSample({ ...schema, type: inferred }, path);
  if (inferred === "boolean") return { ok: true, value: false };
  if (inferred === "null") return { ok: true, value: null };
  if (inferred === "array") {
    const minItems = typeof schema.minItems === "number" ? Math.max(0, Math.trunc(schema.minItems)) : 0;
    const maxItems = typeof schema.maxItems === "number" ? Math.max(0, Math.trunc(schema.maxItems)) : Number.POSITIVE_INFINITY;
    if (minItems > maxItems || minItems > 64) return { ok: false, missing: path };
    const values: unknown[] = [];
    for (let index = 0; index < minItems; index += 1) {
      if (schema.items === undefined) return { ok: false, missing: `${path}[${index}]` };
      const item = smallestValue(schema.items, root, `${path}[${index}]`, depth + 1);
      if (!item.ok) return item;
      values.push(item.value);
    }
    return { ok: true, value: values };
  }
  if (inferred === "object") {
    const properties = isPlainObject(schema.properties) ? schema.properties : {};
    const required = Array.isArray(schema.required) ? schema.required.filter((item): item is string => typeof item === "string") : [];
    const output: Record<string, unknown> = {};
    for (const key of required) {
      const fieldPath = path ? `${path}.${key}` : key;
      let property = properties[key];
      if (property === undefined && isPlainObject(schema.additionalProperties)) property = schema.additionalProperties;
      if (property === undefined) return { ok: false, missing: fieldPath };
      const value = smallestValue(property, root, fieldPath, depth + 1);
      if (!value.ok) return value;
      output[key] = value.value;
    }
    return { ok: true, value: output };
  }
  return { ok: false, missing: path || "input" };
}

/**
 * Builds the smallest object the tool schema allows: only required fields, with their
 * smallest valid values. Fields that need a patterned string or an unknown format are
 * reported back so the tool is skipped instead of called with a guessed input.
 */
export function smallestInputFromSchema(schema: Record<string, unknown> | undefined): SmallestInput {
  if (!isPlainObject(schema)) return { ok: true, value: {} };
  const resolved = resolveSchema(schema, schema) ?? schema;
  const value = smallestValue({ ...resolved, type: resolved.type ?? "object" }, resolved, "", 0);
  if (!value.ok) return { ok: false, missing: [value.missing] };
  if (!isPlainObject(value.value)) return { ok: true, value: {} };
  return { ok: true, value: value.value };
}

interface RegistryToolInfo {
  exampleInput?: Record<string, unknown>;
  handlerText: string;
}

/** Reads exampleInput and the handler text from the built server's own registry. Never throws. */
async function loadRegistryTools(projectDir: string): Promise<Map<string, RegistryToolInfo>> {
  const entries = new Map<string, RegistryToolInfo>();
  const registry = path.join(projectDir, "dist", "registry.js");
  if (!fs.existsSync(registry)) return entries;
  try {
    importCounter += 1;
    const imported = (await import(`${pathToFileURL(registry).href}?anvil-test=${Date.now()}-${importCounter}`)) as { tools?: unknown };
    if (!Array.isArray(imported.tools)) return entries;
    for (const tool of imported.tools) {
      if (!isPlainObject(tool) || typeof tool.name !== "string" || tool.name.length === 0) continue;
      const exampleInput = isPlainObject(tool.exampleInput) ? tool.exampleInput : undefined;
      const handlerText = typeof tool.handler === "function" ? Function.prototype.toString.call(tool.handler) : "";
      entries.set(tool.name, { exampleInput, handlerText });
    }
  } catch {
    // The registry is optional: without it, sample inputs fall back to the live tool schema.
  }
  return entries;
}

function secretRefsFromHandler(handlerText: string): string[] {
  const names: string[] = [];
  const add = (name: string): void => {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && name !== "LOCAL_NO_KEY" && !names.includes(name)) names.push(name);
  };
  const patterns = [
    /\bsecret\s*:\s*["']([A-Za-z_][A-Za-z0-9_]*)["']/g,
    /\bhasSecret\s*\(\s*["']([A-Za-z_][A-Za-z0-9_]*)["']\s*\)/g,
    /\breadSecret\s*\(\s*["']([A-Za-z_][A-Za-z0-9_]*)["']\s*\)/g,
  ];
  for (const pattern of patterns) {
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(handlerText)) !== null) add(match[1]!);
  }
  return names;
}

function captureChunk(chunks: Buffer[], chunk: Buffer): void {
  chunks.push(Buffer.from(chunk));
  let total = chunks.reduce((sum, item) => sum + item.length, 0);
  while (total > MAX_RAW_BYTES && chunks.length > 1) {
    const removed = chunks.shift();
    total -= removed?.length ?? 0;
  }
  if (chunks.length === 1 && chunks[0]!.length > MAX_RAW_BYTES) chunks[0] = chunks[0]!.subarray(chunks[0]!.length - MAX_RAW_BYTES);
}

/**
 * Spawns the real server command with the same env block a client entry has, pipes stdio,
 * captures raw server output, and guarantees the child process and its children are gone
 * before close() resolves.
 */
class ServerStdioTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;

  exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  spawnError: NodeJS.ErrnoException | null = null;
  private child: ChildProcess | null = null;
  private closing: Promise<void> | null = null;
  private readonly readBuffer = new ReadBuffer({ maxBufferSize: 4 * 1024 * 1024 });
  private readonly stdoutChunks: Buffer[] = [];
  private readonly stderrChunks: Buffer[] = [];

  constructor(
    private readonly params: {
      command: string;
      args: string[];
      cwd: string;
      env: Record<string, string>;
    },
  ) {}

  get stdoutText(): string {
    return Buffer.concat(this.stdoutChunks).toString("utf8");
  }

  get stderrText(): string {
    return Buffer.concat(this.stderrChunks).toString("utf8");
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      let child: ChildProcess;
      try {
        child = spawn(this.params.command, this.params.args, {
          cwd: this.params.cwd,
          env: this.params.env,
          stdio: ["pipe", "pipe", "pipe"],
          shell: false,
          windowsHide: true,
          detached: process.platform !== "win32",
        });
      } catch (error) {
        this.spawnError = error as NodeJS.ErrnoException;
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      this.child = child;
      child.once("error", (error) => {
        this.spawnError = error as NodeJS.ErrnoException;
        if (!settled) {
          settled = true;
          reject(error);
        }
      });
      child.once("spawn", () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      });
      child.stdout?.on("data", (chunk: Buffer) => {
        captureChunk(this.stdoutChunks, chunk);
        try {
          this.readBuffer.append(chunk);
          this.drainMessages();
        } catch (error) {
          this.onerror?.(error instanceof Error ? error : new Error(String(error)));
          void this.close();
        }
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        captureChunk(this.stderrChunks, chunk);
      });
      child.stdin?.on("error", () => undefined);
      child.once("close", (code, signal) => {
        this.exitInfo = { code, signal };
        if (!settled) {
          settled = true;
          reject(new Error("The server stopped before it started."));
        }
        this.onclose?.();
      });
    });
  }

  private drainMessages(): void {
    while (true) {
      const message = this.readBuffer.readMessage();
      if (message === null) break;
      this.onmessage?.(message);
    }
  }

  send(message: JSONRPCMessage): Promise<void> {
    const stdin = this.child?.stdin;
    if (!stdin || stdin.destroyed || stdin.writableEnded) {
      return Promise.reject(new Error("The server is not running."));
    }
    return new Promise((resolve, reject) => {
      try {
        stdin.write(serializeMessage(message), (error) => {
          if (error) reject(error);
          else resolve();
        });
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  close(): Promise<void> {
    if (!this.closing) this.closing = this.doClose();
    return this.closing;
  }

  private waitForExit(ms: number): Promise<boolean> {
    if (!this.child || this.exitInfo || this.spawnError) return Promise.resolve(Boolean(this.exitInfo));
    const child = this.child;
    return new Promise((resolve) => {
      let finished = false;
      const onClose = (): void => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        if (finished) return;
        finished = true;
        child.off("close", onClose);
        resolve(Boolean(this.exitInfo));
      }, ms);
      child.once("close", onClose);
    });
  }

  private killTree(force: boolean): void {
    const child = this.child;
    const pid = child?.pid;
    if (!child || !pid || this.exitInfo) return;
    if (process.platform === "win32") {
      try {
        const result = spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
        if (result.error || result.status !== 0) child.kill("SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          // The process already left.
        }
      }
      return;
    }
    try {
      process.kill(-pid, force ? "SIGKILL" : "SIGTERM");
    } catch {
      try {
        child.kill(force ? "SIGKILL" : "SIGTERM");
      } catch {
        // The process already left.
      }
    }
  }

  private async doClose(): Promise<void> {
    this.readBuffer.clear();
    const child = this.child;
    if (!child || this.exitInfo || this.spawnError) return;
    try {
      child.stdin?.end();
    } catch {
      // stdin may already be closed.
    }
    if (await this.waitForExit(400)) return;
    if (process.platform === "win32") {
      this.killTree(true);
      await this.waitForExit(1500);
      return;
    }
    this.killTree(false);
    if (await this.waitForExit(300)) return;
    this.killTree(true);
    await this.waitForExit(1000);
  }
}

class TestTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super("test timed out");
    this.name = "TestTimeoutError";
  }
}

function timeoutLine(timeoutMs: number): string {
  if (timeoutMs === SERVER_TEST_TIMEOUT_MS) return "The test stopped after 60 seconds.";
  const seconds = timeoutMs / 1000;
  if (Number.isInteger(seconds) && seconds > 0) return `The test stopped after ${seconds} ${seconds === 1 ? "second" : "seconds"}.`;
  return `The test stopped after ${timeoutMs} ms.`;
}

function cleanPrinted(raw: string, secrets: string[]): string {
  const text = sanitizeText(raw, secrets);
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return "";
  const errorLines = lines.filter(
    (line) => /^(?:[A-Za-z]*Error)(?:\s*\[[^\]]+\])?:\s*/i.test(line) || /\bCannot find (?:module|package)\b/i.test(line) || /^fatal:/i.test(line),
  );
  let chosen = errorLines.length > 0 ? errorLines[errorLines.length - 1]! : lines[lines.length - 1]!;
  chosen = chosen.replace(/^(?:[A-Za-z]*Error)(?:\s*\[[^\]]+\])?:\s*/i, "");
  chosen = chosen.replace(/['"]([A-Za-z0-9@/._-]+)['"]/g, "$1");
  chosen = chosen.replace(/\s+/g, " ").trim();
  if (chosen.length > 280) chosen = `${chosen.slice(0, 277)}...`;
  if (chosen.length > 0) chosen = chosen[0]!.toLowerCase() + chosen.slice(1);
  return chosen.replace(/[.]+$/, "");
}

function extractPrinted(stderr: string, stdout: string, secrets: string[]): string {
  const fromStderr = cleanPrinted(stderr, secrets);
  if (fromStderr.length > 0) return fromStderr;
  const stdoutLines = sanitizeText(stdout, secrets)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("{") && !line.startsWith("["));
  if (stdoutLines.length === 0) return "";
  return cleanPrinted(stdoutLines.join("\n"), secrets);
}

function cleanErrorReason(error: unknown, secrets: string[]): string {
  const raw = error instanceof Error ? error.message : String(error);
  const parsed = parseToolErrorText(raw, secrets);
  return parsed.message;
}

function makeStartFailureLine(
  transport: ServerStdioTransport | null,
  error: unknown,
  command: { command: string },
  secrets: string[],
): string {
  const print = extractPrinted(transport?.stderrText ?? "", transport?.stdoutText ?? "", secrets);
  const exited = Boolean(transport?.exitInfo);
  if (print.length > 0) {
    return exited ? `The server stopped on start: ${print}.` : `The server did not finish the MCP handshake: ${print}.`;
  }
  if (exited) {
    const info = transport!.exitInfo!;
    if (info.code !== null) return `The server stopped on start before the MCP handshake (exit code ${info.code}).`;
    if (info.signal) return `The server stopped on start before the MCP handshake (${info.signal}).`;
    return "The server stopped on start before the MCP handshake.";
  }
  if (transport?.spawnError) {
    if (transport.spawnError.code === "ENOENT") return `The server could not start: ${command.command} was not found.`;
    return `The server could not start: ${oneLine(transport.spawnError.message, secrets)}.`;
  }
  return `The server did not finish the MCP handshake: ${oneLine(cleanErrorReason(error, secrets), secrets)}.`;
}

function parseToolErrorText(rawText: string, secrets: string[]): { code: string | null; message: string } {
  const text = sanitizeText(rawText, secrets).trim();
  try {
    const parsed = JSON.parse(text) as unknown;
    if (isPlainObject(parsed)) {
      const error = isPlainObject(parsed.error) ? parsed.error : null;
      if (error) {
        const message = typeof error.message === "string" && error.message.trim().length > 0 ? error.message : "";
        const code = typeof error.code === "string" ? error.code : null;
        if (message.length > 0) return { code, message: oneLine(message, secrets) };
        if (code) return { code, message: oneLine(code, secrets) };
      }
      if (typeof parsed.message === "string" && parsed.message.trim().length > 0) {
        return { code: null, message: oneLine(parsed.message, secrets) };
      }
    }
  } catch {
    // Not JSON: use the plain text.
  }
  return { code: null, message: oneLine(text || "The tool returned an error.", secrets) };
}

function resultText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((item) => {
      if (isPlainObject(item) && item.type === "text" && typeof item.text === "string") return item.text;
      return JSON.stringify(item);
    })
    .join("\n");
}

/** Checks the real structured reply against the output schema the server returned in tools/list. */
function checkOutputSchema(schema: Record<string, unknown> | null | undefined, reply: unknown): { fit: "fits" | "mismatch" | "missing"; reason: string } {
  if (!isPlainObject(schema)) {
    return { fit: "missing", reason: "the tool has no output schema, so the reply cannot be checked." };
  }
  let validator: ReturnType<typeof z.fromJSONSchema>;
  try {
    validator = z.fromJSONSchema(schema as Parameters<typeof z.fromJSONSchema>[0]);
  } catch (error) {
    const message = oneLine(error instanceof Error ? error.message : String(error));
    return { fit: "mismatch", reason: `the output schema could not be read (${message}).` };
  }
  if (reply === undefined) {
    return { fit: "mismatch", reason: "the reply has no structured content to check against its output schema." };
  }
  const parsed = validator.safeParse(reply);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .slice(0, 3)
      .map((issue) => `${issue.path.map(String).join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    return { fit: "mismatch", reason: `the reply does not fit its output schema (${oneLine(issues, [], 240)}).` };
  }
  return { fit: "fits", reason: "the reply fits its output schema." };
}

function summaryLine(total: number, answered: number, needsKey: number, needsInput: number): string {
  const parts = [`${total} ${total === 1 ? "tool" : "tools"}`, `${answered} answered`];
  if (needsKey > 0) parts.push(`${needsKey} ${needsKey === 1 ? "needs" : "need"} a key`);
  if (needsInput > 0) parts.push(`${needsInput} ${needsInput === 1 ? "needs" : "need"} your input`);
  return parts.join(", ");
}

/**
 * Starts the built server through the same command a client entry uses, performs the MCP
 * handshake, lists tools and calls each tool with a real sample input. Always closes the
 * child process before returning. Saved keys go only into the child env block and are
 * masked in every returned string.
 */
export async function testServer(slug: string, options: TestServerOptions = {}): Promise<ServerTestResult> {
  const { dir, meta } = getServer(slug);
  const timeoutMs = Math.max(1, options.timeoutMs ?? SERVER_TEST_TIMEOUT_MS);
  const startedAt = Date.now();
  const command = serverCommand(dir);
  const serviceSlug = meta.keychainSlug ?? slug;
  const readSecret = options.readSecret ?? ((name: string) => readSavedServerKey(serviceSlug, name));
  const envKeys: string[] = [];
  const missingKeys: string[] = [];
  const actualEnv: Record<string, string> = {};
  const maskedEnv: Record<string, string> = {};
  for (const name of serverSecretNames(dir, meta)) {
    const value = readSecret(name);
    if (typeof value === "string" && value.trim().length > 0) {
      envKeys.push(name);
      actualEnv[name] = value.trim();
      maskedEnv[name] = MASKED_SECRET;
    } else {
      missingKeys.push(name);
    }
  }
  const secrets = Object.values(actualEnv);

  let transport: ServerStdioTransport | null = null;
  let client: Client | null = null;
  let timedOut = false;
  let handshakeOk = false;
  let handshakeError: unknown = null;
  let listError: unknown = null;
  let tools: McpToolInfo[] = [];
  const toolResults: ServerTestToolResult[] = [];

  let timer: NodeJS.Timeout | undefined;
  let rejectDeadline: ((error: Error) => void) | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    rejectDeadline = reject;
  });
  timer = setTimeout(() => {
    timedOut = true;
    rejectDeadline?.(new TestTimeoutError(timeoutMs));
  }, timeoutMs);

  try {
    transport = new ServerStdioTransport({
      command: command.command,
      args: command.args,
      cwd: dir,
      env: { ...getDefaultEnvironment(), ...actualEnv },
    });
    client = new Client({ name: "anvil-tester", version: "0.2.9" }, { capabilities: {} });
    await Promise.race([client.connect(transport), deadline]);
    handshakeOk = true;
    const listed = await Promise.race([client.listTools(), deadline]);
    tools = listed.tools.map((tool) => ({
      name: tool.name,
      title: tool.title,
      description: tool.description,
      inputSchema: (tool.inputSchema ?? {}) as Record<string, unknown>,
      outputSchema: (tool.outputSchema ?? null) as Record<string, unknown> | null,
      annotations: (tool.annotations ?? {}) as Record<string, unknown>,
    }));

    const registry = await Promise.race([loadRegistryTools(dir), deadline]);
    for (const tool of tools) {
      const info = registry.get(tool.name);
      const handlerText = info?.handlerText ?? "";
      const referencedSecrets = Array.from(new Set([...serverSecretNames(dir, meta), ...secretRefsFromHandler(handlerText)]));
      const referencedMissing = referencedSecrets.filter((name) => handlerText.includes(`"${name}"`) || handlerText.includes(`'${name}'`) || secretRefsFromHandler(handlerText).includes(name))
        .filter((name) => !(name in actualEnv));
      const staticMissing = referencedMissing.length > 0 ? referencedMissing[0]! : undefined;
      if (staticMissing) {
        const line = `${tool.name} — skipped: needs the key ${staticMissing}, which is not set.`;
        toolResults.push({
          name: tool.name,
          status: "needs-key",
          line,
          reason: `needs the key ${staticMissing}, which is not set.`,
          durationMs: 0,
          inputSource: null,
          input: null,
          missingKey: staticMissing,
        });
        continue;
      }

      let input: Record<string, unknown>;
      let inputSource: "example" | "schema";
      if (info?.exampleInput !== undefined) {
        input = info.exampleInput;
        inputSource = "example";
      } else {
        const smallest = smallestInputFromSchema(tool.inputSchema);
        if (!smallest.ok) {
          const missing = smallest.missing;
          const line = `${tool.name} — skipped: needs an input from you (${missing.join(", ")}).`;
          toolResults.push({
            name: tool.name,
            status: "needs-input",
            line,
            reason: `needs an input from you (${missing.join(", ")}).`,
            durationMs: 0,
            inputSource: null,
            input: null,
            missingInput: missing,
          });
          continue;
        }
        input = smallest.value;
        inputSource = "schema";
      }

      const callStarted = Date.now();
      try {
        const raw = await Promise.race([client.callTool({ name: tool.name, arguments: input }), deadline]);
        const durationMs = Date.now() - callStarted;
        const text = resultText(raw.content);
        if (raw.isError) {
          const parsed = parseToolErrorText(text, secrets);
          const missingMatch = /Secret\s+([A-Za-z_][A-Za-z0-9_]*)\s+is not set/i.exec(parsed.message);
          if (parsed.code === "AUTH_MISSING" || missingMatch) {
            const keyName = missingMatch?.[1] ?? missingKeys[0];
            const reason = keyName ? `needs the key ${keyName}, which is not set.` : "needs a key that is not set.";
            toolResults.push({
              name: tool.name,
              status: "needs-key",
              line: `${tool.name} — skipped: ${reason}`,
              reason,
              durationMs,
              inputSource,
              input,
              ...(keyName ? { missingKey: keyName } : {}),
            });
            continue;
          }
          if (/Output validation error|Output does not match the schema/i.test(parsed.message)) {
            const reason = "the reply does not fit its output schema.";
            toolResults.push({
              name: tool.name,
              status: "failed",
              line: `${tool.name} — failed: ${reason}`,
              reason,
              durationMs,
              inputSource,
              input,
              schemaFit: "mismatch",
            });
            continue;
          }
          const reason = sentence(parsed.message);
          toolResults.push({
            name: tool.name,
            status: "failed",
            line: `${tool.name} — failed: ${reason}`,
            reason,
            durationMs,
            inputSource,
            input,
          });
          continue;
        }
        const fit = checkOutputSchema(tool.outputSchema, raw.structuredContent);
        if (fit.fit !== "fits") {
          toolResults.push({
            name: tool.name,
            status: "failed",
            line: `${tool.name} — failed: ${fit.reason}`,
            reason: fit.reason,
            durationMs,
            inputSource,
            input,
            schemaFit: fit.fit,
          });
          continue;
        }
        const reason = `passed in ${durationMs} ms; the reply fits its output schema.`;
        toolResults.push({
          name: tool.name,
          status: "passed",
          line: `${tool.name} — ${reason}`,
          reason,
          durationMs,
          inputSource,
          input,
          schemaFit: "fits",
        });
      } catch (error) {
        if (error instanceof TestTimeoutError || timedOut) throw error;
        if (error instanceof Error && /Structured content does not match the tool's output schema|has an output schema but did not return structured content/i.test(error.message)) {
          const reason = "the reply does not fit its output schema.";
          toolResults.push({
            name: tool.name,
            status: "failed",
            line: `${tool.name} — failed: ${reason}`,
            reason,
            durationMs: Date.now() - callStarted,
            inputSource,
            input,
            schemaFit: "mismatch",
          });
          continue;
        }
        const reason = sentence(oneLine(cleanErrorReason(error, secrets), secrets));
        toolResults.push({
          name: tool.name,
          status: "failed",
          line: `${tool.name} — failed: ${reason}`,
          reason,
          durationMs: Date.now() - callStarted,
          inputSource,
          input,
        });
      }
    }
  } catch (error) {
    if (!(error instanceof TestTimeoutError) && !timedOut) {
      if (!handshakeOk) handshakeError = error;
      else if (tools.length === 0) listError = error;
    }
  } finally {
    if (timer) clearTimeout(timer);
    await transport?.close().catch(() => undefined);
    try {
      await client?.close().catch(() => undefined);
    } catch {
      // The client may already be closed by a failed connect.
    }
  }

  const durationMs = Date.now() - startedAt;
  const stdout = sanitizeText(transport?.stdoutText ?? "", secrets).trim();
  const stderr = sanitizeText(transport?.stderrText ?? "", secrets).trim();

  let failureLine: string | null = null;
  if (timedOut) {
    failureLine = timeoutLine(timeoutMs);
  } else if (handshakeError) {
    failureLine = makeStartFailureLine(transport, handshakeError, command, secrets);
  } else if (listError) {
    const printed = extractPrinted(transport?.stderrText ?? "", transport?.stdoutText ?? "", secrets);
    failureLine = printed.length > 0
      ? `The server stopped before it listed its tools: ${printed}.`
      : `The server did not answer tools/list: ${oneLine(cleanErrorReason(listError, secrets), secrets)}.`;
  }

  const passed = toolResults.filter((tool) => tool.status === "passed").length;
  const failed = toolResults.filter((tool) => tool.status === "failed").length;
  const needsKey = toolResults.filter((tool) => tool.status === "needs-key").length;
  const needsInput = toolResults.filter((tool) => tool.status === "needs-input").length;
  const answered = passed + failed;
  const summary = failureLine === null ? summaryLine(tools.length, answered, needsKey, needsInput) : "";
  const status: ServerTestResult["status"] = failureLine === null && failed === 0 ? "passed" : "failed";

  const detailLines: string[] = [
    `Anvil test run for ${slug}`,
    `Command: ${command.command} ${command.args.join(" ")}`,
    `Folder: ${dir}`,
    `Env block: ${envKeys.length > 0 ? envKeys.map((name) => `${name}=${MASKED_SECRET}`).join(", ") : "(no saved keys)"}`,
  ];
  if (missingKeys.length > 0) detailLines.push(`Required keys not saved: ${missingKeys.join(", ")}`);
  if (transport?.spawnError) detailLines.push(`Start error: ${oneLine(transport.spawnError.message, secrets)}`);
  if (failureLine) detailLines.push(`Result: ${failureLine}`);
  if (summary) detailLines.push(`Summary: ${summary}`);
  detailLines.push("Tools:");
  if (toolResults.length > 0) {
    for (const tool of toolResults) {
      const mark = tool.status === "passed" ? "✓" : tool.status === "failed" ? "✗" : "–";
      detailLines.push(`  ${mark} ${tool.line}`);
      if (tool.input !== null) detailLines.push(`    input: ${JSON.stringify(tool.input)}`);
      if (tool.schemaFit === "fits") detailLines.push("    output schema: reply fits");
      else if (tool.schemaFit === "mismatch") detailLines.push("    output schema: reply does not fit");
      else if (tool.schemaFit === "missing") detailLines.push("    output schema: missing");
    }
  } else {
    detailLines.push("  (no tool results were recorded)");
  }
  detailLines.push("", "Server output:");
  if (stderr.length > 0) detailLines.push("--- stderr ---", stderr);
  if (stdout.length > 0) detailLines.push("--- stdout ---", stdout);
  if (stderr.length === 0 && stdout.length === 0) detailLines.push("(no server output)");
  const detailsText = `${sanitizeText(detailLines.join("\n"), secrets)}\n`;

  return {
    slug,
    status,
    summary,
    total: tools.length,
    answered,
    passed,
    failed,
    needsKey,
    needsInput,
    handshake: handshakeOk ? "ok" : timedOut ? "timeout" : "failed",
    timedOut,
    failureLine,
    tools: toolResults,
    command: { command: command.command, args: command.args, cwd: dir },
    env: maskedEnv,
    envKeys,
    missingKeys,
    detailsText,
    durationMs,
  };
}
