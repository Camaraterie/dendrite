import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { createSessionId, FileTranscript, type TranscriptEvent } from "../src/core/transcript.js";

async function collect(iterable: AsyncIterable<TranscriptEvent>): Promise<TranscriptEvent[]> {
  const events: TranscriptEvent[] = [];
  for await (const event of iterable) {
    events.push(event);
  }
  return events;
}

async function makeTranscript(
  projectName = "_adhoc",
): Promise<{ transcript: FileTranscript; home: string }> {
  const home = await mkdtemp(path.join(tmpdir(), "dendrite-transcript-"));
  return {
    transcript: new FileTranscript({ dendriteHome: home, projectName, clock: () => 123 }),
    home,
  };
}

describe("FileTranscript", () => {
  it("emits and reads all event kinds in order", async () => {
    const { transcript } = await makeTranscript("dendrite");
    const sessionId = "2026-04-27T09-22-01_01HXY1ZQ8K7P3T";

    await transcript.emit({ kind: "session_start", sessionId, meta: { cwd: "/repo" } });
    await transcript.emit({ kind: "user_message", sessionId, text: "hello" });
    await transcript.emit({
      kind: "assistant_message",
      sessionId,
      content: [{ type: "text", text: "hi" }],
    });
    await transcript.emit({
      kind: "tool_call",
      sessionId,
      toolName: "read_file",
      toolCallId: "t1",
      input: { path: "a" },
    });
    await transcript.emit({
      kind: "tool_result",
      sessionId,
      toolName: "read_file",
      toolCallId: "t1",
      output: "content",
      success: true,
    });
    await transcript.emit({
      kind: "hook_fired",
      sessionId,
      event: "SessionStart",
      handler: "noop",
      durationMs: 1,
      result: { ok: true },
    });
    await transcript.emit({
      kind: "subagent_spawn",
      sessionId,
      subagentId: "a1",
      manifestRef: "agents/a1/manifest.json",
    });
    await transcript.emit({
      kind: "subagent_complete",
      sessionId,
      subagentId: "a1",
      resultRef: "agents/a1/result.json",
    });
    await transcript.emit({ kind: "compaction", sessionId, compactionId: "c01" });
    await transcript.emit({ kind: "session_end", sessionId, reason: "eof" });

    const events = await collect(transcript.read(sessionId));

    expect(events.map((event) => event.kind)).toEqual([
      "session_start",
      "user_message",
      "assistant_message",
      "tool_call",
      "tool_result",
      "hook_fired",
      "subagent_spawn",
      "subagent_complete",
      "compaction",
      "session_end",
    ]);
    expect(events.every((event) => event.ts === 123)).toBe(true);
  });

  it("spills tool inputs and outputs to files and stores refs in JSONL", async () => {
    const { transcript } = await makeTranscript();
    const sessionId = "s1";

    await transcript.emit({
      kind: "tool_call",
      sessionId,
      toolName: "write_file",
      toolCallId: "call-1",
      input: { path: "a.txt", content: "large" },
    });
    await transcript.emit({
      kind: "tool_result",
      sessionId,
      toolName: "write_file",
      toolCallId: "call-1",
      output: { bytesWritten: 5 },
      success: true,
    });

    const sessionPath = transcript.resolveSessionPath(sessionId);
    const jsonl = await readFile(path.join(sessionPath, "transcript.jsonl"), "utf8");
    expect(jsonl).toContain("inputRef");
    expect(jsonl).toContain("outputRef");
    expect(jsonl).not.toContain("large");
    expect(jsonl).not.toContain("bytesWritten");

    const events = await collect(transcript.read(sessionId));
    const toolCall = events[0]!;
    const toolResult = events[1]!;
    expect(toolCall.kind).toBe("tool_call");
    expect(toolResult.kind).toBe("tool_result");
    if (toolCall.kind !== "tool_call" || toolResult.kind !== "tool_result") {
      throw new Error("expected tool events");
    }

    await expect(readFile(path.join(sessionPath, toolCall.inputRef), "utf8")).resolves.toContain(
      "large",
    );
    await expect(readFile(path.join(sessionPath, toolResult.outputRef), "utf8")).resolves.toContain(
      "bytesWritten",
    );
  });

  it("tails events appended after a zero-based index", async () => {
    const { transcript } = await makeTranscript();
    const sessionId = "s1";

    await transcript.emit({ kind: "user_message", sessionId, text: "first" });
    await transcript.emit({ kind: "user_message", sessionId, text: "second" });
    await transcript.emit({ kind: "user_message", sessionId, text: "third" });

    const tail = await collect(transcript.tail(sessionId, 1));

    expect(tail.map((event) => (event.kind === "user_message" ? event.text : ""))).toEqual([
      "second",
      "third",
    ]);
  });

  it("resolves unregistered projects to _adhoc sessions", async () => {
    const { transcript, home } = await makeTranscript();

    expect(transcript.resolveSessionPath("s1")).toBe(
      path.join(home, "projects", "_adhoc", "sessions", "s1"),
    );
  });

  it("keeps concurrent sessions isolated", async () => {
    const { transcript } = await makeTranscript("dendrite");

    await Promise.all([
      transcript.emit({ kind: "user_message", sessionId: "s1", text: "one" }),
      transcript.emit({ kind: "user_message", sessionId: "s2", text: "two" }),
    ]);

    await expect(collect(transcript.read("s1"))).resolves.toMatchObject([{ text: "one" }]);
    await expect(collect(transcript.read("s2"))).resolves.toMatchObject([{ text: "two" }]);
  });

  it("creates session ids that sort chronologically with plain string sort", () => {
    const older = createSessionId(new Date("2026-04-27T09:22:01.000Z"));
    const newer = createSessionId(new Date("2026-04-27T09:22:02.000Z"));

    expect([newer, older].sort()).toEqual([older, newer]);
    expect(older).toMatch(/^2026-04-27T09-22-01_[0-9A-HJKMNP-TV-Z]{26}$/);
  });
});
