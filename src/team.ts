import { open, readFile, rm } from "node:fs/promises";
import path from "node:path";

import { parseDocument } from "yaml";

import type { TranscriptPort } from "./core/transcript.js";

export type TeamRole = "lead" | "worker";
export type TeamTaskStatus = "pending" | "claimed" | "running" | "completed" | "failed";

export interface TeamMemberSpec {
  readonly agent: string;
  readonly role: TeamRole;
  readonly max_turns: number;
}

export interface TeamTemplateTask {
  readonly id: string;
  readonly agent: string;
  readonly depends_on: readonly string[];
}

export interface TeamSpec {
  readonly name: string;
  readonly description?: string;
  readonly members: readonly TeamMemberSpec[];
  readonly task_template: readonly TeamTemplateTask[];
}

export interface TeamTaskState {
  readonly id: string;
  readonly agent: string;
  readonly depends_on: readonly string[];
  readonly status: TeamTaskStatus;
  readonly claimedBy?: string;
  readonly result?: string;
}

export interface MailboxMessage {
  readonly ts: number;
  readonly from: string;
  readonly to: string;
  readonly body: string;
}

export interface TeamSnapshot {
  readonly spec: TeamSpec;
  readonly depth: number;
  readonly tasks: readonly TeamTaskState[];
  readonly mailbox: readonly MailboxMessage[];
  readonly teammates: readonly TeammateState[];
}

export interface TeammateState {
  readonly agent: string;
  readonly role: TeamRole;
  readonly maxTurns: number;
  readonly claimedTasks: readonly string[];
  readonly mailboxPosition: number;
}

type TeamTaskEvent =
  | { readonly type: "created"; readonly task: TeamTemplateTask; readonly ts: number }
  | { readonly type: "claimed"; readonly taskId: string; readonly by: string; readonly ts: number }
  | { readonly type: "running"; readonly taskId: string; readonly by: string; readonly ts: number }
  | {
      readonly type: "completed";
      readonly taskId: string;
      readonly by: string;
      readonly result: string;
      readonly ts: number;
    }
  | {
      readonly type: "failed";
      readonly taskId: string;
      readonly by: string;
      readonly reason: string;
      readonly ts: number;
    }
  | {
      readonly type: "llm_assertion";
      readonly taskId: string;
      readonly assertedStatus: string;
      readonly by: string;
      readonly ts: number;
    };

export class TeamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TeamError";
  }
}

export async function loadTeamSpec(filePath: string): Promise<TeamSpec> {
  const doc = parseDocument(await readFile(filePath, "utf8"));
  if (doc.errors.length > 0) {
    throw new TeamError(
      `Invalid team spec ${filePath}: ${doc.errors[0]?.message ?? "parse error"}`,
    );
  }
  const value = doc.toJSON();
  if (!isRecord(value) || typeof value.name !== "string" || !Array.isArray(value.members)) {
    throw new TeamError(`${filePath} must declare name and members`);
  }
  return {
    name: value.name,
    description: typeof value.description === "string" ? value.description : undefined,
    members: value.members.map(parseMember),
    task_template: Array.isArray(value.task_template)
      ? value.task_template.map(parseTemplateTask)
      : [],
  };
}

export class TeamRuntime {
  readonly #transcript: TranscriptPort;
  readonly #now: () => number;

  constructor(transcript: TranscriptPort, now: () => number = Date.now) {
    this.#transcript = transcript;
    this.#now = now;
  }

  async createTeam(sessionId: string, spec: TeamSpec, depth = 0): Promise<TeamSnapshot> {
    if (depth > 2) {
      throw new TeamError("Nested team depth exceeds max depth 2");
    }
    await this.#transcript.writeSessionJson(sessionId, "team/team.yaml.json", { ...spec, depth });
    for (const task of spec.task_template) {
      await this.#appendTaskEvent(sessionId, { type: "created", task, ts: this.#now() });
    }
    return await this.resume(sessionId);
  }

