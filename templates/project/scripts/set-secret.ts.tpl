import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { saveSecret } from "../src/auth.js";

const name = process.argv[2];
if (!name || !/^[A-Z][A-Z0-9_]{1,63}$/.test(name)) {
  console.error("Usage: npm run set-secret -- SECRET_NAME [value]");
  console.error("If value is omitted, it is read from one line on stdin.");
  process.exit(1);
}

let value = process.argv[3];
if (!value) {
  const rl = createInterface({ input, output });
  value = (await rl.question(`Value for ${name} (stored in the OS keychain, never written to disk): `)).trim();
  rl.close();
}

if (!value) {
  console.error("No value given.");
  process.exit(1);
}

try {
  saveSecret(name, value);
  console.log(`Stored ${name} in the OS keychain under service anvil.__SLUG__.`);
} catch {
  console.error("Could not reach the OS keychain on this machine. Set the " + name + " environment variable instead.");
  process.exit(1);
}
