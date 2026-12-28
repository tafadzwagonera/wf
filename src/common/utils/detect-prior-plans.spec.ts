import * as fs from 'fs';
import * as path from 'path';
import * as priorPlansModule from './detect-prior-plans';
import * as sourceRepoModule from './resolve-worktree-source-repo';
import {
  detectPriorPlans,
  extractPlanKeywords,
  extractContentKeywords,
  extractTopicKeywords,
  formatPriorPlansPromptSection,
  correlatePlans,
  formatPlanCorrelationPromptSection,
  formatPlanCorrelationReport,
  gatherPlanCorrelation,
  type PriorPlanContext,
  type PriorPlanSummary,
  type PlanCorrelationResult,
} from './detect-prior-plans';
import { parsePlanArtifact, readPlanArtifactManifest } from './plan-artifact';
import { appendToLogFile } from '../logger/log-file-writer';
import { readHeadContent } from '../../integrations/ai/adapters/bash-file-changes';

jest.mock('fs');
jest.mock('./wf-paths', () => ({
  getWfHomeDir: () => '/fake/.wf',
}));
jest.mock('../logger/log-file-writer');
jest.mock('../../integrations/ai/adapters/bash-file-changes', () => ({
  readHeadContent: jest.fn(),
}));
jest.mock('./plan-artifact', () => {
  const actual = jest.requireActual('./plan-artifact');
  return {
    ...actual,
    parsePlanArtifact: jest.fn(),
    readPlanArtifactManifest: jest.fn(),
  };
});

const REPO_NAME = 'repo';
const REPO_DIR = `/fake/.wf/${REPO_NAME}`;
const JIRA_DIR = path.join(REPO_DIR, 'jira');
const ARCHIVE_DIR = path.join(REPO_DIR, 'history');
const NESTED_ARCHIVE_DIR = path.join(ARCHIVE_DIR, '2026');

const mockReadHeadContent = readHeadContent as jest.MockedFunction<typeof readHeadContent>;
const mockExistsSync = fs.existsSync as jest.MockedFunction<typeof fs.existsSync>;
const mockReadFileSync = fs.readFileSync as jest.MockedFunction<typeof fs.readFileSync>;
const mockReaddirSync = fs.readdirSync as jest.Mock;
const mockStatSync = fs.statSync as jest.MockedFunction<typeof fs.statSync>;
const mockParsePlanArtifact = parsePlanArtifact as jest.MockedFunction<typeof parsePlanArtifact>;
const mockReadPlanArtifactManifest = readPlanArtifactManifest as jest.MockedFunction<typeof readPlanArtifactManifest>;

const createMockPlanJson = (overrides: Record<string, unknown> = {}) => ({
  action: 'fix',
  summary: 'Fix PricingService timeout',
  steps: [{ description: 'Inspect PricingService' }, { description: 'Patch BookingController timeout handling' }],
  estimatedComplexity: 'medium',
  affectedFiles: ['src/pricing/pricing.service.ts'],
  risks: [{ description: 'ECONNREFUSED can still surface during timeout spikes', severity: 'medium' }],
  ...overrides,
});

const createMockPriorPlanSummary = (overrides: Partial<PriorPlanSummary> = {}): PriorPlanSummary => ({
  title: 'Fix PricingService timeout',
  summary: 'Fix PricingService timeout',
  filename: '2026-07-01-abc123-fix-plan.json',
  artifactPath: `${JIRA_DIR}/2026-07-01-abc123-fix-plan.json`,
  keywords: ['PricingService'],
  steps: ['Inspect PricingService'],
  action: 'fix',
  estimatedComplexity: 'medium',
  ticketKey: 'PROJ-123',
  ...overrides,
});

const createMockPriorPlanContext = (overrides: Partial<PriorPlanContext> = {}): PriorPlanContext => ({
  plans: [],
  repoName: REPO_NAME,
  ...overrides,
});

const createMockDirent = (name: string, isDir: boolean): fs.Dirent =>
  ({
    name,
    isDirectory: () => isDir,
    isFile: () => !isDir,
  }) as fs.Dirent;
const createMockStat = (mtimeMs: number): fs.Stats => ({ mtimeMs }) as fs.Stats;

describe('extractPlanKeywords', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('extracts file paths, component names, and error patterns from plan content', () => {
    const result = extractPlanKeywords(
      createMockPlanJson({
        affectedFiles: ['src/pricing/pricing.service.ts'],
        steps: [{ description: 'Inspect PricingService and BookingController' }],
        risks: [{ description: 'Timeout can still throw ECONNREFUSED', severity: 'medium' }],
      }) as any
    );

    expect(result).toContain('src/pricing/pricing.service.ts');
    expect(result).toContain('PricingService');
    expect(result).toContain('BookingController');
    expect(result).toContain('timeout');
    expect(result).toContain('ECONNREFUSED');
  });

  it('includes filePath values from FileEntry-shaped affected files', () => {
    const result = extractPlanKeywords(
      createMockPlanJson({
        affectedFiles: [{ filePath: 'src/billing/billing.service.ts', status: 'found' }],
      }) as any
    );

    expect(result).toContain('src/billing/billing.service.ts');
  });

  it('deduplicates repeated keywords', () => {
    const result = extractPlanKeywords(
      createMockPlanJson({
        summary: 'PricingService timeout',
        steps: [{ description: 'Inspect PricingService' }],
        affectedFiles: ['src/pricing/pricing.service.ts', 'src/pricing/pricing.service.ts'],
        risks: [{ description: 'timeout', severity: 'medium' }],
      }) as any
    );

    expect(result.filter(keyword => keyword === 'PricingService')).toHaveLength(1);
    expect(result.filter(keyword => keyword === 'src/pricing/pricing.service.ts')).toHaveLength(1);
  });
});

