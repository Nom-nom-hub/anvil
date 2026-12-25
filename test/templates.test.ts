import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  LOCAL_FILE_ERROR_MESSAGE,
  REQUIRED_TEMPLATE_FILES,
  TEMPLATE_MISSING_MESSAGE,
  TemplateFileError,
  listFilesRecursive,
  plainBuildError,
  readTemplateFile,
  resolveTemplatesDir,
  templatesHealth,
} from "../src/server/build/templates.js";

const repoRoot = path.resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
const tempDirs: string[] = [];

function makeTemp(label: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `anvil-templates-${label}-`));
  tempDirs.push(dir);
  return dir;
}

function writeFile(file: string, text = "x"): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
}

/** Real path of a folder: on Windows the temp path may use an 8.3 short name (RUNNER~1). */
function realDir(dir: string): string {
  return fs.realpathSync.native(dir);
}

/** Fake bundled layout: <root>/server/dist-server/server/build/templates.js; returns its file URL. */
function fakeServerModule(root: string): string {
  const moduleFile = path.join(root, "server", "dist-server", "server", "build", "templates.js");
  writeFile(moduleFile, "// fake compiled module\n");
  return pathToFileURL(moduleFile).href;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

describe("project template resolution", () => {
  it("finds the repo templates folder from the server code, not from the working folder", () => {
    const cwd = process.cwd();
    const elsewhere = makeTemp("cwd");
    try {
      process.chdir(elsewhere);
      const dir = resolveTemplatesDir();
      expect(dir).toBe(path.join(repoRoot, "templates"));
      expect(fs.existsSync(path.join(dir, "project", "vitest.config.ts"))).toBe(true);
    } finally {
      process.chdir(cwd);
    }
  });

  it("resolves the bundled layout server/dist-server/server/build -> server/templates", () => {
    const root = makeTemp("bundled");
    const href = fakeServerModule(root);
    writeFile(path.join(root, "server", "templates", "example-tool.ts"));
    writeFile(path.join(root, "server", "templates", "project", "vitest.config.ts"));
    // The resolver returns the real path, so compare with the real path of the temp folder.
    const expected = realDir(path.join(root, "server", "templates"));
    expect(resolveTemplatesDir(href)).toBe(expected);
    expect(readTemplateFile(path.join("project", "vitest.config.ts"), href)).toBe("x");
    const health = templatesHealth(href);
    expect(health.ok).toBe(true);
    expect(health.path).toBe(expected);
    expect(health.files).toBe(2);
    expect(health.missing).toEqual([]);
  });

  it("reads the real project templates and lists the full tree", () => {
    const dir = resolveTemplatesDir();
    expect(readTemplateFile(path.join("project", "vitest.config.ts"))).toContain("defineConfig");
    const files = listFilesRecursive(dir);
    expect(files).toContain("example-tool.ts");
    expect(files).toContain("project/vitest.config.ts");
    expect(files.length).toBeGreaterThanOrEqual(19);
    const health = templatesHealth();
    expect(health.ok).toBe(true);
    expect(health.path).toBe(dir);
    expect(health.files).toBe(files.length);
    expect(health.missing).toEqual([]);
  });

  it("reports missing template files without throwing", () => {
    const root = makeTemp("missing");
    const href = fakeServerModule(root);
    writeFile(path.join(root, "server", "templates", "project", "vitest.config.ts"));
    const health = templatesHealth(href);
    expect(health.ok).toBe(false);
    expect(health.files).toBe(1);
    expect(health.missing).toEqual(["example-tool.ts"]);
  });

  it("throws a plain TemplateFileError with the path only in filePath", () => {
    const root = makeTemp("error");
    const href = fakeServerModule(root);
    let caught: unknown;
    try {
      readTemplateFile(path.join("project", "vitest.config.ts"), href);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(TemplateFileError);
    const error = caught as TemplateFileError;
    expect(error.message).toContain("project/vitest.config.ts");
    expect(error.message).toContain("missing from the install");
    expect(error.message).toContain("Press Repair");
    expect(error.message).not.toContain("ENOENT");
    expect(error.message).not.toContain(root);
    expect(error.relativePath).toBe("project/vitest.config.ts");
    expect(error.code).toBe("ENOENT");
    expect(error.filePath).toContain(path.join("server", "templates", "project", "vitest.config.ts"));
    const plain = plainBuildError(error);
    expect(plain.message).toBe(error.message);
    expect(plain.message).not.toContain(root);
    expect(plain.detail).toContain("vitest.config.ts");
    expect(plain.detail).toContain("ENOENT");
    expect(TEMPLATE_MISSING_MESSAGE).toContain("Reinstall Anvil");
  });

  it("turns local file errors into plain words and keeps model and API errors unchanged", () => {
    const missing = Object.assign(new Error("ENOENT: no such file or directory, open 'C:\\x\\y'"), {
      code: "ENOENT",
      path: "C:\\x\\y",
    });
    const plain = plainBuildError(missing);
    expect(plain.message).toBe(LOCAL_FILE_ERROR_MESSAGE);
    expect(plain.message).not.toContain("ENOENT");
    expect(plain.detail).toContain("ENOENT");
    const api = new Error("Ollama Cloud answered 401: invalid API key.");
    expect(plainBuildError(api)).toEqual({ message: "Ollama Cloud answered 401: invalid API key.", detail: null });
  });

  it("lists the required template markers", () => {
    expect(REQUIRED_TEMPLATE_FILES).toContain("example-tool.ts");
    expect(REQUIRED_TEMPLATE_FILES.map((file) => file.split(path.sep).join("/"))).toContain("project/vitest.config.ts");
  });
});
