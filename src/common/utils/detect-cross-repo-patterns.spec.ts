import {
  detectCrossRepoPatterns,
  formatCrossRepoPatternsPromptSection,
  CrossRepoContext,
} from './detect-cross-repo-patterns';
import {
  detectRepoConventions,
  hasMeaningfulConventionsData,
  formatRepoConventionsPromptSection,
  RepoConventionsContext,
} from './detect-repo-conventions';
import { appendToLogFile } from '../logger/log-file-writer';

jest.mock('./detect-repo-conventions');
jest.mock('../logger/log-file-writer');

const mockDetectRepoConventions = detectRepoConventions as jest.MockedFunction<typeof detectRepoConventions>;
const mockHasMeaningfulConventionsData
  = hasMeaningfulConventionsData as jest.MockedFunction<typeof hasMeaningfulConventionsData>;
const mockFormatRepoConventionsPromptSection
  = formatRepoConventionsPromptSection as jest.MockedFunction<typeof formatRepoConventionsPromptSection>;
const mockAppendToLogFile = appendToLogFile as jest.MockedFunction<typeof appendToLogFile>;

const createMockContext = (overrides: Partial<RepoConventionsContext> = {}): RepoConventionsContext => ({
  language: 'typescript',
  linter: { tool: 'eslint', keyRules: {} },
  formatter: null,
  typescript: { strict: true, module: 'commonjs', target: 'ES2020', paths: {} },
  go: null,
  python: null,
  terraform: null,
  folderStructure: [],
  namingPattern: 'kebab-case',
  frameworks: [],
  importStyle: 'commonjs',
  keyDependencies: ['jest'],
  errorHandlingPaths: [],
  packageManager: 'npm',
  gitHooks: [],
  ...overrides,
});

