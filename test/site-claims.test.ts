import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CLAIMS } from "../web/src/claims";
import { DoesScreen } from "../web/src/screens/DoesScreen";

const root = path.resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
const read = (rel: string): string => fs.readFileSync(path.join(root, rel), "utf8");

describe("What this build does page", () => {
  it("gives every claim a Working or Not yet label and one short true line", () => {
    expect(CLAIMS.length).toBeGreaterThanOrEqual(30);
    for (const claim of CLAIMS) {
      expect(["Working", "Not yet"]).toContain(claim.label);
      expect(claim.title.trim().length).toBeGreaterThan(3);
      expect(claim.line.trim().length).toBeGreaterThan(20);
      expect(claim.line).not.toMatch(/revolutionary|seamless|production-grade|powerful|world-class/i);
    }
    expect(new Set(CLAIMS.map((claim) => claim.title)).size).toBe(CLAIMS.length);
  });

  it("marks the five checked gaps Not yet", () => {
    const byTitle = new Map(CLAIMS.map((claim) => [claim.title, claim]));
    expect(byTitle.get("Strict JSON schemas on inputs and outputs")?.label).toBe("Not yet");
    expect(byTitle.get("Briefs of any length")?.label).toBe("Not yet");
    expect(byTitle.get("Every file write with its path")?.label).toBe("Not yet");
    expect(byTitle.get("Time for each entry")?.label).toBe("Not yet");
    expect(byTitle.get("Checksums for each file")?.label).toBe("Not yet");
    expect(CLAIMS.filter((claim) => claim.label === "Not yet")).toHaveLength(5);
  });

  it("renders plain text with no table, tick boxes or icons", () => {
    const html = renderToStaticMarkup(createElement(DoesScreen));
    expect(html).toContain("What this build does");
    expect(html).toContain("The public site promises these things.");
    expect(html).toContain("Working");
    expect(html).toContain("Not yet");
    expect((html.match(/class="does-claim"/g) ?? []).length).toBe(CLAIMS.length);
    expect(html).not.toMatch(/<table|<svg|<input|type="checkbox"|âœ“|âœ”/);
  });

  it("is wired into the top toolbar as a plain text tab", () => {
    const app = read("web/src/App.tsx");
    expect(app).toContain('{ target: "does", label: "What this build does" }');
    expect(app).toContain('does: "Anvil â€” what this build does"');
    expect(app).toContain('screen === "does" ? <DoesScreen />');
    expect(app).toContain('label: "New server"');
  });

  it("does not repeat the Not yet promises on the other app screens", () => {
    const screens = ["BuildScreen", "ConnectScreen", "ServersScreen", "ShipScreen", "TestsScreen", "ToolsScreen"].map((name) =>
      read(`web/src/screens/${nameG7†’À¢“°¢f÷"†6öç7BFW‡Böb67&VVç2’°¢W‡V7B‡FW‡B’ææ÷BçFôÖF6‚‚ö÷WGWB66†VÖÇ66†VÖ2öâWfW'’–çWBæB÷WGWBö’“°¢W‡V7B‡FW‡B’ææ÷BçFôÖF6‚‚öç’ÆVæwF‡ÆV6‚VçG'’Föö·ÆWfW'’f–ÆRw&—FWÆ6†V6·7VÒö’“°¢Ð¢Ò“°§Ò“°