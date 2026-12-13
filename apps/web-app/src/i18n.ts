import { computed } from '@preact/signals';
import { APP_COPY } from './copy';
import { locale } from './locale';
import { MOCKUP_DASHBOARD } from './mockup/dashboard-copy';
import { MOCKUP_SIGNIN } from './mockup/signin-copy';

/**
 * The UI text sources of the student app, each read in the display language (a component that reads one re-renders on a switch):
 *  - `t`: studio microcopy for screens the mockups do not draw (ADR-S-T7-17, apps/web-app/src/copy.ts);
 *  - `m` / `ms`: the founder mockups' own text (dashboard.js and the landing's sign-in modal), byte for byte.
 * Regulated text (COPY-U1) is a separate module, `regulated.ts`, so the sign-in chunk does not carry the whole COPY-U1 catalogue.
 */
export const t = computed(() => APP_COPY[locale.value]);
export const m = computed(() => MOCKUP_DASHBOARD[locale.value]);
export const ms = computed(() => MOCKUP_SIGNIN[locale.value]);
