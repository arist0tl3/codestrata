# bootstrap-skills

Point it at a TS/React/Node monorepo (or a folder of TS/JS repos) and it extracts a structured
model of how the code fits together, then renders a **shared-component / reuse view**, a
**feature map**, and **agent-context files** (`AGENTS.md`, onboarding) — all off one
provenance-tagged IR.

Design principle: the graph operates on **meaningful units** (features + shared building
blocks), not raw files. The file/import graph is the deterministic substrate; units are the
headline. Boundaries are deterministic; the LLM only names and summarizes. See
[`spec/v0.2.md`](spec/v0.2.md).

## Status — M2 (Shared-component view)

Discovers modules, extracts the deterministic substrate (resolved import graph, file roles,
guarded unused flags), rolls files into directory-based **areas**, marks the ones many others
depend on as **shared blocks**, and renders it all as a local interactive graph. No LLM.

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
- **Dashboard** (`serve`) — self-contained, offline, no build step. Force-directed area graph:
  node size = fan-in, shared blocks highlighted, edge thickness = imports. Click a node for its
  files + provenance. Extracted renders solid; inferred renders dashed/badged (ready for M3). A
  stale banner appears if source changed since the IR was generated.

## Milestones

- **M0** — Skeleton + Discover ✓
- **M1** — Substrate: ts-morph import resolution → `.bootstrap/ir.json` ✓
- **M2** — Shared-component view (deterministic, LLM-free) ← *here*
- **M3** — Feature map (deterministic Leiden clustering + LLM naming)
- **M4** — Onboarding + agent files

## Scripts

- `npm run dev` — run the CLI via tsx
- `npm run build` — compile to `dist/`
- `npm run typecheck` — type-check without emitting
