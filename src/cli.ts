#!/usr/bin/env node
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { buildIR, writeIR } from './ir.js';
import { serve } from './serve.js';
import type { IR, Module, ModuleRole, ModuleSignificance } from './types.js';

// Load a .env from the working directory if present (for ANTHROPIC_API_KEY etc.), without
// clobbering vars already set in the environment. process.loadEnvFile is Node 20.12+/24.
loadDotenv();
function loadDotenv(): void {
  const original = { ...process.env };
  try {
    (process as unknown as { loadEnvFile: (p?: string) => void }).loadEnvFile('.env');
  } catch {
    return; // no .env, or unsupported runtime — silently skip
  }
  // Real shell exports should win over the file: restore anything that was already set.
  for (const [key, val] of Object.entries(original)) if (val !== undefined) process.env[key] = val;
}

interface Args {
  command: 'analyze' | 'serve';
  target: string;
  json: boolean;
  all: boolean;
  write: boolean;
  llm: boolean;
  build: boolean;
  port: number;
  help: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { command: 'analyze', target: '.', json: false, all: false, write: true, llm: true, build: true, port: 4173, help: false };
  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--json') args.json = true;
    else if (a === '--all') args.all = true;
    else if (a === '--no-write') args.write = false;
    else if (a === '--no-llm') args.llm = false;
    else if (a === '--no-build') args.build = false;
    else if (a === '--port') args.port = Number(argv[++i]);
    else if (a === '-h' || a === '--help') args.help = true;
    else if (!a.startsWith('-')) positionals.push(a);
  }
  if (positionals[0] === 'serve') {
    args.command = 'serve';
    if (positionals[1]) args.target = positionals[1];
  } else if (positionals[0]) {
    args.target = positionals[0];
  }
  return args;
}

const HELP = `codestrata — model a TS/React/Node repo; render relationships, entities, use-cases & architecture (v0.3)

Usage:
  codestrata [path] [--all] [--json] [--no-write] [--no-llm]
  codestrata serve [path] [--port N]

Commands:
  (default)       Analyze the target and write .codestrata/ir.json
  serve           Regenerate the IR and start the local dashboard (use --no-build to reuse ir.json)

Options:
  --all           Include examples/fixtures/docs in the module listing (collapsed by default)
  --json          Print the full IR as JSON to stdout
  --no-write      Do not write .codestrata/ir.json
  --no-llm        Skip every LLM pass — features, entities, and use-cases keep their deterministic
                  candidates (unnamed); architecture falls back to the canonical 5-stratum split
                  with deterministic rank-rule violations
  --port N        Dashboard port (default 4173)
  -h, --help      Show this help

The IR carries four layers on top of the substrate: a deterministic foundation (symbols, references,
framework signals), plus entities, use-cases, and architecture. Without an LLM the architecture is a
canonical 5-stratum split; with one, the taxonomy is LLM-authored (its own layers, dependency ranks,
style, and observed design patterns) grounded in that split, with boundaries and violations then
recomputed deterministically against it. The LLM pass runs when ANTHROPIC_API_KEY is set (override
the model with CODESTRATA_MODEL) and is cached & pinned per layer.
`;

const ROLE_ORDER: ModuleRole[] = ['frontend', 'backend', 'shared', 'tool', 'unknown'];
const AUX_ORDER: ModuleSignificance[] = ['example', 'fixture', 'docs'];

function groupByRole(modules: Module[]): Map<ModuleRole, Module[]> {
  const groups = new Map<ModuleRole, Module[]>();
  for (const role of ROLE_ORDER) groups.set(role, []);
  for (const m of modules) groups.get(m.role)!.push(m);
  return groups;
}

function printHuman(target: string, layout: string, modules: Module[], all: boolean): void {
  const product = modules.filter((m) => m.significance === 'product');
  const aux = modules.filter((m) => m.significance !== 'product');
  const shown = all ? modules : product;

  console.log(`\n  codestrata · discover`);
  console.log(`  target: ${target}`);
  console.log(`  layout: ${layout}`);
  const auxNote = !all && aux.length ? `  (+${aux.length} example/fixture/docs hidden)` : '';
  console.log(`  modules: ${modules.length}${auxNote}\n`);

  if (modules.length === 0) {
    console.log('  No package.json found. If this is a non-npm JS project (e.g. a browser');
    console.log('  extension with only a manifest.json), M0 does not detect it yet.\n');
    return;
  }

  const groups = groupByRole(shown);
  for (const role of ROLE_ORDER) {
    const list = groups.get(role)!;
    if (list.length === 0) continue;
    console.log(`  ${role} (${list.length})`);
    for (const m of list.sort((a, b) => a.path.localeCompare(b.path))) {
      const fw = m.frameworks.length ? `  [${m.frameworks.join(', ')}]` : '';
      const pm = m.packageManager ? `  ${m.packageManager}` : '';
      const sig = all && m.significance !== 'product' ? `  <${m.significance}>` : '';
      console.log(`    · ${m.name}  —  ${m.path}${fw}${pm}${sig}`);
    }
    console.log('');
  }

  if (!all && aux.length) {
    const byKind = AUX_ORDER.map((k) => {
      const n = aux.filter((m) => m.significance === k).length;
      return n ? `${n} ${k}` : '';
    }).filter(Boolean);
    console.log(`  hidden: ${byKind.join(', ')}  —  rerun with --all to show\n`);
  }
}

