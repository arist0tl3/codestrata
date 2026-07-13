#!/usr/bin/env node
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { discover } from './discover.js';
import type { Module, ModuleRole } from './types.js';

interface Args {
  target: string;
  json: boolean;
  help: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { target: '.', json: false, help: false };
  const positionals: string[] = [];
  for (const a of argv) {
    if (a === '--json') args.json = true;
    else if (a === '-h' || a === '--help') args.help = true;
    else if (!a.startsWith('-')) positionals.push(a);
  }
  if (positionals[0]) args.target = positionals[0];
  return args;
}

const HELP = `bootstrap-skills — discover a TS/React/Node monorepo's modules (M0)

Usage:
  bootstrap-skills [path] [--json]

Arguments:
  path            Target monorepo or folder of repos (default: current directory)

Options:
  --json          Emit the discovery result as JSON
  -h, --help      Show this help
`;

const ROLE_ORDER: ModuleRole[] = ['frontend', 'backend', 'shared', 'tool', 'unknown'];

function groupByRole(modules: Module[]): Map<ModuleRole, Module[]> {
  const groups = new Map<ModuleRole, Module[]>();
  for (const role of ROLE_ORDER) groups.set(role, []);
  for (const m of modules) groups.get(m.role)!.push(m);
  return groups;
}

function printHuman(target: string, layout: string, modules: Module[]): void {
  console.log(`\n  bootstrap-skills · discover`);
  console.log(`  target: ${target}`);
  console.log(`  layout: ${layout}`);
  console.log(`  modules: ${modules.length}\n`);

  if (modules.length === 0) {
    console.log('  No modules found. Is this a JS/TS project with a package.json?\n');
    return;
  }

  const groups = groupByRole(modules);
  for (const role of ROLE_ORDER) {
    const list = groups.get(role)!;
    if (list.length === 0) continue;
    console.log(`  ${role} (${list.length})`);
    for (const m of list.sort((a, b) => a.path.localeCompare(b.path))) {
      const fw = m.frameworks.length ? `  [${m.frameworks.join(', ')}]` : '';
      const pm = m.packageManager ? `  ${m.packageManager}` : '';
      console.log(`    · ${m.name}  —  ${m.path}${fw}${pm}`);
    }
    console.log('');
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
  printHuman(target, result.layout, result.modules);
}

main().catch((err) => {
  console.error('bootstrap-skills failed:', err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
