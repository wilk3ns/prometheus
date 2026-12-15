import interCyrillic from '@fontsource-variable/inter/files/inter-cyrillic-wght-normal.woff2?url';
import interLatinExt from '@fontsource-variable/inter/files/inter-latin-ext-wght-normal.woff2?url';
import interLatin from '@fontsource-variable/inter/files/inter-latin-wght-normal.woff2?url';
import jakartaLatin from '@fontsource-variable/plus-jakarta-sans/files/plus-jakarta-sans-latin-wght-normal.woff2?url';
import type { UiLocale } from './locale.js';

/**
 * `@prometheus/ui-tokens/font-preloads` (ADR-S-T7-06: preload the active face). The same files fonts.css declares, so the bundler emits
 * one hashed asset that both the `<link rel="preload">` and the `@font-face` rule point at (a mismatch would download twice). The body
 * face per script (base.css): `en` Plus Jakarta Sans; `az` Inter, whose Ə/ə and İ live in latin-ext; `ru` Inter cyrillic plus latin for
 * digits, Latin brand names and punctuation. Every other face and subset loads on demand through its `unicode-range`.
 */
export const FONT_PRELOADS: Readonly<Record<UiLocale, readonly string[]>> = {
  en: [jakartaLatin],
  az: [interLatin, interLatinExt],
  ru: [interCyrillic, interLatin],
};
