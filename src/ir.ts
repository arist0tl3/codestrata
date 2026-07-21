import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { aggregate } from './aggregate.js';
import { buildArchitecture, refineArchitecture } from './architecture.js';
import { extractCoChange } from './cochange.js';
import { discover } from './discover.js';
import { distill } from './distill.js';
import { candidateEntities, refineEntities } from './entities.js';
import { createProvider } from './llm.js';
import { extractSubstrate } from './substrate.js';
import { extractSymbols } from './symbols.js';
import { candidateUseCases, refineUseCases } from './usecases.js';
import { SCHEMA_VERSION, type IR } from './types.js';

export interface SemanticInfo {
  entities: number;
  useCases: number;
  layers: number;
  violations: number;
}
export interface BuildOptions {
  llm?: boolean; // run the LLM naming pass (default true when a provider is available)
  onDistill?: (info: { provider: string; named: number; cached: number }) => void;
  onSemantic?: (info: { provider: string; entities: string; useCases: string; architecture: string }) => void;
  // Called when an LLM pass throws or returns partial results. The build continues with the
  // deterministic candidates + whatever prose was cached/applied — a failed pass never aborts.
  onLlmError?: (info: { pass: string; error: string }) => void;
}

/**
 * Run one LLM pass, isolating its failure: a throw is reported via `onLlmError` and swallowed (the
 * pass returns `undefined`); a partial result (`incomplete`) is reported but its data is still used.
 * Keeps the whole build alive so `ir.json` is always written with deterministic + cached results.
 */
async function guard<T extends { named: number; cached: number; incomplete?: boolean }>(
  pass: string,
  fn: () => Promise<T>,
  onLlmError?: (info: { pass: string; error: string }) => void,
): Promise<T | undefined> {
  try {
    const res = await fn();
    if (res.incomplete) {
      onLlmError?.({ pass, error: 'some batches failed — partial results kept; a re-run heals the rest' });
    }
    return res;
  } catch (err) {
    onLlmError?.({ pass, error: err instanceof Error ? err.message : String(err) });
    return undefined;
  }
}

/** git HEAD of the target, or a marker when it is not a repo. */
function sourceRevision(root: string): string {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  } catch {
    return 'nogit';
  }
}

export async function buildIR(root: string, opts: BuildOptions = {}): Promise<IR> {
  const abs = path.resolve(root);
  const { layout, modules } = await discover(abs);
  const { files, fileEdges, projects } = await extractSubstrate(abs, modules);
  const { symbols, symbolRefs, frameworkSignals } = extractSymbols(abs, projects, files, modules);
  const cochange = extractCoChange(abs, new Set(files.map((f) => f.id)));
  const { units, unitEdges } = aggregate(modules, files, fileEdges, cochange);
  // Deterministic architecture: assigns unit.layerId, boundaries, and violations (always runs).
  // This canonical 5-stratum split is the grounding + fallback; refineArchitecture may later
  // re-author the taxonomy (restamping unit.layerId, recomputing boundaries/violations).
  const architecture = buildArchitecture(units, unitEdges, files, modules, frameworkSignals);

  const ir: IR = {
    schemaVersion: SCHEMA_VERSION,
    target: { root: abs, layout },
    modules,
    files,
    fileEdges,
    units,
    unitEdges,
    contracts: [],
    conventions: [],
    symbols,
    symbolRefs,
    frameworkSignals,
    entities: [],
    useCases: [],
    architecture,
    generatedAt: new Date().toISOString(),
    sourceRevision: sourceRevision(abs),
  };

  // Deterministic semantic candidates (grounding + `--no-llm` fallback). Entities reuse the
  // per-module Projects for type-checker-scoped relationship resolution; use-cases need entities
  // (for their reached-entity closure), and layers are already stamped — no circular dependency.
  ir.entities = candidateEntities(ir, projects);
  ir.useCases = candidateUseCases(ir);

  // LLM passes — each grounded in the deterministic candidates above, and each guarded: a
  // failed/timed-out pass degrades to deterministic + cached results instead of aborting the whole
  // build, so `ir.json` is always written. Passes stay strictly sequential — order matters:
  // refineUseCases reads refined entity names; refineArchitecture consumes refined entities +
  // use-cases and runs LAST because it may re-author the layer taxonomy (restamping unit.layerId,
  // recomputing boundaries/violations). Use-case `layersTouched` intentionally keeps the canonical
  // strata stamped before this point — see the field's comment in types.ts.
  if (opts.llm !== false) {
    const provider = createProvider();
    if (provider) {
      const onLlmError = opts.onLlmError;
      const dist = await guard('distill', () => distill(abs, ir, provider), onLlmError);
      if (dist) {
        const { named, cached } = dist; // destructure to drop `incomplete` (excess-property on onDistill)
        opts.onDistill?.({ provider: provider.id, named, cached });
      }
      const ent = await guard('entities', () => refineEntities(abs, ir, provider), onLlmError);
      const uc = await guard('use-cases', () => refineUseCases(abs, ir, provider), onLlmError);
      const ar = await guard('architecture', () => refineArchitecture(abs, ir, provider), onLlmError);
      opts.onSemantic?.({
        provider: provider.id,
        entities: ent ? `${ent.named} named + ${ent.cached} reused` : 'degraded (deterministic kept)',
        useCases: uc ? `${uc.named} named + ${uc.cached} reused` : 'degraded (deterministic kept)',
        architecture: ar ? (ar.named ? 'named + summarized' : 'reused') : 'degraded (deterministic kept)',
      });
    }
  }

  return ir;
}

/** Write IR to <root>/.codestrata/ir.json and return the path written. */
export async function writeIR(root: string, ir: IR): Promise<string> {
  const dir = path.join(path.resolve(root), '.codestrata');
  await mkdir(dir, { recursive: true });
  const out = path.join(dir, 'ir.json');
  await writeFile(out, JSON.stringify(ir, null, 2) + '\n', 'utf8');
  return out;
}
