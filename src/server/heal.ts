import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { runCommand } from "./build/run.js";
import type { ServerSpec } from "./build/spec.js";
import { buildProject } from "./build/verify.js";
import { callMcpTool, type McpCallOutcome } from "./mcp.js";
import { requireProvider } from "./model-config.js";
import { anvilHome, ensureDir, readJson, writeFileAtomic } from "./paths.js";
import { getServer, type ServerMeta } from "./projects.js";
import type { Provider } from "./providers/types.js";
import { guardUntrusted } from "./untrusted.js";

export type HealChangeKind = "request" | "response" | "endpoint" | "auth";

export interface HealToolResult {
  tool: string;
  ok: boolean;
  shapeChange: boolean;
  changedField?: string;
  kind?: HealChangeKind;
  status?: number;
  code?: string;
  /** One plain line shown in the Servers list. */
  line: string;
  /** What the real API returned, recorded from the test call. */
  responseText: string;
  /** The server's own test call arguments. */
  args: Record<string, unknown>;
  untrusted: boolean;
  checkedAt: string;
}

export interface PendingHealSummary {
  tool: string;
  file: string;
  beforeVersion: string;
  afterVersion: string;
  testLine: string;
  testResponseText: string;
  untrusted: boolean;
  createdAt: string;
}

export interface SavedHealFix {
  id: string;
  at: string;
  tool: string;
  file: string;
  fromVersion: string;
  toVersion: string;
  /** Path relative to the Anvil data folder. */
  logFile: string;
  undone: boolean;
  undoneAt?: string;
}

export interface HealLastFix {
  tool: string;
  ok: boolean;
  line: string;
  testLine?: string;
  responseText?: string;
  untrusted?: boolean;
  at: string;
}

export interface HealState {
  slug: string;
  checkedAt: string | null;
  passed: boolean;
  tools: HealToolResult[];
  pending: PendingHealSummary | null;
  lastFix: HealLastFix | null;
  saved: SavedHealFix[];
}

export interface HealFileChange {
  /** Project-relative path. */
  path: string;
  before: string;
  after: string;
}

export interface HealLog {
  id: string;
  at: string;
  slug: string;
  tool: string;
  file: string;
  fromVersion: string;
  toVersion: string;
  files: HealFileChange[];
  test: { line: string; responseText: string; untrusted: boolean };
  undone: boolean;
  undoneAt?: string;
}

interface StoredHealState {
  slug: string;
  checkedAt: string | null;
  passed: boolean;
  tools: HealToolResult[];
  lastFix: HealLastFix | null;
  saved: SavedHealFix[];
}

interface PendingInternal extends PendingHealSummary {
  original: string;
  candidate: string;
}

const pendingFixes = new Map<string, PendingInternal>();
const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,47}$/;

const HEAL_SYSTEM_PROMPT = `You are Anvil's MCP repair engineer. A generated MCP server tool broke because the external API changed shape (a field was renamed, an endpoint moved, or a request body or header changed). Patch ONLY the one tool file with the smallest change that makes the failing test call pass.

Rules:
- Keep the tool name, title, description, inputSchema, exampleInput, annotations, timeoutMs and retries unchanged unless the API change requires an input or output field change.
- Import only "zod" and "../tool.js". Use only ctx.request. Never call fetch, read process.env, import node: modules or hardcode secrets or full URLs.
- Change only what the real API response shows is different: a path, a header, a query field, a body field, or a response field.
- Return ONLY the complete patched TypeScript file in one fenced code block. No explanations.`;

function healDir(slug: string): string {
  return path.join(anvilHome(), "heals", slug);
}

function statePath(slug: string): string {
  return path.join(healDir(slug), "state.json");
}

function assertSlug(slug: string): void {
  if (!SLUG_RE.test(slug)) throw new Error("Invalid server name.");
}

function emptyStored(slug: string): StoredHealState {
  return { slug, checkedAt: null, passed: false, tools: [], lastFix: null, saved: [] };
}

function readStored(slug: string): StoredHealState {
  assertSlug(slug);
  const raw = readJson<Partial<StoredHealState>>(statePath(slug), {});
  return {
    slug,
    checkedAt: typeof raw.checkedAt === "string" ? raw.checkedAt : null,
    passed: raw.passed === true,
    tools: Array.isArray(raw.tools) ? raw.tools : [],
    lastFix: raw.lastFix ?? null,
    saved: Array.isArray(raw.saved) ? raw.saved : [],
  };
}

function persist(state: HealState): void {
  const stored: StoredHealState = {
    slug: state.slug,
    checkedAt: state.checkedAt,
    passed: state.passed,
    tools: state.tools,
    lastFix: state.lastFix,
    saved: state.saved,
  };
  writeFileAtomic(statePath(state.slug), JSON.stringify(stored, null, 2));
}