describe('extractContentKeywords', () => {
  it('extracts file paths from text', () => {
    const result = extractContentKeywords('Error in src/pricing/pricing.service.ts');
    expect(result).toContain('src/pricing/pricing.service.ts');
  });

  it('extracts component names from text', () => {
    const result = extractContentKeywords('Fix PricingService and BookingController');
    expect(result).toContain('PricingService');
    expect(result).toContain('BookingController');
  });

  it('extracts error patterns from text', () => {
    const result = extractContentKeywords('Got ECONNREFUSED and timeout errors');
    expect(result.some(k => k.toLowerCase() === 'econnrefused')).toBe(true);
    expect(result.some(k => k.toLowerCase() === 'timeout')).toBe(true);
  });

  it('deduplicates results', () => {
    const result = extractContentKeywords('PricingService PricingService PricingService');
    expect(result.filter(k => k === 'PricingService')).toHaveLength(1);
  });
});

describe('detectPriorPlans', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('returns empty plans when the repo directory does not exist', () => {
    mockExistsSync.mockReturnValue(false);

    expect(detectPriorPlans(REPO_NAME)).toEqual({ plans: [], repoName: REPO_NAME });
  });

  it('finds canonical plan artifacts and extracts manifest ticket keys', () => {
    mockExistsSync.mockReturnValue(true);
    mockReaddirSync.mockImplementation((dir: fs.PathLike, opts?: unknown) => {
      const value = String(dir);
      if (value === REPO_DIR && opts && (opts as { withFileTypes?: boolean }).withFileTypes) {
        return [createMockDirent('jira', true), createMockDirent('history', true)];
      }
      if (value === JIRA_DIR) {
        return [];
      }
      if (value === ARCHIVE_DIR && opts && (opts as { withFileTypes?: boolean }).withFileTypes) {
        return [createMockDirent('2026', true)];
      }
      if (value === NESTED_ARCHIVE_DIR) {
        return [createMockDirent('2026-07-01-abc123-fix-plan.json', false), createMockDirent('notes.md', false)];
      }
      return [];
    });
    mockStatSync.mockReturnValue(createMockStat(1000));
    mockReadFileSync.mockReturnValue(JSON.stringify(createMockPlanJson()));
    mockParsePlanArtifact.mockReturnValue(createMockPlanJson() as any);
    mockReadPlanArtifactManifest.mockReturnValue({
      artifactPath: `${JIRA_DIR}/2026-07-01-abc123-fix-plan.json`,
      action: 'fix',
      createdAt: '2026-07-01T00:00:00.000Z',
      format: 'json',
      hash: 'abc123',
      sourceKind: 'ticket',
      sourceName: 'PROJ-123',
      ticketKey: 'PROJ-123',
    });

    const result = detectPriorPlans(REPO_NAME);

    expect(result.plans).toHaveLength(1);
    expect(result.plans[0].topicKeywords).toEqual(expect.arrayContaining(['inspect', 'pricingservice', 'bookingcontroller']));
    expect(result.plans[0]).toEqual(
      expect.objectContaining({
        filename: '2026-07-01-abc123-fix-plan.json',
        ticketKey: 'PROJ-123',
        steps: ['Inspect PricingService', 'Patch BookingController timeout handling'],
        artifactPath: expect.any(String),
      })
    );
  });

  it('also reads plans stored under the extra repo names', () => {
    const sourceRepoDir = '/fake/.wf/source-repo';
    mockExistsSync.mockReturnValue(true);
    mockReaddirSync.mockImplementation((dir: fs.PathLike) => {
      const value = String(dir);
      if (value === REPO_DIR) return [createMockDirent('2026-07-01-aaa111-fix-plan.json', false)];
      if (value === sourceRepoDir) return [createMockDirent('2026-06-01-bbb222-fix-plan.json', false)];
      return [];
    });
    mockStatSync.mockImplementation((filePath: fs.PathLike) =>
      createMockStat(String(filePath).includes('aaa111') ? 2000 : 1000));
    mockReadFileSync.mockReturnValue(JSON.stringify(createMockPlanJson()));
    mockParsePlanArtifact.mockReturnValue(createMockPlanJson() as any);
    mockReadPlanArtifactManifest.mockReturnValue(null);

    const result = detectPriorPlans(REPO_NAME, { alsoRepoNames: ['source-repo'] });

    expect(result.repoName).toBe(REPO_NAME);
    expect(result.plans.map(plan => plan.artifactPath)).toEqual([
      path.join(REPO_DIR, '2026-07-01-aaa111-fix-plan.json'),
      path.join(sourceRepoDir, '2026-06-01-bbb222-fix-plan.json'),
    ]);
  });

  it('sorts plans by mtime descending and respects limit', () => {
    mockExistsSync.mockReturnValue(true);
    mockReaddirSync.mockImplementation((dir: fs.PathLike, opts?: unknown) => {
      const value = String(dir);
      if (value === REPO_DIR && opts && (opts as { withFileTypes?: boolean }).withFileTypes) {
        return [createMockDirent('history', true)];
      }
      if (value === ARCHIVE_DIR && opts && (opts as { withFileTypes?: boolean }).withFileTypes) {
        return [createMockDirent('2026', true)];
      }
      if (value === NESTED_ARCHIVE_DIR) {
        return [
          createMockDirent('2026-07-01-aaa111-fix-plan.json', false),
          createMockDirent('2026-07-02-bbb222-fix-plan.json', false),
          createMockDirent('2026-07-03-ccc333-fix-plan.json', false),
        ];
      }
      return [];
    });
    mockStatSync.mockImplementation((filePath: fs.PathLike) => {
      const value = String(filePath);
      if (value.includes('aaa111')) return createMockStat(1000);
      if (value.includes('bbb222')) return createMockStat(3000);
      if (value.includes('ccc333')) return createMockStat(2000);
      return createMockStat(0);
    });
    mockReadFileSync.mockReturnValue(JSON.stringify(createMockPlanJson()));
    mockParsePlanArtifact.mockImplementation(
      (content: string, filePath: string) =>
        createMockPlanJson({
          summary: path.basename(filePath),
        }) as any
    );
    mockReadPlanArtifactManifest.mockReturnValue(null);

    const result = detectPriorPlans(REPO_NAME, { limit: 2 });

    expect(result.plans).toHaveLength(2);
    expect(result.plans[0].summary).toBe('2026-07-02-bbb222-fix-plan.json');
    expect(result.plans[1].summary).toBe('2026-07-03-ccc333-fix-plan.json');
  });

  it('swallows parse and manifest read errors per file', () => {
    mockExistsSync.mockReturnValue(true);
    mockReaddirSync.mockImplementation((dir: fs.PathLike, opts?: unknown) => {
      const value = String(dir);
      if (value === REPO_DIR && opts && (opts as { withFileTypes?: boolean }).withFileTypes) {
        return [createMockDirent('history', true)];
      }
      if (value === ARCHIVE_DIR && opts && (opts as { withFileTypes?: boolean }).withFileTypes) {
        return [createMockDirent('2026', true)];
      }
      if (value === NESTED_ARCHIVE_DIR) {
        return [createMockDirent('2026-07-01-abc123-fix-plan.json', false)];
      }
      return [];
    });
    mockStatSync.mockReturnValue(createMockStat(1000));
    mockReadFileSync.mockReturnValue(JSON.stringify(createMockPlanJson()));
    mockParsePlanArtifact.mockImplementation(() => {
      throw new Error('invalid');
    });

    expect(() => detectPriorPlans(REPO_NAME)).not.toThrow();
    expect(detectPriorPlans(REPO_NAME)).toEqual({ plans: [], repoName: REPO_NAME });
  });
});

