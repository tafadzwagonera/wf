import { EventEmitter } from 'node:events';
import { spawn, type ChildProcess } from 'node:child_process';
import * as os from 'node:os';
import { getEnforcedFailures, partitionFailures, advanceVerificationStall, countFailureUnits, resolveSkippedSteps, printVerificationReport, checkVerificationStall, STALL_THRESHOLD, buildVerificationFixPrompt, detectVerificationStatus, runProgrammaticVerification } from './verification-report';
import { killLiveChildrenSync } from '../../../common/utils/live-child-registry';
import type { VerificationOutcome, VerificationScript } from '../../../common/types/agent.schema';
import type { CliPresenter } from '../../../common/presentation/cli-presenter.service';
import { signalProcessTree } from '../../../common/utils/signal-process-tree';
import { appendToLogFile } from '../../../common/logger/log-file-writer';

jest.mock('node:child_process', () => ({
  ...jest.requireActual('node:child_process'),
  spawn: jest.fn(),
}));

jest.mock('node:os', () => ({
  ...jest.requireActual('node:os'),
  loadavg: jest.fn(),
  cpus: jest.fn(),
}));

jest.mock('../../../common/utils/signal-process-tree', () => ({
  signalProcessTree: jest.fn(),
}));

jest.mock('../../../common/logger/log-file-writer', () => ({
  appendToLogFile: jest.fn(),
}));

