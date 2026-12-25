export type ProviderId = "ollama-local" | "ollama-cloud" | "anthropic" | "openai" | "openrouter";

export interface ToolSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  /** Raw JSON arguments as sent by the model. Parsed by the caller. */
  arguments: string;
}

export type ChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | { role: "assistant"; content: string; toolCalls?: ToolCall[] }
  | { role: "tool"; toolCallId: string; name: string; content: string };

export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  tools?: ToolSchema[];
  maxTokens?: number;
  temperature?: number;
  /** When set, the provider streams text deltas to this callback. */
  onDelta?: (text: string) => void;
  /** When set, the provider streams reasoning/thinking deltas (if the model sends any) to this callback. */
  onReasoning?: (text: string) => void;
  signal?: AbortSignal;
}

export interface ChatResponse {
  content: string;
  toolCalls: ToolCall[];
  finishReason: string;
}

export interface TestResult {
  ok: boolean;
  latencyMs: number;
  detail: string;
}

/** The small interface every model provider implements. */
export interface Provider {
  readonly id: ProviderId;
  readonly label: string;
  listModels(): Promise<string[]>;
  testConnection(model: string): Promise<TestResult>;
  chat(request: ChatRequest): Promise<ChatResponse>;
}

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "ProviderError";
  }
}
