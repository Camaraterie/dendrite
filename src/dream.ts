import type { Message, ModelPort } from "./core/model.js";
import type { MemoryScope, MemoryStore } from "./core/memory.js";
import type { TranscriptEvent, TranscriptPort } from "./core/transcript.js";

export const DEFAULT_SESSION_EXTRACT_MAX_TURNS = 5;

export type SessionExtractStatus = "success" | "no_memory" | "blocked" | "failed";

export interface SessionExtractResult {
  readonly status: SessionExtractStatus;
  readonly sessionId: string;
  readonly agentId?: string;
  readonly cursorBefore: number;
  readonly cursorAfter: number;
  readonly processedTurnCount: number;
  readonly memoryFile?: string;
  readonly reason?: string;
}

export interface SessionExtractorOptions {
  readonly transcript: TranscriptPort;
  readonly model: ModelPort;
  readonly memoryStore: MemoryStore;
  readonly maxTurns?: number;
  readonly prompt?: string;
  readonly now?: () => Date;
}

interface CoalesceState {
  running?: Promise<SessionExtractResult>;
  queued: boolean;
  waiters: Array<(result: SessionExtractResult) => void>;
}

interface IndexedEvent {
  readonly index: number;
  readonly event: TranscriptEvent;
}

export class SessionExtractor {
  readonly #transcript: TranscriptPort;
  readonly #model: ModelPort;
  readonly #memoryStore: MemoryStore;
  readonly #maxTurns: number;
  readonly #prompt: string;
  readonly #now: () => Date;
  readonly #states = new Map<string, CoalesceState>();

  constructor(options: SessionExtractorOptions) {
    this.#transcript = options.transcript;
    this.#model = options.model;
    this.#memoryStore = options.memoryStore;
    this.#maxTurns = options.maxTurns ?? DEFAULT_SESSION_EXTRACT_MAX_TURNS;
    this.#prompt =
      options.prompt ??
      "Extract durable user, feedback, project, or reference memories from the supplied transcript. Return NO_MEMORY if nothing should be saved.";
    this.#now = options.now ?? (() => new Date());
  }

  runSessionExtract(sessionId: string): Promise<SessionExtractResult> {
    const state = this.#stateFor(sessionId);
    if (state.running) {
      state.queued = true;
      return new Promise<SessionExtractResult>((resolve) => {
        state.waiters.push(resolve);
      });
    }

    const running = this.#runOneThenDrainQueue(sessionId, state);
    state.running = running;
    return running;
  }

