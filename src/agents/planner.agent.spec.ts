import { Test } from '@nestjs/testing';
import { PlannerAgent } from './planner.agent';
import { CliPresenter } from '../common/presentation/cli-presenter.service';
import { PlanStageService } from '../workflows/stages/plan-stage.service';

describe('PlannerAgent', () => {
  afterEach(() => jest.restoreAllMocks());

  it('delegates plan artifact creation to PlanStageService', async () => {
    const module = await Test.createTestingModule({
      providers: [
        PlannerAgent,
        {
          provide: CliPresenter,
          useValue: {
            stageHeader: jest.fn(),
            separator: jest.fn(),
            progress: jest.fn(),
            outcome: jest.fn(),
            detail: jest.fn(),
            summaryBlock: jest.fn(),
          },
        },
        {
          provide: PlanStageService,
          useValue: {
            createPlanArtifact: jest.fn().mockResolvedValue({
              plan: {
                action: 'fix',
                summary: 'Fix login',
                estimatedComplexity: 'medium',
                steps: ['Inspect auth'],
                affectedFiles: ['src/auth.ts'],
              },
              action: 'fix',
              path: '/tmp/.wf/repo/jira/PROJ-123-plan-fix.json',
              fromCache: false,
            }),
            loadPlanArtifact: jest.fn(),
          },
        },
      ],
    }).compile();

    const agent = module.get(PlannerAgent);
    const planStageService = module.get(PlanStageService);

    await agent.execute(
      {
        ticketKey: 'PROJ-123',
        content: '# PROJ-123: Fix login',
        path: '/tmp/.wf/repo/jira/PROJ-123.md',
      },
      {
        action: 'fix',
        affectedRepositories: ['repo-a'],
      }
    );

    expect(planStageService.createPlanArtifact).toHaveBeenCalledWith(
      {
        ticketKey: 'PROJ-123',
        content: '# PROJ-123: Fix login',
        path: '/tmp/.wf/repo/jira/PROJ-123.md',
      },
      expect.objectContaining({
        action: 'fix',
        affectedRepositories: ['repo-a'],
        onProgress: expect.any(Function),
      })
    );
  });

  it('passes the resume id through to PlanStageService', async () => {
    const module = await Test.createTestingModule({
      providers: [
        PlannerAgent,
        {
          provide: CliPresenter,
          useValue: {
            stageHeader: jest.fn(), separator: jest.fn(), progress: jest.fn(),
            outcome: jest.fn(), detail: jest.fn(), summaryBlock: jest.fn(),
          },
        },
        {
          provide: PlanStageService,
          useValue: {
            createPlanArtifact: jest.fn().mockResolvedValue({
              plan: {
                action: 'fix', summary: 'Fix login', estimatedComplexity: 'medium',
                steps: ['Inspect auth'], affectedFiles: ['src/auth.ts'],
              },
              action: 'fix', path: '/tmp/.wf/repo/jira/PROJ-123-plan-fix.json', fromCache: false,
            }),
            loadPlanArtifact: jest.fn(),
          },
        },
      ],
    }).compile();
    const agent = module.get(PlannerAgent);
    const planStageService = module.get(PlanStageService);

    await agent.execute(
      { ticketKey: 'PROJ-123', content: '# PROJ-123: Fix login', path: '/tmp/.wf/repo/jira/PROJ-123.md' },
      { action: 'fix', silent: true, resumeProviderSessionId: 'review-session' }
    );

    expect(planStageService.createPlanArtifact).toHaveBeenCalledTimes(1);
    const planOptions = (planStageService.createPlanArtifact as jest.Mock).mock.calls[0][1];
    expect(planOptions.resumeProviderSessionId).toBe('review-session');
  });

  it('passes undefined onProgress when silent mode is active', async () => {
    const module = await Test.createTestingModule({
      providers: [
        PlannerAgent,
        {
          provide: CliPresenter,
          useValue: {
            stageHeader: jest.fn(),
            separator: jest.fn(),
            progress: jest.fn(),
            outcome: jest.fn(),
            detail: jest.fn(),
            summaryBlock: jest.fn(),
          },
        },
        {
          provide: PlanStageService,
          useValue: {
            createPlanArtifact: jest.fn().mockResolvedValue({
              plan: {
                action: 'fix',
                summary: 'Fix login',
                estimatedComplexity: 'medium',
                steps: ['Inspect auth'],
                affectedFiles: ['src/auth.ts'],
              },
              action: 'fix',
              path: '/tmp/.wf/repo/jira/PROJ-123-plan-fix.json',
              fromCache: false,
            }),
            loadPlanArtifact: jest.fn(),
          },
        },
      ],
    }).compile();

    const agent = module.get(PlannerAgent);
    const planStageService = module.get(PlanStageService);

    await agent.execute(
      {
        ticketKey: 'PROJ-123',
        content: '# PROJ-123: Fix login',
        path: '/tmp/.wf/repo/jira/PROJ-123.md',
      },
      {
        action: 'fix',
        affectedRepositories: ['repo-a'],
        silent: true,
      }
    );

    expect(planStageService.createPlanArtifact).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        onProgress: undefined,
      })
    );
  });

  describe('plan outcome logging', () => {
    const ticket = { ticketKey: 'PROJ-123', content: '# PROJ-123', path: '/tmp/.wf/repo/jira/PROJ-123.md' };
    const planCorrelation = {
      repoName: 'repo',
      matches: [{
        summary: 'S', filename: '2026-07-01-abc12345-fix-plan.json', action: 'fix' as const, overlapScore: 0.34,
        sharedKeywords: [], matchSource: 'keyword' as const, sourceSnippets: [],
      }],
    };

    const buildAgent = async () => {
      const module = await Test.createTestingModule({
        providers: [
          PlannerAgent,
          {
            provide: CliPresenter,
            useValue: {
              stageHeader: jest.fn(), separator: jest.fn(), progress: jest.fn(),
              outcome: jest.fn(), detail: jest.fn(), summaryBlock: jest.fn(),
            },
          },
          {
            provide: PlanStageService,
            useValue: {
              createPlanArtifact: jest.fn().mockResolvedValue({
                plan: { action: 'fix', summary: 'Fix login', estimatedComplexity: 'medium', steps: [] },
                action: 'fix', path: '/tmp/.wf/repo/jira/PROJ-123-plan-fix.json', fromCache: false, planCorrelation,
              }),
            },
          },
        ],
      }).compile();
      return { agent: module.get(PlannerAgent), presenter: module.get(CliPresenter) };
    };

    it('prints correlation lines after Plan generated and before the summary block', async () => {
      const { agent, presenter } = await buildAgent();

      await agent.execute(ticket, { action: 'fix' });

      const progressCalls = (presenter.progress as jest.Mock).mock.calls;
      const headerIndex = progressCalls.findIndex(([line]) => line === 'Correlated prior plans (repo):');
      expect(headerIndex).toBeGreaterThanOrEqual(0);
      expect(progressCalls[headerIndex + 1][0])
        .toBe('  - 2026-07-01-abc12345-fix-plan.json [fix] overlap 0.34 / 1 (file paths and symbols)');
      const outcomeOrder = (presenter.outcome as jest.Mock).mock.calls
        .findIndex(([, message]) => message === 'Plan generated');
      expect((presenter.outcome as jest.Mock).mock.invocationCallOrder[outcomeOrder])
        .toBeLessThan((presenter.progress as jest.Mock).mock.invocationCallOrder[headerIndex]);
      expect((presenter.progress as jest.Mock).mock.invocationCallOrder[headerIndex])
        .toBeLessThan((presenter.summaryBlock as jest.Mock).mock.invocationCallOrder[0]);
    });

    it('warns with neutral wording when the artifact is regenerated', async () => {
      const { agent, presenter } = await buildAgent();

      await agent.execute(ticket, { action: 'fix', skipExisting: false });

      expect(presenter.outcome).toHaveBeenCalledWith(
        'warning', 'Regenerated plan artifact for PROJ-123; any existing artifact was replaced'
      );
    });
  });
});
