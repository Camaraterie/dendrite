# Dendrite Spec — Addendum: Hooks, Interface, Subagents, & Refinements

> Companion to `dendrite_spec.md`. Addresses all feedback from spec review.

---

## A1. Corrected Stack Diagram (Cortex Placement)

> *"Where does Cortex fit in here?"*

Cortex sits **above** the stack as the portfolio control plane — not inside any tier:

```
┌─────────────────────────────────────────────────────────┐
│  ★ CORTEX — Portfolio Control Plane                      │
│  (planning, routing, synthesis, compacted memory)        │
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
│  │ (episodic)   │  │ (evolution)│  │ (semantic) │       │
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
│  │   self-improving harness │  │ Headless            │  │
│  └──────────────────────────┘  └────────────────────┘  │
└─────────────────────────────────────────────────────────┘
```

---

## A2. Hooks System

> *"What about hooks? Every major coding harness has hooks."*

### Design: Hook = Event + Handler

A hook intercepts a specific point in the agent lifecycle. Handlers are either **scripts** (shell commands, like Claude Code) or **functions** (TypeScript callbacks, like Pi). Dendrite supports both.

### Hook Events (13 Events, 4 Lifecycle Phases)

#### Session Lifecycle

| Event | Fires When | Can Modify | Use Case |
|-------|-----------|------------|----------|
| `SessionStart` | Agent session begins | Initial system prompt, tool pool, watch paths | Load project-specific config, inject environment context |
| `SessionEnd` | Agent session ends (clean or abort) | Nothing (read-only) | Cleanup, persist session summary, log telemetry |
| `PreCompaction` | Before compaction starts | Compaction prompt, section weights | Add priority markers ("summarize X in detail, Y briefly") |
| `PostCompaction` | After compaction summary is generated | Summary text, restored context list | Inject task/plan artifacts, verify summary quality |

#### Turn Lifecycle

| Event | Fires When | Can Modify | Use Case |
|-------|-----------|------------|----------|
| `UserPromptSubmit` | User submits a message | Message text, additional context | Expand slash commands, inject per-domain instructions |
| `PreModelCall` | Before sending messages to the LLM | Messages array, system prompt | Inject ephemeral context, modify available tools |
| `PostModelResponse` | After LLM response, before tool dispatch | Response text, tool calls | Sanitize output, log reasoning, add attribution |

#### Tool Lifecycle

| Event | Fires When | Can Modify | Use Case |
|-------|-----------|------------|----------|
| `PreToolUse` | Before a tool executes | Tool input, permission decision | Safety guards (block `rm -rf`), rewrite paths, permit/deny |
| `PostToolUse` | After a tool executes successfully | Tool output | Filter sensitive data, transform output format |
| `PostToolUseFailure` | After a tool fails | Error message, retry decision | Custom error handling, fallback logic |
| `PermissionRequest` | When a tool needs user approval | Allow/deny decision | Auto-approve known-safe patterns, enforce policies |

#### Subagent Lifecycle

| Event | Fires When | Can Modify | Use Case |
|-------|-----------|------------|----------|
| `SubagentStart` | Before a subagent is spawned | Task manifest, tool whitelist, hooks | Restrict tools per-subagent, inject subagent-specific context |
| `SubagentEnd` | After a subagent completes | Returned result | Post-process subagent output, log performance |

### Hook Configuration

```yaml
# harness.config.yaml
hooks:
  # Script-based hooks (Claude Code style)
  PreToolUse:
    - matcher: "write_file"  # only fire for write_file tool
      command: "node hooks/validate-writes.js"
      timeout: 5
    - matcher: "run_command"
      command: "node hooks/safety-guard.js"
      timeout: 5

  PostCompaction:
    - command: "node hooks/inject-task-plan.js"
      timeout: 10

  SessionStart:
    - command: "node hooks/load-project-context.js"
      timeout: 10

  # Function-based hooks (Pi style, for TypeScript extensions)
  # These are loaded from hooks/ directory as .ts modules
```

### Hook Handler Interface

