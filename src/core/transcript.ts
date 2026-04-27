import { appendFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import { ulid } from "ulid";

export interface TextContentBlock {
  readonly type: "text";
  readonly text: string;
}

export interface ToolUseContentBlock {
  readonly type: "tool_use";
  readonly id: string;
  readonly name: string;
  readonly input: unknown;
}

export type ContentBlock = TextContentBlock | ToolUseContentBlock;

export interface SessionMeta {
  readonly projectName?: string;
  readonly cwd?: string;
  readonly modelId?: string;
  readonly [key: string]: unknown;
}

export interface HookOutput {
  readonly [key: string]: unknown;
}

export type TranscriptEvent =
  | {
      readonly kind: "user_message";
      readonly sessionId: string;
      readonly text: string;
      readonly ts: number;
    }
  | {
      readonly kind: "assistant_message";
      readonly sessionId: string;
      readonly content: readonly ContentBlock[];
      readonly ts: number;
    }
  | {
      readonly kind: "tool_call";
      readonly sessionId: string;
      readonly toolName: string;
      readonly toolCallId: string;
      readonly inputRef: string;
      readonly ts: number;
    }
  | {
      readonly kind: "tool_result";
      readonly sessionId: string;
      readonly toolName: string;
      readonly toolCallId: string;
      readonly outputRef: string;
      readonly success: boolean;
      readonly ts: number;
    }
  | {
      readonly kind: "hook_fired";
      readonly sessionId: string;
      readonly event: string;
      readonly handler: string;
      readonly durationMs: number;
      readonly result: HookOutput;
      readonly ts: number;
    }
  | {
      readonly kind: "subagent_spawn";
      readonly sessionId: string;
      readonly subagentId: string;
      readonly manifestRef: string;
      readonly ts: number;
    }
  | {
      readonly kind: "subagent_complete";
      readonly sessionId: string;
      readonly subagentId: string;
      readonly resultRef: string;
      readonly ts: number;
    }
  | {
      readonly kind: "compaction";
      readonly sessionId: string;
      readonly compactionId: string;
      readonly ts: number;
    }
  | {
      readonly kind: "session_start";
      readonly sessionId: string;
      readonly meta: SessionMeta;
      readonly ts: number;
    }
  | {
      readonly kind: "session_end";
      readonly sessionId: string;
      readonly reason: string;
      readonly ts: number;
    };

export type TranscriptEventInput =
  | WithOptionalTimestamp<Extract<TranscriptEvent, { kind: "user_message" }>>
  | WithOptionalTimestamp<Extract<TranscriptEvent, { kind: "assistant_message" }>>
  | ToolCallEventInput
  | ToolResultEventInput
  | WithOptionalTimestamp<Extract<TranscriptEvent, { kind: "hook_fired" }>>
  | WithOptionalTimestamp<Extract<TranscriptEvent, { kind: "subagent_spawn" }>>
  | WithOptionalTimestamp<Extract<TranscriptEvent, { kind: "subagent_complete" }>>
  | WithOptionalTimestamp<Extract<TranscriptEvent, { kind: "compaction" }>>
  | WithOptionalTimestamp<Extract<TranscriptEvent, { kind: "session_start" }>>
  | WithOptionalTimestamp<Extract<TranscriptEvent, { kind: "session_end" }>>;

export type WithOptionalTimestamp<T extends { ts: number }> = Omit<T, "ts"> & {
  readonly ts?: number;
};

export interface ToolCallEventInput {
  readonly kind: "tool_call";
  readonly sessionId: string;
  readonly toolName: string;
  readonly toolCallId?: string;
  readonly input?: unknown;
  readonly inputRef?: string;
  readonly ts?: number;
}

export interface ToolResultEventInput {
  readonly kind: "tool_result";
  readonly sessionId: string;
  readonly toolName: string;
  readonly toolCallId?: string;
  readonly output?: unknown;
  readonly outputRef?: string;
  readonly success: boolean;
  readonly ts?: number;
}

export interface TranscriptPort {
  emit(event: TranscriptEventInput): Promise<void>;
  read(sessionId: string): AsyncIterable<TranscriptEvent>;
  tail(sessionId: string, fromIndex?: number): AsyncIterable<TranscriptEvent>;
  resolveSessionPath(sessionId: string): string;
  writeCompactionArtifact(
    sessionId: string,
    compactionId: string,
    artifact: unknown,
  ): Promise<string>;
  readCompactionArtifact(sessionId: string, compactionId: string): Promise<unknown>;
  listCompactionArtifacts(sessionId: string): Promise<string[]>;
  readJsonRef(sessionId: string, ref: string): Promise<unknown>;
  writeSessionJson(sessionId: string, relativePath: string, payload: unknown): Promise<string>;
  readSessionJson(sessionId: string, relativePath: string): Promise<unknown>;
  appendSessionJsonl(sessionId: string, relativePath: string, payload: unknown): Promise<string>;
  readSessionJsonl(sessionId: string, relativePath: string): Promise<unknown[]>;
  resolveAgentPath(sessionId: string, agentId: string): string;
  writeAgentEvent(sessionId: string, agentId: string, event: unknown): Promise<void>;
  writeAgentMeta(sessionId: string, agentId: string, meta: unknown): Promise<void>;
  writeAgentJson(
    sessionId: string,
    agentId: string,
    relativePath: string,
    payload: unknown,
  ): Promise<string>;
  listAgentIds(sessionId: string): Promise<string[]>;
}

export interface FileTranscriptOptions {
  readonly dendriteHome?: string;
  readonly projectName?: string;
  readonly clock?: () => number;
}

export class FileTranscript implements TranscriptPort {
  readonly #dendriteHome: string;
  readonly #projectName: string;
  readonly #clock: () => number;
  readonly #toolCounters = new Map<string, number>();

  constructor(options: FileTranscriptOptions = {}) {
    this.#dendriteHome = options.dendriteHome ?? path.join(homedir(), ".dendrite");
    this.#projectName = options.projectName ?? "_adhoc";
    this.#clock = options.clock ?? Date.now;
  }

  resolveSessionPath(sessionId: string): string {
    return path.join(this.#dendriteHome, "projects", this.#projectName, "sessions", sessionId);
  }

  async emit(event: TranscriptEventInput): Promise<void> {
    const sessionDir = this.resolveSessionPath(event.sessionId);
    await this.#ensureSessionDir(sessionDir);
    const normalized = await this.#normalizeEvent(event, sessionDir);

    if (normalized.kind === "session_start") {
      await writeFile(
        path.join(sessionDir, "meta.json"),
        `${JSON.stringify({ sessionId: normalized.sessionId, ...normalized.meta }, null, 2)}\n`,
        "utf8",
      );
    }

    await appendFile(
      path.join(sessionDir, "transcript.jsonl"),
      `${JSON.stringify(normalized)}\n`,
      "utf8",
    );
  }

  async *read(sessionId: string): AsyncIterable<TranscriptEvent> {
    const transcriptPath = path.join(this.resolveSessionPath(sessionId), "transcript.jsonl");
    let text: string;
    try {
      text = await readFile(transcriptPath, "utf8");
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") {
        return;
      }
      throw error;
    }

    for (const line of text.split("\n")) {
      if (line.trim().length === 0) {
        continue;
      }
      yield JSON.parse(line) as TranscriptEvent;
    }
  }

  async *tail(sessionId: string, fromIndex = 0): AsyncIterable<TranscriptEvent> {
    let index = 0;
    for await (const event of this.read(sessionId)) {
      if (index >= fromIndex) {
        yield event;
      }
      index += 1;
    }
  }

  async writeCompactionArtifact(
    sessionId: string,
    compactionId: string,
    artifact: unknown,
  ): Promise<string> {
    const sessionDir = this.resolveSessionPath(sessionId);
    await this.#ensureSessionDir(sessionDir);
    const ref = path.join("compactions", `${sanitizeFilePart(compactionId)}.json`);
    await writeFile(path.join(sessionDir, ref), `${JSON.stringify(artifact, null, 2)}\n`, "utf8");
    return ref;
  }

  async readCompactionArtifact(sessionId: string, compactionId: string): Promise<unknown> {
    return await this.readJsonRef(sessionId, path.join("compactions", `${compactionId}.json`));
  }

  async listCompactionArtifacts(sessionId: string): Promise<string[]> {
    const compactionsDir = path.join(this.resolveSessionPath(sessionId), "compactions");
    try {
      const entries = await readdir(compactionsDir);
      return entries
        .filter((entry) => entry.endsWith(".json"))
        .map((entry) => entry.slice(0, -".json".length))
        .sort();
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") {
        return [];
      }
      throw error;
    }
  }

  async readJsonRef(sessionId: string, ref: string): Promise<unknown> {
    const sessionDir = this.resolveSessionPath(sessionId);
    const absolute = path.resolve(sessionDir, ref);
    const relative = path.relative(sessionDir, absolute);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new Error(`Ref escapes session directory: ${ref}`);
    }
    return JSON.parse(await readFile(absolute, "utf8")) as unknown;
  }

  async writeSessionJson(
    sessionId: string,
    relativePath: string,
    payload: unknown,
  ): Promise<string> {
    const sessionDir = this.resolveSessionPath(sessionId);
    await this.#ensureSessionDir(sessionDir);
    const absolute = safeResolve(sessionDir, relativePath);
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    return path.relative(sessionDir, absolute);
  }

  async readSessionJson(sessionId: string, relativePath: string): Promise<unknown> {
    const sessionDir = this.resolveSessionPath(sessionId);
    return JSON.parse(await readFile(safeResolve(sessionDir, relativePath), "utf8")) as unknown;
  }

  async appendSessionJsonl(
    sessionId: string,
    relativePath: string,
    payload: unknown,
  ): Promise<string> {
    const sessionDir = this.resolveSessionPath(sessionId);
    await this.#ensureSessionDir(sessionDir);
    const absolute = safeResolve(sessionDir, relativePath);
    await mkdir(path.dirname(absolute), { recursive: true });
    await appendFile(absolute, `${JSON.stringify(payload)}\n`, "utf8");
    return path.relative(sessionDir, absolute);
  }

  async readSessionJsonl(sessionId: string, relativePath: string): Promise<unknown[]> {
    const sessionDir = this.resolveSessionPath(sessionId);
    try {
      const text = await readFile(safeResolve(sessionDir, relativePath), "utf8");
      return text
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as unknown);
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") {
        return [];
      }
      throw error;
    }
  }

  resolveAgentPath(sessionId: string, agentId: string): string {
    return safeResolve(path.join(this.resolveSessionPath(sessionId), "agents"), agentId);
  }

  async writeAgentEvent(sessionId: string, agentId: string, event: unknown): Promise<void> {
    const agentDir = this.resolveAgentPath(sessionId, agentId);
    await this.#ensureAgentDir(agentDir);
    await appendFile(path.join(agentDir, "transcript.jsonl"), `${JSON.stringify(event)}\n`, "utf8");
  }

  async writeAgentMeta(sessionId: string, agentId: string, meta: unknown): Promise<void> {
    const agentDir = this.resolveAgentPath(sessionId, agentId);
    await this.#ensureAgentDir(agentDir);
    await writeFile(path.join(agentDir, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`, "utf8");
  }

  async writeAgentJson(
    sessionId: string,
    agentId: string,
    relativePath: string,
    payload: unknown,
  ): Promise<string> {
    const agentDir = this.resolveAgentPath(sessionId, agentId);
    await this.#ensureAgentDir(agentDir);
    const absolute = safeResolve(agentDir, relativePath);
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    return path.relative(agentDir, absolute);
  }

  async listAgentIds(sessionId: string): Promise<string[]> {
    const agentsDir = path.join(this.resolveSessionPath(sessionId), "agents");
    try {
      const entries = await readdir(agentsDir, { withFileTypes: true });
      return entries
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") {
        return [];
      }
      throw error;
    }
  }

  async #ensureSessionDir(sessionDir: string): Promise<void> {
    await mkdir(path.join(sessionDir, "tool_calls"), { recursive: true });
    await mkdir(path.join(sessionDir, "compactions"), { recursive: true });
    await mkdir(path.join(sessionDir, "agents"), { recursive: true });
  }

  async #ensureAgentDir(agentDir: string): Promise<void> {
    await mkdir(path.join(agentDir, "tool_calls"), { recursive: true });
    await mkdir(path.join(agentDir, "compactions"), { recursive: true });
    await mkdir(path.join(agentDir, "agents"), { recursive: true });
  }

  async #normalizeEvent(event: TranscriptEventInput, sessionDir: string): Promise<TranscriptEvent> {
    const ts = event.ts ?? this.#clock();
    switch (event.kind) {
      case "tool_call": {
        const toolCallId =
          event.toolCallId ?? this.#nextToolCallId(event.sessionId, event.toolName);
        const inputRef =
          event.inputRef ??
          (await this.#writePayload(
            sessionDir,
            toolCallId,
            event.toolName,
            "input",
            event.input ?? null,
          ));
        return {
          kind: "tool_call",
          sessionId: event.sessionId,
          toolName: event.toolName,
          toolCallId,
          inputRef,
          ts,
        };
      }
      case "tool_result": {
        const toolCallId =
          event.toolCallId ?? this.#nextToolCallId(event.sessionId, event.toolName);
        const outputRef =
          event.outputRef ??
          (await this.#writePayload(
            sessionDir,
            toolCallId,
            event.toolName,
            "output",
            event.output ?? null,
          ));
        return {
          kind: "tool_result",
          sessionId: event.sessionId,
          toolName: event.toolName,
          toolCallId,
          outputRef,
          success: event.success,
          ts,
        };
      }
      default:
        return { ...event, ts } as TranscriptEvent;
    }
  }

  async #writePayload(
    sessionDir: string,
    toolCallId: string,
    toolName: string,
    direction: "input" | "output",
    payload: unknown,
  ): Promise<string> {
    const ref = path.join(
      "tool_calls",
      `${sanitizeFilePart(toolCallId)}_${sanitizeFilePart(toolName)}_${direction}.json`,
    );
    await writeFile(path.join(sessionDir, ref), `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    return ref;
  }

  #nextToolCallId(sessionId: string, toolName: string): string {
    const next = (this.#toolCounters.get(sessionId) ?? 0) + 1;
    this.#toolCounters.set(sessionId, next);
    return `t${String(next).padStart(4, "0")}_${sanitizeFilePart(toolName)}`;
  }
}

export function createSessionId(now = new Date()): string {
  const timestamp = now.toISOString().slice(0, 19).replace(/:/g, "-");
  return `${timestamp}_${ulid(now.getTime())}`;
}

function sanitizeFilePart(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, "_");
}

function safeResolve(root: string, relativePath: string): string {
  const absolute = path.resolve(root, relativePath);
  const relative = path.relative(root, absolute);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`Path escapes transcript root: ${relativePath}`);
  }
  return absolute;
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
