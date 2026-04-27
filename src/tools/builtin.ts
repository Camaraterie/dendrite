import { exec } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { SkillCatalog } from "../core/domain.js";
import { MemoryStore, type MemoryScope } from "../core/memory.js";
import { ToolRegistry, type Tool, type ToolRegistration, type ToolUseContext } from "../tool.js";

export const readFileRegistration: ToolRegistration = {
  name: "read_file",
  inputSchema: {
    type: "object",
    required: ["path"],
    properties: { path: { type: "string" } },
  },
  readOnly: true,
  formatDescription: (input) => `Read ${describeField(input, "path")}`,
  formatUserFacingName: () => "Read file",
};

export const writeFileRegistration: ToolRegistration = {
  name: "write_file",
  inputSchema: {
    type: "object",
    required: ["path", "content"],
    properties: { path: { type: "string" }, content: { type: "string" } },
  },
  readOnly: false,
  formatDescription: (input) => `Write ${describeField(input, "path")}`,
  formatUserFacingName: () => "Write file",
};

export const runCommandRegistration: ToolRegistration = {
  name: "run_command",
  inputSchema: {
    type: "object",
    required: ["command"],
    properties: { command: { type: "string" } },
  },
  readOnly: false,
  formatDescription: (input) => `Run ${describeField(input, "command")}`,
  formatUserFacingName: () => "Run command",
};

export const memoryReadRegistration: ToolRegistration = {
  name: "memory_read",
  inputSchema: {
    type: "object",
    required: ["scope", "path"],
    properties: {
      scope: { type: "string", enum: ["global", "project"] },
      path: { type: "string" },
    },
  },
  readOnly: true,
  formatDescription: (input) =>
    `Read memory ${describeField(input, "scope")}:${describeField(input, "path")}`,
  formatUserFacingName: () => "Read memory",
};

export const skillRunRegistration: ToolRegistration = {
  name: "skill_run",
  inputSchema: {
    type: "object",
    required: ["name"],
    properties: {
      name: { type: "string" },
      inputs: { type: "object" },
    },
  },
  readOnly: true,
  formatDescription: (input) => `Run skill ${describeField(input, "name")}`,
  formatUserFacingName: () => "Run skill",
};

export class ReadFileTool implements Tool {
  async call(input: unknown, ctx: ToolUseContext): Promise<string> {
    const rawPath = requireStringField(input, "path", "read_file");
    const filePath = resolveToolPath(rawPath, ctx);
    try {
      const content = await readFile(filePath, "utf8");
      ctx.readFileState.set(filePath, { content, timestamp: Date.now() });
      return content;
    } catch (error) {
      throw new Error(`read_file failed for ${filePath}: ${errorMessage(error)}`);
    }
  }
}

export class WriteFileTool implements Tool {
  async call(input: unknown, ctx: ToolUseContext): Promise<{ path: string; bytesWritten: number }> {
    const rawPath = requireStringField(input, "path", "write_file");
    const content = requireStringField(input, "content", "write_file");
    const filePath = resolveToolPath(rawPath, ctx);
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, content, "utf8");
    return { path: filePath, bytesWritten: Buffer.byteLength(content, "utf8") };
  }
}

export interface RunCommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export class RunCommandTool implements Tool {
  async call(input: unknown, ctx: ToolUseContext): Promise<RunCommandResult> {
    const command = requireStringField(input, "command", "run_command");
    return await runCommand(command, ctx.cwd, ctx.abortController.signal);
  }
}

export class MemoryReadTool implements Tool {
  readonly #memoryStore: MemoryStore;

  constructor(memoryStore: MemoryStore) {
    this.#memoryStore = memoryStore;
  }

  async call(
    input: unknown,
    _ctx: ToolUseContext,
  ): Promise<{ path: string; type: string; body: string }> {
    const scope = requireMemoryScope(input);
    const relativePath = requireStringField(input, "path", "memory_read");
    const memory = await this.#memoryStore.loadMemoryFile(scope, relativePath);
    return { path: memory.relativePath, type: memory.type, body: memory.body };
  }
}

export class SkillRunTool implements Tool {
  readonly #catalog: SkillCatalog;

  constructor(catalog: SkillCatalog) {
    this.#catalog = catalog;
  }

  async call(input: unknown, _ctx: ToolUseContext): Promise<unknown> {
    const name = requireStringField(input, "name", "skill_run");
    const expansion = await this.#catalog.expand(name);
    return { ...expansion, inputs: isRecord(input) ? (input.inputs ?? {}) : {} };
  }
}

export interface BuiltinToolOptions {
  readonly dendriteHome?: string;
  readonly projectName?: string;
  readonly memoryStore?: MemoryStore;
  readonly domainsDir?: string;
  readonly domainName?: string;
  readonly skillCatalog?: SkillCatalog;
}

export function registerBuiltinTools(
  registry = new ToolRegistry(),
  options: BuiltinToolOptions = {},
): ToolRegistry {
  const memoryStore = options.memoryStore ?? new MemoryStore(options);
  const skillCatalog =
    options.skillCatalog ??
    new SkillCatalog({
      domainsDir: options.domainsDir ?? "domains",
      domainName: options.domainName ?? "base",
    });
  registry.register(readFileRegistration, new ReadFileTool());
  registry.register(writeFileRegistration, new WriteFileTool());
  registry.register(runCommandRegistration, new RunCommandTool());
  registry.register(memoryReadRegistration, new MemoryReadTool(memoryStore));
  registry.register(skillRunRegistration, new SkillRunTool(skillCatalog));
  return registry;
}

export function createBuiltinToolRegistry(options: BuiltinToolOptions = {}): ToolRegistry {
  return registerBuiltinTools(new ToolRegistry(), options);
}

function resolveToolPath(rawPath: string, ctx: ToolUseContext): string {
  return path.isAbsolute(rawPath) ? path.normalize(rawPath) : path.resolve(ctx.cwd, rawPath);
}

function requireStringField(input: unknown, field: string, toolName: string): string {
  if (!isRecord(input) || typeof input[field] !== "string") {
    throw new Error(`${toolName} expects input.${field} to be a string`);
  }
  return input[field];
}

function describeField(input: unknown, field: string): string {
  if (isRecord(input) && typeof input[field] === "string") {
    return input[field];
  }
  return `<${field}>`;
}

function requireMemoryScope(input: unknown): MemoryScope {
  const scope = requireStringField(input, "scope", "memory_read");
  if (scope !== "global" && scope !== "project") {
    throw new Error("memory_read expects input.scope to be 'global' or 'project'");
  }
  return scope;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function runCommand(
  command: string,
  cwd: string,
  signal?: AbortSignal,
): Promise<RunCommandResult> {
  return await new Promise<RunCommandResult>((resolve, reject) => {
    exec(command, { cwd, signal, maxBuffer: 10 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error?.name === "AbortError") {
        reject(error);
        return;
      }

      resolve({
        stdout,
        stderr,
        exitCode: typeof error?.code === "number" ? error.code : error ? 1 : 0,
      });
    });
  });
}
