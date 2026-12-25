import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runCommand } from "../src/server/build/run.js";
import { scaffoldProject, writeRegistry } from "../src/server/build/scaffold.js";
import type { ServerSpec } from "../src/server/build/spec.js";
import { parseCandidate } from "../src/server/add-tool-prompt.js";
import { ADD_TOOL_MAX_RETRIES, type AddToolState } from "../src/server/add-tool.js";
import { startAnvilServer, type StartedServer } from "../src/server/index.js";
import { listMcpTools } from "../src/server/mcp.js";
import { getServer, listProjectFiles, writeMeta, type ServerMeta } from "../src/server/projects.js";
import type { InspectOutcome } from "../web/src/api.js";

const repoRoot = path.resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
const TOOL_NAME = "list_customers";
const API_KEY_NAME = "TRY_API_KEY";

const FIXTURE_SPEC: ServerSpec = {
  slug: "add-demo",
  displayName: "Add demo",
  description: "Connect to the Fake API so an assistant can list customers by email address.",
  packageName: "@anvil/add-demo",
  api: { name: "Fake API", baseUrl: "https://api.example.test" },
  auth: { secretName: API_KEY_NAME, header: "authorization", scheme: "Bearer" },
  tools: [
    {
      name: TOOL_NAME,
      title: "List customers",
      kind: "read",
      description: "List customers from the Fake API so an assistant can find a customer by email address. Returns id, email, name and status.",
      timeoutMs: 10_000,
      retries: 0,
      inputs: [{ name: "email", type: "string", required: true, description: "Customer email address." }],
    },
  ],
};

const EXISTING_TOOL = `import { z } from "zod";
import { defineTool } from "../tool.js";

const inputSchema = z.strictObject({ email: z.string().describe("Customer email address.") });

const outputSchema = z.strictObject({
  customers: z.array(
    z.strictObject({
      id: z.string(),
      email: z.string().nullable(),
      name: z.string().nullable(),
      status: z.string(),
    }),
  ),
});

export default defineTool({
  name: "${TOOL_NAME}",
  title: "List customers",
  description: "List customers from the Fake API so an assistant can find a customer by email address. Returns id, email, name and status for each customer.",
  inputSchema,
  outputSchema,
  exampleInput: { email: "ada@example.com" },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  timeoutMs: 10000,
  retries: 0,
  async handler(args, ctx) {
    const response = await ctx.request<{ data?: Array<{ id?: string; email?: string | null; name?: string | null; status?: string }> }>({ method: "GET", path: "/v1/customers", query: { email: args.email }, secret: "${API_KEY_NAME}" });
    const customers = (response?.data ?? []).map((customer) => ({
      id: customer.id ?? "",
      email: customer.email ?? null,
      name: customer.name ?? null,
      status: customer.status ?? "unknown",
    }));
    return { customers };
  },
});
`;

const LOCAL_TOOL = `import { z } from "zod";
import { defineTool } from "../tool.js";

const inputSchema = z.strictObject({ text: z.string().describe("Text to count.") });

const outputSchema = z.strictObject({
  words: z.number().int().min(0),
  characters: z.number().int().min(0),
});

export default defineTool({
  name: "count_words",
  title: "Count words",
  description: "Count the words in a text string for an assistant. Use this when the user wants a quick word count. Returns the number of words and characters. Works locally and needs no key.",
  inputSchema,
  outputSchema,
  exampleInput: { text: "one two three" },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  timeoutMs: 10000,
  retries: 0,
  async handler(args) {
    const words = args.text.trim().split(/\\s+/).filter(Boolean);
    return { words: words.length, characters: args.text.length };
  },
});
`;

