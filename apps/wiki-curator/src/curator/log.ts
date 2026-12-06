/** Structured operational events of the curator: ids and codes only, never page content or model output. */
export function logEvent(event: Record<string, unknown>): void {
  console.warn(JSON.stringify({ service: 'wiki-curator', ...event }));
}
