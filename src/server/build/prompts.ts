import type { ServerSpec, SpecTool } from "./spec.js";
import type { ToolSchema } from "../providers/types.js";
import { readTemplateFile } from "./templates.js";

let cachedExample: string | undefined;

/** Example tool template, resolved from the server code itself. A missing file fails the build plainly. */
export function exampleToolFile(): string {
  if (cachedExample === undefined) {
    cachedExample = readTemplateFile("example-tool.ts").trim();
  }
  return cachedExample;
}

export const WRITE_FILE_TOOL: ToolSchema = {
  name: "write_file",
  description:
    "Write a complete file into the generated project. Overwrites the file. Always send the full file content, never a patch.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Project-relative path such as src/tools/list_customers.ts" },
      content: { type: "string", description: "Complete file content" },
    },
    required: ["path", "content"],
    additionalProperties: false,
  },
};

export const READ_FILE_TOOL: ToolSchema = {
  name: "read_file",
  description: "Read a file from the generated project (source, tests, config).",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Project-relative path such as src/tools/list_customers.ts" },
    },
    required: ["path"],
    additionalProperties: false,
  },
};

export const SPEC_SYSTEM_PROMPT = `You are Anvil's spec architect. You turn a user's brief into a precise spec for a production MCP server that wraps one HTTP API or runs local tools on this computer.

Return ONE JSON object and nothing else (no markdown, no prose). Shape:
{
  "slug": "stripe-ops",
  "displayName": "Stripe ops",
  "description": "One or two sentences about what the server does.",
  "api": { "name": "Stripe", "baseUrl": "https://api.stripe.com", "docsUrl": "https://docs.stripe.com/api" },
  "auth": { "secretName": "STRIPE_API_KEY", "header": "authorization", "scheme": "Bearer" },
  "tools": [
    {
      "name": "list_customers",
      "title": "List customers",
      "kind": "read",
      "description": "2-4 sentences written like a prompt: what it does, when to use it, what it returns, limits.",
      "timeoutMs": 10000,
      "retries": 2,
      "inputs": [ { "name": "email", "type": "string", "required": false, "description": "Only return the customer with this email." } ]
    }
  ]
}

RULES
- slug: lowercase letters, digits and hyphens, 2-32 characters, describing the purpose (stripe-ops, github-triage).
- tools: 3 to 8 focused tools that cover the brief, no duplicates, names in snake_case (list_customers, get_invoice, create_payment_link).
- kind: "read" for GET tools, "write" for create/update tools, "destructive" for delete/cancel/refund-style tools. Follow the brief: read-only unless the brief asks for changes. Destructive tools must include an input named confirm (type boolean, required, description "Must be true to proceed").
- api.baseUrl: the HTTPS API root that tool paths are appended to (for example https://api.stripe.com, https://api.github.com, https://api.notion.com, https://api.linear.app). No trailing slash and no endpoint path in it.
- auth.secretName: ENV_VAR_STYLE name, for example STRIPE_API_KEY. auth.header: "authorization" unless the API needs another header such as "x-api-key". auth.scheme: "Bearer" for "Authorization: Bearer <key>", or "raw" when the key goes in the header without the Bearer prefix (for example Linear).
- inputs: only string, number, integer or boolean. Mark required flags. Keep 0 to 6 inputs per tool. Use small maximums for pagination limits (for example limit 1-100).
- timeoutMs: 10000 unless the API is known to be slow. retries: 2 for read tools, 0 or 1 for write and destructive tools.
- Use real REST endpoints of the API. Do not invent endpoints.
- For a local-only brief that asks for tools on this computer with no API key: set "api": { "name": "Local", "baseUrl": "https://local.invalid" }, set "auth": { "secretName": "LOCAL_NO_KEY", "header": "authorization", "scheme": "Bearer" }, and make every tool local (no ctx.request call, no secret needed). Tools that read files inside the server folder may use readLocalFile from src/local.ts.
- Local tools must return the same result for the same input: the generated snapshot test calls each tool twice with exampleInput. Do not use the system clock or unseeded random values. Take a seed, a date or an id as input instead. A notes tool must replace a note with the same id.
- For a local-only brief, still return the full spec shape with 2 to 6 focused tools. Keep descriptions plain and say that the server works locally and needs no key.`;

