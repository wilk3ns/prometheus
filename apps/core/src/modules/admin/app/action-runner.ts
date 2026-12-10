import { ApiError, type WebAuthnAssertion } from '@prometheus/contracts';
import type { WebAuthnVerifierPort } from '@prometheus/infra-ports';
import type { IdGen } from '@prometheus/kernel';
import { cleanAudit, type AuditDraft } from '../domain/audit.js';
import type { AdminRouteDef } from '../domain/permissions.js';
import { challengeSha256, clientChallengeOf, payloadSha256 } from '../domain/step-up.js';
import type { AdminPrincipal, AdminStore, AdminTx } from './ports.js';

export interface ActionRunnerDeps {
  readonly store: AdminStore;
  readonly verifier: WebAuthnVerifierPort;
  readonly ids: IdGen;
  readonly rpId: string;
  readonly origin: string;
  readonly ipHmac: (ip: string | undefined) => string;
}

/** What a mutation's work returns: the response body and the audit entry that must commit with it. */
export interface ActionOutcome<T> {
  readonly result: T;
  readonly audit: AuditDraft;
}

export interface StepUpInput {
  readonly payload: Readonly<Record<string, unknown>>;
  readonly assertion: WebAuthnAssertion;
}

const refused = (): ApiError => new ApiError('STEP_UP_REQUIRED', 'step-up assertion refused');

/**
 * The ONLY way an admin mutation runs (ENG-T6 section 6 item 1). One transaction on the `ops_api` login holds, in this order: the step-up
 * verification (when the route binds one), the action itself, and the append-only audit row. A refused step-up, a failing action or a draft that
 * cannot be written clean (`AuditPiiError`) rolls ALL of it back: the challenge stays unconsumed only because nothing committed, the counter does
 * not move, and no half-audited change exists.
 *
 * The step-up is verified solely from `ops.admin_credential` (SELECT) and the counter is advanced solely by the migrator-owned
 * `ops.fn_advance_credential_counter`; this module holds no other write path to a credential.
 */
export class AdminActionRunner {
  constructor(private readonly d: ActionRunnerDeps) {}

  async run<T>(
    principal: AdminPrincipal,
    route: Pick<AdminRouteDef, 'stepUp'>,
    ctx: { readonly ip: string | undefined; readonly pathParams: Readonly<Record<string, string>> },
    stepUp: StepUpInput | undefined,
    work: (tx: AdminTx) => Promise<ActionOutcome<T>>,
  ): Promise<T> {
    const binding = route.stepUp;
    if (binding !== undefined) {
      if (stepUp === undefined) throw new ApiError('STEP_UP_REQUIRED');
      // the signature is for ONE target: a payload that names another is refused before anything is consumed
      if (stepUp.payload[binding.targetField] !== ctx.pathParams[binding.targetParam])
        throw new ApiError('VALIDATION_FAILED', `payload.${binding.targetField} must equal the path`);
    }
    return this.d.store.transaction(async (tx) => {
      const stepUpSha =
        binding === undefined || stepUp === undefined
          ? null
          : await this.verifyStepUp(tx, principal, binding.actionType, stepUp);
      const { result, audit } = await work(tx);
      await tx.insertAudit({
        ...cleanAudit(audit),
        eventUuid: this.d.ids.next(),
        adminId: principal.adminId,
        adminRole: principal.role,
        stepUpChallengeSha256: stepUpSha,
        ipHmac: this.d.ipHmac(ctx.ip),
      });
      return result;
    });
  }

  private async verifyStepUp(
    tx: AdminTx,
    principal: AdminPrincipal,
    actionType: string,
    stepUp: StepUpInput,
  ): Promise<string> {
    const presented = clientChallengeOf(stepUp.assertion.response.clientDataJSON);
    if (presented === undefined) throw refused();
    const sha = challengeSha256(presented);
    const challenge = await tx.lockChallenge(sha, 'STEP_UP');
    if (
      challenge === undefined ||
      challenge.adminId !== principal.adminId ||
      challenge.actionType !== actionType ||
      challenge.payloadSha256 !== payloadSha256(stepUp.payload)
    )
      throw refused();
    const credential = await tx.findCredential(stepUp.assertion.id);
    if (
      credential === undefined ||
      credential.revoked ||
      !credential.adminActive ||
      credential.adminId !== principal.adminId
    )
      throw refused();
    const verdict = await this.d.verifier.verifyAuthentication({
      assertion: stepUp.assertion,
      isExpectedChallenge: (c) => challengeSha256(c) === sha,
      origin: this.d.origin,
      rpId: this.d.rpId,
      credential: {
        credentialId: credential.credentialId,
        publicKeyCose: credential.publicKeyCose,
        signCount: credential.signCount,
        transports: credential.transports,
      },
    });
    if (!verdict.verified || !(await tx.advanceCounter(credential.credentialId, verdict.newSignCount)))
      throw refused();
    await tx.consumeChallenge(sha);
    return sha;
  }
}
