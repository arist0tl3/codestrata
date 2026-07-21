import { readmeContext } from './distill.js';
import type { LLMProvider } from './llm.js';
import { layerSignalHash, loadLayerCache, saveLayerCache } from './semantic-cache.js';
import type {
  ArchBoundary,
  ArchLayer,
  ArchViolation,
  Architecture,
  CanonicalLayerId,
  FileNode,
  FrameworkSignals,
  IR,
  LayerId,
  Method,
  Module,
  Unit,
  UnitEdge,
} from './types.js';

/**
 * Canonical 5-stratum taxonomy — the deterministic grounding. The LLM pass may replace it with its
 * own taxonomy (see `refineArchitecture`); without an LLM this IS the architecture.
 *  - `order`: display stacking, top→bottom in the swimlane (presentation up, cross-cutting down).
 *  - `rank`: allowed dependency direction. Healthy dependencies point from a higher rank to a
 *    lower-or-equal rank (outer→inner). A `uses` edge with fromRank < toRank is a violation:
 *    an inner/core layer reaching outward. domain(rank 1) may depend only on cross-cutting(0);
 *    cross-cutting(0) may depend on nothing above it — so `cross-cutting → feature` is a violation.
 */
const LAYERS: { id: CanonicalLayerId; order: number; rank: number; name: string }[] = [
  { id: 'presentation', order: 0, rank: 4, name: 'Presentation' },
  { id: 'application', order: 1, rank: 3, name: 'Application' },
  { id: 'domain', order: 2, rank: 1, name: 'Domain' },
  { id: 'infrastructure', order: 3, rank: 2, name: 'Infrastructure' },
  { id: 'cross-cutting', order: 4, rank: 0, name: 'Cross-cutting' },
];
const LAYER_BY_ID = new Map(LAYERS.map((l) => [l.id, l]));
const canonicalRank = (id: CanonicalLayerId) => LAYER_BY_ID.get(id)!.rank;

/** Directory tokens that vote for a layer (matched against path segments, dominant signal). */
const DIR_TOKENS: Record<CanonicalLayerId, string[]> = {
  presentation: ['presentation', 'http', 'routes', 'route', 'router', 'controller', 'controllers', 'views', 'view', 'pages', 'page', 'components', 'component', 'ui', 'web', 'ws', 'rest', 'validators'],
  application: ['application', 'use-cases', 'usecases', 'use_cases', 'services', 'service', 'handlers', 'commands', 'queries', 'dtos', 'dto', 'app'],
  domain: ['domain', 'entities', 'entity', 'aggregates', 'aggregate', 'value-objects', 'valueobjects'],
  infrastructure: ['infra', 'infrastructure', 'database', 'db', 'persistence', 'repositories', 'repository', 'adapters', 'adapter', 'orm', 'prisma', 'drizzle', 'migrations', 'migration', 'queue', 'workers', 'worker', 'gateways', 'gateway', 'external', 'mappers', 'mapper', 'factories', 'factory', 'clients', 'client', 'events', 'schema'],
  'cross-cutting': ['shared', 'common', 'utils', 'util', 'lib', 'libs', 'config', 'logger', 'logging', 'middleware', 'errors', 'error', 'constants', 'helpers', 'helper', 'types', 'core'],
};

interface Scored {
  layer: CanonicalLayerId;
  scores: Record<CanonicalLayerId, number>;
  evidence: string[];
}

/**
 * Deterministic architecture layer. Always runs (no LLM). Assigns every unit to one of five
 * canonical strata via additive scoring, aggregates cross-layer `uses` edges into boundaries,
 * and flags inner→outer imports as violations. Stamps `unit.layerId` in place.
 */
