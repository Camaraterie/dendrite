import { existsSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

import type { DendriteConfig, PermissionMode } from "./core/config.js";
import type { ToolRegistration } from "./tool.js";

export type PermissionOutcome =
  | { readonly behavior: "allow"; readonly reason?: string }
  | { readonly behavior: "ask"; readonly reason: string }
  | { readonly behavior: "deny"; readonly reason: string };

export interface PermissionRule {
  readonly pattern: string;
  readonly source: "config" | "domain" | "session";
}

export interface PermissionContext {
  mode: PermissionMode;
  readonly projectRoot: string;
  readonly projectName?: string;
  readonly dendriteHome?: string;
  readonly rules: {
    readonly allow: readonly PermissionRule[];
    readonly deny: readonly PermissionRule[];
  };
}

export interface PermissionCheckRequest {
  readonly toolName: string;
  readonly input: unknown;
  readonly registration?: ToolRegistration;
  readonly readOnly?: boolean;
  readonly ctx: PermissionContext;
}

export type CommandClass = "readonly" | "writable" | "dangerous";

export interface ParsedPermissionRule {
  readonly toolName: string;
  readonly contentPattern?: string;
}

export function createPermissionContextFromConfig(
  config: DendriteConfig,
  projectRoot: string,
  options: { readonly projectName?: string; readonly dendriteHome?: string } = {},
): PermissionContext {
  return {
    mode: config.permissions.mode,
    projectRoot: realpathOrResolve(path.resolve(projectRoot)),
    projectName: options.projectName,
    dendriteHome: options.dendriteHome,
    rules: {
      allow: config.permissions.rules.allow.map((pattern) => ({ pattern, source: "config" })),
      deny: config.permissions.rules.deny.map((pattern) => ({ pattern, source: "config" })),
    },
  };
}

export function checkPermission(request: PermissionCheckRequest): PermissionOutcome {
  const readOnly = request.readOnly ?? request.registration?.readOnly ?? false;

  if (request.toolName === "run_command") {
    if (request.ctx.mode === "plan") {
      return deny("plan mode blocks command execution");
    }

    const command = stringField(request.input, "command");
    if (!command) {
      return deny("run_command requires a string command");
    }

    const commandClass = classifyCommand(command);
    if (commandClass === "dangerous") {
      return deny("dangerous command");
    }
    if (commandClass === "readonly") {
      return allow("read-only command");
    }
  }

  if (!readOnly && request.toolName === "write_file") {
    const rawPath = stringField(request.input, "path");
    if (!rawPath) {
      return deny("write_file requires a string path");
    }

    const pathOutcome = validateWritePath(rawPath, request.ctx);
    if (pathOutcome.behavior !== "allow") {
      return pathOutcome;
    }
  }

  if (request.ctx.mode === "plan" && !readOnly) {
    return deny("plan mode blocks mutations");
  }

  const denyRule = findMatchingRule(request.ctx.rules.deny, request);
  if (denyRule) {
    return deny(`denied by ${denyRule.source} rule: ${denyRule.pattern}`);
  }

  if (request.ctx.mode === "supervised") {
    return ask("supervised mode asks for every tool call");
  }

  const allowRule = findMatchingRule(request.ctx.rules.allow, request);
  if (allowRule) {
    return allow(`allowed by ${allowRule.source} rule: ${allowRule.pattern}`);
  }

  return modeFallback(request, readOnly);
}

export const permissions = { check: checkPermission } as const;

export function parsePermissionRule(pattern: string): ParsedPermissionRule {
  const match = /^(?<toolName>[a-zA-Z0-9_-]+)(?:\((?<contentPattern>.*)\))?$/.exec(pattern.trim());
  if (!match?.groups?.toolName) {
    throw new Error(`Invalid permission rule pattern: ${pattern}`);
  }
  return {
    toolName: match.groups.toolName,
    contentPattern: match.groups.contentPattern,
  };
}

export function ruleMatches(rule: PermissionRule, request: PermissionCheckRequest): boolean {
  const parsed = parsePermissionRule(rule.pattern);
  if (parsed.toolName !== request.toolName) {
    return false;
  }
  if (!parsed.contentPattern) {
    return true;
  }

  const content = contentForTool(request.toolName, request.input);
  if (content === undefined) {
    return false;
  }

  if (
    (request.toolName === "read_file" || request.toolName === "write_file") &&
    isPathPattern(parsed.contentPattern)
  ) {
    return pathPatternMatches(parsed.contentPattern, content, request.ctx);
  }

  if (parsed.contentPattern.endsWith(":*")) {
    return content.startsWith(parsed.contentPattern.slice(0, -2));
  }

  return content === parsed.contentPattern;
}

export function validateWritePath(rawPath: string, ctx: PermissionContext): PermissionOutcome {
  const expansionReason = shellExpansionReason(rawPath);
  if (expansionReason) {
    return deny(expansionReason);
  }

  const projectRoot = realpathOrResolve(path.resolve(ctx.projectRoot));
  const resolved = canonicalizeInputPath(rawPath, projectRoot);

  const dangerousReason = dangerousPathReason(resolved, { ...ctx, projectRoot });
  if (dangerousReason) {
    return deny(dangerousReason);
  }

  if (
    !isPathInside(resolved, projectRoot) &&
    !isAllowedExternalPath(resolved, { ...ctx, projectRoot })
  ) {
    return ask(`Write outside project root: ${resolved}`);
  }

  return allow("path validation passed");
}

export function classifyCommand(command: string): CommandClass {
  const trimmed = command.trim();
  if (trimmed.length === 0) {
    return "writable";
  }

  if (containsShellOperator(trimmed) || containsShellSubstitution(trimmed)) {
    return "writable";
  }

  const words = trimmed.split(/\s+/u);
  const baseCommand = words[0] ?? "";

  if (baseCommand === "sed") {
    return words.some((word) => word === "-i" || word.startsWith("-i")) ? "writable" : "readonly";
  }

  if (baseCommand === "tee") {
    return words[1] === "/dev/null" ? "readonly" : "writable";
  }

  if (baseCommand === "git") {
    return isReadOnlyGitCommand(words) ? "readonly" : "writable";
  }

  if (isVersionCommand(words)) {
    return "readonly";
  }

  return READ_ONLY_COMMANDS.has(baseCommand) ? "readonly" : "writable";
}

const READ_ONLY_COMMANDS = new Set([
  "ls",
  "cat",
  "head",
  "tail",
  "wc",
  "find",
  "grep",
  "rg",
  "awk",
  "stat",
  "file",
  "du",
  "df",
  "which",
  "type",
  "echo",
  "printf",
  "test",
  "true",
  "false",
  "date",
  "whoami",
  "pwd",
  "env",
  "printenv",
  "uname",
  "hostname",
  "id",
  "tree",
  "realpath",
  "dirname",
  "basename",
  "sort",
  "uniq",
  "tr",
  "cut",
  "comm",
  "diff",
]);

const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  "log",
  "status",
  "diff",
  "show",
  "branch",
  "tag",
  "remote",
]);

