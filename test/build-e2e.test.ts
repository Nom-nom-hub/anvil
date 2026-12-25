import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { strFromU8, unzipSync } from "fflate";
import { buildManager, type BuildEvent } from "../src/server/build/pipeline.js";
import { runProjectTests } from "../src/server/build/verify.js";
import { callMcpTool, listMcpTools } from "../src/server/mcp.js";
import { getServer, listServers } from "../src/server/projects.js";
import { buildConnect, buildZip, npmPack, releaseChecks } from "../src/server/ship.js";
import { createScriptedBuilder, STRIPE_SPEC } from "./support/scripted-builder.js";

const BRIEF =
  "Connect to the Stripe API so an assistant can list customers, read invoices and create payment links. Read-only except payment links. Use our sandbox key and keep it in the OS keychain.";

let home: string;
let previousHome: string | undefined;
let api: Server;
let apiUrl: string;
const apiHits: string[] = [];
const SANDBOX_KEY = "sk_test_fake_anvil_key_123456";

beforeAll(async () => {
  previousHome = process.env.ANVIL_HOME;
  home = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-e2e-"));
  process.env.ANVIL_HOME = home;
  api = createServer((req, res) => {
    apiHits.push(`${req.method} ${req.url}`);
    const auth = req.headers.authorization ?? "";
    if (auth !== `Bearer ${SANDBOX_KEY}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: `Invalid API key provided: ${auth}` } }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "cus_1", email: "ada@example.com", name: "Ada", status: "active" }] }));
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  apiUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => api.close(() => resolve()));
  if (previousHome === undefined) delete process.env.ANVIL_HOME;
  else process.env.ANVIL_HOME = previousHome;
  fs.rmSync(home, { recursive: true, force: true });
});

function waitForDone(buildId: string): Promise<Extract<BuildEvent, { type: "done" }>> {
  return new Promise((resolve) => {
    const past = buildManager.history(buildId).find((event) => event.type === "done");
    if (past && past.type === "done") {
      resolve(past);
      return;
    }
    const unsubscribe = buildManager.subscribe(buildId, (event) => {
      if (event.type === "done") {
        unsubscribe();
        resolve(event);
      }
    });
  });
}

function logDump(buildId: string): string {
  const view = buildManager.get(buildId);
  return (view?.logs ?? []).map((entry) => entry.text).join("\n");
}

describe("end-to-end build with a scripted provider (real install, build, tests, MCP, export)", () => {
  it("builds stripe-ops, verifies it, inspects it over MCP and packages it", async () => {
    const provider = createScriptedBuilder();
    const { buildId } = buildManager.start({ brief: BRIEF }, { provider, model: "fake-builder", providerId: "ollama-local", label: "Ollama local" });
    const done = await waitForDone(buildId);
    const view = buildManager.get(buildId);

    expect(done.status, logDump(buildId)).toBe("ready");
    expect(done.slug).toBe("stripe-ops");
    expect(view?.steps.every((step) => step.status === "done")).toBe(true);
    expect(view?.metrics.tools).toBe(4);
    expect(view?.metrics.attempts).toBe(1);
    expect(view?.metrics.securityFindings).toBe(0);
    expect(view?.metrics.testsTotal).toBeGreaterThan(20);
    expect(view?.metrics.testsPassed).toBe(view?.metrics.testsTotal);

    // The log is built from real events: model writes, test counts, MCP tools/list.
    const logs = logDump(buildId);
    expect(logs).toContain("model wrote src/tools/list_customers.ts");
    expect(logs).toContain("contract 5/5");
    expect(logs).toContain("tools/list answered with 4 tools over MCP stdio");
    expect(provider.calls.some((call) => call.tools?.some((tool) => tool.name === "write_file"))).toBe(true);

    // The live feed holds the ordered activity: model calls and text, tool calls, file writes,
    // commands with exit codes and durations, and the final result.
    const feed = view?.activity ?? [];
    const seqs = feed.map((entry) => entry.seq);
    expect(seqs.length).toBeGreaterThan(10);
    expect([...seqs].sort((a, b) => a - b)).toEqual(seqs);
    expect(feed.some((entry) => entry.kind === "model" && entry.status === "ok" && entry.title.startsWith("Design the server spec"))).toBe(true);
    expect(feed.some((entry) => entry.kind === "model" && entry.text.includes("Here is the spec"))).toBe(true);
    expect(feed.some((entry) => entry.kind === "tool" && entry.title === "write_file" && entry.text.includes("src/tools/list_customers.ts"))).toBe(true);
    expect(feed.some((entry) => entry.kind === "write" && entry.text.startsWith("src/tools/list_customers.ts"))).toBe(true);
    expect(feed.some((entry) => entry.kind === "command" && entry.title === "Install dependencies" && entry.status === "ok" && (entry.durationMs ?? 0) > 0 && (entry.detail ?? "").includes("exit 0"))).toBe(true);
    expect(feed.some((entry) => entry.kind === "command" && entry.title === "TypeScript build" && entry.status === "ok")).toBe(true);
    expect(feed.some((entry) => entry.kind === "command" && entry.title === "Generated project tests" && entry.status === "ok" && (entry.detail ?? "").includes("exit 0"))).toBe(true);
    expect(feed.some((entry) => entry.kind === "tool" && entry.title === "MCP tools/list" && entry.status === "ok")).toBe(true);
    expect(feed.some((entry) => entry.kind === "attempt" && entry.title === "Verification attempt 1 of 3 passed")).toBe(true);
    // Every file write is its own feed line with its path; the old grouped Scaffold line is gone.
    const writeLines = feed.filter((entry) => entry.kind === "write");
    expect(feed.some((entry) => entry.title === "Scaffold" || entry.title === "Write docs")).toBe(false);
    for (const rel of ["package.json", "tsconfig.json", "Dockerfile", "src/server.ts", "src/http.ts", "test/contract.test.ts", "src/registry.ts", "src/tools/list_customers.ts", "README.md", "docs/tools.md", "server.json"]) {
      expect(writeLines.some((entry) => entry.text === rel || entry.text.startsWith(`${rel} `)), rel).toBe(true);
    }
    // Every activity entry has a real numeric duration; no blanks.
    expect(feed.every((entry) => typeof entry.durationMs === "number" && Number.isFinite(entry.durationMs) && entry.durationMs >= 0)).toBe(true);
    expect(feed.some((entry) => entry.status === "run")).toBe(false);

    const { dir, meta } = getServer("stripe-ops");
    for (const rel of [
      "src/server.ts",
      "src/http.ts",
      "src/auth.ts",
      "src/tools/list_customers.ts",
      "src/tools/get_invoice.ts",
      "src/tools/create_payment_link.ts",
      "src/tools/delete_customer.ts",
      "src/registry.ts",
      "test/contract.test.ts",
      "test/snapshot.test.ts",
      "test/errors.test.ts",
      "test/security.test.ts",
      "dist/server.js",
      "README.md",
      "SECURITY.md",
      "docs/tools.md",
      "Dockerfile",
      "server.json",
      "package.json",
      "package-lock.json",
    ]) {
      expect(fs.existsSync(path.join(dir, rel)), rel).toBe(true);
    }
    expect(meta.tests?.ok).toBe(true);
    expect(meta.tests?.suites.map((suite) => suite.key)).toEqual(["contract", "snapshot", "errors", "security"]);
    expect(meta.tests?.suites.find((suite) => suite.key === "contract")?.passed).toBe(5);
    expect(listServers().map((server) => server.slug)).toContain("stripe-ops");

    // Tools screen data: real tools/list from the built server over MCP stdio.
    const tools = await listMcpTools(dir);
    expect(tools.map((tool) => tool.name)).toEqual(STRIPE_SPEC.tools.map((tool) => tool.name));
    expect(tools[0]?.inputSchema.additionalProperties).toBe(false);
    const outputSchema = tools[0]?.outputSchema as {
      additionalProperties?: boolean;
      required?: string[];
      properties?: { items?: { items?: { additionalProperties?: boolean } } };
    } | null | undefined;
    expect(outputSchema?.additionalProperties).toBe(false);
    expect(outputSchema?.required).toEqual(expect.arrayContaining(["items", "count"]));
    expect(outputSchema?.properties?.items?.items?.additionalProperties).toBe(false);
    expect(fs.readFileSync(path.join(dir, "docs", "tools.md"), "utf8")).toContain("Output schema (JSON Schema, strict):");
    expect(tools[0]?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(tools[3]?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tools[3]?.inputSchema.required).toContain("confirm");

    // Inspector: a real tools/call over MCP that reaches the stub Stripe API through the generated HTTP client.
    const secretEnv = { STRIPE_API_KEY: SANDBOX_KEY, API_BASE_URL: apiUrl };
    const called = await callMcpTool(dir, "list_customers", { email: "ada@example.com", limit: 2 }, { env: secretEnv });
    expect(called.isError, called.text).toBe(false);
    expect(called.json).toMatchObject({ ok: true, data: { count: 1 } });
    expect(called.structuredContent).toMatchObject({ count: 1 });
    expect(called.structuredContent).toEqual((called.json as { ok: true; data: unknown }).data);
    expect(apiHits).toContain("GET /v1/list_customers?email=ada%40example.com&limit=2");

    // Without a secret the generated server returns its typed error, not a crash.
    const missing = await callMcpTool(dir, "get_invoice", { invoice_id: "in_2b91" });
    expect(missing.isError).toBe(true);
    expect(missing.json).toMatchObject({ ok: false, error: { code: "AUTH_MISSING" } });

    // Unknown keys are rejected before the handler runs.
    const invalid = await callMcpTool(dir, "list_customers", { email: "ada@example.com", unexpected_extra_key: true }, { env: secretEnv });
    expect(invalid.isError).toBe(true);

    // Wrong key: the stub echoes the Authorization header; the generated client redacts it.
    const wrong = await callMcpTool(dir, "list_customers", { limit: 1 }, { env: { STRIPE_API_KEY: "sk_test_wrong_key_abcdef123456", API_BASE_URL: apiUrl } });
    expect(wrong.isError).toBe(true);
    expect(wrong.text).toContain("UNAUTHORIZED");
    expect(wrong.text).not.toContain("sk_test_wrong_key_abcdef123456");

    // Package screen: every release check is computed from real state and passes.
    const report = await releaseChecks(meta, dir);
    expect(report.checks.filter((check) => !check.ok)).toEqual([]);
    expect(report.checks).toHaveLength(7);
    expect(report.tools).toHaveLength(4);

    // Connect snippets point at the real built entry point.
    const connect = buildConnect("stripe-ops", meta, dir);
    const claude = connect.claude as { mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }> };
    expect(claude.mcpServers["stripe-ops"]?.args[0]).toBe(path.join(dir, "dist", "server.js"));
    expect(fs.existsSync(claude.mcpServers["stripe-ops"]?.args[0] ?? "")).toBe(true);
    expect(claude.mcpServers["stripe-ops"]?.env.STRIPE_API_KEY).toContain("your Stripe key");
    expect((connect.vscode as { servers: Record<string, unknown> }).servers["stripe-ops"]).toEqual({ type: "http", url: "http://127.0.0.1:8787/mcp" });

    // Export: a real zip with sources, dist and lockfile, and no node_modules.
    const zip = buildZip("stripe-ops", dir);
    const entries = unzipSync(zip.data);
    const names = Object.keys(entries);
    expect(names).toContain("stripe-ops/dist/server.js");
    expect(names).toContain("stripe-ops/src/tools/list_customers.ts");
    expect(names).toContain("stripe-ops/package-lock.json");
    expect(names).toContain("stripe-ops/docs/tools.md");
    expect(names.some((name) => name.includes("node_modules") || name.includes("/.anvil/") || name.includes("test-results"))).toBe(false);
    expect(strFromU8(entries["stripe-ops/server.json"] ?? new Uint8Array())).toContain("io.github.anvil/stripe-ops");

    // A real npm tarball for the generated package.
    const packed = await npmPack("stripe-ops", dir);
    expect(packed.fileName).toMatch(/\.tgz$/);
    expect(fs.existsSync(path.join(dir, "export", packed.fileName))).toBe(true);

    // Run the generated test suite again from the Inspector path.
    const rerun = await runProjectTests(dir);
    expect(rerun.result.code).toBe(0);
    expect(rerun.tests?.ok).toBe(true);
    expect(rerun.tests?.passed).toBe(meta.tests?.passed);
  });

  it("feeds a real TypeScript error back to the model and passes on the second attempt", async () => {
    const provider = createScriptedBuilder({ brokenFirstWrite: true });
    const { buildId } = buildManager.start({ brief: BRIEF }, { provider, model: "fake-builder", providerId: "ollama-local", label: "Ollama local" });
    const done = await waitForDone(buildId);
    const view = buildManager.get(buildId);

    expect(done.status, logDump(buildId)).toBe("ready");
    expect(done.slug).toBe("stripe-ops-2");
    expect(view?.metrics.attempts).toBe(2);
    const logs = logDump(buildId);
    expect(logs).toContain("TypeScript build failed");
    expect(logs).toContain("sending the real error back to fake-builder");
    expect(logs).toContain("model rewrote src/tools/list_customers.ts");

    const feed = view?.activity ?? [];
    expect(feed.some((entry) => entry.kind === "attempt" && entry.title === "Verification attempt 1 of 3 failed")).toBe(true);
    expect(feed.some((entry) => entry.kind === "model" && entry.title.startsWith("Fix the build errors"))).toBe(true);
    expect(feed.some((entry) => entry.kind === "attempt" && entry.status === "ok" && entry.title === "Fix 1 of 2 done")).toBe(true);
    expect(feed.some((entry) => entry.title === "Verification attempt 2 of 3 passed")).toBe(true);

    const fixCall = provider.calls.find((call) => (call.messages[0]?.content ?? "").includes("failed verification"));
    expect(fixCall?.messages[1]?.content).toContain("Type 'string' is not assignable to type 'number'");
    expect(fixCall?.messages[1]?.content).toContain("src/tools/list_customers.ts(");
    expect(fixCall?.messages[1]?.content).toMatch(/src\/tools\/list_customers\.ts\(\d+,\d+\): error TS/);
    expect(fixCall?.tools?.map((tool) => tool.name)).toEqual(["write_file", "read_file"]);

    const { meta } = getServer("stripe-ops-2");
    expect(meta.status).toBe("ready");
    expect(meta.tests?.ok).toBe(true);
    expect(meta.buildAttempts).toBe(2);
  });

  it("stops when the same error repeats and never shows 3 identical failures", async () => {
    const provider = createScriptedBuilder({ alwaysBroken: true });
    const { buildId } = buildManager.start({ brief: BRIEF }, { provider, model: "fake-builder", providerId: "ollama-local", label: "Ollama local" });
    const done = await waitForDone(buildId);
    const view = buildManager.get(buildId);
    const { dir } = getServer(done.slug);

    expect(done.status).toBe("failed");
    expect(view?.metrics.attempts).toBe(2);
    const logs = logDump(buildId);
    expect(logs).toContain("the same error happened again on attempt 2; stopping now");

    const feed = view?.activity ?? [];
    for (const attempt of [1, 2]) {
      expect(feed.some((entry) => entry.kind === "attempt" && entry.title === `Verification attempt ${attempt} of 3 failed`)).toBe(true);
    }
    expect(feed.filter((entry) => entry.kind === "attempt" && entry.status === "fail" && entry.title.startsWith("Verification attempt"))).toHaveLength(2);
    const finalError = feed.find((entry) => entry.kind === "error");
    expect(finalError?.title).toContain("same error happened again");
    expect(finalError?.text).toContain(dir);
    expect(finalError?.detail ?? "").toContain("error TS");
    expect(feed.at(-1)?.title).toContain("same error happened again");
    expect(view?.error).toContain(dir);
  });

  it("saves a drifted tool file under the exact registry name without spending a retry", async () => {
    const provider = createScriptedBuilder({ misnamedToolFiles: true });
    const { buildId } = buildManager.start({ brief: BRIEF }, { provider, model: "fake-builder", providerId: "ollama-local", label: "Ollama local" });
    const done = await waitForDone(buildId);
    const view = buildManager.get(buildId);

    expect(done.status, logDump(buildId)).toBe("ready");
    expect(view?.metrics.attempts).toBe(1);
    const { dir } = getServer(done.slug);
    expect(fs.existsSync(path.join(dir, "src", "tools", "list_customers.ts"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "src", "tools", "list-customers.ts"))).toBe(false);
    expect(fs.readdirSync(path.join(dir, "src", "tools")).sort()).toEqual([
      "create_payment_link.ts",
      "delete_customer.ts",
      "get_invoice.ts",
      "list_customers.ts",
    ]);
    const feed = view?.activity ?? [];
    expect(feed.some((entry) => entry.title === "Exact tool path" && entry.text.includes("src/tools/list_customers.ts"))).toBe(true);
    expect(feed.some((entry) => entry.kind === "write" && entry.text.startsWith("src/tools/list_customers.ts"))).toBe(true);
  });

  it("writes a valid tool file from the spec when the model never writes one", async () => {
    const provider = createScriptedBuilder({ missingToolFiles: true });
    const { buildId } = buildManager.start({ brief: BRIEF }, { provider, model: "fake-builder", providerId: "ollama-local", label: "Ollama local" });
    const done = await waitForDone(buildId);
    const view = buildManager.get(buildId);

    expect(done.status, logDump(buildId)).toBe("ready");
    expect(view?.metrics.attempts).toBe(1);
    const { dir } = getServer(done.slug);
    for (const tool of STRIPE_SPEC.tools) {
      expect(fs.existsSync(path.join(dir, "src", "tools", `${tool.name}.ts`)), tool.name).toBe(true);
    }
    const feed = view?.activity ?? [];
    expect(feed.filter((entry) => entry.title === "Repair tool file")).toHaveLength(4);
    expect(logDump(buildId)).toContain("wrote src/tools/list_customers.ts from the tool spec");
    expect(await listMcpTools(dir)).toHaveLength(4);
  });

  it("catches a server startup crash in the build, shows its stderr and exit code, and recovers on the fix", async () => {
    const provider = createScriptedBuilder({ startupCrashFirst: true });
    const { buildId } = buildManager.start({ brief: BRIEF }, { provider, model: "fake-builder", providerId: "ollama-local", label: "Ollama local" });
    const done = await waitForDone(buildId);
    const view = buildManager.get(buildId);

    expect(done.status, logDump(buildId)).toBe("ready");
    expect(view?.metrics.attempts).toBe(2);
    const feed = view?.activity ?? [];
    const failedCheck = feed.find((entry) => entry.title === "Server startup check" && entry.status === "fail");
    expect(failedCheck).toBeDefined();
    expect(failedCheck?.text).toContain("startup crash test");
    expect(failedCheck?.text).toContain("exit code 1");
    expect(failedCheck?.text).not.toContain("Connection closed");
    expect(feed.some((entry) => entry.title === "Server startup check" && entry.status === "ok")).toBe(true);
    const logs = logDump(buildId);
    expect(logs).toContain("server startup check failed");
    expect(logs).toContain("server started and tools/list answered with 4 tools");
    const fixCall = provider.calls.find((call) => (call.messages[0]?.content ?? "").includes("failed verification"));
    expect(fixCall?.messages[1]?.content).toContain("startup crash test");
    expect(fixCall?.messages[1]?.content).toContain("exit code 1");
  });

  it("stops on a repeated missing-import error and names the missing file and project folder plainly", async () => {
    const provider = createScriptedBuilder({ alwaysBrokenImport: true });
    const { buildId } = buildManager.start({ brief: BRIEF }, { provider, model: "fake-builder", providerId: "ollama-local", label: "Ollama local" });
    const done = await waitForDone(buildId);
    const view = buildManager.get(buildId);
    const { dir } = getServer(done.slug);

    expect(done.status).toBe("failed");
    expect(view?.metrics.attempts).toBe(2);
    const feed = view?.activity ?? [];
    const finalError = feed.at(-1);
    expect(finalError?.kind).toBe("error");
    expect(finalError?.title).toContain("src/missing.ts");
    expect(finalError?.text).toContain("src/missing.ts");
    expect(finalError?.text).toContain(dir);
    expect(finalError?.text).toContain("same error happened again");
    expect(view?.error).toContain("src/missing.ts");
    expect(view?.error).toContain(dir);
    expect(logDump(buildId)).toContain("stopping now");
  });

  it("repairs direct helper misuse without a model call and fixes indirect helper misuse before attempt 1 after reading src/local.ts", async () => {
    const provider = createScriptedBuilder({ helperMisuseFirstWrite: true });
    const { buildId } = buildManager.start({ brief: BRIEF }, { provider, model: "fake-builder", providerId: "ollama-local", label: "Ollama local" });
    const done = await waitForDone(buildId);
    const view = buildManager.get(buildId);

    expect(done.status, logDump(buildId)).toBe("ready");
    expect(view?.metrics.attempts).toBe(1);
    const { dir } = getServer(done.slug);
    const fixedDirect = fs.readFileSync(path.join(dir, "src", "tools", "list_customers.ts"), "utf8");
    const fixedIndirect = fs.readFileSync(path.join(dir, "src", "tools", "get_invoice.ts"), "utf8");
    expect(fixedDirect).toContain("packageFile.content.length");
    expect(fixedDirect).not.toContain("packageFile.length");
    expect(fixedIndirect).toContain("packageFile.content.length");
    expect(fixedIndirect).not.toContain("packageText(packageFile)");

    const logs = logDump(buildId);
    expect(logs).toContain("repaired helper misuse in src/tools/list_customers.ts");
    expect(logs).toContain("tool set compile check failed before verification");
    expect(logs).toContain("tool set compile check passed after the fix");
    expect(logs).not.toContain("TypeScript build failed");

    const feed = view?.activity ?? [];
    expect(feed.some((entry) => entry.kind === "write" && entry.title === "Repair helper usage" && entry.text.includes("src/tools/list_customers.ts"))).toBe(true);
    expect(
      feed.some(
        (entry) =>
          entry.title === "Tool set compile check failed" &&
          entry.status === "fail" &&
          entry.text.includes("src/tools/get_invoice.ts") &&
          entry.text.includes("TS2345"),
      ),
    ).toBe(true);
    expect(feed.some((entry) => entry.title === "Verification attempt 1 of 3 passed")).toBe(true);
    expect(feed.some((entry) => entry.title.startsWith("Verification attempt 1 of 3 failed"))).toBe(false);

    const fixCalls = provider.calls.filter((call) => (call.messages[0]?.content ?? "").includes("failed verification"));
    expect(fixCalls).toHaveLength(2);
    expect(fixCalls[0]?.tools?.map((tool) => tool.name)).toEqual(["write_file", "read_file"]);
    expect(fixCalls[1]?.tools?.map((tool) => tool.name)).toEqual(["write_file"]);
    const readResult = fixCalls[1]?.messages.find((message) => message.role === "tool" && message.name === "read_file");
    expect(readResult && readResult.role === "tool" ? readResult.content : "").toContain("export function readLocalFile");
    const retryPrompt = fixCalls[1]?.messages.filter((message) => message.role === "user").at(-1);
    const retryText = retryPrompt && retryPrompt.role === "user" ? retryPrompt.content : "";
    expect(retryText).toContain("Your last reply did not change any file");
    expect(retryText).toContain("TS2345");
    expect(retryText).toContain("get_invoice.ts");
  });

  it("retries an empty fix once with the exact error and file contents, then stops without rerunning verification", async () => {
    const provider = createScriptedBuilder({ brokenFirstWrite: true, emptyFix: true });
    const { buildId } = buildManager.start({ brief: BRIEF }, { provider, model: "fake-builder", providerId: "ollama-local", label: "Ollama local" });
    const done = await waitForDone(buildId);
    const view = buildManager.get(buildId);
    const { dir } = getServer(done.slug);

    expect(done.status).toBe("failed");
    expect(view?.metrics.attempts).toBe(1);
    const fixCalls = provider.calls.filter((call) => (call.messages[0]?.content ?? "").includes("failed verification"));
    expect(fixCalls).toHaveLength(2);
    const second = fixCalls[1]!;
    const retryPrompt = second.messages.filter((message) => message.role === "user").at(-1);
    const retryText = retryPrompt && retryPrompt.role === "user" ? retryPrompt.content : "";
    expect(retryText).toContain("Your last reply did not change any file");
    expect(retryText).toContain("Type 'string' is not assignable to type 'number'");
    expect(retryText).toContain("src/tools/list_customers.ts");
    expect(second.messages.some((message) => message.role === "user" && message.content.includes("CURRENT FILES"))).toBe(true);

    const feed = view?.activity ?? [];
    expect(feed.filter((entry) => entry.kind === "attempt" && entry.status === "fail" && entry.title.startsWith("Verification attempt"))).toHaveLength(1);
    expect(feed.some((entry) => entry.title.startsWith("Verification attempt 2"))).toBe(false);
    const finalError = feed.find((entry) => entry.kind === "error");
    expect(finalError?.title).toBe("Build stopped: the model did not change any file");
    expect(finalError?.text).toContain("did not change any file");
    expect(finalError?.text).toContain(dir);
    expect(view?.error).toContain("did not change any file");

    const logs = logDump(buildId);
    expect(logs).toContain("the model did not change any file after the retry; stopping now");
    expect(logs).not.toContain("Running verification again as-is");
    expect(logs).not.toContain("the same error happened again on attempt 2");
  });
});
