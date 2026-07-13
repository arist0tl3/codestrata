import path from 'node:path';
import type { FileEdge, FileNode, Module, Unit, UnitEdge } from './types.js';

export interface Aggregation {
  units: Unit[];
  unitEdges: UnitEdge[];
}

/**
 * M2 rollup: group files into directory-based "areas", aggregate imports into weighted
 * area edges, and mark areas that many other areas depend on as shared-blocks.
 * Deterministic — no LLM. Areas become the substrate for M3 feature clustering.
 */
export function aggregate(
  modules: Module[],
  files: FileNode[],
  fileEdges: FileEdge[],
  opts: { minConsumers?: number; ubiquityRatio?: number; maxAreaFiles?: number; maxAreaDepth?: number } = {},
): Aggregation {
  const minConsumers = opts.minConsumers ?? 2;
  const ubiquityRatio = opts.ubiquityRatio ?? 0.8;

  const products = modules.filter((m) => m.significance === 'product');
  const areaOfFile = new Map<string, string>(); // fileId → areaId
  const filesByArea = new Map<string, string[]>();
  const labelByArea = new Map<string, string>();

  const assignments = computeAreas(products, files, opts.maxAreaFiles ?? 30, opts.maxAreaDepth ?? 3);
  for (const f of files) {
    const a = assignments.get(f.id);
    if (!a) continue;
    areaOfFile.set(f.id, a.id);
    if (!filesByArea.has(a.id)) filesByArea.set(a.id, []);
    filesByArea.get(a.id)!.push(f.id);
    labelByArea.set(a.id, a.label);
  }

  // Aggregate cross-area import edges → raw weights + fan-in consumer sets.
  const rawWeight = new Map<string, number>(); // "from\tto" → count
  const consumers = new Map<string, Set<string>>(); // targetArea → set of source areas
  for (const e of fileEdges) {
    const from = areaOfFile.get(e.from);
    const to = areaOfFile.get(e.to);
    if (!from || !to || from === to) continue;
    const key = `${from}\t${to}`;
    rawWeight.set(key, (rawWeight.get(key) ?? 0) + 1);
    if (!consumers.has(to)) consumers.set(to, new Set());
    consumers.get(to)!.add(from);
  }

  const areaIds = [...filesByArea.keys()].sort();
  const totalAreas = areaIds.length;
  const ubiquityCeiling = Math.ceil(ubiquityRatio * Math.max(1, totalAreas - 1));

  const units: Unit[] = areaIds.map((areaId) => {
    const consumerCount = consumers.get(areaId)?.size ?? 0;
    const isShared = consumerCount >= minConsumers && consumerCount < ubiquityCeiling;
    return {
      id: areaId,
      name: labelByArea.get(areaId) ?? areaId,
      kind: isShared ? 'shared-block' : 'unknown',
      fileIds: (filesByArea.get(areaId) ?? []).sort(),
      provenance: {
        method: 'extracted',
        evidence: [
          `directory rollup: ${areaId}`,
          `depended on by ${consumerCount} area(s)`,
          ...(isShared ? [`shared-block: >= ${minConsumers} consumers, below ubiquity ceiling ${ubiquityCeiling}`] : []),
        ],
      },
    };
  });

  const maxRaw = Math.max(1, ...rawWeight.values());
  const unitEdges: UnitEdge[] = [...rawWeight.entries()]
    .map(([key, raw]) => {
      const [from, to] = key.split('\t') as [string, string];
      return {
        from,
        to,
        type: 'uses' as const,
        weight: raw / maxRaw,
        detail: `${raw} import${raw === 1 ? '' : 's'}`,
        provenance: { method: 'extracted' as const, evidence: [`${raw} cross-area import edge(s)`] },
      };
    })
    .sort((a, b) => b.weight - a.weight);

  return { units, unitEdges };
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
  dirSegs: string[]; // directory segments under the source root (filename excluded)
}

/** Remove the module prefix and one leading source-root dir; return the directory segments. */
function strip(mod: Module, rel: string): Stripped {
  const modBase = mod.path === '.' ? '' : `${mod.path}/`;
  const inner = rel.startsWith(modBase) ? rel.slice(modBase.length) : rel;
  const segs = inner.split('/');
  if (segs.length > 1 && SOURCE_ROOTS.has(segs[0]!)) segs.shift();
  return { mod, dirSegs: segs.slice(0, -1) };
}

/**
 * Assign each file to an area, adaptively deepening: an area's directory prefix grows one level
 * at a time while that subtree holds more than maxFiles files (capped at maxDepth). Shallow,
 * well-structured modules stay at depth 1; dense subtrees (e.g. a huge src/node) split finer.
 */
function computeAreas(
  products: Module[],
  files: FileNode[],
  maxFiles: number,
  maxDepth: number,
): Map<string, { id: string; label: string }> {
  const stripped = new Map<string, Stripped>();
  const counts = new Map<string, number>(); // `${mod.path}\t${prefix}` → file count in that subtree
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
