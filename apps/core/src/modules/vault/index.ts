/**
 * Public API of the `vault` module (ENG-T5): the zero-biometric document vault. M-A lands the part every later milestone
 * depends on: the transactional blob-erasure outbox drainer. WF-04, the sandbox client, MRZ and the essay review follow in M-C.
 */
export {
  BlobErasureDrainer,
  DRAIN_BATCH,
  STUCK_AFTER_ATTEMPTS,
  type DrainReport,
} from './infra/blob-erasure-drainer.js';
