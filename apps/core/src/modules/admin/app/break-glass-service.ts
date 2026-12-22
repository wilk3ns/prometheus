import { ApiError, BREAK_GLASS_TTL_SECONDS, type STEP_UP_ACTIONS } from '@prometheus/contracts';
import { pgErrorCode } from '@prometheus/db';
import { BlobMimeForbiddenError, type VaultBlobReaderPort } from '@prometheus/infra-ports';
import type { IdGen } from '@prometheus/kernel';
import type { z } from 'zod';
import { auditState, type AuditDraft } from '../domain/audit.js';
import { documentDownloadName, readLinkTtlSeconds } from './document-link.js';
import { presentIdentity } from '../domain/masking.js';
import type { ActionOutcome } from './action-runner.js';
import { withStepUpRefusal } from './db-refusal.js';
import type { AdminPrincipal, AdminReadTx, AdminTx, StepUpProof } from './ports.js';
import {
  ART9_ROLES,
  type Applicant360ReadPort,
  type BreakGlassPort,
  type DocumentOpsPort,
  type LiveGrant,
} from './resolution-ports.js';

type RevealPayload = z.output<(typeof STEP_UP_ACTIONS)['BREAK_GLASS_APPLICANT_PII']['payload']>;
type OpenDocumentPayload = z.output<(typeof STEP_UP_ACTIONS)['BREAK_GLASS_DOCUMENT']['payload']>;

/** What a grant answers: its id and the instant it ends (the database's, <= 300 s after it began). */
interface GrantView {
  readonly grant_id: string;
  readonly expires_at: string;
}
const grantView = (id: string, expiresAt: Date): GrantView => ({
  grant_id: id,
  expires_at: expiresAt.toISOString(),
});

/** The grant row's own trigger refuses a role outside lock L3 with this message; it is a 403 and not a 500. */
async function withBreakGlassRole<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await withStepUpRefusal(work);
  } catch (error) {
    if (
      pgErrorCode(error) === '42501' &&
      error instanceof Error &&
      error.message.includes('BREAK_GLASS_ROLE')
    )
      throw new ApiError('FORBIDDEN');
    throw error;
  }
}

/**
 * The two break-glass openings (docs/08 sections 2 and 4; ENG-T6 section 6 M3): a SUPER_ADMIN or OPS_MANAGER names a student's PII or one document and a reason of 20 or more
 * characters, signs it with a passkey, and a grant lives 300 seconds, never extended. The grant is a row (`ops.break_glass_grant`); its guard trigger re-proves the step-up
 * in the database, and the table's CHECK caps the lifetime. The student's data is not returned here: the 360 view and the document read consult the grant.
 */
export class BreakGlassService {
  constructor(
    private readonly grants: BreakGlassPort,
    private readonly ids: IdGen,
  ) {}

  revealApplicantPii(
    tx: AdminTx,
    principal: AdminPrincipal,
    proof: StepUpProof,
    p: RevealPayload,
  ): Promise<ActionOutcome<GrantView & { ttl_seconds: number }>> {
    return withBreakGlassRole(async () => {
      const out = await this.grants.open(tx.scope, {
        id: this.ids.next(),
        adminId: principal.adminId,
        challengeSha256: proof.challengeSha256,
        reason: p.reason,
        target: { kind: 'APPLICANT_PII', applicantId: p.applicant_id },
      });
      if (out.kind === 'TARGET_NOT_FOUND') throw new ApiError('NOT_FOUND');
      return {
        result: { ...grantView(out.grant.id, out.grant.expiresAt), ttl_seconds: BREAK_GLASS_TTL_SECONDS },
        audit: {
          action: 'BREAK_GLASS_APPLICANT_PII',
          targetType: 'APPLICANT',
          targetId: p.applicant_id,
          after: auditState({ grant_id: out.grant.id, expires_at: out.grant.expiresAt.toISOString() }),
          reason: p.reason,
        },
      };
    });
  }

