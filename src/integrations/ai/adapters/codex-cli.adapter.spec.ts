import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createTempDir } from '../../../common/testing/temp-dir';
import { CodexCliAdapter } from './codex-cli.adapter';
import { STALL_THRESHOLD, runProgrammaticVerification } from './verification-report';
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
    const mockPresenter = {
      agentLine: jest.fn(), accent: jest.fn(), section: jest.fn(), note: jest.fn(),
      progress: jest.fn(), printValue: jest.fn(), blank: jest.fn(),
    };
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

  describe('implement stage stall threshold', () => {
    const makeState = (readOnly: number) => ({
      outcomes: [], codeFailures: [{}], sessionId: 's1',
      prevFails: Infinity, stalled: 0, readOnly, passNumber: 1, exhausted: false,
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
});
