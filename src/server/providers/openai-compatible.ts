import { ModelCallGuard, formatWait, modelIdleMs, providerHttpError, sseData } from "./stream.js";
import { ProviderError, type ChatMessage, type ChatRequest, type ChatResponse, type Provider, type ProviderId, type TestResult, type ToolCall } from "./types.js";

export interface OpenAICompatibleOptions {
  id: ProviderId;
  label: string;
  /** API root. For OpenAI-compatible servers this usually ends with /v1. */
  baseUrl: string;
  apiKey?: string;
  /** Path appended to the base URL for chat completions. */
  chatPath?: string;
  /** Path appended to the base URL for the model list. */
  modelsPath?: string;
  /** Shape of the model list response. */
  modelsFormat?: "openai" | "ollama";
  extraHeaders?: Record<string, string>;
  /** Message shown when the server cannot be reached. */
  unreachableHint?: string;
}

const LIST_MODELS_TIMEOUT_MS = 30_000;
const TEST_CONNECTION_TIMEOUT_MS = 180_000;

interface OpenAIToolCallDelta {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

interface OpenAIDelta {
  content?: string | null;
  reasoning?: string | null;
  reasoning_content?: string | null;
  tool_calls?: OpenAIToolCallDelta[];
}

interface OpenAIChunk {
  choices?: Array<{
    delta?: OpenAIDelta;
    message?: { content?: string | null; tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }> };
    finish_reason?: string | null;
  }>;
}

function toOpenAIMessages(messages: ChatMessage[]): unknown[] {
  return messages.map((message) => {
    if (message.role === "assistant") {
      const call = {
        role: "assistant",
        content: message.content.length > 0 ? message.content : null,
        ...(message.toolCalls && message.toolCalls.length > 0
          ? {
              tool_calls: message.toolCalls.map((toolCall) => ({
                id: toolCall.id,
                type: "function",
                function: { name: toolCall.name, arguments: toolCall.arguments },
              })),
            }
          : {}),
      };
      return call;
    }
    if (message.role === "tool") {
      return { role: "tool", tool_call_id: message.toolCallId, content: message.content };
    }
    return { role: message.role, content: message.content };
  });
}

/**
 * Talks to any server that implements the OpenAI chat completions API:
 * OpenAI, OpenRouter, Ollama Cloud (https://ollama.com/v1) and Ollama local
 * (http://127.0.0.1:11434/v1). Supports streaming and tool calls.
 *
 * A chat call has no total wall-clock limit. It is stopped only when the model sends
 * nothing at all for the idle limit (30 minutes by default, see ANVIL_MODEL_IDLE_MS).
 */
export class OpenAICompatibleProvider implements Provider {
  readonly id: ProviderId;
  readonly label: string;

  constructor(private readonly options: OpenAICompatibleOptions) {
    this.id = options.id;
    this.label = options.label;
  }

  private url(path: string): string {
    return `${this.options.baseUrl.replace(/\/+$/, "")}${path}`;
  }

  private authHeaders(): Record<string, string> {
    const headers: Record<string, string> = { ...this.options.extraHeaders };
    if (this.options.apiKey) headers.authorization = `Bearer ${this.options.apiKey}`;
    return headers;
  }

