import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { aggregate } from './aggregate.js';
import { extractCoChange } from './cochange.js';
import { discover } from './discover.js';
import { distill } from './distill.js';
import { createProvider } from './llm.js';
import { extractSubstrate } from './substrate.js';
import { SCHEMA_VERSION, type IR } from './types.js';

export interface BuildOptions {
  llm?: boolean; // run the LLM naming pass (default true when a provider is available)
  onDistill?: (info: { provider: string; named: number; cached: number }) => void;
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
  const { files, fileEdges } = await extractSubstrate(abs, modules);
  const cochange = extractCoChange(abs, new Set(files.map((f) => f.id)));
  const { units, unitEdges } = aggregate(modules, files, fileEdges, cochange);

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
    generatedAt: new Date().toISOString(),
    sourceRevision: sourceRevision(abs),
  };

  // LLM naming pass (deterministic boundaries already set; this only labels them).
  if (opts.llm !== false) {
    const provider = createProvider();
    if (provider) {
      const res = await distill(abs, ir, provider);
      opts.onDistill?.({ provider: provider.id, ...res });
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
