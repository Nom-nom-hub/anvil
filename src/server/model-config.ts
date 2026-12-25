import { configFile, readJson, writeFileAtomic } from "./paths.js";
import { PROVIDER_DEFS, createProvider, providerDef } from "./providers/index.js";
import type { Provider, ProviderId, TestResult } from "./providers/types.js";
import { deleteSecret, getSecret, secretsBackend, setSecret, type SecretsBackend } from "./secrets.js";

export interface StoredModelConfig {
  provider: ProviderId;
  baseUrl: string;
  model: string;
}

export interface LastTest {
  ok: boolean;
  latencyMs: number;
  detail: string;
  at: string;
  provider: ProviderId;
  model: string;
}

interface StoredConfig {
  model?: StoredModelConfig;
  lastTest?: LastTest;
}

const PROVIDER_IDS: ProviderId[] = ["ollama-local", "ollama-cloud", "anthropic", "openai", "openrouter"];

function isProviderId(value: unknown): value is ProviderId {
  return typeof value === "string" && (PROVIDER_IDS as string[]).includes(value);
}

export function readConfig(): StoredConfig {
  const raw = readJson<StoredConfig>(configFile(), {});
  const config: StoredConfig = {};
  if (raw.model && isProviderId(raw.model.provider) && typeof raw.model.baseUrl === "string" && typeof raw.model.model === "string") {
    config.model = { provider: raw.model.provider, baseUrl: raw.model.baseUrl, model: raw.model.model };
  }
  if (raw.lastTest && isProviderId(raw.lastTest.provider) && typeof raw.lastTest.ok === "boolean") {
    config.lastTest = raw.lastTest;
  }
  return config;
}

function writeConfig(config: StoredConfig): void {
  writeFileAtomic(configFile(), JSON.stringify(config, null, 2));
}

/** Secret-store account name. ANVIL_SECRET_NAMESPACE keeps tests away from real saved keys. */
function secretAccount(provider: ProviderId): string {
  const namespace = process.env.ANVIL_SECRET_NAMESPACE?.trim() || "model";
  return `${namespace}.${provider}`;
}

export function getApiKey(provider: ProviderId): string | undefined {
  return getSecret(secretAccount(provider));
}

export interface PublicConfig {
  configured: boolean;
  provider: ProviderId | null;
  label: string | null;
  baseUrl: string | null;
  model: string | null;
  hasKey: boolean;
  requiresKey: boolean;
  keyStorage: SecretsBackend;
  lastTest: LastTest | null;
  providers: typeof PROVIDER_DEFS;
}

/** Safe to send to the UI: never includes a key. */
export function publicConfig(): PublicConfig {
  const config = readConfig();
  const model = config.model;
  const def = model ? providerDef(model.provider) : undefined;
  return {
    configured: Boolean(model && model.model),
    provider: model?.provider ?? null,
    label: def?.label ?? null,
    baseUrl: model?.baseUrl ?? null,
    model: model?.model ?? null,
    hasKey: model ? getApiKey(model.provider) !== undefined : false,
    requiresKey: def?.requiresKey ?? false,
    keyStorage: secretsBackend(),
    lastTest: config.lastTest && model && config.lastTest.provider === model.provider && config.lastTest.model === model.model ? config.lastTest : null,
    providers: PROVIDER_DEFS,
  };
}

export interface SaveModelInput {
  provider: ProviderId;
  baseUrl?: string;
  model: string;
  /** When omitted or empty, the key already stored for this provider is kept. */
  apiKey?: string;
}

