import { useState } from "react";
import type { ServerMeta } from "../api";
import { timeAgo } from "../api";
import { Icon } from "../highlight";

export interface ServersScreenProps {
  servers: ServerMeta[];
  serversDir: string;
  onOpen: (slug: string) => void;
  onDelete: (slug: string) => Promise<void>;
  onNew: () => void;
}

function StatusPill({ status }: { status: ServerMeta["status"] }) {
  if (status === "ready") return <span className="pill ok"><i />Ready</span>;
  if (status === "needs_review") return <span className="pill warn"><i />Needs review</span>;
  return <span className="pill bad"><i />Failed</span>;
}

function serverPath(serversDir: string, slug: string): string {
  if (!serversDir) return `~/Anvil/servers/${slug}`;
  const sep = serversDir.includes("\\") && !serversDir.includes("/") ? "\\" : "/";
  const base = serversDir.endsWith("\\") || serversDir.endsWith("/") ? serversDir.slice(0, -1) : serversDir;
  return `${base}${sep}${slug}`;
}

export function ServersScreen({ servers, serversDir, onOpen, onDelete, onNew }: ServersScreenProps) {
  const [confirmSlug, setConfirmSlug] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const closeConfirm = () => {
    if (deleting) return;
    setConfirmSlug(null);
    setDeleteError(null);
  };

  const confirmDelete = async () => {
    if (!confirmSlug || deleting) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await onDelete(confirmSlug);
      setConfirmSlug(null);
    } catch (error) {
      setDeleteError(error instanceof Error ? error.message : "The server could not be deleted.");
    } finally {
      setDeleting(false);
    }
  };

  return (
    <section className="screen" id="scr-servers">
      <div className="card scroll">
        <div className="card-h">
          <Icon name="server" />
          Servers
          <span className="sub">stored locally · {serversDir || "~/Anvil/servers"}</span>
        </div>
        {servers.length === 0 ? (
          <div className="empty">
            <Icon name="server" />
            <b>No servers yet</b>
            <span>Describe what you want on New server, connect a model and press Build. Built servers are listed here from disk.</span>
            <button className="btn pri sm" type="button" onClick={onNew}>
              <Icon name="plus" />
              New server
            </button>
          </div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Server</th>
                  <th>Status</th>
                  <th>Tools</th>
                  <th>Tests</th>
                  <th>Last build</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {servers.map((server) => {
                  const tests = server.tests;
                  const testsText = tests ? `${tests.passed} / ${tests.total}` : "–";
                  const testsColor = tests ? (tests.ok ? "var(--green)" : tests.passed > 0 ? "var(--amber)" : "var(--red)") : "var(--dim)";
                  return (
                    <tr key={server.slug}>
                      <td>
                        <div className="nm">
                          {server.slug} <small>{server.packageName}</small>
                        </div>
                      </td>
                      <td>
                        <StatusPill status={server.status} />
                      </td>
                      <td className="mono">{server.tools.length}</td>
                      <td className="mono" style={{ color: testsColor }}>
                        {testsText}
                      </td>
                      <td className="mono" title={new Date(server.lastBuildAt).toLocaleString()}>
                        {timeAgo(server.lastBuildAt)}
                      </td>
                      <td style={{ textAlign: "right" }}>
                        <div className="row-actions">
                          <button className="btn sm ghost" type="button" onClick={() => onOpen(server.slug)}>
                            Open
                          </button>
                          <button
                            className="btn sm ghost danger"
                            type="button"
                            aria-label={`Delete ${server.slug}`}
                            onClick={() => {
                              setDeleteError(null);
                              setConfirmSlug(server.slug);
                            }}
                          >
                            Delete
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {confirmSlug ? (
        <div className="modal-back" role="presentation" onClick={closeConfirm}>
          <div className="modal" role="dialog" aria-modal="true" aria-labelledby="deleteTitle" onClick={(event) => event.stopPropagation()}>
            <b id="deleteTitle">Delete {confirmSlug}?</b>
            <p>
              This removes the folder <code>{serverPath(serversDir, confirmSlug)}</code> and every file inside it from your Anvil data folder.
              This cannot be undone.
            </p>
            {deleteError ? <div className="modal-err">{deleteError}</div> : null}
            <div className="modal-actions">
              <button className="btn sm ghost" type="button" onClick={closeConfirm} disabled={deleting}>
                Cancel
              </button>
              <button className="btn sm danger-solid" id="confirmDelete" type="button" onClick={() => void confirmDelete()} disabled={deleting}>
                {deleting ? "Deleting…" : "Delete folder"}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}
