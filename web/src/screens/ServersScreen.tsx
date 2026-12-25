import type { ServerMeta } from "../api";
import { timeAgo } from "../api";
import { Icon } from "../highlight";

export interface ServersScreenProps {
  servers: ServerMeta[];
  serversDir: string;
  onOpen: (slug: string) => void;
  onNew: () => void;
}

function StatusPill({ status }: { status: ServerMeta["status"] }) {
  if (status === "ready") return <span className="pill ok"><i />Ready</span>;
  if (status === "needs_review") return <span className="pill warn"><i />Needs review</span>;
  return <span className="pill bad"><i />Failed</span>;
}

export function ServersScreen({ servers, serversDir, onOpen, onNew }: ServersScreenProps) {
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
                        <button className="btn sm ghost" type="button" onClick={() => onOpen(server.slug)}>
                          Open
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
}
