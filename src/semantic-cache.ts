import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * Shared cache mechanics for the LLM-decided semantic layers (entities, use-cases, architecture).
 * Each layer gets its OWN cache file keyed by a whole-layer signal hash over the sorted, code-free
 * grounding. Pinned so committed docs don't churn: re-extract only when the grounding hash changes.
 * Factored from distill.ts's per-unit cache, generalized to whole-layer caching.
 */

/** sha256 over the sorted grounding parts — order-independent, code-free → stable across runs. */
export function layerSignalHash(parts: string[]): string {
  const sorted = [...parts].sort();
  return createHash('sha256').update(sorted.join('\n')).digest('hex').slice(0, 20);
}

function cachePath(root: string, filename: string): string {
  return path.join(root, '.codestrata', filename);
}

export async function loadLayerCache<T>(root: string, filename: string): Promise<Record<string, T>> {
  const p = cachePath(root, filename);
  if (!existsSync(p)) return {};
  try {
    return JSON.parse(await readFile(p, 'utf8')) as Record<string, T>;
  } catch {
    return {};
  }
}

export async function saveLayerCache<T>(root: string, filename: string, cache: Record<string, T>): Promise<void> {
  const dir = path.join(root, '.codestrata');
  await mkdir(dir, { recursive: true });
  await writeFile(cachePath(root, filename), JSON.stringify(cache, null, 2) + '\n', 'utf8');
}
