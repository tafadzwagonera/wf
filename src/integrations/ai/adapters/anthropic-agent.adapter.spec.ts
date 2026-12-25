// src/integrations/ai/adapters/anthropic-agent.adapter.spec.ts
import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { type SDKMessage, type SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  AnthropicAgentAdapter,
  buildCanUseTool,
  buildSdkOptions,
  buildSystemPrompt,
  computeUnvisited,
  deleteRepoFile,
  formatActivityMessages,
  formatProgressMessage,
  collectResultPlanProblems,
} from './anthropic-agent.adapter';
import { detectMechanicalTask } from './shared-routing';
import * as skillContent from '../../../skills/skill-content';
import { loadAnthropicAgentSdk } from './load-anthropic-agent-sdk';
import { isNodeOnPath, locateClaudeExecutable } from './locate-claude-executable';
import { isSeaRuntime } from '../../../common/utils/runtime-assets';
import type { VerificationScript } from '../../../common/types/agent.schema';
import type { PlanStep } from '../../../common/types/ai.schema';
import { createTempDir as createManagedTempDir } from '../../../common/testing/temp-dir';
import type { CliPresenter } from '../../../common/presentation/cli-presenter.service';

const createMockPresenter = () => ({ agentLine: jest.fn(), accent: jest.fn(), note: jest.fn(), printValue: jest.fn() });
const mockPresenter = createMockPresenter() as unknown as CliPresenter & ReturnType<typeof createMockPresenter>;

jest.mock('@anthropic-ai/claude-agent-sdk', () => ({
  __esModule: true,
}));
jest.mock('./load-anthropic-agent-sdk', () => ({
  loadAnthropicAgentSdk: jest.fn(),
}));
jest.mock('./locate-claude-executable', () => ({
  locateClaudeExecutable: jest.fn(),
  isNodeOnPath: jest.fn(),
}));
jest.mock('../../../common/utils/runtime-assets', () => ({
  ...jest.requireActual('../../../common/utils/runtime-assets'),
  isSeaRuntime: jest.fn(() => false),
}));
jest.mock('os', () => ({
  ...jest.requireActual('os'),
  homedir: jest.fn(),
}));

const mockLoadAnthropicAgentSdk = loadAnthropicAgentSdk as jest.MockedFunction<typeof loadAnthropicAgentSdk>;
const mockHomedir = os.homedir as jest.MockedFunction<typeof os.homedir>;
const mockSdkModule = (sdk: Record<string, unknown>): void => {
  mockLoadAnthropicAgentSdk.mockResolvedValue({
    createSdkMcpServer: jest.fn(() => ({ type: 'sdk', name: 'wf' })),
    tool: jest.fn((name: string) => ({ name })),
    ...sdk,
  } as never);
};

const makeConfigService = (overrides: Record<string, unknown> = {}): ConfigService => {
  const values: Record<string, unknown> = {
    'ai.anthropicApiKey': 'test-key',
    'ai.model': 'claude-sonnet-4-6',
    ...overrides,
  };

  return {
    get: jest.fn((key: string, fallback?: unknown) => (key in values ? values[key] : fallback)),
  } as unknown as ConfigService;
};

const createAdapter = async (overrides: Record<string, unknown> = {}): Promise<AnthropicAgentAdapter> => {
  const module = await Test.createTestingModule({
    providers: [AnthropicAgentAdapter, { provide: ConfigService, useValue: makeConfigService(overrides) }],
  }).compile();
  return module.get(AnthropicAgentAdapter);
};

const makeResultSuccess = (overrides: Partial<SDKResultMessage> = {}): SDKResultMessage =>
  ({
    type: 'result',
    subtype: 'success',
    duration_ms: 100,
    duration_api_ms: 100,
    is_error: false,
    num_turns: 2,
    result: 'Done.',
    stop_reason: 'end_turn',
    total_cost_usd: 0,
    usage: {
      input_tokens: 10,
      output_tokens: 10,
      cache_creation_input_tokens: null,
      cache_read_input_tokens: null,
      server_tool_use: null,
      service_tier: null,
      cache_creation: null,
    },
    modelUsage: {},
    permission_denials: [],
    uuid: '11111111-1111-1111-1111-111111111111',
    session_id: 'session-1',
    ...overrides,
  }) as SDKResultMessage;

const makeResultError = (overrides: Partial<SDKResultMessage> = {}): SDKResultMessage =>
  ({
    type: 'result',
    subtype: 'error_during_execution',
    duration_ms: 100,
    duration_api_ms: 100,
    is_error: true,
    num_turns: 2,
    stop_reason: 'error',
    total_cost_usd: 0,
    usage: {
      input_tokens: 10,
      output_tokens: 10,
      cache_creation_input_tokens: null,
      cache_read_input_tokens: null,
      server_tool_use: null,
      service_tier: null,
      cache_creation: null,
    },
    modelUsage: {},
    permission_denials: [],
    errors: ['verification failed'],
    uuid: '11111111-1111-1111-1111-111111111112',
    session_id: 'session-2',
    ...overrides,
  }) as SDKResultMessage;

const makeTaskProgressMessage = (): SDKMessage =>
  ({
    type: 'system',
    subtype: 'task_progress',
    task_id: 'task-1',
    description: 'Working on progress',
    summary: 'Checking file boundaries',
    last_tool_name: 'Edit',
    usage: {
      total_tokens: 120,
      tool_uses: 3,
      duration_ms: 1500,
    },
    uuid: '11111111-1111-1111-1111-111111111113',
    session_id: 'session-3',
  }) as SDKMessage;

const makeToolProgressMessage = (): SDKMessage =>
  ({
    type: 'tool_progress',
    tool_use_id: 'tool-use-1',
    tool_name: 'Write',
    parent_tool_use_id: null,
    elapsed_time_seconds: 2.4,
    task_id: 'task-1',
    uuid: '11111111-1111-1111-1111-111111111114',
    session_id: 'session-4',
  }) as SDKMessage;

const makeFilesPersistedMessage = (): SDKMessage =>
  ({
    type: 'system',
    subtype: 'files_persisted',
    files: [
      {
        filename: '/repo/primary/src/foo.ts',
        file_id: 'file-1',
      },
    ],
    failed: [],
    processed_at: '2026-05-21T10:00:00.000Z',
    uuid: '11111111-1111-1111-1111-111111111115',
    session_id: 'session-5',
  }) as SDKMessage;

const makeBashToolProgressMessage = (): SDKMessage =>
  ({
    type: 'tool_progress',
    tool_use_id: 'tool-use-2',
    tool_name: 'Bash',
    parent_tool_use_id: null,
    elapsed_time_seconds: 1.2,
    task_id: 'task-2',
    uuid: '11111111-1111-1111-1111-111111111116',
    session_id: 'session-6',
  }) as SDKMessage;

const makeToolUseSummaryMessage = (summary: string): SDKMessage =>
  ({
    type: 'tool_use_summary',
    summary,
    preceding_tool_use_ids: ['tool-use-2'],
    uuid: '11111111-1111-1111-1111-111111111117',
    session_id: 'session-7',
  }) as SDKMessage;

const makeApiRetryMessage = (
  overrides: {
    attempt?: number;
    max_retries?: number;
    error_status?: number | null;
    retry_delay_ms?: number;
  } = {}
): SDKMessage =>
  ({
    type: 'system',
    subtype: 'api_retry',
    attempt: overrides.attempt ?? 1,
    max_retries: overrides.max_retries ?? 3,
    error_status: 'error_status' in overrides ? overrides.error_status : 529,
    error: 'server_error' as const,
    retry_delay_ms: overrides.retry_delay_ms ?? 2000,
    uuid: '11111111-1111-1111-1111-111111111118',
    session_id: 'session-8',
  }) as SDKMessage;

const makeStatusMessage = (status: string | null): SDKMessage =>
  ({
    type: 'system',
    subtype: 'status',
    status,
    uuid: '11111111-1111-1111-1111-111111111119',
    session_id: 'session-9',
  }) as SDKMessage;

const makeRateLimitEventMessage = (): SDKMessage =>
  ({
    type: 'rate_limit_event',
    rate_limit_info: { status: 'allowed' as const },
    uuid: '11111111-1111-1111-1111-11111111111a',
    session_id: 'session-10',
  }) as SDKMessage;

const makeCompactBoundaryMessage = (): SDKMessage =>
  ({
    type: 'system',
    subtype: 'compact_boundary',
    compact_metadata: {
      trigger: 'auto',
      pre_tokens: 45000,
    },
    uuid: '11111111-1111-1111-1111-11111111111b',
    session_id: 'session-11',
  }) as SDKMessage;

const makeSessionStateChangedMessage = (state: 'idle' | 'running' | 'requires_action'): SDKMessage =>
  ({
    type: 'system',
    subtype: 'session_state_changed',
    state,
    uuid: '11111111-1111-1111-1111-11111111111c',
    session_id: 'session-12',
  }) as SDKMessage;

const makeSdkSession = (messages: SDKMessage[]) => {
  let messageIndex = 0;

  return {
    async* [Symbol.asyncIterator]() {
      while (messageIndex < messages.length) {
        yield messages[messageIndex++];
      }
    },
    close: jest.fn(),
  };
};

