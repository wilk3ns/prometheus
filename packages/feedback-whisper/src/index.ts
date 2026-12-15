/**
 * @prometheus/feedback-whisper: the Preact `<FeedbackWhisper />` and the Parent Post-Checkout Pulse, wired to `/api/v1/feedback/*`
 * (ENG-T7 M-0 item 4, docs/11, comm 2026-12-13 U-3). Zero client storage and zero Ember (ENG-T7 1.1); contracts as types only.
 */
export { parentPulseApi, parseEligibility, whisperApi, type ParentPulseApi, type WhisperApi } from './api.js';
export { BANK, BANK_CHIPS, NOTE_MAX_CHARS, NOTE_SOFT_CHARS, PARENT_CHIP_CODES } from './copy.js';
export {
  FeedbackWhisper,
  type FeedbackWhisperProps,
  type WhisperReason,
  type WhisperSubject,
  type WhisperText,
} from './feedback-whisper.js';
export { ParentPulse, type ParentPulseProps } from './parent-pulse.js';
