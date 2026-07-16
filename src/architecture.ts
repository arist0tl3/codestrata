import { readmeContext } from './distill.js';
import type { LLMProvider } from './llm.js';
import { layerSignalHash, loadLayerCache, saveLayerCache } from './semantic-cache.js';
import type {
  ArchBoundary,
  ArchLayer,
  ArchViolation,
  Architecture,
  FileNode,
  FrameworkSignals,
  IR,
  LayerId,
  Module,
  Unit,
  UnitEdge,
} from './types.js';

/**
 * Canonical 5-layer taxonomy.
 *  - `order`: display stacking, top→bottom in the swimlane (presentation up, cross-cutting down).
 *  - `rank`: allowed dependency direction. Healthy dependencies point from a higher rank to a
 *    lower-or-equal rank (outer→inner). A `uses` edge with fromRank < toRank is a violation:
 *    an inner/core layer reaching outward. domain(rank 1) may depend only on cross-cutting(0);
 *    cross-cutting(0) may depend on nothing above it — so `cross-cutting → feature` is a violation.
 */
const LAYERS: { id: LayerId; order: number; rank: number; name: string }[] = [
  { id: 'presentation', order: 0, rank: 4, name: 'Presentation' },
  { id: 'application', order: 1, rank: 3, name: 'Application' },
  { id: 'domain', order: 2, rank: 1, name: 'Domain' },
  { id: 'infrastructure', order: 3, rank: 2, name: 'Infrastructure' },
  { id: 'cross-cutting', order: 4, rank: 0, name: 'Cross-cutting' },
];
const LAYER_BY_ID = new Map(LAYERS.map((l) => [l.id, l]));
const rankOf = (id: LayerId) => LAYER_BY_ID.get(id)!.rank;

/** Directory tokens that vote for a layer (matched against path segments, dominant signal). */
const DIR_TOKENS: Record<LayerId, string[]> = {
  presentation: ['presentation', 'http', 'routes', 'route', 'router', 'controller', 'controllers', 'views', 'view', 'pages', 'page', 'components', 'component', 'ui', 'web', 'ws', 'rest', 'validators'],
  application: ['application', 'use-cases', 'usecases', 'use_cases', 'services', 'service', 'handlers', 'commands', 'queries', 'dtos', 'dto', 'app'],
  domain: ['domain', 'entities', 'entity', 'aggregates', 'aggregate', 'value-objects', 'valueobjects'],
  infrastructure: ['infra', 'infrastructure', 'database', 'db', 'persistence', 'repositories', 'repository', 'adapters', 'adapter', 'orm', 'prisma', 'drizzle', 'migrations', 'migration', 'queue', 'workers', 'worker', 'gateways', 'gateway', 'external', 'mappers', 'mapper', 'factories', 'factory', 'clients', 'client', 'events', 'schema'],
  'cross-cutting': ['shared', 'common', 'utils', 'util', 'lib', 'libs', 'config', 'logger', 'logging', 'middleware', 'errors', 'error', 'constants', 'helpers', 'helper', 'types', 'core'],
};

interface Scored {
  layer: LayerId;
  scores: Record<LayerId, number>;
  evidence: string[];
}

