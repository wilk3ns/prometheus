/**
 * Once-per-key announcements of the 60 s sweeps (in-process memory, like the DSR escalation dedupe: a repeat after a
 * restart is harmless, a lost alert is not). A separate function so a test can remove the guard (M-C-3 mutant).
 */
const announced = new Set<string>();

export function announceOnce(event: string, key: string, announce: () => void): void {
  const id = `${event}:${key}`;
  if (announced.has(id)) return;
  announced.add(id);
  announce();
}

/**
 * Re-arms an announcement: the condition it reported ended (a block came back, the erasure succeeded), so the NEXT
 * occurrence must page again instead of staying silent for the life of the process.
 */
export function forgetAnnouncement(event: string, key: string): void {
  announced.delete(`${event}:${key}`);
}