describe('correlatePlans', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('returns empty matches when no prior plans exist', () => {
    const result = correlatePlans('Fix PricingService timeout', createMockPriorPlanContext(), '/tmp/repo');
    expect(result.matches).toHaveLength(0);
    expect(result.repoName).toBe(REPO_NAME);
  });

  it('filters plans below Jaccard threshold', () => {
    const plans = createMockPriorPlanContext({
      plans: [
        createMockPriorPlanSummary({
          keywords: ['CompletelyUnrelatedKeyword', 'AnotherUnrelatedThing'],
        }),
      ],
    });

    const result = correlatePlans('Fix login page rendering issue', plans, '/tmp/repo');
    expect(result.matches).toHaveLength(0);
  });

  it('returns matches sorted by score descending', () => {
    const plans = createMockPriorPlanContext({
      plans: [
        createMockPriorPlanSummary({
          summary: 'Low overlap plan',
          filename: 'low.json',
          artifactPath: '/fake/low.json',
          keywords: ['PricingService'],
        }),
        createMockPriorPlanSummary({
          summary: 'High overlap plan',
          filename: 'high.json',
          artifactPath: '/fake/high.json',
          keywords: ['PricingService', 'timeout', 'ECONNREFUSED'],
        }),
      ],
    });

    mockReadFileSync.mockImplementation(() => {
      throw new Error('not found');
    });

    const result = correlatePlans('Fix PricingService timeout ECONNREFUSED error', plans, '/tmp/repo');

    if (result.matches.length >= 2) {
      expect(result.matches[0].overlapScore).toBeGreaterThanOrEqual(result.matches[1].overlapScore);
    }
  });

  it('loads source code from affected files in repoDir', () => {
    const artifactPath = '/fake/plan.json';
    const plans = createMockPriorPlanContext({
      plans: [
        createMockPriorPlanSummary({
          keywords: ['PricingService', 'timeout'],
          artifactPath,
        }),
      ],
    });

    mockReadFileSync.mockImplementation((input: fs.PathOrFileDescriptor) => {
      const filePath = String(input);
      if (filePath === artifactPath) {
        return JSON.stringify(createMockPlanJson());
      }
      if (filePath.includes('pricing.service.ts')) {
        return 'export class PricingService {}';
      }
      throw new Error('not found');
    });
    mockParsePlanArtifact.mockReturnValue(createMockPlanJson() as any);
    mockExistsSync.mockReturnValue(true);

    const result = correlatePlans('Fix PricingService timeout issues', plans, '/tmp/repo');

    expect(result.matches).toHaveLength(1);
    expect(result.matches[0].matchSource).toBe('keyword');
    expect(result.matches[0].affectedFiles).toContain('src/pricing/pricing.service.ts');
  });

  it('skips files that do not exist', () => {
    const artifactPath = '/fake/plan.json';
    const plans = createMockPriorPlanContext({
      plans: [
        createMockPriorPlanSummary({
          keywords: ['PricingService'],
          artifactPath,
        }),
      ],
    });

    mockReadFileSync.mockImplementation((input: fs.PathOrFileDescriptor) => {
      if (String(input) === artifactPath) {
        return JSON.stringify(createMockPlanJson());
      }
      throw new Error('not found');
    });
    mockParsePlanArtifact.mockReturnValue(createMockPlanJson() as any);
    mockExistsSync.mockImplementation((input: fs.PathLike) => {
      return !String(input).includes('pricing.service.ts');
    });

    const result = correlatePlans('Fix PricingService timeout', plans, '/tmp/repo');

    expect(result.matches).toHaveLength(1);
    expect(result.matches[0].sourceSnippets).toHaveLength(0);
  });

  it('skips binary files with null bytes', () => {
    const artifactPath = '/fake/plan.json';
    const plans = createMockPriorPlanContext({
      plans: [
        createMockPriorPlanSummary({
          keywords: ['PricingService'],
          artifactPath,
        }),
      ],
    });

    mockReadFileSync.mockImplementation((input: fs.PathOrFileDescriptor) => {
      if (String(input) === artifactPath) {
        return JSON.stringify(createMockPlanJson());
      }
      return 'binary\0content';
    });
    mockParsePlanArtifact.mockReturnValue(createMockPlanJson() as any);
    mockExistsSync.mockReturnValue(true);

    const result = correlatePlans('Fix PricingService timeout', plans, '/tmp/repo');

    expect(result.matches[0].sourceSnippets).toHaveLength(0);
  });

  it('respects maxTotalChars limit', () => {
    const artifactPath = '/fake/plan.json';
    const plans = createMockPriorPlanContext({
      plans: [
        createMockPriorPlanSummary({
          keywords: ['PricingService'],
          artifactPath,
        }),
      ],
    });

    mockReadFileSync.mockImplementation((input: fs.PathOrFileDescriptor) => {
      if (String(input) === artifactPath) {
        return JSON.stringify(
          createMockPlanJson({
            affectedFiles: ['src/a.ts', 'src/b.ts'],
          })
        );
      }
      return 'x'.repeat(100);
    });
    mockParsePlanArtifact.mockReturnValue(createMockPlanJson({ affectedFiles: ['src/a.ts', 'src/b.ts'] }) as any);
    mockExistsSync.mockReturnValue(true);

    const result = correlatePlans('Fix PricingService', plans, '/tmp/repo', {
      maxTotalChars: 50,
    });

    const totalContent = result.matches[0].sourceSnippets.reduce((sum, s) => sum + s.content.length, 0);
    expect(totalContent).toBeLessThanOrEqual(50);
  });
});