describe('detectCrossRepoPatterns', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('when secondary repos have identical conventions', () => {
    it('returns a pattern with empty deltas and populated conventions', () => {
      const mockCtx = createMockContext();
      mockDetectRepoConventions.mockReturnValue(mockCtx);
      mockHasMeaningfulConventionsData.mockReturnValue(true);

      const result = detectCrossRepoPatterns('/primary', ['/repos/secondary']);

      expect(result.patterns).toHaveLength(1);
      expect(result.patterns[0].deltas).toHaveLength(0);
      expect(result.patterns[0].conventions).toEqual(mockCtx);
    });
  });

  describe('when secondary repo uses a different linter tool', () => {
    it('detects different linter tools', () => {
      const primaryCtx = createMockContext({
        linter: { tool: 'eslint', keyRules: {} },
      });
      const secondaryCtx = createMockContext({
        linter: { tool: 'biome', keyRules: {} },
      });

      mockDetectRepoConventions.mockReturnValueOnce(primaryCtx).mockReturnValueOnce(secondaryCtx);

      const result = detectCrossRepoPatterns('/primary', ['/repos/secondary']);

      expect(result.patterns).toHaveLength(1);
      expect(result.patterns[0].deltas).toContain('secondary uses biome linter (primary uses eslint)');
    });
  });

  describe('when secondary repo uses a different formatter tool', () => {
    it('detects different formatter tools', () => {
      const primaryCtx = createMockContext({
        formatter: { tool: 'prettier', keyRules: {} },
      });
      const secondaryCtx = createMockContext({
        formatter: { tool: 'dprint', keyRules: {} },
      });

      mockDetectRepoConventions.mockReturnValueOnce(primaryCtx).mockReturnValueOnce(secondaryCtx);

      const result = detectCrossRepoPatterns('/primary', ['/repos/secondary']);

      expect(result.patterns).toHaveLength(1);
      expect(result.patterns[0].deltas).toContain('secondary uses dprint formatter (primary uses prettier)');
    });
  });

  describe('when secondary repo uses a different test framework', () => {
    it('detects different test frameworks', () => {
      const primaryCtx = createMockContext({ keyDependencies: ['jest'] });
      const secondaryCtx = createMockContext({ keyDependencies: ['vitest'] });

      mockDetectRepoConventions.mockReturnValueOnce(primaryCtx).mockReturnValueOnce(secondaryCtx);

      const result = detectCrossRepoPatterns('/primary', ['/repos/secondary']);

      expect(result.patterns).toHaveLength(1);
      expect(result.patterns[0].deltas).toContain('secondary uses vitest for testing (primary uses jest)');
    });
  });

  describe('when secondary repo uses a different import style', () => {
    it('detects different import styles', () => {
      const primaryCtx = createMockContext({ importStyle: 'commonjs' });
      const secondaryCtx = createMockContext({ importStyle: 'esm' });

      mockDetectRepoConventions.mockReturnValueOnce(primaryCtx).mockReturnValueOnce(secondaryCtx);

      const result = detectCrossRepoPatterns('/primary', ['/repos/secondary']);

      expect(result.patterns).toHaveLength(1);
      expect(result.patterns[0].deltas).toContain('secondary uses esm imports (primary uses commonjs)');
    });
  });

  describe('when secondary repo uses different frameworks', () => {
    it('detects when secondary uses a framework primary lacks', () => {
      mockDetectRepoConventions.mockClear();
      const primaryCtx = createMockContext({ frameworks: [] });
      const secondaryCtx = createMockContext({ frameworks: ['NestJS'] });

      mockDetectRepoConventions.mockReturnValueOnce(primaryCtx).mockReturnValueOnce(secondaryCtx);

      const result = detectCrossRepoPatterns('/primary', ['/repos/secondary']);

      expect(result.patterns).toHaveLength(1);
      expect(result.patterns[0].deltas).toContain('secondary uses NestJS');
      expect(mockDetectRepoConventions.mock.calls).toHaveLength(2);
      expect(mockDetectRepoConventions.mock.calls[0][0]).toBe('/primary');
      expect(mockDetectRepoConventions.mock.calls[1][0]).toBe('/repos/secondary');
    });

    it('detects when primary uses a framework secondary lacks', () => {
      mockDetectRepoConventions.mockClear();
      const primaryCtx = createMockContext({ frameworks: ['NestJS'] });
      const secondaryCtx = createMockContext({ frameworks: [] });

      mockDetectRepoConventions.mockReturnValueOnce(primaryCtx).mockReturnValueOnce(secondaryCtx);

      const result = detectCrossRepoPatterns('/primary', ['/repos/secondary']);

      expect(result.patterns).toHaveLength(1);
      expect(result.patterns[0].deltas).toContain('secondary does not use NestJS (primary does)');
      expect(mockDetectRepoConventions.mock.calls).toHaveLength(2);
      expect(mockDetectRepoConventions.mock.calls[0][0]).toBe('/primary');
      expect(mockDetectRepoConventions.mock.calls[1][0]).toBe('/repos/secondary');
    });

    it('detects multiple framework differences only for new ones', () => {
      mockDetectRepoConventions.mockClear();
      const primaryCtx = createMockContext({ frameworks: ['NestJS'] });
      const secondaryCtx = createMockContext({ frameworks: ['NestJS', 'Next.js'] });

      mockDetectRepoConventions.mockReturnValueOnce(primaryCtx).mockReturnValueOnce(secondaryCtx);

      const result = detectCrossRepoPatterns('/primary', ['/repos/secondary']);

      expect(result.patterns).toHaveLength(1);
      expect(result.patterns[0].deltas).toContain('secondary uses Next.js');
      expect(result.patterns[0].deltas).not.toContain('secondary uses NestJS');
      expect(mockDetectRepoConventions.mock.calls).toHaveLength(2);
      expect(mockDetectRepoConventions.mock.calls[0][0]).toBe('/primary');
      expect(mockDetectRepoConventions.mock.calls[1][0]).toBe('/repos/secondary');
    });
  });

  describe('when secondary repo has error utilities the primary lacks', () => {
    it('detects error utilities present in secondary but not primary', () => {
      const primaryCtx = createMockContext({ errorHandlingPaths: [] });
      const secondaryCtx = createMockContext({
        errorHandlingPaths: ['/repos/secondary/src/utils/errors.ts'],
      });

      mockDetectRepoConventions.mockReturnValueOnce(primaryCtx).mockReturnValueOnce(secondaryCtx);

      const result = detectCrossRepoPatterns('/primary', ['/repos/secondary']);

      expect(result.patterns).toHaveLength(1);
      expect(result.patterns[0].deltas).toContain(
        'secondary has error utility at /repos/secondary/src/utils/errors.ts'
      );
    });
  });

  describe('when secondary repo uses a different naming pattern', () => {
    it('detects different naming patterns', () => {
      const primaryCtx = createMockContext({ namingPattern: 'kebab-case' });
      const secondaryCtx = createMockContext({ namingPattern: 'camelCase' });

      mockDetectRepoConventions.mockReturnValueOnce(primaryCtx).mockReturnValueOnce(secondaryCtx);

      const result = detectCrossRepoPatterns('/primary', ['/repos/secondary']);

      expect(result.patterns).toHaveLength(1);
      expect(result.patterns[0].deltas).toContain('secondary uses camelCase naming (primary uses kebab-case)');
    });
  });

  describe('when primary is TypeScript and secondary is Go', () => {
    it('detects language differences', () => {
      const primaryCtx = createMockContext({ language: 'typescript' });
      const secondaryCtx = createMockContext({
        language: 'go',
        go: { modulePath: 'github.com/org/secondary' },
        linter: null,
        typescript: null,
        keyDependencies: [],
        importStyle: 'unknown',
      });

      mockDetectRepoConventions.mockReturnValueOnce(primaryCtx).mockReturnValueOnce(secondaryCtx);

      const result = detectCrossRepoPatterns('/primary', ['/repos/secondary']);

      expect(result.patterns).toHaveLength(1);
      expect(result.patterns[0].deltas).toContain('secondary uses go (primary uses typescript)');
    });
  });

  describe('when secondary repo uses a different git hooks tool', () => {
    it('detects different git hook tools', () => {
      const primaryCtx = createMockContext({
        gitHooks: [{ tool: 'lefthook', hooks: { 'pre-commit': ['yarn lint'] } }],
      });
      const secondaryCtx = createMockContext({
        gitHooks: [{ tool: 'husky', hooks: { 'pre-commit': ['yarn lint'] } }],
      });

      mockDetectRepoConventions.mockReturnValueOnce(primaryCtx).mockReturnValueOnce(secondaryCtx);

      const result = detectCrossRepoPatterns('/primary', ['/repos/secondary']);

      expect(result.patterns).toHaveLength(1);
      expect(result.patterns[0].deltas).toContain(
        'secondary uses husky git hooks (primary uses lefthook)',
      );
    });

    it('detects when secondary has no git hooks but primary does', () => {
      const primaryCtx = createMockContext({
        gitHooks: [{ tool: 'lefthook', hooks: { 'pre-commit': ['yarn lint'] } }],
      });
      const secondaryCtx = createMockContext({ gitHooks: [] });

      mockDetectRepoConventions.mockReturnValueOnce(primaryCtx).mockReturnValueOnce(secondaryCtx);

      const result = detectCrossRepoPatterns('/primary', ['/repos/secondary']);

      expect(result.patterns).toHaveLength(1);
      expect(result.patterns[0].deltas).toContain('secondary has no git hooks (primary uses lefthook)');
    });

    it('detects when secondary has git hooks but primary has none', () => {
      const primaryCtx = createMockContext({ gitHooks: [] });
      const secondaryCtx = createMockContext({
        gitHooks: [{ tool: 'husky', hooks: { 'pre-commit': ['yarn lint'] } }],
      });

      mockDetectRepoConventions.mockReturnValueOnce(primaryCtx).mockReturnValueOnce(secondaryCtx);

      const result = detectCrossRepoPatterns('/primary', ['/repos/secondary']);

      expect(result.patterns).toHaveLength(1);
      expect(result.patterns[0].deltas).toContain('secondary uses husky git hooks');
    });
  });

  describe('when one secondary repo has identical conventions', () => {
    it('includes it with empty deltas and populated conventions alongside the differing repo', () => {
      const primaryCtx = createMockContext();
      const identicalCtx = createMockContext();
      const differentCtx = createMockContext({ importStyle: 'esm' });

      mockDetectRepoConventions
        .mockReturnValueOnce(primaryCtx)
        .mockReturnValueOnce(identicalCtx)
        .mockReturnValueOnce(differentCtx);
      mockHasMeaningfulConventionsData.mockReturnValue(true);

      const result = detectCrossRepoPatterns('/primary', ['/repos/identical', '/repos/different']);

      expect(result.patterns).toHaveLength(2);
      expect(result.patterns[0].repoName).toBe('identical');
      expect(result.patterns[0].deltas).toHaveLength(0);
      expect(result.patterns[0].conventions).toEqual(identicalCtx);
      expect(result.patterns[1].repoName).toBe('different');
    });
  });

  describe('when secondary repo has no meaningful data and no deltas', () => {
    it('excludes it from patterns and logs a WARN', () => {
      const sparseCtx = createMockContext({ linter: null, typescript: null, keyDependencies: [] });
      mockDetectRepoConventions.mockReturnValue(sparseCtx);
      mockHasMeaningfulConventionsData.mockReturnValue(false);

      const result = detectCrossRepoPatterns('/primary', ['/repos/sparse']);

      expect(result.patterns).toHaveLength(0);
      expect(mockAppendToLogFile).toHaveBeenCalledWith('WARN', expect.stringContaining('sparse'));
    });
  });
});

