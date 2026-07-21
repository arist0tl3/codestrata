import Anthropic from '@anthropic-ai/sdk';
import { spawn, execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * Provider-agnostic LLM interface. The default transport is the local `claude` CLI (Claude Code),
 * which runs on the logged-in subscription and needs no ANTHROPIC_API_KEY; the hosted-Claude SDK
 * (BYO key) is retained as a fallback. Every LLM pass is grounded in deterministic candidates and
 * validated against them (names/summaries for entities and use-cases; a sanitized re-authored
 * taxonomy for architecture), so a missing provider degrades gracefully to the deterministic
 * results.
 */
export interface LLMProvider {
  readonly id: string;
  /** Return an object matching `schema`. Implementations must not invent fields. */
  completeJSON<T>(opts: { system?: string; prompt: string; schema: object; maxTokens?: number }): Promise<T>;
}

const DEFAULT_MODEL = process.env.CODESTRATA_MODEL ?? 'claude-opus-4-8';

/**
 * How many clusters/use-cases a batched pass sends per `completeJSON` call. Batching bounds each
 * response so it can't hit the model's output ceiling (→ truncation → schema-validation retry storm).
 * Override with `CODESTRATA_LLM_BATCH` (min 1; default 12).
 */
export const LLM_BATCH_SIZE = Math.max(1, Number(process.env.CODESTRATA_LLM_BATCH) || 12);

/**
 * Debug visibility for the `claude` CLI transport. Set `CODESTRATA_LLM_DEBUG=1` to (a) trace each
 * call to stderr with timing, (b) dump the full request (system, schema, prompt) and response body
 * (validated structured output, or raw output if unparseable) to stderr — the CLI never logs these
 * itself, only their sizes/metadata — and (c) pass `--debug --debug-file` to the CLI so its own
 * internal logs (MCP startup, API request/stream timing, stalls, retries) are captured to a per-call
 * file under os.tmpdir(). In `-p` mode the CLI writes nothing to stderr, so `--debug-file` is the
 * only way to see inside it.
 */
const LLM_DEBUG = !!process.env.CODESTRATA_LLM_DEBUG && process.env.CODESTRATA_LLM_DEBUG !== '0';
/** Per-call timeout for the CLI, override with `CODESTRATA_LLM_TIMEOUT_MS` (default 180s). */
const LLM_TIMEOUT_MS = Number(process.env.CODESTRATA_LLM_TIMEOUT_MS) || 180_000;

let callSeq = 0;

function dbg(msg: string): void {
  if (LLM_DEBUG) process.stderr.write(`[codestrata:llm] ${msg}\n`);
}

/**
 * Best-effort summary of a `--debug-file`, for surfacing where a hung/failed call got stuck.
 * Surfaces the salient lines (errors, warnings, stalls, schema-validation failures, retries) — which
 * a large streaming response would otherwise push out of a plain tail — plus the final few lines.
 */
function readDebugTail(file: string, lastN = 8): string {
  try {
    const all = readFileSync(file, 'utf8').trimEnd().split('\n');
    const salient = all.filter((l) => /\[(ERROR|WARN)\]|\[Stall\]|does not match|schema|refus|retry|max_tokens|stop_reason/i.test(l));
    const tail = all.slice(-lastN);
    // Dedupe while preserving order (a salient line may also be in the tail).
    const seen = new Set<string>();
    const out: string[] = [];
    for (const l of [...salient.slice(-12), ...tail]) {
      if (!seen.has(l)) ((seen.add(l)), out.push(l));
    }
    return out.join('\n');
  } catch {
    return '';
  }
}

class AnthropicProvider implements LLMProvider {
  readonly id: string;
  private client: Anthropic;
  private model: string;

  constructor(model = DEFAULT_MODEL) {
    this.client = new Anthropic();
    this.model = model;
    this.id = `anthropic:${model}`;
  }

  async completeJSON<T>(opts: { system?: string; prompt: string; schema: object; maxTokens?: number }): Promise<T> {
    const res = await this.client.messages.create({
      model: this.model,
      max_tokens: opts.maxTokens ?? 8192,
      ...(opts.system ? { system: opts.system } : {}),
      // Constrain the response to the schema (structured outputs).
      output_config: { format: { type: 'json_schema', schema: opts.schema } },
      messages: [{ role: 'user', content: opts.prompt }],
    } as never);

    if ((res as { stop_reason?: string }).stop_reason === 'refusal') {
      throw new Error('LLM refused the request');
    }
    const text = (res.content as Array<{ type: string; text?: string }>)
      .filter((b) => b.type === 'text' && b.text)
      .map((b) => b.text)
      .join('');
    return JSON.parse(text) as T;
  }
}

/** Shape of the JSON envelope emitted by `claude -p --output-format json`. */
interface ClaudeCliEnvelope {
  is_error?: boolean;
  subtype?: string;
  result?: string;
  structured_output?: unknown;
}

/**
 * Routes completions through the local `claude` CLI (Claude Code), so they run on the logged-in
 * subscription — no ANTHROPIC_API_KEY required. Uses plain `-p` (headless print), NOT `--bare`
 * (which disables OAuth/keychain and demands a key). Structured output comes from
 * `--json-schema` + `--output-format json`; the validated object is read from the envelope's
 * `.structured_output` (raw text also lives in `.result`), preserving the schema guarantee.
 */
class ClaudeCliProvider implements LLMProvider {
  readonly id: string;
  private model: string;

  constructor(model = DEFAULT_MODEL) {
    this.model = model;
    this.id = `claude-cli:${model}`;
  }

  async completeJSON<T>(opts: { system?: string; prompt: string; schema: object; maxTokens?: number }): Promise<T> {
    // `maxTokens` has no CLI equivalent — the CLI exposes no --max-tokens flag — so it is
    // intentionally ignored here; the schema + prompt already bound the output.
    const callId = ++callSeq;
    const schemaJson = JSON.stringify(opts.schema);
    const debugFile = LLM_DEBUG
      ? path.join(os.tmpdir(), `codestrata-claude-${process.pid}-${callId}.log`)
      : undefined;
    const args = [
      '-p',
      // Skip all project/user MCP loading — cuts startup cost and the 30s-per-server hang risk;
      // structured output is unaffected (verified). CLI-only flag; no effect on the SDK path.
      '--strict-mcp-config',
      '--output-format', 'json',
      '--json-schema', schemaJson,
      '--model', this.model,
      ...(opts.system ? ['--system-prompt', opts.system] : []),
      // `--debug` enables the CLI's full internal debug stream; `--debug-file` (which also implies
      // debug mode) redirects it to a per-call file. The CLI logs its own activity (MCP, API timing,
      // stalls, retries) but NOT the request/response bodies — those are logged by codestrata below.
      ...(debugFile ? ['--debug', '--debug-file', debugFile] : []),
    ];

    dbg(
      `call #${callId} → model=${this.model} system=${opts.system ? `${opts.system.length}c` : 'none'} ` +
      `prompt=${opts.prompt.length}c schema=${schemaJson.length}c timeout=${LLM_TIMEOUT_MS}ms` +
      (debugFile ? ` debug-file=${debugFile}` : ''),
    );
    // Full request bodies — the CLI's own debug never logs these. Guarded so the concatenation is
    // skipped entirely when debug is off.
    if (LLM_DEBUG) {
      if (opts.system) dbg(`call #${callId} request.system ↓\n${opts.system}`);
      dbg(`call #${callId} request.schema ↓\n${schemaJson}`);
      dbg(`call #${callId} request.prompt ↓\n${opts.prompt}`);
    }

    const { stdout, stderr, code, ms } = await runClaude(args, opts.prompt, { debugFile, label: `#${callId}` });

    dbg(`call #${callId} ← exit=${code} in ${ms}ms (stdout=${stdout.length}c stderr=${stderr.length}c)`);
    const where = debugFile ? ` [debug log: ${debugFile}]` : ' [set CODESTRATA_LLM_DEBUG=1 for a --debug-file]';

    let envelope: ClaudeCliEnvelope;
    try {
      envelope = JSON.parse(stdout) as ClaudeCliEnvelope;
    } catch {
      // Log the raw output so a malformed/truncated response is fully visible, then fail.
      if (LLM_DEBUG) dbg(`call #${callId} response.raw (unparseable) ↓\n${stdout}`);
      const detail = stderr.trim() || stdout.slice(0, 500).trim() || '(no output)';
      throw new Error(`claude CLI: could not parse output (exit ${code}, ${ms}ms): ${detail}${where}`);
    }
    // Full response body — the actual answer the model returned (validated structured output when
    // present, else the raw result text). The CLI's own debug never logs this either.
    if (LLM_DEBUG) {
      const body = envelope.structured_output !== undefined
        ? JSON.stringify(envelope.structured_output, null, 2)
        : (envelope.result ?? '(neither structured_output nor result)');
      dbg(`call #${callId} response (subtype=${envelope.subtype ?? 'n/a'}) ↓\n${body}`);
    }

    // Mirror the SDK's refusal-throw: a non-zero exit or an error/non-success envelope is a failure.
    if (code !== 0 || envelope.is_error || (envelope.subtype && envelope.subtype !== 'success')) {
      const detail = stderr.trim() || envelope.result || 'unknown error';
      throw new Error(`claude CLI failed (exit ${code}, subtype ${envelope.subtype ?? 'n/a'}, ${ms}ms): ${detail}${where}`);
    }

    if (envelope.structured_output !== undefined) {
      return envelope.structured_output as T;
    }
    if (typeof envelope.result === 'string') {
      return JSON.parse(envelope.result) as T;
    }
    throw new Error('claude CLI: response had neither structured_output nor result');
  }
}

/**
 * Spawn `claude` with the prompt written to stdin (prompts run ~16k tokens — stdin avoids argv
 * limits), accumulate stdout/stderr with no buffer cap, and resolve with the exit code. Runs in a
 * neutral cwd (os.tmpdir()) so a target-repo CLAUDE.md is not pulled into context, and enforces a
 * generous timeout.
 */
function runClaude(
  args: string[],
  prompt: string,
  opts: { debugFile?: string; label?: string } = {},
): Promise<{ stdout: string; stderr: string; code: number; ms: number }> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const elapsed = () => Date.now() - started;
    const child = spawn('claude', args, { cwd: os.tmpdir(), stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');

    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };

    const timer = setTimeout(() => {
      finish(() => {
        child.kill('SIGKILL');
        const ms = elapsed();
        const tail = opts.debugFile ? readDebugTail(opts.debugFile) : '';
        dbg(`${opts.label ?? ''} TIMEOUT after ${ms}ms — killed${opts.debugFile ? `; last lines of ${opts.debugFile}:` : ''}`);
        if (tail) dbg(tail);
        reject(new Error(
          `claude CLI timed out after ${ms}ms` +
          (opts.debugFile ? ` (debug log: ${opts.debugFile})` : ' (set CODESTRATA_LLM_DEBUG=1 to capture a --debug-file)') +
          (tail ? `\n--- last debug lines ---\n${tail}` : '') +
          (stderr.trim() ? `\n--- stderr ---\n${stderr.trim()}` : ''),
        ));
      });
    }, LLM_TIMEOUT_MS);

    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => {
      stderr += d;
      if (LLM_DEBUG) process.stderr.write(d as string); // live-stream any stderr the CLI emits
    });
    child.on('error', (err) => finish(() => reject(err)));
    child.on('close', (code) => finish(() => resolve({ stdout, stderr, code: code ?? -1, ms: elapsed() })));

    child.stdin.on('error', () => {}); // ignore EPIPE if the CLI exits before reading all of stdin
    child.stdin.write(prompt);
    child.stdin.end();
  });
}

/** One-time guarded probe: is the `claude` CLI on PATH and runnable? */
let cliAvailable: boolean | undefined;
function claudeCliAvailable(): boolean {
  if (cliAvailable === undefined) {
    try {
      execFileSync('claude', ['--version'], { stdio: 'ignore' });
      cliAvailable = true;
    } catch {
      cliAvailable = false;
    }
  }
  return cliAvailable;
}

/**
 * Build the default provider, or null when no LLM transport is available (deterministic-only mode).
 * Preference chain: the `claude` CLI (subscription, no key) → the SDK (needs ANTHROPIC_API_KEY /
 * ANTHROPIC_AUTH_TOKEN) → null. Set `CODESTRATA_LLM=sdk` to skip the CLI and force the SDK path.
 */
export function createProvider(): LLMProvider | null {
  const forceSdk = process.env.CODESTRATA_LLM === 'sdk';
  if (!forceSdk && claudeCliAvailable()) return new ClaudeCliProvider();
  if (process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN) return new AnthropicProvider();
  return null;
}