export const LOCAL_FILE_HELPER_PROMPT = `- import { readLocalFile } from "../local.js";
  Exact signature: readLocalFile(relativePath: string, maxChars = 8000): { path: string; content: string; truncated: boolean }
  It returns an object, NOT a string. Always read the file text through .content.
  Worked example line (reading a data file): const { content } = readLocalFile("data/notes.json", 8000); const data = JSON.parse(content);
  Never assign readLocalFile(...) to a string, return it as a string, pass it directly to JSON.parse or a string method, or compare it as a string. For example, readLocalFile("data/notes.txt").split("\\n") is wrong; readLocalFile("data/notes.txt").content.split("\\n") is right.`;

export const FIX_SYSTEM_PROMPT = `You are Anvil's MCP engineer fixing a generated TypeScript MCP server that failed verification.

- Call read_file({ path }) to inspect project files and write_file({ path, content }) to replace a file with its complete new content.
- Fix the real error reported by the user. Make the smallest change that works.
- You may change files under src/, test/, scripts/, docs/, README.md, SECURITY.md, Dockerfile, server.json, package.json and tsconfig.json. Never touch package-lock.json, node_modules or .anvil.
- Tool files in src/tools/*.ts must import only "zod", "../tool.js" and (for local file tools) "../local.js", export default defineTool({...}), declare strict inputSchema and outputSchema with z.strictObject, call ctx.request only for API calls, and never call fetch, read process.env, import node: modules directly or hardcode secrets or full URLs.
- Keep tool names, file paths, inputSchema and outputSchema shapes intact. Do not use z.any, z.unknown or passthrough. If an output field does not match, fix the handler return values to fit outputSchema. Do NOT delete, skip or weaken tests to make them pass. Do not edit test files that start with // anvil:generated.
- If a tool file has a TypeScript error, rewrite the whole file. Writing several files in one reply is fine.
- readLocalFile(relativePath: string, maxChars = 8000): { path: string; content: string; truncated: boolean } returns an object, not a string. Always use .content, for example: const { content } = readLocalFile("data/notes.json", 8000); const data = JSON.parse(content);. Never pass the result directly to JSON.parse or a string method.
- Reply only with tool calls (write_file / read_file). No prose.`;

