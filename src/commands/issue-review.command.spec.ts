jest.mock('../common/utils/ensure-package-manager-available', () => ({
  ensurePackageManagerAvailable: jest.fn().mockResolvedValue({ status: 'not-applicable' }),
  createPackageManagerPrompts: jest.fn(),
}));
jest.mock('../common/logger/log-file-writer', () => ({ appendToLogFile: jest.fn() }));

jest.mock('../common/utils/ensure-wf-home', () => ({
  ensureWfHome: jest.fn(),
}));

jest.mock('../agents/utils', () => {
  const actual = jest.requireActual('../agents/utils');
  return {
    ...actual,
    resolveRepoBasePath: jest.fn((repo?: string) => (repo ? path.join('/mock', repo) : '/mock/repo')),
  };
});

jest.mock('../common/utils/run-pre-review-verification', () => ({
  runPreReviewVerification: jest.fn().mockResolvedValue({ status: 'not-run', source: 'none', checks: [] }),
}));

jest.mock('../config/wf-config-loader', () => ({
  initializeWfConfig: jest.fn().mockResolvedValue({}),
}));

import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { IssueReviewCommand } from './issue-review.command';
import {
  AiService,
  CodeReview,
  REVIEW_VERDICT_APPROVED,
  REVIEW_VERDICT_CHANGES_REQUESTED,
} from '../integrations/ai/ai.service';
import { GitService } from '../integrations/git/git.service';
import { IssueTrackerService } from '../integrations/issue-trackers/issue-tracker.service';
import { LoggerService } from '../common/logger/logger.service';
import { DryRunPreviewService } from '../common/preview/dry-run-preview.service';
import { ReviewStageService } from '../workflows/stages/review-stage.service';
import { ConversationService } from '../integrations/ai/conversation/conversation.service';
import { ReviewPresenter } from '../common/presentation/review-presenter.service';
import { SessionService } from '../common/session/session.service';
import { ErrorHandler } from '../common/utils/error-handler';
import { ensurePackageManagerAvailable } from '../common/utils/ensure-package-manager-available';
import { resolveArtifactDir, resolveCustomArtifactDir, resolveRepoBasePath } from '../agents/utils';
import { ConfigurationError, ExecutionError } from '../common/utils/errors';
import { ValidationError } from '../common/errors/app.error';
import { initializeWfConfig } from '../config/wf-config-loader';
import { SonarStageService } from '../review/sonar-stage.service';
import { FigmaStageService } from '../review/figma-stage.service';
import { CommentPolicyStageService } from '../review/comment-policy-stage.service';
import { CommitDescriptionStageService } from '../workflows/stages/commit-description-stage.service';
import { deriveCommitDescriptionPath } from '../common/utils/commit-description-artifact';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { getWfHomeDir } from '../common/utils/wf-paths';
import { restoreEnv, withEnv } from '../common/testing/env';
import { PromptService } from '../common/presentation/prompt.service';
import { createMockPromptService } from '../common/testing/prompt-service';

const mockPromptService = createMockPromptService();

const mockTicket = {
  key: 'PROJ-575',
  title: 'Test ticket',
  description: 'Ticket description',
};

