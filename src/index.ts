#!/usr/bin/env node
import path from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

import {
  FrozenBundleRuntime,
  bakeDomain,
  diffBundles,
  initFromBundle,
  loadBundle,
} from "./bake.js";
import { loadConfig, type PermissionMode } from "./core/config.js";
import { AgentLoop } from "./core/loop.js";
import { MemoryStore } from "./core/memory.js";
import { OpenAICompatibleModelPort } from "./core/model.js";
import { assembleSystemPrompt } from "./core/prompt.js";
import { resolveProject } from "./core/project.js";
import { createSessionId, FileTranscript } from "./core/transcript.js";
import { SessionExtractor } from "./dream.js";
import { EvalResultWriter, EvalRunner, runEvalCommand } from "./eval.js";
import { startEvolutionDashboardStub } from "./evolution.js";
import { Judge } from "./judge.js";
import { createPermissionContextFromConfig } from "./permissions.js";
import { TaskGraphStore } from "./task_graph.js";
import { TeamRuntime, renderTeamState } from "./team.js";
import { createBuiltinToolRegistry } from "./tools/builtin.js";

export const version = "0.0.0";

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const args = parseCliArgs(argv);
  const config = await loadConfig();
  if (args.bakeDomain) {
    const bundle = await bakeDomain({
      domain: args.bakeDomain,
      outFile: args.outFile ?? `${args.bakeDomain}.bundle.yaml`,
    });
    console.log(`baked ${bundle.metadata.name} ${bundle.metadata.hash}`);
    return;
  }
  if (args.serveBundle) {
    const runtime = new FrozenBundleRuntime(await loadBundle(args.serveBundle));
    console.log(runtime.systemPrompt());
    return;
  }
  if (args.initFrom) {
    await initFromBundle(args.initFrom, process.cwd());
    console.log(`initialized from ${args.initFrom}`);
    return;
  }
  if (args.diffBundles) {
    console.log(await diffBundles(args.diffBundles[0], args.diffBundles[1]));
    return;
  }
  const project = await resolveProject({ defaultDomain: config.domain.default });
  const domainName = args.domain ?? project.entry.default_domain ?? config.domain.default;
  const transcript = new FileTranscript({ projectName: project.name });
  if (args.resumeSessionId) {
    await resumeSession(args.resumeSessionId, transcript);
    return;
  }
  const sessionId = createSessionId();
  const model = new OpenAICompatibleModelPort({
    baseUrl: process.env.LMSTUDIO_URL ?? config.model.baseUrl,
    apiKey: process.env.LMSTUDIO_API_KEY ?? config.model.apiKey,
    model: process.env.LMSTUDIO_MODEL ?? config.model.modelId,
    contextWindow: config.model.contextWindow,
  });
  if (args.evolveDashboard) {
    await startEvolutionDashboardStub(3849);
    console.log("evolution dashboard stub listening on http://127.0.0.1:3849");
    return;
  }
  if (args.evalTarget || args.evalAll) {
    const runner = new EvalRunner(new Judge(model), {
      run: async (testCase) => ({ text: testCase.task }),
    });
    const results = await runEvalCommand({
      target: args.evalTarget,
      all: args.evalAll,
      runner,
      writer: new EvalResultWriter(),
    });
    for (const result of results) {
      console.log(`${result.artifactPath}: ${result.score.toFixed(3)}`);
    }
    return;
  }
  const tools = createBuiltinToolRegistry({
    projectName: project.name,
    domainsDir: path.join(process.cwd(), "domains"),
    domainName,
  });
  const permissions = createPermissionContextFromConfig(config, process.cwd(), {
    projectName: project.name,
  });
  const memoryStore = new MemoryStore({ projectName: project.name });
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  const loop = new AgentLoop({
    sessionId,
    model,
    tools,
    transcript,
    config,
    permissions,
    sessionExtractor: new SessionExtractor({ transcript, model, memoryStore }),
    systemPromptProvider: async () =>
      (
        await assembleSystemPrompt({
          repoRoot: process.cwd(),
          cwd: process.cwd(),
          domainName,
          projectName: project.name,
        })
      ).text,
    permissionPrompt: async ({ toolName, outcome }) => {
      return await askPermission(rl, toolName, outcome.reason ?? "permission required");
    },
    output: {
      write: (text) => {
        process.stdout.write(text);
      },
    },
  });
  let reason = "eof";
  rl.on("SIGINT", () => {
    reason = "sigint";
    rl.close();
  });

  await loop.start();
  try {
    rl.setPrompt(formatPrompt(config.loop.promptLabel, permissions.mode));
    rl.prompt();
    for await (const line of rl) {
      const trimmed = line.trim();
      if (trimmed === "/exit" || trimmed === "/quit") {
        reason = "user_exit";
        break;
      }
      if (trimmed.startsWith("/mode")) {
        handleModeCommand(trimmed, permissions);
        rl.setPrompt(formatPrompt(config.loop.promptLabel, permissions.mode));
        rl.prompt();
        continue;
      }
      await loop.runTurn(line);
      process.stdout.write("\n");
      rl.setPrompt(formatPrompt(config.loop.promptLabel, permissions.mode));
      rl.prompt();
    }
  } finally {
    await loop.end(reason);
  }
}

