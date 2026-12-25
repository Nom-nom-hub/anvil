export type TryFieldKind = "text" | "number" | "boolean" | "json";

export interface TryField {
  name: string;
  kind: TryFieldKind;
  required: boolean;
  description?: string;
  integer?: boolean;
}

export type TryArgsResult =
  | { ok: true; args: Record<string, unknown> }
  | { ok: false; message: string };

/** Reads a real tool JSON schema and maps fields to simple form inputs. */
export function tryFieldsFromSchema(schema: Record<string, unknown> | undefined): TryField[] {
  const properties =
    schema?.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)
      ? (schema.properties as Record<string, unknown>)
      : {};
  const required = Array.isArray(schema?.required) ? schema.required.filter((item): item is string => typeof item === "string") : [];
  const names = [...Object.keys(properties), ...required.filter((name) => !Object.prototype.hasOwnProperty.call(properties, name))];

  return names.map((name) => {
    const raw = properties[name];
    const property = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    const rawType = property.type;
    const types = Array.isArray(rawType) ? rawType.filter((item): item is string => typeof item === "string") : typeof rawType === "string" ? [rawType] : [];
    const nonNull = types.filter((type) => type !== "null");
    let kind: TryFieldKind = "json";
    let integer = false;
    if (nonNull.length === 1) {
      if (nonNull[0] === "string") kind = "text";
      else if (nonNull[0] === "number" || nonNull[0] === "integer") {
        kind = "number";
        integer = nonNull[0] === "integer";
      } else if (nonNull[0] === "boolean") kind = "boolean";
    }
    return {
      name,
      kind,
      required: required.includes(name),
      ...(integer ? { integer: true } : {}),
      ...(typeof property.description === "string" && property.description.trim().length > 0 ? { description: property.description.trim() } : {}),
    };
  });
}

/**
 * Turns form values into tool arguments. Missing required fields become one plain line;
 * blank optional fields are left out.
 */
export function buildTryArguments(fields: TryField[], values: Record<string, string>): TryArgsResult {
  const missing: string[] = [];
  for (const field of fields) {
    const raw = values[field.name] ?? "";
    if (field.required && raw.trim().length === 0) missing.push(field.name);
  }
  if (missing.length > 0) {
    return { ok: false, message: missing.length === 1 ? `Missing required field: ${missing[0]}.` : `Missing required fields: ${missing.join(", ")}.` };
  }

  const args: Record<string, unknown> = {};
  for (const field of fields) {
    const raw = values[field.name] ?? "";
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    if (field.kind === "text") {
      args[field.name] = raw;
      continue;
    }
    if (field.kind === "boolean") {
      if (trimmed === "true") args[field.name] = true;
      else if (trimmed === "false") args[field.name] = false;
      else return { ok: false, message: `Field "${field.name}" must be true or false.` };
      continue;
    }
    if (field.kind === "number") {
      const value = Number(trimmed);
      if (!Number.isFinite(value)) return { ok: false, message: `Field "${field.name}" must be a number.` };
      if (field.integer && !Number.isInteger(value)) return { ok: false, message: `Field "${field.name}" must be a whole number.` };
      args[field.name] = value;
      continue;
    }
    try {
      args[field.name] = JSON.parse(trimmed);
    } catch {
      return { ok: false, message: `Field "${field.name}" must be valid JSON.` };
    }
  }
  return { ok: true, args };
}
