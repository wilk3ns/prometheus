import { signal } from '@preact/signals';

/**
 * PORT of the mockup's `showToast(kicker, msg)` (vault mockup/intelligence.js): a stack of `.toast-item`s in `.toast-stack`, each removed
 * after 4.4 s (the mockup's fade is its own 200 ms opacity transition, kept by the sheet's `trayReveal` entry). Text only, never markup.
 */
export interface Toast {
  readonly id: number;
  readonly kicker: string;
  readonly message: string;
}

export const TOAST_LIFETIME_MS = 4400;
export const toasts = signal<readonly Toast[]>([]);

let nextId = 1;

export function showToast(kicker: string, message: string): void {
  const id = nextId++;
  toasts.value = [...toasts.value, { id, kicker, message }];
  setTimeout(() => {
    toasts.value = toasts.value.filter((t) => t.id !== id);
  }, TOAST_LIFETIME_MS);
}
