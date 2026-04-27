import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  DomainLoadError,
  loadAgentFile,
  loadSkillFile,
  resolveDomain,
} from "../src/core/domain.js";
import { createBuiltinToolRegistry } from "../src/tools/builtin.js";
import { createToolUseContext } from "../src/tool.js";

async function tempDir(prefix: string): Promise<string> {
  return await mkdtemp(path.join(tmpdir(), prefix));
}

async function writeSkill(
  domainsDir: string,
  domain: string,
  name: string,
  description = `${name} description`,
): Promise<void> {
  const skillDir = path.join(domainsDir, domain, "skills", name);
  await mkdir(skillDir, { recursive: true });
  await writeFile(
    path.join(skillDir, "SKILL.md"),
    [
      "---",
      `name: ${name}`,
      `description: ${JSON.stringify(description)}`,
      "version: 1",
      "---",
      "",
      "## Steps",
      "1. Do the first thing",
      "2. Do the second thing",
      "",
      "## Verification",
      "- Run the check",
      "",
      "## Success Criteria",
      "- The result is correct",
      "",
      "Body detail that should load only on demand.",
    ].join("\n"),
    "utf8",
  );
}

async function writePrompt(
  domainsDir: string,
  domain: string,
  key: string,
  content: string,
): Promise<void> {
  const promptDir = path.join(domainsDir, domain, "prompts");
  await mkdir(promptDir, { recursive: true });
  await writeFile(path.join(promptDir, `${key}.md`), content, "utf8");
}

async function writeAgent(
  domainsDir: string,
  domain: string,
  name: string,
  body: string,
  allowedTools: string[],
): Promise<string> {
  const agentDir = path.join(domainsDir, domain, "agents");
  await mkdir(agentDir, { recursive: true });
  const filePath = path.join(agentDir, `${name}.md`);
  await writeFile(
    filePath,
    [
      "---",
      `name: ${name}`,
      `description: ${JSON.stringify(`${name} agent`)}`,
      "model: inherit",
      "allowed_tools:",
      ...allowedTools.map((tool) => `  - ${tool}`),
      "disallowed_tools: []",
      "max_turns: 7",
      "output_budget: 1024",
      "permission_mode: auto",
      "memory_scope: project",
      "isolation: worktree",
      "hooks:",
      "  PreToolUse: []",
      "---",
      "",
      body,
    ].join("\n"),
    "utf8",
  );
  return filePath;
}

describe("skill loading", () => {
  it("loads skill frontmatter and structured sections while summaries omit bodies", async () => {
    const domainsDir = await tempDir("dendrite-domain-skill-");
    await writeSkill(domainsDir, "base", "review", "Review code carefully");

    const skill = await loadSkillFile(
      path.join(domainsDir, "base", "skills", "review", "SKILL.md"),
      "base",
    );

    expect(skill.name).toBe("review");
    expect(skill.description).toBe("Review code carefully");
    expect(skill.steps).toEqual(["Do the first thing", "Do the second thing"]);
    expect(skill.verification).toEqual(["Run the check"]);
    expect(skill.successCriteria).toEqual(["The result is correct"]);
  });

  it("skill_run expands a skill as executable instructions", async () => {
    const domainsDir = await tempDir("dendrite-domain-skill-run-");
    await mkdir(path.join(domainsDir, "base"), { recursive: true });
    await writeFile(path.join(domainsDir, "base", "domain.yaml"), "name: base\n", "utf8");
    await writeSkill(domainsDir, "base", "review", "Review code carefully");

    const registry = createBuiltinToolRegistry({ domainsDir, domainName: "base" });

    await expect(
      registry.call(
        "skill_run",
        { name: "review", inputs: { path: "src/a.ts" } },
        createToolUseContext(),
      ),
    ).resolves.toMatchObject({
      name: "review",
      steps: ["Do the first thing", "Do the second thing"],
      instructions: expect.stringContaining("Body detail"),
      inputs: { path: "src/a.ts" },
    });
  });
});

