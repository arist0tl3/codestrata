import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildIR, writeIR } from './ir.js';
import { normalizeIR, type IR } from './types.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DASHBOARD = path.resolve(HERE, '..', 'web', 'dashboard.html');

function liveRevision(root: string): string {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  } catch {
    return 'nogit';
  }
}

export interface ServeOptions {
  build?: boolean; // regenerate the IR before serving (default true — avoids stale dashboards)
  llm?: boolean;
}

/** Regenerate the IR (default) so the dashboard reflects current code; or read the existing file. */
async function loadIR(root: string, opts: ServeOptions): Promise<IR> {
  const irPath = path.join(root, '.codestrata', 'ir.json');
  if (opts.build === false && existsSync(irPath)) {
    return normalizeIR(JSON.parse(await readFile(irPath, 'utf8')) as Partial<IR>);
  }
  const ir = await buildIR(root, { llm: opts.llm });
  await writeIR(root, ir);
  return ir;
}

export async function serve(target: string, port: number, opts: ServeOptions = {}): Promise<void> {
  const root = path.resolve(target);
  const ir = await loadIR(root, opts);
  const html = await readFile(DASHBOARD, 'utf8');

  const server = createServer((req, res) => {
    const url = (req.url ?? '/').split('?')[0];
    if (url === '/' || url === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(html);
    } else if (url === '/ir.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(ir));
    } else if (url === '/api/rev') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ live: liveRevision(root), generated: ir.sourceRevision }));
    } else {
      res.writeHead(404).end('not found');
    }
  });

  const features = ir.units.filter((u) => u.kind === 'feature').length;
  const shared = ir.units.filter((u) => u.kind === 'shared-block').length;
  server.listen(port, () => {
    console.log(`\n  codestrata · dashboard`);
    console.log(`  target: ${root}`);
    console.log(`  IR: ${features} features, ${shared} shared blocks (generated ${ir.generatedAt.slice(0, 19)}Z)`);
    console.log(`\n  open  http://localhost:${port}\n  (Ctrl-C to stop)\n`);
  });
}