  async claimTask(sessionId: string, taskId: string, teammate: string): Promise<boolean> {
    return await this.#withTeamLock(sessionId, async () => {
      const task = (await this.tasks(sessionId)).find((candidate) => candidate.id === taskId);
      if (!task || task.status !== "pending") {
        return false;
      }
      await this.#appendTaskEvent(sessionId, {
        type: "claimed",
        taskId,
        by: teammate,
        ts: this.#now(),
      });
      return true;
    });
  }

  async startTask(sessionId: string, taskId: string, teammate: string): Promise<void> {
    await this.#transition(sessionId, taskId, teammate, "claimed", {
      type: "running",
      taskId,
      by: teammate,
      ts: this.#now(),
    });
  }

  async completeTask(
    sessionId: string,
    taskId: string,
    teammate: string,
    result: string,
  ): Promise<void> {
    await this.#transition(sessionId, taskId, teammate, "running", {
      type: "completed",
      taskId,
      by: teammate,
      result,
      ts: this.#now(),
    });
  }

  async failTask(
    sessionId: string,
    taskId: string,
    teammate: string,
    reason: string,
  ): Promise<void> {
    await this.#transition(sessionId, taskId, teammate, "running", {
      type: "failed",
      taskId,
      by: teammate,
      reason,
      ts: this.#now(),
    });
  }

  async recordLlmAssertion(
    sessionId: string,
    taskId: string,
    teammate: string,
    assertedStatus: string,
  ): Promise<void> {
    await this.#appendTaskEvent(sessionId, {
      type: "llm_assertion",
      taskId,
      by: teammate,
      assertedStatus,
      ts: this.#now(),
    });
  }

  async sendMessage(sessionId: string, from: string, to: string, body: string): Promise<void> {
    await this.#transcript.appendSessionJsonl(sessionId, "team/mailbox.jsonl", {
      ts: this.#now(),
      from,
      to,
      body,
    });
  }

  async mailbox(sessionId: string, teammate: string, fromIndex = 0): Promise<MailboxMessage[]> {
    const records = await this.#transcript.readSessionJsonl(sessionId, "team/mailbox.jsonl");
    return records
      .slice(fromIndex)
      .filter(
        (record): record is MailboxMessage => isMailboxMessage(record) && record.to === teammate,
      );
  }

  async tasks(sessionId: string): Promise<TeamTaskState[]> {
    return tasksFromEvents(await this.#taskEvents(sessionId));
  }

  async resume(sessionId: string): Promise<TeamSnapshot> {
    const meta = await this.#transcript.readSessionJson(sessionId, "team/team.yaml.json");
    if (!isTeamSpec(meta)) {
      throw new TeamError("No team state for session");
    }
    const spec = meta;
    const tasks = await this.tasks(sessionId);
    const mailbox = (
      await this.#transcript.readSessionJsonl(sessionId, "team/mailbox.jsonl")
    ).filter(isMailboxMessage);
    return {
      spec,
      depth: typeof meta.depth === "number" ? meta.depth : 0,
      tasks,
      mailbox,
      teammates: spec.members.map((member) => ({
        agent: member.agent,
        role: member.role,
        maxTurns: member.max_turns,
        claimedTasks: tasks
          .filter(
            (task) =>
              task.claimedBy === member.agent &&
              (task.status === "claimed" || task.status === "running"),
          )
          .map((task) => task.id),
        mailboxPosition: mailbox.filter((message) => message.to === member.agent).length,
      })),
    };
  }

  async #transition(
    sessionId: string,
    taskId: string,
    teammate: string,
    requiredStatus: TeamTaskStatus,
    event: TeamTaskEvent,
  ): Promise<void> {
    await this.#withTeamLock(sessionId, async () => {
      const task = (await this.tasks(sessionId)).find((candidate) => candidate.id === taskId);
      if (!task || task.status !== requiredStatus || task.claimedBy !== teammate) {
        throw new TeamError(`Invalid task transition for ${taskId}`);
      }
      await this.#appendTaskEvent(sessionId, event);
    });
  }

  async #appendTaskEvent(sessionId: string, event: TeamTaskEvent): Promise<void> {
    await this.#transcript.appendSessionJsonl(sessionId, "team/tasks.jsonl", event);
  }

  async #taskEvents(sessionId: string): Promise<TeamTaskEvent[]> {
    return (await this.#transcript.readSessionJsonl(sessionId, "team/tasks.jsonl")).filter(
      isTaskEvent,
    );
  }

  async #withTeamLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const lockPath = path.join(
      this.#transcript.resolveSessionPath(sessionId),
      "team",
      "tasks.lock",
    );
    const handle = await acquireLock(lockPath);
    try {
      return await fn();
    } finally {
      await handle.close();
      await rm(lockPath, { force: true });
    }
  }
}

