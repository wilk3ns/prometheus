import { SITE_PLACEHOLDER } from '@prometheus/runtime-config';

/**
 * The student app origin every CTA links into (ENG-T7 M-A item 1: "entry into app.prometheusedu.eu"). ADR-S-T8-04: the build writes the
 * placeholder origin; the edge substitutes the deployment's `app.` origin into every prerendered file at start, and the SSR wiki into each
 * page (src/middleware.ts). No build bakes a real origin.
 */
export const APP_ORIGIN: string = SITE_PLACEHOLDER.app;

/** The support address of the imprint and every legal page (comm 2026-12-13 §2, "Public Legal Pages" row). */
export const SUPPORT_EMAIL = 'support@prometheusedu.eu';