/**
 * Deterministic architecture layer. Always runs (no LLM). Assigns every unit to one of five
 * canonical layers via additive scoring, aggregates cross-layer `uses` edges into boundaries,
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
  const unitModule = new Map<string, string | undefined>();
  for (const u of units) {
    const counts = new Map<string, number>();
    for (const f of u.fileIds) {
      const mid = fileById.get(f)?.moduleId;
      if (mid) counts.set(mid, (counts.get(mid) ?? 0) + 1);
    }
    let best: string | undefined;
    let bestN = 0;
    for (const [mid, n] of [...counts.entries()].sort()) if (n > bestN) ((best = mid), (bestN = n));
    unitModule.set(u.id, best);
  }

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
    const votes = new Map<LayerId, number>();
    for (const nb of neighbours.get(u.id) ?? []) {
      const l = assigned.get(nb)?.layer;
      if (l) votes.set(l, (votes.get(l) ?? 0) + 1);
    }
    const layer = argmaxLayer(Object.fromEntries([...votes]) as Record<LayerId, number>) ?? 'application';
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
      unitIds,
      moduleIds,
      provenance: { method: 'extracted', evidence: [`${unitIds.length} units assigned deterministically`] },
    });
  }

  const boundaries = computeBoundaries(unitEdges, assigned);
  const violations = detectViolations(unitEdges, assigned);

  return {
    layers,
    boundaries,
    violations,
    relationships: [],
    provenance: {
      method: 'extracted',
      evidence: [
        `${layers.length} layers, ${boundaries.length} boundaries, ${violations.length} violations`,
        'layers/boundaries/violations are deterministic; names + business relationships are added by the LLM pass',
      ],
    },
  };
}

function emptyScores(): Record<LayerId, number> {
  return { presentation: 0, application: 0, domain: 0, infrastructure: 0, 'cross-cutting': 0 };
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
function argmaxLayer(scores: Record<LayerId, number>): LayerId | null {
  let best: LayerId | null = null;
  let bestScore = 0;
  for (const meta of LAYERS) {
    const s = scores[meta.id] ?? 0;
    if (s > bestScore) ((bestScore = s), (best = meta.id));
  }
  return best;
}

function computeBoundaries(unitEdges: UnitEdge[], assigned: Map<string, Scored>): ArchBoundary[] {
  const acc = new Map<string, { from: LayerId; to: LayerId; kind: ArchBoundary['kind']; weight: number; via: Set<string> }>();
  for (const e of unitEdges) {
    const from = assigned.get(e.from)?.layer;
    const to = assigned.get(e.to)?.layer;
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

// ---------------- LLM refinement ----------------

interface RefinedArch {
  layers: { id: LayerId; name: string; summary: string }[];
  boundaries: { from: LayerId; to: LayerId; summary: string }[];
  relationships: { from: string; to: string; label: string }[];
}
const REFINE_SYSTEM = `You describe a system's architecture for an onboarding map. You are given a
DETERMINISTIC 5-layer split (presentation, application, domain, infrastructure, cross-cutting) with
its cross-layer boundaries and the business entities/use-cases the system handles. Do NOT change the
layer assignment or invent layers. Produce:
- layers: for each given layer id, a name (keep the canonical name unless a better domain-specific one
  fits) and a one-line summary of what that layer does in THIS system.
- boundaries: for each given from→to seam, a one-line summary of what crosses it.
- relationships: 3-8 business-level relationships between the given entities (e.g. "Artist" —receives→
  "Payout"). Use the given entity ids for from/to. Only real relationships grounded in the data.`;

const REFINE_SCHEMA = {
  type: 'object',
  // Relaxed at the ROOT so a stray top-level key doesn't trip the CLI's schema validator (which
  // rejects → silently retries internally until our timeout). We read only the named arrays. Item
  // objects stay strict below.
  additionalProperties: true,
  required: ['layers', 'boundaries', 'relationships'],
  properties: {
    layers: {
      type: 'array',
      items: { type: 'object', additionalProperties: false, required: ['id', 'name', 'summary'], properties: { id: { type: 'string' }, name: { type: 'string' }, summary: { type: 'string' } } },
    },
    boundaries: {
      type: 'array',
      items: { type: 'object', additionalProperties: false, required: ['from', 'to', 'summary'], properties: { from: { type: 'string' }, to: { type: 'string' }, summary: { type: 'string' } } },
    },
    relationships: {
      type: 'array',
      items: { type: 'object', additionalProperties: false, required: ['from', 'to', 'label'], properties: { from: { type: 'string' }, to: { type: 'string' }, label: { type: 'string' } } },
    },
  },
} as const;

function archSignal(ir: IR): string[] {
  const arch = ir.architecture!;
  const unitName = new Map(ir.units.map((u) => [u.id, u.name]));
  const parts: string[] = [];
  for (const l of [...arch.layers].sort((a, b) => a.order - b.order)) {
    const sampleUnits = l.unitIds.slice(0, 8).map((id) => unitName.get(id) ?? id);
    parts.push(`layer ${l.id}: ${l.unitIds.length} units [${sampleUnits.join(', ')}]`);
  }
  for (const b of arch.boundaries.slice(0, 12)) parts.push(`boundary ${b.from}->${b.to} (${b.kind}, w=${b.weight.toFixed(2)})`);
  parts.push(`violations: ${arch.violations.length}`);
  for (const e of ir.entities.filter((x) => x.kind === 'entity').slice(0, 24)) {
    parts.push(`entity ${e.id}: ${e.name} [${e.relationships.map((r) => `${r.kind} ${r.to}`).slice(0, 4).join(', ')}]`);
  }
  return parts;
}

/**
 * LLM refinement of the deterministic architecture: names + summarizes layers, summarizes boundary
 * seams, and adds business-level entity relationships. Layers/boundaries/violations themselves are
 * unchanged (deterministic). Whole-layer cached & pinned by a hash over the deterministic structure.
 */
