import { createHash } from 'node:crypto';
import { readmeContext } from './distill.js';
import { LLM_BATCH_SIZE, type LLMProvider } from './llm.js';
import { layerSignalHash, loadLayerCache, saveLayerCache } from './semantic-cache.js';
import type { IR, Provenance, TriggerKind, UseCase, UseCaseTrigger } from './types.js';
import { chunk } from './util.js';

const HUB_INDEGREE = 25; // files imported by more than this are shared hubs — include but don't expand through
const MAX_DEPTH = 6;
const MAX_FILES = 60;
const EXTRACTED = (evidence: string[]): Provenance => ({ method: 'extracted', evidence });

function useCaseId(kind: TriggerKind, ref: string): string {
  return `usecase:${createHash('sha256').update(`${kind}\0${ref}`).digest('hex').slice(0, 12)}`;
}

/**
 * Deterministic use-case candidates — the grounding + `--no-llm` fallback. Each framework route is
 * a trigger; a bounded forward BFS over the import graph builds its flow closure (the files, units,
 * layers, and entities a request touches). Doubles as the grounding for `refineUseCases`.
 */
export function candidateUseCases(ir: IR): UseCase[] {
  const fileById = new Map(ir.files.map((f) => [f.id, f]));
  const isSkippable = (id: string) => {
    const roles = fileById.get(id)?.roles ?? [];
    return roles.includes('test') || roles.includes('config');
  };

  // forward adjacency (import direction) + file in-degree for hub detection
  const out = new Map<string, string[]>();
  const inDeg = new Map<string, number>();
  for (const e of ir.fileEdges) {
    (out.get(e.from) ?? out.set(e.from, []).get(e.from)!).push(e.to);
    inDeg.set(e.to, (inDeg.get(e.to) ?? 0) + 1);
  }

  const fileToUnits = new Map<string, string[]>();
  for (const u of ir.units) for (const f of u.fileIds) (fileToUnits.get(f) ?? fileToUnits.set(f, []).get(f)!).push(u.id);
  const layerByUnit = new Map(ir.units.map((u) => [u.id, u.layerId]));

  // entity linkage
  const entityByFile = new Map<string, string[]>();
  const entitySymbolsByFile = new Map<string, string[]>();
  for (const e of ir.entities) {
    for (const f of e.fileIds) (entityByFile.get(f) ?? entityByFile.set(f, []).get(f)!).push(e.id);
    for (const s of e.memberSymbolIds) {
      const fid = s.split('#')[0]!;
      (entitySymbolsByFile.get(fid) ?? entitySymbolsByFile.set(fid, []).get(fid)!).push(s);
    }
  }

  // triggers from framework signals
  const triggers: UseCaseTrigger[] = [];
  for (const r of ir.frameworkSignals.routes) {
    triggers.push({
      kind: r.framework === 'nestjs' ? 'controller-method' : 'http-route',
      ref: `${r.method} ${r.path}`,
      fileId: r.fileId,
      ...(r.handlerSymbolId ? { symbolId: r.handlerSymbolId } : {}),
    });
  }

  const useCases: UseCase[] = [];
  const seen = new Set<string>();
  for (const trigger of triggers) {
    const id = useCaseId(trigger.kind, trigger.ref);
    if (seen.has(id)) continue; // duplicate route registration
    seen.add(id);

    const closure = bfs(trigger.fileId, out, inDeg, isSkippable);
    const unitIds = new Set<string>();
    const layers = new Set<string>();
    const entitySymbolIds = new Set<string>();
    const entityIds = new Set<string>();
    for (const f of closure) {
      for (const u of fileToUnits.get(f) ?? []) {
        unitIds.add(u);
        const l = layerByUnit.get(u);
        if (l) layers.add(l);
      }
      for (const s of entitySymbolsByFile.get(f) ?? []) entitySymbolIds.add(s);
      for (const e of entityByFile.get(f) ?? []) entityIds.add(e);
    }

    useCases.push({
      id,
      name: trigger.ref,
      trigger,
      unitIds: [...unitIds].sort(),
      fileIds: [...closure].sort(),
      entitySymbolIds: [...entitySymbolIds].sort(),
      entityIds: [...entityIds].sort(),
      layersTouched: [...layers].sort(),
      provenance: EXTRACTED([
        `trigger: ${trigger.kind} ${trigger.ref}`,
        `BFS flow closure: ${closure.size} files, ${unitIds.size} units, ${entityIds.size} entities`,
      ]),
    });
  }

  return useCases.sort((a, b) => a.id.localeCompare(b.id));
}

/** Bounded forward BFS over the import graph from a trigger file. Hub files are included but not expanded. */
function bfs(start: string, out: Map<string, string[]>, inDeg: Map<string, number>, skip: (id: string) => boolean): Set<string> {
  const visited = new Set<string>([start]);
  let frontier = [start];
  for (let depth = 0; depth < MAX_DEPTH && frontier.length && visited.size < MAX_FILES; depth++) {
    const next: string[] = [];
    for (const f of frontier) {
      if ((inDeg.get(f) ?? 0) > HUB_INDEGREE && f !== start) continue; // hub-stop: don't expand through shared infra
      for (const to of (out.get(f) ?? []).sort()) {
        if (visited.has(to) || skip(to)) continue;
        visited.add(to);
        next.push(to);
        if (visited.size >= MAX_FILES) break;
      }
      if (visited.size >= MAX_FILES) break;
    }
    frontier = next;
  }
  return visited;
}

