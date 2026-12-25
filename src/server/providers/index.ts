import { AnthropicProvider } from "./anthropic.js";
import { OpenAICompatibleProvider } from "./openai-compatible.js";
import type { Provider, ProviderId } from "./types.js";

export interface ProviderDef {
  id: ProviderId;
  label: string;
  short: string;
  description: string;
  defaultBaseUrl: string;
  requiresKey: boolean;
  keyLabel: string;
  modelPlaceholder: string;
}

export const PROVIDER_DEFS: ProviderDef[] = [
  {
    id: "ollama-local",
    label: "Ollama local",
    short: "Local, free",
    description: "Models installed on this PC. No key. Detected from /api/tags.",
    defaultBaseUrl: "http://127.0.0.1:11434",
    requiresKey: false,
    keyLabel: "No key needed",
    modelPlaceholder: "Pick a detected model",
  },
  {
    id: "ollama-cloud",
    label: "Ollama Cloud",
    short: "Hosted Ollama models",
    description: "OpenAI-compatible chat with tool calling at https://ollama.com/v1.",
    defaultBaseUrl: "https://ollama.com/v1",
    requiresKey: true,
    keyLabel: "Ollama API key",
    modelPlaceholder: "Type a model name, e.g. gpt-oss:120b",
  },
  {
    id: "anthropic",
    label: "Anthropic",
    short: "Claude models",
    description: "Claude models through the Messages API.",
    defaultBaseUrl: "https://api.anthropic.com",
    requiresKey: true,
    keyLabel: "Anthropic API key",
    modelPlaceholder: "Type a model name, e.g. claude-sonnet-4-5",
  },
  {
    id: "openai",
    label: "OpenAI",
    short: "GPT models",
    description: "OpenAI chat completions with tool calling.",
    defaultBaseUrl: "https://api.openai.com/v1",
    requiresKey: true,
    keyLabel: "OpenAI API key",
    modelPlaceholder: "Type a model name, e.g. gpt-4.1",
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    short: "Many models",
    description: "One key for many hosted models.",
    defaultBaseUrl: "https://openrouter.ai/api/v1",
    requiresKey: true,
    keyLabel: "OpenRouter API key",
    modelPlaceholder: "Type a model id, e.g. anthropic/claude-sonnet-4.5",
  },
];

export function providerDef(id: ProviderId): ProviderDef {
  const def = PROVIDER_DEFS.find((item) => item.id === id);
  if (!def) throw new Error(`Unknown provider: ${String(id)}`);
  return def;
}

export interface ProviderConfigInput {
  provider: ProviderId;
  baseUrl: string;
  apiKey?: string;
  model: string;
}

export function createProvider(input: ProviderConfigInput): Provider {
  const def = providerDef(input.provider);
  const baseUrl = (input.baseUrl || def.defaultBaseUrl).trim();
  const apiKey = input.apiKey?.trim() || undefined;

  switch (input.provider) {
    case "ollama-local":
      return new OpenAICompatibleProvider({
        id: "ollama-local",
        label: "Ollama local",
        baseUrl,
        chatPath: "/v1/chat/completions",
        modelsPath: "/api/tags",
        modelsFormat: "ollama",
        unreachableHint: "Start Ollama (ollama serve) and check the base URL.",
      });
    case "ollama-cloud":
      return new OpenAICompatibleProvider({
        id: "ollama-cloud",
        label: "Ollama Cloud",
        baseUrl,
        apiKey,
        chatPath: "/chat/completions",
        modelsPath: "/models",
        modelsFormat: "openai",
        unreachableHint: "Check the base URL and your network connection.",
      });
    case "anthropic":
      return new AnthropicProvider(baseUrl, apiKey);
    case "openai":
      return new OpenAICompatibleProvider({ id: "openai", label: "OpenAI", baseUrl, apiKey });
    case "openrouter":
      return new OpenAICompatibleProvider({
        id: "openrouter",
        label: "OpenRouter",
        baseUrl,
        apiKey,
        extraHeaders: { "X-Title": "Anvil" },
      });
  }
}