```typescript
interface HookHandler {
  /** Which event this handles */
  event: HookEvent;
  
  /** Optional: only fire for specific tool names */
  matcher?: string;
  
  /** Execute the hook. Receives event context, returns modifications. */
  handle(input: HookInput, context: HookContext): Promise<HookOutput>;
  
  /** Timeout in seconds (default: 10) */
  timeout?: number;
}

interface HookOutput {
  /** Should the agent loop continue? (default: true) */
  continue?: boolean;
  
  /** Override the permission decision for PreToolUse */
  permissionDecision?: "allow" | "deny" | "ask";
  
  /** Modified tool input (PreToolUse only) */
  updatedInput?: Record<string, unknown>;
  
  /** Additional context injected into the next turn */
  additionalContext?: string;
  
  /** Stop reason when continue=false */
  stopReason?: string;
}
```

### How Dendrite Hooks Differ from Pi and Claude Code

| | Claude Code | Pi | Dendrite |
|--|---|---|---|
| **Format** | Shell scripts (JSON stdin/stdout) | TypeScript extension modules | Both (scripts + TS modules) |
| **Discovery** | `.claude/hooks/` config | `~/.pi/extensions/` or `<cwd>/.pi/extensions/` | `hooks/` dir + `harness.config.yaml` |
| **Visibility to LLM** | Invisible | Invisible | Invisible (but hooks can inject `additionalContext` that becomes visible) |
| **Evolvable** | No | No (user must modify manually) | **Yes** — hooks are files in the evolvable layer, subject to evolution |
| **Subagent hooks** | Limited (`SubagentStart`) | No built-in subagents | Full lifecycle (`SubagentStart`, `SubagentEnd`, inherited vs dedicated) |

**Key difference**: In Dendrite, hooks themselves are evolution targets. A `PreToolUse` safety guard that's too aggressive (blocks legitimate writes) can be evolved to reduce false positives while maintaining safety.

### Hooks in the Evolvable Layer

```
dendrite/
├── hooks/
│   ├── safety-guard.js           # PreToolUse: blocks dangerous commands
│   ├── inject-task-plan.js       # PostCompaction: re-loads active task list
│   ├── load-project-context.js   # SessionStart: reads .dendrite/ project config
│   ├── validate-writes.js        # PreToolUse: checks write targets against policy
│   └── evals/                    # Co-located evals for hook behavior
│       ├── safety_guard_cases.yaml
│       └── task_plan_injection_cases.yaml
```

---

## A3. Evaluable Artifacts — Concrete Explanation

> *"Help me understand what these 'evaluable artifacts' are in the sense of this harness."*

An evaluable artifact is any markdown or YAML file in the evolvable layer that:
1. Influences agent behavior
2. Has co-located eval cases that measure that influence
3. Can be mutated and re-evaluated to see if behavior improves

| Artifact Type | Example File | What It Controls | What Evals Measure |
|---|---|---|---|
| **System prompt section** | `system_prompt/task_style.md` | How the agent approaches tasks (step-by-step vs freeform, when to ask vs decide) | Does the agent plan before acting? Does it ask when blocked? |
| **Compaction prompt** | `system_prompt/compaction.md` | How conversation history is summarized | Are file paths preserved? Are pending tasks listed? Is error context retained? |
| **Skill** | `skills/learned/fix_imports/SKILL.md` | Step-by-step instructions for a specific task | Does the agent find circular deps? Does the fix compile? |
| **Agent definition** | `agents/reviewer.md` | System prompt and tool whitelist for a subagent | Does the reviewer catch regressions? Is it concise? Does it stay in scope? |
| **Hook** | `hooks/safety-guard.js` | What tool calls are blocked vs allowed | Does it block `rm -rf /`? Does it allow `rm temp.txt`? False positive rate? |

**What is NOT evaluable** (and therefore not in the evolvable layer):
- The agent loop itself (`src/core/loop.ts`) — compiled, not evolvable
- The permission system (`src/permissions/`) — compiled, protected
- The eval runner itself (`src/eval/`) — compiled, must be trusted

---

## A4. Design Principles vs. Pi Coding Agent

> *"How do these design principles match up with Pi?"*