const mockReview: CodeReview = {
  summary: 'Looks good overall',
  issues: [
    {
      severity: 'warning',
      message: 'Consider splitting the helper',
      file: 'src/auth.ts',
      line: 12,
      suggestion: 'Add a regression test',
    },
  ],
  traceProvenance: 'best-effort',
  callStack: [
    {
      frame: 'TripcomController.syncProduct(productCode, slug)',
      children: [
        {
          frame: 'TripcomService.syncProductContent(productCode, slug)',
          children: [
            {
              frame: 'TripcomService.getTourBySlug(slug)',
              children: [
                {
                  frame: 'AgentApiClient.fetchAgentApiData()',
                  children: [
                    {
                      frame: 'HttpClient.get(GET https://agentapi.expatexplore.com/agent/1.0/data)',
                    },
                  ],
                },
              ],
            },
            {
              frame: 'TripcomMapper.mapAgentApiToTripcom(productCode, tour)',
              children: [
                {
                  frame: 'TripcomMapper.mapGalleryToMedias(tour.gallery, tour.title)',
                  children: [
                    {
                      frame: 'Array.prototype.slice(0, 10)',
                    },
                  ],
                },
                {
                  frame: 'TripcomMapper.mapItineraryToTourInfoList(tour)',
                },
                {
                  frame: 'TripcomMapper.mapIncludedToClauses(tour)',
                },
              ],
            },
            {
              frame: 'TripcomApiClient.syncProduct(mappedProduct)',
              children: [
                {
                  frame: 'HttpClient.post(POST {TRIPCOM_API_URL}/syncProduct)',
                },
              ],
            },
          ],
        },
      ],
    },
  ],
  stateTransition: {
    from: 'canonicalCustomerId',
    to: 'ProfileResponse.linkedProfiles',
    steps: [
      {
        frame: 'CanonicalProfileRepository.findLinkedProfiles(canonicalCustomerId)',
        captured: [
          { name: 'canonicalCustomerId', value: '123' },
        ],
        changes: [
          {
            name: 'firstName.dep',
            after: {
              version: 1,
              subs: 'Link_1',
              subsHead: 'Link_1',
              sc: 1,
            },
          },
        ],
        children: [
          {
            frame:
              'CanonicalLinkRepository.find({ where: { canonicalCustomerId, linkStatus: CanonicalLinkStatus.Merged } })',
            changes: [
              {
                name: 'lastName.dep',
                after: {
                  version: 1,
                  subs: 'Link_2',
                  subsHead: 'Link_2',
                  sc: 1,
                },
              },
            ],
            children: [
              {
                frame:
                  'CanonicalProfileRepository.findLinkedProfiles(...): In([...customerIds]) -> AppGoldenCustomerProfile[]',
                changes: [
                  {
                    name: 'fullName.dep',
                    before: {
                      version: 1,
                    },
                    after: {
                      version: 0,
                      subs: 'Link_3',
                      subsHead: 'Link_3',
                      computed: 'fullName',
                      sc: 1,
                    },
                  },
                ],
                children: [
                  {
                    frame: 'ProfileResponseDto.linkedProfiles',
                    captured: [
                      { name: 'fullName._value', value: 'Jane Smith' },
                    ],
                    children: [
                      {
                        frame: 'LinkedProfileSummaryDto',
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  },
  suggestions: [],
  approved: true,
};

const buildAdapter = (name: string, defaults: Record<string, any> = {}) => ({
  getTrackerName: jest.fn().mockReturnValue(name),
  getTicket: jest.fn(),
  findPullRequestsByTicketKey: jest.fn().mockResolvedValue([]),
  getPullRequestDiff: jest.fn().mockResolvedValue(''),
  createComment: jest.fn().mockResolvedValue(undefined),
  createInlineComment: jest.fn().mockResolvedValue(undefined),
  ...defaults,
});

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

const setNonInteractiveSession = (): void => {
  Object.defineProperty(process.stdin, 'isTTY', {
    value: false,
    configurable: true,
  });
  Object.defineProperty(process.stdout, 'isTTY', {
    value: false,
    configurable: true,
  });
};

const mockConversationService = {
  loadConversation: jest.fn().mockResolvedValue(null),
  createConversation: jest.fn().mockResolvedValue({
    conversationId: 'mock-conv-id',
    ticketKey: 'review',
    messages: [],
    context: {},
    totalTokensUsed: { input: 0, output: 0 },
    createdAt: new Date(),
    updatedAt: new Date(),
  }),
  startChatSession: jest.fn().mockResolvedValue(undefined),
};

async function buildCommand(overrides?: { ticketAdapterName?: 'jira' | 'github' | 'bitbucket' }): Promise<{
  command: IssueReviewCommand;
  reviewStageService: jest.Mocked<ReviewStageService>;
  adapters: Record<string, any>;
  promptMock: jest.MockedFunction<PromptService['select']>;
  conversationService: typeof mockConversationService;
  sessionService: { findByTicketKey: jest.Mock; findByProviderSessionId: jest.Mock };
  sonarStageService: { scanIfEnabled: jest.Mock };
  commentPolicyStageService: { scanIfEnabled: jest.Mock };
  commitDescriptionStageService: { generateAndPersist: jest.Mock };
  dryRunPreview: {
    showHeader: jest.Mock;
    showSkipped: jest.Mock;
    showSummary: jest.Mock;
    showValidationResult: jest.Mock;
    previewApiCall: jest.Mock;
    previewFileRead: jest.Mock;
    previewFileWrite: jest.Mock;
  };
}> {
  const jiraAdapter = buildAdapter(
    'jira',
    overrides?.ticketAdapterName === 'jira'
      ? { getTicket: jest.fn().mockResolvedValue(mockTicket) }
      : {
          getTicket: jest.fn().mockRejectedValue(new Error('Unexpected ticket lookup')),
        }
  );
  const githubAdapter = buildAdapter('github');
  const bitbucketAdapter = buildAdapter('bitbucket');

  if (overrides?.ticketAdapterName === 'github') {
    githubAdapter.getTicket = jest.fn().mockResolvedValue(mockTicket);
  }
  if (overrides?.ticketAdapterName === 'bitbucket') {
    bitbucketAdapter.getTicket = jest.fn().mockResolvedValue(mockTicket);
  }
  if (!overrides?.ticketAdapterName) {
    jiraAdapter.getTicket = jest.fn().mockResolvedValue(mockTicket);
  }

  const promptMock = mockPromptService.select;
  promptMock.mockReset();

  const module = await Test.createTestingModule({
    providers: [
      { provide: PromptService, useValue: mockPromptService },
      IssueReviewCommand,
      {
        provide: AiService,
        useValue: {
          getProviderDisplayName: jest.fn().mockReturnValue('OpenAI'),
          getProviderEndpoint: jest.fn().mockReturnValue('/chat/completions'),
        },
      },
      {
        provide: ConfigService,
        useValue: {
          get: jest.fn((_key: string, defaultValue?: string) => defaultValue),
        },
      },
      {
        provide: GitService,
        useValue: {
          getDiff: jest.fn().mockResolvedValue(''),
          isGitRepository: jest.fn().mockResolvedValue(true),
          getStatus: jest.fn().mockResolvedValue({ staged: ['src/auth.ts'] }),
          getBranchInfo: jest.fn().mockResolvedValue({
            current: 'feature/x', development: 'develop', all: [], isClean: true, hasUncommittedChanges: false,
          }),
          getMergeBase: jest.fn().mockResolvedValue('mock-merge-base-sha'),
          getUpstreamRef: jest.fn().mockResolvedValue(null),
          detectDevelopmentBranches: jest.fn().mockReturnValue([]),
          detectMainBranch: jest.fn().mockReturnValue(undefined),
          getBranchCreationSource: jest.fn().mockResolvedValue(null),
          getChangedFilesSince: jest.fn().mockResolvedValue([]),
        },
      },
      {
        provide: IssueTrackerService,
        useValue: {
          getDefaultAdapter: jest.fn().mockReturnValue(jiraAdapter),
          getAdapter: jest.fn((trackerName: string) => {
            if (trackerName === 'jira') return jiraAdapter;
            if (trackerName === 'github') return githubAdapter;
            if (trackerName === 'bitbucket') return bitbucketAdapter;
            throw new Error(`Unknown platform: ${trackerName}`);
          }),
          getPullRequestDiscoveryAdapters: jest.fn().mockReturnValue(
            new Map([
              ['bitbucket', bitbucketAdapter],
              ['github', githubAdapter],
            ])
          ),
          getAllAdapters: jest.fn().mockReturnValue(
            new Map([
              ['bitbucket', bitbucketAdapter],
              ['github', githubAdapter],
              ['jira', jiraAdapter],
            ])
          ),
        },
      },
      {
        provide: ReviewStageService,
        useValue: {
          reviewDiff: jest.fn().mockResolvedValue({ review: mockReview }),
          isUiVerificationEnabled: jest.fn((force?: boolean) => Boolean(force)),
        },
      },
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
        provide: ConversationService,
        useValue: mockConversationService,
      },
      {
        provide: DryRunPreviewService,
        useValue: {
          showHeader: jest.fn(),
          showSkipped: jest.fn(),
          showSummary: jest.fn(),
          showValidationResult: jest.fn(),
          previewApiCall: jest.fn(),
          previewFileRead: jest.fn(),
          previewFileWrite: jest.fn(),
        },
      },
      {
        provide: ReviewPresenter,
        useValue: new ReviewPresenter(),
      },
      {
        provide: SessionService,
        useValue: {
          findByTicketKey: jest.fn().mockResolvedValue(null),
          findByProviderSessionId: jest.fn().mockResolvedValue(null),
        },
      },
      {
        provide: SonarStageService,
        useValue: {
          scanIfEnabled: jest.fn().mockResolvedValue(undefined),
        },
      },
      {
        provide: FigmaStageService,
        useValue: {
          resolveIfEnabled: jest.fn().mockResolvedValue(undefined),
        },
      },
      {
        provide: CommentPolicyStageService,
        useValue: {
          scanIfEnabled: jest.fn().mockResolvedValue(undefined),
        },
      },
      {
        provide: CommitDescriptionStageService,
        useValue: {
          generateAndPersist: jest.fn().mockResolvedValue(undefined),
        },
      },
    ],
  }).compile();

  const dryRunPreview = module.get<{
    showHeader: jest.Mock;
    showSkipped: jest.Mock;
    showSummary: jest.Mock;
    showValidationResult: jest.Mock;
    previewApiCall: jest.Mock;
    previewFileRead: jest.Mock;
    previewFileWrite: jest.Mock;
  }>(DryRunPreviewService);

  return {
    command: module.get(IssueReviewCommand),
    reviewStageService: module.get(ReviewStageService),
    adapters: {
      jiraAdapter,
      githubAdapter,
      bitbucketAdapter,
    },
    promptMock,
    conversationService: mockConversationService,
    dryRunPreview,
    sessionService: module.get(SessionService),
    sonarStageService: module.get(SonarStageService),
    commentPolicyStageService: module.get(CommentPolicyStageService),
    commitDescriptionStageService: module.get(CommitDescriptionStageService),
  };
}

describe('IssueReviewCommand', () => {
  const wfHome = path.join(getWfHomeDir());
  const cwdBase = path.basename(path.resolve(process.cwd()));
  const reviewArtifactPath = path.join(wfHome, cwdBase, 'jira', 'PROJ-575-review.md');
  const trackerDir = path.join(wfHome, cwdBase, 'jira');

  afterEach(() => {
    setNonInteractiveSession();
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  describe('parseFigma', () => {
    it('returns empty array when called with no value', async () => {
      const { command } = await buildCommand();
      expect((command as any).parseFigma(undefined, [])).toEqual([]);
    });

    it('accumulates URLs across repeated calls', async () => {
      const { command } = await buildCommand();
      const first = (command as any).parseFigma('https://figma.com/design/A/F?node-id=1-1', []);
      const second = (command as any).parseFigma('https://figma.com/design/B/F?node-id=2-2', first);
      expect(second).toEqual([
        'https://figma.com/design/A/F?node-id=1-1',
        'https://figma.com/design/B/F?node-id=2-2',
      ]);
    });
  });

  describe('context repositories', () => {
    let contextDir: string;

    beforeEach(() => {
      contextDir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-context-'));
    });

    afterEach(() => {
      fs.rmSync(contextDir, { recursive: true, force: true });
    });

    it('fails with ValidationError before any agent starts when a context repo does not resolve', async () => {
      const { command, reviewStageService } = await buildCommand();
      const handleSpy = jest.spyOn(ErrorHandler, 'handle').mockImplementation(() => undefined as never);
      const reviewAnchorRepoSpy = jest.spyOn(command as any, 'reviewAnchorRepo').mockResolvedValue('diff');

      await command.run([], { repos: ['anchor', '/no/such/context-repo'], silent: true });

      expect(handleSpy).toHaveBeenCalledTimes(1);
      expect(handleSpy.mock.calls[0][0]).toBeInstanceOf(ValidationError);
      expect(handleSpy.mock.calls[0][0].message).toContain("Repository '/no/such/context-repo' not found");
      expect(reviewAnchorRepoSpy).not.toHaveBeenCalled();
      expect(reviewStageService.reviewDiff).not.toHaveBeenCalled();
    });

    it('reviews only the anchor diff with repoCount 1 and hands context dirs to the review stage', async () => {
      const { command, reviewStageService } = await buildCommand();
      const reviewAnchorRepoSpy = jest.spyOn(command as any, 'reviewAnchorRepo').mockResolvedValue('anchor diff');
      const buildLocalRepoTargetSpy = jest.spyOn(command as any, 'buildLocalRepoTarget');

      await command.run([], { repos: ['anchor', contextDir], silent: true });

      expect(buildLocalRepoTargetSpy).toHaveBeenCalledTimes(1);
      await expect(buildLocalRepoTargetSpy.mock.results[0].value).resolves.toEqual(
        expect.objectContaining({ repoCount: 1, repoDir: '/mock/anchor' })
      );
      expect(reviewAnchorRepoSpy).toHaveBeenCalledTimes(1);
      expect(reviewAnchorRepoSpy).toHaveBeenCalledWith('/mock/anchor');
      expect(reviewStageService.reviewDiff).toHaveBeenCalledWith(
        'anchor diff',
        expect.objectContaining({
          repoDir: '/mock/anchor',
          contextRepoDirs: [fs.realpathSync(contextDir)],
        })
      );
    });

    it('passes a repo-scoped latest UI evidence directory when no ticket is given', async () => {
      const { command, reviewStageService } = await buildCommand();
      jest.spyOn(command as any, 'reviewAnchorRepo').mockResolvedValue('anchor diff');

      await command.run([], { repos: ['anchor'], silent: true });

      expect(reviewStageService.reviewDiff).toHaveBeenCalledWith(
        'anchor diff',
        expect.objectContaining({ uiEvidenceDir: expect.stringMatching(/anchor[\\/]review-evidence[\\/]latest$/) })
      );
    });

    it('parses --verify-ui from the command line as true', async () => {
      const { command } = await buildCommand();
      expect(command.parseVerifyUi()).toBe(true);
    });

    it('forwards --verify-ui to the review stage as verifyUi true', async () => {
      const { command, reviewStageService } = await buildCommand();
      jest.spyOn(command as any, 'reviewAnchorRepo').mockResolvedValue('anchor diff');

      await command.run([], { repos: ['anchor'], silent: true, verifyUi: command.parseVerifyUi() });

      expect(reviewStageService.reviewDiff).toHaveBeenCalledTimes(1);
      expect(reviewStageService.reviewDiff.mock.calls[0][1].verifyUi).toBe(true);
    });

    it('leaves verifyUi undefined for the review stage when the flag is absent', async () => {
      const { command, reviewStageService } = await buildCommand();
      jest.spyOn(command as any, 'reviewAnchorRepo').mockResolvedValue('anchor diff');

      await command.run([], { repos: ['anchor'], silent: true });

      expect(reviewStageService.reviewDiff).toHaveBeenCalledTimes(1);
      expect(reviewStageService.reviewDiff.mock.calls[0][1].verifyUi).toBeUndefined();
    });

    describe('--verify-ui note', () => {
      const verifyUiLines = (mockOnProgress: jest.Mock): string[] =>
        mockOnProgress.mock.calls.map(([line]) => String(line)).filter(line => line.includes('[ui-verification] skipped'));

      it('explains the skip for a target without a local working tree', async () => {
        const { command } = await buildCommand();
        const mockOnProgress = jest.fn();

        (command as any).noteIgnoredVerifyUi({ title: 'T', diff: 'diff', context: 'ctx' }, { verifyUi: true }, mockOnProgress);

        expect(mockOnProgress).toHaveBeenCalled();
        const lines = verifyUiLines(mockOnProgress);
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain('no local working tree for this target');
      });

      it.each([
        ['a local target', { title: 'T', diff: 'diff', context: 'ctx', uiEvidenceDir: '/tmp/evidence' }, true],
        ['a PR diff target without the flag', { title: 'T', diff: 'diff', context: 'ctx' }, undefined],
      ])('stays silent about --verify-ui for %s', async (_name, target, verifyUi) => {
        const { command } = await buildCommand();
        const mockOnProgress = jest.fn();

        (command as any).noteIgnoredVerifyUi(target, { verifyUi }, mockOnProgress);

        expect(verifyUiLines(mockOnProgress)).toHaveLength(0);
      });

      it('prints the skip line when config enables UI verification without the flag', async () => {
        const { command, reviewStageService } = await buildCommand();
        reviewStageService.isUiVerificationEnabled.mockReturnValue(true);
        const mockOnProgress = jest.fn();

        const report = (command as any).noteIgnoredVerifyUi(
          { title: 'T', diff: 'diff', context: 'ctx', uiSkipReason: 'local branch a is not the PR branch b' },
          {}, mockOnProgress
        );

        expect(verifyUiLines(mockOnProgress)).toEqual(['[ui-verification] skipped: local branch a is not the PR branch b']);
        expect(report).toEqual({ status: 'skipped', reason: 'local branch a is not the PR branch b' });
      });

      it('prints the PR checkout mismatch reason as the skip line', async () => {
        const { command } = await buildCommand();
        const mockOnProgress = jest.fn();

        const report = (command as any).noteIgnoredVerifyUi(
          { title: 'T', diff: 'diff', context: 'ctx', uiSkipReason: 'local branch a is not the PR branch b' },
          { verifyUi: true }, mockOnProgress
        );

        expect(mockOnProgress).toHaveBeenCalledTimes(1);
        expect(mockOnProgress.mock.calls[0][0]).toBe(
          '[ui-verification] skipped: local branch a is not the PR branch b'
        );
        expect(report).toEqual({ status: 'skipped', reason: 'local branch a is not the PR branch b' });
      });

      it('prints the note through reviewSingleTarget for a PR diff target', async () => {
        const { command, reviewStageService } = await buildCommand();
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);

        await (command as any).reviewSingleTarget({ title: 'T', diff: 'diff', context: 'ctx' }, null, { verifyUi: true });

        expect(reviewStageService.reviewDiff).toHaveBeenCalledTimes(1);
        expect(logSpy.mock.calls.some(([line]) => String(line).includes('[ui-verification] skipped'))).toBe(true);
      });
    });

    it('treats a repeated anchor as no context', async () => {
      const { command, reviewStageService } = await buildCommand();
      jest.spyOn(command as any, 'reviewAnchorRepo').mockResolvedValue('anchor diff');

      await command.run([], { repos: [contextDir, contextDir], silent: true });

      expect(reviewStageService.reviewDiff).toHaveBeenCalledWith(
        'anchor diff', expect.objectContaining({ contextRepoDirs: [] })
      );
    });
  });

  describe('repeated repositories', () => {
    it('hands the workflow a single-entry repos list for a repeated anchor', async () => {
      const { command } = await buildCommand();
      const workflowSpy = jest.spyOn(command as any, 'executeReviewWorkflow').mockResolvedValue(undefined);
      const repeatedAnchor = '/mock/anchor';

      await command.run([], { repos: [repeatedAnchor, repeatedAnchor], silent: true });

      expect(workflowSpy).toHaveBeenCalledTimes(1);
      const [, repoInputs, options] = workflowSpy.mock.calls[0] as unknown as [
        unknown, string[], { repos: string[]; contextRepoDirs: string[] }
      ];
      expect(repoInputs).toEqual([repeatedAnchor]);
      expect(options.repos).toEqual([repeatedAnchor]);
      expect(options.contextRepoDirs).toEqual([]);
    });
  });

  describe('package manager guard', () => {
    const mockEnsure = ensurePackageManagerAvailable as jest.Mock;

    it.each([true, false])('runs once for the anchor repo, even when repeated, with silent %s', async silent => {
      const { command } = await buildCommand();
      jest.spyOn(command as any, 'reviewAnchorRepo').mockResolvedValue('anchor diff');
      jest.spyOn(console, 'log').mockImplementation(() => undefined);

      await command.run([], { repos: ['anchor', 'anchor'], silent });

      expect(mockEnsure.mock.calls).toHaveLength(1);
      expect(mockEnsure.mock.calls[0][0]).toEqual({ repoDir: '/mock/anchor', silent, presenter: expect.anything() });
    });

    it('does not run in dry-run', async () => {
      const { command } = await buildCommand();
      jest.spyOn(command as any, 'reviewAnchorRepo').mockResolvedValue('anchor diff');
      jest.spyOn(console, 'log').mockImplementation(() => undefined);

      await command.run([], { repos: ['anchor'], dryRun: true });

      expect(mockEnsure.mock.calls).toHaveLength(0);
    });
  });

  describe('--sonar-only', () => {
    it('parses the flag as true', async () => {
      const { command } = await buildCommand();
      expect(command.parseSonarOnly()).toBe(true);
    });

    it('rejects PR sources and review-only options', async () => {
      const { command } = await buildCommand();
      const validate = (source: string | undefined, options: any): void =>
        (command as any).validateReviewInputs(source, { sonarOnly: true, ...options });

      expect(() => validate('https://example.com/pull/1', {})).toThrow('local repositories only');
      expect(() => validate(undefined, { comment: true })).toThrow('--comment');
      expect(() => validate(undefined, { figma: [] })).toThrow('--figma');
      expect(() => validate(undefined, { criteria: 'criteria.md' })).toThrow('--criteria');
      expect(() => validate(undefined, { replaceCriteria: 'criteria.md' })).toThrow('--replace-criteria');
      expect(() => validate(undefined, {
        comment: true, figma: [], criteria: 'a.md', replaceCriteria: 'b.md',
      })).toThrow('--comment, --figma, --criteria, --replace-criteria');
    });

    it('forces Sonar and skips the review pipeline', async () => {
      const { command, reviewStageService, sonarStageService } = await buildCommand();
      sonarStageService.scanIfEnabled.mockResolvedValue({
        status: 'findings', findingsText: 'Rule hit', steps: [],
      });
      const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation();

      await command.run([], {
        sonarOnly: true, ticketKey: 'PROJ-575', sessionId: '96997168-a6fb-4e0e-8f0a-80e0d5f5ca78', silent: true,
      });

      expect(sonarStageService.scanIfEnabled).toHaveBeenCalledWith(expect.objectContaining({
        force: true, ticketKey: 'PROJ-575', providerSessionId: '96997168-a6fb-4e0e-8f0a-80e0d5f5ca78', allowPrompt: true,
      }));
      expect(reviewStageService.reviewDiff).toHaveBeenCalledTimes(0);
      expect(consoleLogSpy).toHaveBeenCalledWith('Rule hit');
    });

    it('creates the repo-scoped artifact directory before writing sonar-only filename output', async () => {
      const { command, sonarStageService } = await buildCommand();
      sonarStageService.scanIfEnabled.mockResolvedValue({
        status: 'findings', findingsText: 'Rule hit', steps: [],
      });
      const mkdirSyncSpy = jest.spyOn(require('fs'), 'mkdirSync').mockImplementation(() => undefined);
      const writeFileSyncSpy = jest.spyOn(require('fs'), 'writeFileSync').mockImplementation(() => undefined);
      jest.spyOn(console, 'log').mockImplementation();

      await command.run([], { sonarOnly: true, output: 'sonar-findings.txt', silent: true });

      const outputPath = path.join(wfHome, cwdBase, 'sonar-findings.txt');
      expect(mkdirSyncSpy).toHaveBeenCalledWith(path.dirname(outputPath), { recursive: true });
      expect(writeFileSyncSpy).toHaveBeenCalledWith(outputPath, expect.stringContaining('Rule hit'));
    });

    it('scans the anchor repository only and ignores context repositories', async () => {
      const { command, sonarStageService } = await buildCommand();
      sonarStageService.scanIfEnabled.mockResolvedValue({ status: 'clean', steps: [] });
      const contextDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sonar-context-'));

      await command.run([], { sonarOnly: true, repos: ['a', contextDir] });

      expect(sonarStageService.scanIfEnabled).toHaveBeenCalledTimes(1);
      expect(sonarStageService.scanIfEnabled).toHaveBeenCalledWith(expect.objectContaining({ repoDir: '/mock/a' }));
      fs.rmSync(contextDir, { recursive: true, force: true });
    });

    it('propagates scan failures to ErrorHandler without containment warning', async () => {
      const { command, sonarStageService } = await buildCommand();
      const sonarError = new ConfigurationError('SonarQube CLI not found.');
      sonarStageService.scanIfEnabled.mockRejectedValue(sonarError);
      const handleSpy = jest.spyOn(ErrorHandler, 'handle').mockImplementation(() => undefined as never);
      const loggerWarnSpy = jest.spyOn((command as any).logger, 'warn');

      await command.run([], { sonarOnly: true });

      expect(handleSpy).toHaveBeenCalledWith(sonarError);
      expect(loggerWarnSpy).toHaveBeenCalledTimes(0);
    });

    it('uses the sonar-only dry-run preview without scanning', async () => {
      const { command, sonarStageService, dryRunPreview } = await buildCommand();

      await command.run([], { sonarOnly: true, dryRun: true, output: 'sonar.txt' });

      expect(dryRunPreview.showHeader).toHaveBeenCalledWith('issue:review', expect.stringContaining('sonar-only'));
      expect(dryRunPreview.previewFileWrite).toHaveBeenCalled();
      expect(dryRunPreview.showValidationResult).toHaveBeenCalled();
      expect(sonarStageService.scanIfEnabled).toHaveBeenCalledTimes(0);
    });
  });

  describe('resolveFigmaResultForTarget', () => {
    it('passes overrideLinks when options.figma has URLs', async () => {
      const { command } = await buildCommand();
      const figmaStageService = (command as any).figmaStageService as { resolveIfEnabled: jest.Mock };
      figmaStageService.resolveIfEnabled.mockResolvedValue(undefined);

      await (command as any).resolveFigmaResultForTarget(
        { repoDir: '/tmp/repo' },
        { figma: ['https://figma.com/design/A/F?node-id=1-1'] }
      );

      expect(figmaStageService.resolveIfEnabled).toHaveBeenCalledWith(
        expect.objectContaining({
          overrideLinks: ['https://figma.com/design/A/F?node-id=1-1'],
          force: true,
        })
      );
    });
  });

  describe('parseFormat', () => {
    it('accepts json|md|yaml|yml', async () => {
      const { command } = await buildCommand();

      expect(command.parseFormat('json')).toBe('json');
      expect(command.parseFormat('md')).toBe('md');
      expect(command.parseFormat('yaml')).toBe('yaml');
      expect(command.parseFormat('yml')).toBe('yml');
    });

    it('rejects xml and text', async () => {
      const { command } = await buildCommand();

      expect(() => command.parseFormat('xml')).toThrow('Invalid format');
      expect(() => command.parseFormat('text')).toThrow('Invalid format');
    });
  });

  describe('repos directory resolution', () => {
    let reposDir: string;
    let cwdSpy: jest.SpyInstance;

    beforeEach(() => {
      reposDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-review-repos-'));
      fs.mkdirSync(path.join(reposDir, 'only-in-repos-dir'));
      cwdSpy = jest.spyOn(process, 'cwd').mockReturnValue('/nonexistent/work/app');
      withEnv({ WF_REPOS_DIR: reposDir });
    });

    afterEach(() => {
      restoreEnv();
      cwdSpy.mockRestore();
      fs.rmSync(reposDir, { recursive: true, force: true });
    });

    it('treats a repo that exists only under WF_REPOS_DIR as locally resolvable', async () => {
      const { command } = await buildCommand();

      expect((command as any).canResolveRepoLocally('only-in-repos-dir')).toBe(true);
      expect((command as any).canResolveRepoLocally('missing-repo')).toBe(false);
    });

    it('treats a workspace/repo token as resolvable through its second segment', async () => {
      const { command } = await buildCommand();

      expect((command as any).canResolveRepoLocally('workspace/only-in-repos-dir')).toBe(true);
    });

    it('uses the repos-dir checkout as the ticket-mode output base directory', async () => {
      const { command } = await buildCommand();

      expect((command as any).resolveOutputBaseDir(true, ['only-in-repos-dir'])).toBe(
        path.join(reposDir, 'only-in-repos-dir')
      );
    });

    it('falls back to cwd as the ticket-mode output base directory when no repo resolves', async () => {
      const { command } = await buildCommand();

      expect((command as any).resolveOutputBaseDir(true, ['missing-repo'])).toBe('/nonexistent/work/app');
    });
  });

  describe('parseRepos', () => {
    it('returns trimmed repo values from variadic option input', async () => {
      const { command } = await buildCommand();

      expect(command.parseRepos([' repo-a ', 'workspace/repo-b', ''] as any)).toEqual(['repo-a', 'workspace/repo-b']);
    });
  });

  describe('--replace-criteria file parsing', () => {
    const criteriaPath = '/abs/fe-review-criteria.md';
    const criteriaContent = [
      '# Front-end review criteria',
      '',
      '## Design fidelity',
      '',
      '- Compare the implementation against the Figma frame visually, not token-by-token: correct',
      '  colour tokens can still land in the wrong order, direction, or angle. Check colours,',
      '  gradients/stripe direction, spacing, and typography scale against the frame.',
      '- Check the mobile frames separately.',
      '',
      '## Accessibility',
      '',
      '- Chase browser console accessibility warnings to resolution.',
      '',
    ].join('\n');

    const mockCriteriaFile = () => {
      const realExistsSync = jest.requireActual<typeof import('fs')>('fs').existsSync;
      const realReadFileSync = jest.requireActual<typeof import('fs')>('fs').readFileSync;
      jest.spyOn(require('fs'), 'existsSync').mockImplementation((p: any) => {
        return String(p) === criteriaPath ? true : realExistsSync(p);
      });
      jest.spyOn(require('fs'), 'readFileSync').mockImplementation((p: any, ...args: any[]) => {
        return String(p) === criteriaPath ? criteriaContent : realReadFileSync(p, ...args);
      });
    };

    it('reconstructs wrapped bullets under their section instead of fragmenting them', async () => {
      const { command, reviewStageService } = await buildCommand();
      jest.spyOn(command as any, 'reviewAnchorRepo').mockResolvedValue('diff content');
      mockCriteriaFile();

      await command.run([], { replaceCriteria: criteriaPath });

      expect(reviewStageService.reviewDiff).toHaveBeenCalledWith(
        'diff content',
        expect.objectContaining({
          replaceCriteria: true,
          extraCriteria: expect.arrayContaining([
            'Design fidelity: Compare the implementation against the Figma frame visually, not token-by-token: correct colour tokens can still land in the wrong order, direction, or angle. Check colours, gradients/stripe direction, spacing, and typography scale against the frame.',
            'Design fidelity: Check the mobile frames separately.',
            'Accessibility: Chase browser console accessibility warnings to resolution.',
          ]),
        })
      );
      const { extraCriteria } = reviewStageService.reviewDiff.mock.calls[0][1];
      expect(extraCriteria).not.toContain('colour tokens can still land in the wrong order, direction, or angle. Check colours,');
      expect(extraCriteria).not.toContain('# Front-end review criteria');
    });
  });

  describe('ticket-driven review', () => {
    beforeEach(() => {
      jest.spyOn(require('fs'), 'existsSync').mockReturnValue(false);
      jest.spyOn(require('fs'), 'mkdirSync').mockImplementation(() => undefined);
      jest.spyOn(require('fs'), 'writeFileSync').mockImplementation(() => undefined);
    });

    it('skips AI review when cached review artifact exists for ticket key', async () => {
      const { command, reviewStageService, adapters } = await buildCommand();
      const existsSyncSpy = jest.spyOn(require('fs'), 'existsSync').mockImplementation((targetPath: string) => {
        return targetPath === reviewArtifactPath;
      });
      const readFileSyncSpy = jest
        .spyOn(require('fs'), 'readFileSync')
        .mockReturnValue('# Cached review\n\nAlready reviewed.');
      const reviewPullRequestSpy = jest.spyOn(command as any, 'reviewPullRequest');
      const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation();
      adapters.bitbucketAdapter.findPullRequestsByTicketKey.mockResolvedValue([
        'https://bitbucket.org/workspace/repo/pull-requests/160',
      ]);
      adapters.bitbucketAdapter.getPullRequestDiff.mockResolvedValue('diff 160');

      await command.run([], { ticketKey: 'PROJ-575', repos: ['repo'] });

      expect(existsSyncSpy).toHaveBeenCalledWith(reviewArtifactPath);
      expect(readFileSyncSpy).not.toHaveBeenCalled();
      expect(adapters.bitbucketAdapter.findPullRequestsByTicketKey).not.toHaveBeenCalled();
      expect(reviewPullRequestSpy).not.toHaveBeenCalled();
      expect(reviewStageService.reviewDiff).not.toHaveBeenCalled();
      expect(consoleLogSpy).toHaveBeenCalledWith(`  Review artifact exists: ${reviewArtifactPath}`);
      expect(consoleLogSpy).toHaveBeenCalledWith('  Use --force to regenerate.\n');
    });

    it('uses the cached review artifact without fetching the ticket', async () => {
      const { command, reviewStageService, adapters } = await buildCommand();

      jest.spyOn(require('fs'), 'existsSync').mockImplementation((targetPath: string) => {
        return targetPath === reviewArtifactPath;
      });
      const realReadFileSync = jest.requireActual<typeof import('fs')>('fs').readFileSync;
      jest.spyOn(require('fs'), 'readFileSync').mockImplementation((p: any, ...args: any[]) => {
        if (String(p) === reviewArtifactPath) return '# Cached review\n\nAlready reviewed.';
        return realReadFileSync(p, ...args);
      });
      adapters.jiraAdapter.getTicket.mockRejectedValue(new Error('ticket lookup should be skipped'));
      const handleSpy = jest.spyOn(ErrorHandler, 'handle').mockImplementation(() => undefined as never);

      await command.run([], { ticketKey: 'PROJ-575', repos: ['repo'] });

      expect(adapters.jiraAdapter.getTicket).not.toHaveBeenCalled();
      expect(reviewStageService.reviewDiff).not.toHaveBeenCalled();
      expect(handleSpy).not.toHaveBeenCalled();
    });

    it('runs AI review with --force even when cached artifact exists', async () => {
      const { command, reviewStageService, adapters } = await buildCommand();

      jest.spyOn(require('fs'), 'existsSync').mockImplementation((targetPath: string) => {
        return targetPath === reviewArtifactPath;
      });
      const loggerInfoSpy = jest.spyOn((command as any).logger, 'info');
      adapters.bitbucketAdapter.findPullRequestsByTicketKey.mockResolvedValue([
        'https://bitbucket.org/workspace/repo/pull-requests/160',
      ]);
      adapters.bitbucketAdapter.getPullRequestDiff.mockResolvedValue('diff 160');

      await command.run([], { ticketKey: 'PROJ-575', repos: ['repo'], force: true });

      expect(loggerInfoSpy).toHaveBeenCalledWith('Forcing recreation of review artifact...');
      expect(reviewStageService.reviewDiff).toHaveBeenCalledWith(
        'diff 160',
        expect.objectContaining({
          context: expect.stringContaining('ticket PROJ-575'),
        })
      );
    });

    it.each([
      [[], '/wf/app/jira/PROJ-575-review.md', '/wf/app/jira/PROJ-575-review-evidence'],
      [['/mock/other'], '/wf/app/jira/PROJ-575-review.md', '/wf/app/jira/PROJ-575-anchor-review-evidence'],
    ])('derives the ticket UI evidence directory with siblings %j', async (siblingRepoDirs, reviewPath, expected) => {
      const { command } = await buildCommand();
      const target = { title: 't', diff: 'd', context: 'c', repoDir: '/mock/anchor' };

      const stamped = await (command as any).withUiEvidenceDir(target, reviewPath, siblingRepoDirs);

      expect(stamped.uiEvidenceDir).toBe(expected);
    });

    it('leaves the UI evidence directory unset for a target without a local repository', async () => {
      const { command } = await buildCommand();

      const stamped = await (command as any).withUiEvidenceDir({ title: 't', diff: 'd', context: 'c' }, '/wf/a-review.md', []);

      expect(stamped.uiEvidenceDir).toBeUndefined();
    });

    describe('pull request targets', () => {
      const prUrl = 'https://bitbucket.org/workspace/repo/pull-requests/160';
      const prTarget = { title: 't', diff: 'd', context: 'c', repoDir: '/mock/anchor', commentRef: prUrl };

      it('stamps the UI evidence directory when the local checkout matches the pull request', async () => {
        const { command, adapters } = await buildCommand();
        adapters.bitbucketAdapter.getPullRequestBranches = jest
          .fn()
          .mockResolvedValue({ sourceBranch: 'feature/x', destinationBranch: 'main' });

        (command as any).gitService.getChangedFilesSince.mockResolvedValue(['src/a.ts']);
        const matchingTarget = { ...prTarget, diff: 'diff --git a/src/a.ts b/src/a.ts\n+x' };

        const stamped = await (command as any).withUiEvidenceDir(matchingTarget, '/wf/a-review.md', []);

        expect(stamped.uiEvidenceDir).toBeDefined();
        expect(stamped.uiSkipReason).toBeUndefined();
        expect(adapters.bitbucketAdapter.getPullRequestBranches).toHaveBeenCalledTimes(1);
        expect(adapters.bitbucketAdapter.getPullRequestBranches.mock.calls[0][0]).toBe(prUrl);
      });

      it('skips with the branch mismatch reason and passes the PR reference to the tracker', async () => {
        const { command, adapters } = await buildCommand();
        adapters.bitbucketAdapter.getPullRequestBranches = jest
          .fn()
          .mockResolvedValue({ sourceBranch: 'feature/other', destinationBranch: 'main' });

        const stamped = await (command as any).withUiEvidenceDir(prTarget, '/wf/a-review.md', []);

        expect(stamped.uiEvidenceDir).toBeUndefined();
        expect(stamped.uiSkipReason).toBe('local branch feature/x is not the PR branch feature/other');
        const mockOnProgress = jest.fn();
        (command as any).noteIgnoredVerifyUi(stamped, { verifyUi: true }, mockOnProgress);
        expect(mockOnProgress.mock.calls[0][0]).toContain('local branch feature/x is not the PR branch feature/other');
        expect(adapters.bitbucketAdapter.getPullRequestBranches).toHaveBeenCalledTimes(1);
        expect(adapters.bitbucketAdapter.getPullRequestBranches.mock.calls[0][0]).toBe(prUrl);
      });

      it('skips with a reason naming the tracker when it cannot report PR branches', async () => {
        const { command } = await buildCommand();

        const stamped = await (command as any).withUiEvidenceDir(prTarget, '/wf/a-review.md', []);

        expect(stamped.uiEvidenceDir).toBeUndefined();
        expect(stamped.uiSkipReason).toBe('bitbucket tracker cannot report PR branches');
      });

      it('drops an existing UI evidence directory when the checkout does not match', async () => {
        const { command } = await buildCommand();

        const stamped = await (command as any).withUiEvidenceDir(
          { ...prTarget, uiEvidenceDir: '/old/evidence' }, '/wf/a-review.md', []
        );

        expect(stamped).not.toHaveProperty('uiEvidenceDir');
        expect(stamped.uiSkipReason).toBe('bitbucket tracker cannot report PR branches');
      });

      it('does not check a target that only names an adapter', async () => {
        const { command, adapters } = await buildCommand();
        adapters.bitbucketAdapter.getPullRequestBranches = jest.fn();

        const stamped = await (command as any).withUiEvidenceDir(
          { title: 't', diff: 'd', context: 'c', repoDir: '/mock/anchor', adapterName: 'bitbucket' },
          '/wf/a-review.md', []
        );

        expect(stamped.uiEvidenceDir).toBeDefined();
        expect(adapters.bitbucketAdapter.getPullRequestBranches).not.toHaveBeenCalled();
      });

      it.each([
        ['off', false, 0],
        ['on', true, 1],
      ])('looks up the PR branches only when UI verification is %s', async (_name, enabled, expectedCalls) => {
        const { command, adapters, reviewStageService } = await buildCommand();
        reviewStageService.isUiVerificationEnabled.mockReturnValue(enabled);
        adapters.bitbucketAdapter.getPullRequestBranches = jest
          .fn()
          .mockResolvedValue({ sourceBranch: 'feature/x', destinationBranch: 'main' });

        await (command as any).selectReviewableTargets({ targets: [prTarget], reviewPath: '/wf/a-review.md' }, {});

        expect(adapters.bitbucketAdapter.getPullRequestBranches).toHaveBeenCalledTimes(expectedCalls);
        expect(reviewStageService.isUiVerificationEnabled).toHaveBeenCalledWith(undefined);
      });

      it('leaves a pull request target without a local repository untouched', async () => {
        const { command } = await buildCommand();

        const stamped = await (command as any).withUiEvidenceDir(
          { ...prTarget, repoDir: undefined }, '/wf/a-review.md', []
        );

        expect(stamped.uiEvidenceDir).toBeUndefined();
      });
    });

    it('does not pass a UI evidence directory when reviewing a discovered pull request', async () => {
      const { command, reviewStageService, adapters } = await buildCommand();
      jest.spyOn(command as any, 'reviewAnchorRepo').mockResolvedValue('local diff');
      adapters.bitbucketAdapter.findPullRequestsByTicketKey.mockResolvedValue([
        'https://bitbucket.org/workspace/repo/pull-requests/160',
      ]);
      adapters.bitbucketAdapter.getPullRequestDiff.mockResolvedValue('diff 160');

      await command.run([], { ticketKey: 'PROJ-575', repos: ['repo'] });

      expect(reviewStageService.reviewDiff).toHaveBeenCalledTimes(1);
      expect(reviewStageService.reviewDiff.mock.calls[0][1].uiEvidenceDir).toBeUndefined();
    });

    it('reviews open pull request diffs instead of local changes when PRs are discovered', async () => {
      const { command, reviewStageService, adapters } = await buildCommand();
      const reviewAnchorRepoSpy = jest.spyOn(command as any, 'reviewAnchorRepo').mockResolvedValue('local diff');

      adapters.bitbucketAdapter.findPullRequestsByTicketKey.mockResolvedValue([
        'https://bitbucket.org/workspace/repo/pull-requests/161',
        'https://bitbucket.org/workspace/repo/pull-requests/160',
      ]);
      adapters.bitbucketAdapter.getPullRequestDiff.mockImplementation(async (url: string) =>
        url.includes('/160') ? 'diff 160' : 'diff 161'
      );

      await command.run([], { ticketKey: 'PROJ-575', repos: ['repo'] });

      expect(reviewAnchorRepoSpy).not.toHaveBeenCalled();
      expect(reviewStageService.reviewDiff).toHaveBeenNthCalledWith(
        1,
        'diff 160',
        expect.objectContaining({
          context: expect.stringContaining('ticket PROJ-575'),
        })
      );
      expect(reviewStageService.reviewDiff).toHaveBeenNthCalledWith(
        2,
        'diff 161',
        expect.objectContaining({
          context: expect.stringContaining('pull request: https://bitbucket.org/workspace/repo/pull-requests/161'),
        })
      );
    });

    it('passes progress lines through to console without adding extra indent', async () => {
      const { command, reviewStageService, adapters } = await buildCommand();
      const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation();

      reviewStageService.reviewDiff.mockImplementation(
        (_diff: string, opts: { onProgress?: (line: string) => void }) => {
          opts.onProgress?.('  [claude-cli] Analyzing...');
          return Promise.resolve({ review: mockReview });
        }
      );
      adapters.bitbucketAdapter.findPullRequestsByTicketKey.mockResolvedValue([
        'https://bitbucket.org/workspace/repo/pull-requests/160',
      ]);
      adapters.bitbucketAdapter.getPullRequestDiff.mockResolvedValue('diff 160');

      await command.run([], { ticketKey: 'PROJ-575', repos: ['repo'], force: true });

      expect(consoleLogSpy).toHaveBeenCalledWith('  [claude-cli] Analyzing...');
      expect(consoleLogSpy).not.toHaveBeenCalledWith('    [claude-cli] Analyzing...');
    });

    it('delegates sonar scanning to SonarStageService with correct field mapping', async () => {
      const { command, sonarStageService } = await buildCommand();
      sonarStageService.scanIfEnabled.mockResolvedValue({ status: 'clean', steps: [] });
      const target = { repoDir: '/tmp/repo', diff: '', title: '', context: '' } as any;
      const onProgress = jest.fn();

      await (command as any).resolveSonarResultForTarget(
        target, { sonar: true, ticketKey: 'PROJ-1', sessionId: 'sess-1' }, onProgress,
      );

      expect(sonarStageService.scanIfEnabled).toHaveBeenCalledWith(
        expect.objectContaining({ force: true, ticketKey: 'PROJ-1', providerSessionId: 'sess-1', allowPrompt: true }),
      );
    });

    it('passes trackerName: undefined to scanIfEnabled when getAdapter throws', async () => {
      const { command, sonarStageService } = await buildCommand();
      sonarStageService.scanIfEnabled.mockResolvedValue(undefined);

      await (command as any).resolveSonarResultForTarget(
        { repoDir: '/tmp/repo' } as any,
        { sonar: true, tracker: 'nonexistent-adapter' },
        jest.fn(),
      );

      expect(sonarStageService.scanIfEnabled).toHaveBeenCalledWith(
        expect.objectContaining({ trackerName: undefined }),
      );
    });

    it.each([
      ['ConfigurationError', new ConfigurationError('SonarQube CLI not found.')],
      ['ExecutionError', new ExecutionError('SonarQube analyze exited with code 2.')],
    ])('continues the batch when one target hits a %s from the SonarQube CLI', async (_name, sonarError) => {
      const { command, reviewStageService, sonarStageService } = await buildCommand();
      sonarStageService.scanIfEnabled.mockRejectedValueOnce(sonarError).mockResolvedValueOnce({ status: 'clean', steps: [] });
      const loggerWarnSpy = jest.spyOn((command as any).logger, 'warn');
      const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation();
      (reviewStageService as any).reviewDiff = jest.fn().mockResolvedValue({ review: mockReview });

      const targets = [
        { title: 'PR #1', diff: 'diff-1', context: 'ctx-1', repoDir: '/tmp/repo' },
        { title: 'PR #2', diff: 'diff-2', context: 'ctx-2', repoDir: '/tmp/repo' },
      ];

      const reviewed = await (command as any).executeReviews(targets, null, { sonar: true });

      expect(reviewed).toHaveLength(2);
      expect(loggerWarnSpy).toHaveBeenCalledWith(expect.stringContaining('continuing without SonarQube findings for PR #1'));
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('continuing review for PR #1 without Sonar findings'));
    });

    it('threads Sonar findings into reviewDiff context for a target', async () => {
      const { command, reviewStageService, sonarStageService } = await buildCommand();
      sonarStageService.scanIfEnabled.mockResolvedValue({
        status: 'findings',
        findingsText: 'SonarQube analyze findings:\nRule hit',
        steps: [{ step: 'analyze', status: 'findings', exitCode: 51, output: 'Rule hit' }],
      });
      reviewStageService.reviewDiff.mockResolvedValue({ review: mockReview });

      await (command as any).reviewSingleTarget(
        { title: 'PR #1', diff: 'diff-1', context: 'ctx-1', repoDir: '/tmp/repo' },
        null,
        { sonar: true }
      );

      expect(reviewStageService.reviewDiff).toHaveBeenCalledWith(
        'diff-1',
        expect.objectContaining({
          additionalContextSections: ['SonarQube analyze findings:\nRule hit'],
        })
      );
    });

    it('does not contain non-sonar errors raised while resolving sonar output', async () => {
      const { command, sonarStageService } = await buildCommand();
      const unrelatedError = new Error('unexpected failure');
      sonarStageService.scanIfEnabled.mockRejectedValue(unrelatedError);

      const targets = [{ title: 'PR #1', diff: 'diff-1', context: 'ctx-1', repoDir: '/tmp/repo' }];

      await expect((command as any).executeReviews(targets, null, { sonar: true })).rejects.toThrow(unrelatedError);
    });

    it.each([
      ['ConfigurationError', new ConfigurationError('Missing API key for provider anthropic.')],
      ['ExecutionError', new ExecutionError('AI provider request failed.')],
    ])(
      'does not mislabel a %s thrown by reviewDiff (not sonar) as a SonarQube CLI error',
      async (_name, aiProviderError) => {
        const { command, reviewStageService, sonarStageService } = await buildCommand();
        sonarStageService.scanIfEnabled.mockResolvedValue({ status: 'clean', steps: [] });
        (reviewStageService as any).reviewDiff = jest.fn().mockRejectedValue(aiProviderError);

        const targets = [{ title: 'PR #1', diff: 'diff-1', context: 'ctx-1', repoDir: '/tmp/repo' }];

        await expect(
          (command as any).executeReviews(targets, null, { sonar: true })
        ).rejects.toThrow(aiProviderError);
      }
    );

    it('uses the current repo name as a discovery hint when --repos is omitted', async () => {
      const { command, adapters } = await buildCommand();
      const handleSpy = jest.spyOn(ErrorHandler, 'handle').mockImplementation(() => undefined as never);
      const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation();
      adapters.bitbucketAdapter.findPullRequestsByTicketKey.mockResolvedValue([]);
      adapters.githubAdapter.findPullRequestsByTicketKey.mockResolvedValue([]);
      setNonInteractiveSession();

      await command.run([], { ticketKey: 'PROJ-575' });

      expect(adapters.bitbucketAdapter.findPullRequestsByTicketKey).toHaveBeenCalledWith(
        'PROJ-575',
        path.basename(process.cwd())
      );
      expect(handleSpy).not.toHaveBeenCalled();
      expect(consoleLogSpy).toHaveBeenCalledWith('⚠ Non-interactive session; returning without local review');
    });

    it('does not warn about cwd fallback when remote ticket PR review succeeds without a local checkout', async () => {
      const { command, adapters } = await buildCommand();
      const resolveRepoBasePathMock = resolveRepoBasePath as jest.MockedFunction<typeof resolveRepoBasePath>;

      resolveRepoBasePathMock.mockImplementation((repo?: string) => {
        if (repo === 'repo-a') return process.cwd();
        return repo ? path.join('/mock', repo) : '/mock/repo';
      });
      adapters.bitbucketAdapter.findPullRequestsByTicketKey.mockResolvedValue([
        'https://bitbucket.org/workspace/repo/pull-requests/43',
      ]);
      adapters.bitbucketAdapter.getPullRequestDiff.mockResolvedValue('diff 43');

      await command.run([], { ticketKey: 'PROJ-575', repos: ['repo-a'] });

      expect(resolveRepoBasePathMock).not.toHaveBeenCalledWith('repo-a');
    });

    it('fails hard when ticket lookup does not succeed', async () => {
      const { command, adapters } = await buildCommand();
      const handleSpy = jest.spyOn(ErrorHandler, 'handle').mockImplementation(() => undefined as never);

      adapters.jiraAdapter.getTicket.mockRejectedValue(new Error('boom'));

      await command.run([], { ticketKey: 'PROJ-575' });

      expect(handleSpy).toHaveBeenCalledWith(expect.objectContaining({ message: 'boom' }));
    });

    it('prompts for local review when no pull request is found', async () => {
      const { command, reviewStageService, adapters, promptMock } = await buildCommand();
      const reviewAnchorRepoSpy = jest.spyOn(command as any, 'reviewAnchorRepo').mockResolvedValue('local diff');
      jest.spyOn(command as any, 'canResolveRepoLocally').mockReturnValue(true);

      adapters.bitbucketAdapter.findPullRequestsByTicketKey.mockResolvedValue([]);
      adapters.githubAdapter.findPullRequestsByTicketKey.mockResolvedValue([]);
      promptMock.mockResolvedValue('local');
      setInteractiveSession();

      await command.run([], { ticketKey: 'PROJ-575', repos: ['repo'] });

      expect(promptMock).toHaveBeenCalledTimes(2);
      expect(promptMock.mock.calls[0][0].message).toBe('No pull request was found. What would you like to do?');
      expect(reviewAnchorRepoSpy).toHaveBeenCalled();
      expect(reviewStageService.reviewDiff).toHaveBeenCalledWith(
        'local diff',
        expect.objectContaining({
          context: expect.stringContaining('repository under review'),
        })
      );
    });

    it('fails when ticket review would fall back to local changes for an unresolved repo input', async () => {
      const { command, reviewStageService, adapters, promptMock } = await buildCommand();
      const reviewAnchorRepoSpy = jest.spyOn(command as any, 'reviewAnchorRepo');
      jest.spyOn(command as any, 'canResolveRepoLocally').mockReturnValue(false);
      const handleSpy = jest.spyOn(ErrorHandler, 'handle').mockImplementation(() => undefined as never);
      const resolveRepoBasePathMock = resolveRepoBasePath as jest.MockedFunction<typeof resolveRepoBasePath>;

      resolveRepoBasePathMock.mockImplementation((repo?: string) => {
        if (repo === 'repo-a') return process.cwd();
        return repo ? path.join('/mock', repo) : '/mock/repo';
      });
      adapters.bitbucketAdapter.findPullRequestsByTicketKey.mockResolvedValue([]);
      adapters.githubAdapter.findPullRequestsByTicketKey.mockResolvedValue([]);
      setInteractiveSession();

      await command.run([], { ticketKey: 'PROJ-575', repos: ['repo-a'] });

      expect(handleSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining(
            'Repository \'repo-a\' was provided for ticket review but was not found as a local path or sibling directory.'
          ),
        })
      );
      expect(promptMock).not.toHaveBeenCalled();
      expect(reviewAnchorRepoSpy).not.toHaveBeenCalled();
      expect(reviewStageService.reviewDiff).not.toHaveBeenCalled();
    });

    it('fails with an actionable error when discovery cannot run without remote repo scope', async () => {
      const { command, reviewStageService, adapters, promptMock } = await buildCommand();
      const reviewAnchorRepoSpy = jest.spyOn(command as any, 'reviewAnchorRepo');
      const handleSpy = jest.spyOn(ErrorHandler, 'handle').mockImplementation(() => undefined as never);

      adapters.bitbucketAdapter.findPullRequestsByTicketKey.mockRejectedValue(
        new Error('No BitBucket repository specified. Provide the repository as "workspace/repo".')
      );
      adapters.githubAdapter.findPullRequestsByTicketKey.mockRejectedValue(
        new Error(
          'No GitHub repository specified and no default repository configured. Provide project as "owner/repo" or set github.defaultRepo in wf.config.*.'
        )
      );
      setInteractiveSession();

      await command.run([], { ticketKey: 'PROJ-575' });

      expect(handleSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('Pull request discovery for ticket PROJ-575 requires a repository'),
        })
      );
      expect(promptMock).not.toHaveBeenCalled();
      expect(reviewAnchorRepoSpy).not.toHaveBeenCalled();
      expect(reviewStageService.reviewDiff).not.toHaveBeenCalled();
    });

    it('fans out only across credentialed pull-request discovery adapters', async () => {
      const { command, reviewStageService, adapters, promptMock } = await buildCommand();
      const reviewAnchorRepoSpy = jest.spyOn(command as any, 'reviewAnchorRepo').mockResolvedValue('local diff');
      const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation();
      jest.spyOn(command as any, 'canResolveRepoLocally').mockReturnValue(true);

      adapters.bitbucketAdapter.findPullRequestsByTicketKey.mockResolvedValue([]);
      promptMock.mockResolvedValue('local');
      setInteractiveSession();

      await command.run([], { ticketKey: 'PROJ-575', repos: ['repo'] });

      expect(reviewAnchorRepoSpy).toHaveBeenCalled();
      expect(adapters.githubAdapter.findPullRequestsByTicketKey).toHaveBeenCalled();
      expect(reviewStageService.reviewDiff).toHaveBeenCalledWith(
        'local diff',
        expect.objectContaining({
          context: expect.stringContaining('repository under review'),
        })
      );
      expect(consoleLogSpy).not.toHaveBeenCalledWith(expect.stringContaining('PR discovery skipped for github'));
    });

    it('returns without reviewing when the fallback prompt selects return', async () => {
      const { command, reviewStageService, adapters, promptMock } = await buildCommand();
      const reviewAnchorRepoSpy = jest.spyOn(command as any, 'reviewAnchorRepo');
      jest.spyOn(command as any, 'canResolveRepoLocally').mockReturnValue(true);

      adapters.bitbucketAdapter.findPullRequestsByTicketKey.mockResolvedValue([]);
      adapters.githubAdapter.findPullRequestsByTicketKey.mockResolvedValue([]);
      promptMock.mockResolvedValue('return');
      setInteractiveSession();

      await command.run([], { ticketKey: 'PROJ-575', repos: ['repo'] });

      expect(promptMock).toHaveBeenCalledTimes(1);
      expect(promptMock.mock.calls[0][0].message).toBe('No pull request was found. What would you like to do?');
      expect(reviewAnchorRepoSpy).not.toHaveBeenCalled();
      expect(reviewStageService.reviewDiff).not.toHaveBeenCalled();
    });

    it('logs the standardized non-interactive warning before returning', async () => {
      const { command, reviewStageService, adapters, promptMock } = await buildCommand();
      const reviewAnchorRepoSpy = jest.spyOn(command as any, 'reviewAnchorRepo');
      const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation();
      jest.spyOn(command as any, 'canResolveRepoLocally').mockReturnValue(true);

      adapters.bitbucketAdapter.findPullRequestsByTicketKey.mockResolvedValue([]);
      adapters.githubAdapter.findPullRequestsByTicketKey.mockResolvedValue([]);
      setNonInteractiveSession();

      await command.run([], { ticketKey: 'PROJ-575', repos: ['repo'] });

      expect(consoleLogSpy).toHaveBeenCalledWith('⚠ Non-interactive session; returning without local review');
      expect(promptMock).not.toHaveBeenCalled();
      expect(reviewAnchorRepoSpy).not.toHaveBeenCalled();
      expect(reviewStageService.reviewDiff).not.toHaveBeenCalled();
    });

    it('posts comments to each reviewed pull request', async () => {
      const { command, adapters } = await buildCommand();

      adapters.bitbucketAdapter.findPullRequestsByTicketKey.mockResolvedValue([
        'https://bitbucket.org/workspace/repo/pull-requests/161',
        'https://bitbucket.org/workspace/repo/pull-requests/160',
      ]);
      adapters.bitbucketAdapter.getPullRequestDiff.mockImplementation(async (url: string) =>
        url.includes('/160') ? 'diff 160' : 'diff 161'
      );

      await command.run([], {
        ticketKey: 'PROJ-575',
        repos: ['repo'],
        comment: true,
      });

      expect(adapters.bitbucketAdapter.createComment).toHaveBeenCalledTimes(2);
      expect(adapters.bitbucketAdapter.createComment).toHaveBeenNthCalledWith(
        1,
        'https://bitbucket.org/workspace/repo/pull-requests/160',
        expect.stringContaining('## AI Code Review')
      );
      expect(adapters.bitbucketAdapter.createComment).toHaveBeenNthCalledWith(
        2,
        'https://bitbucket.org/workspace/repo/pull-requests/161',
        expect.stringContaining('## AI Code Review')
      );
    });

    it('saves review artifact to .wf/ after ticket-keyed review', async () => {
      const { command, adapters } = await buildCommand();
      const mkdirSyncSpy = jest.spyOn(require('fs'), 'mkdirSync').mockImplementation(() => undefined);
      const writeFileSyncSpy = jest.spyOn(require('fs'), 'writeFileSync').mockImplementation(() => undefined);

      adapters.bitbucketAdapter.findPullRequestsByTicketKey.mockResolvedValue([
        'https://bitbucket.org/workspace/repo/pull-requests/160',
      ]);
      adapters.bitbucketAdapter.getPullRequestDiff.mockResolvedValue('diff 160');

      await command.run([], { ticketKey: 'PROJ-575', repos: ['repo'] });

      expect(mkdirSyncSpy).toHaveBeenCalledWith(trackerDir, { recursive: true });
      expect(writeFileSyncSpy).toHaveBeenCalledWith(reviewArtifactPath, expect.stringContaining('Code Review Report'));
    });
  });

  describe('interactive chat session ID forwarding', () => {
    it('should forward sessionId to startChatSession when interactive chat is accepted', async () => {
      const { command, promptMock, conversationService } = await buildCommand();
      jest.spyOn(command as any, 'reviewAnchorRepo').mockResolvedValue('diff content');
      setInteractiveSession();

      promptMock.mockResolvedValueOnce('discuss')
        .mockResolvedValueOnce('exit');

      await command.run([], { sessionId: 'sess-abc-123' });

      expect(conversationService.startChatSession).toHaveBeenCalledWith(
        'mock-conv-id',
        expect.objectContaining({
          resumeProviderSessionId: 'sess-abc-123',
          stage: 'review',
        })
      );
    });

    it('loads prior stage summary and forks the session when --session-id is provided', async () => {
      const { command, reviewStageService, sessionService } = await buildCommand();
      jest.spyOn(command as any, 'reviewAnchorRepo').mockResolvedValue('diff content');
      sessionService.findByProviderSessionId.mockResolvedValue({
        stages: {
          plan: { summary: 'Plan summary from prior stage' },
        },
      });

      await command.run([], { sessionId: 'sess-abc-123' });

      expect(sessionService.findByProviderSessionId).toHaveBeenCalledWith('sess-abc-123', 'plan');
      expect(reviewStageService.reviewDiff).toHaveBeenCalledWith(
        'diff content',
        expect.objectContaining({
          priorStageSummary: 'Plan summary from prior stage',
          forkSession: true,
          resumeProviderSessionId: 'sess-abc-123',
        })
      );
    });
  });

  describe('saved output', () => {
    it('--force has no effect on local diff reviews', async () => {
      const { command, reviewStageService } = await buildCommand();
      const reviewAnchorRepoSpy = jest.spyOn(command as any, 'reviewAnchorRepo').mockResolvedValue('diff content');

      await command.run([], { force: true });

      expect(reviewAnchorRepoSpy).toHaveBeenCalled();
      expect(reviewStageService.reviewDiff).toHaveBeenCalledWith(
        'diff content',
        expect.objectContaining({
          context: expect.stringContaining('current repository changes'),
        })
      );
    });

    it('includes the absolute repo root in the dry-run header for local review', async () => {
      const { command, dryRunPreview } = await buildCommand();

      await command.run([], { dryRun: true });

      expect(dryRunPreview.showHeader).toHaveBeenCalledWith('issue:review', expect.stringContaining(process.cwd()));
      expect(dryRunPreview.showHeader).toHaveBeenCalledWith('issue:review', expect.stringContaining('current repo'));
    });

    it('previews the CLI backend instead of a platform POST when review backend is cli', async () => {
      const { command, dryRunPreview } = await buildCommand();
      (command as any).configService.get = jest.fn((key: string, fallback?: unknown) => {
        if (key === 'stages.review.backend') return 'cli';
        if (key === 'stages.review.provider') return 'openai';
        if (key === 'ai.provider') return 'openai';
        return fallback;
      });

      await command.run([], { dryRun: true, sessionId: 'sess-123' });

      expect(dryRunPreview.previewApiCall).toHaveBeenCalledWith(
        expect.objectContaining({
          method: 'CLI',
          endpoint: 'codex exec/resume --json',
          platform: 'Codex CLI',
        })
      );
    });

    it('previews a fresh CLI review when no session is supplied', async () => {
      const { command, dryRunPreview } = await buildCommand();
      (command as any).configService.get = jest.fn((key: string, fallback?: unknown) => {
        if (key === 'stages.review.backend') return 'cli';
        if (key === 'stages.review.provider') return 'openai';
        if (key === 'ai.provider') return 'openai';
        return fallback;
      });

      await command.run([], { dryRun: true });

      expect(dryRunPreview.previewApiCall).toHaveBeenCalledWith(
        expect.objectContaining({
          method: 'CLI',
          endpoint: 'codex exec --json',
          platform: 'Codex CLI',
        })
      );
    });

    it('shows a cached ticket review as skipped during dry run', async () => {
      const { command, dryRunPreview } = await buildCommand();

      jest.spyOn(require('fs'), 'existsSync').mockImplementation((targetPath: string) => {
        return targetPath === reviewArtifactPath;
      });
      jest.spyOn(require('fs'), 'statSync').mockReturnValue({ size: 2048 } as any);

      await command.run([], { ticketKey: 'PROJ-575', dryRun: true, repos: ['repo'] });

      expect(dryRunPreview.previewFileRead).toHaveBeenCalledWith({
        filePath: reviewArtifactPath,
        exists: true,
        sizeInKb: '2.00',
      });
      expect(dryRunPreview.showSummary).toHaveBeenCalledWith(
        expect.objectContaining({
          apiCallCount: 0,
        })
      );
    });

    it('prints only the output path for silent cached reviews', async () => {
      const { command, adapters } = await buildCommand();

      jest.spyOn(require('fs'), 'existsSync').mockImplementation((targetPath: string) => {
        return targetPath === reviewArtifactPath;
      });
      jest.spyOn(require('fs'), 'readFileSync').mockReturnValue('# Cached review\n\nAlready reviewed.');
      jest.spyOn(require('fs'), 'writeFileSync').mockImplementation(() => undefined);
      const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation();
      adapters.jiraAdapter.getTicket.mockRejectedValue(new Error('ticket lookup should be skipped'));

      await command.run([], { ticketKey: 'PROJ-575', repos: ['repo'], output: 'review.txt', silent: true });

      expect(consoleLogSpy).toHaveBeenCalledTimes(1);
      expect(consoleLogSpy).toHaveBeenCalledWith(path.join(wfHome, cwdBase, 'review.txt'));
    });

    it('writes an Evidence line under an evidenced issue and none under an issue without evidence', async () => {
      const { command } = await buildCommand();
      const rows = [
        {
          issue: {
            severity: 'warning', message: 'WITH', file: 'a.ts', line: 1,
            evidence: [{ file: 'b.ts', line: 7, note: 'returns undefined' }, { file: 'c.ts', line: 2 }],
          },
        },
        { issue: { severity: 'info', message: 'WITHOUT', file: 'a.ts', line: 2 } },
      ];

      const block = (command as any).formatBlockIssues(rows) as string;

      expect(block).toContain('   File: a.ts:1\n   Evidence: b.ts:7 \u2014 returns undefined; c.ts:2\n');
      expect(block.match(/Evidence:/g)).toHaveLength(1);
    });

    it('writes a UI evidence line under an issue carrying UI citations', async () => {
      const { command } = await buildCommand();
      const rows = [{
        issue: {
          severity: 'warning', message: 'WITH', file: 'a.ts', line: 1,
          uiEvidence: [{ scenario: 'title', file: 'screenshot-1.png', note: 'no h1' }],
        },
      }];

      const block = (command as any).formatBlockIssues(rows) as string;

      expect(block).toContain('   UI evidence: title/screenshot-1.png \u2014 no h1\n');
    });

    it('writes the new review sections in the expected order', async () => {
      const { command } = await buildCommand();
      const reviewAnchorRepoSpy = jest.spyOn(command as any, 'reviewAnchorRepo').mockResolvedValue('diff content');
      const writeFileSyncSpy = jest.spyOn(require('fs'), 'writeFileSync').mockImplementation(() => {});

      await command.run([], { output: 'review.txt' });

      expect(reviewAnchorRepoSpy).toHaveBeenCalled();
      const output = writeFileSyncSpy.mock.calls[0][1] as string;
      expect(output).toContain('CALL STACK:');
      expect(output).toContain('STATE TRANSITION:');
      expect(output).toContain(`APPROVAL STATUS: ${REVIEW_VERDICT_APPROVED}`);
      expect(output).toContain('Provenance: best-effort (code-path trace inferred from the diff and AI output)');
      expect(output).toContain('Execution mode: standard');
      expect(output).toContain('Best effort: call stack is inferred from the changed code and AI output.');
      expect(output).toContain('Hindrance: there is no runtime execution trace backend in this path.');
      expect(output).toContain('TripcomController.syncProduct(productCode, slug)');
      expect(output).toContain('CanonicalProfileRepository.findLinkedProfiles(canonicalCustomerId)');
      expect(output).toContain('fullName._value = Jane Smith');
      expect(output.indexOf('SUMMARY:')).toBeLessThan(output.indexOf('ISSUES FOUND'));
      expect(output.indexOf('ISSUES FOUND')).toBeLessThan(output.indexOf('CALL STACK:'));
      expect(output.indexOf('CALL STACK:')).toBeLessThan(output.indexOf('STATE TRANSITION:'));
      expect(output).toContain('Suggestion: Add a regression test');
      expect(output.indexOf('STATE TRANSITION:')).toBeLessThan(output.indexOf('APPROVAL STATUS'));
      expect(output).not.toContain('SUGGESTIONS (1):');
    });

    it('writes the changes-requested verdict for unapproved reviews', async () => {
      const { command, reviewStageService } = await buildCommand();
      jest.spyOn(command as any, 'reviewAnchorRepo').mockResolvedValue('diff content');
      const writeFileSyncSpy = jest.spyOn(require('fs'), 'writeFileSync').mockImplementation(() => {});

      reviewStageService.reviewDiff.mockResolvedValue({ review: { ...mockReview, approved: false } });

      await command.run([], { output: 'review.txt' });

      const output = writeFileSyncSpy.mock.calls[0][1] as string;
      expect(output).toContain(`APPROVAL STATUS: ${REVIEW_VERDICT_CHANGES_REQUESTED}`);
    });

    it('renders unavailable trace sections when no code-path trace can be inferred', async () => {
      const { command } = await buildCommand();
      const mockDiff = 'diff --git a/src/payment/payment.controller.ts b/src/payment/payment.controller.ts';

      const output = (command as any).formatReviewAsText([
        {
          title: 'Bitbucket PR #160',
          context: 'pull request: https://bitbucket.org/workspace/repo/pull-requests/160',
          diff: mockDiff,
          review: {
            ...mockReview,
            traceProvenance: 'unavailable',
            callStack: [],
            stateTransition: {},
          },
        },
      ]);

      expect(output).toContain('CALL STACK:');
      expect(output).toContain('Provenance: unavailable (no concrete code-path trace could be inferred from the diff)');
      expect(output).toContain('Execution mode: standard');
      expect(output).toContain(
        'Trace unavailable: no concrete code-path trace could be inferred for the call stack section.'
      );
      expect(output).toContain(
        'Trace unavailable: no concrete code-path trace could be inferred for the state transition section.'
      );
    });

    it('renders evidence-based provenance with agent execution mode for agent-backed traces', async () => {
      const { command } = await buildCommand();

      const output = (command as any).formatReviewAsText([
        {
          title: 'Bitbucket PR #160',
          context: 'pull request: https://bitbucket.org/workspace/repo/pull-requests/160',
          diff: 'diff --git a/src/auth.ts b/src/auth.ts',
          review: {
            ...mockReview,
            executionMode: 'agent',
          },
        },
      ]);

      expect(output).toContain('Execution mode: agent');
      expect(output).toContain('Provenance: evidence-based (code-path trace backed by the execution backend)');
      expect(output).toContain('Execution mode: agent\n  Provenance: evidence-based');
    });

    it.each([
      ['a passed scenario', 'passed', 'Passed'],
      ['a failed scenario', 'failed', 'Failed'],
      ['a timed out scenario', 'timeout', 'Timed out'],
      ['an errored scenario', 'error', 'Error'],
    ] as const)('renders a UI verification block for %s', async (_label, status, word) => {
      const { command } = await buildCommand();
      const scenario = {
        name: 'Login form', slug: 'login-form', route: '/login', status, durationMs: 4, error: 'scenario broke',
        steps: [{ index: 0, action: 'click', status: 'failed', error: 'button not found' }],
      };

      const output = (command as any).formatReviewBlockText(
        mockReview, { status: 'ran', evidenceDir: '/evidence/latest', scenarios: [scenario] }
      );

      expect(output).toContain('UI verification');
      expect(output).toContain(`Login form: ${word}`);
      expect(output).toContain('Evidence folder: /evidence/latest');
      if (status !== 'passed') expect(output).toContain('Failed step: click: button not found');
    });

    it('renders the skip reason in the UI verification block', async () => {
      const { command } = await buildCommand();

      const output = (command as any).formatReviewBlockText(
        mockReview, { status: 'skipped', reason: 'no dev script' }
      );

      expect(output).toContain('UI verification');
      expect(output).toContain('Skipped: no dev script');
    });

    it('renders no UI verification block without a report', async () => {
      const { command } = await buildCommand();

      expect((command as any).formatReviewBlockText(mockReview)).not.toContain('UI verification');
    });

    it('renders paired suggestions directly under each issue in text output and keeps extras trailing', async () => {
      const { command } = await buildCommand();

      const output = (command as any).formatReviewBlockText({
        ...mockReview,
        issues: [
          {
            severity: 'warning',
            message: 'First issue',
            file: 'src/first.ts',
            line: 10,
            suggestion: 'First suggestion',
          },
          {
            severity: 'error',
            message: 'Second issue',
            file: 'src/second.ts',
            line: 20,
            suggestion: 'Second suggestion',
          },
        ],
        suggestions: ['Extra idea'],
      });

      expect(output).toContain('1. [warning] First issue');
      expect(output).toContain('   Suggestion: First suggestion');
      expect(output.indexOf('1. [warning] First issue')).toBeLessThan(
        output.indexOf('   Suggestion: First suggestion')
      );
      expect(output.indexOf('   Suggestion: First suggestion')).toBeLessThan(output.indexOf('2. [error] Second issue'));
      expect(output).toContain('SUGGESTIONS (1):');
      expect(output).toContain('1. Extra idea');
    });

    it('renders the risk and risk-adjusted severity in text output and PR comments', async () => {
      const { command } = await buildCommand();
      const riskReview = {
        ...mockReview,
        issues: [
          { severity: 'error', risk: 0.5, message: 'Unlikely regression', file: 'src/first.ts', line: 10 },
        ],
      };

      const textOutput = (command as any).formatReviewBlockText(riskReview);
      const commentOutput = (command as any).formatReviewAsComment(riskReview);

      expect(textOutput).toContain('1. [error → warning (risk 0.5)] Unlikely regression');
      expect(commentOutput).toContain('- [error → warning (risk 0.5)] Unlikely regression (src/first.ts:10)');
    });

    it('renders paired suggestions directly under each issue in PR comments', async () => {
      const { command } = await buildCommand();

      const output = (command as any).formatReviewAsComment({
        ...mockReview,
        issues: [
          {
            severity: 'warning',
            message: 'Inline issue',
            file: 'src/inline.ts',
            line: 24,
            suggestion: 'Pair this suggestion',
          },
        ],
        suggestions: ['Trailing suggestion'],
      });

      expect(output).toContain('- [warning] Inline issue (src/inline.ts:24)\n  Suggestion: Pair this suggestion');
      expect(output).toContain('### Suggestions');
      expect(output).toContain('- Trailing suggestion');
    });

    it('keeps detached legacy suggestions in the trailing section instead of pairing by index', async () => {
      const { command } = await buildCommand();

      const output = (command as any).formatReviewBlockText({
        ...mockReview,
        issues: [
          {
            severity: 'warning',
            message: 'First issue',
            file: 'src/first.ts',
            line: 10,
          },
        ],
        suggestions: ['Detached suggestion'],
      });

      expect(output).not.toContain('   Suggestion: Detached suggestion');
      expect(output).toContain('SUGGESTIONS (1):');
      expect(output).toContain('1. Detached suggestion');
    });

    it('posts inline comments with the normalized issue line from the review result', async () => {
      const { command, adapters, reviewStageService } = await buildCommand();

      reviewStageService.reviewDiff.mockResolvedValue({
        review: {
          ...mockReview,
          issues: [
            {
              severity: 'warning',
              message: 'Normalized inline issue',
              file: 'src/inline.ts',
              line: 24,
            },
          ],
          suggestions: [],
        },
      });
      adapters.bitbucketAdapter.getPullRequestDiff.mockResolvedValue('diff 24');

      await command.run(['https://bitbucket.org/workspace/repo/pull-requests/160'], { comment: true });

      expect(adapters.bitbucketAdapter.createInlineComment).toHaveBeenCalledWith(
        'https://bitbucket.org/workspace/repo/pull-requests/160',
        'src/inline.ts',
        24,
        'Normalized inline issue'
      );
    });

    it('posts GitHub inline comments through the github adapter for a GitHub PR url', async () => {
      const { command, adapters, reviewStageService } = await buildCommand();

      reviewStageService.reviewDiff.mockResolvedValue({
        review: {
          ...mockReview,
          issues: [{ severity: 'warning', message: 'GitHub inline issue', file: 'src/gh.ts', line: 12 }],
          suggestions: [],
        },
      });
      adapters.githubAdapter.getPullRequestDiff.mockResolvedValue('diff 12');

      await command.run(['https://github.com/acme/widgets/pull/12'], { comment: true });

      expect(adapters.githubAdapter.getPullRequestDiff).toHaveBeenCalledWith(
        'https://github.com/acme/widgets/pull/12'
      );
      expect(adapters.githubAdapter.createInlineComment).toHaveBeenCalledWith(
        'https://github.com/acme/widgets/pull/12',
        'src/gh.ts',
        12,
        'GitHub inline issue'
      );
    });
  });

  describe('interactive follow-up chat', () => {
    it('offers the review menu and exits without starting chat', async () => {
      const { command, promptMock } = await buildCommand();
      const mockChat = jest.spyOn(command as any, 'startInteractiveChat').mockResolvedValue(undefined);
      setInteractiveSession();
      promptMock.mockResolvedValueOnce('exit');

      await (command as any).offerInteractiveChat([{ review: { summary: 's' }, context: 'ctx', repoDir: '/tmp/proj' }], {});

      expect(promptMock).toHaveBeenCalledTimes(1);
      expect(promptMock.mock.calls[0][0]).toEqual({
        message: 'What would you like to do with the review?',
        choices: [{ name: 'Discuss the review', value: 'discuss' }, { name: 'Exit stage', value: 'exit' }],
      });
      expect(mockChat).not.toHaveBeenCalled();
    });

    it('returns to the menu after discussion', async () => {
      const { command, promptMock } = await buildCommand();
      const mockChat = jest.spyOn(command as any, 'startInteractiveChat').mockResolvedValue(undefined);
      const review = { summary: 's' };
      setInteractiveSession();
      promptMock.mockResolvedValueOnce('discuss')
        .mockResolvedValueOnce('exit');

      await (command as any).offerInteractiveChat([{ review, context: 'ctx', repoDir: '/tmp/proj' }],
        { sessionId: 'session-1' });

      expect(promptMock).toHaveBeenCalledTimes(2);
      expect(promptMock.mock.calls[1][0]).toEqual(promptMock.mock.calls[0][0]);
      expect(mockChat).toHaveBeenCalledTimes(1);
      expect(mockChat.mock.calls[0][0]).toEqual(expect.objectContaining({
        review, reviewContext: 'ctx', repoDir: '/tmp/proj', resumeProviderSessionId: 'session-1',
      }));
    });

    it.each(['local', undefined])('exits on unrelated answer %o', async answer => {
      const { command, promptMock } = await buildCommand();
      const mockChat = jest.spyOn(command as any, 'startInteractiveChat').mockResolvedValue(undefined);
      setInteractiveSession();
      promptMock.mockResolvedValueOnce(answer as any);

      await (command as any).offerInteractiveChat([{ review: { summary: 's' }, context: 'ctx' }], {});

      expect(promptMock).toHaveBeenCalledTimes(1);
      expect(promptMock.mock.calls[0][0].message).toBe('What would you like to do with the review?');
      expect(mockChat).not.toHaveBeenCalled();
    });
    it('prompts for interactive chat after review when TTY is available', async () => {
      const { command, promptMock, conversationService } = await buildCommand();
      jest.spyOn(command as any, 'reviewAnchorRepo').mockResolvedValue('diff content');
      setInteractiveSession();

      promptMock.mockResolvedValueOnce('discuss')
        .mockResolvedValueOnce('exit');

      await command.run([], {});

      expect(promptMock).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'What would you like to do with the review?' })
      );
      expect(conversationService.startChatSession).toHaveBeenCalledWith(
        'mock-conv-id',
        expect.objectContaining({
          maxTurns: 20,
          exitCommands: ['exit', 'quit', 'continue'],
        })
      );
    });

    describe('conversation key and artifactDir', () => {
      const reviewed = [{ review: { summary: 's', issues: [], suggestions: [] }, context: 'ctx', repoDir: '/tmp/proj' }];

      const acceptChat = async () => {
        const built = await buildCommand();
        setInteractiveSession();
        built.promptMock.mockResolvedValueOnce('discuss')
          .mockResolvedValueOnce('exit');
        return built;
      };

      it('uses the ticket key and tracker dir for ticket-based reviews', async () => {
        const { command, conversationService } = await acceptChat();
        jest.spyOn(command as any, 'resolveTrackerNameSafely').mockReturnValue('jira');

        await (command as any).offerInteractiveChat(reviewed, { ticketKey: 'PROJ-575' });

        expect(conversationService.loadConversation).toHaveBeenCalledWith(
          'PROJ-575', '/tmp/proj', undefined, resolveArtifactDir('/tmp/proj', 'jira')
        );
        expect(conversationService.createConversation).toHaveBeenCalledWith(
          'PROJ-575', expect.objectContaining({ artifactDir: resolveArtifactDir('/tmp/proj', 'jira') })
        );
      });

      it('keeps key review and the project-root artifactDir for ticket-less reviews', async () => {
        const { command, conversationService } = await acceptChat();

        await (command as any).offerInteractiveChat(reviewed, {});

        expect(conversationService.loadConversation).toHaveBeenCalledWith(
          'review', '/tmp/proj', undefined, resolveCustomArtifactDir('/tmp/proj')
        );
        expect(conversationService.createConversation).toHaveBeenCalledWith(
          'review', expect.objectContaining({ artifactDir: resolveCustomArtifactDir('/tmp/proj') })
        );
      });

      it('falls back to the review key when the tracker cannot be resolved', async () => {
        const { command, conversationService } = await acceptChat();
        jest.spyOn(command as any, 'resolveTrackerNameSafely').mockReturnValue(undefined);

        await (command as any).offerInteractiveChat(reviewed, { ticketKey: 'PROJ-575' });

        expect(conversationService.loadConversation).toHaveBeenCalledWith(
          'review', '/tmp/proj', undefined, resolveCustomArtifactDir('/tmp/proj')
        );
      });
    });

    it('skips interactive chat prompt in silent mode', async () => {
      const { command, promptMock, conversationService } = await buildCommand();
      jest.spyOn(command as any, 'reviewAnchorRepo').mockResolvedValue('diff content');
      setInteractiveSession();

      await command.run([], { silent: true });

      expect(promptMock).not.toHaveBeenCalledWith(
        expect.objectContaining({ message: 'What would you like to do with the review?' })
      );
      expect(conversationService.startChatSession).not.toHaveBeenCalled();
    });

    it('skips interactive chat prompt in non-interactive session', async () => {
      const { command, promptMock, conversationService } = await buildCommand();
      jest.spyOn(command as any, 'reviewAnchorRepo').mockResolvedValue('diff content');
      setNonInteractiveSession();

      await command.run([], {});

      expect(promptMock).not.toHaveBeenCalledWith(
        expect.objectContaining({ message: 'What would you like to do with the review?' })
      );
      expect(conversationService.startChatSession).not.toHaveBeenCalled();
    });

    it('still outputs artifact path in silent mode', async () => {
      const { command } = await buildCommand();
      jest.spyOn(command as any, 'reviewAnchorRepo').mockResolvedValue('diff content');
      const writeFileSyncSpy = jest.spyOn(require('fs'), 'writeFileSync').mockImplementation(() => {});
      const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation();

      await command.run([], { silent: true, output: 'review.txt' });

      expect(writeFileSyncSpy).toHaveBeenCalled();
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('review.txt'));
    });
  });

  describe('transient network error retry in PR discovery', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('retries once on transient error and succeeds on second attempt', async () => {
      const { command, adapters } = await buildCommand();
      jest.spyOn(require('fs'), 'existsSync').mockReturnValue(false);
      jest.spyOn(ErrorHandler, 'handle').mockImplementation(() => undefined as never);

      adapters.bitbucketAdapter.findPullRequestsByTicketKey
        .mockRejectedValueOnce(new Error('Premature close'))
        .mockResolvedValueOnce(['https://bitbucket.org/workspace/repo/pull-requests/160']);
      adapters.bitbucketAdapter.getPullRequestDiff.mockResolvedValue('diff 160');
      adapters.githubAdapter.findPullRequestsByTicketKey.mockResolvedValue([]);

      await command.run([], { ticketKey: 'PROJ-575', repos: ['repo'], force: true });

      expect(adapters.bitbucketAdapter.findPullRequestsByTicketKey).toHaveBeenCalledTimes(2);
    }, 15000);

    it('logs warning and returns null when transient error persists after retry', async () => {
      const { command, adapters } = await buildCommand();
      jest.spyOn(require('fs'), 'existsSync').mockReturnValue(false);
      jest.spyOn(ErrorHandler, 'handle').mockImplementation(() => undefined as never);
      jest.spyOn(command as any, 'canResolveRepoLocally').mockReturnValue(true);
      jest.spyOn(command as any, 'reviewAnchorRepo').mockResolvedValue('local diff');
      mockPromptService.select.mockResolvedValue('local');
      setInteractiveSession();

      const transientError = new Error('Premature close');
      adapters.bitbucketAdapter.findPullRequestsByTicketKey.mockRejectedValue(transientError);
      adapters.githubAdapter.findPullRequestsByTicketKey.mockRejectedValue(transientError);

      await command.run([], { ticketKey: 'PROJ-575', repos: ['repo'], force: true });

      expect(adapters.bitbucketAdapter.findPullRequestsByTicketKey).toHaveBeenCalledTimes(2);
    }, 15000);

    it('does not retry non-transient errors', async () => {
      const { command, adapters } = await buildCommand();
      jest.spyOn(require('fs'), 'existsSync').mockReturnValue(false);
      jest.spyOn(ErrorHandler, 'handle').mockImplementation(() => undefined as never);

      adapters.bitbucketAdapter.findPullRequestsByTicketKey.mockRejectedValue(
        new Error('No BitBucket repository specified.')
      );
      adapters.githubAdapter.findPullRequestsByTicketKey.mockRejectedValue(
        new Error('No GitHub repository specified and no default repository configured.')
      );

      await command.run([], { ticketKey: 'PROJ-575', repos: ['repo'], force: true });

      expect(adapters.bitbucketAdapter.findPullRequestsByTicketKey).toHaveBeenCalledTimes(1);
    });
  });

  describe('displayIssueRows endLine rendering', () => {
    let consoleLogSpy: jest.SpyInstance;
    const fakeTarget = {
      targets: [{ title: 'Local', diff: 'diff --git a/foo.ts b/foo.ts\n+change', context: 'local', repoDir: '/tmp' }],
    };

    beforeEach(() => {
      consoleLogSpy = jest.spyOn(console, 'log').mockImplementation();
      jest.spyOn(require('fs'), 'existsSync').mockReturnValue(false);
      jest.spyOn(require('fs'), 'mkdirSync').mockImplementation(() => undefined);
      jest.spyOn(require('fs'), 'writeFileSync').mockImplementation(() => undefined);
    });

    it('prints file:line-endLine when endLine is greater than line', async () => {
      const { command, reviewStageService } = await buildCommand();
      jest.spyOn(command as any, 'buildReviewTargets').mockResolvedValue(fakeTarget);
      const reviewWithRange: CodeReview = {
        ...mockReview,
        issues: [
          {
            severity: 'info',
            message: 'Unused import spans multiple lines.',
            file: 'src/utils.ts',
            line: 10,
            endLine: 14,
          },
        ],
      };
      reviewStageService.reviewDiff.mockResolvedValueOnce({ review: reviewWithRange });

      await command.run([], { silent: false });

      const loggedLines = consoleLogSpy.mock.calls.map((c: unknown[]) => String(c[0]));
      expect(loggedLines.some((line: string) => line.includes('src/utils.ts:10-14'))).toBe(true);
    });

    it('prints file:line only when endLine is absent', async () => {
      const { command, reviewStageService } = await buildCommand();
      jest.spyOn(command as any, 'buildReviewTargets').mockResolvedValue(fakeTarget);
      const reviewWithLine: CodeReview = {
        ...mockReview,
        issues: [
          {
            severity: 'warning',
            message: 'Missing JSDoc.',
            file: 'src/service.ts',
            line: 42,
          },
        ],
      };
      reviewStageService.reviewDiff.mockResolvedValueOnce({ review: reviewWithLine });

      await command.run([], { silent: false });

      const loggedLines = consoleLogSpy.mock.calls.map((c: unknown[]) => String(c[0]));
      expect(loggedLines.some((line: string) => line.includes('src/service.ts:42'))).toBe(true);
      expect(loggedLines.every((line: string) => !line.includes('src/service.ts:42-'))).toBe(true);
    });

    it('prints file only when line is absent', async () => {
      const { command, reviewStageService } = await buildCommand();
      jest.spyOn(command as any, 'buildReviewTargets').mockResolvedValue(fakeTarget);
      const reviewNoLine: CodeReview = {
        ...mockReview,
        issues: [
          {
            severity: 'info',
            message: 'Log message change.',
            file: 'src/logger.ts',
          },
        ],
      };
      reviewStageService.reviewDiff.mockResolvedValueOnce({ review: reviewNoLine });

      await command.run([], { silent: false });

      const loggedLines = consoleLogSpy.mock.calls.map((c: unknown[]) => String(c[0]));
      expect(loggedLines.some((line: string) => line.includes('src/logger.ts') && !line.includes('src/logger.ts:'))).toBe(true);
    });
  });

  describe('initializeWfConfig per-target calls', () => {
    beforeEach(() => {
      jest.restoreAllMocks();
      (initializeWfConfig as jest.Mock).mockClear();
    });

    it('calls initializeWfConfig once per target in executeReviews', async () => {
      const { command } = await buildCommand();
      jest.spyOn(command as any, 'reviewSingleTarget').mockResolvedValue(null);

      await (command as any).executeReviews(
        [
          { title: 'Repo A', diff: '', context: '', repoDir: '/mock/repo-a' },
          { title: 'Repo B', diff: '', context: '', repoDir: '/mock/repo-b' },
        ],
        null,
        {}
      );

      expect(initializeWfConfig).toHaveBeenCalledTimes(2);
      expect(initializeWfConfig).toHaveBeenNthCalledWith(1, '/mock/repo-a');
      expect(initializeWfConfig).toHaveBeenNthCalledWith(2, '/mock/repo-b');
    });

    it('falls back to process.cwd() when target.repoDir is undefined', async () => {
      const { command } = await buildCommand();
      jest.spyOn(command as any, 'reviewSingleTarget').mockResolvedValue(null);

      await (command as any).executeReviews(
        [{ title: 'Unnamed', diff: '', context: '' }],
        null,
        {}
      );

      expect(initializeWfConfig).toHaveBeenCalledWith(process.cwd());
    });
  });

  describe('comment policy', () => {
    it('parseCommentPolicy returns true', async () => {
      const { command } = await buildCommand();

      expect((command as any).parseCommentPolicy()).toBe(true);
    });

    it('--comment-policy conflicts with --sonar-only', async () => {
      const { command } = await buildCommand();

      expect(() =>
        (command as any).validateReviewInputs(undefined, { sonarOnly: true, commentPolicy: true })
      ).toThrow('--comment-policy');
    });

    it('passes commentPolicyEnabled: true to reviewDiff when scanIfEnabled resolves with a result', async () => {
      const { command, reviewStageService, commentPolicyStageService } = await buildCommand();
      commentPolicyStageService.scanIfEnabled.mockResolvedValue({ findings: [] });
      const target = { title: 'T', diff: 'diff', context: 'ctx', repoDir: '/tmp/repo' };

      await (command as any).reviewSingleTarget(target, null, { silent: true });

      const opts = (reviewStageService.reviewDiff as jest.Mock).mock.calls[0][1];
      expect(opts.commentPolicyEnabled).toBe(true);
    });

    it('passes commentPolicyEnabled: false to reviewDiff when scanIfEnabled resolves undefined', async () => {
      const { command, reviewStageService, commentPolicyStageService } = await buildCommand();
      commentPolicyStageService.scanIfEnabled.mockResolvedValue(undefined);
      const target = { title: 'T', diff: 'diff', context: 'ctx', repoDir: '/tmp/repo' };

      await (command as any).reviewSingleTarget(target, null, { silent: true });

      const opts = (reviewStageService.reviewDiff as jest.Mock).mock.calls[0][1];
      expect(opts.commentPolicyEnabled).toBe(false);
    });

    it('merges comment-policy findings into review.issues', async () => {
      const { command, reviewStageService, commentPolicyStageService } = await buildCommand();
      commentPolicyStageService.scanIfEnabled.mockResolvedValue({ findings: [{ file: 'src/foo.ts', line: 5 }] });
      (reviewStageService.reviewDiff as jest.Mock).mockResolvedValue({
        review: { issues: [], summary: '', suggestions: [], approved: true },
      });
      const target = { title: 'T', diff: 'diff', context: 'ctx', repoDir: '/tmp/repo' };

      const review = await (command as any).reviewSingleTarget(target, null, { silent: true });

      expect(review.issues).toHaveLength(1);
      expect(review.issues[0].origin).toBe('comment-policy');
    });

    it('postInlineComments excludes origin === "comment-policy" issues even when severity/file/line qualify', async () => {
      const { command } = await buildCommand();
      const mockAdapter = {
        createInlineComment: jest.fn().mockResolvedValue(undefined),
      };
      const review = {
        issues: [
          { severity: 'warning', message: 'cp issue', file: 'src/a.ts', line: 1, origin: 'comment-policy' },
          { severity: 'warning', message: 'real issue', file: 'src/b.ts', line: 2 },
        ],
        summary: '',
        suggestions: [],
        approved: true,
      };

      await (command as any).postInlineComments(mockAdapter, 'PR-1', 'Title', review);

      expect(mockAdapter.createInlineComment).toHaveBeenCalledTimes(1);
      expect(mockAdapter.createInlineComment).toHaveBeenCalledWith('PR-1', 'src/b.ts', 2, 'real issue');
    });

    it('postInlineComments posts an unverified warning at risk 0.5 and skips a warning at risk 0.1', async () => {
      const { command } = await buildCommand();
      const mockAdapter = { createInlineComment: jest.fn().mockResolvedValue(undefined) };
      const review = {
        issues: [
          { severity: 'warning', message: 'blocking', file: 'src/a.ts', line: 1, risk: 0.5, unverified: true },
          { severity: 'warning', message: 'minor', file: 'src/b.ts', line: 2, risk: 0.1 },
        ],
        summary: '',
        suggestions: [],
        approved: false,
      };

      await (command as any).postInlineComments(mockAdapter, 'PR-1', 'Title', review);

      expect(mockAdapter.createInlineComment).toHaveBeenCalledTimes(1);
      expect(mockAdapter.createInlineComment).toHaveBeenCalledWith('PR-1', 'src/a.ts', 1, 'blocking');
    });

    it('formatReviewAsComment shows the veto reason on the verdict line', async () => {
      const { command } = await buildCommand();

      const output = (command as any).formatReviewAsComment({
        ...mockReview,
        issues: [],
        approved: false,
        modelApproved: false,
        approvalReason: 'Scope is unclear',
      });

      expect(output).toContain('✗ Changes requested: model veto — Scope is unclear');
    });

    it('formatChatIssueLines excludes origin === "comment-policy" issues', async () => {
      const { command } = await buildCommand();
      const issues = [
        { severity: 'warning', message: 'cp', file: 'src/a.ts', line: 1, origin: 'comment-policy' },
        { severity: 'error', message: 'real', file: 'src/b.ts', line: 2 },
      ];

      const result = (command as any).formatChatIssueLines(issues);

      expect(result).not.toContain('cp');
      expect(result).toContain('real');
    });

    it('persists equivalent verification details in Markdown, JSON, and YAML output', async () => {
      const { command } = await buildCommand();
      const targets = [{
        title: 'Target', context: 'context', diff: 'diff', review: mockReview,
        verification: {
          status: 'failed', source: 'reviewed-diff', repositoryHead: 'abc123', packageManager: 'yarn',
          dependencyInstall: { command: 'yarn install --frozen-lockfile', status: 'passed', durationMs: 12 },
          checks: [{ command: 'yarn run lint', status: 'failed', durationMs: 34, exitCode: 1, output: 'lint failed' }],
          reason: 'Verification check failed',
        },
      }];

      const markdown = (command as any).formatReviewOutput(targets, 'md');
      const json = (command as any).formatReviewOutput(targets, 'json');
      const yaml = (command as any).formatReviewOutput(targets, 'yaml');

      for (const output of [markdown, json, yaml]) {
        expect(output).toContain('reviewed-diff');
        expect(output).toContain('abc123');
        expect(output).toContain('yarn run lint');
      }
      expect(markdown.indexOf('## Verification')).toBeLessThan(markdown.indexOf('SUMMARY:'));
    });
  });

  describe('commit description generation', () => {
    const localTarget = { title: 'local', diff: 'diff --git a/a b/a\n+x', context: 'ctx', repoDir: '/tmp/repo', repoCount: 1 };
    const reviewPath = '/tmp/.wf/repo/jira/PROJ-1-review.md';

    const runLive = async (
      targets: Record<string, unknown>[],
      options: Record<string, unknown>,
      resultReviewPath: string | null = reviewPath,
    ) => {
      const built = await buildCommand();
      const reviewed = targets.map(t => ({ ...t, review: { summary: 's', issues: [], suggestions: [], approved: true } }));
      jest.spyOn(built.command as any, 'buildReviewTargets').mockResolvedValue({ targets, reviewPath: resultReviewPath ?? undefined });
      jest.spyOn(built.command as any, 'executeReviews').mockResolvedValue(reviewed);
      jest.spyOn(built.command as any, 'ensureReviewBatchSucceeded').mockImplementation(() => undefined);
      jest.spyOn(built.command as any, 'cacheReviewArtifact').mockImplementation(() => undefined);
      jest.spyOn(built.command as any, 'offerInteractiveChat').mockResolvedValue(undefined);
      jest.spyOn(built.command as any, 'saveReviewOutput').mockImplementation(() => undefined);
      await (built.command as any).runLiveReview(undefined, [], null, { silent: true, ...options });
      return built.commitDescriptionStageService.generateAndPersist;
    };

    it('persists a description for a local single-repo ticket-keyed review', async () => {
      const generateAndPersist = await runLive([localTarget], { ticketKey: 'PROJ-1' });

      expect(generateAndPersist).toHaveBeenCalledTimes(1);
      expect(generateAndPersist).toHaveBeenCalledWith(expect.objectContaining({
        diff: localTarget.diff,
        stage: 'review',
        artifactPath: deriveCommitDescriptionPath(reviewPath),
      }));
    });

    it.each([
      ['a discovered PR commentRef', [{ ...localTarget, commentRef: 'https://x/pr/1' }], { ticketKey: 'PROJ-1' }, reviewPath],
      ['an adapterName', [{ ...localTarget, adapterName: 'bitbucket' }], { ticketKey: 'PROJ-1' }, reviewPath],
      ['two repos', [{ ...localTarget, repoCount: 2 }], { ticketKey: 'PROJ-1' }, reviewPath],
      ['no ticketKey', [localTarget], {}, reviewPath],
      ['no reviewPath', [localTarget], { ticketKey: 'PROJ-1' }, null],
    ])('does not persist a description for %s', async (_label, targets, options, resultReviewPath) => {
      const generateAndPersist = await runLive(targets, options, resultReviewPath);

      expect(generateAndPersist).not.toHaveBeenCalled();
    });
  });

  describe('format-aware review artifact cache', () => {
    let tmpDir: string;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-cache-'));
    });

    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const reviewedTargets = [{
      title: 'T', context: 'ctx', diff: 'd',
      review: { summary: 'Cached summary.', issues: [], suggestions: [], approved: true },
    }];

    it('caches the artifact in the requested format and removes stale variants', async () => {
      const { command } = await buildCommand();
      const mdPath = path.join(tmpDir, 'PROJ-1-review.md');
      fs.writeFileSync(mdPath, 'stale markdown artifact');
      const jsonPath = path.join(tmpDir, 'PROJ-1-review.json');

      (command as any).cacheReviewArtifact(
        jsonPath, reviewedTargets, { ticketKey: 'PROJ-1', format: 'json', silent: true }
      );

      expect(JSON.parse(fs.readFileSync(jsonPath, 'utf-8'))[0].review.summary).toBe('Cached summary.');
      expect(fs.existsSync(mdPath)).toBe(false);
    });

    it('serves a cached review stored in a different format than requested', async () => {
      const { command } = await buildCommand();
      fs.writeFileSync(path.join(tmpDir, 'PROJ-1-review.yaml'), 'summary: x');
      const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

      const served = (command as any).serveCachedReview(
        path.join(tmpDir, 'PROJ-1-review.md'), [], { silent: true }
      );

      expect(served).toBe(true);
      consoleSpy.mockRestore();
    });

    it('regenerates instead of serving the cache when no variant exists', async () => {
      const { command } = await buildCommand();

      const served = (command as any).serveCachedReview(
        path.join(tmpDir, 'PROJ-1-review.md'), [], { silent: true }
      );

      expect(served).toBe(false);
    });
  });
});
