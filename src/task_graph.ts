import type { TranscriptPort } from "./core/transcript.js";
import type { TaskManifest, SubagentResult } from "./subagent.js";

export type TaskStatus = "pending" | "running" | "done" | "failed" | "blocked";

export type TaskExecution =
  | { readonly type: "self"; readonly steps: readonly string[] }
  | { readonly type: "subagent"; readonly manifest: TaskManifest }
  | { readonly type: "skill"; readonly name: string }
  | { readonly type: "workflow"; readonly name: string };

export interface Task {
  readonly id: string;
  readonly description: string;
  status: TaskStatus;
  readonly depends_on: readonly string[];
  readonly execution: TaskExecution;
  result?: { readonly ref: string };
  startedAt?: number;
  completedAt?: number;
}

export interface TaskGraph {
  readonly id: string;
  readonly goal: string;
  readonly tasks: Task[];
}

export interface TaskGraphRunner {
  runSubagent(manifest: TaskManifest): Promise<SubagentResult>;
  runSkill?(name: string): Promise<{ readonly ref: string }>;
  runSelf?(task: Task): Promise<{ readonly ref: string }>;
  runWorkflow?(name: string): Promise<{ readonly ref: string }>;
}

export class TaskGraphStore {
  readonly #transcript: TranscriptPort;

  constructor(transcript: TranscriptPort) {
    this.#transcript = transcript;
  }

  async save(sessionId: string, graph: TaskGraph): Promise<string> {
    validateTaskGraph(graph);
    return await this.#transcript.writeSessionJson(sessionId, "task_graph.json", graph);
  }

  async load(sessionId: string): Promise<TaskGraph> {
    const value = await this.#transcript.readSessionJson(sessionId, "task_graph.json");
    return parseTaskGraph(value);
  }
}

export function validateTaskGraph(graph: TaskGraph): void {
  const ids = new Set(graph.tasks.map((task) => task.id));
  if (ids.size !== graph.tasks.length) {
    throw new Error("Task graph contains duplicate task ids");
  }
  for (const task of graph.tasks) {
    for (const dependency of task.depends_on) {
      if (!ids.has(dependency)) {
        throw new Error(`Task '${task.id}' depends on missing task '${dependency}'`);
      }
    }
  }
  assertAcyclic(graph);
}

export function readyTasks(graph: TaskGraph): Task[] {
  return graph.tasks.filter(
    (task) =>
      task.status === "pending" &&
      task.depends_on.every(
        (dependency) =>
          graph.tasks.find((candidate) => candidate.id === dependency)?.status === "done",
      ),
  );
}

export async function runReadyTasks(
  graph: TaskGraph,
  runner: TaskGraphRunner,
  now: () => number = Date.now,
): Promise<TaskGraph> {
  validateTaskGraph(graph);
  const ready = readyTasks(graph);
  for (const task of ready) {
    task.status = "running";
    task.startedAt = now();
  }

  await Promise.all(
    ready.map(async (task) => {
      try {
        const result = await runTask(task, runner);
        task.status = "done";
        task.result = result;
      } catch (error) {
        task.status = "failed";
        task.result = { ref: error instanceof Error ? error.message : String(error) };
      } finally {
        task.completedAt = now();
      }
    }),
  );
  return graph;
}

export async function resumeTaskGraph(
  sessionId: string,
  store: TaskGraphStore,
  runner: TaskGraphRunner,
): Promise<TaskGraph> {
  const graph = await store.load(sessionId);
  await runReadyTasks(graph, runner);
  await store.save(sessionId, graph);
  return graph;
}

async function runTask(task: Task, runner: TaskGraphRunner): Promise<{ readonly ref: string }> {
  switch (task.execution.type) {
    case "subagent": {
      const result = await runner.runSubagent(task.execution.manifest);
      return { ref: result.resultRef ?? result.agentId };
    }
    case "skill":
      if (!runner.runSkill) {
        throw new Error("No skill runner configured");
      }
      return await runner.runSkill(task.execution.name);
    case "self":
      if (!runner.runSelf) {
        throw new Error("No self runner configured");
      }
      return await runner.runSelf(task);
    case "workflow":
      if (!runner.runWorkflow) {
        throw new Error("No workflow runner configured");
      }
      return await runner.runWorkflow(task.execution.name);
  }
}

function assertAcyclic(graph: TaskGraph): void {
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const byId = new Map(graph.tasks.map((task) => [task.id, task]));

  function visit(taskId: string): void {
    if (visited.has(taskId)) {
      return;
    }
    if (visiting.has(taskId)) {
      throw new Error(`Task graph contains a cycle at '${taskId}'`);
    }
    visiting.add(taskId);
    for (const dependency of byId.get(taskId)?.depends_on ?? []) {
      visit(dependency);
    }
    visiting.delete(taskId);
    visited.add(taskId);
  }

  for (const task of graph.tasks) {
    visit(task.id);
  }
}

function parseTaskGraph(value: unknown): TaskGraph {
  if (
    !isRecord(value) ||
    typeof value.id !== "string" ||
    typeof value.goal !== "string" ||
    !Array.isArray(value.tasks)
  ) {
    throw new Error("Invalid task_graph.json");
  }
  return value as unknown as TaskGraph;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
