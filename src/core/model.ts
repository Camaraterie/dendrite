import type { ToolRegistration } from "../tool.js";

export type MessageRole = "system" | "user" | "assistant" | "tool";

export interface Message {
  readonly role: MessageRole;
  readonly content: string;
  readonly name?: string;
  readonly toolCallId?: string;
}

export interface ToolUseBlock {
  readonly id: string;
  readonly name: string;
  readonly input: unknown;
}

export interface CompletionUsage {
  readonly input: number;
  readonly output: number;
  readonly cacheRead?: number;
  readonly cacheCreate?: number;
}

export type CompletionChunk =
  | { readonly type: "text"; readonly delta: string }
  | { readonly type: "tool_use"; readonly toolUse: ToolUseBlock }
  | { readonly type: "stop"; readonly reason?: string }
  | { readonly type: "usage"; readonly usage: CompletionUsage };

export interface CompletionRequest {
  readonly messages: readonly Message[];
  readonly systemPrompt?: string;
  readonly tools?: readonly ToolRegistration[];
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly abort?: AbortSignal;
  readonly trace?: { readonly sessionId: string; readonly purpose: string };
}

export interface ModelPort {
  complete(req: CompletionRequest): AsyncIterable<CompletionChunk>;
  count(text: string): number;
  modelId(): string;
  contextWindow(): number;
}

export interface MockModelOptions {
  readonly modelId?: string;
  readonly contextWindow?: number;
}

export class MockModelPort implements ModelPort {
  readonly requests: CompletionRequest[] = [];
  readonly #scripts: CompletionChunk[][];
  readonly #modelId: string;
  readonly #contextWindow: number;

  constructor(
    scripts: readonly (readonly CompletionChunk[])[] = [],
    options: MockModelOptions = {},
  ) {
    this.#scripts = scripts.map((script) => [...script]);
    this.#modelId = options.modelId ?? "mock-model";
    this.#contextWindow = options.contextWindow ?? 128_000;
  }

  script(chunks: readonly CompletionChunk[]): this {
    this.#scripts.push([...chunks]);
    return this;
  }

  async *complete(req: CompletionRequest): AsyncIterable<CompletionChunk> {
    this.requests.push(req);
    const script = this.#scripts.shift();
    if (!script) {
      throw new Error("MockModelPort has no scripted completion remaining");
    }

    for (const chunk of script) {
      if (req.abort?.aborted) {
        throw new Error("Completion aborted");
      }
      yield chunk;
    }
  }

  count(text: string): number {
    return countDeterministicTokens(text);
  }

  modelId(): string {
    return this.#modelId;
  }

  contextWindow(): number {
    return this.#contextWindow;
  }
}

export interface OpenAICompatibleModelOptions {
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly model: string;
  readonly contextWindow?: number;
}

export class OpenAICompatibleModelPort implements ModelPort {
  readonly #baseUrl: string;
  readonly #apiKey?: string;
  readonly #model: string;
  readonly #contextWindow: number;

  constructor(options: OpenAICompatibleModelOptions) {
    this.#baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.#apiKey = options.apiKey;
    this.#model = options.model;
    this.#contextWindow = options.contextWindow ?? 128_000;
  }

  async *complete(req: CompletionRequest): AsyncIterable<CompletionChunk> {
    const response = await fetch(`${this.#baseUrl}/chat/completions`, {
      method: "POST",
      headers: this.#headers(),
      body: JSON.stringify({
        model: this.#model,
        messages: toOpenAIMessages(req),
        tools: req.tools?.map(toOpenAITool),
        temperature: req.temperature,
        max_tokens: req.maxTokens,
        stream: false,
      }),
      signal: req.abort,
    });

    if (!response.ok) {
      const detail = await response.text();
      throw new Error(
        `Model request failed (${response.status} ${response.statusText})${
          detail.length > 0 ? `: ${detail}` : ""
        }`,
      );
    }

    const data = (await response.json()) as OpenAIChatResponse;
    const choice = data.choices?.[0];
    const message = choice?.message;

    if (typeof message?.content === "string" && message.content.length > 0) {
      yield { type: "text", delta: message.content };
    }

    for (const toolCall of message?.tool_calls ?? []) {
      if (toolCall.type !== "function") {
        continue;
      }
      yield {
        type: "tool_use",
        toolUse: {
          id: toolCall.id,
          name: toolCall.function.name,
          input: parseToolArguments(toolCall.function.arguments),
        },
      };
    }

    if (data.usage) {
      yield {
        type: "usage",
        usage: {
          input: data.usage.prompt_tokens ?? 0,
          output: data.usage.completion_tokens ?? 0,
        },
      };
    }

    yield { type: "stop", reason: choice?.finish_reason };
  }

  count(text: string): number {
    return countDeterministicTokens(text);
  }

  modelId(): string {
    return this.#model;
  }

  contextWindow(): number {
    return this.#contextWindow;
  }

  #headers(): HeadersInit {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.#apiKey) {
      headers.authorization = `Bearer ${this.#apiKey}`;
    }
    return headers;
  }
}

interface OpenAIChatResponse {
  readonly choices?: readonly OpenAIChoice[];
  readonly usage?: {
    readonly prompt_tokens?: number;
    readonly completion_tokens?: number;
  };
}

interface OpenAIChoice {
  readonly finish_reason?: string;
  readonly message?: {
    readonly content?: string | null;
    readonly tool_calls?: readonly OpenAIToolCall[];
  };
}

interface OpenAIToolCall {
  readonly id: string;
  readonly type: string;
  readonly function: {
    readonly name: string;
    readonly arguments: string;
  };
}

function toOpenAIMessages(req: CompletionRequest): Array<Record<string, string>> {
  const messages: Array<Record<string, string>> = [];
  if (req.systemPrompt) {
    messages.push({ role: "system", content: req.systemPrompt });
  }

  for (const message of req.messages) {
    const openAiMessage: Record<string, string> = {
      role: message.role,
      content: message.content,
    };
    if (message.name) {
      openAiMessage.name = message.name;
    }
    if (message.toolCallId) {
      openAiMessage.tool_call_id = message.toolCallId;
    }
    messages.push(openAiMessage);
  }
  return messages;
}

function toOpenAITool(tool: ToolRegistration): Record<string, unknown> {
  return {
    type: "function",
    function: {
      name: tool.name,
      description: tool.formatDescription({}),
      parameters: tool.inputSchema,
    },
  };
}

function parseToolArguments(argumentsJson: string): unknown {
  if (argumentsJson.trim().length === 0) {
    return {};
  }

  try {
    return JSON.parse(argumentsJson) as unknown;
  } catch {
    return argumentsJson;
  }
}

export function countDeterministicTokens(text: string): number {
  return text.match(/[\p{L}\p{N}_]+|[^\s]/gu)?.length ?? 0;
}
