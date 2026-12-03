import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const LOCK_POLL_INTERVAL_MS = 500;
const LOCK_STALE_AFTER_MS = 15 * 60_000;
const LOCK_WAIT_TIMEOUT_MS = LOCK_STALE_AFTER_MS + 60_000;

export const resolvePackageManagerInstallLockPath = (): string =>
  path.join(os.homedir(), '.wf', 'package-manager-install.lock');

const tryCreateLock = (lockPath: string): boolean => {
  try {
    fs.closeSync(fs.openSync(lockPath, 'wx'));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
};

const removeStaleLock = (lockPath: string): boolean => {
  try {
    if (Date.now() - fs.statSync(lockPath).mtimeMs <= LOCK_STALE_AFTER_MS) return false;
    fs.rmSync(lockPath, { force: true });
    return true;
  } catch {
    return false;
  }
};

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Take the machine-wide package manager install lock, waiting for another wf run to finish.
 *
 * @param params - Optional lock path, poll interval and wait limit (defaults suit real installs)
 * @returns A release function that removes the lock; throws when the wait limit passes
 */
export const acquirePackageManagerInstallLock = async (
  params: { lockPath?: string; pollIntervalInMs?: number; waitTimeoutInMs?: number } = {},
): Promise<() => void> => {
  const lockPath = params.lockPath ?? resolvePackageManagerInstallLockPath();
  const deadline = Date.now() + (params.waitTimeoutInMs ?? LOCK_WAIT_TIMEOUT_MS);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  while (!tryCreateLock(lockPath)) {
    if (removeStaleLock(lockPath)) continue;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${lockPath}; delete it if no other wf install is running`);
    await sleep(params.pollIntervalInMs ?? LOCK_POLL_INTERVAL_MS);
  }
  return () => fs.rmSync(lockPath, { force: true });
};