export function buildArchitecture(
  units: Unit[],
  unitEdges: UnitEdge[],
  files: FileNode[],
  modules: Module[],
  signals: FrameworkSignals,
): Architecture {
  const fileById = new Map(files.map((f) => [f.id, f]));
  const routeFiles = new Set(signals.routes.map((r) => r.fileId));
  const modelFiles = new Set(signals.models.map((m) => m.fileId));
  const schemaFiles = new Set(signals.schemas.map((s) => s.fileId));

  // unit → majority module (for ArchLayer.moduleIds and role votes).
  const moduleRole = new Map(modules.map((m) => [m.id, m.role]));
  const unitModule = majorityModule(units, fileById);

  // --- score + assign each unit ---
  const assigned = new Map<string, Scored>();
  for (const u of units) {
    const scored = scoreUnit(u, fileById, unitModule.get(u.id), moduleRole, routeFiles, modelFiles, schemaFiles);
    if (scored) assigned.set(u.id, scored);
  }

  // --- one-shot fallback for unanchored units (plurality of anchored neighbours) ---
  const neighbours = new Map<string, string[]>();
  const addNeighbour = (a: string, b: string) => {
    const list = neighbours.get(a) ?? [];
    list.push(b);
    neighbours.set(a, list);
  };
  for (const e of unitEdges) {
    if (e.type !== 'uses') continue;
    addNeighbour(e.from, e.to);
    addNeighbour(e.to, e.from);
  }
  for (const u of units) {
    if (assigned.has(u.id)) continue;
    const votes = new Map<CanonicalLayerId, number>();
    for (const nb of neighbours.get(u.id) ?? []) {
      const l = assigned.get(nb)?.layer;
      if (l) votes.set(l, (votes.get(l) ?? 0) + 1);
    }
    const layer = argmaxLayer(Object.fromEntries([...votes]) as Record<CanonicalLayerId, number>) ?? 'application';
    assigned.set(u.id, {
      layer,
      scores: emptyScores(),
      evidence: [votes.size ? `fallback: plurality of ${votes.size} anchored neighbours → ${layer}` : 'fallback: unanchored → application'],
    });
  }

  // stamp unit.layerId
  for (const u of units) u.layerId = assigned.get(u.id)!.layer;

  // --- assemble layers ---
  const layers: ArchLayer[] = [];
  for (const meta of LAYERS) {
    const unitIds = units.filter((u) => assigned.get(u.id)!.layer === meta.id).map((u) => u.id).sort();
    if (unitIds.length === 0) continue;
    const moduleIds = [...new Set(unitIds.map((id) => unitModule.get(id)).filter(Boolean) as string[])].sort();
    layers.push({
      id: meta.id,
      name: meta.name,
      order: meta.order,
      rank: meta.rank,
      unitIds,
      moduleIds,
      provenance: { method: 'extracted', evidence: [`${unitIds.length} units assigned deterministically`] },
    });
  }

  const layerOf = new Map<string, LayerId>([...assigned].map(([id, s]) => [id, s.layer]));
  const boundaries = computeBoundaries(unitEdges, layerOf);
  const violations = detectViolations(unitEdges, layerOf, (id) => canonicalRank(id as CanonicalLayerId), 'extracted');

  return {
    ranked: true,
    layers,
    boundaries,
    violations,
    patterns: [],
    relationships: [],
    provenance: {
      method: 'extracted',
      evidence: [
        `${layers.length} layers, ${boundaries.length} boundaries, ${violations.length} violations`,
        'canonical 5-stratum split; the LLM pass may re-author the taxonomy (style, layers, ranks, patterns)',
      ],
    },
  };
}

function emptyScores(): Record<CanonicalLayerId, number> {
  return { presentation: 0, application: 0, domain: 0, infrastructure: 0, 'cross-cutting': 0 };
}

/**
 * unit → majority Module.id via FileNode.moduleId. NOT the unit-id prefix: unit ids embed the
 * module PATH while Module.id is the package name when one exists — everything that must join to
 * `ir.modules` (ArchLayer.moduleIds, grouping, pattern evidence) goes through this map.
 */
function majorityModule(units: Unit[], fileById: Map<string, FileNode>): Map<string, string | undefined> {
  const out = new Map<string, string | undefined>();
  for (const u of units) {
    const counts = new Map<string, number>();
    for (const f of u.fileIds) {
      const mid = fileById.get(f)?.moduleId;
      if (mid) counts.set(mid, (counts.get(mid) ?? 0) + 1);
    }
    let best: string | undefined;
    let bestN = 0;
    for (const [mid, n] of [...counts.entries()].sort()) if (n > bestN) ((best = mid), (bestN = n));
    out.set(u.id, best);
  }
  return out;
}

function scoreUnit(
  u: Unit,
  fileById: Map<string, FileNode>,
  moduleId: string | undefined,
  moduleRole: Map<string, string>,
  routeFiles: Set<string>,
  modelFiles: Set<string>,
  schemaFiles: Set<string>,
): Scored | null {
  const scores = emptyScores();
  const evidence: string[] = [];

  // directory-token vote (+2 per matching token, counted once per token per unit)
  const segs = new Set<string>();
  for (const f of u.fileIds) for (const s of f.split('/')) segs.add(s.toLowerCase());
  for (const meta of LAYERS) {
    const hits = DIR_TOKENS[meta.id].filter((t) => segs.has(t));
    if (hits.length) {
      scores[meta.id] += 2 * hits.length;
      evidence.push(`dir tokens → ${meta.id}: ${hits.slice(0, 4).join(', ')}`);
    }
  }

  // framework-signal vote (+2): routes → presentation, models → infrastructure, schemas → presentation
  const hasRoute = u.fileIds.some((f) => routeFiles.has(f));
  const hasModel = u.fileIds.some((f) => modelFiles.has(f));
  const hasSchema = u.fileIds.some((f) => schemaFiles.has(f));
  if (hasRoute) ((scores.presentation += 2), evidence.push('route signals → presentation'));
  if (hasModel) ((scores.infrastructure += 2), evidence.push('model signals → infrastructure'));
  if (hasSchema) ((scores.presentation += 1), evidence.push('schema signals → presentation'));

  // role vote (+1)
  const role = moduleId ? moduleRole.get(moduleId) : undefined;
  if (role === 'frontend') ((scores.presentation += 1), evidence.push('module role frontend → presentation'));
  else if (role === 'shared' || role === 'tool') ((scores['cross-cutting'] += 1), evidence.push(`module role ${role} → cross-cutting`));

  // kind vote
  if (u.kind === 'shared-block') ((scores['cross-cutting'] += 2), evidence.push('kind shared-block → cross-cutting'));
  else if (u.kind === 'app-shell') ((scores.presentation += 2), evidence.push('kind app-shell → presentation'));
  else if (u.kind === 'service') ((scores.application += 1), evidence.push('kind service → application'));

  const layer = argmaxLayer(scores);
  if (!layer) return null;
  return { layer, scores, evidence };
}