describe('correlatePlans worktree-prefixed affected paths', () => {
  const ARTIFACT_PATH = '/fake/plan.json';
  const SOURCE_CONTENT = 'export const a = 1;';

  const correlateWithAffectedFile = (
    affectedFile: string | string[], repoDir: string, existingPaths: string[], headContent: string | null = null
  ) => {
    mockReadHeadContent.mockImplementation((_dir: string, relativePath: string) =>
      relativePath === 'src/a.ts' ? headContent : null
    );
    const plans = createMockPriorPlanContext({
      plans: [createMockPriorPlanSummary({ keywords: ['PricingService'], artifactPath: ARTIFACT_PATH })],
    });
    mockReadFileSync.mockImplementation((input: fs.PathOrFileDescriptor) =>
      String(input) === ARTIFACT_PATH ? JSON.stringify(createMockPlanJson()) : SOURCE_CONTENT
    );
    mockParsePlanArtifact.mockReturnValue(createMockPlanJson({ affectedFiles: [affectedFile].flat() }) as any);
    mockExistsSync.mockImplementation((input: fs.PathLike) => existingPaths.includes(String(input)));
    return correlatePlans('Fix PricingService timeout', plans, repoDir);
  };

  const readCalls = () => mockReadFileSync.mock.calls.map(([input]) => String(input));

  beforeEach(() => {
    mockReadFileSync.mockClear();
    jest.mocked(appendToLogFile).mockClear();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('loads the snippet from the repo-relative path when the affected path carries a worktree prefix', () => {
    const result = correlateWithAffectedFile('wf-2026-12-04-abc/src/a.ts', '/repos/wf', ['/repos/wf/src/a.ts']);

    expect(result.matches[0].sourceSnippets).toEqual([{ filePath: 'src/a.ts', content: SOURCE_CONTENT }]);
    expect(readCalls()).toContain('/repos/wf/src/a.ts');
  });

  it('loads the snippet when run from inside the worktree directory', () => {
    const result = correlateWithAffectedFile(
      'wf-2026-12-04-abc/src/a.ts', '/repos/wf-2026-12-04-abc', ['/repos/wf-2026-12-04-abc/src/a.ts']
    );

    expect(result.matches[0].sourceSnippets).toEqual([{ filePath: 'src/a.ts', content: SOURCE_CONTENT }]);
    expect(readCalls()).toContain('/repos/wf-2026-12-04-abc/src/a.ts');
  });

  it('loads an unprefixed affected path as written', () => {
    const result = correlateWithAffectedFile('src/a.ts', '/repos/wf', ['/repos/wf/src/a.ts']);

    expect(result.matches[0].sourceSnippets).toEqual([{ filePath: 'src/a.ts', content: SOURCE_CONTENT }]);
    expect(readCalls()).toContain('/repos/wf/src/a.ts');
  });

  it('reads a real top-level folder that starts with the repo name as written', () => {
    const result = correlateWithAffectedFile('wf-tools/x.ts', '/repos/wf', ['/repos/wf/wf-tools/x.ts']);

    expect(result.matches[0].sourceSnippets).toEqual([{ filePath: 'wf-tools/x.ts', content: SOURCE_CONTENT }]);
    expect(readCalls()).toContain('/repos/wf/wf-tools/x.ts');
  });

  it('reads the committed HEAD content when the worktree deleted a planned file from disk', () => {
    const result = correlateWithAffectedFile(
      'wf-2026-12-04-abc/src/a.ts', '/repos/wf-2026-12-04-abc', [], SOURCE_CONTENT
    );

    expect(mockReadHeadContent).toHaveBeenCalledWith('/repos/wf-2026-12-04-abc', 'src/a.ts');
    expect(result.matches[0].sourceSnippets).toEqual([{ filePath: 'src/a.ts', content: SOURCE_CONTENT }]);
    expect(result.matches[0].unreadablePaths).toEqual([]);
  });

  it.each(['wf/src/a.ts', 'wf-2026-12-04-other/src/a.ts', 'a/b/src/a.ts'])(
    'loads %s by dropping leading segments until a file exists in the repo',
    affectedFile => {
      const worktreeDir = '/repos/wf-2026-12-04-abc';

      const result = correlateWithAffectedFile(affectedFile, worktreeDir, [`${worktreeDir}/src/a.ts`]);

      expect(result.matches[0].sourceSnippets).toEqual([{ filePath: 'src/a.ts', content: SOURCE_CONTENT }]);
      expect(result.matches[0].unreadablePaths).toEqual([]);
    }
  );

  it('never shortens a path below two segments, so a bare filename does not match a root file', () => {
    const result = correlateWithAffectedFile('wf/src/a.ts', '/repos/wf', ['/repos/wf/a.ts']);

    expect(result.matches[0].sourceSnippets).toHaveLength(0);
    expect(result.matches[0].unreadablePaths).toEqual(['wf/src/a.ts']);
  });

  it.each(['wf/a.ts', 'wf-some-plan/a.ts'])('loads a root file from the prefixed path %s', affectedFile => {
    const result = correlateWithAffectedFile(affectedFile, '/repos/wf', ['/repos/wf/a.ts']);

    expect(result.matches[0].sourceSnippets).toEqual([{ filePath: 'a.ts', content: SOURCE_CONTENT }]);
    expect(result.matches[0].unreadablePaths).toEqual([]);
  });

  it('reads a single-segment affected path as written', () => {
    const result = correlateWithAffectedFile('a.ts', '/repos/wf', ['/repos/wf/a.ts']);

    expect(result.matches[0].sourceSnippets).toEqual([{ filePath: 'a.ts', content: SOURCE_CONTENT }]);
  });

  it('logs the original and resolved path when a shorter ending matched', () => {
    correlateWithAffectedFile('wf/src/a.ts', '/repos/wf', ['/repos/wf/src/a.ts']);

    expect(appendToLogFile).toHaveBeenCalledWith(
      'INFO',
      'prior-plans.snippet.resolved-shorter-path repoDir=/repos/wf original=wf/src/a.ts resolved=src/a.ts',
      'detect-prior-plans'
    );
  });

  it('does not log when the path matched as written', () => {
    correlateWithAffectedFile('src/a.ts', '/repos/wf', ['/repos/wf/src/a.ts']);

    expect(appendToLogFile).not.toHaveBeenCalledWith(
      'INFO', expect.stringContaining('resolved-shorter-path'), 'detect-prior-plans'
    );
  });

  it('keeps one snippet when several affected paths resolve to the same file', () => {
    const result = correlateWithAffectedFile(
      ['wf/src/a.ts', 'wf-other/src/a.ts'], '/repos/wf', ['/repos/wf/src/a.ts']
    );

    expect(result.matches[0].sourceSnippets).toEqual([{ filePath: 'src/a.ts', content: SOURCE_CONTENT }]);
  });

  it('reports a path that exists in neither form as unreadable and prints it in the report', () => {
    const result = correlateWithAffectedFile('wf-2026-12-04-abc/src/a.ts', '/repos/wf', []);

    expect(result.matches[0].sourceSnippets).toHaveLength(0);
    expect(result.matches[0].unreadablePaths).toEqual(['wf-2026-12-04-abc/src/a.ts']);
    expect(readCalls()).not.toContain('/repos/wf/src/a.ts');
    expect(formatPlanCorrelationReport(result)).toContain(
      '    unreadable source paths: wf-2026-12-04-abc/src/a.ts'
    );
  });
});

describe('correlatePlans short-content scoring', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('matches a bare filename in the content against a full path stored on the plan', () => {
    const plans = createMockPriorPlanContext({
      plans: [createMockPriorPlanSummary({
        keywords: ['shop/app/components/common/CommonIconCardPanel.vue', '/app/utils/cta-link-attrs.ts'],
        topicKeywords: [],
      })],
    });

    const result = correlatePlans('The computed in CommonIconCardPanel.vue:78 is duplicated.', plans, '/tmp/repo');

    expect(result.matches).toHaveLength(1);
    expect(result.matches[0].matchSource).toBe('keyword');
    expect(result.matches[0].sharedKeywords).toEqual(['CommonIconCardPanel.vue']);
  });

  it('does not match a path on a mid-segment suffix', () => {
    const plans = createMockPriorPlanContext({
      plans: [createMockPriorPlanSummary({ keywords: ['src/NotCardPanel.vue'], topicKeywords: [] })],
    });

    const result = correlatePlans('Edit CardPanel.vue', plans, '/tmp/repo');

    expect(result.matches).toHaveLength(0);
  });

  it('scores a short ticket against a long plan by the smaller keyword set', () => {
    const filler = Array.from({ length: 30 }, (_, i) => `filler${String.fromCharCode(97 + (i % 26))}${i}`);
    const plans = createMockPriorPlanContext({
      plans: [createMockPriorPlanSummary({
        keywords: ['PricingService', ...filler.map(word => `src/${word}.ts`)],
        topicKeywords: ['continuation', 'stall', 'evidence', 'budget', ...filler],
      })],
    });

    const result = correlatePlans('PricingService continuation stall evidence budget', plans, '/tmp/repo');

    expect(result.matches).toHaveLength(1);
    expect(result.matches[0].matchSource).toBe('both');
    expect(result.matches[0].overlapScore).toBeCloseTo(1);
  });
});

describe('formatPlanCorrelationPromptSection', () => {
  it('returns empty string when no matches', () => {
    expect(formatPlanCorrelationPromptSection({ matches: [], repoName: 'test' })).toBe('');
  });

  it('includes action, overlap score, and shared keywords for keyword matches', () => {
    const result: PlanCorrelationResult = {
      matches: [
        {
          summary: 'Fix PricingService timeout',
          filename: 'plan.json',
          action: 'fix',
          estimatedComplexity: 'medium',
          overlapScore: 0.45,
          sharedKeywords: ['PricingService', 'timeout'],
          matchSource: 'keyword',
          affectedFiles: ['src/pricing.ts'],
          sourceSnippets: [],
        },
      ],
      repoName: 'test-repo',
    };

    const output = formatPlanCorrelationPromptSection(result);
    expect(output).toContain('Prior plan correlation (test-repo):');
    expect(output).toContain('[fix] Fix PricingService timeout');
    expect(output).toContain('overlap: 0.45');
    expect(output).toContain('shared: PricingService, timeout');
    expect(output).toContain('Affected: src/pricing.ts');
  });

  it('includes source snippets', () => {
    const result: PlanCorrelationResult = {
      matches: [
        {
          summary: 'Fix timeout',
          filename: 'plan.json',
          action: 'fix',
          overlapScore: 0.5,
          sharedKeywords: ['timeout'],
          matchSource: 'keyword',
          sourceSnippets: [{ filePath: 'src/service.ts', content: 'export class Service {}' }],
        },
      ],
      repoName: 'test',
    };

    const output = formatPlanCorrelationPromptSection(result);
    expect(output).toContain('Source (src/service.ts):');
    expect(output).toContain('export class Service {}');
  });

  it('caps at 5 matches', () => {
    const matches = Array.from({ length: 7 }, (_, i) => ({
      summary: `Plan ${i + 1}`,
      filename: `plan-${i}.json`,
      action: 'fix' as const,
      overlapScore: 0.5,
      sharedKeywords: ['k'],
      matchSource: 'keyword' as const,
      sourceSnippets: [],
    }));

    const output = formatPlanCorrelationPromptSection({ matches, repoName: 'test' });
    expect(output).toContain('Plan 5');
    expect(output).not.toContain('Plan 6');
  });

  it('ends an over-long section with an ellipsis within the character cap', () => {
    const match = {
      summary: 'Plan',
      filename: 'plan.json',
      action: 'fix' as const,
      overlapScore: 0.5,
      sharedKeywords: ['k'],
      matchSource: 'keyword' as const,
      sourceSnippets: [{ filePath: 'src/a.ts', content: 'y'.repeat(6000) }],
    };

    const output = formatPlanCorrelationPromptSection({ matches: [match], repoName: 'test' });
    expect(output).toHaveLength(5000);
    expect(output.endsWith('...')).toBe(true);
  });
});

describe('formatPriorPlansPromptSection', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('returns an empty string when no plans are present', () => {
    expect(formatPriorPlansPromptSection(createMockPriorPlanContext())).toBe('');
  });

  it('ends an over-long section with an ellipsis within the character cap', () => {
    const ctx = createMockPriorPlanContext({
      plans: [createMockPriorPlanSummary({ steps: ['step '.repeat(1000)] })],
    });

    const result = formatPriorPlansPromptSection(ctx);
    expect(result).toHaveLength(3000);
    expect(result.endsWith('...')).toBe(true);
    expect(result).not.toContain('…');
  });

  it('leaves a section within the character cap untouched', () => {
    const ctx = createMockPriorPlanContext({ plans: [createMockPriorPlanSummary({ steps: ['Patch it'] })] });

    expect(formatPriorPlansPromptSection(ctx)).not.toContain('...');
  });

  it('uses the given heading in place of the default one', () => {
    const ctx = createMockPriorPlanContext({ repoName: 'shop', plans: [createMockPriorPlanSummary()] });

    expect(formatPriorPlansPromptSection(ctx, 'Recent prior plans')).toMatch(/^Recent prior plans \(shop\):/);
    expect(formatPriorPlansPromptSection(ctx)).toMatch(/^Related prior plans \(shop\):/);
  });

  it('formats action, complexity, keywords, and steps', () => {
    const result = formatPriorPlansPromptSection(
      createMockPriorPlanContext({
        plans: [
          createMockPriorPlanSummary({
            action: 'fix',
            estimatedComplexity: 'medium',
            keywords: ['PricingService', 'timeout'],
            steps: ['Inspect PricingService', 'Patch BookingController timeout handling'],
          }),
        ],
      })
    );

    expect(result).toContain('Related prior plans (repo):');
    expect(result).toContain(
      '[fix] Fix PricingService timeout (complexity: medium, keywords: PricingService, timeout)'
    );
    expect(result).toContain('Steps: 1. Inspect PricingService; 2. Patch BookingController timeout handling');
  });

  it('caps the output at five plans', () => {
    const plans = Array.from({ length: 6 }, (_, index) =>
      createMockPriorPlanSummary({
        filename: `2026-07-0${index + 1}-abc${index}-fix-plan.json`,
        summary: `Plan ${index + 1}`,
      })
    );

    const result = formatPriorPlansPromptSection(createMockPriorPlanContext({ plans }));

    expect(result).toContain('Plan 5');
    expect(result).not.toContain('Plan 6');
  });
});

