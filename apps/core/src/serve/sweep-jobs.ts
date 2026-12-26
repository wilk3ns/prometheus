/**
 * The jobs of one sweep, by the name they carry in the report. The list is the type of the job table in `openCoreRuntime`, so a job cannot be added or dropped without this list
 * changing, and `core-jobs.test.ts` holds the production sweep to all of them.
 */
export const SWEEP_JOB_NAMES = [
  'voicePolicy',
  'voiceReconcile',
  'noAudioRedrive',
  'credentialPurge',
  'tombstonePurge',
  'dueTimers',
  'blueprintRestart',
  'wikiVerifyPrune',
  'vaultRestart',
  'vaultRetention',
  'sweepWatch',
  'settlementAudit',
  'receiptWatch',
  'telegramPurge',
  'telegramSpike',
  'correctionExpiry',
  'opsAlerts',
  'breakers',
  'assertionAudit',
  'curatorRejections',
  'curatorDown',
  'stepUpPurge',
  'scannerSignatures',
  'erasuresExport',
  'telemetryUpkeep',
  'feedbackUpkeep',
  'accountAutoErase',
  'vaultBlobErasure',
] as const;
export type SweepJobName = (typeof SWEEP_JOB_NAMES)[number];
/** The job table of one sweep: every name of `SWEEP_JOB_NAMES`, no other. */
export type SweepJobTable = Readonly<Record<SweepJobName, () => Promise<object>>>;
