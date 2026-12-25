import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { ToolError } from "../src/errors.js";
import { createContext } from "../src/http.js";
import { tools } from "../src/registry.js";
import { executeTool } from "../src/tool.js";
import { createMockContext } from "./helpers.js";

interface StubState {
  hits: Record<string, number>;
}

let stub: Server;
let baseUrl: string;
const state: StubState = { hits: {} };

beforeAll(async () => {
  stub = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0] ?? "/";
    state.hits[path] = (state.hits[path] ?? 0) + 1;
    const hits = state.hits[path] ?? 0;
    const json = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(body));
    };
    if (path === "/retry-then-ok") {
      if (hits < 3) return json(503, { error: { message: "try again" } });
      return json(200, { ok: true, attempt: hits });
    }
    if (path === "/always-503" || path === "/post-503") return json(503, { error: { message: "down" } });
    if (path === "/rate-limited") {
      if (hits < 2) return json(429, { error: { message: "slow down" } }, { "retry-after": "0" });
      return json(200, { ok: true });
    }
    if (path === "/rate-limited-always") return json(429, { error: { message: "slow down" } }, { "retry-after": "0" });
    if (path === "/slow") {
      setTimeout(() => json(200, { ok: true }), 400);
      return;
    }
    if (path === "/not-found") return json(404, { error: { message: "No such customer: cus_missing" } });
    if (path === "/echo-auth") return json(401, { error: { message: `Invalid API key provided: ${req.headers.authorization ?? "none"}` } });
    if (path === "/ok") return json(200, { ok: true, authorization: req.headers.authorization ?? null });
    return json(404, { error: { message: "unknown stub path" } });
  });
  await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
});

beforeEach(() => {
  state.hits = {};
});

afterAll(async () => {
  await new Promise<void>((resolve) => stub.close(() => resolve()));
});

function fastContext(overrides: { retries?: number; timeoutMs?: number } = {}) {
  return createContext({ baseUrl, retryBaseDelayMs: 2, retries: overrides.retries ?? 2, timeoutMs: overrides.timeoutMs ?? 1500 });
}

async function expectToolError(promise: Promise<unknown>): Promise<ToolError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ToolError);
    return error as ToolError;
  }
  throw new Error("Expected the request to fail, but it succeeded.");
}

describe("errors", () => {
  it("retries GET requests on 5xx and then succeeds", async () => {
    const data = await fastContext().request<{ ok: boolean; attempt: number }>({ path: "/retry-then-ok" });
    expect(data.ok).toBe(true);
    expect(state.hits["/retry-then-ok"]).toBe(3);
  });

  it("does not retry a non-idempotent POST request", async () => {
    const error = await expectToolError(fastContext().request({ method: "POST", path: "/post-503", body: { amount: 100 } }));
    expect(error.code).toBe("UPSTREAM_ERROR");
    expect(state.hits["/post-503"]).toBe(1);
  });

  it("retries a POST request only when it is marked idempotent", async () => {
    const error = await expectToolError(fastContext().request({ method: "POST", path: "/post-503", body: {}, idempotent: true }));
    expect(error.code).toBe("UPSTREAM_ERROR");
    expect(state.hits["/post-503"]).toBe(3);
  });

  it("honours Retry-After on 429 responses and recovers", async () => {
    const data = await fastContext({ retries: 1 }).request<{ ok: boolean }>({ path: "/rate-limited" });
    expect(data.ok).toBe(true);
    expect(state.hits["/rate-limited"]).toBe(2);
  });

  it("turns repeated 429 responses into RATE_LIMITED", async () => {
    const error = await expectToolError(fastContext({ retries: 1 }).request({ path: "/rate-limited-always" }));
    expect(error.code).toBe("RATE_LIMITED");
    expect(error.status).toBe(429);
    expect(state.hits["/rate-limited-always"]).toBe(2);
  });

  it("maps 404 responses to NOT_FOUND and keeps the upstream message", async () => {
    const error = await expectToolError(fastContext({ retries: 0 }).request({ path: "/not-found" }));
    expect(error.code).toBe("NOT_FOUND");
    expect(error.message).toContain("cus_missing");
  });

  it("maps slow responses to TIMEOUT", async () => {
    const error = await expectToolError(fastContext({ retries: 0, timeoutMs: 40 }).request({ path: "/slow" }));
    expect(error.code).toBe("TIMEOUT");
  });

  it("never echoes a secret in an error message", async () => {
    const secretName = "ANVIL_ERRORS_TEST_KEY";
    const secretValue = "anvil-plain-secret-value-42";
    process.env[secretName] = secretValue;
    try {
      const error = await expectToolError(fastContext({ retries: 0 }).request({ path: "/echo-auth", secret: secretName }));
      expect(error.code).toBe("UNAUTHORIZED");
      expect(error.message).not.toContain(secretValue);
      expect(error.message).toContain("[REDACTED]");
    } finally {
      delete process.env[secretName];
    }
  });

  it("returns AUTH_MISSING when a required secret is not configured", async () => {
    const error = await expectToolError(fastContext({ retries: 0 }).request({ path: "/ok", secret: "ANVIL_ERRORS_TEST_MISSING_KEY" }));
    expect(error.code).toBe("AUTH_MISSING");
    expect(error.message).toContain("ANVIL_ERRORS_TEST_MISSING_KEY");
  });

  it("returns a typed INVALID_INPUT error for arguments that do not match the schema", async () => {
    const tool = tools[0];
    if (!tool) throw new Error("No tools registered.");
    const result = await executeTool(tool, { __unexpected_extra_key__: true }, createMockContext());
    expect(result.isError).toBe(true);
    const body = JSON.parse(result.content[0]?.text ?? "{}") as { ok: boolean; error: { code: string } };
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe("INVALID_INPUT");
  });

  it("passes typed handler errors through unchanged", async () => {
    const tool = tools.find((item) => /\bctx\.request\b/.test(item.handler.toString()));
    if (!tool) return;
    const ctx = createMockContext({ respond: () => new ToolError("RATE_LIMITED", "Too many requests from the stub.") });
    const result = await executeTool(tool, tool.exampleInput, ctx);
    expect(result.isError).toBe(true);
    const body = JSON.parse(result.content[0]?.text ?? "{}") as { ok: boolean; error: { code: string; message: string } };
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe("RATE_LIMITED");
    expect(body.error.message).toContain("Too many requests");
  });

  it("scrubs secrets from handler error messages", async () => {
    const tool = tools.find((item) => /\bctx\.request\b/.test(item.handler.toString()));
    if (!tool) return;
    const secretValue = "anvil-plain-secret-value-77";
    const ctx = createMockContext({
      knownSecrets: [secretValue],
      respond: () => new ToolError("UPSTREAM_ERROR", `Upstream echoed ${secretValue}`),
    });
    const result = await executeTool(tool, tool.exampleInput, ctx);
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text ?? "").not.toContain(secretValue);
  });
});
