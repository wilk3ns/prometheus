// ADR-S-T7-05 / ENG-T7 1.1: every colour, font and radius on a web surface comes from brand/tokens.css (vendored byte-identical in
// packages/ui-tokens, which is the one place raw values may live). No gradients, no glassmorphism, no remote or data: URLs.
const RAW_COLOR_FUNCTIONS = ['rgb', 'rgba', 'hsl', 'hsla', 'hwb', 'lab', 'lch', 'oklab', 'oklch', 'color'];
const GRADIENTS = ['linear', 'radial', 'conic'].flatMap((kind) => [
  `${kind}-gradient`,
  `repeating-${kind}-gradient`,
]);

/** @type {import('stylelint').Config} */
export default {
  ignoreFiles: ['packages/ui-tokens/src/vendor/**', '**/dist/**', '**/dist-probe/**', '**/node_modules/**'],
  rules: {
    'color-no-hex': [true, { message: 'Raw hex colour: use a brand token (var(--color-*)), ADR-S-T7-05.' }],
    'color-named': ['never', { message: 'Named colour: use a brand token (var(--color-*)), ADR-S-T7-05.' }],
    'function-disallowed-list': [
      [...RAW_COLOR_FUNCTIONS, ...GRADIENTS],
      {
        message: 'Raw colour functions and gradients are banned: use brand tokens, ADR-S-T7-05 / ENG-T7 1.1.',
      },
    ],
    'property-disallowed-list': [
      ['backdrop-filter', '-webkit-backdrop-filter'],
      { message: 'No glassmorphism (ENG-T7 1.1): backdrop-filter is banned.' },
    ],
    'declaration-property-value-allowed-list': [
      {
        'font-family': ['/^var\\(--font-[a-z]+\\)$/', 'inherit'],
        // the shorthand would carry a family past the allowlist (R2 NIT-5): only `inherit`; set sizes and weights with longhands
        font: ['inherit'],
        '/^border(-(start|end)-(start|end)|-(top|bottom)-(left|right))?-radius$/': [
          '/^var\\(--radius-[a-z]+\\)$/',
          '0',
          'inherit',
        ],
      },
      {
        message: 'Fonts and radii come from brand tokens only (var(--font-*), var(--radius-*)), ADR-S-T7-05.',
      },
    ],
    // self-hosted assets only (font-src/img-src 'self'): relative URLs, never a scheme (https:, data:, blob:)
    'function-url-scheme-allowed-list': [
      [],
      { message: 'Only relative, self-hosted URLs (ADR-S-T7-06/09).' },
    ],
  },
  overrides: [
    {
      // @font-face descriptors name the faces that the --font-* tokens refer to
      files: ['packages/ui-tokens/src/css/fonts.css'],
      rules: { 'declaration-property-value-allowed-list': null },
    },
    {
      // Founder directive 2026-12-14 (T7 M-A1R): the mockup's own stylesheet, ported 1:1, keeps its raw colour values, gradients and
      // radii. Only here. tests/e2e-web/fitness/mockup-port.test.ts proves each colour equals a brand/tokens.css value or is on its
      // reported off-token list; fonts stay var(--font-*), URLs self-hosted, no backdrop-filter.
      // T7 M-B1: the same exemption for the portal's ported sheets (mockup/dashboard.css, the sign-in block of mockup/styles.css)
      // T7 M-C1: and the back-office's ported sheet (mockup/intelligence.css)
      files: [
        'apps/web-public/src/mockup/**/*.css',
        'apps/web-app/src/mockup/**/*.css',
        'apps/web-ops/src/mockup/**/*.css',
      ],
      rules: {
        'color-no-hex': null,
        'color-named': null,
        'function-disallowed-list': null,
        'declaration-property-value-allowed-list': [
          { 'font-family': ['/^var\\(--font-[a-z]+\\)$/', 'inherit'], font: ['inherit'] },
          { message: 'Fonts come from brand tokens only (var(--font-*)), ADR-S-T7-05.' },
        ],
      },
    },
  ],
};
