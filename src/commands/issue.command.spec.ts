jest.mock('../common/utils/ensure-package-manager-available', () => ({
  ensurePackageManagerAvailable: jest.fn().mockResolvedValue({ status: 'not-applicable' }),
  createPackageManagerPrompts: jest.fn(),
}));
jest.mock('../common/utils/ensure-wf-home', () => ({
  ensureWfHome: jest.fn(),
}));

jest.mock('../agents/utils', () => {
  const actual = jest.requireActual('../agents/utils');
  return {
    ...actual,
    resolveRepoBasePath: jest.fn((repo?: string) =>
      repo ? path.join('/tmp/consumer-app', repo) : '/tmp/consumer-app',
    ),
    toRepoKeys: jest.fn((repos: (string | undefined)[]) =>
      repos.map(repo => path.basename(repo ? path.join('/tmp/consumer-app', repo) : '/tmp/consumer-app')),
    ),
    assertReposResolvable: jest.fn(),
    isRepoResolvable: jest.fn(() => true),
    scaffoldNewRepo: jest.fn((repo: string, baseDir: string) =>
      path.resolve(baseDir, '..', repo),
    ),
  };
});

// withRepoLock is exercised for real in repo-lock.spec.ts; mocked here as a passthrough so
// command specs don't take a real filesystem lock on the shared literal '/tmp/consumer-app'
// path, which could collide across parallel Jest workers.
jest.mock('../common/utils/repo-lock', () => ({
  withRepoLock: jest.fn((_repoDir: string, fn: () => Promise<unknown>) => fn()),
}));

jest.mock('../common/utils/resolve-ui-design-screenshots', () => ({
  resolveUiDesignScreenshots: jest.fn().mockReturnValue([]),
}));

jest.mock('../config/wf-config-loader', () => ({
  initializeWfConfig: jest.fn().mockResolvedValue({}),
  getLoadedWfConfig: jest.fn().mockReturnValue({ tracker: 'jira' }),
}));

jest.mock('../common/utils/provider-session-prompt', () => ({
  selectProviderSession: jest.fn(),
}));

import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { CommandMeta } from 'nest-commander/src/constants';
import {
  IssueCommand, shouldForkReviewSession, resolveReviewResumeId, FORK_PASS_THRESHOLD,
} from './issue.command';
import type { ProviderSessionSelection } from '../common/utils/provider-session-prompt';
import { ReviewPresenter } from '../review';
import { GitService } from '../integrations/git/git.service';
import * as ticketBuilderModule from '../review/build-review-resolution-ticket';
import * as scopeSummaryModule from '../common/utils/resolve-commit-scope-summary';
import { ConversationService } from '../integrations/ai/conversation/conversation.service';
import { LoggerService } from '../common/logger/logger.service';
import { DryRunPreviewService } from '../common/preview/dry-run-preview.service';
import { AgentOrchestrator } from '../agents/agent-orchestrator.service';
import { AiService } from '../integrations/ai/ai.service';
import type { PlanArtifact } from '../agents/interfaces';
import { SessionService } from '../common/session/session.service';
import { buildPlanArtifactManifestPath, hashPlanArtifactSources } from '../common/utils/plan-artifact';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getWfHomeDir } from '../common/utils/wf-paths';
import { createTempDir as createManagedTempDir } from '../common/testing/temp-dir';
import * as logFileWriter from '../common/logger/log-file-writer';
import { restoreEnv, withEnv } from '../common/testing/env';
import { getLoadedWfConfig, initializeWfConfig } from '../config/wf-config-loader';
import { selectProviderSession } from '../common/utils/provider-session-prompt';
import { assertReposResolvable, resolveRepoBasePath, toRepoKeys } from '../agents/utils';
import { ValidationError } from '../common/errors/app.error';
import { ErrorHandler } from '../common/utils/error-handler';
import { ensurePackageManagerAvailable } from '../common/utils/ensure-package-manager-available';
import { PromptService } from '../common/presentation/prompt.service';
import { createMockPromptService, resetMockPromptService } from '../common/testing/prompt-service';
import { autopilotConfigSchema } from '../common/types/autopilot.schema';
import { ReviewResolutionDecisionService } from '../autopilot/resolution-decision.service';

const mockPromptService = createMockPromptService();

const expectNoPrompt = (): void => {
  for (const mock of Object.values(mockPromptService)) expect(mock).not.toHaveBeenCalled();
};

const mockGitService = {
  getDiff: jest.fn().mockResolvedValue(''),
  getDiffFromRef: jest.fn().mockResolvedValue(''),
  getStatus: jest.fn().mockResolvedValue({ files: [], staged: [] }),
  stageAll: jest.fn().mockResolvedValue(undefined),
};

const mockDecide = jest.fn();

const mockSessionService = {
  load: jest.fn().mockResolvedValue(null),
  save: jest.fn().mockResolvedValue(undefined),
  findByTicketKey: jest.fn().mockResolvedValue(null),
  recordStageStart: jest.fn().mockImplementation(session => Promise.resolve(session)),
  recordProviderSessionId: jest.fn().mockImplementation(session => Promise.resolve(session)),
  recordStageModels: jest.fn().mockImplementation(session => Promise.resolve(session)),
  recordLoadedSkills: jest.fn().mockImplementation(session => Promise.resolve(session)),
  getResumedLoadedSkills: jest.fn().mockReturnValue([]),
  appendStageRecords: jest.fn().mockImplementation(session => Promise.resolve(session)),
  recordStageComplete: jest.fn().mockImplementation(session => Promise.resolve(session)),
  recordSourceBranch: jest.fn().mockImplementation((session, sourceBranch) =>
    Promise.resolve({ ...session, sourceBranch })),
  markComplete: jest.fn().mockImplementation(session => Promise.resolve(session)),
  inferNextStage: jest.fn().mockReturnValue('fetch'),
  validateForStage: jest
    .fn()
    .mockReturnValue({
      canResume: false,
      providerSessionCandidate: null,
      resumableProviderSessionId: null,
      priorSummary: null,
      warnings: [],
    }),
  getLatestCompatibleProviderSession: jest.fn().mockReturnValue(null),
  isExpired: jest.fn().mockReturnValue(false),
  getSessionDir: jest.fn().mockReturnValue('/tmp/sessions'),
};

const mockCwd = '/tmp/consumer-app';

const setInteractiveSession = (): void => {
  Object.defineProperty(process.stdin, 'isTTY', {
    value: true,
    configurable: true,
  });
  Object.defineProperty(process.stdout, 'isTTY', {
    value: true,
    configurable: true,
  });
};

const createMockSessionState = (overrides?: Record<string, unknown>) => ({
  sessionId: 'existing-uuid',
  ticketKey: 'PROJ-100',
  toStage: 'review',
  action: 'fix',
  sourceType: 'ticket',
  customPlanRef: null,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  completedAt: null,
  stages: {},
  ...overrides,
});

const resetMockSessionService = (): void => {
  mockSessionService.load.mockReset();
  mockSessionService.load.mockResolvedValue(null);
  mockSessionService.save.mockReset();
  mockSessionService.save.mockResolvedValue(undefined);
  mockSessionService.findByTicketKey.mockReset();
  mockSessionService.findByTicketKey.mockResolvedValue(null);
  mockSessionService.recordStageStart.mockReset();
  mockSessionService.recordStageStart.mockImplementation(session => Promise.resolve(session));
  mockSessionService.recordProviderSessionId.mockReset();
  mockSessionService.recordProviderSessionId.mockImplementation(session => Promise.resolve(session));
  mockSessionService.recordLoadedSkills.mockReset();
  mockSessionService.recordLoadedSkills.mockImplementation(session => Promise.resolve(session));
  mockSessionService.getResumedLoadedSkills.mockReset();
  mockSessionService.getResumedLoadedSkills.mockReturnValue([]);
  mockSessionService.recordStageModels.mockReset();
  mockSessionService.recordStageModels.mockImplementation(session => Promise.resolve(session));
  mockSessionService.appendStageRecords.mockReset();
  mockSessionService.appendStageRecords.mockImplementation(session => Promise.resolve(session));
  mockSessionService.recordStageComplete.mockReset();
  mockSessionService.recordStageComplete.mockImplementation(session => Promise.resolve(session));
  mockSessionService.markComplete.mockReset();
  mockSessionService.markComplete.mockImplementation(session => Promise.resolve(session));
  mockSessionService.inferNextStage.mockReset();
  mockSessionService.inferNextStage.mockReturnValue('fetch');
  mockSessionService.validateForStage.mockReset();
  mockSessionService.validateForStage.mockReturnValue({
    canResume: false,
    providerSessionCandidate: null,
    resumableProviderSessionId: null,
    priorSummary: null,
    warnings: [],
  });
  mockSessionService.getLatestCompatibleProviderSession.mockReset();
  mockSessionService.getLatestCompatibleProviderSession.mockReturnValue(null);

  (selectProviderSession as jest.Mock).mockReset();
  (selectProviderSession as jest.Mock).mockResolvedValue({ kind: 'new' });
  mockSessionService.isExpired.mockReset();
  mockSessionService.isExpired.mockReturnValue(false);
  mockSessionService.getSessionDir.mockReset();
  mockSessionService.getSessionDir.mockReturnValue('/tmp/sessions');

  resetMockPromptService(mockPromptService);

  const agentsUtils = require('../agents/utils') as {
    resolveRepoBasePath: jest.Mock;
    isRepoResolvable: jest.Mock;
    scaffoldNewRepo: jest.Mock;
  };
  agentsUtils.resolveRepoBasePath.mockReset();
  agentsUtils.resolveRepoBasePath.mockImplementation((repo?: string) =>
    repo ? path.join('/tmp/consumer-app', repo) : '/tmp/consumer-app'
  );
  agentsUtils.isRepoResolvable.mockReset();
  agentsUtils.isRepoResolvable.mockReturnValue(true);
  agentsUtils.scaffoldNewRepo.mockReset();
  agentsUtils.scaffoldNewRepo.mockImplementation((repo: string, baseDir: string) =>
    path.resolve(baseDir, '..', repo)
  );
};

async function buildCommand(): Promise<IssueCommand> {
  const module = await Test.createTestingModule({
    providers: [
      { provide: PromptService, useValue: mockPromptService },
      IssueCommand,
      { provide: ConversationService, useValue: {} },
      {
        provide: LoggerService,
        useValue: {
          info: jest.fn(),
          warn: jest.fn(),
          error: jest.fn(),
          success: jest.fn(),
        },
      },
      {
        provide: ConfigService,
        useValue: {
          get: jest.fn((key: string, defaultValue?: string) => {
            if (key === 'tracker') return 'jira';
            if (key === 'ai.provider') return 'openai';
            return defaultValue;
          }),
        },
      },
      {
        provide: DryRunPreviewService,
        useValue: {
          showHeader: jest.fn(),
          showStageHeader: jest.fn(),
          showSummary: jest.fn(),
          showValidationResult: jest.fn(),
          showSkipped: jest.fn(),
          showNoSideEffects: jest.fn(),
          previewApiCall: jest.fn(),
          previewFileRead: jest.fn(),
          previewFileWrite: jest.fn(),
        },
      },
      { provide: AgentOrchestrator, useValue: {} },
      {
        provide: AiService,
        useValue: {
          getProviderDisplayName: jest.fn().mockReturnValue('OpenAI'),
          getProviderEndpoint: jest.fn().mockReturnValue('/chat/completions'),
        },
      },
      { provide: SessionService, useValue: mockSessionService },
      { provide: GitService, useValue: mockGitService },
      { provide: ReviewResolutionDecisionService, useValue: { decide: mockDecide } },
      {
        provide: ReviewPresenter,
        useValue: { displayReview: jest.fn(), formatTraceSectionNotes: jest.fn().mockReturnValue([]) },
      },
    ],
  }).compile();

  return module.get(IssueCommand);
}

