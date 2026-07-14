import { execFileSync } from 'node:child_process';
import path from 'node:path';

export interface CoChange {
  /** undirected pair key "a\tb" (a<b) → co-change count */
  pairs: Map<string, number>;
  /** file id → number of commits it appears in (within the window) */
  freq: Map<string, number>;
  commits: number;
}

export interface CoChangeOptions {
  maxCommits?: number; // window size (most recent N commits)
  maxCommitFiles?: number; // skip commits touching more known files than this (formatting sweeps, etc.)
}

/** Jaccard-normalized coupling for a pair, in [0,1]. */
export function coupling(cc: CoChange, a: string, b: string): number {
  const key = a < b ? `${a}\t${b}` : `${b}\t${a}`;
  const both = cc.pairs.get(key) ?? 0;
  if (both === 0) return 0;
  const fa = cc.freq.get(a) ?? 0;
  const fb = cc.freq.get(b) ?? 0;
  const union = fa + fb - both;
  return union > 0 ? both / union : 0;
}

/**
 * Git co-change signal, deterministic and noise-controlled. Returns null when the target is not
 * a git repo (decision: skip co-change rather than degrade silently — clustering falls back to
 * imports only).
 */
export function extractCoChange(root: string, knownIds: Set<string>, opts: CoChangeOptions = {}): CoChange | null {
  const maxCommits = opts.maxCommits ?? 2000;
  const maxCommitFiles = opts.maxCommitFiles ?? 40;

  let toplevel: string;
  try {
    toplevel = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: root, encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
  // git paths are relative to the repo root; our ids are relative to `root`. Bridge with the prefix.
  const prefix = path.relative(toplevel, path.resolve(root)); // '' when root is the repo root
  const toId = (gitPath: string): string | undefined => {
    let rel = gitPath;
    if (prefix) {
      if (!gitPath.startsWith(prefix + '/')) return undefined;
      rel = gitPath.slice(prefix.length + 1);
    }
    return knownIds.has(rel) ? rel : undefined;
  };

  let raw: string;
  try {
    raw = execFileSync(
      'git',
      ['log', '--no-merges', '-M', `-n${maxCommits}`, '--pretty=format:@@%H', '--name-only'],
      { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 },
    );
  } catch {
    return null;
  }

  const pairs = new Map<string, number>();
  const freq = new Map<string, number>();
  let commits = 0;
  let current: string[] = [];

  const flush = () => {
    if (current.length === 0) return;
    if (current.length <= maxCommitFiles) {
      commits++;
      for (const f of current) freq.set(f, (freq.get(f) ?? 0) + 1);
      const sorted = [...new Set(current)].sort();
      for (let i = 0; i < sorted.length; i++) {
        for (let j = i + 1; j < sorted.length; j++) {
          const key = `${sorted[i]}\t${sorted[j]}`;
          pairs.set(key, (pairs.get(key) ?? 0) + 1);
        }
      }
    }
    current = [];
  };

  for (const line of raw.split('\n')) {
    if (line.startsWith('@@')) {
      flush();
    } else if (line.trim()) {
      const id = toId(line.trim());
      if (id) current.push(id);
    }
  }
  flush();

  return { pairs, freq, commits };
}
