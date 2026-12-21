// Flat-config port of the former .eslintrc (ESLint 9+ dropped .eslintrc support).
// Same parser, presets, rules, globals and ignores; eslintrc ignore patterns matched at any
// depth, so they are written with a leading `**/` here.
import js from '@eslint/js';
import tsPlugin from '@typescript-eslint/eslint-plugin';
import globals from 'globals';

export default [
    {
        ignores: [
            '**/temp/', '**/tmp/', '**/shell/', '**/dist/', '**/helios.*', '**/.next/', '**/out/',
            '**/*.test.ts', '**/tests/*', '**/fixtures/*', '**/coverage/', '**/scripts/',
            // eslintrc only linted --ext=.js,.ts
            '**/*.mjs', '**/*.cjs'
        ]
    },
    js.configs.recommended,
    ...tsPlugin.configs['flat/recommended'],
    {
        languageOptions: {
            globals: { ...globals.browser, ...globals.node }
        },
        rules: {
            'indent': ['error', 4, { SwitchCase: 1 }],
            'comma-dangle': ['error', 'never'],
            'quotes': ['error', 'single', { allowTemplateLiterals: true, avoidEscape: true }],
            '@typescript-eslint/no-explicit-any': 'off',
            '@typescript-eslint/ban-ts-comment': 'off',
            '@typescript-eslint/no-unused-vars': ['error', { args: 'none' }],
            '@typescript-eslint/no-non-null-assertion': 'off',
            '@typescript-eslint/no-non-null-asserted-optional-chain': 'off',
            '@typescript-eslint/no-empty-object-type': 'off'
        }
    }
];
