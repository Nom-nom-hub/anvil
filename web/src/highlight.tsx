import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";

export function Icon({ name, className = "" }: { name: string; className?: string }) {
  return (
    <svg className={`ic ${className}`} aria-hidden="true">
      <use href={`#i-${name}`} />
    </svg>
  );
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Minimal JSON syntax highlighter. Input is escaped before any markup is added. */
export function highlightJsonText(text: string): string {
  const escaped = escapeHtml(text);
  return escaped.replace(
    /("(?:\\u[a-fA-F0-9]{4}|\\[^u]|[^\\"])*")(\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g,
    (match) => {
      let cls = "num";
      if (match.startsWith('"')) cls = /"\s*:$/.test(match) ? "k" : "s";
      else if (/^(true|false|null)$/.test(match)) cls = "k";
      return `<span class="${cls}">${match}</span>`;
    },
  );
}

export function JsonBlock({ value, className = "" }: { value: unknown; className?: string }) {
  const html = useMemo(() => highlightJsonText(JSON.stringify(value, null, 2) ?? "null"), [value]);
  return <pre className={className} dangerouslySetInnerHTML={{ __html: html }} />;
}

export function TextBlock({ text, className = "", style }: { text: string; className?: string; style?: React.CSSProperties }) {
  return (
    <pre className={className} style={style}>
      {text}
    </pre>
  );
}

export function CopyButton({ text, label = "Copy" }: { text: string; label?: string }): ReactNode {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // Clipboard API can be blocked in insecure contexts; fall back to a hidden textarea.
      const area = document.createElement("textarea");
      area.value = text;
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      try {
        document.execCommand("copy");
      } catch {
        // Nothing else we can do.
      }
      document.body.removeChild(area);
    }
    setCopied(true);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(false), 1400);
  };
  return (
    <button className="copy-btn" type="button" onClick={() => void copy()}>
      <Icon name={copied ? "check" : "copy"} />
      {copied ? "Copied" : label}
    </button>
  );
}

export function toolBadge(annotations: Record<string, unknown> | undefined): { cls: "ro" | "rw" | "de"; text: string } {
  if (annotations?.destructiveHint === true) return { cls: "de", text: "DESTRUCTIVE" };
  if (annotations?.readOnlyHint === true) return { cls: "ro", text: "READ" };
  return { cls: "rw", text: "WRITE" };
}

/** Builds a default argument object from a real JSON schema (required fields only). */
export function defaultArgsFromSchema(schema: Record<string, unknown> | undefined): Record<string, unknown> {
  const properties = (schema?.properties ?? {}) as Record<string, Record<string, unknown>>;
  const required = Array.isArray(schema?.required) ? (schema.required as string[]) : [];
  const args: Record<string, unknown> = {};
  for (const key of required) {
    const property = properties[key] ?? {};
    if (property.const !== undefined) args[key] = property.const;
    else if (Array.isArray(property.enum) && property.enum.length > 0) args[key] = property.enum[0];
    else if (property.type === "boolean") args[key] = true;
    else if (property.type === "integer" || property.type === "number") args[key] = property.minimum !== undefined ? Number(property.minimum) : 1;
    else if (property.type === "string") args[key] = typeof property.format === "string" && property.format === "email" ? "ada@example.com" : `sample_${key}`;
    else args[key] = "sample";
  }
  return args;
}
