import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { MockModelPort } from "../src/core/model.js";
import {
  evolveArtifact,
  pickWeakestArtifact,
  startEvolutionDashboardStub,
  type EvolutionEvaluation,
  type EvolutionEvaluator,
} from "../src/evolution.js";
import type { EvalCase } from "../src/eval.js";

async function tempDir(prefix: string): Promise<string> {
  return await mkdtemp(path.join(tmpdir(), prefix));
}

function cases(count = 5): EvalCase[] {
  return Array.from({ length: count }, (_, index) => ({
    name: `case_${index + 1}`,
    description: `case ${index + 1}`,
    task: `task ${index + 1}`,
    available_tools: [],
    max_turns: 1,
    expected_behaviors: [],
    anti_behaviors: [],
    scoring: "binary" as const,
    holdout: false,
  }));
}

class KeywordEvaluator implements EvolutionEvaluator {
  readonly #passingKeyword: string;
  readonly #bloatedKeyword: string;
  readonly #regressKeyword: string;

  constructor(
    options: { passingKeyword?: string; bloatedKeyword?: string; regressKeyword?: string } = {},
  ) {
    this.#passingKeyword = options.passingKeyword ?? "better";
    this.#bloatedKeyword = options.bloatedKeyword ?? "bloated";
    this.#regressKeyword = options.regressKeyword ?? "regress";
  }