export async function refineArchitecture(root: string, ir: IR, provider: LLMProvider): Promise<{ named: number; cached: number }> {
  if (!ir.architecture || ir.architecture.layers.length === 0) return { named: 0, cached: 0 };
  const signals = archSignal(ir);
  const hash = layerSignalHash(signals);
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

  const arch = ir.architecture;
  const layerById = new Map(arch.layers.map((l) => [l.id, l]));
  for (const rl of refined.layers) {
    const l = layerById.get(rl.id);
    if (!l) continue;
    if (rl.name?.trim()) l.name = rl.name.trim();
    if (rl.summary?.trim()) l.summary = rl.summary.trim();
    l.provenance = { method: 'inferred', evidence: [...l.provenance.evidence, `named by ${provider.id} (pinned)`] };
  }
  const boundaryByKey = new Map(arch.boundaries.map((b) => [`${b.from}->${b.to}`, b]));
  for (const rb of refined.boundaries) {
    const b = boundaryByKey.get(`${rb.from}->${rb.to}`);
    if (b && rb.summary?.trim()) b.summary = rb.summary.trim();
  }
  const validId = new Set<string>([...ir.entities.map((e) => e.id), ...arch.layers.map((l) => l.id), ...ir.units.map((u) => u.id)]);
  arch.relationships = (refined.relationships ?? [])
    .filter((r) => validId.has(r.from) && validId.has(r.to) && r.from !== r.to)
    .map((r) => ({ from: r.from, to: r.to, label: r.label.trim(), provenance: { method: 'inferred' as const, evidence: [`business relationship by ${provider.id}`] } }));
  arch.provenance = { method: 'inferred', evidence: [...arch.provenance.evidence, `layer names + boundary summaries + ${arch.relationships.length} business relationships by ${provider.id}`] };

  return { named, cached: named ? 0 : 1 };
}

function detectViolations(unitEdges: UnitEdge[], assigned: Map<string, Scored>): ArchViolation[] {
  const out: ArchViolation[] = [];
  for (const e of unitEdges) {
    if (e.type !== 'uses') continue;
    const from = assigned.get(e.from)?.layer;
    const to = assigned.get(e.to)?.layer;
    if (!from || !to || from === to) continue;
    if (rankOf(from) < rankOf(to)) {
      out.push({
        from: e.from,
        to: e.to,
        fromLayer: from,
        toLayer: to,
        weight: e.weight,
        reason: `${from} → ${to}: an inner/core layer imports an outer layer (dependencies should point inward)`,
        provenance: { method: 'extracted', evidence: [`uses edge ${e.from} → ${e.to}`, e.detail ?? ''].filter(Boolean) },
      });
    }
  }
  return out.sort((a, b) => b.weight - a.weight);
}
