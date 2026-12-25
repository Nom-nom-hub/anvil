import fs from "node:fs";
import path from "node:path";
import type { ServerSpec } from "./spec.js";
import { ensureDir } from "../paths.js";
import { readTemplateFile } from "./templates.js";

// Template files are resolved from the server code itself, never from the working folder.
function template(rel: string): string {
  return readTemplateFile(path.join("project", rel));
}

function apply(text: string, vars: Record<string, string>): string {
  let output = text;
  for (const [key, value] of Object.entries(vars)) output = output.split(key).join(value);
  return output;
}

export const SERVER_VERSION = "1.0.0";

export const SDK_VERSION = "^1.32.3";
export const ZOD_VERSION = "^4.6.7";
export const KEYRING_VERSION = "^2.1.3";
export const TYPESCRIPT_VERSION = "^5.9.3";
export const VITEST_VERSION = "^5.1.2";
export const TSX_VERSION = "^4.23.16";

export function generatedPackageJson(spec: ServerSpec): string {
  return `${JSON.stringify(
    {
      name: spec.packageName,
      version: SERVER_VERSION,
      description: spec.description,
      license: "MIT",
      type: "module",
      bin: { [spec.slug]: "dist/server.js" },
      files: ["dist", "README.md", "SECURITY.md", "docs", "Dockerfile", "server.json"],
      engines: { node: ">=20.11" },
      scripts: {
        build: "tsc -p tsconfig.json",
        start: "node dist/server.js",
        "start:http": "node dist/server.js --http",
        dev: "tsx src/server.ts",
        test: "vitest run",
        "set-secret": "tsx scripts/set-secret.ts",
        "check-secrets": "tsx scripts/secret-list.ts",
      },
      dependencies: {
        "@modelcontextprotocol/sdk": SDK_VERSION,
        "@napi-rs/keyring": KEYRING_VERSION,
        zod: ZOD_VERSION,
      },
      devDependencies: {
        "@types/node": "^24.0.0",
        tsx: TSX_VERSION,
        typescript: TYPESCRIPT_VERSION,
        vitest: VITEST_VERSION,
      },
    },
    null,
    2,
  )}\n`;
}

export function generatedServerManifest(spec: ServerSpec): string {
  const localOnly = spec.api.baseUrl === "https://local.invalid";
  return `${JSON.stringify(
    {
      $schema: "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
      name: `io.github.anvil/${spec.slug}`,
      description: spec.description,
      version: SERVER_VERSION,
      packages: [
        {
          registryType: "npm",
          identifier: spec.packageName,
          version: SERVER_VERSION,
          transport: { type: "stdio" },
          ...(localOnly
            ? {}
            : {
                environmentVariables: [
                  {
                    name: spec.auth.secretName,
                    description: `${spec.api.name} credential. Prefer the OS keychain entry created with "npm run set-secret -- ${spec.auth.secretName}".`,
                    isRequired: true,
                    isSecret: true,
                  },
                ],
              }),
        },
      ],
    },
    null,
    2,
  )}\n`;
}

const TSCONFIG = `{
  "compilerOptions": {
    "target": "ES2022",
    "lib": ["ES2023"],
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "rootDir": "src",
    "outDir": "dist",
    "strict": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "resolveJsonModule": true,
    "forceConsistentCasingInFileNames": true,
    "types": ["node"]
  },
  "include": ["src/**/*.ts"]
}
`;

function securityPolicy(spec: ServerSpec): string {
  return `# Security policy

## Supported versions

Version ${SERVER_VERSION} receives security fixes.

## Reporting a vulnerability

Report vulnerabilities privately to the owner of this repository. Do not open a public issue for a suspected secret leak. Include the tool name, the input, and what leaked.

## How this server handles secrets

- The ${spec.api.name} credential is read from the \`${spec.auth.secretName}\` environment variable first, then from the OS keychain under service \`anvil.${spec.slug}\` and account \`${spec.auth.secretName}\`.
- Store it in the OS keychain with \`npm run set-secret -- ${spec.auth.secretName}\`. \`npm run check-secrets\` shows whether it is set. Values are never printed.
- Secrets are never logged, never written to disk by the server and never returned in tool results or error messages.
- Every tool result and error message passes through a redaction filter that removes known secret values and common token shapes (\`sk_live_\`, \`sk_test_\`, \`ghp_\`, \`Bearer\`, JWTs and similar).
- \`${spec.auth.secretName}\` is sent only in the \`${spec.auth.header}\` header of requests to \`${spec.api.baseUrl}\`.

## Request safety

- Tool inputs cannot choose the request host. Every path is resolved against \`API_BASE_URL\`. Absolute URLs, scheme tricks, backslashes, path traversal and encoded traversal segments are rejected with a \`BLOCKED_URL\` error.
- Query values are URL-encoded. Redirects are not followed.
- \`API_BASE_URL\` must use https. Plain http is accepted only for localhost.
- Every request has a timeout, bounded retries with exponential backoff and jitter, and \`Retry-After\` handling for 429 and 503 responses.
- Only GET requests and requests explicitly marked \`idempotent: true\` are retried.

## Transport

- \`stdio\` for local MCP clients. Messages to the client never share stdout with logs (logs go to stderr).
- Streamable HTTP on \`http://127.0.0.1:8787/mcp\` by default (stateless, one transport per request). Set \`MCP_HTTP_TOKEN\` to require \`Authorization: Bearer <token>\` on every HTTP request. Do not expose the HTTP port to the internet without that token and a TLS reverse proxy.
- Request bodies over 1 MB are rejected.

## Tests that guard these properties

\`npm test\` runs the security tests: SSRF and base URL checks, path traversal, query encoding, secret redaction in output and errors, header-only credentials and a static check that every tool file is free of direct network, environment and shell access.

## Generated by Anvil

This project was generated with Anvil. Review every tool before you expose it to untrusted users.
`;
}