const makeParams = (repoDir = '/repo/primary', verificationScripts: VerificationScript[] = []) => ({
  ticket: {
    ticketKey: 'T-1',
    content: 'ticket',
    path: '/tmp/ticket.md',
  },
  planArtifact: {
    action: 'fix' as const,
    path: '/tmp/plan.json',
    plan: {
      action: 'fix' as const,
      summary: 'test',
      steps: [] as PlanStep[],
      estimatedComplexity: 'medium' as const,
    },
  },
  options: {
    trackerName: 'jira',
    repoDir,
    additionalRepoDirs: ['/repo/shared'],
  },
  verificationScripts,
  repoFiles: [] as string[],
  repoName: 'primary',
  trackedFilePaths: [],
});

describe('AnthropicAgentAdapter', () => {
  beforeEach(() => {
    mockHomedir.mockReturnValue(path.join(os.tmpdir(), 'wf-home-default'));
    mockSdkModule({
      query: jest.fn().mockImplementation(() => makeSdkSession([makeResultSuccess()])),
    } as never);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    mockLoadAnthropicAgentSdk.mockReset();
    mockHomedir.mockReset();
  });

  describe('formatProgressMessage', () => {
    it('formats task progress with the last tool label when present', () => {
      const message = {
        type: 'system',
        subtype: 'task_progress',
        summary: 'Inspecting verification output',
        description: 'Inspecting verification output',
        last_tool_name: 'Bash',
      } as SDKMessage;

      expect(formatProgressMessage(message)).toBe(
        '  [claude-agent-sdk] Task progress: Inspecting verification output · last tool: Bash'
      );
    });

    it('formats tool progress with elapsed time and task id', () => {
      const message = {
        type: 'tool_progress',
        tool_name: 'Write',
        elapsed_time_seconds: 2.4,
        task_id: 'task-1',
      } as SDKMessage;

      expect(formatProgressMessage(message)).toBe('  [claude-agent-sdk] Tool progress: Write (2.4s) · task: task-1');
    });

    it('renders a custom label instead of the default claude-agent-sdk label', () => {
      const message = { type: 'rate_limit_event' } as SDKMessage;

      expect(formatProgressMessage(message, 'claude-cli')).toBe('  [claude-cli] Rate limit: updated');
    });

    it('omits the tag when the label is null', () => {
      const message = { type: 'rate_limit_event' } as SDKMessage;

      expect(formatProgressMessage(message, null)).toBe('  Rate limit: updated');
    });

    it('formats api_retry with HTTP status and backoff delay', () => {
      expect(formatProgressMessage(makeApiRetryMessage())).toBe(
        '  [claude-agent-sdk] API retry: attempt 1/3 after HTTP 529 (2000ms backoff)'
      );
    });

    it('formats api_retry with null error_status as connection error', () => {
      expect(formatProgressMessage(makeApiRetryMessage({ error_status: null }))).toBe(
        '  [claude-agent-sdk] API retry: attempt 1/3 after connection error (2000ms backoff)'
      );
    });

    it('formats status with a non-null status string', () => {
      expect(formatProgressMessage(makeStatusMessage('compacting'))).toBe('  [claude-agent-sdk] Status: compacting');
    });

    it('returns null for status with null status value', () => {
      expect(formatProgressMessage(makeStatusMessage(null))).toBeNull();
    });

    it('formats rate_limit_event', () => {
      expect(formatProgressMessage(makeRateLimitEventMessage())).toBe('  [claude-agent-sdk] Rate limit: updated');
    });

    it('formats compact_boundary with trigger and token count', () => {
      expect(formatProgressMessage(makeCompactBoundaryMessage())).toBe(
        '  [claude-agent-sdk] Context compacted (auto, 45000 tokens before)'
      );
    });

    it('formats session_state_changed', () => {
      expect(formatProgressMessage(makeSessionStateChangedMessage('idle'))).toBe(
        '  [claude-agent-sdk] Session state: idle'
      );
      expect(formatProgressMessage(makeSessionStateChangedMessage('running'))).toBe(
        '  [claude-agent-sdk] Session state: running'
      );
    });
  });

  describe('formatActivityMessages', () => {
    it('formats file persistence and verification events into explicit logs', () => {
      const state = {};

      expect(formatActivityMessages(makeFilesPersistedMessage(), '/repo/primary', state)).toEqual([
        '  [claude-agent-sdk] File updated: src/foo.ts',
      ]);

      expect(
        formatActivityMessages(makeToolUseSummaryMessage('Ran `npm test` successfully.'), '/repo/primary', state)
      ).toEqual(['  [claude-agent-sdk] Verification passed: npm test']);
    });

    it('formats failed verification summaries', () => {
      const state = {};

      expect(
        formatActivityMessages(
          makeToolUseSummaryMessage('Ran `npm test` and it failed with exit code 1.'),
          '/repo/primary',
          state
        )
      ).toEqual(['  [claude-agent-sdk] Verification failed: npm test']);
    });
  });

  describe('detectMechanicalTask', () => {
    it('detects mechanical task from step language patterns', () => {
      const result = detectMechanicalTask({
        action: 'fix',
        summary: 'Migrate all loggers',
        steps: [{ description: 'Replace every Logger with PinoLogger' }],
        estimatedComplexity: 'medium',
        affectedFiles: ['src/a.ts', 'src/b.ts'],
      });
      expect(result.isMechanical).toBe(true);
      expect(result.reason).toContain('pattern');
    });

    it('detects mechanical task from high file-to-step ratio', () => {
      const result = detectMechanicalTask({
        action: 'fix',
        summary: 'Update imports',
        steps: [{ description: 'Update imports' }],
        estimatedComplexity: 'medium',
        affectedFiles: Array.from({ length: 15 }, (_, i) => `src/f${i}.ts`),
      });
      expect(result.isMechanical).toBe(true);
      expect(result.reason).toContain('file-to-step ratio');
    });

    it('returns creative for small focused plans', () => {
      const result = detectMechanicalTask({
        action: 'feature',
        summary: 'Add auth module',
        steps: [{ description: 'Design schema' }, { description: 'Implement middleware' }, { description: 'Add tests' }],
        estimatedComplexity: 'high',
        affectedFiles: ['src/auth.ts', 'src/auth.spec.ts'],
      });
      expect(result.isMechanical).toBe(false);
    });
  });

  describe('early provider session reporting in generateAndVerify', () => {
    it('reports the session id as soon as the stream emits it', async () => {
      const init = { type: 'system', subtype: 'init', session_id: 'early-sid' } as unknown as SDKMessage;
      const mockQuery = jest.fn().mockImplementation(() => makeSdkSession([init, makeResultSuccess()]));
      mockSdkModule({ query: mockQuery } as never);
      jest.spyOn(console, 'log').mockImplementation(() => {});
      const onProviderSessionId = jest.fn();

      const adapter = await createAdapter();
      const base = makeParams();
      await adapter.generateAndVerify({ ...base, options: { ...base.options, onProviderSessionId } });

      expect(onProviderSessionId).toHaveBeenCalledWith('early-sid');
    });
  });

  describe('stage time limits in generateAndVerify', () => {
    const makeHangingQuery = () => jest.fn().mockImplementation(() => Object.assign(
      (async function* () {
        yield* [];
        await new Promise<void>(() => undefined);
      })(),
      { close: jest.fn(), interrupt: jest.fn() },
    ));

    it('stops an implement run that outlives stages.implement.wallClockMs and aborts the SDK query', async () => {
      const mockQuery = makeHangingQuery();
      mockSdkModule({ query: mockQuery } as never);
      jest.spyOn(console, 'log').mockImplementation(() => {});
      const adapter = await createAdapter({ 'stages.implement.wallClockMs': 50, 'stages.implement.inactivityMs': 0 });

      await expect(adapter.generateAndVerify(makeParams())).rejects.toMatchObject({
        category: 'stall', details: expect.objectContaining({ subtype: 'timeout' }),
      });

      expect(mockQuery.mock.calls[0][0].options.abortController.signal.aborted).toBe(true);
    });

    it('stops an implement run that stays silent past stages.implement.inactivityMs', async () => {
      mockSdkModule({ query: makeHangingQuery() } as never);
      jest.spyOn(console, 'log').mockImplementation(() => {});
      const adapter = await createAdapter({ 'stages.implement.wallClockMs': 0, 'stages.implement.inactivityMs': 50 });

      await expect(adapter.generateAndVerify(makeParams())).rejects.toMatchObject({
        category: 'stall', details: expect.objectContaining({ subtype: 'inactivity_timeout' }),
      });
    });

    it('gives each continuation pass a fresh implement wall clock', async () => {
      const repoDir = createManagedTempDir('claude-pass-clock');
      const mockQuery = jest.fn().mockImplementation(() => Object.assign(
        (async function* () {
          await new Promise<void>(resolve => setTimeout(resolve, 300));
          yield makeResultSuccess();
        })(),
        { close: jest.fn(), interrupt: jest.fn() },
      ));
      mockSdkModule({ query: mockQuery } as never);
      jest.spyOn(console, 'log').mockImplementation(() => {});
      const adapter = await createAdapter({ 'stages.implement.wallClockMs': 500, 'stages.implement.inactivityMs': 0 });

      await expect(adapter.generateAndVerify({
        ...makeParams(repoDir),
        repoFiles: ['primary/src/foo.ts'],
        trackedFilePaths: ['primary/src/foo.ts'],
      })).resolves.toBeDefined();

      expect(mockQuery.mock.calls.length).toBeGreaterThanOrEqual(2);
      for (const call of mockQuery.mock.calls) {
        expect(call[0].options.abortController.signal.aborted).toBe(false);
      }
    });
  });

  describe('stale resume fallback in generateAndVerify', () => {
    it('retries the initial session without resume when the saved session is stale', async () => {
      const mockQuery = jest.fn()
        .mockImplementationOnce(() => {
          throw new Error('No conversation found with session ID: stale-sid');
        })
        .mockImplementation(() => makeSdkSession([makeResultSuccess()]));
      mockSdkModule({ query: mockQuery } as never);
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const adapter = await createAdapter();
      const base = makeParams();
      await adapter.generateAndVerify({ ...base, options: { ...base.options, resumeProviderSessionId: 'stale-sid' } });

      expect(mockQuery).toHaveBeenCalledTimes(2);
      expect(mockQuery.mock.calls[0][0].options.resume).toBe('stale-sid');
      expect(mockQuery.mock.calls[1][0].options.resume).toBeUndefined();
    });

    it('rethrows errors that are not stale-resume errors', async () => {
      const mockQuery = jest.fn().mockImplementation(() => {
        throw new Error('network down');
      });
      mockSdkModule({ query: mockQuery } as never);
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const adapter = await createAdapter();
      const base = makeParams();

      await expect(
        adapter.generateAndVerify({ ...base, options: { ...base.options, resumeProviderSessionId: 'sid' } })
      ).rejects.toThrow('network down');
      expect(mockQuery).toHaveBeenCalledTimes(1);
    });
  });

  describe('model routing in generateAndVerify', () => {
    it('uses mechanical model when --model-routing=mechanical', async () => {
      const mockQuery = jest.fn().mockImplementation(() => makeSdkSession([makeResultSuccess()]));
      mockSdkModule({
        query: mockQuery,
      } as never);
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const adapter = await createAdapter();
      const params = {
        ...makeParams(),
        options: {
          ...makeParams().options,
          modelRouting: 'mechanical' as const,
        },
      };
      await adapter.generateAndVerify(params);

      const queryArgs = mockQuery.mock.calls[0][0];
      const options = queryArgs.options as { model: string };
      expect(options.model).toBe('claude-haiku-4-5-20251001');
    });

    it('uses default model when --model-routing=default', async () => {
      const mockSession = makeSdkSession([makeResultSuccess()]);
      const mockQuery = jest.fn().mockReturnValue(mockSession);
      mockSdkModule({
        query: mockQuery,
      } as never);
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const adapter = await createAdapter();
      const params = {
        ...makeParams(),
        options: {
          ...makeParams().options,
          modelRouting: 'default' as const,
        },
      };
      await adapter.generateAndVerify(params);

      const queryArgs = mockQuery.mock.calls[0][0];
      const options = queryArgs.options as { model: string };
      expect(options.model).toBe('claude-sonnet-5-5');
    });

    it('logs usage and cost from final result', async () => {
      const resultWithCost = makeResultSuccess();
      (resultWithCost as any).usage = {
        input_tokens: 5000,
        output_tokens: 2000,
        cache_read_input_tokens: 1500,
        cache_creation_input_tokens: null,
        server_tool_use: null,
        service_tier: null,
        cache_creation: null,
      };
      (resultWithCost as any).total_cost_usd = 0.0234;
      (resultWithCost as any).modelUsage = {
        'claude-sonnet-5-5': {
          inputTokens: 5000,
          outputTokens: 2000,
          cacheReadInputTokens: 1500,
          cacheCreationInputTokens: 0,
        },
      };
      const mockSession = makeSdkSession([resultWithCost]);
      const mockQuery = jest.fn().mockReturnValue(mockSession);
      mockSdkModule({
        query: mockQuery,
      } as never);
      const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

      const adapter = await createAdapter();
      await adapter.generateAndVerify(makeParams());

      const logCalls = consoleSpy.mock.calls.map(call => String(call[0]));
      expect(
        logCalls.some(
          message =>
            message.includes('Usage: 5000 input') && message.includes('1500 cached') && message.includes('2000 output')
        )
      ).toBe(true);
      const costLines = logCalls.filter(message => message.includes('Cost:'));
      expect(costLines).toHaveLength(1);
      const match = /input \(USD \$(\d+\.\d{4})\) \/ output \(USD \$(\d+\.\d{4})\)/.exec(costLines[0]);
      expect(Number(match?.[1])).toBeCloseTo(0.0103, 4);
      expect(Number(match?.[2])).toBeCloseTo(0.02, 4);
    });

    it('falls back to the total cost line when modelUsage is absent', async () => {
      const resultWithCost = makeResultSuccess();
      (resultWithCost as any).total_cost_usd = 0.0234;
      mockSdkModule({ query: jest.fn().mockReturnValue(makeSdkSession([resultWithCost])) } as never);
      const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

      const adapter = await createAdapter();
      await adapter.generateAndVerify(makeParams());

      const costLines = consoleSpy.mock.calls.map(call => String(call[0])).filter(message => message.includes('Cost:'));
      expect(costLines).toHaveLength(1);
      expect(costLines[0]).toContain('Cost: $0.0234 USD');
    });

    it('prints through the presenter passed as the second constructor argument', async () => {
      const resultWithCost = makeResultSuccess();
      (resultWithCost as any).total_cost_usd = 0.0234;
      mockSdkModule({ query: jest.fn().mockReturnValue(makeSdkSession([resultWithCost])) } as never);
      const mockPresenter = {
        agentLine: jest.fn(), accent: jest.fn(), section: jest.fn(), note: jest.fn(),
        progress: jest.fn(), printValue: jest.fn(), blank: jest.fn(), outcome: jest.fn(),
      };

      const adapter = new AnthropicAgentAdapter(makeConfigService(), mockPresenter as unknown as CliPresenter);
      await adapter.generateAndVerify(makeParams());

      expect(mockPresenter.agentLine.mock.calls.map(call => call.slice(0, 2))).toContainEqual([
        'claude-agent-sdk', 'Cost: $0.0234 USD',
      ]);
    });

    it('prints no cost line when total cost is zero', async () => {
      mockSdkModule({ query: jest.fn().mockReturnValue(makeSdkSession([makeResultSuccess()])) } as never);
      const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

      const adapter = await createAdapter();
      await adapter.generateAndVerify(makeParams());

      const costLines = consoleSpy.mock.calls.map(call => String(call[0])).filter(message => message.includes('Cost:'));
      expect(costLines).toHaveLength(0);
    });

    it('reads mechanical model from stages.implement.models.mechanical config', async () => {
      const mockQuery = jest.fn().mockImplementation(() => makeSdkSession([makeResultSuccess()]));
      mockSdkModule({
        query: mockQuery,
      } as never);
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const adapter = await createAdapter({
        'stages.implement.models': { mechanical: 'claude-haiku-custom' },
      });
      const params = {
        ...makeParams(),
        options: {
          ...makeParams().options,
          modelRouting: 'mechanical' as const,
        },
      };
      await adapter.generateAndVerify(params);

      const queryArgs = mockQuery.mock.calls[0][0];
      const options = queryArgs.options as { model: string };
      expect(options.model).toBe('claude-haiku-custom');
    });

    it('throws when both model and models are configured', async () => {
      const mockSession = makeSdkSession([makeResultSuccess()]);
      const mockQuery = jest.fn().mockReturnValue(mockSession);
      mockSdkModule({
        query: mockQuery,
      } as never);

      const adapter = await createAdapter({
        'stages.implement.model': 'claude-sonnet-4-6',
        'stages.implement.models': { mechanical: 'claude-haiku-custom' },
      });

      await expect(adapter.generateAndVerify(makeParams())).rejects.toThrow(
        'stages.implement.model and stages.implement.models are mutually exclusive.'
      );
    });
  });

  describe('generateAndVerify', () => {
    it('renders object plan risks with severity prefixes in the initial prompt', async () => {
      const mockQuery = jest.fn().mockImplementation(() => makeSdkSession([makeResultSuccess()]));
      mockSdkModule({ query: mockQuery } as never);
      const params = makeParams();

      const adapter = await createAdapter();
      await adapter.generateAndVerify({
        ...params,
        planArtifact: {
          ...params.planArtifact,
          plan: { ...params.planArtifact.plan, risks: [{ description: 'Shared module change', severity: 'high' }] },
        },
      });

      const initialPrompt = (mockQuery.mock.calls[0][0] as { prompt: string }).prompt;
      expect(initialPrompt).toContain('[high] Shared module change');
    });

    it('invokes the Claude Agent SDK with repo-scoped access and the verification whitelist', async () => {
      const mockQuery = jest.fn().mockImplementation(() => makeSdkSession([makeResultSuccess()]));
      mockSdkModule({
        query: mockQuery,
      } as never);

      const adapter = await createAdapter();
      await adapter.generateAndVerify({
        ...makeParams('/repo/primary', [
          {
            id: 'v1',
            name: 'build',
            command: 'npm test',
            policy: 'enforced',
            aliases: [],
          },
        ]),
        repoFiles: ['primary/src/foo.ts'],
        trackedFilePaths: ['primary/src/foo.ts'],
      });

      // Phase 1 call + incomplete-work loop iterations (mock sessions
      // never emit files_persisted so unvisited files trigger retries).
      expect(mockQuery.mock.calls.length).toBeGreaterThanOrEqual(1);

      const queryArgs = mockQuery.mock.calls[0][0];
      const options = queryArgs.options as Record<string, unknown>;
      const systemPrompt = options.systemPrompt as {
        type: string;
        preset: string;
        append: string;
      };
      const sandbox = options.sandbox as {
        enabled: boolean;
        failIfUnavailable: boolean;
        allowUnsandboxedCommands: boolean;
        autoAllowBashIfSandboxed: boolean;
        filesystem: {
          allowRead: string[];
          allowWrite: string[];
        };
      };
      const settings = options.settings as { claudeMdExcludes: string[] };
      const hooks = options.hooks as {
        PreToolUse: {
          hooks: ((input: unknown, toolUseId: string, context: { signal: AbortSignal }) => Promise<unknown>)[];
        }[];
      };
      const bashHook = hooks.PreToolUse[0].hooks[0];
      const mockLog = jest.spyOn(console, 'log').mockImplementation(() => {});

      expect(options.cwd).toBe('/repo/primary');
      expect(options.model).toBe('claude-sonnet-5-5');
      expect(options.canUseTool).toBeUndefined();
      expect(options.permissionMode).toBe('bypassPermissions');
      expect(options.allowDangerouslySkipPermissions).toBe(true);
      expect(options.agentProgressSummaries).toBe(true);
      expect(options.tools).toEqual(
        expect.arrayContaining(['Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep', 'TodoWrite', 'Task', 'Agent'])
      );
      expect(systemPrompt).toMatchObject({
        type: 'preset',
        preset: 'claude_code',
      });
      expect(systemPrompt.append).toContain('Repository directory: /repo/primary');
      expect(systemPrompt.append).not.toContain('npm test');
      expect(systemPrompt.append).not.toContain('src/foo.ts');
      const initialPrompt = (mockQuery.mock.calls[0][0] as { prompt: string }).prompt;
      expect(initialPrompt).toContain('npm test');
      expect(initialPrompt).toContain('src/foo.ts');
      expect(settings.claudeMdExcludes).toEqual(['/repo/primary/CLAUDE.md', '/repo/primary/.claude/CLAUDE.md']);
      expect(sandbox).toMatchObject({
        enabled: true,
        failIfUnavailable: true,
        allowUnsandboxedCommands: false,
        autoAllowBashIfSandboxed: true,
      });
      expect(sandbox.filesystem.allowRead).toEqual(['/repo/primary', '/repo/shared']);
      expect(sandbox.filesystem.allowWrite).toEqual(['/repo/primary']);

      try {
        const signal = new AbortController().signal;
        await expect(
          bashHook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_use_id: 'tool-1' }, 'tool-1', { signal })
        ).resolves.toEqual({});

        await expect(
          bashHook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'rm -rf /' }, tool_use_id: 'tool-2' }, 'tool-2', { signal })
        ).resolves.toMatchObject({
          continue: false,
          hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' },
        });
      } finally {
        expect(mockLog.mock.calls.some(([message]) => String(message).includes('Verification running: npm test'))).toBe(
          true
        );
        expect(mockLog.mock.calls.some(([message]) => String(message).includes('Verification denied: rm -rf /'))).toBe(
          true
        );
        mockLog.mockRestore();
      }

      // Each query() call returns a fresh session; verify at least the
      // first one was closed.
      const firstSession = mockQuery.mock.results[0]?.value as {
        close: jest.Mock;
      };
      expect(firstSession.close).toHaveBeenCalledTimes(1);
    });

    it('denies unallowed Bash commands through a PreToolUse hook', async () => {
      const mockQuery = jest.fn().mockImplementation(() => makeSdkSession([makeResultSuccess()]));
      mockSdkModule({ query: mockQuery } as never);
      const mockHookPresenter = {
        agentLine: jest.fn(), accent: jest.fn(), section: jest.fn(), note: jest.fn(),
        progress: jest.fn(), printValue: jest.fn(), blank: jest.fn(), outcome: jest.fn(),
      };

      const adapter = new AnthropicAgentAdapter(makeConfigService(), mockHookPresenter as unknown as CliPresenter);
      await adapter.generateAndVerify(
        makeParams('/repo/primary', [
          { id: 'v1', name: 'build', command: 'npm test', policy: 'enforced', aliases: [] },
        ])
      );

      type HookMatcher = {
        matcher: string;
        hooks: ((input: Record<string, unknown>, id: string, ctx: { signal: AbortSignal }) => Promise<unknown>)[];
      };
      const options = mockQuery.mock.calls[0][0].options as { hooks: { PreToolUse: HookMatcher[] } };
      const preToolUse = options.hooks.PreToolUse[0];
      const ctx = { signal: new AbortController().signal };
      const bashInput = (command: string) => ({
        hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'tool-1', tool_input: { command },
      });

      expect(preToolUse.matcher).toBe('Bash');
      await expect(preToolUse.hooks[0](bashInput('rm -rf /'), 'tool-1', ctx)).resolves.toMatchObject({
        continue: false,
        stopReason: expect.stringContaining('not in the verification whitelist'),
        hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' },
      });
      const allowed = await preToolUse.hooks[0](bashInput('npm test'), 'tool-2', ctx);
      expect(allowed).not.toHaveProperty('hookSpecificOutput');
      expect(allowed).not.toHaveProperty('continue');
      expect(mockHookPresenter.agentLine).toHaveBeenCalled();
      const printed = mockHookPresenter.agentLine.mock.calls.map(call => call.slice(0, 2));
      expect(printed).toContainEqual(['claude-agent-sdk', 'Verification denied: rm -rf /']);
      expect(printed).toContainEqual(['claude-agent-sdk', 'Verification running: npm test']);
    });

    it('sets autoCompactWindow in SDK settings', async () => {
      const mockSession = makeSdkSession([makeResultSuccess()]);
      const mockQuery = jest.fn().mockReturnValue(mockSession);
      mockSdkModule({
        query: mockQuery,
      } as never);
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const adapter = await createAdapter();
      await adapter.generateAndVerify(makeParams());

      const queryArgs = mockQuery.mock.calls[0][0];
      const options = queryArgs.options as Record<string, unknown>;
      const settings = options.settings as {
        claudeMdExcludes: string[];
        autoCompactWindow: number;
      };
      expect(settings.autoCompactWindow).toBe(20000);
    });

    it('streams task and tool progress messages before the final result', async () => {
      const mockSession = makeSdkSession([
        makeTaskProgressMessage(),
        makeToolProgressMessage(),
        makeFilesPersistedMessage(),
        makeToolUseSummaryMessage('Ran `npm test` successfully.'),
        makeResultSuccess(),
      ]);
      const mockQuery = jest.fn().mockReturnValue(mockSession);
      mockSdkModule({
        query: mockQuery,
      } as never);
      const mockLog = jest.spyOn(console, 'log').mockImplementation(() => {});

      try {
        const adapter = await createAdapter();
        await adapter.generateAndVerify(makeParams());

        expect(
          mockLog.mock.calls.some(([message]) => String(message).includes('Task progress: Checking file boundaries'))
        ).toBe(true);
        expect(
          mockLog.mock.calls.some(([message]) => String(message).includes('Tool progress: Write (2.4s) · task: task-1'))
        ).toBe(true);
        expect(mockLog.mock.calls.some(([message]) => String(message).includes('File updated: src/foo.ts'))).toBe(true);
        expect(mockLog.mock.calls.some(([message]) => String(message).includes('Verification passed: npm test'))).toBe(
          true
        );
      } finally {
        mockLog.mockRestore();
      }
    });

    it('streams api_retry, status, rate_limit, compact, and session_state diagnostic messages', async () => {
      const mockSession = makeSdkSession([
        makeTaskProgressMessage(),
        makeApiRetryMessage(),
        makeStatusMessage('compacting'),
        makeRateLimitEventMessage(),
        makeCompactBoundaryMessage(),
        makeSessionStateChangedMessage('idle'),
        makeResultSuccess(),
      ]);
      const mockQuery = jest.fn().mockReturnValue(mockSession);
      mockSdkModule({
        query: mockQuery,
      } as never);
      const mockLog = jest.spyOn(console, 'log').mockImplementation(() => {});

      try {
        const adapter = await createAdapter();
        await adapter.generateAndVerify(makeParams());

        expect(
          mockLog.mock.calls.some(([message]) => String(message).includes('API retry: attempt 1/3 after HTTP 529'))
        ).toBe(true);
        expect(mockLog.mock.calls.some(([message]) => String(message).includes('Status: compacting'))).toBe(true);
        expect(mockLog.mock.calls.some(([message]) => String(message).includes('Rate limit: updated'))).toBe(true);
        expect(
          mockLog.mock.calls.some(([message]) =>
            String(message).includes('Context compacted (auto, 45000 tokens before)')
          )
        ).toBe(true);
        expect(mockLog.mock.calls.some(([message]) => String(message).includes('Session state: idle'))).toBe(true);
      } finally {
        mockLog.mockRestore();
      }
    });

    it('throws when the SDK returns an execution error', async () => {
      const mockSession = makeSdkSession([makeResultError()]);
      const mockQuery = jest.fn().mockReturnValue(mockSession);
      mockSdkModule({
        query: mockQuery,
      } as never);

      const adapter = await createAdapter();

      await expect(adapter.generateAndVerify(makeParams())).rejects.toThrow('verification failed');

      expect(mockSession.close).toHaveBeenCalledTimes(1);
    });

    it('fails fast when the Anthropic API key is missing', async () => {
      const mockSession = makeSdkSession([makeResultSuccess()]);
      const mockQuery = jest.fn().mockReturnValue(mockSession);
      mockSdkModule({
        query: mockQuery,
      } as never);

      const adapter = await createAdapter({ 'ai.anthropicApiKey': '' });

      await expect(adapter.generateAndVerify(makeParams())).rejects.toThrow(/requires `ai\.anthropicApiKey`/);
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('includes global and repo CLAUDE.md content in the system prompt', async () => {
      const repoDir = createManagedTempDir('claude');
      const homeDir = createManagedTempDir('home');
      fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
      fs.writeFileSync(path.join(homeDir, '.claude', 'CLAUDE.md'), 'global context line', 'utf-8');
      fs.writeFileSync(path.join(repoDir, 'CLAUDE.md'), 'repo context line', 'utf-8');

      mockHomedir.mockReturnValue(homeDir);
      const mockLog = jest.spyOn(console, 'log').mockImplementation(() => {});

      const mockSession = makeSdkSession([makeResultSuccess()]);
      const mockQuery = jest.fn().mockReturnValue(mockSession);
      mockSdkModule({
        query: mockQuery,
      } as never);

      try {
        const adapter = await createAdapter();
        await adapter.generateAndVerify({
          ...makeParams(repoDir),
          conventionsSection: 'Repository conventions (primary):\n- Formatter: prettier (semi: false)',
        });

        const queryArgs = mockQuery.mock.calls[0][0];
        const options = queryArgs.options as Record<string, unknown>;
        const systemPrompt = options.systemPrompt as { append: string };

        expect(systemPrompt.append).toContain('Repo AI context:');
        expect(systemPrompt.append).toContain('Repository conventions (primary):');
        expect(systemPrompt.append).toContain('## ~/.claude/CLAUDE.md');
        expect(systemPrompt.append).toContain('global context line');
        expect(systemPrompt.append).toContain('## CLAUDE.md');
        expect(systemPrompt.append).toContain('repo context line');
        expect(mockLog).not.toHaveBeenCalledWith(expect.stringContaining('⚠'));
      } finally {
        mockLog.mockRestore();
        fs.rmSync(repoDir, { recursive: true, force: true });
        fs.rmSync(homeDir, { recursive: true, force: true });
      }
    });

    it('includes repo conventions in continuation prompts', async () => {
      const repoDir = createManagedTempDir('claude-continuation');
      const mockQuery = jest.fn().mockImplementation(() => makeSdkSession([makeResultSuccess()]));
      mockSdkModule({
        query: mockQuery,
      } as never);
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const adapter = await createAdapter();
      await adapter.generateAndVerify({
        ...makeParams(repoDir),
        repoFiles: ['primary/src/foo.ts'],
        trackedFilePaths: ['primary/src/foo.ts'],
        conventionsSection: 'Repository conventions (primary):\n- Formatter: prettier (semi: false)',
      });

      expect(mockQuery.mock.calls[1][0].prompt).toContain('Repository conventions (primary):');
      expect(mockQuery.mock.calls[1][0].prompt).toContain('Formatter: prettier');
    });

    it('warns when the global CLAUDE.md is missing', async () => {
      const repoDir = createManagedTempDir('claude');
      fs.writeFileSync(path.join(repoDir, 'CLAUDE.md'), 'repo context line', 'utf-8');

      const homeDir = createManagedTempDir('home');
      mockHomedir.mockReturnValue(homeDir);
      const mockLog = jest.spyOn(console, 'log').mockImplementation(() => {});
      const mockSession = makeSdkSession([makeResultSuccess()]);
      const mockQuery = jest.fn().mockReturnValue(mockSession);
      mockSdkModule({
        query: mockQuery,
      } as never);

      try {
        const adapter = await createAdapter();
        await adapter.generateAndVerify(makeParams(repoDir));

        expect(mockLog).toHaveBeenCalledWith(expect.stringContaining('⚠ Missing CLAUDE.md file at'));
      } finally {
        mockLog.mockRestore();
        fs.rmSync(repoDir, { recursive: true, force: true });
        fs.rmSync(homeDir, { recursive: true, force: true });
      }
    });

    it('resolves with modelsUsed containing the routed model', async () => {
      const mockQuery = jest.fn().mockImplementation(() => makeSdkSession([makeResultSuccess()]));
      mockSdkModule({ query: mockQuery } as never);
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const adapter = await createAdapter();
      const result = await adapter.generateAndVerify(makeParams());

      expect(result.modelsUsed).toEqual([expect.any(String)]);
    });
  });

  describe('incomplete-work loop stall detection', () => {
    const makeFilesPersistedFor = (filenames: string[]): SDKMessage =>
      ({
        type: 'system',
        subtype: 'files_persisted',
        files: filenames.map((f, i) => ({ filename: f, file_id: `file-${i}` })),
        failed: [],
        processed_at: '2026-06-09T10:00:00.000Z',
        uuid: '22222222-2222-2222-2222-222222222222',
        session_id: 'session-loop',
      }) as SDKMessage;

    const makeWritingSession = (n: number) =>
      makeSdkSession([
        makeFilesPersistedFor([`/repo/primary/src/extra${n}.ts`]),
        makeResultSuccess({ session_id: 'session-loop' }),
      ]);

    it('skips loop when all planned files touched in initial pass', async () => {
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const initialSession = makeSdkSession([
        makeFilesPersistedFor(['/repo/primary/src/foo.ts', '/repo/primary/src/bar.ts']),
        makeResultSuccess({ session_id: 'session-loop' }),
      ]);
      const mockQuery = jest.fn().mockReturnValueOnce(initialSession);
      mockSdkModule({
        query: mockQuery,
      } as never);

      const adapter = await createAdapter();
      const params = makeParams();
      params.repoFiles = ['primary/src/foo.ts', 'primary/src/bar.ts'];

      await adapter.generateAndVerify(params);

      expect(mockQuery).toHaveBeenCalledTimes(1);
    });

    it('continues when workload decreases and completes', async () => {
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const initialSession = makeSdkSession([
        makeFilesPersistedFor(['/repo/primary/src/foo.ts']),
        makeResultSuccess({ session_id: 'session-loop' }),
      ]);
      const pass1Session = makeSdkSession([
        makeFilesPersistedFor(['/repo/primary/src/bar.ts']),
        makeResultSuccess({ session_id: 'session-loop-2' }),
      ]);
      const mockQuery = jest.fn().mockReturnValueOnce(initialSession).mockReturnValueOnce(pass1Session);
      mockSdkModule({
        query: mockQuery,
      } as never);

      const adapter = await createAdapter();
      const params = makeParams();
      params.repoFiles = ['primary/src/foo.ts', 'primary/src/bar.ts'];

      await adapter.generateAndVerify(params);

      expect(mockQuery).toHaveBeenCalledTimes(2);
    });

    it('breaks after 2 non-improving passes', async () => {
      const mockLog = jest.spyOn(console, 'log').mockImplementation(() => {});

      const initialSession = makeSdkSession([makeResultSuccess({ session_id: 'session-loop' })]);
      const mockQuery = jest
        .fn()
        .mockReturnValueOnce(initialSession)
        .mockReturnValueOnce(makeWritingSession(1))
        .mockReturnValueOnce(makeWritingSession(2));
      mockSdkModule({
        query: mockQuery,
      } as never);

      const adapter = await createAdapter();
      const params = makeParams();
      params.repoFiles = ['primary/src/foo.ts'];

      await adapter.generateAndVerify(params);

      expect(mockQuery).toHaveBeenCalledTimes(3);
      expect(mockLog).toHaveBeenCalledWith(expect.stringContaining('Workload not decreasing'));
    });

    it('stops after 2 consecutive non-idle passes that change no files', async () => {
      const mockLog = jest.spyOn(console, 'log').mockImplementation(() => {});

      const repoFiles = Array.from({ length: 15 }, (_, i) => `primary/src/file${i}.ts`);
      const mockQuery = jest.fn();
      for (let i = 0; i < 6; i++) {
        mockQuery.mockReturnValueOnce(makeSdkSession([makeResultSuccess({ session_id: 'session-loop' })]));
      }
      mockSdkModule({ query: mockQuery } as never);

      const adapter = await createAdapter();
      const params = makeParams();
      params.repoFiles = repoFiles;

      await adapter.generateAndVerify(params);

      expect(mockQuery).toHaveBeenCalledTimes(3);
      expect(mockLog).toHaveBeenCalledWith(expect.stringContaining('No file changes across 2 passes'));
    });

    it('treats a NO-CHANGE declaration as progress and ends the loop', async () => {
      const mockLog = jest.spyOn(console, 'log').mockImplementation(() => {});

      const mockQuery = jest
        .fn()
        .mockReturnValueOnce(makeSdkSession([makeResultSuccess({ session_id: 'session-loop' })]))
        .mockReturnValueOnce(
          makeSdkSession([makeResultSuccess({ session_id: 'session-loop', result: 'Done.\nNO-CHANGE: src/foo.ts' })]),
        );
      mockSdkModule({ query: mockQuery } as never);

      const adapter = await createAdapter();
      const params = makeParams();
      params.repoFiles = ['primary/src/foo.ts'];

      await adapter.generateAndVerify(params);

      expect(mockQuery).toHaveBeenCalledTimes(2);
      expect(mockLog).toHaveBeenCalledWith(
        expect.stringContaining('no change required (agent-declared): src/foo.ts'),
      );
    });

    it('does not count idle pass toward stall budget', async () => {
      const mockLog = jest.spyOn(console, 'log').mockImplementation(() => {});

      const initialSession = makeSdkSession([makeResultSuccess({ session_id: 'session-loop' })]);
      // idle pass: num_turns = 1
      const idleSession = makeSdkSession([makeResultSuccess({ session_id: 'session-loop', num_turns: 1 })]);
      // two non-improving passes that exhaust the stall budget (threshold = 2 for 1-file plan)
      const mockQuery = jest
        .fn()
        .mockReturnValueOnce(initialSession)
        .mockReturnValueOnce(idleSession)
        .mockReturnValueOnce(makeWritingSession(2))
        .mockReturnValueOnce(makeWritingSession(3));
      mockSdkModule({ query: mockQuery } as never);

      const adapter = await createAdapter();
      const params = makeParams();
      params.repoFiles = ['primary/src/foo.ts'];

      await adapter.generateAndVerify(params);

      // initial + idle + 2 stall passes = 4 total (idle was skipped from stall budget)
      expect(mockQuery).toHaveBeenCalledTimes(4);
      expect(mockLog).toHaveBeenCalledWith(expect.stringContaining('Workload not decreasing'));
    });

    it('stops after 3 consecutive idle passes', async () => {
      const mockLog = jest.spyOn(console, 'log').mockImplementation(() => {});

      const initialSession = makeSdkSession([makeResultSuccess({ session_id: 'session-loop' })]);
      const idle1 = makeSdkSession([makeResultSuccess({ session_id: 'session-loop', num_turns: 1 })]);
      const idle2 = makeSdkSession([makeResultSuccess({ session_id: 'session-loop', num_turns: 1 })]);
      const idle3 = makeSdkSession([makeResultSuccess({ session_id: 'session-loop', num_turns: 1 })]);
      const mockQuery = jest
        .fn()
        .mockReturnValueOnce(initialSession)
        .mockReturnValueOnce(idle1)
        .mockReturnValueOnce(idle2)
        .mockReturnValueOnce(idle3);
      mockSdkModule({ query: mockQuery } as never);

      const adapter = await createAdapter();
      const params = makeParams();
      params.repoFiles = ['primary/src/foo.ts'];

      await adapter.generateAndVerify(params);

      // initial + 3 idle passes = 4 total, then stopped by idle cap
      expect(mockQuery).toHaveBeenCalledTimes(4);
      expect(mockLog).toHaveBeenCalledWith(expect.stringContaining('consecutive idle passes'));
    });

    it('logs diagnostic when pass produces no tool calls', async () => {
      const mockLog = jest.spyOn(console, 'log').mockImplementation(() => {});

      const initialSession = makeSdkSession([makeResultSuccess({ session_id: 'session-loop' })]);
      const idleSession = makeSdkSession([makeResultSuccess({ session_id: 'session-loop', num_turns: 1, result: 'I could not find any files to edit.' })]);
      const pass2Session = makeSdkSession([makeResultSuccess({ session_id: 'session-loop' })]);
      const pass3Session = makeSdkSession([makeResultSuccess({ session_id: 'session-loop' })]);
      const mockQuery = jest
        .fn()
        .mockReturnValueOnce(initialSession)
        .mockReturnValueOnce(idleSession)
        .mockReturnValueOnce(pass2Session)
        .mockReturnValueOnce(pass3Session);
      mockSdkModule({ query: mockQuery } as never);

      const adapter = await createAdapter();
      const params = makeParams();
      params.repoFiles = ['primary/src/foo.ts'];

      await adapter.generateAndVerify(params);

      expect(mockLog).toHaveBeenCalledWith(expect.stringContaining('produced no tool calls (idle)'));
      expect(mockLog).toHaveBeenCalledWith(expect.stringContaining('I could not find any files to edit.'));
    });

    it('scales stall threshold with file count', async () => {
      const mockLog = jest.spyOn(console, 'log').mockImplementation(() => {});

      // 15 concrete files → threshold = Math.max(2, ceil(15/5)) = 3
      const repoFiles = Array.from({ length: 15 }, (_, i) => `primary/src/file${i}.ts`);
      const sessions = [
        makeSdkSession([makeResultSuccess({ session_id: 'session-loop' })]),
        ...Array.from({ length: 4 }, (_, i) => makeWritingSession(i)),
      ];
      const mockQuery = jest.fn();
      for (const session of sessions) mockQuery.mockReturnValueOnce(session);
      mockSdkModule({ query: mockQuery } as never);

      const adapter = await createAdapter();
      const params = makeParams();
      params.repoFiles = repoFiles;

      await adapter.generateAndVerify(params);

      // initial + 3 stall passes = 4 total (threshold = 3)
      expect(mockQuery).toHaveBeenCalledTimes(4);
      expect(mockLog).toHaveBeenCalledWith(expect.stringContaining('Workload not decreasing'));
    });

    it('includes progress summary in continuation prompt', async () => {
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const initialSession = makeSdkSession([makeResultSuccess({ session_id: 'session-loop' })]);
      const pass1Session = makeSdkSession([makeResultSuccess({ session_id: 'session-loop' })]);
      const pass2Session = makeSdkSession([makeResultSuccess({ session_id: 'session-loop' })]);
      const mockQuery = jest
        .fn()
        .mockReturnValueOnce(initialSession)
        .mockReturnValueOnce(pass1Session)
        .mockReturnValueOnce(pass2Session);
      mockSdkModule({ query: mockQuery } as never);

      const adapter = await createAdapter();
      const params = makeParams();
      params.repoFiles = ['primary/src/foo.ts'];

      await adapter.generateAndVerify(params);

      const secondCallPrompt = (mockQuery.mock.calls[1][0] as { prompt: string }).prompt;
      expect(secondCallPrompt).toContain('Progress: 0/1 files modified');
    });

    it('includes plan summary in continuation prompt', async () => {
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const initialSession = makeSdkSession([makeResultSuccess({ session_id: 'session-loop' })]);
      const pass1Session = makeSdkSession([makeResultSuccess({ session_id: 'session-loop' })]);
      const pass2Session = makeSdkSession([makeResultSuccess({ session_id: 'session-loop' })]);
      const mockQuery = jest
        .fn()
        .mockReturnValueOnce(initialSession)
        .mockReturnValueOnce(pass1Session)
        .mockReturnValueOnce(pass2Session);
      mockSdkModule({ query: mockQuery } as never);

      const adapter = await createAdapter();
      const params = makeParams();
      params.repoFiles = ['primary/src/foo.ts'];

      await adapter.generateAndVerify(params);

      const secondCallPrompt = (mockQuery.mock.calls[1][0] as { prompt: string }).prompt;
      expect(secondCallPrompt).toContain('Plan summary:');
    });

    it('includes verification commands in continuation prompt', async () => {
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const initialSession = makeSdkSession([makeResultSuccess({ session_id: 'session-loop' })]);
      const pass1Session = makeSdkSession([makeResultSuccess({ session_id: 'session-loop' })]);
      const pass2Session = makeSdkSession([makeResultSuccess({ session_id: 'session-loop' })]);
      const mockQuery = jest
        .fn()
        .mockReturnValueOnce(initialSession)
        .mockReturnValueOnce(pass1Session)
        .mockReturnValueOnce(pass2Session);
      mockSdkModule({ query: mockQuery } as never);

      const adapter = await createAdapter();
      const params = makeParams('/repo/primary', [
        { id: 'build', name: 'Build', command: 'yarn build', policy: 'enforced' as const, aliases: [] },
      ]);
      params.repoFiles = ['primary/src/foo.ts'];

      await adapter.generateAndVerify(params);

      const secondCallPrompt = (mockQuery.mock.calls[1][0] as { prompt: string }).prompt;
      expect(secondCallPrompt).toContain('yarn build');
    });

    it('resets stall counter on resumed improvement', async () => {
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const initialSession = makeSdkSession([makeResultSuccess({ session_id: 'session-loop' })]);
      const pass1Session = makeSdkSession([
        makeFilesPersistedFor(['/repo/primary/src/a.ts']),
        makeResultSuccess({ session_id: 'session-loop' }),
      ]);
      const pass2Session = makeSdkSession([makeResultSuccess({ session_id: 'session-loop' })]);
      const pass3Session = makeSdkSession([makeResultSuccess({ session_id: 'session-loop' })]);
      const mockQuery = jest
        .fn()
        .mockReturnValueOnce(initialSession)
        .mockReturnValueOnce(pass1Session)
        .mockReturnValueOnce(pass2Session)
        .mockReturnValueOnce(pass3Session);
      mockSdkModule({
        query: mockQuery,
      } as never);

      const adapter = await createAdapter();
      const params = makeParams();
      params.repoFiles = ['primary/src/a.ts', 'primary/src/b.ts'];

      await adapter.generateAndVerify(params);

      expect(mockQuery).toHaveBeenCalledTimes(4);
    });
  });

  it('uses initialPromptOverride as the prompt when set', async () => {
    const mockQuery = jest.fn().mockImplementation(() => makeSdkSession([makeResultSuccess()]));
    mockSdkModule({
      query: mockQuery,
    } as never);
    jest.spyOn(console, 'log').mockImplementation(() => {});

    const adapter = await createAdapter();
    const params = {
      ...makeParams(),
      options: {
        ...makeParams().options,
        initialPromptOverride: 'custom override',
      },
    };
    await adapter.generateAndVerify(params);

    const queryArgs = mockQuery.mock.calls[0][0] as { prompt: string };
    expect(queryArgs.prompt).toBe('custom override');
  });

  it('adds a one-line skill reminder on the initialPromptOverride turn', async () => {
    const fragment = '\n\n## Skill: test-driven-development\nContent';
    jest.spyOn(skillContent, 'buildSkillPromptFragment').mockResolvedValue(fragment);
    const mockQuery = jest.fn().mockImplementation(() => makeSdkSession([makeResultSuccess()]));
    mockSdkModule({
      query: mockQuery,
    } as never);
    jest.spyOn(console, 'log').mockImplementation(() => {});

    const adapter = await createAdapter();
    const params = {
      ...makeParams(),
      skillNames: ['test-driven-development'],
      options: {
        ...makeParams().options,
        initialPromptOverride: 'custom override',
      },
    };
    await adapter.generateAndVerify(params);

    const queryArgs = mockQuery.mock.calls[0][0] as { prompt: string };
    expect(queryArgs.prompt).toBe('custom override\n\nFollow the loaded skill: `test-driven-development`.');
  });

  it('re-injects skills skipped on a resumed session in continuation prompts only', async () => {
    const initialFragment = '\n\n## Skill: coding-style\nStyle';
    const fullFragment = '\n\n## Skill: test-driven-development\nTDD\n\n## Skill: coding-style\nStyle';
    jest.spyOn(skillContent, 'buildSkillPromptFragment').mockResolvedValue(initialFragment);
    jest.spyOn(skillContent, 'buildSkillPromptFragmentQuietly').mockResolvedValue(fullFragment);
    jest.spyOn(console, 'log').mockImplementation(() => {});
    const mockQuery = jest.fn().mockImplementation(() => makeSdkSession([makeResultSuccess({ session_id: 'session-loop' })]));
    mockSdkModule({ query: mockQuery } as never);
    const params = {
      ...makeParams(), skillNames: ['coding-style'], allSkillNames: ['test-driven-development', 'coding-style'],
    };
    params.repoFiles = ['primary/src/foo.ts'];

    await (await createAdapter()).generateAndVerify(params);

    expect(mockQuery.mock.calls.length).toBeGreaterThanOrEqual(2);
    const prompts = mockQuery.mock.calls.map(call => (call[0] as { prompt: string }).prompt);
    expect(prompts[0]).not.toContain('## Skill: test-driven-development');
    expect(prompts[1]).toContain('## Skill: test-driven-development');
  });

  describe('finalMessage', () => {
    const run = async (results: string[], repoFiles: string[] = []) => {
      const mockQuery = jest.fn();
      for (const result of results) {
        mockQuery.mockReturnValueOnce(makeSdkSession([makeResultSuccess({ session_id: 'session-fm', result })]));
      }
      mockQuery.mockImplementation(() => makeSdkSession([makeResultSuccess({ session_id: 'session-fm', result: '' })]));
      mockSdkModule({ query: mockQuery } as never);
      const params = makeParams();
      params.repoFiles = repoFiles;
      const result = await (await createAdapter()).generateAndVerify(params);
      return { result, mockQuery };
    };

    beforeEach(() => {
      jest.spyOn(console, 'log').mockImplementation(() => {});
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('returns the trimmed final result text as finalMessage', async () => {
      const { result, mockQuery } = await run(['  Fixed step 2. \n']);

      expect(mockQuery).toHaveBeenCalledTimes(1);
      expect(result.finalMessage).toBe('Fixed step 2.');
    });

    it('returns the last continuation pass text as finalMessage', async () => {
      const { result, mockQuery } = await run(['first', 'second\nNO-CHANGE: src/foo.ts'], ['primary/src/foo.ts']);

      expect(mockQuery).toHaveBeenCalledTimes(2);
      expect((mockQuery.mock.calls[1][0] as { prompt: string }).prompt).toContain('Progress:');
      expect(result.finalMessage).toBe('second\nNO-CHANGE: src/foo.ts');
    });

    it('keeps the earlier pass text when a later continuation pass returns only whitespace', async () => {
      const { result, mockQuery } = await run(['first', '  \n'], ['src/foo.ts']);

      expect(mockQuery.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect((mockQuery.mock.calls[1][0] as { prompt: string }).prompt).toContain('Progress:');
      expect(result.finalMessage).toBe('first');
    });

    it('omits finalMessage when the result text is whitespace only', async () => {
      const { result, mockQuery } = await run(['   ']);

      expect(mockQuery).toHaveBeenCalledTimes(1);
      expect('finalMessage' in result).toBe(false);
    });
  });

  describe('plan problem reports', () => {
    const run = async (results: string[], repoFiles: string[] = []) => {
      const mockQuery = jest.fn();
      for (const result of results) {
        mockQuery.mockReturnValueOnce(makeSdkSession([makeResultSuccess({ session_id: 'session-pp', result })]));
      }
      mockQuery.mockImplementation(() => makeSdkSession([makeResultSuccess({ session_id: 'session-pp' })]));
      mockSdkModule({ query: mockQuery } as never);
      const params = makeParams();
      params.planArtifact.plan.steps = [{ description: 'step 1' }, { description: 'step 2' }];
      params.repoFiles = repoFiles;
      return (await createAdapter()).generateAndVerify(params);
    };

    beforeEach(() => {
      jest.spyOn(console, 'log').mockImplementation(() => {});
    });

    it('returns no reports when none are made', async () => {
      const result = await run(['Done.']);

      expect(result.planProblems).toEqual([]);
    });

    it('records a report from the initial session result', async () => {
      const result = await run(['PLAN-PROBLEM: 1 | wrong path | used src/b.ts']);

      expect(result.planProblems).toEqual([{ step: 1, reason: 'wrong path', instead: 'used src/b.ts' }]);
    });

    it('records a report from a continuation pass', async () => {
      const result = await run(['Done.', 'PLAN-PROBLEM: 2 | stale | skipped\nNO-CHANGE: src/foo.ts'], ['primary/src/foo.ts']);

      expect(result.planProblems).toEqual([{ step: 2, reason: 'stale', instead: 'skipped' }]);
    });

    it('keeps the first report when a later pass reports the same step', async () => {
      const result = await run(
        ['PLAN-PROBLEM: 1 | first | one', 'PLAN-PROBLEM: 1 | second | two\nNO-CHANGE: src/foo.ts'],
        ['primary/src/foo.ts'],
      );

      expect(result.planProblems).toEqual([{ step: 1, reason: 'first', instead: 'one' }]);
    });

    it('records nothing from a non-success result', () => {
      const activityState = { planProblems: [] as never[] };
      const errored = makeResultError({ result: 'PLAN-PROBLEM: 1 | a | b' } as never);

      collectResultPlanProblems(activityState as never, errored, 2);

      expect(activityState.planProblems).toEqual([]);
    });

    it('drops a step number above the plan step count', async () => {
      const result = await run(['PLAN-PROBLEM: 3 | a | b']);

      expect(result.planProblems).toEqual([]);
    });
  });

  describe('buildSystemPrompt', () => {
    const baseArgs = {
      repoDir: '/tmp/repo-a',
    };

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('contains role identity and repository directory', () => {
      const result = buildSystemPrompt(baseArgs);
      expect(result).toContain('You are an expert software engineer');
      expect(result).toContain('Repository directory: /tmp/repo-a');
    });

    it('contains implementer rules and summary template', () => {
      const result = buildSystemPrompt(baseArgs);
      expect(result).toContain('Writes must stay scoped to the primary repository');
      expect(result).toContain('### What I changed');
    });

    it('lists the Skill tool in the Available tools section', () => {
      const result = buildSystemPrompt(baseArgs);
      expect(result).toContain('- Skill(skill, args?): invoke a specialized skill');
    });

    it('does not contain ticket key', () => {
      const result = buildSystemPrompt(baseArgs);
      expect(result).not.toContain('Ticket key:');
    });

    it('does not contain plan summary', () => {
      const result = buildSystemPrompt(baseArgs);
      expect(result).not.toContain('Plan summary:');
    });

    it('does not contain "Files for context" when no contextFiles are passed', () => {
      const result = buildSystemPrompt(baseArgs);
      expect(result).not.toContain('Files for context');
    });

    it('does not contain "Files to implement"', () => {
      const result = buildSystemPrompt(baseArgs);
      expect(result).not.toContain('Files to implement:');
    });
  });

  describe('implementer system prompt completion rules', () => {
    const systemPrompt = buildSystemPrompt({ repoDir: '/tmp/repo' });

    it.each([
      're-read every plan step',
      'exact file name, extension and path',
      "must assert the call's arguments",
      'Run lint on every file you edited, including specs',
      'step | file:line evidence | done or not done',
    ])('contains the rule fragment %p', fragment => {
      expect(systemPrompt).toContain(fragment);
    });

    it('places the step table after the assumptions section', () => {
      expect(systemPrompt.indexOf('### Step table')).toBeGreaterThan(
        systemPrompt.indexOf('### Assumptions / risk note'),
      );
    });
  });

  describe('UI design compliance in system prompt', () => {
    it('appends compliance section when uiDesignScreenshotPaths present', async () => {
      const mockQuery = jest.fn().mockImplementation(() => makeSdkSession([makeResultSuccess()]));
      mockSdkModule({ query: mockQuery } as never);

      const adapter = await createAdapter();
      await adapter.generateAndVerify({
        ...makeParams(),
        uiDesignScreenshotPaths: ['/tmp/design.png'],
      });

      const queryArgs = mockQuery.mock.calls[0][0];
      const options = queryArgs.options as Record<string, unknown>;
      const systemPrompt = options.systemPrompt as { append: string };
      expect(systemPrompt.append).toContain('UI design compliance');
    });

    it('does not append compliance section when uiDesignScreenshotPaths absent', async () => {
      const mockQuery = jest.fn().mockImplementation(() => makeSdkSession([makeResultSuccess()]));
      mockSdkModule({ query: mockQuery } as never);

      const adapter = await createAdapter();
      await adapter.generateAndVerify(makeParams());

      const queryArgs = mockQuery.mock.calls[0][0];
      const options = queryArgs.options as Record<string, unknown>;
      const systemPrompt = options.systemPrompt as { append: string };
      expect(systemPrompt.append).not.toContain('UI design compliance');
    });
  });

  describe('UI design screenshots in agent session', () => {
    const screenshotHeading = 'Design screenshots (accessible via filesystem)';
    type SandboxOptions = { sandbox: { filesystem: { allowRead: string[]; allowWrite: string[] } } };

    it('adds the paths section once to the initial brief and grants each unique parent directory read access', async () => {
      const mockQuery = jest.fn().mockImplementation(() => makeSdkSession([makeResultSuccess()]));
      mockSdkModule({ query: mockQuery } as never);
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const adapter = await createAdapter();
      await adapter.generateAndVerify({
        ...makeParams(),
        uiDesignScreenshotPaths: ['/designs/a.png', '/designs/b.png', '/other/c.png'],
      });

      expect(mockQuery.mock.calls.length).toBeGreaterThanOrEqual(1);
      const queryArgs = mockQuery.mock.calls[0][0] as { prompt: string; options: SandboxOptions };
      expect(queryArgs.prompt.split(screenshotHeading)).toHaveLength(2);
      expect(queryArgs.prompt).toContain('- /designs/a.png');
      expect(queryArgs.options.sandbox.filesystem.allowRead).toEqual([
        '/repo/primary', '/repo/shared', '/designs', '/other',
      ]);
      expect(queryArgs.options.sandbox.filesystem.allowWrite).toEqual(['/repo/primary']);
    });

    it('leaves the brief and read roots unchanged when no screenshots are provided', async () => {
      const mockQuery = jest.fn().mockImplementation(() => makeSdkSession([makeResultSuccess()]));
      mockSdkModule({ query: mockQuery } as never);

      const adapter = await createAdapter();
      await adapter.generateAndVerify(makeParams());

      expect(mockQuery.mock.calls.length).toBeGreaterThanOrEqual(1);
      const queryArgs = mockQuery.mock.calls[0][0] as { prompt: string; options: SandboxOptions };
      expect(queryArgs.prompt).not.toContain(screenshotHeading);
      expect(queryArgs.options.sandbox.filesystem.allowRead).toEqual(['/repo/primary', '/repo/shared']);
    });
  });
});

describe('orphan deletion support', () => {
  let tmpDir: string;
  let repoDir: string;
  let outsideDir: string;

  beforeEach(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(jest.requireActual<typeof os>('os').tmpdir(), 'wf-del-')));
    repoDir = path.join(tmpDir, 'repo');
    outsideDir = path.join(tmpDir, 'outside');
    fs.mkdirSync(repoDir);
    fs.mkdirSync(outsideDir);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('deletes a file inside the repo root and records it as touched', async () => {
    fs.writeFileSync(path.join(repoDir, 'orphan.ts'), 'x');
    const touched = new Set<string>();
    const result = await deleteRepoFile(repoDir, 'orphan.ts', touched, mockPresenter);
    expect(result.deleted).toBe(true);
    expect(fs.existsSync(path.join(repoDir, 'orphan.ts'))).toBe(false);
    expect([...touched]).toEqual(['orphan.ts']);
    expect(mockPresenter.agentLine).toHaveBeenCalledWith('claude-agent-sdk', 'File deleted: orphan.ts', 'muted');
  });

  it('refuses an absolute path outside the repo root', async () => {
    const target = path.join(outsideDir, 'keep.txt');
    fs.writeFileSync(target, 'x');
    const result = await deleteRepoFile(repoDir, target, new Set(), mockPresenter);
    expect(result.deleted).toBe(false);
    expect(fs.existsSync(target)).toBe(true);
  });

  it('refuses a ".." escape', async () => {
    const target = path.join(outsideDir, 'keep.txt');
    fs.writeFileSync(target, 'x');
    const result = await deleteRepoFile(repoDir, '../outside/keep.txt', new Set(), mockPresenter);
    expect(result.deleted).toBe(false);
    expect(fs.existsSync(target)).toBe(true);
  });

  it('refuses a symlink escape', async () => {
    const target = path.join(outsideDir, 'keep.txt');
    fs.writeFileSync(target, 'x');
    fs.symlinkSync(outsideDir, path.join(repoDir, 'link'));
    const result = await deleteRepoFile(repoDir, 'link/keep.txt', new Set(), mockPresenter);
    expect(result.deleted).toBe(false);
    expect(fs.existsSync(target)).toBe(true);
  });

  it('does not report a deleted to-delete file as unvisited work', () => {
    const touched = new Set(['orphan.ts']);
    expect(computeUnvisited(['repo/orphan.ts', 'repo/other.ts'], 'repo', touched, new Set())).toEqual(['other.ts']);
  });

  it('allows the DeleteFile tool through canUseTool', async () => {
    const canUseTool = buildCanUseTool(new Set(), {}, mockPresenter);
    const decision = await canUseTool('mcp__wf__DeleteFile', { path: 'a.ts' }, {} as never);
    expect(decision?.behavior).toBe('allow');
  });

  it('names the DeleteFile tool in the system prompt tool list', () => {
    expect(buildSystemPrompt({ repoDir })).toContain('mcp__wf__DeleteFile(path)');
  });
});

