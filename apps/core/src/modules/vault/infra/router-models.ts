import { DocVlmResult, EssayReviewResult } from '@prometheus/contracts';
import type { ModelRouter } from '@prometheus/ai';
import type { VlmOutcome } from '../domain/document-judge.js';
import type { DocVlmPort, EssayModelPort } from '../app/ports.js';

/**
 * The only two places the vault talks to a model: through the Model Router, which enforces the route policy (Flash / Mini only,
 * APPLICANT_PII on EU endpoints only, no tools, per-call USD cap) and ledgers every attempt. The parsed output is returned as
 * untrusted data for the deterministic judge / validators; a refusal, timeout or schema failure is a typed outcome, never a throw.
 */
export class RouterDocVlm implements DocVlmPort {
  constructor(private readonly router: ModelRouter) {}

  async read(args: Parameters<DocVlmPort['read']>[0]): Promise<VlmOutcome> {
    const r = await this.router.generate({
      route: 'RTE-doc.vlm',
      dataClass: 'APPLICANT_PII',
      idempotencyKey: args.idempotencyKey,
      vars: { declared_class: args.declaredClass, slot: args.slot },
      images: args.images,
      schema: DocVlmResult,
      schemaName: 'doc_vlm',
    });
    if (r.ok) return { kind: 'RESULT', result: r.value };
    return {
      kind: 'UNAVAILABLE',
      reason: r.outcome === 'SCHEMA_INVALID' ? 'VLM_OUTPUT_INVALID' : 'VLM_UNAVAILABLE',
    };
  }
}

export class RouterEssayModel implements EssayModelPort {
  constructor(private readonly router: ModelRouter) {}

  async review(args: Parameters<EssayModelPort['review']>[0]) {
    const r = await this.router.generate({
      route: 'RTE-essay.review',
      dataClass: 'APPLICANT_PII',
      idempotencyKey: args.idempotencyKey,
      vars: { programme: args.programme },
      untrusted: [{ kind: 'pdf', url: 'draft', text: args.draft }],
      schema: EssayReviewResult,
      schemaName: 'essay_review',
    });
    return r.ok
      ? ({ kind: 'RESULT', result: r.value } as const)
      : ({ kind: 'UNAVAILABLE', detail: r.outcome } as const);
  }
}
