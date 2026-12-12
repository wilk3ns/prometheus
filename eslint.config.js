import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import { NO_FILE_DOWNLOAD, NO_TELEGRAM_HOST } from './eslint.telegram-rules.js';

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/node_modules/**',
      '**/.turbo/**',
      'packages/db/src/generated/**',
      // the failing control of the DBOS fitness test: deliberately outside every tsconfig (it does not type-check, by design)
      'apps/core/test/fitness/fixtures/**',
    ],
  },
  js.configs.recommended,
  {
    files: ['**/*.ts'],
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
);