  openDocument(
    tx: AdminTx,
    principal: AdminPrincipal,
    proof: StepUpProof,
    p: OpenDocumentPayload,
  ): Promise<ActionOutcome<GrantView & { ttl_seconds: number }>> {
    return withBreakGlassRole(async () => {
      const out = await this.grants.open(tx.scope, {
        id: this.ids.next(),
        adminId: principal.adminId,
        challengeSha256: proof.challengeSha256,
        reason: p.reason,
        target: { kind: 'DOCUMENT', documentId: p.document_id },
      });
      if (out.kind === 'TARGET_NOT_FOUND') throw new ApiError('NOT_FOUND');
      return {
        result: { ...grantView(out.grant.id, out.grant.expiresAt), ttl_seconds: BREAK_GLASS_TTL_SECONDS },
        audit: {
          action: 'BREAK_GLASS_DOCUMENT',
          targetType: 'DOCUMENT',
          targetId: p.document_id,
          after: auditState({ grant_id: out.grant.id, expires_at: out.grant.expiresAt.toISOString() }),
          reason: p.reason,
        },
      };
    });
  }
}

/**
 * `GET /admin/applicants/:applicantId/360` (docs/08 Module 3, ENG-T6 section 6 M3): the student's whole file, MASKED by default. Only a live APPLICANT_PII grant of THIS
 * admin on THIS applicant lifts the mask, and only for the roles of lock L3 (a Student Support agent can never hold one; the check here is the second wall). Every view
 * writes an audit row that says whether it was masked (a boolean: the row never holds the data).
 */
export class Applicant360Service {
  constructor(
    private readonly view: Applicant360ReadPort,
    private readonly now: () => Date,
  ) {}

  async read(
    tx: AdminReadTx,
    principal: AdminPrincipal,
    applicantId: string,
    grant: LiveGrant | undefined,
  ): Promise<{ readonly result: unknown; readonly audit: AuditDraft }> {
    const facts = await this.view.read(tx.scope, applicantId);
    if (facts === undefined) throw new ApiError('NOT_FOUND');
    const unmasked = grant !== undefined && ART9_ROLES.includes(principal.role);
    return {
      result: {
        applicant_id: applicantId,
        masked: !unmasked,
        ...(unmasked && grant !== undefined
          ? {
              grant_expires_at: grant.expiresAt.toISOString(),
              // R7 M-14: how long the live grant has left, by the server's clock (never negative)
              grant_remaining_ms: Math.max(0, grant.expiresAt.getTime() - this.now().getTime()),
            }
          : {}),
        identity: presentIdentity(facts.identity, unmasked),
        profile: {
          status: facts.profile.status,
          citizenship_country: facts.profile.citizenshipCountry,
          residence_country: facts.profile.residenceCountry,
          preferred_language: facts.profile.preferredLanguage,
          preferred_channel: facts.profile.preferredChannel,
          profile_version: facts.profile.profileVersion,
          minor_notice_ack_at: facts.profile.minorNoticeAckAt?.toISOString() ?? null,
          minor_notice_copy_sha256: facts.profile.minorNoticeCopySha256,
          telegram_linked: facts.profile.telegramLinked,
          created_at: facts.profile.createdAt.toISOString(),
        },
        applications: facts.applications.map((a) => ({
          id: a.id,
          program_id: a.programId,
          admission_season: a.admissionSeason,
          status: a.status,
          official_deadline_at: a.officialDeadlineAt?.toISOString() ?? null,
          submitted_at: a.submittedAt?.toISOString() ?? null,
          checklist: a.checklist.map((c) => ({
            id: c.id,
            requirement_code: c.requirementCode,
            is_mandatory: c.isMandatory,
            status: c.status,
            linked_document_id: c.linkedDocumentId,
          })),
        })),
        documents: facts.documents.map((d) => ({
          id: d.id,
          document_type: d.documentType,
          validation_status: d.validationStatus,
          reason_codes: d.reasonCodes,
          mime: d.mime,
          size_bytes: d.sizeBytes,
          created_at: d.createdAt.toISOString(),
          art9: d.art9,
        })),
        thread:
          facts.thread === null
            ? null
            : {
                human_takeover_active: facts.thread.humanTakeoverActive,
                takeover_reason_code: facts.thread.takeoverReasonCode,
                messages: facts.thread.messages.map((m) => ({
                  id: m.id,
                  direction: m.direction,
                  channel: m.channel,
                  content: m.contentScrubbed,
                  created_at: m.createdAt.toISOString(),
                })),
              },
      },
      audit: {
        action: 'APPLICANT_360_VIEWED',
        targetType: 'APPLICANT',
        targetId: applicantId,
        after: auditState({ unmasked }),
        reason: unmasked ? 'student 360 view under a live break-glass grant' : 'student 360 view, masked',
      },
    };
  }
}

