// codestrata IR — v0.3 (see spec/v0.3.md)
// v0.2 modelled modules → substrate → units. v0.3 adds three semantic layers on top of that
// substrate: a deterministic foundation (exported symbols, cross-file references, framework
// signals) and three LLM-decided layers grounded in it (entities, use-cases, architecture).
// All additions are additive — an old 0.2.0 ir.json still loads via `normalizeIR`.

export const SCHEMA_VERSION = '0.4.0';

export type Method = 'extracted' | 'inferred';
export interface Provenance {
  method: Method;
  evidence: string[];
  confidence?: number;
}

// --- Coarse scaffolding (Discover / M0) ---
export type ModuleRole = 'frontend' | 'backend' | 'shared' | 'tool' | 'unknown';
export type PackageManager = 'npm' | 'yarn' | 'pnpm' | 'bun';
export type Framework = 'next' | 'react-router' | 'express' | 'nestjs';

/** Whether a module is real product code or auxiliary (kept in IR, collapsed in the headline). */
export type ModuleSignificance = 'product' | 'example' | 'fixture' | 'docs';

export interface Module {
  id: string;
  name: string;
  path: string; // relative to target root ('.' for the root package)
  role: ModuleRole;
  significance: ModuleSignificance;
  packageManager?: PackageManager;
  private?: boolean;
  frameworks: Framework[];
  provenance: Provenance;
}

// --- Substrate (M1) ---
export type FileRole = 'source' | 'config' | 'test' | 'generated' | 'entrypoint';
export interface FileNode {
  id: string;
  path: string;
  moduleId?: string;
  roles: FileRole[];
  unused?: Provenance;
}
export interface FileEdge {
  from: string;
  to: string;
  kind: 'import';
  dynamic?: boolean;
}

// --- Units (M2/M3) ---
export type UnitKind = 'feature' | 'shared-block' | 'service' | 'app-shell' | 'unknown';
export interface Unit {
  id: string;
  name: string;
  kind: UnitKind;
  fileIds: string[];
  summary?: string; // one line — what it is
  description?: string; // how it works: responsibilities, key files, flow (LLM → inferred)
  connections?: string; // how it relates to other units (LLM → inferred)
  layerId?: LayerId; // architecture layer: canonical stratum (deterministic), restamped by the LLM taxonomy
  provenance: Provenance;
}

export type UnitEdgeType = 'uses' | 'contract' | 'co-change';
export interface UnitEdge {
  from: string;
  to: string;
  type: UnitEdgeType;
  weight: number; // normalized [0..1]
  detail?: string;
  provenance: Provenance;
}

export interface Contract {
  moduleId: string;
  kind: 'openapi' | 'graphql' | 'grpc' | 'package-exports';
  ref: string;
  provenance: Provenance;
}
export interface Convention {
  scope: 'global' | string;
  description: string;
  provenance: Provenance;
}

// --- Foundation: symbols (deterministic, M4 tier 1) ---
export type SymbolKind = 'class' | 'interface' | 'type' | 'enum' | 'function' | 'const' | 'component' | 'hook';

/** One field of a shape-bearing symbol (interface member, class prop, decorated column, zod key). */
export interface FieldRef {
  name: string;
  typeText: string;
  optional?: boolean;
  isArray?: boolean;
  refSymbolId?: string; // resolved via the type checker to another candidate symbol, when possible
}

/** An exported top-level declaration. id = `${fileId}#${name}` (+`~${n}` on overload/dup). */
export interface SymbolNode {
  id: string;
  name: string;
  kind: SymbolKind;
  fileId: string;
  moduleId?: string;
  exported: boolean;
  fields?: FieldRef[];
  decorators?: string[];
  frameworkTags?: string[]; // e.g. 'typeorm-entity','zod-schema','react-component','drizzle-table'
  provenance: Provenance; // method: 'extracted'
}

export type SymbolRefVia = 'named-import' | 'default-import' | 'namespace-import' | 're-export';
/** A cross-file reference derived from import declarations. from=fileId, to=symbolId. */
export interface SymbolRef {
  from: string;
  to: string;
  via: SymbolRefVia;
}

