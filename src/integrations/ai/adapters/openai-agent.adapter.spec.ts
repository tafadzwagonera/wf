import { Test } from '@nestjs/testing';
import { CliPresenter } from '../../../common/presentation/cli-presenter.service';
import { ConfigService } from '@nestjs/config';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  classifyAgentError,
  createResponseIdReporter,
  extractUsageFromEvent,
  formatProgressMessage,
  parseRetryDelayMs,
  validateTypeScriptEdit,
  OpenAIAgentAdapter,
  oaiImplementTail,
  oaiTddImplementTail,
  buildContinuationPrompt,
  buildGrepCommand,
  computeWorkload,
} from './openai-agent.adapter';
import { detectMechanicalTask, planProblemInstruction } from './shared-routing';
import { loadAiContextConfig } from './load-ai-context-config';
import type { VerificationScript } from '../../../common/types/agent.schema';
import type { PlanStep } from '../../../common/types/ai.schema';
import { createTempDir as createManagedTempDir } from '../../../common/testing/temp-dir';

jest.mock('@openai/agents-openai', () => ({
  OpenAIResponsesCompactionSession: jest.fn(),
}));

jest.mock('openai', () => jest.fn());

jest.mock('@openai/agents', () => ({
  Agent: jest.fn(),
  MaxTurnsExceededError: class MaxTurnsExceededError extends Error {
    constructor(message: string) {
      super(message);
      this.name = 'MaxTurnsExceededError';
    }
  },
  ModelBehaviorError: class ModelBehaviorError extends Error {
    constructor(message: string) {
      super(message);
      this.name = 'ModelBehaviorError';
    }
  },
  OpenAIProvider: jest.fn(),
  Runner: jest.fn(),
  setTracingExportApiKey: jest.fn(),
  SystemError: class SystemError extends Error {
    constructor(message: string) {
      super(message);
      this.name = 'SystemError';
    }
  },
  ToolCallError: class ToolCallError extends Error {
    error: Error;
    constructor(message: string, error: Error) {
      super(message);
      this.name = 'ToolCallError';
      this.error = error;
    }
  },
  ToolTimeoutError: class ToolTimeoutError extends Error {
    toolName: string;
    timeoutMs: number;
    constructor({ toolName, timeoutMs }: { toolName: string; timeoutMs: number }) {
      super(`Tool ${toolName} timed out after ${timeoutMs}ms`);
      this.name = 'ToolTimeoutError';
      this.toolName = toolName;
      this.timeoutMs = timeoutMs;
    }
  },
  UserError: class UserError extends Error {
    constructor(message: string) {
      super(message);
      this.name = 'UserError';
    }
  },
  tool: jest.fn((config: Record<string, unknown>) => config),
}));

jest.mock('child_process', () => ({
  exec: jest.fn(),
}));

jest.mock('./load-ai-context-config', () => ({
  loadAiContextConfig: jest.fn(),
}));

jest.mock('glob', () => ({
  glob: jest.fn(async (pattern: string, options: { cwd: string }) => {
    const actualFs = jest.requireActual<typeof import('fs')>('fs');
    const actualPath = jest.requireActual<typeof import('path')>('path');
    const results: string[] = [];
    const walkDir = (dir: string, rel: string): void => {
      try {
        const entries = actualFs.readdirSync(dir, { withFileTypes: true });
        for (const entry of entries) {
          const entryRel = rel ? `${rel}/${entry.name}` : entry.name;
          if (entry.isDirectory()) {
            walkDir(actualPath.join(dir, entry.name), entryRel);
          } else if (entry.isFile()) {
            results.push(entryRel);
          }
        }
      } catch {
        // ignore
      }
    };
    walkDir(options.cwd, '');
    return results;
  }),
}));

jest.mock('os', () => ({
  ...jest.requireActual('os'),
  homedir: jest.fn(),
}));

const mockLoadAiContextConfig = loadAiContextConfig as jest.MockedFunction<typeof loadAiContextConfig>;
const {
  Agent: mockAgent,
  OpenAIProvider: mockOpenAIProvider,
  Runner: mockRunner,
  tool: mockTool,
} = jest.requireMock('@openai/agents');
const { OpenAIResponsesCompactionSession: mockCompactionSession } = jest.requireMock('@openai/agents-openai');
const mockOpenAIClient = jest.requireMock('openai');
const { exec: mockExec } = jest.requireMock('child_process');
const mockHomedir = os.homedir as jest.MockedFunction<typeof os.homedir>;

const makeConfigService = (overrides: Record<string, unknown> = {}): ConfigService => {
  const values: Record<string, unknown> = {
    'ai.openaiApiKey': 'test-openai-key',
    'stages.implement.model': 'gpt-5.4-mini',
    ...overrides,
  };

  return {
    get: jest.fn((key: string, fallback?: unknown) => (key in values ? values[key] : fallback)),
  } as unknown as ConfigService;
};

const createAdapter = async (overrides: Record<string, unknown> = {}): Promise<OpenAIAgentAdapter> => {
  const module = await Test.createTestingModule({
    providers: [OpenAIAgentAdapter, { provide: ConfigService, useValue: makeConfigService(overrides) }],
  }).compile();
  return module.get(OpenAIAgentAdapter);
};

const makeStreamedRun = (
  events: Array<Record<string, unknown>>,
  finalOutput: string,
  error?: unknown,
  currentTurn = 2
) => ({
  error,
  finalOutput,
  currentTurn,
  async* [Symbol.asyncIterator]() {
    for (const event of events) {
      yield event;
    }
  },
});

const makeRawModelEvent = (data: Record<string, unknown>, source?: string) => ({
  type: 'raw_model_stream_event' as const,
  data,
  source,
});

const makeAgentUpdatedEvent = (agentName: string) => ({
  type: 'agent_updated_stream_event' as const,
  agent: { name: agentName },
});

const makeRunItemEvent = (name: string, item: Record<string, unknown>) => ({
  type: 'run_item_stream_event' as const,
  name,
  item,
});

const makeParams = (repoDir: string, verificationScripts: VerificationScript[] = []) => ({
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
  repoFiles: [],
  repoName: 'primary',
  trackedFilePaths: [],
});

const getTool = (agent: Record<string, unknown>, name: string) => {
  const tools = agent.tools as Array<{
    name: string;
    execute: (input: Record<string, unknown>, runContext: { context: Record<string, unknown> }) => Promise<string>;
  }>;

  const tool = tools.find(entry => entry.name === name);
  if (!tool) {
    throw new Error(`Tool not found: ${name}`);
  }

  return tool;
};

