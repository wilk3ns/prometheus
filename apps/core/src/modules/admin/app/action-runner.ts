import { ApiError, type WebAuthnAssertion } from '@prometheus/contracts';
import type { RateLimitPort, WebAuthnVerifierPort } from '@prometheus/infra-ports';
import { challengeSha256, clientChallengeOf, payloadSha256, type IdGen } from '@prometheus/kernel';
import { AuditPiiError, cleanAudit, type AuditDraft } from '../domain/audit.js';
import { resolveAction, type AdminRouteDef, type Disclosure } from '../domain/permissions.js';
import type { DbDisagreementCode, SecurityEventSink, StepUpRefusal } from '../domain/security-event.js';
import type { AdminPrincipal, AdminReadTx, AdminStore, AdminTx, StepUpProof } from './ports.js';

export interface ActionRunnerDeps {
  readonly store: AdminStore;
  readonly verifier: WebAuthnVerifierPort;
  readonly rateLimit: RateLimitPort;
  readonly events: SecurityEventSink;
  readonly ids: IdGen;
  readonly rpId: string;
  readonly origin: string;
  readonly ipHmac: (ip: string | undefined) => string;
  /** How long a step-up waits for the core's verification (default {@link STEP_UP_WAIT}). */
  readonly stepUpWait?: StepUpWait;
}

export interface StepUpWait {
  readonly timeoutMs: number;
  readonly pollMs: number;
}

/** The core looks every 250 ms; a step-up it has not confirmed after 5 s is refused. */
export const STEP_UP_WAIT: StepUpWait = { timeoutMs: 5_000, pollMs: 100 };

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The post-commit hook of an action: its failure is a log line (the error NAME only), never the request's failure. */
function runAfterCommit(hook: (() => void) | undefined): void {
  if (hook === undefined) return;
  try {
    hook();
  } catch (error) {
    console.error(
      JSON.stringify({
        event: 'ADMIN_AFTER_COMMIT_FAILED',
        error: error instanceof Error ? error.name : 'unknown',
      }),
    );
  }
}

/** What a mutation's work returns: the response body and the audit entry that must commit with it. */
export interface ActionOutcome<T> {
  readonly result: T;
  readonly audit: AuditDraft;
  /**
   * Told AFTER the transaction committed, never inside it: a fire-and-forget consequence that is not part of the change (the funnel's analytics event). It runs only for the attempt that
   * committed (a retried transaction discards the earlier attempts' hooks), and a throw is logged by name and never changes the answer, the audit row or the state.
   */
  readonly afterCommit?: () => void;
}

export interface StepUpInput {
  /**
   * `parsed.data` of the action's strict schema in `STEP_UP_ACTIONS` (the registration parsed it before this runs). The hash of what was signed and the
   * hash of what is stored are both taken over THIS value (C2a-11), so a schema that ever normalises cannot make them diverge.
   */
  readonly payload: Readonly<Record<string, unknown>>;
  readonly assertion: WebAuthnAssertion;
}

/** A refused step-up: the same 403 whatever the reason; the reason goes to the security event, never to the caller. */
export class StepUpRefusedError extends ApiError {
  constructor(
    readonly reason: StepUpRefusal,
    /** Set when the database refused what the verifier had accepted: a second, P1 event. */
    readonly dbDisagreement?: DbDisagreementCode,
  ) {
    super('STEP_UP_REQUIRED', 'step-up assertion refused');
  }
}

/** The signature is for ONE target: a payload that names another is refused before anything is consumed (and before any pre-transaction gathering). */
export function assertTargetsBound(
  binding: NonNullable<AdminRouteDef['stepUp']>,
  payload: Readonly<Record<string, unknown>>,
  pathParams: Readonly<Record<string, string>>,
): void {
  for (const target of binding.targets)
    if (payload[target.field] !== pathParams[target.param])
      throw new ApiError('VALIDATION_FAILED', `payload.${target.field} must equal the path`);
}

