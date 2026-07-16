import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import fg from 'fast-glob';
import { Project, SyntaxKind } from 'ts-morph';
import type { FileEdge, FileNode, FileRole, Module, Provenance } from './types.js';

const SOURCE_GLOB = '**/*.{ts,tsx,js,jsx,mjs,cjs}';
const IGNORE = ['**/node_modules/**', '**/dist/**', '**/build/**', '**/.git/**', '**/*.d.ts'];
const EXTS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'];

/** A per-module ts-morph Project (tsconfig-aware) plus the files added to it. Reused by symbols.ts
 *  so the ASTs are parsed once. */
export interface ModuleProject {
  module: Module;
  project: Project;
  absFiles: string[];
}

export interface Substrate {
  files: FileNode[];
  fileEdges: FileEdge[];
  projects: ModuleProject[];
}

/** repo-relative, posix-normalized id for a file. */
export function toId(root: string, abs: string): string {
  return path.relative(root, abs).split(path.sep).join('/');
}

interface PackageJson {
  name?: string;
  main?: string;
  module?: string;
  bin?: string | Record<string, string>;
  exports?: unknown;
}

/** Longest-path-prefix match: which module owns this file. */
function ownerModule(rel: string, modules: Module[]): Module | undefined {
  let best: Module | undefined;
  for (const m of modules) {
    const base = m.path === '.' ? '' : `${m.path}/`;
    if (base === '' || rel.startsWith(base)) {
      if (!best || m.path.length > best.path.length) best = m;
    }
  }
  return best;
}

function classifyRoles(rel: string): FileRole[] {
  const base = path.basename(rel);
  const roles: FileRole[] = [];
  const isTest = /\.(test|spec)\.[cm]?[jt]sx?$/.test(base) || /(^|\/)(__tests[^/]*|tests?|e2e|__mocks__)\//.test(rel);
  const isConfig =
    /\.config\.[cm]?[jt]sx?$/.test(base) ||
    /\.setup\.[cm]?[jt]sx?$/.test(base) ||
    /^(eslint|prettier|jest|vitest|vite|rollup|webpack|babel|postcss|tailwind|playwright|tsup)\.config\./.test(base) ||
    /^\.eslintrc/.test(base) ||
    base === 'manifest.config.ts';
  if (isTest) roles.push('test');
  if (isConfig) roles.push('config');
  if (roles.length === 0) roles.push('source');
  return roles;
}

/** Probe a base path (no ext) against known files, trying extensions and /index. */
function probe(knownAbs: Set<string>, baseAbs: string): string | undefined {
  const candidates = [baseAbs, ...EXTS.map((e) => baseAbs + e), ...EXTS.map((e) => path.join(baseAbs, 'index' + e))];
  for (const c of candidates) if (knownAbs.has(c)) return c;
  return undefined;
}

/** Resolve a module specifier to a known absolute file, or undefined. Handles relative + workspace pkgs. */
function resolveSpecifier(
  root: string,
  fromAbs: string,
  spec: string,
  knownAbs: Set<string>,
  workspace: Map<string, Module>,
): string | undefined {
  if (spec.startsWith('.')) {
    return probe(knownAbs, path.resolve(path.dirname(fromAbs), spec));
  }
  // Bare specifier — only interesting if it targets a workspace package.
  for (const [name, mod] of workspace) {
    if (spec === name || spec.startsWith(name + '/')) {
      const modAbs = path.resolve(root, mod.path);
      if (spec === name) {
        // package entry: prefer index, else any known file directly under it
        return probe(knownAbs, path.join(modAbs, 'index')) ?? probe(knownAbs, path.join(modAbs, 'src', 'index'));
      }
      const sub = spec.slice(name.length + 1);
      return probe(knownAbs, path.join(modAbs, sub)) ?? probe(knownAbs, path.join(modAbs, 'src', sub));
    }
  }
  return undefined;
}

async function readPkg(dir: string): Promise<PackageJson | undefined> {
  try {
    return JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8')) as PackageJson;
  } catch {
    return undefined;
  }
}

