import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { ImplementerAgent } from './implementer.agent';
import { CliPresenter } from '../common/presentation/cli-presenter.service';
import { GitService } from '../integrations/git/git.service';
import { AiProviderError, ConfigurationError, ExecutionError, GitError, InvalidBranchNameError } from '../common/errors/app.error';
import type { StepVerificationSummary } from '../plan';
import { autopilotConfigSchema } from '../common/types/autopilot.schema';
import { warnIfImplementationIncomplete } from './implementation-completion/completion-guard';
import { appendToLogFile } from '../common/logger/log-file-writer';
import { AiService } from '../integrations/ai/ai.service';
import { StageAgentService } from '../integrations/ai/stage-agent.service';
import {
  PlanStepVerificationService, StepAssessmentExhaustedError, buildPlanStepVerificationPrompt,
} from '../agents/plan-step-verification.service';
import { StepSpecFidelityService } from '../agents/step-spec-fidelity.service';
import { FigmaStageService, UiDesignScreenshotsStageService } from '../review';
import { AnthropicAgentAdapter } from '../integrations/ai/adapters/anthropic-agent.adapter';
import { OpenAIAgentAdapter } from '../integrations/ai/adapters/openai-agent.adapter';
import type { ImplementBackendSelection, ImplementRunArtifact, PlanArtifact, TicketArtifact } from '../agents/interfaces';
import { isPhaseSatisfied } from '../agents/implementation-phases/phase-satisfaction';
import * as routing from '../integrations/ai/adapters/shared-routing';
import * as bashFileChanges from '../integrations/ai/adapters/bash-file-changes';
import { knownSkills, registerSkill } from '../skills/skill-registry';
import { isRepoResolvable } from '../agents/utils';
import { normalizeWfConfig } from '../config/wf-config-loader';
import * as detectRepoConventionsModule from '../common/utils/detect-repo-conventions';
import * as implementVerification from '../common/utils/implement-verification';
import * as verificationReport from '../integrations/ai/adapters/verification-report';
import { updatePlanArtifactManifestSourceBranch } from '../common/utils/plan-artifact';
import { PromptService } from '../common/presentation/prompt.service';
import { InvestigationService } from '../investigation';
import { createMockPromptService, resetMockPromptService } from '../common/testing/prompt-service';

const mockPromptService = createMockPromptService();
const createStepVerificationSummary = (overrides: Partial<StepVerificationSummary> = {}): StepVerificationSummary => ({
  rounds: 1, done: 1, pending: 0, unverifiable: 0, suppressed: 0,
  assessments: [{ index: 0, status: 'done' }], ...overrides,
});

const createMockChangeSignature = () => {
  let calls = 0;
  return jest.fn(async () => `signature-${calls++}`);
};

jest.mock('../common/logger/log-file-writer');
jest.mock('../agents/implementation-phases/phase-satisfaction');

jest.mock('../common/utils/plan-artifact', () => {
  const actual = jest.requireActual('../common/utils/plan-artifact');
  return { ...actual, updatePlanArtifactManifestSourceBranch: jest.fn() };
});

jest.mock('../agents/utils', () => {
  const actual = jest.requireActual('../agents/utils');
  return { ...actual, isRepoResolvable: jest.fn(() => true) };
});

jest.mock('../common/utils/post-pull-install', () => ({
  runPostPullDependencyInstall: jest.fn().mockResolvedValue(undefined),
}));

const createMockPresenter = () => ({
  stageHeader: jest.fn(),
  separator: jest.fn(),
  progress: jest.fn(),
  outcome: jest.fn(),
  detail: jest.fn(),
  summaryBlock: jest.fn(),
  note: jest.fn(),
  section: jest.fn(),
  accent: jest.fn(),
  blank: jest.fn(),
  printValue: jest.fn(),
  agentLine: jest.fn(),
  heading: jest.fn(),
  list: jest.fn(),
});

const printedMessages = (mockPresenter: ReturnType<typeof createMockPresenter>): string[] =>
  Object.entries(mockPresenter).flatMap(([method, fn]) =>
    (fn).mock.calls.map(call => String(['note', 'agentLine'].includes(method) ? call[1] : call[0])));