const KEY_TOOL = `import { z } from "zod";
import { defineTool } from "../tool.js";

const inputSchema = z.strictObject({ city: z.string().describe("City name.") });

const outputSchema = z.strictObject({
  temperature: z.number().nullable(),
  conditions: z.string().nullable(),
});

export default defineTool({
  name: "fetch_weather",
  title: "Fetch weather",
  description: "Look up the current weather for a city in the existing server API. Use this when the user asks for weather. Returns temperature and conditions for one city. Needs the saved API key.",
  inputSchema,
  outputSchema,
  exampleInput: { city: "Paris" },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  timeoutMs: 10000,
  retries: 1,
  async handler(args, ctx) {
    const data = await ctx.request<{ temperature?: number; conditions?: string }>({ method: "GET", path: "/v1/weather", query: { city: args.city }, secret: "${API_KEY_NAME}" });
    return { temperature: data?.temperature ?? null, conditions: data?.conditions ?? null };
  },
});
`;

const DATE_TOOL = `// Local date helper: first line is a comment, not an import.
import { z } from "zod";
import { defineTool } from "../tool.js";

const inputSchema = z.strictObject({ year: z.number().int().min(2000).max(2100).describe("Calendar year to list holidays for.") });

const outputSchema = z.strictObject({
  year: z.number().int(),
  holidays: z.array(
    z.strictObject({
      name: z.string(),
      date: z.string(),
    }),
  ),
});

export default defineTool({
  name: "local-date-time",
  title: "Local date time",
  description: "Return the dates of New Year's Day, Independence Day and Christmas Day for a given year. Use this when the user asks for the date of holidays for the year. Returns the year and a holiday list with names and ISO dates. Works locally and needs no key.",
  inputSchema,
  outputSchema,
  exampleInput: { year: 2026 },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  timeoutMs: 10000,
  retries: 0,
  async handler(args) {
    return {
      year: args.year,
      holidays: [
        { name: "New Year's Day", date: args.year + "-01-01" },
        { name: "Independence Day", date: args.year + "-07-04" },
        { name: "Christmas Day", date: args.year + "-12-25" },
      ],
    };
  },
});
`;

function proseWrapped(source: string): string {
  return `Here is the complete tool file for local_date_time.\n\n\`\`\`ts\n${source}\n\`\`\`\n\nThis file needs no key. Save it as src/tools/local_date_time.ts and keep the other files unchanged.`;
}

function unifiedPatch(filePath: string, source: string): string {
  const lines = source.trimEnd().split("\n");
  return [
    `diff --git a/${filePath} b/${filePath}`,
    "new file mode 100644",
    "--- /dev/null",
    `+++ b/${filePath}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((line) => `+${line}`),
    "diff --git a/src/registry.ts b/src/registry.ts",
    "--- a/src/registry.ts",
    "+++ b/src/registry.ts",
    "@@ -1,3 +1,4 @@",
    " import { z } from \"zod\";",
    `+import tool_local_date_time from \"./tools/local_date_time.js\";`,
    " export const tools = [];",
  ].join("\n");
}

function applyPatchText(filePath: string, source: string): string {
  const lines = source.trimEnd().split("\n");
  return ["*** Begin Patch", `*** Add File: ${filePath}`, ...lines.map((line) => `+${line}`), "*** End Patch"].join("\n");
}

const BROKEN_TOOL = LOCAL_TOOL.replace("return { words: words.length, characters: args.text.length };", 'const bad: number = "oops"; return { bad };');
const NO_OUTPUT_TOOL = LOCAL_TOOL.replace("const outputSchema = z.strictObject({\n  words: z.number().int().min(0),\n  characters: z.number().int().min(0),\n});\n\n", "").replace("  outputSchema,\n", "");
const CRASH_TOOL = LOCAL_TOOL.replace('import { defineTool } from "../tool.js";', 'import { defineTool } from "../tool.js";\nthrow new Error("boom at load");');
const CALL_FAIL_TOOL = LOCAL_TOOL.replace("return { words: words.length, characters: args.text.length };", 'throw new Error("call failed on purpose");');

let modelServer: Server;
let app: StartedServer;
let base = "";
let home = "";
let modelReply = "";
const modelReplyQueue: string[] = [];
const modelRequests: Array<{ messages?: Array<{ role?: string; content?: string }> }> = [];
const fixtureDirs: string[] = [];
const previousEnv: Record<string, string | undefined> = {};

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
}