function modeFallback(request: PermissionCheckRequest, readOnly: boolean): PermissionOutcome {
  switch (request.ctx.mode) {
    case "supervised":
      return ask("supervised mode asks for every tool call");
    case "plan":
      return readOnly ? allow("plan mode allows reads") : deny("plan mode blocks mutations");
    case "acceptEdits":
      if (readOnly) {
        return allow("read-only tool");
      }
      if (
        request.toolName === "write_file" &&
        writePathIsInsideProject(request.input, request.ctx)
      ) {
        return allow("acceptEdits mode allows project file edits");
      }
      return ask("acceptEdits mode asks for commands and non-file mutations");
    case "default":
      return readOnly ? allow("read-only tool") : ask("default mode asks for writes and commands");
    case "auto":
      return ask("auto mode asks when no rule matches");
  }
}

function findMatchingRule(
  rules: readonly PermissionRule[],
  request: PermissionCheckRequest,
): PermissionRule | undefined {
  return rules.find((rule) => ruleMatches(rule, request));
}

function contentForTool(toolName: string, input: unknown): string | undefined {
  if (toolName === "run_command") {
    return stringField(input, "command");
  }
  if (toolName === "read_file" || toolName === "write_file") {
    return stringField(input, "path");
  }
  if (typeof input === "string") {
    return input;
  }
  return undefined;
}

function pathPatternMatches(pattern: string, rawContent: string, ctx: PermissionContext): boolean {
  const projectRoot = realpathOrResolve(path.resolve(ctx.projectRoot));
  const contentPath = canonicalizeInputPath(rawContent, projectRoot);
  const globStar = pattern.endsWith("/**");
  const patternWithoutGlob = globStar ? pattern.slice(0, -3) : pattern;
  const target = permissionPathPatternToAbsolute(patternWithoutGlob, projectRoot);

  return globStar ? isPathInside(contentPath, target) : contentPath === target;
}

function permissionPathPatternToAbsolute(pattern: string, projectRoot: string): string {
  if (pattern.startsWith("//")) {
    return realpathOrResolve(path.resolve("/", pattern.slice(2)));
  }
  if (pattern.startsWith("/")) {
    return realpathOrResolve(path.resolve(projectRoot, pattern.slice(1)));
  }
  return realpathOrResolve(path.resolve(projectRoot, pattern));
}

function isPathPattern(pattern: string): boolean {
  return pattern.startsWith("/");
}

function writePathIsInsideProject(input: unknown, ctx: PermissionContext): boolean {
  const rawPath = stringField(input, "path");
  if (!rawPath) {
    return false;
  }
  const projectRoot = realpathOrResolve(path.resolve(ctx.projectRoot));
  return isPathInside(canonicalizeInputPath(rawPath, projectRoot), projectRoot);
}