describe('ImplementerAgent', () => {
  let agent: ImplementerAgent;
  let gitService: jest.Mocked<GitService>;
  let aiService: jest.Mocked<AiService>;
  let presenter: ReturnType<typeof createMockPresenter>;
  let configService: ConfigService;
  let planStepVerificationService: { run: jest.MockedFunction<PlanStepVerificationService['run']>; logSkip: jest.Mock };
  let stepSpecFidelityService: { run: jest.Mock; verifyAll: jest.Mock };
  let mockIsRepoResolvable: jest.MockedFunction<typeof isRepoResolvable>;

  const ticketArtifact: TicketArtifact = {
    ticketKey: 'PROJ-1000',
    content: '# PROJ-1000: Fix build verification\n',
    path: '/tmp/.wf/repo-a/jira/PROJ-1000.md',
  };

  const buildPlan = (overrides?: Partial<PlanArtifact['plan']>): PlanArtifact => ({
    action: 'feature',
    path: '/tmp/.wf/repo-a/jira/PROJ-1000-plan-feature.json',
    plan: {
      action: 'feature',
      summary: 'Implement verification',
      steps: [{ description: 'Update source file' }],
      estimatedComplexity: 'medium',
      affectedFiles: ['repo-a/src/example.ts'],
      affectedRepositories: ['repo-a'],
      ...overrides,
    },
  });

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      providers: [
        { provide: PromptService, useValue: mockPromptService },
        ImplementerAgent,
        {
          provide: CliPresenter,
          useValue: createMockPresenter(),
        },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn().mockImplementation((key: string, fallback?: unknown) => {
              const values: Record<string, unknown> = {
                'git.branchPrefixMapping': {
                  feature: 'feature',
                  fix: 'bugfix',
                  investigate: 'chore',
                },
                'stages.implement.verificationConditions': {
                  policyFile: undefined,
                  scripts: {
                    formatWrite: 'yarn format:write',
                    formatCheck: 'yarn format:check',
                    lintFix: 'yarn lint:fix',
                    lint: 'yarn lint',
                    build: 'yarn build',
                  },
                },
                'stages.implement.provider': 'anthropic',
              };

              return key in values ? values[key] : fallback;
            }),
          },
        },
        {
          provide: GitService,
          useValue: {
            getCurrentBranch: jest.fn().mockResolvedValue('main'),
            createBranch: jest.fn().mockResolvedValue(undefined),
            getStatus: jest.fn().mockResolvedValue({
              isClean: () => true,
              modified: [],
              staged: [],
              deleted: [],
              renamed: [],
              conflicted: [],
              not_added: [],
              files: [],
            }),
            getBranchInfo: jest.fn().mockResolvedValue({
              current: 'main',
              all: ['main', 'develop'],
              development: 'develop',
              isClean: true,
              hasUncommittedChanges: false,
            }),
            detectDevelopmentBranches: jest.fn().mockReturnValue(['develop']),
            detectMainBranch: jest.fn().mockReturnValue('main'),
            hasUpstream: jest.fn().mockResolvedValue(true),
            checkoutBranch: jest.fn().mockResolvedValue(undefined),
            pull: jest.fn().mockResolvedValue(undefined),
            stashChanges: jest.fn().mockResolvedValue(undefined),
            stashPop: jest.fn().mockResolvedValue(undefined),
            checkIgnored: jest.fn().mockResolvedValue([]),
            getRecentCommits: jest.fn().mockResolvedValue([
              { hash: 'baseline-sha', message: 'baseline commit', author: 'tester', date: new Date('2024-01-01') },
            ]),
            resetSoftToCommit: jest.fn().mockResolvedValue(undefined),
            listCommitsInRange: jest.fn().mockResolvedValue([]),
            listCommitsWithTrailers: jest.fn().mockResolvedValue([]),
            getChangeSignature: createMockChangeSignature(),
          },
        },
        {
          provide: AiService,
          useValue: {
            generateFindings: jest.fn(),
          },
        },
        {
          provide: StageAgentService,
          useValue: {
            isEnabledForStage: jest.fn().mockReturnValue(false),
            chatTurn: jest.fn(),
            logResolvedStageTarget: jest.fn(),
            resolveTargetForStage: jest.fn().mockReturnValue({ provider: 'anthropic', model: 'claude-sonnet-4-6' }),
          },
        },
        {
          provide: InvestigationService,
          useValue: { run: jest.fn() },
        },
        {
          provide: PlanStepVerificationService,
          useValue: {
            run: jest.fn().mockImplementation(async (params: { refreshSteps?: () => Promise<unknown> }) => {
              await params.refreshSteps?.();
              return { sessionId: undefined, summary: undefined, extraPassCount: 0 };
            }),
            logSkip: jest.fn(),
          },
        },
        {
          provide: StepSpecFidelityService,
          useValue: {
            run: jest.fn().mockResolvedValue([]),
            verifyAll: jest.fn().mockResolvedValue({
              findingsPerStep: new Map(), failures: [], uncheckedStepIndices: [],
            }),
          },
        },
        {
          provide: FigmaStageService,
          useValue: {
            resolveIfEnabled: jest.fn().mockResolvedValue(undefined),
          },
        },
      ],
    }).compile();

    agent = module.get(ImplementerAgent);
    presenter = module.get(CliPresenter);
    gitService = module.get(GitService);
    aiService = module.get(AiService);
    configService = module.get(ConfigService);
    planStepVerificationService = module.get(PlanStepVerificationService);
    stepSpecFidelityService = module.get(StepSpecFidelityService);
    mockIsRepoResolvable = isRepoResolvable as jest.MockedFunction<typeof isRepoResolvable>;

    jest.spyOn(require('fs'), 'mkdirSync').mockImplementation(() => undefined as any);
    jest.spyOn(require('fs'), 'existsSync').mockImplementation((p: string) => {
      const s = String(p);
      // Allow planned file paths to pass the existence check while keeping
      // infrastructure files (verification manifests, .wf/, etc.) as non-existent.
      return s.startsWith('/tmp/repo-a/src/') || s.startsWith('/tmp/repo-a/docs/') || s.endsWith('/package.json');
    });
    jest.spyOn(require('fs'), 'readFileSync').mockImplementation((filePath: string) => {
      if (String(filePath).includes('package.json')) {
        return JSON.stringify({ scripts: {} });
      }
      throw new Error(`Unexpected read: ${filePath}`);
    });
    jest.spyOn(require('fs'), 'writeFileSync').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    resetMockPromptService(mockPromptService);
  });

  describe('shared verification contracts', () => {
    it('accepts backend selection and verification artifact shapes', () => {
      const mockBackendSelection: ImplementBackendSelection = {
        configured: 'anthropic-agent',
        selected: 'anthropic-agent',
        provider: 'anthropic',
      };
      const mockRunArtifact: ImplementRunArtifact = {
        ticketKey: 'PROJ-1000',
        repoDir: '/tmp/repo-a',
        backendConfigured: mockBackendSelection.configured,
        backendSelected: mockBackendSelection.selected,
        provider: mockBackendSelection.provider,
        verificationScripts: [{ id: 'lint', command: 'yarn lint' }],
        startedAt: new Date().toISOString(),
      };

      expect(mockBackendSelection.selected).toBe('anthropic-agent');
      expect(mockRunArtifact.backendConfigured).toBe('anthropic-agent');
    });
  });

  describe('single-repo boundary', () => {
    beforeEach(() => {
      jest.spyOn(console, 'log').mockImplementation(() => {});
    });

    it('fails when the plan spans multiple repositories', async () => {
      await expect(
        agent.execute(
          ticketArtifact,
          buildPlan({
            affectedFiles: ['repo-a/src/example.ts', 'repo-b/src/example.ts'],
            affectedRepositories: ['repo-a', 'repo-b'],
          }),
          {
            trackerName: 'jira',
            repoDir: '/tmp/repo-a',
          }
        )
      ).rejects.toThrow(
        'issue:implement only verifies a single repository. This plan affects multiple repositories: repo-a, repo-b. Use wf issue or run wf issue:implement separately per repository.'
      );
    });

    it('fails when affectedFiles include a different repo prefix than the selected repo', async () => {
      await expect(
        agent.execute(
          ticketArtifact,
          buildPlan({
            affectedFiles: ['repo-b/src/example.ts'],
            affectedRepositories: ['repo-a'],
          }),
          {
            trackerName: 'jira',
            repoDir: '/tmp/repo-a',
          }
        )
      ).rejects.toThrow(
        'issue:implement can only modify and verify files for repo-a. Found paths for other repositories: repo-b/src/example.ts. Use wf issue or run wf issue:implement separately per repository.'
      );
    });

    it('allowMultiRepoScope bypasses the multi-repo count guard', async () => {
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({ sessionId: undefined, verificationOutcomes: [] });

      await expect(
        agent.execute(
          ticketArtifact,
          buildPlan({
            affectedFiles: ['repo-a/src/example.ts', 'repo-b/src/example.ts'],
            affectedRepositories: ['repo-a', 'repo-b'],
          }),
          {
            trackerName: 'jira',
            repoDir: '/tmp/repo-a',
            allowMultiRepoScope: true,
          }
        )
      ).resolves.not.toThrow();
    });

    it('allowMultiRepoScope bypasses the offending-paths guard', async () => {
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({ sessionId: undefined, verificationOutcomes: [] });

      await expect(
        agent.execute(
          ticketArtifact,
          buildPlan({
            affectedFiles: ['repo-b/src/x.ts'],
            affectedRepositories: ['repo-a'],
          }),
          {
            trackerName: 'jira',
            repoDir: '/tmp/repo-a',
            allowMultiRepoScope: true,
          }
        )
      ).resolves.not.toThrow();
    });

    it('passes when non-existent repos reduce local count to one', async () => {
      mockIsRepoResolvable.mockImplementation(repo => repo === 'repo-a');
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({ sessionId: undefined, verificationOutcomes: [] });

      await expect(
        agent.execute(
          ticketArtifact,
          buildPlan({
            affectedFiles: ['repo-a/src/example.ts'],
            affectedRepositories: ['repo-a', 'nonexistent-repo'],
          }),
          {
            trackerName: 'jira',
            repoDir: '/tmp/repo-a',
          }
        )
      ).resolves.not.toThrow();
    });

    it('passes when affectedFiles reference an unresolvable repo prefix', async () => {
      mockIsRepoResolvable.mockImplementation(repo => repo === 'repo-a');
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({ sessionId: undefined, verificationOutcomes: [] });

      await expect(
        agent.execute(
          ticketArtifact,
          buildPlan({
            affectedFiles: ['repo-a/src/example.ts', 'nonexistent-repo/src/index.ts'],
            affectedRepositories: ['repo-a', 'nonexistent-repo'],
          }),
          {
            trackerName: 'jira',
            repoDir: '/tmp/repo-a',
          }
        )
      ).resolves.not.toThrow();
    });

    it('passes when all repos are non-existent (zero local repos)', async () => {
      mockIsRepoResolvable.mockReturnValue(false);
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({ sessionId: undefined, verificationOutcomes: [] });

      await expect(
        agent.execute(
          ticketArtifact,
          buildPlan({
            affectedFiles: ['nonexistent-a/src/a.ts', 'nonexistent-b/src/b.ts'],
            affectedRepositories: ['nonexistent-a', 'nonexistent-b'],
          }),
          {
            trackerName: 'jira',
            repoDir: '/tmp/repo-a',
          }
        )
      ).resolves.not.toThrow();
    });

    it('still fails when multiple repos exist locally without allowMultiRepoScope', async () => {
      mockIsRepoResolvable.mockReturnValue(true);

      await expect(
        agent.execute(
          ticketArtifact,
          buildPlan({
            affectedFiles: ['repo-a/src/example.ts', 'repo-b/src/example.ts'],
            affectedRepositories: ['repo-a', 'repo-b'],
          }),
          {
            trackerName: 'jira',
            repoDir: '/tmp/repo-a',
          }
        )
      ).rejects.toThrow('issue:implement only verifies a single repository');
    });
  });

  describe('GitHub ticket key branch names', () => {
    const defaultPattern = normalizeWfConfig({}).git.branchNamePattern;

    it.each(['Refactor', 'Add inline comments'])(
      'keeps owner/repo#N unsanitised and does not warn for the summary "%s"',
      summary => {
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

        const branchName = (agent as any).generateBranchName('acme/widgets#5', summary, 'fix', 'github', defaultPattern);

        expect(branchName).toMatch(/^bugfix\/acme\/widgets#5__[a-z-]+$/);
        expect(logSpy.mock.calls.map(call => call.join(' ')).join('\n')).not.toContain('does not match pattern');
      }
    );
  });

  describe('custom branch slug', () => {
    beforeEach(() => {
      jest.spyOn(console, 'log').mockImplementation(() => {});
    });

    it('uses the custom branch slug when provided for non-ticket execution contexts', async () => {
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({ sessionId: undefined, verificationOutcomes: [] });

      await agent.execute(ticketArtifact, buildPlan({ affectedFiles: [] }), {
        trackerName: 'jira',
        repoDir: '/tmp/repo-a',
        customBranchSlug: 'dummy-plan-1',
      });

      expect(gitService.createBranch).toHaveBeenCalledWith(
        'feature/dummy-plan-1',
        expect.objectContaining({ baseBranch: 'develop', cwd: '/tmp/repo-a' })
      );
    });

    it('records the resolved source branch onto the plan manifest', async () => {
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({ sessionId: undefined, verificationOutcomes: [] });
      const plan = buildPlan({ affectedFiles: [] });

      await agent.execute(ticketArtifact, plan, {
        trackerName: 'jira',
        repoDir: '/tmp/repo-a',
        customBranchSlug: 'dummy-plan-1',
      });

      expect(updatePlanArtifactManifestSourceBranch).toHaveBeenCalledWith(
        plan.path, 'develop', 'feature/dummy-plan-1'
      );
    });

    it('also records the source branch when reusing an already-checked-out branch', async () => {
      jest.spyOn(console, 'log').mockImplementation(() => {});
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({ sessionId: undefined, verificationOutcomes: [] });
      gitService.getCurrentBranch.mockResolvedValue('feature/dummy-plan-1');
      const plan = buildPlan({ affectedFiles: [] });

      await agent.execute(ticketArtifact, plan, {
        trackerName: 'jira',
        repoDir: '/tmp/repo-a',
        customBranchSlug: 'dummy-plan-1',
      });

      expect(gitService.createBranch).not.toHaveBeenCalled();
      expect(updatePlanArtifactManifestSourceBranch).toHaveBeenCalledWith(
        plan.path, 'develop', 'feature/dummy-plan-1'
      );
    });
  });

  describe('agent backend delegation', () => {
    beforeEach(() => {
      jest.spyOn(console, 'log').mockImplementation(() => {});
    });

    it('delegates to AnthropicAgentAdapter when provider is anthropic', async () => {
      const adapterSpy = jest
        .spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify')
        .mockResolvedValue({ sessionId: undefined, verificationOutcomes: [] });

      await agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
        trackerName: 'jira',
        repoDir: '/tmp/repo-a',
      });

      expect(adapterSpy).toHaveBeenCalledTimes(1);
    });

    it.each(['claude-cli', 'codex-cli', 'openai-agent', 'anthropic-agent'])(
      'builds the %s adapter with the presenter injected into ImplementerAgent',
      selected => {
        const adapter = (agent as any).createAdapter({ selected, configured: selected, provider: 'anthropic' });

        expect(adapter.presenter).toBe(presenter);
      },
    );

    it('builds the anthropic adapter with the presenter injected into ImplementerAgent', async () => {
      const adapterPresenters: unknown[] = [];
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockImplementation(async function (this: unknown) {
        adapterPresenters.push((this as { presenter: unknown }).presenter);
        return { sessionId: undefined, verificationOutcomes: [] };
      });

      await agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
        trackerName: 'jira',
        repoDir: '/tmp/repo-a',
      });

      expect(adapterPresenters).toEqual([presenter]);
    });

    it('logs the selected anthropic-agent backend', async () => {
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({ sessionId: undefined, verificationOutcomes: [] });

      const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

      await agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
        trackerName: 'jira',
        repoDir: '/tmp/repo-a',
      });

      const logCalls = printedMessages(presenter);
      expect(logCalls.some(message => message.includes('Implement backend: anthropic-agent'))).toBe(true);
    });

    it('includes verificationOutcomes from adapter in the returned ImplementerResult', async () => {
      const mockOutcomes = [
        { id: 'lint', command: 'yarn lint', policy: 'enforced' as const, status: 'passed' as const },
      ];
      jest
        .spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify')
        .mockResolvedValue({ sessionId: 'sess-abc', verificationOutcomes: mockOutcomes });

      const result = await agent.execute(
        ticketArtifact,
        buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true }
      );

      expect(result.type).toBe('implementation');
      if (result.type === 'implementation') {
        expect(result.verificationOutcomes).toEqual(mockOutcomes);
        expect(result.sessionId).toBe('sess-abc');
      }
    });

    it('fails fast when provider is unsupported', async () => {
      const module = await Test.createTestingModule({
        providers: [
          { provide: PromptService, useValue: mockPromptService },
          ImplementerAgent,
          {
            provide: CliPresenter,
            useValue: createMockPresenter(),
          },
          {
            provide: ConfigService,
            useValue: {
              get: jest.fn().mockImplementation((key: string, fallback?: unknown) => {
                if (key === 'stages.implement.provider') return 'google';
                if (key === 'ai.provider') return 'google';
                if (key === 'git.branchPrefixMapping')
                  return {
                    feature: 'feature',
                    fix: 'bugfix',
                    investigate: 'chore',
                  };
                if (key === 'stages.implement.verificationConditions') return undefined;
                return fallback;
              }),
            },
          },
          {
            provide: GitService,
            useValue: {
              getCurrentBranch: jest.fn().mockResolvedValue('main'),
              createBranch: jest.fn().mockResolvedValue(undefined),
              getStatus: jest.fn().mockResolvedValue({
                isClean: () => true,
                modified: [],
                staged: [],
                deleted: [],
                renamed: [],
                conflicted: [],
                not_added: [],
                files: [],
              }),
              getBranchInfo: jest.fn().mockResolvedValue({
                current: 'main',
                all: ['main', 'develop'],
                development: 'develop',
                isClean: true,
                hasUncommittedChanges: false,
              }),
              detectDevelopmentBranches: jest.fn().mockReturnValue(['develop']),
              detectMainBranch: jest.fn().mockReturnValue('main'),
              hasUpstream: jest.fn().mockResolvedValue(true),
              checkoutBranch: jest.fn().mockResolvedValue(undefined),
              pull: jest.fn().mockResolvedValue(undefined),
              stashChanges: jest.fn().mockResolvedValue(undefined),
              stashPop: jest.fn().mockResolvedValue(undefined),
              checkIgnored: jest.fn().mockResolvedValue([]),
              getRecentCommits: jest.fn().mockResolvedValue([
                { hash: 'baseline-sha', message: 'baseline commit', author: 'tester', date: new Date('2024-01-01') },
              ]),
              resetSoftToCommit: jest.fn().mockResolvedValue(undefined),
              listCommitsInRange: jest.fn().mockResolvedValue([]),
              listCommitsWithTrailers: jest.fn().mockResolvedValue([]),
              getChangeSignature: createMockChangeSignature(),
            },
          },
          {
            provide: AiService,
            useValue: {
              generateFindings: jest.fn(),
            },
          },
          {
            provide: StageAgentService,
            useValue: {
              isEnabledForStage: jest.fn().mockReturnValue(false),
              chatTurn: jest.fn(),
              logResolvedStageTarget: jest.fn(),
            },
          },
          {
            provide: PlanStepVerificationService,
            useValue: {
              run: jest.fn().mockResolvedValue({ sessionId: undefined, summary: undefined, extraPassCount: 0 }),
            },
          },
          {
            provide: StepSpecFidelityService,
            useValue: {
              run: jest.fn().mockResolvedValue([]),
              verifyAll: jest.fn().mockResolvedValue({
                findingsPerStep: new Map([[0, []]]),
                failures: [],
                uncheckedStepIndices: [],
              }),
            },
          },
          { provide: FigmaStageService, useValue: { resolveIfEnabled: jest.fn().mockResolvedValue(undefined) } },
          { provide: InvestigationService, useValue: { run: jest.fn() } },
        ],
      }).compile();

      const googleAgent = module.get(ImplementerAgent);

      await expect(
        googleAgent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
          trackerName: 'jira',
          repoDir: '/tmp/repo-a',
        })
      ).rejects.toThrow('Implement stage requires provider "anthropic" or "openai". Got "google".');
    });

    it('delegates to OpenAIAgentAdapter when provider is openai', async () => {
      const module = await Test.createTestingModule({
        providers: [
          { provide: PromptService, useValue: mockPromptService },
          ImplementerAgent,
          {
            provide: CliPresenter,
            useValue: createMockPresenter(),
          },
          {
            provide: ConfigService,
            useValue: {
              get: jest.fn().mockImplementation((key: string, fallback?: unknown) => {
                if (key === 'stages.implement.provider') return 'openai';
                if (key === 'ai.provider') return 'anthropic';
                if (key === 'git.branchPrefixMapping')
                  return {
                    feature: 'feature',
                    fix: 'bugfix',
                    investigate: 'chore',
                  };
                if (key === 'stages.implement.verificationConditions') return undefined;
                return fallback;
              }),
            },
          },
          {
            provide: GitService,
            useValue: {
              getCurrentBranch: jest.fn().mockResolvedValue('main'),
              createBranch: jest.fn().mockResolvedValue(undefined),
              getStatus: jest.fn().mockResolvedValue({
                isClean: () => true,
                modified: [],
                staged: [],
                deleted: [],
                renamed: [],
                conflicted: [],
                not_added: [],
                files: [],
              }),
              getBranchInfo: jest.fn().mockResolvedValue({
                current: 'main',
                all: ['main', 'develop'],
                development: 'develop',
                isClean: true,
                hasUncommittedChanges: false,
              }),
              detectDevelopmentBranches: jest.fn().mockReturnValue(['develop']),
              detectMainBranch: jest.fn().mockReturnValue('main'),
              hasUpstream: jest.fn().mockResolvedValue(true),
              checkoutBranch: jest.fn().mockResolvedValue(undefined),
              pull: jest.fn().mockResolvedValue(undefined),
              stashChanges: jest.fn().mockResolvedValue(undefined),
              stashPop: jest.fn().mockResolvedValue(undefined),
              checkIgnored: jest.fn().mockResolvedValue([]),
              getRecentCommits: jest.fn().mockResolvedValue([
                { hash: 'baseline-sha', message: 'baseline commit', author: 'tester', date: new Date('2024-01-01') },
              ]),
              resetSoftToCommit: jest.fn().mockResolvedValue(undefined),
              listCommitsInRange: jest.fn().mockResolvedValue([]),
              listCommitsWithTrailers: jest.fn().mockResolvedValue([]),
              getChangeSignature: createMockChangeSignature(),
            },
          },
          {
            provide: AiService,
            useValue: {
              generateFindings: jest.fn(),
            },
          },
          {
            provide: StageAgentService,
            useValue: {
              isEnabledForStage: jest.fn().mockReturnValue(false),
              chatTurn: jest.fn(),
              logResolvedStageTarget: jest.fn(),
            },
          },
          {
            provide: PlanStepVerificationService,
            useValue: {
              run: jest.fn().mockResolvedValue({ sessionId: undefined, summary: undefined, extraPassCount: 0 }),
            },
          },
          {
            provide: StepSpecFidelityService,
            useValue: {
              run: jest.fn().mockResolvedValue([]),
              verifyAll: jest.fn().mockResolvedValue({
                findingsPerStep: new Map([[0, []]]),
                failures: [],
                uncheckedStepIndices: [],
              }),
            },
          },
          { provide: FigmaStageService, useValue: { resolveIfEnabled: jest.fn().mockResolvedValue(undefined) } },
          { provide: InvestigationService, useValue: { run: jest.fn() } },
        ],
      }).compile();

      const openaiAgent = module.get(ImplementerAgent);
      const openaiAdapterSpy = jest
        .spyOn(OpenAIAgentAdapter.prototype, 'generateAndVerify')
        .mockResolvedValue({ sessionId: undefined, verificationOutcomes: [] });
      jest
        .spyOn(require('fs'), 'existsSync')
        .mockImplementation((p: string) => ['/tmp/repo-a/package.json', '/tmp/repo-a/src/example.ts'].includes(p));
      jest.spyOn(require('fs'), 'readFileSync').mockImplementation((p: string) => {
        if (p === '/tmp/repo-a/package.json') return JSON.stringify({ scripts: {} });
        return 'export const x = 0;\n';
      });
      jest.spyOn(require('fs'), 'mkdirSync').mockImplementation(() => undefined as any);
      jest.spyOn(require('fs'), 'writeFileSync').mockImplementation(() => undefined);

      const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

      await openaiAgent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
        trackerName: 'jira',
        repoDir: '/tmp/repo-a',
      });

      const logCalls = printedMessages(module.get(CliPresenter));
      expect(logCalls.some(message => message.includes('Implement backend: openai-agent'))).toBe(true);
      expect(openaiAdapterSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('hasChanges derivation', () => {
    const buildStatus = (files: Array<Record<string, string>>) => ({
      isClean: () => files.length === 0,
      modified: [], staged: [], deleted: [], renamed: [], conflicted: [], not_added: [], created: [],
      files, current: 'main', ahead: 0, behind: 0, tracking: 'origin/main',
    }) as any;

    const runImplement = async () => agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
      trackerName: 'jira',
      repoDir: '/tmp/repo-a',
      silent: true,
    });

    beforeEach(() => {
      jest.spyOn(console, 'log').mockImplementation(() => {});
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify')
        .mockResolvedValue({ sessionId: 'test', verificationOutcomes: [] });
    });

    it('reports hasChanges: true when the repo state differs from before the agent ran', async () => {
      gitService.getChangeSignature.mockResolvedValueOnce('before').mockResolvedValueOnce('after');

      const result = await runImplement();

      expect(gitService.getChangeSignature).toHaveBeenCalledTimes(2);
      expect(gitService.getChangeSignature).toHaveBeenCalledWith('/tmp/repo-a');
      expect(result.type === 'implementation' && result.hasChanges).toBe(true);
    });

    it('reports hasChanges: false when the agent changed nothing, even if the tree was already dirty', async () => {
      gitService.getStatus.mockResolvedValue(buildStatus([{ path: 'notes.txt', index: '?', working_dir: '?' }]));
      gitService.getChangeSignature.mockResolvedValue('unchanged');

      const result = await runImplement();

      expect(gitService.getChangeSignature).toHaveBeenCalledTimes(2);
      expect(result.type === 'implementation' && result.hasChanges).toBe(false);
    });

    it('reports hasChanges: true when the agent committed its work and left the tree clean', async () => {
      gitService.getStatus.mockResolvedValue(buildStatus([]));
      gitService.getChangeSignature.mockResolvedValueOnce('head-1').mockResolvedValueOnce('head-2');

      const result = await runImplement();

      expect(result.type === 'implementation' && result.hasChanges).toBe(true);
    });

    it('passes a getChangeSignature closure bound to options.repoDir to generateAndVerify', async () => {
      const adapterSpy = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify')
        .mockResolvedValue({ sessionId: 'test', verificationOutcomes: [] });
      gitService.getChangeSignature.mockResolvedValue('sig-1');

      await runImplement();
      const { getChangeSignature } = adapterSpy.mock.calls[0][0] as { getChangeSignature?: () => Promise<string> };
      gitService.getChangeSignature.mockClear();

      expect(getChangeSignature).toEqual(expect.any(Function));
      expect(await getChangeSignature?.()).toBe('sig-1');
      expect(gitService.getChangeSignature.mock.calls.at(-1)).toEqual(['/tmp/repo-a']);
    });

    it('passes one verificationSkipCache shared by every generateAndVerify call of a run', async () => {
      const adapterSpy = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify')
        .mockResolvedValue({ sessionId: 'sess-fallback', verificationOutcomes: [] })
        .mockResolvedValueOnce({ sessionId: 'sess-1', verificationOutcomes: [{ id: 'lint', command: 'lint', policy: 'enforced' as const, status: 'passed' as const }] })
        .mockResolvedValueOnce({ sessionId: 'sess-2', verificationOutcomes: [{ id: 'lint', command: 'lint', policy: 'enforced' as const, status: 'passed' as const }] });
      gitService.getChangeSignature.mockResolvedValue('sig-1');

      const twoPhasePlan = buildPlan({
        steps: ['a', 'b'].map(name => ({ description: `Update src/${name}.ts` })),
        affectedFiles: ['a', 'b'].map(name => `repo-a/src/${name}.ts`),
        phases: [
          { label: 'One', stepIndices: [0], filePaths: ['src/a.ts'], verifyAfter: ['yarn test a'] },
          { label: 'Two', stepIndices: [1], filePaths: ['src/b.ts'], verifyAfter: ['yarn test b'] },
        ],
      });

      await agent.execute(ticketArtifact, twoPhasePlan, {
        trackerName: 'jira',
        repoDir: '/tmp/repo-a',
        silent: true,
      });

      expect(adapterSpy.mock.calls).toHaveLength(2);
      const firstCache = (adapterSpy.mock.calls[0][0] as any).verificationSkipCache;
      expect(firstCache).toBeDefined();
      for (const call of adapterSpy.mock.calls) {
        expect((call[0] as any).verificationSkipCache).toBe(firstCache);
      }
    });

    it('creates a fresh verificationSkipCache for each execute run', async () => {
      const adapterSpy = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify')
        .mockResolvedValue({ sessionId: 'test', verificationOutcomes: [] });
      gitService.getChangeSignature.mockResolvedValue('sig-1');

      const plan = buildPlan({ affectedFiles: ['repo-a/src/example.ts'] });
      const options = { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true };

      await agent.execute(ticketArtifact, plan, options);
      const firstRunCache = (adapterSpy.mock.calls[0][0] as any).verificationSkipCache;

      adapterSpy.mockClear();
      await agent.execute(ticketArtifact, plan, options);
      const secondRunCache = (adapterSpy.mock.calls[0][0] as any).verificationSkipCache;

      expect(firstRunCache).toBeDefined();
      expect(secondRunCache).toBeDefined();
      expect(firstRunCache).not.toBe(secondRunCache);
    });
  });

  const phasedPlan = (): PlanArtifact => buildPlan({
    steps: [{ description: 'Update src/a.ts' }, { description: 'Update src/b.ts' }],
    affectedFiles: ['repo-a/src/a.ts', 'repo-a/src/b.ts'],
    phases: [
      { label: 'One', stepIndices: [0], filePaths: ['src/a.ts'], verifyAfter: ['yarn test a'] },
      { label: 'Two', stepIndices: [1], filePaths: ['src/b.ts'], verifyAfter: ['yarn test b'] },
    ],
    verification: { targeted: [
      { id: 'a', run: 'yarn test a', policy: 'enforced' },
      { id: 'b', run: 'yarn test b', policy: 'enforced' },
    ] },
  });
  const runOptions = { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true };

  describe('step fidelity prefetch', () => {
    beforeEach(() => {
      (appendToLogFile as jest.Mock).mockClear();
    });

    it('passes onVerificationStart callback to the adapter', async () => {
      gitService.getChangeSignature.mockResolvedValue('sig-1');
      const adapterSpy = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify')
        .mockResolvedValue({ sessionId: 'sess-1', verificationOutcomes: [] });

      const plan = buildPlan({
        steps: [
          { description: 'Step 1' },
          { description: 'Step 2' },
        ],
        affectedFiles: ['repo-a/src/example.ts'],
      });

      await agent.execute(ticketArtifact, plan, {
        trackerName: 'jira',
        repoDir: '/tmp/repo-a',
        silent: true,
      });

      const { onVerificationStart } = adapterSpy.mock.calls[0][0] as { onVerificationStart?: () => void };
      expect(onVerificationStart).toEqual(expect.any(Function));
    });

    it('creates a fresh prefetch for each execute run', async () => {
      gitService.getChangeSignature.mockResolvedValue('sig-1');
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify')
        .mockResolvedValue({ sessionId: 'sess-1', verificationOutcomes: [] });

      const plan = buildPlan({ affectedFiles: ['repo-a/src/example.ts'] });
      const options = { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true };

      const firstRunParams = (await agent.execute(ticketArtifact, plan, options), (agent as any).fidelityPrefetch);

      jest.clearAllMocks();

      const secondRunParams = (await agent.execute(ticketArtifact, plan, options), (agent as any).fidelityPrefetch);

      expect(firstRunParams).toBeDefined();
      expect(secondRunParams).toBeDefined();
      expect(firstRunParams).not.toBe(secondRunParams);
    });

    const verifyAllMock = () => (stepSpecFidelityService as any).verifyAll as jest.Mock;
    const stepTextsOf = (call: unknown[]) => (call[0] as { text: string }[]).map(step => step.text);
    const mockAdapterStartingVerification = (result: Record<string, unknown> = {}) =>
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify')
        .mockImplementation(async (params: any) => {
          await params.onVerificationStart?.();
          return { sessionId: 'sess-1', verificationOutcomes: [], ...result };
        });
    const mockStableSignatureAfterStart = () =>
      gitService.getChangeSignature.mockResolvedValueOnce('sig-baseline').mockResolvedValue('sig-start');

    it('reuses fidelity prefetch started during verification when the tree is unchanged', async () => {
      mockStableSignatureAfterStart();
      const adapterSpy = mockAdapterStartingVerification();

      const plan = buildPlan({ steps: [{ description: 'Step 1' }, { description: 'Step 2' }], affectedFiles: ['repo-a/src/example.ts'] });
      await agent.execute(ticketArtifact, plan, { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true });

      expect(adapterSpy.mock.calls).not.toHaveLength(0);
      expect(planStepVerificationService.run.mock.calls).toHaveLength(1);
      expect(verifyAllMock().mock.calls).toHaveLength(1);
      const verifyAllArgs = verifyAllMock().mock.calls[0];
      expect(verifyAllArgs[0]).toHaveLength(2);
      expect(verifyAllArgs[0][0].index).toBe(0);
      expect(verifyAllArgs[0][1].index).toBe(1);
      expect(verifyAllArgs[2].baseRef).toBe('baseline-sha');
      expect(gitService.getChangeSignature.mock.calls.length).toBeGreaterThanOrEqual(3);
      expect(gitService.getChangeSignature.mock.calls[0][0]).toBe('/tmp/repo-a');
      const logCalls = (appendToLogFile as jest.Mock).mock.calls;
      expect(logCalls).toContainEqual(['INFO', 'step-fidelity.prefetch reason=armed steps=2', 'step-verification']);
      expect(logCalls).toContainEqual([
        'INFO',
        expect.stringMatching(/^step-fidelity\.prefetch reason=verify-begin elapsedMs=\d+$/),
        'step-verification',
      ]);
    });

    it('runs verifyAll again when the change signature differs after the prefetch', async () => {
      const adapterSpy = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify')
        .mockImplementation(async (params: any) => {
          await params.onVerificationStart?.();
          return { sessionId: 'sess-1', verificationOutcomes: [] };
        });

      (stepSpecFidelityService as any).verifyAll.mockResolvedValue(
        { findingsPerStep: new Map(), failures: [], uncheckedStepIndices: [] },
      );

      const plan = buildPlan({ steps: [{ description: 'Step 1' }], affectedFiles: ['repo-a/src/example.ts'] });
      await agent.execute(ticketArtifact, plan, { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true });

      expect(adapterSpy.mock.calls).not.toHaveLength(0);
      expect((stepSpecFidelityService as any).verifyAll.mock.calls).toHaveLength(2);
      expect((stepSpecFidelityService as any).verifyAll.mock.calls[0][0]).toHaveLength(1);
      expect((stepSpecFidelityService as any).verifyAll.mock.calls[1][0]).toHaveLength(1);
    });

    it('a subset refresh ignores the prefetch', async () => {
      mockStableSignatureAfterStart();
      const adapterSpy = mockAdapterStartingVerification();
      planStepVerificationService.run.mockImplementationOnce(async (params: any) => {
        await params.refreshSteps([0]);
        return { sessionId: undefined, summary: undefined, extraPassCount: 0 };
      });

      const plan = buildPlan({ steps: [{ description: 'Step 1' }, { description: 'Step 2' }], affectedFiles: ['repo-a/src/example.ts'] });
      await agent.execute(ticketArtifact, plan, { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true });

      expect(adapterSpy.mock.calls).not.toHaveLength(0);
      expect(planStepVerificationService.run.mock.calls).toHaveLength(1);
      expect(verifyAllMock().mock.calls).toHaveLength(2);
      expect(verifyAllMock().mock.calls[0][0]).toHaveLength(2);
      expect(verifyAllMock().mock.calls[1][0]).toHaveLength(1);
      expect(verifyAllMock().mock.calls[1][0][0].index).toBe(0);
    });

    it('indexes the prefetch on assessed steps with additionalRepoDirs', async () => {
      mockStableSignatureAfterStart();
      const adapterSpy = mockAdapterStartingVerification();

      const plan = buildPlan({
        steps: [
          { description: 'Generic setup' },
          { description: 'repo-a/src/example.ts: change A' },
          { description: 'repo-a/src/example.ts: change B' },
        ],
        affectedFiles: ['repo-a/src/example.ts'],
      });
      await agent.execute(ticketArtifact, plan, {
        trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true, additionalRepoDirs: ['/tmp/repo-b'],
      });

      expect(adapterSpy.mock.calls).not.toHaveLength(0);
      expect(planStepVerificationService.run.mock.calls).toHaveLength(1);
      expect(verifyAllMock().mock.calls).toHaveLength(1);
      expect(verifyAllMock().mock.calls[0][0]).toHaveLength(2);
    });

    it('does not prefetch when verification will be skipped for low complexity', async () => {
      mockStableSignatureAfterStart();
      const adapterSpy = mockAdapterStartingVerification();

      const plan = buildPlan({ affectedFiles: ['repo-a/src/example.ts'], estimatedComplexity: 'low' });
      await agent.execute(ticketArtifact, plan, { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true });

      expect(adapterSpy.mock.calls).not.toHaveLength(0);
      expect(verifyAllMock().mock.calls).toHaveLength(0);
      expect((appendToLogFile as jest.Mock).mock.calls).toContainEqual([
        'INFO', 'step-fidelity.prefetch reason=not-armed skip=low-complexity', 'step-verification',
      ]);
    });

    it('scopes each phase prefetch to that phase', async () => {
      const adapterSpy = mockAdapterStartingVerification();

      await agent.execute(ticketArtifact, phasedPlan(), runOptions);

      expect(adapterSpy.mock.calls).toHaveLength(2);
      expect(planStepVerificationService.run.mock.calls).toHaveLength(2);
      const texts = verifyAllMock().mock.calls.map(stepTextsOf);
      expect(texts).not.toHaveLength(0);
      for (const stepTexts of texts) {
        expect([['Update src/a.ts'], ['Update src/b.ts']]).toContainEqual(stepTexts);
      }
      expect(texts).toContainEqual(['Update src/b.ts']);
    });

    const secondStepPlanProblem = { step: 2, reason: 'wrong helper', instead: 'used the shared helper' };
    const twoStepPlan = () => buildPlan({
      steps: [{ description: 'Step 1' }, { description: 'Step 2' }],
      affectedFiles: ['repo-a/src/example.ts'],
    });
    const expectAdapterGivenVerificationStart = (adapterSpy: jest.SpyInstance) => {
      const adapterArgs = adapterSpy.mock.calls[0][0] as { onVerificationStart?: () => void };
      expect(adapterArgs.onVerificationStart).toEqual(expect.any(Function));
    };
    const flushAsyncWork = async () => {
      for (let i = 0; i < 10; i += 1) await new Promise(resolve => setImmediate(resolve));
    };

    it('reuses the prefetch and re-verifies only reported steps', async () => {
      mockStableSignatureAfterStart();
      const adapterSpy = mockAdapterStartingVerification({ planProblems: [secondStepPlanProblem] });
      verifyAllMock()
        .mockResolvedValueOnce({
          findingsPerStep: new Map([
            [0, [{ severity: 'error', claim: 'prefetch-claim', deviation: 'prefetch-deviation' }]],
            [1, []],
          ]),
          failures: [],
          uncheckedStepIndices: [],
        })
        .mockResolvedValueOnce({
          findingsPerStep: new Map([
            [1, [{ severity: 'error', claim: 'rerun-claim', deviation: 'rerun-deviation' }]],
          ]),
          failures: [],
          uncheckedStepIndices: [],
        });
      let refreshed: Map<number, string> | undefined;
      planStepVerificationService.run.mockImplementationOnce(async (params: any) => {
        refreshed = await params.refreshSteps?.([0, 1]);
        return { sessionId: undefined, summary: undefined, extraPassCount: 0 };
      });

      await agent.execute(ticketArtifact, twoStepPlan(), { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true });

      expect(adapterSpy.mock.calls).not.toHaveLength(0);
      expectAdapterGivenVerificationStart(adapterSpy);
      expect(planStepVerificationService.run.mock.calls).toHaveLength(1);
      expect(refreshed?.get(0)).toContain('claim "prefetch-claim" — prefetch-deviation');
      expect(refreshed?.get(1)).toContain('claim "rerun-claim" — rerun-deviation');
      expect(verifyAllMock().mock.calls).toHaveLength(2);
      expect(verifyAllMock().mock.calls[0][0]).toHaveLength(2);
      const rerunSteps = verifyAllMock().mock.calls[1][0];
      expect(rerunSteps).toHaveLength(1);
      expect(rerunSteps[0].index).toBe(1);
      expect(rerunSteps[0].planProblem).toEqual({ reason: 'wrong helper', instead: 'used the shared helper' });
      const logCalls = (appendToLogFile as jest.Mock).mock.calls;
      expect(logCalls).toContainEqual([
        'INFO', 'step-fidelity.prefetch reason=partial-reuse reused=1 rerun=1', 'step-verification',
      ]);
    });

    it('drops a prefetched failure on a reported step during partial reuse', async () => {
      mockStableSignatureAfterStart();
      const adapterSpy = mockAdapterStartingVerification({ planProblems: [secondStepPlanProblem] });
      verifyAllMock()
        .mockResolvedValueOnce({
          findingsPerStep: new Map([[0, []], [1, []]]),
          failures: [{ category: 'provider', stepIndex: 1, cause: 'timeout' }],
          uncheckedStepIndices: [],
        })
        .mockResolvedValueOnce({
          findingsPerStep: new Map([[1, []]]),
          failures: [],
          uncheckedStepIndices: [],
        });
      planStepVerificationService.run.mockImplementationOnce(async (params: any) => {
        await params.refreshSteps?.([0, 1]);
        return { sessionId: undefined, summary: undefined, extraPassCount: 0 };
      });

      await agent.execute(ticketArtifact, twoStepPlan(), { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true });

      expect(adapterSpy.mock.calls).not.toHaveLength(0);
      expectAdapterGivenVerificationStart(adapterSpy);
      expect(verifyAllMock().mock.calls).toHaveLength(2);
      expect(verifyAllMock().mock.calls[1][0]).toHaveLength(1);
      expect(verifyAllMock().mock.calls[1][0][0].index).toBe(1);
      const logCalls = (appendToLogFile as jest.Mock).mock.calls;
      expect(logCalls).toContainEqual([
        'INFO', 'step-fidelity.prefetch reason=partial-reuse reused=1 rerun=1', 'step-verification',
      ]);
      expect(logCalls.filter(call => String(call[1]).includes('step-fidelity.degraded category=provider step=1')))
        .toHaveLength(0);
    });

    const failedDiffPrefetch = {
      findingsPerStep: new Map([[0, []], [1, []]]),
      failures: [{ category: 'diff', cause: 'git failed' }],
      uncheckedStepIndices: [],
    };
    const freshFidelityResult = {
      findingsPerStep: new Map([[0, []], [1, []]]),
      failures: [],
      uncheckedStepIndices: [],
    };
    const refreshAllSteps = () => planStepVerificationService.run.mockImplementationOnce(async (params: any) => {
      await params.refreshSteps?.([0, 1]);
      return { sessionId: undefined, summary: undefined, extraPassCount: 0 };
    });

    it('runs every step fresh when the prefetch failed to read the diff', async () => {
      mockStableSignatureAfterStart();
      const adapterSpy = mockAdapterStartingVerification({ planProblems: [secondStepPlanProblem] });
      verifyAllMock().mockResolvedValueOnce(failedDiffPrefetch).mockResolvedValueOnce(freshFidelityResult);
      refreshAllSteps();

      await agent.execute(ticketArtifact, twoStepPlan(), { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true });

      expect(adapterSpy.mock.calls).not.toHaveLength(0);
      expect(verifyAllMock().mock.calls).toHaveLength(2);
      expect(verifyAllMock().mock.calls[1][0].map((step: { index: number }) => step.index)).toEqual([0, 1]);
      const logCalls = (appendToLogFile as jest.Mock).mock.calls;
      expect(logCalls).toContainEqual([
        'INFO', 'step-fidelity.prefetch reason=discarded-global-failure', 'step-verification',
      ]);
      expect(logCalls.filter(call => String(call[1]).startsWith('step-fidelity.prefetch reason=partial-reuse')))
        .toHaveLength(0);
    });

    it('runs every step fresh when the prefetch failed to read the diff and no step was reported', async () => {
      mockStableSignatureAfterStart();
      const adapterSpy = mockAdapterStartingVerification();
      verifyAllMock().mockResolvedValueOnce(failedDiffPrefetch).mockResolvedValueOnce(freshFidelityResult);
      refreshAllSteps();

      await agent.execute(ticketArtifact, twoStepPlan(), { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true });

      expect(adapterSpy.mock.calls).not.toHaveLength(0);
      expect(verifyAllMock().mock.calls).toHaveLength(2);
      expect(verifyAllMock().mock.calls[1][0].map((step: { index: number }) => step.index)).toEqual([0, 1]);
      const logCalls = (appendToLogFile as jest.Mock).mock.calls;
      expect(logCalls).toContainEqual([
        'INFO', 'step-fidelity.prefetch reason=discarded-global-failure', 'step-verification',
      ]);
      expect(logCalls.filter(call => String(call[1]).startsWith('step-fidelity.prefetch reason=partial-reuse')))
        .toHaveLength(0);
    });

    it('returns the prefetch unchanged when it has a step failure and no reported steps', async () => {
      mockStableSignatureAfterStart();
      const adapterSpy = mockAdapterStartingVerification();
      verifyAllMock().mockResolvedValueOnce({
        findingsPerStep: new Map([[0, []], [1, []]]),
        failures: [{ category: 'provider', stepIndex: 1, cause: 'timeout' }],
        uncheckedStepIndices: [],
      });
      refreshAllSteps();

      await agent.execute(ticketArtifact, twoStepPlan(), { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true });

      expect(adapterSpy.mock.calls).not.toHaveLength(0);
      expectAdapterGivenVerificationStart(adapterSpy);
      expect(verifyAllMock().mock.calls).toHaveLength(1);
      expect(verifyAllMock().mock.calls[0][0]).toHaveLength(2);
      const logCalls = (appendToLogFile as jest.Mock).mock.calls;
      expect(logCalls).toContainEqual([
        'WARN', 'step-fidelity.degraded category=provider step=1 cause=timeout', 'step-verification',
      ]);
      expect(logCalls).toContainEqual(['INFO', 'step-fidelity.prefetch reason=used', 'step-verification']);
      expect(logCalls.filter(call => String(call[1]).startsWith('step-fidelity.prefetch reason=partial-reuse')))
        .toHaveLength(0);
    });

    it('falls back to a full run when the tree changes before the prefetch is taken', async () => {
      gitService.getChangeSignature
        .mockResolvedValueOnce('sig-base').mockResolvedValueOnce('sig-start').mockResolvedValue('sig-changed');
      const adapterSpy = mockAdapterStartingVerification({ planProblems: [secondStepPlanProblem] });

      await agent.execute(ticketArtifact, twoStepPlan(), { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true });

      expect(adapterSpy.mock.calls).not.toHaveLength(0);
      expectAdapterGivenVerificationStart(adapterSpy);
      expect(verifyAllMock().mock.calls).toHaveLength(2);
      expect(verifyAllMock().mock.calls[1][0]).toHaveLength(2);
      expect(verifyAllMock().mock.calls[1][0][1].planProblem).toEqual({
        reason: 'wrong helper', instead: 'used the shared helper',
      });
      expect((appendToLogFile as jest.Mock).mock.calls).toContainEqual([
        'INFO', 'step-fidelity.prefetch reason=discarded-signature-changed', 'step-verification',
      ]);
    });

    it('logs a failed prefetch start and still runs a full verification', async () => {
      mockStableSignatureAfterStart();
      verifyAllMock().mockImplementationOnce(() => {
        throw new Error('prefetch boom');
      });
      const adapterSpy = mockAdapterStartingVerification();

      await agent.execute(ticketArtifact, twoStepPlan(), { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true });

      const logCalls = (appendToLogFile as jest.Mock).mock.calls;
      expect(logCalls).toContainEqual([
        'INFO', 'step-fidelity.prefetch reason=failed error=prefetch boom', 'step-verification',
      ]);
      expect(logCalls).toContainEqual(['INFO', 'step-fidelity.prefetch reason=unavailable', 'step-verification']);
      expect(verifyAllMock().mock.calls).toHaveLength(2);
      expect(verifyAllMock().mock.calls[1][0]).toHaveLength(2);
      expect(adapterSpy.mock.calls).not.toHaveLength(0);
      expectAdapterGivenVerificationStart(adapterSpy);
    });

    it('does not overlap verifyAll calls when plan problems exist', async () => {
      mockStableSignatureAfterStart();
      const adapterSpy = mockAdapterStartingVerification({ planProblems: [secondStepPlanProblem] });
      const emptyResult = { findingsPerStep: new Map(), failures: [], uncheckedStepIndices: [] };
      let resolvePrefetch: (value: typeof emptyResult) => void = () => undefined;
      verifyAllMock().mockImplementationOnce(() => new Promise<typeof emptyResult>(resolve => {
        resolvePrefetch = resolve;
      }));

      const execution = agent.execute(
        ticketArtifact, twoStepPlan(), { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true },
      );
      await flushAsyncWork();

      expect(verifyAllMock().mock.calls).toHaveLength(1);

      resolvePrefetch(emptyResult);
      await execution;

      expect(adapterSpy.mock.calls).not.toHaveLength(0);
      expectAdapterGivenVerificationStart(adapterSpy);
      expect(verifyAllMock().mock.calls).toHaveLength(2);
      expect(verifyAllMock().mock.calls[1][0]).toHaveLength(1);
    });

    it('does not start a prefetch from a plan-step fix round', async () => {
      mockStableSignatureAfterStart();
      const adapterSpy = mockAdapterStartingVerification();
      planStepVerificationService.run.mockImplementationOnce(async (params: any) => {
        await params.refreshSteps([0, 1]);
        await params.runFixRound('fix prompt', 'sess-1');
        await params.refreshSteps([1]);
        return { sessionId: undefined, summary: undefined, extraPassCount: 0 };
      });

      const plan = buildPlan({
        steps: [{ description: 'Step 1' }, { description: 'Step 2' }],
        affectedFiles: ['repo-a/src/example.ts'],
      });

      await agent.execute(ticketArtifact, plan, { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true });

      expect(adapterSpy.mock.calls).toHaveLength(2);
      expect((adapterSpy.mock.calls[1][0] as any).onVerificationStart).toBeUndefined();
      expect(verifyAllMock().mock.calls).toHaveLength(2);
      expect(verifyAllMock().mock.calls[0][0]).toHaveLength(2);
      expect(verifyAllMock().mock.calls[1][0]).toHaveLength(1);
      expect(verifyAllMock().mock.calls[1][0][0].index).toBe(1);
    });

    it('does not launch the prefetch when the tree is unchanged at verification start', async () => {
      gitService.getChangeSignature.mockResolvedValue('sig-1');
      const adapterSpy = mockAdapterStartingVerification();

      const plan = buildPlan({ affectedFiles: ['repo-a/src/example.ts'] });
      await agent.execute(ticketArtifact, plan, { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true });

      expect(adapterSpy.mock.calls).not.toHaveLength(0);
      expect(verifyAllMock().mock.calls).toHaveLength(0);
    });

    it('logs generic-steps-excluded once per backend run', async () => {
      mockStableSignatureAfterStart();
      const adapterSpy = mockAdapterStartingVerification();

      const plan = buildPlan({
        steps: [
          { description: 'Generic setup' },
          { description: 'repo-a/src/example.ts: change A' },
          { description: 'repo-a/src/example.ts: change B' },
        ],
        affectedFiles: ['repo-a/src/example.ts'],
      });
      await agent.execute(ticketArtifact, plan, {
        trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true, additionalRepoDirs: ['/tmp/repo-b'],
      });

      expect(adapterSpy.mock.calls).not.toHaveLength(0);
      const genericStepsExcludedCalls = (appendToLogFile as jest.Mock).mock.calls.filter(
        call => call[0] === 'INFO' && (call[1] as string).includes('step-verify.generic-steps-excluded'),
      );
      expect(genericStepsExcludedCalls).toHaveLength(1);
    });

    it('logs the assessor backend once per backend run', async () => {
      mockStableSignatureAfterStart();
      const adapterSpy = mockAdapterStartingVerification();
      const mockConfig = (values: Record<string, unknown>): void => {
        ((agent as any).configService.get as jest.Mock).mockImplementation((key: string, fallback?: unknown) => {
          if (key === 'git.branchPrefixMapping') return { feature: 'feature', fix: 'bugfix', investigate: 'chore' };
          return key in values ? values[key] : fallback;
        });
      };
      mockConfig({ 'stages.implement.planStepVerification': { model: 'claude-haiku-4-5-20251001' } });

      const plan = buildPlan({ affectedFiles: ['repo-a/src/example.ts'] });
      await agent.execute(ticketArtifact, plan, { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true });

      expect(adapterSpy.mock.calls).not.toHaveLength(0);
      const assessorBackendCalls = (appendToLogFile as jest.Mock).mock.calls.filter(
        call => call[0] === 'INFO' && (call[1] as string).includes('plan-step-verification.assessor-backend'),
      );
      expect(assessorBackendCalls).toHaveLength(1);
    });
  });

  describe('commit policy enforcement', () => {
    beforeEach(() => {
      jest.spyOn(console, 'log').mockImplementation(() => {});
    });

    it('includes both repo conventions and commit-policy text in conventionsSection', async () => {
      jest.spyOn(detectRepoConventionsModule, 'formatRepoConventionsPromptSection')
        .mockReturnValue('Repository conventions (repo-a):\n- Language: typescript');
      const adapterSpy = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify')
        .mockResolvedValue({ sessionId: undefined, verificationOutcomes: [] });

      await agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
        trackerName: 'jira',
        repoDir: '/tmp/repo-a',
        silent: true,
      });

      const call = adapterSpy.mock.calls[0][0];
      expect(call.conventionsSection).toContain('Repository conventions (repo-a):');
      expect(call.conventionsSection).toContain('Commit policy:');
    });

    it('still injects the commit-policy text when repo conventions formatting is empty', async () => {
      jest.spyOn(detectRepoConventionsModule, 'formatRepoConventionsPromptSection').mockReturnValue('');
      const adapterSpy = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify')
        .mockResolvedValue({ sessionId: undefined, verificationOutcomes: [] });

      await agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
        trackerName: 'jira',
        repoDir: '/tmp/repo-a',
        silent: true,
      });

      const call = adapterSpy.mock.calls[0][0];
      expect(call.conventionsSection).toContain('Commit policy:');
    });

    it('rewinds commits via resetSoftToCommit when high complexity and HEAD moved', async () => {
      gitService.getRecentCommits
        .mockResolvedValueOnce([{ hash: 'baseline-sha', message: 'baseline', author: 'a', date: new Date('2024-01-01') }])
        .mockResolvedValueOnce([{ hash: 'new-sha', message: 'Agent commit', author: 'a', date: new Date('2024-01-02') }]);
      gitService.listCommitsInRange.mockImplementation(async (opts: { mergesOnly?: boolean }) =>
        opts.mergesOnly ? [] : [{ hash: 'new-sha', subject: 'Agent commit' }]);
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify')
        .mockResolvedValue({ sessionId: undefined, verificationOutcomes: [] });

      await agent.execute(ticketArtifact, buildPlan({
        affectedFiles: ['repo-a/src/example.ts'], estimatedComplexity: 'high',
      }), {
        trackerName: 'jira',
        repoDir: '/tmp/repo-a',
        silent: true,
        noBranch: true,
      });

      expect(gitService.resetSoftToCommit).toHaveBeenCalledWith('baseline-sha', '/tmp/repo-a');
    });

    it('does not rewind when complexity is low even though HEAD moved', async () => {
      gitService.getRecentCommits
        .mockResolvedValueOnce([{ hash: 'baseline-sha', message: 'baseline', author: 'a', date: new Date('2024-01-01') }])
        .mockResolvedValueOnce([{ hash: 'new-sha', message: 'agent commit', author: 'a', date: new Date('2024-01-02') }]);
      gitService.listCommitsInRange.mockResolvedValue([{ hash: 'new-sha', subject: 'Feat: Add thing' }]);
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify')
        .mockResolvedValue({ sessionId: undefined, verificationOutcomes: [] });

      await agent.execute(ticketArtifact, buildPlan({
        affectedFiles: ['repo-a/src/example.ts'], estimatedComplexity: 'low',
      }), {
        trackerName: 'jira',
        repoDir: '/tmp/repo-a',
        silent: true,
      });

      expect(gitService.resetSoftToCommit).not.toHaveBeenCalled();
    });

    it('does not rewind when HEAD is unchanged', async () => {
      gitService.getRecentCommits.mockResolvedValue([
        { hash: 'baseline-sha', message: 'baseline', author: 'a', date: new Date('2024-01-01') },
      ]);
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify')
        .mockResolvedValue({ sessionId: undefined, verificationOutcomes: [] });

      await agent.execute(ticketArtifact, buildPlan({
        affectedFiles: ['repo-a/src/example.ts'], estimatedComplexity: 'medium',
      }), {
        trackerName: 'jira',
        repoDir: '/tmp/repo-a',
        silent: true,
      });

      expect(gitService.resetSoftToCommit).not.toHaveBeenCalled();
    });

    it('does not rewind and does not crash when baseline lookup throws', async () => {
      gitService.getRecentCommits.mockRejectedValueOnce(new Error('no commits yet'));
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify')
        .mockResolvedValue({ sessionId: undefined, verificationOutcomes: [] });

      await expect(agent.execute(ticketArtifact, buildPlan({
        affectedFiles: ['repo-a/src/example.ts'], estimatedComplexity: 'medium',
      }), {
        trackerName: 'jira',
        repoDir: '/tmp/repo-a',
        silent: true,
      })).resolves.toBeDefined();

      expect(gitService.resetSoftToCommit).not.toHaveBeenCalled();
    });

    it('does not rewind and warns when the branch changed during implementation', async () => {
      let branchCallCount = 0;
      gitService.getCurrentBranch.mockImplementation(async () => {
        branchCallCount += 1;
        // First call is the pre-run branch snapshot taken by the branch
        // workflow itself, and the second is the commit-policy baseline —
        // both happen before the agent runs, so both report 'main'. Any
        // call after that is the post-run enforcement check, which should
        // observe the branch switch.
        return branchCallCount <= 2 ? 'main' : 'some-other-branch';
      });
      gitService.getRecentCommits
        .mockResolvedValueOnce([{ hash: 'baseline-sha', message: 'baseline', author: 'a', date: new Date('2024-01-01') }])
        .mockResolvedValueOnce([{ hash: 'new-sha', message: 'agent commit', author: 'a', date: new Date('2024-01-02') }]);
      const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify')
        .mockResolvedValue({ sessionId: undefined, verificationOutcomes: [] });

      await agent.execute(ticketArtifact, buildPlan({
        affectedFiles: ['repo-a/src/example.ts'], estimatedComplexity: 'high',
      }), {
        trackerName: 'jira',
        repoDir: '/tmp/repo-a',
        silent: true,
        noBranch: true,
      });

      expect(gitService.resetSoftToCommit).not.toHaveBeenCalled();
      const logCalls = printedMessages(presenter);
      expect(logCalls.some(msg => msg.includes('branch changed'))).toBe(true);
    });

    it('does not rewind and warns when merge commits are present in the range', async () => {
      gitService.getRecentCommits
        .mockResolvedValueOnce([{ hash: 'baseline-sha', message: 'baseline', author: 'a', date: new Date('2024-01-01') }])
        .mockResolvedValueOnce([{ hash: 'new-sha', message: 'agent commit', author: 'a', date: new Date('2024-01-02') }]);
      gitService.listCommitsInRange.mockResolvedValueOnce([{ hash: 'merge-sha', subject: 'Merge branch x' }]);
      const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify')
        .mockResolvedValue({ sessionId: undefined, verificationOutcomes: [] });

      await agent.execute(ticketArtifact, buildPlan({
        affectedFiles: ['repo-a/src/example.ts'], estimatedComplexity: 'high',
      }), {
        trackerName: 'jira',
        repoDir: '/tmp/repo-a',
        silent: true,
      });

      expect(gitService.resetSoftToCommit).not.toHaveBeenCalled();
      const logCalls = printedMessages(presenter);
      expect(logCalls.some(msg => msg.includes('merge commits'))).toBe(true);
    });

    it('does not rewind and warns when commits are already pushed upstream', async () => {
      gitService.getRecentCommits
        .mockResolvedValueOnce([{ hash: 'baseline-sha', message: 'baseline', author: 'a', date: new Date('2024-01-01') }])
        .mockResolvedValueOnce([{ hash: 'new-sha', message: 'agent commit', author: 'a', date: new Date('2024-01-02') }]);
      gitService.hasUpstream.mockResolvedValue(true);
      gitService.listCommitsInRange.mockImplementation(async (opts: { from: string; mergesOnly?: boolean }) => {
        if (opts.mergesOnly) return [];
        if (opts.from === 'baseline-sha') return [{ hash: 'new-sha', subject: 'agent commit' }];
        return [];
      });
      const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify')
        .mockResolvedValue({ sessionId: undefined, verificationOutcomes: [] });

      await agent.execute(ticketArtifact, buildPlan({
        affectedFiles: ['repo-a/src/example.ts'], estimatedComplexity: 'medium',
      }), {
        trackerName: 'jira',
        repoDir: '/tmp/repo-a',
        silent: true,
      });

      expect(gitService.resetSoftToCommit).not.toHaveBeenCalled();
      const logCalls = printedMessages(presenter);
      expect(logCalls.some(msg => msg.includes('already pushed'))).toBe(true);
    });

    it('reports hasChanges: true after a rewind, so review is not skipped', async () => {
      gitService.getRecentCommits
        .mockResolvedValueOnce([{ hash: 'baseline-sha', message: 'baseline', author: 'a', date: new Date('2024-01-01') }])
        .mockResolvedValueOnce([{ hash: 'new-sha', message: 'agent commit', author: 'a', date: new Date('2024-01-02') }]);
      gitService.listCommitsInRange.mockImplementation(async (opts: { mergesOnly?: boolean }) =>
        opts.mergesOnly ? [] : [{ hash: 'new-sha', subject: 'agent commit' }]);
      gitService.getStatus.mockResolvedValue({
        isClean: () => false,
        modified: [],
        staged: ['src/a.ts'],
        deleted: [],
        renamed: [],
        conflicted: [],
        not_added: [],
        files: [{ path: 'src/a.ts', index: 'M', working_dir: ' ' }],
      } as any);
      gitService.getChangeSignature.mockResolvedValueOnce('before-run').mockResolvedValueOnce('after-rewind');
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify')
        .mockResolvedValue({ sessionId: undefined, verificationOutcomes: [] });

      const result = await agent.execute(ticketArtifact, buildPlan({
        affectedFiles: ['repo-a/src/example.ts'], estimatedComplexity: 'medium',
      }), {
        trackerName: 'jira',
        repoDir: '/tmp/repo-a',
        silent: true,
        noBranch: true,
      });

      expect(gitService.resetSoftToCommit).toHaveBeenCalledWith('baseline-sha', '/tmp/repo-a');
      expect(result.type).toBe('implementation');
      if (result.type === 'implementation') {
        expect(result.hasChanges).toBe(true);
      }
    });

    it('runs enforceCommitPolicy and then re-throws when the adapter throws', async () => {
      gitService.getRecentCommits
        .mockResolvedValueOnce([{ hash: 'baseline-sha', message: 'baseline', author: 'a', date: new Date('2024-01-01') }])
        .mockResolvedValueOnce([{ hash: 'new-sha', message: 'agent commit', author: 'a', date: new Date('2024-01-02') }]);
      gitService.listCommitsInRange.mockImplementation(async (opts: { mergesOnly?: boolean }) =>
        opts.mergesOnly ? [] : [{ hash: 'new-sha', subject: 'agent commit' }]);
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify')
        .mockRejectedValue(new Error('API rate limit'));

      await expect(agent.execute(ticketArtifact, buildPlan({
        affectedFiles: ['repo-a/src/example.ts'], estimatedComplexity: 'medium',
      }), {
        trackerName: 'jira',
        repoDir: '/tmp/repo-a',
        silent: true,
        noBranch: true,
      })).rejects.toThrow('API rate limit');

      expect(gitService.resetSoftToCommit).toHaveBeenCalledWith('baseline-sha', '/tmp/repo-a');
    });

    it('reports a non-Error adapter rejection as a non-Error failure after enforcing the commit policy', async () => {
      gitService.getRecentCommits
        .mockResolvedValueOnce([{ hash: 'baseline-sha', message: 'baseline', author: 'a', date: new Date('2024-01-01') }])
        .mockResolvedValueOnce([{ hash: 'new-sha', message: 'agent commit', author: 'a', date: new Date('2024-01-02') }]);
      gitService.listCommitsInRange.mockImplementation(async (opts: { mergesOnly?: boolean }) =>
        opts.mergesOnly ? [] : [{ hash: 'new-sha', subject: 'agent commit' }]);
      const generateAndVerify = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify')
        .mockRejectedValue(undefined);

      await expect(agent.execute(ticketArtifact, buildPlan({
        affectedFiles: ['repo-a/src/example.ts'], estimatedComplexity: 'medium',
      }), {
        trackerName: 'jira',
        repoDir: '/tmp/repo-a',
        silent: true,
        noBranch: true,
      })).rejects.toThrow('adapter failed with non-Error value');

      expect(generateAndVerify.mock.calls).toHaveLength(1);
      expect(gitService.resetSoftToCommit.mock.calls[0]).toEqual(['baseline-sha', '/tmp/repo-a']);
    });

    it('does not crash and skips rewind when a git safety check throws during enforcement', async () => {
      gitService.getRecentCommits
        .mockResolvedValueOnce([{ hash: 'baseline-sha', message: 'baseline', author: 'a', date: new Date('2024-01-01') }])
        .mockResolvedValueOnce([{ hash: 'new-sha', message: 'agent commit', author: 'a', date: new Date('2024-01-02') }]);
      gitService.listCommitsInRange.mockRejectedValue(new Error('fatal: shallow repository'));
      const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify')
        .mockResolvedValue({ sessionId: undefined, verificationOutcomes: [] });

      await expect(agent.execute(ticketArtifact, buildPlan({
        affectedFiles: ['repo-a/src/example.ts'], estimatedComplexity: 'medium',
      }), {
        trackerName: 'jira',
        repoDir: '/tmp/repo-a',
        silent: true,
        noBranch: true,
      })).resolves.toBeDefined();

      expect(gitService.resetSoftToCommit).not.toHaveBeenCalled();
      const logCalls = printedMessages(presenter);
      expect(logCalls.some(msg => msg.includes('git safety check failed'))).toBe(true);
    });
  });

  describe('enforceCommitSubjectRule (low-complexity backstop)', () => {
    beforeEach(() => {
      jest.spyOn(console, 'log').mockImplementation(() => {});
    });

    it('rewinds when a low-complexity commit has a lowercase subject', async () => {
      gitService.getRecentCommits
        .mockResolvedValueOnce([{ hash: 'base-sha', message: 'base', author: 'a', date: new Date('2024-01-01') }])
        .mockResolvedValueOnce([{ hash: 'new-sha', message: 'raw commit', author: 'a', date: new Date('2024-01-02') }]);
      gitService.listCommitsInRange.mockImplementation(async (opts: { mergesOnly?: boolean }) =>
        opts.mergesOnly ? [] : [{ hash: 'new-sha', subject: 'feat: add thing' }]);
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify')
        .mockResolvedValue({ sessionId: undefined, verificationOutcomes: [] });

      await agent.execute(ticketArtifact, buildPlan({
        affectedFiles: ['repo-a/src/example.ts'], estimatedComplexity: 'low',
      }), { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true });

      expect(gitService.resetSoftToCommit).toHaveBeenCalledWith('base-sha', '/tmp/repo-a');
    });

    it('does not rewind when a low-complexity commit has an uppercase subject', async () => {
      gitService.getRecentCommits
        .mockResolvedValueOnce([{ hash: 'base-sha', message: 'base', author: 'a', date: new Date('2024-01-01') }])
        .mockResolvedValueOnce([{ hash: 'new-sha', message: 'raw commit', author: 'a', date: new Date('2024-01-02') }]);
      gitService.listCommitsInRange.mockImplementation(async (opts: { mergesOnly?: boolean }) =>
        opts.mergesOnly ? [] : [{ hash: 'new-sha', subject: 'feat: Add thing' }]);
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify')
        .mockResolvedValue({ sessionId: undefined, verificationOutcomes: [] });

      await agent.execute(ticketArtifact, buildPlan({
        affectedFiles: ['repo-a/src/example.ts'], estimatedComplexity: 'low',
      }), { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true });

      expect(gitService.resetSoftToCommit).not.toHaveBeenCalled();
    });

    it('skips rewind when branch changed, even for a lowercase low-complexity subject', async () => {
      let branchCallCount = 0;
      gitService.getCurrentBranch.mockImplementation(async () => {
        branchCallCount += 1;
        return branchCallCount <= 2 ? 'main' : 'some-other-branch';
      });
      gitService.getRecentCommits
        .mockResolvedValueOnce([{ hash: 'base-sha', message: 'base', author: 'a', date: new Date('2024-01-01') }])
        .mockResolvedValueOnce([{ hash: 'new-sha', message: 'raw commit', author: 'a', date: new Date('2024-01-02') }]);
      gitService.listCommitsInRange.mockImplementation(async (opts: { mergesOnly?: boolean }) =>
        opts.mergesOnly ? [] : [{ hash: 'new-sha', subject: 'feat: add thing' }]);
      const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify')
        .mockResolvedValue({ sessionId: undefined, verificationOutcomes: [] });

      await agent.execute(ticketArtifact, buildPlan({
        affectedFiles: ['repo-a/src/example.ts'], estimatedComplexity: 'low',
      }), { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true, noBranch: true });

      expect(gitService.resetSoftToCommit).not.toHaveBeenCalled();
      const logCalls = printedMessages(presenter);
      expect(logCalls.some(msg => msg.includes('branch changed'))).toBe(true);
    });

    it('does not crash when listCommitsInRange throws during the subject rule check', async () => {
      gitService.getRecentCommits
        .mockResolvedValueOnce([{ hash: 'base-sha', message: 'base', author: 'a', date: new Date('2024-01-01') }])
        .mockResolvedValueOnce([{ hash: 'new-sha', message: 'raw commit', author: 'a', date: new Date('2024-01-02') }]);
      gitService.listCommitsInRange.mockRejectedValue(new Error('git error'));
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify')
        .mockResolvedValue({ sessionId: undefined, verificationOutcomes: [] });

      await expect(agent.execute(ticketArtifact, buildPlan({
        affectedFiles: ['repo-a/src/example.ts'], estimatedComplexity: 'low',
      }), { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true })).resolves.toBeDefined();

      expect(gitService.resetSoftToCommit).not.toHaveBeenCalled();
    });
  });

  describe('enforceCommitTrailerRule (low-complexity backstop)', () => {
    const runLowComplexity = () => agent.execute(ticketArtifact, buildPlan({
      affectedFiles: ['repo-a/src/example.ts'], estimatedComplexity: 'low',
    }), { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true });

    beforeEach(() => {
      jest.spyOn(console, 'log').mockImplementation(() => {});
      gitService.getRecentCommits
        .mockResolvedValueOnce([{ hash: 'base-sha', message: 'base', author: 'a', date: new Date('2024-01-01') }])
        .mockResolvedValueOnce([{ hash: 'new-sha', message: 'raw commit', author: 'a', date: new Date('2024-01-02') }]);
      gitService.listCommitsInRange.mockImplementation(async (opts: { mergesOnly?: boolean }) =>
        opts.mergesOnly ? [] : [{ hash: 'new-sha', subject: 'feat: Add thing' }]);
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify')
        .mockResolvedValue({ sessionId: undefined, verificationOutcomes: [] });
    });

    it('rewinds when a low-complexity commit carries a trailer', async () => {
      gitService.listCommitsWithTrailers.mockResolvedValue([{ hash: 'new-sha', subject: 'feat: Add thing' }]);

      await runLowComplexity();

      expect(gitService.resetSoftToCommit).toHaveBeenCalledWith('base-sha', '/tmp/repo-a');
      expect(printedMessages(presenter).some(msg => msg.includes('trailer'))).toBe(true);
    });

    it('does not rewind when no low-complexity commit carries a trailer', async () => {
      gitService.listCommitsWithTrailers.mockResolvedValue([]);

      await runLowComplexity();

      expect(gitService.resetSoftToCommit).not.toHaveBeenCalled();
    });

    it('does not crash when listing trailers throws', async () => {
      gitService.listCommitsWithTrailers.mockRejectedValue(new Error('git error'));

      await expect(runLowComplexity()).resolves.toBeDefined();

      expect(gitService.resetSoftToCommit).not.toHaveBeenCalled();
    });
  });

  describe('branch workflow', () => {
    beforeEach(() => {
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({ sessionId: undefined, verificationOutcomes: [] });
      jest.spyOn(console, 'log').mockImplementation(() => {});
    });

    afterEach(() => {
      jest.clearAllMocks();
    });

    it('auto-stashes when working tree is dirty in silent mode', async () => {
      gitService.getStatus.mockResolvedValue({
        isClean: () => false,
        modified: ['src/example.ts'],
        staged: [],
        deleted: [],
        renamed: [],
        conflicted: [],
        not_added: [],
        files: [],
      } as any);

      await agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
        trackerName: 'jira',
        repoDir: '/tmp/repo-a',
        silent: true,
      });

      expect(gitService.stashChanges).toHaveBeenCalledWith(expect.any(String), '/tmp/repo-a');
      expect(gitService.stashPop).toHaveBeenCalledWith('/tmp/repo-a');
    });

    it('throws when working tree has unresolved merge conflicts', async () => {
      gitService.getStatus.mockResolvedValue({
        isClean: () => false,
        modified: [],
        staged: [],
        deleted: [],
        renamed: [],
        conflicted: ['.gitignore'],
        not_added: [],
        files: [],
      } as any);

      await expect(
        agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
          trackerName: 'jira',
          repoDir: '/tmp/repo-a',
          silent: true,
        })
      ).rejects.toThrow('unresolved merge conflicts');

      expect(gitService.stashChanges).not.toHaveBeenCalled();
    });

    it('skips stash when only untracked files are present', async () => {
      gitService.getStatus.mockResolvedValue({
        isClean: () => false,
        modified: [],
        staged: [],
        deleted: [],
        renamed: [],
        conflicted: [],
        not_added: ['.wf/state/session.json'],
        files: [],
      } as any);

      await agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
        trackerName: 'jira',
        repoDir: '/tmp/repo-a',
        silent: true,
      });

      expect(gitService.stashChanges).not.toHaveBeenCalled();
      expect(gitService.stashPop).not.toHaveBeenCalled();
    });

    it('skips stash when working tree is clean', async () => {
      await agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
        trackerName: 'jira',
        repoDir: '/tmp/repo-a',
        silent: true,
      });

      expect(gitService.stashChanges).not.toHaveBeenCalled();
      expect(gitService.stashPop).not.toHaveBeenCalled();
    });

    it('continues without stashing when user selects continue in interactive mode', async () => {
      jest.spyOn(agent as any, 'isInteractiveSession').mockReturnValue(true);
      gitService.getStatus.mockResolvedValueOnce({
        isClean: () => false,
        modified: ['src/example.ts'],
        staged: [],
        deleted: [],
        renamed: [],
        conflicted: [],
        not_added: [],
        files: [],
      } as any);

      mockPromptService.select.mockResolvedValueOnce('create');
      mockPromptService.select.mockResolvedValueOnce('continue');
      mockPromptService.select.mockResolvedValueOnce('accept');

      gitService.detectDevelopmentBranches.mockReturnValue(['develop']);

      await agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
        trackerName: 'jira',
        repoDir: '/tmp/repo-a',
        silent: false,
      });

      expect(gitService.stashChanges).not.toHaveBeenCalled();
      expect(gitService.stashPop).not.toHaveBeenCalled();
    });

    it('displays the resolved source branch via the CLI presenter', async () => {
      gitService.detectDevelopmentBranches.mockReturnValue(['develop']);
      gitService.hasUpstream.mockResolvedValue(true);

      await agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
        trackerName: 'jira',
        repoDir: '/tmp/repo-a',
        silent: true,
      });

      expect(presenter.detail).toHaveBeenCalledWith('Source branch', 'develop (has upstream)');
    });

    it('auto-selects dev branch in silent mode', async () => {
      gitService.detectDevelopmentBranches.mockReturnValue(['develop']);

      await agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
        trackerName: 'jira',
        repoDir: '/tmp/repo-a',
        silent: true,
      });

      expect(gitService.checkoutBranch).toHaveBeenCalledWith('develop', '/tmp/repo-a');
      expect(gitService.pull).toHaveBeenCalledWith('origin', 'develop', '/tmp/repo-a');
    });

    it('prompts for source branch selection in silent mode when TTY is available', async () => {
      jest.spyOn(agent as any, 'isInteractiveSession').mockReturnValue(true);
      gitService.detectDevelopmentBranches.mockReturnValue(['develop', 'dev']);
      mockPromptService.select.mockResolvedValueOnce('create');
      mockPromptService.select.mockResolvedValueOnce('develop');
      mockPromptService.select.mockResolvedValueOnce('accept');

      await agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
        trackerName: 'jira',
        repoDir: '/tmp/repo-a',
        silent: true,
      });

      expect(mockPromptService.select).toHaveBeenCalledTimes(3);
      const sourceBranchQuestion = mockPromptService.select.mock.calls[1][0];
      expect(sourceBranchQuestion.message).toBe('Multiple dev branches found. Select source branch:');
      expect(sourceBranchQuestion.default).toBe('develop');
      expect(sourceBranchQuestion.choices.map(choice => choice.value)).toEqual(['develop', 'dev', 'main']);
    });

    it('prompts for branch name in silent mode when TTY is available', async () => {
      jest.spyOn(agent as any, 'isInteractiveSession').mockReturnValue(true);
      mockPromptService.select.mockResolvedValueOnce('create');
      mockPromptService.select.mockResolvedValueOnce('accept');

      await agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
        trackerName: 'jira',
        repoDir: '/tmp/repo-a',
        silent: true,
      });

      expect(mockPromptService.select).toHaveBeenCalledTimes(2);
      const branchNameQuestion = mockPromptService.select.mock.calls[1][0];
      expect(branchNameQuestion.message).toBe('Branch name:');
      expect(branchNameQuestion.default).toBe('accept');
      expect(branchNameQuestion.choices.map(choice => choice.value)).toEqual(['accept', 'edit']);
      expect(gitService.createBranch).toHaveBeenCalled();
    });

    it('falls back to main when no dev branch exists', async () => {
      gitService.detectDevelopmentBranches.mockReturnValue([]);
      gitService.detectMainBranch.mockReturnValue('main');
      gitService.getBranchInfo.mockResolvedValue({
        current: 'main',
        all: ['main'],
        development: undefined,
        isClean: true,
        hasUncommittedChanges: false,
      });

      await agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
        trackerName: 'jira',
        repoDir: '/tmp/repo-a',
        silent: true,
      });

      expect(gitService.pull).toHaveBeenCalledWith('origin', 'main', '/tmp/repo-a');
    });

    it('skips pull when source branch is a remote ref', async () => {
      gitService.detectDevelopmentBranches.mockReturnValue(['remotes/origin/develop']);
      gitService.getBranchInfo.mockResolvedValue({
        current: 'main',
        all: ['main', 'remotes/origin/develop'],
        development: 'remotes/origin/develop',
        isClean: true,
        hasUncommittedChanges: false,
      });

      await agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
        trackerName: 'jira',
        repoDir: '/tmp/repo-a',
        silent: true,
      });

      expect(gitService.pull).not.toHaveBeenCalled();
      expect(gitService.checkoutBranch).not.toHaveBeenCalled();
      expect(gitService.createBranch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ baseBranch: 'remotes/origin/develop', cwd: '/tmp/repo-a' })
      );
    });

    it('does not create branch when --no-branch is set', async () => {
      gitService.getChangeSignature.mockResolvedValue('unchanged');
      const result = await agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
        trackerName: 'jira',
        repoDir: '/tmp/repo-a',
        silent: true,
        noBranch: true,
      });

      expect(gitService.getBranchInfo).not.toHaveBeenCalled();
      expect(gitService.checkoutBranch).not.toHaveBeenCalled();
      expect(gitService.createBranch).not.toHaveBeenCalled();
      expect(gitService.pull).toHaveBeenCalledWith('origin', 'main', '/tmp/repo-a');
      expect(result).toEqual({
        type: 'implementation', hasChanges: false, branchName: 'main', sessionId: undefined, verificationOutcomes: [], planProblems: [],
      });
    });

    it('stays on current branch when user selects stay interactively', async () => {
      gitService.getChangeSignature.mockResolvedValue('unchanged');
      jest.spyOn(agent as any, 'isInteractiveSession').mockReturnValue(true);
      mockPromptService.select.mockResolvedValueOnce('stay');
      mockPromptService.confirm.mockResolvedValueOnce(false);

      const result = await agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
        trackerName: 'jira',
        repoDir: '/tmp/repo-a',
        silent: true,
      });

      expect(result).toEqual({
        type: 'implementation', hasChanges: false, branchName: 'main', sessionId: undefined, verificationOutcomes: [], planProblems: [],
      });
      expect(mockPromptService.select).toHaveBeenCalledTimes(1);
      expect(mockPromptService.select.mock.calls[0][0]).toMatchObject({ message: 'Branch workflow:', default: 'create' });
      expect(mockPromptService.confirm).toHaveBeenCalledTimes(1);
      expect(gitService.getBranchInfo).not.toHaveBeenCalled();
      expect(gitService.checkoutBranch).not.toHaveBeenCalled();
      expect(gitService.createBranch).not.toHaveBeenCalled();
    });

    it('offers pull on current branch when --no-branch is set', async () => {
      await agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
        trackerName: 'jira',
        repoDir: '/tmp/repo-a',
        silent: true,
        noBranch: true,
      });

      expect(gitService.getBranchInfo).not.toHaveBeenCalled();
      expect(gitService.pull).toHaveBeenCalledWith('origin', 'main', '/tmp/repo-a');
    });

    it('skips pull when user declines in --no-branch interactive mode', async () => {
      jest.spyOn(agent as any, 'isInteractiveSession').mockReturnValue(true);
      mockPromptService.confirm.mockResolvedValueOnce(false);

      await agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
        trackerName: 'jira',
        repoDir: '/tmp/repo-a',
        silent: true,
        noBranch: true,
      });

      expect(mockPromptService.confirm).toHaveBeenCalledTimes(1);
      expect(mockPromptService.confirm.mock.calls[0][0]).toMatchObject({ default: true });
      expect(mockPromptService.confirm.mock.calls[0][0].message).toMatch(/^Pull latest changes on /);
      expect(gitService.pull).not.toHaveBeenCalled();
      expect(gitService.stashChanges).not.toHaveBeenCalled();
    });

    describe('autopilot', () => {
      const autopilotConfig = autopilotConfigSchema.parse({});

      it('skips the pull prompt and the pull when autopilot answers no', async () => {
        jest.spyOn(agent as any, 'isInteractiveSession').mockReturnValue(true);

        await agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
          trackerName: 'jira',
          repoDir: '/tmp/repo-a',
          silent: true,
          noBranch: true,
          autopilot: { enabled: true, config: { ...autopilotConfig, pullBranch: false } },
        });

        expect(mockPromptService.confirm).not.toHaveBeenCalled();
        expect(gitService.pull).not.toHaveBeenCalled();
      });

      it('skips the pull without prompting when autopilot answers no in a non-interactive session', async () => {
        const interactiveSpy = jest.spyOn(agent as any, 'isInteractiveSession').mockReturnValue(false);

        await agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
          trackerName: 'jira',
          repoDir: '/tmp/repo-a',
          silent: true,
          noBranch: true,
          autopilot: { enabled: true, config: { ...autopilotConfig, pullBranch: false } },
        });

        expect(interactiveSpy.mock.calls.length).toBeGreaterThan(0);
        expect(gitService.pull).not.toHaveBeenCalled();
        expect(mockPromptService.confirm).not.toHaveBeenCalled();
      });

      it('pulls without prompting when autopilot answers yes in an interactive session', async () => {
        jest.spyOn(agent as any, 'isInteractiveSession').mockReturnValue(true);

        await agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
          trackerName: 'jira',
          repoDir: '/tmp/repo-a',
          silent: true,
          noBranch: true,
          autopilot: { enabled: true, config: { ...autopilotConfig, pullBranch: true } },
        });

        expect(mockPromptService.confirm).not.toHaveBeenCalled();
        expect(gitService.pull).toHaveBeenCalledWith('origin', 'main', '/tmp/repo-a');
      });

      it('still prompts for the pull without autopilot in an interactive session', async () => {
        jest.spyOn(agent as any, 'isInteractiveSession').mockReturnValue(true);
        mockPromptService.confirm.mockResolvedValueOnce(false);

        await agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
          trackerName: 'jira',
          repoDir: '/tmp/repo-a',
          silent: true,
          noBranch: true,
        });

        expect(mockPromptService.confirm).toHaveBeenCalledTimes(1);
        expect(mockPromptService.confirm.mock.calls[0][0].message).toMatch(/^Pull latest changes on /);
      });
    });

    it('warns and continues when current-branch pull fails in --no-branch mode', async () => {
      gitService.getChangeSignature.mockResolvedValue('unchanged');
      gitService.pull.mockRejectedValue(new Error('no upstream'));

      const result = await agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
        trackerName: 'jira',
        repoDir: '/tmp/repo-a',
        silent: true,
        noBranch: true,
      });

      expect(gitService.getBranchInfo).not.toHaveBeenCalled();
      expect(gitService.createBranch).not.toHaveBeenCalled();
      expect(gitService.pull).toHaveBeenCalledWith('origin', 'main', '/tmp/repo-a');
      expect(result).toEqual({
        type: 'implementation', hasChanges: false, branchName: 'main', sessionId: undefined, verificationOutcomes: [], planProblems: [],
      });
    });

    it('skips stash when user declines pull in stay path', async () => {
      jest.spyOn(agent as any, 'isInteractiveSession').mockReturnValue(true);
      gitService.getStatus.mockResolvedValue({
        isClean: () => false,
        modified: ['src/example.ts'],
        staged: [],
        deleted: [],
        renamed: [],
        conflicted: [],
        not_added: [],
        files: [],
      } as any);
      mockPromptService.confirm.mockResolvedValueOnce(false);

      await agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
        trackerName: 'jira',
        repoDir: '/tmp/repo-a',
        silent: true,
        noBranch: true,
      });

      expect(mockPromptService.confirm).toHaveBeenCalledTimes(1);
      expect(mockPromptService.confirm.mock.calls[0][0]).toMatchObject({ default: true });
      expect(mockPromptService.confirm.mock.calls[0][0].message).toMatch(/^Pull latest changes on /);
      expect(gitService.stashChanges).not.toHaveBeenCalled();
      expect(gitService.pull).not.toHaveBeenCalled();
    });

    it('stashes before pull and restores after in stay path', async () => {
      jest.spyOn(agent as any, 'isInteractiveSession').mockReturnValue(true);
      gitService.getStatus.mockResolvedValue({
        isClean: () => false,
        modified: ['src/example.ts'],
        staged: [],
        deleted: [],
        renamed: [],
        conflicted: [],
        not_added: [],
        files: [],
      } as any);
      mockPromptService.confirm.mockResolvedValueOnce(true);

      await agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
        trackerName: 'jira',
        repoDir: '/tmp/repo-a',
        silent: true,
        noBranch: true,
      });

      expect(mockPromptService.confirm).toHaveBeenCalledTimes(1);
      expect(mockPromptService.confirm.mock.calls[0][0]).toMatchObject({ default: true });
      expect(mockPromptService.confirm.mock.calls[0][0].message).toMatch(/^Pull latest changes on /);
      expect(gitService.stashChanges).toHaveBeenCalled();
      expect(gitService.pull).toHaveBeenCalledWith('origin', 'main', '/tmp/repo-a');
      expect(gitService.stashPop).toHaveBeenCalled();
      expect(gitService.stashChanges.mock.invocationCallOrder[0]).toBeLessThan(
        gitService.pull.mock.invocationCallOrder[0]
      );
      expect(gitService.pull.mock.invocationCallOrder[0]).toBeLessThan(gitService.stashPop.mock.invocationCallOrder[0]);
    });

    describe('custom branch name entry', () => {
      const pastedCommand = 'git checkout -b fix/PROJ-4015__reviews-feed-tour-name-tag-missing-on-some-review-cards';

      it('sanitizes a pasted git checkout command into the bare branch name', async () => {
        mockPromptService.select.mockResolvedValueOnce('edit');
        mockPromptService.input.mockResolvedValueOnce(`  ${pastedCommand} `);

        const branchName = await (agent as any).promptBranchName({
          generatedName: 'fix/PROJ-4015__generated',
          interactive: true,
        });

        expect(branchName).toBe('fix/PROJ-4015__reviews-feed-tour-name-tag-missing-on-some-review-cards');
      });

      it('re-prompts after an invalid branch name error, logging the failure', async () => {
        jest.spyOn(agent as any, 'isInteractiveSession').mockReturnValue(true);
        mockPromptService.select.mockResolvedValueOnce('create');
        mockPromptService.select.mockResolvedValueOnce('accept');
        mockPromptService.input.mockResolvedValueOnce('fix/PROJ-4015__corrected');
        gitService.createBranch
          .mockRejectedValueOnce(new InvalidBranchNameError('Invalid branch name: bad. Branch names cannot contain spaces'))
          .mockResolvedValueOnce(undefined);

        await agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
          trackerName: 'jira',
          repoDir: '/tmp/repo-a',
          silent: false,
        });

        expect(gitService.createBranch).toHaveBeenCalledTimes(2);
        expect(gitService.createBranch).toHaveBeenLastCalledWith(
          'fix/PROJ-4015__corrected',
          expect.objectContaining({ baseBranch: 'develop', cwd: '/tmp/repo-a' })
        );
        expect(appendToLogFile).toHaveBeenCalledWith(
          'ERROR',
          expect.stringContaining('Invalid branch name: bad'),
          'implement'
        );
      });

      it('propagates an invalid branch name error without prompting in non-interactive mode', async () => {
        gitService.createBranch.mockRejectedValueOnce(
          new InvalidBranchNameError('Invalid branch name: bad. Branch names cannot contain spaces')
        );

        await expect(
          agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
            trackerName: 'jira',
            repoDir: '/tmp/repo-a',
            silent: true,
          })
        ).rejects.toThrow('Invalid branch name: bad');

        expect(gitService.createBranch).toHaveBeenCalledTimes(1);
        expect(mockPromptService.select).not.toHaveBeenCalled();
        expect(mockPromptService.input).not.toHaveBeenCalled();
      });

      it('validates edited branch names against the resolved branch name pattern', async () => {
        mockPromptService.select.mockResolvedValueOnce('edit');
        mockPromptService.input.mockResolvedValueOnce('team/checkout-totals');

        await (agent as any).promptBranchName({
          generatedName: 'team/checkout-totals',
          interactive: true,
          pattern: '^team\\/[a-z-]+$',
        });

        expect(mockPromptService.input).toHaveBeenCalledTimes(1);
        const [inputQuestion] = mockPromptService.input.mock.calls[0];
        expect(inputQuestion.validate?.('team/checkout-totals')).toBe(true);
        expect(inputQuestion.validate?.('fix/checkout-totals')).toBe(
          'Branch names should follow pattern: ^team\\/[a-z-]+$'
        );
      });

      it('resolves the prompt pattern from config when no flag override is given', async () => {
        (configService.get as jest.Mock).mockImplementation((key: string, fallback?: unknown) =>
          key === 'git.branchNamePattern' ? '^team\\/[a-z-]+$' : fallback
        );

        expect((agent as any).resolveBranchNamePattern(undefined)).toBe('^team\\/[a-z-]+$');
        expect((agent as any).resolveBranchNamePattern('^[a-z]+\\/[\\w-]+$')).toBe('^[a-z]+\\/[\\w-]+$');
      });

      it('threads the --branch-name-pattern override through to branch creation', async () => {
        await agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
          trackerName: 'jira',
          repoDir: '/tmp/repo-a',
          silent: true,
          branchNamePattern: '^[a-z]+\\/[\\w-]+$',
        });

        expect(gitService.createBranch).toHaveBeenCalledWith(
          expect.any(String),
          expect.objectContaining({ patternOverride: '^[a-z]+\\/[\\w-]+$' })
        );
      });

      it('validates edited branch names at the prompt instead of failing after submission', async () => {
        mockPromptService.select.mockResolvedValueOnce('edit');
        mockPromptService.input.mockResolvedValueOnce('fix/PROJ-4015__generated');

        await (agent as any).promptBranchName({ generatedName: 'fix/PROJ-4015__generated', interactive: true });

        expect(mockPromptService.input).toHaveBeenCalledTimes(1);
        const [inputQuestion] = mockPromptService.input.mock.calls[0];
        expect(inputQuestion.validate?.(pastedCommand)).toBe(true);
        expect(inputQuestion.validate?.('fix/name with spaces')).toBe('Branch names cannot contain spaces');
        expect(inputQuestion.validate?.('   ')).toBe('Branch name cannot be empty');
      });
    });

    it('truncates branch name at word boundary when exceeding max length', async () => {
      // 9 words × 10 chars + 8 hyphens = 98-char slug; prefix 'feature/PROJ-1000__' = 18 chars; total 116 > 100
      const longSummary = Array.from({ length: 9 }, (_, i) => String.fromCharCode(65 + i).repeat(10)).join(' ');
      const longTicket = { ...ticketArtifact, content: `# PROJ-1000: ${longSummary}` };
      const consoleSpy = jest.spyOn(console, 'log');

      await agent.execute(longTicket, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
        trackerName: 'jira',
        repoDir: '/tmp/repo-a',
        silent: true,
      });

      const [branchName] = gitService.createBranch.mock.calls[0];
      expect(branchName.length).toBeLessThanOrEqual(100);
      expect(branchName).not.toMatch(/-$/);
      expect(printedMessages(presenter).some(message => message.includes('truncated to fit'))).toBe(true);
    });

    it('does not truncate branch name within limit', async () => {
      const consoleSpy = jest.spyOn(console, 'log');

      await agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
        trackerName: 'jira',
        repoDir: '/tmp/repo-a',
        silent: true,
      });

      const truncatedLog = consoleSpy.mock.calls.find(
        args => typeof args[0] === 'string' && args[0].includes('truncated to fit')
      );
      expect(truncatedLog).toBeUndefined();
    });

    it('warns and continues when pull fails (no upstream)', async () => {
      gitService.pull.mockRejectedValue(new Error('no upstream'));

      await agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
        trackerName: 'jira',
        repoDir: '/tmp/repo-a',
        silent: true,
      });

      // Should not throw — pull failure is non-fatal
      expect(gitService.createBranch).toHaveBeenCalled();
    });

    it('stash failure propagates GitError', async () => {
      gitService.getStatus.mockResolvedValue({
        isClean: () => false,
        modified: ['src/example.ts'],
        staged: [],
        deleted: [],
        renamed: [],
        conflicted: [],
        not_added: [],
        files: [],
      } as any);
      gitService.stashChanges.mockRejectedValue(new GitError('Failed to stash changes'));

      await expect(
        agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
          trackerName: 'jira',
          repoDir: '/tmp/repo-a',
          silent: true,
        })
      ).rejects.toThrow('Failed to stash changes');
    });

    it('stash pop conflict logs warning and continues', async () => {
      gitService.getStatus.mockResolvedValue({
        isClean: () => false,
        modified: ['src/example.ts'],
        staged: [],
        deleted: [],
        renamed: [],
        conflicted: [],
        not_added: [],
        files: [],
      } as any);
      gitService.stashPop.mockRejectedValue(new Error('CONFLICT'));

      await agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
        trackerName: 'jira',
        repoDir: '/tmp/repo-a',
        silent: true,
      });

      // Should not throw — stash pop conflict is non-fatal
      expect(gitService.stashPop).toHaveBeenCalledWith('/tmp/repo-a');
      expect(gitService.createBranch).toHaveBeenCalled();
    });

    it('skips branch workflow when isNewRepo is true', async () => {
      gitService.getChangeSignature.mockResolvedValue('unchanged');
      const result = await agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
        trackerName: 'jira',
        repoDir: '/tmp/repo-a',
        silent: true,
        isNewRepo: true,
      });

      expect(gitService.getBranchInfo).not.toHaveBeenCalled();
      expect(gitService.checkoutBranch).not.toHaveBeenCalled();
      expect(gitService.createBranch).not.toHaveBeenCalled();
      expect(gitService.pull).not.toHaveBeenCalled();
      expect(result).toEqual({
        type: 'implementation', hasChanges: false, branchName: 'main', sessionId: undefined, verificationOutcomes: [], planProblems: [],
      });
    });

    it('logs skip message when isNewRepo is true and not silent', async () => {
      const consoleSpy = jest.spyOn(console, 'log');

      await agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
        trackerName: 'jira',
        repoDir: '/tmp/repo-a',
        silent: false,
        isNewRepo: true,
      });

      const logCalls = printedMessages(presenter);
      expect(logCalls.some(msg => msg.includes('Branch workflow: Skip (newly scaffolded)'))).toBe(true);
    });

    it('stays on the current branch without prompting when stayOnCurrentBranch is true', async () => {
      const consoleSpy = jest.spyOn(console, 'log');
      gitService.getChangeSignature.mockResolvedValue('unchanged');

      const result = await agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
        trackerName: 'jira',
        repoDir: '/tmp/repo-a',
        silent: false,
        stayOnCurrentBranch: true,
      });

      const logCalls = printedMessages(presenter);
      expect(logCalls.some(msg => msg.includes('Branch workflow: Stay (review resolution)'))).toBe(true);
      expect(mockPromptService.select).not.toHaveBeenCalled();
      expect(mockPromptService.confirm).not.toHaveBeenCalled();
      expect(gitService.pull).not.toHaveBeenCalled();
      expect(gitService.createBranch).not.toHaveBeenCalled();
      expect(result).toMatchObject({ type: 'implementation', branchName: 'main' });
    });

    it('throws GitError when source branch checkout fails due to dirty working tree', async () => {
      gitService.detectDevelopmentBranches.mockReturnValue(['develop']);
      gitService.checkoutBranch.mockRejectedValue(new Error('checkout conflict'));

      await expect(
        agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
          trackerName: 'jira',
          repoDir: '/tmp/repo-a',
          silent: true,
        })
      ).rejects.toThrow(/Cannot switch to source branch/);

      expect(gitService.createBranch).not.toHaveBeenCalled();
    });

    it('passes skipInstall: true to runPostPullDependencyInstall when option is set', async () => {
      const { runPostPullDependencyInstall } = jest.requireMock('../common/utils/post-pull-install');
      (runPostPullDependencyInstall as jest.Mock).mockClear();
      await agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
        trackerName: 'jira', repoDir: '/tmp/repo-a', skipInstall: true, silent: true,
      });
      expect(runPostPullDependencyInstall).toHaveBeenCalledWith(expect.any(String), true);
    });

    it('passes skipInstall: undefined to runPostPullDependencyInstall by default', async () => {
      const { runPostPullDependencyInstall } = jest.requireMock('../common/utils/post-pull-install');
      (runPostPullDependencyInstall as jest.Mock).mockClear();
      await agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
        trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true,
      });
      expect(runPostPullDependencyInstall).toHaveBeenCalledWith(expect.any(String), undefined);
    });
  });

  describe('tracked file validation', () => {
    beforeEach(() => {
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({ sessionId: undefined, verificationOutcomes: [] });
      jest.spyOn(console, 'log').mockImplementation(() => {});
    });

    it('drops gitignored paths from trackedFilePaths and repoFiles', async () => {
      gitService.checkIgnored.mockResolvedValue(['/tmp/repo-a/docs/incidents/report.md']);

      const adapterSpy = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify');

      await agent.execute(
        ticketArtifact,
        buildPlan({
          affectedFiles: ['repo-a/src/example.ts', 'repo-a/docs/incidents/report.md'],
        }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true }
      );

      const call = adapterSpy.mock.calls[0][0];
      expect(call.trackedFilePaths).toEqual(['/tmp/repo-a/src/example.ts']);
      expect(call.trackedFilePaths).not.toContainEqual(expect.stringContaining('docs/incidents'));
      // repoFiles should also be filtered so the continuation loop
      // does not chase gitignored paths
      expect(call.repoFiles).toEqual(['repo-a/src/example.ts']);
    });

    it('warns when gitignored paths are dropped', async () => {
      gitService.checkIgnored.mockResolvedValue(['/tmp/repo-a/docs/incidents/report.md']);

      const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

      await agent.execute(
        ticketArtifact,
        buildPlan({
          affectedFiles: ['repo-a/src/example.ts', 'repo-a/docs/incidents/report.md'],
        }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true }
      );

      const logCalls = printedMessages(presenter);
      expect(logCalls.some(msg => msg.includes('gitignored'))).toBe(true);
    });

    it('passes all paths through when none are gitignored', async () => {
      gitService.checkIgnored.mockResolvedValue([]);

      const adapterSpy = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify');

      await agent.execute(
        ticketArtifact,
        buildPlan({
          affectedFiles: ['repo-a/src/a.ts', 'repo-a/src/b.ts'],
        }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true }
      );

      const call = adapterSpy.mock.calls[0][0];
      expect(call.trackedFilePaths).toEqual(['/tmp/repo-a/src/a.ts', '/tmp/repo-a/src/b.ts']);
    });
  });

  describe('phased implementation', () => {
    const outcome = (id: string, status: 'passed' | 'failed') => ({
      id, command: `yarn test ${id}`, policy: 'enforced' as const, status,
    });
    const stepTexts = (call: { planArtifact: PlanArtifact }) =>
      call.planArtifact.plan.steps.map(step => step.description);

    beforeEach(() => {
      jest.spyOn(console, 'log').mockImplementation(() => {});
    });

    it('warns and runs the next phase when a phase check fails', async () => {
      const adapterSpy = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify')
        .mockResolvedValueOnce({ sessionId: undefined, verificationOutcomes: [outcome('a', 'failed')] })
        .mockResolvedValueOnce({ sessionId: undefined, verificationOutcomes: [outcome('b', 'passed')] });

      const result = await agent.execute(ticketArtifact, phasedPlan(), runOptions);

      expect(result.type).toBe('implementation');
      expect(adapterSpy).toHaveBeenCalledTimes(2);
      const [call] = adapterSpy.mock.calls[0];
      expect(stepTexts(call)).toEqual(['Update src/a.ts']);
      expect(call.planArtifact.plan.verification?.targeted?.map(check => check.run)).toEqual(['yarn test a']);
      expect(printedMessages(presenter).join('\n')).toContain('Phase "One": Implementation verification incomplete: a');
    });

    it('warns and runs the next phase when a phase has unfinished steps', async () => {
      const adapterSpy = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify')
        .mockResolvedValue({ sessionId: 'sess-1', verificationOutcomes: [outcome('a', 'passed')] });
      planStepVerificationService.run
        .mockResolvedValueOnce({
          sessionId: 'sess-1', extraPassCount: 0,
          summary: createStepVerificationSummary({
            done: 0, pending: 1, assessments: [{ index: 0, status: 'not-done', missing: 'src/a.ts untouched' }],
          }),
        })
        .mockResolvedValue({ sessionId: 'sess-1', extraPassCount: 0, summary: createStepVerificationSummary() });

      const result = await agent.execute(ticketArtifact, phasedPlan(), runOptions);

      expect(result.type).toBe('implementation');
      expect(adapterSpy).toHaveBeenCalledTimes(2);
      expect(printedMessages(presenter).join('\n')).toContain(
        'Phase "One": Implementation unfinished: step 1: src/a.ts untouched',
      );
    });

    it('re-runs every phase on resume because passing checks before work do not prove a phase is done', async () => {
      const adapterSpy = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify')
        .mockResolvedValueOnce({ sessionId: 'sess-a', verificationOutcomes: [outcome('a', 'passed')] })
        .mockResolvedValueOnce({ sessionId: 'sess-b', verificationOutcomes: [outcome('b', 'passed')] });
      jest.spyOn(verificationReport, 'runProgrammaticVerification');
      planStepVerificationService.run.mockResolvedValue({
        sessionId: 'sess-a', extraPassCount: 0,
        summary: createStepVerificationSummary(),
      });

      (isPhaseSatisfied as jest.Mock).mockReset().mockResolvedValue(false);

      const result = await agent.execute(ticketArtifact, phasedPlan(), runOptions);

      expect(result).toEqual(expect.objectContaining({ finishedPhases: ['One', 'Two'] }));
      expect(adapterSpy).toHaveBeenCalledTimes(2);
      expect(stepTexts(adapterSpy.mock.calls[0][0])).toEqual(['Update src/a.ts']);
      expect(stepTexts(adapterSpy.mock.calls[1][0])).toEqual(['Update src/b.ts']);
      expect(planStepVerificationService.run).toHaveBeenCalledTimes(2);
      expect(verificationReport.runProgrammaticVerification).not.toHaveBeenCalled();
      expect((isPhaseSatisfied as jest.Mock).mock.calls.map(call => call[0].scope.phase.label)).toEqual(['Two']);
      expect(appendToLogFile).not.toHaveBeenCalledWith(
        'INFO', 'implement.phase.skipped reason=already-satisfied label=Two', 'implement-phase',
      );
    });

    describe('with a satisfied middle phase', () => {
      const threePhasePlan = (): PlanArtifact => buildPlan({
        steps: ['a', 'b', 'c'].map(name => ({ description: `Update src/${name}.ts` })),
        affectedFiles: ['a', 'b', 'c'].map(name => `repo-a/src/${name}.ts`),
        phases: [
          { label: 'One', stepIndices: [0], filePaths: ['src/a.ts'], verifyAfter: ['yarn test a'] },
          { label: 'Two', stepIndices: [1], filePaths: ['src/b.ts'], verifyAfter: ['yarn test b'] },
          { label: 'Three', stepIndices: [2], filePaths: ['src/c.ts'], verifyAfter: ['yarn test c'] },
        ],
        verification: { targeted: [
          { id: 'a', run: 'yarn test a', policy: 'enforced' },
          { id: 'b', run: 'yarn test b', policy: 'enforced' },
          { id: 'c', run: 'yarn test c', policy: 'enforced' },
        ] },
      });
      const mockSatisfied = (answers: Record<string, boolean>) => {
        (isPhaseSatisfied as jest.Mock).mockImplementation(
          async ({ scope }: { scope: { phase: { label: string } } }) => answers[scope.phase.label] ?? false,
        );
      };
      const mockBackend = () => jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify')
        .mockResolvedValue({ sessionId: 'sess-1', verificationOutcomes: [outcome('a', 'passed')] });

      beforeEach(() => {
        (isPhaseSatisfied as jest.Mock).mockReset();
        (appendToLogFile as jest.Mock).mockClear();
        planStepVerificationService.run.mockResolvedValue({
          sessionId: 'sess-1', extraPassCount: 0, summary: createStepVerificationSummary(),
        });
      });

      afterEach(() => {
        (isPhaseSatisfied as jest.Mock).mockReset();
        jest.restoreAllMocks();
      });

      it('skips only the satisfied later phase and never checks the first', async () => {
        const adapterSpy = mockBackend();
        mockSatisfied({ Two: true });

        const result = await agent.execute(ticketArtifact, threePhasePlan(), runOptions);

        expect(result).toEqual(expect.objectContaining({ finishedPhases: ['One', 'Two', 'Three'] }));
        expect(adapterSpy).toHaveBeenCalledTimes(2);
        expect(stepTexts(adapterSpy.mock.calls[0][0])).toEqual(['Update src/a.ts']);
        expect(stepTexts(adapterSpy.mock.calls[1][0])).toEqual(['Update src/c.ts']);
        const scopes = (isPhaseSatisfied as jest.Mock).mock.calls.map(call => call[0].scope.phase.label);
        expect(scopes).toEqual(['Two', 'Three']);
        expect((isPhaseSatisfied as jest.Mock).mock.calls[0][0].repoDir).toBe('/tmp/repo-a');
        const logged = (appendToLogFile as jest.Mock).mock.calls.map(call => call[1]);
        expect(logged).not.toContain('implement.phase.start label=Two steps=1');
        const skipped = (appendToLogFile as jest.Mock).mock.calls.filter(
          call => String(call[1]).startsWith('implement.phase.skipped'),
        );
        expect(skipped).toEqual([
          ['INFO', 'implement.phase.skipped reason=already-satisfied label=Two', 'implement-phase'],
        ]);
        expect(isPhaseSatisfied).toHaveBeenCalledTimes(2);
        expect(stepSpecFidelityService.verifyAll.mock.calls).toEqual([]);
      });

      it('never checks phase satisfaction when plan-step verification is disabled', async () => {
        (configService.get as jest.Mock).mockImplementation((key: string, fallback?: unknown) => {
          if (key === 'stages.implement.planStepVerification') return { enabled: false };
          if (key === 'stages.implement.verificationConditions') return undefined;
          if (key === 'stages.implement.provider') return 'anthropic';
          if (key === 'git.branchPrefixMapping') return { feature: 'feature', fix: 'bugfix', investigate: 'chore' };
          return fallback;
        });
        mockSatisfied({ Two: true });
        const adapterSpy = mockBackend();

        await agent.execute(ticketArtifact, threePhasePlan(), runOptions);

        expect(adapterSpy).toHaveBeenCalledTimes(3);
        expect(adapterSpy.mock.calls.map(call => stepTexts(call[0]))).toEqual([
          ['Update src/a.ts'], ['Update src/b.ts'], ['Update src/c.ts'],
        ]);
        expect(isPhaseSatisfied).not.toHaveBeenCalled();
        const skipped = (appendToLogFile as jest.Mock).mock.calls.filter(
          call => String(call[1]).startsWith('implement.phase.skipped'),
        );
        expect(skipped).toEqual([]);
      });

      it('passes repo-stripped steps and the previous phase baseline to step fidelity', async () => {
        const adapterSpy = mockBackend();
        mockSatisfied({});
        jest.spyOn(routing, 'listChangedFilesSince').mockResolvedValue(new Set());
        const phaseOneCommit = [{ hash: 'phase-one-sha', message: 'one', author: 'a', date: new Date('2024-01-01') }];
        gitService.getRecentCommits
          .mockResolvedValueOnce(phaseOneCommit)
          .mockResolvedValueOnce(phaseOneCommit);

        await agent.execute(ticketArtifact, threePhasePlan(), runOptions);

        expect(gitService.getRecentCommits.mock.calls.length).toBeGreaterThanOrEqual(2);

        expect(adapterSpy).toHaveBeenCalledTimes(3);
        expect(adapterSpy.mock.calls.map(call => stepTexts(call[0]))).toEqual([
          ['Update src/a.ts'], ['Update src/b.ts'], ['Update src/c.ts'],
        ]);
        expect(isPhaseSatisfied).toHaveBeenCalled();
        const gateArgs = (isPhaseSatisfied as jest.Mock).mock.calls[0][0];
        expect(Object.keys(gateArgs).sort()).toEqual([
          'affectedRepositories', 'listChangedFiles', 'repoDir', 'repoName', 'scope', 'verifyAll',
        ]);
        expect(gateArgs.affectedRepositories).toEqual(threePhasePlan().plan.affectedRepositories ?? []);
        await gateArgs.listChangedFiles('/tmp/repo-a');
        expect((routing.listChangedFilesSince as jest.Mock).mock.calls[0]).toEqual(['/tmp/repo-a', 'phase-one-sha']);
        stepSpecFidelityService.verifyAll.mockClear();

        await gateArgs.verifyAll([{ index: 0, text: 'Update repo-a/src/b.ts' }], '/tmp/repo-a');

        expect(stepSpecFidelityService.verifyAll).toHaveBeenCalledTimes(1);
        expect(stepSpecFidelityService.verifyAll.mock.calls[0]).toEqual([
          [{ index: 0, text: 'Update src/b.ts' }],
          '/tmp/repo-a',
          expect.objectContaining({ baseRef: 'phase-one-sha' }),
        ]);
      });

      it('checks the phase after a skipped one against the last run phase baseline', async () => {
        const fourPhasePlan = (): PlanArtifact => buildPlan({
          steps: ['a', 'b', 'c', 'd'].map(name => ({ description: `Update src/${name}.ts` })),
          affectedFiles: ['a', 'b', 'c', 'd'].map(name => `repo-a/src/${name}.ts`),
          phases: [
            { label: 'One', stepIndices: [0], filePaths: ['src/a.ts'], verifyAfter: ['yarn test a'] },
            { label: 'Two', stepIndices: [1], filePaths: ['src/b.ts'], verifyAfter: ['yarn test b'] },
            { label: 'Three', stepIndices: [2], filePaths: ['src/c.ts'], verifyAfter: ['yarn test c'] },
            { label: 'Four', stepIndices: [3], filePaths: ['src/d.ts'], verifyAfter: ['yarn test d'] },
          ],
          verification: { targeted: [
            { id: 'a', run: 'yarn test a', policy: 'enforced' },
            { id: 'b', run: 'yarn test b', policy: 'enforced' },
            { id: 'c', run: 'yarn test c', policy: 'enforced' },
            { id: 'd', run: 'yarn test d', policy: 'enforced' },
          ] },
        });

        const adapterSpy = mockBackend();
        mockSatisfied({ Two: true });
        jest.spyOn(routing, 'listChangedFilesSince').mockResolvedValue(new Set());
        const phaseOneCommit = [{ hash: 'phase-one-sha', message: 'one', author: 'a', date: new Date('2024-01-01') }];
        gitService.getRecentCommits.mockResolvedValue(phaseOneCommit);

        await agent.execute(ticketArtifact, fourPhasePlan(), runOptions);

        const satisfiedCalls = (isPhaseSatisfied as jest.Mock).mock.calls.map(call => call[0].scope.phase.label);
        expect(satisfiedCalls).toEqual(['Two', 'Three', 'Four']);

        const threeCall = (isPhaseSatisfied as jest.Mock).mock.calls.find(call => call[0].scope.phase.label === 'Three');
        await threeCall[0].listChangedFiles('/tmp/repo-a');
        await threeCall[0].verifyAll([{ index: 0, text: 'x' }], '/tmp/repo-a');

        expect((routing.listChangedFilesSince as jest.Mock).mock.calls[0]).toEqual(['/tmp/repo-a', 'phase-one-sha']);
        expect(stepSpecFidelityService.verifyAll.mock.calls[0]).toEqual(
          expect.arrayContaining([expect.anything(), expect.anything(), expect.objectContaining({ baseRef: 'phase-one-sha' })]),
        );
      });

      it('returns the final phase run session and models when a middle phase is skipped', async () => {
        const adapterSpy = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify')
          .mockResolvedValueOnce({
            sessionId: 'sess-one', verificationOutcomes: [outcome('a', 'passed')], modelsUsed: ['m-one'],
          })
          .mockResolvedValueOnce({
            sessionId: 'sess-three', verificationOutcomes: [outcome('c', 'passed')], modelsUsed: ['m-three'],
          });
        planStepVerificationService.run
          .mockResolvedValueOnce({ sessionId: 'sess-one', extraPassCount: 0, summary: createStepVerificationSummary() })
          .mockResolvedValueOnce({ sessionId: 'sess-three', extraPassCount: 0, summary: createStepVerificationSummary() });
        mockSatisfied({ Two: true });

        const result = await agent.execute(ticketArtifact, threePhasePlan(), runOptions);

        expect(result).toEqual(expect.objectContaining({
          type: 'implementation',
          sessionId: 'sess-three',
          modelsUsed: ['m-three'],
          finishedPhases: ['One', 'Two', 'Three'],
        }));
        expect(adapterSpy).toHaveBeenCalledTimes(2);
        expect(adapterSpy.mock.calls.map(call => stepTexts(call[0]))).toEqual([['Update src/a.ts'], ['Update src/c.ts']]);
        expect(planStepVerificationService.run).toHaveBeenCalledTimes(2);
        expect(planStepVerificationService.run.mock.calls.map(call => call[0].sessionId)).toEqual([
          'sess-one', 'sess-three',
        ]);
        expect((isPhaseSatisfied as jest.Mock).mock.calls.map(call => call[0].scope.phase.label)).toEqual(['Two', 'Three']);
      });

      it('runs every phase when none is satisfied', async () => {
        const adapterSpy = mockBackend();
        mockSatisfied({});

        await agent.execute(ticketArtifact, threePhasePlan(), runOptions);

        expect(adapterSpy).toHaveBeenCalledTimes(3);
        expect(adapterSpy.mock.calls.map(call => stepTexts(call[0]))).toEqual([
          ['Update src/a.ts'], ['Update src/b.ts'], ['Update src/c.ts'],
        ]);
        expect(isPhaseSatisfied).toHaveBeenCalledTimes(2);
        expect((isPhaseSatisfied as jest.Mock).mock.calls.map(call => call[0].scope.phase.label)).toEqual(['Two', 'Three']);
        const logged = (appendToLogFile as jest.Mock).mock.calls.map(call => call[1]);
        expect(logged).toEqual(expect.arrayContaining([
          'implement.phase.start label=One steps=1',
          'implement.phase.start label=Two steps=1',
          'implement.phase.start label=Three steps=1',
        ]));
        expect(logged).not.toContain('implement.phase.skipped reason=already-satisfied label=Two');
        expect(stepSpecFidelityService.verifyAll.mock.calls).toEqual([]);
      });
    });

    describe('with five steps in two phases', () => {
      const fiveStepPlan = (): PlanArtifact => buildPlan({
        steps: ['a', 'b', 'c', 'd', 'e'].map(name => ({ description: `Update src/${name}.ts` })),
        affectedFiles: ['a', 'b', 'c', 'd', 'e'].map(name => `repo-a/src/${name}.ts`),
        phases: [
          { label: 'One', stepIndices: [0, 1, 2], filePaths: ['src/a.ts'], verifyAfter: ['yarn test a'] },
          { label: 'Two', stepIndices: [3, 4], filePaths: ['src/d.ts'], verifyAfter: ['yarn test b'] },
        ],
        verification: { targeted: [
          { id: 'a', run: 'yarn test a', policy: 'enforced' },
          { id: 'b', run: 'yarn test b', policy: 'enforced' },
        ] },
      });

      it('warns about unfinished steps by original plan number in a later phase', async () => {
        const adapterSpy = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify')
          .mockResolvedValueOnce({ sessionId: 'sess-a', verificationOutcomes: [outcome('a', 'passed')] })
          .mockResolvedValueOnce({ sessionId: 'sess-b', verificationOutcomes: [outcome('b', 'passed')] });
        planStepVerificationService.run
          .mockResolvedValueOnce({ sessionId: 'sess-a', extraPassCount: 0, summary: createStepVerificationSummary() })
          .mockResolvedValueOnce({
            sessionId: 'sess-b', extraPassCount: 0,
            summary: createStepVerificationSummary({
              done: 1, pending: 1, assessments: [{ index: 1, status: 'not-done', missing: 'x' }],
            }),
          });

        await agent.execute(ticketArtifact, fiveStepPlan(), runOptions);

        const printed = printedMessages(presenter).join('\n');
        expect(printed).toContain('Implementation unfinished: step 5: x');
        expect(printed).not.toContain('step 2');
        expect(adapterSpy).toHaveBeenCalledTimes(2);
        expect(stepTexts(adapterSpy.mock.calls[1][0])).toEqual(['Update src/d.ts', 'Update src/e.ts']);
      });

      it('keeps plan problems from different phases that share a phase-local step number', async () => {
        const adapterSpy = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify')
          .mockResolvedValueOnce({
            sessionId: 'sess-a', verificationOutcomes: [outcome('a', 'passed')],
            planProblems: [{ step: 1, reason: 'r', instead: 'i' }],
          })
          .mockResolvedValueOnce({
            sessionId: 'sess-b', verificationOutcomes: [outcome('b', 'passed')],
            planProblems: [{ step: 1, reason: 'r', instead: 'i' }],
          });
        planStepVerificationService.run.mockResolvedValue({
          sessionId: 'sess-a', extraPassCount: 0, summary: createStepVerificationSummary(),
        });

        const result = await agent.execute(ticketArtifact, fiveStepPlan(), runOptions);

        expect(adapterSpy).toHaveBeenCalledTimes(2);
        expect(stepTexts(adapterSpy.mock.calls[1][0])).toEqual(['Update src/d.ts', 'Update src/e.ts']);
        expect(result).toMatchObject({ type: 'implementation', hasChanges: true });
        if (result.type === 'implementation') {
          expect(result.planProblems?.map(problem => problem.step)).toEqual([1, 4]);
        }
      });
    });

    it('makes a single pass over all steps when the plan has no phases', async () => {
      const adapterSpy = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify')
        .mockResolvedValue({ sessionId: undefined, verificationOutcomes: [] });

      await agent.execute(ticketArtifact, buildPlan({
        steps: [{ description: 'Update src/a.ts' }, { description: 'Update src/b.ts' }],
        affectedFiles: ['repo-a/src/a.ts', 'repo-a/src/b.ts'],
      }), runOptions);

      expect(adapterSpy).toHaveBeenCalledTimes(1);
      expect(stepTexts(adapterSpy.mock.calls[0][0])).toEqual(['Update src/a.ts', 'Update src/b.ts']);
    });

    it('reports plan problems raised during phase step verification', async () => {
      let callCount = 0;
      const adapterSpy = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify')
        .mockImplementation(async () => {
          callCount += 1;
          if (callCount === 1) {
            return { sessionId: 'sess-1', verificationOutcomes: [outcome('a', 'passed')] };
          }
          return {
            sessionId: 'sess-1', verificationOutcomes: [outcome('a', 'passed')],
            planProblems: [{ step: 1, reason: 'r', instead: 'i' }],
          };
        });
      planStepVerificationService.run.mockImplementation(async (params: any) => {
        await params.refreshSteps?.();
        const fixRoundResult = await params.runFixRound?.('prompt', 'sess-1');
        return {
          sessionId: fixRoundResult?.sessionId ?? 'sess-1', extraPassCount: fixRoundResult?.passCount ?? 0,
          summary: createStepVerificationSummary(),
        };
      });

      const result = await agent.execute(ticketArtifact, phasedPlan(), runOptions);

      expect(result.type).toBe('implementation');
      if (result.type === 'implementation') {
        expect(result.planProblems).toEqual([
          { step: 1, reason: 'r', instead: 'i' },
          { step: 2, reason: 'r', instead: 'i' },
        ]);
      }
      expect(planStepVerificationService.run).toHaveBeenCalled();
      const [call] = planStepVerificationService.run.mock.calls[0];
      expect(typeof call.runFixRound).toBe('function');
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });
  });

  describe('affectedFilesContext / contextFiles', () => {
    beforeEach(() => {
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({ sessionId: undefined, verificationOutcomes: [] });
      jest.spyOn(console, 'log').mockImplementation(() => {});
    });

    it('passes contextFiles to adapter when affectedFilesContext is present', async () => {
      const adapterSpy = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify');

      await agent.execute(
        ticketArtifact,
        buildPlan({
          affectedFiles: ['repo-a/src/example.ts'],
          affectedFilesContext: [{ filePath: 'repo-a/package.json', status: 'found' }],
        }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true }
      );

      const call = adapterSpy.mock.calls[0][0];
      expect(call.contextFiles).toEqual(['repo-a/package.json']);
    });

    it('passes empty contextFiles when affectedFilesContext is absent', async () => {
      const adapterSpy = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify');

      await agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
        trackerName: 'jira',
        repoDir: '/tmp/repo-a',
        silent: true,
      });

      const call = adapterSpy.mock.calls[0][0];
      expect(call.contextFiles).toEqual([]);
    });

    it('deduplicates contextFiles that overlap with repoFiles', async () => {
      const adapterSpy = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify');

      await agent.execute(
        ticketArtifact,
        buildPlan({
          affectedFiles: ['repo-a/src/example.ts'],
          affectedFilesContext: [
            { filePath: 'repo-a/src/example.ts', status: 'found' },
            { filePath: 'repo-a/package.json', status: 'found' },
          ],
        }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true }
      );

      const call = adapterSpy.mock.calls[0][0];
      expect(call.contextFiles).toEqual(['repo-a/package.json']);
    });

    it('filters out not-found entries from contextFiles', async () => {
      const adapterSpy = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify');

      await agent.execute(
        ticketArtifact,
        buildPlan({
          affectedFiles: ['repo-a/src/example.ts'],
          affectedFilesContext: [
            { filePath: 'repo-a/package.json', status: 'found' },
            { filePath: 'repo-a/missing.ts', status: 'not-found' },
          ],
        }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true }
      );

      const call = adapterSpy.mock.calls[0][0];
      expect(call.contextFiles).toEqual(['repo-a/package.json']);
    });

    it('normalizes legacy string[] affectedFiles to FileEntry[]', async () => {
      const adapterSpy = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify');

      await agent.execute(
        ticketArtifact,
        buildPlan({
          affectedFiles: ['repo-a/src/example.ts'],
          affectedFilesContext: ['repo-a/package.json'],
        }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true }
      );

      const call = adapterSpy.mock.calls[0][0];
      expect(call.repoFiles).toEqual(['repo-a/src/example.ts']);
      expect(call.contextFiles).toEqual(['repo-a/package.json']);
    });

    it('removes nonexistent repoFiles and warns about hallucinated paths', async () => {
      jest.spyOn(require('fs'), 'existsSync').mockImplementation((p: string) => String(p).includes('real-file.ts'));

      const adapterSpy = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify');
      const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

      await agent.execute(
        ticketArtifact,
        buildPlan({
          affectedFiles: [
            { filePath: 'repo-a/src/real-file.ts', status: 'found' },
            { filePath: 'repo-a/src/phantom.ts', status: 'found' },
          ],
        }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true }
      );

      const call = adapterSpy.mock.calls[0][0];
      expect(call.repoFiles).toEqual(['repo-a/src/real-file.ts']);
      const logCalls = printedMessages(presenter);
      expect(logCalls.some(msg => msg.includes('nonexistent path'))).toBe(true);
      expect(logCalls.some(msg => msg.includes('phantom.ts'))).toBe(true);
    });

    it('names a planned file deleted in the working tree separately from hallucinated paths', async () => {
      jest.spyOn(require('fs'), 'existsSync').mockImplementation((p: string) => String(p).includes('real-file.ts'));
      const headSpy = jest.spyOn(bashFileChanges, 'readHeadContent')
        .mockImplementation((_repoDir, relativePath) => (relativePath === 'src/moved.ts' ? 'old content' : null));
      const adapterSpy = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify');

      await agent.execute(
        ticketArtifact,
        buildPlan({
          affectedFiles: [
            { filePath: 'repo-a/src/real-file.ts', status: 'found' },
            { filePath: 'repo-a/src/moved.ts', status: 'found' },
            { filePath: 'repo-a/src/phantom.ts', status: 'found' },
          ],
        }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true }
      );

      const call = adapterSpy.mock.calls[0][0];
      const logCalls = printedMessages(presenter);
      expect(headSpy).toHaveBeenCalledWith('/tmp/repo-a', 'src/moved.ts');
      expect(call.repoFiles).toEqual(['repo-a/src/real-file.ts']);
      expect(logCalls.filter(msg => msg.includes('deleted in the working tree'))).toHaveLength(1);
      expect(logCalls.filter(msg => msg.includes('Removed 1 nonexistent path(s) from repoFiles'))).toHaveLength(1);
      expect(logCalls.filter(msg => msg.includes('moved.ts'))).toHaveLength(1);
      expect(logCalls.filter(msg => msg.includes('phantom.ts'))).toHaveLength(1);
    });

    it('keeps to-create entries even when file does not exist', async () => {
      jest.spyOn(require('fs'), 'existsSync').mockImplementation(() => false);

      const adapterSpy = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify');

      await agent.execute(
        ticketArtifact,
        buildPlan({
          affectedFiles: [{ filePath: 'repo-a/src/new-file.ts', status: 'to-create' }],
        }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true }
      );

      const call = adapterSpy.mock.calls[0][0];
      expect(call.repoFiles).toEqual(['repo-a/src/new-file.ts']);
    });

    it('removes nonexistent context files and warns', async () => {
      jest.spyOn(require('fs'), 'existsSync').mockImplementation((p: string) => String(p).includes('real-config.json'));

      const adapterSpy = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify');
      const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

      await agent.execute(
        ticketArtifact,
        buildPlan({
          affectedFiles: [{ filePath: 'repo-a/src/real-config.json', status: 'found' }],
          affectedFilesContext: [
            { filePath: 'repo-a/real-config.json', status: 'found' },
            { filePath: 'repo-a/phantom-ctx.ts', status: 'found' },
          ],
        }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true }
      );

      const call = adapterSpy.mock.calls[0][0];
      expect(call.contextFiles).not.toContainEqual(expect.stringContaining('phantom-ctx'));
      const logCalls = printedMessages(presenter);
      expect(logCalls.some(msg => msg.includes('nonexistent context file'))).toBe(true);
    });

    it('warns when repoFiles is empty after filtering', async () => {
      jest.spyOn(require('fs'), 'existsSync').mockImplementation(() => false);

      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({ sessionId: undefined, verificationOutcomes: [] });
      const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

      await agent.execute(ticketArtifact, buildPlan({ affectedFiles: [] }), {
        trackerName: 'jira',
        repoDir: '/tmp/repo-a',
        silent: true,
      });

      const logCalls = printedMessages(presenter);
      expect(logCalls.some(msg => msg.includes('No planned files to implement'))).toBe(true);
    });
  });

  describe('skill integration', () => {
    let savedSkills: Map<string, import('../skills/skill.types').SkillDefinition>;

    beforeEach(() => {
      savedSkills = new Map(knownSkills);
      knownSkills.clear();
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({ sessionId: undefined, verificationOutcomes: [] });
      jest.spyOn(console, 'log').mockImplementation(() => {});
    });

    afterEach(() => {
      knownSkills.clear();
      for (const [k, v] of savedSkills) knownSkills.set(k, v);
    });

    it('passes resolved skillNames to the adapter when implement skills are configured', async () => {
      registerSkill({ id: 'test-driven-development', stages: ['plan', 'implement'] });
      const configGet = configService.get as jest.Mock;
      configGet.mockImplementation((key: string, fallback?: unknown) => {
        if (key === 'stages.implement.skills') return ['test-driven-development'];
        if (key === 'stages.implement.provider') return 'anthropic';
        if (key === 'stages.implement.verificationConditions') return undefined;
        if (key === 'git.branchPrefixMapping') return { feature: 'feature', fix: 'bugfix', investigate: 'chore' };
        return fallback;
      });
      const adapterSpy = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify');

      await agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
        trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true,
      });

      expect(adapterSpy.mock.calls[0][0].skillNames).toEqual(['test-driven-development']);
    });

    it('throws ConfigurationError when skill does not support the implement stage', async () => {
      registerSkill({ id: 'writing-plans', stages: ['plan'] });
      const configGet = configService.get as jest.Mock;
      configGet.mockImplementation((key: string, fallback?: unknown) => {
        if (key === 'stages.implement.skills') return ['writing-plans'];
        if (key === 'stages.implement.provider') return 'anthropic';
        if (key === 'stages.implement.verificationConditions') return undefined;
        if (key === 'git.branchPrefixMapping') return { feature: 'feature', fix: 'bugfix', investigate: 'chore' };
        return fallback;
      });

      await expect(
        agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
          trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true,
        })
      ).rejects.toThrow('does not support the "implement" stage');
    });

    it('skips skills the resumed session already loaded and keeps the TDD flag', async () => {
      registerSkill({ id: 'test-driven-development', stages: ['plan', 'implement'] });
      registerSkill({ id: 'coding-style', stages: ['plan', 'implement'] });
      const configGet = configService.get as jest.Mock;
      configGet.mockImplementation((key: string, fallback?: unknown) => {
        if (key === 'stages.implement.skills') return ['test-driven-development', 'coding-style'];
        if (key === 'stages.implement.provider') return 'anthropic';
        if (key === 'stages.implement.verificationConditions') return undefined;
        if (key === 'git.branchPrefixMapping') return { feature: 'feature', fix: 'bugfix', investigate: 'chore' };
        return fallback;
      });
      const adapterSpy = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify');

      await agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
        trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true,
        resumeProviderSessionId: 'plan-session', loadedSkills: ['test-driven-development'],
      });

      expect(adapterSpy).toHaveBeenCalledTimes(1);
      expect(adapterSpy.mock.calls[0][0].skillNames).toEqual(['coding-style']);
      expect(adapterSpy.mock.calls[0][0].allSkillNames).toEqual(['test-driven-development', 'coding-style']);
      expect(adapterSpy.mock.calls[0][0].tddConfigured).toBe(true);
      expect(appendToLogFile).toHaveBeenCalledWith(
        'INFO', "Skill('test-driven-development') already loaded in session, skipping", expect.any(String)
      );
    });

    it('treats the skills the implement session already holds as loaded in a verification fix round', async () => {
      registerSkill({ id: 'test-driven-development', stages: ['plan', 'implement'] });
      registerSkill({ id: 'coding-style', stages: ['plan', 'implement'] });
      const configGet = configService.get as jest.Mock;
      configGet.mockImplementation((key: string, fallback?: unknown) => {
        if (key === 'stages.implement.skills') return ['test-driven-development', 'coding-style'];
        if (key === 'stages.implement.provider') return 'anthropic';
        if (key === 'stages.implement.verificationConditions') return undefined;
        if (key === 'git.branchPrefixMapping') return { feature: 'feature', fix: 'bugfix', investigate: 'chore' };
        return fallback;
      });
      const adapterSpy = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify');
      const options = { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true };
      await agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), options);
      const resolved = { repoName: 'repo-a', repoDir: '/tmp/repo-a', repoFiles: ['repo-a/src/example.ts'], contextFiles: [] };

      await (agent as any).runVerificationFixRound(
        ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), options, resolved, 'fix prompt', 'impl-session',
      );

      expect(adapterSpy).toHaveBeenCalledTimes(2);
      const fixCall = adapterSpy.mock.calls[1][0];
      expect(adapterSpy.mock.calls[0][0].skillNames).toEqual(['test-driven-development', 'coding-style']);
      expect(fixCall.skillNames).toBeUndefined();
      expect(fixCall.allSkillNames).toEqual(['test-driven-development', 'coding-style']);
      expect(fixCall.options.initialPromptOverride).toBe('fix prompt');
      expect(fixCall.options.loadedSkills).toEqual(['test-driven-development', 'coding-style']);
    });

    it('keeps every skill when there is no resume source', async () => {
      registerSkill({ id: 'test-driven-development', stages: ['plan', 'implement'] });
      const configGet = configService.get as jest.Mock;
      configGet.mockImplementation((key: string, fallback?: unknown) => {
        if (key === 'stages.implement.skills') return ['test-driven-development'];
        if (key === 'stages.implement.provider') return 'anthropic';
        if (key === 'stages.implement.verificationConditions') return undefined;
        if (key === 'git.branchPrefixMapping') return { feature: 'feature', fix: 'bugfix', investigate: 'chore' };
        return fallback;
      });
      const adapterSpy = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify');

      await agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
        trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true, loadedSkills: ['test-driven-development'],
      });

      expect(adapterSpy.mock.calls[0][0].skillNames).toEqual(['test-driven-development']);
      expect(adapterSpy.mock.calls[0][0].allSkillNames).toEqual(['test-driven-development']);
    });

    it('passes undefined skillNames when no skills are configured', async () => {
      const adapterSpy = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify');

      await agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
        trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true,
      });

      expect(adapterSpy.mock.calls[0][0].skillNames).toBeUndefined();
    });
  });

  describe('Figma context injection', () => {
    beforeEach(() => {
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({ sessionId: undefined, verificationOutcomes: [] });
      jest.spyOn(console, 'log').mockImplementation(() => {});
    });

    it('passes configKey stages.implement.figma so the service reads the correct config path', async () => {
      (configService.get as jest.Mock).mockImplementation((key: string, fallback?: unknown) => {
        if (key === 'stages.implement.provider') return 'anthropic';
        if (key === 'stages.implement.verificationConditions') return undefined;
        if (key === 'git.branchPrefixMapping') return { feature: 'feature', fix: 'bugfix', investigate: 'chore' };
        return fallback;
      });
      const figmaStageService = (agent as any).figmaStageService as { resolveIfEnabled: jest.Mock };
      figmaStageService.resolveIfEnabled.mockResolvedValue(undefined);

      await agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
        trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true, figma: false,
      });

      expect(figmaStageService.resolveIfEnabled).toHaveBeenCalledWith(
        expect.objectContaining({ configKey: 'stages.implement.figma', artifactPath: '/tmp/.wf/repo-a/jira/PROJ-1000-plan-feature.json' })
      );
    });

    it('forwards figmaContextSection (not figmaSkillHint) to the adapter when frames are returned', async () => {
      const mockFrames = [{ url: 'https://figma.com/design/A/F?node-id=1-1', name: 'HeroCard', width: 1440, height: 900, screenshotUrl: 'https://s3/img.png', layout: { name: 'HeroCard', width: 1440, height: 900 } }];
      const figmaStageService = (agent as any).figmaStageService as { resolveIfEnabled: jest.Mock };
      figmaStageService.resolveIfEnabled.mockResolvedValue({ figmaLinks: ['https://figma.com/design/A/F?node-id=1-1'], frames: mockFrames });
      (configService.get as jest.Mock).mockImplementation((key: string, fallback?: unknown) => {
        if (key === 'stages.implement.provider') return 'anthropic';
        if (key === 'stages.implement.verificationConditions') return undefined;
        if (key === 'git.branchPrefixMapping') return { feature: 'feature', fix: 'bugfix', investigate: 'chore' };
        return fallback;
      });
      const adapterSpy = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify');

      await agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
        trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true, figma: true,
      });

      const callArg = adapterSpy.mock.calls[0][0];
      expect(callArg).toHaveProperty('figmaContextSection');
      expect(callArg.figmaContextSection).toContain('HeroCard');
    });
  });

  describe('verification manifest resolution', () => {
    beforeEach(() => {
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({ sessionId: undefined, verificationOutcomes: [] });
      jest.spyOn(console, 'log').mockImplementation(() => {});
    });

    it('returns undefined when configured policyFile does not exist on disk', async () => {
      jest.spyOn(require('fs'), 'existsSync').mockImplementation((p: string) => {
        const s = String(p);
        if (s.includes('verification') || s.includes('policy')) return false;
        return s.startsWith('/tmp/repo-a/src/') || s.endsWith('/package.json');
      });

      const configGet = configService.get as jest.Mock;
      configGet.mockImplementation((key: string, fallback?: unknown) => {
        if (key === 'stages.implement.verificationConditions') return {
          policyFile: 'verification.policy.json',
          scripts: { build: 'yarn build' },
        };
        if (key === 'stages.implement.provider') return 'anthropic';
        if (key === 'git.branchPrefixMapping') return { feature: 'feature', fix: 'bugfix', investigate: 'chore' };
        return fallback;
      });

      const adapterSpy = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify');

      await agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }), {
        trackerName: 'jira',
        repoDir: '/tmp/repo-a',
        silent: true,
      });

      const call = adapterSpy.mock.calls[0][0];
      const scripts = call.verificationScripts as Array<{ id: string; command: string }>;
      expect(scripts.some(s => s.command === 'yarn build')).toBe(true);
    });
  });

  describe('verification step repo scoping', () => {
    beforeEach(() => {
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({
        sessionId: undefined,
        verificationOutcomes: [],
      });
      jest.spyOn(console, 'log').mockImplementation(() => {});
    });

    afterEach(() => jest.restoreAllMocks());

    it('passes only repo-a targeted steps to adapter in a multi-repo plan', async () => {
      jest.spyOn(require('fs'), 'existsSync').mockImplementation((p: string) => {
        const s = String(p);
        return s.startsWith('/tmp/repo-a/src/') || s.endsWith('/package.json');
      });

      const adapterSpy = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify');

      await agent.execute(
        ticketArtifact,
        buildPlan({
          affectedFiles: ['repo-a/src/example.ts'],
          affectedRepositories: ['repo-a', 'repo-b'],
          verification: {
            targeted: [
              { id: 'typecheck-shop', run: 'yarn typecheck', policy: 'enforced', repo: 'repo-b' },
              {
                id: 'test-repo-a', run: 'yarn test -- src/example.spec.ts', policy: 'enforced',
                repo: 'repo-a', earlyExitPattern: 'Tests passed', group: 'checks',
              },
            ],
          },
        }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true, allowMultiRepoScope: true },
      );

      expect(adapterSpy).toHaveBeenCalled();
      const scripts = adapterSpy.mock.calls[0][0].verificationScripts as Array<{
        id: string;
        earlyExitPattern?: string;
        group?: string;
      }>;
      const ids = scripts.map(s => s.id);
      expect(ids).toContain('test-repo-a');
      expect(ids).not.toContain('typecheck-shop');
      expect(scripts.find(s => s.id === 'test-repo-a')?.earlyExitPattern).toBe('Tests passed');
      expect(scripts.find(s => s.id === 'test-repo-a')?.group).toBe('checks');
    });

    it('passes all targeted steps through in a single-repo plan', async () => {
      jest.spyOn(require('fs'), 'existsSync').mockImplementation((p: string) => {
        const s = String(p);
        return s.startsWith('/tmp/repo-a/src/') || s.endsWith('/package.json');
      });

      const adapterSpy = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify');

      await agent.execute(
        ticketArtifact,
        buildPlan({
          affectedFiles: ['repo-a/src/example.ts'],
          affectedRepositories: ['repo-a'],
          verification: {
            targeted: [
              { id: 'typecheck-repo-a', run: 'yarn typecheck', policy: 'enforced', repo: 'repo-a' },
            ],
          },
        }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true },
      );

      const scripts = adapterSpy.mock.calls[0][0].verificationScripts as Array<{ id: string }>;
      expect(scripts.some(s => s.id === 'typecheck-repo-a')).toBe(true);
    });

    it('logs a warning when steps are dropped due to repo mismatch', async () => {
      jest.spyOn(require('fs'), 'existsSync').mockImplementation((p: string) => {
        const s = String(p);
        return s.startsWith('/tmp/repo-a/src/') || s.endsWith('/package.json');
      });

      const consoleSpy = jest.spyOn(console, 'log');

      await agent.execute(
        ticketArtifact,
        buildPlan({
          affectedFiles: ['repo-a/src/example.ts'],
          affectedRepositories: ['repo-a', 'repo-b'],
          verification: {
            targeted: [
              { id: 'typecheck-shop', run: 'yarn typecheck', policy: 'enforced', repo: 'repo-b' },
            ],
          },
        }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true, allowMultiRepoScope: true },
      );

      expect(printedMessages(presenter).some(message => message.includes('typecheck-shop'))).toBe(true);
    });
  });

  describe('plan step filtering', () => {
    beforeEach(() => {
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({ sessionId: undefined, verificationOutcomes: [] });
      jest.spyOn(console, 'log').mockImplementation(() => {});
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('includes steps referencing the current repo files and excludes steps for other repos', async () => {
      const adapterSpy = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify');

      await agent.execute(
        ticketArtifact,
        buildPlan({
          steps: [
            { description: 'Update repo-a/src/services/booking.mapper.ts to fix the issue' },
            { description: 'Update cop-nuxt-app/src/services/booking.service.ts for the API change' },
            { description: 'Run verification tests' },
          ],
          affectedFiles: ['repo-a/src/services/booking.mapper.ts'],
          affectedRepositories: ['repo-a'],
        }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true },
      );

      const passedPlan = adapterSpy.mock.calls[0][0].planArtifact.plan;
      expect(passedPlan.steps).toHaveLength(2);
      expect(passedPlan.steps).toContainEqual({ description: 'Update repo-a/src/services/booking.mapper.ts to fix the issue' });
      expect(passedPlan.steps).toContainEqual({ description: 'Run verification tests' });
      expect(passedPlan.steps).not.toContainEqual({ description: 'Update cop-nuxt-app/src/services/booking.service.ts for the API change' });
    });

    it('passes all steps through when repoName is empty (no repoDir)', async () => {
      const adapterSpy = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify');

      await agent.execute(
        ticketArtifact,
        buildPlan({
          steps: [{ description: 'Step A' }, { description: 'Step B' }],
          affectedFiles: ['src/example.ts'],
          affectedRepositories: [],
        }),
        { trackerName: 'jira', silent: true },
      );

      const passedPlan = adapterSpy.mock.calls[0][0].planArtifact.plan;
      expect(passedPlan.steps).toEqual([{ description: 'Step A' }, { description: 'Step B' }]);
    });

    it('passes all steps through when repoFiles is empty', async () => {
      const adapterSpy = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify');

      await agent.execute(
        ticketArtifact,
        buildPlan({
          steps: [{ description: 'Step A' }, { description: 'Step B' }],
          affectedFiles: [],
          affectedRepositories: ['repo-a'],
        }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true },
      );

      const passedPlan = adapterSpy.mock.calls[0][0].planArtifact.plan;
      expect(passedPlan.steps).toEqual([{ description: 'Step A' }, { description: 'Step B' }]);
    });

    it('always includes generic steps with no repo-prefixed path', async () => {
      const adapterSpy = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify');

      await agent.execute(
        ticketArtifact,
        buildPlan({
          steps: [
            { description: 'Run yarn test' },
            { description: 'Check CI status' },
            { description: 'Update src/example.ts in repo-a' },
          ],
          affectedFiles: ['repo-a/src/example.ts'],
          affectedRepositories: ['repo-a'],
        }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true },
      );

      const passedPlan = adapterSpy.mock.calls[0][0].planArtifact.plan;
      expect(passedPlan.steps).toContainEqual({ description: 'Run yarn test' });
      expect(passedPlan.steps).toContainEqual({ description: 'Check CI status' });
      expect(passedPlan.steps).toContainEqual({ description: 'Update src/example.ts in repo-a' });
    });

    it('does not exclude a step using the "<repo> — src/..." planner format', async () => {
      const adapterSpy = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify');

      await agent.execute(
        ticketArtifact,
        buildPlan({
          steps: [{ description: 'repo-a — in src/reviews/reviews.controller.ts add endpoint' }],
          affectedFiles: ['repo-a/src/reviews/reviews.controller.ts'],
          affectedRepositories: ['repo-a'],
        }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true },
      );

      const passedPlan = adapterSpy.mock.calls[0][0].planArtifact.plan;
      expect(passedPlan.steps).toContainEqual(
        { description: 'repo-a — in src/reviews/reviews.controller.ts add endpoint' },
      );
    });

    it('does not treat a step with an incidental src-like word without a trailing slash as a repo path', async () => {
      const adapterSpy = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify');

      await agent.execute(
        ticketArtifact,
        buildPlan({
          steps: [{ description: 'update docs/src-notes.md with changelog' }],
          affectedFiles: [],
          affectedRepositories: ['repo-a'],
        }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true },
      );

      const passedPlan = adapterSpy.mock.calls[0][0].planArtifact.plan;
      expect(passedPlan.steps).toContainEqual({ description: 'update docs/src-notes.md with changelog' });
    });
  });

  describe('verification skip for new repos', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('passes empty verificationScripts to adapter when isNewRepo is true', async () => {
      const adapterSpy = jest
        .spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify')
        .mockResolvedValue({ sessionId: undefined, verificationOutcomes: [] });
      jest.spyOn(console, 'log').mockImplementation(() => {});

      await agent.execute(
        ticketArtifact,
        buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true, isNewRepo: true },
      );

      const call = adapterSpy.mock.calls[0][0];
      expect(call.verificationScripts).toEqual([]);
    });

    it('passes non-empty verificationScripts when isNewRepo is false', async () => {
      const adapterSpy = jest
        .spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify')
        .mockResolvedValue({ sessionId: undefined, verificationOutcomes: [] });
      jest.spyOn(console, 'log').mockImplementation(() => {});

      await agent.execute(
        ticketArtifact,
        buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true, isNewRepo: false },
      );

      const call = adapterSpy.mock.calls[0][0];
      expect(call.verificationScripts.length).toBeGreaterThan(0);
    });

    it('passes repo conventions to the adapter prompt context', async () => {
      const adapterSpy = jest
        .spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify')
        .mockResolvedValue({ sessionId: undefined, verificationOutcomes: [] });
      jest.spyOn(console, 'log').mockImplementation(() => {});
      jest.spyOn(require('fs'), 'existsSync').mockImplementation((p: string) => {
        const value = String(p);
        return (
          value.startsWith('/tmp/repo-a/src/')
          || value.endsWith('/package.json')
          || value.endsWith('/.eslintrc.json')
        );
      });
      jest.spyOn(require('fs'), 'readFileSync').mockImplementation((filePath: string) => {
        const value = String(filePath);
        if (value.endsWith('.eslintrc.json')) {
          return JSON.stringify({ rules: { semi: ['error', 'always'] } });
        }
        if (value.includes('package.json')) {
          return JSON.stringify({ dependencies: { '@nestjs/core': '^11.0.0' } });
        }
        throw new Error(`Unexpected read: ${filePath}`);
      });

      await agent.execute(
        ticketArtifact,
        buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true },
      );

      expect(adapterSpy.mock.calls[0][0].conventionsSection).toContain('Repository conventions (repo-a):');
    });
  });

  describe('investigation CLI routing', () => {
    const buildInvestigationModule = async (backend?: string) => {
      const mockStageAgentService = {
        isEnabledForStage: jest.fn().mockReturnValue(true),
        chatTurn: jest.fn().mockResolvedValue({
          content: JSON.stringify({
            action: 'investigate',
            summary: 'found root cause',
            findings: [],
            recommendations: [],
            conclusion: 'fixed',
          }),
          session: {},
        }),
        logResolvedStageTarget: jest.fn(),
      };

      const module = await Test.createTestingModule({
        providers: [
          { provide: PromptService, useValue: mockPromptService },
          ImplementerAgent,
          { provide: CliPresenter, useValue: createMockPresenter() },
          {
            provide: ConfigService,
            useValue: {
              get: jest.fn().mockImplementation((key: string, fallback?: unknown) => {
                if (key === 'stages.implement.backend') return backend ?? fallback;
                return fallback;
              }),
            },
          },
          {
            provide: GitService,
            useValue: { getCurrentBranch: jest.fn() },
          },
          {
            provide: AiService,
            useValue: {
              generateFindings: jest.fn().mockResolvedValue({
                action: 'investigate', summary: 's', findings: [], recommendations: [], conclusion: 'c',
              }),
            },
          },
          {
            provide: StageAgentService,
            useValue: mockStageAgentService,
          },
          {
            provide: PlanStepVerificationService,
            useValue: {
              run: jest.fn().mockResolvedValue({ sessionId: undefined, summary: undefined, extraPassCount: 0 }),
            },
          },
          {
            provide: StepSpecFidelityService,
            useValue: {
              run: jest.fn().mockResolvedValue([]),
              verifyAll: jest.fn().mockResolvedValue({
                findingsPerStep: new Map([[0, []]]),
                failures: [],
                uncheckedStepIndices: [],
              }),
            },
          },
          { provide: FigmaStageService, useValue: { resolveIfEnabled: jest.fn().mockResolvedValue(undefined) } },
          { provide: InvestigationService, useValue: { run: jest.fn() } },
        ],
      }).compile();

      return {
        agent: module.get(ImplementerAgent),
        aiService: module.get(AiService),
        stageAgentService: mockStageAgentService,
      };
    };

    it('routes executeInvestigation through stageAgentService.chatTurn when implement backend is cli', async () => {
      const { agent: investigationAgent, aiService: investigationAiService, stageAgentService } = await buildInvestigationModule('cli');

      jest.spyOn(console, 'log').mockImplementation(() => {});
      jest.spyOn(require('fs'), 'mkdirSync').mockImplementation(() => undefined);
      jest.spyOn(require('fs'), 'writeFileSync').mockImplementation(() => undefined);

      await (investigationAgent as any).executeInvestigation(
        ticketArtifact,
        {
          action: 'investigate',
          path: '/tmp/.wf/repo-a/jira/PROJ-1000-plan-investigate.json',
          plan: { action: 'investigate', summary: 'check auth', steps: [{ description: 'check' }], estimatedComplexity: 'low', affectedFiles: [], affectedRepositories: [] },
        }
      );

      expect(stageAgentService.chatTurn.mock.calls).toHaveLength(1);
      expect(stageAgentService.chatTurn.mock.calls[0][0]).toEqual(expect.objectContaining({ stage: 'implement' }));
      expect(investigationAiService.generateFindings).not.toHaveBeenCalled();
    });

    it('uses aiService.generateFindings when implement backend is standard', async () => {
      const { agent: investigationAgent, aiService: investigationAiService, stageAgentService } = await buildInvestigationModule('standard');

      jest.spyOn(console, 'log').mockImplementation(() => {});
      jest.spyOn(require('fs'), 'mkdirSync').mockImplementation(() => undefined);
      jest.spyOn(require('fs'), 'writeFileSync').mockImplementation(() => undefined);

      await (investigationAgent as any).executeInvestigation(
        ticketArtifact,
        {
          action: 'investigate',
          path: '/tmp/.wf/repo-a/jira/PROJ-1000-plan-investigate.json',
          plan: { action: 'investigate', summary: 'check auth', steps: [{ description: 'check' }], estimatedComplexity: 'low', affectedFiles: [], affectedRepositories: [] },
        }
      );

      expect(investigationAiService.generateFindings).toHaveBeenCalled();
      expect(stageAgentService.chatTurn).not.toHaveBeenCalled();
    });

    it('routes executeInvestigation through stageAgentService.chatTurn when implement backend is agent', async () => {
      const { agent: investigationAgent, aiService: investigationAiService, stageAgentService } = await buildInvestigationModule('agent');

      jest.spyOn(console, 'log').mockImplementation(() => {});
      jest.spyOn(require('fs'), 'mkdirSync').mockImplementation(() => undefined);
      jest.spyOn(require('fs'), 'writeFileSync').mockImplementation(() => undefined);

      await (investigationAgent as any).executeInvestigation(
        ticketArtifact,
        {
          action: 'investigate',
          path: '/tmp/.wf/repo-a/jira/PROJ-1000-plan-investigate.json',
          plan: { action: 'investigate', summary: 'check auth', steps: [{ description: 'check' }], estimatedComplexity: 'low', affectedFiles: [], affectedRepositories: [] },
        }
      );

      expect(stageAgentService.chatTurn.mock.calls).toHaveLength(1);
      expect(stageAgentService.chatTurn.mock.calls[0][0]).toEqual(expect.objectContaining({ stage: 'implement' }));
      expect(investigationAiService.generateFindings).not.toHaveBeenCalled();
    });

    it('routes executeInvestigation through stageAgentService.chatTurn when no implement backend is set', async () => {
      const { agent: investigationAgent, aiService: investigationAiService, stageAgentService }
        = await buildInvestigationModule(undefined);

      jest.spyOn(console, 'log').mockImplementation(() => {});
      jest.spyOn(require('fs'), 'mkdirSync').mockImplementation(() => undefined);
      jest.spyOn(require('fs'), 'writeFileSync').mockImplementation(() => undefined);

      await (investigationAgent as any).executeInvestigation(
        ticketArtifact,
        {
          action: 'investigate',
          path: '/tmp/.wf/repo-a/jira/PROJ-1000-plan-investigate.json',
          plan: { action: 'investigate', summary: 'check auth', steps: [{ description: 'check' }], estimatedComplexity: 'low', affectedFiles: [], affectedRepositories: [] },
        }
      );

      expect(stageAgentService.chatTurn.mock.calls).toHaveLength(1);
      expect(stageAgentService.chatTurn.mock.calls[0][0]).toEqual(expect.objectContaining({ stage: 'implement' }));
      expect(investigationAiService.generateFindings).not.toHaveBeenCalled();
    });
  });

  describe('plan problem reports', () => {
    const resolvedFiles = {
      repoName: 'repo-a', repoDir: '/tmp/repo-a', repoFiles: ['repo-a/src/example.ts'], contextFiles: [],
    };
    const baseOptions = { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true } as const;
    const reportOne = { step: 1, reason: 'resolver differs from plan text', instead: 'matched the runtime resolver' };

    const setupWithChanges = () => {
      jest.spyOn(console, 'log').mockImplementation(() => {});
      jest.spyOn(require('fs'), 'mkdirSync').mockImplementation(() => undefined);
      jest.spyOn(require('fs'), 'writeFileSync').mockImplementation(() => undefined);
      jest.spyOn(require('fs'), 'existsSync').mockImplementation((p: string) =>
        String(p).endsWith('/package.json') || String(p).startsWith('/tmp/repo-a/src/')
      );
      (gitService.getStatus as jest.Mock).mockResolvedValue({
        isClean: () => false, modified: ['src/example.ts'], staged: [], deleted: [], renamed: [], conflicted: [],
        not_added: [], files: [{ path: 'src/example.ts' }],
      });
      stepSpecFidelityService.verifyAll.mockResolvedValue({
        findingsPerStep: new Map(), failures: [], uncheckedStepIndices: [],
      });
      planStepVerificationService.run.mockResolvedValue({
        sessionId: undefined, summary: undefined, extraPassCount: 0,
      });
    };

    const mockAdapter = (...planProblemsPerCall: Array<Array<typeof reportOne> | undefined>) => {
      const spy = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify');
      for (const planProblems of planProblemsPerCall) {
        spy.mockResolvedValueOnce({ sessionId: 'sess-1', verificationOutcomes: [], planProblems });
      }
      spy.mockResolvedValue({ sessionId: 'sess-1', verificationOutcomes: [], planProblems: undefined });
      return spy;
    };

    const executeWith = (steps: string[], extraOptions: Record<string, unknown> = {}) =>
      agent.execute(
        ticketArtifact,
        buildPlan({ affectedFiles: ['repo-a/src/example.ts'], steps: steps.map(description => ({ description })) }),
        { ...baseOptions, ...extraOptions },
      );

    afterEach(() => jest.restoreAllMocks());

    describe('assumption pre-check', () => {
      const refutedRun = {
        claims: [{ id: 'C1', kind: 'assumption', statement: 'helper exists', files: ['a.ts'], steps: [3] }],
        reports: [{
          id: 'R1', claimId: 'C1', verdict: 'refuted', summary: 'helper missing',
          evidence: [{ file: 'a.ts', line: 4, quote: 'q' }],
        }],
      };
      const threeSteps = ['Generic setup', 'repo-a/src/example.ts: change A', 'repo-a/src/example.ts: change B'];
      const scopedOptions = { additionalRepoDirs: ['/tmp/repo-b'] };

      const investigationRun = () => (agent as any).investigationService.run as jest.Mock;
      const logCalls = () => (appendToLogFile as jest.Mock).mock.calls;

      const enableCodeDelegation = (delegation?: string) => {
        const original = (configService.get as jest.Mock).getMockImplementation();
        (configService.get as jest.Mock).mockImplementation((key: string, fallback?: unknown) =>
          key === 'stages.implement.delegation' ? delegation ?? fallback : original?.(key, fallback));
      };

      const expectRunArguments = () => {
        const [runArguments] = investigationRun().mock.calls[0];
        expect(runArguments.profile.stage).toBe('implement');
        expect(runArguments.input).toContain('3. ');
        expect(runArguments.target.backend).toBe('agent');
      };

      it('passes the configured investigation concurrency to the investigation run', async () => {
        setupWithChanges();
        enableCodeDelegation('code');
        const original = (configService.get as jest.Mock).getMockImplementation();
        (configService.get as jest.Mock).mockImplementation((key: string, fallback?: unknown) =>
          key === 'stages.implement.investigation.concurrency' ? 2 : original?.(key, fallback));
        mockAdapter(undefined);
        investigationRun().mockResolvedValue(refutedRun);

        await executeWith(threeSteps, scopedOptions);

        expect(investigationRun().mock.calls[0][0].concurrency).toBe(2);
      });

      it('records a refuted claim as a plan problem in original step numbering', async () => {
        setupWithChanges();
        enableCodeDelegation('code');
        const adapter = mockAdapter(undefined);
        investigationRun().mockResolvedValue(refutedRun);

        const result = await executeWith(threeSteps, scopedOptions);

        expectRunArguments();
        expect(result).toMatchObject({
          type: 'implementation',
          planProblems: [{ step: 3, reason: expect.stringContaining('a.ts:4'), instead: expect.stringMatching(/\S/) }],
        });
        expect(adapter.mock.calls[0][0].assumptionEvidence).toContain('helper missing');
        expect(logCalls()).toContainEqual([
          'INFO', 'implement.precheck.refuted step=3 claim=C1', 'implement-precheck',
        ]);
      });

      it('keeps the implementer-reported problem for the same step', async () => {
        setupWithChanges();
        enableCodeDelegation('code');
        mockAdapter([{ step: 3, reason: 'mine', instead: 'x' }]);
        investigationRun().mockResolvedValue(refutedRun);

        const result = await executeWith(threeSteps, scopedOptions);

        expect(result).toMatchObject({ planProblems: [{ step: 3, reason: 'mine', instead: 'x' }] });
      });

      it('skips when the plan has no risks or files', async () => {
        setupWithChanges();
        enableCodeDelegation('code');
        mockAdapter(undefined);

        await agent.execute(
          ticketArtifact,
          buildPlan({ affectedFiles: [], risks: [], steps: [{ description: 'repo-a/src/example.ts: update' }] }),
          baseOptions,
        );

        expect(investigationRun()).not.toHaveBeenCalled();
        expect(logCalls()).toContainEqual([
          'INFO', 'implement.precheck.skipped reason=no-claims', 'implement-precheck',
        ]);
      });

      it('model mode is unchanged', async () => {
        setupWithChanges();
        const adapter = mockAdapter(undefined);

        await executeWith(threeSteps, scopedOptions);

        expect(investigationRun()).not.toHaveBeenCalled();
        expect(adapter.mock.calls[0][0]).not.toHaveProperty('assumptionEvidence');
      });

      it('continues when the investigation throws', async () => {
        setupWithChanges();
        enableCodeDelegation('code');
        const adapter = mockAdapter([reportOne]);
        investigationRun().mockRejectedValue(new Error('boom'));

        const result = await executeWith(threeSteps, scopedOptions);

        expectRunArguments();
        expect(result).toMatchObject({ type: 'implementation', planProblems: [reportOne] });
        expect(adapter.mock.calls[0][0]).not.toHaveProperty('assumptionEvidence');
        expect(logCalls()).toContainEqual(['WARN', 'implement.precheck.failed error=boom', 'implement-precheck']);
      });

      it('continues without evidence when identify yields no claims', async () => {
        setupWithChanges();
        enableCodeDelegation('code');
        const adapter = mockAdapter([reportOne]);
        investigationRun().mockResolvedValue({ claims: [], reports: [] });

        const result = await executeWith(threeSteps, scopedOptions);

        expectRunArguments();
        expect(result).toMatchObject({ type: 'implementation', planProblems: [reportOne] });
        expect(adapter.mock.calls[0][0]).not.toHaveProperty('assumptionEvidence');
      });

      it('drops claim steps outside the scoped steps', async () => {
        setupWithChanges();
        enableCodeDelegation('code');
        mockAdapter(undefined);
        const [claim] = refutedRun.claims;
        investigationRun().mockResolvedValue({ ...refutedRun, claims: [{ ...claim, steps: [1, 3, 9] }] });

        const result = await executeWith(
          ['Update repo-b/src/x.ts', ...threeSteps.slice(1)], scopedOptions,
        );

        expect(investigationRun()).toHaveBeenCalledTimes(1);
        expect(result).toMatchObject({ planProblems: [{ step: 3 }] });
        expect(result.type === 'implementation' && result.planProblems).toHaveLength(1);
        expect(logCalls()).toContainEqual(['WARN', 'implement.precheck.step-dropped step=1 claim=C1', 'implement-precheck']);
        expect(logCalls()).toContainEqual(['WARN', 'implement.precheck.step-dropped step=9 claim=C1', 'implement-precheck']);
        expect(logCalls()).not.toContainEqual([
          'INFO', 'implement.precheck.refuted step=1 claim=C1', 'implement-precheck',
        ]);
      });

      it('reports one problem per step when a refuted claim spans two steps', async () => {
        setupWithChanges();
        enableCodeDelegation('code');
        mockAdapter(undefined);
        const [claim] = refutedRun.claims;
        investigationRun().mockResolvedValue({ ...refutedRun, claims: [{ ...claim, steps: [2, 3] }] });

        const result = await executeWith(threeSteps, scopedOptions);

        expect(result.type === 'implementation' && result.planProblems?.map(problem => problem.step)).toEqual([2, 3]);
        expect(logCalls()).toContainEqual([
          'INFO', 'implement.precheck.done claims=1 refuted=1 problems=2', 'implement-precheck',
        ]);
      });

      it('warns when a refuted report names an unknown claim', async () => {
        setupWithChanges();
        enableCodeDelegation('code');
        mockAdapter(undefined);
        const [report] = refutedRun.reports;
        investigationRun().mockResolvedValue({ ...refutedRun, reports: [{ ...report, claimId: 'C9' }] });

        const result = await executeWith(threeSteps, scopedOptions);

        expect(investigationRun()).toHaveBeenCalledTimes(1);
        expect(result.type === 'implementation' && result.planProblems).toHaveLength(0);
        expect(logCalls()).toContainEqual([
          'WARN', 'implement.precheck.unusable report=R1 reason=unknown-claim', 'implement-precheck',
        ]);
      });

      it('warns when a refuted report has no evidence', async () => {
        setupWithChanges();
        enableCodeDelegation('code');
        mockAdapter(undefined);
        const [report] = refutedRun.reports;
        investigationRun().mockResolvedValue({ ...refutedRun, reports: [{ ...report, evidence: [] }] });

        const result = await executeWith(threeSteps, scopedOptions);

        expect(investigationRun()).toHaveBeenCalledTimes(1);
        expect(result.type === 'implementation' && result.planProblems).toHaveLength(0);
        expect(logCalls()).toContainEqual([
          'WARN', 'implement.precheck.unusable report=R1 reason=no-evidence', 'implement-precheck',
        ]);
      });

      it('logs start before the investigation and done after it', async () => {
        setupWithChanges();
        enableCodeDelegation('code');
        mockAdapter(undefined);
        investigationRun().mockResolvedValue(refutedRun);

        await executeWith(threeSteps, scopedOptions);

        expect(investigationRun()).toHaveBeenCalledTimes(1);
        const calls = logCalls();
        const startIndex = calls.findIndex(call => call[1] === 'implement.precheck.start');
        expect(startIndex).toBeGreaterThanOrEqual(0);
        const startOrder = (appendToLogFile as jest.Mock).mock.invocationCallOrder[startIndex];
        expect(startOrder).toBeLessThan(investigationRun().mock.invocationCallOrder[0]);
        expect(calls).toContainEqual([
          'INFO', 'implement.precheck.done claims=1 refuted=1 problems=1', 'implement-precheck',
        ]);
        expect(calls.some(call => String(call[1]).startsWith('implement.precheck.start '))).toBe(false);
      });

      it('passes the evidence to every phase and merges problems at finalize', async () => {
        setupWithChanges();
        enableCodeDelegation('code');
        const adapter = mockAdapter(undefined);
        investigationRun().mockResolvedValue(refutedRun);
        const phasedPlan = buildPlan({
          affectedFiles: ['repo-a/src/example.ts'],
          steps: threeSteps.map(description => ({ description })),
          phases: [
            { label: 'One', stepIndices: [1], filePaths: ['repo-a/src/example.ts'], verifyAfter: [] },
            { label: 'Two', stepIndices: [2], filePaths: ['repo-a/src/example.ts'], verifyAfter: [] },
          ],
        });

        const result = await agent.execute(ticketArtifact, phasedPlan, { ...baseOptions, ...scopedOptions });

        expect(investigationRun()).toHaveBeenCalledTimes(1);
        expect(adapter.mock.calls).toHaveLength(2);
        for (const [params] of adapter.mock.calls) {
          expect(params.assumptionEvidence).toContain('helper missing');
        }
        expect(result).toMatchObject({
          planProblems: [{ step: 3, reason: expect.stringContaining('a.ts:4') }],
        });
      });
    });

    it('returns the planProblems reported by the adapter', async () => {
      setupWithChanges();
      mockAdapter([reportOne]);

      const result = await executeWith(['repo-a/src/example.ts: update handler']);

      expect(result).toMatchObject({ type: 'implementation', planProblems: [reportOne] });
    });

    it('maps a reported plan step number to the assessed index when generic steps are filtered out', async () => {
      setupWithChanges();
      const report = { step: 3, reason: 'wrong helper', instead: 'used the shared helper' };
      const outOfScope = { step: 1, reason: 'generic step is moot', instead: 'skipped it' };
      mockAdapter([report, outOfScope]);
      let refreshed: Map<number, string> | undefined;
      planStepVerificationService.run.mockImplementation(async (params: {
        refreshSteps?: (indices: number[]) => Promise<Map<number, string>>;
      }) => {
        refreshed = await params.refreshSteps?.([0, 1]);
        return { sessionId: undefined, summary: undefined, extraPassCount: 0 };
      });

      const result = await executeWith(
        ['Generic setup', 'repo-a/src/example.ts: change A', 'repo-a/src/example.ts: change B'],
        { additionalRepoDirs: ['/tmp/repo-b'] },
      );

      expect(planStepVerificationService.run).toHaveBeenCalledWith(
        expect.objectContaining({ planStepNumbers: [2, 3] }),
      );
      const runParams = planStepVerificationService.run.mock.calls[0][0];
      const fixPrompt = buildPlanStepVerificationPrompt({
        pending: [{ index: 1, status: 'not-done', missing: 'x' }],
        round: 1,
        stepTexts: new Map([[1, 'src/example.ts: change B']]),
        planStepNumbers: runParams.planStepNumbers,
      });
      expect(fixPrompt).toContain('Step 1 (not-done) - plan step 3');
      expect(stepSpecFidelityService.verifyAll.mock.calls[0][0]).toEqual([
        { index: 0, text: 'src/example.ts: change A' },
        { index: 1, text: 'src/example.ts: change B', planProblem: { reason: 'wrong helper', instead: 'used the shared helper' } },
      ]);
      expect(refreshed?.get(0)).toBe('src/example.ts: change A');
      expect(refreshed?.get(1)).toContain('[IMPLEMENTER REPORTED PLAN PROBLEM - plan step 3]');
      expect(refreshed?.get(1)).toContain('Reason: wrong helper');
      expect(refreshed?.get(1)).toContain('Done instead: used the shared helper');
      expect(result).toMatchObject({ planProblems: [report, outOfScope] });
    });

    it('reports an unfinished step by original plan number when the repo filter drops an earlier step', async () => {
      setupWithChanges();
      mockAdapter(undefined);
      planStepVerificationService.run.mockResolvedValue({
        sessionId: 'sess-1', extraPassCount: 0,
        summary: createStepVerificationSummary({
          done: 0, pending: 1, assessments: [{ index: 1, status: 'not-done', missing: 'x' }],
        }),
      });

      const result = await executeWith([
        'Update repo-b/src/x.ts', 'Update repo-a/src/example.ts: A', 'Update repo-a/src/example.ts: B',
      ]);

      expect(planStepVerificationService.run).toHaveBeenCalledTimes(1);
      expect(planStepVerificationService.run.mock.calls[0][0].planStepNumbers).toEqual([1, 2]);
      expect(result).toMatchObject({ type: 'implementation' });
      if (result.type === 'implementation') {
        expect(result.stepVerification?.assessments[0].index).toBe(2);
      }
    });

    it('logs step-fidelity.refresh-failed when the fidelity audit rejects', async () => {
      setupWithChanges();
      stepSpecFidelityService.verifyAll.mockRejectedValue(new Error('ai error'));
      mockAdapter([reportOne]);
      planStepVerificationService.run.mockImplementation(async (params: {
        refreshSteps?: (indices: number[]) => Promise<Map<number, string>>;
      }) => {
        await params.refreshSteps?.([0]);
        return { sessionId: undefined, summary: undefined, extraPassCount: 0 };
      });

      await executeWith(['repo-a/src/example.ts: update handler']);

      expect(stepSpecFidelityService.verifyAll).toHaveBeenCalledTimes(1);
      const [steps, repoDir] = stepSpecFidelityService.verifyAll.mock.calls[0];
      expect(steps).toEqual([{ index: 0, text: 'src/example.ts: update handler', planProblem: { reason: reportOne.reason, instead: reportOne.instead } }]);
      expect(repoDir).toBe('/tmp/repo-a');
      expect((appendToLogFile as jest.Mock).mock.calls).toContainEqual(['WARN', 'step-fidelity.refresh-failed error=ai error', 'step-verification']);
    });

    it('keeps the plan-problem report in the refreshed text when the fidelity audit rejects', async () => {
      setupWithChanges();
      stepSpecFidelityService.verifyAll.mockRejectedValue(new Error('ai error'));
      mockAdapter([reportOne]);
      let refreshed: Map<number, string> | undefined;
      planStepVerificationService.run.mockImplementation(async (params: {
        refreshSteps?: (indices: number[]) => Promise<Map<number, string>>;
      }) => {
        refreshed = await params.refreshSteps?.([0]);
        return { sessionId: undefined, summary: undefined, extraPassCount: 0 };
      });

      await executeWith(['repo-a/src/example.ts: update handler']);

      expect(refreshed?.get(0)).toContain('[IMPLEMENTER REPORTED PLAN PROBLEM - plan step 1]');
      expect(refreshed?.get(0)).toContain(`Reason: ${reportOne.reason}`);
      expect(refreshed?.get(0)).toContain(`Done instead: ${reportOne.instead}`);
    });

    it('keeps the first report for a step across the first pass and fix rounds', async () => {
      setupWithChanges();
      const laterSameStep = { step: 1, reason: 'later reason', instead: 'later alternative' };
      const laterNewStep = { step: 2, reason: 'second reason', instead: 'second alternative' };
      mockAdapter([reportOne], [laterSameStep, laterNewStep]);
      planStepVerificationService.run.mockImplementation(async (params: {
        runFixRound: (prompt: string, sessionId: string) => Promise<unknown>;
      }) => {
        await params.runFixRound('fix prompt', 'sess-1');
        return { sessionId: undefined, summary: undefined, extraPassCount: 0 };
      });

      const result = await executeWith(['repo-a/src/example.ts: one', 'repo-a/src/example.ts: two']);

      expect(result).toMatchObject({ planProblems: [reportOne, laterNewStep] });
    });

    it('calls onRecords once for the first pass with its plan problems as records', async () => {
      setupWithChanges();
      mockAdapter([reportOne]);
      const onRecords = jest.fn();

      await executeWith(['repo-a/src/example.ts: one'], { onRecords });

      expect(onRecords).toHaveBeenCalledTimes(1);
      expect(onRecords.mock.calls[0][0]).toEqual([{
        kind: 'plan-problem', repo: null, stepIndex: 1,
        text: 'resolver differs from plan text | instead: matched the runtime resolver',
        at: expect.any(String),
      }]);
    });

    it('calls onRecords again for each fix round that reports plan problems', async () => {
      setupWithChanges();
      const laterNewStep = { step: 2, reason: 'second reason', instead: 'second alternative' };
      mockAdapter([reportOne], [laterNewStep]);
      planStepVerificationService.run.mockImplementation(async (params: {
        runFixRound: (prompt: string, sessionId: string) => Promise<unknown>;
      }) => {
        await params.runFixRound('fix prompt', 'sess-1');
        return { sessionId: undefined, summary: undefined, extraPassCount: 0 };
      });
      const onRecords = jest.fn();

      await executeWith(['repo-a/src/example.ts: one', 'repo-a/src/example.ts: two'], { onRecords });

      expect(onRecords).toHaveBeenCalledTimes(2);
      expect(onRecords.mock.calls[1][0]).toEqual([expect.objectContaining({ stepIndex: 2, kind: 'plan-problem' })]);
    });

    it('calls onRecords once with no records when a pass reports no plan problems', async () => {
      setupWithChanges();
      mockAdapter(undefined);
      const onRecords = jest.fn();

      await executeWith(['repo-a/src/example.ts: one'], { onRecords });

      expect(onRecords).toHaveBeenCalledTimes(1);
      expect(onRecords.mock.calls[0][0]).toEqual([]);
    });

    it('calls onRecords with deviation records for blocking spec-fidelity errors', async () => {
      setupWithChanges();
      stepSpecFidelityService.verifyAll.mockResolvedValue({
        findingsPerStep: new Map([[0, [{ severity: 'error', claim: 'uses helper', deviation: 'helper missing' }]]]),
        failures: [],
        uncheckedStepIndices: [],
      });
      mockAdapter(undefined);
      planStepVerificationService.run.mockImplementation(async (params: {
        refreshSteps?: (indices: number[]) => Promise<Map<number, string>>;
      }) => {
        await params.refreshSteps?.([0]);
        return { sessionId: undefined, summary: undefined, extraPassCount: 0 };
      });
      const onRecords = jest.fn();

      await executeWith(['repo-a/src/example.ts: one'], { onRecords });

      const deviationCalls = onRecords.mock.calls.filter(([records]) => records.some((r: any) => r.kind === 'deviation'));
      expect(deviationCalls).toHaveLength(1);
      expect(deviationCalls[0][0]).toEqual([{
        kind: 'deviation', repo: null, stepIndex: 1, text: 'uses helper | helper missing', at: expect.any(String),
      }]);
    });

    it('returns the fix adapter planProblems from runVerificationFixRound', async () => {
      setupWithChanges();
      mockAdapter([reportOne]);

      const fix = await (agent as any).runVerificationFixRound(
        ticketArtifact, buildPlan(), baseOptions, resolvedFiles, 'prompt', 'sess-1',
      );

      expect(fix).toEqual({ sessionId: 'sess-1', passCount: undefined, planProblems: [reportOne] });
    });

    it.each([
      ['returns the adapter finalMessage from runFixRoundRecordingPlanProblems', 'Step 3 done in src/a.ts:10'],
      ['returns no finalMessage from runFixRoundRecordingPlanProblems when the adapter omits it', undefined],
    ])('%s', async (_name, finalMessage) => {
      setupWithChanges();
      const adapterSpy = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({
        sessionId: 's2', passCount: 1, planProblems: [], finalMessage,
      } as never);
      const args = {
        ticket: ticketArtifact, scopedPlan: buildPlan(), options: baseOptions, resolved: resolvedFiles,
        planProblemLedger: { add: jest.fn() },
      };

      const result = await (agent as any).runFixRoundRecordingPlanProblems(args, 'fix prompt', 's1');

      expect(adapterSpy).toHaveBeenCalledTimes(1);
      expect(adapterSpy.mock.calls[0][0].options.initialPromptOverride).toBe('fix prompt');
      expect(result).toStrictEqual({ sessionId: 's2', passCount: 1, finalMessage });
    });

    it('returns no planProblems when the fix round fails', async () => {
      setupWithChanges();
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockRejectedValue(new Error('boom'));

      const fix = await (agent as any).runVerificationFixRound(
        ticketArtifact, buildPlan(), baseOptions, resolvedFiles, 'prompt', 'sess-1',
      );

      expect(fix).toEqual({ sessionId: undefined });
    });

    it('rethrows an auth error from the fix round', async () => {
      setupWithChanges();
      const authError = new AiProviderError('authentication failed', undefined, false, 'auth');
      const adapterSpy = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockRejectedValue(authError);

      const fix = (agent as any).runVerificationFixRound(
        ticketArtifact, buildPlan(), baseOptions, resolvedFiles, 'prompt', 'sess-1',
      );

      await expect(fix).rejects.toBe(authError);
      expect(adapterSpy).toHaveBeenCalledTimes(1);
    });

    it('keeps planProblems when merging the verification outcome', () => {
      const merged = (agent as any).mergeVerificationOutcome(
        { type: 'implementation', hasChanges: true, branchName: null, verificationOutcomes: [], planProblems: [reportOne] },
        { sessionId: 'sess-2', summary: undefined, extraPassCount: 1 },
      );

      expect(merged.planProblems).toEqual([reportOne]);
      expect(merged.sessionId).toBe('sess-2');
    });

    it('prints one notice per report and writes all reports into the run artifact', async () => {
      setupWithChanges();
      const second = { step: 2, reason: 'second reason', instead: 'second alternative' };
      mockAdapter([reportOne, second]);
      const appendSpy = jest.spyOn(implementVerification, 'appendPlanProblemsToRunFile')
        .mockImplementation(() => ({}) as never);
      const logSpy = jest.spyOn(console, 'log');

      await executeWith(['repo-a/src/example.ts: one', 'repo-a/src/example.ts: two']);

      const lines = printedMessages(presenter);
      expect(lines.filter(line => line.includes('Plan problem reported for step'))).toHaveLength(2);
      expect(lines.some(line => line.includes(
        'Plan problem reported for step 1: resolver differs from plan text (instead: matched the runtime resolver)',
      ))).toBe(true);
      expect(lines.some(line => line.includes(
        'Plan problem reported for step 2: second reason (instead: second alternative)',
      ))).toBe(true);
      expect(appendSpy).toHaveBeenCalledTimes(1);
      expect(appendSpy).toHaveBeenCalledWith(expect.stringContaining('implement-verification'), [reportOne, second]);
    });

    it('prints only the first sentence of a long report and logs the full text', async () => {
      setupWithChanges();
      const longReport = {
        step: 1,
        reason: `Claim C3 is partly wrong. ${'Detail about line numbers. '.repeat(20)}`,
        instead: `Followed the evidence. ${'More detail. '.repeat(20)}`,
      };
      mockAdapter([longReport]);
      jest.spyOn(implementVerification, 'appendPlanProblemsToRunFile').mockImplementation(() => ({}) as never);

      await executeWith(['repo-a/src/example.ts: one']);

      const notice = printedMessages(presenter).find(line => line.includes('Plan problem reported for step 1'));
      expect(notice).toBe('  Plan problem reported for step 1: Claim C3 is partly wrong. (instead: Followed the evidence.)');
      expect(appendToLogFile).toHaveBeenCalledWith(
        'INFO',
        expect.stringContaining('Detail about line numbers.'),
        'plan-problem',
      );
    });

    it('prints nothing and writes no artifact update when there are no reports', async () => {
      setupWithChanges();
      mockAdapter(undefined);
      const appendSpy = jest.spyOn(implementVerification, 'appendPlanProblemsToRunFile');
      const logSpy = jest.spyOn(console, 'log');

      await executeWith(['repo-a/src/example.ts: one']);

      expect(logSpy.mock.calls.some(([line]) => String(line).includes('Plan problem reported'))).toBe(false);
      expect(appendSpy).not.toHaveBeenCalled();
    });
  });

  describe('plan step verification seam', () => {
    const setupWithChanges = () => {
      jest.spyOn(console, 'log').mockImplementation(() => {});
      jest.spyOn(require('fs'), 'mkdirSync').mockImplementation(() => undefined);
      jest.spyOn(require('fs'), 'writeFileSync').mockImplementation(() => undefined);
      jest.spyOn(require('fs'), 'existsSync').mockImplementation((p: string) =>
        String(p).endsWith('/package.json') || String(p).startsWith('/tmp/repo-a/src/')
      );
      (gitService.getStatus as jest.Mock).mockResolvedValue({
        isClean: () => false,
        modified: ['src/example.ts'],
        staged: [],
        deleted: [],
        renamed: [],
        conflicted: [],
        not_added: [],
        files: [{ path: 'src/example.ts' }],
      });
    };

    afterEach(() => jest.restoreAllMocks());

    it('calls service.run when all conditions are met', async () => {
      setupWithChanges();
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({
        sessionId: 'sess-1', verificationOutcomes: [],
      });

      await agent.execute(
        ticketArtifact,
        buildPlan({ affectedFiles: ['repo-a/src/example.ts'], steps: [{ description: 'Update source file' }] }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true },
      );

      expect(planStepVerificationService.run).toHaveBeenCalled();
    });

    describe('design conformance check', () => {
      const runWithDesignConformance = async (
        enabled: boolean | undefined, screenshotPaths: string[] = ['/designs/a.png'], requested?: boolean,
      ) => {
        setupWithChanges();
        (configService.get as jest.Mock).mockImplementation((key: string, fallback?: unknown) => {
          if (key === 'stages.implement.designConformance') return enabled === undefined ? undefined : { enabled };
          if (key === 'stages.implement.provider') return 'anthropic';
          if (key === 'git.branchPrefixMapping') return { feature: 'feature', fix: 'bugfix', investigate: 'chore' };
          return fallback;
        });
        const mockCheck = jest.fn().mockResolvedValue({ findings: [], passedPaths: [] });
        const internals = agent as unknown as Record<string, unknown>;
        internals.designConformanceService = { check: mockCheck };
        internals.uiDesignScreenshotsStageService = {
          resolveIfEnabled: jest.fn().mockResolvedValue({ screenshots: [], paths: screenshotPaths }),
        };
        (gitService as unknown as { getDiffFromRef: jest.Mock }).getDiffFromRef = jest.fn()
          .mockResolvedValue('diff --git a/src/example.ts b/src/example.ts\n+change\n');
        jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({
          sessionId: 'sess-1', verificationOutcomes: [],
        });

        await agent.execute(
          ticketArtifact,
          buildPlan({ affectedFiles: ['repo-a/src/example.ts'], steps: [{ description: 'Update source file' }] }),
          { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true, ...(requested && { designConformanceRequested: true }) },
        );
        return mockCheck;
      };

      it('calls the conformance check once with screenshots, diff and changed files when enabled', async () => {
        const mockCheck = await runWithDesignConformance(true);

        expect(mockCheck).toHaveBeenCalledTimes(1);
        expect(mockCheck).toHaveBeenCalledWith({
          paths: ['/designs/a.png'],
          passedPaths: [],
          diff: expect.stringContaining('+change'),
          changedFiles: ['src/example.ts'],
          repoDir: '/tmp/repo-a',
        });
        expect(planStepVerificationService.run).toHaveBeenCalled();
      });

      it('never calls the conformance check when disabled', async () => {
        const mockCheck = await runWithDesignConformance(false);

        expect(mockCheck).not.toHaveBeenCalled();
      });

      it('logs why the check was skipped when enabled but the plan lists no screenshots', async () => {
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);

        const mockCheck = await runWithDesignConformance(true, []);

        expect(mockCheck).not.toHaveBeenCalled();
        const lines = printedMessages(presenter);
        expect(lines.some(line => line.includes('design conformance check skipped: the plan artifact lists no uiDesignScreenshots'))).toBe(true);
      });

      it('runs the check without any config when issue was started with --ui-design-screenshots', async () => {
        const mockCheck = await runWithDesignConformance(undefined, ['/designs/a.png'], true);

        expect(mockCheck).toHaveBeenCalledTimes(1);
        expect(mockCheck).toHaveBeenCalledWith(expect.objectContaining({
          paths: ['/designs/a.png'], requested: true, repoDir: '/tmp/repo-a',
        }));
      });

      it('lets the --ui-design-screenshots request override enabled: false', async () => {
        const mockCheck = await runWithDesignConformance(false, ['/designs/a.png'], true);

        expect(mockCheck).toHaveBeenCalledTimes(1);
        expect(mockCheck).toHaveBeenCalledWith(expect.objectContaining({ requested: true }));
      });

      it('keeps enabled: false disabled without the request', async () => {
        const mockCheck = await runWithDesignConformance(false, ['/designs/a.png'], false);

        expect(mockCheck).not.toHaveBeenCalled();
      });

      it('does not run without config and without the request', async () => {
        const mockCheck = await runWithDesignConformance(undefined, ['/designs/a.png'], false);

        expect(mockCheck).not.toHaveBeenCalled();
      });

      it('logs the no-screenshots skip for a requested check when the plan lists none', async () => {
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);

        const mockCheck = await runWithDesignConformance(undefined, [], true);

        expect(mockCheck).not.toHaveBeenCalled();
        const lines = printedMessages(presenter);
        expect(lines.some(line => line.includes('design conformance check skipped'))).toBe(true);
      });

      it('stays silent about skipping when disabled', async () => {
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);

        await runWithDesignConformance(false, []);

        const lines = printedMessages(presenter);
        expect(lines.some(line => line.includes('design conformance check skipped'))).toBe(false);
      });
    });

    describe('design conformance fix rounds', () => {
      const heroFinding = { screenshot: '/designs/a.png', area: 'Hero CTA', deviation: 'Label is lowercase' };
      const navFinding = { screenshot: '/designs/a.png', area: 'Nav bar', deviation: 'Search icon missing' };
      const diffText = 'diff --git a/src/example.ts b/src/example.ts\n+change\n';

      afterEach(() => jest.restoreAllMocks());

      const expectedCheckArgs = {
        paths: ['/designs/a.png'], passedPaths: [], repoDir: '/tmp/repo-a', diff: diffText,
        changedFiles: ['src/example.ts'],
      };

      type LoopSetup = {
        rounds: Array<unknown[] | Error>;
        stallWindow?: number;
        adapterSessionId?: string;
        verifiedSessionId?: string;
        failDiffOnRound?: number;
        passedPathsByRound?: string[][];
      };

      const runLoop = async (setup: LoopSetup) => {
        setupWithChanges();
        (configService.get as jest.Mock).mockImplementation((key: string, fallback?: unknown) => {
          if (key === 'stages.implement.designConformance') {
            return { enabled: true, ...(setup.stallWindow && { stallWindow: setup.stallWindow }) };
          }
          if (key === 'stages.implement.provider') return 'anthropic';
          if (key === 'git.branchPrefixMapping') return { feature: 'feature', fix: 'bugfix', investigate: 'chore' };
          return fallback;
        });
        const mockCheck = jest.fn();
        for (const [index, round] of setup.rounds.entries()) {
          if (round instanceof Error) mockCheck.mockRejectedValueOnce(round);
          else {
            mockCheck.mockResolvedValueOnce({ findings: round, passedPaths: setup.passedPathsByRound?.[index] ?? [] });
          }
        }
        mockCheck.mockResolvedValue({ findings: [], passedPaths: [] });
        const internals = agent as unknown as Record<string, unknown>;
        internals.designConformanceService = { check: mockCheck };
        internals.uiDesignScreenshotsStageService = {
          resolveIfEnabled: jest.fn().mockResolvedValue({ screenshots: [], paths: ['/designs/a.png'] }),
        };
        const mockDiff = jest.spyOn(
          agent as unknown as { collectConformanceDiff: (...diffArgs: unknown[]) => Promise<unknown> },
          'collectConformanceDiff',
        ).mockImplementation(async () => {
          if (mockDiff.mock.calls.length === setup.failDiffOnRound) throw new Error('reset failed');
          return { diff: diffText, changedFiles: ['src/example.ts'] };
        });
        planStepVerificationService.run.mockResolvedValue({
          sessionId: setup.verifiedSessionId, summary: undefined, extraPassCount: 0,
        });
        jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({
          sessionId: setup.adapterSessionId, verificationOutcomes: [],
        });
        const mockFixRound = jest.spyOn(
          agent as unknown as { runVerificationFixRound: (...fixArgs: unknown[]) => Promise<unknown> },
          'runVerificationFixRound',
        ).mockResolvedValue({ sessionId: 'sess-fix', passCount: 0, planProblems: [] });
        const mockPersist = jest.spyOn(implementVerification, 'appendDesignConformanceToRunFile')
          .mockReturnValue(undefined as never);

        await agent.execute(
          ticketArtifact,
          buildPlan({ affectedFiles: ['repo-a/src/example.ts'], steps: [{ description: 'Update source file' }] }),
          { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true },
        );
        return { mockCheck, mockFixRound, mockPersist, mockDiff };
      };

      type LoopMocks = Awaited<ReturnType<typeof runLoop>>;

      const expectChecks = ({ mockCheck, mockDiff }: LoopMocks, rounds: number, diffCalls = rounds): void => {
        expect(mockCheck).toHaveBeenCalledTimes(rounds);
        for (let round = 1; round <= rounds; round++) {
          expect(mockCheck).toHaveBeenNthCalledWith(round, expectedCheckArgs);
        }
        expect(mockDiff).toHaveBeenCalledTimes(diffCalls);
        for (const [diffArgs, screenshotCount] of mockDiff.mock.calls) {
          expect(diffArgs).toEqual(expect.objectContaining({ options: expect.objectContaining({ repoDir: '/tmp/repo-a' }) }));
          expect(screenshotCount).toBe(1);
        }
      };

      const expectFixRoundSession = ({ mockFixRound }: LoopMocks, callIndex: number, sessionId: string): string => {
        const [, , options, , prompt, resumedSessionId] = mockFixRound.mock.calls[callIndex];
        expect(options).toEqual(expect.objectContaining({ repoDir: '/tmp/repo-a' }));
        expect(resumedSessionId).toBe(sessionId);
        return String(prompt);
      };

      it('runs one fix round with the round-1 deviation and reports nothing once resolved', async () => {
        const mocks = await runLoop({
          rounds: [[heroFinding], []], adapterSessionId: 'sess-1', verifiedSessionId: 'sess-1',
        });

        expectChecks(mocks, 2);
        expect(mocks.mockFixRound).toHaveBeenCalledTimes(1);
        expect(expectFixRoundSession(mocks, 0, 'sess-1')).toContain('Label is lowercase');
        expect(mocks.mockPersist).not.toHaveBeenCalled();
      });

      it('passes screenshots that already passed to the next round so they are not rechecked', async () => {
        const mocks = await runLoop({
          rounds: [[heroFinding], []], adapterSessionId: 'sess-1', verifiedSessionId: 'sess-1',
          passedPathsByRound: [['/designs/b.png'], []],
        });

        expect(mocks.mockCheck).toHaveBeenNthCalledWith(1, expect.objectContaining({ passedPaths: [] }));
        expect(mocks.mockCheck).toHaveBeenNthCalledWith(2, expect.objectContaining({ passedPaths: ['/designs/b.png'] }));
      });

      it('rechecks screenshots skipped in the last round once after the loop and reports regressions', async () => {
        const mocks = await runLoop({
          rounds: [[heroFinding], [], [navFinding]], adapterSessionId: 'sess-1', verifiedSessionId: 'sess-1',
          passedPathsByRound: [['/designs/b.png'], []],
        });

        expect(mocks.mockCheck).toHaveBeenCalledTimes(3);
        expect(mocks.mockCheck).toHaveBeenNthCalledWith(
          3, expect.objectContaining({ paths: ['/designs/b.png'], passedPaths: [] }),
        );
        expect(mocks.mockFixRound).toHaveBeenCalledTimes(1);
        expect(mocks.mockPersist).toHaveBeenCalledWith(expect.any(String), [navFinding]);
      });

      it('does not recheck when no screenshot was skipped', async () => {
        const mocks = await runLoop({ rounds: [[heroFinding], []], adapterSessionId: 'sess-1', verifiedSessionId: 'sess-1' });

        expectChecks(mocks, 2);
      });

      it('stops after stallWindow rounds without progress and reports only the final findings', async () => {
        const mocks = await runLoop({
          rounds: [[heroFinding], [heroFinding]],
          stallWindow: 2, adapterSessionId: 'sess-1', verifiedSessionId: 'sess-1',
        });

        expectChecks(mocks, 2);
        expect(mocks.mockFixRound).toHaveBeenCalledTimes(1);
        const prompt = expectFixRoundSession(mocks, 0, 'sess-1');
        expect(prompt).toContain('stall window: 2');
        expect(prompt).toContain('Label is lowercase');
        expect(mocks.mockPersist).toHaveBeenCalledTimes(1);
        expect(mocks.mockPersist).toHaveBeenCalledWith(expect.any(String), [heroFinding]);
      });

      it('stops after the default window of 3 rounds when stallWindow is not configured', async () => {
        const mocks = await runLoop({
          rounds: [[heroFinding], [heroFinding], [heroFinding]],
          adapterSessionId: 'sess-1', verifiedSessionId: 'sess-1',
        });

        expectChecks(mocks, 3);
        expect(mocks.mockFixRound).toHaveBeenCalledTimes(2);
        expect(expectFixRoundSession(mocks, 0, 'sess-1')).toContain('stall window: 3');
        expect(mocks.mockPersist).toHaveBeenCalledTimes(1);
        expect(mocks.mockPersist).toHaveBeenCalledWith(expect.any(String), [heroFinding]);
      });

      it('sends only the still-pending finding to the next fix round', async () => {
        const mocks = await runLoop({
          rounds: [[heroFinding, navFinding], [navFinding], []], adapterSessionId: 'sess-1', verifiedSessionId: 'sess-1',
        });

        expectChecks(mocks, 3);
        expect(mocks.mockFixRound).toHaveBeenCalledTimes(2);
        const firstPrompt = expectFixRoundSession(mocks, 0, 'sess-1');
        expect(firstPrompt).toContain('Label is lowercase');
        expect(firstPrompt).toContain('Search icon missing');
        const secondPrompt = expectFixRoundSession(mocks, 1, 'sess-fix');
        expect(secondPrompt).toContain('Search icon missing');
        expect(secondPrompt).not.toContain('Label is lowercase');
        expect(mocks.mockPersist).not.toHaveBeenCalled();
      });

      it('reports a finding first raised in the final round instead of dropping it', async () => {
        const mocks = await runLoop({
          rounds: [[heroFinding], [navFinding]], adapterSessionId: 'sess-1', verifiedSessionId: 'sess-1',
        });

        expectChecks(mocks, 2);
        expect(mocks.mockFixRound).toHaveBeenCalledTimes(1);
        expect(mocks.mockPersist).toHaveBeenCalledTimes(1);
        expect(mocks.mockPersist).toHaveBeenCalledWith(expect.any(String), [navFinding]);
      });

      it('resumes the fix round from the post-verification session id', async () => {
        const mocks = await runLoop({
          rounds: [[heroFinding], []], adapterSessionId: 'sess-pre', verifiedSessionId: 'sess-verified',
        });

        expectChecks(mocks, 2);
        expect(mocks.mockFixRound).toHaveBeenCalledTimes(1);
        expectFixRoundSession(mocks, 0, 'sess-verified');
        expect(mocks.mockPersist).not.toHaveBeenCalled();
      });

      it('reports round 1 findings once when the round 2 diff collection fails', async () => {
        const mocks = await runLoop({
          rounds: [[heroFinding]], failDiffOnRound: 2,
          adapterSessionId: 'sess-1', verifiedSessionId: 'sess-1',
        });

        expectChecks(mocks, 1, 2);
        expect(mocks.mockFixRound).toHaveBeenCalledTimes(1);
        expect(expectFixRoundSession(mocks, 0, 'sess-1')).toContain('Label is lowercase');
        expect(mocks.mockPersist).toHaveBeenCalledTimes(1);
        expect(mocks.mockPersist).toHaveBeenCalledWith(expect.any(String), [heroFinding]);
      });

      it('skips fix rounds and reports round 1 findings when there is no session id', async () => {
        const mocks = await runLoop({ rounds: [[heroFinding]] });

        expectChecks(mocks, 1);
        expect(mocks.mockFixRound).not.toHaveBeenCalled();
        expect(mocks.mockPersist).toHaveBeenCalledTimes(1);
        expect(mocks.mockPersist).toHaveBeenCalledWith(expect.any(String), [heroFinding]);
      });
    });

    it('threads configured mode and assessor target to verification', async () => {
      setupWithChanges();
      (configService.get as jest.Mock).mockImplementation((key: string, fallback?: unknown) => {
        if (key === 'stages.implement.planStepVerification') {
          return { mode: 'pull', provider: 'openai', model: 'gpt-5.6-terra' };
        }
        if (key === 'stages.implement.provider') return 'anthropic';
        if (key === 'git.branchPrefixMapping') return { feature: 'feature', fix: 'bugfix', investigate: 'chore' };
        return fallback;
      });
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({
        sessionId: 'sess-1', verificationOutcomes: [],
      });

      await agent.execute(
        ticketArtifact,
        buildPlan({ affectedFiles: ['repo-a/src/example.ts'], steps: [{ description: 'Update source file' }] }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true },
      );

      expect(planStepVerificationService.run).toHaveBeenCalledWith(expect.objectContaining({
        modeDirective: { source: 'user', mode: 'pull' }, assessorProvider: 'openai', assessorModel: 'gpt-5.6-terra',
      }));
    });

    it('uses the implement provider for a model-only assessor override', async () => {
      setupWithChanges();
      (configService.get as jest.Mock).mockImplementation((key: string, fallback?: unknown) => {
        if (key === 'stages.implement.planStepVerification') return { model: 'claude-sonnet-4-6' };
        if (key === 'stages.implement.provider') return 'anthropic';
        if (key === 'git.branchPrefixMapping') return { feature: 'feature', fix: 'bugfix', investigate: 'chore' };
        return fallback;
      });
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({ sessionId: 'sess-1', verificationOutcomes: [] });
      await agent.execute(ticketArtifact, buildPlan({ affectedFiles: ['repo-a/src/example.ts'], steps: [{ description: 'Update source file' }] }), {
        trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true,
      });
      expect(planStepVerificationService.run).toHaveBeenCalledWith(expect.objectContaining({
        assessorProvider: 'anthropic', assessorModel: 'claude-sonnet-4-6',
      }));
    });

    describe('auto mode directive', () => {
      afterEach(() => jest.restoreAllMocks());

      const mockConfig = (values: Record<string, unknown>): void => {
        (configService.get as jest.Mock).mockImplementation((key: string, fallback?: unknown) => {
          if (key === 'git.branchPrefixMapping') return { feature: 'feature', fix: 'bugfix', investigate: 'chore' };
          return key in values ? values[key] : fallback;
        });
      };

      const runAgent = async (): Promise<void> => {
        jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({
          sessionId: 'sess-1', verificationOutcomes: [],
        });
        await agent.execute(
          ticketArtifact,
          buildPlan({ affectedFiles: ['repo-a/src/example.ts'], steps: [{ description: 'Update source file' }] }),
          { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true },
        );
      };

      it('yields an auto directive and omits unset assessor target keys when no mode is configured', async () => {
        setupWithChanges();
        await runAgent();
        const params = planStepVerificationService.run.mock.calls[0][0];
        expect(params.modeDirective).toEqual({ source: 'auto', complexity: 'medium', pullSupported: true });
        expect(params).not.toHaveProperty('mode');
        expect(params).not.toHaveProperty('assessorProvider');
        expect(params).not.toHaveProperty('assessorModel');
        expect(params).not.toHaveProperty('assessorBackend');
      });

      it('passes no assessor overrides when planStepVerification is an empty block, so the implement target applies', async () => {
        setupWithChanges();
        mockConfig({ 'stages.implement.planStepVerification': {} });
        await runAgent();
        expect(planStepVerificationService.run).toHaveBeenCalledTimes(1);
        const params = planStepVerificationService.run.mock.calls[0][0];
        expect(params).not.toHaveProperty('assessorProvider');
        expect(params).not.toHaveProperty('assessorModel');
        expect(params).not.toHaveProperty('assessorBackend');
        expect(planStepVerificationService.logSkip).not.toHaveBeenCalled();
      });

      it.each([
        [
          'the ai entry of a different assessor provider',
          { provider: 'openai', model: 'gpt-6.1-terra' },
          { 'stages.implement.backend': 'agent', 'ai.providers': [{ provider: 'openai', backend: 'cli' }] },
          'cli',
        ],
        [
          'the stage default when a different assessor provider has no ai entry',
          { provider: 'openai', model: 'gpt-6.1-terra' },
          { 'stages.implement.backend': 'cli', 'ai.providers': [{ provider: 'anthropic', backend: 'cli' }] },
          'agent',
        ],
        [
          'the implement stage backend when only a model is set',
          { model: 'claude-haiku-4-5-20251001' },
          { 'stages.implement.backend': 'cli' },
          'cli',
        ],
        [
          'the implement stage backend when the assessor names the implement provider',
          { provider: 'anthropic', model: 'claude-haiku-4-5-20251001' },
          { 'stages.implement.backend': 'cli' },
          'cli',
        ],
        [
          'the configured backend over every inherited value',
          { provider: 'openai', model: 'gpt-6.1-terra', backend: 'standard' },
          { 'stages.implement.backend': 'agent', 'ai.providers': [{ provider: 'openai', backend: 'cli' }] },
          'standard',
        ],
      ])('resolves the assessor backend from %s', (_name, block, values, expectedBackend) => {
        mockConfig({ 'stages.implement.provider': 'anthropic', ...values });
        const { assessorBackend } = (agent as unknown as {
          resolveAssessorTarget: (cfg: Record<string, unknown>) => { assessorBackend?: string };
        }).resolveAssessorTarget(block);
        expect(assessorBackend).toBe(expectedBackend);
      });

      it('marks pull unsupported when the assessor provider is outside anthropic and openai', async () => {
        setupWithChanges();
        mockConfig({ 'stages.implement.planStepVerification': { provider: 'google' } });
        await runAgent();
        expect(planStepVerificationService.run.mock.calls[0][0].modeDirective).toMatchObject({
          source: 'auto', pullSupported: false,
        });
      });

      it('resolves an unset assessor provider through stages.implement.provider, ai.provider, then anthropic', () => {
        const supports = (values: Record<string, unknown>): boolean => {
          mockConfig(values);
          return (agent as unknown as { resolvePullAssessorSupport: (cfg: undefined) => boolean })
            .resolvePullAssessorSupport(undefined);
        };
        expect(supports({})).toBe(true);
        expect(supports({ 'ai.provider': 'google' })).toBe(false);
        expect(supports({ 'ai.provider': 'google', 'stages.implement.provider': 'openai' })).toBe(true);
        expect(supports({ 'ai.provider': 'openai', 'stages.implement.provider': 'deepseek' })).toBe(false);
        expect(supports({ 'ai.provider': 'openai' })).toBe(true);
      });

      it('lets an explicit assessor provider override the implement provider', async () => {
        setupWithChanges();
        mockConfig({
          'stages.implement.provider': 'anthropic',
          'stages.implement.planStepVerification': { provider: 'deepseek' },
        });
        await runAgent();
        expect(planStepVerificationService.run.mock.calls[0][0].modeDirective).toMatchObject({ pullSupported: false });
      });
    });

    it('skips service.run when cfg.enabled is false', async () => {
      setupWithChanges();
      (configService.get as jest.Mock).mockImplementation((key: string, fallback?: unknown) => {
        if (key === 'stages.implement.planStepVerification') return { enabled: false };
        if (key === 'stages.implement.verificationConditions') return undefined;
        if (key === 'stages.implement.provider') return 'anthropic';
        if (key === 'git.branchPrefixMapping') return { feature: 'feature', fix: 'bugfix', investigate: 'chore' };
        return fallback;
      });
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({
        sessionId: 'sess-1', verificationOutcomes: [],
      });

      await agent.execute(
        ticketArtifact,
        buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true },
      );

      expect(planStepVerificationService.run).not.toHaveBeenCalled();
    });

    it('skips service.run when isNewRepo is true', async () => {
      setupWithChanges();
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({
        sessionId: 'sess-1', verificationOutcomes: [],
      });

      await agent.execute(
        ticketArtifact,
        buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true, isNewRepo: true },
      );

      expect(planStepVerificationService.run).not.toHaveBeenCalled();
    });

    it('skips service.run when commit policy allows commits (low estimated complexity)', async () => {
      setupWithChanges();
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({
        sessionId: 'sess-1', verificationOutcomes: [],
      });

      await agent.execute(
        ticketArtifact,
        buildPlan({ affectedFiles: ['repo-a/src/example.ts'], estimatedComplexity: 'low' }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true },
      );

      expect(planStepVerificationService.run).not.toHaveBeenCalled();
    });

    it('still calls service.run for medium estimated complexity, which now allows direct commits', async () => {
      setupWithChanges();
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({
        sessionId: 'sess-1', verificationOutcomes: [],
      });

      await agent.execute(
        ticketArtifact,
        buildPlan({ affectedFiles: ['repo-a/src/example.ts'], estimatedComplexity: 'medium' }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true },
      );

      expect(planStepVerificationService.run).toHaveBeenCalled();
    });

    it('threads verificationOutcomes and commitPolicy into planStepVerification.run params', async () => {
      setupWithChanges();
      const outcome = { id: 'v1', command: 'yarn test src/foo.spec.ts', policy: 'enforced' as const, status: 'passed' as const };
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({
        sessionId: 'sess-1', verificationOutcomes: [outcome],
      });

      await agent.execute(
        ticketArtifact,
        buildPlan({ affectedFiles: ['repo-a/src/example.ts'], steps: [{ description: 'Update source file' }] }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true },
      );

      expect(planStepVerificationService.run).toHaveBeenCalledWith(expect.objectContaining({
        verificationOutcomes: [outcome],
        commitPolicy: { allowsCommit: true, complexity: 'medium' },
      }));
    });

    it('omits verificationOutcomes key but always includes commitPolicy when outcomes are empty', async () => {
      setupWithChanges();
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({
        sessionId: 'sess-1', verificationOutcomes: [],
      });

      await agent.execute(
        ticketArtifact,
        buildPlan({ affectedFiles: ['repo-a/src/example.ts'], steps: [{ description: 'Update source file' }] }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true },
      );

      const params = planStepVerificationService.run.mock.calls[0][0];
      expect(params).not.toHaveProperty('verificationOutcomes');
      expect(params.commitPolicy).toEqual({ allowsCommit: true, complexity: 'medium' });
    });

    it('attaches stepVerification to result when summary is present', async () => {
      setupWithChanges();
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({
        sessionId: 'sess-1', verificationOutcomes: [],
      });
      planStepVerificationService.run.mockResolvedValue({
        sessionId: 'sess-2',
        summary: createStepVerificationSummary(),
        extraPassCount: 0,
      });

      const result = await agent.execute(
        ticketArtifact,
        buildPlan({ affectedFiles: ['repo-a/src/example.ts'], steps: [{ description: 'Update source file' }] }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true },
      );

      expect(result.type).toBe('implementation');
      if (result.type === 'implementation') {
        expect(result.stepVerification).toEqual(createStepVerificationSummary());
        expect(warnIfImplementationIncomplete(result)).toEqual([]);
      }
    });

    it('accumulates extraPassCount from service into passCount', async () => {
      setupWithChanges();
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({
        sessionId: 'sess-1', verificationOutcomes: [],
      });
      planStepVerificationService.run.mockResolvedValue({
        sessionId: 'sess-2',
        summary: createStepVerificationSummary(),
        extraPassCount: 3,
      });

      const result = await agent.execute(
        ticketArtifact,
        buildPlan({ affectedFiles: ['repo-a/src/example.ts'], steps: [{ description: 'Update source file' }] }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true },
      );

      expect(result.type).toBe('implementation');
      if (result.type === 'implementation') {
        expect(result.passCount).toBe(3);
      }
    });

    it('retains incomplete assessments and blocks completion', async () => {
      setupWithChanges();
      const mockBackend = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({
        sessionId: 'sess-1', verificationOutcomes: [],
      });
      const summary = createStepVerificationSummary({
        done: 0, pending: 0, suppressed: 1,
        assessments: [{ index: 4, status: 'partially-done', missing: 'missing proof' }],
      });
      planStepVerificationService.run.mockResolvedValue({ sessionId: 'sess-2', summary, extraPassCount: 0 });

      const result = await agent.execute(
        ticketArtifact,
        buildPlan({ affectedFiles: ['repo-a/src/example.ts'], steps: [{ description: 'Update source file' }] }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true },
      );

      expect(mockBackend).toHaveBeenCalled();
      expect(mockBackend.mock.calls[0]).toBeDefined();
      expect(planStepVerificationService.run).toHaveBeenCalled();
      expect(planStepVerificationService.run.mock.calls[0][0]).toEqual(expect.objectContaining({ sessionId: 'sess-1' }));
      expect(result.type).toBe('implementation');
      if (result.type === 'implementation') expect(result.stepVerification).toEqual(summary);
      expect(warnIfImplementationIncomplete(result).join()).toContain('step 5: missing proof');
    });

    it('refreshes sessionId from service outcome', async () => {
      setupWithChanges();
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({
        sessionId: 'sess-1', verificationOutcomes: [],
      });
      planStepVerificationService.run.mockResolvedValue({
        sessionId: 'sess-updated',
        summary: undefined,
        extraPassCount: 0,
      });

      const result = await agent.execute(
        ticketArtifact,
        buildPlan({ affectedFiles: ['repo-a/src/example.ts'], steps: [{ description: 'Update source file' }] }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true },
      );

      expect(result.type).toBe('implementation');
      if (result.type === 'implementation') {
        expect(result.sessionId).toBe('sess-updated');
      }
    });

    it('skips service.run in multi-repo mode when all steps are generic (no repo-prefixed path)', async () => {
      setupWithChanges();
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({
        sessionId: 'sess-1', verificationOutcomes: [],
      });

      await agent.execute(
        ticketArtifact,
        buildPlan({
          affectedFiles: ['repo-a/src/example.ts'],
          steps: [{ description: 'Run the tests' }, { description: 'Confirm existing behaviour' }],
        }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true, additionalRepoDirs: ['/tmp/repo-b'] },
      );

      expect(planStepVerificationService.run).not.toHaveBeenCalled();
    });

    it('passes only repo-prefixed steps to service.run in multi-repo mode', async () => {
      setupWithChanges();
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({
        sessionId: 'sess-1', verificationOutcomes: [],
      });

      await agent.execute(
        ticketArtifact,
        buildPlan({
          affectedFiles: ['repo-a/src/example.ts'],
          steps: [{ description: 'Run the tests' }, { description: 'repo-a/src/example.ts: update handler' }],
        }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true, additionalRepoDirs: ['/tmp/repo-b'] },
      );

      expect(planStepVerificationService.run).toHaveBeenCalledWith(
        expect.objectContaining({ steps: ['repo-a/src/example.ts: update handler'] }),
      );
    });

    it('does not zero out assessedSteps when steps use the "<repo> — src/..." planner format', async () => {
      setupWithChanges();
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({
        sessionId: 'sess-1', verificationOutcomes: [],
      });

      await agent.execute(
        ticketArtifact,
        buildPlan({
          affectedFiles: ['repo-a/src/example.ts'],
          steps: [{ description: 'repo-a — in src/example.ts add endpoint' }],
          estimatedComplexity: 'high',
        }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true, additionalRepoDirs: ['/tmp/repo-b'] },
      );

      expect(planStepVerificationService.run).toHaveBeenCalled();
    });

    it('logs skip reason "disabled" when cfg.enabled is false', async () => {
      setupWithChanges();
      (configService.get as jest.Mock).mockImplementation((key: string, fallback?: unknown) => {
        if (key === 'stages.implement.planStepVerification') return { enabled: false };
        if (key === 'stages.implement.verificationConditions') return undefined;
        if (key === 'stages.implement.provider') return 'anthropic';
        if (key === 'git.branchPrefixMapping') return { feature: 'feature', fix: 'bugfix', investigate: 'chore' };
        return fallback;
      });
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({
        sessionId: 'sess-1', verificationOutcomes: [],
      });

      await agent.execute(
        ticketArtifact,
        buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true },
      );

      expect(planStepVerificationService.logSkip).toHaveBeenCalledWith('disabled', true);
    });

    it('logs skip reason "no-changes" when result has no changes', async () => {
      gitService.getChangeSignature.mockResolvedValue('unchanged');
      jest.spyOn(console, 'log').mockImplementation(() => {});
      (gitService.getStatus as jest.Mock).mockResolvedValue({
        isClean: () => true,
        modified: [],
        staged: [],
        deleted: [],
        renamed: [],
        conflicted: [],
        not_added: [],
        files: [],
      });
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({
        sessionId: 'sess-1', verificationOutcomes: [],
      });

      await agent.execute(
        ticketArtifact,
        buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true },
      );

      expect(planStepVerificationService.logSkip).toHaveBeenCalledWith('no-changes', true);
    });

    it('logs skip reason "no-assessed-steps" when all steps are generic in multi-repo mode', async () => {
      setupWithChanges();
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({
        sessionId: 'sess-1', verificationOutcomes: [],
      });

      await agent.execute(
        ticketArtifact,
        buildPlan({
          affectedFiles: ['repo-a/src/example.ts'],
          steps: [{ description: 'Run the tests' }, { description: 'Update CHANGELOG' }],
        }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true, additionalRepoDirs: ['/tmp/repo-b'] },
      );

      expect(planStepVerificationService.logSkip).toHaveBeenCalledWith('no-assessed-steps', true);
    });

    it('logs skip reason "new-repo" when isNewRepo is true', async () => {
      setupWithChanges();
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({
        sessionId: 'sess-1', verificationOutcomes: [],
      });

      await agent.execute(
        ticketArtifact,
        buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true, isNewRepo: true },
      );

      expect(planStepVerificationService.logSkip).toHaveBeenCalledWith('new-repo', true);
    });

    it('logs skip reason "low-complexity" for low estimated complexity', async () => {
      setupWithChanges();
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({
        sessionId: 'sess-1', verificationOutcomes: [],
      });

      await agent.execute(
        ticketArtifact,
        buildPlan({ affectedFiles: ['repo-a/src/example.ts'], estimatedComplexity: 'low' }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true },
      );

      expect(planStepVerificationService.logSkip).toHaveBeenCalledWith(
        'low-complexity',
        true,
      );
    });

    it.each([
      new Error('network failure'),
      new AiProviderError('authentication failed', undefined, false, 'auth'),
      new ConfigurationError('unsupported provider'),
      new ExecutionError('Failed to spawn claude: ENOENT'),
    ])(
      'propagates verification error %s', async failure => {
        setupWithChanges();
        const mockBackend = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({
          sessionId: 'sess-1', verificationOutcomes: [],
        });
        planStepVerificationService.run.mockRejectedValue(failure);

        await expect(agent.execute(
          ticketArtifact,
          buildPlan({ affectedFiles: ['repo-a/src/example.ts'], steps: [{ description: 'repo-a/src/example.ts: update' }] }),
          { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true },
        )).rejects.toBe(failure);
        expect(mockBackend).toHaveBeenCalled();
        expect(mockBackend.mock.calls[0]).toBeDefined();
        expect(planStepVerificationService.run).toHaveBeenCalled();
        expect(planStepVerificationService.run.mock.calls[0][0]).toEqual(expect.objectContaining({ sessionId: 'sess-1' }));
        expect((appendToLogFile as jest.Mock).mock.calls).not.toContainEqual(expect.arrayContaining(
          [expect.stringContaining('WARN'), expect.stringContaining('step-verify.unexpected')],
        ));
        expect(presenter.agentLine.mock.calls.map(call => call[2])).not.toContain('warning');
      });

    const exhaustedSummary = {
      assessments: [{ index: 0, status: 'unverifiable' as const, missing: 'Assessment exhausted: x' }],
      rounds: 0, done: 0, pending: 0, unverifiable: 1, suppressed: 0,
    };

    it('warns and returns the unverified result when step assessment fails', async () => {
      setupWithChanges();
      const mockBackend = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({
        sessionId: 'sess-1', verificationOutcomes: [],
      });
      const failure = new StepAssessmentExhaustedError(
        'Step assessment failed for unfinished steps: 1',
        { sessionId: 'sess-1', extraPassCount: 0, summary: exhaustedSummary },
      );
      planStepVerificationService.run.mockRejectedValue(failure);

      const result = await agent.execute(
        ticketArtifact,
        buildPlan({ affectedFiles: ['repo-a/src/example.ts'], steps: [{ description: 'repo-a/src/example.ts: update' }] }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true },
      );

      expect(result).toMatchObject({ type: 'implementation', sessionId: 'sess-1' });
      expect(mockBackend).toHaveBeenCalled();
      expect(planStepVerificationService.run).toHaveBeenCalledTimes(1);
      expect(presenter.agentLine.mock.calls.map(call => call[2])).toContain('warning');
      expect((appendToLogFile as jest.Mock).mock.calls).toContainEqual([
        'WARN', 'step-verify.unexpected cause=Step assessment failed for unfinished steps: 1', 'step-verification',
      ]);
    });

    it('keeps fix-round session and pass count when step assessment exhausts', async () => {
      setupWithChanges();
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({
        sessionId: 'sess-1', verificationOutcomes: [],
      });
      const plan = buildPlan({
        affectedFiles: ['repo-a/src/example.ts'], steps: [{ description: 'repo-a/src/example.ts: update' }],
      });
      const options = { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true };
      planStepVerificationService.run.mockResolvedValueOnce({
        sessionId: 'sess-1', summary: undefined, extraPassCount: 0,
      });
      const baseline = await agent.execute(ticketArtifact, plan, options);
      const baselinePassCount = (baseline as { passCount?: number }).passCount ?? 0;
      planStepVerificationService.run.mockRejectedValueOnce(new StepAssessmentExhaustedError(
        'Step assessment failed for unfinished steps: 1',
        { sessionId: 'sess-2', extraPassCount: 3, summary: exhaustedSummary },
      ));

      const result = await agent.execute(ticketArtifact, plan, options);

      expect(result).toMatchObject({ type: 'implementation', sessionId: 'sess-2' });
      expect((result as { passCount?: number }).passCount).toBe(baselinePassCount + 3);
      expect(result).toMatchObject({ stepVerification: exhaustedSummary });
      expect(planStepVerificationService.run).toHaveBeenCalledTimes(2);
      expect(planStepVerificationService.run.mock.calls[1][0]).toEqual(expect.objectContaining({ sessionId: 'sess-1' }));
      expect(presenter.agentLine.mock.calls.map(call => call[2])).toContain('warning');
      expect((appendToLogFile as jest.Mock).mock.calls).toContainEqual([
        'WARN', 'step-verify.unexpected cause=Step assessment failed for unfinished steps: 1', 'step-verification',
      ]);
    });
  });

  describe('spec fidelity enrichment', () => {
    const setupWithChanges = () => {
      jest.spyOn(console, 'log').mockImplementation(() => {});
      jest.spyOn(require('fs'), 'mkdirSync').mockImplementation(() => undefined);
      jest.spyOn(require('fs'), 'writeFileSync').mockImplementation(() => undefined);
      jest.spyOn(require('fs'), 'existsSync').mockImplementation((p: string) =>
        String(p).endsWith('/package.json') || String(p).startsWith('/tmp/repo-a/src/')
      );
      (gitService.getStatus as jest.Mock).mockResolvedValue({
        isClean: () => false,
        modified: ['src/example.ts'],
        staged: [],
        deleted: [],
        renamed: [],
        conflicted: [],
        not_added: [],
        files: [{ path: 'src/example.ts' }],
      });
    };

    afterEach(() => jest.restoreAllMocks());

    it('calls verifyAll with assessedSteps when planStepVerification is active', async () => {
      setupWithChanges();
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({
        sessionId: 'sess-1', verificationOutcomes: [],
      });

      await agent.execute(
        ticketArtifact,
        buildPlan({ affectedFiles: ['repo-a/src/example.ts'], steps: [{ description: 'Update source file' }] }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true },
      );

      expect(stepSpecFidelityService.verifyAll).toHaveBeenCalledWith(
        [{ index: 0, text: 'Update source file' }],
        expect.any(String),
        {
          baseRef: expect.any(String),
          assessorTarget: { assessorProvider: undefined, assessorModel: undefined, assessorBackend: undefined },
          concurrency: 2,
        },
      );
    });

    it('does not call verifyAll when planStepVerification is skipped due to cfg.enabled false', async () => {
      setupWithChanges();
      (configService.get as jest.Mock).mockImplementation((key: string, fallback?: unknown) => {
        if (key === 'stages.implement.planStepVerification') return { enabled: false };
        if (key === 'stages.implement.verificationConditions') return undefined;
        if (key === 'stages.implement.provider') return 'anthropic';
        if (key === 'git.branchPrefixMapping') return { feature: 'feature', fix: 'bugfix', investigate: 'chore' };
        return fallback;
      });
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({
        sessionId: 'sess-1', verificationOutcomes: [],
      });

      await agent.execute(
        ticketArtifact,
        buildPlan({ affectedFiles: ['repo-a/src/example.ts'] }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true },
      );

      expect(stepSpecFidelityService.verifyAll).not.toHaveBeenCalled();
    });

    it('passes a refreshSteps callback to PlanStepVerificationService when fidelity is active', async () => {
      setupWithChanges();
      stepSpecFidelityService.verifyAll.mockResolvedValue({
        findingsPerStep: new Map([[0, [{ severity: 'error', claim: '/\\.ts$/', deviation: 'diff uses /\\.js$/' }]]]),
        failures: [],
        uncheckedStepIndices: [],
      });
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({
        sessionId: 'sess-1', verificationOutcomes: [],
      });

      await agent.execute(
        ticketArtifact,
        buildPlan({ affectedFiles: ['repo-a/src/example.ts'], steps: [{ description: 'Add regex /\\.ts$/' }] }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true },
      );

      expect(planStepVerificationService.run).toHaveBeenCalledWith(
        expect.objectContaining({ refreshSteps: expect.any(Function) }),
      );
    });

    it('does not throw and returns implementation result when verifyAll rejects', async () => {
      setupWithChanges();
      stepSpecFidelityService.verifyAll.mockRejectedValue(new Error('ai error'));
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({
        sessionId: 'sess-1', verificationOutcomes: [],
      });

      const result = await agent.execute(
        ticketArtifact,
        buildPlan({ affectedFiles: ['repo-a/src/example.ts'], steps: [{ description: 'repo-a/src/example.ts: update' }] }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true },
      );

      expect(result.type).toBe('implementation');
    });

    it('calls verifyAll with undefined baseRef when no baseline is available', async () => {
      setupWithChanges();
      (gitService.getRecentCommits as jest.Mock).mockResolvedValue([]);
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({
        sessionId: 'sess-1', verificationOutcomes: [],
      });

      await agent.execute(
        ticketArtifact,
        buildPlan({ affectedFiles: ['repo-a/src/example.ts'], steps: [{ description: 'Update source file' }] }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true },
      );

      expect(stepSpecFidelityService.verifyAll).toHaveBeenCalledWith(
        [{ index: 0, text: 'Update source file' }],
        expect.any(String),
        {
          baseRef: undefined,
          assessorTarget: { assessorProvider: undefined, assessorModel: undefined, assessorBackend: undefined },
          concurrency: 2,
        },
      );
    });

    it('refreshSteps callback always returns a string array, never null, across repeated calls', async () => {
      setupWithChanges();
      stepSpecFidelityService.verifyAll.mockResolvedValue({
        findingsPerStep: new Map([[0, [{ severity: 'error', claim: '/\\.ts$/', deviation: 'diff uses /\\.js$/' }]]]),
        failures: [],
        uncheckedStepIndices: [],
      });
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({
        sessionId: 'sess-1', verificationOutcomes: [],
      });

      await agent.execute(
        ticketArtifact,
        buildPlan({ affectedFiles: ['repo-a/src/example.ts'], steps: [{ description: 'Add regex /\\.ts$/' }] }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true },
      );

      const { refreshSteps } = (planStepVerificationService.run).mock.calls[0][0];

      const result1 = await refreshSteps?.([0]);
      const result2 = await refreshSteps?.([0]);
      const result3 = await refreshSteps?.([0]);

      expect(result1).toBeInstanceOf(Map);
      expect(result2).toBeInstanceOf(Map);
      expect(result3).toBeInstanceOf(Map);
      expect(result1).not.toBeNull();
      expect(result2).not.toBeNull();
      expect(result3).not.toBeNull();
    });

    describe('step intents', () => {
      const intentSteps = [
        { description: 'repo-b/src/other.ts: change A', intent: 'ia' },
        { description: 'repo-a/src/example.ts: change B', intent: 'ib' },
        { description: 'repo-a/src/example.ts: change C' },
      ];

      const runWithIntents = async (
        overrides: Partial<PlanArtifact['plan']>, extraOptions = {}, refreshIndices = [0, 1],
      ) => {
        setupWithChanges();
        stepSpecFidelityService.verifyAll.mockResolvedValue({
          findingsPerStep: new Map(), failures: [], uncheckedStepIndices: [],
        });
        planStepVerificationService.run.mockResolvedValue({
          sessionId: undefined, summary: undefined, extraPassCount: 0,
        });
        const generateSpy = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({
          sessionId: 'sess-1', verificationOutcomes: [],
        });
        await agent.execute(
          ticketArtifact,
          buildPlan({ affectedFiles: ['repo-a/src/example.ts'], steps: intentSteps, ...overrides }),
          { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true, ...extraOptions },
        );
        expect(planStepVerificationService.run).toHaveBeenCalledTimes(1);
        const { refreshSteps } = planStepVerificationService.run.mock.calls[0][0];
        await refreshSteps?.(refreshIndices);
        return generateSpy;
      };

      it('keeps intents aligned with steps when a step for another repo is dropped', async () => {
        await runWithIntents({});

        expect(stepSpecFidelityService.verifyAll).toHaveBeenCalledTimes(1);
        const steps = stepSpecFidelityService.verifyAll.mock.calls[0][0];
        expect(steps).toEqual([
          { index: 0, text: 'src/example.ts: change B', intent: 'ib' },
          { index: 1, text: 'src/example.ts: change C' },
        ]);
        expect(steps[1].intent).toBeUndefined();
      });

      it('passes the filtered intents on the scoped plan steps', async () => {
        const generateSpy = await runWithIntents({});

        expect(generateSpy).toHaveBeenCalledTimes(1);
        const passedPlan = generateSpy.mock.calls[0][0].planArtifact.plan;
        expect(passedPlan.steps).toEqual([
          { description: 'repo-a/src/example.ts: change B', intent: 'ib' },
          { description: 'repo-a/src/example.ts: change C' },
        ]);
      });

      it('keeps intents aligned through the multi-repo assessed-steps filter', async () => {
        await runWithIntents(
          { steps: [{ description: 'Generic first', intent: 'ig' }, { description: 'repo-a/src/example.ts: change B', intent: 'ib' }] },
          { additionalRepoDirs: ['/tmp/repo-b'] },
          [0],
        );

        expect(stepSpecFidelityService.verifyAll).toHaveBeenCalledTimes(1);
        expect(stepSpecFidelityService.verifyAll.mock.calls[0][0]).toEqual([
          { index: 0, text: 'src/example.ts: change B', intent: 'ib' },
        ]);
      });

      it('omits intent on every step for a plan without intents', async () => {
        const generateSpy = await runWithIntents({
          steps: intentSteps.map(({ description }) => ({ description })),
        });

        expect(generateSpy).toHaveBeenCalledTimes(1);
        const passedPlan = generateSpy.mock.calls[0][0].planArtifact.plan;
        expect(passedPlan.steps).toEqual([
          { description: 'repo-a/src/example.ts: change B' },
          { description: 'repo-a/src/example.ts: change C' },
        ]);
        expect(stepSpecFidelityService.verifyAll.mock.calls[0][0][0].intent).toBeUndefined();
      });
    });

    it('does not suppress duplicate findings returned within one refresh', async () => {
      setupWithChanges();
      const finding = { severity: 'error' as const, claim: '/\\.ts$/', deviation: 'diff uses /\\.js$/' };
      stepSpecFidelityService.verifyAll.mockResolvedValue({
        findingsPerStep: new Map([[0, [finding, finding]]]), failures: [], uncheckedStepIndices: [],
      });
      let refreshed: Map<number, string> | undefined;
      let getSuppressed: (() => number) | undefined;
      planStepVerificationService.run.mockImplementation(async (params: {
        refreshSteps?: (indices: number[]) => Promise<Map<number, string>>;
        getSuppressed?: () => number;
      }) => {
        refreshed = await params.refreshSteps?.([0]);
        getSuppressed = params.getSuppressed;
        return { sessionId: undefined, summary: undefined, extraPassCount: 0 };
      });
      const suppressedLogCount = (appendToLogFile as jest.Mock).mock.calls
        .filter(([, message]) => String(message).includes('step-fidelity.suppressed')).length;
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({
        sessionId: 'sess-1', verificationOutcomes: [],
      });

      await agent.execute(
        ticketArtifact,
        buildPlan({ affectedFiles: ['repo-a/src/example.ts'], steps: [{ description: 'Add regex /\\.ts$/' }] }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true },
      );

      expect(refreshed?.get(0)).toContain('[SPEC FIDELITY ERRORS');
      expect(getSuppressed?.()).toBe(0);
      expect((appendToLogFile as jest.Mock).mock.calls
        .filter(([, message]) => String(message).includes('step-fidelity.suppressed'))).toHaveLength(suppressedLogCount);
    });

    it('returns original steps unchanged when verifyAll result contains failures', async () => {
      setupWithChanges();
      stepSpecFidelityService.verifyAll.mockResolvedValue({
        findingsPerStep: new Map([[0, []]]),
        failures: [{ category: 'provider', stepIndex: 0, cause: 'timeout' }],
        uncheckedStepIndices: [],
      });
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({
        sessionId: 'sess-1', verificationOutcomes: [],
      });

      await agent.execute(
        ticketArtifact,
        buildPlan({ affectedFiles: ['repo-a/src/example.ts'], steps: [{ description: 'Update source file' }] }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true },
      );

      expect(planStepVerificationService.run).toHaveBeenCalledWith(
        expect.objectContaining({ steps: ['Update source file'] }),
      );
    });

    it('logs a step-fidelity.degraded event for each failure without throwing', async () => {
      setupWithChanges();
      stepSpecFidelityService.verifyAll.mockResolvedValue({
        findingsPerStep: new Map([[0, []]]),
        failures: [{ category: 'provider', stepIndex: 0, cause: 'timeout' }],
        uncheckedStepIndices: [],
      });
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({
        sessionId: 'sess-1', verificationOutcomes: [],
      });

      const result = await agent.execute(
        ticketArtifact,
        buildPlan({ affectedFiles: ['repo-a/src/example.ts'], steps: [{ description: 'Update source file' }] }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true },
      );

      expect(result.type).toBe('implementation');
      expect(appendToLogFile).toHaveBeenCalledWith(
        'WARN',
        expect.stringContaining('step-fidelity.degraded'),
        'step-verification',
      );
    });

    it('threads configured assessor target to verifyAll when provider and model are set', async () => {
      setupWithChanges();
      (configService.get as jest.Mock).mockImplementation((key: string, fallback?: unknown) => {
        if (key === 'stages.implement.planStepVerification') return { mode: 'pull', provider: 'openai', model: 'gpt-5.6-terra' };
        if (key === 'stages.implement.provider') return 'anthropic';
        if (key === 'git.branchPrefixMapping') return { feature: 'feature', fix: 'bugfix', investigate: 'chore' };
        return fallback;
      });
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({
        sessionId: 'sess-1', verificationOutcomes: [],
      });
      await agent.execute(
        ticketArtifact,
        buildPlan({ affectedFiles: ['repo-a/src/example.ts'], steps: [{ description: 'Update source file' }] }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true },
      );
      expect(stepSpecFidelityService.verifyAll).toHaveBeenCalledWith(
        expect.any(Array),
        expect.any(String),
        { baseRef: expect.any(String), assessorTarget: { assessorProvider: 'openai', assessorModel: 'gpt-5.6-terra', assessorBackend: 'agent' }, concurrency: 2 },
      );
    });

    it('uses the implement provider for a model-only assessor override in verifyAll', async () => {
      setupWithChanges();
      (configService.get as jest.Mock).mockImplementation((key: string, fallback?: unknown) => {
        if (key === 'stages.implement.planStepVerification') return { model: 'claude-sonnet-4-6' };
        if (key === 'stages.implement.provider') return 'anthropic';
        if (key === 'git.branchPrefixMapping') return { feature: 'feature', fix: 'bugfix', investigate: 'chore' };
        return fallback;
      });
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({
        sessionId: 'sess-1', verificationOutcomes: [],
      });
      await agent.execute(
        ticketArtifact,
        buildPlan({ affectedFiles: ['repo-a/src/example.ts'], steps: [{ description: 'Update source file' }] }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true },
      );
      expect(stepSpecFidelityService.verifyAll).toHaveBeenCalledWith(
        expect.any(Array),
        expect.any(String),
        { baseRef: expect.any(String), assessorTarget: { assessorProvider: 'anthropic', assessorModel: 'claude-sonnet-4-6', assessorBackend: undefined }, concurrency: 2 },
      );
    });

    it('threads configured backend to verifyAll as assessorBackend', async () => {
      setupWithChanges();
      (configService.get as jest.Mock).mockImplementation((key: string, fallback?: unknown) => {
        if (key === 'stages.implement.planStepVerification') return { provider: 'anthropic', model: 'claude-haiku-4-5-20251001', backend: 'cli' };
        if (key === 'stages.implement.provider') return 'anthropic';
        if (key === 'git.branchPrefixMapping') return { feature: 'feature', fix: 'bugfix', investigate: 'chore' };
        return fallback;
      });
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({
        sessionId: 'sess-1', verificationOutcomes: [],
      });
      await agent.execute(
        ticketArtifact,
        buildPlan({ affectedFiles: ['repo-a/src/example.ts'], steps: [{ description: 'Update source file' }] }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true },
      );
      expect(stepSpecFidelityService.verifyAll).toHaveBeenCalledWith(
        expect.any(Array),
        expect.any(String),
        { baseRef: expect.any(String), assessorTarget: { assessorProvider: 'anthropic', assessorModel: 'claude-haiku-4-5-20251001', assessorBackend: 'cli' }, concurrency: 2 },
      );
    });

    it.each([
      ['uses --concurrency over config', { concurrency: 4 }, { concurrency: 3 }, 4],
      ['uses config concurrency over the default', {}, { concurrency: 3 }, 3],
    ])('%s', async (_name, extraOptions, cfg, expected) => {
      setupWithChanges();
      (configService.get as jest.Mock).mockImplementation((key: string, fallback?: unknown) => {
        if (key === 'stages.implement.planStepVerification') return cfg;
        if (key === 'git.branchPrefixMapping') return { feature: 'feature', fix: 'bugfix', investigate: 'chore' };
        return fallback;
      });
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({
        sessionId: 'sess-1', verificationOutcomes: [],
      });
      await agent.execute(
        ticketArtifact,
        buildPlan({ affectedFiles: ['repo-a/src/example.ts'], steps: [{ description: 'Update source file' }] }),
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true, ...extraOptions },
      );
      expect(stepSpecFidelityService.verifyAll).toHaveBeenCalled();
      expect(stepSpecFidelityService.verifyAll.mock.calls[0][2].concurrency).toBe(expected);
    });
  });

  describe('UI design screenshots integration', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('passes uiDesignScreenshotPaths to adapter when UiDesignScreenshotsStageService resolves paths', async () => {
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue({ sessionId: undefined, verificationOutcomes: [] });
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const mockUiService = { resolveIfEnabled: jest.fn().mockResolvedValue({ screenshots: [], paths: ['/tmp/design.png'] }) };
      const module = await Test.createTestingModule({
        providers: [
          { provide: PromptService, useValue: mockPromptService },
          ImplementerAgent,
          {
            provide: CliPresenter,
            useValue: createMockPresenter(),
          },
          {
            provide: ConfigService,
            useValue: {
              get: jest.fn().mockImplementation((key: string, fallback?: unknown) => {
                if (key === 'stages.implement.provider') return 'anthropic';
                if (key === 'stages.implement.verificationConditions') return undefined;
                if (key === 'git.branchPrefixMapping') {
                  return { feature: 'feature', fix: 'bugfix', investigate: 'chore' };
                }
                return fallback;
              }),
            },
          },
          {
            provide: GitService,
            useValue: {
              getCurrentBranch: jest.fn().mockResolvedValue('main'),
              createBranch: jest.fn().mockResolvedValue(undefined),
              getStatus: jest.fn().mockResolvedValue({
                isClean: () => true, modified: [], staged: [], deleted: [],
                renamed: [], conflicted: [], not_added: [], files: [],
              }),
              getBranchInfo: jest.fn().mockResolvedValue({
                current: 'main', all: ['main'], development: 'develop',
                isClean: true, hasUncommittedChanges: false,
              }),
              detectDevelopmentBranches: jest.fn().mockReturnValue(['develop']),
              detectMainBranch: jest.fn().mockReturnValue('main'),
              hasUpstream: jest.fn().mockResolvedValue(true),
              checkoutBranch: jest.fn().mockResolvedValue(undefined),
              pull: jest.fn().mockResolvedValue(undefined),
              stashChanges: jest.fn().mockResolvedValue(undefined),
              stashPop: jest.fn().mockResolvedValue(undefined),
              checkIgnored: jest.fn().mockResolvedValue([]),
              getRecentCommits: jest.fn().mockResolvedValue([
                { hash: 'abc', message: 'commit', author: 'tester', date: new Date() },
              ]),
              resetSoftToCommit: jest.fn().mockResolvedValue(undefined),
              listCommitsInRange: jest.fn().mockResolvedValue([]),
              listCommitsWithTrailers: jest.fn().mockResolvedValue([]),
              getChangeSignature: createMockChangeSignature(),
            },
          },
          { provide: AiService, useValue: { generateFindings: jest.fn() } },
          {
            provide: StageAgentService,
            useValue: {
              isEnabledForStage: jest.fn().mockReturnValue(false),
              chatTurn: jest.fn(),
              logResolvedStageTarget: jest.fn(),
            },
          },
          {
            provide: PlanStepVerificationService,
            useValue: {
              run: jest.fn().mockResolvedValue({ sessionId: undefined, summary: undefined, extraPassCount: 0 }),
              logSkip: jest.fn(),
            },
          },
          {
            provide: StepSpecFidelityService,
            useValue: {
              run: jest.fn().mockResolvedValue([]),
              verifyAll: jest.fn().mockResolvedValue({
                findingsPerStep: new Map([[0, []]]),
                failures: [],
                uncheckedStepIndices: [],
              }),
            },
          },
          { provide: FigmaStageService, useValue: { resolveIfEnabled: jest.fn().mockResolvedValue(undefined) } },
          { provide: InvestigationService, useValue: { run: jest.fn() } },
          { provide: UiDesignScreenshotsStageService, useValue: mockUiService },
        ],
      }).compile();

      const testAgent = module.get(ImplementerAgent);
      jest.spyOn(require('fs'), 'mkdirSync').mockImplementation(() => undefined as any);
      jest.spyOn(require('fs'), 'existsSync').mockImplementation((p: string) => String(p).startsWith('/tmp/repo-a/src/') || String(p).endsWith('/package.json'));
      jest.spyOn(require('fs'), 'readFileSync').mockImplementation((fp: string) => {
        if (String(fp).includes('package.json')) return JSON.stringify({ scripts: {} });
        throw new Error(`Unexpected read: ${fp}`);
      });
      jest.spyOn(require('fs'), 'writeFileSync').mockImplementation(() => undefined);

      const adapterSpy = jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify');

      await testAgent.execute(
        { ticketKey: 'PROJ-1000', content: '# T', path: '/tmp/.wf/repo-a/jira/PROJ-1000.md' },
        { action: 'feature', path: '/tmp/.wf/repo-a/jira/PROJ-1000-plan-feature.json', plan: { action: 'feature', summary: 'Test', steps: [{ description: 'Update src' }], estimatedComplexity: 'medium', affectedFiles: ['repo-a/src/example.ts'], affectedRepositories: ['repo-a'] } },
        { trackerName: 'jira', repoDir: '/tmp/repo-a', silent: true },
      );

      const callArg = adapterSpy.mock.calls[0][0];
      expect(callArg).toHaveProperty('uiDesignScreenshotPaths', ['/tmp/design.png']);
    });
  });

  describe('verification pass offset threading', () => {
    const singleRepoPlan = () => buildPlan({
      affectedFiles: ['repo-a/src/example.ts'],
      affectedRepositories: ['repo-a'],
    });
    const options = { trackerName: 'jira' as const, repoDir: '/tmp/repo-a' };
    const resolved = { repoName: 'repo-a', repoDir: '/tmp/repo-a', repoFiles: [], contextFiles: [] };

    const spyBackend = (result: object) =>
      jest.spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify').mockResolvedValue(result as never);

    const offsetOfCall = (spy: ReturnType<typeof spyBackend>, index: number) =>
      (spy.mock.calls[index][0] as { verificationPassOffset?: number }).verificationPassOffset;

    beforeEach(() => {
      jest.spyOn(console, 'log').mockImplementation(() => {});
    });

    it('passes verificationPassOffset 0 on a fresh run', async () => {
      const spy = spyBackend({ sessionId: undefined, verificationOutcomes: [] });

      await agent.execute(ticketArtifact, singleRepoPlan(), options);

      expect(offsetOfCall(spy, 0)).toBe(0);
    });

    it('accumulates verificationPassCount into the offset for subsequent backend calls', async () => {
      const spy = spyBackend({ sessionId: undefined, verificationOutcomes: [], verificationPassCount: 2 });

      const plan = singleRepoPlan();
      await agent.execute(ticketArtifact, plan, options);
      await (agent as any).executeBackendAdapter({ ticket: ticketArtifact, planArtifact: plan, options, resolved });

      expect(offsetOfCall(spy, 1)).toBe(2);
    });

    it('treats a missing verificationPassCount as zero', async () => {
      const spy = spyBackend({ sessionId: undefined, verificationOutcomes: [] });

      const plan = singleRepoPlan();
      await agent.execute(ticketArtifact, plan, options);
      await (agent as any).executeBackendAdapter({ ticket: ticketArtifact, planArtifact: plan, options, resolved });

      expect(offsetOfCall(spy, 1)).toBe(0);
    });

    it('leaves the offset unchanged when the backend rejects', async () => {
      const spy = spyBackend({ sessionId: undefined, verificationOutcomes: [], verificationPassCount: 2 });

      const plan = singleRepoPlan();
      await agent.execute(ticketArtifact, plan, options);

      spy.mockRejectedValueOnce(new Error('backend crashed'));
      await expect(
        (agent as any).executeBackendAdapter({ ticket: ticketArtifact, planArtifact: plan, options, resolved }),
      ).rejects.toThrow('backend crashed');

      await (agent as any).executeBackendAdapter({ ticket: ticketArtifact, planArtifact: plan, options, resolved });
      expect(offsetOfCall(spy, 2)).toBe(2);
    });

    it('resets the offset at the start of each execute run', async () => {
      const spy = spyBackend({ sessionId: undefined, verificationOutcomes: [], verificationPassCount: 3 });

      await agent.execute(ticketArtifact, singleRepoPlan(), options);
      await agent.execute(ticketArtifact, singleRepoPlan(), options);

      expect(offsetOfCall(spy, 1)).toBe(0);
    });
  });

  describe('verification skip cache', () => {
    beforeEach(() => {
      jest.spyOn(console, 'log').mockImplementation(() => {});
    });

    it('a two-phase execute with an unchanged working tree reuses the first phase outcomes in the second phase', async () => {
      const passedOutcome = {
        id: 'lint',
        command: 'yarn lint',
        policy: 'enforced' as const,
        status: 'passed' as const,
      };
      const spy = jest
        .spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify')
        .mockResolvedValue({ sessionId: undefined, verificationOutcomes: [passedOutcome] });

      const plan = buildPlan({ affectedFiles: ['repo-a/src/example.ts'] });
      const opts = { trackerName: 'jira' as const, repoDir: '/tmp/repo-a' };
      const resolved = { repoName: 'repo-a', repoDir: '/tmp/repo-a', repoFiles: [], contextFiles: [] };

      await agent.execute(ticketArtifact, plan, opts);
      spy.mockClear();
      gitService.getChangeSignature.mockClear();

      await (agent as any).executeBackendAdapter({
        ticket: ticketArtifact, planArtifact: plan, options: opts, resolved,
      });

      expect(spy).toHaveBeenCalledTimes(1);
      expect(gitService.getChangeSignature.mock.calls).toHaveLength(0);
    });

    it('a two-phase execute with a changed working tree reruns verification in the second phase', async () => {
      const passedOutcome = {
        id: 'lint',
        command: 'yarn lint',
        policy: 'enforced' as const,
        status: 'passed' as const,
      };
      const spy = jest
        .spyOn(AnthropicAgentAdapter.prototype, 'generateAndVerify')
        .mockResolvedValue({ sessionId: undefined, verificationOutcomes: [passedOutcome] });

      gitService.getChangeSignature
        .mockResolvedValueOnce('sig-a')
        .mockResolvedValueOnce('sig-b');

      const plan = buildPlan({ affectedFiles: ['repo-a/src/example.ts'] });
      const opts = { trackerName: 'jira' as const, repoDir: '/tmp/repo-a' };
      const resolved = { repoName: 'repo-a', repoDir: '/tmp/repo-a', repoFiles: [], contextFiles: [] };

      await agent.execute(ticketArtifact, plan, opts);
      spy.mockClear();

      await (agent as any).executeBackendAdapter({
        ticket: ticketArtifact, planArtifact: plan, options: opts, resolved,
      });

      expect(spy).toHaveBeenCalledTimes(1);
      expect(gitService.getChangeSignature.mock.calls).toHaveLength(2);
    });
  });
});
