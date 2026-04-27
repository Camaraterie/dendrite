import { access, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { DEFAULT_CONFIG } from "../src/core/config.js";
import { MockModelPort } from "../src/core/model.js";
import { FileTranscript } from "../src/core/transcript.js";
import { validateWritePath } from "../src/permissions.js";
import {
  spawn,
  SubagentManifestError,
  type TaskManifest,
  type WorktreeManager,
} from "../src/subagent.js";
import { createToolUseContext, type ToolRegistration } from "../src/tool.js";

async function tempDir(prefix: string): Promise<string> {
  return await mkdtemp(path.join(tmpdir(), prefix));
}

const parentTools: ToolRegistration[] = [
  {
    name: "read_file",
    inputSchema: { type: "object" },
    readOnly: true,
    formatDescription: () => "read",
  },
  {
    name: "write_file",
    inputSchema: { type: "object" },
    readOnly: false,
    formatDescription: () => "write",
  },
  {
    name: "run_command",
    inputSchema: { type: "object" },
    readOnly: false,
    formatDescription: () => "run",
  },
];

function manifest(overrides: Partial<TaskManifest> = {}): TaskManifest {
  return {
    id: "agent_a",
    goal: "Inspect the referenced file",
    context_gathering: [{ prompt: "Read src/a.ts", expected_output: "summary" }],
    constraints: {
      allowed_tools: ["read_file"],
      max_turns: 3,
      output_budget: 512,
      isolation: "none",
      permission_mode: "auto",
    },
    success_criteria: ["Returns a concise finding"],
    verification: ["Check result shape"],
    return_format: "plain text",
    ...overrides,
  };
}

async function parentContext(
  options: { agentId?: string; hooks?: unknown; model?: MockModelPort; projectRoot?: string } = {},
) {
  const home = await tempDir("dendrite-subagent-home-");
  const projectRoot = options.projectRoot ?? (await tempDir("dendrite-subagent-project-"));
  const transcript = new FileTranscript({ dendriteHome: home, projectName: "proj" });
  await transcript.emit({
    kind: "user_message",
    sessionId: "s1",
    text: "parent secret transcript should not be copied",
  });
  const model =
    options.model ?? new MockModelPort([[{ type: "text", delta: "done" }, { type: "stop" }]]);
  return {
    ctx: createToolUseContext({
      sessionId: "s1",
      cwd: projectRoot,
      projectRoot,
      agentId: options.agentId,
      options: { tools: parentTools, model, mcpClients: [] },
      transcript,
      config: DEFAULT_CONFIG,
      hooks: options.hooks,
    }),
    transcript,
    model,
    home,
    projectRoot,
  };
}

describe("subagent.spawn", () => {
  it("validates required manifest fields and allowed_tools subset", async () => {
    const { ctx } = await parentContext();

    await expect(spawn({ ...manifest(), goal: "" }, ctx)).rejects.toThrow(SubagentManifestError);
    await expect(
      spawn(
        manifest({
          constraints: { ...manifest().constraints, allowed_tools: ["write_file", "curl"] },
        }),
        ctx,
      ),
    ).rejects.toThrow(/not in parent tool pool/);
  });

  it("writes fully addressable subagent transcript and does not pass parent transcript to the model", async () => {
    const { ctx, transcript, model } = await parentContext();

    const result = await spawn(manifest(), ctx);

    expect(result.status).toBe("success");
    expect(result.agentPathId).toBe("agent_a");
    const agentPath = transcript.resolveAgentPath("s1", "agent_a");
    await expect(access(path.join(agentPath, "transcript.jsonl"))).resolves.toBeUndefined();
    await expect(access(path.join(agentPath, "meta.json"))).resolves.toBeUndefined();
    expect(model.requests[0]?.messages[0]?.content).toContain("Inspect the referenced file");
    expect(model.requests[0]?.messages[0]?.content).not.toContain("parent secret transcript");
  });

  it("places nested transcripts at the nested agent path and rejects depth greater than 2", async () => {
    const { ctx, transcript } = await parentContext({ agentId: "agent_parent" });

    const result = await spawn(manifest({ id: "child", depth: 2 }), ctx);

    expect(result.agentPathId).toBe("agent_parent/agents/child");
    await expect(
      access(
        path.join(
          transcript.resolveAgentPath("s1", "agent_parent/agents/child"),
          "transcript.jsonl",
        ),
      ),
    ).resolves.toBeUndefined();
    await expect(spawn(manifest({ id: "too_deep", depth: 3 }), ctx)).rejects.toThrow(/depth/);
  });

  it("honors hook inheritance and rejects attempts to suppress safety hooks", async () => {
    const hooks = [
      { event: "PreToolUse", handler: "safety.ts", safety: true },
      { event: "PostToolUse", handler: "ui.ts" },
    ];
    const { ctx } = await parentContext({ hooks });

    const result = await spawn(
      manifest({
        inherit: {
          hooks: {
            inherited: ["PostToolUse"],
            dedicated: [{ event: "SubagentEnd", handler: "done.ts" }],
          },
        },
      }),
      ctx,
    );

    expect(result.inheritedHooks).toEqual([
      { event: "PreToolUse", handler: "safety.ts", safety: true },
      { event: "PostToolUse", handler: "ui.ts" },
      { event: "SubagentEnd", handler: "done.ts" },
    ]);
    await expect(
      spawn(manifest({ inherit: { hooks: { suppressed: ["PreToolUse"] } } }), ctx),
    ).rejects.toThrow(/Safety hook/);
  });

  it("enforces tool whitelisting in model calls and disallowed tool_use chunks", async () => {
    const { ctx, model } = await parentContext({
      model: new MockModelPort([
        [
          {
            type: "tool_use",
            toolUse: { id: "bad", name: "write_file", input: { path: "x", content: "x" } },
          },
          { type: "stop" },
        ],
      ]),
    });

    const result = await spawn(manifest(), ctx);

    expect(model.requests[0]?.tools?.map((tool) => tool.name)).toEqual(["read_file"]);
    expect(result.status).toBe("failed");
    expect(result.reason).toContain("disallowed tool");
  });

  it("creates worktrees, rebinds projectRoot, denies writes outside worktree, and offers merge on success", async () => {
    const projectRoot = await tempDir("main-subagent-checkout-");
    const { ctx } = await parentContext({ projectRoot });
    const manager = new FakeWorktreeManager();

    const result = await spawn(
      manifest({
        constraints: {
          ...manifest().constraints,
          allowed_tools: ["read_file", "write_file"],
          isolation: "worktree",
        },
      }),
      ctx,
      { worktreeManager: manager, idGenerator: () => "wt" },
    );

    expect(manager.added[0]?.projectRoot).toBe(projectRoot);
    expect(result.worktree?.path).toContain("dendrite-agent-agent_a");
    expect(result.projectRoot).toBe(result.worktree?.path);
    expect(result.worktree?.mergeOffered).toBe(true);
    expect(
      validateWritePath(path.join(projectRoot, "outside.txt"), result.permissionContext),
    ).toMatchObject({
      behavior: "ask",
    });
  });

  it("removes failed worktrees and leaves main checkout untouched", async () => {
    const { ctx } = await parentContext({
      model: new MockModelPort([], { contextWindow: 100 }),
    });
    const manager = new FakeWorktreeManager();

    const result = await spawn(
      manifest({ constraints: { ...manifest().constraints, isolation: "worktree" } }),
      ctx,
      { worktreeManager: manager, idGenerator: () => "wt" },
    );

    expect(result.status).toBe("failed");
    expect(manager.removed).toEqual([result.worktree?.path]);
    expect(result.worktree?.cleanedUp).toBe(true);
  });
});

class FakeWorktreeManager implements WorktreeManager {
  readonly added: Array<{ projectRoot: string; worktreePath: string; ref: string }> = [];
  readonly removed: string[] = [];

  async add(projectRoot: string, worktreePath: string, ref: string): Promise<void> {
    this.added.push({ projectRoot, worktreePath, ref });
  }

  async remove(worktreePath: string): Promise<void> {
    this.removed.push(worktreePath);
  }

  async offerMerge(_projectRoot: string, worktreePath: string): Promise<string> {
    return `Review ${worktreePath}`;
  }
}
