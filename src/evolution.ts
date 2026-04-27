import { createServer, type Server } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import type { ModelPort } from "./core/model.js";
import type { EvalCase } from "./eval.js";

export interface EvolutionCaseResult {
  readonly name: string;
  readonly pass: boolean;
  readonly score: number;
  readonly holdout: boolean;
}

export interface EvolutionEvaluation {
  readonly score: number;
  readonly tokenCost: number;
  readonly cases: readonly EvolutionCaseResult[];
}

export interface EvolutionEvaluator {
  evaluate(content: string, cases: readonly EvalCase[]): Promise<EvolutionEvaluation>;
}

export interface EvolveOptions {
  readonly dendriteHome?: string;
  readonly projectName?: string;
  readonly runId?: string;
  readonly cycles?: number;
  readonly proposers: readonly ModelPort[];
  readonly evaluator: EvolutionEvaluator;
  readonly evalCases: readonly EvalCase[];
  readonly threshold?: number;
  readonly inSession?: boolean;
}

export interface CandidateRecord {
  readonly index: number;
  readonly proposerModel: string;
  readonly path: string;
  readonly mutation: string;
  readonly visibleResult: EvolutionEvaluation;
  readonly holdoutResult: EvolutionEvaluation;
  readonly combinedResult: EvolutionEvaluation;
  readonly flips: readonly CaseFlip[];
  readonly decision: EvolutionDecision;
}

export interface CaseFlip {
  readonly name: string;
  readonly from: boolean;
  readonly to: boolean;
  readonly holdout: boolean;
}

export interface EvolutionDecision {
  readonly accepted: boolean;
  readonly reason: string;
  readonly paretoRejected: boolean;
  readonly flipRejected: boolean;
}

export interface Experiment {
  readonly artifactPath: string;
  readonly runDir: string;
  readonly baseline: EvolutionEvaluation;
  readonly visibleCases: readonly EvalCase[];
  readonly holdoutCases: readonly EvalCase[];
  readonly candidates: readonly CandidateRecord[];
  readonly winner?: CandidateRecord;
}

interface FrontierPoint {
  readonly score: number;
  readonly tokenCost: number;
}

export async function evolveArtifact(
  artifactPath: string,
  opts: EvolveOptions,
): Promise<Experiment> {
  if (opts.inSession) {
    throw new Error("Evolution is out-of-session only and cannot run during a dev session");
  }
  if (opts.proposers.length === 0) {
    throw new Error("evolveArtifact requires at least one proposer model");
  }
  const original = await readFile(artifactPath, "utf8");
  const { visibleCases, holdoutCases } = splitHoldout(opts.evalCases);
  const baseline = await opts.evaluator.evaluate(original, [...visibleCases, ...holdoutCases]);
  const runDir = await prepareRunDir(opts, artifactPath);
  const frontier: FrontierPoint[] = [{ score: baseline.score, tokenCost: baseline.tokenCost }];
  const candidates: CandidateRecord[] = [];

  for (let index = 0; index < (opts.cycles ?? 1); index += 1) {
    const proposer = opts.proposers[index % opts.proposers.length]!;
    const candidateDir = path.join(runDir, "candidates", String(index + 1).padStart(3, "0"));
    await mkdir(candidateDir, { recursive: true });
    const mutation = await proposeMutation(proposer, original, visibleCases, candidateDir);
    const visibleResult = await opts.evaluator.evaluate(mutation, visibleCases);
    const holdoutResult = await opts.evaluator.evaluate(mutation, holdoutCases);
    const combinedResult = combineEvaluations(visibleResult, holdoutResult);
    const flips = detectFlips(baseline.cases, combinedResult.cases);
    const decision = decideCandidate(
      combinedResult,
      baseline,
      frontier,
      flips,
      opts.threshold ?? baseline.score,
    );
    const record: CandidateRecord = {
      index: index + 1,
      proposerModel: proposer.modelId(),
      path: candidateDir,
      mutation,
      visibleResult,
      holdoutResult,
      combinedResult,
      flips,
      decision,
    };
    await writeCandidateStore(candidateDir, original, record, visibleCases, holdoutCases);
    candidates.push(record);
    if (!decision.paretoRejected) {
      frontier.push({ score: combinedResult.score, tokenCost: combinedResult.tokenCost });
    }
  }

  const winner = candidates.find((candidate) => candidate.decision.accepted);
  const experiment: Experiment = {
    artifactPath,
    runDir,
    baseline,
    visibleCases,
    holdoutCases,
    candidates,
    winner,
  };
  await writeFile(
    path.join(runDir, "summary.json"),
    `${JSON.stringify(experiment, null, 2)}\n`,
    "utf8",
  );
  if (winner) {
    await writeFile(artifactPath, winner.mutation, "utf8");
  }
  return experiment;
}

