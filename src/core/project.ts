import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

export interface ProjectRegistryEntry {
  readonly cwd: string;
  readonly registry_id?: string;
  readonly first_seen: string;
  readonly last_seen: string;
  readonly default_domain?: string;
}

export type ProjectRegistry = Record<string, ProjectRegistryEntry>;

export interface ResolvedProject {
  readonly name: string;
  readonly entry: ProjectRegistryEntry;
  readonly registryPath: string;
  readonly projectDir: string;
}

export interface ResolveProjectOptions {
  readonly cwd?: string;
  readonly dendriteHome?: string;
  readonly cortexRegistryPath?: string;
  readonly defaultDomain?: string;
  readonly now?: () => Date;
}

interface CortexMatch {
  readonly name: string;
  readonly registryId: string;
}

export async function resolveProject(
  options: ResolveProjectOptions = {},
): Promise<ResolvedProject> {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const dendriteHome = options.dendriteHome ?? path.join(homedir(), ".dendrite");
  const registryPath = path.join(dendriteHome, "projects", "PROJECTS.json");
  const now = (options.now ?? (() => new Date()))().toISOString();
  const registry = await readProjectRegistry(registryPath);

  const existing = Object.entries(registry).find(([, entry]) => path.resolve(entry.cwd) === cwd);
  if (existing) {
    const [name, entry] = existing;
    const updated = { ...entry, last_seen: now };
    registry[name] = updated;
    await writeProjectRegistry(registryPath, registry);
    await writeProjectJson(dendriteHome, name, updated);
    return {
      name,
      entry: updated,
      registryPath,
      projectDir: path.join(dendriteHome, "projects", name),
    };
  }

  const cortexMatch = await findCortexMatch(cwd, options.cortexRegistryPath);
  const baseName = sanitizeProjectName(cortexMatch?.name ?? (path.basename(cwd) || "_adhoc"));
  const name = uniqueProjectName(baseName, cwd, registry);
  const entry: ProjectRegistryEntry = {
    cwd,
    registry_id: cortexMatch?.registryId,
    first_seen: now,
    last_seen: now,
    default_domain: options.defaultDomain,
  };
  registry[name] = entry;
  await writeProjectRegistry(registryPath, registry);
  await writeProjectJson(dendriteHome, name, entry);

  return {
    name,
    entry,
    registryPath,
    projectDir: path.join(dendriteHome, "projects", name),
  };
}

export async function readProjectRegistry(registryPath: string): Promise<ProjectRegistry> {
  try {
    const text = await readFile(registryPath, "utf8");
    const parsed = JSON.parse(text) as unknown;
    return isProjectRegistry(parsed) ? parsed : {};
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return {};
    }
    throw error;
  }
}

async function writeProjectRegistry(
  registryPath: string,
  registry: ProjectRegistry,
): Promise<void> {
  await mkdir(path.dirname(registryPath), { recursive: true });
  await writeFile(registryPath, `${JSON.stringify(registry, null, 2)}\n`, "utf8");
}

async function writeProjectJson(
  dendriteHome: string,
  projectName: string,
  entry: ProjectRegistryEntry,
): Promise<void> {
  const projectDir = path.join(dendriteHome, "projects", projectName);
  await mkdir(projectDir, { recursive: true });
  await writeFile(
    path.join(projectDir, "project.json"),
    `${JSON.stringify(entry, null, 2)}\n`,
    "utf8",
  );
}

async function findCortexMatch(
  cwd: string,
  cortexRegistryPath: string | undefined,
): Promise<CortexMatch | undefined> {
  const registryPath =
    cortexRegistryPath ?? path.join(homedir(), "clawd", "projects", "cortex", "registry.json");
  let text: string;
  try {
    text = await readFile(registryPath, "utf8");
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }

  const parsed = JSON.parse(text) as unknown;
  for (const candidate of cortexCandidates(parsed)) {
    if (path.resolve(candidate.cwd) === cwd) {
      return { name: candidate.name, registryId: candidate.registryId };
    }
  }
  return undefined;
}

function cortexCandidates(
  value: unknown,
): Array<{ name: string; cwd: string; registryId: string }> {
  if (!isRecord(value)) {
    return [];
  }

  if (Array.isArray(value.projects)) {
    return value.projects.flatMap((entry) => cortexCandidateFromRecord(entry));
  }

  return Object.entries(value).flatMap(([name, entry]) => cortexCandidateFromRecord(entry, name));
}

function cortexCandidateFromRecord(
  value: unknown,
  fallbackName?: string,
): Array<{ name: string; cwd: string; registryId: string }> {
  if (!isRecord(value)) {
    return [];
  }
  const cwd = stringField(value, "cwd") ?? stringField(value, "path");
  if (!cwd) {
    return [];
  }
  const name = stringField(value, "name") ?? fallbackName;
  if (!name) {
    return [];
  }
  return [
    {
      name,
      cwd,
      registryId: stringField(value, "registry_id") ?? stringField(value, "id") ?? name,
    },
  ];
}

function uniqueProjectName(baseName: string, cwd: string, registry: ProjectRegistry): string {
  let candidate = baseName;
  let suffix = 2;
  while (registry[candidate] && path.resolve(registry[candidate].cwd) !== cwd) {
    candidate = `${baseName}_${suffix}`;
    suffix += 1;
  }
  return candidate;
}

function sanitizeProjectName(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]+/g, "_");
}

function isProjectRegistry(value: unknown): value is ProjectRegistry {
  if (!isRecord(value)) {
    return false;
  }
  return Object.values(value).every(
    (entry) =>
      isRecord(entry) && typeof entry.cwd === "string" && typeof entry.first_seen === "string",
  );
}

function stringField(record: Record<string, unknown>, field: string): string | undefined {
  return typeof record[field] === "string" ? record[field] : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
