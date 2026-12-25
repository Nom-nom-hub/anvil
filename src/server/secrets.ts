import { Entry } from "@napi-rs/keyring";
import { readJson, secretsFile, writeFileAtomic } from "./paths.js";

const SERVICE = "anvil";

export type SecretsBackend = "keychain" | "local-file";

let cachedBackend: SecretsBackend | undefined;

function tryKeychainGet(account: string): string | null {
  return new Entry(SERVICE, account).getPassword();
}

/**
 * The OS keychain is used when it works (Windows Credential Manager, macOS Keychain,
 * Secret Service on Linux). On headless machines without a keychain daemon, Anvil
 * falls back to a private local file (mode 0600) under the Anvil folder.
 */
export function secretsBackend(): SecretsBackend {
  if (cachedBackend) return cachedBackend;
  const probe = "anvil.__probe__";
  try {
    const entry = new Entry(SERVICE, probe);
    entry.setPassword(`probe-${Date.now()}`);
    const value = entry.getPassword();
    entry.deletePassword();
    cachedBackend = value ? "keychain" : "local-file";
  } catch {
    cachedBackend = "local-file";
  }
  return cachedBackend;
}

function readLocal(): Record<string, string> {
  const data = readJson<Record<string, string>>(secretsFile(), {});
  return data && typeof data === "object" ? data : {};
}

export function getSecret(account: string): string | undefined {
  if (secretsBackend() === "keychain") {
    try {
      const value = tryKeychainGet(account);
      if (value) return value;
    } catch {
      // Fall through to the local file.
    }
  }
  const value = readLocal()[account];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function setSecret(account: string, value: string): SecretsBackend {
  if (secretsBackend() === "keychain") {
    try {
      new Entry(SERVICE, account).setPassword(value);
      const local = readLocal();
      if (account in local) {
        delete local[account];
        writeFileAtomic(secretsFile(), JSON.stringify(local, null, 2), 0o600);
      }
      return "keychain";
    } catch {
      cachedBackend = "local-file";
    }
  }
  const local = readLocal();
  local[account] = value;
  writeFileAtomic(secretsFile(), JSON.stringify(local, null, 2), 0o600);
  return "local-file";
}

export function deleteSecret(account: string): void {
  if (secretsBackend() === "keychain") {
    try {
      new Entry(SERVICE, account).deletePassword();
    } catch {
      // Nothing stored or no keychain: ignore.
    }
  }
  const local = readLocal();
  if (account in local) {
    delete local[account];
    writeFileAtomic(secretsFile(), JSON.stringify(local, null, 2), 0o600);
  }
}

export function hasSecret(account: string): boolean {
  return getSecret(account) !== undefined;
}

/** For tests only: forget the cached backend probe. */
export function resetSecretsCache(): void {
  cachedBackend = undefined;
}