export function startEvolutionDashboardStub(port = 3849): Promise<Server> {
  const server = createServer((_req, res) => {
    res.statusCode = 200;
    res.setHeader("content-type", "text/plain");
    res.end("Dendrite evolution dashboard stub\n");
  });
  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}

export interface WeakArtifact {
  readonly path: string;
  readonly score: number;
}

export function pickWeakestArtifact(artifacts: readonly WeakArtifact[]): WeakArtifact | undefined {
  return [...artifacts].sort((left, right) => left.score - right.score)[0];
}

async function proposeMutation(
  proposer: ModelPort,
  original: string,
  visibleCases: readonly EvalCase[],
  candidateDir: string,
): Promise<string> {
  const visibleCaseText = visibleCases
    .map((testCase) => `- ${testCase.name}: ${testCase.description}\n${testCase.task}`)
    .join("\n");
  const prompt = [
    "Mutate this evolvable artifact to improve the visible eval cases.",
    "Do not assume any held-out cases; they are intentionally omitted.",
    "Return the full replacement artifact only.",
    "",
    "Visible eval cases:",
    visibleCaseText,
    "",
    "Artifact:",
    original,
  ].join("\n");
  await writeFile(path.join(candidateDir, "mutator_prompt.txt"), prompt, "utf8");
  let text = "";
  for await (const chunk of proposer.complete({
    messages: [{ role: "user", content: prompt }],
    trace: { sessionId: "evolve", purpose: "mutate" },
  })) {
    if (chunk.type === "text") {
      text += chunk.delta;
    } else if (chunk.type === "stop") {
      break;
    }
  }
  return text.trim().length > 0 ? text : original;
}

async function prepareRunDir(opts: EvolveOptions, artifactPath: string): Promise<string> {
  const home = opts.dendriteHome ?? path.join(homedir(), ".dendrite");
  const projectName = opts.projectName ?? path.basename(process.cwd());
  const runId =
    opts.runId ??
    `${new Date().toISOString().replace(/[:.]/g, "-")}_evolve_${path.basename(artifactPath)}`;
  const runDir = path.join(home, "projects", projectName, "eval_runs", runId);
  await mkdir(path.join(runDir, "candidates"), { recursive: true });
  await writeFile(
    path.join(runDir, "meta.json"),
    `${JSON.stringify({ artifactPath, runId }, null, 2)}\n`,
    "utf8",
  );
  return runDir;
}