function writeJsonResponse(res: import("node:http").ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function fenced(source: string): string {
  return `\`\`\`ts\n${source}\n\`\`\`\n`;
}

function snapshotTree(root: string): Record<string, string> {
  const output: Record<string, string> = {};
  const walk = (dir: string, prefix: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules") continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs, rel);
      else if (entry.isFile()) output[rel] = fs.readFileSync(abs).toString("base64");
    }
  };
  walk(root, "");
  return output;
}

async function buildFixture(slug: string): Promise<{ dir: string; meta: ServerMeta }> {
  const spec: ServerSpec = { ...FIXTURE_SPEC, slug, packageName: `@anvil/${slug}` };
  const dir = path.join(home, "servers", slug);
  fs.mkdirSync(path.join(dir, ".anvil"), { recursive: true });
  scaffoldProject(dir, spec);
  writeRegistry(dir, spec);
  fs.mkdirSync(path.join(dir, "src", "tools"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "tools", `${TOOL_NAME}.ts`), EXISTING_TOOL, "utf8");
  fs.symlinkSync(path.join(repoRoot, "node_modules"), path.join(dir, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  const tsc = path.join(dir, "node_modules", "typescript", "bin", "tsc");
  const command = process.platform === "win32" && /\s/.test(process.execPath) ? `"${process.execPath}"` : process.execPath;
  const built = await runCommand(command, [tsc, "-p", path.join(dir, "tsconfig.json")], { cwd: dir, timeoutMs: 120_000 });
  if (built.code !== 0 || !fs.existsSync(path.join(dir, "dist", "server.js"))) throw new Error(`Fixture build failed: ${built.output}`);
  const now = new Date().toISOString();
  const meta: ServerMeta = {
    slug,
    packageName: spec.packageName,
    displayName: spec.displayName,
    description: spec.description,
    brief: "Add tool test fixture",
    status: "ready",
    provider: "ollama-local",
    providerLabel: "Ollama local",
    model: "fake-builder",
    createdAt: now,
    lastBuildAt: now,
    durationMs: 1,
    tools: [TOOL_NAME],
    tests: null,
    testsRanAt: null,
    buildAttempts: 1,
    security: { findings: [], scannedFiles: 0 },
    spec,
    files: listProjectFiles(dir),
    secretName: API_KEY_NAME,
  };
  writeMeta(dir, meta);
  fixtureDirs.push(dir);
  return { dir, meta };
}

async function postAdd(slug: string, action: "" | "save", body: unknown = {}): Promise<{ status: number; body: AddToolState }> {
  const response = await fetch(`${base}/api/servers/${slug}/add-tool${action ? `/${action}` : ""}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as AddToolState };
}

function lastPrompt(): string {
  const request = modelRequests[modelRequests.length - 1];
  return (request?.messages ?? []).map((message) => message.content ?? "").join("\n");
}

beforeAll(async () => {
  modelServer = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer));
      const raw = Buffer.concat(chunks).toString("utf8");
      if (req.method === "GET" && url.pathname === "/api/tags") {
        writeJsonResponse(res, 200, { models: [{ name: "fake-builder", model: "fake-builder" }] });
        return;
      }
      if (req.method === "POST" && (url.pathname === "/v1/chat/completions" || url.pathname === "/chat/completions")) {
        try {
          modelRequests.push(JSON.parse(raw) as { messages?: Array<{ role?: string; content?: string }> });
        } catch {
          modelRequests.push({});
        }
        const reply = modelReplyQueue.length > 0 ? (modelReplyQueue.shift() as string) : modelReply;
        writeJsonResponse(res, 200, {
          id: "chatcmpl-add-stub",
          object: "chat.completion",
          model: "fake-builder",
          choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: reply } }],
        });
        return;
      }
      writeJsonResponse(res, 404, { error: { message: `No stub route for ${req.method} ${url.pathname}` } });
    })();
  });
  const modelPort = await listen(modelServer);
  const modelUrl = `http://127.0.0.1:${modelPort}`;

  for (const key of ["ANVIL_HOME", "ANVIL_UPDATE_FEED_URL", API_KEY_NAME]) previousEnv[key] = process.env[key];
  home = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-add-tool-"));
  process.env.ANVIL_HOME = home;
  process.env.ANVIL_UPDATE_FEED_URL = "http://127.0.0.1:9/unreachable";
  delete process.env[API_KEY_NAME];

  app = await startAnvilServer({ port: 0, host: "127.0.0.1" });
  base = `http://127.0.0.1:${app.port}`;
  const configured = await fetch(`${base}/api/config`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ provider: "ollama-local", baseUrl: modelUrl, model: "fake-builder" }),
  });
  expect(configured.status).toBe(200);
});

