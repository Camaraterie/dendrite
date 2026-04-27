import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { parseDocument, stringify } from "yaml";

import { resolveDomain } from "./core/domain.js";

export interface BakeBundle {
  metadata: {
    name: string;
    version: string;
    baked_at: string;
    domain_lineage: readonly string[];
    eval_score_at_bake: number;
    hash: string;
  };
  files: readonly BundleFile[];
}

export interface BundleFile {
  readonly path: string;
  readonly content: string;
}

export interface BakeOptions {
  readonly domain: string;
  readonly repoRoot?: string;
  readonly outFile: string;
  readonly version?: string;
  readonly now?: () => Date;
}

export interface BakeQualityGates {
  readonly min_overall_score?: number;
  readonly min_per_artifact_score?: number;
  readonly min_holdout_score?: number;
  readonly no_automatic_fails?: boolean;
  readonly no_critical_weaknesses?: boolean;
}

export async function bakeDomain(options: BakeOptions): Promise<BakeBundle> {
  const repoRoot = options.repoRoot ?? process.cwd();
  const gates = await loadBakeConfig(path.join(repoRoot, "bake.config.yaml"));
  const evalSummary = await readEvalSummary(
    path.join(repoRoot, "evals", "results", "summary.json"),
  );
  enforceQualityGates(gates, evalSummary);

  const resolved = await resolveDomain({
    domainsDir: path.join(repoRoot, "domains"),
    domainName: options.domain,
  });
  const files = await collectDomainFiles(
    repoRoot,
    resolved.chain.map((domain) => domain.name),
  );
  const bundleBase: BakeBundle = {
    metadata: {
      name: options.domain,
      version: options.version ?? "0.0.0",
      baked_at: (options.now ?? (() => new Date()))().toISOString(),
      domain_lineage: resolved.chain.map((domain) => domain.name),
      eval_score_at_bake: evalSummary?.overallScore ?? 1,
      hash: "",
    },
    files,
  };
  const hash = hashBundle(bundleBase);
  const bundle: BakeBundle = { ...bundleBase, metadata: { ...bundleBase.metadata, hash } };
  await mkdir(path.dirname(options.outFile), { recursive: true });
  await writeFile(options.outFile, stringify(bundle), "utf8");
  await writeFile(
    `${options.outFile}.sha256`,
    `${hash}  ${path.basename(options.outFile)}\n`,
    "utf8",
  );
  return bundle;
}

export async function loadBundle(filePath: string): Promise<BakeBundle> {
  const doc = parseDocument(await readFile(filePath, "utf8"));
  if (doc.errors.length > 0) {
    throw new Error(`Invalid bundle ${filePath}: ${doc.errors[0]?.message ?? "parse error"}`);
  }
  const value = doc.toJSON();
  if (!isBundle(value)) {
    throw new Error(`Invalid bundle shape: ${filePath}`);
  }
  const expected = value.metadata.hash;
  const actual = hashBundle({ ...value, metadata: { ...value.metadata, hash: "" } });
  if (expected !== actual) {
    throw new Error(`Bundle hash mismatch for ${filePath}`);
  }
  return value;
}

export async function verifyBundleHash(filePath: string): Promise<boolean> {
  const bundle = await loadBundle(filePath);
  const expected = (await readFile(`${filePath}.sha256`, "utf8")).split(/\s+/u)[0];
  return bundle.metadata.hash === expected;
}

export class FrozenBundleRuntime {
  readonly #bundle: BakeBundle;

  constructor(bundle: BakeBundle) {
    this.#bundle = bundle;
  }

  systemPrompt(): string {
    return this.#bundle.files
      .filter(
        (file) =>
          file.path.includes("/prompts/") ||
          file.path.includes("/skills/") ||
          file.path.includes("system_prompt/"),
      )
      .map((file) => file.content.trim())
      .filter(Boolean)
      .join("\n\n");
  }

  readFile(bundlePath: string): string {
    const file = this.#bundle.files.find((candidate) => candidate.path === bundlePath);
    if (!file) {
      throw new Error(`Bundle file not found: ${bundlePath}`);
    }
    return file.content;
  }
}

export async function initFromBundle(bundleFile: string, outRoot: string): Promise<void> {
  const bundle = await loadBundle(bundleFile);
  for (const file of bundle.files) {
    const outPath = safeResolve(outRoot, file.path);
    await mkdir(path.dirname(outPath), { recursive: true });
    await writeFile(outPath, file.content, "utf8");
  }
}

