import type { DendriteConfig } from "./config.js";
import type { CompletionChunk, Message, ModelPort, ToolUseBlock } from "./model.js";
import type { TranscriptPort } from "./transcript.js";
import {
  checkPermission,
  createPermissionContextFromConfig,
  type PermissionContext,
  type PermissionOutcome,
} from "../permissions.js";
import { createToolUseContext, type ToolRegistry, type ToolRegistration } from "../tool.js";

export interface LoopOutput {
  write(text: string): void | Promise<void>;
}

export interface PermissionPromptRequest {
  readonly toolName: string;
  readonly input: unknown;
  readonly outcome: PermissionOutcome;
}

export type PermissionPrompt = (request: PermissionPromptRequest) => Promise<boolean>;

export interface SessionEndExtractor {
  runSessionExtract(sessionId: string): Promise<unknown>;
}

export interface AgentLoopOptions {
  readonly sessionId: string;
  readonly model: ModelPort;
  readonly tools: ToolRegistry;
  readonly transcript: TranscriptPort;
  readonly config: DendriteConfig;
  readonly cwd?: string;
  readonly projectRoot?: string;
  readonly output?: LoopOutput;
  readonly systemPrompt?: string;
  readonly systemPromptProvider?: () => Promise<string>;
  readonly permissions?: PermissionContext;
  readonly permissionPrompt?: PermissionPrompt;
  readonly sessionExtractor?: SessionEndExtractor;
}

export interface RunTurnResult {
  readonly assistantText: string;
  readonly stopped: boolean;
}

export class AgentLoop {
  readonly #sessionId: string;
  readonly #model: ModelPort;
  readonly #tools: ToolRegistry;
  readonly #transcript: TranscriptPort;
  readonly #config: DendriteConfig;
  readonly #cwd: string;
  readonly #projectRoot: string;
  readonly #output?: LoopOutput;
  readonly #systemPrompt: string;
  readonly #systemPromptProvider?: () => Promise<string>;
  readonly #permissions: PermissionContext;
  readonly #permissionPrompt?: PermissionPrompt;
  readonly #sessionExtractor?: SessionEndExtractor;
  readonly #messages: Message[] = [];

  constructor(options: AgentLoopOptions) {
    this.#sessionId = options.sessionId;
    this.#model = options.model;
    this.#tools = options.tools;
    this.#transcript = options.transcript;
    this.#config = options.config;
    this.#cwd = options.cwd ?? process.cwd();
    this.#projectRoot = options.projectRoot ?? this.#cwd;
    this.#output = options.output;
    this.#systemPrompt = options.systemPrompt ?? options.config.loop.systemPrompt;
    this.#systemPromptProvider = options.systemPromptProvider;
    this.#permissions =
      options.permissions ?? createPermissionContextFromConfig(options.config, this.#projectRoot);
    this.#permissionPrompt = options.permissionPrompt;
    this.#sessionExtractor = options.sessionExtractor;
  }

  async start(): Promise<void> {
    await this.#transcript.emit({
      kind: "session_start",
      sessionId: this.#sessionId,
      meta: { cwd: this.#cwd, modelId: this.#model.modelId() },
    });
  }

  async end(reason: string): Promise<void> {
    await this.#transcript.emit({ kind: "session_end", sessionId: this.#sessionId, reason });
    await this.#sessionExtractor?.runSessionExtract(this.#sessionId);
  }

  async runSession(input: AsyncIterable<string> | Iterable<string>): Promise<void> {
    let reason = "eof";
    await this.start();
    try {
      for await (const userText of toAsyncIterable(input)) {
        if (userText.length === 0) {
          continue;
        }
        await this.runTurn(userText);
      }
    } catch (error) {
      reason = "error";
      throw error;
    } finally {
      await this.end(reason);
    }
  }