describe('formatCrossRepoPatternsPromptSection', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('when there are no patterns', () => {
    it('returns empty string', () => {
      const ctx: CrossRepoContext = { patterns: [] };
      expect(formatCrossRepoPatternsPromptSection(ctx)).toBe('');
    });
  });

  describe('when there are patterns with deltas', () => {
    it('produces correct output', () => {
      const ctx: CrossRepoContext = {
        patterns: [
          {
            repoName: 'service-api',
            deltas: [
              'service-api uses esm imports (primary uses commonjs)',
              'service-api uses biome linter (primary uses eslint)',
            ],
          },
          {
            repoName: 'service-worker',
            deltas: ['service-worker uses vitest for testing (primary uses jest)'],
          },
        ],
      };

      const result = formatCrossRepoPatternsPromptSection(ctx);

      expect(result).toBe(
        [
          'Patterns from related repositories:',
          'service-api:',
          '  - service-api uses esm imports (primary uses commonjs)',
          '  - service-api uses biome linter (primary uses eslint)',
          'service-worker:',
          '  - service-worker uses vitest for testing (primary uses jest)',
        ].join('\n')
      );
    });
  });

  describe('when a pattern has a conventions field', () => {
    it('renders the full conventions section instead of delta bullets', () => {
      const conventions = createMockContext();
      mockFormatRepoConventionsPromptSection.mockReturnValueOnce(
        'Repository conventions (svc):\n- Language: typescript\n- Linter: eslint',
      );

      const ctx: CrossRepoContext = {
        patterns: [{ repoName: 'svc', deltas: [], conventions }],
      };

      const result = formatCrossRepoPatternsPromptSection(ctx);

      expect(mockFormatRepoConventionsPromptSection).toHaveBeenCalledWith(conventions, 'svc');
      expect(result).toContain('Repository conventions (svc)');
      expect(result).toContain('eslint');
    });
  });
});

