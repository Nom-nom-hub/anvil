import type { McpToolInfo } from "../mcp.js";
import { generatedServerManifest, SERVER_VERSION, writeProjectFile, type FileWrite } from "./scaffold.js";
import type { ServerSpec } from "./spec.js";

export function toolKind(tool: { annotations?: Record<string, unknown>; kind?: string }): "read" | "destructive" | "write" {
  if (tool.annotations?.destructiveHint === true) return "destructive";
  if (tool.annotations?.readOnlyHint === true) return "read";
  if (tool.kind === "destructive") return "destructive";
  if (tool.kind === "read") return "read";
  return "write";
}

function kindLabel(kind: "read" | "write" | "destructive"): string {
  return kind === "read" ? "Read-only" : kind === "destructive" ? "Destructive" : "Write";
}

function firstSentence(text: string): string {
  const match = text.replace(/\s+/g, " ").trim().match(/^(.*?[.!?])(\s|$)/);
  return (match ? match[1] : text).slice(0, 160);
}

function annotationsLine(annotations: Record<string, unknown>): string {
  const keys = ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"];
  return keys.filter((key) => key in annotations).map((key) => `\`${key}: ${String(annotations[key])}\``).join(", ");
}

/** docs/tools.md is written from the real tools/list answer of the built server. */
export function renderToolsDoc(spec: ServerSpec, tools: McpToolInfo[]): string {
  const rows = tools.map((tool) => {
    const kind = toolKind({ annotations: tool.annotations });
    return `| \`${tool.name}\` | ${kindLabel(kind)} | ${firstSentence(tool.description ?? "").replace(/\|/g, "\\|")} |`;
  });
  const sections = tools.map((tool) => {
    const kind = toolKind({ annotations: tool.annotations });
    const outputBlock = tool.outputSchema
      ? `Output schema (JSON Schema, strict):\n\n\`\`\`json\n${JSON.stringify(tool.outputSchema, null, 2)}\n\`\`\`\n`
      : "Output schema: none declared.\n";
    return `## \`${tool.name}\`

**${tool.title ?? tool.name}** · ${kindLabel(kind).toUpperCase()}

${tool.description ?? ""}

Annotations: ${annotationsLine(tool.annotations) || "none"}

Input schema (JSON Schema, strict):

\`\`\`json
${JSON.stringify(tool.inputSchema, null, 2)}
\`\`\`

${outputBlock}`;
  });
  return `# Tool reference: ${spec.displayName}

${spec.description}

- Package: \`${spec.packageName}\`
- API: ${spec.api.name} (\`${spec.api.baseUrl}\`)
- Auth: \`${spec.auth.secretName}\` in the \`${spec.auth.header}\` header (${spec.auth.scheme})
- Tools: ${tools.length}

| Tool | Kind | Summary |
| --- | --- | --- |
${rows.join("\n")}

${sections.join("\n")}`;
}

