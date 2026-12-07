import { isCopyKey, renderCopy, type CopyKey, type Locale } from '@prometheus/copy';

/**
 * What an outbox row's `template_key` means. A COPY-U1 key renders as one verbatim string (subject and body alike: COPY-U1 has no separate
 * subject for most `msg.*` keys). A COMPOSED key is a fixed combination of COPY-U1 keys owned by this file (never free text): Scenario A
 * sends `scenario_a.title` as the subject and title + `scenario_a.body` as the body (TECH_CONSULT-12 Q2). Variables are public product
 * data and are HTML-escaped by `renderCopy`; the stored payload holds them unescaped.
 */
export const COMPOSED_TEMPLATES = ['notice.scenario_a', 'notice.scenario_a_zero_cash'] as const;
export type ComposedTemplate = (typeof COMPOSED_TEMPLATES)[number];

export const isKnownTemplate = (key: string): key is CopyKey | ComposedTemplate =>
  isCopyKey(key) || (COMPOSED_TEMPLATES as readonly string[]).includes(key);

export interface RenderedMail {
  readonly subject: string;
  readonly html: string;
}

const escapeText = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function renderTemplate(
  key: string,
  locale: Locale,
  payload: Readonly<Record<string, string>>,
): RenderedMail | null {
  if (isCopyKey(key)) {
    const text = renderCopy(locale, key, payload, { escape: 'html' });
    return { subject: text, html: text };
  }
  if (key === 'notice.scenario_a' || key === 'notice.scenario_a_zero_cash') {
    const subject = renderCopy(
      locale,
      'scenario_a.title',
      { university_name: payload['university_name'] ?? '' },
      { escape: 'none' },
    );
    if (key === 'notice.scenario_a_zero_cash') return { subject, html: escapeText(subject) };
    const body = renderCopy(
      locale,
      'scenario_a.body',
      { reason: payload['reason'] ?? '' },
      { escape: 'html' },
    );
    return { subject, html: `${escapeText(subject)}<br><br>${body}` };
  }
  return null;
}
