// The text that fills each designed slot of the landing (founder directive 2026-12-14, "text vs design"): the mockup's own text is the
// placeholder; where an owning team has CURRENT text for the very same slot, that text goes into the slot and the design stays.
//
//   slot                          source
//   nav.pricing / nav.faq         marketing/04 §1.1 nav links (content/marketing.ts NAV), az/ru/en
//   nav.login (header "Log in")   marketing/04 §1.1 secondary nav CTA "Sign In" (NAV.signIn), az/ru/en
//   footer legal line             COPY-U1 `footer.legal.disclaimer` (regulated, verbatim; rendered by the page)
//   everything else               mockup/app.js COPY (copy.ts): en as designed, az/ru the mockup's own translations (native review)
//
// marketing/04 lines that exist for a slot but are NOT used, and why, are listed in the M-A1R hand-back (UPSTREAM to marketing):
// the §1.2 headline/CTA/secondary and the §1.1 trust bar do not fit the designed slot sizes, and the §1.3–§1.5 blocks are other
// questions/structures, or dropped scope (FD-2026-11-25B).
import type { UiLocale } from '@prometheus/ui-tokens/primitives';
import { NAV } from '../content/marketing';
import { MOCKUP_COPY, type MockupCopy } from './copy';

export function landingText(locale: UiLocale): MockupCopy {
  const mockup = MOCKUP_COPY[locale];
  const team = NAV[locale];
  return { ...mockup, nav: { ...mockup.nav, pricing: team.pricing, faq: team.faq, login: team.signIn } };
}
