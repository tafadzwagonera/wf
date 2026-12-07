import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { AiService } from '../../integrations/ai/ai.service';
import { ReviewStageService } from './review-stage.service';
import { UiVerificationStageService } from '../../review/ui-verification-stage.service';
import { StageAgentService } from '../../integrations/ai/stage-agent.service';
import { codeReviewSchema } from '../../common/types/review.schema';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { AiProviderError } from '../../common/utils/errors';
import * as logFileWriter from '../../common/logger/log-file-writer';
import { createTempDir as createManagedTempDir } from '../../common/testing/temp-dir';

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

  const buildService = async ({
    agentEnabled = false,
    reviewBackend,
    reviewSkills,
    mockStageExecutionMode = 'agent',
    uiVerification,
  }: {
    uiVerification?: { runIfEnabled: jest.Mock };
    agentEnabled?: boolean;
    reviewBackend?: 'agent' | 'cli' | 'standard';
    reviewSkills?: string[];
    mockStageExecutionMode?: 'agent' | 'cli';
  } = {}) => {
    const module = await Test.createTestingModule({
      providers: [
        ReviewStageService,
        ...(uiVerification ? [{ provide: UiVerificationStageService, useValue: uiVerification }] : []),
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string, fallback?: unknown) => {
              if (key === 'stages.review.backend') return reviewBackend ?? fallback;
              if (key === 'stages.review.skills') return reviewSkills;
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
          },
        },
      ],
    }).compile();

    return {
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
            severity: 'warning', message: 'breaks consumer',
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

  describe('issue evidence verification', () => {
    const evidenceReview = (evidence: unknown[]) => ({
      ...mockReview,
      issues: [{ severity: 'warning', message: 'm', file: 'src/a.ts', line: 2, evidence }],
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
        issues: [{ severity: 'error', message: 'm', file: 'src/a.ts', line: 2 }],
        ...overrides,
      });

      const loggedMessages = (spy: jest.SpyInstance): string[] =>
        spy.mock.calls.filter(([level]) => level === 'WARN').map(([, message]) => message as string);

      it('flags an unevidenced error as unverified, keeps its severity and still blocks', async () => {
        const logSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
        const { service, aiService } = await buildService();
        (aiService.reviewCode as jest.Mock).mockResolvedValue(unevidencedReview({}));

        const { review } = await service.reviewDiff('diff --git a/file b/file', {
          context: 'ticket PROJ-1: Evidence', repoDir: buildRepo(),
        });

        expect(review.issues[0]).toEqual(expect.objectContaining({ severity: 'error', unverified: true }));
        expect(review.approved).toBe(false);
        expect(loggedMessages(logSpy).some(message => message.includes('review-stage.evidence_demoted count=1')))
          .toBe(true);
      });

      it('approves an unevidenced error whose risk is below the gate', async () => {
        const { service, aiService } = await buildService();
        (aiService.reviewCode as jest.Mock).mockResolvedValue(unevidencedReview({
          issues: [{ severity: 'error', message: 'm', file: 'src/a.ts', line: 2, risk: 0.1 }],
        }));

        const { review } = await service.reviewDiff('diff --git a/file b/file', {
          context: 'ticket PROJ-1: Evidence', repoDir: buildRepo(),
        });

        expect(review.issues[0]).toEqual(expect.objectContaining({ severity: 'error', unverified: true }));
        expect(review.approved).toBe(true);
      });

      it('keeps a model veto blocking after demotion', async () => {
        const { service, aiService } = await buildService();
        (aiService.reviewCode as jest.Mock).mockResolvedValue(unevidencedReview({
          approved: false,
          modelApproved: false,
          approvalReason: 'Cannot pin the finding to a line',
          issues: [{ severity: 'error', message: 'm', file: 'src/a.ts', line: 2, risk: 0.1 }],
        }));

        const { review } = await service.reviewDiff('diff --git a/file b/file', {
          context: 'ticket PROJ-1: Evidence', repoDir: buildRepo(),
        });

        expect(review.issues[0].severity).toBe('error');
        expect(review.approved).toBe(false);
      });

      it('keeps an evidence-backed error blocking when it has entryPointTrace and concreteTrigger', async () => {
        const { service, aiService } = await buildService();
        (aiService.reviewCode as jest.Mock).mockResolvedValue(unevidencedReview({
          approved: false,
          issues: [{
            severity: 'error', message: 'm', evidence: [{ file: 'src/a.ts', line: 1, quote: 'const a = 1;' }],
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

        expect(review.issues[0].severity).toBe('error');
        expect(review.issues[0].unverified).toBeUndefined();
        expect(review.issues[0].evidenceDemotion).toBeUndefined();
        expect(review.approved).toBe(false);
      });

      const missingFileReview = () => unevidencedReview({
        approved: false,
        issues: [{
          severity: 'error', message: 'm', evidence: [{ file: 'src/missing.ts', line: 1, quote: 'const a' }],
        }],
      });

      it('exempts an error whose cited file is deleted in the diff when it has entryPointTrace and concreteTrigger', async () => {
        const { service, aiService } = await buildService();
        (aiService.reviewCode as jest.Mock).mockResolvedValue(unevidencedReview({
          approved: false,
          issues: [{
            severity: 'error', message: 'm',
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

        expect(review.issues[0].severity).toBe('error');
        expect(review.issues[0].unverified).toBeUndefined();
        expect(review.issues[0].evidenceDemotion).toBeUndefined();
        expect(review.approved).toBe(false);
      });

      it('demotes an error whose cited file does not exist in the repository', async () => {
        const { service, aiService } = await buildService();
        (aiService.reviewCode as jest.Mock).mockResolvedValue(missingFileReview());

        const { review } = await service.reviewDiff('diff --git a/file b/file', {
          context: 'ticket PROJ-1: Evidence', repoDir: buildRepo(),
        });

        expect(review.issues[0]).toEqual(expect.objectContaining({ severity: 'error', unverified: true }));
        expect(review.approved).toBe(false);
      });

      it('skips enforcement and logs it when no repository directory is known', async () => {
        const logSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
        const { service, aiService } = await buildService();
        (aiService.reviewCode as jest.Mock).mockResolvedValue(unevidencedReview({ approved: false }));

        const { review } = await service.reviewDiff('diff --git a/file b/file', { context: 'ticket PROJ-1: Evidence' });

        expect(review.issues[0].severity).toBe('error');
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
            severity: 'warning', message: 'm', file: 'src/a.ts', line: 1,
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
            severity: 'error', message: 'm', file: 'src/a.ts', line: 1,
            evidence: [{ file: 'src/a.ts', line: 1, quote: 'const a = 1;' }],
          }],
        }));

        const { review } = await service.reviewDiff('diff --git a/file b/file', {
          context: 'ticket PROJ-1: Evidence', repoDir: buildRepo(),
        });

        expect(review.issues[0]).toEqual(expect.objectContaining({ severity: 'error', evidenceDemotion: 'info' }));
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

        expect(review.issues[0].severity).toBe('error');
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

  it.each(['Contracts', 'Ripple effects', 'Documentation', 'Testing', 'Accessibility', 'Scope & necessity'])(
    'includes the %s criterion in the assembled guidelines',
    async criterion => {
      const { service, aiService } = await buildService();

      await service.reviewDiff('diff --git a/file b/file', {
        context: 'ticket PROJ-200: Smoke test',
      });

      expect(aiService.reviewCode).toHaveBeenCalledWith(
        'diff --git a/file b/file',
        expect.arrayContaining([expect.stringContaining(criterion)]),
        undefined
      );
    }
  );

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
            severity: 'warning',
            message: 'First issue',
            file: 'src/first.ts',
            line: 10,
            suggestion: 'First suggestion',
            evidence: [{ file: 'src/repository.ts', line: 88 }],
          },
          {
            severity: 'error',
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
    expect(reviewMarkdown).toContain('- [warning] First issue (src/first.ts:10)');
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
          { severity: 'error', risk: 0.5, message: 'Unlikely regression', file: 'src/first.ts', line: 10 },
        ],
      } as any
    );

    const reviewMarkdown = fs.readFileSync(artifact.path, 'utf-8');
    expect(reviewMarkdown).toContain('- [error → warning (risk 0.5)] Unlikely regression (src/first.ts:10)');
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
      { skillNames: undefined, forkSession: undefined }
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
      { skillNames: undefined, forkSession: undefined }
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
    const appendSpy = jest.spyOn(require('../../common/logger/log-file-writer'), 'appendToLogFile').mockImplementation(() => {});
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
    const appendSpy = jest.spyOn(require('../../common/logger/log-file-writer'), 'appendToLogFile').mockImplementation(() => {});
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
    const appendSpy = jest.spyOn(require('../../common/logger/log-file-writer'), 'appendToLogFile').mockImplementation(() => {});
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
    const appendSpy = jest.spyOn(require('../../common/logger/log-file-writer'), 'appendToLogFile').mockImplementation(() => {});
    const largeDiff = `diff --git a/file b/file\n--- a/file\n+++ b/file\n@@ -1 +1 @@\n-${'x'.repeat(50000)}\n+${'x'.repeat(50000)}y`;
    (stageAgentService as any).chatTurn.mockResolvedValue({ content: '{"summaries":[]}', session: {} });

    await service.reviewDiff(largeDiff, { context: 'test context' });

    expect(appendSpy).not.toHaveBeenCalledWith('DEBUG', expect.stringContaining('batch_summary_parse_miss'), expect.anything());
  });

  it('logs a DEBUG parse miss with the raw content head when the batch response is unusable', async () => {
    const { service, stageAgentService } = await buildService({ agentEnabled: true, reviewBackend: 'agent' });
    const appendSpy = jest.spyOn(require('../../common/logger/log-file-writer'), 'appendToLogFile').mockImplementation(() => {});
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
      { skillNames: undefined, forkSession: undefined }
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

  describe('UI evidence', () => {
    afterEach(() => jest.restoreAllMocks());

    const buildEvidenceDir = (): string => {
      const dir = createManagedTempDir('review-ui-evidence');
      fs.mkdirSync(path.join(dir, 'title'));
      fs.writeFileSync(path.join(dir, 'title', 'screenshot-1.png'), 'png');
      return dir;
    };

    const uiEvidenceReview = (uiEvidence: unknown[]) => ({
      ...mockReview,
      approved: true,
      modelApproved: true,
      issues: [{ severity: 'error', message: 'Heading missing', file: 'src/a.ts', line: 2, uiEvidence }],
    });

    it('keeps an error backed by an existing UI evidence file from being demoted', async () => {
      jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
      const { service, aiService } = await buildService();
      (aiService.reviewCode as jest.Mock).mockResolvedValue(
        uiEvidenceReview([{ scenario: 'title', file: 'screenshot-1.png' }]),
      );

      const { review } = await service.reviewDiff('diff --git a/file b/file', {
        context: 'ticket PROJ-1: UI', repoDir: createManagedTempDir('review-ui-repo'), uiEvidenceDir: buildEvidenceDir(),
      });

      expect(review.issues[0].unverified).toBeUndefined();
      expect(review.issues[0].uiEvidence).toEqual([{ scenario: 'title', file: 'screenshot-1.png' }]);
    });

    it('demotes an error whose UI evidence file does not exist', async () => {
      jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
      const { service, aiService } = await buildService();
      (aiService.reviewCode as jest.Mock).mockResolvedValue(
        uiEvidenceReview([{ scenario: 'title', file: 'missing.png' }]),
      );

      const { review } = await service.reviewDiff('diff --git a/file b/file', {
        context: 'ticket PROJ-1: UI', repoDir: createManagedTempDir('review-ui-repo'), uiEvidenceDir: buildEvidenceDir(),
      });

      expect(review.issues[0]).toEqual(expect.objectContaining({ unverified: true }));
      expect(review.issues[0].uiEvidence).toBeUndefined();
    });

    describe('UI verification orchestration', () => {
      const evidence = { evidenceDir: '/ev', baseUrl: 'http://127.0.0.1:4173', scenarios: [] };
      const buildUiService = (stop: jest.Mock) => ({ runIfEnabled: jest.fn().mockResolvedValue({ evidence, stop }) });

      it('runs UI verification and passes its evidence to reviewCode, then stops the server', async () => {
        const stop = jest.fn().mockResolvedValue(undefined);
        const uiVerification = buildUiService(stop);
        const { service, stageAgentService } = await buildService({ agentEnabled: true, uiVerification });

        await service.reviewDiff('diff --git a/file b/file', {
          context: 'ticket PROJ-1: UI', repoDir: '/repo', uiEvidenceDir: '/ev',
        });

        expect(uiVerification.runIfEnabled).toHaveBeenCalledWith(expect.objectContaining({
          repoDir: '/repo', evidenceDir: '/ev', ticketContext: 'ticket PROJ-1: UI',
        }));
        const reviewOpts = (stageAgentService.reviewCode as jest.Mock).mock.calls[0][6];
        expect(reviewOpts.uiEvidence).toEqual(evidence);
        expect(stop).toHaveBeenCalledTimes(1);
      });

      it('stops the server even when reviewCode throws', async () => {
        const stop = jest.fn().mockResolvedValue(undefined);
        const { service, stageAgentService } = await buildService({
          agentEnabled: true, uiVerification: buildUiService(stop),
        });
        (stageAgentService.reviewCode as jest.Mock).mockRejectedValue(new Error('review blew up'));

        await expect(service.reviewDiff('diff --git a/file b/file', {
          context: 'ticket PROJ-1: UI', repoDir: '/repo', uiEvidenceDir: '/ev',
        })).rejects.toThrow('review blew up');

        expect(stop).toHaveBeenCalledTimes(1);
      });

      it('does not run UI verification without a repository or evidence directory', async () => {
        const uiVerification = buildUiService(jest.fn());
        const { service } = await buildService({ agentEnabled: true, uiVerification });

        await service.reviewDiff('diff --git a/file b/file', { context: 'ticket PROJ-1: UI', repoDir: '/repo' });
        await service.reviewDiff('diff --git a/file b/file', { context: 'ticket PROJ-1: UI', uiEvidenceDir: '/ev' });

        expect(uiVerification.runIfEnabled).not.toHaveBeenCalled();
      });

      it('returns the UI scenarios in the review result', async () => {
        const passed = { name: 'Home', slug: 'home', route: '/', status: 'passed', durationMs: 5, steps: [] };
        const failed = { name: 'Login', slug: 'login', route: '/login', status: 'failed', durationMs: 7, steps: [] };
        const report = { status: 'ran', evidenceDir: '/ev', scenarios: [passed, failed] };
        const uiVerification = {
          runIfEnabled: jest.fn().mockResolvedValue({ report, evidence, stop: jest.fn().mockResolvedValue(undefined) }),
        };
        const { service } = await buildService({ agentEnabled: true, uiVerification });

        const result = await service.reviewDiff('diff --git a/file b/file', {
          context: 'ticket PROJ-1: UI', repoDir: '/repo', uiEvidenceDir: '/ev',
        });

        expect(result.uiVerification).toEqual({ status: 'ran', evidenceDir: '/ev', scenarios: [passed, failed] });
        expect(uiVerification.runIfEnabled).toHaveBeenCalledTimes(1);
        expect(uiVerification.runIfEnabled.mock.calls[0][0].evidenceDir).toBe('/ev');
      });

      it('returns the skip reason in the review result when UI verification is skipped', async () => {
        const report = { status: 'skipped', reason: 'review backend is agent' };
        const uiVerification = { runIfEnabled: jest.fn().mockResolvedValue({ report }) };
        const { service, stageAgentService } = await buildService({ agentEnabled: true, uiVerification });

        const result = await service.reviewDiff('diff --git a/file b/file', {
          context: 'ticket PROJ-1: UI', repoDir: '/repo', uiEvidenceDir: '/ev',
        });

        expect(result.uiVerification).toEqual({ status: 'skipped', reason: 'review backend is agent' });
        expect(uiVerification.runIfEnabled).toHaveBeenCalledTimes(1);
        expect(uiVerification.runIfEnabled.mock.calls[0][0].evidenceDir).toBe('/ev');
        expect((stageAgentService.reviewCode as jest.Mock).mock.calls[0][6].uiEvidence).toBeUndefined();
      });

      it('reviews normally without evidence when UI verification is skipped', async () => {
        const uiVerification = { runIfEnabled: jest.fn().mockResolvedValue(undefined) };
        const { service, stageAgentService } = await buildService({ agentEnabled: true, uiVerification });

        await service.reviewDiff('diff --git a/file b/file', {
          context: 'ticket PROJ-1: UI', repoDir: '/repo', uiEvidenceDir: '/ev',
        });

        expect((stageAgentService.reviewCode as jest.Mock).mock.calls[0][6].uiEvidence).toBeUndefined();
      });
    });

    it('renders a UI evidence line in the persisted review markdown', async () => {
      const { service } = await buildService();
      const dir = createManagedTempDir('review-ui-artifact');
      const artifact = {
        review: {
          summary: 's', suggestions: [], approved: true,
          issues: [{
            severity: 'warning', message: 'Heading missing',
            uiEvidence: [{ scenario: 'title', file: 'screenshot-1.png', note: 'no h1' }],
          }],
        },
        path: path.join(dir, 'PROJ-1-review.md'),
        approved: true,
      } as any;

      service.persistReviewArtifact(artifact, 'PROJ-1');

      expect(fs.readFileSync(artifact.path, 'utf8')).toContain('  - UI evidence: title/screenshot-1.png — no h1');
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