afterAll(async () => {
  await new Promise<void>((resolve) => app.server.close(() => resolve())).catch(() => undefined);
  await new Promise<void>((resolve) => modelServer.close(() => resolve()));
  for (const dir of fixtureDirs) {
    const link = path.join(dir, "node_modules");
    try {
      if (process.platform === "win32") fs.rmdirSync(link);
      else fs.unlinkSync(link);
    } catch {
      // The link may already be gone.
    }
  }
  fs.rmSync(home, { recursive: true, force: true });
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("Add a tool", () => {
  it("stages and calls a local tool, then saves with a patch bump and heal log", async () => {
    const { dir } = await buildFixture("add-local");
    const existingFile = path.join(dir, "src", "tools", `${TOOL_NAME}.ts`);
    const existingBytes = fs.readFileSync(existingFile);
    const beforeTree = snapshotTree(dir);
    const registryBefore = fs.readFileSync(path.join(dir, "src", "registry.ts"), "utf8");

    modelReply = fenced(LOCAL_TOOL);
    const added = await postAdd("add-local", "", { sentence: "count the words in a text" });
    expect(added.status, JSON.stringify(added.body)).toBe(200);
    expect(added.body.pending?.tool).toBe("count_words");
    expect(added.body.pending?.beforeVersion).toBe("1.0.0");
    expect(added.body.pending?.afterVersion).toBe("1.0.1");
    expect(added.body.pending?.needsKey).toBe(false);
    expect(added.body.pending?.callLine).toContain("ran once");
    expect(added.body.pending?.line).toContain("passed the build and the tool list");
    expect(snapshotTree(dir)).toEqual(beforeTree);
    expect(fs.existsSync(path.join(dir, ".anvil", "add-tool-stage"))).toBe(false);
    expect(fs.readFileSync(existingFile).equals(existingBytes)).toBe(true);

    const prompt = lastPrompt();
    expect(prompt).toContain("count the words in a text");
    expect(prompt).toContain("MANIFEST");
    expect(prompt).toContain("CURRENT TOOLS");
    expect(prompt).toContain("RUNTIME HELPERS");
    expect(prompt).toContain("FILE TREE");
    expect(prompt).toContain("src/tools/list_customers.ts");
    expect(prompt).toContain("outputSchema");

    const saved = await postAdd("add-local", "save", {});
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.pending).toBeNull();
    expect(saved.body.saved).toHaveLength(1);
    expect(saved.body.last?.ok).toBe(true);
    expect(saved.body.last?.line).toContain("1.0.0 -> 1.0.1");

    const newFile = path.join(dir, "src", "tools", "count_words.ts");
    expect(fs.readFileSync(newFile, "utf8")).toContain('name: "count_words"');
    const registryAfter = fs.readFileSync(path.join(dir, "src", "registry.ts"), "utf8");
    expect(registryAfter).toContain("count_words.js");
    expect(registryAfter).toContain(TOOL_NAME);
    expect((JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as { version: string }).version).toBe("1.0.1");
    expect((JSON.parse(fs.readFileSync(path.join(dir, "server.json"), "utf8")) as { version: string }).version).toBe("1.0.1");
    expect(fs.readFileSync(path.join(dir, "src", "server.ts"), "utf8")).toContain('SERVER_VERSION = "1.0.1"');

    const entry = saved.body.saved[0]!;
    const logPath = path.join(home, entry.logFile);
    const log = JSON.parse(fs.readFileSync(logPath, "utf8")) as {
      action: string;
      fromVersion: string;
      toVersion: string;
      files: Array<{ path: string; before: string; after: string; created?: boolean }>;
      test: { line: string };
    };
    expect(log.action).toBe("add-tool");
    expect(log.fromVersion).toBe("1.0.0");
    expect(log.toVersion).toBe("1.0.1");
    const created = log.files.find((change) => change.path === "src/tools/count_words.ts");
    expect(created?.created).toBe(true);
    expect(created?.before).toBe("");
    expect(created?.after).toBe(fs.readFileSync(newFile, "utf8"));
    const registryChange = log.files.find((change) => change.path === "src/registry.ts");
    expect(registryChange?.before).toBe(registryBefore);
    expect(registryChange?.after).toBe(registryAfter);
    const packageChange = log.files.find((change) => change.path === "package.json");
    expect(packageChange?.before).toContain('"version": "1.0.0"');
    expect(log.test.line).toContain("count_words");

    const { meta } = getServer("add-local");
    expect(meta.tools).toContain("count_words");
    expect(meta.newTools).toContain("count_words");
    const tools = await listMcpTools(dir);
    expect(tools.map((tool) => tool.name)).toEqual([TOOL_NAME, "count_words"]);
    const called = await fetch(`${base}/api/servers/add-local/inspect`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tool: "count_words", arguments: { text: "one two three" } }),
    });
    const outcome = (await called.json()) as InspectOutcome;
    expect(outcome.ok).toBe(true);
    expect(outcome.json).toMatchObject({ ok: true, data: { words: 3, characters: 13 } });
  });

  it("says in one plain line when the tool needs a key that is not saved, and still keeps the tool", async () => {
    delete process.env[API_KEY_NAME];
    const { dir } = await buildFixture("add-key");
    const beforeTree = snapshotTree(dir);
    modelReply = fenced(KEY_TOOL);
    const added = await postAdd("add-key", "", { sentence: "look up a city's current weather" });
    expect(added.status, JSON.stringify(added.body)).toBe(200);
    expect(added.body.pending?.tool).toBe("fetch_weather");
    expect(added.body.pending?.needsKey).toBe(true);
    expect(added.body.pending?.missingKey).toBe(API_KEY_NAME);
    expect(added.body.pending?.callLine).toContain(`needs the key ${API_KEY_NAME}`);
    expect(added.body.pending?.callLine).toContain("not saved");
    expect(added.body.pending?.callLine).toContain("still kept");
    expect(snapshotTree(dir)).toEqual(beforeTree);

    const saved = await postAdd("add-key", "save", {});
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.pending).toBeNull();
    expect(saved.body.last?.callLine).toContain("not saved");
    expect(fs.existsSync(path.join(dir, "src", "tools", "fetch_weather.ts"))).toBe(true);
    expect((JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as { version: string }).version).toBe("1.0.1");
    expect(fs.existsSync(path.join(home, saved.body.saved[0]!.logFile))).toBe(true);
  });

  it("keeps the old files byte for byte when the new tool does not compile or the reply is unusable", async () => {
    const { dir } = await buildFixture("add-bad");
    const beforeTree = snapshotTree(dir);
    modelReply = fenced(BROKEN_TOOL);
    const broken = await postAdd("add-bad", "", { sentence: "count words in a short text" });
    expect(broken.status).toBe(200);
    expect(broken.body.pending).toBeNull();
    expect(broken.body.last?.ok).toBe(false);
    expect(broken.body.last?.line).toContain("did not compile");
    expect(broken.body.last?.line).toContain("old files were kept");
    expect(snapshotTree(dir)).toEqual(beforeTree);
    expect(fs.existsSync(path.join(dir, ".anvil", "add-tool-stage"))).toBe(false);
    expect((JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as { version: string }).version).toBe("1.0.0");

    modelReply = "I could not write that tool.";
    const invalid = await postAdd("add-bad", "", { sentence: "count words in a short text" });
    expect(invalid.status).toBe(200);
    expect(invalid.body.pending).toBeNull();
    expect(invalid.body.last?.ok).toBe(false);
    expect(invalid.body.last?.line).toContain("did not return a usable new tool file");
    expect(invalid.body.last?.line).toContain("old files were kept");
    expect(snapshotTree(dir)).toEqual(beforeTree);

    modelReply = fenced(NO_OUTPUT_TOOL);
    const noSchema = await postAdd("add-bad", "", { sentence: "count words in a short text" });
    expect(noSchema.status).toBe(200);
    expect(noSchema.body.pending).toBeNull();
    expect(noSchema.body.last?.ok).toBe(false);
    expect(noSchema.body.last?.line).toContain("no strict zod output schema");
    expect(snapshotTree(dir)).toEqual(beforeTree);
  });

  it("keeps the old files byte for byte when the tool list or the first call fails", async () => {
    const { dir } = await buildFixture("add-fail");
    const beforeTree = snapshotTree(dir);

    modelReply = fenced(CRASH_TOOL);
    const listFail = await postAdd("add-fail", "", { sentence: "count words in a short text" });
    expect(listFail.status).toBe(200);
    expect(listFail.body.pending).toBeNull();
    expect(listFail.body.last?.ok).toBe(false);
    expect(listFail.body.last?.line).toContain("The tool list failed");
    expect(listFail.body.last?.line).toContain("old files were kept");
    expect(snapshotTree(dir)).toEqual(beforeTree);
    expect(fs.existsSync(path.join(dir, ".anvil", "add-tool-stage"))).toBe(false);

    modelReply = fenced(CALL_FAIL_TOOL);
    const callFail = await postAdd("add-fail", "", { sentence: "count words in a short text" });
    expect(callFail.status).toBe(200);
    expect(callFail.body.pending).toBeNull();
    expect(callFail.body.last?.ok).toBe(false);
    expect(callFail.body.last?.line).toContain("failed its first call");
    expect(callFail.body.last?.line).toContain("old files were kept");
    expect(snapshotTree(dir)).toEqual(beforeTree);
    expect(fs.existsSync(path.join(dir, ".anvil", "add-tool-stage"))).toBe(false);
  });

  it("accepts a prose-wrapped file for local-date-time and keeps old files until Save", async () => {
    const { dir } = await buildFixture("add-prose");
    const beforeTree = snapshotTree(dir);
    const requestsBefore = modelRequests.length;
    modelReply = proseWrapped(DATE_TOOL);
    const added = await postAdd("add-prose", "", { sentence: "date of holidays for the year" });
    expect(added.status, JSON.stringify(added.body)).toBe(200);
    expect(added.body.pending?.tool).toBe("local_date_time");
    expect(added.body.pending?.file).toBe("src/tools/local_date_time.ts");
    expect(added.body.pending?.needsKey).toBe(false);
    expect(added.body.pending?.callLine).toContain("ran once");
    expect(modelRequests.length - requestsBefore).toBe(1);
    expect(snapshotTree(dir)).toEqual(beforeTree);
    expect(fs.existsSync(path.join(dir, "src", "tools", "local_date_time.ts"))).toBe(false);

    const prompt = lastPrompt();
    expect(prompt).toContain("REPLY FORMAT (exact)");
    expect(prompt).toContain("```ts");
    expect(prompt).toContain("src/tools/<snake_case_name>.ts");
    expect(prompt).toContain("The first line of the file must be: import { z } from \"zod\";");
    expect(prompt).toContain("Do not send a patch, a diff, multiple files");

    const saved = await postAdd("add-prose", "save", {});
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.pending).toBeNull();
    expect(saved.body.last?.ok).toBe(true);
    const newFile = fs.readFileSync(path.join(dir, "src", "tools", "local_date_time.ts"), "utf8");
    expect(newFile).toContain('name: "local_date_time"');
    const tools = await listMcpTools(dir);
    expect(tools.map((tool) => tool.name)).toContain("local_date_time");
    expect(beforeTree["src/tools/local_date_time.ts"]).toBeUndefined();
  });

  it("retries parse failures as real model calls, quotes the failed reply, and keeps the old files", async () => {
    const { dir } = await buildFixture("add-retry");
    const beforeTree = snapshotTree(dir);
    const requestsBefore = modelRequests.length;
    modelReplyQueue.push("I could not write that tool yet.", proseWrapped(DATE_TOOL));
    const added = await postAdd("add-retry", "", { sentence: "date of holidays for the year" });
    expect(added.status, JSON.stringify(added.body)).toBe(200);
    expect(added.body.pending?.tool).toBe("local_date_time");
    expect(modelRequests.length - requestsBefore).toBe(2);
    expect(snapshotTree(dir)).toEqual(beforeTree);

    const retryRequest = modelRequests[requestsBefore + 1];
    const retryPrompt = (retryRequest?.messages ?? []).map((message) => message.content ?? "").join("\n");
    expect(retryRequest?.messages?.some((message) => message.role === "assistant" && message.content === "I could not write that tool yet.")).toBe(true);
    expect(retryPrompt).toContain("I could not write that tool yet.");
    expect(retryPrompt).toContain("PREVIOUS_REPLY");
    expect(retryPrompt).toContain("did not contain a complete tool file");
    expect(retryPrompt).toContain("REPLY FORMAT (exact)");
    expect(modelReplyQueue).toHaveLength(0);
  });

  it("retries up to three more model calls, then says plainly what the model sent back", async () => {
    const { dir } = await buildFixture("add-retry-fail");
    const beforeTree = snapshotTree(dir);
    const requestsBefore = modelRequests.length;
    modelReplyQueue.push("bad reply one", "bad reply two", "bad reply three", "final bad reply four");
    const failed = await postAdd("add-retry-fail", "", { sentence: "date of holidays for the year" });
    expect(failed.status, JSON.stringify(failed.body)).toBe(200);
    expect(failed.body.pending).toBeNull();
    expect(failed.body.last?.ok).toBe(false);
    expect(modelRequests.length - requestsBefore).toBe(1 + ADD_TOOL_MAX_RETRIES);
    expect(ADD_TOOL_MAX_RETRIES).toBe(3);
    const line = failed.body.last?.line ?? "";
    expect(line).toContain("did not return a usable new tool file");
    expect(line).toContain("after 3 retries");
    expect(line).toContain("The model sent back:");
    expect(line).toContain("final bad reply four");
    expect(line).toContain("old files were kept");
    expect(snapshotTree(dir)).toEqual(beforeTree);

    const retryPrompts = modelRequests.slice(requestsBefore + 1).map((request) => (request.messages ?? []).map((message) => message.content ?? "").join("\n"));
    expect(retryPrompts[0]).toContain("bad reply one");
    expect(retryPrompts[1]).toContain("bad reply two");
    expect(retryPrompts[2]).toContain("bad reply three");
    for (const prompt of retryPrompts) {
      expect(prompt).toContain("PREVIOUS_REPLY");
      expect(prompt).toContain("the reply did not contain a complete tool file");
    }
    expect(modelReplyQueue).toHaveLength(0);
  });
});

