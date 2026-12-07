import { spawn, ChildProcess } from 'child_process';
import { DEV_SERVER_STOP_GRACE_MS } from '../common/constant';
import { appendToLogFile } from '../common/logger/log-file-writer';
import { ExecutionError } from '../common/utils/errors';
import { registerSigintHandler } from '../common/utils/sigint-registry';
import { signalProcessTree } from '../common/utils/signal-process-tree';

const POLL_INTERVAL_MS = 500;
const PROBE_TIMEOUT_MS = 500;
const OUTPUT_TAIL_LENGTH = 4000;
const LOG_CONTEXT = 'ui-verification';

export interface StartDevServerParams {
  command: string;
  url: string;
  cwd: string;
  readyTimeoutMs: number;
  env?: Record<string, string>;
}

export interface DevServerHandle {
  url: string;
  pid: number;
  stop(): Promise<void>;
  outputTail(): string;
}

type ReadinessOutcome = 'ready' | 'timeout' | 'exited';

interface WaitForHttpParams {
  url: string;
  timeoutMs: number;
  isStillRunning: () => boolean;
}

const answers = (url: string): Promise<boolean> =>
  fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) }).then(
    () => true,
    () => false,
  );

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

const waitForHttp = async ({ url, timeoutMs, isStillRunning }: WaitForHttpParams): Promise<ReadinessOutcome> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isStillRunning()) return 'exited';
    if (await answers(url)) return 'ready';
    await sleep(POLL_INTERVAL_MS);
  }
  return 'timeout';
};

const hasExited = (child: ChildProcess): boolean => child.exitCode !== null || child.signalCode !== null;

const waitForExit = (child: ChildProcess, timeoutMs: number): Promise<boolean> => {
  if (hasExited(child)) return Promise.resolve(true);
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
};

const terminate = async (child: ChildProcess): Promise<void> => {
  signalProcessTree(child, 'SIGTERM');
  const exited = await waitForExit(child, DEV_SERVER_STOP_GRACE_MS);
  signalProcessTree(child, 'SIGKILL');
  if (!exited) await waitForExit(child, DEV_SERVER_STOP_GRACE_MS);
};

const spawnServer = ({ command, cwd, env }: Pick<StartDevServerParams, 'command' | 'cwd' | 'env'>): ChildProcess =>
  spawn(command, {
    cwd, shell: true, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env },
  });

const createHandle = (url: string, child: ChildProcess, tail: () => string): DevServerHandle => {
  let stopping: Promise<void> | undefined;
  let disposeSigint: () => void = () => undefined;
  const stop = (): Promise<void> => {
    stopping ??= terminate(child).then(() => {
      disposeSigint();
      appendToLogFile('INFO', `dev-server.stop pid=${child.pid} url=${url}`, LOG_CONTEXT);
    });
    return stopping;
  };
  disposeSigint = registerSigintHandler(() => {
    stop().catch(() => undefined);
  });
  return { url, pid: child.pid ?? 0, outputTail: tail, stop };
};

const failureMessage = (outcome: ReadinessOutcome, params: StartDevServerParams, tail: string): string => {
  const reason = outcome === 'exited'
    ? `Dev server exited before ${params.url} answered`
    : `Dev server did not answer at ${params.url} within ${params.readyTimeoutMs}ms`;
  return `${reason}. Last output:\n${tail}`;
};

const collectOutput = (child: ChildProcess): (() => string) => {
  let output = '';
  const append = (chunk: Buffer): void => {
    output = (output + chunk.toString()).slice(-OUTPUT_TAIL_LENGTH);
  };
  child.stdout?.on('data', append);
  child.stderr?.on('data', append);
  child.once('error', error => append(Buffer.from(`spawn failed: ${error.message}`)));
  return () => output;
};

const assertUrlIsFree = async (url: string): Promise<void> => {
  if (!(await answers(url))) return;
  throw new ExecutionError(`Something already answers at ${url}; stop it or change stages.review.verifyUi.serve.url`);
};

const awaitReady = async (
  params: StartDevServerParams, child: ChildProcess, handle: DevServerHandle,
): Promise<void> => {
  const { url, readyTimeoutMs } = params;
  const outcome = await waitForHttp({ url, timeoutMs: readyTimeoutMs, isStillRunning: () => !hasExited(child) });
  if (outcome === 'ready') {
    appendToLogFile('INFO', `dev-server.ready pid=${handle.pid} url=${url}`, LOG_CONTEXT);
    return;
  }
  await handle.stop();
  throw new ExecutionError(failureMessage(outcome, params, handle.outputTail()));
};

export const startDevServer = async (params: StartDevServerParams): Promise<DevServerHandle> => {
  const { command, url, cwd, env } = params;
  await assertUrlIsFree(url);
  const child = spawnServer({ command, cwd, env });
  appendToLogFile('INFO', `dev-server.start command=${command} url=${url} cwd=${cwd}`, LOG_CONTEXT);
  const handle = createHandle(url, child, collectOutput(child));
  await awaitReady(params, child, handle);
  return handle;
};