interface CliArgs {
  readonly domain?: string;
  readonly resumeSessionId?: string;
  readonly evalTarget?: string;
  readonly evalAll?: boolean;
  readonly evolveDashboard?: boolean;
  readonly bakeDomain?: string;
  readonly outFile?: string;
  readonly serveBundle?: string;
  readonly initFrom?: string;
  readonly diffBundles?: readonly [string, string];
}

function parseCliArgs(argv: readonly string[]): CliArgs {
  const parsed: {
    domain?: string;
    resumeSessionId?: string;
    evalTarget?: string;
    evalAll?: boolean;
    evolveDashboard?: boolean;
    bakeDomain?: string;
    outFile?: string;
    serveBundle?: string;
    initFrom?: string;
    diffBundles?: readonly [string, string];
  } = {};
  const command = argv[0];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "bake" || arg === "serve" || arg === "init" || arg === "evolve" || arg === "eval") {
      continue;
    }
    if (arg === "diff") {
      if (argv[index + 1] && argv[index + 2]) {
        parsed.diffBundles = [argv[index + 1], argv[index + 2]];
      }
      break;
    }
    if (arg === "--domain") {
      parsed.domain = argv[index + 1];
      if (command === "bake") parsed.bakeDomain = argv[index + 1];
      index += 1;
      continue;
    }
    if (arg?.startsWith("--domain=")) {
      parsed.domain = arg.slice("--domain=".length);
      if (command === "bake") parsed.bakeDomain = parsed.domain;
      continue;
    }
    if (arg === "--out") {
      parsed.outFile = argv[index + 1];
      index += 1;
      continue;
    }
    if (arg === "--bundle") {
      parsed.serveBundle = argv[index + 1];
      index += 1;
      continue;
    }
    if (arg === "--from") {
      parsed.initFrom = argv[index + 1];
      index += 1;
      continue;
    }
    if (arg === "--dashboard") {
      parsed.evolveDashboard = true;
      continue;
    }
    if (arg === "--target") {
      parsed.evalTarget = argv[index + 1];
      index += 1;
      continue;
    }
    if (arg === "--all") {
      parsed.evalAll = true;
      continue;
    }
    if (arg === "resume") {
      parsed.resumeSessionId = argv[index + 1];
      index += 1;
    }
  }
  return parsed;
}

async function resumeSession(sessionId: string, transcript: FileTranscript): Promise<void> {
  try {
    const graph = await new TaskGraphStore(transcript).load(sessionId);
    console.log(`resumed task graph ${graph.id}: ${graph.tasks.length} task(s)`);
    return;
  } catch {
    // A session may have a team without an active DAG.
  }
  const team = await new TeamRuntime(transcript).resume(sessionId);
  console.log(renderTeamState(team));
}

function formatPrompt(basePrompt: string, mode: PermissionMode): string {
  return `[${mode}] ${basePrompt}`;
}

function handleModeCommand(command: string, permissions: { mode: PermissionMode }): void {
  const [, requestedMode] = command.split(/\s+/u);
  if (!requestedMode) {
    console.log(`mode: ${permissions.mode}`);
    return;
  }
  if (!isPermissionMode(requestedMode)) {
    console.log("usage: /mode default|plan|acceptEdits|auto|supervised");
    return;
  }
  permissions.mode = requestedMode;
  console.log(`mode: ${permissions.mode}`);
}

function isPermissionMode(value: string): value is PermissionMode {
  return ["default", "plan", "acceptEdits", "auto", "supervised"].includes(value);
}

async function askPermission(
  rl: ReturnType<typeof createInterface>,
  toolName: string,
  reason: string,
): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    rl.question(`\nAllow ${toolName}? ${reason} [y/N] `, (answer) => {
      resolve(/^(y|yes)$/iu.test(answer.trim()));
    });
  });
}

const invokedPath = process.argv[1] ? pathToFileURL(process.argv[1]).href : undefined;
if (invokedPath === import.meta.url) {
  void main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
