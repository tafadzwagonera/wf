import { postProcessCodeReview } from '../../review/code-review-post-processing';
import { CODE_REVIEW_POST_PROCESSOR } from './review-injection.tokens';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { CliPresenter } from '../../common/presentation/cli-presenter.service';
import { colors } from '../../common/presentation/theme';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { existsSync } from 'node:fs';
import { buildAnthropicBaseOptions, buildRipgrepCommand, isSubAgentEligible, StageAgentService, buildSanitisedJsonSchema, extractCliResultContent } from './stage-agent.service';
import { AiProviderError, ExecutionError } from '../../common/utils/errors';
import { discoverDirAgentConfigs } from './adapters/discover-dir-agent-configs';
import { buildCodeDelegatedReviewPrompt } from './code-delegation-prompt';
import {
  buildReviewPrompt,
  headlessPipelineInstruction,
  planChangePrinciple,
  planDelegationOutputCheck,
  planFileListingInstructions,
  planStepPrinciples,
  planSubAgentGuidance,
  resolutionHistoryGuidance,
  resumedReviewDelegationReminder,
  reviewScopeRule,
} from './prompt-fragments';
import { z } from 'zod';
import { restoreEnv, withEnv } from '../../common/testing/env';
import { createMockDesignSystem, createMockRepoConventions } from '../../common/testing/repo-conventions';
import { Agent } from '@openai/agents';
import { DEFAULT_OPENAI_MECHANICAL_MODEL } from '../../common/constants';
import { planModelOutputSchema } from '../../common/types/ai.schema';
import { batchSummarySchema } from '../../common/types/batch-summary.schema';
import { reviewApprovalResponseJsonSchema, buildResolutionDecisionOutputSchema } from '../../common/types/review.schema';
import * as logFileWriter from '../../common/logger/log-file-writer';

jest.mock('./adapters/claude-cli-runner', () => ({
  assertClaudeCliAvailable: jest.fn(),
  buildClaudeStdinPrompt:
    jest.requireActual<typeof import('./adapters/claude-cli-runner')>('./adapters/claude-cli-runner')
      .buildClaudeStdinPrompt,
  buildCliArgs: jest.fn().mockReturnValue([]),
  spawnCli: jest.fn(),
}));

jest.mock('./adapters/codex-cli-runner', () => ({
  assertCodexCliAvailable: jest.fn(),
  buildCodexCliArgs: jest.fn().mockReturnValue([]),
  spawnCodex: jest.fn(),
}));

const { spawnCli }: { spawnCli: jest.Mock } = jest.requireMock('./adapters/claude-cli-runner');
const { spawnCodex }: { spawnCodex: jest.Mock } = jest.requireMock('./adapters/codex-cli-runner');
const { buildCliArgs }: { buildCliArgs: jest.Mock } = jest.requireMock('./adapters/claude-cli-runner');
const { buildCodexCliArgs }: { buildCodexCliArgs: jest.Mock } = jest.requireMock('./adapters/codex-cli-runner');
const mockDiscoverDirAgentConfigs = discoverDirAgentConfigs as jest.MockedFunction<typeof discoverDirAgentConfigs>;

jest.mock('./adapters/discover-dir-agent-configs', () => ({
  discoverDirAgentConfigs: jest.fn().mockReturnValue([]),
  PROVIDER_CONFIG_FILENAMES: {
    anthropic: 'CLAUDE.md',
    openai: 'AGENTS.md',
    google: 'GEMINI.md',
    deepseek: 'DEEPSEEK.md',
  },
}));

jest.mock('./adapters/load-anthropic-agent-sdk', () => ({
  loadAnthropicAgentSdk: jest.fn(),
}));
const { loadAnthropicAgentSdk: mockLoadAnthropicAgentSdk }: { loadAnthropicAgentSdk: jest.Mock } = jest.requireMock('./adapters/load-anthropic-agent-sdk');

const createStageAgentService = (configService: ConfigService, presenter?: CliPresenter): StageAgentService =>
  new StageAgentService(configService, postProcessCodeReview, presenter);

describe('StageAgentService', () => {
  it('normalizes Claude structured output before shared response parsing', () => {
    expect(extractCliResultContent({ type: 'result', structured_output: { value: 'ok' } })).toEqual({
      result: '{"value":"ok"}', source: 'structured_output',
    });
  });

  it('propagates structured output to Anthropic Agent SDK options', () => {
    const options = buildAnthropicBaseOptions({
      apiKey: 'key', model: 'claude-sonnet-4-6', prompt: 'prompt', systemPrompt: 'sys',
      anthropicContext: '', structuredOutput: { name: 'example', schema: { type: 'object' } },
    }, 'sys');
    expect(options.outputFormat).toEqual({
      type: 'json_schema', name: 'example', schema: { type: 'object' }, strict: true,
    });
  });

  describe('Anthropic Agent SDK edit grants', () => {
    const baseOpts = {
      apiKey: 'key', model: 'claude-sonnet-4-6', prompt: 'prompt', systemPrompt: 'sys', anthropicContext: '',
      repoDir: '/tmp/repo',
    };

    it('keeps stage passes read-only with the tool guard and empty write roots', () => {
      const options = buildAnthropicBaseOptions(baseOpts, 'sys');
      expect(options.canUseTool).toBeDefined();
      expect(options.tools).not.toContain('Edit');
      expect(options.tools).not.toContain('Write');
      expect(options.sandbox.filesystem).toEqual({ allowRead: ['/tmp/repo'], allowWrite: [] });
    });

    it('adds screenshot read directories to the read roots only', () => {
      const options = buildAnthropicBaseOptions({ ...baseOpts, readDirs: ['/designs'] }, 'sys');
      expect(options.sandbox.filesystem).toEqual({ allowRead: ['/tmp/repo', '/designs'], allowWrite: [] });
    });

    it('grants Edit/Write, drops the guard, and widens sandbox roots when allowEdits is set', () => {
      const options = buildAnthropicBaseOptions(
        { ...baseOpts, allowEdits: true, artifactDir: '/wf/proj' }, 'sys'
      );
      expect(options.canUseTool).toBeUndefined();
      expect(options.tools).toEqual(expect.arrayContaining(['Read', 'Edit', 'Write']));
      expect(options.sandbox.filesystem).toEqual({
        allowRead: ['/tmp/repo', '/wf/proj'], allowWrite: ['/tmp/repo', '/wf/proj'],
      });
    });

    it('keeps acceptEdits for shared stage and chat options', () => {
      const options = buildAnthropicBaseOptions({ ...baseOpts, allowEdits: true }, '');
      expect(options.permissionMode).toBe('acceptEdits');
      expect(options).not.toHaveProperty('allowDangerouslySkipPermissions');
    });

    it('ignores allowEdits when repoDir is empty', () => {
      const options = buildAnthropicBaseOptions({ ...baseOpts, repoDir: '', allowEdits: true }, 'sys');
      expect(options.canUseTool).toBeDefined();
      expect(options.tools).toEqual([]);
      expect(options.sandbox.filesystem).toEqual({ allowRead: [], allowWrite: [] });
    });

    it('appends sub-agent tools to the read-only toolset when allowSubAgents is set', () => {
      const options = buildAnthropicBaseOptions({ ...baseOpts, allowSubAgents: true }, 'sys');
      expect(options.tools).toEqual(['Read', 'Glob', 'Grep', 'Bash', 'Task', 'Agent']);
      expect(options.allowedTools).toEqual(options.tools);
      expect(options.canUseTool).toBeDefined();
    });

    it('defines the read-only haiku wf-investigator agent when allowSubAgents is set', () => {
      const options = buildAnthropicBaseOptions({ ...baseOpts, allowSubAgents: true }, 'sys');
      expect(options.agents?.['wf-investigator']).toMatchObject({ model: 'haiku', tools: ['Read', 'Glob', 'Grep'] });
    });

    it('omits agents when sub-agents are not allowed', () => {
      expect(buildAnthropicBaseOptions(baseOpts, 'sys')).not.toHaveProperty('agents');
    });

    it('omits sub-agent tools by default', () => {
      const options = buildAnthropicBaseOptions(baseOpts, 'sys');
      expect(options.tools).not.toContain('Task');
      expect(options.tools).not.toContain('Agent');
    });

    it('ignores allowSubAgents when repoDir is empty', () => {
      const options = buildAnthropicBaseOptions({ ...baseOpts, repoDir: '', allowSubAgents: true }, 'sys');
      expect(options.tools).toEqual([]);
    });
  });

  it('normalizes OpenAI Agent SDK structured output without forcing a temperature', async () => {
    const service = createStageAgentService(createConfigService());
    const build = (service as unknown as {
      buildOpenAiStageAgent: (options: Record<string, unknown>) => Promise<{
        agent: { outputType: unknown; modelSettings: { temperature?: number } };
      }>;
    }).buildOpenAiStageAgent;
    const result = await build.call(service, {
      stage: 'plan', systemPrompt: 'sys', apiKey: 'key',
      structuredOutput: {
        name: 'example',
        schema: {
          $schema: 'schema',
          type: 'object',
          properties: { value: { type: 'string' } },
        },
      },
    });
    expect(result.agent.outputType).toEqual({
      type: 'json_schema',
      name: 'example',
      schema: {
        type: 'object',
        properties: { value: { anyOf: [{ type: 'string' }, { type: 'null' }] } },
        required: ['value'],
      },
      strict: true,
    });
    expect(result.agent.modelSettings.temperature).toBeUndefined();
  });

  describe('OpenAI Agent SDK stage output contract', () => {
    type StructuredOutputType = { type: string; name: string; strict: boolean; schema: { required?: string[] } };
    type BuiltAgent = { outputType?: StructuredOutputType | string };

    const buildAgent = async (stage: string): Promise<BuiltAgent> => {
      const service = createStageAgentService(createConfigService());
      const build = (service as unknown as {
        buildOpenAiStageAgent: (options: Record<string, unknown>) => Promise<{ agent: BuiltAgent }>;
      }).buildOpenAiStageAgent;
      return (await build.call(service, { stage, systemPrompt: 'sys', apiKey: 'key' })).agent;
    };

    it.each([
      ['review', 'suggestions'],
      ['plan', 'steps'],
      ['generate', 'title'],
    ])('enforces the %s stage schema as strict structured output when none is given', async (stage, field) => {
      const { outputType } = await buildAgent(stage);
      expect(outputType).toMatchObject({ type: 'json_schema', name: `${stage}_response`, strict: true });
      expect((outputType as StructuredOutputType).schema.required).toContain(field);
    });

    it('leaves a stage without a response schema on free text output', async () => {
      expect((await buildAgent('implement')).outputType).toBe('text');
    });
  });

  describe('OpenAI stage investigator tool', () => {
    const stageReadOnlyToolNames = ['read_file', 'list_files', 'search_files', 'run_readonly_command'];

    const buildToolNames = async (stage: string, repoDir?: string): Promise<string[]> => {
      const service = createStageAgentService(createConfigService());
      const build = (service as unknown as {
        buildOpenAiStageAgent: (options: Record<string, unknown>) => Promise<{
          agent: { tools: Array<{ name: string }> };
        }>;
      }).buildOpenAiStageAgent;
      const result = await build.call(service, { stage, systemPrompt: 'sys', apiKey: 'key', repoDir });
      return result.agent.tools.map(t => t.name);
    };

    it('adds Task after the read-only tools for review with a repoDir', async () => {
      expect(await buildToolNames('review', '/tmp/repo')).toEqual([...stageReadOnlyToolNames, 'Task']);
    });

    it('adds Task for plan with a repoDir', async () => {
      expect(await buildToolNames('plan', '/tmp/repo')).toContain('Task');
    });

    it.each(['generate', 'implement'])('omits Task for %s with a repoDir', async stage => {
      expect(await buildToolNames(stage, '/tmp/repo')).toEqual(stageReadOnlyToolNames);
    });

    it('omits Task for review when delegation is code', async () => {
      const service = createStageAgentService(createConfigService());
      const build = (service as unknown as {
        buildOpenAiStageAgent: (options: Record<string, unknown>) => Promise<{
          agent: { tools: Array<{ name: string }> };
        }>;
      }).buildOpenAiStageAgent;

      const { agent } = await build.call(service, {
        stage: 'review', systemPrompt: 'sys', apiKey: 'key', repoDir: '/tmp/repo', delegation: 'code',
      });

      expect(agent.tools.map(t => t.name)).toEqual(stageReadOnlyToolNames);
    });

    it('gives review no tools without a repoDir', async () => {
      expect(await buildToolNames('review')).toEqual([]);
    });

    it('builds the investigator tool with the cheap OpenAI model, not the stage model', async () => {
      const asTool = jest.spyOn(Agent.prototype, 'asTool');
      await buildToolNames('review', '/tmp/repo');
      const investigators = asTool.mock.contexts.filter(agent => agent.name === 'wf investigator sub-agent');
      expect(investigators).toHaveLength(1);
      expect(investigators[0].model).toBe(DEFAULT_OPENAI_MECHANICAL_MODEL);
      asTool.mockRestore();
    });

    it('requires description and prompt in the Task tool parameters', async () => {
      const service = createStageAgentService(createConfigService());
      const build = (service as unknown as {
        buildOpenAiStageAgent: (options: Record<string, unknown>) => Promise<{
          agent: { tools: Array<{ name: string; parameters: { required?: string[] } }> };
        }>;
      }).buildOpenAiStageAgent;
      const { agent } = await build.call(service, {
        stage: 'review', systemPrompt: 'sys', apiKey: 'key', repoDir: '/tmp/repo',
      });
      const taskTool = agent.tools.find(t => t.name === 'Task');
      expect([...(taskTool?.parameters.required ?? [])].sort()).toEqual(['description', 'prompt']);
    });
  });

  describe('OpenAI stage tool activity narration', () => {
    const brief = 'Trace callers of refund().\nCite file:line evidence only.';
    const report = 'refund() is called from src/api.js:12 behind an admin flag.';

    const toolCalled = (callId: string, name: string, args: Record<string, unknown>) => ({
      type: 'run_item_stream_event',
      name: 'tool_called',
      item: { type: 'tool_call_item', rawItem: { type: 'function_call', callId, name, arguments: JSON.stringify(args) } },
    });

    const toolOutput = (callId: string, name: string, output: unknown) => ({
      type: 'run_item_stream_event',
      name: 'tool_output',
      item: { type: 'tool_call_output_item', rawItem: { type: 'function_call_result', callId, name }, output },
    });

    let appendSpy: jest.SpyInstance;

    const runNarration = async (events: unknown[], withProgress = true): Promise<string[][]> => {
      async function* stream() {
        for (const event of events) yield event;
      }
      const fakeRunner = {
        run: jest.fn().mockResolvedValue(Object.assign(stream(), { finalOutput: 'done', error: undefined })),
      };
      const service = createStageAgentService(createConfigService());
      const onProgress = jest.fn();
      await (service as any).processOpenAiStageResult(
        {}, fakeRunner, { repoDir: '/tmp/repo' }, 'input', 16, withProgress ? onProgress : undefined
      );
      expect(fakeRunner.run).toHaveBeenCalledTimes(1);
      return onProgress.mock.calls;
    };

    const subAgentLogs = (): string[][] =>
      appendSpy.mock.calls.filter(call => call[2] === 'sub-agent');

    beforeEach(() => {
      appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('logs the full sub-agent brief and report for Task tool calls instead of narrating them', async () => {
      const calls = await runNarration([
        toolCalled('c1', 'Task', { description: 'Trace callers', prompt: brief }),
        toolOutput('c1', 'Task', report),
      ]);
      expect(calls).toEqual([
        ['  [openai-agent] Running: Task(Trace callers)'],
        ['  [openai-agent] Tool completed: Task'],
      ]);
      expect(subAgentLogs()).toEqual([
        ['INFO', `  [openai-agent] Sub-agent brief (Trace callers):\n${brief}`, 'sub-agent'],
        ['INFO', `  [openai-agent] Sub-agent report (Trace callers):\n${report}`, 'sub-agent'],
      ]);
    });

    it('logs the brief and report when no progress callback is supplied', async () => {
      await runNarration([
        toolCalled('c1', 'Task', { description: 'Trace callers', prompt: brief }),
        toolOutput('c1', 'Task', report),
      ], false);
      expect(subAgentLogs()).toEqual([
        ['INFO', `  [openai-agent] Sub-agent brief (Trace callers):\n${brief}`, 'sub-agent'],
        ['INFO', `  [openai-agent] Sub-agent report (Trace callers):\n${report}`, 'sub-agent'],
      ]);
    });

    it('logs no brief or report for ordinary tools or un-briefed call ids', async () => {
      const calls = await runNarration([
        toolCalled('c2', 'read_file', { path: 'src/a.ts' }),
        toolOutput('c2', 'read_file', 'contents'),
        toolOutput('c9', 'Task', report),
      ]);
      expect(calls).toEqual([
        ['  [openai-agent] Running: read_file(src/a.ts)'],
        ['  [openai-agent] Tool completed: read_file'],
        ['  [openai-agent] Tool completed: Task'],
      ]);
      expect(subAgentLogs()).toEqual([]);
    });

    it('counts only completed briefed Task calls and ignores ordinary or un-briefed tools', async () => {
      const onSubAgentDispatches = jest.fn();
      const events = [
        toolCalled('c1', 'Task', { description: 'Trace callers', prompt: brief }),
        toolCalled('c2', 'read_file', { path: 'src/a.ts' }),
        toolOutput('c2', 'read_file', 'contents'),
        toolOutput('c9', 'Task', report),
        toolOutput('c1', 'Task', report),
      ];
      const fakeRunner = {
        run: jest.fn().mockResolvedValue(Object.assign(
          (async function* () { yield* events; })(), { finalOutput: 'done', error: undefined }
        )),
      };
      const service = createStageAgentService(createConfigService());

      await (service as any).processOpenAiStageResult(
        {}, fakeRunner, { repoDir: '/tmp/repo' }, 'input', 16, undefined, { onSubAgentDispatches }
      );

      expect(fakeRunner.run).toHaveBeenCalledTimes(1);
      expect(onSubAgentDispatches).toHaveBeenCalledWith(1);
    });

    const runOutstandingCase = async (
      extraEvents: unknown[], expectedOutstanding: number, expectedDispatches: number
    ) => {
      const onSubAgentDispatches = jest.fn();
      const onOutstandingSubAgents = jest.fn();
      const events = [
        toolCalled('c1', 'Task', { description: 'A', prompt: brief }),
        toolCalled('c2', 'Task', { description: 'B', prompt: brief }),
        toolOutput('c1', 'Task', report),
        ...extraEvents,
      ];
      const fakeRunner = {
        run: jest.fn().mockResolvedValue(Object.assign(
          (async function* () { yield* events; })(), { finalOutput: 'done', error: undefined }
        )),
      };
      const service = createStageAgentService(createConfigService());

      await (service as any).processOpenAiStageResult(
        {}, fakeRunner, { repoDir: '/tmp/repo' }, 'input', 16, undefined,
        { onSubAgentDispatches, onOutstandingSubAgents }
      );

      expect(fakeRunner.run).toHaveBeenCalledTimes(1);
      expect(fakeRunner.run.mock.calls[0][1]).toBe('input');
      expect(onOutstandingSubAgents).toHaveBeenCalledTimes(1);
      expect(onOutstandingSubAgents.mock.calls[0][0]).toBe(expectedOutstanding);
      expect(onSubAgentDispatches).toHaveBeenCalledTimes(1);
      expect(onSubAgentDispatches.mock.calls[0][0]).toBe(expectedDispatches);
    };

    it('reports sub-agents still awaiting a result through onOutstandingSubAgents', async () => {
      await runOutstandingCase([], 1, 1);
    });

    it('reports zero outstanding sub-agents once every briefed Task has reported', async () => {
      await runOutstandingCase([toolOutput('c2', 'Task', report)], 0, 2);
    });

    it('serializes a non-string Task output as JSON in the logged sub-agent report', async () => {
      await runNarration([
        toolCalled('c1', 'Task', { description: 'Trace callers', prompt: 'brief' }),
        toolOutput('c1', 'Task', { ok: true }),
      ]);
      expect(subAgentLogs().at(-1)).toEqual(['INFO', '  [openai-agent] Sub-agent report (Trace callers):\n{"ok":true}', 'sub-agent']);
    });

    it('logs no brief or report when the Task arguments are not valid JSON', async () => {
      const unparsableCall = {
        type: 'run_item_stream_event',
        name: 'tool_called',
        item: {
          type: 'tool_call_item',
          rawItem: { type: 'function_call', callId: 'c1', name: 'Task', arguments: 'not-json' },
        },
      };
      const lines = (await runNarration([unparsableCall, toolOutput('c1', 'Task', report)])).map(call => call[0]);
      expect(lines).toContain('  [openai-agent] Running: Task()');
      expect(subAgentLogs()).toEqual([]);
    });

    it('logs an empty string as JSON when a briefed Task call has no output', async () => {
      await runNarration([
        toolCalled('c1', 'Task', { description: 'Trace callers', prompt: 'brief' }),
        toolOutput('c1', 'Task', undefined),
      ]);
      expect(subAgentLogs().at(-1)).toEqual(['INFO', '  [openai-agent] Sub-agent report (Trace callers):\n""', 'sub-agent']);
    });
  });

  it('throws config error when OpenAI Agent SDK receives array-root schema', async () => {
    const service = createStageAgentService(createConfigService());
    const build = (service as unknown as {
      buildOpenAiStageAgent: (options: Record<string, unknown>) => Promise<void>;
    }).buildOpenAiStageAgent;

    await expect(
      build.call(service, {
        stage: 'plan',
        systemPrompt: 'sys',
        apiKey: 'key',
        structuredOutput: { name: 'example', schema: [] as unknown as Record<string, unknown> },
      })
    ).rejects.toMatchObject({ category: 'config' });
  });

  it('normalizes structuredOutput schema in Codex stage by stripping $schema', () => {
    const service = createStageAgentService(createCodexConfigService());
    const resolveCodexStageJsonSchema = (service as unknown as {
      resolveCodexStageJsonSchema: (params: Record<string, unknown>) => string | undefined;
    }).resolveCodexStageJsonSchema;

    const result = resolveCodexStageJsonSchema.call(service, {
      stage: 'plan',
      structuredOutput: {
        name: 'example',
        schema: { $schema: 'schema', type: 'object', properties: { x: { type: 'string' } } },
      },
    });

    expect(result).toBeDefined();
    expect(JSON.parse(result as string)).toEqual({
      type: 'object',
      properties: { x: { anyOf: [{ type: 'string' }, { type: 'null' }] } },
      required: ['x'],
    });
  });

  it('throws config error when Codex stage receives array-root schema', () => {
    const service = createStageAgentService(createCodexConfigService());
    const resolveCodexStageJsonSchema = (service as unknown as {
      resolveCodexStageJsonSchema: (params: Record<string, unknown>) => string | undefined;
    }).resolveCodexStageJsonSchema;

    expect(() =>
      resolveCodexStageJsonSchema.call(service, {
        stage: 'plan',
        structuredOutput: { schema: [] as unknown as Record<string, unknown> },
      })
    ).toThrow(expect.objectContaining({ category: 'config' }));
  });

  const createConfigService = (): ConfigService =>
    ({
      get: jest.fn((key: string, defaultValue?: unknown) => {
        const values: Record<string, unknown> = {
          'stages.plan.backend': 'agent',
          'stages.plan.provider': 'openai',
          'stages.plan.model': 'gpt-5.4',
          'stages.review.backend': 'agent',
          'stages.review.provider': 'openai',
          'stages.review.model': 'gpt-5.4',
          'stages.generate.backend': 'agent',
          'stages.generate.provider': 'openai',
          'stages.generate.model': 'gpt-5.4',
          'ai.provider': 'openai',
          'ai.model': 'gpt-5.4',
        };

        return key in values ? values[key] : defaultValue;
      }),
    }) as unknown as ConfigService;

  const createCodexConfigService = (): ConfigService =>
    ({
      get: jest.fn((key: string, defaultValue?: unknown) => {
        const values: Record<string, unknown> = {
          'stages.plan.backend': 'cli',
          'stages.plan.provider': 'openai',
          'stages.plan.model': 'gpt-5.4-mini',
          'ai.provider': 'openai',
          'ai.model': 'gpt-5.4-mini',
        };

        return key in values ? values[key] : defaultValue;
      }),
    }) as unknown as ConfigService;

  const createCodexReviewConfigService = (): ConfigService =>
    ({
      get: jest.fn((key: string, defaultValue?: unknown) => {
        const values: Record<string, unknown> = {
          'stages.review.backend': 'cli',
          'stages.review.provider': 'openai',
          'stages.review.model': 'gpt-5.4-mini',
          'ai.provider': 'openai',
          'ai.model': 'gpt-5.4-mini',
        };

        return key in values ? values[key] : defaultValue;
      }),
    }) as unknown as ConfigService;

  const createCodexImplementConfigService = (): ConfigService =>
    ({
      get: jest.fn((key: string, defaultValue?: unknown) => {
        const values: Record<string, unknown> = {
          'stages.implement.backend': 'cli',
          'stages.implement.provider': 'openai',
          'stages.implement.model': 'gpt-5.6-luna',
          'ai.provider': 'openai',
          'ai.model': 'gpt-5.6-luna',
        };

        return key in values ? values[key] : defaultValue;
      }),
    }) as unknown as ConfigService;

  const createClaudeCliReviewConfigService = (): ConfigService =>
    ({
      get: jest.fn((key: string, defaultValue?: unknown) => {
        const values: Record<string, unknown> = {
          'stages.review.backend': 'cli',
          'stages.review.provider': 'anthropic',
          'stages.review.model': 'claude-sonnet-4-5-20250514',
          'ai.provider': 'anthropic',
          'ai.model': 'claude-sonnet-4-5-20250514',
        };

        return key in values ? values[key] : defaultValue;
      }),
    }) as unknown as ConfigService;

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('raises an AiProviderError with provider metadata when the plan response is blank', async () => {
    const service = createStageAgentService(createConfigService());
    (
      service as unknown as {
        runStagePrompt: jest.Mock;
      }
    ).runStagePrompt = jest.fn().mockResolvedValue({ content: '  ' });

    await expect(
      service.generatePlan({
        action: 'fix',
        issueContent: 'Fix callback handling',
      })
    ).rejects.toMatchObject({
      message: 'AI provider returned an empty plan response',
      details: expect.objectContaining({
        provider: 'openai',
        model: 'gpt-5.4',
      }),
    });
  });

  it('raises an AiProviderError with provider metadata when generated content is blank', async () => {
    const service = createStageAgentService(createConfigService());
    (
      service as unknown as {
        runStagePrompt: jest.Mock;
      }
    ).runStagePrompt = jest.fn().mockResolvedValue({ content: '' });

    await expect(service.generateFromPrompt('Summarise this diff')).rejects.toMatchObject({
      message: 'AI provider returned an empty generated content response',
      details: expect.objectContaining({
        provider: 'openai',
        model: 'gpt-5.4',
      }),
    });
  });

  it('raises an AiProviderError with provider metadata when an OpenAI chat turn is blank', async () => {
    const service = createStageAgentService(createConfigService());
    (
      service as unknown as {
        resolveStageBackend: jest.Mock;
        resolveStageProvider: jest.Mock;
        openAiChatTurn: jest.Mock;
      }
    ).resolveStageBackend = jest.fn().mockReturnValue('agent');
    (
      service as unknown as {
        resolveStageProvider: jest.Mock;
        resolveStageBackend: jest.Mock;
        openAiChatTurn: jest.Mock;
      }
    ).resolveStageProvider = jest.fn().mockReturnValue('openai');
    (
      service as unknown as {
        resolveStageProvider: jest.Mock;
        resolveStageBackend: jest.Mock;
        openAiChatTurn: jest.Mock;
      }
    ).openAiChatTurn = jest.fn().mockResolvedValue({
      content: ' ',
      session: { provider: 'openai' },
    });

    await expect(
      service.chatTurn({
        stage: 'review',
        userMessage: 'Why is this failing?',
        systemPrompt: 'Help',
      })
    ).rejects.toMatchObject({
      message: 'AI provider returned an empty chat response',
      details: expect.objectContaining({
        provider: 'openai',
        model: 'gpt-5.4',
      }),
    });
  });

  it('ignores a model-supplied estimatedComplexity and computes it from plan size and risk severity', async () => {
    const service = createStageAgentService(createConfigService());
    (service as unknown as { runStagePrompt: jest.Mock }).runStagePrompt = jest.fn().mockResolvedValue({
      content: JSON.stringify({
        action: 'fix',
        summary: 'Small change with a dangerous risk',
        steps: ['step 1'],
        estimatedComplexity: 'low',
        affectedFiles: ['repo/src/a.ts'],
        risks: [{ description: 'Touches a shared module', severity: 'high' }],
      }),
    });

    const result = await service.generatePlan({ action: 'fix', issueContent: 'Fix callback handling' });

    expect(result.plan.estimatedComplexity).toBe('high');
  });

  it('forwards the resume id to runStagePrompt when generating a plan', async () => {
    const service = createStageAgentService(createConfigService());
    const mockRunStagePrompt = jest.fn().mockResolvedValue({
      content: JSON.stringify({
        action: 'fix', summary: 'Fix it', steps: ['step 1'], estimatedComplexity: 'low', affectedFiles: [], risks: [],
      }),
    });
    (service as unknown as { runStagePrompt: jest.Mock }).runStagePrompt = mockRunStagePrompt;

    await service.generatePlan({
      action: 'fix', issueContent: 'Fix callback handling', resumeProviderSessionId: 'review-session',
    });

    expect(mockRunStagePrompt).toHaveBeenCalledTimes(1);
    const runOptions = mockRunStagePrompt.mock.calls[0][0];
    expect(runOptions.resumeProviderSessionId).toBe('review-session');
    expect(runOptions).not.toHaveProperty('forkSession');
  });

  it('forwards onProgress callback to runStagePrompt when generating a plan', async () => {
    const service = createStageAgentService(createConfigService());
    const mockRunStagePrompt = jest.fn().mockResolvedValue({
      content: JSON.stringify({
        action: 'fix',
        summary: 'Fix it',
        steps: ['step 1'],
        estimatedComplexity: 'low',
        affectedFiles: [],
        risks: [],
      }),
    });
    (service as unknown as { runStagePrompt: jest.Mock }).runStagePrompt = mockRunStagePrompt;

    const onProgress = jest.fn();
    await service.generatePlan({
      action: 'fix',
      issueContent: 'Fix callback handling',
      onProgress,
    });

    expect(mockRunStagePrompt).toHaveBeenCalledWith(expect.objectContaining({ onProgress }));
  });

  describe('plan design screenshots', () => {
    const createMockPlanResponse = () => ({
      content: JSON.stringify({
        action: 'fix', summary: 'Fix it', steps: ['step 1'], estimatedComplexity: 'low', affectedFiles: [], risks: [],
      }),
    });
    const screenshotPathsHeading = 'Design screenshots (accessible via filesystem)';

    it('passes context repositories to the plan prompt', async () => {
      const service = createStageAgentService(createConfigService());
      const mockRunStagePrompt = jest.fn().mockResolvedValue(createMockPlanResponse());
      (service as unknown as { runStagePrompt: jest.Mock }).runStagePrompt = mockRunStagePrompt;
      const context = { contextRepoDirs: ['/tmp/repo-b', '/tmp/repo-c'] };

      await service.generatePlan({ action: 'fix', issueContent: 'Fix callback', ...context });

      expect(mockRunStagePrompt).toHaveBeenCalledTimes(1);
      expect(mockRunStagePrompt.mock.calls[0][0]).toEqual(
        expect.objectContaining({ readDirs: context.contextRepoDirs })
      );
    });

    it.each([
      ['SDK', createConfigService],
      ['CLI', createClaudeCliReviewConfigService],
      ['Codex', createCodexConfigService],
    ])('passes path and mediaType screenshots to the stage run on the %s backend', async (_name, createConfig) => {
      const service = createStageAgentService(createConfig());
      const mockRunStagePrompt = jest.fn().mockResolvedValue(createMockPlanResponse());
      (service as unknown as { runStagePrompt: jest.Mock }).runStagePrompt = mockRunStagePrompt;

      await service.generatePlan({
        action: 'fix', issueContent: 'Fix header', uiDesignScreenshots: ['/abs/a.png', '/abs/b.JPG', '/abs/c.webp'],
      });

      expect(mockRunStagePrompt).toHaveBeenCalledTimes(1);
      const call = mockRunStagePrompt.mock.calls[0][0];
      expect(call.screenshots).toEqual([
        { path: '/abs/a.png', mediaType: 'image/png', base64: '' },
        { path: '/abs/b.JPG', mediaType: 'image/jpeg', base64: '' },
        { path: '/abs/c.webp', mediaType: 'image/webp', base64: '' },
      ]);
      expect(call.prompt).not.toContain(screenshotPathsHeading);
    });

    it('appends the screenshot paths section exactly once when dispatching to the SDK backend', async () => {
      const service = createStageAgentService(createConfigService());
      const mockRunOpenAi = jest.fn().mockResolvedValue(createMockPlanResponse().content);
      (service as unknown as { runOpenAiStagePrompt: jest.Mock }).runOpenAiStagePrompt = mockRunOpenAi;

      await service.generatePlan({
        action: 'fix', issueContent: 'Fix header', uiDesignScreenshots: ['/abs/a.png'],
      }).catch(() => undefined);

      const prompt: string = mockRunOpenAi.mock.calls[0][0].prompt;
      expect(prompt.split(screenshotPathsHeading)).toHaveLength(2);
    });

    it('omits screenshots when none are provided', async () => {
      const service = createStageAgentService(createConfigService());
      const mockRunStagePrompt = jest.fn().mockResolvedValue(createMockPlanResponse());
      (service as unknown as { runStagePrompt: jest.Mock }).runStagePrompt = mockRunStagePrompt;

      const withEmpty = await service.generatePlan({
        action: 'fix', issueContent: 'Fix header', uiDesignScreenshots: [],
      });
      const withoutField = await service.generatePlan({ action: 'fix', issueContent: 'Fix header' });

      expect(mockRunStagePrompt).toHaveBeenCalledTimes(2);
      expect(mockRunStagePrompt.mock.calls[0][0]).not.toHaveProperty('screenshots');
      expect(mockRunStagePrompt.mock.calls[0][0].prompt).toBe(mockRunStagePrompt.mock.calls[1][0].prompt);
      expect({ ...withEmpty.plan, timestamp: undefined }).toEqual({ ...withoutField.plan, timestamp: undefined });
      expect(withEmpty.plan.summary).toBe('Fix it');
    });
  });

  describe('runApprovalPrompt stage and overrides', () => {
    it('runs the review stage with the given overrides and returns the reply content', async () => {
      const service = createStageAgentService(createConfigService());
      const runCliStagePrompt = jest.fn().mockResolvedValue({ content: 'approval-reply' });
      Object.assign(service as unknown as Record<string, unknown>, { runCliStagePrompt });

      const result = await service.runApprovalPrompt({
        prompt: 'decide', systemPrompt: 'sys', repoDir: '/repo',
        backendOverride: 'cli', providerOverride: 'anthropic', modelOverride: 'claude-haiku-4-5-20251001',
      });

      expect(result).toEqual({ content: 'approval-reply' });
      expect(runCliStagePrompt).toHaveBeenCalledTimes(1);
      expect(runCliStagePrompt.mock.calls[0][0]).toMatchObject({
        stage: 'review', modelOverride: 'claude-haiku-4-5-20251001', repoDir: '/repo', prompt: 'decide',
      });
      expect(runCliStagePrompt.mock.calls[0][0]).toMatchObject({ providerOverride: 'anthropic', backendOverride: 'cli' });
    });
  });

  describe('runResolutionDecisionPrompt stage and overrides', () => {
    it('runs the review stage with the given overrides and returns the reply content', async () => {
      const service = createStageAgentService(createConfigService());
      const runCliStagePrompt = jest.fn().mockResolvedValue({ content: 'resolution-reply' });
      Object.assign(service as unknown as Record<string, unknown>, { runCliStagePrompt });

      const result = await service.runResolutionDecisionPrompt({
        prompt: 'decide', systemPrompt: 'sys', repoDir: '/repo',
        backendOverride: 'cli', providerOverride: 'anthropic', modelOverride: 'claude-haiku-4-5-20251001',
      });

      expect(result).toEqual({ content: 'resolution-reply' });
      expect(runCliStagePrompt).toHaveBeenCalledTimes(1);
      expect(runCliStagePrompt.mock.calls[0][0]).toMatchObject({
        stage: 'review', modelOverride: 'claude-haiku-4-5-20251001', repoDir: '/repo', prompt: 'decide',
      });
      expect(runCliStagePrompt.mock.calls[0][0]).toMatchObject({ providerOverride: 'anthropic', backendOverride: 'cli' });
    });
  });

  describe('runScreenshotPrompt backend and provider overrides', () => {
    const screenshots = [{ path: '/designs/a.png', mediaType: 'image/png' as const, base64: '' }];
    const structuredOutput = { name: 'design_conformance', schema: { type: 'object' } };
    const stubDispatch = (service: StageAgentService) => {
      const stubs = {
        runCliStagePrompt: jest.fn().mockResolvedValue({ content: 'claude-cli' }),
        runCodexCliStagePrompt: jest.fn().mockResolvedValue({ content: 'codex-cli' }),
        runAnthropicStagePrompt: jest.fn().mockResolvedValue({ content: 'anthropic-agent' }),
        runOpenAiStagePrompt: jest.fn().mockResolvedValue('openai-agent'),
      };
      Object.assign(service as unknown as Record<string, unknown>, stubs);
      return stubs;
    };
    const run = (service: StageAgentService, overrides: Record<string, unknown>) =>
      service.runScreenshotPrompt({
        prompt: 'compare', systemPrompt: 'sys', screenshots, structuredOutput, repoDir: '/repo', ...overrides,
      });

    it('runs the Claude CLI for backend cli with provider anthropic and passes the model and screenshots', async () => {
      const service = createStageAgentService(createConfigService());
      const stubs = stubDispatch(service);

      const result = await run(service, {
        backendOverride: 'cli', providerOverride: 'anthropic', modelOverride: 'claude-haiku-4-5-20251001',
      });

      expect(result.content).toBe('claude-cli');
      expect(stubs.runCodexCliStagePrompt).not.toHaveBeenCalled();
      const params = stubs.runCliStagePrompt.mock.calls[0][0];
      expect(params).toMatchObject({
        stage: 'implement', modelOverride: 'claude-haiku-4-5-20251001', screenshots, repoDir: '/repo',
      });
    });

    it('runs Codex CLI for backend cli with provider openai', async () => {
      const service = createStageAgentService(createConfigService());
      const stubs = stubDispatch(service);

      const result = await run(service, {
        backendOverride: 'cli', providerOverride: 'openai', modelOverride: 'gpt-5.6-luna',
      });

      expect(result.content).toBe('codex-cli');
      expect(stubs.runCliStagePrompt).not.toHaveBeenCalled();
      expect(stubs.runCodexCliStagePrompt.mock.calls[0][0]).toMatchObject({ modelOverride: 'gpt-5.6-luna' });
    });

    it('runs the Anthropic agent for backend agent and appends the screenshot paths once', async () => {
      const service = createStageAgentService(createConfigService());
      const stubs = stubDispatch(service);

      const result = await run(service, {
        backendOverride: 'agent', providerOverride: 'anthropic', modelOverride: 'claude-haiku-4-5-20251001',
      });

      expect(result.content).toBe('anthropic-agent');
      const prompt: string = stubs.runAnthropicStagePrompt.mock.calls[0][0].prompt;
      expect(prompt.split('Design screenshots (accessible via filesystem)')).toHaveLength(2);
      expect(prompt).toContain('- /designs/a.png');
    });

    it('rejects the OpenAI agent backend inside the service itself', async () => {
      const service = createStageAgentService(createConfigService());
      const stubs = stubDispatch(service);

      await expect(run(service, {
        backendOverride: 'agent', providerOverride: 'openai', modelOverride: 'gpt-5.6-luna',
      })).rejects.toThrow('OpenAI agent backend cannot read screenshots');
      expect(stubs.runOpenAiStagePrompt).not.toHaveBeenCalled();
    });

    it('logs the screenshot directories it grants read access to, once per unique directory', () => {
      const service = createStageAgentService(createConfigService());
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
      const shots = [
        { path: '/designs/a.png', mediaType: 'image/png' as const, base64: '' },
        { path: '/designs/b.png', mediaType: 'image/png' as const, base64: '' },
        { path: '/other/c.png', mediaType: 'image/png' as const, base64: '' },
      ];
      const resolveDirs = (service as unknown as {
        resolveScreenshotReadDirs: (s: unknown) => string[];
      }).resolveScreenshotReadDirs.bind(service);

      expect(resolveDirs(shots)).toEqual(['/designs', '/other']);
      expect(resolveDirs([])).toEqual([]);
      const lines = logSpy.mock.calls.map(call => String(call[0]));
      expect(lines.filter(line => line.includes('Granting read access to design screenshot directories: /designs, /other'))).toHaveLength(1);
    });

    it('does not fall back to another model when a provider override reports the model unavailable', async () => {
      const service = createStageAgentService(createConfigService());
      const stubs = stubDispatch(service);
      stubs.runCliStagePrompt.mockRejectedValue(new Error('model_not_found: unknown model'));

      await expect(run(service, {
        backendOverride: 'cli', providerOverride: 'anthropic', modelOverride: 'nope',
      })).rejects.toThrow();
      expect(stubs.runCliStagePrompt).toHaveBeenCalledTimes(1);
    });
  });

  it('includes the prompt-quality rules when generating a plan', async () => {
    const service = createStageAgentService(createConfigService());
    const mockRunStagePrompt = jest.fn().mockResolvedValue({
      content: JSON.stringify({
        action: 'fix',
        summary: 'Fix it',
        steps: ['step 1'],
        estimatedComplexity: 'low',
        affectedFiles: [],
        risks: [],
      }),
    });
    (service as unknown as { runStagePrompt: jest.Mock }).runStagePrompt = mockRunStagePrompt;

    await service.generatePlan({
      action: 'fix',
      issueContent: 'Fix callback handling',
      affectedRepositories: ['repo-a'],
      testInfra: {
        primary: 'node',
        ecosystems: [
          {
            ecosystem: 'node',
            nodeVersionMajor: 22,
            hasNodeTest: true,
            frameworks: ['jest'],
            scripts: { test: 'jest' },
            allScriptNames: ['test'],
            testPatterns: {
              fileSuffix: '.spec',
              mockPrefix: 'mock',
              mockFactoryPrefix: 'createMock',
              describeStyle: 'flat',
              helperPaths: ['src/test/helpers.ts'],
              mockCleanup: { namespace: 'jest', method: 'restoreAllMocks' },
              diSetupPattern: 'testing-module',
              errorHandlerExits: true,
            },
          },
        ],
      },
    });

    expect(mockRunStagePrompt).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: expect.stringContaining('Be explicit about before and after'),
      })
    );
    expect(mockRunStagePrompt).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: expect.stringContaining(
          'shell-safe'
        ),
      })
    );
    expect(mockRunStagePrompt).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: expect.stringContaining(
          'Trace impact across the codebase'
        ),
      })
    );
    expect(mockRunStagePrompt).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: expect.stringContaining('Return ONLY a valid JSON object. Reference:'),
      })
    );
    expect(mockRunStagePrompt).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: expect.stringContaining('When an optional field has no value, omit it from the JSON entirely. Do not use null.'),
      })
    );
    expect(mockRunStagePrompt).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: expect.stringContaining('Prefer re-running generators over manually patching'),
      })
    );
    expect(mockRunStagePrompt).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: expect.stringContaining('Keep mock setup concrete'),
      })
    );
    expect(mockRunStagePrompt).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: expect.stringContaining('Cross-check consistency'),
      })
    );
    expect(mockRunStagePrompt).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: expect.stringContaining('Surface hidden gaps'),
      })
    );
  });

  describe('plan JSON validation', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('rejects a plan payload that passes JSON parsing but fails planModelOutputSchema', async () => {
      const service = createStageAgentService(createConfigService());
      const mockRunStagePrompt = jest.fn().mockResolvedValue({
        content: JSON.stringify({
          action: 'fix',
          summary: 'Invalid plan',
          steps: ['Step 1'],
          risks: [{ description: 'x', severity: 'urgent' }],
        }),
        sessionId: undefined,
      });
      (service as unknown as { runStagePrompt: jest.Mock }).runStagePrompt = mockRunStagePrompt;

      await expect(
        service.generatePlan({
          action: 'fix',
          issueContent: 'Fix callback handling',
        })
      ).rejects.toMatchObject({
        message: expect.stringContaining('Failed to parse resolution plan from agent response'),
      });
      expect(mockRunStagePrompt).toHaveBeenCalledTimes(1);
    });
  });

  it('adds retry feedback only when a prior plan attempt was rejected', async () => {
    const service = createStageAgentService(createConfigService());
    const mockRunStagePrompt = jest.fn().mockResolvedValue({
      content: JSON.stringify({
        action: 'fix',
        summary: 'Retry plan',
        steps: ['Rename AuthService to AuthSessionService in repo-a/src/auth.ts.'],
        estimatedComplexity: 'low',
        affectedFiles: ['repo-a/src/auth.ts'],
        affectedRepositories: ['repo-a'],
      }),
    });
    (service as unknown as { runStagePrompt: jest.Mock }).runStagePrompt = mockRunStagePrompt;

    await service.generatePlan({
      action: 'fix',
      issueContent: 'Fix callback handling',
      affectedRepositories: ['repo-a'],
      planQualityFeedback: ['[rename-target-required] Step 1 must name the replacement target.'],
    });

    const prompt = mockRunStagePrompt.mock.calls[0]?.[0]?.prompt as string;
    expect(prompt).toContain('Previous plan attempt was rejected for these exact reasons:');
    expect(prompt).toContain('[rename-target-required] Step 1 must name the replacement target.');
  });

  it('omits retry feedback when no prior plan rejection exists', async () => {
    const service = createStageAgentService(createConfigService());
    const mockRunStagePrompt = jest.fn().mockResolvedValue({
      content: JSON.stringify({
        action: 'fix',
        summary: 'Fresh plan',
        steps: ['Inspect auth flow.'],
        estimatedComplexity: 'low',
        affectedFiles: ['repo-a/src/auth.ts'],
        affectedRepositories: ['repo-a'],
      }),
    });
    (service as unknown as { runStagePrompt: jest.Mock }).runStagePrompt = mockRunStagePrompt;

    await service.generatePlan({
      action: 'fix',
      issueContent: 'Fix callback handling',
      affectedRepositories: ['repo-a'],
    });

    const prompt = mockRunStagePrompt.mock.calls[0]?.[0]?.prompt as string;
    expect(prompt).not.toContain('Previous plan attempt was rejected for these exact reasons:');
  });

  it('lists captured Figma links and defers exact values to the figma skills', async () => {
    const service = createStageAgentService(createConfigService());
    const mockRunStagePrompt = jest.fn().mockResolvedValue({
      content: JSON.stringify({
        action: 'fix', summary: 'Fix it', steps: ['step 1'],
        estimatedComplexity: 'low', affectedFiles: [], risks: [],
      }),
    });
    (service as unknown as { runStagePrompt: jest.Mock }).runStagePrompt = mockRunStagePrompt;

    await service.generatePlan({
      action: 'fix',
      issueContent: 'Style the card',
      figmaLinks: ['https://figma.com/design/abc123/Card'],
    });

    const prompt = mockRunStagePrompt.mock.calls[0]?.[0]?.prompt as string;
    expect(prompt).toContain('Figma reference(s) captured for this ticket:');
    expect(prompt).toContain('https://figma.com/design/abc123/Card');
    expect(prompt).toContain('Do not write any plan step that fetches Figma data');
  });

  it('warns when no Figma link was captured for a repo with a detected design system', async () => {
    const service = createStageAgentService(createConfigService());
    const mockRunStagePrompt = jest.fn().mockResolvedValue({
      content: JSON.stringify({
        action: 'fix', summary: 'Fix it', steps: ['step 1'],
        estimatedComplexity: 'low', affectedFiles: [], risks: [],
      }),
    });
    (service as unknown as { runStagePrompt: jest.Mock }).runStagePrompt = mockRunStagePrompt;

    await service.generatePlan({
      action: 'fix',
      issueContent: 'Style the card',
      conventions: createMockRepoConventions({
        designSystem: createMockDesignSystem({ framework: 'vue', componentLibrary: 'nuxt-ui', hasUiEnvironment: true }),
      }),
    });

    expect(mockRunStagePrompt).toHaveBeenCalledTimes(1);
    const prompt = mockRunStagePrompt.mock.calls[0]?.[0]?.prompt as string;
    expect(prompt).toContain('No Figma reference was found for this ticket.');
  });

  it('warns when no Figma link was captured and only a workspace package has a UI environment', async () => {
    const service = createStageAgentService(createConfigService());
    const mockRunStagePrompt = jest.fn().mockResolvedValue({
      content: JSON.stringify({
        action: 'fix', summary: 'Fix it', steps: ['step 1'],
        estimatedComplexity: 'low', affectedFiles: [], risks: [],
      }),
    });
    (service as unknown as { runStagePrompt: jest.Mock }).runStagePrompt = mockRunStagePrompt;

    await service.generatePlan({
      action: 'fix',
      issueContent: 'Style the card',
      conventions: createMockRepoConventions({
        workspacePackages: [{
          name: '@app/fe',
          dir: '/r/packages/fe',
          frameworks: ['Nuxt'],
          keyDependencies: [],
          designSystem: createMockDesignSystem({ framework: 'vue', hasUiEnvironment: true }),
          linter: null,
          formatter: null,
        }],
      }),
    });

    expect(mockRunStagePrompt).toHaveBeenCalledTimes(1);
    const prompt = mockRunStagePrompt.mock.calls[0]?.[0]?.prompt as string;
    expect(prompt).toContain('No Figma reference was found for this ticket.');
  });

  it('omits the Figma notice when the root design system has no UI environment', async () => {
    const service = createStageAgentService(createConfigService());
    const mockRunStagePrompt = jest.fn().mockResolvedValue({
      content: JSON.stringify({
        action: 'fix', summary: 'Fix it', steps: ['step 1'],
        estimatedComplexity: 'low', affectedFiles: [], risks: [],
      }),
    });
    (service as unknown as { runStagePrompt: jest.Mock }).runStagePrompt = mockRunStagePrompt;

    await service.generatePlan({
      action: 'fix',
      issueContent: 'Style the card',
      conventions: createMockRepoConventions({
        designSystem: createMockDesignSystem({ framework: null, hasUiEnvironment: false }),
      }),
    });

    expect(mockRunStagePrompt).toHaveBeenCalledTimes(1);
    const prompt = mockRunStagePrompt.mock.calls[0]?.[0]?.prompt as string;
    expect(prompt).not.toContain('Figma reference');
  });

  it('omits the Figma section entirely when there are no links and no detected design system', async () => {
    const service = createStageAgentService(createConfigService());
    const mockRunStagePrompt = jest.fn().mockResolvedValue({
      content: JSON.stringify({
        action: 'fix', summary: 'Fix it', steps: ['step 1'],
        estimatedComplexity: 'low', affectedFiles: [], risks: [],
      }),
    });
    (service as unknown as { runStagePrompt: jest.Mock }).runStagePrompt = mockRunStagePrompt;

    await service.generatePlan({ action: 'fix', issueContent: 'Fix a backend timeout' });

    const prompt = mockRunStagePrompt.mock.calls[0]?.[0]?.prompt as string;
    expect(prompt).not.toContain('Figma reference');
  });

  it('omits Design system section for a non-UI-relevant ticket even when conventions include a design system', async () => {
    const service = createStageAgentService(createConfigService());
    const mockRunStagePrompt = jest.fn().mockResolvedValue({
      content: JSON.stringify({
        action: 'fix', summary: 'Fix it', steps: ['step 1'],
        estimatedComplexity: 'low', affectedFiles: [], risks: [],
      }),
    });
    (service as unknown as { runStagePrompt: jest.Mock }).runStagePrompt = mockRunStagePrompt;

    await service.generatePlan({
      action: 'fix',
      issueContent: 'Fix a database connection timeout in the auth service',
      conventions: {
        language: 'typescript',
        namingPattern: 'kebab-case',
        frameworks: [],
        importStyle: 'esm',
        folderStructure: [],
        keyDependencies: ['nuxt-ui'],
        errorHandlingPaths: [],
        gitHooks: [],
        designSystem: { framework: 'vue', componentLibrary: 'nuxt-ui', interactionPatterns: [] },
      } as any,
    });

    const prompt = mockRunStagePrompt.mock.calls[0]?.[0]?.prompt as string;
    expect(prompt).not.toContain('Design system:');
    expect(prompt).not.toContain('- Known UI interaction patterns');
  });

  it('includes Design system section for a UI-relevant ticket when conventions include a design system', async () => {
    const service = createStageAgentService(createConfigService());
    const mockRunStagePrompt = jest.fn().mockResolvedValue({
      content: JSON.stringify({
        action: 'fix', summary: 'Fix it', steps: ['step 1'],
        estimatedComplexity: 'low', affectedFiles: [], risks: [],
      }),
    });
    (service as unknown as { runStagePrompt: jest.Mock }).runStagePrompt = mockRunStagePrompt;

    await service.generatePlan({
      action: 'fix',
      issueContent: 'Fix the card component layout on mobile',
      conventions: {
        language: 'typescript',
        namingPattern: 'kebab-case',
        frameworks: [],
        importStyle: 'esm',
        folderStructure: [],
        keyDependencies: ['nuxt-ui'],
        errorHandlingPaths: [],
        gitHooks: [],
        designSystem: { framework: 'vue', componentLibrary: 'nuxt-ui', interactionPatterns: [] },
      } as any,
    });

    const prompt = mockRunStagePrompt.mock.calls[0]?.[0]?.prompt as string;
    expect(prompt).toContain('Design system:');
  });

  it('places the no-null instruction after the plan example block', async () => {
    const service = createStageAgentService(createConfigService());
    const mockRunStagePrompt = jest.fn().mockResolvedValue({
      content: JSON.stringify({
        action: 'fix',
        summary: 'Fix it',
        steps: ['step 1'],
        estimatedComplexity: 'low',
        affectedFiles: [],
        risks: [],
      }),
    });
    (service as unknown as { runStagePrompt: jest.Mock }).runStagePrompt = mockRunStagePrompt;

    await service.generatePlan({
      action: 'fix',
      issueContent: 'Fix callback handling',
      affectedRepositories: ['repo-a'],
    });

    const prompt = mockRunStagePrompt.mock.calls[0]?.[0]?.prompt as string;

    expect(prompt).toContain(
      'Return ONLY a valid JSON object. Reference:\n{"action":"fix","summary":"Extract shared auth guard into a reusable middleware.'
    );
    expect(prompt).toContain('When an optional field has no value, omit it from the JSON entirely. Do not use null.');
    expect(prompt.indexOf('When an optional field has no value, omit it from the JSON entirely. Do not use null.')).toBeLessThan(
      prompt.indexOf('Minify the JSON')
    );
  });

  it('includes planSubAgentGuidance before the plan example block', async () => {
    const service = createStageAgentService(createConfigService());
    const mockRunStagePrompt = jest.fn().mockResolvedValue({
      content: JSON.stringify({
        action: 'fix', summary: 'Fix it', steps: ['step 1'], estimatedComplexity: 'low', affectedFiles: [], risks: [],
      }),
    });
    (service as unknown as { runStagePrompt: jest.Mock }).runStagePrompt = mockRunStagePrompt;

    await service.generatePlan({ action: 'fix', issueContent: 'Fix callback handling', affectedRepositories: ['repo-a'] });

    const prompt = mockRunStagePrompt.mock.calls[0]?.[0]?.prompt as string;
    expect(prompt).toContain(planSubAgentGuidance);
    expect(prompt.indexOf(planSubAgentGuidance)).toBeLessThan(
      prompt.indexOf('Return ONLY a valid JSON object. Reference:')
    );
  });

  it('repeats the delegation check after the guidance and right before the plan example block', async () => {
    const service = createStageAgentService(createConfigService());
    const mockRunStagePrompt = jest.fn().mockResolvedValue({
      content: JSON.stringify({
        action: 'fix', summary: 'Fix it', steps: ['step 1'], estimatedComplexity: 'low', affectedFiles: [], risks: [],
      }),
    });
    (service as unknown as { runStagePrompt: jest.Mock }).runStagePrompt = mockRunStagePrompt;

    await service.generatePlan({ action: 'fix', issueContent: 'Fix callback handling', affectedRepositories: ['repo-a'] });

    const prompt = mockRunStagePrompt.mock.calls[0]?.[0]?.prompt as string;
    const checkIndex = prompt.indexOf(planDelegationOutputCheck);
    expect(checkIndex).toBeGreaterThan(prompt.indexOf(planSubAgentGuidance));
    expect(prompt.slice(checkIndex + planDelegationOutputCheck.length).trimStart())
      .toMatch(/^Return ONLY a valid JSON object\. Reference:/);
  });

  it('puts the artefact-reading sub-agent step for the resolution history into the plan prompt', async () => {
    const service = createStageAgentService(createConfigService());
    const mockRunStagePrompt = jest.fn().mockResolvedValue({
      content: JSON.stringify({
        action: 'fix', summary: 'Fix it', steps: ['step 1'], estimatedComplexity: 'low', affectedFiles: [], risks: [],
      }),
    });
    (service as unknown as { runStagePrompt: jest.Mock }).runStagePrompt = mockRunStagePrompt;
    const resolutionHistory = {
      repeatedIssues: [{ severity: 'warning' as const, message: 'Unused import left behind', file: 'src/a.ts' }],
    };

    await service.generatePlan({ action: 'fix', issueContent: 'Fix callback handling', resolutionHistory });

    const prompt = mockRunStagePrompt.mock.calls[0]?.[0]?.prompt as string;
    expect(mockRunStagePrompt).toHaveBeenCalledTimes(1);
    expect(prompt).toContain(resolutionHistoryGuidance(resolutionHistory, { hasSubAgentTool: true }));
  });

  it('uses a test-first plan example that parses against planModelOutputSchema', async () => {
    const service = createStageAgentService(createConfigService());
    const mockRunStagePrompt = jest.fn().mockResolvedValue({
      content: JSON.stringify({
        action: 'fix', summary: 'Fix it', steps: ['step 1'], estimatedComplexity: 'low', affectedFiles: [], risks: [],
      }),
    });
    (service as unknown as { runStagePrompt: jest.Mock }).runStagePrompt = mockRunStagePrompt;

    await service.generatePlan({ action: 'fix', issueContent: 'Fix callback handling', affectedRepositories: ['repo-a'] });

    const prompt = mockRunStagePrompt.mock.calls[0]?.[0]?.prompt as string;
    const exampleLine = prompt.split('Return ONLY a valid JSON object. Reference:\n')[1].split('\n')[0];
    const example = planModelOutputSchema.parse(JSON.parse(exampleLine));
    expect(example.steps).toHaveLength(3);
    expect(example.steps[0].description).toMatch(/failing spec/i);
    expect(example.steps[1].intent).toMatch(/declares SharedAuthGuard/);
    expect(example.risks?.[0]?.risk).toBe(0.4);
    expect(example.risks?.[0]?.evidence?.[0]?.line).toBe(12);
    expect(prompt).toContain('"risk" (0 to 1 probability');
    expect(prompt).toContain('start the risk\'s "description" with `Unverified assumption:`');
    expect(prompt).toContain('do not pre-discount severity by risk');
  });

  it('includes prior plan context in the generated plan prompt when provided', async () => {
    const service = createStageAgentService(createConfigService());
    const mockRunStagePrompt = jest.fn().mockResolvedValue({
      content: JSON.stringify({
        action: 'fix',
        summary: 'Fix it',
        steps: ['step 1'],
        estimatedComplexity: 'low',
        affectedFiles: [],
        risks: [],
      }),
    });
    (service as unknown as { runStagePrompt: jest.Mock }).runStagePrompt = mockRunStagePrompt;

    await service.generatePlan({
      action: 'fix',
      issueContent: 'Fix callback handling',
      affectedRepositories: ['repo-a'],
      priorPlans: {
        repoName: 'repo-a',
        plans: [
          {
            title: 'Fix pricing timeout',
            summary: 'Fix pricing timeout',
            filename: '2026-07-01-abc123-fix-plan.json',
            artifactPath: '/fake/.wf/repo-a/jira/2026-07-01-abc123-fix-plan.json',
            keywords: ['PricingService'],
            steps: ['Inspect PricingService'],
            action: 'fix',
            estimatedComplexity: 'medium',
            ticketKey: 'PROJ-123',
          },
        ],
      },
    });

    expect(mockRunStagePrompt).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: expect.stringContaining('Related prior plans (repo-a):'),
      })
    );
  });

  it('omits node-specific shell-safety guidance when generating a non-node plan', async () => {
    const service = createStageAgentService(createConfigService());
    const mockRunStagePrompt = jest.fn().mockResolvedValue({
      content: JSON.stringify({
        action: 'fix',
        summary: 'Fix it',
        steps: ['step 1'],
        estimatedComplexity: 'low',
        affectedFiles: [],
        risks: [],
      }),
    });
    (service as unknown as { runStagePrompt: jest.Mock }).runStagePrompt = mockRunStagePrompt;

    await service.generatePlan({
      action: 'fix',
      issueContent: 'Fix terraform validation guidance',
      affectedRepositories: ['repo-a'],
      testInfra: {
        primary: 'terraform',
        ecosystems: [
          {
            ecosystem: 'terraform',
            hasTfFiles: true,
            hasBackendConfig: false,
          },
        ],
      },
    });

    const prompt = mockRunStagePrompt.mock.calls[0]?.[0]?.prompt;
    expect(prompt).not.toContain(
      'Verification commands MUST be shell-safe by construction. For inline `node -e`, prefer'
    );
  });

  it('forwards onProgress callback to runStagePrompt when generating from prompt', async () => {
    const service = createStageAgentService(createConfigService());
    const mockRunStagePrompt = jest.fn().mockResolvedValue({ content: 'Generated content' });
    (service as unknown as { runStagePrompt: jest.Mock }).runStagePrompt = mockRunStagePrompt;

    const onProgress = jest.fn();
    await service.generateFromPrompt('Summarise this', onProgress);

    expect(mockRunStagePrompt).toHaveBeenCalledWith(expect.objectContaining({ onProgress }));
  });

  it('does not pass onProgress when not provided', async () => {
    const service = createStageAgentService(createConfigService());
    const mockRunStagePrompt = jest.fn().mockResolvedValue({ content: 'Generated content' });
    (service as unknown as { runStagePrompt: jest.Mock }).runStagePrompt = mockRunStagePrompt;

    await service.generateFromPrompt('Summarise this');

    expect(mockRunStagePrompt).toHaveBeenCalledWith(expect.objectContaining({ onProgress: undefined }));
  });

  describe('provider session ID logging', () => {
    const createCliConfigService = (): ConfigService =>
      ({
        get: jest.fn((key: string, defaultValue?: unknown) => {
          const values: Record<string, unknown> = {
            'stages.plan.backend': 'cli',
            'stages.plan.provider': 'anthropic',
            'stages.plan.model': 'claude-sonnet-4-5-20250514',
            'ai.provider': 'anthropic',
            'ai.model': 'claude-sonnet-4-5-20250514',
          };
          return key in values ? values[key] : defaultValue;
        }),
      }) as unknown as ConfigService;

    it('applies the constructor-injected post-processor to the parsed review', () => {
      const postProcessor = jest.fn(postProcessCodeReview);
      const service = new StageAgentService(createCliConfigService(), postProcessor);
      const diff = '+const a = 1;';
      const validReviewJson = JSON.stringify({
        summary: 'Looks good',
        issues: [],
        suggestions: [],
        approved: true,
        traceProvenance: 'unavailable',
      });

      const review = (service as any).parseAndProcessReview(diff, validReviewJson);

      expect(postProcessor).toHaveBeenCalledTimes(1);
      expect(postProcessor.mock.calls[0][1]).toBe(diff);
      expect(review).toEqual(postProcessor.mock.results[0].value.review);
    });

    beforeEach(() => {
      spawnCli.mockClear();
    });

    it('passes the resume id from generatePlan to the CLI runner arguments', async () => {
      const validResult = JSON.stringify({
        action: 'fix', summary: 'Test', steps: ['Step 1'], estimatedComplexity: 'low', affectedFiles: [], risks: [],
      });
      async function* fakeSpawn() {
        yield { type: 'result', subtype: 'success', result: validResult, session_id: 'review-session' };
      }
      buildCliArgs.mockClear();
      spawnCli.mockReturnValue(fakeSpawn());
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const service = createStageAgentService(createCliConfigService());
      await service.generatePlan({
        action: 'fix', issueContent: 'Fix it', resumeProviderSessionId: 'review-session',
      });

      expect(buildCliArgs).toHaveBeenCalled();
      expect(buildCliArgs.mock.calls[0][0]).toMatchObject({ sessionId: 'review-session' });
      expect(buildCliArgs.mock.calls[0][0].forkSession).toBeUndefined();
    });

    it('logs provider session ID when CLI backend returns one', async () => {
      const sessionId = 'sess_abc123';
      const validResult = JSON.stringify({ action: 'fix', summary: 'Test', steps: ['Step 1'], estimatedComplexity: 'low' });
      async function* fakeSpawn() {
        yield { type: 'result', subtype: 'success', result: validResult, session_id: sessionId };
      }
      spawnCli.mockReturnValue(fakeSpawn());

      const service = createStageAgentService(createCliConfigService());
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

      const runner = (service as any).runCliStagePrompt.bind(service);
      await runner({ stage: 'plan', prompt: 'test', systemPrompt: 'sys' });

      const sessionLogs = logSpy.mock.calls.filter(call => String(call[0]).includes('Provider session:'));
      expect(sessionLogs.length).toBeGreaterThanOrEqual(1);
      expect(String(sessionLogs[0][0])).toContain(sessionId);

      logSpy.mockRestore();
    });

    it('prints the provider session line through the injected presenter', async () => {
      const sessionId = 'sess_x';
      const validResult = JSON.stringify({ action: 'fix', summary: 'Test', steps: ['Step 1'], estimatedComplexity: 'low' });
      async function* fakeSpawn() {
        yield { type: 'result', subtype: 'success', result: validResult, session_id: sessionId };
      }
      spawnCli.mockReturnValue(fakeSpawn());
      const mockPresenter = { agentLine: jest.fn(), accent: jest.fn(), note: jest.fn() };
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

      const service = createStageAgentService(createCliConfigService(), mockPresenter as unknown as CliPresenter);
      await (service as any).runCliStagePrompt({ stage: 'plan', prompt: 'test', systemPrompt: 'sys' });

      expect(mockPresenter.agentLine).toHaveBeenCalledWith('claude-cli', `Provider session: ${sessionId}`, 'muted');
      expect(logSpy).not.toHaveBeenCalled();
      logSpy.mockRestore();
    });

    it('receives the presenter through NestJS dependency injection', async () => {
      const mockPresenter = { agentLine: jest.fn(), accent: jest.fn(), note: jest.fn() };
      const module = await Test.createTestingModule({
        providers: [
          StageAgentService,
          { provide: ConfigService, useValue: createCliConfigService() },
          { provide: CliPresenter, useValue: mockPresenter },
          { provide: CODE_REVIEW_POST_PROCESSOR, useValue: postProcessCodeReview },
        ],
      }).compile();

      expect(Reflect.get(module.get(StageAgentService), 'presenter')).toBe(mockPresenter);
    });

    it('prints the provider session line in the same gray as other progress lines', async () => {
      const sessionId = 'sess_gray123';
      const validResult = JSON.stringify({ action: 'fix', summary: 'Test', steps: ['Step 1'], estimatedComplexity: 'low' });
      async function* fakeSpawn() {
        yield { type: 'result', subtype: 'success', result: validResult, session_id: sessionId };
      }
      spawnCli.mockReturnValue(fakeSpawn());

      const service = createStageAgentService(createCliConfigService());
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

      const runner = (service as any).runCliStagePrompt.bind(service);
      await runner({ stage: 'plan', prompt: 'test', systemPrompt: 'sys' });

      const sessionLine = logSpy.mock.calls.map(call => String(call[0])).find(line => line.includes('Provider session:'));
      expect(sessionLine).toBe(colors.gray(`  [claude-cli] Provider session: ${sessionId}`));

      logSpy.mockRestore();
    });

    it('does not log provider session when sessionId is undefined', async () => {
      const validResult = JSON.stringify({ action: 'fix', summary: 'Test', steps: ['Step 1'], estimatedComplexity: 'low' });
      async function* fakeSpawn() {
        yield { type: 'result', subtype: 'success', result: validResult };
      }
      spawnCli.mockReturnValue(fakeSpawn());

      const service = createStageAgentService(createCliConfigService());
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

      const runner = (service as any).runCliStagePrompt.bind(service);
      await runner({ stage: 'plan', prompt: 'test', systemPrompt: 'sys' });

      const sessionLogs = logSpy.mock.calls.filter(call => String(call[0]).includes('Provider session:'));
      expect(sessionLogs).toHaveLength(0);

      logSpy.mockRestore();
    });

    it('uses the minified JSON retry prompt after a blank first pass', async () => {
      const validResult = JSON.stringify({ action: 'fix', summary: 'Test', steps: ['Step 1'], estimatedComplexity: 'low' });
      async function* firstPass() {
        yield { type: 'assistant', message: { content: [] }, session_id: 'sess_abc123' };
      }
      async function* secondPass() {
        yield { type: 'result', subtype: 'success', result: validResult, session_id: 'sess_abc123' };
      }
      buildCliArgs.mockClear();
      spawnCli.mockImplementationOnce(firstPass).mockImplementationOnce(secondPass);

      const service = createStageAgentService(createCliConfigService());
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

      const runner = (service as any).runCliStagePrompt.bind(service);
      await runner({ stage: 'plan', prompt: 'test', systemPrompt: 'sys' });

      expect(buildCliArgs).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          prompt:
            'Your previous response did not include a usable result. Please output ONLY a valid JSON object matching the JSON schema provided in the original instructions. Do not include commentary or markdown — IMPORTANT: raw, minified JSON only (no unnecessary whitespace or newlines). JSON string values must not contain literal newline characters — use \\n for line breaks within strings.',
          sessionId: 'sess_abc123',
        })
      );

      logSpy.mockRestore();
    });

    it('rejects assistant_text and retries without terminal noise', async () => {
      const validResult = JSON.stringify({ action: 'fix', summary: 'Test', steps: ['Step 1'], estimatedComplexity: 'low' });
      async function* firstPass() {
        yield { type: 'assistant', message: { content: [{ type: 'text', text: 'Let me think about this...' }] }, session_id: 'sess_abc123' };
      }
      async function* secondPass() {
        yield { type: 'result', subtype: 'success', result: validResult, session_id: 'sess_abc123' };
      }
      spawnCli.mockImplementationOnce(firstPass).mockImplementationOnce(secondPass);

      const service = createStageAgentService(createCliConfigService());
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

      const runner = (service as any).runCliStagePrompt.bind(service);
      const result = await runner({ stage: 'plan', prompt: 'test', systemPrompt: 'sys' });

      expect(result).toMatchObject({ content: validResult });
      const demotedLogs = logSpy.mock.calls.filter(call => String(call[0]).includes('assistant_text demoted'));
      expect(demotedLogs).toHaveLength(0);
      expect(spawnCli).toHaveBeenCalledTimes(2);

      logSpy.mockRestore();
    });

    it('terminates after stall threshold with consecutive assistant_text passes', async () => {
      async function* firstPass() {
        yield { type: 'assistant', message: { content: [{ type: 'text', text: 'Still thinking...' }] }, session_id: 'sess_abc123' };
      }
      async function* secondPass() {
        yield { type: 'assistant', message: { content: [{ type: 'text', text: 'Still thinking...' }] }, session_id: 'sess_abc123' };
      }
      spawnCli.mockImplementationOnce(firstPass).mockImplementationOnce(secondPass);

      const service = createStageAgentService(createCliConfigService());
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const runner = (service as any).runCliStagePrompt.bind(service);
      await expect(runner({ stage: 'plan', prompt: 'test', systemPrompt: 'sys' })).rejects.toThrow(/workload not decreasing/);
      expect(spawnCli).toHaveBeenCalledTimes(2);
    });

    it('records each unusable pass and the stall to the log file', async () => {
      const logFileWriter = require('../../common/logger/log-file-writer');
      const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);

      async function* pass() {
        yield { type: 'assistant', message: { content: [{ type: 'text', text: 'thinking...' }] }, session_id: 'sess_log_1' };
      }
      spawnCli.mockImplementationOnce(pass).mockImplementationOnce(pass);

      const service = createStageAgentService(createCliConfigService());
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const runner = (service as any).runCliStagePrompt.bind(service);
      await expect(runner({ stage: 'plan', prompt: 'test', systemPrompt: 'sys' })).rejects.toThrow();

      const lines = appendSpy.mock.calls.map(call => String(call[1]));
      const passLines = lines.filter(line => line.startsWith('cli.pass_unusable'));
      expect(passLines.length).toBeGreaterThanOrEqual(1);
      expect(passLines[0]).toContain('source=assistant_text');
      expect(passLines[0]).toContain('pass=1');

      const stallLine = lines.find(line => line.startsWith('cli.stall'));
      expect(stallLine).toContain('workload not decreasing');
      expect(stallLine).not.toContain('\n');

      appendSpy.mockRestore();
    });

    it('classifies a rate-limited stall as rate-limit and logs cli.rate_limited', async () => {
      const logFileWriter = require('../../common/logger/log-file-writer');
      const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);

      async function* pass() {
        yield { type: 'rate_limit_event', rate_limit_info: { status: 'rejected' }, session_id: 'sess_rl' };
        yield { type: 'assistant', message: { content: [{ type: 'text', text: 'waiting for limit reset...' }] }, session_id: 'sess_rl' };
      }
      spawnCli.mockImplementationOnce(pass).mockImplementationOnce(pass);

      const service = createStageAgentService(createCliConfigService());
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const runner = (service as any).runCliStagePrompt.bind(service);
      await expect(runner({ stage: 'plan', prompt: 'test', systemPrompt: 'sys' })).rejects.toMatchObject({
        category: 'rate-limit',
        message: expect.stringContaining('hit a rate or usage limit'),
      });

      const lines = appendSpy.mock.calls.map(call => String(call[1]));
      expect(lines.find(line => line.startsWith('cli.rate_limited'))).toBeDefined();
      expect(lines.find(line => line.startsWith('cli.stall'))).toBeUndefined();

      appendSpy.mockRestore();
    });

    it('stall error carries pass count and diagnostics in details', async () => {
      async function* pass() {
        yield { type: 'assistant', message: { content: [{ type: 'text', text: 'thinking...' }] }, session_id: 'sess_detail' };
      }
      spawnCli.mockImplementationOnce(pass).mockImplementationOnce(pass);

      const service = createStageAgentService(createCliConfigService());
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const runner = (service as any).runCliStagePrompt.bind(service);
      try {
        await runner({ stage: 'plan', prompt: 'test', systemPrompt: 'sys' });
        throw new Error('should not reach');
      } catch (error: unknown) {
        expect((error as any).details?.passes).toBe(2);
        expect((error as any).details?.sessionId).toBe('sess_detail');
      }
    });

    it('stall error includes sessionId from CLI stream', async () => {
      async function* firstPass() {
        yield { type: 'assistant', message: { content: [{ type: 'text', text: 'thinking...' }] }, session_id: 'sess_stall_123' };
      }
      async function* secondPass() {
        yield { type: 'assistant', message: { content: [{ type: 'text', text: 'thinking...' }] }, session_id: 'sess_stall_123' };
      }
      spawnCli.mockImplementationOnce(firstPass).mockImplementationOnce(secondPass);

      const service = createStageAgentService(createCliConfigService());
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const runner = (service as any).runCliStagePrompt.bind(service);
      try {
        await runner({ stage: 'plan', prompt: 'test', systemPrompt: 'sys' });
        throw new Error('should not reach');
      } catch (error: unknown) {
        expect((error as any).category).toBe('stall');
        expect((error as any).details?.sessionId).toBe('sess_stall_123');
      }
    });

    it('review-stage stall error includes sessionId from the latest pass', async () => {
      async function* firstPass() {
        yield { type: 'assistant', message: { content: [{ type: 'text', text: 'thinking...' }] }, session_id: 'sess_review_stall' };
      }
      async function* secondPass() {
        yield { type: 'assistant', message: { content: [{ type: 'text', text: 'still thinking...' }] }, session_id: 'sess_review_stall_2' };
      }
      spawnCli.mockImplementationOnce(firstPass).mockImplementationOnce(secondPass);

      const service = createStageAgentService(createClaudeCliReviewConfigService());
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const runner = (service as any).runCliStagePrompt.bind(service);
      try {
        await runner({ stage: 'review', prompt: 'review prompt', systemPrompt: 'sys' });
        throw new Error('should not reach');
      } catch (error: unknown) {
        expect((error as any).category).toBe('stall');
        expect((error as any).details?.sessionId).toBe('sess_review_stall_2');
      }
    });

    it('accepts structured_output on pass 1 without retry', async () => {
      const validStructuredOutput = { action: 'fix', summary: 'Test', steps: ['Step 1'], estimatedComplexity: 'low' };
      async function* fakeSpawn() {
        yield { type: 'result', subtype: 'success', structured_output: validStructuredOutput, session_id: 'sess_abc123' };
      }
      spawnCli.mockReturnValue(fakeSpawn());

      const service = createStageAgentService(createCliConfigService());
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

      const runner = (service as any).runCliStagePrompt.bind(service);
      const result = await runner({ stage: 'plan', prompt: 'test', systemPrompt: 'sys' });

      expect(result).toMatchObject({ content: JSON.stringify(validStructuredOutput) });
      expect(spawnCli).toHaveBeenCalledTimes(1);

      logSpy.mockRestore();
    });

    it('logs a successful pass as cli.pass_outcome at DEBUG with no cli.pass_unusable line', async () => {
      const logFileWriterModule = require('../../common/logger/log-file-writer');
      const appendSpy = jest.spyOn(logFileWriterModule, 'appendToLogFile').mockImplementation(() => undefined);
      const validResult = JSON.stringify({ action: 'fix', summary: 'Test', steps: ['Step 1'], estimatedComplexity: 'low' });
      async function* fakeSpawn() {
        yield { type: 'result', subtype: 'success', result: validResult, session_id: 'sess_pass_level' };
      }
      spawnCli.mockReturnValue(fakeSpawn());

      const service = createStageAgentService(createCliConfigService());
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const runner = (service as any).runCliStagePrompt.bind(service);
      await runner({ stage: 'plan', prompt: 'test', systemPrompt: 'sys' });

      const passCalls = appendSpy.mock.calls.filter(call => String(call[1]).startsWith('cli.pass_'));
      expect(passCalls.length).toBeGreaterThanOrEqual(1);
      expect(passCalls.every(call => call[0] === 'DEBUG' && String(call[1]).startsWith('cli.pass_outcome'))).toBe(true);

      appendSpy.mockRestore();
      jest.restoreAllMocks();
    });

    it('accepts result on pass 1 without retry', async () => {
      const validResult = JSON.stringify({ action: 'fix', summary: 'Test', steps: ['Step 1'], estimatedComplexity: 'low' });
      async function* fakeSpawn() {
        yield { type: 'result', subtype: 'success', result: validResult, session_id: 'sess_abc123' };
      }
      spawnCli.mockReturnValue(fakeSpawn());

      const service = createStageAgentService(createCliConfigService());
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

      const runner = (service as any).runCliStagePrompt.bind(service);
      const result = await runner({ stage: 'plan', prompt: 'test', systemPrompt: 'sys' });

      expect(result).toMatchObject({ content: validResult });
      expect(spawnCli).toHaveBeenCalledTimes(1);

      logSpy.mockRestore();
    });

    it('throws AiProviderError when CLI result has stop_reason max_tokens', async () => {
      async function* fakeSpawn() {
        yield { type: 'result', result: '{"action":"fix"}', stop_reason: 'max_tokens' };
      }
      spawnCli.mockReturnValue(fakeSpawn());

      const service = createStageAgentService(createCliConfigService());
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const runner = (service as any).runCliStagePrompt.bind(service);
      await expect(runner({ stage: 'plan', prompt: 'test', systemPrompt: 'sys' })).rejects.toThrow(
        /reduce prompt\/context size|switch to OpenAI/i
      );
    });

    it('logs when Codex emits multiple agent_message chunks', async () => {
      const validTicket = JSON.stringify({
        title: 'Fix login timeout',
        type: 'bug',
        priority: 'high',
        description: 'The session expires prematurely.',
      });
      async function* fakeSpawn() {
        yield { type: 'thread.started', thread_id: 'tid-123' };
        yield { type: 'item.completed', item: { type: 'agent_message', text: 'first chunk' } };
        yield { type: 'item.completed', item: { type: 'agent_message', text: validTicket } };
      }
      spawnCodex.mockReturnValue(fakeSpawn());

      const service = createStageAgentService(createCodexConfigService());
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

      const runner = (service as any).runCodexCliStagePrompt.bind(service);
      const result = await runner({ stage: 'generate', prompt: 'test', systemPrompt: 'sys' });

      expect(result).toMatchObject({ content: validTicket });
      expect(logSpy.mock.calls.map(call => String(call[0])).join('\n')).toContain('agent_message chunks');
      logSpy.mockRestore();
    });

    it('emits Codex progress lines without extra indentation', async () => {
      const validTicket = JSON.stringify({
        title: 'Fix login timeout',
        type: 'bug',
        priority: 'high',
        description: 'The session expires prematurely.',
      });
      async function* fakeSpawn() {
        yield { type: 'thread.started', thread_id: 'tid-123' };
        yield { type: 'item.started', item: { type: 'command_execution', command: 'yarn build' } };
        yield { type: 'item.completed', item: { type: 'command_execution', command: 'yarn build', exit_code: 0 } };
        yield { type: 'item.completed', item: { type: 'agent_message', text: validTicket } };
      }
      spawnCodex.mockReturnValue(fakeSpawn());

      const service = createStageAgentService(createCodexConfigService());
      const onProgress = jest.fn();
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

      const runner = (service as any).runCodexCliStagePrompt.bind(service);
      await runner({ stage: 'generate', prompt: 'test', systemPrompt: 'sys', onProgress });

      expect(onProgress).toHaveBeenCalledWith('  [codex-cli] Session started: tid-123');
      expect(onProgress).toHaveBeenCalledWith('  [codex-cli] Running: yarn build');
      expect(onProgress).toHaveBeenCalledWith('  [codex-cli] Command completed: yarn build');
      expect(onProgress).toHaveBeenCalledWith(`  [codex-cli] Agent: ${validTicket}`);
      expect(onProgress).toHaveBeenCalledWith(expect.stringMatching(/^\s+\[codex-cli\]/));

      logSpy.mockRestore();
    });

    it('truncates long Codex commands to 80 characters in Running lines', async () => {
      const validTicket = JSON.stringify({
        title: 'Fix login timeout',
        type: 'bug',
        priority: 'high',
        description: 'The session expires prematurely.',
      });
      async function* fakeSpawn() {
        yield { type: 'thread.started', thread_id: 'tid-123' };
        yield { type: 'item.started', item: { type: 'command_execution', command: 'x'.repeat(100) } };
        yield { type: 'item.completed', item: { type: 'command_execution', command: 'x'.repeat(100), exit_code: 0 } };
        yield { type: 'item.completed', item: { type: 'agent_message', text: validTicket } };
      }
      spawnCodex.mockReturnValue(fakeSpawn());

      const service = createStageAgentService(createCodexConfigService());
      const onProgress = jest.fn();
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const runner = (service as any).runCodexCliStagePrompt.bind(service);
      await runner({ stage: 'generate', prompt: 'test', systemPrompt: 'sys', onProgress });

      const calls = onProgress.mock.calls.map(call => call[0]);
      expect(calls).toContain(`  [codex-cli] Running: ${'x'.repeat(77)}...`);
      expect(calls).toContain(`  [codex-cli] Command completed: ${'x'.repeat(77)}...`);

      jest.restoreAllMocks();
    });

    it('reports the Codex thread id through onProviderSessionId as soon as the stream starts', async () => {
      const validTicket = JSON.stringify({
        title: 'Fix login timeout', type: 'bug', priority: 'high', description: 'The session expires prematurely.',
      });
      async function* fakeSpawn() {
        yield { type: 'thread.started', thread_id: 'tid-early' };
        yield { type: 'item.completed', item: { type: 'agent_message', text: validTicket } };
      }
      spawnCodex.mockReturnValue(fakeSpawn());
      jest.spyOn(console, 'log').mockImplementation(() => {});
      const onProviderSessionId = jest.fn();

      const service = createStageAgentService(createCodexConfigService());
      await (service as any).runCodexCliStagePrompt({
        stage: 'generate', prompt: 'test', systemPrompt: 'sys', onProviderSessionId,
      });

      expect(onProviderSessionId).toHaveBeenCalledWith('tid-early');
      jest.restoreAllMocks();
    });

    it('logs the extraction source before the provider session for Codex CLI', async () => {
      const validTicket = JSON.stringify({
        title: 'Fix login timeout', type: 'bug', priority: 'high', description: 'The session expires prematurely.',
      });
      async function* fakeSpawn() {
        yield { type: 'thread.started', thread_id: 'tid-9' };
        yield { type: 'item.completed', item: { type: 'agent_message', text: validTicket } };
      }
      spawnCodex.mockReturnValue(fakeSpawn());
      const mockPresenter = { agentLine: jest.fn(), accent: jest.fn(), note: jest.fn() };
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const service = createStageAgentService(createCodexConfigService(), mockPresenter as unknown as CliPresenter);
      await (service as any).runCodexCliStagePrompt({ stage: 'generate', prompt: 'test', systemPrompt: 'sys' });

      const lines = mockPresenter.agentLine.mock.calls.map(call => call[1]);
      expect(lines).toContain('Result extracted via agent_message (pass 1)');
      expect(lines.indexOf('Result extracted via agent_message (pass 1)')).toBeLessThan(lines.indexOf('Provider session: tid-9'));
      jest.restoreAllMocks();
    });

    it('escapes newlines in Codex agent message text', async () => {
      const validTicket = JSON.stringify({
        title: 'Fix login timeout',
        type: 'bug',
        priority: 'high',
        description: 'Line 1\nLine 2.',
      });
      async function* fakeSpawn() {
        yield { type: 'thread.started', thread_id: 'tid-123' };
        yield { type: 'item.completed', item: { type: 'agent_message', text: validTicket } };
      }
      spawnCodex.mockReturnValue(fakeSpawn());

      const service = createStageAgentService(createCodexConfigService());
      const onProgress = jest.fn();
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const runner = (service as any).runCodexCliStagePrompt.bind(service);
      await runner({ stage: 'generate', prompt: 'test', systemPrompt: 'sys', onProgress });

      const calls = onProgress.mock.calls.map(call => call[0]);
      expect(calls.some((call: string) => call.includes('\\n'))).toBe(true);

      jest.restoreAllMocks();
    });

    it('does not throw when stop_reason is absent', async () => {
      const validResult = JSON.stringify({ action: 'fix', summary: 'Test', steps: ['Step 1'], estimatedComplexity: 'low' });
      async function* fakeSpawn() {
        yield { type: 'result', result: validResult };
      }
      spawnCli.mockReturnValue(fakeSpawn());

      const service = createStageAgentService(createCliConfigService());
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const runner = (service as any).runCliStagePrompt.bind(service);
      const result = await runner({ stage: 'plan', prompt: 'test', systemPrompt: 'sys' });
      expect(result).toMatchObject({ content: validResult });
    });
  });

  describe('review stage fresh-start retry', () => {
    beforeEach(() => {
      spawnCli.mockClear();
      buildCliArgs.mockClear();
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('resumes session on review retry instead of starting fresh', async () => {
      const validReview = JSON.stringify({
        summary: 'ok', issues: [], suggestions: [], approved: true, traceProvenance: 'unavailable',
      });
      async function* firstPass() {
        yield {
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'Let me think...' }] },
          session_id: 'sess_abc',
        };
      }
      async function* secondPass() {
        yield { type: 'result', subtype: 'success', result: validReview, session_id: 'sess_abc' };
      }
      spawnCli
        .mockImplementationOnce(firstPass)
        .mockImplementationOnce(secondPass);

      const service = createStageAgentService(createClaudeCliReviewConfigService());
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

      const runner = (service as any).runCliStagePrompt.bind(service);
      const result = await runner({ stage: 'review', prompt: 'original review prompt', systemPrompt: 'sys' });

      expect(buildCliArgs).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          sessionId: 'sess_abc',
        })
      );
      expect(result).toMatchObject({ content: validReview, sessionId: 'sess_abc' });

      logSpy.mockRestore();
    });

    it('still resumes session on non-review stage retry', async () => {
      const validResult = JSON.stringify({ action: 'fix', summary: 'Test', steps: ['Step 1'], estimatedComplexity: 'low' });
      async function* firstPass() {
        yield {
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'Let me think...' }] },
          session_id: 'sess_abc',
        };
      }
      async function* secondPass() {
        yield { type: 'result', subtype: 'success', result: validResult, session_id: 'sess_abc' };
      }
      spawnCli.mockImplementationOnce(firstPass).mockImplementationOnce(secondPass);

      const createCliConfigService = (): ConfigService =>
        ({
          get: jest.fn((key: string, defaultValue?: unknown) => {
            const values: Record<string, unknown> = {
              'stages.plan.backend': 'cli',
              'stages.plan.provider': 'anthropic',
              'stages.plan.model': 'claude-sonnet-4-5-20250514',
              'ai.provider': 'anthropic',
              'ai.model': 'claude-sonnet-4-5-20250514',
            };
            return key in values ? values[key] : defaultValue;
          }),
        }) as unknown as ConfigService;

      const service = createStageAgentService(createCliConfigService());
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

      const runner = (service as any).runCliStagePrompt.bind(service);
      const result = await runner({ stage: 'plan', prompt: 'original plan prompt', systemPrompt: 'sys' });

      expect(buildCliArgs).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          prompt:
            'Your previous response did not include a usable result. Please output ONLY a valid JSON object matching the JSON schema provided in the original instructions. Do not include commentary or markdown — IMPORTANT: raw, minified JSON only (no unnecessary whitespace or newlines). JSON string values must not contain literal newline characters — use \\n for line breaks within strings.',
          sessionId: 'sess_abc',
        })
      );
      expect(result).toMatchObject({ content: validResult });

      logSpy.mockRestore();
    });

    it('throws stall error after 2 review retry attempts', async () => {
      async function* firstPass() {
        yield {
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'Still thinking...' }] },
          session_id: 'sess_abc',
        };
      }
      async function* secondPass() {
        yield {
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'Still thinking...' }] },
          session_id: undefined,
        };
      }
      spawnCli.mockImplementationOnce(firstPass).mockImplementationOnce(secondPass);

      const service = createStageAgentService(createClaudeCliReviewConfigService());
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const runner = (service as any).runCliStagePrompt.bind(service);
      await expect(
        runner({ stage: 'review', prompt: 'original review prompt', systemPrompt: 'sys' })
      ).rejects.toThrow(/workload not decreasing/);
      expect(spawnCli).toHaveBeenCalledTimes(2);
    });
  });

  it('sets executionMode to cli when review backend is cli', async () => {
    const configService = {
      get: jest.fn((key: string, defaultValue?: unknown) => {
        const values: Record<string, unknown> = {
          'stages.review.backend': 'cli',
          'stages.review.provider': 'openai',
          'stages.review.model': 'gpt-5.4',
          'ai.provider': 'openai',
          'ai.model': 'gpt-5.4',
        };
        return key in values ? values[key] : defaultValue;
      }),
    } as unknown as ConfigService;

    const service = createStageAgentService(configService);
    const mockReviewJson = JSON.stringify({
      summary: 'Looks good',
      issues: [],
      suggestions: [],
      approved: true,
      traceProvenance: 'unavailable',
    });
    (service as unknown as { runStagePrompt: jest.Mock }).runStagePrompt = jest
      .fn()
      .mockResolvedValue({ content: mockReviewJson, sessionId: undefined });

    const { review } = await service.reviewCode('diff --git a/f b/f', []);
    expect(review.executionMode).toBe('cli');
  });

  it('places the JSON minification instruction after the review example block', async () => {
    const service = createStageAgentService(createConfigService());
    const mockReviewJson = JSON.stringify({
      summary: 'Looks good',
      issues: [],
      suggestions: [],
      approved: true,
      traceProvenance: 'unavailable',
    });
    const mockRunStagePrompt = jest.fn().mockResolvedValue({ content: mockReviewJson, sessionId: undefined });
    (service as unknown as { runStagePrompt: jest.Mock }).runStagePrompt = mockRunStagePrompt;

    await service.reviewCode('diff --git a/f b/f', []);

    const prompt = mockRunStagePrompt.mock.calls[0]?.[0]?.prompt as string;

    expect(prompt).toContain('"approved":true}\n\nPrefer an absolute line number.');
    expect(prompt).not.toContain('"approved":true}\nMinify the JSON');
  });

  it('sets executionMode to agent when review backend is agent', async () => {
    const service = createStageAgentService(createConfigService());
    const mockReviewJson = JSON.stringify({
      summary: 'Looks good',
      issues: [],
      suggestions: [],
      approved: true,
      traceProvenance: 'unavailable',
    });
    (service as unknown as { runStagePrompt: jest.Mock }).runStagePrompt = jest
      .fn()
      .mockResolvedValue({ content: mockReviewJson, sessionId: undefined });

    const { review } = await service.reviewCode('diff --git a/f b/f', []);
    expect(review.executionMode).toBe('agent');
  });

  it('enables the review stage when backend is omitted from config', () => {
    const configService = {
      get: jest.fn((key: string, defaultValue?: unknown) => {
        const values: Record<string, unknown> = {
          'stages.review.provider': 'openai',
          'stages.review.model': 'gpt-5.4',
          'ai.provider': 'openai',
          'ai.model': 'gpt-5.4',
        };

        return key in values ? values[key] : defaultValue;
      }),
    } as unknown as ConfigService;

    const service = createStageAgentService(configService);

    expect(service.isEnabledForStage('review')).toBe(true);
  });

  describe('review JSON validation', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('throws AiProviderError when LLM response is missing suggestions field', async () => {
      const configService = createConfigService();
      const service = createStageAgentService(configService);
      const mockReviewJson = JSON.stringify({
        summary: 'Review summary',
        issues: [],
        approved: true,
        // Missing suggestions field
      });
      (service as unknown as { runStagePrompt: jest.Mock }).runStagePrompt = jest
        .fn()
        .mockResolvedValue({ content: mockReviewJson, sessionId: undefined });

      await expect(service.reviewCode('diff --git a/f b/f', [])).rejects.toMatchObject({
        message: expect.stringContaining('Failed to parse code review'),
      });
    });

    it('review parse error includes sessionId in details', async () => {
      spawnCli
        .mockImplementationOnce(async function* () {
          yield { type: 'result', subtype: 'success', result: 'not valid json', session_id: 'sess_review_789' };
        })
        .mockImplementationOnce(async function* () {
          yield { type: 'result', subtype: 'success', result: 'not valid json', session_id: 'sess_review_789' };
        });

      const service = createStageAgentService(createClaudeCliReviewConfigService());
      jest.spyOn(console, 'log').mockImplementation(() => {});

      try {
        await service.reviewCode('diff content', ['guideline'], undefined, undefined, undefined, undefined, undefined);
        throw new Error('should not reach');
      } catch (error: unknown) {
        expect((error as any).category).toBe('parse');
        expect((error as any).details?.sessionId).toBe('sess_review_789');
        expect((error as any).message).toContain('Failed to parse code review from agent response');
        expect((error as any).message).not.toContain('resolution plan');
      }
    });

    it('parses successfully when all required fields are present', async () => {
      const configService = createConfigService();
      const service = createStageAgentService(configService);
      const mockReviewJson = JSON.stringify({
        summary: 'Review complete',
        issues: [],
        suggestions: ['Consider adding tests'],
        approved: true,
        traceProvenance: 'unavailable',
      });
      (service as unknown as { runStagePrompt: jest.Mock }).runStagePrompt = jest
        .fn()
        .mockResolvedValue({ content: mockReviewJson, sessionId: undefined });

      const { review } = await service.reviewCode('diff --git a/f b/f', []);

      expect(review.summary).toBe('Review complete');
      expect(review.suggestions).toEqual(['Consider adding tests']);
      expect(review.approved).toBe(true);
    });
  });

  describe('Codex CLI stage prompt', () => {
    const makeCodexStream = (...messages: object[]) =>
      async function* () {
        for (const m of messages) yield m;
      };

    const validPlanJson = JSON.stringify({
      action: 'fix',
      summary: 'Test summary',
      steps: ['Step 1'],
      estimatedComplexity: 'low',
    });

    it('extracts result from a single item.completed agent_message event', async () => {
      spawnCodex.mockImplementation(
        makeCodexStream({
          type: 'item.completed',
          item: { type: 'agent_message', text: validPlanJson },
        })
      );

      const service = createStageAgentService(createCodexConfigService());
      const result = await service.generatePlan({
        action: 'fix',
        issueContent: 'Test issue',
      });

      expect(result.plan.action).toBe('fix');
      expect(result.plan.summary).toBe('Test summary');
    });

    it('counts only completed spawn_agent collab tool calls and logs that the role is unverified', async () => {
      const logSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
      spawnCodex.mockImplementation(
        makeCodexStream(
          { type: 'item.started', item: { type: 'collab_tool_call', tool: 'spawn_agent' } },
          { type: 'item.completed', item: { type: 'collab_tool_call', tool: 'spawn_agent' } },
          { type: 'item.completed', item: { type: 'collab_tool_call', tool: 'wait' } },
          { type: 'item.completed', item: { type: 'agent_message', text: validPlanJson } }
        )
      );

      const service = createStageAgentService(createCodexConfigService());
      const result = await service.generatePlan({ action: 'fix', issueContent: 'Test issue' });

      expect(result.subAgentDispatches).toBe(1);
      expect(logSpy).toHaveBeenCalledWith('WARN', expect.stringContaining('role unverified'), expect.any(String));
      logSpy.mockRestore();
    });

    it('grants the plan pass a Codex role config_file override and withholds it from implement', async () => {
      buildCodexCliArgs.mockClear();
      spawnCodex.mockImplementation(makeCodexStream({
        type: 'item.completed', item: { type: 'agent_message', text: validPlanJson },
      }));
      const service = createStageAgentService(createCodexConfigService());

      await service.generatePlan({ action: 'fix', issueContent: 'Role pin' });
      await service.runScreenshotPrompt({
        prompt: 'compare', systemPrompt: 'sys', repoDir: '/tmp/repo',
        screenshots: [{ path: '/designs/a.png', mediaType: 'image/png', base64: '' }],
        backendOverride: 'cli', providerOverride: 'openai', modelOverride: 'gpt-5.4-mini',
      }).catch(() => undefined);

      expect(buildCodexCliArgs).toHaveBeenCalledTimes(2);
      const planOverrides: string[] = buildCodexCliArgs.mock.calls[0][0].configOverrides ?? [];
      expect(planOverrides.some(entry => entry.includes('config_file'))).toBe(true);
      expect(buildCodexCliArgs.mock.calls[1][0].configOverrides).toBeUndefined();
    });

    it('withholds the Codex role config_file override from a review pass under code delegation', async () => {
      buildCodexCliArgs.mockClear();
      spawnCodex.mockImplementation(makeCodexStream({
        type: 'item.completed', item: { type: 'agent_message', text: 'ok' },
      }));
      const service = createStageAgentService(createCodexConfigService());

      await service.runApprovalPrompt({
        prompt: 'decide', systemPrompt: 'sys', repoDir: '/tmp/repo',
        backendOverride: 'cli', providerOverride: 'openai', delegation: 'code',
      }).catch(() => undefined);

      expect(buildCodexCliArgs).toHaveBeenCalledTimes(1);
      const overrides: string[] = buildCodexCliArgs.mock.calls[0][0].configOverrides ?? [];
      expect(overrides.some(entry => entry.includes('config_file'))).toBe(false);
    });

    it('withholds the Codex role config_file override from a chat turn under code delegation', async () => {
      buildCodexCliArgs.mockClear();
      spawnCodex.mockImplementation(makeCodexStream({
        type: 'item.completed', item: { type: 'agent_message', text: 'ok' },
      }));
      const service = createStageAgentService(createCodexConfigService());

      await service.chatTurn({
        stage: 'review', systemPrompt: 'sys', userMessage: 'hello', delegation: 'code',
        backendOverride: 'cli', providerOverride: 'openai',
      }).catch(() => undefined);

      expect(buildCodexCliArgs).toHaveBeenCalledTimes(1);
      const overrides: string[] = buildCodexCliArgs.mock.calls[0][0].configOverrides ?? [];
      expect(overrides.some(entry => entry.includes('config_file'))).toBe(false);
    });

    it('removes the Codex role file when the pass throws', async () => {
      const rm = jest.spyOn(fs.promises, 'rm');
      spawnCodex.mockImplementation(async function* () {
        yield { type: 'turn.failed', error: { message: 'boom' } };
      });
      const service = createStageAgentService(createCodexConfigService());

      await service.generatePlan({ action: 'fix', issueContent: 'Test issue' }).catch(() => undefined);

      const overrides: string[] = buildCodexCliArgs.mock.calls.at(-1)?.[0].configOverrides ?? [];
      const roleFile = overrides.find(entry => entry.includes('config_file'))?.split('=').at(1)?.replaceAll('"', '');
      expect(roleFile).toBeDefined();
      expect(rm).toHaveBeenCalledWith(roleFile, { force: true });
      rm.mockRestore();
    });

    it('counts only spawn_agent calls whose rollout agent_role is wf_investigator', async () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-codex-home-'));
      const today = new Date();
      const pad = (n: number) => String(n).padStart(2, '0');
      const sessions = path.join(
        home, '.codex', 'sessions', String(today.getFullYear()), pad(today.getMonth() + 1), pad(today.getDate())
      );
      fs.mkdirSync(sessions, { recursive: true });
      fs.writeFileSync(path.join(sessions, 'rollout-t-ok.jsonl'), '{"agent_role":"wf_investigator"}');
      fs.writeFileSync(path.join(sessions, 'rollout-t-other.jsonl'), '{"agent_role":"explorer"}');
      withEnv({ CODEX_HOME: path.join(home, '.codex') });
      spawnCodex.mockImplementation(
        makeCodexStream(
          { type: 'item.completed', item: { type: 'collab_tool_call', tool: 'spawn_agent', receiver_thread_ids: ['t-ok'] } },
          { type: 'item.completed', item: { type: 'collab_tool_call', tool: 'spawn_agent', receiver_thread_ids: ['t-other'] } },
          { type: 'item.completed', item: { type: 'agent_message', text: validPlanJson } }
        )
      );

      const service = createStageAgentService(createCodexConfigService());
      const result = await service.generatePlan({ action: 'fix', issueContent: 'Test issue' });

      expect(result.subAgentDispatches).toBe(1);
      restoreEnv();
      fs.rmSync(home, { recursive: true, force: true });
    });

    it('removes the Codex schema file when the pass throws', async () => {
      const rm = jest.spyOn(fs.promises, 'rm');
      spawnCodex.mockImplementation(async function* () {
        yield { type: 'turn.failed', error: { message: 'boom' } };
      });
      const service = createStageAgentService(createCodexConfigService());

      await service.generatePlan({ action: 'fix', issueContent: 'Test issue' }).catch(() => undefined);

      const schemaPath = buildCodexCliArgs.mock.calls.at(-1)?.[0].outputSchemaPath;
      expect(schemaPath).toEqual(expect.stringContaining('wf-codex-schema-'));
      expect(rm).toHaveBeenCalledWith(schemaPath, { force: true });
      rm.mockRestore();
    });

    it('extracts session ID from a thread.started event', async () => {
      spawnCodex.mockImplementation(
        makeCodexStream(
          { type: 'thread.started', thread_id: 'tid-123' },
          { type: 'item.completed', item: { type: 'agent_message', text: validPlanJson } }
        )
      );

      const service = createStageAgentService(createCodexConfigService());
      const result = await service.generatePlan({
        action: 'fix',
        issueContent: 'Test issue',
      });

      expect(result.sessionId).toBe('tid-123');
    });

    it('throws AiProviderError containing "without returning a result" when no agent_message events are emitted', async () => {
      spawnCodex.mockImplementation(makeCodexStream({ type: 'thread.started', thread_id: 'tid-123' }));

      const service = createStageAgentService(createCodexConfigService());

      await expect(
        service.generatePlan({
          action: 'fix',
          issueContent: 'Test issue',
        })
      ).rejects.toMatchObject({
        message: expect.stringContaining('without returning a result'),
      });
    });

    it('surfaces a Codex error event instead of reporting a missing result', async () => {
      spawnCodex.mockImplementation(makeCodexStream(
        { type: 'thread.started', thread_id: 'tid-123' },
        { type: 'error', subtype: 'context_window_exceeded', is_error: true, result: 'context window exceeded' }
      ));

      const service = createStageAgentService(createCodexConfigService());

      await expect(
        service.generatePlan({
          action: 'fix',
          issueContent: 'Test issue',
        })
      ).rejects.toMatchObject({
        message: expect.stringContaining('context window exceeded'),
      });
    });

    it('surfaces the provider message from a Codex error event', async () => {
      spawnCodex.mockImplementation(makeCodexStream(
        {
          type: 'error',
          is_error: true,
          message: "The model 'gpt-5.5' may not exist or you may not have access to it",
        }
      ));

      const service = createStageAgentService(createCodexConfigService());

      await expect(
        service.generatePlan({ action: 'fix', issueContent: 'Test issue' })
      ).rejects.toMatchObject({
        message: expect.stringContaining('gpt-5.5'),
      });
    });

    it('classifies provider response-schema rejection as configuration error', async () => {
      spawnCodex.mockImplementation(makeCodexStream(
        { type: 'thread.started', thread_id: 'tid-123' },
        {
          type: 'error', is_error: true, result: JSON.stringify({
            error: { code: 'invalid_json_schema', message: 'propertyNames is not permitted' },
          }),
        }
      ));

      const service = createStageAgentService(createCodexConfigService());

      await expect(service.generatePlan({ action: 'fix', issueContent: 'Test issue' }))
        .rejects.toMatchObject({ category: 'config' });
    });

    it('classifies a no-progress abort as a stall error', async () => {
      spawnCodex.mockImplementation(makeCodexStream(
        { type: 'thread.started', thread_id: 'tid-123' },
        { type: 'error', subtype: 'no_progress', is_error: true, result: 'aborted as stalled' }
      ));

      const service = createStageAgentService(createCodexConfigService());

      await expect(service.generatePlan({ action: 'fix', issueContent: 'Test issue' }))
        .rejects.toMatchObject({ category: 'stall' });
    });

    it('uses the last agent_message text when multiple are emitted', async () => {
      const plan1 = JSON.stringify({
        action: 'fix',
        summary: 'First',
        steps: [],
        estimatedComplexity: 'low',
      });
      const plan2 = JSON.stringify({
        action: 'fix',
        summary: 'Second',
        steps: [],
        estimatedComplexity: 'low',
      });
      const plan3 = JSON.stringify({
        action: 'fix',
        summary: 'Third',
        steps: [],
        estimatedComplexity: 'low',
      });

      spawnCodex.mockImplementation(
        makeCodexStream(
          { type: 'item.completed', item: { type: 'agent_message', text: plan1 } },
          { type: 'item.completed', item: { type: 'agent_message', text: plan2 } },
          { type: 'item.completed', item: { type: 'agent_message', text: plan3 } }
        )
      );

      const service = createStageAgentService(createCodexConfigService());
      const result = await service.generatePlan({
        action: 'fix',
        issueContent: 'Test issue',
      });

      expect(result.plan.summary).toBe('Third');
    });

    it('throws AiProviderError when Codex agent_message is truncated', async () => {
      spawnCodex.mockImplementation(
        makeCodexStream({
          type: 'item.completed',
          stop_reason: 'max_tokens',
          item: { type: 'agent_message', text: validPlanJson },
        })
      );

      const service = createStageAgentService(createCodexConfigService());

      await expect(
        service.generatePlan({
          action: 'fix',
          issueContent: 'Test issue',
        })
      ).rejects.toThrow(/reduce prompt\/context size|switch to provider-backed OpenAI/i);
    });

    it('ignores message.session_id field — sessionId stays undefined when only session_id (not thread_id) is present', async () => {
      spawnCodex.mockImplementation(
        makeCodexStream(
          { type: 'some.event', session_id: 'old-id' },
          { type: 'item.completed', item: { type: 'agent_message', text: validPlanJson } }
        )
      );

      const service = createStageAgentService(createCodexConfigService());
      const result = await service.generatePlan({
        action: 'fix',
        issueContent: 'Test issue',
      });

      expect(result.sessionId).toBeUndefined();
    });

    it('removes propertyNames from record schemas for strict Codex compatibility', () => {
      const json = JSON.parse(buildSanitisedJsonSchema({
        type: 'object',
        properties: {
          captured: {
            type: 'object',
            propertyNames: { type: 'string' },
            additionalProperties: {},
          },
        },
        additionalProperties: false,
      }) ?? '{}');

      expect(json.properties.captured).toEqual({
        anyOf: [{ type: 'object', additionalProperties: false }, { type: 'null' }],
      });
    });
  });

  describe('Codex schema retry loop', () => {
    const makeCodexStream = (...messages: object[]) =>
      async function* () {
        for (const m of messages) yield m;
      };

    const validPlanJson = JSON.stringify({
      action: 'fix',
      summary: 'Test summary',
      steps: ['Step 1'],
      estimatedComplexity: 'low',
    });

    const incidentShape = JSON.stringify({
      action: 'fix',
      summary: 'Test summary',
      phases: [{ name: 'Phase 1', steps: ['Step 1'], verificationCheckpoint: 'verify' }],
    });

    const validReviewJson = JSON.stringify({
      summary: 'Looks good',
      issues: [],
      suggestions: [],
      approved: true,
      traceProvenance: 'unavailable',
    });

    beforeEach(() => {
      spawnCodex.mockReset();
      buildCodexCliArgs.mockReset();
      buildCodexCliArgs.mockReturnValue([]);
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('injects JSON Schema into the codex plan prompt', async () => {
      spawnCodex.mockImplementation(
        makeCodexStream(
          { type: 'thread.started', thread_id: 'tid-1' },
          { type: 'item.completed', item: { type: 'agent_message', text: validPlanJson } }
        )
      );

      const service = createStageAgentService(createCodexConfigService());
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const runner = (service as any).runCodexCliStagePrompt.bind(service);
      await runner({ stage: 'plan', prompt: 'test', systemPrompt: 'sys' });

      const promptArg = spawnCodex.mock.calls[0][2] as string;
      expect(promptArg).toContain('Output contract');
      expect(promptArg).toContain('"stepIndices"');
      expect(promptArg).toContain('"phases"');

      expect(buildCodexCliArgs).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ outputSchemaPath: expect.any(String) }),
      );
      const schemaPath = (buildCodexCliArgs.mock.calls[0][0] as { outputSchemaPath: string }).outputSchemaPath;
      expect(existsSync(schemaPath)).toBe(false);
    });

    it('injects JSON Schema into the codex generate prompt and returns schema-valid ticket JSON on a single pass', async () => {
      const createCodexGenerateConfigService = (): ConfigService =>
        ({
          get: jest.fn((key: string, defaultValue?: unknown) => {
            const values: Record<string, unknown> = {
              'stages.generate.backend': 'cli',
              'stages.generate.provider': 'openai',
              'stages.generate.model': 'gpt-5.4-mini',
              'ai.provider': 'openai',
              'ai.model': 'gpt-5.4-mini',
            };
            return key in values ? values[key] : defaultValue;
          }),
        }) as unknown as ConfigService;

      const validTicket = JSON.stringify({
        title: 'Fix login timeout',
        type: 'bug',
        priority: 'high',
        description: 'The session expires prematurely.',
      });
      spawnCodex.mockImplementation(
        makeCodexStream({ type: 'item.completed', item: { type: 'agent_message', text: validTicket } })
      );

      const service = createStageAgentService(createCodexGenerateConfigService());
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const runner = (service as any).runCodexCliStagePrompt.bind(service);
      const result = await runner({ stage: 'generate', prompt: 'write docs', systemPrompt: 'sys' });

      expect(spawnCodex).toHaveBeenCalledTimes(1);
      const promptArg = spawnCodex.mock.calls[0][2] as string;
      expect(promptArg).toContain('Output contract');
      expect(result.content).toBe(validTicket);
    });

    it('retries with the codex retry prompt when pass 1 emits a schema-invalid plan', async () => {
      spawnCodex
        .mockImplementationOnce(
          makeCodexStream(
            { type: 'thread.started', thread_id: 'tid-1' },
            { type: 'item.completed', item: { type: 'agent_message', text: incidentShape } }
          )
        )
        .mockImplementationOnce(
          makeCodexStream(
            { type: 'item.completed', item: { type: 'agent_message', text: validPlanJson } }
          )
        );

      const service = createStageAgentService(createCodexConfigService());
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const result = await service.generatePlan({ action: 'fix', issueContent: 'Test issue' });

      expect(spawnCodex).toHaveBeenCalledTimes(2);
      expect(buildCodexCliArgs).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ sessionId: 'tid-1', model: 'gpt-5.4-mini' })
      );
      const retryPrompt = spawnCodex.mock.calls[1][2] as string;
      expect(retryPrompt).toContain('did not validate');
      expect(retryPrompt).toContain("Field: 'steps'");
      expect(result.plan.summary).toBe('Test summary');
      expect(result.sessionId).toBe('tid-1');
    });

    it('rejects with a parse-category error when both codex passes emit schema-invalid content', async () => {
      spawnCodex
        .mockImplementationOnce(
          makeCodexStream(
            { type: 'thread.started', thread_id: 'tid-1' },
            { type: 'item.completed', item: { type: 'agent_message', text: incidentShape } }
          )
        )
        .mockImplementationOnce(
          makeCodexStream(
            { type: 'item.completed', item: { type: 'agent_message', text: incidentShape } }
          )
        );

      const service = createStageAgentService(createCodexConfigService());
      jest.spyOn(console, 'log').mockImplementation(() => {});

      await expect(
        service.generatePlan({ action: 'fix', issueContent: 'Test issue' })
      ).rejects.toMatchObject({
        message: expect.stringContaining('Failed to parse resolution plan from agent response'),
        category: 'parse',
        details: expect.objectContaining({
          sessionId: 'tid-1',
          zodIssues: expect.stringContaining("Field: 'steps'"),
        }),
      });
    });

    it('does not retry when no thread sessionId was received', async () => {
      spawnCodex.mockImplementationOnce(
        makeCodexStream({ type: 'item.completed', item: { type: 'agent_message', text: incidentShape } })
      );

      const service = createStageAgentService(createCodexConfigService());
      jest.spyOn(console, 'log').mockImplementation(() => {});

      await expect(
        service.generatePlan({ action: 'fix', issueContent: 'Test issue' })
      ).rejects.toMatchObject({
        message: expect.stringContaining('Failed to parse resolution plan from agent response'),
        category: 'parse',
      });
      expect(spawnCodex).toHaveBeenCalledTimes(1);
    });

    it('retries codex review schema miss and still sends epilogue as a third call', async () => {
      const wrongReview = JSON.stringify({ wrong: 'shape' });
      spawnCodex
        .mockImplementationOnce(
          makeCodexStream(
            { type: 'thread.started', thread_id: 'review-tid-1' },
            { type: 'item.completed', item: { type: 'agent_message', text: wrongReview } }
          )
        )
        .mockImplementationOnce(
          makeCodexStream(
            { type: 'item.completed', item: { type: 'agent_message', text: validReviewJson } }
          )
        )
        .mockImplementationOnce(
          makeCodexStream({ type: 'item.completed', item: { type: 'agent_message', text: 'Summary.' } })
        );

      const service = createStageAgentService(createCodexReviewConfigService());
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const result = await service.reviewCode('diff --git a/f b/f', []);

      expect(result.review.approved).toBe(true);
      expect(spawnCodex).toHaveBeenCalledTimes(3);

      const reviewPromptArg = spawnCodex.mock.calls[0][2] as string;
      expect(reviewPromptArg).toContain('Output contract');
    });

    it('rejects with a review-flavored parse message when both codex review passes emit schema-invalid content', async () => {
      const wrongReview = JSON.stringify({ wrong: 'shape' });
      spawnCodex
        .mockImplementationOnce(
          makeCodexStream(
            { type: 'thread.started', thread_id: 'review-tid-2' },
            { type: 'item.completed', item: { type: 'agent_message', text: wrongReview } }
          )
        )
        .mockImplementationOnce(
          makeCodexStream({ type: 'item.completed', item: { type: 'agent_message', text: wrongReview } })
        );

      const service = createStageAgentService(createCodexReviewConfigService());
      jest.spyOn(console, 'log').mockImplementation(() => {});

      await expect(service.reviewCode('diff --git a/f b/f', [])).rejects.toMatchObject({
        message: expect.stringContaining('Failed to parse code review from agent response'),
        category: 'parse',
      });
    });

    it('accepts an approval-shaped codex reply without a schema retry', async () => {
      const approvalReply = JSON.stringify({ approved: true, approvalReason: 'No blocking issues.' });
      const schemaFiles: string[] = [];
      spawnCodex.mockImplementationOnce(async function* () {
        const schemaPath = buildCodexCliArgs.mock.calls.at(-1)?.[0].outputSchemaPath;
        schemaFiles.push(fs.readFileSync(schemaPath, 'utf8'));
        yield { type: 'thread.started', thread_id: 'approval-tid-1' };
        yield { type: 'item.completed', item: { type: 'agent_message', text: approvalReply } };
      });

      const service = createStageAgentService(createCodexReviewConfigService());
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const result = await service.runApprovalPrompt({
        prompt: 'decide', systemPrompt: 'sys', backendOverride: 'cli', providerOverride: 'openai',
        structuredOutput: { name: 'review_approval', schema: reviewApprovalResponseJsonSchema },
      });

      expect(result.content).toBe(approvalReply);
      expect(spawnCodex.mock.calls).toHaveLength(1);
      expect(spawnCodex.mock.calls[0][2] as string).not.toContain('Output contract');
      expect(buildCodexCliArgs.mock.calls.length).toBeGreaterThan(0);
      expect(typeof buildCodexCliArgs.mock.calls.at(-1)?.[0].outputSchemaPath).toBe('string');
      expect(schemaFiles).toHaveLength(1);
      expect(JSON.parse(schemaFiles[0])).toEqual(reviewApprovalResponseJsonSchema);
    });

    it('omits the stage schema section from the codex prompt for a structured resolution decision', async () => {
      const decisionReply = JSON.stringify({ choice: 'resolve-all', reason: 'r' });
      const schemaFiles: string[] = [];
      spawnCodex.mockImplementationOnce(async function* () {
        const schemaPath = buildCodexCliArgs.mock.calls.at(-1)?.[0].outputSchemaPath;
        schemaFiles.push(fs.readFileSync(schemaPath, 'utf8'));
        yield { type: 'thread.started', thread_id: 'resolution-tid-0' };
        yield { type: 'item.completed', item: { type: 'agent_message', text: decisionReply } };
      });
      const mockLog = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
      jest.spyOn(console, 'log').mockImplementation(() => {});
      const service = createStageAgentService(createCodexReviewConfigService());

      const result = await service.runResolutionDecisionPrompt({
        prompt: 'decide', systemPrompt: 'sys', backendOverride: 'cli', providerOverride: 'openai',
        structuredOutput: {
          name: 'review_resolution_decision',
          schema: buildResolutionDecisionOutputSchema(['resolve-all', 'resolve-errors-warnings', 'exit']),
        },
      });

      expect(result.content).toBe(decisionReply);
      expect(spawnCodex).toHaveBeenCalledTimes(1);
      expect(spawnCodex.mock.calls[0][2] as string).not.toContain('Output contract');
      expect(typeof buildCodexCliArgs.mock.calls.at(-1)?.[0].outputSchemaPath).toBe('string');
      expect(schemaFiles).toHaveLength(1);
      expect(JSON.parse(schemaFiles[0])).toEqual(
        buildResolutionDecisionOutputSchema(['resolve-all', 'resolve-errors-warnings', 'exit']),
      );
      expect(mockLog).toHaveBeenCalled();
    });

    it('does not write the raw review trace for a claude cli approval run', async () => {
      const approvalReply = JSON.stringify({ approved: true, approvalReason: 'No blocking issues.' });
      async function* fakeSpawn() {
        yield { type: 'result', subtype: 'success', result: approvalReply, session_id: 'approval-session' };
      }
      spawnCli.mockClear();
      spawnCli.mockReturnValue(fakeSpawn());
      const mockLog = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
      jest.spyOn(console, 'log').mockImplementation(() => {});
      const service = createStageAgentService(createClaudeCliReviewConfigService());

      const result = await service.runApprovalPrompt({
        prompt: 'decide', systemPrompt: 'sys', backendOverride: 'cli', providerOverride: 'anthropic',
        structuredOutput: { name: 'review_approval', schema: reviewApprovalResponseJsonSchema },
      });

      expect(result.content).toBe(approvalReply);
      expect(spawnCli.mock.calls).toHaveLength(1);
      expect(spawnCli.mock.calls[0][2]).toContain('decide');
      expect(mockLog.mock.calls.length).toBeGreaterThan(0);
      const rawTraceCalls = mockLog.mock.calls.filter(([, message]) => String(message).startsWith('review.trace.raw'));
      expect(rawTraceCalls).toHaveLength(0);
    });

    it('does not write the raw review trace for a claude cli resolution decision', async () => {
      const decisionReply = JSON.stringify({ choice: 'resolve-all', reason: 'r' });
      async function* fakeSpawn() {
        yield { type: 'result', subtype: 'success', result: decisionReply, session_id: 'resolution-session' };
      }
      spawnCli.mockClear();
      spawnCli.mockReturnValue(fakeSpawn());
      const mockLog = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
      jest.spyOn(console, 'log').mockImplementation(() => {});
      const service = createStageAgentService(createClaudeCliReviewConfigService());

      const result = await service.runResolutionDecisionPrompt({
        prompt: 'decide', systemPrompt: 'sys', backendOverride: 'cli', providerOverride: 'anthropic',
        structuredOutput: {
          name: 'review_resolution_decision',
          schema: buildResolutionDecisionOutputSchema(['resolve-all', 'resolve-errors-warnings', 'exit']),
        },
      });

      expect(result.content).toBe(decisionReply);
      expect(spawnCli).toHaveBeenCalledTimes(1);
      const rawTraceCalls = mockLog.mock.calls.filter(([, message]) => String(message).startsWith('review.trace.raw'));
      expect(rawTraceCalls).toHaveLength(0);
    });

    it('rejects a review-shaped codex reply to an approval prompt with an approval-flavored parse message', async () => {
      const reviewReply = JSON.stringify({ wrong: 'shape' });
      spawnCodex
        .mockImplementationOnce(
          makeCodexStream(
            { type: 'thread.started', thread_id: 'approval-tid-2' },
            { type: 'item.completed', item: { type: 'agent_message', text: reviewReply } }
          )
        )
        .mockImplementationOnce(
          makeCodexStream({ type: 'item.completed', item: { type: 'agent_message', text: reviewReply } })
        );

      const service = createStageAgentService(createCodexReviewConfigService());
      jest.spyOn(console, 'log').mockImplementation(() => {});

      await expect(
        service.runApprovalPrompt({
          prompt: 'decide', systemPrompt: 'sys', backendOverride: 'cli', providerOverride: 'openai',
          structuredOutput: { name: 'review_approval', schema: reviewApprovalResponseJsonSchema },
        })
      ).rejects.toMatchObject({
        message: expect.stringContaining('Failed to parse review approval from agent response'),
        category: 'parse',
      });
    });

    it('rejects an approval-shaped codex reply to a resolution decision prompt with a parse error', async () => {
      const approvalReply = JSON.stringify({ approved: true, approvalReason: 'No blocking issues.' });
      spawnCodex
        .mockImplementationOnce(
          makeCodexStream(
            { type: 'thread.started', thread_id: 'resolution-tid-1' },
            { type: 'item.completed', item: { type: 'agent_message', text: approvalReply } }
          )
        )
        .mockImplementationOnce(
          makeCodexStream({ type: 'item.completed', item: { type: 'agent_message', text: approvalReply } })
        );

      const service = createStageAgentService(createCodexReviewConfigService());
      jest.spyOn(console, 'log').mockImplementation(() => {});

      await expect(
        service.runResolutionDecisionPrompt({
          prompt: 'decide', systemPrompt: 'sys', backendOverride: 'cli', providerOverride: 'openai',
        })
      ).rejects.toMatchObject({
        message: expect.stringContaining('review resolution decision'),
        category: 'parse',
      });

      expect(spawnCodex.mock.calls).toHaveLength(2);
    });

    it('surfaces a clean parse error using pass 1 content when the retry pass itself throws (e.g. stale resume)', async () => {
      spawnCodex
        .mockImplementationOnce(
          makeCodexStream(
            { type: 'thread.started', thread_id: 'tid-9' },
            { type: 'item.completed', item: { type: 'agent_message', text: incidentShape } }
          )
        )
        .mockImplementationOnce(async function* () {
          throw new Error('Codex CLI failed: thread not found');
          yield undefined;
        });

      const service = createStageAgentService(createCodexConfigService());
      jest.spyOn(console, 'log').mockImplementation(() => {});

      await expect(
        service.generatePlan({ action: 'fix', issueContent: 'Test issue' })
      ).rejects.toMatchObject({
        message: expect.stringContaining('Failed to parse resolution plan from agent response'),
        category: 'parse',
        details: expect.objectContaining({
          response: incidentShape,
          sessionId: 'tid-9',
        }),
      });
      expect(spawnCodex).toHaveBeenCalledTimes(2);
    });

    it('propagates a stall error from the retry pass unretried instead of masking it as a parse failure', async () => {
      spawnCodex
        .mockImplementationOnce(
          makeCodexStream(
            { type: 'thread.started', thread_id: 'tid-10' },
            { type: 'item.completed', item: { type: 'agent_message', text: incidentShape } }
          )
        )
        .mockImplementationOnce(makeCodexStream());

      const service = createStageAgentService(createCodexConfigService());
      jest.spyOn(console, 'log').mockImplementation(() => {});

      await expect(
        service.generatePlan({ action: 'fix', issueContent: 'Test issue' })
      ).rejects.toMatchObject({
        message: expect.stringContaining('Codex CLI finished without returning a result'),
        category: 'stall',
      });
      expect(spawnCodex).toHaveBeenCalledTimes(2);
    });
  });

  describe('chatTurn turnTimeouts override', () => {
    const createZeroTimeoutConfigService = (): ConfigService => {
      const baseConfigService = createCodexConfigService();
      const zeroedKeys = ['stages.implement.wallClockMs', 'stages.implement.inactivityMs'];
      return {
        get: jest.fn((key: string, defaultValue?: unknown) =>
          zeroedKeys.includes(key) ? 0 : baseConfigService.get(key, defaultValue)),
      } as unknown as ConfigService;
    };

    const chatParams = {
      stage: 'implement' as const, systemPrompt: 'sys', userMessage: 'hello', backendOverride: 'cli' as const,
    };

    beforeEach(() => {
      spawnCodex.mockReset();
      spawnCli.mockReset();
      spawnCodex.mockImplementation(async function* () {
        yield { type: 'thread.started', thread_id: 'tid-1' };
        yield { type: 'item.completed', item: { type: 'agent_message', text: 'ok' } };
      });
      spawnCli.mockImplementation(async function* () {
        yield { type: 'result', result: 'ok', session_id: 'sid-1' };
      });
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('passes the override timeouts to the Codex CLI runner', async () => {
      const service = createStageAgentService(createZeroTimeoutConfigService());

      await service.chatTurn({
        ...chatParams, providerOverride: 'openai',
        turnTimeouts: { wallClockMs: 900000, inactivityMs: 120000 },
      });

      expect(spawnCodex).toHaveBeenCalled();
      expect(spawnCodex.mock.calls[0][4]).toBe(900000);
      expect(spawnCodex.mock.calls[0][5]).toBe(120000);
    });

    it('surfaces a Codex inactivity timeout as a stall error', async () => {
      const { buildInactivityTimeoutMessage } = jest.requireActual<typeof import('./adapters/codex-cli-runner')>(
        './adapters/codex-cli-runner',
      );
      spawnCodex.mockImplementation(async function* () {
        yield buildInactivityTimeoutMessage(120000);
      });
      const service = createStageAgentService(createZeroTimeoutConfigService());

      await expect(service.chatTurn({
        ...chatParams, providerOverride: 'openai',
        turnTimeouts: { wallClockMs: 900000, inactivityMs: 120000 },
      })).rejects.toMatchObject({
        name: 'AiProviderError',
        category: 'stall',
        details: expect.objectContaining({ subtype: 'inactivity_timeout' }),
      });

      expect(spawnCodex).toHaveBeenCalledTimes(1);
      expect(spawnCodex.mock.calls[0][5]).toBe(120000);
    });

    it('keeps the stage timeouts for Codex when no override is given', async () => {
      const service = createStageAgentService(createZeroTimeoutConfigService());

      await service.chatTurn({ ...chatParams, providerOverride: 'openai' });

      expect(spawnCodex).toHaveBeenCalled();
      expect(spawnCodex.mock.calls[0][4]).toBe(0);
      expect(spawnCodex.mock.calls[0][5]).toBe(0);
    });

    it('passes the override timeouts to the Claude CLI runner', async () => {
      const service = createStageAgentService(createZeroTimeoutConfigService());

      await service.chatTurn({
        ...chatParams, providerOverride: 'anthropic',
        turnTimeouts: { wallClockMs: 900000, inactivityMs: 120000 },
      });

      expect(spawnCli).toHaveBeenCalled();
      expect(spawnCli.mock.calls[0][4]).toBe(900000);
      expect(spawnCli.mock.calls[0][5]).toBe(120000);
    });

    describe('when the Claude CLI reports a timeout', () => {
      beforeEach(() => {
        spawnCli.mockImplementation(async function* () {
          yield {
            type: 'error', subtype: 'timeout', is_error: true, result: 'Claude CLI exceeded the 900s wall-clock limit.',
          };
        });
      });

      it('fails on the first timed-out pass when turnTimeouts is supplied', async () => {
        const service = createStageAgentService(createZeroTimeoutConfigService());

        const outcome = service.chatTurn({
          ...chatParams, providerOverride: 'anthropic',
          turnTimeouts: { wallClockMs: 900000, inactivityMs: 120000 },
        });

        await expect(outcome).rejects.toMatchObject({
          name: 'AiProviderError', category: 'stall', details: expect.objectContaining({ subtype: 'timeout' }),
        });
        expect(spawnCli).toHaveBeenCalledTimes(1);
        expect(spawnCli.mock.calls[0][4]).toBe(900000);
        expect(spawnCli.mock.calls[0][5]).toBe(120000);
      });

      it('keeps the two-pass stall behaviour when no turnTimeouts is supplied', async () => {
        const service = createStageAgentService(createZeroTimeoutConfigService());

        const outcome = service.chatTurn({ ...chatParams, providerOverride: 'anthropic' });

        await expect(outcome).rejects.toMatchObject({
          message: expect.stringContaining('Claude CLI finished without returning a result'),
          category: 'stall',
        });
        expect(spawnCli).toHaveBeenCalledTimes(2);
        expect(spawnCli.mock.calls[0][4]).toBe(0);
        expect(spawnCli.mock.calls[1][4]).toBe(0);
        expect(spawnCli.mock.calls[0][5]).toBe(0);
        expect(spawnCli.mock.calls[1][5]).toBe(0);
      });
    });

    describe('when the Claude CLI reports an inactivity timeout', () => {
      beforeEach(() => {
        spawnCli.mockImplementation(async function* () {
          yield {
            type: 'error', subtype: 'inactivity_timeout', is_error: true, result: 'Claude CLI stalled — no output for 120s.',
          };
        });
      });

      it('fails on the first timed-out pass when turnTimeouts is supplied', async () => {
        const service = createStageAgentService(createZeroTimeoutConfigService());

        const outcome = service.chatTurn({
          ...chatParams, providerOverride: 'anthropic',
          turnTimeouts: { wallClockMs: 900000, inactivityMs: 120000 },
        });

        await expect(outcome).rejects.toMatchObject({
          name: 'AiProviderError', category: 'stall', details: expect.objectContaining({ subtype: 'inactivity_timeout' }),
        });
        expect(spawnCli).toHaveBeenCalledTimes(1);
        expect(spawnCli.mock.calls[0][4]).toBe(900000);
        expect(spawnCli.mock.calls[0][5]).toBe(120000);
      });

      it('keeps the two-pass stall behaviour when no turnTimeouts is supplied', async () => {
        const service = createStageAgentService(createZeroTimeoutConfigService());

        const outcome = service.chatTurn({ ...chatParams, providerOverride: 'anthropic' });

        await expect(outcome).rejects.toMatchObject({
          message: expect.stringContaining('Claude CLI finished without returning a result'),
          category: 'stall',
        });
        expect(spawnCli).toHaveBeenCalledTimes(2);
        expect(spawnCli.mock.calls[0][4]).toBe(0);
        expect(spawnCli.mock.calls[1][4]).toBe(0);
        expect(spawnCli.mock.calls[0][5]).toBe(0);
        expect(spawnCli.mock.calls[1][5]).toBe(0);
      });
    });

    describe('chatTurn agent backend deadline', () => {
      const deadlineMs = 1000;
      const agentChatParams = {
        stage: 'implement' as const, systemPrompt: 'sys', userMessage: 'hello',
        backendOverride: 'agent' as const, providerOverride: 'anthropic' as const,
      };

      const createAgentConfigService = (): ConfigService =>
        ({
          get: jest.fn((key: string, defaultValue?: unknown) =>
            key === 'ai.anthropicApiKey' ? 'test-key' : defaultValue),
        }) as unknown as ConfigService;

      const createHangingQuery = (resultsBeforeEnd: Record<string, unknown>[] = []) =>
        jest.fn().mockImplementation(({ options }: { options: { abortController?: AbortController } }) =>
          Object.assign(
            (async function* () {
              yield* resultsBeforeEnd;
              if (resultsBeforeEnd.length > 0) return;
              await new Promise<void>(resolve => {
                options.abortController?.signal.addEventListener('abort', () => resolve());
              });
            })(),
            {
              cleanup: jest.fn(),
              close: jest.fn(function (this: { cleanup: () => void }) { this.cleanup(); }),
            }
          ));

      const waitForQueryCall = async (mockQuery: jest.Mock): Promise<void> => {
        for (let attempt = 0; attempt < 200 && mockQuery.mock.calls.length === 0; attempt += 1) {
          await new Promise<void>(resolve => setImmediate(resolve));
        }
      };

      const startTurn = (turnTimeouts?: { wallClockMs: number; inactivityMs: number }) =>
        createStageAgentService(createAgentConfigService()).chatTurn({ ...agentChatParams, turnTimeouts });

      beforeEach(() => {
        mockLoadAnthropicAgentSdk.mockReset();
        jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
      });

      afterEach(() => {
        jest.useRealTimers();
        jest.restoreAllMocks();
      });

      it('rejects with a stall timeout and aborts the run when the override deadline passes', async () => {
        const mockQuery = createHangingQuery();
        mockLoadAnthropicAgentSdk.mockResolvedValue({ query: mockQuery });

        const outcome = startTurn({ wallClockMs: deadlineMs, inactivityMs: 2000 });
        const assertion = expect(outcome).rejects.toMatchObject({
          name: 'AiProviderError', category: 'stall',
          details: expect.objectContaining({ subtype: 'timeout' }),
          message: expect.stringMatching(/timed out after 1s/),
        });
        await waitForQueryCall(mockQuery);
        await jest.advanceTimersByTimeAsync(deadlineMs);

        await assertion;
        expect(mockQuery).toHaveBeenCalledTimes(1);
        expect(mockQuery.mock.calls[0][0].options.abortController.signal.aborted).toBe(true);
      });

      it('applies the stage limits when no override is passed', async () => {
        const mockQuery = createHangingQuery();
        mockLoadAnthropicAgentSdk.mockResolvedValue({ query: mockQuery });
        const settled = jest.fn();

        startTurn().then(settled, settled);
        await waitForQueryCall(mockQuery);
        await jest.advanceTimersByTimeAsync(deadlineMs);

        expect(mockQuery).toHaveBeenCalled();
        const signal: AbortSignal | undefined = mockQuery.mock.calls[0][0].options.abortController?.signal;
        expect(signal?.aborted ?? false).toBe(false);
        expect(settled).not.toHaveBeenCalled();
      });

      it('resolves and never aborts when the run finishes before the deadline', async () => {
        const mockQuery = createHangingQuery([{ type: 'result', subtype: 'success', result: 'done', session_id: 's1' }]);
        mockLoadAnthropicAgentSdk.mockResolvedValue({ query: mockQuery });

        const result = await startTurn({ wallClockMs: deadlineMs, inactivityMs: 2000 });
        await jest.advanceTimersByTimeAsync(deadlineMs + 1);

        expect(result.content).toBe('done');
        expect(mockQuery.mock.calls[0][0].options.abortController.signal.aborted).toBe(false);
      });

      it('closes the SDK query with its own this on a successful bounded anthropic turn', async () => {
        const closeMock = jest.fn(function (this: { cleanup: () => void }) {
          this.cleanup();
        });
        const fakeQuery = {
          [Symbol.asyncIterator]: () => (async function* () {
            yield { type: 'result', subtype: 'success', result: 'ok', session_id: 's1' };
          })(),
          cleanup: jest.fn(),
          close: closeMock,
        };
        const mockQuery = jest.fn().mockReturnValue(fakeQuery);
        mockLoadAnthropicAgentSdk.mockResolvedValue({ query: mockQuery });

        const result = await startTurn({ wallClockMs: 900000, inactivityMs: 120000 });

        expect(result.content).toBe('ok');
        expect(closeMock).toHaveBeenCalledTimes(1);
        expect(closeMock.mock.contexts[0]).toBe(fakeQuery);
        expect(fakeQuery.cleanup).toHaveBeenCalledTimes(1);
        expect(mockQuery).toHaveBeenCalledTimes(1);
        expect(mockQuery.mock.calls[0][0].options.abortController).toBeInstanceOf(AbortController);
      });

      describe('inactivity bound', () => {
        const inactivityMs = 120000;
        const wallClockMs = 900000;

        it('case (a): rejects with stall timeout when no messages after inactivity threshold', async () => {
          const mockQuery = createHangingQuery();
          mockLoadAnthropicAgentSdk.mockResolvedValue({ query: mockQuery });

          const outcome = startTurn({ wallClockMs: wallClockMs, inactivityMs: inactivityMs });
          const assertion = expect(outcome).rejects.toMatchObject({
            name: 'AiProviderError',
            category: 'stall',
            details: expect.objectContaining({ subtype: 'inactivity_timeout' }),
          });
          await waitForQueryCall(mockQuery);
          await jest.advanceTimersByTimeAsync(inactivityMs);

          await assertion;
          expect(mockQuery).toHaveBeenCalledTimes(1);
          expect(mockQuery.mock.calls[0][0].options.abortController.signal.aborted).toBe(true);
        });

        it('case (b): resolves when query yields messages every 60s and then result', async () => {
          const events = [
            { type: 'message', content: 'msg1' },
            { type: 'message', content: 'msg2' },
            { type: 'message', content: 'msg3' },
            { type: 'message', content: 'msg4' },
            { type: 'result', subtype: 'success', result: 'ok', session_id: 's1' },
          ];
          const mockQuery = createHangingQuery(events);
          mockLoadAnthropicAgentSdk.mockResolvedValue({ query: mockQuery });

          const outcome = startTurn({ wallClockMs: wallClockMs, inactivityMs: inactivityMs });
          await waitForQueryCall(mockQuery);

          await jest.advanceTimersByTimeAsync(60000);
          await jest.advanceTimersByTimeAsync(60000);
          await jest.advanceTimersByTimeAsync(60000);
          await jest.advanceTimersByTimeAsync(60000);

          const result = await outcome;
          expect(result.content).toBe('ok');
          expect(mockQuery.mock.calls[0][0].options.abortController.signal.aborted).toBe(false);
        });
      });

      describe('chatTurn openai agent backend bounds', () => {
        const createConfigService = (): ConfigService =>
          ({
            get: jest.fn((key: string, defaultValue?: unknown) =>
              key === 'ai.openaiApiKey' ? 'test-key' : defaultValue),
          }) as unknown as ConfigService;

        const waitForRunCall = async (mockRunner: jest.Mock): Promise<void> => {
          for (let attempt = 0; attempt < 200 && mockRunner.mock.calls.length === 0; attempt += 1) {
            await new Promise<void>(resolve => setImmediate(resolve));
          }
        };

        it('case (a): rejects with stall timeout when no events after inactivity threshold', async () => {
          const mockRunner = {
            run: jest.fn().mockImplementation((_agent: unknown, _input: unknown, options: { signal?: AbortSignal }) => {
              async function* stream() {
                const signal = options.signal;
                if (signal) {
                  yield* [];
                  await new Promise<void>(resolve => {
                    signal.addEventListener('abort', () => resolve());
                  });
                }
              }
              return Promise.resolve(Object.assign(stream(), { finalOutput: '', error: undefined }));
            }),
          };

          const service = createStageAgentService(createConfigService());
          const outcome = service.chatTurn({
            stage: 'implement',
            systemPrompt: 'sys',
            userMessage: 'hello',
            backendOverride: 'agent',
            providerOverride: 'openai',
            session: { agent: {}, runner: mockRunner, sessionId: 'test', provider: 'openai' },
            turnTimeouts: { wallClockMs: 900000, inactivityMs: 120000 },
          });

          const assertion = expect(outcome).rejects.toMatchObject({
            name: 'AiProviderError',
            category: 'stall',
            details: expect.objectContaining({ subtype: 'inactivity_timeout' }),
          });

          await waitForRunCall(mockRunner.run);
          await jest.advanceTimersByTimeAsync(120000);
          await assertion;

          expect(mockRunner.run).toHaveBeenCalledTimes(1);
          expect(mockRunner.run.mock.calls[0][2].stream).toBe(true);
          expect(mockRunner.run.mock.calls[0][2].signal?.aborted).toBe(true);
        });

        it('case (b): resolves when runner yields events and then ends with finalOutput', async () => {
          const mockRunner = {
            run: jest.fn().mockImplementation((_agent: unknown, _input: unknown, _options: unknown) => {
              async function* events() {
                for (let i = 0; i < 4; i += 1) {
                  yield { type: 'message', content: `msg${i}` };
                }
              }
              return Promise.resolve(Object.assign(events(), { finalOutput: 'ok', error: undefined }));
            }),
          };

          const service = createStageAgentService(createConfigService());
          const result = await service.chatTurn({
            stage: 'implement',
            systemPrompt: 'sys',
            userMessage: 'hello',
            backendOverride: 'agent',
            providerOverride: 'openai',
            session: { agent: {}, runner: mockRunner, sessionId: 'test', provider: 'openai' },
            turnTimeouts: { wallClockMs: 900000, inactivityMs: 120000 },
          });

          expect(result.content).toBe('ok');
          expect(mockRunner.run).toHaveBeenCalledTimes(1);
          expect(mockRunner.run.mock.calls[0][2].stream).toBe(true);
          expect(mockRunner.run.mock.calls[0][2].signal?.aborted).toBe(false);
        });

        const makeResolvingRunner = () => ({
          run: jest.fn().mockImplementation(() => {
            async function* events() {
              yield { type: 'message', content: 'msg' };
            }
            return Promise.resolve(
              Object.assign(events(), { finalOutput: 'ok', error: undefined, lastResponseId: 'resp_chat_1' })
            );
          }),
        });

        it('passes a null turn ceiling when turnTimeouts bound the chat run', async () => {
          const mockRunner = makeResolvingRunner();
          const service = createStageAgentService(createConfigService());

          await service.chatTurn({
            stage: 'implement',
            systemPrompt: 'sys',
            userMessage: 'hello',
            backendOverride: 'agent',
            providerOverride: 'openai',
            session: { agent: {}, runner: mockRunner, sessionId: 'test', provider: 'openai' },
            turnTimeouts: { wallClockMs: 900000, inactivityMs: 120000 },
          });

          expect(mockRunner.run).toHaveBeenCalledTimes(1);
          expect(mockRunner.run.mock.calls[0][2].maxTurns).toBeNull();
        });

        it('passes a null turn ceiling when the stage limits bound the chat run', async () => {
          const mockRunner = makeResolvingRunner();
          const service = createStageAgentService(createConfigService());

          await service.chatTurn({
            stage: 'implement',
            systemPrompt: 'sys',
            userMessage: 'hello',
            backendOverride: 'agent',
            providerOverride: 'openai',
            session: { agent: {}, runner: mockRunner, sessionId: 'test', provider: 'openai' },
          });

          expect(mockRunner.run).toHaveBeenCalledTimes(1);
          expect(mockRunner.run.mock.calls[0][2].maxTurns).toBeNull();
        });

        it('prints Provider session and Result extracted via for OpenAI chat turns', async () => {
          const mockRunner = makeResolvingRunner();
          const mockPresenter = { agentLine: jest.fn(), accent: jest.fn(), note: jest.fn() };
          const service = createStageAgentService(createConfigService(), mockPresenter as unknown as CliPresenter);

          await service.chatTurn({
            stage: 'implement',
            systemPrompt: 'sys',
            userMessage: 'hello',
            backendOverride: 'agent',
            providerOverride: 'openai',
            session: { agent: {}, runner: mockRunner, sessionId: 'test', provider: 'openai' },
          });

          const lines = mockPresenter.agentLine.mock.calls.map(([, line]) => line);
          expect(mockPresenter.agentLine).toHaveBeenCalled();
          expect(lines).toContain('Result extracted via final_output (pass 1)');
          expect(lines).toContain('Provider session: resp_chat_1');
        });

        it('case (c): bounds the run with the stage limits when no turnTimeouts override', async () => {
          const mockRunner = {
            run: jest.fn().mockImplementation((_agent: unknown, _input: unknown, _options: unknown) => {
              async function* events() {
                yield { type: 'message', content: 'msg' };
              }
              return Promise.resolve(Object.assign(events(), { finalOutput: 'ok', error: undefined }));
            }),
          };

          const service = createStageAgentService(createConfigService());
          const result = await service.chatTurn({
            stage: 'implement',
            systemPrompt: 'sys',
            userMessage: 'hello',
            backendOverride: 'agent',
            providerOverride: 'openai',
            session: { agent: {}, runner: mockRunner, sessionId: 'test', provider: 'openai' },
          });

          expect(result.content).toBe('ok');
          expect(mockRunner.run).toHaveBeenCalledTimes(1);
          expect(mockRunner.run.mock.calls[0][2].signal).toBeInstanceOf(AbortSignal);
        });
      });
    });
  });

  describe('Agent SDK review sub-agent grants', () => {
    const validReviewJson = JSON.stringify({
      summary: 'Looks good overall',
      issues: [],
      suggestions: [],
      approved: true,
      traceProvenance: 'unavailable',
    });

    const createAnthropicAgentReviewConfigService = (): ConfigService =>
      ({
        get: jest.fn((key: string, defaultValue?: unknown) => {
          const values: Record<string, unknown> = {
            'stages.review.backend': 'agent',
            'stages.review.provider': 'anthropic',
            'stages.review.model': 'claude-sonnet-4-6',
            'ai.provider': 'anthropic',
            'ai.model': 'claude-sonnet-4-6',
            'ai.anthropicApiKey': 'test-key',
          };

          return key in values ? values[key] : defaultValue;
        }),
      }) as unknown as ConfigService;

    beforeEach(() => {
      mockLoadAnthropicAgentSdk.mockReset();
      jest.spyOn(console, 'log').mockImplementation(() => {});
    });

    it('grants the review agent SDK pass sub-agent tools', async () => {
      const mockQuery = jest.fn().mockReturnValue(Object.assign(
        (async function* () {
          yield { type: 'result', subtype: 'success', result: validReviewJson };
        })(),
        { close: jest.fn() }
      ));
      mockLoadAnthropicAgentSdk.mockResolvedValue({ query: mockQuery });
      const service = createStageAgentService(createAnthropicAgentReviewConfigService());

      await service.reviewCode('diff --git a/f b/f', [], '/tmp/repo');

      const options = mockQuery.mock.calls[0][0].options;
      expect(options.tools).toEqual(['Read', 'Glob', 'Grep', 'Bash', 'Task', 'Agent']);
      expect(options.allowedTools).toEqual(options.tools);
      expect(options.agents?.['wf-investigator']).toBeDefined();
    });

    describe('reviewCode delegation', () => {
      const investigationReports = '[R1] confirmed | claim: c';

      const runReview = async (opts?: Parameters<StageAgentService['reviewCode']>[6]) => {
        const mockQuery = jest.fn().mockReturnValue(Object.assign(
          (async function* () {
            yield { type: 'result', subtype: 'success', result: validReviewJson };
          })(),
          { close: jest.fn() }
        ));
        mockLoadAnthropicAgentSdk.mockResolvedValue({ query: mockQuery });
        const service = createStageAgentService(createAnthropicAgentReviewConfigService());

        await service.reviewCode('diff --git a/f b/f', ['G'], '/tmp/repo', undefined, undefined, undefined, opts);

        expect(mockQuery).toHaveBeenCalledTimes(1);
        const [{ prompt, options }] = mockQuery.mock.calls[0];
        return { prompt: prompt as string, options };
      };

      it('sends the code-delegated prompt and registers no investigator under code delegation', async () => {
        const { prompt, options } = await runReview({ delegation: 'code', investigationReports });

        expect(prompt).toContain(buildCodeDelegatedReviewPrompt({
          diff: 'diff --git a/f b/f', guidelines: ['G'], investigationReports,
        }));
        expect(options.tools).toEqual(['Read', 'Glob', 'Grep', 'Bash']);
        expect(options.agents).toBeUndefined();
      });

      it('sends the standard review prompt and registers the investigator without delegation', async () => {
        const { prompt, options } = await runReview();

        expect(prompt).toContain(buildReviewPrompt({ diff: 'diff --git a/f b/f', guidelines: ['G'] }));
        expect(options.agents?.['wf-investigator']).toBeDefined();
      });
    });

    it('withholds sub-agent tools and agents from a review agent SDK pass under code delegation', async () => {
      const mockQuery = jest.fn().mockReturnValue(Object.assign(
        (async function* () {
          yield { type: 'result', subtype: 'success', result: validReviewJson };
        })(),
        { close: jest.fn() }
      ));
      mockLoadAnthropicAgentSdk.mockResolvedValue({ query: mockQuery });
      const service = createStageAgentService(createAnthropicAgentReviewConfigService());

      await service.runApprovalPrompt({
        prompt: 'decide', systemPrompt: 'sys', repoDir: '/tmp/repo',
        backendOverride: 'agent', providerOverride: 'anthropic', delegation: 'code',
      }).catch(() => undefined);

      expect(mockQuery).toHaveBeenCalledTimes(1);
      const options = mockQuery.mock.calls[0][0].options;
      expect(options.tools).toEqual(['Read', 'Glob', 'Grep', 'Bash']);
      expect(options.agents).toBeUndefined();
    });

    it('withholds sub-agent tools and agents from an implement agent SDK pass', async () => {
      const mockQuery = jest.fn().mockReturnValue(Object.assign(
        (async function* () {
          yield { type: 'result', subtype: 'success', result: 'ok' };
        })(),
        { close: jest.fn() }
      ));
      mockLoadAnthropicAgentSdk.mockResolvedValue({ query: mockQuery });
      const service = createStageAgentService(createAnthropicAgentReviewConfigService());

      await service.runScreenshotPrompt({
        prompt: 'compare', systemPrompt: 'sys', repoDir: '/tmp/repo',
        screenshots: [{ path: '/designs/a.png', mediaType: 'image/png', base64: '' }],
        backendOverride: 'agent', providerOverride: 'anthropic',
      });

      expect(mockQuery).toHaveBeenCalledTimes(1);
      const options = mockQuery.mock.calls[0][0].options;
      expect(options.tools).not.toContain('Task');
      expect(options.tools).not.toContain('Agent');
      expect(options.agents).toBeUndefined();
    });
  });

  describe('outstanding sub-agent count', () => {
    const validReviewJson = JSON.stringify({
      summary: 'Looks good overall', issues: [], suggestions: [], approved: true, traceProvenance: 'unavailable',
    });
    const launchAck = 'Async agent launched successfully. agentId: b';
    const dispatchMessage = {
      type: 'assistant',
      message: { content: ['a', 'b'].map(id => ({
        type: 'tool_use', id, name: 'Task',
        input: { description: `Trace ${id}`, prompt: `Trace ${id}.`, subagent_type: 'wf-investigator' },
      })) },
    };
    const toolResultMessage = (id: string, text: string, isError = false) => ({
      type: 'user',
      message: {
        content: [{ type: 'tool_result', tool_use_id: id, content: text, ...(isError ? { is_error: true } : {}) }],
      },
    });
    const resultMessage = { type: 'result', subtype: 'success', result: validReviewJson, session_id: 'review-session' };
    const stream = (messages: Record<string, unknown>[]) => (async function* () {
      yield* messages;
    })();

    const createAnthropicAgentConfigService = (): ConfigService =>
      ({
        get: jest.fn((key: string, defaultValue?: unknown) => {
          const values: Record<string, unknown> = {
            'stages.review.backend': 'agent',
            'stages.review.provider': 'anthropic',
            'stages.review.model': 'claude-sonnet-4-6',
            'ai.provider': 'anthropic',
            'ai.model': 'claude-sonnet-4-6',
            'ai.anthropicApiKey': 'test-key',
          };
          return key in values ? values[key] : defaultValue;
        }),
      }) as unknown as ConfigService;

    const reviewViaAnthropicSdk = async (messages: Record<string, unknown>[]) => {
      const mockQuery = jest.fn().mockReturnValue(Object.assign(stream(messages), { close: jest.fn() }));
      mockLoadAnthropicAgentSdk.mockResolvedValue({ query: mockQuery });
      const service = createStageAgentService(createAnthropicAgentConfigService());
      const result = await service.reviewCode('diff --git a/f b/f', [], '/tmp/repo', undefined, undefined, undefined, {
        deferEpilogue: true,
      });
      expect(mockQuery).toHaveBeenCalledTimes(1);
      expect(mockQuery.mock.calls[0][0].options).toBeDefined();
      return result;
    };

    beforeEach(() => {
      mockLoadAnthropicAgentSdk.mockReset();
      spawnCli.mockReset();
      jest.spyOn(console, 'log').mockImplementation(() => {});
      jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
    });

    it('counts a sub-agent that only returned a launch acknowledgement on the Anthropic SDK path', async () => {
      const result = await reviewViaAnthropicSdk([
        dispatchMessage, toolResultMessage('a', 'Report for a'), toolResultMessage('b', launchAck), resultMessage,
      ]);

      expect(result.outstandingSubAgents).toBe(1);
    });

    it('returns on the first result without draining a stalled review stream on the Anthropic SDK path', async () => {
      const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
      const mockClose = jest.fn();
      const stalledStream = (async function* () {
        yield dispatchMessage;
        yield toolResultMessage('a', 'Report for a');
        yield toolResultMessage('b', launchAck);
        yield resultMessage;
        await new Promise(() => {});
      })();
      const mockQuery = jest.fn().mockReturnValue(Object.assign(stalledStream, { close: mockClose }));
      mockLoadAnthropicAgentSdk.mockResolvedValue({ query: mockQuery });
      const service = createStageAgentService(createAnthropicAgentConfigService());

      const result = await service.reviewCode('diff --git a/f b/f', [], '/tmp/repo', undefined, undefined, undefined, {
        deferEpilogue: true,
      });

      expect(result.outstandingSubAgents).toBe(1);
      expect(result.review.approved).toBe(true);
      expect(mockQuery).toHaveBeenCalledTimes(1);
      expect(mockQuery.mock.calls[0][0].prompt).toContain('diff --git a/f b/f');
      expect(mockClose).toHaveBeenCalledTimes(1);
      expect(mockClose.mock.calls[0]).toEqual([]);
      const warnMessages = appendSpy.mock.calls.filter(([level]) => level === 'WARN').map(([, message]) => message);
      expect(warnMessages.some(message => message.includes('stage.sdk.post-result-deadline'))).toBe(false);
    });

    it('reports zero when every sub-agent returned a result on the Anthropic SDK path', async () => {
      const result = await reviewViaAnthropicSdk([
        dispatchMessage, toolResultMessage('a', 'Report for a'), toolResultMessage('b', launchAck),
        toolResultMessage('b', 'Report for b'), resultMessage,
      ]);

      expect(result.outstandingSubAgents).toBe(0);
    });

    it('does not count an errored sub-agent result as outstanding on the Anthropic SDK path', async () => {
      const logSpy = jest.spyOn(logFileWriter, 'appendToLogFile');

      const result = await reviewViaAnthropicSdk([
        dispatchMessage, toolResultMessage('a', 'report a'), toolResultMessage('b', 'tool failed', true), resultMessage,
      ]);

      expect(result.outstandingSubAgents).toBe(0);
      expect(logSpy).toHaveBeenCalledWith(
        'INFO', expect.stringContaining('Sub-agent ended without a report'), expect.anything()
      );
    });

    it('does not count an empty sub-agent result as outstanding on the Anthropic SDK path', async () => {
      const logSpy = jest.spyOn(logFileWriter, 'appendToLogFile');

      const result = await reviewViaAnthropicSdk([
        dispatchMessage, toolResultMessage('a', 'report a'), toolResultMessage('b', '   '), resultMessage,
      ]);

      expect(result.outstandingSubAgents).toBe(0);
      expect(logSpy).toHaveBeenCalledWith(
        'INFO', expect.stringContaining('Sub-agent ended without a report'), expect.anything()
      );
    });

    it('does not count an errored sub-agent result as outstanding on the Claude CLI path', async () => {
      spawnCli.mockImplementationOnce(() => stream([
        dispatchMessage, toolResultMessage('a', 'report a'), toolResultMessage('b', 'tool failed', true), resultMessage,
      ]));
      const service = createStageAgentService(createClaudeCliReviewConfigService());

      const result = await service.reviewCode('diff --git a/f b/f', [], undefined, undefined, undefined, undefined, {
        deferEpilogue: true,
      });

      expect(spawnCli).toHaveBeenCalledTimes(1);
      expect(spawnCli.mock.calls[0][2]).toContain('diff --git a/f b/f');
      expect(result.outstandingSubAgents).toBe(0);
    });

    it('counts a sub-agent that only returned a launch acknowledgement on the Claude CLI path', async () => {
      spawnCli.mockImplementationOnce(() => stream([
        dispatchMessage, toolResultMessage('a', 'Report for a'), toolResultMessage('b', launchAck), resultMessage,
      ]));
      const service = createStageAgentService(createClaudeCliReviewConfigService());

      const result = await service.reviewCode('diff --git a/f b/f', [], undefined, undefined, undefined, undefined, {
        deferEpilogue: true,
      });

      expect(spawnCli).toHaveBeenCalledTimes(1);
      expect(spawnCli.mock.calls[0][2]).toContain('diff --git a/f b/f');
      expect(result.outstandingSubAgents).toBe(1);
    });
  });

  describe('Agent SDK plan sub-agent grants', () => {
    const validPlanJson = JSON.stringify({
      action: 'fix', summary: 'Fix it', steps: ['step 1'], estimatedComplexity: 'low', affectedFiles: [], risks: [],
    });

    const createAnthropicAgentPlanConfigService = (overrides: Record<string, unknown> = {}): ConfigService =>
      ({
        get: jest.fn((key: string, defaultValue?: unknown) => {
          const values: Record<string, unknown> = {
            'stages.plan.backend': 'agent',
            'stages.plan.provider': 'anthropic',
            'stages.plan.model': 'claude-sonnet-4-6',
            'ai.provider': 'anthropic',
            'ai.model': 'claude-sonnet-4-6',
            'ai.anthropicApiKey': 'test-key',
            ...overrides,
          };

          return key in values ? values[key] : defaultValue;
        }),
      }) as unknown as ConfigService;

    beforeEach(() => {
      mockLoadAnthropicAgentSdk.mockReset();
      jest.spyOn(console, 'log').mockImplementation(() => {});
    });

    afterEach(() => {
      jest.restoreAllMocks();
      jest.useRealTimers();
    });

    it('grants the plan agent SDK pass sub-agent tools', async () => {
      const mockQuery = jest.fn().mockReturnValue(Object.assign(
        (async function* () {
          yield { type: 'result', subtype: 'success', result: validPlanJson };
        })(),
        { close: jest.fn() }
      ));
      mockLoadAnthropicAgentSdk.mockResolvedValue({ query: mockQuery });
      const service = createStageAgentService(createAnthropicAgentPlanConfigService());

      await service.generatePlan({ action: 'fix', issueContent: 'Fix callback handling' });

      const options = mockQuery.mock.calls[0][0].options;
      expect(options.tools).toEqual(['Read', 'Glob', 'Grep', 'Bash', 'Task', 'Agent']);
      expect(options.allowedTools).toEqual(options.tools);
    });

    describe('code delegation', () => {
      const investigationReports = '[R1] confirmed | claim: c';
      const resolutionHistory = { repeatedIssues: [] };

      const runPlan = async (extra: Record<string, unknown>) => {
        const mockQuery = jest.fn().mockReturnValue(Object.assign(
          (async function* () {
            yield { type: 'result', subtype: 'success', result: validPlanJson };
          })(),
          { close: jest.fn() }
        ));
        mockLoadAnthropicAgentSdk.mockResolvedValue({ query: mockQuery });
        const service = createStageAgentService(createAnthropicAgentPlanConfigService());

        await service.generatePlan({ action: 'fix', issueContent: 'Fix callback handling', ...extra });

        expect(mockQuery).toHaveBeenCalledTimes(1);
        const [{ prompt, options }] = mockQuery.mock.calls[0];
        return { prompt: prompt as string, options };
      };

      it('sends the reports and omits the delegation fragments and investigator registration', async () => {
        const { prompt, options } = await runPlan({ delegation: 'code', investigationReports });

        expect(prompt).toContain(investigationReports);
        expect(prompt).toContain(planFileListingInstructions);
        expect(prompt).toContain(planStepPrinciples);
        expect(prompt).toContain(planChangePrinciple);
        expect(prompt).not.toContain(planSubAgentGuidance);
        expect(prompt).not.toContain(planDelegationOutputCheck);
        expect(options.tools).not.toContain('Task');
        expect(options.tools).not.toContain('Agent');
        expect(options.agents).toBeUndefined();
      });

      it('renders the resolution history without the sub-agent steps', async () => {
        const { prompt } = await runPlan({ delegation: 'code', investigationReports, resolutionHistory });

        expect(prompt).toContain(resolutionHistoryGuidance(resolutionHistory, { hasSubAgentTool: false }));
        expect(prompt).not.toContain(resolutionHistoryGuidance(resolutionHistory, { hasSubAgentTool: true }));
      });

      it('keeps the model-mode prompt and tools when delegation is unset', async () => {
        const { prompt, options } = await runPlan({ resolutionHistory });

        expect(prompt).toContain(planSubAgentGuidance);
        expect(prompt).toContain(planDelegationOutputCheck);
        expect(prompt).toContain(resolutionHistoryGuidance(resolutionHistory, { hasSubAgentTool: true }));
        expect(options.tools).toEqual(['Read', 'Glob', 'Grep', 'Bash', 'Task', 'Agent']);
        expect(options.agents?.['wf-investigator']).toBeDefined();
      });
    });

    it('counts only top-level wf-investigator dispatches from the SDK stream', async () => {
      const mockQuery = jest.fn().mockReturnValue(Object.assign(
        (async function* () {
          yield { type: 'assistant', message: { content: [
            { type: 'tool_use', id: 'a', name: 'Task', input: { subagent_type: 'wf-investigator' } },
            { type: 'tool_use', id: 'b', name: 'Agent', input: { subagent_type: 'general-purpose' } },
            { type: 'tool_use', id: 'c', name: 'Task', input: {} },
          ] } };
          yield { type: 'assistant', parent_tool_use_id: 'a', message: { content: [
            { type: 'tool_use', id: 'd', name: 'Task', input: { subagent_type: 'wf-investigator' } },
          ] } };
          yield { type: 'result', subtype: 'success', result: validPlanJson };
        })(),
        { close: jest.fn() }
      ));
      mockLoadAnthropicAgentSdk.mockResolvedValue({ query: mockQuery });
      const service = createStageAgentService(createAnthropicAgentPlanConfigService());

      const result = await service.generatePlan({ action: 'fix', issueContent: 'Fix callback handling' });

      expect(mockQuery).toHaveBeenCalledTimes(1);
      expect(result.subAgentDispatches).toBe(1);
    });

    describe('outstanding sub-agents', () => {
      const taskDispatch = {
        type: 'assistant',
        message: { content: [{
          type: 'tool_use', id: 'task-1', name: 'Task',
          input: { description: 'Trace it', prompt: 'Trace it.', subagent_type: 'wf-investigator', run_in_background: true },
        }] },
      };
      const launchAck = {
        type: 'user',
        message: { content: [{
          type: 'tool_result', tool_use_id: 'task-1', content: 'Async agent launched successfully. agentId: x',
        }] },
      };
      const taskNotification = { type: 'system', subtype: 'task_notification', tool_use_id: 'task-1' };
      const successResult = (summary: string) => ({
        type: 'result', subtype: 'success', session_id: 'plan-session',
        result: JSON.stringify({
          action: 'fix', summary, steps: ['step 1'], estimatedComplexity: 'low', affectedFiles: [], risks: [],
        }),
      });

      const runPlanWithStream = async (
        events: Iterable<Record<string, unknown>> | AsyncIterable<Record<string, unknown>>,
        issueContent: string,
        configOverrides: Record<string, unknown> = {}
      ) => {
        const mockClose = jest.fn();
        const mockQuery = jest.fn().mockReturnValue(Object.assign(
          (async function* () {
            yield* events;
          })(),
          { close: mockClose }
        ));
        mockLoadAnthropicAgentSdk.mockResolvedValue({ query: mockQuery });
        const service = createStageAgentService(createAnthropicAgentPlanConfigService(configOverrides));

        const result = await service.generatePlan({ action: 'fix', issueContent });

        expect(mockQuery).toHaveBeenCalledTimes(1);
        expect(mockQuery.mock.calls[0][0].prompt).toContain(issueContent);
        expect(mockClose).toHaveBeenCalledTimes(1);
        expect(mockClose.mock.calls[0]).toEqual([]);
        return result;
      };

      it('counts a background launch whose task_notification never arrives', async () => {
        const result = await runPlanWithStream(
          [taskDispatch, launchAck, successResult('Fix it')], 'Notification never arrives'
        );

        expect(result.outstandingSubAgents).toBe(1);
      });

      it('counts a dispatch that arrives after the SDK result', async () => {
        const result = await runPlanWithStream([successResult('Fix it'), taskDispatch], 'Dispatch after result');

        expect(result.subAgentDispatches).toBe(1);
        expect(result.outstandingSubAgents).toBe(1);
      });

      it('prints the latest SDK cost from a message drained after the first result on the plan closing line', async () => {
        const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => {});

        const result = await runPlanWithStream(
          [
            { ...successResult('Fix it'), total_cost_usd: 0.01 },
            { type: 'result', subtype: 'success', session_id: 'plan-session', total_cost_usd: 0.045 },
          ],
          'Cost after result'
        );

        expect(result.plan.summary).toBe('Fix it');
        const adapterLines = appendSpy.mock.calls.filter(call => call[2] === 'llm-adapter').map(call => String(call[1]));
        expect(adapterLines.at(-1)).toMatch(
          /^llm\.adapter call=\d+ resolved-provider=anthropic resolved-model=\S+ status=ok cost=\$0\.0450$/
        );
      });

      it('stops draining after the stage inactivity timeout once the result has arrived', async () => {
        const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => {});
        const stalledStream = (async function* () {
          yield taskDispatch;
          yield launchAck;
          yield successResult('Fix it');
          await new Promise(() => {});
        })();

        const result = await runPlanWithStream(stalledStream, 'Stalled stream', {
          'stages.plan.inactivityMs': 20,
        });

        expect(result.plan.summary).toBe('Fix it');
        expect(result.outstandingSubAgents).toBe(1);
        expect(appendSpy).toHaveBeenCalled();
        const warnMessages = appendSpy.mock.calls.filter(([level]) => level === 'WARN').map(([, message]) => message);
        expect(warnMessages).toContain('stage.sdk.post-result-deadline budgetMs=20');
      });

      it('keeps the plan when the SDK stream rejects after the result', async () => {
        const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => {});
        const failingStream = (async function* () {
          yield taskDispatch;
          yield launchAck;
          yield successResult('Fix it');
          throw new Error('stream reset');
        })();

        const result = await runPlanWithStream(failingStream, 'Stream rejects after result');

        expect(result.plan.summary).toBe('Fix it');
        expect(result.outstandingSubAgents).toBe(1);
        expect(appendSpy).toHaveBeenCalled();
        const warnMessages = appendSpy.mock.calls.filter(([level]) => level === 'WARN').map(([, message]) => message);
        expect(warnMessages).toContain('stage.sdk.post-result-read-failed error=stream reset');
      });

      it('stops draining at the total post-result budget while messages keep arriving', async () => {
        jest.useFakeTimers();
        const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => {});
        let resolveResumed: () => void = () => {};
        const resumedAfterResult = new Promise<void>(resolve => {
          resolveResumed = resolve;
        });
        const chattyStream = (async function* () {
          yield taskDispatch;
          yield launchAck;
          yield successResult('Fix it');
          resolveResumed();
          while (true) {
            await new Promise(resolve => setTimeout(resolve, 10_000));
            yield { type: 'system', subtype: 'status' };
          }
        })();

        const run = runPlanWithStream(chattyStream, 'Chatty stream', { 'stages.plan.inactivityMs': 0 });
        await resumedAfterResult;
        await jest.advanceTimersByTimeAsync(30000);
        const result = await run;

        expect(result.plan.summary).toBe('Fix it');
        expect(appendSpy).toHaveBeenCalled();
        const warnMessages = appendSpy.mock.calls.filter(([level]) => level === 'WARN').map(([, message]) => message);
        expect(warnMessages).toContain('stage.sdk.post-result-deadline budgetMs=30000');
      });

      it('caps the post-result drain when stages.plan.inactivityMs is 0', async () => {
        jest.useFakeTimers();
        const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => {});
        let resolveResumed: () => void = () => {};
        const resumedAfterResult = new Promise<void>(resolve => {
          resolveResumed = resolve;
        });
        const stalledStream = (async function* () {
          yield taskDispatch;
          yield launchAck;
          yield successResult('Fix it');
          resolveResumed();
          await new Promise(() => {});
        })();

        const run = runPlanWithStream(stalledStream, 'Unbounded setting', { 'stages.plan.inactivityMs': 0 });
        await resumedAfterResult;
        await jest.advanceTimersByTimeAsync(30000);
        const result = await run;

        expect(result.plan.summary).toBe('Fix it');
        expect(result.outstandingSubAgents).toBe(1);
        expect(appendSpy).toHaveBeenCalled();
        const warnMessages = appendSpy.mock.calls.filter(([level]) => level === 'WARN').map(([, message]) => message);
        expect(warnMessages).toContain('stage.sdk.post-result-deadline budgetMs=30000');
      });

      it('reports zero outstanding when the task notification precedes the SDK result', async () => {
        const result = await runPlanWithStream(
          [taskDispatch, launchAck, taskNotification, successResult('Fix it')], 'Notification first'
        );

        expect(result.outstandingSubAgents).toBe(0);
      });

      it('clears a background brief whose task_notification follows the SDK result', async () => {
        const result = await runPlanWithStream(
          [taskDispatch, launchAck, successResult('Fix it'), taskNotification], 'Notification after result'
        );

        expect(result.outstandingSubAgents).toBe(0);
        expect(result.plan.summary).toBe('Fix it');
      });

      it('keeps the first SDK result when a second result follows', async () => {
        const result = await runPlanWithStream(
          [taskDispatch, launchAck, successResult('First plan'), successResult('Second plan')], 'Two results'
        );

        expect(result.plan.summary).toBe('First plan');
      });

      it('fails loudly when the SDK success result has empty text', async () => {
        const investigatorDispatch = {
          type: 'assistant',
          message: { content: ['a', 'b'].map(id => ({
            type: 'tool_use', id, name: 'Agent',
            input: { description: `Trace ${id}`, prompt: `Trace ${id}.`, subagent_type: 'wf-investigator' },
          })) },
        };
        const mockClose = jest.fn();
        const mockQuery = jest.fn().mockReturnValue(Object.assign(
          (async function* () {
            yield investigatorDispatch;
            yield { type: 'result', subtype: 'success', result: '', session_id: 'plan-session' };
          })(),
          { close: mockClose }
        ));
        mockLoadAnthropicAgentSdk.mockResolvedValue({ query: mockQuery });
        jest.spyOn(console, 'log').mockImplementation(() => {});
        const service = createStageAgentService(createAnthropicAgentPlanConfigService());

        await expect(service.generatePlan({ action: 'fix', issueContent: 'Empty SDK result' }))
          .rejects.toThrow('Claude Agent SDK finished without returning a result.');

        expect(mockQuery).toHaveBeenCalledTimes(1);
        expect(mockQuery.mock.calls[0][0].prompt).toContain('Empty SDK result');
        expect(mockClose).toHaveBeenCalledTimes(1);
        expect(mockClose.mock.calls[0]).toEqual([]);
      });
    });
  });

  describe('Anthropic stage tool activity narration', () => {
    const validPlanJson = JSON.stringify({
      action: 'fix', summary: 'Fix it', steps: ['step 1'], estimatedComplexity: 'low', affectedFiles: [], risks: [],
    });

    const createAnthropicPlanConfigService = (backend: 'cli' | 'agent'): ConfigService =>
      ({
        get: jest.fn((key: string, defaultValue?: unknown) => {
          const values: Record<string, unknown> = {
            'stages.plan.backend': backend,
            'stages.plan.provider': 'anthropic',
            'stages.plan.model': 'claude-sonnet-4-6',
            'ai.provider': 'anthropic',
            'ai.model': 'claude-sonnet-4-6',
            'ai.anthropicApiKey': 'test-key',
          };
          return key in values ? values[key] : defaultValue;
        }),
      }) as unknown as ConfigService;

    async function* createMockToolStream() {
      yield {
        type: 'assistant',
        message: {
          content: [
            { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'yarn build' } },
            { type: 'tool_use', id: 't2', name: 'Read', input: { file_path: 'src/a.ts' } },
          ],
        },
      };
      yield { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } };
      yield {
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 't2', is_error: true, content: 'no such file' }] },
      };
      yield { type: 'result', subtype: 'success', result: validPlanJson };
    }

    beforeEach(() => {
      spawnCli.mockClear();
      mockLoadAnthropicAgentSdk.mockReset();
      jest.spyOn(console, 'log').mockImplementation(() => {});
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('narrates tool starts and results for the Claude CLI stage runner', async () => {
      spawnCli.mockReturnValue(createMockToolStream());
      const service = createStageAgentService(createAnthropicPlanConfigService('cli'));
      const onProgress = jest.fn();

      const runner = (service as any).runCliStagePrompt.bind(service);
      const result = await runner({ stage: 'plan', prompt: 'test', systemPrompt: 'sys', onProgress });

      expect(spawnCli).toHaveBeenCalledTimes(1);
      expect(spawnCli).toHaveBeenCalledWith([], expect.any(String), 'test', undefined, expect.any(Number), undefined);
      expect(result).toMatchObject({ content: validPlanJson });
      expect(onProgress.mock.calls).toEqual([
        ['  Running: Bash(yarn build)'],
        ['  Running: Read(src/a.ts)'],
        ['  Tool failed: no such file'],
      ]);
    });

    it('logs the full text of a failed tool result even when no progress callback prints it', async () => {
      const failureText = `Output does not match required schema: root: must have required property 'approvalReason' ${'x'.repeat(80)}`;
      async function* failingStream() {
        yield { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: failureText }] } };
        yield { type: 'result', subtype: 'success', result: validPlanJson };
      }
      spawnCli.mockReturnValue(failingStream());
      const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
      const service = createStageAgentService(createAnthropicPlanConfigService('cli'));

      const runner = (service as any).runCliStagePrompt.bind(service);
      await runner({ stage: 'plan', prompt: 'test', systemPrompt: 'sys' });

      expect(appendSpy).toHaveBeenCalledWith('WARN', expect.stringContaining(failureText), expect.any(String));
    });

    it('truncates long Claude tool failure text to 80 characters in progress output', async () => {
      async function* failingStream() {
        yield { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'y'.repeat(100) }] } };
        yield { type: 'result', subtype: 'success', result: validPlanJson };
      }
      spawnCli.mockReturnValue(failingStream());
      const service = createStageAgentService(createAnthropicPlanConfigService('cli'));
      const onProgress = jest.fn();

      const runner = (service as any).runCliStagePrompt.bind(service);
      await runner({ stage: 'plan', prompt: 'test', systemPrompt: 'sys', onProgress });

      const calls = onProgress.mock.calls.map(call => call[0]);
      expect(calls).toContain(`  Tool failed: ${'y'.repeat(77)}...`);

      jest.restoreAllMocks();
    });

    it('logs each StructuredOutput call with its author and the CLI answer, even on success', async () => {
      async function* structuredOutputStream() {
        yield { type: 'assistant', parent_tool_use_id: 'agent-9', message: { content: [
          { type: 'tool_use', id: 'so-1', name: 'StructuredOutput', input: { summary: 'abc' } },
        ] } };
        yield { type: 'user', message: { content: [
          { type: 'tool_result', tool_use_id: 'so-1', content: 'Structured output provided successfully' },
        ] } };
        yield { type: 'result', subtype: 'success', result: validPlanJson };
      }
      spawnCli.mockReturnValue(structuredOutputStream());
      const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
      const service = createStageAgentService(createAnthropicPlanConfigService('cli'));

      const runner = (service as any).runCliStagePrompt.bind(service);
      await runner({ stage: 'plan', prompt: 'test', systemPrompt: 'sys' });

      expect(appendSpy).toHaveBeenCalledWith(
        'INFO', expect.stringMatching(/StructuredOutput call parent=agent-9 inputChars=\d+/), expect.any(String)
      );
      expect(appendSpy).toHaveBeenCalledWith(
        'INFO', expect.stringContaining('StructuredOutput result: Structured output provided successfully'),
        expect.any(String)
      );
    });

    it.each([
      ['true', { run_in_background: true }],
      ['false', { run_in_background: false }],
      ['unset', {}],
    ])('logs runInBackground=%s for a sub-agent dispatch and the launch acknowledgement', async (expected, flags) => {
      async function* dispatchStream() {
        yield { type: 'assistant', message: { content: [
          { type: 'tool_use', id: 'd1', name: 'Agent', input: { description: 'Trace callers', prompt: 'Trace.', ...flags } },
        ] } };
        yield { type: 'user', message: { content: [
          { type: 'tool_result', tool_use_id: 'd1', content: 'Async agent launched successfully.\nagentId: abc' },
        ] } };
        yield { type: 'result', subtype: 'success', result: validPlanJson };
      }
      spawnCli.mockReturnValue(dispatchStream());
      const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
      const service = createStageAgentService(createAnthropicPlanConfigService('cli'));

      const runner = (service as any).runCliStagePrompt.bind(service);
      await runner({ stage: 'plan', prompt: 'test', systemPrompt: 'sys' });

      expect(appendSpy).toHaveBeenCalledWith(
        'INFO', `  [claude-cli] Sub-agent dispatch (Trace callers) runInBackground=${expected}`, 'sub-agent-dispatch'
      );
      expect(appendSpy).toHaveBeenCalledWith(
        'INFO', '  [claude-cli] Sub-agent launch ack (Trace callers): Async agent launched successfully.\nagentId: abc',
        'sub-agent-dispatch'
      );
    });

    it('labels a main-agent StructuredOutput call as parent=main', async () => {
      async function* mainAgentStream() {
        yield { type: 'assistant', message: { content: [
          { type: 'tool_use', id: 'so-2', name: 'StructuredOutput', input: {} },
        ] } };
        yield { type: 'result', subtype: 'success', result: validPlanJson };
      }
      spawnCli.mockReturnValue(mainAgentStream());
      const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
      const service = createStageAgentService(createAnthropicPlanConfigService('cli'));

      const runner = (service as any).runCliStagePrompt.bind(service);
      await runner({ stage: 'plan', prompt: 'test', systemPrompt: 'sys' });

      expect(appendSpy).toHaveBeenCalledWith('INFO', expect.stringContaining('parent=main'), expect.any(String));
    });

    it('emits no tool lines for malformed, empty, or unrelated blocks', async () => {
      async function* malformedStream() {
        yield { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash' }, { type: 'tool_use', id: 't9', name: 'Bash', input: {} }, { type: 'text', text: 'hi' }, null] } };
        yield { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: '' }, { type: 'tool_result', content: 'no id' }] } };
        yield { type: 'user', message: { content: 'not-an-array' } };
        yield { type: 'result', subtype: 'success', result: validPlanJson };
      }
      spawnCli.mockReturnValue(malformedStream());
      const service = createStageAgentService(createAnthropicPlanConfigService('cli'));
      const onProgress = jest.fn();

      const runner = (service as any).runCliStagePrompt.bind(service);
      await runner({ stage: 'plan', prompt: 'test', systemPrompt: 'sys', onProgress });

      expect(onProgress.mock.calls).toEqual([]);
    });

    it('keeps the claude-cli tag on progress lines for stages other than plan', async () => {
      async function* bashStream() {
        yield { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] } };
        yield { type: 'result', subtype: 'success', result: 'done' };
      }
      spawnCli.mockReturnValue(bashStream());
      const service = createStageAgentService(createAnthropicPlanConfigService('cli'));
      const onProgress = jest.fn();

      const runner = (service as any).runCliStagePrompt.bind(service);
      await runner({ stage: 'implement', prompt: 'test', systemPrompt: 'sys', onProgress });

      expect(onProgress.mock.calls).toEqual([['  [claude-cli] Running: Bash(ls)']]);
    });

    it('omits sub-agent task progress lines from the stage output', async () => {
      async function* taskProgressStream() {
        yield { type: 'system', subtype: 'task_progress', task_id: 'task-1', description: 'Investigating', summary: 'Tracing call sites', last_tool_name: 'Grep' };
        yield { type: 'system', subtype: 'status', status: 'compacting' };
        yield { type: 'result', subtype: 'success', result: validPlanJson };
      }
      spawnCli.mockReturnValue(taskProgressStream());
      const service = createStageAgentService(createAnthropicPlanConfigService('cli'));
      const onProgress = jest.fn();

      const runner = (service as any).runCliStagePrompt.bind(service);
      await runner({ stage: 'plan', prompt: 'test', systemPrompt: 'sys', onProgress });

      expect(onProgress.mock.calls).toEqual([['  Status: compacting']]);
    });

    it('skips tools with empty input other than Bash, Read, Grep, and Glob', async () => {
      async function* emptyInputStream() {
        yield { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'WebFetch', input: {} }] } };
        yield { type: 'result', subtype: 'success', result: validPlanJson };
      }
      spawnCli.mockReturnValue(emptyInputStream());
      const service = createStageAgentService(createAnthropicPlanConfigService('cli'));
      const onProgress = jest.fn();

      const runner = (service as any).runCliStagePrompt.bind(service);
      await runner({ stage: 'plan', prompt: 'test', systemPrompt: 'sys', onProgress });

      expect(onProgress.mock.calls).toEqual([]);
    });

    it('narrates tool use when the assistant message also contains text', async () => {
      async function* mixedStream() {
        yield {
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'checking' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] },
        };
        yield { type: 'result', subtype: 'success', result: validPlanJson };
      }
      spawnCli.mockReturnValue(mixedStream());
      const service = createStageAgentService(createAnthropicPlanConfigService('cli'));
      const onProgress = jest.fn();

      const runner = (service as any).runCliStagePrompt.bind(service);
      await runner({ stage: 'plan', prompt: 'test', systemPrompt: 'sys', onProgress });

      expect(onProgress.mock.calls).toEqual([['  Running: Bash(ls)']]);
    });

    it('logs the full sub-agent brief and report for Task tool calls instead of narrating them', async () => {
      const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
      const brief = 'Trace callers of refund().\nCite file:line evidence only.';
      const report = 'refund() is called from src/api.js:12 behind an admin flag.';
      async function* taskStream() {
        yield {
          type: 'assistant',
          message: { content: [{ type: 'tool_use', id: 't1', name: 'Task', input: { description: 'Trace callers', prompt: brief } }] },
        };
        yield { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: report }] }] } };
        yield { type: 'result', subtype: 'success', result: validPlanJson };
      }
      spawnCli.mockReturnValue(taskStream());
      const service = createStageAgentService(createAnthropicPlanConfigService('cli'));
      const onProgress = jest.fn();

      const runner = (service as any).runCliStagePrompt.bind(service);
      await runner({ stage: 'plan', prompt: 'test', systemPrompt: 'sys', onProgress });

      expect(spawnCli).toHaveBeenCalledTimes(1);
      expect(spawnCli).toHaveBeenCalledWith([], expect.any(String), 'test', undefined, expect.any(Number), undefined);
      expect(onProgress.mock.calls).toEqual([['  Running: Task(Trace callers)']]);
      expect(appendSpy.mock.calls).toContainEqual(['INFO', `  [claude-cli] Sub-agent brief (Trace callers):\n${brief}`, 'sub-agent']);
      expect(appendSpy.mock.calls).toContainEqual(['INFO', `  [claude-cli] Sub-agent report (Trace callers):\n${report}`, 'sub-agent']);
    });

    it('logs the sub-agent brief and report when no progress callback is supplied', async () => {
      const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
      async function* taskStream() {
        yield {
          type: 'assistant',
          message: { content: [{ type: 'tool_use', id: 't1', name: 'Task', input: { description: 'Trace callers', prompt: 'Trace refund().' } }] },
        };
        yield { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'Report' }] } };
        yield { type: 'result', subtype: 'success', result: validPlanJson };
      }
      spawnCli.mockReturnValue(taskStream());
      const service = createStageAgentService(createAnthropicPlanConfigService('cli'));

      const runner = (service as any).runCliStagePrompt.bind(service);
      await runner({ stage: 'plan', prompt: 'test', systemPrompt: 'sys' });

      expect(appendSpy.mock.calls).toContainEqual(['INFO', '  [claude-cli] Sub-agent brief (Trace callers):\nTrace refund().', 'sub-agent']);
      expect(appendSpy.mock.calls).toContainEqual(['INFO', '  [claude-cli] Sub-agent report (Trace callers):\nReport', 'sub-agent']);
    });

    it('logs a background sub-agent report from its task notification', async () => {
      const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
      const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-subagent-output-'));
      const outputFile = path.join(outputDir, 'task.output');
      const transcript = [
        { type: 'user', message: { role: 'user', content: 'Trace refund().' } },
        { type: 'attachment' },
        { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'r1', name: 'Read', input: {} }] } },
        { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'r1', content: 'ok' }] } },
        {
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: 'Full report: refund() is only reachable' },
              { type: 'text', text: 'behind the admin flag (src/api.js:12).' },
            ],
          },
        },
      ];
      fs.writeFileSync(outputFile, transcript.map(entry => JSON.stringify(entry)).join('\n'));
      async function* backgroundTaskStream() {
        yield {
          type: 'assistant',
          message: { content: [{ type: 'tool_use', id: 't1', name: 'Agent', input: { description: 'Trace callers', prompt: 'Trace refund().' } }] },
        };
        yield {
          type: 'user',
          message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'Async agent launched successfully.\nagentId: abc' }] }] },
        };
        yield { type: 'system', subtype: 'task_notification', tool_use_id: 't1', status: 'completed', summary: 'short', output_file: outputFile };
        yield { type: 'result', subtype: 'success', result: validPlanJson };
      }
      spawnCli.mockReturnValue(backgroundTaskStream());
      const service = createStageAgentService(createAnthropicPlanConfigService('cli'));
      const onProgress = jest.fn();

      const runner = (service as any).runCliStagePrompt.bind(service);
      await runner({ stage: 'plan', prompt: 'test', systemPrompt: 'sys', onProgress });
      fs.rmSync(outputDir, { recursive: true, force: true });

      expect(spawnCli).toHaveBeenCalledTimes(1);
      expect(spawnCli).toHaveBeenCalledWith([], expect.any(String), 'test', undefined, expect.any(Number), undefined);
      expect(onProgress.mock.calls).toEqual([['  Running: Agent(Trace callers)']]);
      expect(appendSpy.mock.calls).toContainEqual(['INFO', '  [claude-cli] Sub-agent brief (Trace callers):\nTrace refund().', 'sub-agent']);
      expect(appendSpy.mock.calls).toContainEqual(['INFO', '  [claude-cli] Sub-agent report (Trace callers):\nFull report: refund() is only reachable\nbehind the admin flag (src/api.js:12).', 'sub-agent']);
      expect(appendSpy.mock.calls.filter(call => call[2] === 'sub-agent')).toHaveLength(2);
    });

    it('falls back to the task notification summary when the output file is unreadable', async () => {
      const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
      async function* backgroundTaskStream() {
        yield {
          type: 'assistant',
          message: { content: [{ type: 'tool_use', id: 't1', name: 'Task', input: { description: 'Trace callers', prompt: 'Trace refund().' } }] },
        };
        yield {
          type: 'user',
          message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'Async agent launched successfully.\nagentId: abc' }] },
        };
        yield { type: 'system', subtype: 'task_notification', tool_use_id: 't1', status: 'completed', summary: 'Only the summary survived.', output_file: '/nonexistent/task.output' };
        yield { type: 'result', subtype: 'success', result: validPlanJson };
      }
      spawnCli.mockReturnValue(backgroundTaskStream());
      const service = createStageAgentService(createAnthropicPlanConfigService('cli'));
      const onProgress = jest.fn();

      const runner = (service as any).runCliStagePrompt.bind(service);
      await runner({ stage: 'plan', prompt: 'test', systemPrompt: 'sys', onProgress });

      expect(spawnCli).toHaveBeenCalledTimes(1);
      expect(spawnCli).toHaveBeenCalledWith([], expect.any(String), 'test', undefined, expect.any(Number), undefined);
      expect(appendSpy.mock.calls).toContainEqual(['INFO', '  [claude-cli] Sub-agent report (Trace callers):\nOnly the summary survived.', 'sub-agent']);
      expect(onProgress.mock.calls).toEqual([['  Running: Task(Trace callers)']]);
    });

    const runBackgroundReport = async (
      assistantRecords: { text: string; stopReason: string }[],
      summary: string,
    ) => {
      const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
      const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-subagent-output-'));
      const outputFile = path.join(outputDir, 'task.output');
      const transcript = assistantRecords.map(({ text, stopReason }) => ({
        type: 'assistant',
        message: { role: 'assistant', stop_reason: stopReason, content: [{ type: 'text', text }] },
      }));
      fs.writeFileSync(outputFile, transcript.map(entry => JSON.stringify(entry)).join('\n'));
      async function* backgroundTaskStream() {
        yield {
          type: 'assistant',
          message: { content: [{ type: 'tool_use', id: 't1', name: 'Agent', input: { description: 'Trace callers', prompt: 'Trace refund().' } }] },
        };
        yield {
          type: 'user',
          message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'Async agent launched successfully.\nagentId: abc' }] }] },
        };
        yield { type: 'system', subtype: 'task_notification', tool_use_id: 't1', status: 'completed', summary, output_file: outputFile };
        yield { type: 'result', subtype: 'success', result: validPlanJson };
      }
      spawnCli.mockReturnValue(backgroundTaskStream());
      const service = createStageAgentService(createAnthropicPlanConfigService('cli'));

      const runner = (service as any).runCliStagePrompt.bind(service);
      await runner({ stage: 'plan', prompt: 'test', systemPrompt: 'sys', onProgress: jest.fn() });
      fs.rmSync(outputDir, { recursive: true, force: true });

      expect(spawnCli).toHaveBeenCalledTimes(1);
      return { appendSpy, outputFile };
    };

    it('uses the final answer, not earlier narration', async () => {
      const { appendSpy } = await runBackgroundReport(
        [
          { text: 'Plan mode is active, so I will keep to read-only lookups.', stopReason: 'tool_use' },
          { text: 'All answers are below (src/api.js:12).', stopReason: 'end_turn' },
        ],
        'short',
      );

      expect(appendSpy).toHaveBeenCalled();
      expect(appendSpy.mock.calls).toContainEqual(['INFO', '  [claude-cli] Sub-agent report (Trace callers):\nAll answers are below (src/api.js:12).', 'sub-agent']);
    });

    it('skips narration that is written after the final answer', async () => {
      const { appendSpy } = await runBackgroundReport(
        [
          { text: 'All answers are below (src/api.js:12).', stopReason: 'end_turn' },
          { text: 'Checking one more file before I stop.', stopReason: 'tool_use' },
        ],
        'short',
      );

      expect(appendSpy.mock.calls).toContainEqual(['INFO', '  [claude-cli] Sub-agent report (Trace callers):\nAll answers are below (src/api.js:12).', 'sub-agent']);
    });

    it('says the transcript is not yet flushed when only narration exists', async () => {
      const { appendSpy, outputFile } = await runBackgroundReport(
        [{ text: 'Plan mode is active, so I will keep to read-only lookups.', stopReason: 'tool_use' }],
        'Agent finished',
      );

      expect(appendSpy).toHaveBeenCalled();
      expect(appendSpy.mock.calls).toContainEqual(['INFO', `  [claude-cli] Sub-agent report (Trace callers):\nAgent finished\n(transcript not yet flushed: ${outputFile})`, 'sub-agent']);
    });

    it('logs a brief before its report when both arrive in one message in reverse order', async () => {
      const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
      async function* reversedStream() {
        yield {
          type: 'assistant',
          message: {
            content: [
              { type: 'tool_result', tool_use_id: 't1', content: 'Report' },
              { type: 'tool_use', id: 't1', name: 'Task', input: { description: 'Trace callers', prompt: 'Trace refund().' } },
            ],
          },
        };
        yield { type: 'result', subtype: 'success', result: validPlanJson };
      }
      spawnCli.mockReturnValue(reversedStream());
      const service = createStageAgentService(createAnthropicPlanConfigService('cli'));

      const runner = (service as any).runCliStagePrompt.bind(service);
      await runner({ stage: 'plan', prompt: 'test', systemPrompt: 'sys' });

      const logged = appendSpy.mock.calls.filter(call => call[2] === 'sub-agent');
      expect(logged).toEqual([
        ['INFO', '  [claude-cli] Sub-agent brief (Trace callers):\nTrace refund().', 'sub-agent'],
        ['INFO', '  [claude-cli] Sub-agent report (Trace callers):\nReport', 'sub-agent'],
      ]);
    });

    it('logs no report when the sub-agent result text is empty', async () => {
      const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
      async function* emptyReportStream() {
        yield {
          type: 'assistant',
          message: { content: [{ type: 'tool_use', id: 't1', name: 'Task', input: { description: 'Trace callers', prompt: 'Trace refund().' } }] },
        };
        yield { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: '   ' }] } };
        yield { type: 'result', subtype: 'success', result: validPlanJson };
      }
      spawnCli.mockReturnValue(emptyReportStream());
      const service = createStageAgentService(createAnthropicPlanConfigService('cli'));
      const onProgress = jest.fn();

      const runner = (service as any).runCliStagePrompt.bind(service);
      await runner({ stage: 'plan', prompt: 'test', systemPrompt: 'sys', onProgress });

      const logged = appendSpy.mock.calls.filter(call => call[2] === 'sub-agent');
      expect(logged).toEqual([
        ['INFO', '  [claude-cli] Sub-agent brief (Trace callers):\nTrace refund().', 'sub-agent'],
        ['INFO', '  [claude-cli] Sub-agent ended without a report (Trace callers)', 'sub-agent'],
      ]);
      expect(onProgress.mock.calls).toEqual([['  Running: Task(Trace callers)']]);
    });

    it('only narrates the start of an SDK sub-agent task', async () => {
      async function* taskStream() {
        yield {
          type: 'assistant',
          message: { content: [{ type: 'tool_use', id: 't1', name: 'Task', input: { description: 'Trace callers', prompt: 'Trace refund().' } }] },
        };
        yield { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'Report' }] } };
        yield { type: 'result', subtype: 'success', result: validPlanJson };
      }
      const mockQuery = jest.fn().mockReturnValue(Object.assign(taskStream(), { close: jest.fn() }));
      mockLoadAnthropicAgentSdk.mockResolvedValue({ query: mockQuery });
      const service = createStageAgentService(createAnthropicPlanConfigService('agent'));
      const onProgress = jest.fn();

      const runner = (service as any).runAnthropicStagePrompt.bind(service);
      await runner({ stage: 'plan', prompt: 'test', systemPrompt: 'sys', onProgress });

      expect(mockQuery).toHaveBeenCalledTimes(1);
      expect(mockQuery).toHaveBeenCalledWith({
        prompt: 'test',
        options: expect.objectContaining({
          model: 'claude-sonnet-4-6',
          canUseTool: expect.any(Function),
          env: expect.objectContaining({ ANTHROPIC_API_KEY: 'test-key' }),
        }),
      });
      expect(onProgress.mock.calls).toEqual([['  [claude-agent-sdk] Running: Task(Trace callers)']]);
    });

    it('narrates tool starts and results for the Anthropic Agent SDK plan path', async () => {
      const mockClose = jest.fn();
      const mockQuery = jest.fn().mockReturnValue(Object.assign(createMockToolStream(), { close: mockClose }));
      mockLoadAnthropicAgentSdk.mockResolvedValue({ query: mockQuery });
      const service = createStageAgentService(createAnthropicPlanConfigService('agent'));
      const onProgress = jest.fn();

      const runner = (service as any).runAnthropicStagePrompt.bind(service);
      const result = await runner({ stage: 'plan', prompt: 'test', systemPrompt: 'sys', onProgress });

      expect(mockQuery).toHaveBeenCalledTimes(1);
      expect(mockQuery).toHaveBeenCalledWith({
        prompt: 'test',
        options: expect.objectContaining({
          model: 'claude-sonnet-4-6',
          canUseTool: expect.any(Function),
          env: expect.objectContaining({ ANTHROPIC_API_KEY: 'test-key' }),
        }),
      });
      expect(mockClose).toHaveBeenCalled();
      expect(result).toMatchObject({ content: validPlanJson });
      expect(onProgress.mock.calls).toEqual([
        ['  [claude-agent-sdk] Running: Bash(yarn build)'],
        ['  [claude-agent-sdk] Running: Read(src/a.ts)'],
        ['  [claude-agent-sdk] Tool failed: no such file'],
      ]);
    });
  });

  describe('CLI plan sub-agent grants', () => {
    const createClaudeCliPlanConfigService = (): ConfigService =>
      ({
        get: jest.fn((key: string, defaultValue?: unknown) => {
          const values: Record<string, unknown> = {
            'stages.plan.backend': 'cli',
            'stages.plan.provider': 'anthropic',
            'stages.plan.model': 'claude-sonnet-4-5-20250514',
            'ai.provider': 'anthropic',
            'ai.model': 'claude-sonnet-4-5-20250514',
          };

          return key in values ? values[key] : defaultValue;
        }),
      }) as unknown as ConfigService;

    beforeEach(() => {
      spawnCli.mockReset();
      buildCliArgs.mockClear();
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('passes agents to buildCliArgs and appends the launch suffix for the plan stage', async () => {
      spawnCli.mockReturnValue((async function* () {
        yield {
          type: 'result', subtype: 'success', session_id: 'agents-session',
          result: JSON.stringify({
            action: 'fix', summary: 'Fix it', steps: ['step 1'], estimatedComplexity: 'low',
            affectedFiles: [], risks: [],
          }),
        };
      })());
      const service = createStageAgentService(createClaudeCliPlanConfigService());

      await service.generatePlan({ action: 'fix', issueContent: 'Agents pin' });

      expect(buildCliArgs).toHaveBeenCalledTimes(1);
      const args = buildCliArgs.mock.calls[0][0];
      expect(args.agents).toBeDefined();
      expect(args.tools).toEqual(expect.arrayContaining(['Task', 'Agent']));
      expect(args.prompt).toContain('To dispatch it, call the Task tool');
    });

    it('appends the launch suffix to a review prompt but not to an implement prompt naming wf-investigator', async () => {
      const service = createStageAgentService(createClaudeCliPlanConfigService());
      const runCliStagePrompt = jest.fn().mockResolvedValue({ content: 'reply' });
      Object.assign(service as unknown as Record<string, unknown>, { runCliStagePrompt });
      const launchSuffix = 'To dispatch it, call the Task tool';
      const common = {
        prompt: 'dispatch wf-investigator', systemPrompt: 'sys', repoDir: '/repo',
        backendOverride: 'cli' as const, providerOverride: 'anthropic' as const,
      };

      await service.runApprovalPrompt(common);
      await service.runScreenshotPrompt({
        ...common, screenshots: [{ path: '/designs/a.png', mediaType: 'image/png', base64: '' }],
      });

      expect(runCliStagePrompt).toHaveBeenCalledTimes(2);
      expect(runCliStagePrompt.mock.calls[0][0].prompt).toContain(launchSuffix);
      expect(runCliStagePrompt.mock.calls[1][0].prompt).not.toContain(launchSuffix);
    });

    it('omits the launch suffix from a review prompt under code delegation', async () => {
      const service = createStageAgentService(createClaudeCliPlanConfigService());
      const runCliStagePrompt = jest.fn().mockResolvedValue({ content: 'reply' });
      Object.assign(service as unknown as Record<string, unknown>, { runCliStagePrompt });
      const common = {
        prompt: 'dispatch wf-investigator', systemPrompt: 'sys', repoDir: '/repo',
        backendOverride: 'cli' as const, providerOverride: 'anthropic' as const,
      };

      await service.runApprovalPrompt({ ...common, delegation: 'code' });

      expect(runCliStagePrompt).toHaveBeenCalledTimes(1);
      expect(runCliStagePrompt.mock.calls[0][0].prompt).not.toContain('To dispatch it, call the Task tool');
    });

    it('withholds agents and sub-agent tools from the review stage under code delegation', async () => {
      spawnCli.mockReturnValue((async function* () {
        yield { type: 'result', subtype: 'success', result: '{}', session_id: 'review-code' };
      })());
      const service = createStageAgentService(createClaudeCliPlanConfigService());

      await service.runApprovalPrompt({
        prompt: 'decide', systemPrompt: 'sys', repoDir: '/tmp/repo',
        backendOverride: 'cli', providerOverride: 'anthropic', modelOverride: 'claude-sonnet-4-6',
        delegation: 'code',
      }).catch(() => undefined);

      expect(buildCliArgs).toHaveBeenCalled();
      const args = buildCliArgs.mock.calls[0][0];
      expect(args.agents).toBeUndefined();
      expect(args.tools).not.toContain('Task');
      expect(args.tools).not.toContain('Agent');
    });

    it('passes agents to buildCliArgs for the review stage', async () => {
      spawnCli.mockReturnValue((async function* () {
        yield { type: 'result', subtype: 'success', result: '{}', session_id: 'review-agents' };
      })());
      const service = createStageAgentService(createClaudeCliPlanConfigService());

      await service.runApprovalPrompt({
        prompt: 'decide', systemPrompt: 'sys', repoDir: '/tmp/repo',
        backendOverride: 'cli', providerOverride: 'anthropic', modelOverride: 'claude-sonnet-4-6',
      }).catch(() => undefined);

      expect(buildCliArgs).toHaveBeenCalled();
      expect(buildCliArgs.mock.calls[0][0].agents).toBeDefined();
    });

    it.each([0, 2])('preserves %i dispatches on schema exhaustion', async count => {
      const response = JSON.stringify({ action: 'fix', summary: 'bad' });
      spawnCli.mockImplementation(async function* () {
        yield { type: 'assistant', message: { content: Array.from({ length: count / 2 }, () => ({
          type: 'tool_use', name: 'Agent', input: { subagent_type: 'wf-investigator' },
        })) } };
        yield { type: 'result', subtype: 'success', result: response, session_id: 'count-session' };
      });
      const service = createStageAgentService(createClaudeCliPlanConfigService());

      const error = await service.generatePlan({ action: 'fix', issueContent: 'Count failure' }).catch(err => err);

      expect(spawnCli).toHaveBeenCalledTimes(2);
      expect(spawnCli.mock.calls[0][2]).toContain('Count failure');
      expect(error).toMatchObject({ category: 'parse', recoverable: true, details: {
        response, sessionId: 'count-session', subAgentDispatches: count, outstandingSubAgents: 0,
      } });
    });

    it.each([0, 2])('preserves %i dispatches on invalid structured output', async count => {
      const response = { action: 'fix' };
      spawnCli.mockReturnValue((async function* () {
        yield { type: 'assistant', message: { content: Array.from({ length: count }, () => ({
          type: 'tool_use', name: 'Agent', input: { subagent_type: 'wf-investigator' },
        })) } };
        yield { type: 'result', subtype: 'success', structured_output: response, session_id: 'structured-session' };
      })());
      const service = createStageAgentService(createClaudeCliPlanConfigService());

      const error = await service.generatePlan({ action: 'fix', issueContent: 'Structured failure' }).catch(err => err);

      expect(spawnCli).toHaveBeenCalledTimes(1);
      expect(spawnCli.mock.calls[0][2]).toContain('Structured failure');
      expect(error).toMatchObject({ category: 'parse', recoverable: true, details: {
        response: JSON.stringify(response), sessionId: 'structured-session', subAgentDispatches: count,
        outstandingSubAgents: 0,
      } });
    });

    it.each(['parse', 'api'] as const)('preserves unobserved %s errors', async category => {
      const service = createStageAgentService(createClaudeCliPlanConfigService());
      const error = new AiProviderError('failure', { response: 'invalid' }, true, category);
      const mockRunStagePrompt = jest.spyOn(service as never, 'runStagePrompt').mockRejectedValue(error as never);

      const result = await service.generatePlan({ action: 'fix', issueContent: 'Failure' }).catch(err => err);

      expect(mockRunStagePrompt).toHaveBeenCalledTimes(1);
      expect(mockRunStagePrompt.mock.calls[0][0]).toEqual(expect.objectContaining({ stage: 'plan' }));
      expect(result).toBe(error);
      expect(result.details).toEqual({ response: 'invalid' });
    });

    it('counts only top-level wf-investigator dispatches', async () => {
      spawnCli.mockReturnValue((async function* () {
        yield { type: 'assistant', message: { content: [
          { type: 'tool_use', name: 'Agent', input: { subagent_type: 'wf-investigator' } },
          { type: 'tool_use', name: 'Task', input: { subagent_type: 'wf-investigator' } },
          { type: 'tool_use', name: 'Task', input: { subagent_type: 'general-purpose' } },
          { type: 'tool_use', name: 'Agent', input: {} },
          { type: 'tool_use', name: 'Read', input: {} },
        ] } };
        yield { type: 'assistant', parent_tool_use_id: 'parent', message: { content: [
          { type: 'tool_use', name: 'Agent', input: { subagent_type: 'wf-investigator' } },
        ] } };
        yield { type: 'result', subtype: 'success', result: JSON.stringify({
          action: 'fix', summary: 'Fix it', steps: ['step 1'], affectedFiles: [], risks: [],
        }) };
      })());
      const service = createStageAgentService(createClaudeCliPlanConfigService());

      const result = await service.generatePlan({ action: 'fix', issueContent: 'Fix callback' });

      expect(spawnCli).toHaveBeenCalledTimes(1);
      expect(spawnCli.mock.calls[0][2]).toContain('Fix callback');
      expect(result).toMatchObject({ subAgentDispatches: 2 });
    });

    it('returns zero when the CLI only reads', async () => {
      spawnCli.mockReturnValue((async function* () {
        yield { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: {} }] } };
        yield { type: 'result', subtype: 'success', result: JSON.stringify({
          action: 'fix', summary: 'Fix it', steps: ['step 1'], affectedFiles: [], risks: [],
        }) };
      })());
      const service = createStageAgentService(createClaudeCliPlanConfigService());

      const result = await service.generatePlan({ action: 'fix', issueContent: 'Fix callback' });

      expect(spawnCli).toHaveBeenCalledTimes(1);
      expect(spawnCli.mock.calls[0][2]).toContain('Fix callback');
      expect(result).toMatchObject({ subAgentDispatches: 0 });
    });

    it('leaves the count undefined when the backend does not report it', async () => {
      const service = createStageAgentService(createClaudeCliPlanConfigService());
      const mockRunStagePrompt = jest.spyOn(service as never, 'runStagePrompt').mockResolvedValue({
        content: JSON.stringify({ action: 'fix', summary: 'Fix it', steps: ['step 1'], affectedFiles: [], risks: [] }),
      } as never);

      const result = await service.generatePlan({ action: 'fix', issueContent: 'Fix callback' });

      expect(mockRunStagePrompt).toHaveBeenCalledTimes(1);
      expect(mockRunStagePrompt.mock.calls[0][0]).toEqual(expect.objectContaining({ stage: 'plan' }));
      expect(result).toMatchObject({ subAgentDispatches: undefined });
    });

    describe('outstanding sub-agents', () => {
      const validPlanJson = JSON.stringify({
        action: 'fix', summary: 'Fix it', steps: ['step 1'], affectedFiles: [], risks: [],
      });
      const investigatorDispatch = {
        type: 'assistant',
        message: { content: ['a', 'b'].map(id => ({
          type: 'tool_use', id, name: 'Agent',
          input: { description: `Trace ${id}`, prompt: `Trace ${id}.`, subagent_type: 'wf-investigator' },
        })) },
      };
      const investigatorReport = (id: string) => ({
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: id, content: `Report for ${id}` }] },
      });
      const planResult = { type: 'result', subtype: 'success', result: validPlanJson, session_id: 'plan-session' };

      it('counts a dispatched sub-agent that never reported', async () => {
        spawnCli.mockReturnValue((async function* () {
          yield investigatorDispatch;
          yield investigatorReport('a');
          yield planResult;
        })());
        const service = createStageAgentService(createClaudeCliPlanConfigService());

        const result = await service.generatePlan({ action: 'fix', issueContent: 'Outstanding' });

        expect(spawnCli).toHaveBeenCalledTimes(1);
        expect(spawnCli.mock.calls[0][2]).toContain('Outstanding');
        expect(result.outstandingSubAgents).toBe(1);
      });

      it('counts a non-investigator sub-agent that never reported as outstanding', async () => {
        async function* generalPurposePass() {
          yield {
            type: 'assistant',
            message: { content: [{
              type: 'tool_use', id: 'gp-1', name: 'Agent',
              input: { subagent_type: 'general-purpose', description: 'scan', prompt: 'look' },
            }] },
          };
          yield planResult;
        }
        spawnCli.mockImplementationOnce(generalPurposePass);
        const service = createStageAgentService(createClaudeCliPlanConfigService());

        const result = await service.generatePlan({ action: 'fix', issueContent: 'General purpose' });

        expect(spawnCli).toHaveBeenCalledTimes(1);
        expect(spawnCli.mock.calls[0][2]).toContain('General purpose');
        expect(result.outstandingSubAgents).toBe(1);
        expect(result.subAgentDispatches).toBe(0);
      });

      it('reports zero when every briefed sub-agent reported', async () => {
        spawnCli.mockReturnValue((async function* () {
          yield investigatorDispatch;
          yield investigatorReport('a');
          yield investigatorReport('b');
          yield planResult;
        })());
        const service = createStageAgentService(createClaudeCliPlanConfigService());

        const result = await service.generatePlan({ action: 'fix', issueContent: 'All reported' });

        expect(spawnCli).toHaveBeenCalledTimes(1);
        expect(spawnCli.mock.calls[0][2]).toContain('All reported');
        expect(result.outstandingSubAgents).toBe(0);
      });

      it('leaves the outstanding count undefined when the backend does not report it', async () => {
        const service = createStageAgentService(createClaudeCliPlanConfigService());
        const mockRunStagePrompt = jest.spyOn(service as never, 'runStagePrompt').mockResolvedValue({
          content: validPlanJson,
        } as never);

        const result = await service.generatePlan({ action: 'fix', issueContent: 'Silent backend' });

        expect(mockRunStagePrompt).toHaveBeenCalledTimes(1);
        expect(mockRunStagePrompt.mock.calls[0][0]).toEqual(expect.objectContaining({ stage: 'plan' }));
        expect(result.outstandingSubAgents).toBeUndefined();
      });

      it('preserves the outstanding count on a parse error', async () => {
        spawnCli.mockReturnValue((async function* () {
          yield investigatorDispatch;
          yield investigatorReport('a');
          yield { type: 'result', subtype: 'success', structured_output: { action: 'fix' }, session_id: 's' };
        })());
        const service = createStageAgentService(createClaudeCliPlanConfigService());

        const error = await service.generatePlan({ action: 'fix', issueContent: 'Parse outstanding' })
          .catch(err => err);

        expect(spawnCli).toHaveBeenCalledTimes(1);
        expect(spawnCli.mock.calls[0][2]).toContain('Parse outstanding');
        expect(error).toMatchObject({ category: 'parse', details: { subAgentDispatches: 2, outstandingSubAgents: 1 } });
      });

      it('clears a brief reported in a resumed CLI pass', async () => {
        async function* firstPass() {
          yield investigatorDispatch;
          yield investigatorReport('a');
          yield { type: 'result', subtype: 'success', result: 'invalid json', session_id: 'plan-session' };
        }
        async function* secondPass() {
          yield investigatorReport('b');
          yield planResult;
        }
        spawnCli.mockImplementationOnce(firstPass).mockImplementationOnce(secondPass);
        const service = createStageAgentService(createClaudeCliPlanConfigService());

        const result = await service.generatePlan({ action: 'fix', issueContent: 'Resumed report' });

        expect(spawnCli).toHaveBeenCalledTimes(2);
        expect(spawnCli.mock.calls[0][2]).toContain('Resumed report');
        expect(result.outstandingSubAgents).toBe(0);
      });

      it('resets briefs on a CLI pass that does not resume', async () => {
        async function* firstPass() {
          yield investigatorDispatch;
          yield investigatorReport('a');
        }
        async function* secondPass() {
          yield { type: 'result', subtype: 'success', result: validPlanJson };
        }
        spawnCli.mockImplementationOnce(firstPass).mockImplementationOnce(secondPass);
        const service = createStageAgentService(createClaudeCliPlanConfigService());

        const result = await service.generatePlan({ action: 'fix', issueContent: 'Fresh session' });

        expect(spawnCli).toHaveBeenCalledTimes(2);
        expect(spawnCli.mock.calls[0][2]).toContain('Fresh session');
        expect(result.outstandingSubAgents).toBe(0);
      });

      it('carries an unreported brief into a resumed CLI pass', async () => {
        async function* firstPass() {
          yield investigatorDispatch;
          yield investigatorReport('a');
          yield { type: 'result', subtype: 'success', result: 'invalid json', session_id: 'plan-session' };
        }
        async function* secondPass() {
          yield planResult;
        }
        spawnCli.mockImplementationOnce(firstPass).mockImplementationOnce(secondPass);
        const service = createStageAgentService(createClaudeCliPlanConfigService());

        const result = await service.generatePlan({ action: 'fix', issueContent: 'Multi-pass outstanding' });

        expect(spawnCli).toHaveBeenCalledTimes(2);
        expect(result.outstandingSubAgents).toBe(1);
      });

      const backgroundDispatch = {
        ...investigatorDispatch,
        message: {
          content: [{
            ...investigatorDispatch.message.content[0],
            id: 'bg-1',
            input: { ...investigatorDispatch.message.content[0].input, run_in_background: true },
          }],
        },
      };
      const backgroundAck = {
        type: 'user',
        message: { content: [{
          type: 'tool_result', tool_use_id: 'bg-1', content: 'Async agent launched successfully. agentId: bg-1',
        }] },
      };
      const backgroundNotification = {
        type: 'system', subtype: 'task_notification', tool_use_id: 'bg-1', status: 'completed', summary: 'done',
      };

      it('clears a background launch once its task_notification arrives', async () => {
        async function* stream() {
          yield backgroundDispatch;
          yield backgroundAck;
          yield backgroundNotification;
          yield planResult;
        }
        spawnCli.mockImplementationOnce(stream);
        const service = createStageAgentService(createClaudeCliPlanConfigService());

        const result = await service.generatePlan({ action: 'fix', issueContent: 'Background notified' });

        expect(spawnCli).toHaveBeenCalledTimes(1);
        expect(spawnCli.mock.calls[0][2]).toContain('Background notified');
        expect(result.outstandingSubAgents).toBe(0);
      });

      it('counts a background launch with no task_notification as outstanding', async () => {
        async function* stream() {
          yield backgroundDispatch;
          yield backgroundAck;
          yield planResult;
        }
        spawnCli.mockImplementationOnce(stream);
        const service = createStageAgentService(createClaudeCliPlanConfigService());

        const result = await service.generatePlan({ action: 'fix', issueContent: 'Background silent' });

        expect(spawnCli).toHaveBeenCalledTimes(1);
        expect(spawnCli.mock.calls[0][2]).toContain('Background silent');
        expect(result.outstandingSubAgents).toBe(1);
      });

      it('clears a background brief whose task_notification follows the result message', async () => {
        async function* stream() {
          yield backgroundDispatch;
          yield backgroundAck;
          yield planResult;
          yield backgroundNotification;
        }
        spawnCli.mockImplementationOnce(stream);
        const service = createStageAgentService(createClaudeCliPlanConfigService());

        const result = await service.generatePlan({ action: 'fix', issueContent: 'Background late' });

        expect(spawnCli).toHaveBeenCalledTimes(1);
        expect(spawnCli.mock.calls[0][2]).toContain('Background late');
        expect(result.outstandingSubAgents).toBe(0);
      });
    });

    it('grants the plan CLI access to context repositories', async () => {
      spawnCli.mockReturnValue((async function* () {
        yield {
          type: 'result', subtype: 'success',
          result: JSON.stringify({
            action: 'fix', summary: 'Fix it', steps: ['step 1'], estimatedComplexity: 'low',
            affectedFiles: [], risks: [],
          }),
          session_id: 'claude-plan-session-1',
        };
      })());
      const service = createStageAgentService(createClaudeCliPlanConfigService());
      const context = { contextRepoDirs: ['/tmp/repo-b'] };

      await service.generatePlan({ action: 'fix', issueContent: 'Fix callback', ...context });

      expect(spawnCli).toHaveBeenCalled();
      expect(buildCliArgs).toHaveBeenCalled();
      expect(buildCliArgs.mock.calls[0][0].addDirs).toEqual(context.contextRepoDirs);
    });

    it('allows sub-agent tools on the Claude CLI plan turn', async () => {
      spawnCli.mockReturnValue((async function* () {
        yield {
          type: 'result', subtype: 'success',
          result: JSON.stringify({
            action: 'fix', summary: 'Fix it', steps: ['step 1'], estimatedComplexity: 'low',
            affectedFiles: [], risks: [],
          }),
          session_id: 'claude-plan-session-1',
        };
      })());

      const service = createStageAgentService(createClaudeCliPlanConfigService());

      await service.generatePlan({ action: 'fix', issueContent: 'Fix callback handling' });

      expect(buildCliArgs.mock.calls[0][0].tools).toEqual(['Read', 'Glob', 'Grep', 'Bash', 'Skill', 'Task', 'Agent']);
    });

    it('passes the wf-investigator agents definition to the plan CLI', async () => {
      spawnCli.mockReturnValue((async function* () {
        yield {
          type: 'result', subtype: 'success',
          result: JSON.stringify({
            action: 'fix', summary: 'Fix it', steps: ['step 1'], estimatedComplexity: 'low',
            affectedFiles: [], risks: [],
          }),
        };
      })());
      const service = createStageAgentService(createClaudeCliPlanConfigService());

      await service.generatePlan({ action: 'fix', issueContent: 'Fix callback handling' });

      const agents = JSON.parse(buildCliArgs.mock.calls[0][0].agents);
      expect(agents['wf-investigator']).toMatchObject({ model: 'haiku', tools: ['Read', 'Glob', 'Grep'] });
    });

    it('puts the repeated issues of a resolution round into the plan prompt', async () => {
      spawnCli.mockReturnValue((async function* () {
        yield {
          type: 'result', subtype: 'success',
          result: JSON.stringify({
            action: 'fix', summary: 'Fix it', steps: ['step 1'], estimatedComplexity: 'low',
            affectedFiles: [], risks: [],
          }),
          session_id: 'claude-plan-session-2',
        };
      })());
      const service = createStageAgentService(createClaudeCliPlanConfigService());

      await service.generatePlan({
        action: 'fix', issueContent: 'Fix callback handling',
        resolutionHistory: {
          repeatedIssues: [{ severity: 'warning', message: 'Unused import left behind', file: 'src/a.ts' }],
        },
      });

      expect(spawnCli.mock.calls[0].flat().join('\n')).toContain('Unused import left behind');
    });
  });

  describe('CLI review epilogue', () => {
    beforeEach(() => {
      spawnCli.mockReset();
      spawnCodex.mockReset();
    });

    const makeCodexStream = (...messages: object[]) =>
      async function* () {
        for (const message of messages) {
          yield message;
        }
      };

    const makeClaudeStream = (...messages: object[]) =>
      async function* () {
        for (const message of messages) {
          yield message;
        }
      };

    const validReviewJson = JSON.stringify({
      summary: 'Looks good overall',
      issues: [],
      suggestions: ['Add unit tests'],
      approved: true,
      traceProvenance: 'unavailable',
    });

    it('sends epilogue turn after successful Codex CLI review', async () => {
      spawnCodex
        .mockImplementationOnce(
          makeCodexStream(
            { type: 'thread.started', thread_id: 'review-session-42' },
            { type: 'item.completed', item: { type: 'agent_message', text: validReviewJson } }
          )
        )
        .mockImplementationOnce(
          makeCodexStream({
            type: 'item.completed',
            item: { type: 'agent_message', text: 'Approved. No major issues found.' },
          })
        );

      const service = createStageAgentService(createCodexReviewConfigService());

      const result = await service.reviewCode('diff --git a/f b/f', []);

      expect(result.review.approved).toBe(true);
      expect(result.sessionId).toBe('review-session-42');
      expect(spawnCodex).toHaveBeenCalledTimes(2);
      expect(spawnCodex).toHaveBeenLastCalledWith(
        expect.any(Array),
        process.cwd(),
        expect.stringContaining('Summarize the review for the developer'),
        undefined,
        30000
      );
    });

    it('skips the epilogue turn when the caller defers it', async () => {
      spawnCli.mockImplementationOnce(makeClaudeStream({
        type: 'result', subtype: 'success', result: validReviewJson, session_id: 'claude-review-session-42',
      }));
      const service = createStageAgentService(createClaudeCliReviewConfigService());

      const result = await service.reviewCode(
        'diff --git a/f b/f', [], undefined, undefined, undefined, undefined, { deferEpilogue: true },
      );

      expect(result.sessionId).toBe('claude-review-session-42');
      expect(spawnCli).toHaveBeenCalledTimes(1);
    });

    it('sends a deferred epilogue to the given session on request', async () => {
      spawnCli.mockImplementationOnce(makeClaudeStream({
        type: 'assistant', message: { content: [{ type: 'text', text: 'Approved.' }] },
      }));
      const service = createStageAgentService(createClaudeCliReviewConfigService());
      buildCliArgs.mockClear();

      await service.sendReviewEpilogue({ sessionId: 'claude-review-session-42', repoDir: '/repo' });

      expect(spawnCli).toHaveBeenCalledTimes(1);
      expect(buildCliArgs.mock.calls.at(-1)?.[0]).toEqual(expect.objectContaining({ sessionId: 'claude-review-session-42' }));
      const [, cwd, prompt] = spawnCli.mock.calls[0];
      expect(cwd).toBe('/repo');
      expect(prompt).toContain('Summarize the review for the developer');
    });

    it('sends epilogue turn after successful Claude CLI review', async () => {
      spawnCli
        .mockImplementationOnce(
          makeClaudeStream({
            type: 'result',
            subtype: 'success',
            result: validReviewJson,
            session_id: 'claude-review-session-42',
          })
        )
        .mockImplementationOnce(
          makeClaudeStream({
            type: 'assistant',
            message: {
              content: [{ type: 'text', text: 'Approved with one follow-up suggestion.' }],
            },
          })
        );

      const service = createStageAgentService(createClaudeCliReviewConfigService());

      const result = await service.reviewCode('diff --git a/f b/f', []);

      expect(result.review.approved).toBe(true);
      expect(spawnCli).toHaveBeenCalledTimes(2);
      expect(spawnCli).toHaveBeenLastCalledWith(
        expect.any(Array),
        process.cwd(),
        expect.stringContaining('Summarize the review for the developer'),
        undefined,
        30000,
        undefined,
        { wallClock: 'stages.review.epilogueTimeoutMs' }
      );
    });

    it('allows sub-agent tools on the main review turn and keeps the epilogue inspection-only', async () => {
      buildCliArgs.mockClear();
      spawnCli
        .mockImplementationOnce(
          makeClaudeStream({
            type: 'result',
            subtype: 'success',
            result: validReviewJson,
            session_id: 'claude-review-session-42',
          })
        )
        .mockImplementationOnce(
          makeClaudeStream({
            type: 'assistant',
            message: { content: [{ type: 'text', text: 'Approved with one follow-up suggestion.' }] },
          })
        );

      const service = createStageAgentService(createClaudeCliReviewConfigService());

      await service.reviewCode('diff --git a/f b/f', [], '/tmp/repo');

      expect(buildCliArgs.mock.calls[0][0].tools).toEqual(['Read', 'Glob', 'Grep', 'Bash', 'Skill', 'Task', 'Agent']);
      expect(buildCliArgs.mock.calls.at(-1)?.[0].tools).toEqual(['Read', 'Glob', 'Grep', 'Bash', 'Skill']);
    });

    it('returns the wf-investigator dispatch count and passes the agents definition on review', async () => {
      buildCliArgs.mockClear();
      spawnCli
        .mockImplementationOnce(
          makeClaudeStream(
            {
              type: 'assistant',
              message: { content: [{ type: 'tool_use', name: 'Task', input: { subagent_type: 'wf-investigator' } }] },
            },
            { type: 'result', subtype: 'success', result: validReviewJson, session_id: 'claude-review-session-42' }
          )
        )
        .mockImplementationOnce(
          makeClaudeStream({ type: 'assistant', message: { content: [{ type: 'text', text: 'Approved.' }] } })
        );
      const service = createStageAgentService(createClaudeCliReviewConfigService());

      const result = await service.reviewCode('diff --git a/f b/f', [], '/tmp/repo');

      expect(result.subAgentDispatches).toBe(1);
      expect(JSON.parse(buildCliArgs.mock.calls[0][0].agents)['wf-investigator']).toMatchObject({
        model: 'haiku', tools: ['Read', 'Glob', 'Grep'],
      });
      expect(buildCliArgs.mock.calls.at(-1)?.[0].agents).toBeUndefined();
    });

    it('grants context repositories to the main review turn with --add-dir', async () => {
      buildCliArgs.mockClear();
      spawnCli
        .mockImplementationOnce(
          makeClaudeStream({
            type: 'result', subtype: 'success', result: validReviewJson, session_id: 'claude-review-session-42',
          })
        )
        .mockImplementationOnce(
          makeClaudeStream({ type: 'assistant', message: { content: [{ type: 'text', text: 'Approved.' }] } })
        );

      const service = createStageAgentService(createClaudeCliReviewConfigService());

      await service.reviewCode('diff --git a/f b/f', [], '/tmp/repo', undefined, undefined, undefined, {
        contextRepoDirs: ['/tmp/repo-b', '/tmp/repo-c'],
      });

      expect(buildCliArgs.mock.calls[0][0].addDirs).toEqual(['/tmp/repo-b', '/tmp/repo-c']);
    });

    it('uses the same Claude Code CLI arguments as the main review turn', async () => {
      spawnCli
        .mockImplementationOnce(
          makeClaudeStream({
            type: 'result',
            subtype: 'success',
            result: validReviewJson,
            session_id: 'claude-review-session-42',
          })
        )
        .mockImplementationOnce(
          makeClaudeStream({
            type: 'assistant',
            message: {
              content: [{ type: 'text', text: 'Approved with one follow-up suggestion.' }],
            },
          })
        );

      const service = createStageAgentService(createClaudeCliReviewConfigService());

      await service.reviewCode('diff --git a/f b/f', [], '/tmp/repo');

      expect(buildCliArgs).toHaveBeenLastCalledWith(
        expect.objectContaining({
          prompt: expect.stringContaining('Summarize the review for the developer'),
          appendSystemPrompt:
            'You are a code reviewer. Assess quality, correctness, and security, and flag only what a maintainer would act on.\n'
            + `${headlessPipelineInstruction}\n`
            + 'You may inspect repository files with read-only tools before answering.\n'
            + `${reviewScopeRule}\n`
            + 'Return your response as a JSON object matching the CodeReview interface.',
          model: 'claude-sonnet-4-5-20250514',
          sessionId: 'claude-review-session-42',
          cwd: '/tmp/repo',
          permissionMode: 'plan',
          tools: ['Read', 'Glob', 'Grep', 'Bash', 'Skill'],
          jsonSchema: undefined,
          forkSession: true,
        })
      );
    });

    it('resumes the Codex session for the review epilogue without unsupported fork flag', async () => {
      spawnCodex
        .mockImplementationOnce(
          makeCodexStream(
            { type: 'thread.started', thread_id: 'review-session-42' },
            { type: 'item.completed', item: { type: 'agent_message', text: validReviewJson } }
          )
        )
        .mockImplementationOnce(
          makeCodexStream({
            type: 'item.completed',
            item: { type: 'agent_message', text: 'Approved. No major issues found.' },
          })
        );

      const service = createStageAgentService(createCodexReviewConfigService());

      await service.reviewCode('diff --git a/f b/f', []);

      const epilogueArgs = buildCodexCliArgs.mock.calls.at(-1)?.[0];
      expect(epilogueArgs).toEqual(expect.objectContaining({ sessionId: 'review-session-42' }));
      expect(epilogueArgs).not.toHaveProperty('forkSession');
    });

    it('reports epilogue failure instead of false success when the CLI yields an error message', async () => {
      spawnCli
        .mockImplementationOnce(
          makeClaudeStream({
            type: 'result',
            subtype: 'success',
            result: validReviewJson,
            session_id: 'claude-review-session-42',
          })
        )
        .mockImplementationOnce(
          makeClaudeStream({
            type: 'result',
            subtype: 'error',
            is_error: true,
            result: 'timed out',
          })
        );
      const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

      const service = createStageAgentService(createClaudeCliReviewConfigService());

      await service.reviewCode('diff --git a/f b/f', []);

      expect(consoleLogSpy).not.toHaveBeenCalledWith(expect.stringContaining('Review epilogue sent'));
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Review epilogue failed'));
    });

    it('returns review even when Codex epilogue fails', async () => {
      spawnCodex
        .mockImplementationOnce(
          makeCodexStream(
            { type: 'thread.started', thread_id: 'review-session-42' },
            { type: 'item.completed', item: { type: 'agent_message', text: validReviewJson } }
          )
        )
        .mockImplementationOnce(() => {
          throw new Error('epilogue failed');
        });

      const service = createStageAgentService(createCodexReviewConfigService());

      await expect(service.reviewCode('diff --git a/f b/f', [])).resolves.toMatchObject({
        review: expect.objectContaining({ approved: true }),
        sessionId: 'review-session-42',
      });
      expect(spawnCodex).toHaveBeenCalledTimes(2);
    });

    it('returns review even when Claude CLI epilogue fails', async () => {
      spawnCli
        .mockImplementationOnce(
          makeClaudeStream({
            type: 'result',
            subtype: 'success',
            result: validReviewJson,
            session_id: 'claude-review-session-42',
          })
        )
        .mockImplementationOnce(() => {
          throw new Error('epilogue failed');
        });

      const service = createStageAgentService(createClaudeCliReviewConfigService());

      await expect(service.reviewCode('diff --git a/f b/f', [])).resolves.toMatchObject({
        review: expect.objectContaining({ approved: true }),
        sessionId: 'claude-review-session-42',
      });
      expect(spawnCli).toHaveBeenCalledTimes(2);
    });

    it('includes the thrown error message as a reason in the epilogue failure log', async () => {
      spawnCli
        .mockImplementationOnce(
          makeClaudeStream({
            type: 'result',
            subtype: 'success',
            result: validReviewJson,
            session_id: 'claude-review-session-42',
          })
        )
        .mockImplementationOnce(() => {
          throw new Error('network timeout on epilogue');
        });
      const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

      const service = createStageAgentService(createClaudeCliReviewConfigService());
      await service.reviewCode('diff --git a/f b/f', []);

      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('network timeout on epilogue'));
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Review epilogue failed'));
    });

    it('includes the CLI is_error result as a reason in the epilogue failure log', async () => {
      spawnCli
        .mockImplementationOnce(
          makeClaudeStream({
            type: 'result',
            subtype: 'success',
            result: validReviewJson,
            session_id: 'claude-review-session-42',
          })
        )
        .mockImplementationOnce(
          makeClaudeStream({
            type: 'result',
            subtype: 'error',
            is_error: true,
            result: 'timed out',
          })
        );
      const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

      const service = createStageAgentService(createClaudeCliReviewConfigService());
      await service.reviewCode('diff --git a/f b/f', []);

      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('timed out'));
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Review epilogue failed'));
    });

    it('uses stages.review.epilogueTimeoutMs from config as the spawn timeout', async () => {
      const customTimeout = 45_000;
      spawnCodex
        .mockImplementationOnce(
          makeCodexStream(
            { type: 'thread.started', thread_id: 'review-session-99' },
            { type: 'item.completed', item: { type: 'agent_message', text: validReviewJson } }
          )
        )
        .mockImplementationOnce(
          makeCodexStream({
            type: 'item.completed',
            item: { type: 'agent_message', text: 'Epilogue text.' },
          })
        );

      const configService = {
        get: jest.fn((key: string, defaultValue?: unknown) => {
          const values: Record<string, unknown> = {
            'stages.review.backend': 'cli',
            'stages.review.provider': 'openai',
            'stages.review.model': 'gpt-4.1',
            'ai.provider': 'openai',
            'ai.model': 'gpt-4.1',
            'stages.review.epilogueTimeoutMs': customTimeout,
          };
          return key in values ? values[key] : defaultValue;
        }),
      } as unknown as ConfigService;

      const service = createStageAgentService(configService);
      await service.reviewCode('diff --git a/f b/f', []);

      expect(spawnCodex).toHaveBeenLastCalledWith(
        expect.any(Array),
        process.cwd(),
        expect.stringContaining('Summarize the review for the developer'),
        undefined,
        customTimeout
      );
    });

    it('uses stages.review.epilogueTimeoutMs from config as the Claude CLI epilogue spawn timeout', async () => {
      const customTimeout = 45_000;
      spawnCli
        .mockImplementationOnce(
          makeClaudeStream({
            type: 'result',
            subtype: 'success',
            result: validReviewJson,
            session_id: 'claude-review-session-42',
          })
        )
        .mockImplementationOnce(
          makeClaudeStream({
            type: 'result',
            subtype: 'success',
            result: 'Epilogue text.',
          })
        );

      const configService = {
        get: jest.fn((key: string, defaultValue?: unknown) => {
          const values: Record<string, unknown> = {
            'stages.review.backend': 'cli',
            'stages.review.provider': 'anthropic',
            'stages.review.model': 'claude-sonnet-4-5-20250514',
            'ai.provider': 'anthropic',
            'ai.model': 'claude-sonnet-4-5-20250514',
            'stages.review.epilogueTimeoutMs': customTimeout,
          };
          return key in values ? values[key] : defaultValue;
        }),
      } as unknown as ConfigService;

      const service = createStageAgentService(configService);
      await service.reviewCode('diff --git a/f b/f', []);

      expect(spawnCli).toHaveBeenLastCalledWith(
        expect.any(Array),
        process.cwd(),
        expect.stringContaining('Summarize the review for the developer'),
        undefined,
        customTimeout,
        undefined,
        { wallClock: 'stages.review.epilogueTimeoutMs' }
      );
    });

    it('skips epilogue when no sessionId is returned', async () => {
      spawnCodex.mockImplementationOnce(
        makeCodexStream({
          type: 'item.completed',
          item: { type: 'agent_message', text: validReviewJson },
        })
      );

      const service = createStageAgentService(createCodexReviewConfigService());

      const result = await service.reviewCode('diff --git a/f b/f', []);

      expect(result.review.approved).toBe(true);
      expect(result.sessionId).toBeUndefined();
      expect(spawnCodex).toHaveBeenCalledTimes(1);
    });

    it('skips epilogue when review backend is not cli', async () => {
      const service = createStageAgentService(createConfigService());
      (
        service as unknown as {
          runStagePrompt: jest.Mock;
        }
      ).runStagePrompt = jest.fn().mockResolvedValue({
        content: validReviewJson,
        sessionId: 'review-session-42',
      });

      const result = await service.reviewCode('diff --git a/f b/f', []);

      expect(result.review.approved).toBe(true);
      expect(spawnCodex).not.toHaveBeenCalled();
      expect(spawnCli).not.toHaveBeenCalled();
    });
  });

  describe('chatTurn with CLI backend', () => {
    const makeStream = (...messages: object[]) =>
      (async function* () {
        for (const message of messages) yield message;
      })();

    beforeEach(() => {
      spawnCli.mockReset();
      spawnCodex.mockReset();
      buildCliArgs.mockClear();
      buildCodexCliArgs.mockReset();
      buildCliArgs.mockReturnValue([]);
      buildCodexCliArgs.mockReturnValue([]);
      jest.spyOn(console, 'log').mockImplementation(() => {});
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('routes OpenAI CLI chat turns through Codex with the configured implement model', async () => {
      spawnCodex.mockReturnValueOnce(makeStream(
        { type: 'thread.started', thread_id: 'codex-chat-1' },
        { type: 'item.completed', item: { type: 'agent_message', text: 'assessed' } }
      ));
      const service = createStageAgentService(createCodexImplementConfigService());

      const result = await service.chatTurn({
        stage: 'implement', userMessage: 'Assess steps', systemPrompt: 'sys', repoDir: '/tmp/repo',
      });

      expect(result.content).toBe('assessed');
      expect(result.session).toMatchObject({ provider: 'openai', backend: 'cli', sessionId: 'codex-chat-1' });
      expect(buildCodexCliArgs).toHaveBeenCalledWith(expect.objectContaining({ model: 'gpt-5.6-luna' }));
      expect(spawnCodex).toHaveBeenCalledTimes(1);
      expect(spawnCli).toHaveBeenCalledTimes(0);
    });

    it('routes a provider override through the matching CLI runner', async () => {
      spawnCli.mockReturnValueOnce(makeStream({
        type: 'result', subtype: 'success', result: 'assessed', session_id: 'claude-chat-1',
      }));
      const service = createStageAgentService(createCodexImplementConfigService());

      await service.chatTurn({
        stage: 'implement', userMessage: 'Assess steps', systemPrompt: 'sys', repoDir: '/tmp/repo',
        providerOverride: 'anthropic', modelOverride: 'claude-sonnet-4-6',
      });

      expect(spawnCli).toHaveBeenCalledTimes(1);
      expect(spawnCodex).not.toHaveBeenCalled();
    });

    describe('Claude CLI chat edit permissions', () => {
      const runChat = async (extra: { repoDir?: string; allowEdits?: boolean; artifactDir?: string }) => {
        spawnCli.mockReturnValueOnce(makeStream({
          type: 'result', subtype: 'success', result: 'ok', session_id: 'claude-chat-1',
        }));
        const service = createStageAgentService(createCodexImplementConfigService());
        await service.chatTurn({
          stage: 'implement', userMessage: 'hi', systemPrompt: 'sys',
          providerOverride: 'anthropic', modelOverride: 'claude-sonnet-4-6', ...extra,
        });
        return buildCliArgs.mock.calls[0][0];
      };

      it('uses acceptEdits, Edit/Write, and addDirs when allowEdits is set with a repoDir', async () => {
        const args = await runChat({ repoDir: '/tmp/repo', allowEdits: true, artifactDir: '/wf/proj' });
        expect(args.permissionMode).toBe('acceptEdits');
        expect(args.tools).toEqual(expect.arrayContaining(['Read', 'Edit', 'Write']));
        expect(args.addDirs).toEqual(['/wf/proj']);
      });

      it('passes no agents to buildCliArgs for the implement stage', async () => {
        const args = await runChat({ repoDir: '/tmp/repo' });
        expect(buildCliArgs).toHaveBeenCalledTimes(1);
        expect(args.agents).toBeUndefined();
        expect(args.tools).not.toContain('Task');
      });

      it('stays in plan mode with inspection tools when allowEdits is absent', async () => {
        const args = await runChat({ repoDir: '/tmp/repo', artifactDir: '/wf/proj' });
        expect(args.permissionMode).toBe('plan');
        expect(args.tools).toEqual(['Read', 'Glob', 'Grep', 'Bash', 'Skill']);
        expect(args.addDirs).toBeUndefined();
      });

      it.each([undefined, ''])('stays in plan mode with no tools when allowEdits is set and repoDir is %p', async repoDir => {
        const args = await runChat({ repoDir, allowEdits: true, artifactDir: '/wf/proj' });
        expect(args.permissionMode).toBe('plan');
        expect(args.tools).toEqual([]);
        expect(args.addDirs).toBeUndefined();
      });
    });

    it('writes a normalized structured-output schema for Codex chat turns', async () => {
      let writtenSchema: string | undefined;
      buildCodexCliArgs.mockImplementation(({ outputSchemaPath }: { outputSchemaPath?: string }) => {
        writtenSchema = outputSchemaPath
          ? require('node:fs').readFileSync(outputSchemaPath, 'utf8')
          : undefined;
        return [];
      });
      spawnCodex.mockReturnValueOnce(makeStream(
        { type: 'thread.started', thread_id: 'codex-structured-1' },
        { type: 'item.completed', item: { type: 'agent_message', text: '{"value":"ok"}' } }
      ));
      const service = createStageAgentService(createCodexImplementConfigService());

      await service.chatTurn({
        stage: 'implement', userMessage: 'Assess steps', systemPrompt: 'sys', repoDir: '/tmp/repo',
        structuredOutput: {
          name: 'example',
          schema: {
            $schema: 'schema',
            type: 'object',
            properties: { value: { type: 'string' } },
          },
        },
      });

      expect(buildCodexCliArgs).toHaveBeenCalledWith(expect.objectContaining({ outputSchemaPath: expect.any(String) }));
      expect(JSON.parse(writtenSchema ?? '{}')).toEqual({
        type: 'object',
        properties: { value: { anyOf: [{ type: 'string' }, { type: 'null' }] } },
        required: ['value'],
      });
    });

    it('does not apply the review schema to an unstructured Codex chat turn', async () => {
      spawnCodex.mockReturnValueOnce(makeStream(
        { type: 'thread.started', thread_id: 'codex-fidelity-1' },
        { type: 'item.completed', item: { type: 'agent_message', text: '{"findings":[]}' } }
      ));
      const service = createStageAgentService(createCodexReviewConfigService());

      const result = await service.chatTurn({
        stage: 'review', userMessage: 'Check the plan step', systemPrompt: 'Return fidelity findings', repoDir: '/tmp/repo',
      });

      expect(result.content).toBe('{"findings":[]}');
      expect(spawnCodex).toHaveBeenCalledTimes(1);
    });

    it('validates a custom review chat schema instead of the code review schema', async () => {
      const batchSummary = JSON.stringify({ summaries: [{ file: 'stamp.svg', summary: '- asset update' }] });
      spawnCodex.mockReturnValueOnce(makeStream(
        { type: 'thread.started', thread_id: 'codex-summary-1' },
        { type: 'item.completed', item: { type: 'agent_message', text: batchSummary } }
      ));
      const service = createStageAgentService(createCodexReviewConfigService());

      const result = await service.chatTurn({
        stage: 'review', userMessage: 'Summarise the file', systemPrompt: 'Return batch summaries', repoDir: '/tmp/repo',
        jsonSchema: '{"type":"object","properties":{"summaries":{"type":"array"}}}',
        responseValidator: {
          label: 'batch summary',
          parse: value => batchSummarySchema.parse(value),
        },
      });

      expect(JSON.parse(result.content)).toEqual({
        summaries: [{ file: 'stamp.svg', summary: '- asset update' }],
      });
      expect(spawnCodex).toHaveBeenCalledTimes(1);
    });

    it('completes a plain chat turn without forwarding a json schema', async () => {
      spawnCli.mockReturnValueOnce(makeStream({
        type: 'result', subtype: 'success', result: '- summary', session_id: 'chat-1',
      }));
      const service = createStageAgentService(createClaudeCliReviewConfigService());

      const result = await service.chatTurn({
        stage: 'review', userMessage: 'hello', systemPrompt: 'sys', repoDir: '/tmp/repo',
      });

      expect(result.content).toBe('- summary');
      expect(spawnCli).toHaveBeenCalledTimes(1);
      expect(buildCliArgs).toHaveBeenCalledWith(expect.objectContaining({ prompt: 'hello', jsonSchema: undefined }));
    });

    it('forwards jsonSchema to buildCliArgs and returns structured output content', async () => {
      spawnCli.mockReturnValueOnce(makeStream({
        type: 'result', subtype: 'success',
        structured_output: { summaries: [{ file: 'a.ts', summary: '- x' }] },
        session_id: 'chat-2',
      }));
      const service = createStageAgentService(createClaudeCliReviewConfigService());

      const result = await service.chatTurn({
        stage: 'review', userMessage: 'File: a.ts', systemPrompt: 'sys', repoDir: '/tmp/repo',
        jsonSchema: '{"type":"object"}',
      });

      expect(buildCliArgs).toHaveBeenCalledWith(expect.objectContaining({ jsonSchema: '{"type":"object"}' }));
      expect(JSON.parse(result.content)).toEqual({ summaries: [{ file: 'a.ts', summary: '- x' }] });
    });

    it('converts structuredOutput metadata to the Claude CLI schema flag', async () => {
      spawnCli.mockReturnValueOnce(makeStream({
        type: 'result', subtype: 'success', structured_output: { value: 'ok' }, session_id: 'chat-structured',
      }));
      const service = createStageAgentService(createClaudeCliReviewConfigService());
      await service.chatTurn({
        stage: 'review', userMessage: 'hello', systemPrompt: 'sys', repoDir: '/tmp/repo',
        structuredOutput: { name: 'example', schema: { type: 'object' } },
      });
      expect(buildCliArgs).toHaveBeenCalledWith(expect.objectContaining({ jsonSchema: '{"type":"object"}' }));
    });

    it('retries with the schema retry prompt when a schema is set but structured output is missing', async () => {
      spawnCli
        .mockReturnValueOnce(makeStream({
          type: 'result', subtype: 'success', result: 'not json', session_id: 'chat-3',
        }))
        .mockReturnValueOnce(makeStream({
          type: 'result', subtype: 'success', structured_output: { summaries: [] }, session_id: 'chat-3',
        }));
      const service = createStageAgentService(createClaudeCliReviewConfigService());

      const result = await service.chatTurn({
        stage: 'review', userMessage: 'File: a.ts', systemPrompt: 'sys', repoDir: '/tmp/repo',
        jsonSchema: '{"type":"object"}',
      });

      expect(spawnCli).toHaveBeenCalledTimes(2);
      expect(buildCliArgs).toHaveBeenLastCalledWith(expect.objectContaining({
        sessionId: 'chat-3',
        jsonSchema: '{"type":"object"}',
        prompt: expect.stringContaining('JSON object matching the JSON schema'),
      }));
      expect(JSON.parse(result.content)).toEqual({ summaries: [] });
    });

    it('does not validate a custom CLI schema against the built-in review schema', async () => {
      const validReview = JSON.stringify({
        summary: 'review', issues: [], suggestions: [], approved: true, traceProvenance: 'unavailable',
      });
      spawnCli
        .mockReturnValueOnce(makeStream({
          type: 'result', subtype: 'success', result: '{"summaries":[]}', session_id: 'chat-custom-schema',
        }))
        .mockReturnValueOnce(makeStream({
          type: 'result', subtype: 'success', result: validReview, session_id: 'chat-custom-schema',
        }));
      const service = createStageAgentService(createClaudeCliReviewConfigService());

      await expect(service.chatTurn({
        stage: 'review', userMessage: 'File: a.ts', systemPrompt: 'sys', repoDir: '/tmp/repo',
        jsonSchema: '{"type":"object","properties":{"summaries":{"type":"array"}}}',
      })).rejects.toThrow('Structured output was not returned');
    });

    it('exposes buildSanitisedJsonSchema stripping the $schema key', () => {
      const json = buildSanitisedJsonSchema({ $schema: 'x', type: 'object' });
      expect(json).toBe('{"type":"object"}');
    });

    it('normalises optional object properties for strict Codex schemas', () => {
      const json = JSON.parse(buildSanitisedJsonSchema({
        type: 'object',
        properties: { children: { type: 'array' } },
        additionalProperties: false,
      }) ?? '{}');

      expect(json.required).toEqual(['children']);
      expect(json.properties.children).toEqual({
        anyOf: [{ type: 'array' }, { type: 'null' }],
      });
    });
  });

  describe('parseStagePlanResponse fallback — sessionId preserved in AiProviderError', () => {
    const createCliConfigService = (): ConfigService =>
      ({
        get: jest.fn((key: string, defaultValue?: unknown) => {
          const values: Record<string, unknown> = {
            'stages.plan.backend': 'cli',
            'stages.plan.provider': 'anthropic',
            'stages.plan.model': 'claude-sonnet-4-6',
            'ai.provider': 'anthropic',
            'ai.model': 'claude-sonnet-4-6',
          };
          return key in values ? values[key] : defaultValue;
        }),
      }) as unknown as ConfigService;

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('includes sessionId in the thrown AiProviderError when plan parsing fails', async () => {
      const fakeSessionId = 'sess_plan_fallback_test';

      const service = createStageAgentService(createCliConfigService());
      jest.spyOn(console, 'log').mockImplementation(() => {});
      (service as unknown as { runStagePrompt: jest.Mock }).runStagePrompt = jest.fn().mockResolvedValue({
        content: 'this is not json',
        sessionId: fakeSessionId,
      });

      await expect(
        service.generatePlan({
          action: 'fix',
          issueContent: 'Fix the bug',
        })
      ).rejects.toMatchObject({
        message: expect.stringContaining('Failed to parse resolution plan'),
        details: expect.objectContaining({ sessionId: fakeSessionId }),
      });
    });
  });

  describe('parse error diagnostics', () => {
    beforeEach(() => {
      jest.spyOn(console, 'log').mockImplementation(() => {});
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('includes Zod issue details in the plan parse error when response is valid JSON but wrong shape', async () => {
      const wrongShapeResponse = JSON.stringify({
        action: 'fix',
        summary: 's',
        phases: [{ name: 'p', steps: ['a'], verificationCheckpoint: 'v' }],
      });
      const service = createStageAgentService(createConfigService());
      (service as unknown as { runStagePrompt: jest.Mock }).runStagePrompt = jest.fn().mockResolvedValue({
        content: wrongShapeResponse,
        sessionId: 'sess_zod_test',
      });

      await expect(
        service.generatePlan({ action: 'fix', issueContent: 'Test' })
      ).rejects.toMatchObject({
        message: expect.stringContaining('Failed to parse resolution plan from agent response'),
        details: expect.objectContaining({
          zodIssues: expect.stringContaining("Field: 'steps'"),
        }),
      });
    });

    it('prints the pretty-formatted parse failure to the terminal before throwing', async () => {
      const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
      const wrongShapeResponse = JSON.stringify({ action: 'fix', summary: 's' });
      const service = createStageAgentService(createConfigService());
      (service as unknown as { runStagePrompt: jest.Mock }).runStagePrompt = jest.fn().mockResolvedValue({
        content: wrongShapeResponse,
        sessionId: 'sess_terminal_surface',
      });

      await expect(service.generatePlan({ action: 'fix', issueContent: 'Test' })).rejects.toThrow();

      const printed = consoleSpy.mock.calls.map(call => String(call[0]));
      const errorBlock = printed.find(line => line.includes('Failed to parse resolution plan from agent response'));
      expect(errorBlock).toContain("[Field: 'steps'");
    });

    it('appends the parse failure as a single-line ERROR entry to the daily log file', async () => {
      jest.spyOn(console, 'log').mockImplementation(() => {});
      const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
      const wrongShapeResponse = JSON.stringify({ action: 'fix', summary: 's' });
      const service = createStageAgentService(createConfigService());
      (service as unknown as { runStagePrompt: jest.Mock }).runStagePrompt = jest.fn().mockResolvedValue({
        content: wrongShapeResponse,
        sessionId: 'sess_log_surface',
      });

      await expect(service.generatePlan({ action: 'fix', issueContent: 'Test' })).rejects.toThrow();

      const entry = appendSpy.mock.calls.find(call => String(call[1]).startsWith('stage.parse_failure'));
      expect(entry).toBeDefined();
      expect(entry?.[0]).toBe('ERROR');
      expect(entry?.[1]).toContain('stage=plan');
      expect(entry?.[1]).toContain('session=sess_log_surface');
      expect(entry?.[1]).toContain("[Field: 'steps'");
      expect(entry?.[1]).not.toContain('\n');
      expect(entry?.[2]).toBe('stage-agent');
    });

    it('omits zodIssues from the plan parse error when response is not JSON', async () => {
      const service = createStageAgentService(createConfigService());
      (service as unknown as { runStagePrompt: jest.Mock }).runStagePrompt = jest.fn().mockResolvedValue({
        content: 'this is plain prose, not JSON',
        sessionId: 'sess_syntax_test',
      });

      const error: unknown = await service.generatePlan({ action: 'fix', issueContent: 'Test' }).catch(e => e);
      expect((error as any).message).toContain('Failed to parse resolution plan from agent response');
      expect((error as any).details?.zodIssues).toBeUndefined();
    });

    it('includes Zod issue details in the review parse error when response is valid JSON but wrong shape', async () => {
      const wrongShapeResponse = JSON.stringify({ wrong: 'shape' });
      const service = createStageAgentService(createConfigService());
      (service as unknown as { runStagePrompt: jest.Mock }).runStagePrompt = jest.fn().mockResolvedValue({
        content: wrongShapeResponse,
        sessionId: 'sess_review_zod_test',
      });

      await expect(
        service.reviewCode('diff --git a/f b/f', [])
      ).rejects.toMatchObject({
        message: expect.stringContaining('Failed to parse code review from agent response'),
        details: expect.objectContaining({
          zodIssues: expect.any(String),
        }),
      });
    });

    it('omits zodIssues from the review parse error when response is not JSON', async () => {
      const service = createStageAgentService(createConfigService());
      (service as unknown as { runStagePrompt: jest.Mock }).runStagePrompt = jest.fn().mockResolvedValue({
        content: 'this is plain prose, not JSON',
        sessionId: 'sess_review_syntax_test',
      });

      const error: unknown = await service.reviewCode('diff --git a/f b/f', []).catch(e => e);
      expect((error as any).message).toContain('Failed to parse code review from agent response');
      expect((error as any).details?.zodIssues).toBeUndefined();
    });
  });

  describe('resumed review delegation reminder', () => {
    const reviewPrompt = 'review these changes';
    const withReminder = `${reviewPrompt}\n\n${resumedReviewDelegationReminder}`;
    const createReminderConfigService = (): ConfigService =>
      ({
        get: jest.fn((key: string, defaultValue?: unknown) => {
          const values: Record<string, unknown> = {
            'stages.review.model': 'claude-sonnet-4-5-20250514',
            'ai.anthropicApiKey': 'test-key',
            'ai.model': 'claude-sonnet-4-5-20250514',
          };
          return key in values ? values[key] : defaultValue;
        }),
      }) as unknown as ConfigService;
    const run = (service: StageAgentService, overrides: Record<string, unknown>) =>
      (service as unknown as {
        runStagePrompt: (params: Record<string, unknown>) => Promise<{ content: string }>;
      }).runStagePrompt({ stage: 'review', prompt: reviewPrompt, systemPrompt: 'sys', ...overrides });
    const claudeCliOverrides = { backendOverride: 'cli', providerOverride: 'anthropic' };
    const unavailableTraceReview = {
      summary: 'ok', issues: [], suggestions: [], approved: true,
      traceProvenance: 'unavailable', callStack: [], stateTransition: {},
    };
    const planResult = { action: 'fix', summary: 'Test summary', steps: ['Step 1'], estimatedComplexity: 'low' };

    beforeEach(() => {
      spawnCli.mockReset().mockImplementation(async function* () {
        yield { type: 'result', subtype: 'success', structured_output: unavailableTraceReview, session_id: 'sid' };
      });
      buildCliArgs.mockReset().mockReturnValue([]);
      spawnCodex.mockReset();
      buildCodexCliArgs.mockReset().mockReturnValue([]);
      jest.spyOn(console, 'log').mockImplementation(() => undefined);
      jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('appends the reminder after a blank line when a Claude CLI review resumes a session', async () => {
      await run(createStageAgentService(createReminderConfigService()), {
        ...claudeCliOverrides, resumeProviderSessionId: 'sid',
      });

      expect(buildCliArgs).toHaveBeenCalledTimes(1);
      expect(buildCliArgs.mock.calls[0][0].prompt).toBe(withReminder);
    });

    it('leaves the prompt alone when a review starts a fresh session', async () => {
      await run(createStageAgentService(createReminderConfigService()), claudeCliOverrides);

      expect(buildCliArgs).toHaveBeenCalledTimes(1);
      expect(buildCliArgs.mock.calls[0][0].prompt).toBe(reviewPrompt);
    });

    it('leaves the prompt alone when a non-review stage resumes a session', async () => {
      spawnCli.mockReset().mockImplementation(async function* () {
        yield { type: 'result', subtype: 'success', result: JSON.stringify(planResult), session_id: 'sid' };
      });

      await run(createStageAgentService(createReminderConfigService()), {
        ...claudeCliOverrides, stage: 'plan', resumeProviderSessionId: 'sid',
      });

      expect(buildCliArgs).toHaveBeenCalledTimes(1);
      expect(buildCliArgs.mock.calls[0][0].prompt).toBe(reviewPrompt);
    });

    it('leaves the prompt alone when the OpenAI agent backend ignores the resume id', async () => {
      const service = createStageAgentService(createReminderConfigService());
      const mockRunOpenAi = jest.fn().mockResolvedValue('openai-agent');
      Object.assign(service as unknown as Record<string, unknown>, { runOpenAiStagePrompt: mockRunOpenAi });

      await run(service, { backendOverride: 'agent', providerOverride: 'openai', resumeProviderSessionId: 'sid' });

      expect(mockRunOpenAi).toHaveBeenCalledTimes(1);
      expect(mockRunOpenAi.mock.calls[0][0].prompt).toBe(reviewPrompt);
    });

    it('appends the reminder when the Anthropic agent backend resumes a review session', async () => {
      async function* resultStream() {
        yield { type: 'result', subtype: 'success', result: 'ok' };
      }
      const mockQuery = jest.fn().mockReturnValue(Object.assign(resultStream(), { close: jest.fn() }));
      mockLoadAnthropicAgentSdk.mockResolvedValue({ query: mockQuery });

      await run(createStageAgentService(createReminderConfigService()), {
        backendOverride: 'agent', providerOverride: 'anthropic', resumeProviderSessionId: 'sid',
      });

      expect(mockQuery).toHaveBeenCalledTimes(1);
      expect(mockQuery.mock.calls[0][0].prompt).toBe(withReminder);
    });

    it('sends the fresh stale-resume retry without the reminder', async () => {
      const service = createStageAgentService(createReminderConfigService());
      spawnCli.mockReset()
        .mockImplementationOnce(async function* () {
          yield await Promise.reject(new Error('session_id not found'));
        })
        .mockImplementationOnce(async function* () {
          yield { type: 'result', subtype: 'success', structured_output: unavailableTraceReview, session_id: 'fresh' };
        });

      await run(service, { ...claudeCliOverrides, resumeProviderSessionId: 'stale' });

      expect(spawnCli).toHaveBeenCalledTimes(2);
      expect(buildCliArgs).toHaveBeenCalledTimes(2);
      expect(buildCliArgs.mock.calls[0][0].prompt).toBe(withReminder);
      expect(buildCliArgs.mock.calls[1][0].prompt).toBe(reviewPrompt);
      expect(buildCliArgs.mock.calls[1][0].sessionId).toBeUndefined();
    });

    it('appends the reminder when a Codex CLI review resumes a session', async () => {
      spawnCodex.mockImplementation(async function* () {
        yield { type: 'thread.started', thread_id: 'tid-1' };
        yield { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(unavailableTraceReview) } };
      });

      await run(createStageAgentService(createReminderConfigService()), {
        backendOverride: 'cli', providerOverride: 'openai', resumeProviderSessionId: 'sid',
      });

      expect(spawnCodex).toHaveBeenCalledTimes(1);
      const promptArg = spawnCodex.mock.calls[0][2] as string;
      expect(promptArg).toContain(withReminder);
      expect(buildCodexCliArgs.mock.calls[0][0].sessionId).toBe('sid');
    });
  });

  describe('stale resume fallback', () => {
    type StagePromptParams = {
      stage: string;
      prompt: string;
      systemPrompt: string;
      resumeProviderSessionId?: string;
    };

    const createAnthropicAgentConfigService = (): ConfigService =>
      ({
        get: jest.fn((key: string, defaultValue?: unknown) => {
          const values: Record<string, unknown> = {
            'stages.plan.backend': 'agent',
            'stages.plan.provider': 'anthropic',
            'stages.plan.model': 'claude-sonnet-4-6',
            'ai.provider': 'anthropic',
            'ai.model': 'claude-sonnet-4-6',
          };
          return key in values ? values[key] : defaultValue;
        }),
      }) as unknown as ConfigService;

    const createClaudeCliConfigService = (): ConfigService =>
      ({
        get: jest.fn((key: string, defaultValue?: unknown) => {
          const values: Record<string, unknown> = {
            'stages.plan.backend': 'cli',
            'stages.plan.provider': 'anthropic',
            'stages.plan.model': 'claude-sonnet-4-6',
            'ai.provider': 'anthropic',
            'ai.model': 'claude-sonnet-4-6',
          };
          return key in values ? values[key] : defaultValue;
        }),
      }) as unknown as ConfigService;

    const createCodexCliConfigService = (): ConfigService =>
      ({
        get: jest.fn((key: string, defaultValue?: unknown) => {
          const values: Record<string, unknown> = {
            'stages.plan.backend': 'cli',
            'stages.plan.provider': 'openai',
            'stages.plan.model': 'gpt-5.4-mini',
            'ai.provider': 'openai',
            'ai.model': 'gpt-5.4-mini',
          };
          return key in values ? values[key] : defaultValue;
        }),
      }) as unknown as ConfigService;

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('retries fresh when Anthropic agent backend throws a stale-resume error', async () => {
      const service = createStageAgentService(createAnthropicAgentConfigService());
      const mockDispatch = jest.fn()
        .mockRejectedValueOnce(new Error('session_id not found'))
        .mockResolvedValueOnce({ content: 'fresh result', sessionId: 'new-sid' });
      (service as unknown as { dispatchToBackend: jest.Mock }).dispatchToBackend = mockDispatch;
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
      const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);

      const result = await (service as unknown as {
        runStagePrompt: (params: StagePromptParams) => Promise<{ content: string; sessionId?: string }>;
      }).runStagePrompt({ stage: 'plan', prompt: 'test', systemPrompt: 'sys', resumeProviderSessionId: 'stale-sid' });

      expect(result.content).toBe('fresh result');
      expect(mockDispatch).toHaveBeenCalledTimes(2);
      expect(mockDispatch.mock.calls[1][0].resumeProviderSessionId).toBeUndefined();
      const warnCalls = logSpy.mock.calls.filter(call => String(call[0]).includes('issue.session.resume-fallback'));
      expect(warnCalls.length).toBeGreaterThanOrEqual(1);
      expect(appendSpy).toHaveBeenCalledWith(
        'WARN',
        expect.stringContaining('issue.session.resume-fallback stage=plan provider=anthropic backend=agent'),
        'stage-agent'
      );
    });

    it('names the dropped session id in the stale-resume console and log output', async () => {
      const service = createStageAgentService(createAnthropicAgentConfigService());
      (service as unknown as { dispatchToBackend: jest.Mock }).dispatchToBackend = jest.fn()
        .mockRejectedValueOnce(new Error('session_id not found'))
        .mockResolvedValueOnce({ content: 'fresh result' });
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
      const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);

      await (service as unknown as {
        runStagePrompt: (params: StagePromptParams) => Promise<unknown>;
      }).runStagePrompt({ stage: 'plan', prompt: 'test', systemPrompt: 'sys', resumeProviderSessionId: 'stale-sid' });

      expect(logSpy.mock.calls.some(call => String(call[0]).includes('resume-fallback') && String(call[0]).endsWith(' dropped-session=stale-sid'))).toBe(true);
      expect(appendSpy).toHaveBeenCalledWith(
        'WARN', expect.stringMatching(/issue\.session\.resume-fallback .* dropped-session=stale-sid$/), 'stage-agent'
      );
    });

    it('retries a chat turn without the session when the saved chat session is stale', async () => {
      const service = createStageAgentService(createAnthropicAgentConfigService());
      const chatTurnOnce = jest.spyOn(service as any, 'chatTurnOnce')
        .mockRejectedValueOnce(new Error('No conversation found with session ID: stale-sid'))
        .mockResolvedValueOnce({ content: 'fresh' });
      jest.spyOn(console, 'log').mockImplementation(() => {});
      jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);

      const result = await service.chatTurn({
        stage: 'review', systemPrompt: 'sys', userMessage: 'hi',
        session: { provider: 'anthropic', sessionId: 'stale-sid' },
      } as never);

      expect(result).toEqual({ content: 'fresh' });
      expect(chatTurnOnce).toHaveBeenCalledTimes(2);
      expect((chatTurnOnce.mock.calls[1][0] as { session?: unknown }).session).toBeUndefined();
    });

    it('resumes the OpenAI agent backend from the saved response id and reports new ones', async () => {
      const service = createStageAgentService({
        get: jest.fn((key: string, defaultValue?: unknown) => (key === 'ai.openaiApiKey' ? 'key' : defaultValue)),
      } as unknown as ConfigService);
      jest.spyOn(console, 'log').mockImplementation(() => {});
      jest.spyOn(service as any, 'buildOpenAiStageAgent').mockResolvedValue({ agent: {}, runner: {}, context: {} });
      const processSpy = jest.spyOn(service as any, 'processOpenAiStageResult')
        .mockResolvedValue({ content: 'ok', responseId: 'resp_new', costUsd: 0.02 });
      const onProviderSessionId = jest.fn();

      const result = await (service as any).runOpenAiStagePrompt({
        stage: 'plan', prompt: 'p', systemPrompt: 'sys', resumeProviderSessionId: 'resp_old', onProviderSessionId,
      });

      expect(result).toEqual({ content: 'ok', sessionId: 'resp_new', costUsd: 0.02 });
      const runOptions = processSpy.mock.calls[0][6] as { previousResponseId?: string; onProviderSessionId?: unknown };
      expect(runOptions.previousResponseId).toBe('resp_old');
      expect(runOptions.onProviderSessionId).toBe(onProviderSessionId);
    });

    it('retries fresh when Claude CLI backend throws a stale-resume error', async () => {
      const service = createStageAgentService(createClaudeCliConfigService());
      const mockDispatch = jest.fn()
        .mockRejectedValueOnce(new Error('invalid session for resume'))
        .mockResolvedValueOnce({ content: 'cli fresh result', sessionId: 'new-cli-sid' });
      (service as unknown as { dispatchToBackend: jest.Mock }).dispatchToBackend = mockDispatch;
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const result = await (service as unknown as {
        runStagePrompt: (params: StagePromptParams) => Promise<{ content: string; sessionId?: string }>;
      }).runStagePrompt({ stage: 'plan', prompt: 'test', systemPrompt: 'sys', resumeProviderSessionId: 'stale-cli-sid' });

      expect(result.content).toBe('cli fresh result');
      expect(mockDispatch).toHaveBeenCalledTimes(2);
      expect(mockDispatch.mock.calls[1][0].resumeProviderSessionId).toBeUndefined();
    });

    it('retries fresh when Codex CLI backend throws a stale-resume error', async () => {
      const service = createStageAgentService(createCodexCliConfigService());
      const mockDispatch = jest.fn()
        .mockRejectedValueOnce(new Error('thread not found'))
        .mockResolvedValueOnce({ content: 'codex fresh result', sessionId: 'new-codex-sid' });
      (service as unknown as { dispatchToBackend: jest.Mock }).dispatchToBackend = mockDispatch;
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const result = await (service as unknown as {
        runStagePrompt: (params: StagePromptParams) => Promise<{ content: string; sessionId?: string }>;
      }).runStagePrompt({ stage: 'plan', prompt: 'test', systemPrompt: 'sys', resumeProviderSessionId: 'stale-codex-sid' });

      expect(result.content).toBe('codex fresh result');
      expect(mockDispatch).toHaveBeenCalledTimes(2);
      expect(mockDispatch.mock.calls[1][0].resumeProviderSessionId).toBeUndefined();
    });

    it('retries fresh regardless of TTY state', async () => {
      const originalIsTTY = process.stdout.isTTY;
      Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true });

      const service = createStageAgentService(createAnthropicAgentConfigService());
      const mockDispatch = jest.fn()
        .mockRejectedValueOnce(new Error('session_id not found'))
        .mockResolvedValueOnce({ content: 'non-tty fresh result', sessionId: 'new-sid' });
      (service as unknown as { dispatchToBackend: jest.Mock }).dispatchToBackend = mockDispatch;
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const result = await (service as unknown as {
        runStagePrompt: (params: StagePromptParams) => Promise<{ content: string; sessionId?: string }>;
      }).runStagePrompt({ stage: 'plan', prompt: 'test', systemPrompt: 'sys', resumeProviderSessionId: 'stale-sid' });

      Object.defineProperty(process.stdout, 'isTTY', { value: originalIsTTY, configurable: true });

      expect(result.content).toBe('non-tty fresh result');
      expect(mockDispatch).toHaveBeenCalledTimes(2);
    });

    it('throws ExecutionError without looping when retry also fails with stale-resume error', async () => {
      const service = createStageAgentService(createAnthropicAgentConfigService());
      const mockDispatch = jest.fn()
        .mockRejectedValueOnce(new Error('session_id not found'))
        .mockRejectedValueOnce(new Error('invalid session ID on retry'));
      (service as unknown as { dispatchToBackend: jest.Mock }).dispatchToBackend = mockDispatch;
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const error = await (async () => {
        try {
          await (service as unknown as {
            runStagePrompt: (params: StagePromptParams) => Promise<{ content: string; sessionId?: string }>;
          }).runStagePrompt({ stage: 'plan', prompt: 'test', systemPrompt: 'sys', resumeProviderSessionId: 'stale-sid' });
        } catch (caught) {
          return caught;
        }
        throw new Error('Expected resume fallback to fail');
      })();
      expect(error).toBeInstanceOf(ExecutionError);
      expect((error as ExecutionError).details).toEqual(expect.objectContaining({
        originalError: 'session_id not found',
        retryError: 'invalid session ID on retry',
      }));
      expect(mockDispatch).toHaveBeenCalledTimes(2);
    });

    it('does not retry when error is not a resume-continuity problem', async () => {
      const service = createStageAgentService(createAnthropicAgentConfigService());
      const mockDispatch = jest.fn().mockRejectedValue(new Error('network timeout'));
      (service as unknown as { dispatchToBackend: jest.Mock }).dispatchToBackend = mockDispatch;

      await expect(
        (service as unknown as {
          runStagePrompt: (params: StagePromptParams) => Promise<{ content: string; sessionId?: string }>;
        }).runStagePrompt({ stage: 'plan', prompt: 'test', systemPrompt: 'sys', resumeProviderSessionId: 'sid' })
      ).rejects.toThrow('network timeout');
      expect(mockDispatch).toHaveBeenCalledTimes(1);
    });

    it('retries fresh when the CLI reports No conversation found with session ID', async () => {
      const service = createStageAgentService(createClaudeCliConfigService());
      const mockDispatch = jest.fn()
        .mockRejectedValueOnce(new Error('No conversation found with session ID: 970121a4-fe3e-478f-84d6-7d1067c8ad2b'))
        .mockResolvedValueOnce({ content: 'fresh cli result', sessionId: 'new-sid' });
      (service as unknown as { dispatchToBackend: jest.Mock }).dispatchToBackend = mockDispatch;
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const result = await (service as unknown as {
        runStagePrompt: (params: StagePromptParams) => Promise<{ content: string; sessionId?: string }>;
      }).runStagePrompt({
        stage: 'implement', prompt: 'test', systemPrompt: 'sys',
        resumeProviderSessionId: '970121a4-fe3e-478f-84d6-7d1067c8ad2b',
      });

      expect(result.content).toBe('fresh cli result');
      expect(mockDispatch).toHaveBeenCalledTimes(2);
      expect(mockDispatch.mock.calls[1][0].resumeProviderSessionId).toBeUndefined();
    });
  });

  describe('JSON validation gate', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    type CliPassResultLike = {
      result: string;
      source: 'structured_output' | 'result' | 'assistant_text' | undefined;
      hadContent: boolean;
      diagnostics: string[];
      sessionId: string | undefined;
      stopReason: string | undefined;
    };

    type CliPassOutcome
      = { kind: 'completed'; content: string; sessionId?: string }
        | { kind: 'schema-retry'; content: string; issues: string }
        | { kind: 'no-result' };

    type FinalizeCliPass = (
      passResult: CliPassResultLike,
      stage: string,
      passNumber: number,
      sessionId?: string,
      validate?: boolean
    ) => CliPassOutcome;

    const createClaudeCliPlanConfigService = (): ConfigService =>
      ({
        get: jest.fn((key: string, defaultValue?: unknown) => {
          const values: Record<string, unknown> = {
            'stages.plan.backend': 'cli',
            'stages.plan.provider': 'anthropic',
            'stages.plan.model': 'claude-sonnet-4-6',
            'ai.provider': 'anthropic',
            'ai.model': 'claude-sonnet-4-6',
          };
          return key in values ? values[key] : defaultValue;
        }),
      }) as unknown as ConfigService;

    it('review stage CLI call passes a jsonSchema for structured output', async () => {
      buildCliArgs.mockClear();
      spawnCli
        .mockImplementationOnce(async function* () {
          yield {
            type: 'result',
            subtype: 'success',
            result: JSON.stringify({
              summary: 'Looks good overall',
              issues: [],
              suggestions: [],
              approved: true,
              traceProvenance: 'unavailable',
            }),
            session_id: 'claude-review-session-99',
          };
        })
        .mockImplementationOnce(async function* () {
          yield {
            type: 'assistant',
            message: { content: [{ type: 'text', text: 'Approved.' }] },
          };
        });

      const service = createStageAgentService(createClaudeCliReviewConfigService());
      jest.spyOn(console, 'log').mockImplementation(() => {});

      await service.reviewCode('diff --git a/f b/f', [], '/tmp/repo');

      const mainCallArgs = buildCliArgs.mock.calls[0];
      expect((mainCallArgs[0] as Record<string, unknown>).jsonSchema).toBeDefined();
    });

    it('review stage CLI call strips $schema from jsonSchema payload', async () => {
      buildCliArgs.mockClear();
      spawnCli
        .mockImplementationOnce(async function* () {
          yield {
            type: 'result',
            subtype: 'success',
            result: JSON.stringify({
              summary: 'Looks good overall',
              issues: [],
              suggestions: [],
              approved: true,
              traceProvenance: 'unavailable',
            }),
            session_id: 'claude-review-session-100',
          };
        })
        .mockImplementationOnce(async function* () {
          yield {
            type: 'assistant',
            message: { content: [{ type: 'text', text: 'Approved.' }] },
          };
        });

      const service = createStageAgentService(createClaudeCliReviewConfigService());
      jest.spyOn(console, 'log').mockImplementation(() => {});

      await service.reviewCode('diff --git a/f b/f', [], '/tmp/repo');

      const mainCallArgs = buildCliArgs.mock.calls[0];
      const jsonSchema = (mainCallArgs[0] as Record<string, unknown>).jsonSchema as string;
      expect(jsonSchema).toBeDefined();
      expect(jsonSchema).not.toContain('$schema');
    });

    it('tryFinalizeCliPass returns completed outcome for a schema-valid plan result', () => {
      const service = createStageAgentService(createClaudeCliPlanConfigService());
      jest.spyOn(console, 'log').mockImplementation(() => {});
      const passResult: CliPassResultLike = {
        result: JSON.stringify({ action: 'fix', summary: 'test', steps: ['Step 1'], estimatedComplexity: 'low' }),
        source: 'result',
        hadContent: true,
        diagnostics: [],
        sessionId: undefined,
        stopReason: 'end_turn',
      };

      const finalize = (service as unknown as { tryFinalizeCliPass: FinalizeCliPass }).tryFinalizeCliPass;

      const outcome = finalize.call(service, passResult, 'plan', 1, undefined, true);
      expect(outcome.kind).toBe('completed');
      if (outcome.kind === 'completed') {
        expect(outcome.content).toContain('"summary"');
      }
    });

    it('tryFinalizeCliPass returns schema-retry outcome for a schema-invalid plan result', () => {
      const service = createStageAgentService(createClaudeCliPlanConfigService());
      jest.spyOn(console, 'log').mockImplementation(() => {});
      const passResult: CliPassResultLike = {
        result: JSON.stringify({ action: 'fix' }),
        source: 'result',
        hadContent: true,
        diagnostics: [],
        sessionId: undefined,
        stopReason: 'end_turn',
      };

      const finalize = (service as unknown as { tryFinalizeCliPass: FinalizeCliPass }).tryFinalizeCliPass;

      const outcome = finalize.call(service, passResult, 'plan', 1, undefined, true);
      expect(outcome.kind).toBe('schema-retry');
      if (outcome.kind === 'schema-retry') {
        expect(outcome.issues).toContain("Field: 'steps'");
      }
    });

    it('tryFinalizeCliPass skips schema validation for structured_output source (Gate 2)', () => {
      const service = createStageAgentService(createClaudeCliPlanConfigService());
      jest.spyOn(console, 'log').mockImplementation(() => {});
      const passResult: CliPassResultLike = {
        result: JSON.stringify({ action: 'fix' }),
        source: 'structured_output',
        hadContent: true,
        diagnostics: [],
        sessionId: undefined,
        stopReason: 'end_turn',
      };

      const finalize = (service as unknown as { tryFinalizeCliPass: FinalizeCliPass }).tryFinalizeCliPass;

      const outcome = finalize.call(service, passResult, 'plan', 1, undefined, true);
      expect(outcome.kind).toBe('completed');
    });

    it('keeps non-review structured output on the existing completion path', () => {
      const service = createStageAgentService(createClaudeCliPlanConfigService());
      jest.spyOn(console, 'log').mockImplementation(() => {});
      const passResult: CliPassResultLike = {
        result: '{"action":"fix"}', source: 'structured_output', hadContent: true,
        diagnostics: [], sessionId: undefined, stopReason: 'end_turn',
      };
      const finalize = (service as unknown as { tryFinalizeCliPass: FinalizeCliPass }).tryFinalizeCliPass;

      const outcome = finalize.call(service, passResult, 'plan', 1, undefined, true);

      expect(outcome).toEqual({ kind: 'completed', content: '{"action":"fix"}', sessionId: undefined });
    });

    it('requests a retry for a structured review with an empty best-effort trace', () => {
      const service = createStageAgentService(createClaudeCliReviewConfigService());
      const mockLog = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
      const passResult: CliPassResultLike = {
        result: JSON.stringify({ summary: 'ok', issues: [], suggestions: [], approved: true,
          traceProvenance: 'best-effort', callStack: [] }),
        source: 'structured_output', hadContent: true, diagnostics: [], sessionId: undefined, stopReason: 'end_turn',
      };
      const finalize = (service as unknown as { tryFinalizeCliPass: FinalizeCliPass }).tryFinalizeCliPass;
      const outcome = finalize.call(service, passResult, 'review', 1, undefined, true);
      expect(outcome.kind).toBe('schema-retry');
      if (outcome.kind === 'schema-retry') expect(outcome.issues).toContain('callStack');
      expect(mockLog).toHaveBeenCalledTimes(2);
      expect(mockLog.mock.calls[1][1]).toContain('callStack=0 stateTransition=absent traceProvenance=best-effort');
    });

    it('logs malformed review JSON before requesting a retry', () => {
      const service = createStageAgentService(createClaudeCliReviewConfigService());
      const mockLog = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
      const passResult: CliPassResultLike = {
        result: '{broken', source: 'structured_output', hadContent: true, diagnostics: [],
        sessionId: undefined, stopReason: 'end_turn',
      };
      const finalize = (service as unknown as { tryFinalizeCliPass: FinalizeCliPass }).tryFinalizeCliPass;

      const outcome = finalize.call(service, passResult, 'review', 1, undefined, true);

      expect(outcome.kind).toBe('schema-retry');
      expect(mockLog).toHaveBeenCalledTimes(2);
      const rawCalls = mockLog.mock.calls.filter(call => String(call[1]).includes('review.trace.raw'));
      expect(rawCalls).toHaveLength(1);
      expect(rawCalls[0]).toEqual(['DEBUG', 'review.trace.raw malformed-json', 'claude-cli']);
    });
  });

  describe('review trace retry', () => {
    const diff = 'diff --git a/a.ts b/a.ts\n+function save() { return 1; }';
    const emptyReview = {
      summary: 'ok', issues: [], suggestions: [], approved: true,
      traceProvenance: 'best-effort', callStack: [], stateTransition: null,
    };

    beforeEach(() => {
      spawnCli.mockReset();
      buildCliArgs.mockReset().mockReturnValue([]);
      jest.spyOn(console, 'log').mockImplementation(() => {});
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('retries an empty structured trace and returns the corrected frames', async () => {
      const validReview = { ...emptyReview, callStack: [{ frame: 'save()' }],
        stateTransition: { steps: [{ frame: 'save()' }] } };
      spawnCli.mockImplementationOnce(async function* () {
        yield { type: 'result', subtype: 'success', structured_output: emptyReview, session_id: 'trace-session' };
      }).mockImplementationOnce(async function* () {
        yield { type: 'result', subtype: 'success', structured_output: validReview, session_id: 'trace-session' };
      });
      const service = createStageAgentService(createClaudeCliReviewConfigService());
      jest.spyOn(service as any, 'trySendReviewEpilogue').mockResolvedValue(undefined);
      const mockLog = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);

      const result = await service.reviewCode(diff, []);

      expect(result.review.callStack).toEqual([{ frame: 'save()' }]);
      expect(spawnCli).toHaveBeenCalledTimes(2);
      expect(buildCliArgs).toHaveBeenCalledTimes(2);
      expect(buildCliArgs.mock.calls[1][0]).toEqual(expect.objectContaining({
        sessionId: 'trace-session', prompt: expect.stringContaining('callStack'),
      }));
      const rawCalls = mockLog.mock.calls.filter(call => String(call[1]).includes('review.trace.raw'));
      expect(rawCalls).toHaveLength(3);
      expect(rawCalls[0][1]).toContain('callStack=0 stateTransition=absent traceProvenance=best-effort');
      expect(rawCalls[1][1]).toContain('callStack=1 stateTransition=present traceProvenance=best-effort');
      expect(rawCalls[2][1]).toContain('callStack=1 stateTransition=present traceProvenance=best-effort');
      expect(mockLog).toHaveBeenCalledTimes(8);
      expect(mockLog.mock.calls.map(call => call[1])).toContain(
        'review.trace.sanitize missingAnchors=false reviewerAnalysis=false cleared=false',
      );
    });

    it('reports a parse error after two empty structured traces', async () => {
      spawnCli.mockImplementation(async function* () {
        yield { type: 'result', subtype: 'success', structured_output: emptyReview, session_id: 'trace-session' };
      });
      const service = createStageAgentService(createClaudeCliReviewConfigService());
      const mockLog = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);

      await expect(service.reviewCode(diff, [])).rejects.toMatchObject({
        category: 'parse', message: expect.stringContaining('callStack'),
      });

      expect(spawnCli).toHaveBeenCalledTimes(2);
      expect(buildCliArgs.mock.calls[1][0]).toEqual(expect.objectContaining({
        sessionId: 'trace-session', prompt: expect.stringContaining('callStack'),
      }));
      const rawCalls = mockLog.mock.calls.filter(call => String(call[1]).includes('review.trace.raw'));
      expect(rawCalls).toHaveLength(2);
      expect(rawCalls[0][1]).toContain('callStack=0 stateTransition=absent traceProvenance=best-effort');
      expect(rawCalls[1][1]).toContain('callStack=0 stateTransition=absent traceProvenance=best-effort');
      expect(mockLog).toHaveBeenCalledTimes(6);
    });

    it('accepts an unavailable empty trace without retry', async () => {
      spawnCli.mockImplementationOnce(async function* () {
        yield { type: 'result', subtype: 'success', structured_output: {
          ...emptyReview, traceProvenance: 'unavailable', stateTransition: {},
        }, session_id: 'trace-session' };
      });
      const service = createStageAgentService(createClaudeCliReviewConfigService());
      jest.spyOn(service as any, 'trySendReviewEpilogue').mockResolvedValue(undefined);
      const mockLog = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);

      const result = await service.reviewCode(diff, []);

      expect(result.review.callStack).toEqual([]);
      expect(result.review.traceProvenance).toBe('unavailable');
      expect(result.review.stateTransition).toEqual({});
      expect(spawnCli).toHaveBeenCalledTimes(1);
      expect(buildCliArgs.mock.calls[0][0]).toEqual(expect.objectContaining({ jsonSchema: expect.any(String) }));
      expect(mockLog).toHaveBeenCalledTimes(6);
      const messages = mockLog.mock.calls.map(call => call[1]);
      expect(messages.filter(message => String(message).includes('review.trace.raw'))).toEqual([
        'review.trace.raw callStack=0 stateTransition=present traceProvenance=unavailable',
        'review.trace.raw callStack=0 stateTransition=present traceProvenance=unavailable',
      ]);
      expect(messages).toContain('review.trace.sanitize missingAnchors=true reviewerAnalysis=false cleared=true');
    });

    it.each([
      ['other()', true, false, true],
      ['save() analyzed', false, true, true],
      ['other() analyzed', true, true, true],
      ['save()', false, false, false],
    ])('logs stage sanitizer decisions for %s', (frame, missing, analysis, cleared) => {
      const service = createStageAgentService(createClaudeCliReviewConfigService());
      const mockLog = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
      const raw = { ...emptyReview, callStack: [{ frame }], stateTransition: { steps: [{ frame }] } };
      const parse = (service as any).parseAndProcessReview.bind(service);

      const result = parse(diff, JSON.stringify(raw));

      expect(result.callStack).toEqual(cleared ? [] : [{ frame }]);
      expect(result.stateTransition).toEqual(cleared ? {} : { steps: [{ frame }] });
      expect(result.traceProvenance).toBe(cleared ? 'unavailable' : 'best-effort');
      expect(mockLog).toHaveBeenCalledTimes(2);
      expect(mockLog.mock.calls[0][1]).toBe(
        'review.trace.raw callStack=1 stateTransition=present traceProvenance=best-effort',
      );
      expect(mockLog.mock.calls[1][1]).toBe(
        `review.trace.sanitize missingAnchors=${missing} reviewerAnalysis=${analysis} cleared=${cleared}`,
      );
    });
  });

  describe('Claude schema retry', () => {
    const createClaudeCliPlanSvc = (): ConfigService =>
      ({
        get: jest.fn((key: string, defaultValue?: unknown) => {
          const values: Record<string, unknown> = {
            'stages.plan.backend': 'cli',
            'stages.plan.provider': 'anthropic',
            'stages.plan.model': 'claude-sonnet-4-6',
            'ai.provider': 'anthropic',
            'ai.model': 'claude-sonnet-4-6',
          };
          return key in values ? values[key] : defaultValue;
        }),
      }) as unknown as ConfigService;

    const createClaudeCliGenerateSvc = (): ConfigService =>
      ({
        get: jest.fn((key: string, defaultValue?: unknown) => {
          const values: Record<string, unknown> = {
            'stages.generate.backend': 'cli',
            'stages.generate.provider': 'anthropic',
            'stages.generate.model': 'claude-sonnet-4-6',
            'ai.provider': 'anthropic',
            'ai.model': 'claude-sonnet-4-6',
          };
          return key in values ? values[key] : defaultValue;
        }),
      }) as unknown as ConfigService;

    const validPlanResult = JSON.stringify({
      action: 'fix',
      summary: 'Retry success',
      steps: ['Step 1'],
      estimatedComplexity: 'low',
    });

    const schemaInvalidPlan = JSON.stringify({ action: 'fix', summary: 'bad' });

    beforeEach(() => {
      spawnCli.mockReset();
      buildCliArgs.mockReset();
      buildCliArgs.mockReturnValue([]);
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('retries with the cliRetryPrompt when pass 1 emits a schema-invalid plan', async () => {
      spawnCli
        .mockImplementationOnce(async function* () {
          yield { type: 'result', subtype: 'success', result: schemaInvalidPlan, session_id: 'sess-s10' };
        })
        .mockImplementationOnce(async function* () {
          yield { type: 'result', subtype: 'success', result: validPlanResult, session_id: 'sess-s10' };
        });

      const service = createStageAgentService(createClaudeCliPlanSvc());
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const result = await service.generatePlan({ action: 'fix', issueContent: 'Issue content' });

      expect(spawnCli).toHaveBeenCalledTimes(2);
      expect(buildCliArgs).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ sessionId: 'sess-s10' })
      );
      const retryPromptArg = (buildCliArgs.mock.calls[1][0] as Record<string, unknown>).prompt as string;
      expect(retryPromptArg).toContain('JSON schema provided in the original instructions');
      expect(result.plan.summary).toBe('Retry success');
    });

    it('rejects with a parse-category error when both passes emit schema-invalid content', async () => {
      spawnCli
        .mockImplementationOnce(async function* () {
          yield { type: 'result', subtype: 'success', result: schemaInvalidPlan, session_id: 'sess-s11' };
        })
        .mockImplementationOnce(async function* () {
          yield { type: 'result', subtype: 'success', result: schemaInvalidPlan, session_id: 'sess-s11' };
        });

      const service = createStageAgentService(createClaudeCliPlanSvc());
      jest.spyOn(console, 'log').mockImplementation(() => {});

      await expect(
        service.generatePlan({ action: 'fix', issueContent: 'Issue content' })
      ).rejects.toMatchObject({
        message: expect.stringContaining('Failed to parse resolution plan from agent response'),
        category: 'parse',
        details: expect.objectContaining({
          response: schemaInvalidPlan,
          sessionId: 'sess-s11',
        }),
      });
    });

    it('accepts a schema-valid plan wrapped in a markdown code fence without retrying', async () => {
      const fencedPlanResult = `\`\`\`json\n${validPlanResult}\n\`\`\``;
      spawnCli.mockImplementationOnce(async function* () {
        yield { type: 'result', subtype: 'success', result: fencedPlanResult, session_id: 'sess-s14' };
      });

      const service = createStageAgentService(createClaudeCliPlanSvc());
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const result = await service.generatePlan({ action: 'fix', issueContent: 'Issue content' });

      expect(spawnCli).toHaveBeenCalledTimes(1);
      expect(result.plan.summary).toBe('Retry success');
    });

    it('returns valid generate ticket JSON verbatim on a single pass without retrying (Gate 1)', async () => {
      const validTicket = JSON.stringify({
        title: 'Fix login timeout',
        type: 'bug',
        priority: 'high',
        description: 'The session expires prematurely.',
      });
      spawnCli.mockImplementationOnce(async function* () {
        yield { type: 'result', subtype: 'success', result: validTicket, session_id: 'sess-s12' };
      });

      const service = createStageAgentService(createClaudeCliGenerateSvc());
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const runner = (service as any).runCliStagePrompt.bind(service);
      const result = await runner({ stage: 'generate', prompt: 'write docs', systemPrompt: 'sys' });

      expect(spawnCli).toHaveBeenCalledTimes(1);
      expect(result.content).toBe(validTicket);
    });

    it('accepts structured_output payload without re-validation (Gate 2)', async () => {
      const validStructuredOutput = { action: 'fix', summary: 'SO plan', steps: ['Step 1'], estimatedComplexity: 'low' };
      spawnCli.mockImplementationOnce(async function* () {
        yield { type: 'result', subtype: 'success', structured_output: validStructuredOutput, session_id: 'sess-s13' };
      });

      const service = createStageAgentService(createClaudeCliPlanSvc());
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const result = await service.generatePlan({ action: 'fix', issueContent: 'Issue content' });

      expect(spawnCli).toHaveBeenCalledTimes(1);
      expect(result.plan.summary).toBe('SO plan');
    });
  });

  describe('generate schema registration', () => {
    beforeEach(() => {
      spawnCli.mockReset();
      buildCliArgs.mockReset();
      buildCliArgs.mockReturnValue([]);
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('resolveStageJsonSchema returns a non-empty string for the generate stage', () => {
      const service = createStageAgentService(createConfigService());
      const schema = (service as unknown as { resolveStageJsonSchema: (s: string) => string | undefined })
        .resolveStageJsonSchema('generate');
      expect(typeof schema).toBe('string');
      expect((schema as string).length).toBeGreaterThan(0);
    });

    it('keeps optional review fields out of the required list sent to the Claude CLI', () => {
      const service = createStageAgentService(createConfigService());
      const passOpts = (service as unknown as {
        buildCliStagePassOpts: (p: Record<string, unknown>) => { jsonSchema?: string };
      }).buildCliStagePassOpts({ stage: 'review', prompt: 'p', systemPrompt: 's' });
      const required = (JSON.parse(passOpts.jsonSchema as string) as { required: string[] }).required;
      expect(required).not.toContain('approvalReason');
    });

    it('rejects with a parse-category error whose message references "ticket" when both CLI passes emit schema-invalid content', async () => {
      const invalidContent = JSON.stringify({ title: 'T' });
      spawnCli
        .mockImplementationOnce(async function* () {
          yield { type: 'result', subtype: 'success', result: invalidContent, session_id: 'sess-gen-1' };
        })
        .mockImplementationOnce(async function* () {
          yield { type: 'result', subtype: 'success', result: invalidContent, session_id: 'sess-gen-1' };
        });

      const createClaudeCliGenerateConfigService = (): ConfigService =>
        ({
          get: jest.fn((key: string, defaultValue?: unknown) => {
            const values: Record<string, unknown> = {
              'stages.generate.backend': 'cli',
              'stages.generate.provider': 'anthropic',
              'stages.generate.model': 'claude-sonnet-4-6',
              'ai.provider': 'anthropic',
              'ai.model': 'claude-sonnet-4-6',
            };
            return key in values ? values[key] : defaultValue;
          }),
        }) as unknown as ConfigService;

      const service = createStageAgentService(createClaudeCliGenerateConfigService());
      jest.spyOn(console, 'log').mockImplementation(() => {});

      await expect(
        service.generateFromPrompt('Generate a ticket')
      ).rejects.toMatchObject({
        category: 'parse',
        message: expect.stringContaining('Failed to parse ticket'),
      });
    });

    it('forwards resumeProviderSessionId to runStagePrompt when provided', async () => {
      const service = createStageAgentService(createConfigService());
      const validContent = JSON.stringify({ title: 'T', type: 'task', priority: 'medium', description: 'D' });
      const mockRunStagePrompt = jest.fn().mockResolvedValue({ content: validContent, sessionId: 'sess_resumed' });
      (service as unknown as { runStagePrompt: jest.Mock }).runStagePrompt = mockRunStagePrompt;

      const result = await service.generateFromPrompt('Generate a ticket', undefined, 'sess_prior');

      expect(mockRunStagePrompt).toHaveBeenCalledWith(
        expect.objectContaining({ resumeProviderSessionId: 'sess_prior' })
      );
      expect(result.sessionId).toBe('sess_resumed');
    });
  });

  describe('S1 diff threading', () => {
    const minimalDiff = [
      'diff --git a/src/foo.ts b/src/foo.ts',
      'index 0000001..0000002 100644',
      '--- a/src/foo.ts',
      '+++ b/src/foo.ts',
      '@@ -1,2 +1,3 @@',
      ' line 1',
      '+line 2 added',
      ' line 2',
    ].join('\n');

    beforeEach(() => {
      spawnCli.mockReset();
      buildCliArgs.mockReturnValue([]);
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('preserves review issue line numbers when the actual diff is threaded to parseAndProcessReview', async () => {
      const reviewWithIssue = JSON.stringify({
        summary: 'Found an issue',
        issues: [{ file: 'src/foo.ts', line: 2, message: 'Issue at line 2', severity: 'error' }],
        suggestions: [],
        approved: false,
        approvalReason: 'Blocked by the reported issue',
        traceProvenance: 'unavailable',
      });

      spawnCli
        .mockImplementationOnce(async function* () {
          yield { type: 'result', subtype: 'success', result: reviewWithIssue, session_id: 'sess-s1' };
        })
        .mockImplementationOnce(async function* () {
          yield { type: 'assistant', message: { content: [{ type: 'text', text: 'Summary.' }] } };
        });

      const createClaudeCliReviewSvc = (): ConfigService =>
        ({
          get: jest.fn((key: string, defaultValue?: unknown) => {
            const values: Record<string, unknown> = {
              'stages.review.backend': 'cli',
              'stages.review.provider': 'anthropic',
              'stages.review.model': 'claude-sonnet-4-5-20250514',
              'ai.provider': 'anthropic',
              'ai.model': 'claude-sonnet-4-5-20250514',
            };
            return key in values ? values[key] : defaultValue;
          }),
        }) as unknown as ConfigService;

      const service = createStageAgentService(createClaudeCliReviewSvc());
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const result = await service.reviewCode(minimalDiff, []);

      expect(result.review.issues).toHaveLength(1);
      expect(result.review.issues[0].line).toBe(2);
    });
  });

  it('forwards onProgress callback to runStagePrompt when reviewing code', async () => {
    const service = createStageAgentService(createConfigService());
    const mockRunStagePrompt = jest.fn().mockResolvedValue({
      content: JSON.stringify({
        summary: 'Looks good',
        issues: [],
        suggestions: [],
        approved: true,
        traceProvenance: 'unavailable',
      }),
    });
    (service as unknown as { runStagePrompt: jest.Mock }).runStagePrompt = mockRunStagePrompt;

    const onProgress = jest.fn();
    await service.reviewCode('diff --git a/f b/f', [], undefined, undefined, undefined, onProgress);

    expect(mockRunStagePrompt).toHaveBeenCalledWith(expect.objectContaining({ onProgress }));

    jest.restoreAllMocks();
  });

  describe('enrichPlanWithDirectoryConfigs', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('appends discovered config paths to plan.affectedFilesContext', () => {
      const config = createConfigService();
      const service = createStageAgentService(config);
      const plan: any = {
        summary: 'test',
        steps: [],
        estimatedComplexity: 'low',
        affectedFiles: [{ filePath: 'wf/src/agents/planner.ts', status: 'found' }],
        affectedRepositories: ['wf'],
        affectedFilesContext: [],
      };
      mockDiscoverDirAgentConfigs.mockReturnValue([
        { filePath: 'wf/src/agents/CLAUDE.md', status: 'found' },
      ]);

      service.enrichPlanWithDirectoryConfigs(plan, '/repos/wf');

      expect(plan.affectedFilesContext).toContainEqual({
        filePath: 'wf/src/agents/CLAUDE.md',
        status: 'found',
      });
    });

    it('does not duplicate paths already in affectedFilesContext', () => {
      const config = createConfigService();
      const service = createStageAgentService(config);
      const existing = { filePath: 'wf/src/agents/CLAUDE.md', status: 'found' as const };
      const plan: any = {
        summary: 'test',
        steps: [],
        estimatedComplexity: 'low',
        affectedFiles: [{ filePath: 'wf/src/agents/planner.ts', status: 'found' }],
        affectedRepositories: ['wf'],
        affectedFilesContext: [existing],
      };
      mockDiscoverDirAgentConfigs.mockReturnValue([existing]);

      service.enrichPlanWithDirectoryConfigs(plan, '/repos/wf');

      const matches = plan.affectedFilesContext.filter(
        (e: any) => e.filePath === 'wf/src/agents/CLAUDE.md',
      );
      expect(matches).toHaveLength(1);
    });

    it('uses implement stage provider from config for filename resolution', () => {
      const config = {
        get: jest.fn((key: string) =>
          key === 'stages.implement.provider' ? 'openai' : undefined,
        ),
      } as unknown as ConfigService;
      const service = createStageAgentService(config);
      const plan: any = {
        summary: 'test',
        steps: [],
        estimatedComplexity: 'low',
        affectedFiles: [{ filePath: 'wf/src/commands/plan.ts', status: 'found' }],
        affectedRepositories: ['wf'],
        affectedFilesContext: [],
      };
      mockDiscoverDirAgentConfigs.mockReturnValue([]);

      service.enrichPlanWithDirectoryConfigs(plan, '/repos/wf');

      expect(mockDiscoverDirAgentConfigs).toHaveBeenCalledWith(
        expect.any(Array),
        'openai',
        expect.any(String),
      );
    });

    it('is a no-op when no config files are found', () => {
      const config = createConfigService();
      const service = createStageAgentService(config);
      const plan: any = {
        summary: 'test',
        steps: [],
        estimatedComplexity: 'low',
        affectedFiles: [],
        affectedRepositories: ['wf'],
        affectedFilesContext: [{ filePath: 'wf/package.json', status: 'found' }],
      };
      mockDiscoverDirAgentConfigs.mockReturnValue([]);

      service.enrichPlanWithDirectoryConfigs(plan, '/repos/wf');

      expect(plan.affectedFilesContext).toHaveLength(1);
    });

    it('initializes affectedFilesContext as [] when originally undefined', () => {
      const config = createConfigService();
      const service = createStageAgentService(config);
      const plan: any = {
        summary: 'test',
        steps: [],
        estimatedComplexity: 'low',
        affectedFiles: [{ filePath: 'wf/src/agents/planner.ts', status: 'found' }],
        affectedRepositories: ['wf'],
        affectedFilesContext: undefined,
      };
      mockDiscoverDirAgentConfigs.mockReturnValue([
        { filePath: 'wf/src/agents/CLAUDE.md', status: 'found' },
      ]);

      service.enrichPlanWithDirectoryConfigs(plan, '/repos/wf');

      expect(plan.affectedFilesContext).toEqual([
        { filePath: 'wf/src/agents/CLAUDE.md', status: 'found' },
      ]);
    });
  });

  describe('reviewCode with screenshots', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('passes screenshots from opts into StagePromptParams', async () => {
      const service = createStageAgentService(createConfigService());
      const mockRunStagePrompt = jest.fn().mockResolvedValue({
        content: JSON.stringify({
          summary: 'ok', issues: [], suggestions: [], approved: true, traceProvenance: 'unavailable',
        }),
      });
      (service as unknown as { runStagePrompt: jest.Mock }).runStagePrompt = mockRunStagePrompt;
      const mockScreenshot = { path: '/p/a.png', mediaType: 'image/png' as const, base64: 'x' };

      await service.reviewCode('diff --git a/f b/f', [], undefined, undefined, undefined, undefined, {
        screenshots: [mockScreenshot],
      });

      const params = mockRunStagePrompt.mock.calls[0][0];
      expect(params.screenshots).toEqual([mockScreenshot]);
    });

    it('appends UI compliance section to systemPrompt when screenshots are present', async () => {
      const service = createStageAgentService(createConfigService());
      const mockRunStagePrompt = jest.fn().mockResolvedValue({
        content: JSON.stringify({
          summary: 'ok', issues: [], suggestions: [], approved: true, traceProvenance: 'unavailable',
        }),
      });
      (service as unknown as { runStagePrompt: jest.Mock }).runStagePrompt = mockRunStagePrompt;
      const mockScreenshot = { path: '/p/a.png', mediaType: 'image/png' as const, base64: 'x' };

      await service.reviewCode('diff --git a/f b/f', [], undefined, undefined, undefined, undefined, {
        screenshots: [mockScreenshot],
      });

      const params = mockRunStagePrompt.mock.calls[0][0];
      expect(params.systemPrompt).toContain('UI design compliance');
    });

    it('appends screenshot paths to prompt for agent-SDK dispatch', async () => {
      const service = createStageAgentService(createConfigService());
      const mockResponse = JSON.stringify({
        summary: 'ok', issues: [], suggestions: [], approved: true, traceProvenance: 'unavailable',
      });
      let capturedParams: unknown;
      jest.spyOn(service as any, 'runOpenAiStagePrompt').mockImplementation(async (p: unknown) => {
        capturedParams = p;
        return { content: mockResponse };
      });
      const mockScreenshot = { path: '/p/design.png', mediaType: 'image/png' as const, base64: 'x' };

      await service.reviewCode('diff --git a/f b/f', [], undefined, undefined, undefined, undefined, {
        screenshots: [mockScreenshot],
      });

      expect((capturedParams as { prompt: string }).prompt).toContain('Design screenshots (accessible via filesystem)');
      expect((capturedParams as { prompt: string }).prompt).toContain('/p/design.png');
    });
  });

  describe('resolveTargetForStage', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('returns configured provider and model for a stage', () => {
      const svc = createStageAgentService(
        { get: (key: string) => {
          if (key === 'stages.implement.provider') return 'anthropic';
          if (key === 'stages.implement.model') return 'claude-sonnet-4-6';
          return undefined;
        } } as unknown as ConfigService,
      );
      expect(svc.resolveTargetForStage('implement')).toEqual({ provider: 'anthropic', model: 'claude-sonnet-4-6' });
    });

    it('uses the implement default model before the provider default', () => {
      const svc = createStageAgentService(
        { get: (key: string) => {
          if (key === 'stages.implement.provider') return 'openai';
          if (key === 'stages.implement.models') return { default: 'gpt-5.6-terra', mechanical: 'gpt-5.6-luna' };
          if (key === 'ai.providers') return [{ provider: 'openai', model: 'gpt-5.5' }];
          return undefined;
        } } as unknown as ConfigService,
      );

      expect(svc.resolveTargetForStage('implement')).toEqual({ provider: 'openai', model: 'gpt-5.6-terra' });
    });

    it('falls back to the provider default model when no stage model is configured', () => {
      const svc = createStageAgentService(
        { get: (key: string) => {
          if (key === 'stages.implement.provider') return 'anthropic';
          return undefined;
        } } as unknown as ConfigService,
      );
      const target = svc.resolveTargetForStage('implement');
      expect(target.provider).toBe('anthropic');
      expect(target.model.length).toBeGreaterThan(0);
    });

    it('logResolvedStageTarget writes the resolved line to the terminal and the log file', () => {
      const logFileWriterModule = require('../../common/logger/log-file-writer');
      const appendSpy = jest.spyOn(logFileWriterModule, 'appendToLogFile').mockImplementation(() => undefined);
      const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
      const svc = createStageAgentService(
        { get: (key: string) => {
          if (key === 'stages.implement.provider') return 'anthropic';
          if (key === 'stages.implement.model') return 'claude-sonnet-4-6';
          return undefined;
        } } as unknown as ConfigService,
      );

      svc.logResolvedStageTarget('implement');

      const printed = consoleSpy.mock.calls.map(call => String(call[0]));
      expect(printed.some(line =>
        line.includes('llm.adapter resolved-provider=anthropic resolved-model=claude-sonnet-4-6')
      )).toBe(true);
      expect(appendSpy).toHaveBeenCalledWith(
        'INFO',
        'llm.adapter resolved-provider=anthropic resolved-model=claude-sonnet-4-6',
        'llm-adapter',
      );
    });

    const createImplementAnthropicConfigService = (): ConfigService =>
      ({ get: (key: string) => {
        if (key === 'stages.implement.provider') return 'anthropic';
        if (key === 'stages.implement.model') return 'claude-sonnet-4-6';
        return undefined;
      } } as unknown as ConfigService);

    it('logResolvedStageTarget logs the provider and model overrides to both sinks', () => {
      const logFileWriterModule = require('../../common/logger/log-file-writer');
      const appendSpy = jest.spyOn(logFileWriterModule, 'appendToLogFile').mockImplementation(() => undefined);
      const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
      const svc = createStageAgentService(createImplementAnthropicConfigService());

      svc.logResolvedStageTarget('implement', { provider: 'openai', model: 'gpt-x' });

      const printed = consoleSpy.mock.calls.map(call => String(call[0]));
      expect(printed.some(line => line.includes('llm.adapter resolved-provider=openai resolved-model=gpt-x')))
        .toBe(true);
      expect(appendSpy).toHaveBeenCalledWith(
        'INFO',
        'llm.adapter resolved-provider=openai resolved-model=gpt-x',
        'llm-adapter',
      );
    });

    it('logResolvedStageTarget keeps the stage provider when only the model is overridden', () => {
      const logFileWriterModule = require('../../common/logger/log-file-writer');
      const appendSpy = jest.spyOn(logFileWriterModule, 'appendToLogFile').mockImplementation(() => undefined);
      const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
      const svc = createStageAgentService(createImplementAnthropicConfigService());

      svc.logResolvedStageTarget('implement', { model: 'gpt-x' });

      const printed = consoleSpy.mock.calls.map(call => String(call[0]));
      expect(printed.some(line => line.includes('llm.adapter resolved-provider=anthropic resolved-model=gpt-x')))
        .toBe(true);
      expect(appendSpy).toHaveBeenCalledWith(
        'INFO',
        'llm.adapter resolved-provider=anthropic resolved-model=gpt-x',
        'llm-adapter',
      );
    });
  });

  describe('start llm.adapter line names the dispatched target', () => {
    const createGenerateCliConfigService = (provider: string): ConfigService =>
      ({
        get: jest.fn((key: string, defaultValue?: unknown) => {
          const values: Record<string, unknown> = {
            'stages.generate.backend': 'cli',
            'stages.generate.provider': provider,
            'stages.generate.model': 'stage-model',
          };
          return key in values ? values[key] : defaultValue;
        }),
      }) as unknown as ConfigService;

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('emits the start line with the override model when modelOverride is set', async () => {
      const logFileWriterModule = require('../../common/logger/log-file-writer');
      jest.spyOn(logFileWriterModule, 'appendToLogFile').mockImplementation(() => undefined);
      const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
      const svc = createStageAgentService(createGenerateCliConfigService('openai'));
      jest.spyOn(svc as any, 'codexCliChatTurn').mockResolvedValue({ content: 'ok' });

      await svc.chatTurn({ stage: 'generate', systemPrompt: 'sys', userMessage: 'hi', modelOverride: 'gpt-x' });

      const printed = consoleSpy.mock.calls.map(call => String(call[0]));
      expect(printed.some(line => /llm\.adapter call=\d+ resolved-provider=openai resolved-model=gpt-x$/.test(line)))
        .toBe(true);
    });

    it('emits the start line naming the override provider when providerOverride is set', async () => {
      const logFileWriterModule = require('../../common/logger/log-file-writer');
      jest.spyOn(logFileWriterModule, 'appendToLogFile').mockImplementation(() => undefined);
      const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
      const svc = createStageAgentService(createGenerateCliConfigService('anthropic'));
      jest.spyOn(svc as any, 'codexCliChatTurn').mockResolvedValue({ content: 'ok' });

      await svc.chatTurn({ stage: 'generate', systemPrompt: 'sys', userMessage: 'hi', providerOverride: 'openai' });

      const printed = consoleSpy.mock.calls.map(call => String(call[0]));
      expect(printed.some(
        line => /llm\.adapter call=\d+ resolved-provider=openai resolved-model=stage-model$/.test(line)
      )).toBe(true);
    });

    describe('closing line pairs with the opening line', () => {
      const openingLine = 'llm.adapter call=1 resolved-provider=openai resolved-model=stage-model';
      const chatParams = { stage: 'generate', systemPrompt: 'sys', userMessage: 'hi' } as const;

      const readAdapterLines = (appendSpy: jest.SpyInstance): string[] =>
        appendSpy.mock.calls.filter(call => call[2] === 'llm-adapter').map(call => String(call[1]));

      const readAdapterLevels = (appendSpy: jest.SpyInstance): string[] =>
        appendSpy.mock.calls.filter(call => call[2] === 'llm-adapter').map(call => String(call[0]));

      const arrangeService = (config: ConfigService = createGenerateCliConfigService('openai')) => {
        const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
        const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        const svc = createStageAgentService(config);
        const codexSpy = jest.spyOn(svc as any, 'codexCliChatTurn');
        return { appendSpy, consoleSpy, svc, codexSpy };
      };

      it('prints an opening and closing line sharing one call id', async () => {
        const { appendSpy, consoleSpy, svc, codexSpy } = arrangeService();
        codexSpy.mockResolvedValue({ content: 'ok', costUsd: 0.05 });

        await svc.chatTurn(chatParams);

        expect(codexSpy).toHaveBeenCalledTimes(1);
        expect((codexSpy.mock.calls[0][0] as { stage: string }).stage).toBe('generate');
        const closingLine = `${openingLine} status=ok cost=$0.0500`;
        expect(readAdapterLines(appendSpy)).toEqual([openingLine, closingLine]);
        expect(readAdapterLevels(appendSpy)).toEqual(['INFO', 'INFO']);
        const printed = consoleSpy.mock.calls.map(call => String(call[0]));
        expect(printed.some(line => line.includes(`ℹ ${openingLine}`) && !line.includes('status='))).toBe(true);
        expect(printed.some(line => line.includes(`ℹ ${closingLine}`))).toBe(true);
      });

      it('prints cost=n/a when the backend reports no cost', async () => {
        const { appendSpy, svc, codexSpy } = arrangeService();
        codexSpy.mockResolvedValue({ content: 'ok' });

        await svc.chatTurn(chatParams);

        expect(codexSpy).toHaveBeenCalledTimes(1);
        expect((codexSpy.mock.calls[0][0] as { stage: string }).stage).toBe('generate');
        expect(readAdapterLines(appendSpy).at(-1)).toBe(`${openingLine} status=ok cost=n/a`);
      });

      it('does not log status=failed when writing the status=ok line throws after a successful turn', async () => {
        const { appendSpy, svc, codexSpy } = arrangeService();
        const turnResult = { content: 'ok', costUsd: 0.05 };
        codexSpy.mockResolvedValue(turnResult);
        appendSpy.mockImplementation((_level, line) => {
          if (String(line).includes('status=ok')) throw new Error('log write failed');
        });

        await expect(svc.chatTurn(chatParams)).rejects.toThrow('log write failed');

        expect(readAdapterLines(appendSpy).filter(line => line.includes('status=failed'))).toHaveLength(0);
      });

      it('prints status=failed with the error cause at warning level and rethrows the same error', async () => {
        const { appendSpy, consoleSpy, svc, codexSpy } = arrangeService();
        const boom = new Error('boom');
        codexSpy.mockRejectedValue(boom);

        await expect(svc.chatTurn(chatParams)).rejects.toBe(boom);

        expect(codexSpy).toHaveBeenCalledTimes(1);
        expect((codexSpy.mock.calls[0][0] as { stage: string }).stage).toBe('generate');
        const closingLine = `${openingLine} status=failed error=boom`;
        expect(readAdapterLines(appendSpy)).toEqual([openingLine, closingLine]);
        expect(readAdapterLevels(appendSpy)).toEqual(['INFO', 'WARN']);
        const printed = consoleSpy.mock.calls.map(call => String(call[0]));
        expect(printed.some(line => line.includes(`⚠ ${closingLine}`))).toBe(true);
        expect(printed.some(line => line.includes(`ℹ ${closingLine}`))).toBe(false);
      });

      it('collapses whitespace and caps the error cause at 300 characters', async () => {
        const { appendSpy, svc, codexSpy } = arrangeService();
        const longError = new Error(`line one\n   line two ${'x'.repeat(400)}`);
        codexSpy.mockRejectedValue(longError);

        await expect(svc.chatTurn(chatParams)).rejects.toBe(longError);

        expect(codexSpy).toHaveBeenCalledTimes(1);
        expect((codexSpy.mock.calls[0][0] as { stage: string }).stage).toBe('generate');
        const collapsedMessage = `line one line two ${'x'.repeat(400)}`.slice(0, 300);
        const closingLine = `${openingLine} status=failed error=${collapsedMessage}`;
        expect(readAdapterLines(appendSpy)).toEqual([openingLine, closingLine]);
      });

      it('gives each retry attempt its own call id', async () => {
        const { appendSpy, svc, codexSpy } = arrangeService();
        const staleError = new Error('No conversation found with session ID: stale-sid');
        codexSpy
          .mockRejectedValueOnce(staleError)
          .mockResolvedValueOnce({ content: 'fresh', costUsd: 0.01 });

        await svc.chatTurn({ ...chatParams, session: { provider: 'openai', sessionId: 'stale-sid' } } as never);

        expect(codexSpy).toHaveBeenCalledTimes(2);
        expect((codexSpy.mock.calls[1][0] as { stage: string }).stage).toBe('generate');
        const secondOpening = openingLine.replace('call=1', 'call=2');
        expect(readAdapterLines(appendSpy)).toEqual([
          openingLine,
          `${openingLine} status=failed error=${staleError.message}`,
          secondOpening,
          `${secondOpening} status=ok cost=$0.0100`,
        ]);
        expect(readAdapterLevels(appendSpy)).toEqual(['INFO', 'WARN', 'INFO', 'INFO']);
      });

      it('gives each retry attempt its own call id on the unavailable-model fallback path', async () => {
        const fallbackConfig = {
          get: jest.fn((key: string, defaultValue?: unknown) => {
            const values: Record<string, unknown> = {
              'stages.generate.backend': 'cli',
              'stages.generate.provider': 'openai',
              'stages.generate.model': 'gpt-4-turbo',
              'ai.provider': 'openai',
              'ai.model': 'gpt-5.4-mini',
              'ai.providers': [{ provider: 'openai', model: 'gpt-5.4-mini' }],
            };
            return key in values ? values[key] : defaultValue;
          }),
        } as unknown as ConfigService;
        const { appendSpy, svc, codexSpy } = arrangeService(fallbackConfig);
        const providerError = new AiProviderError('model gpt-4-turbo not found', undefined, true, 'api');
        codexSpy
          .mockRejectedValueOnce(providerError)
          .mockResolvedValueOnce({ content: 'ok', costUsd: 0.02 });

        await svc.chatTurn(chatParams);

        expect(codexSpy).toHaveBeenCalledTimes(2);
        expect((codexSpy.mock.calls[1][0] as { stage: string }).stage).toBe('generate');
        const firstOpening = 'llm.adapter call=1 resolved-provider=openai resolved-model=gpt-4-turbo';
        const secondOpening = 'llm.adapter call=2 resolved-provider=openai resolved-model=gpt-5.4-mini';
        expect(readAdapterLines(appendSpy)).toEqual([
          firstOpening,
          `${firstOpening} status=failed error=${providerError.message}`,
          secondOpening,
          `${secondOpening} status=ok cost=$0.0200`,
        ]);
        expect(readAdapterLevels(appendSpy)).toEqual(['INFO', 'WARN', 'INFO', 'INFO']);
      });

      it('gives concurrent chatTurn calls different ids', async () => {
        const { appendSpy, svc, codexSpy } = arrangeService();
        const resolvers: Array<(value: { content: string }) => void> = [];
        codexSpy.mockImplementation(() => new Promise(resolve => resolvers.push(resolve)));

        const first = svc.chatTurn(chatParams);
        const second = svc.chatTurn(chatParams);
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(codexSpy).toHaveBeenCalledTimes(2);
        expect(resolvers).toHaveLength(2);
        for (const resolve of resolvers) resolve({ content: 'ok' });
        await Promise.all([first, second]);

        expect(codexSpy).toHaveBeenCalledTimes(2);
        expect((codexSpy.mock.calls[1][0] as { stage: string }).stage).toBe('generate');
        const lines = readAdapterLines(appendSpy);
        expect(lines.filter(line => line.startsWith('llm.adapter call=1 '))).toHaveLength(2);
        expect(lines.filter(line => line.startsWith('llm.adapter call=2 '))).toHaveLength(2);
      });

      it('prints the closing line for the anthropic agent backend', async () => {
        const anthropicConfig = {
          get: jest.fn((key: string, defaultValue?: unknown) => {
            const values: Record<string, unknown> = {
              'stages.generate.backend': 'agent',
              'stages.generate.provider': 'anthropic',
              'stages.generate.model': 'claude-sonnet-4-6',
            };
            return key in values ? values[key] : defaultValue;
          }),
        } as unknown as ConfigService;
        const { appendSpy, svc, codexSpy } = arrangeService(anthropicConfig);
        const anthropicSpy = jest.spyOn(svc as any, 'anthropicChatTurn').mockResolvedValue({ content: 'ok', costUsd: 0.12 });

        await svc.chatTurn(chatParams);

        expect(anthropicSpy).toHaveBeenCalledTimes(1);
        expect((anthropicSpy.mock.calls[0][0] as { stage: string }).stage).toBe('generate');
        expect(codexSpy).not.toHaveBeenCalled();
        const anthropicOpeningLine = 'llm.adapter call=1 resolved-provider=anthropic resolved-model=claude-sonnet-4-6';
        const anthropicClosingLine = 'llm.adapter call=1 resolved-provider=anthropic resolved-model=claude-sonnet-4-6 status=ok cost=$0.1200';
        expect(readAdapterLines(appendSpy)).toEqual([anthropicOpeningLine, anthropicClosingLine]);
      });
    });

    describe('stage prompt closing line pairs with the opening line', () => {
      const openingLine = 'llm.adapter call=1 resolved-provider=openai resolved-model=stage-model';

      const readAdapterLines = (appendSpy: jest.SpyInstance): string[] =>
        appendSpy.mock.calls.filter(call => call[2] === 'llm-adapter').map(call => String(call[1]));

      const readAdapterLevels = (appendSpy: jest.SpyInstance): string[] =>
        appendSpy.mock.calls.filter(call => call[2] === 'llm-adapter').map(call => String(call[0]));

      const createFallbackStageConfigService = (): ConfigService =>
        ({
          get: jest.fn((key: string, defaultValue?: unknown) => {
            const values: Record<string, unknown> = {
              'stages.generate.backend': 'cli',
              'stages.generate.provider': 'openai',
              'stages.generate.model': 'gpt-4-turbo',
              'ai.provider': 'openai',
              'ai.model': 'gpt-5.4-mini',
              'ai.providers': [{ provider: 'openai', model: 'gpt-5.4-mini' }],
            };
            return key in values ? values[key] : defaultValue;
          }),
        }) as unknown as ConfigService;

      const arrangeService = (config: ConfigService = createGenerateCliConfigService('openai')) => {
        const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
        const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        const svc = createStageAgentService(config);
        const dispatchSpy = jest.spyOn(svc as any, 'dispatchToBackend');
        return { appendSpy, consoleSpy, svc, dispatchSpy };
      };

      afterEach(() => {
        jest.restoreAllMocks();
      });

      it('prints an opening and closing line sharing one call id for a stage prompt', async () => {
        const { appendSpy, consoleSpy, svc, dispatchSpy } = arrangeService();
        dispatchSpy.mockResolvedValue({ content: 'ok', costUsd: 0.05 });

        await svc.generateFromPrompt('Summarise this');

        expect(dispatchSpy).toHaveBeenCalledTimes(1);
        expect((dispatchSpy.mock.calls[0][0] as { stage: string }).stage).toBe('generate');
        const closingLine = `${openingLine} status=ok cost=$0.0500`;
        expect(readAdapterLines(appendSpy)).toEqual([openingLine, closingLine]);
        expect(readAdapterLevels(appendSpy)).toEqual(['INFO', 'INFO']);
        const printed = consoleSpy.mock.calls.map(call => String(call[0]));
        expect(printed.some(line => line.includes(`ℹ ${openingLine}`) && !line.includes('status='))).toBe(true);
      });

      it('prints the SDK cost on the closing line for the anthropic agent stage backend', async () => {
        const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
        jest.spyOn(console, 'log').mockImplementation(() => {});
        const messages = [{ type: 'result', subtype: 'success', result: 'done', session_id: 'sess-a', total_cost_usd: 0.0731 }];
        const stream = (async function* () {
          yield* messages;
        })();
        const mockQuery = jest.fn().mockReturnValue(Object.assign(stream, { close: jest.fn() }));
        mockLoadAnthropicAgentSdk.mockReset();
        mockLoadAnthropicAgentSdk.mockResolvedValue({ query: mockQuery });
        const config = {
          get: jest.fn((key: string, defaultValue?: unknown) => {
            const values: Record<string, unknown> = {
              'stages.generate.backend': 'agent',
              'stages.generate.provider': 'anthropic',
              'stages.generate.model': 'claude-sonnet-4-6',
              'ai.anthropicApiKey': 'test-key',
            };
            return key in values ? values[key] : defaultValue;
          }),
        } as unknown as ConfigService;

        const result = await createStageAgentService(config).generateFromPrompt('Summarise this');

        expect(result.content).toBe('done');
        const closing = readAdapterLines(appendSpy).at(-1);
        expect(closing).toBe(
          'llm.adapter call=1 resolved-provider=anthropic resolved-model=claude-sonnet-4-6 status=ok cost=$0.0731'
        );
      });

      const anthropicOpeningLine = 'llm.adapter call=1 resolved-provider=anthropic resolved-model=stage-model';

      const mockCliResult = (totalCostUsd: unknown): void => {
        spawnCli.mockReset();
        spawnCli.mockReturnValue(
          (async function* () {
            yield {
              type: 'result', subtype: 'success', structured_output: { answer: 'done' }, session_id: 'sess-c',
              total_cost_usd: totalCostUsd,
            };
          })()
        );
      };

      it('prints the CLI cost on the closing line for the anthropic CLI stage backend', async () => {
        const { appendSpy, svc } = arrangeService(createGenerateCliConfigService('anthropic'));
        mockCliResult(0.0731);

        const result = await svc.generateFromPrompt('Summarise this');

        expect(result.content).toBe('{"answer":"done"}');
        expect(spawnCli).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(spawnCli.mock.calls[0])).toContain('Summarise this');
        expect(readAdapterLines(appendSpy).at(-1)).toBe(`${anthropicOpeningLine} status=ok cost=$0.0731`);
      });

      it('prints the Codex token cost on the closing line for the codex CLI stage backend', async () => {
        const config = {
          get: jest.fn((key: string, defaultValue?: unknown) => {
            const values: Record<string, unknown> = {
              'stages.generate.backend': 'cli',
              'stages.generate.provider': 'openai',
              'stages.generate.model': 'gpt-4o',
            };
            return key in values ? values[key] : defaultValue;
          }),
        } as unknown as ConfigService;
        const { appendSpy, svc, dispatchSpy } = arrangeService(config);
        const validTicket = JSON.stringify({ title: 'T', type: 'task', priority: 'medium', description: 'D' });
        spawnCodex.mockReset();
        buildCodexCliArgs.mockReset();
        buildCodexCliArgs.mockReturnValue([]);
        spawnCodex.mockImplementationOnce(async function* () {
          yield { type: 'thread.started', thread_id: 'thread-c' };
          yield { type: 'item.completed', item: { type: 'agent_message', text: validTicket } };
          yield { type: 'turn.completed', usage: { input_tokens: 1_000_000, output_tokens: 1_000_000 } };
        });

        const result = await svc.generateFromPrompt('Summarise this');

        expect(result.content).toBe(validTicket);
        expect(spawnCodex).toHaveBeenCalledTimes(1);
        expect(String(spawnCodex.mock.calls[0][2])).toContain('Summarise this');
        expect(dispatchSpy).toHaveBeenCalledTimes(1);
        expect((dispatchSpy.mock.calls[0][0] as { stage: string }).stage).toBe('generate');
        const codexOpeningLine = 'llm.adapter call=1 resolved-provider=openai resolved-model=gpt-4o';
        expect(readAdapterLines(appendSpy)).toEqual([codexOpeningLine, `${codexOpeningLine} status=ok cost=$12.5000`]);
        expect(readAdapterLevels(appendSpy)).toEqual(['INFO', 'INFO']);
      });

      it('prints the summed cost of Claude CLI schema-retry passes on one closing line', async () => {
        const { appendSpy, svc } = arrangeService(createGenerateCliConfigService('anthropic'));
        const validTicket = JSON.stringify({ title: 'T', type: 'task', priority: 'medium', description: 'D' });
        spawnCli.mockReset();
        spawnCli.mockImplementationOnce(async function* () {
          yield {
            type: 'result', subtype: 'success', result: JSON.stringify({ title: 'T' }), session_id: 'sess-r',
            total_cost_usd: 0.01,
          };
        });
        spawnCli.mockImplementationOnce(async function* () {
          yield { type: 'result', subtype: 'success', result: validTicket, session_id: 'sess-r', total_cost_usd: 0.02 };
        });

        const result = await svc.generateFromPrompt('Summarise this');

        expect(result.content).toBe(validTicket);
        expect(spawnCli).toHaveBeenCalledTimes(2);
        expect(JSON.stringify(spawnCli.mock.calls[0])).toContain('Summarise this');
        expect(readAdapterLines(appendSpy)).toEqual([
          anthropicOpeningLine,
          `${anthropicOpeningLine} status=ok cost=$0.0300`,
        ]);
      });

      it('prints cost=n/a when the CLI result reports a non-number cost', async () => {
        const { appendSpy, svc } = arrangeService(createGenerateCliConfigService('anthropic'));
        mockCliResult('0.0731');

        const result = await svc.generateFromPrompt('Summarise this');

        expect(result.content).toBe('{"answer":"done"}');
        expect(spawnCli).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(spawnCli.mock.calls[0])).toContain('Summarise this');
        expect(readAdapterLines(appendSpy)).toEqual([
          anthropicOpeningLine,
          `${anthropicOpeningLine} status=ok cost=n/a`,
        ]);
        expect(readAdapterLevels(appendSpy)).toEqual(['INFO', 'INFO']);
      });

      it('prints the OpenAI agent cost on the closing line for the openai agent stage backend', async () => {
        const config = {
          get: jest.fn((key: string, defaultValue?: unknown) => {
            const values: Record<string, unknown> = {
              'stages.generate.backend': 'agent',
              'stages.generate.provider': 'openai',
              'stages.generate.model': 'stage-model',
              'ai.openaiApiKey': 'test-key',
            };
            return key in values ? values[key] : defaultValue;
          }),
        } as unknown as ConfigService;
        const { appendSpy, svc, dispatchSpy } = arrangeService(config);
        jest.spyOn(svc as any, 'buildOpenAiStageAgent').mockResolvedValue({ agent: {}, runner: {}, context: {} });
        const processSpy = jest
          .spyOn(svc as any, 'processOpenAiStageResult')
          .mockResolvedValue({ content: 'ok', costUsd: 0.05, responseId: 'resp_1' });

        const result = await svc.generateFromPrompt('Summarise this');

        expect(result).toMatchObject({ content: 'ok', sessionId: 'resp_1' });
        expect(processSpy).toHaveBeenCalledTimes(1);
        expect(dispatchSpy).toHaveBeenCalledTimes(1);
        expect((dispatchSpy.mock.calls[0][0] as { stage: string }).stage).toBe('generate');
        expect(JSON.stringify(processSpy.mock.calls[0])).toContain('Summarise this');
        expect(readAdapterLines(appendSpy)).toEqual([
          'llm.adapter call=1 resolved-provider=openai resolved-model=stage-model',
          'llm.adapter call=1 resolved-provider=openai resolved-model=stage-model status=ok cost=$0.0500',
        ]);
      });

      it('prints cost=n/a when the stage backend reports no cost', async () => {
        const { appendSpy, svc, dispatchSpy } = arrangeService();
        dispatchSpy.mockResolvedValue({ content: 'ok' });

        await svc.generateFromPrompt('Summarise this');

        expect(dispatchSpy).toHaveBeenCalledTimes(1);
        expect((dispatchSpy.mock.calls[0][0] as { stage: string }).stage).toBe('generate');
        expect(readAdapterLines(appendSpy).at(-1)).toBe(`${openingLine} status=ok cost=n/a`);
      });

      it('prints status=failed with the error cause at warning level and rethrows the same stage-prompt error', async () => {
        const { appendSpy, consoleSpy, svc, dispatchSpy } = arrangeService();
        const boom = new Error('boom');
        dispatchSpy.mockRejectedValue(boom);

        await expect(svc.generateFromPrompt('Summarise this')).rejects.toBe(boom);

        expect(dispatchSpy).toHaveBeenCalledTimes(1);
        expect((dispatchSpy.mock.calls[0][0] as { stage: string }).stage).toBe('generate');
        expect(readAdapterLines(appendSpy)).toEqual([openingLine, `${openingLine} status=failed error=boom`]);
        expect(readAdapterLevels(appendSpy)).toEqual(['INFO', 'WARN']);
        const printed = consoleSpy.mock.calls.map(call => String(call[0]));
        expect(printed.some(line => line.includes('⚠ ') && line.includes('status=failed'))).toBe(true);
      });

      it('gives each stale-resume attempt its own call id', async () => {
        const { appendSpy, svc, dispatchSpy } = arrangeService();
        dispatchSpy
          .mockRejectedValueOnce(new Error('session_id not found'))
          .mockResolvedValueOnce({ content: 'ok' });

        await svc.generateFromPrompt('x', undefined, 'sess-1');

        expect(dispatchSpy).toHaveBeenCalledTimes(2);
        expect((dispatchSpy.mock.calls[1][0] as { stage: string }).stage).toBe('generate');
        expect(readAdapterLines(appendSpy)).toEqual([
          openingLine,
          `${openingLine} status=failed error=session_id not found`,
          openingLine.replace('call=1', 'call=2'),
          `${openingLine.replace('call=1', 'call=2')} status=ok cost=n/a`,
        ]);
      });

      it('gives each model-fallback attempt its own call id', async () => {
        const { appendSpy, svc, dispatchSpy } = arrangeService(createFallbackStageConfigService());
        dispatchSpy
          .mockRejectedValueOnce(new AiProviderError('model gpt-4-turbo not found', undefined, true, 'api'))
          .mockResolvedValueOnce({ content: 'ok' });

        await svc.generateFromPrompt('Summarise this');

        expect(dispatchSpy).toHaveBeenCalledTimes(2);
        expect((dispatchSpy.mock.calls[1][0] as { stage: string }).stage).toBe('generate');
        const lines = readAdapterLines(appendSpy);
        const first = 'llm.adapter call=1 resolved-provider=openai resolved-model=gpt-4-turbo';
        const second = 'llm.adapter call=2 resolved-provider=openai resolved-model=gpt-5.4-mini';
        expect(lines.filter(line => !line.includes('status='))).toEqual([first, second]);
        expect(lines.filter(line => line.startsWith(first) && line.includes('status='))).toHaveLength(1);
        expect(lines.filter(line => line.startsWith(second) && line.includes('status='))).toHaveLength(1);
      });

      it('shares one call counter across chat turns and stage prompts', async () => {
        const { appendSpy, svc, dispatchSpy } = arrangeService();
        jest.spyOn(svc as any, 'codexCliChatTurn').mockResolvedValue({ content: 'ok' });
        dispatchSpy.mockResolvedValue({ content: 'ok' });

        await svc.chatTurn({ stage: 'generate', systemPrompt: 'sys', userMessage: 'hi' });
        await svc.generateFromPrompt('x');

        expect(dispatchSpy).toHaveBeenCalledTimes(1);
        expect((dispatchSpy.mock.calls[0][0] as { stage: string }).stage).toBe('generate');
        expect(readAdapterLines(appendSpy).slice(-2)).toEqual([
          openingLine.replace('call=1', 'call=2'),
          `${openingLine.replace('call=1', 'call=2')} status=ok cost=n/a`,
        ]);
      });

      it('gives concurrent stage prompts different ids', async () => {
        const { appendSpy, svc, dispatchSpy } = arrangeService();
        const resolvers: Array<(value: { content: string }) => void> = [];
        dispatchSpy.mockImplementation(
          () => new Promise<{ content: string }>(resolve => { resolvers.push(resolve); })
        );

        const first = svc.generateFromPrompt('a');
        const second = svc.generateFromPrompt('b');
        await new Promise(resolve => setImmediate(resolve));

        expect(dispatchSpy).toHaveBeenCalledTimes(2);
        expect((dispatchSpy.mock.calls[1][0] as { stage: string }).stage).toBe('generate');
        for (const resolve of resolvers) resolve({ content: 'ok' });
        await Promise.all([first, second]);

        const lines = readAdapterLines(appendSpy);
        expect(lines.filter(line => !line.includes('status='))).toEqual([
          openingLine,
          openingLine.replace('call=1', 'call=2'),
        ]);
        expect(lines.filter(line => line.includes('call=1 ') && line.endsWith('status=ok cost=n/a'))).toHaveLength(1);
        expect(lines.filter(line => line.includes('call=2 ') && line.endsWith('status=ok cost=n/a'))).toHaveLength(1);
      });
    });
  });

  describe('anthropicChatTurn cost plumbing', () => {
    const createAnthropicAgentConfigService = (): ConfigService =>
      ({
        get: jest.fn((key: string, defaultValue?: unknown) => {
          const values: Record<string, unknown> = {
            'stages.review.backend': 'agent',
            'stages.review.provider': 'anthropic',
            'stages.review.model': 'claude-sonnet-4-6',
            'ai.provider': 'anthropic',
            'ai.model': 'claude-sonnet-4-6',
          };
          return key in values ? values[key] : defaultValue;
        }),
      }) as unknown as ConfigService;

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('exposes costUsd extracted from the Anthropic SDK result message', async () => {
      const service = createStageAgentService(createAnthropicAgentConfigService());
      const fakeSession = Object.assign(
        (async function* () {
          yield { type: 'result', subtype: 'success', is_error: false, result: 'hello world', total_cost_usd: 0.03 };
        })(),
        { close: jest.fn() }
      );

      const result = await (service as any).processAnthropicChatResult(fakeSession);
      expect(result.costUsd).toBe(0.03);
    });

    it('prints Provider session and Result extracted via for Anthropic chat turns', async () => {
      const mockPresenter = { agentLine: jest.fn(), accent: jest.fn(), note: jest.fn() };
      const service = createStageAgentService(
        createAnthropicAgentConfigService(), mockPresenter as unknown as CliPresenter
      );
      const fakeSession = Object.assign(
        (async function* () {
          yield {
            type: 'result', subtype: 'success', is_error: false, result: 'hello', session_id: 'sess-chat-1',
          };
        })(),
        { close: jest.fn() }
      );

      await (service as any).processAnthropicChatResult(fakeSession);

      const lines = mockPresenter.agentLine.mock.calls.map(([, line]) => line);
      expect(mockPresenter.agentLine).toHaveBeenCalled();
      expect(lines).toContainEqual(expect.stringContaining('Result extracted via'));
      expect(lines).toContain('Provider session: sess-chat-1');
    });

    it('normalizes Anthropic structured_output into chat content', async () => {
      const service = createStageAgentService(createAnthropicAgentConfigService());
      const fakeSession = Object.assign(
        (async function* () {
          yield { type: 'result', subtype: 'success', is_error: false, structured_output: { findings: [] } };
        })(),
        { close: jest.fn() }
      );

      const result = await (service as any).processAnthropicChatResult(fakeSession);

      expect(result.content).toBe('{"findings":[]}');
    });
  });

  describe('openAiChatTurn cost plumbing', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('threads costUsd from processOpenAiStageResult through openAiChatTurn', async () => {
      const service = createStageAgentService(createConfigService());
      const mockAgent = {};
      const mockRunner = {};
      (service as any).requireOpenAiApiKey = jest.fn().mockReturnValue('sk-test');
      (service as any).resolveOpenAiChatAgent = jest.fn().mockResolvedValue({
        agent: mockAgent, runner: mockRunner, context: {},
      });
      (service as any).processOpenAiStageResult = jest.fn().mockResolvedValue({ content: 'ok', costUsd: 0.05 });

      const result = await (service as any).openAiChatTurn({
        stage: 'review', systemPrompt: 'sys', userMessage: 'msg',
      });
      expect(result.costUsd).toBe(0.05);
    });
  });

  describe('Codex CLI cost plumbing', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('accumulates costUsd from Codex CLI token usage', async () => {
      const service = createStageAgentService(createCodexConfigService());
      spawnCodex.mockImplementationOnce(async function* () {
        yield { type: 'thread.started', thread_id: 'thread-abc' };
        yield { type: 'item.completed', item: { type: 'agent_message', text: 'step result' } };
        yield { type: 'turn.completed', usage: { input_tokens: 1_000_000, output_tokens: 1_000_000 } };
      });

      const result = await (service as any).runCodexRetryLoop({
        stage: 'implement', model: 'gpt-4o', repoDir: '/tmp/repo', initialPrompt: 'do stuff',
      });
      expect(result.costUsd).toBeCloseTo(12.5, 4);
    });
  });

  describe('cliChatTurn cost plumbing', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('exposes costUsd from the CLI retry loop on the chatTurn result', async () => {
      const svc = createStageAgentService(createClaudeCliReviewConfigService());
      (svc as unknown as { runCliChatRetryLoop: jest.Mock }).runCliChatRetryLoop = jest
        .fn()
        .mockResolvedValue({ content: 'ok', sessionId: 'sess-1', costUsd: 0.0421 });

      const result = await svc.chatTurn({ stage: 'review', systemPrompt: 'sys', userMessage: 'msg' });

      expect(result.costUsd).toBe(0.0421);
    });

    it('sums costUsd across multiple retry passes', async () => {
      const svc = createStageAgentService(createClaudeCliReviewConfigService());
      let call = 0;
      (svc as unknown as { runCliChatPass: jest.Mock }).runCliChatPass = jest.fn().mockImplementation(() => {
        call++;
        if (call === 1) {
          return Promise.resolve({
            result: '', source: undefined, hadContent: false, diagnostics: [],
            sessionId: 'sess-1', stopReason: undefined, costUsd: 0.01,
          });
        }
        return Promise.resolve({
          result: 'done', source: 'result' as const, hadContent: true, diagnostics: [],
          sessionId: 'sess-1', stopReason: undefined, costUsd: 0.02,
        });
      });

      const result = await svc.chatTurn({ stage: 'review', systemPrompt: 'sys', userMessage: 'msg' });

      expect(result.costUsd).toBeCloseTo(0.03, 5);
    });
  });

  describe('same-backend model fallback', () => {
    const mockModelUnavailableError = new AiProviderError('model gpt-4-turbo not found', undefined, true, 'api');

    const createFallbackConfigService = (): ConfigService =>
      ({
        get: jest.fn((key: string, defaultValue?: unknown) => {
          const values: Record<string, unknown> = {
            'stages.generate.backend': 'cli',
            'stages.generate.provider': 'openai',
            'stages.generate.model': 'gpt-4-turbo',
            'ai.provider': 'openai',
            'ai.model': 'gpt-5.4-mini',
            'ai.providers': [{ provider: 'openai', model: 'gpt-5.4-mini' }],
          };
          return key in values ? values[key] : defaultValue;
        }),
      }) as unknown as ConfigService;

    const createNoAlternativeConfigService = (): ConfigService =>
      ({
        get: jest.fn((key: string, defaultValue?: unknown) => {
          const values: Record<string, unknown> = {
            'stages.generate.backend': 'cli',
            'stages.generate.provider': 'openai',
            'stages.generate.model': 'gpt-4-mini',
            'ai.provider': 'openai',
            'ai.model': 'gpt-4-mini',
            'ai.providers': [{ provider: 'openai', model: 'gpt-4-mini' }],
          };
          return key in values ? values[key] : defaultValue;
        }),
      }) as unknown as ConfigService;

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('retries generateFromPrompt with the fallback model when the configured model is unavailable', async () => {
      const svc = createStageAgentService(createFallbackConfigService());
      const runOnceSpy = jest.spyOn(svc as any, 'runStagePromptOnce')
        .mockRejectedValueOnce(mockModelUnavailableError)
        .mockResolvedValueOnce({ content: 'generated content' });

      const result = await svc.generateFromPrompt('Summarise this');

      expect(runOnceSpy).toHaveBeenCalledTimes(2);
      expect(runOnceSpy).toHaveBeenNthCalledWith(2, expect.objectContaining({ modelOverride: 'gpt-5.4-mini' }));
      expect(result.content).toBe('generated content');
    });

    it('logs a start line naming the fallback model when generateFromPrompt retries', async () => {
      const logFileWriter = require('../../common/logger/log-file-writer');
      jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
      const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
      const svc = createStageAgentService(createFallbackConfigService());
      const dispatchSpy = jest.spyOn(svc as any, 'dispatchToBackend')
        .mockRejectedValueOnce(mockModelUnavailableError)
        .mockResolvedValueOnce({ content: 'ok' });

      await svc.generateFromPrompt('Summarise this');

      expect(dispatchSpy).toHaveBeenCalledTimes(2);
      const printed = consoleSpy.mock.calls.map(call => String(call[0]));
      expect(printed.some(
        line => line.includes('llm.adapter call=1 resolved-provider=openai resolved-model=gpt-4-turbo')
      )).toBe(true);
      expect(printed.some(
        line => line.includes('llm.adapter call=2 resolved-provider=openai resolved-model=gpt-5.4-mini')
      )).toBe(true);
    });

    it('re-throws when no same-backend alternative model is available', async () => {
      const svc = createStageAgentService(createNoAlternativeConfigService());
      const runOnceSpy = jest.spyOn(svc as any, 'runStagePromptOnce')
        .mockRejectedValue(new AiProviderError('model gpt-4-mini not found', undefined, true, 'api'));

      await expect(svc.generateFromPrompt('Summarise this')).rejects.toThrow('not found');
      expect(runOnceSpy).toHaveBeenCalledTimes(1);
    });

    it('surfaces the second-attempt error when the fallback model also fails', async () => {
      const svc = createStageAgentService(createFallbackConfigService());
      const fallbackError = new Error('fallback model also unavailable');
      jest.spyOn(svc as any, 'runStagePromptOnce')
        .mockRejectedValueOnce(mockModelUnavailableError)
        .mockRejectedValueOnce(fallbackError);

      await expect(svc.generateFromPrompt('Summarise this')).rejects.toThrow('fallback model also unavailable');
    });

    it('does not retry for an auth-category error', async () => {
      const svc = createStageAgentService(createFallbackConfigService());
      const runOnceSpy = jest.spyOn(svc as any, 'runStagePromptOnce')
        .mockRejectedValue(new AiProviderError('unauthorized', undefined, false, 'auth'));

      await expect(svc.generateFromPrompt('Summarise this')).rejects.toThrow('unauthorized');
      expect(runOnceSpy).toHaveBeenCalledTimes(1);
    });

    it('writes a WARN log entry with stage-agent.model.fallback and fallback-model on retry', async () => {
      const logFileWriter = require('../../common/logger/log-file-writer');
      const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
      const svc = createStageAgentService(createFallbackConfigService());
      jest.spyOn(svc as any, 'runStagePromptOnce')
        .mockRejectedValueOnce(mockModelUnavailableError)
        .mockResolvedValueOnce({ content: 'ok' });

      await svc.generateFromPrompt('Summarise this');

      expect(appendSpy).toHaveBeenCalledWith(
        'WARN',
        expect.stringContaining('stage-agent.model.fallback'),
        'stage-agent',
      );
      expect(appendSpy).toHaveBeenCalledWith(
        'WARN',
        expect.stringContaining('fallback-model=gpt-5.4-mini'),
        'stage-agent',
      );
    });

    it('retries chatTurn with the fallback model when chatTurnOnce gets a model-unavailable error', async () => {
      const svc = createStageAgentService(createFallbackConfigService());
      const chatOnceSpy = jest.spyOn(svc as any, 'chatTurnOnce')
        .mockRejectedValueOnce(mockModelUnavailableError)
        .mockResolvedValueOnce({ content: 'chat response', session: {}, costUsd: 0.01 });

      const result = await svc.chatTurn({ stage: 'generate', systemPrompt: 'sys', userMessage: 'hi' });

      expect(chatOnceSpy).toHaveBeenCalledTimes(2);
      expect(chatOnceSpy).toHaveBeenNthCalledWith(2, expect.objectContaining({ modelOverride: 'gpt-5.4-mini', session: undefined }));
      expect(result.content).toBe('chat response');
    });

    it('names the dropped resume session id in console and log output on stage model fallback', async () => {
      const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
      const svc = createStageAgentService(createFallbackConfigService());
      jest.spyOn(svc as any, 'runStagePromptOnce')
        .mockRejectedValueOnce(mockModelUnavailableError)
        .mockResolvedValueOnce({ content: 'ok' });

      await (svc as any).runStagePrompt({
        stage: 'generate', prompt: 'p', systemPrompt: 'sys', resumeProviderSessionId: 'old-sid',
      });

      expect(appendSpy).toHaveBeenCalledWith(
        'WARN', expect.stringContaining('stage-agent.model.fallback'), 'stage-agent'
      );
      expect(appendSpy).toHaveBeenCalledWith('WARN', expect.stringContaining(' dropped-session=old-sid'), 'stage-agent');
      expect(logSpy.mock.calls.some(call => String(call[0]).includes(' dropped-session=old-sid'))).toBe(true);
    });

    it('omits the dropped-session suffix when no resume session id is present', async () => {
      const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
      jest.spyOn(console, 'log').mockImplementation(() => {});
      const svc = createStageAgentService(createFallbackConfigService());
      jest.spyOn(svc as any, 'runStagePromptOnce')
        .mockRejectedValueOnce(mockModelUnavailableError)
        .mockResolvedValueOnce({ content: 'ok' });

      await svc.generateFromPrompt('Summarise this');

      expect(appendSpy).not.toHaveBeenCalledWith('WARN', expect.stringContaining('dropped-session'), 'stage-agent');
    });

    it('names the dropped chat session id on chat model fallback', async () => {
      const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
      const svc = createStageAgentService(createFallbackConfigService());
      jest.spyOn(svc as any, 'chatTurnOnce')
        .mockRejectedValueOnce(mockModelUnavailableError)
        .mockResolvedValueOnce({ content: 'chat response', session: {}, costUsd: 0.01 });

      await svc.chatTurn({
        stage: 'generate', systemPrompt: 'sys', userMessage: 'hi', session: { sessionId: 'chat-sid' } as any,
      });

      expect(appendSpy).toHaveBeenCalledWith('WARN', expect.stringContaining(' dropped-session=chat-sid'), 'stage-agent');
      expect(logSpy.mock.calls.some(call => String(call[0]).includes(' dropped-session=chat-sid'))).toBe(true);
    });

    it('does not use the stage fallback model for a provider override', async () => {
      const svc = createStageAgentService(createFallbackConfigService());
      const chatOnceSpy = jest.spyOn(svc as any, 'chatTurnOnce').mockRejectedValue(mockModelUnavailableError);
      await expect(svc.chatTurn({
        stage: 'generate', systemPrompt: 'sys', userMessage: 'hi', providerOverride: 'anthropic', modelOverride: 'claude-sonnet-4-6',
      })).rejects.toThrow(mockModelUnavailableError);
      expect(chatOnceSpy).toHaveBeenCalledTimes(1);
    });

    it('chatTurn does not retry an auth-category error', async () => {
      const svc = createStageAgentService(createFallbackConfigService());
      jest.spyOn(svc as any, 'chatTurnOnce')
        .mockRejectedValue(new AiProviderError('unauthorized', undefined, false, 'auth'));

      await expect(svc.chatTurn({ stage: 'generate', systemPrompt: 'sys', userMessage: 'hi' })).rejects.toThrow('unauthorized');
    });

    describe('backend-runner-level fallback', () => {
      const validGenerateJson = '{"title":"t","type":"task","priority":"medium","description":"d"}';

      const createCodexCliGenerateFallbackConfig = (): ConfigService =>
        ({
          get: jest.fn((key: string, defaultValue?: unknown) => {
            const values: Record<string, unknown> = {
              'stages.generate.backend': 'cli',
              'stages.generate.provider': 'openai',
              'stages.generate.model': 'codex-v1',
              'ai.provider': 'openai',
              'ai.model': 'gpt-4o',
              'ai.providers': [{ provider: 'openai', model: 'gpt-4o' }],
            };
            return key in values ? values[key] : defaultValue;
          }),
        }) as unknown as ConfigService;

      const createCodexCliImplementFallbackConfig = (): ConfigService =>
        ({
          get: jest.fn((key: string, defaultValue?: unknown) => {
            const values: Record<string, unknown> = {
              'stages.implement.backend': 'cli',
              'stages.implement.provider': 'openai',
              'stages.implement.model': 'codex-v1',
              'ai.provider': 'openai',
              'ai.model': 'gpt-4o',
              'ai.providers': [{ provider: 'openai', model: 'gpt-4o' }],
            };
            return key in values ? values[key] : defaultValue;
          }),
        }) as unknown as ConfigService;

      const createClaudeCliGenerateFallbackConfig = (): ConfigService =>
        ({
          get: jest.fn((key: string, defaultValue?: unknown) => {
            const values: Record<string, unknown> = {
              'stages.generate.backend': 'cli',
              'stages.generate.provider': 'anthropic',
              'stages.generate.model': 'claude-haiku-4-5',
              'ai.provider': 'anthropic',
              'ai.model': 'claude-sonnet-4-6',
              'ai.providers': [{ provider: 'anthropic', model: 'claude-sonnet-4-6' }],
            };
            return key in values ? values[key] : defaultValue;
          }),
        }) as unknown as ConfigService;

      const createClaudeCliReviewFallbackConfig = (): ConfigService =>
        ({
          get: jest.fn((key: string, defaultValue?: unknown) => {
            const values: Record<string, unknown> = {
              'stages.review.backend': 'cli',
              'stages.review.provider': 'anthropic',
              'stages.review.model': 'claude-haiku-4-5',
              'ai.provider': 'anthropic',
              'ai.model': 'claude-sonnet-4-6',
              'ai.providers': [{ provider: 'anthropic', model: 'claude-sonnet-4-6' }],
            };
            return key in values ? values[key] : defaultValue;
          }),
        }) as unknown as ConfigService;

      beforeEach(() => {
        spawnCodex.mockReset();
        spawnCli.mockReset();
        buildCodexCliArgs.mockReset();
        buildCodexCliArgs.mockReturnValue([]);
        buildCliArgs.mockReset();
        buildCliArgs.mockReturnValue([]);
        mockLoadAnthropicAgentSdk.mockReset();
        const logFileWriter = require('../../common/logger/log-file-writer');
        jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
      });

      const makeThrowingIterable = (error: Error) => ({
        [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(error) }),
      });

      it('retries Codex CLI generateFromPrompt with fallback model when spawnCodex throws model-unavailable', async () => {
        const svc = createStageAgentService(createCodexCliGenerateFallbackConfig());
        spawnCodex.mockReturnValueOnce(makeThrowingIterable(new AiProviderError('model codex-v1 not found', undefined, true, 'api')));
        spawnCodex.mockReturnValueOnce((async function* () {
          yield { type: 'item.completed', item: { type: 'agent_message', text: validGenerateJson } };
        })());

        const result = await svc.generateFromPrompt('generate a ticket');

        expect(spawnCodex).toHaveBeenCalledTimes(2);
        expect(buildCodexCliArgs).toHaveBeenNthCalledWith(2, expect.objectContaining({ model: 'gpt-4o' }));
        expect(result.content).toBe(validGenerateJson);
      });

      it('retries Claude CLI generateFromPrompt with fallback model when spawnCli throws model-unavailable', async () => {
        const svc = createStageAgentService(createClaudeCliGenerateFallbackConfig());
        spawnCli.mockReturnValueOnce(makeThrowingIterable(new AiProviderError('model claude-haiku-4-5 not found', undefined, true, 'api')));
        spawnCli.mockReturnValueOnce((async function* () {
          yield { type: 'result', structured_output: { title: 't', type: 'task', priority: 'medium', description: 'd' }, is_error: false };
        })());

        const result = await svc.generateFromPrompt('generate a ticket');

        expect(spawnCli).toHaveBeenCalledTimes(2);
        expect(buildCliArgs).toHaveBeenNthCalledWith(2, expect.objectContaining({ model: 'claude-sonnet-4-6' }));
        expect(result.content).toBe(validGenerateJson);
      });

      it('retries Codex CLI chatTurn with fallback model when spawnCodex throws model-unavailable', async () => {
        const svc = createStageAgentService(createCodexCliImplementFallbackConfig());
        spawnCodex.mockReturnValueOnce(makeThrowingIterable(new AiProviderError('model codex-v1 not found', undefined, true, 'api')));
        spawnCodex.mockReturnValueOnce((async function* () {
          yield { type: 'item.completed', item: { type: 'agent_message', text: 'chat response' } };
        })());

        const result = await svc.chatTurn({ stage: 'implement', systemPrompt: 'sys', userMessage: 'hi' });

        expect(spawnCodex).toHaveBeenCalledTimes(2);
        expect(buildCodexCliArgs).toHaveBeenNthCalledWith(2, expect.objectContaining({ model: 'gpt-4o' }));
        expect(result.content).toBe('chat response');
      });

      it('retries Anthropic CLI chatTurn with fallback model when spawnCli throws model-unavailable', async () => {
        const svc = createStageAgentService(createClaudeCliReviewFallbackConfig());
        spawnCli.mockReturnValueOnce(makeThrowingIterable(new AiProviderError('model claude-haiku-4-5 not found', undefined, true, 'api')));
        spawnCli.mockReturnValueOnce((async function* () {
          yield { type: 'result', result: 'chat response', is_error: false };
        })());

        const result = await svc.chatTurn({ stage: 'review', systemPrompt: 'sys', userMessage: 'hi' });

        expect(spawnCli).toHaveBeenCalledTimes(2);
        expect(buildCliArgs).toHaveBeenNthCalledWith(2, expect.objectContaining({ model: 'claude-sonnet-4-6' }));
        expect(result.content).toBe('chat response');
      });

      const createAnthropicAgentSdkGenerateFallbackConfig = (): ConfigService =>
        ({
          get: jest.fn((key: string, defaultValue?: unknown) => {
            const values: Record<string, unknown> = {
              'stages.generate.backend': 'agent',
              'stages.generate.provider': 'anthropic',
              'stages.generate.model': 'claude-haiku-4-5',
              'ai.provider': 'anthropic',
              'ai.model': 'claude-sonnet-4-6',
              'ai.anthropicApiKey': 'test-key',
              'ai.providers': [{ provider: 'anthropic', model: 'claude-sonnet-4-6' }],
            };
            return key in values ? values[key] : defaultValue;
          }),
        }) as unknown as ConfigService;

      const createOpenAiAgentSdkGenerateFallbackConfig = (): ConfigService =>
        ({
          get: jest.fn((key: string, defaultValue?: unknown) => {
            const values: Record<string, unknown> = {
              'stages.generate.backend': 'agent',
              'stages.generate.provider': 'openai',
              'stages.generate.model': 'gpt-invalid',
              'ai.provider': 'openai',
              'ai.model': 'gpt-4o',
              'ai.openaiApiKey': 'test-key',
              'ai.providers': [{ provider: 'openai', model: 'gpt-4o' }],
            };
            return key in values ? values[key] : defaultValue;
          }),
        }) as unknown as ConfigService;

      it('retries Anthropic Agent SDK generateFromPrompt with fallback model when query throws model-unavailable', async () => {
        const svc = createStageAgentService(createAnthropicAgentSdkGenerateFallbackConfig());
        const mockQuery = jest.fn();
        mockLoadAnthropicAgentSdk.mockResolvedValue({ query: mockQuery });

        const throwingSession = {
          [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(new AiProviderError('model claude-haiku-4-5 not found', undefined, true, 'api')) }),
          close: jest.fn(),
        };
        const successSession = Object.assign(
          (async function* () { yield { type: 'result', subtype: 'success', result: validGenerateJson }; })(),
          { close: jest.fn() }
        );

        mockQuery.mockReturnValueOnce(throwingSession).mockReturnValueOnce(successSession);

        const result = await svc.generateFromPrompt('generate a ticket');

        expect(mockQuery).toHaveBeenCalledTimes(2);
        expect(mockQuery).toHaveBeenNthCalledWith(2, expect.objectContaining({
          options: expect.objectContaining({ model: 'claude-sonnet-4-6' }),
        }));
        expect(result.content).toBe(validGenerateJson);
      });

      it('retries OpenAI Agent SDK generateFromPrompt with fallback model when runner.run throws model-unavailable', async () => {
        const svc = createStageAgentService(createOpenAiAgentSdkGenerateFallbackConfig());
        const mockRunner = { run: jest.fn() };
        const buildOpenAiSpy = jest.spyOn(svc as any, 'buildOpenAiStageAgent').mockResolvedValue({
          agent: {}, runner: mockRunner, context: { repoDir: process.cwd() },
        });

        const mockStreamedRun = {
          [Symbol.asyncIterator]: () => ({ next: async () => ({ value: undefined, done: true as const }) }),
          error: undefined,
          finalOutput: validGenerateJson,
        };

        mockRunner.run
          .mockRejectedValueOnce(new AiProviderError('model gpt-invalid not found', undefined, true, 'api'))
          .mockResolvedValueOnce(mockStreamedRun);

        const result = await svc.generateFromPrompt('generate a ticket');

        expect(buildOpenAiSpy).toHaveBeenCalledTimes(2);
        expect(buildOpenAiSpy).toHaveBeenNthCalledWith(2, expect.objectContaining({ model: 'gpt-4o' }));
        expect(result.content).toBe(validGenerateJson);
      });

      it('does not trigger model-unavailable fallback when spawnCodex throws a stale-session error', async () => {
        const svc = createStageAgentService(createCodexCliGenerateFallbackConfig());
        spawnCodex.mockReturnValueOnce(makeThrowingIterable(new Error('session_id not found')));

        await expect(svc.generateFromPrompt('generate a ticket')).rejects.toThrow('session_id not found');
        expect(spawnCodex).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('plan JSON schema example package manager interpolation', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('uses npm separator (--) in JSON schema example when conventions.packageManager is npm', async () => {
      const service = createStageAgentService(createConfigService());
      const mockRunStagePrompt = jest.fn().mockResolvedValue({
        content: JSON.stringify({
          action: 'fix',
          summary: 'Fix it',
          steps: ['step 1'],
          estimatedComplexity: 'low',
          affectedFiles: [],
          risks: [],
        }),
      });
      (service as unknown as { runStagePrompt: jest.Mock }).runStagePrompt = mockRunStagePrompt;

      await service.generatePlan({
        action: 'fix',
        issueContent: 'Fix a backend timeout',
        conventions: {
          language: 'typescript', namingPattern: 'kebab-case', frameworks: [], importStyle: 'esm',
          folderStructure: [], keyDependencies: [], errorHandlingPaths: [], gitHooks: [],
          packageManager: 'npm',
        } as any,
      });

      expect(mockRunStagePrompt).toHaveBeenCalledWith(
        expect.objectContaining({
          prompt: expect.stringContaining('"run":"npm run test:manual -- test-auth-guard"'),
        }),
      );
    });

    it('omits -- in JSON schema example when conventions.packageManager is yarn', async () => {
      const service = createStageAgentService(createConfigService());
      const mockRunStagePrompt = jest.fn().mockResolvedValue({
        content: JSON.stringify({
          action: 'fix',
          summary: 'Fix it',
          steps: ['step 1'],
          estimatedComplexity: 'low',
          affectedFiles: [],
          risks: [],
        }),
      });
      (service as unknown as { runStagePrompt: jest.Mock }).runStagePrompt = mockRunStagePrompt;

      await service.generatePlan({
        action: 'fix',
        issueContent: 'Fix a backend timeout',
        conventions: {
          language: 'typescript', namingPattern: 'kebab-case', frameworks: [], importStyle: 'esm',
          folderStructure: [], keyDependencies: [], errorHandlingPaths: [], gitHooks: [],
          packageManager: 'yarn',
        } as any,
      });

      expect(mockRunStagePrompt).toHaveBeenCalledWith(
        expect.objectContaining({
          prompt: expect.stringContaining('"run":"yarn test:manual test-auth-guard"'),
        }),
      );
    });
  });
});

describe('isSubAgentEligible', () => {
  it.each([
    ['plan', true], ['review', true], ['generate', false], ['implement', false],
  ] as const)('defaults %s to model delegation (%s)', (stage, expected) => {
    expect(isSubAgentEligible(stage)).toBe(expected);
    expect(isSubAgentEligible(stage, 'model')).toBe(expected);
    expect(isSubAgentEligible(stage, undefined)).toBe(expected);
  });

  it.each(['plan', 'review', 'generate', 'implement'] as const)('returns false for %s under code delegation', stage => {
    expect(isSubAgentEligible(stage, 'code')).toBe(false);
  });
});

describe('plan model output JSON schema', () => {
  const jsonSchema: { properties: Record<string, unknown> } = JSON.parse(
    buildSanitisedJsonSchema(z.toJSONSchema(planModelOutputSchema)) ?? '{}'
  );

  it('does not ask the model for estimatedComplexity', () => {
    expect(jsonSchema.properties.estimatedComplexity).toBeUndefined();
  });

  it('describes risks as description and severity objects', () => {
    const riskItems = JSON.stringify(jsonSchema.properties.risks);

    expect(riskItems).toContain('"description"');
    expect(riskItems).toContain('"severity"');
  });
});

describe('buildRipgrepCommand', () => {
  it('searches case-insensitively including hidden files but not .git', () => {
    const command = buildRipgrepCommand('Needle', 'src');
    expect(command).toContain(' -i ');
    expect(command).toContain('--hidden');
    expect(command).toContain("-g '!.git'");
    expect(command).not.toMatch(/\s-u\b/);
  });
});

describe('StageAgentService agent backend limits', () => {
  describe('stage prompt bounds on agent backends', () => {
    const wallClockMs = 1000;
    const inactivityMs = 5000;

    const createBoundedConfigService = (stageLimits: Record<string, number> = {}): ConfigService => {
      const values: Record<string, unknown> = {
        'ai.anthropicApiKey': 'test-key',
        'ai.openaiApiKey': 'test-key',
        'stages.implement.wallClockMs': wallClockMs,
        'stages.implement.inactivityMs': inactivityMs,
        ...stageLimits,
      };
      const get = jest.fn((key: string, defaultValue?: unknown) => values[key] ?? defaultValue);
      return { get } as unknown as ConfigService;
    };

    const waitForCall = async (mock: jest.Mock): Promise<void> => {
      for (let attempt = 0; attempt < 200 && mock.mock.calls.length === 0; attempt += 1) {
        await new Promise<void>(resolve => setImmediate(resolve));
      }
    };

    const runStagePrompt = (service: StageAgentService, provider: 'anthropic' | 'openai') =>
      (service as unknown as {
        runStagePrompt: (params: Record<string, unknown>) => Promise<{ content: string }>;
      }).runStagePrompt(stagePrompt(provider));

    const stagePrompt = (provider: 'anthropic' | 'openai') => ({
      stage: 'implement' as const, prompt: 'p', systemPrompt: 'sys',
      backendOverride: 'agent' as const, providerOverride: provider,
    });

    beforeEach(() => {
      mockLoadAnthropicAgentSdk.mockReset();
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    });

    afterEach(() => {
      jest.useRealTimers();
      jest.restoreAllMocks();
    });

    describe('anthropic', () => {
      const createHangingQuery = () =>
        jest.fn().mockImplementation(({ options }: { options: { abortController?: AbortController } }) =>
          Object.assign(
            (async function* () {
              yield* [];
              await new Promise<void>(resolve => {
                options.abortController?.signal.addEventListener('abort', () => resolve());
              });
            })(),
            { close: jest.fn() }
          ));

      it('stops a stage prompt that outlives the configured wall-clock limit', async () => {
        const mockQuery = createHangingQuery();
        mockLoadAnthropicAgentSdk.mockResolvedValue({ query: mockQuery });

        const outcome = runStagePrompt(createStageAgentService(createBoundedConfigService()), 'anthropic');
        const assertion = expect(outcome).rejects.toMatchObject({
          category: 'stall', details: expect.objectContaining({ subtype: 'timeout' }),
        });
        await waitForCall(mockQuery);
        await jest.advanceTimersByTimeAsync(wallClockMs);

        await assertion;
        expect(mockQuery.mock.calls[0][0].options.abortController.signal.aborted).toBe(true);
      });

      it('leaves a stage prompt unbounded when both limits are set to 0', async () => {
        const mockQuery = createHangingQuery();
        mockLoadAnthropicAgentSdk.mockResolvedValue({ query: mockQuery });
        const settled = jest.fn();
        const zeroed = createBoundedConfigService({ 'stages.implement.wallClockMs': 0, 'stages.implement.inactivityMs': 0 });

        runStagePrompt(createStageAgentService(zeroed), 'anthropic').then(settled, settled);
        await waitForCall(mockQuery);
        await jest.advanceTimersByTimeAsync(wallClockMs * 1000);

        expect(settled).not.toHaveBeenCalled();
      });
    });

    describe('openai', () => {
      const runStageWith = (service: StageAgentService, mockRunner: { run: jest.Mock }) => {
        jest.spyOn(service as any, 'buildOpenAiStageAgent').mockResolvedValue({ agent: {}, runner: mockRunner, context: {} });
        return runStagePrompt(service, 'openai');
      };

      const createHangingRunner = () => ({
        run: jest.fn().mockImplementation((_agent: unknown, _input: unknown, options: { signal?: AbortSignal }) => {
          async function* stream() {
            yield* [];
            await new Promise<void>(resolve => options.signal?.addEventListener('abort', () => resolve()));
          }
          return Promise.resolve(Object.assign(stream(), { finalOutput: '', error: undefined }));
        }),
      });

      it('stops a stage prompt that outlives the configured wall-clock limit', async () => {
        const mockRunner = createHangingRunner();

        const outcome = runStageWith(createStageAgentService(createBoundedConfigService()), mockRunner);
        const assertion = expect(outcome).rejects.toMatchObject({
          category: 'stall', details: expect.objectContaining({ subtype: 'timeout' }),
        });
        await waitForCall(mockRunner.run);
        await jest.advanceTimersByTimeAsync(wallClockMs);

        await assertion;
        expect(mockRunner.run.mock.calls[0][2].signal.aborted).toBe(true);
      });

      it('passes no turn ceiling because the stage limits bound the run', async () => {
        const mockRunner = {
          run: jest.fn().mockResolvedValue(Object.assign((async function* () { yield { type: 'message' }; })(), {
            finalOutput: 'ok', error: undefined,
          })),
        };

        await runStageWith(createStageAgentService(createBoundedConfigService()), mockRunner);

        expect(mockRunner.run.mock.calls[0][2].maxTurns).toBeNull();
      });
    });
  });
});