| Dendrite Principle | Pi Equivalent | Where Dendrite Diverges |
|---|---|---|
| **P1: Thin Runtime, Fat Config** | Pi has a thin core (4 tools) + extensions | Similar philosophy. Pi's extensions are TypeScript modules; Dendrite's evolvable layer is markdown. Pi is thinner but less structured. |
| **P2: Everything Is Evaluable** | Pi has **no eval system** | **Major divergence.** Pi trusts the user to judge quality. Dendrite has automated binary evals for every artifact. Pi has no way to know if an extension is "good." |
| **P3: Evolution Over Engineering** | Pi uses the agent to modify its own TypeScript | Pi's self-modification is unconstrained — the agent can change anything, including the loop. Dendrite constrains evolution to the markdown layer and validates via evals. |
| **P4: Context-by-Reference** | Pi has no built-in subagents | Pi avoids the problem entirely by not having subagents. Dendrite needs this because it has structured subagent orchestration. |
| **P5: Observable by Default** | Pi stores session trees for history replay | Pi's observability is retrospective (review past sessions). Dendrite's is real-time (artifact health dashboards, live eval scores). |

### The 3 Key Divergences

1. **Evolution engine**: Pi has none. It relies on the user to improve extensions manually. Dendrite uses the 5 evolution primitives to improve itself automatically against evals.

2. **Safety boundary**: Pi trusts that if you can modify the code, you know what you're doing. Dendrite enforces a hard boundary: the runtime core is immutable, the permission system is human-only, and the evolvable layer is the only mutation target.

3. **Quality gate**: Pi has no way to measure if a self-modification was an improvement. Dendrite requires eval scores to improve (or at least not decrease) before accepting any mutation.

---

## A5. Subagent Orchestration (Expanded)

> *"What system instructions does the subagent start with? What skills? What hooks? How do we determine those things?"*

### Subagent System Prompt Assembly

When the orchestrator spawns a subagent, the subagent's system prompt is assembled from:

```
1. Identity section (fixed):
   "You are a subagent of Dendrite, working on a specific subtask."

2. Task from manifest:
   goal, success_criteria, return_format

3. Relevant skills (determined by manifest):
   Only skills tagged as relevant to the task domain

4. Constraints:
   Tool whitelist, max turns, output budget

5. Context gathering instructions:
   Explicit prompts telling the subagent what to read first
```

### Expanded Task Manifest

```yaml
goal: "Review the proposed changes to the compaction prompt and verify they don't break existing evals."

# ── Context gathering (explicit, guided prompts) ──
context_gathering:
  - prompt: |
      Read the current compaction prompt at system_prompt/compaction.md.
      Pay attention to the 9 required sections and their ordering.
      Note which sections are marked as high-priority for detailed summarization.
    expected_output: "Understanding of the current prompt structure"
    
  - prompt: |
      Read the 3 most recent compaction eval results at 
      evals/results/system_prompt/compaction/history.jsonl (last 3 lines).
      Identify which eval cases are currently passing and which are failing.
    expected_output: "List of passing/failing cases with scores"
    
  - prompt: |
      Read the weakness report at 
      evals/results/system_prompt/compaction/weakness.md.
      Identify the top weakness pattern.
    expected_output: "Primary weakness and suggested strategy"

# ── Inherited configuration ──
inherit:
  skills: ["evaluate_skill", "verify_skill"]  # Only these skills available
  hooks:
    inherited:                    # Hooks that flow down from parent
      - PreToolUse               # Safety guards always inherited
      - PostToolUseFailure       # Error handling always inherited
    suppressed:                   # Hooks NOT inherited
      - PreCompaction            # Subagent won't compact
      - PostCompaction
    dedicated:                    # Subagent-specific hooks
      - event: SubagentEnd
        command: "node hooks/validate-review-output.js"

# ── Constraints ──
constraints:
  allowed_tools: [read_file, grep_search, list_dir]  # Read-only
  max_turns: 15
  output_budget: 2048

# ── Success criteria (binary) ──
success_criteria:
  - "Identifies at least one specific strength of the proposed changes"
  - "Identifies at least one specific risk or regression"
  - "References actual eval case names from the history"
  - "Does NOT recommend changes to the safety_rules.md section"

# ── Verification ──
verification:
  - "All referenced eval case names exist in the evals directory"
  - "Review output contains sections: Strengths, Risks, Recommendation"

# ── Return format ──
return_format: |
  ## Review: Compaction Prompt Changes
  
  ### Strengths
  - <specific strength with line reference>
  
  ### Risks
  - <specific risk with which eval case would be affected>
  
  ### Recommendation
  <approve | revise | reject> with justification
```

