import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  FrozenBundleRuntime,
  bakeDomain,
  diffBundles,
  initFromBundle,
  loadBundle,
  verifyBundleHash,
} from "../src/bake.js";

async function tempDir(prefix: string): Promise<string> {
  return await mkdtemp(path.join(tmpdir(), prefix));
}

async function writeRepo(): Promise<string> {
  const root = await tempDir("dendrite-bake-repo-");
  for (const domain of ["base", "engineering", "leaven"]) {
    await mkdir(path.join(root, "domains", domain, "prompts"), { recursive: true });
    await mkdir(path.join(root, "domains", domain, "skills", `${domain}_skill`), {
      recursive: true,
    });
  }
  await writeFile(path.join(root, "domains", "base", "domain.yaml"), "name: base\n", "utf8");
  await writeFile(
    path.join(root, "domains", "engineering", "domain.yaml"),
    "name: engineering\nextends: base\n",
    "utf8",
  );
  await writeFile(
    path.join(root, "domains", "leaven", "domain.yaml"),
    "name: leaven\nextends: engineering\n",
    "utf8",
  );
  await writeFile(path.join(root, "domains", "base", "prompts", "base.md"), "base prompt", "utf8");
  await writeFile(
    path.join(root, "domains", "engineering", "prompts", "eng.md"),
    "engineering prompt",
    "utf8",
  );
  await writeFile(
    path.join(root, "domains", "leaven", "prompts", "leaven.md"),
    "leaven prompt",
    "utf8",
  );
  await writeFile(
    path.join(root, "domains", "base", "skills", "base_skill", "SKILL.md"),
    "---\nname: base_skill\ndescription: base\n---\n",
    "utf8",
  );
  await mkdir(path.join(root, "evals", "results"), { recursive: true });
  await writeFile(
    path.join(root, "evals", "results", "summary.json"),
    JSON.stringify({ overallScore: 0.95, artifacts: [{ score: 0.96, holdoutScore: 0.94 }] }),
    "utf8",
  );
  return root;
}

describe("bakeDomain", () => {
  it("walks inheritance, inlines markdown/YAML, writes metadata and sha256", async () => {
    const repoRoot = await writeRepo();
    const outFile = path.join(await tempDir("dendrite-bake-out-"), "leaven.bundle.yaml");

    const bundle = await bakeDomain({
      domain: "leaven",
      repoRoot,
      outFile,
      version: "1.2.3",
      now: () => new Date("2026-04-27T12:00:00.000Z"),
    });

    expect(bundle.metadata).toMatchObject({
      name: "leaven",
      version: "1.2.3",
      baked_at: "2026-04-27T12:00:00.000Z",
      domain_lineage: ["base", "engineering", "leaven"],
      eval_score_at_bake: 0.95,
    });
    expect(bundle.metadata.hash).toMatch(/^[a-f0-9]{64}$/);
    expect(bundle.files.map((file) => file.path)).toContain("domains/base/domain.yaml");
    expect(bundle.files.map((file) => file.path)).toContain("domains/leaven/prompts/leaven.md");
    await expect(verifyBundleHash(outFile)).resolves.toBe(true);
  });

  it("enforces bake quality gates", async () => {
    const repoRoot = await writeRepo();
    await writeFile(path.join(repoRoot, "bake.config.yaml"), "min_overall_score: 0.99\n", "utf8");

    await expect(
      bakeDomain({
        domain: "leaven",
        repoRoot,
        outFile: path.join(await tempDir("dendrite-bake-fail-"), "x.bundle.yaml"),
      }),
    ).rejects.toThrow(/quality gate/);
  });

  it("serves from frozen bundle without live filesystem reads", async () => {
    const repoRoot = await writeRepo();
    const outFile = path.join(await tempDir("dendrite-bake-serve-"), "leaven.bundle.yaml");
    await bakeDomain({ domain: "leaven", repoRoot, outFile });
    const bundle = await loadBundle(outFile);
    await rm(path.join(repoRoot, "domains"), { recursive: true, force: true });

    const runtime = new FrozenBundleRuntime(bundle);

    expect(runtime.systemPrompt()).toContain("leaven prompt");
    expect(runtime.readFile("domains/base/prompts/base.md")).toBe("base prompt");
  });

  it("init --from unpacks back into live markdown", async () => {
    const repoRoot = await writeRepo();
    const outFile = path.join(await tempDir("dendrite-bake-init-bundle-"), "leaven.bundle.yaml");
    await bakeDomain({ domain: "leaven", repoRoot, outFile });
    const target = await tempDir("dendrite-bake-init-out-");

    await initFromBundle(outFile, target);

    await expect(
      readFile(path.join(target, "domains", "leaven", "prompts", "leaven.md"), "utf8"),
    ).resolves.toBe("leaven prompt");
  });

  it("diff produces readable output", async () => {
    const repoRoot = await writeRepo();
    const first = path.join(await tempDir("dendrite-bake-diff-a-"), "leaven.bundle.yaml");
    const second = path.join(await tempDir("dendrite-bake-diff-b-"), "leaven.bundle.yaml");
    await bakeDomain({ domain: "leaven", repoRoot, outFile: first });
    await writeFile(
      path.join(repoRoot, "domains", "leaven", "prompts", "leaven.md"),
      "changed prompt",
      "utf8",
    );
    await bakeDomain({ domain: "leaven", repoRoot, outFile: second });

    await expect(diffBundles(first, second)).resolves.toContain(
      "Modified: domains/leaven/prompts/leaven.md",
    );
  });
});
