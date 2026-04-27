import { exec } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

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

export function registerBuiltinTools(registry = new ToolRegistry()): ToolRegistry {
  registry.register(readFileRegistration, new ReadFileTool());
  registry.register(writeFileRegistration, new WriteFileTool());
  registry.register(runCommandRegistration, new RunCommandTool());
  return registry;
}

export function createBuiltinToolRegistry(): ToolRegistry {
  return registerBuiltinTools(new ToolRegistry());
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
