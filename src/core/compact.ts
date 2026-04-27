import type { Message, ModelPort } from "./model.js";
import type { TranscriptEvent, TranscriptPort } from "./transcript.js";

export const DEFAULT_RESERVE_TOKENS = 16_384;
export const DEFAULT_KEEP_RECENT_TOKENS = 20_000;
export const DEFAULT_TOOL_RESULT_TRUNCATE_CHARS = 2_000;

export interface ShouldCompactInput {
  readonly contextTokens: number;
  readonly contextWindow: number;
  readonly reserveTokens?: number;
}

export function shouldCompact(input: ShouldCompactInput): boolean {
  return (
    input.contextTokens > input.contextWindow - (input.reserveTokens ?? DEFAULT_RESERVE_TOKENS)
  );
}

export interface FileLists {
  readonly read: readonly string[];
  readonly modified: readonly string[];
}

export interface SerializedCompactionEntry {
  readonly id: string;
  readonly kind: TranscriptEvent["kind"];
  readonly text: string;
}

export interface CompactionRestorationInput {
  readonly activeTaskGraph?: unknown;
  readonly memoryIndex?: string;
  readonly activeHooks?: readonly string[];
}

export interface CompactionRestorationRecord {
  readonly taskGraphRestored: boolean;
  readonly memoryIndexRestored: boolean;
  readonly hooksRestored: boolean;
  readonly autoReloadedFiles: readonly string[];
}

export interface CompactionNextContext {
  readonly summary: string;
  readonly keptEntries: readonly SerializedCompactionEntry[];
  readonly activeTaskGraph?: unknown;
  readonly memoryIndex?: string;
  readonly activeHooks?: readonly string[];
  readonly autoReloadedFiles: readonly string[];
}

export interface PreCompactionHookInput {
  readonly sessionId: string;
  readonly compactionId: string;
  readonly prompt: string;
  readonly tokensBefore: number;
  readonly compactedEntries: readonly SerializedCompactionEntry[];
  readonly keptEntries: readonly SerializedCompactionEntry[];
  readonly fileLists: FileLists;
  readonly previousSummary?: string;
}

export interface PreCompactionHookOutput {
  readonly promptOverride?: string;
  readonly sectionWeights?: Record<string, number>;
  readonly fullSummary?: {
    readonly text: string;
    readonly firstKeptEntryId: string;
    readonly fileLists: FileLists;
  };
}

export type PreCompactionHook = (
  input: PreCompactionHookInput,
) => Promise<PreCompactionHookOutput | undefined> | PreCompactionHookOutput | undefined;

export type CompactionMode = "normal" | "split-turn" | "branch";
export type CompactionPromptKind = "initial" | "update" | "branch";

export interface CompactionArtifact {
  readonly id: string;
  readonly sessionId: string;
  readonly mode: CompactionMode;
  readonly promptKind: CompactionPromptKind;
  readonly createdAt: string;
  readonly prompt: string;
  readonly previousCompactionId?: string;
  readonly previousSummary?: string;
  readonly branchId?: string;
  readonly mergeEntryId?: string;
  readonly tokensBefore: number;
  readonly initialTokensBefore: number;
  readonly tokensAfter: number;
  readonly firstKeptEntryId: string;
  readonly summary: string;
  readonly rawModelSummary?: string;
  readonly rawSplitSummaries?: {
    readonly history: string;
    readonly turnPrefix: string;
  };
  readonly fileLists: FileLists;
  readonly compactedEntryIds: readonly string[];
  readonly keptEntryIds: readonly string[];
  readonly compactedEntries: readonly SerializedCompactionEntry[];
  readonly keptEntries: readonly SerializedCompactionEntry[];
  readonly restoration: CompactionRestorationRecord;
  readonly hookOutput?: PreCompactionHookOutput;
}

export interface CompactionResult {
  readonly artifact: CompactionArtifact;
  readonly artifactRef: string;
  readonly nextContext: CompactionNextContext;
}

export interface CompactorOptions {
  readonly transcript: TranscriptPort;
  readonly model: ModelPort;
  readonly initialPrompt: string;
  readonly updatePrompt: string;
  readonly branchPrompt?: string;
  readonly reserveTokens?: number;
  readonly keepRecentTokens?: number;
  readonly toolResultTruncateChars?: number;
  readonly preCompactionHook?: PreCompactionHook;
  readonly now?: () => Date;
}