/** Files a module declares as entrypoints (package.json fields, webextension manifest, conventions). */
async function entrypointIds(root: string, modules: Module[], knownAbs: Set<string>): Promise<Set<string>> {
  const entries = new Set<string>();
  const add = (abs: string | undefined) => {
    if (abs && knownAbs.has(abs)) entries.add(toId(root, abs));
  };
  for (const m of modules) {
    const dir = path.resolve(root, m.path);
    const pkg = await readPkg(dir);
    if (pkg) {
      const raw: string[] = [];
      if (pkg.main) raw.push(pkg.main);
      if (pkg.module) raw.push(pkg.module);
      if (typeof pkg.bin === 'string') raw.push(pkg.bin);
      else if (pkg.bin) raw.push(...Object.values(pkg.bin));
      collectExportsPaths(pkg.exports, raw);
      for (const r of raw) add(probe(knownAbs, path.resolve(dir, r.replace(/\.(js|mjs|cjs|ts|tsx)$/, ''))));
    }
    // WebExtension entrypoints from manifest.json
    const mf = path.join(dir, 'manifest.json');
    if (existsSync(mf)) {
      try {
        const man = JSON.parse(await readFile(mf, 'utf8'));
        const scripts: string[] = [];
        if (man?.background?.service_worker) scripts.push(man.background.service_worker);
        for (const cs of man?.content_scripts ?? []) for (const js of cs?.js ?? []) scripts.push(js);
        for (const s of scripts) add(probe(knownAbs, path.resolve(dir, s.replace(/\.js$/, ''))));
      } catch {
        /* ignore */
      }
    }
    // Conventional roots
    for (const conv of ['src/index', 'src/main', 'index', 'main']) add(probe(knownAbs, path.join(dir, conv)));
  }
  return entries;
}

function collectExportsPaths(exp: unknown, out: string[]): void {
  if (typeof exp === 'string') out.push(exp);
  else if (Array.isArray(exp)) exp.forEach((e) => collectExportsPaths(e, out));
  else if (exp && typeof exp === 'object') Object.values(exp).forEach((e) => collectExportsPaths(e, out));
}