export function renderReadme(spec: ServerSpec, tools: McpToolInfo[]): string {
  const rows = tools.map((tool) => {
    const kind = toolKind({ annotations: tool.annotations });
    return `| \`${tool.name}\` | ${kindLabel(kind)} | ${firstSentence(tool.description ?? "").replace(/\|/g, "\\|")} |`;
  });
  return `# ${spec.displayName}

${spec.description}

An MCP server for ${spec.api.name}, generated with Anvil. It speaks **stdio** and **streamable HTTP** through the official \`@modelcontextprotocol/sdk\`.

## Tools

| Tool | Kind | Summary |
| --- | --- | --- |
${rows.join("\n")}

Full schemas and annotations: [docs/tools.md](docs/tools.md).

## Quick start

\`\`\`bash
npm install
npm run build
npm run set-secret -- ${spec.auth.secretName}   # stores the key in the OS keychain (or set the environment variable)
npm test                                        # contract, snapshot, error handling and security tests
\`\`\`

Run over stdio (default, for desktop MCP clients):

\`\`\`bash
node dist/server.js
\`\`\`

Run over streamable HTTP:

\`\`\`bash
node dist/server.js --http         # http://127.0.0.1:8787/mcp, health check at /healthz
\`\`\`

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| \`${spec.auth.secretName}\` | (none) | ${spec.api.name} credential. Environment value wins over the keychain entry. |
| \`API_BASE_URL\` | \`${spec.api.baseUrl}\` | Upstream API root. Must be https; http only for localhost. |
| \`API_TIMEOUT_MS\` | \`10000\` | Per-request timeout. |
| \`API_RETRIES\` | \`2\` | Retries for GET and idempotent requests (bounded, backoff with jitter). |
| \`PORT\` / \`HOST\` | \`8787\` / \`127.0.0.1\` | HTTP transport bind address. |
| \`MCP_HTTP_TOKEN\` | (none) | When set, HTTP requests need \`Authorization: Bearer <token>\`. |

Secrets: \`npm run set-secret -- ${spec.auth.secretName}\` stores the value in the OS keychain (Windows Credential Manager, macOS Keychain, Secret Service) under service \`anvil.${spec.slug}\`. \`npm run check-secrets\` shows which secrets are set without printing values. Secrets are never logged, never written to disk and never included in tool results or errors.

## Connect a client

Claude Desktop (\`claude_desktop_config.json\`):

\`\`\`json
{
  "mcpServers": {
    "${spec.slug}": {
      "command": "node",
      "args": ["<absolute path to this folder>/dist/server.js"]
    }
  }
}
\`\`\`

VS Code (\`.vscode/mcp.json\`) or Cursor, after \`npm run start:http\`:

\`\`\`json
{
  "servers": {
    "${spec.slug}": { "type": "http", "url": "http://127.0.0.1:8787/mcp" }
  }
}
\`\`\`

## Project layout

\`\`\`
src/
  server.ts        stdio + streamable HTTP entry, health check
  registry.ts      every tool, in spec order
  tool.ts          defineTool, input validation, result and error envelope
  http.ts          timeouts, retries with backoff, rate limits, host guard
  auth.ts          secrets from the OS keychain or environment
  errors.ts        typed ToolError codes
  redact.ts        secret and token redaction
  config.ts        environment configuration
  tools/           one focused tool per file
test/              contract, snapshot, error handling, security tests
docs/tools.md      tool reference generated from tools/list
scripts/           set-secret, check-secrets
Dockerfile         multi-stage, non-root, health check
server.json        MCP registry manifest
SECURITY.md        security policy and design notes
\`\`\`

## Docker

\`\`\`bash
docker build -t ${spec.slug}:${SERVER_VERSION} .
docker run --rm -p 8787:8787 -e ${spec.auth.secretName}=<key> ${spec.slug}:${SERVER_VERSION}
\`\`\`

The image runs as the non-root \`node\` user in HTTP mode on port 8787 and has a health check on \`/healthz\`.

## Tests

\`npm test\` runs four generated suites:

- **Contract**: every tool has a unique name, a prompt-like description, boolean annotations, strict input and output schemas that reject unknown keys, and a valid example input. Destructive tools reject \`confirm: false\`.
- **Snapshot**: every tool returns a stable, typed \`{ ok: true, data }\` result and matching \`structuredContent\` for its example input, and the data fits its strict output schema.
- **Error handling**: retries on 5xx, no retry for non-idempotent POST, \`Retry-After\` on 429, typed \`NOT_FOUND\`, \`TIMEOUT\`, \`AUTH_MISSING\`, \`UNAUTHORIZED\` and \`INVALID_INPUT\` errors, secret scrubbing in error messages.
- **Security**: SSRF and base URL guards, path traversal, query encoding, output redaction, header-only credentials and a static check of every tool file.

See [SECURITY.md](SECURITY.md) for the security design.

---

Generated by Anvil. Review the tools before you expose them to untrusted users.
`;
}

export interface DocsResult {
  files: string[];
  writes: FileWrite[];
}

/** Writes README.md, docs/tools.md and refreshes server.json. Returns each file it wrote. */
export function writeDocs(projectDir: string, spec: ServerSpec, tools: McpToolInfo[]): DocsResult {
  const writes: FileWrite[] = [];
  if (tools.length > 0) {
    writes.push(writeProjectFile(projectDir, "docs/tools.md", renderToolsDoc(spec, tools)));
  }
  writes.push(writeProjectFile(projectDir, "README.md", renderReadme(spec, tools)));
  writes.push(writeProjectFile(projectDir, "server.json", generatedServerManifest(spec)));
  return { files: writes.map((write) => write.path), writes };
}
