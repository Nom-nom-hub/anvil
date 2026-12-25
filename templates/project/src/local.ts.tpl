import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ToolError } from "./errors.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BLOCKED = new Set(["node_modules", ".anvil", "dist", ".git", "export"]);

/**
 * Reads a UTF-8 text file from inside the server's own folder.
 * Relative paths only; traversal, absolute paths and build/dependency folders are rejected.
 */
export function readLocalFile(relativePath: string, maxChars = 8000): { path: string; content: string; truncated: boolean } {
  if (typeof relativePath !== "string" || relativePath.trim().length === 0) {
    throw new ToolError("INVALID_INPUT", "Path is required.");
  }
  if (path.isAbsolute(relativePath) || relativePath.includes("\\")) {
    throw new ToolError("INVALID_INPUT", "Path must be relative to the server folder.");
  }
  const target = path.resolve(ROOT, relativePath);
  const rel = path.relative(ROOT, target);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new ToolError("INVALID_INPUT", "Path must stay inside the server folder.");
  }
  const normalized = rel.split(path.sep).join("/");
  const first = normalized.split("/")[0] ?? "";
  if (BLOCKED.has(first)) {
    throw new ToolError("INVALID_INPUT", "That folder cannot be read.");
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(target);
  } catch {
    throw new ToolError("NOT_FOUND", `File not found: ${relativePath}`);
  }
  if (!stat.isFile()) {
    throw new ToolError("INVALID_INPUT", `Not a file: ${relativePath}`);
  }
  const content = fs.readFileSync(target, "utf8");
  const limit = Math.min(20_000, Math.max(1, Math.trunc(maxChars)));
  return { path: normalized, content: content.slice(0, limit), truncated: content.length > limit };
}
