import { access, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  Compactor,
  renderSevenSectionSummary,
  shouldCompact,
  type CompactionArtifact,
} from "../src/core/compact.js";
import { MockModelPort } from "../src/core/model.js";
import { FileTranscript, type TranscriptEvent } from "../src/core/transcript.js";

async function tempDir(prefix: string): Promise<string> {
  return await mkdtemp(path.join(tmpdir(), prefix));
}

async function makeTranscript(): Promise<{ transcript: FileTranscript; home: string }> {
  const home = await tempDir("dendrite-compact-");
  return {
    transcript: new FileTranscript({ dendriteHome: home, projectName: "proj", clock: () => 123 }),
    home,
  };
}

function makeCompactor(
  transcript: FileTranscript,
  model: MockModelPort,
  overrides: Partial<ConstructorParameters<typeof Compactor>[0]> = {},
): Compactor {
  return new Compactor({
    transcript,
    model,
    initialPrompt: "INITIAL COMPACTION PROMPT",
    updatePrompt: "UPDATE COMPACTION PROMPT",
    branchPrompt: "BRANCH COMPACTION PROMPT",
    reserveTokens: 10,
    keepRecentTokens: 20,
    toolResultTruncateChars: 2_000,
    now: () => new Date("2026-04-27T12:00:00.000Z"),
    ...overrides,
  });
}

async function seedTwoTurns(transcript: FileTranscript, sessionId: string): Promise<void> {
  await transcript.emit({ kind: "user_message", sessionId, text: "old turn" });
  await transcript.emit({
    kind: "tool_call",
    sessionId,
    toolName: "read_file",
    toolCallId: "t1",
    input: { path: "src/old.ts" },
  });
  await transcript.emit({
    kind: "tool_result",
    sessionId,
    toolName: "read_file",
    toolCallId: "t1",
    output: "old file content",
    success: true,
  });
  await transcript.emit({ kind: "user_message", sessionId, text: "new turn to keep" });
}

async function readArtifact(
  transcript: FileTranscript,
  sessionId: string,
  id: string,
): Promise<CompactionArtifact> {
  return (await transcript.readCompactionArtifact(sessionId, id)) as CompactionArtifact;
}

describe("shouldCompact", () => {
  it("uses pure token math with reserve tokens", () => {
    expect(shouldCompact({ contextTokens: 81, contextWindow: 100, reserveTokens: 20 })).toBe(true);
    expect(shouldCompact({ contextTokens: 80, contextWindow: 100, reserveTokens: 20 })).toBe(false);
  });
});

