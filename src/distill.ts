import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { LLMProvider } from './llm.js';
import type { IR, Unit } from './types.js';

interface NamedUnit {
  id: string;
  name: string;
  summary: string;
}
interface CacheEntry {
  name: string;
  summary: string;
  provider: string;
}

const SYSTEM = `You name and summarize software features for an engineer-onboarding map.
You are given clusters of files that were grouped DETERMINISTICALLY from the import and
git co-change graph — you must NOT re-group them, only label what you are handed.
Rules:
- name: 1-4 words, the capability the cluster implements (e.g. "Authentication", "Job Parsers",
  "Evaluation Scoring"). Not a layer name ("services", "views") unless nothing better fits.
- summary: one or two sentences on what the cluster does and how it connects to the rest.
- Base every claim only on the signal provided (file names, dependencies). Never invent behavior.`;

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['units'],
  properties: {
    units: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'name', 'summary'],
        properties: { id: { type: 'string' }, name: { type: 'string' }, summary: { type: 'string' } },
      },
    },
  },
} as const;

function signalHash(u: Unit): string {
  return createHash('sha256').update(`${u.kind}\n${[...u.fileIds].sort().join('\n')}`).digest('hex').slice(0, 20);
}

/** Distilled, code-free signal for one unit. */
function unitSignal(u: Unit, ir: IR): string {
  const nameOf = new Map(ir.units.map((x) => [x.id, x.name]));
  const uses = ir.unitEdges.filter((e) => e.from === u.id).map((e) => nameOf.get(e.to)).filter(Boolean);
  const usedBy = ir.unitEdges.filter((e) => e.to === u.id).map((e) => nameOf.get(e.from)).filter(Boolean);
  const files = u.fileIds.slice(0, 30).map((f) => f.split('/').slice(-2).join('/'));
  return [
    `id: ${u.id}`,
    `kind: ${u.kind}`,
    `current label: ${u.name}`,
    `files (${u.fileIds.length}): ${files.join(', ')}`,
    uses.length ? `depends on: ${[...new Set(uses)].join(', ')}` : '',
    usedBy.length ? `used by: ${[...new Set(usedBy)].join(', ')}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

async function loadCache(root: string): Promise<Map<string, CacheEntry>> {
  const p = path.join(root, '.bootstrap', 'names-cache.json');
  if (!existsSync(p)) return new Map();
  try {
    return new Map(Object.entries(JSON.parse(await readFile(p, 'utf8')) as Record<string, CacheEntry>));
  } catch {
    return new Map();
  }
}
async function saveCache(root: string, cache: Map<string, CacheEntry>): Promise<void> {
  const dir = path.join(root, '.bootstrap');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'names-cache.json'), JSON.stringify(Object.fromEntries(cache), null, 2) + '\n');
}

/**
 * LLM naming pass. Names + summarizes features (marking them `inferred`, since the label is a
 * model judgement) and summarizes shared-blocks (keeping their extracted directory names).
 * Boundaries are untouched. Results are cached by cluster signal-hash so a re-run reuses — and
 * thus pins — names, per the "don't churn committed docs" rule.
 */
export async function distill(root: string, ir: IR, provider: LLMProvider): Promise<{ named: number; cached: number }> {
  const targets = ir.units.filter((u) => u.kind === 'feature' || u.kind === 'shared-block');
  const cache = await loadCache(root);
  const hashOf = new Map(targets.map((u) => [u.id, signalHash(u)]));

  const pending = targets.filter((u) => !cache.has(hashOf.get(u.id)!));
  let named = 0;
  if (pending.length > 0) {
    const prompt =
      `Name and summarize each cluster below. Return one entry per id.\n\n` +
      pending.map((u) => unitSignal(u, ir)).join('\n---\n');
    const out = await provider.completeJSON<{ units: NamedUnit[] }>({ system: SYSTEM, prompt, schema: SCHEMA, maxTokens: 8192 });
    const byId = new Map(out.units.map((n) => [n.id, n]));
    for (const u of pending) {
      const n = byId.get(u.id);
      if (!n) continue;
      cache.set(hashOf.get(u.id)!, { name: n.name.trim(), summary: n.summary.trim(), provider: provider.id });
      named++;
    }
    await saveCache(root, cache);
  }

  // Apply cached names/summaries to the IR.
  let cachedCount = 0;
  for (const u of targets) {
    const entry = cache.get(hashOf.get(u.id)!);
    if (!entry) continue;
    cachedCount++;
    u.summary = entry.summary;
    if (u.kind === 'feature') {
      u.name = entry.name;
      u.provenance = {
        method: 'inferred',
        evidence: [...u.provenance.evidence, `name + summary by ${entry.provider} (pinned)`],
      };
    } else {
      // shared-block: keep the extracted directory name; the summary is the only inferred part.
      u.provenance.evidence = [...u.provenance.evidence, `summary by ${entry.provider}`];
    }
  }
  return { named, cached: cachedCount - named };
}
