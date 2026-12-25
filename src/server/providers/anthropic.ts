import { ModelCallGuard, formatWait, modelIdleMs, providerHttpError, sseData } from "./stream.js";
import { ProviderError, type ChatMessage, type ChatRequest, type ChatResponse, type Provider, type TestResult, type ToolCall } from "./types.js";

const ANTHROPIC_VERSION = "2023-06-01";
const LIST_MODELS_TIMEOUT_MS = 30_000;
const TEST_CONNECTION_TIMEOUT_MS = 180_000;

interface AnthropicBlock {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: string;
}

interface AnthropicEvent {
  type: string;
  index?: number;
  message?: { stop_reason?: string | null };
  content_block?: AnthropicBlock;
  delta?: { type?: string; text?: string; thinking?: string; partial_json?: string; stop_reason?: string | null };
  error?: { message?: string };
}

function toAnthropicMessages(messages: ChatMessage[]): { system: string; messages: Array<{ role: "user" | "assistant"; content: unknown }> } {
  const systemParts: string[] = [];
  const output: Array<{ role: "user" | "assistant"; content: unknown }> = [];

  for (const message of messages) {
    if (message.role === "system") {
      systemParts.push(message.content);
      continue;
    }
    if (message.role === "user") {
      output.push({ role: "user", content: message.content });
      continue;
    }
    if (message.role === "assistant") {
      const blocks: AnthropicBlock[] = [];
      if (message.content.length > 0) blocks.push({ type: "text", text: message.content });
      for (const call of message.toolCalls ?? []) {
        let input: unknown = {};
        try {
          input = JSON.parse(call.arguments || "{}");
        } catch {
          input = {};
        }
        blocks.push({ type: "tool_use", id: call.id, name: call.name, input });
      }
      if (blocks.length > 0) output.push({ role: "assistant", content: blocks });
      continue;
    }
    // Tool results go back as user messages. Consecutive tool results are merged.
    const toolResult = { type: "tool_result", tool_use_id: message.toolCallId, content: message.content };
    const last = output[output.length - 1];
    if (last && last.role === "user" && Array.isArray(last.content)) {
      (last.content as unknown[]).push(toolResult);
    } else {
      output.push({ role: "user", content: [toolResult] });
    }
  }
  return { system: systemParts.join("\n\n"), messages: output };
}

/** Anthropic Messages API provider with streaming and tool use. */
export class AnthropicProvider implements Provider {
  readonly id = "anthropic" as const;
  readonly label = "Anthropic";

  constructor(
    private readonly baseUrl: string,
    private readonly apiKey?: string,
  ) {}

  private root(): string {
    return this.baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = { "content-type": "application/json", "anthropic-version": ANTHROPIC_VERSION };
    if (this.apiKey) headers["x-api-key"] = this.apiKey;
    return headers;
  }

  async listModels(): Promise<string[]> {
    let response: Response;
    try {
      response = await fetch(`${this.root()}/v1/models?limit=100`, { headers: { ...this.headers(), accept: "application/json" }, signal: AbortSignal.timeout(LIST_MODELS_TIMEOUT_MS) });
    } catch (error) {
      throw this.unreachable(error, LIST_MODELS_TIMEOUT_MS);
    }
    if (!response.ok) throw await providerHttpError("Model list", response, this.apiKey);
    const json = (await response.json()) as { data?: Array<{ id?: string }> };
    return (json.data ?? []).map((model) => model.id ?? "").filter((id) => id.length > 0);
  }

  async testConnection(model: string): Promise<TestResult> {
    const started = Date.now();
    if (!model) return { ok: false, latencyMs: 0, detail: "Pick a model first." };
    try {
      const result = await this.chat({
        model,
        messages: [{ role: "user", content: "Reply with the single word: OK" }],
        maxTokens: 16,
        temperature: 0,
        signal: AbortSignal.timeout(TEST_CONNECTION_TIMEOUT_MS),
      });
      const reply = result.content.trim().replace(/\s+/g, " ").slice(0, 40);
      return { ok: true, latencyMs: Date.now() - started, detail: reply ? `Model replied "${reply}"` : "Model replied." };
    } catch (error) {
      return { ok: false, latencyMs: Date.now() - started, detail: error instanceof Error ? error.message : "Connection failed." };
    }
  }