// --- Foundation: framework signals (deterministic) ---
export interface RouteSignal {
  id: string;
  fileId: string;
  framework: 'express' | 'nestjs';
  method: string;
  path: string;
  handlerSymbolId?: string;
  provenance: Provenance;
}
export interface ModelSignal {
  id: string;
  fileId: string;
  framework: 'prisma' | 'drizzle' | 'typeorm';
  name: string;
  fields: { name: string; type: string; optional?: boolean }[];
  relations: { name: string; target: string; kind?: string }[];
  symbolId?: string;
  provenance: Provenance;
}
export interface SchemaSignal {
  id: string;
  fileId: string;
  framework: 'zod' | 'class-validator' | 'type-graphql' | 'graphql-sdl';
  name: string;
  kind: string;
  fields?: string[];
  symbolId?: string;
  provenance: Provenance;
}
export interface FrameworkSignals {
  routes: RouteSignal[];
  models: ModelSignal[];
  schemas: SchemaSignal[];
}

// --- Entities (LLM-decided boundaries; deterministic candidate = grounding = fallback) ---
// DDD aggregate/value-object are intentionally excluded — too opinionated for reliable LLM inference.
export type EntityKind = 'entity' | 'dto' | 'enum' | 'unknown';
export type EntityRelationKind = 'has-many' | 'has-one' | 'references' | 'extends';
export interface EntityField {
  name: string;
  type: string;
  optional?: boolean;
  isArray?: boolean;
  refEntityId?: string;
}
export interface EntityRelationship {
  to: string; // entity id
  kind: EntityRelationKind;
  via?: string; // field/foreign-key that carries the relationship
  provenance: Provenance;
}
export interface Entity {
  id: string; // `entity:<slug>` (pinned)
  name: string;
  summary?: string;
  kind: EntityKind;
  fields: EntityField[];
  memberSymbolIds: string[];
  fileIds: string[];
  definedInUnits: string[];
  referencedByUnits: string[];
  unitIds: string[]; // definedInUnits ∪ referencedByUnits — cross-highlight participants
  relationships: EntityRelationship[];
  provenance: Provenance;
}

// --- Use-cases (LLM-decided; deterministic BFS candidate = grounding = fallback) ---
export type TriggerKind =
  | 'http-route'
  | 'controller-method'
  | 'page-route'
  | 'cli-command'
  | 'public-api'
  | 'event-handler';
export interface UseCaseTrigger {
  kind: TriggerKind;
  ref: string;
  fileId: string;
  symbolId?: string;
}
export interface UseCase {
  id: string; // `usecase:${sha256(kind+'\0'+ref).slice(0,12)}` (stable to file moves)
  name: string;
  summary?: string;
  trigger: UseCaseTrigger;
  unitIds: string[]; // deterministic BFS flow closure
  fileIds: string[];
  entitySymbolIds: string[]; // reached entity symbols
  entityIds: string[]; // reached entities (derived via the Entities map)
  reads?: string[]; // LLM split of entityIds
  writes?: string[];
  // Always CANONICAL strata, even when the LLM re-authors the architecture taxonomy: it is stamped
  // before the LLM passes, feeds the use-case grounding signal/cache (recomputing would churn that
  // cache on every taxonomy change), and reads as a stable depth profile independent of layer names.
  layersTouched: string[];
  provenance: Provenance;
}

