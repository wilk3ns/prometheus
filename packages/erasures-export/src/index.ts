/**
 * The export of the erasure ledger (T8 P17.3, ADR-S-T8-08): its file, its rows and its age, in one place for the core that writes and replays it and for the command line that restores. The encryption is
 * the one of a backup, so the command line's backup reads and writes with the same module.
 */
export {
  CHUNK_BYTES,
  DecryptFailed,
  KDF,
  MIN_PASSPHRASE_CHARS,
  SCRYPT_MAXMEM,
  decryptStream,
  deriveKey,
  encryptStream,
  newHeader,
  parseHeader,
  serialiseHeader,
  type BackupKey,
  type Header,
} from './crypto.js';
export {
  parsePayload,
  serialisePayload,
  type ErasuresPayload,
  type LedgerRow,
  type PendingErasure,
} from './payload.js';
export {
  ErasuresExportUnreadable,
  decodeErasures,
  encodeErasures,
  erasuresFileName,
  expiredExports,
  exportsSince,
  readErasuresSince,
  type ErasuresSince,
} from './export-file.js';
export {
  EXPORT_DUE_HOURS,
  EXPORT_STALE_HOURS,
  EXPORT_WARNING_HOURS,
  exportRefusal,
  hoursSince,
} from './age.js';
