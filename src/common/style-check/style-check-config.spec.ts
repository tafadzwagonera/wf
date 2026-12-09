import { FUNCTION_LENGTH_RULE, buildStyleCheckConfig, renderStyleCheckConfigSource } from './style-check-config';

const findRules = (config: ReturnType<typeof buildStyleCheckConfig>) =>
  config.find(entry => entry.files)?.rules ?? {};

describe('style check rule set', () => {
  describe('generic rules', () => {
    const rules = findRules(buildStyleCheckConfig({}));

    it.each([
      ['max-depth', ['error', 4]],
      ['no-nested-ternary', 'error'],
      ['max-params', ['error', 7]],
      ['no-void', ['error', { allowAsStatement: true }]],
      ['logical-assignment-operators', ['error', 'always', { enforceForIfStatements: true }]],
      ['unicorn/no-for-each', 'error'],
      ['unicorn/prefer-at', 'error'],
      ['unicorn/prefer-includes', 'error'],
      ['unicorn/prefer-string-replace-all', 'error'],
      ['@typescript-eslint/no-non-null-assertion', 'error'],
      ['@typescript-eslint/no-unused-vars', ['error', { varsIgnorePattern: '^_' }]],
    ])('enables %s', (name, setting) => {
      expect(rules[name]).toEqual(setting);
    });

    it.each(['no-console', 'quotes', 'semi', 'indent', 'max-len', 'comma-dangle', 'arrow-parens'])(
      'leaves out %s', name => {
        expect(rules).not.toHaveProperty(name);
      },
    );
  });

  describe('function length', () => {
    it('defaults to 40 lines ignoring blank lines and comments', () => {
      expect(findRules(buildStyleCheckConfig({}))[FUNCTION_LENGTH_RULE]).toEqual([
        'error', { max: 40, skipBlankLines: true, skipComments: true },
      ]);
    });

    it('uses the configured maximum', () => {
      expect(findRules(buildStyleCheckConfig({ maxFunctionLines: 60 }))[FUNCTION_LENGTH_RULE])
        .toEqual(['error', { max: 60, skipBlankLines: true, skipComments: true }]);
    });

    it('is off for test files', () => {
      const override = buildStyleCheckConfig({}).find(entry => entry.files?.includes('**/__tests__/**'));
      expect(override?.files).toEqual(['**/*.{spec,test}.*', '**/__tests__/**']);
      expect(override?.rules).toEqual({ [FUNCTION_LENGTH_RULE]: 'off' });
    });
  });

  describe('rendered config source', () => {
    it('imports the plugins and embeds the rules without type information', () => {
      const source = renderStyleCheckConfigSource(buildStyleCheckConfig({}));
      expect(source).toContain("from 'typescript-eslint'");
      expect(source).toContain("from 'eslint-plugin-unicorn'");
      expect(source).toContain('"max-depth"');
      expect(source).not.toContain('projectService');
    });

    it('wraps the core function length rule so its reports span the whole function', () => {
      const source = renderStyleCheckConfigSource(buildStyleCheckConfig({}));
      expect(source).toContain("builtinRules.get('max-lines-per-function')");
      expect(source).toContain('end: descriptor.node.loc.end');
      expect(source).toContain('(descriptor.loc ?? descriptor.node.loc).start');
      expect(source).toContain('Object.create(context');
      expect(source).toContain(`"${FUNCTION_LENGTH_RULE}"`);
    });
  });
});
