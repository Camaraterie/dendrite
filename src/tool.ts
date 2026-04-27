export interface JSONSchema {
  readonly [key: string]: unknown;
}

export interface ToolRegistration {
  readonly name: string;
  readonly inputSchema: JSONSchema;
  readonly readOnly: boolean;
  readonly formatDescription: (input: unknown) => string;
  readonly formatUserFacingName?: (input: unknown) => string;
}

export interface ToolUseContextOptions {
  readonly tools: readonly ToolRegistration[];
  readonly model?: unknown;
  readonly mcpClients: readonly unknown[];
}

export interface ToolUseContext {
  readonly options: ToolUseContextOptions;
  readonly readFileState: Map<string, { content: string; timestamp: number }>;
  readonly abortController: AbortController;
  readonly sessionId: string;
  readonly cwd: string;
  readonly projectRoot: string;
  readonly agentId?: string;
  readonly permissions?: unknown;
  readonly config?: unknown;
  readonly transcript?: unknown;
  readonly hooks?: unknown;
}

export interface Tool {
  call(input: unknown, ctx: ToolUseContext): Promise<unknown>;
}

export interface RegisteredTool {
  readonly registration: ToolRegistration;
  readonly impl: Tool;
  call(input: unknown, ctx: ToolUseContext): Promise<unknown>;
}

export class ToolNotFoundError extends Error {
  constructor(name: string) {
    super(`Tool '${name}' is not registered`);
    this.name = "ToolNotFoundError";
  }
}

export class ToolRegistry {
  readonly #tools = new Map<string, RegisteredTool>();

  register(registration: ToolRegistration, impl: Tool): void {
    const name = registration.name.trim();
    if (name.length === 0) {
      throw new Error("Tool registration requires a non-empty name");
    }

    if (this.#tools.has(name)) {
      throw new Error(`Tool '${name}' is already registered`);
    }

    const normalizedRegistration = { ...registration, name };
    this.#tools.set(name, {
      registration: normalizedRegistration,
      impl,
      call: (input, ctx) => impl.call(input, ctx),
    });
  }

  get(name: string): RegisteredTool {
    const tool = this.#tools.get(name);
    if (!tool) {
      throw new ToolNotFoundError(name);
    }
    return tool;
  }

  has(name: string): boolean {
    return this.#tools.has(name);
  }

  list(): RegisteredTool[] {
    return Array.from(this.#tools.values());
  }

  registrations(): ToolRegistration[] {
    return this.list().map((tool) => tool.registration);
  }

  metadata(name: string): ToolRegistration {
    return this.get(name).registration;
  }

  async call(name: string, input: unknown, ctx: ToolUseContext): Promise<unknown> {
    return await this.get(name).call(input, ctx);
  }
}

export interface ToolUseContextOverrides extends Partial<
  Omit<ToolUseContext, "options" | "readFileState" | "abortController">
> {
  readonly options?: Partial<ToolUseContextOptions>;
  readonly readFileState?: Map<string, { content: string; timestamp: number }>;
  readonly abortController?: AbortController;
}

export function createToolUseContext(overrides: ToolUseContextOverrides = {}): ToolUseContext {
  return {
    options: {
      tools: overrides.options?.tools ?? [],
      model: overrides.options?.model,
      mcpClients: overrides.options?.mcpClients ?? [],
    },
    readFileState: overrides.readFileState ?? new Map(),
    abortController: overrides.abortController ?? new AbortController(),
    sessionId: overrides.sessionId ?? "test-session",
    cwd: overrides.cwd ?? process.cwd(),
    projectRoot: overrides.projectRoot ?? process.cwd(),
    agentId: overrides.agentId,
    permissions: overrides.permissions,
    config: overrides.config,
    transcript: overrides.transcript,
    hooks: overrides.hooks,
  };
}
