# codestrata

Point it at a TS/React/Node monorepo (or a folder of TS/JS repos) and it extracts a structured
model of how the code fits together, then renders a **4-tab dashboard** — Relationships, Entities,
Use-cases, and Architecture — all off one provenance-tagged IR.

Design principle: the graph operates on **meaningful units** (features + shared building
blocks), not raw files. The file/import graph is the deterministic substrate; on top of it sit a
deterministic **foundation** (symbols, references, framework signals) and three semantic layers.
Unit + architecture boundaries are deterministic (the LLM only names/summarizes); entity and
use-case boundaries are LLM-decided but grounded, cached, and pinned. See
[`spec/v0.3.md`](spec/v0.3.md) (foundation) and [`spec/v0.2.md`](spec/v0.2.md) (units).

## Status — M4 (Semantic depth)

Everything in M3 (feature map), plus three semantic layers and a tabbed dashboard:

- **Entities** — business objects from ORM tables (Drizzle / TypeORM / Prisma), schemas (Zod /
  class-validator / type-graphql / GraphQL SDL), and domain types, with relationships (ORM FKs are
  deterministic; plain-TS refs use the ts-morph type checker).
- **Use-cases** — framework routes (express / nestjs) with a deterministic BFS flow closure of the
  files, units, layers, and entities each request reaches.
- **Architecture** — a deterministic 5-layer split (presentation → application → domain →
  infrastructure → cross-cutting) with boundaries and **layering violations** (inner→outer imports).

```bash
npm install
npm run dev -- /path/to/monorepo             # analyze + write .codestrata/ir.json + print summary
npm run dev -- serve /path/to/monorepo        # open the dashboard at http://localhost:4173
npm run dev -- /path/to/monorepo --no-llm     # deterministic candidates only; violations still shown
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
- **Foundation** — exported symbols (with a React component/hook overlay + depth-1 fields),
  cross-file symbol references (from the resolved import graph), and framework signals (express
  routes, Drizzle/TypeORM/Prisma models, Zod/class-validator/type-graphql/GraphQL schemas). Fully
  deterministic; reuses the substrate's ts-morph Projects — no second parse.
- **Entities / use-cases / architecture** — see *Status* above. Each has a deterministic candidate
  (also the grounding and the `--no-llm` fallback) plus an optional LLM refinement.
- **LLM passes** — batched. Names + summarizes features/entities/use-cases and layer
  names/boundary summaries/business relationships. By default they run through the local `claude`
  CLI (Claude Code) on your logged-in subscription — **no API key needed**; if the CLI is absent (or
  `CODESTRATA_LLM=sdk`), they fall back to the `@anthropic-ai/sdk` when `ANTHROPIC_API_KEY` (or
  `ANTHROPIC_AUTH_TOKEN`) is set. With neither, or under `--no-llm`, every pass is skipped. Cached
  by signal-hash (feature clusters per-unit; entities/use-cases/architecture per-layer) and **pinned**
  across runs. The `distill` and use-case passes split their work into batches of
  `CODESTRATA_LLM_BATCH` items (default 12) so each response stays bounded — a single huge response
  can hit the model's output ceiling and trip the CLI's schema-validation retry loop. The CLI runs
  with `--strict-mcp-config` (skips all project/user MCP loading — faster startup, no per-server hang).
  Override the model with `CODESTRATA_MODEL` (default `claude-opus-4-8`). Debugging the CLI transport:
  `CODESTRATA_LLM_DEBUG=1` traces each call to stderr (timing, prompt/schema sizes) and passes
  `--debug-file` so the CLI's own logs (MCP startup, API/stream timing, schema-validation retries) are
  captured per call under the temp dir; `CODESTRATA_LLM_TIMEOUT_MS` overrides the 180s per-call timeout.
  **Graceful degradation:** if a pass fails or times out, the build doesn't abort — it prints a
  `⚠ … degraded` warning, keeps the deterministic candidates plus whatever prose was cached/applied,
  writes `ir.json`, and exits 0 (strictly better than `--no-llm`). A later re-run heals the rest.
- **Dashboard** (`serve`) — self-contained, offline, no build step. Four tabs over one IR:
  Relationships (units + imports), Entities (business objects + relationships), Use-cases (routes +
  flow closure), Architecture (swimlane of layers with violations in red/dashed/⚠). A use-case
  filter cross-highlights its participants across every tab. Extracted renders solid; inferred
  renders dashed/badged. Stale banner if source changed since generation.

## Milestones

- **M0** — Skeleton + Discover ✓
- **M1** — Substrate: ts-morph import resolution → `.codestrata/ir.json` ✓
- **M2** — Shared-component view (deterministic, LLM-free) ✓
- **M3** — Feature map (deterministic clustering + LLM naming) ✓
- **M4** — Semantic depth: foundation + entities + use-cases + architecture + 4-tab dashboard ← *here*
- **M5** — Onboarding + agent files

## Scripts

- `npm run dev` — run the CLI via tsx
- `npm run build` — compile to `dist/`
- `npm run typecheck` — type-check without emitting
