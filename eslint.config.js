import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      'node_modules/**',
      'dist/**',
      'coverage/**',
      'test-results/**',
      'playwright-report/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.ts'],
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  },
  {
    // E2E discipline: no fixed sleeps, no polling hacks, no focused/skipped
    // tests (documented skips are still banned here — this suite has none).
    files: ['e2e/**/*.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: "CallExpression[callee.property.name='waitForTimeout']",
          message:
            'waitForTimeout is forbidden in e2e tests. Use web-first assertions (expect(locator)) instead.',
        },
        {
          selector: "CallExpression[callee.property.name='waitForSelector']",
          message:
            'waitForSelector polling is forbidden in e2e tests. Use web-first assertions (expect(locator)) instead.',
        },
        {
          selector: "CallExpression[callee.object.name='test'][callee.property.name='only']",
          message: 'test.only is forbidden in e2e tests.',
        },
        {
          selector: "CallExpression[callee.object.name='it'][callee.property.name='only']",
          message: 'it.only is forbidden in e2e tests.',
        },
        {
          selector: "CallExpression[callee.object.name='test'][callee.property.name='skip']",
          message:
            'test.skip is forbidden in e2e tests (no silent skips; this suite must run in both browsers).',
        },
        {
          selector: "CallExpression[callee.object.name='it'][callee.property.name='skip']",
          message:
            'it.skip is forbidden in e2e tests (no silent skips; this suite must run in both browsers).',
        },
      ],
    },
  },
);