/** argmax over layer scores; ties broken by canonical order (lowest order wins). null if all zero. */
function argmaxLayer(scores: Record<CanonicalLayerId, number>): CanonicalLayerId | null {
  let best: CanonicalLayerId | null = null;
  let bestScore = 0;
  for (const meta of LAYERS) {
    const s = scores[meta.id] ?? 0;
    if (s > bestScore) ((bestScore = s), (best = meta.id));
  }
  return best;
}

/** Aggregate cross-layer unit edges into boundaries — works against ANY unit→layer assignment. */
function computeBoundaries(unitEdges: UnitEdge[], layerOf: Map<string, LayerId>): ArchBoundary[] {
  const acc = new Map<string, { from: LayerId; to: LayerId; kind: ArchBoundary['kind']; weight: number; via: Set<string> }>();
  for (const e of unitEdges) {
    const from = layerOf.get(e.from);
    const to = layerOf.get(e.to);
    if (!from || !to || from === to) continue;
    const kind: ArchBoundary['kind'] = e.type === 'co-change' ? 'co-change' : e.type === 'contract' ? 'contract' : 'call';
    const key = `${from}\0${to}\0${kind}`;
    const cur = acc.get(key) ?? { from, to, kind, weight: 0, via: new Set<string>() };
    cur.weight += e.weight;
    cur.via.add(`${e.from}->${e.to}`);
    acc.set(key, cur);
  }
  const max = Math.max(1, ...[...acc.values()].map((b) => b.weight));
  return [...acc.values()]
    .map((b) => ({
      from: b.from,
      to: b.to,
      kind: b.kind,
      weight: b.weight / max,
      via: [...b.via].sort().slice(0, 8),
      provenance: { method: 'extracted' as const, evidence: [`${b.via.size} ${b.kind} edge(s) across the ${b.from}→${b.to} seam`] },
    }))
    .sort((a, b) => b.weight - a.weight);
}

/**
 * The rank rule, against ANY assignment: a `uses` edge whose source layer ranks BELOW its target
 * (inner reaching outward) is a violation. `rank` returning undefined for either side skips the
 * edge — so an unranked (non-layered) taxonomy yields no violations. `taxonomyMethod`/`taxonomyEvidence`
 * distinguish canonical (extracted) from LLM-authored (inferred taxonomy over extracted edges).
 */
function detectViolations(
  unitEdges: UnitEdge[],
  layerOf: Map<string, LayerId>,
  rank: (id: LayerId) => number | undefined,
  taxonomyMethod: Method,
  taxonomyEvidence: string[] = [],
): ArchViolation[] {
  const out: ArchViolation[] = [];
  for (const e of unitEdges) {
    if (e.type !== 'uses') continue;
    const from = layerOf.get(e.from);
    const to = layerOf.get(e.to);
    if (!from || !to || from === to) continue;
    const fromRank = rank(from);
    const toRank = rank(to);
    if (fromRank === undefined || toRank === undefined) continue;
    if (fromRank < toRank) {
      out.push({
        from: e.from,
        to: e.to,
        fromLayer: from,
        toLayer: to,
        weight: e.weight,
        reason: `${from} → ${to}: an inner/core layer imports an outer layer (dependencies should point inward)`,
        provenance: { method: taxonomyMethod, evidence: [`uses edge ${e.from} → ${e.to}`, e.detail ?? '', ...taxonomyEvidence].filter(Boolean) },
      });
    }
  }
  return out.sort((a, b) => b.weight - a.weight);
}

// ---------------- LLM refinement ----------------

/**
 * Bounds for the LLM taxonomy. Enforced in `sanitizeRefinedArch`, NOT in the JSON schema —
 * a hard schema violation makes the CLI transport silently retry until timeout, whereas a
 * sanitizer rejection degrades cleanly to the canonical taxonomy.
 */
