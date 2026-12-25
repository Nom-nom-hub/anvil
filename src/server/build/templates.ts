import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Plain message shown on screen when a template file is missing from the install. */
export const TEMPLATE_MISSING_MESSAGE =
  "Anvil could not start the project template. A file it needs is missing from the install. Reinstall Anvil.";

/** Plain message shown on screen when Anvil cannot read or write a local file it needs. */
export const LOCAL_FILE_ERROR_MESSAGE =
  "Anvil could not use a file it needs on this PC. Check that the Anvil folder is writable and has free space, then press Build again.";

/** Files that must exist before the templates folder counts as usable. */
export const REQUIRED_TEMPLATE_FILES = ["example-tool.ts", path.join("project", "vitest.config.ts")];

/** Highest number of parent folders searched for a `templates` folder. */
const MAX_WALK_UP = 6;

function isTemplatesDir(dir: string): boolean {
  return REQUIRED_TEMPLATE_FILES.every((relative) => fs.existsSync(path.join(dir, relative)));
}

/** Real path of a module file (resolves links and Windows short or mixed-case paths). */
function realModulePath(moduleUrl: string): string {
  const file = fileURLToPath(moduleUrl);
  try {
    return fs.realpathSync.native(file);
  } catch {
    return file;
  }
}

/**
 * Finds the templates folder from the server code itself, never from the process
 * working directory and never from the exe location.
 *
 * Bundled layout: `<server>/dist-server/server/build/templates.js` with the files in
 * `<server>/templates`. Repo layout: `src/server/build/templates.ts` with the files
 * in `<repo>/templates`. The search starts at the real folder of this module and
 * walks up, so both layouts resolve to the `templates` folder next to the server code.
 */
export function resolveTemplatesDir(moduleUrl: string = import.meta.url): string {
  const moduleDir = path.dirname(realModulePath(moduleUrl));
  let dir = moduleDir;
  for (let depth = 0; depth <= MAX_WALK_UP; depth += 1) {
    const candidate = path.join(dir, "templates");
    if (isTemplatesDir(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  // Not found: name the folder the bundle must contain so the log shows the expected layout.
  return path.resolve(moduleDir, "..", "..", "..", "templates");
}

/** Plain message naming the template file that is missing, without a raw path. */
export function templateMissingMessage(relativeToTemplates: string): string {
  const plainName = relativeToTemplates.split(/[\\/]/).join("/");
  return `Anvil could not start the project template because the file ${plainName} is missing from the install. Press Repair, or install Anvil again.`;
}

/** Thrown when a template file cannot be read. The message is plain; the path stays in `filePath`. */
export class TemplateFileError extends Error {
  readonly filePath: string;
  readonly relativePath: string;
  readonly code: string | undefined;

  constructor(filePath: string, cause: unknown, relativePath?: string) {
    super(relativePath ? templateMissingMessage(relativePath) : TEMPLATE_MISSING_MESSAGE);
    this.name = "TemplateFileError";
    this.filePath = filePath;
    this.relativePath = relativePath ?? path.basename(filePath);
    this.code = (cause as NodeJS.ErrnoException | undefined)?.code;
  }
}

/** Reads one template file, relative to the templates folder. */
export function readTemplateFile(relativeToTemplates: string, moduleUrl: string = import.meta.url): string {
  const normalized = relativeToTemplates.split(path.sep).join("/");
  const file = path.join(resolveTemplatesDir(moduleUrl), relativeToTemplates);
  try {
    return fs.readFileSync(file, "utf8");
  } catch (error) {
    throw new TemplateFileError(file, error, normalized);
  }
}

/** All files under a folder, as sorted relative paths with forward slashes. */
export function listFilesRecursive(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), relative);
      else if (entry.isFile()) out.push(relative);
    }
  };
  walk(root, "");
  return out.sort();
}

export interface TemplatesHealth {
  ok: boolean;
  path: string;
  files: number;
  missing: string[];
}

/** Health details for `/api/health`: the resolved templates folder, its file count and what is missing. */
export function templatesHealth(moduleUrl: string = import.meta.url): TemplatesHealth {
  const dir = resolveTemplatesDir(moduleUrl);
  const missing = REQUIRED_TEMPLATE_FILES.filter((relative) => !fs.existsSync(path.join(dir, relative))).map((relative) =>
    relative.split(path.sep).join("/"),
  );
  const files = fs.existsSync(dir) ? listFilesRecursive(dir).length : 0;
  return { ok: missing.length === 0 && files > 0, path: dir, files, missing };
}

/**
 * Splits a build error into a plain message for the feed and the error panel, and
 * technical detail for the log only. Model and API errors pass through unchanged.
 */
export function plainBuildError(error: unknown): { message: string; detail: string | null } {
  if (error instanceof TemplateFileError) {
    return {
      message: error.message,
      detail: `template file missing: ${error.filePath}${error.code ? ` (${error.code})` : ""}`,
    };
  }
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (typeof code === "string" && /^(ENOENT|EACCES|EPERM|ENOSPC|EROFS)$/.test(code)) {
    const text = error instanceof Error ? error.message : String(error);
    return { message: LOCAL_FILE_ERROR_MESSAGE, detail: `${code}: ${text}` };
  }
  return { message: error instanceof Error ? error.message : String(error), detail: null };
}
