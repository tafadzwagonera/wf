import { EventEmitter } from 'node:events';
import { execSync, spawn, type ChildProcess } from 'node:child_process';
import { advanceVerificationStall, countFailureUnits, resolveSkippedSteps, printVerificationReport, checkVerificationStall, STALL_THRESHOLD, buildVerificationFixPrompt, detectVerificationStatus, runProgrammaticVerification, runScriptWithEarlyExit } from './verification-report';
import type { VerificationOutcome, VerificationScript } from '../../../common/types/agent.schema';
import type { CliPresenter } from '../../../common/presentation/cli-presenter.service';
import { signalProcessTree } from '../../../common/utils/signal-process-tree';

jest.mock('node:child_process', () => ({
  ...jest.requireActual('node:child_process'),
  execSync: jest.fn(),
  spawn: jest.fn(),
}));

jest.mock('../../../common/utils/signal-process-tree', () => ({
  signalProcessTree: jest.fn(),
}));

const mockExecSync = execSync as jest.MockedFunction<typeof execSync>;
const mockSpawn = spawn as jest.MockedFunction<typeof spawn>;
const mockSignalProcessTree = signalProcessTree as jest.MockedFunction<typeof signalProcessTree>;

const createMockChild = (): ChildProcess => {
  const child = new EventEmitter() as ChildProcess;
  child.stdout = new EventEmitter() as ChildProcess['stdout'];
  child.stderr = new EventEmitter() as ChildProcess['stderr'];
  return child;
};

const createMockScript = (overrides: Partial<VerificationScript> = {}): VerificationScript => ({
  id: 'lint',
  name: 'Lint',
  command: 'yarn lint',
  policy: 'enforced',
  aliases: [],
  ...overrides,
});

const createMockOutcome = (overrides: Partial<VerificationOutcome> = {}): VerificationOutcome => ({
  id: 'lint',
  command: 'yarn lint',
  policy: 'enforced',
  status: 'passed',
  ...overrides,
});

describe('resolveSkippedSteps', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('returns outcomes unchanged when all scripts have matching outcomes', () => {
    const scripts = [createMockScript({ id: 'lint', command: 'yarn lint' })];
    const outcomes = [createMockOutcome({ id: 'lint', command: 'yarn lint', status: 'passed' })];

    const result = resolveSkippedSteps(scripts, outcomes);

    expect(result).toHaveLength(1);
    expect(result[0].status).toBe('passed');
  });

  it('appends skipped entries for scripts with no matching outcome', () => {
    const scripts = [
      createMockScript({ id: 'lint', command: 'yarn lint' }),
      createMockScript({ id: 'typecheck', command: 'yarn typecheck', policy: 'best_effort' }),
      createMockScript({ id: 'test', command: 'yarn test' }),
    ];
    const outcomes = [createMockOutcome({ id: 'lint', command: 'yarn lint', status: 'passed' })];

    const result = resolveSkippedSteps(scripts, outcomes);

    expect(result).toHaveLength(3);
    expect(result[0].status).toBe('passed');
    const skipped = result.filter(o => o.status === 'skipped');
    expect(skipped).toHaveLength(2);
    expect(skipped.map(s => s.id)).toEqual(expect.arrayContaining(['typecheck', 'test']));
  });

  it('marks all scripts as skipped when no outcomes are provided', () => {
    const scripts = [
      createMockScript({ id: 'lint', command: 'yarn lint' }),
      createMockScript({ id: 'build', command: 'yarn build', policy: 'best_effort' }),
    ];

    const result = resolveSkippedSteps(scripts, []);

    expect(result).toHaveLength(2);
    expect(result.every(o => o.status === 'skipped')).toBe(true);
  });

  it('returns empty array when both scripts and outcomes are empty', () => {
    expect(resolveSkippedSteps([], [])).toEqual([]);
  });
});

