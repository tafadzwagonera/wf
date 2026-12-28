import { constants } from 'node:os';
import { appendToLogFile } from '../common/logger/log-file-writer';

type TerminationSignal = 'SIGTERM' | 'SIGHUP';

const terminationSignals: readonly TerminationSignal[] = ['SIGTERM', 'SIGHUP'];

const logAndExit = (signal: TerminationSignal): never => {
  const exitCode = 128 + constants.signals[signal];
  appendToLogFile('WARN', `signal.received signal=${signal} exitCode=${exitCode}`, 'termination');
  return process.exit(exitCode);
};

/**
 * Exiting on these signals runs the `exit` hooks, which SIGKILL the tracked child
 * process groups and release repo locks.
 */
export const registerTerminationHandlers = (): void => {
  for (const signal of terminationSignals) {
    process.on(signal, () => logAndExit(signal));
  }
};
