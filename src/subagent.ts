import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";

import { DEFAULT_CONFIG, type DendriteConfig } from "./core/config.js";
import type { ModelPort, ToolUseBlock } from "./core/model.js";
import type { TranscriptPort } from "./core/transcript.js";
import { createPermissionContextFromConfig, type PermissionContext } from "./permissions.js";
import type { ToolRegistration, ToolUseContext } from "./tool.js";

export interface TaskManifest {
  readonly id?: string;
  readonly goal: string;
  readonly context_gathering?: readonly ContextGatheringPrompt[];
  readonly inherit?: ManifestInheritance;
  readonly constraints: ManifestConstraints;
  readonly success_criteria?: readonly string[];
  readonly verification?: readonly string[];
  readonly return_format?: string;
  readonly depth?: number;
}

export interface ContextGatheringPrompt {
  readonly prompt: string;
  readonly expected_output?: string;
}

export interface ManifestInheritance {
  readonly skills?: readonly string[];
  readonly hooks?: HookInheritance;
}

export interface HookInheritance {
  readonly inherited?: readonly string[];
  readonly suppressed?: readonly string[];
  readonly dedicated?: readonly HookRegistration[];
}

export interface HookRegistration {
  readonly event: string;
  readonly handler: string;
  readonly safety?: boolean;
}

export interface ManifestConstraints {
  readonly allowed_tools: readonly string[];
  readonly max_turns: number;
  readonly output_budget: number;
  readonly permission_mode?: PermissionContext["mode"];
  readonly isolation?: "none" | "worktree" | "container";
}

export type SubagentStatus = "success" | "failed";

export interface SubagentResult {
  readonly status: SubagentStatus;
  readonly agentId: string;
  readonly agentPathId: string;
  readonly resultRef?: string;
  readonly output?: string;
  readonly reason?: string;
  readonly projectRoot: string;
  readonly inheritedHooks: readonly HookRegistration[];
  readonly allowedTools: readonly string[];
  readonly permissionContext: PermissionContext;
  readonly worktree?: WorktreeSpawnResult;
}

export interface WorktreeSpawnResult {
  readonly path: string;
  readonly mergeOffered: boolean;
  readonly mergeInstructions?: string;
  readonly cleanedUp: boolean;
}

export interface WorktreeManager {
  add(projectRoot: string, worktreePath: string, ref: string): Promise<void>;
  remove(worktreePath: string): Promise<void>;
  offerMerge(projectRoot: string, worktreePath: string): Promise<string>;
}

export interface SpawnOptions {
  readonly worktreeManager?: WorktreeManager;
  readonly idGenerator?: () => string;
  readonly now?: () => Date;
}

export class SubagentManifestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SubagentManifestError";
  }
}