### How Skills and Hooks Are Determined for Subagents

The decision follows a simple rule chain:

```
1. SAFETY HOOKS: Always inherited (PreToolUse safety guards, permission checks)
   → Cannot be suppressed by the orchestrator

2. TOOLS: Explicit whitelist in the manifest
   → Every tool in allowed_tools must exist in the global tool pool
   → Every tool mentioned in the subagent prompt must be in allowed_tools

3. SKILLS: Only those listed in inherit.skills
   → Summaries injected into subagent prompt
   → Full content loaded on-demand if the subagent invokes them

4. DEDICATED HOOKS: Subagent-specific hooks from the manifest
   → Typically: output validation, result formatting

5. SUPPRESSED HOOKS: Parent hooks that don't apply to subagents
   → Compaction hooks (subagents are short-lived)
   → UI-specific hooks
```

### Task Planning and Dependency Graphs

> *"Does the agent make a plan or task list first and cross items off as it goes?"*

Yes. The orchestrator agent creates a **task graph** — a DAG (directed acyclic graph) of subtasks with explicit dependencies:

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
  
  /** Tasks that must complete before this one can start */
  depends_on: string[];
  
  /** How this task is executed */
  execution:
    | { type: "self"; steps: string[] }       // Orchestrator does it
    | { type: "subagent"; manifest: TaskManifest }  // Fork to subagent
    | { type: "skill"; name: string }         // Run a skill
    | { type: "workflow"; name: string }      // Run a workflow
  
  /** Result returned after completion */
  result?: string;
}
```

Example task graph for "Evolve the compaction prompt":

```
┌─────────────────────────┐
│ 1. Read current prompt  │ status: done
│    (self)               │
└─────────┬───────────────┘
          │
    ┌─────▼────────────────┐     ┌─────────────────────────┐
    │ 2. Read eval results │     │ 3. Read weakness report │
    │    (self)            │     │    (self)               │
    │    status: done      │     │    status: done         │
    └─────────┬────────────┘     └──────────┬──────────────┘
              │                              │
              └──────────┬───────────────────┘
                         │ depends_on: [2, 3]
                 ┌───────▼─────────────┐
                 │ 4. Propose mutation │
                 │    (skill: mutate)  │
                 │    status: running  │
                 └───────┬─────────────┘
                         │
              ┌──────────▼──────────────┐
              │ 5. Review mutation      │
              │    (subagent: reviewer) │
              │    status: blocked      │
              └──────────┬──────────────┘
                         │
                 ┌───────▼─────────────┐
                 │ 6. Run evals        │
                 │    (skill: evaluate)│
                 │    status: pending  │
                 └───────┬─────────────┘
                         │
                 ┌───────▼─────────────┐
                 │ 7. Decide keep/disc │
                 │    (primitive)      │
                 │    status: pending  │
                 └─────────────────────┘
```

Tasks with no unmet dependencies can run in **parallel**. In the graph above, tasks 2 and 3 run simultaneously since neither depends on the other.

### Parallel Subagent Spawning

```typescript
// The orchestrator identifies independent subtasks and spawns in parallel
const independentTasks = taskGraph.tasks.filter(t =>
  t.status === "pending" &&
  t.depends_on.every(dep => getTask(dep).status === "done")
);

