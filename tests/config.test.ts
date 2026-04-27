import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { ConfigError, DEFAULT_CONFIG, loadConfig } from "../src/core/config.js";

async function tempDir(): Promise<string> {
  return await mkdtemp(path.join(tmpdir(), "dendrite-config-"));
}

describe("loadConfig", () => {
  it("loads compiled defaults when user and project files are absent", async () => {
    const root = await tempDir();

    await expect(
      loadConfig({
        userConfigPath: path.join(root, "missing-user.yaml"),
        projectConfigPath: path.join(root, "missing-project.yaml"),
      }),
    ).resolves.toEqual(DEFAULT_CONFIG);
  });

  it("merges project over user over defaults", async () => {
    const root = await tempDir();
    const userPath = path.join(root, "user.yaml");
    const projectPath = path.join(root, "harness.config.yaml");
    await writeFile(
      userPath,
      [
        "model:",
        "  baseUrl: http://user.example/v1",
        "  modelId: user-model",
        "tools:",
        "  enabled: [read_file]",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      projectPath,
      [
        "model:",
        "  modelId: project-model",
        "loop:",
        "  promptLabel: '> '",
        "permissions:",
        "  mode: auto",
      ].join("\n"),
      "utf8",
    );

    const config = await loadConfig({ userConfigPath: userPath, projectConfigPath: projectPath });

    expect(config.model.baseUrl).toBe("http://user.example/v1");
    expect(config.model.modelId).toBe("project-model");
    expect(config.tools.enabled).toEqual(["read_file"]);
    expect(config.loop.promptLabel).toBe("> ");
    expect(config.permissions.mode).toBe("auto");
    expect(config.permissions.rules).toEqual({ allow: [], deny: [] });
  });

  it("reports malformed YAML with path and parse location", async () => {
    const root = await tempDir();
    const projectPath = path.join(root, "harness.config.yaml");
    await writeFile(projectPath, "model: [unterminated\n", "utf8");

    await expect(
      loadConfig({
        userConfigPath: path.join(root, "missing.yaml"),
        projectConfigPath: projectPath,
      }),
    ).rejects.toThrow(ConfigError);
    await expect(
      loadConfig({
        userConfigPath: path.join(root, "missing.yaml"),
        projectConfigPath: projectPath,
      }),
    ).rejects.toThrow(/harness\.config\.yaml.*line/i);
  });
});
