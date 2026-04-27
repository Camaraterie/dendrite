import { mkdir, mkdtemp, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { MemoryStore } from "../src/core/memory.js";
import { FileTranscript } from "../src/core/transcript.js";
import { DreamRunner, DreamTaskState, parseDreamCommand } from "../src/dream.js";

async function tempDir(prefix: string): Promise<string> {
  return await mkdtemp(path.join(tmpdir(), prefix));
}

async function setupDream() {
  const home = await tempDir("dendrite-dream2-");
  const memoryStore = new MemoryStore({ dendriteHome: home, projectName: "proj" });
  await mkdir(memoryStore.scopeDir("project"), { recursive: true });
  await writeFile(path.join(memoryStore.scopeDir("project"), "good.md"), "good old", "utf8");
  await writeFile(path.join(memoryStore.scopeDir("project"), "bad.md"), "bad old", "utf8");
  const transcript = new FileTranscript({ dendriteHome: home, projectName: "proj" });
  return { home, memoryStore, transcript };
}

describe("Dream Tier 2", () => {
  it("checks trigger gates in time then sessions then lock order", async () => {
    const { home, memoryStore, transcript } = await setupDream();
    const runner = new DreamRunner(transcript, memoryStore);
    const lockPath = path.join(home, "projects", "proj", "dream.lock");
    await mkdir(path.dirname(lockPath), { recursive: true });
    await writeFile(lockPath, "lock", "utf8");
    const now = new Date("2026-04-27T12:00:00.000Z");
    await utimes(lockPath, new Date(now.getTime() - 1_000), new Date(now.getTime() - 1_000));

    await expect(runner.runDream({ now: () => now, sessionCount: 99 })).resolves.toMatchObject({
      ran: false,
      reason: "time gate",
    });
    await utimes(
      lockPath,
      new Date(now.getTime() - 48 * 60 * 60 * 1_000),
      new Date(now.getTime() - 48 * 60 * 60 * 1_000),
    );
    await expect(runner.runDream({ now: () => now, sessionCount: 1 })).resolves.toMatchObject({
      ran: false,
      reason: "session gate",
    });
    await writeFile(`${lockPath}.pid`, String(process.pid), "utf8");
    await utimes(lockPath, now, now);
    await expect(runner.runDream({ force: true, now: () => now })).resolves.toMatchObject({
      ran: false,
      reason: "lock gate",
    });
  });

  it("acquires stale locks and rolls back mtime on failure", async () => {
    const { home, memoryStore, transcript } = await setupDream();
    const runner = new DreamRunner(transcript, memoryStore);
    const lockPath = path.join(home, "projects", "proj", "dream.lock");
    await mkdir(path.dirname(lockPath), { recursive: true });
    await writeFile(lockPath, "lock", "utf8");
    await writeFile(`${lockPath}.pid`, "999999", "utf8");
    const old = new Date("2026-04-25T12:00:00.000Z");
    await utimes(lockPath, old, old);

    await expect(
      runner.runDream({
        force: true,
        now: () => new Date("2026-04-27T12:00:00.000Z"),
        consolidator: async () => {
          throw new Error("boom");
        },
      }),
    ).rejects.toThrow("boom");
    expect(Math.round((await stat(lockPath)).mtimeMs / 1000)).toBe(
      Math.round(old.getTime() / 1000),
    );
  });

  it("executes six phases and reverts only regressing memories", async () => {
    const { memoryStore, transcript } = await setupDream();
    const result = await new DreamRunner(transcript, memoryStore).runDream({
      force: true,
      consolidator: async () => [
        { relativePath: "good.md", content: "good new" },
        { relativePath: "bad.md", content: "bad new" },
      ],
      evaluator: async (proposal) => proposal.relativePath !== "bad.md",
    });

    expect(result.improved).toBe(1);
    expect(result.reverted).toBe(1);
    await expect(
      readFile(path.join(memoryStore.scopeDir("project"), "good.md"), "utf8"),
    ).resolves.toBe("good new");
    await expect(
      readFile(path.join(memoryStore.scopeDir("project"), "bad.md"), "utf8"),
    ).resolves.toBe("bad old");
    await expect(
      readFile(path.join(result.runDir!, "eval_results.json"), "utf8"),
    ).resolves.toContain("bad.md");
    for (const entry of ["pre", "proposed", "post", "decisions.json", "transcript.jsonl"]) {
      await expect(stat(path.join(result.runDir!, entry))).resolves.toBeTruthy();
    }
  });

  it("enforces retention with only meta, decisions, and eval results for older runs", async () => {
    const { home, memoryStore, transcript } = await setupDream();
    const root = path.join(home, "projects", "proj", "dream_runs");
    for (let index = 0; index < 31; index += 1) {
      const dir = path.join(root, `run_${String(index).padStart(2, "0")}`);
      await mkdir(path.join(dir, "pre"), { recursive: true });
      await mkdir(path.join(dir, "post"), { recursive: true });
      await writeFile(path.join(dir, "meta.json"), "{}", "utf8");
      await writeFile(path.join(dir, "decisions.json"), "[]", "utf8");
      await writeFile(path.join(dir, "eval_results.json"), "{}", "utf8");
      await writeFile(path.join(dir, "transcript.jsonl"), "{}\n", "utf8");
    }

    await new DreamRunner(transcript, memoryStore).runDream({ force: true });

    await expect(stat(path.join(root, "run_00", "meta.json"))).resolves.toBeTruthy();
    await expect(stat(path.join(root, "run_00", "pre"))).rejects.toThrow();
    await expect(stat(path.join(root, "run_00", "decisions.json"))).resolves.toBeTruthy();
  });

  it("parses dream commands and supports dry run without applying proposals", async () => {
    const { memoryStore, transcript } = await setupDream();

    expect(parseDreamCommand("/dream --force --dry-run")).toEqual({ force: true, dryRun: true });
    const result = await new DreamRunner(transcript, memoryStore).runDream({
      force: true,
      dryRun: true,
      consolidator: async () => [{ relativePath: "good.md", content: "dry new" }],
    });

    expect(result.dryRun).toBe(true);
    await expect(
      readFile(path.join(memoryStore.scopeDir("project"), "good.md"), "utf8"),
    ).resolves.toBe("good old");
  });

  it("kill aborts and rewinds lock mtime", async () => {
    const { home, memoryStore, transcript } = await setupDream();
    const task = new DreamTaskState();
    const runner = new DreamRunner(transcript, memoryStore, task);
    const lockPath = path.join(home, "projects", "proj", "dream.lock");
    await mkdir(path.dirname(lockPath), { recursive: true });
    await writeFile(lockPath, "lock", "utf8");
    const old = new Date("2026-04-25T12:00:00.000Z");
    await utimes(lockPath, old, old);

    await expect(
      runner.runDream({
        force: true,
        consolidator: async () => {
          task.kill();
          return [{ relativePath: "good.md", content: "new" }];
        },
      }),
    ).rejects.toThrow("Dream killed");
    expect(task.phase).toBe("killed");
    expect(Math.round((await stat(lockPath)).mtimeMs / 1000)).toBe(
      Math.round(old.getTime() / 1000),
    );
  });

  it("DreamTask renders progress and tracks Edit/Write but not bash-mediated writes", () => {
    const task = new DreamTaskState();
    task.setPhase("apply");
    task.trackToolUse({ toolName: "write_file", input: { path: "memory.md" } });
    task.trackToolUse({ toolName: "run_command", input: { command: "cat > memory.md" } });
    for (let index = 0; index < 31; index += 1) {
      task.addAgentText(`line ${index}`);
    }

    expect(task.filesTouched.has("memory.md")).toBe(true);
    expect(task.render()).toContain("DreamTask: apply");
    expect(task.agentText).toHaveLength(30);
  });

  it("emits inline completion message in main transcript", async () => {
    const { transcript, memoryStore } = await setupDream();
    await transcript.emit({ kind: "user_message", sessionId: "s1", text: "hello" });

    await new DreamRunner(transcript, memoryStore).runDream({ force: true, sessionId: "s1" });

    const events = [];
    for await (const event of transcript.read("s1")) {
      events.push(event);
    }
    expect(JSON.stringify(events)).toContain("Dream improved");
  });
});