  private unreachable(error: unknown, timeoutMs: number): ProviderError {
    if (error instanceof ProviderError) return error;
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
      return new ProviderError(`The ${this.label} server did not answer within ${Math.round(timeoutMs / 1000)}s.`);
    }
    const hint = this.options.unreachableHint ? ` ${this.options.unreachableHint}` : "";
    return new ProviderError(`Could not reach ${this.label} at ${this.options.baseUrl}.${hint}`);
  }

  /** Turns any failure during one chat call into a plain message that says what happened. */
  private chatError(error: unknown, guard: ModelCallGuard, parent: AbortSignal | undefined, phase: "connect" | "reply"): ProviderError {
    if (error instanceof ProviderError) return error;
    if (guard.timedOut) {
      return new ProviderError(`The ${this.label} model sent nothing for ${formatWait(guard.idleMs)}, so Anvil stopped waiting. Check that the model is loaded and running, then try again.`);
    }
    if (parent?.aborted) return new ProviderError(`The ${this.label} model call was cancelled.`);
    const message = error instanceof Error ? error.message : String(error);
    if (phase === "connect") return this.unreachable(error, guard.idleMs);
    return new ProviderError(`The ${this.label} reply stopped before it finished: ${message.slice(0, 200)}`);
  }

  async listModels(): Promise<string[]> {
    const url = this.url(this.options.modelsPath ?? "/models");
    let response: Response;
    try {
      response = await fetch(url, { headers: { accept: "application/json", ...this.authHeaders() }, signal: AbortSignal.timeout(LIST_MODELS_TIMEOUT_MS) });
    } catch (error) {
      throw this.unreachable(error, LIST_MODELS_TIMEOUT_MS);
    }
    if (!response.ok) throw await providerHttpError("Model list", response, this.options.apiKey);
    const json = (await response.json()) as { data?: Array<{ id?: string }>; models?: Array<{ name?: string; model?: string }> };
    const names =
      this.options.modelsFormat === "ollama"
        ? (json.models ?? []).map((model) => model.model ?? model.name ?? "")
        : (json.data ?? []).map((model) => model.id ?? "");
    return [...new Set(names.filter((name) => name.length > 0))].sort((a, b) => a.localeCompare(b));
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

  async chat(request: ChatRequest): Promise<ChatResponse> {
    const streaming = typeof request.onDelta === "function";
    const body: Record<string, unknown> = {
      model: request.model,
      messages: toOpenAIMessages(request.messages),
      stream: streaming,
    };
    if (request.tools && request.tools.length > 0) {
      body.tools = request.tools.map((tool) => ({ type: "function", function: { name: tool.name, description: tool.description, parameters: tool.parameters } }));
    }
    if (request.maxTokens !== undefined) body.max_tokens = request.maxTokens;
    if (request.temperature !== undefined) body.temperature = request.temperature;

    const guard = new ModelCallGuard(modelIdleMs(), request.signal);
    let response: Response;
    try {
      response = await fetch(this.url(this.options.chatPath ?? "/chat/completions"), {
        method: "POST",
        headers: { "content-type": "application/json", accept: streaming ? "text/event-stream, application/json" : "application/json", ...this.authHeaders() },
        body: JSON.stringify(body),
        signal: guard.signal,
      });
    } catch (error) {
      guard.clear();
      throw this.chatError(error, guard, request.signal, "connect");
    }
    if (!response.ok) {
      guard.clear();
      throw await providerHttpError("Chat completion", response, this.options.apiKey);
    }

    try {
      const contentType = response.headers.get("content-type") ?? "";
      if (!streaming || !contentType.includes("text/event-stream")) {
        guard.touch();
        let json: OpenAIChunk;
        try {
          json = (await response.json()) as OpenAIChunk;
        } catch (error) {
          if (guard.timedOut || request.signal?.aborted) throw error;
          throw new ProviderError(`The ${this.label} reply was not valid JSON: ${error instanceof Error ? error.message : "parse error"}`);
        }
        const choice = json.choices?.[0];
        const content = choice?.message?.content ?? "";
        if (request.onDelta && content) request.onDelta(content);
        const toolCalls: ToolCall[] = (choice?.message?.tool_calls ?? []).map((call, index) => ({
          id: call.id ?? `call_${index}`,
          name: call.function?.name ?? "",
          arguments: call.function?.arguments ?? "{}",
        }));
        return { content, toolCalls: toolCalls.filter((call) => call.name.length > 0), finishReason: choice?.finish_reason ?? "stop" };
      }

      let content = "";
      let finishReason = "stop";
      const pending = new Map<number, ToolCall>();
      for await (const data of sseData(response)) {
        guard.touch();
        if (data === "[DONE]") break;
        let chunk: OpenAIChunk;
        try {
          chunk = JSON.parse(data) as OpenAIChunk;
        } catch {
          continue;
        }
        const choice = chunk.choices?.[0];
        if (!choice) continue;
        const delta = choice.delta;
        const reasoning = delta?.reasoning ?? delta?.reasoning_content;
        if (reasoning) request.onReasoning?.(reasoning);
        if (delta?.content) {
          content += delta.content;
          request.onDelta?.(delta.content);
        }
        for (const part of delta?.tool_calls ?? []) {
          const index = part.index ?? 0;
          const current = pending.get(index) ?? { id: `call_${index}`, name: "", arguments: "" };
          if (part.id) current.id = part.id;
          if (part.function?.name) current.name += part.function.name;
          if (part.function?.arguments) current.arguments += part.function.arguments;
          pending.set(index, current);
        }
        if (choice.finish_reason) finishReason = choice.finish_reason;
      }
      const toolCalls = [...pending.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, call]) => ({ ...call, arguments: call.arguments.trim().length > 0 ? call.arguments : "{}" }))
        .filter((call) => call.name.length > 0);
      return { content, toolCalls, finishReason };
    } catch (error) {
      throw this.chatError(error, guard, request.signal, "reply");
    } finally {
      guard.clear();
    }
  }
}
