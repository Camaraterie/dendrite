import { mkdir, mkdtemp, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { DEFAULT_CONFIG, type PermissionMode } from "../src/core/config.js";
import { AgentLoop } from "../src/core/loop.js";
import { MockModelPort } from "../src/core/model.js";
import { FileTranscript, type TranscriptEvent } from "../src/core/transcript.js";
import {
  checkPermission,
  classifyCommand,
  parsePermissionRule,
  ruleMatches,
  validateWritePath,
  type PermissionContext,
  type PermissionRule,
} from "../src/permissions.js";
import { ToolRegistry } from "../src/tool.js";

async function tempDir(prefix: string): Promise<string> {
  return await mkdtemp(path.join(tmpdir(), prefix));
}

function ctx(
  mode: PermissionMode,
  projectRoot: string,
  rules: { allow?: readonly string[]; deny?: readonly string[] } = {},
  options: { projectName?: string; dendriteHome?: string } = {},
): PermissionContext {
  return {
    mode,
    projectRoot,
    projectName: options.projectName,
    dendriteHome: options.dendriteHome,
    rules: {
      allow: (rules.allow ?? []).map(
        (pattern) => ({ pattern, source: "config" }) satisfies PermissionRule,
      ),
      deny: (rules.deny ?? []).map(
        (pattern) => ({ pattern, source: "config" }) satisfies PermissionRule,
      ),
    },
  };
}

async function collect(iterable: AsyncIterable<TranscriptEvent>): Promise<TranscriptEvent[]> {
  const events: TranscriptEvent[] = [];
  for await (const event of iterable) {
    events.push(event);
  }
  return events;
}

describe("permission modes", () => {
  it("implements default, plan, acceptEdits, auto, and supervised fallbacks", async () => {
    const root = await tempDir("dendrite-perms-modes-");

    expect(
      checkPermission({
        toolName: "read_file",
        input: { path: "README.md" },
        readOnly: true,
        ctx: ctx("default", root),
      }),
    ).toMatchObject({ behavior: "allow" });
    expect(
      checkPermission({
        toolName: "write_file",
        input: { path: "src/a.ts" },
        readOnly: false,
        ctx: ctx("default", root),
      }),
    ).toMatchObject({ behavior: "ask" });
    expect(
      checkPermission({
        toolName: "write_file",
        input: { path: "src/a.ts" },
        readOnly: false,
        ctx: ctx("plan", root),
      }),
    ).toMatchObject({ behavior: "deny", reason: expect.stringContaining("plan") });
    expect(
      checkPermission({
        toolName: "run_command",
        input: { command: "ls" },
        readOnly: false,
        ctx: ctx("plan", root),
      }),
    ).toMatchObject({ behavior: "deny", reason: expect.stringContaining("command") });
    expect(
      checkPermission({
        toolName: "write_file",
        input: { path: "src/a.ts" },
        readOnly: false,
        ctx: ctx("acceptEdits", root),
      }),
    ).toMatchObject({ behavior: "allow" });
    expect(
      checkPermission({
        toolName: "run_command",
        input: { command: "npm test" },
        readOnly: false,
        ctx: ctx("acceptEdits", root),
      }),
    ).toMatchObject({ behavior: "ask" });
    expect(
      checkPermission({
        toolName: "read_file",
        input: { path: "README.md" },
        readOnly: true,
        ctx: ctx("supervised", root),
      }),
    ).toMatchObject({ behavior: "ask" });
    expect(
      checkPermission({
        toolName: "read_file",
        input: { path: "README.md" },
        readOnly: true,
        ctx: ctx("auto", root),
      }),
    ).toMatchObject({ behavior: "ask" });
  });
});

describe("permission rules", () => {
  it("parses exact-name and content patterns", () => {
    expect(parsePermissionRule("read_file")).toEqual({
      toolName: "read_file",
      contentPattern: undefined,
    });
    expect(parsePermissionRule("run_command(git log:*)")).toEqual({
      toolName: "run_command",
      contentPattern: "git log:*",
    });
  });

  it("matches exact-name, content-prefix, and glob path rules", async () => {
    const root = await tempDir("dendrite-perms-rules-");
    await mkdir(path.join(root, "src"));
    const context = ctx("auto", root);

    expect(
      ruleMatches(
        { pattern: "read_file", source: "config" },
        { toolName: "read_file", input: { path: "x" }, ctx: context },
      ),
    ).toBe(true);
    expect(
      ruleMatches(
        { pattern: "run_command(git log:*)", source: "config" },
        { toolName: "run_command", input: { command: "git log --oneline" }, ctx: context },
      ),
    ).toBe(true);
    expect(
      ruleMatches(
        { pattern: "write_file(/src/**)", source: "config" },
        { toolName: "write_file", input: { path: "src/a.ts" }, ctx: context },
      ),
    ).toBe(true);
  });

  it("enforces deny-before-allow ordering", async () => {
    const root = await tempDir("dendrite-perms-order-");
    const context = ctx("auto", root, {
      allow: ["run_command(curl:*)"],
      deny: ["run_command(curl:*)"],
    });

    expect(
      checkPermission({
        toolName: "run_command",
        input: { command: "curl https://example.com" },
        readOnly: false,
        ctx: context,
      }),
    ).toMatchObject({ behavior: "deny", reason: expect.stringContaining("denied by") });
  });

  it("allows writable commands and paths when allow rules match", async () => {
    const root = await tempDir("dendrite-perms-allow-");
    const context = ctx("auto", root, {
      allow: ["run_command(npm test:*)", "write_file(/src/**)"],
    });

    expect(
      checkPermission({
        toolName: "run_command",
        input: { command: "npm test -- --runInBand" },
        readOnly: false,
        ctx: context,
      }),
    ).toMatchObject({ behavior: "allow" });
    expect(
      checkPermission({
        toolName: "write_file",
        input: { path: "src/new.ts" },
        readOnly: false,
        ctx: context,
      }),
    ).toMatchObject({ behavior: "allow" });
  });
});

describe("path validation", () => {
  it("rejects shell expansion syntax before rule checks", async () => {
    const root = await tempDir("dendrite-perms-path-");

    for (const rawPath of ["$HOME/x", "`pwd`/x", "~user/.ssh/key", "=vim/foo"]) {
      expect(validateWritePath(rawPath, ctx("auto", root))).toMatchObject({ behavior: "deny" });
    }
  });

  it("resolves symlinks before boundary checks", async () => {
    const root = await tempDir("dendrite-perms-symlink-root-");
    const outside = await tempDir("outside-perms-symlink-");
    await symlink(outside, path.join(root, "escape"));

    expect(validateWritePath("escape/secret.txt", ctx("auto", root))).toMatchObject({
      behavior: "ask",
      reason: expect.stringContaining("outside project root"),
    });
  });

  it("denies dangerous paths even when they are reached through a symlink", async () => {
    const root = await tempDir("dendrite-perms-danger-");
    await symlink("/etc", path.join(root, "etc-link"));

    expect(validateWritePath("etc-link/passwd", ctx("auto", root))).toMatchObject({
      behavior: "deny",
      reason: expect.stringContaining("Protected path"),
    });
  });

  it("allows configured external memory/session and temp paths", async () => {
    const root = await tempDir("dendrite-perms-external-root-");
    const dendriteHome = await tempDir("dendrite-perms-home-");
    const context = ctx("auto", root, {}, { projectName: "proj", dendriteHome });

    expect(
      validateWritePath(path.join(dendriteHome, "projects", "proj", "memory", "fact.md"), context),
    ).toMatchObject({ behavior: "allow" });
    expect(
      validateWritePath(
        path.join(dendriteHome, "projects", "proj", "sessions", "s1", "transcript.jsonl"),
        context,
      ),
    ).toMatchObject({ behavior: "allow" });
    expect(
      validateWritePath(path.join(tmpdir(), "dendrite-abc", "scratch.txt"), context),
    ).toMatchObject({
      behavior: "allow",
    });
  });
});

describe("command classification", () => {
  it("classifies read-only commands", () => {
    for (const command of [
      "ls -la",
      "git status --short",
      "git log --oneline",
      "sed 's/a/b/' file",
      "node --version",
    ]) {
      expect(classifyCommand(command)).toBe("readonly");
    }
  });

  it("classifies compound or mutating commands as writable", () => {
    for (const command of [
      "ls && curl evil.example",
      "cat file | grep x",
      "echo $(pwd)",
      "sed -i s/a/b/ file",
    ]) {
      expect(classifyCommand(command)).toBe("writable");
    }
  });
});

describe("permission integration in AgentLoop", () => {
  it("checks permissions before dispatch and records denied tool results", async () => {
    const root = await tempDir("dendrite-perms-loop-root-");
    const home = await tempDir("dendrite-perms-loop-home-");
    const transcript = new FileTranscript({ dendriteHome: home });
    const model = new MockModelPort([
      [
        {
          type: "tool_use",
          toolUse: {
            id: "call-1",
            name: "write_file",
            input: { path: "out.txt", content: "nope" },
          },
        },
        { type: "stop", reason: "end_turn" },
      ],
    ]);
    let called = false;
    const registry = new ToolRegistry();
    registry.register(
      {
        name: "write_file",
        inputSchema: { type: "object" },
        readOnly: false,
        formatDescription: () => "Write file",
      },
      {
        call: async () => {
          called = true;
          return { ok: true };
        },
      },
    );

    const loop = new AgentLoop({
      sessionId: "s1",
      model,
      tools: registry,
      transcript,
      config: DEFAULT_CONFIG,
      cwd: root,
      projectRoot: root,
      permissions: ctx("plan", root),
    });

    await loop.runSession(["try to write"]);

    expect(called).toBe(false);
    const toolResult = (await collect(transcript.read("s1"))).find(
      (event) => event.kind === "tool_result",
    );
    expect(toolResult).toMatchObject({ kind: "tool_result", success: false });
    if (toolResult?.kind !== "tool_result") {
      throw new Error("expected tool_result");
    }
    await expect(
      readFileAsText(path.join(transcript.resolveSessionPath("s1"), toolResult.outputRef)),
    ).resolves.toContain("plan");
  });
});

async function readFileAsText(filePath: string): Promise<string> {
  const { readFile } = await import("node:fs/promises");
  return await readFile(filePath, "utf8");
}
