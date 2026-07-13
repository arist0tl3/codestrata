#!/usr/bin/env node
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { discover } from './discover.js';
import type { Module, ModuleRole, ModuleSignificance } from './types.js';

interface Args {
  target: string;
  json: boolean;
  all: boolean;
  help: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { target: '.', json: false, all: false, help: false };
  const positionals: string[] = [];
  for (const a of argv) {
    if (a === '--json') args.json = true;
    else if (a === '--all') args.all = true;
    else if (a === '-h' || a === '--help') args.help = true;
    else if (!a.startsWith('-')) positionals.push(a);
  }
  if (positionals[0]) args.target = positionals[0];
  return args;
}

const HELP = `bootstrap-skills — discover a TS/React/Node monorepo's modules (M0)

Usage:
  bootstrap-skills [path] [--all] [--json]

Arguments:
  path            Target monorepo or folder of repos (default: current directory)

Options:
  --all           Include examples/fixtures/docs (collapsed by default)
  --json          Emit the discovery result as JSON (always includes everything)
  -h, --help      Show this help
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

  console.log(`\n  bootstrap-skills · discover`);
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

  const result = await discover(target);

  if (args.json) {
    console.log(JSON.stringify({ target, ...result }, null, 2));
    return;
  }
  printHuman(target, result.layout, result.modules, args.all);
}

main().catch((err) => {
  console.error('bootstrap-skills failed:', err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
