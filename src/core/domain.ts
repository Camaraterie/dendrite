import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

import { parseDocument } from "yaml";

export interface DomainDefinition {
  readonly name: string;
  readonly description?: string;
  readonly extends?: string;
  readonly allowedTools: readonly string[];
  readonly overrides: DomainAssetOverrides;
  readonly adds: DomainAssetAdds;
}

export interface DomainAssetOverrides {
  readonly prompts: Readonly<Record<string, string>>;
  readonly skills: Readonly<Record<string, string>>;
  readonly agents: Readonly<Record<string, string>>;
}

export interface DomainAssetAdds {
  readonly prompts: readonly string[];
  readonly skills: readonly string[];
  readonly agents: readonly string[];
  readonly allowedTools: readonly string[];
}

export interface PromptAsset {
  readonly key: string;
  readonly domainName: string;
  readonly sourcePath: string;
  readonly content: string;
}

export interface Skill {
  readonly name: string;
  readonly description: string;
  readonly version?: number;
  readonly frontmatter: Record<string, unknown>;
  readonly body: string;
  readonly steps: readonly string[];
  readonly verification: readonly string[];
  readonly successCriteria: readonly string[];
  readonly sourcePath: string;
  readonly domainName: string;
}

export type AgentPermissionMode = "default" | "plan" | "acceptEdits" | "auto" | "supervised";
export type AgentMemoryScope = "none" | "project" | "global";
export type AgentIsolation = "none" | "worktree" | "container";

export interface AgentDefinition {
  readonly name: string;
  readonly description?: string;
  readonly model: string;
  readonly allowedTools: readonly string[];
  readonly disallowedTools: readonly string[];
  readonly maxTurns: number;
  readonly outputBudget: number;
  readonly permissionMode: AgentPermissionMode;
  readonly memoryScope: AgentMemoryScope;
  readonly isolation: AgentIsolation;
  readonly hooks: Record<string, unknown>;
  readonly frontmatter: Record<string, unknown>;
  readonly body: string;
  readonly sourcePath: string;
  readonly domainName: string;
}

export interface ResolvedDomain {
  readonly name: string;
  readonly chain: readonly DomainDefinition[];
  readonly prompts: ReadonlyMap<string, PromptAsset>;
  readonly skills: ReadonlyMap<string, Skill>;
  readonly agents: ReadonlyMap<string, AgentDefinition>;
  readonly allowedTools: readonly string[];
}

export interface ResolveDomainOptions {
  readonly domainsDir: string;
  readonly domainName: string;
}

export class DomainLoadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DomainLoadError";
  }
}

export interface SkillRunExpansion {
  readonly name: string;
  readonly description: string;
  readonly instructions: string;
  readonly steps: readonly string[];
  readonly verification: readonly string[];
  readonly successCriteria: readonly string[];
  readonly sourcePath: string;
}

export class SkillCatalog {
  readonly #domainsDir: string;
  readonly #domainName: string;

  constructor(options: ResolveDomainOptions) {
    this.#domainsDir = options.domainsDir;
    this.#domainName = options.domainName;
  }