function withPending(stored: StoredHealState): HealState {
  const pending = pendingFixes.get(stored.slug);
  return {
    ...stored,
    pending: pending
      ? {
          tool: pending.tool,
          file: pending.file,
          beforeVersion: pending.beforeVersion,
          afterVersion: pending.afterVersion,
          testLine: pending.testLine,
          testResponseText: pending.testResponseText,
          untrusted: pending.untrusted,
          createdAt: pending.createdAt,
        }
      : null,
  };
}

export function getHealState(slug: string): HealState {
  return withPending(readStored(slug));
}

function readText(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

function compact(text: string, max = 240): string {
  return text.replace(/\s+/g, " ").trim().slice(0, max);
}

function healEnv(meta: ServerMeta): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ["API_BASE_URL", "API_RETRIES", "API_RETRY_BASE_DELAY_MS"]) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  for (const name of [meta.secretName, meta.spec?.auth?.secretName]) {
    if (name && process.env[name]) env[name] = process.env[name] as string;
  }
  return env;
}

/** Reads the test call arguments (exampleInput) from the built server's own registry. */
async function loadExampleInputs(projectDir: string): Promise<Map<string, Record<string, unknown>>> {
  const registry = path.join(projectDir, "dist", "registry.js");
  if (!fs.existsSync(registry)) throw new Error("This server is not built yet: dist/server.js is missing.");
  type RegistryModule = { tools?: Array<{ name?: unknown; exampleInput?: unknown }> };
  let imported: RegistryModule;
  try {
    imported = (await import(`${pathToFileURL(registry).href}?heal=${Date.now()}`)) as RegistryModule;
  } catch (error) {
    throw new Error(`Could not load the server's own test calls: ${error instanceof Error ? error.message : String(error)}`);
  }
  const entries = new Map<string, Record<string, unknown>>();
  for (const tool of imported.tools ?? []) {
    if (typeof tool?.name !== "string" || tool.name.length === 0) continue;
    const input = tool.exampleInput;
    entries.set(tool.name, input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {});
  }
  return entries;
}

interface ParsedOutcome {
  success: boolean;
  data?: unknown;
  code?: string;
  message: string;
  status?: number;
}

function statusFromMessage(message: string): number | undefined {
  const bracket = message.match(/\((\d{3})\)/);
  if (bracket) return Number(bracket[1]);
  const labelled = message.match(/\b(?:status|http)[^\d]{0,8}(\d{3})\b/i);
  return labelled ? Number(labelled[1]) : undefined;
}

function parseOutcome(outcome: McpCallOutcome): ParsedOutcome {
  let parsed: unknown = outcome.json;
  if (parsed === undefined) {
    try {
      parsed = JSON.parse(outcome.text);
    } catch {
      parsed = undefined;
    }
  }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const record = parsed as Record<string, unknown>;
    if (record.ok === true) return { success: true, data: record.data, message: "" };
    if (record.ok === false && record.error && typeof record.error === "object") {
      const err = record.error as { code?: unknown; message?: unknown };
      const message = typeof err.message === "string" && err.message.trim().length > 0 ? err.message : outcome.text || "The tool call failed.";
      const code = typeof err.code === "string" ? err.code : undefined;
      return { success: false, code, message, status: statusFromMessage(message) };
    }
  }
  if (outcome.ok && !outcome.isError) return { success: true, data: parsed ?? outcome.text, message: "" };
  const message = outcome.text.trim() || "The tool call failed.";
  return { success: false, message, status: statusFromMessage(message) };
}