/**
 * Proof that the per-admin mutation throttle was applied to THIS request. Only `AdminActionRunner.admit` issues one and `run` demands one, so a mutation cannot reach the
 * transaction (and the route table cannot reach its pre-transaction vendor `gather`) without having been counted.
 */
export class MutationAdmission {
  /** Private: a structurally identical object literal does not satisfy the type. */
  private readonly admitted = true;

  /** Read by `run`, which refuses anything but an issued admission. */
  get proof(): boolean {
    return this.admitted;
  }
}

/** Mutations per admin per minute: a runaway script or a stolen session cannot drain a queue (reviewer M-C1 C1 M-3). */
export const MUTATIONS_PER_MINUTE = 30;

/**
 * The ONLY way an admin mutation runs (ENG-T6 section 6 item 1). One transaction on the `ops_api` login holds, in this order: the step-up
 * verification (when the route binds one), the action itself, and the append-only audit row. A refused step-up, a failing action or a draft that
 * cannot be written clean (`AuditPiiError`) rolls ALL of it back: the challenge stays unconsumed only because nothing committed, the counter does
 * not move, and no half-audited change exists.
 *
 * BEFORE that transaction, and holding neither a transaction nor a lock, the assertion is checked, handed to the core (another process, another login) and its verification awaited (T8 P13b): the
 * database refuses to consume a step-up the core has not passed, so this process alone cannot approve anything. No answer in time is a refusal that has consumed nothing.
 *
 * The step-up is verified from `ops.admin_credential` (SELECT); the signature is checked here, and the challenge is consumed (and the counter advanced) solely by
 * the migrator-owned `ops.consume_webauthn_challenge`, which re-checks the challenge, the credential, the live capability and the structure of the assertion
 * and keeps it write-once. This module holds no other write path to a credential or a challenge.
 */
export class AdminActionRunner {
  constructor(private readonly d: ActionRunnerDeps) {}

  /**
   * The first thing a mutation request does after its role gate and body validation, and BEFORE any pre-transaction work (the settlement route's Stripe `gather`): count the
   * request against the admin's budget. Past it the answer is 429 and nothing downstream, vendor reads included, runs (architect PR review C2 finding 1).
   */
  async admit(principal: AdminPrincipal): Promise<MutationAdmission> {
    const rate = await this.d.rateLimit.hit(`ops:mutation:${principal.adminId}`, MUTATIONS_PER_MINUTE, 60);
    if (!rate.allowed) {
      this.d.events.record({ kind: 'MUTATION_THROTTLED' });
      throw new ApiError('RATE_LIMITED', undefined, { retryAfterSeconds: rate.retryAfterSeconds });
    }
    return new MutationAdmission();
  }

  async run<T>(
    admission: MutationAdmission,
    principal: AdminPrincipal,
    route: Pick<AdminRouteDef, 'stepUp'>,
    ctx: { readonly ip: string | undefined; readonly pathParams: Readonly<Record<string, string>> },
    stepUp: StepUpInput | undefined,
    work: (tx: AdminTx, proof: StepUpProof | undefined) => Promise<ActionOutcome<T>>,
  ): Promise<T> {
    if (!admission.proof) throw new ApiError('INTERNAL');
    const binding = route.stepUp;
    if (binding !== undefined) {
      if (stepUp === undefined) throw new ApiError('STEP_UP_REQUIRED');
      assertTargetsBound(binding, stepUp.payload, ctx.pathParams);
    }
    try {
      if (binding !== undefined && stepUp !== undefined)
        await this.confirmedByCore(principal, resolveAction(binding, ctx.pathParams), stepUp);
      return await this.inTransaction(principal, route, ctx, stepUp, work);
    } catch (error) {
      this.recordRefusal(error, binding, ctx.pathParams);
      throw error;
    }
  }

