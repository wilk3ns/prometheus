import { signal } from '@preact/signals';

/**
 * Which intake the landing's entry asked for (`/start` = the call, `/start?intake=chat` = silent chat), kept in memory only (zero storage)
 * across sign-in and the Profile Gate, so the person lands in the intake they chose. `null`: no intake entry (the "Sign in" link).
 */
export const entryIntake = signal<'voice' | 'chat' | null>(null);

/** The `/intake` search for the remembered entry. */
export const intakeSearch = (): { readonly intake?: 'chat' } =>
  entryIntake.value === 'chat' ? { intake: 'chat' } : {};