export interface RunCompactionOptions {
  readonly sessionId: string;
  readonly force?: boolean;
  readonly restoration?: CompactionRestorationInput;
}

export interface BranchSummaryOptions {
  readonly sessionId: string;
  readonly branchId: string;
  readonly mergeEntryId: string;
  readonly entries: readonly TranscriptEvent[];
}

interface NumberedEvent {
  readonly id: string;
  readonly event: TranscriptEvent;
  readonly index: number;
}

interface CutPlan {
  readonly mode: "normal" | "split-turn";
  readonly compacted: readonly NumberedEvent[];
  readonly kept: readonly NumberedEvent[];
  readonly split?: {
    readonly history: readonly NumberedEvent[];
    readonly turnPrefix: readonly NumberedEvent[];
  };
}

export class Compactor {
  readonly #transcript: TranscriptPort;
  readonly #model: ModelPort;
  readonly #initialPrompt: string;
  readonly #updatePrompt: string;
  readonly #branchPrompt: string;
  readonly #reserveTokens: number;
  readonly #keepRecentTokens: number;
  readonly #toolResultTruncateChars: number;
  readonly #preCompactionHook?: PreCompactionHook;
  readonly #now: () => Date;

  constructor(options: CompactorOptions) {
    this.#transcript = options.transcript;
    this.#model = options.model;
    this.#initialPrompt = options.initialPrompt;
    this.#updatePrompt = options.updatePrompt;
    this.#branchPrompt =
      options.branchPrompt ?? "Summarize the abandoned branch at this merge point.";
    this.#reserveTokens = options.reserveTokens ?? DEFAULT_RESERVE_TOKENS;
    this.#keepRecentTokens = options.keepRecentTokens ?? DEFAULT_KEEP_RECENT_TOKENS;
    this.#toolResultTruncateChars =
      options.toolResultTruncateChars ?? DEFAULT_TOOL_RESULT_TRUNCATE_CHARS;
    this.#preCompactionHook = options.preCompactionHook;
    this.#now = options.now ?? (() => new Date());
  }

  async maybeRun(options: RunCompactionOptions): Promise<CompactionResult | undefined> {
    const events = await this.#readContextEvents(options.sessionId);
    const serialized = await this.#serializeEvents(options.sessionId, events);
    const contextTokens = this.#countSerialized(serialized);
    if (
      !options.force &&
      !shouldCompact({
        contextTokens,
        contextWindow: this.#model.contextWindow(),
        reserveTokens: this.#reserveTokens,
      })
    ) {
      return undefined;
    }
    return await this.run(options);
  }

  async run(options: RunCompactionOptions): Promise<CompactionResult> {
    const events = await this.#readContextEvents(options.sessionId);
    const numbered = events.map((event, index) => ({ id: entryId(index), event, index }));
    const cutPlan = await this.#selectCut(options.sessionId, numbered);
    const previous = await this.#latestLinearCompaction(options.sessionId);
    const compactionId = await this.#nextLinearCompactionId(options.sessionId);
    const promptKind: CompactionPromptKind = previous ? "update" : "initial";
    let prompt = this.#buildPrompt(promptKind, previous?.summary);
    const compactedEntries = await this.#serializeNumberedEvents(
      options.sessionId,
      cutPlan.compacted,
    );
    const keptEntries = await this.#serializeNumberedEvents(options.sessionId, cutPlan.kept);
    const fileLists = await this.#collectFileLists(options.sessionId, cutPlan.compacted);
    const initialTokensBefore = this.#countPromptAndEntries(prompt, compactedEntries);
    let tokensBefore = initialTokensBefore;

