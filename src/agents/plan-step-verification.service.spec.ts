import { Test, TestingModule } from '@nestjs/testing';
import { ExecutionError } from '../common/errors/app.error';
import {
  EVIDENCE_CEILING_CHARS,
  PlanStepVerificationService,
  StepAssessmentExhaustedError,
  applyPullCoverageDowngrades,
  buildStepAssessorPrompt,
  buildExecutionEvidenceSection,
  buildPlanStepVerificationPrompt,
  collectPushEvidence,
  isSameFindings,
  stripRepoNamePrefix,
  stripRepoPrefix,
  type PushEvidence,
} from './plan-step-verification.service';
import { PullStepAssessorService } from './pull-step-assessor.service';
import { AiService } from '../integrations/ai/ai.service';
import { GitService } from '../integrations/git/git.service';
import { CliPresenter } from '../common/presentation/cli-presenter.service';
import { ConfigurationError } from '../common/errors/app.error';
import { ASSESSOR_TURN_TIMEOUTS } from '../common/constants';
import { AiProviderError } from '../common/utils/errors';
import { stepAssessmentResponseJsonSchema, type StepAssessment } from '../plan';

type ExecCallback = (error: Error | null, result?: { stdout: string }) => void;

jest.mock('node:child_process', () => ({
  exec: jest.fn(),
  execFile: jest.fn(
    (_cmd: string, _args: string[], _opts: unknown, cb: (err: null, result: { stdout: string }) => void) => {
      cb(null, { stdout: '' });
    },
  ),
}));

jest.mock('node:fs', () => ({
  ...jest.requireActual('node:fs'),
  readFileSync: jest.fn(() => Buffer.from('')),
}));

jest.mock('../common/logger/log-file-writer', () => ({
  appendToLogFile: jest.fn(),
}));

const pullDirective = { source: 'user', mode: 'pull' } as const;

const pullResult = (statuses: StepAssessment[], inspectedPaths: string[] = []) => ({ statuses, inspectedPaths });

const createMockEvidence = (overrides: Partial<PushEvidence> = {}): PushEvidence => ({
  nameStatus: 'M\tsrc/a.ts',
  fileDiffSections: [],
  untrackedSections: [],
  budgetReport: { totalMeasured: 0, budget: 60_000, truncated: [], omitted: [] },
  sections: [],
  ...overrides,
});

describe('buildStepAssessorPrompt', () => {
  afterEach(() => jest.restoreAllMocks());

  it('numbers steps from 0', () => {
    const prompt = buildStepAssessorPrompt([{ index: 0, text: 'Step A' }, { index: 1, text: 'Step B' }], createMockEvidence());
    expect(prompt).toContain('[Plan step 0]');
    expect(prompt).toContain('[Plan step 1]');
  });

  it('asks the assessor to cite the unmet plan text and the inspected file', () => {
    const prompt = buildStepAssessorPrompt([{ index: 0, text: 'Step A' }], createMockEvidence());
    expect(prompt).toContain('quote the exact unmet plan text');
    expect(prompt).toContain('name the file you inspected');
    expect(prompt).toContain('exists in the current repository state, mark the step done');
    expect(prompt).toContain('Ignore failures in files outside this change\'s diff');
  });

  it('includes not-applicable rule', () => {
    const prompt = buildStepAssessorPrompt([{ index: 0, text: 'Step A' }], createMockEvidence());
    expect(prompt).toContain('not-applicable');
  });

  it('renders complete names and warns about omitted hunks', () => {
    const prompt = buildStepAssessorPrompt([{ index: 0, text: 'Step A' }], createMockEvidence({
      nameStatus: 'M\tsrc/a.ts\nM\tsrc/b.ts',
      fileDiffSections: ['### src/a.ts\ndiff a'],
      budgetReport: { totalMeasured: 9, budget: 5, truncated: [], omitted: ['src/b.ts'] },
    }));
    expect(prompt).toContain('Changed files (complete list)');
    expect(prompt).toContain('## Evidence completeness');
    expect(prompt).toContain('src/b.ts');
    expect(prompt).toMatch(/not-done:.*changed-files list/);
    expect(prompt).toMatch(/unverifiable: ONLY/);
    expect(prompt).toContain('disclosed evidence gap');
  });

  it('keeps the plain unverifiable rule and no completeness section when evidence has no gaps', () => {
    const prompt = buildStepAssessorPrompt([{ index: 0, text: 'Step A' }], createMockEvidence());
    expect(prompt).not.toContain('## Evidence completeness');
    expect(prompt).not.toContain('disclosed evidence gap');
    expect(prompt).toContain(
      '- unverifiable: ONLY for temporal, process, or investigation claims that evidence cannot in principle prove or disprove (requires missing field)',
    );
  });

  it('adds the red/green rules when steps carry RED or GREEN labels', () => {
    const prompt = buildStepAssessorPrompt(
      [{ index: 0, text: 'RED: Add a.spec.ts' }, { index: 1, text: 'GREEN: Implement a.ts' }],
      createMockEvidence(),
    );
    expect(prompt).toContain('Do not assume changes you cannot see.\n\n## Red/green rules');
  });

  it('separates the command evidence rules from the red/green rules with a blank line', () => {
    const result = buildStepAssessorPrompt(
      [{ index: 0, text: 'RED: Add a.spec.ts' }, { index: 1, text: 'GREEN: Implement a.ts' }],
      createMockEvidence(),
      { executionEvidence: { outcomes: [{ id: 'v1', command: 'yarn test', policy: 'enforced', status: 'passed' }], stagedFiles: [] } },
    );
    expect(result).toContain('judge by the diff.\n\n## Command evidence rules');
  });

  it('judges a GREEN step listed without its RED step by its production change alone', () => {
    const prompt = buildStepAssessorPrompt(
      [{ index: 2, text: 'GREEN: Implement X in src/a.ts' }],
      createMockEvidence(),
    );
    expect(prompt).toContain('## Red/green rules');
    expect(prompt).toContain('judge the GREEN step by its production change alone');
    expect(prompt).not.toContain('the preceding RED step' + ' is done');
  });

  it('omits the red/green rules for unlabelled steps', () => {
    const prompt = buildStepAssessorPrompt([{ index: 0, text: 'Step A' }], createMockEvidence());
    expect(prompt).not.toContain('## Red/green rules');
  });

  it('omits execution evidence section when called with two args', () => {
    const result = buildStepAssessorPrompt([{ index: 0, text: 'Step A' }], createMockEvidence());
    expect(result).not.toContain('## Command execution evidence');
  });

  it('inserts execution evidence section in order when called with three args', () => {
    const result = buildStepAssessorPrompt([{ index: 0, text: 'Step A' }], createMockEvidence(), {
      executionEvidence: {
        outcomes: [{ id: 'v1', command: 'yarn test', policy: 'enforced', status: 'passed' }],
        stagedFiles: [],
      },
    });
    expect(result).toContain('## Command execution evidence');
    expect(result.indexOf('## Per-file diffs')).toBeLessThan(result.indexOf('## Command execution evidence'));
    expect(result.indexOf('## Command execution evidence')).toBeLessThan(result.indexOf('## Status rules'));
    expect(result).toContain('## Command evidence rules');
    expect(result).toContain('Do not assume changes you cannot see.\n\n## Command evidence rules');
  });

  it('keeps the assessor rules on single lines', () => {
    const prompt = buildStepAssessorPrompt([{ index: 0, text: 'Step A' }], createMockEvidence(), {
      executionEvidence: {
        outcomes: [{ id: 'v1', command: 'yarn test', policy: 'enforced', status: 'passed' }],
        stagedFiles: [],
      },
    });
    expect(prompt).toContain('name the file you inspected. If the code that satisfies the quoted text exists in the current repository state, mark the step done. Ignore failures');
    expect(prompt).toContain('mark done — the implement stage intentionally leaves work staged; this satisfies the step');
  });

  it('places the implementer response after the execution evidence when a reply is given', () => {
    const prompt = buildStepAssessorPrompt([{ index: 0, text: 'Step A' }], createMockEvidence(), {
      executionEvidence: {
        outcomes: [{ id: 'v1', command: 'yarn test', policy: 'enforced', status: 'passed' }],
        stagedFiles: [],
      },
      implementerReply: 'r',
    });
    expect(prompt.indexOf('## Command execution evidence')).toBeLessThan(prompt.indexOf('## Implementer response'));
    expect(prompt.indexOf('## Implementer response')).toBeLessThan(prompt.indexOf('## Status rules'));
  });

  it('omits the implementer response heading without a reply', () => {
    const prompt = buildStepAssessorPrompt([{ index: 0, text: 'Step A' }], createMockEvidence(), {});
    expect(prompt).not.toContain('## Implementer response');
  });
});

describe('buildExecutionEvidenceSection', () => {
  afterEach(() => jest.restoreAllMocks());

  it('returns empty string when evidence is undefined', () => {
    expect(buildExecutionEvidenceSection(undefined)).toBe('');
  });

  it('renders a passed outcome without a fenced code block', () => {
    const result = buildExecutionEvidenceSection({
      outcomes: [{ id: 'v1', command: 'yarn test src/foo.spec.ts', policy: 'enforced', status: 'passed' }],
      stagedFiles: [],
    });
    expect(result).toContain('→ passed (exit 0; output not captured for passing commands) [policy: enforced]');
    expect(result).not.toContain('```');
  });

  it('renders a failed outcome with a fenced code block', () => {
    const result = buildExecutionEvidenceSection({
      outcomes: [{ id: 'v1', command: 'yarn test', policy: 'enforced', status: 'failed', output: 'FAIL\n1 test failed' }],
      stagedFiles: [],
    });
    expect(result).toContain('→ failed [policy: enforced]');
    expect(result).toContain('```');
    expect(result).toContain('FAIL');
  });

  it('caps failed output at 4000 characters with a truncated marker', () => {
    const result = buildExecutionEvidenceSection({
      outcomes: [{ id: 'v1', command: 'yarn test', policy: 'enforced', status: 'failed', output: 'x'.repeat(4001) }],
      stagedFiles: [],
    });
    expect(result).toContain('[truncated]');
  });

  it('renders a skipped outcome without a fence when output is absent', () => {
    const result = buildExecutionEvidenceSection({
      outcomes: [{ id: 'v1', command: 'yarn test', policy: 'enforced', status: 'skipped' }],
      stagedFiles: [],
    });
    expect(result).toContain('→ skipped [policy: enforced]');
    expect(result).not.toContain('```');
  });

  it('renders a skipped outcome with a fence when output is present', () => {
    const result = buildExecutionEvidenceSection({
      outcomes: [{ id: 'v1', command: 'yarn test', policy: 'enforced', status: 'skipped', output: 'skip reason' }],
      stagedFiles: [],
    });
    expect(result).toContain('→ skipped [policy: enforced]');
    expect(result).toContain('```');
    expect(result).toContain('skip reason');
  });

  it('renders placeholder, blocked policy, and staged none for empty outcomes with blocked policy', () => {
    const result = buildExecutionEvidenceSection({
      outcomes: [],
      commitPolicy: { allowsCommit: false, complexity: 'medium' },
      stagedFiles: [],
    });
    expect(result).toContain('(no verification commands were executed)');
    expect(result).toContain('Commit policy: blocked (complexity=medium)');
    expect(result).toContain('Staged files: none');
  });

  it('renders allowed commit policy line', () => {
    const result = buildExecutionEvidenceSection({
      outcomes: [],
      commitPolicy: { allowsCommit: true, complexity: 'low' },
      stagedFiles: [],
    });
    expect(result).toContain('Commit policy: allowed');
  });

  it('includes commits since baseline when present and omits when absent', () => {
    const withBaseline = buildExecutionEvidenceSection({ outcomes: [], stagedFiles: [], commitsSinceBaseline: 2 });
    expect(withBaseline).toContain('Commits created since baseline: 2');

    const withoutBaseline = buildExecutionEvidenceSection({ outcomes: [], stagedFiles: [] });
    expect(withoutBaseline).not.toContain('Commits created since baseline');
  });

  it('renders zero commits since baseline', () => {
    const result = buildExecutionEvidenceSection({ outcomes: [], stagedFiles: [], commitsSinceBaseline: 0 });
    expect(result).toContain('Commits created since baseline: 0');
  });
});

