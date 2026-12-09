export const STYLE_CHECK_DEFAULT_MAX_FUNCTION_LINES = 40;
export const FUNCTION_LENGTH_RULE = 'wf/max-lines-per-function';
export const STYLE_CHECK_FILE_EXTENSIONS = ['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.mts', '.cts'];

const sourceFileGlob = `**/*.{${STYLE_CHECK_FILE_EXTENSIONS.map(extension => extension.slice(1)).join(',')}}`;
const testFileGlobs = ['**/*.{spec,test}.*', '**/__tests__/**'];

export interface StyleCheckConfigEntry {
  files?: string[];
  rules: Record<string, unknown>;
}

export interface StyleCheckConfigOptions {
  maxFunctionLines?: number;
}

const genericRules: Record<string, unknown> = {
  'max-depth': ['error', 4],
  'no-nested-ternary': 'error',
  'max-params': ['error', 7],
  'no-void': ['error', { allowAsStatement: true }],
  'logical-assignment-operators': ['error', 'always', { enforceForIfStatements: true }],
  'unicorn/no-for-each': 'error',
  'unicorn/prefer-at': 'error',
  'unicorn/prefer-includes': 'error',
  'unicorn/prefer-string-replace-all': 'error',
  '@typescript-eslint/no-non-null-assertion': 'error',
  '@typescript-eslint/no-unused-vars': ['error', { varsIgnorePattern: '^_' }],
};

const buildFunctionLengthRule = (maxFunctionLines: number | undefined): unknown => ['error', {
  max: maxFunctionLines ?? STYLE_CHECK_DEFAULT_MAX_FUNCTION_LINES,
  skipBlankLines: true,
  skipComments: true,
}];

export const buildStyleCheckConfig = (options: StyleCheckConfigOptions): StyleCheckConfigEntry[] => [
  {
    files: [sourceFileGlob],
    rules: { ...genericRules, [FUNCTION_LENGTH_RULE]: buildFunctionLengthRule(options.maxFunctionLines) },
  },
  { files: testFileGlobs, rules: { [FUNCTION_LENGTH_RULE]: 'off' } },
];

const functionLengthRuleSource = [
  "import { builtinRules } from 'eslint/use-at-your-own-risk';",
  "const coreFunctionLength = builtinRules.get('max-lines-per-function');",
  'const functionLengthRule = {',
  '  meta: coreFunctionLength.meta,',
  '  create: context => coreFunctionLength.create(Object.create(context, {',
  '    report: {',
  '      value: descriptor => context.report({',
  '        ...descriptor,',
  '        loc: { start: (descriptor.loc ?? descriptor.node.loc).start, end: descriptor.node.loc.end },',
  '      }),',
  '    },',
  '  })),',
  '};',
];

export const renderStyleCheckConfigSource = (entries: StyleCheckConfigEntry[]): string => [
  "import tseslint from 'typescript-eslint';",
  "import unicorn from 'eslint-plugin-unicorn';",
  ...functionLengthRuleSource,
  `const entries = ${JSON.stringify(entries, null, 2)};`,
  'export default entries.map(entry => ({',
  '  ...entry,',
  '  languageOptions: { parser: tseslint.parser },',
  `  plugins: { "@typescript-eslint": tseslint.plugin, unicorn, wf: { rules: { 'max-lines-per-function': functionLengthRule } } },`,
  '}));',
  '',
].join('\n');