async function writeCandidateStore(
  candidateDir: string,
  original: string,
  record: CandidateRecord,
  visibleCases: readonly EvalCase[],
  holdoutCases: readonly EvalCase[],
): Promise<void> {
  await writeFile(path.join(candidateDir, "artifact.before.md"), original, "utf8");
  await writeFile(path.join(candidateDir, "artifact.after.md"), record.mutation, "utf8");
  await writeFile(
    path.join(candidateDir, "trace.json"),
    `${JSON.stringify({ proposerModel: record.proposerModel }, null, 2)}\n`,
    "utf8",
  );
  await writeFile(
    path.join(candidateDir, "visible_cases.json"),
    `${JSON.stringify(visibleCases, null, 2)}\n`,
    "utf8",
  );
  await writeFile(
    path.join(candidateDir, "holdout_cases.redacted.json"),
    `${JSON.stringify(
      holdoutCases.map((testCase) => ({ name: testCase.name, holdout: true })),
      null,
      2,
    )}\n`,
    "utf8",
  );
  await writeFile(
    path.join(candidateDir, "result.json"),
    `${JSON.stringify(record.combinedResult, null, 2)}\n`,
    "utf8",
  );
  await writeFile(
    path.join(candidateDir, "flips.json"),
    `${JSON.stringify(record.flips, null, 2)}\n`,
    "utf8",
  );
  await writeFile(
    path.join(candidateDir, "token_cost.json"),
    `${JSON.stringify({ tokenCost: record.combinedResult.tokenCost }, null, 2)}\n`,
    "utf8",
  );
  await writeFile(
    path.join(candidateDir, "decision.json"),
    `${JSON.stringify(record.decision, null, 2)}\n`,
    "utf8",
  );
}

function splitHoldout(cases: readonly EvalCase[]): {
  readonly visibleCases: readonly EvalCase[];
  readonly holdoutCases: readonly EvalCase[];
} {
  const explicitHoldout = cases.filter((testCase) => testCase.holdout);
  if (explicitHoldout.length > 0) {
    return {
      visibleCases: cases.filter((testCase) => !testCase.holdout),
      holdoutCases: explicitHoldout,
    };
  }
  const holdoutCount = Math.max(1, Math.ceil(cases.length * 0.2));
  return {
    visibleCases: cases.slice(0, Math.max(0, cases.length - holdoutCount)),
    holdoutCases: cases.slice(Math.max(0, cases.length - holdoutCount)),
  };
}

function combineEvaluations(
  visible: EvolutionEvaluation,
  holdout: EvolutionEvaluation,
): EvolutionEvaluation {
  const cases = [...visible.cases, ...holdout.cases];
  return {
    score: average(cases.map((testCase) => testCase.score)),
    tokenCost: visible.tokenCost + holdout.tokenCost,
    cases,
  };
}

function detectFlips(
  baselineCases: readonly EvolutionCaseResult[],
  candidateCases: readonly EvolutionCaseResult[],
): CaseFlip[] {
  const baselineByName = new Map(baselineCases.map((testCase) => [testCase.name, testCase]));
  return candidateCases.flatMap((candidate) => {
    const baseline = baselineByName.get(candidate.name);
    return baseline && baseline.pass !== candidate.pass
      ? [
          {
            name: candidate.name,
            from: baseline.pass,
            to: candidate.pass,
            holdout: candidate.holdout,
          },
        ]
      : [];
  });
}

function decideCandidate(
  candidate: EvolutionEvaluation,
  baseline: EvolutionEvaluation,
  frontier: readonly FrontierPoint[],
  flips: readonly CaseFlip[],
  threshold: number,
): EvolutionDecision {
  const flipRejected = flips.some((flip) => flip.from && !flip.to);
  const paretoRejected = frontier.some(
    (point) =>
      point.score >= candidate.score &&
      point.tokenCost <= candidate.tokenCost &&
      (point.score > candidate.score || point.tokenCost < candidate.tokenCost),
  );
  const accepted =
    !flipRejected &&
    !paretoRejected &&
    candidate.score >= threshold &&
    candidate.score >= baseline.score;
  return {
    accepted,
    paretoRejected,
    flipRejected,
    reason: accepted
      ? "accepted"
      : flipRejected
        ? "rejected: pass-to-fail flip"
        : paretoRejected
          ? "rejected: Pareto dominated on score/token_cost"
          : "rejected: score below threshold or baseline",
  };
}

function average(values: readonly number[]): number {
  return values.length === 0 ? 1 : values.reduce((sum, value) => sum + value, 0) / values.length;
}