/**
 * `GET /admin/documents/:docId/break-glass` (docs/08 section 4): the document's facts and a short-lived read link, for the admin who holds a LIVE grant on it (the table's
 * `grant: REQUIRED` refused anyone else with BREAK_GLASS_REQUIRED before this runs). The link never outlives the grant: it lives `min(60, seconds left on the grant)` seconds, and a grant with less
 * than 5 left gets no link (open a new one). HTML and SVG are never linked (`BLOB_MIME_FORBIDDEN`).
 */
export class DocumentBreakGlassService {
  constructor(
    private readonly documents: DocumentOpsPort,
    private readonly links: VaultBlobReaderPort | undefined,
    private readonly now: () => Date,
  ) {}

  async read(
    tx: AdminReadTx,
    documentId: string,
    grant: LiveGrant | undefined,
  ): Promise<{ readonly result: unknown; readonly audit: AuditDraft }> {
    if (grant === undefined) throw new ApiError('BREAK_GLASS_REQUIRED');
    const doc = await this.documents.facts(tx.scope, documentId);
    if (doc === undefined) throw new ApiError('NOT_FOUND');
    const url =
      this.links === undefined || doc.cleanKey === null
        ? null
        : await this.link(this.links, grant, { id: doc.id, cleanKey: doc.cleanKey, mime: doc.mime });
    return {
      result: {
        document_id: doc.id,
        applicant_id: doc.applicantId,
        document_type: doc.documentType,
        validation_status: doc.validationStatus,
        reason_codes: doc.reasonCodes,
        mime: doc.mime,
        size_bytes: doc.sizeBytes,
        pades_present: doc.padesPresent,
        art9: doc.art9,
        grant_expires_at: grant.expiresAt.toISOString(),
        download_url: url,
      },
      audit: {
        action: 'BREAK_GLASS_DOCUMENT_READ',
        targetType: 'DOCUMENT',
        targetId: documentId,
        after: auditState({
          validation_status: doc.validationStatus,
          art9: doc.art9,
          link_issued: url !== null,
        }),
        reason: 'document read under a live break-glass grant',
      },
    };
  }

  private async link(
    reader: VaultBlobReaderPort,
    grant: LiveGrant,
    doc: { readonly id: string; readonly cleanKey: string; readonly mime: string },
  ): Promise<string> {
    const ttlSeconds = readLinkTtlSeconds(grant.expiresAt, this.now());
    if (ttlSeconds === undefined) throw new ApiError('BREAK_GLASS_REQUIRED');
    try {
      return await reader.readLink({
        key: doc.cleanKey,
        ttlSeconds,
        filename: documentDownloadName(doc.id, doc.mime),
        mime: doc.mime,
      });
    } catch (error) {
      if (error instanceof BlobMimeForbiddenError) throw new ApiError('BLOB_MIME_FORBIDDEN');
      throw error;
    }
  }
}