export async function extractSubstrate(root: string, modules: Module[]): Promise<Substrate> {
  // Only analyze product modules (examples/fixtures/docs are collapsed elsewhere too).
  const targets = modules.filter((m) => m.significance === 'product');

  // 1) Enumerate files across all target modules → the known set.
  const absByModule = new Map<Module, string[]>();
  const knownAbs = new Set<string>();
  for (const m of targets) {
    const dir = path.resolve(root, m.path);
    const found = await fg(SOURCE_GLOB, { cwd: dir, ignore: IGNORE, absolute: true, onlyFiles: true });
    absByModule.set(m, found);
    found.forEach((f) => knownAbs.add(f));
  }

  const workspace = new Map<string, Module>();
  for (const m of targets) {
    const pkg = await readPkg(path.resolve(root, m.path));
    if (pkg?.name) workspace.set(pkg.name, m);
  }

  // 2) FileNodes with roles.
  const files: FileNode[] = [];
  const nodeById = new Map<string, FileNode>();
  for (const abs of [...knownAbs].sort()) {
    const rel = toId(root, abs);
    const node: FileNode = { id: rel, path: rel, moduleId: ownerModule(rel, targets)?.id, roles: classifyRoles(rel) };
    files.push(node);
    nodeById.set(rel, node);
  }

  // 3) Import resolution per module (its own tsconfig → correct path aliases/barrels).
  //    Each module's Project is kept so symbols.ts can reuse the parsed ASTs (no second parse).
  const edges: FileEdge[] = [];
  const seen = new Set<string>();
  const dynamicTargets = new Set<string>();
  const projects: ModuleProject[] = [];

  for (const m of targets) {
    const dir = path.resolve(root, m.path);
    const tsconfig = path.join(dir, 'tsconfig.json');
    const project = new Project({
      ...(existsSync(tsconfig) ? { tsConfigFilePath: tsconfig } : {}),
      skipAddingFilesFromTsConfig: true,
      skipFileDependencyResolution: true,
      compilerOptions: { allowJs: true, jsx: 4 /* react-jsx */ },
    });
    const abses = absByModule.get(m) ?? [];
    for (const f of abses) project.addSourceFileAtPathIfExists(f);
    projects.push({ module: m, project, absFiles: abses });

    for (const sf of project.getSourceFiles()) {
      const fromAbs = sf.getFilePath();
      const fromId = toId(root, fromAbs);
      if (!nodeById.has(fromId)) continue;

      // Static imports + re-exports.
      const staticDecls = [...sf.getImportDeclarations(), ...sf.getExportDeclarations()];
      for (const decl of staticDecls) {
        const spec = decl.getModuleSpecifierValue?.();
        if (!spec) continue;
        let targetAbs = decl.getModuleSpecifierSourceFile?.()?.getFilePath() as string | undefined;
        if (!targetAbs || !knownAbs.has(targetAbs)) {
          targetAbs = resolveSpecifier(root, fromAbs, spec, knownAbs, workspace);
        }
        if (targetAbs) pushEdge(fromId, toId(root, targetAbs), false);
      }

      // Dynamic import() + require().
      for (const call of sf.getDescendantsOfKind(SyntaxKind.CallExpression)) {
        const expr = call.getExpression();
        const isImport = expr.getKind() === SyntaxKind.ImportKeyword;
        const isRequire = expr.getKind() === SyntaxKind.Identifier && expr.getText() === 'require';
        if (!isImport && !isRequire) continue;
        const arg = call.getArguments()[0];
        if (!arg || arg.getKind() !== SyntaxKind.StringLiteral) continue;
        const spec = arg.getText().slice(1, -1);
        const targetAbs = resolveSpecifier(root, fromAbs, spec, knownAbs, workspace);
        if (targetAbs) {
          const toIdStr = toId(root, targetAbs);
          pushEdge(fromId, toIdStr, true);
          dynamicTargets.add(toIdStr);
        }
      }
    }
  }

  function pushEdge(from: string, to: string, dynamic: boolean): void {
    if (from === to) return;
    const key = `${from} ${to} ${dynamic ? 'd' : 's'}`;
    if (seen.has(key)) return;
    seen.add(key);
    edges.push({ from, to, kind: 'import', ...(dynamic ? { dynamic: true } : {}) });
  }

  // 4) Roles: entrypoints (declared + conventional), then guarded unused flagging.
  const entries = await entrypointIds(root, targets, knownAbs);
  const inbound = new Set(edges.map((e) => e.to));
  // Conventional entrypoints — framework/bundler reaches these without a static import.
  const CONV_ENTRY_DIR = /(^|\/)(background|content|content[-_]scripts|sidepanel|side-panel|popup|options|devtools|pages|app|routes|cli|bin|scripts|client|worker|workers)\//;
  const CONV_ENTRY_FILE = /(^|\/)(index|main|cli|worker|server)\.[cm]?[jt]sx?$/;

  for (const node of files) {
    const isTestOrConfig = node.roles.some((r) => r === 'test' || r === 'config');
    const declared = entries.has(node.id);
    const conventional =
      !inbound.has(node.id) && !isTestOrConfig && (CONV_ENTRY_DIR.test(node.id) || CONV_ENTRY_FILE.test(node.id));
    if (declared || conventional) {
      node.roles = uniqueRoles([...node.roles.filter((r) => r !== 'source'), 'entrypoint']);
    }

    const skip = node.roles.some((r) => r === 'entrypoint' || r === 'test' || r === 'config');
    if (!skip && !inbound.has(node.id) && !dynamicTargets.has(node.id)) {
      node.unused = {
        method: 'inferred',
        evidence: ['no inbound imports', 'not an entrypoint/test/config', 'not a conventional entry path'],
      } satisfies Provenance;
    }
  }

  return { files, fileEdges: edges, projects };
}

function uniqueRoles(roles: FileRole[]): FileRole[] {
  return [...new Set(roles)];
}
