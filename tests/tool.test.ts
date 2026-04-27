import { describe, expect, it } from "vitest";

import { createToolUseContext, ToolNotFoundError, ToolRegistry } from "../src/tool.js";

const echoRegistration = {
  name: "echo",
  inputSchema: { type: "object" },
  readOnly: true,
  formatDescription: (input: unknown) => `echo ${String(input)}`,
};

describe("ToolRegistry", () => {
  it("registers and looks up tools with metadata", () => {
    const registry = new ToolRegistry();

    registry.register(echoRegistration, { call: async (input) => input });

    expect(registry.has("echo")).toBe(true);
    expect(registry.get("echo").registration.readOnly).toBe(true);
    expect(registry.metadata("echo").formatDescription("hello")).toBe("echo hello");
    expect(registry.list()).toHaveLength(1);
    expect(registry.registrations()).toEqual([echoRegistration]);
  });

  it("dispatches by registered name", async () => {
    const registry = new ToolRegistry();
    registry.register(echoRegistration, {
      call: async (input, ctx) => ({ input, sessionId: ctx.sessionId }),
    });

    await expect(registry.call("echo", "hello", createToolUseContext())).resolves.toEqual({
      input: "hello",
      sessionId: "test-session",
    });
  });

  it("surfaces a clear error for missing tools", async () => {
    const registry = new ToolRegistry();

    expect(() => registry.get("missing")).toThrow(ToolNotFoundError);
    await expect(registry.call("missing", {}, createToolUseContext())).rejects.toThrow(
      "Tool 'missing' is not registered",
    );
  });
});
