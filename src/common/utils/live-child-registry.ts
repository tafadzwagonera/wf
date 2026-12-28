import type { ChildProcess } from 'node:child_process';
import { appendToLogFile } from '../logger/log-file-writer';
import { signalProcessTree } from './signal-process-tree';

const liveChildren = new Set<ChildProcess>();

const untrackIfNeverSpawned = (child: ChildProcess): void => {
  if (child.pid === undefined) liveChildren.delete(child);
};

const untrackOnStdioClose = (child: ChildProcess): void => {
  child.once('close', () => liveChildren.delete(child));
};

export const trackLiveChild = (child: ChildProcess): void => {
  liveChildren.add(child);
  untrackOnStdioClose(child);
  child.once('error', () => untrackIfNeverSpawned(child));
};

/**
 * Synchronously SIGKILL the process group of every tracked child. Registered
 * against the `exit` event, where timers cannot fire, so there is no grace
 * period before SIGKILL; that choice is an unmeasured default.
 */
export const killLiveChildrenSync = (): void => {
  for (const child of liveChildren) {
    appendToLogFile('WARN', `live-child.kill-sent pid=${child.pid}`, 'live-child-registry');
    signalProcessTree(child, 'SIGKILL');
  }
  liveChildren.clear();
};

process.on('exit', killLiveChildrenSync);
