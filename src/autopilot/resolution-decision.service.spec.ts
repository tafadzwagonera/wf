import { InvestigationService } from '../investigation';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { AiService } from '../integrations/ai/ai.service';
import { CODE_REVIEW_POST_PROCESSOR } from '../integrations/ai/review-injection.tokens';
import { StageAgentService } from '../integrations/ai/stage-agent.service';
import { appendToLogFile } from '../common/logger/log-file-writer';
import {
  AiProviderError,
  ConfigurationError,
  ERROR_CODE,
  ExecutionError,
  GitError,
  ValidationError,
} from '../common/errors/app.error';
import {
  buildResolutionDecisionOutputSchema,
  reviewResolutionDecisionSchema,
  type CodeIssue,
} from '../common/types/review.schema';
import { resolveDefaultStageBackend } from '../config/stage-backend-defaults';
import { postProcessCodeReview } from '../review/code-review-post-processing';
import { ModelApprovalService } from '../review/model-approval.service';
import { ReviewStageService } from '../review/review-stage.service';
import type { ReviewResolutionChoice } from '../review/review-resolution-menu';
import { ReviewResolutionDecisionService } from './resolution-decision.service';

jest.mock('../common/logger/log-file-writer', () => ({ appendToLogFile: jest.fn() }));

const mockAppendToLogFile = appendToLogFile as jest.Mock;

type ReviewConfig = {
  provider?: string;
  backend?: string;
  model?: string;
  maxDiffLength?: number;
  approval?: Record<string, string>;
  ai?: Array<{ provider: string; backend?: string }>;
};

const buildConfig = (review: ReviewConfig) => () => {
  const { ai, ...stagesReview } = review;
  return { stages: { review: stagesReview }, ai: { providers: ai } };
};

const allowedChoices = ['resolve-all', 'resolve-errors-warnings', 'exit'] as const;

const decideParams = {
  issues: [{ severity: 'error', message: 'bad' } as CodeIssue],
  diff: 'diff-body',
  repoDir: '/repo',
  allowedChoices: [...allowedChoices],
};

const resolveAllReply = { content: '{"choice":"resolve-all","reason":"r"}' };