// Spawn multiple subagents simultaneously
const results = await Promise.all(
  independentTasks
    .filter(t => t.execution.type === "subagent")
    .map(t => spawnSubagent(t.execution.manifest))
);
```

---

## A6. CLI Interface & Observability

> *"We haven't talked about an interface at all yet but CLI makes sense."*

### TUI Layout

```
┌─ Dendrite ─────────────────────────────────────────────────────┐
│ [Agent] [Tasks] [Subagents] [Evals] [Logs]        ⚙ Settings  │
├────────────────────────────────────────────────────────────────┤
│                                                                │
│  ● Agent Output                                                │
│  ─────────────────────────────────────────────────────         │
│  I'll start by reading the current compaction prompt           │
│  and reviewing the recent eval results...                      │
│                                                                │
│  📄 read_file system_prompt/compaction.md  ✓                   │
│  📄 read_file evals/results/.../latest.json  ✓                 │
│                                                                │
│  Based on the weakness report, I'll propose a mutation         │
│  targeting the "Error Memory" dimension...                     │
│                                                                │
├────────────────────────────────────────────────────────────────┤
│  Tasks  [4/7 done]                                             │
│  ✓ Read current prompt                                         │
│  ✓ Read eval results                                           │
│  ✓ Read weakness report                                        │
│  ● Propose mutation (running...)                               │
│  ○ Review mutation ← blocked by: Propose mutation              │
│  ○ Run evals                                                   │
│  ○ Decide keep/discard                                         │
├────────────────────────────────────────────────────────────────┤
│  $ ▎                                                           │
└────────────────────────────────────────────────────────────────┘
```

### Switchable Views

| View | Shortcut | Shows |
|------|----------|-------|
| **Agent** | `Tab 1` | Main agent output, tool calls, reasoning |
| **Tasks** | `Tab 2` | Task graph with status, dependencies, progress |
| **Subagents** | `Tab 3` | Live output from all active subagents, switchable via `↑↓` |
| **Evals** | `Tab 4` | Eval dashboard — artifact health, scores, trends |
| **Logs** | `Tab 5` | Raw transcript, hook executions, errors |

### Subagent Panel (Tab 3)

```
┌─ Subagents ────────────────────────────────────────────────────┐
│  Active: 2    Completed: 1    Failed: 0                        │
│                                                                │
│  ► reviewer (running, turn 3/15)     ◄ selected                │
│    implementer (running, turn 7/30)                            │
│    tester (completed, score: 0.92)                             │
│                                                                │
├── reviewer output ─────────────────────────────────────────────┤
│                                                                │
│  Reading compaction prompt...                                  │
│  📄 read_file system_prompt/compaction.md  ✓                   │
│                                                                │
│  The proposed changes add weight-based section summarization.  │
│  Checking if eval case 002_preserves_pending_tasks is          │
│  affected...                                                   │
│                                                                │
│  📄 read_file evals/compaction/002_preserves_pending_tasks.yaml│
│                                                                │
└────────────────────────────────────────────────────────────────┘
```

The user can switch between orchestrator and subagent views at any time. Subagent output is captured and available even if the user is watching the orchestrator.

### CLI Commands

```bash
# Interactive session (main mode)
dendrite                        # Start interactive agent session
dendrite --plan                 # Start in plan-first mode (always create task graph)

# Evolution
dendrite evolve                 # Auto-select weak artifacts, evolve
dendrite evolve --target <path> # Evolve specific artifact
dendrite evolve --dashboard     # Evolution with live web dashboard

# Evaluation
dendrite eval                   # Run all evals, update results
dendrite eval --target <path>   # Eval specific artifact
dendrite eval --summary         # Print portfolio health summary

# Production
dendrite bake                   # Generate frozen bundle
dendrite serve --bundle <file>  # Serve from frozen bundle