    const hookOutput = await this.#preCompactionHook?.({
      sessionId: options.sessionId,
      compactionId,
      prompt,
      tokensBefore,
      compactedEntries,
      keptEntries,
      fileLists,
      previousSummary: previous?.summary,
    });

    if (hookOutput?.promptOverride) {
      prompt = hookOutput.promptOverride;
      tokensBefore = this.#countPromptAndEntries(prompt, compactedEntries);
    }

    let summary: string;
    let rawModelSummary: string | undefined;
    let rawSplitSummaries: { readonly history: string; readonly turnPrefix: string } | undefined;
    let firstKeptEntryId = keptEntries[0]?.id ?? entryId(events.length);
    let effectiveFileLists = fileLists;

    if (hookOutput?.fullSummary) {
      summary = hookOutput.fullSummary.text;
      firstKeptEntryId = hookOutput.fullSummary.firstKeptEntryId;
      effectiveFileLists = hookOutput.fullSummary.fileLists;
      tokensBefore = this.#model.count(
        `${summary}\n${keptEntries.map((entry) => entry.text).join("\n")}`,
      );
    } else if (cutPlan.mode === "split-turn" && cutPlan.split) {
      const historyEntries = await this.#serializeNumberedEvents(
        options.sessionId,
        cutPlan.split.history,
      );
      const turnPrefixEntries = await this.#serializeNumberedEvents(
        options.sessionId,
        cutPlan.split.turnPrefix,
      );
      const historySummary = await this.#summarize(
        prompt,
        historyEntries,
        options.sessionId,
        "compact_history",
      );
      const turnPrefixSummary = await this.#summarize(
        prompt,
        turnPrefixEntries,
        options.sessionId,
        "compact_turn_prefix",
      );
      rawSplitSummaries = { history: historySummary, turnPrefix: turnPrefixSummary };
      rawModelSummary = `History Summary:\n${historySummary}\n\nTurn Prefix Summary:\n${turnPrefixSummary}`;
      summary = renderSevenSectionSummary(rawModelSummary, effectiveFileLists);
    } else {
      rawModelSummary = await this.#summarize(
        prompt,
        compactedEntries,
        options.sessionId,
        "compact",
      );
      summary = renderSevenSectionSummary(rawModelSummary, effectiveFileLists);
    }

    summary = appendTaskGraphReference(summary, options.restoration?.activeTaskGraph);
    const tokensAfter = this.#model.count(
      [summary, ...keptEntries.map((entry) => entry.text)].join("\n"),
    );
    const artifact: CompactionArtifact = {
      id: compactionId,
      sessionId: options.sessionId,
      mode: cutPlan.mode,
      promptKind,
      createdAt: this.#now().toISOString(),
      prompt,
      previousCompactionId: previous?.id,
      previousSummary: previous?.summary,
      tokensBefore,
      initialTokensBefore,
      tokensAfter,
      firstKeptEntryId,
      summary,
      rawModelSummary,
      rawSplitSummaries,
      fileLists: effectiveFileLists,
      compactedEntryIds: compactedEntries.map((entry) => entry.id),
      keptEntryIds: keptEntries.map((entry) => entry.id),
      compactedEntries,
      keptEntries,
      restoration: restorationRecord(options.restoration),
      hookOutput,
    };

    const artifactRef = await this.#transcript.writeCompactionArtifact(
      options.sessionId,
      compactionId,
      artifact,
    );
    await this.#transcript.emit({
      kind: "compaction",
      sessionId: options.sessionId,
      compactionId,
    });

    return {
      artifact,
      artifactRef,
      nextContext: nextContextFromArtifact(artifact, options.restoration),
    };
  }

  async summarizeBranch(options: BranchSummaryOptions): Promise<CompactionResult> {
    const compactionId = `branch_${sanitizeCompactionPart(options.branchId)}`;
    const numbered = options.entries.map((event, index) => ({ id: entryId(index), event, index }));
    const serializedEntries = await this.#serializeNumberedEvents(options.sessionId, numbered);
    const fileLists = await this.#collectFileLists(options.sessionId, numbered);
    const rawModelSummary = await this.#summarize(
      this.#branchPrompt,
      serializedEntries,
      options.sessionId,
      "compact_branch",
    );
    const summary = renderSevenSectionSummary(rawModelSummary, fileLists);
    const tokensBefore = this.#countPromptAndEntries(this.#branchPrompt, serializedEntries);
    const tokensAfter = this.#model.count(summary);
    const artifact: CompactionArtifact = {
      id: compactionId,
      sessionId: options.sessionId,
      mode: "branch",
      promptKind: "branch",
      createdAt: this.#now().toISOString(),
      prompt: this.#branchPrompt,
      branchId: options.branchId,
      mergeEntryId: options.mergeEntryId,
      tokensBefore,
      initialTokensBefore: tokensBefore,
      tokensAfter,
      firstKeptEntryId: options.mergeEntryId,
      summary,
      rawModelSummary,
      fileLists,
      compactedEntryIds: serializedEntries.map((entry) => entry.id),
      keptEntryIds: [],
      compactedEntries: serializedEntries,
      keptEntries: [],
      restoration: restorationRecord(),
    };
    const artifactRef = await this.#transcript.writeCompactionArtifact(
      options.sessionId,
      compactionId,
      artifact,
    );
    await this.#transcript.emit({
      kind: "compaction",
      sessionId: options.sessionId,
      compactionId,
    });

    return { artifact, artifactRef, nextContext: nextContextFromArtifact(artifact) };
  }

  async #readContextEvents(sessionId: string): Promise<TranscriptEvent[]> {
    const events: TranscriptEvent[] = [];
    for await (const event of this.#transcript.read(sessionId)) {
      if (
        event.kind !== "session_start" &&
        event.kind !== "session_end" &&
        event.kind !== "compaction"
      ) {
        events.push(event);
      }
    }
    return events;
  }

  async #selectCut(sessionId: string, events: readonly NumberedEvent[]): Promise<CutPlan> {
    if (events.length === 0) {
      return { mode: "normal", compacted: [], kept: [] };
    }

    const turns = groupTurns(events);
    const newestTurn = turns.at(-1) ?? [];
    const newestTurnTokens = this.#countSerialized(
      await this.#serializeNumberedEvents(sessionId, newestTurn),
    );

    if (newestTurn.length > 1 && newestTurnTokens > this.#keepRecentTokens) {
      return await this.#selectSplitTurnCut(sessionId, turns, newestTurn);
    }

    let accumulated = 0;
    let firstKeptTurnIndex = turns.length - 1;
    for (let index = turns.length - 1; index >= 0; index -= 1) {
      const turnTokens = this.#countSerialized(
        await this.#serializeNumberedEvents(sessionId, turns[index] ?? []),
      );
      accumulated += turnTokens;
      firstKeptTurnIndex = index;
      if (accumulated >= this.#keepRecentTokens) {
        break;
      }
    }

    let compacted: readonly NumberedEvent[] = turns.slice(0, firstKeptTurnIndex).flat();
    let kept: readonly NumberedEvent[] = turns.slice(firstKeptTurnIndex).flat();
    if (compacted.length === 0 && turns.length > 1) {
      compacted = turns.slice(0, -1).flat();
      kept = turns.at(-1) ?? [];
    }

    return { mode: "normal", compacted, kept };
  }

  async #selectSplitTurnCut(
    sessionId: string,
    turns: readonly (readonly NumberedEvent[])[],
    newestTurn: readonly NumberedEvent[],
  ): Promise<CutPlan> {
    const segments = segmentTurn(newestTurn);
    let accumulated = 0;
    let firstKeptSegmentIndex = segments.length - 1;
    for (let index = segments.length - 1; index >= 0; index -= 1) {
      const segmentTokens = this.#countSerialized(
        await this.#serializeNumberedEvents(sessionId, segments[index] ?? []),
      );
      accumulated += segmentTokens;
      firstKeptSegmentIndex = index;
      if (accumulated >= this.#keepRecentTokens) {
        break;
      }
    }
    if (firstKeptSegmentIndex === 0 && segments.length > 1) {
      firstKeptSegmentIndex = segments.length - 1;
    }

    const history = turns.slice(0, -1).flat();
    const turnPrefix = segments.slice(0, firstKeptSegmentIndex).flat();
    const kept = segments.slice(firstKeptSegmentIndex).flat();
    return {
      mode: "split-turn",
      compacted: [...history, ...turnPrefix],
      kept,
      split: { history, turnPrefix },
    };
  }

  async #serializeEvents(
    sessionId: string,
    events: readonly TranscriptEvent[],
  ): Promise<SerializedCompactionEntry[]> {
    return await this.#serializeNumberedEvents(
      sessionId,
      events.map((event, index) => ({ id: entryId(index), event, index })),
    );
  }

  async #serializeNumberedEvents(
    sessionId: string,
    events: readonly NumberedEvent[],
  ): Promise<SerializedCompactionEntry[]> {
    const serialized: SerializedCompactionEntry[] = [];
    for (const item of events) {
      serialized.push({
        id: item.id,
        kind: item.event.kind,
        text: await this.#serializeEvent(sessionId, item),
      });
    }
    return serialized;
  }

  async #serializeEvent(sessionId: string, item: NumberedEvent): Promise<string> {
    const event = item.event;
    const base = { id: item.id, kind: event.kind, ts: event.ts };
    if (event.kind === "tool_call") {
      return JSON.stringify({
        ...base,
        toolName: event.toolName,
        toolCallId: event.toolCallId,
        input: await this.#readRefOrMarker(sessionId, event.inputRef),
      });
    }
    if (event.kind === "tool_result") {
      const output = await this.#readRefOrMarker(sessionId, event.outputRef);
      return JSON.stringify({
        ...base,
        toolName: event.toolName,
        toolCallId: event.toolCallId,
        success: event.success,
        output: truncateForSummary(output, this.#toolResultTruncateChars),
      });
    }
    return JSON.stringify({ ...base, event });
  }

  async #readRefOrMarker(sessionId: string, ref: string): Promise<unknown> {
    try {
      return await this.#transcript.readJsonRef(sessionId, ref);
    } catch (error) {
      return { missingRef: ref, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async #collectFileLists(sessionId: string, events: readonly NumberedEvent[]): Promise<FileLists> {
    const read: string[] = [];
    const modified: string[] = [];
    for (const item of events) {
      const event = item.event;
      if (event.kind !== "tool_call") {
        continue;
      }
      const input = await this.#readRefOrMarker(sessionId, event.inputRef);
      const pathValue = isRecord(input) && typeof input.path === "string" ? input.path : undefined;
      if (!pathValue) {
        continue;
      }
      if (event.toolName === "read_file") {
        pushUnique(read, pathValue);
      } else if (event.toolName === "write_file") {
        pushUnique(modified, pathValue);
      }
    }
    return { read, modified };
  }

  #buildPrompt(promptKind: "initial" | "update", previousSummary: string | undefined): string {
    if (promptKind === "initial") {
      return this.#initialPrompt;
    }
    return `${this.#updatePrompt}\n\n<previous-summary>\n${previousSummary ?? ""}\n</previous-summary>`;
  }

  async #summarize(
    prompt: string,
    entries: readonly SerializedCompactionEntry[],
    sessionId: string,
    purpose: string,
  ): Promise<string> {
    const messages: Message[] = [
      {
        role: "user",
        content: entries.map((entry) => `## ${entry.id} ${entry.kind}\n${entry.text}`).join("\n\n"),
      },
    ];
    let text = "";
    for await (const chunk of this.#model.complete({
      messages,
      systemPrompt: prompt,
      trace: { sessionId, purpose },
    })) {
      if (chunk.type === "text") {
        text += chunk.delta;
      } else if (chunk.type === "stop") {
        break;
      }
    }
    return text.trim() || "(model produced no summary)";
  }

  #countSerialized(entries: readonly SerializedCompactionEntry[]): number {
    return this.#model.count(entries.map((entry) => entry.text).join("\n"));
  }

  #countPromptAndEntries(prompt: string, entries: readonly SerializedCompactionEntry[]): number {
    return this.#model.count(`${prompt}\n${entries.map((entry) => entry.text).join("\n")}`);
  }

  async #latestLinearCompaction(
    sessionId: string,
  ): Promise<{ readonly id: string; readonly summary: string } | undefined> {
    const ids = (await this.#transcript.listCompactionArtifacts(sessionId)).filter(
      isLinearCompactionId,
    );
    const latest = ids.at(-1);
    if (!latest) {
      return undefined;
    }
    const artifact = await this.#transcript.readCompactionArtifact(sessionId, latest);
    if (isRecord(artifact) && typeof artifact.summary === "string") {
      return { id: latest, summary: artifact.summary };
    }
    return undefined;
  }

  async #nextLinearCompactionId(sessionId: string): Promise<string> {
    const ids = (await this.#transcript.listCompactionArtifacts(sessionId)).filter(
      isLinearCompactionId,
    );
    const max = ids.reduce((current, id) => Math.max(current, Number(id.slice(1))), 0);
    return `c${String(max + 1).padStart(2, "0")}`;
  }
}

