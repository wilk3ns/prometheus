import { signal } from '@preact/signals';

/**
 * PORT of the mockup's `showToast` (vault mockup/dashboard.js): one calm confirmation at a time in `.portal-toast`, hidden after 5 s.
 * A newer message replaces the older one and restarts the timer. The mockup's Undo action has no use in M-B1 (nothing here is undoable).
 */
export const toast = signal<string | null>(null);

let timer: ReturnType<typeof setTimeout> | undefined;

export function showToast(message: string): void {
  clearTimeout(timer);
  toast.value = message;
  timer = setTimeout(() => {
    toast.value = null;
  }, 5000);
}

/**
 * A one-shot notice for the next sign-in screen (an erased account, a session that ended elsewhere): held in memory only and taken once.
 */
export const flash = signal<string | null>(null);
