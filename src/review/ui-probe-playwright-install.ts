import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { appendToLogFile } from '../common/logger/log-file-writer';
import { findExecutableOnPath } from '../common/utils/find-executable-on-path';
import { readRuntimeAsset } from '../common/utils/runtime-assets';

const LOG_CONTEXT = 'ui-verification';
const VERSION_FILE_NAME = '.wf-playwright-version';
const LOCK_FILE_NAME = '.install.lock';
const SKIP_ENV_NAME = 'WF_SKIP_PLAYWRIGHT_INSTALL';
const STDERR_TAIL_LENGTH = 2000;
const LOCK_POLL_INTERVAL_MS = 500;
const COMMAND_TIMEOUT_MS = 10 * 60_000;
const LOCK_STALE_AFTER_MS = 3 * COMMAND_TIMEOUT_MS;
const LOCK_WAIT_TIMEOUT_MS = LOCK_STALE_AFTER_MS + 60_000;
const NPM_INSTALL_ARGS = ['install', '--no-package-lock', '--no-audit', '--no-fund'];
const BROWSER_INSTALL_ARGS = ['playwright', 'install', 'chromium'];

export type PlaywrightSetupReason = 'current' | 'missing' | 'version-mismatch' | 'browser-missing';

export type PlaywrightSetupResult
  = | { ok: true; playwrightRoot: string; reason: PlaywrightSetupReason; version: string }
    | { ok: false; reason: string };

export interface RunCommandParams {
  command: string;
  args: string[];
  cwd: string;
}

export interface PlaywrightSetupDeps {
  runCommand: (params: RunCommandParams, signal?: AbortSignal) => Promise<void>;
  findOnPath: (tool: string) => string | undefined;
  resolveChromiumPath: (playwrightRoot: string) => string | undefined;
  readPinnedVersion: () => string;
  lockPollIntervalMs: number;
  lockWaitTimeoutMs: number;
  commandTimeoutMs: number;
}

export interface EnsurePlaywrightParams {
  onInstalling?: (version: string) => void;
  onWaitingForLock?: (lockPath: string) => void;
  deps?: Partial<PlaywrightSetupDeps>;
}

export const resolvePlaywrightRoot = (): string => path.join(os.homedir(), '.wf', 'playwright');

const readPinnedPlaywrightVersion = (): string => {
  const pkg = JSON.parse(readRuntimeAsset('package.json', path.resolve(__dirname, '..', '..', 'package.json'))) as {
    dependencies?: Record<string, string>;
  };
  const version = pkg.dependencies?.playwright;
  if (!version) throw new Error('playwright is not listed in the wf package.json dependencies');
  return version;
};

const resolveChromiumExecutable = (playwrightRoot: string): string | undefined => {
  try {
    const rootRequire = createRequire(path.join(playwrightRoot, 'package.json'));
    const playwright = rootRequire('playwright') as { chromium: { executablePath: () => string } };
    const executable = playwright.chromium.executablePath();
    return fs.existsSync(executable) ? executable : undefined;
  } catch {
    return undefined;
  }
};

const runChildCommand = ({ command, args, cwd }: RunCommandParams, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, signal, killSignal: 'SIGTERM', stdio: ['ignore', 'ignore', 'pipe'], env: process.env });
    let stderrTail = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-STDERR_TAIL_LENGTH);
    });
    child.once('error', reject);
    child.once('close', exitCode => {
      if (exitCode === 0) return resolve();
      reject(new Error(`${command} ${args.join(' ')} exited with code ${exitCode ?? 'unknown'}: ${stderrTail.trim()}`));
    });
  });

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

const describeError = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const defaultDeps: PlaywrightSetupDeps = {
  runCommand: runChildCommand,
  findOnPath: findExecutableOnPath,
  resolveChromiumPath: resolveChromiumExecutable,
  readPinnedVersion: readPinnedPlaywrightVersion,
  lockPollIntervalMs: LOCK_POLL_INTERVAL_MS,
  lockWaitTimeoutMs: LOCK_WAIT_TIMEOUT_MS,
  commandTimeoutMs: COMMAND_TIMEOUT_MS,
};

