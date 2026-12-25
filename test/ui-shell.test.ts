import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Static checks for the app frame: one real Windows title bar, no sidebar,
// one plain-text toolbar row, and a maximized window that ships templates.
const root = path.resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
const read = (rel: string): string => fs.readFileSync(path.join(root, rel), "utf8");

const app = read("web/src/App.tsx");
const css = read("web/src/styles.css") + "\n" + read("web/src/ui.css");
const shell = read("web/public/shell.html");
const buildScreen = read("web/src/screens/BuildScreen.tsx");
const connectScreen = read("web/src/screens/ConnectScreen.tsx");
const testsScreen = read("web/src/screens/TestsScreen.tsx");
const shipScreen = read("web/src/screens/ShipScreen.tsx");
const serversScreen = read("web/src/screens/ServersScreen.tsx");
const tauri = JSON.parse(read("src-tauri/tauri.conf.json")) as {
  version: string;
  app: { windows: Array<{ title: string; maximized?: boolean; decorations?: boolean; url?: string }> };
  bundle: { resources: string[] };
};
const pkg = JSON.parse(read("package.json")) as { version: string };

describe("desktop app frame", () => {
  it("draws no fake title bar and no sidebar", () => {
    expect(app).not.toMatch(/className=["']titlebar/);
    expect(app).not.toMatch(/tb-controls|tb-title|side-foot|model-chip|nav-btn|className=["']side["']/);
    expect(app).not.toMatch(/<aside/);
    expect(app).not.toMatch(/title=["'](Minimize|Maximize|Close)["']/);
    expect(app).not.toMatch(/-webkit-app-region/);
    expect(css).not.toMatch(/\.titlebar\b|\.tb-controls\b|\.nav-btn\b|\.side-foot\b|\.model-chip\b|\.topbar\b/);
    expect(css).not.toMatch(/\.side\{|\.nav\{/);
    expect(css).not.toMatch(/-webkit-app-region/);
  });

  it("fills the window with a flat frame, not a floating website card", () => {
    const win = css.match(/\.win\{[^}]*\}/)?.[0] ?? "";
    expect(win).toContain("inset:0");
    expect(win).not.toContain("border-radius");
    expect(win).not.toContain("box-shadow");
  });

  it("has one compact toolbar row with all six plain-text tabs and the engine status", () => {
    expect(app).toContain('className="toolbar"');
    expect(app).toContain('className="nav-tabs"');
    expect(app).toContain('aria-label="Main navigation"');
    expect(app).toContain('className="engine"');
    for (const label of ["New server", "Servers", "Tools", "Inspector & tests", "Package", "Model API"]) {
      expect(app).toContain(`label: "${label}"`);
    }
    expect(app).toMatch(/Ready ·|Not tested ·|Backend offline|Starting…/);
    expect(css).toMatch(/\.toolbar\{/);
    expect(css).toMatch(/\.nav-tab\.on\{[^}]*border-bottom-color:var\(--accent\)/);
    expect(css).toMatch(/\.nav-tabs\{[^}]*overflow-x:auto/);
    // The segmented-control `.tabs` class used by screens must stay free for its own rule.
    expect(app).not.toMatch(/className="tabs"/);
  });

  it("sets the real OS window title per page and not a drawn bar", () => {
    expect(app).toContain('document.title = title');
    expect(app).toContain('invoke?.("set_window_title"');
    expect(app).toContain('build: "Anvil — new server"');
    expect(app).toContain('servers: "Anvil — servers"');
    expect(app).toContain('connect: "Anvil — model API"');
    expect(shell).toContain("<title>Anvil</title>");
    expect(shell).not.toMatch(/titlebar|tb-controls|Minimize|Maximize|drag/i);
  });

  it("keeps the real OS frame, opens maximized and uses the same window for the startup screen", () => {
    expect(tauri.app.windows).toHaveLength(1);
    const win = tauri.app.windows[0];
    expect(win.title).toBe("Anvil");
    expect(win.maximized).toBe(true);
    expect(win.decorations).not.toBe(false);
    expect(win.url).toBe("shell.html");
  });

  it("lets the local app page on 127.0.0.1 set the real window title", () => {
    const build = read("src-tauri/build.rs");
    for (const command of ["retry_start", "repair_start", "quit_app", "set_window_title"]) {
      expect(build).toContain(`"${command}"`);
    }
    const local = JSON.parse(read("src-tauri/capabilities/default.json")) as { local: boolean; permissions: string[] };
    expect(local.local).toBe(true);
    expect(local.permissions).toEqual(expect.arrayContaining(["allow-retry-start", "allow-repair-start", "allow-quit-app", "allow-set-window-title"]));
    expect(shell).toContain("window.__anvilRepair");
    expect(shell).toContain('window.__anvilInvoke("repair_start")');
    expect(shell).toContain(">Repair</button>");
    const remote = JSON.parse(read("src-tauri/capabilities/remote-app.json")) as {
      windows: string[];
      local: boolean;
      remote: { urls: string[] };
      permissions: string[];
    };
    expect(remote.windows).toContain("main");
    expect(remote.local).toBe(false);
    expect(remote.remote.urls).toContain("http://127.0.0.1:*");
    expect(remote.permissions).toContain("allow-set-window-title");
  });

  it("puts Run tests only on Inspector & tests and Export bundle only on Package", () => {
    const toolbar = app.slice(app.indexOf('<header className="toolbar">'), app.indexOf("</header>"));
    expect(toolbar).not.toContain("Run tests");
    expect(toolbar).not.toContain("Export bundle");
    expect(toolbar).not.toContain("Export .zip");
    expect(app).not.toContain('onClick={() => void runTests()}></button>');
    expect(testsScreen).toContain("Run tests");
    expect(testsScreen).toContain('id="runTestsBtn"');
    expect(shipScreen).toContain("Export bundle");
    expect(shipScreen).toContain('id="exportBundleBtn"');
    expect(buildScreen).not.toContain("Run tests");
    expect(buildScreen).not.toContain("Export bundle");
  });

  it("replaces the numbered steps and the production checklist with one live status line", () => {
    expect(buildScreen).not.toContain("PRODUCTION_CHECKS");
    expect(buildScreen).not.toContain("What \"production\" adds");
    expect(buildScreen).not.toContain('className="steps"');
    expect(buildScreen).toContain('id="buildStatus"');
    expect(buildScreen).toContain("buildStatusLine({ status, building, steps, feed })");
    expect(buildScreen).toContain('className="term-b feed"');
    expect(buildScreen).toContain('className="build-top"');
    expect(buildScreen).toContain('className="build-feed-panel"');
    expect(buildScreen.indexOf('className="build-top"')).toBeLessThan(buildScreen.indexOf('className="build-feed-panel"'));
    expect(buildScreen).toContain("Jump to latest");
    expect(buildScreen).toContain("id=\"buildStopBtn\"");
    expect(buildScreen).toContain("Working, {formatWorkingTime(workingFor)}");
    expect(css).toMatch(/\.build-status\{/);
    expect(css).not.toContain(".term-b.feed{height:288px");
    expect(css).toMatch(/#scr-build\.build-screen\{[^}]*display:flex[^}]*flex-direction:column/);
    expect(css).toMatch(/\.build-top\{[^}]*flex:1/);
    expect(css).toMatch(/\.build-feed-panel\{[^}]*flex:0 0 clamp\(320px,40vh,460px\)/);
    expect(css).toContain("@media (max-width:980px)");
    expect(css).toContain(".build-top{grid-template-columns:1fr;flex:1 1 34%;min-height:0}");
    expect(css).toContain(".build-feed-panel{flex:1 1 66%;min-height:0}");
  });

  it("checks for updates on launch and from Model API, and installs only after Update", () => {
    expect(app).toContain("useUpdater()");
    expect(app).toContain('id="updateBar"');
    expect(app).not.toMatch(/autoUpdate|installUpdateWithout/i);
    expect(connectScreen).toContain('id="checkUpdates"');
    expect(connectScreen).toContain("Check for updates");
    expect(connectScreen).toContain("<ModelPicker");
    expect(connectScreen).toContain('<Dropdown');
    expect(connectScreen).not.toContain("<datalist");
    expect(connectScreen).not.toContain('list="model-options"');
    expect(buildScreen).toContain('id="buildModel"');
    // The Inspector tool picker uses the same plain dropdown, not a native select.
    expect(testsScreen).toContain('id="inspTool"');
    expect(testsScreen).toContain("<Dropdown");
    expect(testsScreen).not.toMatch(/<select\b/);
    expect(read("web/src/updater.ts")).toContain('/api/update/status');
    expect(read("web/src/updater.ts")).toContain('invoke("quit_app")');
    expect(css).toMatch(/\.update-bar\{/);
    expect(css).toMatch(/\.dd-list\{/);
  });

  it("keeps server healing on the Servers page and shows the untrusted-output chip in the feed", () => {
    expect(serversScreen).toContain("Check this server");
    expect(serversScreen).toContain("Fix this server");
    expect(serversScreen).toContain("Save fix");
    expect(serversScreen).toContain("Undo fix");
    expect(serversScreen).toContain("Untrusted text in result");
    expect(buildScreen).toContain("Untrusted text in result");
    expect(read("web/src/api.ts")).toContain("untrusted?: boolean");
    expect(css).toMatch(/\.untrusted-chip\{/);
    expect(css).toMatch(/\.heal-row td\{/);
  });

  it("ships templates inside the server resources and keeps versions in step", () => {
    expect(tauri.bundle.resources).toContain("server/**/*");
    expect(tauri.bundle.resources).toContain("server/templates/**/*");
    expect(tauri.version).toBe(pkg.version);
    expect(read("src-tauri/Cargo.toml")).toContain(`version = "${pkg.version}"`);
    expect(read("src-tauri/build.rs")).toContain("embedded_templates");
    expect(read("src-tauri/build.rs")).toContain("include_bytes!");
    expect(read("src-tauri/src/lib.rs")).toContain("restore_templates");
  });
});
