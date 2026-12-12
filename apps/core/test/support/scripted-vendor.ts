import type { GenerateRequest, GenerateResponse, ModelAdapterPort } from '@prometheus/ai';

/** A vendor endpoint of one family that answers from a queue (or errors / stalls), like a live model would. */
export class Vendor implements ModelAdapterPort {
  readonly provider: string;
  readonly piiApproved = true;
  readonly requests: GenerateRequest[] = [];
  queue: Array<GenerateResponse | (() => Promise<GenerateResponse>)> = [];
  constructor(readonly ledgerFamily: 'openai-gpt' | 'google-gemini') {
    this.provider = `it-${ledgerFamily}`;
  }
  async generate(request: GenerateRequest): Promise<GenerateResponse> {
    this.requests.push(request);
    const next = this.queue.shift();
    if (next === undefined) return { kind: 'ERROR', detail: 'unscripted' };
    return typeof next === 'function' ? next() : next;
  }
  embed(): Promise<never> {
    return Promise.reject(new Error('not scripted'));
  }
}

/** A counselor answer as the model returns it (the router parses it against the counselor schema). */
export const said = (
  reply: string,
  flags: { needs_human?: boolean; wiki_contradiction?: boolean } = {},
): GenerateResponse => ({
  kind: 'OK',
  text: JSON.stringify({ reply, needs_human: false, wiki_contradiction: false, ...flags }),
  inputTokens: 1_500,
  outputTokens: 120,
});
