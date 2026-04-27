import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { FileTranscript } from "../src/core/transcript.js";
import { TeamError, TeamRuntime, loadTeamSpec, renderTeamState } from "../src/team.js";

async function tempDir(prefix: string): Promise<string> {
  return await mkdtemp(path.join(tmpdir(), prefix));
}

function teamYaml(): string {
  return [
    "name: code_review",
    "description: Parallel review + test cycle",
    "members:",
    "  - agent: reviewer",
    "    role: lead",
    "    max_turns: 20",
    "  - agent: tester",
    "    role: worker",
    "    max_turns: 15",
    "task_template:",
    "  - id: review",
    "    agent: reviewer",
    "    depends_on: []",
    "  - id: test",
    "    agent: tester",
    "    depends_on: [review]",
  ].join("\n");
}

async function setupTeam() {
  const transcript = new FileTranscript({ dendriteHome: await tempDir("dendrite-team-home-") });
  const specPath = path.join(await tempDir("dendrite-team-spec-"), "code_review.yaml");
  await writeFile(specPath, teamYaml(), "utf8");
  const spec = await loadTeamSpec(specPath);
  const runtime = new TeamRuntime(transcript, () => 123);
  await runtime.createTeam("s1", spec);
  return { transcript, runtime, spec };
}

describe("TeamRuntime", () => {
  it("loads team specs with members, roles, max_turns, and task templates", async () => {
    const specPath = path.join(await tempDir("dendrite-team-load-"), "code_review.yaml");
    await writeFile(specPath, teamYaml(), "utf8");

    const spec = await loadTeamSpec(specPath);

    expect(spec.name).toBe("code_review");
    expect(spec.members).toEqual([
      { agent: "reviewer", role: "lead", max_turns: 20 },
      { agent: "tester", role: "worker", max_turns: 15 },
    ]);
    expect(spec.task_template).toEqual([
      { id: "review", agent: "reviewer", depends_on: [] },
      { id: "test", agent: "tester", depends_on: ["review"] },
    ]);
  });

  it("atomically allows exactly one simultaneous claim", async () => {
    const { runtime } = await setupTeam();

    const results = await Promise.all([
      runtime.claimTask("s1", "review", "reviewer"),
      runtime.claimTask("s1", "review", "tester"),
    ]);

    expect(results.filter(Boolean)).toHaveLength(1);
    expect((await runtime.tasks("s1")).find((task) => task.id === "review")?.status).toBe(
      "claimed",
    );
  });

  it("delivers SendMessage mailbox entries to the addressed teammate", async () => {
    const { runtime } = await setupTeam();

    await runtime.sendMessage("s1", "reviewer", "tester", "Please run the tests.");

    await expect(runtime.mailbox("s1", "tester")).resolves.toEqual([
      { ts: 123, from: "reviewer", to: "tester", body: "Please run the tests." },
    ]);
    await expect(runtime.mailbox("s1", "reviewer")).resolves.toEqual([]);
  });

  it("enforces state transitions through harness methods, not LLM assertions", async () => {
    const { runtime } = await setupTeam();

    await runtime.recordLlmAssertion("s1", "review", "reviewer", "completed");
    expect((await runtime.tasks("s1")).find((task) => task.id === "review")?.status).toBe(
      "pending",
    );

    await runtime.claimTask("s1", "review", "reviewer");
    await runtime.startTask("s1", "review", "reviewer");
    await runtime.completeTask("s1", "review", "reviewer", "ok");

    expect((await runtime.tasks("s1")).find((task) => task.id === "review")?.status).toBe(
      "completed",
    );
  });

  it("allows nested teams to depth 2 and rejects depth 3", async () => {
    const { runtime, spec } = await setupTeam();

    await expect(runtime.createTeam("s2", spec, 2)).resolves.toMatchObject({ depth: 2 });
    await expect(runtime.createTeam("s3", spec, 3)).rejects.toThrow(TeamError);
  });

  it("resumes teammate state with claimed tasks and mailbox position intact", async () => {
    const { runtime } = await setupTeam();
    await runtime.claimTask("s1", "review", "reviewer");
    await runtime.sendMessage("s1", "tester", "reviewer", "I am waiting.");

    const snapshot = await runtime.resume("s1");

    expect(snapshot.teammates.find((member) => member.agent === "reviewer")).toMatchObject({
      claimedTasks: ["review"],
      mailboxPosition: 1,
    });
  });

  it("renders teammate state without tmux or terminal splitting", async () => {
    const { runtime } = await setupTeam();
    await runtime.claimTask("s1", "review", "reviewer");

    const output = renderTeamState(await runtime.resume("s1"));

    expect(output).toContain("Team code_review");
    expect(output).toContain("reviewer | lead | review");
    expect(output).not.toContain("tmux");
  });
});
