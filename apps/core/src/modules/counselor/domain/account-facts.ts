import { canonicalJson } from '@prometheus/kernel';

/**
 * What the counselor may say about the student's own account (the output of the read-only tools `get_applicant_overview` and
 * `get_my_applications_and_checklist`). Every field is an enum, a code, a country code or an ISO date: no name, no e-mail, no document content and
 * no free text, so nothing a student typed can reach the prompt through the facts. Pure.
 */
export type ChecklistState = 'MISSING' | 'NEEDS_REVISION' | 'VALIDATED' | 'WAIVED';

export interface ChecklistFact {
  readonly requirementCode: string;
  readonly mandatory: boolean;
  readonly status: ChecklistState;
  readonly phase: 'SUBMISSION' | 'POST_ADMISSION' | 'ON_ARRIVAL';
  /** ISO date (`YYYY-MM-DD`) or null. */
  readonly dueDate: string | null;
  /** The stored `waiver_reason` code of a WAIVED item (an UPPER_SNAKE code written by the system or staff), else null. */
  readonly waiverReason: string | null;
}

export interface ApplicationFact {
  readonly programId: string;
  readonly admissionSeason: string;
  readonly status: string;
  readonly officialDeadlineDate: string | null;
  readonly checklist: readonly ChecklistFact[];
}

export interface OverviewFact {
  readonly status: string;
  readonly citizenshipCountry: string | null;
  readonly residenceCountry: string | null;
  readonly language: 'az' | 'ru' | 'en';
}

export interface AccountFacts {
  readonly overview: OverviewFact;
  readonly applications: readonly ApplicationFact[];
}

/** The waiver reasons the tool names; any other stored code is a staff decision and reads as `STAFF_DECISION` (a closed set, never the stored text). */
export const WAIVER_REASON_VIEW = ['INSTRUCTION_LANGUAGE_ACCEPTED', 'STAFF_DECISION'] as const;
export type WaiverReasonView = (typeof WAIVER_REASON_VIEW)[number];

export function waiverReasonView(stored: string | null): WaiverReasonView {
  return stored === 'INSTRUCTION_LANGUAGE_ACCEPTED' ? 'INSTRUCTION_LANGUAGE_ACCEPTED' : 'STAFF_DECISION';
}

/**
 * VALIDATED and WAIVED are both SATISFIED: the student owes nothing for the item. A waived item carries its `waiver_reason` enum so the counselor
 * can say WHY, and never "send a translation" for something the programme accepts without one (M-A4 carry).
 */
function checklistView(item: ChecklistFact): Record<string, unknown> {
  const state = item.status === 'VALIDATED' || item.status === 'WAIVED' ? 'SATISFIED' : item.status;
  return {
    code: item.requirementCode,
    state,
    ...(item.status === 'WAIVED' ? { waiver_reason: waiverReasonView(item.waiverReason) } : {}),
    mandatory: item.mandatory,
    phase: item.phase,
    ...(item.dueDate === null ? {} : { due: item.dueDate }),
  };
}

/** The `{{facts}}` of the prompt: canonical JSON of the two tool results. */
export function renderAccountFacts(facts: AccountFacts): string {
  return canonicalJson({
    overview: {
      status: facts.overview.status,
      citizenship: facts.overview.citizenshipCountry,
      residence: facts.overview.residenceCountry,
      language: facts.overview.language,
    },
    applications: facts.applications.map((a) => ({
      program: a.programId,
      season: a.admissionSeason,
      status: a.status,
      ...(a.officialDeadlineDate === null ? {} : { official_deadline: a.officialDeadlineDate }),
      checklist: a.checklist.map(checklistView),
    })),
  });
}

/** Every ISO date the facts state: the dates the counselor may repeat. */
export function accountFactDates(facts: AccountFacts): string[] {
  return facts.applications.flatMap((a) => [
    ...(a.officialDeadlineDate === null ? [] : [a.officialDeadlineDate]),
    ...a.checklist.flatMap((c) => (c.dueDate === null ? [] : [c.dueDate])),
  ]);
}