const GROUP_CAP = 40; // groups sent individually; the tail is collapsed per canonical stratum
const GROUP_SAMPLES = 6;
const NAME_MAX = 40;
const MIN_LAYERS = 2;
const MAX_LAYERS = 10;
const MIN_COVERAGE = 0.5; // claimed groups must cover ≥ this share of units for a trustworthy reassignment
const MAX_PATTERNS = 10;
const MAX_RANK = 99;
/** Salts the cache hash: entries written by the pre-taxonomy (rename-only) shape are never read. */
const SIGNAL_VERSION = 'arch-refine/v2';

/**
 * The reassignment currency. Bounded — a repo with hundreds of units still yields at most
 * `GROUP_CAP + 5` groups — so the LLM can receive every group and return a total assignment
 * without an unbounded id list ever crossing the wire. See `buildGroups` for the granularity rule.
 */
interface ArchGroup {
  id: string; // a unit id (small repos), `${moduleId}/${canonicalLayer}`, or `rest/${canonicalLayer}` for the collapsed tail
  moduleId: string; // majority Module.id of the member units ('rest' for the collapsed tail)
  canonical: CanonicalLayerId;
  unitIds: string[];
  sampleNames: string[];
}

interface RefinedArch {
  style: { name: string; summary: string };
  ranked: boolean;
  layers: { id: string; name: string; summary: string; rank: number; groupIds: string[] }[];
  boundaries: { from: string; to: string; summary: string }[];
  patterns: { name: string; summary: string; evidence: string[] }[];
  relationships: { from: string; to: string; label: string }[];
}

const REFINE_SYSTEM = `You describe a system's architecture for an onboarding map. You are given DETERMINISTIC evidence:
groups of code units (grouped by module × canonical stratum of a generic 5-stratum split; in small
systems each group is a single unit), the import boundaries between canonical strata, and the
business entities/use-cases the system handles. The 5 canonical strata are only a grounding
scaffold — you are expected to propose the taxonomy that actually fits THIS system. Produce:
- style: the overall architectural style in your own words (e.g. "hexagonal", "event-driven
  pipeline", "layered monolith", "plugin host") with a one-line summary of why the evidence says so.
- layers: 2-10 architectural layers/components of YOUR OWN design — your own short kebab-case ids,
  names, and one-line summaries. Keep the classic layered split ONLY when it genuinely fits; prefer
  the system's real shape (e.g. "pipeline-stages", "event-bus", "plugin-host"). List them in display
  order, outermost/entry-point first. Assign EVERY given group id to exactly one layer via groupIds.
  Do not invent group ids.
- ranked + rank: if dependencies in this architecture have a meaningful allowed direction, set
  ranked=true and give each layer an integer rank (higher = outer; a healthy import goes from a
  higher rank to a lower-or-equal rank). If the architecture is not meaningfully layered (e.g. a
  mesh or star), set ranked=false and rank=0 everywhere.
- boundaries: one-line summaries of the significant seams BETWEEN YOUR layers (from/to = your layer
  ids), describing what crosses each seam.
- patterns: 0-10 design patterns you can actually observe in the evidence (e.g. "repository",
  "dependency injection", "pub/sub", "pipeline"), each with a one-line summary and evidence: the
  group, unit, or module ids that exhibit it. Only patterns grounded in the given evidence.
- relationships: 3-8 business-level relationships between the given entities (e.g. "Artist"
  —receives→ "Payout"). Use the given entity ids for from/to. Only real relationships grounded in
  the data.`;

const REFINE_SCHEMA = {
  type: 'object',
  // Relaxed at the ROOT so a stray top-level key doesn't trip the CLI's schema validator (which
  // rejects → silently retries internally until our timeout). We read only the named fields. Item
  // objects stay strict below. Bounds (layer count, coverage, rank range) are deliberately NOT
  // expressed here for the same reason — `sanitizeRefinedArch` enforces them.
  additionalProperties: true,
  required: ['style', 'ranked', 'layers', 'boundaries', 'patterns', 'relationships'],
  properties: {
    style: {
      type: 'object', additionalProperties: false, required: ['name', 'summary'],
      properties: { name: { type: 'string' }, summary: { type: 'string' } },
    },
    ranked: { type: 'boolean' },
    layers: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false, required: ['id', 'name', 'summary', 'rank', 'groupIds'],
        properties: {
          id: { type: 'string' }, name: { type: 'string' }, summary: { type: 'string' },
          rank: { type: 'integer' }, groupIds: { type: 'array', items: { type: 'string' } },
        },
      },
    },
    boundaries: {
      type: 'array',
      items: { type: 'object', additionalProperties: false, required: ['from', 'to', 'summary'], properties: { from: { type: 'string' }, to: { type: 'string' }, summary: { type: 'string' } } },
    },
    patterns: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false, required: ['name', 'summary', 'evidence'],
        properties: { name: { type: 'string' }, summary: { type: 'string' }, evidence: { type: 'array', items: { type: 'string' } } },
      },
    },
    relationships: {
      type: 'array',
      items: { type: 'object', additionalProperties: false, required: ['from', 'to', 'label'], properties: { from: { type: 'string' }, to: { type: 'string' }, label: { type: 'string' } } },
    },
  },
} as const;

