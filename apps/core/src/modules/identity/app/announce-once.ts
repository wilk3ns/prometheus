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