  async evaluate(content: string, evalCases: readonly EvalCase[]): Promise<EvolutionEvaluation> {
    const improved = content.includes(this.#passingKeyword);
    const regressed = content.includes(this.#regressKeyword);
    const cases = evalCases.map((testCase, index) => {
      const pass = regressed && index === 0 ? false : improved || content.includes("baseline");
      return { name: testCase.name, holdout: testCase.holdout, pass, score: pass ? 1 : 0 };
    });
    return {
      score:
        cases.length === 0
          ? 1
          : cases.reduce((sum, testCase) => sum + testCase.score, 0) / cases.length,
      tokenCost: content.includes(this.#bloatedKeyword) ? 10_000 : content.length,
      cases,
    };
  }
}

describe("evolveArtifact", () => {
  it("is the public API while primitives remain private", async () => {
    const module = await import("../src/evolution.js");

    expect(module.evolveArtifact).toBeTypeOf("function");
    expect("mutate" in module).toBe(false);
    expect("evaluate" in module).toBe(false);
    expect("decide" in module).toBe(false);
  });

  it("writes a complete filesystem candidate store", async () => {
    const root = await tempDir("dendrite-evolve-store-");
    const artifactPath = path.join(root, "skill.md");
    await writeFile(artifactPath, "baseline artifact", "utf8");
    const proposer = new MockModelPort([
      [{ type: "text", delta: "better artifact" }, { type: "stop" }],
    ]);

    const experiment = await evolveArtifact(artifactPath, {
      dendriteHome: root,
      projectName: "proj",
      runId: "run1",
      cycles: 1,
      proposers: [proposer],
      evaluator: new KeywordEvaluator(),
      evalCases: cases(),
    });

    const candidateDir = path.join(experiment.runDir, "candidates", "001");
    for (const file of [
      "artifact.before.md",
      "artifact.after.md",
      "trace.json",
      "visible_cases.json",
      "holdout_cases.redacted.json",
      "result.json",
      "flips.json",
      "token_cost.json",
      "decision.json",
    ]) {
      await expect(readFile(path.join(candidateDir, file), "utf8")).resolves.toBeTruthy();
    }
    await expect(readFile(path.join(candidateDir, "artifact.after.md"), "utf8")).resolves.toContain(
      "better",
    );
  });

  it("enforces 20 percent holdout and never shows holdout cases to the mutator", async () => {
    const root = await tempDir("dendrite-evolve-holdout-");
    const artifactPath = path.join(root, "artifact.md");
    await writeFile(artifactPath, "baseline artifact", "utf8");
    const evalCases = cases(5).map((testCase, index) =>
      index === 4 ? { ...testCase, name: "secret_holdout", task: "SECRET" } : testCase,
    );
    const proposer = new MockModelPort([
      [{ type: "text", delta: "better artifact" }, { type: "stop" }],
    ]);

    const experiment = await evolveArtifact(artifactPath, {
      dendriteHome: root,
      projectName: "proj",
      runId: "run2",
      proposers: [proposer],
      evaluator: new KeywordEvaluator(),
      evalCases,
    });

    expect(experiment.visibleCases).toHaveLength(4);
    expect(experiment.holdoutCases).toHaveLength(1);
    expect(proposer.requests[0]?.messages[0]?.content).not.toContain("SECRET");
    await expect(
      readFile(
        path.join(experiment.runDir, "candidates", "001", "holdout_cases.redacted.json"),
        "utf8",
      ),
    ).resolves.not.toContain("SECRET");
  });

  it("rejects Pareto-dominated prompt bloat", async () => {
    const root = await tempDir("dendrite-evolve-pareto-");
    const artifactPath = path.join(root, "artifact.md");
    await writeFile(artifactPath, "better artifact", "utf8");

    const experiment = await evolveArtifact(artifactPath, {
      dendriteHome: root,
      projectName: "proj",
      runId: "run3",
      proposers: [
        new MockModelPort([[{ type: "text", delta: "better bloated artifact" }, { type: "stop" }]]),
      ],
      evaluator: new KeywordEvaluator(),
      evalCases: cases(),
    });

    expect(experiment.candidates[0]?.decision.paretoRejected).toBe(true);
    expect(experiment.winner).toBeUndefined();
  });

  it("rejects pass-to-fail flips", async () => {
    const root = await tempDir("dendrite-evolve-flip-");
    const artifactPath = path.join(root, "artifact.md");
    await writeFile(artifactPath, "baseline artifact", "utf8");

    const experiment = await evolveArtifact(artifactPath, {
      dendriteHome: root,
      projectName: "proj",
      runId: "run4",
      proposers: [
        new MockModelPort([[{ type: "text", delta: "better regress artifact" }, { type: "stop" }]]),
      ],
      evaluator: new KeywordEvaluator(),
      evalCases: cases(),
    });

    expect(experiment.candidates[0]?.decision.flipRejected).toBe(true);
    expect(experiment.candidates[0]?.flips[0]).toMatchObject({ from: true, to: false });
  });

  it("rotates multiple proposer models", async () => {
    const root = await tempDir("dendrite-evolve-rotate-");
    const artifactPath = path.join(root, "artifact.md");
    await writeFile(artifactPath, "baseline artifact", "utf8");
    const first = new MockModelPort([[{ type: "text", delta: "better one" }, { type: "stop" }]], {
      modelId: "m1",
    });
    const second = new MockModelPort([[{ type: "text", delta: "better two" }, { type: "stop" }]], {
      modelId: "m2",
    });

    const experiment = await evolveArtifact(artifactPath, {
      dendriteHome: root,
      projectName: "proj",
      runId: "run5",
      cycles: 2,
      proposers: [first, second],
      evaluator: new KeywordEvaluator(),
      evalCases: cases(),
    });

    expect(experiment.candidates.map((candidate) => candidate.proposerModel)).toEqual(["m1", "m2"]);
  });

  it("rejects in-session evolution", async () => {
    await expect(
      evolveArtifact("artifact.md", {
        inSession: true,
        proposers: [new MockModelPort()],
        evaluator: new KeywordEvaluator(),
        evalCases: cases(),
      }),
    ).rejects.toThrow(/out-of-session/);
  });
});

describe("evolution CLI helpers", () => {
  it("picks the weakest artifact for --auto", () => {
    expect(
      pickWeakestArtifact([
        { path: "a", score: 0.8 },
        { path: "b", score: 0.2 },
      ]),
    ).toEqual({ path: "b", score: 0.2 });
  });

  it("starts a dashboard stub on localhost:3849-compatible server", async () => {
    const server = await startEvolutionDashboardStub(0);
    try {
      const address = server.address();
      expect(typeof address === "object" && address !== null && address.port > 0).toBe(true);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });
});
