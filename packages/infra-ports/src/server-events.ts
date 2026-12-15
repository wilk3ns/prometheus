import type { FunnelServerEventName } from '@prometheus/contracts';

/**
 * ServerEventPort: a module tells the analytics engine that one of the server-authoritative funnel steps just happened (account registered, intake completed, match shortlisted, order paid,
 * Stage 6 pack ready, portal submitted). Fire and forget, AFTER the commit that made the step true: an analytics failure never changes an answer, a payment or a state, and the engine honours
 * the applicant's opt-out. Properties are enum tokens only (never text, never an id).
 */
export interface ServerEventPort {
  emit(
    applicantId: string,
    name: FunnelServerEventName,
    props?: Readonly<Record<string, string | number | boolean>>,
  ): void;
}