describe('printVerificationReport', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('prints nothing when outcomes is empty', () => {
    const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    printVerificationReport([]);
    expect(consoleSpy).toHaveBeenCalledTimes(0);
  });

  it('prints a line for each outcome with the correct command', () => {
    const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const outcomes: VerificationOutcome[] = [
      createMockOutcome({ command: 'yarn lint', status: 'passed' }),
      createMockOutcome({ id: 'typecheck', command: 'yarn typecheck', status: 'failed', policy: 'enforced' }),
      createMockOutcome({ id: 'test', command: 'yarn test', status: 'skipped', policy: 'best_effort' }),
    ];

    printVerificationReport(outcomes);

    const allOutput = consoleSpy.mock.calls.map(c => String(c[0])).join('\n');
    expect(allOutput).toContain('yarn lint');
    expect(allOutput).toContain('yarn typecheck');
    expect(allOutput).toContain('yarn test');
  });

  it('prints a header, one line per outcome, and a trailing blank line', () => {
    const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const outcomes: VerificationOutcome[] = [
      createMockOutcome({ status: 'passed' }),
      createMockOutcome({ id: 'build', command: 'yarn build', status: 'failed', policy: 'best_effort' }),
    ];

    printVerificationReport(outcomes);

    expect(consoleSpy).toHaveBeenCalledTimes(4);
  });
});

describe('checkVerificationStall', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('exports STALL_THRESHOLD as 2', () => {
    expect(STALL_THRESHOLD).toBe(2);
  });

  it('returns incremented count when failures are not decreasing and below threshold', () => {
    const result = checkVerificationStall(5, 5, 0, 'test-adapter');
    expect(result).toBe(1);
  });

  it('returns -1 when stalled count reaches default threshold', () => {
    const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const result = checkVerificationStall(5, 5, 1, 'test-adapter');
    expect(result).toBe(-1);
    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('Verification failures not decreasing after 2 passes'));
  });

  it('returns 0 when failures decrease', () => {
    const result = checkVerificationStall(3, 5, 1, 'test-adapter');
    expect(result).toBe(0);
  });

  it('respects a custom threshold parameter', () => {
    const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    // stalledPasses=1 with threshold=3 should NOT stop yet
    const notYet = checkVerificationStall(5, 5, 1, 'test-adapter', 3);
    expect(notYet).toBe(2);
    expect(consoleSpy).toHaveBeenCalledTimes(0);

    // stalledPasses=2 with threshold=3 should stop (updated reaches threshold)
    const stopped = checkVerificationStall(5, 5, 2, 'test-adapter', 3);
    expect(stopped).toBe(-1);
    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('after 3 passes'));
  });
});

describe('detectVerificationStatus', () => {
  it('returns failed when the error flag is set even without failure keywords', () => {
    expect(detectVerificationStatus('command terminated', true)).toBe('failed');
  });

  it('returns failed on failure keywords', () => {
    expect(detectVerificationStatus('Tests failed with exit code 1')).toBe('failed');
  });

  it('returns passed on success keywords', () => {
    expect(detectVerificationStatus('All tests passed')).toBe('passed');
  });

  it('returns null when neither keywords nor the error flag indicate an outcome', () => {
    expect(detectVerificationStatus('running checks')).toBeNull();
  });
});

describe('buildVerificationFixPrompt', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('returns empty string for no failures', () => {
    expect(buildVerificationFixPrompt([])).toBe('');
  });

  it('returns base prompt without scope note when scopedFiles is omitted', () => {
    const result = buildVerificationFixPrompt([createMockOutcome({ status: 'failed' })]);
    expect(result).toContain('fix the code so all listed commands pass');
    expect(result).not.toContain('Only modify files within this task');
  });

  it('appends scope note with each file path when scopedFiles is non-empty', () => {
    const result = buildVerificationFixPrompt(
      [createMockOutcome({ status: 'failed' })],
      ['src/foo.ts', 'src/bar.ts'],
    );
    expect(result).toContain('Only modify files within this task');
    expect(result).toContain("\n\nOnly modify files within this task's scope:\nsrc/foo.ts\nsrc/bar.ts");
    expect(result).toContain('pre-existing issue unrelated to this task');
  });

  it('omits scope note when scopedFiles is an empty array', () => {
    const result = buildVerificationFixPrompt(
      [createMockOutcome({ status: 'failed' })],
      [],
    );
    expect(result).toBe(buildVerificationFixPrompt([createMockOutcome({ status: 'failed' })]));
    expect(result).not.toContain('Only modify files within this task');
  });

  it('ends with a one-line reminder to follow the loaded skills', () => {
    const result = buildVerificationFixPrompt(
      [createMockOutcome({ status: 'failed' })], undefined, ['coding-style', 'test-driven-development'],
    );
    expect(result.endsWith('\n\nFollow the loaded skills: `coding-style` and `test-driven-development`.')).toBe(true);
    expect(result).not.toContain('## Skill:');
  });

  it('adds no reminder when there are no skills', () => {
    const failed = [createMockOutcome({ status: 'failed' })];
    expect(buildVerificationFixPrompt(failed, undefined, [])).toBe(buildVerificationFixPrompt(failed));
  });

  it('returns empty string for no failures even with skills', () => {
    expect(buildVerificationFixPrompt([], undefined, ['coding-style'])).toBe('');
  });
});

