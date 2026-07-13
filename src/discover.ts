import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import fg from 'fast-glob';
import { parse as parseYaml } from 'yaml';
import type {
  Framework,
  Module,
  ModuleRole,
  ModuleSignificance,
  PackageManager,
  Provenance,
} from './types.js';

interface PackageJson {
  name?: string;
  private?: boolean;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  workspaces?: string[] | { packages?: string[] };
}

export interface DiscoverResult {
  layout: 'monorepo' | 'multi-repo';
  modules: Module[];
}

async function readJson<T>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

function detectPackageManager(root: string): PackageManager | undefined {
  if (existsSync(path.join(root, 'pnpm-lock.yaml'))) return 'pnpm';
  if (existsSync(path.join(root, 'bun.lockb'))) return 'bun';
  if (existsSync(path.join(root, 'yarn.lock'))) return 'yarn';
  if (existsSync(path.join(root, 'package-lock.json'))) return 'npm';
  return undefined;
}

/** Workspace globs from package.json `workspaces` and/or pnpm-workspace.yaml. */
async function workspaceGlobs(root: string, rootPkg?: PackageJson): Promise<string[]> {
  const globs = new Set<string>();

  const ws = rootPkg?.workspaces;
  if (Array.isArray(ws)) ws.forEach((g) => globs.add(g));
  else if (ws?.packages) ws.packages.forEach((g) => globs.add(g));

  const pnpmFile = path.join(root, 'pnpm-workspace.yaml');
  if (existsSync(pnpmFile)) {
    try {
      const doc = parseYaml(await readFile(pnpmFile, 'utf8')) as { packages?: string[] };
      doc?.packages?.forEach((g) => globs.add(g));
    } catch {
      /* ignore malformed workspace file */
    }
  }
  return [...globs];
}

/** Resolve workspace globs to directories that actually contain a package.json. */
async function resolveWorkspaceDirs(root: string, globs: string[]): Promise<string[]> {
  const positive: string[] = [];
  const ignore: string[] = ['**/node_modules/**'];
  for (const g of globs) {
    if (g.startsWith('!')) ignore.push(`${g.slice(1).replace(/\/$/, '')}/package.json`);
    else positive.push(`${g.replace(/\/$/, '')}/package.json`);
  }
  if (positive.length === 0) return [];
  const manifests = await fg(positive, { cwd: root, ignore, onlyFiles: true, absolute: true });
  return [...new Set(manifests.map((m) => path.dirname(m)))].sort();
}

const FRAMEWORK_DEPS: Record<Framework, string[]> = {
  next: ['next'],
  'react-router': ['react-router', 'react-router-dom'],
  express: ['express'],
  nestjs: ['@nestjs/core', '@nestjs/common'],
};

const FRONTEND_MARKERS = [
  'react',
  'react-dom',
  'next',
  'vite',
  '@remix-run/react',
  'react-router-dom',
  '@vitejs/plugin-react',
];
const BACKEND_MARKERS = [
  'express',
  '@nestjs/core',
  '@nestjs/common',
  'fastify',
  'koa',
  '@hapi/hapi',
  'prisma',
  '@prisma/client',
  'typeorm',
];

function allDeps(pkg: PackageJson): Set<string> {
  return new Set([
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.devDependencies ?? {}),
    ...Object.keys(pkg.peerDependencies ?? {}),
  ]);
}

function detectFrameworks(deps: Set<string>): Framework[] {
  const found: Framework[] = [];
  for (const [fw, markers] of Object.entries(FRAMEWORK_DEPS) as [Framework, string[]][]) {
    if (markers.some((m) => deps.has(m))) found.push(fw);
  }
  return found;
}

function classifyRole(name: string, deps: Set<string>, evidence: string[]): ModuleRole {
  const frontHits = FRONTEND_MARKERS.filter((m) => deps.has(m));
  const backHits = BACKEND_MARKERS.filter((m) => deps.has(m));
  frontHits.forEach((m) => evidence.push(`frontend dep: ${m}`));
  backHits.forEach((m) => evidence.push(`backend dep: ${m}`));

  if (frontHits.length > backHits.length) return 'frontend';
  if (backHits.length > frontHits.length) return 'backend';

  // Tie or no framework signal — fall back to name hints, then shared/tool/unknown.
  const base = name.toLowerCase();
  if (/\b(web|ui|app|client|frontend|site)\b/.test(base)) return 'frontend';
  if (/\b(api|server|service|backend|worker|daemon)\b/.test(base)) return 'backend';
  if (/(shared|common|types|utils|core)/.test(base)) return 'shared';
  if (/(config|eslint|tsconfig|scripts|tooling|cli)/.test(base)) return 'tool';
  return 'unknown';
}

/** Path/name signals that a module is auxiliary rather than product code. */
function classifySignificance(rel: string, name: string, evidence: string[]): ModuleSignificance {
  const segs = rel.split('/');
  const has = (re: RegExp) => segs.some((s) => re.test(s));
  if (has(/^(__tests__|__fixtures__|__mocks__|fixtures?|tests?|e2e|spec)$/) || /(^|\/)test-/.test(name) || /^(@[^/]+\/)?test-/.test(name)) {
    evidence.push('significance: fixture (path/name)');
    return 'fixture';
  }
  if (has(/^(playground|examples?|demos?|sandbox|templates?)$/)) {
    evidence.push('significance: example (path)');
    return 'example';
  }
  if (has(/^docs?$/) || /(^|[/@])docs?($|[/-])/.test(name)) {
    evidence.push('significance: docs (path/name)');
    return 'docs';
  }
  return 'product';
}

