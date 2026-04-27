import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { readProjectRegistry, resolveProject } from "../src/core/project.js";
import { FileTranscript } from "../src/core/transcript.js";

async function tempDir(prefix: string): Promise<string> {
  return await mkdtemp(path.join(tmpdir(), prefix));
}

describe("resolveProject", () => {
  it("uses the cwd basename, writes PROJECTS.json, and creates project.json", async () => {
    const dendriteHome = await tempDir("dendrite-project-home-");
    const cwdParent = await tempDir("dendrite-project-cwd-");
    const cwd = path.join(cwdParent, "example");
    await mkdir(cwd);

    const resolved = await resolveProject({
      cwd,
      dendriteHome,
      defaultDomain: "base",
      now: () => new Date("2026-04-27T10:00:00.000Z"),
    });

    expect(resolved.name).toBe("example");
    expect(resolved.entry).toMatchObject({
      cwd,
      first_seen: "2026-04-27T10:00:00.000Z",
      last_seen: "2026-04-27T10:00:00.000Z",
      default_domain: "base",
    });
    await expect(readProjectRegistry(resolved.registryPath)).resolves.toHaveProperty(
      "example.cwd",
      cwd,
    );
    await expect(
      readFile(path.join(resolved.projectDir, "project.json"), "utf8"),
    ).resolves.toContain(cwd);
  });

  it("updates last_seen for a known cwd without changing first_seen", async () => {
    const dendriteHome = await tempDir("dendrite-project-known-");
    const cwd = await tempDir("known-project-");

    await resolveProject({
      cwd,
      dendriteHome,
      now: () => new Date("2026-04-27T10:00:00.000Z"),
    });
    const second = await resolveProject({
      cwd,
      dendriteHome,
      now: () => new Date("2026-04-27T11:00:00.000Z"),
    });

    expect(second.entry.first_seen).toBe("2026-04-27T10:00:00.000Z");
    expect(second.entry.last_seen).toBe("2026-04-27T11:00:00.000Z");
  });

  it("suffixes basename collisions", async () => {
    const dendriteHome = await tempDir("dendrite-project-collision-");
    const parentOne = await tempDir("collision-one-");
    const parentTwo = await tempDir("collision-two-");
    const cwdOne = path.join(parentOne, "same");
    const cwdTwo = path.join(parentTwo, "same");
    await mkdir(cwdOne);
    await mkdir(cwdTwo);

    const first = await resolveProject({ cwd: cwdOne, dendriteHome });
    const second = await resolveProject({ cwd: cwdTwo, dendriteHome });

    expect(first.name).toBe("same");
    expect(second.name).toBe("same_2");
  });

  it("prefers a Cortex registry match when present", async () => {
    const dendriteHome = await tempDir("dendrite-project-cortex-home-");
    const cortexDir = await tempDir("dendrite-project-cortex-");
    const cwd = await tempDir("cortex-cwd-");
    const cortexRegistryPath = path.join(cortexDir, "registry.json");
    await writeFile(
      cortexRegistryPath,
      JSON.stringify({ projects: [{ name: "registered", id: "reg-1", cwd }] }),
      "utf8",
    );

    const resolved = await resolveProject({ cwd, dendriteHome, cortexRegistryPath });

    expect(resolved.name).toBe("registered");
    expect(resolved.entry.registry_id).toBe("reg-1");
  });

  it("lets transcript sessions land under the resolved project name", async () => {
    const dendriteHome = await tempDir("dendrite-project-session-");
    const cwd = await tempDir("session-cwd-");
    const project = await resolveProject({ cwd, dendriteHome });
    const transcript = new FileTranscript({ dendriteHome, projectName: project.name });

    expect(transcript.resolveSessionPath("s1")).toBe(
      path.join(dendriteHome, "projects", project.name, "sessions", "s1"),
    );
  });
});
