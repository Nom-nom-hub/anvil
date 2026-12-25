import type { ChatRequest, ChatResponse, Provider, ProviderId, TestResult } from "./types.js";

export type FakeHandler = (request: ChatRequest, callIndex: number) => ChatResponse | Promise<ChatResponse>;

/**
 * Deterministic provider for tests and CI. It never touches the network.
 * The handler decides what each model call returns, including tool calls.
 */
export class FakeProvider implements Provider {
  readonly calls: ChatRequest[] = [];
  readonly id: ProviderId;
  readonly label = "Fake provider";
  testCalls: string[] = [];

  constructor(
    private readonly handler: FakeHandler,
    options: { id?: ProviderId; models?: string[]; testResult?: Partial<TestResult> } = {},
  ) {
    this.id = options.id ?? "ollama-local";
    this.models = options.models ?? ["fake-builder"];
    this.testResult = options.testResult ?? { ok: true, detail: "fake provider ready" };
  }

  private readonly models: string[];
  private readonly testResult: Partial<TestResult>;

  async listModels(): Promise<string[]> {
    return [...this.models];
  }

  async testConnection(model: string): Promise<TestResult> {
    this.testCalls.push(model);
    return { ok: this.testResult.ok ?? true, latencyMs: 3, detail: this.testResult.detail ?? "ok" };
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    this.calls.push(request);
    if (request.signal?.aborted) {
      const error = new Error("The model call was cancelled.");
      error.name = "AbortError";
      throw error;
    }
    const response = await this.handler(request, this.calls.length - 1);
    if (request.signal?.aborted) {
      const error = new Error("The model call was cancelled.");
      error.name = "AbortError";
      throw error;
    }
    if (request.onDelta && response.content) request.onDelta(response.content);
    return response;
  }
}

export function assistantText(content: string): ChatResponse {
  return { content, toolCalls: [], finishReason: "stop" };
}

export function assistantToolCalls(calls: Array<{ id?: string; name: string; args: unknown }>, content = ""): ChatResponse {
  return {
    content,
    toolCalls: calls.map((call, index) => ({
      id: call.id ?? `call_${index + 1}`,
      name: call.name,
      arguments: typeof call.args === "string" ? call.args : JSON.stringify(call.args),
    })),
    finishReason: "tool_calls",
  };
}
