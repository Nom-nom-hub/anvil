import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Root data folder for Anvil. Defaults to ~/Anvil and can be overridden with ANVIL_HOME. */
export function anvilHome(): string {
  const override = process.env.ANVIL_HOME?.trim();
  return override ? path.resolve(override) : path.join(os.homedir(), "Anvil");
}

export function serversDir(): string {
  return path.join(anvilHome(), "servers");
}

export function configFile(): string {
  return path.join(anvilHome(), "config.json");
}

export function secretsFile(): string {
  return path.join(anvilHome(), "secrets.json");
}

export function ensureDir(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return fallback;
  }
}

/** Writes a file through a temp file and rename so readers never see a half-written file. */
export function writeFileAtomic(file: string, data: string, mode?: number): void {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, data, mode === undefined ? undefined : { mode });
  fs.renameSync(tmp, file);
}
