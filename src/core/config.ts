import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import { parseDocument } from "yaml";

export type PermissionMode = "default" | "plan" | "acceptEdits" | "auto" | "supervised";

export interface DendriteConfig {
  readonly model: {
    readonly provider: "lmstudio" | "openai-compatible" | "mock";
    readonly baseUrl: string;
    readonly apiKey?: string;
    readonly modelId: string;
    readonly contextWindow: number;
  };
  readonly loop: {
    readonly systemPrompt: string;
    readonly promptLabel: string;
  };
  readonly tools: {
    readonly enabled: readonly string[];
  };
  readonly permissions: {
    readonly mode: PermissionMode;
    readonly rules: {
      readonly allow: readonly string[];
      readonly deny: readonly string[];
    };
  };
  readonly domain: {
    readonly default: string;
  };
}

export const DEFAULT_CONFIG = {
  model: {
    provider: "lmstudio",
    baseUrl: "http://localhost:1234/v1",
    modelId: "local-model",
    contextWindow: 128_000,
  },
  loop: {
    systemPrompt: "You are Dendrite, a helpful agent harness. Be concise and auditable.",
    promptLabel: "$ ▎",
  },
  tools: {
    enabled: ["read_file", "write_file", "run_command"],
  },
  permissions: {
    mode: "default",
    rules: {
      allow: [],
      deny: [],
    },
  },
  domain: {
    default: "base",
  },
} as const satisfies DendriteConfig;

export interface LoadConfigOptions {
  readonly userConfigPath?: string;
  readonly projectConfigPath?: string;
  readonly projectRoot?: string;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export async function loadConfig(options: LoadConfigOptions = {}): Promise<DendriteConfig> {
  const projectRoot = options.projectRoot ?? process.cwd();
  const userConfigPath = options.userConfigPath ?? path.join(homedir(), ".dendrite", "config.yaml");
  const projectConfigPath =
    options.projectConfigPath ?? path.join(projectRoot, "harness.config.yaml");

  const userConfig = await readYamlFile(userConfigPath);
  const projectConfig = await readYamlFile(projectConfigPath);

  return mergeConfig(DEFAULT_CONFIG, userConfig, projectConfig);
}

async function readYamlFile(filePath: string): Promise<Record<string, unknown> | undefined> {
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }

  const doc = parseDocument(text, { prettyErrors: false });
  if (doc.errors.length > 0) {
    const first = doc.errors[0]!;
    throw new ConfigError(
      `Failed to parse YAML in ${filePath}${formatYamlLocation(first, text)}: ${first.message}`,
    );
  }

  const value = doc.toJSON();
  if (value === null) {
    return {};
  }
  if (!isRecord(value)) {
    throw new ConfigError(`Config file ${filePath} must contain a YAML object at the top level`);
  }
  return value;
}

function mergeConfig(
  defaults: DendriteConfig,
  userConfig: Record<string, unknown> | undefined,
  projectConfig: Record<string, unknown> | undefined,
): DendriteConfig {
  const merged = mergeObjects(
    mergeObjects(defaults as unknown as Record<string, unknown>, userConfig ?? {}),
    projectConfig ?? {},
  );
  return merged as unknown as DendriteConfig;
}

function mergeObjects(
  base: Record<string, unknown>,
  overlay: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(overlay)) {
    const existing = result[key];
    if (
      isRecord(existing) &&
      isRecord(value) &&
      !Array.isArray(existing) &&
      !Array.isArray(value)
    ) {
      result[key] = mergeObjects(existing, value);
    } else {
      result[key] = value;
    }
  }
  return result;
}

function formatYamlLocation(
  error: {
    readonly linePos?: readonly { readonly line: number; readonly col: number }[];
    readonly pos?: readonly number[];
  },
  source: string,
): string {
  const linePos = error.linePos?.[0];
  if (linePos) {
    return ` at line ${linePos.line}, column ${linePos.col}`;
  }

  const offset = error.pos?.[0];
  if (typeof offset === "number") {
    const { line, column } = offsetToLineColumn(source, offset);
    return ` at line ${line}, column ${column}`;
  }

  return "";
}

function offsetToLineColumn(source: string, offset: number): { line: number; column: number } {
  const prefix = source.slice(0, offset);
  const lines = prefix.split(/\r\n|\r|\n/u);
  return { line: lines.length, column: (lines.at(-1)?.length ?? 0) + 1 };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
