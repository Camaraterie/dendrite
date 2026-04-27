import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import { parseDocument } from "yaml";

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

interface DomainDefinition {
  readonly name: string;
  readonly description?: string;
  readonly extends?: string;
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
  const domains = await loadDomainChain(domainsDir, domainName);
  const domainPromptSections = await loadDomainPromptSections(domainsDir, domains);
  const skills = await loadSkillSummaries(domainsDir, domains);
  const memoryIndex = await loadMemoryIndex(dendriteHome, options.projectName);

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

async function loadDomainChain(
  domainsDir: string,
  domainName: string,
): Promise<DomainDefinition[]> {
  const byName = new Map<string, DomainDefinition>();
  let currentName: string | undefined = domainName;
  const chain: DomainDefinition[] = [];

  while (currentName) {
    if (byName.has(currentName)) {
      throw new Error(`Domain inheritance cycle at ${currentName}`);
    }

    const domain = await readDomainDefinition(domainsDir, currentName);
    byName.set(currentName, domain);
    chain.unshift(domain);

    if (domain.name === "base") {
      currentName = undefined;
    } else {
      currentName = domain.extends ?? "base";
    }
  }

  if (chain.length > 3) {
    throw new Error(`Domain inheritance depth exceeds max 2 for ${domainName}`);
  }

  return chain;
}

async function readDomainDefinition(
  domainsDir: string,
  domainName: string,
): Promise<DomainDefinition> {
  const domainPath = path.join(domainsDir, domainName, "domain.yaml");
  const text = await readFile(domainPath, "utf8").catch((error: unknown) => {
    if (isNodeError(error) && error.code === "ENOENT") {
      throw new Error(`Domain '${domainName}' not found at ${domainPath}`);
    }
    throw error;
  });
  const doc = parseDocument(text);
  if (doc.errors.length > 0) {
    throw new Error(
      `Invalid domain.yaml for ${domainName}: ${doc.errors[0]?.message ?? "parse error"}`,
    );
  }
  const value = doc.toJSON();
  if (!isRecord(value) || typeof value.name !== "string") {
    throw new Error(`Domain '${domainName}' must declare a string name`);
  }
  return {
    name: value.name,
    description: typeof value.description === "string" ? value.description : undefined,
    extends: typeof value.extends === "string" ? value.extends : undefined,
  };
}

async function loadDomainPromptSections(
  domainsDir: string,
  domains: readonly DomainDefinition[],
): Promise<PromptSection[]> {
  const sections: PromptSection[] = [];
  for (const domain of domains) {
    const promptsDir = path.join(domainsDir, domain.name, "prompts");
    for (const filePath of await listMarkdownFiles(promptsDir)) {
      sections.push({
        name: `domain:${domain.name}:${path.basename(filePath, ".md")}`,
        sourcePath: filePath,
        content: await readFile(filePath, "utf8"),
      });
    }
  }
  return sections;
}

async function loadSkillSummaries(
  domainsDir: string,
  domains: readonly DomainDefinition[],
): Promise<SkillSummary[]> {
  const skills = new Map<string, SkillSummary>();
  for (const domain of domains) {
    const skillsDir = path.join(domainsDir, domain.name, "skills");
    for (const filePath of await listMarkdownFiles(skillsDir)) {
      const summary = await readSkillSummary(filePath);
      skills.set(summary.name, summary);
    }
  }
  return Array.from(skills.values()).sort((left, right) => left.name.localeCompare(right.name));
}

async function readSkillSummary(filePath: string): Promise<SkillSummary> {
  const text = await readFile(filePath, "utf8");
  const frontmatter = parseFrontmatter(text);
  const name =
    typeof frontmatter.name === "string" ? frontmatter.name : path.basename(filePath, ".md");
  const description =
    typeof frontmatter.description === "string" ? frontmatter.description : "No description";
  return { name, description, sourcePath: filePath };
}

async function listMarkdownFiles(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir);
    const files: string[] = [];
    for (const entry of entries.sort()) {
      const filePath = path.join(dir, entry);
      if ((await stat(filePath)).isFile() && entry.endsWith(".md")) {
        files.push(filePath);
      }
    }
    return files;
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return [];
    }
    throw error;
  }
}

async function loadMemoryIndex(
  dendriteHome: string,
  projectName: string | undefined,
): Promise<string> {
  const parts: string[] = [];
  const globalMemory = await readOptional(path.join(dendriteHome, "memory", "MEMORY.md"));
  if (globalMemory) {
    parts.push(`# Global Memory Index\n\n${globalMemory.trim()}`);
  }
  if (projectName) {
    const projectMemory = await readOptional(
      path.join(dendriteHome, "projects", projectName, "memory", "MEMORY.md"),
    );
    if (projectMemory) {
      parts.push(`# Project Memory Index\n\n${projectMemory.trim()}`);
    }
  }
  return parts.join("\n\n");
}

async function readOptional(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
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

function parseFrontmatter(text: string): Record<string, unknown> {
  if (!text.startsWith("---\n")) {
    return {};
  }
  const end = text.indexOf("\n---", 4);
  if (end === -1) {
    return {};
  }
  const doc = parseDocument(text.slice(4, end));
  if (doc.errors.length > 0) {
    return {};
  }
  const value = doc.toJSON();
  return isRecord(value) ? value : {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
