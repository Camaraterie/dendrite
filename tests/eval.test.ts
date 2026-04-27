import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { MockModelPort } from "../src/core/model.js";
import {
  EvalResultWriter,
  EvalRunner,
  createDiscoverabilityCase,
  loadEvalCases,
  runEvalCommand,
  type EvalCase,
  type EvalExecutor,
} from "../src/eval.js";
import { Judge } from "../src/judge.js";

async function tempDir(prefix: string): Promise<string> {
  return await mkdtemp(path.join(tmpdir(), prefix));
}

class StaticExecutor implements EvalExecutor {
  readonly transcript: string;

  constructor(transcript: string) {
    this.transcript = transcript;
  }

  async run(_testCase: EvalCase) {
    return { text: this.transcript, toolCalls: [] };
  }
}

describe("eval case loading", () => {
  it("loads binary and rubric cases including holdout", async () => {
    const filePath = path.join(await tempDir("dendrite-eval-loader-"), "cases.evals.yaml");
    await writeFile(
      filePath,
      [
        "- name: binary_case",
        "  description: Binary",
        "  task: Do thing",
        "  available_tools: [read_file]",
        "  max_turns: 3",
        "  expected_behaviors: [does thing]",
        "  anti_behaviors: [does bad thing]",
        "  scoring: binary",
        "  holdout: true",
        "- name: rubric_case",
        "  description: Rubric",
        "  task: Summarize",
        "  available_tools: []",
        "  max_turns: 2",
        "  expected_behaviors: []",
        "  anti_behaviors: []",
        "  scoring: rubric",
        "  rubric:",
        "    dimensions:",
        "      - name: completeness",
        "        levels: { 0: missing, 1: partial, 2: complete }",
        "    pass_threshold: 2",
        "    automatic_fail: [hallucinates]",
      ].join("\n"),
      "utf8",
    );

    const cases = await loadEvalCases(filePath);

    expect(cases[0]).toMatchObject({ name: "binary_case", scoring: "binary", holdout: true });
    expect(cases[1]?.rubric?.dimensions[0]).toMatchObject({ name: "completeness" });
  });
});

describe("Judge", () => {
  it("produces binary YES/NO decisions through the model", async () => {
    const model = new MockModelPort([
      [{ type: "text", delta: "YES\nRationale" }, { type: "stop" }],
    ]);

    const result = await new Judge(model).binary({
      criterion: "contains hello",
      transcript: "hello",
    });

    expect(result.pass).toBe(true);
    expect(model.requests[0]?.systemPrompt).toContain("YES or NO");
  });
});

describe("EvalRunner and result writer", () => {
  it("runs cases, separates holdouts, and writes per-artifact result files", async () => {
    const model = new MockModelPort([
      [{ type: "text", delta: "YES" }, { type: "stop" }],
      [{ type: "text", delta: "NO" }, { type: "stop" }],
      [{ type: "text", delta: "YES" }, { type: "stop" }],
    ]);
    const runner = new EvalRunner(new Judge(model), new StaticExecutor("transcript"));
    const result = await runner.runArtifact({
      artifactPath: "domains/base/skills/nav/SKILL.md",
      cases: [
        {
          name: "visible",
          description: "visible",
          task: "task",
          available_tools: [],
          max_turns: 1,
          expected_behaviors: ["good"],
          anti_behaviors: ["bad"],
          scoring: "binary",
          holdout: false,
        },
        {
          name: "holdout",
          description: "holdout",
          task: "task",
          available_tools: [],
          max_turns: 1,
          expected_behaviors: ["secret"],
          anti_behaviors: [],
          scoring: "binary",
          holdout: true,
        },
      ],
    });
    const resultsRoot = path.join(await tempDir("dendrite-eval-results-"), "results");
    const writer = new EvalResultWriter(resultsRoot);

    await writer.write(result);
    const summary = await writer.writeSummary();

    expect(result.visibleCases).toHaveLength(1);
    expect(result.holdoutCases).toHaveLength(1);
    await expect(
      readFile(path.join(resultsRoot, result.artifactPath, "latest.json"), "utf8"),
    ).resolves.toContain("holdoutScore");
    await expect(
      readFile(path.join(resultsRoot, result.artifactPath, "history.jsonl"), "utf8"),
    ).resolves.toContain("visible");
    await expect(
      readFile(path.join(resultsRoot, result.artifactPath, "weakness.md"), "utf8"),
    ).resolves.toContain("No failing criteria");
    expect(summary.artifactCount).toBe(1);
    expect(summary.overallScore).toBe(result.score);
  });

  it("scores rubric cases with automatic fail checks", async () => {
    const model = new MockModelPort([
      [{ type: "text", delta: "NO" }, { type: "stop" }],
      [{ type: "text", delta: "2" }, { type: "stop" }],
    ]);
    const runner = new EvalRunner(new Judge(model), new StaticExecutor("good transcript"));

    const result = await runner.runArtifact({
      artifactPath: "artifact",
      cases: [
        {
          name: "rubric",
          description: "rubric",
          task: "task",
          available_tools: [],
          max_turns: 1,
          expected_behaviors: [],
          anti_behaviors: [],
          scoring: "rubric",
          holdout: false,
          rubric: {
            dimensions: [{ name: "quality", levels: { 0: "bad", 1: "ok", 2: "great" } }],
            pass_threshold: 2,
            automatic_fail: ["contains lie"],
          },
        },
      ],
    });

    expect(result.cases[0]?.pass).toBe(true);
    expect(result.cases[0]?.rubricScores?.[0]?.score).toBe(2);
  });
});

describe("eval command and discoverability", () => {
  it("runs --target and --all eval commands", async () => {
    const root = await tempDir("dendrite-eval-command-");
    const target = path.join(root, "skill.evals.yaml");
    await writeFile(
      target,
      "name: case\ndescription: d\ntask: t\nexpected_behaviors: [ok]\nanti_behaviors: []\nscoring: binary\n",
      "utf8",
    );
    const runner = new EvalRunner(
      new Judge(
        new MockModelPort([
          [{ type: "text", delta: "YES" }, { type: "stop" }],
          [{ type: "text", delta: "YES" }, { type: "stop" }],
        ]),
      ),
      new StaticExecutor("ok"),
    );
    const writer = new EvalResultWriter(path.join(root, "results"));

    await expect(runEvalCommand({ target, runner, writer })).resolves.toHaveLength(1);
    await expect(
      runEvalCommand({ all: true, evalsRoot: root, runner, writer }),
    ).resolves.toHaveLength(1);
  });

  it("provides discoverability eval scaffolding", () => {
    const testCase = createDiscoverabilityCase({
      name: "find_skill",
      description: "Find a skill quickly",
      task: "Find the right skill",
      maxToolCalls: 3,
    });

    expect(testCase.expected_behaviors[0]).toContain("<= 3");
    expect(testCase.available_tools).toContain("read_file");
  });
});