const mockSpawn = spawn as jest.MockedFunction<typeof spawn>;
const mockSignalProcessTree = signalProcessTree as jest.MockedFunction<typeof signalProcessTree>;
const mockAppendToLogFile = appendToLogFile as jest.MockedFunction<typeof appendToLogFile>;
const mockLoadavg = os.loadavg as unknown as jest.Mock;
const mockCpus = os.cpus as unknown as jest.Mock;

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
  const probePrefix = 'command -v ';
  const children = new Map<string, ChildProcess>();
  let missingBinaries: string[] = [];
  let probeErrors: Record<string, Error> = {};
  let heldProbes: string[] = [];

  const flush = (): Promise<void> => new Promise(resolve => setImmediate(resolve));
  const spawnedCommands = (): string[] =>
    mockSpawn.mock.calls.map(([command]) => String(command)).filter(command => !command.startsWith(probePrefix));
  const closeCommand = (command: string, code: number | null, signal: string | null = null): void => {
    children.get(command)?.emit('close', code, signal);
  };
  const createMockPresenter = () => ({ note: jest.fn(), printValue: jest.fn() });

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    children.clear();
    missingBinaries = [];
    probeErrors = {};
    heldProbes = [];
    mockSpawn.mockReset();
    mockSignalProcessTree.mockClear();
    mockAppendToLogFile.mockClear();
    mockLoadavg.mockReturnValue([0, 0, 0]);
    mockCpus.mockReturnValue(new Array(4).fill({}));
    mockSpawn.mockImplementation(((command: string) => {
      const child = createMockChild();
      children.set(command, child);
      if (command.startsWith(probePrefix)) {
        const binary = command.slice(probePrefix.length);
        const error = probeErrors[binary];
        if (heldProbes.includes(binary)) {
          return child;
        } else if (error) {
          process.nextTick(() => child.emit('error', error));
        } else {
          const missing = missingBinaries.includes(binary);
          process.nextTick(() => child.emit('close', missing ? 1 : 0, null));
        }
      }
      return child;
    }) as unknown as typeof spawn);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('returns skipped outcome when binary is not in PATH', async () => {
    missingBinaries = ['terraform'];
    const scripts = [createMockScript({ id: 'tf', command: 'terraform plan', policy: 'enforced' })];

    const outcomes = await runProgrammaticVerification(scripts, '/repo');

    expect(outcomes).toHaveLength(1);
    expect(outcomes[0].status).toBe('skipped');
    expect(outcomes[0].output).toBe('terraform: command not found');
    expect(mockSpawn).toHaveBeenCalledTimes(1);
    expect(mockSpawn.mock.calls[0]).toEqual([
      'command -v terraform', expect.objectContaining({ cwd: '/repo', shell: true }),
    ]);
  });

  it('returns passed outcome when binary exists and script succeeds', async () => {
    const scripts = [createMockScript({ id: 'tf', command: 'terraform validate', policy: 'enforced' })];

    const result = runProgrammaticVerification(scripts, '/repo');
    await flush();
    closeCommand('terraform validate', 0);
    const outcomes = await result;

    expect(outcomes[0].status).toBe('passed');
    expect(mockSpawn).toHaveBeenCalledTimes(2);
    expect(mockSpawn.mock.calls[0][0]).toBe('command -v terraform');
    expect(mockSpawn.mock.calls[1]).toEqual(['terraform validate', expect.objectContaining({ cwd: '/repo' })]);
  });

  it('fails a plain command that exits non-zero', async () => {
    const scripts = [createMockScript({ id: 'tf', command: 'terraform plan', policy: 'enforced' })];

    const result = runProgrammaticVerification(scripts, '/repo');
    await flush();
    children.get('terraform plan')?.stderr?.emit('data', Buffer.from('plan failed'));
    closeCommand('terraform plan', 2);
    const outcomes = await result;

    expect(outcomes[0].status).toBe('failed');
    expect(outcomes[0].output).toContain('code 2');
    expect(outcomes[0].output).toContain('plan failed');
    expect(outcomes[0].output?.length).toBeLessThanOrEqual(4000);
  });

  it('caps the output of a failed command at 4000 characters', async () => {
    const scripts = [createMockScript({ id: 'tf', command: 'terraform plan', policy: 'enforced' })];

    const result = runProgrammaticVerification(scripts, '/repo');
    await flush();
    children.get('terraform plan')?.stderr?.emit('data', Buffer.from('x'.repeat(5000)));
    closeCommand('terraform plan', 2);
    const outcomes = await result;

    expect(outcomes[0].status).toBe('failed');
    expect(outcomes[0].output?.length).toBeLessThanOrEqual(4000);
  });

  it('probes the binary after cd prefix, not cd itself', async () => {
    missingBinaries = ['terraform'];
    const scripts = [createMockScript({ id: 'tf', command: 'cd /app && terraform plan', policy: 'enforced' })];

    const outcomes = await runProgrammaticVerification(scripts, '/repo');

    expect(outcomes[0].status).toBe('skipped');
    expect(outcomes[0].output).toBe('terraform: command not found');
    expect(mockSpawn).toHaveBeenCalled();
    expect(mockSpawn.mock.calls[0]).toEqual([
      'command -v terraform', expect.objectContaining({ cwd: '/app', shell: true }),
    ]);
  });

  it('probes a relative cd target from inside that directory', async () => {
    missingBinaries = ['./node_modules/.bin/vitest'];
    const scripts = [createMockScript({ id: 'test', command: 'cd web && ./node_modules/.bin/vitest run', policy: 'enforced' })];

    const outcomes = await runProgrammaticVerification(scripts, '/repo');

    expect(outcomes[0].status).toBe('skipped');
    expect(mockSpawn.mock.calls[0]).toEqual([
      'command -v ./node_modules/.bin/vitest', expect.objectContaining({ cwd: '/repo/web' }),
    ]);
  });

  it('strips quotes from a quoted cd target', async () => {
    missingBinaries = ['terraform'];
    const scripts = [createMockScript({ id: 'tf', command: 'cd "my app" && terraform plan', policy: 'enforced' })];

    const outcomes = await runProgrammaticVerification(scripts, '/repo');

    expect(outcomes[0].status).toBe('skipped');
    expect(mockSpawn.mock.calls[0]).toEqual([
      'command -v terraform', expect.objectContaining({ cwd: '/repo/my app' }),
    ]);
  });

  it('records no diagnostic when an early-exit step passes', async () => {
    const scripts = [createMockScript({ command: 'terraform apply', earlyExitPattern: 'Preparing the remote plan' })];

    const result = runProgrammaticVerification(scripts, '/repo');
    await flush();
    const child = children.get('terraform apply') as ChildProcess;
    child.stdout?.emit('data', Buffer.from('Preparing the remote plan'));
    child.emit('close', null, 'SIGTERM');

    const outcomes = await result;

    expect(outcomes[0]).toEqual({ id: 'lint', command: 'terraform apply', policy: 'enforced', status: 'passed' });
  });

  it('fails a step whose early-exit pattern is invalid without stopping its group mate', async () => {
    const scripts = [
      createMockScript({ id: 'a', command: 'yarn a', group: 'g', earlyExitPattern: '(' }),
      createMockScript({ id: 'b', command: 'yarn b', group: 'g' }),
    ];

    const result = runProgrammaticVerification(scripts, '/repo');
    await flush();
    closeCommand('yarn b', 0);
    const outcomes = await result;

    expect(outcomes.map(o => o.status)).toEqual(['failed', 'passed']);
    expect(outcomes[0].output).toContain('Invalid regular expression');
    expect(spawnedCommands()).not.toContain('yarn a');
    expect(mockAppendToLogFile.mock.calls).toContainEqual([
      'WARN', expect.stringContaining('verification.run-failed id=a'), 'verification',
    ]);
  });

  it('kills live verification process groups when the process exits', async () => {
    const scripts = [createMockScript({ command: 'terraform plan' })];

    const result = runProgrammaticVerification(scripts, '/repo');
    await flush();
    const child = children.get('terraform plan') as ChildProcess;

    expect(process.listeners('exit')).toContain(killLiveChildrenSync);

    killLiveChildrenSync();

    expect(mockSignalProcessTree.mock.calls).toContainEqual([child, 'SIGKILL']);

    closeCommand('terraform plan', 0);
    await result;

    mockSignalProcessTree.mockClear();
    killLiveChildrenSync();
    expect(mockSignalProcessTree).not.toHaveBeenCalled();
  });

  it('stops tracking a verification child once it closes', async () => {
    const result = runProgrammaticVerification([createMockScript({ command: 'terraform plan' })], '/repo');
    await flush();

    closeCommand('terraform plan', 0);
    await result;
    mockSignalProcessTree.mockClear();
    killLiveChildrenSync();

    expect(mockSignalProcessTree.mock.calls).toEqual([]);
  });

  it('skips binary probe and runs real command for ambiguous leading token', async () => {
    const scripts = [createMockScript({ id: 'env', command: 'FOO=bar terraform plan', policy: 'enforced' })];

    const result = runProgrammaticVerification(scripts, '/repo');
    await flush();
    closeCommand('FOO=bar terraform plan', 0);
    const outcomes = await result;

    expect(outcomes[0].status).toBe('passed');
    expect(mockSpawn).toHaveBeenCalledTimes(1);
    expect(mockSpawn.mock.calls[0]).toEqual(['FOO=bar terraform plan', expect.objectContaining({ cwd: '/repo' })]);
  });

  it('terminates a running command on SIGINT and disposes the handler', async () => {
    const baseline = process.listeners('SIGINT').length;
    const scripts = [createMockScript({ id: 'lint', command: 'yarn lint', policy: 'enforced' })];

    const result = runProgrammaticVerification(scripts, '/repo');
    await flush();
    expect(process.listeners('SIGINT').length).toBe(baseline + 1);

    process.emit('SIGINT');
    await flush();
    expect(mockSignalProcessTree.mock.calls).toEqual(expect.arrayContaining([[expect.any(Object), 'SIGTERM']]));

    closeCommand('yarn lint', null);
    const outcomes = await result;

    expect(outcomes[0].status).toBe('interrupted');
    expect(outcomes[0].output).toMatch(/^Interrupted by SIGINT/);
    expect(mockAppendToLogFile).toHaveBeenCalled();
    expect(mockAppendToLogFile.mock.calls).toContainEqual(['WARN', 'verification.interrupted id=lint', 'verification']);
    expect(process.listeners('SIGINT').length).toBe(baseline);
  });

  it('disposes the SIGINT handler when a command passes', async () => {
    const baseline = process.listeners('SIGINT').length;
    const scripts = [createMockScript({ id: 'lint', command: 'yarn lint', policy: 'enforced' })];

    const result = runProgrammaticVerification(scripts, '/repo');
    await flush();
    expect(process.listeners('SIGINT').length).toBe(baseline + 1);

    closeCommand('yarn lint', 0);
    await result;

    expect(process.listeners('SIGINT').length).toBe(baseline);
  });

  it('fails a step when the binary probe errors', async () => {
    probeErrors.terraform = new Error('spawn /bin/sh ENOENT');
    const scripts = [createMockScript({ id: 'tf', command: 'terraform plan', policy: 'enforced' })];

    const outcomes = await runProgrammaticVerification(scripts, '/repo');

    expect(outcomes[0].status).toBe('failed');
    expect(outcomes[0].output).toContain('Binary probe failed: spawn /bin/sh ENOENT');
    expect(spawnedCommands()).toHaveLength(0);
    expect(mockAppendToLogFile).toHaveBeenCalled();
    expect(mockAppendToLogFile.mock.calls[0]).toEqual([
      'WARN', 'verification.probe-error binary=terraform message=spawn /bin/sh ENOENT', 'verification',
    ]);
  });

  it('probes once even when error and close both fire', async () => {
    mockSpawn.mockImplementation(((command: string) => {
      const child = createMockChild();
      children.set(command, child);
      if (command.startsWith(probePrefix)) {
        process.nextTick(() => {
          child.emit('error', new Error('spawn /bin/sh ENOENT'));
          child.emit('close', 0, null);
        });
      }
      return child;
    }) as unknown as typeof spawn);
    const scripts = [createMockScript({ id: 'tf', command: 'terraform plan', policy: 'enforced' })];

    const outcomes = await runProgrammaticVerification(scripts, '/repo');

    expect(outcomes[0].status).toBe('failed');
    expect(outcomes[0].output).toContain('Binary probe failed: spawn /bin/sh ENOENT');
    expect(spawnedCommands()).toHaveLength(0);
  });

  it('fails a plain command whose spawn emits error', async () => {
    const scripts = [createMockScript({ id: 'lint', command: 'yarn lint', policy: 'enforced' })];

    const result = runProgrammaticVerification(scripts, '/repo');
    await flush();
    const child = children.get('yarn lint') as ChildProcess;
    child.emit('error', new Error('EACCES'));

    const outcomes = await result;

    expect(outcomes[0].status).toBe('failed');
    expect(outcomes[0].output).toContain('Verification spawn failed: EACCES');
  });

  it('fails a plain command that times out', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    const scripts = [createMockScript({ id: 'lint', command: 'yarn lint', policy: 'enforced' })];

    const result = runProgrammaticVerification(scripts, '/repo');
    await flush();
    jest.advanceTimersByTime(120_000);

    const outcomes = await result;

    expect(outcomes[0].status).toBe('failed');
    expect(outcomes[0].output).toContain('Verification check timed out');
    expect(mockSignalProcessTree.mock.calls).toEqual(expect.arrayContaining([[expect.any(Object), 'SIGKILL']]));
    expect(mockAppendToLogFile).toHaveBeenCalled();
    expect(mockAppendToLogFile.mock.calls).toContainEqual([
      'WARN', expect.stringMatching(/^verification\.failed id=lint /), 'verification',
    ]);
  });

  it('stops a spawned process group when stdout matches the early-exit pattern', async () => {
    const scripts = [createMockScript({ command: 'terraform apply', earlyExitPattern: '(?:^|\\n)Preparing the remote plan' })];

    const result = runProgrammaticVerification(scripts, '/repo');
    await flush();
    const child = children.get('terraform apply') as ChildProcess;
    child.stdout?.emit('data', Buffer.from('Preparing the remote plan'));
    child.emit('close', null, 'SIGTERM');

    await expect(result).resolves.toEqual([
      expect.objectContaining({ id: 'lint', status: 'passed' }),
    ]);
    expect(mockSpawn).toHaveBeenCalled();
    expect(mockSpawn.mock.calls.at(-1)).toEqual(['terraform apply', expect.objectContaining({
      cwd: '/repo', detached: true, shell: true,
    })]);
    expect(mockSignalProcessTree).toHaveBeenCalledWith(child, 'SIGTERM');
  });

  it('stops a spawned process group when stderr matches the early-exit pattern', async () => {
    const result = runProgrammaticVerification([createMockScript({ earlyExitPattern: 'Preparing the remote plan' })], '/repo');
    await flush();
    const child = children.get('yarn lint') as ChildProcess;
    child.stderr?.emit('data', Buffer.from('Preparing the remote plan'));
    child.emit('close', null, 'SIGTERM');
    await expect(result).resolves.toEqual([expect.objectContaining({ status: 'passed' })]);
    expect(mockSignalProcessTree).toHaveBeenCalledWith(child, 'SIGTERM');
  });

  it('matches an early-exit pattern split across output chunks', async () => {
    const result = runProgrammaticVerification([
      createMockScript({ earlyExitPattern: 'Preparing the remote plan' }),
    ], '/repo');
    await flush();
    const child = children.get('yarn lint') as ChildProcess;
    child.stdout?.emit('data', Buffer.from('Preparing the remote '));
    child.stdout?.emit('data', Buffer.from('plan'));
    child.emit('close', null, 'SIGTERM');

    await expect(result).resolves.toEqual([expect.objectContaining({ status: 'passed' })]);
    expect(mockSignalProcessTree).toHaveBeenCalledWith(child, 'SIGTERM');
  });

  it('fails when a process exits before its early-exit pattern is observed', async () => {
    const result = runProgrammaticVerification([createMockScript({ earlyExitPattern: 'marker' })], '/repo');
    await flush();
    const child = children.get('yarn lint') as ChildProcess;
    child.emit('close', 0, null);
    await expect(result).resolves.toEqual([expect.objectContaining({ status: 'failed' })]);
    expect(mockSignalProcessTree).toHaveBeenCalledWith(child, 'SIGTERM');
  });

  it('reports output from a non-zero early-exit process', async () => {
    const result = runProgrammaticVerification([createMockScript({ earlyExitPattern: 'marker' })], '/repo');
    await flush();
    const child = children.get('yarn lint') as ChildProcess;
    child.stderr?.emit('data', Buffer.from('terraform failed'));
    child.emit('close', 1, null);

    await expect(result).resolves.toEqual([
      expect.objectContaining({ status: 'failed', output: expect.stringContaining('terraform failed') }),
    ]);
  });

  it('fails after an injected early-exit timeout', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    const mockPresenter = createMockPresenter();

    const result = runProgrammaticVerification(
      [{ ...createMockScript(), earlyExitPattern: 'marker' }], '/repo', mockPresenter as unknown as CliPresenter,
    );
    await flush();
    jest.advanceTimersByTime(120_000);

    const outcomes = await result;

    expect(outcomes).toHaveLength(1);
    expect(outcomes[0].status).toBe('failed');
    expect(outcomes[0].output).toContain('Verification check timed out');
    expect(mockSpawn.mock.calls.length).toBeGreaterThan(0);
    expect(mockSignalProcessTree.mock.calls).toContainEqual([children.get('yarn lint'), 'SIGKILL']);
  });

  describe('grouped steps', () => {
    const grouped = (id: string, group?: string): VerificationScript =>
      createMockScript({ id, command: `yarn ${id}`, group });

    it('runs two steps that share a group together', async () => {
      const result = runProgrammaticVerification([grouped('a', 'x'), grouped('b', 'x')], '/repo');
      await flush();

      expect(spawnedCommands()).toEqual(['yarn a', 'yarn b']);

      closeCommand('yarn a', 0);
      closeCommand('yarn b', 0);
      await result;
      expect(mockAppendToLogFile).toHaveBeenCalled();
      expect(mockAppendToLogFile.mock.calls[0]).toEqual(['INFO', 'verification.group mode=parallel load=0.00', 'verification']);
    });

    it('stops later groups after a Ctrl+C', async () => {
      const result = runProgrammaticVerification([grouped('a', 'x'), grouped('b', 'x'), grouped('c', 'y')], '/repo');
      await flush();

      process.emit('SIGINT');
      await flush();
      closeCommand('yarn a', null);
      closeCommand('yarn b', null);
      const outcomes = await result;

      expect(mockSpawn).toHaveBeenCalled();
      expect(mockSpawn.mock.calls.some(([command]) => String(command).includes('yarn c'))).toBe(false);
      expect(outcomes.map(o => o.status)).toEqual(['interrupted', 'interrupted', 'interrupted']);
      expect(outcomes[2].output).toBe('Not run: verification interrupted');
      expect(mockAppendToLogFile).toHaveBeenCalled();
      expect(mockAppendToLogFile.mock.calls).toContainEqual(['INFO', 'verification.stopped remaining=1', 'verification']);
    });

    it('does not start the sequential sibling after a Ctrl+C', async () => {
      mockLoadavg.mockReturnValue([3, 0, 0]);
      const result = runProgrammaticVerification([grouped('a', 'x'), grouped('b', 'x')], '/repo');
      await flush();

      process.emit('SIGINT');
      await flush();
      closeCommand('yarn a', null);
      const outcomes = await result;

      expect(mockSpawn).toHaveBeenCalled();
      expect(spawnedCommands()).toEqual(['yarn a']);
      expect(outcomes.map(o => o.status)).toEqual(['interrupted', 'interrupted']);
    });

    it('does not run a step whose binary probe is pending when Ctrl+C arrives', async () => {
      heldProbes = ['yarn'];
      const result = runProgrammaticVerification([grouped('a')], '/repo');
      await flush();

      process.emit('SIGINT');
      children.get('command -v yarn')?.emit('close', null, 'SIGINT');
      const outcomes = await result;

      expect(mockSpawn).toHaveBeenCalled();
      expect(spawnedCommands()).toHaveLength(0);
      expect(outcomes.map(o => o.status)).toEqual(['interrupted']);
    });

    it('runs consecutive groups in order', async () => {
      const result = runProgrammaticVerification(
        [grouped('a', 'x'), grouped('b', 'x'), grouped('c', 'y'), grouped('d', 'y')], '/repo',
      );
      await flush();
      expect(spawnedCommands()).toEqual(['yarn a', 'yarn b']);

      closeCommand('yarn a', 0);
      await flush();
      expect(spawnedCommands()).toEqual(['yarn a', 'yarn b']);

      closeCommand('yarn b', 0);
      await flush();
      expect(spawnedCommands()).toEqual(['yarn a', 'yarn b', 'yarn c', 'yarn d']);

      closeCommand('yarn c', 0);
      closeCommand('yarn d', 0);
      await result;
    });

    it('returns outcomes in input order', async () => {
      const result = runProgrammaticVerification([grouped('a', 'x'), grouped('b', 'x')], '/repo');
      await flush();
      closeCommand('yarn b', 0);
      closeCommand('yarn a', 0);

      const outcomes = await result;

      expect(outcomes.map(o => o.id)).toEqual(['a', 'b']);
    });

    it('finishes a writer step in its own group before the next group starts', async () => {
      const result = runProgrammaticVerification(
        [grouped('format', 'w'), grouped('typecheck', 'r'), grouped('build', 'r')], '/repo',
      );
      await flush();
      expect(spawnedCommands()).toEqual(['yarn format']);

      closeCommand('yarn format', 0);
      await flush();
      expect(spawnedCommands()).toEqual(['yarn format', 'yarn typecheck', 'yarn build']);

      closeCommand('yarn typecheck', 0);
      closeCommand('yarn build', 0);
      await result;
    });

    it('keeps running group mates when one step fails', async () => {
      const result = runProgrammaticVerification([grouped('a', 'x'), grouped('b', 'x')], '/repo');
      await flush();
      closeCommand('yarn a', 1);
      closeCommand('yarn b', 0);

      const outcomes = await result;

      expect(outcomes.map(o => o.status)).toEqual(['failed', 'passed']);
    });

    it('runs a group in order when load is high', async () => {
      mockLoadavg.mockReturnValue([3, 0, 0]);
      const result = runProgrammaticVerification([grouped('a', 'x'), grouped('b', 'x')], '/repo');
      await flush();
      expect(spawnedCommands()).toEqual(['yarn a']);

      closeCommand('yarn a', 0);
      await flush();
      expect(spawnedCommands()).toEqual(['yarn a', 'yarn b']);

      closeCommand('yarn b', 0);
      await result;
      expect(mockAppendToLogFile).toHaveBeenCalled();
      expect(mockAppendToLogFile.mock.calls[0]).toEqual(['INFO', 'verification.group mode=sequential load=3.00', 'verification']);
    });

    it('runs a group in order on Windows', async () => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      try {
        const result = runProgrammaticVerification([grouped('a', 'x'), grouped('b', 'x')], '/repo');
        await flush();
        expect(spawnedCommands()).toEqual(['yarn a']);

        closeCommand('yarn a', 0);
        await flush();
        expect(spawnedCommands()).toEqual(['yarn a', 'yarn b']);

        closeCommand('yarn b', 0);
        await result;
        expect(mockAppendToLogFile).toHaveBeenCalled();
        expect(mockAppendToLogFile.mock.calls[0]).toEqual([
          'INFO', 'verification.group mode=sequential load=unavailable', 'verification',
        ]);
      } finally {
        Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
      }
    });

    it('caps a group at two commands', async () => {
      const result = runProgrammaticVerification(
        [grouped('a', 'x'), grouped('b', 'x'), grouped('c', 'x')], '/repo',
      );
      await flush();
      expect(spawnedCommands()).toEqual(['yarn a', 'yarn b']);

      closeCommand('yarn a', 0);
      closeCommand('yarn b', 0);
      await flush();
      expect(spawnedCommands()).toEqual(['yarn a', 'yarn b', 'yarn c']);

      closeCommand('yarn c', 0);
      await result;
    });

    it('runs steps without a group alone, in order', async () => {
      const result = runProgrammaticVerification([grouped('a'), grouped('b')], '/repo');
      await flush();
      expect(spawnedCommands()).toEqual(['yarn a']);

      closeCommand('yarn a', 0);
      await flush();
      closeCommand('yarn b', 0);
      await result;

      expect(spawnedCommands()).toEqual(['yarn a', 'yarn b']);
      expect(mockAppendToLogFile.mock.calls.filter(([, message]) => message.startsWith('verification.group'))).toHaveLength(0);
    });

    it("prints each group's lines after the group ends in input order", async () => {
      const presenter = createMockPresenter();
      const result = runProgrammaticVerification(
        [grouped('a', 'x'), grouped('b', 'x')], '/repo', presenter as unknown as CliPresenter,
      );
      await flush();
      closeCommand('yarn b', 1);
      await flush();
      expect(presenter.note).not.toHaveBeenCalled();

      closeCommand('yarn a', 0);
      await result;

      expect(presenter.note.mock.calls).toEqual([
        ['success', '    ✔ yarn a', 0],
        ['error', '    ✖ yarn b', 0],
      ]);
    });
  });
});

describe('failure classification', () => {
  it('counts interrupted enforced outcomes as enforced failures', () => {
    const interrupted = createMockOutcome({ status: 'interrupted' });
    expect(getEnforcedFailures([createMockOutcome(), interrupted])).toEqual([interrupted]);
  });

  it('keeps interrupted outcomes out of code and command failures', () => {
    const result = partitionFailures([createMockOutcome({ status: 'interrupted' })]);
    expect(result.codeFailures).toHaveLength(0);
    expect(result.commandFailures).toHaveLength(0);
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