  async list(): Promise<Skill[]> {
    return Array.from(
      (
        await resolveDomain({ domainsDir: this.#domainsDir, domainName: this.#domainName })
      ).skills.values(),
    );
  }

  async get(name: string): Promise<Skill> {
    const domain = await resolveDomain({
      domainsDir: this.#domainsDir,
      domainName: this.#domainName,
    });
    const skill = domain.skills.get(name);
    if (!skill) {
      throw new DomainLoadError(`Skill '${name}' not found in domain '${this.#domainName}'`);
    }
    return skill;
  }

  async expand(name: string): Promise<SkillRunExpansion> {
    const skill = await this.get(name);
    return {
      name: skill.name,
      description: skill.description,
      instructions: skill.body.trim(),
      steps: skill.steps,
      verification: skill.verification,
      successCriteria: skill.successCriteria,
      sourcePath: skill.sourcePath,
    };
  }
}

export async function resolveDomain(options: ResolveDomainOptions): Promise<ResolvedDomain> {
  const chain = await loadDomainChain(options.domainsDir, options.domainName);
  const prompts = new Map<string, PromptAsset>();
  const skills = new Map<string, Skill>();
  const agents = new Map<string, AgentDefinition>();
  const allowedTools = new Set<string>();

  for (const domain of chain) {
    for (const tool of domain.allowedTools) {
      allowedTools.add(tool);
    }
    for (const tool of domain.adds.allowedTools) {
      allowedTools.add(tool);
    }

    for (const prompt of await loadDefaultPrompts(options.domainsDir, domain.name)) {
      prompts.set(prompt.key, prompt);
    }
    for (const skill of await loadDefaultSkills(options.domainsDir, domain.name)) {
      skills.set(skill.name, skill);
    }
    for (const agent of await loadDefaultAgents(options.domainsDir, domain.name)) {
      agents.set(agent.name, agent);
    }

    for (const [key, relativePath] of Object.entries(domain.overrides.prompts)) {
      prompts.set(key, await loadPromptAsset(options.domainsDir, domain.name, key, relativePath));
    }
    for (const [key, relativePath] of Object.entries(domain.overrides.skills)) {
      const skill = await loadSkillFile(
        resolveDomainAssetPath(options.domainsDir, domain.name, relativePath),
        domain.name,
      );
      skills.set(key, { ...skill, name: key });
    }
    for (const [key, relativePath] of Object.entries(domain.overrides.agents)) {
      const agent = await loadAgentFile(
        resolveDomainAssetPath(options.domainsDir, domain.name, relativePath),
        domain.name,
      );
      agents.set(key, { ...agent, name: key });
    }

    for (const relativePath of domain.adds.prompts) {
      const prompt = await loadPromptAsset(
        options.domainsDir,
        domain.name,
        path.basename(relativePath, ".md"),
        relativePath,
      );
      prompts.set(prompt.key, prompt);
    }
    for (const relativePath of domain.adds.skills) {
      const skill = await loadSkillFile(
        resolveDomainAssetPath(options.domainsDir, domain.name, relativePath),
        domain.name,
      );
      skills.set(skill.name, skill);
    }
    for (const relativePath of domain.adds.agents) {
      const agent = await loadAgentFile(
        resolveDomainAssetPath(options.domainsDir, domain.name, relativePath),
        domain.name,
      );
      agents.set(agent.name, agent);
    }
  }

  for (const agent of agents.values()) {
    validateAgentToolMentions(agent);
  }

  return {
    name: options.domainName,
    chain,
    prompts,
    skills,
    agents,
    allowedTools: Array.from(allowedTools).sort(),
  };
}

export async function loadSkillFile(filePath: string, domainName = "unknown"): Promise<Skill> {
  const text = await readFile(filePath, "utf8");
  const { frontmatter, body } = parseMarkdownFrontmatter(text);
  const name = stringField(frontmatter, "name") ?? path.basename(path.dirname(filePath));
  const description = stringField(frontmatter, "description") ?? "No description";
  return {
    name,
    description,
    version: numberField(frontmatter, "version"),
    frontmatter,
    body,
    steps: parseMarkdownListSection(body, "Steps"),
    verification: parseMarkdownListSection(body, "Verification"),
    successCriteria: parseMarkdownListSection(body, "Success Criteria"),
    sourcePath: filePath,
    domainName,
  };
}

export async function loadAgentFile(
  filePath: string,
  domainName = "unknown",
): Promise<AgentDefinition> {
  const text = await readFile(filePath, "utf8");
  const { frontmatter, body } = parseMarkdownFrontmatter(text);
  const name = requiredString(frontmatter, "name", filePath);
  return {
    name,
    description: stringField(frontmatter, "description"),
    model: stringField(frontmatter, "model") ?? "inherit",
    allowedTools: stringArrayField(frontmatter, "allowed_tools"),
    disallowedTools: stringArrayField(frontmatter, "disallowed_tools"),
    maxTurns: numberField(frontmatter, "max_turns") ?? 10,
    outputBudget: numberField(frontmatter, "output_budget") ?? 2_048,
    permissionMode: permissionModeField(frontmatter.permission_mode),
    memoryScope: memoryScopeField(frontmatter.memory_scope),
    isolation: isolationField(frontmatter.isolation),
    hooks: isRecord(frontmatter.hooks) ? frontmatter.hooks : {},
    frontmatter,
    body,
    sourcePath: filePath,
    domainName,
  };
}

export function skillSummaryLines(skills: Iterable<Skill>): string[] {
  return Array.from(skills)
    .sort((left, right) => left.name.localeCompare(right.name))
    .map((skill) => `- ${skill.name}: ${skill.description}`);
}

export function validateAgentToolMentions(agent: AgentDefinition): void {
  const allowed = new Set(agent.allowedTools);
  const mentioned = extractToolMentions(agent.body);
  const missing = Array.from(mentioned).filter((tool) => !allowed.has(tool));
  if (missing.length > 0) {
    throw new DomainLoadError(
      `Agent '${agent.name}' mentions tool(s) not in allowed_tools: ${missing.join(", ")}`,
    );
  }
}

export function extractToolMentions(body: string): Set<string> {
  const knownTools = new Set([
    "read_file",
    "write_file",
    "run_command",
    "memory_read",
    "skill_run",
  ]);
  const mentioned = new Set<string>();
  for (const tool of knownTools) {
    if (new RegExp(`\\b${tool}\\b`, "u").test(body)) {
      mentioned.add(tool);
    }
  }
  for (const match of body.matchAll(/`([a-z][a-z0-9_]*)(?:\([^`]*)?`/gu)) {
    if (match[1] && knownTools.has(match[1])) {
      mentioned.add(match[1]);
    }
  }
  for (const match of body.matchAll(/\b([a-z][a-z0-9_]+)\s*\(/gu)) {
    if (match[1] && knownTools.has(match[1])) {
      mentioned.add(match[1]);
    }
  }
  return mentioned;
}

async function loadDomainChain(
  domainsDir: string,
  domainName: string,
): Promise<DomainDefinition[]> {
  const chain: DomainDefinition[] = [];
  const seen = new Set<string>();
  let currentName: string | undefined = domainName;
  while (currentName) {
    if (seen.has(currentName)) {
      throw new DomainLoadError(`Domain inheritance cycle at ${currentName}`);
    }
    seen.add(currentName);
    const domain = await loadDomainDefinition(domainsDir, currentName);
    chain.unshift(domain);
    currentName = domain.name === "base" ? undefined : (domain.extends ?? "base");
  }
  if (chain.length > 3) {
    throw new DomainLoadError(`Domain inheritance depth exceeds max depth 2 for ${domainName}`);
  }
  return chain;
}

async function loadDomainDefinition(
  domainsDir: string,
  domainName: string,
): Promise<DomainDefinition> {
  const filePath = path.join(domainsDir, domainName, "domain.yaml");
  const text = await readFile(filePath, "utf8").catch((error: unknown) => {
    if (isNodeError(error) && error.code === "ENOENT") {
      throw new DomainLoadError(`Domain '${domainName}' not found at ${filePath}`);
    }
    throw error;
  });
  const doc = parseDocument(text);
  if (doc.errors.length > 0) {
    throw new DomainLoadError(`Invalid ${filePath}: ${doc.errors[0]?.message ?? "parse error"}`);
  }
  const value = doc.toJSON();
  if (!isRecord(value) || typeof value.name !== "string") {
    throw new DomainLoadError(`${filePath} must declare a string name`);
  }
  return {
    name: value.name,
    description: stringField(value, "description"),
    extends: stringField(value, "extends"),
    allowedTools: stringArrayField(value, "allowed_tools"),
    overrides: parseOverrides(value.overrides),
    adds: parseAdds(value.adds),
  };
}

async function loadDefaultPrompts(domainsDir: string, domainName: string): Promise<PromptAsset[]> {
  const promptsDir = path.join(domainsDir, domainName, "prompts");
  return await Promise.all(
    (await listMarkdownFiles(promptsDir)).map(async (filePath) => ({
      key: path.basename(filePath, ".md"),
      domainName,
      sourcePath: filePath,
      content: await readFile(filePath, "utf8"),
    })),
  );
}

async function loadDefaultSkills(domainsDir: string, domainName: string): Promise<Skill[]> {
  const skillsDir = path.join(domainsDir, domainName, "skills");
  const files = await listSkillFiles(skillsDir);
  return await Promise.all(files.map((file) => loadSkillFile(file, domainName)));
}

async function loadDefaultAgents(
  domainsDir: string,
  domainName: string,
): Promise<AgentDefinition[]> {
  const agentsDir = path.join(domainsDir, domainName, "agents");
  return await Promise.all(
    (await listMarkdownFiles(agentsDir)).map((file) => loadAgentFile(file, domainName)),
  );
}

async function loadPromptAsset(
  domainsDir: string,
  domainName: string,
  key: string,
  relativePath: string,
): Promise<PromptAsset> {
  const filePath = resolveDomainAssetPath(domainsDir, domainName, relativePath);
  return { key, domainName, sourcePath: filePath, content: await readFile(filePath, "utf8") };
}

async function listSkillFiles(skillsDir: string): Promise<string[]> {
  const files: string[] = [];
  try {
    const entries = await readdir(skillsDir, { withFileTypes: true });
    for (const entry of entries) {
      const entryPath = path.join(skillsDir, entry.name);
      if (entry.isDirectory()) {
        const skillPath = path.join(entryPath, "SKILL.md");
        if (await isFile(skillPath)) {
          files.push(skillPath);
        }
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        files.push(entryPath);
      }
    }
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return [];
    }
    throw error;
  }
  return files.sort();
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

async function isFile(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

function resolveDomainAssetPath(
  domainsDir: string,
  domainName: string,
  relativePath: string,
): string {
  if (path.isAbsolute(relativePath)) {
    return relativePath;
  }
  const localPrefixes = ["skills/", "prompts/", "agents/", "teams/", "hooks/", "evals/"];
  if (localPrefixes.some((prefix) => relativePath.startsWith(prefix))) {
    return path.resolve(domainsDir, domainName, relativePath);
  }
  if (relativePath.includes("/")) {
    return path.resolve(domainsDir, relativePath);
  }
  return path.resolve(domainsDir, domainName, relativePath);
}

function parseOverrides(value: unknown): DomainAssetOverrides {
  const record = isRecord(value) ? value : {};
  return {
    prompts: recordOfStrings(record.prompts),
    skills: recordOfStrings(record.skills),
    agents: recordOfStrings(record.agents),
  };
}

function parseAdds(value: unknown): DomainAssetAdds {
  const record = isRecord(value) ? value : {};
  return {
    prompts: stringArrayField(record, "prompts"),
    skills: stringArrayField(record, "skills"),
    agents: stringArrayField(record, "agents"),
    allowedTools: stringArrayField(record, "allowed_tools"),
  };
}

function parseMarkdownFrontmatter(text: string): {
  readonly frontmatter: Record<string, unknown>;
  readonly body: string;
} {
  if (!text.startsWith("---\n")) {
    return { frontmatter: {}, body: text };
  }
  const end = text.indexOf("\n---", 4);
  if (end === -1) {
    return { frontmatter: {}, body: text };
  }
  const doc = parseDocument(text.slice(4, end));
  const parsed = doc.errors.length === 0 ? doc.toJSON() : undefined;
  return {
    frontmatter: isRecord(parsed) ? parsed : {},
    body: text.slice(end + "\n---".length).replace(/^\r?\n/u, ""),
  };
}

function parseMarkdownListSection(body: string, sectionName: string): string[] {
  const lines = body.split(/\r?\n/u);
  const start = lines.findIndex(
    (line) => line.trim().toLowerCase() === `## ${sectionName}`.toLowerCase(),
  );
  if (start === -1) {
    return [];
  }
  const items: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^##\s+/u.test(line)) {
      break;
    }
    const match = /^\s*(?:[-*]|\d+[.)])\s+(?<item>.+)$/u.exec(line);
    if (match?.groups?.item) {
      items.push(match.groups.item.trim());
    }
  }
  return items;
}

