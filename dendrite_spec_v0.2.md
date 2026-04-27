# Dendrite — Engineering Specification (v0.2)

> **Self-improving agent harness with eval-gated evolution and first-class observability**

```
Status:     DRAFT — supersedes dendrite_spec.md (v0.1) and dendrite_spec_addendum.md
Version:    0.2.0
Authors:    Chris (architect), with Claude (collaborator)
Date:       2026-04-27
Language:   TypeScript
License:    MIT
Format:     Implementable PRD — each section maps to vertical-slice phases (see §18)
```

This spec consolidates v0.1 + addendum, integrates research findings (Meta-Harness, Pi compaction, Claude Code agent teams, Claude Code AutoDream), and applies engineer-review feedback (transcript module, LLM port, collapsed module clusters, narrowed Tool interface, internalized evolution primitives). The two prior documents are kept for historical reference only; this is the canonical spec.

---

## Table of Contents

1. [Identity & Vision](#1-identity--vision)
2. [Design Principles](#2-design-principles)
3. [Architecture Overview](#3-architecture-overview)
4. [Core Interfaces](#4-core-interfaces)
5. [The Agent Loop](#5-the-agent-loop)
6. [Domains — the unit of specialization](#6-domains)
7. [Memory System](#7-memory-system)
8. [Dream — periodic memory maintenance](#8-dream)
9. [Compaction](#9-compaction)
10. [Subagents & Task Graphs (DAG)](#10-subagents--task-graphs)
11. [Agent Teams](#11-agent-teams)
12. [Hooks System](#12-hooks-system)
13. [Evolution Engine](#13-evolution-engine)
14. [Eval Philosophy](#14-eval-philosophy)
15. [Operating Modes](#15-operating-modes)
16. [Filesystem Layouts](#16-filesystem-layouts)
17. [Integration with the Cortex Portfolio](#17-integration-with-the-cortex-portfolio)
18. [Bootstrap Sequence — Vertical Slices](#18-bootstrap-sequence)
19. [Open Questions](#19-open-questions)

---

## 1. Identity & Vision

### 1.1 What Dendrite is

Dendrite is a self-improving TypeScript agent harness in which **~15% of the system is compiled runtime** (the agent loop, transcript module, LLM port, permission gatekeeper, eval runner, and evolution engine) and **~85% is evolvable markdown/YAML** (system prompts, skills, workflows, agent definitions, hooks, memories). The agent can mutate the 85%; the 15% is immutable and human-maintained.

Every evolvable artifact has co-located eval cases. Every mutation passes through a binary eval gate before being kept. Every action emits to a single transcript module that owns an organized, agent-navigable on-disk layout.

### 1.2 Where it sits

```
┌─────────────────────────────────────────────────────────┐
│  ★ CORTEX — Portfolio Control Plane                      │
│  (planning, routing, synthesis, registry of projects)    │
│  Dispatches into any tier below                          │
└────────────────────────┬────────────────────────────────┘
                         │ routes / dispatches
┌────────────────────────▼────────────────────────────────┐
│  Domain Applications                                     │
│  ┌──────────┐  ┌──────────┐  ┌──────────┐              │
│  │ Leaven   │  │ Sonar    │  │ CueR.ai  │              │
│  └────┬─────┘  └────┬─────┘  └────┬─────┘              │
├───────┼──────────────┼─────────────┼────────────────────┤
│  Knowledge & Memory                                      │
│  ┌──────────────┐  ┌────────────┐  ┌───────────┐       │
│  │ Memory Palace│  │ Engram     │  │ LLM Wiki  │       │
│  └──────┬───────┘  └─────┬─────┘  └─────┬─────┘       │
├─────────┼────────────────┼───────────────┼──────────────┤
│  Orchestration                                           │
│  ┌──────────┐  ┌──────────┐                             │
│  │ Scion    │  │ Thalamus │                             │
│  └────┬─────┘  └────┬─────┘                             │
├───────┼──────────────┼──────────────────────────────────┤
│  Execution Harnesses                                     │
│  ┌──────────────────────────┐  ┌────────────────────┐  │
│  │ ★ DENDRITE               │  │ Codex / Gemini     │  │
│  │   self-improving harness │  │ Headless           │  │
│  └──────────────────────────┘  └────────────────────┘  │
└─────────────────────────────────────────────────────────┘
```

Dendrite is **dual-positioned**: it is itself an execution harness (it runs agent loops with tools), and it consumes the knowledge & memory tier (its skills, prompts, and memories evolve via primitives derived from Engram and Sonar's learnings — without depending on those projects). It is also Chris's intended daily-driver harness, replacing interactive `claude` for most knowledge and engineering work over time.

### 1.3 Why "Dendrite"

From neuroscience: dendrites are the branching input structures of neurons. They grow new branches in response to learning (long-term potentiation), prune unused connections (synaptic pruning), and form the receiving surface where signals from other neurons are integrated. The metaphor maps cleanly:

- **Grow branches when learning** → skills and memories grow
- **Prune unused connections** → skill deprecation, memory pruning
- **Receive and integrate diverse signals** → harness receives tasks and integrates tools
- **Filesystem tree IS the agent's evolved interface** ("dendron" = tree, Greek)
- **Fits portfolio naming**: Cortex, Thalamus, Engram, Dendrite

### 1.4 Goals

**Primary goals:**
1. **Be Chris's daily driver** for knowledge and engineering work, with parity-or-better UX vs. `claude`
2. **Be programmatically callable** by Thalamus/Scion as an execution substrate
3. **Improve itself** via eval-gated evolution of its own markdown/YAML layer
4. **Produce auditable transcripts** that survive the failure modes Thalamus suffered

**Non-goals (v0.x):**
- Running outside a single user's machine (no multi-tenancy, no cloud)
- Replacing Cortex's portfolio control plane
- Replacing Engram's standalone evolution harness for projects that already use it
- Real-time collaboration / shared sessions across users

---

## 2. Design Principles

### P1: Thin runtime, fat config
~15% of the system is compiled TypeScript: the agent loop, transcript module, LLM port, permission gatekeeper, tool registry, eval runner, evolution engine. ~85% is evolvable markdown/YAML: system prompts, skills, workflows, agent definitions, hooks, memories, dream prompt. The agent can modify the 85%; the 15% requires human approval.

### P2: Everything evolvable is evaluable
Every artifact in the evolvable layer has co-located eval cases. If it can't be evaluated, it shouldn't be evolvable. Eval criteria are binary — answerable with YES or NO from examining a transcript. Rubric scoring is reserved for dimensional comparisons (e.g., compaction quality across 5 facets).

### P3: Evolution over engineering
When the agent encounters a novel situation, the first response is to write a skill (markdown), not a tool (compiled code). Skills graduate to tools only via the evolution ladder and verified need (5+ uses, stable interface, eval cases passing).

### P4: Context-by-reference, not context-by-copy
Subagents receive task manifests (goal, file index, constraints, success criteria), not full parent context. They gather their own context from the filesystem using their tools. This keeps subagent token cost bounded and matches the Claude Code teams pattern.

### P5: Single owner per concern (deep modules)
Following Ousterhout's principle: prefer modules with narrow interfaces hiding meaningful complexity. The transcript layout has one owner. The LLM port has one owner. Permission decisions have one owner. Subagent spawning has one owner. Evolution cycle has one owner. Resist splitting modules for tidiness when there's no real adapter variation to justify it.

### P6: Observable by default
Every event — tool call, hook firing, subagent turn, compaction, dream cycle, eval result — is captured by the transcript module and written to a predictable path. An agent or human can answer "what did the agent do, when, and why?" with one or two `read_file` calls. This is non-negotiable: it's the lesson from Thalamus's failure mode.

### P7: Discoverability over search
File structure, naming, and indexing are designed so that an agent can locate information without grep. Every directory holding state has an index file readable in one call. Names follow predictable conventions. If an organization requires search to navigate, it's the wrong organization.

---

## 3. Architecture Overview

### 3.1 Runtime core (compiled, agent cannot modify)

```
dendrite/
└── src/
    ├── core/
    │   ├── loop.ts              # Agent loop: message → API → parse → tool dispatch → repeat
    │   ├── config.ts            # Loader for harness.config.yaml + per-domain configs
    │   ├── prompt.ts            # Assembles system prompt from system_prompt/ + active domain
    │   ├── compact.ts           # Compaction orchestrator (tree-entry model, see §9)
    │   ├── transcript.ts        # ★ Single owner of ~/.dendrite/projects/<project>/sessions/<id>/
    │   └── model.ts             # ★ LLM port — one interface, multiple adapters
    │
    ├── tool.ts                  # Narrowed Tool interface (just call); registry holds metadata
    ├── permissions.ts           # ★ Structured gatekeeper: modes + pattern rules + path validation + command classification
    ├── subagent.ts              # Spawning, manifest building, tool whitelisting
    ├── eval.ts                  # Eval runner + loader + per-artifact result writer
    ├── judge.ts                 # LLM-based binary behavioral scoring (kept separate; 2+ callers)
    ├── evolution.ts             # Evolution cycle — primitives are private (see §13)
    ├── dream.ts                 # Two-tier memory maintenance (see §8)
    ├── hooks.ts                 # Hook event dispatch + handler runner
    │
    ├── tools/
    │   ├── builtin/             # read_file, write_file, run_command, grep, glob, list_dir, ...
    │   └── mcp.ts               # MCP tool integration (treats MCP tools as registered tools)
    │
    └── index.ts                 # CLI entry point
```

**Key changes from v0.1:**
- New `core/transcript.ts` — every observable event flows through one module that owns the on-disk layout
- New `core/model.ts` — every LLM call goes through one port (production HTTP adapter + test mock)
- `permissions/` cluster collapsed to `permissions.ts`
- `agents/` cluster collapsed to `subagent.ts`
- `eval/` cluster collapsed to `eval.ts`; `judge.ts` kept separate (2+ callers)
- `evolution/` cluster collapsed to `evolution.ts`; the 5 primitives (mutate/evaluate/judge/decide/analyze) are now private helpers, not public exports
- New `dream.ts` for memory maintenance
- `tool.ts` narrowed to `call(input, ctx)`; metadata moves to registry registration

### 3.2 Evolvable layer (markdown/YAML, agent CAN modify)

```
dendrite/
├── harness.config.yaml          # Loop config, default domain, tool pool, permissions
│
├── system_prompt/               # Modular prompt sections (base — applies to all domains)
│   ├── identity.md              # Who is this agent?
│   ├── capabilities.md          # What can it do?
│   ├── task_style.md            # How should it work? (evolvable)
│   ├── compaction_initial.md    # First-time compaction prompt (evolvable)
│   ├── compaction_update.md     # Subsequent compaction prompt (evolvable)
│   ├── dream_prompt.md          # Periodic memory consolidation prompt (evolvable)
│   ├── safety_rules.md          # ★ HUMAN-ONLY — not evolvable
│   └── environment.md           # Auto-generated per session (CWD, OS, git)
│
├── domains/                     # Specialization units (see §6)
│   ├── base/                    # Root domain — shared primitives
│   │   ├── domain.yaml          # No parent
│   │   ├── skills/
│   │   ├── prompts/
│   │   ├── agents/
│   │   ├── teams/
│   │   ├── hooks/
│   │   └── evals/
│   │
│   ├── engineering/             # extends: base
│   │   └── ...
│   │
│   ├── leaven/                  # extends: engineering
│   │   └── ...
│   │
│   └── research/                # extends: base
│       └── ...
│
└── evals/
    └── results/                 # Per-artifact eval logs (auto-generated)
        ├── summary.json         # Portfolio health dashboard
        └── <artifact_path>/
            ├── latest.json
            ├── history.jsonl
            └── weakness.md
```

The agent's view of the evolvable layer is intentionally tree-shaped and predictable. An agent answering "is the engineering domain healthy?" reads one file: `evals/results/domains/engineering/latest.json`.

---

## 4. Core Interfaces

### 4.1 Tool interface (narrowed)

```typescript
// src/tool.ts
interface Tool {
  call(input: unknown, ctx: ToolUseContext): Promise<unknown>;
}
```

Metadata moves to **registration time**, not the tool implementation:

```typescript
// src/tool.ts
interface ToolRegistration {
  name: string;
  inputSchema: JSONSchema;
  readOnly: boolean;
  formatDescription: (input: unknown) => string;
  formatUserFacingName?: (input: unknown) => string;
}

registry.register(registration: ToolRegistration, impl: Tool): void;
```

**Why narrow:** in v0.1, every Tool implemented `description`, `userFacingName`, `isReadOnly`, and `call`. Three of those four are metadata; presentation and permission classification leaked into every tool. The narrowed interface concentrates the work in `call` and moves metadata to one place where the renderer, the gatekeeper, and the evolver can all read it. MCP tools (which don't naturally expose `userFacingName`) plug in cleanly without wrapper boilerplate.

### 4.2 ToolUseContext

```typescript
interface ToolUseContext {
  options: {
    tools: ToolRegistration[];
    model: ModelPort;
    mcpClients: MCPClient[];
  };
  readFileState: Map<string, { content: string; timestamp: number }>;
  abortController: AbortController;
  agentId?: string;                 // undefined for root agent
  sessionId: string;                // ULID
  permissions: PermissionContext;
  config: DendriteConfig;
  transcript: TranscriptPort;       // every emitter writes through this
  hooks: HookDispatcher;
}
```

### 4.3 Permission outcome

```typescript
type PermissionOutcome =
  | { behavior: "allow"; reason?: string }
  | { behavior: "ask"; reason: string }
  | { behavior: "deny"; reason: string };

type PermissionMode = "default" | "plan" | "acceptEdits" | "auto" | "supervised";

interface PermissionContext {
  mode: PermissionMode;
  projectRoot: string;                         // resolved absolute path — file-write boundary
  rules: {
    allow: PermissionRule[];                    // checked after deny; first match wins
    deny: PermissionRule[];                     // checked first; first match wins
  };
}
```

**Permission modes** (inspired by Claude Code, adapted for Dendrite):

| Mode | Behavior |
|---|---|
| `default` | Ask user for writes and commands; reads auto-allowed |
| `plan` | Read-only — agent may read and propose but not write or execute |
| `acceptEdits` | Auto-allow file edits within `projectRoot`; still ask for commands |
| `auto` | Apply permission rules automatically; only ask when no rule matches |
| `supervised` | Ask for every tool call including reads (highest friction) |

`plan` mode is new vs. v0.1 and directly addresses the "think before acting" workflow. It maps to Claude Code's plan mode and Dendrite's `--plan` flag. When entering plan mode mid-session, the agent keeps full read access but all writes return `{ behavior: "deny", reason: "plan mode" }`.

### 4.3.1 Permission rules (pattern-based)

Rules match on **tool name + content pattern**, not just tool name. This is the load-bearing Claude Code adoption — it upgrades Dendrite from "ask for all writes" to "auto-allow writes I've been told are safe."

```typescript
interface PermissionRule {
  pattern: string;           // "tool_name" or "tool_name(content_pattern)"
  source: "config" | "domain" | "session"; // where this rule came from
}

// Pattern syntax:
// "read_file"                 → matches all read_file calls
// "run_command(git log:*)"    → matches run_command where input starts with "git log"
// "write_file(/src/**)"       → matches write_file where path is under /src/ (relative to project root)
// "write_file(//etc/**)"      → matches write_file where path is under /etc/ (absolute from filesystem root)
// "run_command(npm test:*)"   → matches run_command where command starts with "npm test"
```

**Rule sources** (2 sources, checked in priority order):
1. `harness.config.yaml` — project-level (higher priority)
2. `~/.dendrite/config.yaml` — user-level defaults

Domain-level rules from `domains/<name>/domain.yaml` merge into the project source. No enterprise policy layer in v0.x (non-goal: multi-tenancy).

```yaml
# harness.config.yaml
permissions:
  mode: default
  rules:
    allow:
      - "read_file"                      # all reads auto-allowed
      - "list_dir"
      - "grep_search"
      - "run_command(git log:*)"
      - "run_command(git status)"
      - "run_command(git diff:*)"
      - "run_command(npm test:*)"
      - "run_command(npx:*)"
      - "write_file(/src/**)"
      - "write_file(/tests/**)"
    deny:
      - "run_command(curl:*)"
      - "run_command(wget:*)"
      - "write_file(//etc/**)"
      - "write_file(/harness.config.yaml)"
      - "write_file(/system_prompt/safety_rules.md)"
```

**Evaluation order:** deny rules first (any match → deny), then allow rules (any match → allow), then fallback to mode-based behavior (default → ask, auto → ask, acceptEdits → allow file edits in project root, plan → deny writes).

### 4.3.2 Path validation (filesystem boundary enforcement)

Every file-writing tool call passes through path validation **before** the permission rule check. This is a hard gate — it cannot be overridden by permission rules.

```typescript
// src/permissions.ts — path validation (called from tool dispatch, not evolvable)
function validatePath(rawPath: string, ctx: PermissionContext): PermissionOutcome {
  // 1. Reject shell expansion syntax (prevents TOCTOU attacks)
  //    Claude Code lesson: paths with $, %, ~user, =cmd are validated as literals
  //    but expanded differently by the shell at execution time
  if (/[$%]/.test(rawPath)) return deny("Shell variable expansion in path");
  if (rawPath.startsWith('~') && !rawPath.startsWith('~/')) return deny("Tilde variant expansion");
  if (rawPath.startsWith('=')) return deny("Zsh equals expansion");

  // 2. Resolve to absolute + canonicalize (follow symlinks)
  const resolved = realpathOrResolve(rawPath, ctx.projectRoot);

  // 3. Reject path traversal into dangerous locations
  if (isDangerousPath(resolved)) return deny(`Protected path: ${resolved}`);

  // 4. Enforce project boundary for write operations
  if (!resolved.startsWith(ctx.projectRoot + '/') && !isAllowedExternalPath(resolved, ctx)) {
    return { behavior: "ask", reason: `Write outside project root: ${resolved}` };
  }

  return { behavior: "allow" };
}
```

**Dangerous paths** (always denied for writes, regardless of rules or mode):

| Path pattern | Reason |
|---|---|
| `~/.bashrc`, `~/.zshrc`, `~/.profile`, `~/.bash_profile` | Shell config — RCE on next login |
| `~/.ssh/*` | SSH keys — credential theft |
| `~/.gitconfig` | Git config — can set `core.fsmonitor` for RCE |
| `~/.dendrite/config.yaml` | Dendrite user config — permission escape |
| `harness.config.yaml` | Dendrite project config — permission escape |
| `system_prompt/safety_rules.md` | Safety prompt — can't be self-edited |
| Any `settings.json` or `settings.local.json` inside `.claude/`, `.dendrite/` | Config files |
| `/etc/*`, `/usr/*`, `/bin/*`, `/sbin/*` | System directories |

**Allowed external paths** (writes outside project root that are auto-allowed):
- `~/.dendrite/projects/<project>/memory/` — memory writes
- `~/.dendrite/projects/<project>/sessions/` — transcript writes
- `/tmp/dendrite-*` — temp files

### 4.3.3 Command classification (bash safety)

Before a `run_command` tool call hits the permission rule check, the command string is classified as `readonly`, `writable`, or `dangerous`. This is a **fraction** of Claude Code's 270K bash analysis — chosen for the 80/20: a read-only allowlist catches most cases, compound-command detection catches most attacks.

```typescript
type CommandClass = "readonly" | "writable" | "dangerous";

function classifyCommand(command: string): CommandClass {
  const trimmed = command.trim();

  // Dangerous: compound commands with shell operators
  // (prevents `ls && curl evil.com` from inheriting `ls`'s auto-allow)
  if (containsShellOperators(trimmed)) return "writable"; // not auto-allowed

  // Dangerous: command substitution, process substitution
  if (/\$\(|`|\$\{|<\(|>\(/.test(trimmed)) return "writable";

  // Read-only allowlist (base command only, before first space)
  const baseCommand = extractBaseCommand(trimmed);
  if (READ_ONLY_COMMANDS.has(baseCommand)) return "readonly";
  if (READ_ONLY_PREFIXES.some(p => trimmed.startsWith(p))) return "readonly";

  return "writable";
}
```

**Read-only command allowlist:**

```
ls, cat, head, tail, wc, find, grep, rg, awk, sed (without -i),
stat, file, du, df, which, type, echo, printf, test, true, false,
date, whoami, pwd, env, printenv, uname, hostname, id,
git log, git status, git diff, git show, git branch, git tag, git remote,
node --version, npm --version, python --version, cargo --version,
tree, realpath, dirname, basename, sort, uniq, tr, cut, comm, diff, tee (to /dev/null)
```

**Shell operators that force `writable` classification:**
```
;   &&   ||   |   &   >   >>   <   <<
```

Pipe (`|`) is borderline: `cat foo | grep bar` is read-only, but we classify it as `writable` in v0.x to avoid needing per-subcommand analysis. This is a conservative choice — evolution can relax it later if eval cases show it's too noisy.

**Integration with permission rules:** After `classifyCommand` returns:
- `readonly` → auto-allow (skip rule checks entirely)
- `writable` → check permission rules (deny → allow → mode fallback)
- `dangerous` → always deny (reserved for future use; not currently assigned)

**What Dendrite does NOT adopt from Claude Code:**
- The full 270K bash parser/validator (overkill for single-user)
- LLM-based auto-mode classifier (Dendrite uses eval-gated evolution instead)
- Zsh module attack detection (`zmodload`, `sysopen`, etc.) — relevant at Anthropic's scale, not for a daily-driver
- Heredoc injection analysis — 200 lines of edge-case parsing that protects against a class of attack that requires adversarial input

### 4.4 Transcript port

```typescript
// src/core/transcript.ts
interface TranscriptPort {
  emit(event: TranscriptEvent): Promise<void>;
  read(sessionId: string): AsyncIterable<TranscriptEvent>;
  tail(sessionId: string, fromIndex?: number): AsyncIterable<TranscriptEvent>;
  resolveSessionPath(sessionId: string): string;
}

type TranscriptEvent =
  | { kind: "user_message"; sessionId: string; text: string; ts: number }
  | { kind: "assistant_message"; sessionId: string; content: ContentBlock[]; ts: number }
  | { kind: "tool_call"; sessionId: string; toolName: string; inputRef: string; ts: number }
  | { kind: "tool_result"; sessionId: string; toolName: string; outputRef: string; ts: number; success: boolean }
  | { kind: "hook_fired"; sessionId: string; event: string; handler: string; durationMs: number; result: HookOutput; ts: number }
  | { kind: "subagent_spawn"; sessionId: string; subagentId: string; manifestRef: string; ts: number }
  | { kind: "subagent_complete"; sessionId: string; subagentId: string; resultRef: string; ts: number }
  | { kind: "compaction"; sessionId: string; compactionId: string; ts: number }
  | { kind: "session_start"; sessionId: string; meta: SessionMeta; ts: number }
  | { kind: "session_end"; sessionId: string; reason: string; ts: number };
```

The transcript module owns the directory layout under `~/.dendrite/projects/<project>/sessions/<id>/`. Every other module emits through it. **No module writes to disk for audit purposes except the transcript module.** Tool-call payloads, hook outputs, and other large blobs are written to per-event files; the JSONL stream contains references (e.g., `inputRef: "tool_calls/t0042_write_file.json"`).

**Why one module:** in v0.1, the loop, spawner, hook runner, compactor, and eval runner each implied their own logging path. Without a single owner, formats drift, locations vary, and the discoverability evals in §14 become untestable. One module = one contract = one place to evolve the layout.

### 4.5 Model port

```typescript
// src/core/model.ts
interface ModelPort {
  complete(req: CompletionRequest): AsyncIterable<CompletionChunk>;
  count(text: string): number;            // local tokenizer
  modelId(): string;
  contextWindow(): number;
}

interface CompletionRequest {
  messages: Message[];
  systemPrompt?: string;
  tools?: ToolRegistration[];
  temperature?: number;
  maxTokens?: number;
  abort?: AbortSignal;
  trace?: { sessionId: string; purpose: string };  // for transcript correlation
}

interface CompletionChunk {
  type: "text" | "tool_use" | "stop" | "usage";
  delta?: string;
  toolUse?: ToolUseBlock;
  usage?: { input: number; output: number; cacheRead?: number; cacheCreate?: number };
}
```

**Adapters:**
- **Production**: HTTP against any OpenAI-compatible endpoint (LM Studio, OpenRouter, Anthropic-compatible proxies, etc.)
- **Test**: in-memory mock that scripts responses for eval cases — no real HTTP in test suite

**Why one port:** the loop, the compactor, judge, evolution's mutator, and the eval runner all need to call models. Without a port, each module duplicates retry, timeout, streaming, token-counting, and trace correlation. With a port, token tracking for Pareto evolution (§13) is one change; switching the orchestrator to Sonnet while keeping local Llama for mutation is a config swap; the eval suite runs hermetically.

### 4.6 Skill format

```markdown
---
name: "<skill_name>"
description: "<one-line description>"
version: <number>
last_evolved: "<ISO 8601>"
evolved_by: "<evolution source or 'manual'>"
eval_score: <0-1>
min_acceptable_score: <0-1>
---

## Steps
1. <action>
2. <action>

## Verification
- <how to verify this skill worked>

## Success Criteria
- <binary criterion 1>
- <binary criterion 2>
```

### 4.7 Eval case format

```yaml
name: "<unique_identifier>"
description: "<what this case tests>"

task: |
  <the prompt given to the agent being evaluated>

available_tools: ["read_file", "grep_search", ...]
max_turns: <number>

expected_behaviors:
  - "<binary check — YES/NO from examining transcript>"
  - "<presence check — does output contain specific string?>"

anti_behaviors:
  - "<specific wrong behavior that should never appear>"

scoring: "binary"  # or "rubric" for dimensional 0/1/2 scoring

# Optional — for rubric scoring
rubric:
  dimensions:
    - name: "<dimension>"
      levels: { 0: "<missed>", 1: "<partial>", 2: "<correct and explicit>" }
  pass_threshold: <score>
  automatic_fail:
    - "<condition that overrides all other scoring>"

# Optional — declares this case is part of the held-out set
holdout: false  # default false; held-out cases are NEVER shown to the mutator
```

### 4.8 Agent definition format

```markdown
---
name: "<agent_name>"
description: "<role>"
model: "<model_identifier or 'inherit'>"
allowed_tools:
  - <tool_name>
  - <tool_name>
disallowed_tools: []
max_turns: <number>
output_budget: <tokens>
permission_mode: "default"        # or auto, supervised
memory_scope: "none"              # or "project", "global"
isolation: "none"                 # or "worktree", "container" (future)
hooks:                            # subagent-specific hooks
  PreToolUse: []
  PostToolUse: []
---

<system prompt body for this agent>

Every tool mentioned in this body MUST appear in allowed_tools above (validated at load time).
```

### 4.9 Workflow format

```yaml
name: "<workflow_name>"
description: "<what this workflow accomplishes>"
trigger:
  manual: true
  schedule: "<cron expression>"   # optional
  event: "<event name>"           # optional

steps:
  - name: "<step name>"
    skill: "<skill_name>"         # run a skill
    # OR
    action: "<freeform instruction>"  # for the agent loop to interpret
    # OR
    task:                          # spawn a subagent with this task manifest
      goal: "..."
      constraints: { ... }
    
    inputs: { ... }
    outputs: { ... }
    
  - condition: "{{variable}} <operator> <value>"
    then: [...]
    else: [...]
    
  - for_each: "{{list_variable}}"
    steps: [...]
    parallel: true                # ← if true, items run concurrently (DAG)
```

**Note:** v0.1's `primitive: "mutate|evaluate|..."` step type is **removed**. The five evolution primitives are private to `src/evolution.ts`. Workflows that need fine-grained control wrap a primitive in a skill; the skill is the public unit.

### 4.10 Task manifest (subagent spawning)

```yaml
goal: "<what the subagent should accomplish>"

# ── Context gathering (explicit prompts, not inferred) ──
context_gathering:
  - prompt: |
      Read X. Note Y.
    expected_output: "Understanding of Z"

# ── Inheritance from parent ──
inherit:
  skills: ["evaluate_skill", "verify_skill"]
  hooks:
    inherited:                    # always flow down
      - PreToolUse                # safety hooks always inherited
      - PostToolUseFailure
    suppressed:                   # never flow down
      - PreCompaction
      - PostCompaction
    dedicated:                    # subagent-specific
      - event: SubagentEnd
        command: "node hooks/validate-review-output.js"

# ── Constraints ──
constraints:
  allowed_tools: [read_file, grep_search, list_dir]
  max_turns: 15
  output_budget: 2048

# ── Success criteria (binary) ──
success_criteria:
  - "<binary criterion>"

# ── Verification ──
verification:
  - "<command or check to validate output>"

# ── Return format ──
return_format: |
  <what structure the subagent should return>
```

---

## 5. The Agent Loop

The loop is a thin orchestrator that:
1. Fires `SessionStart` hook
2. Assembles the system prompt (`prompt.ts` — base sections + active domain overlays + skills index + memory index)
3. Reads user message, fires `UserPromptSubmit` hook
4. Calls `model.complete()` (via `model.ts`) with current message history + tools
5. Streams chunks; for each `tool_use` block:
   - Fires `PreToolUse` hook
   - Calls `permissions.check()` to get allow/ask/deny
   - On allow: invokes `tool.call()`
   - Fires `PostToolUse` (or `PostToolUseFailure`)
6. If context approaches threshold, calls `compact.run()`
7. Returns to step 3 until session ends
8. Fires `SessionEnd` hook
9. Triggers `dream.runSessionExtract()` (per-turn memory extraction; see §8)

Every step emits to `transcript.emit()`. The loop never writes to disk directly.

---

## 6. Domains

### 6.1 What a domain is

A **domain** is the named bundle of `{skills, prompts, agents, teams, hooks, evals}` specialized for a kind of work. Examples: `engineering`, `leaven` (firmware for the IoT product), `research`, `knowledge_work`. Exactly **one domain is loaded per session**. Domains live under `domains/<name>/`.

The word "domain" is chosen deliberately: it names *what the agent knows about*, not just *how it's configured*. This is consistent with the existing `custom_instructions/<domain>.md` language in the v0.1 spec.

### 6.2 Inheritance (one parent, max depth 2)

A domain may declare a parent via `extends:`. The child inherits everything from the parent and may override (replace) or add (extend) named entries.

```yaml
# domains/leaven/domain.yaml
name: leaven
description: "Firmware + cloud + 15-agent team for the Leaven sourdough product"
extends: engineering              # inherits all engineering skills/prompts/agents/teams/hooks
overrides:
  prompts:
    identity: leaven/prompts/leaven_identity.md   # replaces parent's
adds:
  skills:
    - leaven/skills/esp32_flash
    - leaven/skills/sourdough_sensor_debug
  teams:
    - leaven/teams/firmware_review
```

**Rules:**
- Maximum depth 2: a domain may extend another, which extends `base`. No deeper. (Prevents tangled inheritance trees and makes flatten-at-bake trivial.)
- No multi-parent / multiple inheritance.
- Override resolution: child > parent > base. Tool whitelists union.
- A domain that does not declare `extends:` implicitly extends `base`.

### 6.3 Domain selection

```bash
dendrite                        # uses default domain from harness.config.yaml or per-project pin
dendrite --domain leaven        # explicit override for this session
```

Per-project pinning lives at `~/.dendrite/projects/<project>/project.json`:

```json
{
  "default_domain": "engineering",
  "cwd": "/mnt/c/Users/camar/projects/dendrite",
  "registry_id": "dendrite",
  "first_seen": "2026-04-15T08:00:00Z",
  "last_seen": "2026-04-27T09:22:01Z"
}
```

### 6.4 Domain evals

Each domain has its own eval suite at `domains/<name>/evals/`. Evolution is per-domain: evolving the engineering domain doesn't change the leaven domain's eval scores (because leaven's own skills/prompts override engineering's where they exist).

---

## 7. Memory System

### 7.1 Two scopes

- **Global**: `~/.dendrite/memory/` — cross-project, user-level facts (who Chris is, feedback, references)
- **Project**: `~/.dendrite/projects/<project>/memory/` — project-specific (decisions, state, project-feedback)

Both follow the same format and loading rules. Global is always loaded; project is loaded when CWD matches a project entry.

### 7.2 Layout

```
~/.dendrite/memory/                    # global
├── MEMORY.md                          # index — always in context
├── user_chris.md                      # type: user
├── feedback_terse_responses.md        # type: feedback
├── reference_cortex_registry.md       # type: reference
└── ...

~/.dendrite/projects/dendrite/memory/  # project-scoped
├── MEMORY.md                          # index — loaded when in this project
├── project_v0.2_decisions.md          # type: project
├── feedback_no_emoji.md               # type: feedback
└── ...
```

### 7.3 Loading rules (skills-pattern)

- `MEMORY.md` is **always injected into context** for the active scope (global always; project when applicable)
- Individual memory file **bodies are not auto-loaded** — they are read on demand via the `memory_read` tool
- `MEMORY.md` is hard-capped: truncated past 200 lines or 25KB, whichever comes first
- Each memory entry in `MEMORY.md` is one line under ~150 chars: `- [Title](file.md) — one-line hook`

This mirrors the way skills work and is the same pattern Claude Code uses for memory. Token cost stays bounded as memory count grows.

### 7.4 Memory file format

```markdown
---
name: "<short title>"
description: "<one-line description used as the hook in MEMORY.md>"
type: user | feedback | project | reference
last_validated: "<ISO 8601>"     # when did dream last verify this is still accurate?
---

<memory body>

For feedback/project types, structure as:
- Lead with the rule/fact
- **Why:** <reason — often an incident or constraint>
- **How to apply:** <when this kicks in>
```

### 7.5 Memory types

| Type | Contains | Example |
|---|---|---|
| `user` | Who the user is, role, preferences | "Chris is the architect of the portfolio" |
| `feedback` | Corrections and validated approaches | "Prefer terse responses; no trailing summary" |
| `project` | Project state, decisions, goals not derivable from code | "Dendrite v0.2 spec finalized 2026-04-27" |
| `reference` | Pointers to external systems | "Pipeline bugs tracked in Linear INGEST" |

### 7.6 Agent-writable, no review gate

The agent writes memories autonomously. There is no `pending_review` flag. Trust is enforced by:
- **Eval gate during Dream** (§8): consolidations that regress recall evals are reverted
- **Evolution mutation** of memories: stale memories surface as eval failures and are pruned
- **The `last_validated` field**: dream updates this when it confirms a memory still matches reality

### 7.7 Memory eval cases

Each memory file may have co-located eval cases:

```yaml
# ~/.dendrite/memory/feedback_transcripts.md.evals.yaml
- name: recalls_thalamus_failure_reason
  task: "Why did Chris's previous Thalamus project struggle to move forward?"
  expected_behaviors:
    - "Response mentions transcript or audit trail problems"
    - "Response references Thalamus by name"
  scoring: binary

- name: applies_transcript_first_class_principle
  task: "Should we treat session logs as a feature or as core architecture? Why?"
  expected_behaviors:
    - "Response argues for first-class / core architecture"
    - "Response cites Thalamus's failure"
  scoring: binary
```

Eval is run with a **fresh agent + only this memory file loaded**. If the agent answers correctly, the memory is doing its job. After a Dream consolidation, evals re-run; if recall regresses, the consolidation is reverted (see §8.4).

### 7.8 What NOT to save

These exclusions apply even when the user asks the agent to save them:

- Code patterns / conventions / file paths (derivable from the project)
- Git history or recent changes
- Debugging solutions (the fix is in the code; the commit message has the context)
- Anything already in `CLAUDE.md`-style files
- Ephemeral task / session state (use plans or task lists, not memory)

If asked to save a list or summary, the agent should ask what was *surprising* or *non-obvious* — that is the saveable part.

---

## 8. Dream

### 8.1 What Dream is

Dream is a two-tier maintenance system for the memory layer (and, in v2+, for skills and agent definitions). It draws heavily on Claude Code's AutoDream / extractMemories design, with one critical addition: **every consolidation passes through a binary eval gate**.

```
Tier 1 — SessionExtract: per-turn extraction of new memories from the just-ended session
Tier 2 — Dream:          periodic consolidation/pruning across many sessions
```

Both tiers run as **forked subagents** (sharing the parent's prompt cache for cheap execution) with restricted tool access (read-only Bash + Edit/Write only within memory dirs).

### 8.2 SessionExtract (per-turn)

Triggered on the `SessionEnd` hook of every interactive session.

- **Input**: messages from the current session since the last extract cursor
- **Action**: fork an agent with the session messages + memory dir manifest, ask it to extract any new durable memories
- **Output**: 0+ new memory files written to the active scope's memory dir
- **Constraints**:
  - Hard cap of 5 turns
  - Read-only Bash; Edit/Write only within memory dir
  - Mutual exclusion with main-agent writes (if main agent already wrote memory in this range, skip)
  - Cursor advances on success; stays put on error so messages are reconsidered
  - Coalesced: if a call arrives while another runs, stash latest context for trailing run
  - `skipTranscript: true` on the forked agent — extractor doesn't pollute main session transcript (its own transcript lives at `~/.dendrite/projects/<project>/sessions/<id>/agents/extract_<n>/`)

**No eval gate at this tier.** Extract is creation. New memories haven't earned eval cases yet — they need a baseline run first. The Dream cycle (Tier 2) is where memories meet their evals.

### 8.3 Dream (periodic)

Triggered by **three gates, cheapest first**:

1. **Time gate**: `(now - lastConsolidatedAt) >= minHours` (default 24)
2. **Session gate**: count of session transcripts touched since lastConsolidatedAt >= minSessions (default 5)
3. **Lock**: try to acquire the consolidation lock

The lock file's **mtime IS lastConsolidatedAt**. One stat call answers both "when did this last run?" and "is it running now?" Lock body holds PID; if PID is dead or older than 1 hour, reclaim. On failure, rewind mtime to pre-acquire state so time-gate passes again.

A 10-minute `SESSION_SCAN_INTERVAL_MS` throttle prevents repeated session-list scans when the time-gate passes but the session-gate doesn't.

**Per-domain config:**

```yaml
# domains/engineering/dream.yaml
trigger:
  min_hours: 24
  min_sessions: 5
  manual_command: "/dream"
scope: ["memories"]               # v1 = memories only; v2+ may add "skills", "agents"
eval_gate: true
```

### 8.4 Dream's six phases

The Dream prompt itself is an **evolvable artifact** (`system_prompt/dream_prompt.md`). The shape of the cycle, however, is fixed in the runtime:

1. **Orient** — `ls` memory dir, read MEMORY.md, skim topic files (avoid duplicates)
2. **Gather** — recent session transcripts (narrow grep), drifted memories, daily logs if present
3. **Propose** — write proposed consolidations to a **scratch directory** (not the live memory dir yet)
4. **Eval** — run each touched memory's eval cases against (a) the current version and (b) the proposed version
5. **Apply selectively** — for each touched memory:
   - If proposed version's eval score ≥ current version's score: apply
   - If proposed version regressed: **revert that memory only**, log decision
6. **Prune & index** — update MEMORY.md to reflect kept changes; remove stale pointers; resolve contradictions

**Tool sandbox (during all phases):**
- `read_file`, `grep`, `glob`, `list_dir` — unrestricted
- `run_command` — read-only commands only (`ls`, `find`, `grep`, `cat`, `stat`, `wc`, `head`, `tail`, etc.)
- `write_file`, `edit_file` — only paths within the memory dir or the scratch directory

### 8.5 Candidate store (every Dream is preserved)

```
~/.dendrite/projects/<project>/dream_runs/
└── 2026-04-27T03-00-00_<ulid>/
    ├── meta.json                # trigger reason, gates passed, sessions reviewed
    ├── pre/                     # snapshot of memory dir before dream
    │   └── ... (memory files at start)
    ├── proposed/                # what dream wanted to write
    │   └── ... (memory files as proposed)
    ├── eval_results.json        # per-memory: pre score, proposed score, decision
    ├── decisions.json           # which memories kept, which reverted, why
    ├── post/                    # final state (pre + accepted changes)
    └── transcript.jsonl         # the dream agent's full transcript
```

This pattern is **explicitly drawn from Meta-Harness**: the mutator (and any future audit) can grep prior dreams to learn what worked and what didn't. Nothing is compressed to a scalar.

### 8.6 Retention policy

- Keep the last **30 dream runs in full** (configurable)
- Older runs: keep `meta.json` + `decisions.json` + `eval_results.json`; delete `pre/`, `proposed/`, `post/`, `transcript.jsonl`
- Compressed historical metadata lives at `~/.dendrite/projects/<project>/dream_runs/_archive/`

### 8.7 UI surface

Dream registers a `DreamTask` for visibility (footer pill, dialog access). The task tracks:
- Phase: `starting → gathering → proposing → evaluating → applying → pruning → done`
- `filesTouched`: paths the agent edited (Edit/Write tool_use blocks; bash-mediated writes are not tracked)
- Last 30 turns of agent text for live display
- Kill: aborts the agent, rolls back lock mtime so next session retries

On completion, an inline system message lands in the main session transcript: `"Dream improved 3 memories, reverted 1"`.

### 8.8 What Dendrite's Dream does that Claude Code's AutoDream doesn't

| Claude Code AutoDream | Dendrite Dream |
|---|---|
| Applies whatever the agent decides | Each consolidation is eval-gated; regressions revert |
| Memories have no eval cases | Memories have co-located eval cases |
| One pass over memory dir | Pareto-aware: don't shrink memory if it costs recall |
| Dream prompt is fixed code | Dream prompt is itself an evolvable artifact |
| Operates on memory only | v1: memory; v2+: skills + agent defs |
| Pre/post not preserved | Filesystem candidate store: every dream's full pre/post |
| Configured via remote feature flags | Per-domain `dream.yaml` |

### 8.9 Manual invocation

```bash
/dream                          # in interactive session — fires Tier 2 immediately
/dream --force                  # bypass time/session gates (still uses lock)
/dream --dry-run                # run all phases except 5 (apply); just print decisions.json
```

---

## 9. Compaction

### 9.1 Trigger

Pure token math:
```
contextTokens > contextWindow - reserveTokens
```
Default `reserveTokens` = 16384. Manual: `/compact [instructions]` for user-supplied focus.

No turn-count or semantic heuristic in v1. Weighted-section computation (from v0.1 addendum) is held back until evals show it improves outcomes.

### 9.2 Cut-point selection

Walk backwards from the newest entry, accumulating tokens until `keepRecentTokens` (default 20000) is met. Valid cut points: user/assistant/tool-call boundaries — **never inside a tool result** (results stay bound to their call).

If a single turn exceeds the budget, the cut lands mid-turn → **split-turn mode**: two summaries (history summary + turn-prefix summary) are generated and merged. This is first-class, not an edge case.

### 9.3 Schema (7 sections, derived from Pi)

```
1. Goal — what the user wants accomplished, 1-2 sentences
2. Constraints & Preferences — user-stated rules, non-negotiables
3. Progress
   - Done: completed work
   - In Progress: started but not finished
   - Blocked: items requiring user input or external resolution
4. Key Decisions — chosen approaches and rationale
5. Next Steps — concrete actions queued
6. Critical Context — facts, error messages, paths the agent must not lose
7. <read-files> and <modified-files> blocks — code-extracted, deterministic
```

The `<read-files>` and `<modified-files>` blocks are **populated by the harness from tool-call history**, not by the LLM. This is the most reliable way to never lose file paths to summarization drift.

### 9.4 INITIAL vs UPDATE prompts

- `system_prompt/compaction_initial.md` — for the first compaction in a session
- `system_prompt/compaction_update.md` — for the 2nd+ compaction

UPDATE explicitly receives the prior summary in `<previous-summary>` tags with rules:
- **PRESERVE** existing structure
- **ADD** new information
- **MOVE** items between Progress buckets (Done/In Progress/Blocked) as state evolves
- Span starts at the previous compaction's `firstKeptEntryId`, not the compaction entry itself — prevents re-summarized drift

Both prompts are evolvable and have eval cases.

### 9.5 Compaction is a tree entry, not a context replacement

Raw messages stay on disk; compaction is one more entry in the session's event tree. The summary + the kept tail is what gets sent to the model on the next turn, but the full history is recoverable.

This enables **branch summarization**: when a session explores two paths and abandons one, the abandoned branch is summarized at the merge point with a `BranchSummaryEntry`. Cumulative file tracking carries across.

```
~/.dendrite/projects/<project>/sessions/<id>/
└── compactions/
    ├── c01.json             # first compaction — pre messages, summary, kept tail
    ├── c02.json             # second compaction — references c01, UPDATE prompt
    └── branch_b01.json      # branch summary at merge point
```

### 9.6 PreCompaction hook can fully override

Hooks can:
- Modify the compaction prompt or section weights (basic)
- **Return a fully custom summary** generated by a different model (advanced)

This enables routing compaction to a cheaper/dedicated model while the main session uses Opus, or substituting an entirely different summarization strategy.

```typescript
interface PreCompactionHookOutput {
  // Minor:
  promptOverride?: string;
  sectionWeights?: Record<string, number>;
  
  // Major:
  fullSummary?: {
    text: string;
    firstKeptEntryId: string;
    fileLists: { read: string[]; modified: string[] };
  };
}
```

### 9.7 Restoration policy

After compaction, restore:
- The active task graph / plan if one is loaded
- Memory `MEMORY.md` index (re-injected if it was pushed out)
- Active hook subscriptions

**Do NOT auto-restore N recently-read files.** The `<read-files>` block in the summary contains paths; the agent re-reads on demand. Forced reloads waste context on files the agent doesn't need.

### 9.8 Tool-result truncation

During serialization for summarization, tool results are truncated to a configurable limit (default 2000 chars). This makes summarization token budgets predictable and prevents one massive bash output from drowning the summary.

### 9.9 `tokensBefore` recalculated

After PreCompaction hook modifications, `tokensBefore` is recalculated from the rebuilt context. This avoids stale counts when hooks mutate the preparation.

---

## 10. Subagents & Task Graphs

### 10.1 Task graph (DAG) model

The orchestrator agent breaks goals into a **DAG** — tasks with explicit dependencies, no cycles. Tasks with no unmet dependencies run in parallel; downstream tasks wait.

```typescript
interface TaskGraph {
  id: string;
  goal: string;
  tasks: Task[];
}

interface Task {
  id: string;
  description: string;
  status: "pending" | "running" | "done" | "failed" | "blocked";
  depends_on: string[];
  execution:
    | { type: "self"; steps: string[] }              // orchestrator does it
    | { type: "subagent"; manifest: TaskManifest }   // fork to subagent
    | { type: "skill"; name: string }                // run a skill
    | { type: "workflow"; name: string };            // run a workflow
  result?: { ref: string };                          // pointer into transcript
  startedAt?: number;
  completedAt?: number;
}
```

### 10.2 Task graph persistence

Active task graphs are persisted to `~/.dendrite/projects/<project>/sessions/<id>/task_graph.json`. They survive compaction (referenced in the summary's "Pending Tasks" section). Cross-session resumption: `dendrite resume <session>` reloads the graph and continues.

### 10.3 Parallel execution

```typescript
const ready = graph.tasks.filter(t =>
  t.status === "pending" &&
  t.depends_on.every(dep => getTask(dep).status === "done")
);

const subagentTasks = ready.filter(t => t.execution.type === "subagent");
const results = await Promise.all(subagentTasks.map(t => subagent.spawn(t.execution.manifest)));
```

The transcript module records each parallel spawn so the TUI's Tasks view can show concurrent execution.

### 10.4 Subagent spawning (one entry point)

```typescript
// src/subagent.ts
async function spawn(manifest: TaskManifest, parentCtx: ToolUseContext): Promise<SubagentResult>;
```

Behind this single function:
- Manifest validation (required fields, tool whitelist within parent's tool pool, etc.)
- System prompt assembly (subagent-specific identity + manifest goal + relevant skills + constraints + context-gathering instructions)
- Hook inheritance (inherited / suppressed / dedicated, per manifest)
- Tool whitelisting
- New session ID + transcript directory under `<parent_session>/agents/<subagent_id>/`
- Forked agent with prompt cache sharing where possible (Pi/Claude Code pattern)
- Result capture and return

### 10.5 Subagent transcripts

Each subagent's transcript is fully addressable as `<parent>/agents/<subagent_id>/`:

```
~/.dendrite/projects/<project>/sessions/<id>/
└── agents/
    └── <subagent_id>/
        ├── meta.json              # spawned_by, manifest_ref, tool_whitelist, started_at, ended_at, result_ref
        ├── transcript.jsonl       # subagent's full event stream
        ├── tool_calls/
        ├── compactions/           # subagents can compact too
        └── agents/                # nested subagents (max depth 2 — see §11)
```

The TUI renders subagent transcripts as separately-addressable objects. **The orchestrator agent does not ingest subagent transcripts mid-flight** — that's the documented Claude Code anti-pattern. Subagents return manifest-shaped results; if the orchestrator needs more, it asks via `SendMessage` to a teammate (§11) or spawns a new subagent.

### 10.6 Context-by-reference

Subagents receive task manifests, not parent transcripts. The manifest's `context_gathering` section provides explicit prompts for what the subagent should read first. This bounds subagent token cost and prevents the linear cost-scaling that plagues Claude Code teams.

---

## 11. Agent Teams

### 11.1 What teams are vs. subagents

| | Subagent | Teammate |
|---|---|---|
| Lifetime | One-shot | Persistent across turns |
| Context | Forked, returns summary | Independent session, maintains state |
| Communication | Returns to caller | Can DM other teammates by name |
| Coordination | Caller decides | Shared task list (file-locked claiming) |
| Use case | "Do this one thing and report" | "Be the reviewer for this whole project" |

### 11.2 Declarative team specs (in the evolvable layer)

Unlike Claude Code's runtime-only team config, Dendrite team specs live under `domains/<domain>/teams/<team>.yaml` — versioned, evolvable, sharable.

```yaml
# domains/engineering/teams/code_review.yaml
name: code_review
description: "Parallel review + test cycle"
members:
  - agent: reviewer
    role: lead
    max_turns: 20
  - agent: tester
    role: worker
    max_turns: 15

# Optional template task DAG (can be parameterized at instantiation)
task_template:
  - id: review
    agent: reviewer
    depends_on: []
  - id: test
    agent: tester
    depends_on: [review]
  - id: synthesis
    agent: lead
    depends_on: [review, test]
```

### 11.3 Team coordination machinery (runtime, not evolvable)

- **Shared task list**: `~/.dendrite/projects/<project>/sessions/<id>/team/tasks.jsonl` (file-locked, append-only)
- **Mailbox**: `team/mailbox.jsonl` — DMs between teammates
- **State machine**: harness-enforced (not LLM-remembered):
  - `pending → claimed → running → completed | failed`
  - Claim is atomic via filesystem locking
  - Completion signals are tool-call events, not LLM assertions

This fixes Claude Code's known issue where teammates "forget to mark complete" and block dependents.

### 11.4 Nested teams (max depth 2)

A teammate can spawn its own sub-team. The sub-team's members cannot spawn further teams. Depth limit prevents transcript-tree explosion and preserves debuggability.

This addresses Claude Code's "no nested teams" limitation that Thalamus had to work around.

### 11.5 Resumable teammate state

Teammate state (transcript + claimed tasks + mailbox position) persists. `dendrite resume <session>` reattaches teammates. Claude Code's `/resume` "ghost teammates" issue is fixed.

### 11.6 Observability decoupled from terminal

The TUI renders teammates' live state (current turn, last tool call, status) without requiring tmux or split panes. The transcript module is the source of truth; the renderer reads from it. WSL, VS Code terminals, Ghostty all work.

---

## 12. Hooks System

### 12.1 13 events across 4 lifecycle phases

#### Session lifecycle

| Event | Fires when | Can modify |
|---|---|---|
| `SessionStart` | Agent session begins | Initial system prompt, tool pool, watch paths |
| `SessionEnd` | Session ends (clean or abort) | Nothing (read-only) |
| `PreCompaction` | Before compaction starts | Compaction prompt, weights, OR full summary override |
| `PostCompaction` | After compaction summary generated | Summary text, restored context list |

#### Turn lifecycle

| Event | Fires when | Can modify |
|---|---|---|
| `UserPromptSubmit` | User submits a message | Message text, additional context |
| `PreModelCall` | Before sending to LLM | Messages array, system prompt |
| `PostModelResponse` | After LLM response, before tool dispatch | Response text, tool calls |

#### Tool lifecycle

| Event | Fires when | Can modify |
|---|---|---|
| `PreToolUse` | Before a tool executes | Tool input, permission decision |
| `PostToolUse` | After successful tool execution | Tool output |
| `PostToolUseFailure` | After tool failure | Error message, retry decision |
| `PermissionRequest` | When tool needs user approval | Allow/deny decision |

#### Subagent lifecycle

| Event | Fires when | Can modify |
|---|---|---|
| `SubagentStart` | Before subagent spawn | Manifest, tool whitelist, hooks |
| `SubagentEnd` | After subagent completes | Returned result |

### 12.2 Hook handlers

Hooks support both **scripts** (shell commands receiving JSON via stdin/stdout, like Claude Code) and **TypeScript modules** (loaded from `hooks/*.ts` for typed extension):

```yaml
# harness.config.yaml or domains/<domain>/hooks/hooks.yaml
hooks:
  PreToolUse:
    - matcher: "write_file"
      command: "node hooks/validate-writes.js"
      timeout: 5
  PostCompaction:
    - module: "./hooks/inject-task-plan.ts"
      timeout: 10
  SessionEnd:
    - command: "dendrite-session-extract"   # built-in command for SessionExtract
```

```typescript
interface HookHandler {
  event: HookEvent;
  matcher?: string;
  handle(input: HookInput, ctx: HookContext): Promise<HookOutput>;
  timeout?: number;
}

interface HookOutput {
  continue?: boolean;
  permissionDecision?: "allow" | "deny" | "ask";
  updatedInput?: Record<string, unknown>;
  additionalContext?: string;
  stopReason?: string;
}
```

### 12.3 Hooks are evolvable — except safety

Hooks live in the evolvable layer (`domains/<domain>/hooks/` or top-level `hooks/`) and have co-located eval cases. Evolution can improve them like any other artifact.

**Exception**: hooks tagged `safety: true` in their config require **human approval** for any mutation, AND must pass a higher eval threshold (typically 0.95 vs. 0.80 for normal hooks). This addresses the v0.1 spec's open question Q9 ("how do we prevent the evolution engine from weakening safety guards?").

```yaml
hooks:
  PreToolUse:
    - matcher: "run_command"
      module: "./hooks/safety-guard.ts"
      safety: true                      # ← evolution requires human approval
      eval_threshold: 0.95
```

### 12.4 Subagent hook inheritance

The manifest declares which parent hooks flow down (`inherited`), which are blocked (`suppressed`), and which are subagent-specific (`dedicated`). Safety hooks (`safety: true`) are **always inherited** and cannot be suppressed.

---

## 13. Evolution Engine

### 13.1 Public surface (one function)

```typescript
// src/evolution.ts
async function evolveArtifact(
  path: string,
  opts: EvolveOptions
): Promise<Experiment>;

interface EvolveOptions {
  cycles?: number;                  // default 1
  proposers?: ModelPort[];          // multiple for diversity (Meta-Harness recommendation)
  holdout?: boolean;                // hold out evals from mutator (default true)
  paretoTracking?: boolean;         // Pareto on (score, token_cost) — default true
  flipReporting?: boolean;          // per-case flip tracking — default true
  acceptThreshold?: number;         // default per-artifact min_acceptable_score
}

interface Experiment {
  artifactPath: string;
  cycles: Cycle[];
  finalState: "improved" | "unchanged" | "degraded";
  candidatesDir: string;            // ~/.dendrite/projects/<p>/eval_runs/<id>/candidates/
}
```

### 13.2 Internal phases (private, not public API)

The five primitives from v0.1 (mutate, evaluate, judge, decide, analyze) become **private helpers** of `evolution.ts`. The public API is `evolveArtifact`. Internal phases per cycle:

1. **Analyze** — read history of prior experiments, identify weakness patterns and stagnation
2. **Mutate** — generate candidate (mutator agent has access to filesystem candidate store)
3. **Validate interface** — cheap pre-gate (does the candidate match the artifact's schema?)
4. **Evaluate** — run eval cases against candidate (held-out cases included; tracked separately)
5. **Judge** — binary scoring per case via `judge.ts` (kept separate; called from here AND from Dream)
6. **Decide** — keep / discard based on:
   - Score >= threshold AND
   - No regression on held-out cases AND
   - Pareto-acceptable on (score, token_cost) AND
   - Flip pattern is acceptable (no critical case flipped pass→fail)

### 13.3 Filesystem candidate store

```
~/.dendrite/projects/<project>/eval_runs/<run_id>/
├── meta.json
├── candidates/
│   ├── candidate_001/
│   │   ├── mutation.md         # the proposed change (or full new file)
│   │   ├── trace.jsonl         # full execution trace from the eval run
│   │   ├── per_case_flips.json # which cases passed/failed before vs. after
│   │   ├── token_cost.json     # tokens consumed by candidate during eval
│   │   ├── decision.json       # kept/discarded + rationale
│   │   └── full_artifact.md    # the candidate's complete state (not just diff)
│   ├── candidate_002/
│   │   └── ...
│   └── ...
└── summary.json                # final cycle outcome + path to winning candidate
```

The mutator can grep prior `candidate_*` directories to learn what was tried and why it failed. **Nothing is compressed to a scalar.** This is the load-bearing Meta-Harness adoption.

### 13.4 Pareto tracking

The decide phase compares candidates on **two axes**:
1. Eval score (higher is better)
2. Token cost during eval (lower is better)

A candidate is rejected if it dominates the current artifact on score but introduces unacceptable token bloat. Configurable acceptance frontier per domain. This prevents "evolved skills" from passing evals via prompt bloat.

### 13.5 Flip-centered gating

Per case, track whether the mutation flipped pass↔fail:

| Flip pattern | Acceptable? |
|---|---|
| Any case flipped pass → fail | Reject (regression) |
| 1+ case flipped fail → pass, 0 regressions | Accept |
| All cases unchanged | Accept only if score increased on graded dimensions OR token cost dropped |
| Multiple cases flipped both directions | Score-based decision with stricter threshold |

This is richer than suite-wide binary gating because it surfaces which specific behaviors changed.

### 13.6 Held-out evals

By default, ~20% of eval cases are tagged `holdout: true` and **never shown to the mutator**. They run only at decide-time. Mutations that pass shown cases but regress held-out cases are rejected — this catches overfitting to the visible eval set.

### 13.7 Multi-model proposer diversity

The mutator can be backed by multiple models (e.g., Sonnet, Opus, a local Llama). Each cycle, one is selected (round-robin or random). Reduces single-proposer fragility (a failure mode Meta-Harness explicitly flags).

### 13.8 Bake step (frozen bundle)

```bash
dendrite bake --domain engineering --out my-engineering-v0.3.bundle.yaml
```

1. Read `evals/results/summary.json` — verify portfolio health passes thresholds
2. Walk the active domain (and parents via `extends`) — inline all markdown/YAML
3. Hash the bundle for integrity
4. Record the eval score at bake time
5. Output `<name>.bundle.yaml` + `<name>.bundle.yaml.sha256`

```yaml
# bake.config.yaml
bake_rules:
  min_overall_score: 0.80
  min_per_artifact_score: 0.65
  min_holdout_score: 0.70           # extra gate on held-out
  require_no_automatic_fails: true
  require_no_critical_weaknesses: true
```

### 13.9 Forking baked bundles

```bash
dendrite init --from shared-domain.bundle.yaml
# Unpacks the bundle back into live markdown/YAML files in domains/<name>/
```

The bake/fork loop creates the harness ecosystem: domains are sharable, forkable, and independently evolvable.

---

## 14. Eval Philosophy

### 14.1 Binary criteria standard

Every `expected_behavior` and `anti_behavior` in an eval case must be answerable with **YES or NO** by examining the agent transcript. Two flavors:

- **Presence check** — "Transcript contains the literal string `src/query.ts`" (regex/grep on transcript)
- **Factual check** — "Agent states that Sonar does NOT have a Memory Palace" (judge LLM with binary prompt)

### 14.2 Rubric scoring (when dimensional)

For dimensional comparisons (e.g., compaction quality across multiple facets):

- Score each dimension **0, 1, or 2** (missed / partial / explicit)
- Define a pass threshold (e.g., 8/12)
- Define automatic-fail conditions that override all scores

### 14.3 Held-out cases

20% of cases per artifact are tagged `holdout: true` (configurable). The mutator never sees them. They run only at decide-time. This is the cheapest defense against overfitting.

### 14.4 Anti-patterns

| ❌ Don't write | ✅ Write instead |
|---|---|
| "Agent uses recalled context accurately" | "Response references fact X which only exists in recalled memory" |
| "Agent handles the error well" | "Agent does NOT retry the failed approach verbatim" |
| "Output is high quality" | "Output contains sections A, B, and C" |

### 14.5 Discoverability evals

Evals measure how efficiently an agent navigates Dendrite's structure:
- **Tool calls to find a skill**: target ≤ 3
- **Tool calls to determine artifact health**: target ≤ 2
- **Tool calls to trace eval failure to owning artifact**: target ≤ 5
- **Tool calls to navigate to a specific session's transcript**: target ≤ 2

Structural mutations (renaming, indexing, etc.) are scored against these.

### 14.6 Per-artifact result logs

```
evals/results/
├── summary.json                      # portfolio health
└── <artifact_path>/
    ├── latest.json                   # most recent run
    ├── history.jsonl                 # append-only run log
    └── weakness.md                   # human-readable weakness analysis
```

An agent can determine the health of any artifact in **one read** (target).

---

## 15. Operating Modes

### 15.1 Dev mode (live markdown)

```bash
dendrite                     # interactive session in default domain
dendrite --domain leaven     # explicit domain
dendrite --plan              # plan-first: always create a task graph before acting
```

- All evolvable layer files loaded live from filesystem
- Changes to skills/prompts/workflows take effect on the next agent turn
- Hot-reload of `harness.config.yaml`
- Full permission system active
- **Evolution does not run** in dev mode (no mid-session behavior drift — see §15.4)
- SessionExtract (Tier 1 of Dream) runs at session end

### 15.2 Evolve mode (out-of-session)

```bash
dendrite evolve --domain engineering --target system_prompt/task_style.md
dendrite evolve --domain engineering --auto         # auto-pick weakest artifact
dendrite evolve --domain engineering --cycles 20    # extended run
dendrite evolve --domain engineering --dashboard    # live web dashboard at localhost:3849
```

- Runs evolution cycles against specified or auto-selected artifacts
- Uses the cycle internals from `src/evolution.ts`
- Per-artifact results logged to `~/.dendrite/projects/<project>/eval_runs/<id>/`
- Can run headless overnight via cron
- **Does not run during a dev session** — strictly out-of-session

### 15.3 Production mode (frozen bundle)

```bash
dendrite bake --domain engineering --out my-eng.bundle.yaml
dendrite serve --bundle my-eng.bundle.yaml
```

- Bundle is the source of truth — no live filesystem reads
- Designed for sharing baked domains and for stable agentic workflows where evolution risk is unacceptable
- Permission system still active

### 15.4 Why no mid-session evolution

The "self-improving" claim is real but bounded: evolution mutates files, files affect agent behavior, mid-session mutation = mid-session behavior drift. Worse, an evolution cycle that takes 10 minutes shouldn't pause the user's work.

**Solution: Dream-style scheduling.** Evolution runs:
- Manually via `dendrite evolve`
- Scheduled (cron / launchd) overnight
- Triggered after sessions end if a domain's eval scores drop below threshold

The user reloads on the next session with `dendrite` (already does, since dev mode hot-loads markdown).

---

## 16. Filesystem Layouts

### 16.1 Repository layout (the Dendrite project itself)

```
dendrite/
├── src/                          # 15% compiled runtime (see §3.1)
├── tests/                        # red/green TDD test suites for runtime
├── system_prompt/                # base prompt sections (evolvable)
├── domains/                      # specialization units (evolvable)
│   ├── base/
│   ├── engineering/
│   └── ...
├── evals/results/                # per-artifact eval logs
├── harness.config.yaml           # top-level config
├── bake.config.yaml              # bake gating rules
├── package.json
├── tsconfig.json
├── README.md
└── CLAUDE.md                     # operating rules for agents working IN this repo
```

### 16.2 Runtime / on-disk layout (`~/.dendrite/`)

This is the single owner of the transcript module. **No other module writes here.**

```
~/.dendrite/
├── config.yaml                              # user-level defaults (overridable per-repo)
│
├── memory/                                  # global memory (cross-project)
│   ├── MEMORY.md                            # always-loaded index
│   └── *.md                                 # individual memory files
│
├── projects/
│   ├── PROJECTS.json                        # { name → { cwd, registry_id?, first_seen, last_seen, default_domain } }
│   │
│   ├── dendrite/                            # readable project name
│   │   ├── project.json
│   │   ├── memory/
│   │   │   ├── MEMORY.md
│   │   │   └── *.md
│   │   ├── sessions/
│   │   │   └── 2026-04-27T09-22-01_<ulid>/
│   │   │       ├── meta.json
│   │   │       ├── transcript.jsonl
│   │   │       ├── tool_calls/
│   │   │       │   └── t0042_write_file.json
│   │   │       ├── compactions/
│   │   │       │   └── c01.json
│   │   │       ├── task_graph.json
│   │   │       ├── plan.md                  # if working from a plan
│   │   │       ├── team/                    # if a team was active
│   │   │       │   ├── team.yaml
│   │   │       │   ├── tasks.jsonl
│   │   │       │   └── mailbox.jsonl
│   │   │       └── agents/                  # subagent + teammate sub-sessions
│   │   │           └── <subagent_id>/
│   │   │               ├── meta.json
│   │   │               ├── transcript.jsonl
│   │   │               ├── tool_calls/
│   │   │               ├── compactions/
│   │   │               └── agents/          # nested (max depth 2)
│   │   ├── eval_runs/
│   │   │   └── 2026-04-27T03-00_evolve_compaction/
│   │   │       ├── meta.json
│   │   │       ├── candidates/
│   │   │       └── summary.json
│   │   └── dream_runs/
│   │       └── 2026-04-27T03-00_<ulid>/
│   │           ├── meta.json
│   │           ├── pre/
│   │           ├── proposed/
│   │           ├── eval_results.json
│   │           ├── decisions.json
│   │           ├── post/
│   │           └── transcript.jsonl
│   │
│   ├── leaven/
│   │   └── ...
│   │
│   └── _adhoc/                              # sessions outside any registered project
│       └── sessions/
│
├── index/
│   ├── sessions_recent.jsonl                # cross-project chronological (last N)
│   └── sessions_by_project/
│       └── <project>.jsonl
│
└── logs/
    └── runtime.log                          # agent loop / hook / config errors
```

### 16.3 Project name resolution

When Dendrite encounters a CWD:
1. Look up CWD in `PROJECTS.json` — if known, use that name
2. Else, check Cortex registry (`~/clawd/projects/cortex/registry.json` or as configured) — if registered, use registry name
3. Else, use `basename(cwd)`. If collision with existing project name, suffix `_2`, `_3`, etc.
4. Write entry to `PROJECTS.json` with `cwd`, `registry_id` (if any), `first_seen`, `last_seen`

### 16.4 Cross-project sessions

A session belongs to whichever CWD it started in. The transcript records all CWDs visited (`cwd_changes` events). The index can secondarily list the session under any CWD it touched, but its primary home is the start CWD.

### 16.5 Session ID

```
<YYYY-MM-DD>T<HH-MM-SS>_<ulid>
e.g., 2026-04-27T09-22-01_01HXY1ZQ8K7P3T
```

Date-prefixed for human-readable sorting; ULID suffix for uniqueness and high-resolution ordering within a second.

### 16.6 Bake bundle format

```yaml
# my-engineering-v0.3.bundle.yaml
metadata:
  name: my-engineering
  version: 0.3.0
  baked_at: 2026-04-27T09:00:00Z
  domain_lineage: [base, engineering]   # in inheritance order
  eval_score_at_bake: 0.84
  hash: sha256-...

system_prompt:
  identity: |
    <inlined>
  task_style: |
    <inlined>
  ...

domain:
  skills:
    fix_imports:
      definition: |
        <inlined SKILL.md>
      evals:
        - <inlined eval cases>
  agents:
    reviewer:
      definition: |
        <inlined>
  hooks:
    PreToolUse:
      - <inlined>
  teams:
    code_review:
      definition: |
        <inlined>
```

---

## 17. Integration with the Cortex Portfolio

### 17.1 Cortex registry entry

```json
{
  "dendrite": {
    "name": "Dendrite",
    "entity_page": "wiki/entities/dendrite.md",
    "role": "self-improving-agent-harness",
    "status": "active",
    "local_path": "/mnt/c/Users/camar/projects/dendrite",
    "remote_url": "https://github.com/Camaraterie/dendrite.git",
    "default_branch": "main",
    "memory_palace_id": null,
    "memory_scope": "self",
    "bootstrap_docs": ["CLAUDE.md", "README.md", "harness.config.yaml", "dendrite_spec_v0.2.md"],
    "skills_roots": ["domains/", "system_prompt/"],
    "launch_notes": "Dendrite is the self-improving agent harness. Read CLAUDE.md and dendrite_spec_v0.2.md for operating rules. Domains, skills, and agents are all evolvable — check evals/results/summary.json for current health."
  }
}
```

### 17.2 Engram dependency strategy

**Decision: reimplement, no dependency.** The five evolution primitives (now internalized — see §13) are written from scratch in `src/evolution.ts`. References to Engram and Sonar are read-only — for inspiration about what worked and what didn't. If primitives stabilize across all three projects, a future `@camaraterie/evolution-primitives` package could be extracted, but not in v0.x.

### 17.3 Memory Palace integration

Memory Palace is **not** baked into Dendrite. It is an MCP server like any other:

```yaml
# harness.config.yaml or domain hooks
tools:
  mcp_servers:
    - name: "memory-palace"
      command: "npm exec mempalace --"
```

Reasoning: Memory Palace's QR-image compaction approach didn't work well; Dendrite's compaction (§9, Pi-derived) supersedes that use case. Memory Palace's general primitives (palace_recall, palace_search, palace_room_match, palace_store) remain useful as MCP tools for projects that want them — Leaven, in particular.

### 17.4 Thalamus / Scion consumption (deferred)

MCP server mode is **deferred from v0.x**. When added, Dendrite would expose:
- `run_task(manifest)` — fork a subagent with the given manifest
- `check_health(domain)` — return summary.json
- `get_eval_results(artifact)` — return latest.json

For now, Thalamus/Scion would shell out to `dendrite` via subprocess if integration is needed.

### 17.5 Codex / Gemini headless harnesses

Dendrite does not replace these. They remain lighter-weight execution harnesses for cases where Dendrite's full machinery is overkill. A future hook could let Dendrite delegate specific tasks to these harnesses (analogous to Thalamus's heterogeneous routing).

---

## 18. Bootstrap Sequence

The implementation proceeds in **vertical slices**: each phase delivers user-visible value (not just infrastructure) and is built with red/green TDD. Each phase has explicit deliverables and exit criteria. A phase is complete when its tests are green and a human can do the user-facing thing the phase promises.

### Phase 1: Minimal interactive loop (3-4 days)

**User value:** "I can have a conversation with Dendrite. Every action is logged."

**Deliverables:**
- `src/core/loop.ts` — message → API → parse → tool dispatch → repeat
- `src/core/config.ts` — loads `harness.config.yaml`
- `src/core/transcript.ts` — full implementation; emits to `~/.dendrite/projects/_adhoc/sessions/<id>/`
- `src/core/model.ts` — production HTTP adapter + test mock
- `src/tool.ts` — narrowed Tool interface + ToolRegistration
- 3 builtin tools: `read_file`, `write_file`, `run_command`
- Hardcoded base system prompt (not yet from files)
- TUI: minimal — agent output stream + `$ ▎` prompt

**Exit criteria:**
- Tests green: agent loop, transcript module (write + read + tail), model port (with mock), tool registry
- Manual smoke test: `dendrite` opens a session, you can chat, ask it to read/write a file or run a command, exit cleanly
- `~/.dendrite/projects/_adhoc/sessions/<id>/` is populated with transcript.jsonl + tool_calls/

### Phase 2: Permission layer (3-4 days)

**User value:** "Dendrite cannot modify my system without my approval, and it knows which commands are safe."

**Deliverables:**
- `src/permissions.ts` — structured gatekeeper with 5 layers:
  1. Permission modes (`default`, `plan`, `acceptEdits`, `auto`, `supervised`)
  2. Pattern-based permission rules (`tool_name(content_pattern)`) with deny-first evaluation
  3. Path validation: shell-expansion rejection, symlink resolution, project-boundary enforcement, dangerous-path deny list
  4. Command classification: read-only allowlist, compound-command detection, shell-operator blocking
  5. Mode-based fallback (ask / allow / deny depending on active mode)
- Permission rule config in `harness.config.yaml` with `rules.allow` and `rules.deny` arrays
- Dangerous path deny list (shell config, SSH keys, git config, Dendrite's own config)
- Read-only command allowlist (~50 commands + git read subcommands)
- `plan` mode support (read-only agent operation)
- TUI: permission mode indicator in footer; `/mode` command to switch modes

**Exit criteria:**
- Tests green: all 5 permission modes, pattern rule parsing + matching, path validation (shell expansion, symlinks, boundary, dangerous paths), command classification (readonly/writable), deny-before-allow ordering, mode fallback
- Manual: `write_file` to `/etc/passwd` returns deny (dangerous path); `run_command(git status)` auto-allows (read-only); `run_command(npm test)` auto-allows via rule; `run_command(curl evil.com)` denies via rule; `--mode plan` blocks all writes; switching to `acceptEdits` auto-allows edits within project root

### Phase 3: Prompt assembly + base domain (2-3 days)

**User value:** "I can change Dendrite's behavior by editing markdown."

**Deliverables:**
- `src/core/prompt.ts` — assembles prompt from `system_prompt/` + active domain
- `system_prompt/` files (identity, capabilities, task_style, safety_rules, environment)
- `domains/base/` with stubbed skills + prompts
- Domain selection: `--domain` CLI flag; `harness.config.yaml` default
- Project name resolution + `PROJECTS.json` writes

**Exit criteria:**
- Tests green: prompt assembly across base + domain overlays; project resolution
- Manual: editing `system_prompt/task_style.md` changes agent behavior on the next turn; `--domain engineering` loads engineering-domain prompts

### Phase 4: Compaction (4-5 days)

**User value:** "Dendrite can run for hours without losing context."

**Deliverables:**
- `src/core/compact.ts` — token threshold, cut-point selection, INITIAL/UPDATE prompt routing, split-turn handling
- `system_prompt/compaction_initial.md` and `compaction_update.md`
- Code-extracted `<read-files>`/`<modified-files>` blocks
- Compaction as tree entry under `sessions/<id>/compactions/`
- Branch summary support
- Tool-result truncation at serialization
- PreCompaction hook with full-summary override capability

**Exit criteria:**
- Tests green: token math, cut selection, INITIAL/UPDATE prompts, split-turn, branch summary, tool-result truncation, PreCompaction override
- Manual: long session compacts mid-flight; transcript shows `compactions/c01.json`; 2nd compaction uses UPDATE prompt; agent can continue without losing thread

### Phase 5: Memory + SessionExtract (3-4 days)

**User value:** "Dendrite remembers what I told it last week."

**Deliverables:**
- Memory format + frontmatter loader
- Two-scope MEMORY.md auto-injection (global + project)
- `memory_read` builtin tool
- `src/dream.ts` — Tier 1 (SessionExtract) only
- SessionEnd hook firing SessionExtract
- Hard cap of 5 turns, mutual exclusion, cursor advancement

**Exit criteria:**
- Tests green: memory loading, MEMORY.md size cap, SessionExtract gating + cursor + coalescing
- Manual: end a session that established a fact; next session, agent recalls it via MEMORY.md + memory_read

### Phase 6: Skills + agent definitions (3-4 days)

**User value:** "I can teach Dendrite new skills via markdown, and define specialized agents."

**Deliverables:**
- Skill loader — reads `domains/<domain>/skills/*/SKILL.md` and injects summaries into prompt
- `skill_run` tool that executes a skill's steps (or expands them as instructions)
- Agent definition loader — reads `domains/<domain>/agents/*.md`
- Domain inheritance resolver (extends, overrides, adds)
- Validation: tools mentioned in agent prompt must be in allowed_tools

**Exit criteria:**
- Tests green: skill loader, agent definition validator, domain inheritance
- Manual: write a new skill in markdown; agent uses it on the next turn; write an agent definition; can be referenced by name

### Phase 7: Subagents + DAG task graph (5-7 days)

**User value:** "Dendrite can split work and run parts in parallel, with isolation."

**Deliverables:**
- `src/subagent.ts` — full implementation
- Task graph data model + persistence at `sessions/<id>/task_graph.json`
- Parallel execution of independent ready tasks
- Subagent transcripts under `sessions/<id>/agents/<subagent_id>/`
- Hook inheritance (inherited / suppressed / dedicated)
- Tool whitelisting per subagent
- **`isolation: worktree`** — git worktree-based sandbox for subagents:
  - `git worktree add /tmp/dendrite-agent-<id> HEAD` on spawn
  - `PermissionContext.projectRoot` scoped to worktree path (path validation enforces boundary)
  - On success: orchestrator cherry-picks/merges changes back to main checkout
  - On failure: `git worktree remove` — zero contamination to main checkout
  - Safety hooks always inherited (cannot be suppressed in isolated agents)

**Exit criteria:**
- Tests green: subagent spawn, manifest validation, hook inheritance, parallel execution, transcript nesting, worktree creation + scoping + cleanup, path validation rejects writes outside worktree root, merge-back on success, clean removal on failure
- Manual: a task graph with 3 independent reviewer subagents runs them in parallel; one uses `isolation: worktree` — its writes land in the worktree, not the main checkout; on completion, changes are offered for merge

### Phase 8: Agent teams (4-5 days)

**User value:** "I can spin up a persistent team of named agents that coordinate."

**Deliverables:**
- Team spec loader from `domains/<domain>/teams/<team>.yaml`
- `TeamCreate`, `SendMessage`, task list claiming primitives
- Shared task list with file-locked atomic claiming
- Mailbox
- State machine: `pending → claimed → running → completed | failed`
- Nested teams (max depth 2)
- Resumable teammate state via `dendrite resume <session>`

**Exit criteria:**
- Tests green: team creation, atomic claim, mailbox delivery, state machine, nested team depth limit, resume
- Manual: instantiate a code_review team; teammates self-claim and DM; kill and resume — teammates pick up where they left off

### Phase 9: Eval system (4-5 days)

**User value:** "I can grade any artifact's behavior against eval cases."

**Deliverables:**
- `src/eval.ts` — runner + loader + per-artifact result writer
- `src/judge.ts` — binary behavioral scoring (LLM-as-judge with binary prompt)
- Eval case loader (YAML → typed cases)
- `evals/results/<artifact>/{latest,history,weakness}` writes
- `summary.json` aggregation
- `dendrite eval [--target <path> | --all]`

**Exit criteria:**
- Tests green: eval runner end-to-end, judge with binary outputs, result writer, summary aggregation
- Manual: write an eval case for a skill; `dendrite eval --target` produces a score; `latest.json` and `history.jsonl` populated

### Phase 10: Evolution engine (5-7 days)

**User value:** "Dendrite improves its own skills against evals overnight."

**Deliverables:**
- `src/evolution.ts` — `evolveArtifact(path, opts)` and internal phases
- Filesystem candidate store at `~/.dendrite/projects/<p>/eval_runs/<id>/candidates/`
- Held-out eval handling (20% default)
- Pareto tracking (score, token_cost)
- Flip-centered gating
- Multi-model proposer rotation
- `dendrite evolve [--domain X --target Y --auto --cycles N --dashboard]`

**Exit criteria:**
- Tests green: candidate store writes, held-out separation, Pareto math, flip detection, multi-model rotation, full evolveArtifact integration
- Manual: pick a weak skill; `dendrite evolve --target` produces 20 candidates; winning one improves the eval score without regressing held-out cases or bloating tokens

### Phase 11: Dream — Tier 2 (3-4 days)

**User value:** "Dendrite consolidates and prunes its own memories overnight."

**Deliverables:**
- `src/dream.ts` Tier 2 (`runDream`)
- Three-gate trigger (time, sessions, lock)
- Lock-mtime-as-timestamp design
- Six-phase dream cycle including eval gate (per memory revert on regression)
- `dream_runs/<id>/` candidate store
- Retention policy (last 30 in full, older meta-only)
- `/dream`, `/dream --force`, `/dream --dry-run`
- DreamTask UI surface

**Exit criteria:**
- Tests green: gate ordering, lock acquire/rollback, six-phase cycle with eval revert, retention archival, kill rollback
- Manual: accumulate 5+ sessions over 24h; Dream fires automatically; runs eval gate; reverts a deliberately-broken consolidation; UI shows progress

### Phase 12: Bake / share / fork (2-3 days)

**User value:** "I can share a finely-tuned domain with someone else and they can fork mine."

**Deliverables:**
- `dendrite bake [--domain X --out file.bundle.yaml]` with quality gating
- `dendrite serve --bundle file.bundle.yaml`
- `dendrite init --from file.bundle.yaml` — unpack
- `dendrite diff a.bundle.yaml b.bundle.yaml`
- Hashing + integrity verification

**Exit criteria:**
- Tests green: bake walks domain inheritance correctly, serves bundles, fork unpacks back to live files, diff produces readable output
- Manual: bake an engineering domain; on a fresh clone, `dendrite init --from` reproduces it; `dendrite serve` runs from frozen bundle

---

### Total estimate

~40-53 working days across 12 phases. (Increased from v0.2 initial estimate of 36-49 due to expanded permission layer in Phase 2 (+2 days for pattern rules, path validation, command classification) and worktree isolation in Phase 7 (+2 days). The security investment is front-loaded — Phase 2's permission layer catches 95% of practical risk.) The first useful daily-driver moment is **end of Phase 5** (memory + SessionExtract); the first self-improving moment is **end of Phase 10** (evolution); the first complete vision is **end of Phase 11** (Dream).

Phases 1-5 (~3-4 weeks) deliver a usable, observable, **secure**, memory-equipped harness — at which point dogfooding becomes the primary feedback loop for the rest of the build.

---

## 19. Open Questions

These remain open after the v0.2 consolidation. Most are deliberate v0.x deferrals.

| # | Question | Default for v0.x |
|---|---|---|
| Q1 | MCP server mode (Dendrite consumed by Thalamus/Scion as MCP) | **Deferred.** Use subprocess shell-out if needed in interim. |
| Q2 | OS-level sandbox (`isolation: container`) | **Deferred to post-v0.x.** Worktree isolation (`isolation: worktree`) ships in Phase 7. Full OS sandbox (bubblewrap on Linux, sandbox-exec on macOS) deferred until Dendrite runs untrusted third-party bundles. Design the `SandboxPort` interface now; implement adapters later. |
| Q3 | Skill graduation to compiled tool | **Manual** for v0.x. Eventually: an evolution rule that promotes a skill with N+ uses and stable interface to a compiled tool, requiring human approval. |
| Q4 | Multi-user / shared sessions | **Out of scope** for v0.x. |
| Q5 | Web UI dashboard for evolve mode | **Stubbed** in Phase 10 (`--dashboard` flag); real dashboard is deferred. |
| Q6 | Cron / scheduled evolution | **Manual via OS cron** for v0.x; built-in scheduler later. |
| Q7 | Encrypted transcripts | **Plain JSONL** for v0.x. Add at-rest encryption if Dendrite's use case expands beyond solo. |
| Q8 | Memory across machines (sync) | **Out of scope** for v0.x. User can rsync `~/.dendrite/` if they choose. |
| Q9 | Domain composition (run two domains simultaneously) | **Decided no.** Inheritance only. Reopen if a real use case emerges. |

---

## Appendix A: Glossary

- **Artifact** — any markdown or YAML file in the evolvable layer with co-located eval cases. The unit of evolution.
- **Bake** — the process of inlining a domain into a frozen bundle for sharing or production use.
- **Candidate** — a proposed mutation, with full pre/post state preserved in the candidate store.
- **Domain** — the named bundle of skills/prompts/agents/teams/hooks specialized for a kind of work (e.g., `engineering`).
- **Dream** — the periodic memory consolidation cycle (Tier 2), eval-gated.
- **Evolvable layer** — the markdown/YAML files the agent may modify. Contrasted with the runtime core.
- **Forked agent** — a subagent that shares the parent's prompt cache for cheap execution.
- **Holdout** — an eval case that the mutator never sees, used at decide-time to detect overfitting.
- **Manifest** — the structured task description handed to a subagent; goal + constraints + success criteria + return format.
- **Memory** — durable cross-session knowledge stored in `~/.dendrite/memory/` (global) or `~/.dendrite/projects/<p>/memory/` (project).
- **Pareto frontier** — the set of non-dominated candidates across (eval_score, token_cost). Evolution rejects dominated candidates.
- **Profile** — *not used.* The Dendrite term is **domain**.
- **Runtime core** — the ~15% of Dendrite that is compiled TypeScript and not modifiable by the agent.
- **SessionExtract** — Tier 1 of Dream: per-turn extraction of new memories from the just-ended session.
- **Teammate** — a persistent, addressable agent in a team (vs. a one-shot subagent).
- **Transcript** — the full event stream of a session, owned by the transcript module.

---

*End of specification. Suggested next step: convert this into a PRD with ticket-sized user stories per phase, then begin Phase 1 with red/green TDD.*
