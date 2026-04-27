import { access, mkdir, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { DEFAULT_CONFIG } from "../src/core/config.js";
import { AgentLoop } from "../src/core/loop.js";
import { MemoryStore } from "../src/core/memory.js";
import {
  MockModelPort,
  type CompletionChunk,
  type CompletionRequest,
  type ModelPort,
} from "../src/core/model.js";
import { assembleSystemPrompt } from "../src/core/prompt.js";
import { FileTranscript } from "../src/core/transcript.js";
import { SessionExtractor } from "../src/dream.js";
import { ToolRegistry } from "../src/tool.js";

async function tempDir(prefix: string): Promise<string> {
  return await mkdtemp(path.join(tmpdir(), prefix));
}

async function seedTurns(
  transcript: FileTranscript,
  sessionId: string,
  count: number,
): Promise<void> {
  for (let index = 1; index <= count; index += 1) {
    await transcript.emit({ kind: "user_message", sessionId, text: `turn ${index}` });
    await transcript.emit({
      kind: "assistant_message",
      sessionId,
      content: [{ type: "text", text: `response ${index}` }],
    });
  }
}

async function writePromptRepo(): Promise<string> {
  const root = await tempDir("dendrite-dream-prompt-");
  await mkdir(path.join(root, "system_prompt"), { recursive: true });
  for (const name of [
    "identity.md",
    "capabilities.md",
    "task_style.md",
    "compaction_initial.md",
    "compaction_update.md",
    "dream_prompt.md",
    "safety_rules.md",
    "environment.md",
  ]) {
    await import("node:fs/promises").then(({ writeFile }) =>
      writeFile(path.join(root, "system_prompt", name), `# ${name}\n`, "utf8"),
    );
  }
  await mkdir(path.join(root, "domains", "base", "skills"), { recursive: true });
  await mkdir(path.join(root, "domains", "base", "prompts"), { recursive: true });
  await import("node:fs/promises").then(({ writeFile }) =>
    writeFile(path.join(root, "domains", "base", "domain.yaml"), "name: base\n", "utf8"),
  );
  return root;
}

describe("SessionExtractor", () => {
  it("AgentLoop fires SessionExtract after SessionEnd", async () => {
    const home = await tempDir("dendrite-dream-loop-");
    const transcript = new FileTranscript({ dendriteHome: home });
    const calls: string[] = [];
    const loop = new AgentLoop({
      sessionId: "s1",
      model: new MockModelPort([[{ type: "stop", reason: "end_turn" }]]),
      tools: new ToolRegistry(),
      transcript,
      config: DEFAULT_CONFIG,
      sessionExtractor: {
        runSessionExtract: async (sessionId) => {
          calls.push(sessionId);
        },
      },
    });

    await loop.runSession(["hello"]);

    expect(calls).toEqual(["s1"]);
  });

  it("extracts at most five turns and advances cursor on success", async () => {
    const home = await tempDir("dendrite-dream-max-");
    const transcript = new FileTranscript({ dendriteHome: home, projectName: "proj" });
    const sessionId = "s1";
    await seedTurns(transcript, sessionId, 7);
    const memoryStore = new MemoryStore({ dendriteHome: home, projectName: "proj" });
    const model = new MockModelPort([
      [{ type: "text", delta: "Remember project fact." }, { type: "stop" }],
    ]);

    const result = await new SessionExtractor({ transcript, model, memoryStore }).runSessionExtract(
      sessionId,
    );

    expect(result.status).toBe("success");
    expect(result.processedTurnCount).toBe(5);
    expect(await memoryStore.readCursor(sessionId)).toBe(10);
    expect(model.requests[0]?.messages[0]?.content).toContain("turn 5");
    expect(model.requests[0]?.messages[0]?.content).not.toContain("turn 6");
    await expect(
      access(
        path.join(transcript.resolveAgentPath(sessionId, result.agentId!), "transcript.jsonl"),
      ),
    ).resolves.toBeUndefined();
    await expect(
      access(
        path.join(
          transcript.resolveSessionPath(sessionId),
          "agents",
          result.agentId!,
          "transcript.jsonl",
        ),
      ),
    ).resolves.toBeUndefined();
  });

  it("does not advance the cursor when extraction fails", async () => {
    const home = await tempDir("dendrite-dream-fail-");
    const transcript = new FileTranscript({ dendriteHome: home, projectName: "proj" });
    const sessionId = "s1";
    await seedTurns(transcript, sessionId, 1);
    const memoryStore = new MemoryStore({ dendriteHome: home, projectName: "proj" });
    const model = new MockModelPort([]);

    const result = await new SessionExtractor({ transcript, model, memoryStore }).runSessionExtract(
      sessionId,
    );

    expect(result.status).toBe("failed");
    expect(await memoryStore.readCursor(sessionId)).toBe(0);
  });

  it("coalesces in-flight requests and runs one trailing extraction with latest context", async () => {
    const home = await tempDir("dendrite-dream-coalesce-");
    const transcript = new FileTranscript({ dendriteHome: home, projectName: "proj" });
    const sessionId = "s1";
    await seedTurns(transcript, sessionId, 1);
    const memoryStore = new MemoryStore({ dendriteHome: home, projectName: "proj" });
    const model = new SlowModel([
      [{ type: "text", delta: "first memory" }, { type: "stop" }],
      [{ type: "text", delta: "second memory" }, { type: "stop" }],
    ]);
    const extractor = new SessionExtractor({ transcript, model, memoryStore });

    const first = extractor.runSessionExtract(sessionId);
    await model.waitForRequestCount(1);
    await seedTurns(transcript, sessionId, 1);
    const second = extractor.runSessionExtract(sessionId);
    expect(model.maxConcurrent).toBe(1);
    model.releaseNext();
    await expect(first).resolves.toMatchObject({ status: "success", cursorAfter: 2 });
    await model.waitForRequestCount(2);
    model.releaseNext();
    await expect(second).resolves.toMatchObject({
      status: "success",
      cursorBefore: 2,
      cursorAfter: 4,
    });
    expect(model.maxConcurrent).toBe(1);
  });

  it("blocks extraction when the main agent wrote memory in the unprocessed range", async () => {
    const home = await tempDir("dendrite-dream-block-");
    const transcript = new FileTranscript({ dendriteHome: home, projectName: "proj" });
    const sessionId = "s1";
    const memoryStore = new MemoryStore({ dendriteHome: home, projectName: "proj" });
    await mkdir(memoryStore.scopeDir("project"), { recursive: true });
    await transcript.emit({ kind: "user_message", sessionId, text: "save memory" });
    await transcript.emit({
      kind: "tool_call",
      sessionId,
      toolName: "write_file",
      toolCallId: "w1",
      input: { path: path.join(memoryStore.scopeDir("project"), "manual.md"), content: "manual" },
    });
    const model = new MockModelPort([
      [{ type: "text", delta: "should not run" }, { type: "stop" }],
    ]);

    const result = await new SessionExtractor({ transcript, model, memoryStore }).runSessionExtract(
      sessionId,
    );

    expect(result.status).toBe("blocked");
    expect(model.requests).toHaveLength(0);
    expect(await memoryStore.readCursor(sessionId)).toBe(0);
  });

  it("writes extracted memory so the next prompt can recall it", async () => {
    const home = await tempDir("dendrite-dream-recall-");
    const transcript = new FileTranscript({ dendriteHome: home, projectName: "proj" });
    const sessionId = "s1";
    await seedTurns(transcript, sessionId, 1);
    const memoryStore = new MemoryStore({ dendriteHome: home, projectName: "proj" });
    const model = new MockModelPort([
      [{ type: "text", delta: "Chris prefers concise updates." }, { type: "stop" }],
    ]);

    const result = await new SessionExtractor({ transcript, model, memoryStore }).runSessionExtract(
      sessionId,
    );
    const repoRoot = await writePromptRepo();
    const prompt = await assembleSystemPrompt({
      repoRoot,
      dendriteHome: home,
      projectName: "proj",
      domainName: "base",
    });

    expect(result.memoryFile).toBeDefined();
    await expect(
      readFile(path.join(memoryStore.scopeDir("project"), result.memoryFile!), "utf8"),
    ).resolves.toContain("Chris prefers concise updates");
    expect(prompt.text).toContain("Chris prefers concise updates");
  });
});

class SlowModel implements ModelPort {
  readonly requests: CompletionRequest[] = [];
  readonly #scripts: CompletionChunk[][];
  readonly #waiters: Array<() => void> = [];
  readonly #requestWaiters: Array<() => void> = [];
  active = 0;
  maxConcurrent = 0;

  constructor(scripts: readonly (readonly CompletionChunk[])[]) {
    this.#scripts = scripts.map((script) => [...script]);
  }

  async *complete(req: CompletionRequest): AsyncIterable<CompletionChunk> {
    this.requests.push(req);
    this.active += 1;
    this.maxConcurrent = Math.max(this.maxConcurrent, this.active);
    this.#requestWaiters.splice(0).forEach((resolve) => resolve());
    await new Promise<void>((resolve) => {
      this.#waiters.push(resolve);
    });
    try {
      const script = this.#scripts.shift() ?? [{ type: "stop" }];
      for (const chunk of script) {
        yield chunk;
      }
    } finally {
      this.active -= 1;
    }
  }

  count(text: string): number {
    return text.length;
  }

  modelId(): string {
    return "slow";
  }

  contextWindow(): number {
    return 1_000;
  }

  releaseNext(): void {
    this.#waiters.shift()?.();
  }

  async waitForRequestCount(count: number): Promise<void> {
    while (this.requests.length < count) {
      await new Promise<void>((resolve) => {
        this.#requestWaiters.push(resolve);
      });
    }
  }
}