export function buildWriteSystemPrompt(): string {
  return `You are Anvil's MCP engineer. You write ONE TypeScript file for one MCP tool.

HOW TO ANSWER
- Answer ONLY with one call to the write_file tool: { path, content }.
- path is exactly the file path given by the user. content is the complete file. No markdown fences, no commentary.

FILE RULES (TypeScript strict, ESM, Node 22)
- Start with:
  import { z } from "zod";
  import { defineTool } from "../tool.js";
- Declare const inputSchema = z.strictObject({ ... }) with every input. No passthrough. Use z.string(), z.number().int(), z.boolean(), .min(), .max(), .optional(), .default(), .describe(). Use z.literal(true) for a required confirm flag.
- Declare const outputSchema = z.strictObject({ ... }) with every field the handler returns. Use concrete types only: z.string(), z.number().int(), z.boolean(), z.array(z.strictObject({...})) and z.strictObject({...}) for nested objects. Use .nullable() when a field can be null and .min()/.max() where they are true. No z.any, z.unknown, z.record, .passthrough or loose typing. The handler return value must match outputSchema exactly: no extra keys and no missing keys.
- End with: export default defineTool({ name, title, description, inputSchema, outputSchema, exampleInput, annotations, timeoutMs, retries, async handler(args, ctx) { ... } });
- description: 2 to 4 sentences written like a prompt for an assistant. Say what the tool does, when to use it, exactly what it returns, and its limits. At least 80 characters.
- exampleInput: a small object that is valid against inputSchema.
- annotations: { readOnlyHint, destructiveHint, idempotentHint, openWorldHint }.
  read tools: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
  write tools: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
  destructive tools: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }
- timeoutMs and retries: copy the values from the tool spec.
- The handler return type is checked by tsc against outputSchema. Type the response fields you read so tsc can check them, and map the raw API response to the exact output shape. Do not return raw API objects.
- handler(args, ctx): for an API tool, call ONLY ctx.request({...}) with real API paths for the API in the spec.
  For a local tool (spec base URL https://local.invalid), do NOT call ctx.request; use plain TypeScript. For a file inside the server folder, import { readLocalFile } from "../local.js" and call readLocalFile(relativePath, maxChars).
  Never call fetch. Never read process.env. Never import node: modules directly in a tool file. Never hardcode a key or a full URL. Never catch errors; let them propagate.
  ctx.request options: { method: "GET"|"POST"|"PUT"|"PATCH"|"DELETE", path: "/v1/...", query?: { key: value | undefined }, body?: object, secret: "<SECRET_NAME>", idempotent?: boolean }.
  - path starts with "/" and is appended to the configured API base URL. Put variable data in query (GET/DELETE), in body (POST/PATCH/PUT), or inline it as encodeURIComponent(args.id) inside the path. Never put arguments into the host.
  - pass secret whenever the endpoint needs authentication (almost always).
  - add idempotent: true on POST/PUT/PATCH only when repeating the call is safe.
  - return a plain JSON-serialisable object that matches outputSchema exactly. Trim raw API responses to useful fields (ids, statuses, amounts, urls, names). Use null when a field is absent and its schema is .nullable(). Never return secrets or raw card or bank data.
- Local tools must be deterministic for exampleInput: no Date.now(), no new Date() without an input date, no Math.random() without a seed. Take a date, a seed or an id as input instead.
- Keep the file under 120 lines. Use ctx.request<{ data?: Array<{ id?: string; ... }> }>(...) or ctx.request<{ data?: { ... } }>(...) so tsc checks the fields and types you read from the response.

SCAFFOLD HELPERS (exact signatures and shapes)
You may import only defineTool from "../tool.js" and readLocalFile from "../local.js". The other scaffold exports are used by the generated server, not by tool files; do not import them directly.
- import { defineTool } from "../tool.js";
  defineTool(definition: { name: string; title: string; description: string; inputSchema: ZodObject; outputSchema: ZodObject; exampleInput: Record<string, unknown>; annotations: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean }; timeoutMs: number; retries: number; handler(args, ctx): Promise<output> }): ToolDefinition
- handler(args, ctx) receives ctx: ToolContext = { readonly baseUrl: string; hasSecret(name: string): boolean; knownSecrets(): string[]; request<T = unknown>(options: HttpRequestOptions): Promise<T> }.
- HttpRequestOptions = { method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"; path: string; query?: Record<string, string | number | boolean | undefined | null>; body?: unknown; secret?: string; timeoutMs?: number; retries?: number; idempotent?: boolean; headers?: Record<string, string> }.
  ctx.request method defaults to "GET" when omitted. ctx.request returns Promise<T> (the parsed JSON body).
- import { readLocalFile } from "../local.js";
  readLocalFile(relativePath: string, maxChars = 8000): { path: string; content: string; truncated: boolean }
  It returns an object, NOT a string. Always read the file text through .content. The default maxChars is 8000 and the helper caps it at 20000; path is the normalized relative path inside the server folder; truncated is true when the file was longer than maxChars.
  Worked example line (reading a data file): const { content } = readLocalFile("data/notes.json", 8000); const data = JSON.parse(content);
  Never assign readLocalFile(...) to a string, return it as a string, pass it directly to JSON.parse or a string method, or compare it as a string. For example, readLocalFile("data/notes.txt").split("\\n") is wrong; readLocalFile("data/notes.txt").content.split("\\n") is right. To return the whole file, return { path: file.path, content: file.content, truncated: file.truncated } or the fields your outputSchema declares.
- Other scaffold exports (used internally by the generated server; do not import in tool files):
  executeTool(definition: ToolDefinition, rawArgs: unknown, ctx: ToolContext): Promise<{ content: Array<{ type: "text"; text: string }>; structuredContent?: Record<string, unknown>; isError?: boolean }>
  createContext(options?: { baseUrl?: string; timeoutMs?: number; retries?: number; retryBaseDelayMs?: number; fetchImpl?: typeof fetch }): ToolContext
  parseRetryAfter(value: string | null): number | undefined
  DEFAULT_RETRY_STATUSES: Set<number> (429, 500, 502, 503, 504)
  new ToolError(code: "INVALID_INPUT" | "INVALID_OUTPUT" | "AUTH_MISSING" | "UNAUTHORIZED" | "FORBIDDEN" | "NOT_FOUND" | "RATE_LIMITED" | "TIMEOUT" | "UPSTREAM_ERROR" | "NETWORK_ERROR" | "BLOCKED_URL" | "CONFIG_ERROR" | "INTERNAL_ERROR", message: string, options?: { status?: number; retryable?: boolean; cause?: unknown })
  toToolError(error: unknown): ToolError; errorPayload(error: unknown): { ok: false; error: { code: ToolErrorCode; message: string } }
  REDACTED = "[REDACTED]"; redactString(input: string, secrets?: Array<string | undefined | null>): string; redactValue(value: unknown, secrets?: Array<string | undefined | null>): unknown
  readSecret(name: string): string | undefined; hasSecret(name: string): boolean; saveSecret(name: string, value: string): void
  config: { baseUrl: string; timeoutMs: number; retries: number; retryBaseDelayMs: number }
  SERVER_NAME: string; SERVER_VERSION: string; createMcpServer(ctx?: ToolContext): McpServer

EXAMPLE OF A CORRECT FILE:
${exampleToolFile()}`;
}