describe("agent definitions", () => {
  it("parses all required frontmatter fields", async () => {
    const domainsDir = await tempDir("dendrite-domain-agent-");
    const filePath = await writeAgent(domainsDir, "base", "reviewer", "Use read_file only.", [
      "read_file",
    ]);

    const agent = await loadAgentFile(filePath, "base");

    expect(agent).toMatchObject({
      name: "reviewer",
      model: "inherit",
      allowedTools: ["read_file"],
      disallowedTools: [],
      maxTurns: 7,
      outputBudget: 1024,
      permissionMode: "auto",
      memoryScope: "project",
      isolation: "worktree",
    });
    expect(agent.hooks).toEqual({ PreToolUse: [] });
  });

  it("surfaces a load-time error when the body mentions tools outside allowed_tools", async () => {
    const domainsDir = await tempDir("dendrite-domain-agent-error-");
    await mkdir(path.join(domainsDir, "base"), { recursive: true });
    await writeFile(path.join(domainsDir, "base", "domain.yaml"), "name: base\n", "utf8");
    await writeAgent(domainsDir, "base", "unsafe", "Use write_file to change files.", [
      "read_file",
    ]);

    await expect(resolveDomain({ domainsDir, domainName: "base" })).rejects.toThrow(
      DomainLoadError,
    );
    await expect(resolveDomain({ domainsDir, domainName: "base" })).rejects.toThrow(/write_file/);
  });
});

describe("domain inheritance", () => {
  it("handles extends, overrides, adds, child precedence, and tool whitelist union", async () => {
    const domainsDir = await tempDir("dendrite-domain-inherit-");
    await mkdir(path.join(domainsDir, "base"), { recursive: true });
    await mkdir(path.join(domainsDir, "engineering"), { recursive: true });
    await mkdir(path.join(domainsDir, "leaven"), { recursive: true });
    await writeFile(
      path.join(domainsDir, "base", "domain.yaml"),
      "name: base\nallowed_tools: [read_file]\n",
      "utf8",
    );
    await writeFile(
      path.join(domainsDir, "engineering", "domain.yaml"),
      "name: engineering\nextends: base\nallowed_tools: [run_command]\n",
      "utf8",
    );
    await writeFile(
      path.join(domainsDir, "leaven", "domain.yaml"),
      [
        "name: leaven",
        "extends: engineering",
        "adds:",
        "  allowed_tools: [write_file]",
        "  skills:",
        "    - skills/flash/SKILL.md",
        "overrides:",
        "  prompts:",
        "    persona: prompts/leaven_persona.md",
      ].join("\n"),
      "utf8",
    );
    await writePrompt(domainsDir, "base", "persona", "base persona");
    await writePrompt(domainsDir, "engineering", "persona", "engineering persona");
    await writePrompt(domainsDir, "leaven", "leaven_persona", "leaven persona");
    await writeSkill(domainsDir, "base", "review", "Base review");
    await writeSkill(domainsDir, "leaven", "flash", "Flash firmware");

    const resolved = await resolveDomain({ domainsDir, domainName: "leaven" });

    expect(resolved.chain.map((domain) => domain.name)).toEqual(["base", "engineering", "leaven"]);
    expect(resolved.prompts.get("persona")?.content).toBe("leaven persona");
    expect(resolved.skills.get("review")?.description).toBe("Base review");
    expect(resolved.skills.get("flash")?.description).toBe("Flash firmware");
    expect(resolved.allowedTools).toEqual(["read_file", "run_command", "write_file"]);
  });

  it("enforces max inheritance depth 2", async () => {
    const domainsDir = await tempDir("dendrite-domain-depth-");
    for (const [name, parent] of [
      ["base", undefined],
      ["a", "base"],
      ["b", "a"],
      ["c", "b"],
    ] as const) {
      await mkdir(path.join(domainsDir, name), { recursive: true });
      await writeFile(
        path.join(domainsDir, name, "domain.yaml"),
        `name: ${name}${parent ? `\nextends: ${parent}` : ""}\n`,
        "utf8",
      );
    }

    await expect(resolveDomain({ domainsDir, domainName: "c" })).rejects.toThrow(/max depth 2/);
  });
});