// ---------------- LLM refinement ----------------

interface RefinedUseCase {
  id: string;
  name: string;
  summary: string;
  reads?: string[];
  writes?: string[];
}
const REFINE_SYSTEM = `You document use-cases (things a user or client can do) for an onboarding map.
Each use-case is a DETERMINISTICALLY-extracted trigger (an HTTP route or controller method) plus the
flow closure of code it reaches. Do not invent behaviour. For each use-case produce:
- name: the action in plain language (e.g. "Register a new account", "Create a song request with tip").
- summary: one line — what happens when this is invoked and why.
- reads: subset of the given entity ids this use-case READS (queries/loads). Only ids from the list.
- writes: subset of the given entity ids this use-case WRITES (creates/updates/deletes). Only from the list.
Ground every judgement in the trigger, the entities reached, and the layers/units touched.`;

const REFINE_SCHEMA = {
  type: 'object',
  // Relaxed at the ROOT so a stray top-level key doesn't trip the CLI's schema validator (which
  // rejects → silently retries internally until our timeout). We read only `.useCases`. Item objects
  // stay strict below.
  additionalProperties: true,
  required: ['useCases'],
  properties: {
    useCases: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'name', 'summary'],
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          summary: { type: 'string' },
          reads: { type: 'array', items: { type: 'string' } },
          writes: { type: 'array', items: { type: 'string' } },
        },
      },
    },
  },
} as const;

function useCaseSignal(uc: UseCase, entityName: Map<string, string>, unitName: Map<string, string>): string {
  const entities = uc.entityIds.map((e) => `${e} (${entityName.get(e) ?? '?'})`);
  const units = uc.unitIds.map((u) => unitName.get(u) ?? u).filter(Boolean);
  return [
    `id: ${uc.id}`,
    `trigger: ${uc.trigger.kind} ${uc.trigger.ref}`,
    `layers touched: ${uc.layersTouched.join(', ') || '(none)'}`,
    `units: ${[...new Set(units)].slice(0, 8).join(', ') || '(none)'}`,
    `entities reached: ${entities.join('; ') || '(none)'}`,
  ].join('\n');
}

/**
 * LLM refinement: names + summarizes each use-case and splits its reached entities into reads/writes.
 * Whole-layer cached & pinned by grounding hash.
 */
export async function refineUseCases(root: string, ir: IR, provider: LLMProvider): Promise<{ named: number; cached: number; incomplete?: boolean }> {
  if (ir.useCases.length === 0) return { named: 0, cached: 0 };
  const entityName = new Map(ir.entities.map((e) => [e.id, e.name]));
  const unitName = new Map(ir.units.map((u) => [u.id, u.name]));
  const signals = ir.useCases.map((uc) => useCaseSignal(uc, entityName, unitName));
  const hash = layerSignalHash(signals);
  const cache = await loadLayerCache<{ useCases: RefinedUseCase[] }>(root, 'usecases-cache.json');

  let refined = cache[hash];
  let named = 0;
  let incomplete = false;
  if (!refined) {
    // Batch the calls to bound each response, but keep the whole-layer cache unchanged: no
    // cross-item dependency (name/summary per route; reads/writes are subsets of each use-case's own
    // entityIds). Accumulate across batches and persist the single whole-layer entry ONLY if every
    // batch succeeded — a partial entry under the full-signal hash would wrongly pin incompleteness
    // and block healing.
    const context = await readmeContext(root, ir);
    const accumulated: RefinedUseCase[] = [];
    try {
      for (const batch of chunk(ir.useCases, LLM_BATCH_SIZE)) {
        const batchSignals = batch.map((uc) => useCaseSignal(uc, entityName, unitName));
        const prompt = context + `Document these ${batch.length} use-cases. Return one entry per id.\n\n` + batchSignals.join('\n---\n');
        const out = await provider.completeJSON<{ useCases: RefinedUseCase[] }>({ system: REFINE_SYSTEM, prompt, schema: REFINE_SCHEMA, maxTokens: 16000 });
        accumulated.push(...out.useCases);
      }
      refined = { useCases: accumulated };
      cache[hash] = refined; // all batches succeeded — safe to pin the whole layer
      await saveLayerCache(root, 'usecases-cache.json', cache);
    } catch {
      // Apply what we gathered this run for a better ir.json, but skip caching so the next run heals.
      refined = { useCases: accumulated };
      incomplete = true;
    }
    named = accumulated.length;
  }

  const byId = new Map(ir.useCases.map((uc) => [uc.id, uc]));
  const validEntity = new Set(ir.entities.map((e) => e.id));
  for (const r of refined.useCases) {
    const uc = byId.get(r.id);
    if (!uc) continue;
    uc.name = r.name.trim();
    uc.summary = r.summary.trim();
    const reads = (r.reads ?? []).filter((e) => uc.entityIds.includes(e) && validEntity.has(e));
    const writes = (r.writes ?? []).filter((e) => uc.entityIds.includes(e) && validEntity.has(e));
    if (reads.length) uc.reads = [...new Set(reads)].sort();
    if (writes.length) uc.writes = [...new Set(writes)].sort();
    uc.provenance = { method: 'inferred', evidence: [...uc.provenance.evidence, `named + summarized by ${provider.id} (pinned)`] };
  }
  return { named, cached: named ? 0 : ir.useCases.length, incomplete };
}