export interface FileWrite {
  /** Path relative to the project folder. */
  path: string;
  lines: number;
  at: number;
  durationMs: number;
}

export interface ScaffoldResult {
  /** Files written, relative to the project folder. */
  files: string[];
  /** One timed write record per file, in the order written. */
  writes: FileWrite[];
}

/** Writes one file and returns its path, line count and measured write time. */
export function writeProjectFile(projectDir: string, rel: string, content: string): FileWrite {
  const started = Date.now();
  const target = path.join(projectDir, rel);
  ensureDir(path.dirname(target));
  fs.writeFileSync(target, content, "utf8");
  return { path: rel, lines: content.split("\n").length, at: started, durationMs: Math.max(0, Date.now() - started) };
}

/**
 * Writes every file that does not depend on the model: package config, runtime
 * infrastructure, generated tests, scripts, Dockerfile and the registry stub.
 * Tool files (src/tools/*.ts) are written by the model.
 */
export function scaffoldProject(projectDir: string, spec: ServerSpec): ScaffoldResult {
  const vars: Record<string, string> = {
    __SLUG__: spec.slug,
    __PACKAGE_NAME__: spec.packageName,
    __VERSION__: SERVER_VERSION,
    __DEFAULT_BASE_URL__: spec.api.baseUrl,
    __DISPLAY_NAME__: spec.displayName,
  };

  const authHeaderLine =
    spec.auth.header === "authorization"
      ? spec.auth.scheme === "Bearer"
        ? 'if (secretValue) headers["authorization"] = `Bearer ${secretValue}`;'
        : 'if (secretValue) headers["authorization"] = secretValue;'
      : `if (secretValue) headers[${JSON.stringify(spec.auth.header)}] = ${
          spec.auth.scheme === "Bearer" ? "`Bearer ${secretValue}`" : "secretValue"
        };`;
  const expectedAuthCheck =
    spec.auth.header === "authorization"
      ? spec.auth.scheme === "Bearer"
        ? 'expect(seen?.headers.get("authorization")).toBe(`Bearer ${secretValue}`);'
        : 'expect(seen?.headers.get("authorization")).toBe(secretValue);'
      : `expect(seen?.headers.get(${JSON.stringify(spec.auth.header)})).toBe(${
          spec.auth.scheme === "Bearer" ? "`Bearer ${secretValue}`" : "secretValue"
        });`;

  const files: Record<string, string> = {
    "package.json": generatedPackageJson(spec),
    "tsconfig.json": TSCONFIG,
    "vitest.config.ts": template("vitest.config.ts"),
    "Dockerfile": apply(template("Dockerfile.tpl"), vars),
    ".gitignore": apply(template(".gitignore.tpl"), vars),
    ".dockerignore": apply(template(".dockerignore.tpl"), vars),
    "server.json": generatedServerManifest(spec),
    "SECURITY.md": securityPolicy(spec),
    "src/errors.ts": apply(template("src/errors.ts"), vars),
    "src/redact.ts": apply(template("src/redact.ts"), vars),
    "src/tool.ts": apply(template("src/tool.ts"), vars),
    "src/local.ts": apply(template("src/local.ts.tpl"), vars),
    "src/auth.ts": apply(template("src/auth.ts.tpl"), vars),
    "src/config.ts": apply(template("src/config.ts.tpl"), vars),
    "src/http.ts": apply(template("src/http.ts"), vars).replace("__AUTH_HEADER_LINE__", authHeaderLine),
    "src/server.ts": apply(template("src/server.ts.tpl"), vars),
    "test/helpers.ts": apply(template("test/helpers.ts"), vars),
    "test/contract.test.ts": apply(template("test/contract.test.ts"), vars),
    "test/snapshot.test.ts": apply(template("test/snapshot.test.ts"), vars),
    "test/errors.test.ts": apply(template("test/errors.test.ts"), vars),
    "test/security.test.ts": apply(template("test/security.test.ts"), vars)
      .replace("__EXPECTED_AUTH_CHECK__", expectedAuthCheck)
      .replace("__AUTH_HEADER_NAME__", spec.auth.header),
    "scripts/set-secret.ts": apply(template("scripts/set-secret.ts.tpl"), vars),
    "scripts/secret-list.ts": apply(template("scripts/secret-list.ts.tpl"), vars).replace(
      "__SECRET_NAMES__",
      JSON.stringify([spec.auth.secretName]),
    ),
  };

  const writes: FileWrite[] = [];
  for (const [rel, content] of Object.entries(files)) {
    writes.push(writeProjectFile(projectDir, rel, content));
  }
  return { files: writes.map((write) => write.path), writes };
}

/** Writes src/registry.ts from the spec so every tool file is imported in a stable order. */
export function writeRegistry(projectDir: string, spec: ServerSpec): FileWrite {
  const imports = spec.tools.map((tool, index) => `import tool${index} from "./tools/${tool.name}.js";`).join("\n");
  const entries = spec.tools.map((_tool, index) => `tool${index}`).join(", ");
  const content = `import type { ToolDefinition } from "./tool.js";
${imports}

/** Every tool in this server, in spec order. One tool per file in src/tools/. */
export const tools: ToolDefinition[] = [${entries}];
`;
  return writeProjectFile(projectDir, "src/registry.ts", content);
}
