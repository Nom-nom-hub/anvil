import { Entry } from "@napi-rs/keyring";

const SERVICE = "anvil.__SLUG__";

function fromKeychain(name: string): string | undefined {
  try {
    const value = new Entry(SERVICE, name).getPassword();
    return value && value.length > 0 ? value : undefined;
  } catch {
    // No OS keychain on this machine (for example a headless CI runner).
    return undefined;
  }
}

/**
 * Reads a secret from the environment first, then from the OS keychain.
 * Environment variables win so containers and CI can inject secrets.
 * The value is never logged, never written to disk and never returned to a model.
 */
export function readSecret(name: string): string | undefined {
  const fromEnv = process.env[name];
  if (fromEnv && fromEnv.trim().length > 0) return fromEnv.trim();
  return fromKeychain(name);
}

export function hasSecret(name: string): boolean {
  return readSecret(name) !== undefined;
}

/** Stores a secret in the OS keychain (Windows Credential Manager, macOS Keychain, Secret Service). */
export function saveSecret(name: string, value: string): void {
  new Entry(SERVICE, name).setPassword(value);
}
