import type { ModelAdapterPort } from '@prometheus/ai';
import type { ModelFamily } from '@prometheus/contracts';

/**
 * Counts what really reaches a model endpoint. "0 health items sent to a model" is measured here, at the last port before the vendor,
 * not from what the pipeline says it did.
 */
export class ModelCallObserver {
  private readonly models = new Set<string>();
  private sent = 0;

  constructor(private readonly inner: Readonly<Record<ModelFamily, ModelAdapterPort>>) {}

  get calls(): number {
    return this.sent;
  }

  get modelIds(): string[] {
    return [...this.models].sort();
  }

  get adapters(): Readonly<Record<ModelFamily, ModelAdapterPort>> {
    return {
      'openai-gpt': this.observe(this.inner['openai-gpt']),
      'google-gemini': this.observe(this.inner['google-gemini']),
    };
  }

  private observe(adapter: ModelAdapterPort): ModelAdapterPort {
    const note = (model: string): void => {
      this.sent += 1;
      this.models.add(adapter.ledgerFamily === 'replay' ? `replay:${model}` : model);
    };
    return {
      provider: adapter.provider,
      ledgerFamily: adapter.ledgerFamily,
      piiApproved: adapter.piiApproved,
      generate: (request) => (note(request.model), adapter.generate(request)),
      embed: (request) => (note(request.model), adapter.embed(request)),
    };
  }
}
