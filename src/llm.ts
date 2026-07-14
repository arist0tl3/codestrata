import Anthropic from '@anthropic-ai/sdk';

/**
 * Provider-agnostic LLM interface. v0 ships a hosted-Claude implementation (BYO key via
 * ANTHROPIC_API_KEY); routing/local-inference adapters can implement the same interface later.
 * The LLM is used only to name/summarize deterministically-derived clusters — never to change
 * boundaries — so a missing provider degrades gracefully to extracted directory names.
 */
export interface LLMProvider {
  readonly id: string;
  /** Return an object matching `schema`. Implementations must not invent fields. */
  completeJSON<T>(opts: { system?: string; prompt: string; schema: object; maxTokens?: number }): Promise<T>;
}

const DEFAULT_MODEL = process.env.CODESTRATA_MODEL ?? 'claude-opus-4-8';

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

/** Build the default provider, or null when no credentials are configured (deterministic-only mode). */
export function createProvider(): LLMProvider | null {
  if (!process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN) return null;
  return new AnthropicProvider();
}
