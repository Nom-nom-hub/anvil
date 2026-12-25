import { z } from "zod";

export const specInputSchema = z.object({
  name: z.string().min(1),
  type: z.enum(["string", "number", "integer", "boolean"]).default("string"),
  required: z.boolean().optional(),
  description: z.string().optional(),
  enum: z.array(z.union([z.string(), z.number()])).optional(),
});

export const specToolSchema = z.object({
  name: z.string().min(1),
  title: z.string().optional(),
  description: z.string().min(1),
  kind: z.enum(["read", "write", "destructive"]).default("read"),
  timeoutMs: z.number().optional(),
  retries: z.number().optional(),
  inputs: z.array(specInputSchema).optional().default([]),
});

export const serverSpecSchema = z.object({
  slug: z.string().optional(),
  displayName: z.string().optional(),
  description: z.string().min(1),
  packageName: z.string().optional(),
  api: z.object({
    name: z.string().min(1),
    baseUrl: z.string().min(1),
    docsUrl: z.string().optional(),
  }),
  auth: z
    .object({
      secretName: z.string().min(1),
      header: z.string().optional(),
      scheme: z.enum(["Bearer", "raw"]).optional(),
    })
    .optional(),
  tools: z.array(specToolSchema).min(1).max(12),
});

export type RawServerSpec = z.infer<typeof serverSpecSchema>;
export type SpecTool = RawServerSpec["tools"][number];
export type SpecInput = z.infer<typeof specInputSchema>;

export interface ServerSpec {
  slug: string;
  displayName: string;
  description: string;
  packageName: string;
  api: { name: string; baseUrl: string; docsUrl?: string };
  auth: { secretName: string; header: string; scheme: "Bearer" | "raw" };
  tools: SpecTool[];
}

export function slugify(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
    .replace(/-+$/g, "");
  return slug.length >= 2 ? slug : "mcp-server";
}

export function toolName(value: string): string {
  let name = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .replace(/_+/g, "_");
  if (!/^[a-z]/.test(name)) name = `t_${name}`;
  return name.slice(0, 48);
}

function titleCase(name: string): string {
  return name
    .split("_")
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function secretFromApi(apiName: string): string {
  const base = apiName.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return `${base || "API"}_API_KEY`.slice(0, 60);
}

export function isValidHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

/**
 * Normalizes a raw model spec into a safe, buildable spec:
 * valid slug, package name, unique snake_case tool names, bounded timeouts and retries,
 * and a confirm flag on every destructive tool.
 */
export function normalizeSpec(raw: RawServerSpec): ServerSpec {
  if (!isValidHttpUrl(raw.api.baseUrl)) throw new Error("api.baseUrl must be a valid http(s) URL.");
  const slug = slugify(raw.slug || raw.api.name);
  const seen = new Set<string>();
  const tools: SpecTool[] = [];
  for (const tool of raw.tools) {
    let name = toolName(tool.name);
    while (seen.has(name)) name = `${name.slice(0, 44)}_2`;
    seen.add(name);
    const kind = tool.kind ?? "read";
    const inputs: SpecInput[] = (tool.inputs ?? []).map((input) => ({
      name: toolName(input.name),
      type: input.type ?? "string",
      required: input.required,
      description: input.description,
      ...(input.enum ? { enum: input.enum } : {}),
    }));
    if (kind === "destructive" && !inputs.some((input) => input.name === "confirm")) {
      inputs.push({ name: "confirm", type: "boolean", required: true, description: "Must be true. The server rejects the call otherwise." });
    }
    tools.push({
      name,
      title: (tool.title ?? titleCase(name)).trim() || titleCase(name),
      description: tool.description.trim(),
      kind,
      timeoutMs: Math.min(60_000, Math.max(1_000, Math.round(tool.timeoutMs ?? 10_000))),
      retries: Math.min(5, Math.max(0, Math.round(tool.retries ?? 2))),
      inputs,
    });
  }
  const header = (raw.auth?.header ?? "authorization").trim().toLowerCase() || "authorization";
  return {
    slug,
    displayName: (raw.displayName ?? titleCase(slug)).trim() || titleCase(slug),
    description: raw.description.trim(),
    packageName: `@anvil/${slug}`,
    api: { name: raw.api.name.trim(), baseUrl: raw.api.baseUrl.trim().replace(/\/+$/, ""), ...(raw.api.docsUrl ? { docsUrl: raw.api.docsUrl.trim() } : {}) },
    auth: { secretName: toolName(raw.auth?.secretName ?? secretFromApi(raw.api.name)).toUpperCase(), header, scheme: raw.auth?.scheme ?? "Bearer" },
    tools,
  };
}

/** Extracts the first JSON object from model text (tolerates code fences and prose around it). */
export function extractJsonObject(text: string): unknown {
  const cleaned = text.replace(/^\uFEFF/, "").trim();
  const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidates = [fenced?.[1], cleaned].filter((value): value is string => typeof value === "string");
  for (const candidate of candidates) {
    const start = candidate.indexOf("{");
    if (start === -1) continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < candidate.length; i += 1) {
      const char = candidate[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') inString = false;
        continue;
      }
      if (char === '"') inString = true;
      else if (char === "{") depth += 1;
      else if (char === "}") {
        depth -= 1;
        if (depth === 0) {
          try {
            return JSON.parse(candidate.slice(start, i + 1));
          } catch {
            break;
          }
        }
      }
    }
  }
  return undefined;
}