describe('collectPushEvidence', () => {
  afterEach(() => jest.restoreAllMocks());

  const mockDiffOutputs = (paths: string[], diffChars: number): jest.Mock => {
    const mockExecFile = jest.requireMock('node:child_process').execFile as jest.Mock;
    mockExecFile.mockClear();
    mockExecFile.mockImplementation((_cmd: string, args: string[], _opts: unknown, callback: ExecCallback) => {
      if (args.join(' ') === 'diff --name-status HEAD') {
        callback(null, { stdout: paths.map(filePath => `M\t${filePath}`).join('\n') });
        return;
      }
      callback(null, { stdout: 'x'.repeat(diffChars) });
    });
    return mockExecFile;
  };

  it('includes every hunk whole when 180k of diffs fits under the ceiling', async () => {
    mockDiffOutputs(Array.from({ length: 9 }, (_, index) => `src/${index}.ts`), 20_000);

    const evidence = await collectPushEvidence({ repoDir: '/repo', baseRef: 'HEAD', stepTexts: [] });

    expect(evidence.nameStatus).toContain('src/8.ts');
    expect(evidence.budgetReport.omitted).toEqual([]);
    expect(evidence.budgetReport.truncated).toEqual([]);
    expect(evidence.fileDiffSections).toHaveLength(9);
    expect(evidence.fileDiffSections[8]).toBe(`### src/8.ts\n${'x'.repeat(20_000)}`);
  });

  it('skips git calls and omits files past the fetch ceiling while keeping the full name list', async () => {
    const paths = Array.from({ length: 40 }, (_, index) => `src/${index}.ts`);
    const mockExecFile = mockDiffOutputs(paths, 20_000);

    const evidence = await collectPushEvidence({ repoDir: '/repo', baseRef: 'HEAD', stepTexts: [] });

    expect(evidence.nameStatus).toContain('src/39.ts');
    expect(evidence.budgetReport.omitted).toEqual(['src/36.ts', 'src/37.ts', 'src/38.ts', 'src/39.ts']);
    expect(mockExecFile).toHaveBeenCalledTimes(1 + 36);
  });

  it('prioritizes files named in plan steps and throws git failures', async () => {
    const mockExecFile = jest.requireMock('node:child_process').execFile as jest.Mock;
    mockExecFile.mockImplementation((_cmd: string, args: string[], _opts: unknown, callback: ExecCallback) => {
      const key = args.join(' ');
      if (key === 'diff --name-status HEAD') {
        callback(null, { stdout: Array.from({ length: 9 }, (_, index) => `M\tsrc/${index}.ts`).join('\n') });
        return;
      }
      callback(null, { stdout: 'x'.repeat(20_000) });
    });

    const evidence = await collectPushEvidence({ repoDir: '/repo', baseRef: 'HEAD', stepTexts: ['Edit src/8.ts'] });

    expect(evidence.fileDiffSections[0]).toContain('src/8.ts');
    mockExecFile.mockImplementation((_cmd: string, _args: string[], _opts: unknown, callback: ExecCallback) => callback(new Error('ENOBUFS')));
    await expect(collectPushEvidence({ repoDir: '/repo', baseRef: 'HEAD', stepTexts: [] })).rejects.toThrow('ENOBUFS');
  });

  it('prioritizes files named in plan affectedFiles', async () => {
    mockDiffOutputs(Array.from({ length: 3 }, (_, index) => `src/${index}.ts`), 100);

    const evidence = await collectPushEvidence({
      repoDir: '/repo', baseRef: 'HEAD', stepTexts: [], affectedFiles: ['src/2.ts'],
    });

    expect(evidence.fileDiffSections[0]).toContain('src/2.ts');
  });

  it('does not prioritize src/a.ts for a step that names only src/a.tsx', async () => {
    const mockExecFile = mockDiffOutputs(['src/a.ts', 'src/a.tsx'], 100);

    const evidence = await collectPushEvidence({ repoDir: '/repo', baseRef: 'HEAD', stepTexts: ['Edit src/a.tsx'] });

    expect(mockExecFile).toHaveBeenCalled();
    expect(evidence.fileDiffSections.map(section => section.split('\n')[0])).toEqual(['### src/a.tsx', '### src/a.ts']);
  });

  it('still prioritizes an affected file ahead of a path that only shares a name prefix', async () => {
    const mockExecFile = mockDiffOutputs(['src/a.ts', 'src/a.tsx', 'src/b.ts'], 100);

    const evidence = await collectPushEvidence({
      repoDir: '/repo', baseRef: 'HEAD', stepTexts: ['Edit src/a.tsx'], affectedFiles: ['src/b.ts'],
    });

    expect(mockExecFile).toHaveBeenCalled();
    expect(evidence.fileDiffSections.map(section => section.split('\n')[0]))
      .toEqual(['### src/a.tsx', '### src/b.ts', '### src/a.ts']);
  });

  it('renders 20k tracked and untracked sections whole instead of truncating them', async () => {
    mockDiffOutputs(['src/a.ts'], 20_000);

    const evidence = await collectPushEvidence({
      repoDir: '/repo', baseRef: 'HEAD', stepTexts: [],
      untrackedFiles: [{ path: 'src/new.ts', content: 'u'.repeat(20_000) }],
    });

    expect(evidence.untrackedSections[0]).toBe(`### src/new.ts\n\`\`\`\n${'u'.repeat(20_000)}\n\`\`\``);
    expect(evidence.fileDiffSections[0]).toHaveLength(`### src/a.ts\n`.length + 20_000);
    expect(evidence.budgetReport.truncated).toEqual([]);
  });

  it('orders untracked and tracked evidence by step mention rather than untracked-first', async () => {
    mockDiffOutputs(['src/tracked.ts'], 100);

    const evidence = await collectPushEvidence({
      repoDir: '/repo', baseRef: 'HEAD', stepTexts: ['Edit src/tracked.ts'],
      untrackedFiles: [{ path: 'src/new.ts', content: 'u' }],
    });

    expect(evidence.sections.map(section => section.path)).toEqual(['src/tracked.ts', 'src/new.ts']);
  });

  it('renders binary untracked files as placeholders and never reports them as gaps', async () => {
    mockDiffOutputs([], 0);

    const evidence = await collectPushEvidence({
      repoDir: '/repo', baseRef: 'HEAD', stepTexts: [],
      untrackedFiles: [{ path: 'img.png', content: '[binary file, 9 bytes]', binary: true }],
    });

    expect(evidence.untrackedSections).toEqual(['### img.png\n[binary file, 9 bytes]']);
    expect(evidence.budgetReport.omitted).toEqual([]);
  });

  it('assesses only-untracked changes with an empty changed-files list', async () => {
    mockDiffOutputs([], 0);

    const evidence = await collectPushEvidence({
      repoDir: '/repo', baseRef: 'HEAD', stepTexts: [],
      untrackedFiles: [{ path: 'src/new.ts', content: 'content' }],
    });

    expect(evidence.nameStatus).toBe('');
    expect(evidence.untrackedSections).toHaveLength(1);
    expect(evidence.budgetReport.budget).toBeGreaterThanOrEqual(7);
  });

  it('diffs the destination path for rename entries', async () => {
    const mockExecFile = jest.requireMock('node:child_process').execFile as jest.Mock;
    mockExecFile.mockImplementation((_cmd: string, args: string[], _opts: unknown, callback: ExecCallback) => {
      callback(null, { stdout: args.includes('--name-status') ? 'R100\tsrc/old.ts\tsrc/new.ts' : 'rename diff' });
    });
    const evidence = await collectPushEvidence({ repoDir: '/repo', baseRef: 'HEAD', stepTexts: [] });
    expect(evidence.fileDiffSections[0]).toContain('### src/new.ts');
  });
});

describe('stripRepoPrefix', () => {
  it('strips the repo basename prefix from free text and leaves other text alone', () => {
    expect(stripRepoPrefix('dummy-client-a/src/a.ts', '/repos/dummy-client-a')).toBe('src/a.ts');
    expect(stripRepoPrefix('src/a.ts', '/repos/dummy-client-a')).toBe('src/a.ts');
    expect(stripRepoPrefix('dummy-client-a/src/a.ts', '/')).toBe('dummy-client-a/src/a.ts');
  });
});

describe('stripRepoNamePrefix', () => {
  it('strips the repoDir basename prefix from a path mentioned in a step', () => {
    const steps = [{ index: 0, text: 'Regenerate dummy-client-a/specs/amplitude-tracking-plan.json via yarn tracking:plan' }];
    const result = stripRepoNamePrefix(steps, '/Users/dev/Projects/dummy-client-a');
    expect(result).toEqual([{ index: 0, text: 'Regenerate specs/amplitude-tracking-plan.json via yarn tracking:plan' }]);
  });

  it('strips every occurrence of the prefix within a single step', () => {
    const steps = [{ index: 0, text: 'Move dummy-client-a/a.ts to dummy-client-a/b.ts' }];
    const result = stripRepoNamePrefix(steps, '/repos/dummy-client-a');
    expect(result).toEqual([{ index: 0, text: 'Move a.ts to b.ts' }]);
  });

  it('preserves the intent of each step', () => {
    const steps = [{ index: 3, text: 'Touches dummy-client-a/a.ts', intent: 'goal' }];
    const result = stripRepoNamePrefix(steps, '/repos/dummy-client-a');
    expect(result).toEqual([{ index: 3, text: 'Touches a.ts', intent: 'goal' }]);
  });

  it('leaves steps with no repo-prefixed path unchanged', () => {
    const steps = [{ index: 0, text: 'Run yarn test and confirm it passes' }];
    const result = stripRepoNamePrefix(steps, '/repos/dummy-client-a');
    expect(result).toEqual(steps);
  });

  it('returns steps unchanged when repoDir has no basename', () => {
    const steps = [{ index: 0, text: 'Touches dummy-client-a/specs/plan.json' }];
    const result = stripRepoNamePrefix(steps, '/');
    expect(result).toEqual(steps);
  });
});

describe('buildPlanStepVerificationPrompt', () => {
  afterEach(() => jest.restoreAllMocks());

  it('includes the round header', () => {
    const pending: StepAssessment[] = [{ index: 0, status: 'not-done', missing: 'implementation' }];
    const prompt = buildPlanStepVerificationPrompt({ pending, round: 1, stallWindow: 3, stepTexts: new Map([[0, 'step text']]) });
    expect(prompt).toContain('Verification round 1 (stall window: 3)');
  });

  it('includes only the pending step text', () => {
    const pending: StepAssessment[] = [{ index: 1, status: 'partially-done', missing: 'edge case' }];
    const prompt = buildPlanStepVerificationPrompt({ pending, round: 2, stallWindow: 3, stepTexts: new Map([[1, 'step text']]) });
    expect(prompt).toContain('Step 1');
    expect(prompt).toContain('edge case');
  });

  it('always emits an enriched-text fallback and one missing line for a pending step', () => {
    const pending: StepAssessment[] = [{ index: 1, status: 'not-done', missing: undefined }];
    const prompt = buildPlanStepVerificationPrompt({ pending, round: 2, stepTexts: new Map() });

    expect(prompt).toContain('[Enriched step text unavailable]');
    expect((prompt.match(/Missing:/g) ?? [])).toHaveLength(1);
  });

  it('tells the agent to answer no-op steps with a one-line proof and a NO-CHANGE declaration', () => {
    const pending: StepAssessment[] = [{ index: 0, status: 'not-done', missing: 'x' }];
    const prompt = buildPlanStepVerificationPrompt({ pending, round: 1, stepTexts: new Map([[0, 'step text']]) });
    expect(prompt).toContain('single-line proof');
    expect(prompt).toContain('NO-CHANGE: <path>');
  });

  it('ends with the no-preamble instruction', () => {
    const pending: StepAssessment[] = [{ index: 0, status: 'not-done', missing: 'x' }];
    const prompt = buildPlanStepVerificationPrompt({ pending, round: 1, stallWindow: 3, stepTexts: new Map([[0, 'step text']]) });
    expect(prompt).toContain('Do not output any text or plan before making your first tool call');
  });

  it('labels each step header with its plan step number when planStepNumbers is given', () => {
    const pending: StepAssessment[] = [{ index: 1, status: 'not-done', missing: 'x' }];
    const prompt = buildPlanStepVerificationPrompt({
      pending, round: 1, stepTexts: new Map([[1, 'step text']]), planStepNumbers: [4, 7],
    });
    expect(prompt).toContain('Step 1 (not-done) - plan step 7');
  });

  it('keeps the step header unchanged when planStepNumbers is omitted', () => {
    const pending: StepAssessment[] = [{ index: 1, status: 'not-done', missing: 'x' }];
    const prompt = buildPlanStepVerificationPrompt({ pending, round: 1, stepTexts: new Map([[1, 'step text']]) });
    expect(prompt).toContain('Step 1 (not-done)\n');
    expect(prompt).not.toContain(' - plan step');
  });

  it('asks for the PLAN-PROBLEM report format and explains how to treat reported steps', () => {
    const pending: StepAssessment[] = [{ index: 0, status: 'not-done', missing: 'x' }];
    const prompt = buildPlanStepVerificationPrompt({ pending, round: 1, stepTexts: new Map([[0, 'step text']]) });
    expect(prompt).toContain('PLAN-PROBLEM: <step number from the Plan steps list> | <reason> | <what you did instead>');
    expect(prompt).not.toContain('say why in the final message');
    expect(prompt).toContain('If a step shows [IMPLEMENTER REPORTED PLAN PROBLEM], do not force exact conformance');
    expect(prompt.endsWith('Do not output any text or plan before making your first tool call.')).toBe(true);
  });
});

