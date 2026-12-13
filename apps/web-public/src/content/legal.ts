import { SUPPORT_EMAIL } from '../config.js';

/**
 * Legal notices of the public site, verbatim from vault `legal/01-eu-consumer-rights-checkout-and-az-advertising-compliance.md` §3.5
 * (Estonian OÜ website legal notice, InfoTS § 4; pin 48798e0) and comm 2026-12-13 §2 "Public Legal Pages" (support address). The source
 * exists in English only; az/ru pages render it with `lang="en"` until legal issues the translations (UPSTREAM_FLAG). Markdown emphasis
 * is kept as written and rendered by `inline.ts`; a backticked `https://` URL becomes a link.
 *
 * Never linked: the EU ODR platform (Reg. (EU) 2024/3228 shut it down on 20 July 2025; legal/01 §3.5 WARNING).
 */

export interface ImprintLine {
  /** The bold label of the legal/01 §3.5 line, without its markers. */
  readonly term: string;
  readonly value: string;
}

/**
 * The imprint lines whose values legal/01 §3.5 states. The entity name drops the editor note "*(insert exact registered name)*" and the
 * contact line carries the support address the launch memo fixed (legal/01's `prometheus.app` addresses are superseded there).
 */
export const IMPRINT_LINES: readonly ImprintLine[] = [
  { term: 'Legal Entity (Service Provider):', value: 'Prometheus OÜ' },
  { term: 'Direct Contact Email:', value: SUPPORT_EMAIL },
  {
    term: 'Pricing Notice (InfoTS § 4):',
    value:
      'All Prometheus service fees are displayed in EUR (with indicative AZN display hints) and clearly state applicable taxes; official third-party university portal fees are excluded and paid directly to the respective institutions.',
  },
  {
    term: 'Consumer Dispute Resolution:',
    value:
      'Consumers may submit unresolved complaints to the Estonian Consumer Disputes Committee (*Tarbijavaidluste komisjon*, Consumer Protection and Technical Regulatory Authority — TTJA, Endla 10a, 10122 Tallinn, Estonia; `https://komisjon.ee` / `https://ttja.ee`).',
  },
];

/**
 * Mandatory imprint fields legal/01 §3.5 leaves as placeholders (`[XXXXXXXX]`, `[Street, ...]`, `[EEXXXXXXXXX ...]`). They are NOT
 * rendered (a placeholder is never shipped as text); the site is not launch-ready until legal supplies them (UPSTREAM_FLAG).
 */
export const IMPRINT_PENDING = ['registry_code', 'registered_address', 'vat_number'] as const;

/**
 * The legal documents whose consumer-facing text does not exist in any vault source yet (UPSTREAM_FLAG): the pages ship as their route,
 * title and the verbatim imprint block, `noindex`, and carry `data-legal-pending` so a release gate can refuse to deploy them.
 *  - terms: the Two-Phase contract of legal/01 §2.2 exists only as legal analysis, not as Terms of Service text.
 *  - privacy: GDPR Art. 13 notice (AKI `aki.ee`, retention +180d/+90d/+270–365d, EU sub-processors) has no notice text; legal/01 §3.2–3.4
 *    are analysis tables that still list dropped processors (WhatsApp Cloud, managed mail).
 *  - refund-policy: the FO-T6-1 wording (Scenario A on the initial Deep Verification, B before Stage 6, C at the Stage 6 pack) has no
 *    consumer text in any locale.
 */
export const LEGAL_DOCUMENTS_PENDING = ['terms', 'privacy', 'refundPolicy'] as const;
export type LegalDocument = (typeof LEGAL_DOCUMENTS_PENDING)[number];
