import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { LLM_BATCH_SIZE, type LLMProvider } from './llm.js';
import type { FileNode, IR, Unit } from './types.js';
import { chunk } from './util.js';

interface NamedUnit {
  id: string;
  name: string;
  summary: string;
  description: string;
  connections: string;
}
interface CacheEntry {
  name: string;
  summary: string;
  description: string;
  connections: string;
  provider: string;
}

const SYSTEM = `You document software features for an engineer-onboarding map.
You are given clusters of files grouped DETERMINISTICALLY from the import and git co-change
graph — never re-group them, only describe what you are handed. Ground every claim in the
provided signal (project context, file names, roles, dependencies); never invent behavior you
cannot see. Write for a new engineer who has not seen the code.
For each cluster produce:
- name: 1-4 words, the capability it implements (e.g. "Authentication", "Job Parsers"). Not a
  layer name ("services", "views") unless nothing better fits.
- summary: one line — what it is.
- description: 2-4 sentences on how it works — its responsibilities, the key files/entry points,
  and the internal flow.
- connections: 1-2 sentences on how it relates to the other named clusters it depends on or is
  used by (reference them by name).`;

const SCHEMA = {
  type: 'object',
  // Relaxed at the ROOT so a stray top-level key doesn't trip the CLI's schema validator (which
  // rejects → silently retries internally until our timeout). We read only `.units`. Item objects
  // stay strict below.
  additionalProperties: true,
  required: ['units'],
  properties: {
    units: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'name', 'summary', 'description', 'connections'],
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          summary: { type: 'string' },
          description: { type: 'string' },
          connections: { type: 'string' },
        },
      },
    },
  },
} as const;

function signalHash(u: Unit): string {
  return createHash('sha256').update(`${u.kind}\n${[...u.fileIds].sort().join('\n')}`).digest('hex').slice(0, 20);
}

/** Distilled, code-free signal for one unit: files, entry points, roles, and typed neighbours. */
function unitSignal(u: Unit, ir: IR, fileById: Map<string, FileNode>): string {
  const nameOf = new Map(ir.units.map((x) => [x.id, x.name]));
  const uses = [...new Set(ir.unitEdges.filter((e) => e.from === u.id).map((e) => nameOf.get(e.to)).filter(Boolean))];
  const usedBy = [...new Set(ir.unitEdges.filter((e) => e.to === u.id).map((e) => nameOf.get(e.from)).filter(Boolean))];
  const entries = u.fileIds.filter((f) => fileById.get(f)?.roles.includes('entrypoint')).map((f) => f.split('/').slice(-2).join('/'));
  const files = u.fileIds.slice(0, 30).map((f) => f.split('/').slice(-2).join('/'));
  return [
    `id: ${u.id}`,
    `kind: ${u.kind}`,
    `current label: ${u.name}`,
    `files (${u.fileIds.length}): ${files.join(', ')}`,
    entries.length ? `entry points: ${entries.join(', ')}` : '',
    uses.length ? `depends on: ${uses.join(', ')}` : '',
    usedBy.length ? `used by: ${usedBy.join(', ')}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/** README excerpts (root + each product module) as grounding context. Shared by the semantic passes. */
export async function readmeContext(root: string, ir: IR): Promise<string> {
  const seen = new Set<string>();
  const parts: string[] = [];
  const paths = ['.', ...ir.modules.filter((m) => m.significance === 'product').map((m) => m.path)];
  for (const rel of paths) {
    if (seen.has(rel)) continue;
    seen.add(rel);
    for (const name of ['README.md', 'readme.md']) {
      const p = path.join(root, rel, name);
      if (!existsSync(p)) continue;
      try {
        const text = (await readFile(p, 'utf8')).slice(0, 1200).trim();
        if (text) parts.push(`### ${rel === '.' ? 'project root' : rel}\n${text}`);
      } catch {
        /* ignore */
      }
      break;
    }
  }
  return parts.length ? `Project context (from READMEs):\n${parts.join('\n\n')}\n\n` : '';
}

