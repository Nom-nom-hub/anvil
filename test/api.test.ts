import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startAnvilServer, type StartedServer } from "../src/server/index.js";
import { BRIEF_TOO_LARGE_MESSAGE, MAX_BRIEF_BODY_BYTES, MAX_BRIEF_BYTES } from "../src/server/routes.js";
import { BRIEF_LIMIT_BYTES } from "../web/src/brief.js";
import { startStubLlm, type StubLlm } from "./support/stub-llm.js";

const CLOUD_KEY = "api-test-cloud-key-123456";
const WRONG_KEY = "api-test-wrong-key-654321";

let stub: StubLlm;
let app: StartedServer;
let home: string;
let base: string;
const previous: Record<string, string | undefined> = {};

async function getJson<T = Record<string, unknown>>(url: string): Promise<{ status: number; body: T }> {
  const response = await fetch(`${base}${url}`);
  return { status: response.status, body: (await response.json()) as T };
}

async function postJson<T = Record<string, unknown>>(url: string, payload: unknown): Promise<{ status: number; body: T }> {
  const response = await fetch(`${base}${url}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
  return { status: response.status, body: (await response.json()) as T };
}

async function readSseUntilDone(url: string, timeoutMs = 8000): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let text = "";
  try {
    const response = await fetch(`${base}${url}`, { signal: controller.signal });
    const reader = response.body?.getReader();
    if (!reader) return text;
    const decoder = new TextDecoder();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
      if (text.includes('"type":"done"')) {
        controller.abort();
        break;
      }
    }
  } catch {
    // Expected: we abort the stream once the done event arrived.
  } finally {
    clearTimeout(timer);
  }
  return text;
}

beforeAll(async () => {
  stub = await startStubLlm({ cloudKey: CLOUD_KEY });
  home = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-api-"));
  for (const key of ["ANVIL_HOME", "ANVIL_SECRET_NAMESPACE"]) previous[key] = process.env[key];
  process.env.ANVIL_HOME = home;
  process.env.ANVIL_SECRET_NAMESPACE = `anvil-api-test-${process.pid}`;
  app = await startAnvilServer({ port: 0, host: "127.0.0.1" });
  base = `http://127.0.0.1:${app.port}`;
});

afterAll(async () => {
  try {
    await fetch(`${base}/api/config/ollama-cloud/key`, { method: "DELETE" });
  } catch {
    // Server may already be closing.
  }
  await new Promise<void>((resolve) => app.server.close(() => resolve()));
  await stub.close();
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(home, { recursive: true, force: true });
});

