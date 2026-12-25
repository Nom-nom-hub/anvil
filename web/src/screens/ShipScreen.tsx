import { useState } from "react";
import type { PackageData, ServerMeta } from "../api";
import { post } from "../api";
import { CopyButton, Icon, JsonBlock } from "../highlight";

export interface ShipScreenProps {
  meta: ServerMeta | null;
  pkg: PackageData | null;
  loading: boolean;
  onRefresh: () => Promise<void>;
  onGo: (screen: "servers" | "build") => void;
}

type Tab = "claude" | "cursor" | "vscode";
type PackKind = "npm" | "docker" | "zip";

interface PackState {
  kind: PackKind;
  ok: boolean;
  text: string;
  url?: string;
}

export function ShipScreen({ meta, pkg, loading, onRefresh, onGo }: ShipScreenProps) {
  const [tab, setTab] = useState<Tab>("claude");
  const [packing, setPacking] = useState<PackKind | null>(null);
  const [packState, setPackState] = useState<PackState | null>(null);

  if (!meta) {
    return (
      <section className="screen" id="scr-ship">
        <div className="card">
          <div className="empty">
            <Icon name="box" />
            <b>Nothing to package yet</b>
            <span>Build or open a server first. Connect snippets, release checks and exports are generated for that real project.</span>
            <div className="inline">
              <button className="btn sm" type="button" onClick={() => onGo("servers")}>
                Open Servers
              </button>
              <button className="btn pri sm" type="button" onClick={() => onGo("build")}>
                New server
              </button>
            </div>
          </div>
        </div>
      </section>
    );
  }

  const pack = async (kind: PackKind) => {
    if (packing) return;
    setPacking(kind);
    setPackState(null);
    try {
      if (kind === "zip") {
        // Direct download of the real zip built by the backend.
        window.location.href = `/api/servers/${meta.slug}/export`;
        setPackState({ kind, ok: true, text: `Exported ${meta.slug}.zip`, url: `/api/servers/${meta.slug}/export` });
        return;
      }
      const result = await post<{ kind: PackKind; fileName?: string; downloadUrl?: string; image?: string; fileCount?: number }>(`/api/servers/${meta.slug}/pack`, { kind });
      if (kind === "npm") setPackState({ kind, ok: true, text: `Built ${result.fileName}`, url: result.downloadUrl });
      else setPackState({ kind, ok: true, text: `Built image ${result.image}` });
      void onRefresh();
    } catch (error) {
      setPackState({ kind, ok: false, text: error instanceof Error ? error.message : "Packaging failed." });
    } finally {
      setPacking(null);
    }
  };

  const connectValue = pkg ? pkg.connect[tab] : null;
  const checks = pkg?.checks ?? [];
  const failing = checks.filter((check) => !check.ok).length;

  return (
    <section className="screen" id="scr-ship">
      <div className="ship3">
        <div className="card ship-c">
          <div className="ico"><Icon name="box" /></div>
          <h3>npm package</h3>
          <p>Typed Node package with a single binary entry. Works with stdio and HTTP.</p>
          <button className="btn sm" type="button" onClick={() => void pack("npm")} disabled={packing !== null}>
            {packing === "npm" ? "Packing…" : "Build tarball"}
          </button>
          {packState?.kind === "npm" ? (
            <div className={`note-line${packState.ok ? "" : " warn"}`}>
              {packState.text}
              {packState.url ? (
                <>
                  {" · "}
                  <a href={packState.url} style={{ color: "var(--accent)" }}>Download</a>
                </>
              ) : null}
            </div>
          ) : pkg?.npmTarball ? (
            <div className="note-line">
              Built: <a href={`/api/servers/${meta.slug}/artifacts/${encodeURIComponent(pkg.npmTarball)}`} style={{ color: "var(--accent)" }}>{pkg.npmTarball}</a>
            </div>
          ) : null}
        </div>
        <div className="card ship-c">
          <div className="ico"><Icon name="server" /></div>
          <h3>Docker image</h3>
          <p>Small pinned image, non-root user, health check on /healthz.</p>
          <button className="btn sm" type="button" onClick={() => void pack("docker")} disabled={packing !== null || !pkg?.dockerAvailable}>
            {packing === "docker" ? "Building image…" : "Build image"}
          </button>
          {packState?.kind === "docker" ? <div className={`note-line${packState.ok ? "" : " warn"}`}>{packState.text}</div> : null}
          {!loading && pkg && !pkg.dockerAvailable && packState?.kind !== "docker" ? (
            <div className="note-line warn">Docker is not on PATH on this machine. The Dockerfile is in the project folder and is ready for a machine with Docker.</div>
          ) : null}
        </div>
        <div className="card ship-c">
          <div className="ico"><Icon name="plug" /></div>
          <h3>Project bundle</h3>
          <p>One zip of the built project: sources, tests, docs, dist and lockfile.</p>
          <button className="btn sm" id="exportBundleBtn" type="button" onClick={() => void pack("zip")} disabled={packing !== null}>
            {packing === "zip" ? "Exporting…" : "Export bundle"}
          </button>
          {packState?.kind === "zip" ? <div className="note-line">{packState.text}</div> : null}
        </div>
      </div>

      <div className="twocol">
        <div className="card">
          <div className="card-h">
            <Icon name="plug" />
            Connect a client
            <span className="sub">{meta.slug}</span>
          </div>
          <div className="card-b">
            <div className="tabs" id="clientTabs">
              <button className={tab === "claude" ? "on" : ""} type="button" onClick={() => setTab("claude")}>Claude Desktop</button>
              <button className={tab === "cursor" ? "on" : ""} type="button" onClick={() => setTab("cursor")}>Cursor</button>
              <button className={tab === "vscode" ? "on" : ""} type="button" onClick={() => setTab("vscode")}>VS Code</button>
            </div>
            <div className="tabpane">
              {connectValue ? (
                <div className="code-wrap">
                  <JsonBlock value={connectValue} />
                  <CopyButton text={JSON.stringify(connectValue, null, 2)} />
                </div>
              ) : (
                <div className="tree-placeholder">{loading ? "Building snippets from the project on disk…" : "Snippets are not available for this server yet."}</div>
              )}
            </div>
            {pkg?.connect.note ? (
              <div className="note" style={{ marginTop: 12 }}>
                <Icon name="shield" />
                <div>{pkg.connect.note}</div>
              </div>
            ) : null}
          </div>
        </div>
        <div className="card">
          <div className="card-h">
            <Icon name="shield" />
            Release checks
            <span className={`sub${checks.length === 0 ? "" : failing === 0 ? " green" : " amber"}`}>
              {loading && checks.length === 0 ? "checking…" : checks.length === 0 ? "not checked" : failing === 0 ? "all green" : `${failing} need${failing === 1 ? "s" : ""} attention`}
            </span>
          </div>
          <div className="card-b checks">
            {checks.length === 0 ? (
              <div><span>Release checks appear here after Anvil inspects the built project.</span></div>
            ) : (
              checks.map((check) => (
                <div key={check.label}>
                  <Icon name={check.ok ? "check" : "warn"} className={check.ok ? "" : "bad"} />
                  {check.label}
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