  private unreachable(error: unknown, timeoutMs: number): ProviderError {
    if (error instanceof ProviderError) return error;
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
      return new ProviderError(`Anthropic did not answer within ${Math.round(timeoutMs / 1000)}s.`);
    }
    return new ProviderError(`Could not reach Anthropic at ${this.baseUrl}. Check your network connection.`);
  }

  /** Plain message for a failed chat call: timeout, cancel, connect failure or broken stream. */
  private chatError(error: unknown, guard: ModelCallGuard, parent: AbortSignal | undefined, phase: "connect" | "reply"): ProviderError {
    if (error instanceof ProviderError) return error;
    if (guard.timedOut) {
      return new ProviderError(`Anthropic sent nothing for ${formatWait(guard.idleMs)}, so Anvil stopped waiting. Check that the model is reachable, then try again.`);
    }
    if (parent?.aborted) return new ProviderError("The Anthropic model call was cancelled.");
    const message = error instanceof Error ? error.message : String(error);
    if (phase === "connect") return this.unreachable(error, guard.idleMs);
    return new ProviderError(`The Anthropic reply stopped before it finished: ${message.slice(0, 200)}`);
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    const { system, messages } = toAnthropicMessages(request.messages);
    const body: Record<string, unknown> = {
      model: request.model,
      max_tokens: request.maxTokens ?? 8192,
      messages,
      stream: true,
    };
    if (system.length > 0) body.system = system;
    if (request.tools && request.tools.length > 0) {
      body.tools = request.tools.map((tool) => ({ name: tool.name, description: tool.description, input_schema: tool.parameters }));
    }
    if (request.temperature !== undefined) body.temperature = request.temperature;

    const guard = new ModelCallGuard(modelIdleMs(), request.signal);
    let response: Response;
    try {
      response = await fetch(`${this.root()}/v1/messages`, {
        method: "POST",
        headers: { ...this.headers(), accept: "text/event-stream" },
        body: JSON.stringify(body),
        signal: guard.signal,
      });
    } catch (error) {
      guard.clear();
      throw this.chatError(error, guard, request.signal, "connect");
    }
    if (!response.ok) {
      guard.clear();
      throw await providerHttpError("Anthropic chat", response, this.apiKey);
    }

    let content = "";
    let finishReason = "stop";
    const toolBlocks = new Map<number, { id: string; name: string; json: string }>();

    try {
      for await (const data of sseData(response)) {
        guard.touch();
        let event: AnthropicEvent;
        try {
          event = JSON.parse(data) as AnthropicEvent;
        } catch {
          continue;
        }
        if (event.type === "content_block_start" && event.content_block?.type === "tool_use") {
          toolBlocks.set(event.index ?? 0, { id: event.content_block.id ?? `toolu_${event.index ?? 0}`, name: event.content_block.name ?? "", json: "" });
        } else if (event.type === "content_block_delta") {
          if (event.delta?.type === "text_delta" && event.delta.text) {
            content += event.delta.text;
            request.onDelta?.(event.delta.text);
          } else if (event.delta?.type === "thinking_delta" && event.delta.thinking) {
            request.onReasoning?.(event.delta.thinking);
          } else if (event.delta?.type === "input_json_delta" && event.delta.partial_json) {
            const block = toolBlocks.get(event.index ?? 0);
            if (block) block.json += event.delta.partial_json;
          }
        } else if (event.type === "message_delta") {
          if (event.delta?.stop_reason) finishReason = event.delta.stop_reason;
        } else if (event.type === "error") {
          throw new ProviderError(`Anthropic stream error: ${(event.error?.message ?? "unknown error").slice(0, 200)}`);
        }
      }
    } catch (error) {
      throw this.chatError(error, guard, request.signal, "reply");
    } finally {
      guard.clear();
    }

    const toolCalls: ToolCall[] = [...toolBlocks.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, block]) => ({ id: block.id, name: block.name, arguments: block.json.trim().length > 0 ? block.json : "{}" }))
      .filter((call) => call.name.length > 0);
    return { content, toolCalls, finishReason };
  }
}