  async #runOneThenDrainQueue(
    sessionId: string,
    state: CoalesceState,
  ): Promise<SessionExtractResult> {
    try {
      const first = await this.#runOnce(sessionId);
      void this.#drainQueuedRuns(sessionId, state);
      return first;
    } catch (error) {
      state.running = undefined;
      const failed = failedResult(sessionId, error);
      for (const resolve of state.waiters.splice(0)) {
        resolve(failed);
      }
      return failed;
    }
  }

  async #drainQueuedRuns(sessionId: string, state: CoalesceState): Promise<void> {
    try {
      while (state.queued) {
        state.queued = false;
        const waiters = [...state.waiters];
        state.waiters = [];
        const trailing = await this.#runOnce(sessionId);
        for (const resolve of waiters) {
          resolve(trailing);
        }
      }
    } finally {
      state.running = undefined;
    }
  }

  async #runOnce(sessionId: string): Promise<SessionExtractResult> {
    const cursorScope = this.#cursorScope();
    const cursorBefore = await this.#memoryStore.readCursor(sessionId, cursorScope);
    const indexedEvents = await this.#readIndexedEvents(sessionId);
    const newEvents = indexedEvents.filter((entry) => entry.index >= cursorBefore);

    if (await this.#hasMainAgentMemoryWrite(sessionId, newEvents)) {
      return {
        status: "blocked",
        sessionId,
        cursorBefore,
        cursorAfter: cursorBefore,
        processedTurnCount: 0,
        reason: "main-agent memory write in unprocessed transcript range",
      };
    }

    const turns = groupTurns(newEvents);
    const selectedTurns = turns.slice(0, this.#maxTurns);
    const selectedEvents = selectedTurns.flat();
    if (selectedEvents.length === 0) {
      await this.#memoryStore.writeCursor(sessionId, indexedEvents.length, cursorScope);
      return {
        status: "no_memory",
        sessionId,
        cursorBefore,
        cursorAfter: indexedEvents.length,
        processedTurnCount: 0,
      };
    }

    const cursorAfter = Math.max(...selectedEvents.map((entry) => entry.index)) + 1;
    const agentId = await this.#nextExtractorAgentId(sessionId);
    await this.#writeExtractorEvent(sessionId, agentId, {
      kind: "session_start",
      agentId,
      sessionId,
      ts: this.#now().toISOString(),
      maxTurns: this.#maxTurns,
      cursorBefore,
      cursorAfter,
    });

    try {
      const extraction = await this.#runExtractorModel(sessionId, selectedEvents);
      let memoryFile: string | undefined;
      const status: SessionExtractStatus = extraction === "NO_MEMORY" ? "no_memory" : "success";
      if (status === "success") {
        memoryFile = (
          await this.#memoryStore.appendExtractedMemory(this.#writeScope(), sessionId, extraction)
        ).relativePath;
      }
      await this.#memoryStore.writeCursor(sessionId, cursorAfter, cursorScope);
      await this.#writeExtractorEvent(sessionId, agentId, {
        kind: "assistant_message",
        agentId,
        sessionId,
        ts: this.#now().toISOString(),
        text: extraction,
      });
      await this.#writeExtractorEvent(sessionId, agentId, {
        kind: "session_end",
        agentId,
        sessionId,
        ts: this.#now().toISOString(),
        status,
        memoryFile,
      });
      return {
        status,
        sessionId,
        agentId,
        cursorBefore,
        cursorAfter,
        processedTurnCount: selectedTurns.length,
        memoryFile,
      };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      await this.#writeExtractorEvent(sessionId, agentId, {
        kind: "session_end",
        agentId,
        sessionId,
        ts: this.#now().toISOString(),
        status: "failed",
        reason,
      });
      return {
        status: "failed",
        sessionId,
        agentId,
        cursorBefore,
        cursorAfter: cursorBefore,
        processedTurnCount: selectedTurns.length,
        reason,
      };
    }
  }

  async #readIndexedEvents(sessionId: string): Promise<IndexedEvent[]> {
    const events: IndexedEvent[] = [];
    let index = 0;
    for await (const event of this.#transcript.read(sessionId)) {
      events.push({ index, event });
      index += 1;
    }
    return events;
  }

  async #hasMainAgentMemoryWrite(
    sessionId: string,
    events: readonly IndexedEvent[],
  ): Promise<boolean> {
    for (const entry of events) {
      const event = entry.event;
      if (event.kind !== "tool_call" || event.toolName !== "write_file") {
        continue;
      }
      const input = await this.#transcript.readJsonRef(sessionId, event.inputRef);
      if (
        isRecord(input) &&
        typeof input.path === "string" &&
        this.#memoryStore.isMemoryPath(input.path)
      ) {
        return true;
      }
    }
    return false;
  }

  async #runExtractorModel(sessionId: string, events: readonly IndexedEvent[]): Promise<string> {
    const messages: Message[] = [
      {
        role: "user",
        content: events
          .map(
            (entry) => `# event ${entry.index} ${entry.event.kind}\n${JSON.stringify(entry.event)}`,
          )
          .join("\n\n"),
      },
    ];
    let text = "";
    for await (const chunk of this.#model.complete({
      messages,
      systemPrompt: this.#prompt,
      trace: { sessionId, purpose: "session_extract" },
      maxTokens: 1_024,
    })) {
      if (chunk.type === "text") {
        text += chunk.delta;
      } else if (chunk.type === "stop") {
        break;
      }
    }
    const trimmed = text.trim();
    return trimmed.length === 0 ? "NO_MEMORY" : trimmed;
  }

  async #nextExtractorAgentId(sessionId: string): Promise<string> {
    const max = (await this.#transcript.listAgentIds(sessionId))
      .filter((id) => /^extract_\d+$/u.test(id))
      .reduce((current, id) => Math.max(current, Number(id.slice("extract_".length))), 0);
    return `extract_${max + 1}`;
  }

  async #writeExtractorEvent(sessionId: string, agentId: string, event: unknown): Promise<void> {
    await this.#transcript.writeAgentEvent(sessionId, agentId, event);
  }

  #stateFor(sessionId: string): CoalesceState {
    const existing = this.#states.get(sessionId);
    if (existing) {
      return existing;
    }
    const created: CoalesceState = { queued: false, waiters: [] };
    this.#states.set(sessionId, created);
    return created;
  }

  #cursorScope(): MemoryScope {
    return this.#memoryStore.projectName ? "project" : "global";
  }

  #writeScope(): MemoryScope {
    return this.#memoryStore.projectName ? "project" : "global";
  }
}

function failedResult(sessionId: string, error: unknown): SessionExtractResult {
  return {
    status: "failed",
    sessionId,
    cursorBefore: 0,
    cursorAfter: 0,
    processedTurnCount: 0,
    reason: error instanceof Error ? error.message : String(error),
  };
}

function groupTurns(events: readonly IndexedEvent[]): Array<readonly IndexedEvent[]> {
  const turns: IndexedEvent[][] = [];
  let current: IndexedEvent[] = [];
  for (const entry of events) {
    if (entry.event.kind === "user_message" && current.length > 0) {
      turns.push(current);
      current = [];
    }
    current.push(entry);
  }
  if (current.length > 0) {
    turns.push(current);
  }
  return turns;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