export function renderSevenSectionSummary(rawSummary: string, fileLists: FileLists): string {
  return [
    "# Goal",
    fallbackLine(rawSummary),
    "",
    "# Constraints & Preferences",
    "- Preserve user-stated constraints and safety requirements from the compacted history.",
    "",
    "# Progress",
    "## Done",
    "- See Critical Context for compacted details.",
    "## In Progress",
    "- Continue from the kept tail after this compaction.",
    "## Blocked",
    "- None captured by the harness.",
    "",
    "# Key Decisions",
    "- See Critical Context for decision details retained from the model summary.",
    "",
    "# Next Steps",
    "- Re-read files from <read-files> only if needed; do not assume file contents were reloaded.",
    "",
    "# Critical Context",
    rawSummary.trim() || "(empty summary)",
    "",
    renderFileBlocks(fileLists),
  ].join("\n");
}

function renderFileBlocks(fileLists: FileLists): string {
  return [
    "<read-files>",
    ...fileLists.read.map((file) => `- ${file}`),
    "</read-files>",
    "<modified-files>",
    ...fileLists.modified.map((file) => `- ${file}`),
    "</modified-files>",
  ].join("\n");
}

function fallbackLine(rawSummary: string): string {
  const firstLine = rawSummary
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  return firstLine ? firstLine : "Compacted prior session context.";
}

