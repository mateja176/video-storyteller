import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';
import reactPlugin from 'eslint-plugin-react';
import jsxA11y from 'eslint-plugin-jsx-a11y';
import reactHooks from 'eslint-plugin-react-hooks';
import immutable from 'eslint-plugin-immutable';
import preferArrow from 'eslint-plugin-prefer-arrow';

// eslint-plugin-immutable@1.0.0 exports ESLint v2 function-style rules; wrap as { create } for ESLint 9.
const immutablePlugin = {
  rules: Object.fromEntries(
    Object.entries(immutable.rules).map(([name, rule]) => [
      name,
      typeof rule === 'function' ? { create: rule } : rule,
    ]),
  ),
};

const tsFiles = ['src/**/*.{ts,tsx}'];

export default [
  {
    ignores: ['**/*.d.ts'],
  },
  {
    ...js.configs.recommended,
    files: tsFiles,
  },
  {
    ...tseslint.configs.base,
    files: tsFiles,
  },
  {
    ...tseslint.configs.eslintRecommended,
    files: tsFiles,
  },
  {
    ...reactPlugin.configs.flat.recommended,
    files: tsFiles,
  },
  {
    ...jsxA11y.flatConfigs.recommended,
    files: tsFiles,
  },
  {
    files: tsFiles,
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        project: './tsconfig.json',
      },
      globals: {
        ...globals.browser,
        ...globals.jest,
      },
    },
    plugins: {
      'react-hooks': reactHooks,
      immutable: immutablePlugin,
      'prefer-arrow': preferArrow,
    },
    settings: {
      react: {
        version: 'detect',
      },
    },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',

      'react/function-component-definition': [
        'error',
        {
          namedComponents: ['arrow-function', 'function-declaration'],
          unnamedComponents: 'arrow-function',
        },
      ],
      'react/require-default-props': ['error', { functions: 'ignore' }],
      'react/jsx-no-constructed-context-values': 'warn',
      'react/no-unstable-nested-components': 'warn',
      'react/jsx-no-useless-fragment': 'warn',
      'react/jsx-filename-extension': ['error', { extensions: ['.tsx', '.ts'] }],
      'react/button-has-type': 'error',
      'react/no-array-index-key': 'warn',
      'react/no-danger': 'warn',
      'react/display-name': 'off',
      'react/prop-types': 'off',
      'jsx-a11y/anchor-is-valid': 'off',
      'jsx-a11y/no-autofocus': ['error', { ignoreNonDOM: true }],

      'array-callback-return': ['error', { allowImplicit: true }],
      camelcase: ['error', { properties: 'never', ignoreDestructuring: false }],
      'consistent-return': 'error',
      'default-case': ['error', { commentPattern: '^no default$' }],
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      'no-alert': 'warn',
      'no-console': 'warn',
      'no-eval': 'error',
      'no-implied-eval': 'error',
      'no-promise-executor-return': 'warn',
      'no-script-url': 'error',
      'no-self-compare': 'error',
      'no-template-curly-in-string': 'error',
      'no-unreachable-loop': 'error',
      'no-var': 'error',
      'prefer-const': 'error',

      'no-shadow': 'off',
      '@typescript-eslint/no-shadow': 'error',
      'no-use-before-define': 'off',
      '@typescript-eslint/no-use-before-define': [
        'error',
        { ignoreTypeReferences: true, typedefs: false, variables: false },
      ],
      'no-unused-vars': 'off',
      '@typescript-eslint/no-unused-vars': 'warn',

      'immutable/no-let': 'error',
      'immutable/no-this': 'error',
      'immutable/no-mutation': 'error',
      'prefer-arrow/prefer-arrow-functions': [
        'warn',
        {
          disallowPrototype: true,
          classPropertiesAllowed: false,
        },
      ],
    },
  },
];
