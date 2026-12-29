import { Test } from '@nestjs/testing';
import { CliPresenter } from '../../../common/presentation/cli-presenter.service';
import { ConfigService } from '@nestjs/config';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ClaudeCliAdapter } from './claude-cli.adapter';
import * as cliRunner from './claude-cli-runner';
import * as skillContent from '../../../skills/skill-content';
import { STALL_THRESHOLD, runProgrammaticVerification } from './verification-report';
import { runStyleCheck } from '../../../common/style-check/style-check-runner';
import { GitError } from '../../../common/errors/app.error';
import { createStallTracker, DEFAULT_STALL_WINDOW } from '../../../common/stall/stall-tracker';
import { createVerificationSkipCache } from './verification-skip/verification-skip';
import type { VerificationOutcome } from '../../../common/types/agent.schema';
import { appendToLogFile } from '../../../common/logger/log-file-writer';

jest.mock('@anthropic-ai/claude-agent-sdk', () => ({ __esModule: true }));
jest.mock('./claude-cli-runner');
jest.mock('../../../common/logger/log-file-writer');
jest.mock('./verification-report', () => ({
  ...jest.requireActual<typeof import('./verification-report')>('./verification-report'),
  runProgrammaticVerification: jest.fn(),
}));

jest.mock('../../../common/style-check/style-check-runner');
const mockRunStyleCheck = runStyleCheck as jest.MockedFunction<typeof runStyleCheck>;
const defaultStyleOutcome = {
  id: 'wf-style', command: 'wf style check', policy: 'enforced' as const, status: 'skipped' as const,
};

const mockAssert = cliRunner.assertClaudeCliAvailable as jest.MockedFunction<typeof cliRunner.assertClaudeCliAvailable>;
const mockBuildCliArgs = cliRunner.buildCliArgs as jest.MockedFunction<typeof cliRunner.buildCliArgs>;
const mockBuildClaudeStdinPrompt
  = cliRunner.buildClaudeStdinPrompt as jest.MockedFunction<typeof cliRunner.buildClaudeStdinPrompt>;
const mockRunProgrammaticVerification = runProgrammaticVerification as jest.MockedFunction<
  typeof runProgrammaticVerification
>;
const mockSpawnCli = cliRunner.spawnCli as jest.MockedFunction<typeof cliRunner.spawnCli>;

const createMockConfigService = (overrides: Record<string, unknown> = {}) => ({
  get: jest.fn((key: string, fallback?: unknown) => {
    if (key in overrides) return overrides[key];
    if (key === 'ai.model') return 'claude-sonnet-4-6';
    return fallback;
  }),
});

const createAdapter = async (overrides: Record<string, unknown> = {}): Promise<ClaudeCliAdapter> => {
  const module = await Test.createTestingModule({
    providers: [ClaudeCliAdapter, { provide: ConfigService, useValue: createMockConfigService(overrides) }],
  }).compile();
  return module.get(ClaudeCliAdapter);
};

