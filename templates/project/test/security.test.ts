import { describe, expect, it } from "vitest";
import { ToolError } from "../src/errors.js";
import { createContext } from "../src/http.js";
import { redactString } from "../src/redact.js";
import { tools } from "../src/registry.js";
import { executeTool } from "../src/tool.js";
import { createMockContext } from "./helpers.js";

function errorCodeOf(action: () => unknown): string | undefined {
  try {
    action();
  } catch (error) {
    if (error instanceof ToolError) return error.code;
    throw error;
  }
  return undefined;
}

describe("security", () => {
  it("blocks absolute URLs and scheme tricks in tool paths", async () => {
    const ctx = createContext({ baseUrl: "https://api.example.test" });
    for (const path of ["https://evil.example/steal", "//evil.example/steal", "http://evil.example", "\\\\evil.example\\share"]) {
      await expect(ctx.request({ path })).rejects.toMatchObject({ code: "BLOCKED_URL" });
    }
  });

  it("blocks path traversal and encoded traversal segments", async () => {
    const ctx = createContext({ baseUrl: "https://api.example.test" });
    for (const path of ["/v1/customers/../../admin", "/v1/%2e%2e/admin", "/v1/%2fadmin", "/v1/./customers"]) {
      await expect(ctx.request({ path })).rejects.toMatchObject({ code: "BLOCKED_URL" });
    }
  });

  it("rejects unsafe base URLs (SSRF guard)", () => {
    for (const baseUrl of ["http://169.254.169.254/latest", "http://example.com", "file:///etc/passwd", "ftp://example.com"]) {
      expect(errorCodeOf(() => createContext({ baseUrl }))).toBe("BLOCKED_URL");
    }
    expect(errorCodeOf(() => createContext({ baseUrl: "http://user:pass@example.com" }))).toBe("CONFIG_ERROR");
    expect(errorCodeOf(() => createContext({ baseUrl: "http://127.0.0.1:8080" }))).toBeUndefined();
    expect(errorCodeOf(() => createContext({ baseUrl: "https://api.example.test" }))).toBeUndefined();
  });

  it("encodes query values so they cannot change the request target", async () => {
    let seen: URL | undefined;
    const ctx = createContext({
      baseUrl: "https://api.example.test",
      fetchImpl: async (input) => {
        seen = new URL(String(input));
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
      },
    });
    await ctx.request({ path: "/v1/search", query: { q: "x&admin=true#frag", limit: 5 } });
    expect(seen?.host).toBe("api.example.test");
    expect(seen?.pathname).toBe("/v1/search");
    expect(seen?.searchParams.get("q")).toBe("x&admin=true#frag");
    expect(seen?.search).toBe("?q=x%26admin%3Dtrue%23frag&limit=5");
  });

  it("redacts known secrets and common token shapes from strings", () => {
    const output = redactString(
      "key=sk_live_TESTONLY Authorization: Bearer abcdef1234567890 and my-secret-value",
      ["my-secret-value"],
    );
    expect(output).not.toContain("sk_live_");
    expect(output).not.toContain("abcdef1234567890");
    expect(output).not.toContain("my-secret-value");
    expect(output).toContain("[REDACTED]");
  });

  it("scrubs secrets and tokens from tool output", async () => {
    const fakeKey = "sk_live_TESTONLY";
    for (const tool of tools) {
      const ctx = createMockContext({
        knownSecrets: [fakeKey],
        respond: () => ({ id: "cus_1", note: `debug ${fakeKey}`, nested: { header: "Bearer abcdef1234567890" } }),
      });
      const result = await executeTool(tool, tool.exampleInput, ctx);
      const text = result.content[0]?.text ?? "";
      const structured = JSON.stringify(result.structuredContent ?? {});
      expect(text).not.toContain(fakeKey);
      expect(text).not.toContain("abcdef1234567890");
      expect(structured).not.toContain(fakeKey);
      expect(structured).not.toContain("abcdef1234567890");
    }
  });

  it("sends credentials only in the configured auth header, never in the URL", async () => {
    const secretName = "ANVIL_SECURITY_TEST_KEY";
    const secretValue = "test-secret-123456789";
    process.env[secretName] = secretValue;
    try {
      let seen: { url: string; headers: Headers } | undefined;
      const ctx = createContext({
        baseUrl: "https://api.example.test",
        fetchImpl: async (input, init) => {
          seen = { url: String(input), headers: new Headers(init?.headers) };
          return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
        },
      });
      await ctx.request({ path: "/v1/items", secret: secretName });
      expect(seen?.url).not.toContain(secretValue);
      __EXPECTED_AUTH_CHECK__
      for (const [name, value] of seen?.headers ?? []) {
        if (name !== "__AUTH_HEADER_NAME__") expect(value).not.toContain(secretValue);
      }
    } finally {
      delete process.env[secretName];
    }
  });

  it("keeps every tool file free of direct network, environment and shell access", async () => {
    const { readdir, readFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const dir = join(process.cwd(), "src", "tools");
    const files = (await readdir(dir)).filter((file) => file.endsWith(".ts"));
    expect(files.length).toBe(tools.length);
    for (const file of files) {
      const source = await readFile(join(dir, file), "utf8");
      expect(source, file).not.toMatch(/\bfetch\s*\(/);
      expect(source, file).not.toMatch(/process\.env/);
      expect(source, file).not.toMatch(/child_process|execSync|eval\s*\(|new Function/);
      expect(source, file).not.toMatch(/from\s+["']node:/);
    }
  });
});