describe('extractTopicKeywords', () => {
  it('drops standard English stopwords', () => {
    expect(extractTopicKeywords('the and with from this that')).toEqual([]);
  });

  it('drops domain-generic words', () => {
    expect(extractTopicKeywords('plan step fix verification')).toEqual([]);
  });

  it('drops tokens shorter than 3 characters', () => {
    expect(extractTopicKeywords('xy continuation')).toEqual(['continuation']);
  });

  it('lowercases, strips punctuation, and dedupes', () => {
    expect(extractTopicKeywords('Continuation, STALL! continuation; stall.')).toEqual(['continuation', 'stall']);
  });

  it('returns an empty array for empty input', () => {
    expect(extractTopicKeywords('')).toEqual([]);
  });
});

describe('correlatePlans topic channel', () => {
  const TOPIC_CONTENT = 'continuation stall evidence budget truncation';
  const TOPIC_KEYWORDS = ['continuation', 'stall', 'evidence', 'budget', 'truncation'];

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('matches topic-only with empty sharedKeywords and populated sharedTopics', () => {
    const plans = createMockPriorPlanContext({
      plans: [createMockPriorPlanSummary({ keywords: [], topicKeywords: TOPIC_KEYWORDS })],
    });

    const result = correlatePlans(TOPIC_CONTENT, plans, '/tmp/repo', { topicJaccardThreshold: 0.3 });

    expect(result.matches).toHaveLength(1);
    expect(result.matches[0].matchSource).toBe('topic');
    expect(result.matches[0].sharedKeywords).toEqual([]);
    expect(result.matches[0].sharedTopics).toEqual(expect.arrayContaining(TOPIC_KEYWORDS));
    expect(result.matches[0].overlapScore).toBeCloseTo(1);
  });

  it('reports keyword matchSource and no sharedTopics for structural-only matches', () => {
    const plans = createMockPriorPlanContext({
      plans: [createMockPriorPlanSummary({ keywords: ['PricingService'], topicKeywords: [] })],
    });

    const result = correlatePlans('Fix PricingService', plans, '/tmp/repo', { topicJaccardThreshold: 0.3 });

    expect(result.matches).toHaveLength(1);
    expect(result.matches[0].matchSource).toBe('keyword');
    expect(result.matches[0].sharedTopics ?? []).toEqual([]);
  });

  it('reports both matchSource when both channels fire', () => {
    const plans = createMockPriorPlanContext({
      plans: [createMockPriorPlanSummary({ keywords: ['PricingService'], topicKeywords: TOPIC_KEYWORDS })],
    });

    const result = correlatePlans(`PricingService ${TOPIC_CONTENT}`, plans, '/tmp/repo', {
      topicJaccardThreshold: 0.3,
    });

    expect(result.matches).toHaveLength(1);
    expect(result.matches[0].matchSource).toBe('both');
    expect(result.matches[0].sharedKeywords).toEqual(['PricingService']);
    expect(result.matches[0].sharedTopics).toEqual(expect.arrayContaining(TOPIC_KEYWORDS));
  });

  it('excludes plans below both thresholds', () => {
    const plans = createMockPriorPlanContext({
      plans: [createMockPriorPlanSummary({ keywords: ['Other'], topicKeywords: ['alpha', 'bravo', 'charlie'] })],
    });

    const result = correlatePlans(TOPIC_CONTENT, plans, '/tmp/repo', { topicJaccardThreshold: 0.3 });

    expect(result.matches).toHaveLength(0);
  });

  it('excludes topic overlap above the ratio threshold but below the shared-token floor', () => {
    const plans = createMockPriorPlanContext({
      plans: [createMockPriorPlanSummary({ keywords: [], topicKeywords: ['continuation', 'stall'] })],
    });

    const result = correlatePlans('continuation stall', plans, '/tmp/repo', { topicJaccardThreshold: 0.3 });

    expect(result.matches).toHaveLength(0);
  });
});