  /**
   * The step-up of a route that must read a vendor BEFORE its transaction (the settlement `gather`): the assertion is verified here, cryptographically and against the stored challenge (it exists, is
   * unspent, unexpired, bound to this admin, this action and this payload; the credential is live; the signature and the counter check out), and NOTHING is consumed. A forged, replayed or expired proof
   * therefore costs the vendor no call at all; the consume stays in the action's own transaction (`verifyStepUp`), which verifies again. The read transaction is closed before the vendor is asked.
   */
  async precheckStepUp(
    principal: AdminPrincipal,
    route: Pick<AdminRouteDef, 'stepUp'>,
    ctx: { readonly pathParams: Readonly<Record<string, string>> },
    stepUp: StepUpInput,
  ): Promise<void> {
    const binding = route.stepUp;
    if (binding === undefined) throw new ApiError('INTERNAL');
    assertTargetsBound(binding, stepUp.payload, ctx.pathParams);
    try {
      await this.d.store.atomically((tx) =>
        this.verifyAssertion(tx, principal, resolveAction(binding, ctx.pathParams), stepUp),
      );
    } catch (error) {
      this.recordRefusal(error, binding, ctx.pathParams);
      throw error;
    }
  }

  /** Only an assertion that holds HERE is submitted, so one the core refuses is an incident and not a typing error. */
  private async confirmedByCore(
    principal: AdminPrincipal,
    actionType: string,
    stepUp: StepUpInput,
  ): Promise<void> {
    const { sha, credentialId } = await this.d.store.atomically((tx) =>
      this.verifyAssertion(tx, principal, actionType, stepUp),
    );
    const submission = { challengeSha256: sha, credentialIdB64u: credentialId, assertion: stepUp.assertion };
    if (!(await this.d.store.submitStepUp(submission)))
      throw new StepUpRefusedError('CHALLENGE_UNKNOWN_OR_SPENT');
    const { timeoutMs, pollMs } = this.d.stepUpWait ?? STEP_UP_WAIT;
    const deadline = performance.now() + timeoutMs;
    for (;;) {
      const verdict = await this.d.store.stepUpVerdict(submission);
      if (verdict === 'PASS') return;
      if (verdict === 'FAIL' || performance.now() >= deadline)
        throw new StepUpRefusedError('NOT_VERIFIED_BY_CORE');
      await pause(pollMs);
    }
  }

  private recordRefusal(
    error: unknown,
    binding: AdminRouteDef['stepUp'],
    pathParams: Readonly<Record<string, string>>,
  ): void {
    if (!(error instanceof StepUpRefusedError) || binding === undefined) return;
    const action = resolveAction(binding, pathParams);
    this.d.events.record({ kind: 'STEP_UP_REFUSED', reason: error.reason, action });
    if (error.dbDisagreement !== undefined)
      this.d.events.record({ kind: 'STEP_UP_DB_TS_DISAGREE', action, code: error.dbDisagreement });
  }

  /** The read-side twin of `run`: one transaction, the query, and the audit row when the route's `readAudit` calls for one. */
  async read<T>(
    principal: AdminPrincipal,
    route: Pick<AdminRouteDef, 'readAudit'>,
    ctx: { readonly ip: string | undefined; readonly disclosure: Disclosure },
    query: (tx: AdminReadTx) => Promise<{ readonly result: T; readonly audit?: AuditDraft }>,
  ): Promise<T> {
    return this.d.store.atomically(async (tx) => {
      const { result, audit } = await query(tx);
      const audited =
        route.readAudit === 'ALWAYS' || (route.readAudit === 'FULL_ONLY' && ctx.disclosure === 'FULL');
      if (audited && audit === undefined) throw new AuditPiiError('an audited read produced no audit draft');
      if (audited && audit !== undefined)
        await tx.insertAudit({
          ...cleanAudit(audit),
          eventUuid: this.d.ids.next(),
          adminId: principal.adminId,
          adminRole: principal.role,
          stepUpChallengeSha256: null,
          ipHmac: this.d.ipHmac(ctx.ip),
        });
      return result;
    });
  }