describe('OpenAIAgentAdapter', () => {
  beforeEach(() => {
    mockHomedir.mockReturnValue(path.join(os.tmpdir(), 'wf-home-default'));
    mockLoadAiContextConfig.mockResolvedValue('');
    mockAgent.mockImplementation((config: Record<string, unknown>) => config);
    mockOpenAIProvider.mockImplementation((config: Record<string, unknown>) => config);
    mockTool.mockImplementation((config: Record<string, unknown>) => config);
    mockCompactionSession.mockImplementation((config: Record<string, unknown>) => config);
    mockOpenAIClient.mockImplementation((config: Record<string, unknown>) => config);
    mockExec.mockImplementation(
      (
        command: string,
        optionsOrCallback: unknown,
        callbackMaybe?: (error: Error | null, result?: { stdout: string; stderr: string }) => void
      ) => {
        const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : callbackMaybe;
        callback?.(null, { stdout: 'ok', stderr: '' });
        return {} as never;
      }
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
    mockLoadAiContextConfig.mockReset();
    mockHomedir.mockReset();
    mockAgent.mockReset();
    mockOpenAIProvider.mockReset();
    mockRunner.mockReset();
    mockTool.mockReset();
    mockCompactionSession.mockReset();
    mockOpenAIClient.mockReset();
    mockExec.mockReset();
  });

  describe('formatProgressMessage', () => {
    const makeToolCalledEvent = (name: string, args?: string) => ({
      type: 'run_item_stream_event',
      name: 'tool_called',
      item: { type: 'tool_call_item', rawItem: { type: 'function_call', callId: 'c1', name, arguments: args } },
    });

    it('formats completed tool events', () => {
      expect(
        formatProgressMessage({
          type: 'run_item_stream_event',
          name: 'tool_output',
          item: {
            type: 'tool_call_output_item',
            rawItem: { type: 'function_call_result', callId: 'c1', name: 'read_file' },
            output: 'contents',
          },
        })
      ).toEqual({ message: '  [openai-agent] Tool completed: read_file' });
    });

    it.each([
      ['read_file', '{"path":"src/a.ts"}', 'Running: read_file(src/a.ts)'],
      ['Task', '{"description":"Trace callers","prompt":"brief"}', 'Running: Task(Trace callers)'],
      ['run_readonly_command', '{"command":"git status"}', 'Running: run_readonly_command(git status)'],
      ['read_file', '{"offset":3}', 'Running: read_file({"offset":3})'],
      ['read_file', '42', 'Running: read_file(42)'],
      ['read_file', '"src/a.ts"', 'Running: read_file("src/a.ts")'],
      ['read_file', 'not json', 'Running: read_file()'],
      ['read_file', '', 'Running: read_file()'],
      ['read_file', undefined, 'Running: read_file()'],
      ['read_file', `{"path":"${'a'.repeat(100)}"}`, `Running: read_file(${'a'.repeat(80)})`],
    ])('formats requested tool %s with arguments %p', (name, args, expected) => {
      expect(formatProgressMessage(makeToolCalledEvent(name, args))).toEqual({
        message: `  [openai-agent] ${expected}`,
      });
    });

    it('formats reasoning events without heuristic suffixes', () => {
      expect(
        formatProgressMessage({
          type: 'run_item_stream_event',
          name: 'reasoning_item_created',
          item: {
            type: 'reasoning_item',
            rawItem: { type: 'reasoning', content: [{ text: 'Investigating verification output' }] },
          },
        })
      ).toEqual({
        message: '  [openai-agent] Reasoning: Investigating verification output',
      });
    });

    it('formats response_done with token usage', () => {
      const event = makeRawModelEvent({
        type: 'response_done',
        response: {
          usage: {
            inputTokens: 1000,
            outputTokens: 500,
            totalTokens: 1500,
          },
        },
      });
      expect(formatProgressMessage(event)).toEqual({
        message: '  [openai-agent] Response: 1000 in / 500 out tokens',
      });
    });

    it('formats response_done with compaction as a warning', () => {
      const event = makeRawModelEvent({
        type: 'response_done',
        response: {
          usage: {
            inputTokens: 2000,
            outputTokens: 100,
            totalTokens: 2100,
            requestUsageEntries: [{ endpoint: 'responses.compact' }],
          },
        },
      });
      const result = formatProgressMessage(event);
      expect(result).toEqual({
        message: '  [openai-agent] Context compacted',
        isWarning: true,
      });
    });

    it('formats agent_updated_stream_event', () => {
      expect(formatProgressMessage(makeAgentUpdatedEvent('test-agent'))).toEqual({
        message: '  [openai-agent] Agent updated: test-agent',
      });
    });

    it('formats message_output_created event', () => {
      expect(formatProgressMessage(makeRunItemEvent('message_output_created', {}))).toEqual({
        message: '  [openai-agent] Message output started',
      });
    });

    it('formats handoff events', () => {
      expect(formatProgressMessage(makeRunItemEvent('handoff_requested', {}))).toEqual({
        message: '  [openai-agent] Handoff requested',
      });
      expect(formatProgressMessage(makeRunItemEvent('handoff_occurred', {}))).toEqual({
        message: '  [openai-agent] Handoff occurred',
      });
    });

    it('formats tool search events', () => {
      expect(formatProgressMessage(makeRunItemEvent('tool_search_called', {}))).toEqual({
        message: '  [openai-agent] Tool search called',
      });
      expect(formatProgressMessage(makeRunItemEvent('tool_search_output_created', {}))).toEqual({
        message: '  [openai-agent] Tool search completed',
      });
    });

    it('formats tool_approval_requested event', () => {
      expect(
        formatProgressMessage(
          makeRunItemEvent('tool_approval_requested', {
            name: 'dangerous_tool',
          })
        )
      ).toEqual({
        message: '  [openai-agent] Tool approval requested: dangerous_tool',
      });
    });

    it('returns null for output_text_delta', () => {
      expect(formatProgressMessage(makeRawModelEvent({ type: 'output_text_delta', delta: 'hello' }))).toBeNull();
    });
  });

  describe('createResponseIdReporter', () => {
    it('reports each new response id once and ignores unrelated events', () => {
      const onProviderSessionId = jest.fn();
      const report = createResponseIdReporter(onProviderSessionId);

      report(makeRawModelEvent({ type: 'response_started' }));
      report(makeRawModelEvent({ type: 'response_done', response: { id: 'resp_1' } }));
      report(makeRawModelEvent({ type: 'response_done', response: { id: 'resp_1' } }));
      report(makeRawModelEvent({ type: 'response_done', response: { id: 'resp_2' } }));

      expect(onProviderSessionId.mock.calls).toEqual([['resp_1'], ['resp_2']]);
    });

    it('does nothing without a callback', () => {
      expect(() => createResponseIdReporter()(makeRawModelEvent({ type: 'response_done', response: { id: 'r' } })))
        .not.toThrow();
    });
  });

  describe('extractUsageFromEvent', () => {
    it('extracts usage from response_done', () => {
      const event = makeRawModelEvent({
        type: 'response_done',
        response: {
          usage: {
            inputTokens: 500,
            outputTokens: 200,
            totalTokens: 700,
          },
        },
      });
      expect(extractUsageFromEvent(event)).toEqual({
        inputTokens: 500,
        outputTokens: 200,
        totalTokens: 700,
        cachedInputTokens: 0,
        compacted: false,
      });
    });

    it('detects compaction from requestUsageEntries', () => {
      const event = makeRawModelEvent({
        type: 'response_done',
        response: {
          usage: {
            inputTokens: 1000,
            outputTokens: 50,
            totalTokens: 1050,
            requestUsageEntries: [{ endpoint: 'responses.compact' }],
          },
        },
      });
      expect(extractUsageFromEvent(event)).toEqual({
        inputTokens: 1000,
        outputTokens: 50,
        totalTokens: 1050,
        cachedInputTokens: 0,
        compacted: true,
      });
    });

    it('extracts cachedInputTokens from inputTokensDetails', () => {
      const event = makeRawModelEvent({
        type: 'response_done',
        response: {
          usage: {
            inputTokens: 31376,
            outputTokens: 1063,
            totalTokens: 32439,
            inputTokensDetails: { cachedTokens: 12000 },
          },
        },
      });
      expect(extractUsageFromEvent(event)).toEqual({
        inputTokens: 31376,
        outputTokens: 1063,
        totalTokens: 32439,
        cachedInputTokens: 12000,
        compacted: false,
      });
    });

    it('returns null for non-usage events', () => {
      expect(extractUsageFromEvent({ type: 'run_item_stream_event' })).toBeNull();
      expect(extractUsageFromEvent(makeRawModelEvent({ type: 'output_text_delta' }))).toBeNull();
    });
  });

  describe('classifyAgentError', () => {
    const { MaxTurnsExceededError, ToolTimeoutError, ToolCallError, ModelBehaviorError, UserError, SystemError }
      = jest.requireMock('@openai/agents');

    it('classifies MaxTurnsExceededError', () => {
      const error = new MaxTurnsExceededError('exceeded 20 turns');
      const result = classifyAgentError(error);
      expect(result.label).toBe('Max turns exceeded');
      expect(result.recoverable).toBe(false);
    });

    it('classifies ToolTimeoutError as recoverable', () => {
      const error = new ToolTimeoutError({
        toolName: 'read_file',
        timeoutMs: 30000,
      });
      const result = classifyAgentError(error);
      expect(result.label).toBe('Tool timeout');
      expect(result.recoverable).toBe(true);
    });

    it('classifies rate limit (429)', () => {
      const error = Object.assign(new Error('rate limited'), { status: 429 });
      const result = classifyAgentError(error);
      expect(result.label).toBe('Rate limited');
      expect(result.recoverable).toBe(true);
    });

    it('classifies auth error (401)', () => {
      const error = Object.assign(new Error('unauthorized'), { status: 401 });
      const result = classifyAgentError(error);
      expect(result.label).toBe('Authentication error');
      expect(result.recoverable).toBe(false);
    });

    it('falls back to unknown for unrecognized errors', () => {
      const error = new Error('something unexpected');
      const result = classifyAgentError(error);
      expect(result.label).toBe('Unknown error');
      expect(result.detail).toBe('something unexpected');
    });
  });

  describe('parseRetryDelayMs', () => {
    it('extracts seconds from "Please try again in 1.229s"', () => {
      const err = new Error('Rate limit reached. Please try again in 1.229s.');
      expect(parseRetryDelayMs(err)).toBe(1229);
    });

    it('extracts milliseconds from "try again in 830ms"', () => {
      const err = new Error('Rate limit reached. Please try again in 830ms.');
      expect(parseRetryDelayMs(err)).toBe(830);
    });

    it('returns default for non-Error values', () => {
      expect(parseRetryDelayMs('string')).toBe(30_000);
    });

    it('returns default when no delay pattern is found', () => {
      expect(parseRetryDelayMs(new Error('Rate limited'))).toBe(30_000);
    });
  });

  describe('detectMechanicalTask', () => {
    it('detects mechanical task from step language patterns', () => {
      const result = detectMechanicalTask({
        action: 'fix',
        summary: 'Migrate all loggers',
        steps: [{ description: 'Migrate all Logger instances to PinoLogger' }],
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

    it('detects mechanical task from low complexity with many files', () => {
      const result = detectMechanicalTask({
        action: 'fix',
        summary: 'Rename function',
        steps: [{ description: 'Rename foo to bar in each file' }],
        estimatedComplexity: 'low',
        affectedFiles: Array.from({ length: 25 }, (_, i) => `src/f${i}.ts`),
      });
      expect(result.isMechanical).toBe(true);
    });

    it('returns creative for small focused plans', () => {
      const result = detectMechanicalTask({
        action: 'feature',
        summary: 'Add auth module',
        steps: [{ description: 'Design auth schema' }, { description: 'Implement middleware' }, { description: 'Add tests' }],
        estimatedComplexity: 'high',
        affectedFiles: ['src/auth.ts', 'src/auth.spec.ts'],
      });
      expect(result.isMechanical).toBe(false);
      expect(result.reason).toBe('high complexity task');
    });

    it('detects mechanical from low estimated complexity alone', () => {
      const result = detectMechanicalTask({
        action: 'fix',
        summary: 'Update config',
        steps: [{ description: 'Update value' }, { description: 'Update another value' }, { description: 'Update third value' }],
        estimatedComplexity: 'low',
        affectedFiles: Array.from({ length: 5 }, (_, i) => `src/f${i}.ts`),
      });
      expect(result.isMechanical).toBe(true);
      expect(result.reason).toContain('low complexity');
    });

    it('returns creative for high complexity even with mechanical keywords', () => {
      const result = detectMechanicalTask({
        action: 'feature',
        summary: 'Migrate all services',
        steps: [{ description: 'Migrate all services to new architecture' }],
        estimatedComplexity: 'high',
        affectedFiles: ['src/service1.ts', 'src/service2.ts'],
      });
      expect(result.isMechanical).toBe(false);
      expect(result.reason).toBe('high complexity task');
    });

    it('detects mechanical from semantic signals in medium complexity plan', () => {
      const result = detectMechanicalTask({
        action: 'fix',
        summary: 'Standardize code',
        steps: [{ description: 'Standardize naming convention' }, { description: 'Apply same approach in every module' }],
        estimatedComplexity: 'medium',
        affectedFiles: ['src/a.ts', 'src/b.ts', 'src/c.ts'],
      });
      expect(result.isMechanical).toBe(true);
      expect(result.reason).toContain('semantic');
    });

    it('returns creative when semantic signals tie', () => {
      const result = detectMechanicalTask({
        action: 'feature',
        summary: 'Normalize and refactor',
        steps: [{ description: 'Normalize the config format' }, { description: 'Refactor the parser module' }],
        estimatedComplexity: 'medium',
        affectedFiles: ['src/config.ts', 'src/parser.ts'],
      });
      expect(result.isMechanical).toBe(false);
      expect(result.reason).toBe('creative task');
    });

    it('does not false-positive on incidental "repeat" without directional context', () => {
      const result = detectMechanicalTask({
        action: 'fix',
        summary: 'Prevent repeat failures',
        steps: [{ description: 'Do not repeat this mistake in production' }],
        estimatedComplexity: 'medium',
        affectedFiles: ['src/handler.ts'],
      });
      expect(result.isMechanical).toBe(false);
      expect(result.reason).toBe('creative task');
    });
  });

  describe('model routing in generateAndVerify', () => {
    it('renders object plan risks with severity prefixes in the prompt', async () => {
      const repoDir = createManagedTempDir('openai-plan-risks');
      fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });

      const mockRun = jest.fn(async () => makeStreamedRun([], 'Done.'));
      mockRunner.mockImplementation(() => ({ run: mockRun, config: {} }));
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const params = makeParams(repoDir);
      const adapter = await createAdapter();
      await adapter.generateAndVerify({
        ...params,
        planArtifact: {
          ...params.planArtifact,
          plan: { ...params.planArtifact.plan, risks: [{ description: 'Shared module change', severity: 'high' }] },
        },
      });

      const runInputs = (mockRun.mock.calls as unknown as unknown[][]).map(call => JSON.stringify(call[1]));
      expect(runInputs.some(input => input.includes('[high, 1] Shared module change'))).toBe(true);
    });

    it('uses mechanical model when --model-routing=mechanical', async () => {
      const repoDir = createManagedTempDir('openai-routing-mech');
      fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'src', 'foo.ts'), 'original\n');

      const mockRunResult = makeStreamedRun([], 'Done.');
      mockRunner.mockImplementation(() => ({
        run: jest.fn(async () => mockRunResult),
        config: {},
      }));

      const adapter = await createAdapter({
        'stages.implement.model': undefined,
        'stages.implement.models': { mechanical: 'gpt-5.1-codex-mini' },
      });
      const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

      const params = {
        ...makeParams(repoDir),
        options: {
          ...makeParams(repoDir).options,
          modelRouting: 'mechanical' as const,
        },
      };
      await adapter.generateAndVerify(params);

      const agentConfig = mockAgent.mock.calls[0]?.[0] as { model: string };
      expect(agentConfig.model).toBe('gpt-5.1-codex-mini');

      const logCalls = consoleSpy.mock.calls.map(call => String(call[0]));
      expect(
        logCalls.some(
          message =>
            message.includes('Model routing:') && message.includes('mechanical') && message.includes('user override')
        )
      ).toBe(true);
    });

    it('uses default model when --model-routing=default', async () => {
      const repoDir = createManagedTempDir('openai-routing-default');
      fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'src', 'foo.ts'), 'original\n');

      const mockRunResult = makeStreamedRun([], 'Done.');
      mockRunner.mockImplementation(() => ({
        run: jest.fn(async () => mockRunResult),
        config: {},
      }));

      const adapter = await createAdapter();
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const params = {
        ...makeParams(repoDir),
        options: {
          ...makeParams(repoDir).options,
          modelRouting: 'default' as const,
        },
      };
      await adapter.generateAndVerify(params);

      const agentConfig = mockAgent.mock.calls[0]?.[0] as { model: string };
      expect(agentConfig.model).toBe('gpt-5.4-mini');
    });

    it('auto-detects mechanical task and selects cheaper model', async () => {
      const repoDir = createManagedTempDir('openai-routing-auto');
      fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'src', 'foo.ts'), 'original\n');

      const mockRunResult = makeStreamedRun([], 'Done.');
      mockRunner.mockImplementation(() => ({
        run: jest.fn(async () => mockRunResult),
        config: {},
      }));

      const adapter = await createAdapter({
        'stages.implement.model': undefined,
        'stages.implement.models': { mechanical: 'gpt-5.1-codex-mini' },
      });
      const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

      const params = {
        ...makeParams(repoDir),
        planArtifact: {
          action: 'fix' as const,
          path: '/tmp/plan.json',
          plan: {
            action: 'fix' as const,
            summary: 'Migrate all loggers',
            steps: [{ description: 'Migrate all Logger instances to PinoLogger' }],
            estimatedComplexity: 'low' as const,
          },
        },
        options: {
          ...makeParams(repoDir).options,
          modelRouting: 'auto' as const,
        },
      };
      await adapter.generateAndVerify(params);

      const agentConfig = mockAgent.mock.calls[0]?.[0] as { model: string };
      expect(agentConfig.model).toBe('gpt-5.1-codex-mini');

      const logCalls = consoleSpy.mock.calls.map(call => String(call[0]));
      expect(
        logCalls.some(
          message => message.includes('Model routing:') && message.includes('auto') && message.includes('mechanical')
        )
      ).toBe(true);
    });

    it('reads mechanical model from stages.implement.models.mechanical config', async () => {
      const repoDir = createManagedTempDir('openai-routing-config');
      fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'src', 'foo.ts'), 'original\n');

      const mockRunResult = makeStreamedRun([], 'Done.');
      mockRunner.mockImplementation(() => ({
        run: jest.fn(async () => mockRunResult),
        config: {},
      }));

      const adapter = await createAdapter({
        'stages.implement.model': undefined,
        'stages.implement.models': { mechanical: 'gpt-4.1-nano' },
      });
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const params = {
        ...makeParams(repoDir),
        options: {
          ...makeParams(repoDir).options,
          modelRouting: 'mechanical' as const,
        },
      };
      await adapter.generateAndVerify(params);

      const agentConfig = mockAgent.mock.calls[0]?.[0] as { model: string };
      expect(agentConfig.model).toBe('gpt-4.1-nano');
    });

    it('throws when both model and models are configured', async () => {
      const repoDir = createManagedTempDir('openai-routing-warn');
      fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'src', 'foo.ts'), 'original\n');

      const adapter = await createAdapter({
        'stages.implement.model': 'gpt-5.4-mini',
        'stages.implement.models': { mechanical: 'gpt-4.1-nano' },
      });

      await expect(adapter.generateAndVerify(makeParams(repoDir))).rejects.toThrow(
        'stages.implement.model and stages.implement.models are mutually exclusive.'
      );
    });
  });

  describe('generateAndVerify', () => {
    it('allows only whitelisted verification commands and prints a file summary', async () => {
      const repoDir = createManagedTempDir('openai-agent');
      fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'src', 'foo.ts'), 'original\n');

      const mockRunResult = makeStreamedRun(
        [
          {
            type: 'run_item_stream_event',
            name: 'tool_called',
            item: { type: 'tool_call_item', rawItem: { type: 'function_call', callId: 'c1', name: 'write_file' } },
          },
          {
            type: 'run_item_stream_event',
            name: 'tool_output',
            item: {
              type: 'tool_call_output_item',
              rawItem: { type: 'function_call_result', callId: 'c1', name: 'write_file' },
              output: 'ok',
            },
          },
        ],
        'Implemented the change and verified it.'
      );

      mockRunner.mockImplementation((config: Record<string, unknown>) => ({
        run: jest.fn(async (agent: Record<string, unknown>) => {
          const writeTool = getTool(agent, 'write_file');
          const verifyTool = getTool(agent, 'verify_command');
          const workspaceContext = {
            repoDir,
            readRoots: [{ name: path.basename(repoDir), root: repoDir }],
          };

          const writeResult = await writeTool.execute(
            { path: 'src/foo.ts', content: 'updated\n' },
            { context: workspaceContext }
          );
          const writeParsed = JSON.parse(writeResult) as {
            path: string;
            status: string;
          };
          expect(writeParsed.status).toBe('updated');

          const verificationResult = await verifyTool.execute(
            { command: 'npm test' },
            {
              context: {
                repoDir,
                allowedVerificationCommands: new Set(['npm test']),
              },
            }
          );
          const verificationParsed = JSON.parse(verificationResult) as {
            exitCode: number;
            progress: { verdict: string };
          };
          expect(verificationParsed.exitCode).toBe(0);
          expect(verificationParsed.progress.verdict).toBe('complete');

          return mockRunResult;
        }),
        config,
      }));

      const adapter = await createAdapter();
      const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

      await adapter.generateAndVerify(
        makeParams(repoDir, [
          {
            id: 'verify',
            name: 'test',
            command: 'npm test',
            policy: 'enforced',
            aliases: [],
          },
        ])
      );

      expect(mockLoadAiContextConfig).toHaveBeenCalledWith(
        path.join(os.homedir(), '.openai', 'AGENTS.md'),
        'AGENTS.md',
        'openai',
        true
      );
      expect(mockAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'wf issue:implement openai backend',
          model: 'gpt-5.4-mini',
          tools: expect.arrayContaining([
            expect.objectContaining({ name: 'read_file' }),
            expect.objectContaining({ name: 'write_file' }),
            expect.objectContaining({ name: 'edit_file' }),
            expect.objectContaining({ name: 'delete_file' }),
            expect.objectContaining({ name: 'search_files' }),
            expect.objectContaining({ name: 'find_files' }),
            expect.objectContaining({ name: 'verify_command' }),
          ]),
        })
      );
      expect(mockOpenAIProvider).toHaveBeenCalledWith({
        openAIClient: expect.objectContaining({
          apiKey: 'test-openai-key',
        }),
      });
      expect(mockRunner).toHaveBeenCalledWith(
        expect.objectContaining({
          modelProvider: expect.objectContaining({
            openAIClient: expect.objectContaining({
              apiKey: 'test-openai-key',
            }),
          }),
        })
      );
      const mockRunnerInstance = mockRunner.mock.results[0]?.value as Record<string, unknown> & { run?: jest.Mock };
      expect(mockRunnerInstance.run).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.objectContaining({
          stream: true,
          maxTurns: null,
          session: expect.anything(),
        })
      );
      expect(mockExec).toHaveBeenCalledTimes(1);
      expect(mockExec.mock.calls[0][0]).toBe('npm test');

      const logCalls = consoleSpy.mock.calls.map(call => String(call[0]));
      expect(logCalls.some(message => message.includes('[openai-agent] File updated: src/foo.ts'))).toBe(true);
      expect(logCalls.some(message => message.includes('[openai-agent] Verification running: npm test'))).toBe(true);
      expect(logCalls.some(message => message.includes('[openai-agent] Verification passed: npm test'))).toBe(true);
      expect(logCalls.every(message => !message.includes('progress:'))).toBe(true);
      expect(logCalls.some(message => message.includes('OpenAI agent implementation complete'))).toBe(true);
      expect(logCalls.some(message => message.includes('Updated files:'))).toBe(true);
      expect(logCalls.some(message => message.includes('updated: src/foo.ts'))).toBe(true);
    });

    describe('prints diff lines under the file line', () => {
      const runToolCalls = async (
        repoDir: string,
        calls: Array<{ tool: string; input: Record<string, unknown>; status: string }>
      ): Promise<string[]> => {
        const mockRunResult = makeStreamedRun([], 'Done.');
        mockRunner.mockImplementation((config: Record<string, unknown>) => ({
          run: jest.fn(async (agent: Record<string, unknown>) => {
            for (const call of calls) {
              const result = await getTool(agent, call.tool).execute(call.input, {
                context: { repoDir, readRoots: [{ name: path.basename(repoDir), root: repoDir }] },
              });
              expect(JSON.parse(result)).toEqual({ path: call.input['path'], status: call.status });
            }
            return mockRunResult;
          }),
          config,
        }));
        const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        await (await createAdapter()).generateAndVerify(makeParams(repoDir, []));
        expect(consoleSpy).toHaveBeenCalled();
        return consoleSpy.mock.calls.map(call => String(call[0]));
      };

      afterEach(() => {
        jest.restoreAllMocks();
      });

      it('shows removed and added lines for edit_file', async () => {
        const repoDir = createManagedTempDir('openai-agent-diff-edit');
        fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(repoDir, 'src', 'foo.ts'), 'first\nsecond\nconst a = 1;\n');

        const logCalls = await runToolCalls(repoDir, [
          {
            tool: 'edit_file',
            input: { path: 'src/foo.ts', old_string: 'a = 1', new_string: 'a = 2' },
            status: 'updated',
          },
        ]);

        const index = logCalls.findIndex(message => message.includes('File updated: src/foo.ts'));
        expect(index).toBeGreaterThanOrEqual(0);
        const removedIndex = logCalls.findIndex((message, at) => at > index && message.includes('3 - a = 1'));
        expect(removedIndex).toBeGreaterThan(index);
        expect(logCalls[removedIndex + 1]).toContain('3 + a = 2');
      });

      it('shows old lines as removed and new lines as added for write_file over an existing file', async () => {
        const repoDir = createManagedTempDir('openai-agent-diff-write');
        fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(repoDir, 'src', 'foo.ts'), 'old\n');

        const logCalls = await runToolCalls(repoDir, [
          { tool: 'write_file', input: { path: 'src/foo.ts', content: 'new\n' }, status: 'updated' },
        ]);

        const index = logCalls.findIndex(message => message.includes('File updated: src/foo.ts'));
        expect(index).toBeGreaterThanOrEqual(0);
        expect(logCalls[index + 1]).toContain('1 - old');
        expect(logCalls[index + 2]).toContain('1 + new');
      });

      it('shows every old line as removed for delete_file', async () => {
        const repoDir = createManagedTempDir('openai-agent-diff-delete');
        fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(repoDir, 'src', 'foo.ts'), 'one\ntwo\n');

        const logCalls = await runToolCalls(repoDir, [
          { tool: 'delete_file', input: { path: 'src/foo.ts' }, status: 'deleted' },
        ]);

        const index = logCalls.findIndex(message => message.includes('File deleted: src/foo.ts'));
        expect(index).toBeGreaterThanOrEqual(0);
        expect(logCalls[index + 1]).toContain('1 - one');
        expect(logCalls[index + 2]).toContain('2 - two');
      });

      describe('move_file', () => {
        const runMove = async (repoDir: string, input: Record<string, unknown>): Promise<string[]> => {
          const outputs: string[] = [];
          mockRunner.mockImplementation(() => ({
            run: jest.fn(async (agent: Record<string, unknown>) => {
              outputs.push(await getTool(agent, 'move_file').execute(input, {
                context: { repoDir, readRoots: [{ name: path.basename(repoDir), root: repoDir }] },
              }));
              return makeStreamedRun([], 'Done.');
            }),
          }));
          jest.spyOn(console, 'log').mockImplementation(() => {});
          await (await createAdapter()).generateAndVerify(makeParams(repoDir, []));
          return outputs;
        };

        afterEach(() => {
          jest.restoreAllMocks();
        });

        it('moves a file and creates missing destination folders', async () => {
          const repoDir = createManagedTempDir('openai-agent-move');
          fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
          fs.writeFileSync(path.join(repoDir, 'src', 'a.ts'), 'content');

          const [output] = await runMove(repoDir, { from: 'src/a.ts', to: 'src/domain/a.ts' });

          expect(JSON.parse(output)).toEqual({ from: 'src/a.ts', to: 'src/domain/a.ts', status: 'moved' });
          expect(fs.existsSync(path.join(repoDir, 'src', 'a.ts'))).toBe(false);
          expect(fs.readFileSync(path.join(repoDir, 'src', 'domain', 'a.ts'), 'utf-8')).toBe('content');
        });

        it('reports a missing source and changes nothing', async () => {
          const repoDir = createManagedTempDir('openai-agent-move-missing');

          const [output] = await runMove(repoDir, { from: 'nope.ts', to: 'b.ts' });

          expect(JSON.parse(output)).toEqual({ path: 'nope.ts', status: 'missing', message: 'File does not exist.' });
          expect(fs.existsSync(path.join(repoDir, 'b.ts'))).toBe(false);
        });

        it('refuses to overwrite an existing destination', async () => {
          const repoDir = createManagedTempDir('openai-agent-move-exists');
          fs.writeFileSync(path.join(repoDir, 'a.ts'), 'new');
          fs.writeFileSync(path.join(repoDir, 'b.ts'), 'old');

          const [output] = await runMove(repoDir, { from: 'a.ts', to: 'b.ts' });

          expect(JSON.parse(output)).toMatchObject({ from: 'a.ts', to: 'b.ts', status: 'exists' });
          expect(fs.readFileSync(path.join(repoDir, 'b.ts'), 'utf-8')).toBe('old');
          expect(fs.existsSync(path.join(repoDir, 'a.ts'))).toBe(true);
        });

        it('refuses a destination reached through a symlink out of the repository', async () => {
          const repoDir = createManagedTempDir('openai-agent-move-symlink');
          const outsideDir = createManagedTempDir('openai-agent-move-symlink-target');
          fs.writeFileSync(path.join(repoDir, 'a.ts'), 'x');
          fs.symlinkSync(outsideDir, path.join(repoDir, 'link'));

          await expect(runMove(repoDir, { from: 'a.ts', to: 'link/a.ts' })).rejects.toThrow('outside the primary repository');

          expect(fs.existsSync(path.join(repoDir, 'a.ts'))).toBe(true);
          expect(fs.existsSync(path.join(outsideDir, 'a.ts'))).toBe(false);
        });

        it('refuses a source reached through a symlink out of the repository', async () => {
          const repoDir = createManagedTempDir('openai-agent-move-symlink-src');
          const outsideDir = createManagedTempDir('openai-agent-move-symlink-src-target');
          fs.writeFileSync(path.join(outsideDir, 'secret.ts'), 'x');
          fs.symlinkSync(outsideDir, path.join(repoDir, 'link'));

          await expect(runMove(repoDir, { from: 'link/secret.ts', to: 'stolen.ts' })).rejects.toThrow('outside the primary repository');

          expect(fs.existsSync(path.join(outsideDir, 'secret.ts'))).toBe(true);
          expect(fs.existsSync(path.join(repoDir, 'stolen.ts'))).toBe(false);
        });

        it('refuses a destination outside the repository', async () => {
          const repoDir = createManagedTempDir('openai-agent-move-escape');
          fs.writeFileSync(path.join(repoDir, 'a.ts'), 'x');

          await expect(runMove(repoDir, { from: 'a.ts', to: '../escaped.ts' })).rejects.toThrow('outside the primary repository');

          expect(fs.existsSync(path.join(repoDir, 'a.ts'))).toBe(true);
          expect(fs.existsSync(path.join(path.dirname(repoDir), 'escaped.ts'))).toBe(false);
        });
      });

      it('shows only added lines and reads no old content for write_file on a new file', async () => {
        const repoDir = createManagedTempDir('openai-agent-diff-create');
        fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
        const readFileSpy = jest.spyOn(fs.promises, 'readFile');

        const logCalls = await runToolCalls(repoDir, [
          { tool: 'write_file', input: { path: 'src/new.ts', content: 'a\nb\n' }, status: 'created' },
        ]);

        const index = logCalls.findIndex(message => message.includes('File created: src/new.ts'));
        expect(index).toBeGreaterThanOrEqual(0);
        expect(logCalls[index + 1]).toContain('1 + a');
        expect(logCalls[index + 2]).toContain('2 + b');
        expect(readFileSpy).not.toHaveBeenCalledWith(path.join(repoDir, 'src', 'new.ts'), 'utf-8');
      });

      it.each([
        ['delete_file', { path: 'src/foo.ts' }, 'deleted', 'File deleted: src/foo.ts', []],
        ['write_file', { path: 'src/foo.ts', content: 'new\n' }, 'updated', 'File updated: src/foo.ts', ['1 + new']],
      ])(
        'still runs %s and logs the file line when its old content cannot be read',
        async (tool, input, status, fileLine, expectedDiffLines) => {
          const repoDir = createManagedTempDir(`openai-agent-diff-unreadable-${tool}`);
          fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
          fs.writeFileSync(path.join(repoDir, 'src', 'foo.ts'), 'secret\n');
          const readFileSpy = jest.spyOn(fs.promises, 'readFile').mockRejectedValue(new Error('EACCES'));

          const logCalls = await runToolCalls(repoDir, [{ tool, input, status }]);

          expect(readFileSpy).toHaveBeenCalledWith(path.join(repoDir, 'src', 'foo.ts'), 'utf-8');
          const index = logCalls.findIndex(message => message.includes(fileLine));
          expect(index).toBeGreaterThanOrEqual(0);
          const diffLines = logCalls
            .slice(index + 1)
            .filter(message => /^\d+ [+-] /.test(message));
          expect(diffLines).toEqual(expectedDiffLines);
          expect(logCalls.some(message => message.includes('secret'))).toBe(false);
        }
      );
    });

    it('rejects a verification command that is not on the whitelist before execution', async () => {
      const repoDir = createManagedTempDir('openai-agent-denied');
      fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'src', 'foo.ts'), 'original\n');

      const mockRunResult = makeStreamedRun([], 'Done.');

      mockRunner.mockImplementation(() => ({
        run: jest.fn(async (agent: Record<string, unknown>) => {
          const verifyTool = getTool(agent, 'verify_command');
          const result = await verifyTool.execute(
            { command: 'yarn lint' },
            {
              context: {
                repoDir,
                allowedVerificationCommands: new Set(['npm test']),
              },
            }
          );

          expect(result).toContain('is not in the verification whitelist');
          return mockRunResult;
        }),
        config: {},
      }));

      const adapter = await createAdapter();
      const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

      await adapter.generateAndVerify(
        makeParams(repoDir, [
          {
            id: 'verify',
            name: 'test',
            command: 'npm test',
            policy: 'enforced',
            aliases: [],
          },
        ])
      );

      expect(mockExec).not.toHaveBeenCalled();
      const logCalls = consoleSpy.mock.calls.map(call => String(call[0]));
      expect(logCalls.some(message => message.includes('[openai-agent] Verification denied: yarn lint'))).toBe(true);
    });

    it('prints an explicit failed verification log when a command exits non-zero', async () => {
      const repoDir = createManagedTempDir('openai-agent-failed');
      fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'src', 'foo.ts'), 'original\n');

      mockExec.mockImplementation(
        (
          command: string,
          optionsOrCallback: unknown,
          callbackMaybe?: (error: Error | null, result?: { stdout: string; stderr: string }) => void
        ) => {
          const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : callbackMaybe;
          const error = Object.assign(new Error('tests failed'), {
            code: 1,
            stdout: 'stdout',
            stderr: 'stderr',
          });
          callback?.(error, { stdout: 'stdout', stderr: 'stderr' });
          return {} as never;
        }
      );

      mockRunner.mockImplementation(() => ({
        run: jest.fn(async (agent: Record<string, unknown>) => {
          const verifyTool = getTool(agent, 'verify_command');

          await verifyTool.execute(
            { command: 'npm test' },
            {
              context: {
                repoDir,
                allowedVerificationCommands: new Set(['npm test']),
              },
            }
          );

          return makeStreamedRun([], 'Done.');
        }),
        config: {},
      }));

      const adapter = await createAdapter();
      const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

      await adapter.generateAndVerify(
        makeParams(repoDir, [
          {
            id: 'verify',
            name: 'test',
            command: 'npm test',
            policy: 'enforced',
            aliases: [],
          },
        ])
      );

      const logCalls = consoleSpy.mock.calls.map(call => String(call[0]));
      expect(logCalls.some(message => message.includes('[openai-agent] Verification failed: npm test'))).toBe(true);
      expect(logCalls.every(message => !message.includes('progress:'))).toBe(true);
    });

    it('edit_file performs surgical replacement', async () => {
      const repoDir = createManagedTempDir('openai-edit');
      fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'src', 'foo.ts'), 'const x = 1;\nconst y = 2;\n');

      const mockRunResult = makeStreamedRun([], 'Done.');
      mockRunner.mockImplementation(() => ({
        run: jest.fn(async (agent: Record<string, unknown>) => {
          const editTool = getTool(agent, 'edit_file');
          const result = await editTool.execute(
            {
              path: 'src/foo.ts',
              old_string: 'const x = 1;',
              new_string: 'const x = 42;',
            },
            {
              context: {
                repoDir,
                readRoots: [{ name: path.basename(repoDir), root: repoDir }],
              },
            }
          );
          const parsed = JSON.parse(result) as { status: string };
          expect(parsed.status).toBe('updated');
          return mockRunResult;
        }),
        config: {},
      }));

      const adapter = await createAdapter();
      jest.spyOn(console, 'log').mockImplementation(() => {});
      await adapter.generateAndVerify(makeParams(repoDir));

      const content = fs.readFileSync(path.join(repoDir, 'src', 'foo.ts'), 'utf-8');
      expect(content).toBe('const x = 42;\nconst y = 2;\n');
    });

    it('edit_file rejects ambiguous matches (2+ occurrences)', async () => {
      const repoDir = createManagedTempDir('openai-edit-ambig');
      fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'src', 'foo.ts'), 'hello\nhello\n');

      const mockRunResult = makeStreamedRun([], 'Done.');
      mockRunner.mockImplementation(() => ({
        run: jest.fn(async (agent: Record<string, unknown>) => {
          const editTool = getTool(agent, 'edit_file');
          const result = await editTool.execute(
            {
              path: 'src/foo.ts',
              old_string: 'hello',
              new_string: 'world',
            },
            {
              context: {
                repoDir,
                readRoots: [{ name: path.basename(repoDir), root: repoDir }],
              },
            }
          );
          const parsed = JSON.parse(result) as { error: string };
          expect(parsed.error).toContain('ambiguous');
          return mockRunResult;
        }),
        config: {},
      }));

      const adapter = await createAdapter();
      jest.spyOn(console, 'log').mockImplementation(() => {});
      await adapter.generateAndVerify(makeParams(repoDir));
    });

    it('edit_file rejects missing old_string', async () => {
      const repoDir = createManagedTempDir('openai-edit-missing');
      fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'src', 'foo.ts'), 'original\n');

      const mockRunResult = makeStreamedRun([], 'Done.');
      mockRunner.mockImplementation(() => ({
        run: jest.fn(async (agent: Record<string, unknown>) => {
          const editTool = getTool(agent, 'edit_file');
          const result = await editTool.execute(
            {
              path: 'src/foo.ts',
              old_string: 'nonexistent string',
              new_string: 'replacement',
            },
            {
              context: {
                repoDir,
                readRoots: [{ name: path.basename(repoDir), root: repoDir }],
              },
            }
          );
          const parsed = JSON.parse(result) as { error: string };
          expect(parsed.error).toContain('not found');
          return mockRunResult;
        }),
        config: {},
      }));

      const adapter = await createAdapter();
      jest.spyOn(console, 'log').mockImplementation(() => {});
      await adapter.generateAndVerify(makeParams(repoDir));
    });

    it('search_files returns matches within workspace', async () => {
      const repoDir = createManagedTempDir('openai-search');
      fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'src', 'foo.ts'), 'const logger = new Logger();\n');

      mockExec.mockImplementation(
        (
          command: string,
          optionsOrCallback: unknown,
          callbackMaybe?: (error: Error | null, result?: { stdout: string; stderr: string }) => void
        ) => {
          const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : callbackMaybe;
          if (typeof command === 'string' && command.includes('grep')) {
            callback?.(null, {
              stdout: `${path.join(repoDir, 'src', 'foo.ts')}:1:const logger = new Logger();\n`,
              stderr: '',
            });
          } else {
            callback?.(null, { stdout: 'ok', stderr: '' });
          }
          return {} as never;
        }
      );

      const mockRunResult = makeStreamedRun([], 'Done.');
      mockRunner.mockImplementation(() => ({
        run: jest.fn(async (agent: Record<string, unknown>) => {
          const searchTool = getTool(agent, 'search_files');
          const result = await searchTool.execute(
            { pattern: 'Logger', max_results: 50 },
            {
              context: {
                repoDir,
                readRoots: [{ name: path.basename(repoDir), root: repoDir }],
              },
            }
          );
          const parsed = JSON.parse(result) as {
            matches: Array<{ file: string; line: number }>;
          };
          expect(parsed.matches.length).toBeGreaterThan(0);
          expect(parsed.matches[0].file).toBe('src/foo.ts');
          return mockRunResult;
        }),
        config: {},
      }));

      const adapter = await createAdapter();
      jest.spyOn(console, 'log').mockImplementation(() => {});
      await adapter.generateAndVerify(makeParams(repoDir));
    });

    it('search_files rejects paths outside readable roots', async () => {
      const repoDir = createManagedTempDir('openai-search-denied');

      const mockRunResult = makeStreamedRun([], 'Done.');
      mockRunner.mockImplementation(() => ({
        run: jest.fn(async (agent: Record<string, unknown>) => {
          const searchTool = getTool(agent, 'search_files');
          await expect(
            searchTool.execute(
              { pattern: 'secret', path: '/etc', max_results: 50 },
              {
                context: {
                  repoDir,
                  readRoots: [{ name: path.basename(repoDir), root: repoDir }],
                },
              }
            )
          ).rejects.toThrow('outside the allowed workspace roots');
          return mockRunResult;
        }),
        config: {},
      }));

      const adapter = await createAdapter();
      jest.spyOn(console, 'log').mockImplementation(() => {});
      await adapter.generateAndVerify(makeParams(repoDir));
    });

    it('find_files returns matching paths', async () => {
      const repoDir = createManagedTempDir('openai-find');
      fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'src', 'bar.ts'), 'export {};\n');

      const mockRunResult = makeStreamedRun([], 'Done.');
      mockRunner.mockImplementation(() => ({
        run: jest.fn(async (agent: Record<string, unknown>) => {
          const findTool = getTool(agent, 'find_files');
          const result = await findTool.execute(
            { pattern: '**/*.ts', max_results: 200 },
            {
              context: {
                repoDir,
                readRoots: [{ name: path.basename(repoDir), root: repoDir }],
              },
            }
          );
          const parsed = JSON.parse(result) as { files: string[] };
          expect(parsed.files).toContain('src/bar.ts');
          return mockRunResult;
        }),
        config: {},
      }));

      const adapter = await createAdapter();
      jest.spyOn(console, 'log').mockImplementation(() => {});
      await adapter.generateAndVerify(makeParams(repoDir));
    });

    it('logs turn count and usage after successful run', async () => {
      const repoDir = createManagedTempDir('openai-completion');
      fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'src', 'foo.ts'), 'original\n');

      const mockRunResult = makeStreamedRun(
        [
          makeRawModelEvent({
            type: 'response_done',
            response: {
              usage: {
                inputTokens: 1000,
                outputTokens: 500,
                totalTokens: 1500,
              },
            },
          }),
        ],
        'Done.',
        undefined,
        3
      );

      mockRunner.mockImplementation(() => ({
        run: jest.fn(async () => mockRunResult),
        config: {},
      }));

      const adapter = await createAdapter();
      const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

      await adapter.generateAndVerify(makeParams(repoDir));

      const logCalls = consoleSpy.mock.calls.map(call => String(call[0]));
      expect(logCalls.some(message => message.includes('Agent completed in 3 turn(s)'))).toBe(true);
      expect(logCalls.some(message => message.includes('Usage: 1000 input / 500 output tokens'))).toBe(true);
    });

    it('prints completion through the presenter passed as the second constructor argument', async () => {
      const repoDir = createManagedTempDir('openai-presenter-injection');
      const mockRunResult = makeStreamedRun([], 'Done.', undefined, 3);
      mockRunner.mockImplementation(() => ({ run: jest.fn(async () => mockRunResult), config: {} }));
      const mockPresenter = {
        agentLine: jest.fn(), accent: jest.fn(), section: jest.fn(), note: jest.fn(),
        progress: jest.fn(), printValue: jest.fn(), blank: jest.fn(), outcome: jest.fn(),
      };
      const adapter = new OpenAIAgentAdapter(makeConfigService(), mockPresenter as unknown as CliPresenter);

      await adapter.generateAndVerify(makeParams(repoDir));

      expect(mockPresenter.agentLine.mock.calls).toContainEqual(['openai-agent', 'Agent completed in 3 turn(s).', 'success']);
    });

    it('logs the input and output cost split without an approximation marker', async () => {
      const repoDir = createManagedTempDir('openai-cost-split');
      fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
      const mockRunResult = makeStreamedRun(
        [
          makeRawModelEvent({
            type: 'response_done',
            response: {
              usage: {
                inputTokens: 100_000,
                outputTokens: 10_000,
                totalTokens: 110_000,
                inputTokensDetails: { cachedTokens: 60_000 },
              },
            },
          }),
        ],
        'Done.'
      );
      mockRunner.mockImplementation(() => ({
        run: jest.fn(async () => mockRunResult),
        config: {},
      }));
      const adapter = await createAdapter({ 'stages.implement.model': 'gpt-4.1-mini' });
      const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

      await adapter.generateAndVerify(makeParams(repoDir));

      const costLines = consoleSpy.mock.calls.map(call => String(call[0])).filter(message => message.includes('Cost:'));
      expect(costLines).toHaveLength(1);
      expect(costLines[0]).not.toContain('~');
      const match = /\[openai-agent\] Cost: input \(USD \$(\d+\.\d{4})\) \/ output \(USD \$(\d+\.\d{4})\)/.exec(costLines[0]);
      expect(Number(match?.[1])).toBeCloseTo(0.022, 4);
      expect(Number(match?.[2])).toBeCloseTo(0.016, 4);
    });

    it('prints no cost line when there is no usage', async () => {
      const repoDir = createManagedTempDir('openai-cost-none');
      fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
      const mockRunResult = makeStreamedRun([], 'Done.');
      mockRunner.mockImplementation(() => ({
        run: jest.fn(async () => mockRunResult),
        config: {},
      }));
      const adapter = await createAdapter({ 'stages.implement.model': 'gpt-4.1-mini' });
      const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

      await adapter.generateAndVerify(makeParams(repoDir));

      const costLines = consoleSpy.mock.calls.map(call => String(call[0])).filter(message => message.includes('Cost:'));
      expect(costLines).toHaveLength(0);
    });

    it('passes a compaction session to Runner.run()', async () => {
      const repoDir = createManagedTempDir('openai-compaction-session');
      fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'src', 'foo.ts'), 'original\n');

      const mockRunResult = makeStreamedRun([], 'Done.');
      mockRunner.mockImplementation(() => ({
        run: jest.fn(async () => mockRunResult),
        config: {},
      }));

      const adapter = await createAdapter();
      jest.spyOn(console, 'log').mockImplementation(() => {});

      await adapter.generateAndVerify(makeParams(repoDir));

      expect(mockOpenAIClient).toHaveBeenCalledWith({
        apiKey: 'test-openai-key',
      });
      expect(mockCompactionSession).toHaveBeenCalledWith(
        expect.objectContaining({
          compactionMode: 'auto',
          shouldTriggerCompaction: expect.any(Function),
        })
      );
      const mockRunnerInstance = mockRunner.mock.results[0]?.value as Record<string, unknown> & { run?: jest.Mock };
      const runOptions = mockRunnerInstance.run?.mock.calls[0]?.[2] as {
        session: unknown;
      };
      expect(runOptions.session).toBeDefined();
    });

    it('shouldTriggerCompaction fires on item count or observed input tokens', async () => {
      const repoDir = createManagedTempDir('openai-compaction-hook');
      fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'src', 'foo.ts'), 'original\n');

      const mockRunResult = makeStreamedRun([], 'Done.');
      mockRunner.mockImplementation(() => ({
        run: jest.fn(async () => mockRunResult),
        config: {},
      }));

      const adapter = await createAdapter();
      jest.spyOn(console, 'log').mockImplementation(() => {});
      await adapter.generateAndVerify(makeParams(repoDir));

      const hookArg = mockCompactionSession.mock.calls[0]?.[0] as Record<string, unknown>;
      const shouldTrigger = hookArg.shouldTriggerCompaction as (arg: {
        compactionCandidateItems: unknown[];
      }) => boolean;

      // ≥10 candidate items → true
      expect(
        shouldTrigger({
          compactionCandidateItems: Array.from({ length: 10 }),
        })
      ).toBe(true);

      // Few candidates and no observed tokens yet → false
      expect(
        shouldTrigger({
          compactionCandidateItems: Array.from({ length: 3 }),
        })
      ).toBe(false);
    });

    it('logs cached token count when present', async () => {
      const repoDir = createManagedTempDir('openai-cached-log');
      fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'src', 'foo.ts'), 'original\n');

      const mockRunResult = makeStreamedRun(
        [
          makeRawModelEvent({
            type: 'response_done',
            response: {
              usage: {
                inputTokens: 31376,
                outputTokens: 1063,
                totalTokens: 32439,
                inputTokensDetails: { cachedTokens: 12000 },
              },
            },
          }),
        ],
        'Done.',
        undefined,
        5
      );

      mockRunner.mockImplementation(() => ({
        run: jest.fn(async () => mockRunResult),
        config: {},
      }));

      const adapter = await createAdapter();
      const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

      await adapter.generateAndVerify(makeParams(repoDir));

      const logCalls = consoleSpy.mock.calls.map(call => String(call[0]));
      expect(
        logCalls.some(
          message =>
            message.includes('Usage: 31376 input')
            && message.includes('(12000 cached)')
            && message.includes('1063 output tokens')
        )
      ).toBe(true);
    });

    it('logs compaction triggered message when compaction occurred', async () => {
      const repoDir = createManagedTempDir('openai-compaction-log');
      fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'src', 'foo.ts'), 'original\n');

      const mockRunResult = makeStreamedRun(
        [
          makeRawModelEvent({
            type: 'response_done',
            response: {
              usage: {
                inputTokens: 2000,
                outputTokens: 100,
                totalTokens: 2100,
                requestUsageEntries: [{ endpoint: 'responses.compact' }],
              },
            },
          }),
        ],
        'Done.'
      );

      mockRunner.mockImplementation(() => ({
        run: jest.fn(async () => mockRunResult),
        config: {},
      }));

      const adapter = await createAdapter();
      const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

      await adapter.generateAndVerify(makeParams(repoDir));

      const logCalls = consoleSpy.mock.calls.map(call => String(call[0]));
      expect(logCalls.some(message => message.includes('Context compaction triggered during run'))).toBe(true);
    });

    it('leaves the turn ceiling to the stage time limits', async () => {
      const repoDir = createManagedTempDir('openai-maxturns-ceiling');
      fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'src', 'foo.ts'), 'original\n');

      const mockRunResult = makeStreamedRun([], 'Done.');
      mockRunner.mockImplementation(() => ({
        run: jest.fn(async () => mockRunResult),
        config: {},
      }));

      const adapter = await createAdapter();
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const largeParams = {
        ...makeParams(repoDir),
        planArtifact: {
          action: 'feature' as const,
          path: '/tmp/plan.json',
          plan: {
            action: 'feature' as const,
            summary: 'large migration',
            steps: Array.from({ length: 17 }, (_, i) => ({ description: `Step ${i + 1}` })),
            estimatedComplexity: 'high' as const,
          },
        },
      };
      await adapter.generateAndVerify(largeParams);

      const mockRunnerInstance = mockRunner.mock.results[0]?.value as Record<string, unknown> & { run?: jest.Mock };
      const runCall = mockRunnerInstance.run?.mock.calls[0];
      const runOptions = runCall?.[2] as { maxTurns: number | null } | undefined;
      expect(runOptions?.maxTurns).toBeNull();
    });

    describe('stage time limits', () => {
      const makeHangingRun = () => ({
        error: undefined, finalOutput: '', currentTurn: 1,
        async* [Symbol.asyncIterator]() {
          yield { type: 'raw_model_stream_event', data: {} };
          await new Promise<void>(() => undefined);
        },
      });

      const mockRunnerWith = (run: jest.Mock) => mockRunner.mockImplementation(() => ({ run, config: {} }));

      it('stops an implement run that outlives stages.implement.wallClockMs', async () => {
        const repoDir = createManagedTempDir('openai-wall-clock');
        const run = jest.fn(async () => makeHangingRun());
        mockRunnerWith(run);
        const adapter = await createAdapter({ 'stages.implement.wallClockMs': 50, 'stages.implement.inactivityMs': 0 });
        jest.spyOn(console, 'log').mockImplementation(() => {});

        await expect(adapter.generateAndVerify(makeParams(repoDir))).rejects.toMatchObject({
          category: 'stall', details: expect.objectContaining({ subtype: 'timeout' }),
        });

        const runOptions = run.mock.calls[0] as unknown as [unknown, unknown, { signal?: AbortSignal }];
        expect(runOptions[2].signal?.aborted).toBe(true);
      });

      it('stops an implement run that stays silent past stages.implement.inactivityMs', async () => {
        const repoDir = createManagedTempDir('openai-inactivity');
        mockRunnerWith(jest.fn(async () => makeHangingRun()));
        const adapter = await createAdapter({ 'stages.implement.wallClockMs': 0, 'stages.implement.inactivityMs': 50 });
        jest.spyOn(console, 'log').mockImplementation(() => {});

        await expect(adapter.generateAndVerify(makeParams(repoDir))).rejects.toMatchObject({
          category: 'stall', details: expect.objectContaining({ subtype: 'inactivity_timeout' }),
        });
      });

      it('keeps an implement run alive while a silent verification command outlasts stages.implement.inactivityMs', async () => {
        const repoDir = createManagedTempDir('openai-silent-verify');
        mockExec.mockImplementation(
          (
            _command: string,
            optionsOrCallback: unknown,
            callbackMaybe?: (error: Error | null, result?: { stdout: string; stderr: string }) => void
          ) => {
            const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : callbackMaybe;
            setTimeout(() => callback?.(null, { stdout: 'ok', stderr: '' }), 400);
            return {} as never;
          }
        );
        mockRunnerWith(jest.fn(async (agent: Record<string, unknown>) => {
          await getTool(agent, 'verify_command').execute(
            { command: 'npm test' },
            { context: { repoDir, allowedVerificationCommands: new Set(['npm test']) } },
          );
          return makeStreamedRun([], 'Done.');
        }));
        const adapter = await createAdapter({ 'stages.implement.wallClockMs': 0, 'stages.implement.inactivityMs': 100 });
        jest.spyOn(console, 'log').mockImplementation(() => {});

        const result = await adapter.generateAndVerify(makeParams(repoDir, [
          { id: 'verify', name: 'test', command: 'npm test', policy: 'enforced', aliases: [] },
        ]));

        expect(result.verificationOutcomes).toBeDefined();
        expect(mockExec).toHaveBeenCalled();
        expect(mockExec.mock.calls[0][0]).toBe('npm test');
      });

      it('gives each continuation pass a fresh implement wall clock', async () => {
        const repoDir = createManagedTempDir('openai-pass-clock');
        fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(repoDir, 'src', 'foo.ts'), 'original\n');
        const run = jest.fn(async () => ({
          error: undefined, finalOutput: 'Done.', currentTurn: 2,
          async* [Symbol.asyncIterator]() {
            await new Promise<void>(resolve => setTimeout(resolve, 300));
            yield { type: 'raw_model_stream_event', data: {} };
          },
        }));
        mockRunnerWith(run);
        const adapter = await createAdapter({ 'stages.implement.wallClockMs': 800, 'stages.implement.inactivityMs': 0 });
        jest.spyOn(console, 'log').mockImplementation(() => {});

        await expect(adapter.generateAndVerify({
          ...makeParams(repoDir),
          repoFiles: ['primary/src/foo.ts'],
          trackedFilePaths: ['primary/src/foo.ts'],
        })).resolves.toBeDefined();

        expect(run.mock.calls.length).toBeGreaterThanOrEqual(2);
        for (const call of run.mock.calls) {
          const runOptions = call as unknown as [unknown, unknown, { signal?: AbortSignal }];
          expect(runOptions[2].signal?.aborted).toBe(false);
        }
      });
    });

    it('includes plan steps in initial user message, not system prompt', async () => {
      const repoDir = createManagedTempDir('openai-prompt-steps');
      fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'src', 'foo.ts'), 'original\n');

      const mockRunResult = makeStreamedRun([], 'Done.');
      const runMock = jest.fn(async () => mockRunResult);
      mockRunner.mockImplementation(() => ({ run: runMock, config: {} }));

      const adapter = await createAdapter();
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const params = {
        ...makeParams(repoDir),
        planArtifact: {
          action: 'fix' as const,
          path: '/tmp/plan.json',
          plan: {
            action: 'fix' as const,
            summary: 'test',
            steps: [{ description: 'Migrate Logger to PinoLogger' }, { description: 'Update unit tests' }],
            estimatedComplexity: 'low' as const,
          },
        },
        conventionsSection: 'Repository conventions (primary):\n- Formatter: prettier (semi: false)',
      };
      await adapter.generateAndVerify(params);

      const agentConfig = mockAgent.mock.calls[0]?.[0] as { instructions: string };
      const initialPrompt = (runMock.mock.calls[0] as unknown as [unknown, string])[1];

      expect(agentConfig.instructions).not.toContain('Plan steps:');
      expect(agentConfig.instructions).toContain('Implement all plan steps');
      expect(agentConfig.instructions).toContain('Repository conventions (primary):');
      expect(agentConfig.instructions).toContain('Formatter: prettier');

      expect(initialPrompt).toContain('Plan steps:');
      expect(initialPrompt).toContain('1. Migrate Logger to PinoLogger');
      expect(initialPrompt).toContain('2. Update unit tests');
    });

    it('appends UI design compliance to system prompt when uiDesignScreenshotPaths present', async () => {
      const repoDir = createManagedTempDir('openai-ui-compliance');
      fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'src', 'foo.ts'), 'original\n');

      const mockRunResult = makeStreamedRun([], 'Done.');
      const runMock = jest.fn(async () => mockRunResult);
      mockRunner.mockImplementation(() => ({ run: runMock, config: {} }));

      const adapter = await createAdapter();
      jest.spyOn(console, 'log').mockImplementation(() => {});

      await adapter.generateAndVerify({
        ...makeParams(repoDir),
        uiDesignScreenshotPaths: ['/tmp/design.png'],
      });

      const agentConfig = mockAgent.mock.calls[0]?.[0] as { instructions: string };
      expect(agentConfig.instructions).toContain('UI design compliance');
    });

    it.each([
      ['warns once when uiDesignScreenshotPaths is non-empty', ['/tmp/design.png'], 1],
      ['does not warn when uiDesignScreenshotPaths is absent', undefined, 0],
      ['does not warn when uiDesignScreenshotPaths is empty', [], 0],
    ])('%s', async (_name, uiDesignScreenshotPaths, expectedWarnings) => {
      const repoDir = createManagedTempDir('openai-ui-warning');
      fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'src', 'foo.ts'), 'original\n');

      const mockRunResult = makeStreamedRun([], 'Done.');
      const runMock = jest.fn(async () => mockRunResult);
      mockRunner.mockImplementation(() => ({ run: runMock, config: {} }));

      const adapter = await createAdapter();
      const mockLog = jest.spyOn(console, 'log').mockImplementation(() => {});

      await adapter.generateAndVerify({ ...makeParams(repoDir), uiDesignScreenshotPaths });

      const warnings = mockLog.mock.calls.filter(
        args => typeof args[0] === 'string' && args[0].includes('screenshots are not supported')
      );
      expect(warnings).toHaveLength(expectedWarnings);
    });

    it('includes task brief in continuation prompts', async () => {
      const repoDir = createManagedTempDir('openai-prompt-continuation');
      fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'src', 'foo.ts'), 'original\n');

      const mockRunResult = makeStreamedRun([], 'Done.');
      const runMock = jest.fn(async () => mockRunResult);
      mockRunner.mockImplementation(() => ({
        run: runMock,
        config: {},
      }));

      const adapter = await createAdapter();
      jest.spyOn(console, 'log').mockImplementation(() => {});

      await adapter.generateAndVerify({
        ...makeParams(repoDir),
        repoFiles: ['primary/src/foo.ts'],
        trackedFilePaths: ['primary/src/foo.ts'],
        conventionsSection: 'Repository conventions (primary):\n- Formatter: prettier (semi: false)',
      });

      const continuationPrompt = ((runMock.mock.calls[1] as unknown) as [unknown, string])[1];
      expect(continuationPrompt).toContain('Ticket key:');
      expect(continuationPrompt).toContain('Plan summary:');
      expect(continuationPrompt).not.toContain('Repository conventions (primary):');
    });

    it('edit_file rejects edits that create duplicate constructors', async () => {
      const repoDir = createManagedTempDir('openai-edit-dup-ctor');
      fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
      const originalContent = [
        'class Foo {',
        '  constructor(private logger: Logger) {}',
        '  run() { this.logger.log("hi"); }',
        '}',
      ].join('\n');
      fs.writeFileSync(path.join(repoDir, 'src', 'foo.ts'), originalContent);

      const mockRunResult = makeStreamedRun([], 'Done.');
      mockRunner.mockImplementation(() => ({
        run: jest.fn(async (agent: Record<string, unknown>) => {
          const editTool = getTool(agent, 'edit_file');
          const result = await editTool.execute(
            {
              path: 'src/foo.ts',
              old_string: 'class Foo {',
              new_string: 'class Foo {\n  constructor(private pino: PinoLogger) {}',
            },
            {
              context: {
                repoDir,
                readRoots: [{ name: path.basename(repoDir), root: repoDir }],
              },
            }
          );
          const parsed = JSON.parse(result) as { error: string };
          expect(parsed.error).toContain('Foo');
          expect(parsed.error).toContain('constructor declarations');
          return mockRunResult;
        }),
        config: {},
      }));

      const adapter = await createAdapter();
      jest.spyOn(console, 'log').mockImplementation(() => {});
      await adapter.generateAndVerify(makeParams(repoDir));

      // File on disk must be unchanged (rollback)
      const diskContent = fs.readFileSync(path.join(repoDir, 'src', 'foo.ts'), 'utf-8');
      expect(diskContent).toBe(originalContent);
    });

    it('classifies MaxTurnsExceededError in catch block', async () => {
      const repoDir = createManagedTempDir('openai-maxturns');
      fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'src', 'foo.ts'), 'original\n');

      const { MaxTurnsExceededError } = jest.requireMock('@openai/agents');
      const maxTurnsError = new MaxTurnsExceededError('exceeded 20 turns');

      mockRunner.mockImplementation(() => ({
        run: jest.fn(async () => {
          return {
            error: maxTurnsError,
            finalOutput: '',
            currentTurn: 20,
            async* [Symbol.asyncIterator]() {
              // no events
            },
          };
        }),
        config: {},
      }));

      const adapter = await createAdapter();
      const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

      await expect(adapter.generateAndVerify(makeParams(repoDir))).rejects.toThrow('Max turns exceeded');

      const logCalls = consoleSpy.mock.calls.map(call => String(call[0]));
      expect(logCalls.some(message => message.includes('Max turns exceeded'))).toBe(true);
    });

    it('resets rate-limit retry counter when progress is made between errors', async () => {
      const repoDir = createManagedTempDir('openai-rate-reset');
      fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'src', 'foo.ts'), 'original\n');

      const rateLimitError = Object.assign(new Error('Rate limit reached. Please try again in 1ms.'), { status: 429 });

      // Simulate: rate limit → progress → rate limit → progress → ... (>5 total rate limits)
      // Should survive because the counter resets after each progress segment.
      let callCount = 0;
      const mockRun = jest.fn(async () => {
        callCount++;
        if (callCount <= 6) {
          return {
            error: undefined,
            finalOutput: '',
            currentTurn: callCount,
            state: {},
            async* [Symbol.asyncIterator]() {
              yield makeRawModelEvent({
                type: 'response_done',
                response: {
                  usage: {
                    inputTokens: 100,
                    outputTokens: 50,
                    totalTokens: 150,
                  },
                },
              });
              throw rateLimitError;
            },
          };
        }
        return makeStreamedRun([], 'Done.');
      });
      mockRunner.mockImplementation(() => ({ run: mockRun, config: {} }));

      const adapter = await createAdapter();
      jest.spyOn(console, 'log').mockImplementation(() => {});

      // Should NOT throw — 6 total rate limits but never >5 consecutive
      await adapter.generateAndVerify(makeParams(repoDir));
      expect(mockRun).toHaveBeenCalledTimes(7);
    }, 15_000);

    it('fails after consecutive rate limits without progress', async () => {
      const repoDir = createManagedTempDir('openai-rate-fail');
      fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'src', 'foo.ts'), 'original\n');

      const rateLimitError = Object.assign(new Error('Rate limit reached. Please try again in 1ms.'), { status: 429 });

      const mockRun = jest.fn(async () => ({
        error: undefined,
        finalOutput: '',
        currentTurn: 1,
        state: {},
        // eslint-disable-next-line require-yield
        async* [Symbol.asyncIterator]() {
          throw rateLimitError;
        },
      }));
      mockRunner.mockImplementation(() => ({ run: mockRun, config: {} }));

      const adapter = await createAdapter();
      jest.spyOn(console, 'log').mockImplementation(() => {});

      await expect(adapter.generateAndVerify(makeParams(repoDir))).rejects.toThrow('Rate limited');
      // Initial call + 5 retries = 6 total
      expect(mockRun).toHaveBeenCalledTimes(6);
    }, 15_000);

    describe('adaptive compaction thresholds', () => {
      it('uses 20 items for plans with 8 steps', async () => {
        const repoDir = createManagedTempDir('openai-compact-mid');
        fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(repoDir, 'src', 'foo.ts'), 'original\n');

        const mockRunResult = makeStreamedRun([], 'Done.');
        mockRunner.mockImplementation(() => ({
          run: jest.fn(async () => mockRunResult),
          config: {},
        }));

        const adapter = await createAdapter();
        jest.spyOn(console, 'log').mockImplementation(() => {});

        const params = {
          ...makeParams(repoDir),
          planArtifact: {
            action: 'fix' as const,
            path: '/tmp/plan.json',
            plan: {
              action: 'fix' as const,
              summary: 'mid-size plan',
              steps: Array.from({ length: 8 }, (_, i) => ({ description: `Step ${i + 1}` })),
              estimatedComplexity: 'medium' as const,
            },
          },
        };
        await adapter.generateAndVerify(params);

        const hookArg = mockCompactionSession.mock.calls[0]?.[0] as Record<string, unknown>;
        const shouldTrigger = hookArg.shouldTriggerCompaction as (arg: {
          compactionCandidateItems: unknown[];
        }) => boolean;

        // 20 candidate items → true (threshold is 20)
        expect(
          shouldTrigger({
            compactionCandidateItems: Array.from({ length: 20 }),
          })
        ).toBe(true);

        // 19 candidates, no observed tokens → false
        expect(
          shouldTrigger({
            compactionCandidateItems: Array.from({ length: 19 }),
          })
        ).toBe(false);
      });

      it('uses 30 items for plans with 15 steps', async () => {
        const repoDir = createManagedTempDir('openai-compact-large');
        fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(repoDir, 'src', 'foo.ts'), 'original\n');

        const mockRunResult = makeStreamedRun([], 'Done.');
        mockRunner.mockImplementation(() => ({
          run: jest.fn(async () => mockRunResult),
          config: {},
        }));

        const adapter = await createAdapter();
        jest.spyOn(console, 'log').mockImplementation(() => {});

        const params = {
          ...makeParams(repoDir),
          planArtifact: {
            action: 'fix' as const,
            path: '/tmp/plan.json',
            plan: {
              action: 'fix' as const,
              summary: 'large plan',
              steps: Array.from({ length: 15 }, (_, i) => ({ description: `Step ${i + 1}` })),
              estimatedComplexity: 'high' as const,
            },
          },
        };
        await adapter.generateAndVerify(params);

        const hookArg = mockCompactionSession.mock.calls[0]?.[0] as Record<string, unknown>;
        const shouldTrigger = hookArg.shouldTriggerCompaction as (arg: {
          compactionCandidateItems: unknown[];
        }) => boolean;

        // 30 candidate items → true (threshold is 30)
        expect(
          shouldTrigger({
            compactionCandidateItems: Array.from({ length: 30 }),
          })
        ).toBe(true);

        // 29 candidates, no observed tokens → false
        expect(
          shouldTrigger({
            compactionCandidateItems: Array.from({ length: 29 }),
          })
        ).toBe(false);
      });
    });

    describe('incomplete-work loop stall detection', () => {
      const writeExtraFile = async (agent: Record<string, unknown>, repoDir: string, name: string) =>
        getTool(agent, 'write_file').execute(
          { path: `src/${name}.ts`, content: 'extra\n' },
          { context: { repoDir, readRoots: [{ name: path.basename(repoDir), root: repoDir }] } },
        );

      it('skips loop when all planned files touched in initial run', async () => {
        const repoDir = createManagedTempDir('openai-stall-skip');
        fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(repoDir, 'src', 'foo.ts'), 'original\n');
        fs.writeFileSync(path.join(repoDir, 'src', 'bar.ts'), 'original\n');

        const mockRun = jest.fn(async (agent: Record<string, unknown>) => {
          const writeTool = getTool(agent, 'write_file');
          const workspaceContext = {
            repoDir,
            readRoots: [{ name: path.basename(repoDir), root: repoDir }],
          };

          await writeTool.execute({ path: 'src/foo.ts', content: 'updated foo\n' }, { context: workspaceContext });
          await writeTool.execute({ path: 'src/bar.ts', content: 'updated bar\n' }, { context: workspaceContext });

          return makeStreamedRun([], 'Done.');
        });

        mockRunner.mockImplementation(() => ({
          run: mockRun,
          config: {},
        }));

        const adapter = await createAdapter();
        jest.spyOn(console, 'log').mockImplementation(() => {});

        const params = {
          ...makeParams(repoDir),
          repoFiles: ['primary/src/foo.ts', 'primary/src/bar.ts'],
        };
        await adapter.generateAndVerify(params);

        // Only the initial pass — no continuation passes needed
        expect(mockRun).toHaveBeenCalledTimes(1);
      });

      it('breaks after 2 non-improving passes', async () => {
        const repoDir = createManagedTempDir('openai-stall-break');
        fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(repoDir, 'src', 'foo.ts'), 'original\n');

        const mockRun = jest.fn(async (agent: Record<string, unknown>) => {
          const callIndex = mockRun.mock.calls.length;
          if (callIndex > 1) await writeExtraFile(agent, repoDir, `extra${callIndex}`);
          return makeStreamedRun([], 'Done.');
        });

        mockRunner.mockImplementation(() => ({
          run: mockRun,
          config: {},
        }));

        const adapter = await createAdapter();
        const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

        const params = {
          ...makeParams(repoDir),
          repoFiles: ['primary/src/foo.ts'],
        };
        await adapter.generateAndVerify(params);

        // 1 initial + 2 continuation passes (stall detected at stalledPasses=2)
        expect(mockRun).toHaveBeenCalledTimes(3);

        const logMessages = consoleSpy.mock.calls.map(call => String(call[0])).join('\n');
        expect(logMessages).toContain('Workload not decreasing');
      });

      it('continues when workload decreases and completes', async () => {
        const repoDir = createManagedTempDir('openai-stall-progress');
        fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(repoDir, 'src', 'foo.ts'), 'original\n');
        fs.writeFileSync(path.join(repoDir, 'src', 'bar.ts'), 'original\n');

        const mockRun = jest.fn(async (agent: Record<string, unknown>) => {
          const callIndex = mockRun.mock.calls.length;
          const writeTool = getTool(agent, 'write_file');
          const workspaceContext = {
            repoDir,
            readRoots: [{ name: path.basename(repoDir), root: repoDir }],
          };

          if (callIndex === 1) {
            // First call: write only foo.ts
            await writeTool.execute({ path: 'src/foo.ts', content: 'updated foo\n' }, { context: workspaceContext });
          }
          if (callIndex === 2) {
            // Second call (continuation): write bar.ts
            await writeTool.execute({ path: 'src/bar.ts', content: 'updated bar\n' }, { context: workspaceContext });
          }

          return makeStreamedRun([], 'Done.');
        });

        mockRunner.mockImplementation(() => ({
          run: mockRun,
          config: {},
        }));

        const adapter = await createAdapter();
        jest.spyOn(console, 'log').mockImplementation(() => {});

        const params = {
          ...makeParams(repoDir),
          repoFiles: ['primary/src/foo.ts', 'primary/src/bar.ts'],
        };
        await adapter.generateAndVerify(params);

        // Initial pass writes foo.ts, continuation pass writes bar.ts → done
        expect(mockRun).toHaveBeenCalledTimes(2);
      });

      it('counts validation failures in workload', async () => {
        const repoDir = createManagedTempDir('openai-stall-validation');
        fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
        fs.writeFileSync(
          path.join(repoDir, 'src', 'foo.ts'),
          [
            'class Foo {',
            '  constructor(private logger: Logger) {}',
            '  run() { this.logger.log("hi"); }',
            '}',
            '',
          ].join('\n')
        );

        const mockRun = jest.fn(async (agent: Record<string, unknown>) => {
          const callIndex = mockRun.mock.calls.length;
          const workspaceContext = {
            repoDir,
            readRoots: [{ name: path.basename(repoDir), root: repoDir }],
          };

          if (callIndex === 1) {
            // Write foo.ts to mark it as touched (removes it from unvisited)
            const writeTool = getTool(agent, 'write_file');
            await writeTool.execute(
              {
                path: 'src/foo.ts',
                content: [
                  'class Foo {',
                  '  constructor(private logger: Logger) {}',
                  '  run() { this.logger.log("hi"); }',
                  '}',
                  '',
                ].join('\n'),
              },
              { context: workspaceContext }
            );

            // Now apply a bad edit that creates a duplicate constructor
            const editTool = getTool(agent, 'edit_file');
            await editTool.execute(
              {
                path: 'src/foo.ts',
                old_string: 'class Foo {',
                new_string: 'class Foo {\n  constructor(private pino: PinoLogger) {}',
              },
              { context: workspaceContext }
            );
          }
          // Calls 2 and 3: write unrelated files — workload stays at 1 (uniqueFailureCount)
          if (callIndex > 1) await writeExtraFile(agent, repoDir, `extra${callIndex}`);

          return makeStreamedRun([], 'Done.');
        });

        mockRunner.mockImplementation(() => ({
          run: mockRun,
          config: {},
        }));

        const adapter = await createAdapter();
        const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

        const params = {
          ...makeParams(repoDir),
          repoFiles: ['primary/src/foo.ts'],
        };
        await adapter.generateAndVerify(params);

        // 1 initial + 2 continuations (stalls on uniqueFailureCount not decreasing)
        expect(mockRun).toHaveBeenCalledTimes(3);

        const logMessages = consoleSpy.mock.calls.map(call => String(call[0])).join('\n');
        expect(logMessages).toContain('Workload not decreasing');
      });

      it('clears validation failures when a corrective edit lands', async () => {
        const repoDir = createManagedTempDir('openai-stall-clear');
        fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
        fs.writeFileSync(
          path.join(repoDir, 'src', 'foo.ts'),
          [
            'class Foo {',
            '  constructor(private logger: Logger) {}',
            '  run() { this.logger.log("hi"); }',
            '}',
            '',
          ].join('\n')
        );

        const mockRun = jest.fn(async (agent: Record<string, unknown>) => {
          const callIndex = mockRun.mock.calls.length;
          const workspaceContext = {
            repoDir,
            readRoots: [{ name: path.basename(repoDir), root: repoDir }],
          };

          if (callIndex === 1) {
            const editTool = getTool(agent, 'edit_file');

            // Bad edit: duplicate constructor
            await editTool.execute(
              {
                path: 'src/foo.ts',
                old_string: 'class Foo {',
                new_string: 'class Foo {\n  constructor(private pino: PinoLogger) {}',
              },
              { context: workspaceContext }
            );

            // Corrective edit: merge into single constructor
            await editTool.execute(
              {
                path: 'src/foo.ts',
                old_string: '  constructor(private logger: Logger) {}',
                new_string: '  constructor(private logger: PinoLogger) {}',
              },
              { context: workspaceContext }
            );
          }

          return makeStreamedRun([], 'Done.');
        });

        mockRunner.mockImplementation(() => ({
          run: mockRun,
          config: {},
        }));

        const adapter = await createAdapter();
        jest.spyOn(console, 'log').mockImplementation(() => {});

        const params = {
          ...makeParams(repoDir),
          repoFiles: ['primary/src/foo.ts'],
        };
        await adapter.generateAndVerify(params);

        // Only the initial pass — corrective edit cleared the failure,
        // so workload is 0 and the loop does not run
        expect(mockRun).toHaveBeenCalledTimes(1);
      });

      it('does not count idle pass toward stall budget', async () => {
        const repoDir = createManagedTempDir('openai-idle-exempt');
        fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(repoDir, 'src', 'foo.ts'), 'original\n');

        // call index: 1=initial, 2=idle continuation, 3+4=non-improving (exhaust stall budget)
        const mockRun = jest.fn(async (agent: Record<string, unknown>) => {
          const callIndex = mockRun.mock.calls.length;
          if (callIndex > 2) await writeExtraFile(agent, repoDir, `extra${callIndex}`);
          return callIndex === 2
            ? makeStreamedRun([], 'Done.', undefined, 1)
            : makeStreamedRun([], 'Done.');
        });

        mockRunner.mockImplementation(() => ({ run: mockRun, config: {} }));

        const adapter = await createAdapter();
        const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

        const params = { ...makeParams(repoDir), repoFiles: ['primary/src/foo.ts'] };
        await adapter.generateAndVerify(params);

        // initial + idle + 2 non-improving stall passes = 4 total
        expect(mockRun).toHaveBeenCalledTimes(4);
        const logMessages = consoleSpy.mock.calls.map(call => String(call[0])).join('\n');
        expect(logMessages).toContain('Workload not decreasing');
      });

      it('stops after 2 consecutive non-idle passes that change no files', async () => {
        const repoDir = createManagedTempDir('openai-no-write-cutoff');
        fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
        const repoFiles = Array.from({ length: 15 }, (_, i) => `primary/src/file${i}.ts`);

        const mockRun = jest.fn(async () => makeStreamedRun([], 'Done.'));
        mockRunner.mockImplementation(() => ({ run: mockRun, config: {} }));

        const adapter = await createAdapter();
        const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

        await adapter.generateAndVerify({ ...makeParams(repoDir), repoFiles });

        expect(mockRun).toHaveBeenCalledTimes(3);
        const logMessages = consoleSpy.mock.calls.map(call => String(call[0])).join('\n');
        expect(logMessages).toContain('No file changes across 2 passes');
      });

      it('treats a NO-CHANGE declaration as progress and ends the loop', async () => {
        const repoDir = createManagedTempDir('openai-no-change');
        fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(repoDir, 'src', 'foo.ts'), 'original\n');

        const mockRun = jest.fn(async () => {
          const callIndex = mockRun.mock.calls.length;
          return makeStreamedRun([], callIndex === 2 ? 'Done.\nNO-CHANGE: src/foo.ts' : 'Done.');
        });
        mockRunner.mockImplementation(() => ({ run: mockRun, config: {} }));

        const adapter = await createAdapter();
        const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

        await adapter.generateAndVerify({ ...makeParams(repoDir), repoFiles: ['primary/src/foo.ts'] });

        expect(mockRun).toHaveBeenCalledTimes(2);
        const logMessages = consoleSpy.mock.calls.map(call => String(call[0])).join('\n');
        expect(logMessages).toContain('no change required: src/foo.ts');
      });

      it('accepts NO-CHANGE declarations from a pass that also wrote files', async () => {
        const repoDir = createManagedTempDir('openai-write-and-declare');
        fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(repoDir, 'src', 'foo.ts'), 'original\n');
        fs.writeFileSync(path.join(repoDir, 'src', 'bar.ts'), 'original\n');

        const mockRun = jest.fn(async (agent: Record<string, unknown>) => {
          const callIndex = mockRun.mock.calls.length;
          if (callIndex === 2) await writeExtraFile(agent, repoDir, 'foo');
          return makeStreamedRun([], callIndex === 2 ? 'Done.\nNO-CHANGE: src/bar.ts' : 'Done.');
        });
        mockRunner.mockImplementation(() => ({ run: mockRun, config: {} }));

        const adapter = await createAdapter();
        jest.spyOn(console, 'log').mockImplementation(() => {});

        await adapter.generateAndVerify({
          ...makeParams(repoDir), repoFiles: ['primary/src/foo.ts', 'primary/src/bar.ts'],
        });

        expect(mockRun).toHaveBeenCalledTimes(2);
      });

      it('stops after 3 consecutive idle passes', async () => {
        const repoDir = createManagedTempDir('openai-idle-cap');
        fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(repoDir, 'src', 'foo.ts'), 'original\n');

        const mockRun = jest.fn(async () => {
          const callIndex = mockRun.mock.calls.length;
          // initial pass is non-idle; all continuation passes are idle
          return callIndex === 1
            ? makeStreamedRun([], 'Done.')
            : makeStreamedRun([], 'Done.', undefined, 1);
        });

        mockRunner.mockImplementation(() => ({ run: mockRun, config: {} }));

        const adapter = await createAdapter();
        const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

        const params = { ...makeParams(repoDir), repoFiles: ['primary/src/foo.ts'] };
        await adapter.generateAndVerify(params);

        // initial + 3 idle continuation passes = 4 total, then idle cap fires
        expect(mockRun).toHaveBeenCalledTimes(4);
        const logMessages = consoleSpy.mock.calls.map(call => String(call[0])).join('\n');
        expect(logMessages).toContain('consecutive idle passes');
      });

      it('logs diagnostic when pass produces no tool calls', async () => {
        const repoDir = createManagedTempDir('openai-idle-diag');
        fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(repoDir, 'src', 'foo.ts'), 'original\n');

        const mockRun = jest.fn(async () => {
          const callIndex = mockRun.mock.calls.length;
          return callIndex === 2
            ? makeStreamedRun([], 'I could not find any files to edit.', undefined, 1)
            : makeStreamedRun([], 'Done.');
        });

        mockRunner.mockImplementation(() => ({ run: mockRun, config: {} }));

        const adapter = await createAdapter();
        const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

        const params = { ...makeParams(repoDir), repoFiles: ['primary/src/foo.ts'] };
        await adapter.generateAndVerify(params);

        const logMessages = consoleSpy.mock.calls.map(call => String(call[0])).join('\n');
        expect(logMessages).toContain('produced no tool calls (idle)');
        expect(logMessages).toContain('I could not find any files to edit.');
      });

      it('scales stall threshold with file count', async () => {
        const repoDir = createManagedTempDir('openai-threshold');
        fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
        // 15 concrete files → threshold = Math.max(2, ceil(15/5)) = 3
        const repoFiles = Array.from({ length: 15 }, (_, i) => `primary/src/file${i}.ts`);
        for (let i = 0; i < 15; i++) {
          fs.writeFileSync(path.join(repoDir, 'src', `file${i}.ts`), 'original\n');
        }

        const mockRun = jest.fn(async (agent: Record<string, unknown>) => {
          const callIndex = mockRun.mock.calls.length;
          if (callIndex > 1) await writeExtraFile(agent, repoDir, `extra${callIndex}`);
          return makeStreamedRun([], 'Done.');
        });
        mockRunner.mockImplementation(() => ({ run: mockRun, config: {} }));

        const adapter = await createAdapter();
        const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

        const params = { ...makeParams(repoDir), repoFiles };
        await adapter.generateAndVerify(params);

        // initial + 3 non-improving continuation passes = 4 total (threshold = 3)
        expect(mockRun).toHaveBeenCalledTimes(4);
        const logMessages = consoleSpy.mock.calls.map(call => String(call[0])).join('\n');
        expect(logMessages).toContain('Workload not decreasing');
      });

      it('includes progress summary in continuation prompt', async () => {
        const repoDir = createManagedTempDir('openai-prompt-progress');
        fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(repoDir, 'src', 'foo.ts'), 'original\n');

        const mockRun = jest.fn(async () => makeStreamedRun([], 'Done.'));
        mockRunner.mockImplementation(() => ({ run: mockRun, config: {} }));

        const adapter = await createAdapter();
        jest.spyOn(console, 'log').mockImplementation(() => {});

        const params = { ...makeParams(repoDir), repoFiles: ['primary/src/foo.ts'] };
        await adapter.generateAndVerify(params);

        // second call (first continuation): second arg is the prompt string (state is undefined)
        const promptArg = (mockRun.mock.calls as unknown[][])[1]?.[1] as string | undefined;
        expect(typeof promptArg === 'string' && promptArg.includes('Progress: 0/1 files modified')).toBe(true);
      });

      it('tells the agent it may declare NO-CHANGE in the continuation prompt', async () => {
        const repoDir = createManagedTempDir('openai-prompt-no-change');
        fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(repoDir, 'src', 'foo.ts'), 'original\n');

        const mockRun = jest.fn(async () => makeStreamedRun([], 'Done.'));
        mockRunner.mockImplementation(() => ({ run: mockRun, config: {} }));

        const adapter = await createAdapter();
        jest.spyOn(console, 'log').mockImplementation(() => {});

        await adapter.generateAndVerify({ ...makeParams(repoDir), repoFiles: ['primary/src/foo.ts'] });

        const promptArg = (mockRun.mock.calls as unknown[][])[1]?.[1] as string | undefined;
        expect(promptArg).toContain('`NO-CHANGE: <path>`');
      });

      describe('finalMessage', () => {
        const runWithOutputs = async (outputs: unknown[], repoFiles: string[] = []) => {
          const repoDir = createManagedTempDir('openai-final-message');
          fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
          fs.writeFileSync(path.join(repoDir, 'src', 'foo.ts'), 'original\n');
          const mockRun = jest.fn(async () => makeStreamedRun([], outputs[mockRun.mock.calls.length - 1] as string));
          mockRunner.mockImplementation(() => ({ run: mockRun, config: {} }));
          jest.spyOn(console, 'log').mockImplementation(() => {});
          const result = await (await createAdapter()).generateAndVerify({ ...makeParams(repoDir), repoFiles });
          return { result, mockRun };
        };

        it('returns the trimmed final output as finalMessage', async () => {
          const { result, mockRun } = await runWithOutputs(['  done \n']);

          expect(mockRun).toHaveBeenCalledTimes(1);
          expect((mockRun.mock.calls[0] as unknown[])[1]).toEqual(expect.any(String));
          expect(result.finalMessage).toBe('done');
        });

        it('returns the last continuation run output as finalMessage', async () => {
          const { result, mockRun } = await runWithOutputs(
            ['first', 'second\nNO-CHANGE: src/foo.ts'], ['primary/src/foo.ts'],
          );

          expect(mockRun).toHaveBeenCalledTimes(2);
          expect((mockRun.mock.calls[1] as unknown[])[1]).toEqual(expect.any(String));
          expect(result.finalMessage).toBe('second\nNO-CHANGE: src/foo.ts');
        });

        it('keeps the last non-empty pass text when the final continuation pass is empty', async () => {
          const { result, mockRun } = await runWithOutputs(['first', ''], ['primary/src/foo.ts']);

          expect(mockRun).toHaveBeenCalledTimes(3);
          expect((mockRun.mock.calls[1] as unknown[])[1]).toEqual(expect.stringContaining('Progress:'));
          expect(result.finalMessage).toBe('first');
        });

        it('omits finalMessage when the final output is not a string', async () => {
          const { result, mockRun } = await runWithOutputs([undefined]);

          expect(mockRun).toHaveBeenCalledTimes(1);
          expect((mockRun.mock.calls[0] as unknown[])[1]).toEqual(expect.any(String));
          expect('finalMessage' in result).toBe(false);
        });
      });

      describe('plan problem reports', () => {
        const runWithOutputs = async (outputs: unknown[], repoFiles: string[] = []) => {
          const repoDir = createManagedTempDir('openai-plan-problem');
          fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
          fs.writeFileSync(path.join(repoDir, 'src', 'foo.ts'), 'original\n');
          const mockRun = jest.fn(async () => {
            const output = outputs[mockRun.mock.calls.length - 1] ?? 'Done.';
            return makeStreamedRun([], output as string);
          });
          mockRunner.mockImplementation(() => ({ run: mockRun, config: {} }));
          jest.spyOn(console, 'log').mockImplementation(() => {});
          const params = { ...makeParams(repoDir), repoFiles };
          params.planArtifact.plan.steps = [{ description: 'step 1' }, { description: 'step 2' }];
          const result = await (await createAdapter()).generateAndVerify(params);
          return { result, mockRun };
        };

        it('returns no reports when none are made', async () => {
          const { result } = await runWithOutputs(['Done.']);

          expect(result.planProblems).toEqual([]);
        });

        it('records a report from the initial run output', async () => {
          const { result } = await runWithOutputs(['PLAN-PROBLEM: 1 | wrong path | used src/b.ts']);

          expect(result.planProblems).toEqual([{ step: 1, reason: 'wrong path', instead: 'used src/b.ts' }]);
        });

        it('records a report from a continuation pass', async () => {
          const { result } = await runWithOutputs(
            ['Done.', 'PLAN-PROBLEM: 2 | stale | skipped\nNO-CHANGE: src/foo.ts'],
            ['primary/src/foo.ts'],
          );

          expect(result.planProblems).toEqual([{ step: 2, reason: 'stale', instead: 'skipped' }]);
        });

        it('ignores a non-string final output', async () => {
          const { result } = await runWithOutputs([undefined]);

          expect(result.planProblems).toEqual([]);
        });

        it('carries the instruction in both system instruction constants', () => {
          expect(oaiImplementTail).toContain(planProblemInstruction);
          expect(oaiTddImplementTail).toContain(planProblemInstruction);
        });

        it('carries the instruction in the initial and continuation prompts', async () => {
          const { mockRun } = await runWithOutputs(['Done.', 'NO-CHANGE: src/foo.ts'], ['primary/src/foo.ts']);

          const prompts = (mockRun.mock.calls as unknown[][]).map(call => call[1] as string);
          expect(prompts[0]).toContain(planProblemInstruction);
          expect(prompts[1]).toContain(planProblemInstruction);
        });
      });

      it('includes plan summary in continuation prompt', async () => {
        const repoDir = createManagedTempDir('openai-prompt-summary');
        fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(repoDir, 'src', 'foo.ts'), 'original\n');

        const mockRun = jest.fn(async () => makeStreamedRun([], 'Done.'));
        mockRunner.mockImplementation(() => ({ run: mockRun, config: {} }));

        const adapter = await createAdapter();
        jest.spyOn(console, 'log').mockImplementation(() => {});

        const params = { ...makeParams(repoDir), repoFiles: ['primary/src/foo.ts'] };
        await adapter.generateAndVerify(params);

        const promptArg = (mockRun.mock.calls as unknown[][])[1]?.[1] as string | undefined;
        expect(typeof promptArg === 'string' && promptArg.includes('Plan summary:')).toBe(true);
      });

      it('includes verification commands in continuation prompt', async () => {
        const repoDir = createManagedTempDir('openai-prompt-verify');
        fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(repoDir, 'src', 'foo.ts'), 'original\n');

        const mockRun = jest.fn(async () => makeStreamedRun([], 'Done.'));
        mockRunner.mockImplementation(() => ({ run: mockRun, config: {} }));

        const adapter = await createAdapter();
        jest.spyOn(console, 'log').mockImplementation(() => {});

        const params = {
          ...makeParams(repoDir, [
            { id: 'build', name: 'Build', command: 'yarn build', policy: 'enforced' as const, aliases: [] },
          ]),
          repoFiles: ['primary/src/foo.ts'],
        };
        await adapter.generateAndVerify(params);

        const promptArg = (mockRun.mock.calls as unknown[][])[1]?.[1] as string | undefined;
        expect(typeof promptArg === 'string' && promptArg.includes('yarn build')).toBe(true);
      });
    });

    it('uses initialPromptOverride as the prompt when set', async () => {
      const repoDir = createManagedTempDir('openai-prompt-override');
      fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });

      const mockRunResult = makeStreamedRun([], 'Done.');
      const mockRun = jest.fn(async () => mockRunResult);
      mockRunner.mockImplementation(() => ({
        run: mockRun,
        config: {},
      }));

      jest.spyOn(console, 'log').mockImplementation(() => {});

      const adapter = await createAdapter();
      await adapter.generateAndVerify({
        ...makeParams(repoDir),
        options: { ...makeParams(repoDir).options, initialPromptOverride: 'custom override' },
      });

      expect(mockRun).toHaveBeenCalledWith(expect.anything(), 'custom override', expect.anything());
    });

    it.each([
      ['test-driven-development', true, false],
      ['coding-style', false, true],
    ])('selects the implement tail for skill %s (red-green: %s, legacy: %s)', async (skillName, hasRedGreenTail, hasLegacyTail) => {
      const repoDir = createManagedTempDir('openai-prompt-tail');
      fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });

      const mockRun = jest.fn(async () => makeStreamedRun([], 'Done.'));
      mockRunner.mockImplementation(() => ({ run: mockRun, config: {} }));
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const adapter = await createAdapter();
      await adapter.generateAndVerify({ ...makeParams(repoDir), skillNames: [skillName] });

      const prompt = (mockRun.mock.calls[0] as unknown[])[1] as string;
      expect(prompt.includes('confirm it fails')).toBe(hasRedGreenTail);
      expect(prompt.includes('After ALL edits are complete')).toBe(hasLegacyTail);
      expect(prompt).toContain('Do not output any text at any point');
      expect(prompt).toContain('Output text only as the final summary after all work is done.');
    });

    it('resolves with modelsUsed containing the routed model', async () => {
      const repoDir = createManagedTempDir('openai-modelsused');
      fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });

      const mockRunResult = makeStreamedRun([], 'Done.');
      mockRunner.mockImplementation(() => ({
        run: jest.fn(async () => mockRunResult),
        config: {},
      }));

      jest.spyOn(console, 'log').mockImplementation(() => {});

      const adapter = await createAdapter();
      const result = await adapter.generateAndVerify(makeParams(repoDir));

      expect(result.modelsUsed).toEqual([expect.any(String)]);
    });
  });

  describe('validateTypeScriptEdit', () => {
    it('returns null for valid TypeScript', () => {
      const content = `
import { Logger } from './logger';

class Foo {
  constructor(private logger: Logger) {}
  run() { this.logger.log("hi"); }
}
`;
      expect(validateTypeScriptEdit('src/foo.ts', content)).toBeNull();
    });

    it('returns error containing "syntax error" for malformed TypeScript', () => {
      const content = `
class Foo {
  constructor( {}
}
`;
      const result = validateTypeScriptEdit('src/foo.ts', content);
      expect(result).not.toBeNull();
      expect(result).toContain('syntax error');
    });

    it('returns error for duplicate constructors with bodies', () => {
      const content = `
class MyService {
  constructor(private pino: PinoLogger) {}
  constructor(private logger: Logger) {}
  run() {}
}
`;
      const result = validateTypeScriptEdit('src/my-service.ts', content);
      expect(result).not.toBeNull();
      expect(result).toContain('MyService');
      expect(result).toContain('constructor declarations');
    });

    it('returns error for duplicate named imports from the same module', () => {
      const content = `
import { Logger, Logger } from '@nestjs/common';

class Foo {}
`;
      const result = validateTypeScriptEdit('src/foo.ts', content);
      expect(result).not.toBeNull();
      expect(result).toContain('Logger');
    });

    it('returns null for non-TS files (.js, .json)', () => {
      expect(validateTypeScriptEdit('src/foo.js', 'class Foo { constructor() {} constructor() {} }')).toBeNull();
      expect(validateTypeScriptEdit('data.json', '{ "key": "value" }')).toBeNull();
    });
  });
});