describe('formatPlanCorrelationPromptSection topic matches', () => {
  it('renders Similar problem and omits the empty shared clause for topic-only matches', () => {
    const output = formatPlanCorrelationPromptSection({
      matches: [
        {
          summary: 'Fix stall',
          filename: 'plan.json',
          action: 'fix',
          overlapScore: 0.5,
          sharedKeywords: [],
          sharedTopics: ['continuation', 'stall'],
          matchSource: 'topic',
          sourceSnippets: [],
        },
      ],
      repoName: 'test',
    });

    expect(output).toContain('- [fix] Fix stall (overlap: 0.50)');
    expect(output).not.toContain('shared:');
    expect(output).toContain('  Similar problem: continuation, stall');
  });

  it('renders both shared keywords and Similar problem for both-channel matches', () => {
    const output = formatPlanCorrelationPromptSection({
      matches: [
        {
          summary: 'Fix stall',
          filename: 'plan.json',
          action: 'fix',
          overlapScore: 0.5,
          sharedKeywords: ['PricingService'],
          sharedTopics: ['continuation'],
          matchSource: 'both',
          sourceSnippets: [],
        },
      ],
      repoName: 'test',
    });

    expect(output).toContain('(overlap: 0.50, shared: PricingService)');
    expect(output).toContain('  Similar problem: continuation');
  });
});

