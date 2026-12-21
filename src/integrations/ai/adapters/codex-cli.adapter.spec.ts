import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createTempDir } from '../../../common/testing/temp-dir';
import { CodexCliAdapter } from './codex-cli.adapter';
import type { VerificationOutcome } from '../../../common/types/agent.schema';
import { STALL_THRESHOLD, runProgrammaticVerification } from './verification-report';
import { runStyleCheck } from '../../../common/style-check/style-check-runner';
import { GitError } from '../../../common/errors/app.error';
import { createStallTracker, DEFAULT_STALL_WINDOW } from '../../../common/stall/stall-tracker';
import { createVerificationSkipCache } from './verification-skip/verification-skip';
import * as codexRunner from './codex-cli-runner';
import { CliPresenter } from '../../../common/presentation/cli-presenter.service';
import * as skillContent from '../../../skills/skill-content';

jest.mock('./codex-cli-runner');
jest.mock('./bash-file-changes', () => ({
  ...jest.requireActual<typeof import('./bash-file-changes')>('./bash-file-changes'),
  trySnapshotChangedFiles: jest.fn(),
  diffSnapshots: jest.fn(jest.requireActual<typeof import('./bash-file-changes')>('./bash-file-changes').diffSnapshots),
}));
jest.mock('./verification-report', () => ({
  ...jest.requireActual<typeof import('./verification-report')>('./verification-report'),
  runProgrammaticVerification: jest.fn(),
}));
jest.mock('./shared-routing', () => {
  const actual = jest.requireActual<typeof import('./shared-routing')>('./shared-routing');
  return {
    ...actual,
    discoverChangedFiles: jest.fn().mockResolvedValue(new Set<string>()),
  };
});

jest.mock('../../../common/style-check/style-check-runner');
const mockRunStyleCheck = runStyleCheck as jest.MockedFunction<typeof runStyleCheck>;
const defaultStyleOutcome = {
  id: 'wf-style', command: 'wf style check', policy: 'enforced' as const, status: 'skipped' as const,
};

const mockAssertCodexCliAvailable = codexRunner.assertCodexCliAvailable as jest.MockedFunction<
  typeof codexRunner.assertCodexCliAvailable
>;
const mockBuildCodexCliArgs = codexRunner.buildCodexCliArgs as jest.MockedFunction<
  typeof codexRunner.buildCodexCliArgs
>;
const mockRunProgrammaticVerification = runProgrammaticVerification as jest.MockedFunction<
  typeof runProgrammaticVerification
>;
const mockSpawnCodex = codexRunner.spawnCodex as jest.MockedFunction<typeof codexRunner.spawnCodex>;
const mockFileChanges = jest.requireMock<{
  trySnapshotChangedFiles: jest.Mock;
  diffSnapshots: jest.Mock;
}>('./bash-file-changes');

const createMockConfigService = (overrides: Record<string, unknown> = {}): Pick<ConfigService, 'get'> => ({
  get: jest.fn((key: string, fallback?: unknown) => (key in overrides ? overrides[key] : fallback)),
});

const mockPresenter = {
  agentLine: jest.fn(), accent: jest.fn(), section: jest.fn(), note: jest.fn(),
  progress: jest.fn(), printValue: jest.fn(), blank: jest.fn(),
};

const createAdapter = async (overrides: Record<string, unknown> = {}): Promise<CodexCliAdapter> => {
  const module = await Test.createTestingModule({
    providers: [CodexCliAdapter, { provide: ConfigService, useValue: createMockConfigService(overrides) }],
  }).compile();
  return module.get(CodexCliAdapter);
};

