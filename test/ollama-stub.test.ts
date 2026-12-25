import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createProvider } from "../src/server/providers/index.js";
import { WRITE_FILE_TOOL } from "../src/server/build/prompts.js";
import { startStubLlm, type StubLlm } from "./support/stub-llm.js";

const CLOUD_KEY = "cloud-test-key-123456";
let stub: StubLlm;

beforeAll(async () => {
  stub = await startStubLlm({ cloudKey: CLOUD_KEY, anthropicKey: "anthropic-test-key-123456" });
});

afterAll(async () => {
  await stub.close();
});

describe("Ollama local provider (OpenAI-compatible chat + /api/tags)", () => {
  const local = () => createProvider({ provider: "ollama-local", baseUrl: stub.url, model: "qwen2.5-coder:7b" });

  it("detects installed models from /api/tags", async () => {
    const models = await local().listModels();
    expect(models).toEqual(["llama3.2:3b", "qwen2.5-coder:7b"]);
  });

  it("runs one real minimal chat for Test connection, with no key", async () => {
    const result = await local().testConnection("qwen2.5-coder:7b");
    expect(result.ok).toBe(true);
    expect(result.detail).toContain("OK");
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    const request = stub.requests.filter((item) => item.path === "/v1/chat/completions").at(-1);
    expect(request?.body.model).toBe("qwen2.5-coder:7b");
    expect(request?.body.stream).toBe(false);
    expect(request?.headers.authorization).toBeUndefined();
  });

  it("streams text deltas and assembles a tool call split across SSE chunks", async () => {
    const deltas: string[] = [];
    const result = await local().chat({
      model: "qwen2.5-coder:7b",
      messages: [{ role: "user", content: "Write the tool" }],
      tools: [WRITE_FILE_TOOL],
      onDelta: (text) => deltas.push(text),
    });
    expect(deltas.join("")).toBe("Hello from Ollama");
    expect(result.content).toBe("Hello from Ollama");
    expect(result.finishReason).toBe("tool_calls");
    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0]?.id).toBe("call_abc");
    expect(result.toolCalls[0]?.name).toBe("write_file");
    expect(JSON.parse(result.toolCalls[0]?.arguments ?? "{}")).toEqual({ path: "src/tools/list_customers.ts", content: "export {}" });
    const request = stub.requests.filter((item) => item.path === "/v1/chat/completions").at(-1);
    expect(request?.body.stream).toBe(true);
    expect(JSON.stringify(request?.body.tools)).toContain("write_file");
  });

  it("reads non-streaming tool calls", async () => {
    const result = await local().chat({
      model: "qwen2.5-coder:7b",
      messages: [{ role: "user", content: "Write the tool" }],
      tools: [WRITE_FILE_TOOL],
    });
    expect(result.toolCalls[0]?.name).toBe("write_file");
    expect(result.content).toBe("");
  });

  it("reports a clear failure when Ollama is not running", async () => {
    const offline = createProvider({ provider: "ollama-local", baseUrl: "http://127.0.0.1:1", model: "qwen2.5-coder:7b" });
    const result = await offline.testConnection("qwen2.5-coder:7b");
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("Could not reach Ollama local");
  });
});

describe("Ollama Cloud provider (https://ollama.com/v1 compatible)", () => {
  const cloud = (apiKey: string) => createProvider({ provider: "ollama-cloud", baseUrl: `${stub.url}/v1`, apiKey, model: "gpt-oss:120b" });

  it("lists models with the bearer key", async () => {
    const models = await cloud(CLOUD_KEY).listModels();
    expect(models).toContain("gpt-oss:120b");
    const request = stub.requests.filter((item) => item.path === "/v1/models").at(-1);
    expect(request?.headers.authorization).toBe(`Bearer ${CLOUD_KEY}`);
  });

  it("fails Test connection with a wrong key and never echoes the key", async () => {
    const wrongKey = "wrong-cloud-key-987654321";
    const result = await cloud(wrongKey).testConnection("gpt-oss:120b");
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("401");
    expect(result.detail).not.toContain(wrongKey);
    expect(result.detail).toContain("[REDACTED]");
  });

  it("streams chat completions with tool calls using the cloud key", async () => {
    const deltas: string[] = [];
    const result = await cloud(CLOUD_KEY).chat({
      model: "gpt-4.1",
      messages: [{ role: "user", content: "Write the tool" }],
      tools: [WRITE_FILE_TOOL],
      onDelta: (text) => deltas.push(text),
    });
    expect(deltas.join("")).toBe("Hello from Ollama");
    expect(result.toolCalls[0]?.name).toBe("write_file");
    const request = stub.requests.filter((item) => item.path === "/v1/chat/completions").at(-1);
    expect(request?.headers.authorization).toBe(`Bearer ${CLOUD_KEY}`);
    expect(request?.body.model).toBe("gpt-4.1");
  });

  it("succeeds on Test connection with the right key", async () => {
    const result = await cloud(CLOUD_KEY).testConnection("gpt-94b");
    expect(result.ok).toBe(true);
  });
});
