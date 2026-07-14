/**
 * Deterministic weighted-modularity community detection (Louvain local-moving + aggregation).
 *
 * Determinism is a hard requirement (same code → same units regardless of model or run): nodes
 * are processed in a fixed sorted order, ties break toward the lowest community index, and there
 * is no RNG anywhere. Resolution γ tunes granularity (higher → smaller communities).
 */

export interface WeightedEdge {
  a: string;
  b: string;
  w: number;
}

export function detectCommunities(
  nodeIds: string[],
  edges: WeightedEdge[],
  opts: { resolution?: number } = {},
): Map<string, string> {
  const gamma = opts.resolution ?? 1.0;
  const ids = [...nodeIds].sort();
  const index = new Map(ids.map((id, i) => [id, i]));
  const n = ids.length;
  if (n === 0) return new Map();

  // Base adjacency (undirected, weights summed; parallel edges merged).
  let adj: Map<number, number>[] = Array.from({ length: n }, () => new Map());
  for (const e of edges) {
    const u = index.get(e.a);
    const v = index.get(e.b);
    if (u === undefined || v === undefined || u === v || e.w <= 0) continue;
    adj[u]!.set(v, (adj[u]!.get(v) ?? 0) + e.w);
    adj[v]!.set(u, (adj[v]!.get(u) ?? 0) + e.w);
  }

  // membership[originalNodeIndex] tracks community across aggregation levels.
  let membership = ids.map((_, i) => i);
  let selfLoops = new Array(n).fill(0); // intra weight folded into each super-node

  for (let level = 0; level < 20; level++) {
    const { communities, moved } = localMoving(adj, selfLoops, gamma);
    // Relabel communities to contiguous ids in deterministic order.
    const relabel = new Map<number, number>();
    for (const c of communities) if (!relabel.has(c)) relabel.set(c, relabel.size);
    for (let i = 0; i < membership.length; i++) {
      membership[i] = relabel.get(communities[membership[i]!]!)!;
    }
    if (!moved || relabel.size === adj.length) {
      if (!moved) break;
    }
    // Aggregate: build the induced super-graph over communities.
    const k = relabel.size;
    const nAdj: Map<number, number>[] = Array.from({ length: k }, () => new Map());
    const nSelf = new Array(k).fill(0);
    for (let u = 0; u < adj.length; u++) {
      const cu = relabel.get(communities[u]!)!;
      nSelf[cu] += selfLoops[u];
      for (const [v, w] of adj[u]!) {
        const cv = relabel.get(communities[v]!)!;
        if (cu === cv) nSelf[cu] += w / 2; // each intra edge counted from both ends
        else nAdj[cu]!.set(cv, (nAdj[cu]!.get(cv) ?? 0) + w);
      }
    }
    if (k === adj.length) break; // no coarsening happened
    adj = nAdj;
    selfLoops = nSelf;
  }

  // Emit stable string community ids.
  const out = new Map<string, string>();
  for (let i = 0; i < n; i++) out.set(ids[i]!, `c${membership[i]}`);
  return out;
}

/** One Louvain level: greedily move nodes to the neighbor community that best improves modularity. */
function localMoving(adj: Map<number, number>[], selfLoops: number[], gamma: number): { communities: number[]; moved: boolean } {
  const n = adj.length;
  const degree = new Array(n).fill(0);
  let m2 = 0; // 2m (twice total edge weight)
  for (let i = 0; i < n; i++) {
    let d = (selfLoops[i] ?? 0) * 2;
    for (const [, w] of adj[i]!) d += w;
    degree[i] = d;
    m2 += d;
  }
  if (m2 === 0) return { communities: adj.map((_, i) => i), moved: false };

  const community = adj.map((_, i) => i);
  const sigmaTot = degree.slice();
  let movedAny = false;

  for (let pass = 0; pass < 50; pass++) {
    let moved = false;
    for (let i = 0; i < n; i++) {
      const ci = community[i]!;
      // Weight from i into each neighboring community.
      const wTo = new Map<number, number>();
      for (const [j, w] of adj[i]!) {
        const cj = community[j]!;
        wTo.set(cj, (wTo.get(cj) ?? 0) + w);
      }
      // Remove i from its community.
      sigmaTot[ci] -= degree[i]!;
      const ki = degree[i]!;

      let bestC = ci;
      let bestGain = (wTo.get(ci) ?? 0) - (gamma * sigmaTot[ci]! * ki) / m2;
      // Deterministic scan of candidate communities (sorted).
      const candidates = [...wTo.keys()].sort((a, b) => a - b);
      for (const c of candidates) {
        const gain = wTo.get(c)! - (gamma * sigmaTot[c]! * ki) / m2;
        if (gain > bestGain + 1e-12 || (gain > bestGain - 1e-12 && c < bestC)) {
          bestGain = gain;
          bestC = c;
        }
      }
      sigmaTot[bestC] += degree[i]!;
      if (bestC !== ci) {
        community[i] = bestC;
        moved = true;
        movedAny = true;
      }
    }
    if (!moved) break;
  }
  return { communities: community, moved: movedAny };
}