function recordOfStrings(value: unknown): Record<string, string> {
  if (!isRecord(value)) {
    return {};
  }
  const output: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === "string") {
      output[key] = item;
    }
  }
  return output;
}

function stringArrayField(record: Record<string, unknown>, field: string): string[] {
  const value = record[field];
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function requiredString(record: Record<string, unknown>, field: string, filePath: string): string {
  const value = stringField(record, field);
  if (!value) {
    throw new DomainLoadError(`${filePath} must declare ${field}`);
  }
  return value;
}

function stringField(record: Record<string, unknown>, field: string): string | undefined {
  return typeof record[field] === "string" ? record[field] : undefined;
}

function numberField(record: Record<string, unknown>, field: string): number | undefined {
  return typeof record[field] === "number" ? record[field] : undefined;
}

function permissionModeField(value: unknown): AgentPermissionMode {
  return value === "default" ||
    value === "plan" ||
    value === "acceptEdits" ||
    value === "auto" ||
    value === "supervised"
    ? value
    : "default";
}

function memoryScopeField(value: unknown): AgentMemoryScope {
  return value === "none" || value === "project" || value === "global" ? value : "none";
}

function isolationField(value: unknown): AgentIsolation {
  return value === "none" || value === "worktree" || value === "container" ? value : "none";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