function appendTaskGraphReference(summary: string, activeTaskGraph: unknown): string {
  if (!isRecord(activeTaskGraph) || !Array.isArray(activeTaskGraph.tasks)) {
    return summary;
  }
  const pending = activeTaskGraph.tasks
    .filter((task): task is Record<string, unknown> => isRecord(task) && task.status !== "done")
    .map(
      (task) => `- ${String(task.id)} [${String(task.status)}]: ${String(task.description ?? "")}`,
    );
  if (pending.length === 0) {
    return summary;
  }
  return `${summary}\n\n# Pending Tasks\n${pending.join("\n")}`;
}

function nextContextFromArtifact(
  artifact: CompactionArtifact,
  restoration: CompactionRestorationInput = {},
): CompactionNextContext {
  return {
    summary: artifact.summary,
    keptEntries: artifact.keptEntries,
    activeTaskGraph: restoration.activeTaskGraph,
    memoryIndex: restoration.memoryIndex,
    activeHooks: restoration.activeHooks,
    autoReloadedFiles: [],
  };
}

function restorationRecord(
  restoration: CompactionRestorationInput = {},
): CompactionRestorationRecord {
  return {
    taskGraphRestored: restoration.activeTaskGraph !== undefined,
    memoryIndexRestored: restoration.memoryIndex !== undefined,
    hooksRestored: restoration.activeHooks !== undefined,
    autoReloadedFiles: [],
  };
}

