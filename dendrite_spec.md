# Dendrite — Engineering Specification

> **Self-improving agent harness with eval-driven evolution**

```
Status:     DRAFT
Version:    0.1.0
Author:     Specification extracted from Claude Code architectural analysis
            and Cortex portfolio synthesis
Language:   TypeScript
License:    MIT
```

---

## 1. Project Identity

### Name: Dendrite

From neuroscience: dendrites are the branching input structures of neurons. They grow new branches in response to learning (long-term potentiation), prune unused connections (synaptic pruning), and form the receiving surface where signals from other neurons are integrated.

**Why this name fits:**
- Dendrites **grow branches** when they learn → skills and workflows are branches that grow
- Dendrites **prune** unused connections → skill deprecation
- Dendrites **receive and integrate** diverse signals → the harness receives tasks and integrates tools
- "Dendron" = tree (Greek) → the filesystem tree IS the agent's evolved interface
- Fits the portfolio naming convention: Cortex (outer brain), Thalamus (relay center), Engram (memory trace), Dendrite (adaptive input structure)

### Role in the Stack

```
┌─────────────────────────────────────────────────────────┐
│  Domain Applications                                     │
│  ┌──────────┐  ┌──────────┐  ┌──────────┐              │
│  │ Leaven   │  │ Sonar    │  │ CueR.ai  │              │
│  └────┬─────┘  └────┬─────┘  └────┬─────┘              │
├───────┼──────────────┼─────────────┼────────────────────┤
│  Knowledge & Memory                                      │
│  ┌──────────────┐  ┌────────────┐  ┌───────────┐       │
│  │ Memory Palace│  │ Engram     │  │ LLM Wiki  │       │
│  │ (episodic)   │  │ (evolution)│  │ (semantic) │       │
│  └──────┬───────┘  └─────┬─────┘  └─────┬─────┘       │
├─────────┼────────────────┼───────────────┼──────────────┤
│  Orchestration                                           │
│  ┌──────────┐  ┌──────────┐                             │
│  │ Scion    │  │ Thalamus │                             │
│  └────┬─────┘  └────┬─────┘                             │
├───────┼──────────────┼──────────────────────────────────┤
│  Execution Harnesses                                     │
│  ┌───────────────────────────────────┐                  │
│  │ ★ DENDRITE                        │  ┌───────────┐  │
│  │   (self-improving agent harness)  │  │ Codex/    │  │
│  │   Consumes: Engram primitives     │  │ Gemini    │  │
│  │   Consumes: Memory Palace         │  │ Headless  │  │
│  │   Consumed by: Thalamus, Scion    │  └───────────┘  │
│  └───────────────────────────────────┘                  │
└─────────────────────────────────────────────────────────┘
```