// --- Architecture ---
// Hybrid contract (v0.4): a deterministic pass always classifies every unit into one of five
// canonical strata (grounding + `--no-llm` fallback, with canonical ranks and rank-rule
// violations). The LLM pass may then author its OWN taxonomy — its own layer ids/names/order,
// reassigning bounded (module × canonical-stratum) groups — plus an architecture style, observed
// design patterns, and per-layer dependency ranks (or `ranked: false` for non-layered systems).
// Boundaries and violations are recomputed deterministically against whichever assignment stands.
export type CanonicalLayerId = 'presentation' | 'application' | 'domain' | 'infrastructure' | 'cross-cutting';
/** Free-form: canonical ids under `--no-llm`, LLM-authored kebab-case slugs otherwise. */
export type LayerId = string;
export interface ArchLayer {
  id: LayerId;
  name: string;
  order: number;
  /** Dependency rank (higher = outer). Absent when `Architecture.ranked` is false. */
  rank?: number;
  unitIds: string[];
  moduleIds: string[];
  summary?: string;
  provenance: Provenance;
}
/** Overall architectural style in the LLM's own words ("hexagonal", "event-driven pipeline", …). */
export interface ArchStyle {
  name: string;
  summary: string;
  provenance: Provenance; // 'inferred'
}
/** An observed design pattern with id-grounded evidence (validated against real unit/module ids). */
export interface ArchPattern {
  name: string;
  summary: string;
  unitIds: string[];
  moduleIds: string[];
  provenance: Provenance; // 'inferred'
}
export interface ArchBoundary {
  from: LayerId;
  to: LayerId;
  kind: 'call' | 'contract' | 'co-change';
  weight: number;
  via: string[]; // representative unit-edge keys `${from}->${to}`
  summary?: string;
  provenance: Provenance;
}
/** An import that runs inner→outer (or cross-cutting→feature) — a layering violation. Always extracted. */
export interface ArchViolation {
  from: string; // unit id
  to: string; // unit id
  fromLayer: LayerId;
  toLayer: LayerId;
  weight: number;
  reason: string;
  provenance: Provenance;
}
export interface ArchRelationship {
  from: string; // layer or unit id
  to: string;
  label: string;
  provenance: Provenance; // 'inferred'
}
export interface Architecture {
  style?: ArchStyle; // LLM only; absent under --no-llm
  /** False when the LLM declared the architecture non-layered — the rank rule then does not apply. */
  ranked: boolean;
  layers: ArchLayer[];
  boundaries: ArchBoundary[];
  violations: ArchViolation[];
  patterns: ArchPattern[]; // LLM only; [] under --no-llm
  relationships: ArchRelationship[];
  provenance: Provenance;
}

export interface IR {
  schemaVersion: string;
  target: { root: string; layout: 'monorepo' | 'multi-repo' };
  modules: Module[];
  files: FileNode[];
  fileEdges: FileEdge[];
  units: Unit[];
  unitEdges: UnitEdge[];
  contracts: Contract[];
  conventions: Convention[];
  // --- v0.3 foundation + semantic layers ---
  symbols: SymbolNode[];
  symbolRefs: SymbolRef[];
  frameworkSignals: FrameworkSignals;
  entities: Entity[];
  useCases: UseCase[];
  architecture: Architecture | null;
  generatedAt: string;
  sourceRevision: string;
}

/**
 * Fill every v0.3 field to a safe default so a pre-0.3.0 ir.json (or a `--no-llm` build that
 * skipped a layer) loads without the dashboard/serve code guarding each access. Additive only —
 * present fields pass through untouched.
 */
export function normalizeIR(raw: Partial<IR>): IR {
  const fs = raw.frameworkSignals ?? { routes: [], models: [], schemas: [] };
  return {
    schemaVersion: raw.schemaVersion ?? SCHEMA_VERSION,
    target: raw.target ?? { root: '', layout: 'monorepo' },
    modules: raw.modules ?? [],
    files: raw.files ?? [],
    fileEdges: raw.fileEdges ?? [],
    units: raw.units ?? [],
    unitEdges: raw.unitEdges ?? [],
    contracts: raw.contracts ?? [],
    conventions: raw.conventions ?? [],
    symbols: raw.symbols ?? [],
    symbolRefs: raw.symbolRefs ?? [],
    frameworkSignals: {
      routes: fs.routes ?? [],
      models: fs.models ?? [],
      schemas: fs.schemas ?? [],
    },
    entities: raw.entities ?? [],
    useCases: raw.useCases ?? [],
    // Pre-0.4 files carry the canonical taxonomy, which is ranked; patterns/style are LLM-only additions.
    architecture: raw.architecture
      ? { ...raw.architecture, ranked: raw.architecture.ranked ?? true, patterns: raw.architecture.patterns ?? [] }
      : null,
    generatedAt: raw.generatedAt ?? new Date().toISOString(),
    sourceRevision: raw.sourceRevision ?? 'nogit',
  };
}