describe("HTTP API", () => {
  it("answers health and reports an empty local state", async () => {
    const health = (await getJson("/api/health")).body as {
      ok: boolean;
      templates: { ok: boolean; path: string; files: number; missing: string[] };
    };
    expect(health.ok).toBe(true);
    expect(health.templates.ok).toBe(true);
    expect(health.templates.files).toBeGreaterThanOrEqual(19);
    expect(health.templates.missing).toEqual([]);
    expect(health.templates.path).toContain("templates");
    expect(health.templates.path).not.toContain("dist-server");
    const state = await getJson<{ config: { configured: boolean }; servers: unknown[]; anvilHome: string; steps: unknown[] }>("/api/state");
    expect(state.status).toBe(200);
    expect(state.body.config.configured).toBe(false);
    expect(state.body.servers).toEqual([]);
    expect(state.body.anvilHome).toBe(home);
    expect(state.body.steps).toHaveLength(5);
  });

  it("saves a provider config, keeps the key out of responses and file, and tests the connection", async () => {
    const saved = await postJson<{ configured: boolean; hasKey: boolean; model: string }>("/api/config", {
      provider: "ollama-cloud",
      baseUrl: `${stub.url}/v1`,
      model: "gpt-4.1",
      apiKey: CLOUD_KEY,
    });
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ configured: true, hasKey: true, model: "gpt-4.1" });
    expect(JSON.stringify(saved.body)).not.toContain(CLOUD_KEY);

    const config = await getJson("/api/config");
    expect(JSON.stringify(config.body)).not.toContain(CLOUD_KEY);
    expect(fs.readFileSync(path.join(home, "config.json"), "utf8")).not.toContain(CLOUD_KEY);

    const models = await getJson<{ models: string[]; error?: string }>("/api/provider/models?provider=ollama-cloud");
    expect(models.body.models).toContain("gpt-4.1");

    const ok = await postJson<{ ok: boolean; detail: string }>("/api/provider/test", { provider: "ollama-cloud", model: "gpt-4.1" });
    expect(ok.body.ok).toBe(true);
    expect(ok.body.detail).toContain("OK");

    const wrong = await postJson<{ ok: boolean; detail: string }>("/api/provider/test", { provider: "ollama-cloud", model: "gpt-4.1", apiKey: WRONG_KEY });
    expect(wrong.body.ok).toBe(false);
    expect(wrong.body.detail).toContain("401");
    expect(wrong.body.detail).not.toContain(WRONG_KEY);
  });

  it("rejects a short brief and an unknown server", async () => {
    const short = await postJson<{ error: string }>("/api/build", { brief: "hi" });
    expect(short.status).toBe(400);
    expect(short.body.error).toContain("at least 10 characters");

    const missing = await getJson<{ error: string }>("/api/servers/does-not-exist/tools");
    expect(missing.status).toBe(404);
    expect(missing.body.error).toContain("Server not found");
  });

  it("accepts a brief longer than 8000 characters whole and starts the build", async () => {
    const longBrief = "Connect to the example API so an assistant can list records and read one record. ".repeat(240).trim();
    expect(longBrief.length).toBeGreaterThan(18_000);
    const started = await postJson<{ buildId: string }>("/api/build", { brief: longBrief });
    expect(started.status).toBe(200);
    expect(started.body.buildId).toMatch(/^[0-9a-f-]{36}$/);
    const view = await getJson<{ brief: string; status: string }>(`/api/builds/${started.body.buildId}`);
    expect(view.body.brief).toBe(longBrief);
    expect(view.body.brief.length).toBe(longBrief.length);
    await readSseUntilDone(`/api/builds/${started.body.buildId}/events`);
  });

  it("accepts a brief over 8 MB whole and starts the build", async () => {
    const sentence = "Connect to the example API so an assistant can list records and read one record. ";
    const bigBrief = sentence.repeat(Math.ceil(8_500_000 / sentence.length)).trim();
    expect(Buffer.byteLength(bigBrief, "utf8")).toBeGreaterThan(8_500_000);
    expect(Buffer.byteLength(bigBrief, "utf8")).toBeLessThanOrEqual(MAX_BRIEF_BYTES);
    const started = await postJson<{ buildId: string }>("/api/build", { brief: bigBrief });
    expect(started.status).toBe(200);
    expect(started.body.buildId).toMatch(/^[0-9a-f-]{36}$/);
    const view = await getJson<{ brief: string; status: string }>(`/api/builds/${started.body.buildId}`);
    expect(view.body.brief).toBe(bigBrief);
    expect(Buffer.byteLength(view.body.brief, "utf8")).toBe(Buffer.byteLength(bigBrief, "utf8"));
    await readSseUntilDone(`/api/builds/${started.body.buildId}/events`, 20_000);
  }, 30_000);

  it("refuses a brief over the stated 32 MB limit with a plain message", async () => {
    expect(MAX_BRIEF_BYTES).toBe(32_000_000);
    expect(BRIEF_LIMIT_BYTES).toBe(MAX_BRIEF_BYTES);
    expect(MAX_BRIEF_BODY_BYTES).toBeGreaterThan(MAX_BRIEF_BYTES);
    const tooLong = "a".repeat(32_000_001);
    const refused = await postJson<{ error: string }>("/api/build", { brief: tooLong });
    expect(refused.status).toBe(413);
    expect(refused.body.error).toBe(BRIEF_TOO_LARGE_MESSAGE);
    expect(refused.body.error).toBe("The brief is too large. The limit is 32 MB.");
  }, 30_000);

  it("streams real build events over SSE when the model gives an unusable spec", async () => {
    const chatCallsBefore = stub.requests.filter((item) => item.path === "/v1/chat/completions").length;
    const started = await postJson<{ buildId: string }>("/api/build", {
      brief: "Build a server for a tiny to-do API with list and create tools.",
    });
    expect(started.status).toBe(200);
    const buildId = started.body.buildId;
    expect(buildId).toMatch(/^[0-9a-f-]{36}$/);

    const stream = await readSseUntilDone(`/api/builds/${buildId}/events`);
    expect(stream).toContain('"type":"log"');
    expect(stream).toContain('"type":"step"');
    expect(stream).toContain('"type":"done"');
    expect(stream).toContain("spec attempt 1 was not usable");
    expect(stream).toContain('"type":"activity"');
    expect(stream).toContain('"kind":"model"');
    expect(stream).toContain("Design the server spec (attempt 1/3)");
    expect(stream).toContain('"status":"failed"');

    const view = await getJson<{ status: string; error: string; steps: Array<{ key: string; status: string }> }>(`/api/builds/${buildId}`);
    expect(view.body.status).toBe("failed");
    expect(view.body.error).toContain("did not return a valid spec after 3 attempts");
    expect(view.body.steps.find((step) => step.key === "spec")?.status).toBe("failed");
    expect(view.body.steps.find((step) => step.key === "tests")?.status).toBe("skipped");
    const feedView = await getJson<{ activity: Array<{ kind: string; status?: string; title: string }> }>(`/api/builds/${buildId}`);
    expect(feedView.body.activity.filter((entry) => entry.kind === "model" && entry.title.startsWith("Design the server spec"))).toHaveLength(3);
    expect(feedView.body.activity.filter((entry) => entry.kind === "attempt" && (entry.title === "Spec attempt 1 of 3" || entry.title === "Spec attempt 2 of 3" || entry.title === "Spec attempt 3 of 3"))).toHaveLength(3);
    expect(feedView.body.activity.some((entry) => entry.kind === "error" && entry.title === "Build failed")).toBe(true);
    const seqs = feedView.body.activity.map((entry) => (entry as { seq?: number }).seq ?? 0);
    expect(new Set(seqs).size).toBe(seqs.length);

    // The model was called exactly 3 times for the spec, against the stub provider.
    const chatCallsAfter = stub.requests.filter((item) => item.path === "/v1/chat/completions").length;
    expect(chatCallsAfter - chatCallsBefore).toBe(3);
  });
});
