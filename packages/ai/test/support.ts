import type { ModelFamily } from '@prometheus/contracts';
import type {
  EmbedResponse,
  GenerateRequest,
  GenerateResponse,
  ModelAdapterPort,
} from '../src/adapters/types.js';

export { MemoryEconomics } from '../src/econ/memory-economics.js';

/** Scripted adapter of one family: answers per call from a queue (or a function). Records every request. */
export class ScriptedAdapter implements ModelAdapterPort {
  readonly provider: string;
  readonly ledgerFamily: ModelFamily;
  readonly requests: GenerateRequest[] = [];

  constructor(
    family: ModelFamily,
    private readonly respond: (req: GenerateRequest) => GenerateResponse,
    readonly piiApproved = false,
  ) {
    this.ledgerFamily = family;
    this.provider = `scripted-${family}`;
  }

  generate(request: GenerateRequest): Promise<GenerateResponse> {
    this.requests.push(request);
    return Promise.resolve(this.respond(request));
  }

  embed(): Promise<EmbedResponse> {
    return Promise.resolve({ kind: 'ERROR', detail: 'not scripted' });
  }
}

export const okJson = (value: unknown, inputTokens = 1_000, outputTokens = 200): GenerateResponse => ({
  kind: 'OK',
  text: JSON.stringify(value),
  inputTokens,
  outputTokens,
});
