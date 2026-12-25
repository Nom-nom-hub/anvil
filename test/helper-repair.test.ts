import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fixProject } from "../src/server/build/agent.js";
import { buildWriteSystemPrompt, FIX_SYSTEM_PROMPT } from "../src/server/build/prompts.js";
import { checkGeneratedToolSet, formatToolSetIssues, repairHelperMisuse } from "../src/server/build/source-check.js";
import { FakeProvider, assistantText, assistantToolCalls } from "../src/server/providers/fake.js";
import { STRIPE_SPEC } from "./support/scripted-builder.js";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-helper-"));
  tempDirs.push(dir);
  return dir;
}

function writeFile(dir: string, rel: string, content: string): void {
  const target = path.join(dir, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, "utf8");
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("tool prompt helper contract", () => {
  it("states the exact readLocalFile signature, object shape, .content rule and worked example", () => {
    const prompt = buildWriteSystemPrompt();
    expect(prompt).toContain("readLocalFile(relativePath: string, maxChars = 8000): { path: string; content: string; truncated: boolean }");
    expect(prompt).toContain("It returns an object, NOT a string. Always read the file text through .content.");
    expect(prompt).toContain('const { content } = readLocalFile("data/notes.json", 8000); const data = JSON.parse(content);');
    expect(prompt).toMatch(/readLocalFile\("data\/notes\.txt"\)\.split\("[^"]*"\) is wrong; readLocalFile\("data\/notes\.txt"\)\.content\.split\("[^"]*"\) is right\./);
    // Other scaffold helpers are stated with their exact signatures too.
    expect(prompt).toContain("import { defineTool } from");
    expect(prompt).toContain("request<T = unknown>(options: HttpRequestOptions): Promise<T>");
    expect(prompt).toContain("executeTool(definition: ToolDefinition, rawArgs: unknown, ctx: ToolContext)");
    expect(prompt).toContain("parseRetryAfter(value: string | null): number | undefined");
    expect(prompt).toContain("readSecret(name: string): string | undefined");
    expect(prompt).toContain("redactString(input: string, secrets?: Array<string | undefined | null>): string");
    expect(prompt).toContain("createMcpServer(ctx?: ToolContext): McpServer");

    expect(FIX_SYSTEM_PROMPT).toContain("readLocalFile(relativePath: string, maxChars = 8000): { path: string; content: string; truncated: boolean } returns an object, not a string");
  });
});

describe("direct helper misuse repair and set-wide check", () => {
  it("adds .content directly for known misuse without touching valid object uses", () => {
    const dir = tempDir();
    writeFile(
      dir,
      "src/tools/search_notes.ts",
      `import { readLocalFile } from "../local.js";

const raw = readLocalFile("data/notes.json");
const parsed = JSON.parse(raw);
const shown = \`notes: \${raw}\`;
const text = readLocalFile("data/notes.txt").trim();
const lines = readLocalFile("data/notes.txt").split("\\n");
const explicit: string = readLocalFile("data/notes.json");
const ok = readLocalFile("data/notes.json").content.trim();
const info = readLocalFile("data/notes.json");
const pathOnly = info.path;
export { parsed, shown, text, lines, explicit, ok, pathOnly };
`,
    );

    const repairs = repairHelperMisuse(dir);
    expect(repairs.length).toBeGreaterThan(0);
    expect(repairs.every((repair) => repair.path === "src/tools/search_notes.ts")).toBe(true);

    const updated = fs.readFileSync(path.join(dir, "src/tools/search_notes.ts"), "utf8");
    expect(updated).toContain("JSON.parse(raw.content)");
    expect(updated).toContain("${raw.content}");
    expect(updated).toContain('readLocalFile("data/notes.txt").content.trim()');
    expect(updated).toContain('readLocalFile("data/notes.txt").content.split("\\n")');
    expect(updated).toContain('const explicit: string = readLocalFile("data/notes.json").content;');
    expect(updated).toContain('readLocalFile("data/notes.json").content.trim()');
    expect(updated).toContain("info.path");
    expect(updated).not.toContain("JSON.parse(raw)");
    expect(updated).not.toContain(".content.content");
    expect(checkGeneratedToolSet(dir)).toEqual([]);
  });

  it("catches indirect readLocalFile misuse as a set-wide TS2345 issue before verification", () => {
    const dir = tempDir();
    writeFile(
      dir,
      "src/tools/indirect.ts",
      `import { readLocalFile } from "../local.js";

function packageText(raw: string): string {
  return raw;
}

const packageFile = readLocalFile("package.json");
const text = packageText(packageFile);
export const length = text.length;
`,
    );

    expect(repairHelperMisuse(dir)).toEqual([]);
    const issues = checkGeneratedToolSet(dir);
    expect(issues).toHaveLength(1);
    expect(issues[0]?.file).toBe("src/tools/indirect.ts");
    expect(issues[0]?.message).toContain("error TS2345");
    expect(issues[0]?.message).toContain("{ path: string; content: string; truncated: boolean; }");
    expect(formatToolSetIssues(issues)).toMatch(/^src\/tools\/indirect\.ts\(\d+,\d+\): error TS2345:/);
  });
});

describe("two-call fix step", () => {
  it("continues a read-only fix reply in the same fix step, shows the file content and error, then accepts the write", async () => {
    const dir = tempDir();
    writeFile(dir, "src/local.ts", `export function readLocalFile(relativePath: string, maxChars = 8000): { path: string; content: string; truncated: boolean } {\n  return { path: relativePath, content: "x", truncated: false };\n}\n`);
    writeFile(dir, "src/tools/example.ts", `export const value = "broken";\n`);

    let fixCalls = 0;
    const provider = new FakeProvider((request) => {
      const system = request.messages[0]?.content ?? "";
      if (!system.includes("failed verification")) return assistantText("ok");
      fixCalls += 1;
      if (fixCalls === 1) {
        return assistantToolCalls([{ id: "read_local", name: "read_file", args: { path: "src/local.ts" } }]);
      }
      return assistantToolCalls([
        { id: "write_example", name: "write_file", args: { path: "src/tools/example.ts", content: "export const value = 2;\n" } },
      ]);
    });

    const writes: Array<{ path: string; content: string }> = [];
    const feedback = "src/tools/example.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'.";
    const changed = await fixProject(
      provider,
      "fake-builder",
      STRIPE_SPEC,
      dir,
      feedback,
      (rel, content) => {
        writes.push({ path: rel, content });
        writeFile(dir, rel, content);
      },
      () => undefined,
      () => undefined,
    );

    expect(changed).toBe(1);
    expect(provider.calls).toHaveLength(2);
    expect(writes).toEqual([{ path: "src/tools/example.ts", content: "export const value = 2;\n" }]);
    expect(fs.readFileSync(path.join(dir, "src/tools/example.ts"), "utf8")).toBe("export const value = 2;\n");

    const second = provider.calls[1]!;
    expect(second.tools?.map((tool) => tool.name)).toEqual(["write_file"]);
    const readResult = second.messages.find((message) => message.role === "tool" && message.name === "read_file");
    expect(readResult && readResult.role === "tool" ? readResult.content : "").toContain("export function readLocalFile");
    expect(readResult && readResult.role === "tool" ? readResult.content : "").toContain("truncated: boolean");
    const retryPrompt = second.messages.filter((message) => message.role === "user").at(-1);
    expect(retryPrompt && retryPrompt.role === "user" ? retryPrompt.content : "").toContain("Your last reply did not change any file");
    expect(retryPrompt && retryPrompt.role === "user" ? retryPrompt.content : "").toContain("Type 'string' is not assignable to type 'number'");
    expect(second.messages.some((message) => message.role === "user" && message.content.includes("CURRENT FILES"))).toBe(true);
  });

  it("retries an empty fix once with the file contents and exact error, then returns zero and stops", async () => {
    const dir = tempDir();
    writeFile(dir, "src/tools/example.ts", `export const value = "broken";\n`);

    const provider = new FakeProvider(() => assistantText("I did not change anything."));
    const feedback = "src/tools/example.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'.";
    const changed = await fixProject(
      provider,
      "fake-builder",
      STRIPE_SPEC,
      dir,
      feedback,
      () => undefined,
      () => undefined,
      () => undefined,
    );

    expect(changed).toBe(0);
    expect(provider.calls).toHaveLength(2);
    const second = provider.calls[1]!;
    const retryPrompt = second.messages.filter((message) => message.role === "user").at(-1);
    const retryText = retryPrompt && retryPrompt.role === "user" ? retryPrompt.content : "";
    expect(retryText).toContain("Type 'string' is not assignable to type 'number'");
    expect(retryText).toContain("src/tools/example.ts");
    const firstUser = second.messages.find((message) => message.role === "user");
    expect(firstUser && firstUser.role === "user" ? firstUser.content : "").toContain('export const value = "broken";');
    expect(second.messages.some((message) => message.role === "user" && message.content.includes("CURRENT FILES"))).toBe(true);
  });
});