export async function diffBundles(leftPath: string, rightPath: string): Promise<string> {
  const left = await loadBundle(leftPath);
  const right = await loadBundle(rightPath);
  const leftFiles = new Map(left.files.map((file) => [file.path, file.content]));
  const rightFiles = new Map(right.files.map((file) => [file.path, file.content]));
  const lines: string[] = [];
  for (const filePath of [...new Set([...leftFiles.keys(), ...rightFiles.keys()])].sort()) {
    if (!leftFiles.has(filePath)) {
      lines.push(`Added: ${filePath}`);
    } else if (!rightFiles.has(filePath)) {
      lines.push(`Removed: ${filePath}`);
    } else if (leftFiles.get(filePath) !== rightFiles.get(filePath)) {
      lines.push(`Modified: ${filePath}`);
    }
  }
  return lines.length > 0 ? lines.join("\n") : "No differences";
}

async function collectDomainFiles(
  repoRoot: string,
  domainLineage: readonly string[],
): Promise<BundleFile[]> {
  const files: BundleFile[] = [];
  for (const domain of domainLineage) {
    await walk(path.join(repoRoot, "domains", domain), files, repoRoot);
  }
  return files.sort((left, right) => left.path.localeCompare(right.path));
}

async function walk(dir: string, files: BundleFile[], repoRoot: string): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const entryPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await walk(entryPath, files, repoRoot);
    } else if (/\.(md|ya?ml)$/u.test(entry.name)) {
      files.push({
        path: path.relative(repoRoot, entryPath).replace(/\\/g, "/"),
        content: await readFile(entryPath, "utf8"),
      });
    }
  }
}

async function loadBakeConfig(filePath: string): Promise<BakeQualityGates> {
  try {
    const doc = parseDocument(await readFile(filePath, "utf8"));
    const value = doc.toJSON();
    return isRecord(value) ? (value as BakeQualityGates) : {};
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return {};
    }
    throw error;
  }
}

async function readEvalSummary(
  filePath: string,
): Promise<
  | {
      overallScore: number;
      artifacts?: readonly {
        score: number;
        holdoutScore?: number | null;
        criticalWeaknesses?: number;
        automaticFails?: number;
      }[];
    }
  | undefined
> {
  try {
    const value = JSON.parse(await readFile(filePath, "utf8")) as unknown;
    if (isRecord(value) && typeof value.overallScore === "number") {
      return value as {
        overallScore: number;
        artifacts?: readonly {
          score: number;
          holdoutScore?: number | null;
          criticalWeaknesses?: number;
          automaticFails?: number;
        }[];
      };
    }
    return undefined;
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

function enforceQualityGates(
  gates: BakeQualityGates,
  summary: Awaited<ReturnType<typeof readEvalSummary>>,
): void {
  if (!summary) {
    return;
  }
  if (gates.min_overall_score !== undefined && summary.overallScore < gates.min_overall_score) {
    throw new Error(
      `Bake quality gate failed: overall score ${summary.overallScore} < ${gates.min_overall_score}`,
    );
  }
  for (const artifact of summary.artifacts ?? []) {
    if (
      gates.min_per_artifact_score !== undefined &&
      artifact.score < gates.min_per_artifact_score
    ) {
      throw new Error("Bake quality gate failed: per-artifact score");
    }
    if (
      gates.min_holdout_score !== undefined &&
      (artifact.holdoutScore ?? 1) < gates.min_holdout_score
    ) {
      throw new Error("Bake quality gate failed: holdout score");
    }
    if (gates.no_automatic_fails && (artifact.automaticFails ?? 0) > 0) {
      throw new Error("Bake quality gate failed: automatic fail");
    }
    if (gates.no_critical_weaknesses && (artifact.criticalWeaknesses ?? 0) > 0) {
      throw new Error("Bake quality gate failed: critical weakness");
    }
  }
}

function hashBundle(bundle: BakeBundle): string {
  return createHash("sha256")
    .update(JSON.stringify({ ...bundle, metadata: { ...bundle.metadata, hash: "" } }))
    .digest("hex");
}

function safeResolve(root: string, relativePath: string): string {
  const absolute = path.resolve(root, relativePath);
  const relative = path.relative(root, absolute);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`Bundle path escapes output root: ${relativePath}`);
  }
  return absolute;
}

function isBundle(value: unknown): value is BakeBundle {
  return (
    isRecord(value) &&
    isRecord(value.metadata) &&
    typeof value.metadata.name === "string" &&
    typeof value.metadata.hash === "string" &&
    Array.isArray(value.files) &&
    value.files.every(
      (file) => isRecord(file) && typeof file.path === "string" && typeof file.content === "string",
    )
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
