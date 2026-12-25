import type { ReactNode } from "react";

interface TreeNode {
  name: string;
  path: string;
  isFile: boolean;
  children: Map<string, TreeNode>;
}

const NOTES: Record<string, string> = {
  src: "server, tools, client",
  "src/tools": "one focused tool per file",
  "src/server.ts": "stdio + streamable HTTP entry",
  "src/registry.ts": "every tool, in spec order",
  "src/tool.ts": "strict validation, typed results",
  "src/http.ts": "timeouts, retries, rate limits",
  "src/auth.ts": "keychain or environment secrets",
  "src/errors.ts": "typed error codes",
  "src/redact.ts": "secret redaction",
  "src/config.ts": "environment config",
  test: "generated suite",
  "test/contract.test.ts": "every tool matches its schema",
  "test/snapshot.test.ts": "stable typed results",
  "test/errors.test.ts": "timeouts, retries, rate limits",
  "test/security.test.ts": "injection, SSRF, redaction",
  "test/helpers.ts": "deterministic mock context",
  "test/__snapshots__": "snapshots",
  docs: "generated reference",
  "docs/tools.md": "from the live tools/list",
  scripts: "secret helpers",
  "scripts/set-secret.ts": "store a key in the OS keychain",
  "scripts/secret-list.ts": "which secrets are set",
  "README.md": "usage and client setup",
  "SECURITY.md": "secret handling and guards",
  Dockerfile: "non-root, health check",
  "server.json": "MCP registry manifest",
  "package.json": "scripts and pinned deps",
  "package-lock.json": "lockfile",
  "vitest.config.ts": "test config",
  "tsconfig.json": "strict TypeScript",
  ".gitignore": "ignores keys and build output",
};

function buildTree(files: string[]): TreeNode {
  const root: TreeNode = { name: "", path: "", isFile: false, children: new Map() };
  for (const file of files) {
    const parts = file.split("/").filter(Boolean);
    let current = root;
    parts.forEach((part, index) => {
      const isFile = index === parts.length - 1;
      const path = parts.slice(0, index + 1).join("/");
      let child = current.children.get(part);
      if (!child) {
        child = { name: part, path, isFile, children: new Map() };
        current.children.set(part, child);
      }
      current = child;
    });
  }
  return root;
}

function sortedChildren(node: TreeNode): TreeNode[] {
  return [...node.children.values()].sort((a, b) => {
    if (a.isFile !== b.isFile) return a.isFile ? 1 : -1;
    return a.name.localeCompare(b.name);
  });
}

function renderNode(node: TreeNode, prefix: string, isLast: boolean, lines: ReactNode[], keyPrefix: string): void {
  const connector = isLast ? "└─ " : "├─ ";
  const note = NOTES[node.path];
  lines.push(
    <div key={`${keyPrefix}/${node.name}`}>
      <span className="d">{prefix}{connector}</span>
      <span className={node.isFile ? "" : "dir"}>{node.name}{node.isFile ? "" : "/"}</span>
      {note ? <span className="d">{"  "}{note}</span> : null}
    </div>,
  );
  if (!node.isFile) {
    const children = sortedChildren(node);
    const childPrefix = prefix + (isLast ? "   " : "│  ");
    children.forEach((child, index) => renderNode(child, childPrefix, index === children.length - 1, lines, `${keyPrefix}/${node.name}`));
  }
}

export function FileTree({ rootName, files }: { rootName: string; files: string[] }) {
  const tree = buildTree(files);
  const lines: ReactNode[] = [
    <div key="root">
      <span className="dir">{rootName}/</span>
    </div>,
  ];
  const children = sortedChildren(tree);
  children.forEach((child, index) => renderNode(child, "", index === children.length - 1, lines, rootName));
  return <div className="filetree">{lines}</div>;
}
