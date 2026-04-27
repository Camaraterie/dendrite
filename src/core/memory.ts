import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import { parseDocument } from "yaml";

export const MEMORY_INDEX_MAX_LINES = 200;
export const MEMORY_INDEX_MAX_BYTES = 25 * 1024;

export type MemoryScope = "global" | "project";
export type MemoryType = "user" | "feedback" | "project" | "reference";

export interface MemoryStoreOptions {
  readonly dendriteHome?: string;
  readonly projectName?: string;
  readonly now?: () => Date;
}

export interface LoadedMemoryFile {
  readonly scope: MemoryScope;
  readonly relativePath: string;
  readonly absolutePath: string;
  readonly type: MemoryType;
  readonly frontmatter: Record<string, unknown>;
  readonly body: string;
}

export interface LoadedMemoryIndexes {
  readonly global?: string;
  readonly project?: string;
  readonly injectedText: string;
}

export interface SessionExtractCursorFile {
  readonly sessions: Record<string, number>;
}

export class MemoryStore {
  readonly dendriteHome: string;
  readonly projectName?: string;
  readonly #now: () => Date;

  constructor(options: MemoryStoreOptions = {}) {
    this.dendriteHome = options.dendriteHome ?? path.join(homedir(), ".dendrite");
    this.projectName = options.projectName;
    this.#now = options.now ?? (() => new Date());
  }

  scopeDir(scope: MemoryScope): string {
    if (scope === "global") {
      return path.join(this.dendriteHome, "memory");
    }
    if (!this.projectName) {
      throw new Error("Project memory scope requires a projectName");
    }
    return path.join(this.dendriteHome, "projects", this.projectName, "memory");
  }

  async loadMemoryFile(scope: MemoryScope, relativePath: string): Promise<LoadedMemoryFile> {
    const absolutePath = this.resolveMemoryPath(scope, relativePath);
    const text = await readFile(absolutePath, "utf8");
    const { frontmatter, body } = parseMarkdownFrontmatter(text);
    const type = normalizeMemoryType(frontmatter.type);
    return { scope, relativePath, absolutePath, type, frontmatter, body };
  }

  async loadIndexes(): Promise<LoadedMemoryIndexes> {
    const global = await this.#readCappedIndex("global");
    const project = this.projectName ? await this.#readCappedIndex("project") : undefined;
    const sections: string[] = [];
    if (global !== undefined) {
      sections.push(`# Global Memory Index\n\n${global}`);
    }
    if (project !== undefined) {
      sections.push(`# Project Memory Index\n\n${project}`);
    }
    return { global, project, injectedText: sections.join("\n\n") };
  }

  async readBody(scope: MemoryScope, relativePath: string): Promise<string> {
    return (await this.loadMemoryFile(scope, relativePath)).body;
  }

