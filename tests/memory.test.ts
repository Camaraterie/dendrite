import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  MEMORY_INDEX_MAX_BYTES,
  MEMORY_INDEX_MAX_LINES,
  MemoryStore,
  capMemoryIndex,
} from "../src/core/memory.js";
import { assembleSystemPrompt } from "../src/core/prompt.js";

async function tempDir(prefix: string): Promise<string> {
  return await mkdtemp(path.join(tmpdir(), prefix));
}

async function writeMinimalPromptRepo(): Promise<string> {
  const root = await tempDir("dendrite-memory-prompt-");
  await mkdir(path.join(root, "system_prompt"), { recursive: true });
  for (const name of [
    "identity.md",
    "capabilities.md",
    "task_style.md",
    "compaction_initial.md",
    "compaction_update.md",
    "dream_prompt.md",
    "safety_rules.md",
    "environment.md",
  ]) {
    await writeFile(path.join(root, "system_prompt", name), `# ${name}\n`, "utf8");
  }
  await mkdir(path.join(root, "domains", "base", "skills"), { recursive: true });
  await mkdir(path.join(root, "domains", "base", "prompts"), { recursive: true });
  await writeFile(path.join(root, "domains", "base", "domain.yaml"), "name: base\n", "utf8");
  return root;
}

describe("MemoryStore", () => {
  it("loads memory frontmatter and body", async () => {
    const dendriteHome = await tempDir("dendrite-memory-home-");
    await mkdir(path.join(dendriteHome, "memory"), { recursive: true });
    await writeFile(
      path.join(dendriteHome, "memory", "user_chris.md"),
      "---\ntype: user\nlast_validated: 2026-04-27\n---\n\nChris prefers direct status updates.\n",
      "utf8",
    );

    const memory = await new MemoryStore({ dendriteHome }).loadMemoryFile(
      "global",
      "user_chris.md",
    );

    expect(memory.type).toBe("user");
    expect(memory.frontmatter.last_validated).toBe("2026-04-27");
    expect(memory.body).toContain("direct status");
  });

  it("caps MEMORY.md by line count and bytes", () => {
    const manyLines = Array.from(
      { length: MEMORY_INDEX_MAX_LINES + 20 },
      (_, index) => `- line ${index}`,
    ).join("\n");
    expect(capMemoryIndex(manyLines).split("\n")).toHaveLength(MEMORY_INDEX_MAX_LINES);

    const huge = "x".repeat(MEMORY_INDEX_MAX_BYTES + 500);
    expect(Buffer.byteLength(capMemoryIndex(huge), "utf8")).toBeLessThanOrEqual(
      MEMORY_INDEX_MAX_BYTES,
    );
  });

  it("loads global and project MEMORY.md indexes for prompt injection", async () => {
    const dendriteHome = await tempDir("dendrite-memory-indexes-");
    await mkdir(path.join(dendriteHome, "memory"), { recursive: true });
    await mkdir(path.join(dendriteHome, "projects", "proj", "memory"), { recursive: true });
    await writeFile(path.join(dendriteHome, "memory", "MEMORY.md"), "- global fact", "utf8");
    await writeFile(
      path.join(dendriteHome, "projects", "proj", "memory", "MEMORY.md"),
      "- project fact",
      "utf8",
    );

    const indexes = await new MemoryStore({ dendriteHome, projectName: "proj" }).loadIndexes();

    expect(indexes.injectedText).toContain("# Global Memory Index");
    expect(indexes.injectedText).toContain("- global fact");
    expect(indexes.injectedText).toContain("# Project Memory Index");
    expect(indexes.injectedText).toContain("- project fact");
  });

  it("rejects memory_read path escapes", async () => {
    const dendriteHome = await tempDir("dendrite-memory-escape-");
    const store = new MemoryStore({ dendriteHome });

    expect(() => store.resolveMemoryPath("global", "../outside.md")).toThrow(/escapes/);
  });

  it("auto-injects capped indexes through prompt assembly", async () => {
    const repoRoot = await writeMinimalPromptRepo();
    const dendriteHome = await tempDir("dendrite-memory-prompt-home-");
    await mkdir(path.join(dendriteHome, "memory"), { recursive: true });
    await writeFile(
      path.join(dendriteHome, "memory", "MEMORY.md"),
      `${Array.from({ length: 250 }, (_, index) => `- fact ${index}`).join("\n")}\n`,
      "utf8",
    );

    const prompt = await assembleSystemPrompt({ repoRoot, dendriteHome, domainName: "base" });

    expect(prompt.text).toContain("# Global Memory Index");
    expect(prompt.text).toContain("- fact 199");
    expect(prompt.text).not.toContain("- fact 200");
  });

  it("appends extracted memories and updates MEMORY.md", async () => {
    const dendriteHome = await tempDir("dendrite-memory-append-");
    const store = new MemoryStore({
      dendriteHome,
      projectName: "proj",
      now: () => new Date("2026-04-27T12:00:00.000Z"),
    });

    const written = await store.appendExtractedMemory(
      "project",
      "s1",
      "Chris prefers concise updates.",
    );

    expect(written.relativePath).toContain("session_extract_s1");
    await expect(
      readFile(path.join(store.scopeDir("project"), written.relativePath), "utf8"),
    ).resolves.toContain("type: project");
    await expect(
      readFile(path.join(store.scopeDir("project"), "MEMORY.md"), "utf8"),
    ).resolves.toContain("concise updates");
  });
});