describe('detectCrossRepoPatterns with a secondary repo whose JS lives in a child dir', () => {
  let tempRoot: string;

  beforeEach(() => {
    const actual = jest.requireActual<typeof import('./detect-repo-conventions')>('./detect-repo-conventions');
    mockDetectRepoConventions.mockReset();
    mockDetectRepoConventions.mockImplementation(actual.detectRepoConventions);
    mockHasMeaningfulConventionsData.mockImplementation(actual.hasMeaningfulConventionsData);
    mockFormatRepoConventionsPromptSection.mockImplementation(actual.formatRepoConventionsPromptSection);
    tempRoot = jest.requireActual<typeof import('node:fs')>('node:fs')
      .mkdtempSync(jest.requireActual<typeof import('node:path')>('node:path').join(jest.requireActual<typeof import('node:os')>('node:os').tmpdir(), 'wf-cross-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.requireActual<typeof import('node:fs')>('node:fs').rmSync(tempRoot, { recursive: true, force: true });
  });

  it('takes the no conventions data path for a plain single-package secondary repo', () => {
    const fsActual = jest.requireActual<typeof import('node:fs')>('node:fs');
    const pathActual = jest.requireActual<typeof import('node:path')>('node:path');
    const primaryDir = pathActual.join(tempRoot, 'primary');
    const secondaryDir = pathActual.join(tempRoot, 'plain');
    fsActual.mkdirSync(primaryDir);
    fsActual.mkdirSync(secondaryDir);
    fsActual.writeFileSync(pathActual.join(primaryDir, 'package.json'), '{}');
    fsActual.writeFileSync(pathActual.join(secondaryDir, 'package.json'), '{}');

    mockHasMeaningfulConventionsData.mockClear();

    const result = detectCrossRepoPatterns(primaryDir, [secondaryDir]);

    expect(mockHasMeaningfulConventionsData.mock.results.map(r => r.value)).toEqual([false]);
    expect(result.patterns).toHaveLength(0);
  });

  it('compares the child project and keeps the Python sibling in the secondary conventions', () => {
    const fsActual = jest.requireActual<typeof import('node:fs')>('node:fs');
    const pathActual = jest.requireActual<typeof import('node:path')>('node:path');
    const primaryDir = pathActual.join(tempRoot, 'primary');
    const secondaryDir = pathActual.join(tempRoot, 'flagsmith');
    fsActual.mkdirSync(primaryDir);
    fsActual.mkdirSync(pathActual.join(secondaryDir, 'frontend'), { recursive: true });
    fsActual.mkdirSync(pathActual.join(secondaryDir, 'api'));
    fsActual.writeFileSync(pathActual.join(primaryDir, 'package.json'), JSON.stringify({ devDependencies: { jest: '^30' } }));
    fsActual.writeFileSync(pathActual.join(primaryDir, 'tsconfig.json'), '{}');
    fsActual.writeFileSync(pathActual.join(secondaryDir, 'frontend', 'package.json'), JSON.stringify({ devDependencies: { vitest: '^1' } }));
    fsActual.writeFileSync(pathActual.join(secondaryDir, 'api', 'pyproject.toml'), '[tool.ruff]');

    const result = detectCrossRepoPatterns(primaryDir, [secondaryDir]);

    expect(mockDetectRepoConventions).toHaveBeenCalledTimes(2);
    expect(mockDetectRepoConventions.mock.calls.map(call => call[0])).toEqual([primaryDir, secondaryDir]);
    expect(result.patterns).toHaveLength(1);
    expect(result.patterns[0].deltas).toContain('flagsmith uses javascript (primary uses typescript)');
    expect(result.patterns[0].conventions?.siblingProjects).toEqual([
      { dir: pathActual.join(secondaryDir, 'api'), ecosystem: 'python' },
    ]);
  });
});
