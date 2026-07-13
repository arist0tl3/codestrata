# bootstrap-skills

Point it at a TS/React/Node monorepo (or a folder of TS/JS repos) and it extracts a structured
model of how the code fits together, then renders a **shared-component / reuse view**, a
**feature map**, and **agent-context files** (`AGENTS.md`, onboarding) — all off one
provenance-tagged IR.

Design principle: the graph operates on **meaningful units** (features + shared building
blocks), not raw files. The file/import graph is the deterministic substrate; units are the
headline. Boundaries are deterministic; the LLM only names and summarizes. See
[`spec/v0.2.md`](spec/v0.2.md).

## Status — M1 (Substrate)

Discovers modules, then extracts the deterministic substrate — a resolved file import graph,
file roles (source / test / config / entrypoint), and guarded "possibly-unused" flags — and
writes it to `.bootstrap/ir.json`. No LLM.

```bash
npm install
npm run dev -- /path/to/monorepo             # analyze + write .bootstrap/ir.json + print summary
npm run dev -- /path/to/monorepo --no-write   # summary only, nothing written
npm run dev -- /path/to/monorepo --json       # print the full IR to stdout
npm run dev -- /path/to/monorepo --all        # include examples/fixtures/docs in the listing
```

- **Discovery** — workspaces via `package.json` / `pnpm-workspace.yaml`; falls back to multi-repo,
  single-package, then non-npm (WebExtensions, loose scripts). Examples/fixtures/docs are
  collapsed out of the headline.
- **Substrate** — imports resolved with ts-morph (path aliases, workspace refs, barrels, dynamic
  `import()`). Only product modules are analyzed. Entrypoints detected from package.json /
  manifests / conventions; unused flagging is precision-first (inferred, never asserted).

## Milestones

- **M0** — Skeleton + Discover ✓
- **M1** — Substrate: ts-morph import resolution → `.bootstrap/ir.json` ← *here*
- **M2** — Shared-component view (deterministic, LLM-free)
- **M3** — Feature map (deterministic Leiden clustering + LLM naming)
- **M4** — Onboarding + agent files

## Scripts

- `npm run dev` — run the CLI via tsx
- `npm run build` — compile to `dist/`
- `npm run typecheck` — type-check without emitting
