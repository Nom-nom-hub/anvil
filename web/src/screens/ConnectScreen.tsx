import { useCallback, useEffect, useRef, useState } from "react";
import type { ProviderId, PublicConfig } from "../api";
import { api, post } from "../api";
import { Dropdown, ModelPicker } from "../Dropdown";
import { Icon } from "../highlight";
import { formatBytes, updatePercent, type Updater } from "../updater";

export interface ConnectScreenProps {
  config: PublicConfig;
  onConfigChange: (config: PublicConfig) => void;
  updater: Updater;
}

interface TestOutcome {
  ok: boolean;
  latencyMs: number;
  detail: string;
}

export function ConnectScreen({ config, onConfigChange, updater }: ConnectScreenProps) {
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

  // Picking a model saves it right away when the provider already has its key, so the
  // choice is still there after a restart and the next build uses it. Without a saved
  // key the pick stays in the field and "Save & use" stores it together with the key.
  const pickModel = (nextModel: string) => {
    setModel(nextModel);
    if (!nextModel.trim()) return;
    if (def.requiresKey && !(savedHere && config.hasKey)) return;
    setFormError(null);
    void post<PublicConfig>("/api/config", { provider: providerId, baseUrl, model: nextModel.trim() })
      .then((saved) => {
        onConfigChange(saved);
      })
      .catch((error: unknown) => {
        setFormError(error instanceof Error ? error.message : "Could not save the model.");
      });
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
      // The backend records the last test when it matches the saved config; refresh the toolbar status.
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

  // Update status shown in the Updates card.
  const info = updater.info;
  const ustatus = updater.status;
  let updateLine = "";
  if (ustatus?.state === "downloading") {
    updateLine = `Downloading Anvil ${ustatus.version ?? info?.latest ?? ""}… ${updatePercent(ustatus)}%`;
  } else if (ustatus?.state === "installing") {
    updateLine = `Installing Anvil ${ustatus.version ?? info?.latest ?? ""}… Anvil closes and reopens when it is done.`;
  } else if (ustatus?.state === "error") {
    updateLine = ustatus.error ?? "The update could not be downloaded.";
  } else if (info?.ok && info.available) {
    updateLine = `Anvil ${info.latest} is ready${info.size ? ` (${formatBytes(info.size)})` : ""}.`;
  }
  const updateText = updater.checkMessage ?? updateLine;

  return (
    <section className="screen" id="scr-connect">
      <div className="card">
        <div className="card-h">
          <Icon name="key" />
          Model API
          <span className="sub">your key, stored on this machine</span>
        </div>
        <div className="card-b">
          <div style={{ marginBottom: 12 }}>
            <label className="label" htmlFor="provider">Provider</label>
            <Dropdown
              id="provider"
              value={providerId}
              options={defs.map((item) => ({ value: item.id, label: item.label, hint: item.short }))}
              onChange={(next) => selectProvider(next as ProviderId)}
              ariaLabel="Provider"
            />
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
                <ModelPicker
                  id="model"
                  value={model}
                  options={models}
                  onType={setModel}
                  onPick={pickModel}
                  placeholder={def.modelPlaceholder}
                  emptyText={modelsLoading ? "Looking for models…" : modelsError ? "No models found — type a name" : "No models found"}
                />
                <button className="btn sm" type="button" onClick={() => void loadModels(providerId, baseUrl)} disabled={modelsLoading}>
                  {modelsLoading ? "Checking…" : "Refresh"}
                </button>
              </div>
              <div className={`field-note${modelsError ? " warn" : ""}`}>
                {modelsLoading
                  ? "Looking for models…"
                  : models.length > 0
                    ? `${models.length} model${models.length === 1 ? "" : "s"} found — pick one from the list or type your own.`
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

      <div className="card" id="updateCard" style={{ marginTop: 14 }}>
        <div className="card-h">
          <Icon name="box" />
          Updates
          <span className="sub">Anvil {updater.current ?? "…"}</span>
        </div>
        <div className="card-b">
          <div className="inline">
            <button className="btn sm" id="checkUpdates" type="button" onClick={() => void updater.check(true)} disabled={updater.checking}>
              {updater.checking ? "Checking…" : "Check for updates"}
            </button>
            {info?.ok && info.available && !ustatus ? (
              <button className="btn pri sm" id="cardUpdate" type="button" onClick={() => void updater.startUpdate()}>
                Update to {info.latest}
              </button>
            ) : null}
            {ustatus?.state === "downloading" ? (
              <button className="btn sm" type="button" onClick={() => void updater.cancelUpdate()}>
                Cancel
              </button>
            ) : null}
            {updateText ? (
              <span className="field-note" id="updateNote" style={{ marginTop: 0 }}>
                {updateText}
              </span>
            ) : null}
          </div>
        </div>
      </div>
    </section>
  );
}
