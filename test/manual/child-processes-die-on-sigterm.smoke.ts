/**
 * Manual Test: a detached child registered with the live-child registry dies when wf receives SIGTERM or SIGHUP
 *
 * Run: nr test:manual child-processes-die-on-sigterm.smoke
 *
 * Verifies:
 *   1. The wf-like process exits with 143 after SIGTERM and 129 after SIGHUP
 *   2. The detached `sleep` child it tracked is gone after each signal
 *   3. Under an inherited SIGHUP ignore (as with nohup) the process still exits with 129 and the child is gone
 *
 * Wire up: a ts-node child process loads src/common/utils/live-child-registry and
 * src/bootstrap/termination-handlers by absolute path, spawns a detached `sleep 300`, registers both,
 * and prints `READY <sleep pid>` only after both registrations. This test signals it after that line.
 * Teardown: any surviving sleep process is SIGKILLed by process group. The children run with WF_HOME set to a
 * temp dir, which is removed at the end, so the registry's WARN lines never reach the real ~/.wf/logs.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { constants } from 'node:os';
import { createInterface } from 'node:readline';
import { spawn, type SpawnOptions } from 'node:child_process';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const projectRoot = path.resolve(__dirname, '../..');
const registryPath = path.join(projectRoot, 'src', 'common', 'utils', 'live-child-registry');
const handlersPath = path.join(projectRoot, 'src', 'bootstrap', 'termination-handlers');
const READY_PATTERN = /^READY (\d+)$/;
const STEP_TIMEOUT_MS = 60_000;

const childScript = `
const { spawn } = require('node:child_process');
const { trackLiveChild } = require(${JSON.stringify(registryPath)});
const { registerTerminationHandlers } = require(${JSON.stringify(handlersPath)});
const sleeper = spawn('sleep', ['300'], { detached: true, stdio: 'ignore' });
trackLiveChild(sleeper);
registerTerminationHandlers();
console.log('READY ' + sleeper.pid);
setInterval(() => {}, 1000);
`;

const check = (condition: boolean, message: string, detail?: string): void => {
  if (condition) pass(message);
  else fail(message, detail);
};

const GONE_TIMEOUT_MS = 3000;
const GONE_POLL_INTERVAL_MS = 50;

type Signal = 'SIGTERM' | 'SIGHUP';
type Launcher = 'direct' | 'hangup-ignored';
type SleepState = { pid: number };

const expectedExitCode = (signal: Signal): number => 128 + constants.signals[signal];

const ignoreHangupThenExec = 'trap \'\' HUP; exec "$0" "$@"';

const isGone = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
};

const killGroupQuietly = (pid: number): void => {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    return;
  }
};

const delay = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

const waitUntilGone = async (pid: number): Promise<boolean> => {
  const deadline = Date.now() + GONE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (isGone(pid)) return true;
    await delay(GONE_POLL_INTERVAL_MS);
  }
  return isGone(pid);
};

const nodeArgs = ['-r', 'ts-node/register', '-r', 'tsconfig-paths/register', '-e', childScript];
const wfHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-sigterm-home-'));
const spawnOptions: SpawnOptions = {
  cwd: projectRoot,
  env: { ...process.env, WF_HOME: wfHome },
  stdio: ['ignore', 'pipe', 'inherit'],
};

const spawnChildScript = (launcher: Launcher): ReturnType<typeof spawn> =>
  launcher === 'direct'
    ? spawn(process.execPath, nodeArgs, spawnOptions)
    : spawn('/bin/sh', ['-c', ignoreHangupThenExec, process.execPath, ...nodeArgs], spawnOptions);

const signalOnReady = (wf: ReturnType<typeof spawn>, signal: Signal, state: SleepState): void => {
  if (!wf.stdout) return;
  const lines = createInterface({ input: wf.stdout });
  lines.on('line', (line: string) => {
    const match = READY_PATTERN.exec(line);
    if (!match || state.pid) return;
    state.pid = Number.parseInt(match[1], 10);
    wf.kill(signal);
  });
};

const killOnTimeout = (wf: ReturnType<typeof spawn>, onTimeout: () => void): NodeJS.Timeout =>
  setTimeout(() => {
    wf.kill('SIGKILL');
    onTimeout();
  }, STEP_TIMEOUT_MS);

const runAndSignal = (signal: Signal, launcher: Launcher, state: SleepState): Promise<number | null> =>
  new Promise((resolve, reject) => {
    const wf = spawnChildScript(launcher);
    const timer = killOnTimeout(wf, () =>
      reject(new Error(`${launcher} ${signal}: no READY line or exit within ${STEP_TIMEOUT_MS}ms`)));
    signalOnReady(wf, signal, state);
    wf.once('close', exitCode => {
      clearTimeout(timer);
      resolve(exitCode);
    });
  });

const checkSignal = async (signal: Signal, launcher: Launcher): Promise<void> => {
  const state: SleepState = { pid: 0 };
  const expectedCode = expectedExitCode(signal);
  try {
    const exitCode = await runAndSignal(signal, launcher, state);
    check(exitCode === expectedCode, `${launcher} ${signal}: wf-like process exits with ${expectedCode}`,
      `exit code: ${exitCode}`);
    check(state.pid > 0 && (await waitUntilGone(state.pid)),
      `${launcher} ${signal}: tracked sleep child is gone within ${GONE_TIMEOUT_MS}ms`,
      `sleep pid ${state.pid} still alive`);
  } finally {
    if (state.pid > 0) killGroupQuietly(state.pid);
  }
};

const main = async (): Promise<void> => {
  console.log('\n Detached children die on SIGTERM and SIGHUP\n');
  try {
    await checkSignal('SIGTERM', 'direct');
    await checkSignal('SIGHUP', 'direct');
    await checkSignal('SIGHUP', 'hangup-ignored');
  } finally {
    fs.rmSync(wfHome, { recursive: true, force: true });
  }
  summarise(counts);
};

main().catch((error: unknown) => {
  fail('smoke test crashed', error instanceof Error ? error.message : String(error));
  summarise(counts);
});
