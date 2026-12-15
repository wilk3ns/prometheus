/**
 * `@prometheus/feedback-whisper/pulse-core`: the Parent Pulse's API and verbatim docs/11 §8 text WITHOUT the Preact components or their
 * CSS modules. pay. ports the mockup's own Pulse markup (founder directive 2026-12-14) and wires it to this; importing the package root
 * would pull the components' stylesheets into pay.'s 110 KB budget (the package's CSS is a side effect).
 */
export { parentPulseApi, type ParentPulseApi } from './api.js';
export { BANK, BANK_CHIPS, NOTE_MAX_CHARS, NOTE_SOFT_CHARS, PARENT_CHIP_CODES, UI } from './copy.js';
