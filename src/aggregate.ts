import path from 'node:path';
import { detectCommunities, type WeightedEdge } from './cluster.js';
import { coupling, type CoChange } from './cochange.js';
import type { FileEdge, FileNode, Module, Unit, UnitEdge, UnitEdgeType } from './types.js';

export interface Aggregation {
  units: Unit[];
  unitEdges: UnitEdge[];
}

interface AggregateOptions {
  minConsumers?: number;
  sharedMinFeatures?: number;
  maxAreaFiles?: number;
  maxAreaDepth?: number;
  resolution?: number;
  importWeight?: number;
  coChangeWeight?: number;
}

/**
 * Build the headline units. Deterministic throughout (no LLM):
 *  1. Cluster all files by community detection over the import + co-change graph. Imports into
 *     high-fan-in hubs are down-weighted so a ubiquitous api-client doesn't merge everything;
 *     co-change unites files that move together across layers (a route + its service + its view).
 *  2. Pull out shared-blocks *after* clustering — files whose importers span many features are
 *     genuinely cross-cutting infra; a service used only within its own feature is not.
 *  3. The rest form features, labelled by their dominant directory. The LLM pass later only
 *     renames/​summarizes; it never changes these boundaries.
 */
export function aggregate(
  modules: Module[],
  files: FileNode[],
  fileEdges: FileEdge[],
  cochange: CoChange | null,
  opts: AggregateOptions = {},
): Aggregation {
  const minConsumers = opts.minConsumers ?? 2;
  const importWeight = opts.importWeight ?? 1.0;
  const coChangeWeight = opts.coChangeWeight ?? 2.0;

  const products = modules.filter((m) => m.significance === 'product');
  const areaAssign = computeAreas(products, files, opts.maxAreaFiles ?? 30, opts.maxAreaDepth ?? 3);
  const labelByArea = new Map<string, string>();
  for (const f of files) {
    const a = areaAssign.get(f.id);
    if (a) labelByArea.set(a.id, a.label);
  }
  const areaOf = (id: string) => areaAssign.get(id)?.id;

  // distinct importers per file → hub weighting + cross-cutting detection
  const importers = new Map<string, Set<string>>();
  for (const e of fileEdges) {
    if (!importers.has(e.to)) importers.set(e.to, new Set());
    importers.get(e.to)!.add(e.from);
  }
  const inDeg = (id: string) => importers.get(id)?.size ?? 0;

  // --- 1. cluster all non-config files ---
  const clusterable = new Set(files.filter((f) => !f.roles.includes('config')).map((f) => f.id));
  const cedges: WeightedEdge[] = [];
  for (const e of fileEdges) {
    if (clusterable.has(e.from) && clusterable.has(e.to)) {
      cedges.push({ a: e.from, b: e.to, w: importWeight / Math.log2(2 + inDeg(e.to)) });
    }
  }
  if (cochange) {
    for (const key of cochange.pairs.keys()) {
      const [a, b] = key.split('\t') as [string, string];
      if (clusterable.has(a) && clusterable.has(b)) {
        const w = coupling(cochange, a, b) * coChangeWeight;
        if (w > 0) cedges.push({ a, b, w });
      }
    }
  }
  const commOf = detectCommunities([...clusterable], cedges, { resolution: opts.resolution ?? 1.5 });
  const numComms = new Set(commOf.values()).size;
  const sharedMinFeatures = opts.sharedMinFeatures ?? (numComms >= 4 ? 3 : 2);

  // --- 2. cross-cutting shared files: importers span many communities ---
  const sharedFiles = new Set<string>();
  for (const [v, imps] of importers) {
    if (!clusterable.has(v) || imps.size < minConsumers) continue;
    const comms = new Set([...imps].map((f) => commOf.get(f)).filter(Boolean));
    if (comms.size >= sharedMinFeatures) sharedFiles.add(v);
  }

  const membersByComm = new Map<string, string[]>();
  for (const [fileId, comm] of commOf) {
    if (sharedFiles.has(fileId)) continue;
    if (!membersByComm.has(comm)) membersByComm.set(comm, []);
    membersByComm.get(comm)!.push(fileId);
  }

  // --- 3. assemble units + per-file assignment ---
  const unitOf = new Map<string, string>();
  const units: Unit[] = [];

  // shared-block units (cross-cutting files grouped by area)
  const sharedByArea = new Map<string, string[]>();
  for (const f of sharedFiles) {
    const a = areaOf(f);
    if (!a) continue;
    if (!sharedByArea.has(a)) sharedByArea.set(a, []);
    sharedByArea.get(a)!.push(f);
  }
  for (const [areaId, idsRaw] of [...sharedByArea.entries()].sort()) {
    const ids = idsRaw.sort();
    ids.forEach((f) => unitOf.set(f, areaId));
    const consumerComms = new Set<unknown>();
    ids.forEach((f) => (importers.get(f) ?? new Set()).forEach((imp) => consumerComms.add(commOf.get(imp))));
    units.push({
      id: areaId,
      name: labelByArea.get(areaId) ?? areaId,
      kind: 'shared-block',
      fileIds: ids,
      provenance: {
        method: 'extracted',
        evidence: [`cross-cutting: imported across ${consumerComms.size} features`, `directory: ${areaId}`],
      },
    });
  }

  // feature units
  const nameCounts = new Map<string, number>();
  let fi = 0;
  for (const [, membersRaw] of [...membersByComm.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const members = membersRaw.sort();
    if (members.length < 2) continue;
    const { label, dominance, moduleBase } = dominantArea(members, areaAssign, products);
    let name = label;
    const count = (nameCounts.get(name) ?? 0) + 1;
    nameCounts.set(name, count);
    if (count > 1) name = `${name} #${count}`;
    const id = `${moduleBase}:feat:${fi++}`;
    members.forEach((f) => unitOf.set(f, id));
    units.push({
      id,
      name,
      kind: 'feature',
      fileIds: members,
      provenance: {
        method: 'extracted',
        evidence: [
          `community over import + co-change graph (${members.length} files)`,
          `dominant directory: ${label} (${Math.round(dominance * 100)}%)`,
          cochange ? `co-change window: ${cochange.commits} commits` : 'no git history — imports only',
        ],
      },
    });
  }

  // leftover (config, singletons) → area unit, kind 'unknown'
  const leftoverByArea = new Map<string, string[]>();
  for (const f of files) {
    if (unitOf.has(f.id)) continue;
    const a = areaOf(f.id);
    if (!a) continue;
    if (!leftoverByArea.has(a)) leftoverByArea.set(a, []);
    leftoverByArea.get(a)!.push(f.id);
  }
  for (const [areaId, idsRaw] of [...leftoverByArea.entries()].sort()) {
    const ids = idsRaw.sort();
    ids.forEach((f) => unitOf.set(f, areaId));
    units.push({
      id: areaId,
      name: labelByArea.get(areaId) ?? areaId,
      kind: 'unknown',
      fileIds: ids,
      provenance: { method: 'extracted', evidence: [`directory: ${areaId}`, 'unclustered (config / low-coupling)'] },
    });
  }

  // --- unit edges: 'uses' from imports, 'co-change' from coupling ---
  const rawUses = new Map<string, number>();
  for (const e of fileEdges) {
    const uf = unitOf.get(e.from);
    const ut = unitOf.get(e.to);
    if (uf && ut && uf !== ut) rawUses.set(`${uf}\t${ut}`, (rawUses.get(`${uf}\t${ut}`) ?? 0) + 1);
  }
  const rawCC = new Map<string, number>();
  if (cochange) {
    for (const key of cochange.pairs.keys()) {
      const [a, b] = key.split('\t') as [string, string];
      const ua = unitOf.get(a);
      const ub = unitOf.get(b);
      if (!ua || !ub || ua === ub) continue;
      const [x, y] = ua < ub ? [ua, ub] : [ub, ua];
      rawCC.set(`${x}\t${y}`, (rawCC.get(`${x}\t${y}`) ?? 0) + coupling(cochange, a, b));
    }
  }

  const unitEdges: UnitEdge[] = [
    ...normalizeEdges(rawUses, 'uses', (r) => `${r} import${r === 1 ? '' : 's'}`),
    ...normalizeEdges(rawCC, 'co-change', (r) => `coupling ${r.toFixed(1)}`),
  ].sort((a, b) => b.weight - a.weight);

  return { units, unitEdges };
}

function normalizeEdges(raw: Map<string, number>, type: UnitEdgeType, detail: (r: number) => string): UnitEdge[] {
  const max = Math.max(1, ...raw.values());
  return [...raw.entries()].map(([key, r]) => {
    const [from, to] = key.split('\t') as [string, string];
    return {
      from,
      to,
      type,
      weight: r / max,
      detail: detail(r),
      provenance: { method: 'extracted' as const, evidence: [`${type}: ${detail(r)}`] },
    };
  });
}

/** Most common area among a cluster's files → an extracted label + how dominant it is. */
function dominantArea(
  members: string[],
  areaAssign: Map<string, { id: string; label: string }>,
  products: Module[],
): { label: string; dominance: number; moduleBase: string } {
  const counts = new Map<string, { label: string; n: number }>();
  for (const f of members) {
    const a = areaAssign.get(f);
    if (!a) continue;
    const cur = counts.get(a.id) ?? { label: a.label, n: 0 };
    cur.n++;
    counts.set(a.id, cur);
  }
  let bestId = '';
  let best = { label: 'feature', n: 0 };
  for (const [id, v] of [...counts.entries()].sort()) if (v.n > best.n) ((best = v), (bestId = id));
  const moduleBase = bestId.split(':')[0] || products[0]?.path || 'app';
  const short = best.label.includes('/') ? best.label.slice(best.label.indexOf('/') + 1) : best.label;
  return { label: short, dominance: members.length ? best.n / members.length : 0, moduleBase };
}

/** Longest-path-prefix match: which module owns this file. */
function ownerModule(rel: string, modules: Module[]): Module | undefined {
  let best: Module | undefined;
  for (const m of modules) {
    const base = m.path === '.' ? '' : `${m.path}/`;
    if (base === '' || rel.startsWith(base)) {
      if (!best || m.path.length > best.path.length) best = m;
    }
  }
  return best;
}

const SOURCE_ROOTS = new Set(['src', 'source', 'lib', 'app']);

interface Stripped {
  mod: Module;
  dirSegs: string[];
}

function strip(mod: Module, rel: string): Stripped {
  const modBase = mod.path === '.' ? '' : `${mod.path}/`;
  const inner = rel.startsWith(modBase) ? rel.slice(modBase.length) : rel;
  const segs = inner.split('/');
  if (segs.length > 1 && SOURCE_ROOTS.has(segs[0]!)) segs.shift();
  return { mod, dirSegs: segs.slice(0, -1) };
}

/** Adaptive directory areas: shallow modules stay at depth 1; dense subtrees split finer. */
function computeAreas(
  products: Module[],
  files: FileNode[],
  maxFiles: number,
  maxDepth: number,
): Map<string, { id: string; label: string }> {
  const stripped = new Map<string, Stripped>();
  const counts = new Map<string, number>();
  for (const f of files) {
    const mod = ownerModule(f.path, products);
    if (!mod) continue;
    const s = strip(mod, f.path);
    stripped.set(f.id, s);
    for (let d = 1; d <= s.dirSegs.length; d++) {
      const key = `${mod.path}\t${s.dirSegs.slice(0, d).join('/')}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }

  const out = new Map<string, { id: string; label: string }>();
  for (const [fileId, s] of stripped) {
    const modLabel = s.mod.path === '.' ? s.mod.name : path.basename(s.mod.path);
    if (s.dirSegs.length === 0) {
      out.set(fileId, { id: `${s.mod.path}:(root)`, label: `${modLabel}/(root)` });
      continue;
    }
    let depth = 1;
    while (
      depth < Math.min(maxDepth, s.dirSegs.length) &&
      (counts.get(`${s.mod.path}\t${s.dirSegs.slice(0, depth).join('/')}`) ?? 0) > maxFiles
    ) {
      depth++;
    }
    const prefix = s.dirSegs.slice(0, depth).join('/');
    out.set(fileId, { id: `${s.mod.path}:${prefix}`, label: `${modLabel}/${prefix}` });
  }
  return out;
}