describe("Compactor", () => {
  it("maybeRun only triggers when context exceeds the model threshold", async () => {
    const { transcript } = await makeTranscript();
    const sessionId = "s1";
    await transcript.emit({ kind: "user_message", sessionId, text: "small" });
    const model = new MockModelPort([], { contextWindow: 1_000 });
    const compactor = makeCompactor(transcript, model, {
      reserveTokens: 100,
      keepRecentTokens: 10,
    });

    await expect(compactor.maybeRun({ sessionId })).resolves.toBeUndefined();
  });

  it("writes c01.json and cuts only at turn boundaries, keeping tool calls with results", async () => {
    const { transcript } = await makeTranscript();
    const sessionId = "s1";
    await seedTwoTurns(transcript, sessionId);
    const model = new MockModelPort(
      [[{ type: "text", delta: "old work summarized" }, { type: "stop" }]],
      {
        contextWindow: 30,
      },
    );
    const compactor = makeCompactor(transcript, model, { reserveTokens: 5, keepRecentTokens: 5 });

    const result = await compactor.maybeRun({ sessionId });

    expect(result?.artifact.id).toBe("c01");
    expect(result?.artifact.compactedEntryIds).toEqual(["e0001", "e0002", "e0003"]);
    expect(result?.artifact.keptEntryIds).toEqual(["e0004"]);
    expect(result?.artifact.compactedEntries.map((entry) => entry.kind)).toEqual([
      "user_message",
      "tool_call",
      "tool_result",
    ]);
    await expect(
      access(path.join(transcript.resolveSessionPath(sessionId), "compactions", "c01.json")),
    ).resolves.toBeUndefined();
    const persisted = await readArtifact(transcript, sessionId, "c01");
    expect(persisted.summary).toContain("old work summarized");
  });

  it("produces the 7-section schema with harness-populated file blocks", async () => {
    const { transcript } = await makeTranscript();
    const sessionId = "s1";
    await transcript.emit({ kind: "user_message", sessionId, text: "old turn" });
    await transcript.emit({
      kind: "tool_call",
      sessionId,
      toolName: "read_file",
      toolCallId: "r1",
      input: { path: "src/read.ts" },
    });
    await transcript.emit({
      kind: "tool_result",
      sessionId,
      toolName: "read_file",
      toolCallId: "r1",
      output: "read output",
      success: true,
    });
    await transcript.emit({
      kind: "tool_call",
      sessionId,
      toolName: "write_file",
      toolCallId: "w1",
      input: { path: "src/write.ts", content: "next" },
    });
    await transcript.emit({
      kind: "tool_result",
      sessionId,
      toolName: "write_file",
      toolCallId: "w1",
      output: { ok: true },
      success: true,
    });
    await transcript.emit({ kind: "user_message", sessionId, text: "tail" });
    const model = new MockModelPort(
      [[{ type: "text", delta: "model-selected context" }, { type: "stop" }]],
      {
        contextWindow: 30,
      },
    );

    const result = await makeCompactor(transcript, model, {
      reserveTokens: 5,
      keepRecentTokens: 5,
    }).maybeRun({
      sessionId,
    });
    const summary = result!.artifact.summary;

    for (const heading of [
      "# Goal",
      "# Constraints & Preferences",
      "# Progress",
      "# Key Decisions",
      "# Next Steps",
      "# Critical Context",
      "<read-files>",
      "<modified-files>",
    ]) {
      expect(summary).toContain(heading);
    }
    expect(summary).toContain("- src/read.ts");
    expect(summary).toContain("- src/write.ts");
  });

  it("uses INITIAL for the first compaction and UPDATE with previous-summary tags for the second", async () => {
    const { transcript } = await makeTranscript();
    const sessionId = "s1";
    await seedTwoTurns(transcript, sessionId);
    const model = new MockModelPort(
      [
        [{ type: "text", delta: "first summary" }, { type: "stop" }],
        [{ type: "text", delta: "second summary" }, { type: "stop" }],
      ],
      { contextWindow: 30 },
    );
    const compactor = makeCompactor(transcript, model, { reserveTokens: 5, keepRecentTokens: 5 });

    await compactor.maybeRun({ sessionId });
    await compactor.maybeRun({ sessionId, force: true });

    expect(model.requests[0]?.systemPrompt).toBe("INITIAL COMPACTION PROMPT");
    expect(model.requests[1]?.systemPrompt).toContain("UPDATE COMPACTION PROMPT");
    expect(model.requests[1]?.systemPrompt).toContain("<previous-summary>");
    expect(model.requests[1]?.systemPrompt).toContain("first summary");
    expect(await transcript.listCompactionArtifacts(sessionId)).toContain("c02");
  });

  it("handles split-turn compaction with separate history and turn-prefix summaries", async () => {
    const { transcript } = await makeTranscript();
    const sessionId = "s1";
    await transcript.emit({ kind: "user_message", sessionId, text: "huge turn start" });
    await transcript.emit({
      kind: "assistant_message",
      sessionId,
      content: [{ type: "text", text: "large assistant prefix ".repeat(20) }],
    });
    await transcript.emit({
      kind: "tool_call",
      sessionId,
      toolName: "read_file",
      toolCallId: "pair",
      input: { path: "src/pair.ts" },
    });
    await transcript.emit({
      kind: "tool_result",
      sessionId,
      toolName: "read_file",
      toolCallId: "pair",
      output: "paired output",
      success: true,
    });
    await transcript.emit({
      kind: "assistant_message",
      sessionId,
      content: [{ type: "text", text: "kept suffix" }],
    });
    const model = new MockModelPort(
      [
        [{ type: "text", delta: "history summary" }, { type: "stop" }],
        [{ type: "text", delta: "turn prefix summary" }, { type: "stop" }],
      ],
      { contextWindow: 30 },
    );

    const result = await makeCompactor(transcript, model, {
      reserveTokens: 5,
      keepRecentTokens: 5,
    }).maybeRun({
      sessionId,
    });

    expect(result?.artifact.mode).toBe("split-turn");
    expect(result?.artifact.rawSplitSummaries).toEqual({
      history: "history summary",
      turnPrefix: "turn prefix summary",
    });
    const pairLocations = ["e0003", "e0004"].map((id) =>
      result!.artifact.compactedEntryIds.includes(id)
        ? "compacted"
        : result!.artifact.keptEntryIds.includes(id)
          ? "kept"
          : "missing",
    );
    expect(pairLocations[0]).toBe(pairLocations[1]);
  });

  it("creates branch summaries at merge points", async () => {
    const { transcript } = await makeTranscript();
    const sessionId = "s1";
    await seedTwoTurns(transcript, sessionId);
    const events: TranscriptEvent[] = [];
    for await (const event of transcript.read(sessionId)) {
      events.push(event);
    }
    const model = new MockModelPort([
      [{ type: "text", delta: "abandoned branch" }, { type: "stop" }],
    ]);

    const result = await makeCompactor(transcript, model).summarizeBranch({
      sessionId,
      branchId: "b01",
      mergeEntryId: "e9999",
      entries: events,
    });

    expect(result.artifact.id).toBe("branch_b01");
    expect(result.artifact.mode).toBe("branch");
    expect(result.artifact.mergeEntryId).toBe("e9999");
    await expect(
      access(path.join(transcript.resolveSessionPath(sessionId), "compactions", "branch_b01.json")),
    ).resolves.toBeUndefined();
  });

  it("truncates large tool results during serialization", async () => {
    const { transcript } = await makeTranscript();
    const sessionId = "s1";
    await transcript.emit({ kind: "user_message", sessionId, text: "old" });
    await transcript.emit({
      kind: "tool_call",
      sessionId,
      toolName: "run_command",
      toolCallId: "cmd",
      input: { command: "yes" },
    });
    await transcript.emit({
      kind: "tool_result",
      sessionId,
      toolName: "run_command",
      toolCallId: "cmd",
      output: "x".repeat(80),
      success: true,
    });
    await transcript.emit({ kind: "user_message", sessionId, text: "tail" });
    const model = new MockModelPort([[{ type: "text", delta: "summary" }, { type: "stop" }]], {
      contextWindow: 30,
    });

    const result = await makeCompactor(transcript, model, {
      reserveTokens: 5,
      keepRecentTokens: 5,
      toolResultTruncateChars: 10,
    }).maybeRun({ sessionId });

    const toolResultText = result!.artifact.compactedEntries.find(
      (entry) => entry.kind === "tool_result",
    )?.text;
    expect(toolResultText).toContain("<truncated 70 chars>");
    expect(toolResultText).not.toContain("x".repeat(80));
  });

  it("lets PreCompaction override prompts and recalculates tokensBefore", async () => {
    const { transcript } = await makeTranscript();
    const sessionId = "s1";
    await seedTwoTurns(transcript, sessionId);
    const model = new MockModelPort([[{ type: "text", delta: "hooked" }, { type: "stop" }]], {
      contextWindow: 30,
    });

    const result = await makeCompactor(transcript, model, {
      reserveTokens: 5,
      keepRecentTokens: 5,
      preCompactionHook: () => ({ promptOverride: "HOOK OVERRIDE PROMPT WITH MANY EXTRA TOKENS" }),
    }).maybeRun({ sessionId });

    expect(model.requests[0]?.systemPrompt).toBe("HOOK OVERRIDE PROMPT WITH MANY EXTRA TOKENS");
    expect(result!.artifact.tokensBefore).not.toBe(result!.artifact.initialTokensBefore);
  });

  it("lets PreCompaction return a full custom summary without calling the model", async () => {
    const { transcript } = await makeTranscript();
    const sessionId = "s1";
    await seedTwoTurns(transcript, sessionId);
    const model = new MockModelPort([], { contextWindow: 30 });

    const result = await makeCompactor(transcript, model, {
      reserveTokens: 5,
      keepRecentTokens: 5,
      preCompactionHook: () => ({
        fullSummary: {
          text: "CUSTOM FULL SUMMARY",
          firstKeptEntryId: "hook-kept",
          fileLists: { read: ["hook-read.ts"], modified: ["hook-write.ts"] },
        },
      }),
    }).maybeRun({ sessionId });

    expect(result!.artifact.summary).toBe("CUSTOM FULL SUMMARY");
    expect(result!.artifact.firstKeptEntryId).toBe("hook-kept");
    expect(result!.artifact.fileLists).toEqual({
      read: ["hook-read.ts"],
      modified: ["hook-write.ts"],
    });
    expect(model.requests).toHaveLength(0);
  });

  it("restores task graph, MEMORY.md, and hooks without auto-reloading files", async () => {
    const { transcript } = await makeTranscript();
    const sessionId = "s1";
    await seedTwoTurns(transcript, sessionId);
    const model = new MockModelPort([[{ type: "text", delta: "restored" }, { type: "stop" }]], {
      contextWindow: 30,
    });

    const result = await makeCompactor(transcript, model, {
      reserveTokens: 5,
      keepRecentTokens: 5,
    }).maybeRun({
      sessionId,
      restoration: {
        activeTaskGraph: { tasks: [{ id: "t1" }] },
        memoryIndex: "# MEMORY.md\n- fact",
        activeHooks: ["PreCompaction"],
      },
    });

    expect(result!.artifact.restoration).toEqual({
      taskGraphRestored: true,
      memoryIndexRestored: true,
      hooksRestored: true,
      autoReloadedFiles: [],
    });
    expect(result!.nextContext.activeTaskGraph).toEqual({ tasks: [{ id: "t1" }] });
    expect(result!.nextContext.memoryIndex).toContain("MEMORY.md");
    expect(result!.nextContext.activeHooks).toEqual(["PreCompaction"]);
    expect(result!.nextContext.autoReloadedFiles).toEqual([]);
  });
});

describe("renderSevenSectionSummary", () => {
  it("can render file blocks without a model", () => {
    expect(renderSevenSectionSummary("facts", { read: ["a.ts"], modified: ["b.ts"] })).toContain(
      "- a.ts",
    );
  });
});

async function _readText(filePath: string): Promise<string> {
  return await readFile(filePath, "utf8");
}
