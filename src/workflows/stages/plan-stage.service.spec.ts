import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { AiService } from '../../integrations/ai/ai.service';
import {
  InvestigationBlockedError,
  InvestigationService,
  renderReportsSection,
  type InvestigationRun,
} from '../../investigation';
import { PlanStageService } from './plan-stage.service';
import { StageAgentService } from '../../integrations/ai/stage-agent.service';
import { knownSkills, registerSkill } from '../../skills/skill-registry';
import {
  buildPlanArtifactManifest,
  buildPlanArtifactManifestPath,
  buildPlanArtifactFilename,
  hashPlanArtifactSources,
  writePlanArtifactManifest,
} from '../../common/utils/plan-artifact';
import { AiProviderError, PlanArtifactNotFoundError, ValidationError } from '../../common/utils/errors';
import { detectTestInfra } from '../../common/utils/detect-test-infra';
import { detectRepoConventions } from '../../common/utils/detect-repo-conventions';
import { gatherPlanCorrelation } from '../../common/utils/detect-prior-plans';
import { resolvePlanArtifactReference, readPlanArtifactManifest } from '../../common/utils/plan-artifact';
import { findConfigReadClusters } from '../../common/utils/find-existing-resolvers';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { estimatePlanComplexity } from '../../common/utils/estimate-plan-complexity';
import { createTempDir as createManagedTempDir } from '../../common/testing/temp-dir';
import { CliPresenter } from '../../common/presentation/cli-presenter.service';
import { PromptService } from '../../common/presentation/prompt.service';
import { createMockPromptService, resetMockPromptService } from '../../common/testing/prompt-service';

const mockPromptService = createMockPromptService();

jest.mock('../../common/utils/find-existing-resolvers', () => ({
  findConfigReadClusters: jest.fn().mockResolvedValue([]),
  findFunctionsByName: jest.fn().mockResolvedValue([]),
}));

jest.mock('../../common/utils/detect-prior-plans', () => ({
  gatherPlanCorrelation: jest.fn(),
}));

jest.mock('../../common/utils/detect-test-infra', () => ({
  detectTestInfra: jest.fn(),
}));

jest.mock('../../common/utils/detect-repo-conventions', () => {
  const actual = jest.requireActual('../../common/utils/detect-repo-conventions');
  return { ...actual, detectRepoConventions: jest.fn(), detectPackageManager: jest.fn() };
});

jest.mock('../../common/utils/extract-figma-links', () => ({
  searchFigmaLinksForTicket: jest.fn().mockResolvedValue([]),
  extractFigmaLinks: jest.fn().mockReturnValue([]),
  resolvePostParseFigmaLinks: jest.fn().mockResolvedValue([]),
}));