function groupTurns(events: readonly NumberedEvent[]): Array<readonly NumberedEvent[]> {
  const turns: NumberedEvent[][] = [];
  let current: NumberedEvent[] = [];
  for (const event of events) {
    if (event.event.kind === "user_message" && current.length > 0) {
      turns.push(current);
      current = [];
    }
    current.push(event);
  }
  if (current.length > 0) {
    turns.push(current);
  }
  return turns;
}

function segmentTurn(events: readonly NumberedEvent[]): Array<readonly NumberedEvent[]> {
  const segments: NumberedEvent[][] = [];
  for (let index = 0; index < events.length; index += 1) {
    const current = events[index];
    const next = events[index + 1];
    if (
      current?.event.kind === "tool_call" &&
      next?.event.kind === "tool_result" &&
      current.event.toolCallId === next.event.toolCallId
    ) {
      segments.push([current, next]);
      index += 1;
    } else if (current) {
      segments.push([current]);
    }
  }
  return segments;
}

function truncateForSummary(value: unknown, limit: number): unknown {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  if (text.length <= limit) {
    return value;
  }
  return `${text.slice(0, limit)}… <truncated ${text.length - limit} chars>`;
}

function pushUnique(values: string[], value: string): void {
  if (!values.includes(value)) {
    values.push(value);
  }
}

function entryId(index: number): string {
  return `e${String(index + 1).padStart(4, "0")}`;
}

function sanitizeCompactionPart(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, "_");
}

function isLinearCompactionId(value: string): boolean {
  return /^c\d+$/u.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
