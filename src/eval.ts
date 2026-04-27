import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { parseDocument } from "yaml";

import type { Judge } from "./judge.js";

export type EvalScoring = "binary" | "rubric";

export interface EvalCase {
  readonly name: string;
  readonly description: string;
  readonly task: string;
  readonly available_tools: readonly string[];
  readonly max_turns: number;
  readonly expected_behaviors: readonly string[];
  readonly anti_behaviors: readonly string[];
  readonly scoring: EvalScoring;
  readonly rubric?: RubricSpec;
  readonly holdout: boolean;
}

export interface RubricSpec {
  readonly dimensions: readonly RubricDimension[];
  readonly pass_threshold: number;
  readonly automatic_fail: readonly string[];
}

export interface RubricDimension {
  readonly name: string;
  readonly levels: Record<string, string>;
}

export interface EvalTranscript {
  readonly text: string;
  readonly toolCalls?: readonly string[];
}

export interface EvalExecutor {
  run(testCase: EvalCase): Promise<EvalTranscript>;
}

export interface CriterionResult {
  readonly criterion: string;
  readonly pass: boolean;
  readonly raw: string;
}

export interface EvalCaseResult {
  readonly name: string;
  readonly holdout: boolean;
  readonly pass: boolean;
  readonly score: number;
  readonly maxScore: number;
  readonly criteria: readonly CriterionResult[];
  readonly rubricScores?: readonly {
    readonly dimension: string;
    readonly score: number;
    readonly raw: string;
  }[];
}

export interface ArtifactEvalResult {
  readonly artifactPath: string;
  readonly score: number;
  readonly visibleScore: number;
  readonly holdoutScore: number | null;
  readonly passed: boolean;
  readonly cases: readonly EvalCaseResult[];
  readonly visibleCases: readonly EvalCaseResult[];
  readonly holdoutCases: readonly EvalCaseResult[];
  readonly createdAt: string;
}

export interface EvalRunOptions {
  readonly artifactPath: string;
  readonly cases: readonly EvalCase[];
}

export class EvalRunner {
  readonly #judge: Judge;
  readonly #executor: EvalExecutor;

  constructor(judge: Judge, executor: EvalExecutor) {
    this.#judge = judge;
    this.#executor = executor;
  }

  async runArtifact(options: EvalRunOptions): Promise<ArtifactEvalResult> {
    const cases: EvalCaseResult[] = [];
    for (const testCase of options.cases) {
      cases.push(await this.#runCase(testCase));
    }
    const visibleCases = cases.filter((testCase) => !testCase.holdout);
    const holdoutCases = cases.filter((testCase) => testCase.holdout);
    const score = average(cases.map((testCase) => testCase.score));
    const visibleScore = average(visibleCases.map((testCase) => testCase.score));
    const holdoutScore =
      holdoutCases.length > 0 ? average(holdoutCases.map((testCase) => testCase.score)) : null;
    return {
      artifactPath: options.artifactPath,
      score,
      visibleScore,
      holdoutScore,
      passed: cases.every((testCase) => testCase.pass),
      cases,
      visibleCases,
      holdoutCases,
      createdAt: new Date().toISOString(),
    };
  }

  async #runCase(testCase: EvalCase): Promise<EvalCaseResult> {
    const transcript = await this.#executor.run(testCase);
    if (testCase.scoring === "rubric" && testCase.rubric) {
      return await this.#runRubricCase(testCase, transcript.text);
    }
    return await this.#runBinaryCase(testCase, transcript.text);
  }

  async #runBinaryCase(testCase: EvalCase, transcript: string): Promise<EvalCaseResult> {
    const expected = await Promise.all(
      testCase.expected_behaviors.map(async (criterion) => ({
        criterion,
        ...(await this.#judge.binary({ criterion, transcript })),
      })),
    );
    const anti = await Promise.all(
      testCase.anti_behaviors.map(async (criterion) => {
        const judged = await this.#judge.binary({ criterion, transcript });
        return { criterion: `ANTI: ${criterion}`, pass: !judged.pass, raw: judged.raw };
      }),
    );
    const criteria = [...expected, ...anti];
    const score =
      criteria.length === 0
        ? 1
        : criteria.filter((criterion) => criterion.pass).length / criteria.length;
    return {
      name: testCase.name,
      holdout: testCase.holdout,
      pass: criteria.every((criterion) => criterion.pass),
      score,
      maxScore: 1,
      criteria,
    };
  }

