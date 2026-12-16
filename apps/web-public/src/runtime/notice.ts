import { mountRehearsalBanner, readRuntimeConfig } from '@prometheus/runtime-config';

/**
 * The runtime config on the static public pages (ADR-S-T8-04): the landing, legal pages and wiki prerender or server-render everything
 * they show, so the file feeds only the REHEARSAL banner here (ENG-T8 §1.2 item 3; nothing in live). A page whose file is missing or
 * invalid has no failure state of its own: it stays exactly as rendered, and the failure is reported to the console.
 */
export function showRuntimeNotice(): void {
  try {
    mountRehearsalBanner(readRuntimeConfig());
  } catch (failure) {
    console.error(failure);
  }
}
