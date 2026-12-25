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

  it("marks the last two gaps Working too, so no claim stays Not yet", () => {
    const byTitle = new Map(CLAIMS.map((claim) => [claim.title, claim]));
    expect(byTitle.get("Strict JSON schemas on inputs and outputs")?.label).toBe("Working");
    expect(byTitle.get("Briefs of any length")?.label).toBe("Working");
    expect(byTitle.get("Strict JSON schemas on inputs and outputs")?.line).toContain("output schema");
    expect(byTitle.get("Briefs of any length")?.line).toContain("32 MB");
    expect(byTitle.get("Every file write with its path")?.label).toBe("Working");
    expect(byTitle.get("Time for each entry")?.label).toBe("Working");
    expect(byTitle.get("Checksums for each file")?.label).toBe("Working");
    expect(CLAIMS.filter((claim) => claim.label === "Not yet")).toHaveLength(0);
  });

  it("renders plain text with no table, tick boxes or icons", () => {
    const html = renderToStaticMarkup(createElement(DoesScreen));
    expect(html).toContain("What this build does");
    expect(html).toContain("The public site promises these things.");
    expect(html).toContain("Working");
    expect(html).toContain("Not yet");
    expect((html.match(/class="does-claim"/g) ?? []).length).toBe(CLAIMS.length);
    expect(html).not.toMatch(/<table|<svg|<input|type="checkbox"|✓|✔/);
  });

  it("is wired into the top toolbar as a plain text tab", () => {
    const app = read("web/src/App.tsx");
    expect(app).toContain('{ target: "does", label: "What this build does" }');
    expect(app).toContain('does: "Anvil — what this build does"');
    expect(app).toContain('screen === "does" ? <DoesScreen />');
    expect(app).toContain('label: "New server"');
  });

  it("does not repeat stale Not yet wording on the other app screens", () => {
    const screens = ["BuildScreen", "ConnectScreen", "ServersScreen", "ShipScreen", "TestsScreen", "ToolsScreen"].map((name) =>
      read(`web/src/screens/${name}.tsx`),
    );
    for (const text of screens) {
      expect(text).not.toMatch(/no output schema|refuses a request body over 8 MB|8000-character/i);
      expect(text).not.toContain("Not yet");
    }
  });
});
