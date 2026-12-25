// Lists which secrets this server expects. Values are never printed.
import { hasSecret } from "../src/auth.js";

const names = __SECRET_NAMES__;

for (const name of names) {
  console.log(`${name}: ${hasSecret(name) ? "set" : "missing"}`);
}
