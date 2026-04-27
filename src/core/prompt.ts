import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import { resolveDomain } from "./domain.js";
import { MemoryStore } from "./memory.js";

export const SYSTEM_PROMPT_SECTION_ORDER = [
  "identity.md",
  "safety_rules.md",
  "capabilities.md",
  "task_style.md",
  "environment.md",
  "compaction_initial.md",
  "compaction_update.md",
  "dream_prompt.md",
] as const;

export interface PromptAssemblyOptions {
  readonly repoRoot?: string;
  readonly systemPromptDir?: string;
  readonly domainsDir?: string;
  readonly dendriteHome?: string;
  readonly cwd?: string;
  readonly domainName?: string;
  readonly projectName?: string;
}

export interface PromptSection {
  readonly name: string;
  readonly sourcePath: string;
  readonly content: string;
}

export interface SkillSummary {
  readonly name: string;
  readonly description: string;
  readonly sourcePath: string;
}

export interface AssembledPrompt {
  readonly text: string;
  readonly domainName: string;
  readonly sections: readonly PromptSection[];
  readonly skills: readonly SkillSummary[];
}

export async function assembleSystemPrompt(
  options: PromptAssemblyOptions = {},
): Promise<AssembledPrompt> {
  const repoRoot = options.repoRoot ?? process.cwd();
  const cwd = options.cwd ?? process.cwd();
  const systemPromptDir = options.systemPromptDir ?? path.join(repoRoot, "system_prompt");
  const domainsDir = options.domainsDir ?? path.join(repoRoot, "domains");
  const dendriteHome = options.dendriteHome ?? path.join(homedir(), ".dendrite");
  const domainName = options.domainName ?? "base";

  const sections = await loadSystemPromptSections(systemPromptDir, cwd);
  const resolvedDomain = await resolveDomain({ domainsDir, domainName });
  const domainPromptSections = Array.from(resolvedDomain.prompts.values()).map((prompt) => ({
    name: `domain:${prompt.domainName}:${prompt.key}`,
    sourcePath: prompt.sourcePath,
    content: prompt.content,
  }));
  const skills = Array.from(resolvedDomain.skills.values())
    .map((skill) => ({
      name: skill.name,
      description: skill.description,
      sourcePath: skill.sourcePath,
    }))
    .sort((left, right) => left.name.localeCompare(right.name));
  const memoryIndex = (
    await new MemoryStore({ dendriteHome, projectName: options.projectName }).loadIndexes()
  ).injectedText;

  const parts: string[] = [];
  for (const section of sections) {
    parts.push(section.content.trim());
  }
  for (const section of domainPromptSections) {
    parts.push(section.content.trim());
  }
  parts.push(renderSkillsIndex(skills));
  if (memoryIndex.length > 0) {
    parts.push(memoryIndex);
  }

  return {
    text: `${parts.filter((part) => part.length > 0).join("\n\n")}\n`,
    domainName,
    sections: [...sections, ...domainPromptSections],
    skills,
  };
}

export function assertEvolvablePromptPath(filePath: string): void {
  if (
    path.basename(filePath) === "safety_rules.md" &&
    path.basename(path.dirname(filePath)) === "system_prompt"
  ) {
    throw new Error("system_prompt/safety_rules.md is human-only and non-evolvable");
  }
}

async function loadSystemPromptSections(
  systemPromptDir: string,
  cwd: string,
): Promise<PromptSection[]> {
  const sections: PromptSection[] = [];
  for (const fileName of SYSTEM_PROMPT_SECTION_ORDER) {
    const sourcePath = path.join(systemPromptDir, fileName);
    const fileContent = await readFile(sourcePath, "utf8");
    const content =
      fileName === "environment.md"
        ? `${fileContent.trim()}\n\n${generateEnvironmentMarkdown(cwd)}`
        : fileContent;
    sections.push({ name: path.basename(fileName, ".md"), sourcePath, content });
  }
  return sections;
}

function renderSkillsIndex(skills: readonly SkillSummary[]): string {
  if (skills.length === 0) {
    return "# Available Skills\n\nNo skills are registered for this domain.";
  }
  return [
    "# Available Skills",
    "",
    ...skills.map((skill) => `- ${skill.name}: ${skill.description}`),
  ].join("\n");
}

function generateEnvironmentMarkdown(cwd: string): string {
  return ["## Generated Environment", "", `- cwd: ${cwd}`, `- platform: ${process.platform}`].join(
    "\n",
  );
}
