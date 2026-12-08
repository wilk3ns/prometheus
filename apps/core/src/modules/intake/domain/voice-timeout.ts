/** Dedupe key of the durable timer armed with a voice slot (F-25): one timer per slot, scheduling it twice is a no-op. */
export function voiceTimeoutKey(slotId: string): string {
  return `voice-timeout:${slotId}`;
}
