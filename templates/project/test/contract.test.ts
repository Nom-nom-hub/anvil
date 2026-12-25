import { describe, expect, it } from "vitest";
import { tools } from "../src/registry.js";

describe("contract", () => {
  it("registry exposes unique tool names", () => {
    expect(tools.length).toBeGreaterThan(0);
    expect(new Set(tools.map((tool) => tool.name)).size).toBe(tools.length);
  });

  for (const tool of tools) {
    it(`${tool.name} matches its declared schema`, () => {
      expect(tool.name).toMatch(/^[a-z][a-z0-9_]{2,48}$/);
      expect(tool.title.trim().length).toBeGreaterThan(2);
      expect(tool.description.length).toBeGreaterThanOrEqual(80);
      expect(typeof tool.annotations.readOnlyHint).toBe("boolean");
      expect(typeof tool.annotations.destructiveHint).toBe("boolean");
      expect(tool.timeoutMs).toBeGreaterThanOrEqual(1000);
      expect(tool.retries).toBeGreaterThanOrEqual(0);
      expect(tool.retries).toBeLessThanOrEqual(5);

      // Strict input schema: the example input is valid and unknown keys are rejected.
      expect(tool.inputSchema.safeParse(tool.exampleInput).success).toBe(true);
      expect(tool.inputSchema.safeParse({ ...tool.exampleInput, unexpected_extra_key: true }).success).toBe(false);

      // Strict output schema: declared as a strict zod object that rejects unknown keys.
      expect(tool.outputSchema).toBeDefined();
      expect(typeof tool.outputSchema.safeParse).toBe("function");
      expect(tool.outputSchema.safeParse({ unexpected_extra_output_key: true }).success).toBe(false);

      // Read-only tools must not also be marked destructive.
      if (tool.annotations.readOnlyHint === true) {
        expect(tool.annotations.destructiveHint).not.toBe(true);
      }
      // Destructive tools must ask for explicit confirmation.
      if (tool.annotations.destructiveHint === true) {
        expect(tool.inputSchema.safeParse({ ...tool.exampleInput, confirm: false }).success).toBe(false);
      }
    });
  }
});