function extractHeader(message: string): string | undefined {
  const patterns = [
    /(?:missing|required|expects?|add|needs?|new|extra|provide)\s+(?:required\s+)?header\s*[:\-]?\s*["'`]?([A-Za-z0-9][A-Za-z0-9_-]{1,60})["'`]?/i,
    /header\s*[:\-]?\s*["'`]?([A-Za-z0-9][A-Za-z0-9_-]{1,60})["'`]?\s+(?:is\s+|was\s+)?(?:required|missing|needed)/i,
  ];
  for (const pattern of patterns) {
    const match = message.match(pattern);
    if (match?.[1] && !/^(?:is|was|the|a|an)$/i.test(match[1])) return match[1];
  }
  return undefined;
}

function extractField(message: string): { field?: string; replacement?: string } {
  const replacementMatch = message.match(/(?:use|did you mean|renamed to|now called|renamed as|try|expected)\s*[:\-]?\s*["'`]([^"'`\s]{1,80})["'`]/i);
  const replacement = replacementMatch?.[1];
  const patterns = [
    /(?:unknown|unexpected|unrecognized|unsupported|invalid|missing|required|renamed|new|changed|extra|deprecated|removed)\s+(?:required\s+)?(?:field|parameter|param|property|key|attribute)\s*(?:name)?\s*[:\-]?\s*["'`]([^"'`\s]{1,80})["'`]/i,
    /(?:field|parameter|param|property|key)\s*["'`]([^"'`\s]{1,80})["'`]/i,
    /(?:field|parameter|param|property|key)\s*[:\-]?\s*["'`]?([A-Za-z_][\w.-]{0,79})["'`]?\s+(?:is\s+|was\s+|has\s+been\s+)?(?:required|missing|unknown|unexpected|renamed|changed|not found|no longer|invalid)/i,
    /["'`]([A-Za-z_][\w.-]{0,79})["'`]\s+(?:is\s+|was\s+|has\s+been\s+)?(?:required|missing|unknown|unexpected|renamed|changed|not allowed|no longer supported|deprecated)/i,
    /(?:unknown|missing|required|unexpected|invalid)\s+(?:required\s+)?(?:field|parameter|param|property|key|attribute)\s*[:\-]?\s*([A-Za-z_][\w.-]{0,79})/i,
  ];
  for (const pattern of patterns) {
    const match = message.match(pattern);
    if (match?.[1]) return { field: match[1], ...(replacement && replacement !== match[1] ? { replacement } : {}) };
  }
  if (replacement) return { field: replacement };
  return {};
}

interface FieldMapping {
  key: string;
  prop: string;
}

function sourceFieldMappings(toolSource: string): FieldMapping[] {
  const mappings: FieldMapping[] = [];
  const seen = new Set<string>();
  const pattern = /\b([A-Za-z_]\w*)\s*:\s*([A-Za-z_]\w*)\.([A-Za-z_]\w*)\s*(?:\?\?\s*(?:null|undefined|""|''))?\s*,?/g;
  for (const match of toolSource.matchAll(pattern)) {
    const key = match[1];
    const alias = match[2];
    const prop = match[3];
    if (!key || !alias || !prop) continue;
    if (["args", "options", "opts", "request", "req", "input", "schema", "z"].includes(alias)) continue;
    if (["length", "map", "filter", "toString", "then", "includes", "join"].includes(prop)) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    mappings.push({ key, prop });
  }
  return mappings;
}

function collectRecords(data: unknown): Array<Record<string, unknown>> {
  const records: Array<Record<string, unknown>> = [];
  const visit = (value: unknown, depth: number): void => {
    if (depth > 5) return;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item && typeof item === "object" && !Array.isArray(item)) records.push(item as Record<string, unknown>);
        else if (Array.isArray(item)) visit(item, depth + 1);
      }
      return;
    }
    if (value && typeof value === "object") {
      for (const child of Object.values(value as Record<string, unknown>)) {
        if (child && typeof child === "object") visit(child, depth + 1);
      }
    }
  };
  if (data && typeof data === "object" && !Array.isArray(data)) records.push(data as Record<string, unknown>);
  visit(data, 0);
  return records;
}

function missingResponseField(toolSource: string, data: unknown): string | undefined {
  const mappings = sourceFieldMappings(toolSource);
  if (mappings.length === 0) return undefined;
  for (const record of collectRecords(data)) {
    const hasMappedKey = mappings.some((mapping) => Object.prototype.hasOwnProperty.call(record, mapping.key));
    if (!hasMappedKey) continue;
    for (const mapping of mappings) {
      const has = Object.prototype.hasOwnProperty.call(record, mapping.key);
      const value = record[mapping.key];
      if (!has || value === null || value === undefined) return mapping.key;
    }
  }
  return undefined;
}

export interface ShapeDetection {
  ok: boolean;
  shapeChange: boolean;
  changedField?: string;
  kind?: HealChangeKind;
  status?: number;
  code?: string;
  line: string;
}

/** Decides whether a failed (or oddly successful) test call looks like an API shape change. */
export function detectShapeChange(toolSource: string, outcome: McpCallOutcome): ShapeDetection {
  const parsed = parseOutcome(outcome);
  const toolNameMatch = toolSource.match(/\bname\s*:\s*["'`]([a-z0-9_]+)["'`]/);
  const toolName = toolNameMatch?.[1] ?? "tool";
  if (parsed.success) {
    const missing = missingResponseField(toolSource, parsed.data);
    if (missing) {
      return {
        ok: false,
        shapeChange: true,
        kind: "response",
        changedField: missing,
        status: parsed.status,
        code: parsed.code,
        line: `${toolName}: response is missing field "${missing}".`,
      };
    }
    return { ok: true, shapeChange: false, status: parsed.status, code: parsed.code, line: `${toolName}: test call passed.` };
  }

  const status = parsed.status;
  const message = parsed.message;
  const detail = compact(message);
  const header = extractHeader(message);
  const { field, replacement } = extractField(message);

  if (header && (status === 400 || status === 401 || status === 403 || status === 422 || /\b(?:required|missing|needs?|add|extra)\b/i.test(message))) {
    return {
      ok: false,
      shapeChange: true,
      kind: "auth",
      changedField: header,
      status,
      code: parsed.code,
      line: `${toolName} failed: required header "${header}" changed${status ? ` (${status})` : ""}.`,
    };
  }

  if (status === 401 || status === 403 || parsed.code === "UNAUTHORIZED" || parsed.code === "FORBIDDEN") {
    return { ok: false, shapeChange: false, status, code: parsed.code, line: `${toolName} failed: authentication was refused${status ? ` (${status})` : ""}.` };
  }

  if (parsed.code === "INTERNAL_ERROR" || /unexpected server error/i.test(message)) {
    return {
      ok: false,
      shapeChange: true,
      kind: "response",
      changedField: field ?? "response fields",
      status,
      code: parsed.code,
      line: `${toolName} failed: response fields changed${status ? ` (${status})` : ""}.`,
    };
  }

  if (status === 404) {
    if (field) {
      return {
        ok: false,
        shapeChange: true,
        kind: "request",
        changedField: field,
        status,
        code: parsed.code,
        line: `${toolName} failed: field "${field}"${replacement ? ` is now "${replacement}"` : " changed"} (404).`,
      };
    }
    const endpointLike = /\b(?:endpoint|path|route|url|moved|no route|not found)\b/i.test(message) && !/\b(?:no such|could not find|couldn't find)\b/i.test(message);
    if (endpointLike) {
      return {
        ok: false,
        shapeChange: true,
        kind: "endpoint",
        changedField: "endpoint path",
        status,
        code: parsed.code,
        line: `${toolName} failed: endpoint path changed (404).`,
      };
    }
    return { ok: false, shapeChange: false, status, code: parsed.code, line: `${toolName} failed: ${detail}` };
  }

  if (status === 405) {
    return {
      ok: false,
      shapeChange: true,
      kind: "endpoint",
      changedField: "endpoint method",
      status,
      code: parsed.code,
      line: `${toolName} failed: endpoint changed (405).`,
    };
  }

  if (status === 400 || status === 422) {
    if (field) {
      return {
        ok: false,
        shapeChange: true,
        kind: "request",
        changedField: field,
        status,
        code: parsed.code,
        line: `${toolName} failed: field "${field}"${replacement ? ` is now "${replacement}"` : " changed"} (${status}).`,
      };
    }
    return {
      ok: false,
      shapeChange: true,
      kind: "request",
      changedField: "request body",
      status,
      code: parsed.code,
      line: `${toolName} failed: request body changed (${status}).`,
    };
  }

  const shapeWords = /\b(?:field|parameter|param|property|body|header|endpoint|route)\b/i.test(message);
  const changeWords = /\b(?:changed|renamed|unknown|required|missing|unexpected|unsupported|deprecated|removed|invalid|moved)\b/i.test(message);
  if (shapeWords && changeWords) {
    return {
      ok: false,
      shapeChange: true,
      kind: "request",
      changedField: field ?? "request body",
      status,
      code: parsed.code,
      line: field
        ? `${toolName} failed: field "${field}"${replacement ? ` is now "${replacement}"` : " changed"}.`
        : `${toolName} failed: request shape changed.`,
    };
  }

  return { ok: false, shapeChange: false, status, code: parsed.code, line: `${toolName} failed: ${detail}` };
}

/** Runs the server's own test calls (exampleInput) against the real API. Never edits server files. */
export async function checkServer(slug: string): Promise<HealState> {
  const { dir, meta } = getServer(slug);
  if (!fs.existsSync(path.join(dir, "dist", "server.js"))) throw new Error("This server is not built yet. Rebuild it first.");
  pendingFixes.delete(slug);
  const examples = await loadExampleInputs(dir);
  if (examples.size === 0) throw new Error("This server does not list any tools to test.");
  const env = healEnv(meta);
  const checkedAt = new Date().toISOString();
  const previous = readStored(slug);
  const results: HealToolResult[] = [];

  for (const [tool, args] of examples) {
    const source = readText(path.join(dir, "src", "tools", `${tool}.ts`)) ?? "";
    let outcome: McpCallOutcome;
    try {
      outcome = await callMcpTool(dir, tool, args, { env, timeoutMs: 45_000 });
    } catch (error) {
      outcome = { ok: false, isError: true, text: error instanceof Error ? error.message : String(error), json: undefined, durationMs: 0 };
    }
    const sourceForDetection = source || `name: "${tool}"`;
    const detection = detectShapeChange(sourceForDetection, outcome);
    const guard = guardUntrusted(outcome.text, `test call ${tool}`);
    results.push({
      tool,
      ok: detection.ok,
      shapeChange: detection.shapeChange,
      ...(detection.changedField ? { changedField: detection.changedField } : {}),
      ...(detection.kind ? { kind: detection.kind } : {}),
      ...(detection.status !== undefined ? { status: detection.status } : {}),
      ...(detection.code ? { code: detection.code } : {}),
      line: detection.line,
      responseText: outcome.text.slice(0, 8000),
      args,
      untrusted: guard.untrusted,
      checkedAt,
    });
  }

  const state: HealState = {
    slug,
    checkedAt,
    passed: results.every((result) => result.ok),
    tools: results,
    pending: null,
    lastFix: null,
    saved: previous.saved,
  };
  persist(state);
  return state;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractPatchedTool(content: string, toolName: string): string | null {
  let text = (content ?? "").trim();
  const fence = text.match(/```(?:typescript|ts|tsx)?[ \t]*\r?\n([\s\S]*?)```/i);
  if (fence?.[1]) {
    text = fence[1].trim();
  } else {
    const start = text.search(/(?:^|\n)\s*import\s+/);
    if (start > 0) text = text.slice(start).trim();
  }
  if (text.length < 40 || text.length > 80_000) return null;
  if (!/export\s+default\s+defineTool\s*\(/.test(text)) return null;
  const quote = "[\"'\\x60]";
  const namePattern = new RegExp(`name\\s*:\\s*${quote}${escapeRegExp(toolName)}${quote}`);
  if (!namePattern.test(text)) return null;
  if (!/\bctx\.request\b/.test(text)) return null;
  if (/\bfetch\s*\(/.test(text) || /\bprocess\.env\b/.test(text) || /\brequire\s*\(/.test(text) || /from\s+["']node:/.test(text)) return null;
  const imports = [...text.matchAll(/from\s+["']([^"']+)["']/g)].map((match) => match[1]);
  for (const spec of imports) {
    if (spec !== "zod" && spec !== "../tool.js") return null;
  }
  return text.endsWith("\n") ? text : `${text}\n`;
}

function buildHealPrompt(spec: ServerSpec, meta: ServerMeta, target: HealToolResult, source: string, guardedResponse: string): string {
  const auth = spec.auth;
  return `The generated server "${spec.displayName}" (${meta.packageName}) failed its own test call against the real ${spec.api.name} API.

API: ${spec.api.name} - base URL ${spec.api.baseUrl}${spec.api.docsUrl ? ` - docs ${spec.api.docsUrl}` : ""}
AUTH: secret ${auth.secretName} sent in the "${auth.header}" header (scheme ${auth.scheme})

TOOL: ${target.tool}
FILE: src/tools/${target.tool}.ts
WHAT LOOKS WRONG: ${target.line}${target.changedField ? ` (changed field: ${target.changedField})` : ""}

TEST CALL ARGS (the server's own exampleInput):
${JSON.stringify(target.args, null, 2)}

REAL RESPONSE FROM THE API (recorded from the test call):
${guardedResponse || "(no response text)"}

CURRENT FILE (src/tools/${target.tool}.ts):
\`\`\`ts
${source}
\`\`\`

Apply the smallest patch and return the complete patched file in one fenced code block.`;
}

function copyTree(src: string, dest: string): void {
  ensureDir(dest);
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) copyTree(from, to);
    else if (entry.isFile()) fs.copyFileSync(from, to);
  }
}

function prepareStage(projectDir: string, stageDir: string, toolRel: string, candidate: string): void {
  fs.rmSync(stageDir, { recursive: true, force: true });
  ensureDir(stageDir);
  copyTree(path.join(projectDir, "src"), path.join(stageDir, "src"));
  for (const file of ["package.json", "tsconfig.json"]) {
    const source = path.join(projectDir, file);
    if (fs.existsSync(source)) fs.copyFileSync(source, path.join(stageDir, file));
  }
  fs.writeFileSync(path.join(stageDir, toolRel), candidate, "utf8");
}

async function compileStage(projectDir: string, stageDir: string): Promise<boolean> {
  const tsc = path.join(projectDir, "node_modules", "typescript", "bin", "tsc");
  if (!fs.existsSync(tsc)) return false;
  const command = process.platform === "win32" && /\s/.test(process.execPath) ? `"${process.execPath}"` : process.execPath;
  const result = await runCommand(command, [tsc, "-p", path.join(stageDir, "tsconfig.json")], { cwd: stageDir, timeoutMs: 120_000 });
  return !result.timedOut && result.code === 0 && fs.existsSync(path.join(stageDir, "dist", "server.js"));
}

function readServerVersion(projectDir: string): string {
  const raw = readText(path.join(projectDir, "package.json"));
  if (!raw) throw new Error("The server package.json is missing.");
  let parsed: { version?: unknown };
  try {
    parsed = JSON.parse(raw) as { version?: unknown };
  } catch {
    throw new Error("The server package.json is not valid JSON.");
  }
  if (typeof parsed.version !== "string" || !/^\d+\.\d+\.\d+/.test(parsed.version)) {
    throw new Error("The server version in package.json is not a semantic version.");
  }
  return parsed.version;
}

function bumpPatch(version: string): string {
  const match = version.match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) throw new Error("The server version in package.json is not a semantic version.");
  return `${match[1]}.${match[2]}.${Number(match[3]) + 1}`;
}

function buildVersionChanges(projectDir: string, before: string, after: string): HealFileChange[] {
  const changes: HealFileChange[] = [];
  const push = (rel: string, next: string): void => {
    const file = path.join(projectDir, rel);
    const current = readText(file);
    if (current === undefined || current === next) return;
    changes.push({ path: rel, before: current, after: next });
  };

  const pkgRaw = readText(path.join(projectDir, "package.json"));
  if (!pkgRaw) throw new Error("The server package.json is missing.");
  const pkg = JSON.parse(pkgRaw) as Record<string, unknown>;
  if (pkg.version !== before) throw new Error(`The server version in package.json is not ${before}.`);
  pkg.version = after;
  push("package.json", `${JSON.stringify(pkg, null, 2)}\n`);

  const manifestRaw = readText(path.join(projectDir, "server.json"));
  if (manifestRaw) {
    try {
      const manifest = JSON.parse(manifestRaw) as Record<string, unknown>;
      if (manifest.version === before) manifest.version = after;
      if (Array.isArray(manifest.packages)) {
        for (const item of manifest.packages) {
          if (item && typeof item === "object" && (item as Record<string, unknown>).version === before) {
            (item as Record<string, unknown>).version = after;
          }
        }
      }
      push("server.json", `${JSON.stringify(manifest, null, 2)}\n`);
    } catch {
      // Leave an unreadable manifest as it is.
    }
  }

  const serverTs = readText(path.join(projectDir, "src", "server.ts"));
  if (serverTs) {
    const next = serverTs.replace(/(export\s+const\s+SERVER_VERSION\s*=\s*["'])[^"']+(["'])/, `$1${after}$2`);
    if (next !== serverTs) push("src/server.ts", next);
  }

  const lockRaw = readText(path.join(projectDir, "package-lock.json"));
  if (lockRaw) {
    try {
      const lock = JSON.parse(lockRaw) as Record<string, unknown>;
      let changed = false;
      if (lock.version === before) {
        lock.version = after;
        changed = true;
      }
      const packages = lock.packages;
      if (packages && typeof packages === "object" && !Array.isArray(packages)) {
        const root = (packages as Record<string, unknown>)[""];
        if (root && typeof root === "object" && (root as Record<string, unknown>).version === before) {
          (root as Record<string, unknown>).version = after;
          changed = true;
        }
      }
      if (changed) push("package-lock.json", `${JSON.stringify(lock, null, 2)}\n`);
    } catch {
      // Leave an unreadable lockfile as it is.
    }
  }
  return changes;
}

/**
 * Asks the model for the smallest patch, compiles and tests it in a hidden staging
 * folder against the real API, and keeps the live tool file untouched until Save.
 */
export async function fixServer(slug: string, override?: { provider: Provider; model: string }): Promise<HealState> {
  const { dir, meta } = getServer(slug);
  const state = getHealState(slug);
  const failing = state.tools.filter((tool) => !tool.ok && tool.shapeChange);
  if (state.checkedAt === null) throw new Error("Check this server first. No failing test call needs a fix.");
  if (failing.length === 0) throw new Error("No failing test call looks like an API change. Check the server first.");
  const target = failing[0] as HealToolResult;
  const toolRel = `src/tools/${target.tool}.ts`;
  const toolFile = path.join(dir, toolRel);
  const original = readText(toolFile);
  if (original === undefined) throw new Error(`The tool file ${toolRel} is missing.`);
  pendingFixes.delete(slug);

  const beforeVersion = readServerVersion(dir);
  const afterVersion = bumpPatch(beforeVersion);
  const fail = (line: string, responseText?: string, untrusted = false): HealState => {
    const failedState: HealState = {
      ...state,
      pending: null,
      lastFix: {
        tool: target.tool,
        ok: false,
        line,
        ...(responseText !== undefined ? { responseText: responseText.slice(0, 4000) } : {}),
        untrusted,
        at: new Date().toISOString(),
      },
    };
    persist(failedState);
    return failedState;
  };

  const guard = guardUntrusted(target.responseText, `response from ${target.tool}`);
  const bundle = override ?? requireProvider();
  let content = "";
  try {
    const response = await bundle.provider.chat({
      model: bundle.model,
      messages: [
        { role: "system", content: HEAL_SYSTEM_PROMPT },
        { role: "user", content: buildHealPrompt(meta.spec, meta, target, original, guard.text) },
      ],
      maxTokens: 8000,
      temperature: 0.1,
    });
    content = response.content ?? "";
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return fail(`The model call failed while fixing ${target.tool}: ${compact(message)}. The old file was kept.`);
  }

  const candidate = extractPatchedTool(content, target.tool);
  if (!candidate) {
    return fail(`The model did not return a usable patch for ${target.tool}. The old file was kept.`);
  }
  if (candidate.trim() === original.trim()) {
    return fail(`The model returned no change for ${target.tool}. The old file was kept.`);
  }

  const stageDir = path.join(dir, ".anvil", "heal-stage");
  try {
    prepareStage(dir, stageDir, toolRel, candidate);
    if (!(await compileStage(dir, stageDir))) {
      return fail(`The patch for ${target.tool} did not compile. The old file was kept.`);
    }
    let testOutcome: McpCallOutcome;
    try {
      testOutcome = await callMcpTool(stageDir, target.tool, target.args, { env: healEnv(meta), timeoutMs: 45_000 });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return fail(`The patched test call for ${target.tool} did not answer: ${compact(message)}. The old file was kept.`);
    }
    const testGuard = guardUntrusted(testOutcome.text, `test call ${target.tool}`);
    const testDetection = detectShapeChange(candidate, testOutcome);
    if (!testDetection.ok) {
      return fail(`The fix did not make ${target.tool} pass. The old file was kept.`, testOutcome.text, testGuard.untrusted);
    }
    const createdAt = new Date().toISOString();
    const summary: PendingHealSummary = {
      tool: target.tool,
      file: toolRel,
      beforeVersion,
      afterVersion,
      testLine: `${target.tool}: the test call passed with the fix.`,
      testResponseText: testOutcome.text.slice(0, 4000),
      untrusted: testGuard.untrusted || target.untrusted,
      createdAt,
    };
    pendingFixes.set(slug, { ...summary, original, candidate });
    const nextState: HealState = {
      ...state,
      pending: summary,
      lastFix: {
        tool: target.tool,
        ok: true,
        line: `${target.tool} passes with the fix. Press Save fix to rewrite the server files.`,
        testLine: summary.testLine,
        responseText: summary.testResponseText,
        untrusted: summary.untrusted,
        at: createdAt,
      },
    };
    persist(nextState);
    return nextState;
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}

/** Rewrites the tool and version files after a passing fix, then logs before/after for Undo. */
export async function saveFix(slug: string): Promise<HealState> {
  const { dir } = getServer(slug);
  const state = getHealState(slug);
  const pending = pendingFixes.get(slug);
  if (!pending) throw new Error("No tested fix is waiting to be saved. Press Fix this server first.");
  const toolFile = path.join(dir, pending.file);
  if (readText(toolFile) !== pending.original) {
    pendingFixes.delete(slug);
    persist({ ...state, pending: null });
    throw new Error(`${pending.file} changed after the fix was tested. Check the server again.`);
  }
  const currentVersion = readServerVersion(dir);
  if (currentVersion !== pending.beforeVersion) {
    pendingFixes.delete(slug);
    persist({ ...state, pending: null });
    throw new Error(`The server version changed after the fix was tested. Check the server again.`);
  }
  const afterVersion = bumpPatch(currentVersion);
  const changes: HealFileChange[] = [{ path: pending.file, before: pending.original, after: pending.candidate }, ...buildVersionChanges(dir, currentVersion, afterVersion)];
  for (const change of changes) writeFileAtomic(path.join(dir, change.path), change.after);
  const build = await buildProject(dir);
  if (build.timedOut || build.code !== 0) {
    for (const change of [...changes].reverse()) writeFileAtomic(path.join(dir, change.path), change.before);
    await buildProject(dir).catch(() => undefined);
    pendingFixes.delete(slug);
    const failedState: HealState = {
      ...state,
      pending: null,
      lastFix: { tool: pending.tool, ok: false, line: "The fix did not build. The old files were kept.", at: new Date().toISOString() },
    };
    persist(failedState);
    throw new Error("The fix did not build. The old files were kept.");
  }

  const at = new Date().toISOString();
  const id = `${Date.now()}-${pending.tool}`;
  const logRel = `heals/${slug}/${id}.json`;
  const log: HealLog = {
    id,
    at,
    slug,
    tool: pending.tool,
    file: pending.file,
    fromVersion: pending.beforeVersion,
    toVersion: afterVersion,
    files: changes,
    test: { line: pending.testLine, responseText: pending.testResponseText, untrusted: pending.untrusted },
    undone: false,
  };
  writeFileAtomic(path.join(healDir(slug), `${id}.json`), JSON.stringify(log, null, 2));
  const saved: SavedHealFix = {
    id,
    at,
    tool: pending.tool,
    file: pending.file,
    fromVersion: pending.beforeVersion,
    toVersion: afterVersion,
    logFile: logRel,
    undone: false,
  };
  const nextState: HealState = {
    ...state,
    pending: null,
    tools: state.tools.map((tool) =>
      tool.tool === pending.tool ? { ...tool, ok: true, shapeChange: false, line: `${pending.tool}: test call passed with the saved fix.` } : tool,
    ),
    passed: state.tools.length > 0 && state.tools.every((tool) => (tool.tool === pending.tool ? true : tool.ok)),
    saved: [...state.saved, saved],
    lastFix: {
      tool: pending.tool,
      ok: true,
      line: `Saved fix for ${pending.tool}: version ${pending.beforeVersion} -> ${afterVersion}.`,
      testLine: pending.testLine,
      untrusted: pending.untrusted,
      at,
    },
  };
  pendingFixes.delete(slug);
  persist(nextState);
  return nextState;
}

/** Restores every before-file from the newest heal log and marks it undone. */
export async function undoFix(slug: string, id?: string): Promise<HealState> {
  const { dir } = getServer(slug);
  const state = getHealState(slug);
  const remaining = state.saved.filter((saved) => !saved.undone);
  const target = id ? state.saved.find((saved) => saved.id === id) : remaining[remaining.length - 1];
  if (!target || target.undone) throw new Error("No saved fix is available to undo.");
  const latest = remaining[remaining.length - 1];
  if (latest && target.id !== latest.id) throw new Error("Undo only the most recent saved fix.");
  const logAbs = path.join(anvilHome(), target.logFile);
  if (!fs.existsSync(logAbs)) throw new Error("The heal log for this fix is missing, so it cannot be undone.");
  let log: HealLog;
  try {
    log = JSON.parse(fs.readFileSync(logAbs, "utf8")) as HealLog;
  } catch {
    throw new Error("The heal log for this fix is not valid JSON.");
  }
  if (!Array.isArray(log.files) || log.files.length === 0) throw new Error("The heal log has no files to restore.");
  const allowed = (rel: string): boolean =>
    /^src\/tools\/[a-z0-9_]+\.ts$/.test(rel) || ["package.json", "server.json", "src/server.ts", "package-lock.json"].includes(rel);
  for (const change of log.files) {
    if (!allowed(change.path)) throw new Error("The heal log contains an invalid file path.");
    const file = path.join(dir, change.path);
    const current = readText(file);
    if (current === undefined || current !== change.after) {
      throw new Error("A server file changed after this fix was saved. Undo was not applied.");
    }
  }
  for (const change of log.files) {
    const file = path.join(dir, change.path);
    ensureDir(path.dirname(file));
    writeFileAtomic(file, change.before);
  }
  const build = await buildProject(dir);
  if (build.timedOut || build.code !== 0) {
    for (const change of log.files) writeFileAtomic(path.join(dir, change.path), change.after);
    await buildProject(dir).catch(() => undefined);
    throw new Error("The restored files did not build. The fix was kept.");
  }
  const at = new Date().toISOString();
  const undoneLog: HealLog = { ...log, undone: true, undoneAt: at };
  writeFileAtomic(logAbs, JSON.stringify(undoneLog, null, 2));
  const saved = state.saved.map((entry) => (entry.id === target.id ? { ...entry, undone: true, undoneAt: at } : entry));
  const nextState: HealState = {
    ...state,
    saved,
    pending: null,
    passed: false,
    tools: state.tools.map((tool) =>
      tool.tool === target.tool ? { ...tool, ok: false, shapeChange: false, line: `${target.tool}: fix undone. Check this server again.` } : tool,
    ),
    lastFix: {
      tool: target.tool,
      ok: true,
      line: `Undid fix for ${target.tool}: version ${target.toVersion} -> ${target.fromVersion}.`,
      at,
    },
  };
  pendingFixes.delete(slug);
  persist(nextState);
  return nextState;
}
