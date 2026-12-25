import fs from "node:fs";
import path from "node:path";
import { listProjectFiles, type ServerMeta } from "./projects.js";

export const ADD_TOOL_SYSTEM_PROMPT = `You are Anvil's MCP engineer adding ONE new tool to an existing TypeScript MCP server.

HOW TO ANSWER
- Return ONLY the complete new TypeScript file in one fenced code block. No explanations.

FILE RULES (TypeScript strict, ESM, Node 22)
- Start with:
  import { z } from "zod";
  import { defineTool } from "../tool.js";
  Add one more import ONLY for a local file tool: import { readLocalFile } from "../local.js";
- Never call fetch, read process.env, import node: modules directly, use child_process, exec, eval or new Function, and never hardcode a secret or a full URL.
- Declare const inputSchema = z.strictObject({ ... }) with every input. No passthrough. Use .describe() on each field.
- Declare const outputSchema = z.strictObject({ ... }) with every field the handler returns. Use concrete types only: z.string(), z.number().int(), z.boolean(), z.array(z.strictObject({...})) and z.strictObject({...}) for nested objects. Use .nullable() when a field can be null. No z.any, z.unknown, z.record, .passthrough or loose typing. The handler return value must match outputSchema exactly: no extra keys and no missing keys.
- End with: export default defineTool({ name, title, description, inputSchema, outputSchema, exampleInput, annotations, timeoutMs, retries, async handler(args, ctx) { ... } });
- description: 2 to 4 sentences written like a prompt. Say what the tool does, when to use it, what it returns and its limits. At least 80 characters.
- exampleInput: a small object that is valid against inputSchema.
- annotations: read tools { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }; write tools { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }; destructive tools { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }.
- Pick a unique snake_case name that is not one of the existing tools. timeoutMs 10000. retries 2 for read, 0 or 1 for write and destructive.
- If the tool needs the existing server API, call ONLY ctx.request({...}) with real paths for that API and the existing secret name. Never put arguments into the host. Type the response fields you read and return a plain JSON-serialisable object that matches outputSchema exactly. Do not return raw API objects.
- If the tool works locally on this computer, do NOT call ctx.request and do not ask for a key. Use plain TypeScript. For files inside the server's own folder, call readLocalFile(relativePath, maxChars) from "../local.js".
- Local tools must be deterministic for exampleInput: the generated snapshot test calls each tool twice. Do not use Date.now(), new Date() without an input date, or Math.random() without a seed. Take a date, a seed or an id as input instead.
- Do not edit other tool files, registry, tests or package files.`;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compact(text: string, max = 220): string {
  return text.replace(/\s+/g, " ").trim().slice(0, max);
}

export function cleanReason(text: string, max = 220): string {
  return compact(text, max).replace(/[.\s]+$/, "");
}

export function addToRegistry(registry: string, toolName: string): string | null {
  if (!/export\s+const\s+tools\s*:\s*ToolDefinition\[\]\s*=\s*\[[\s\S]*?\]\s*;/.test(registry)) return null;
  if (new RegExp(`from\\s+["']\\./tools/${escapeRegExp(toolName)}\\.js["']`).test(registry)) return null;
  let ident = `tool_${toolName}`;
  while (new RegExp(`\\b${ident}\\b`).test(registry)) ident = `${ident}_new`;
  let importEnd = -1;
  for (const match of registry.matchAll(/^import\s+.+?;\s*$/gm)) {
    importEnd = (match.index ?? 0) + match[0].length;
  }
  if (importEnd < 0) return null;
  const withImport = `${registry.slice(0, importEnd)}\nimport ${ident} from "./tools/${toolName}.js";${registry.slice(importEnd)}`;
  return withImport.replace(
    /(export\s+const\s+tools\s*:\s*ToolDefinition\[\]\s*=\s*\[)([\s\S]*?)(\]\s*;)/,
    (_match, head: string, body: string, tail: string) => {
      const existing = body.trim();
      return `${head}${existing ? `${existing}, ` : ""}${ident}${tail}`;
    },
  );
}

