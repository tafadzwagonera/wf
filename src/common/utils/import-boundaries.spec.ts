import { execFileSync } from 'node:child_process';
import * as os from 'node:os';

describe('import boundaries', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('restricts common and integrations source while exempting specs', () => {
    const script = `
      import { ESLint } from ${JSON.stringify(require.resolve('eslint'))};
      const eslint = new ESLint({ cwd: ${JSON.stringify(process.cwd())} });
      const files = [
        'src/common/utils/wf-paths.ts',
        'src/common/utils/wf-paths.spec.ts',
        'src/integrations/git/git.service.ts',
        'src/integrations/git/git.service.spec.ts',
      ];
      const rules = await Promise.all(files.map(async (file) =>
        (await eslint.calculateConfigForFile(file)).rules['no-restricted-imports'] ?? null));
      process.stdout.write(JSON.stringify(rules));
    `;
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', cwd: os.tmpdir() });
    const [common, commonSpec, integrations, integrationsSpec] = JSON.parse(output);
    const forbidden = [
      '**/review/**', '**/agents/**', '**/commands/**', '**/workflows/**',
      '**/plan', '**/plan/**', '**/commit', '**/commit/**', '**/implement', '**/implement/**',
      '**/autopilot', '**/autopilot/**',
    ];

    expect(common?.[0]).toBe(2);
    expect(common?.[1].patterns[0].group).toEqual(forbidden);
    expect(common?.[1].patterns[0].group).not.toContain('**/integrations/**');
    expect(commonSpec).toBeNull();
    expect(integrations?.[0]).toBe(2);
    expect(integrations?.[1].patterns[0].group).toEqual(forbidden);
    expect(integrationsSpec).toBeNull();
  });

  it.each(['src/common/utils/wf-paths.ts', 'src/integrations/git/git.service.ts'])(
    'rejects domain entries and internals in %s',
    file => {
      const script = `
        import { ESLint } from ${JSON.stringify(require.resolve('eslint'))};
        const eslint = new ESLint({ cwd: ${JSON.stringify(process.cwd())} });
        const paths = [
          'plan', 'plan/internal', 'commit', 'commit/internal', 'implement', 'implement/internal',
          'autopilot', 'autopilot/internal',
        ];
        const results = await Promise.all(paths.map(async (path) =>
          (await eslint.lintText("import '../../" + path + "';", { filePath: ${JSON.stringify(file)} }))[0].messages.filter((message) => message.ruleId === 'no-restricted-imports').length));
        const shared = await eslint.lintText("import '../../common/types/error.schema';", { filePath: ${JSON.stringify(file)} });
        process.stdout.write(JSON.stringify({ results, shared: shared[0].messages.filter((message) => message.ruleId === 'no-restricted-imports').length }));
      `;
      const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', cwd: os.tmpdir() });
      const { results, shared } = JSON.parse(output);
      expect(results).toEqual([1, 1, 1, 1, 1, 1, 1, 1]);
      expect(shared).toBe(0);
    },
  );

  it('restricts autopilot to the review barrel', () => {
    const script = `
      import { ESLint } from ${JSON.stringify(require.resolve('eslint'))};
      const eslint = new ESLint({ cwd: ${JSON.stringify(process.cwd())} });
      const file = 'src/autopilot/resolve-autopilot.ts';
      const rule = (await eslint.calculateConfigForFile(file)).rules['no-restricted-imports'] ?? null;
      const count = async (source) =>
        (await eslint.lintText(source, { filePath: file }))[0].messages.filter((message) => message.ruleId === 'no-restricted-imports').length;
      const leaves = await Promise.all([
        "import '../review/model-approval.service';",
        "import '../review/review-stage.service';",
      ].map(count));
      const barrel = await count("import '../review';");
      process.stdout.write(JSON.stringify({ rule, leaves, barrel }));
    `;
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', cwd: os.tmpdir() });
    const { rule, leaves, barrel } = JSON.parse(output);

    expect(rule?.[0]).toBe(2);
    expect(rule?.[1].patterns[0].group).toEqual(['**/review/**']);
    expect(leaves).toEqual([1, 1]);
    expect(barrel).toBe(0);
  });
});