describe('IssueCommand', () => {
  let cwdSpy: jest.SpyInstance;

  beforeEach(() => {
    resetMockSessionService();
    cwdSpy = jest.spyOn(process, 'cwd').mockReturnValue(mockCwd);
  });

  afterEach(() => {
    cwdSpy.mockRestore();
    jest.restoreAllMocks();
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true });
  });

  it('registers the command as issue', () => {
    const metadata = Reflect.getMetadata(CommandMeta, IssueCommand) as {
      name: string;
    };

    expect(metadata.name).toBe('issue');
  });

  it('uses the selected latest provider session immediately before a resumable implement stage', async () => {
    const command = await buildCommand();
    const mockCandidate = {
      stage: 'plan',
      provider: 'anthropic',
      backend: 'agent',
      providerSessionId: 'plan-session',
      recordedAt: '2026-09-28T10:00:00.000Z',
    };
    (command as any).configService.get = jest.fn((key: string, defaultValue?: string) => {
      if (key === 'stages.implement.provider') return 'anthropic';
      if (key === 'stages.implement.backend') return 'cli';
      if (key === 'stages.implement.model') return 'claude-sonnet-4-6';
      return defaultValue;
    });
    mockSessionService.validateForStage.mockReturnValue({
      canResume: true,
      providerSessionCandidate: mockCandidate,
      resumableProviderSessionId: 'plan-session',
      priorSummary: 'Plan summary',
      warnings: [],
    });
    (selectProviderSession as jest.Mock).mockResolvedValue({
      kind: 'latest', stage: 'plan', providerSessionId: 'plan-session',
    });

    mockSessionService.getResumedLoadedSkills.mockReturnValue(['test-driven-development']);

    const result = await (command as any).prepareStageSession({
      sessionState: createMockSessionState(), stage: 'implement', options: undefined,
    });

    expect(mockSessionService.getResumedLoadedSkills).toHaveBeenCalledTimes(1);
    expect(selectProviderSession).toHaveBeenCalledWith({
      candidate: mockCandidate,
      fingerprint: { provider: 'anthropic', backend: 'cli', model: 'claude-sonnet-4-6' },
      interactive: false,
      promptService: mockPromptService,
    });
    expect(result.sessionContext).toEqual({
      resumeProviderSessionId: 'plan-session',
      loadedSkills: ['test-driven-development'],
      priorStageSummary: 'Plan summary',
    });
  });

  it('keeps an explicit new review selection from falling back to the implement session', async () => {
    const command = await buildCommand();
    (command as any).configService.get = jest.fn((key: string, defaultValue?: string) => {
      if (key === 'stages.review.provider') return 'anthropic';
      if (key === 'stages.review.backend') return 'cli';
      return defaultValue;
    });
    mockSessionService.validateForStage.mockReturnValue({
      canResume: true,
      providerSessionCandidate: {
        stage: 'implement', provider: 'anthropic', backend: 'cli',
        providerSessionId: 'old-session', recordedAt: '2026-09-28T10:00:00.000Z',
      },
      resumableProviderSessionId: 'old-session',
      priorSummary: null,
      warnings: [],
    });
    (selectProviderSession as jest.Mock).mockResolvedValue({ kind: 'new' });

    const result = await (command as any).prepareReviewSession(createMockSessionState(), undefined);

    expect(mockSessionService.validateForStage).toHaveBeenCalledTimes(1);
    const promptCalls = (selectProviderSession as jest.Mock).mock.calls;
    expect(promptCalls).toHaveLength(1);
    expect(promptCalls[0][0].candidate.providerSessionId).toBe('old-session');
    expect(result.sessionContext.resumeProviderSessionId).toBeUndefined();
  });

  it.each([
    ['an implement candidate', 'implement', { kind: 'latest', stage: 'implement', providerSessionId: 'old-session' }, undefined],
    ['a plan candidate', 'plan', { kind: 'latest', stage: 'plan', providerSessionId: 'old-session' }, undefined],
    ['a review candidate', 'review', { kind: 'latest', stage: 'review', providerSessionId: 'early-session' }, 'early-session'],
    ['a user-provided id', 'review', { kind: 'provided', providerSessionId: 'user-session' }, 'user-session'],
  ])('resumes only review or provided sessions for %s', async (_label, candidateStage, selection, expected) => {
    const command = await buildCommand();
    (command as any).configService.get = jest.fn((key: string, defaultValue?: string) => {
      if (key === 'stages.review.provider') return 'anthropic';
      if (key === 'stages.review.backend') return 'cli';
      return defaultValue;
    });
    mockSessionService.validateForStage.mockReturnValue({
      canResume: true,
      providerSessionCandidate: {
        stage: candidateStage, provider: 'anthropic', backend: 'cli',
        providerSessionId: selection.providerSessionId, recordedAt: '2026-09-28T10:00:00.000Z',
      },
      resumableProviderSessionId: selection.providerSessionId,
      priorSummary: null,
      warnings: [],
    });
    (selectProviderSession as jest.Mock).mockResolvedValue(selection);

    const result = await (command as any).prepareReviewSession(createMockSessionState(), undefined);

    expect(mockSessionService.validateForStage).toHaveBeenCalledTimes(1);
    const promptCalls = (selectProviderSession as jest.Mock).mock.calls;
    expect(promptCalls).toHaveLength(1);
    expect(promptCalls[0][0].candidate.stage).toBe(candidateStage);
    expect(promptCalls[0][0].candidate.providerSessionId).toBe(selection.providerSessionId);
    expect(result.sessionContext.resumeProviderSessionId).toBe(expected);
  });

  it('starts the review fresh when session tracking is unavailable', async () => {
    const command = await buildCommand();
    mockSessionService.validateForStage.mockReturnValue({
      canResume: false,
      providerSessionCandidate: null,
      resumableProviderSessionId: null,
      priorSummary: null,
      warnings: [],
    });

    const result = await (command as any).prepareReviewSession(undefined, undefined);

    expect(mockSessionService.validateForStage).not.toHaveBeenCalled();
    expect(result.sessionContext.resumeProviderSessionId).toBeUndefined();
  });

  it('offers no latest candidate to unsupported provider backends but still invokes the session selector', async () => {
    const command = await buildCommand();
    mockSessionService.validateForStage.mockReturnValue({
      canResume: false,
      providerSessionCandidate: null,
      resumableProviderSessionId: null,
      priorSummary: 'Plan summary',
      warnings: [],
    });

    const result = await (command as any).prepareStageSession({
      sessionState: createMockSessionState(), stage: 'implement', options: undefined,
    });

    expect(selectProviderSession).toHaveBeenCalledTimes(1);
    expect((selectProviderSession as jest.Mock).mock.calls[0][0].candidate).toBeNull();
    expect(result.sessionContext).toEqual({ loadedSkills: [], priorStageSummary: 'Plan summary' });
  });

  it('rejects plan-token + --custom-plan together', async () => {
    const command = await buildCommand();
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => {}) as any);
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    await command.run(['dark-plan.json'], {
      customPlan: 'bar.md',
      from: 'plan',
      action: 'fix',
    } as any);

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(consoleErrorSpy.mock.calls.map(call => call.join(' ')).join('\n')).toContain('--custom-plan');

    exitSpy.mockRestore();
    consoleErrorSpy.mockRestore();
  });

  it('rejects plan-token together with --session-id', async () => {
    const command = await buildCommand();
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => {}) as any);
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    await command.run(['dark-plan.json'], {
      sessionId: 'existing-uuid',
      from: 'implement',
      action: 'fix',
      silent: true,
    } as any);

    expect(mockSessionService.load).not.toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(consoleErrorSpy.mock.calls.map(call => call.join(' ')).join('\n')).toContain('--session-id');

    exitSpy.mockRestore();
    consoleErrorSpy.mockRestore();
  });

  it('rejects --force together with --session-id', async () => {
    const command = await buildCommand();
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => {}) as any);
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    await command.run([], {
      force: true,
      sessionId: 'some-uuid',
      from: 'implement',
      action: 'fix',
      silent: true,
    } as any);

    expect(mockSessionService.load).not.toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(consoleErrorSpy.mock.calls.map(call => call.join(' ')).join('\n')).toContain('--force');

    exitSpy.mockRestore();
    consoleErrorSpy.mockRestore();
  });

  it('rejects plan-token with --from fetch', async () => {
    const command = await buildCommand();
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => {}) as any);
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    await command.run(['2026-05-04-abc123-fix-plan.json'], {
      from: 'fetch',
      action: 'fix',
    } as any);

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(consoleErrorSpy.mock.calls.map(call => call.join(' ')).join('\n')).toContain('--from implement');

    exitSpy.mockRestore();
    consoleErrorSpy.mockRestore();
  });

  it('rejects plan-token with --from plan', async () => {
    const command = await buildCommand();
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => {}) as any);
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    await command.run(['2026-05-04-def456-fix-plan.json'], {
      from: 'plan',
      action: 'fix',
    } as any);

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(consoleErrorSpy.mock.calls.map(call => call.join(' ')).join('\n')).toContain('--from implement');

    exitSpy.mockRestore();
    consoleErrorSpy.mockRestore();
  });

  it('defaults --from to fetch when a ticket key is provided', async () => {
    const command = await buildCommand();
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => {}) as any);
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

    await command.run([], { ticketKey: 'PROJ-1000', action: 'fix', to: 'plan' } as any);

    const errorOutput = consoleErrorSpy.mock.calls.map(call => call.join(' ')).join('\n');
    expect(errorOutput).not.toContain('--from option is required');

    const logOutput = consoleLogSpy.mock.calls.map(call => call.join(' ')).join('\n');
    expect(logOutput).toContain('Stages: fetch → plan');

    exitSpy.mockRestore();
    consoleErrorSpy.mockRestore();
    consoleLogSpy.mockRestore();
  });

  it('defaults --from to implement when a plan token is provided', async () => {
    const command = await buildCommand();
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => {}) as any);
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

    await command.run(['2026-05-04-abc123-fix-plan.json'], {} as any);

    const errorOutput = consoleErrorSpy.mock.calls.map(call => call.join(' ')).join('\n');
    expect(errorOutput).not.toContain('--from option is required');

    const logOutput = consoleLogSpy.mock.calls.map(call => call.join(' ')).join('\n');
    expect(logOutput).toContain('Stages:');

    exitSpy.mockRestore();
    consoleErrorSpy.mockRestore();
    consoleLogSpy.mockRestore();
  });

  it('defaults --from to plan when --custom-plan is provided', async () => {
    const command = await buildCommand();
    jest.spyOn(require('fs'), 'existsSync').mockReturnValue(true);

    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => {}) as any);
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

    await command.run([], {
      customPlan: 'plan.md',
      action: 'fix',
      to: 'plan',
    } as any);

    const errorOutput = consoleErrorSpy.mock.calls.map(call => call.join(' ')).join('\n');
    expect(errorOutput).not.toContain('--from option is required');

    const logOutput = consoleLogSpy.mock.calls.map(call => call.join(' ')).join('\n');
    expect(logOutput).toContain('Stages:');

    exitSpy.mockRestore();
    consoleErrorSpy.mockRestore();
    consoleLogSpy.mockRestore();
  });

  it('infers ticket workflow options from a loaded session when only --session-id is provided', async () => {
    const command = await buildCommand();
    const session = createMockSessionState({
      ticketKey: 'PROJ-200',
      toStage: 'review',
      action: 'fix',
      sourceType: 'ticket',
      stages: {
        fetch: {
          config: { provider: 'openai', backend: 'cli' },
          model: 'gpt-5',
          providerSessionId: null,
          summary: 'fetched',
          startedAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
        },
      },
    });
    mockSessionService.load.mockResolvedValueOnce(session);
    mockSessionService.inferNextStage.mockReturnValueOnce('plan');

    const ctx = await (command as any).validateAndResolveInputs([], { sessionId: 'existing-uuid', silent: true });

    expect(mockSessionService.load).toHaveBeenCalledWith('existing-uuid');
    expect(mockSessionService.inferNextStage).toHaveBeenCalledWith(session);
    expect(ctx.ticketKey).toBe('PROJ-200');
    expect(ctx.action).toBe('fix');
    expect(ctx.fromStage).toBe('plan');
    expect(ctx.toStage).toBe('review');
    expect(ctx.options.ticketKey).toBe('PROJ-200');
    expect(ctx.preloadedSession).toEqual(session);
  });

  it('prefers explicit CLI stage options over session defaults', async () => {
    const command = await buildCommand();
    mockSessionService.load.mockResolvedValueOnce(createMockSessionState({
      ticketKey: 'PROJ-201',
      toStage: 'review',
      sourceType: 'ticket',
    }));
    mockSessionService.inferNextStage.mockReturnValueOnce('plan');

    const ctx = await (command as any).validateAndResolveInputs([], {
      sessionId: 'existing-uuid',
      to: 'commit',
      from: 'implement',
      ticketKey: 'PROJ-201',
      silent: true,
    });

    expect(ctx.fromStage).toBe('implement');
    expect(ctx.toStage).toBe('commit');
    expect(ctx.options.to).toBe('commit');
    expect(ctx.options.from).toBe('implement');
  });

  it('infers custom plan workflow options from a loaded session', async () => {
    const command = await buildCommand();
    const existsSyncSpy = jest.spyOn(require('fs'), 'existsSync').mockReturnValue(true);
    const session = createMockSessionState({
      ticketKey: 'custom-plan',
      toStage: 'commit',
      action: 'fix',
      sourceType: 'custom',
      customPlanRef: 'plans/custom-plan.md',
    });
    mockSessionService.load.mockResolvedValueOnce(session);
    mockSessionService.inferNextStage.mockReturnValueOnce('plan');

    const ctx = await (command as any).validateAndResolveInputs([], { sessionId: 'existing-uuid', silent: true });

    expect(ctx.ticketKey).toBe('custom-plan');
    expect(ctx.customSourcePath).toContain('plans/custom-plan.md');
    expect(ctx.options.customPlan).toBe('plans/custom-plan.md');
    expect(ctx.fromStage).toBe('plan');
    existsSyncSpy.mockRestore();
  });

  describe('every --repos token must resolve', () => {
    beforeEach(() => {
      (assertReposResolvable as jest.Mock).mockClear();
    });

    it('validates the full repos list before resolving the anchor', async () => {
      const command = await buildCommand();
      jest.spyOn(require('fs'), 'existsSync').mockReturnValue(true);
      jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      jest.spyOn(ErrorHandler, 'handle').mockImplementation((() => undefined) as never);

      await command.run([], { customPlan: 'spec.md', action: 'fix', repos: ['a', 'b'], silent: true });

      const mockAssert = assertReposResolvable as jest.Mock;
      expect(mockAssert).toHaveBeenCalledTimes(1);
      expect(mockAssert.mock.calls[0][0]).toEqual(['a', 'b']);
    });

    it('validates a repeated repo once', async () => {
      const command = await buildCommand();
      jest.spyOn(require('fs'), 'existsSync').mockReturnValue(true);
      jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      jest.spyOn(ErrorHandler, 'handle').mockImplementation((() => undefined) as never);

      await command.run([], { customPlan: 'spec.md', action: 'fix', repos: ['a', 'a'], silent: true });

      const mockAssert = assertReposResolvable as jest.Mock;
      expect(mockAssert).toHaveBeenCalledTimes(1);
      expect(mockAssert.mock.calls[0][0]).toEqual(['a']);
    });

    it('surfaces a ValidationError from the guard through ErrorHandler', async () => {
      const command = await buildCommand();
      const error = new ValidationError("Repository 'b' not found. Searched:");
      (assertReposResolvable as jest.Mock).mockImplementationOnce(() => {
        throw error;
      });
      jest.spyOn(require('fs'), 'existsSync').mockReturnValue(true);
      jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      (resolveRepoBasePath as jest.Mock).mockClear();
      const handleSpy = jest.spyOn(ErrorHandler, 'handle').mockImplementation((() => undefined) as never);

      await command.run([], { customPlan: 'spec.md', action: 'fix', repos: ['a', 'b'], silent: true });

      expect(handleSpy).toHaveBeenCalledTimes(1);
      expect(handleSpy.mock.calls[0][0]).toBe(error);
      expect(resolveRepoBasePath).not.toHaveBeenCalled();
    });
  });

  describe('--custom-plan with multiple --repos', () => {
    const runCustomPlan = async (repos: string[]) => {
      const command = await buildCommand();
      const warnSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      const existsSyncSpy = jest.spyOn(require('fs'), 'existsSync').mockReturnValue(true);
      const ctx = await (command as any).validateAndResolveInputs([], {
        customPlan: 'spec.md', action: 'fix', repos, silent: true,
      });
      const warnings = warnSpy.mock.calls.map(call => call.join(' '));
      warnSpy.mockRestore();
      existsSyncSpy.mockRestore();
      return { ctx, warnings };
    };

    it('warns that only the first repository is used to locate the source', async () => {
      const { ctx, warnings } = await runCustomPlan(['api', 'web']);

      expect(warnings.join('\n')).toContain('uses only the first --repos value "api" to locate the source; not searched: web');
      expect(path.basename(path.dirname(ctx.customSourcePath))).toBe('api');
      expect(ctx.repos).toEqual(['api', 'web']);
    });

    it('does not warn for a single repository', async () => {
      const { warnings } = await runCustomPlan(['api']);

      expect(warnings.join('\n')).not.toContain('--custom-plan uses only the first');
    });
  });

  it('merges legacy session defaults but still requires a known action', async () => {
    const command = await buildCommand();
    const legacySession = createMockSessionState({
      ticketKey: 'PROJ-202',
      toStage: null,
      action: null,
      sourceType: null,
      customPlanRef: null,
    });
    mockSessionService.load.mockResolvedValue(legacySession);
    mockSessionService.inferNextStage.mockReturnValueOnce('fetch');

    const merged = await (command as any).loadAndMergeSessionDefaults({ sessionId: 'existing-uuid', silent: true });
    expect(merged.options.ticketKey).toBe('PROJ-202');
    expect(merged.options.to).toBe('commit');

    await expect(
      (command as any).validateAndResolveInputs([], { sessionId: 'existing-uuid', silent: true })
    ).rejects.toThrow('--action is required when running PLAN stage');
  });

  it('prompts before clearing a missing session in interactive mode', async () => {
    const command = await buildCommand();
    mockSessionService.load.mockResolvedValueOnce(null);
    mockPromptService.confirm.mockResolvedValueOnce(true);
    setInteractiveSession();

    const merged = await (command as any).loadAndMergeSessionDefaults({ sessionId: 'missing-uuid', silent: true });

    expect(mockPromptService.confirm).toHaveBeenCalledTimes(1);
    expect(mockPromptService.confirm.mock.calls[0][0]).toEqual({
      message: 'Session missing-uuid not found. Start a new session?', default: false,
    });
    expect(merged.options.sessionId).toBeUndefined();
  });

  it('exits with the existing not-found error in non-interactive mode', async () => {
    const command = await buildCommand();
    mockSessionService.load.mockResolvedValueOnce(null);
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => {}) as any);
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    await command.run([], { sessionId: 'missing-uuid', silent: true } as any);

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(consoleErrorSpy.mock.calls.map(call => call.join(' ')).join('\n')).toContain(
      'Session missing-uuid not found'
    );

    exitSpy.mockRestore();
    consoleErrorSpy.mockRestore();
  });

  it('rejects --custom-plan with non-.md extension', async () => {
    const command = await buildCommand();
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => {}) as any);
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    await command.run([], {
      customPlan: 'bar.yaml',
      from: 'plan',
      action: 'fix',
    } as any);

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(consoleErrorSpy.mock.calls.map(call => call.join(' ')).join('\n')).toContain('.md');

    exitSpy.mockRestore();
    consoleErrorSpy.mockRestore();
  });

  it('stores default artifacts under the cwd namespace in dry-run mode', async () => {
    const command = await buildCommand();
    const dryRunPreview = (command as any).dryRunPreview as jest.Mocked<DryRunPreviewService>;
    jest.spyOn(require('fs'), 'existsSync').mockReturnValue(false);
    jest.spyOn(require('fs'), 'readdirSync').mockReturnValue([] as any);

    await command.run([], {
      ticketKey: 'PROJ-1',
      from: 'fetch',
      to: 'plan',
      action: 'fix',
      dryRun: true,
    });

    const fetchPreview = dryRunPreview.previewFileWrite.mock.calls[0][0];
    const planPreview = dryRunPreview.previewFileWrite.mock.calls[1][0];
    const expectedDir = path.join(getWfHomeDir(), 'consumer-app', 'jira');

    expect(path.dirname(fetchPreview.filePath)).toBe(expectedDir);
    expect(path.dirname(planPreview.filePath)).toBe(expectedDir);
  });

  it('stores repo-scoped artifacts under the targeted repo namespace in dry-run mode', async () => {
    const command = await buildCommand();
    const dryRunPreview = (command as any).dryRunPreview as jest.Mocked<DryRunPreviewService>;
    jest.spyOn(require('fs'), 'existsSync').mockReturnValue(false);
    jest.spyOn(require('fs'), 'readdirSync').mockReturnValue([] as any);

    await command.run([], {
      ticketKey: 'PROJ-1',
      from: 'fetch',
      to: 'plan',
      action: 'fix',
      repos: ['repo-a'],
      dryRun: true,
    });

    const fetchPreview = dryRunPreview.previewFileWrite.mock.calls[0][0];
    const planPreview = dryRunPreview.previewFileWrite.mock.calls[1][0];
    const expectedDir = path.join(getWfHomeDir(), 'repo-a', 'jira');

    expect(path.dirname(fetchPreview.filePath)).toBe(expectedDir);
    expect(path.dirname(planPreview.filePath)).toBe(expectedDir);
  });

  it('resolves a hashed plan token when resuming from implement without --action', async () => {
    const hash = hashPlanArtifactSources(['PROJ-1']);
    const artifactDir = path.join(getWfHomeDir(), 'repo-a', 'jira');
    const ticketPath = path.join(artifactDir, 'PROJ-1.md');
    const planPath = path.join(artifactDir, `2026-04-16-${hash}-fix-plan.json`);
    const manifestPath = buildPlanArtifactManifestPath(planPath);
    const ticketMarkdown = '# PROJ-1: Fix login\n\n## Description\n\nRestore auth flow';

    const mockOrchestrator = {
      fetcher: {
        loadFromDisk: jest.fn().mockReturnValue({
          ticketKey: 'PROJ-1',
          content: ticketMarkdown,
          path: ticketPath,
        }),
      },
      planner: {
        loadFromDisk: jest.fn().mockReturnValue({
          plan: {
            action: 'fix',
            summary: 'Repair the cached plan',
            estimatedComplexity: 'medium',
            steps: ['Patch the login flow'],
            affectedFiles: ['repo-a/src/auth.ts'],
            affectedRepositories: ['repo-a'],
          },
          action: 'fix',
          path: planPath,
        }),
      },
      implementer: {
        execute: jest.fn().mockResolvedValue({
          type: 'implementation', hasChanges: true, branchName: null, verificationOutcomes: [],
        }),
      },
    };
    const module = await Test.createTestingModule({
      providers: [
        { provide: PromptService, useValue: mockPromptService },
        IssueCommand,
        { provide: ConversationService, useValue: {} },
        {
          provide: LoggerService,
          useValue: {
            info: jest.fn(),
            warn: jest.fn(),
            error: jest.fn(),
            success: jest.fn(),
          },
        },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string, defaultValue?: string) => {
              if (key === 'tracker') return 'jira';
              if (key === 'ai.provider') return 'openai';
              return defaultValue;
            }),
          },
        },
        {
          provide: DryRunPreviewService,
          useValue: {
            showHeader: jest.fn(),
            showStageHeader: jest.fn(),
            showSummary: jest.fn(),
            showValidationResult: jest.fn(),
            showSkipped: jest.fn(),
            showNoSideEffects: jest.fn(),
            previewApiCall: jest.fn(),
            previewFileRead: jest.fn(),
            previewFileWrite: jest.fn(),
          },
        },
        { provide: AgentOrchestrator, useValue: mockOrchestrator },
        {
          provide: AiService,
          useValue: {
            getProviderDisplayName: jest.fn().mockReturnValue('OpenAI'),
            getProviderEndpoint: jest.fn().mockReturnValue('/chat/completions'),
          },
        },
        { provide: SessionService, useValue: mockSessionService },
        { provide: GitService, useValue: mockGitService },
        { provide: ReviewResolutionDecisionService, useValue: { decide: mockDecide } },
        {
          provide: ReviewPresenter,
          useValue: { displayReview: jest.fn(), formatTraceSectionNotes: jest.fn().mockReturnValue([]) },
        },
      ],
    }).compile();
    const command = module.get(IssueCommand);

    jest
      .spyOn(require('fs'), 'existsSync')
      .mockImplementation(
        (input: string) =>
          String(input) === ticketPath
          || String(input) === planPath
          || String(input) === manifestPath
          || String(input) === artifactDir,
      );
    jest.spyOn(require('fs'), 'readdirSync').mockReturnValue([path.basename(manifestPath)] as any);
    jest.spyOn(require('fs'), 'readFileSync').mockImplementation((input: any) => {
      const filePath = String(input);
      if (filePath === ticketPath) {
        return ticketMarkdown;
      }
      if (filePath === manifestPath) {
        return JSON.stringify({
          artifactPath: planPath,
          action: 'fix',
          createdAt: new Date('2026-04-16T00:00:00.000Z').toISOString(),
          format: 'json',
          hash,
          sourceKind: 'ticket',
          sourceName: 'PROJ-1',
          ticketKey: 'PROJ-1',
        });
      }
      if (filePath === planPath) {
        return JSON.stringify({
          action: 'fix',
          summary: 'Repair the cached plan',
          estimatedComplexity: 'medium',
          steps: ['Patch the login flow'],
          affectedFiles: ['repo-a/src/auth.ts'],
          affectedRepositories: ['repo-a'],
        });
      }
      return '';
    });

    await command.run([`2026-04-16-${hash}-fix-plan.json`], {
      from: 'implement',
      to: 'implement',
      repos: ['repo-a'],
    });

    expect(mockOrchestrator.fetcher.loadFromDisk).toHaveBeenCalledWith(
      'PROJ-1',
      'jira',
      path.join('/tmp/consumer-app', 'repo-a'),
      undefined,
    );
    expect(mockOrchestrator.planner.loadFromDisk).toHaveBeenCalledWith(ticketPath, undefined, undefined, path.join('/tmp/consumer-app', 'repo-a'));
    expect(mockOrchestrator.implementer.execute).toHaveBeenCalledWith(
      expect.objectContaining({ ticketKey: 'PROJ-1' }),
      expect.objectContaining({ action: 'fix', path: planPath }),
      expect.objectContaining({ trackerName: 'jira' }),
    );
  });

  it('resolves a plan token via direct file-path fallback when manifest-based resolution fails (no --repos)', async () => {
    const hash = hashPlanArtifactSources(['PROJ-2']);
    const artifactDir = path.join(getWfHomeDir(), 'consumer-app', 'jira');
    const planFilename = `2026-06-30-${hash}-fix-plan.json`;
    const planPath = path.join(artifactDir, planFilename);
    const manifestPath = buildPlanArtifactManifestPath(planPath);
    const ticketPath = path.join(artifactDir, 'PROJ-2.md');
    const ticketMarkdown = '# PROJ-2: Fallback fix\n\n## Description\n\nTest fallback';

    const mockOrchestrator = {
      fetcher: {
        loadFromDisk: jest.fn().mockReturnValue({
          ticketKey: 'PROJ-2',
          content: ticketMarkdown,
          path: ticketPath,
        }),
      },
      planner: {
        loadFromDisk: jest.fn().mockReturnValue({
          plan: {
            action: 'fix',
            summary: 'Fallback plan',
            estimatedComplexity: 'low',
            steps: ['Apply patch'],
            affectedFiles: ['src/auth.ts'],
            affectedRepositories: [],
          },
          action: 'fix',
          path: planPath,
        }),
      },
      implementer: {
        execute: jest.fn().mockResolvedValue({
          type: 'implementation', hasChanges: true, branchName: null, verificationOutcomes: [],
        }),
      },
    };
    const module = await Test.createTestingModule({
      providers: [
        { provide: PromptService, useValue: mockPromptService },
        IssueCommand,
        { provide: ConversationService, useValue: {} },
        {
          provide: LoggerService,
          useValue: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), success: jest.fn() },
        },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string, defaultValue?: string) => {
              if (key === 'tracker') return 'jira';
              if (key === 'ai.provider') return 'openai';
              return defaultValue;
            }),
          },
        },
        {
          provide: DryRunPreviewService,
          useValue: {
            showHeader: jest.fn(),
            showStageHeader: jest.fn(),
            showSummary: jest.fn(),
            showValidationResult: jest.fn(),
            showSkipped: jest.fn(),
            showNoSideEffects: jest.fn(),
            previewApiCall: jest.fn(),
            previewFileRead: jest.fn(),
            previewFileWrite: jest.fn(),
          },
        },
        { provide: AgentOrchestrator, useValue: mockOrchestrator },
        {
          provide: AiService,
          useValue: { getProviderDisplayName: jest.fn().mockReturnValue('OpenAI') },
        },
        { provide: SessionService, useValue: mockSessionService },
        { provide: GitService, useValue: mockGitService },
        { provide: ReviewResolutionDecisionService, useValue: { decide: mockDecide } },
        {
          provide: ReviewPresenter,
          useValue: { displayReview: jest.fn(), formatTraceSectionNotes: jest.fn().mockReturnValue([]) },
        },
      ],
    }).compile();
    const command = module.get(IssueCommand);

    // readdirSync returns empty — manifest scanner finds nothing
    jest.spyOn(require('fs'), 'readdirSync').mockReturnValue([] as any);
    // existsSync succeeds for the direct plan path and its manifest
    jest
      .spyOn(require('fs'), 'existsSync')
      .mockImplementation(
        (input: string) =>
          String(input) === planPath
          || String(input) === manifestPath
          || String(input) === ticketPath
          || String(input) === artifactDir,
      );
    jest.spyOn(require('fs'), 'readFileSync').mockImplementation((input: any) => {
      const filePath = String(input);
      if (filePath === manifestPath) {
        return JSON.stringify({
          artifactPath: planPath,
          action: 'fix',
          createdAt: new Date('2026-06-30T00:00:00.000Z').toISOString(),
          format: 'json',
          hash,
          sourceKind: 'ticket',
          sourceName: 'PROJ-2',
          ticketKey: 'PROJ-2',
        });
      }
      if (filePath === ticketPath) return ticketMarkdown;
      if (filePath === planPath) {
        return JSON.stringify({
          action: 'fix',
          summary: 'Fallback plan',
          estimatedComplexity: 'low',
          steps: ['Apply patch'],
          affectedFiles: ['src/auth.ts'],
          affectedRepositories: [],
        });
      }
      return '';
    });

    await command.run([planFilename], { from: 'implement', to: 'implement' });

    expect(mockOrchestrator.fetcher.loadFromDisk).toHaveBeenCalledWith('PROJ-2', 'jira', mockCwd, undefined);
  });

  it('resolves a plan token via direct file-path fallback when --repos is provided', async () => {
    const hash = hashPlanArtifactSources(['PROJ-3']);
    const artifactDir = path.join(getWfHomeDir(), 'target-repo', 'jira');
    const planFilename = `2026-06-30-${hash}-fix-plan.json`;
    const planPath = path.join(artifactDir, planFilename);
    const manifestPath = buildPlanArtifactManifestPath(planPath);
    const ticketPath = path.join(artifactDir, 'PROJ-3.md');
    const ticketMarkdown = '# PROJ-3: Repo-scoped fallback\n\n## Description\n\nTest repo scope';

    const mockOrchestrator = {
      fetcher: {
        loadFromDisk: jest.fn().mockReturnValue({
          ticketKey: 'PROJ-3',
          content: ticketMarkdown,
          path: ticketPath,
        }),
      },
      planner: {
        loadFromDisk: jest.fn().mockReturnValue({
          plan: {
            action: 'fix',
            summary: 'Repo-scoped fallback plan',
            estimatedComplexity: 'low',
            steps: ['Apply repo patch'],
            affectedFiles: ['target-repo/src/main.ts'],
            affectedRepositories: ['target-repo'],
          },
          action: 'fix',
          path: planPath,
        }),
      },
      implementer: {
        execute: jest.fn().mockResolvedValue({
          type: 'implementation', hasChanges: true, branchName: null, verificationOutcomes: [],
        }),
      },
    };
    const module = await Test.createTestingModule({
      providers: [
        { provide: PromptService, useValue: mockPromptService },
        IssueCommand,
        { provide: ConversationService, useValue: {} },
        {
          provide: LoggerService,
          useValue: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), success: jest.fn() },
        },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string, defaultValue?: string) => {
              if (key === 'tracker') return 'jira';
              if (key === 'ai.provider') return 'openai';
              return defaultValue;
            }),
          },
        },
        {
          provide: DryRunPreviewService,
          useValue: {
            showHeader: jest.fn(),
            showStageHeader: jest.fn(),
            showSummary: jest.fn(),
            showValidationResult: jest.fn(),
            showSkipped: jest.fn(),
            showNoSideEffects: jest.fn(),
            previewApiCall: jest.fn(),
            previewFileRead: jest.fn(),
            previewFileWrite: jest.fn(),
          },
        },
        { provide: AgentOrchestrator, useValue: mockOrchestrator },
        {
          provide: AiService,
          useValue: { getProviderDisplayName: jest.fn().mockReturnValue('OpenAI') },
        },
        { provide: SessionService, useValue: mockSessionService },
        { provide: GitService, useValue: mockGitService },
        { provide: ReviewResolutionDecisionService, useValue: { decide: mockDecide } },
        {
          provide: ReviewPresenter,
          useValue: { displayReview: jest.fn(), formatTraceSectionNotes: jest.fn().mockReturnValue([]) },
        },
      ],
    }).compile();
    const command = module.get(IssueCommand);

    jest.spyOn(require('fs'), 'readdirSync').mockReturnValue([] as any);
    jest
      .spyOn(require('fs'), 'existsSync')
      .mockImplementation(
        (input: string) =>
          String(input) === planPath
          || String(input) === manifestPath
          || String(input) === ticketPath
          || String(input) === artifactDir,
      );
    jest.spyOn(require('fs'), 'readFileSync').mockImplementation((input: any) => {
      const filePath = String(input);
      if (filePath === manifestPath) {
        return JSON.stringify({
          artifactPath: planPath,
          action: 'fix',
          createdAt: new Date('2026-06-30T00:00:00.000Z').toISOString(),
          format: 'json',
          hash,
          sourceKind: 'ticket',
          sourceName: 'PROJ-3',
          ticketKey: 'PROJ-3',
        });
      }
      if (filePath === ticketPath) return ticketMarkdown;
      if (filePath === planPath) {
        return JSON.stringify({
          action: 'fix',
          summary: 'Repo-scoped fallback plan',
          estimatedComplexity: 'low',
          steps: ['Apply repo patch'],
          affectedFiles: ['target-repo/src/main.ts'],
          affectedRepositories: ['target-repo'],
        });
      }
      return '';
    });

    await command.run([planFilename], {
      from: 'implement',
      to: 'implement',
      repos: ['target-repo'],
    });

    expect(mockOrchestrator.fetcher.loadFromDisk).toHaveBeenCalledWith(
      'PROJ-3',
      'jira',
      path.join('/tmp/consumer-app', 'target-repo'),
      undefined,
    );
  });

  it('resolves a plan token from the custom artifact directory when tracker directory has no match', async () => {
    const hash = hashPlanArtifactSources(['PROJ-4']);
    const customDir = path.join(getWfHomeDir(), 'consumer-app');
    const trackerDir = path.join(customDir, 'jira');
    const planFilename = `2026-06-30-${hash}-fix-plan.json`;
    const planPath = path.join(customDir, planFilename);
    const manifestPath = buildPlanArtifactManifestPath(planPath);
    const ticketPath = path.join(trackerDir, 'PROJ-4.md');
    const ticketMarkdown = '# PROJ-4: Custom source\n\n## Description\n\nCustom plan';

    const mockOrchestrator = {
      fetcher: {
        loadFromDisk: jest.fn().mockReturnValue({
          ticketKey: 'PROJ-4',
          content: ticketMarkdown,
          path: ticketPath,
        }),
      },
      planner: {
        loadFromDisk: jest.fn().mockReturnValue({
          plan: {
            action: 'fix',
            summary: 'Custom source plan',
            estimatedComplexity: 'low',
            steps: ['Apply custom patch'],
            affectedFiles: ['src/custom.ts'],
            affectedRepositories: [],
          },
          action: 'fix',
          path: planPath,
        }),
      },
      implementer: {
        execute: jest.fn().mockResolvedValue({
          type: 'implementation', hasChanges: true, branchName: null, verificationOutcomes: [],
        }),
      },
    };
    const module = await Test.createTestingModule({
      providers: [
        { provide: PromptService, useValue: mockPromptService },
        IssueCommand,
        { provide: ConversationService, useValue: {} },
        {
          provide: LoggerService,
          useValue: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), success: jest.fn() },
        },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string, defaultValue?: string) => {
              if (key === 'tracker') return 'jira';
              if (key === 'ai.provider') return 'openai';
              return defaultValue;
            }),
          },
        },
        {
          provide: DryRunPreviewService,
          useValue: {
            showHeader: jest.fn(),
            showStageHeader: jest.fn(),
            showSummary: jest.fn(),
            showValidationResult: jest.fn(),
            showSkipped: jest.fn(),
            showNoSideEffects: jest.fn(),
            previewApiCall: jest.fn(),
            previewFileRead: jest.fn(),
            previewFileWrite: jest.fn(),
          },
        },
        { provide: AgentOrchestrator, useValue: mockOrchestrator },
        {
          provide: AiService,
          useValue: { getProviderDisplayName: jest.fn().mockReturnValue('OpenAI') },
        },
        { provide: SessionService, useValue: mockSessionService },
        { provide: GitService, useValue: mockGitService },
        { provide: ReviewResolutionDecisionService, useValue: { decide: mockDecide } },
        {
          provide: ReviewPresenter,
          useValue: { displayReview: jest.fn(), formatTraceSectionNotes: jest.fn().mockReturnValue([]) },
        },
      ],
    }).compile();
    const command = module.get(IssueCommand);

    // trackerDir (jira/) has no manifests and no direct match
    jest.spyOn(require('fs'), 'readdirSync').mockReturnValue([] as any);
    jest
      .spyOn(require('fs'), 'existsSync')
      .mockImplementation(
        (input: string) => String(input) === planPath || String(input) === manifestPath || String(input) === ticketPath,
      );
    jest.spyOn(require('fs'), 'readFileSync').mockImplementation((input: any) => {
      const filePath = String(input);
      if (filePath === manifestPath) {
        return JSON.stringify({
          artifactPath: planPath,
          action: 'fix',
          createdAt: new Date('2026-06-30T00:00:00.000Z').toISOString(),
          format: 'json',
          hash,
          sourceKind: 'ticket',
          sourceName: 'PROJ-4',
          ticketKey: 'PROJ-4',
        });
      }
      if (filePath === ticketPath) return ticketMarkdown;
      if (filePath === planPath) {
        return JSON.stringify({
          action: 'fix',
          summary: 'Custom source plan',
          estimatedComplexity: 'low',
          steps: ['Apply custom patch'],
          affectedFiles: ['src/custom.ts'],
          affectedRepositories: [],
        });
      }
      return '';
    });

    await command.run([planFilename], { from: 'implement', to: 'implement' });

    expect(mockOrchestrator.fetcher.loadFromDisk).toHaveBeenCalledWith('PROJ-4', 'jira', mockCwd, undefined);
  });

  it('defers provider session selection until a resumable stage runs for a custom plan token', async () => {
    const hash = hashPlanArtifactSources(['PROJ-5']);
    const customDir = path.join(getWfHomeDir(), 'consumer-app');
    const planFilename = `2026-06-30-${hash}-fix-plan.json`;
    const planPath = path.join(customDir, planFilename);
    const manifestPath = buildPlanArtifactManifestPath(planPath);

    const mockOrchestrator = {
      fetcher: {
        loadFromDisk: jest.fn().mockReturnValue({
          ticketKey: 'PROJ-5',
          content: '# PROJ-5\n\nTest',
          path: path.join('/tmp/consumer-app', 'jira', 'PROJ-5.md'),
        }),
      },
      implementer: {
        execute: jest.fn().mockResolvedValue({
          type: 'implementation', hasChanges: true, branchName: null, verificationOutcomes: [],
        }),
      },
    };

    const module = await Test.createTestingModule({
      providers: [
        { provide: PromptService, useValue: mockPromptService },
        IssueCommand,
        { provide: ConversationService, useValue: {} },
        {
          provide: LoggerService,
          useValue: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), success: jest.fn() },
        },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string, defaultValue?: string) => {
              if (key === 'tracker') return 'jira';
              if (key === 'ai.provider') return 'openai';
              return defaultValue;
            }),
          },
        },
        {
          provide: DryRunPreviewService,
          useValue: {
            showHeader: jest.fn(),
            showStageHeader: jest.fn(),
            showSummary: jest.fn(),
            showValidationResult: jest.fn(),
            showSkipped: jest.fn(),
            showNoSideEffects: jest.fn(),
            previewApiCall: jest.fn(),
            previewFileRead: jest.fn(),
            previewFileWrite: jest.fn(),
          },
        },
        { provide: AgentOrchestrator, useValue: mockOrchestrator },
        {
          provide: AiService,
          useValue: { getProviderDisplayName: jest.fn().mockReturnValue('OpenAI') },
        },
        { provide: SessionService, useValue: mockSessionService },
        { provide: GitService, useValue: mockGitService },
        { provide: ReviewResolutionDecisionService, useValue: { decide: mockDecide } },
        {
          provide: ReviewPresenter,
          useValue: { displayReview: jest.fn(), formatTraceSectionNotes: jest.fn().mockReturnValue([]) },
        },
      ],
    }).compile();
    const command = module.get(IssueCommand);

    jest.spyOn(require('fs'), 'readdirSync').mockReturnValue([] as any);
    jest
      .spyOn(require('fs'), 'existsSync')
      .mockImplementation((input: string) => String(input) === planPath || String(input) === manifestPath);
    jest.spyOn(require('fs'), 'readFileSync').mockImplementation((input: any) => {
      const filePath = String(input);
      if (filePath === manifestPath) {
        return JSON.stringify({
          artifactPath: planPath,
          action: 'fix',
          createdAt: new Date('2026-06-30T00:00:00.000Z').toISOString(),
          format: 'json',
          hash,
          sourceKind: 'custom',
          sourceName: 'PROJ-5',
        });
      }
      if (filePath === planPath) {
        return JSON.stringify({
          action: 'fix',
          summary: 'Test plan',
          estimatedComplexity: 'low',
          steps: ['Step 1'],
          affectedFiles: ['src/test.ts'],
          affectedRepositories: [],
        });
      }
      return '';
    });

    setInteractiveSession();

    await command.run([planFilename], { from: 'implement', to: 'implement' });

    expect(mockSessionService.save.mock.calls[0][0]).toEqual(expect.objectContaining({ sourceType: 'custom' }));
    expectNoPrompt();
    expect(mockSessionService.recordStageStart).toHaveBeenCalledWith(
      expect.any(Object),
      'plan',
      expect.objectContaining({ provider: expect.any(String), backend: expect.any(String) }),
      expect.any(String),
    );
    expect(mockSessionService.recordProviderSessionId).not.toHaveBeenCalledWith(
      expect.any(Object), 'plan', expect.any(String)
    );
    expect(mockSessionService.recordStageComplete).toHaveBeenCalledWith(expect.any(Object), 'plan', 'Test plan');
  });

  it('skips provider session ID prompt when not in interactive session', async () => {
    const hash = hashPlanArtifactSources(['PROJ-6']);
    const customDir = path.join(getWfHomeDir(), 'consumer-app');
    const planFilename = `2026-06-30-${hash}-fix-plan.json`;
    const planPath = path.join(customDir, planFilename);
    const manifestPath = buildPlanArtifactManifestPath(planPath);

    const mockOrchestrator = {
      fetcher: {
        loadFromDisk: jest.fn().mockReturnValue({
          ticketKey: 'PROJ-6',
          content: '# PROJ-6\n\nTest',
          path: path.join('/tmp/consumer-app', 'jira', 'PROJ-6.md'),
        }),
      },
      implementer: {
        execute: jest.fn().mockResolvedValue({
          type: 'implementation', hasChanges: true, branchName: null, verificationOutcomes: [],
        }),
      },
    };

    const module = await Test.createTestingModule({
      providers: [
        { provide: PromptService, useValue: mockPromptService },
        IssueCommand,
        { provide: ConversationService, useValue: {} },
        {
          provide: LoggerService,
          useValue: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), success: jest.fn() },
        },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string, defaultValue?: string) => {
              if (key === 'tracker') return 'jira';
              if (key === 'ai.provider') return 'openai';
              return defaultValue;
            }),
          },
        },
        {
          provide: DryRunPreviewService,
          useValue: {
            showHeader: jest.fn(),
            showStageHeader: jest.fn(),
            showSummary: jest.fn(),
            showValidationResult: jest.fn(),
            showSkipped: jest.fn(),
            showNoSideEffects: jest.fn(),
            previewApiCall: jest.fn(),
            previewFileRead: jest.fn(),
            previewFileWrite: jest.fn(),
          },
        },
        { provide: AgentOrchestrator, useValue: mockOrchestrator },
        {
          provide: AiService,
          useValue: { getProviderDisplayName: jest.fn().mockReturnValue('OpenAI') },
        },
        { provide: SessionService, useValue: mockSessionService },
        { provide: GitService, useValue: mockGitService },
        { provide: ReviewResolutionDecisionService, useValue: { decide: mockDecide } },
        {
          provide: ReviewPresenter,
          useValue: { displayReview: jest.fn(), formatTraceSectionNotes: jest.fn().mockReturnValue([]) },
        },
      ],
    }).compile();
    const command = module.get(IssueCommand);

    jest.spyOn(require('fs'), 'readdirSync').mockReturnValue([] as any);
    jest
      .spyOn(require('fs'), 'existsSync')
      .mockImplementation((input: string) => String(input) === planPath || String(input) === manifestPath);
    jest.spyOn(require('fs'), 'readFileSync').mockImplementation((input: any) => {
      const filePath = String(input);
      if (filePath === manifestPath) {
        return JSON.stringify({
          artifactPath: planPath,
          action: 'fix',
          createdAt: new Date('2026-06-30T00:00:00.000Z').toISOString(),
          format: 'json',
          hash,
          sourceKind: 'custom',
          sourceName: 'PROJ-6',
        });
      }
      if (filePath === planPath) {
        return JSON.stringify({
          action: 'fix',
          summary: 'Test plan',
          estimatedComplexity: 'low',
          steps: ['Step 1'],
          affectedFiles: ['src/test.ts'],
          affectedRepositories: [],
        });
      }
      return '';
    });

    await command.run([planFilename], { from: 'implement', to: 'implement' });

    expectNoPrompt();
    // Session lifecycle still runs even without the interactive prompt
    expect(mockSessionService.recordStageStart).toHaveBeenCalledWith(
      expect.any(Object),
      'plan',
      expect.any(Object),
      expect.any(String),
    );
    expect(mockSessionService.recordStageComplete).toHaveBeenCalledWith(expect.any(Object), 'plan', 'Test plan');
  });

  it('threads resumeProviderSessionId from validateForStage to implementer.execute', async () => {
    const hash = hashPlanArtifactSources(['PROJ-7']);
    const customDir = path.join(getWfHomeDir(), 'consumer-app');
    const planFilename = `2026-06-30-${hash}-fix-plan.json`;
    const planPath = path.join(customDir, planFilename);
    const manifestPath = buildPlanArtifactManifestPath(planPath);

    const mockImplementerExecute = jest.fn().mockResolvedValue({
      type: 'implementation', hasChanges: true, branchName: null, verificationOutcomes: [],
    });
    const mockOrchestrator = {
      fetcher: {
        loadFromDisk: jest.fn().mockReturnValue({
          ticketKey: 'PROJ-7',
          content: '# PROJ-7\n\nTest',
          path: path.join('/tmp/consumer-app', 'jira', 'PROJ-7.md'),
        }),
      },
      implementer: { execute: mockImplementerExecute },
    };

    const module = await Test.createTestingModule({
      providers: [
        { provide: PromptService, useValue: mockPromptService },
        IssueCommand,
        { provide: ConversationService, useValue: {} },
        {
          provide: LoggerService,
          useValue: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), success: jest.fn() },
        },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string, defaultValue?: string) => {
              if (key === 'tracker') return 'jira';
              if (key === 'ai.provider') return 'openai';
              return defaultValue;
            }),
          },
        },
        {
          provide: DryRunPreviewService,
          useValue: {
            showHeader: jest.fn(),
            showStageHeader: jest.fn(),
            showSummary: jest.fn(),
            showValidationResult: jest.fn(),
            showSkipped: jest.fn(),
            showNoSideEffects: jest.fn(),
            previewApiCall: jest.fn(),
            previewFileRead: jest.fn(),
            previewFileWrite: jest.fn(),
          },
        },
        { provide: AgentOrchestrator, useValue: mockOrchestrator },
        {
          provide: AiService,
          useValue: { getProviderDisplayName: jest.fn().mockReturnValue('OpenAI') },
        },
        { provide: SessionService, useValue: mockSessionService },
        { provide: GitService, useValue: mockGitService },
        { provide: ReviewResolutionDecisionService, useValue: { decide: mockDecide } },
        {
          provide: ReviewPresenter,
          useValue: { displayReview: jest.fn(), formatTraceSectionNotes: jest.fn().mockReturnValue([]) },
        },
      ],
    }).compile();
    const command = module.get(IssueCommand);

    jest.spyOn(require('fs'), 'readdirSync').mockReturnValue([] as any);
    jest
      .spyOn(require('fs'), 'existsSync')
      .mockImplementation((input: string) => String(input) === planPath || String(input) === manifestPath);
    jest.spyOn(require('fs'), 'readFileSync').mockImplementation((input: any) => {
      const filePath = String(input);
      if (filePath === manifestPath) {
        return JSON.stringify({
          artifactPath: planPath,
          action: 'fix',
          createdAt: new Date('2026-06-30T00:00:00.000Z').toISOString(),
          format: 'json',
          hash,
          sourceKind: 'custom',
          sourceName: 'PROJ-7',
        });
      }
      if (filePath === planPath) {
        return JSON.stringify({
          action: 'fix',
          summary: 'Test plan',
          estimatedComplexity: 'low',
          steps: ['Step 1'],
          affectedFiles: ['src/test.ts'],
          affectedRepositories: [],
        });
      }
      return '';
    });

    // Configure validateForStage to return a resumable session ID for the implement stage
    mockSessionService.validateForStage.mockReturnValue({
      canResume: true,
      providerSessionCandidate: {
        stage: 'plan', provider: 'anthropic', backend: 'agent',
        providerSessionId: 'sess-plan-123', recordedAt: '2026-09-28T10:00:00.000Z',
      },
      resumableProviderSessionId: 'sess-plan-123',
      priorSummary: 'Plan summary from prior stage',
      warnings: [],
    });
    (command as any).configService.get = jest.fn((key: string, defaultValue?: string) => {
      if (key === 'stages.implement.provider') return 'anthropic';
      if (key === 'stages.implement.backend') return 'cli';
      return defaultValue;
    });
    (selectProviderSession as jest.Mock).mockResolvedValue({
      kind: 'latest', stage: 'plan', providerSessionId: 'sess-plan-123',
    });

    await command.run([planFilename], { from: 'implement', to: 'implement' });

    expect(mockSessionService.validateForStage).toHaveBeenCalledWith(
      expect.any(Object),
      'implement',
      expect.any(Object),
      expect.any(Function),
    );
    expect(mockImplementerExecute).toHaveBeenCalledWith(
      expect.any(Object),
      expect.any(Object),
      expect.objectContaining({
        resumeProviderSessionId: 'sess-plan-123',
        priorStageSummary: 'Plan summary from prior stage',
      }),
    );
    expect(mockSessionService.recordStageStart).toHaveBeenCalledWith(
      expect.any(Object),
      'implement',
      expect.any(Object),
      expect.any(String),
    );
    expect(mockSessionService.recordStageComplete).toHaveBeenCalledWith(expect.any(Object), 'implement', null);
  });

  it('copies the plan manifest\'s recorded sourceBranch onto the session after the implement stage', async () => {
    const hash = hashPlanArtifactSources(['PROJ-7']);
    const customDir = path.join(getWfHomeDir(), 'consumer-app');
    const planFilename = `2026-06-30-${hash}-fix-plan.json`;
    const planPath = path.join(customDir, planFilename);
    const manifestPath = buildPlanArtifactManifestPath(planPath);

    const mockImplementerExecute = jest.fn().mockResolvedValue({
      type: 'implementation', hasChanges: true, branchName: 'feature/PROJ-7', verificationOutcomes: [],
    });
    const mockOrchestrator = {
      fetcher: {
        loadFromDisk: jest.fn().mockReturnValue({
          ticketKey: 'PROJ-7',
          content: '# PROJ-7\n\nTest',
          path: path.join('/tmp/consumer-app', 'jira', 'PROJ-7.md'),
        }),
      },
      implementer: { execute: mockImplementerExecute },
    };

    const module = await Test.createTestingModule({
      providers: [
        { provide: PromptService, useValue: mockPromptService },
        IssueCommand,
        { provide: ConversationService, useValue: {} },
        {
          provide: LoggerService,
          useValue: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), success: jest.fn() },
        },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string, defaultValue?: string) => {
              if (key === 'tracker') return 'jira';
              if (key === 'ai.provider') return 'openai';
              return defaultValue;
            }),
          },
        },
        {
          provide: DryRunPreviewService,
          useValue: {
            showHeader: jest.fn(),
            showStageHeader: jest.fn(),
            showSummary: jest.fn(),
            showValidationResult: jest.fn(),
            showSkipped: jest.fn(),
            showNoSideEffects: jest.fn(),
            previewApiCall: jest.fn(),
            previewFileRead: jest.fn(),
            previewFileWrite: jest.fn(),
          },
        },
        { provide: AgentOrchestrator, useValue: mockOrchestrator },
        {
          provide: AiService,
          useValue: { getProviderDisplayName: jest.fn().mockReturnValue('OpenAI') },
        },
        { provide: SessionService, useValue: mockSessionService },
        { provide: GitService, useValue: mockGitService },
        { provide: ReviewResolutionDecisionService, useValue: { decide: mockDecide } },
        {
          provide: ReviewPresenter,
          useValue: { displayReview: jest.fn(), formatTraceSectionNotes: jest.fn().mockReturnValue([]) },
        },
      ],
    }).compile();
    const command = module.get(IssueCommand);

    jest.spyOn(require('fs'), 'readdirSync').mockReturnValue([] as any);
    jest
      .spyOn(require('fs'), 'existsSync')
      .mockImplementation((input: string) => String(input) === planPath || String(input) === manifestPath);
    jest.spyOn(require('fs'), 'readFileSync').mockImplementation((input: any) => {
      const filePath = String(input);
      if (filePath === manifestPath) {
        return JSON.stringify({
          artifactPath: planPath,
          action: 'fix',
          createdAt: new Date('2026-06-30T00:00:00.000Z').toISOString(),
          format: 'json',
          hash,
          sourceKind: 'custom',
          sourceName: 'PROJ-7',
          sourceBranch: 'release/2026',
        });
      }
      if (filePath === planPath) {
        return JSON.stringify({
          action: 'fix',
          summary: 'Test plan',
          estimatedComplexity: 'low',
          steps: ['Step 1'],
          affectedFiles: ['src/test.ts'],
          affectedRepositories: [],
        });
      }
      return '';
    });

    mockSessionService.validateForStage.mockReturnValue({
      canResume: true,
      resumableProviderSessionId: 'sess-plan-123',
      priorSummary: 'Plan summary from prior stage',
      warnings: [],
    });

    await command.run([planFilename], { from: 'implement', to: 'implement' });

    expect(mockSessionService.recordSourceBranch).toHaveBeenCalledWith(expect.any(Object), 'release/2026');
  });

  it('persists new session to disk before executing stages', async () => {
    const mockOrchestrator = {
      fetcher: { execute: jest.fn().mockRejectedValue(new Error('fetch failed')) },
    };

    const module = await Test.createTestingModule({
      providers: [
        { provide: PromptService, useValue: mockPromptService },
        IssueCommand,
        { provide: ConversationService, useValue: {} },
        {
          provide: LoggerService,
          useValue: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), success: jest.fn() },
        },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string, defaultValue?: string) => {
              if (key === 'tracker') return 'jira';
              if (key === 'ai.provider') return 'openai';
              return defaultValue;
            }),
          },
        },
        {
          provide: DryRunPreviewService,
          useValue: {
            showHeader: jest.fn(),
            showStageHeader: jest.fn(),
            showSummary: jest.fn(),
            showValidationResult: jest.fn(),
            showSkipped: jest.fn(),
            showNoSideEffects: jest.fn(),
            previewApiCall: jest.fn(),
            previewFileRead: jest.fn(),
            previewFileWrite: jest.fn(),
          },
        },
        { provide: AgentOrchestrator, useValue: mockOrchestrator },
        {
          provide: AiService,
          useValue: { getProviderDisplayName: jest.fn().mockReturnValue('OpenAI') },
        },
        { provide: SessionService, useValue: mockSessionService },
        { provide: GitService, useValue: mockGitService },
        { provide: ReviewResolutionDecisionService, useValue: { decide: mockDecide } },
        {
          provide: ReviewPresenter,
          useValue: { displayReview: jest.fn(), formatTraceSectionNotes: jest.fn().mockReturnValue([]) },
        },
      ],
    }).compile();
    const command = module.get(IssueCommand);

    jest.spyOn(require('fs'), 'readdirSync').mockReturnValue([] as any);
    jest.spyOn(require('fs'), 'existsSync').mockReturnValue(false);
    jest.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('process.exit called');
    });

    await expect(command.run(['PROJ-42'], { from: 'fetch', to: 'plan', action: 'fix' })).rejects.toThrow();

    // save() must have been called once (at creation) before the fetch error
    expect(mockSessionService.save).toHaveBeenCalledTimes(1);
    expect(mockSessionService.save).toHaveBeenCalledWith(expect.objectContaining({ stages: {}, ticketKey: 'PROJ-42' }));

    const { withRepoLock } = jest.requireMock('../common/utils/repo-lock');
    expect(withRepoLock).toHaveBeenCalledWith('/tmp/consumer-app', expect.any(Function));
  });

  it('persists new session to disk even when no stages run successfully', async () => {
    const mockOrchestrator = {
      fetcher: { execute: jest.fn().mockRejectedValue(new Error('fetch failed')) },
    };

    const module = await Test.createTestingModule({
      providers: [
        { provide: PromptService, useValue: mockPromptService },
        IssueCommand,
        { provide: ConversationService, useValue: {} },
        {
          provide: LoggerService,
          useValue: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), success: jest.fn() },
        },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string, defaultValue?: string) => {
              if (key === 'tracker') return 'jira';
              if (key === 'ai.provider') return 'openai';
              return defaultValue;
            }),
          },
        },
        {
          provide: DryRunPreviewService,
          useValue: {
            showHeader: jest.fn(),
            showStageHeader: jest.fn(),
            showSummary: jest.fn(),
            showValidationResult: jest.fn(),
            showSkipped: jest.fn(),
            showNoSideEffects: jest.fn(),
            previewApiCall: jest.fn(),
            previewFileRead: jest.fn(),
            previewFileWrite: jest.fn(),
          },
        },
        { provide: AgentOrchestrator, useValue: mockOrchestrator },
        {
          provide: AiService,
          useValue: { getProviderDisplayName: jest.fn().mockReturnValue('OpenAI') },
        },
        { provide: SessionService, useValue: mockSessionService },
        { provide: GitService, useValue: mockGitService },
        { provide: ReviewResolutionDecisionService, useValue: { decide: mockDecide } },
        {
          provide: ReviewPresenter,
          useValue: { displayReview: jest.fn(), formatTraceSectionNotes: jest.fn().mockReturnValue([]) },
        },
      ],
    }).compile();
    const command = module.get(IssueCommand);

    jest.spyOn(require('fs'), 'readdirSync').mockReturnValue([] as any);
    jest.spyOn(require('fs'), 'existsSync').mockReturnValue(false);
    jest.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('process.exit called');
    });

    await expect(command.run(['PROJ-99'], { from: 'fetch', to: 'plan', action: 'fix' })).rejects.toThrow();

    // save() called once at creation; recordStageComplete never reached because fetch failed
    expect(mockSessionService.save).toHaveBeenCalledTimes(1);
    expect(mockSessionService.recordStageComplete).not.toHaveBeenCalled();
  });

  it('does not prompt for a provider session while a cached plan has no following AI stage', async () => {
    const ticketPath = path.join(getWfHomeDir(), 'consumer-app', 'jira', 'PROJ-20.md');
    const planPath = path.join(getWfHomeDir(), 'consumer-app', 'jira', 'PROJ-20-fix-plan.json');

    const mockOrchestrator = {
      fetcher: {
        loadFromDisk: jest.fn().mockReturnValue({
          ticketKey: 'PROJ-20',
          content: '# PROJ-20\n\nTest',
          path: ticketPath,
        }),
      },
      planner: {
        execute: jest.fn().mockResolvedValue({
          plan: {
            action: 'fix',
            summary: 'Cached plan',
            estimatedComplexity: 'low',
            steps: ['Step 1'],
            affectedFiles: ['src/test.ts'],
            affectedRepositories: [],
          },
          action: 'fix',
          path: planPath,
          fromCache: true,
          sessionId: undefined,
        }),
      },
    };

    const module = await Test.createTestingModule({
      providers: [
        { provide: PromptService, useValue: mockPromptService },
        IssueCommand,
        { provide: ConversationService, useValue: {} },
        {
          provide: LoggerService,
          useValue: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), success: jest.fn() },
        },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string, defaultValue?: string) => {
              if (key === 'tracker') return 'jira';
              if (key === 'ai.provider') return 'openai';
              return defaultValue;
            }),
          },
        },
        {
          provide: DryRunPreviewService,
          useValue: {
            showHeader: jest.fn(),
            showStageHeader: jest.fn(),
            showSummary: jest.fn(),
            showValidationResult: jest.fn(),
            showSkipped: jest.fn(),
            showNoSideEffects: jest.fn(),
            previewApiCall: jest.fn(),
            previewFileRead: jest.fn(),
            previewFileWrite: jest.fn(),
          },
        },
        { provide: AgentOrchestrator, useValue: mockOrchestrator },
        {
          provide: AiService,
          useValue: { getProviderDisplayName: jest.fn().mockReturnValue('OpenAI') },
        },
        { provide: SessionService, useValue: mockSessionService },
        { provide: GitService, useValue: mockGitService },
        { provide: ReviewResolutionDecisionService, useValue: { decide: mockDecide } },
        {
          provide: ReviewPresenter,
          useValue: { displayReview: jest.fn(), formatTraceSectionNotes: jest.fn().mockReturnValue([]) },
        },
      ],
    }).compile();
    const command = module.get(IssueCommand);

    jest.spyOn(require('fs'), 'readdirSync').mockReturnValue([] as any);
    jest.spyOn(require('fs'), 'existsSync').mockReturnValue(false);
    jest.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('process.exit called');
    });

    setInteractiveSession();

    await command.run(['PROJ-20'], { from: 'plan', to: 'plan', action: 'fix' });

    expectNoPrompt();
    expect(mockSessionService.recordProviderSessionId).not.toHaveBeenCalled();
  });

  it('does not prompt while loading a skipped plan before an unsupported stage', async () => {
    const ticketPath = path.join(getWfHomeDir(), 'consumer-app', 'jira', 'PROJ-21.md');
    const planPath = path.join(getWfHomeDir(), 'consumer-app', 'jira', 'PROJ-21-fix-plan.json');

    const mockOrchestrator = {
      fetcher: {
        loadFromDisk: jest.fn().mockReturnValue({
          ticketKey: 'PROJ-21',
          content: '# PROJ-21\n\nTest',
          path: ticketPath,
        }),
      },
      planner: {
        loadFromDisk: jest.fn().mockReturnValue({
          plan: {
            action: 'fix',
            summary: 'Skipped plan',
            estimatedComplexity: 'low',
            steps: ['Step 1'],
            affectedFiles: ['src/test.ts'],
            affectedRepositories: [],
          },
          action: 'fix',
          path: planPath,
        }),
      },
      implementer: {
        execute: jest.fn().mockResolvedValue({
          type: 'implementation', hasChanges: true, branchName: null, verificationOutcomes: [],
        }),
      },
    };

    const module = await Test.createTestingModule({
      providers: [
        { provide: PromptService, useValue: mockPromptService },
        IssueCommand,
        { provide: ConversationService, useValue: {} },
        {
          provide: LoggerService,
          useValue: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), success: jest.fn() },
        },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string, defaultValue?: string) => {
              if (key === 'tracker') return 'jira';
              if (key === 'ai.provider') return 'openai';
              return defaultValue;
            }),
          },
        },
        {
          provide: DryRunPreviewService,
          useValue: {
            showHeader: jest.fn(),
            showStageHeader: jest.fn(),
            showSummary: jest.fn(),
            showValidationResult: jest.fn(),
            showSkipped: jest.fn(),
            showNoSideEffects: jest.fn(),
            previewApiCall: jest.fn(),
            previewFileRead: jest.fn(),
            previewFileWrite: jest.fn(),
          },
        },
        { provide: AgentOrchestrator, useValue: mockOrchestrator },
        {
          provide: AiService,
          useValue: { getProviderDisplayName: jest.fn().mockReturnValue('OpenAI') },
        },
        { provide: SessionService, useValue: mockSessionService },
        { provide: GitService, useValue: mockGitService },
        { provide: ReviewResolutionDecisionService, useValue: { decide: mockDecide } },
        {
          provide: ReviewPresenter,
          useValue: { displayReview: jest.fn(), formatTraceSectionNotes: jest.fn().mockReturnValue([]) },
        },
      ],
    }).compile();
    const command = module.get(IssueCommand);

    jest.spyOn(require('fs'), 'readdirSync').mockReturnValue([] as any);
    jest.spyOn(require('fs'), 'existsSync').mockReturnValue(false);
    jest.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('process.exit called');
    });

    setInteractiveSession();

    await command.run(['PROJ-21'], { from: 'implement', to: 'implement' });

    expectNoPrompt();
    expect(mockSessionService.recordProviderSessionId).not.toHaveBeenCalledWith(
      expect.any(Object), 'plan', expect.any(String)
    );
  });

  it('preserves an existing wf session without recording a provider ID when a cached plan ends the run', async () => {
    const ticketPath = path.join(getWfHomeDir(), 'consumer-app', 'jira', 'PROJ-22.md');
    const planPath = path.join(getWfHomeDir(), 'consumer-app', 'jira', 'PROJ-22-fix-plan.json');
    const existingSession = {
      sessionId: 'existing-uuid',
      ticketKey: 'PROJ-22',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedAt: null,
      stages: {},
    };

    mockSessionService.load.mockResolvedValueOnce(existingSession);

    const mockOrchestrator = {
      fetcher: {
        loadFromDisk: jest.fn().mockReturnValue({
          ticketKey: 'PROJ-22',
          content: '# PROJ-22\n\nTest',
          path: ticketPath,
        }),
      },
      planner: {
        execute: jest.fn().mockResolvedValue({
          plan: {
            action: 'fix',
            summary: 'Cached plan',
            estimatedComplexity: 'low',
            steps: ['Step 1'],
            affectedFiles: ['src/test.ts'],
            affectedRepositories: [],
          },
          action: 'fix',
          path: planPath,
          fromCache: true,
          sessionId: undefined,
        }),
      },
    };

    const module = await Test.createTestingModule({
      providers: [
        { provide: PromptService, useValue: mockPromptService },
        IssueCommand,
        { provide: ConversationService, useValue: {} },
        {
          provide: LoggerService,
          useValue: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), success: jest.fn() },
        },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string, defaultValue?: string) => {
              if (key === 'tracker') return 'jira';
              if (key === 'ai.provider') return 'openai';
              return defaultValue;
            }),
          },
        },
        {
          provide: DryRunPreviewService,
          useValue: {
            showHeader: jest.fn(),
            showStageHeader: jest.fn(),
            showSummary: jest.fn(),
            showValidationResult: jest.fn(),
            showSkipped: jest.fn(),
            showNoSideEffects: jest.fn(),
            previewApiCall: jest.fn(),
            previewFileRead: jest.fn(),
            previewFileWrite: jest.fn(),
          },
        },
        { provide: AgentOrchestrator, useValue: mockOrchestrator },
        {
          provide: AiService,
          useValue: { getProviderDisplayName: jest.fn().mockReturnValue('OpenAI') },
        },
        { provide: SessionService, useValue: mockSessionService },
        { provide: GitService, useValue: mockGitService },
        { provide: ReviewResolutionDecisionService, useValue: { decide: mockDecide } },
        {
          provide: ReviewPresenter,
          useValue: { displayReview: jest.fn(), formatTraceSectionNotes: jest.fn().mockReturnValue([]) },
        },
      ],
    }).compile();
    const command = module.get(IssueCommand);

    jest.spyOn(require('fs'), 'readdirSync').mockReturnValue([] as any);
    jest.spyOn(require('fs'), 'existsSync').mockReturnValue(false);
    jest.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('process.exit called');
    });

    setInteractiveSession();

    await command.run([], { from: 'plan', to: 'plan', action: 'fix', sessionId: 'existing-uuid' });

    expect(mockSessionService.recordProviderSessionId).not.toHaveBeenCalled();
  });

  it('skips provider session ID prompt in non-interactive session when plan is from cache', async () => {
    const ticketPath = path.join(getWfHomeDir(), 'consumer-app', 'jira', 'PROJ-23.md');
    const planPath = path.join(getWfHomeDir(), 'consumer-app', 'jira', 'PROJ-23-fix-plan.json');

    const mockOrchestrator = {
      fetcher: {
        loadFromDisk: jest.fn().mockReturnValue({ ticketKey: 'PROJ-23', content: '# PROJ-23', path: ticketPath }),
      },
      planner: {
        execute: jest.fn().mockResolvedValue({
          plan: {
            action: 'fix',
            summary: 'Cached',
            estimatedComplexity: 'low',
            steps: [],
            affectedFiles: [],
            affectedRepositories: [],
          },
          action: 'fix',
          path: planPath,
          fromCache: true,
          sessionId: undefined,
        }),
      },
    };

    const module = await Test.createTestingModule({
      providers: [
        { provide: PromptService, useValue: mockPromptService },
        IssueCommand,
        { provide: ConversationService, useValue: {} },
        {
          provide: LoggerService,
          useValue: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), success: jest.fn() },
        },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string, defaultValue?: string) => {
              if (key === 'tracker') return 'jira';
              if (key === 'ai.provider') return 'openai';
              return defaultValue;
            }),
          },
        },
        {
          provide: DryRunPreviewService,
          useValue: {
            showHeader: jest.fn(),
            showStageHeader: jest.fn(),
            showSummary: jest.fn(),
            showValidationResult: jest.fn(),
            showSkipped: jest.fn(),
            showNoSideEffects: jest.fn(),
            previewApiCall: jest.fn(),
            previewFileRead: jest.fn(),
            previewFileWrite: jest.fn(),
          },
        },
        { provide: AgentOrchestrator, useValue: mockOrchestrator },
        {
          provide: AiService,
          useValue: { getProviderDisplayName: jest.fn().mockReturnValue('OpenAI') },
        },
        { provide: SessionService, useValue: mockSessionService },
        { provide: GitService, useValue: mockGitService },
        { provide: ReviewResolutionDecisionService, useValue: { decide: mockDecide } },
        {
          provide: ReviewPresenter,
          useValue: { displayReview: jest.fn(), formatTraceSectionNotes: jest.fn().mockReturnValue([]) },
        },
      ],
    }).compile();
    const command = module.get(IssueCommand);

    jest.spyOn(require('fs'), 'readdirSync').mockReturnValue([] as any);
    jest.spyOn(require('fs'), 'existsSync').mockReturnValue(false);
    jest.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('process.exit called');
    });

    await command.run(['PROJ-23'], { from: 'plan', to: 'plan', action: 'fix' });

    expectNoPrompt();
  });

  it('skips provider session ID prompt in non-interactive session when plan stage is skipped', async () => {
    const ticketPath = path.join(getWfHomeDir(), 'consumer-app', 'jira', 'PROJ-24.md');
    const planPath = path.join(getWfHomeDir(), 'consumer-app', 'jira', 'PROJ-24-fix-plan.json');

    const mockOrchestrator = {
      fetcher: {
        loadFromDisk: jest.fn().mockReturnValue({ ticketKey: 'PROJ-24', content: '# PROJ-24', path: ticketPath }),
      },
      planner: {
        loadFromDisk: jest.fn().mockReturnValue({
          plan: {
            action: 'fix',
            summary: 'Skipped',
            estimatedComplexity: 'low',
            steps: [],
            affectedFiles: [],
            affectedRepositories: [],
          },
          action: 'fix',
          path: planPath,
        }),
      },
      implementer: { execute: jest.fn().mockResolvedValue(undefined) },
    };

    const module = await Test.createTestingModule({
      providers: [
        { provide: PromptService, useValue: mockPromptService },
        IssueCommand,
        { provide: ConversationService, useValue: {} },
        {
          provide: LoggerService,
          useValue: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), success: jest.fn() },
        },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string, defaultValue?: string) => {
              if (key === 'tracker') return 'jira';
              if (key === 'ai.provider') return 'openai';
              return defaultValue;
            }),
          },
        },
        {
          provide: DryRunPreviewService,
          useValue: {
            showHeader: jest.fn(),
            showStageHeader: jest.fn(),
            showSummary: jest.fn(),
            showValidationResult: jest.fn(),
            showSkipped: jest.fn(),
            showNoSideEffects: jest.fn(),
            previewApiCall: jest.fn(),
            previewFileRead: jest.fn(),
            previewFileWrite: jest.fn(),
          },
        },
        { provide: AgentOrchestrator, useValue: mockOrchestrator },
        {
          provide: AiService,
          useValue: { getProviderDisplayName: jest.fn().mockReturnValue('OpenAI') },
        },
        { provide: SessionService, useValue: mockSessionService },
        { provide: GitService, useValue: mockGitService },
        { provide: ReviewResolutionDecisionService, useValue: { decide: mockDecide } },
        {
          provide: ReviewPresenter,
          useValue: { displayReview: jest.fn(), formatTraceSectionNotes: jest.fn().mockReturnValue([]) },
        },
      ],
    }).compile();
    const command = module.get(IssueCommand);

    jest.spyOn(require('fs'), 'readdirSync').mockReturnValue([] as any);
    jest.spyOn(require('fs'), 'existsSync').mockReturnValue(false);
    jest.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('process.exit called');
    });

    await command.run(['PROJ-24'], { from: 'implement', to: 'implement' });

    expectNoPrompt();
  });

  describe('review stage skip on empty implement', () => {
    const planHash = hashPlanArtifactSources(['PROJ-SKIP']);
    const planFilename = `2026-07-22-${planHash}-fix-plan.json`;
    const customDir = path.join(getWfHomeDir(), 'consumer-app');
    const planPath = path.join(customDir, planFilename);
    const manifestPath = buildPlanArtifactManifestPath(planPath);

    const planJson = JSON.stringify({
      action: 'fix',
      summary: 'Test plan',
      estimatedComplexity: 'low',
      steps: ['Step 1'],
      affectedFiles: ['src/test.ts'],
      affectedRepositories: [],
    });

    const manifestJson = JSON.stringify({
      artifactPath: planPath,
      action: 'fix',
      createdAt: new Date('2026-07-22T00:00:00.000Z').toISOString(),
      format: 'json',
      hash: planHash,
      sourceKind: 'custom',
      sourceName: 'PROJ-SKIP',
    });

    const buildTestCommand = async (mockOrchestrator: Record<string, unknown>): Promise<IssueCommand> => {
      const module = await Test.createTestingModule({
        providers: [
          { provide: PromptService, useValue: mockPromptService },
          IssueCommand,
          { provide: ConversationService, useValue: {} },
          {
            provide: LoggerService,
            useValue: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), success: jest.fn() },
          },
          {
            provide: ConfigService,
            useValue: {
              get: jest.fn((key: string, defaultValue?: string) => {
                if (key === 'tracker') return 'jira';
                if (key === 'ai.provider') return 'openai';
                return defaultValue;
              }),
            },
          },
          {
            provide: DryRunPreviewService,
            useValue: {
              showHeader: jest.fn(),
              showStageHeader: jest.fn(),
              showSummary: jest.fn(),
              showValidationResult: jest.fn(),
              showSkipped: jest.fn(),
              showNoSideEffects: jest.fn(),
              previewApiCall: jest.fn(),
              previewFileRead: jest.fn(),
              previewFileWrite: jest.fn(),
            },
          },
          { provide: AgentOrchestrator, useValue: mockOrchestrator },
          {
            provide: AiService,
            useValue: { getProviderDisplayName: jest.fn().mockReturnValue('OpenAI') },
          },
          { provide: SessionService, useValue: mockSessionService },
          { provide: GitService, useValue: mockGitService },
          { provide: ReviewResolutionDecisionService, useValue: { decide: mockDecide } },
          {
            provide: ReviewPresenter,
            useValue: { displayReview: jest.fn(), formatTraceSectionNotes: jest.fn().mockReturnValue([]) },
          },
        ],
      }).compile();
      return module.get(IssueCommand);
    };

    const stubFs = (): void => {
      jest.spyOn(require('fs'), 'readdirSync').mockReturnValue([] as any);
      jest.spyOn(require('fs'), 'existsSync').mockImplementation(
        (input: string) => String(input) === planPath || String(input) === manifestPath,
      );
      jest.spyOn(require('fs'), 'readFileSync').mockImplementation((input: any) => {
        const p = String(input);
        if (p === manifestPath) return manifestJson;
        if (p === planPath) return planJson;
        return '';
      });
    };

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('skips review and logs when implementerResult.hasChanges is false', async () => {
      const mockReviewerExecute = jest.fn();
      const mockOrchestrator = {
        fetcher: {
          loadFromDisk: jest.fn().mockReturnValue({
            ticketKey: 'PROJ-SKIP', content: '# PROJ-SKIP\n\nTest',
            path: path.join('/tmp/consumer-app', 'jira', 'PROJ-SKIP.md'),
          }),
        },
        implementer: {
          execute: jest.fn().mockResolvedValue({
            type: 'implementation', hasChanges: false, branchName: null,
            sessionId: undefined, verificationOutcomes: [],
          }),
        },
        reviewer: { execute: mockReviewerExecute, persistArtifact: jest.fn() },
      };

      const command = await buildTestCommand(mockOrchestrator);
      stubFs();
      const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

      await command.run([planFilename], { from: 'implement', to: 'review' });

      expect(mockReviewerExecute).not.toHaveBeenCalled();
      const logCalls = consoleSpy.mock.calls.map(c => String(c[0]));
      expect(logCalls.some(msg => msg.includes('Skipping review'))).toBe(true);
    });

    it('warns instead of failing when implementation made no changes and reported plan problems', async () => {
      const mockOrchestrator = {
        fetcher: {
          loadFromDisk: jest.fn().mockReturnValue({
            ticketKey: 'PROJ-SKIP', content: '# PROJ-SKIP\n\nTest',
            path: path.join('/tmp/consumer-app', 'jira', 'PROJ-SKIP.md'),
          }),
        },
        implementer: {
          execute: jest.fn().mockResolvedValue({
            type: 'implementation', hasChanges: false, branchName: null,
            sessionId: undefined, verificationOutcomes: [],
            planProblems: [{ step: 1, reason: 'git mv is blocked', instead: 'left the tree unchanged' }],
          }),
        },
        reviewer: { execute: jest.fn(), persistArtifact: jest.fn() },
      };

      const command = await buildTestCommand(mockOrchestrator);
      stubFs();
      jest.spyOn(console, 'log').mockImplementation(() => {});
      const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => {}) as any);
      const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

      await command.run([planFilename], { from: 'implement', to: 'review' });

      expect(exitSpy).not.toHaveBeenCalledWith(1);
      expect(consoleErrorSpy).not.toHaveBeenCalled();
    });

    it('warns and still starts review when implementation leaves a step unfinished', async () => {
      const mockReviewerExecute = jest.fn().mockResolvedValue(null);
      const mockAppendLog = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
      const mockImplementerExecute = jest.fn().mockResolvedValue({
        type: 'implementation', hasChanges: true, branchName: null, verificationOutcomes: [],
        stepVerification: {
          rounds: 1, done: 0, pending: 1, unverifiable: 0, suppressed: 0,
          assessments: [{ index: 0, status: 'not-done', missing: 'fix missing' }],
        },
      });
      const command = await buildTestCommand({
        fetcher: { loadFromDisk: jest.fn().mockReturnValue({
          ticketKey: 'PROJ-SKIP', content: 'Test', path: '/tmp/ticket',
        }) },
        implementer: { execute: mockImplementerExecute },
        reviewer: { execute: mockReviewerExecute, persistArtifact: jest.fn() },
      });
      stubFs();
      jest.spyOn(console, 'log').mockImplementation(() => {});
      const mockExit = jest.spyOn(process, 'exit').mockImplementation((() => {}) as any);
      const mockError = jest.spyOn(console, 'error').mockImplementation(() => {});

      await command.run([planFilename], { from: 'implement', to: 'review' });

      expect(mockImplementerExecute).toHaveBeenCalled();
      expect(mockExit).not.toHaveBeenCalledWith(1);
      expect(mockAppendLog).toHaveBeenCalledWith(
        'WARN', 'Implementation unfinished: step 1: fix missing', 'implement-completion',
      );
      expect(mockError).not.toHaveBeenCalled();
      expect(mockReviewerExecute).toHaveBeenCalled();
    });

    it('runs review normally when implementerResult.hasChanges is true', async () => {
      const mockReviewerExecute = jest.fn().mockResolvedValue(null);
      const mockOrchestrator = {
        fetcher: {
          loadFromDisk: jest.fn().mockReturnValue({
            ticketKey: 'PROJ-SKIP', content: '# PROJ-SKIP\n\nTest',
            path: path.join('/tmp/consumer-app', 'jira', 'PROJ-SKIP.md'),
          }),
        },
        planner: {
          loadFromDisk: jest.fn().mockReturnValue({
            action: 'fix',
            path: planPath,
            plan: JSON.parse(planJson),
          }),
        },
        implementer: {
          execute: jest.fn().mockResolvedValue({
            type: 'implementation', hasChanges: true, branchName: null,
            sessionId: undefined, verificationOutcomes: [],
          }),
        },
        reviewer: { execute: mockReviewerExecute, persistArtifact: jest.fn() },
      };

      const command = await buildTestCommand(mockOrchestrator);
      stubFs();
      jest.spyOn(console, 'log').mockImplementation(() => {});

      await command.run([planFilename], { from: 'implement', to: 'review' });

      expect(mockReviewerExecute).toHaveBeenCalled();
    });

    it('runs review normally when implementerResult is undefined (standalone review)', async () => {
      const mockReviewerExecute = jest.fn().mockResolvedValue(null);
      const mockOrchestrator = {
        fetcher: {
          loadFromDisk: jest.fn().mockReturnValue({
            ticketKey: 'PROJ-SKIP', content: '# PROJ-SKIP\n\nTest',
            path: path.join('/tmp/consumer-app', 'jira', 'PROJ-SKIP.md'),
          }),
        },
        planner: {
          loadFromDisk: jest.fn().mockReturnValue({
            action: 'fix',
            path: planPath,
            plan: JSON.parse(planJson),
          }),
        },
        reviewer: { execute: mockReviewerExecute, persistArtifact: jest.fn() },
      };

      const command = await buildTestCommand(mockOrchestrator);
      stubFs();
      jest.spyOn(console, 'log').mockImplementation(() => {});

      await command.run([planFilename], { from: 'review', to: 'review' });

      expect(mockReviewerExecute).toHaveBeenCalled();
    });

    it('records review provider session ID when review artifact carries one', async () => {
      const mockReviewerExecute = jest.fn().mockResolvedValue({
        review: { summary: 'ok', issues: [], suggestions: [], approved: true },
        path: '/tmp/review.md',
        approved: true,
        sessionId: 'review-sess-abc',
      });
      const mockOrchestrator = {
        fetcher: {
          loadFromDisk: jest.fn().mockReturnValue({
            ticketKey: 'PROJ-SKIP', content: '# PROJ-SKIP\n\nTest',
            path: path.join('/tmp/consumer-app', 'jira', 'PROJ-SKIP.md'),
          }),
        },
        implementer: {
          execute: jest.fn().mockResolvedValue({
            type: 'implementation', hasChanges: true, branchName: null,
            sessionId: undefined, verificationOutcomes: [],
          }),
        },
        reviewer: { execute: mockReviewerExecute, persistArtifact: jest.fn() },
      };

      const command = await buildTestCommand(mockOrchestrator);
      stubFs();
      jest.spyOn(console, 'log').mockImplementation(() => {});

      await command.run([planFilename], { from: 'implement', to: 'review' });

      expect(mockSessionService.recordProviderSessionId).toHaveBeenCalledWith(
        expect.any(Object), 'review', 'review-sess-abc',
      );
    });

    it('continues multi-repo review after one repo fails and keeps the last successful artifact', async () => {
      const mockReviewerExecute = jest.fn()
        .mockRejectedValueOnce(new Error('repo 1 failed'))
        .mockResolvedValueOnce({
          review: { summary: 'ok', issues: [], suggestions: [], approved: true },
          path: '/tmp/review-2.md',
          approved: true,
          sessionId: 'review-sess-2',
        });
      const mockPersistArtifact = jest.fn();
      const mockOrchestrator = {
        fetcher: {
          loadFromDisk: jest.fn().mockReturnValue({
            ticketKey: 'PROJ-SKIP', content: '# PROJ-SKIP\n\nTest',
            path: path.join('/tmp/consumer-app', 'jira', 'PROJ-SKIP.md'),
          }),
        },
        implementer: {
          execute: jest.fn().mockResolvedValue({
            type: 'implementation', hasChanges: true, branchName: null,
            sessionId: undefined, verificationOutcomes: [],
          }),
        },
        reviewer: { execute: mockReviewerExecute, persistArtifact: mockPersistArtifact },
      };

      const command = await buildTestCommand(mockOrchestrator);
      const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
      const result = await (command as any).runReviewLoop(
        { ticketKey: 'PROJ-SKIP', content: '# PROJ-SKIP\n\nTest', path: '/tmp/consumer-app/jira/PROJ-SKIP.md' },
        { plan: { estimatedComplexity: 'high' } },
        ['repo-1', 'repo-2'],
        {},
        { resumeProviderSessionId: 'review-sess-1', forkSession: true },
        { ticketKey: 'PROJ-SKIP', primaryRepo: undefined, trackerName: 'jira', isCustomSource: false }
      );

      expect(result.reviewArtifact).toEqual(expect.objectContaining({ path: '/tmp/review-2.md', sessionId: 'review-sess-2' }));
      expect(mockReviewerExecute).toHaveBeenCalledTimes(2);
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Review stage failed for repo-1'));
      expect(mockPersistArtifact).toHaveBeenCalledWith(expect.objectContaining({ path: '/tmp/review-2.md' }), 'PROJ-SKIP');
    });

    it('forwards --sonar flag to reviewer.execute', async () => {
      const mockReviewerExecute = jest.fn().mockResolvedValue(null);
      const mockOrchestrator = {
        fetcher: {
          loadFromDisk: jest.fn().mockReturnValue({
            ticketKey: 'PROJ-123', content: '# PROJ-123\n\nTest',
            path: '/tmp/consumer-app/jira/PROJ-123.md',
          }),
        },
        reviewer: { execute: mockReviewerExecute, persistArtifact: jest.fn() },
      };

      const command = await buildTestCommand(mockOrchestrator);
      jest.spyOn(console, 'log').mockImplementation(() => {});

      await (command as any).runReviewForRepo(undefined, {
        trackerName: 'jira',
        ticketKey: 'PROJ-123',
        isCustomSource: false,
        isMultiRepo: false,
        options: { sonar: true },
        planArtifact: undefined,
        repos: [undefined],
        sessionContext: {},
        ticketArtifact: { ticketKey: 'PROJ-123', content: '# PROJ-123', path: '/tmp/consumer-app/jira/PROJ-123.md' },
      });

      expect(mockReviewerExecute).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ sonar: true })
      );
    });
  });

  describe('resolveCustomPlanToken action mismatch', () => {
    afterEach(() => {
      jest.restoreAllMocks();
      Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
      Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true });
    });

    const buildPlanFile = (tempDir: string, planAction: string) => {
      const planPath = path.join(tempDir, `2026-04-16-abc123-${planAction}-plan.json`);
      const plan = {
        action: planAction,
        summary: 'Test plan',
        estimatedComplexity: 'low',
        steps: ['Step 1'],
        affectedFiles: [],
        affectedRepositories: [],
      };
      fs.writeFileSync(planPath, JSON.stringify(plan, null, 2));
      return { planPath, plan };
    };

    it('returns artifact with plan action when user picks it on custom token mismatch', async () => {
      const command = await buildCommand();
      const tempDir = createManagedTempDir('custom-token');
      const { planPath } = buildPlanFile(tempDir, 'investigate');
      setInteractiveSession();
      mockPromptService.select.mockResolvedValue('investigate');

      const result = await (command as any).resolveCustomPlanToken(
        { kind: 'custom', action: 'fix', artifactPath: planPath },
        undefined
      );

      expect(result).not.toBeNull();
      expect(result.action).toBe('investigate');
      expect(result.planArtifact.action).toBe('investigate');
      expect(result.planArtifact.plan.action).toBe('investigate');
      expect(mockPromptService.select).toHaveBeenCalledTimes(1);
      expect(mockPromptService.select.mock.calls[0][0]).toMatchObject({
        message: 'Which action should be used?', default: 'investigate',
      });
      expect(mockPromptService.select.mock.calls[0][0].choices.map(choice => choice.value)).toEqual(['investigate', 'fix']);
    });

    it('returns artifact with requested action when user picks it on custom token mismatch', async () => {
      const command = await buildCommand();
      const tempDir = createManagedTempDir('custom-token');
      const { planPath } = buildPlanFile(tempDir, 'investigate');
      setInteractiveSession();
      mockPromptService.select.mockResolvedValue('fix');

      const result = await (command as any).resolveCustomPlanToken(
        { kind: 'custom', action: 'fix', artifactPath: planPath },
        undefined
      );

      expect(result).not.toBeNull();
      expect(result.action).toBe('fix');
      expect(result.planArtifact.action).toBe('fix');
      expect(mockPromptService.select).toHaveBeenCalledTimes(1);
      expect(mockPromptService.select.mock.calls[0][0]).toMatchObject({
        message: 'Which action should be used?', default: 'investigate',
      });
      expect(mockPromptService.select.mock.calls[0][0].choices.map(choice => choice.value)).toEqual(['investigate', 'fix']);
    });

    it('throws ValidationError non-interactively when custom token action mismatches', async () => {
      const command = await buildCommand();
      const tempDir = createManagedTempDir('custom-token');
      const { planPath } = buildPlanFile(tempDir, 'investigate');

      await expect(
        (command as any).resolveCustomPlanToken(
          { kind: 'custom', action: 'fix', artifactPath: planPath },
          undefined
        )
      ).rejects.toThrow(/mismatch/i);

      await expect(
        (command as any).resolveCustomPlanToken(
          { kind: 'custom', action: 'fix', artifactPath: planPath },
          undefined
        )
      ).rejects.toThrow(/--action/);
    });

    it('skips validation when custom token action matches plan action', async () => {
      const command = await buildCommand();
      const tempDir = createManagedTempDir('custom-token');
      const { planPath } = buildPlanFile(tempDir, 'fix');

      const result = await (command as any).resolveCustomPlanToken(
        { kind: 'custom', action: 'fix', artifactPath: planPath },
        undefined
      );

      expect(result).not.toBeNull();
      expect(result.planArtifact.action).toBe('fix');
      expectNoPrompt();
    });
  });

  describe('--auto-pilot', () => {
    const planArtifact = { plan: { summary: 'p' }, fromCache: false, path: '/x/plan.json' };
    const ticketArtifact = { ticketKey: 'PROJ-1', content: 'c', path: '/wf-home/shop/jira/PROJ-1.json' };
    const mockResumableSession = {
      stage: 'plan', provider: 'anthropic', backend: 'cli',
      providerSessionId: 'plan-session', recordedAt: '2026-09-28T10:00:00.000Z',
    };

    afterEach(() => {
      (getLoadedWfConfig as jest.Mock).mockReturnValue({ tracker: 'jira' });
    });

    const sessionAnswerLog = (prompt: string, answer: string, configured: string): string[] => [
      'INFO',
      [`autopilot.answer prompt=${prompt}`, `answer=${answer} configured=${configured}`].join(' '),
      'autopilot',
    ];

    const stubResumableStage = (command: IssueCommand, stage: 'implement' | 'review'): void => {
      (command as any).configService.get = jest.fn((key: string, defaultValue?: string) => {
        if (key === `stages.${stage}.provider`) return 'anthropic';
        if (key === `stages.${stage}.backend`) return 'cli';
        return defaultValue;
      });
      mockSessionService.validateForStage.mockReturnValue({
        canResume: true,
        providerSessionCandidate: mockResumableSession,
        resumableProviderSessionId: 'plan-session',
        priorSummary: null,
        warnings: [],
      });
      (selectProviderSession as jest.Mock).mockResolvedValue({ kind: 'new' });
    };

    it('skips plan chat without prompting in an interactive session', async () => {
      const command = await buildCommand();
      setInteractiveSession();
      const startChat = jest.spyOn(command as any, 'startInteractiveChat').mockResolvedValue(undefined);
      const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);

      await (command as any).offerPlanChat(
        ticketArtifact, planArtifact, { repos: [undefined], trackerName: 'jira', options: { autoPilot: true } }
      );

      expectNoPrompt();
      expect(startChat).not.toHaveBeenCalled();
      expect(appendSpy.mock.calls).toContainEqual(['INFO', 'autopilot.answer prompt=planChat answer=exit', 'autopilot']);
    });

    it.each([
      { context: 'the plan is cached', interactive: true, options: { autoPilot: true }, fromCache: true },
      { context: 'the run is silent', interactive: true, options: { autoPilot: true, silent: true }, fromCache: false },
      { context: 'the session is not a TTY', interactive: false, options: { autoPilot: true }, fromCache: false },
    ])('does not log a plan chat answer when the prompt would not show ($context)', async (
      { interactive, options, fromCache }
    ) => {
      const command = await buildCommand();
      if (interactive) setInteractiveSession();
      const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);

      await (command as any).offerPlanChat(
        ticketArtifact, { ...planArtifact, fromCache }, { repos: [undefined], trackerName: 'jira', options }
      );

      expectNoPrompt();
      expect(appendSpy.mock.calls.some(
        (call: unknown[]) => typeof call[1] === 'string' && call[1].startsWith('autopilot.answer')
      )).toBe(false);
    });

    it('still offers plan chat in an interactive session without the flag', async () => {
      const command = await buildCommand();
      setInteractiveSession();
      mockPromptService.select.mockResolvedValue('exit');
      const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);

      await (command as any).offerPlanChat(
        ticketArtifact, planArtifact, { repos: [undefined], trackerName: 'jira', options: {} }
      );

      expect(mockPromptService.select).toHaveBeenCalledTimes(1);
      expect(mockPromptService.select.mock.calls[0][0].message).toBe('What would you like to do with the plan?');
      expect(appendSpy.mock.calls.some((call: unknown[]) => typeof call[1] === 'string' && call[1].startsWith('autopilot.answer'))).toBe(false);
    });

    it.each(['implement', 'review'] as const)('forces a new %s session when the flag is set', async stage => {
      const command = await buildCommand();
      stubResumableStage(command, stage);
      const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
      const prepareSession = stage === 'implement' ? 'prepareImplementSession' : 'prepareReviewSession';

      await (command as any)[prepareSession](createMockSessionState(), { autoPilot: true });

      expect(selectProviderSession).toHaveBeenCalledTimes(1);
      expect((selectProviderSession as jest.Mock).mock.calls[0][0].forcedChoice).toBe('new');
      expect(appendSpy.mock.calls).toContainEqual(sessionAnswerLog(`${stage}Session`, 'new', 'new'));
    });

    it('logs the actual new session when autopilot asks for latest but none is selected', async () => {
      const command = await buildCommand();
      stubResumableStage(command, 'implement');
      (getLoadedWfConfig as jest.Mock).mockReturnValue({ tracker: 'jira', autopilot: { implementSession: 'latest' } });
      const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);

      await (command as any).prepareImplementSession(createMockSessionState(), { autoPilot: true });

      expect(selectProviderSession).toHaveBeenCalledTimes(1);
      expect((selectProviderSession as jest.Mock).mock.calls[0][0].forcedChoice).toBe('latest');
      expect(appendSpy.mock.calls).toContainEqual(sessionAnswerLog('implementSession', 'new', 'latest'));
    });

    describe('review session answer', () => {
      const stubReviewSelection = async (
        selection: { kind: 'latest'; providerSessionId: string; stage: string }
      ): Promise<IssueCommand> => {
        const command = await buildCommand();
        stubResumableStage(command, 'review');
        (selectProviderSession as jest.Mock).mockResolvedValue(selection);
        (getLoadedWfConfig as jest.Mock).mockReturnValue({ tracker: 'jira', autopilot: { reviewSession: 'latest' } });
        return command;
      };

      it('logs a new review session when latest only matches a prior stage', async () => {
        const command = await stubReviewSelection({ kind: 'latest', providerSessionId: 'plan-session', stage: 'plan' });
        const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);

        const result = await (command as any).prepareReviewSession(createMockSessionState(), { autoPilot: true });

        expect(selectProviderSession).toHaveBeenCalledTimes(1);
        expect((selectProviderSession as jest.Mock).mock.calls[0][0].forcedChoice).toBe('latest');
        expect(result.sessionContext.resumeProviderSessionId).toBeUndefined();
        expect(appendSpy.mock.calls).toContainEqual(sessionAnswerLog('reviewSession', 'new', 'latest'));
        expect(appendSpy.mock.calls).not.toContainEqual(sessionAnswerLog('reviewSession', 'latest', 'latest'));
      });

      it('logs a resumed review session when latest matches the review stage', async () => {
        const command = await stubReviewSelection({
          kind: 'latest', providerSessionId: 'review-session', stage: 'review',
        });
        const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);

        const result = await (command as any).prepareReviewSession(createMockSessionState(), { autoPilot: true });

        expect(selectProviderSession).toHaveBeenCalledTimes(1);
        expect((selectProviderSession as jest.Mock).mock.calls[0][0].forcedChoice).toBe('latest');
        expect(result.sessionContext.resumeProviderSessionId).toBe('review-session');
        expect(appendSpy.mock.calls).toContainEqual(sessionAnswerLog('reviewSession', 'latest', 'latest'));
      });
    });

    it('does not log a session answer without session state', async () => {
      const command = await buildCommand();
      const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);

      await (command as any).prepareImplementSession(undefined, { autoPilot: true });

      expect(selectProviderSession).not.toHaveBeenCalled();
      expect(appendSpy.mock.calls.some(
        (call: unknown[]) => typeof call[1] === 'string' && call[1].startsWith('autopilot.answer')
      )).toBe(false);
    });

    it('logs a new session when the backend cannot resume', async () => {
      const command = await buildCommand();
      stubResumableStage(command, 'implement');
      (command as any).configService.get = jest.fn((key: string, defaultValue?: string) => {
        if (key === 'stages.implement.provider') return 'openai';
        if (key === 'stages.implement.backend') return 'standard';
        return defaultValue;
      });
      (getLoadedWfConfig as jest.Mock).mockReturnValue({ tracker: 'jira', autopilot: { implementSession: 'latest' } });
      const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);

      await (command as any).prepareImplementSession(createMockSessionState(), { autoPilot: true });

      expect((selectProviderSession as jest.Mock).mock.calls[0][0].candidate).toBeNull();
      expect(appendSpy.mock.calls).toContainEqual(sessionAnswerLog('implementSession', 'new', 'latest'));
    });

    it('leaves the session choice to the prompt without the flag', async () => {
      const command = await buildCommand();
      stubResumableStage(command, 'implement');

      await (command as any).prepareStageSession({
        sessionState: createMockSessionState(), stage: 'implement', options: {},
      });

      expect(selectProviderSession).toHaveBeenCalledTimes(1);
      expect((selectProviderSession as jest.Mock).mock.calls[0][0].forcedChoice).toBeUndefined();
    });

    it('forwards autopilot defaults to the implementer when the flag is set', async () => {
      const command = await buildCommand();

      const opts = (command as any).buildImplementerOptions(
        'repo', ['repo'], { tracker: 'jira', autoPilot: true }, false, {}
      );

      expect(opts.autopilot).toEqual({ enabled: true, config: autopilotConfigSchema.parse({}) });
    });

    it('forwards a disabled autopilot to the implementer without the flag', async () => {
      const command = await buildCommand();

      const opts = (command as any).buildImplementerOptions('repo', ['repo'], { tracker: 'jira' }, false, {});

      expect(opts.autopilot).toEqual({ enabled: false });
    });
  });

  describe('buildImplementerOptions figma forwarding', () => {
    it('includes figma from IssueOptions in the returned options', async () => {
      const command = await buildCommand();
      const opts = (command as any).buildImplementerOptions(
        'repo', ['repo'], { tracker: 'jira', figma: true }, false, {}
      );
      expect(opts).toHaveProperty('figma', true);
    });
  });

  describe('parseConcurrency', () => {
    it('returns the parsed number for a positive integer', async () => {
      const command = await buildCommand();

      expect((command as any).parseConcurrency('2')).toBe(2);
    });

    it('throws a ValidationError for zero', async () => {
      const command = await buildCommand();

      expect(() => (command as any).parseConcurrency('0')).toThrow(ValidationError);
    });
  });

  describe('buildImplementerOptions concurrency', () => {
    it('maps concurrency from the issue options', async () => {
      const command = await buildCommand();

      const opts = (command as any).buildImplementerOptions(
        'repo', ['repo'], { tracker: 'jira', concurrency: 3 }, false, {},
      );

      expect(opts).toHaveProperty('concurrency', 3);
    });
  });

  describe('buildImplementerOptions designConformanceRequested', () => {
    const build = async (issueOptions: Record<string, unknown>) => {
      const command = await buildCommand();
      return (command as any).buildImplementerOptions('repo', ['repo'], { tracker: 'jira', ...issueOptions }, false, {});
    };

    it.each([
      ['a bare --ui-design-screenshots flag', true],
      ['explicit screenshot files', ['hero.png', 'card.webp']],
    ])('requests the design conformance check for %s', async (_name, uiDesignScreenshots) => {
      const opts = await build({ uiDesignScreenshots });

      expect(opts).toHaveProperty('designConformanceRequested', true);
    });

    it.each([
      ['the flag is absent', undefined],
      ['the flag is explicitly false', false],
    ])('does not add the property when %s', async (_name, uiDesignScreenshots) => {
      const opts = await build({ uiDesignScreenshots });

      expect(opts).not.toHaveProperty('designConformanceRequested');
    });

    it('keeps figma forwarding independent of the screenshot request', async () => {
      const opts = await build({ figma: true });

      expect(opts).toHaveProperty('figma', true);
      expect(opts).not.toHaveProperty('designConformanceRequested');
    });
  });

  describe('buildPlanPromptSuffix risks', () => {
    it('renders object risks with severity prefixes', async () => {
      const command = await buildCommand();
      const suffix: string = (command as any).buildPlanPromptSuffix({
        action: 'fix',
        summary: 'Test',
        steps: ['Step 1'],
        estimatedComplexity: 'high',
        risks: [{ description: 'Shared module change', severity: 'high' }],
      });

      expect(suffix).toContain('Risks:\n  - [high, 1] Shared module change');
    });
  });

  describe('assertBranchNamePatternFlag', () => {
    it('throws a clear error when --branch-name-pattern is an invalid regex', async () => {
      const command = await buildCommand();
      expect(() => (command as any).assertBranchNamePatternFlag('[')).toThrow(
        '--branch-name-pattern is not a valid regular expression: ['
      );
    });

    it('accepts a valid pattern and an absent flag', async () => {
      const command = await buildCommand();
      expect(() => (command as any).assertBranchNamePatternFlag('^team\\/[a-z-]+$')).not.toThrow();
      expect(() => (command as any).assertBranchNamePatternFlag(undefined)).not.toThrow();
    });
  });

  describe('assertMutualExclusions uiDesignScreenshots', () => {
    it('throws when --figma and --ui-design-screenshots both provided', async () => {
      const command = await buildCommand();
      expect(() =>
        (command as any).assertMutualExclusions(undefined, {
          ticketKey: 'PROJ-1', figma: true, uiDesignScreenshots: ['design.png'],
        })
      ).toThrow('mutually exclusive');
    });

    it('does not throw when only --ui-design-screenshots provided', async () => {
      const command = await buildCommand();
      expect(() =>
        (command as any).assertMutualExclusions(undefined, {
          ticketKey: 'PROJ-1', uiDesignScreenshots: ['design.png'],
        })
      ).not.toThrow();
    });
  });

  describe('buildImplementerOptions isNewRepo', () => {
    it('sets isNewRepo when repo is in plan newRepositories', async () => {
      const command = await buildCommand();
      const planArtifact: PlanArtifact = {
        action: 'fix',
        path: '/tmp/.wf/consumer-app/jira/plan.json',
        plan: {
          action: 'fix',
          summary: 'Test',
          steps: [],
          estimatedComplexity: 'low',
          affectedFiles: [],
          affectedRepositories: ['new-lib'],
          newRepositories: ['new-lib'],
        },
      };

      const opts = (command as any).buildImplementerOptions(
        'new-lib', ['new-lib'], { tracker: 'jira' }, false, {}, planArtifact
      );

      expect(opts.isNewRepo).toBe(true);
    });

    it('does not set isNewRepo for repos absent from newRepositories', async () => {
      const command = await buildCommand();
      const planArtifact: PlanArtifact = {
        action: 'fix',
        path: '/tmp/.wf/consumer-app/jira/plan.json',
        plan: {
          action: 'fix',
          summary: 'Test',
          steps: [],
          estimatedComplexity: 'low',
          affectedFiles: [],
          affectedRepositories: ['existing-repo'],
          newRepositories: ['other-repo'],
        },
      };

      const opts = (command as any).buildImplementerOptions(
        'existing-repo', ['existing-repo'], { tracker: 'jira' }, false, {}, planArtifact
      );

      expect(opts.isNewRepo).toBe(false);
    });
  });

  describe('expandReposFromPlan', () => {
    const buildExpandPlanArtifact = (
      affectedRepositories: string[], newRepositories?: string[]
    ): PlanArtifact => ({
      action: 'fix',
      path: '/tmp/.wf/consumer-app/jira/plan.md',
      plan: {
        action: 'fix',
        summary: 'Extract contracts',
        steps: [],
        estimatedComplexity: 'high',
        affectedFiles: [],
        affectedRepositories,
        newRepositories,
      },
    });

    it('scaffolds repos declared in newRepositories and prepends them', async () => {
      const { isRepoResolvable, scaffoldNewRepo } = jest.requireMock('../agents/utils');
      isRepoResolvable.mockImplementation((repo: string) => repo !== 'new-contracts');

      const command = await buildCommand();
      const expanded = await (command as any).expandReposFromPlan(
        [undefined],
        buildExpandPlanArtifact(['consumer-app', 'new-contracts'], ['new-contracts']),
        '/tmp/consumer-app', false
      );

      expect(scaffoldNewRepo).toHaveBeenCalledWith('new-contracts', '/tmp/consumer-app');
      expect(expanded).toEqual(['new-contracts', undefined]);
    });

    it('throws when unresolvable repos are not declared in newRepositories', async () => {
      const { isRepoResolvable } = jest.requireMock('../agents/utils');
      isRepoResolvable.mockImplementation((repo: string) => repo !== 'typo-repo');

      const command = await buildCommand();

      await expect((command as any).expandReposFromPlan(
        [undefined],
        buildExpandPlanArtifact(['consumer-app', 'typo-repo']),
        '/tmp/consumer-app', false
      )).rejects.toThrow('Plan references repositories not found locally: typo-repo');
    });

    it('returns repos unchanged when all plan repos are resolvable', async () => {
      const { isRepoResolvable, scaffoldNewRepo } = jest.requireMock('../agents/utils');
      isRepoResolvable.mockReturnValue(true);

      const command = await buildCommand();
      const expanded = await (command as any).expandReposFromPlan(
        [undefined],
        buildExpandPlanArtifact(['consumer-app', 'existing-repo']),
        '/tmp/consumer-app', false
      );

      expect(scaffoldNewRepo).not.toHaveBeenCalled();
      expect(expanded).toEqual([undefined]);
    });

    it('skips scaffolding for newRepositories that already exist locally', async () => {
      const { isRepoResolvable, scaffoldNewRepo } = jest.requireMock('../agents/utils');
      isRepoResolvable.mockReturnValue(true);

      const command = await buildCommand();
      const expanded = await (command as any).expandReposFromPlan(
        [undefined],
        buildExpandPlanArtifact(['consumer-app', 'already-exists'], ['already-exists']),
        '/tmp/consumer-app', false
      );

      expect(scaffoldNewRepo).not.toHaveBeenCalled();
      expect(expanded).toEqual([undefined]);
    });

    describe('interactive mode', () => {
      const originalStdinIsTTY = process.stdin.isTTY;
      const originalStdoutIsTTY = process.stdout.isTTY;

      afterEach(() => {
        Object.defineProperty(process.stdin, 'isTTY', { value: originalStdinIsTTY, configurable: true });
        Object.defineProperty(process.stdout, 'isTTY', { value: originalStdoutIsTTY, configurable: true });
        jest.restoreAllMocks();
      });

      it('prompts user to manually create directory and config', async () => {
        const { isRepoResolvable, scaffoldNewRepo } = jest.requireMock('../agents/utils');
        isRepoResolvable.mockImplementation((repo: string) => repo !== 'new-contracts');
        mockPromptService.confirm.mockResolvedValue(true);

        Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
        Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });

        const existsSync = jest.spyOn(require('node:fs'), 'existsSync');
        existsSync.mockImplementation((path: string) => {
          if (path === '/tmp/new-contracts') return true;
          if (path.startsWith('/tmp/new-contracts/wf.config')) return true;
          return false;
        });

        const command = await buildCommand();
        const expanded = await (command as any).expandReposFromPlan(
          [undefined],
          buildExpandPlanArtifact(['consumer-app', 'new-contracts'], ['new-contracts']),
          '/tmp/consumer-app', false
        );

        expect(scaffoldNewRepo).not.toHaveBeenCalled();
        expect(expanded).toEqual(['new-contracts', undefined]);
        expect(mockPromptService.confirm).toHaveBeenCalledTimes(1);
        expect(mockPromptService.confirm.mock.calls[0][0]).toEqual({
          message: 'Have you created the directories and config files listed above?', default: false,
        });
      });

      it('throws ValidationError when user confirms but directory is missing', async () => {
        const { isRepoResolvable } = jest.requireMock('../agents/utils');
        isRepoResolvable.mockImplementation((repo: string) => repo !== 'new-contracts');
        mockPromptService.confirm.mockResolvedValue(true);

        Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
        Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });

        const existsSync = jest.spyOn(require('node:fs'), 'existsSync');
        existsSync.mockReturnValue(false);

        const command = await buildCommand();

        await expect((command as any).expandReposFromPlan(
          [undefined],
          buildExpandPlanArtifact(['consumer-app', 'new-contracts'], ['new-contracts']),
          '/tmp/consumer-app', false
        )).rejects.toThrow(expect.objectContaining({ message: expect.stringContaining('directory not found') }));
        expect(mockPromptService.confirm).toHaveBeenCalledTimes(1);
        expect(mockPromptService.confirm.mock.calls[0][0]).toEqual({
          message: 'Have you created the directories and config files listed above?', default: false,
        });
      });

      it('throws ValidationError when user confirms but wf.config.* is missing', async () => {
        const { isRepoResolvable } = jest.requireMock('../agents/utils');
        isRepoResolvable.mockImplementation((repo: string) => repo !== 'new-contracts');
        mockPromptService.confirm.mockResolvedValue(true);

        Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
        Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });

        const existsSync = jest.spyOn(require('node:fs'), 'existsSync');
        existsSync.mockImplementation((path: string) => {
          if (path === '/tmp/new-contracts') return true;
          if (path.startsWith('/tmp/new-contracts/wf.config')) return false;
          return false;
        });

        const command = await buildCommand();

        await expect((command as any).expandReposFromPlan(
          [undefined],
          buildExpandPlanArtifact(['consumer-app', 'new-contracts'], ['new-contracts']),
          '/tmp/consumer-app', false
        )).rejects.toThrow(expect.objectContaining({ message: expect.stringContaining('wf.config.* not found') }));
        expect(mockPromptService.confirm).toHaveBeenCalledTimes(1);
        expect(mockPromptService.confirm.mock.calls[0][0]).toEqual({
          message: 'Have you created the directories and config files listed above?', default: false,
        });
      });

      it('returns original repos when user declines confirmation', async () => {
        const { isRepoResolvable, scaffoldNewRepo } = jest.requireMock('../agents/utils');
        isRepoResolvable.mockImplementation((repo: string) => repo !== 'new-contracts');
        mockPromptService.confirm.mockResolvedValue(false);

        Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
        Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });

        const command = await buildCommand();
        const expanded = await (command as any).expandReposFromPlan(
          [undefined],
          buildExpandPlanArtifact(['consumer-app', 'new-contracts'], ['new-contracts']),
          '/tmp/consumer-app', false
        );

        expect(scaffoldNewRepo).not.toHaveBeenCalled();
        expect(expanded).toEqual([undefined]);
        expect(mockPromptService.confirm).toHaveBeenCalledTimes(1);
        expect(mockPromptService.confirm.mock.calls[0][0]).toEqual({
          message: 'Have you created the directories and config files listed above?', default: false,
        });
      });
    });
  });

  describe('runImplementLoop hasChanges accumulation', () => {
    const mockTicketArtifact: any = {
      ticketKey: 'PROJ-ACC',
      content: '# PROJ-ACC\n\nTest',
      path: '/tmp/.wf/consumer-app/jira/PROJ-ACC.md',
    };

    const mockPlanArtifact: any = {
      action: 'fix',
      path: '/tmp/.wf/consumer-app/jira/PROJ-ACC-plan.json',
      plan: {
        action: 'fix',
        summary: 'Test',
        steps: [],
        estimatedComplexity: 'low',
        affectedFiles: [],
        affectedRepositories: ['repoA', 'repoB'],
      },
    };

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('returns hasChanges true when first repo has changes but last does not', async () => {
      const command = await buildCommand();
      const executeMock = jest.fn()
        .mockResolvedValueOnce({ type: 'implementation', hasChanges: true, branchName: null, sessionId: undefined, verificationOutcomes: [] })
        .mockResolvedValueOnce({ type: 'implementation', hasChanges: false, branchName: null, sessionId: undefined, verificationOutcomes: [] });
      (command as any).agents = { implementer: { execute: executeMock } };

      const result = await (command as any).runImplementLoop(
        mockTicketArtifact, mockPlanArtifact, ['repoA', 'repoB'], { silent: true }, {}, 'repoA'
      );

      expect(result.implementerResult.hasChanges).toBe(true);
    });

    it('returns hasChanges false when no repo has changes', async () => {
      const command = await buildCommand();
      const executeMock = jest.fn()
        .mockResolvedValue({ type: 'implementation', hasChanges: false, branchName: null, sessionId: undefined, verificationOutcomes: [] });
      (command as any).agents = { implementer: { execute: executeMock } };

      const result = await (command as any).runImplementLoop(
        mockTicketArtifact, mockPlanArtifact, ['repoA', 'repoB'], { silent: true }, {}, 'repoA'
      );

      expect(result.implementerResult.hasChanges).toBe(false);
    });

    it('returns hasChanges true when last repo has changes and first does not', async () => {
      const command = await buildCommand();
      const executeMock = jest.fn()
        .mockResolvedValueOnce({ type: 'implementation', hasChanges: false, branchName: null, sessionId: undefined, verificationOutcomes: [] })
        .mockResolvedValueOnce({ type: 'implementation', hasChanges: true, branchName: null, sessionId: undefined, verificationOutcomes: [] });
      (command as any).agents = { implementer: { execute: executeMock } };

      const result = await (command as any).runImplementLoop(
        mockTicketArtifact, mockPlanArtifact, ['repoA', 'repoB'], { silent: true }, {}, 'repoA'
      );

      expect(result.implementerResult.hasChanges).toBe(true);
    });
  });

  describe('runWorkflowStages repo propagation', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('passes expandedRepos from implement stage to review stage', async () => {
      const command = await buildCommand();
      jest.spyOn(command as any, 'executeImplementStage').mockResolvedValue({
        implementerResult: { type: 'implementation', hasChanges: true, branchName: null, sessionId: undefined, verificationOutcomes: [] },
        sessionState: { id: 'mock-session' } as any,
        earlyReturn: false,
        expandedRepos: ['repoA', 'newRepo'],
      });
      const reviewSpy = jest.spyOn(command as any, 'executeReviewStage').mockResolvedValue({ sessionState: undefined });
      jest.spyOn(command as any, 'executeCommitStage').mockResolvedValue(undefined);

      const ctx: any = {
        stagesToRun: ['implement', 'review', 'commit'],
        options: { silent: true },
        repos: ['repoA'],
        ticketKey: 'PROJ-PROP',
      };
      const planArtifact: any = {
        action: 'fix',
        plan: { action: 'fix', summary: '', steps: [], estimatedComplexity: 'low', affectedFiles: [], affectedRepositories: [] },
      };

      await (command as any).runWorkflowStages(ctx, { ticketArtifact: {} as any, planArtifact }, undefined);

      expect(reviewSpy).toHaveBeenCalledWith(
        expect.anything(), expect.anything(), ['repoA', 'newRepo'], expect.anything(), expect.anything(), expect.anything(),
        expect.objectContaining({ primaryRepo: 'repoA' })
      );
    });

    it('passes expandedRepos from implement stage to commit stage', async () => {
      const command = await buildCommand();
      jest.spyOn(command as any, 'executeImplementStage').mockResolvedValue({
        implementerResult: { type: 'implementation', hasChanges: true, branchName: null, sessionId: undefined, verificationOutcomes: [] },
        sessionState: undefined,
        earlyReturn: false,
        expandedRepos: ['repoA', 'newRepo'],
      });
      jest.spyOn(command as any, 'executeReviewStage').mockResolvedValue({ sessionState: undefined });
      const commitSpy = jest.spyOn(command as any, 'executeCommitStage').mockResolvedValue(undefined);

      const ctx: any = {
        stagesToRun: ['implement', 'review', 'commit'],
        options: { silent: true },
        repos: ['repoA'],
        ticketKey: 'PROJ-PROP',
        trackerName: 'jira',
      };
      const planArtifact: any = {
        action: 'fix',
        plan: { action: 'fix', summary: '', steps: [], estimatedComplexity: 'low', affectedFiles: [], affectedRepositories: [] },
      };

      await (command as any).runWorkflowStages(ctx, { ticketArtifact: {} as any, planArtifact }, undefined);

      expect(commitSpy).toHaveBeenCalledWith(
        expect.anything(), expect.anything(), ['repoA', 'newRepo'], expect.anything(), expect.anything(), expect.any(Boolean),
        ctx.repos
      );
    });
  });

  describe('runWorkflowStages package manager guard', () => {
    const mockEnsure = ensurePackageManagerAvailable as jest.Mock;
    const planArtifact: any = {
      action: 'fix',
      plan: { action: 'fix', summary: '', steps: [], estimatedComplexity: 'low', affectedFiles: [], affectedRepositories: [] },
    };

    const runStages = async (stagesToRun: string[], repos: string[], silent?: boolean): Promise<void> => {
      const command = await buildCommand();
      jest.spyOn(command as any, 'findReposDirtyBeforeImplement').mockResolvedValue([]);
      jest.spyOn(command as any, 'executeImplementStage').mockResolvedValue({
        implementerResult: { type: 'implementation', hasChanges: false, branchName: null, sessionId: undefined, verificationOutcomes: [] },
        sessionState: undefined,
        earlyReturn: false,
        expandedRepos: repos,
      });
      jest.spyOn(command as any, 'executeReviewStage').mockResolvedValue({ sessionState: undefined });
      jest.spyOn(command as any, 'executeCommitStage').mockResolvedValue(undefined);
      const ctx: any = { stagesToRun, options: { silent }, repos, ticketKey: 'PROJ-PM', trackerName: 'jira' };

      await (command as any).runWorkflowStages(ctx, { ticketArtifact: {} as any, planArtifact }, undefined);
    };

    beforeEach(() => {
      mockEnsure.mockClear();
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('does not run when neither implement nor review is selected', async () => {
      await runStages(['commit'], ['repoA']);

      expect(mockEnsure.mock.calls).toHaveLength(0);
    });

    it('runs once when two repos share a directory', async () => {
      await runStages(['implement'], ['repoA', 'repoA']);

      expect(mockEnsure.mock.calls).toHaveLength(1);
      expect(mockEnsure.mock.calls[0][0].repoDir).toBe('/tmp/consumer-app/repoA');
    });

    it('runs once per distinct directory', async () => {
      await runStages(['review'], ['repoA', 'repoB']);

      expect(mockEnsure.mock.calls.map(call => call[0].repoDir)).toEqual([
        '/tmp/consumer-app/repoA', '/tmp/consumer-app/repoB',
      ]);
    });

    it('forwards silent when -s is set', async () => {
      await runStages(['implement'], ['repoA'], true);

      expect(mockEnsure.mock.calls).toHaveLength(1);
      expect(mockEnsure.mock.calls[0][0].silent).toBe(true);
    });
  });

  describe('enforceCommitPolicyAfterLastStage', () => {
    const dirtyStatus = { files: ['a.ts'], staged: ['a.ts'] };
    const cleanStatus = { files: [], staged: [] };

    const createMockPlanArtifact = (complexity: string, action = 'fix'): any => ({
      action,
      plan: { action, summary: '', steps: [], estimatedComplexity: complexity, affectedFiles: [], affectedRepositories: [] },
    });

    const runStages = async (
      stagesToRun: string[],
      planArtifact: any,
      options: {
        repos?: string[]; silent?: boolean; toStage?: string; hasChanges?: boolean;
        dirtyBefore?: (repoDir: string) => boolean; dirtyAfter?: (repoDir: string) => boolean;
      } = {}
    ) => {
      const command = await buildCommand();
      let implemented = false;
      const isDirty = (repoDir: string): boolean =>
        implemented ? (options.dirtyAfter ?? (() => true))(repoDir) : (options.dirtyBefore ?? (() => false))(repoDir);
      mockGitService.getStatus.mockImplementation(async (repoDir: string) =>
        isDirty(repoDir) ? dirtyStatus : cleanStatus
      );
      const implementSpy = jest.spyOn(command as any, 'executeImplementStage').mockImplementation(async () => {
        implemented = true;
        return {
          implementerResult: {
            type: 'implementation', hasChanges: options.hasChanges ?? true, branchName: null,
            sessionId: undefined, verificationOutcomes: [],
          },
          sessionState: undefined,
          earlyReturn: false,
          expandedRepos: options.repos ?? ['repoA'],
        };
      });
      const reviewSpy = jest.spyOn(command as any, 'executeReviewStage').mockResolvedValue({ sessionState: undefined });
      const commitSpy = jest.spyOn(command as any, 'executeCommitStage').mockResolvedValue(undefined);
      const ctx: any = {
        stagesToRun,
        options: { silent: options.silent ?? true },
        repos: options.repos ?? ['repoA'],
        ticketKey: 'PROJ-POLICY',
        trackerName: 'jira',
        toStage: options.toStage ?? stagesToRun.at(-1),
      };
      await (command as any).runWorkflowStages(ctx, { ticketArtifact: {} as any, planArtifact }, undefined);
      return { commitSpy, implementSpy, reviewSpy };
    };

    const expectImplementAndReviewRan = (
      { implementSpy, reviewSpy }: Awaited<ReturnType<typeof runStages>>,
      planArtifact: any,
      repos: string[] = ['repoA']
    ) => {
      expect(implementSpy).toHaveBeenCalledTimes(1);
      expect(implementSpy.mock.calls[0][1]).toBe(planArtifact);
      expect(implementSpy.mock.calls[0][2]).toEqual(repos);
      expect(reviewSpy).toHaveBeenCalledTimes(1);
      expect(reviewSpy.mock.calls[0][2]).toEqual(repos);
    };

    beforeEach(() => {
      mockGitService.getStatus.mockReset();
    });

    afterEach(() => {
      mockGitService.getStatus.mockResolvedValue(cleanStatus);
      jest.restoreAllMocks();
    });

    it.each(['low', 'medium'])('commits leftover changes when --to review runs a %s plan', async complexity => {
      const planArtifact = createMockPlanArtifact(complexity);
      const spies = await runStages(['implement', 'review'], planArtifact);
      const { commitSpy } = spies;

      expectImplementAndReviewRan(spies, planArtifact);
      expect(commitSpy).toHaveBeenCalledTimes(1);
      expect(commitSpy.mock.calls[0][0]).toBe('PROJ-POLICY');
      expect(commitSpy.mock.calls[0][2]).toEqual(['repoA']);
    });

    it.each(['high', 'unknown'])('does not commit a %s plan', async complexity => {
      const planArtifact = createMockPlanArtifact(complexity);
      const spies = await runStages(['implement', 'review'], planArtifact);

      expectImplementAndReviewRan(spies, planArtifact);
      expect(spies.commitSpy).not.toHaveBeenCalled();
    });

    it('commits exactly once when the commit stage is in range', async () => {
      const planArtifact = createMockPlanArtifact('medium');
      const spies = await runStages(['implement', 'review', 'commit'], planArtifact);
      const { commitSpy } = spies;

      expectImplementAndReviewRan(spies, planArtifact);
      expect(commitSpy).toHaveBeenCalledTimes(1);
      expect(commitSpy.mock.calls[0][0]).toBe('PROJ-POLICY');
      expect(commitSpy.mock.calls[0][2]).toEqual(['repoA']);
    });

    it('does not commit for an investigate plan', async () => {
      const planArtifact = createMockPlanArtifact('medium', 'investigate');
      const spies = await runStages(['implement', 'review'], planArtifact);

      expect(spies.implementSpy).toHaveBeenCalledTimes(1);
      expect(spies.implementSpy.mock.calls[0][1]).toBe(planArtifact);
      expect(spies.reviewSpy).not.toHaveBeenCalled();
      expect(spies.commitSpy).not.toHaveBeenCalled();
    });

    it('does not commit when the working tree is clean', async () => {
      const planArtifact = createMockPlanArtifact('medium');
      const spies = await runStages(['implement', 'review'], planArtifact, { dirtyAfter: () => false });

      expectImplementAndReviewRan(spies, planArtifact);
      expect(mockGitService.getStatus).toHaveBeenCalledTimes(2);
      expect(spies.commitSpy).not.toHaveBeenCalled();
    });

    it('does not commit a pre-existing dirty tree when implement made no changes', async () => {
      const spies = await runStages(['implement', 'review'], createMockPlanArtifact('medium'), { hasChanges: false });

      expect(spies.implementSpy).toHaveBeenCalledTimes(1);
      expect(spies.reviewSpy).not.toHaveBeenCalled();
      expect(mockGitService.getStatus).toHaveBeenCalledTimes(1);
      expect(spies.commitSpy).not.toHaveBeenCalled();
    });

    it('does not commit a repo that already had uncommitted changes before implement started', async () => {
      const planArtifact = createMockPlanArtifact('medium');
      const spies = await runStages(['implement', 'review'], planArtifact, { dirtyBefore: () => true });

      expectImplementAndReviewRan(spies, planArtifact);
      expect(spies.commitSpy).not.toHaveBeenCalled();
    });

    it('commits only the repos that were clean before implement started', async () => {
      const planArtifact = createMockPlanArtifact('medium');
      const spies = await runStages(['implement', 'review'], planArtifact, {
        repos: ['repoA', 'repoB'], dirtyBefore: repoDir => repoDir.endsWith('repoA'),
      });

      expectImplementAndReviewRan(spies, planArtifact, ['repoA', 'repoB']);
      expect(spies.commitSpy).toHaveBeenCalledTimes(1);
      expect(spies.commitSpy.mock.calls[0][2]).toEqual(['repoB']);
    });

    it('explains why it did not commit a repo that was already dirty, unless silent', async () => {
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);

      await runStages(['implement', 'review'], createMockPlanArtifact('medium'), { dirtyBefore: () => true, silent: true });
      const silentLines = logSpy.mock.calls.map(call => String(call[0])).filter(line => line.includes('already had uncommitted'));
      logSpy.mockClear();
      await runStages(['implement', 'review'], createMockPlanArtifact('medium'), { dirtyBefore: () => true, silent: false });
      const loudLines = logSpy.mock.calls.map(call => String(call[0])).filter(line => line.includes('already had uncommitted'));

      expect(silentLines).toHaveLength(0);
      expect(loudLines).toHaveLength(1);
    });

    it('does not commit when implement did not run in this invocation', async () => {
      const spies = await runStages(['review'], createMockPlanArtifact('medium'));

      expect(spies.implementSpy).not.toHaveBeenCalled();
      expect(spies.reviewSpy).toHaveBeenCalledTimes(1);
      expect(spies.commitSpy).not.toHaveBeenCalled();
    });

    it('commits only the repos with uncommitted changes', async () => {
      const planArtifact = createMockPlanArtifact('medium');
      const spies = await runStages(['implement', 'review'], planArtifact, {
        repos: ['repoA', 'repoB'], dirtyAfter: repoDir => repoDir.endsWith('repoB'),
      });
      const { commitSpy } = spies;

      expectImplementAndReviewRan(spies, planArtifact, ['repoA', 'repoB']);
      expect(commitSpy).toHaveBeenCalledTimes(1);
      expect(commitSpy.mock.calls[0][2]).toEqual(['repoB']);
    });

    it('stays quiet in silent mode but logs the reason otherwise', async () => {
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);

      const planArtifact = createMockPlanArtifact('medium');
      const silentSpies = await runStages(['implement', 'review'], planArtifact, { silent: true });
      const silentCommitSpy = silentSpies.commitSpy;
      const silentLines = logSpy.mock.calls.map(call => String(call[0])).filter(line => line.includes('Commit policy allowed'));
      logSpy.mockClear();
      await runStages(['implement', 'review'], planArtifact, { silent: false });
      const loudLines = logSpy.mock.calls.map(call => String(call[0])).filter(line => line.includes('Commit policy allowed'));

      expectImplementAndReviewRan(silentSpies, planArtifact);
      expect(silentCommitSpy).toHaveBeenCalledTimes(1);
      expect(silentCommitSpy.mock.calls[0][2]).toEqual(['repoA']);
      expect(silentLines).toHaveLength(0);
      expect(loudLines).toHaveLength(1);
      expect(loudLines[0].trim()).toBe(
        'Commit policy allowed and stage range ends at review: committing remaining changes'
      );
    });
  });

  describe('commit identity for custom plans', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    const runCommitForRepo = async (
      ticketKey: string,
      isCustomSource: boolean,
      configuredFormat?: string
    ) => {
      const command = await buildCommand();
      const executeSpy = jest.fn().mockResolvedValue(undefined);
      (command as any).agents = { committer: { execute: executeSpy } };
      (command as any).configService.get.mockImplementation((key: string, defaultValue?: string) =>
        key === 'git.commitFormat' ? configuredFormat : defaultValue
      );
      await (command as any).commitForRepo(
        '/tmp/consumer-app/repo-a', ticketKey, undefined, { silent: true }, 'jira',
        { isMultiRepo: false, isCustomSource }
      );
      return executeSpy;
    };

    it('commits under the ticket key embedded in a custom plan name without forcing a format', async () => {
      const executeSpy = await runCommitForRepo('2026-11-12-proj-4220-checkout-country', true, 'freeform');

      expect(executeSpy).toHaveBeenCalledTimes(1);
      expect(executeSpy.mock.calls[0][0].ticketKey).toBe('PROJ-4220');
      expect(executeSpy.mock.calls[0][0].commitFormat).toBeUndefined();
    });

    it.each(['conventional', 'freeform', 'auto'])(
      'never prefixes the plan name and uses the configured %s format when the plan name embeds no key',
      async configuredFormat => {
        const executeSpy = await runCommitForRepo('2026-11-12-checkout-country', true, configuredFormat);

        expect(executeSpy).toHaveBeenCalledTimes(1);
        expect(executeSpy.mock.calls[0][0].ticketKey).toBeUndefined();
        expect(executeSpy.mock.calls[0][0].commitFormat).toBe(configuredFormat);
      }
    );

    it('falls back to the conventional format when no git.commitFormat is available', async () => {
      const executeSpy = await runCommitForRepo('2026-11-12-checkout-country', true);

      expect(executeSpy.mock.calls[0][0].ticketKey).toBeUndefined();
      expect(executeSpy.mock.calls[0][0].commitFormat).toBe('conventional');
    });

    it('leaves a tracker ticket key and the format untouched', async () => {
      const executeSpy = await runCommitForRepo('PROJ-4220', false, 'freeform');

      expect(executeSpy.mock.calls[0][0].ticketKey).toBe('PROJ-4220');
      expect(executeSpy.mock.calls[0][0].commitFormat).toBeUndefined();
    });
  });

  describe('shouldForkReviewSession', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('returns true when estimatedComplexity is high and a session exists', () => {
      expect(shouldForkReviewSession('high', undefined, 'session-123')).toBe(true);
    });

    it('returns true when passCount exceeds FORK_PASS_THRESHOLD and a session exists', () => {
      expect(shouldForkReviewSession('medium', FORK_PASS_THRESHOLD + 1, 'session-123')).toBe(true);
    });

    it('returns false when passCount equals FORK_PASS_THRESHOLD (not strictly greater)', () => {
      expect(shouldForkReviewSession('medium', FORK_PASS_THRESHOLD, 'session-123')).toBe(false);
    });

    it('returns false when passCount is below FORK_PASS_THRESHOLD', () => {
      expect(shouldForkReviewSession('medium', 3, 'session-123')).toBe(false);
    });

    it('returns false when complexity is low and passCount is undefined', () => {
      expect(shouldForkReviewSession('low', undefined, 'session-123')).toBe(false);
    });

    it('returns false when resumeSessionId is undefined regardless of complexity', () => {
      expect(shouldForkReviewSession('high', undefined, undefined)).toBe(false);
    });

    it('returns true at the passCount boundary one above threshold', () => {
      expect(shouldForkReviewSession('medium', 6, 'session-123')).toBe(true);
    });
  });

  describe('resolveReviewResumeId', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it.each([
      [{ kind: 'latest', stage: 'implement', providerSessionId: 's' }, 's', undefined],
      [{ kind: 'latest', stage: 'plan', providerSessionId: 's' }, 's', undefined],
      [{ kind: 'latest', stage: 'review', providerSessionId: 's' }, 's', 's'],
      [{ kind: 'provided', providerSessionId: 's' }, 's', 's'],
      [{ kind: 'new' }, 's', undefined],
      [undefined, 's', undefined],
      [{ kind: 'provided', providerSessionId: 's' }, undefined, undefined],
    ] as [ProviderSessionSelection | undefined, string | undefined, string | undefined][])(
      'maps selection %j with resume id %j to %j',
      (selection, resumeId, expected) => {
        expect(resolveReviewResumeId(selection, resumeId)).toBe(expected);
      }
    );
  });

  describe('scopeSessionContextToRepo', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('returns context unchanged when resumeProviderSessionId is absent', async () => {
      const command = await buildCommand();
      const ctx = { priorStageSummary: 'summary' };
      const result = (command as any).scopeSessionContextToRepo(ctx, 'repoA', 'repoA');
      expect(result).toBe(ctx);
    });

    it('returns context with resumeProviderSessionId when repo matches primaryRepo', async () => {
      const command = await buildCommand();
      const ctx = { resumeProviderSessionId: 'sid-123', priorStageSummary: 'summary' };
      const result = (command as any).scopeSessionContextToRepo(ctx, 'repoA', 'repoA');
      expect(result.resumeProviderSessionId).toBe('sid-123');
      expect(result.priorStageSummary).toBe('summary');
    });

    it('clears resumeProviderSessionId while preserving other fields when repo differs from primaryRepo', async () => {
      const command = await buildCommand();
      const ctx = { resumeProviderSessionId: 'sid-123', priorStageSummary: 'summary' };
      const result = (command as any).scopeSessionContextToRepo(ctx, 'repoB', 'repoA');
      expect(result.resumeProviderSessionId).toBeUndefined();
      expect(result.priorStageSummary).toBe('summary');
      expect(result).not.toBe(ctx);
    });

    it('clears loadedSkills when repo differs from primaryRepo', async () => {
      const command = await buildCommand();
      const ctx = { resumeProviderSessionId: 'sid-123', loadedSkills: ['writing-plans'] };
      const result = (command as any).scopeSessionContextToRepo(ctx, 'repoB', 'repoA');
      expect(result.loadedSkills).toEqual([]);
    });

    it('keeps loadedSkills when repo matches primaryRepo', async () => {
      const command = await buildCommand();
      const ctx = { resumeProviderSessionId: 'sid-123', loadedSkills: ['writing-plans'] };
      const result = (command as any).scopeSessionContextToRepo(ctx, 'repoA', 'repoA');
      expect(result.loadedSkills).toEqual(['writing-plans']);
    });

    it('logs the dropped session id when the repo differs from primaryRepo', async () => {
      const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
      const command = await buildCommand();
      (command as any).scopeSessionContextToRepo({ resumeProviderSessionId: 'sid-123' }, 'repoB', 'repoA');
      expect(appendSpy).toHaveBeenCalledWith(
        'INFO', 'issue.session.scope-skip repo=repoB dropped-session=sid-123', 'session'
      );
    });

    it('does not log a scope-skip when the repo is primary', async () => {
      const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
      const command = await buildCommand();
      (command as any).scopeSessionContextToRepo({ resumeProviderSessionId: 'sid-123' }, 'repoA', 'repoA');
      expect(appendSpy).not.toHaveBeenCalled();
    });

    it('treats repo and primaryRepo both undefined as equal', async () => {
      const command = await buildCommand();
      const ctx = { resumeProviderSessionId: 'sid-123' };
      const result = (command as any).scopeSessionContextToRepo(ctx, undefined, undefined);
      expect(result.resumeProviderSessionId).toBe('sid-123');
    });
  });

  describe('runImplementLoop multi-repo session scoping', () => {
    const mockTicketArtifact: any = {
      ticketKey: 'PROJ-SCOPE',
      content: '# PROJ-SCOPE',
      path: '/tmp/.wf/consumer-app/jira/PROJ-SCOPE.md',
    };

    const mockPlanArtifact: any = {
      action: 'fix',
      path: '/tmp/.wf/consumer-app/jira/PROJ-SCOPE-plan.json',
      plan: {
        action: 'fix',
        summary: 'Test',
        steps: [],
        estimatedComplexity: 'low',
        affectedFiles: [],
        affectedRepositories: ['repoA', 'repoB'],
      },
    };

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('passes resumeProviderSessionId only to the primary repo implementer call', async () => {
      const command = await buildCommand();
      const executeMock = jest.fn().mockResolvedValue({
        type: 'implementation', hasChanges: true, branchName: null,
        sessionId: 'primary-sid', verificationOutcomes: [],
      });
      (command as any).agents = { implementer: { execute: executeMock } };
      const sessionCtx = { resumeProviderSessionId: 'plan-sid', priorStageSummary: 'summary' };

      await (command as any).runImplementLoop(
        mockTicketArtifact, mockPlanArtifact, ['repoA', 'repoB'], { silent: true }, sessionCtx, 'repoA'
      );

      expect(executeMock.mock.calls[0][2].resumeProviderSessionId).toBe('plan-sid');
      expect(executeMock.mock.calls[1][2].resumeProviderSessionId).toBeUndefined();
      expect(executeMock.mock.calls[1][2].priorStageSummary).toBe('summary');
    });

    it('returns primaryRepoSessionId from primary repo result', async () => {
      const command = await buildCommand();
      const executeMock = jest.fn()
        .mockResolvedValueOnce({
          type: 'implementation', hasChanges: true, branchName: null,
          sessionId: 'primary-sid', verificationOutcomes: [],
        })
        .mockResolvedValueOnce({
          type: 'implementation', hasChanges: false, branchName: null,
          sessionId: 'secondary-sid', verificationOutcomes: [],
        });
      (command as any).agents = { implementer: { execute: executeMock } };

      const result = await (command as any).runImplementLoop(
        mockTicketArtifact, mockPlanArtifact, ['repoA', 'repoB'], { silent: true }, {}, 'repoA'
      );

      expect(result.primaryRepoSessionId).toBe('primary-sid');
    });

    it('carries primaryRepoSessionId through early-return path', async () => {
      const command = await buildCommand();
      const executeMock = jest.fn()
        .mockResolvedValueOnce({
          type: 'implementation', hasChanges: true, branchName: null,
          sessionId: 'primary-sid', verificationOutcomes: [],
        })
        .mockResolvedValueOnce({ type: 'investigation', artifact: {} });
      (command as any).agents = { implementer: { execute: executeMock } };

      const result = await (command as any).runImplementLoop(
        mockTicketArtifact, mockPlanArtifact, ['repoA', 'repoB'], { silent: true }, {}, 'repoA'
      );

      expect(result.earlyReturn).toBe(true);
      expect(result.primaryRepoSessionId).toBe('primary-sid');
    });

    it('records providerSessionId exactly once even when a second repo follows the primary', async () => {
      const command = await buildCommand();
      const executeMock = jest.fn()
        .mockResolvedValueOnce({
          type: 'implementation', hasChanges: true, branchName: null,
          sessionId: 'primary-sid', verificationOutcomes: [],
        })
        .mockResolvedValueOnce({
          type: 'implementation', hasChanges: false, branchName: null,
          sessionId: 'secondary-sid', verificationOutcomes: [],
        });
      (command as any).agents = { implementer: { execute: executeMock } };
      const mockSession: any = { ticketKey: 'PROJ-SCOPE', stages: {} };

      await (command as any).runImplementLoop(
        mockTicketArtifact, mockPlanArtifact, ['repoA', 'repoB'], { silent: true }, {}, 'repoA', mockSession
      );

      expect(mockSessionService.recordProviderSessionId).toHaveBeenCalledTimes(1);
      expect(mockSessionService.recordProviderSessionId).toHaveBeenCalledWith(mockSession, 'implement', 'primary-sid');
    });

    it('passes the resumed session loadedSkills to the implementer options', async () => {
      const command = await buildCommand();
      const executeMock = jest.fn().mockResolvedValueOnce({
        type: 'implementation', hasChanges: false, branchName: null, sessionId: 'primary-sid', verificationOutcomes: [],
      });
      (command as any).agents = { implementer: { execute: executeMock } };
      const mockSession: any = { ticketKey: 'PROJ-SCOPE', stages: {} };

      await (command as any).runImplementLoop(
        mockTicketArtifact, mockPlanArtifact, ['repoA'], { silent: true },
        { resumeProviderSessionId: 'plan-sid', loadedSkills: ['test-driven-development'] }, 'repoA', mockSession
      );

      expect(executeMock).toHaveBeenCalledTimes(1);
      expect(executeMock.mock.calls[0][2]).toEqual(expect.objectContaining({
        resumeProviderSessionId: 'plan-sid', loadedSkills: ['test-driven-development'],
      }));
    });

    it('records inherited and resolved skills for the primary repo session', async () => {
      const command = await buildCommand();
      const executeMock = jest.fn().mockResolvedValueOnce({
        type: 'implementation', hasChanges: true, branchName: null, sessionId: 'primary-sid',
        verificationOutcomes: [], resolvedSkills: ['coding-style'],
      });
      (command as any).agents = { implementer: { execute: executeMock } };
      const mockSession: any = { ticketKey: 'PROJ-SCOPE', stages: {} };

      await (command as any).runImplementLoop(
        mockTicketArtifact, mockPlanArtifact, ['repoA'], { silent: true },
        { resumeProviderSessionId: 'plan-sid', loadedSkills: ['test-driven-development'] }, 'repoA', mockSession
      );

      expect(mockSessionService.recordLoadedSkills).toHaveBeenCalledTimes(1);
      expect(mockSessionService.recordLoadedSkills).toHaveBeenCalledWith(
        mockSession, 'implement', ['test-driven-development', 'coding-style']
      );
    });
  });

  describe('finalizeImplementSession primaryRepoSessionId', () => {
    const mockPlanArtifact: any = {
      action: 'fix',
      path: '/tmp/.wf/consumer-app/jira/PROJ-FIN-plan.json',
      plan: { action: 'fix', summary: '', steps: [], estimatedComplexity: 'low', affectedFiles: [], affectedRepositories: [] },
    };

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('persists primaryRepoSessionId when provided instead of result.sessionId', async () => {
      const command = await buildCommand();
      jest.spyOn(command as any, 'recordSessionSourceBranch').mockResolvedValue({});
      const sessionState: any = { stages: { implement: {} } };
      const lastRepoResult: any = {
        type: 'implementation', hasChanges: true, branchName: null,
        sessionId: 'last-repo-sid', verificationOutcomes: [],
      };

      await (command as any).finalizeImplementSession(sessionState, lastRepoResult, mockPlanArtifact, 'primary-sid');

      expect(mockSessionService.recordProviderSessionId).toHaveBeenCalledWith(sessionState, 'implement', 'primary-sid');
    });

    it('falls back to result.sessionId when primaryRepoSessionId is undefined', async () => {
      const command = await buildCommand();
      jest.spyOn(command as any, 'recordSessionSourceBranch').mockResolvedValue({});
      const sessionState: any = { stages: { implement: {} } };
      const result: any = {
        type: 'implementation', hasChanges: true, branchName: null,
        sessionId: 'fallback-sid', verificationOutcomes: [],
      };

      await (command as any).finalizeImplementSession(sessionState, result, mockPlanArtifact, undefined);

      expect(mockSessionService.recordProviderSessionId).toHaveBeenCalledWith(sessionState, 'implement', 'fallback-sid');
    });

    it('persists primaryRepoSessionId even when merged result is undefined', async () => {
      const command = await buildCommand();
      const sessionState: any = { stages: { implement: {} } };

      await (command as any).finalizeImplementSession(sessionState, undefined, mockPlanArtifact, 'primary-sid');

      expect(mockSessionService.recordProviderSessionId).toHaveBeenCalledWith(sessionState, 'implement', 'primary-sid');
    });
  });

  describe('session stage records', () => {
    const mockTicketArtifact: any = {
      ticketKey: 'PROJ-REC',
      content: '# PROJ-REC',
      path: '/tmp/.wf/consumer-app/jira/PROJ-REC.md',
    };

    const mockPlanArtifact: any = {
      action: 'fix',
      path: '/tmp/.wf/consumer-app/jira/PROJ-REC-plan.json',
      plan: {
        action: 'fix', summary: 'Test', steps: [], estimatedComplexity: 'low',
        affectedFiles: [], affectedRepositories: ['repoA', 'repoB'],
      },
    };

    const createMockStageFixture = (overrides?: Record<string, unknown>) => ({
      config: { provider: 'anthropic', backend: 'cli' },
      model: 'm',
      modelsUsed: [],
      providerSessionId: null,
      summary: null,
      startedAt: new Date().toISOString(),
      completedAt: null,
      records: [],
      ...overrides,
    });

    const createMockRecord = (overrides?: Record<string, unknown>) => ({
      kind: 'plan-problem', repo: null, stepIndex: 1, text: 'a note', at: new Date().toISOString(), ...overrides,
    });

    const updateStageFixture = (session: any, stage: string, patch: Record<string, unknown>) => ({
      ...session,
      stages: { ...session.stages, [stage]: { ...session.stages[stage], ...patch } },
    });

    beforeEach(() => {
      mockSessionService.appendStageRecords.mockImplementation(
        async (session: any, stage: string, _repoKey: string, records: any[]) => {
          await Promise.resolve();
          return updateStageFixture(session, stage, {
            records: [...(session.stages[stage]?.records ?? []), ...records],
          });
        }
      );
      mockSessionService.recordProviderSessionId.mockImplementation(
        async (session: any, stage: string, providerSessionId: string) =>
          updateStageFixture(session, stage, { providerSessionId })
      );
      mockSessionService.recordStageComplete.mockImplementation(
        async (session: any, stage: string) => updateStageFixture(session, stage, { completedAt: 'done' })
      );
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('passes onRecords to the implementer only when a session exists', async () => {
      const command = await buildCommand();
      const executeMock = jest.fn().mockResolvedValue({
        type: 'implementation', hasChanges: true, branchName: null, sessionId: undefined, verificationOutcomes: [],
      });
      (command as any).agents = { implementer: { execute: executeMock } };
      const session = createMockSessionState({ stages: { implement: createMockStageFixture() } });

      await (command as any).runImplementLoop(
        mockTicketArtifact, mockPlanArtifact, ['repoA'], { silent: true }, {}, 'repoA', session
      );
      await (command as any).runImplementLoop(
        mockTicketArtifact, mockPlanArtifact, ['repoA'], { silent: true }, {}, 'repoA'
      );

      expect(executeMock).toHaveBeenCalledTimes(2);
      expect(typeof executeMock.mock.calls[0][2].onRecords).toBe('function');
      expect(executeMock.mock.calls[1][2].onRecords).toBeUndefined();
    });

    it('stamps the repo key from toRepoKeys onto the appended records', async () => {
      const command = await buildCommand();
      const executeMock = jest.fn().mockImplementation(async (_t: unknown, _p: unknown, options: any) => {
        options.onRecords([createMockRecord()]);
        return { type: 'implementation', hasChanges: true, branchName: null, sessionId: undefined, verificationOutcomes: [] };
      });
      (command as any).agents = { implementer: { execute: executeMock } };
      const session = createMockSessionState({ stages: { implement: createMockStageFixture() } });

      await (command as any).runImplementLoop(
        mockTicketArtifact, mockPlanArtifact, ['repoA', 'repoB'], { silent: true }, {}, 'repoA', session
      );

      const [, stage, repoKey, records] = mockSessionService.appendStageRecords.mock.calls[0];
      expect(stage).toBe('implement');
      expect(repoKey).toBe(toRepoKeys(['repoA', 'repoB'])[0]);
      expect(records).toEqual([expect.objectContaining({ repo: repoKey, text: 'a note' })]);
    });

    it('keeps both records when two callbacks fire in the same tick', async () => {
      const command = await buildCommand();
      const executeMock = jest.fn().mockImplementation(async (_t: unknown, _p: unknown, options: any) => {
        options.onRecords([createMockRecord({ text: 'first' })]);
        options.onRecords([createMockRecord({ text: 'second' })]);
        return { type: 'implementation', hasChanges: true, branchName: null, sessionId: undefined, verificationOutcomes: [] };
      });
      (command as any).agents = { implementer: { execute: executeMock } };
      const session = createMockSessionState({ stages: { implement: createMockStageFixture() } });

      const result = await (command as any).runImplementLoop(
        mockTicketArtifact, mockPlanArtifact, ['repoA'], { silent: true }, {}, 'repoA', session
      );

      expect(result.sessionState.stages.implement.records.map((r: any) => r.text)).toEqual(['first', 'second']);
    });

    it('keeps earlier records when the provider session id is recorded afterwards', async () => {
      const command = await buildCommand();
      const executeMock = jest.fn().mockImplementation(async (_t: unknown, _p: unknown, options: any) => {
        options.onRecords([createMockRecord({ text: 'kept' })]);
        return { type: 'implementation', hasChanges: true, branchName: null, sessionId: 'sid', verificationOutcomes: [] };
      });
      (command as any).agents = { implementer: { execute: executeMock } };
      const session = createMockSessionState({ stages: { implement: createMockStageFixture() } });

      const result = await (command as any).runImplementLoop(
        mockTicketArtifact, mockPlanArtifact, ['repoA'], { silent: true }, {}, 'repoA', session
      );

      expect(result.sessionState.stages.implement.providerSessionId).toBe('sid');
      expect(result.sessionState.stages.implement.records.map((r: any) => r.text)).toEqual(['kept']);
    });

    it('keeps earlier records when the stage is finalized', async () => {
      const command = await buildCommand();
      jest.spyOn(command as any, 'recordSessionSourceBranch').mockImplementation(async (s: unknown) => s);
      mockSessionService.recordStageModels.mockImplementation(
        async (session: any, stage: string, modelsUsed: string[]) => updateStageFixture(session, stage, { modelsUsed })
      );
      const session = createMockSessionState({
        stages: { implement: createMockStageFixture({ records: [createMockRecord({ text: 'kept' })] }) },
      });
      const result: any = {
        type: 'implementation', hasChanges: true, branchName: null, sessionId: 'sid',
        verificationOutcomes: [], modelsUsed: ['model-x'],
      };

      const finalized = await (command as any).finalizeImplementSession(session, result, mockPlanArtifact, undefined);

      expect(finalized.stages.implement.completedAt).toBe('done');
      expect(finalized.stages.implement.modelsUsed).toEqual(['model-x']);
      expect(finalized.stages.implement.records.map((r: any) => r.text)).toEqual(['kept']);
    });

    it('waits for queued record writes before rethrowing an implement failure', async () => {
      const command = await buildCommand();
      let writeFinished = false;
      mockSessionService.appendStageRecords.mockImplementation(async (session: any) => {
        await new Promise(resolve => setTimeout(resolve, 10));
        writeFinished = true;
        return session;
      });
      const executeMock = jest.fn().mockImplementation(async (_t: unknown, _p: unknown, options: any) => {
        options.onRecords([createMockRecord()]);
        throw new Error('implement failed');
      });
      (command as any).agents = { implementer: { execute: executeMock } };
      const session = createMockSessionState({ stages: { implement: createMockStageFixture() } });

      await expect((command as any).runImplementLoop(
        mockTicketArtifact, mockPlanArtifact, ['repoA'], { silent: true }, {}, 'repoA', session
      )).rejects.toThrow();

      expect(writeFinished).toBe(true);
    });

    it('does not leak the first repo records into the second repo prior context', async () => {
      const command = await buildCommand();
      const executeMock = jest.fn().mockResolvedValue({
        type: 'implementation', hasChanges: false, branchName: null, sessionId: undefined, verificationOutcomes: [],
      });
      (command as any).agents = { implementer: { execute: executeMock } };
      const [keyA, keyB] = toRepoKeys(['repoA', 'repoB']);
      const session = createMockSessionState({
        stages: {
          plan: createMockStageFixture({
            records: [createMockRecord({ repo: keyA, text: 'note-for-A' }), createMockRecord({ repo: keyB, text: 'note-for-B' })],
          }),
          implement: createMockStageFixture(),
        },
      });

      await (command as any).runImplementLoop(
        mockTicketArtifact, mockPlanArtifact, ['repoA', 'repoB'], { silent: true },
        { priorStageSummary: 'plan summary' }, 'repoA', session
      );

      const secondContext: string = executeMock.mock.calls[1][2].priorStageSummary;
      expect(secondContext).toContain('plan summary');
      expect(secondContext).toContain('note-for-B');
      expect(secondContext).not.toContain('note-for-A');
    });

    it('feeds implement records into the review prior context', async () => {
      const command = await buildCommand();
      const reviewerExecute = jest.fn().mockResolvedValue(null);
      (command as any).agents = { reviewer: { execute: reviewerExecute, persistArtifact: jest.fn() } };
      const session = createMockSessionState({
        stages: {
          implement: createMockStageFixture({
            records: [createMockRecord({ repo: toRepoKeys(['repoA'])[0], text: 'implement-note' })],
          }),
          review: createMockStageFixture(),
        },
      });

      await (command as any).collectReviewArtifacts(
        ['repoA'],
        {
          isMultiRepo: false, options: { silent: true }, planArtifact: undefined, primaryRepo: 'repoA',
          trackerName: 'jira', isCustomSource: false,
          repos: ['repoA'], sessionContext: { priorStageSummary: 'summary' },
          ticketArtifact: mockTicketArtifact, ticketKey: 'PROJ-REC',
        },
        session,
      );

      expect(reviewerExecute).toHaveBeenCalledTimes(1);
      expect(reviewerExecute.mock.calls[0][1].priorStageSummary).toContain('summary');
      expect(reviewerExecute.mock.calls[0][1].priorStageSummary).toContain('implement-note');
    });
  });

  describe('runReviewForRepo context repositories', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('passes every other repo directory to the reviewer as context', async () => {
      const command = await buildCommand();
      const mockReviewerExecute = jest.fn().mockResolvedValue(null);
      (command as any).agents = { reviewer: { execute: mockReviewerExecute, persistArtifact: jest.fn() } };

      await (command as any).runReviewForRepo('repo-a', {
        trackerName: 'jira',
        isCustomSource: false,
        isMultiRepo: true,
        options: { silent: true },
        planArtifact: undefined,
        repos: ['repo-a', 'repo-b', 'repo-c'],
        sessionContext: {},
        ticketArtifact: { ticketKey: 'PROJ-1', content: '#PROJ-1', path: '/tmp/jira/PROJ-1.md' },
        ticketKey: 'PROJ-1',
        primaryRepo: 'repo-a',
      });

      expect(mockReviewerExecute).toHaveBeenCalledTimes(1);
      expect(mockReviewerExecute.mock.calls[0][1]).toEqual(expect.objectContaining({
        repoDir: '/tmp/consumer-app/repo-a',
        contextRepoDirs: ['/tmp/consumer-app/repo-b', '/tmp/consumer-app/repo-c'],
      }));
    });
  });

  describe('commit stage review artifact lookup in a multi-repo run', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    const resolveScoped = async (repoDir: string, reviewRepos: string[]) => {
      const command = await buildCommand();
      return (command as any).resolveScopedReviewArtifactPath({
        repoDir, reviewRepos, ticketKey: 'PROJ-1', trackerName: 'jira',
      });
    };

    it('looks for <ticket>-<repo>-review.md in the primary repo directory', async () => {
      const result = await resolveScoped('/tmp/consumer-app/repo-b', ['repo-a', 'repo-b']);

      expect(result).toMatch(/repo-a\/jira\/PROJ-1-repo-b-review\.md$/);
    });

    it('uses distinct hash-suffixed names for repositories sharing a basename', async () => {
      const first = await resolveScoped('/tmp/consumer-app/one/app', ['one/app', 'two/app']);
      const second = await resolveScoped('/tmp/consumer-app/two/app', ['one/app', 'two/app']);

      expect(first).toMatch(/PROJ-1-app-[0-9a-f]{8}-review\.md$/);
      expect(second).toMatch(/PROJ-1-app-[0-9a-f]{8}-review\.md$/);
      expect(first).not.toBe(second);
    });

    it.each([
      ['a multi-repo run', ['repo-a', 'repo-b']],
      ['a single-repo run', ['repo-b']],
    ])('keeps the commit description beside the repository review path in %s so issue:commit finds it',
      async (_label, repos) => {
        const command = await buildCommand();

        const descriptionPath = (command as any).resolveCommitDescriptionPath('/tmp/consumer-app/repo-b', {
          isCustomSource: false, repos, ticketKey: 'PROJ-1', trackerName: 'jira',
        });

        expect(descriptionPath).toMatch(/repo-b\/jira\/PROJ-1-review\.commit-description\.json$/);
      });

    it('leaves a single-repo run on the default lookup', async () => {
      expect(await resolveScoped('/tmp/consumer-app/repo-a', ['repo-a'])).toBeUndefined();
    });

    it('hands the scoped path to the scope-summary lookup when committing one repo of a multi-repo run', async () => {
      const command = await buildCommand();
      jest.spyOn((command as any).gitService, 'getDiff').mockResolvedValue('diff');
      const scopedSpy = jest.spyOn(command as any, 'resolveScopedReviewArtifactPath');

      await (command as any).findCommitScopeSummary('/tmp/consumer-app/repo-b', {
        isCustomSource: false, options: { silent: true }, planArtifact: undefined,
        reviewRepos: ['repo-a', 'repo-b'], ticketKey: 'PROJ-1', trackerName: 'jira',
      });

      expect(scopedSpy).toHaveBeenCalledTimes(1);
      expect(scopedSpy).toHaveBeenCalledWith(expect.objectContaining({ reviewRepos: ['repo-a', 'repo-b'] }));
    });
  });

  describe('runReviewForRepo multi-repo session scoping', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('passes resumeProviderSessionId to primary repo reviewer call', async () => {
      const command = await buildCommand();
      const mockReviewerExecute = jest.fn().mockResolvedValue(null);
      (command as any).agents = { reviewer: { execute: mockReviewerExecute, persistArtifact: jest.fn() } };

      await (command as any).runReviewForRepo('repoA', {
        trackerName: 'jira',
        isCustomSource: false,
        isMultiRepo: true,
        options: { silent: true },
        planArtifact: undefined,
        repos: ['repoA', 'repoB'],
        sessionContext: { resumeProviderSessionId: 'plan-sid', priorStageSummary: 'summary' },
        ticketArtifact: { ticketKey: 'PROJ-1', content: '#PROJ-1', path: '/tmp/jira/PROJ-1.md' },
        ticketKey: 'PROJ-1',
        primaryRepo: 'repoA',
      });

      expect(mockReviewerExecute.mock.calls[0][1].resumeProviderSessionId).toBe('plan-sid');
    });

    it('clears resumeProviderSessionId for non-primary repo reviewer call', async () => {
      const command = await buildCommand();
      const mockReviewerExecute = jest.fn().mockResolvedValue(null);
      (command as any).agents = { reviewer: { execute: mockReviewerExecute, persistArtifact: jest.fn() } };

      await (command as any).runReviewForRepo('repoB', {
        trackerName: 'jira',
        isCustomSource: false,
        isMultiRepo: true,
        options: { silent: true },
        planArtifact: undefined,
        repos: ['repoA', 'repoB'],
        sessionContext: { resumeProviderSessionId: 'plan-sid', priorStageSummary: 'summary' },
        ticketArtifact: { ticketKey: 'PROJ-1', content: '#PROJ-1', path: '/tmp/jira/PROJ-1.md' },
        ticketKey: 'PROJ-1',
        primaryRepo: 'repoA',
      });

      expect(mockReviewerExecute.mock.calls[0][1].resumeProviderSessionId).toBeUndefined();
      expect(mockReviewerExecute.mock.calls[0][1].priorStageSummary).toBe('summary');
    });

    it('primaryRepo captured before expandReposFromPlan is passed to executeReviewStage', async () => {
      const command = await buildCommand();
      jest.spyOn(command as any, 'executeImplementStage').mockResolvedValue({
        implementerResult: { type: 'implementation', hasChanges: true, branchName: null, sessionId: undefined, verificationOutcomes: [] },
        sessionState: undefined,
        earlyReturn: false,
        expandedRepos: ['newRepo', 'repoA'],
        primaryRepoSessionId: undefined,
      });
      const reviewSpy = jest.spyOn(command as any, 'executeReviewStage').mockResolvedValue({ sessionState: undefined });
      jest.spyOn(command as any, 'executeCommitStage').mockResolvedValue(undefined);

      const ctx: any = {
        stagesToRun: ['implement', 'review'],
        options: { silent: true },
        repos: ['repoA'],
        ticketKey: 'PROJ-EXPAND',
      };
      const planArtifact: any = {
        action: 'fix',
        plan: { action: 'fix', summary: '', steps: [], estimatedComplexity: 'low', affectedFiles: [], affectedRepositories: [] },
      };

      await (command as any).runWorkflowStages(ctx, { ticketArtifact: {} as any, planArtifact }, undefined);

      expect(reviewSpy.mock.calls[0][6]).toEqual(expect.objectContaining({ primaryRepo: 'repoA' }));
    });
  });

  describe('initializeWfConfig per-repo calls', () => {
    const buildLoopTestCommand = async (): Promise<IssueCommand> => {
      const module = await Test.createTestingModule({
        providers: [
          { provide: PromptService, useValue: mockPromptService },
          IssueCommand,
          { provide: ConversationService, useValue: {} },
          {
            provide: LoggerService,
            useValue: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), success: jest.fn() },
          },
          {
            provide: ConfigService,
            useValue: { get: jest.fn((key: string, defaultValue?: string) => key === 'tracker' ? 'jira' : defaultValue) },
          },
          {
            provide: DryRunPreviewService,
            useValue: {
              showHeader: jest.fn(), showStageHeader: jest.fn(), showSummary: jest.fn(),
              showValidationResult: jest.fn(), showSkipped: jest.fn(), showNoSideEffects: jest.fn(),
              previewApiCall: jest.fn(), previewFileRead: jest.fn(), previewFileWrite: jest.fn(),
            },
          },
          {
            provide: AgentOrchestrator,
            useValue: {
              implementer: { execute: jest.fn().mockResolvedValue({ type: 'implementation', hasChanges: false, sessionId: undefined, branchName: null, verificationOutcomes: [] }) },
              reviewer: { execute: jest.fn().mockResolvedValue(null), persistArtifact: jest.fn() },
              committer: { execute: jest.fn().mockResolvedValue(undefined) },
            },
          },
          { provide: AiService, useValue: { getProviderDisplayName: jest.fn().mockReturnValue('OpenAI'), getProviderEndpoint: jest.fn().mockReturnValue('/chat/completions') } },
          { provide: SessionService, useValue: mockSessionService },
          { provide: GitService, useValue: mockGitService },
          { provide: ReviewResolutionDecisionService, useValue: { decide: mockDecide } },
          {
            provide: ReviewPresenter,
            useValue: { displayReview: jest.fn(), formatTraceSectionNotes: jest.fn().mockReturnValue([]) },
          },
        ],
      }).compile();
      return module.get(IssueCommand);
    };

    beforeEach(() => {
      (initializeWfConfig as jest.Mock).mockClear();
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('calls initializeWfConfig once per repo in runImplementLoop', async () => {
      const command = await buildLoopTestCommand();
      jest.spyOn(console, 'log').mockImplementation(() => {});
      jest.spyOn(command as any, 'executeRepoImplementation').mockResolvedValue({
        earlyReturn: false,
        implementerResult: { type: 'implementation', hasChanges: false, sessionId: undefined, branchName: null, verificationOutcomes: [] },
      });

      await (command as any).runImplementLoop(
        { ticketKey: 'PROJ-123', content: '#', path: '/tmp/consumer-app/jira/PROJ-123.md' },
        { action: 'fix', plan: { action: 'fix', summary: '', steps: [], estimatedComplexity: 'low', affectedFiles: [], affectedRepositories: [] }, path: '/tmp/plan.json' },
        ['repo-a', 'repo-b'],
        { silent: true },
        {},
        'repo-a'
      );

      expect(initializeWfConfig).toHaveBeenCalledTimes(2);
      expect(initializeWfConfig).toHaveBeenNthCalledWith(1, '/tmp/consumer-app/repo-a');
      expect(initializeWfConfig).toHaveBeenNthCalledWith(2, '/tmp/consumer-app/repo-b');
    });

    it('calls initializeWfConfig with the resolved repo path in runReviewForRepo', async () => {
      const command = await buildLoopTestCommand();
      jest.spyOn(console, 'log').mockImplementation(() => {});

      await (command as any).runReviewForRepo('repo-a', {
        trackerName: 'jira',
        ticketKey: 'PROJ-123',
        isCustomSource: false,
        isMultiRepo: true,
        options: {},
        planArtifact: undefined,
        repos: ['repo-a'],
        sessionContext: {},
        ticketArtifact: { ticketKey: 'PROJ-TEST', content: '#', path: '/tmp/consumer-app/jira/PROJ-TEST.md' },
      });

      expect(initializeWfConfig).toHaveBeenCalledWith('/tmp/consumer-app/repo-a');
    });

    it('calls initializeWfConfig once per repo in executeCommitStage', async () => {
      const command = await buildLoopTestCommand();
      jest.spyOn(console, 'log').mockImplementation(() => {});

      await (command as any).executeCommitStage('PROJ-123', undefined, ['repo-a', 'repo-b'], { silent: true }, 'jira', false);

      expect(initializeWfConfig).toHaveBeenCalledTimes(2);
      expect(initializeWfConfig).toHaveBeenNthCalledWith(1, '/tmp/consumer-app/repo-a');
      expect(initializeWfConfig).toHaveBeenNthCalledWith(2, '/tmp/consumer-app/repo-b');
    });
  });

  describe('recording order and models threading', () => {
    const planHash = hashPlanArtifactSources(['PROJ-RECTEST']);
    const planFilename = `2026-07-22-${planHash}-fix-plan.json`;
    const customDir = path.join(getWfHomeDir(), 'consumer-app');
    const planPath = path.join(customDir, planFilename);
    const manifestPath = buildPlanArtifactManifestPath(planPath);

    const planJson = JSON.stringify({
      action: 'fix', summary: 'Test plan', estimatedComplexity: 'low',
      steps: ['Step 1'], affectedFiles: ['src/test.ts'], affectedRepositories: [],
    });

    const manifestJson = JSON.stringify({
      artifactPath: planPath, action: 'fix',
      createdAt: new Date('2026-07-22T00:00:00.000Z').toISOString(),
      format: 'json', hash: planHash, sourceKind: 'custom', sourceName: 'PROJ-RECTEST',
    });

    const buildCmd = async (mockOrchestrator: Record<string, unknown>): Promise<IssueCommand> => {
      const module = await Test.createTestingModule({
        providers: [
          { provide: PromptService, useValue: mockPromptService },
          IssueCommand,
          { provide: ConversationService, useValue: {} },
          { provide: LoggerService, useValue: {
            info: jest.fn(), warn: jest.fn(), error: jest.fn(), success: jest.fn(),
          } },
          {
            provide: ConfigService,
            useValue: { get: jest.fn((key: string, defaultValue?: string) => key === 'tracker' ? 'jira' : defaultValue) },
          },
          {
            provide: DryRunPreviewService,
            useValue: {
              showHeader: jest.fn(), showStageHeader: jest.fn(), showSummary: jest.fn(),
              showValidationResult: jest.fn(), showSkipped: jest.fn(), showNoSideEffects: jest.fn(),
              previewApiCall: jest.fn(), previewFileRead: jest.fn(), previewFileWrite: jest.fn(),
            },
          },
          { provide: AgentOrchestrator, useValue: mockOrchestrator },
          { provide: AiService, useValue: { getProviderDisplayName: jest.fn().mockReturnValue('OpenAI'), getProviderEndpoint: jest.fn().mockReturnValue('/chat/completions') } },
          { provide: SessionService, useValue: mockSessionService },
          { provide: GitService, useValue: mockGitService },
          { provide: ReviewResolutionDecisionService, useValue: { decide: mockDecide } },
          { provide: ReviewPresenter, useValue: {
            displayReview: jest.fn(), formatTraceSectionNotes: jest.fn().mockReturnValue([]),
          } },
        ],
      }).compile();
      return module.get(IssueCommand);
    };

    const stubFs = (): void => {
      jest.spyOn(require('fs'), 'readdirSync').mockReturnValue([] as any);
      jest.spyOn(require('fs'), 'existsSync').mockImplementation(
        (input: string) => String(input) === planPath || String(input) === manifestPath,
      );
      jest.spyOn(require('fs'), 'readFileSync').mockImplementation((input: any) => {
        const p = String(input);
        if (p === manifestPath) return manifestJson;
        if (p === planPath) return planJson;
        return '';
      });
    };

    beforeEach(() => {
      (selectProviderSession as jest.Mock).mockResolvedValue({ kind: 'new' });
    });

    afterEach(() => {
      jest.restoreAllMocks();
      Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
      Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true });
    });

    it('records plan providerSessionId before the discuss-plan prompt', async () => {
      const ticketPath = path.join(getWfHomeDir(), 'consumer-app', 'jira', 'PROJ-RECPLAN.md');
      const ticketPlanPath = path.join(getWfHomeDir(), 'consumer-app', 'jira', 'PROJ-RECPLAN-fix-plan.json');
      const callOrder: string[] = [];

      mockSessionService.recordProviderSessionId.mockImplementation((s: any, stage: string) => {
        callOrder.push(`record:${stage}`);
        return Promise.resolve(s);
      });
      mockPromptService.select.mockImplementation(async () => {
        callOrder.push('prompt:plan');
        return 'exit';
      });

      const mockOrchestrator = {
        fetcher: {
          loadFromDisk: jest.fn().mockReturnValue({ ticketKey: 'PROJ-RECPLAN', content: '#', path: ticketPath }),
        },
        planner: {
          execute: jest.fn().mockResolvedValue({
            plan: { action: 'fix', summary: 'Plan', estimatedComplexity: 'low', steps: [], affectedFiles: [], affectedRepositories: [] },
            action: 'fix', path: ticketPlanPath, fromCache: false, sessionId: 'plan-sess-1', modelUsed: 'claude-sonnet-4-6',
          }),
        },
      };

      setInteractiveSession();
      jest.spyOn(require('fs'), 'readdirSync').mockReturnValue([] as any);
      jest.spyOn(require('fs'), 'existsSync').mockReturnValue(false);
      jest.spyOn(process, 'exit').mockImplementation(() => {
        throw new Error('process.exit called');
      });

      const command = await buildCmd(mockOrchestrator);
      await command.run(['PROJ-RECPLAN'], { from: 'plan', to: 'plan', action: 'fix' });

      const recordIdx = callOrder.indexOf('record:plan');
      const promptIdx = callOrder.indexOf('prompt:plan');
      expect(recordIdx).toBeGreaterThanOrEqual(0);
      expect(promptIdx).toBeGreaterThanOrEqual(0);
      expect(recordIdx).toBeLessThan(promptIdx);
      expect(mockPromptService.select).toHaveBeenCalledTimes(1);
      expect(mockPromptService.select.mock.calls[0][0]).toEqual({
        message: 'What would you like to do with the plan?',
        choices: [{ name: 'Discuss the plan', value: 'discuss' }, { name: 'Exit stage', value: 'exit' }],
      });
      expect(mockSessionService.recordProviderSessionId).toHaveBeenCalledWith(expect.any(Object), 'plan', 'plan-sess-1');
    });

    it('records plan modelUsed after plan artifact is generated', async () => {
      const ticketPath = path.join(getWfHomeDir(), 'consumer-app', 'jira', 'PROJ-RECPLAN2.md');
      const ticketPlanPath = path.join(getWfHomeDir(), 'consumer-app', 'jira', 'PROJ-RECPLAN2-fix-plan.json');

      const mockOrchestrator = {
        fetcher: {
          loadFromDisk: jest.fn().mockReturnValue({ ticketKey: 'PROJ-RECPLAN2', content: '#', path: ticketPath }),
        },
        planner: {
          execute: jest.fn().mockResolvedValue({
            plan: { action: 'fix', summary: 'Plan', estimatedComplexity: 'low', steps: [], affectedFiles: [], affectedRepositories: [] },
            action: 'fix', path: ticketPlanPath, fromCache: false, sessionId: 'plan-sess-2', modelUsed: 'claude-sonnet-4-6',
          }),
        },
      };

      jest.spyOn(require('fs'), 'readdirSync').mockReturnValue([] as any);
      jest.spyOn(require('fs'), 'existsSync').mockReturnValue(false);
      jest.spyOn(process, 'exit').mockImplementation(() => {
        throw new Error('process.exit called');
      });

      const command = await buildCmd(mockOrchestrator);
      await command.run(['PROJ-RECPLAN2'], { from: 'plan', to: 'plan', action: 'fix' });

      expect(mockSessionService.recordStageModels).toHaveBeenCalledWith(expect.any(Object), 'plan', ['claude-sonnet-4-6']);
    });

    it('records the configured plan skills after the plan session is recorded', async () => {
      const ticketPath = path.join(getWfHomeDir(), 'consumer-app', 'jira', 'PROJ-RECPLAN3.md');
      const ticketPlanPath = path.join(getWfHomeDir(), 'consumer-app', 'jira', 'PROJ-RECPLAN3-fix-plan.json');
      const mockOrchestrator = {
        fetcher: {
          loadFromDisk: jest.fn().mockReturnValue({ ticketKey: 'PROJ-RECPLAN3', content: '#', path: ticketPath }),
        },
        planner: {
          execute: jest.fn().mockResolvedValue({
            plan: { action: 'fix', summary: 'Plan', estimatedComplexity: 'low', steps: [], affectedFiles: [], affectedRepositories: [] },
            action: 'fix', path: ticketPlanPath, fromCache: false, sessionId: 'plan-sess-3', modelUsed: 'claude-sonnet-4-6',
          }),
        },
      };
      (getLoadedWfConfig as jest.Mock).mockReturnValue({
        tracker: 'jira', stages: { plan: { skills: ['test-driven-development'] } },
      });
      jest.spyOn(require('fs'), 'readdirSync').mockReturnValue([] as any);
      jest.spyOn(require('fs'), 'existsSync').mockReturnValue(false);
      jest.spyOn(process, 'exit').mockImplementation(() => {
        throw new Error('process.exit called');
      });

      try {
        const command = await buildCmd(mockOrchestrator);
        await command.run(['PROJ-RECPLAN3'], { from: 'plan', to: 'plan', action: 'fix' });
      } finally {
        (getLoadedWfConfig as jest.Mock).mockReturnValue({ tracker: 'jira' });
      }

      expect(mockSessionService.recordLoadedSkills).toHaveBeenCalledWith(
        expect.any(Object), 'plan', ['test-driven-development']
      );
    });

    it('records review providerSessionId before the discuss-review prompt', async () => {
      const callOrder: string[] = [];

      mockSessionService.recordProviderSessionId.mockImplementation((s: any, stage: string) => {
        callOrder.push(`record:${stage}`);
        return Promise.resolve(s);
      });
      mockPromptService.select.mockImplementation(async () => {
        callOrder.push('prompt:review');
        return 'exit';
      });

      const mockOrchestrator = {
        fetcher: {
          loadFromDisk: jest.fn().mockReturnValue({
            ticketKey: 'PROJ-RECTEST', content: '# PROJ-RECTEST', path: path.join('/tmp/consumer-app', 'jira', 'PROJ-RECTEST.md'),
          }),
        },
        reviewer: {
          execute: jest.fn().mockResolvedValue({
            review: { summary: 'ok', issues: [{ severity: 'low', message: 'm' }], suggestions: [], approved: true },
            path: '/tmp/review.md', approved: true, sessionId: 'review-sess-abc',
          }),
          persistArtifact: jest.fn(),
        },
      };

      setInteractiveSession();
      stubFs();
      jest.spyOn(console, 'log').mockImplementation(() => {});
      jest.spyOn(process, 'exit').mockImplementation(() => {
        throw new Error('process.exit called');
      });

      const command = await buildCmd(mockOrchestrator);
      await command.run([planFilename], { from: 'review', to: 'review' });

      const recordIdx = callOrder.indexOf('record:review');
      const promptIdx = callOrder.indexOf('prompt:review');
      expect(recordIdx).toBeGreaterThanOrEqual(0);
      expect(promptIdx).toBeGreaterThanOrEqual(0);
      expect(recordIdx).toBeLessThan(promptIdx);
      expect(mockPromptService.select).toHaveBeenCalledTimes(1);
      expect(mockPromptService.select.mock.calls[0][0].message).toBe('What would you like to do with the review?');
      expect(mockPromptService.select.mock.calls[0][0].choices.map(choice => choice.value)).toEqual(
        expect.arrayContaining(['discuss', 'exit'])
      );
    });

    it('records review modelUsed after review artifact is generated', async () => {
      const mockOrchestrator = {
        fetcher: {
          loadFromDisk: jest.fn().mockReturnValue({
            ticketKey: 'PROJ-RECTEST', content: '# PROJ-RECTEST', path: path.join('/tmp/consumer-app', 'jira', 'PROJ-RECTEST.md'),
          }),
        },
        reviewer: {
          execute: jest.fn().mockResolvedValue({
            review: { summary: 'ok', issues: [], suggestions: [], approved: true },
            path: '/tmp/review.md', approved: true, sessionId: 'review-sess-abc', modelUsed: 'claude-sonnet-4-6',
          }),
          persistArtifact: jest.fn(),
        },
      };

      stubFs();
      jest.spyOn(console, 'log').mockImplementation(() => {});
      jest.spyOn(process, 'exit').mockImplementation(() => {
        throw new Error('process.exit called');
      });

      const command = await buildCmd(mockOrchestrator);
      await command.run([planFilename], { from: 'review', to: 'review' });

      expect(mockSessionService.recordStageModels).toHaveBeenCalledWith(expect.any(Object), 'review', ['claude-sonnet-4-6']);
    });

    it('records review sessionId from first repo even when second repo throws', async () => {
      const mockReviewerExecute = jest.fn()
        .mockResolvedValueOnce({
          review: { summary: 'ok', issues: [], suggestions: [], approved: true },
          path: '/tmp/review-1.md', approved: true, sessionId: 'r1',
        })
        .mockRejectedValueOnce(new Error('repo-2 failed'));

      const mockOrchestrator = {
        reviewer: { execute: mockReviewerExecute, persistArtifact: jest.fn() },
      };

      jest.spyOn(console, 'log').mockImplementation(() => {});

      const command = await buildCmd(mockOrchestrator);
      await (command as any).collectReviewArtifacts(
        ['repo-1', 'repo-2'],
        {
          trackerName: 'jira',
          isCustomSource: false,
          isMultiRepo: true,
          options: {},
          planArtifact: undefined,
          primaryRepo: undefined,
          repos: ['repo-1', 'repo-2'],
          sessionContext: {},
          ticketArtifact: { ticketKey: 'PROJ-RECTEST', content: '#', path: '/tmp/consumer-app/jira/PROJ-RECTEST.md' },
          ticketKey: 'PROJ-RECTEST',
        },
        createMockSessionState(),
      );

      expect(mockSessionService.recordProviderSessionId).toHaveBeenCalledWith(expect.any(Object), 'review', 'r1');
    });
  });

  describe('resolveStageModel implement models.default', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('uses stages.implement.models.default when stages.implement.model is not set', async () => {
      const command = await buildCommand();
      (command as any).configService.get = jest.fn((key: string, defaultValue?: unknown) => {
        if (key === 'stages.implement.model') return undefined;
        if (key === 'stages.implement.models') return { default: 'gpt-5.5-terra' };
        return defaultValue;
      });

      await (command as any).recordStageStart(createMockSessionState(), 'implement');

      expect(mockSessionService.recordStageStart).toHaveBeenCalledWith(
        expect.any(Object), 'implement', expect.any(Object), 'gpt-5.5-terra'
      );
    });

    it('prefers stages.implement.model over stages.implement.models.default', async () => {
      const command = await buildCommand();
      (command as any).configService.get = jest.fn((key: string, defaultValue?: unknown) => {
        if (key === 'stages.implement.model') return 'explicit-model';
        if (key === 'stages.implement.models') return { default: 'gpt-5.5-terra' };
        return defaultValue;
      });

      await (command as any).recordStageStart(createMockSessionState(), 'implement');

      expect(mockSessionService.recordStageStart).toHaveBeenCalledWith(
        expect.any(Object), 'implement', expect.any(Object), 'explicit-model'
      );
    });
  });

  describe('chat conversation artifactDir', () => {
    const planArtifact = { plan: { summary: 'p' }, fromCache: false, path: '/x/plan.json' };

    const prepareChat = async () => {
      const command = await buildCommand();
      jest.spyOn(command as any, 'isInteractiveSession').mockReturnValue(true);
      mockPromptService.select.mockResolvedValueOnce('discuss').mockResolvedValue('exit');
      const startChat = jest.spyOn(command as any, 'startInteractiveChat').mockResolvedValue(undefined);
      return { command, startChat };
    };

    it('passes the custom artifact dir (no tracker segment) for custom-plan chat', async () => {
      const { command, startChat } = await prepareChat();
      const ticketArtifact = { ticketKey: 'shop-fix', content: 'c', path: '/wf-home/shop/shop-fix.json' };

      await (command as any).offerPlanChat(ticketArtifact, planArtifact, { repos: [undefined], trackerName: 'jira' });

      expect(startChat).toHaveBeenCalledWith(expect.objectContaining({
        ticketKey: 'shop-fix', artifactDir: '/wf-home/shop',
      }));
      expect(mockPromptService.select.mock.calls[0][0].message).toBe('What would you like to do with the plan?');
    });

    it('returns to the plan menu after each chat until the user exits', async () => {
      const { command, startChat } = await prepareChat();
      mockPromptService.select.mockReset();
      mockPromptService.select
        .mockResolvedValueOnce('discuss').mockResolvedValueOnce('discuss').mockResolvedValueOnce('exit');
      const ticketArtifact = { ticketKey: 'PROJ-1', content: 'c', path: '/wf-home/shop/jira/PROJ-1.json' };

      await (command as any).offerPlanChat(ticketArtifact, planArtifact, { repos: [undefined], trackerName: 'jira' });

      expect(startChat).toHaveBeenCalledTimes(2);
      expect(mockPromptService.select).toHaveBeenCalledTimes(3);
    });

    it('starts no chat when the user exits the plan menu', async () => {
      const { command, startChat } = await prepareChat();
      mockPromptService.select.mockReset();
      mockPromptService.select.mockResolvedValue('exit');
      const ticketArtifact = { ticketKey: 'PROJ-1', content: 'c', path: '/wf-home/shop/jira/PROJ-1.json' };

      await (command as any).offerPlanChat(ticketArtifact, planArtifact, { repos: [undefined], trackerName: 'jira' });

      expect(startChat).not.toHaveBeenCalled();
    });

    it('passes the tracker dir for ticket-source chat', async () => {
      const { command, startChat } = await prepareChat();
      const ticketArtifact = { ticketKey: 'PROJ-1', content: 'c', path: '/wf-home/shop/jira/PROJ-1.json' };

      await (command as any).offerPlanChat(ticketArtifact, planArtifact, { repos: [undefined], trackerName: 'jira' });

      expect(startChat).toHaveBeenCalledWith(expect.objectContaining({
        ticketKey: 'PROJ-1', artifactDir: '/wf-home/shop/jira',
      }));
      expect(mockPromptService.select.mock.calls[0][0].message).toBe('What would you like to do with the plan?');
    });

    it('passes the ticket artifact dir for review chat', async () => {
      const { command, startChat } = await prepareChat();
      const ticketArtifact = { ticketKey: 'PROJ-1', content: 'c', path: '/wf-home/shop/jira/PROJ-1.json' };

      const reviewArtifact = {
        review: { summary: 's', issues: [{ severity: 'low', message: 'm' }], suggestions: [], approved: true },
        path: '/wf-home/shop/jira/PROJ-1-review.md', approved: true,
      };
      (command as any).agents = { reviewer: { persistArtifact: jest.fn() } };
      jest.spyOn(console, 'log').mockImplementation(() => {});

      await (command as any).persistAndPresentReview({
        ticketArtifact, planArtifact: undefined, reviewArtifact,
        reviewContext: { ticketKey: 'PROJ-1', repos: [undefined], options: { tracker: 'jira' } },
      });

      expect(startChat).toHaveBeenCalledWith(expect.objectContaining({
        ticketKey: 'PROJ-1', artifactDir: '/wf-home/shop/jira',
      }));
      expect(mockPromptService.select).toHaveBeenCalledTimes(2);
      expect(mockPromptService.select.mock.calls[0][0].message).toBe('What would you like to do with the review?');
      expect(mockPromptService.select.mock.calls[0][0].choices.map(choice => choice.value)).toEqual(
        expect.arrayContaining(['discuss', 'exit'])
      );
    });
  });

  describe('commit description wiring', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    const runReview = async (reviewContextOverrides: Record<string, unknown>, repo: string) => {
      const reviewerExecute = jest.fn().mockResolvedValue(null);
      const command = await buildCommand();
      (command as any).agents = { reviewer: { execute: reviewerExecute, persistArtifact: jest.fn() } };
      await (command as any).runReviewForRepo(repo, {
        trackerName: 'jira',
        ticketKey: 'PROJ-123',
        isCustomSource: false,
        isMultiRepo: false,
        options: { silent: true },
        planArtifact: undefined,
        repos: [repo],
        sessionContext: {},
        ticketArtifact: { ticketKey: 'PROJ-123', content: '#', path: '/tmp/consumer-app/jira/PROJ-123.md' },
        ...reviewContextOverrides,
      });
      return reviewerExecute.mock.calls[0][1] as Record<string, unknown>;
    };

    it('gives a tracker-keyed run the per-repo tracker-dir sidecar path', async () => {
      const { commitDescriptionPath } = await runReview({}, 'repo-a');

      expect(commitDescriptionPath).toMatch(/repo-a\/jira\/PROJ-123-review\.commit-description\.json$/);
    });

    it('gives a custom-source run the per-repo custom-dir sidecar path', async () => {
      const { commitDescriptionPath } = await runReview({ isCustomSource: true, ticketKey: 'my-plan' }, 'repo-a');

      expect(commitDescriptionPath).toMatch(/repo-a\/my-plan-review\.commit-description\.json$/);
      expect(commitDescriptionPath).not.toContain('/jira/');
    });

    it('forwards the plan artifact action to the reviewer', async () => {
      const { action } = await runReview(
        { planArtifact: { action: 'fix', path: '/tmp/plan.json', plan: { summary: 's' } } }, 'repo-a'
      );

      expect(action).toBe('fix');
    });

    it('leaves the reviewer action undefined without a plan artifact', async () => {
      const { action } = await runReview({}, 'repo-a');

      expect(action).toBeUndefined();
    });

    it('passes the staged diff to resolveCommitScopeSummary when committing', async () => {
      const scopeSpy = jest.spyOn(scopeSummaryModule, 'resolveCommitScopeSummary').mockReturnValue(null);
      mockGitService.getDiff.mockResolvedValueOnce('diff --git a/a b/a');
      const command = await buildCommand();
      (command as any).agents = { committer: { execute: jest.fn().mockResolvedValue(undefined) } };

      await (command as any).commitForRepo('repo-a', 'PROJ-123', undefined, { silent: true }, 'jira', {
        isMultiRepo: false, isCustomSource: false,
      });

      expect(mockGitService.getDiff).toHaveBeenCalledWith(true, '/tmp/consumer-app/repo-a');
      expect(scopeSpy).toHaveBeenCalledWith(expect.objectContaining({ stagedDiff: 'diff --git a/a b/a', ticketKey: 'PROJ-123' }));
      expect(scopeSpy.mock.calls[0][0]).not.toHaveProperty('reviewArtifactPath');
    });

    it('passes the custom-dir review path to resolveCommitScopeSummary for custom-source runs', async () => {
      const scopeSpy = jest.spyOn(scopeSummaryModule, 'resolveCommitScopeSummary').mockReturnValue(null);
      const command = await buildCommand();
      (command as any).agents = { committer: { execute: jest.fn().mockResolvedValue(undefined) } };

      await (command as any).commitForRepo('repo-a', 'my-plan', undefined, { silent: true }, 'jira', {
        isMultiRepo: false, isCustomSource: true,
      });

      expect(scopeSpy).toHaveBeenCalledWith(expect.objectContaining({
        reviewArtifactPath: expect.stringMatching(/repo-a\/my-plan-review\.md$/),
      }));
    });
  });

  describe('review resolution menu', () => {
    const errorIssue = { severity: 'high', risk: 1, message: 'bad' };
    const infoIssue = { severity: 'low', message: 'fyi' };

    const createMockReviewArtifact = (issues: unknown[], name = 'first') => ({
      review: { summary: 'ok', issues, suggestions: [], approved: true },
      path: `/tmp/consumer-app/jira/PROJ-1-${name}-review.md`, approved: true,
    });

    const createMockReviewContext = (overrides: Record<string, unknown> = {}) => ({
      trackerName: 'jira', ticketKey: 'PROJ-1', isCustomSource: false, isMultiRepo: false,
      options: {}, planArtifact: undefined, primaryRepo: undefined, repos: ['repo-a'],
      sessionContext: {},
      ticketArtifact: { ticketKey: 'PROJ-1', content: '# PROJ-1', path: '/tmp/consumer-app/jira/PROJ-1.md' },
      ...overrides,
    });

    const buildResolutionCommand = async (reviews: unknown[]) => {
      const command = await buildCommand();
      const reviewer = {
        execute: jest.fn(),
        persistArtifact: jest.fn(),
      };
      for (const review of reviews) reviewer.execute.mockResolvedValueOnce(review);
      const resolutionPlan = {
        plan: {
          action: 'fix', summary: 'p', estimatedComplexity: 'low', steps: [],
          affectedFiles: ['repo-a/src/a.ts'], affectedRepositories: ['repo-a'],
        },
        action: 'fix', path: '/p.json',
      };
      const planner = { execute: jest.fn().mockResolvedValue(resolutionPlan) };
      const implementer = {
        execute: jest.fn().mockResolvedValue({
          type: 'implementation', hasChanges: true, branchName: null, verificationOutcomes: [],
        }),
      };
      (command as any).agents = { reviewer, planner, implementer };
      const startChat = jest.spyOn(command as any, 'startInteractiveChat').mockResolvedValue(undefined);
      return { command, reviewer, planner, implementer, startChat };
    };

    const answer = (...choices: string[]) => {
      const prompt = mockPromptService.select;
      prompt.mockReset();
      for (const choice of choices) prompt.mockResolvedValueOnce(choice as any);
      return prompt;
    };

    beforeEach(() => {
      setInteractiveSession();
      jest.spyOn(console, 'log').mockImplementation(() => {});
    });

    afterEach(() => {
      jest.restoreAllMocks();
      Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
      Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true });
    });

    describe('auto-pilot review resolution', () => {
      const autoPilotContext = (autopilot?: Record<string, unknown>) => {
        (getLoadedWfConfig as jest.Mock).mockReturnValue({ tracker: 'jira', ...(autopilot && { autopilot }) });
        return createMockReviewContext({ options: { autoPilot: true, silent: true } });
      };

      beforeEach(() => {
        Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
        mockDecide.mockReset();
        mockGitService.getDiff.mockResolvedValue('DIFF');
        mockGitService.getDiff.mockClear();
        mockGitService.stageAll.mockClear();
        jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
      });

      afterEach(() => {
        jest.restoreAllMocks();
        (getLoadedWfConfig as jest.Mock).mockReturnValue({ tracker: 'jira' });
        mockGitService.getDiff.mockResolvedValue('');
      });

      it('lets the model answer the menu when the run is silent and not a TTY', async () => {
        const { command, planner } = await buildResolutionCommand([
          createMockReviewArtifact([errorIssue]), createMockReviewArtifact([], 'second'),
        ]);
        const prompt = answer();
        mockDecide.mockResolvedValueOnce('resolve-all');

        await (command as any).collectReviewArtifacts(['repo-a'], autoPilotContext(), undefined);

        expect(planner.execute).toHaveBeenCalledTimes(1);
        expect(prompt).not.toHaveBeenCalled();
        expect(mockDecide).toHaveBeenCalledTimes(1);
        expect(mockDecide.mock.calls[0][0]).toEqual({
          issues: [errorIssue], diff: 'DIFF', repoDir: '/tmp/consumer-app/repo-a',
          allowedChoices: ['resolve-all', 'resolve-high-medium', 'exit'],
        });
        const appendSpy = logFileWriter.appendToLogFile as jest.Mock;
        expect(appendSpy.mock.calls).toContainEqual([
          'INFO', 'autopilot.answer prompt=reviewResolution answer=resolve-all', 'autopilot',
        ]);
      });

      it('reads the reviewer-staged diff without staging again', async () => {
        const { command } = await buildResolutionCommand([createMockReviewArtifact([errorIssue])]);
        mockDecide.mockResolvedValueOnce('exit');

        await (command as any).collectReviewArtifacts(['repo-a'], autoPilotContext(), undefined);

        expect(mockGitService.stageAll).not.toHaveBeenCalled();
        expect(mockGitService.getDiff.mock.calls).toContainEqual([true, '/tmp/consumer-app/repo-a']);
        expect(mockDecide.mock.calls[0][0].diff).toBe('DIFF');
        const appendSpy = logFileWriter.appendToLogFile as jest.Mock;
        expect(appendSpy.mock.calls).toContainEqual([
          'INFO', 'autopilot.resolution_diff_read repoDir=/tmp/consumer-app/repo-a bytes=4', 'autopilot',
        ]);
      });

      it('does not ask the model or read a diff for a cached round-0 review', async () => {
        const cachedReview = {
          review: { summary: '', issues: [], suggestions: [], approved: false },
          path: '/tmp/consumer-app/jira/PROJ-1-cached-review.md', approved: false,
        };
        const { command, planner, reviewer } = await buildResolutionCommand([cachedReview]);

        await (command as any).collectReviewArtifacts(['repo-a'], autoPilotContext(), undefined);

        expect(reviewer.execute).toHaveBeenCalledTimes(1);
        expect(reviewer.execute.mock.calls[0][1]).toMatchObject({ repoDir: '/tmp/consumer-app/repo-a' });
        expect(mockDecide).not.toHaveBeenCalled();
        expect(planner.execute).not.toHaveBeenCalled();
        const freshDiffReads = mockGitService.getDiff.mock.calls
          .filter(([staged, repoDir]) => staged === true && repoDir === '/tmp/consumer-app/repo-a');
        expect(freshDiffReads).toHaveLength(0);
      });

      it('fails a multi-repo auto-pilot run when the planner fails', async () => {
        const { command, planner, reviewer } = await buildResolutionCommand([
          createMockReviewArtifact([errorIssue]), createMockReviewArtifact([], 'other'),
        ]);
        mockDecide.mockResolvedValue('resolve-all');
        planner.execute.mockRejectedValueOnce(new Error('planner boom'));
        const context = { ...autoPilotContext(), isMultiRepo: true, repos: ['repo-a', 'repo-b'] };

        const run = (command as any).collectReviewArtifacts(['repo-a', 'repo-b'], context, undefined);

        await expect(run).rejects.toThrow('planner boom');
        expect(mockDecide.mock.calls).toHaveLength(1);
        expect(planner.execute.mock.calls).toHaveLength(1);
        expect(reviewer.execute.mock.calls).toHaveLength(1);
        expect(reviewer.execute.mock.calls[0][1]).toMatchObject({ repoDir: '/tmp/consumer-app/repo-a' });
      });

      it('fails a multi-repo auto-pilot run when the resolution decision fails', async () => {
        const { command, reviewer } = await buildResolutionCommand([
          createMockReviewArtifact([errorIssue]), createMockReviewArtifact([], 'other'),
        ]);
        mockDecide.mockRejectedValue(new Error('Review resolution decision failed: boom'));
        const context = { ...autoPilotContext(), isMultiRepo: true, repos: ['repo-a', 'repo-b'] };

        const run = (command as any).collectReviewArtifacts(['repo-a', 'repo-b'], context, undefined);

        await expect(run).rejects.toThrow('Review resolution decision failed: boom');
        expect(mockDecide).toHaveBeenCalledTimes(1);
        expect(mockDecide.mock.calls[0][0]).toMatchObject({ issues: [errorIssue], repoDir: '/tmp/consumer-app/repo-a' });
        expect(reviewer.execute).toHaveBeenCalledTimes(1);
        expect(reviewer.execute.mock.calls[0][1]).toMatchObject({ repoDir: '/tmp/consumer-app/repo-a' });
      });

      it('waits for pending session writes before a multi-repo auto-pilot review error propagates', async () => {
        const { command, reviewer } = await buildResolutionCommand([]);
        let recorded = false;
        mockSessionService.recordProviderSessionId.mockImplementation(async session => {
          await new Promise(resolve => setImmediate(resolve));
          recorded = true;
          return session;
        });
        reviewer.execute.mockImplementationOnce(async (_context: unknown, options: any) => {
          options.onProviderSessionId?.('sid-early');
          throw new Error('review failed');
        });
        const context = { ...autoPilotContext(), isMultiRepo: true, repos: ['repo-a', 'repo-b'] };

        const run = (command as any).collectReviewArtifacts(['repo-a', 'repo-b'], context, createMockSessionState());

        await expect(run).rejects.toThrow('review failed');
        expect(recorded).toBe(true);
        expect(mockSessionService.recordProviderSessionId.mock.calls[0][1]).toBe('review');
        expect(mockSessionService.recordProviderSessionId.mock.calls[0][2]).toBe('sid-early');
      });

      it('does not ask the model when the review has no issues', async () => {
        const { command, planner } = await buildResolutionCommand([createMockReviewArtifact([])]);

        await (command as any).collectReviewArtifacts(['repo-a'], autoPilotContext(), undefined);

        expect(planner.execute).not.toHaveBeenCalled();
        expect(mockDecide).not.toHaveBeenCalled();
      });

      it('exits without asking the model when autopilot.reviewResolution is exit', async () => {
        const { command, planner } = await buildResolutionCommand([createMockReviewArtifact([errorIssue])]);

        await (command as any).collectReviewArtifacts(
          ['repo-a'], autoPilotContext({ reviewResolution: 'exit' }), undefined
        );

        expect(planner.execute).not.toHaveBeenCalled();
        expect(mockDecide).not.toHaveBeenCalled();
        const appendSpy = logFileWriter.appendToLogFile as jest.Mock;
        expect(appendSpy.mock.calls).toContainEqual([
          'INFO', 'autopilot.answer prompt=reviewResolution answer=exit reason=config', 'autopilot',
        ]);
      });

      it('passes only menu-offered choices to the model', async () => {
        const { command } = await buildResolutionCommand([
          createMockReviewArtifact([infoIssue]), createMockReviewArtifact([], 'second'),
        ]);
        mockDecide.mockResolvedValueOnce('resolve-all');

        await expect(
          (command as any).collectReviewArtifacts(['repo-a'], autoPilotContext(), undefined)
        ).resolves.toBeDefined();

        expect(mockDecide).toHaveBeenCalledTimes(1);
        expect(mockDecide.mock.calls[0][0].allowedChoices).toEqual(['resolve-all', 'exit']);
      });

      it('fails the run when the model decision fails', async () => {
        const { command } = await buildResolutionCommand([createMockReviewArtifact([errorIssue])]);
        mockDecide.mockRejectedValueOnce(new Error('boom'));

        await expect(
          (command as any).collectReviewArtifacts(['repo-a'], autoPilotContext(), undefined)
        ).rejects.toThrow('boom');

        expect(mockDecide).toHaveBeenCalledTimes(1);
      });

      it('keeps the silent non-TTY exit and skips the model without the flag', async () => {
        const { command, planner } = await buildResolutionCommand([createMockReviewArtifact([errorIssue])]);

        await (command as any).collectReviewArtifacts(
          ['repo-a'], createMockReviewContext({ options: { silent: true } }), undefined
        );

        expect(planner.execute).not.toHaveBeenCalled();
        expect(mockDecide).not.toHaveBeenCalled();
      });

      it('exits after autopilot.maxResolutionRounds resolution rounds', async () => {
        const secondReview = createMockReviewArtifact([errorIssue], 'second');
        const { command, planner, reviewer } = await buildResolutionCommand([
          createMockReviewArtifact([errorIssue]), secondReview,
        ]);
        mockDecide.mockResolvedValue('resolve-all');

        await (command as any).collectReviewArtifacts(
          ['repo-a'], autoPilotContext({ maxResolutionRounds: 1 }), undefined
        );

        expect(planner.execute.mock.calls).toHaveLength(1);
        expect(mockDecide).toHaveBeenCalledTimes(1);
        expect(reviewer.persistArtifact.mock.calls).toHaveLength(2);
        expect(reviewer.persistArtifact.mock.calls.at(-1)[0]).toBe(secondReview);
        const appendSpy = logFileWriter.appendToLogFile as jest.Mock;
        expect(appendSpy.mock.calls).toContainEqual([
          'INFO',
          'autopilot.answer prompt=reviewResolution answer=exit reason=max_rounds round=1 / 1',
          'autopilot',
        ]);
      });

      it('allows three resolution rounds when maxResolutionRounds is left at its default', async () => {
        const { command, reviewer } = await buildResolutionCommand([]);
        reviewer.execute.mockResolvedValue(createMockReviewArtifact([errorIssue]));
        mockDecide.mockResolvedValue('resolve-all');

        await (command as any).collectReviewArtifacts(['repo-a'], autoPilotContext(), undefined);

        expect(mockDecide.mock.calls).toHaveLength(3);
        const appendSpy = logFileWriter.appendToLogFile as jest.Mock;
        expect(appendSpy.mock.calls).toContainEqual([
          'INFO',
          'autopilot.answer prompt=reviewResolution answer=exit reason=max_rounds round=3 / 3',
          'autopilot',
        ]);
      });

      it('exits after three resolution rounds when maxResolutionRounds is 3', async () => {
        const fourthReview = createMockReviewArtifact([errorIssue], 'fourth');
        const { command, planner, reviewer } = await buildResolutionCommand([
          createMockReviewArtifact([errorIssue]),
          createMockReviewArtifact([errorIssue], 'second'),
          createMockReviewArtifact([errorIssue], 'third'),
          fourthReview,
        ]);
        mockDecide.mockResolvedValue('resolve-all');

        await (command as any).collectReviewArtifacts(
          ['repo-a'], autoPilotContext({ maxResolutionRounds: 3 }), undefined
        );

        expect(planner.execute.mock.calls).toHaveLength(3);
        expect(mockDecide.mock.calls).toHaveLength(3);
        expect(reviewer.persistArtifact.mock.calls.at(-1)[0]).toBe(fourthReview);
        const appendSpy = logFileWriter.appendToLogFile as jest.Mock;
        expect(appendSpy.mock.calls).toContainEqual([
          'INFO',
          'autopilot.answer prompt=reviewResolution answer=exit reason=max_rounds round=3 / 3',
          'autopilot',
        ]);
      });

      it('does not log max_rounds when the capped round has no issues', async () => {
        const { command, reviewer } = await buildResolutionCommand([
          createMockReviewArtifact([errorIssue]), createMockReviewArtifact([], 'second'),
        ]);
        mockDecide.mockResolvedValue('resolve-all');

        await (command as any).collectReviewArtifacts(
          ['repo-a'], autoPilotContext({ maxResolutionRounds: 1 }), undefined
        );

        expect(reviewer.persistArtifact.mock.calls).toHaveLength(2);
        const appendSpy = logFileWriter.appendToLogFile as jest.Mock;
        const messages = appendSpy.mock.calls.map(call => call[1] as string);
        expect(messages.some(message => message.includes('reason=max_rounds'))).toBe(false);
      });
    });

    it('shows no prompt when the review has no issues', async () => {
      const { command, planner } = await buildResolutionCommand([createMockReviewArtifact([])]);
      const prompt = answer();

      await (command as any).collectReviewArtifacts(['repo-a'], createMockReviewContext(), undefined);

      expect(prompt).not.toHaveBeenCalled();
      expect(planner.execute).not.toHaveBeenCalled();
    });

    it.each([
      ['only an info issue', [infoIssue], ['resolve-all', 'discuss', 'exit']],
      ['an error issue', [errorIssue], ['resolve-all', 'resolve-high-medium', 'discuss', 'exit']],
    ])('offers the matching menu for %s', async (_label, issues, expectedValues) => {
      const { command } = await buildResolutionCommand([createMockReviewArtifact(issues)]);
      const prompt = answer('exit');

      await (command as any).collectReviewArtifacts(['repo-a'], createMockReviewContext(), undefined);

      expect(prompt).toHaveBeenCalledTimes(1);
      expect(prompt.mock.calls[0][0].choices.map((choice: { value: string }) => choice.value))
        .toEqual(expectedValues);
    });

    it('skips planner and implementer on exit', async () => {
      const { command, planner, implementer } = await buildResolutionCommand([
        createMockReviewArtifact([errorIssue]),
      ]);
      answer('exit');

      await (command as any).collectReviewArtifacts(['repo-a'], createMockReviewContext(), undefined);

      expect(planner.execute).not.toHaveBeenCalled();
      expect(implementer.execute).not.toHaveBeenCalled();
    });

    it('returns to the review menu after a discuss chat and exits on exit', async () => {
      const { command, startChat, planner, implementer } = await buildResolutionCommand(
        [createMockReviewArtifact([errorIssue])]
      );
      const prompt = answer('discuss', 'exit');

      await (command as any).collectReviewArtifacts(['repo-a'], createMockReviewContext(), undefined);

      expect(startChat).toHaveBeenCalledTimes(1);
      expect(startChat.mock.calls[0][0]).toMatchObject({ stage: 'review', ticketKey: 'PROJ-1' });
      expect(prompt).toHaveBeenCalledTimes(2);
      expect(planner.execute).not.toHaveBeenCalled();
      expect(implementer.execute).not.toHaveBeenCalled();
    });

    it('runs the resolve-all flow after a discuss chat', async () => {
      const { command, startChat, reviewer, planner, implementer } = await buildResolutionCommand([
        createMockReviewArtifact([errorIssue]), createMockReviewArtifact([], 'second'),
      ]);
      const prompt = answer('discuss', 'resolve-all');

      await (command as any).collectReviewArtifacts(
        ['repo-a'],
        createMockReviewContext({ isMultiRepo: true, repos: ['repo-a', 'repo-b'] }),
        undefined
      );

      expect(startChat).toHaveBeenCalledTimes(1);
      expect(prompt).toHaveBeenCalledTimes(2);
      expect(planner.execute).toHaveBeenCalledTimes(1);
      expect(planner.execute.mock.calls[0][1]).toMatchObject({ action: 'fix' });
      expect(implementer.execute).toHaveBeenCalledTimes(1);
      expect(reviewer.execute).toHaveBeenCalledTimes(2);
    });

    it('plans, implements and re-reviews the same repo on resolve-all', async () => {
      const first = createMockReviewArtifact([errorIssue]);
      const second = createMockReviewArtifact([], 'second');
      const { command, reviewer, planner, implementer } = await buildResolutionCommand([first, second]);
      answer('resolve-all');

      const { reviewArtifacts } = await (command as any).collectReviewArtifacts(
        ['repo-a'], createMockReviewContext({ isMultiRepo: true, repos: ['repo-a', 'repo-b'] }), undefined
      );

      expect(planner.execute).toHaveBeenCalledTimes(1);
      expect(planner.execute.mock.calls[0][1]).toMatchObject({
        action: 'fix', skipExisting: false, repoDir: '/tmp/consumer-app/repo-a', affectedRepositories: ['repo-a'],
      });
      expect(implementer.execute).toHaveBeenCalledTimes(1);
      expect(implementer.execute.mock.calls[0][2]).toMatchObject({
        noBranch: true, stayOnCurrentBranch: true, repoDir: '/tmp/consumer-app/repo-a',
      });
      expect(reviewer.execute).toHaveBeenCalledTimes(2);
      expect(reviewer.execute.mock.calls[0][1]).toMatchObject({ skipExisting: true, multiRepo: true });
      expect(reviewer.execute.mock.calls[1][1]).toMatchObject({
        skipExisting: false, multiRepo: true,
        contextRepoDirs: reviewer.execute.mock.calls[0][1].contextRepoDirs,
      });
      expect(reviewArtifacts.at(-1)).toBe(second);
    });

    describe('resolution stages start new sessions', () => {
      const useStageBackend = (command: unknown, { provider, backend }: { provider: string; backend: string }) => {
        (command as any).configService.get = jest.fn((key: string, defaultValue?: unknown) => {
          if (key === 'tracker') return 'jira';
          if (key === 'ai.provider') return provider;
          if (/^stages\.(?:plan|implement|review)\.backend$/.test(key)) return backend;
          return defaultValue;
        });
      };

      const resolutionPlanWithSession = (sessionId: string) => ({
        plan: {
          action: 'fix', summary: 'p', estimatedComplexity: 'low', steps: [],
          affectedFiles: ['repo-a/src/a.ts'], affectedRepositories: ['repo-a'],
        },
        action: 'fix', path: '/p.json', sessionId,
      });

      beforeEach(() => {
        (getLoadedWfConfig as jest.Mock).mockReturnValue({
          tracker: 'jira', stages: { plan: { skills: ['writing-plans', 'test-driven-development'] } },
        });
      });

      afterEach(() => {
        jest.restoreAllMocks();
        (getLoadedWfConfig as jest.Mock).mockReturnValue({ tracker: 'jira' });
      });

      it('logs the stage whenever a resolution stage starts fresh', async () => {
        const first = { ...createMockReviewArtifact([errorIssue]), sessionId: 'review-session' };
        const { command } = await buildResolutionCommand([first, createMockReviewArtifact([], 'second')]);
        useStageBackend(command, { provider: 'anthropic', backend: 'cli' });
        const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
        answer('resolve-all');

        await (command as any).collectReviewArtifacts(['repo-a'], createMockReviewContext(), undefined);

        const messages = appendSpy.mock.calls.map(([, message]) => message);
        expect(messages.filter(message => message.startsWith('issue.session.resolution-fresh'))).toEqual([
          'issue.session.resolution-fresh stage=plan',
          'issue.session.resolution-fresh stage=implement',
          'issue.session.resolution-fresh stage=review',
        ]);
      });

      it('keeps the first review session and starts a new one for each re-review', async () => {
        const first = { ...createMockReviewArtifact([errorIssue]), sessionId: 'review-session' };
        const second = { ...createMockReviewArtifact([errorIssue], 'second'), sessionId: 'review-session-2' };
        const { command, reviewer } = await buildResolutionCommand([first, second, createMockReviewArtifact([], 'third')]);
        useStageBackend(command, { provider: 'anthropic', backend: 'cli' });
        answer('resolve-all', 'resolve-all');

        await (command as any).collectReviewArtifacts(['repo-a'], createMockReviewContext({
          primaryRepo: 'repo-a',
          sessionContext: {
            resumeProviderSessionId: 'review-session', loadedSkills: ['test-driven-development'], forkSession: true,
          },
        }), undefined);

        expect(reviewer.execute).toHaveBeenCalledTimes(3);
        expect(reviewer.execute.mock.calls[0][1]).toMatchObject({
          resumeProviderSessionId: 'review-session', loadedSkills: ['test-driven-development'], forkSession: true,
        });
        for (const [, options] of reviewer.execute.mock.calls.slice(1)) {
          expect(options.resumeProviderSessionId).toBeUndefined();
          expect(options.forkSession).toBe(false);
          expect(options.loadedSkills).toEqual([]);
        }
      });

      it.each([
        { provider: 'anthropic', backend: 'cli' },
        { provider: 'anthropic', backend: 'agent' },
        { provider: 'openai', backend: 'cli' },
        { provider: 'openai', backend: 'agent' },
      ])('starts new sessions and loads every skill on $provider/$backend', async ({ provider, backend }) => {
        const first = { ...createMockReviewArtifact([errorIssue]), sessionId: 'review-session' };
        const { command, planner, implementer } = await buildResolutionCommand([
          first, createMockReviewArtifact([], 'second'),
        ]);
        useStageBackend(command, { provider, backend });
        planner.execute.mockResolvedValue(resolutionPlanWithSession('resolution-plan-session'));
        answer('resolve-all');

        await (command as any).collectReviewArtifacts(['repo-a'], createMockReviewContext({
          primaryRepo: 'repo-a',
          sessionContext: { resumeProviderSessionId: 'review-session', loadedSkills: ['test-driven-development'] },
        }), undefined);

        expect(planner.execute).toHaveBeenCalledTimes(1);
        const planOptions = planner.execute.mock.calls[0][1];
        expect(planOptions).not.toHaveProperty('resumeProviderSessionId');
        expect(planOptions).not.toHaveProperty('forkSession');
        expect(planOptions.loadedSkills).toEqual([]);
        expect(implementer.execute).toHaveBeenCalledTimes(1);
        const implementOptions = implementer.execute.mock.calls[0][2];
        expect(implementOptions).not.toHaveProperty('resumeProviderSessionId');
        expect(implementOptions).not.toHaveProperty('forkSession');
        expect(implementOptions.loadedSkills).toEqual([]);
      });

      it('starts a fresh plan session again in round 2', async () => {
        const first = { ...createMockReviewArtifact([errorIssue]), sessionId: 'review-session' };
        const second = { ...createMockReviewArtifact([errorIssue], 'second'), sessionId: 'review-session-2' };
        const { command, planner } = await buildResolutionCommand([first, second, createMockReviewArtifact([], 'third')]);
        useStageBackend(command, { provider: 'anthropic', backend: 'cli' });
        planner.execute
          .mockResolvedValueOnce(resolutionPlanWithSession('round-1-plan-session'))
          .mockResolvedValueOnce(resolutionPlanWithSession('round-2-plan-session'));
        answer('resolve-all', 'resolve-all');

        await (command as any).collectReviewArtifacts(['repo-a'], createMockReviewContext(), undefined);

        expect(planner.execute).toHaveBeenCalledTimes(2);
        const roundTwoOptions = planner.execute.mock.calls[1][1];
        expect(roundTwoOptions).not.toHaveProperty('resumeProviderSessionId');
        expect(roundTwoOptions).not.toHaveProperty('forkSession');
        expect(roundTwoOptions.loadedSkills).toEqual([]);
      });
    });

    it('writes nested plan and implement stage markers to the file log on resolve-all', async () => {
      const { command } = await buildResolutionCommand([
        createMockReviewArtifact([errorIssue]), createMockReviewArtifact([], 'second'),
      ]);
      const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
      answer('resolve-all');

      await (command as any).collectReviewArtifacts(['repo-a'], createMockReviewContext(), undefined);

      const lifecycle = appendSpy.mock.calls
        .filter(([, message, context]) => context === 'session' && message.startsWith('stage.'))
        .map(([, message]) => message);
      expect(lifecycle).toEqual([
        expect.stringMatching(/^stage\.start stage=plan parent=review ticket=PROJ-1-first-review repo=repo-a$/),
        expect.stringMatching(/^stage\.complete stage=plan parent=review ticket=PROJ-1-first-review repo=repo-a elapsedMs=\d+$/),
        expect.stringMatching(/^stage\.start stage=implement parent=review ticket=PROJ-1-first-review repo=repo-a$/),
        expect.stringMatching(
          /^stage\.complete stage=implement parent=review ticket=PROJ-1-first-review repo=repo-a elapsedMs=\d+$/
        ),
      ]);
    });

    it('limits the resolution ticket to errors and warnings on resolve-high-medium', async () => {
      const { command, planner } = await buildResolutionCommand([
        createMockReviewArtifact([errorIssue, infoIssue]), createMockReviewArtifact([], 'second'),
      ]);
      const builderSpy = jest.spyOn(ticketBuilderModule, 'buildReviewResolutionTicket');
      answer('resolve-high-medium');

      await (command as any).collectReviewArtifacts(['repo-a'], createMockReviewContext(), undefined);

      expect(builderSpy).toHaveBeenCalledTimes(1);
      expect(builderSpy.mock.calls[0][0]).toMatchObject({ severityFilter: 'high-medium', repoName: 'repo-a' });
      expect(planner.execute).toHaveBeenCalledTimes(1);
      expect(planner.execute.mock.calls[0][0].content).toContain('high and medium only (1 of 2)');
    });

    it('loops until the user exits and warns about overwriting only on the re-review', async () => {
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
      const { command, planner } = await buildResolutionCommand([
        createMockReviewArtifact([errorIssue]), createMockReviewArtifact([errorIssue], 'second'),
        createMockReviewArtifact([errorIssue], 'third'),
      ]);
      const prompt = answer('resolve-all', 'resolve-all', 'exit');

      await (command as any).collectReviewArtifacts(['repo-a'], createMockReviewContext(), undefined);

      const overwriteLogs = logSpy.mock.calls.filter(([line]) => String(line).includes('Overwriting existing review'));
      expect(prompt).toHaveBeenCalledTimes(3);
      expect(planner.execute).toHaveBeenCalledTimes(2);
      expect(overwriteLogs).toHaveLength(2);
    });

    describe('resolution round history', () => {
      let tmpDir: string;

      beforeEach(() => {
        tmpDir = createManagedTempDir('round-history');
        withEnv({ TMPDIR: tmpDir });
        mockGitService.getDiffFromRef.mockReset();
      });

      afterEach(() => {
        restoreEnv();
        mockGitService.getDiffFromRef.mockReset().mockResolvedValue('');
      });

      const fileIssue = { severity: 'high', risk: 1, message: 'bad', file: 'src/a.ts' };

      const runTwoResolveRounds = async () => {
        const built = await buildResolutionCommand([
          createMockReviewArtifact([fileIssue]), createMockReviewArtifact([fileIssue], 'second'),
          createMockReviewArtifact([], 'third'),
        ]);
        built.planner.execute
          .mockResolvedValueOnce({ ...resolutionPlanFor('/round-1-plan.json') })
          .mockResolvedValueOnce({ ...resolutionPlanFor('/round-2-plan.json') });
        answer('resolve-all', 'resolve-all');
        await (built.command as any).collectReviewArtifacts(['repo-a'], createMockReviewContext(), undefined);
        return built;
      };

      const resolutionPlanFor = (planPath: string) => ({
        plan: {
          action: 'fix', summary: 'p', estimatedComplexity: 'low', steps: [],
          affectedFiles: ['repo-a/src/a.ts'], affectedRepositories: ['repo-a'],
        },
        action: 'fix', path: planPath,
      });

      it('gives round 2 the round 1 plan path, diff path and repeated issues', async () => {
        mockGitService.getDiffFromRef.mockResolvedValue('diff --git a/x b/x');

        const { planner } = await runTwoResolveRounds();

        expect(planner.execute).toHaveBeenCalledTimes(2);
        expect(planner.execute.mock.calls[0][1].resolutionHistory).toBeUndefined();
        const history = planner.execute.mock.calls[1][1].resolutionHistory;
        expect(history.previousPlanPath).toBe('/round-1-plan.json');
        expect(history.previousDiffPath.endsWith('round-1.diff')).toBe(true);
        expect(history.repeatedIssues).toEqual([fileIssue]);
        expect(mockGitService.getDiffFromRef).toHaveBeenCalledTimes(2);
        expect(mockGitService.getDiffFromRef.mock.calls).toEqual([
          ['HEAD', '/tmp/consumer-app/repo-a'], ['HEAD', '/tmp/consumer-app/repo-a'],
        ]);
      });

      it('ignores repeated low issues when the user resolved high and medium only', async () => {
        mockGitService.getDiffFromRef.mockResolvedValue('diff --git a/x b/x');
        const repeatedInfoIssue = { severity: 'low', message: 'fyi', file: 'src/b.ts' };
        const built = await buildResolutionCommand([
          createMockReviewArtifact([fileIssue, repeatedInfoIssue]),
          createMockReviewArtifact([fileIssue, repeatedInfoIssue], 'second'),
          createMockReviewArtifact([], 'third'),
        ]);
        answer('resolve-high-medium', 'resolve-high-medium');

        await (built.command as any).collectReviewArtifacts(['repo-a'], createMockReviewContext(), undefined);

        expect(built.planner.execute.mock.calls[1][1].resolutionHistory.repeatedIssues).toEqual([fileIssue]);
      });

      it('removes the round diffs once the review loop ends', async () => {
        mockGitService.getDiffFromRef.mockResolvedValue('diff --git a/x b/x');
        const built = await buildResolutionCommand([
          createMockReviewArtifact([fileIssue]), createMockReviewArtifact([fileIssue], 'second'),
          createMockReviewArtifact([], 'third'),
        ]);
        const diffPathsSeen: string[] = [];
        built.planner.execute.mockImplementation(async (_ticket: unknown, options: any) => {
          const previousDiffPath = options.resolutionHistory?.previousDiffPath;
          if (previousDiffPath) diffPathsSeen.push(previousDiffPath);
          return resolutionPlanFor('/plan.json');
        });
        answer('resolve-all', 'resolve-all');

        await (built.command as any).collectReviewArtifacts(['repo-a'], createMockReviewContext(), undefined);

        expect(diffPathsSeen).toHaveLength(1);
        expect(fs.existsSync(diffPathsSeen[0])).toBe(false);
      });

      it('keeps the resolution history of each repo separate in a multi-repo run', async () => {
        mockGitService.getDiffFromRef.mockResolvedValue('diff --git a/x b/x');
        const repoAIssue = { severity: 'high', risk: 1, message: 'repo a bug', file: 'src/a.ts' };
        const repoBIssue = { severity: 'high', risk: 1, message: 'repo b bug', file: 'src/b.ts' };
        const { command, planner } = await buildResolutionCommand([
          createMockReviewArtifact([repoAIssue], 'a1'), createMockReviewArtifact([repoAIssue], 'a2'),
          createMockReviewArtifact([], 'a3'),
          createMockReviewArtifact([repoBIssue], 'b1'), createMockReviewArtifact([repoBIssue], 'b2'),
          createMockReviewArtifact([], 'b3'),
        ]);
        answer('resolve-all', 'resolve-all', 'resolve-all', 'resolve-all');

        await (command as any).collectReviewArtifacts(
          ['repo-a', 'repo-b'], createMockReviewContext({ isMultiRepo: true, repos: ['repo-a', 'repo-b'] }), undefined
        );

        const histories = planner.execute.mock.calls.map(([, options]) => options.resolutionHistory);
        expect(planner.execute).toHaveBeenCalledTimes(4);
        expect(histories[0]).toBeUndefined();
        expect(histories[1].repeatedIssues).toEqual([repoAIssue]);
        expect(histories[2]).toBeUndefined();
        expect(histories[3].repeatedIssues).toEqual([repoBIssue]);
        expect(planner.execute.mock.calls.map(([, options]) => options.repoDir)).toEqual([
          '/tmp/consumer-app/repo-a', '/tmp/consumer-app/repo-a',
          '/tmp/consumer-app/repo-b', '/tmp/consumer-app/repo-b',
        ]);
        expect(histories[3].previousDiffPath).not.toBe(histories[1].previousDiffPath);
        expect(mockGitService.getDiffFromRef.mock.calls.map(([, repoDir]) => repoDir)).toEqual([
          '/tmp/consumer-app/repo-a', '/tmp/consumer-app/repo-a',
          '/tmp/consumer-app/repo-b', '/tmp/consumer-app/repo-b',
        ]);
      });

      it('logs how many issues repeated for every round', async () => {
        mockGitService.getDiffFromRef.mockResolvedValue('diff --git a/x b/x');
        const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);

        await runTwoResolveRounds();

        const messages = appendSpy.mock.calls.map(([, message]) => message);
        expect(messages).toContain('review.history.repeated round=1 repeated=0 of=1');
        expect(messages).toContain('review.history.repeated round=2 repeated=1 of=1');
      });

      it('warns when the implement diff is empty', async () => {
        mockGitService.getDiffFromRef.mockResolvedValue('');
        const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);

        await runTwoResolveRounds();

        const warnings = appendSpy.mock.calls.filter(([level]) => level === 'WARN').map(([, message]) => message);
        expect(warnings.some(message => message.includes('empty-diff'))).toBe(true);
      });
    });

    it('shows no prompt when silent', async () => {
      const { command } = await buildResolutionCommand([createMockReviewArtifact([errorIssue])]);
      const prompt = answer();

      await (command as any).collectReviewArtifacts(
        ['repo-a'], createMockReviewContext({ options: { silent: true } }), undefined
      );

      expect(prompt).not.toHaveBeenCalled();
    });

    it('shows no prompt in a non-interactive session', async () => {
      const { command } = await buildResolutionCommand([createMockReviewArtifact([errorIssue])]);
      Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
      const prompt = answer();

      await (command as any).collectReviewArtifacts(['repo-a'], createMockReviewContext(), undefined);

      expect(prompt).not.toHaveBeenCalled();
    });

    it('does not re-review the other repo when resolving the first', async () => {
      const { command, reviewer, planner } = await buildResolutionCommand([
        createMockReviewArtifact([errorIssue]), createMockReviewArtifact([], 'second'),
        createMockReviewArtifact([], 'other'),
      ]);
      answer('resolve-all');

      await (command as any).collectReviewArtifacts(
        ['repo-a', 'repo-b'], createMockReviewContext({ isMultiRepo: true, repos: ['repo-a', 'repo-b'] }), undefined
      );

      const reviewedDirs = reviewer.execute.mock.calls.map(([, options]) => options.repoDir);
      expect(reviewedDirs).toEqual(['/tmp/consumer-app/repo-a', '/tmp/consumer-app/repo-a', '/tmp/consumer-app/repo-b']);
      expect(planner.execute).toHaveBeenCalledTimes(1);
    });

    it('labels a resolution failure as a stage failure and moves to the next repo', async () => {
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
      const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
      const { command, planner, reviewer } = await buildResolutionCommand([
        createMockReviewArtifact([errorIssue]), createMockReviewArtifact([], 'other'),
      ]);
      planner.execute.mockRejectedValueOnce(new Error('plan exploded'));
      answer('resolve-all');

      await (command as any).collectReviewArtifacts(
        ['repo-a', 'repo-b'], createMockReviewContext({ isMultiRepo: true, repos: ['repo-a', 'repo-b'] }), undefined
      );

      const loggedLines = logSpy.mock.calls.map(([line]) => String(line));
      expect(loggedLines.some(line => line.includes('Review stage failed for repo-a: plan exploded'))).toBe(true);
      expect(reviewer.execute).toHaveBeenCalledTimes(2);
      const warning = appendSpy.mock.calls.find(([level]) => level === 'WARN');
      expect(warning?.[1]).toContain('issue.review.repo_failed repo=repo-a error=plan exploded');
      expect(warning?.[2]).toBe('review-stage');
    });
  });

  it('prints the workflow banner and completion with the double rule', async () => {
    const command = await buildCommand();
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const ctx = { ticketKey: 'PROJ-1', trackerName: 'jira', fromStage: 'fetch', toStage: 'commit', options: {} };

    (command as any).printWorkflowHeader(ctx);
    (command as any).printWorkflowComplete(ctx);

    const rules = logSpy.mock.calls.map(([line]) => String(line)).filter(line => /[\u2500\u2550]{70}/.test(line));
    expect(rules).toHaveLength(2);
    for (const rule of rules) expect(rule).toContain('\u2550'.repeat(70));
    logSpy.mockRestore();
  });

  it('keeps the light rule for per-stage headers', async () => {
    const command = await buildCommand();
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);

    (command as any).printStageHeader(true, false, '\ud83d\udd0d Reviewing');

    const printed = logSpy.mock.calls.map(([line]) => String(line));
    expect(printed.some(line => line.includes('\u2500'.repeat(70)))).toBe(true);
    logSpy.mockRestore();
  });
});
