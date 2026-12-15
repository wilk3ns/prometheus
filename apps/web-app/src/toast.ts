import { signal } from '@preact/signals';
import { onForget } from './forget';

/**
 * PORT of the mockup's `showToast(msg, undoCallback)` (vault mockup/dashboard.js): one calm confirmation at a time in `.portal-toast`,
 * hidden after 5 s, with the mockup's Undo button when the action can be reversed (M-B3: a shortlist change). A newer message replaces
 * the older one (and its Undo) and restarts the timer.
 */
export const toast = signal<string | null>(null);
export const toastUndo = signal<(() => void) | null>(null);

let timer: ReturnType<typeof setTimeout> | undefined;
let held = false;

/** 5 s for a plain message; a reversible one (Undo) stays 10 s (R4c N-Q, WCAG 2.2.1), and focus or hover holds either. */
const lifetime = (): number => (toastUndo.value === null ? 5000 : 10_000);

function arm(): void {
  clearTimeout(timer);
  if (held) return;
  timer = setTimeout(() => {
    toast.value = null;
    toastUndo.value = null;
  }, lifetime());
}

export function showToast(message: string, undo?: () => void): void {
  toast.value = message;
  toastUndo.value = undo ?? null;
  arm();
}

/** Pointer or keyboard focus is on the toast: it stays until released. */
export function holdToast(): void {
  held = true;
  clearTimeout(timer);
}

export function releaseToast(): void {
  held = false;
  if (toast.value !== null) arm();
}

/** The Undo button: runs the reversal once and closes the toast. */
export function undoToast(): void {
  const undo = toastUndo.value;
  clearTimeout(timer);
  held = false;
  toast.value = null;
  toastUndo.value = null;
  undo?.();
}

// M-B5 H-7: a message (or an Undo acting on its account) never outlives the session it was about; the sign-in `flash` below is kept on purpose
onForget(() => {
  clearTimeout(timer);
  held = false;
  toast.value = null;
  toastUndo.value = null;
});

/**
 * A one-shot notice for the next sign-in screen (an erased account, a session that ended elsewhere): held in memory only and taken once.
 */
export const flash = signal<string | null>(null);