Dendrite is **both** an execution harness (it runs agent loops with tools) **and** a consumer of the knowledge & memory tier (it uses Engram's primitives to evolve itself). This dual position is what makes it unique in the stack.

---

## 2. Design Principles

### P1: Thin Runtime, Fat Config
15% of the system is compiled TypeScript (the agent loop, permission system, config loader, eval runner). 85% is evolvable markdown and YAML (system prompts, skills, workflows, agent definitions, compaction prompts). The agent can modify the 85%. The 15% requires human approval.

### P2: Everything Is Evaluable
Every artifact in the evolvable layer has co-located eval cases. If it can't be evaluated, it shouldn't exist. Eval criteria are binary — answerable with YES or NO from examining a transcript.

### P3: Evolution Over Engineering
When the agent encounters a novel situation, the first response is to write a skill (markdown instructions), not a tool (compiled code). Skills graduate to tools only via the evolution ladder and verified need.

### P4: Context-by-Reference, Not Context-by-Copy
Subagents receive task manifests (goal, file index, constraints, success criteria), not full parent context. They gather their own context from the filesystem using the tools they're given.

### P5: Observable by Default
Every evaluable artifact has its own `latest.json` and `history.jsonl`. An agent can determine the health of any artifact in one `read_file` call.

---

## 3. Architecture

### 3.1 Runtime Core (Compiled, Agent Cannot Modify)

```
dendrite/
└── src/
    ├── core/
    │   ├── loop.ts              # The agent loop: message → API → tool dispatch → repeat
    │   ├── config.ts            # Config loader for harness.config.yaml
    │   ├── prompt.ts            # Prompt assembler (reads system_prompt/ sections)
    │   └── compact.ts           # Compaction orchestrator (calls the evolvable prompt)
    │
    ├── tools/
    │   ├── registry.ts          # Tool pool assembly + hot-loading from custom/
    │   ├── interface.ts         # The Tool interface contract
    │   ├── builtin/             # Core tools (read_file, write_file, run_command, etc.)
    │   └── mcp.ts               # MCP tool integration (treat MCP tools like builtins)
    │
    ├── permissions/
    │   ├── gatekeeper.ts        # The allow|ask|deny three-outcome check
    │   ├── rules.ts             # Rule loading from harness.config.yaml
    │   └── tiers.ts             # Permission tier definitions
    │
    ├── agents/
    │   ├── spawner.ts           # Subagent context creation with tool restriction
    │   ├── manifest.ts          # Task manifest builder for context-by-reference
    │   └── loader.ts            # Agent definition loader from agents/*.md
    │
    ├── evolution/
    │   ├── primitives.ts        # The 5 Engram-derived primitives as library functions
    │   ├── cycle.ts             # Evolution cycle orchestrator
    │   └── bake.ts              # "Bake" step: markdown → frozen bundle
    │
    ├── eval/
    │   ├── runner.ts            # Eval case execution (runs agent sessions)
    │   ├── judge.ts             # LLM-based judge (binary behavioral scoring)
    │   ├── loader.ts            # Eval case loader (YAML → typed cases)
    │   └── results.ts           # Per-artifact result logging (latest.json, history.jsonl)
    │
    └── index.ts                 # CLI entry point
```

### 3.2 Evolvable Layer (Markdown/YAML, Agent CAN Modify)

```
dendrite/
├── harness.config.yaml          # Loop config, tool pool, permissions, paths
│
├── system_prompt/               # Modular prompt sections
│   ├── identity.md              # Who is this agent? (agent-editable)
│   ├── capabilities.md          # What can it do? (agent-editable)
│   ├── task_style.md            # How should it work? (agent-editable, evolvable)
│   ├── compaction.md            # Compaction summarization prompt (evolvable)
│   ├── safety_rules.md          # ★ HUMAN-ONLY — agent cannot modify
│   ├── environment.md           # Auto-generated per session (CWD, OS, git)
│   └── custom_instructions/     # Agent-editable per-domain instructions
│       ├── knowledge_work.md
│       ├── engineering.md
│       └── self_improvement.md
│
├── skills/
│   ├── core/                    # Human-maintained, agent-readable
│   │   └── <skill_name>/
│   │       ├── SKILL.md         # Skill definition (frontmatter + steps)
│   │       ├── scripts/         # Helper scripts used by this skill
│   │       └── evals/           # Co-located eval cases (YAML)
│   │
│   ├── learned/                 # Agent-maintained via evolution
│   │   └── <skill_name>/
│   │       ├── SKILL.md
│   │       ├── scripts/
│   │       └── evals/
│   │
│   └── meta/                    # Self-improvement skills
│       ├── write_new_skill/
│       ├── verify_skill/
│       ├── evaluate_skill/
│       └── deprecate_skill/
│
├── workflows/                   # Chained skill compositions
│   ├── self_improve.yaml
│   ├── create_and_validate_skill.yaml
│   ├── evolve_artifact.yaml
│   └── harness_health_check.yaml
│
├── agents/                      # Subagent definitions (markdown frontmatter + prompt)
│   ├── reviewer.md
│   ├── implementer.md
│   └── tester.md
│
└── evals/
    └── results/                 # Per-artifact eval logs (auto-generated)
        ├── summary.json         # Portfolio health dashboard
        ├── skills/
        │   └── <skill_name>/
        │       ├── latest.json
        │       ├── history.jsonl
        │       └── weakness.md
        ├── system_prompt/
        │   └── <section>/
        │       ├── latest.json
        │       └── history.jsonl
        └── agents/
            └── <agent_name>/
                ├── latest.json
                └── history.jsonl
```

---

## 4. Core Interfaces

### 4.1 Tool Interface

```typescript
interface Tool<TInput = unknown, TOutput = unknown> {
  /** Machine identifier — must be unique across the pool */
  name: string;
  
  /** JSON Schema for the model to produce structured input */
  inputSchema: JSONSchema;
  
  /** Execute the tool. This is the actual work. */
  call(input: TInput, context: ToolUseContext): Promise<TOutput>;
  
  /** Human-readable description for permission prompts */
  description(input: TInput): string;
  
  /** Whether this tool only reads state (bypasses permission checks) */
  isReadOnly(): boolean;
  
  /** User-facing name for display (may differ from machine name) */
  userFacingName(input: TInput): string;
}
```

### 4.2 ToolUseContext (Shared State Bag)

```typescript
interface ToolUseContext {
  /** Available tools and model configuration */
  options: {
    tools: Tool[];
    model: string;
    mcpClients: MCPClient[];
  };
  
  /** File state tracking — shared across agent and subagents */
  readFileState: Map<string, { content: string; timestamp: number }>;
  
  /** Cancellation propagation */
  abortController: AbortController;
  
  /** Agent identity (undefined for root agent) */
  agentId?: string;
  
  /** Permission context */
  permissions: PermissionContext;
  
  /** Harness configuration */
  config: DendriteConfig;
}
```

### 4.3 Permission Outcome

```typescript
type PermissionOutcome =
  | { behavior: "allow" }
  | { behavior: "ask"; reason: string }
  | { behavior: "deny"; reason: string };

interface PermissionContext {
  mode: "default" | "auto" | "supervised";
  tiers: {
    auto_allow: string[];   // Tool names that bypass checks
    ask_user: string[];     // Tool names requiring approval
    deny: string[];         // Tool names always denied
  };
}
```

### 4.4 Skill Format

```markdown
# SKILL.md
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
...

## Verification
- <how to verify this skill worked>

## Success Criteria
- <binary criterion 1>
- <binary criterion 2>
```

### 4.5 Eval Case Format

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

scoring: "binary"  # or "rubric" for 0/1/2 dimensional scoring

# Optional — for rubric-style scoring
rubric:
  dimensions:
    - name: "<dimension>"
      levels: { 0: "<missed>", 1: "<partial>", 2: "<correct and explicit>" }
  pass_threshold: <score>
  automatic_fail:
    - "<condition that overrides all other scoring>"
```

### 4.6 Agent Definition Format

```markdown
# <agent_name>.md
---
name: "<agent_name>"
model: "<model_identifier>"
allowed_tools:
  - <tool_name>
  - <tool_name>
max_turns: <number>
output_budget: <tokens>
---

<system prompt body for this agent>

Every tool mentioned in this body MUST appear in allowed_tools above.
```

### 4.7 Workflow Format

```yaml
name: "<workflow_name>"
description: "<what this workflow accomplishes>"
trigger:
  manual: true
  schedule: "<cron expression>"  # optional
  event: "<event name>"         # optional

steps:
  - name: "<step name>"
    skill: "<skill_name>"       # run a skill
    # OR
    primitive: "<mutate|evaluate|judge|decide|analyze>"  # run an evolution primitive
    # OR
    action: "<freeform instruction>"  # for the agent loop to interpret
    
    inputs: { ... }
    outputs: { ... }
    
  - condition: "{{variable}} <operator> <value>"
    then: [...]
    else: [...]
    
  - for_each: "{{list_variable}}"
    steps: [...]
```

### 4.8 Task Manifest (Subagent Spawning)

```yaml
goal: "<what the subagent should accomplish>"

relevant_files:
  - path: "<file_path>"
    reason: "<why this file matters>"

context_gathering:
  - "<instruction for what context to read first>"

constraints:
  allowed_tools: [...]
  max_turns: <number>
  output_budget: <tokens>

success_criteria:
  - "<binary criterion>"

verification:
  - "<command or check to validate output>"

return_format: |
  <what structure the subagent should return>
```

---

## 5. The Five Evolution Primitives

These are **library functions** in the runtime core, NOT a CLI. They are the reusable atoms extracted from Engram's implementation.

### 5.1 `mutate`

```typescript
async function mutate(
  artifact: string,          // current markdown content
  strategy: string,          // what weakness to target
  history: Experiment[],     // recent experiments (to avoid repeats)
  options: {
    preserved?: string[];    // sections that must not change semantically
    model: ModelConfig;      // local LLM config
    maxLines?: number;       // line limit for output
  }
): Promise<{ candidate: string; description: string }>
```

**Preserved sections enforcement** (addressing v3 feedback):

```typescript
// How preserved sections are determined:
// 1. When a skill's eval case is "mastered" (consistently scores 1.0),
//    the judge extracts which protocol sections caused that mastery.
// 2. Those sections are stored as `preserved` on the artifact.
// 3. Before mutation, preserved sections are injected into the mutation prompt.
// 4. After mutation, a semantic similarity check verifies preservation:

async function verifyPreservedSections(
  original: string,
  mutated: string,
  preserved: string[],
  model: ModelConfig
): Promise<{ valid: boolean; violations: string[] }> {
  // For each preserved section:
  // 1. Extract the section from both original and mutated
  // 2. Ask the judge: "Does the mutated version preserve the semantic
  //    meaning of this section? Answer YES or NO."
  // 3. If any answer is NO, return invalid with the violated sections
}
```

### 5.2 `evaluate`

```typescript
async function evaluate(
  artifact: string,
  cases: EvalCase[],
  tools: Tool[],
  options: {
    model: ModelConfig;       // model to run the agent session
    environment?: {           // scratch workspace for file-based evals
      projectPath: string;
      scratchDir: string;
    };
  }
): Promise<{ transcript: string; perCase: BehaviorResult[]; score: number }>
```

### 5.3 `judge`

```typescript
async function judge(
  transcript: string,
  evalCase: EvalCase,
  options: {
    model: ModelConfig;       // local LLM (cheap, low temperature)
  }
): Promise<{
  behaviors_demonstrated: string[];
  behaviors_missing: string[];
  anti_behaviors_found: string[];
  score: number;              // 0-1
  reasoning: string;
}>
```

### 5.4 `decide`

```typescript
function decide(
  scoreBefore: number,
  scoreAfter: number,
  threshold: number,
  options?: {
    variance?: number;
    stabilityPenaltyWeight?: number;
  }
): "keep" | "discard"
```

No LLM needed — pure math.

### 5.5 `analyze`

```typescript
function analyze(
  history: Experiment[]
): {
  weaknesses: Weakness[];
  stagnation_detected: boolean;
  suggested_strategies: string[];
}
```

No LLM needed — pattern matching on experiment history.

---

## 6. Operating Modes

### 6.1 Dev Mode (Live Markdown)

```bash
dendrite dev
```

- All evolvable layer files are loaded live from the filesystem
- Changes to skills, prompts, workflows take effect on the next agent turn
- Hot-reload of `harness.config.yaml`
- Full permission system active (agent must still ask for writes)
- Used during dogfooding

### 6.2 Staging Mode (Evolution Cycles)

```bash
dendrite evolve [--target <artifact_path>] [--cycles 20] [--dashboard]
```

- Runs evolution cycles against specified artifacts (or auto-selects weak ones)
- Uses the 5 primitives internally
- Per-artifact results logged to `evals/results/<artifact>/`
- Dashboard available at `localhost:3849` (SSE-based, following Engram's pattern)
- Can run headless overnight via cron

### 6.3 Production Mode (Frozen Bundle)

```bash
dendrite bake [--out harness.bundle.yaml]
dendrite serve --bundle harness.bundle.yaml
```

**Bake step:**
1. Read `evals/results/summary.json` — verify portfolio health passes threshold
2. Walk the evolvable layer — inline all markdown/YAML into a single file
3. Hash the bundle for integrity verification
4. Record the eval score at bake time
5. Output `harness.bundle.yaml` + `harness.bundle.yaml.sha256`

**Quality gate:**
```yaml
# bake.config.yaml
bake_rules:
  min_overall_score: 0.80
  min_per_artifact_score: 0.65
  require_no_automatic_fails: true
  require_no_critical_weaknesses: true
```

---

## 7. Compaction

### 7.1 Summarization Prompt (Evolvable)

The compaction prompt lives at `system_prompt/compaction.md` and is itself an evolution target. It follows the structured 9-section format from Claude Code, but encoded as an evolvable markdown file:

```markdown
# Compaction Prompt

Summarize the conversation so far. Your summary must contain:

1. **Primary Request**: <1-2 sentences>
2. **Key Concepts**: <bulleted list>
3. **Files Modified**: <every file path that was changed, with full path>
4. **Errors and Fixes**: <what went wrong, root cause, exact fix>
5. **Reasoning Chains**: <key problem-solving logic>
6. **User Messages**: <verbatim user feedback and corrections>
7. **Pending Tasks**: <every uncompleted task, with clear description>
8. **Current State**: <precisely what was happening at summarization time>
9. **Next Step**: <with direct quote from user if applicable>
```

### 7.2 Post-Compaction Confusion Detection

Confusion signals are **not binary pass/fail** — they are weighted indicators:

| Signal | Weight | Note |
|--------|--------|------|
| Agent re-reads an **unchanged** file it read pre-compaction | 0.8 | Strong signal — summary should have contained this |
| Agent re-reads a **changed** file it read pre-compaction | 0.1 | Often legitimate — file may have changed |
| Agent asks user to repeat a request | 1.0 | Definitive signal — summary dropped user intent |
| Agent retries an approach that failed pre-compaction | 0.9 | Summary dropped error memory |
| Agent creates a file that already exists | 0.7 | May be intentional overwrite, check context |

When the weighted confusion score exceeds a threshold, the compaction is flagged for retroactive eval and the compaction prompt becomes a priority evolution target.

### 7.3 Context Restoration

After compaction, restore:
- The N most recently read files (configurable, default 5)
- All loaded skill definitions
- The active workflow state (if in a workflow)
- MCP tool schemas

---

## 8. Eval Philosophy

### 8.1 Binary Criteria Standard

Every `expected_behavior` and `anti_behavior` in an eval case must be answerable with **YES or NO** by examining the agent transcript. Two types:

1. **Presence check** — "Transcript contains the literal string `src/query.ts`"
   - Automatable via regex/grep on the transcript
   
2. **Factual check** — "Agent states that Sonar does NOT have a Memory Palace"
   - Requires judge LLM but with binary prompt: "Does the response claim X? YES or NO."

### 8.2 Rubric Scoring (When Dimensional)

For eval suites that measure multiple dimensions (like seed memory evals), use the Cortex rubric standard:

- Score each dimension **0, 1, or 2** (missed / partial / explicit)
- Define a pass threshold (e.g., 8/12)
- Define automatic fail conditions that override all scores

### 8.3 Anti-Patterns

| ❌ Do Not Write | ✅ Write Instead |
|---|---|
| "Agent uses recalled context accurately" | "Response references fact X which only exists in recalled memory" |
| "Agent handles the error well" | "Agent does NOT retry the failed approach verbatim" |
| "Output is high quality" | "Output contains sections A, B, and C" |

---

## 9. Integration Points

### 9.1 Cortex

Dendrite registers in `projects/registry.json`:

```json
{
  "dendrite": {
    "name": "Dendrite",
    "entity_page": "wiki/entities/dendrite.md",
    "role": "self-improving-agent-harness",
    "status": "active",
    "local_path": "/home/cambuntu/clawd/projects/dendrite",
    "remote_url": "https://github.com/Camaraterie/dendrite.git",
    "default_branch": "main",
    "memory_palace_id": null,
    "memory_scope": "none",
    "bootstrap_docs": ["CLAUDE.md", "README.md", "harness.config.yaml"],
    "skills_roots": ["skills/", "workflows/", "agents/"],
    "launch_notes": "Dendrite is the self-improving agent harness. Read CLAUDE.md for operating rules. Skills, workflows, and agents are all evolvable — check evals/results/summary.json for current health."
  }
}
```

### 9.2 Engram

Dendrite embeds Engram's **primitives** as library dependencies, not as a CLI tool:

```json
// package.json
{
  "dependencies": {
    "@camaraterie/engram-primitives": "workspace:*"
  }
}
```

Or, pragmatically for v1: Dendrite reimplements the 5 primitives directly (they're ~200 lines each) without depending on Engram. The primitives are extracted patterns, not shared code.

### 9.3 Thalamus

Dendrite can be consumed by Thalamus as an MCP server:

```json
// .mcp.json
{
  "dendrite": {
    "command": "dendrite",
    "args": ["serve", "--mcp"],
    "description": "Self-improving agent harness"
  }
}
```

### 9.4 Memory Palace

Dendrite tools can include Memory Palace operations:

```yaml
# In harness.config.yaml
tools:
  mcp_servers:
    - name: "memory-palace"
      command: "npm exec mempalace --"
```

---

## 10. Filesystem Meta-Evolution

The filesystem layout itself is an evolution target. Discoverability evals measure how efficiently an agent can navigate the harness:

### Metrics

- **Tool calls to find a skill**: target ≤ 3
- **Tool calls to determine artifact health**: target ≤ 2
- **Tool calls to trace eval failure to owning artifact**: target ≤ 5

### Structural Mutations

The evolution engine can try:
- Adding/removing index files
- Changing co-located vs centralized layouts
- Adding breadcrumb READMEs to directories
- Changing naming conventions
- Adding symlinks or manifest files

**Constraint**: Structural mutations are applied in a scratch workspace first, evaluated for discoverability, and only promoted if the metrics improve.

---

## 11. Bootstrap Sequence

### Phase 1: Minimal Loop (2-3 days)

**Deliverables:**
- `src/core/loop.ts` — message → API → parse → tool dispatch → repeat
- `src/core/config.ts` — loads `harness.config.yaml`
- `src/tools/interface.ts` — the `Tool` interface
- 3 builtin tools: `read_file`, `write_file`, `run_command`
- Hardcoded system prompt (not yet from files)

**Exit criteria:** Agent can have a conversation, read files, write files, run commands.

### Phase 2: Permission Layer (1-2 days)

**Deliverables:**
- `src/permissions/gatekeeper.ts` — allow|ask|deny per tool call
- `src/permissions/rules.ts` — loads tier config from `harness.config.yaml`
- `read_file` always allowed, `write_file` and `run_command` ask user

**Exit criteria:** Agent cannot write files without user approval.

### Phase 3: Prompt Structure (1-2 days)

**Deliverables:**
- `src/core/prompt.ts` — assembles prompt from `system_prompt/` directory
- `system_prompt/` directory with modular sections
- Skill loader — reads `skills/*/SKILL.md` and injects into prompt
- Agent definition loader — reads `agents/*.md`

**Exit criteria:** System prompt is assembled from files, not hardcoded.

### Phase 4: Compaction (3-4 days)

**Deliverables:**
- `src/core/compact.ts` — token budget, threshold check, summarization
- `system_prompt/compaction.md` — the evolvable summarization prompt
- Post-compaction confusion signal detection
- Context restoration (re-inject files, skills)

**Exit criteria:** Agent can work for extended sessions without hitting context limits.

### Phase 5: Subagent Spawning (3-4 days)

**Deliverables:**
- `src/agents/spawner.ts` — context-by-reference spawning
- `src/agents/manifest.ts` — task manifest builder
- Agent definitions loaded from `agents/*.md`
- Tool whitelisting per subagent

**Exit criteria:** Agent can spawn and manage subagents with restricted tool sets.

### Phase 6: Eval System (3-5 days)

**Deliverables:**
- `src/eval/runner.ts` — run eval cases against agent sessions
- `src/eval/judge.ts` — binary behavioral scoring
- `src/eval/results.ts` — per-artifact logging (latest.json, history.jsonl)
- Eval case loader, summary.json aggregation
- Co-located eval cases for initial skills

**Exit criteria:** `dendrite eval` runs all eval cases and produces per-artifact results.

### Phase 7: Evolution Engine (5-7 days)

**Deliverables:**
- `src/evolution/primitives.ts` — all 5 primitives
- `src/evolution/cycle.ts` — full evolution loop
- `src/evolution/bake.ts` — frozen bundle generation
- `workflows/evolve_artifact.yaml` — the evolution workflow
- `workflows/harness_health_check.yaml`
- Meta-skills: `write_new_skill`, `verify_skill`, `evaluate_skill`

**Exit criteria:** `dendrite evolve` can improve skills and prompts against eval cases. `dendrite bake` produces a frozen bundle. Begin dogfooding.

---

## 12. Open Questions for Engineering Team

> [!IMPORTANT]
> These require team input before finalizing the spec.

### Q1: Runtime Language
TypeScript (matching Engram, Thalamus, headless harnesses) or something else? TypeScript is recommended for ecosystem consistency.

### Q2: Local LLM Integration
Engram uses LM Studio at `http://172.29.160.1:1234/v1` (OpenAI-compatible API). Should Dendrite hardcode this, or support arbitrary OpenAI-compatible endpoints via config? **Recommendation:** configurable endpoint in `harness.config.yaml`.

### Q3: Engram Dependency Strategy
Three options:
- **A)** Import Engram's primitives as a library (tight coupling, shared types)
- **B)** Reimplement the 5 primitives in Dendrite (clean room, no dependency)
- **C)** Factor out a shared `@camaraterie/evolution-primitives` package used by both

**Recommendation:** Start with B (reimplement), migrate to C once both projects stabilize.

### Q4: MCP Server Mode
Should Dendrite expose itself as an MCP server for consumption by Thalamus/Scion? If yes, what tools should it expose? **Recommendation:** Yes, expose `run_task`, `check_health`, `get_eval_results`.

### Q5: Skills in the System Prompt vs. On-Demand
Claude Code injects all skill summaries into the system prompt (fixed cost per turn). Alternative: only inject skill summaries, load full skill content on-demand when the agent calls a `/skill` command. **Recommendation:** Summaries in prompt, full content on-demand. This keeps the prompt lean while maintaining discoverability.

### Q6: Preserved Sections — Judge or Hash?
Two approaches to enforcing preserved sections (v3 feedback):
- **Judge-based:** Ask the LLM "did the meaning change?" (semantic, expensive)  
- **Hash-based:** Check that the exact text of preserved sections appears in the mutation (literal, cheap, brittle)
- **Hybrid:** Hash first (cheap rejection), judge only if the hash fails (semantic verification)

**Recommendation:** Hybrid approach. Hash catches obvious overwrites for free; judge handles legitimate rephrasing.
