import { mkdir, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import path from "node:path";

import type { Message, ModelPort } from "./core/model.js";
import type { MemoryScope, MemoryStore } from "./core/memory.js";
import type { TranscriptEvent, TranscriptPort } from "./core/transcript.js";

export const DEFAULT_SESSION_EXTRACT_MAX_TURNS = 5;
export const SESSION_SCAN_INTERVAL_MS = 10 * 60 * 1000;
export const DREAM_LOCK_STALE_MS = 60 * 60 * 1000;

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

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

export type DreamPhase =
  | "orient"
  | "gather"
  | "propose"
  | "eval"
  | "apply"
  | "prune_index"
  | "done"
  | "killed";

export interface DreamTriggerOptions {
  readonly force?: boolean;
  readonly dryRun?: boolean;
  readonly minIntervalMs?: number;
  readonly minSessions?: number;
  readonly sessionCount?: number;
}

export interface DreamRunOptions extends DreamTriggerOptions {
  readonly sessionId?: string;
  readonly now?: () => Date;
  readonly consolidator?: (input: DreamConsolidationInput) => Promise<DreamProposal[]>;
  readonly evaluator?: (proposal: DreamProposal) => Promise<boolean>;
  readonly abort?: AbortSignal;
}

export interface DreamConsolidationInput {
  readonly memories: readonly DreamMemorySnapshot[];
}

export interface DreamMemorySnapshot {
  readonly relativePath: string;
  readonly content: string;
}

export interface DreamProposal {
  readonly relativePath: string;
  readonly content: string;
}

export interface DreamDecision {
  readonly relativePath: string;
  readonly applied: boolean;
  readonly reason: string;
}

export interface DreamRunResult {
  readonly ran: boolean;
  readonly dryRun: boolean;
  readonly runDir?: string;
  readonly improved: number;
  readonly reverted: number;
  readonly decisions: readonly DreamDecision[];
  readonly reason?: string;
}

export class DreamRunner {
  readonly #transcript: TranscriptPort;
  readonly #memoryStore: MemoryStore;
  readonly #dendriteHome: string;
  readonly #projectName: string;
  readonly #task: DreamTaskState;

  constructor(transcript: TranscriptPort, memoryStore: MemoryStore, task = new DreamTaskState()) {
    this.#transcript = transcript;
    this.#memoryStore = memoryStore;
    this.#dendriteHome = memoryStore.dendriteHome;
    this.#projectName = memoryStore.projectName ?? "_global";
    this.#task = task;
  }

  async runDream(options: DreamRunOptions = {}): Promise<DreamRunResult> {
    const now = options.now ?? (() => new Date());
    const trigger = await this.#checkTrigger(options, now());
    if (!trigger.allow) {
      return {
        ran: false,
        dryRun: options.dryRun === true,
        improved: 0,
        reverted: 0,
        decisions: [],
        reason: trigger.reason,
      };
    }
    const previousMtime = trigger.previousMtime;
    const lockPath = this.#lockPath();
    const runId = `dream_${now().toISOString().replace(/[:.]/g, "-")}`;
    const runDir = path.join(
      this.#dendriteHome,
      "projects",
      this.#projectName,
      "dream_runs",
      runId,
    );
    const lock = await this.#acquireLock(lockPath, now());
    if (!lock.acquired) {
      return {
        ran: false,
        dryRun: options.dryRun === true,
        improved: 0,
        reverted: 0,
        decisions: [],
        reason: lock.reason,
      };
    }

    try {
      await mkdir(runDir, { recursive: true });
      await this.#writeDreamTranscript(runDir, "orient");
      this.#task.setPhase("orient");
      this.#throwIfAborted(options.abort);
      const memories = await this.#gatherMemories();
      await this.#snapshot(runDir, "pre", memories);

      this.#task.setPhase("gather");
      await this.#writeDreamTranscript(runDir, "gather");
      this.#throwIfAborted(options.abort);

      this.#task.setPhase("propose");
      const proposals = options.consolidator
        ? await options.consolidator({ memories })
        : defaultProposals(memories);
      await this.#snapshot(runDir, "proposed", proposals);
      await this.#writeDreamTranscript(runDir, "propose");
      this.#throwIfAborted(options.abort);

      this.#task.setPhase("eval");
      const evalResults: Record<string, boolean> = {};
      for (const proposal of proposals) {
        evalResults[proposal.relativePath] = options.evaluator
          ? await options.evaluator(proposal)
          : true;
      }
      await writeFile(
        path.join(runDir, "eval_results.json"),
        `${JSON.stringify(evalResults, null, 2)}\n`,
        "utf8",
      );
      await this.#writeDreamTranscript(runDir, "eval");
      this.#throwIfAborted(options.abort);

      this.#task.setPhase("apply");
      const decisions: DreamDecision[] = [];
      for (const proposal of proposals) {
        const passed = evalResults[proposal.relativePath] === true;
        decisions.push({
          relativePath: proposal.relativePath,
          applied: passed && !options.dryRun,
          reason: passed ? "eval passed" : "eval regression; reverted",
        });
        if (passed && !options.dryRun) {
          await writeFile(
            this.#memoryStore.resolveMemoryPath(
              this.#memoryStore.projectName ? "project" : "global",
              proposal.relativePath,
            ),
            proposal.content,
            "utf8",
          );
          this.#task.trackToolUse({
            toolName: "write_file",
            input: { path: proposal.relativePath },
          });
        }
      }
      await writeFile(
        path.join(runDir, "decisions.json"),
        `${JSON.stringify(decisions, null, 2)}\n`,
        "utf8",
      );
      await this.#writeDreamTranscript(runDir, "apply");
      this.#throwIfAborted(options.abort);

      this.#task.setPhase("prune_index");
      const post = await this.#gatherMemories();
      await this.#snapshot(runDir, "post", post);
      await writeFile(
        path.join(runDir, "meta.json"),
        `${JSON.stringify({ runId, dryRun: options.dryRun === true }, null, 2)}\n`,
        "utf8",
      );
      await this.#writeDreamTranscript(runDir, "prune_index");
      await this.#enforceRetention();
      this.#task.setPhase("done");

      const improved = decisions.filter((decision) => decision.applied).length;
      const reverted = decisions.filter((decision) => !decision.applied).length;
      if (options.sessionId) {
        await this.#transcript.emit({
          kind: "assistant_message",
          sessionId: options.sessionId,
          content: [
            { type: "text", text: `Dream improved ${improved} memories, reverted ${reverted}` },
          ],
        });
      }
      await utimes(lockPath, now(), now());
      return { ran: true, dryRun: options.dryRun === true, runDir, improved, reverted, decisions };
    } catch (error) {
      if (previousMtime) {
        await utimes(lockPath, previousMtime, previousMtime).catch(() => undefined);
      }
      this.#task.setPhase(options.abort?.aborted ? "killed" : this.#task.phase);
      throw error;
    } finally {
      await rm(`${lockPath}.pid`, { force: true });
    }
  }

  async #checkTrigger(
    options: DreamTriggerOptions,
    now: Date,
  ): Promise<{ allow: boolean; reason?: string; previousMtime?: Date }> {
    if (options.force) {
      return { allow: true, previousMtime: await this.#lockMtime() };
    }
    const minIntervalMs = options.minIntervalMs ?? 24 * 60 * 60 * 1000;
    const previousMtime = await this.#lockMtime();
    if (previousMtime && now.getTime() - previousMtime.getTime() < minIntervalMs) {
      return { allow: false, reason: "time gate", previousMtime };
    }
    const minSessions = options.minSessions ?? 5;
    if ((options.sessionCount ?? 0) < minSessions) {
      return { allow: false, reason: "session gate", previousMtime };
    }
    return { allow: true, previousMtime };
  }

  async #acquireLock(lockPath: string, now: Date): Promise<{ acquired: boolean; reason?: string }> {
    await mkdir(path.dirname(lockPath), { recursive: true });
    const pidPath = `${lockPath}.pid`;
    try {
      const pidText = await readFile(pidPath, "utf8");
      const pid = Number(pidText.trim());
      const lockStat = await stat(lockPath).catch(() => undefined);
      const stale = !lockStat || now.getTime() - lockStat.mtime.getTime() > DREAM_LOCK_STALE_MS;
      const alive = Number.isFinite(pid) && isPidAlive(pid);
      if (alive && !stale) {
        return { acquired: false, reason: "lock gate" };
      }
    } catch (error) {
      if (!isNodeError(error) || error.code !== "ENOENT") {
        throw error;
      }
    }
    await writeFile(pidPath, String(process.pid), "utf8");
    await writeFile(lockPath, "dream lock\n", { flag: "a" });
    return { acquired: true };
  }

  async #lockMtime(): Promise<Date | undefined> {
    try {
      return (await stat(this.#lockPath())).mtime;
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") {
        return undefined;
      }
      throw error;
    }
  }

  #lockPath(): string {
    return path.join(this.#dendriteHome, "projects", this.#projectName, "dream.lock");
  }

  async #gatherMemories(): Promise<DreamMemorySnapshot[]> {
    const scope = this.#memoryStore.projectName ? "project" : "global";
    const root = this.#memoryStore.scopeDir(scope);
    await mkdir(root, { recursive: true });
    const entries = await readdir(root).catch(() => []);
    const memories: DreamMemorySnapshot[] = [];
    for (const entry of entries) {
      if (entry.endsWith(".md") && entry !== "MEMORY.md") {
        memories.push({
          relativePath: entry,
          content: await readFile(path.join(root, entry), "utf8"),
        });
      }
    }
    return memories;
  }

  async #snapshot(
    runDir: string,
    name: string,
    memories: readonly DreamMemorySnapshot[] | readonly DreamProposal[],
  ): Promise<void> {
    const dir = path.join(runDir, name);
    await mkdir(dir, { recursive: true });
    for (const memory of memories) {
      await writeFile(path.join(dir, path.basename(memory.relativePath)), memory.content, "utf8");
    }
  }

  async #writeDreamTranscript(runDir: string, phase: DreamPhase): Promise<void> {
    await writeFile(
      path.join(runDir, "transcript.jsonl"),
      `${JSON.stringify({ phase, ts: Date.now() })}\n`,
      { flag: "a" },
    );
    this.#task.addAgentText(`phase ${phase}`);
  }

  async #enforceRetention(): Promise<void> {
    const root = path.join(this.#dendriteHome, "projects", this.#projectName, "dream_runs");
    const runs = (await readdir(root, { withFileTypes: true }).catch(() => []))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
      .reverse();
    for (const run of runs.slice(30)) {
      for (const removable of ["pre", "proposed", "post", "transcript.jsonl"]) {
        await rm(path.join(root, run, removable), { recursive: true, force: true });
      }
    }
  }

  #throwIfAborted(signal: AbortSignal | undefined): void {
    if (signal?.aborted || this.#task.killed) {
      throw new Error("Dream killed");
    }
  }
}

