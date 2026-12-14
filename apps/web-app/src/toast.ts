import { signal } from '@preact/signals';

/**
 * PORT of the mockup's `showToast(msg, undoCallback)` (vault mockup/dashboard.js): one calm confirmation at a time in `.portal-toast`,
 * hidden after 5 s, with the mockup's Undo button when the action can be reversed (M-B3: a shortlist change). A newer message replaces
 * the older one (and its Undo) and restarts the timer.
 */
export const toast = signal<string | null>(null);
export const toastUndo = signal<(() => void) | null>(null);

let timer: ReturnType<typeof setTimeout> | undefined;

export function showToast(message: string, undo?: () => void): void {
  clearTimeout(timer);
  toast.value = message;
  toastUndo.value = undo ?? null;
  timer = setTimeout(() => {
    toast.value = null;
    toastUndo.value = null;
  }, 5000);
}

/** The Undo button: runs the reversal once and closes the toast. */
export function undoToast(): void {
  const undo = toastUndo.value;
  clearTimeout(timer);
  toast.value = null;
  toastUndo.value = null;
  undo?.();
}

/**
 * A one-shot notice for the next sign-in screen (an erased account, a session that ended elsewhere): held in memory only and taken once.
 */
export const flash = signal<string | null>(null);