function shellExpansionReason(rawPath: string): string | undefined {
  if (/[$%`]/u.test(rawPath)) {
    return "Shell expansion syntax in path";
  }
  if (rawPath.startsWith("~") && !rawPath.startsWith("~/")) {
    return "Tilde variant expansion in path";
  }
  if (rawPath.startsWith("=")) {
    return "Zsh equals expansion in path";
  }
  return undefined;
}

function dangerousPathReason(resolved: string, ctx: PermissionContext): string | undefined {
  const home = realpathOrResolve(homedir());
  const dendriteHome = realpathOrResolve(ctx.dendriteHome ?? path.join(home, ".dendrite"));
  const projectRoot = realpathOrResolve(path.resolve(ctx.projectRoot));

  const protectedHomeFiles = [".bashrc", ".zshrc", ".profile", ".bash_profile", ".gitconfig"].map(
    (file) => path.join(home, file),
  );
  if (protectedHomeFiles.includes(resolved)) {
    return `Protected path: ${resolved}`;
  }

  if (isPathInside(resolved, path.join(home, ".ssh"))) {
    return `Protected path: ${resolved}`;
  }

  if (resolved === path.join(dendriteHome, "config.yaml")) {
    return `Protected path: ${resolved}`;
  }

  if (
    resolved === path.join(projectRoot, "harness.config.yaml") ||
    resolved === path.join(projectRoot, "system_prompt", "safety_rules.md")
  ) {
    return `Protected path: ${resolved}`;
  }

  if (isSettingsFileInsideProtectedConfigDir(resolved)) {
    return `Protected path: ${resolved}`;
  }

  for (const systemDir of ["/etc", "/usr", "/bin", "/sbin"]) {
    if (isPathInside(resolved, systemDir)) {
      return `Protected path: ${resolved}`;
    }
  }

  return undefined;
}

function isAllowedExternalPath(resolved: string, ctx: PermissionContext): boolean {
  const home = realpathOrResolve(homedir());
  const dendriteHome = realpathOrResolve(ctx.dendriteHome ?? path.join(home, ".dendrite"));
  const projectName = ctx.projectName ?? path.basename(ctx.projectRoot);
  const projectRuntimeRoot = path.join(dendriteHome, "projects", projectName);
  const allowedRuntimeRoots = [
    path.join(projectRuntimeRoot, "memory"),
    path.join(projectRuntimeRoot, "sessions"),
  ];

  if (allowedRuntimeRoots.some((allowedRoot) => isPathInside(resolved, allowedRoot))) {
    return true;
  }

  const tmp = realpathOrResolve(tmpdir());
  const relativeToTmp = path.relative(tmp, resolved);
  return relativeToTmp === "dendrite-" || relativeToTmp.startsWith("dendrite-");
}

function canonicalizeInputPath(rawPath: string, projectRoot: string): string {
  const absolute = path.isAbsolute(rawPath)
    ? path.resolve(rawPath)
    : path.resolve(projectRoot, rawPath);
  return realpathOrResolve(absolute);
}

function realpathOrResolve(rawPath: string): string {
  const absolute = path.resolve(rawPath);
  if (existsSync(absolute)) {
    return realpathSync(absolute);
  }

  const root = path.parse(absolute).root;
  const parts = path.relative(root, absolute).split(path.sep).filter(Boolean);
  let existing = root;
  const missing: string[] = [];

  for (const part of parts) {
    const candidate = path.join(existing, part);
    if (existsSync(candidate)) {
      existing = candidate;
    } else {
      missing.push(part);
    }
  }

  return path.join(realpathSync(existing), ...missing);
}

function isPathInside(candidate: string, parent: string): boolean {
  const resolvedCandidate = path.resolve(candidate);
  const resolvedParent = path.resolve(parent);
  const relative = path.relative(resolvedParent, resolvedCandidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function isSettingsFileInsideProtectedConfigDir(resolved: string): boolean {
  const basename = path.basename(resolved);
  if (basename !== "settings.json" && basename !== "settings.local.json") {
    return false;
  }
  return resolved.split(path.sep).some((part) => part === ".claude" || part === ".dendrite");
}

function containsShellOperator(command: string): boolean {
  return /(;|&&|\|\||\||&|>>|>|<<|<)/u.test(command);
}

function containsShellSubstitution(command: string): boolean {
  return /(\$\(|`|\$\{|<\(|>\()/u.test(command);
}

function isReadOnlyGitCommand(words: readonly string[]): boolean {
  return words[0] === "git" && READ_ONLY_GIT_SUBCOMMANDS.has(words[1] ?? "");
}

function isVersionCommand(words: readonly string[]): boolean {
  const base = words[0] ?? "";
  const arg = words[1] ?? "";
  return (
    ["node", "npm", "python", "python3", "cargo"].includes(base) &&
    (arg === "--version" || arg === "-v" || arg === "version")
  );
}

function stringField(input: unknown, field: string): string | undefined {
  return isRecord(input) && typeof input[field] === "string" ? input[field] : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function allow(reason?: string): PermissionOutcome {
  return reason ? { behavior: "allow", reason } : { behavior: "allow" };
}

function ask(reason: string): PermissionOutcome {
  return { behavior: "ask", reason };
}

function deny(reason: string): PermissionOutcome {
  return { behavior: "deny", reason };
}
