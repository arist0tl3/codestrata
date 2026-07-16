/**
 * Split `arr` into consecutive batches of at most `size`, preserving order. A non-positive `size`
 * returns a single batch with everything (i.e. "don't batch"). An empty input yields no batches.
 */
export function chunk<T>(arr: readonly T[], size: number): T[][] {
  if (arr.length === 0) return [];
  if (size <= 0) return [arr.slice()];
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}
