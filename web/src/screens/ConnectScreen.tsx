import { useCallback, useEffect, useRef, useState } from "react";
import type { ProviderId, PublicConfig } from "../api";
import { api, post } from "../api";
import { Icon } from "../highlight";

export interface ConnectScreenProps {
  config: PublicConfig;
  onConfigChange: (config: PublicConfig) => void;
}

interface TestOutcome {
  ok: boolean;
  latencyMs: number;
  detail: string;
}

export function ConnectScreen({ config, onConfigChange }: ConnectScreenProps) {
  const defs = config.providers;
  const initialProvider: ProviderId = config.provider ?? "ollama-local";
  const initialDef = defs.find((def) => def.id === initialProvider) ?? defs[0];

  const [providerId, setProviderId] = useState<ProviderId>(initialProvider);
  const [baseUrl, setBaseUrl] = useState(config.baseUrl ?? initialDef.defaultBaseUrl);
  const [model, setModel] = useState(config.model ?? "");
  const [apiKey, setApiKey] = useState("");
  const [models, setModels] = useState<string[]>([]);
  const [modelsError, setModelsError] = useState<string | null>(null);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<TestOutcome | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const keyInputRef = useRef<HTMLInputElement>(null);

  const def = defs.find((item) => item.id === providerId) ?? defs[0];
  const savedHere = config.provider === providerId;

  const loadModels = useCallback(async (id: ProviderId, base: string) => {
    setModelsLoading(true);
    setModelsError(null);
    try {
      const result = await api<{ models: string[]; error?: string }>(`/api/provider/models?provider=${id}&baseUrl=${encodeURIComponent(base)}`);
      setModels(result.models);
      setModelsError(result.error ?? null);
      if (result.models.length > 0) setModel((previous) => previous || result.models[0]);
    } catch (error) {
      setModels([]);
      setModelsError(error instanceof Error ? error.message : "Could not list models.");
    } finally {
      setModelsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadModels(initialProvider, config.baseUrl ?? initialDef.defaultBaseUrl);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const selectProvider = (id: ProviderId) => {
    const nextDef = defs.find((item) => item.id === id) ?? defs[0];
    const useSaved = config.provider === id;
    const nextBase = useSaved ? (config.baseUrl ?? nextDef.defaultBaseUrl) : nextDef.defaultBaseUrl;
    setProviderId(id);
    setBaseUrl(nextBase);
    setModel(useSaved ? (config.model ?? "") : "");
    setApiKey("");
    setModels([]);
    setModelsError(null);
    setTestResult(null);
    setFormError(null);
    void loadModels(id, nextBase);
  };

  const save = async () => {
    if (saving || testing) return;
    setFormError(null);
    if (!model.trim()) {
      setFormError("Pick or type a model name first.");
      return;
    }
    const typedKey = apiKey.trim() || undefined;
    setSaving(true);
    try {
      const saved = await post<PublicConfig>("/api/config", { provider: providerId, baseUrl, model: model.trim(), apiKey: typedKey });
      onConfigChange(saved);
      setApiKey("");
    } catch (error) {
      setFormError(error instanceof Error ? error.message : "Could not save the configuration.");
      setSaving(false);
      return;
    }
    setSaving(false);
    // Saving runs one real minimal call so the status always reflects the saved config.
    await runTest(typedKey);
  };

  const runTest = async (keyOverride?: string) => {
    if (testing) return;
    setFormError(null);
    if (!model.trim()) {
      setFormError("Pick or type a model name first.");
      return;
    }
    setTesting(true);
    setTestResult(null);
    try {
      const key = keyOverride ?? (apiKey.trim() || undefined);
      const result = await post<TestOutcome>("/api/provider/test", { provider: providerId, baseUrl, model: model.trim(), apiKey: key });
      setTestResult(result);
      // The backend records the last test when it matches the saved config; refresh the sidebar chip.
      try {
        onConfigChange(await api<PublicConfig>("/api/config"));
      } catch {
        // Keep the previous config if the refresh fails.
      }
    } catch (error) {
      setFormError(error instanceof Error ? error.message : "The connection test could not run.");
    } finally {
      setTesting(false);
    }
  };

  const test = () => runTest();

  const savedLast = config.lastTest && savedHere && config.lastTest.model === model ? config.lastTest : null;
  const pill = testing
    ? { cls: "warn", text: "Testing…" }
    : testResult
      ? testResult.ok
        ? { cls: "ok", text: `Connected · ${testResult.latencyMs} ms` }
        : { cls: "bad", text: "Connection failed" }
      : savedLast
        ? savedLast.ok
          ? { cls: "ok", text: `Connected · ${savedLast.latencyMs} ms` }
          : { cls: "bad", text: "Connection failed" }
        : { cls: "", text: "Not tested yet" };
  const detail = testResult ? testResult.detail : savedLast ? savedLast.detail : null;
  const storageText =
    config.keyStorage === "keychain"
      ? "Your key is stored in the OS keychain (Windows Credential Manager on Windows, Keychain on macOS, Secret Service on Linux)."
      : "No OS keychain is reachable on this machine, so your key is stored in a private local file (~/Anvil/secrets.json, owner-only permissions). On Windows it goes to the Windows keychain.";

  return (
    <section className="screen" id="scr-connect">
      <div className="card">
        <div className="card-h">
          <Icon name="key" />
          Model API
          <span className="sub">your key, stored on this machine</span>
        </div>
        <div className="card-b">
          <div className="prov" id="provs">
            {defs.map((item) => (
              <button key={item.id} type="button" className={item.id === providerId ? "on" : ""} onClick={() => selectProvider(item.id)}>
                <b>{item.label}</b>
                {item.short}
              </button>
            ))}
          </div>
          <div className="frow">
            <div>
              <label className="label" htmlFor="apiKey">{def.keyLabel}</label>
              <input
                id="apiKey"
                ref={keyInputRef}
                type="password"
                autoComplete="off"
                spellCheck={false}
                disabled={!def.requiresKey}
                value={def.requiresKey ? apiKey : ""}
                onChange={(event) => setApiKey(event.target.value)}
                placeholder={
                  !def.requiresKey
                    ? "No key needed for Ollama local"
                    : savedHere && config.hasKey
                      ? `Saved in ${config.keyStorage === "keychain" ? "the OS keychain" : "local config"} — type a new key to replace it`
                      : def.keyLabel
                }
              />
            </div>
            <div>
              <label className="label" htmlFor="baseUrl">Base URL</label>
              <input id="baseUrl" type="text" spellCheck={false} value={baseUrl} onChange={(event) => setBaseUrl(event.target.value)} placeholder={def.defaultBaseUrl} />
            </div>
            <div>
              <label className="label" htmlFor="model">Builder model</label>
              <div className="input-row">
                <input id="model" type="text" list="model-options" spellCheck={false} value={model} onChange={(event) => setModel(event.target.value)} placeholder={def.modelPlaceholder} />
                <datalist id="model-options">
                  {models.map((name) => (
                    <option key={name} value={name} />
                  ))}
                </datalist>
                <button className="btn sm" type="button" onClick={() => void loadModels(providerId, baseUrl)} disabled={modelsLoading}>
                  {modelsLoading ? "Checking…" : "Refresh"}
                </button>
              </div>
              <div className={`field-note${modelsError ? " warn" : ""}`}>
                {modelsLoading
                  ? "Looking for models…"
                  : models.length > 0
                    ? `${models.length} model${models.length === 1 ? "" : "s"} found — pick one or type your own.`
                    : modelsError
                      ? `Auto-detect: ${modelsError}`
                      : "Type the model name."}
              </div>
            </div>
            <div>
              <label className="label">Key storage</label>
              <div className="note" style={{ padding: "9px 11px" }}>
                <Icon name={config.keyStorage === "keychain" ? "shield" : "key"} />
                <div>{config.keyStorage === "keychain" ? "OS keychain (Windows Credential Manager)" : "Private local file (no keychain here)"}</div>
              </div>
            </div>
          </div>
          <div style={{ display: "flex", gap: 10, alignItems: "center", marginBottom: 12, flexWrap: "wrap" }}>
            <button className="btn pri" id="testConn" type="button" onClick={() => void test()} disabled={testing || saving}>
              <Icon name="plug" />
              Test connection
            </button>
            <button className="btn" id="saveConn" type="button" onClick={() => void save()} disabled={saving || testing}>
              {saving ? "Saving…" : "Save & use"}
            </button>
            <span className={`pill ${pill.cls}`} id="connPill" title={detail ?? undefined}>
              <i />
              {pill.text}
            </span>
          </div>
          {detail && testResult ? (
            <div className={`field-note${testResult.ok ? "" : " warn"}`} style={{ marginTop: -4, marginBottom: 12 }}>
              {testResult.detail}
            </div>
          ) : null}
          {formError ? (
            <div className="field-note warn" style={{ marginTop: -4, marginBottom: 12 }}>
              {formError}
            </div>
          ) : null}
          <div className="note">
            <Icon name="shield" />
            <div>
              {storageText} It is sent only to the provider you pick. Anvil has no account and no cloud of its own. Keys are never logged and never written to the project files.
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