export function tasksFromEvents(events: readonly TeamTaskEvent[]): TeamTaskState[] {
  const tasks = new Map<string, TeamTaskState>();
  for (const event of events) {
    switch (event.type) {
      case "created":
        tasks.set(event.task.id, {
          id: event.task.id,
          agent: event.task.agent,
          depends_on: event.task.depends_on,
          status: "pending",
        });
        break;
      case "claimed":
        updateTask(tasks, event.taskId, { status: "claimed", claimedBy: event.by });
        break;
      case "running":
        updateTask(tasks, event.taskId, { status: "running", claimedBy: event.by });
        break;
      case "completed":
        updateTask(tasks, event.taskId, {
          status: "completed",
          claimedBy: event.by,
          result: event.result,
        });
        break;
      case "failed":
        updateTask(tasks, event.taskId, {
          status: "failed",
          claimedBy: event.by,
          result: event.reason,
        });
        break;
      case "llm_assertion":
        break;
    }
  }
  return Array.from(tasks.values());
}

export function renderTeamState(snapshot: TeamSnapshot): string {
  const lines = [
    `Team ${snapshot.spec.name} (depth ${snapshot.depth})`,
    "Agent | Role | Claimed | Mailbox",
  ];
  for (const teammate of snapshot.teammates) {
    lines.push(
      `${teammate.agent} | ${teammate.role} | ${teammate.claimedTasks.join(",") || "-"} | ${teammate.mailboxPosition}`,
    );
  }
  return lines.join("\n");
}

async function acquireLock(lockPath: string): Promise<Awaited<ReturnType<typeof open>>> {
  for (;;) {
    try {
      return await open(lockPath, "wx");
    } catch (error) {
      if (isNodeError(error) && error.code === "EEXIST") {
        await new Promise((resolve) => setTimeout(resolve, 5));
        continue;
      }
      throw error;
    }
  }
}

function updateTask(
  tasks: Map<string, TeamTaskState>,
  taskId: string,
  patch: Partial<Omit<TeamTaskState, "id" | "agent" | "depends_on">>,
): void {
  const existing = tasks.get(taskId);
  if (existing) {
    tasks.set(taskId, { ...existing, ...patch });
  }
}

function parseMember(value: unknown): TeamMemberSpec {
  if (!isRecord(value) || typeof value.agent !== "string") {
    throw new TeamError("Team member requires agent");
  }
  return {
    agent: value.agent,
    role: value.role === "lead" ? "lead" : "worker",
    max_turns: typeof value.max_turns === "number" ? value.max_turns : 10,
  };
}

function parseTemplateTask(value: unknown): TeamTemplateTask {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.agent !== "string") {
    throw new TeamError("Team task_template entry requires id and agent");
  }
  return {
    id: value.id,
    agent: value.agent,
    depends_on: Array.isArray(value.depends_on)
      ? value.depends_on.filter((item): item is string => typeof item === "string")
      : [],
  };
}

function isTeamSpec(value: unknown): value is TeamSpec & { readonly depth?: number } {
  return (
    isRecord(value) &&
    typeof value.name === "string" &&
    Array.isArray(value.members) &&
    Array.isArray(value.task_template)
  );
}

function isMailboxMessage(value: unknown): value is MailboxMessage {
  return (
    isRecord(value) &&
    typeof value.ts === "number" &&
    typeof value.from === "string" &&
    typeof value.to === "string" &&
    typeof value.body === "string"
  );
}

function isTaskEvent(value: unknown): value is TeamTaskEvent {
  return isRecord(value) && typeof value.type === "string";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
