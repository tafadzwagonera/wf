// @ts-check
import eslint from '@eslint/js';
import stylistic from '@stylistic/eslint-plugin';
import globals from 'globals';
import tseslint from 'typescript-eslint';
import unicorn from 'eslint-plugin-unicorn';

export default tseslint.config(
  {
    ignores: ['eslint.config.mjs', 'coverage/**'],
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,

  // Settings mirror the former .prettierrc
  stylistic.configs.customize({
    arrowParens: false,
    braceStyle: '1tbs',
    commaDangle: 'only-multiline',
    indent: 2,
    quoteProps: 'as-needed',
    quotes: 'single',
    semi: true,
  }),
  {
    languageOptions: {
      globals: {
        ...globals.node,
        ...globals.jest,
      },
      sourceType: 'commonjs',
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    plugins: { unicorn },
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-floating-promises': 'off',
      '@typescript-eslint/no-unsafe-argument': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-return': 'off',
      '@typescript-eslint/no-unsafe-enum-comparison': 'off',
      '@typescript-eslint/require-await': 'off',
      '@typescript-eslint/no-unused-vars': ['error', { varsIgnorePattern: '^_' }],
      '@typescript-eslint/no-non-null-assertion': 'warn',
      '@typescript-eslint/prefer-regexp-exec': 'warn',
      '@typescript-eslint/restrict-template-expressions': 'off',

      // arrowParens: "avoid" — never add parens for a single parameter
      '@stylistic/arrow-parens': ['error', 'as-needed', { requireForBlockBody: false }],
      // singleQuote: true — use double quotes to avoid escaping
      '@stylistic/quotes': ['error', 'single', { allowTemplateLiterals: 'always', avoidEscape: true }],
      // printWidth: 120
      'max-len': ['error', { code: 120, ignoreUrls: true, ignoreStrings: true, ignoreTemplateLiterals: true, ignoreRegExpLiterals: true }],
      'max-depth': ['error', 4],
      'logical-assignment-operators': ['warn', 'always', { enforceForIfStatements: true }],
      'no-nested-ternary': 'error',
      'no-void': ['warn', { allowAsStatement: true }],
      'unicorn/no-for-each': 'warn',
      'unicorn/prefer-at': 'warn',
      'unicorn/prefer-includes': 'warn',
      'unicorn/prefer-string-replace-all': 'warn',
      'max-params': ['error', 7],
      'max-lines-per-function': ['warn', { max: 15, skipBlankLines: true, skipComments: true }],
    },
  },
  {
    files: ['src/**/*.command.ts', 'src/**/*.agent.ts', 'src/integrations/ai/adapters/*.adapter.ts'],
    rules: {
      'max-lines-per-function': ['warn', { max: 20, skipBlankLines: true, skipComments: true }],
    },
  },
  {
    files: ['src/**/*.ts'],
    ignores: ['**/*.spec.ts'],
    rules: {
      'no-console': 'error',
    },
  },
  {
    files: ['src/common/**/*.ts'],
    ignores: ['**/*.spec.ts'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [{
          group: ['**/review/**', '**/agents/**', '**/commands/**', '**/workflows/**', '**/plan', '**/plan/**', '**/commit', '**/commit/**', '**/implement', '**/implement/**', '**/autopilot', '**/autopilot/**'],
          message: 'Use shared helpers in src/common instead of importing domain code.',
        }],
      }],
    },
  },
  {
    files: ['src/integrations/**/*.ts'],
    ignores: ['**/*.spec.ts'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [{
          group: ['**/review/**', '**/agents/**', '**/commands/**', '**/workflows/**', '**/plan', '**/plan/**', '**/commit', '**/commit/**', '**/implement', '**/implement/**', '**/autopilot', '**/autopilot/**'],
          message: 'src/integrations is the lowest layer; import shared types from src/common or receive behaviour through an injected token.',
        }],
      }],
    },
  },
  {
    files: ['src/autopilot/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [{
          group: ['**/review/**'],
          message: 'Import review through the src/review/index.ts barrel, not its leaf files.',
        }],
      }],
    },
  },
  {
    files: ['src/review/review-stage.service.ts', 'src/agents/interfaces.ts', 'src/plan/issue-plan.command.ts'],
    rules: {
      'no-restricted-imports': ['error', {
        paths: [{
          name: '../plan',
          message: 'Import plan leaf files here: the plan barrel loads PlannerAgent and the PlanStageService graph.',
        }],
      }],
    },
  },
  {
    files: ['src/agents/agent-orchestrator.service.ts', 'src/implement/issue-implement.command.ts'],
    rules: {
      'no-restricted-imports': ['error', {
        paths: [{
          name: '../implement',
          message: 'Import implement leaf files here: the implement barrel loads IssueImplementCommand, which injects AgentOrchestrator, so importing the barrel here creates a require cycle.',
        }],
      }],
    },
  },
  {
    files: [
      'src/main.ts',
      'src/bootstrap/anchor-repo.ts',
      'src/config/wf-config-loader.ts',
      'src/commands/issue-cowsay.command.ts',
      'src/common/presentation/consola.service.ts',
    ],
    rules: {
      'no-console': 'off',
    },
  },
  {
    files: ['**/*.spec.ts', 'test/manual/**/*.ts'],
    rules: {
      '@typescript-eslint/no-base-to-string': 'off',
      '@typescript-eslint/no-floating-promises': 'off',
      '@typescript-eslint/no-require-imports': 'off',
      '@typescript-eslint/no-unused-vars': 'off',
      '@typescript-eslint/unbound-method': 'off',
    },
  },
  {
    files: ['**/*.spec.ts'],
    rules: {
      'max-lines-per-function': 'off',
      'max-params': 'off',
    },
  },
);