describe('ClaudeCliAdapter', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockRunStyleCheck.mockResolvedValue(defaultStyleOutcome);
    mockRunProgrammaticVerification.mockImplementation(
      jest.requireActual<typeof import('./verification-report')>('./verification-report').runProgrammaticVerification,
    );
    mockAssert.mockImplementation(() => undefined);
    mockBuildCliArgs.mockReturnValue(['-p', '--output-format', 'stream-json']);
    mockBuildClaudeStdinPrompt.mockImplementation(
      jest.requireActual<typeof import('./claude-cli-runner')>('./claude-cli-runner').buildClaudeStdinPrompt,
    );
  });

  it('asserts CLI availability before generating', async () => {
    mockSpawnCli.mockReturnValue(
      (async function* () {
        yield {
          type: 'result',
          result: 'done',
          session_id: 's1',
          num_turns: 1,
          total_cost_usd: 0.01,
        };
      })()
    );

    const adapter = await createAdapter();
    await adapter.generateAndVerify({
      ticket: { ticketKey: 'TEST-1', content: 'test', path: '/tmp/t.md' },
      planArtifact: {
        plan: {
          action: 'feature',
          summary: 'test',
          steps: [{ description: 'step 1' }],
          estimatedComplexity: 'low',
          affectedFiles: [],
          affectedRepositories: [],
          risks: [],
        },
        action: 'feature',
        path: '/tmp/p.json',
      },
      options: { trackerName: 'jira', repoDir: '/repo' },
      verificationScripts: [],
      repoFiles: [],
      repoName: 'repo',
      trackedFilePaths: [],
      conventionsSection: 'Repository conventions (repo):\n- Formatter: prettier (semi: false)',
    });

    expect(mockAssert).toHaveBeenCalled();
    expect(mockBuildCliArgs.mock.calls[0][0].appendSystemPrompt).toContain('Repository conventions (repo):');
  });

  it('logs completion with the Agent completed wording shared by the agent adapters', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    mockSpawnCli.mockReturnValue(
      (async function* () {
        yield { type: 'result', result: 'done', session_id: 's1', num_turns: 1, total_cost_usd: 0.01 };
      })()
    );

    const adapter = await createAdapter();
    await adapter.generateAndVerify({
      ticket: { ticketKey: 'TEST-1', content: 'test', path: '/tmp/t.md' },
      planArtifact: {
        plan: {
          action: 'feature',
          summary: 'test',
          steps: [{ description: 'step 1' }],
          estimatedComplexity: 'low',
          affectedFiles: [],
          affectedRepositories: [],
          risks: [],
        },
        action: 'feature',
        path: '/tmp/p.json',
      },
      options: { trackerName: 'jira', repoDir: '/repo' },
      verificationScripts: [],
      repoFiles: [],
      repoName: 'repo',
      trackedFilePaths: [],
    });

    const lines = logSpy.mock.calls.map(([message]) => String(message));
    expect(lines).toContain('  [claude-cli] Agent completed in 1 turn(s).');
    logSpy.mockRestore();
  });

  it('prints completion through the presenter passed as the second constructor argument', async () => {
    mockSpawnCli.mockReturnValue(
      (async function* () {
        yield { type: 'result', result: 'done', session_id: 's1', num_turns: 1, total_cost_usd: 0.01 };
      })()
    );
    const mockPresenter = {
      agentLine: jest.fn(), accent: jest.fn(), section: jest.fn(), note: jest.fn(),
      progress: jest.fn(), printValue: jest.fn(), blank: jest.fn(), outcome: jest.fn(),
    };
    const adapter = new ClaudeCliAdapter(
      createMockConfigService() as unknown as ConfigService, mockPresenter as unknown as CliPresenter,
    );

    await adapter.generateAndVerify({
      ticket: { ticketKey: 'TEST-1', content: 'test', path: '/tmp/t.md' },
      planArtifact: {
        plan: {
          action: 'feature', summary: 'test', steps: [{ description: 'step 1' }], estimatedComplexity: 'low',
          affectedFiles: [], affectedRepositories: [], risks: [],
        },
        action: 'feature',
        path: '/tmp/p.json',
      },
      options: { trackerName: 'jira', repoDir: '/repo' },
      verificationScripts: [],
      repoFiles: [],
      repoName: 'repo',
      trackedFilePaths: [],
    });

    expect(mockPresenter.agentLine.mock.calls).toContainEqual(['claude-cli', 'Agent completed in 1 turn(s).', 'success']);
  });

  it('renders object plan risks with severity prefixes in the task brief', async () => {
    mockSpawnCli.mockReturnValue(
      (async function* () {
        yield { type: 'result', result: 'done', session_id: 's1', num_turns: 1, total_cost_usd: 0.01 };
      })()
    );

    const adapter = await createAdapter();
    await adapter.generateAndVerify({
      ticket: { ticketKey: 'TEST-1', content: 'test', path: '/tmp/t.md' },
      planArtifact: {
        plan: {
          action: 'feature',
          summary: 'test',
          steps: [{ description: 'step 1' }],
          estimatedComplexity: 'high',
          affectedFiles: [],
          affectedRepositories: [],
          risks: [{ description: 'Shared module change', severity: 'high' }],
        },
        action: 'feature',
        path: '/tmp/p.json',
      },
      options: { trackerName: 'jira', repoDir: '/repo' },
      verificationScripts: [],
      repoFiles: [],
      repoName: 'repo',
      trackedFilePaths: [],
      conventionsSection: 'conventions',
    } as never);

    expect(mockSpawnCli.mock.calls[0][2]).toContain('[high, 1] Shared module change');
  });

  describe('progress output truncation', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('truncates long file paths in Read tool progress output', async () => {
      const longPath = 'src/' + 'p'.repeat(100);
      mockSpawnCli.mockReturnValue(
        (async function* () {
          yield {
            type: 'assistant',
            message: {
              content: [
                { type: 'tool_use', name: 'Read', input: { file_path: longPath } },
              ],
            },
          };
          yield { type: 'result', subtype: 'success', result: '{}' };
        })()
      );

      const mockPresenterLocal = {
        agentLine: jest.fn(),
        accent: jest.fn(),
        section: jest.fn(),
        note: jest.fn(),
        progress: jest.fn(),
        printValue: jest.fn(),
        blank: jest.fn(),
        outcome: jest.fn(),
      };
      const adapter = new ClaudeCliAdapter(
        createMockConfigService() as unknown as ConfigService,
        mockPresenterLocal as unknown as CliPresenter,
      );
      await adapter.generateAndVerify({
        ticket: { ticketKey: 'TEST-1', content: 'test', path: '/tmp/t.md' },
        planArtifact: {
          plan: { action: 'feature', summary: 'test', steps: [{ description: 'step 1' }], estimatedComplexity: 'low', affectedFiles: [], affectedRepositories: [], risks: [] },
          action: 'feature',
          path: '/tmp/p.json',
        },
        options: { trackerName: 'jira', repoDir: '/repo' },
        verificationScripts: [],
        repoFiles: [],
        repoName: 'repo',
        trackedFilePaths: [],
      });

      const expectedMessage = `Read: ${longPath.slice(0, 77)}...`;
      expect(mockPresenterLocal.agentLine.mock.calls).toContainEqual(['claude-cli', expectedMessage, 'accent']);
    });
  });

  describe('errored result reporting', () => {
    const runWith = async (
      resultMessage: Record<string, unknown>,
      configOverrides: Record<string, unknown> = {}
    ) => {
      mockSpawnCli.mockReturnValue((async function* () {
        yield resultMessage as never;
      })());
      const adapter = await createAdapter(configOverrides);
      return adapter.generateAndVerify({
        ticket: { ticketKey: 'TEST-1', content: 'test', path: '/tmp/t.md' },
        planArtifact: {
          plan: {
            action: 'feature', summary: 'test', steps: [{ description: 'step 1' }], estimatedComplexity: 'low',
            affectedFiles: [], affectedRepositories: [], risks: [],
          },
          action: 'feature',
          path: '/tmp/p.json',
        },
        options: { trackerName: 'jira', repoDir: '/repo' },
        verificationScripts: [],
        repoFiles: [],
        repoName: 'repo',
        trackedFilePaths: [],
        conventionsSection: 'conventions',
      } as never);
    };

    it('surfaces errors[] and terminal_reason instead of "unknown error"', async () => {
      await expect(runWith({
        type: 'result',
        is_error: true,
        subtype: 'error_during_execution',
        terminal_reason: 'aborted_tools',
        errors: ['tool execution aborted'],
        num_turns: 12,
      })).rejects.toThrow(/tool execution aborted.*terminal_reason=aborted_tools.*subtype=error_during_execution/);
    });

    it('names a max-turns failure that carries no result text', async () => {
      await expect(runWith({
        type: 'result', is_error: true, subtype: 'error_max_turns', num_turns: 40,
      })).rejects.toThrow(/subtype=error_max_turns \| turns=40/);
    });

    it('still falls back to "unknown error" when the CLI reports nothing at all', async () => {
      await expect(runWith({ type: 'result', is_error: true }))
        .rejects.toThrow('Claude CLI failed: unknown error');
    });

    it('prefers the result string when the CLI provides one', async () => {
      await expect(runWith({ type: 'result', is_error: true, result: 'explicit reason' }))
        .rejects.toThrow(/Claude CLI failed: explicit reason/);
    });
  });

  describe('implement stage timeouts', () => {
    const yieldOk = () => (async function* () {
      yield { type: 'result', result: 'done', session_id: 's1', num_turns: 1 } as never;
    })();

    const generate = async (configOverrides: Record<string, unknown>) => {
      mockSpawnCli.mockImplementation(() => yieldOk());
      const adapter = await createAdapter(configOverrides);
      await adapter.generateAndVerify({
        ticket: { ticketKey: 'TEST-1', content: 'test', path: '/tmp/t.md' },
        planArtifact: {
          plan: {
            action: 'feature', summary: 'test', steps: [{ description: 'step 1' }], estimatedComplexity: 'low',
            affectedFiles: [], affectedRepositories: [], risks: [],
          },
          action: 'feature',
          path: '/tmp/p.json',
        },
        options: { trackerName: 'jira', repoDir: '/repo' },
        verificationScripts: [],
        repoFiles: [],
        repoName: 'repo',
        trackedFilePaths: [],
        conventionsSection: 'conventions',
      } as never);
    };

    it('forwards configured implement timeouts to spawnCli', async () => {
      await generate({ 'stages.implement.wallClockMs': 1800000, 'stages.implement.inactivityMs': 600000 });
      expect(mockSpawnCli.mock.calls[0][4]).toBe(1800000);
      expect(mockSpawnCli.mock.calls[0][5]).toBe(600000);
    });

    it('falls back to runner defaults when implement timeouts are unset', async () => {
      await generate({});
      expect(mockSpawnCli.mock.calls[0][4]).toBe(cliRunner.CLI_TIMEOUT_MS);
      expect(mockSpawnCli.mock.calls[0][5]).toBe(cliRunner.CLI_INACTIVITY_TIMEOUT_MS);
    });
  });

  describe('implement permission mode', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    const allowlistedTools = ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'Skill', 'Bash(mkdir *)', 'Bash(mv *)',
      'Bash(yarn test src/a.spec.ts)'];
    const unitScript = { id: 'unit', name: 'unit', command: ' yarn test src/a.spec.ts ', policy: 'enforced' };

    const runImplement = async (verificationScripts: unknown[] = [unitScript]) => {
      const mockStream = (sid?: string) =>
        (async function* () {
          yield { type: 'result', result: 'done', session_id: sid, num_turns: 1 };
        })();
      mockSpawnCli
        .mockReturnValueOnce(mockStream('s1'))
        .mockReturnValueOnce(mockStream('s1'))
        .mockImplementation(() => mockStream(undefined));
      jest.spyOn(console, 'log').mockImplementation(() => {});
      const adapter = await createAdapter();
      await adapter.generateAndVerify({
        ticket: { ticketKey: 'TEST-1', content: 'test', path: '/tmp/t.md' },
        planArtifact: {
          plan: {
            action: 'feature', summary: 'test', steps: [{ description: 'step 1' }], estimatedComplexity: 'low',
            affectedFiles: [], affectedRepositories: [], risks: [],
          },
          action: 'feature', path: '/tmp/p.json',
        },
        options: { trackerName: 'jira', repoDir: '/repo' },
        verificationScripts,
        repoFiles: ['repo/src/app.ts'],
        repoName: 'repo',
        trackedFilePaths: ['repo/src/app.ts'],
      } as never);
    };

    it('builds implement CLI args in dontAsk mode with the verification Bash allowlist', async () => {
      await runImplement();

      expect(mockBuildCliArgs).toHaveBeenCalled();
      expect(mockBuildCliArgs.mock.calls[0][0].permissionMode).toBe('dontAsk');
      expect(mockBuildCliArgs.mock.calls[0][0].tools).toEqual(allowlistedTools);
    });

    it('builds continuation pass CLI args in dontAsk mode with the verification Bash allowlist', async () => {
      await runImplement();

      expect(mockBuildCliArgs.mock.calls.length).toBeGreaterThanOrEqual(2);
      for (const [args] of mockBuildCliArgs.mock.calls) {
        expect(args.permissionMode).toBe('dontAsk');
        expect(args.tools).toEqual(allowlistedTools);
      }
    });

    it('allows only mkdir and mv as Bash commands when no verification scripts are configured', async () => {
      await runImplement([]);

      expect(mockBuildCliArgs.mock.calls.length).toBeGreaterThanOrEqual(2);
      for (const [args] of mockBuildCliArgs.mock.calls) {
        expect(args.tools?.filter(tool => tool.startsWith('Bash'))).toEqual(['Bash(mkdir *)', 'Bash(mv *)']);
      }
    });
  });

  describe('implement stage stall threshold', () => {
    const makeState = (readOnly: number, overrides: Record<string, unknown> = {}) => ({
      outcomes: [], codeFailures: [{}], sessionId: 's1',
      failureHistory: {}, stalled: 0, readOnly, passNumber: 1, exhausted: false, interrupted: false, ...overrides,
    });

    it('does not run a fix iteration after an interrupted verification pass', async () => {
      const adapter = await createAdapter();
      expect((adapter as any).shouldRunFixIteration(makeState(0, { interrupted: true }))).toBe(false);
    });

    it('does not start a fix pass after an interrupted verification step', async () => {
      const failed: VerificationOutcome = { id: 'lint', command: 'yarn lint', policy: 'enforced', status: 'failed' };
      const interrupted: VerificationOutcome = { id: 'test', command: 'yarn test', policy: 'enforced', status: 'interrupted' };
      mockRunProgrammaticVerification.mockResolvedValueOnce([failed, interrupted]);
      const adapter = await createAdapter();
      const attemptFix = jest.spyOn(adapter as any, 'attemptVerificationFix');

      const result = await (adapter as any).runProgrammaticVerificationLoop({
        verificationScripts: [], repoDir: '/repo', verificationPassOffset: 0,
      }, 's1');

      expect(mockRunProgrammaticVerification).toHaveBeenCalledTimes(1);
      expect(mockRunProgrammaticVerification.mock.calls[0][1]).toBe('/repo');
      expect(attemptFix).not.toHaveBeenCalled();
      expect(result.outcomes).toEqual([failed, interrupted]);
    });

    it('stops the fix loop when a best_effort step is interrupted', async () => {
      const failed: VerificationOutcome = { id: 'lint', command: 'yarn lint', policy: 'enforced', status: 'failed' };
      const interrupted: VerificationOutcome = { id: 'test', command: 'yarn test', policy: 'best_effort', status: 'interrupted' };
      mockRunProgrammaticVerification.mockResolvedValueOnce([failed, interrupted]);
      const adapter = await createAdapter();
      const attemptFix = jest.spyOn(adapter as any, 'attemptVerificationFix');

      const result = await (adapter as any).runProgrammaticVerificationLoop({
        verificationScripts: [], repoDir: '/repo', verificationPassOffset: 0,
      }, 's1');

      expect(mockRunProgrammaticVerification).toHaveBeenCalledTimes(1);
      expect(mockRunProgrammaticVerification.mock.calls[0][1]).toBe('/repo');
      expect(attemptFix).not.toHaveBeenCalled();
      expect(result.outcomes).toEqual([failed, interrupted]);
    });

    it('resolves stages.implement.stallThresholdForVerificationFix from config', async () => {
      const adapter = await createAdapter({ 'stages.implement.stallThresholdForVerificationFix': 5 });
      expect((adapter as any).resolveStallThreshold()).toBe(5);
    });

    it('falls back to STALL_THRESHOLD when stallThresholdForVerificationFix is unset', async () => {
      const adapter = await createAdapter();
      expect((adapter as any).resolveStallThreshold()).toBe(STALL_THRESHOLD);
    });

    it('gates fix iterations on the configured cap instead of the hardcoded default', async () => {
      const adapter = await createAdapter({ 'stages.implement.stallThresholdForVerificationFix': 4 });
      expect((adapter as any).shouldRunFixIteration(makeState(3))).toBe(true);
      expect((adapter as any).shouldRunFixIteration(makeState(4))).toBe(false);
    });

    it('scales the continuation stall threshold with the planned file count', async () => {
      const mockStream = () =>
        (async function* () {
          yield {
            type: 'assistant',
            message: { content: [{ type: 'tool_use', name: 'Write', input: { file_path: '/repo/src/extra.ts' } }] },
          };
          yield { type: 'result', result: 'done', session_id: 's1', num_turns: 1, total_cost_usd: 0.01 };
        })();
      mockSpawnCli.mockImplementation(() => mockStream());

      const repoFiles = Array.from({ length: 20 }, (_, i) => `repo/src/file-${i}.ts`);
      const adapter = await createAdapter();
      await adapter.generateAndVerify({
        ticket: { ticketKey: 'TEST-1', content: 'test', path: '/tmp/t.md' },
        planArtifact: {
          plan: {
            action: 'feature',
            summary: 'test',
            steps: [{ description: 'step 1' }],
            estimatedComplexity: 'low',
            affectedFiles: [],
            affectedRepositories: [],
            risks: [],
          },
          action: 'feature',
          path: '/tmp/p.json',
        },
        options: { trackerName: 'jira', repoDir: '/repo' },
        verificationScripts: [],
        repoFiles,
        repoName: 'repo',
        trackedFilePaths: repoFiles,
      });

      expect(mockSpawnCli).toHaveBeenCalledTimes(5);
    });
  });

  describe('implement continuation no-op cutoff', () => {
    const resultOnly = (result = 'done') => (async function* () {
      yield { type: 'result', result, session_id: 's1', num_turns: 1 } as never;
    })();

    const writeThenResult = (file: string) => (async function* () {
      yield {
        type: 'assistant',
        message: { content: [{ type: 'tool_use', name: 'Write', input: { file_path: `/repo/${file}` } }] },
      } as never;
      yield { type: 'result', result: 'done', session_id: 's1', num_turns: 1 } as never;
    })();

    const run = async (fileCount: number) => {
      const repoFiles = Array.from({ length: fileCount }, (_, i) => i === 0 ? 'repo/src/app.ts' : `repo/src/file-${i}.ts`);
      const adapter = await createAdapter();
      await adapter.generateAndVerify({
        ticket: { ticketKey: 'TEST-1', content: 'test', path: '/tmp/t.md' },
        planArtifact: {
          plan: {
            action: 'feature', summary: 'test', steps: [{ description: 'step 1' }], estimatedComplexity: 'low',
            affectedFiles: [], affectedRepositories: [], risks: [],
          },
          action: 'feature',
          path: '/tmp/p.json',
        },
        options: { trackerName: 'jira', repoDir: '/repo' },
        verificationScripts: [],
        repoFiles,
        repoName: 'repo',
        trackedFilePaths: repoFiles,
      } as never);
    };

    const loggedLines = (spy: jest.SpyInstance): string[] => spy.mock.calls.map(([line]) => String(line));

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('stops after two consecutive passes with no file changes', async () => {
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
      mockSpawnCli.mockImplementation(() => resultOnly());

      await run(40);

      expect(mockSpawnCli).toHaveBeenCalledTimes(3);
      expect(loggedLines(logSpy).some(line => line.includes('No file changes across 2 passes — stopping'))).toBe(true);
    });

    it('resets the no-op counter when a pass writes a file', async () => {
      jest.spyOn(console, 'log').mockImplementation(() => {});
      mockSpawnCli
        .mockImplementationOnce(() => resultOnly())
        .mockImplementationOnce(() => resultOnly())
        .mockImplementationOnce(() => writeThenResult('src/extra.ts'))
        .mockImplementation(() => resultOnly());

      await run(40);

      expect(mockSpawnCli).toHaveBeenCalledTimes(5);
    });

    it('accepts a NO-CHANGE declaration as progress and reports it in the summary', async () => {
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
      mockSpawnCli
        .mockImplementationOnce(() => resultOnly())
        .mockImplementationOnce(() => resultOnly('All good.\nNO-CHANGE: src/app.ts'))
        .mockImplementation(() => resultOnly());

      await run(1);

      expect(mockSpawnCli).toHaveBeenCalledTimes(2);
      expect(loggedLines(logSpy)).toContain('    - no change required (agent-declared): src/app.ts');
    });

    it('reports a declared-and-edited file as updated only', async () => {
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
      mockSpawnCli
        .mockImplementationOnce(() => resultOnly())
        .mockImplementationOnce(() => (async function* () {
          yield {
            type: 'assistant',
            message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: '/repo/src/app.ts' } }] },
          } as never;
          yield { type: 'result', result: 'NO-CHANGE: src/app.ts', session_id: 's1', num_turns: 1 } as never;
        })())
        .mockImplementation(() => resultOnly());

      await run(1);

      const lines = loggedLines(logSpy);
      expect(lines).toContain('    - updated: src/app.ts');
      expect(lines).not.toContain('    - no change required (agent-declared): src/app.ts');
    });

    it('tells the agent it may declare NO-CHANGE in continuation prompts', async () => {
      jest.spyOn(console, 'log').mockImplementation(() => {});
      mockSpawnCli.mockImplementation(() => resultOnly());

      await run(1);

      expect(mockBuildCliArgs.mock.calls[1][0].prompt).toContain('NO-CHANGE: <path>');
    });
  });

  it('includes task brief in continuation prompts', async () => {
    const mockStream = (sid?: string) =>
      (async function* () {
        yield { type: 'result', result: 'done', session_id: sid, num_turns: 1, total_cost_usd: 0.01 };
      })();

    mockSpawnCli
      .mockReturnValueOnce(mockStream('s1'))
      .mockReturnValueOnce(mockStream('s1'))
      .mockImplementation(() => mockStream(undefined));

    const adapter = await createAdapter();
    await adapter.generateAndVerify({
      ticket: { ticketKey: 'TEST-1', content: 'test', path: '/tmp/t.md' },
      planArtifact: {
        plan: {
          action: 'feature',
          summary: 'test',
          steps: [{ description: 'step 1' }],
          estimatedComplexity: 'low',
          affectedFiles: [],
          affectedRepositories: [],
          risks: [],
        },
        action: 'feature',
        path: '/tmp/p.json',
      },
      options: { trackerName: 'jira', repoDir: '/repo' },
      verificationScripts: [],
      repoFiles: ['repo/src/app.ts'],
      repoName: 'repo',
      trackedFilePaths: ['repo/src/app.ts'],
      conventionsSection: 'Repository conventions (repo):\n- Formatter: prettier (semi: false)',
    });

    const continuationPrompt = mockBuildCliArgs.mock.calls[1][0].prompt;
    expect(continuationPrompt).toContain('Ticket key: TEST-1');
    expect(continuationPrompt).toContain('Plan summary:');
    expect(continuationPrompt).not.toContain('Repository conventions (repo):');
  });

  describe('skills skipped on a resumed session', () => {
    const initialFragment = '\n\n## Skill: coding-style\nStyle';
    const fullFragment = '\n\n## Skill: test-driven-development\nTDD\n\n## Skill: coding-style\nStyle';
    const buildParams = (verificationScripts: unknown[] = []) => ({
      ticket: { ticketKey: 'TEST-1', content: 'test', path: '/tmp/t.md' },
      planArtifact: {
        plan: {
          action: 'feature', summary: 'test', steps: [{ description: 'step 1' }], estimatedComplexity: 'low',
          affectedFiles: [], affectedRepositories: [], risks: [],
        },
        action: 'feature',
        path: '/tmp/p.json',
      },
      options: { trackerName: 'jira', repoDir: '/repo' },
      verificationScripts,
      repoFiles: ['repo/src/app.ts'],
      repoName: 'repo',
      trackedFilePaths: ['repo/src/app.ts'],
      conventionsSection: 'conventions',
      skillNames: ['coding-style'],
      allSkillNames: ['test-driven-development', 'coding-style'],
      tddConfigured: true,
    });

    beforeEach(() => {
      jest.spyOn(console, 'log').mockImplementation(() => undefined);
      jest.spyOn(skillContent, 'buildSkillPromptFragment').mockResolvedValue(initialFragment);
      jest.spyOn(skillContent, 'buildSkillPromptFragmentQuietly').mockResolvedValue(fullFragment);
    });

    it('re-injects them in continuation prompts but not in the initial prompt', async () => {
      const mockStream = (sid?: string) =>
        (async function* () {
          yield { type: 'result', result: 'done', session_id: sid, num_turns: 1, total_cost_usd: 0.01 };
        })();
      mockSpawnCli
        .mockReturnValueOnce(mockStream('s1'))
        .mockReturnValueOnce(mockStream('s1'))
        .mockImplementation(() => mockStream(undefined));

      await (await createAdapter()).generateAndVerify(buildParams() as never);

      expect(mockBuildCliArgs.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(mockBuildCliArgs.mock.calls[0][0].prompt).not.toContain('## Skill: test-driven-development');
      expect(mockBuildCliArgs.mock.calls[0][0].prompt).toContain('## Skill: coding-style');
      expect(mockBuildCliArgs.mock.calls[1][0].prompt).toContain('## Skill: test-driven-development');
      expect(mockBuildCliArgs.mock.calls[1][0].prompt).toContain('## Skill: coding-style');
    });

    it('reminds the model of them, and of session skills, in the verification fix-pass prompt', async () => {
      mockRunProgrammaticVerification
        .mockResolvedValueOnce([{ id: 'lint', command: 'yarn lint', policy: 'enforced', status: 'failed', output: 'e' }] as never)
        .mockResolvedValueOnce([{ id: 'lint', command: 'yarn lint', policy: 'enforced', status: 'passed' }] as never);
      let streamCount = 0;
      mockSpawnCli.mockImplementation(() => {
        const filename = `file-${streamCount++}.ts`;
        return (async function* () {
          yield {
            type: 'assistant',
            message: { content: [{ type: 'tool_use', name: 'Write', input: { file_path: `/repo/${filename}` } }] },
          } as never;
          yield { type: 'result', result: 'done', session_id: 's1', num_turns: 1 } as never;
        })();
      });

      await (await createAdapter())
        .generateAndVerify({
          ...buildParams([{ id: 'lint', command: 'yarn lint', policy: 'enforced' }]),
          options: { trackerName: 'jira', repoDir: '/repo', resumeProviderSessionId: 'plan-session', loadedSkills: ['writing-plans'] },
        } as never);

      const prompts = mockBuildCliArgs.mock.calls.map(([args]) => args.prompt);
      const fixPrompt = prompts.find(prompt => prompt?.includes('enforced verification commands failed'));
      expect(fixPrompt).toContain('Follow the loaded skills: `test-driven-development`, `coding-style` and `writing-plans`.');
      expect(fixPrompt).not.toContain('## Skill:');
      expect(mockRunProgrammaticVerification).toHaveBeenCalledTimes(2);
    });
  });

  it('includes progress, goal, plan steps, and verification in continuation prompts', async () => {
    const mockStream = (sid?: string) =>
      (async function* () {
        yield { type: 'result', result: 'done', session_id: sid, num_turns: 1, total_cost_usd: 0.01 };
      })();

    mockSpawnCli
      .mockReturnValueOnce(mockStream('s1'))
      .mockReturnValueOnce(mockStream('s1'))
      .mockImplementation(() => mockStream(undefined));

    const adapter = await createAdapter();
    await adapter.generateAndVerify({
      ticket: { ticketKey: 'TEST-1', content: 'test', path: '/tmp/t.md' },
      planArtifact: {
        plan: {
          action: 'feature',
          summary: 'Add caching layer',
          steps: [{ description: 'Create cache service' }, { description: 'Wire into controller' }],
          estimatedComplexity: 'low',
          affectedFiles: [],
          affectedRepositories: [],
          risks: [],
        },
        action: 'feature',
        path: '/tmp/p.json',
      },
      options: { trackerName: 'jira', repoDir: '/repo' },
      verificationScripts: [{ id: 'build', name: 'build', command: 'yarn build', policy: 'enforced', aliases: [] }],
      repoFiles: ['repo/src/cache.ts'],
      repoName: 'repo',
      trackedFilePaths: ['repo/src/cache.ts'],
    });

    const prompt = mockBuildCliArgs.mock.calls[1][0].prompt;
    expect(prompt).toContain('Progress: 0/1 files modified (pass 1)');
    expect(prompt).toContain('Plan summary:');
    expect(prompt).toContain('Add caching layer');
    expect(prompt).toContain('1. Create cache service');
    expect(prompt).toContain('2. Wire into controller');
    expect(prompt).toContain('Verification commands:');
    expect(prompt).toContain('yarn build');
  });

  it('logs file activity from CLI assistant messages', async () => {
    const consoleSpy = jest.spyOn(console, 'log').mockImplementation();

    mockSpawnCli.mockReturnValue(
      (async function* () {
        yield {
          type: 'assistant',
          message: {
            content: [
              {
                type: 'tool_use',
                name: 'Edit',
                input: { file_path: '/repo/src/app.ts' },
              },
            ],
          },
        };
        yield {
          type: 'assistant',
          message: {
            content: [
              {
                type: 'tool_use',
                name: 'Bash',
                input: { command: 'npm test' },
              },
            ],
          },
        };
        yield {
          type: 'user',
          message: {
            content: [
              {
                type: 'tool_result',
                content: 'Tests passed successfully',
                is_error: false,
              },
            ],
          },
        };
        yield {
          type: 'result',
          result: 'done',
          session_id: 's1',
          num_turns: 3,
          total_cost_usd: 0.05,
        };
      })()
    );

    const adapter = await createAdapter();
    await adapter.generateAndVerify({
      ticket: { ticketKey: 'TEST-1', content: 'test', path: '/tmp/t.md' },
      planArtifact: {
        plan: {
          action: 'feature',
          summary: 'test',
          steps: [{ description: 'step 1' }],
          estimatedComplexity: 'low',
          affectedFiles: [],
          affectedRepositories: [],
          risks: [],
        },
        action: 'feature',
        path: '/tmp/p.json',
      },
      options: { trackerName: 'jira', repoDir: '/repo' },
      verificationScripts: [],
      repoFiles: [],
      repoName: 'repo',
      trackedFilePaths: [],
    });

    const logCalls = consoleSpy.mock.calls.map(c => String(c[0]));
    expect(logCalls.some(l => /File updated.*src\/app\.ts/.test(l))).toBe(true);
    expect(logCalls.some(l => /Verification running.*npm test/.test(l))).toBe(true);
    // npm test does not match any configured verificationScript, so no pass/fail is logged

    consoleSpy.mockRestore();
  });

  it('prints diff lines under the file line for Edit and Write tool calls', async () => {
    const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);

    mockSpawnCli.mockReturnValue(
      (async function* () {
        yield {
          type: 'assistant',
          message: {
            content: [
              { type: 'tool_use', name: 'Edit', input: { file_path: '/repo/src/app.ts', old_string: 'a', new_string: 'b' } },
              { type: 'tool_use', name: 'Write', input: { file_path: '/repo/src/new.ts', content: 'x\ny' } },
            ],
          },
        };
        yield { type: 'result', result: 'done', session_id: 's1', num_turns: 1, total_cost_usd: 0.01 };
      })()
    );

    const adapter = await createAdapter();
    await adapter.generateAndVerify({
      ticket: { ticketKey: 'TEST-1', content: 'test', path: '/tmp/t.md' },
      planArtifact: {
        plan: {
          action: 'feature',
          summary: 'test',
          steps: [{ description: 'step 1' }],
          estimatedComplexity: 'low',
          affectedFiles: [],
          affectedRepositories: [],
          risks: [],
        },
        action: 'feature',
        path: '/tmp/p.json',
      },
      options: { trackerName: 'jira', repoDir: '/repo' },
      verificationScripts: [],
      repoFiles: [],
      repoName: 'repo',
      trackedFilePaths: [],
    });

    expect(consoleSpy).toHaveBeenCalled();
    const logCalls = consoleSpy.mock.calls.map(c => String(c[0]));
    const updatedIndex = logCalls.findIndex(l => /File updated.*src\/app\.ts/.test(l));
    expect(updatedIndex).toBeGreaterThanOrEqual(0);
    const removedIndex = logCalls.findIndex((l, at) => at > updatedIndex && /- a/.test(l));
    expect(removedIndex).toBeGreaterThan(updatedIndex);
    expect(logCalls[removedIndex + 1]).toContain('+ b');
    const createdIndex = logCalls.findIndex(l => /File created.*src\/new\.ts/.test(l));
    expect(createdIndex).toBeGreaterThanOrEqual(0);
    expect(logCalls[createdIndex + 1]).toContain('+ x');
    expect(logCalls[createdIndex + 2]).toContain('+ y');

    consoleSpy.mockRestore();
  });

  it('numbers the Edit diff lines from the line of old_string in the file on disk', async () => {
    const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-cli-diff-'));
    fs.writeFileSync(path.join(repoDir, 'app.ts'), 'one\ntwo\nalpha\n');

    mockSpawnCli.mockReturnValue(
      (async function* () {
        yield {
          type: 'assistant',
          message: {
            content: [
              { type: 'tool_use', name: 'Edit', input: { file_path: path.join(repoDir, 'app.ts'), old_string: 'alpha', new_string: 'beta' } },
              { type: 'tool_use', name: 'Write', input: { file_path: path.join(repoDir, 'new.ts'), content: 'x\ny' } },
            ],
          },
        };
        yield { type: 'result', result: 'done', session_id: 's1', num_turns: 1, total_cost_usd: 0.01 };
      })()
    );

    const adapter = await createAdapter();
    try {
      await adapter.generateAndVerify({
        ticket: { ticketKey: 'TEST-1', content: 'test', path: '/tmp/t.md' },
        planArtifact: {
          plan: {
            action: 'feature',
            summary: 'test',
            steps: [{ description: 'step 1' }],
            estimatedComplexity: 'low',
            affectedFiles: [],
            affectedRepositories: [],
            risks: [],
          },
          action: 'feature',
          path: '/tmp/p.json',
        },
        options: { trackerName: 'jira', repoDir },
        verificationScripts: [],
        repoFiles: [],
        repoName: 'repo',
        trackedFilePaths: [],
      });
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }

    expect(consoleSpy).toHaveBeenCalled();
    const logCalls = consoleSpy.mock.calls.map(c => String(c[0]));
    const updatedIndex = logCalls.findIndex(l => /File updated.*app\.ts/.test(l));
    expect(updatedIndex).toBeGreaterThanOrEqual(0);
    const removedIndex = logCalls.findIndex((l, at) => at > updatedIndex && l.includes('3 - alpha'));
    expect(removedIndex).toBeGreaterThan(updatedIndex);
    expect(logCalls[removedIndex - 2]).toContain('1   one');
    expect(logCalls[removedIndex - 1]).toContain('2   two');
    expect(logCalls[removedIndex + 1]).toContain('3 + beta');
    const createdIndex = logCalls.findIndex(l => /File created.*new\.ts/.test(l));
    expect(createdIndex).toBeGreaterThanOrEqual(0);
    expect(logCalls[createdIndex + 1]).toContain('1 + x');
    expect(logCalls[createdIndex + 2]).toContain('2 + y');

    consoleSpy.mockRestore();
  });

  describe('diff lines for file changes made through Bash', () => {
    const createGitRepo = (files: Record<string, string>): string => {
      const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-cli-bash-diff-'));
      const git = (args: string[]): void => {
        execFileSync('git', args, { cwd: repoDir, stdio: 'pipe' });
      };
      git(['init']);
      git(['config', 'user.email', 'test@test.com']);
      git(['config', 'user.name', 'Test']);
      for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(repoDir, file), content);
      git(['add', '.']);
      git(['commit', '-m', 'init']);
      return repoDir;
    };

    const runWithStream = async (repoDir: string): Promise<string[]> => {
      const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
      const adapter = await createAdapter();
      await adapter.generateAndVerify({
        ticket: { ticketKey: 'TEST-1', content: 'test', path: '/tmp/t.md' },
        planArtifact: {
          plan: {
            action: 'feature',
            summary: 'test',
            steps: [{ description: 'step 1' }],
            estimatedComplexity: 'low',
            affectedFiles: [],
            affectedRepositories: [],
            risks: [],
          },
          action: 'feature',
          path: '/tmp/p.json',
        },
        options: { trackerName: 'jira', repoDir },
        verificationScripts: [],
        repoFiles: [],
        repoName: 'repo',
        trackedFilePaths: [],
      });
      expect(consoleSpy).toHaveBeenCalled();
      return consoleSpy.mock.calls.map(c => String(c[0]));
    };

    const bashStart = (id: string, command: string) => ({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] },
    });

    const toolResult = (id: string) => ({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok', is_error: false }] },
    });

    const finalResult = { type: 'result', result: 'done', session_id: 's1', num_turns: 1, total_cost_usd: 0.01 };

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('prints numbered diff lines for files a Bash command updated and created', async () => {
      const repoDir = createGitRepo({ 'app.ts': 'one\ntwo\nthree\n' });
      mockSpawnCli.mockReturnValue(
        (async function* () {
          yield bashStart('b1', "python3 -c 'edit files'");
          fs.writeFileSync(path.join(repoDir, 'app.ts'), 'one\nTWO\nthree\n');
          fs.writeFileSync(path.join(repoDir, 'new.ts'), 'n\n');
          yield toolResult('b1');
          yield finalResult;
        })()
      );

      const logCalls = await runWithStream(repoDir);
      fs.rmSync(repoDir, { recursive: true, force: true });

      const updatedIndex = logCalls.findIndex(l => /File updated.*app\.ts/.test(l));
      expect(updatedIndex).toBeGreaterThanOrEqual(0);
      const removedIndex = logCalls.findIndex((l, at) => at > updatedIndex && l.includes('2 - two'));
      expect(removedIndex).toBeGreaterThan(updatedIndex);
      expect(logCalls[removedIndex + 1]).toContain('2 + TWO');
      const createdIndex = logCalls.findIndex(l => /File created.*new\.ts/.test(l));
      expect(createdIndex).toBeGreaterThanOrEqual(0);
      expect(logCalls[createdIndex + 1]).toContain('1 + n');
    });

    it('does not repeat a change already made by the Edit tool when a later Bash command changes nothing', async () => {
      const repoDir = createGitRepo({ 'app.ts': 'one\ntwo\n' });
      mockSpawnCli.mockReturnValue(
        (async function* () {
          yield bashStart('b0', 'ls');
          yield toolResult('b0');
          yield {
            type: 'assistant',
            message: {
              content: [{
                type: 'tool_use', id: 'e1', name: 'Edit',
                input: { file_path: path.join(repoDir, 'app.ts'), old_string: 'two', new_string: 'TWO' },
              }],
            },
          };
          fs.writeFileSync(path.join(repoDir, 'app.ts'), 'one\nTWO\n');
          yield toolResult('e1');
          yield bashStart('b1', 'ls');
          yield toolResult('b1');
          yield finalResult;
        })()
      );

      const logCalls = await runWithStream(repoDir);
      fs.rmSync(repoDir, { recursive: true, force: true });

      expect(logCalls.filter(l => /File updated.*app\.ts/.test(l))).toHaveLength(1);
      expect(logCalls.filter(l => l.includes('2 + TWO'))).toHaveLength(1);
    });

    it('reports once that shell-edit diffs are unavailable outside a git repository', async () => {
      const notARepo = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-cli-no-git-'));
      mockSpawnCli.mockReturnValue(
        (async function* () {
          yield bashStart('b1', 'ls');
          yield toolResult('b1');
          yield bashStart('b2', 'ls');
          yield toolResult('b2');
          yield finalResult;
        })()
      );

      const logCalls = await runWithStream(notARepo);
      fs.rmSync(notARepo, { recursive: true, force: true });

      expect(logCalls.filter(l => l.includes('Diff for shell edits unavailable'))).toHaveLength(1);
    });
  });

  describe('denied Bash commands', () => {
    const permissionDenial = 'Permission to use Bash has been denied because Claude Code is running in don\'t ask mode.';

    const runBashResult = async (command: string, content: string, isError: boolean) => {
      jest.spyOn(console, 'log').mockImplementation();
      mockSpawnCli.mockReturnValue(
        (async function* () {
          yield { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'd1', name: 'Bash', input: { command } }] } };
          yield { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'd1', content, is_error: isError }] } };
          yield { type: 'result', result: 'done', session_id: 's1', num_turns: 2 };
        })()
      );
      await (await createAdapter()).generateAndVerify({
        ticket: { ticketKey: 'TEST-1', content: 'test', path: '/tmp/t.md' },
        planArtifact: {
          plan: {
            action: 'feature', summary: 'test', steps: [{ description: 'step 1' }], estimatedComplexity: 'low',
            affectedFiles: [], affectedRepositories: [], risks: [],
          },
          action: 'feature', path: '/tmp/p.json',
        },
        options: { trackerName: 'jira', repoDir: '/repo' },
        verificationScripts: [], repoFiles: [], repoName: 'repo', trackedFilePaths: [],
      });
    };

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('records the denied command and the denial reason in the log file', async () => {
      await runBashResult("sed -i '' s/a/b/ f.ts", permissionDenial, true);

      expect(appendToLogFile).toHaveBeenCalledWith(
        'WARN', expect.stringContaining("bash.denied command=sed -i '' s/a/b/ f.ts"), 'claude-cli',
      );
      expect(appendToLogFile).toHaveBeenCalledWith(
        'WARN', expect.stringContaining('reason=Permission to use Bash has been denied'), 'claude-cli',
      );
    });

    it('does not record an ordinary failing command as a denial', async () => {
      await runBashResult('bash -c "broken"', 'syntax error', true);

      expect(appendToLogFile).not.toHaveBeenCalledWith('WARN', expect.stringContaining('bash.denied'), 'claude-cli');
    });
  });

  it('attributes verification outcomes to the command that produced them, not the latest Bash command', async () => {
    const consoleSpy = jest.spyOn(console, 'log').mockImplementation();

    mockSpawnCli.mockReturnValue(
      (async function* () {
        yield {
          type: 'assistant',
          message: { content: [{ type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'bash -c "broken"' } }] },
        };
        yield {
          type: 'assistant',
          message: { content: [{ type: 'tool_use', id: 'b2', name: 'Bash', input: { command: 'git status' } }] },
        };
        yield {
          type: 'user',
          message: { content: [{ type: 'tool_result', tool_use_id: 'b1', content: 'syntax error', is_error: true }] },
        };
        yield {
          type: 'user',
          message: { content: [{ type: 'tool_result', tool_use_id: 'b2', content: 'exit code 0', is_error: false }] },
        };
        yield { type: 'result', result: 'done', session_id: 's1', num_turns: 3 };
      })()
    );

    const adapter = await createAdapter();
    await adapter.generateAndVerify({
      ticket: { ticketKey: 'TEST-1', content: 'test', path: '/tmp/t.md' },
      planArtifact: {
        plan: {
          action: 'feature',
          summary: 'test',
          steps: [{ description: 'step 1' }],
          estimatedComplexity: 'low',
          affectedFiles: [],
          affectedRepositories: [],
          risks: [],
        },
        action: 'feature',
        path: '/tmp/p.json',
      },
      options: { trackerName: 'jira', repoDir: '/repo' },
      verificationScripts: [],
      repoFiles: [],
      repoName: 'repo',
      trackedFilePaths: [],
    });

    const logCalls = consoleSpy.mock.calls.map(c => String(c[0]));
    expect(logCalls.some(l => /Verification failed.*bash -c "broken"/.test(l))).toBe(true);
    expect(logCalls.some(l => /Verification passed.*git status/.test(l))).toBe(true);
    expect(logCalls.some(l => /Verification failed.*git status/.test(l))).toBe(false);

    consoleSpy.mockRestore();
  });

  it('logs session ID when present in result', async () => {
    const consoleSpy = jest.spyOn(console, 'log').mockImplementation();

    mockSpawnCli.mockReturnValue(
      (async function* () {
        yield {
          type: 'result',
          result: 'done',
          session_id: 'abc-123-session',
          num_turns: 1,
          total_cost_usd: 0.01,
        };
      })()
    );

    const adapter = await createAdapter();
    await adapter.generateAndVerify({
      ticket: { ticketKey: 'TEST-1', content: 'test', path: '/tmp/t.md' },
      planArtifact: {
        plan: {
          action: 'feature',
          summary: 'test',
          steps: [{ description: 'step 1' }],
          estimatedComplexity: 'low',
          affectedFiles: [],
          affectedRepositories: [],
          risks: [],
        },
        action: 'feature',
        path: '/tmp/p.json',
      },
      options: { trackerName: 'jira', repoDir: '/repo' },
      verificationScripts: [],
      repoFiles: [],
      repoName: 'repo',
      trackedFilePaths: [],
    });

    const logCalls = consoleSpy.mock.calls.map(c => String(c[0]));
    expect(logCalls.some(l => /Provider session:.*abc-123-session/.test(l))).toBe(true);

    consoleSpy.mockRestore();
  });

  it('does not log session ID when absent from result', async () => {
    const consoleSpy = jest.spyOn(console, 'log').mockImplementation();

    mockSpawnCli.mockReturnValue(
      (async function* () {
        yield {
          type: 'result',
          result: 'done',
          num_turns: 1,
          total_cost_usd: 0.01,
        };
      })()
    );

    const adapter = await createAdapter();
    await adapter.generateAndVerify({
      ticket: { ticketKey: 'TEST-1', content: 'test', path: '/tmp/t.md' },
      planArtifact: {
        plan: {
          action: 'feature',
          summary: 'test',
          steps: [{ description: 'step 1' }],
          estimatedComplexity: 'low',
          affectedFiles: [],
          affectedRepositories: [],
          risks: [],
        },
        action: 'feature',
        path: '/tmp/p.json',
      },
      options: { trackerName: 'jira', repoDir: '/repo' },
      verificationScripts: [],
      repoFiles: [],
      repoName: 'repo',
      trackedFilePaths: [],
    });

    const logCalls = consoleSpy.mock.calls.map(c => String(c[0]));
    expect(logCalls.filter(l => /Session:/.test(l))).toEqual([]);

    consoleSpy.mockRestore();
  });

  it('throws when CLI reports an error result', async () => {
    mockSpawnCli.mockReturnValue(
      (async function* () {
        yield {
          type: 'result',
          result: 'something failed',
          is_error: true,
        };
      })()
    );

    const adapter = await createAdapter();
    await expect(
      adapter.generateAndVerify({
        ticket: { ticketKey: 'TEST-1', content: 'test', path: '/tmp/t.md' },
        planArtifact: {
          plan: {
            action: 'feature',
            summary: 'test',
            steps: [],
            estimatedComplexity: 'low',
            affectedFiles: [],
            affectedRepositories: [],
            risks: [],
          },
          action: 'feature',
          path: '/tmp/p.json',
        },
        options: { trackerName: 'jira', repoDir: '/repo' },
        verificationScripts: [],
        repoFiles: [],
        repoName: 'repo',
        trackedFilePaths: [],
      })
    ).rejects.toThrow(/Claude CLI failed/);
  });

  it('logs Skill tool usage from task_progress events', async () => {
    const consoleSpy = jest.spyOn(console, 'log').mockImplementation();

    mockSpawnCli.mockReturnValue(
      (async function* () {
        yield {
          type: 'system',
          subtype: 'task_progress',
          summary: 'Invoking plan-quality skill',
          description: 'Invoking plan-quality skill',
          last_tool_name: 'Skill',
        };
        yield {
          type: 'result',
          result: 'done',
          session_id: 's1',
          num_turns: 1,
          total_cost_usd: 0.01,
        };
      })()
    );

    const adapter = await createAdapter();
    await adapter.generateAndVerify({
      ticket: { ticketKey: 'TEST-1', content: 'test', path: '/tmp/t.md' },
      planArtifact: {
        plan: {
          action: 'feature',
          summary: 'test',
          steps: [{ description: 'step 1' }],
          estimatedComplexity: 'low',
          affectedFiles: [],
          affectedRepositories: [],
          risks: [],
        },
        action: 'feature',
        path: '/tmp/p.json',
      },
      options: { trackerName: 'jira', repoDir: '/repo' },
      verificationScripts: [],
      repoFiles: [],
      repoName: 'repo',
      trackedFilePaths: [],
    });

    const logCalls = consoleSpy.mock.calls.map(c => String(c[0]));
    expect(logCalls.some(l => /Skill:.*plan-quality/.test(l))).toBe(true);

    consoleSpy.mockRestore();
  });

  it('logs Skill from assistant tool_use blocks', async () => {
    const consoleSpy = jest.spyOn(console, 'log').mockImplementation();

    mockSpawnCli.mockReturnValue(
      (async function* () {
        yield {
          type: 'assistant',
          message: {
            content: [
              {
                type: 'tool_use',
                name: 'Skill',
                input: { skill: 'plan-quality' },
              },
            ],
          },
        };
        yield {
          type: 'result',
          result: 'done',
          session_id: 's1',
          num_turns: 1,
          total_cost_usd: 0.01,
        };
      })()
    );

    const adapter = await createAdapter();
    await adapter.generateAndVerify({
      ticket: { ticketKey: 'TEST-1', content: 'test', path: '/tmp/t.md' },
      planArtifact: {
        plan: {
          action: 'feature',
          summary: 'test',
          steps: [{ description: 'step 1' }],
          estimatedComplexity: 'low',
          affectedFiles: [],
          affectedRepositories: [],
          risks: [],
        },
        action: 'feature',
        path: '/tmp/p.json',
      },
      options: { trackerName: 'jira', repoDir: '/repo' },
      verificationScripts: [],
      repoFiles: [],
      repoName: 'repo',
      trackedFilePaths: [],
    });

    const logCalls = consoleSpy.mock.calls.map(c => String(c[0]));
    expect(logCalls.some(l => /Skill:.*plan-quality/.test(l))).toBe(true);

    consoleSpy.mockRestore();
  });

  it('does not log Skill from assistant tool_use when skill name is missing', async () => {
    const consoleSpy = jest.spyOn(console, 'log').mockImplementation();

    mockSpawnCli.mockReturnValue(
      (async function* () {
        yield {
          type: 'assistant',
          message: {
            content: [
              {
                type: 'tool_use',
                name: 'Skill',
                input: {},
              },
            ],
          },
        };
        yield {
          type: 'result',
          result: 'done',
          session_id: 's1',
          num_turns: 1,
          total_cost_usd: 0.01,
        };
      })()
    );

    const adapter = await createAdapter();
    await adapter.generateAndVerify({
      ticket: { ticketKey: 'TEST-1', content: 'test', path: '/tmp/t.md' },
      planArtifact: {
        plan: {
          action: 'feature',
          summary: 'test',
          steps: [{ description: 'step 1' }],
          estimatedComplexity: 'low',
          affectedFiles: [],
          affectedRepositories: [],
          risks: [],
        },
        action: 'feature',
        path: '/tmp/p.json',
      },
      options: { trackerName: 'jira', repoDir: '/repo' },
      verificationScripts: [],
      repoFiles: [],
      repoName: 'repo',
      trackedFilePaths: [],
    });

    const logCalls = consoleSpy.mock.calls.map(c => String(c[0]));
    expect(logCalls.filter(l => /Skill:/.test(l))).toEqual([]);

    consoleSpy.mockRestore();
  });

  it('uses initialPromptOverride as the prompt when set', async () => {
    mockSpawnCli.mockReturnValue(
      (async function* () {
        yield { type: 'result', result: 'done', session_id: 's1', num_turns: 1 } as never;
      })()
    );

    const adapter = await createAdapter();
    await adapter.generateAndVerify({
      ticket: { ticketKey: 'TEST-1', content: 'test', path: '/tmp/t.md' },
      planArtifact: {
        plan: {
          action: 'feature', summary: 'test', steps: [{ description: 'step 1' }], estimatedComplexity: 'low',
          affectedFiles: [], affectedRepositories: [], risks: [],
        },
        action: 'feature',
        path: '/tmp/p.json',
      },
      options: { trackerName: 'jira', repoDir: '/repo', initialPromptOverride: 'custom override' },
      verificationScripts: [],
      repoFiles: [],
      repoName: 'repo',
      trackedFilePaths: [],
      conventionsSection: 'conventions',
    } as never);

    expect(mockBuildCliArgs.mock.calls[0][0].prompt).toBe('custom override');
  });

  it('adds a one-line skill reminder on the initialPromptOverride turn', async () => {
    const fragment = '\n\n## Skill: test-driven-development\nContent';
    jest.spyOn(skillContent, 'buildSkillPromptFragment').mockResolvedValue(fragment);
    mockSpawnCli.mockReturnValue(
      (async function* () {
        yield { type: 'result', result: 'done', session_id: 's1', num_turns: 1 } as never;
      })()
    );

    const adapter = await createAdapter();
    await adapter.generateAndVerify({
      ticket: { ticketKey: 'TEST-1', content: 'test', path: '/tmp/t.md' },
      planArtifact: {
        plan: {
          action: 'feature', summary: 'test', steps: [{ description: 'step 1' }], estimatedComplexity: 'low',
          affectedFiles: [], affectedRepositories: [], risks: [],
        },
        action: 'feature',
        path: '/tmp/p.json',
      },
      options: { trackerName: 'jira', repoDir: '/repo', initialPromptOverride: 'custom override' },
      verificationScripts: [],
      repoFiles: [],
      repoName: 'repo',
      trackedFilePaths: [],
      conventionsSection: 'conventions',
      skillNames: ['test-driven-development'],
    } as never);

    expect(mockBuildCliArgs.mock.calls[0][0].prompt)
      .toBe('custom override\n\nFollow the loaded skill: `test-driven-development`.');
  });

  it('keeps the red-green tail when TDD is configured but no skill fragment is injected', async () => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    mockSpawnCli.mockReturnValue(
      (async function* () {
        yield { type: 'result', result: 'done', session_id: 's1', num_turns: 1 } as never;
      })()
    );

    const adapter = await createAdapter();
    await adapter.generateAndVerify({
      ticket: { ticketKey: 'TEST-1', content: 'test', path: '/tmp/t.md' },
      planArtifact: {
        plan: {
          action: 'feature', summary: 'test', steps: [{ description: 'step 1' }], estimatedComplexity: 'low',
          affectedFiles: [], affectedRepositories: [], risks: [],
        },
        action: 'feature',
        path: '/tmp/p.json',
      },
      options: { trackerName: 'jira', repoDir: '/repo' },
      verificationScripts: [],
      repoFiles: [],
      repoName: 'repo',
      trackedFilePaths: [],
      conventionsSection: 'conventions',
      tddConfigured: true,
    } as never);

    expect(mockBuildCliArgs).toHaveBeenCalled();
    const { prompt } = mockBuildCliArgs.mock.calls[0][0];
    expect(prompt).toContain('confirm it fails');
    expect(prompt).not.toContain('After ALL edits are complete');
  });

  it('ends the verification fix-pass prompt with a skill reminder', async () => {
    const fragment = '\n\n## Skill: test-driven-development\nContent';
    jest.spyOn(skillContent, 'buildSkillPromptFragment').mockResolvedValue(fragment);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    mockRunProgrammaticVerification
      .mockResolvedValueOnce([{ id: 'lint', command: 'yarn lint', policy: 'enforced', status: 'failed', output: 'lint error' }] as never)
      .mockResolvedValueOnce([{ id: 'lint', command: 'yarn lint', policy: 'enforced', status: 'passed' }] as never);
    let streamCount = 0;
    mockSpawnCli.mockImplementation(() => {
      const filename = `file-${streamCount++}.ts`;
      return (async function* () {
        yield {
          type: 'assistant',
          message: { content: [{ type: 'tool_use', name: 'Write', input: { file_path: `/repo/${filename}` } }] },
        } as never;
        yield { type: 'result', result: 'done', session_id: 's1', num_turns: 1 } as never;
      })();
    });

    const adapter = await createAdapter();
    await adapter.generateAndVerify({
      ticket: { ticketKey: 'TEST-1', content: 'test', path: '/tmp/t.md' },
      planArtifact: {
        plan: {
          action: 'feature', summary: 'test', steps: [{ description: 'step 1' }], estimatedComplexity: 'low',
          affectedFiles: [], affectedRepositories: [], risks: [],
        },
        action: 'feature',
        path: '/tmp/p.json',
      },
      options: { trackerName: 'jira', repoDir: '/repo' },
      verificationScripts: [{ id: 'lint', command: 'yarn lint', policy: 'enforced' }],
      repoFiles: [],
      repoName: 'repo',
      trackedFilePaths: [],
      conventionsSection: 'conventions',
      skillNames: ['test-driven-development'],
    } as never);

    const prompts = mockBuildCliArgs.mock.calls.map(([args]) => args.prompt);
    const fixPrompt = prompts.find(prompt => prompt?.includes('enforced verification commands failed'));
    expect(fixPrompt).toContain('Follow the loaded skill: `test-driven-development`.');
    expect(fixPrompt).not.toContain('## Skill: test-driven-development');
    expect(mockRunProgrammaticVerification).toHaveBeenCalledTimes(2);
  });

  it('does not log Skill when summary is empty', async () => {
    const consoleSpy = jest.spyOn(console, 'log').mockImplementation();

    mockSpawnCli.mockReturnValue(
      (async function* () {
        yield {
          type: 'system',
          subtype: 'task_progress',
          summary: '',
          description: '',
          last_tool_name: 'Skill',
        };
        yield {
          type: 'result',
          result: 'done',
          session_id: 's1',
          num_turns: 1,
          total_cost_usd: 0.01,
        };
      })()
    );

    const adapter = await createAdapter();
    await adapter.generateAndVerify({
      ticket: { ticketKey: 'TEST-1', content: 'test', path: '/tmp/t.md' },
      planArtifact: {
        plan: {
          action: 'feature',
          summary: 'test',
          steps: [{ description: 'step 1' }],
          estimatedComplexity: 'low',
          affectedFiles: [],
          affectedRepositories: [],
          risks: [],
        },
        action: 'feature',
        path: '/tmp/p.json',
      },
      options: { trackerName: 'jira', repoDir: '/repo' },
      verificationScripts: [],
      repoFiles: [],
      repoName: 'repo',
      trackedFilePaths: [],
    });

    const logCalls = consoleSpy.mock.calls.map(c => String(c[0]));
    expect(logCalls.filter(l => /Skill:/.test(l))).toEqual([]);

    consoleSpy.mockRestore();
  });

  it('appends screenshot paths to the implement prompt when uiDesignScreenshotPaths provided', async () => {
    mockSpawnCli.mockReturnValue(
      (async function* () {
        yield { type: 'result', result: 'done', session_id: 's1', num_turns: 1, total_cost_usd: 0 };
      })()
    );

    const adapter = await createAdapter();
    jest.spyOn(console, 'log').mockImplementation(() => {});

    await adapter.generateAndVerify({
      ticket: { ticketKey: 'TEST-1', content: 'test', path: '/tmp/t.md' },
      planArtifact: {
        plan: { action: 'fix', summary: 'test', steps: [{ description: 'step 1' }], estimatedComplexity: 'low', affectedFiles: [], affectedRepositories: [] },
        action: 'fix', path: '/tmp/p.json',
      },
      options: { trackerName: 'jira', repoDir: '/repo' },
      verificationScripts: [],
      repoFiles: [],
      repoName: 'repo',
      trackedFilePaths: [],
      uiDesignScreenshotPaths: ['/tmp/design.png'],
    });

    expect(mockBuildCliArgs.mock.calls[0][0].screenshots).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: '/tmp/design.png' })])
    );
    expect(mockSpawnCli.mock.calls[0][2]).toContain('Design screenshots (accessible via filesystem):');
    expect(mockSpawnCli.mock.calls[0][2]).toContain('- /tmp/design.png');
  });

  describe('cost line', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    const runWithResult = async (result: Record<string, unknown>): Promise<string[]> => {
      mockSpawnCli.mockReturnValue(
        (async function* () {
          yield { type: 'result', result: 'done', session_id: 's1', num_turns: 1, ...result };
        })()
      );
      const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
      const adapter = await createAdapter();
      await adapter.generateAndVerify({
        ticket: { ticketKey: 'TEST-1', content: 'test', path: '/tmp/t.md' },
        planArtifact: {
          plan: { action: 'fix', summary: 'test', steps: [{ description: 'step 1' }], estimatedComplexity: 'low', affectedFiles: [], affectedRepositories: [] },
          action: 'fix', path: '/tmp/p.json',
        },
        options: { trackerName: 'jira', repoDir: '/repo' },
        verificationScripts: [],
        repoFiles: [],
        repoName: 'repo',
        trackedFilePaths: [],
      });
      return consoleSpy.mock.calls.map(call => String(call[0])).filter(line => line.includes('Cost:'));
    };

    it('prints the input and output split when modelUsage is present', async () => {
      const costLines = await runWithResult({
        total_cost_usd: 0.0234,
        modelUsage: {
          'claude-sonnet-5-5': {
            inputTokens: 5000,
            outputTokens: 2000,
            cacheReadInputTokens: 1500,
            cacheCreationInputTokens: 0,
          },
        },
      });

      expect(costLines).toHaveLength(1);
      const match = /input \(USD \$(\d+\.\d{4})\) \/ output \(USD \$(\d+\.\d{4})\)/.exec(costLines[0]);
      expect(Number(match?.[1])).toBeCloseTo(0.0103, 4);
      expect(Number(match?.[2])).toBeCloseTo(0.02, 4);
    });

    it('falls back to the total cost line when modelUsage is absent', async () => {
      const costLines = await runWithResult({ total_cost_usd: 0.0234 });

      expect(costLines).toHaveLength(1);
      expect(costLines[0]).toContain('Cost: $0.0234 USD');
    });

    it('prints no cost line when total cost is zero', async () => {
      const costLines = await runWithResult({ total_cost_usd: 0 });

      expect(costLines).toHaveLength(0);
    });
  });

  describe('continuation pass design screenshots', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    const runWithScreenshots = async (uiDesignScreenshotPaths?: string[]) => {
      const mockStream = (sid?: string) =>
        (async function* () {
          yield { type: 'result', result: 'done', session_id: sid, num_turns: 1, total_cost_usd: 0.01 };
        })();
      mockSpawnCli
        .mockReturnValueOnce(mockStream('s1'))
        .mockReturnValueOnce(mockStream('s1'))
        .mockImplementation(() => mockStream(undefined));
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const adapter = await createAdapter();
      await adapter.generateAndVerify({
        ticket: { ticketKey: 'TEST-1', content: 'test', path: '/tmp/t.md' },
        planArtifact: {
          plan: {
            action: 'feature', summary: 'test', steps: [{ description: 'step 1' }], estimatedComplexity: 'low',
            affectedFiles: [], affectedRepositories: [], risks: [],
          },
          action: 'feature', path: '/tmp/p.json',
        },
        options: { trackerName: 'jira', repoDir: '/repo' },
        verificationScripts: [],
        repoFiles: ['repo/src/app.ts'],
        repoName: 'repo',
        trackedFilePaths: ['repo/src/app.ts'],
        uiDesignScreenshotPaths,
      });
    };

    it('keeps screenshot directories and adds a one-line reminder on continuation passes', async () => {
      await runWithScreenshots(['/designs/a.png', '/designs/b.png']);

      expect(mockBuildCliArgs.mock.calls.length).toBeGreaterThanOrEqual(2);
      const firstPass = mockBuildCliArgs.mock.calls[0][0];
      const continuation = mockBuildCliArgs.mock.calls[1][0];
      expect(firstPass.screenshots?.map((s: { path: string }) => s.path)).toEqual(['/designs/a.png', '/designs/b.png']);
      expect(continuation.screenshots?.map((s: { path: string }) => s.path)).toEqual([
        '/designs/a.png', '/designs/b.png',
      ]);
      const { buildCliArgs } = jest.requireActual<typeof cliRunner>('./claude-cli-runner');
      expect(buildCliArgs(continuation)).toEqual(expect.arrayContaining(['--add-dir', '/designs']));
      expect(continuation.prompt).toContain('Design screenshots are still available');
      expect(continuation.prompt).not.toContain('Design screenshots (accessible via filesystem)');
      expect(firstPass.prompt).not.toContain('Design screenshots are still available');
    });

    it('leaves continuation passes unchanged when there are no screenshots', async () => {
      await runWithScreenshots(undefined);

      expect(mockBuildCliArgs.mock.calls.length).toBeGreaterThanOrEqual(2);
      const continuation = mockBuildCliArgs.mock.calls[1][0];
      expect(continuation.screenshots).toBeUndefined();
      expect(continuation.prompt).not.toContain('Design screenshots');
    });
  });

  describe('modelsUsed', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('resolves with modelsUsed containing the configured model', async () => {
      mockSpawnCli.mockReturnValue(
        (async function* () {
          yield { type: 'result', result: 'done', session_id: 's1', num_turns: 1 };
        })()
      );

      const adapter = await createAdapter();
      const result = await adapter.generateAndVerify({
        ticket: { ticketKey: 'TEST-1', content: 'test', path: '/tmp/t.md' },
        planArtifact: {
          plan: {
            action: 'feature', summary: 'test', steps: [{ description: 'step 1' }], estimatedComplexity: 'low',
            affectedFiles: [], affectedRepositories: [], risks: [],
          },
          action: 'feature', path: '/tmp/p.json',
        },
        options: { trackerName: 'jira', repoDir: '/repo' },
        verificationScripts: [],
        repoFiles: [],
        repoName: 'repo',
        trackedFilePaths: [],
      });

      expect(result.modelsUsed).toEqual([expect.any(String)]);
    });
  });

  describe('plan problem reports', () => {
    const resultOnly = (result = 'done') => (async function* () {
      yield { type: 'result', result, session_id: 's1', num_turns: 1 } as never;
    })();

    const run = async (repoFiles: string[] = []) => {
      const adapter = await createAdapter();
      return adapter.generateAndVerify({
        ticket: { ticketKey: 'TEST-1', content: 'test', path: '/tmp/t.md' },
        planArtifact: {
          plan: {
            action: 'feature', summary: 'test', steps: [{ description: 'step 1' }, { description: 'step 2' }], estimatedComplexity: 'low',
            affectedFiles: [], affectedRepositories: [], risks: [],
          },
          action: 'feature',
          path: '/tmp/p.json',
        },
        options: { trackerName: 'jira', repoDir: '/repo' },
        verificationScripts: [],
        repoFiles,
        repoName: 'repo',
        trackedFilePaths: repoFiles,
      } as never);
    };

    beforeEach(() => {
      jest.spyOn(console, 'log').mockImplementation(() => {});
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('returns no reports when the agent reports nothing', async () => {
      mockSpawnCli.mockImplementation(() => resultOnly());

      const result = await run();

      expect(result.planProblems).toEqual([]);
    });

    it('records a report from the initial pass result', async () => {
      mockSpawnCli.mockImplementation(() => resultOnly('PLAN-PROBLEM: 1 | wrong path | used src/b.ts'));

      const result = await run();

      expect(result.planProblems).toEqual([{ step: 1, reason: 'wrong path', instead: 'used src/b.ts' }]);
    });

    it('records a report from a continuation pass', async () => {
      mockSpawnCli
        .mockImplementationOnce(() => resultOnly())
        .mockImplementationOnce(() => resultOnly('PLAN-PROBLEM: 2 | stale | skipped\nNO-CHANGE: src/app.ts'))
        .mockImplementation(() => resultOnly());

      const result = await run(['repo/src/app.ts']);

      expect(result.planProblems).toEqual([{ step: 2, reason: 'stale', instead: 'skipped' }]);
    });

    it('records a report from a verification fix pass', async () => {
      mockRunProgrammaticVerification.mockResolvedValue([
        { id: 'test', command: 'yarn test', policy: 'enforced', status: 'failed', output: 'boom' },
      ] as never);
      mockSpawnCli
        .mockImplementationOnce(() => resultOnly())
        .mockImplementationOnce(() => resultOnly('PLAN-PROBLEM: 1 | fix reason | fix instead'))
        .mockImplementation(() => resultOnly());

      const result = await run();

      expect(result.planProblems).toEqual([{ step: 1, reason: 'fix reason', instead: 'fix instead' }]);
    });

    it('keeps the first report when a later pass reports the same step', async () => {
      mockSpawnCli
        .mockImplementationOnce(() => resultOnly('PLAN-PROBLEM: 1 | first | one'))
        .mockImplementationOnce(() => resultOnly('PLAN-PROBLEM: 1 | second | two\nNO-CHANGE: src/app.ts'))
        .mockImplementation(() => resultOnly());

      const result = await run(['repo/src/app.ts']);

      expect(result.planProblems).toEqual([{ step: 1, reason: 'first', instead: 'one' }]);
    });

    it('drops a step number above the plan step count', async () => {
      mockSpawnCli.mockImplementation(() => resultOnly('PLAN-PROBLEM: 3 | a | b'));

      const result = await run();

      expect(result.planProblems).toEqual([]);
    });
  });

  describe('finalMessage', () => {
    const resultEvent = (result: string) => (async function* () {
      yield { type: 'result', result, session_id: 's1', num_turns: 1 } as never;
    })();

    const writeThenResult = (result: string) => (async function* () {
      yield {
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id: 't1', name: 'Write', input: { file_path: '/repo/src/app.ts' } }] },
      } as never;
      yield { type: 'result', result, session_id: 's1', num_turns: 1 } as never;
    })();

    const run = async (repoFiles: string[] = []) => {
      const adapter = await createAdapter();
      return adapter.generateAndVerify({
        ticket: { ticketKey: 'TEST-1', content: 'test', path: '/tmp/t.md' },
        planArtifact: {
          plan: {
            action: 'feature', summary: 'test', steps: [{ description: 'step 1' }], estimatedComplexity: 'low',
            affectedFiles: [], affectedRepositories: [], risks: [],
          },
          action: 'feature',
          path: '/tmp/p.json',
        },
        options: { trackerName: 'jira', repoDir: '/repo' },
        verificationScripts: [],
        repoFiles,
        repoName: 'repo',
        trackedFilePaths: repoFiles,
      } as never);
    };

    beforeEach(() => {
      jest.spyOn(console, 'log').mockImplementation(() => {});
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('returns the trimmed final result text as finalMessage', async () => {
      mockSpawnCli.mockImplementation(() => resultEvent('  Done: step 3 fixed  \n'));

      const result = await run();

      expect(mockSpawnCli).toHaveBeenCalledTimes(1);
      expect(mockSpawnCli.mock.calls[0][1]).toBe('/repo');
      expect(result.finalMessage).toBe('Done: step 3 fixed');
    });

    it('returns the last continuation pass text as finalMessage', async () => {
      mockSpawnCli
        .mockImplementationOnce(() => resultEvent('first'))
        .mockImplementationOnce(() => writeThenResult('second'))
        .mockImplementation(() => resultEvent('unexpected'));

      const result = await run(['repo/src/app.ts']);

      expect(mockSpawnCli).toHaveBeenCalledTimes(2);
      expect(mockSpawnCli.mock.calls[1][1]).toBe('/repo');
      expect(result.finalMessage).toBe('second');
      expect(result.passCount).toBe(1);
    });

    it('keeps the earlier pass text when a later continuation pass returns only whitespace', async () => {
      mockSpawnCli
        .mockImplementationOnce(() => resultEvent('first'))
        .mockImplementationOnce(() => writeThenResult('  \n'))
        .mockImplementation(() => resultEvent(''));

      const result = await run(['repo/src/app.ts']);

      expect(mockSpawnCli.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(mockSpawnCli.mock.calls[1][1]).toBe('/repo');
      expect(result.finalMessage).toBe('first');
    });

    it('keeps the loop text when the verification fix pass returns only whitespace', async () => {
      mockRunProgrammaticVerification
        .mockResolvedValueOnce([
          { id: 'test', command: 'yarn test', policy: 'enforced', status: 'failed', output: 'boom' },
        ] as never)
        .mockResolvedValue([
          { id: 'test', command: 'yarn test', policy: 'enforced', status: 'passed', output: '' },
        ] as never);
      mockSpawnCli
        .mockImplementationOnce(() => resultEvent('done'))
        .mockImplementationOnce(() => writeThenResult('   '));

      const result = await run();

      expect(mockSpawnCli.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(mockSpawnCli.mock.calls[1][1]).toBe('/repo');
      expect(result.finalMessage).toBe('done');
    });

    it('omits finalMessage when the run produced no text', async () => {
      mockSpawnCli.mockImplementation(() => resultEvent('   '));

      const result = await run();

      expect(mockSpawnCli).toHaveBeenCalledTimes(1);
      expect(mockSpawnCli.mock.calls[0][1]).toBe('/repo');
      expect('finalMessage' in result).toBe(false);
    });

    it('returns the verification fix pass text when it ran last', async () => {
      mockRunProgrammaticVerification
        .mockResolvedValueOnce([
          { id: 'test', command: 'yarn test', policy: 'enforced', status: 'failed', output: 'boom' },
        ] as never)
        .mockResolvedValue([
          { id: 'test', command: 'yarn test', policy: 'enforced', status: 'passed', output: '' },
        ] as never);
      mockSpawnCli
        .mockImplementationOnce(() => resultEvent('initial'))
        .mockImplementationOnce(() => writeThenResult('fixed it'));

      const result = await run();

      expect(mockSpawnCli).toHaveBeenCalledTimes(2);
      expect(mockSpawnCli.mock.calls[1][1]).toBe('/repo');
      expect(result.finalMessage).toBe('fixed it');
    });
  });

  describe('verification pass numbering', () => {
    const yieldCliResult = () =>
      (async function* () {
        yield { type: 'result', result: 'done', session_id: 's1', num_turns: 1, total_cost_usd: 0.01 };
      })();

    const createNumberingParams = () => ({
      ticket: { ticketKey: 'TEST-1', content: 'test', path: '/tmp/t.md' },
      planArtifact: {
        plan: {
          action: 'feature' as const, summary: 'test', steps: [{ description: 'step 1' }],
          estimatedComplexity: 'low' as const, affectedFiles: [], affectedRepositories: [], risks: [],
        },
        action: 'feature' as const, path: '/tmp/p.json',
      },
      options: { trackerName: 'jira' as const, repoDir: '/repo' },
      verificationScripts: [],
      repoFiles: [],
      repoName: 'repo',
      trackedFilePaths: [],
    });

    it('seeds the verification header from verificationPassOffset', async () => {
      mockSpawnCli.mockReturnValue(yieldCliResult());
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

      const adapter = await createAdapter();
      const result = await adapter.generateAndVerify({ ...createNumberingParams(), verificationPassOffset: 2 });

      const logged = logSpy.mock.calls.map(call => String(call[0])).join('\n');
      logSpy.mockRestore();
      expect(logged).toContain('Running verification (pass 3)');
      expect(result.verificationPassCount).toBe(1);
    });

    it('defaults to pass 1 when no verificationPassOffset is provided', async () => {
      mockSpawnCli.mockReturnValue(yieldCliResult());
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

      const adapter = await createAdapter();
      const result = await adapter.generateAndVerify(createNumberingParams());

      const logged = logSpy.mock.calls.map(call => String(call[0])).join('\n');
      logSpy.mockRestore();
      expect(logged).toContain('Running verification (pass 1)');
      expect(result.verificationPassCount).toBe(1);
    });
  });

  describe('style check after verification policy steps', () => {
    const passingScript = {
      id: 'lint', name: 'Lint', command: 'true', policy: 'enforced' as const, aliases: [],
    };
    const failingScript = { ...passingScript, command: 'false' };
    const styleFail = {
      id: 'wf-style', command: 'wf style check', policy: 'enforced' as const,
      status: 'failed' as const, output: 'a.ts:1 no-nested-ternary bad',
    };
    const styleSkipped = { ...styleFail, status: 'skipped' as const };
    const evaluate = (adapter: unknown, scripts: unknown[]) =>
      (adapter as any).evaluateVerificationPass(scripts, os.tmpdir(), 1);

    beforeEach(() => {
      mockRunProgrammaticVerification.mockImplementation(
        jest.requireActual<typeof import('./verification-report')>('./verification-report').runProgrammaticVerification,
      );
      jest.spyOn(console, 'log').mockImplementation(() => {});
    });

    it('runs once after every policy step passed and passes the repo directory and config', async () => {
      const styleCheck = { enabled: true, maxFunctionLines: 30 };
      mockRunStyleCheck.mockResolvedValue(styleSkipped);
      const adapter = await createAdapter({ 'stages.implement.styleCheck': styleCheck });
      const result = await evaluate(adapter, [passingScript]);
      expect(mockRunStyleCheck).toHaveBeenCalledTimes(1);
      expect(mockRunStyleCheck.mock.calls[0][0]).toMatchObject({ repoDir: os.tmpdir(), config: styleCheck });
      expect(result.outcomes.map((outcome: { id: string }) => outcome.id)).toEqual(['lint', 'wf-style']);
      expect(result.outcomes.find((outcome: { id: string }) => outcome.id === 'lint')?.status).toBe('passed');
    });

    it('does not run when a policy step failed', async () => {
      const adapter = await createAdapter({ 'stages.implement.styleCheck': { enabled: true } });
      const result = await evaluate(adapter, [failingScript]);
      expect(result.outcomes.find((outcome: { id: string }) => outcome.id === 'lint')?.status).toBe('failed');
      expect(mockRunStyleCheck).not.toHaveBeenCalled();
      expect(result.outcomes.map((outcome: { id: string }) => outcome.id)).toEqual(['lint']);
    });

    it.each([
      ['unset', undefined],
      ['set without enabled', { maxFunctionLines: 30 }],
      ['disabled', { enabled: false }],
    ])('does not run when styleCheck is %s', async (_label, styleCheck) => {
      const adapter = await createAdapter({ 'stages.implement.styleCheck': styleCheck });
      const result = await evaluate(adapter, [passingScript]);
      expect(mockRunStyleCheck).not.toHaveBeenCalled();
      expect(result.outcomes.map((outcome: { id: string }) => outcome.id)).toEqual(['lint']);
    });

    it('sends a failed style outcome back as a code failure for a fix round', async () => {
      mockRunStyleCheck.mockResolvedValue(styleFail);
      const adapter = await createAdapter({ 'stages.implement.styleCheck': { enabled: true } });
      const result = await evaluate(adapter, [passingScript]);
      expect(result.codeFailures).toEqual([styleFail]);
    });

    it('does not raise a fix round for a skipped style outcome', async () => {
      mockRunStyleCheck.mockResolvedValue(styleSkipped);
      const adapter = await createAdapter({ 'stages.implement.styleCheck': { enabled: true } });
      const result = await evaluate(adapter, [passingScript]);
      expect(result.codeFailures).toEqual([]);
    });
    describe('stall progress in findings', () => {
      const createFixState = (overrides: Record<string, unknown>) => ({
        outcomes: [], codeFailures: [styleFail], sessionId: 's1',
        failureHistory: {}, stalled: 0, readOnly: 0, passNumber: 1,
        exhausted: false, changeTracker: createStallTracker({ window: DEFAULT_STALL_WINDOW }), ...overrides,
      });
      const styleCheck = { enabled: true };
      const findingsFail = (findingCount: number) => ({ ...styleFail, findingCount });

      it.each([
        ['cut the findings from 20 to 3', { 'wf-style': 20 }, 3, 0, { 'wf-style': 3 }, false],
        ['reached a set never seen even when its count is higher', { lint: 1 }, 15, 0, { lint: 1, 'wf-style': 15 }, false],
        ['did not lower the findings of a known set', { 'wf-style': 3 }, 3, -1, { 'wf-style': 3 }, true],
        ['went back to a known set after another one', { lint: 1, 'wf-style': 15 }, 15, -1, { lint: 1, 'wf-style': 15 }, true],
      ])('a round that %s', async (_label, failureHistory, findingCount, stalled, expectedHistory, exhausted) => {
        mockRunStyleCheck.mockResolvedValue(findingsFail(findingCount));
        const adapter = await createAdapter({ 'stages.implement.styleCheck': styleCheck });
        const state = createFixState({ failureHistory, stalled: 1 });
        await (adapter as any).applySuccessfulFix([passingScript], os.tmpdir(), state);
        expect(state.stalled).toBe(stalled);
        expect(state.failureHistory).toEqual(expectedHistory);
        expect(state.exhausted).toBe(exhausted);
        expect(mockRunStyleCheck).toHaveBeenCalledTimes(1);
        expect(mockRunStyleCheck.mock.calls[0][0]).toMatchObject({ repoDir: os.tmpdir(), config: styleCheck });
      });
    });
  });

  describe('verification-fix change-signature stall', () => {
    const lintScript = {
      id: 'lint', name: 'Lint', command: 'lint', policy: 'enforced' as const, aliases: [],
    };
    const failingOutcome = (findingCount: number) => [{
      id: 'lint', command: 'lint', policy: 'enforced' as const,
      status: 'failed' as const, output: 'a.ts:1 bad', findingCount,
    }];
    const mockPresenter = {
      agentLine: jest.fn(), accent: jest.fn(), section: jest.fn(), note: jest.fn(),
      progress: jest.fn(), printValue: jest.fn(), blank: jest.fn(), outcome: jest.fn(),
    };
    const noteMessages = (): string[] => mockPresenter.note.mock.calls.map(call => String(call[1]));

    const setup = async (decreasingFindingCounts: number[] = [], configOverrides: Record<string, unknown> = {}) => {
      mockRunProgrammaticVerification.mockResolvedValue(failingOutcome(5));
      for (const count of decreasingFindingCounts) {
        mockRunProgrammaticVerification.mockResolvedValueOnce(failingOutcome(count));
      }
      const adapter = new ClaudeCliAdapter(
        createMockConfigService(configOverrides) as unknown as ConfigService,
        mockPresenter as unknown as CliPresenter,
      );
      const state = await (adapter as any).initVerificationFixState(
        { verificationScripts: [lintScript], repoDir: os.tmpdir() }, 's1',
      );
      const applyFix = (getChangeSignature?: () => Promise<string>) =>
        (adapter as any).applySuccessfulFix([lintScript], os.tmpdir(), state, getChangeSignature);
      return { state, applyFix };
    };

    afterEach(() => jest.restoreAllMocks());

    it('exhausts the loop when the change signature repeats', async () => {
      const getChangeSignature = jest.fn().mockResolvedValue('sig-a');
      const { state, applyFix } = await setup();

      await applyFix(getChangeSignature);
      expect(state.exhausted).toBe(false);
      await applyFix(getChangeSignature);

      expect(state.exhausted).toBe(true);
      expect(noteMessages().some(message => message.includes('verification.stalled reason=identical-snapshot window=[')))
        .toBe(true);
      expect(getChangeSignature.mock.calls).toHaveLength(2);
    });

    it('keeps going when the change signature changes', async () => {
      const getChangeSignature = jest.fn()
        .mockResolvedValueOnce('sig-a').mockResolvedValueOnce('sig-b').mockResolvedValueOnce('sig-c');
      const { state, applyFix } = await setup([5, 4, 3, 2]);

      await applyFix(getChangeSignature);
      await applyFix(getChangeSignature);
      await applyFix(getChangeSignature);

      expect(state.exhausted).toBe(false);
      expect(noteMessages().some(message => message.includes('reason=identical-snapshot'))).toBe(false);
      expect(getChangeSignature.mock.calls).toHaveLength(3);
    });

    it("keeps today's behaviour when getChangeSignature is absent", async () => {
      const { state, applyFix } = await setup([], { 'stages.implement.stallThresholdForVerificationFix': 5 });

      await applyFix();
      await applyFix();
      await applyFix();

      expect(state.exhausted).toBe(false);
      expect(noteMessages().some(message => message.includes('verification.stalled'))).toBe(false);
    });

    it('ignores a flat failure count below the configured threshold when signatures change', async () => {
      const getChangeSignature = jest.fn()
        .mockResolvedValueOnce('sig-a').mockResolvedValueOnce('sig-b').mockResolvedValueOnce('sig-c');
      const { state, applyFix } = await setup([], { 'stages.implement.stallThresholdForVerificationFix': 5 });

      await applyFix(getChangeSignature);
      await applyFix(getChangeSignature);
      await applyFix(getChangeSignature);

      expect(state.exhausted).toBe(false);
      expect(noteMessages().some(message => message.includes('verification.stalled'))).toBe(false);
      expect(getChangeSignature.mock.calls).toHaveLength(3);
    });

    it('falls back when getChangeSignature rejects', async () => {
      const getChangeSignature = jest.fn().mockRejectedValue(new GitError('boom'));
      const { state, applyFix } = await setup();

      await applyFix(getChangeSignature);
      await applyFix(getChangeSignature);

      expect(state.exhausted).toBe(false);
      expect(noteMessages().some(message => message.includes('verification.change-signature.failed'))).toBe(true);
      expect(getChangeSignature.mock.calls).toHaveLength(2);
    });
  });

  describe('verification skip on unchanged signature', () => {
    const lintScript = {
      id: 'lint', name: 'Lint', command: 'lint', policy: 'enforced' as const, aliases: [],
    };
    const passedOutcome: VerificationOutcome = {
      id: 'lint', command: 'lint', policy: 'enforced' as const, status: 'passed' as const,
    };
    const mockPresenter = {
      agentLine: jest.fn(), accent: jest.fn(), section: jest.fn(), note: jest.fn(),
      progress: jest.fn(), printValue: jest.fn(), blank: jest.fn(), outcome: jest.fn(),
    };
    const noteMessages = (): string[] => mockPresenter.note.mock.calls.map(call => String(call[1]));

    afterEach(() => jest.restoreAllMocks());

    it('skips the second pass on an unchanged tree', async () => {
      const getChangeSignature = jest.fn().mockResolvedValue('sig-a');
      const cache = createVerificationSkipCache({ getChangeSignature });
      mockRunProgrammaticVerification.mockResolvedValue([passedOutcome]);
      const adapter = new ClaudeCliAdapter(
        createMockConfigService() as unknown as ConfigService,
        mockPresenter as unknown as CliPresenter,
      );

      const p = {
        verificationScripts: [lintScript],
        repoDir: os.tmpdir(),
        verificationSkipCache: cache,
      };
      const state = await (adapter as any).initVerificationFixState(p, 's1');
      await (adapter as any).applySuccessfulFix([lintScript], os.tmpdir(), state, undefined, cache);
      mockRunProgrammaticVerification.mockClear();
      getChangeSignature.mockClear();

      await (adapter as any).applySuccessfulFix([lintScript], os.tmpdir(), state, undefined, cache);

      expect(mockRunProgrammaticVerification.mock.calls).toHaveLength(0);
      expect(noteMessages().some(message => message.includes('verification.skipped reason=unchanged-signature pass=2')))
        .toBe(true);
      expect(getChangeSignature.mock.calls).toHaveLength(1);
    });

    it('runs again when the tree changed', async () => {
      const getChangeSignature = jest.fn()
        .mockResolvedValueOnce('sig-a')
        .mockResolvedValueOnce('sig-b')
        .mockResolvedValueOnce('sig-b')
        .mockResolvedValueOnce('sig-c');
      const cache = createVerificationSkipCache({ getChangeSignature });
      mockRunProgrammaticVerification.mockResolvedValue([passedOutcome]);
      const adapter = new ClaudeCliAdapter(
        createMockConfigService() as unknown as ConfigService,
        mockPresenter as unknown as CliPresenter,
      );

      const p = {
        verificationScripts: [lintScript],
        repoDir: os.tmpdir(),
        verificationSkipCache: cache,
      };
      const state = await (adapter as any).initVerificationFixState(p, 's1');
      await (adapter as any).applySuccessfulFix([lintScript], os.tmpdir(), state, undefined, cache);
      mockRunProgrammaticVerification.mockClear();
      getChangeSignature.mockClear();

      await (adapter as any).applySuccessfulFix([lintScript], os.tmpdir(), state, undefined, cache);

      expect(mockRunProgrammaticVerification.mock.calls).toHaveLength(1);
      expect(getChangeSignature.mock.calls).toHaveLength(2);
    });

    it('runs again after a failed pass', async () => {
      const getChangeSignature = jest.fn().mockResolvedValue('sig-a');
      const cache = createVerificationSkipCache({ getChangeSignature });
      const failedOutcome: VerificationOutcome = {
        id: 'lint', command: 'lint', policy: 'enforced' as const, status: 'failed' as const,
      };
      mockRunProgrammaticVerification.mockResolvedValueOnce([failedOutcome])
        .mockResolvedValueOnce([passedOutcome])
        .mockResolvedValueOnce([passedOutcome]);
      const adapter = new ClaudeCliAdapter(
        createMockConfigService() as unknown as ConfigService,
        mockPresenter as unknown as CliPresenter,
      );

      const p = {
        verificationScripts: [lintScript],
        repoDir: os.tmpdir(),
        verificationSkipCache: cache,
      };
      const state = await (adapter as any).initVerificationFixState(p, 's1');
      await (adapter as any).applySuccessfulFix([lintScript], os.tmpdir(), state, undefined, cache);
      mockRunProgrammaticVerification.mockClear();
      getChangeSignature.mockClear();

      await (adapter as any).applySuccessfulFix([lintScript], os.tmpdir(), state, undefined, cache);

      expect(mockRunProgrammaticVerification.mock.calls).toHaveLength(0);
      expect(getChangeSignature.mock.calls).toHaveLength(1);
    });

    it('behaves as today without a cache', async () => {
      const getChangeSignature = jest.fn().mockResolvedValue('sig-a');
      mockRunProgrammaticVerification.mockResolvedValue([passedOutcome]);
      const adapter = new ClaudeCliAdapter(
        createMockConfigService() as unknown as ConfigService,
        mockPresenter as unknown as CliPresenter,
      );

      const p = {
        verificationScripts: [lintScript],
        repoDir: os.tmpdir(),
      };
      const state = await (adapter as any).initVerificationFixState(p, 's1');
      await (adapter as any).applySuccessfulFix([lintScript], os.tmpdir(), state, undefined, undefined);
      mockRunProgrammaticVerification.mockClear();

      await (adapter as any).applySuccessfulFix([lintScript], os.tmpdir(), state, undefined, undefined);

      expect(mockRunProgrammaticVerification.mock.calls).toHaveLength(1);
      expect(getChangeSignature.mock.calls).toHaveLength(0);
    });

    it('calls onVerificationStart on each pass even when the skip cache reuses', async () => {
      const getChangeSignature = jest.fn().mockResolvedValue('sig-a');
      const cache = createVerificationSkipCache({ getChangeSignature });
      const onVerificationStart = jest.fn();
      mockRunProgrammaticVerification.mockResolvedValue([passedOutcome]);
      const adapter = new ClaudeCliAdapter(
        createMockConfigService() as unknown as ConfigService,
        mockPresenter as unknown as CliPresenter,
      );

      const p = {
        verificationScripts: [lintScript],
        repoDir: os.tmpdir(),
        verificationSkipCache: cache,
        onVerificationStart,
      };
      const state = await (adapter as any).initVerificationFixState(p, 's1');

      await (adapter as any).applySuccessfulFix(
        [lintScript], os.tmpdir(), state, undefined, cache, onVerificationStart,
      );

      expect(onVerificationStart.mock.calls.length).toBe(2);
      expect(onVerificationStart.mock.invocationCallOrder[0])
        .toBeLessThan(mockRunProgrammaticVerification.mock.invocationCallOrder[0]);
      expect(mockRunProgrammaticVerification.mock.calls).toHaveLength(1);
    });

    it('behaves as today without onVerificationStart', async () => {
      const getChangeSignature = jest.fn().mockResolvedValue('sig-a');
      mockRunProgrammaticVerification.mockResolvedValue([passedOutcome]);
      const adapter = new ClaudeCliAdapter(
        createMockConfigService() as unknown as ConfigService,
        mockPresenter as unknown as CliPresenter,
      );

      const p = {
        verificationScripts: [lintScript],
        repoDir: os.tmpdir(),
      };
      const state = await (adapter as any).initVerificationFixState(p, 's1');
      await (adapter as any).applySuccessfulFix([lintScript], os.tmpdir(), state, undefined, undefined);
      mockRunProgrammaticVerification.mockClear();

      await (adapter as any).applySuccessfulFix([lintScript], os.tmpdir(), state, undefined, undefined);

      expect(mockRunProgrammaticVerification.mock.calls).toHaveLength(1);
    });

    it('calls onVerificationStart from initVerificationFixState before verification', async () => {
      const onVerificationStart = jest.fn();
      mockRunProgrammaticVerification.mockResolvedValue([passedOutcome]);
      const adapter = new ClaudeCliAdapter(
        createMockConfigService() as unknown as ConfigService,
        mockPresenter as unknown as CliPresenter,
      );

      const p = {
        verificationScripts: [lintScript],
        repoDir: os.tmpdir(),
        onVerificationStart,
      };
      await (adapter as any).initVerificationFixState(p, 's1');

      expect(onVerificationStart.mock.calls.length).toBeGreaterThan(0);
      expect(onVerificationStart.mock.invocationCallOrder[0]).toBeLessThan(
        mockRunProgrammaticVerification.mock.invocationCallOrder[0],
      );
    });

    it('buildCliSessionParams carries onVerificationStart into the session params', async () => {
      const onVerificationStart = jest.fn();
      const adapter = new ClaudeCliAdapter(
        createMockConfigService() as unknown as ConfigService,
        mockPresenter as unknown as CliPresenter,
      );
      const params = {
        ticket: { ticketKey: 'TEST-1', content: 'test', path: '/tmp/t.md' },
        planArtifact: {
          plan: {
            action: 'feature',
            summary: 'test',
            steps: [{ description: 'step 1' }],
            estimatedComplexity: 'low',
            affectedFiles: [],
            affectedRepositories: [],
            risks: [],
          },
          action: 'feature',
          path: '/tmp/p.json',
        },
        options: { trackerName: 'jira', repoDir: os.tmpdir() },
        verificationScripts: [],
        repoFiles: [],
        repoName: 'repo',
        trackedFilePaths: [],
        conventionsSection: 'Repository conventions (repo):\n- Formatter: prettier (semi: false)',
        onVerificationStart,
      };

      const result = await (adapter as any).buildCliSessionParams(params);

      expect(result.onVerificationStart).toBe(onVerificationStart);
      expect(onVerificationStart.mock.calls).toHaveLength(0);
    });
  });
});
