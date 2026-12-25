import { CLAIM_GROUPS, CLAIMS } from "../claims";

/** Plain read-only page: each site claim in owner words with a Working or Not yet label. */
export function DoesScreen() {
  const working = CLAIMS.filter((claim) => claim.label === "Working").length;
  const notYet = CLAIMS.length - working;
  return (
    <section className="screen" id="scr-does">
      <div className="card does-card">
        <div className="card-h">
          What this build does
          <span className="sub">
            {working} Working Â· {notYet} Not yet
          </span>
        </div>
        <div className="card-b">
          <p className="does-lead">The public site promises these things. This page says what Anvil really does in this build.</p>
          {CLAIM_GROUPS.map((group) => (
            <div className="does-group" key={group.title}>
              <h3>{group.title}</h3>
              <ul className="does-list">
                {group.claims.map((claim) => (
                  <li className="does-claim" key={claim.title}>
                    <div className="does-head">
                      <span className="does-title">{claim.title}</span>
                      <span className={`does-label ${claim.label === "Working" ? "ok" : "not-yet"}`}>{claim.label}</span>
                    </div>
                    <p>~£laim.line}</p>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