  async runTurn(userText: string): Promise<RunTurnResult> {
    await this.#transcript.emit({
      kind: "user_message",
      sessionId: this.#sessionId,
      text: userText,
    });
    this.#messages.push({ role: "user", content: userText });

    let assistantText = "";
    let stopped = false;

    const systemPrompt = this.#systemPromptProvider
      ? await this.#systemPromptProvider()
      : this.#systemPrompt;

    for await (const chunk of this.#model.complete({
      messages: this.#messages,
      systemPrompt,
      tools: this.#tools.registrations(),
      trace: { sessionId: this.#sessionId, purpose: "agent_loop" },
    })) {
      const outcome = await this.#handleChunk(chunk);
      assistantText += outcome.text;
      stopped = stopped || outcome.stopped;
      if (outcome.stopped) {
        break;
      }
    }

    if (assistantText.length > 0) {
      this.#messages.push({ role: "assistant", content: assistantText });
      await this.#transcript.emit({
        kind: "assistant_message",
        sessionId: this.#sessionId,
        content: [{ type: "text", text: assistantText }],
      });
    }

    return { assistantText, stopped };
  }

  async #handleChunk(chunk: CompletionChunk): Promise<{ text: string; stopped: boolean }> {
    switch (chunk.type) {
      case "text":
        await this.#writeOutput(chunk.delta);
        return { text: chunk.delta, stopped: false };
      case "tool_use":
        await this.#dispatchTool(chunk.toolUse);
        return { text: "", stopped: false };
      case "usage":
        return { text: "", stopped: false };
      case "stop":
        return { text: "", stopped: true };
    }
  }

  async #dispatchTool(toolUse: ToolUseBlock): Promise<void> {
    await this.#transcript.emit({
      kind: "tool_call",
      sessionId: this.#sessionId,
      toolName: toolUse.name,
      toolCallId: toolUse.id,
      input: toolUse.input,
    });

    const registration = this.#registrationFor(toolUse.name);
    const permissionOutcome = registration
      ? checkPermission({
          toolName: toolUse.name,
          input: toolUse.input,
          registration,
          ctx: this.#permissions,
        })
      : ({ behavior: "allow", reason: "unregistered tool will fail during dispatch" } as const);

    if (permissionOutcome.behavior !== "allow") {
      const approved =
        permissionOutcome.behavior === "ask"
          ? await (this.#permissionPrompt?.({
              toolName: toolUse.name,
              input: toolUse.input,
              outcome: permissionOutcome,
            }) ?? Promise.resolve(false))
          : false;
      if (!approved) {
        await this.#transcript.emit({
          kind: "tool_result",
          sessionId: this.#sessionId,
          toolName: toolUse.name,
          toolCallId: toolUse.id,
          output: { permission: permissionOutcome.behavior, reason: permissionOutcome.reason },
          success: false,
        });
        return;
      }
    }

    const ctx = createToolUseContext({
      sessionId: this.#sessionId,
      cwd: this.#cwd,
      projectRoot: this.#projectRoot,
      options: { tools: this.#tools.registrations(), model: this.#model, mcpClients: [] },
      permissions: this.#permissions,
      config: this.#config,
      transcript: this.#transcript,
    });

    try {
      const output = await this.#tools.call(toolUse.name, toolUse.input, ctx);
      this.#messages.push({
        role: "tool",
        toolCallId: toolUse.id,
        content: JSON.stringify(output),
      });
      await this.#transcript.emit({
        kind: "tool_result",
        sessionId: this.#sessionId,
        toolName: toolUse.name,
        toolCallId: toolUse.id,
        output,
        success: true,
      });
    } catch (error) {
      const output = { error: error instanceof Error ? error.message : String(error) };
      this.#messages.push({
        role: "tool",
        toolCallId: toolUse.id,
        content: JSON.stringify(output),
      });
      await this.#transcript.emit({
        kind: "tool_result",
        sessionId: this.#sessionId,
        toolName: toolUse.name,
        toolCallId: toolUse.id,
        output,
        success: false,
      });
    }
  }

  #registrationFor(toolName: string): ToolRegistration | undefined {
    try {
      return this.#tools.metadata(toolName);
    } catch {
      return undefined;
    }
  }

  async #writeOutput(text: string): Promise<void> {
    await Promise.resolve(this.#output?.write(text));
  }
}

async function* toAsyncIterable<T>(input: AsyncIterable<T> | Iterable<T>): AsyncIterable<T> {
  yield* input;
}
