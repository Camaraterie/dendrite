import { access, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { DEFAULT_CONFIG } from "../src/core/config.js";
import { AgentLoop } from "../src/core/loop.js";
import { MockModelPort } from "../src/core/model.js";
import { FileTranscript, type TranscriptEvent } from "../src/core/transcript.js";
import { ToolRegistry, createToolUseContext } from "../src/tool.js";

async function tempDir(): Promise<string> {
  return await mkdtemp(path.join(tmpdir(), "dendrite-loop-"));
}

async function collect(iterable: AsyncIterable<TranscriptEvent>): Promise<TranscriptEvent[]> {
  const events: TranscriptEvent[] = [];
  for await (const event of iterable) {
    events.push(event);
  }
  return events;
}

function makeEchoRegistry(): ToolRegistry {
  const registry = new ToolRegistry();
  registry.register(
    {
      name: "echo_tool",
      inputSchema: { type: "object" },
      readOnly: true,
      formatDescription: () => "Echo input",
    },
    { call: async (input) => ({ echoed: input }) },
  );
  return registry;
}

describe("AgentLoop", () => {
  it("brackets a session and records user and assistant messages", async () => {
    const home = await tempDir();
    const transcript = new FileTranscript({ dendriteHome: home, clock: () => 123 });
    const model = new MockModelPort([
      [
        { type: "text", delta: "hello" },
        { type: "stop", reason: "end_turn" },
      ],
    ]);
    let streamed = "";
    const loop = new AgentLoop({
      sessionId: "s1",
      model,
      tools: new ToolRegistry(),
      transcript,
      config: DEFAULT_CONFIG,
      output: { write: (text) => (streamed += text) },
    });

    await loop.runSession(["hi"]);

    const events = await collect(transcript.read("s1"));
    expect(events.map((event) => event.kind)).toEqual([
      "session_start",
      "user_message",
      "assistant_message",
      "session_end",
    ]);
    expect(streamed).toBe("hello");
    expect(events[0]).toMatchObject({ kind: "session_start" });
    expect(events.at(-1)).toMatchObject({ kind: "session_end", reason: "eof" });
  });

  it("dispatches tool_use chunks and records tool_call then tool_result", async () => {
    const home = await tempDir();
    const transcript = new FileTranscript({ dendriteHome: home, clock: () => 123 });
    const model = new MockModelPort([
      [
        { type: "tool_use", toolUse: { id: "call-1", name: "echo_tool", input: { value: 42 } } },
        { type: "stop", reason: "end_turn" },
      ],
    ]);
    const loop = new AgentLoop({
      sessionId: "s1",
      model,
      tools: makeEchoRegistry(),
      transcript,
      config: DEFAULT_CONFIG,
    });

    await loop.runSession(["use a tool"]);

    const events = await collect(transcript.read("s1"));
    expect(events.map((event) => event.kind)).toEqual([
      "session_start",
      "user_message",
      "tool_call",
      "tool_result",
      "session_end",
    ]);
    expect(events[2]).toMatchObject({
      kind: "tool_call",
      toolName: "echo_tool",
      toolCallId: "call-1",
    });
    expect(events[3]).toMatchObject({
      kind: "tool_result",
      toolName: "echo_tool",
      toolCallId: "call-1",
      success: true,
    });

    const toolResult = events[3]!;
    if (toolResult.kind !== "tool_result") {
      throw new Error("expected tool result");
    }
    await expect(
      readFile(path.join(transcript.resolveSessionPath("s1"), toolResult.outputRef), "utf8"),
    ).resolves.toContain("echoed");
  });

  it("stops consuming a completion when a stop chunk arrives", async () => {
    const home = await tempDir();
    const transcript = new FileTranscript({ dendriteHome: home });
    const model = new MockModelPort([
      [
        { type: "stop", reason: "end_turn" },
        { type: "text", delta: "too late" },
      ],
    ]);
    let streamed = "";
    const loop = new AgentLoop({
      sessionId: "s1",
      model,
      tools: new ToolRegistry(),
      transcript,
      config: DEFAULT_CONFIG,
      output: { write: (text) => (streamed += text) },
    });

    await expect(loop.runTurn("stop now")).resolves.toEqual({ assistantText: "", stopped: true });
    expect(streamed).toBe("");
  });

  it("populates the _adhoc session path with transcript and tool_calls", async () => {
    const home = await tempDir();
    const transcript = new FileTranscript({ dendriteHome: home });
    const loop = new AgentLoop({
      sessionId: "s1",
      model: new MockModelPort([[{ type: "stop", reason: "end_turn" }]]),
      tools: new ToolRegistry(),
      transcript,
      config: DEFAULT_CONFIG,
    });

    await loop.runSession(["hello"]);

    const sessionPath = path.join(home, "projects", "_adhoc", "sessions", "s1");
    await expect(access(path.join(sessionPath, "transcript.jsonl"))).resolves.toBeUndefined();
    await expect(access(path.join(sessionPath, "tool_calls"))).resolves.toBeUndefined();
  });

  it("creates contexts compatible with tools handed to the loop", async () => {
    const ctx = createToolUseContext({ options: { tools: makeEchoRegistry().registrations() } });

    expect(ctx.options.tools[0]?.name).toBe("echo_tool");
  });
});