const readInstalledVersion = (playwrightRoot: string): string | undefined => {
  try {
    return fs.readFileSync(path.join(playwrightRoot, VERSION_FILE_NAME), 'utf8').trim();
  } catch {
    return undefined;
  }
};

const hasPlaywrightPackage = (playwrightRoot: string): boolean =>
  fs.existsSync(path.join(playwrightRoot, 'node_modules', 'playwright', 'package.json'));

const detectReason = (
  playwrightRoot: string, version: string, deps: PlaywrightSetupDeps,
): PlaywrightSetupReason => {
  const installedVersion = readInstalledVersion(playwrightRoot);
  if (installedVersion === undefined || !hasPlaywrightPackage(playwrightRoot)) return 'missing';
  if (installedVersion !== version) return 'version-mismatch';
  return deps.resolveChromiumPath(playwrightRoot) ? 'current' : 'browser-missing';
};

const tryCreateLock = (lockPath: string): boolean => {
  try {
    fs.closeSync(fs.openSync(lockPath, 'wx'));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
};

const lockTimeoutMessage = (lockPath: string): string =>
  `timed out waiting for ${lockPath}; delete it if no other wf install is running`;

const removeStaleLock = (lockPath: string): boolean => {
  try {
    if (Date.now() - fs.statSync(lockPath).mtimeMs <= LOCK_STALE_AFTER_MS) return false;
    fs.rmSync(lockPath, { force: true });
    return true;
  } catch {
    return false;
  }
};

const acquireLock = async (
  playwrightRoot: string, params: EnsurePlaywrightParams, deps: PlaywrightSetupDeps,
): Promise<() => void> => {
  fs.mkdirSync(playwrightRoot, { recursive: true });
  const lockPath = path.join(playwrightRoot, LOCK_FILE_NAME);
  const deadline = Date.now() + deps.lockWaitTimeoutMs;
  let polls = 0;
  while (!tryCreateLock(lockPath)) {
    if (polls++ === 0) params.onWaitingForLock?.(lockPath);
    if (removeStaleLock(lockPath)) continue;
    if (Date.now() >= deadline) throw new Error(lockTimeoutMessage(lockPath));
    await sleep(deps.lockPollIntervalMs);
  }
  return () => fs.rmSync(lockPath, { force: true });
};

const runWithTimeout = async (params: RunCommandParams, deps: PlaywrightSetupDeps): Promise<void> => {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${params.command} ${params.args.join(' ')} timed out after ${deps.commandTimeoutMs / 1000}s`));
      controller.abort();
    }, deps.commandTimeoutMs);
  });
  try {
    await Promise.race([deps.runCommand(params, controller.signal), timedOut]);
  } finally {
    clearTimeout(timer);
  }
};

const installBrowser = (playwrightRoot: string, deps: PlaywrightSetupDeps): Promise<void> =>
  runWithTimeout({ command: 'npx', args: BROWSER_INSTALL_ARGS, cwd: playwrightRoot }, deps);

const installPackageAndBrowser = async (
  playwrightRoot: string, version: string, deps: PlaywrightSetupDeps,
): Promise<void> => {
  const manifest = { name: 'wf-playwright', private: true, dependencies: { playwright: version } };
  fs.writeFileSync(path.join(playwrightRoot, 'package.json'), JSON.stringify(manifest, null, 2));
  await runWithTimeout({ command: 'npm', args: NPM_INSTALL_ARGS, cwd: playwrightRoot }, deps);
  await installBrowser(playwrightRoot, deps);
  fs.writeFileSync(path.join(playwrightRoot, VERSION_FILE_NAME), version);
};

const missingToolResult = (deps: PlaywrightSetupDeps): PlaywrightSetupResult | undefined => {
  const missingTool = ['npm', 'npx'].find(tool => !deps.findOnPath(tool));
  if (!missingTool) return undefined;
  return { ok: false, reason: `${missingTool} was not found on PATH; install Node.js to use UI verification` };
};

const performInstall = (
  reason: Exclude<PlaywrightSetupReason, 'current'>, playwrightRoot: string, version: string, deps: PlaywrightSetupDeps,
): Promise<void> =>
  reason === 'browser-missing'
    ? installBrowser(playwrightRoot, deps)
    : installPackageAndBrowser(playwrightRoot, version, deps);

const installWhileLocked = async (
  playwrightRoot: string, version: string, params: EnsurePlaywrightParams, deps: PlaywrightSetupDeps,
): Promise<PlaywrightSetupResult> => {
  const reason = detectReason(playwrightRoot, version, deps);
  appendToLogFile('DEBUG', `ui-verification.playwright reason=${reason}`, LOG_CONTEXT);
  if (reason === 'current') return { ok: true, playwrightRoot, reason, version };
  const missingTool = missingToolResult(deps);
  if (missingTool) return missingTool;
  params.onInstalling?.(version);
  await performInstall(reason, playwrightRoot, version, deps);
  return { ok: true, playwrightRoot, reason, version };
};

const installUnderLock = async (
  playwrightRoot: string, version: string, params: EnsurePlaywrightParams, deps: PlaywrightSetupDeps,
): Promise<PlaywrightSetupResult> => {
  const release = await acquireLock(playwrightRoot, params, deps);
  try {
    return await installWhileLocked(playwrightRoot, version, params, deps);
  } finally {
    release();
  }
};

const skippedResult = (): PlaywrightSetupResult => ({
  ok: false,
  reason: `Playwright install skipped because ${SKIP_ENV_NAME}=1`,
});

const isSkipRequested = (): boolean => process.env[SKIP_ENV_NAME] === '1';

const failedResult = (error: unknown): PlaywrightSetupResult => {
  const reason = `Playwright install failed: ${describeError(error)}`;
  appendToLogFile('WARN', `ui-verification.playwright_install_failed reason=${reason}`, LOG_CONTEXT);
  return { ok: false, reason };
};

const resolveSkipped = (
  playwrightRoot: string, version: string, params: EnsurePlaywrightParams, deps: PlaywrightSetupDeps,
): PlaywrightSetupResult => {
  const reason = detectReason(playwrightRoot, version, deps);
  appendToLogFile('DEBUG', `ui-verification.playwright reason=${reason}`, LOG_CONTEXT);
  if (reason === 'current') return { ok: true, playwrightRoot, reason, version };
  params.onInstalling?.(version);
  return skippedResult();
};

export const ensurePlaywrightReady = async (
  params: EnsurePlaywrightParams = {},
): Promise<PlaywrightSetupResult> => {
  const deps = { ...defaultDeps, ...params.deps };
  const playwrightRoot = resolvePlaywrightRoot();
  try {
    const version = deps.readPinnedVersion();
    return isSkipRequested()
      ? resolveSkipped(playwrightRoot, version, params, deps)
      : await installUnderLock(playwrightRoot, version, params, deps);
  } catch (error) {
    return failedResult(error);
  }
};

const clearInstallDir = (playwrightRoot: string): void => {
  for (const entry of fs.readdirSync(playwrightRoot)) {
    if (entry !== LOCK_FILE_NAME) fs.rmSync(path.join(playwrightRoot, entry), { recursive: true, force: true });
  }
};

const reinstallUnderLock = async (
  playwrightRoot: string, params: EnsurePlaywrightParams, deps: PlaywrightSetupDeps,
): Promise<PlaywrightSetupResult> => {
  const version = deps.readPinnedVersion();
  const release = await acquireLock(playwrightRoot, params, deps);
  try {
    clearInstallDir(playwrightRoot);
    appendToLogFile('DEBUG', 'ui-verification.playwright reason=missing', LOG_CONTEXT);
    params.onInstalling?.(version);
    await installPackageAndBrowser(playwrightRoot, version, deps);
    return { ok: true, playwrightRoot, reason: 'missing', version };
  } finally {
    release();
  }
};

export const reinstallPlaywright = async (params: EnsurePlaywrightParams = {}): Promise<PlaywrightSetupResult> => {
  if (isSkipRequested()) return skippedResult();
  const deps = { ...defaultDeps, ...params.deps };
  try {
    return missingToolResult(deps) ?? await reinstallUnderLock(resolvePlaywrightRoot(), params, deps);
  } catch (error) {
    return failedResult(error);
  }
};