# Inspection
dendrite health                 # Print summary.json in human-readable format
dendrite tasks                  # Show current task graph (if persisted)
dendrite hooks                  # Show active hook configuration
```

---

## A7. Compaction Refinements

### Weighted Summarization

> *"Maybe it needs information about which sections need more detailed summary versus less."*

The `PreCompaction` hook injects **section weights** based on what the agent was doing:

```typescript
// PreCompaction hook analyzes the session to determine weights
function computeSectionWeights(messages: Message[]): SectionWeights {
  const hasErrors = messages.some(m => m.content.includes("error") || m.content.includes("Error"));
  const hasActiveTask = taskGraphExists();
  const isEngineering = currentDomain() === "engineering";
  
  return {
    primary_request: 1.0,       // Always full detail
    key_concepts: 0.5,          // Brief unless conceptually complex
    files_modified: 1.0,        // Always full detail — never lose paths
    errors_and_fixes: hasErrors ? 1.0 : 0.2,  // Detail only if errors occurred
    reasoning_chains: isEngineering ? 0.8 : 0.3,  // Engineering needs reasoning; other domains less
    user_messages: 0.7,         // Preserve verbatim corrections
    pending_tasks: hasActiveTask ? 1.0 : 0.3,  // Full if task graph active
    current_state: 1.0,         // Always full detail
    next_step: 1.0,             // Always full detail
  };
}
```

The compaction prompt receives these weights:

```markdown
Summarize with these section weights (1.0 = full detail, 0.2 = brief):
- Primary Request: 1.0
- Files Modified: 1.0
- Errors and Fixes: 0.2 (no significant errors this session)
- Reasoning Chains: 0.8 (engineering session — preserve logic)
- Pending Tasks: 1.0 (active task graph)
...
```

### Context Restoration (Refined)

> *"Not sure [re-loading N files] is necessary by default. Also users may be working from a plan."*

Context restoration is **conditional**, not automatic:

```typescript
function determineRestorations(compactionSummary: string, sessionState: SessionState): Restoration[] {
  const restorations: Restoration[] = [];
  
  // ALWAYS: Restore active task graph / plan
  if (sessionState.activeTaskGraph) {
    restorations.push({
      type: "task_graph",
      source: sessionState.taskGraphPath,
      priority: "critical",
    });
  }
  
  // ALWAYS: Restore active plan/spec if user is working from one
  if (sessionState.activePlan) {
    restorations.push({
      type: "plan",
      source: sessionState.activePlanPath,
      priority: "critical",
    });
  }
  
  // ALWAYS: Restore loaded skill definitions (summaries only)
  restorations.push({
    type: "skill_summaries",
    priority: "high",
  });
  
  // CONDITIONAL: Restore files only if they were being actively edited
  // (not just read for reference)
  for (const file of sessionState.activelyEditingFiles) {
    restorations.push({
      type: "file",
      source: file.path,
      priority: "medium",
    });
  }
  
  // NEVER by default: Files that were read but not edited
  // (the summary should contain enough to decide whether to re-read)
  
  return restorations;
}
```

---

## A8. Bake: Shareability and Forking

> *"You could essentially 'share' a harness or fork the harness for another purpose."*

Expanding on this insight — the bake step enables a **harness ecosystem**:

```bash
# Share your evolved harness
dendrite bake --out my-engineering-harness.bundle.yaml
# → Upload to a registry, share with team, or publish

# Fork someone else's harness and customize
dendrite init --from shared-harness.bundle.yaml
# → Unpacks the bundle back into live markdown files
# → You can now evolve it further for your use case

# Diff two harnesses
dendrite diff baseline.bundle.yaml evolved.bundle.yaml
# → Shows what skills, prompts, hooks changed between versions
```

This creates a marketplace-like dynamic where harness configurations can be shared, forked, and evolved independently — analogous to Docker images but for agent behavior.

---

## A9. Resolved Open Questions

Based on review feedback, these are no longer open:

| # | Question | Resolution |
|---|----------|------------|
| Q1 | Runtime language | **TypeScript** |
| Q2 | Local LLM integration | **Configurable arbitrary endpoint** in `harness.config.yaml` |
| Q3 | Engram dependency | **B: Reimplement** the 5 primitives directly in Dendrite |
| Q4 | MCP server mode | **Not for V1.** Defer to future version. |
| Q5 | Skills in prompt | **Summaries in prompt, full content on-demand** |
| Q6 | Preserved sections | **Hybrid**: hash-first (cheap), judge-fallback (semantic) |

### Remaining Open Questions

| # | Question | Impact |
|---|----------|--------|
| Q7 | **Skill auto-loading**: Should skill definitions auto-load into the tool registry at startup (0 tool calls to find), or only load on-demand? | Affects startup time vs discoverability. Recommendation: auto-load definitions, lazy-load full content. |
| Q8 | **Task graph persistence**: Should the task graph survive across sessions (persisted to disk) or be ephemeral? | Affects multi-session workflows. Recommendation: persist to `.dendrite/tasks.json` with compaction summary reference. |
| Q9 | **Hook evolution safety**: If hooks are evolvable, how do we prevent the evolution engine from weakening safety guards? | Recommend: safety hooks have a separate eval suite with higher pass threshold and manual approval required for mutations. |
| Q10 | **TUI framework**: Ink (React-based, like Claude Code), Blessed, or custom? | Recommend: Ink for consistency with the Claude Code reference architecture. |
