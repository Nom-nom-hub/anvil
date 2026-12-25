import { useEffect, useState } from "react";
import type { AddToolState } from "./api";
import { api, post } from "./api";
import { Icon } from "./highlight";

export interface AddToolPanelProps {
  slug: string;
  open: boolean;
  sentence: string;
  onSentenceChange: (value: string) => void;
  state: AddToolState | null;
  busy: "make" | "save" | null;
  error: string | null;
  onMake: () => void;
  onSave: () => void;
}

/** Short panel that asks for one sentence and shows the staged new tool before Save. */
export function AddToolPanel({ slug, open, sentence, onSentenceChange, state, busy, error, onMake, onSave }: AddToolPanelProps) {
  const pending = state?.pending ?? null;
  const last = state?.last ?? null;
  return (
    <div className="use-panel add-panel" id="addToolPanel" hidden={!open}>
      <div className="card">
        <div className="card-h">
          <Icon name="plus" />
          Add a tool
          <span className="sub">{slug}</span>
        </div>
        <div className="card-b">
          <p className="use-lead">Describe the new tool in one sentence. Anvil asks the model for one new tool file, checks it in a staging folder, and keeps the old files until you save.</p>
          <label className="label" htmlFor="addToolSentence">
            What should the new tool do?
          </label>
          <textarea
            id="addToolSentence"
            className="add-sentence"
            rows={2}
            spellCheck={false}
            value={sentence}
            placeholder="look up a city's current weather"
            onChange={(event) => onSentenceChange(event.target.value)}
          />
          <div className="try-actions add-actions">
            <button className="btn pri sm" id="addToolMakeBtn" type="button" onClick={onMake} disabled={busy !== null}>
              {busy === "make" ? "Writing the tool…" : "Write the tool"}
            </button>
            {busy === "make" ? <span className="small">The model is writing one tool file. The live server is not changed.</span> : null}
          </div>
          {error ? (
            <div className="use-line bad" id="addToolError">
              {error}
            </div>
          ) : null}
          {pending ? (
            <>
              <div className="use-line ok" id="addToolPendingLine">
                {pending.line}
              </div>
              <div className={`use-line ${pending.missingKey ? "warn" : "ok"}`} id="addToolCallLine">
                {pending.callLine}
              </div>
              <div className="use-sub">
                {pending.file} · version {pending.beforeVersion} to {pending.afterVersion}
              </div>
              <div className="try-actions add-actions">
                <button className="btn pri sm" id="addToolSaveBtn" type="button" onClick={onSave} disabled={busy !== null}>
                  {busy === "save" ? "Saving…" : "Save tool"}
                </button>
                {busy === "save" ? <span className="small">Writing the new tool, the registry and the version bump.</span> : null}
              </div>
            </>
          ) : last ? (
            <>
              <div className={`use-line ${last.ok ? "ok" : "bad"}`} id="addToolLastLine">
                {last.line}
              </div>
              {last.callLine ? (
                <div className={`use-line ${last.missingKey ? "warn" : "ok"}`} id="addToolCallLine">
                  {last.callLine}
                </div>
              ) : null}
            </>
          ) : busy === null ? (
            <div className="use-placeholder" id="addToolPlaceholder">
              Write one sentence and press Write the tool. Nothing changes until you press Save tool.
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

export interface AddToolControlsProps {
  slug: string;
}

/** The Add a tool button and its panel. The panel loads any pending staged tool for this server. */
export function AddToolControls({ slug }: AddToolControlsProps) {
  const [open, setOpen] = useState(false);
  const [sentence, setSentence] = useState("");
  const [state, setState] = useState<AddToolState | null>(null);
  const [busy, setBusy] = useState<"make" | "save" | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setOpen(false);
    setSentence("");
    setState(null);
    setBusy(null);
    setError(null);
    let cancelled = false;
    api<AddToolState>(`/api/servers/${slug}/add-tool`)
      .then((loaded) => {
        if (!cancelled) setState(loaded);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [slug]);

  const makeTool = async (): Promise<void> => {
    if (busy) return;
    const text = sentence.trim();
    if (text.length < 8) {
      setError("Describe the new tool in one sentence first.");
      return;
    }
    setBusy("make");
    setError(null);
    try {
      const result = await post<AddToolState>(`/api/servers/${slug}/add-tool`, { sentence: text });
      setState(result);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "The new tool could not be written.");
    } finally {
      setBusy(null);
    }
  };

  const saveTool = async (): Promise<void> => {
    if (busy) return;
    setBusy("save");
    setError(null);
    try {
      const result = await post<AddToolState>(`/api/servers/${slug}/add-tool/save`, {});
      setState(result);
      // Reload the page so the Tools page shows the rebuilt server and the "new" mark.
      if (typeof window !== "undefined") window.location.reload();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "The new tool could not be saved.");
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      <button className="btn sm" id="addToolBtn" type="button" aria-expanded={open} aria-controls="addToolPanel" onClick={() => setOpen((value) => !value)}>
        <Icon name="plus" />
        {open ? "Close" : "Add a tool"}
      </button>
      <AddToolPanel
        slug={slug}
        open={open}
        sentence={sentence}
        onSentenceChange={(value) => {
          setSentence(value);
          setError(null);
        }}
        state={state}
        busy={busy}
        error={error}
        onMake={() => void makeTool()}
        onSave={() => void saveTool()}
      />
    </>
  );
}
