import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scaffoldProject, writeRegistry } from "../src/server/build/scaffold.js";
import { scanProject } from "../src/server/build/security.js";
import { extractJsonObject, normalizeSpec, slugify, type ServerSpec } from "../src/server/build/spec.js";
import { STRIPE_SPEC, toolSource } from "./support/scripted-builder.js";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-unit-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function writeTools(dir: string, spec: ServerSpec): void {
  fs.mkdirSync(path.join(dir, "src", "tools"), { recursive: true });
  for (const tool of spec.tools) fs.writeFileSync(path.join(dir, "src", "tools", `${tool.name}.ts`), toolSource(spec, tool), "utf8");
  writeRegistry(dir, spec);
}

describe("spec parsing and normalization", () => {
  it("extracts a JSON object from fenced or surrounded model output", () => {
    expect(extractJsonObject('Here you go:\n```json\n{"a":1,"nested":{"b":"x } y"}}\n```\nDone.')).toEqual({ a: 1, nested: { b: "x } y" } });
    expect(extractJsonObject('{"slug":"x"} trailing text')).toEqual({ slug: "x" });
    expect(extractJsonObject("no json here")).toBeUndefined();
  });

  it("sanitizes slugs and tool names", () => {
    expect(slugify("Stripe Ops!!")).toBe("stripe-ops");
    expect(slugify("---")).toBe("mcp-server");
  });

  it("adds a required confirm flag to destructive tools and bounds timeouts and retries", () => {
    const spec = normalizeSpec({
      slug: "Stripe Ops",
      description: "Stripe tools.",
      api: { name: "Stripe", baseUrl: "https://api.stripe.com/" },
      auth: { secretName: "stripe_api_key", header: "Authorization", scheme: "Bearer" },
      tools: [
        { name: "List Customers", title: "", description: "List customers with filters and limits so the assistant can find who to bill. Returns a trimmed list.", kind: "read", timeoutMs: 999_999, retries: 99, inputs: [] },
        { name: "Delete Customer!", description: "Delete a customer from Stripe. Use only when the user asks to remove a customer and confirms the action.", kind: "destructive", timeoutMs: 10, retries: -3, inputs: [{ name: "customer_id", type: "string", required: true }] },
        { name: "list_customers", description: "Duplicate name tool description that is long enough to pass the minimum description length rule.", kind: "write", inputs: [] },
      ],
    });
    expect(spec.slug).toBe("stripe-ops");
    expect(spec.packageName).toBe("@anvil/stripe-ops");
    expect(spec.api.baseUrl).toBe("https://api.stripe.com");
    expect(spec.auth).toEqual({ secretName: "STRIPE_API_KEY", header: "authorization", scheme: "Bearer" });
    expect(spec.tools.map((tool) => tool.name)).toEqual(["list_customers", "delete_customer", "list_customers_2"]);
    expect(spec.tools[0]?.timeoutMs).toBe(60_000);
    expect(spec.tools[0]?.retries).toBe(5);
    expect(spec.tools[1]?.timeoutMs).toBe(1_000);
    expect(spec.tools[1]?.retries).toBe(0);
    expect(spec.tools[1]?.inputs.map((input) => input.name)).toContain("confirm");
  });

  it("rejects a non-http base URL", () => {
    expect(() =>
      normalizeSpec({
        description: "x",
        api: { name: "Bad", baseUrl: "file:///etc/passwd" },
        tools: [{ name: "one_tool", description: "A tool with a long enough description to pass the minimum length check in the schema.", kind: "read", inputs: [] }],
      }),
    ).toThrow(/baseUrl/);
  });
});

describe("scaffolder", () => {
  it("writes every infrastructure file with no template placeholders left", () => {
    const dir = tempDir();
    const result = scaffoldProject(dir, STRIPE_SPEC);
    expect(result.files.length).toBeGreaterThanOrEqual(20);
    for (const rel of result.files) {
      const content = fs.readFileSync(path.join(dir, rel), "utf8");
      expect(content, rel).not.toMatch(/__[A-Z][A-Z_]+__/);
    }
    const httpSource = fs.readFileSync(path.join(dir, "src", "http.ts"), "utf8");
    expect(httpSource).toContain('headers["authorization"] = `Bearer ${secretValue}`;');
    const packageJson = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as { name: string; dependencies: Record<string, string> };
    expect(packageJson.name).toBe("@anvil/stripe-ops");
    expect(packageJson.dependencies["@modelcontextprotocol/sdk"]).toBeTruthy();
    expect(packageJson.dependencies["@napi-rs/keyring"]).toBeTruthy();
  });

  it("uses a raw auth header when the spec asks for it", () => {
    const dir = tempDir();
    const spec: ServerSpec = { ...STRIPE_SPEC, auth: { secretName: "LINEAR_API_KEY", header: "authorization", scheme: "raw" } };
    scaffoldProject(dir, spec);
    expect(fs.readFileSync(path.join(dir, "src", "http.ts"), "utf8")).toContain('headers["authorization"] = secretValue;');
    expect(fs.readFileSync(path.join(dir, "test", "security.test.ts"), "utf8")).toContain('expect(seen?.headers.get("authorization")).toBe(secretValue);');
  });
});

describe("security scan", () => {
  it("passes a clean generated project", () => {
    const dir = tempDir();
    scaffoldProject(dir, STRIPE_SPEC);
    writeTools(dir, STRIPE_SPEC);
    const report = scanProject(dir, STRIPE_SPEC);
    expect(report.findings).toEqual([]);
    expect(report.scannedFiles).toBeGreaterThan(15);
  });

  it("finds a planted secret and forbidden APIs in tool files", () => {
    const dir = tempDir();
    scaffoldProject(dir, STRIPE_SPEC);
    writeTools(dir, STRIPE_SPEC);
    const toolFile = path.join(dir, "src", "tools", "list_customers.ts");
    fs.writeFileSync(
      toolFile,
      `import { z } from "zod";
import { defineTool } from "../tool.js";
const key = "sk_live_TESTONLY";
export default defineTool({
  name: "list_customers",
  async handler(args, ctx) { const r = await fetch("https://api.stripe.com/v1/customers", { headers: { authorization: process.env.STRIPE_API_KEY } }); return r; },
});`,
      "utf8",
    );
    fs.rmSync(path.join(dir, "src", "tools", "get_invoice.ts"));
    const report = scanProject(dir, STRIPE_SPEC);
    const messages = report.findings.map((finding) => finding.message).join("\n");
    expect(messages).toContain("Stripe-style secret key");
    expect(messages).toContain("calls fetch directly");
    expect(messages).toContain("reads process.env");
    expect(messages).toContain("strict zod object schema");
    expect(messages).toContain("no implementation file");
  });
});