function printSubstrate(ir: IR, writtenPath?: string): void {
  const staticEdges = ir.fileEdges.filter((e) => !e.dynamic).length;
  const dynEdges = ir.fileEdges.length - staticEdges;
  const unused = ir.files.filter((f) => f.unused).length;
  const byRole = (r: string) => ir.files.filter((f) => f.roles.includes(r as never)).length;

  console.log('  substrate');
  console.log(`    files: ${ir.files.length}  (source ${byRole('source')}, test ${byRole('test')}, config ${byRole('config')}, entrypoint ${byRole('entrypoint')})`);
  console.log(`    import edges: ${ir.fileEdges.length}  (static ${staticEdges}, dynamic ${dynEdges})`);
  console.log(`    possibly-unused: ${unused}${unused ? '  (inferred — see ir.json)' : ''}`);

  const { routes, models, schemas } = ir.frameworkSignals;
  const exportedSyms = ir.symbols.filter((s) => s.exported).length;
  console.log(`    symbols: ${ir.symbols.length}  (exported ${exportedSyms}), refs ${ir.symbolRefs.length}`);
  if (routes.length || models.length || schemas.length) {
    console.log(`    signals: ${routes.length} routes, ${models.length} models, ${schemas.length} schemas`);
  }

  const shared = ir.units.filter((u) => u.kind === 'shared-block');
  const features = ir.units.filter((u) => u.kind === 'feature');
  const consumersOf = (id: string) => new Set(ir.unitEdges.filter((e) => e.to === id).map((e) => e.from)).size;
  if (features.length) {
    console.log(`\n  features (${features.length})`);
    for (const u of features.sort((a, b) => b.fileIds.length - a.fileIds.length)) {
      const inferred = u.provenance.method === 'inferred' ? ' *' : '';
      console.log(`    · ${u.name}${inferred}  —  ${u.fileIds.length} files`);
    }
  }
  if (shared.length) {
    console.log(`\n  shared blocks (${shared.length})`);
    for (const u of shared.sort((a, b) => consumersOf(b.id) - consumersOf(a.id))) {
      console.log(`    · ${u.name}  —  used by ${consumersOf(u.id)} areas, ${u.fileIds.length} files`);
    }
  }

  const arch = ir.architecture;
  if (arch && arch.layers.length) {
    const style = arch.style ? `${arch.style.name} · ` : '';
    const health = arch.ranked ? `${arch.violations.length} violations` : 'unranked';
    console.log(`\n  architecture (${style}${arch.layers.length} layers, ${health})`);
    for (const l of [...arch.layers].sort((a, b) => a.order - b.order)) {
      console.log(`    · ${l.name}  —  ${l.unitIds.length} units`);
    }
    if (arch.patterns.length) {
      console.log(`    patterns: ${arch.patterns.map((p) => p.name).join(', ')}`);
    }
    if (arch.ranked && arch.violations.length) {
      console.log(`    ⚠ ${arch.violations.length} layering violation(s) — see ir.json`);
    }
  }
  if (ir.entities.length) console.log(`\n  entities (${ir.entities.length})`);
  if (ir.useCases.length) console.log(`  use-cases (${ir.useCases.length})`);
  if (writtenPath) console.log(`\n  wrote ${writtenPath}`);
  console.log('');
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(HELP);
    return;
  }

  const target = path.resolve(args.target);
  if (!existsSync(target) || !statSync(target).isDirectory()) {
    console.error(`error: target is not a directory: ${target}`);
    process.exitCode = 1;
    return;
  }

  if (args.command === 'serve') {
    await serve(target, args.port, { build: args.build, llm: args.llm });
    return;
  }

  let distillNote = '';
  let semanticNote = '';
  const ir = await buildIR(target, {
    llm: args.llm,
    onDistill: ({ provider, named, cached }) => {
      distillNote = `  named ${named} + reused ${cached} features via ${provider}`;
    },
    onSemantic: ({ provider, entities, useCases, architecture }) => {
      semanticNote = `  semantic (${provider}): entities ${entities}; use-cases ${useCases}; architecture ${architecture}`;
    },
    onLlmError: ({ pass, error }) => {
      // A degraded pass is not a build failure — the IR is still written; keep exit code 0.
      console.warn(`⚠ ${pass} LLM pass degraded (deterministic + cached results kept): ${error}`);
    },
  });
  const writtenPath = args.write ? await writeIR(target, ir) : undefined;

  if (args.json) {
    console.log(JSON.stringify(ir, null, 2));
    return;
  }
  printHuman(target, ir.target.layout, ir.modules, args.all);
  printSubstrate(ir, writtenPath);
  if (distillNote) console.log(distillNote);
  if (semanticNote) console.log(semanticNote);
  if (distillNote || semanticNote) console.log('');
}

main().catch((err) => {
  console.error('codestrata failed:', err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