describe('topic channel review hardening', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('drops all-digit tokens from topic keywords', () => {
    expect(extractTopicKeywords('continuation 1405 944 stall')).toEqual(['continuation', 'stall']);
  });

  it('ranks structural matches ahead of higher-scoring topic-only matches', () => {
    const plans = createMockPriorPlanContext({
      plans: [
        createMockPriorPlanSummary({ summary: 'Topic plan', keywords: [], topicKeywords: ['continuation', 'stall', 'evidence', 'budget'] }),
        createMockPriorPlanSummary({ summary: 'Structural plan', keywords: ['PricingService', 'OtherService'], topicKeywords: [] }),
      ],
    });

    const result = correlatePlans('PricingService continuation stall evidence budget', plans, '/tmp/repo');

    expect(result.matches.map(m => m.summary)).toEqual(['Structural plan', 'Topic plan']);
  });

  it('caps the Similar problem line at 10 topics', () => {
    const topics = Array.from({ length: 15 }, (_, i) => `topic${String.fromCharCode(97 + i)}`);
    const output = formatPlanCorrelationPromptSection({
      matches: [{
        summary: 'S', filename: 'p.json', action: 'fix', overlapScore: 0.5, sharedKeywords: [],
        sharedTopics: topics, matchSource: 'topic', sourceSnippets: [],
      }],
      repoName: 'test',
    });

    expect(output).toContain('topicj');
    expect(output).not.toContain('topick');
  });
});