describe('CodexCliAdapter', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockFileChanges.trySnapshotChangedFiles.mockReturnValue(new Map());
    mockRunStyleCheck.mockResolvedValue(defaultStyleOutcome);
    mockRunProgrammaticVerification.mockImplementation(
      jest.requireActual<typeof import('./verification-report')>('./verification-report').runProgrammaticVerification,
    );
    mockAssertCodexCliAvailable.mockImplementation(() => undefined);
    mockBuildCodexCliArgs.mockImplementation(() => ['codex', 'exec', '--json']);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('passes repo conventions into the initial prompt', async () => {
    mockSpawnCodex.mockReturnValue(
      (async function* () {
        yield {
          type: 'result',
          result: 'done',
          session_id: 'codex-session',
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

    expect(mockBuildCodexCliArgs).toHaveBeenCalledTimes(1);
    expect(mockBuildCodexCliArgs.mock.calls[0][0].prompt).toContain('Repository conventions (repo):');
    expect(mockBuildCodexCliArgs.mock.calls[0][0].prompt).toContain('Formatter: prettier');
  });

  it('builds the initial prompt when the plan carries object risks', async () => {
    mockSpawnCodex.mockReturnValue(
      (async function* () {
        yield { type: 'result', result: 'done', session_id: 'codex-session', num_turns: 1, total_cost_usd: 0.01 };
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
    });

    expect(mockBuildCodexCliArgs).toHaveBeenCalledTimes(1);
    expect(mockBuildCodexCliArgs.mock.calls[0][0].prompt).toContain('conventions');
  });

  const createBaseParams = () => ({
    ticket: { ticketKey: 'TEST-1', content: 'test', path: '/tmp/t.md' },
    planArtifact: {
      plan: {
        action: 'feature' as const, summary: 'test', steps: [{ description: 'step 1' }],
        estimatedComplexity: 'low' as const, affectedFiles: [], affectedRepositories: [], risks: [],
      },
      action: 'feature' as const, path: '/tmp/p.json',
    },
    options: { trackerName: 'jira' as const, repoDir: '/repo' },
    verificationScripts: [] as never[],
    repoFiles: [] as string[],
    repoName: 'repo',
    trackedFilePaths: [] as string[],
  });

  const yieldCodexResult = () =>
    (async function* () {
      yield { type: 'thread.started', thread_id: 'thread-abc' };
      yield { type: 'result', result: 'done', session_id: 'codex-session', num_turns: 1 };
    })();

  it('prints stream output through the presenter passed as the second constructor argument', async () => {
    mockSpawnCodex.mockReturnValue(yieldCodexResult());
    const adapter = new CodexCliAdapter(
      createMockConfigService() as ConfigService, mockPresenter as unknown as CliPresenter,
    );

    await adapter.generateAndVerify(createBaseParams());

    expect(mockPresenter.agentLine.mock.calls).toEqual([['codex-cli', 'Provider session: thread-abc', 'muted']]);
    expect(mockPresenter.accent.mock.calls.map(call => call[0])).toContain(
      '\n  [codex-cli] Running Codex CLI agent in /repo...',
    );
    expect(mockPresenter.section.mock.calls).toEqual([['\n  Running verification (pass 1)...']]);
  });

  it.each(['command_execution', 'file_change'])('shows file diffs after %s completes', async type => {
    const before = new Map([['file.txt', 'before\n']]);
    const after = new Map([['file.txt', 'after\n']]);
    mockFileChanges.trySnapshotChangedFiles.mockReturnValueOnce(before).mockReturnValueOnce(after);
    mockSpawnCodex.mockReturnValue((async function* () {
      yield { type: 'item.completed', item: { type } };
    })());
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

    const adapter = await createAdapter();
    await adapter.generateAndVerify(createBaseParams());

    expect(mockFileChanges.trySnapshotChangedFiles).toHaveBeenCalledTimes(2);
    expect(mockFileChanges.trySnapshotChangedFiles.mock.calls).toEqual([
      ['/repo', 'codex-cli', expect.any(CliPresenter)], ['/repo', 'codex-cli', expect.any(CliPresenter)],
    ]);
    expect(mockFileChanges.diffSnapshots).toHaveBeenCalledTimes(1);
    expect(mockFileChanges.diffSnapshots.mock.calls[0][0]).toEqual({
      before, after, readHead: expect.any(Function),
    });
    expect(logSpy.mock.calls.flat().join('\n')).toContain('File updated: file.txt');
    expect(logSpy.mock.calls.flat().join('\n')).toContain('- before');
    expect(logSpy.mock.calls.flat().join('\n')).toContain('+ after');
  });

  it('does not log a file change when snapshots match', async () => {
    const snapshot = new Map([['file.txt', 'same']]);
    mockFileChanges.trySnapshotChangedFiles.mockReturnValue(snapshot);
    mockSpawnCodex.mockReturnValue((async function* () {
      yield { type: 'item.completed', item: { type: 'command_execution' } };
    })());
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    await (await createAdapter()).generateAndVerify(createBaseParams());
    expect(mockFileChanges.trySnapshotChangedFiles).toHaveBeenCalledTimes(2);
    expect(mockFileChanges.trySnapshotChangedFiles.mock.calls).toEqual([
      ['/repo', 'codex-cli', expect.any(CliPresenter)], ['/repo', 'codex-cli', expect.any(CliPresenter)],
    ]);
    expect(mockFileChanges.diffSnapshots).toHaveBeenCalledTimes(1);
    expect(mockFileChanges.diffSnapshots.mock.calls[0][0]).toEqual({
      before: snapshot, after: snapshot, readHead: expect.any(Function),
    });
    expect(logSpy.mock.calls.flat().join('\n')).not.toContain('File updated:');
  });

  it.each([0, 1])('continues and disables snapshots when snapshot %i fails', async failureIndex => {
    const actual = jest.requireActual<typeof import('./bash-file-changes')>('./bash-file-changes');
    mockFileChanges.trySnapshotChangedFiles.mockImplementation((repoDir: string, label: string) => {
      if (mockFileChanges.trySnapshotChangedFiles.mock.calls.length === failureIndex + 1)
        return actual.trySnapshotChangedFiles(repoDir, label);
      return new Map();
    });
    mockSpawnCodex.mockReturnValue((async function* () {
      yield { type: 'item.completed', item: { type: 'command_execution' } };
      yield { type: 'item.completed', item: { type: 'file_change' } };
    })());
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const result = await (await createAdapter()).generateAndVerify(createBaseParams());
    expect(result.verificationPassCount).toBe(1);
    expect(mockFileChanges.trySnapshotChangedFiles).toHaveBeenCalledTimes(failureIndex + 1);
    expect(mockFileChanges.trySnapshotChangedFiles.mock.calls).toEqual(
      Array.from({ length: failureIndex + 1 }, () => ['/repo', 'codex-cli', expect.any(CliPresenter)]),
    );
    expect(mockFileChanges.diffSnapshots).not.toHaveBeenCalled();
    expect(logSpy.mock.calls.flat().join('\n')).toContain('Diff for shell edits unavailable:');
  });

  it('shows a real git diff after a streamed edit', async () => {
    const repoDir = createTempDir('codex-diff');
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repoDir, stdio: 'pipe' });
    try {
      git('init');
      git('config', 'user.email', 'test@test.com');
      git('config', 'user.name', 'Test');
      fs.writeFileSync(path.join(repoDir, 'file.txt'), 'before\n');
      git('add', 'file.txt');
      git('commit', '-m', 'init');
      const actual = jest.requireActual<typeof import('./bash-file-changes')>('./bash-file-changes');
      mockFileChanges.trySnapshotChangedFiles.mockImplementation(actual.trySnapshotChangedFiles);
      mockSpawnCodex.mockReturnValue((async function* () {
        fs.writeFileSync(path.join(repoDir, 'file.txt'), 'after\n');
        yield { type: 'item.completed', item: { type: 'command_execution' } };
      })());
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
      await (await createAdapter()).generateAndVerify({
        ...createBaseParams(), options: { trackerName: 'jira', repoDir },
      });
      expect(mockFileChanges.trySnapshotChangedFiles).toHaveBeenCalledTimes(2);
      expect(mockFileChanges.trySnapshotChangedFiles.mock.calls).toEqual([
        [repoDir, 'codex-cli', expect.any(CliPresenter)], [repoDir, 'codex-cli', expect.any(CliPresenter)],
      ]);
      expect(mockFileChanges.diffSnapshots).toHaveBeenCalledTimes(1);
      expect(mockFileChanges.diffSnapshots.mock.calls[0][0]).toEqual({
        before: new Map(), after: new Map([['file.txt', 'after\n']]), readHead: expect.any(Function),
      });
      const output = logSpy.mock.calls.flat().join('\n');
      expect(output).toContain('File updated: file.txt');
      expect(output).toContain('- before');
      expect(output).toContain('+ after');
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('uses a fresh fix baseline without re-verifying snapshot-only edits', async () => {
    const snapshots = [new Map(), new Map([['file.txt', 'initial']]), new Map([['file.txt', 'fixed']])];
    for (const snapshot of snapshots) mockFileChanges.trySnapshotChangedFiles.mockReturnValueOnce(snapshot);
    mockRunProgrammaticVerification.mockResolvedValue([
      { id: 'lint', command: 'yarn lint', policy: 'enforced', status: 'failed', output: 'lint error' },
    ] as never);
    mockSpawnCodex.mockImplementationOnce(() => (async function* () {
      yield { type: 'thread.started', thread_id: 'thread-1' };
    })()).mockImplementationOnce(() => (async function* () {
      yield { type: 'item.completed', item: { type: 'file_change' } };
    })());
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    await (await createAdapter({ 'stages.implement.stallThresholdForVerificationFix': 1 })).generateAndVerify({
      ...createBaseParams(),
      verificationScripts: [{ id: 'lint', name: 'lint', command: 'yarn lint', policy: 'enforced', aliases: [] }],
    });
    expect(mockFileChanges.trySnapshotChangedFiles).toHaveBeenCalledTimes(3);
    expect(mockFileChanges.trySnapshotChangedFiles.mock.calls).toEqual(Array.from({ length: 3 }, () => ['/repo', 'codex-cli', expect.any(CliPresenter)]));
    expect(mockFileChanges.diffSnapshots).toHaveBeenCalledTimes(1);
    expect(mockFileChanges.diffSnapshots.mock.calls[0][0]).toEqual({
      before: snapshots[1], after: snapshots[2], readHead: expect.any(Function),
    });
    expect(logSpy.mock.calls.flat().join('\n')).toContain('No files written during fix pass');
    expect(mockRunProgrammaticVerification).toHaveBeenCalledTimes(1);
    expect(mockRunProgrammaticVerification.mock.calls[0][1]).toBe('/repo');
  });

  it('seeds the verification header from verificationPassOffset', async () => {
    mockSpawnCodex.mockReturnValue(yieldCodexResult());
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

    const adapter = await createAdapter();
    const result = await adapter.generateAndVerify({ ...createBaseParams(), verificationPassOffset: 2 });

    const logged = logSpy.mock.calls.map(call => String(call[0])).join('\n');
    expect(logged).toContain('Running verification (pass 3)');
    expect(result.verificationPassCount).toBe(1);
  });

  it('defaults to pass 1 when no verificationPassOffset is provided', async () => {
    mockSpawnCodex.mockReturnValue(yieldCodexResult());
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

    const adapter = await createAdapter();
    const result = await adapter.generateAndVerify(createBaseParams());

    const logged = logSpy.mock.calls.map(call => String(call[0])).join('\n');
    expect(logged).toContain('Running verification (pass 1)');
    expect(result.verificationPassCount).toBe(1);
  });

  it('captures session ID from thread.started message', async () => {
    mockSpawnCodex.mockReturnValue(
      (async function* () {
        yield { type: 'thread.started', thread_id: 'thread-abc' };
        yield { type: 'result', result: 'done', session_id: 'codex-session', num_turns: 1 };
      })()
    );

    const adapter = await createAdapter();
    const result = await adapter.generateAndVerify(createBaseParams());
    expect(result.sessionId).toBe('thread-abc');
  });

  it('throws when the codex stream ends with a terminal error message', async () => {
    mockSpawnCodex.mockReturnValue(
      (async function* () {
        yield { type: 'thread.started', thread_id: 'thread-abc' };
        yield {
          type: 'error', subtype: 'no_progress', is_error: true,
          result: 'Codex CLI emitted 10 consecutive agent messages without running a command or editing files; aborted as stalled.',
        };
      })()
    );

    const adapter = await createAdapter();
    await expect(adapter.generateAndVerify(createBaseParams())).rejects.toMatchObject({
      message: expect.stringContaining('aborted as stalled'),
    });
  });

  it('logs command start and completion events', async () => {
    const consoleSpy = jest.spyOn(console, 'log').mockImplementation();
    mockSpawnCodex.mockReturnValue(
      (async function* () {
        yield { type: 'item.started', item: { type: 'command_execution', command: 'npm test' } };
        yield { type: 'item.completed', item: { type: 'command_execution', command: 'npm test', exit_code: 0 } };
        yield { type: 'result', result: 'done', session_id: 'codex-session', num_turns: 1 };
      })()
    );

    const adapter = await createAdapter();
    await adapter.generateAndVerify(createBaseParams());

    const logged = consoleSpy.mock.calls.map(c => c[0]);
    expect(logged.some((line: string) => line.includes('Running: npm test'))).toBe(true);
    expect(logged.some((line: string) => line.includes('Command completed: npm test'))).toBe(true);
  });

  it('truncates long command and agent text to 80 characters in progress output', async () => {
    mockSpawnCodex.mockReturnValue(
      (async function* () {
        yield { type: 'item.started', item: { type: 'command_execution', command: 'z'.repeat(100) } };
        yield { type: 'item.completed', item: { type: 'command_execution', command: 'z'.repeat(100), exit_code: 0 } };
        yield { type: 'item.completed', item: { type: 'agent_message', text: 'line one\nline two' } };
        yield { type: 'result', result: 'done', session_id: 'codex-session', num_turns: 1 };
      })()
    );

    const adapter = new CodexCliAdapter(
      createMockConfigService() as ConfigService, mockPresenter as unknown as CliPresenter,
    );
    await adapter.generateAndVerify(createBaseParams());

    const agentLineCalls = mockPresenter.agentLine.mock.calls;
    expect(agentLineCalls).toContainEqual(['codex-cli', `Running: ${'z'.repeat(77)}...`, 'accent']);
    expect(agentLineCalls).toContainEqual(['codex-cli', `Command completed: ${'z'.repeat(77)}...`, 'success']);
    expect(agentLineCalls).toContainEqual(['codex-cli', 'Agent: line one\\nline two', 'accent']);
  });

  it('tracks files from assistant tool_use blocks', async () => {
    jest.spyOn(console, 'log').mockImplementation();
    mockSpawnCodex.mockReturnValue(
      (async function* () {
        yield {
          type: 'assistant',
          message: {
            content: [
              { type: 'tool_use', name: 'Write', input: { file_path: '/repo/src/new.ts' } },
            ],
          },
        };
        yield { type: 'result', result: 'done', session_id: 'codex-session', num_turns: 1 };
      })()
    );

    const adapter = await createAdapter();
    await adapter.generateAndVerify(createBaseParams());

    const consoleSpy = jest.spyOn(console, 'log');
    const logged = consoleSpy.mock.calls.map(c => c[0]);
    expect(logged.some((line: string) => line.includes('File updated: src/new.ts'))).toBe(true);
  });

  it('tracks files from message files array', async () => {
    jest.spyOn(console, 'log').mockImplementation();
    const { discoverChangedFiles } = jest.requireMock<typeof import('./shared-routing')>('./shared-routing');
    mockSpawnCodex.mockReturnValue(
      (async function* () {
        yield { type: 'assistant', files: [{ filename: '/repo/package.json' }] };
        yield { type: 'result', result: 'done', session_id: 'codex-session', num_turns: 1 };
      })()
    );

    const adapter = await createAdapter();
    await adapter.generateAndVerify(createBaseParams());

    expect(discoverChangedFiles).toHaveBeenCalled();
    const touchedFiles = (discoverChangedFiles as jest.Mock).mock.calls[0][1] as Set<string>;
    expect(touchedFiles.has('package.json')).toBe(true);
  });

  it('logs system message summaries', async () => {
    const consoleSpy = jest.spyOn(console, 'log').mockImplementation();
    mockSpawnCodex.mockReturnValue(
      (async function* () {
        yield { type: 'system', summary: 'Codex initialized' };
        yield { type: 'result', result: 'done', session_id: 'codex-session', num_turns: 1 };
      })()
    );

    const adapter = await createAdapter();
    await adapter.generateAndVerify(createBaseParams());

    const logged = consoleSpy.mock.calls.map(c => c[0]);
    expect(logged.some((line: string) => line.includes('Codex initialized'))).toBe(true);
  });

  it('puts the plan steps, files to implement and verification commands in the implement prompt', async () => {
    mockSpawnCodex.mockReturnValue(yieldCodexResult());
    mockRunProgrammaticVerification.mockResolvedValue([
      { id: 'smoke', command: 'yarn test readme.spec.ts', policy: 'enforced', status: 'passed' },
    ]);
    const baseParams = createBaseParams();

    const adapter = await createAdapter();
    await adapter.generateAndVerify({
      ...baseParams,
      planArtifact: {
        ...baseParams.planArtifact,
        plan: { ...baseParams.planArtifact.plan, steps: [{ description: 'Append the marker line to README.md' }] },
      },
      repoFiles: ['README.md'],
      verificationScripts: [
        { id: 'smoke', name: 'smoke', command: 'yarn test readme.spec.ts', policy: 'enforced', aliases: [] },
      ],
    });

    expect(mockBuildCodexCliArgs).toHaveBeenCalledTimes(1);
    const { prompt } = mockBuildCodexCliArgs.mock.calls[0][0];
    expect(prompt).toContain('Plan steps:');
    expect(prompt).toContain('Append the marker line to README.md');
    expect(prompt).toContain('Files to implement:');
    expect(prompt).toMatch(/Files to implement:\n\s*- README\.md/);
    expect(prompt).toContain('yarn test readme.spec.ts');
  });

  it('builds codex args with full-auto permission mode', async () => {
    mockSpawnCodex.mockReturnValue(
      (async function* () {
        yield { type: 'result', result: 'done', session_id: 'codex-session', num_turns: 1 };
      })()
    );

    const adapter = await createAdapter();
    await adapter.generateAndVerify(createBaseParams());

    expect(mockBuildCodexCliArgs).toHaveBeenCalledTimes(1);
    const firstCallParams = mockBuildCodexCliArgs.mock.calls[0][0];
    expect(firstCallParams).toHaveProperty('permissionMode', 'full-auto');
  });

  it('uses initialPromptOverride as the prompt when set', async () => {
    mockSpawnCodex.mockReturnValue(
      (async function* () {
        yield { type: 'result', result: 'done', session_id: 'codex-session', num_turns: 1 };
      })()
    );

    const adapter = await createAdapter();
    await adapter.generateAndVerify({
      ...createBaseParams(),
      options: { trackerName: 'jira', repoDir: '/repo', initialPromptOverride: 'custom override' },
    });

    expect(mockBuildCodexCliArgs.mock.calls[0][0].prompt).toBe('custom override');
  });

  it('resolves with modelsUsed containing the configured model', async () => {
    mockSpawnCodex.mockReturnValue(
      (async function* () {
        yield { type: 'result', result: 'done', session_id: 'codex-session', num_turns: 1 };
      })()
    );

    const adapter = await createAdapter();
    const result = await adapter.generateAndVerify(createBaseParams());

    expect(result.modelsUsed).toEqual([expect.any(String)]);
  });

  describe('plan problem reports', () => {
    const agentMessage = (text: string) => ({ type: 'item.completed', item: { type: 'agent_message', text } });

    const run = async (messages: unknown[]) => {
      mockSpawnCodex.mockReturnValue(
        (async function* () {
          for (const message of messages) yield message as never;
        })()
      );
      jest.spyOn(console, 'log').mockImplementation(() => {});
      return (await createAdapter()).generateAndVerify({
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
        repoFiles: [],
        repoName: 'repo',
        trackedFilePaths: [],
      } as never);
    };

    it('tells the agent how to report a plan problem', async () => {
      await run([agentMessage('Done.')]);

      expect(mockBuildCodexCliArgs).toHaveBeenCalled();
      expect(mockBuildCodexCliArgs.mock.calls[0][0].prompt).toContain('PLAN-PROBLEM: <step number');
    });

    it('returns no reports when the agent reports nothing', async () => {
      const result = await run([agentMessage('Done.')]);

      expect(result.planProblems).toEqual([]);
    });

    it('records a report from the last agent message', async () => {
      const result = await run([
        agentMessage('Working on it.'),
        agentMessage('Done.\nPLAN-PROBLEM: 2 | wrong path | used src/b.ts'),
      ]);

      expect(result.planProblems).toEqual([{ step: 2, reason: 'wrong path', instead: 'used src/b.ts' }]);
    });

    it('ignores a report that only appears in an earlier interim agent message', async () => {
      const result = await run([
        agentMessage('PLAN-PROBLEM: 1 | interim | thought'),
        agentMessage('Done.'),
      ]);

      expect(result.planProblems).toEqual([]);
    });

    it('drops a step number above the plan step count', async () => {
      const result = await run([agentMessage('PLAN-PROBLEM: 3 | a | b')]);

      expect(result.planProblems).toEqual([]);
    });
  });

  describe('finalMessage', () => {
    const agentMessage = (text: string) => ({ type: 'item.completed', item: { type: 'agent_message', text } });

    const spawnStreams = (...streams: unknown[][]) => {
      for (const messages of streams) {
        mockSpawnCodex.mockImplementationOnce(() => (async function* () {
          for (const message of messages) yield message as never;
        })());
      }
    };

    const run = async (verificationScripts: unknown[] = []) => {
      jest.spyOn(console, 'log').mockImplementation(() => {});
      return (await createAdapter()).generateAndVerify({
        ...createBaseParams(),
        verificationScripts,
      } as never);
    };

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('keeps the initial message when the verification fix pass message is only whitespace', async () => {
      mockRunProgrammaticVerification
        .mockResolvedValueOnce([{ id: 'lint', command: 'yarn lint', policy: 'enforced', status: 'failed', output: 'e' }] as never)
        .mockResolvedValueOnce([{ id: 'lint', command: 'yarn lint', policy: 'enforced', status: 'passed' }] as never);
      spawnStreams(
        [{ type: 'thread.started', thread_id: 't1' }, agentMessage('all steps done')],
        [{ type: 'thread.started', thread_id: 't1', files: [{ filename: 'a.ts' }] }, agentMessage('  \n')],
      );

      const result = await run([{ id: 'lint', name: 'lint', command: 'yarn lint', policy: 'enforced', aliases: [] }]);

      expect(mockSpawnCodex).toHaveBeenCalledTimes(2);
      expect(mockSpawnCodex.mock.calls[1][1]).toBe('/repo');
      expect(result.finalMessage).toBe('all steps done');
    });

    it('returns the trimmed final agent message as finalMessage', async () => {
      spawnStreams([agentMessage('  all steps done \n')]);

      const result = await run();

      expect(mockSpawnCodex).toHaveBeenCalledTimes(1);
      expect(mockSpawnCodex.mock.calls[0][1]).toBe('/repo');
      expect(result.finalMessage).toBe('all steps done');
    });

    it('returns the last agent message when several were sent', async () => {
      spawnStreams([agentMessage('interim'), agentMessage('final')]);

      const result = await run();

      expect(mockSpawnCodex).toHaveBeenCalledTimes(1);
      expect(mockSpawnCodex.mock.calls[0][1]).toBe('/repo');
      expect(result.finalMessage).toBe('final');
    });

    it('omits finalMessage when the stream has no agent message', async () => {
      spawnStreams([{ type: 'thread.started', thread_id: 't1' }]);

      const result = await run();

      expect(mockSpawnCodex).toHaveBeenCalledTimes(1);
      expect(mockSpawnCodex.mock.calls[0][1]).toBe('/repo');
      expect('finalMessage' in result).toBe(false);
    });

    it('returns the verification fix pass message when it ran last', async () => {
      mockRunProgrammaticVerification
        .mockResolvedValueOnce([{ id: 'lint', command: 'yarn lint', policy: 'enforced', status: 'failed', output: 'e' }] as never)
        .mockResolvedValueOnce([{ id: 'lint', command: 'yarn lint', policy: 'enforced', status: 'passed' }] as never);
      spawnStreams(
        [{ type: 'thread.started', thread_id: 't1' }, agentMessage('initial')],
        [{ type: 'thread.started', thread_id: 't1', files: [{ filename: 'a.ts' }] }, agentMessage('fixed it')],
      );

      const result = await run([{ id: 'lint', name: 'lint', command: 'yarn lint', policy: 'enforced', aliases: [] }]);

      expect(mockSpawnCodex).toHaveBeenCalledTimes(2);
      expect(mockSpawnCodex.mock.calls[1][1]).toBe('/repo');
      expect(result.finalMessage).toBe('fixed it');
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
      jest.spyOn(console, 'log').mockImplementation(() => {});
      const failed: VerificationOutcome = { id: 'lint', command: 'yarn lint', policy: 'enforced', status: 'failed' };
      const interrupted: VerificationOutcome = { id: 'test', command: 'yarn test', policy: 'enforced', status: 'interrupted' };
      mockRunProgrammaticVerification.mockResolvedValueOnce([failed, interrupted]);
      const adapter = await createAdapter();
      const attemptFix = jest.spyOn(adapter as any, 'attemptCodexFix');

      const result = await (adapter as any).runProgrammaticVerificationLoop({
        params: { verificationScripts: [], planArtifact: { plan: { steps: [] } }, repoFiles: [] },
        repoDir: '/repo', sessionId: 's1', activityState: {}, touchedFiles: new Set<string>(),
      });

      expect(mockRunProgrammaticVerification).toHaveBeenCalledTimes(1);
      expect(mockRunProgrammaticVerification.mock.calls[0][1]).toBe('/repo');
      expect(attemptFix).not.toHaveBeenCalled();
      expect(result.outcomes).toEqual([failed, interrupted]);
    });

    it('stops the fix loop when a best_effort step is interrupted', async () => {
      jest.spyOn(console, 'log').mockImplementation(() => {});
      const failed: VerificationOutcome = { id: 'lint', command: 'yarn lint', policy: 'enforced', status: 'failed' };
      const interrupted: VerificationOutcome = { id: 'test', command: 'yarn test', policy: 'best_effort', status: 'interrupted' };
      mockRunProgrammaticVerification.mockResolvedValueOnce([failed, interrupted]);
      const adapter = await createAdapter();
      const attemptFix = jest.spyOn(adapter as any, 'attemptCodexFix');

      const result = await (adapter as any).runProgrammaticVerificationLoop({
        params: { verificationScripts: [], planArtifact: { plan: { steps: [] } }, repoFiles: [] },
        repoDir: '/repo', sessionId: 's1', activityState: {}, touchedFiles: new Set<string>(),
      });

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
  });

  it('logs the File summary no-changes line when no files were touched', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    mockSpawnCodex.mockReturnValue(
      (async function* () {
        yield { type: 'result', result: 'done', session_id: 's', num_turns: 1 };
      })()
    );

    const adapter = await createAdapter();
    await adapter.generateAndVerify(createBaseParams());

    const lines = logSpy.mock.calls.map(([message]) => String(message));
    expect(lines).toContain('\n  File summary: no file changes were made.');
    logSpy.mockRestore();
  });

  it('injects skill SKILL.md content into the implement prompt when skillNames is set', async () => {
    jest.spyOn(skillContent, 'buildSkillPromptFragment').mockResolvedValue('## Skill: coding-style\nContent');
    mockSpawnCodex.mockReturnValue(
      (async function* () {
        yield { type: 'result', result: 'done', session_id: 's', num_turns: 1, total_cost_usd: 0 };
      })()
    );

    const adapter = await createAdapter();
    await adapter.generateAndVerify({ ...createBaseParams(), skillNames: ['coding-style'] });

    const builtArgs = mockBuildCodexCliArgs.mock.calls[0][0];
    expect(builtArgs.prompt).toContain('## Skill: coding-style');
  });

  it('uses the red-green tail when the TDD skill fragment is present', async () => {
    jest.spyOn(skillContent, 'buildSkillPromptFragment')
      .mockResolvedValue('\n\n## Skill: test-driven-development\nContent');
    mockSpawnCodex.mockReturnValue(
      (async function* () {
        yield { type: 'result', result: 'done', session_id: 's', num_turns: 1, total_cost_usd: 0 };
      })()
    );

    const adapter = await createAdapter();
    await adapter.generateAndVerify({ ...createBaseParams(), skillNames: ['test-driven-development'] });

    const builtArgs = mockBuildCodexCliArgs.mock.calls[0][0];
    expect(builtArgs.prompt).toContain('confirm it fails');
    expect(builtArgs.prompt).not.toContain('After ALL edits are complete');
  });

  it('uses the red-green tail when TDD is configured but its fragment was skipped', async () => {
    mockSpawnCodex.mockReturnValue(
      (async function* () {
        yield { type: 'result', result: 'done', session_id: 's', num_turns: 1, total_cost_usd: 0 };
      })()
    );

    const adapter = await createAdapter();
    await adapter.generateAndVerify({ ...createBaseParams(), tddConfigured: true });

    const builtArgs = mockBuildCodexCliArgs.mock.calls[0][0];
    expect(builtArgs.prompt).toContain('confirm it fails');
    expect(builtArgs.prompt).not.toContain('After ALL edits are complete');
  });

  it('keeps the legacy tail without the TDD skill fragment', async () => {
    mockSpawnCodex.mockReturnValue(
      (async function* () {
        yield { type: 'result', result: 'done', session_id: 's', num_turns: 1, total_cost_usd: 0 };
      })()
    );

    const adapter = await createAdapter();
    await adapter.generateAndVerify(createBaseParams());

    expect(mockBuildCodexCliArgs.mock.calls[0][0].prompt).toContain('After ALL edits are complete');
  });

  it('ends the verification fix-pass prompt with a skill reminder', async () => {
    jest.spyOn(skillContent, 'buildSkillPromptFragment')
      .mockResolvedValue('\n\n## Skill: test-driven-development\nContent');
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    mockRunProgrammaticVerification
      .mockResolvedValueOnce([{ id: 'lint', command: 'yarn lint', policy: 'enforced', status: 'failed', output: 'lint error' }] as never)
      .mockResolvedValueOnce([{ id: 'lint', command: 'yarn lint', policy: 'enforced', status: 'passed' }] as never);
    let streamCount = 0;
    mockSpawnCodex.mockImplementation(() => {
      const filename = `file-${streamCount++}.ts`;
      return (async function* () {
        yield { type: 'thread.started', thread_id: 'thread-1', files: [{ filename }] };
        yield { type: 'result', result: 'done', session_id: 's', num_turns: 1, total_cost_usd: 0 };
      })();
    });

    const adapter = await createAdapter();
    await adapter.generateAndVerify({
      ...createBaseParams(),
      skillNames: ['test-driven-development'],
      verificationScripts: [{ id: 'lint', name: 'lint', command: 'yarn lint', policy: 'enforced', aliases: [] }],
    });

    const prompts = mockBuildCodexCliArgs.mock.calls.map(([args]) => args.prompt);
    const fixPrompt = prompts.find(prompt => prompt.includes('enforced verification commands failed'));
    expect(fixPrompt).toContain('Follow the loaded skill: `test-driven-development`.');
    expect(fixPrompt).not.toContain('## Skill:');
    expect(mockRunProgrammaticVerification).toHaveBeenCalledTimes(2);
  });

  it('reminds the model of skipped skills and session skills in the verification fix-pass prompt', async () => {
    jest.spyOn(skillContent, 'buildSkillPromptFragment').mockResolvedValue('\n\n## Skill: coding-style\nStyle');
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    mockRunProgrammaticVerification
      .mockResolvedValueOnce([{ id: 'lint', command: 'yarn lint', policy: 'enforced', status: 'failed', output: 'e' }] as never)
      .mockResolvedValueOnce([{ id: 'lint', command: 'yarn lint', policy: 'enforced', status: 'passed' }] as never);
    let streamCount = 0;
    mockSpawnCodex.mockImplementation(() => {
      const filename = `file-${streamCount++}.ts`;
      return (async function* () {
        yield { type: 'thread.started', thread_id: 'thread-1', files: [{ filename }] };
        yield { type: 'result', result: 'done', session_id: 's', num_turns: 1, total_cost_usd: 0 };
      })();
    });

    await (await createAdapter()).generateAndVerify({
      ...createBaseParams(),
      skillNames: ['coding-style'],
      allSkillNames: ['test-driven-development', 'coding-style'],
      options: { ...createBaseParams().options, resumeProviderSessionId: 'plan-session', loadedSkills: ['writing-plans'] },
      verificationScripts: [{ id: 'lint', name: 'lint', command: 'yarn lint', policy: 'enforced', aliases: [] }],
    });

    const prompts = mockBuildCodexCliArgs.mock.calls.map(([args]) => args.prompt);
    const fixPrompt = prompts.find(prompt => prompt.includes('enforced verification commands failed'));
    expect(prompts[0]).not.toContain('## Skill: test-driven-development');
    expect(fixPrompt).toContain('Follow the loaded skills: `test-driven-development`, `coding-style` and `writing-plans`.');
    expect(fixPrompt).not.toContain('## Skill:');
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
    const noteMessages = (): string[] => mockPresenter.note.mock.calls.map(call => String(call[1]));

    const setup = async (decreasingFindingCounts: number[] = [], configOverrides: Record<string, unknown> = {}) => {
      mockRunProgrammaticVerification.mockResolvedValue(failingOutcome(5));
      for (const count of decreasingFindingCounts) {
        mockRunProgrammaticVerification.mockResolvedValueOnce(failingOutcome(count));
      }
      const adapter = new CodexCliAdapter(
        createMockConfigService(configOverrides) as unknown as ConfigService,
        mockPresenter as unknown as CliPresenter,
      );
      const state = await (adapter as any).initVerificationFixState({
        params: { verificationScripts: [lintScript] }, repoDir: os.tmpdir(), sessionId: 's1',
      });
      const applyFix = (getChangeSignature?: () => Promise<string>) =>
        (adapter as any).applySuccessfulFix([lintScript], os.tmpdir(), state, getChangeSignature);
      return { state, applyFix };
    };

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
      const adapter = new CodexCliAdapter(
        createMockConfigService() as unknown as ConfigService,
        mockPresenter as unknown as CliPresenter,
      );

      const p = {
        params: { verificationScripts: [lintScript], verificationSkipCache: cache },
        repoDir: os.tmpdir(),
        sessionId: 's1',
      };
      const state = await (adapter as any).initVerificationFixState(p);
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
      const adapter = new CodexCliAdapter(
        createMockConfigService() as unknown as ConfigService,
        mockPresenter as unknown as CliPresenter,
      );

      const p = {
        params: { verificationScripts: [lintScript], verificationSkipCache: cache },
        repoDir: os.tmpdir(),
        sessionId: 's1',
      };
      const state = await (adapter as any).initVerificationFixState(p);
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
      const adapter = new CodexCliAdapter(
        createMockConfigService() as unknown as ConfigService,
        mockPresenter as unknown as CliPresenter,
      );

      const p = {
        params: { verificationScripts: [lintScript], verificationSkipCache: cache },
        repoDir: os.tmpdir(),
        sessionId: 's1',
      };
      const state = await (adapter as any).initVerificationFixState(p);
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
      const adapter = new CodexCliAdapter(
        createMockConfigService() as unknown as ConfigService,
        mockPresenter as unknown as CliPresenter,
      );

      const p = {
        params: { verificationScripts: [lintScript] },
        repoDir: os.tmpdir(),
        sessionId: 's1',
      };
      const state = await (adapter as any).initVerificationFixState(p);
      await (adapter as any).applySuccessfulFix([lintScript], os.tmpdir(), state, undefined);
      mockRunProgrammaticVerification.mockClear();

      await (adapter as any).applySuccessfulFix([lintScript], os.tmpdir(), state, undefined);

      expect(mockRunProgrammaticVerification.mock.calls).toHaveLength(1);
      expect(getChangeSignature.mock.calls).toHaveLength(0);
    });

    it('calls onVerificationStart on each pass even when the skip cache reuses', async () => {
      const getChangeSignature = jest.fn().mockResolvedValue('sig-a');
      const cache = createVerificationSkipCache({ getChangeSignature });
      const onVerificationStart = jest.fn();
      mockRunProgrammaticVerification.mockResolvedValue([passedOutcome]);
      const adapter = new CodexCliAdapter(
        createMockConfigService() as unknown as ConfigService,
        mockPresenter as unknown as CliPresenter,
      );

      const p = {
        params: { verificationScripts: [lintScript], verificationSkipCache: cache, onVerificationStart },
        repoDir: os.tmpdir(),
        sessionId: 's1',
      };
      const state = await (adapter as any).initVerificationFixState(p);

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
      const adapter = new CodexCliAdapter(
        createMockConfigService() as unknown as ConfigService,
        mockPresenter as unknown as CliPresenter,
      );

      const p = {
        params: { verificationScripts: [lintScript] },
        repoDir: os.tmpdir(),
        sessionId: 's1',
      };
      const state = await (adapter as any).initVerificationFixState(p);
      await (adapter as any).applySuccessfulFix([lintScript], os.tmpdir(), state, undefined);
      mockRunProgrammaticVerification.mockClear();

      await (adapter as any).applySuccessfulFix([lintScript], os.tmpdir(), state, undefined);

      expect(mockRunProgrammaticVerification.mock.calls).toHaveLength(1);
    });

    it('carries onVerificationStart through p.params to evaluation', async () => {
      const onVerificationStart = jest.fn();
      mockRunProgrammaticVerification.mockResolvedValue([passedOutcome]);
      const adapter = new CodexCliAdapter(
        createMockConfigService() as unknown as ConfigService,
        mockPresenter as unknown as CliPresenter,
      );

      const p = {
        params: { verificationScripts: [lintScript], onVerificationStart },
        repoDir: os.tmpdir(),
        sessionId: 's1',
      };
      await (adapter as any).initVerificationFixState(p);

      expect(onVerificationStart.mock.calls.length).toBeGreaterThan(0);
      expect(onVerificationStart.mock.invocationCallOrder[0]).toBeLessThan(
        mockRunProgrammaticVerification.mock.invocationCallOrder[0],
      );
    });
  });
});
