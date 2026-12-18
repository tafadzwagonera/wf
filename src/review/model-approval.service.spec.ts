import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { AiService } from '../integrations/ai/ai.service';
import { StageAgentService } from '../integrations/ai/stage-agent.service';
import { appendToLogFile } from '../common/logger/log-file-writer';
import { normalizeWfConfig } from '../config/wf-config-loader';
import { ModelApprovalService } from './model-approval.service';

jest.mock('../common/logger/log-file-writer', () => ({ appendToLogFile: jest.fn() }));

const mockAppendToLogFile = appendToLogFile as jest.Mock;

type ReviewConfig = {
  provider?: string;
  backend?: string;
  model?: string;
  approval?: Record<string, string>;
  ai?: Array<{ provider: string; backend?: string }>;
};

const createMockConfigService = (review: ReviewConfig) => ({
  get: jest.fn((key: string) => {
    const values: Record<string, unknown> = {
      'stages.review.approval': review.approval,
      'stages.review.provider': review.provider,
      'stages.review.backend': review.backend,
      'stages.review.model': review.model,
      'ai.providers': review.ai,
    };
    return values[key];
  }),
});

const decideParams = { issues: [], diff: 'diff-body', repoDir: '/repo' };

describe('ModelApprovalService', () => {
  const mockRunApprovalPrompt = jest.fn();
  const mockExecute = jest.fn();

  const createService = async (review: ReviewConfig): Promise<ModelApprovalService> => {
    const module = await Test.createTestingModule({
      providers: [
        ModelApprovalService,
        { provide: AiService, useValue: { execute: mockExecute } },
        { provide: StageAgentService, useValue: { runApprovalPrompt: mockRunApprovalPrompt } },
        { provide: ConfigService, useValue: createMockConfigService(review) },
      ],
    }).compile();
    return module.get(ModelApprovalService);
  };

  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  describe('when approval is configured', () => {
    it('reports configured only when stages.review.approval is set', async () => {
      expect((await createService({ approval: { model: 'claude-x' } })).isConfigured()).toBe(true);
      expect((await createService({})).isConfigured()).toBe(false);
    });

    it('resolves the approval provider backend from a ConfigService built by normalizeWfConfig', async () => {
      mockExecute.mockResolvedValue({ content: '{"approved":true}' });
      const realConfigService = new ConfigService(normalizeWfConfig({
        ai: [
          { provider: 'anthropic', apiKey: 'k', model: 'claude-sonnet-5-5', backend: 'cli', default: true },
          { provider: 'openai', apiKey: 'k', model: 'gpt-4o', backend: 'standard' },
        ],
        stages: {
          review: {
            provider: 'anthropic',
            approval: { provider: 'openai', model: 'gpt-4o' },
          },
        },
      }));
      const module = await Test.createTestingModule({
        providers: [
          ModelApprovalService,
          { provide: AiService, useValue: { execute: mockExecute } },
          { provide: StageAgentService, useValue: { runApprovalPrompt: mockRunApprovalPrompt } },
          { provide: ConfigService, useValue: realConfigService },
        ],
      }).compile();
      const service = module.get(ModelApprovalService);

      await service.decide(decideParams);

      expect(mockExecute).toHaveBeenCalledTimes(1);
      expect(mockExecute.mock.calls[0][0]).toMatchObject({
        stage: 'review',
        provider: 'openai',
        model: 'gpt-4o',
      });
      expect(mockRunApprovalPrompt).not.toHaveBeenCalled();
    });

    it('falls back to the review provider and backend when only a model is set', async () => {
      mockRunApprovalPrompt.mockResolvedValue({ content: '{"approved":true}' });
      const service = await createService({ provider: 'anthropic', backend: 'cli', approval: { model: 'claude-x' } });

      await service.decide(decideParams);

      expect(mockRunApprovalPrompt).toHaveBeenCalledTimes(1);
      expect(mockRunApprovalPrompt.mock.calls[0][0]).toMatchObject({
        providerOverride: 'anthropic', modelOverride: 'claude-x', backendOverride: 'cli', repoDir: '/repo',
      });
    });

    it('uses an explicit provider, model and agent backend verbatim', async () => {
      mockRunApprovalPrompt.mockResolvedValue({ content: '{"approved":true}' });
      const service = await createService({
        provider: 'anthropic', backend: 'cli', approval: { provider: 'openai', model: 'gpt-4o', backend: 'agent' },
      });

      await service.decide(decideParams);

      expect(mockRunApprovalPrompt.mock.calls).toHaveLength(1);
      expect(mockRunApprovalPrompt.mock.calls[0][0]).toMatchObject({
        providerOverride: 'openai', modelOverride: 'gpt-4o', backendOverride: 'agent',
      });
    });

    it('sends an explicit openai target with the standard backend through aiService.execute', async () => {
      mockExecute.mockResolvedValue({ content: '{"approved":true}' });
      const service = await createService({
        provider: 'anthropic', backend: 'cli', approval: { provider: 'openai', model: 'gpt-4o', backend: 'standard' },
      });

      await service.decide(decideParams);

      expect(mockRunApprovalPrompt.mock.calls).toHaveLength(0);
      expect(mockExecute.mock.calls).toHaveLength(1);
      expect(mockExecute.mock.calls[0][0]).toMatchObject({ stage: 'review', provider: 'openai', model: 'gpt-4o' });
    });

    it('calls aiService.execute for a provider outside anthropic and openai', async () => {
      mockExecute.mockResolvedValue({ content: '{"approved":true}' });
      const service = await createService({ provider: 'google', backend: 'cli', approval: { model: 'gemini-x' } });

      await service.decide(decideParams);

      expect(mockRunApprovalPrompt.mock.calls).toHaveLength(0);
      expect(mockExecute.mock.calls).toHaveLength(1);
      expect(mockExecute.mock.calls[0][0]).toMatchObject({ stage: 'review', provider: 'google', model: 'gemini-x' });
    });

    it('calls aiService.execute with the review provider and model for the standard backend', async () => {
      mockExecute.mockResolvedValue({ content: '{"approved":true}' });
      const service = await createService({ provider: 'anthropic', backend: 'standard', approval: { model: 'claude-x' } });

      await service.decide(decideParams);

      expect(mockRunApprovalPrompt.mock.calls).toHaveLength(0);
      expect(mockExecute.mock.calls).toHaveLength(1);
      expect(mockExecute.mock.calls[0][0]).toMatchObject({ provider: 'anthropic', model: 'claude-x' });
    });

    it('routes a backend-only cli approval to the review provider through the stage agent', async () => {
      mockRunApprovalPrompt.mockResolvedValue({ content: '{"approved":true}' });
      const service = await createService({ provider: 'anthropic', backend: 'standard', model: 'claude-x', approval: { backend: 'cli' } });

      await service.decide(decideParams);

      expect(mockRunApprovalPrompt.mock.calls).toHaveLength(1);
      expect(mockRunApprovalPrompt.mock.calls[0][0]).toMatchObject({
        providerOverride: 'anthropic', backendOverride: 'cli', modelOverride: 'claude-x',
      });
      expect(mockExecute.mock.calls).toHaveLength(0);
    });

    it('routes a backend-only standard approval to the review provider through aiService.execute', async () => {
      mockExecute.mockResolvedValue({ content: '{"approved":true}' });
      const service = await createService({ provider: 'anthropic', model: 'claude-x', approval: { backend: 'standard' } });

      await service.decide(decideParams);

      expect(mockExecute.mock.calls).toHaveLength(1);
      expect(mockExecute.mock.calls[0][0]).toMatchObject({ stage: 'review', provider: 'anthropic', model: 'claude-x' });
      expect(mockRunApprovalPrompt.mock.calls).toHaveLength(0);
    });

    it('uses explicit approval provider and model, ignoring review model', async () => {
      mockExecute.mockResolvedValue({ content: '{"approved":true}' });
      const service = await createService({
        provider: 'anthropic', model: 'claude-x', approval: { provider: 'openai', model: 'gpt-4o', backend: 'standard' },
      });

      await service.decide(decideParams);

      expect(mockExecute.mock.calls).toHaveLength(1);
      expect(mockExecute.mock.calls[0][0]).toMatchObject({ provider: 'openai', model: 'gpt-4o' });
    });

    it('uses the approval provider ai[].backend when approval names a different provider', async () => {
      mockExecute.mockResolvedValue({ content: '{"approved":true}' });
      const service = await createService({
        provider: 'anthropic',
        backend: 'cli',
        approval: { provider: 'openai', model: 'gpt-4o' },
        ai: [
          { provider: 'anthropic', backend: 'cli' },
          { provider: 'openai', backend: 'standard' },
        ],
      });

      await service.decide(decideParams);

      expect(mockExecute.mock.calls).toHaveLength(1);
      expect(mockExecute.mock.calls[0][0]).toMatchObject({ stage: 'review', provider: 'openai', model: 'gpt-4o' });
      expect(mockRunApprovalPrompt.mock.calls).toHaveLength(0);
    });

    it('falls back to the shared review default backend when the approval provider has no ai[].backend', async () => {
      mockRunApprovalPrompt.mockResolvedValue({ content: '{"approved":true}' });
      const service = await createService({
        provider: 'anthropic',
        backend: 'cli',
        approval: { provider: 'openai', model: 'gpt-4o' },
        ai: [
          { provider: 'anthropic', backend: 'cli' },
          { provider: 'openai' },
        ],
      });

      await service.decide(decideParams);

      expect(mockRunApprovalPrompt.mock.calls).toHaveLength(1);
      expect(mockRunApprovalPrompt.mock.calls[0][0]).toMatchObject({
        backendOverride: 'agent',
        providerOverride: 'openai',
      });
      expect(mockExecute.mock.calls).toHaveLength(0);
    });
  });

  describe('when the approval model replies', () => {
    const decideWithReply = async (content: string) => {
      mockRunApprovalPrompt.mockResolvedValue({ content });
      const service = await createService({ provider: 'anthropic', backend: 'cli', approval: { model: 'claude-x' } });
      return service.decide(decideParams);
    };

    it('returns the veto and its reason after one call with the prompt', async () => {
      await expect(decideWithReply('{"approved":false,"approvalReason":"x"}'))
        .resolves.toEqual({ approved: false, approvalReason: 'x' });

      expect(mockRunApprovalPrompt.mock.calls).toHaveLength(1);
      expect(mockRunApprovalPrompt.mock.calls[0][0].prompt).toContain('Diff:\ndiff-body');
    });

    it('logs the start with the model and the completed verdict', async () => {
      await decideWithReply('{"approved":true}');

      const messages = mockAppendToLogFile.mock.calls.map(call => call[1]);
      expect(messages[0]).toContain('review-stage.approval_started');
      expect(messages[0]).toContain('model=claude-x');
      expect(messages[1]).toContain('review-stage.approval_completed approved=true');
    });

    it('logs backend-only approval with default model label', async () => {
      mockRunApprovalPrompt.mockResolvedValue({ content: '{"approved":true}' });
      const service = await createService({
        provider: 'anthropic', backend: 'standard', approval: { backend: 'cli' },
      });

      await service.decide(decideParams);

      const messages = mockAppendToLogFile.mock.calls.map(call => call[1]);
      expect(messages[0]).toContain('review-stage.approval_started');
      expect(messages[0]).toContain('provider=anthropic');
      expect(messages[0]).toContain('model=review-stage-default');
      expect(messages[0]).toContain('backend=cli');
      expect(messages[0]).not.toContain('undefined');
      expect(mockRunApprovalPrompt).toHaveBeenCalledTimes(1);
      expect(mockRunApprovalPrompt.mock.calls[0][0]).toMatchObject({
        providerOverride: 'anthropic', backendOverride: 'cli',
      });
      expect(mockRunApprovalPrompt.mock.calls[0][0].modelOverride).toBeUndefined();
    });

    it('logs approval with different provider using resolved backend when ai[].backend is unset', async () => {
      mockRunApprovalPrompt.mockResolvedValue({ content: '{"approved":true}' });
      const service = await createService({
        provider: 'anthropic',
        approval: { provider: 'openai', model: 'gpt-4o' },
        ai: [
          { provider: 'anthropic', backend: 'cli' },
          { provider: 'openai' },
        ],
      });

      await service.decide(decideParams);

      const messages = mockAppendToLogFile.mock.calls.map(call => call[1]);
      expect(messages[0]).toContain('review-stage.approval_started');
      expect(messages[0]).toContain('backend=agent');
      expect(messages[0]).toContain('provider=openai');
      expect(messages[0]).toContain('model=gpt-4o');
      expect(messages[0]).not.toContain('undefined');
      expect(mockRunApprovalPrompt.mock.calls).toHaveLength(1);
      expect(mockRunApprovalPrompt.mock.calls[0][0]).toMatchObject({
        providerOverride: 'openai', backendOverride: 'agent', modelOverride: 'gpt-4o',
      });
    });

    it.each([
      ['google', 'gemini-x'],
      ['deepseek', 'deepseek-x'],
    ])('logs and routes a %s approval with no ai[].backend as standard', async (provider, model) => {
      mockExecute.mockResolvedValue({ content: '{"approved":true}' });
      const service = await createService({
        provider: 'anthropic',
        backend: 'cli',
        approval: { provider, model },
        ai: [
          { provider: 'anthropic', backend: 'cli' },
          { provider },
        ],
      } as ReviewConfig);

      await service.decide(decideParams);

      const messages = mockAppendToLogFile.mock.calls.map(call => call[1]);
      expect(messages[0]).toContain('review-stage.approval_started');
      expect(messages[0]).toContain(`provider=${provider}`);
      expect(messages[0]).toContain(`model=${model}`);
      expect(messages[0]).toContain('backend=standard');
      expect(messages[0]).not.toContain('backend=agent');
      expect(mockExecute.mock.calls).toHaveLength(1);
      expect(mockExecute.mock.calls[0][0]).toMatchObject({ stage: 'review', provider, model });
      expect(mockRunApprovalPrompt.mock.calls).toHaveLength(0);
    });

    it.each([
      ['a veto without a reason', '{"approved":false}'],
      ['a reply that is not JSON', 'not json'],
    ])('rejects %s and logs the failure', async (_label, content) => {
      await expect(decideWithReply(content)).rejects.toThrow();

      expect(mockRunApprovalPrompt.mock.calls).toHaveLength(1);
      expect(mockRunApprovalPrompt.mock.calls[0][0]).toMatchObject({
        providerOverride: 'anthropic', modelOverride: 'claude-x', backendOverride: 'cli',
      });
      const failure = mockAppendToLogFile.mock.calls.find(call => call[1].includes('review-stage.approval_failed'));
      expect(failure?.[0]).toBe('ERROR');
    });

    it('rethrows a provider error instead of falling back', async () => {
      mockRunApprovalPrompt.mockRejectedValue(new Error('provider down'));
      const service = await createService({ provider: 'anthropic', backend: 'cli', approval: { model: 'claude-x' } });

      await expect(service.decide(decideParams)).rejects.toThrow('provider down');
      expect(mockRunApprovalPrompt.mock.calls).toHaveLength(1);
      expect(mockRunApprovalPrompt.mock.calls[0][0]).toMatchObject({
        providerOverride: 'anthropic', modelOverride: 'claude-x', backendOverride: 'cli',
      });
      expect(mockAppendToLogFile.mock.calls.some(call => call[1].includes('review-stage.approval_failed'))).toBe(true);
    });

    it('logs a failure raised while resolving the target', async () => {
      const service = await createService({ provider: 'anthropic', approval: { model: 'claude-x' } });
      const configService = (service as unknown as { configService: { get: jest.Mock } }).configService;
      configService.get.mockImplementation(() => {
        throw new Error('config broken');
      });

      await expect(service.decide(decideParams)).rejects.toThrow('config broken');

      const failure = mockAppendToLogFile.mock.calls.find(call => call[1].includes('review-stage.approval_failed'));
      expect(failure?.[0]).toBe('ERROR');
    });
  });
});