async function loadCache(root: string): Promise<Map<string, CacheEntry>> {
  const p = path.join(root, '.codestrata', 'names-cache.json');
  if (!existsSync(p)) return new Map();
  try {
    return new Map(Object.entries(JSON.parse(await readFile(p, 'utf8')) as Record<string, CacheEntry>));
  } catch {
    return new Map();
  }
}
async function saveCache(root: string, cache: Map<string, CacheEntry>): Promise<void> {
  const dir = path.join(root, '.codestrata');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'names-cache.json'), JSON.stringify(Object.fromEntries(cache), null, 2) + '\n');
}

/**
 * LLM documentation pass. Names + describes features (marking them `inferred`, since the label
 * and prose are model judgements) and describes shared-blocks (keeping their extracted directory
 * names). Boundaries are untouched. Cached by cluster signal-hash so re-runs reuse — and pin —
 * the text, per the "don't churn committed docs" rule.
 */
export async function distill(root: string, ir: IR, provider: LLMProvider): Promise<{ named: number; cached: number; incomplete?: boolean }> {
  const targets = ir.units.filter((u) => u.kind === 'feature' || u.kind === 'shared-block');
  const fileById = new Map(ir.files.map((f) => [f.id, f]));
  const cache = await loadCache(root);
  const hashOf = new Map(targets.map((u) => [u.id, signalHash(u)]));

  // Re-run entries missing the richer fields (older cache schema).
  const pending = targets.filter((u) => {
    const c = cache.get(hashOf.get(u.id)!);
    return !c || c.description === undefined;
  });

  let named = 0;
  let incomplete = false;
  if (pending.length > 0) {
    // Batch so each response is bounded (a single huge response can hit the model's output ceiling →
    // truncation → the CLI's schema-validation retry storm). Cache keys ignore batch composition
    // (signalHash is per-unit), so batching changes no keys and re-runs stay pinned. README context
    // is computed once and reused across batches.
    const context = await readmeContext(root, ir);
    try {
      for (const batch of chunk(pending, LLM_BATCH_SIZE)) {
        const prompt =
          context +
          `Document each cluster below. Return one entry per id.\n\n` +
          batch.map((u) => unitSignal(u, ir, fileById)).join('\n---\n');
        const out = await provider.completeJSON<{ units: NamedUnit[] }>({ system: SYSTEM, prompt, schema: SCHEMA, maxTokens: 16000 });
        const byId = new Map(out.units.map((n) => [n.id, n]));
        for (const u of batch) {
          const n = byId.get(u.id);
          if (!n) continue;
          cache.set(hashOf.get(u.id)!, {
            name: n.name.trim(),
            summary: n.summary.trim(),
            description: n.description.trim(),
            connections: n.connections.trim(),
            provider: provider.id,
          });
          named++;
        }
        await saveCache(root, cache); // real incremental checkpoint per batch
      }
    } catch {
      // Degrade gracefully: a failed/timed-out batch leaves earlier batches cached + applied. Don't
      // rethrow — fall through to apply what we have; buildIR reports `incomplete` so a later run heals.
      incomplete = true;
    }
  }

  let applied = 0;
  for (const u of targets) {
    const entry = cache.get(hashOf.get(u.id)!);
    if (!entry) continue;
    applied++;
    u.summary = entry.summary;
    u.description = entry.description;
    u.connections = entry.connections;
    if (u.kind === 'feature') {
      u.name = entry.name;
      u.provenance = {
        method: 'inferred',
        evidence: [...u.provenance.evidence, `name + description by ${entry.provider} (pinned)`],
      };
    } else {
      u.provenance.evidence = [...u.provenance.evidence, `description by ${entry.provider}`];
    }
  }
  return { named, cached: applied - named, incomplete };
}
