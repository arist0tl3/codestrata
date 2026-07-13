# bootstrap-skills

Point it at a TS/React/Node monorepo (or a folder of TS/JS repos) and it extracts a structured
model of how the code fits together, then renders a **shared-component / reuse view**, a
**feature map**, and **agent-context files** (`AGENTS.md`, onboarding) — all off one
provenance-tagged IR.

Design principle: the graph operates on **meaningful units** (features + shared building
blocks), not raw files. The file/import graph is the deterministic substrate; units are the
headline. Boundaries are deterministic; the LLM only names and summarizes. See
[`spec/v0.2.md`](spec/v0.2.md).

## Status — M0 (Discover)

Resolves the target into modules (frontend / backend / shared / tool + detected frameworks) and
prints them. No LLM.

```bash
npm install
npm run dev -- /path/to/monorepo        # or: npx tsx src/cli.ts <path>
npm run dev -- /path/to/monorepo --json # machine-readable
```

Detects workspaces via `package.json` workspaces, `pnpm-workspace.yaml`; falls back to
multi-repo (child dirs with manifests) then single-package.

## Milestones

- **M0** — Skeleton + Discover ← *here*
- **M1** — Substrate: ts-morph import resolution → `.bootstrap/ir.json`
- **M2** — Shared-component view (deterministic, LLM-free)
- **M3** — Feature map (deterministic Leiden clustering + LLM naming)
- **M4** — Onboarding + agent files

## Scripts

- `npm run dev` — run the CLI via tsx
- `npm run build` — compile to `dist/`
- `npm run typecheck` — type-check without emitting