/** Last-resort module fallback for units whose files carry no moduleId: the unit-id path prefix. */
const moduleOfUnit = (unitId: string): string => unitId.split(':')[0] ?? unitId;

/**
 * Build the bounded reassignment groups. Deterministic function of the canonical assignment.
 * Small repos (≤ GROUP_CAP units) get one group PER UNIT — full per-unit reassignment freedom,
 * which matters most exactly there (a 5-unit pipeline has nothing to split at module granularity).
 * Larger repos group by (module × canonical stratum), sorted by size (ties by id), the tail past
 * GROUP_CAP collapsed into per-stratum `rest/*` groups so huge monorepos still fit one prompt.
 */
function buildGroups(ir: IR, unitModule: Map<string, string | undefined>): ArchGroup[] {
  const byKey = new Map<string, ArchGroup>();
  const perUnit = ir.units.length <= GROUP_CAP;
  for (const u of ir.units) {
    if (!u.layerId) continue;
    const canonical = u.layerId as CanonicalLayerId;
    const moduleId = unitModule.get(u.id) ?? moduleOfUnit(u.id);
    const id = perUnit ? u.id : `${moduleId}/${canonical}`;
    const g = byKey.get(id) ?? { id, moduleId, canonical, unitIds: [], sampleNames: [] };
    g.unitIds.push(u.id);
    if (g.sampleNames.length < GROUP_SAMPLES) g.sampleNames.push(u.name.slice(0, NAME_MAX));
    byKey.set(id, g);
  }
  const sorted = [...byKey.values()].sort((a, b) => b.unitIds.length - a.unitIds.length || a.id.localeCompare(b.id));
  const kept = sorted.slice(0, GROUP_CAP);
  const rest = new Map<CanonicalLayerId, ArchGroup>();
  for (const g of sorted.slice(GROUP_CAP)) {
    const id = `rest/${g.canonical}`;
    const r = rest.get(g.canonical) ?? { id, moduleId: 'rest', canonical: g.canonical, unitIds: [], sampleNames: [] };
    r.unitIds.push(...g.unitIds);
    for (const n of g.sampleNames) if (r.sampleNames.length < GROUP_SAMPLES) r.sampleNames.push(n);
    rest.set(g.canonical, r);
  }
  return [...kept, ...[...rest.values()].sort((a, b) => a.id.localeCompare(b.id))];
}

/** Code-free grounding lines. The (sorted) hash of these pins the cache — see refineArchitecture. */
function archSignal(ir: IR, groups: ArchGroup[]): string[] {
  const arch = ir.architecture!;
  const parts: string[] = [];
  for (const g of groups) {
    parts.push(`group ${g.id}: module ${g.moduleId}, canonical ${g.canonical}, ${g.unitIds.length} units [${g.sampleNames.join(', ')}]`);
  }
  const mods = ir.modules.slice(0, 24).map((m) => `${m.name} (${m.role}${m.frameworks.length ? '; ' + m.frameworks.join(', ') : ''})`);
  if (mods.length) parts.push(`modules: ${mods.join(', ')}`);
  for (const b of arch.boundaries.slice(0, 12)) parts.push(`canonical boundary ${b.from}->${b.to} (${b.kind}, w=${b.weight.toFixed(2)})`);
  parts.push(`canonical violations: ${arch.violations.length}`);
  for (const e of ir.entities.filter((x) => x.kind === 'entity').slice(0, 24)) {
    parts.push(`entity ${e.id}: ${e.name} [${e.relationships.map((r) => `${r.kind} ${r.to}`).slice(0, 4).join(', ')}]`);
  }
  if (ir.useCases.length) {
    const sample = ir.useCases.slice(0, 6).map((uc) => uc.trigger.ref).join(', ');
    parts.push(`use-cases: ${ir.useCases.length}${sample ? ` (e.g. ${sample})` : ''}`);
  }
  return parts;
}

// --- sanitize: every bound/anti-hallucination check on the LLM response, per-aspect ---

interface SanitizedLayer {
  id: string;
  name: string;
  summary?: string;
  rank?: number;
  order: number;
  groupIds: string[];
  canonical: boolean; // passthrough appended from the canonical taxonomy (provenance stays extracted)
}
interface Sanitized {
  taxonomy?: { layers: SanitizedLayer[]; ranked: boolean };
  style?: { name: string; summary: string };
  patterns: { name: string; summary: string; unitIds: string[]; moduleIds: string[] }[];
  boundarySummaries: Map<string, string>;
  relationships: { from: string; to: string; label: string }[];
  notes: string[];
}

