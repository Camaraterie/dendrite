import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { createBuiltinToolRegistry } from "../src/tools/builtin.js";
import { createToolUseContext } from "../src/tool.js";

async function tempDir(): Promise<string> {
  return await mkdtemp(path.join(tmpdir(), "dendrite-tools-"));
}

describe("builtin tools", () => {
  it("registers read_file, write_file, run_command, and memory_read with metadata", () => {
    const registry = createBuiltinToolRegistry();

    expect(registry.registrations().map((tool) => tool.name)).toEqual([
      "read_file",
      "write_file",
      "run_command",
      "memory_read",
      "skill_run",
    ]);
    expect(registry.metadata("read_file").readOnly).toBe(true);
    expect(registry.metadata("write_file").readOnly).toBe(false);
    expect(registry.metadata("run_command").formatDescription({ command: "npm test" })).toBe(
      "Run npm test",
    );
    expect(registry.metadata("memory_read").readOnly).toBe(true);
  });

  it("read_file returns content and records read state", async () => {
    const root = await tempDir();
    await writeFile(path.join(root, "hello.txt"), "hello", "utf8");
    const ctx = createToolUseContext({ cwd: root, projectRoot: root });

    await expect(
      createBuiltinToolRegistry().call("read_file", { path: "hello.txt" }, ctx),
    ).resolves.toBe("hello");
    expect(ctx.readFileState.get(path.join(root, "hello.txt"))?.content).toBe("hello");
  });

  it("read_file surfaces a clear missing-file error", async () => {
    const root = await tempDir();

    await expect(
      createBuiltinToolRegistry().call(
        "read_file",
        { path: "missing.txt" },
        createToolUseContext({ cwd: root }),
      ),
    ).rejects.toThrow(/read_file failed.*missing\.txt/);
  });

  it("write_file creates and overwrites files", async () => {
    const root = await tempDir();
    const registry = createBuiltinToolRegistry();
    const ctx = createToolUseContext({ cwd: root, projectRoot: root });

    await expect(
      registry.call("write_file", { path: "nested/out.txt", content: "first" }, ctx),
    ).resolves.toMatchObject({
      bytesWritten: 5,
    });
    await expect(readFile(path.join(root, "nested", "out.txt"), "utf8")).resolves.toBe("first");

    await registry.call("write_file", { path: "nested/out.txt", content: "second" }, ctx);
    await expect(readFile(path.join(root, "nested", "out.txt"), "utf8")).resolves.toBe("second");
  });

  it("memory_read returns a memory body on demand", async () => {
    const dendriteHome = await tempDir();
    await mkdir(path.join(dendriteHome, "memory"), { recursive: true });
    await writeFile(
      path.join(dendriteHome, "memory", "user.md"),
      "---\ntype: user\n---\n\nChris likes concise updates.\n",
      "utf8",
    );

    await expect(
      createBuiltinToolRegistry({ dendriteHome }).call(
        "memory_read",
        { scope: "global", path: "user.md" },
        createToolUseContext(),
      ),
    ).resolves.toMatchObject({ type: "user", body: expect.stringContaining("concise") });
  });

  it("run_command captures stdout, stderr, and non-zero exit without throwing", async () => {
    const root = await tempDir();
    const result = await createBuiltinToolRegistry().call(
      "run_command",
      {
        command:
          "node -e \"console.log('stdout-value'); console.error('stderr-value'); process.exit(7)\"",
      },
      createToolUseContext({ cwd: root }),
    );

    expect(result).toEqual({ stdout: "stdout-value\n", stderr: "stderr-value\n", exitCode: 7 });
  });
});