describe('runProgrammaticVerification', () => {
  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    mockExecSync.mockClear();
    mockSpawn.mockClear();
    mockSignalProcessTree.mockClear();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('returns skipped outcome when binary is not in PATH', async () => {
    mockExecSync.mockImplementation((cmd: string) => {
      if (String(cmd).startsWith('command -v')) throw new Error('command not found');
      throw new Error('should not reach real command');
    });
    const scripts = [createMockScript({ id: 'tf', command: 'terraform plan', policy: 'enforced' })];

    const outcomes = await runProgrammaticVerification(scripts, '/repo');

    expect(outcomes).toHaveLength(1);
    expect(outcomes[0].status).toBe('skipped');
    expect(outcomes[0].output).toBe('terraform: command not found');
    expect(mockExecSync).toHaveBeenCalledTimes(1);
    expect(mockExecSync).toHaveBeenCalledWith('command -v terraform', { stdio: 'pipe' });
  });

  it('returns passed outcome when binary exists and script succeeds', async () => {
    mockExecSync.mockImplementation(() => Buffer.from(''));
    const scripts = [createMockScript({ id: 'tf', command: 'terraform validate', policy: 'enforced' })];

    const outcomes = await runProgrammaticVerification(scripts, '/repo');

    expect(outcomes[0].status).toBe('passed');
    expect(mockExecSync).toHaveBeenCalledTimes(2);
    expect(mockExecSync).toHaveBeenNthCalledWith(1, 'command -v terraform', { stdio: 'pipe' });
    expect(mockExecSync).toHaveBeenNthCalledWith(2, 'terraform validate', expect.objectContaining({ cwd: '/repo' }));
  });

  it('returns failed outcome when binary exists but script throws', async () => {
    const scriptError = Object.assign(new Error('exit 1'), { stdout: 'plan failed', stderr: '' });
    mockExecSync.mockImplementation((cmd: string) => {
      if (String(cmd).startsWith('command -v')) return Buffer.from('/usr/bin/terraform');
      throw scriptError;
    });
    const scripts = [createMockScript({ id: 'tf', command: 'terraform plan', policy: 'enforced' })];

    const outcomes = await runProgrammaticVerification(scripts, '/repo');

    expect(outcomes[0].status).toBe('failed');
    expect(outcomes[0].output).toContain('plan failed');
  });

  it('probes the binary after cd prefix, not cd itself', async () => {
    mockExecSync.mockImplementation((cmd: string) => {
      if (String(cmd).startsWith('command -v')) throw new Error('not found');
      return Buffer.from('');
    });
    const scripts = [createMockScript({ id: 'tf', command: 'cd /app && terraform plan', policy: 'enforced' })];

    const outcomes = await runProgrammaticVerification(scripts, '/repo');

    expect(outcomes[0].status).toBe('skipped');
    expect(outcomes[0].output).toBe('terraform: command not found');
    expect(mockExecSync).toHaveBeenCalledWith('command -v terraform', { stdio: 'pipe' });
  });

  it('skips binary probe and runs real command for ambiguous leading token', async () => {
    mockExecSync.mockImplementation(() => Buffer.from(''));
    const scripts = [createMockScript({ id: 'env', command: 'FOO=bar terraform plan', policy: 'enforced' })];

    const outcomes = await runProgrammaticVerification(scripts, '/repo');

    expect(outcomes[0].status).toBe('passed');
    expect(mockExecSync).toHaveBeenCalledTimes(1);
    expect(mockExecSync).toHaveBeenCalledWith('FOO=bar terraform plan', expect.objectContaining({ cwd: '/repo' }));
  });

  it('stops a spawned process group when stdout matches the early-exit pattern', async () => {
    mockExecSync.mockReturnValue(Buffer.from('/usr/bin/terraform'));
    const child = createMockChild();
    mockSpawn.mockReturnValue(child);
    const scripts = [createMockScript({ command: 'terraform apply', earlyExitPattern: '(?:^|\\n)Preparing the remote plan' })];

    const result = runProgrammaticVerification(scripts, '/repo');
    child.stdout?.emit('data', Buffer.from('Preparing the remote plan'));
    child.emit('close', null, 'SIGTERM');

    await expect(result).resolves.toEqual([
      expect.objectContaining({ id: 'lint', status: 'passed' }),
    ]);
    expect(mockExecSync).toHaveBeenCalledTimes(1);
    expect(mockSpawn).toHaveBeenCalledWith('terraform apply', expect.objectContaining({
      cwd: '/repo', detached: true, shell: true,
    }));
    expect(mockSignalProcessTree).toHaveBeenCalledWith(child, 'SIGTERM');
  });

  it('stops a spawned process group when stderr matches the early-exit pattern', async () => {
    mockExecSync.mockReturnValue(Buffer.from('/usr/bin/terraform'));
    const child = createMockChild();
    mockSpawn.mockReturnValue(child);
    const result = runProgrammaticVerification([createMockScript({ earlyExitPattern: 'Preparing the remote plan' })], '/repo');
    child.stderr?.emit('data', Buffer.from('Preparing the remote plan'));
    child.emit('close', null, 'SIGTERM');
    await expect(result).resolves.toEqual([expect.objectContaining({ status: 'passed' })]);
    expect(mockSignalProcessTree).toHaveBeenCalledWith(child, 'SIGTERM');
  });

  it('matches an early-exit pattern split across output chunks', async () => {
    mockExecSync.mockReturnValue(Buffer.from('/usr/bin/terraform'));
    const child = createMockChild();
    mockSpawn.mockReturnValue(child);
    const result = runProgrammaticVerification([
      createMockScript({ earlyExitPattern: 'Preparing the remote plan' }),
    ], '/repo');
    child.stdout?.emit('data', Buffer.from('Preparing the remote '));
    child.stdout?.emit('data', Buffer.from('plan'));
    child.emit('close', null, 'SIGTERM');

    await expect(result).resolves.toEqual([expect.objectContaining({ status: 'passed' })]);
    expect(mockSignalProcessTree).toHaveBeenCalledWith(child, 'SIGTERM');
  });

  it('fails when a process exits before its early-exit pattern is observed', async () => {
    mockExecSync.mockReturnValue(Buffer.from('/usr/bin/terraform'));
    const child = createMockChild();
    mockSpawn.mockReturnValue(child);
    const result = runProgrammaticVerification([createMockScript({ earlyExitPattern: 'marker' })], '/repo');
    child.emit('close', 0, null);
    await expect(result).resolves.toEqual([expect.objectContaining({ status: 'failed' })]);
    expect(mockSignalProcessTree).toHaveBeenCalledWith(child, 'SIGTERM');
  });

  it('reports output from a non-zero early-exit process', async () => {
    mockExecSync.mockReturnValue(Buffer.from('/usr/bin/terraform'));
    const child = createMockChild();
    mockSpawn.mockReturnValue(child);
    const result = runProgrammaticVerification([createMockScript({ earlyExitPattern: 'marker' })], '/repo');
    child.stderr?.emit('data', Buffer.from('terraform failed'));
    child.emit('close', 1, null);

    await expect(result).resolves.toEqual([
      expect.objectContaining({ status: 'failed', output: expect.stringContaining('terraform failed') }),
    ]);
  });

  it('fails after an injected early-exit timeout', async () => {
    const child = createMockChild();
    mockSpawn.mockReturnValue(child);

    await expect(runScriptWithEarlyExit(
      { ...createMockScript(), earlyExitPattern: 'marker' }, '/repo', 1,
    )).resolves.toEqual(expect.objectContaining({
      status: 'failed', output: expect.stringContaining('timed out'),
    }));
    expect(mockSignalProcessTree).toHaveBeenCalledWith(child, 'SIGKILL');
  });
});

