import { access, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { Compactor } from "../src/core/compact.js";
import { MockModelPort } from "../src/core/model.js";
import { FileTranscript } from "../src/core/transcript.js";
import {
  TaskGraphStore,
  readyTasks,
  resumeTaskGraph,
  runReadyTasks,
  type TaskGraph,
} from "../src/task_graph.js";

async function tempDir(prefix: string): Promise<string> {
  return await mkdtemp(path.join(tmpdir(), prefix));
}

function graph(): TaskGraph {
  return {
    id: "g1",
    goal: "ship feature",
    tasks: [
      {
        id: "a",
        description: "first independent task",
        status: "pending",
        depends_on: [],
        execution: { type: "subagent", manifest: manifest("a") },
      },
      {
        id: "b",
        description: "second independent task",
        status: "pending",
        depends_on: [],
        execution: { type: "subagent", manifest: manifest("b") },
      },
      {
        id: "c",
        description: "dependent task",
        status: "pending",
        depends_on: ["a", "b"],
        execution: { type: "subagent", manifest: manifest("c") },
      },
    ],
  };
}

function manifest(id: string) {
  return {
    id,
    goal: `do ${id}`,
    constraints: {
      allowed_tools: [],
      max_turns: 1,
      output_budget: 100,
      isolation: "none" as const,
    },
  };
}

describe("TaskGraph", () => {
  it("persists task_graph.json under the session and reloads it", async () => {
    const transcript = new FileTranscript({ dendriteHome: await tempDir("dendrite-graph-home-") });
    const store = new TaskGraphStore(transcript);

    await store.save("s1", graph());

    await expect(
      access(path.join(transcript.resolveSessionPath("s1"), "task_graph.json")),
    ).resolves.toBeUndefined();
    const loaded = await store.load("s1");
    expect(loaded.id).toBe("g1");
    expect(loaded.tasks[0]?.id).toBe("a");
  });

  it("identifies ready tasks and runs independent tasks in parallel", async () => {
    const taskGraph = graph();
    const starts: number[] = [];
    let active = 0;
    let maxActive = 0;

    await runReadyTasks(taskGraph, {
      runSubagent: async (taskManifest) => {
        starts.push(Date.now());
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 20));
        active -= 1;
        return {
          status: "success",
          agentId: taskManifest.id ?? "x",
          agentPathId: taskManifest.id ?? "x",
          resultRef: `agents/${taskManifest.id}/result.json`,
          output: "ok",
          projectRoot: "/tmp",
          inheritedHooks: [],
          allowedTools: [],
          permissionContext: { mode: "auto", projectRoot: "/tmp", rules: { allow: [], deny: [] } },
        };
      },
    });

    expect(starts).toHaveLength(2);
    expect(maxActive).toBe(2);
    expect(taskGraph.tasks.find((task) => task.id === "a")?.status).toBe("done");
    expect(taskGraph.tasks.find((task) => task.id === "b")?.status).toBe("done");
    expect(readyTasks(taskGraph).map((task) => task.id)).toEqual(["c"]);
  });

  it("resume reloads the graph and continues ready tasks", async () => {
    const transcript = new FileTranscript({
      dendriteHome: await tempDir("dendrite-graph-resume-"),
    });
    const store = new TaskGraphStore(transcript);
    const taskGraph = graph();
    taskGraph.tasks[0]!.status = "done";
    taskGraph.tasks[1]!.status = "done";
    await store.save("s1", taskGraph);

    const resumed = await resumeTaskGraph("s1", store, {
      runSubagent: async (taskManifest) => ({
        status: "success",
        agentId: taskManifest.id ?? "x",
        agentPathId: taskManifest.id ?? "x",
        resultRef: "result.json",
        output: "ok",
        projectRoot: "/tmp",
        inheritedHooks: [],
        allowedTools: [],
        permissionContext: { mode: "auto", projectRoot: "/tmp", rules: { allow: [], deny: [] } },
      }),
    });

    expect(resumed.tasks.find((task) => task.id === "c")?.status).toBe("done");
    expect((await store.load("s1")).tasks.find((task) => task.id === "a")?.status).toBe("done");
  });

  it("compaction summaries reference restored pending task graphs", async () => {
    const transcript = new FileTranscript({
      dendriteHome: await tempDir("dendrite-graph-compact-"),
    });
    const sessionId = "s1";
    await transcript.emit({ kind: "user_message", sessionId, text: "old" });
    await transcript.emit({
      kind: "assistant_message",
      sessionId,
      content: [{ type: "text", text: "old answer" }],
    });
    await transcript.emit({ kind: "user_message", sessionId, text: "tail" });
    const model = new MockModelPort([[{ type: "text", delta: "summary" }, { type: "stop" }]], {
      contextWindow: 20,
    });
    const taskGraph = graph();

    const result = await new Compactor({
      transcript,
      model,
      initialPrompt: "initial",
      updatePrompt: "update",
      reserveTokens: 5,
      keepRecentTokens: 1,
    }).maybeRun({ sessionId, restoration: { activeTaskGraph: taskGraph } });

    expect(result?.artifact.summary).toContain("# Pending Tasks");
    expect(result?.artifact.summary).toContain("first independent task");
  });
});