function titleCase(name: string): string {
  return name
    .split("_")
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

export interface Candidate {
  name: string;
  title: string;
  description: string;
  kind: "read" | "write" | "destructive";
  source: string;
}

export function parseCandidate(content: string, existing: Set<string>): { ok: true; value: Candidate } | { ok: false; reason: string } {
  let text = (content ?? "").trim();
  const fence = text.match(/```(?:typescript|ts|tsx)?[ \t]*\r?\n([\s\S]*?)```/i);
  if (fence?.[1]) {
    text = fence[1].trim();
  } else {
    const start = text.search(/(?:^|\n)\s*import\s+/);
    if (start > 0) text = text.slice(start).trim();
  }
  if (text.length < 40 || text.length > 80_000) return { ok: false, reason: "the reply did not contain a complete tool file" };
  if (!/export\s+default\s+defineTool\s*\(/.test(text)) return { ok: false, reason: "the file does not export default defineTool" };
  if (!/z\.strictObject\s*\(/.test(text)) return { ok: false, reason: "the file has no strict zod object schema" };
  if (!/const\s+outputSchema\s*=\s*z\.strictObject\s*\(/.test(text) || !/\boutputSchema\s*[,:]/.test(text)) {
    return { ok: false, reason: "the file has no strict zod output schema" };
  }
  if (/\bz\.(?:any|unknown)\s*\(|\.passthrough\s*\(/.test(text)) {
    return { ok: false, reason: "the file uses loose typing in a schema" };
  }
  if (!/\bexampleInput\s*:/.test(text)) return { ok: false, reason: "the file has no exampleInput" };
  if (!/\bannotations\s*:/.test(text)) return { ok: false, reason: "the file has no annotations" };
  if (/\bfetch\s*\(/.test(text) || /\bprocess\.env\b/.test(text) || /\brequire\s*\(/.test(text) || /from\s+["']node:/.test(text)) {
    return { ok: false, reason: "the file uses a forbidden network, environment or node module call" };
  }
  if (/child_process|execSync|\beval\s*\(|new Function/.test(text)) {
    return { ok: false, reason: "the file uses a shell or dynamic code execution" };
  }
  const imports = [...text.matchAll(/from\s+["']([^"']+)["']/g)].map((match) => match[1]);
  for (const spec of imports) {
    if (spec !== "zod" && spec !== "../tool.js" && spec !== "../local.js") {
      return { ok: false, reason: `the file imports ${spec}, which is not allowed` };
    }
  }
  const nameMatch = text.match(/\bname\s*:\s*["'`]([a-z][a-z0-9_]{2,48})["'`]/);
  if (!nameMatch?.[1]) return { ok: false, reason: "the tool name is missing or not snake_case" };
  const name = nameMatch[1];
  if (existing.has(name)) return { ok: false, reason: `the tool name ${name} is already in this server` };
  const descMatch = text.match(/\bdescription\s*:\s*(?:"((?:[^"\\]|\\.){10,})"|'((?:[^'\\]|\\.){10,})'|`((?:[^`\\]|\\.){10,})`)/s);
  const description = (descMatch?.[1] ?? descMatch?.[2] ?? descMatch?.[3] ?? "").replace(/\\(["'`\\])/g, "$1").trim();
  if (description.length < 80) return { ok: false, reason: "the tool description is shorter than 80 characters" };
  const titleMatch = text.match(/\btitle\s*:\s*["'`]([^"'`]+)["'`]/);
  const title = (titleMatch?.[1] ?? titleCase(name)).trim() || titleCase(name);
  const kind = /destructiveHint\s*:\s*true/.test(text) ? "destructive" : /readOnlyHint\s*:\s*true/.test(text) ? "read" : "write";
  return { ok: true, value: { name, title, description, kind, source: text.endsWith("\n") ? text : `${text}\n` } };
}

export function toolNeedsKey(source: string, secretName: string): boolean {
  if (!/\bctx\.request\b/.test(source)) return false;
  if (/\bsecret\s*:/.test(source) || /\bhasSecret\s*\(/.test(source)) return true;
  return Boolean(secretName && secretName !== "LOCAL_NO_KEY" && new RegExp(`\\b${escapeRegExp(secretName)}\\b`).test(source));
}

function clippedRead(file: string, cap: number): string | undefined {
  try {
    const text = fs.readFileSync(file, "utf8");
    return text.length > cap ? `${text.slice(0, cap)}\n// ... truncated ...` : text;
  } catch {
    return undefined;
  }
}

export function collectContext(projectDir: string, existing: Set<string>): string {
  const manifest = ["server.json", "package.json"]
    .map((rel) => {
      const content = clippedRead(path.join(projectDir, rel), 6000);
      return content === undefined ? undefined : `--- ${rel} ---\n${content}`;
    })
    .filter((item): item is string => Boolean(item))
    .join("\n\n");

  const tree = listProjectFiles(projectDir, 300).join("\n").slice(0, 6000);
  const toolsDir = path.join(projectDir, "src", "tools");
  let toolFiles: string[] = [];
  try {
    toolFiles = fs.readdirSync(toolsDir).filter((name) => name.endsWith(".ts")).sort();
  } catch {
    toolFiles = [];
  }
  const toolSections: string[] = [];
  let toolBudget = 26_000;
  for (const file of toolFiles) {
    const rel = `src/tools/${file}`;
    const cap = Math.min(9000, toolBudget);
    if (cap <= 0) break;
    const content = clippedRead(path.join(projectDir, rel), cap);
    if (content === undefined) continue;
    toolBudget -= content.length;
    toolSections.push(`--- ${rel} ---\n${content}`);
  }
  if (toolFiles.length === 0) {
    for (const name of existing) toolSections.push(`--- src/tools/${name}.ts (missing) ---`);
  }

  const helperNames = ["src/tool.ts", "src/http.ts", "src/errors.ts", "src/redact.ts", "src/auth.ts", "src/config.ts", "src/local.ts"];
  const helperSections: string[] = [];
  let helperBudget = 18_000;
  for (const rel of helperNames) {
    const cap = Math.min(7000, helperBudget);
    if (cap <= 0) break;
    const content = clippedRead(path.join(projectDir, rel), cap);
    if (content === undefined) continue;
    helperBudget -= content.length;
    helperSections.push(`--- ${rel} ---\n${content}`);
  }

  return `MANIFEST (server.json and package.json):\n${manifest || "(no manifest files found)"}\n\nFILE TREE (project-relative):\n${tree || "(empty)"}\n\nCURRENT TOOLS (do not edit):\n${toolSections.join("\n\n") || "(no tool files found)"}\n\nRUNTIME HELPERS:\n${helperSections.join("\n\n") || "(no helper files found)"}`;
}

export function existingToolNames(projectDir: string, meta: ServerMeta): Set<string> {
  const names = new Set<string>(meta.tools ?? []);
  try {
    for (const file of fs.readdirSync(path.join(projectDir, "src", "tools"))) {
      if (file.endsWith(".ts")) names.add(file.slice(0, -3));
    }
  } catch {
    // Fall back to the metadata list.
  }
  return names;
}

export function buildAddToolPrompt(meta: ServerMeta, sentence: string, context: string): string {
  const auth = meta.spec.auth;
  return `Add ONE new tool to the existing MCP server "${meta.displayName}" (${meta.packageName}).

USER REQUEST (one sentence):
${sentence}

SERVER: ${meta.description}
API: ${meta.spec.api.name} - base URL ${meta.spec.api.baseUrl}
AUTH: secret ${auth.secretName} sent in the "${auth.header}" header (scheme ${auth.scheme})

${context}

Write the new tool file now in one fenced code block. Use a unique snake_case name that is not in the existing tools.`;
}