describe('plain mv in canUseTool', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  const decide = (command: string, allowed: string[] = []) =>
    buildCanUseTool(new Set(allowed), {}, mockPresenter)('Bash', { command }, {} as never);

  it.each([
    'mv a.txt b.txt',
    'mv src/a.ts src/domain/a.ts',
    '  mv a.txt b.txt  ',
    'mkdir -p src/implement',
    'mkdir -p src/implement && mv a.ts src/implement/a.ts && mv b.ts src/implement/b.ts',
  ])('allows the plain move "%s"', async command => {
    expect((await decide(command))?.behavior).toBe('allow');
  });

  it.each([
    'mv a.txt b.txt; touch c.txt',
    'mv a.txt b.txt && rm -rf x',
    'mv a.txt $(whoami)',
    'mv a.txt b.txt > log',
    'mv -f a.txt b.txt',
    'mv a.txt',
    'mv a.txt b.txt c.txt',
    'mv *.ts dir',
    'mvx a.txt b.txt',
    'mkdir src/implement',
    'mkdir -p a && rm -rf b',
    'mkdir -p a; mv b c',
    'mkdir -p a b',
    'mv a b &&',
  ])('denies "%s"', async command => {
    expect((await decide(command))?.behavior).toBe('deny');
  });

  it('does not record a move as the last verification command', async () => {
    const activityState: { lastVerificationCommand?: string } = {};
    await buildCanUseTool(new Set(['yarn test']), activityState, mockPresenter)(
      'Bash', { command: 'mv a.txt b.txt' }, {} as never,
    );
    expect(activityState.lastVerificationCommand).toBeUndefined();
  });
});