const slug = (s: string): string => s.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');

/**
 * Validate the LLM response PER-ASPECT: a rejected taxonomy (too few/many layers, low coverage)
 * still lets style/patterns/relationships apply over the canonical layers. Deliberately pure and
 * deterministic — it re-runs identically on every cache hit, so pinning survives the apply step.
 */
function sanitizeRefinedArch(refined: RefinedArch, groups: ArchGroup[], modules: Module[], totalUnits: number): Sanitized {
  const groupById = new Map(groups.map((g) => [g.id, g]));
  const notes: string[] = [];

  // 1-2. clean layers + resolve membership (first claim wins on duplicates / double-assignments)
  const claimed = new Set<string>();
  const seenIds = new Set<string>();
  const layers: SanitizedLayer[] = [];
  for (const rl of refined.layers ?? []) {
    const id = slug(rl.id ?? '');
    const name = (rl.name ?? '').trim();
    if (!id || !name) { notes.push(`dropped a layer with empty id/name`); continue; }
    if (seenIds.has(id)) { notes.push(`dropped duplicate layer id "${id}"`); continue; }
    seenIds.add(id);
    const groupIds: string[] = [];
    for (const gid of rl.groupIds ?? []) {
      if (!groupById.has(gid)) { notes.push(`layer "${id}": ignored unknown group "${gid}"`); continue; }
      if (claimed.has(gid)) { notes.push(`layer "${id}": group "${gid}" already claimed — first claim wins`); continue; }
      claimed.add(gid);
      groupIds.push(gid);
    }
    if (!groupIds.length) { notes.push(`dropped empty layer "${id}" (no valid groups)`); continue; }
    layers.push({ id, name, summary: (rl.summary ?? '').trim() || undefined, rank: rl.rank, order: layers.length, groupIds, canonical: false });
  }

  // 3-4. bounds + coverage — reject the whole taxonomy (canonical stands) rather than guess
  let taxonomy: Sanitized['taxonomy'];
  const covered = [...claimed].reduce((n, gid) => n + groupById.get(gid)!.unitIds.length, 0);
  if (layers.length < MIN_LAYERS || layers.length > MAX_LAYERS) {
    notes.push(`taxonomy rejected: ${layers.length} valid layer(s), need ${MIN_LAYERS}-${MAX_LAYERS} — canonical taxonomy kept`);
  } else if (covered < totalUnits * MIN_COVERAGE) {
    notes.push(`taxonomy rejected: assigned groups cover ${covered}/${totalUnits} units (< ${MIN_COVERAGE * 100}%) — canonical taxonomy kept`);
  } else {
    // 5. deterministic fallback for unclaimed groups: the layer holding the plurality of units from
    // the same canonical stratum, else a canonical passthrough layer.
    const canonCount = layers.map((l) => {
      const counts = new Map<CanonicalLayerId, number>();
      for (const gid of l.groupIds) {
        const g = groupById.get(gid)!;
        counts.set(g.canonical, (counts.get(g.canonical) ?? 0) + g.unitIds.length);
      }
      return counts;
    });
    const passthrough = new Map<CanonicalLayerId, SanitizedLayer>();
    for (const g of groups) {
      if (claimed.has(g.id)) continue;
      let best: SanitizedLayer | undefined;
      let bestCounts: Map<CanonicalLayerId, number> | undefined;
      let bestN = 0;
      for (let i = 0; i < layers.length; i++) {
        const n = canonCount[i]!.get(g.canonical) ?? 0;
        if (n > bestN) ((best = layers[i]), (bestCounts = canonCount[i]), (bestN = n));
      }
      if (best && bestCounts) {
        best.groupIds.push(g.id);
        bestCounts.set(g.canonical, (bestCounts.get(g.canonical) ?? 0) + g.unitIds.length);
        notes.push(`group "${g.id}" was unassigned — folded into layer "${best.id}" (canonical plurality)`);
      } else {
        const meta = LAYER_BY_ID.get(g.canonical)!;
        const pl = passthrough.get(g.canonical) ?? {
          id: seenIds.has(g.canonical) ? `${g.canonical}-canonical` : g.canonical,
          name: meta.name,
          rank: meta.rank,
          order: 0, // re-indexed below
          groupIds: [],
          canonical: true,
        };
        pl.groupIds.push(g.id);
        passthrough.set(g.canonical, pl);
        notes.push(`group "${g.id}" was unassigned with no matching layer — kept as canonical "${g.canonical}"`);
      }
    }
    const all = [...layers, ...[...passthrough.values()].sort((a, b) => a.id.localeCompare(b.id))];
    all.forEach((l, i) => (l.order = i)); // 6. display order = response order (+ passthrough tail)

    // 7. ranks: never guess — a missing/broken rank degrades the whole taxonomy to unranked.
    // Passthrough layers carry CANONICAL ranks (0-4), which are incomparable with whatever integer
    // scale the LLM chose (nothing anchors it) — mixing the two would flag healthy edges as
    // violations or mask real ones, so any passthrough alongside declared ranks also degrades.
    let ranked = refined.ranked === true;
    if (ranked && passthrough.size) {
      notes.push('passthrough layer(s) coexist with LLM ranks — the scales are incomparable, degraded to unranked');
      ranked = false;
    }
    if (ranked) {
      const bad = all.find((l) => typeof l.rank !== 'number' || !Number.isFinite(l.rank));
      if (bad) {
        notes.push(`layer "${bad.id}" has no usable rank — degraded to unranked`);
        ranked = false;
      } else {
        // shift so the innermost layer sits at 0: preserves the LLM's ordering even for negative
        // scales (a bare 0..MAX clamp would collapse e.g. 0/-1/-2 into a tie).
        const min = Math.min(...all.map((l) => Math.round(l.rank!)));
        for (const l of all) l.rank = Math.min(MAX_RANK, Math.round(l.rank!) - min);
      }
    }
    if (!ranked) for (const l of all) l.rank = undefined;
    taxonomy = { layers: all, ranked };
  }

  // style — free-form, just non-empty + bounded
  const styleName = (refined.style?.name ?? '').trim();
  const style = styleName ? { name: styleName.slice(0, 60), summary: (refined.style?.summary ?? '').trim().slice(0, 300) } : undefined;
  if (!style) notes.push('no usable style in the response');

  // patterns — evidence must resolve to real unit/module/group ids, else the pattern is dropped.
  // Modules match by id OR name (the prompt's `modules:` line shows names), resolving to the id.
  const unitIds = new Set(groups.flatMap((g) => g.unitIds));
  const moduleIdByKey = new Map<string, string>();
  for (const m of modules) ((moduleIdByKey.set(m.id, m.id)), moduleIdByKey.set(m.name, m.id));
  const patterns: Sanitized['patterns'] = [];
  for (const rp of (refined.patterns ?? []).slice(0, MAX_PATTERNS)) {
    const name = (rp.name ?? '').trim();
    if (!name) continue;
    const pUnits = new Set<string>();
    const pModules = new Set<string>();
    for (const ev of rp.evidence ?? []) {
      const g = groupById.get(ev);
      const mid = moduleIdByKey.get(ev);
      if (g) for (const uid of g.unitIds) pUnits.add(uid);
      else if (unitIds.has(ev)) pUnits.add(ev);
      else if (mid) pModules.add(mid);
    }
    if (!pUnits.size && !pModules.size) { notes.push(`dropped pattern "${name}": no evidence resolved to real ids`); continue; }
    patterns.push({ name: name.slice(0, 60), summary: (rp.summary ?? '').trim().slice(0, 300), unitIds: [...pUnits].sort(), moduleIds: [...pModules].sort() });
  }

  // boundary summaries — keyed by slugged from->to; unmatched keys are simply never read
  const boundarySummaries = new Map<string, string>();
  for (const rb of refined.boundaries ?? []) {
    const summary = (rb.summary ?? '').trim();
    if (summary) boundarySummaries.set(`${slug(rb.from ?? '')}->${slug(rb.to ?? '')}`, summary);
  }

  const relationships = (refined.relationships ?? [])
    .map((r) => ({ from: r.from, to: r.to, label: (r.label ?? '').trim() }))
    .filter((r) => r.label);

  return { taxonomy, style, patterns, boundarySummaries, relationships, notes };
}

