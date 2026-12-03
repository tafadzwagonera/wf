import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { appendToLogFile } from '../logger/log-file-writer';
import type { PackageManager } from '../types/detection.schema';

const VERSION_TIMEOUT_MS = 5000;
const LOG_CONTEXT = 'detect';

export interface VerifyPackageManagerParams {
  packageManager: PackageManager;
  projectRoot: string;
  workspaceRoot?: string;
}

export type PackageManagerVerification
  = | { ok: true; version: string }
    | { ok: false; reason: 'missing' | 'version-mismatch' | 'failed'; detail: string };

const runVersion = (binary: string, cwd: string): string =>
  execFileSync(binary, ['--version'], {
    cwd,
    timeout: VERSION_TIMEOUT_MS,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();

const isMissingBinary = (error: unknown): boolean => (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';

const describeError = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const isCorepackActive = (cwd: string): boolean => {
  try {
    runVersion('corepack', cwd);
    return true;
  } catch {
    return false;
  }
};

const readDeclaredVersionAt = (projectRoot: string, packageManager: PackageManager): string | null => {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf-8')) as {
      packageManager?: unknown;
    };
    const declared = pkg.packageManager;
    if (typeof declared !== 'string' || !declared.startsWith(`${packageManager}@`)) return null;
    return declared.slice(packageManager.length + 1).split('+')[0] || null;
  } catch {
    return null;
  }
};

const readDeclaredVersion = (params: VerifyPackageManagerParams): string | null =>
  readDeclaredVersionAt(params.projectRoot, params.packageManager)
  ?? (params.workspaceRoot ? readDeclaredVersionAt(params.workspaceRoot, params.packageManager) : null);

/**
 * Read the installed version of a package manager by running `<pm> --version`.
 *
 * @param packageManager - Tool to run
 * @param cwd - Directory to run in
 * @returns The trimmed version, or null when the tool is missing or fails
 */
export const readInstalledPackageManagerVersion = (packageManager: PackageManager, cwd: string): string | null => {
  try {
    return runVersion(packageManager, cwd);
  } catch {
    return null;
  }
};

const failedVersionRead = (packageManager: PackageManager, error: unknown): PackageManagerVerification => {
  const missing = isMissingBinary(error);
  appendToLogFile('WARN', `package-manager.verify pm=${packageManager} reason=${missing ? 'missing' : 'failed'}`, LOG_CONTEXT);
  if (missing) return { ok: false, reason: 'missing', detail: `${packageManager} was not found on PATH` };
  return { ok: false, reason: 'failed', detail: `${packageManager} --version failed: ${describeError(error)}` };
};

const hasSameMajor = (declared: string, installed: string): boolean =>
  declared === installed || declared.split('.')[0] === installed.split('.')[0];

const versionMismatch = (
  packageManager: PackageManager, version: string, declared: string,
): PackageManagerVerification => ({
  ok: false,
  reason: 'version-mismatch',
  detail: `${packageManager} ${version} is installed but package.json declares ${declared} and Corepack is not active`,
});

/**
 * Check that a package manager binary runs and matches the version declared in package.json.
 *
 * @param params - The tool and the directory whose package.json declares its version
 * @returns The installed version, or why the tool cannot be used
 */
export const verifyPackageManager = (params: VerifyPackageManagerParams): PackageManagerVerification => {
  const { packageManager, projectRoot } = params;
  let version: string;
  try {
    version = runVersion(packageManager, projectRoot);
  } catch (error) {
    return failedVersionRead(packageManager, error);
  }
  const declared = readDeclaredVersion(params);
  const matches = declared === null || hasSameMajor(declared, version) || isCorepackActive(projectRoot);
  return matches ? { ok: true, version } : versionMismatch(packageManager, version, declared);
};
