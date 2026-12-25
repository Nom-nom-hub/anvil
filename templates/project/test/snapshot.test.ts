import { describe, expect, it } from "vitest";
import { tools } from "../src/registry.js";
import { executeTool } from "../src/tool.js";
import { createMockContext } from "./helpers.js";

describe("snapshot", () => {
  for (const tool of tools) {
    it(`${tool.name} returns a stable, typed result`, async () => {
      const first = await executeTool(tool, tool.exampleInput, createMockContext());
      const second = await executeTool(tool, tool.exampleInput, createMockContext());

      expect(first.isError).toBeFalsy();
      expect(first.content[0].text).toBe(second.content[0].text);

      const body = JSON.parse(first.content[0].text) as { ok: boolean; data: unknown };
      expect(body.ok).toBe(true);
      expect(body).toHaveProperty("data");
      expect(body).toMatchSnapshot(tool.name);
    });
  }
});
