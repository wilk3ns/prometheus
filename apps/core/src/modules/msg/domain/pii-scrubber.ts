/**
 * The pre-database text PII scrubber moved to the kernel (T6 M-B2): the feedback comment scrubber and the telemetry zero-PII assertion use the
 * very same identifier redaction. This module keeps the msg module's import path.
 */
export { scrubText, luhnValid, type ScrubResult } from '@prometheus/kernel';