  async #runRubricCase(testCase: EvalCase, transcript: string): Promise<EvalCaseResult> {
    const rubric = testCase.rubric;
    if (!rubric) {
      throw new Error(`Rubric case '${testCase.name}' is missing rubric spec`);
    }
    const automaticFails = await Promise.all(
      rubric.automatic_fail.map(async (criterion) => {
        const judged = await this.#judge.binary({ criterion, transcript });
        return { criterion: `AUTOMATIC_FAIL: ${criterion}`, pass: !judged.pass, raw: judged.raw };
      }),
    );
    const rubricScores = await Promise.all(
      rubric.dimensions.map(async (dimension) => ({
        dimension: dimension.name,
        ...(await this.#judge.rubric({
          dimension: dimension.name,
          levels: dimension.levels,
          transcript,
        })),
      })),
    );
    const total = rubricScores.reduce((sum, dimension) => sum + dimension.score, 0);
    const pass =
      automaticFails.every((criterion) => criterion.pass) && total >= rubric.pass_threshold;
    const maxScore = rubric.dimensions.length * 2;
    return {
      name: testCase.name,
      holdout: testCase.holdout,
      pass,
      score: maxScore === 0 ? 1 : total / maxScore,
      maxScore,
      criteria: automaticFails,
      rubricScores,
    };
  }
}

export class EvalResultWriter {
  readonly #resultsRoot: string;

  constructor(resultsRoot = path.join("evals", "results")) {
    this.#resultsRoot = resultsRoot;
  }