  private inTransaction<T>(
    principal: AdminPrincipal,
    route: Pick<AdminRouteDef, 'stepUp'>,
    ctx: { readonly ip: string | undefined; readonly pathParams: Readonly<Record<string, string>> },
    stepUp: StepUpInput | undefined,
    work: (tx: AdminTx, proof: StepUpProof | undefined) => Promise<ActionOutcome<T>>,
  ): Promise<T> {
    const binding = route.stepUp;
    let afterCommit: (() => void) | undefined;
    return this.d.store
      .atomically(async (tx) => {
        afterCommit = undefined;
        const proof =
          binding === undefined || stepUp === undefined
            ? undefined
            : await this.verifyStepUp(tx, principal, resolveAction(binding, ctx.pathParams), stepUp);
        const outcome = await work(tx, proof);
        const { result, audit } = outcome;
        afterCommit = outcome.afterCommit;
        await tx.insertAudit({
          ...cleanAudit(audit),
          eventUuid: this.d.ids.next(),
          adminId: principal.adminId,
          adminRole: principal.role,
          stepUpChallengeSha256: proof?.challengeSha256 ?? null,
          ipHmac: this.d.ipHmac(ctx.ip),
        });
        return result;
      })
      .then((result) => {
        runAfterCommit(afterCommit);
        return result;
      });
  }

  /** Everything about the assertion that can be checked without spending it. */
  private async verifyAssertion(
    tx: AdminTx,
    principal: AdminPrincipal,
    actionType: string,
    stepUp: StepUpInput,
  ): Promise<{
    readonly sha: string;
    readonly credentialId: string;
    readonly newSignCount: number;
  }> {
    const presented = clientChallengeOf(stepUp.assertion.response.clientDataJSON);
    if (presented === undefined) throw new StepUpRefusedError('MALFORMED_ASSERTION');
    const sha = challengeSha256(presented);
    const challenge = await tx.readChallenge(sha, 'STEP_UP');
    if (challenge === undefined) throw new StepUpRefusedError('CHALLENGE_UNKNOWN_OR_SPENT');
    if (
      challenge.adminId !== principal.adminId ||
      challenge.actionType !== actionType ||
      challenge.payloadSha256 !== payloadSha256(stepUp.payload)
    )
      throw new StepUpRefusedError('CHALLENGE_NOT_BOUND_TO_ACTION');
    const credential = await tx.findCredential(stepUp.assertion.id);
    if (
      credential === undefined ||
      credential.revoked ||
      !credential.adminActive ||
      credential.adminId !== principal.adminId
    )
      throw new StepUpRefusedError('CREDENTIAL_NOT_USABLE');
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
    if (!verdict.verified) throw new StepUpRefusedError('ASSERTION_INVALID');
    return { sha, credentialId: credential.credentialId, newSignCount: verdict.newSignCount };
  }

  private async verifyStepUp(
    tx: AdminTx,
    principal: AdminPrincipal,
    actionType: string,
    stepUp: StepUpInput,
  ): Promise<StepUpProof> {
    const { sha, credentialId, newSignCount } = await this.verifyAssertion(tx, principal, actionType, stepUp);
    const consumed = await tx.consumeChallenge({
      challengeSha256: sha,
      purpose: 'STEP_UP',
      adminId: principal.adminId,
      credentialIdB64u: credentialId,
      newSignCount,
      assertion: stepUp.assertion,
    });
    if (!consumed.consumed) throw new StepUpRefusedError(consumed.refusal, consumed.dbDisagreement);
    return {
      challengeSha256: sha,
      credentialIdB64u: credentialId,
      assertedSignCount: newSignCount,
      assertion: stepUp.assertion,
    };
  }
}
