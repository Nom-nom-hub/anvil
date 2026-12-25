import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  clearProviderKey,
  listProviderModels,
  publicConfig,
  requireProvider,
  saveModelConfig,
  testProviderConnection,
} from "../src/server/model-config.js";
import { configFile, secretsFile } from "../src/server/paths.js";
import { startStubLlm, type StubLlm } from "./support/stub-llm.js";

let stub: StubLlm;
let home: string;
let previousHome: string | undefined;
let previousNamespace: string | undefined;
const NAMESPACE = `anvil-test-${process.pid}`;
const CLOUD_KEY = "cloud-secret-key-123456789";
const WRONG_KEY = "wrong-cloud-secret-key-987654";

beforeAll(async () => {
  stub = await startStubLlm({ cloudKey: CLOUD_KEY });
  previousHome = process.env.ANVIL_HOME;
  previousNamespace = process.env.ANVIL_SECRET_NAMESPACE;
  home = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-config-"));
  process.env.ANVIL_HOME = home;
  process.env.ANVIL_SECRET_NAMESPACE = NAMESPACE;
});

afterAll(async () => {
  for (const provider of ["ollama-local", "ollama-cloud", "anthropic", "openai", "openrouter"] as const) clearProviderKey(provider);
  await stub.close();
  if (previousHome === undefined) delete process.env.ANVIL_HOME;
  else process.env.ANVIL_HOME = previousHome;
  if (previousNamespace === undefined) delete process.env.ANVIL_SECRET_NAMESPACE;
  else process.env.ANVIL_SECRET_NAMESPACE = previousNamespace;
  fs.rmSync(home, { recursive: true, force: true });
});

describe("model API configuration and secret storage", () => {
  it("starts unconfigured and requireProvider explains what to do", () => {
    const config = publicConfig();
    expect(config.configured).toBe(false);
    expect(config.keyStorage === "keychain" || config.keyStorage === "local-file").toBe(true);
    expect(() => requireProvider()).toThrow(/No model connected/);
  });

  it("refuses to save a cloud provider without a key", () => {
    expect(() => saveModelConfig({ provider: "ollama-cloud", baseUrl: `${stub.url}/v1`, model: "gpt-oss:120b" })).toThrow(/needs an API key/);
  });

  it("stores the key outside config.json and never returns it to the UI", () => {
    const config = saveModelConfig({ provider: "ollama-cloud", baseUrl: `${stub.url}/v1`, model: "gpt-oss:120b", apiKey: CLOUD_KEY });
    expect(config.configured).toBe(true);
    expect(config.hasKey).toBe(true);
    expect(config.model).toBe("gpt-oss:120b");
    expect(JSON.stringify(config)).not.toContain(CLOUD_KEY);
    expect(fs.readFileSync(configFile(), "utf8")).not.toContain(CLOUD_KEY);
    // The secret lives in the keychain or, when no keychain exists, in a private local file.
    if (fs.existsSync(secretsFile())) {
      expect(fs.readFileSync(secretsFile(), "utf8")).toContain(CLOUD_KEY);
      if (process.platform !== "win32") expect(fs.statSync(secretsFile()).mode & 0o077).toBe(0);
    }
  });

  it("lists models through the saved provider and key", async () => {
    const result = await listProviderModels({ provider: "ollama-cloud" });
    expect(result.error).toBeUndefined();
    expect(result.models).toContain("gpt-oss:120b");
    const request = stub.requests.filter((item) => item.path === "/v1/models").at(-1);
    expect(request?.headers.authorization).toBe(`Bearer ${CLOUD_KEY}`);
  });

  it("tests the connection with the stored key and records the real result", async () => {
    const result = await testProviderConnection({ provider: "ollama-cloud", model: "gpt-oss:120b" });
    expect(result.ok).toBe(true);
    expect(result.detail).toContain("OK");
    expect(publicConfig().lastTest).toMatchObject({ ok: true, provider: "ollama-cloud", model: "gpt-oss:120b" });
  });

  it("rejects a wrong key without saving or echoing it", async () => {
    const result = await testProviderConnection({ provider: "ollama-cloud", model: "gpt-oss:120b", apiKey: WRONG_KEY });
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("401");
    expect(result.detail).not.toContain(WRONG_KEY);
    expect(JSON.stringify(publicConfig())).not.toContain(WRONG_KEY);
  });

  it("keeps the stored key when saving without a new key and removes it on clear", () => {
    const saved = saveModelConfig({ provider: "ollama-cloud", baseUrl: `${stub.url}/v1`, model: "gpt-oss:120b" });
    expect(saved.hasKey).toBe(true);
    const cleared = clearProviderKey("ollama-cloud");
    expect(cleared.hasKey).toBe(false);
    expect(fs.readFileSync(configFile(), "utf8")).not.toContain(CLOUD_KEY);
  });

  it("works for Ollama local without any key and detects models from /api/tags", async () => {
    const saved = saveModelConfig({ provider: "ollama-local", baseUrl: stub.url, model: "qwen2.5-coder:7b" });
    expect(saved.configured).toBe(true);
    expect(saved.requiresKey).toBe(false);
    expect(saved.hasKey).toBe(false);
    const models = await listProviderModels({ provider: "ollama-local" });
    expect(models.models).toEqual(["llama3.2:3b", "qwen2.5-coder:7b"]);
    const result = await testProviderConnection({ provider: "ollama-local", model: "qwen2.5-coder:7b" });
    expect(result.ok).toBe(true);
    const bundle = requireProvider();
    expect(bundle.providerId).toBe("ollama-local");
    expect(bundle.model).toBe("qwen2.5-coder:7b");
  });
});
