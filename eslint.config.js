import js from '@eslint/js';
import astro from 'eslint-plugin-astro';
import reactHooks from 'eslint-plugin-react-hooks';
import tseslint from 'typescript-eslint';
import { NO_FILE_DOWNLOAD, NO_TELEGRAM_HOST } from './eslint.telegram-rules.js';
import {
  CONTRACTS_TYPES_ONLY,
  CONTRACTS_TYPES_ONLY_FILES,
  NO_CLIENT_STORAGE,
  NO_CLIENT_STORAGE_GLOBALS,
  NO_UNSAFE_MARKUP,
  WEB_FILES,
  WEB_RESTRICTED_IMPORTS,
  WEB_TS_FILES,
  ZERO_STORAGE_FILES,
} from './eslint.web-rules.js';

// eslint-plugin-astro's recommended set ends with a rules-only block that has no `files`: scope it to .astro sources
const astroRecommended = astro.configs['flat/recommended'].map((block) =>
  block.rules && !block.files ? { ...block, files: ['**/*.astro'] } : block,
);

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/dist-prod/**',
      '**/dist-probe/**',
      '**/.astro/**',
      '**/node_modules/**',
      '**/.turbo/**',
      '**/test-results/**',
      '**/playwright-report/**',
      'packages/db/src/generated/**',
      // verbatim legal/03 texts (the privacy notice names the storage APIs it says are never used); data only, no code
      'apps/web-public/src/content/legal-pages.generated.ts',
      // the failing control of the DBOS fitness test: deliberately outside every tsconfig (it does not type-check, by design)
      'apps/core/test/fitness/fixtures/**',
    ],
  },
  js.configs.recommended,
  {
    files: ['**/*.{ts,tsx}'],
    // the script blocks eslint-plugin-astro extracts from .astro files are virtual: no tsconfig can own them
    ignores: ['**/*.astro/*'],
    extends: [...tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports' }],
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/switch-exhaustiveness-check': [
        'error',
        { considerDefaultExhaustiveForUnions: true },
      ],
      '@typescript-eslint/ban-ts-comment': [
        'error',
        // a described `@ts-expect-error` is the failing control of a compile-time gate (TC-18a R-B); ignore / nocheck stay banned
        { 'ts-expect-error': 'allow-with-description', 'ts-ignore': true, 'ts-nocheck': true },
      ],
      // `_`-prefixed parameters are the gate rest-arguments of the durable helpers (`...durable: AssertDurable<T>`): type-only by design
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      'no-console': 'off',
      'no-restricted-syntax': ['error', ...NO_FILE_DOWNLOAD, ...NO_TELEGRAM_HOST],
    },
  },
  {
    // the Telegram adapter is the one place that names the Bot API host; the file-download ban still applies to it
    files: ['packages/infra-adapters/telegram/**/*.ts'],
    rules: { 'no-restricted-syntax': ['error', ...NO_FILE_DOWNLOAD] },
  },
  {
    // the failing controls of the Telegram bans (ESLint and the fitness script) hold the banned strings on purpose
    files: ['**/test/fixtures/telegram/**'],
    rules: { 'no-restricted-syntax': 'off' },
  },
  {
    files: ['**/test/**/*.ts'],
    rules: {
      // vitest matchers return `any`-typed asymmetric matchers
      '@typescript-eslint/no-unsafe-assignment': 'off',
    },
  },
  {
    // type-fest's `_IsStringLiteral` is defined with `{}` (an infinite string type makes `Record<T, never>` an index signature)
    files: ['apps/core/src/durable/durable-types.ts'],
    rules: { '@typescript-eslint/no-empty-object-type': 'off' },
  },
  {
    // the compile-time controls deliberately use `any`, bare assertions and async arrows that never run (TC-18a R-B)
    files: ['apps/core/test/durable/durable-types.test.ts'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/require-await': 'off',
      '@typescript-eslint/no-unnecessary-type-assertion': 'off',
    },
  },

  // ---- T7 web surfaces (ADR-S-T7-01/05/09, ENG-T7 1.1) ----
  ...astroRecommended,
  {
    files: WEB_TS_FILES,
    plugins: { 'react-hooks': reactHooks },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'error',
    },
  },
  {
    files: WEB_FILES,
    rules: {
      'no-restricted-syntax': ['error', ...NO_FILE_DOWNLOAD, ...NO_TELEGRAM_HOST, ...NO_UNSAFE_MARKUP],
      'no-eval': 'error',
      'no-new-func': 'error',
      'astro/no-set-html-directive': 'error',
    },
  },
  {
    files: ['apps/web-{public,app,ops}/**/*.{ts,tsx,astro}', 'apps/web-public/**/*.astro/*.{js,ts}'],
    rules: { 'no-restricted-imports': ['error', WEB_RESTRICTED_IMPORTS] },
  },
  {
    // after the WEB_FILES block on purpose: these files get the same syntax bans plus the storage ban (last block wins)
    files: ZERO_STORAGE_FILES,
    rules: {
      'no-restricted-syntax': [
        'error',
        ...NO_FILE_DOWNLOAD,
        ...NO_TELEGRAM_HOST,
        ...NO_UNSAFE_MARKUP,
        ...NO_CLIENT_STORAGE,
      ],
      'no-restricted-globals': ['error', ...NO_CLIENT_STORAGE_GLOBALS],
    },
  },
  {
    files: CONTRACTS_TYPES_ONLY_FILES,
    rules: { '@typescript-eslint/no-restricted-imports': ['error', CONTRACTS_TYPES_ONLY] },
  },
  {
    // build-time Node modules of web-public (Astro config, CSP hash gate)
    files: ['apps/web-public/*.mjs', 'apps/web-public/csp/*.mjs'],
    languageOptions: { globals: { process: 'readonly', URL: 'readonly' } },
  },
  {
    files: ['**/test/**/*.tsx'],
    rules: { '@typescript-eslint/no-unsafe-assignment': 'off' },
  },
);