export async function spawn(
  manifest: TaskManifest,
  parentCtx: ToolUseContext,
  options: SpawnOptions = {},
): Promise<SubagentResult> {
  const transcript = requireTranscript(parentCtx);
  const model = requireModel(parentCtx);
  const parentTools = parentCtx.options.tools;
  validateManifest(manifest, parentTools, parentCtx);

  const localAgentId =
    manifest.id ?? `subagent_${options.idGenerator?.() ?? Date.now().toString(36)}`;
  const agentPathId = parentCtx.agentId
    ? `${parentCtx.agentId}/agents/${localAgentId}`
    : localAgentId;
  const inheritedHooks = resolveHookInheritance(parentHooks(parentCtx), manifest);
  const allowedTools = parentTools.filter((tool) =>
    manifest.constraints.allowed_tools.includes(tool.name),
  );
  const worktreeManager = options.worktreeManager ?? new GitWorktreeManager();
  let worktree: WorktreeSpawnResult | undefined;
  let projectRoot = parentCtx.projectRoot;

  if (manifest.constraints.isolation === "worktree") {
    const worktreePath = path.join(tmpdir(), `dendrite-agent-${sanitizeId(localAgentId)}`);
    await worktreeManager.add(parentCtx.projectRoot, worktreePath, "HEAD");
    projectRoot = worktreePath;
    worktree = { path: worktreePath, mergeOffered: false, cleanedUp: false };
  }

  const permissionContext = createPermissionContextFromConfig(
    configFromContext(parentCtx),
    projectRoot,
  );
  permissionContext.mode = manifest.constraints.permission_mode ?? permissionContext.mode;

  const manifestRef = await transcript.writeAgentJson(
    parentCtx.sessionId,
    agentPathId,
    "manifest.json",
    manifest,
  );
  await transcript.writeAgentMeta(parentCtx.sessionId, agentPathId, {
    agentId: localAgentId,
    agentPathId,
    spawned_by: parentCtx.agentId ?? "root",
    manifest_ref: manifestRef,
    tool_whitelist: manifest.constraints.allowed_tools,
    inherited_hooks: inheritedHooks,
    started_at: (options.now ?? (() => new Date()))().toISOString(),
  });
  await transcript.emit({
    kind: "subagent_spawn",
    sessionId: parentCtx.sessionId,
    subagentId: agentPathId,
    manifestRef: `agents/${agentPathId}/${manifestRef}`,
  });
  await transcript.writeAgentEvent(parentCtx.sessionId, agentPathId, {
    kind: "session_start",
    agentId: localAgentId,
    goal: manifest.goal,
  });

  try {
    const output = await runSubagentModel(
      model,
      manifest,
      allowedTools,
      parentCtx.sessionId,
      agentPathId,
    );
    const resultRef = await transcript.writeAgentJson(
      parentCtx.sessionId,
      agentPathId,
      "result.json",
      {
        status: "success",
        output,
      },
    );
    if (worktree) {
      const mergeInstructions = await worktreeManager.offerMerge(
        parentCtx.projectRoot,
        worktree.path,
      );
      worktree = { ...worktree, mergeOffered: true, mergeInstructions };
    }
    await transcript.writeAgentEvent(parentCtx.sessionId, agentPathId, {
      kind: "assistant_message",
      agentId: localAgentId,
      output,
    });
    await transcript.writeAgentEvent(parentCtx.sessionId, agentPathId, {
      kind: "session_end",
      agentId: localAgentId,
      status: "success",
      resultRef,
    });
    await transcript.emit({
      kind: "subagent_complete",
      sessionId: parentCtx.sessionId,
      subagentId: agentPathId,
      resultRef: `agents/${agentPathId}/${resultRef}`,
    });
    return {
      status: "success",
      agentId: localAgentId,
      agentPathId,
      resultRef: `agents/${agentPathId}/${resultRef}`,
      output,
      projectRoot,
      inheritedHooks,
      allowedTools: allowedTools.map((tool) => tool.name),
      permissionContext,
      worktree,
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (worktree) {
      await worktreeManager.remove(worktree.path);
      worktree = { ...worktree, cleanedUp: true };
    }
    await transcript.writeAgentEvent(parentCtx.sessionId, agentPathId, {
      kind: "session_end",
      agentId: localAgentId,
      status: "failed",
      reason,
    });
    return {
      status: "failed",
      agentId: localAgentId,
      agentPathId,
      reason,
      projectRoot,
      inheritedHooks,
      allowedTools: allowedTools.map((tool) => tool.name),
      permissionContext,
      worktree,
    };
  }
}

export function validateManifest(
  manifest: TaskManifest,
  parentTools: readonly ToolRegistration[],
  parentCtx: Pick<ToolUseContext, "agentId">,
): void {
  if (!manifest.goal || manifest.goal.trim().length === 0) {
    throw new SubagentManifestError("TaskManifest.goal is required");
  }
  if (!manifest.constraints) {
    throw new SubagentManifestError("TaskManifest.constraints is required");
  }
  if (!Array.isArray(manifest.constraints.allowed_tools)) {
    throw new SubagentManifestError("TaskManifest.constraints.allowed_tools is required");
  }
  const parentToolNames = new Set(parentTools.map((tool) => tool.name));
  const disallowed = manifest.constraints.allowed_tools.filter(
    (tool) => !parentToolNames.has(tool),
  );
  if (disallowed.length > 0) {
    throw new SubagentManifestError(
      `Subagent allowed_tools not in parent tool pool: ${disallowed.join(", ")}`,
    );
  }
  const depth =
    manifest.depth ?? (parentCtx.agentId ? parentCtx.agentId.split("/agents/").length : 0);
  if (depth > 2) {
    throw new SubagentManifestError("Subagent nesting depth exceeds max depth 2");
  }
  resolveHookInheritance(parentHooks({ hooks: [] }), manifest);
}

export function resolveHookInheritance(
  parent: readonly HookRegistration[],
  manifest: TaskManifest,
): HookRegistration[] {
  const hooks = manifest.inherit?.hooks;
  const inheritedNames = new Set(hooks?.inherited ?? []);
  const suppressedNames = new Set(hooks?.suppressed ?? []);
  for (const hook of parent) {
    if (hook.safety && (suppressedNames.has(hook.event) || suppressedNames.has(hook.handler))) {
      throw new SubagentManifestError(`Safety hook '${hook.handler}' cannot be suppressed`);
    }
  }
  const selected = parent.filter((hook) => {
    if (hook.safety) {
      return true;
    }
    if (suppressedNames.has(hook.event) || suppressedNames.has(hook.handler)) {
      return false;
    }
    return inheritedNames.has(hook.event) || inheritedNames.has(hook.handler);
  });
  return [...selected, ...(hooks?.dedicated ?? [])];
}

async function runSubagentModel(
  model: ModelPort,
  manifest: TaskManifest,
  tools: readonly ToolRegistration[],
  sessionId: string,
  agentPathId: string,
): Promise<string> {
  const allowed = new Set(tools.map((tool) => tool.name));
  let output = "";
  for await (const chunk of model.complete({
    systemPrompt: buildSubagentSystemPrompt(manifest),
    messages: [{ role: "user", content: buildSubagentUserMessage(manifest) }],
    tools,
    maxTokens: manifest.constraints.output_budget,
    trace: { sessionId, purpose: `subagent:${agentPathId}` },
  })) {
    if (chunk.type === "text") {
      output += chunk.delta;
    } else if (chunk.type === "tool_use") {
      rejectDisallowedToolUse(chunk.toolUse, allowed);
    } else if (chunk.type === "stop") {
      break;
    }
  }
  return output.trim();
}

function rejectDisallowedToolUse(toolUse: ToolUseBlock, allowed: ReadonlySet<string>): void {
  if (!allowed.has(toolUse.name)) {
    throw new Error(`Subagent attempted disallowed tool '${toolUse.name}'`);
  }
}

function buildSubagentSystemPrompt(manifest: TaskManifest): string {
  return [
    "You are a Dendrite subagent.",
    "Work only from this task manifest and explicit context-gathering prompts.",
    "Do not ingest the parent transcript unless a context prompt asks for a specific referenced file.",
    `Goal: ${manifest.goal}`,
    `Success criteria: ${(manifest.success_criteria ?? []).join("; ") || "not specified"}`,
    `Return format: ${manifest.return_format ?? "concise result"}`,
  ].join("\n");
}

function buildSubagentUserMessage(manifest: TaskManifest): string {
  return JSON.stringify(
    {
      goal: manifest.goal,
      context_gathering: manifest.context_gathering ?? [],
      constraints: manifest.constraints,
      success_criteria: manifest.success_criteria ?? [],
      verification: manifest.verification ?? [],
      return_format: manifest.return_format,
    },
    null,
    2,
  );
}

function configFromContext(ctx: ToolUseContext): DendriteConfig {
  return isRecord(ctx.config) && isRecord(ctx.config.permissions)
    ? (ctx.config as unknown as DendriteConfig)
    : DEFAULT_CONFIG;
}

function requireTranscript(ctx: ToolUseContext): TranscriptPort {
  if (isTranscriptPort(ctx.transcript)) {
    return ctx.transcript;
  }
  throw new SubagentManifestError("parent context requires a TranscriptPort");
}

function requireModel(ctx: ToolUseContext): ModelPort {
  if (isModelPort(ctx.options.model)) {
    return ctx.options.model;
  }
  throw new SubagentManifestError("parent context requires a ModelPort");
}

function parentHooks(ctx: Pick<ToolUseContext, "hooks">): HookRegistration[] {
  const hooks = ctx.hooks;
  if (Array.isArray(hooks)) {
    return hooks.filter(isHookRegistration);
  }
  if (isRecord(hooks) && Array.isArray(hooks.hooks)) {
    return hooks.hooks.filter(isHookRegistration);
  }
  return [];
}

function isHookRegistration(value: unknown): value is HookRegistration {
  return (
    isRecord(value) &&
    typeof value.event === "string" &&
    typeof value.handler === "string" &&
    (value.safety === undefined || typeof value.safety === "boolean")
  );
}

function isTranscriptPort(value: unknown): value is TranscriptPort {
  return (
    isRecord(value) &&
    typeof value.emit === "function" &&
    typeof value.writeAgentEvent === "function" &&
    typeof value.writeAgentJson === "function"
  );
}

function isModelPort(value: unknown): value is ModelPort {
  return isRecord(value) && typeof value.complete === "function";
}

function sanitizeId(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, "_");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

class GitWorktreeManager implements WorktreeManager {
  async add(projectRoot: string, worktreePath: string, ref: string): Promise<void> {
    await execFilePromise("git", ["-C", projectRoot, "worktree", "add", worktreePath, ref]);
  }

  async remove(worktreePath: string): Promise<void> {
    await execFilePromise("git", ["worktree", "remove", "--force", worktreePath]);
  }

  async offerMerge(projectRoot: string, worktreePath: string): Promise<string> {
    return `Review changes in ${worktreePath}, then merge from ${projectRoot} with git cherry-pick or git merge after approval.`;
  }
}

async function execFilePromise(command: string, args: readonly string[]): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    execFile(command, [...args], (error) => (error ? reject(error) : resolve()));
  });
}