describe("Add a tool parser shapes", () => {
  const existing = new Set([TOOL_NAME]);

  it("accepts a fenced code block with prose around it", () => {
    const parsed = parseCandidate(proseWrapped(LOCAL_TOOL), existing);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value.name).toBe("count_words");
  });

  it("accepts an unfenced file with prose before and after, even when the first line is not an import", () => {
    const parsed = parseCandidate(`Sure, here is the new tool.\n\n${DATE_TOOL}\n\nThat is all; save it when ready.`, existing);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.name).toBe("local_date_time");
      expect(parsed.value.source).toContain('name: "local_date_time"');
      expect(parsed.value.source.startsWith("// Local date helper")).toBe(true);
    }
  });

  it("accepts a whole unified patch with the new tool and a registry change", () => {
    const parsed = parseCandidate(unifiedPatch("src/tools/local_date_time.ts", DATE_TOOL), existing);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value.name).toBe("local_date_time");
  });

  it("accepts a *** Begin Patch Add File block", () => {
    const parsed = parseCandidate(applyPatchText("src/tools/local_date_time.ts", DATE_TOOL), existing);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value.name).toBe("local_date_time");
  });

  it("still fails plainly when there is no tool file at all", () => {
    const parsed = parseCandidate("I could not write that tool.", existing);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.reason).toContain("complete tool file");
  });
});