export function saveModelConfig(input: SaveModelInput): PublicConfig {
  if (!isProviderId(input.provider)) throw new Error("Unknown provider.");
  const def = providerDef(input.provider);
  const model = (input.model ?? "").trim();
  if (model.length === 0) throw new Error("Pick or type a model name.");
  const baseUrl = (input.baseUrl ?? "").trim() || def.defaultBaseUrl;
  try {
    const url = new URL(baseUrl);
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("bad protocol");
  } catch {
    throw new Error("Base URL must be a valid http(s) URL.");
  }

  const apiKey = input.apiKey?.trim();
  if (apiKey) setSecret(secretAccount(input.provider), apiKey);
  if (def.requiresKey && !getApiKey(input.provider)) throw new Error(`${def.label} needs an API key.`);

  const config = readConfig();
  config.model = { provider: input.provider, baseUrl, model };
  if (config.lastTest && (config.lastTest.provider !== input.provider || config.lastTest.model !== model)) delete config.lastTest;
  writeConfig(config);
  return publicConfig();
}

export function clearProviderKey(provider: ProviderId): PublicConfig {
  deleteSecret(secretAccount(provider));
  const config = readConfig();
  if (config.model?.provider === provider) delete config.lastTest;
  writeConfig(config);
  return publicConfig();
}

export interface ConnectionTestResult extends TestResult {
  at: string;
}

/** Makes one real, minimal model call to the chosen provider. */
export async function testProviderConnection(input: { provider: ProviderId; baseUrl?: string; model: string; apiKey?: string }): Promise<ConnectionTestResult> {
  if (!isProviderId(input.provider)) throw new Error("Unknown provider.");
  const def = providerDef(input.provider);
  const saved = readConfig().model;
  const baseUrl = (input.baseUrl ?? "").trim() || (saved?.provider === input.provider ? saved.baseUrl : def.defaultBaseUrl);
  const model = (input.model ?? "").trim();
  const at = new Date().toISOString();
  if (!model) return { ok: false, latencyMs: 0, detail: "Pick or type a model name first.", at };
  const apiKey = input.apiKey?.trim() || getApiKey(input.provider);
  if (def.requiresKey && !apiKey) return { ok: false, latencyMs: 0, detail: `${def.label} needs an API key. Paste your key and test again.`, at };

  const provider = createProvider({ provider: input.provider, baseUrl, apiKey, model });
  let result: TestResult;
  try {
    result = await provider.testConnection(model);
  } catch (error) {
    result = { ok: false, latencyMs: 0, detail: error instanceof Error ? error.message : "Connection failed." };
  }
  const config = readConfig();
  if (config.model && config.model.provider === input.provider && config.model.model === model) {
    config.lastTest = { ...result, at, provider: input.provider, model };
    writeConfig(config);
  }
  return { ...result, at };
}

export async function listProviderModels(input: { provider: ProviderId; baseUrl?: string; apiKey?: string }): Promise<{ models: string[]; error?: string }> {
  if (!isProviderId(input.provider)) return { models: [], error: "Unknown provider." };
  const def = providerDef(input.provider);
  const saved = readConfig().model;
  const baseUrl = (input.baseUrl ?? "").trim() || (saved?.provider === input.provider ? saved.baseUrl : def.defaultBaseUrl);
  const apiKey = input.apiKey?.trim() || getApiKey(input.provider);
  if (def.requiresKey && !apiKey) return { models: [], error: `${def.label} needs an API key before it can list models. You can still type a model name.` };
  try {
    const provider = createProvider({ provider: input.provider, baseUrl, apiKey, model: "" });
    return { models: await provider.listModels() };
  } catch (error) {
    return { models: [], error: error instanceof Error ? error.message : "Could not list models." };
  }
}

/** Provider for a build. Uses the saved configuration and its stored key. */
export function requireProvider(): { provider: Provider; model: string; providerId: ProviderId; label: string } {
  const config = readConfig();
  if (!config.model) throw new Error("No model connected. Open Model API and connect a model first.");
  const def = providerDef(config.model.provider);
  const apiKey = getApiKey(config.model.provider);
  if (def.requiresKey && !apiKey) throw new Error(`${def.label} needs an API key. Open Model API and save your key.`);
  const provider = createProvider({ provider: config.model.provider, baseUrl: config.model.baseUrl, apiKey, model: config.model.model });
  return { provider, model: config.model.model, providerId: config.model.provider, label: def.label };
}