describe('ReviewResolutionDecisionService', () => {
  let mockExecute: jest.Mock;
  let runResolutionDecisionPromptSpy: jest.SpyInstance;

  const createService = async (review: ReviewConfig): Promise<ReviewResolutionDecisionService> => {
    const module = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ ignoreEnvFile: true, load: [buildConfig(review)] })],
      providers: [
        ModelApprovalService,
        ReviewStageService,
        StageAgentService,
        ReviewResolutionDecisionService,
        { provide: AiService, useValue: { execute: mockExecute } },
        { provide: InvestigationService, useValue: { run: jest.fn() } },
        { provide: CODE_REVIEW_POST_PROCESSOR, useValue: postProcessCodeReview },
      ],
    }).compile();
    runResolutionDecisionPromptSpy = jest
      .spyOn(module.get(StageAgentService), 'runResolutionDecisionPrompt')
      .mockResolvedValue(resolveAllReply);
    return module.get(ReviewResolutionDecisionService);
  };

  beforeEach(() => {
    mockExecute = jest.fn().mockResolvedValue(resolveAllReply);
    mockAppendToLogFile.mockReset();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('when choosing the model', () => {
    it('uses the approval provider and model when approval is configured', async () => {
      const service = await createService({
        provider: 'anthropic', model: 'claude-x', approval: { provider: 'openai', model: 'gpt-x', backend: 'standard' },
      });

      await service.decide(decideParams);

      expect(mockExecute).toHaveBeenCalledTimes(1);
      expect(mockExecute.mock.calls[0][0]).toMatchObject({
        stage: 'review', provider: 'openai', model: 'gpt-x',
        structuredOutput: { name: 'review_resolution_decision' },
      });
    });

    it('uses the review provider and model when approval is not configured', async () => {
      const service = await createService({ provider: 'anthropic', model: 'claude-x', backend: 'standard' });

      await service.decide(decideParams);

      expect(mockExecute).toHaveBeenCalledTimes(1);
      expect(mockExecute.mock.calls[0][0]).toMatchObject({ provider: 'anthropic', model: 'claude-x' });
      expect(mockExecute.mock.calls[0][0].structuredOutput.schema).toEqual(
        buildResolutionDecisionOutputSchema(decideParams.allowedChoices),
      );
    });

    it('uses the review stage default backend when the review backend is unset', async () => {
      const service = await createService({ provider: 'anthropic' });

      await expect(service.decide(decideParams)).resolves.toBe('resolve-all');

      expect(runResolutionDecisionPromptSpy).toHaveBeenCalledTimes(1);
      expect(runResolutionDecisionPromptSpy.mock.calls[0][0]).toMatchObject({
        providerOverride: 'anthropic',
        backendOverride: resolveDefaultStageBackend('review'),
      });
      expect(mockExecute).not.toHaveBeenCalled();
    });

    it('routes an agent backend to the stage agent with the provider override', async () => {
      const service = await createService({ provider: 'anthropic', model: 'claude-x', backend: 'cli' });

      await service.decide(decideParams);

      expect(mockExecute).not.toHaveBeenCalled();
      expect(runResolutionDecisionPromptSpy).toHaveBeenCalledTimes(1);
      expect(runResolutionDecisionPromptSpy.mock.calls[0][0]).toMatchObject({
        providerOverride: 'anthropic', modelOverride: 'claude-x', backendOverride: 'cli', repoDir: '/repo',
        structuredOutput: { name: 'review_resolution_decision' },
      });
    });
  });

  describe('when reading the reply', () => {
    it('resolves to the choice the model picked', async () => {
      mockExecute.mockResolvedValue({ content: '{"choice":"resolve-errors-warnings","reason":"r"}' });
      const service = await createService({ provider: 'anthropic', backend: 'standard' });

      await expect(service.decide(decideParams)).resolves.toBe('resolve-errors-warnings');

      expect(mockExecute).toHaveBeenCalledTimes(1);
      expect(mockExecute.mock.calls[0][0]).toMatchObject({
        stage: 'review', provider: 'anthropic', structuredOutput: { name: 'review_resolution_decision' },
      });
    });

    it('rejects a choice that is not in the allowed choices', async () => {
      mockExecute.mockResolvedValue({ content: '{"choice":"resolve-errors-warnings","reason":"r"}' });
      const service = await createService({ provider: 'anthropic', backend: 'standard' });

      const rejection = await service
        .decide({ ...decideParams, allowedChoices: ['resolve-all', 'exit'] })
        .catch((error: unknown) => error);

      expect(mockExecute).toHaveBeenCalledTimes(1);
      expect(mockExecute.mock.calls[0][0]).toMatchObject({ stage: 'review', provider: 'anthropic' });
      expect(rejection).toBeInstanceOf(ValidationError);
      expect((rejection as Error).message).toMatch(/^Review resolution decision failed: Model chose/);
      expect((rejection as Error).message).toContain('resolve-errors-warnings');
    });
  });

  describe('when the provider fails', () => {
    describe('when the provider reply is malformed', () => {
      it.each([
        ['is not JSON', 'not json', 'Review resolution decision failed'],
        ['omits the reason', '{"choice":"resolve-all"}', 'reason'],
        ['has an empty reason', '{"choice":"resolve-all","reason":""}', 'reason'],
        ['has a whitespace-only reason', '{"choice":"resolve-all","reason":"   "}', 'reason'],
      ])('rejects as a parse error when the reply %s', async (_label, content, expectedText) => {
        mockExecute.mockResolvedValue({ content });
        const service = await createService({ provider: 'anthropic', backend: 'standard' });

        const rejection = await service.decide(decideParams).catch((error: unknown) => error);

        expect(mockExecute).toHaveBeenCalledTimes(1);
        expect(mockExecute.mock.calls[0][0].structuredOutput.name).toBe('review_resolution_decision');
        expect(rejection).toBeInstanceOf(AiProviderError);
        expect(rejection).toMatchObject({ category: 'parse' });
        expect((rejection as Error).message).toMatch(/^Review resolution decision failed/);
        expect((rejection as Error).message).toContain(expectedText);
        expect(mockAppendToLogFile).toHaveBeenCalled();
        const errorLog = mockAppendToLogFile.mock.calls.find(([level]) => level === 'ERROR')?.[1] as string;
        expect(errorLog.startsWith('review-stage.resolution_decision_failed')).toBe(true);
      });
    });

    it('logs the failure and rejects instead of exiting', async () => {
      mockExecute.mockRejectedValue(new Error('provider down'));
      const service = await createService({ provider: 'anthropic', backend: 'standard' });

      await expect(service.decide(decideParams)).rejects.toThrow('Review resolution decision failed');

      const errorLogs = mockAppendToLogFile.mock.calls.filter(([level]) => level === 'ERROR');
      expect(errorLogs).toHaveLength(1);
      expect(errorLogs[0][1]).toContain('review-stage.resolution_decision_failed');
      expect(errorLogs[0][1]).toContain('provider down');
    });

    it('keeps an AI provider error as the same type with its category, details and recoverable flag', async () => {
      const original = new AiProviderError('timed out', { provider: 'openai' }, true, 'timeout');
      mockExecute.mockRejectedValue(original);
      const service = await createService({ provider: 'anthropic', backend: 'standard' });

      const rejection = await service.decide(decideParams).catch((error: unknown) => error);

      expect(mockExecute).toHaveBeenCalledTimes(1);
      expect(mockExecute.mock.calls[0][0]).toMatchObject({ stage: 'review', provider: 'anthropic' });
      expect(rejection).toBeInstanceOf(AiProviderError);
      expect(rejection).not.toBe(original);
      expect(original.message).toBe('timed out');
      expect(rejection).toMatchObject({
        name: 'AiProviderError',
        category: 'timeout',
        recoverable: true,
        details: { provider: 'openai' },
        message: 'Review resolution decision failed: timed out',
      });
    });

    it('keeps a configuration error as the same class with its name, code and details', async () => {
      const original = new ConfigurationError('Anthropic agent backend requires key', { k: 1 });
      mockExecute.mockRejectedValue(original);
      const service = await createService({ provider: 'anthropic', backend: 'standard' });

      const rejection = await service.decide(decideParams).catch((error: unknown) => error);

      expect(mockExecute).toHaveBeenCalledTimes(1);
      expect(mockExecute.mock.calls[0][0]).toMatchObject({ stage: 'review', provider: 'anthropic' });
      expect(rejection).toBeInstanceOf(ConfigurationError);
      expect(rejection).not.toBe(original);
      expect(original.message).toBe('Anthropic agent backend requires key');
      expect(rejection).toMatchObject({
        name: 'ConfigurationError',
        code: ERROR_CODE.CONFIGURATION_ERROR,
        details: { k: 1 },
        recoverable: false,
        message: 'Review resolution decision failed: Anthropic agent backend requires key',
      });
      expect(Object.keys(rejection as object)).not.toContain('message');
      expect(Object.keys(rejection as object)).not.toContain('stack');
    });

    it('keeps another app error subclass as the same class with its code, details and recoverable flag', async () => {
      const original = new GitError('git broke', { a: 1 }, true);
      mockExecute.mockRejectedValue(original);
      const service = await createService({ provider: 'anthropic', backend: 'standard' });

      const rejection = await service.decide(decideParams).catch((error: unknown) => error);

      expect(mockExecute).toHaveBeenCalledTimes(1);
      expect(mockExecute.mock.calls[0][0]).toMatchObject({ stage: 'review', provider: 'anthropic' });
      expect(rejection).toBeInstanceOf(GitError);
      expect(rejection).not.toBe(original);
      expect(original.message).toBe('git broke');
      expect(rejection).toMatchObject({
        name: 'GitError',
        code: ERROR_CODE.GIT_ERROR,
        details: { a: 1 },
        recoverable: true,
        message: 'Review resolution decision failed: git broke',
      });
    });

    it('wraps a plain error in an execution error', async () => {
      mockExecute.mockRejectedValue(new Error('boom'));
      const service = await createService({ provider: 'anthropic', backend: 'standard' });

      const rejection = await service.decide(decideParams).catch((error: unknown) => error);

      expect(mockExecute).toHaveBeenCalledTimes(1);
      expect(rejection).toBeInstanceOf(ExecutionError);
      expect((rejection as Error).message).toBe('Review resolution decision failed: boom');
    });

    it('escapes newlines in the error before logging', async () => {
      mockExecute.mockRejectedValue(new Error('line one\nline two'));
      const service = await createService({ provider: 'anthropic', backend: 'standard' });

      await service.decide(decideParams).catch(() => undefined);

      expect(mockExecute).toHaveBeenCalledTimes(1);
      expect(mockAppendToLogFile).toHaveBeenCalled();
      const errorLog = mockAppendToLogFile.mock.calls.find(([level]) => level === 'ERROR')?.[1] as string;
      expect(errorLog).toContain('error=line one | line two');
      expect(errorLog).not.toContain('\n');
    });
  });

  describe('when the diff is large', () => {
    const firstPatch = 'diff --git a/first.ts b/first.ts\n+first-file-change';
    const secondPatch = 'diff --git a/second.ts b/second.ts\n+second-file-change';
    const largeDiff = `${firstPatch}\n${secondPatch}`;

    const answerByCall = (request: { structuredOutput?: { name: string } }) =>
      Promise.resolve(
        request.structuredOutput?.name === 'review_resolution_decision' ? resolveAllReply : { content: 'SUMMARY' },
      );

    it('sends summaries instead of the raw patches to the model', async () => {
      mockExecute.mockImplementation(answerByCall);
      const service = await createService({ provider: 'anthropic', backend: 'standard', maxDiffLength: 20 });

      await expect(service.decide({ ...decideParams, diff: largeDiff })).resolves.toBe('resolve-all');

      expect(mockExecute).toHaveBeenCalled();
      const decisionCall = mockExecute.mock.calls
        .map(([request]) => request)
        .find(request => request.structuredOutput?.name === 'review_resolution_decision');
      expect(decisionCall.prompt).toContain('SUMMARY');
      expect(decisionCall.prompt).not.toContain('second-file-change');
    });

    it('sends the raw patches unchanged below the default threshold', async () => {
      const service = await createService({ provider: 'anthropic', backend: 'standard' });

      await service.decide({ ...decideParams, diff: largeDiff });

      expect(mockExecute).toHaveBeenCalledTimes(1);
      expect(mockExecute.mock.calls[0][0].prompt).toContain('second-file-change');
    });
  });

  describe('when the decision succeeds', () => {
    it('logs started before completed with the choice', async () => {
      const service = await createService({ provider: 'anthropic', backend: 'standard' });

      await service.decide(decideParams);

      expect(mockExecute).toHaveBeenCalledTimes(1);
      expect(mockExecute.mock.calls[0][0]).toMatchObject({
        stage: 'review', provider: 'anthropic', structuredOutput: { name: 'review_resolution_decision' },
      });
      const messages = mockAppendToLogFile.mock.calls.map(([, message]) => message as string);
      const started = messages.findIndex(message => message.startsWith('review-stage.resolution_decision_started'));
      const completed = messages.findIndex(
        message => message.startsWith('review-stage.resolution_decision_completed choice=resolve-all'),
      );
      expect(started).toBeGreaterThanOrEqual(0);
      expect(completed).toBeGreaterThan(started);
    });

    it('escapes newlines in the reason before logging', async () => {
      mockExecute.mockResolvedValue({ content: '{"choice":"resolve-all","reason":"line one\\nline two"}' });
      const service = await createService({ provider: 'anthropic', backend: 'standard' });

      await service.decide(decideParams);

      expect(mockExecute).toHaveBeenCalledTimes(1);
      expect(mockAppendToLogFile).toHaveBeenCalled();
      const messages = mockAppendToLogFile.mock.calls.map(([, message]) => message as string);
      const completed = messages.find(message => message.startsWith('review-stage.resolution_decision_completed'));
      expect(completed).toContain('reason=line one | line two');
      expect(completed).not.toContain('\n');
    });
  });

  describe('reviewResolutionDecisionSchema', () => {
    it('requires a reason unless the choice is exit', () => {
      expect(reviewResolutionDecisionSchema.safeParse({ choice: 'resolve-all' }).success).toBe(false);
      expect(reviewResolutionDecisionSchema.safeParse({ choice: 'exit' }).success).toBe(true);
    });

    it('requires reason as a string in the JSON schema sent to the model', () => {
      const schema = buildResolutionDecisionOutputSchema(['resolve-all', 'exit']);
      expect(schema.required).toEqual(['choice', 'reason']);
      expect(schema.properties.reason).toEqual({ type: 'string' });
    });
  });

  describe('structured output choices', () => {
    const menuChoices: ReviewResolutionChoice[] = ['resolve-all', 'exit'];
    const exitReply = { content: '{"choice":"exit","reason":""}' };

    it('lists only the menu choices in the schema sent through the provider', async () => {
      mockExecute.mockResolvedValue(exitReply);
      const service = await createService({ provider: 'anthropic', backend: 'standard' });

      await service.decide({ ...decideParams, allowedChoices: menuChoices });

      expect(mockExecute).toHaveBeenCalledTimes(1);
      const { structuredOutput } = mockExecute.mock.calls[0][0];
      expect(structuredOutput.name).toBe('review_resolution_decision');
      expect(structuredOutput.schema.properties.choice.enum).toEqual(menuChoices);
    });

    it('lists only the menu choices in the schema sent through the stage agent', async () => {
      runResolutionDecisionPromptSpy.mockResolvedValue(exitReply);
      const service = await createService({ provider: 'anthropic', backend: 'cli' });

      await service.decide({ ...decideParams, allowedChoices: menuChoices });

      expect(runResolutionDecisionPromptSpy).toHaveBeenCalledTimes(1);
      const { structuredOutput } = runResolutionDecisionPromptSpy.mock.calls[0][0];
      expect(structuredOutput.name).toBe('review_resolution_decision');
      expect(structuredOutput.schema.properties.choice.enum).toEqual(menuChoices);
    });

    it('lists all three choices when the menu offers all three', async () => {
      const service = await createService({ provider: 'anthropic', backend: 'standard' });

      await service.decide(decideParams);

      expect(mockExecute).toHaveBeenCalledTimes(1);
      const { structuredOutput } = mockExecute.mock.calls[0][0];
      expect(structuredOutput.name).toBe('review_resolution_decision');
      expect(structuredOutput.schema.properties.choice.enum).toEqual([...allowedChoices]);
    });
  });
});