/**
 * Fold the sanitized response into the IR. When a taxonomy was accepted: restamp `unit.layerId`,
 * rebuild `arch.layers`, and RECOMPUTE boundaries + violations against the new assignment (LLM
 * ranks drive the rank rule; unranked → no violations). When rejected: the canonical structure
 * stands untouched. Style/patterns/relationships apply either way.
 */
function applyRefinedArch(ir: IR, groups: ArchGroup[], sanitized: Sanitized, providerId: string): void {
  const arch = ir.architecture!;
  const groupById = new Map(groups.map((g) => [g.id, g]));

  if (sanitized.taxonomy) {
    const { layers, ranked } = sanitized.taxonomy;
    const layerOfUnit = new Map<string, string>();
    for (const l of layers) for (const gid of l.groupIds) for (const uid of groupById.get(gid)!.unitIds) layerOfUnit.set(uid, l.id);
    for (const u of ir.units) u.layerId = layerOfUnit.get(u.id) ?? u.layerId;

    // same Module.id space as buildArchitecture's layers, so moduleIds always joins to ir.modules
    const unitModule = majorityModule(ir.units, new Map(ir.files.map((f) => [f.id, f])));
    arch.layers = layers.map((l) => {
      const unitIds = l.groupIds.flatMap((gid) => groupById.get(gid)!.unitIds).sort();
      return {
        id: l.id,
        name: l.name,
        order: l.order,
        ...(l.rank !== undefined ? { rank: l.rank } : {}),
        unitIds,
        moduleIds: [...new Set(unitIds.map((id) => unitModule.get(id) ?? moduleOfUnit(id)))].sort(),
        ...(l.summary ? { summary: l.summary } : {}),
        provenance: l.canonical
          ? { method: 'extracted' as const, evidence: [`canonical passthrough: ${unitIds.length} units the LLM left unassigned keep their stratum`] }
          : { method: 'inferred' as const, evidence: [`reassigned from ${l.groupIds.length} grounding group(s) by ${providerId} (pinned)`] },
      };
    });

    const layerOf = new Map<string, LayerId>(layerOfUnit);
    const rankById = new Map(layers.map((l) => [l.id, l.rank]));
    arch.boundaries = computeBoundaries(ir.unitEdges, layerOf);
    arch.violations = detectViolations(ir.unitEdges, layerOf, (id) => rankById.get(id), 'inferred', [`layer taxonomy + ranks inferred by ${providerId}`]);
    arch.ranked = ranked;
    if (!ranked) sanitized.notes.push(`declared non-layered by ${providerId} — the rank rule was not applied`);
  }

  for (const b of arch.boundaries) {
    const summary = sanitized.boundarySummaries.get(`${b.from}->${b.to}`);
    if (summary) b.summary = summary;
  }

  if (sanitized.style) {
    arch.style = { ...sanitized.style, provenance: { method: 'inferred', evidence: [`architecture style by ${providerId}`] } };
  }
  arch.patterns = sanitized.patterns.map((p) => ({
    ...p,
    provenance: { method: 'inferred' as const, evidence: [`pattern observed by ${providerId} — evidence: ${p.unitIds.length} unit(s), ${p.moduleIds.length} module(s)`] },
  }));

  // relationships validate against the FINAL layer ids (LLM-authored or canonical)
  const validId = new Set<string>([...ir.entities.map((e) => e.id), ...arch.layers.map((l) => l.id), ...ir.units.map((u) => u.id)]);
  arch.relationships = sanitized.relationships
    .filter((r) => validId.has(r.from) && validId.has(r.to) && r.from !== r.to)
    .map((r) => ({ ...r, provenance: { method: 'inferred' as const, evidence: [`business relationship by ${providerId}`] } }));

  arch.provenance = {
    method: 'inferred',
    evidence: [
      ...arch.provenance.evidence,
      sanitized.taxonomy
        ? `taxonomy re-authored by ${providerId}: ${arch.layers.length} layers (${arch.ranked ? 'ranked' : 'unranked'}), ${arch.patterns.length} patterns, ${arch.relationships.length} relationships`
        : `taxonomy kept canonical; style/patterns/relationships by ${providerId}`,
      ...sanitized.notes,
    ],
  };
}