describe('buildVerificationFixPrompt needle search reminder', () => {
  it('tells the fixer to search case-insensitively across the whole repository', () => {
    const failure = { command: 'yarn test', passed: false, output: 'boom', enforced: true } as unknown as VerificationOutcome;
    expect(buildVerificationFixPrompt([failure])).toContain('case-insensitively across the whole repository');
  });
});

describe('counting failures for stall detection', () => {
  it('sums findingCount and counts a failure without one as 1', () => {
    const failures = [
      createMockOutcome({ id: 'wf-style', findingCount: 20 }),
      createMockOutcome(),
    ];
    expect(countFailureUnits(failures)).toBe(21);
  });

  it('returns 0 for no failures', () => {
    expect(countFailureUnits([])).toBe(0);
  });

  it('counts a style outcome with no findings as 0', () => {
    expect(countFailureUnits([createMockOutcome({ findingCount: 0 })])).toBe(0);
  });
});

describe('advancing verification stall per failure set', () => {
  const createMockPresenter = () => ({ note: jest.fn() });
  const styleFindings = (findingCount: number) => createMockOutcome({ id: 'wf-style', findingCount });
  const lintFindings = (findingCount: number) => createMockOutcome({ id: 'lint', findingCount });

  const advance = (options: {
    failures: VerificationOutcome[]; history?: Record<string, number>; stalled?: number;
    presenter?: ReturnType<typeof createMockPresenter>;
  }) => advanceVerificationStall({
    failures: options.failures, history: options.history ?? {}, stalled: options.stalled ?? 0,
    adapterLabel: 'test', threshold: 2, presenter: (options.presenter ?? createMockPresenter()) as unknown as CliPresenter,
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('counts a set not in the history as progress even when its count is higher than another set', () => {
    const result = advance({ failures: [styleFindings(20)], history: { lint: 1 }, stalled: 1 });
    expect(result).toEqual({ stalled: 0, history: { lint: 1, 'wf-style': 20 } });
  });

  it('counts a lower count for a known set as progress and stores the lower count', () => {
    const result = advance({ failures: [styleFindings(3)], history: { 'wf-style': 20 }, stalled: 1 });
    expect(result).toEqual({ stalled: 0, history: { 'wf-style': 3 } });
  });

  it.each([3, 9])('counts %s findings for a set whose best is 3 as a stalled round', count => {
    const result = advance({ failures: [styleFindings(count)], history: { 'wf-style': 3 }, stalled: 0 });
    expect(result).toEqual({ stalled: 1, history: { 'wf-style': 3 } });
  });

  it('stops an A, B, A, B oscillation after the threshold', () => {
    const presenter = createMockPresenter();
    const rounds = [styleFindings(5), lintFindings(20), styleFindings(5), lintFindings(20)];
    let state: ReturnType<typeof advance> = { stalled: 0, history: {} };
    const stalledValues = rounds.map(failure => {
      state = advance({ failures: [failure], history: state.history, stalled: state.stalled, presenter });
      return state.stalled;
    });
    expect(stalledValues).toEqual([0, 0, 1, -1]);
    expect(presenter.note).toHaveBeenCalledTimes(1);
    expect(presenter.note.mock.calls[0][1]).toContain('not decreasing');
  });

  it('does not mutate the input history', () => {
    const history = Object.freeze({ 'wf-style': 20 });
    advance({ failures: [styleFindings(3)], history });
    expect(history).toEqual({ 'wf-style': 20 });
  });

  it('uses the same key for the same failing ids in any order', () => {
    const first = advance({ failures: [styleFindings(4), lintFindings(1)] });
    const second = advance({ failures: [lintFindings(1), styleFindings(4)], history: first.history, stalled: 0 });
    expect(second.stalled).toBe(1);
    expect(Object.keys(second.history)).toHaveLength(1);
  });
});