export class DreamTaskState {
  phase: DreamPhase = "orient";
  readonly filesTouched = new Set<string>();
  readonly agentText: string[] = [];
  killed = false;

  setPhase(phase: DreamPhase): void {
    this.phase = phase;
  }

  trackToolUse(toolUse: { readonly toolName: string; readonly input: unknown }): void {
    if (
      (toolUse.toolName === "write_file" || toolUse.toolName === "edit_file") &&
      isRecord(toolUse.input) &&
      typeof toolUse.input.path === "string"
    ) {
      this.filesTouched.add(toolUse.input.path);
    }
  }

  addAgentText(text: string): void {
    this.agentText.push(text);
    while (this.agentText.length > 30) {
      this.agentText.shift();
    }
  }

  kill(): void {
    this.killed = true;
    this.phase = "killed";
  }

  render(): string {
    return [
      `DreamTask: ${this.phase}`,
      `files: ${Array.from(this.filesTouched).join(",") || "-"}`,
      ...this.agentText,
    ].join("\n");
  }
}

export function parseDreamCommand(command: string): DreamTriggerOptions | undefined {
  const parts = command.trim().split(/\s+/u);
  if (parts[0] !== "/dream") {
    return undefined;
  }
  return { force: parts.includes("--force"), dryRun: parts.includes("--dry-run") };
}

function defaultProposals(memories: readonly DreamMemorySnapshot[]): DreamProposal[] {
  return memories.map((memory) => ({ ...memory, content: memory.content.trimEnd() + "\n" }));
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
