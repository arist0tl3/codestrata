# bootstrap-skills

Point it at a TS/React/Node monorepo (or a folder of TS/JS repos) and it extracts a structured
model of how the code fits together, then renders a **shared-component / reuse view**, a
**feature map**, and **agent-context files** (`AGENTS.md`, onboarding) — all off one
provenance-tagged IR.

Design principle: the graph operates on **meaningful units** (features + shared building
blocks), not raw files. The file/import graph is the deterministic substrate; units are the
headline. Boundaries are deterministic; the LLM only names and summarizes. See
[`spec/v0.2.md`](spec/v0.2.md).

## Status — M3 (Feature map)

Everything in M2, plus deterministic **feature clustering** (community detection over the import +
git co-change graph) and a single targeted **LLM pass** that names and summarizes the clusters.
Boundaries are 100% deterministic; the LLM only labels them.

```bash
npm install
npm run dev -- /path/to/monorepo             # analyze + write .bootstrap/ir.json + print summary
npm run dev -- serve /path/to/monorepo        # open the dashboard at http://localhost:4173
npm run dev -- /path/to/monorepo --no-write   # summary only, nothing written
npm run dev -- /path/to/monorepo --json       # print the full IR to stdout
```

- **Discovery** — workspaces via `package.json` / `pnpm-workspace.yaml`; falls back to multi-repo,
  single-package, then non-npm (WebExtensions, loose scripts). Examples/fixtures/docs collapsed.
- **Substrate** — imports resolved with ts-morph (path aliases, workspace refs, barrels, dynamic
  `import()`). Entrypoints from package.json / manifests / conventions; unused flagging is
  precision-first (inferred, never asserted).
- **Areas & shared blocks** — files rolled into directory areas with adaptive depth; cross-area
  imports become weighted `uses` edges; areas depended on by ≥2 areas (below the ubiquity
  ceiling) are shared blocks.
- **Features** — non-shared files are clustered by deterministic weighted-modularity community
  detection over imports (hubs down-weighted) + git co-change. Shared infra is pulled out
  afterward (files whose importers span many features). Same code → same clusters, every run.
- **LLM naming** — one batched pass names + summarizes features (`inferred`, dashed) and
  summarizes shared-blocks (names stay `extracted`, solid). Runs when `ANTHROPIC_API_KEY` (or
  `ANTHROPIC_AUTH_TOKEN`) is set; `--no-llm` skips it. Names are cached by cluster signal-hash and
  **pinned** across runs. Override the model with `BOOTSTRAP_MODEL` (default `claude-opus-4-8`).
- **Dashboard** (`serve`) — self-contained, offline, no build step. Force-directed graph: node
  size = fan-in, shared blocks highlighted, edge thickness = imports. Click a node for files,
  summary, and provenance. Extracted renders solid; inferred (LLM-named features) renders
  dashed/badged. Stale banner if source changed since generation.

## Milestones

- **M0** — Skeleton + Discover ✓
- **M1** — Substrate: ts-morph import resolution → `.bootstrap/ir.json` ✓
- **M2** — Shared-component view (deterministic, LLM-free) ✓
- **M3** — Feature map (deterministic clustering + LLM naming) ← *here*
- **M4** — Onboarding + agent files

## Scripts

- `npm run dev` — run the CLI via tsx
- `npm run build` — compile to `dist/`
- `npm run typecheck` — type-check without emitting