function toModule(
  root: string,
  dir: string,
  pkg: PackageJson,
  rootPm: PackageManager | undefined,
): Module {
  const rel = path.relative(root, dir) || '.';
  const name = pkg.name ?? path.basename(dir);
  const deps = allDeps(pkg);
  const evidence: string[] = [`manifest: ${path.join(rel, 'package.json')}`];
  const frameworks = detectFrameworks(deps);
  frameworks.forEach((fw) => evidence.push(`framework: ${fw}`));
  const role = classifyRole(name, deps, evidence);
  const significance = classifySignificance(rel, name, evidence);

  const provenance: Provenance = { method: 'extracted', evidence };
  return {
    id: pkg.name ?? rel,
    name,
    path: rel,
    role,
    significance,
    packageManager: detectPackageManager(dir) ?? rootPm,
    private: pkg.private,
    frameworks,
    provenance,
  };
}

export async function discover(root: string): Promise<DiscoverResult> {
  const abs = path.resolve(root);
  const rootPm = detectPackageManager(abs);
  const rootPkg = await readJson<PackageJson>(path.join(abs, 'package.json'));

  // 1) Monorepo via declared workspaces.
  const globs = await workspaceGlobs(abs, rootPkg);
  if (globs.length > 0) {
    const dirs = await resolveWorkspaceDirs(abs, globs);
    const modules: Module[] = [];
    for (const dir of dirs) {
      const pkg = await readJson<PackageJson>(path.join(dir, 'package.json'));
      if (pkg) modules.push(toModule(abs, dir, pkg, rootPm));
    }
    return { layout: 'monorepo', modules: dedupeIds(modules) };
  }

  // 2) Child dirs that each carry a manifest. Layout hinges on whether the *target*
  //    is itself one repo (→ monorepo) or a folder of independent repos (→ multi-repo).
  const childManifests = await fg('*/package.json', {
    cwd: abs,
    ignore: ['**/node_modules/**'],
    onlyFiles: true,
    absolute: true,
  });
  if (childManifests.length > 0) {
    const targetIsRepo = existsSync(path.join(abs, '.git'));
    const layout = targetIsRepo ? 'monorepo' : 'multi-repo';
    const modules: Module[] = [];
    for (const m of childManifests.sort()) {
      const dir = path.dirname(m);
      const pkg = await readJson<PackageJson>(m);
      if (pkg) modules.push(toModule(abs, dir, pkg, detectPackageManager(dir) ?? rootPm));
    }
    return { layout, modules: dedupeIds(modules) };
  }

  // 3) Single package — treat the root as one module.
  if (rootPkg) {
    return { layout: 'monorepo', modules: [toModule(abs, abs, rootPkg, rootPm)] };
  }

  // 4) Non-npm fallback: browser extensions / script-only projects (no package.json).
  const nonNpm = await discoverNonNpm(abs);
  return { layout: 'monorepo', modules: dedupeIds(nonNpm) };
}

const NON_NPM_IGNORE = ['**/node_modules/**', '**/dist/**', '**/build/**', '**/.git/**'];

/** Detect modules in projects that have no package.json (WebExtensions, loose scripts). */
async function discoverNonNpm(root: string): Promise<Module[]> {
  // 4a) WebExtension: a manifest.json carrying `manifest_version`.
  const manifests = await fg('**/manifest.json', {
    cwd: root,
    ignore: NON_NPM_IGNORE,
    onlyFiles: true,
    absolute: true,
    deep: 5,
  });
  const modules: Module[] = [];
  for (const mf of manifests.sort()) {
    const json = await readJson<{ manifest_version?: number; name?: string }>(mf);
    if (!json || json.manifest_version === undefined) continue; // PWA/web manifests lack this
    const dir = path.dirname(mf);
    const rel = path.relative(root, dir) || '.';
    const name = json.name ?? path.basename(dir);
    modules.push({
      id: name,
      name,
      path: rel,
      role: 'frontend',
      significance: 'product',
      frameworks: [],
      provenance: {
        method: 'extracted',
        evidence: [`webextension manifest: ${path.join(rel, 'manifest.json')} (mv${json.manifest_version})`],
      },
    });
  }
  if (modules.length > 0) return modules;

  // 4b) Loose source: JS/TS files but no manifest at all → one root module.
  const src = await fg('**/*.{ts,tsx,js,jsx,mjs,cjs}', {
    cwd: root,
    ignore: NON_NPM_IGNORE,
    onlyFiles: true,
    deep: 5,
  });
  if (src.length > 0) {
    const name = path.basename(root);
    return [
      {
        id: name,
        name,
        path: '.',
        role: 'unknown',
        significance: 'product',
        frameworks: [],
        provenance: {
          method: 'extracted',
          evidence: [`${src.length} JS/TS source file(s), no package.json`],
        },
      },
    ];
  }

  return [];
}

/** Guarantee unique ids; on collision, disambiguate with the relative path. */
function dedupeIds(modules: Module[]): Module[] {
  const seen = new Map<string, number>();
  for (const m of modules) seen.set(m.id, (seen.get(m.id) ?? 0) + 1);
  for (const m of modules) {
    if ((seen.get(m.id) ?? 0) > 1) m.id = `${m.id}@${m.path}`;
  }
  return modules;
}
