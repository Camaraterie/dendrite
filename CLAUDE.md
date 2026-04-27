# Dendrite Agent Briefing

Dendrite is a TypeScript agent harness. The canonical product/specification document is [`dendrite_spec_v0.2.md`](./dendrite_spec_v0.2.md); issue #1 is the PRD generated from that spec.

## Repository layout

- `src/` — compiled runtime code (agent loop, model port, transcript owner, tools, permissions, etc.).
- `tests/` — Vitest tests. Prefer behavior/integration tests through public interfaces.
- `system_prompt/`, `domains/`, `evals/` — evolvable layer added by later phases.
- `dendrite_spec_v0.2.md` — canonical design reference.

## Key commands

- `npm test` — run Vitest once.
- `npm run test:watch` — run Vitest in watch mode.
- `npm run build` — type-check and compile to `dist/`.
- `npm run dev` — run the CLI from TypeScript sources.
- `npm run lint` — run ESLint.
- `npm run format` — format files with Prettier.

## Working rules

- Follow red → green → refactor for each vertical slice.
- Tests should verify externally observable behavior, not private helper calls.
- The transcript module is the single owner of runtime session layout under `~/.dendrite/projects/<project>/sessions/<id>/`.
- The model port is the only interface for LLM calls; tests must use the mock adapter, never live HTTP unless explicitly skipped behind an environment variable.
