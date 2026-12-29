import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { AiService } from '../integrations/ai/ai.service';
import { REVIEW_OUTSTANDING_SUBAGENTS_RULE_ID, ReviewStageService } from './review-stage.service';
import { StageAgentService } from '../integrations/ai/stage-agent.service';
import { ModelApprovalService } from './model-approval.service';
import { codeReviewSchema } from '../common/types/review.schema';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { AiProviderError } from '../common/utils/errors';
import * as logFileWriter from '../common/logger/log-file-writer';
import { createTempDir as createManagedTempDir } from '../common/testing/temp-dir';
import {
  InvestigationBlockedError,
  InvestigationService,
  renderReportsSection,
  reviewProfile,
  type InvestigationRun,
} from '../investigation';

describe('ReviewStageService', () => {
  const mockReview = {
    summary: 'Looks good overall',
    issues: [],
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
    suggestions: ['Add one more regression test'],
    approved: true,
  };

  const createMockModelApprovalService = (decision?: { approved: boolean; approvalReason?: string }) => ({
    isConfigured: jest.fn().mockReturnValue(decision !== undefined),
    decide: jest.fn().mockResolvedValue(decision),
  });

  const investigationRun: InvestigationRun = {
    claims: [{ id: 'C1', kind: 'issue', statement: 'null deref', files: ['a.ts'], steps: [] }],
    reports: [{ id: 'R1', claimId: 'C1', verdict: 'confirmed', summary: 'confirmed by caller', evidence: [] }],
  };

  const buildService = async ({
    modelApproval = createMockModelApprovalService(),
    agentEnabled = false,
    reviewBackend,
    reviewSkills,
    mockStageExecutionMode = 'agent',
    reviewDelegation,
    reviewInvestigationConcurrency,
  }: {
    modelApproval?: ReturnType<typeof createMockModelApprovalService>;
    agentEnabled?: boolean;
    reviewBackend?: 'agent' | 'cli' | 'standard';
    reviewSkills?: string[];
    mockStageExecutionMode?: 'agent' | 'cli';
    reviewDelegation?: 'model' | 'code';
    reviewInvestigationConcurrency?: number;
  } = {}) => {
    const module = await Test.createTestingModule({
      providers: [
        ReviewStageService,
        { provide: ModelApprovalService, useValue: modelApproval },
        { provide: InvestigationService, useValue: { run: jest.fn().mockResolvedValue(investigationRun) } },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string, fallback?: unknown) => {
              if (key === 'stages.review') return reviewDelegation ? { delegation: reviewDelegation } : fallback;
              if (key === 'stages.review.backend') return reviewBackend ?? fallback;
              if (key === 'stages.review.skills') return reviewSkills;
              if (key === 'stages.review.investigation.concurrency') return reviewInvestigationConcurrency ?? fallback;
              return fallback;
            }),
          },
        },
        {
          provide: AiService,
          useValue: {
            reviewCode: jest.fn().mockResolvedValue(mockReview),
            execute: jest.fn().mockResolvedValue({ content: '- summary item' }),
          },
        },
        {
          provide: StageAgentService,
          useValue: {
            isEnabledForStage: jest.fn().mockReturnValue(agentEnabled),
            reviewCode: jest.fn().mockResolvedValue({
              review: {
                ...mockReview,
                executionMode: mockStageExecutionMode,
                traceProvenance: 'evidence-based',
              },
            }),
            chatTurn: jest.fn().mockResolvedValue({ content: '- agent summary', session: {} }),
            sendReviewEpilogue: jest.fn().mockResolvedValue(undefined),
          },
        },
      ],
    }).compile();

    return {
      investigationService: module.get<jest.Mocked<InvestigationService>>(InvestigationService),
      service: module.get(ReviewStageService),
      aiService: module.get(AiService),
      stageAgentService: module.get(StageAgentService),
    };
  };

  afterEach(() => jest.restoreAllMocks());

  describe('context repositories', () => {
    const contextRepoDirs = ['/repos/repo-b'];

    it('lists context repositories in the review context and grants them to the review agent', async () => {
      const { service, stageAgentService } = await buildService({ agentEnabled: true });

      await service.reviewDiff('diff --git a/file b/file', {
        context: 'ticket PROJ-1', repoDir: '/repos/repo-a', contextRepoDirs,
      });

      const [, guidelines, , , , , opts] = (stageAgentService.reviewCode as jest.Mock).mock.calls[0];
      const joined = (guidelines as string[]).join('\n');
      expect(joined).toContain('## Related repositories');
      expect(joined).toContain('- repo-b: /repos/repo-b');
      expect(joined).toContain('cite their code as <repo>/<path>');
      expect(opts).toEqual(expect.objectContaining({ contextRepoDirs }));
    });

    it('warns and ignores context repositories when the review stage is not agent-backed', async () => {
      const { service, aiService } = await buildService({ agentEnabled: false });
      const logSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
      const onProgress = jest.fn();

      await service.reviewDiff('diff', { context: 'c', repoDir: '/repos/repo-a', contextRepoDirs, onProgress });

      const guidelines = (aiService.reviewCode as jest.Mock).mock.calls[0][1] as string[];
      expect(guidelines.join('\n')).not.toContain('## Related repositories');
      const warning = expect.stringContaining('ignoring context repositories: repo-b');
      expect(logSpy).toHaveBeenCalledWith('WARN', warning, 'review-stage');
      expect(onProgress).toHaveBeenCalledWith(warning);
    });

    it('keeps a warning that cites a context repository instead of demoting it', async () => {
      const { service, stageAgentService } = await buildService({ agentEnabled: true });
      const anchorDir = createManagedTempDir('review-anchor');
      const contextDir = path.join(createManagedTempDir('review-context-root'), 'repo-b');
      fs.mkdirSync(path.join(contextDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(contextDir, 'src', 'b.ts'), 'export const consumer = 1;\n');
      (stageAgentService.reviewCode as jest.Mock).mockResolvedValue({
        review: {
          ...mockReview,
          issues: [{
            severity: 'medium', message: 'breaks consumer',
            evidence: [{ file: 'repo-b/src/b.ts', line: 1, quote: 'export const consumer' }],
          }],
        },
      });

      const { review } = await service.reviewDiff('diff', {
        context: 'c', repoDir: anchorDir, contextRepoDirs: [contextDir],
      });

      expect(review.issues[0]).not.toHaveProperty('unverified', true);
      expect(review.issues[0].evidence).toEqual([
        { file: 'repo-b/src/b.ts', line: 1, quote: 'export const consumer' },
      ]);
    });
  });

  describe('model approval', () => {
    const approvalReview = (overrides: Record<string, unknown> = {}) => ({
      ...mockReview, approved: true, modelApproved: true, issues: [], ...overrides,
    });
    const createApprovalRepo = (): string => {
      const repoDir = createManagedTempDir('review-approval');
      fs.mkdirSync(path.join(repoDir, 'src'));
      fs.writeFileSync(path.join(repoDir, 'src', 'a.ts'), 'const a = 1;\n');
      return repoDir;
    };
    const reviewOptions = () => ({ context: 'ticket PROJ-1: Approval', repoDir: createApprovalRepo() });

    it('makes no second call and keeps the review verdict when approval is not configured', async () => {
      const modelApproval = createMockModelApprovalService();
      const { service, aiService } = await buildService({ modelApproval });
      (aiService.reviewCode as jest.Mock).mockResolvedValue(approvalReview({ modelApproved: true }));

      const { review } = await service.reviewDiff('diff --git a/file b/file', reviewOptions());

      expect(modelApproval.decide.mock.calls).toHaveLength(0);
      expect(review.modelApproved).toBe(true);
      expect(review.approved).toBe(true);
    });

    it('replaces the review verdict with the approval model veto and its reason', async () => {
      const modelApproval = createMockModelApprovalService({ approved: false, approvalReason: 'r' });
      const { service, aiService } = await buildService({ modelApproval });
      (aiService.reviewCode as jest.Mock).mockResolvedValue(approvalReview());

      const { review } = await service.reviewDiff('diff --git a/file b/file', reviewOptions());

      expect(modelApproval.decide.mock.calls).toHaveLength(1);
      expect(modelApproval.decide.mock.calls[0][0]).toMatchObject({ issues: [], repoDir: expect.any(String) });
      expect(review).toMatchObject({ modelApproved: false, approvalReason: 'r', approved: false });
    });

    it('still blocks on a blocking issue when the approval model approves', async () => {
      const modelApproval = createMockModelApprovalService({ approved: true });
      const { service, aiService } = await buildService({ modelApproval });
      (aiService.reviewCode as jest.Mock).mockResolvedValue(approvalReview({
        issues: [{
          severity: 'high', message: 'm',
          evidence: [{ file: 'src/a.ts', line: 1, quote: 'const a = 1;' }],
          entryPointTrace: { entryPoint: 'x', steps: [{ file: 'src/a.ts', line: 1, quote: 'const a = 1;' }] },
          concreteTrigger: {
            input: 'x', expectedOutput: 'y', actualOutput: 'z',
            triggerPath: [{ file: 'src/a.ts', line: 1, quote: 'const a = 1;' }],
          },
        }],
      }));

      const { review } = await service.reviewDiff('diff --git a/file b/file', reviewOptions());

      expect(modelApproval.decide.mock.calls).toHaveLength(1);
      expect(modelApproval.decide.mock.calls[0][0].issues).toHaveLength(1);
      expect(review.modelApproved).toBe(true);
      expect(review.approved).toBe(false);
    });

    it('sends the approval model the issues after evidence demotion', async () => {
      const modelApproval = createMockModelApprovalService({ approved: true });
      const { service, aiService } = await buildService({ modelApproval });
      (aiService.reviewCode as jest.Mock).mockResolvedValue(approvalReview({
        issues: [{ severity: 'high', message: 'm', file: 'src/a.ts', line: 2 }],
      }));
      const options = reviewOptions();

      await service.reviewDiff('diff --git a/file b/file', options);

      expect(modelApproval.decide.mock.calls).toHaveLength(1);
      const params = modelApproval.decide.mock.calls[0][0];
      expect(params.issues[0]).toMatchObject({ unverified: true });
      expect(params.repoDir).toBe(options.repoDir);
      expect(params.diff).toBe('diff --git a/file b/file');
    });

    it('fails the review when the approval call fails', async () => {
      const modelApproval = createMockModelApprovalService({ approved: true });
      modelApproval.decide.mockRejectedValue(new Error('approval down'));
      const { service, aiService } = await buildService({ modelApproval });
      (aiService.reviewCode as jest.Mock).mockResolvedValue(approvalReview());

      await expect(service.reviewDiff('diff --git a/file b/file', reviewOptions())).rejects.toThrow('approval down');

      expect(modelApproval.decide.mock.calls).toHaveLength(1);
      expect(modelApproval.decide.mock.calls[0][0]).toMatchObject({ issues: [], repoDir: expect.any(String) });
    });
  });

  describe('issue evidence verification', () => {
    const evidenceReview = (evidence: unknown[]) => ({
      ...mockReview,
      issues: [{ severity: 'medium', message: 'm', file: 'src/a.ts', line: 2, evidence }],
    });

    const buildRepo = (): string => {
      const repoDir = createManagedTempDir('review-evidence');
      fs.mkdirSync(path.join(repoDir, 'src'));
      fs.writeFileSync(path.join(repoDir, 'src', 'a.ts'), 'const a = 1;\n// Equality, not the bucket compiler\n');
      return repoDir;
    };

    it('corrects the line of a quoted citation and drops citations whose quote is absent', async () => {
      const { service, aiService } = await buildService();
      (aiService.reviewCode as jest.Mock).mockResolvedValue(evidenceReview([
        { file: 'src/a.ts', line: 1, quote: '// Equality, not the bucket compiler' },
        { file: 'src/a.ts', line: 1, quote: 'never written' },
        { file: 'src/missing.ts', line: 1, quote: 'const a' },
        { file: '../outside.ts', line: 1, quote: 'const a' },
      ]));

      const { review } = await service.reviewDiff('diff --git a/file b/file', {
        context: 'ticket PROJ-1: Evidence', repoDir: buildRepo(),
      });

      expect(review.issues[0].evidence).toEqual([
        { file: 'src/a.ts', line: 2, quote: '// Equality, not the bucket compiler' },
      ]);
    });

    it('drops all evidence when no repository directory is known', async () => {
      const { service, aiService } = await buildService();
      (aiService.reviewCode as jest.Mock).mockResolvedValue(
        evidenceReview([{ file: 'src/a.ts', line: 1, quote: 'const a = 1;' }])
      );

      const { review } = await service.reviewDiff('diff --git a/file b/file', { context: 'ticket PROJ-1: Evidence' });

      expect(review.issues[0].evidence).toBeUndefined();
    });

    describe('unevidenced warnings and errors', () => {
      const unevidencedReview = (overrides: Record<string, unknown>) => ({
        ...mockReview,
        approved: true,
        modelApproved: true,
        issues: [{ severity: 'high', message: 'm', file: 'src/a.ts', line: 2 }],
        ...overrides,
      });

      const loggedMessages = (spy: jest.SpyInstance): string[] =>
        spy.mock.calls.filter(([level]) => level === 'WARN').map(([, message]) => message as string);

      it('flags an unevidenced error as unverified, keeps its severity and no longer blocks', async () => {
        const logSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
        const { service, aiService } = await buildService();
        (aiService.reviewCode as jest.Mock).mockResolvedValue(unevidencedReview({}));

        const { review } = await service.reviewDiff('diff --git a/file b/file', {
          context: 'ticket PROJ-1: Evidence', repoDir: buildRepo(),
        });

        expect(review.issues[0]).toEqual(expect.objectContaining({ severity: 'high', unverified: true }));
        expect(review.approved).toBe(true);
        expect(loggedMessages(logSpy).some(message => message.includes('review-stage.evidence_demoted count=1')))
          .toBe(true);
      });

      it('approves an unevidenced error whose risk is below the gate', async () => {
        const { service, aiService } = await buildService();
        (aiService.reviewCode as jest.Mock).mockResolvedValue(unevidencedReview({
          issues: [{ severity: 'high', message: 'm', file: 'src/a.ts', line: 2, risk: 0.1 }],
        }));

        const { review } = await service.reviewDiff('diff --git a/file b/file', {
          context: 'ticket PROJ-1: Evidence', repoDir: buildRepo(),
        });

        expect(review.issues[0]).toEqual(expect.objectContaining({ severity: 'high', unverified: true }));
        expect(review.approved).toBe(true);
      });

      it('keeps a model veto blocking after demotion', async () => {
        const { service, aiService } = await buildService();
        (aiService.reviewCode as jest.Mock).mockResolvedValue(unevidencedReview({
          approved: false,
          modelApproved: false,
          approvalReason: 'Cannot pin the finding to a line',
          issues: [{ severity: 'high', message: 'm', file: 'src/a.ts', line: 2, risk: 0.1 }],
        }));

        const { review } = await service.reviewDiff('diff --git a/file b/file', {
          context: 'ticket PROJ-1: Evidence', repoDir: buildRepo(),
        });

        expect(review.issues[0].severity).toBe('high');
        expect(review.approved).toBe(false);
      });

      it('keeps an evidence-backed error blocking when it has entryPointTrace and concreteTrigger', async () => {
        const { service, aiService } = await buildService();
        (aiService.reviewCode as jest.Mock).mockResolvedValue(unevidencedReview({
          approved: false,
          issues: [{
            severity: 'high', message: 'm', evidence: [{ file: 'src/a.ts', line: 1, quote: 'const a = 1;' }],
            entryPointTrace: { entryPoint: 'x', steps: [{ file: 'src/a.ts', line: 1, quote: 'const a = 1;' }] },
            concreteTrigger: {
              input: 'x', expectedOutput: 'y', actualOutput: 'z',
              triggerPath: [{ file: 'src/a.ts', line: 1, quote: 'const a = 1;' }],
            },
          }],
        }));

        const { review } = await service.reviewDiff('diff --git a/file b/file', {
          context: 'ticket PROJ-1: Evidence', repoDir: buildRepo(),
        });

        expect(review.issues[0].severity).toBe('high');
        expect(review.issues[0].unverified).toBeUndefined();
        expect(review.issues[0].evidenceDemotion).toBeUndefined();
        expect(review.approved).toBe(false);
      });

      const missingFileReview = () => unevidencedReview({
        approved: false,
        issues: [{
          severity: 'high', message: 'm', evidence: [{ file: 'src/missing.ts', line: 1, quote: 'const a' }],
        }],
      });

      it('exempts an error whose cited file is deleted in the diff when it has entryPointTrace and concreteTrigger', async () => {
        const { service, aiService } = await buildService();
        (aiService.reviewCode as jest.Mock).mockResolvedValue(unevidencedReview({
          approved: false,
          issues: [{
            severity: 'high', message: 'm',
            evidence: [{ file: 'src/missing.ts', line: 1, quote: 'const a' }],
            entryPointTrace: { entryPoint: 'x', steps: [{ file: 'src/a.ts', line: 1, quote: 'const a = 1;' }] },
            concreteTrigger: {
              input: 'x', expectedOutput: 'y', actualOutput: 'z',
              triggerPath: [{ file: 'src/a.ts', line: 1, quote: 'const a = 1;' }],
            },
          }],
        }));
        const diff = 'diff --git a/src/missing.ts b/src/missing.ts\ndeleted file mode 100644\n+++ /dev/null\n';

        const { review } = await service.reviewDiff(diff, { context: 'ticket PROJ-1: Evidence', repoDir: buildRepo() });

        expect(review.issues[0].severity).toBe('high');
        expect(review.issues[0].unverified).toBeUndefined();
        expect(review.issues[0].evidenceDemotion).toBeUndefined();
        expect(review.approved).toBe(false);
      });

      it('flags an error whose cited file does not exist in the repository as unverified', async () => {
        const { service, aiService } = await buildService();
        (aiService.reviewCode as jest.Mock).mockResolvedValue(missingFileReview());

        const { review } = await service.reviewDiff('diff --git a/file b/file', {
          context: 'ticket PROJ-1: Evidence', repoDir: buildRepo(),
        });

        expect(review.issues[0]).toEqual(expect.objectContaining({ severity: 'high', unverified: true }));
        expect(review.approved).toBe(true);
      });

      it('skips enforcement and logs it when no repository directory is known', async () => {
        const logSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
        const { service, aiService } = await buildService();
        (aiService.reviewCode as jest.Mock).mockResolvedValue(unevidencedReview({ approved: false }));

        const { review } = await service.reviewDiff('diff --git a/file b/file', { context: 'ticket PROJ-1: Evidence' });

        expect(review.issues[0].severity).toBe('high');
        expect(review.issues[0].unverified).toBeUndefined();
        expect(loggedMessages(logSpy).some(message => message.includes('review-stage.evidence_enforcement_skipped')))
          .toBe(true);
      });

      it('keeps evidence tiers untouched when no repository directory is known', async () => {
        const logSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
        const { service, aiService } = await buildService();
        (aiService.reviewCode as jest.Mock).mockResolvedValue(unevidencedReview({
          approved: false,
          modelApproved: false,
          issues: [{
            severity: 'medium', message: 'm', file: 'src/a.ts', line: 1,
            evidence: [{ file: 'src/a.ts', line: 1, quote: 'const a = 1;' }],
            entryPointTrace: { entryPoint: 'x', steps: [{ file: 'src/a.ts', line: 1, quote: 'const a = 1;' }] },
          }],
        }));

        const { review } = await service.reviewDiff('diff --git a/file b/file', { context: 'ticket PROJ-1: Evidence' });

        expect(review.issues[0].evidenceDemotion).toBeUndefined();
        expect(review.approved).toBe(false);
        expect(loggedMessages(logSpy).some(message => message.includes('review-stage.evidence_tier_demoted')))
          .toBe(false);
      });

      it('demotes a cited error without an entry-point trace to info and approves the review', async () => {
        const logSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
        const { service, aiService } = await buildService();
        (aiService.reviewCode as jest.Mock).mockResolvedValue(unevidencedReview({
          approved: false,
          issues: [{
            severity: 'high', message: 'm', file: 'src/a.ts', line: 1,
            evidence: [{ file: 'src/a.ts', line: 1, quote: 'const a = 1;' }],
          }],
        }));

        const { review } = await service.reviewDiff('diff --git a/file b/file', {
          context: 'ticket PROJ-1: Evidence', repoDir: buildRepo(),
        });

        expect(review.issues[0]).toEqual(expect.objectContaining({ severity: 'high', evidenceDemotion: 'low' }));
        expect(review.issues[0].unverified).toBeUndefined();
        expect(review.approved).toBe(true);
        expect(loggedMessages(logSpy).some(message => message.includes('review-stage.evidence_tier_demoted count=1')))
          .toBe(true);
      });

      it('keeps the approved value when the review carries no modelApproved', async () => {
        const { service, aiService } = await buildService();
        (aiService.reviewCode as jest.Mock).mockResolvedValue(
          unevidencedReview({ approved: false, modelApproved: undefined }),
        );

        const { review } = await service.reviewDiff('diff --git a/file b/file', {
          context: 'ticket PROJ-1: Evidence', repoDir: buildRepo(),
        });

        expect(review.issues[0].severity).toBe('high');
        expect(review.approved).toBe(false);
      });
    });
  });

  it('builds default review guidelines around the provided context', async () => {
    const { service, aiService } = await buildService();

    await service.reviewDiff('diff --git a/file b/file', {
      context: 'ticket PROJ-123: Fix auth callback',
      extraCriteria: ['Accessibility: keyboard flow still works'],
    });

    expect(aiService.reviewCode).toHaveBeenCalledWith(
      'diff --git a/file b/file',
      expect.arrayContaining([
        expect.stringContaining('Clarity'),
        expect.stringContaining('Scope & necessity'),
        expect.stringContaining('ticket PROJ-123: Fix auth callback'),
        'Accessibility: keyboard flow still works',
      ]),
      undefined
    );
  });

  it.each(['Contracts & ripple effects:', 'Documentation:', 'Testing:', 'Scope & necessity:'])(
    'includes the %s criterion in the assembled guidelines',
    async criterionPrefix => {
      const { service, aiService } = await buildService();

      await service.reviewDiff('diff --git a/file b/file', {
        context: 'ticket PROJ-200: Smoke test',
      });

      expect(aiService.reviewCode).toHaveBeenCalledWith(
        'diff --git a/file b/file',
        expect.arrayContaining([expect.stringMatching(new RegExp(`^${criterionPrefix}`))]),
        undefined
      );
    }
  );

  it.each(['Contracts:', 'Ripple effects:'])('has no standalone %s criterion', async removedPrefix => {
    const { service, aiService } = await buildService();

    await service.reviewDiff('diff --git a/file b/file', { context: 'ticket PROJ-200: Smoke test' });

    const guidelines: string[] = (aiService.reviewCode as jest.Mock).mock.calls[0][1];
    expect(guidelines.filter(g => g.startsWith(removedPrefix))).toEqual([]);
  });

  it('keeps ticket and Sonar context when replaceCriteria is enabled', async () => {
    const { service, aiService } = await buildService();

    await service.reviewDiff('diff --git a/file b/file', {
      context: 'ticket PROJ-200: Smoke test',
      additionalContextSections: ['SonarQube analyze findings:\nRule hit'],
      extraCriteria: ['Only check this'],
      replaceCriteria: true,
    });

    expect(aiService.reviewCode).toHaveBeenCalledWith(
      'diff --git a/file b/file',
      expect.arrayContaining([
        expect.stringContaining('ticket PROJ-200: Smoke test'),
        expect.stringContaining('SonarQube analyze findings'),
        'Only check this',
      ]),
      undefined
    );
  });

  it('writes a markdown review artifact for workflow review stage consumers', async () => {
    const { service } = await buildService();
    const tempDir = createManagedTempDir('review');
    const ticketPath = path.join(tempDir, 'PROJ-123.md');
    fs.writeFileSync(ticketPath, '# PROJ-123: Fix auth callback');

    const artifact = service.createReviewArtifact(
      {
        ticketKey: 'PROJ-123',
        content: '# PROJ-123: Fix auth callback',
        path: ticketPath,
      },
      mockReview as any
    );

    expect(fs.readFileSync(path.join(tempDir, 'PROJ-123-review.md'), 'utf-8')).toContain('# Code Review: PROJ-123');

    const reviewMarkdown = fs.readFileSync(path.join(tempDir, 'PROJ-123-review.md'), 'utf-8');
    expect(reviewMarkdown.indexOf('## Summary')).toBeLessThan(reviewMarkdown.indexOf('## Issues'));
    expect(reviewMarkdown.indexOf('## Issues')).toBeLessThan(reviewMarkdown.indexOf('## Call Stack'));
    expect(reviewMarkdown).toContain('Provenance: best-effort');
    expect(reviewMarkdown).toContain('Execution mode: standard');
    expect(reviewMarkdown.indexOf('## Call Stack')).toBeLessThan(reviewMarkdown.indexOf('## State Transition'));
    expect(reviewMarkdown).toContain('TripcomController.syncProduct(productCode, slug)');
    expect(reviewMarkdown).toContain('CanonicalProfileRepository.findLinkedProfiles(canonicalCustomerId)');
    expect(reviewMarkdown).toContain('firstName.dep =');
    expect(reviewMarkdown).toContain('fullName._value = Jane Smith');
    expect(reviewMarkdown.indexOf('## State Transition')).toBeLessThan(reviewMarkdown.indexOf('## Suggestions'));
    expect(reviewMarkdown.indexOf('## Suggestions')).toBeLessThan(reviewMarkdown.indexOf('## Approval Status'));
    expect(reviewMarkdown).toContain('Provenance: best-effort');
    expect(artifact.path).toBe(path.join(tempDir, 'PROJ-123-review.md'));
    expect(artifact.approved).toBe(true);
  });

  it.each([
    ['a model veto with its reason', { approved: false, modelApproved: false, approvalReason: 'Scope is unclear' },
      '✗ Changes requested: model veto — Scope is unclear'],
    ['an approved run', { approved: true, modelApproved: true }, '✔ Approved'],
  ])('writes %s on the Approval Status line', async (_label, overrides, expectedLine) => {
    const { service } = await buildService();
    const tempDir = createManagedTempDir('review');
    const ticketPath = path.join(tempDir, 'PROJ-130.md');
    fs.writeFileSync(ticketPath, '# PROJ-130: Verdict line');

    service.createReviewArtifact(
      { ticketKey: 'PROJ-130', content: '# PROJ-130: Verdict line', path: ticketPath },
      { ...mockReview, issues: [], ...overrides } as any
    );

    const reviewMarkdown = fs.readFileSync(path.join(tempDir, 'PROJ-130-review.md'), 'utf-8');
    expect(reviewMarkdown).toContain(`## Approval Status\n${expectedLine}`);
  });

  it('renders issue-local suggestions and leaves unmatched extras in a trailing section', async () => {
    const { service } = await buildService();
    const tempDir = createManagedTempDir('review');
    const ticketPath = path.join(tempDir, 'PROJ-125.md');
    fs.writeFileSync(ticketPath, '# PROJ-125: Review formatting');

    const artifact = service.createReviewArtifact(
      {
        ticketKey: 'PROJ-125',
        content: '# PROJ-125: Review formatting',
        path: ticketPath,
      },
      {
        ...mockReview,
        issues: [
          {
            severity: 'medium',
            message: 'First issue',
            file: 'src/first.ts',
            line: 10,
            suggestion: 'First suggestion',
            evidence: [{ file: 'src/repository.ts', line: 88 }],
          },
          {
            severity: 'high',
            message: 'Second issue',
            file: 'src/second.ts',
            line: 20,
            suggestion: 'Second suggestion',
          },
        ],
        suggestions: ['Trailing idea'],
      } as any
    );

    const reviewMarkdown = fs.readFileSync(artifact.path, 'utf-8');
    expect(reviewMarkdown).toContain('- [blocking] First issue (src/first.ts:10)');
    expect(reviewMarkdown).toContain('  - Suggestion: First suggestion');
    expect(reviewMarkdown.indexOf('First issue')).toBeLessThan(reviewMarkdown.indexOf('Suggestion: First suggestion'));
    expect(reviewMarkdown.indexOf('Suggestion: First suggestion')).toBeLessThan(reviewMarkdown.indexOf('Second issue'));
    expect(reviewMarkdown).toContain('  - Evidence: src/repository.ts:88');
    expect(reviewMarkdown.match(/Evidence:/g)).toHaveLength(1);
    expect(reviewMarkdown).toContain('## Suggestions');
    expect(reviewMarkdown).toContain('- Trailing idea');
  });

  it('renders the risk and risk-adjusted severity on persisted issue rows', async () => {
    const { service } = await buildService();
    const tempDir = createManagedTempDir('review');
    const ticketPath = path.join(tempDir, 'PROJ-126.md');
    fs.writeFileSync(ticketPath, '# PROJ-126: Risk-adjusted rows');

    const artifact = service.createReviewArtifact(
      {
        ticketKey: 'PROJ-126',
        content: '# PROJ-126: Risk-adjusted rows',
        path: ticketPath,
      },
      {
        ...mockReview,
        issues: [
          { severity: 'high', risk: 0.5, message: 'Unlikely regression', file: 'src/first.ts', line: 10 },
        ],
      } as any
    );

    const reviewMarkdown = fs.readFileSync(artifact.path, 'utf-8');
    expect(reviewMarkdown).toContain('- [risk 0.5, blocking] Unlikely regression (src/first.ts:10)');
  });

  it('marks agent-backed traces as evidence-based when trace payload exists', async () => {
    const { service, aiService, stageAgentService } = await buildService({
      agentEnabled: true,
      reviewBackend: 'agent',
    });
    const { review } = await service.reviewDiff('diff --git a/file b/file', {
      context: 'ticket PROJ-124: Agent-backed review',
      repoDir: '/tmp/repo',
    });

    const tempDir = createManagedTempDir('review-agent');
    const ticketPath = path.join(tempDir, 'PROJ-124.md');
    fs.writeFileSync(ticketPath, '# PROJ-124: Agent-backed review');

    const artifact = service.createReviewArtifact(
      {
        ticketKey: 'PROJ-124',
        content: '# PROJ-124: Agent-backed review',
        path: ticketPath,
      },
      review
    );

    const reviewMarkdown = fs.readFileSync(artifact.path, 'utf-8');
    expect(stageAgentService.reviewCode).toHaveBeenCalled();
    expect(stageAgentService.reviewCode).toHaveBeenCalledWith(
      'diff --git a/file b/file',
      expect.any(Array),
      '/tmp/repo',
      undefined,
      undefined,
      undefined,
      { skillNames: undefined, forkSession: undefined, deferEpilogue: true }
    );
    expect(aiService.reviewCode).not.toHaveBeenCalled();
    expect(review.executionMode).toBe('agent');
    expect(reviewMarkdown).toContain('Execution mode: agent');
    expect(reviewMarkdown).toContain('Provenance: evidence-based');
  });

  it('marks cli-backed traces as evidence-based when trace payload exists', async () => {
    const { service, aiService, stageAgentService } = await buildService({
      agentEnabled: true,
      reviewBackend: 'cli',
      mockStageExecutionMode: 'cli',
    });
    const { review } = await service.reviewDiff('diff --git a/file b/file', {
      context: 'ticket PROJ-129: CLI-backed review',
      repoDir: '/tmp/repo',
    });

    const tempDir = createManagedTempDir('review-cli');
    const ticketPath = path.join(tempDir, 'PROJ-129.md');
    fs.writeFileSync(ticketPath, '# PROJ-129: CLI-backed review');

    const artifact = service.createReviewArtifact(
      {
        ticketKey: 'PROJ-129',
        content: '# PROJ-129: CLI-backed review',
        path: ticketPath,
      },
      review
    );

    const reviewMarkdown = fs.readFileSync(artifact.path, 'utf-8');
    expect(stageAgentService.reviewCode).toHaveBeenCalled();
    expect(stageAgentService.reviewCode).toHaveBeenCalledWith(
      'diff --git a/file b/file',
      expect.any(Array),
      '/tmp/repo',
      undefined,
      undefined,
      undefined,
      { skillNames: undefined, forkSession: undefined, deferEpilogue: true }
    );
    expect(aiService.reviewCode).not.toHaveBeenCalled();
    expect(review.executionMode).toBe('cli');
    expect(reviewMarkdown).toContain('Execution mode: cli');
    expect(reviewMarkdown).toContain('Provenance: evidence-based');
  });

  it.each(['agent', 'cli'] as const)('keeps best-effort provenance in the artifact for %s reviews', async executionMode => {
    const { service } = await buildService();
    const tempDir = createManagedTempDir('review-best-effort');
    const ticketPath = path.join(tempDir, 'PROJ-130.md');
    fs.writeFileSync(ticketPath, '# PROJ-130: Best-effort trace');

    const artifact = service.createReviewArtifact(
      { ticketKey: 'PROJ-130', content: '# PROJ-130: Best-effort trace', path: ticketPath },
      { ...mockReview, executionMode, traceProvenance: 'best-effort' } as any
    );

    const reviewMarkdown = fs.readFileSync(artifact.path, 'utf-8');
    expect(reviewMarkdown).toContain('Provenance: best-effort');
    expect(reviewMarkdown).not.toContain('Provenance: evidence-based');
  });

  it('preserves agent execution mode when the review backend is inferred', async () => {
    const { service, aiService, stageAgentService } = await buildService({
      agentEnabled: true,
    });

    const { review } = await service.reviewDiff('diff --git a/file b/file', {
      context: 'ticket PROJ-127: Inferred agent review',
      repoDir: '/tmp/repo',
    });

    const tempDir = createManagedTempDir('review-agent-default');
    const ticketPath = path.join(tempDir, 'PROJ-127.md');
    fs.writeFileSync(ticketPath, '# PROJ-127: Inferred agent review');

    const artifact = service.createReviewArtifact(
      {
        ticketKey: 'PROJ-127',
        content: '# PROJ-127: Inferred agent review',
        path: ticketPath,
      },
      review
    );

    const reviewMarkdown = fs.readFileSync(artifact.path, 'utf-8');
    expect(stageAgentService.reviewCode).toHaveBeenCalled();
    expect(aiService.reviewCode).not.toHaveBeenCalled();
    expect(review.executionMode).toBe('agent');
    expect(reviewMarkdown).toContain('Execution mode: agent');
    expect(reviewMarkdown).toContain('Provenance: evidence-based');
  });

  it.each(['standard', 'agent', 'cli'] as const)('accepts executionMode "%s" in codeReviewSchema', mode => {
    const result = codeReviewSchema.safeParse({
      summary: 'OK',
      issues: [],
      suggestions: [],
      approved: true,
      executionMode: mode,
    });
    expect(result.success).toBe(true);
  });

  it('rejects an unknown executionMode in codeReviewSchema', () => {
    const result = codeReviewSchema.safeParse({
      summary: 'OK',
      issues: [],
      suggestions: [],
      approved: true,
      executionMode: 'unknown',
    });
    expect(result.success).toBe(false);
  });

  it('propagates empty-response AI errors from the standard review path', async () => {
    const { service, aiService } = await buildService();
    (aiService.reviewCode as jest.Mock).mockRejectedValueOnce(
      new AiProviderError('AI provider returned an empty review response', {
        provider: 'google',
        model: 'gemini-2.5-pro',
      })
    );

    await expect(
      service.reviewDiff('diff --git a/file b/file', {
        context: 'ticket PROJ-126: Empty AI review response',
      })
    ).rejects.toMatchObject({
      message: 'AI provider returned an empty review response',
      details: expect.objectContaining({
        provider: 'google',
        model: 'gemini-2.5-pro',
      }),
    });
  });

  it('should invoke onProgress during diff summarisation when threshold exceeded', async () => {
    const { service } = await buildService({ agentEnabled: false });
    const onProgress = jest.fn();
    const largeFile = 'x'.repeat(50000);
    const diff = `diff --git a/file b/file
--- a/file
+++ b/file
@@ -1 +1 @@
-${largeFile}
+${largeFile}y`;

    await service.reviewDiff(diff, {
      context: 'test context',
      onProgress,
    });

    expect(onProgress).toHaveBeenCalledWith(expect.stringMatching(/Summarising changes in/));
  });

  it('logs and reports a failed diff summarisation attempt before continuing with the raw patch', async () => {
    const { service, aiService } = await buildService({ agentEnabled: false });
    const onProgress = jest.fn();
    const appendSpy = jest.spyOn(require('../common/logger/log-file-writer'), 'appendToLogFile').mockImplementation(() => {});
    (aiService.execute as jest.Mock).mockRejectedValueOnce(new Error('summary offline'));
    const diff = `diff --git a/file b/file\n--- a/file\n+++ b/file\n@@ -1 +1 @@\n-${'x'.repeat(50000)}\n+${'x'.repeat(50000)}y`;

    await service.reviewDiff(diff, { context: 'test context', onProgress });

    expect(onProgress).toHaveBeenCalledWith(expect.stringContaining('Review diff summarisation failed for file'));
    expect(appendSpy).toHaveBeenCalledWith(
      'WARN',
      expect.stringContaining('Review diff summarisation failed for file (original='),
      'review-stage'
    );
    expect(aiService.reviewCode).toHaveBeenCalledWith(expect.stringContaining('diff --git a/file b/file'), expect.any(Array), onProgress);
  });

  it('bounds successful summaries so the diff does not remain oversized', async () => {
    const { service, aiService } = await buildService({ agentEnabled: false });
    const onProgress = jest.fn();
    const appendSpy = jest.spyOn(require('../common/logger/log-file-writer'), 'appendToLogFile').mockImplementation(() => {});
    (aiService.execute as jest.Mock).mockResolvedValue({ content: '- ' + 'y'.repeat(90000) });
    const diff = `diff --git a/file b/file\n--- a/file\n+++ b/file\n@@ -1 +1 @@\n-${'x'.repeat(50000)}\n+${'x'.repeat(50000)}y`;

    await service.reviewDiff(diff, { context: 'test context', onProgress });

    expect(onProgress).not.toHaveBeenCalledWith(expect.stringContaining('Review diff remains oversized after summarisation'));
    expect(appendSpy).not.toHaveBeenCalledWith(
      'WARN',
      expect.stringContaining('Review diff remains oversized after summarisation'),
      'review-stage'
    );
  });

  it('uses stages.review.maxDiffLength from config as the diff threshold', async () => {
    const customThreshold = 200;
    const module = await Test.createTestingModule({
      providers: [
        ReviewStageService,
        { provide: InvestigationService, useValue: { run: jest.fn() } },
        { provide: ModelApprovalService, useValue: createMockModelApprovalService() },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string, fallback?: unknown) => {
              if (key === 'stages.review.maxDiffLength') return customThreshold;
              if (key === 'stages.review.backend') return fallback;
              if (key === 'stages.review.skills') return [];
              return fallback;
            }),
          },
        },
        {
          provide: AiService,
          useValue: {
            reviewCode: jest.fn().mockResolvedValue(mockReview),
            execute: jest.fn().mockResolvedValue({ content: '- '.repeat(200) }),
          },
        },
        {
          provide: StageAgentService,
          useValue: {
            isEnabledForStage: jest.fn().mockReturnValue(false),
            reviewCode: jest.fn().mockResolvedValue({ review: mockReview }),
            chatTurn: jest.fn(),
          },
        },
      ],
    }).compile();

    const service = module.get(ReviewStageService);
    const onProgress = jest.fn();
    const appendSpy = jest.spyOn(require('../common/logger/log-file-writer'), 'appendToLogFile').mockImplementation(() => {});
    const diff = `diff --git a/file b/file\n--- a/file\n+++ b/file\n@@ -1 +1 @@\n-${'x'.repeat(500)}\n+${'x'.repeat(500)}y`;

    await service.reviewDiff(diff, { context: 'test context', onProgress });

    expect(onProgress).toHaveBeenCalledWith(expect.stringContaining(`/${customThreshold} chars`));
    expect(appendSpy).toHaveBeenCalledWith('WARN', expect.stringContaining(`/${customThreshold} chars`), 'review-stage');
  });

  it('batches oversized file summarisation into a single stageAgentService.chatTurn call with batch prompt format', async () => {
    const { service, stageAgentService, aiService } = await buildService({ agentEnabled: true, reviewBackend: 'agent' });
    const largeDiff = `diff --git a/file b/file\n--- a/file\n+++ b/file\n@@ -1 +1 @@\n-${'x'.repeat(50000)}\n+${'x'.repeat(50000)}y`;
    (stageAgentService as any).chatTurn.mockResolvedValue({
      content: '=== FILE: file ===\n- agent summary',
      session: {},
    });

    await service.reviewDiff(largeDiff, { context: 'test context' });

    expect((stageAgentService as any).chatTurn).toHaveBeenCalledTimes(1);
    const call = (stageAgentService as any).chatTurn.mock.calls[0][0];
    expect(call.userMessage).toMatch(/summarise only/i);
    expect(call.userMessage).toContain('File: file');
    expect(call.systemPrompt).toContain('=== FILE: <path> ===');
    expect(typeof call.jsonSchema).toBe('string');
    expect(call.jsonSchema).toContain('summaries');
    expect(call.responseValidator).toEqual(expect.objectContaining({ label: 'batch summary' }));
    expect((aiService as any).execute).not.toHaveBeenCalled();
  });

  it('applies summaries from structured JSON batch responses', async () => {
    const { service, stageAgentService } = await buildService({ agentEnabled: true, reviewBackend: 'agent' });
    const largeDiff = `diff --git a/file b/file\n--- a/file\n+++ b/file\n@@ -1 +1 @@\n-${'x'.repeat(50000)}\n+${'x'.repeat(50000)}y`;
    (stageAgentService as any).chatTurn.mockResolvedValue({
      content: JSON.stringify({ summaries: [{ file: 'file', summary: '- structured summary' }] }),
      session: {},
    });

    await service.reviewDiff(largeDiff, { context: 'test context' });

    const reviewedDiff = (stageAgentService as any).reviewCode.mock.calls[0][0] as string;
    expect(reviewedDiff).toContain('- structured summary');
    expect(reviewedDiff).toContain('(summarised)');
  });

  it('falls back to delimiter parsing when the batch response is not structured JSON', async () => {
    const { service, stageAgentService } = await buildService({ agentEnabled: true, reviewBackend: 'agent' });
    const largeDiff = `diff --git a/file b/file\n--- a/file\n+++ b/file\n@@ -1 +1 @@\n-${'x'.repeat(50000)}\n+${'x'.repeat(50000)}y`;
    (stageAgentService as any).chatTurn.mockResolvedValue({
      content: '=== FILE: file ===\n- delimiter summary',
      session: {},
    });

    await service.reviewDiff(largeDiff, { context: 'test context' });

    const reviewedDiff = (stageAgentService as any).reviewCode.mock.calls[0][0] as string;
    expect(reviewedDiff).toContain('- delimiter summary');
  });

  it('returns an empty Map without logging a parse miss when the structured response has no entries', async () => {
    const { service, stageAgentService } = await buildService({ agentEnabled: true, reviewBackend: 'agent' });
    const appendSpy = jest.spyOn(require('../common/logger/log-file-writer'), 'appendToLogFile').mockImplementation(() => {});
    const largeDiff = `diff --git a/file b/file\n--- a/file\n+++ b/file\n@@ -1 +1 @@\n-${'x'.repeat(50000)}\n+${'x'.repeat(50000)}y`;
    (stageAgentService as any).chatTurn.mockResolvedValue({ content: '{"summaries":[]}', session: {} });

    await service.reviewDiff(largeDiff, { context: 'test context' });

    expect(appendSpy).not.toHaveBeenCalledWith('DEBUG', expect.stringContaining('batch_summary_parse_miss'), expect.anything());
  });

  it('logs a DEBUG parse miss with the raw content head when the batch response is unusable', async () => {
    const { service, stageAgentService } = await buildService({ agentEnabled: true, reviewBackend: 'agent' });
    const appendSpy = jest.spyOn(require('../common/logger/log-file-writer'), 'appendToLogFile').mockImplementation(() => {});
    const largeDiff = `diff --git a/file b/file\n--- a/file\n+++ b/file\n@@ -1 +1 @@\n-${'x'.repeat(50000)}\n+${'x'.repeat(50000)}y`;
    (stageAgentService as any).chatTurn.mockResolvedValue({ content: 'no delimiters here', session: {} });

    await service.reviewDiff(largeDiff, { context: 'test context' });

    expect(appendSpy).toHaveBeenCalledWith(
      'DEBUG',
      expect.stringContaining('review-stage.batch_summary_parse_miss contentChars=18'),
      'review-stage'
    );
    expect(appendSpy).toHaveBeenCalledWith(
      'DEBUG',
      expect.stringContaining('head=no delimiters here'),
      'review-stage'
    );
  });

  it('sends a single chatTurn call for multiple oversized files when they fit within one chunk', async () => {
    const { service, stageAgentService } = await buildService({ agentEnabled: true, reviewBackend: 'agent' });
    const patch = 'x'.repeat(20_000);
    const files = ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts'];
    const diff = files.map(f => `diff --git a/${f} b/${f}\n${patch}`).join('\n');
    (stageAgentService as any).chatTurn.mockResolvedValue({
      content: files.map(f => `=== FILE: ${f} ===\n- changed ${f}`).join('\n'),
      session: {},
    });

    await service.reviewDiff(diff, { context: 'test context' });

    expect((stageAgentService as any).chatTurn).toHaveBeenCalledTimes(1);
    const call = (stageAgentService as any).chatTurn.mock.calls[0][0];
    expect(call.userMessage).toContain('File: a.ts');
    expect(call.userMessage).toContain('File: b.ts');
  });

  it('calls chatTurn once per chunk when selected segments span multiple chunks', async () => {
    const { service, stageAgentService } = await buildService({ agentEnabled: true, reviewBackend: 'agent' });
    const patch = 'x'.repeat(20_000);
    const files = ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts', 'f.ts', 'g.ts'];
    const diff = files.map(f => `diff --git a/${f} b/${f}\n${patch}`).join('\n');
    (stageAgentService as any).chatTurn
      .mockResolvedValueOnce({
        content: ['a.ts', 'b.ts'].map(f => `=== FILE: ${f} ===\n- changed ${f}`).join('\n'),
        session: {},
      })
      .mockResolvedValueOnce({
        content: ['c.ts', 'd.ts'].map(f => `=== FILE: ${f} ===\n- changed ${f}`).join('\n'),
        session: {},
      });

    await service.reviewDiff(diff, { context: 'test context' });

    expect((stageAgentService as any).chatTurn).toHaveBeenCalledTimes(2);
  });

  it('should forward onProgress to stageAgentService.reviewCode when agent backend is enabled', async () => {
    const { service, stageAgentService } = await buildService({ agentEnabled: true });
    const onProgress = jest.fn();

    await service.reviewDiff('diff --git a/file b/file', {
      context: 'test context',
      onProgress,
    });

    expect(stageAgentService.reviewCode).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Array),
      undefined,
      undefined,
      undefined,
      onProgress,
      { skillNames: undefined, forkSession: undefined, deferEpilogue: true }
    );
  });

  it('should forward onProgress to aiService.reviewCode when agent backend is disabled', async () => {
    const { service, aiService } = await buildService({ agentEnabled: false });
    const onProgress = jest.fn();

    await service.reviewDiff('diff --git a/file b/file', {
      context: 'test context',
      onProgress,
    });

    expect(aiService.reviewCode).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Array),
      onProgress
    );
  });

  describe('agent parse-error recovery', () => {
    it('recovers a valid review via validateReviewJson when the agent throws a parse AiProviderError', async () => {
      const recoveredReview = {
        ...mockReview,
        executionMode: 'standard' as const,
        repairStrategy: 'validation' as const,
      };
      const { service, stageAgentService, aiService } = await buildService({
        agentEnabled: true,
        reviewBackend: 'agent',
      });
      (stageAgentService.reviewCode as jest.Mock).mockRejectedValueOnce(
        new AiProviderError('Review JSON could not be corrected', {
          response: JSON.stringify({
            summary: mockReview.summary,
            issues: [],
            suggestions: mockReview.suggestions,
            approved: mockReview.approved,
          }),
        }, true, 'parse')
      );
      const svc = aiService as unknown as Record<string, unknown>;
      svc.validateReviewJson = jest.fn().mockResolvedValue(recoveredReview);

      const { review } = await service.reviewDiff('diff --git a/file b/file', {
        context: 'ticket PROJ-REC: Recovery test',
        repoDir: '/tmp/repo',
      });

      expect(review.executionMode).toBe('standard');
      expect(review.repairStrategy).toBe('validation');
      expect(svc.validateReviewJson).toHaveBeenCalledWith(
        expect.any(String),
        'diff --git a/file b/file'
      );
    });

    it('recovers a veto without approvalReason through validateReviewJson', async () => {
      const vetoWithoutReason = JSON.stringify({
        summary: mockReview.summary, issues: [], suggestions: [], approved: false,
      });
      const recoveredReview = {
        ...mockReview,
        approved: false,
        modelApproved: false,
        approvalReason: 'Cannot pin the finding to a line',
        executionMode: 'standard' as const,
        repairStrategy: 'validation' as const,
      };
      const { service, stageAgentService, aiService } = await buildService({
        agentEnabled: true,
        reviewBackend: 'agent',
      });
      (stageAgentService.reviewCode as jest.Mock).mockRejectedValueOnce(
        new AiProviderError('approvalReason is required when approved is false', {
          response: vetoWithoutReason,
        }, true, 'parse')
      );
      const svc = aiService as unknown as Record<string, unknown>;
      svc.validateReviewJson = jest.fn().mockResolvedValue(recoveredReview);

      const { review } = await service.reviewDiff('diff --git a/file b/file', {
        context: 'ticket PROJ-VETO: Veto recovery',
        repoDir: '/tmp/repo',
      });

      expect(svc.validateReviewJson).toHaveBeenCalledTimes(1);
      expect(svc.validateReviewJson).toHaveBeenCalledWith(vetoWithoutReason, 'diff --git a/file b/file');
      expect(review.approvalReason).toBe('Cannot pin the finding to a line');
    });

    it('rethrows non-parse AiProviderErrors from the agent without recovery', async () => {
      const { service, stageAgentService } = await buildService({
        agentEnabled: true,
        reviewBackend: 'agent',
      });
      (stageAgentService.reviewCode as jest.Mock).mockRejectedValueOnce(
        new AiProviderError('API rate limit exceeded', {}, false, 'api')
      );

      await expect(
        service.reviewDiff('diff --git a/file b/file', {
          context: 'ticket PROJ-NREC: Non-recoverable',
          repoDir: '/tmp/repo',
        })
      ).rejects.toMatchObject({ message: 'API rate limit exceeded' });
    });
  });

  describe('reviewViaAgent', () => {
    it('surfaces sessionId from agent backend on success', async () => {
      const { service, stageAgentService } = await buildService({ agentEnabled: true });
      (stageAgentService.reviewCode as jest.Mock).mockResolvedValue({
        review: { ...mockReview, executionMode: 'agent' as const },
        sessionId: 'review-sess-1',
      });

      const result = await service.reviewDiff('diff', { context: 'ticket PROJ-SID: Session ID test' });

      expect(result.sessionId).toBe('review-sess-1');
    });

    it('preserves sessionId through parse error recovery', async () => {
      const { service, stageAgentService, aiService } = await buildService({
        agentEnabled: true,
        reviewBackend: 'agent',
      });
      (stageAgentService.reviewCode as jest.Mock).mockRejectedValueOnce(
        new AiProviderError('parse fail', {
          response: JSON.stringify({ summary: 'ok', issues: [], suggestions: [], approved: true }),
          sessionId: 'review-sess-2',
        }, true, 'parse')
      );
      const svc = aiService as unknown as Record<string, unknown>;
      svc.validateReviewJson = jest.fn().mockResolvedValue({ ...mockReview, executionMode: 'standard' as const });

      const result = await service.reviewDiff('diff', { context: 'ticket PROJ-SID2: Session ID recovery' });

      expect(result.sessionId).toBe('review-sess-2');
    });

    const warning = (file: string) => ({
      severity: 'medium' as const, message: 'm', file, line: 1, quote: 'q',
      evidence: [{ file, line: 1, quote: 'q', note: 'n' }],
    });
    const shortReview = () => ({
      review: { ...mockReview, executionMode: 'agent' as const, issues: [warning('a.ts'), warning('b.ts')] },
      sessionId: 'review-sess-3',
    });

    describe('code delegation', () => {
      const backedIssue = {
        severity: 'medium' as const, message: 'Null deref', file: 'a.ts', line: 1,
        evidence: [{ file: 'a.ts', line: 1, quote: 'x', note: '[R1] confirmed by caller' }],
      };
      const unbackedIssue = { severity: 'medium' as const, message: 'Null deref' };
      const reviewResult = (issues: unknown[], sessionId: string) => ({
        review: { ...mockReview, executionMode: 'agent' as const, issues },
        sessionId, subAgentDispatches: 0,
      });
      const loggedLines = (appendSpy: jest.SpyInstance): string[] =>
        appendSpy.mock.calls.map(call => call[1] as string);

      it('investigates once with the review profile and the diff', async () => {
        const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
        const { service, investigationService, stageAgentService } = await buildService({
          agentEnabled: true, reviewDelegation: 'code',
        });
        (stageAgentService.reviewCode as jest.Mock).mockResolvedValue(reviewResult([backedIssue], 'sess-1'));

        await service.reviewDiff('the-diff', { context: 'ticket PROJ-CODE1: code', repoDir: '/repo' });

        expect(investigationService.run).toHaveBeenCalledTimes(1);
        const [runOptions] = (investigationService.run as jest.Mock).mock.calls[0];
        expect(runOptions.profile).toBe(reviewProfile);
        expect(runOptions.input).toContain('the-diff');
        expect(runOptions.repoDir).toBe('/repo');
        expect(runOptions.target).toEqual({ backend: 'agent' });
        expect(runOptions.concurrency).toBeUndefined();
        expect(runOptions.logContext).toBe('review-stage');
        expect(loggedLines(appendSpy)).toContain('review.delegation.gated mode=code');
      });

      it('passes the configured investigation concurrency to the investigation run', async () => {
        jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
        const { service, investigationService, stageAgentService } = await buildService({
          agentEnabled: true, reviewDelegation: 'code', reviewInvestigationConcurrency: 2,
        });
        (stageAgentService.reviewCode as jest.Mock).mockResolvedValue(reviewResult([backedIssue], 'sess-1'));

        await service.reviewDiff('the-diff', { context: 'ticket PROJ-CODE1: code', repoDir: '/repo' });

        const [runOptions] = (investigationService.run as jest.Mock).mock.calls[0];
        expect(runOptions.concurrency).toBe(2);
      });

      it('passes the delegation mode and rendered reports to the agent review', async () => {
        const { service, stageAgentService } = await buildService({ agentEnabled: true, reviewDelegation: 'code' });
        (stageAgentService.reviewCode as jest.Mock).mockResolvedValue(reviewResult([backedIssue], 'sess-1'));

        await service.reviewDiff('diff', { context: 'ticket PROJ-CODE2: code' });

        expect(stageAgentService.reviewCode).toHaveBeenCalledTimes(1);
        const opts = (stageAgentService.reviewCode as jest.Mock).mock.calls[0][6];
        expect(opts).toEqual(expect.objectContaining({
          delegation: 'code', investigationReports: renderReportsSection(investigationRun), deferEpilogue: true,
        }));
      });

      it('accepts a report-backed issue without a delegation retry and sends the epilogue once', async () => {
        const { service, stageAgentService } = await buildService({ agentEnabled: true, reviewDelegation: 'code' });
        (stageAgentService.reviewCode as jest.Mock).mockResolvedValue(reviewResult([backedIssue], 'sess-1'));

        const result = await service.reviewDiff('diff', { context: 'ticket PROJ-CODE3: code' });

        expect(stageAgentService.reviewCode).toHaveBeenCalledTimes(1);
        expect(stageAgentService.sendReviewEpilogue).toHaveBeenCalledTimes(1);
        expect((stageAgentService.sendReviewEpilogue as jest.Mock).mock.calls[0][0].sessionId).toBe('sess-1');
        expect(result.sessionId).toBe('sess-1');
      });

      it('resumes the first session once when an issue is unbacked', async () => {
        const { service, stageAgentService } = await buildService({ agentEnabled: true, reviewDelegation: 'code' });
        const reviewCode = stageAgentService.reviewCode as jest.Mock;
        reviewCode.mockResolvedValueOnce(reviewResult([unbackedIssue], 'sess-1'));
        reviewCode.mockResolvedValueOnce(reviewResult([backedIssue], 'sess-2'));

        const result = await service.reviewDiff('diff', { context: 'ticket PROJ-CODE4: code' });

        expect(reviewCode).toHaveBeenCalledTimes(2);
        const [, retryGuidelines, , , resumeId, , retryOpts] = reviewCode.mock.calls[1];
        expect(resumeId).toBe('sess-1');
        expect(retryOpts).toEqual(expect.objectContaining({ forkSession: false, delegation: 'code' }));
        expect(retryGuidelines.at(-1)).toContain('[report-backing] finding 1: Null deref');
        expect(stageAgentService.sendReviewEpilogue).toHaveBeenCalledTimes(1);
        expect((stageAgentService.sendReviewEpilogue as jest.Mock).mock.calls[0][0].sessionId).toBe('sess-2');
        expect(result.sessionId).toBe('sess-2');
      });

      it('rejects with InvestigationBlockedError when the retry is still unbacked', async () => {
        const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
        const { service, stageAgentService } = await buildService({ agentEnabled: true, reviewDelegation: 'code' });
        const reviewCode = stageAgentService.reviewCode as jest.Mock;
        reviewCode.mockResolvedValue(reviewResult([unbackedIssue], 'sess-1'));

        const outcome = service.reviewDiff('diff', { context: 'ticket PROJ-CODE5: code' });

        await expect(outcome).rejects.toBeInstanceOf(InvestigationBlockedError);
        await expect(outcome).rejects.toThrow('Blocked: 1 finding(s) not backed by an investigation report');
        expect(reviewCode).toHaveBeenCalledTimes(2);
        expect(loggedLines(appendSpy)).toContain('investigation.blocked stage=review unbacked=finding 1');
      });

      it('checks a review recovered from a parse error for report backing', async () => {
        const { service, stageAgentService, aiService } = await buildService({
          agentEnabled: true, reviewDelegation: 'code',
        });
        const reviewCode = stageAgentService.reviewCode as jest.Mock;
        reviewCode.mockRejectedValue(new AiProviderError('bad json', {
          response: '{}', sessionId: 'sess-1',
        }, true, 'parse'));
        (aiService as unknown as Record<string, jest.Mock>).validateReviewJson = jest.fn().mockResolvedValue({
          ...mockReview, executionMode: 'standard' as const, issues: [unbackedIssue],
        });

        const outcome = service.reviewDiff('diff', { context: 'ticket PROJ-CODE6: code' });

        await expect(outcome).rejects.toBeInstanceOf(InvestigationBlockedError);
        expect(reviewCode).toHaveBeenCalledTimes(2);
      });

      it('sends the epilogue for a backed review recovered from a parse error', async () => {
        const { service, stageAgentService, aiService } = await buildService({
          agentEnabled: true, reviewDelegation: 'code',
        });
        (stageAgentService.reviewCode as jest.Mock).mockRejectedValue(new AiProviderError('bad json', {
          response: '{}', sessionId: 'sess-1',
        }, true, 'parse'));
        (aiService as unknown as Record<string, jest.Mock>).validateReviewJson = jest.fn().mockResolvedValue({
          ...mockReview, executionMode: 'standard' as const, issues: [backedIssue],
        });

        const result = await service.reviewDiff('diff', { context: 'ticket PROJ-CODE7: code' });

        expect(result.sessionId).toBe('sess-1');
        expect(stageAgentService.sendReviewEpilogue).toHaveBeenCalledTimes(1);
      });

      it('ignores code delegation when the review stage is not agent-enabled', async () => {
        const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
        const { service, aiService, investigationService, stageAgentService } = await buildService({
          agentEnabled: false, reviewDelegation: 'code',
        });

        await service.reviewDiff('the-diff', { context: 'ticket PROJ-CODE6: code' });

        expect(aiService.reviewCode).toHaveBeenCalledTimes(1);
        const [diffArg, guidelinesArg] = (aiService.reviewCode as jest.Mock).mock.calls[0];
        expect(diffArg).toBe('the-diff');
        expect(guidelinesArg.length).toBeGreaterThan(0);
        expect(investigationService.run).not.toHaveBeenCalled();
        expect(stageAgentService.reviewCode).not.toHaveBeenCalled();
        expect(loggedLines(appendSpy)).toContain('review.delegation.ignored reason=standard-backend');
      });

      it('does not investigate in model mode', async () => {
        const { service, investigationService, stageAgentService } = await buildService({
          agentEnabled: true, reviewDelegation: 'model',
        });
        (stageAgentService.reviewCode as jest.Mock).mockResolvedValue({ ...shortReview(), subAgentDispatches: 2 });

        await service.reviewDiff('diff', { context: 'ticket PROJ-CODE7: model' });

        expect(investigationService.run).not.toHaveBeenCalled();
        const opts = (stageAgentService.reviewCode as jest.Mock).mock.calls[0][6];
        expect(opts.delegation).toBeUndefined();
        expect(opts.investigationReports).toBeUndefined();
      });
    });

    describe('delegation shortfall', () => {
      afterEach(() => jest.restoreAllMocks());

      it('defers the first epilogue and sends it once when the review meets the requirement', async () => {
        const { service, stageAgentService } = await buildService({ agentEnabled: true });
        const reviewCode = stageAgentService.reviewCode as jest.Mock;
        reviewCode.mockResolvedValue({ ...shortReview(), subAgentDispatches: 2 });
        const sendReviewEpilogue = stageAgentService.sendReviewEpilogue as jest.Mock;

        await service.reviewDiff('diff', { context: 'ticket PROJ-EPI1: enough', repoDir: '/repo' });

        expect(reviewCode).toHaveBeenCalledTimes(1);
        expect(reviewCode.mock.calls[0][6]).toEqual(expect.objectContaining({ deferEpilogue: true }));
        expect(sendReviewEpilogue).toHaveBeenCalledTimes(1);
        expect(sendReviewEpilogue.mock.calls[0][0]).toEqual(expect.objectContaining({
          sessionId: 'review-sess-3', repoDir: '/repo',
        }));
      });

      it('defers the delegation retry epilogue and sends it once for the retried review', async () => {
        const { service, stageAgentService } = await buildService({ agentEnabled: true });
        const reviewCode = stageAgentService.reviewCode as jest.Mock;
        const sendReviewEpilogue = stageAgentService.sendReviewEpilogue as jest.Mock;
        reviewCode.mockResolvedValueOnce({ ...shortReview(), subAgentDispatches: 1 });
        reviewCode.mockResolvedValueOnce({ ...shortReview(), subAgentDispatches: 1 });

        await service.reviewDiff('diff', { context: 'ticket PROJ-EPI2: retried' });

        expect(reviewCode).toHaveBeenCalledTimes(2);
        expect(reviewCode.mock.calls[1][6]).toEqual(expect.objectContaining({ deferEpilogue: true }));
        expect(sendReviewEpilogue.mock.calls).toHaveLength(1);
        expect(sendReviewEpilogue.mock.calls[0][0].sessionId).toBe('review-sess-3');
      });

      it('sends the first review epilogue when the retry fails', async () => {
        const { service, stageAgentService } = await buildService({ agentEnabled: true });
        const reviewCode = stageAgentService.reviewCode as jest.Mock;
        reviewCode.mockResolvedValueOnce({ ...shortReview(), subAgentDispatches: 1 });
        reviewCode.mockRejectedValueOnce(new Error('retry failed'));
        jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
        const sendReviewEpilogue = stageAgentService.sendReviewEpilogue as jest.Mock;

        await service.reviewDiff('diff', { context: 'ticket PROJ-EPI3: retry fails' });

        expect(sendReviewEpilogue).toHaveBeenCalledTimes(1);
        expect(sendReviewEpilogue.mock.calls[0][0]).toEqual(expect.objectContaining({ sessionId: 'review-sess-3' }));
      });

      it('resumes the session once when fewer investigators ran than required', async () => {
        const { service, stageAgentService } = await buildService({ agentEnabled: true });
        const reviewCode = stageAgentService.reviewCode as jest.Mock;
        reviewCode.mockResolvedValueOnce({ ...shortReview(), subAgentDispatches: 1 });
        reviewCode.mockResolvedValueOnce({ ...shortReview(), subAgentDispatches: 2 });

        await service.reviewDiff('diff', { context: 'ticket PROJ-DEL: delegation retry' });

        expect(reviewCode).toHaveBeenCalledTimes(2);
        const [, retryGuidelines, , , resumeId] = reviewCode.mock.calls[1];
        expect(resumeId).toBe('review-sess-3');
        expect(retryGuidelines.at(-1)).toContain('review-evidence-delegation-required');
        expect(retryGuidelines.at(-1)).toContain('expected 2, saw 1');
      });

      it('retries without a resume id when the first review returned no session', async () => {
        const { service, stageAgentService } = await buildService({ agentEnabled: true });
        const reviewCode = stageAgentService.reviewCode as jest.Mock;
        const { sessionId: _omitted, ...noSession } = shortReview();
        reviewCode.mockResolvedValue({ ...noSession, subAgentDispatches: 0 });

        await service.reviewDiff('diff', { context: 'ticket PROJ-DEL4: no session' });

        expect(reviewCode).toHaveBeenCalledTimes(2);
        expect(reviewCode.mock.calls[1][4]).toBeUndefined();
      });

      it('logs the required and seen dispatch counts when the review meets the requirement', async () => {
        const { service, stageAgentService } = await buildService({ agentEnabled: true });
        const reviewCode = stageAgentService.reviewCode as jest.Mock;
        reviewCode.mockResolvedValue({ ...shortReview(), subAgentDispatches: 3 });
        const logSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);

        await service.reviewDiff('diff', { context: 'ticket PROJ-COUNT: enough dispatches' });

        expect(reviewCode).toHaveBeenCalledTimes(1);
        const countLines = logSpy.mock.calls.filter(([, message]) => String(message).includes('review.delegation.count'));
        expect(countLines).toStrictEqual([['INFO', 'review.delegation.count required=2 seen=3', 'review-stage']]);
      });

      it('does not retry when the dispatch count is unknown', async () => {
        const { service, stageAgentService } = await buildService({ agentEnabled: true });
        const reviewCode = stageAgentService.reviewCode as jest.Mock;
        reviewCode.mockResolvedValue(shortReview());

        const logSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);

        await service.reviewDiff('diff', { context: 'ticket PROJ-DEL2: no count' });

        expect(reviewCode).toHaveBeenCalledTimes(1);
        const unverifiable = logSpy.mock.calls.filter(call => String(call[1]).includes('review.delegation.unverifiable'));
        expect(unverifiable).toHaveLength(1);
        logSpy.mockRestore();
      });

      it('keeps the review after a single retry when still short', async () => {
        const { service, stageAgentService } = await buildService({ agentEnabled: true });
        const reviewCode = stageAgentService.reviewCode as jest.Mock;
        reviewCode.mockResolvedValue({ ...shortReview(), subAgentDispatches: 0 });

        const result = await service.reviewDiff('diff', { context: 'ticket PROJ-DEL3: still short' });

        expect(reviewCode).toHaveBeenCalledTimes(2);
        expect(result.sessionId).toBe('review-sess-3');
      });

      it('keeps the first review and logs a WARN when the retry call fails', async () => {
        const { service, stageAgentService } = await buildService({ agentEnabled: true });
        const reviewCode = stageAgentService.reviewCode as jest.Mock;
        reviewCode.mockResolvedValueOnce({ ...shortReview(), subAgentDispatches: 1 });
        reviewCode.mockRejectedValueOnce(new Error('retry failed'));
        const logSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
        const baseline = await buildService({ agentEnabled: true });
        (baseline.stageAgentService.reviewCode as jest.Mock).mockResolvedValueOnce({
          ...shortReview(), subAgentDispatches: 2,
        });
        const firstReview = await baseline.service.reviewDiff('diff', { context: 'ticket PROJ-DEL5: retry fails' });

        const result = await service.reviewDiff('diff', { context: 'ticket PROJ-DEL5: retry fails' });

        expect(reviewCode).toHaveBeenCalledTimes(2);
        expect(reviewCode.mock.calls[1][4]).toBe('review-sess-3');
        expect(result).toEqual(firstReview);
        const retryFailed = logSpy.mock.calls.filter(
          ([level, message]) => level === 'WARN' && String(message).includes('review.delegation.retry-failed retry failed'),
        );
        expect(retryFailed).toHaveLength(1);
      });

      it('sums dispatch counts from first and retry turns when both have a session id', async () => {
        const { service, stageAgentService } = await buildService({ agentEnabled: true });
        const reviewCode = stageAgentService.reviewCode as jest.Mock;
        reviewCode.mockResolvedValueOnce({ ...shortReview(), subAgentDispatches: 1 });
        reviewCode.mockResolvedValueOnce({ ...shortReview(), subAgentDispatches: 1 });
        const logSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);

        await service.reviewDiff('diff', { context: 'ticket PROJ-SUM: both turns' });

        expect(reviewCode).toHaveBeenCalledTimes(2);
        const [, retryGuidelines, , , resumeId] = reviewCode.mock.calls[1];
        expect(resumeId).toBe('review-sess-3');
        expect(retryGuidelines.at(-1)).toContain('review-evidence-delegation-required');
        const persisted = logSpy.mock.calls.filter(call => String(call[1]).includes('review.delegation.shortfall-persisted'));
        expect(persisted).toHaveLength(0);
        logSpy.mockRestore();
      });

      it('counts only the retry turn when the first has no session id', async () => {
        const { service, stageAgentService } = await buildService({ agentEnabled: true });
        const reviewCode = stageAgentService.reviewCode as jest.Mock;
        const { sessionId: _omitted, ...noSession } = shortReview();
        reviewCode.mockResolvedValueOnce({ ...noSession, subAgentDispatches: 0 });
        reviewCode.mockResolvedValueOnce({ ...shortReview(), subAgentDispatches: 1 });
        const logSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);

        await service.reviewDiff('diff', { context: 'ticket PROJ-FRESH: no session' });

        expect(reviewCode).toHaveBeenCalledTimes(2);
        expect(reviewCode.mock.calls[1][4]).toBeUndefined();
        const persisted = logSpy.mock.calls.filter(call => call[0] === 'WARN' && String(call[1]).includes('review.delegation.shortfall-persisted'));
        expect(persisted).toHaveLength(1);
        expect(persisted[0][1]).toContain('expected 2, saw 1');
        logSpy.mockRestore();
      });

      it('logs shortfall when the sum is still below required', async () => {
        const { service, stageAgentService } = await buildService({ agentEnabled: true });
        const reviewCode = stageAgentService.reviewCode as jest.Mock;
        const threeWarnings = {
          review: { ...mockReview, executionMode: 'agent' as const, issues: [warning('a.ts'), warning('b.ts'), warning('c.ts')] },
          sessionId: 'review-sess-4',
        };
        reviewCode.mockResolvedValueOnce({ ...threeWarnings, subAgentDispatches: 0 });
        reviewCode.mockResolvedValueOnce({ ...threeWarnings, subAgentDispatches: 1 });
        const logSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);

        await service.reviewDiff('diff', { context: 'ticket PROJ-MULTI: three warnings' });

        expect(reviewCode).toHaveBeenCalledTimes(2);
        const [, retryGuidelines, , , resumeId] = reviewCode.mock.calls[1];
        expect(resumeId).toBe('review-sess-4');
        expect(retryGuidelines.at(-1)).toContain('review-evidence-delegation-required');
        const persisted = logSpy.mock.calls.filter(call => call[0] === 'WARN' && String(call[1]).includes('review.delegation.shortfall-persisted'));
        expect(persisted).toHaveLength(1);
        expect(persisted[0][1]).toContain('expected 3, saw 1');
        logSpy.mockRestore();
      });
    });

    describe('outstanding sub-agent guard', () => {
      const enoughDispatches = { subAgentDispatches: 2 };
      const loggedLines = (spy: jest.SpyInstance, level: string): string[] => spy.mock.calls
        .filter(call => call[0] === level)
        .map(call => String(call[1]));

      afterEach(() => jest.restoreAllMocks());

      it('does not retry when no sub-agent is outstanding', async () => {
        const { service, stageAgentService } = await buildService({ agentEnabled: true });
        const reviewCode = stageAgentService.reviewCode as jest.Mock;
        reviewCode.mockResolvedValueOnce({ ...shortReview(), ...enoughDispatches, outstandingSubAgents: 0 });

        await service.reviewDiff('diff', { context: 'ticket PROJ-OUT1: none outstanding' });

        expect(reviewCode.mock.calls).toHaveLength(1);
      });

      it('resumes the session once when sub-agent results were not awaited', async () => {
        const { service, stageAgentService } = await buildService({ agentEnabled: true });
        const reviewCode = stageAgentService.reviewCode as jest.Mock;
        const first = shortReview();
        const retried = {
          ...first, review: { ...first.review, summary: 'second review' },
          ...enoughDispatches, outstandingSubAgents: 0, sessionId: 'review-sess-5',
        };
        reviewCode.mockResolvedValueOnce({ ...shortReview(), ...enoughDispatches, outstandingSubAgents: 2 });
        reviewCode.mockResolvedValueOnce(retried);
        const logSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);

        const result = await service.reviewDiff('diff', { context: 'ticket PROJ-OUT2: outstanding' });

        expect(reviewCode.mock.calls).toHaveLength(2);
        const [, retryGuidelines, , , resumeId] = reviewCode.mock.calls[1];
        expect(resumeId).toBe('review-sess-3');
        expect(retryGuidelines.at(-1)).toContain('outstanding sub-agent');
        expect(result.sessionId).toBe('review-sess-5');
        expect(result.review.summary).toBe('second review');
        expect(loggedLines(logSpy, 'INFO')).toContain('review.subagents.outstanding count=2 retrying');
      });

      it('keeps the retried review and warns when sub-agents are still outstanding', async () => {
        const { service, stageAgentService } = await buildService({ agentEnabled: true });
        const reviewCode = stageAgentService.reviewCode as jest.Mock;
        reviewCode.mockResolvedValueOnce({ ...shortReview(), ...enoughDispatches, outstandingSubAgents: 2 });
        const first = shortReview();
        reviewCode.mockResolvedValueOnce({
          ...first, review: { ...first.review, summary: 'second review' },
          ...enoughDispatches, outstandingSubAgents: 2, sessionId: 'review-sess-6',
        });
        const logSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);

        const result = await service.reviewDiff('diff', { context: 'ticket PROJ-OUT3: still outstanding' });

        expect(reviewCode.mock.calls).toHaveLength(2);
        expect(result.sessionId).toBe('review-sess-6');
        expect(result.review.summary).toBe('second review');
        expect(loggedLines(logSpy, 'WARN')).toContain('review.subagents.outstanding-persisted count=2');
      });

      it('keeps the first review when the retry throws', async () => {
        const { service, stageAgentService } = await buildService({ agentEnabled: true });
        const reviewCode = stageAgentService.reviewCode as jest.Mock;
        reviewCode.mockResolvedValueOnce({ ...shortReview(), ...enoughDispatches, outstandingSubAgents: 1 });
        reviewCode.mockRejectedValueOnce(new Error('retry exploded'));
        const logSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);

        const result = await service.reviewDiff('diff', { context: 'ticket PROJ-OUT4: retry throws' });

        expect(reviewCode.mock.calls).toHaveLength(2);
        expect(result.sessionId).toBe('review-sess-3');
        expect(loggedLines(logSpy, 'WARN')).toContain('review.subagents.retry-failed retry exploded');
      });

      const fourWarnings = [warning('a.ts'), warning('b.ts'), warning('c.ts'), warning('d.ts')];
      const persistedShortfalls = (spy: jest.SpyInstance): string[] => loggedLines(spy, 'WARN')
        .filter(line => line.startsWith('review.delegation.shortfall-persisted'));

      it('re-checks evidence delegation on the outstanding-retry result', async () => {
        const { service, stageAgentService } = await buildService({ agentEnabled: true });
        const reviewCode = stageAgentService.reviewCode as jest.Mock;
        const first = shortReview();
        reviewCode.mockResolvedValueOnce({ ...first, ...enoughDispatches, outstandingSubAgents: 2 });
        reviewCode.mockResolvedValueOnce({
          review: { ...first.review, issues: fourWarnings }, sessionId: 'review-sess-4',
          subAgentDispatches: 0, outstandingSubAgents: 0,
        });
        const logSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);

        await service.reviewDiff('diff', { context: 'ticket PROJ-OUT5: recheck' });

        expect(reviewCode.mock.calls).toHaveLength(2);
        const persisted = persistedShortfalls(logSpy);
        expect(persisted).toHaveLength(1);
        expect(persisted[0]).toContain('expected 4, saw 2');
      });

      it('runs the short-delegation retry before the outstanding-sub-agent retry', async () => {
        const { service, stageAgentService } = await buildService({ agentEnabled: true });
        const reviewCode = stageAgentService.reviewCode as jest.Mock;
        reviewCode.mockResolvedValueOnce({ ...shortReview(), subAgentDispatches: 1 });
        reviewCode.mockResolvedValueOnce({ ...shortReview(), subAgentDispatches: 2, outstandingSubAgents: 2 });
        reviewCode.mockResolvedValueOnce({ ...shortReview(), subAgentDispatches: 2, outstandingSubAgents: 0 });
        jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);

        await service.reviewDiff('diff', { context: 'ticket PROJ-OUT7: retry order' });

        expect(reviewCode).toHaveBeenCalledTimes(3);
        const lastGuidelines = (callIndex: number): string => reviewCode.mock.calls[callIndex][1].at(-1);
        expect(lastGuidelines(1)).toContain('review-evidence-delegation-required');
        expect(lastGuidelines(1)).not.toContain('outstanding sub-agent');
        expect(lastGuidelines(2)).toContain('outstanding sub-agent');
      });

      it('counts the original run when both retries ran', async () => {
        const { service, stageAgentService } = await buildService({ agentEnabled: true });
        const reviewCode = stageAgentService.reviewCode as jest.Mock;
        const first = shortReview();
        reviewCode.mockResolvedValueOnce({ ...first, subAgentDispatches: 1 });
        reviewCode.mockResolvedValueOnce({ ...shortReview(), subAgentDispatches: 1, outstandingSubAgents: 2 });
        reviewCode.mockResolvedValueOnce({
          review: { ...first.review, issues: fourWarnings }, sessionId: 'review-sess-4',
          subAgentDispatches: 1, outstandingSubAgents: 0,
        });
        const logSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);

        await service.reviewDiff('diff', { context: 'ticket PROJ-OUT6: both retries' });

        expect(reviewCode.mock.calls).toHaveLength(3);
        const persisted = persistedShortfalls(logSpy);
        expect(persisted).toHaveLength(1);
        expect(persisted[0]).toContain('expected 4, saw 3');
      });

      it('does not re-check delegation when the outstanding retry throws', async () => {
        const { service, stageAgentService } = await buildService({ agentEnabled: true });
        const reviewCode = stageAgentService.reviewCode as jest.Mock;
        reviewCode.mockResolvedValueOnce({ ...shortReview(), ...enoughDispatches, outstandingSubAgents: 1 });
        reviewCode.mockRejectedValueOnce(new Error('retry exploded'));
        const logSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);

        await service.reviewDiff('diff', { context: 'ticket PROJ-OUT7: no recheck' });

        expect(reviewCode.mock.calls).toHaveLength(2);
        expect(persistedShortfalls(logSpy)).toHaveLength(0);
      });

      it('tags the outstanding retry with REVIEW_OUTSTANDING_SUBAGENTS_RULE_ID', async () => {
        const { service, stageAgentService } = await buildService({ agentEnabled: true });
        const reviewCode = stageAgentService.reviewCode as jest.Mock;
        reviewCode.mockResolvedValueOnce({ ...shortReview(), ...enoughDispatches, outstandingSubAgents: 2 });
        reviewCode.mockResolvedValueOnce({ ...shortReview(), ...enoughDispatches, outstandingSubAgents: 0 });
        jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);

        await service.reviewDiff('diff', { context: 'ticket PROJ-OUT8: tag' });

        expect(reviewCode.mock.calls).toHaveLength(2);
        expect(reviewCode.mock.calls[1][1].at(-1)).toMatch(new RegExp(`^\\[${REVIEW_OUTSTANDING_SUBAGENTS_RULE_ID}\\]`));
      });

      it('lets only the outstanding-retry review send an epilogue', async () => {
        const { service, stageAgentService } = await buildService({ agentEnabled: true });
        const reviewCode = stageAgentService.reviewCode as jest.Mock;
        reviewCode.mockResolvedValueOnce({ ...shortReview(), ...enoughDispatches, outstandingSubAgents: 2 });
        reviewCode.mockResolvedValueOnce({ ...shortReview(), ...enoughDispatches, outstandingSubAgents: 0 });
        jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);

        await service.reviewDiff('diff', { context: 'ticket PROJ-OUT9: epilogue' });

        expect(reviewCode).toHaveBeenCalledTimes(2);
        expect(reviewCode.mock.calls[0][6]).toEqual(expect.objectContaining({ deferEpilogue: true }));
        expect(reviewCode.mock.calls[1][6]?.deferEpilogue).toBeFalsy();
        expect(stageAgentService.sendReviewEpilogue).not.toHaveBeenCalled();
      });

      it('sends the first review epilogue when the outstanding retry fails', async () => {
        const { service, stageAgentService } = await buildService({ agentEnabled: true });
        const reviewCode = stageAgentService.reviewCode as jest.Mock;
        reviewCode.mockResolvedValueOnce({ ...shortReview(), ...enoughDispatches, outstandingSubAgents: 2 });
        reviewCode.mockRejectedValueOnce(new Error('retry exploded'));
        jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
        const sendReviewEpilogue = stageAgentService.sendReviewEpilogue as jest.Mock;

        await service.reviewDiff('diff', { context: 'ticket PROJ-OUT10: epilogue on failure' });

        expect(reviewCode).toHaveBeenCalledTimes(2);
        expect(sendReviewEpilogue).toHaveBeenCalledTimes(1);
        expect(sendReviewEpilogue.mock.calls[0][0]).toEqual(expect.objectContaining({ sessionId: 'review-sess-3' }));
      });

      it('sends exactly one epilogue when both retries succeed', async () => {
        const { service, stageAgentService } = await buildService({ agentEnabled: true });
        const reviewCode = stageAgentService.reviewCode as jest.Mock;
        reviewCode.mockResolvedValueOnce({ ...shortReview(), subAgentDispatches: 1 });
        reviewCode.mockResolvedValueOnce({ ...shortReview(), subAgentDispatches: 1, outstandingSubAgents: 2, sessionId: 'review-sess-7' });
        reviewCode.mockResolvedValueOnce({ ...shortReview(), subAgentDispatches: 1, outstandingSubAgents: 0, sessionId: 'review-sess-8' });
        jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);

        await service.reviewDiff('diff', { context: 'ticket PROJ-OUT11: both retries' });

        expect(reviewCode.mock.calls).toHaveLength(3);
        expect(reviewCode.mock.calls[0][6]).toEqual(expect.objectContaining({ deferEpilogue: true }));
        expect(reviewCode.mock.calls[1][6]).toEqual(expect.objectContaining({ deferEpilogue: true }));
        expect(reviewCode.mock.calls[2][6]?.deferEpilogue).toBeFalsy();
        expect(stageAgentService.sendReviewEpilogue).not.toHaveBeenCalled();
      });

      it('sends the delegation retry epilogue once when the outstanding retry fails', async () => {
        const { service, stageAgentService } = await buildService({ agentEnabled: true });
        const reviewCode = stageAgentService.reviewCode as jest.Mock;
        reviewCode.mockResolvedValueOnce({ ...shortReview(), subAgentDispatches: 1 });
        reviewCode.mockResolvedValueOnce({ ...shortReview(), subAgentDispatches: 1, outstandingSubAgents: 2, sessionId: 'review-sess-7' });
        reviewCode.mockRejectedValueOnce(new Error('retry exploded'));
        jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
        const sendReviewEpilogue = stageAgentService.sendReviewEpilogue as jest.Mock;

        await service.reviewDiff('diff', { context: 'ticket PROJ-OUT12: delegation then fails' });

        expect(reviewCode.mock.calls).toHaveLength(3);
        expect(sendReviewEpilogue.mock.calls).toHaveLength(1);
        expect(sendReviewEpilogue.mock.calls[0][0]).toEqual(expect.objectContaining({ sessionId: 'review-sess-7' }));
      });
    });
  });

  describe('Comments guideline and commentPolicyEnabled suppression', () => {
    it('includes the Comments guideline when commentPolicyEnabled is not set', async () => {
      const { service, aiService } = await buildService();

      await service.reviewDiff('diff --git a/file b/file', { context: 'ctx' });

      expect(aiService.reviewCode).toHaveBeenCalledWith(
        expect.any(String),
        expect.arrayContaining([expect.stringContaining('Comments:')]),
        undefined
      );
    });

    it('includes the Comments guideline when commentPolicyEnabled is false', async () => {
      const { service, aiService } = await buildService();

      await service.reviewDiff('diff --git a/file b/file', { context: 'ctx', commentPolicyEnabled: false });

      expect(aiService.reviewCode).toHaveBeenCalledWith(
        expect.any(String),
        expect.arrayContaining([expect.stringContaining('Comments:')]),
        undefined
      );
    });

    it('excludes only the Comments guideline when commentPolicyEnabled is true', async () => {
      const { service, aiService } = await buildService();

      await service.reviewDiff('diff --git a/file b/file', { context: 'ctx', commentPolicyEnabled: true });

      const guidelines: string[] = (aiService.reviewCode as jest.Mock).mock.calls[0][1];
      expect(guidelines.filter(g => g.startsWith('Comments:'))).toEqual([]);
      expect(guidelines.some(g => g.startsWith('Clarity:'))).toBe(true);
      expect(guidelines.length).toBeGreaterThan(0);
    });
  });

  describe('Accessibility guideline and UI environment detection', () => {
    const buildUiRepo = (): string => {
      const repoDir = createManagedTempDir('review-ui');
      fs.writeFileSync(path.join(repoDir, 'tailwind.config.ts'), 'export default {};\n');
      return repoDir;
    };

    const reviewedGuidelines = async (repoDir?: string): Promise<string[]> => {
      const { service, aiService } = await buildService();
      await service.reviewDiff('diff --git a/file b/file', { context: 'ctx', repoDir });
      return (aiService.reviewCode as jest.Mock).mock.calls[0][1];
    };

    it('includes the Accessibility guideline when the repository has a UI environment', async () => {
      const guidelines = await reviewedGuidelines(buildUiRepo());

      expect(guidelines.some(g => g.startsWith('Accessibility:'))).toBe(true);
    });

    it('includes the Accessibility guideline when only a workspace package has a UI environment', async () => {
      const repoDir = createManagedTempDir('review-ui-workspace');
      const feDir = path.join(repoDir, 'packages/fe');
      fs.mkdirSync(path.join(feDir, 'pages'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({ name: 'root', workspaces: ['packages/*'] }));
      fs.writeFileSync(path.join(feDir, 'package.json'), JSON.stringify({ name: '@app/fe', dependencies: { nuxt: '^3.0.0' } }));
      fs.writeFileSync(path.join(feDir, 'tailwind.config.js'), 'module.exports = {};\n');
      fs.writeFileSync(path.join(feDir, 'pages', 'index.vue'), '<template><div /></template>\n');

      const guidelines = await reviewedGuidelines(repoDir);

      expect(guidelines.some(g => g.startsWith('Accessibility:'))).toBe(true);
    });

    it('excludes the Accessibility guideline when the repository has no UI environment', async () => {
      const guidelines = await reviewedGuidelines(createManagedTempDir('review-no-ui'));

      expect(guidelines.filter(g => g.startsWith('Accessibility:'))).toEqual([]);
      expect(guidelines.some(g => g.startsWith('Clarity:'))).toBe(true);
    });

    it('excludes the Accessibility guideline when no repository directory is known', async () => {
      const guidelines = await reviewedGuidelines();

      expect(guidelines.filter(g => g.startsWith('Accessibility:'))).toEqual([]);
    });
  });

  describe('buildReviewArtifact', () => {
    afterEach(() => jest.restoreAllMocks());

    it('includes repoScope in the artifact path when provided', async () => {
      const { service } = await buildService();
      const artifact = service.buildReviewArtifact(
        { ticketKey: 'PROJ-300', content: '# PROJ-300', path: '/tmp/.wf/PROJ-300.md' },
        { summary: 'ok', issues: [], suggestions: [], approved: true } as any,
        undefined,
        'repo-a',
      );

      expect(artifact.path).toBe('/tmp/.wf/PROJ-300-repo-a-review.md');
    });

    it('omits repoScope suffix when repoScope is absent', async () => {
      const { service } = await buildService();
      const artifact = service.buildReviewArtifact(
        { ticketKey: 'PROJ-301', content: '# PROJ-301', path: '/tmp/.wf/PROJ-301.md' },
        { summary: 'ok', issues: [], suggestions: [], approved: true } as any,
      );

      expect(artifact.path).toBe('/tmp/.wf/PROJ-301-review.md');
    });
  });
});