describe('openai implement search and workload', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('builds a case-insensitive, binary-skipping grep that excludes vendor directories', () => {
    const command = buildGrepCommand('Needle', '/repo', '', 50);
    expect(command).toContain('-i -I');
    expect(command).toContain('--exclude-dir=node_modules');
    expect(command).toContain('--exclude-dir=dist');
    expect(command).toContain('--exclude-dir=.git');
    expect(command).toContain('-m 50');
  });

  it('does not count a deleted to-delete file as unvisited work', () => {
    const status = new Map([['orphan.ts', 'deleted']]);
    const workload = computeWorkload(status, ['repo/orphan.ts', 'repo/other.ts'], 'repo', [], new Set());
    expect(workload.unvisited).toEqual(['other.ts']);
  });

  it('continuation prompt asks for the needle case-insensitively across the whole repository', () => {
    const prompt = buildContinuationPrompt({
      unvisited: ['a.ts'], failureCount: 0, failures: [], totalPlanned: 1, passNumber: 2,
      taskBriefParams: {
        ticketKey: 'T-1', repoName: 'repo', repoFiles: ['repo/a.ts'], contextFiles: [], trackedFilePaths: [],
        verificationScripts: [], planSteps: ['step'], planSummary: 'summary', planAction: 'fix',
      } as never,
    });
    expect(prompt).toContain('the needle, case-insensitive, across the whole repository including non-code files');
    expect(prompt).not.toContain('remaining migration patterns');
  });
});