describe('buildSdkOptions executable resolution', () => {
  const mockIsSeaRuntime = isSeaRuntime as jest.Mock;
  const mockLocateClaude = locateClaudeExecutable as jest.Mock;
  const mockIsNodeOnPath = isNodeOnPath as jest.Mock;

  const createMockSdkOptionsParams = () => ({
    repoDir: '/tmp/repo',
    additionalRepoDirs: [],
    uiDesignScreenshotPaths: [],
    model: 'claude-sonnet-4-6',
    apiKey: 'test-key',
    claudeContext: null,
    systemPromptBody: 'body',
    allowedCommands: new Set<string>(),
    activityState: {} as never,
    deleteFileServer: {} as never,
  });

  afterEach(() => {
    jest.restoreAllMocks();
    mockIsSeaRuntime.mockReset();
    mockLocateClaude.mockReset();
    mockIsNodeOnPath.mockReset();
  });

  it('sets pathToClaudeCodeExecutable to the located native binary in a SEA binary', () => {
    mockIsSeaRuntime.mockReturnValue(true);
    mockLocateClaude.mockReturnValue('/opt/claude/bin/claude');

    const options = buildSdkOptions(createMockSdkOptionsParams(), mockPresenter);

    expect(options.pathToClaudeCodeExecutable).toBe('/opt/claude/bin/claude');
    expect(mockLocateClaude).toHaveBeenCalledTimes(1);
    expect(mockLocateClaude.mock.calls[0]).toEqual([]);
  });

  it('throws an actionable error when claude is not on PATH in a SEA binary', () => {
    mockIsSeaRuntime.mockReturnValue(true);
    mockLocateClaude.mockReturnValue(undefined);

    expect(() => buildSdkOptions(createMockSdkOptionsParams(), mockPresenter)).toThrow(/claude.*PATH/s);
    expect(mockLocateClaude).toHaveBeenCalledTimes(1);
  });

  it('throws when claude resolves to a .js file and node is not on PATH', () => {
    mockIsSeaRuntime.mockReturnValue(true);
    mockLocateClaude.mockReturnValue('/opt/claude/cli.js');
    mockIsNodeOnPath.mockReturnValue(false);

    expect(() => buildSdkOptions(createMockSdkOptionsParams(), mockPresenter)).toThrow(/node.*PATH/s);
    expect(mockIsNodeOnPath).toHaveBeenCalledTimes(1);
  });

  it('omits pathToClaudeCodeExecutable outside a SEA binary', () => {
    mockIsSeaRuntime.mockReturnValue(false);

    const options = buildSdkOptions(createMockSdkOptionsParams(), mockPresenter);

    expect(options.pathToClaudeCodeExecutable).toBeUndefined();
    expect(mockLocateClaude).not.toHaveBeenCalled();
  });
});
