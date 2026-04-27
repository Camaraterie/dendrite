import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { DEFAULT_CONFIG } from "../src/core/config.js";
import { AgentLoop } from "../src/core/loop.js";
import { MockModelPort } from "../src/core/model.js";
import { assembleSystemPrompt, assertEvolvablePromptPath } from "../src/core/prompt.js";
import { FileTranscript } from "../src/core/transcript.js";
import { ToolRegistry } from "../src/tool.js";

async function tempDir(prefix: string): Promise<string> {
  return await mkdtemp(path.join(tmpdir(), prefix));
}

async function writePromptSection(root: string, name: string, content: string): Promise<void> {
  await mkdir(path.join(root, "system_prompt"), { recursive: true });
  await writeFile(path.join(root, "system_prompt", name), content, "utf8");
}

async function writeMinimalPromptRepo(): Promise<string> {
  const root = await tempDir("dendrite-prompt-");
  for (const [name, content] of [
    ["identity.md", "# Identity\nBase identity"],
    ["capabilities.md", "# Capabilities\nBase capabilities"],
    ["task_style.md", "# Task Style\nFirst style"],
    ["compaction_initial.md", "# Compaction Initial\nInitial"],
    ["compaction_update.md", "# Compaction Update\nUpdate"],
    ["dream_prompt.md", "# Dream\nDream"],
    ["safety_rules.md", "# Safety\nDo not weaken safety"],
    ["environment.md", "# Environment\nGenerated below"],
  ] as const) {
    await writePromptSection(root, name, content);
  }

  await mkdir(path.join(root, "domains", "base", "skills"), { recursive: true });
  await mkdir(path.join(root, "domains", "base", "prompts"), { recursive: true });
  await writeFile(
    path.join(root, "domains", "base", "domain.yaml"),
    "name: base\ndescription: Base\n",
    "utf8",
  );
  await writeFile(
    path.join(root, "domains", "base", "prompts", "base.md"),
    "# Domain Overlay\nBase overlay",
    "utf8",
  );
  await writeFile(
    path.join(root, "domains", "base", "skills", "nav.md"),
    "---\nname: nav\ndescription: Navigate predictable paths\n---\n\nBody is not injected.",
    "utf8",
  );

  return root;
}

describe("assembleSystemPrompt", () => {
  it("assembles base prompt sections, domain overlays, skill summaries, and memory indexes", async () => {
    const root = await writeMinimalPromptRepo();
    const dendriteHome = await tempDir("dendrite-prompt-home-");
    await mkdir(path.join(dendriteHome, "memory"), { recursive: true });
    await mkdir(path.join(dendriteHome, "projects", "proj", "memory"), { recursive: true });
    await writeFile(path.join(dendriteHome, "memory", "MEMORY.md"), "- user fact", "utf8");
    await writeFile(
      path.join(dendriteHome, "projects", "proj", "memory", "MEMORY.md"),
      "- project fact",
      "utf8",
    );

    const prompt = await assembleSystemPrompt({
      repoRoot: root,
      cwd: "/work/project",
      dendriteHome,
      projectName: "proj",
      domainName: "base",
    });

    expect(prompt.text).toContain("Base identity");
    expect(prompt.text).toContain("Do not weaken safety");
    expect(prompt.text).toContain("Base overlay");
    expect(prompt.text).toContain("- nav: Navigate predictable paths");
    expect(prompt.text).not.toContain("Body is not injected");
    expect(prompt.text).toContain("- cwd: /work/project");
    expect(prompt.text).toContain("- user fact");
    expect(prompt.text).toContain("- project fact");
  });

  it("rejects safety_rules.md as non-evolvable", () => {
    expect(() => assertEvolvablePromptPath(path.join("system_prompt", "safety_rules.md"))).toThrow(
      /non-evolvable/,
    );
  });

  it("hot-reloads edited prompt sections on the next turn", async () => {
    const root = await writeMinimalPromptRepo();
    const home = await tempDir("dendrite-prompt-loop-home-");
    const model = new MockModelPort([
      [
        { type: "text", delta: "one" },
        { type: "stop", reason: "end_turn" },
      ],
      [
        { type: "text", delta: "two" },
        { type: "stop", reason: "end_turn" },
      ],
    ]);
    const loop = new AgentLoop({
      sessionId: "s1",
      model,
      tools: new ToolRegistry(),
      transcript: new FileTranscript({ dendriteHome: home }),
      config: DEFAULT_CONFIG,
      systemPromptProvider: async () =>
        (await assembleSystemPrompt({ repoRoot: root, cwd: root, domainName: "base" })).text,
    });

    await loop.runTurn("first");
    await writeFile(
      path.join(root, "system_prompt", "task_style.md"),
      "# Task Style\nSecond style",
      "utf8",
    );
    await loop.runTurn("second");

    expect(model.requests[0]?.systemPrompt).toContain("First style");
    expect(model.requests[1]?.systemPrompt).toContain("Second style");
  });
});