describe('PlanStepVerificationService', () => {
  let service: PlanStepVerificationService;
  let module: TestingModule;
  let mockAiExecute: jest.Mock;
  let mockGitGetStatus: jest.Mock;
  let mockPullAssess: jest.Mock;

  const makeModule = async (): Promise<TestingModule> =>
    Test.createTestingModule({
      providers: [
        PlanStepVerificationService,
        { provide: AiService, useValue: { execute: mockAiExecute } },
        { provide: GitService, useValue: { getStatus: mockGitGetStatus } },
        { provide: CliPresenter, useValue: { progress: jest.fn() } },
        { provide: PullStepAssessorService, useValue: { assess: mockPullAssess } },
      ],
    }).compile();

  const getMockAppendToLogFile = (): jest.Mock => jest.requireMock('../common/logger/log-file-writer').appendToLogFile;

  const makeRunParams = (overrides: Partial<Parameters<PlanStepVerificationService['run']>[0]> = {}) => ({
    steps: ['Step A'],
    planSummary: 'summary',
    repoDir: '/repo',
    sessionId: 'sess-1',
    stallWindow: 3,
    silent: true,
    runFixRound: jest.fn().mockResolvedValue({ sessionId: 'sess-2' }),
    ...overrides,
  });

  beforeEach(async () => {
    mockAiExecute = jest.fn();
    mockGitGetStatus = jest.fn().mockResolvedValue({ not_added: [] });
    mockPullAssess = jest.fn();
    (jest.requireMock('node:child_process').execFile as jest.Mock).mockImplementation(
      (_cmd: string, _args: string[], _opts: unknown, callback: (error: null, result: { stdout: string }) => void) => {
        callback(null, { stdout: '' });
      },
    );
    module = await makeModule();
    service = module.get(PlanStepVerificationService);
  });

  afterEach(() => jest.restoreAllMocks());

  it('returns summary.pending=0 when all steps are done in round 1', async () => {
    mockAiExecute.mockResolvedValue({
      content: JSON.stringify({ statuses: [{ index: 0, status: 'done' }] }),
    });

    const outcome = await service.run(makeRunParams({ runFixRound: jest.fn().mockResolvedValue({ sessionId: 'sess-2' }) }));

    expect(outcome.summary?.pending).toBe(0);
    expect(outcome.summary?.rounds).toBe(1);
  });

  it('builds a host-side checklist for pull mode', async () => {
    const { execFile: mockExecFile } = jest.requireMock('node:child_process');
    mockExecFile.mockImplementation(
      (_cmd: string, args: string[], _opts: unknown, callback: (error: null, result: { stdout: string }) => void) => {
        callback(null, { stdout: args.includes('--name-status') ? 'M\tsrc/a.ts\n' : 'diff body' });
      },
    );
    mockGitGetStatus.mockResolvedValue({ not_added: ['src/new.ts'] });
    const { readFileSync: mockReadFileSync } = jest.requireMock('node:fs');
    mockReadFileSync.mockReturnValue(Buffer.from('new content'));
    mockPullAssess.mockResolvedValue(pullResult([{ index: 0, status: 'done' }], ['src/a.ts', 'src/new.ts']));
    const mockAppendToLogFile = getMockAppendToLogFile();
    mockAppendToLogFile.mockClear();

    const outcome = await service.run(makeRunParams({
      modeDirective: pullDirective, repoDir: '/repos/shop', steps: ['Edit shop/src/a.ts'],
    }));

    expect(outcome.summary).toMatchObject({ pending: 0, rounds: 1 });
    expect(mockAiExecute).not.toHaveBeenCalled();
    expect(mockGitGetStatus).toHaveBeenCalled();
    expect(mockPullAssess).toHaveBeenCalledWith(expect.objectContaining({
      steps: [{ index: 0, text: 'Edit src/a.ts' }], repoDir: '/repos/shop', baseRef: 'HEAD',
      changedPaths: ['src/a.ts'], untrackedPaths: ['src/new.ts'],
    }));
    expect(mockAppendToLogFile).toHaveBeenCalledWith(
      'INFO', expect.stringMatching(/^step-verify\.evidence\.budget measured=\d+ budget=\d+ files=1 untracked=1$/),
      'step-verification',
    );
  });

  it('reconciles missing, duplicate, and unexpected pull assessments without consuming a retry', async () => {
    mockPullAssess
      .mockResolvedValueOnce(pullResult([
        { index: 0, status: 'done' },
        { index: 0, status: 'not-done', missing: 'duplicate result' }, { index: 9, status: 'done' },
      ]))
      .mockResolvedValueOnce(pullResult([{ index: 1, status: 'done' }]));
    const { appendToLogFile: mockAppendToLogFile } = jest.requireMock('../common/logger/log-file-writer');

    const outcome = await service.run(makeRunParams({ modeDirective: pullDirective, steps: ['Step A', 'Step B'] }));

    expect(outcome.summary?.pending).toBe(0);
    expect(mockPullAssess).toHaveBeenCalledTimes(2);
    expect(mockAppendToLogFile).toHaveBeenCalledWith(
      'WARN', 'step-verify.assess.partial missing-index=1', 'step-verification',
    );
    expect(mockAppendToLogFile).toHaveBeenCalledWith(
      'WARN', 'step-verify.assess.partial dropped-index=0', 'step-verification',
    );
    expect(mockAppendToLogFile).toHaveBeenCalledWith(
      'WARN', 'step-verify.assess.partial dropped-index=9', 'step-verification',
    );
  });

  it('logs the selected verification mode once', async () => {
    mockPullAssess.mockResolvedValue(pullResult([{ index: 0, status: 'done' }]));
    const { appendToLogFile: mockAppendToLogFile } = jest.requireMock('../common/logger/log-file-writer');
    await service.run(makeRunParams({ modeDirective: pullDirective }));
    expect(mockAppendToLogFile).toHaveBeenCalledWith('INFO', 'step-verify.mode=pull (user override)', 'step-verification');
  });

  it('stops the verification run when the pull provider is unsupported', async () => {
    mockPullAssess.mockRejectedValue(
      new ConfigurationError('Pull step verification is unsupported for provider "google".'),
    );

    await expect(service.run(makeRunParams({ modeDirective: pullDirective, assessorProvider: 'google' })))
      .rejects.toThrow(ConfigurationError);

    expect(mockPullAssess).toHaveBeenCalledTimes(1);
  });

  it('retries a failed pull assessment and forwards assessor overrides', async () => {
    mockPullAssess
      .mockRejectedValueOnce(new Error('chat crashed'))
      .mockResolvedValueOnce(pullResult([{ index: 0, status: 'done' }]));

    const outcome = await service.run(makeRunParams({
      modeDirective: pullDirective, assessorProvider: 'anthropic', assessorModel: 'claude-sonnet-4-6',
    }));

    expect(outcome.summary?.pending).toBe(0);
    expect(mockPullAssess).toHaveBeenCalledTimes(2);
    expect(mockPullAssess.mock.calls[1][0]).toMatchObject({ provider: 'anthropic', model: 'claude-sonnet-4-6' });
  });

  it('forwards assessorBackend as backend to pull assessor when set', async () => {
    mockPullAssess.mockResolvedValue(pullResult([{ index: 0, status: 'done' }]));
    await service.run(makeRunParams({ modeDirective: pullDirective, assessorBackend: 'cli' }));
    expect(mockPullAssess).toHaveBeenCalledWith(expect.objectContaining({ backend: 'cli' }));
  });

  it('omits backend from pull assessor when assessorBackend is not set', async () => {
    mockPullAssess.mockResolvedValue(pullResult([{ index: 0, status: 'done' }]));
    await service.run(makeRunParams({ modeDirective: pullDirective }));
    expect(mockPullAssess.mock.calls[0][0]).not.toHaveProperty('backend');
  });

  it('sends the shared push JSON schema in a push round', async () => {
    mockAiExecute.mockResolvedValue({ content: JSON.stringify({ statuses: [{ index: 0, status: 'done' }] }) });

    await service.run(makeRunParams());

    expect(mockAiExecute.mock.calls[0][0].structuredOutput.schema).toBe(stepAssessmentResponseJsonSchema);
  });

  describe('auto mode routing', () => {
    const autoDirective = (complexity: 'low' | 'medium' | 'high', pullSupported = true) =>
      ({ source: 'auto', complexity, pullSupported }) as const;

    const mockNameStatus = (nameStatus: string, diffBody = 'diff body'): jest.Mock => {
      const { execFile: mockExecFile } = jest.requireMock('node:child_process');
      mockExecFile.mockClear();
      mockExecFile.mockImplementation(
        (_cmd: string, args: string[], _opts: unknown, callback: (error: null, result: { stdout: string }) => void) => {
          callback(null, { stdout: args.includes('--name-status') ? nameStatus : diffBody });
        },
      );
      return mockExecFile;
    };

    const nameStatusCalls = (mockExecFile: jest.Mock): number =>
      mockExecFile.mock.calls.filter(call => (call[1] as string[]).includes('--name-status')).length;

    beforeEach(() => {
      getMockAppendToLogFile().mockClear();
      mockPullAssess.mockResolvedValue(pullResult([{ index: 0, status: 'done' }]));
      mockAiExecute.mockResolvedValue({ content: JSON.stringify({ statuses: [{ index: 0, status: 'done' }] }) });
    });

    it('routes high complexity to pull', async () => {
      const mockAppendToLogFile = getMockAppendToLogFile();
      await service.run(makeRunParams({ modeDirective: autoDirective('high') }));
      expect(mockAppendToLogFile).toHaveBeenCalledWith(
        'INFO', 'step-verify.mode=pull (auto — high complexity)', 'step-verification',
      );
      expect(mockPullAssess).toHaveBeenCalled();
      expect(mockAiExecute).not.toHaveBeenCalled();
    });

    it('routes low complexity to push', async () => {
      const mockAppendToLogFile = getMockAppendToLogFile();
      await service.run(makeRunParams({ modeDirective: autoDirective('low') }));
      expect(mockAppendToLogFile).toHaveBeenCalledWith(
        'INFO', 'step-verify.mode=push (auto — low complexity)', 'step-verification',
      );
      expect(mockAiExecute).toHaveBeenCalled();
    });

    it('routes medium complexity with a small diff to push and reuses the measurement', async () => {
      const mockExecFile = mockNameStatus('M\tsrc/a.ts\n');
      const mockAppendToLogFile = getMockAppendToLogFile();
      await service.run(makeRunParams({ modeDirective: autoDirective('medium') }));
      expect(mockAppendToLogFile).toHaveBeenCalledWith(
        'INFO', 'step-verify.mode=push (auto — medium complexity, evidence fits push budget)', 'step-verification',
      );
      expect(mockAiExecute).toHaveBeenCalled();
      expect(nameStatusCalls(mockExecFile)).toBe(1);
    });

    it('routes medium complexity with an oversized diff to pull', async () => {
      mockNameStatus('M\tsrc/a.ts\n', 'x'.repeat(EVIDENCE_CEILING_CHARS + 1_000));
      mockPullAssess.mockResolvedValue(pullResult([{ index: 0, status: 'done' }], ['src/a.ts']));
      const mockAppendToLogFile = getMockAppendToLogFile();
      await service.run(makeRunParams({ modeDirective: autoDirective('medium') }));
      expect(mockAppendToLogFile).toHaveBeenCalledWith(
        'INFO', 'step-verify.mode=pull (auto — medium complexity, evidence exceeds push budget)', 'step-verification',
      );
      expect(mockPullAssess).toHaveBeenCalled();
    });

    it('falls back to push when the pull assessor provider is unsupported', async () => {
      const mockAppendToLogFile = getMockAppendToLogFile();
      await expect(service.run(makeRunParams({ modeDirective: autoDirective('high', false) }))).resolves.toBeDefined();
      expect(mockAppendToLogFile).toHaveBeenCalledWith(
        'INFO', 'step-verify.mode=push (auto — pull assessor provider unsupported)', 'step-verification',
      );
      expect(mockPullAssess).not.toHaveBeenCalled();
    });

    const pullTimeout = (subtype: string) =>
      new AiProviderError('Agent chat turn timed out after 900s.', { subtype }, true, 'stall');

    it.each(['timeout', 'inactivity_timeout'])('falls back to push when auto-routed pull exhausts on a %s stall', async subtype => {
      mockPullAssess.mockRejectedValue(pullTimeout(subtype));
      mockAiExecute.mockResolvedValue({ content: JSON.stringify({ statuses: [{ index: 0, status: 'done' }] }) });
      const outcome = await service.run(makeRunParams({
        modeDirective: { source: 'auto', complexity: 'high', pullSupported: true },
      }));
      expect(outcome.summary?.assessments[0].status).toBe('done');
      expect(mockPullAssess.mock.calls[0][0]).toEqual(expect.objectContaining({ repoDir: '/repo' }));
      expect(mockAiExecute.mock.calls.length).toBeGreaterThanOrEqual(1);
      const logCalls = getMockAppendToLogFile().mock.calls;
      expect(logCalls).toContainEqual([
        'WARN', expect.stringContaining('step-verify.mode.fallback from=pull to=push'), 'step-verification',
      ]);
      expect(logCalls.filter(call => call[0] === 'ERROR' && String(call[1]).includes('step-verify.error')))
        .toHaveLength(0);
    });

    it('does not fall back when pull is an explicit user override', async () => {
      mockPullAssess.mockRejectedValue(pullTimeout('timeout'));
      const failure = await service.run(makeRunParams({ modeDirective: pullDirective }))
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(StepAssessmentExhaustedError);
      expect((failure as StepAssessmentExhaustedError).timedOut).toBe(true);
      expect(mockAiExecute.mock.calls).toHaveLength(0);
    });

    it('does not fall back when auto-routed pull exhausts on a non-timeout failure', async () => {
      mockPullAssess.mockRejectedValue(new Error('Max turns (8) exceeded'));
      const failure = await service.run(makeRunParams({
        modeDirective: { source: 'auto', complexity: 'high', pullSupported: true },
      })).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(StepAssessmentExhaustedError);
      expect((failure as StepAssessmentExhaustedError).timedOut).toBe(false);
      expect(mockAiExecute.mock.calls).toHaveLength(0);
      const fallbackLogs = getMockAppendToLogFile().mock.calls
        .filter(call => String(call[1]).includes('step-verify.mode.fallback'));
      expect(fallbackLogs).toHaveLength(0);
    });

    it('rethrows the push exhaustion when the fallback push run also fails', async () => {
      mockPullAssess.mockRejectedValue(pullTimeout('timeout'));
      mockAiExecute.mockRejectedValue(new Error('push down'));
      const failure = await service.run(makeRunParams({
        modeDirective: { source: 'auto', complexity: 'high', pullSupported: true },
      })).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(StepAssessmentExhaustedError);
      expect((failure as StepAssessmentExhaustedError).message).toContain('push down');
      const fallbackLogs = getMockAppendToLogFile().mock.calls
        .filter(call => String(call[1]).includes('step-verify.mode.fallback'));
      expect(fallbackLogs).toHaveLength(1);
    });

    const pullThenTimeoutParams = (mockFixRound: jest.Mock) => {
      mockPullAssess
        .mockResolvedValueOnce(pullResult([{ index: 0, status: 'not-done', missing: 'x' }]))
        .mockRejectedValue(pullTimeout('timeout'));
      return makeRunParams({
        modeDirective: { source: 'auto', complexity: 'high', pullSupported: true },
        stallWindow: 2,
        runFixRound: mockFixRound,
      });
    };

    it('keeps steps pull settled and assesses only the open steps in the push fallback', async () => {
      mockPullAssess
        .mockResolvedValueOnce(pullResult([
          { index: 0, status: 'done' }, { index: 1, status: 'not-done', missing: 'x' },
        ]))
        .mockRejectedValue(pullTimeout('timeout'));
      mockAiExecute.mockResolvedValue({ content: JSON.stringify({ statuses: [{ index: 1, status: 'done' }] }) });
      const mockFixRound = jest.fn().mockResolvedValue({ sessionId: 'sess-fix', passCount: 1 });

      const outcome = await service.run(makeRunParams({
        steps: ['Step A', 'Step B'], planStepNumbers: [2, 4], stallWindow: 2, runFixRound: mockFixRound,
        modeDirective: { source: 'auto', complexity: 'high', pullSupported: true },
      }));

      const pushPrompt = String(mockAiExecute.mock.calls[0][0].prompt);
      expect(pushPrompt).toContain('Step B');
      expect(pushPrompt).not.toContain('Step A');
      expect(outcome.summary?.assessments).toEqual([
        { index: 1, status: 'done' }, { index: 3, status: 'done' },
      ]);
      expect(outcome.summary?.done).toBe(2);
    });

    it('seeds the push fallback with the pull run session and pass count', async () => {
      const mockFixRound = jest.fn().mockResolvedValue({ sessionId: 'sess-fix', passCount: 2 });
      mockAiExecute.mockResolvedValue({ content: JSON.stringify({ statuses: [{ index: 0, status: 'done' }] }) });

      const outcome = await service.run(pullThenTimeoutParams(mockFixRound));

      expect(outcome.sessionId).toBe('sess-fix');
      expect(outcome.extraPassCount).toBe(2);
      expect(outcome.summary?.assessments[0].status).toBe('done');
      expect(mockFixRound.mock.calls).toHaveLength(1);
      expect(mockPullAssess.mock.calls).toHaveLength(3);
      expect(mockAiExecute.mock.calls.length).toBeGreaterThanOrEqual(1);
    });

    it('carries the pull run progress into a failed fallback push run', async () => {
      const mockFixRound = jest.fn().mockResolvedValue({ sessionId: 'sess-fix', passCount: 2 });
      mockAiExecute.mockRejectedValue(pullTimeout('timeout'));

      const failure = await service.run(pullThenTimeoutParams(mockFixRound)).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(StepAssessmentExhaustedError);
      const { outcome } = failure as StepAssessmentExhaustedError;
      expect(outcome.sessionId).toBe('sess-fix');
      expect(outcome.extraPassCount).toBe(2);
      expect(mockAiExecute.mock.calls.length).toBeGreaterThanOrEqual(1);
    });

    it('logs a default reason when no directive is supplied', async () => {
      const mockAppendToLogFile = getMockAppendToLogFile();
      await service.run(makeRunParams());
      expect(mockAppendToLogFile).toHaveBeenCalledWith(
        'INFO', 'step-verify.mode=push (default)', 'step-verification',
      );
    });
  });

  describe('implementer reply in the next audit round', () => {
    const notDone = (missing: string) => ({ statuses: [{ index: 0, status: 'not-done', missing }] });
    const done = { statuses: [{ index: 0, status: 'done' }] };
    const mockRounds = (...rounds: object[]) => {
      for (const round of rounds) mockAiExecute.mockResolvedValueOnce({ content: JSON.stringify(round) });
    };
    const promptOfRound = (round: number): string => mockAiExecute.mock.calls[round - 1][0].prompt;
    const runWithReplies = (...fixResults: object[]) => {
      const runFixRound = jest.fn();
      for (const result of fixResults) runFixRound.mockResolvedValueOnce(result);
      return { runFixRound, run: service.run(makeRunParams({ runFixRound, stallWindow: 4 })) };
    };

    it('shows the reply in round 2 only and clears it before round 3', async () => {
      mockRounds(notDone('first gap'), notDone('second gap'), done);
      const { runFixRound, run } = runWithReplies(
        { sessionId: 's2', passCount: 1, finalMessage: 'Step 0 done in src/a.ts:3' }, { sessionId: 's3' },
      );

      await run;

      expect(runFixRound).toHaveBeenCalledTimes(2);
      expect(mockAiExecute).toHaveBeenCalledTimes(3);
      expect(promptOfRound(1)).not.toContain('## Implementer response');
      expect(promptOfRound(2)).toContain('## Implementer response');
      expect(promptOfRound(2)).toContain('Step 0 done in src/a.ts:3');
      expect(promptOfRound(3)).not.toContain('## Implementer response');
    });

    it('keeps the reply for the retry after a failed audit round', async () => {
      mockRounds(notDone('first gap'));
      mockAiExecute.mockResolvedValueOnce({ content: 'not json' });
      mockAiExecute.mockResolvedValueOnce({ content: 'not json' });
      mockRounds(done);
      const { runFixRound, run } = runWithReplies(
        { sessionId: 's2', passCount: 1, finalMessage: 'Step 0 done in src/a.ts:3' },
      );

      await run;

      expect(runFixRound).toHaveBeenCalledTimes(1);
      expect(mockAiExecute).toHaveBeenCalledTimes(4);
      expect(mockAiExecute.mock.calls[0][0].prompt).not.toContain('## Implementer response');
      expect(mockAiExecute.mock.calls[1][0].prompt).toContain('Step 0 done in src/a.ts:3');
      expect(mockAiExecute.mock.calls[2][0].prompt).toContain('Step 0 done in src/a.ts:3');
      expect(mockAiExecute.mock.calls[3][0].prompt).toContain('## Implementer response');
      expect(mockAiExecute.mock.calls[3][0].prompt).toContain('Step 0 done in src/a.ts:3');
    });

    it('adds no section when the fix round never returns a final message', async () => {
      mockRounds(notDone('first gap'), notDone('second gap'), done);
      const { runFixRound, run } = runWithReplies({ sessionId: 's2' }, { sessionId: 's3' });

      await run;

      expect(runFixRound).toHaveBeenCalledTimes(2);
      expect(mockAiExecute).toHaveBeenCalledTimes(3);
      for (const [request] of mockAiExecute.mock.calls) expect(request.prompt).not.toContain('## Implementer response');
    });

    it('cuts a 5000-character reply to the cap and logs both lengths', async () => {
      mockRounds(notDone('first gap'), done);
      const mockAppendToLogFile = getMockAppendToLogFile();
      mockAppendToLogFile.mockClear();
      const { runFixRound, run } = runWithReplies({ sessionId: 's2', finalMessage: 'a'.repeat(5000) });

      await run;

      expect(runFixRound).toHaveBeenCalledTimes(1);
      expect(mockAiExecute).toHaveBeenCalledTimes(2);
      expect(promptOfRound(2)).toContain(`${'a'.repeat(4000)} [truncated]`);
      expect(promptOfRound(2)).not.toContain('a'.repeat(4001));
      expect(mockAppendToLogFile).toHaveBeenCalledWith('INFO', 'step-verify.fix.reply chars=5000', 'step-verification');
      expect(mockAppendToLogFile).toHaveBeenCalledWith(
        'WARN', 'step-verify.fix.reply-truncated chars=5000 max=4000', 'step-verification',
      );
    });

    it('passes the reply to the pull assessor as a prebuilt section', async () => {
      mockPullAssess
        .mockResolvedValueOnce(pullResult([{ index: 0, status: 'not-done', missing: 'first gap' }]))
        .mockResolvedValueOnce(pullResult([{ index: 0, status: 'done' }]));
      const runFixRound = jest.fn().mockResolvedValueOnce({ sessionId: 's2', finalMessage: 'Step 0 done in src/a.ts:3' });

      await service.run(makeRunParams({ runFixRound, modeDirective: pullDirective, stallWindow: 4 }));

      expect(runFixRound).toHaveBeenCalledTimes(1);
      expect(mockPullAssess).toHaveBeenCalledTimes(2);
      expect(mockPullAssess.mock.calls[0][0]).not.toHaveProperty('implementerResponseSection');
      expect(mockPullAssess.mock.calls[1][0].implementerResponseSection).toContain('Step 0 done in src/a.ts:3');
    });
  });

  it('treats not-applicable as terminal (no fix round)', async () => {
    mockAiExecute.mockResolvedValue({
      content: JSON.stringify({ statuses: [{ index: 0, status: 'not-applicable' }] }),
    });

    const mockFixRound = jest.fn();
    await service.run(makeRunParams({ runFixRound: mockFixRound }));

    expect(mockFixRound).not.toHaveBeenCalled();
  });

  it('treats unverifiable as terminal and counts it separately', async () => {
    mockAiExecute.mockResolvedValue({
      content: JSON.stringify({ statuses: [{ index: 0, status: 'unverifiable', missing: 'diff cannot prove ordering' }] }),
    });
    const mockFixRound = jest.fn();

    const outcome = await service.run(makeRunParams({ runFixRound: mockFixRound }));

    expect(mockFixRound).not.toHaveBeenCalled();
    expect(outcome.summary).toMatchObject({ pending: 0, unverifiable: 1 });
  });

  it('calls execute with stage implement and no explicit provider or model', async () => {
    mockAiExecute.mockResolvedValueOnce({ content: JSON.stringify({ statuses: [{ index: 0, status: 'done' }] }) });
    await service.run(makeRunParams());
    expect(mockAiExecute).toHaveBeenCalledWith(
      expect.objectContaining({ stage: 'implement' }),
    );
    expect(mockAiExecute).not.toHaveBeenCalledWith(
      expect.objectContaining({ provider: expect.anything() }),
    );
  });

  it('forwards assessorBackend as backend to aiService.execute when set', async () => {
    mockAiExecute.mockResolvedValueOnce({ content: JSON.stringify({ statuses: [{ index: 0, status: 'done' }] }) });
    await service.run(makeRunParams({ assessorBackend: 'cli' }));
    expect(mockAiExecute).toHaveBeenCalledWith(
      expect.objectContaining({ backend: 'cli' }),
    );
  });

  it('omits backend from aiService.execute when assessorBackend is not set', async () => {
    mockAiExecute.mockResolvedValueOnce({ content: JSON.stringify({ statuses: [{ index: 0, status: 'done' }] }) });
    await service.run(makeRunParams());
    const call = mockAiExecute.mock.calls[0][0];
    expect(call).not.toHaveProperty('backend');
  });

  it('requests the named plan-step assessment schema', async () => {
    mockAiExecute.mockResolvedValueOnce({ content: JSON.stringify({ statuses: [{ index: 0, status: 'done' }] }) });
    await service.run(makeRunParams());
    const request = mockAiExecute.mock.calls[0][0];
    expect(request).toEqual(expect.objectContaining({ stage: 'implement', temperature: 0 }));
    expect(request.structuredOutput).toEqual({ name: 'plan_step_assessment', schema: stepAssessmentResponseJsonSchema });
    expect(request.prompt).toContain('{"statuses":[{"index":0,"status":"done"}]}');
    expect(request.prompt).toContain('Produce exactly one entry per [Plan step N] tag above');
  });

  describe('assessor attempt bounds', () => {
    afterEach(() => jest.restoreAllMocks());

    it.each(['inactivity_timeout', 'timeout'])(
      'bounds the push assessor call and logs a %s stall before the retry',
      async subtype => {
        mockAiExecute
          .mockRejectedValueOnce(new AiProviderError(
            'Codex CLI returned an error: Codex CLI timed out after 120s of inactivity.',
            { subtype }, true, 'stall',
          ))
          .mockResolvedValueOnce({ content: JSON.stringify({ statuses: [{ index: 0, status: 'done' }] }) });
        const mockAppendToLogFile = getMockAppendToLogFile();
        mockAppendToLogFile.mockClear();

        await service.run(makeRunParams());

        expect(mockAiExecute).toHaveBeenCalledTimes(2);
        expect(mockAiExecute.mock.calls[0][0].turnTimeouts).toEqual(ASSESSOR_TURN_TIMEOUTS);
        expect(mockAppendToLogFile).toHaveBeenCalled();
        const timeoutLogs = mockAppendToLogFile.mock.calls.filter(
          ([level, message, context]) => level === 'ERROR' && context === 'step-verification'
            && new RegExp(`^step-verify\\.assess\\.attempt-timeout subtype=${subtype} elapsedMs=\\d+$`).test(message),
        );
        expect(timeoutLogs).toHaveLength(1);
      },
    );

    it('fails on max_output_tokens without a timeout wait or timeout log', async () => {
      const maxOutputTokensError = new AiProviderError(
        'Codex CLI returned an error: Incomplete response returned, reason: max_output_tokens', {}, true,
      );
      mockPullAssess.mockRejectedValue(maxOutputTokensError);
      const mockAppendToLogFile = getMockAppendToLogFile();
      mockAppendToLogFile.mockClear();

      await expect(service.run(makeRunParams({ modeDirective: pullDirective, stallWindow: 1 })))
        .rejects.toThrow('max_output_tokens');

      expect(mockPullAssess).toHaveBeenCalledTimes(2);
      expect(mockPullAssess.mock.calls[0][0].turnTimeouts).toEqual(ASSESSOR_TURN_TIMEOUTS);
      const messages: string[] = mockAppendToLogFile.mock.calls.map(call => call[1]);
      expect(messages.filter(m => m.startsWith('step-verify.assess.attempt-failed cause='))).toHaveLength(2);
      expect(messages.find(m => m.startsWith('step-verify.assess.attempt-failed cause='))).toContain('max_output_tokens');
      expect(messages.some(m => m.includes('attempt-timeout'))).toBe(false);
    });

    it('logs a no_progress stall as a failed attempt, not a timeout', async () => {
      mockAiExecute
        .mockRejectedValueOnce(new AiProviderError(
          'Codex CLI returned an error: no progress', { subtype: 'no_progress' }, true, 'stall',
        ))
        .mockResolvedValueOnce({ content: JSON.stringify({ statuses: [{ index: 0, status: 'done' }] }) });
      const mockAppendToLogFile = getMockAppendToLogFile();
      mockAppendToLogFile.mockClear();

      await service.run(makeRunParams());

      expect(mockAiExecute).toHaveBeenCalledTimes(2);
      expect(mockAiExecute.mock.calls[1][0].turnTimeouts).toEqual(ASSESSOR_TURN_TIMEOUTS);
      const messages: string[] = mockAppendToLogFile.mock.calls.map(call => call[1]);
      expect(messages.find(m => m.startsWith('step-verify.assess.attempt-failed cause='))).toContain('no progress');
      expect(messages.some(m => /attempt-timeout/.test(m))).toBe(false);
    });

    describe('with a controlled clock', () => {
      afterEach(() => jest.useRealTimers());

      it('measures the timeout elapsed time from after the evidence measurement', async () => {
        jest.useFakeTimers({ now: 0, doNotFake: ['nextTick', 'setImmediate'] });
        (jest.requireMock('node:child_process').execFile as jest.Mock).mockImplementation(
          (_cmd: string, _args: string[], _opts: unknown, callback: ExecCallback) => {
            jest.setSystemTime(Date.now() + 60000);
            callback(null, { stdout: '' });
          },
        );
        mockAiExecute
          .mockImplementationOnce(() => {
            jest.setSystemTime(Date.now() + 5000);
            return Promise.reject(new AiProviderError(
              'Codex CLI returned an error: Codex CLI timed out after 120s of inactivity.',
              { subtype: 'inactivity_timeout' }, true, 'stall',
            ));
          })
          .mockResolvedValueOnce({ content: JSON.stringify({ statuses: [{ index: 0, status: 'done' }] }) });
        const mockAppendToLogFile = getMockAppendToLogFile();
        mockAppendToLogFile.mockClear();

        await service.run(makeRunParams());

        const messages: string[] = mockAppendToLogFile.mock.calls.map(call => call[1]);
        expect(messages.filter(m => m.includes('attempt-timeout'))).toEqual([
          'step-verify.assess.attempt-timeout subtype=inactivity_timeout elapsedMs=5000',
        ]);
      });
    });
  });

  describe('index scoping for non-contiguous subsets', () => {
    const tenSteps = Array.from({ length: 10 }, (_, i) => `Step ${i}`);
    const roundOneStatuses = JSON.stringify({ statuses: tenSteps.map((_, index) => (
      [5, 6, 8, 9].includes(index)
        ? { index, status: 'not-done', missing: 'implementation' }
        : { index, status: 'done' }
    )) });
    const renumberedStatuses = JSON.stringify({ statuses: [0, 1, 2, 3].map(index => ({ index, status: 'done' })) });
    const subsetParams = () => makeRunParams({
      steps: tenSteps, stallWindow: 2, refreshSteps: jest.fn().mockResolvedValue(new Map()),
    });

    it('renders the response example from the real indices of a later-round subset', async () => {
      mockAiExecute
        .mockResolvedValueOnce({ content: roundOneStatuses })
        .mockResolvedValueOnce({ content: JSON.stringify({ statuses: [5, 6, 8, 9].map(index => ({ index, status: 'done' })) }) });

      await service.run(subsetParams());

      const roundTwoPrompt: string = mockAiExecute.mock.calls[1][0].prompt;
      expect(roundTwoPrompt).toContain('{"index":5,"status":"done"},{"index":6,"status":"partially-done"');
      expect(roundTwoPrompt).not.toContain('{"index":0,"status":"done"}');
    });

    it('retries then fails the round when the assessor renumbers the subset from 0', async () => {
      mockAiExecute
        .mockResolvedValueOnce({ content: roundOneStatuses })
        .mockResolvedValue({ content: renumberedStatuses });
      const mockAppendToLogFile = getMockAppendToLogFile();
      mockAppendToLogFile.mockClear();

      await expect(service.run(subsetParams())).rejects.toThrow('6, 7, 9, 10');
      expect(mockAiExecute).toHaveBeenCalledTimes(1 + 2 + 2);
      expect(mockAppendToLogFile).toHaveBeenCalledWith(
        'ERROR', expect.stringContaining('step-verify.assess.attempt-failed cause='), 'step-verification',
      );
      expect(mockAppendToLogFile).toHaveBeenCalledWith(
        'WARN', expect.stringContaining('step-verify.exhausted reason=assessor-failed-2-rounds-in-a-row'), 'step-verification',
      );
      expect(mockAppendToLogFile).not.toHaveBeenCalledWith(
        'WARN', 'step-verify.assess.partial missing-index=5', 'step-verification',
      );
      expect(mockAppendToLogFile).not.toHaveBeenCalledWith(
        'WARN', expect.stringContaining('step-verify.missed'), 'step-verification',
      );
    });

    it('drops extra indices without a retry when the push assessor covers every expected index', async () => {
      mockAiExecute
        .mockResolvedValueOnce({ content: roundOneStatuses })
        .mockResolvedValueOnce({ content: JSON.stringify({ statuses: [3, 5, 6, 8, 9].map(index => ({ index, status: 'done' })) }) });
      const mockAppendToLogFile = getMockAppendToLogFile();
      mockAppendToLogFile.mockClear();

      const outcome = await service.run(subsetParams());

      expect(outcome.summary?.pending).toBe(0);
      expect(mockAiExecute).toHaveBeenCalledTimes(2);
      expect(mockAppendToLogFile).toHaveBeenCalledWith(
        'WARN', 'step-verify.assess.partial dropped-index=3', 'step-verification',
      );
    });

    it('still rejects a push reply that has extra indices and omits an expected one', async () => {
      mockAiExecute
        .mockResolvedValueOnce({ content: roundOneStatuses })
        .mockResolvedValue({ content: JSON.stringify({ statuses: [0, 5, 6].map(index => ({ index, status: 'done' })) }) });

      await expect(service.run(subsetParams())).rejects.toThrow('unfinished steps: 6, 7, 9, 10');

      expect(mockAiExecute).toHaveBeenCalledTimes(1 + 2 + 2);
    });

    it('names the rejected assessor reply in the final error instead of only listing unfinished steps', async () => {
      mockAiExecute
        .mockResolvedValueOnce({ content: roundOneStatuses })
        .mockResolvedValue({ content: renumberedStatuses });

      await expect(service.run(subsetParams())).rejects.toThrow(
        'unfinished steps: 6, 7, 9, 10 (assessor reply rejected: Assessor returned indices [0,1,2,3] but expected [5,6,8,9])',
      );
    });

    it('fails the round when the push assessor returns an empty statuses array', async () => {
      mockAiExecute.mockResolvedValue({ content: JSON.stringify({ statuses: [] }) });

      await expect(service.run(makeRunParams({
        stallWindow: 1, refreshSteps: jest.fn().mockResolvedValue(new Map()),
      }))).rejects.toThrow('unfinished steps: 1');

      expect(mockAiExecute).toHaveBeenCalledTimes(2);
    });

    it('fails the round when every pull status is dropped as out of scope', async () => {
      mockPullAssess.mockResolvedValue(pullResult([{ index: 9, status: 'done' }]));
      const mockAppendToLogFile = getMockAppendToLogFile();
      mockAppendToLogFile.mockClear();

      await expect(service.run(makeRunParams({ modeDirective: pullDirective, stallWindow: 1 })))
        .rejects.toThrow('unfinished steps: 1');

      expect(mockPullAssess).toHaveBeenCalledTimes(2);
      expect(mockAppendToLogFile).toHaveBeenCalledWith(
        'WARN', 'step-verify.assess.partial dropped-index=9', 'step-verification',
      );
    });

    it('falls back to not-done for one omitted index without consuming a retry', async () => {
      const doneStatuses = (indices: number[]) => ({
        content: JSON.stringify({ statuses: indices.map(index => ({ index, status: 'done' })) }),
      });
      mockAiExecute
        .mockResolvedValueOnce({ content: roundOneStatuses })
        .mockResolvedValueOnce(doneStatuses([5, 6, 8]))
        .mockResolvedValueOnce(doneStatuses([9]));
      const mockFixRound = jest.fn().mockResolvedValue({ sessionId: 'sess-2' });
      const mockAppendToLogFile = getMockAppendToLogFile();
      mockAppendToLogFile.mockClear();

      const outcome = await service.run({ ...subsetParams(), runFixRound: mockFixRound });

      expect(outcome.summary?.pending).toBe(0);
      expect(mockAiExecute).toHaveBeenCalledTimes(3);
      expect(mockAppendToLogFile).toHaveBeenCalledWith(
        'WARN', 'step-verify.assess.partial missing-index=9', 'step-verification',
      );
      const roundTwoFixPrompt: string = mockFixRound.mock.calls[1][0];
      expect(roundTwoFixPrompt).toContain('Step 9 (not-done)');
      expect(roundTwoFixPrompt).toContain('Not assessed in this round; assessor response omitted this index.');
    });

    it('tolerates duplicate and unexpected pull indices alongside valid ones without a retry', async () => {
      mockPullAssess.mockResolvedValueOnce(pullResult([
        { index: 0, status: 'done' },
        { index: 0, status: 'not-done', missing: 'duplicate result' },
        { index: 9, status: 'done' },
        { index: 1, status: 'done' },
      ]));

      const outcome = await service.run(makeRunParams({ modeDirective: pullDirective, steps: ['Step A', 'Step B'] }));

      expect(outcome.summary?.pending).toBe(0);
      expect(mockPullAssess).toHaveBeenCalledTimes(1);
    });
  });

  it('reports pending count when provider session is unavailable', async () => {
    mockAiExecute.mockResolvedValue({
      content: JSON.stringify({ statuses: [{ index: 0, status: 'not-done', missing: 'implementation' }] }),
    });
    const { appendToLogFile: mockAppendToLogFile } = jest.requireMock('../common/logger/log-file-writer');
    mockAppendToLogFile.mockClear();
    await service.run(makeRunParams({ sessionId: undefined }));
    expect(mockAppendToLogFile).toHaveBeenCalledWith(
      'WARN', 'step-verify.skipped reason=provider-session-unavailable pending=1', 'step-verification',
    );
    expect(mockAppendToLogFile).not.toHaveBeenCalledWith('INFO', expect.stringContaining('step-verify.complete'), expect.anything());
  });

  it('reports every status category in assessed and complete events', async () => {
    mockAiExecute.mockResolvedValue({ content: JSON.stringify({ statuses: [
      { index: 0, status: 'done' },
      { index: 1, status: 'not-applicable' },
      { index: 2, status: 'partially-done', missing: 'edge case' },
      { index: 3, status: 'not-done', missing: 'implementation' },
    ] }) });
    const { appendToLogFile: mockAppendToLogFile } = jest.requireMock('../common/logger/log-file-writer');
    const outcome = await service.run(makeRunParams({ steps: ['A', 'B', 'C', 'D'], stallWindow: 1 }));
    expect(outcome.summary?.pending).toBe(2);
    expect(mockAppendToLogFile).toHaveBeenCalledWith(
      'INFO', 'step-verify.assessed steps=4 done=1 not-applicable=1 unverifiable=0 partially-done=1 not-done=1', 'step-verification',
    );
  });

  it('includes an oversized untracked file whole when it fits under the ceiling', async () => {
    mockGitGetStatus.mockResolvedValue({ not_added: ['new-file.ts'] });
    const { readFileSync: mockReadFileSync } = jest.requireMock('node:fs');
    mockReadFileSync.mockReturnValue(Buffer.from('x'.repeat(60_000)));
    mockAiExecute.mockResolvedValue({ content: JSON.stringify({ statuses: [{ index: 0, status: 'done' }] }) });
    const { appendToLogFile: mockAppendToLogFile } = jest.requireMock('../common/logger/log-file-writer');
    mockAppendToLogFile.mockClear();

    await service.run(makeRunParams());

    const prompt: string = mockAiExecute.mock.calls[0][0].prompt;
    expect(prompt).toContain(`### new-file.ts\n\`\`\`\n${'x'.repeat(60_000)}\n\`\`\``);
    expect(prompt).not.toContain('evidence gap');
    expect(prompt).not.toContain('disclosed evidence gap');
    expect(mockAppendToLogFile).toHaveBeenCalledWith(
      'INFO', 'step-verify.evidence.budget measured=60000 budget=60000 files=0 untracked=1', 'step-verification',
    );
    expect(mockAppendToLogFile).not.toHaveBeenCalledWith('WARN', expect.stringContaining('step-verify.diff.truncated'), expect.anything());
  });

  it('degrades an over-ceiling single-file group to head and tail slices and warns on unverifiable', async () => {
    mockGitGetStatus.mockResolvedValue({ not_added: ['new-file.ts'] });
    const { readFileSync: mockReadFileSync } = jest.requireMock('node:fs');
    mockReadFileSync.mockReturnValue(Buffer.from(`HEAD${'m'.repeat(300_000)}TAIL`));
    mockAiExecute.mockResolvedValue({
      content: JSON.stringify({ statuses: [{ index: 0, status: 'unverifiable', missing: 'new-file.ts gap' }] }),
    });
    const { appendToLogFile: mockAppendToLogFile } = jest.requireMock('../common/logger/log-file-writer');
    mockAppendToLogFile.mockClear();

    await service.run(makeRunParams({ steps: ['Edit new-file.ts'] }));

    const prompt: string = mockAiExecute.mock.calls[0][0].prompt;
    expect(prompt).toContain('HEAD');
    expect(prompt).toContain('[... evidence gap:');
    expect(prompt).toContain('## Evidence completeness');
    expect(prompt).toContain('TAIL\n```');
    expect(prompt).toMatch(/- unverifiable: ONLY for temporal, process, or investigation claims that evidence cannot in principle prove or disprove, and for steps whose only doubt lies beyond a disclosed evidence gap/);
    expect(prompt).not.toContain('disprove (requires missing field)\n- Paths');
    expect(mockAppendToLogFile).not.toHaveBeenCalledWith('INFO', expect.stringContaining('step-verify.assess.phased'), expect.anything());
    expect(mockAppendToLogFile).toHaveBeenCalledWith(
      'WARN', expect.stringContaining('step-verify.diff.truncated paths=new-file.ts'), 'step-verification',
    );
    expect(mockAppendToLogFile).toHaveBeenCalledWith(
      'WARN', 'step-verify.unverifiable.evidence-gap indices=0 paths=new-file.ts', 'step-verification',
    );
  });

  it('logs the evidence budget for an only-untracked change with an empty changed-files list', async () => {
    mockGitGetStatus.mockResolvedValue({ not_added: ['new-file.ts'] });
    const { readFileSync: mockReadFileSync } = jest.requireMock('node:fs');
    mockReadFileSync.mockReturnValue(Buffer.from('content'));
    mockAiExecute.mockResolvedValue({ content: JSON.stringify({ statuses: [{ index: 0, status: 'done' }] }) });
    const { appendToLogFile: mockAppendToLogFile } = jest.requireMock('../common/logger/log-file-writer');
    mockAppendToLogFile.mockClear();

    await service.run(makeRunParams());

    expect(mockAiExecute.mock.calls[0][0].prompt).toContain('### new-file.ts');
    expect(mockAppendToLogFile).toHaveBeenCalledWith(
      'INFO', 'step-verify.evidence.budget measured=7 budget=60000 files=0 untracked=1', 'step-verification',
    );
  });

  it('does not emit the evidence-gap warning when unverifiable arrives without evidence gaps', async () => {
    mockAiExecute.mockResolvedValue({
      content: JSON.stringify({ statuses: [{ index: 0, status: 'unverifiable', missing: 'ordering' }] }),
    });
    const { appendToLogFile: mockAppendToLogFile } = jest.requireMock('../common/logger/log-file-writer');
    mockAppendToLogFile.mockClear();

    await service.run(makeRunParams());

    expect(mockAppendToLogFile).not.toHaveBeenCalledWith(
      'WARN', expect.stringContaining('step-verify.unverifiable.evidence-gap'), expect.anything(),
    );
  });

  it('phases assessment by step groups when evidence exceeds the ceiling', async () => {
    const mockExecFile = jest.requireMock('node:child_process').execFile as jest.Mock;
    mockExecFile.mockImplementation((_cmd: string, args: string[], _opts: unknown, callback: ExecCallback) => {
      if (args.includes('--name-status')) {
        callback(null, { stdout: 'M\tsrc/a.ts\nM\tsrc/b.ts' });
        return;
      }
      callback(null, { stdout: (args.includes('src/a.ts') ? 'a' : 'b').repeat(150_000) });
    });
    mockAiExecute.mockImplementation(({ prompt }: { prompt: string }) => Promise.resolve({
      content: JSON.stringify({ statuses: [{ index: prompt.includes('[Plan step 0]') ? 0 : 1, status: 'done' }] }),
    }));
    const { appendToLogFile: mockAppendToLogFile } = jest.requireMock('../common/logger/log-file-writer');
    mockAppendToLogFile.mockClear();

    const outcome = await service.run(makeRunParams({ steps: ['Edit src/a.ts', 'Edit src/b.ts'] }));

    expect(mockAiExecute).toHaveBeenCalledTimes(2);
    const [first, second]: string[] = mockAiExecute.mock.calls.map(call => call[0].prompt);
    expect(first).toContain('[Plan step 0]');
    expect(first).not.toContain('[Plan step 1]');
    expect(second).toContain('[Plan step 1]');
    expect(second).not.toContain('[Plan step 0]');
    for (const prompt of [first, second]) expect(prompt).toContain('M\tsrc/a.ts\nM\tsrc/b.ts');
    expect(first).toContain('a'.repeat(150_000));
    expect(second).toContain('b'.repeat(150_000));
    expect(first).not.toContain('evidence gap');
    expect(outcome.summary).toMatchObject({ pending: 0, done: 2 });
    expect(mockAppendToLogFile).toHaveBeenCalledWith('INFO', 'step-verify.assess.phased groups=2', 'step-verification');
    expect(mockAppendToLogFile).not.toHaveBeenCalledWith('WARN', expect.stringContaining('step-verify.diff.truncated'), expect.anything());
  });

  it('renders a binary untracked file as a placeholder without reporting a gap', async () => {
    mockGitGetStatus.mockResolvedValue({ not_added: ['img.png'] });
    const { readFileSync: mockReadFileSync } = jest.requireMock('node:fs');
    mockReadFileSync.mockReturnValue(Buffer.from([1, 0, 2, 3]));
    mockAiExecute.mockResolvedValue({ content: JSON.stringify({ statuses: [{ index: 0, status: 'done' }] }) });

    await service.run(makeRunParams());

    const prompt: string = mockAiExecute.mock.calls[0][0].prompt;
    expect(prompt).toContain('### img.png\n[binary file, 4 bytes]');
    expect(prompt).not.toContain('## Evidence completeness');
  });

  it('prioritizes plan affectedFiles with the repo prefix stripped when run() collects evidence', async () => {
    const mockExecFile = jest.requireMock('node:child_process').execFile as jest.Mock;
    const diffedPaths: string[] = [];
    mockExecFile.mockImplementation((_cmd: string, args: string[], _opts: unknown, callback: ExecCallback) => {
      if (args.includes('--name-status')) {
        callback(null, { stdout: 'M\tsrc/a.ts\nM\tsrc/b.ts' });
        return;
      }
      diffedPaths.push(args.at(-1) ?? '');
      callback(null, { stdout: 'd' });
    });
    mockAiExecute.mockResolvedValue({ content: JSON.stringify({ statuses: [{ index: 0, status: 'done' }] }) });

    await service.run(makeRunParams({ repoDir: '/repos/shop', affectedFiles: ['shop/src/b.ts'] }));

    expect(diffedPaths).toEqual(['src/b.ts', 'src/a.ts']);
  });

  it('warns when the assembled prompt exceeds the oversize threshold', async () => {
    mockGitGetStatus.mockResolvedValue({ not_added: [] });
    const longStep = 's'.repeat(310_000);
    mockAiExecute.mockResolvedValue({ content: JSON.stringify({ statuses: [{ index: 0, status: 'done' }] }) });
    const { appendToLogFile: mockAppendToLogFile } = jest.requireMock('../common/logger/log-file-writer');
    mockAppendToLogFile.mockClear();

    await service.run(makeRunParams({ steps: [longStep] }));

    expect(mockAppendToLogFile).toHaveBeenCalledWith(
      'WARN', expect.stringContaining('step-verify.prompt.oversize chars='), 'step-verification',
    );
  });

  it('discloses sections that fit no phased group as an evidence gap in each group prompt', async () => {
    const mockExecFile = jest.requireMock('node:child_process').execFile as jest.Mock;
    mockExecFile.mockImplementation((_cmd: string, args: string[], _opts: unknown, callback: ExecCallback) => {
      if (args.includes('--name-status')) {
        callback(null, { stdout: 'M\tsrc/a.ts\nM\tsrc/b.ts\nM\tsrc/orphan.ts' });
        return;
      }
      callback(null, { stdout: 'z'.repeat(args.includes('src/orphan.ts') ? 100_000 : 150_000) });
    });
    mockAiExecute.mockImplementation(({ prompt }: { prompt: string }) => Promise.resolve({
      content: JSON.stringify({ statuses: [{ index: prompt.includes('[Plan step 0]') ? 0 : 1, status: 'done' }] }),
    }));

    await service.run(makeRunParams({ steps: ['Edit src/a.ts', 'Edit src/b.ts'] }));

    for (const call of mockAiExecute.mock.calls) {
      expect(call[0].prompt).toContain('## Evidence completeness');
      expect(call[0].prompt).toContain('src/orphan.ts');
      expect(call[0].prompt).toContain('disclosed evidence gap');
    }
  });

  it('logs omitted tracked paths and retries a loud git collection failure', async () => {
    const mockExecFile = jest.requireMock('node:child_process').execFile as jest.Mock;
    const paths = Array.from({ length: 40 }, (_, index) => `src/${index}.ts`);
    mockExecFile.mockImplementation((_cmd: string, args: string[], _opts: unknown, callback: ExecCallback) => {
      callback(null, { stdout: args.includes('--name-status') ? paths.map(filePath => `M\t${filePath}`).join('\n') : 'x'.repeat(20_000) });
    });
    mockAiExecute.mockResolvedValue({ content: JSON.stringify({ statuses: [{ index: 0, status: 'done' }] }) });
    const { appendToLogFile: mockAppendToLogFile } = jest.requireMock('../common/logger/log-file-writer');
    await service.run(makeRunParams());
    expect(mockAppendToLogFile).toHaveBeenCalledWith('WARN', expect.stringContaining('step-verify.diff.omitted'), 'step-verification');

    mockExecFile.mockClear();
    mockExecFile.mockImplementation((_cmd: string, _args: string[], _opts: unknown, callback: ExecCallback) => callback(new Error('ENOBUFS')));
    await expect(service.run(makeRunParams())).rejects.toThrow('unfinished steps: 1');
    expect(mockAppendToLogFile).toHaveBeenCalledWith('ERROR', expect.stringContaining('step-verify.assess.attempt-failed'), 'step-verification');
    expect(mockExecFile.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('performs one bounded structured assessment retry after invalid JSON', async () => {
    mockAiExecute
      .mockResolvedValueOnce({ content: 'not-json' })
      .mockResolvedValueOnce({ content: JSON.stringify({ statuses: [{ index: 0, status: 'done' }] }) });
    await service.run(makeRunParams());
    expect(mockAiExecute).toHaveBeenCalledTimes(2);
    expect(mockAiExecute.mock.calls[0][0].structuredOutput).toEqual(mockAiExecute.mock.calls[1][0].structuredOutput);
  });

  it('exhausts budget after stallWindow and returns pending count', async () => {
    mockAiExecute.mockResolvedValue({
      content: JSON.stringify({ statuses: [{ index: 0, status: 'not-done', missing: 'impl' }] }),
    });
    const mockFixRound = jest.fn().mockResolvedValue({ sessionId: 'sess-2' });

    const outcome = await service.run(makeRunParams({ stallWindow: 2, runFixRound: mockFixRound }));

    expect(mockFixRound).toHaveBeenCalledTimes(1);
    expect(outcome.summary?.pending).toBe(1);
    expect(mockAiExecute).toHaveBeenCalled();
    expect(outcome.summary).toMatchObject({
      assessments: [{ index: 0, status: 'not-done', missing: 'impl' }],
      done: 0,
      pending: 1,
    });
  });

  it('exits early when fix round returns no sessionId', async () => {
    mockAiExecute.mockResolvedValue({
      content: JSON.stringify({ statuses: [{ index: 0, status: 'not-done', missing: 'impl' }] }),
    });

    const outcome = await service.run(
      makeRunParams({ runFixRound: jest.fn().mockResolvedValue({ sessionId: undefined }) }),
    );

    expect(outcome.summary?.pending).toBe(1);
  });

  it('preserves original plan indices in a scoped stalled assessment', async () => {
    mockAiExecute.mockResolvedValue({
      content: JSON.stringify({ statuses: [{ index: 0, status: 'not-done', missing: 'impl' }] }),
    });

    const outcome = await service.run(makeRunParams({ stallWindow: 1, planStepNumbers: [7] }));

    expect(mockAiExecute).toHaveBeenCalled();
    expect(outcome.summary?.assessments).toEqual([{ index: 6, status: 'not-done', missing: 'impl' }]);
  });

  it('retains suppressed incomplete assessments and matching counts', async () => {
    mockAiExecute.mockResolvedValue({ content: JSON.stringify({ statuses: [
      { index: 0, status: 'done' },
      { index: 1, status: 'partially-done', missing: 'suppressed finding' },
      { index: 2, status: 'unverifiable', missing: 'insufficient evidence' },
    ] }) });
    const mockGetSuppressed = jest.fn().mockReturnValue(1);

    const outcome = await service.run(makeRunParams({
      steps: ['First', 'Second', 'Third'], stallWindow: 1, getSuppressed: mockGetSuppressed,
    }));

    expect(mockAiExecute).toHaveBeenCalled();
    expect(mockGetSuppressed).toHaveBeenCalled();
    expect(outcome.summary).toMatchObject({ done: 1, pending: 1, unverifiable: 1, suppressed: 1 });
    expect(outcome.summary?.assessments).toEqual([
      { index: 0, status: 'done' },
      { index: 2, status: 'unverifiable', missing: 'insufficient evidence' },
      { index: 1, status: 'partially-done', missing: 'suppressed finding' },
    ]);
  });

  it('rejects unfinished steps when assessment repeatedly returns invalid JSON', async () => {
    mockAiExecute.mockResolvedValue({ content: 'not json' });

    await expect(service.run(makeRunParams({ steps: ['First', 'Second'] })))
      .rejects.toThrow('1, 2');

    expect(mockAiExecute).toHaveBeenCalled();
  });

  it('keeps invalid assessment diagnostics out of terminal progress', async () => {
    const { appendToLogFile: mockAppendToLogFile } = jest.requireMock('../common/logger/log-file-writer');
    const presenter = module.get(CliPresenter);
    const mockProgress = jest.spyOn(presenter, 'progress');
    mockAiExecute.mockResolvedValue({ content: 'not json' });

    await expect(service.run(makeRunParams({ silent: false, stallWindow: 1 }))).rejects.toThrow('unfinished steps: 1');

    expect(mockProgress).not.toHaveBeenCalledWith(
      expect.stringContaining('step-verify.assess.invalid'),
    );
    expect(mockAppendToLogFile).toHaveBeenCalledWith(
      'ERROR',
      'step-verify.assess.invalid',
      'step-verification',
    );
  });

  it('includes execution evidence section in prompt when verificationOutcomes and commitPolicy are provided', async () => {
    mockGitGetStatus.mockResolvedValue({ not_added: [], staged: ['src/a.ts'] });
    (jest.requireMock('node:child_process').execFile as jest.Mock).mockImplementation(
      (_cmd: string, args: string[], _opts: unknown, callback: ExecCallback) => {
        callback(null, { stdout: args.includes('rev-list') ? '2' : '' });
      },
    );
    mockAiExecute.mockResolvedValue({ content: JSON.stringify({ statuses: [{ index: 0, status: 'done' }] }) });

    await service.run(makeRunParams({
      verificationOutcomes: [{ id: 'v1', command: 'yarn test', policy: 'enforced', status: 'passed' }],
      commitPolicy: { allowsCommit: false, complexity: 'medium' },
      baseRef: 'abc123',
    }));

    const prompt = mockAiExecute.mock.calls[0][0].prompt;
    expect(prompt).toContain('## Command execution evidence');
    expect(prompt).toContain('Commit policy: blocked (complexity=medium)');
    expect(prompt).toContain('Staged files: src/a.ts');
    expect(prompt).toContain('Commits created since baseline: 2');
  });

  it('omits execution evidence section in prompt when no verificationOutcomes or commitPolicy', async () => {
    mockAiExecute.mockResolvedValue({ content: JSON.stringify({ statuses: [{ index: 0, status: 'done' }] }) });

    await service.run(makeRunParams());

    const prompt = mockAiExecute.mock.calls[0][0].prompt;
    expect(prompt).not.toContain('## Command execution evidence');
  });

  it('includes hand-off rules alongside the failed-outcome rule under a blocked policy with outcomes', async () => {
    mockAiExecute.mockResolvedValue({ content: JSON.stringify({ statuses: [{ index: 0, status: 'done' }] }) });

    await service.run(makeRunParams({
      verificationOutcomes: [{ id: 'v1', command: 'yarn test', policy: 'enforced', status: 'passed' }],
      commitPolicy: { allowsCommit: false, complexity: 'medium' },
    }));

    const prompt = mockAiExecute.mock.calls[0][0].prompt;
    expect(prompt).toContain('- Hand-off step (run lint or smokes');
    expect(prompt).toContain('mark not-applicable, not partially-done');
    expect(prompt).toContain('Matched command step with failed outcome: mark not-done');
  });

  it('omits hand-off rules when there are no outcomes and no commit policy', async () => {
    mockAiExecute.mockResolvedValue({ content: JSON.stringify({ statuses: [{ index: 0, status: 'done' }] }) });

    await service.run(makeRunParams());

    const prompt = mockAiExecute.mock.calls[0][0].prompt;
    expect(prompt).not.toContain('- Hand-off step (run lint or smokes');
    expect(prompt).not.toContain('mark not-applicable, not partially-done');
  });

  it('renders an allowed commit policy without blocked wording when outcomes exist', async () => {
    mockAiExecute.mockResolvedValue({ content: JSON.stringify({ statuses: [{ index: 0, status: 'done' }] }) });

    await service.run(makeRunParams({
      verificationOutcomes: [{ id: 'v1', command: 'yarn test', policy: 'enforced', status: 'passed' }],
      commitPolicy: { allowsCommit: true, complexity: 'low' },
    }));

    const prompt = mockAiExecute.mock.calls[0][0].prompt;
    expect(prompt).toContain('Commit policy: allowed');
    expect(prompt).not.toContain('Commit policy: blocked');
    expect(prompt).toContain('- Hand-off step (run lint or smokes');
  });

  it('omits commits line from prompt when commitPolicy is set but no baseRef', async () => {
    mockAiExecute.mockResolvedValue({ content: JSON.stringify({ statuses: [{ index: 0, status: 'done' }] }) });

    await service.run(makeRunParams({
      commitPolicy: { allowsCommit: false, complexity: 'medium' },
    }));

    const prompt = mockAiExecute.mock.calls[0][0].prompt;
    expect(prompt).toContain('## Command execution evidence');
    expect(prompt).not.toContain('Commits created since baseline');
  });

  it('passes execution evidence to the pull assessor and calls getStatus', async () => {
    mockPullAssess.mockResolvedValue(pullResult([{ index: 0, status: 'done' }]));

    await service.run(makeRunParams({
      modeDirective: pullDirective,
      verificationOutcomes: [{ id: 'v1', command: 'yarn test', policy: 'enforced', status: 'passed' }],
      commitPolicy: { allowsCommit: false, complexity: 'high' } as never,
    }));

    expect(mockPullAssess).toHaveBeenCalled();
    expect(mockAiExecute).not.toHaveBeenCalled();
    expect(mockGitGetStatus).toHaveBeenCalled();
    expect(mockPullAssess.mock.calls[0][0].executionEvidenceSection).toContain('## Command execution evidence');
  });

  describe('pull coverage cross-check', () => {
    const mockChecklist = (nameStatus: string): void => {
      const { execFile: mockExecFile } = jest.requireMock('node:child_process');
      mockExecFile.mockImplementation(
        (_cmd: string, args: string[], _opts: unknown, callback: (error: null, result: { stdout: string }) => void) => {
          callback(null, { stdout: args.includes('--name-status') ? nameStatus : 'diff body' });
        },
      );
    };

    it('downgrades a done step that mentions an uninspected checklist path', async () => {
      mockChecklist('M\tsrc/a.ts\nM\tsrc/b.ts\n');
      mockPullAssess.mockResolvedValue(pullResult([{ index: 0, status: 'done' }], ['src/b.ts']));
      const mockAppendToLogFile = getMockAppendToLogFile();
      mockAppendToLogFile.mockClear();

      const outcome = await service.run(makeRunParams({
        modeDirective: pullDirective, steps: ['Edit src/a.ts'], runFixRound: jest.fn(),
      }));

      expect(mockAppendToLogFile).toHaveBeenCalledWith(
        'WARN', 'step-verify.pull.coverage-gap indices=0 paths=src/a.ts', 'step-verification',
      );
      expect(mockAppendToLogFile).toHaveBeenCalledWith(
        'INFO', expect.stringContaining('step-verify.status index=0 status=unverifiable missing='), 'step-verification',
      );
      expect(outcome.summary).toMatchObject({ unverifiable: 1, pending: 0 });
    });

    it('does not downgrade under full coverage and ignores extra reported paths', async () => {
      mockChecklist('M\tsrc/a.ts\n');
      mockPullAssess.mockResolvedValue(pullResult([{ index: 0, status: 'done' }], ['./src/a.ts', 'src/extra.ts']));
      const mockAppendToLogFile = getMockAppendToLogFile();
      mockAppendToLogFile.mockClear();

      const outcome = await service.run(makeRunParams({ modeDirective: pullDirective, steps: ['Edit src/a.ts'] }));

      expect(outcome.summary).toMatchObject({ unverifiable: 0, done: 1 });
      expect(mockAppendToLogFile).not.toHaveBeenCalledWith(
        'WARN', expect.stringContaining('step-verify.pull.coverage-gap'), expect.anything(),
      );
    });

    it('retries the attempt when the assessor reports no inspectedPaths for a non-empty checklist', async () => {
      mockChecklist('M\tsrc/a.ts\n');
      mockPullAssess
        .mockResolvedValueOnce(pullResult([{ index: 0, status: 'done' }], []))
        .mockResolvedValueOnce(pullResult([{ index: 0, status: 'done' }], ['src/a.ts']));

      const outcome = await service.run(makeRunParams({ modeDirective: pullDirective, steps: ['Edit src/a.ts'] }));

      expect(mockPullAssess).toHaveBeenCalledTimes(2);
      expect(outcome.summary).toMatchObject({ unverifiable: 0, done: 1 });
    });

    it('skips the cross-check when the checklist is empty', async () => {
      mockPullAssess.mockResolvedValue(pullResult([{ index: 0, status: 'done' }], []));

      const outcome = await service.run(makeRunParams({ modeDirective: pullDirective, steps: ['Edit src/a.ts'] }));

      expect(outcome.summary).toMatchObject({ unverifiable: 0, done: 1 });
    });
  });

  describe('applyPullCoverageDowngrades', () => {
    const steps = [{ index: 0, text: 'Edit src/a.ts' }, { index: 1, text: 'Edit src/c.ts' }];

    it('downgrades done and not-applicable steps naming an uncovered path and leaves others', () => {
      const statuses: StepAssessment[] = [
        { index: 0, status: 'not-applicable' },
        { index: 1, status: 'done' },
      ];
      const result = applyPullCoverageDowngrades({
        statuses, steps, uncoveredPaths: ['src/a.ts'], repoDir: '/repos/shop',
      });
      expect(result[0]).toEqual({ index: 0, status: 'unverifiable', missing: expect.stringContaining('src/a.ts') });
      expect(result[1]).toBe(statuses[1]);
    });

    it('normalizes ./ and repoDir prefixes on uncovered paths', () => {
      const statuses: StepAssessment[] = [{ index: 0, status: 'done' }, { index: 1, status: 'done' }];
      const result = applyPullCoverageDowngrades({
        statuses, steps, uncoveredPaths: ['./src/a.ts', '/repos/shop/src/c.ts'], repoDir: '/repos/shop',
      });
      expect(result.map(r => r.status)).toEqual(['unverifiable', 'unverifiable']);
    });

    it('matches paths on boundaries so src/a.tsx does not mention src/a.ts', () => {
      const statuses: StepAssessment[] = [{ index: 0, status: 'done' }];
      const result = applyPullCoverageDowngrades({
        statuses, steps: [{ index: 0, text: 'Edit src/a.tsx' }], uncoveredPaths: ['src/a.ts'], repoDir: '/repo',
      });
      expect(result).toEqual(statuses);
    });

    it('never downgrades partially-done or not-done steps', () => {
      const statuses: StepAssessment[] = [{ index: 0, status: 'not-done', missing: 'x' }];
      const result = applyPullCoverageDowngrades({
        statuses, steps, uncoveredPaths: ['src/a.ts'], repoDir: '/repo',
      });
      expect(result).toEqual(statuses);
    });
  });

  it('reports exhausted assessment after an internal error', async () => {
    mockGitGetStatus.mockRejectedValue(new Error('git exploded'));

    await expect(service.run(makeRunParams())).rejects.toThrow('unfinished steps: 1');
  });

  it('rethrows AI provider auth errors from the verification loop', async () => {
    const authError = Object.assign(new Error('auth failure'), { name: 'AiProviderError', category: 'auth' as const });
    jest.spyOn(service as any, 'runVerificationLoop').mockRejectedValueOnce(authError);

    await expect(service.run(makeRunParams())).rejects.toBe(authError);
  });

  it('rethrows a plain error from the fix round', async () => {
    mockAiExecute.mockResolvedValueOnce({ content: JSON.stringify({ statuses: [{ index: 0, status: 'not-done', missing: 'x' }] }) });
    const fixRoundError = new Error('boom');
    const mockFixRound = jest.fn().mockRejectedValue(fixRoundError);
    const mockAppendToLogFile = jest.requireMock('../common/logger/log-file-writer').appendToLogFile;

    await expect(service.run(makeRunParams({ runFixRound: mockFixRound }))).rejects.toBe(fixRoundError);

    expect(mockFixRound).toHaveBeenCalledTimes(1);
    const [promptArg, sessionIdArg] = mockFixRound.mock.calls[0];
    expect(typeof promptArg).toBe('string');
    expect(sessionIdArg).toBeDefined();
    expect(mockAppendToLogFile).toHaveBeenCalledWith(
      'ERROR',
      expect.stringContaining('step-verify.error cause=boom'),
      'step-verification',
    );
  });

  const unfinishedSummary = (rounds: number) => ({
    assessments: [{ index: 0, status: 'not-done', missing: 'x' }],
    rounds, done: 0, pending: 1, unverifiable: 0, suppressed: 0,
  });

  it('logs step-verify.error as WARN when step assessment exhausts', async () => {
    mockAiExecute.mockResolvedValue({ content: 'not json' });
    const mockAppendToLogFile = jest.requireMock('../common/logger/log-file-writer').appendToLogFile;
    mockAppendToLogFile.mockClear();

    await service.run(makeRunParams({
      stallWindow: 2,
      refreshSteps: jest.fn().mockResolvedValue(new Map([[0, 'Step A']])),
      runFixRound: jest.fn(),
    })).catch((error: unknown) => error);

    expect(mockAppendToLogFile).toHaveBeenCalledWith(
      'WARN',
      expect.stringContaining('step-verify.error cause=Step assessment failed for unfinished steps: 1'),
      'step-verification',
    );
    const errorLines = mockAppendToLogFile.mock.calls.filter(
      ([level, message]: [string, string]) => level === 'ERROR' && message.includes('step-verify.error'),
    );
    expect(errorLines).toHaveLength(0);
  });

  it('maps unverified steps to original plan step numbers', async () => {
    mockAiExecute.mockResolvedValue({ content: 'not json' });

    const failure = await service.run(makeRunParams({
      stallWindow: 2,
      planStepNumbers: [3],
      refreshSteps: jest.fn().mockResolvedValue(new Map([[0, 'Step A']])),
      runFixRound: jest.fn(),
    })).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(StepAssessmentExhaustedError);
    const exhausted = failure as StepAssessmentExhaustedError;
    expect(exhausted.outcome.summary.assessments[0].index).toBe(2);
    expect(exhausted.message).toContain('unfinished steps: 3');
  });

  it('keeps steps settled in earlier rounds and their last unfinished verdicts when a later assessment exhausts', async () => {
    const statuses = [{ index: 0, status: 'done' }, { index: 1, status: 'not-done', missing: 'x' }];
    mockAiExecute
      .mockResolvedValueOnce({ content: JSON.stringify({ statuses }) })
      .mockResolvedValueOnce({ content: 'not json' });

    const failure = await service.run(makeRunParams({ steps: ['Step A', 'Step B'], stallWindow: 2 }))
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(StepAssessmentExhaustedError);
    const { summary } = (failure as StepAssessmentExhaustedError).outcome;
    expect(summary).toEqual({
      assessments: [
        { index: 0, status: 'done' },
        { index: 1, status: 'not-done', missing: 'x' },
      ],
      rounds: 2, done: 1, pending: 1, unverifiable: 0, suppressed: 0,
    });
  });

  it('labels only never-assessed steps unverifiable when a later assessment exhausts', async () => {
    mockAiExecute.mockResolvedValue({ content: 'not json' });

    const failure = await service.run(makeRunParams({ steps: ['Step A', 'Step B'], stallWindow: 2 }))
      .catch((error: unknown) => error);

    const { summary } = (failure as StepAssessmentExhaustedError).outcome;
    expect(summary.assessments.map(({ status }) => status)).toEqual(['unverifiable', 'unverifiable']);
    expect(summary.pending).toBe(0);
  });

  it('reports settled and exhausted steps in plan step numbers', async () => {
    const statuses = [{ index: 0, status: 'done' }, { index: 1, status: 'not-done', missing: 'x' }];
    mockAiExecute
      .mockResolvedValueOnce({ content: JSON.stringify({ statuses }) })
      .mockResolvedValueOnce({ content: 'not json' });

    const failure = await service.run(makeRunParams({
      steps: ['Step A', 'Step B'], planStepNumbers: [2, 4], stallWindow: 2,
    })).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(StepAssessmentExhaustedError);
    const exhausted = failure as StepAssessmentExhaustedError;
    expect(exhausted.outcome.summary.assessments).toEqual([
      { index: 1, status: 'done' },
      { index: 3, status: 'not-done', missing: 'x' },
    ]);
    expect(exhausted.message).toContain('unfinished steps: 4');
    expect(mockAiExecute.mock.calls).toHaveLength(3);
  });

  it('terminates when refreshSteps is set and assessor consistently returns invalid JSON', async () => {
    mockAiExecute.mockResolvedValue({ content: 'not json' });
    const mockRefreshSteps = jest.fn().mockResolvedValue(new Map([[0, 'Step A enriched']]));

    await expect(service.run(makeRunParams({
      stallWindow: 2,
      refreshSteps: mockRefreshSteps,
      runFixRound: jest.fn(),
    }))).rejects.toThrow('unfinished steps: 1');

    expect(mockRefreshSteps).toHaveBeenCalledTimes(2);
  });

  it('accumulates extraPassCount from fix rounds', async () => {
    mockAiExecute
      .mockResolvedValueOnce({ content: JSON.stringify({ statuses: [{ index: 0, status: 'not-done', missing: 'x' }] }) })
      .mockResolvedValueOnce({ content: JSON.stringify({ statuses: [{ index: 0, status: 'done' }] }) });
    const mockFixRound = jest.fn().mockResolvedValue({ sessionId: 'sess-2', passCount: 2 });

    const outcome = await service.run(makeRunParams({ runFixRound: mockFixRound }));

    expect(outcome.extraPassCount).toBe(2);
  });

  it('carries fix-round session and pass count on a final-round exhausted assessment', async () => {
    mockAiExecute
      .mockResolvedValueOnce({ content: JSON.stringify({ statuses: [{ index: 0, status: 'not-done', missing: 'x' }] }) })
      .mockResolvedValueOnce({ content: 'not json' });
    const mockFixRound = jest.fn().mockResolvedValue({ sessionId: 'sess-2', passCount: 2 });

    const failure = await service.run(makeRunParams({ stallWindow: 2, runFixRound: mockFixRound }))
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(StepAssessmentExhaustedError);
    const { outcome } = failure as StepAssessmentExhaustedError;
    expect(outcome.sessionId).toBe('sess-2');
    expect(outcome.extraPassCount).toBe(2);
    expect(outcome.summary).toEqual(unfinishedSummary(2));
    expect(mockFixRound).toHaveBeenCalledTimes(1);
    expect(typeof mockFixRound.mock.calls[0][0]).toBe('string');
  });

  it('carries fix-round session and pass count when consecutive assessment failures exhaust', async () => {
    mockAiExecute
      .mockResolvedValueOnce({ content: JSON.stringify({ statuses: [{ index: 0, status: 'not-done', missing: 'x' }] }) })
      .mockResolvedValueOnce({ content: 'not json' })
      .mockResolvedValueOnce({ content: 'not json' });
    const mockFixRound = jest.fn().mockResolvedValue({ sessionId: 'sess-3', passCount: 1 });
    const mockRefreshSteps = jest.fn().mockResolvedValue(new Map([[0, 'Step A']]));

    const failure = await service.run(makeRunParams({
      stallWindow: 2, refreshSteps: mockRefreshSteps, runFixRound: mockFixRound,
    })).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(StepAssessmentExhaustedError);
    const { outcome } = failure as StepAssessmentExhaustedError;
    expect(outcome.sessionId).toBe('sess-3');
    expect(outcome.extraPassCount).toBe(1);
    expect(outcome.summary).toEqual(unfinishedSummary(3));
    expect(mockFixRound).toHaveBeenCalledTimes(1);
    expect(typeof mockFixRound.mock.calls[0][0]).toBe('string');
  });

  it('terminates as stalled when refreshSteps is set and pending count plateaus over stallWindow rounds', async () => {
    mockAiExecute
      .mockResolvedValueOnce({ content: JSON.stringify({ statuses: [{ index: 0, status: 'not-done', missing: 'impl' }] }) })
      .mockResolvedValueOnce({ content: JSON.stringify({ statuses: [{ index: 0, status: 'not-done', missing: 'impl v2' }] }) })
      .mockResolvedValueOnce({ content: JSON.stringify({ statuses: [{ index: 0, status: 'not-done', missing: 'impl v3' }] }) });
    const refreshSteps = jest.fn().mockImplementation((indices: number[]) => Promise.resolve(new Map(indices.map(index => [index, 'Step A']))));
    const runFixRound = jest.fn().mockResolvedValue({ sessionId: 'fix-sess' });

    const outcome = await service.run(makeRunParams({ stallWindow: 3, refreshSteps, runFixRound }));

    expect(outcome.summary?.pending).toBe(1);
    expect(refreshSteps).toHaveBeenCalledTimes(3);
  });

  it('does not stall when pending count strictly decreases each round (completes successfully)', async () => {
    mockAiExecute
      .mockResolvedValueOnce({ content: JSON.stringify({ statuses: [{ index: 0, status: 'not-done', missing: 'x' }, { index: 1, status: 'not-done', missing: 'y' }, { index: 2, status: 'not-done', missing: 'z' }] }) })
      .mockResolvedValueOnce({ content: JSON.stringify({ statuses: [{ index: 0, status: 'done' }, { index: 1, status: 'not-done', missing: 'y' }, { index: 2, status: 'not-done', missing: 'z' }] }) })
      .mockResolvedValueOnce({ content: JSON.stringify({ statuses: [{ index: 1, status: 'done' }, { index: 2, status: 'not-done', missing: 'z' }] }) })
      .mockResolvedValueOnce({ content: JSON.stringify({ statuses: [{ index: 2, status: 'done' }] }) });
    const refreshSteps = jest.fn().mockImplementation((indices: number[]) => Promise.resolve(new Map(indices.map(index => [index, ['Step A', 'Step B', 'Step C'][index]]))));
    const runFixRound = jest.fn().mockResolvedValue({ sessionId: 'fix-sess' });

    const outcome = await service.run(makeRunParams({
      steps: ['Step A', 'Step B', 'Step C'],
      stallWindow: 3,
      refreshSteps,
      runFixRound,
    }));

    expect(outcome.summary?.pending).toBe(0);
    expect(outcome.summary?.done).toBe(3);
  });

  it('assesses only pending indices when a refresher returns extra step text', async () => {
    mockAiExecute
      .mockResolvedValueOnce({ content: JSON.stringify({ statuses: [
        { index: 0, status: 'done' }, { index: 1, status: 'not-done', missing: 'implementation' },
      ] }) })
      .mockResolvedValueOnce({ content: JSON.stringify({ statuses: [{ index: 1, status: 'not-done', missing: 'implementation' }] }) });
    const refreshSteps = jest.fn()
      .mockResolvedValueOnce(new Map([[0, 'Step A'], [1, 'Step B']]))
      .mockResolvedValueOnce(new Map([[0, 'stale Step A'], [1, 'Step B']]));
    const outcome = await service.run(makeRunParams({
      steps: ['Step A', 'Step B'], stallWindow: 2, refreshSteps,
      runFixRound: jest.fn().mockResolvedValue({ sessionId: 'fix-sess' }),
    }));

    expect(outcome.summary?.pending).toBe(1);
    expect(mockAiExecute.mock.calls[1][0].prompt).not.toContain('[Plan step 0]');
  });

  it('terminates as stalled when pending count increases within stallWindow', async () => {
    mockAiExecute
      .mockResolvedValueOnce({ content: JSON.stringify({ statuses: [{ index: 0, status: 'not-done', missing: 'x' }, { index: 1, status: 'done' }, { index: 2, status: 'done' }] }) })
      .mockResolvedValueOnce({ content: JSON.stringify({ statuses: [{ index: 0, status: 'not-done', missing: 'x2' }] }) })
      .mockResolvedValueOnce({ content: JSON.stringify({ statuses: [{ index: 0, status: 'not-done', missing: 'x3' }] }) });
    const refreshSteps = jest.fn().mockImplementation((indices: number[]) => Promise.resolve(new Map(indices.map(index => [index, ['Step A', 'Step B', 'Step C'][index]]))));
    const runFixRound = jest.fn().mockResolvedValue({ sessionId: 'fix-sess' });

    const outcome = await service.run(makeRunParams({
      steps: ['Step A', 'Step B', 'Step C'],
      stallWindow: 3,
      refreshSteps,
      runFixRound,
    }));

    expect(outcome.summary?.pending).toBeGreaterThan(0);
    expect(refreshSteps).toHaveBeenCalledTimes(3);
  });

  it('strips repo name prefix from refreshSteps results before building assessor prompt', async () => {
    mockAiExecute.mockResolvedValue({
      content: JSON.stringify({ statuses: [{ index: 0, status: 'done' }] }),
    });
    const refreshSteps = jest.fn().mockImplementation((indices: number[]) => Promise.resolve(new Map(indices.map(index => [index, 'Edit dummy-client-a/src/main.ts']))));

    await service.run(makeRunParams({
      repoDir: '/repos/dummy-client-a',
      stallWindow: 1,
      refreshSteps,
      runFixRound: jest.fn().mockResolvedValue({ sessionId: 'fix-sess' }),
    }));

    const capturedPrompt: string = mockAiExecute.mock.calls[0][0].prompt as string;
    expect(capturedPrompt).toContain('src/main.ts');
    expect(capturedPrompt).not.toContain('dummy-client-a/src/main.ts');
  });

  it('terminates after one round when stallWindow is 1 and steps remain pending', async () => {
    mockAiExecute.mockResolvedValue({
      content: JSON.stringify({ statuses: [{ index: 0, status: 'not-done', missing: 'impl' }] }),
    });
    const refreshSteps = jest.fn().mockImplementation((indices: number[]) => Promise.resolve(new Map(indices.map(index => [index, 'Step A']))));
    const runFixRound = jest.fn().mockResolvedValue({ sessionId: 'fix-sess' });

    const outcome = await service.run(makeRunParams({ stallWindow: 1, refreshSteps, runFixRound }));

    expect(outcome.summary?.pending).toBe(1);
    expect(refreshSteps).toHaveBeenCalledTimes(1);
    expect(runFixRound).not.toHaveBeenCalled();
  });

  it('forwards planStepNumbers into the fix prompt passed to runFixRound', async () => {
    mockAiExecute.mockResolvedValue({
      content: JSON.stringify({ statuses: [{ index: 0, status: 'not-done', missing: 'impl' }] }),
    });
    const runFixRound = jest.fn().mockResolvedValue({ sessionId: 'fix-sess' });

    await service.run(makeRunParams({ stallWindow: 2, planStepNumbers: [7], runFixRound }));

    expect(runFixRound).toHaveBeenCalled();
    expect(runFixRound.mock.calls[0][0]).toContain('Step 0 (not-done) - plan step 7');
  });

  describe('identical-findings stop', () => {
    const finding = (index: number, missing: string): StepAssessment => ({ index, status: 'not-done', missing });
    const notDonePayload = (missing: string) => ({
      content: JSON.stringify({ statuses: [{ index: 0, status: 'not-done', missing }] }),
    });
    const refreshAll = () => jest.fn().mockImplementation(
      (indices: number[]) => Promise.resolve(new Map(indices.map(index => [index, 'Step A']))),
    );
    const loggedLines = (): string[] => getMockAppendToLogFile().mock.calls
      .filter(([level]: [string]) => level === 'WARN')
      .map(([, line]: [string, string]) => line);

    beforeEach(() => getMockAppendToLogFile().mockClear());

    it.each([
      ['whitespace and case differ', [finding(0, 'Add  the Guard')], [finding(0, ' add the guard ')], true],
      ['index sets differ', [finding(0, 'x')], [finding(1, 'x')], false],
      ['missing text changed', [finding(0, 'x')], [finding(0, 'y')], false],
      ['previous is empty', [], [finding(0, 'x')], false],
    ])('isSameFindings: %s', (_name, previous, current, expected) => {
      expect(isSameFindings(previous, current)).toBe(expected);
    });

    it('stops after the second identical round in push mode with refreshSteps', async () => {
      mockAiExecute.mockResolvedValue(notDonePayload('impl'));
      const runFixRound = jest.fn().mockResolvedValue({ sessionId: 'fix-sess' });

      const outcome = await service.run(makeRunParams({ stallWindow: 3, refreshSteps: refreshAll(), runFixRound }));

      expect(outcome.summary?.pending).toBe(1);
      expect(mockAiExecute.mock.calls).toHaveLength(2);
      expect(runFixRound.mock.calls).toHaveLength(1);
      expect(loggedLines().some(line => line.includes('step-verify.stalled')
        && line.includes('reason=identical-findings'))).toBe(true);
    });

    it('stops after the second identical round in push mode without refreshSteps', async () => {
      mockAiExecute.mockResolvedValue(notDonePayload('impl'));
      const runFixRound = jest.fn().mockResolvedValue({ sessionId: 'fix-sess' });

      const outcome = await service.run(makeRunParams({ stallWindow: 3, runFixRound }));

      expect(outcome.summary?.pending).toBe(1);
      expect(mockAiExecute.mock.calls).toHaveLength(2);
      expect(runFixRound.mock.calls).toHaveLength(1);
      expect(mockAiExecute.mock.calls[1][0].structuredOutput.schema).toBe(stepAssessmentResponseJsonSchema);
      expect(runFixRound.mock.calls[0][0]).toContain('impl');
      expect(loggedLines().some(line => line.includes('step-verify.stalled')
        && line.includes('reason=identical-findings'))).toBe(true);
    });

    it('compares the assessed rounds on either side of a failed round as consecutive', async () => {
      mockAiExecute
        .mockResolvedValueOnce(notDonePayload('impl'))
        .mockResolvedValueOnce({ content: 'not json' })
        .mockResolvedValueOnce({ content: 'not json' })
        .mockResolvedValueOnce(notDonePayload('impl'));
      const runFixRound = jest.fn().mockResolvedValue({ sessionId: 's2', passCount: 1 });

      const outcome = await service.run(makeRunParams({ stallWindow: 3, runFixRound }));

      expect(outcome.summary?.pending).toBe(1);
      expect(mockAiExecute.mock.calls).toHaveLength(4);
      expect(runFixRound.mock.calls).toHaveLength(1);
      expect(loggedLines().some(line => line.includes('step-verify.stalled')
        && line.includes('reason=identical-findings'))).toBe(true);
    });

    it('stops after the second identical round in pull mode', async () => {
      mockPullAssess.mockResolvedValue(pullResult([finding(0, 'impl')]));
      const runFixRound = jest.fn().mockResolvedValue({ sessionId: 'fix-sess' });

      const outcome = await service.run(makeRunParams({
        modeDirective: pullDirective, stallWindow: 3, refreshSteps: refreshAll(), runFixRound,
      }));

      expect(outcome.summary?.pending).toBe(1);
      expect(mockPullAssess.mock.calls).toHaveLength(2);
      expect(runFixRound.mock.calls).toHaveLength(1);
      expect(mockPullAssess.mock.calls[1][0]).toMatchObject({ repoDir: '/repo' });
      expect(runFixRound.mock.calls[0][0]).toContain('impl');
      expect(loggedLines().some(line => line.includes('step-verify.stalled')
        && line.includes('reason=identical-findings'))).toBe(true);
    });

    it('keeps looping until the window rule ends it when the missing text changes each round', async () => {
      mockAiExecute
        .mockResolvedValueOnce(notDonePayload('first gap'))
        .mockResolvedValueOnce(notDonePayload('second gap'))
        .mockResolvedValueOnce(notDonePayload('third gap'));
      const runFixRound = jest.fn().mockResolvedValue({ sessionId: 'fix-sess' });

      await service.run(makeRunParams({ stallWindow: 3, refreshSteps: refreshAll(), runFixRound }));

      expect(mockAiExecute.mock.calls).toHaveLength(3);
      const stalledLines = loggedLines().filter(line => line.includes('step-verify.stalled'));
      expect(stalledLines).toHaveLength(1);
      expect(stalledLines[0]).not.toContain('reason=identical-findings');
      expect(stalledLines[0]).toBe('step-verify.stalled pending=1 window=[1,1,1]');
    });
  });

  describe('logSkip', () => {
    it('emits step-verify.skipped with the given reason to the log file', () => {
      const { appendToLogFile: mockAppendToLogFile } = jest.requireMock('../common/logger/log-file-writer');

      service.logSkip('no-assessed-steps');

      expect(mockAppendToLogFile).toHaveBeenCalledWith(
        'INFO',
        'step-verify.skipped reason=no-assessed-steps',
        'step-verification',
      );
    });

    it('emits to console when silent is not true', () => {
      const presenter = module.get(CliPresenter);
      const mockProgress = jest.spyOn(presenter, 'progress');

      service.logSkip('disabled', false);

      expect(mockProgress).toHaveBeenCalledWith(
        expect.stringContaining('step-verify.skipped reason=disabled'),
      );
    });

    it('suppresses console output when silent is true but still writes to the log file', () => {
      const { appendToLogFile: mockAppendToLogFile } = jest.requireMock('../common/logger/log-file-writer');
      const presenter = module.get(CliPresenter);
      const mockProgress = jest.spyOn(presenter, 'progress');

      service.logSkip('no-changes', true);

      expect(mockProgress).not.toHaveBeenCalled();
      expect(mockAppendToLogFile).toHaveBeenCalledWith(
        'INFO',
        'step-verify.skipped reason=no-changes',
        'step-verification',
      );
    });
  });
});

describe('buildPlanStepVerificationPrompt needle search reminder', () => {
  it('tells the fixer to search case-insensitively across the whole repository', () => {
    const pending = [{ index: 0, status: 'missing', missing: 'x' }] as never;
    const prompt = buildPlanStepVerificationPrompt({ pending, round: 1, stepTexts: new Map([[0, 'step']]) });
    expect(prompt).toContain('case-insensitively across the whole repository');
  });
});
