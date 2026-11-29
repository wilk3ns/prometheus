import { describe, expect, it } from 'vitest';
import { sha256Hex } from '@prometheus/kernel';
import {
  COPY_SOURCE,
  CopyRenderError,
  copySha256,
  copyText,
  i18nLint,
  isCopyKey,
  renderCopy,
} from '../src/index.js';
import { COPY_U1 } from '../src/generated/copy-u1.generated.js';

describe('[T3-G1] packages/copy: COPY-U1 verbatim catalog', () => {
  it('records its vault source and passes i18n-lint (100% az/ru/en parity, hashes intact)', () => {
    expect(COPY_SOURCE.path).toBe('communication/2026-11-26-trilingual-copy-pack-u1.md');
    expect(COPY_SOURCE.documentSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(i18nLint()).toEqual([]);
  });

  it('copySha256 is the SHA-256 of the exact imported string (minor notice, all locales)', () => {
    for (const locale of ['az', 'ru', 'en'] as const) {
      const text = copyText(locale, 'auth.signup.minor_notice');
      expect(copySha256(locale, 'auth.signup.minor_notice')).toBe(sha256Hex(text));
    }
    expect(copyText('en', 'auth.signup.minor_notice')).toBe(
      'Applicants under 18 require parent or guardian authorization at checkout.',
    );
  });

  it('i18n-lint flags missing locales, hash drift and placeholder mismatch', () => {
    const bad = {
      entries: {
        'x.a': {
          text: { az: 'a {n}', ru: 'b {n}', en: 'c' },
          sha256: { az: sha256Hex('a {n}'), ru: 'f'.repeat(64), en: sha256Hex('c') },
        },
      },
    };
    const problems = i18nLint(bad).map((i) => i.problem);
    expect(problems).toContain('ru hash drift');
    expect(problems.some((p) => p.startsWith('placeholder mismatch'))).toBe(true);
    expect(problems.filter((p) => p === 'required by T3 but missing').length).toBeGreaterThan(0);
  });

  it('renderCopy requires the exact placeholder set and HTML-escapes values in html mode', () => {
    const body = renderCopy(
      'en',
      'email.signin_otp.body',
      { otp: '123456', magic_link_url: 'https://app.example/a?x=1&y=<2>', expires_minutes: 10 },
      { escape: 'html' },
    );
    expect(body).toContain('<strong>123456</strong>');
    expect(body).toContain('https://app.example/a?x=1&amp;y=&lt;2&gt;');
    expect(() => renderCopy('en', 'email.signin_otp.subject', {}, { escape: 'none' })).toThrow(
      CopyRenderError,
    );
    expect(() =>
      renderCopy('en', 'email.signin_otp.subject', { otp: '1', extra: 'x' }, { escape: 'none' }),
    ).toThrow(CopyRenderError);
  });

  it('knows exactly the imported keys', () => {
    expect(isCopyKey('intake.voice.qa_audio_banner')).toBe(true);
    expect(isCopyKey('intake.voice.made_up')).toBe(false);
    expect(Object.keys(COPY_U1.entries).length).toBeGreaterThanOrEqual(51);
  });
});