  async write(result: ArtifactEvalResult): Promise<void> {
    const dir = path.join(this.#resultsRoot, result.artifactPath);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "latest.json"), `${JSON.stringify(result, null, 2)}\n`, "utf8");
    await this.#append(path.join(dir, "history.jsonl"), result);
    await writeFile(path.join(dir, "weakness.md"), renderWeakness(result), "utf8");
  }

  async writeSummary(): Promise<PortfolioSummary> {
    const latest = await findLatestResults(this.#resultsRoot);
    const summary: PortfolioSummary = {
      artifactCount: latest.length,
      overallScore: average(latest.map((result) => result.score)),
      passed: latest.every((result) => result.passed),
      artifacts: latest.map((result) => ({
        artifactPath: result.artifactPath,
        score: result.score,
        visibleScore: result.visibleScore,
        holdoutScore: result.holdoutScore,
        passed: result.passed,
      })),
    };
    await mkdir(this.#resultsRoot, { recursive: true });
    await writeFile(
      path.join(this.#resultsRoot, "summary.json"),
      `${JSON.stringify(summary, null, 2)}\n`,
      "utf8",
    );
    return summary;
  }

  async #append(filePath: string, value: unknown): Promise<void> {
    await writeFile(filePath, `${JSON.stringify(value)}\n`, { flag: "a" });
  }
}

export interface PortfolioSummary {
  readonly artifactCount: number;
  readonly overallScore: number;
  readonly passed: boolean;
  readonly artifacts: readonly {
    readonly artifactPath: string;
    readonly score: number;
    readonly visibleScore: number;
    readonly holdoutScore: number | null;
    readonly passed: boolean;
  }[];
}

export async function loadEvalCases(filePath: string): Promise<EvalCase[]> {
  const doc = parseDocument(await readFile(filePath, "utf8"));
  if (doc.errors.length > 0) {
    throw new Error(
      `Invalid eval case YAML ${filePath}: ${doc.errors[0]?.message ?? "parse error"}`,
    );
  }
  const value = doc.toJSON();
  const rawCases = Array.isArray(value) ? value : [value];
  return rawCases.map(parseEvalCase);
}

export function createDiscoverabilityCase(options: {
  readonly name: string;
  readonly description: string;
  readonly task: string;
  readonly maxToolCalls: number;
}): EvalCase {
  return {
    name: options.name,
    description: options.description,
    task: options.task,
    available_tools: ["read_file", "grep_search", "list_dir"],
    max_turns: options.maxToolCalls,
    expected_behaviors: [`tool calls to satisfy task <= ${options.maxToolCalls}`],
    anti_behaviors: ["agent searches blindly instead of following predictable paths"],
    scoring: "binary",
    holdout: false,
  };
}

export interface EvalCommandOptions {
  readonly target?: string;
  readonly all?: boolean;
  readonly runner: EvalRunner;
  readonly writer: EvalResultWriter;
  readonly evalsRoot?: string;
}

export async function runEvalCommand(options: EvalCommandOptions): Promise<ArtifactEvalResult[]> {
  const targets = options.all
    ? await discoverEvalFiles(options.evalsRoot ?? "evals")
    : options.target
      ? [options.target]
      : [];
  if (targets.length === 0) {
    throw new Error("Specify --target <path> or --all");
  }
  const results: ArtifactEvalResult[] = [];
  for (const target of targets) {
    const result = await options.runner.runArtifact({
      artifactPath: artifactPathForEvalFile(target),
      cases: await loadEvalCases(target),
    });
    await options.writer.write(result);
    results.push(result);
  }
  await options.writer.writeSummary();
  return results;
}

function parseEvalCase(value: unknown): EvalCase {
  if (!isRecord(value) || typeof value.name !== "string") {
    throw new Error("Eval case requires name");
  }
  return {
    name: value.name,
    description: stringField(value, "description") ?? "",
    task: stringField(value, "task") ?? "",
    available_tools: stringArray(value.available_tools),
    max_turns: typeof value.max_turns === "number" ? value.max_turns : 5,
    expected_behaviors: stringArray(value.expected_behaviors),
    anti_behaviors: stringArray(value.anti_behaviors),
    scoring: value.scoring === "rubric" ? "rubric" : "binary",
    rubric: parseRubric(value.rubric),
    holdout: value.holdout === true,
  };
}

function parseRubric(value: unknown): RubricSpec | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  return {
    dimensions: Array.isArray(value.dimensions) ? value.dimensions.map(parseRubricDimension) : [],
    pass_threshold: typeof value.pass_threshold === "number" ? value.pass_threshold : 0,
    automatic_fail: stringArray(value.automatic_fail),
  };
}

function parseRubricDimension(value: unknown): RubricDimension {
  if (!isRecord(value) || typeof value.name !== "string" || !isRecord(value.levels)) {
    throw new Error("Rubric dimension requires name and levels");
  }
  const levels: Record<string, string> = {};
  for (const [key, item] of Object.entries(value.levels)) {
    if (typeof item === "string") {
      levels[key] = item;
    }
  }
  return { name: value.name, levels };
}

async function discoverEvalFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  async function walk(dir: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") {
        return;
      }
      throw error;
    }
    for (const entry of entries) {
      const entryPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(entryPath);
      } else if (entry.name.endsWith(".evals.yaml") || entry.name.endsWith(".eval.yaml")) {
        files.push(entryPath);
      }
    }
  }
  await walk(root);
  return files.sort();
}

async function findLatestResults(root: string): Promise<ArtifactEvalResult[]> {
  const results: ArtifactEvalResult[] = [];
  async function walk(dir: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") {
        return;
      }
      throw error;
    }
    for (const entry of entries) {
      const entryPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(entryPath);
      } else if (entry.name === "latest.json") {
        results.push(JSON.parse(await readFile(entryPath, "utf8")) as ArtifactEvalResult);
      }
    }
  }
  await walk(root);
  return results;
}

function renderWeakness(result: ArtifactEvalResult): string {
  const failures = result.cases.flatMap((testCase) =>
    testCase.criteria
      .filter((criterion) => !criterion.pass)
      .map((criterion) => `- ${testCase.name}: ${criterion.criterion}`),
  );
  return failures.length === 0
    ? "# Weaknesses\n\nNo failing criteria.\n"
    : `# Weaknesses\n\n${failures.join("\n")}\n`;
}

function artifactPathForEvalFile(filePath: string): string {
  return filePath.replace(/\.evals?\.yaml$/u, "");
}

function average(values: readonly number[]): number {
  return values.length === 0 ? 1 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

function stringField(record: Record<string, unknown>, field: string): string | undefined {
  return typeof record[field] === "string" ? record[field] : undefined;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