/**
 * LLM re-authoring of the architecture: the model proposes its own taxonomy (layers over the
 * bounded groups, dependency ranks, style, observed patterns, business relationships), grounded in
 * the deterministic canonical split. Whole-layer cached & pinned by a hash over the deterministic
 * grounding — groups are a pure function of the canonical assignment and the hash covers every
 * group id/count/sample, so a cache hit implies identical groups and sanitize+apply replays
 * byte-identically. Invalid responses degrade per-aspect via `sanitizeRefinedArch`.
 */
export async function refineArchitecture(root: string, ir: IR, provider: LLMProvider): Promise<{ named: number; cached: number }> {
  if (!ir.architecture || ir.architecture.layers.length === 0) return { named: 0, cached: 0 };
  const groups = buildGroups(ir, majorityModule(ir.units, new Map(ir.files.map((f) => [f.id, f]))));
  const signals = archSignal(ir, groups);
  const hash = layerSignalHash([SIGNAL_VERSION, ...signals]);
  const cache = await loadLayerCache<RefinedArch>(root, 'architecture-cache.json');

  let refined = cache[hash];
  let named = 0;
  if (!refined) {
    const context = await readmeContext(root, ir);
    const prompt = context + `Describe this architecture.\n\n` + signals.join('\n');
    refined = await provider.completeJSON<RefinedArch>({ system: REFINE_SYSTEM, prompt, schema: REFINE_SCHEMA, maxTokens: 8000 });
    cache[hash] = refined;
    await saveLayerCache(root, 'architecture-cache.json', cache);
    named = 1;
  }

  const sanitized = sanitizeRefinedArch(refined, groups, ir.modules, ir.units.length);
  applyRefinedArch(ir, groups, sanitized, provider.id);

  return { named, cached: named ? 0 : 1 };
}