  resolveMemoryPath(scope: MemoryScope, relativePath: string): string {
    if (path.isAbsolute(relativePath)) {
      throw new Error("memory paths must be relative to the memory scope");
    }
    const root = this.scopeDir(scope);
    const resolved = path.resolve(root, relativePath);
    const relative = path.relative(root, resolved);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new Error(`memory path escapes ${scope} memory scope: ${relativePath}`);
    }
    return resolved;
  }

  isMemoryPath(filePath: string): boolean {
    const absolute = path.resolve(filePath);
    return ["global", ...(this.projectName ? ["project" as const] : [])].some((scope) =>
      isPathInside(absolute, this.scopeDir(scope as MemoryScope)),
    );
  }

  async readCursor(sessionId: string, scope: MemoryScope = "project"): Promise<number> {
    const cursor = await this.#readCursorFile(scope);
    return cursor.sessions[sessionId] ?? 0;
  }

  async writeCursor(
    sessionId: string,
    index: number,
    scope: MemoryScope = "project",
  ): Promise<void> {
    const cursor = await this.#readCursorFile(scope);
    cursor.sessions[sessionId] = index;
    await mkdir(this.scopeDir(scope), { recursive: true });
    await writeFile(this.#cursorPath(scope), `${JSON.stringify(cursor, null, 2)}\n`, "utf8");
  }

  async appendExtractedMemory(
    scope: MemoryScope,
    sessionId: string,
    body: string,
  ): Promise<{ readonly relativePath: string; readonly indexLine: string }> {
    const memoryDir = this.scopeDir(scope);
    await mkdir(memoryDir, { recursive: true });
    const timestamp = this.#now().toISOString();
    const relativePath = `session_extract_${sanitizeFilePart(sessionId)}_${timestamp.replace(/[:.]/g, "-")}.md`;
    const firstLine = body
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.length > 0);
    const indexLine = `- ${relativePath}: ${firstLine ?? "SessionExtract memory"}`;
    const content = [
      "---",
      `type: ${scope === "global" ? "user" : "project"}`,
      `source_session: ${JSON.stringify(sessionId)}`,
      `created_at: ${JSON.stringify(timestamp)}`,
      "---",
      "",
      body.trim(),
      "",
    ].join("\n");
    await writeFile(path.join(memoryDir, relativePath), content, "utf8");
    await this.#appendIndexLine(scope, indexLine);
    return { relativePath, indexLine };
  }

  async #readCappedIndex(scope: MemoryScope): Promise<string | undefined> {
    try {
      return capMemoryIndex(await readFile(path.join(this.scopeDir(scope), "MEMORY.md"), "utf8"));
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") {
        return undefined;
      }
      throw error;
    }
  }

  async #appendIndexLine(scope: MemoryScope, line: string): Promise<void> {
    const indexPath = path.join(this.scopeDir(scope), "MEMORY.md");
    let existing = "";
    try {
      existing = await readFile(indexPath, "utf8");
    } catch (error) {
      if (!isNodeError(error) || error.code !== "ENOENT") {
        throw error;
      }
    }
    const next = `${existing.trimEnd()}${existing.trimEnd().length > 0 ? "\n" : ""}${line}\n`;
    await writeFile(indexPath, capMemoryIndex(next), "utf8");
  }

  async #readCursorFile(scope: MemoryScope): Promise<SessionExtractCursorFile> {
    try {
      const parsed = JSON.parse(await readFile(this.#cursorPath(scope), "utf8")) as unknown;
      if (isRecord(parsed) && isRecord(parsed.sessions)) {
        const sessions: Record<string, number> = {};
        for (const [sessionId, value] of Object.entries(parsed.sessions)) {
          if (typeof value === "number") {
            sessions[sessionId] = value;
          }
        }
        return { sessions };
      }
      return { sessions: {} };
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") {
        return { sessions: {} };
      }
      throw error;
    }
  }

  #cursorPath(scope: MemoryScope): string {
    return path.join(this.scopeDir(scope), ".session_extract_cursor.json");
  }
}

export function capMemoryIndex(text: string): string {
  const firstLines = text.split(/\r?\n/u).slice(0, MEMORY_INDEX_MAX_LINES).join("\n");
  if (Buffer.byteLength(firstLines, "utf8") <= MEMORY_INDEX_MAX_BYTES) {
    return firstLines;
  }
  return Buffer.from(firstLines, "utf8").subarray(0, MEMORY_INDEX_MAX_BYTES).toString("utf8");
}

export function parseMarkdownFrontmatter(text: string): {
  readonly frontmatter: Record<string, unknown>;
  readonly body: string;
} {
  if (!text.startsWith("---\n")) {
    return { frontmatter: {}, body: text };
  }
  const end = text.indexOf("\n---", 4);
  if (end === -1) {
    return { frontmatter: {}, body: text };
  }
  const doc = parseDocument(text.slice(4, end));
  const frontmatter =
    doc.errors.length === 0 && isRecord(doc.toJSON())
      ? (doc.toJSON() as Record<string, unknown>)
      : {};
  const body = text.slice(end + "\n---".length).replace(/^\r?\n/u, "");
  return { frontmatter, body };
}

function normalizeMemoryType(value: unknown): MemoryType {
  if (value === "user" || value === "feedback" || value === "project" || value === "reference") {
    return value;
  }
  return "reference";
}

function sanitizeFilePart(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, "_");
}

function isPathInside(candidate: string, parent: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