describe('PlanStageService', () => {
  const mockDetectTestInfra = detectTestInfra as jest.MockedFunction<typeof detectTestInfra>;
  const mockGatherPlanCorrelation = gatherPlanCorrelation as jest.MockedFunction<typeof gatherPlanCorrelation>;
  const mockDiscovery = {
    priorPlans: { plans: [], repoName: 'discovered' },
    planCorrelation: { matches: [], repoName: 'discovered' },
  };
  const mockDetectRepoConventions = detectRepoConventions as jest.MockedFunction<typeof detectRepoConventions>;
  const mockPlan = {
    action: 'fix',
    summary: 'Update auth redirect handling',
    estimatedComplexity: 'low',
    steps: [{ description: 'Inspect redirect logic' }, { description: 'Adjust callback handling' }],
    affectedFiles: ['src/auth/callback.ts'],
    verification: {
      targeted: [
        {
          id: 'manual-auth-smoke',
          run: 'yarn test:manual -- test-auth-redirect',
          policy: 'enforced',
          reason: 'Covers redirect callback flow',
        },
      ],
    },
    risks: [{ description: 'Regression in login flow', severity: 'low' }],
  };

  const investigationRun: InvestigationRun = {
    claims: [{ id: 'C1', kind: 'risk', statement: 'login may regress', files: [], steps: [] }],
    reports: [{ id: 'R1', claimId: 'C1', verdict: 'confirmed', summary: 'confirmed by caller', evidence: [] }],
  };

  const buildService = async (agentEnabled: boolean = false, planStageConfig?: Record<string, unknown>) => {
    const module = await Test.createTestingModule({
      providers: [
        { provide: PromptService, useValue: mockPromptService },
        PlanStageService,
        { provide: InvestigationService, useValue: { run: jest.fn().mockResolvedValue(investigationRun) } },
        {
          provide: AiService,
          useValue: {
            generatePlan: jest.fn().mockResolvedValue(mockPlan),
            validatePlanJson: jest.fn().mockResolvedValue(mockPlan),
          },
        },
        {
          provide: StageAgentService,
          useValue: {
            isEnabledForStage: jest.fn().mockReturnValue(agentEnabled),
            generatePlan: jest.fn().mockResolvedValue({ plan: mockPlan, sessionId: undefined }),
            enrichPlanWithDirectoryConfigs: jest.fn(),
          },
        },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string, fallback?: unknown) => {
              if (key === 'stages.plan') return planStageConfig;
              if (key === 'stages.plan.backend') return planStageConfig?.backend;
              if (key === 'stages.plan.investigation.concurrency') {
                const investigation = planStageConfig?.investigation as { concurrency?: number } | undefined;
                return investigation?.concurrency ?? fallback;
              }
              return fallback;
            }),
          },
        },
        { provide: CliPresenter, useValue: { note: jest.fn(), outcome: jest.fn() } },
      ],
    }).compile();

    return {
      investigationService: module.get<jest.Mocked<InvestigationService>>(InvestigationService),
      presenter: module.get<jest.Mocked<CliPresenter>>(CliPresenter),
      service: module.get(PlanStageService),
      aiService: module.get(AiService),
      stageAgentService: module.get(StageAgentService),
    };
  };

  afterEach(() => {
    jest.restoreAllMocks();
    resetMockPromptService(mockPromptService);
  });

  beforeEach(() => {
    mockDetectTestInfra.mockReturnValue({
      primary: 'node',
      ecosystems: [
        {
          ecosystem: 'node',
          nodeVersionMajor: 22,
          hasNodeTest: true,
          frameworks: ['jest'],
          scripts: { test: 'jest', 'test:manual': 'ts-node run-manual-test.ts' },
          allScriptNames: ['test', 'test:manual'],
          testPatterns: {
            fileSuffix: '.spec',
            mockPrefix: 'mock',
            mockFactoryPrefix: 'createMock',
            describeStyle: 'flat',
            helperPaths: ['src/test/helpers.ts'],
            mockCleanup: { namespace: 'jest', method: 'restoreAllMocks' },
            diSetupPattern: 'testing-module',
            errorHandlerExits: true,
          },
        },
      ],
    });
    mockDetectRepoConventions.mockReturnValue({ packageManager: 'yarn' } as any);
    mockGatherPlanCorrelation.mockReset();
    mockGatherPlanCorrelation.mockReturnValue(mockDiscovery);
  });

  it('generates a plan using extracted ticket summary and affected repositories', async () => {
    const { service, aiService } = await buildService();

    await service.generatePlan('# PROJ-123: Fix auth redirect\n\n## Description\n\nRestore callback flow\n', {
      action: 'fix',
      ticketKey: 'PROJ-123',
      affectedRepositories: ['repo-a', 'repo-b'],
    });

    expect(aiService.generatePlan).toHaveBeenCalledWith(
      'fix',
      expect.stringContaining('Restore callback flow'),
      expect.objectContaining({
        ticketKey: 'PROJ-123',
        summary: 'Fix auth redirect',
        affectedRepositories: ['repo-a', 'repo-b'],
        testInfra: expect.objectContaining({
          primary: expect.any(String),
          ecosystems: expect.arrayContaining([
            expect.objectContaining({
              ecosystem: 'node',
              testPatterns: expect.objectContaining({
                fileSuffix: '.spec',
              }),
            }),
          ]),
        }),
      })
    );
  });

  it('derives conventions from repoDir before generating a plan', async () => {
    const { service, aiService } = await buildService();

    await service.generatePlan('Ticket body', { action: 'fix', repoDir: '/tmp/yarn-repo' });

    expect(mockDetectRepoConventions).toHaveBeenCalledWith('/tmp/yarn-repo');
    expect(aiService.generatePlan).toHaveBeenCalledWith(
      'fix',
      'Ticket body',
      expect.objectContaining({ conventions: expect.objectContaining({ packageManager: 'yarn' }) })
    );
  });

  it('preserves repoDir when createPlanArtifact starts plan generation', async () => {
    const { service, aiService } = await buildService();
    const repoDir = createManagedTempDir('plan-repo-dir');
    const ticketPath = path.join(repoDir, 'PROJ-REPO-DIR.md');
    fs.writeFileSync(ticketPath, '# PROJ-REPO-DIR: Preserve repo directory');
    const generatePlanSpy = jest.spyOn(service, 'generatePlan');

    await service.createPlanArtifact(
      { ticketKey: 'PROJ-REPO-DIR', content: '# PROJ-REPO-DIR: Preserve repo directory', path: ticketPath },
      { action: 'fix', repoDir }
    );

    expect(generatePlanSpy).toHaveBeenCalledWith(
      '# PROJ-REPO-DIR: Preserve repo directory',
      expect.objectContaining({ repoDir })
    );
    expect(aiService.generatePlan).toHaveBeenCalled();
  });

  it('keeps explicitly supplied conventions instead of deriving replacements', async () => {
    const { service, aiService } = await buildService();
    const mockConventions = { packageManager: 'bun' } as any;
    mockDetectRepoConventions.mockClear();

    await service.generatePlan('Ticket body', {
      action: 'fix', repoDir: '/tmp/bun-repo', conventions: mockConventions,
    });

    expect(mockDetectRepoConventions).not.toHaveBeenCalled();
    expect(aiService.generatePlan).toHaveBeenCalledWith(
      'fix',
      'Ticket body',
      expect.objectContaining({ conventions: mockConventions })
    );
  });

  it('passes context repositories to the plan agent', async () => {
    const { service, stageAgentService } = await buildService(true);

    await service.generatePlan('Ticket body', {
      action: 'fix', repoDir: '/tmp/repo-a', contextRepoDirs: ['/tmp/repo-b'],
    });

    expect(stageAgentService.generatePlan).toHaveBeenCalledWith(
      expect.objectContaining({ contextRepoDirs: ['/tmp/repo-b'] })
    );
  });

  it('uses the stage agent service when plan agent mode is enabled', async () => {
    const { service, aiService, stageAgentService } = await buildService(true);

    await service.generatePlan('Ticket body', {
      action: 'fix',
      ticketKey: 'PROJ-321',
      affectedRepositories: ['repo-a'],
    });

    expect(stageAgentService.generatePlan).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'fix',
        issueContent: 'Ticket body',
        ticketKey: 'PROJ-321',
        affectedRepositories: ['repo-a'],
        testInfra: expect.objectContaining({
          primary: expect.any(String),
          ecosystems: expect.arrayContaining([
            expect.objectContaining({
              ecosystem: 'node',
              testPatterns: expect.objectContaining({
                fileSuffix: '.spec',
              }),
            }),
          ]),
        }),
      })
    );
    expect(aiService.generatePlan).not.toHaveBeenCalled();
  });

  it('passes conventions and prior plans through to AI service', async () => {
    const { service, aiService } = await buildService();
    const mockConventions = {
      language: 'typescript',
      linter: null,
      typescript: null,
      go: null,
      python: null,
      terraform: null,
      folderStructure: [],
      namingPattern: 'kebab-case',
      nestjsDetected: false,
      importStyle: 'commonjs',
      keyDependencies: [],
      errorHandlingPaths: [],
      gitHooks: [],
    };
    const mockPriorPlans = { plans: [], repoName: 'test-repo' };
    const mockPlanCorrelation = { matches: [], repoName: 'test-repo' };

    await service.generatePlan('Ticket body', {
      action: 'fix',
      conventions: mockConventions as any,
      priorPlans: mockPriorPlans as any,
      planCorrelation: mockPlanCorrelation as any,
    });

    expect(aiService.generatePlan).toHaveBeenCalledWith(
      'fix',
      'Ticket body',
      expect.objectContaining({
        conventions: mockConventions,
        priorPlans: mockPriorPlans,
        planCorrelation: mockPlanCorrelation,
      })
    );
    expect(mockGatherPlanCorrelation).not.toHaveBeenCalled();
  });

  it('auto-computes prior plan correlation when the caller supplies none', async () => {
    const { service, aiService } = await buildService();
    const repoDir = createManagedTempDir('plan-autofill');

    const result = await service.generatePlan('Ticket body', { action: 'fix', repoDir });

    expect(mockGatherPlanCorrelation).toHaveBeenCalledTimes(1);
    expect(mockGatherPlanCorrelation.mock.calls[0]).toEqual(['Ticket body', repoDir]);
    expect(aiService.generatePlan).toHaveBeenCalledWith(
      'fix', 'Ticket body',
      expect.objectContaining({ priorPlans: mockDiscovery.priorPlans, planCorrelation: mockDiscovery.planCorrelation })
    );
    expect(result.planCorrelation).toBe(mockDiscovery.planCorrelation);
  });

  it('demotes a high risk whose cited quote is absent and recomputes complexity', async () => {
    const logFileWriter = require('../../common/logger/log-file-writer');
    const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
    const repoDir = createManagedTempDir('plan-risk-evidence');
    fs.writeFileSync(path.join(repoDir, 'a.ts'), 'const real = 1;\n');
    const { service, aiService } = await buildService();
    (aiService.generatePlan as jest.Mock).mockResolvedValueOnce({
      ...mockPlan,
      risks: [{
        description: 'Breaks login',
        severity: 'high',
        risk: 0.9,
        evidence: [{ file: 'a.ts', line: 1, quote: 'const imaginary = 2;' }],
      }],
    });

    const result = await service.generatePlan('Ticket body', { action: 'fix', repoDir });

    expect(result.plan.risks?.[0]).toMatchObject({ evidenceDemotion: 'low', unverified: true });
    expect(result.plan.risks?.[0].evidence).toBeUndefined();
    expect(result.plan.estimatedComplexity).toBe(estimatePlanComplexity(result.plan));
    const lines = appendSpy.mock.calls.map(call => String(call[1]));
    expect(lines).toContain('plan-stage.risk_evidence_dropped count=1');
    expect(lines).toContain('plan-stage.risk_evidence_demoted count=1');
    expect(appendSpy.mock.calls.some(call => call[2] === 'plan-stage')).toBe(true);
  });

  it('verifies evidence cited from a context repository and under the anchor repository name', async () => {
    jest.spyOn(require('../../common/logger/log-file-writer'), 'appendToLogFile').mockImplementation(() => undefined);
    const root = createManagedTempDir('plan-risk-repos');
    const repoDir = path.join(root, 'anchor');
    const contextDir = path.join(root, 'context');
    fs.mkdirSync(repoDir);
    fs.mkdirSync(contextDir);
    fs.writeFileSync(path.join(repoDir, 'a.ts'), 'const anchor = 1;\n');
    fs.writeFileSync(path.join(contextDir, 'b.ts'), 'const context = 2;\n');
    const { service, aiService } = await buildService();
    (aiService.generatePlan as jest.Mock).mockResolvedValueOnce({
      ...mockPlan,
      risks: [{
        description: 'Shared contract drifts',
        severity: 'medium',
        evidence: [
          { file: 'anchor/a.ts', line: 1, quote: 'const anchor = 1;' },
          { file: 'context/b.ts', line: 1, quote: 'const context = 2;' },
        ],
      }],
    });

    const result = await service.generatePlan('Ticket body', { action: 'fix', repoDir, contextRepoDirs: [contextDir] });

    expect(result.plan.risks?.[0].evidence).toHaveLength(2);
    expect(result.plan.risks?.[0].evidenceDemotion).toBeUndefined();
  });

  it('returns planCorrelation from createPlanArtifact', async () => {
    const { service } = await buildService();
    const tempDir = createManagedTempDir('plan-correlation-artifact');
    const ticketPath = path.join(tempDir, 'PROJ-CORR.md');
    fs.writeFileSync(ticketPath, '# PROJ-CORR: Correlate');

    const artifact = await service.createPlanArtifact(
      { ticketKey: 'PROJ-CORR', content: '# PROJ-CORR: Correlate', path: ticketPath },
      { action: 'fix' }
    );

    expect(artifact.planCorrelation).toBe(mockDiscovery.planCorrelation);
  });

  it('writes a review resolution plan beside the review artifact and replaces it on re-run', async () => {
    const { service } = await buildService();
    const tempDir = createManagedTempDir('plan-review-resolution');
    const reviewPath = path.join(tempDir, 'PROJ-123-review.md');
    const originalPlanPath = path.join(tempDir, `2026-04-15-${hashPlanArtifactSources(['PROJ-123'])}-fix-plan.json`);
    fs.writeFileSync(reviewPath, '# review');
    fs.writeFileSync(originalPlanPath, JSON.stringify(mockPlan));
    const ticket = { ticketKey: 'PROJ-123-review', content: '# review', path: reviewPath };
    jest.useFakeTimers().setSystemTime(new Date('2026-04-16T00:00:00.000Z'));
    const expectedPath = path.join(tempDir, `2026-04-16-${hashPlanArtifactSources(['PROJ-123-review'])}-fix-plan.json`);

    const first = await service.createPlanArtifact(ticket, { action: 'fix', skipExisting: false });
    const firstSourceName = readPlanArtifactManifest(buildPlanArtifactManifestPath(first.path))?.sourceName;
    jest.setSystemTime(new Date('2026-04-17T00:00:00.000Z'));
    const second = await service.createPlanArtifact(ticket, { action: 'fix', skipExisting: false });
    jest.useRealTimers();

    expect(first.path).toBe(expectedPath);
    expect(firstSourceName).toBe('PROJ-123-review');
    expect(fs.existsSync(originalPlanPath)).toBe(true);
    expect(resolvePlanArtifactReference('PROJ-123-review', { artifactDir: tempDir, action: 'fix' }).artifactPath)
      .toBe(second.path);
    const resolutionPlans = fs.readdirSync(tempDir).filter(n => n.endsWith('-fix-plan.json') && n.includes(hashPlanArtifactSources(['PROJ-123-review'])));
    expect(resolutionPlans).toEqual([path.basename(second.path)]);
  });

  it('passes conventions through to stage agent service when agent mode enabled', async () => {
    const { service, stageAgentService } = await buildService(true);
    const mockConventions = {
      language: 'typescript',
      linter: null,
      typescript: null,
      go: null,
      python: null,
      terraform: null,
      folderStructure: [],
      namingPattern: 'kebab-case',
      nestjsDetected: false,
      importStyle: 'commonjs',
      keyDependencies: [],
      errorHandlingPaths: [],
      gitHooks: [],
    };

    await service.generatePlan('Ticket body', {
      action: 'fix',
      conventions: mockConventions as any,
    });

    expect(stageAgentService.generatePlan).toHaveBeenCalledWith(
      expect.objectContaining({
        conventions: mockConventions,
      })
    );
  });

  it('passes prior plans through to stage agent service when agent mode enabled', async () => {
    const { service, stageAgentService } = await buildService(true);
    const mockPriorPlans = { plans: [], repoName: 'test-repo' };

    await service.generatePlan('Ticket body', {
      action: 'fix',
      priorPlans: mockPriorPlans as any,
      planCorrelation: { matches: [], repoName: 'test-repo' },
    });

    expect(stageAgentService.generatePlan).toHaveBeenCalledWith(
      expect.objectContaining({
        priorPlans: mockPriorPlans,
      })
    );
  });

  it('forwards uiDesignScreenshots to stage agent service when agent mode is enabled', async () => {
    const { service, stageAgentService } = await buildService(true);

    await service.generatePlan('Ticket body', {
      action: 'fix',
      ticketKey: 'PROJ-322',
      affectedRepositories: ['repo-a'],
      uiDesignScreenshots: ['/abs/design.png'],
    });

    expect(stageAgentService.generatePlan).toHaveBeenCalledWith(
      expect.objectContaining({ uiDesignScreenshots: ['/abs/design.png'] })
    );
  });

  it('buildAgentPlanParams forwards uiDesignScreenshots from the plan options', async () => {
    const { service } = await buildService(true);
    const { buildAgentPlanParams } = service as unknown as {
      buildAgentPlanParams: (ctx: unknown, feedback?: string[]) => Record<string, unknown>;
    };
    const ctx = {
      ticketContent: 'Ticket body',
      options: { action: 'fix', uiDesignScreenshots: ['/abs/design.png', '/abs/nav.png'] },
      testInfra: { ecosystems: [] },
      skillIds: [],
      loadedSkillIds: [],
      skillRules: [],
    };

    const params = buildAgentPlanParams.call(service, ctx);

    expect(params.uiDesignScreenshots).toEqual(['/abs/design.png', '/abs/nav.png']);
    expect(buildAgentPlanParams.call(service, { ...ctx, options: { action: 'fix' } }).uiDesignScreenshots)
      .toBeUndefined();
  });

  it('forwards onProgress to stage agent service when agent mode is enabled', async () => {
    const { service, stageAgentService } = await buildService(true);
    const onProgress = jest.fn();

    await service.generatePlan('Ticket body', {
      action: 'fix',
      ticketKey: 'PROJ-321',
      affectedRepositories: ['repo-a'],
      onProgress,
    });

    expect(stageAgentService.generatePlan).toHaveBeenCalledWith(expect.objectContaining({ onProgress }));
  });

  it('does not forward onProgress when not provided', async () => {
    const { service, stageAgentService } = await buildService(true);

    await service.generatePlan('Ticket body', {
      action: 'fix',
      ticketKey: 'PROJ-321',
      affectedRepositories: ['repo-a'],
    });

    expect(stageAgentService.generatePlan).toHaveBeenCalledWith(expect.objectContaining({ onProgress: undefined }));
  });

  it('records the discarded agent error before falling back', async () => {
    const logFileWriter = require('../../common/logger/log-file-writer');
    const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);

    const { service, aiService, stageAgentService } = await buildService(true);
    const stallError = new AiProviderError(
      'Claude CLI finished without returning a result after 2 pass(es) — workload not decreasing. Diagnostics:\nno result message',
      { passes: 2, sessionId: 'sess_stall_plan' },
      true,
      'stall'
    );
    (stageAgentService.generatePlan as jest.Mock).mockRejectedValueOnce(stallError);
    (aiService.generatePlan as jest.Mock).mockResolvedValueOnce(mockPlan);

    await service.generatePlan('Ticket body', {
      action: 'fix',
      ticketKey: 'PROJ-401',
      affectedRepositories: ['repo-a'],
    });

    const line = appendSpy.mock.calls.map(call => String(call[1])).find(l => l.startsWith('plan.fallback'));
    expect(line).toContain('reason=no result');
    expect(line).toContain('category=stall');
    expect(line).toContain('session=sess_stall_plan');
    expect(line).toContain('billing=api-key');
    expect(line).toContain('workload not decreasing');
    expect(line).not.toContain('\n');

    appendSpy.mockRestore();
  });

  it('falls back to standard completion when agent plan repair fails', async () => {
    const { service, aiService, stageAgentService } = await buildService(true);
    const proseError = new AiProviderError(
      'Failed to parse resolution plan from agent response',
      {
        response: 'Here is my analysis of the codebase. The auth module needs updating...',
        sessionId: 'test-session-456',
      },
      true,
      'parse'
    );
    const callOrder: string[] = [];
    (stageAgentService.generatePlan as jest.Mock).mockRejectedValueOnce(proseError);
    (aiService.validatePlanJson as jest.Mock).mockImplementationOnce(async () => {
      callOrder.push('validate');
      throw new AiProviderError('Plan JSON could not be corrected', { response: proseError.details.response }, true, 'parse');
    });
    (aiService.generatePlan as jest.Mock).mockImplementationOnce(async () => {
      callOrder.push('fallback');
      return mockPlan;
    });

    const result = await service.generatePlan('Ticket body', {
      action: 'fix',
      ticketKey: 'PROJ-400',
      affectedRepositories: ['repo-a'],
    });

    expect(result).toEqual({
      plan: mockPlan, sessionId: 'test-session-456', planCorrelation: mockDiscovery.planCorrelation,
    });
    expect(callOrder).toEqual(['validate', 'fallback']);
    expect(aiService.validatePlanJson).toHaveBeenCalledWith(proseError.details.response);
    expect(aiService.generatePlan).toHaveBeenCalledWith(
      'fix',
      'Ticket body',
      expect.objectContaining({
        agentAnalysis: 'Here is my analysis of the codebase. The auth module needs updating...',
      })
    );
  });

  it('uses completion fallback when a zero-dispatch plan cannot be repaired', async () => {
    const { service, aiService, stageAgentService } = await buildService(true);
    const response = '{"action":"fix"}';
    const error = new AiProviderError('Failed to parse resolution plan from agent response', {
      response, sessionId: 'repair-session', subAgentDispatches: 0,
    }, true, 'parse');
    const mockGenerateAgentPlan = stageAgentService.generatePlan as jest.Mock;
    const mockValidatePlanJson = aiService.validatePlanJson as jest.Mock;
    const mockGenerateFallback = aiService.generatePlan as jest.Mock;
    mockGenerateAgentPlan.mockRejectedValueOnce(error);
    mockValidatePlanJson.mockRejectedValueOnce(new Error('Repair failed'));

    const result = await service.generatePlan('Ticket body', { action: 'fix' });

    expect(mockGenerateAgentPlan).toHaveBeenCalledTimes(1);
    expect(mockGenerateAgentPlan.mock.calls[0][0]).toEqual(expect.objectContaining({ issueContent: 'Ticket body' }));
    expect(mockValidatePlanJson).toHaveBeenCalledTimes(1);
    expect(mockValidatePlanJson.mock.calls[0]).toEqual([response]);
    expect(mockGenerateFallback).toHaveBeenCalledTimes(1);
    expect(mockGenerateFallback.mock.calls[0]).toEqual([
      'fix', 'Ticket body', expect.objectContaining({ agentAnalysis: response }),
    ]);
    expect(result).toMatchObject({ plan: mockPlan, sessionId: 'repair-session' });
    expect(result.subAgentDispatches).toBeUndefined();
    expect(result.plan.risks ?? []).not.toContainEqual(
      expect.objectContaining({ description: expect.stringContaining('risk-evidence-delegation-required') })
    );
  });

  it.each([0, 1, undefined])('preserves dispatch count %s when repairing a plan', async count => {
    const { service, aiService, stageAgentService } = await buildService(true);
    const response = '{"action":"fix"}';
    const error = new AiProviderError('Failed to parse resolution plan from agent response', {
      response, sessionId: 'repair-session', subAgentDispatches: count,
    }, true, 'parse');
    const mockGeneratePlan = stageAgentService.generatePlan as jest.Mock;
    const mockValidatePlanJson = aiService.validatePlanJson as jest.Mock;
    mockGeneratePlan.mockRejectedValueOnce(error).mockResolvedValueOnce({ plan: mockPlan, subAgentDispatches: 1 });

    const result = await service.generatePlan('Ticket body', { action: 'fix' });

    expect(mockGeneratePlan).toHaveBeenCalledTimes(count === 0 ? 2 : 1);
    expect(mockGeneratePlan.mock.calls[0][0]).toEqual(expect.objectContaining({ issueContent: 'Ticket body' }));
    expect(mockValidatePlanJson).toHaveBeenCalledTimes(1);
    expect(mockValidatePlanJson.mock.calls[0]).toEqual([response]);
    if (count === 0) {
      expect(mockGeneratePlan.mock.calls[1][0].planQualityFeedback).toEqual(
        expect.arrayContaining([expect.stringContaining('[risk-evidence-delegation-required]')])
      );
      expect(result.subAgentDispatches).toBe(1);
    } else {
      expect(result.subAgentDispatches).toBe(count);
    }
  });

  it('persists the delegation violation when both repaired attempts lack dispatches', async () => {
    const { service, aiService, stageAgentService } = await buildService(true);
    const response = '{"action":"fix"}';
    const error = new AiProviderError('Failed to parse resolution plan from agent response', {
      response, subAgentDispatches: 0,
    }, true, 'parse');
    const mockGeneratePlan = stageAgentService.generatePlan as jest.Mock;
    const mockValidatePlanJson = aiService.validatePlanJson as jest.Mock;
    mockGeneratePlan.mockRejectedValue(error);

    const result = await service.generatePlan('Ticket body', { action: 'fix' });

    expect(mockGeneratePlan).toHaveBeenCalledTimes(2);
    expect(mockGeneratePlan.mock.calls[1][0].planQualityFeedback).toEqual(
      expect.arrayContaining([expect.stringContaining('[risk-evidence-delegation-required]')])
    );
    expect(mockValidatePlanJson).toHaveBeenCalledTimes(2);
    expect(mockValidatePlanJson.mock.calls).toEqual([[response], [response]]);
    expect(result.plan.risks).toEqual(expect.arrayContaining([expect.objectContaining({
      description: expect.stringContaining('[plan-quality] [risk-evidence-delegation-required]'),
    })]));
  });

  it('returns repaired plan and preserves sessionId when validation succeeds', async () => {
    const { service, aiService, stageAgentService } = await buildService(true);
    const proseError = new AiProviderError(
      'Failed to parse resolution plan from agent response',
      {
        response: JSON.stringify({
          action: 'fix',
          summary: 'Agent draft',
          steps: [{ description: 'Inspect auth flow' }],
          estimatedComplexity: 'low',
        }),
        sessionId: 'test-session-123',
      },
      true,
      'parse'
    );
    (stageAgentService.generatePlan as jest.Mock).mockRejectedValueOnce(proseError);
    (aiService.validatePlanJson as jest.Mock).mockResolvedValueOnce({
      ...mockPlan,
      summary: 'Recovered plan',
    });

    const result = await service.generatePlan('Ticket body', {
      action: 'fix',
      ticketKey: 'PROJ-400',
      affectedRepositories: ['repo-a'],
    });

    expect(result).toEqual({
      plan: {
        ...mockPlan,
        summary: 'Recovered plan',
      },
      sessionId: 'test-session-123',
      planCorrelation: mockDiscovery.planCorrelation,
    });
    expect(aiService.generatePlan).not.toHaveBeenCalled();
  });

  it('re-throws rate-limit stalls without falling back to the API-key completion', async () => {
    const { service, aiService, stageAgentService } = await buildService(true);
    const rateLimitStall = new AiProviderError(
      'Claude CLI hit a rate or usage limit and produced no result after 2 pass(es). Diagnostics:\nRate limited (status: rejected)',
      { passes: 2, diagnostics: ['Rate limited (status: rejected)'] },
      true,
      'rate-limit'
    );
    (stageAgentService.generatePlan as jest.Mock).mockRejectedValueOnce(rateLimitStall);

    await expect(service.generatePlan('Ticket body', { action: 'fix', ticketKey: 'PROJ-403' })).rejects.toMatchObject({
      category: 'rate-limit',
    });

    expect(aiService.generatePlan).not.toHaveBeenCalled();
    expect(aiService.validatePlanJson).not.toHaveBeenCalled();
  });

  it('re-throws non-parsing AiProviderErrors without falling back', async () => {
    const { service, aiService, stageAgentService } = await buildService(true);
    const rateLimitError = new AiProviderError('Rate limit exceeded', { status: 429 });
    (stageAgentService.generatePlan as jest.Mock).mockRejectedValueOnce(rateLimitError);

    await expect(service.generatePlan('Ticket body', { action: 'fix', ticketKey: 'PROJ-401' })).rejects.toThrow(
      'Rate limit exceeded'
    );

    expect(aiService.generatePlan).not.toHaveBeenCalled();
  });

  it('falls back to structured completion when agent prose response is empty', async () => {
    const { service, aiService, stageAgentService } = await buildService(true);
    const emptyProseError = new AiProviderError(
      'Failed to parse resolution plan from agent response',
      {
        response: '',
      },
      true,
      'parse'
    );
    (stageAgentService.generatePlan as jest.Mock).mockRejectedValueOnce(emptyProseError);
    (aiService.validatePlanJson as jest.Mock).mockRejectedValueOnce(
      new AiProviderError('Plan JSON could not be corrected', { response: '' }, true, 'parse')
    );

    const result = await service.generatePlan('Ticket body', { action: 'fix', ticketKey: 'PROJ-402' });

    expect(aiService.validatePlanJson).toHaveBeenCalledWith('');
    expect(aiService.generatePlan).toHaveBeenCalled();
    expect(result).toMatchObject({ plan: { action: 'fix', summary: expect.any(String) } });
  });

  it('falls through to generatePlan fallback when validatePlanJson rejects with a non-parse error during agent path', async () => {
    const { service, aiService, stageAgentService } = await buildService(true);
    const proseError = new AiProviderError(
      'Failed to parse resolution plan from agent response',
      {
        response: 'Here is my analysis of the codebase. The auth module needs updating...',
      },
      true,
      'parse'
    );
    (stageAgentService.generatePlan as jest.Mock).mockRejectedValueOnce(proseError);
    (aiService.validatePlanJson as jest.Mock).mockRejectedValueOnce(
      new AiProviderError('Rate limit exceeded', { status: 429 }, true, 'api')
    );

    const result = await service.generatePlan('Ticket body', {
      action: 'fix',
      ticketKey: 'PROJ-403',
      affectedRepositories: ['repo-a'],
    });

    expect(aiService.generatePlan).toHaveBeenCalled();
    expect(result).toMatchObject({ plan: { action: 'fix', summary: expect.any(String) } });
  });

  it('falls through to executeFallbackCompletion when validatePlanJson rejects with a non-parse error', async () => {
    const { service, aiService, stageAgentService } = await buildService(true);
    const proseError = new AiProviderError(
      'Failed to parse resolution plan from agent response',
      { response: 'Here is my analysis of the codebase...' },
      true,
      'parse'
    );
    (stageAgentService.generatePlan as jest.Mock).mockRejectedValueOnce(proseError);
    (aiService.validatePlanJson as jest.Mock).mockRejectedValueOnce(
      new AiProviderError('Rate limit exceeded', { status: 429 }, true, 'api')
    );

    const result = await service.generatePlan('Ticket body', { action: 'fix', ticketKey: 'PROJ-404' });

    expect(aiService.generatePlan).toHaveBeenCalled();
    expect(result).toMatchObject({ plan: { action: 'fix', summary: expect.any(String) } });
  });

  it('throws when fallback result is structurally invalid', async () => {
    const { service, aiService, stageAgentService } = await buildService(true);
    const proseError = new AiProviderError('Failed to parse resolution plan from agent response', {
      response: 'Some analysis prose...',
    });
    (stageAgentService.generatePlan as jest.Mock).mockRejectedValueOnce(proseError);
    (aiService.generatePlan as jest.Mock).mockResolvedValueOnce({ summary: 'incomplete' });

    await expect(service.generatePlan('Ticket body', { action: 'fix', ticketKey: 'PROJ-403' })).rejects.toThrow(
      'Fallback completion did not produce a valid resolution plan'
    );
  });

  it.each(['low', 'medium', 'high'])('retries %s risks without delegation', async severity => {
    const { service, stageAgentService } = await buildService(true);
    const plan = { ...mockPlan, risks: [{ description: 'A risk', severity }] };
    const mockGeneratePlan = stageAgentService.generatePlan as jest.Mock;
    mockGeneratePlan.mockResolvedValueOnce({ plan, subAgentDispatches: 0 })
      .mockResolvedValueOnce({ plan, subAgentDispatches: 1 });

    const result = await service.generatePlan('Ticket body', { action: 'fix' });

    expect(mockGeneratePlan).toHaveBeenCalledTimes(2);
    expect(mockGeneratePlan.mock.calls[1][0].planQualityFeedback).toEqual(
      expect.arrayContaining([expect.stringContaining('[risk-evidence-delegation-required]')])
    );
    expect(result).toMatchObject({ subAgentDispatches: 1 });
  });

  it('persists a delegation violation after the retry', async () => {
    const { service, stageAgentService } = await buildService(true);
    const mockGeneratePlan = stageAgentService.generatePlan as jest.Mock;
    mockGeneratePlan.mockResolvedValue({ plan: mockPlan, subAgentDispatches: 0 });

    const result = await service.generatePlan('Ticket body', { action: 'fix' });

    expect(mockGeneratePlan).toHaveBeenCalledTimes(2);
    const feedback = mockGeneratePlan.mock.calls[1][0].planQualityFeedback as string[];
    expect(feedback.filter(item => item.includes('risk-evidence-delegation-required'))).toHaveLength(1);
    expect(result.plan.risks).toEqual(expect.arrayContaining([
      expect.objectContaining({
        description: expect.stringContaining('[plan-quality] [risk-evidence-delegation-required]'),
      }),
    ]));
  });

  it('logs the required and seen dispatch counts when the plan meets the requirement', async () => {
    const { service, stageAgentService } = await buildService(true);
    const risks = [{ description: 'First', severity: 'high' }, { description: 'Second', severity: 'low' }];
    const mockGeneratePlan = stageAgentService.generatePlan as jest.Mock;
    mockGeneratePlan.mockResolvedValue({ plan: { ...mockPlan, risks }, subAgentDispatches: 2 });
    const logFileWriter = require('../../common/logger/log-file-writer');
    const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);

    await service.generatePlan('Ticket body', { action: 'fix' });

    const countLines = appendSpy.mock.calls.filter(([, message]) => String(message).includes('plan.delegation.count'));
    expect(countLines).toStrictEqual([['INFO', 'plan.delegation.count required=2 seen=2', 'plan-stage']]);
  });

  it('retries once when the dispatch count is short but not zero, then persists', async () => {
    const { service, stageAgentService } = await buildService(true);
    const risks = [
      { description: 'First', severity: 'high' }, { description: 'Second', severity: 'high' },
    ];
    const mockGeneratePlan = stageAgentService.generatePlan as jest.Mock;
    mockGeneratePlan.mockResolvedValue({ plan: { ...mockPlan, risks }, subAgentDispatches: 1 });

    const result = await service.generatePlan('Ticket body', { action: 'fix' });

    expect(mockGeneratePlan).toHaveBeenCalledTimes(2);
    const feedback = mockGeneratePlan.mock.calls[1][0].planQualityFeedback as string[];
    expect(feedback.some(item => item.includes('risk-evidence-delegation-required'))).toBe(true);
    expect(result.plan.risks).toEqual(expect.arrayContaining([
      expect.objectContaining({ description: expect.stringContaining('expected 2, saw 1') }),
    ]));
  });

  it.each([
    { count: 1, risks: mockPlan.risks },
    { count: undefined, risks: mockPlan.risks },
    { count: 0, risks: [] },
  ])('accepts a plan with count $count and risks $risks', async ({ count, risks }) => {
    const { service, stageAgentService } = await buildService(true);
    const mockGeneratePlan = stageAgentService.generatePlan as jest.Mock;
    mockGeneratePlan.mockResolvedValue({ plan: { ...mockPlan, risks }, subAgentDispatches: count });

    const result = await service.generatePlan('Ticket body', { action: 'fix' });

    expect(mockGeneratePlan).toHaveBeenCalledTimes(1);
    expect(mockGeneratePlan.mock.calls[0][0]).toEqual(expect.objectContaining({ issueContent: 'Ticket body' }));
    expect(result).toMatchObject({ subAgentDispatches: count });
  });

  it('retries once with plan-quality feedback when the first standard plan is semantically invalid', async () => {
    const { service, aiService } = await buildService();
    (aiService.generatePlan as jest.Mock)
      .mockResolvedValueOnce({
        ...mockPlan,
        steps: [{ description: 'Rename AuthService in repo-a/src/auth.ts.' }],
        affectedRepositories: ['repo-a'],
      })
      .mockResolvedValueOnce({
        ...mockPlan,
        steps: [{ description: 'Rename AuthService to AuthSessionService in repo-a/src/auth.ts.' }],
        affectedRepositories: ['repo-a'],
      });

    const result = await service.generatePlan('Ticket body', {
      action: 'fix',
      ticketKey: 'PROJ-404',
      affectedRepositories: ['repo-a'],
    });

    expect(result.plan.steps).toEqual([{ description: 'Rename AuthService to AuthSessionService in repo-a/src/auth.ts.' }]);
    expect(aiService.generatePlan).toHaveBeenNthCalledWith(
      2,
      'fix',
      'Ticket body',
      expect.objectContaining({
        planQualityFeedback: expect.arrayContaining([expect.stringContaining('[rename-target-required]')]),
      })
    );
  });

  it('retries once with the size feedback when a generated plan writes 16 paths without phases', async () => {
    const { service, aiService } = await buildService();
    const writes = (count: number) => Array.from({ length: count }, (_, index) => ({
      filePath: `src/w${index}.ts`, status: 'to-create' as const,
    }));
    const mockGeneratePlan = aiService.generatePlan as jest.Mock;
    mockGeneratePlan
      .mockResolvedValueOnce({ ...mockPlan, affectedFiles: writes(16) })
      .mockResolvedValueOnce({ ...mockPlan, affectedFiles: writes(15) });

    await service.generatePlan('Ticket body', { action: 'fix' });

    expect(mockGeneratePlan).toHaveBeenCalledTimes(2);
    expect(mockGeneratePlan.mock.calls[1][2].planQualityFeedback).toEqual(expect.arrayContaining([
      expect.stringMatching(/\[plan-size-cap\].*16/),
    ]));
  });

  it('rejects a 46-path plan that survives one repair', async () => {
    const { service, aiService } = await buildService();
    const mockGeneratePlan = aiService.generatePlan as jest.Mock;
    mockGeneratePlan.mockResolvedValue({
      ...mockPlan,
      affectedFiles: Array.from({ length: 46 }, (_, index) => ({ filePath: `src/w${index}.ts`, status: 'to-create' })),
    });

    await expect(service.generatePlan('Ticket body', { action: 'fix' })).rejects.toThrow('plan-size-ceiling');

    expect(mockGeneratePlan).toHaveBeenCalledTimes(2);
  });

  it('rejects an impossible early-exit check that survives one repair', async () => {
    const { service, aiService } = await buildService();
    const mockGeneratePlan = aiService.generatePlan as jest.Mock;
    mockGeneratePlan.mockResolvedValue({
      ...mockPlan,
      verification: { targeted: [{
        id: 'workspace-baseline', run: 'yarn test', policy: 'enforced', earlyExitPattern: '(?!)',
      }] },
    });

    await expect(service.generatePlan('Ticket body', { action: 'fix' })).rejects.toThrow('earlyExitPattern');

    expect(mockGeneratePlan).toHaveBeenCalledTimes(2);
    expect(mockGeneratePlan.mock.calls[1][2].planQualityFeedback).toEqual(
      expect.arrayContaining([expect.stringContaining('impossible-early-exit')]),
    );
  });

  it('rejects a search outside editable scope after one repair', async () => {
    const { service, aiService } = await buildService();
    const mockGit = jest.spyOn(require('node:child_process'), 'execFileSync').mockReturnValue('docs/outside.md\0');
    const mockGeneratePlan = aiService.generatePlan as jest.Mock;
    mockGeneratePlan.mockResolvedValue({
      ...mockPlan, affectedFiles: ['src/auth/callback.ts'],
      verification: { targeted: [{
        id: 'stale-search', run: "bash -c '! git grep -i -q -F oldterm'", policy: 'enforced',
      }] },
    });

    await expect(service.generatePlan('Ticket body', { action: 'fix', repoDir: '/repo' }))
      .rejects.toThrow('docs/outside.md');

    expect(mockGeneratePlan).toHaveBeenCalledTimes(2);
    expect(mockGit).toHaveBeenCalled();
    expect(mockGit.mock.calls[0][0]).toBe('git');
    expect(mockGeneratePlan.mock.calls[1][2].planQualityFeedback).toEqual(
      expect.arrayContaining([expect.stringContaining('search-scope')]),
    );
  });

  it.each([
    ['a supplied session', 'supplied-session'],
    ['no supplied session', undefined],
  ])('retries a plan-quality violation in the first attempt session given %s', async (_label, suppliedSessionId) => {
    jest.spyOn(console, 'log').mockImplementation();
    const { service, stageAgentService } = await buildService(true);
    (stageAgentService.generatePlan as jest.Mock)
      .mockResolvedValueOnce({
        plan: { ...mockPlan, steps: [{ description: 'Rename AuthService in repo-a/src/auth.ts.' }], affectedRepositories: ['repo-a'] },
        sessionId: 'first-attempt-session',
      })
      .mockResolvedValueOnce({ plan: mockPlan, sessionId: 'retry-session' });

    await service.generatePlan('Ticket body', {
      action: 'fix', ticketKey: 'PROJ-404', affectedRepositories: ['repo-a'], resumeProviderSessionId: suppliedSessionId,
    });

    const { calls } = (stageAgentService.generatePlan as jest.Mock).mock;
    expect(calls).toHaveLength(2);
    expect(calls[0][0].resumeProviderSessionId).toBe(suppliedSessionId);
    expect(calls[1][0]).toMatchObject({ resumeProviderSessionId: 'first-attempt-session' });
    expect(calls[1][0].planQualityFeedback).toEqual(expect.arrayContaining([expect.stringContaining('[rename-target-required]')]));
    expect(calls[1][0].planQualityFeedback).toEqual(
      expect.arrayContaining([expect.stringContaining('[risk-evidence-delegation-required]')])
    );
  });

  it('prints the blocking violations before retrying plan generation with feedback', async () => {
    const consoleSpy = jest.spyOn(console, 'log').mockImplementation();
    const { service, aiService } = await buildService();
    (aiService.generatePlan as jest.Mock)
      .mockResolvedValueOnce({
        ...mockPlan,
        steps: [{ description: 'Rename AuthService in repo-a/src/auth.ts.' }],
        affectedRepositories: ['repo-a'],
      })
      .mockResolvedValueOnce({
        ...mockPlan,
        steps: [{ description: 'Rename AuthService to AuthSessionService in repo-a/src/auth.ts.' }],
        affectedRepositories: ['repo-a'],
      });

    await service.generatePlan('Ticket body', {
      action: 'fix',
      ticketKey: 'PROJ-404',
      affectedRepositories: ['repo-a'],
    });

    const logCalls = consoleSpy.mock.calls.map(call => String(call[0]));
    expect(logCalls.some(line => line.includes('Plan quality violations (retrying with feedback)'))).toBe(true);
    expect(logCalls.some(line => line.includes('rename-target-required'))).toBe(true);
    consoleSpy.mockRestore();
  });

  it('logs how many violations the first attempt had as a baseline', async () => {
    jest.spyOn(console, 'log').mockImplementation();
    const logFileWriter = require('../../common/logger/log-file-writer');
    const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
    const { service, aiService } = await buildService();
    (aiService.generatePlan as jest.Mock)
      .mockResolvedValueOnce({
        ...mockPlan,
        steps: [{ description: 'Rename AuthService in src/auth.ts' }],
        affectedRepositories: ['repo-a'],
      })
      .mockResolvedValueOnce({
        ...mockPlan,
        steps: [{ description: 'Rename `AuthService` to `AuthSessionService` in src/auth.ts' }],
        affectedRepositories: ['repo-a'],
      });

    await service.generatePlan('Ticket body', { action: 'fix', ticketKey: 'PROJ-404', affectedRepositories: ['repo-a'] });

    const lines = appendSpy.mock.calls
      .map(call => String(call[1]))
      .filter(line => line.includes('plan-stage.quality_first_attempt'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('plan-stage.quality_first_attempt count=1');
    expect(lines[0]).toContain('rules=rename-target-required');
  });

  it('includes detected yarn runner forms in verification retry feedback', async () => {
    const { service, aiService } = await buildService();
    (aiService.generatePlan as jest.Mock)
      .mockResolvedValueOnce({
        ...mockPlan,
        affectedRepositories: ['repo-a'],
        verification: { targeted: [{ id: 'invalid', run: 'yarn unknown', policy: 'enforced' }] },
      })
      .mockResolvedValueOnce({ ...mockPlan, affectedRepositories: ['repo-a'] });

    await service.generatePlan('Ticket body', { action: 'fix', repoDir: '/tmp/yarn-repo' });

    expect(aiService.generatePlan).toHaveBeenNthCalledWith(
      2,
      'fix',
      'Ticket body',
      expect.objectContaining({
        planQualityFeedback: expect.arrayContaining([expect.stringContaining('yarn test ...')]),
      })
    );
  });

  it('logs and surfaces violations in the risk section when the retried plan is still semantically invalid', async () => {
    const { service, aiService } = await buildService();
    (aiService.generatePlan as jest.Mock)
      .mockResolvedValueOnce({
        ...mockPlan,
        estimatedComplexity: 'low',
        risks: [],
        steps: [{ description: 'Rename AuthService in repo-a/src/auth.ts.' }],
        affectedRepositories: ['repo-a'],
      })
      .mockResolvedValueOnce({
        ...mockPlan,
        estimatedComplexity: 'low',
        risks: [],
        steps: [{ description: 'Rename AuthService in repo-a/src/auth.ts.' }],
        affectedRepositories: ['repo-a'],
      });

    const consoleSpy = jest.spyOn(console, 'log').mockImplementation();

    const result = await service.generatePlan('Ticket body', {
      action: 'fix',
      ticketKey: 'PROJ-405',
      affectedRepositories: ['repo-a'],
    });

    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('Plan quality violations persisted after retry'));

    expect(result.plan.risks).toBeDefined();
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    expect(result.plan.risks!.some(r => r.description.includes('[plan-quality]'))).toBe(true);
    expect(result.plan.estimatedComplexity).toBe('medium');
  });

  it('records a duplicate-resolver reuse risk without retrying the planner', async () => {
    const { service, aiService } = await buildService();
    const repoDir = '/tmp/wf-duplicate-resolver-repo';
    const mockClusterLookup = jest.mocked(findConfigReadClusters);
    mockClusterLookup.mockResolvedValue([{ file: 'src/integrations/ai/ai.service.ts', line: 977, count: 2 }]);
    (aiService.generatePlan as jest.Mock).mockResolvedValue({
      ...mockPlan,
      risks: [],
      steps: [{ description: 'Read `stages.implement.provider` and `ai.stages.plan.provider` in a new helper.' }],
    });
    jest.spyOn(console, 'log').mockImplementation();

    const result = await service.generatePlan('Ticket body', { action: 'fix', ticketKey: 'PROJ-406', repoDir });

    expect(aiService.generatePlan).toHaveBeenCalledTimes(1);
    expect(mockClusterLookup).toHaveBeenCalledTimes(1);
    expect(mockClusterLookup.mock.calls[0]).toEqual([repoDir, ['provider']]);
    expect(result.plan.risks?.some(risk =>
      /reuse .* in src\/integrations\/ai\/ai\.service\.ts:977, or state why it cannot be reused/.test(risk.description)
    )).toBe(true);
  });

  it('applyQualityViolationsToRisks returns a new plan without mutating the attempt or the violations', async () => {
    const { service } = await buildService();
    jest.spyOn(console, 'log').mockImplementation();
    const attempt = {
      plan: { ...mockPlan, estimatedComplexity: 'low', risks: [{ description: 'Prior risk', severity: 'medium' }] },
      sessionId: 'session-1',
      modelUsed: 'model-1',
    };
    const violations = ['[rename-target-required] Step 1 must name the target.'];

    const result = (service as any).applyQualityViolationsToRisks(attempt, violations);

    expect(attempt.plan.risks).toEqual([{ description: 'Prior risk', severity: 'medium' }]);
    expect(attempt.plan.estimatedComplexity).toBe('low');
    expect(violations).toEqual(['[rename-target-required] Step 1 must name the target.']);
    expect(result.plan.risks).toEqual([
      { description: 'Prior risk', severity: 'medium' },
      { description: '[plan-quality] [rename-target-required] Step 1 must name the target.', severity: 'medium' },
    ]);
    expect(result.sessionId).toBe('session-1');
  });

  it('accepts repo-local verification commands without triggering a corrective retry', async () => {
    const { service, aiService } = await buildService();
    (aiService.generatePlan as jest.Mock).mockResolvedValueOnce({
      ...mockPlan,
      affectedRepositories: ['repo-a'],
      verification: {
        targeted: [
          {
            id: 'repo-local-command',
            run: 'cd repo-a && yarn test:manual -- test-issue-plan-validation',
            policy: 'enforced',
          },
        ],
      },
    });

    const result = await service.generatePlan('Ticket body', {
      action: 'fix',
      ticketKey: 'PROJ-406',
      affectedRepositories: ['repo-a'],
    });

    expect(result.plan.verification?.targeted?.[0]?.run).toBe(
      'cd repo-a && yarn test:manual -- test-issue-plan-validation'
    );
    expect(aiService.generatePlan).toHaveBeenCalledTimes(1);
  });

  it('persists a JSON plan artifact and returns cache metadata', async () => {
    const { service } = await buildService();
    const tempDir = createManagedTempDir('plan');
    const ticketPath = path.join(tempDir, 'PROJ-123.md');
    const planPath = path.join(tempDir, `2026-04-16-${hashPlanArtifactSources(['PROJ-123'])}-fix-plan.json`);
    fs.writeFileSync(ticketPath, '# PROJ-123: Fix auth redirect');
    jest.useFakeTimers().setSystemTime(new Date('2026-04-16T00:00:00.000Z'));

    const artifact = await service.createPlanArtifact(
      {
        ticketKey: 'PROJ-123',
        content: '# PROJ-123: Fix auth redirect',
        path: ticketPath,
      },
      {
        action: 'fix',
        affectedRepositories: ['repo-a'],
      }
    );
    jest.useRealTimers();

    expect(fs.readFileSync(planPath, 'utf-8')).toBe(JSON.stringify(mockPlan, null, 2));
    expect(fs.existsSync(buildPlanArtifactManifestPath(planPath))).toBe(true);
    expect(artifact).toEqual({
      plan: mockPlan,
      action: 'fix',
      path: planPath,
      fromCache: false,
      planCorrelation: mockDiscovery.planCorrelation,
    });
  });

  it('creates a missing artifact directory before writing the plan', async () => {
    const { service } = await buildService();
    const tempDir = createManagedTempDir('plan-missing-dir');
    const missingDir = path.join(tempDir, 'missing');
    const ticketPath = path.join(missingDir, 'PROJ-123.md');
    jest.useFakeTimers().setSystemTime(new Date('2026-04-16T00:00:00.000Z'));

    const artifact = await service.createPlanArtifact(
      {
        ticketKey: 'PROJ-123',
        content: '# PROJ-123: Fix auth redirect',
        path: ticketPath,
      },
      {
        action: 'fix',
        affectedRepositories: ['repo-a'],
      }
    );
    jest.useRealTimers();

    expect(path.dirname(artifact.path)).toBe(missingDir);
    expect(fs.existsSync(artifact.path)).toBe(true);
    expect(fs.existsSync(buildPlanArtifactManifestPath(artifact.path))).toBe(true);
    expect(artifact.plan).toEqual(mockPlan);
  });

  it('does not recreate an existing artifact directory', async () => {
    const { service } = await buildService();
    const tempDir = createManagedTempDir('plan-existing-dir');
    const ticketPath = path.join(tempDir, 'PROJ-456.md');
    fs.writeFileSync(ticketPath, '# PROJ-456: Existing artifact dir');
    jest.useFakeTimers().setSystemTime(new Date('2026-04-16T00:00:00.000Z'));
    const mkdirSpy = jest.spyOn(require('fs'), 'mkdirSync');

    await service.createPlanArtifact(
      {
        ticketKey: 'PROJ-456',
        content: '# PROJ-456: Existing artifact dir',
        path: ticketPath,
      },
      {
        action: 'fix',
        affectedRepositories: ['repo-a'],
      }
    );
    jest.useRealTimers();

    expect(mkdirSpy).not.toHaveBeenCalledWith(tempDir, expect.anything());
  });

  it('writes Figma links from post-parse prompt into manifest when conventions show a design system', async () => {
    const { resolvePostParseFigmaLinks } = jest.requireMock('../../common/utils/extract-figma-links');
    (resolvePostParseFigmaLinks as jest.Mock).mockResolvedValueOnce(['https://figma.com/design/abc123/Card']);
    const { service, aiService } = await buildService();
    const tempDir = createManagedTempDir('plan');
    const ticketPath = path.join(tempDir, 'PROJ-500.md');
    fs.writeFileSync(ticketPath, '# PROJ-500: Style the card');

    await service.createPlanArtifact(
      { ticketKey: 'PROJ-500', content: '# PROJ-500: Style the card', path: ticketPath },
      { action: 'fix', affectedRepositories: ['repo-a'], figma: true }
    );

    expect(aiService.generatePlan).toHaveBeenCalledWith(
      'fix', '# PROJ-500: Style the card',
      expect.objectContaining({ figmaLinks: [] })
    );
    const manifestFiles = fs.readdirSync(tempDir).filter(f => f.endsWith('.sources.json'));
    expect(manifestFiles).toHaveLength(1);
    const manifest = JSON.parse(fs.readFileSync(path.join(tempDir, manifestFiles[0]), 'utf-8'));
    expect(manifest.figmaLinks).toEqual(['https://figma.com/design/abc123/Card']);
    const planFiles = fs.readdirSync(tempDir).filter(f => f.endsWith('-plan.json'));
    expect(planFiles).toHaveLength(1);
    const savedPlan = JSON.parse(fs.readFileSync(path.join(tempDir, planFiles[0]), 'utf-8'));
    expect(savedPlan.figmaLinks).toEqual(['https://figma.com/design/abc123/Card']);
  });

  it('writes uiDesignScreenshots into plan JSON when provided in options', async () => {
    const { service } = await buildService();
    const tempDir = createManagedTempDir('plan-ui-screenshots');
    const ticketPath = path.join(tempDir, 'ABC-1.md');
    fs.writeFileSync(ticketPath, '# ABC-1: Style the header');

    await service.createPlanArtifact(
      { ticketKey: 'ABC-1', content: '# ABC-1: Style the header', path: ticketPath },
      { action: 'fix', uiDesignScreenshots: ['/abs/design.png'] }
    );

    const planFiles = fs.readdirSync(tempDir).filter(f => f.endsWith('-plan.json'));
    expect(planFiles).toHaveLength(1);
    const savedPlan = JSON.parse(fs.readFileSync(path.join(tempDir, planFiles[0]), 'utf-8'));
    expect(savedPlan.uiDesignScreenshots).toEqual(['/abs/design.png']);
  });

  it('forwards uiDesignScreenshots to aiService.generatePlan during createPlanArtifact', async () => {
    const { service, aiService } = await buildService();
    const tempDir = createManagedTempDir('plan-ui-forwarded');
    const ticketPath = path.join(tempDir, 'ABC-3.md');
    fs.writeFileSync(ticketPath, '# ABC-3: Style the nav');

    await service.createPlanArtifact(
      { ticketKey: 'ABC-3', content: '# ABC-3: Style the nav', path: ticketPath },
      { action: 'fix', uiDesignScreenshots: ['/abs/nav.png'] }
    );

    expect(aiService.generatePlan).toHaveBeenCalledWith(
      expect.any(String), expect.any(String),
      expect.objectContaining({ uiDesignScreenshots: ['/abs/nav.png'] })
    );
  });

  it('positions uiDesignScreenshots after figmaLinks in key order', async () => {
    const { resolvePostParseFigmaLinks } = jest.requireMock('../../common/utils/extract-figma-links');
    (resolvePostParseFigmaLinks as jest.Mock).mockResolvedValueOnce(['https://figma.com/x']);
    const { service } = await buildService();
    const tempDir = createManagedTempDir('plan-ui-key-order');
    const ticketPath = path.join(tempDir, 'ABC-2.md');
    fs.writeFileSync(ticketPath, '# ABC-2: Style the footer');

    await service.createPlanArtifact(
      { ticketKey: 'ABC-2', content: '# ABC-2: Style the footer', path: ticketPath },
      { action: 'fix', uiDesignScreenshots: ['/abs/footer.png'], figma: true }
    );

    const planFiles = fs.readdirSync(tempDir).filter(f => f.endsWith('-plan.json'));
    const savedPlan = JSON.parse(fs.readFileSync(path.join(tempDir, planFiles[0]), 'utf-8'));
    const keys = Object.keys(savedPlan);
    expect(keys.indexOf('figmaLinks')).toBeLessThan(keys.indexOf('uiDesignScreenshots'));
  });

  it('logs warnNoFigmaLinks with reason no-links-found when interactive session returns no links', async () => {
    const logFileWriter = require('../../common/logger/log-file-writer');
    const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });

    const { service } = await buildService();
    const tempDir = createManagedTempDir('plan');
    const ticketPath = path.join(tempDir, 'PROJ-700.md');
    fs.writeFileSync(ticketPath, '# PROJ-700: Style the card');

    await service.createPlanArtifact(
      { ticketKey: 'PROJ-700', content: '# PROJ-700: Style the card', path: ticketPath },
      { action: 'fix', affectedRepositories: ['repo-a'], figma: true }
    );

    const line = appendSpy.mock.calls.map(call => String(call[1])).find(l => l.includes('No Figma frame links'));
    expect(line).toContain('no-links-found');
    expect(line).not.toContain('non-interactive-session');

    appendSpy.mockRestore();
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true });
  });

  it('logs warnNoFigmaLinks with reason non-interactive-session when session is non-TTY', async () => {
    const logFileWriter = require('../../common/logger/log-file-writer');
    const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);

    const { service } = await buildService();
    const tempDir = createManagedTempDir('plan');
    const ticketPath = path.join(tempDir, 'PROJ-800.md');
    fs.writeFileSync(ticketPath, '# PROJ-800: Style the nav');

    await service.createPlanArtifact(
      { ticketKey: 'PROJ-800', content: '# PROJ-800: Style the nav', path: ticketPath },
      { action: 'fix', affectedRepositories: ['repo-a'], figma: true }
    );

    const line = appendSpy.mock.calls.map(call => String(call[1])).find(l => l.includes('No Figma frame links'));
    expect(line).toContain('non-interactive-session');
    expect(line).not.toContain('no-links-found');

    appendSpy.mockRestore();
  });

  it('writes manifest with sourceKind custom when sourceKind option is custom', async () => {
    const { service } = await buildService();
    const tempDir = createManagedTempDir('plan');
    const ticketPath = path.join(tempDir, 'my-custom-plan.md');
    fs.writeFileSync(ticketPath, '# Custom plan content');
    jest.useFakeTimers().setSystemTime(new Date('2026-04-16T00:00:00.000Z'));

    const artifact = await service.createPlanArtifact(
      {
        ticketKey: 'my-custom-plan',
        content: '# Custom plan content',
        path: ticketPath,
      },
      {
        action: 'fix',
        affectedRepositories: ['repo-a'],
        sourceKind: 'custom',
      }
    );
    jest.useRealTimers();

    const manifestPath = buildPlanArtifactManifestPath(artifact.path);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
    expect(manifest.sourceKind).toBe('custom');
    expect(manifest.customArtifactName).toBe('my-custom-plan');
    expect(manifest.ticketKey).toBeUndefined();
  });

  describe('action mismatch handling', () => {
    afterEach(() => {
      jest.restoreAllMocks();
      Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
      Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true });
    });

    const setInteractiveSession = () => {
      Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
      Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
    };

    /**
     * Build a cached plan fixture where the file content's action differs from
     * the filename/manifest action. This simulates a hand-edited or mis-stamped plan.
     *
     * @param tempDir - Temp directory for the fixture
     * @param filenameAction - Action encoded in the filename and manifest (e.g., 'fix')
     * @param contentAction - Action stored inside the plan file content (e.g., 'investigate')
     * @param sourceName - Ticket key used as source identifier
     */
    const buildCachedPlan = (
      tempDir: string,
      filenameAction: string,
      contentAction: string,
      sourceName = 'PROJ-MISMATCH'
    ) => {
      const hash = hashPlanArtifactSources([sourceName]);
      const createdAt = new Date('2026-04-16T00:00:00.000Z');
      const planFilename = buildPlanArtifactFilename({
        createdAt, hash, action: filenameAction as any, format: 'json',
      });
      const planPath = path.join(tempDir, planFilename);
      // File content has the contentAction (mismatch from filename)
      const plan = { ...mockPlan, action: contentAction };
      fs.writeFileSync(planPath, JSON.stringify(plan, null, 2));
      // Manifest records the filenameAction (what the resolution lookup will match)
      const manifest = buildPlanArtifactManifest({ artifactPath: planPath, action: filenameAction as any, format: 'json', hash: hash, sourceName: sourceName, sourceKind: 'ticket', createdAt: createdAt });
      writePlanArtifactManifest(manifest);
      return { planPath, plan, hash };
    };

    it('calls enrichPlanWithDirectoryConfigs after generating plan', async () => {
      const { service, stageAgentService } = await buildService(true);
      const tempDir = createManagedTempDir('enrichment');
      const ticketPath = path.join(tempDir, 'TEST-ENRICH.md');
      fs.writeFileSync(ticketPath, '# TEST-ENRICH: Test');

      await service.createPlanArtifact(
        { ticketKey: 'TEST-ENRICH', content: '# TEST-ENRICH: Test', path: ticketPath },
        { action: 'fix' }
      );

      expect(stageAgentService.enrichPlanWithDirectoryConfigs).toHaveBeenCalledWith(
        expect.any(Object),
        expect.any(String)
      );
    });

    it('createPlanArtifact returns cached plan without prompting when actions match', async () => {
      const { service } = await buildService();
      const tempDir = createManagedTempDir('mismatch');
      const ticketPath = path.join(tempDir, 'PROJ-MISMATCH.md');
      fs.writeFileSync(ticketPath, '# PROJ-MISMATCH: Test');
      // Filename='fix', content='fix' — no mismatch
      buildCachedPlan(tempDir, 'fix', 'fix');

      const artifact = await service.createPlanArtifact(
        { ticketKey: 'PROJ-MISMATCH', content: '# PROJ-MISMATCH: Test', path: ticketPath },
        { action: 'fix', skipExisting: true }
      );

      expect(artifact.fromCache).toBe(true);
      expect(artifact.action).toBe('fix');
      expect(mockPromptService.select).not.toHaveBeenCalled();
    });

    it('createPlanArtifact returns cached plan when user picks plan action on mismatch', async () => {
      const { service, presenter } = await buildService();
      const tempDir = createManagedTempDir('mismatch');
      const ticketPath = path.join(tempDir, 'PROJ-MISMATCH.md');
      fs.writeFileSync(ticketPath, '# PROJ-MISMATCH: Test');
      // Filename='fix', content='investigate' — mismatch when caller requests 'fix'
      buildCachedPlan(tempDir, 'fix', 'investigate');
      setInteractiveSession();
      mockPromptService.select.mockResolvedValue('investigate');

      const artifact = await service.createPlanArtifact(
        { ticketKey: 'PROJ-MISMATCH', content: '# PROJ-MISMATCH: Test', path: ticketPath },
        { action: 'fix', skipExisting: true }
      );

      expect(mockPromptService.select).toHaveBeenCalledTimes(1);
      expect(mockPromptService.select.mock.calls[0][0].choices.map(choice => choice.value)).toEqual(['investigate', 'fix']);
      expect(artifact.fromCache).toBe(true);
      expect(artifact.action).toBe('investigate');
      expect(artifact.plan.action).toBe('investigate');
      expect(presenter.outcome).toHaveBeenCalledWith(
        'warning',
        expect.stringContaining("plan contains 'investigate', requested 'fix'"),
      );
    });

    it('createPlanArtifact falls through to regeneration when user picks requested action on mismatch', async () => {
      const { service } = await buildService();
      const tempDir = createManagedTempDir('mismatch');
      const ticketPath = path.join(tempDir, 'PROJ-MISMATCH.md');
      fs.writeFileSync(ticketPath, '# PROJ-MISMATCH: Test');
      buildCachedPlan(tempDir, 'fix', 'investigate');
      setInteractiveSession();
      mockPromptService.select.mockResolvedValue('fix');

      const artifact = await service.createPlanArtifact(
        { ticketKey: 'PROJ-MISMATCH', content: '# PROJ-MISMATCH: Test', path: ticketPath },
        { action: 'fix', skipExisting: true }
      );

      expect(artifact.fromCache).toBe(false);
      expect(artifact.action).toBe('fix');
      expect(mockPromptService.select).toHaveBeenCalledTimes(1);
      expect(mockPromptService.select.mock.calls[0][0]).toMatchObject({
        message: 'Which action should be used?', default: 'investigate',
      });
    });

    it('createPlanArtifact throws ValidationError non-interactively when actions mismatch', async () => {
      const { service } = await buildService();
      const tempDir = createManagedTempDir('mismatch');
      const ticketPath = path.join(tempDir, 'PROJ-MISMATCH.md');
      fs.writeFileSync(ticketPath, '# PROJ-MISMATCH: Test');
      buildCachedPlan(tempDir, 'fix', 'investigate');

      await expect(
        service.createPlanArtifact(
          { ticketKey: 'PROJ-MISMATCH', content: '# PROJ-MISMATCH: Test', path: ticketPath },
          { action: 'fix', skipExisting: true }
        )
      ).rejects.toThrow(ValidationError);

      await expect(
        service.createPlanArtifact(
          { ticketKey: 'PROJ-MISMATCH', content: '# PROJ-MISMATCH: Test', path: ticketPath },
          { action: 'fix', skipExisting: true }
        )
      ).rejects.toThrow(/mismatch/i);
    });

    it('loadPlanArtifact prompts and returns cached plan when user picks plan action on mismatch', async () => {
      const { service } = await buildService();
      const tempDir = createManagedTempDir('mismatch');
      const ticketPath = path.join(tempDir, 'PROJ-MISMATCH.md');
      fs.writeFileSync(ticketPath, '# PROJ-MISMATCH: Test');
      buildCachedPlan(tempDir, 'fix', 'investigate');
      setInteractiveSession();
      mockPromptService.select.mockResolvedValue('investigate');

      const artifact = await service.loadPlanArtifact(ticketPath, 'fix');

      expect(artifact.fromCache).toBe(true);
      expect(artifact.action).toBe('investigate');
      expect(mockPromptService.select).toHaveBeenCalledTimes(1);
      expect(mockPromptService.select.mock.calls[0][0]).toMatchObject({
        message: 'Which action should be used?', default: 'investigate',
      });
    });

    it('loadPlanArtifact throws ValidationError with --from plan guidance when user picks requested action', async () => {
      const { service } = await buildService();
      const tempDir = createManagedTempDir('mismatch');
      const ticketPath = path.join(tempDir, 'PROJ-MISMATCH.md');
      fs.writeFileSync(ticketPath, '# PROJ-MISMATCH: Test');
      buildCachedPlan(tempDir, 'fix', 'investigate');
      setInteractiveSession();
      mockPromptService.select.mockResolvedValue('fix');

      await expect(service.loadPlanArtifact(ticketPath, 'fix')).rejects.toThrow(ValidationError);
      await expect(service.loadPlanArtifact(ticketPath, 'fix')).rejects.toThrow(/--from plan/);
      expect(mockPromptService.select).toHaveBeenCalledTimes(2);
      expect(mockPromptService.select.mock.calls[0][0]).toMatchObject({
        message: 'Which action should be used?', default: 'investigate',
      });
    });

    it('loadPlanArtifact throws ValidationError non-interactively when actions mismatch', async () => {
      const { service } = await buildService();
      const tempDir = createManagedTempDir('mismatch');
      const ticketPath = path.join(tempDir, 'PROJ-MISMATCH.md');
      fs.writeFileSync(ticketPath, '# PROJ-MISMATCH: Test');
      buildCachedPlan(tempDir, 'fix', 'investigate');

      await expect(service.loadPlanArtifact(ticketPath, 'fix')).rejects.toThrow(ValidationError);
      await expect(service.loadPlanArtifact(ticketPath, 'fix')).rejects.toThrow(/mismatch/i);
    });
  });

  describe('plan quality validation on disk-loaded plans', () => {
    const tempDirs: string[] = [];

    afterEach(() => {
      for (const dir of tempDirs) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
      tempDirs.length = 0;
      jest.restoreAllMocks();
    });

    const createTempDir = () => {
      const dir = createManagedTempDir('quality');
      tempDirs.push(dir);
      return dir;
    };

    it('rejects an impossible early-exit check in a loaded plan', async () => {
      const { service } = await buildService();
      const tempDir = createTempDir();
      const planPath = path.join(tempDir, 'plan.json');
      fs.writeFileSync(planPath, JSON.stringify({
        ...mockPlan,
        verification: { targeted: [{
          id: 'workspace-baseline', run: 'yarn test', policy: 'enforced', earlyExitPattern: '(?!)',
        }] },
      }));

      await expect(service.validateCachedPlan(planPath, tempDir)).rejects.toThrow('earlyExitPattern');
    });

    it('rejects a loaded plan whose search matches an out-of-scope file', async () => {
      const { service } = await buildService();
      const tempDir = createTempDir();
      const planPath = path.join(tempDir, 'plan.json');
      const mockGit = jest.spyOn(require('node:child_process'), 'execFileSync').mockReturnValue('docs/outside.md\0');
      fs.writeFileSync(planPath, JSON.stringify({
        ...mockPlan, affectedFiles: ['src/auth/callback.ts'],
        verification: { targeted: [{
          id: 'stale-search', run: "bash -c '! git grep -i -q -F oldterm'", policy: 'enforced',
        }] },
      }));

      await expect(service.validateCachedPlan(planPath, tempDir)).rejects.toThrow('docs/outside.md');

      expect(mockGit).toHaveBeenCalled();
      expect(mockGit.mock.calls[0][0]).toBe('git');
    });

    it('createPlanArtifact downgrades violations to risks on cached plan with rename steps missing targets', async () => {
      const { service } = await buildService();
      const tempDir = createTempDir();
      const ticketPath = path.join(tempDir, 'PROJ-QUALITY.md');
      fs.writeFileSync(ticketPath, '# PROJ-QUALITY: Test');

      const hash = hashPlanArtifactSources(['PROJ-QUALITY']);
      const createdAt = new Date('2026-04-16T00:00:00.000Z');
      const planFilename = buildPlanArtifactFilename({
        createdAt,
        hash,
        action: 'fix',
        format: 'json',
      });
      const planPath = path.join(tempDir, planFilename);
      const invalidPlan = {
        ...mockPlan,
        action: 'fix',
        steps: [{ description: 'Rename AuthService in src/auth.ts' }],
        affectedRepositories: ['repo-a'],
      };
      fs.writeFileSync(planPath, JSON.stringify(invalidPlan, null, 2));
      const manifest = buildPlanArtifactManifest({ artifactPath: planPath, action: 'fix', format: 'json', hash: hash, sourceName: 'PROJ-QUALITY', sourceKind: 'ticket', createdAt: createdAt });
      writePlanArtifactManifest(manifest);

      const consoleSpy = jest.spyOn(console, 'log').mockImplementation();
      const result = await service.createPlanArtifact(
        { ticketKey: 'PROJ-QUALITY', content: '# PROJ-QUALITY: Test', path: ticketPath },
        { action: 'fix', skipExisting: true }
      );

      expect(result.plan.risks).toEqual(expect.arrayContaining([expect.objectContaining({ description: expect.stringMatching(/\[plan-quality\].*rename-target-required/), severity: 'medium' })]));
      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('rename-target-required'));
    });

    it('createPlanArtifact downgrades violations to risks on cached plan with disallowed verification commands', async () => {
      const { service } = await buildService();
      const tempDir = createTempDir();
      const ticketPath = path.join(tempDir, 'PROJ-QUALITY-2.md');
      fs.writeFileSync(ticketPath, '# PROJ-QUALITY-2: Test');

      const hash = hashPlanArtifactSources(['PROJ-QUALITY-2']);
      const createdAt = new Date('2026-04-16T00:00:00.000Z');
      const planFilename = buildPlanArtifactFilename({
        createdAt,
        hash,
        action: 'fix',
        format: 'json',
      });
      const planPath = path.join(tempDir, planFilename);
      const invalidPlan = {
        ...mockPlan,
        action: 'fix',
        verification: {
          targeted: [
            {
              id: 'disallowed-command',
              run: 'curl http://localhost:3000',
              policy: 'enforced' as const,
            },
          ],
        },
        affectedRepositories: ['repo-a'],
      };
      fs.writeFileSync(planPath, JSON.stringify(invalidPlan, null, 2));
      const manifest = buildPlanArtifactManifest({ artifactPath: planPath, action: 'fix', format: 'json', hash: hash, sourceName: 'PROJ-QUALITY-2', sourceKind: 'ticket', createdAt: createdAt });
      writePlanArtifactManifest(manifest);

      const consoleSpy = jest.spyOn(console, 'log').mockImplementation();
      const result = await service.createPlanArtifact(
        { ticketKey: 'PROJ-QUALITY-2', content: '# PROJ-QUALITY-2: Test', path: ticketPath },
        { action: 'fix', skipExisting: true }
      );

      expect(result.plan.risks).toEqual(expect.arrayContaining([expect.objectContaining({ description: expect.stringMatching(/\[plan-quality\].*verification-allowlist/), severity: 'medium' })]));
      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('verification-allowlist'));
    });

    it('loadPlanArtifact downgrades violations to risks on loaded plan with rename steps missing targets', async () => {
      const { service } = await buildService();
      const tempDir = createTempDir();
      const ticketPath = path.join(tempDir, 'PROJ-QUALITY-3.md');
      fs.writeFileSync(ticketPath, '# PROJ-QUALITY-3: Test');

      const hash = hashPlanArtifactSources(['PROJ-QUALITY-3']);
      const createdAt = new Date('2026-04-16T00:00:00.000Z');
      const planFilename = buildPlanArtifactFilename({
        createdAt,
        hash,
        action: 'fix',
        format: 'json',
      });
      const planPath = path.join(tempDir, planFilename);
      const invalidPlan = {
        ...mockPlan,
        estimatedComplexity: 'low',
        risks: [],
        action: 'fix',
        steps: [{ description: 'Rename AuthService in src/auth.ts' }],
        affectedRepositories: ['repo-a'],
      };
      fs.writeFileSync(planPath, JSON.stringify(invalidPlan, null, 2));
      const manifest = buildPlanArtifactManifest({ artifactPath: planPath, action: 'fix', format: 'json', hash: hash, sourceName: 'PROJ-QUALITY-3', sourceKind: 'ticket', createdAt: createdAt });
      writePlanArtifactManifest(manifest);

      const consoleSpy = jest.spyOn(console, 'log').mockImplementation();
      const result = await service.loadPlanArtifact(ticketPath);

      expect(result.plan.risks).toEqual(expect.arrayContaining([expect.objectContaining({ description: expect.stringMatching(/\[plan-quality\].*rename-target-required/), severity: 'medium' })]));
      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('rename-target-required'));
      expect(result.plan.estimatedComplexity).toBe('low');
    });

    it('loadPlanArtifact downgrades violations to risks on loaded plan with disallowed verification commands', async () => {
      const { service } = await buildService();
      const tempDir = createTempDir();
      const ticketPath = path.join(tempDir, 'PROJ-QUALITY-4.md');
      fs.writeFileSync(ticketPath, '# PROJ-QUALITY-4: Test');

      const hash = hashPlanArtifactSources(['PROJ-QUALITY-4']);
      const createdAt = new Date('2026-04-16T00:00:00.000Z');
      const planFilename = buildPlanArtifactFilename({
        createdAt,
        hash,
        action: 'fix',
        format: 'json',
      });
      const planPath = path.join(tempDir, planFilename);
      const invalidPlan = {
        ...mockPlan,
        action: 'fix',
        verification: {
          targeted: [
            {
              id: 'disallowed-command',
              run: 'curl http://localhost:3000',
              policy: 'enforced' as const,
            },
          ],
        },
        affectedRepositories: ['repo-a'],
      };
      fs.writeFileSync(planPath, JSON.stringify(invalidPlan, null, 2));
      const manifest = buildPlanArtifactManifest({ artifactPath: planPath, action: 'fix', format: 'json', hash: hash, sourceName: 'PROJ-QUALITY-4', sourceKind: 'ticket', createdAt: createdAt });
      writePlanArtifactManifest(manifest);

      const consoleSpy = jest.spyOn(console, 'log').mockImplementation();
      const result = await service.loadPlanArtifact(ticketPath);

      expect(result.plan.risks).toEqual(expect.arrayContaining([expect.objectContaining({ description: expect.stringMatching(/\[plan-quality\].*verification-allowlist/), severity: 'medium' })]));
      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('verification-allowlist'));
    });

    it('createPlanArtifact returns cached plan when quality checks pass', async () => {
      const { service } = await buildService();
      const tempDir = createTempDir();
      const ticketPath = path.join(tempDir, 'PROJ-QUALITY-5.md');
      fs.writeFileSync(ticketPath, '# PROJ-QUALITY-5: Test');

      const hash = hashPlanArtifactSources(['PROJ-QUALITY-5']);
      const createdAt = new Date('2026-04-16T00:00:00.000Z');
      const planFilename = buildPlanArtifactFilename({
        createdAt,
        hash,
        action: 'fix',
        format: 'json',
      });
      const planPath = path.join(tempDir, planFilename);
      const validPlan = {
        ...mockPlan,
        action: 'fix',
        steps: [{ description: 'Rename AuthService to AuthSessionService in src/auth.ts.' }],
        verification: {
          targeted: [
            {
              id: 'test-script',
              run: 'yarn test',
              policy: 'enforced' as const,
            },
          ],
        },
        affectedRepositories: ['repo-a'],
      };
      fs.writeFileSync(planPath, JSON.stringify(validPlan, null, 2));
      const manifest = buildPlanArtifactManifest({ artifactPath: planPath, action: 'fix', format: 'json', hash: hash, sourceName: 'PROJ-QUALITY-5', sourceKind: 'ticket', createdAt: createdAt });
      writePlanArtifactManifest(manifest);

      const artifact = await service.createPlanArtifact(
        { ticketKey: 'PROJ-QUALITY-5', content: '# PROJ-QUALITY-5: Test', path: ticketPath },
        { action: 'fix', skipExisting: true }
      );

      expect(artifact.fromCache).toBe(true);
      expect(artifact.plan.action).toBe('fix');
    });

    it('loadPlanArtifact returns loaded plan when quality checks pass', async () => {
      const { service } = await buildService();
      const tempDir = createTempDir();
      const ticketPath = path.join(tempDir, 'PROJ-QUALITY-6.md');
      fs.writeFileSync(ticketPath, '# PROJ-QUALITY-6: Test');

      const hash = hashPlanArtifactSources(['PROJ-QUALITY-6']);
      const createdAt = new Date('2026-04-16T00:00:00.000Z');
      const planFilename = buildPlanArtifactFilename({
        createdAt,
        hash,
        action: 'fix',
        format: 'json',
      });
      const planPath = path.join(tempDir, planFilename);
      const validPlan = {
        ...mockPlan,
        action: 'fix',
        steps: [{ description: 'Rename AuthService to AuthSessionService in src/auth.ts.' }],
        phases: [{ label: 'Legacy', stepIndices: [0] }],
        verification: {
          targeted: [
            {
              id: 'test-script',
              run: 'yarn test',
              policy: 'enforced' as const,
              reason: 'Snapshot tests must pass before merge',
            },
          ],
        },
        affectedRepositories: ['repo-a'],
      };
      fs.writeFileSync(planPath, JSON.stringify(validPlan, null, 2));
      const manifest = buildPlanArtifactManifest({ artifactPath: planPath, action: 'fix', format: 'json', hash: hash, sourceName: 'PROJ-QUALITY-6', sourceKind: 'ticket', createdAt: createdAt });
      writePlanArtifactManifest(manifest);

      await service.validateCachedPlan(planPath, tempDir);
      const artifact = await service.loadPlanArtifact(ticketPath);

      expect(artifact.fromCache).toBe(true);
      expect(artifact.plan.action).toBe('fix');
      expect(artifact.plan.phases).toEqual(validPlan.phases);
      expect(artifact.plan.verification?.targeted?.[0].reason).toBe('Snapshot tests must pass before merge');
      expect(artifact.plan.risks).toEqual(expect.arrayContaining([
        expect.objectContaining({ description: expect.stringContaining('legacy-phase-ownership') }),
      ]));
    });

    it('advises but does not throw for a loaded 153-path plan', async () => {
      const { service } = await buildService();
      const tempDir = createTempDir();
      const ticketPath = path.join(tempDir, 'PROJ-SIZE-1.md');
      fs.writeFileSync(ticketPath, '# PROJ-SIZE-1: Test');
      const hash = hashPlanArtifactSources(['PROJ-SIZE-1']);
      const createdAt = new Date('2026-04-16T00:00:00.000Z');
      const planPath = path.join(tempDir, buildPlanArtifactFilename({ createdAt, hash, action: 'fix', format: 'json' }));
      const affectedFiles = Array.from({ length: 153 }, (_, index) => ({ filePath: `src/f${index}.ts`, status: 'to-create' }));
      fs.writeFileSync(planPath, JSON.stringify({ ...mockPlan, action: 'fix', affectedFiles }));
      writePlanArtifactManifest(buildPlanArtifactManifest({
        artifactPath: planPath, action: 'fix', format: 'json', hash, sourceName: 'PROJ-SIZE-1', sourceKind: 'ticket', createdAt,
      }));

      const artifact = await service.loadPlanArtifact(ticketPath);

      expect(artifact.plan.risks).toEqual(expect.arrayContaining([
        expect.objectContaining({ description: expect.stringContaining('legacy-plan-size-ceiling') }),
      ]));
    });

    it('records legacy-plan-size-cap as a risk without throwing for a loaded 20-path plan', async () => {
      const { service } = await buildService();
      const tempDir = createTempDir();
      const ticketPath = path.join(tempDir, 'PROJ-SIZE-2.md');
      fs.writeFileSync(ticketPath, '# PROJ-SIZE-2: Test');
      const hash = hashPlanArtifactSources(['PROJ-SIZE-2']);
      const createdAt = new Date('2026-04-16T00:00:00.000Z');
      const planPath = path.join(tempDir, buildPlanArtifactFilename({ createdAt, hash, action: 'fix', format: 'json' }));
      const affectedFiles = Array.from({ length: 20 }, (_, index) => ({ filePath: `src/f${index}.ts`, status: 'to-create' }));
      fs.writeFileSync(planPath, JSON.stringify({ ...mockPlan, action: 'fix', affectedFiles }));
      writePlanArtifactManifest(buildPlanArtifactManifest({
        artifactPath: planPath, action: 'fix', format: 'json', hash, sourceName: 'PROJ-SIZE-2', sourceKind: 'ticket', createdAt,
      }));

      const artifact = await service.loadPlanArtifact(ticketPath);

      expect(artifact.plan.risks).toEqual(expect.arrayContaining([
        expect.objectContaining({ description: expect.stringContaining('legacy-plan-size-cap') }),
      ]));
      expect(artifact.plan.risks?.some(r => r.description.includes('legacy-plan-size-ceiling'))).toBe(false);
    });

    it('records legacy phase size and coverage risks without throwing for a loaded phased plan', async () => {
      const { service } = await buildService();
      const tempDir = createTempDir();
      const ticketPath = path.join(tempDir, 'PROJ-SIZE-3.md');
      fs.writeFileSync(ticketPath, '# PROJ-SIZE-3: Test');
      const hash = hashPlanArtifactSources(['PROJ-SIZE-3']);
      const createdAt = new Date('2026-04-16T00:00:00.000Z');
      const planPath = path.join(tempDir, buildPlanArtifactFilename({ createdAt, hash, action: 'fix', format: 'json' }));
      const affectedFiles = Array.from({ length: 20 }, (_, index) => ({ filePath: `src/f${index}.ts`, status: 'to-create' }));
      const filePaths = affectedFiles.slice(0, 16).map(entry => entry.filePath);
      fs.writeFileSync(planPath, JSON.stringify({
        ...mockPlan, action: 'fix', affectedFiles, phases: [{ label: 'Big', stepIndices: [0, 1], filePaths }],
      }));
      writePlanArtifactManifest(buildPlanArtifactManifest({
        artifactPath: planPath, action: 'fix', format: 'json', hash, sourceName: 'PROJ-SIZE-3', sourceKind: 'ticket', createdAt,
      }));

      const artifact = await service.loadPlanArtifact(ticketPath);

      expect(artifact.plan.risks).toEqual(expect.arrayContaining([
        expect.objectContaining({ description: expect.stringContaining('legacy-phase-size-cap') }),
        expect.objectContaining({ description: expect.stringContaining('legacy-phase-file-coverage') }),
      ]));
      expect(artifact.plan.risks?.some(r => r.description.includes('[phase-size-cap]'))).toBe(false);
      expect(artifact.plan.risks?.some(r => r.description.includes('[phase-file-coverage]'))).toBe(false);
    });

    it('rejects a loaded checkpoint without effective registration', async () => {
      const { service } = await buildService();
      const tempDir = createTempDir();
      const planPath = path.join(tempDir, 'cached-plan.json');
      fs.writeFileSync(planPath, JSON.stringify({
        ...mockPlan, action: 'fix', steps: [{ description: 'Update src/a.ts' }],
        phases: [{ label: 'Legacy', stepIndices: [0], verifyAfter: ['yarn missing'] }],
      }));

      await expect(service.validateCachedPlan(planPath, tempDir)).rejects.toThrow('unregistered checkpoints');
    });

    it('rejects unknown loaded phase ownership', async () => {
      const { service } = await buildService();
      const tempDir = createTempDir();
      const planPath = path.join(tempDir, 'cached-plan.json');
      fs.writeFileSync(planPath, JSON.stringify({
        ...mockPlan, action: 'fix', steps: [{ description: 'Update src/a.ts' }], affectedFiles: ['src/a.ts'],
        phases: [{ label: 'Phase', stepIndices: [0], filePaths: ['src/unknown.ts'] }],
      }));

      await expect(service.validateCachedPlan(planPath, tempDir)).rejects.toThrow('unknown files');
    });

    it('rejects loaded workspace baseline observations', async () => {
      const { service } = await buildService();
      const tempDir = createTempDir();
      const planPath = path.join(tempDir, 'cached-plan.json');
      fs.writeFileSync(planPath, JSON.stringify({ ...mockPlan, action: 'fix', verification: { targeted: [{
        id: 'baseline', run: 'git status', policy: 'enforced', reason: 'Capture workspace state before implementation',
      }] } }));

      await expect(service.validateCachedPlan(planPath, tempDir)).rejects.toThrow('pre-implementation-observation');
    });

    it('calls detectTestInfra with the provided repoDir instead of the artifact directory', async () => {
      const { service } = await buildService();
      const tempDir = createTempDir();
      const repoDir = createTempDir();
      const ticketPath = path.join(tempDir, 'PROJ-QUALITY-CWD.md');
      fs.writeFileSync(ticketPath, '# PROJ-QUALITY-CWD: Test');

      const hash = hashPlanArtifactSources(['PROJ-QUALITY-CWD']);
      const createdAt = new Date('2026-04-16T00:00:00.000Z');
      const planFilename = buildPlanArtifactFilename({
        createdAt, hash, action: 'fix', format: 'json',
      });
      const planPath = path.join(tempDir, planFilename);
      fs.writeFileSync(planPath, JSON.stringify({ ...mockPlan, action: 'fix' }, null, 2));
      const manifest = buildPlanArtifactManifest({ artifactPath: planPath, action: 'fix', format: 'json', hash: hash, sourceName: 'PROJ-QUALITY-CWD', sourceKind: 'ticket', createdAt: createdAt });
      writePlanArtifactManifest(manifest);

      jest.spyOn(console, 'log').mockImplementation();
      await service.loadPlanArtifact(ticketPath, undefined, repoDir);

      expect(mockDetectTestInfra).toHaveBeenCalledWith(repoDir);
    });

    it('falls back to process.cwd() when repoDir is omitted', async () => {
      const { service } = await buildService();
      const tempDir = createTempDir();
      const ticketPath = path.join(tempDir, 'PROJ-QUALITY-FALLBACK.md');
      fs.writeFileSync(ticketPath, '# PROJ-QUALITY-FALLBACK: Test');

      const hash = hashPlanArtifactSources(['PROJ-QUALITY-FALLBACK']);
      const createdAt = new Date('2026-04-16T00:00:00.000Z');
      const planFilename = buildPlanArtifactFilename({
        createdAt, hash, action: 'fix', format: 'json',
      });
      const planPath = path.join(tempDir, planFilename);
      fs.writeFileSync(planPath, JSON.stringify({ ...mockPlan, action: 'fix' }, null, 2));
      const manifest = buildPlanArtifactManifest({ artifactPath: planPath, action: 'fix', format: 'json', hash: hash, sourceName: 'PROJ-QUALITY-FALLBACK', sourceKind: 'ticket', createdAt: createdAt });
      writePlanArtifactManifest(manifest);

      jest.spyOn(console, 'log').mockImplementation();
      await service.loadPlanArtifact(ticketPath);

      expect(mockDetectTestInfra).toHaveBeenCalledWith(process.cwd());
    });

    it('throws ValidationError when repoDir does not exist on disk', async () => {
      const { service } = await buildService();
      const tempDir = createTempDir();
      const ticketPath = path.join(tempDir, 'PROJ-QUALITY-BAD.md');
      fs.writeFileSync(ticketPath, '# PROJ-QUALITY-BAD: Test');

      const hash = hashPlanArtifactSources(['PROJ-QUALITY-BAD']);
      const createdAt = new Date('2026-04-16T00:00:00.000Z');
      const planFilename = buildPlanArtifactFilename({
        createdAt, hash, action: 'fix', format: 'json',
      });
      const planPath = path.join(tempDir, planFilename);
      fs.writeFileSync(planPath, JSON.stringify({ ...mockPlan, action: 'fix' }, null, 2));
      const manifest = buildPlanArtifactManifest({ artifactPath: planPath, action: 'fix', format: 'json', hash: hash, sourceName: 'PROJ-QUALITY-BAD', sourceKind: 'ticket', createdAt: createdAt });
      writePlanArtifactManifest(manifest);

      const bogusDir = path.join(os.tmpdir(), 'wf-nonexistent-' + Date.now());
      await expect(service.loadPlanArtifact(ticketPath, undefined, bogusDir))
        .rejects.toThrow(ValidationError);
      await expect(service.loadPlanArtifact(ticketPath, undefined, bogusDir))
        .rejects.toThrow(/not a valid directory/);
    });

    it('validateCachedPlan reports violations found in a plan file read straight from disk', async () => {
      const { service } = await buildService();
      const tempDir = createTempDir();
      const planPath = path.join(tempDir, 'cached-plan.json');
      const invalidPlan = {
        ...mockPlan,
        action: 'fix',
        steps: [{ description: 'Rename AuthService in src/auth.ts' }],
        affectedRepositories: ['repo-a'],
      };
      fs.writeFileSync(planPath, JSON.stringify(invalidPlan, null, 2));
      const consoleSpy = jest.spyOn(console, 'log').mockImplementation();

      await service.validateCachedPlan(planPath, tempDir);

      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('rename-target-required'));
    });

    it('validateCachedPlan rejects a repo directory that does not exist', async () => {
      const { service } = await buildService();
      const tempDir = createTempDir();
      const planPath = path.join(tempDir, 'cached-plan.json');
      fs.writeFileSync(planPath, JSON.stringify({ ...mockPlan, action: 'fix' }, null, 2));

      await expect(service.validateCachedPlan(planPath, path.join(tempDir, 'missing')))
        .rejects.toThrow(/not a valid directory/);
    });
  });

  describe('skill integration', () => {
    let savedSkills: Map<string, import('../../skills/skill.types').SkillDefinition>;

    beforeEach(() => {
      savedSkills = new Map(knownSkills);
      knownSkills.clear();
    });

    afterEach(() => {
      knownSkills.clear();
      for (const [k, v] of savedSkills) knownSkills.set(k, v);
    });

    it('passes skillNames in context when plan skills are configured', async () => {
      registerSkill({ id: 'test-driven-development', stages: ['plan', 'implement'] });
      registerSkill({ id: 'writing-plans', stages: ['plan'] });
      const module = await Test.createTestingModule({
        providers: [
          { provide: PromptService, useValue: mockPromptService },
          PlanStageService,
          { provide: InvestigationService, useValue: { run: jest.fn() } },
          {
            provide: AiService,
            useValue: { generatePlan: jest.fn().mockResolvedValue(mockPlan) },
          },
          {
            provide: StageAgentService,
            useValue: {
              isEnabledForStage: jest.fn().mockReturnValue(false),
              generatePlan: jest.fn(),
            },
          },
          {
            provide: ConfigService,
            useValue: {
              get: jest.fn((key: string) => {
                if (key === 'stages.plan.skills') return ['test-driven-development', 'writing-plans'];
                return undefined;
              }),
            },
          },
        ],
      }).compile();

      const service = module.get(PlanStageService);
      const aiService = module.get(AiService);

      await service.generatePlan('# PROJ-SKILL: Test', { action: 'fix' });

      expect(aiService.generatePlan).toHaveBeenCalledWith(
        'fix',
        '# PROJ-SKILL: Test',
        expect.objectContaining({
          skillNames: ['test-driven-development', 'writing-plans'],
        })
      );
    });

    it('throws ConfigurationError when a plan skill does not support the plan stage', async () => {
      registerSkill({ id: 'nuxt', stages: ['implement'] });
      const module = await Test.createTestingModule({
        providers: [
          { provide: PromptService, useValue: mockPromptService },
          PlanStageService,
          { provide: InvestigationService, useValue: { run: jest.fn() } },
          {
            provide: AiService,
            useValue: { generatePlan: jest.fn() },
          },
          {
            provide: StageAgentService,
            useValue: { isEnabledForStage: jest.fn().mockReturnValue(false), generatePlan: jest.fn() },
          },
          {
            provide: ConfigService,
            useValue: {
              get: jest.fn((key: string) => {
                if (key === 'stages.plan.skills') return ['nuxt'];
                return undefined;
              }),
            },
          },
        ],
      }).compile();

      const service = module.get(PlanStageService);
      await expect(service.generatePlan('body', { action: 'fix' }))
        .rejects.toThrow('does not support the "plan" stage');
    });

    it('loads only the skills missing from the resumed provider session', async () => {
      registerSkill({ id: 'test-driven-development', stages: ['plan', 'implement'] });
      registerSkill({ id: 'writing-plans', stages: ['plan'] });
      const { service, stageAgentService } = await buildService(true);
      const configService = (service as any).configService as { get: jest.Mock };
      configService.get.mockImplementation((key: string) =>
        key === 'stages.plan.skills' ? ['test-driven-development', 'writing-plans'] : undefined
      );

      await service.generatePlan('# PROJ-RESUME: Test', {
        action: 'fix', resumeProviderSessionId: 'review-session', loadedSkills: ['test-driven-development'],
      });

      expect(stageAgentService.generatePlan).toHaveBeenCalledTimes(1);
      expect(stageAgentService.generatePlan).toHaveBeenCalledWith(expect.objectContaining({
        skillNames: ['writing-plans'], loadedSkillNames: ['test-driven-development'],
        resumeProviderSessionId: 'review-session',
      }));
    });

    it('treats the first attempt skills as loaded when the retry continues its session', async () => {
      jest.spyOn(console, 'log').mockImplementation();
      registerSkill({ id: 'test-driven-development', stages: ['plan', 'implement'] });
      registerSkill({ id: 'writing-plans', stages: ['plan'] });
      const { service, stageAgentService } = await buildService(true);
      const configService = (service as any).configService as { get: jest.Mock };
      configService.get.mockImplementation((key: string) =>
        key === 'stages.plan.skills' ? ['test-driven-development', 'writing-plans'] : undefined
      );
      (stageAgentService.generatePlan as jest.Mock)
        .mockResolvedValueOnce({
          plan: { ...mockPlan, steps: [{ description: 'Rename AuthService in repo-a/src/auth.ts.' }], affectedRepositories: ['repo-a'] },
          sessionId: 'first-attempt-session',
        })
        .mockResolvedValueOnce({ plan: mockPlan, sessionId: 'retry-session' });

      await service.generatePlan('# PROJ-RETRY: Test', { action: 'fix', affectedRepositories: ['repo-a'] });

      const { calls } = (stageAgentService.generatePlan as jest.Mock).mock;
      expect(calls).toHaveLength(2);
      expect(calls[0][0]).toMatchObject({
        skillNames: ['test-driven-development', 'writing-plans'], loadedSkillNames: undefined,
      });
      expect(calls[1][0]).toMatchObject({
        skillNames: undefined, loadedSkillNames: ['test-driven-development', 'writing-plans'],
      });
    });

    it('loads every skill when loadedSkills is given without a resumed provider session', async () => {
      registerSkill({ id: 'test-driven-development', stages: ['plan', 'implement'] });
      registerSkill({ id: 'writing-plans', stages: ['plan'] });
      const { service, stageAgentService } = await buildService(true);
      const configService = (service as any).configService as { get: jest.Mock };
      configService.get.mockImplementation((key: string) =>
        key === 'stages.plan.skills' ? ['test-driven-development', 'writing-plans'] : undefined
      );

      await service.generatePlan('# PROJ-FRESH: Test', { action: 'fix', loadedSkills: ['test-driven-development'] });

      expect(stageAgentService.generatePlan).toHaveBeenCalledTimes(1);
      expect(stageAgentService.generatePlan).toHaveBeenCalledWith(expect.objectContaining({
        skillNames: ['test-driven-development', 'writing-plans'], loadedSkillNames: undefined,
      }));
    });

    it('omits skillNames from context when no skills are configured', async () => {
      const { service, aiService } = await buildService();
      await service.generatePlan('# PROJ-EMPTY: Test', { action: 'fix' });

      expect(aiService.generatePlan).toHaveBeenCalledWith(
        'fix',
        '# PROJ-EMPTY: Test',
        expect.objectContaining({ skillNames: undefined })
      );
    });
  });

  describe('tryReuseCachedPlan', () => {
    it('falls through to generation when no cached plan exists', async () => {
      const { service } = await buildService();
      const tempDir = createManagedTempDir('notfound');
      const ticketPath = path.join(tempDir, 'PROJ-NOTFOUND.md');
      fs.writeFileSync(ticketPath, '# PROJ-NOTFOUND: Test');

      const artifact = await service.createPlanArtifact(
        { ticketKey: 'PROJ-NOTFOUND', content: '# PROJ-NOTFOUND: Test', path: ticketPath },
        { action: 'fix', skipExisting: true }
      );

      expect(artifact.fromCache).toBe(false);
    });

    it('rethrows ValidationError when multiple cached plan artifacts are found', async () => {
      const { service } = await buildService();
      const tempDir = createManagedTempDir('multi');
      const ticketPath = path.join(tempDir, 'PROJ-MULTI.md');
      fs.writeFileSync(ticketPath, '# PROJ-MULTI: Test');
      const hash = hashPlanArtifactSources(['PROJ-MULTI']);
      for (const date of ['2026-01-01', '2026-02-01']) {
        const planFilename = buildPlanArtifactFilename({
          createdAt: new Date(`${date}T00:00:00.000Z`), hash, action: 'fix', format: 'json',
        });
        const planPath = path.join(tempDir, planFilename);
        fs.writeFileSync(planPath, JSON.stringify({ ...mockPlan }));
        const manifest = buildPlanArtifactManifest({ artifactPath: planPath, action: 'fix', format: 'json', hash: hash, sourceName: 'PROJ-MULTI', sourceKind: 'ticket', createdAt: new Date(`${date}T00:00:00.000Z`) });
        writePlanArtifactManifest(manifest);
      }

      await expect(
        service.createPlanArtifact(
          { ticketKey: 'PROJ-MULTI', content: '# PROJ-MULTI: Test', path: ticketPath },
          { action: 'fix', skipExisting: true }
        )
      ).rejects.toThrow(ValidationError);

      await expect(
        service.createPlanArtifact(
          { ticketKey: 'PROJ-MULTI', content: '# PROJ-MULTI: Test', path: ticketPath },
          { action: 'fix', skipExisting: true }
        )
      ).rejects.toThrow(/Multiple plan artifacts/i);
    });

    it('rethrows ValidationError for a non-canonical (short-hash) identifier', async () => {
      const { service } = await buildService();
      const tempDir = createManagedTempDir('noncanon');
      const ticketPath = path.join(tempDir, 'abcdef01-fix-plan.md');
      fs.writeFileSync(ticketPath, '# abcdef01-fix-plan: Test');

      const rejection = service.createPlanArtifact(
        { ticketKey: 'abcdef01-fix-plan', content: '# abcdef01-fix-plan: Test', path: ticketPath },
        { action: 'fix', skipExisting: true }
      );

      await expect(rejection).rejects.toThrow(ValidationError);
      await expect(rejection).rejects.not.toThrow(PlanArtifactNotFoundError);
      await expect(rejection).rejects.toThrow(/Non-canonical/i);
    });

    it('PlanArtifactNotFoundError is a subtype of ValidationError', () => {
      expect(new PlanArtifactNotFoundError('test')).toBeInstanceOf(ValidationError);
    });
  });

  describe('outstanding sub-agents', () => {
    const enoughDispatches = { subAgentDispatches: 1 };
    const loggedLines = (spy: jest.SpyInstance, level: string): string[] => spy.mock.calls
      .filter(call => call[0] === level)
      .map(call => String(call[1]));
    const spyOnLog = () => jest.spyOn(require('../../common/logger/log-file-writer'), 'appendToLogFile')
      .mockImplementation(() => undefined);

    it('does not retry when no sub-agent is outstanding', async () => {
      const { service, stageAgentService } = await buildService(true);
      const mockGeneratePlan = stageAgentService.generatePlan as jest.Mock;
      mockGeneratePlan.mockResolvedValueOnce({ plan: mockPlan, ...enoughDispatches, outstandingSubAgents: 0 });
      const appendSpy = spyOnLog();

      await service.generatePlan('Ticket body', { action: 'fix' });

      expect(mockGeneratePlan).toHaveBeenCalledTimes(1);
      expect(mockGeneratePlan.mock.calls[0][0]).toEqual(expect.objectContaining({ issueContent: 'Ticket body' }));
      expect(loggedLines(appendSpy, 'INFO')).toContain('plan.subagents.outstanding count=0');
    });

    it('logs an unreported outstanding count when the backend does not report it', async () => {
      const { service, stageAgentService } = await buildService(true);
      const mockGeneratePlan = stageAgentService.generatePlan as jest.Mock;
      mockGeneratePlan.mockResolvedValueOnce({ plan: mockPlan, ...enoughDispatches });
      const appendSpy = spyOnLog();

      const result = await service.generatePlan('Ticket body', { action: 'fix' });

      expect(mockGeneratePlan).toHaveBeenCalledTimes(1);
      expect(mockGeneratePlan.mock.calls[0][0]).toEqual(expect.objectContaining({ issueContent: 'Ticket body' }));
      expect(appendSpy).toHaveBeenCalled();
      expect(appendSpy.mock.calls).toContainEqual(
        ['INFO', 'plan.subagents.outstanding count=unreported', 'plan-stage']
      );
      expect(loggedLines(appendSpy, 'INFO')).toContain('plan.subagents.outstanding count=unreported');
      expect(loggedLines(appendSpy, 'WARN').filter(line => line.startsWith('plan.subagents.outstanding')))
        .toHaveLength(0);
      expect(JSON.stringify(result.plan.risks ?? [])).not.toContain('[plan-outstanding-subagents]');
    });

    it('retries once with feedback when a sub-agent is outstanding, then accepts a clean retry', async () => {
      const { service, stageAgentService } = await buildService(true);
      const mockGeneratePlan = stageAgentService.generatePlan as jest.Mock;
      mockGeneratePlan.mockResolvedValueOnce({ plan: mockPlan, ...enoughDispatches, outstandingSubAgents: 2 })
        .mockResolvedValueOnce({ plan: mockPlan, ...enoughDispatches, outstandingSubAgents: 0 });
      const appendSpy = spyOnLog();

      await service.generatePlan('Ticket body', { action: 'fix' });

      expect(mockGeneratePlan).toHaveBeenCalledTimes(2);
      expect(mockGeneratePlan.mock.calls[1][0].planQualityFeedback).toEqual(
        expect.arrayContaining([expect.stringContaining('plan-outstanding-subagents')])
      );
      expect(loggedLines(appendSpy, 'WARN')).toContain('plan.subagents.outstanding count=2');
      expect(loggedLines(appendSpy, 'INFO')).toContain('plan.subagents.outstanding count=0');
    });

    it('retries with the delegation violation and reminder when a high risk has no delegated evidence', async () => {
      const { service, stageAgentService } = await buildService(true);
      const mockGeneratePlan = stageAgentService.generatePlan as jest.Mock;
      const highRiskPlan = { ...mockPlan, risks: [{ description: 'Risky change', severity: 'high' }] };
      mockGeneratePlan.mockResolvedValueOnce({ plan: highRiskPlan, subAgentDispatches: 0, outstandingSubAgents: 0 })
        .mockResolvedValueOnce({ plan: highRiskPlan, subAgentDispatches: 1, outstandingSubAgents: 0 });
      jest.spyOn(require('../../common/logger/log-file-writer'), 'appendToLogFile').mockImplementation(() => undefined);

      await service.generatePlan('Ticket body', { action: 'fix' });

      expect(mockGeneratePlan).toHaveBeenCalledTimes(2);
      const feedback: string[] = mockGeneratePlan.mock.calls[1][0].planQualityFeedback;
      expect(feedback).toEqual(expect.arrayContaining([expect.stringContaining('(expected 1, saw 0)')]));
      expect(feedback.filter(item => item.includes('risk-evidence-delegation-required'))).toHaveLength(1);
    });

    it('adds the delegation reminder to the retry feedback when only sub-agents are outstanding', async () => {
      const { service, stageAgentService } = await buildService(true);
      const mockGeneratePlan = stageAgentService.generatePlan as jest.Mock;
      mockGeneratePlan.mockResolvedValueOnce({ plan: mockPlan, ...enoughDispatches, outstandingSubAgents: 2 })
        .mockResolvedValueOnce({ plan: mockPlan, ...enoughDispatches, outstandingSubAgents: 0 });
      jest.spyOn(require('../../common/logger/log-file-writer'), 'appendToLogFile').mockImplementation(() => undefined);

      await service.generatePlan('Ticket body', { action: 'fix' });

      expect(mockGeneratePlan).toHaveBeenCalledTimes(2);
      const feedback: string[] = mockGeneratePlan.mock.calls[1][0].planQualityFeedback;
      expect(feedback).toEqual(expect.arrayContaining([
        expect.stringContaining('2 sub-agent result(s) were not awaited'),
        expect.stringContaining('[risk-evidence-delegation-required] Use the read-only wf-investigator'),
      ]));
    });

    it('persists the violation as a plan-quality risk without throwing when the retry still has outstanding agents', async () => {
      const { service, stageAgentService } = await buildService(true);
      const mockGeneratePlan = stageAgentService.generatePlan as jest.Mock;
      mockGeneratePlan.mockResolvedValueOnce({ plan: mockPlan, ...enoughDispatches, outstandingSubAgents: 1 })
        .mockResolvedValueOnce({ plan: mockPlan, ...enoughDispatches, outstandingSubAgents: 1 });
      const appendSpy = spyOnLog();

      const result = await service.generatePlan('Ticket body', { action: 'fix' });

      expect(mockGeneratePlan).toHaveBeenCalledTimes(2);
      expect(mockGeneratePlan.mock.calls[1][0].planQualityFeedback).toEqual(
        expect.arrayContaining([expect.stringContaining('plan-outstanding-subagents')])
      );
      expect(result.plan.risks).toContainEqual({
        description: expect.stringContaining('[plan-quality] [plan-outstanding-subagents]'),
        severity: 'medium',
      });
      expect(loggedLines(appendSpy, 'WARN')).toContain('plan.subagents.outstanding count=1');
      expect(loggedLines(appendSpy, 'WARN')).toContain('plan.subagents.outstanding-persisted count=1');
    });

    it('logs the per-attempt plan.subagents.outstanding count before a critical violation throws', async () => {
      const { service, stageAgentService } = await buildService(true);
      const mockGeneratePlan = stageAgentService.generatePlan as jest.Mock;
      const oversizedPlan = {
        ...mockPlan,
        affectedFiles: Array.from({ length: 46 }, (_, index) => ({ filePath: `src/w${index}.ts`, status: 'to-create' })),
      };
      mockGeneratePlan.mockResolvedValue({ plan: oversizedPlan, ...enoughDispatches, outstandingSubAgents: 1 });
      const appendSpy = spyOnLog();

      await expect(service.generatePlan('Ticket body', { action: 'fix' })).rejects.toThrow('plan-size-ceiling');

      expect(mockGeneratePlan).toHaveBeenCalledTimes(2);
      expect(mockGeneratePlan.mock.calls[0][0]).toEqual(expect.objectContaining({ issueContent: 'Ticket body' }));
      expect(mockGeneratePlan.mock.calls[1][0].planQualityFeedback).toEqual(
        expect.arrayContaining([expect.stringContaining('plan-size-ceiling')])
      );
      expect(appendSpy).toHaveBeenCalled();
      const warnings = loggedLines(appendSpy, 'WARN');
      expect(warnings.filter(line => line === 'plan.subagents.outstanding count=1')).toHaveLength(2);
      expect(warnings).not.toContain('plan.subagents.outstanding-persisted count=1');
    });

    it('retries when a recovered parse-error plan carries an outstanding count', async () => {
      const { service, aiService, stageAgentService } = await buildService(true);
      const mockGeneratePlan = stageAgentService.generatePlan as jest.Mock;
      const parseError = new AiProviderError('Failed to parse resolution plan from agent response', {
        response: 'prose plan', subAgentDispatches: 1, outstandingSubAgents: 2,
      }, true, 'parse');
      mockGeneratePlan.mockRejectedValueOnce(parseError)
        .mockResolvedValueOnce({ plan: mockPlan, ...enoughDispatches, outstandingSubAgents: 0 });
      (aiService.validatePlanJson as jest.Mock).mockResolvedValueOnce(mockPlan);
      const appendSpy = spyOnLog();

      await service.generatePlan('Ticket body', { action: 'fix' });

      expect(mockGeneratePlan).toHaveBeenCalledTimes(2);
      expect(mockGeneratePlan.mock.calls[1][0].planQualityFeedback).toEqual(
        expect.arrayContaining([expect.stringContaining('plan-outstanding-subagents')])
      );
      expect(aiService.validatePlanJson).toHaveBeenCalledTimes(1);
      expect((aiService.validatePlanJson as jest.Mock).mock.calls[0][0]).toBe('prose plan');
      expect(appendSpy).toHaveBeenCalled();
      expect(loggedLines(appendSpy, 'WARN')).toContain('plan.subagents.outstanding count=2');
    });

    it('runs the outstanding check on the parse-error fallback completion path', async () => {
      const { service, aiService, stageAgentService } = await buildService(true);
      const mockGeneratePlan = stageAgentService.generatePlan as jest.Mock;
      const mockValidatePlanJson = aiService.validatePlanJson as jest.Mock;
      const parseError = () => new AiProviderError('Failed to parse resolution plan from agent response', {
        response: 'prose', sessionId: 'fallback-session', subAgentDispatches: 2, outstandingSubAgents: 1,
      }, true, 'parse');
      mockGeneratePlan.mockRejectedValueOnce(parseError()).mockRejectedValueOnce(parseError());
      mockValidatePlanJson.mockRejectedValueOnce(new Error('Repair failed'))
        .mockRejectedValueOnce(new Error('Repair failed'));
      const appendSpy = spyOnLog();

      const result = await service.generatePlan('Ticket body', { action: 'fix' });

      expect(mockGeneratePlan).toHaveBeenCalledTimes(2);
      expect(mockGeneratePlan.mock.calls[0][0]).toEqual(expect.objectContaining({ issueContent: 'Ticket body' }));
      expect(result.plan.risks).toContainEqual({
        description: expect.stringContaining('[plan-quality] [plan-outstanding-subagents]'),
        severity: 'medium',
      });
      expect(appendSpy).toHaveBeenCalled();
      expect(loggedLines(appendSpy, 'WARN')).toContain('plan.subagents.outstanding count=1');
    });
  });

  describe('enrichPlanWithDirectoryConfigs', () => {
    it('delegates to stageAgentService.enrichPlanWithDirectoryConfigs', async () => {
      const { service, stageAgentService } = await buildService();
      const plan = { summary: 'test', steps: [], estimatedComplexity: 'low', affectedRepositories: ['wf'] } as any;

      service.enrichPlanWithDirectoryConfigs(plan, '/repos/wf');

      expect(stageAgentService.enrichPlanWithDirectoryConfigs).toHaveBeenCalledWith(plan, '/repos/wf');
    });
  });

  describe('auto-repairing mechanical plan-quality violations', () => {
    const bareExistenceRun = 'test -f src/auth/callback.ts';
    const wrappedExistenceRun = "bash -c 'test -f src/auth/callback.ts'";
    const createMockBareExistencePlan = (steps = mockPlan.steps) => ({
      ...mockPlan,
      steps,
      affectedRepositories: ['repo-a'],
      verification: { targeted: [{ id: 'exists', run: bareExistenceRun, policy: 'enforced' }] },
    });
    const renameViolationSteps = [{ description: 'Rename AuthService in repo-a/src/auth.ts.' }];
    const renameFixedSteps = [{ description: 'Rename AuthService to AuthSessionService in repo-a/src/auth.ts.' }];
    const appendedLines = (appendSpy: jest.SpyInstance): string[] =>
      appendSpy.mock.calls.map(call => String(call[1]));

    const spyOnLog = () => {
      jest.spyOn(console, 'log').mockImplementation();
      const logFileWriter = require('../../common/logger/log-file-writer');
      return jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
    };

    it('repairs the first plan without retrying when only a mechanical rule fired', async () => {
      const appendSpy = spyOnLog();
      const { service, aiService } = await buildService();
      (aiService.generatePlan as jest.Mock).mockResolvedValueOnce(createMockBareExistencePlan());

      const result = await service.generatePlan('Ticket body', { action: 'fix', affectedRepositories: ['repo-a'] });

      expect(aiService.generatePlan).toHaveBeenCalledTimes(1);
      const [action, ticketBody, firstOptions] = (aiService.generatePlan as jest.Mock).mock.calls[0];
      expect([action, ticketBody]).toEqual(['fix', 'Ticket body']);
      expect(firstOptions.planQualityFeedback).toBeUndefined();
      expect(appendSpy).toHaveBeenCalled();
      expect(result.plan.verification?.targeted?.[0].run).toBe(wrappedExistenceRun);
      const lines = appendedLines(appendSpy);
      expect(lines).toContain('plan-stage.auto_repaired rules=verification-allowlist count=1');
      expect(lines.some(line => line.includes('plan-stage.quality_first_attempt'))).toBe(false);
    });

    it('sends only the remaining judgment violations as retry feedback', async () => {
      const appendSpy = spyOnLog();
      const { service, aiService } = await buildService();
      (aiService.generatePlan as jest.Mock)
        .mockResolvedValueOnce(createMockBareExistencePlan(renameViolationSteps))
        .mockResolvedValueOnce({
          ...createMockBareExistencePlan(renameFixedSteps), verification: mockPlan.verification,
        });

      await service.generatePlan('Ticket body', { action: 'fix', affectedRepositories: ['repo-a'] });

      expect(aiService.generatePlan).toHaveBeenCalledTimes(2);
      expect(appendSpy).toHaveBeenCalled();
      expect(appendedLines(appendSpy)).toContain('plan-stage.auto_repaired rules=verification-allowlist count=1');
      const feedback = (aiService.generatePlan as jest.Mock).mock.calls[1][2].planQualityFeedback as string[];
      expect(feedback.some(line => line.includes('[rename-target-required]'))).toBe(true);
      expect(feedback.some(line => line.includes('verification-allowlist'))).toBe(false);
    });

    it('repairs a mechanical rule the retry brings back', async () => {
      const appendSpy = spyOnLog();
      const { service, aiService } = await buildService();
      (aiService.generatePlan as jest.Mock)
        .mockResolvedValueOnce(createMockBareExistencePlan(renameViolationSteps))
        .mockResolvedValueOnce(createMockBareExistencePlan(renameFixedSteps));

      const result = await service.generatePlan('Ticket body', { action: 'fix', affectedRepositories: ['repo-a'] });

      expect(aiService.generatePlan).toHaveBeenCalledTimes(2);
      const retryOptions = (aiService.generatePlan as jest.Mock).mock.calls[1][2];
      expect(retryOptions.planQualityFeedback).toEqual([expect.stringContaining('[rename-target-required]')]);
      expect(appendSpy).toHaveBeenCalled();
      expect(result.plan.verification?.targeted?.[0].run).toBe(wrappedExistenceRun);
      expect(result.plan.risks?.some(risk => risk.description.includes('verification-allowlist'))).toBe(false);
      const repairLines = appendedLines(appendSpy).filter(line => line.includes('plan-stage.auto_repaired'));
      expect(repairLines).toEqual([
        'plan-stage.auto_repaired rules=verification-allowlist count=1',
        'plan-stage.auto_repaired rules=verification-allowlist count=1',
      ]);
    });

    it('writes no auto_repaired line when nothing is repairable', async () => {
      const appendSpy = spyOnLog();
      const { service, aiService } = await buildService();
      (aiService.generatePlan as jest.Mock)
        .mockResolvedValueOnce({ ...mockPlan, steps: renameViolationSteps, affectedRepositories: ['repo-a'] })
        .mockResolvedValueOnce({ ...mockPlan, steps: renameFixedSteps, affectedRepositories: ['repo-a'] });

      await service.generatePlan('Ticket body', { action: 'fix', affectedRepositories: ['repo-a'] });

      expect(aiService.generatePlan).toHaveBeenCalledTimes(2);
      const retryOptions = (aiService.generatePlan as jest.Mock).mock.calls[1][2];
      expect(retryOptions.planQualityFeedback).toEqual([expect.stringContaining('[rename-target-required]')]);
      expect(appendSpy).toHaveBeenCalled();
      expect(appendedLines(appendSpy).some(line => line.includes('plan-stage.auto_repaired'))).toBe(false);
    });

    describe('needle-search repair', () => {
      const needleStep = { description: 'Remove `OLD_FLAG` from src/auth/callback.ts' };
      const needleRun = "bash -c '! git grep -I -i -q -F OLD_FLAG'";
      const createMockNeedlePlan = () => ({
        ...mockPlan,
        steps: [needleStep],
        affectedRepositories: ['repo-a'],
        affectedFiles: ['src/auth/callback.ts'],
      });
      const spyOnGit = (output: string) => jest.spyOn(require('node:child_process'), 'execFileSync')
        .mockReturnValue(output);
      const planOptions = { action: 'fix' as const, repoDir: '/repo', affectedRepositories: ['repo-a'] };
      const expectGitGrepCalled = (mockGit: jest.SpyInstance) => {
        expect(mockGit).toHaveBeenCalled();
        const [command, args] = mockGit.mock.calls[0];
        expect(command).toBe('git');
        expect(args).toEqual(expect.arrayContaining(['grep', 'OLD_FLAG']));
      };

      it('reverts a needle repair that introduces a critical search-scope violation', async () => {
        const appendSpy = spyOnLog();
        const mockGit = spyOnGit('docs/outside.md\0');
        const { service, aiService } = await buildService();
        (aiService.generatePlan as jest.Mock).mockResolvedValue(createMockNeedlePlan());

        const result = await service.generatePlan('Ticket body', planOptions);

        expect(aiService.generatePlan).toHaveBeenCalledTimes(2);
        const [, , retryOptions] = (aiService.generatePlan as jest.Mock).mock.calls[1];
        expect(retryOptions.planQualityFeedback).toEqual([expect.stringContaining('needle-search-required')]);
        expect(appendSpy).toHaveBeenCalled();
        expectGitGrepCalled(mockGit);
        const lines = appendedLines(appendSpy);
        const revertedCalls = appendSpy.mock.calls.filter(call => String(call[1]).includes('plan-stage.auto_repair_reverted'));
        expect(revertedCalls.map(call => call[0])).toEqual(['WARN', 'WARN']);
        const reverted = revertedCalls.map(call => String(call[1]));
        expect(reverted).toHaveLength(2);
        for (const line of reverted) {
          expect(line).toContain('introduced=search-scope');
          expect(line).toContain('dropped=needle-search-required');
        }
        expect(result.plan.verification?.targeted).toEqual(mockPlan.verification.targeted);
        expect(lines.some(line => line.includes('plan-stage.auto_repaired'))).toBe(false);
      });

      it('validates once per pass without a rule-by-rule pass when one rule is reverted', async () => {
        const appendSpy = spyOnLog();
        const mockGit = spyOnGit('docs/outside.md\0');
        const { service, aiService } = await buildService();
        (aiService.generatePlan as jest.Mock).mockResolvedValue(createMockNeedlePlan());

        await service.generatePlan('Ticket body', planOptions);

        expect(aiService.generatePlan).toHaveBeenCalledTimes(2);
        expect(appendSpy).toHaveBeenCalled();
        expect(mockGit).toHaveBeenCalledTimes(2);
        const [gitCommand, gitArgs] = mockGit.mock.calls[0];
        expect(gitCommand).toBe('git');
        expect(gitArgs).toEqual(expect.arrayContaining(['grep', 'OLD_FLAG']));
        expect((aiService.generatePlan as jest.Mock).mock.calls[0][0]).toBe('fix');
        const reverted = appendedLines(appendSpy).filter(line => line.includes('plan-stage.auto_repair_reverted'));
        expect(reverted).toHaveLength(2);
        expect(reverted[0]).toContain('dropped=needle-search-required');
      });

      it('keeps the allowlist repair when the needle repair is reverted', async () => {
        const appendSpy = spyOnLog();
        const mockGit = spyOnGit('docs/outside.md\0');
        const { service, aiService } = await buildService();
        const first = createMockBareExistencePlan([...mockPlan.steps, needleStep]);
        (aiService.generatePlan as jest.Mock)
          .mockResolvedValueOnce({ ...first, affectedFiles: ['src/auth/callback.ts'] })
          .mockResolvedValueOnce(mockPlan);

        await service.generatePlan('Ticket body', planOptions);

        expect(aiService.generatePlan).toHaveBeenCalledTimes(2);
        expect(appendSpy).toHaveBeenCalled();
        expectGitGrepCalled(mockGit);
        const lines = appendedLines(appendSpy);
        expect(lines).toContain('plan-stage.auto_repaired rules=verification-allowlist count=1');
        expect(lines.some(line => line.includes('plan-stage.auto_repair_reverted')
          && line.includes('dropped=needle-search-required'))).toBe(true);
        const feedback = (aiService.generatePlan as jest.Mock).mock.calls[1][2].planQualityFeedback as string[];
        expect(feedback.some(line => line.includes('needle-search-required'))).toBe(true);
        expect(feedback.some(line => line.includes('verification-allowlist'))).toBe(false);
      });

      it('appends a needle check when the term has no match outside scope', async () => {
        const appendSpy = spyOnLog();
        const mockGit = spyOnGit('');
        const { service, aiService } = await buildService();
        (aiService.generatePlan as jest.Mock).mockResolvedValueOnce(createMockNeedlePlan());

        const result = await service.generatePlan('Ticket body', planOptions);

        expect(aiService.generatePlan).toHaveBeenCalledTimes(1);
        const [action, , firstOptions] = (aiService.generatePlan as jest.Mock).mock.calls[0];
        expect(action).toBe('fix');
        expect(firstOptions.planQualityFeedback).toBeUndefined();
        expect(appendSpy).toHaveBeenCalled();
        expectGitGrepCalled(mockGit);
        expect(result.plan.verification?.targeted?.map(entry => entry.run)).toContain(needleRun);
        expect(appendedLines(appendSpy)).toContain('plan-stage.auto_repaired rules=needle-search-required count=1');
      });
    });

    it('logs sub-agent counts once per repaired attempt', async () => {
      const appendSpy = spyOnLog();
      const { service, aiService } = await buildService();
      (aiService.generatePlan as jest.Mock).mockResolvedValueOnce(createMockBareExistencePlan());

      await service.generatePlan('Ticket body', { action: 'fix', affectedRepositories: ['repo-a'] });

      expect(aiService.generatePlan).toHaveBeenCalledTimes(1);
      const [action, , firstOptions] = (aiService.generatePlan as jest.Mock).mock.calls[0];
      expect(action).toBe('fix');
      expect(firstOptions.planQualityFeedback).toBeUndefined();
      expect(appendSpy).toHaveBeenCalled();
      expect(appendedLines(appendSpy).filter(line => line.includes('plan.subagents.outstanding'))).toHaveLength(1);
    });

    it('wraps the bare test -f run and keeps reporting verification-allowlist for the run it cannot wrap', async () => {
      const appendSpy = spyOnLog();
      const { service, aiService } = await buildService();
      const unrepairable = { id: 'fetch', run: 'curl https://example.com', policy: 'enforced' };
      const first = createMockBareExistencePlan();
      const unrepairablePlan = {
        ...first, verification: { targeted: [...first.verification.targeted, unrepairable] },
      };
      (aiService.generatePlan as jest.Mock)
        .mockResolvedValueOnce(unrepairablePlan)
        .mockResolvedValueOnce(unrepairablePlan);

      const result = await service.generatePlan('Ticket body', { action: 'fix', affectedRepositories: ['repo-a'] });

      expect(aiService.generatePlan).toHaveBeenCalledTimes(2);
      expect(appendSpy).toHaveBeenCalled();
      const lines = appendedLines(appendSpy);
      const runs = result.plan.verification?.targeted?.map(entry => entry.run);
      expect(runs).toContain(wrappedExistenceRun);
      expect(runs).not.toContain(bareExistenceRun);
      expect(runs).toContain('curl https://example.com');
      expect(
        result.plan.risks?.some(risk => risk.description.includes('[plan-quality]')
          && risk.description.includes('verification-allowlist'))
      ).toBe(true);
      expect(lines.find(line => line.includes('plan-stage.quality_first_attempt'))).toContain('rules=verification-allowlist');
      expect(lines.filter(line => line === 'plan-stage.auto_repaired rules=verification-allowlist count=1'))
        .toHaveLength(2);
      const feedback = (aiService.generatePlan as jest.Mock).mock.calls[1][2].planQualityFeedback as string[];
      expect(feedback.some(line => line.includes('verification-allowlist'))).toBe(true);
    });
  });
  describe('code delegation', () => {
    const codeConfig = { delegation: 'code' };
    const backedPlan = {
      ...mockPlan,
      risks: [{
        description: 'Regression in login flow',
        severity: 'low',
        evidence: [{ file: 'src/auth/callback.ts', line: 1, quote: 'x', note: '[R1] confirmed by caller' }],
      }],
    };

    const loggedLines = (appendSpy: jest.SpyInstance): string[] => appendSpy.mock.calls.map(call => call[1] as string);

    const spyOnLog = () => {
      const logFileWriter = require('../../common/logger/log-file-writer');
      return jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
    };

    it('investigates once and passes the profile, input and target even when the quality loop retries', async () => {
      const appendSpy = spyOnLog();
      const { service, investigationService, stageAgentService } = await buildService(true, codeConfig);
      (stageAgentService.generatePlan as jest.Mock)
        .mockResolvedValueOnce({ plan: mockPlan })
        .mockResolvedValueOnce({ plan: backedPlan });

      await service.generatePlan('Ticket body', { action: 'feature', repoDir: process.cwd() });

      expect(investigationService.run).toHaveBeenCalledTimes(1);
      expect(stageAgentService.generatePlan).toHaveBeenCalledTimes(2);
      const [runOptions] = (investigationService.run as jest.Mock).mock.calls[0];
      expect(runOptions.profile.stage).toBe('plan');
      expect(runOptions.input).toContain('Ticket body');
      expect(runOptions.target).toEqual({ backend: 'agent' });
      expect(runOptions.repoDir).toBe(process.cwd());
      expect(runOptions.concurrency).toBeUndefined();
      expect(runOptions.logContext).toBe('plan-stage');
      expect(loggedLines(appendSpy)).toContain('plan.delegation.gated mode=code');
    });

    it('passes the configured investigation concurrency to the investigation run', async () => {
      spyOnLog();
      const { service, investigationService, stageAgentService } = await buildService(
        true, { ...codeConfig, investigation: { concurrency: 2 } },
      );
      (stageAgentService.generatePlan as jest.Mock).mockResolvedValue({ plan: backedPlan });

      await service.generatePlan('Ticket body', { action: 'feature', repoDir: process.cwd() });

      const [runOptions] = (investigationService.run as jest.Mock).mock.calls[0];
      expect(runOptions.concurrency).toBe(2);
    });

    it('uses the configured backend for the investigation target', async () => {
      const { service, investigationService, stageAgentService } = await buildService(
        true, { ...codeConfig, backend: 'cli' },
      );
      (stageAgentService.generatePlan as jest.Mock).mockResolvedValue({ plan: backedPlan });

      await service.generatePlan('Ticket body', { action: 'feature' });

      expect(investigationService.run).toHaveBeenCalledTimes(1);
      expect((investigationService.run as jest.Mock).mock.calls[0][0].target).toEqual({ backend: 'cli' });
    });

    it('builds the profile from an empty history when none is given', async () => {
      const { service, investigationService, stageAgentService } = await buildService(true, codeConfig);
      (stageAgentService.generatePlan as jest.Mock).mockResolvedValue({ plan: backedPlan });

      await service.generatePlan('Ticket body', { action: 'fix' });

      expect(investigationService.run).toHaveBeenCalledTimes(1);
      const [runOptions] = (investigationService.run as jest.Mock).mock.calls[0];
      expect(runOptions.profile.fixed.map((fixed: { id: string }) => fixed.id)).toEqual(['callers', 'tests', 'reuse']);
    });

    it('hands the delegation mode and rendered reports to the agent plan call', async () => {
      const { service, stageAgentService } = await buildService(true, codeConfig);
      (stageAgentService.generatePlan as jest.Mock).mockResolvedValue({ plan: backedPlan });

      await service.generatePlan('Ticket body', { action: 'feature' });

      expect(stageAgentService.generatePlan).toHaveBeenCalledTimes(1);
      const [params] = (stageAgentService.generatePlan as jest.Mock).mock.calls[0];
      expect(params.delegation).toBe('code');
      expect(params.investigationReports).toBe(renderReportsSection(investigationRun));
    });

    it('skips the dispatch-count checks when no sub-agent was dispatched', async () => {
      const { service, stageAgentService } = await buildService(true, codeConfig);
      const mediumPlan = {
        ...backedPlan,
        risks: [{ ...backedPlan.risks[0], severity: 'medium', risk: 0.4 }],
      };
      (stageAgentService.generatePlan as jest.Mock)
        .mockResolvedValue({ plan: mediumPlan, subAgentDispatches: 0, outstandingSubAgents: 1 });

      const result = await service.generatePlan('Ticket body', { action: 'feature' });

      expect(stageAgentService.generatePlan).toHaveBeenCalledTimes(1);
      const descriptions = (result.plan.risks ?? []).map(risk => risk.description).join('\n');
      expect(descriptions).not.toContain('risk-evidence-delegation-required');
      expect(descriptions).not.toContain('plan-outstanding-subagents');
    });

    it('accepts a risk that cites a report', async () => {
      const { service, stageAgentService } = await buildService(true, codeConfig);
      (stageAgentService.generatePlan as jest.Mock).mockResolvedValue({ plan: backedPlan });

      await service.generatePlan('Ticket body', { action: 'feature' });

      expect(stageAgentService.generatePlan).toHaveBeenCalledTimes(1);
    });

    it('retries once with report-backing feedback when a risk is unbacked', async () => {
      const { service, stageAgentService } = await buildService(true, codeConfig);
      (stageAgentService.generatePlan as jest.Mock)
        .mockResolvedValueOnce({ plan: mockPlan, sessionId: 'first' })
        .mockResolvedValueOnce({ plan: backedPlan });

      await service.generatePlan('Ticket body', { action: 'feature' });

      expect(stageAgentService.generatePlan).toHaveBeenCalledTimes(2);
      const [retryParams] = (stageAgentService.generatePlan as jest.Mock).mock.calls[1];
      expect(retryParams.planQualityFeedback).toEqual([
        expect.stringContaining('[report-backing] finding 1: Regression in login flow'),
      ]);
    });

    it('throws InvestigationBlockedError when the retry is still unbacked', async () => {
      const appendSpy = spyOnLog();
      const { service, stageAgentService } = await buildService(true, codeConfig);
      (stageAgentService.generatePlan as jest.Mock).mockResolvedValue({ plan: mockPlan });

      const outcome = service.generatePlan('Ticket body', { action: 'feature' });

      await expect(outcome).rejects.toBeInstanceOf(InvestigationBlockedError);
      await expect(outcome).rejects.toThrow('Blocked: 1 finding(s) not backed by an investigation report');
      expect(stageAgentService.generatePlan).toHaveBeenCalledTimes(2);
      expect(loggedLines(appendSpy)).toContain('investigation.blocked stage=plan unbacked=finding 1');
    });

    it('passes the rendered reports to the fallback completion after an agent parse failure', async () => {
      const { service, aiService, stageAgentService } = await buildService(true, codeConfig);
      const error = new AiProviderError('Failed to parse resolution plan from agent response', {
        response: 'prose', sessionId: 'fallback-session',
      }, true, 'parse');
      (stageAgentService.generatePlan as jest.Mock).mockRejectedValueOnce(error);
      (aiService.validatePlanJson as jest.Mock).mockRejectedValueOnce(new Error('Repair failed'));
      (aiService.generatePlan as jest.Mock).mockResolvedValueOnce(backedPlan);

      await service.generatePlan('Ticket body', { action: 'feature' });

      expect((aiService.generatePlan as jest.Mock).mock.calls[0][2]).toEqual(
        expect.objectContaining({ investigationReports: renderReportsSection(investigationRun) }),
      );
    });

    it('puts the fix context in the investigation input', async () => {
      const { service, investigationService, stageAgentService } = await buildService(true, codeConfig);
      (stageAgentService.generatePlan as jest.Mock).mockResolvedValue({ plan: backedPlan });
      const resolutionHistory = {
        repeatedIssues: [{ severity: 'warning' as const, message: 'Null check missing', file: 'src/a.ts', line: 7 }],
      };

      await service.generatePlan('Ticket body', { action: 'fix', resolutionHistory });

      const [runOptions] = (investigationService.run as jest.Mock).mock.calls[0];
      expect(runOptions.input).toContain('Ticket body');
      expect(runOptions.input).toContain('src/a.ts:7 — Null check missing');
    });

    it('ignores code delegation when the plan stage is not agent-enabled', async () => {
      const appendSpy = spyOnLog();
      const { service, aiService, investigationService, stageAgentService } = await buildService(false, codeConfig);

      await service.generatePlan('Ticket body', { action: 'feature' });

      expect(aiService.generatePlan).toHaveBeenCalledTimes(1);
      const [action, content, context] = (aiService.generatePlan as jest.Mock).mock.calls[0];
      expect(action).toBe('feature');
      expect(content).toBe('Ticket body');
      expect(context).not.toHaveProperty('delegation');
      expect(investigationService.run).not.toHaveBeenCalled();
      expect(stageAgentService.generatePlan).not.toHaveBeenCalled();
      expect(loggedLines(appendSpy)).toContain('plan.delegation.ignored reason=standard-backend');
    });

    it('does not investigate in model mode', async () => {
      const { service, investigationService, stageAgentService } = await buildService(true, { delegation: 'model' });

      await service.generatePlan('Ticket body', { action: 'feature' });

      expect(investigationService.run).not.toHaveBeenCalled();
      const [params] = (stageAgentService.generatePlan as jest.Mock).mock.calls[0];
      expect(params.delegation).toBeUndefined();
      expect(params.investigationReports).toBeUndefined();
    });
  });
});