describe('formatPlanCorrelationReport', () => {
  const createMockMatch = (matchSource: 'keyword' | 'topic' | 'both') => ({
    summary: 'S', filename: '2026-07-01-abc12345-fix-plan.json', action: 'fix' as const, overlapScore: 0.34,
    sharedKeywords: [], matchSource, sourceSnippets: [],
  });

  it('prints a single no-match line when there are no matches', () => {
    expect(formatPlanCorrelationReport({ matches: [], repoName: 'repo' }))
      .toEqual(['No prior plans correlated (repo)']);
  });

  it.each([
    ['keyword', 'file paths and symbols'],
    ['topic', 'problem wording'],
    ['both', 'file paths, symbols and problem wording'],
  ] as const)('prints a header and a line for a %s match', (matchSource, matchedOn) => {
    const lines = formatPlanCorrelationReport({ matches: [createMockMatch(matchSource)], repoName: 'repo' });

    expect(lines).toEqual([
      'Correlated prior plans (repo):',
      `  - 2026-07-01-abc12345-fix-plan.json [fix] overlap 0.34 / 1 (${matchedOn})`,
    ]);
  });
});

describe('gatherPlanCorrelation', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('detects prior plans for the repo basename and returns both objects', () => {
    const repoDir = '/work/my-repo';
    const detectedPlans = { plans: [], repoName: path.basename(repoDir) };
    const detectSpy = jest.spyOn(priorPlansModule, 'detectPriorPlans').mockReturnValue(detectedPlans);

    const result = gatherPlanCorrelation('some content', repoDir);

    expect(detectSpy).toHaveBeenCalledTimes(1);
    expect(detectSpy.mock.calls[0][0]).toBe(path.basename(repoDir));
    expect(result.priorPlans).toBe(detectedPlans);
    expect(result.planCorrelation).toEqual({ matches: [], repoName: 'my-repo' });
  });

  it('also detects prior plans of the repo a worktree was cut from', () => {
    const worktreeDir = '/work/my-repo-feature';
    jest.spyOn(sourceRepoModule, 'resolveWorktreeSourceRepoName').mockReturnValue('my-repo');
    const detectSpy = jest.spyOn(priorPlansModule, 'detectPriorPlans')
      .mockReturnValue({ plans: [], repoName: 'my-repo-feature' });

    gatherPlanCorrelation('some content', worktreeDir);

    expect(detectSpy).toHaveBeenCalledWith('my-repo-feature', { alsoRepoNames: ['my-repo'] });
  });
});
