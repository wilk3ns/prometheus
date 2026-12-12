import { CopyRenderError, LOCALES, copyText, isCopyKey, placeholders, renderCopy } from '@prometheus/copy';
import type { Locale, RenderedMail, TemplateCatalog, TemplateRenderer } from './ports.js';

/**
 * What an outbox row's `template_key` means. A COPY-U1 key renders as one verbatim string (subject and body alike: COPY-U1 has no separate
 * subject for most `msg.*` keys). A COMPOSED key is a fixed combination of COPY-U1 keys owned by this file (never free text): Scenario A
 * sends `scenario_a.title` as the subject and title + `scenario_a.body` as the body (TECH_CONSULT-12 Q2). Variables are public product
 * data and are HTML-escaped by `renderCopy`; the stored payload holds them unescaped. A REGISTERED key belongs to a module-owned
 * {@link TemplateRenderer} (the receipts of commerce): the registry is built by the composition root, msg never imports the module.
 */
export const COMPOSED_TEMPLATES = ['notice.scenario_a', 'notice.scenario_a_zero_cash'] as const;
export type ComposedTemplate = (typeof COMPOSED_TEMPLATES)[number];

const isBuiltIn = (key: string): boolean =>
  isCopyKey(key) || (COMPOSED_TEMPLATES as readonly string[]).includes(key);

const escapeText = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** The variables a composed key reads (see {@link renderBuiltInTemplate}). */
const COMPOSED_PAYLOAD_KEYS: Readonly<Record<ComposedTemplate, readonly string[]>> = {
  'notice.scenario_a': ['university_name', 'reason'],
  'notice.scenario_a_zero_cash': ['university_name'],
};

/** The placeholders of a COPY-U1 text, over every locale (the three locales of a key share their variables; the union is the safe allowlist). */
function copyPlaceholders(key: Parameters<typeof copyText>[1]): ReadonlySet<string> {
  return new Set(LOCALES.flatMap((locale) => placeholders(copyText(locale, key))));
}

/** `null` when the key is not built in or its variables do not fit the text (a mismatch is deterministic: a retry can never fix it). */
export function renderBuiltInTemplate(
  key: string,
  locale: Locale,
  payload: Readonly<Record<string, string>>,
): RenderedMail | null {
  try {
    return renderBuiltInUnchecked(key, locale, payload);
  } catch (error) {
    if (error instanceof CopyRenderError) return null;
    throw error;
  }
}

function renderBuiltInUnchecked(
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

/** COPY-U1 keys, composed keys and the keys of the registered renderers: the one answer to "may this key be enqueued / sent". */
export class TemplateRegistry implements TemplateCatalog {
  private readonly byKey = new Map<string, TemplateRenderer>();

  constructor(renderers: readonly TemplateRenderer[] = []) {
    for (const renderer of renderers)
      for (const key of renderer.keys) {
        if (isBuiltIn(key) || this.byKey.has(key))
          throw new RangeError(`msg template key ${key} is already taken`);
        if (renderer.payloadKeys[key] === undefined)
          throw new RangeError(`msg template key ${key} declares no payload keys`);
        this.byKey.set(key, renderer);
      }
  }

  /** Boot check: every key a module will enqueue has a renderer (an unrenderable receipt must never reach production silently). */
  assertCovers(required: readonly string[]): void {
    const missing = required.filter((key) => !this.isKnown(key));
    if (missing.length > 0) throw new RangeError(`msg templates without a renderer: ${missing.join(', ')}`);
  }

  isKnown(key: string): boolean {
    return isBuiltIn(key) || this.byKey.has(key);
  }

  rendererFor(key: string): TemplateRenderer | undefined {
    return this.byKey.get(key);
  }

  allowedPayloadKeys(key: string): ReadonlySet<string> {
    const renderer = this.byKey.get(key);
    if (renderer !== undefined) return new Set(renderer.payloadKeys[key] ?? []);
    if (isCopyKey(key)) return copyPlaceholders(key);
    return new Set(COMPOSED_PAYLOAD_KEYS[key as ComposedTemplate] ?? []);
  }

  renderBuiltIn(key: string, locale: Locale, payload: Readonly<Record<string, string>>): RenderedMail | null {
    return renderBuiltInTemplate(key, locale, payload);
  }
}
