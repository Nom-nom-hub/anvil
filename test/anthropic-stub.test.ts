import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WRITE_FILE_TOOL } from "../src/server/build/prompts.js";
import { createProvider } from "../src/server/providers/index.js";
import { startStubLlm, type StubLlm } from "./support/stub-llm.js";

const KEY = "anthropic-test-key-123456";
let stub: StubLlm;

beforeAll(async () => {
  stub = await startStubLlm({ cloudKey: "cloud-test-key-123456", anthropicKey: KEY });
});

afterAll(async () => {
  await stub.close();
});

describe("Anthropic provider against a local stub", () => {
  const anthropic = (apiKey = KEY) => createProvider({ provider: "anthropic", baseUrl: stub.url, apiKey, model: "claude-sonnet-4-5" });

  it("lists models with the x-api-key header", async () => {
    const models = await anthropic().listModels();
    expect(models).toContain("claude-sonnet-4-5");
    const request = stub.requests.filter((item) => item.path === "/v1/models").at(-1);
    expect(request?.headers["x-api-key"]).toBe(KEY);
    expect(request?.headers["anthropic-version"]).toBe("2023-06-01");
  });

  it("streams text and assembles tool_use input from input_json_delta events", async () => {
    const deltas: string[] = [];
    const result = await anthropic().chat({
      model: "claude-sonnet-4-5",
      messages: [
        { role: "system", content: "You are a builder." },
        { role: "user", content: "Write the tool" },
      ],
      tools: [WRITE_FILE_TOOL],
      onDelta: (text) => deltas.push(text),
    });
    expect(deltas.join("")).toBe("Hello from Claude");
    expect(result.content).toBe("Hello from Claude");
    expect(result.finishReason).toBe("tool_use");
    expect(result.toolCalls).toEqual([{ id: "toolu_1", name: "write_file", arguments: '{"path":"src/tools/a.ts","content":"x"}' }]);
    const request = stub.requests.filter((item) => item.path === "/v1/messages").at(-1);
    expect(request?.body.system).toBe("You are a builder.");
    expect(JSON.stringify(request?.body.tools)).toContain('"input_schema"');
  });

  it("maps assistant tool calls and tool results into Anthropic message blocks", async () => {
    await anthropic().chat({
      model: "claude-sonnet-4-5",
      messages: [
        { role: "user", content: "Write the tool" },
        { role: "assistant", content: "", toolCalls: [{ id: "toolu_9", name: "write_file", arguments: '{"path":"src/tools/a.ts","content":"x"}' }] },
        { role: "tool", toolCallId: "toolu_9", name: "write_file", content: "Saved src/tools/a.ts." },
      ],
    });
    const request = stub.requests.filter((item) => item.path === "/v1/messages").at(-1);
    const messages = request?.body.messages as Array<{ role: string; content: unknown }>;
    expect(messages[1]).toEqual({
      role: "assistant",
      content: [{ type: "tool_use", id: "toolu_9", name: "write_file", input: { path: "src/tools/a.ts", content: "x" } }],
    });
    expect(messages[2]).toEqual({ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_9", content: "Saved src/tools/a.ts." }] });
  });

  it("fails Test connection on a wrong key without echoing it", async () => {
    const wrongKey = "sk-ant-wrong-key-987654321";
    const result = await anthropic(wrongKey).testConnection("claude-sonnet-4-5");
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("401");
    expect(result.detail).not.toContain(wrongKey);
  });

  it("passes Test connection with the right key", async () => {
    const result = await anthropic().testConnection("claude-sonnet-4-5");
    expect(result.ok).toBe(true);
  });
});