export function buildToolPrompt(spec: ServerSpec, tool: SpecTool, allToolNames: string[]): string {
  const toolSpec = {
    name: tool.name,
    title: tool.title,
    kind: tool.kind,
    description: tool.description,
    timeoutMs: tool.timeoutMs,
    retries: tool.retries,
    inputs: tool.inputs,
  };
  return `Write the file now with write_file.

FILE: src/tools/${tool.name}.ts
TOOL NAME: ${tool.name}
SERVER: ${spec.displayName} (${spec.packageName}) - ${spec.description}
API: ${spec.api.name} - base URL ${spec.api.baseUrl}${spec.api.docsUrl ? ` - docs ${spec.api.docsUrl}` : ""}
AUTH: secret ${spec.auth.secretName} sent in the "${spec.auth.header}" header (scheme ${spec.auth.scheme})
ALL TOOLS IN THIS SERVER: ${allToolNames.join(", ")}
TOOL SPEC:
${JSON.stringify(toolSpec, null, 2)}

Return one write_file tool call with path "src/tools/${tool.name}.ts" and the complete file content.`;
}

const ALLOWED_FIX_PREFIXES = ["src/", "test/", "scripts/", "docs/"];
const ALLOWED_FIX_FILES = new Set(["README.md", "SECURITY.md", "Dockerfile", "server.json", "package.json", "tsconfig.json", "vitest.config.ts", ".gitignore"]);

export function isAllowedFixPath(relPath: string): boolean {
  if (relPath.startsWith("..") || relPath.startsWith("/") || relPath.includes("\\")) return false;
  if (/^src\/(tools|registry)\b/.test(relPath) || relPath.startsWith("src/")) return /\.(ts|json|md)$/.test(relPath);
  if (ALLOWED_FIX_PREFIXES.some((prefix) => relPath.startsWith(prefix))) return /\.(ts|json|md)$/.test(relPath);
  return ALLOWED_FIX_FILES.has(relPath);
}

export function buildFixPrompt(spec: ServerSpec, files: Array<{ path: string; content: string }>, feedback: string): string {
  const fileSections = files
    .map((file) => `--- ${file.path} ---\n${file.content}`)
    .join("\n\n");
  return `The generated project for ${spec.displayName} (${spec.packageName}) failed verification.

REAL ERROR OUTPUT (from npm run build / npm test / tool set compile check):
${feedback.slice(0, 7000)}

CURRENT FILES:
${fileSections}

Fix the errors with write_file calls (and read_file if you need another file). Return only tool calls.`;
}

/** Second model call in one fix step: read results are already in the conversation; ask for the edit. */
export function buildFixRetryPrompt(spec: ServerSpec, feedback: string, files: Array<{ path: string }>): string {
  const shown = files.map((file) => `- ${file.path}`).join("\n");
  return `Your last reply did not change any file. Do not call read_file again. Use the file contents already shown in this conversation (CURRENT FILES and any read_file results above) and the exact error below.

REAL ERROR OUTPUT (exact):
${feedback.slice(0, 7000)}

FILES SHOWN IN THIS CONVERSATION:
${shown}

Call write_file now with the complete corrected file content that fixes the exact error. For ${spec.packageName}, make the smallest change that works.`;
}
