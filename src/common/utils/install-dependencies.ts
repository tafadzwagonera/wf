import { execSync, spawnSync } from 'node:child_process';
import type { SpawnSyncOptionsWithStringEncoding } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { detectPackageManager } from './detect-repo-conventions';
import type { PackageManager } from './detect-repo-conventions';
import type { VerificationCommandResult } from './review-verification.types';

const hasPackageJson = (repoDir: string): boolean => fs.existsSync(path.join(repoDir, 'package.json'));

const yarnBerryMinimumMajorVersion = 2;

const installArguments = (packageManager: PackageManager, yarnVersion?: string): string[] => {
  switch (packageManager) {
    case 'bun': return ['install'];
    case 'pnpm': return ['install', '--frozen-lockfile'];
    case 'npm': return ['ci'];
    case 'yarn': {
      const major = Number.parseInt(yarnVersion ?? '', 10);
      return major >= yarnBerryMinimumMajorVersion ? ['install', '--immutable'] : ['install', '--frozen-lockfile'];
    }
  }
};

const installCommand = (packageManager: PackageManager, yarnVersion?: string): string =>
  `${packageManager} ${installArguments(packageManager, yarnVersion).join(' ')}`;

const readYarnVersion = (repoDir: string): string | undefined => {
  try {
    return execSync('yarn --version', { cwd: repoDir, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return undefined;
  }
};

export type DependencyInstallResult
  = | { packageManager: PackageManager; success: true; skipped?: boolean }
    | { packageManager: PackageManager; success: false; warning: string };

export interface VerificationDependencyInstallResult {
  packageManager?: PackageManager;
  result: VerificationCommandResult;
}

export interface VerificationCommandOptions {
  timeoutMs: number;
  maxOutputBytes: number;
}

const isPackageManagerAvailable = (packageManager: PackageManager): boolean => {
  try {
    execSync(`command -v ${packageManager} >/dev/null 2>&1`, { shell: '/bin/sh', stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};

const runInstall = (
  packageManager: PackageManager, installCmd: string, repoDir: string
): DependencyInstallResult => {
  try {
    // No timeout — a cut-off install leaves node_modules in an inconsistent state.
    execSync(installCmd, { cwd: repoDir, stdio: 'inherit' });
    return { packageManager, success: true };
  } catch (err) {
    return {
      packageManager,
      success: false,
      warning: `Dependency install (${installCmd}) failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
};

// Declared async so callers can `await` it uniformly; the install itself runs via execSync.
export const installDependencies = async (repoDir: string): Promise<DependencyInstallResult> => {
  const packageManager = detectPackageManager(repoDir);

  if (!hasPackageJson(repoDir)) {
    return { packageManager, success: true, skipped: true };
  }

  if (!isPackageManagerAvailable(packageManager)) {
    return {
      packageManager,
      success: false,
      warning: `${packageManager} is not available on PATH; skipping dependency install`,
    };
  }

  const yarnVersion = packageManager === 'yarn' ? readYarnVersion(repoDir) : undefined;
  return runInstall(packageManager, installCommand(packageManager, yarnVersion), repoDir);
};

const boundedOutput = (value: string | Buffer | undefined, maxOutputBytes: number): string | undefined => {
  if (value === undefined) return undefined;
  const text = value.toString();
  return text.length > maxOutputBytes ? text.slice(0, maxOutputBytes) : text;
};

const durationSince = (startedAt: number): number => Date.now() - startedAt;

const commandOptions = (repoDir: string, options: VerificationCommandOptions) => ({
  cwd: repoDir, encoding: 'utf-8', timeout: options.timeoutMs, maxBuffer: options.maxOutputBytes,
} satisfies SpawnSyncOptionsWithStringEncoding);

const unavailableInstallResult = (
  packageManager: PackageManager, command: string, startedAt: number,
  result: ReturnType<typeof spawnSync>, maxOutputBytes: number
): VerificationDependencyInstallResult => ({
  packageManager,
  result: {
    command,
    status: 'not-run',
    durationMs: durationSince(startedAt),
    exitCode: result.status ?? undefined,
    signal: result.signal ?? undefined,
    output: boundedOutput(result.stderr, maxOutputBytes),
    reason: result.error?.message ?? `${packageManager} is not available on PATH`,
  },
});

const installResult = (
  packageManager: PackageManager, command: string, startedAt: number,
  result: ReturnType<typeof spawnSync>, maxOutputBytes: number
): VerificationDependencyInstallResult => {
  const timedOut = (result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT'
    || result.signal === 'SIGTERM';
  const succeeded = result.status === 0 && !result.error;
  return verificationInstallResult(packageManager, command, startedAt, result, maxOutputBytes, succeeded, timedOut);
};

const installFailureReason = (result: ReturnType<typeof spawnSync>, timedOut: boolean): string => {
  if (timedOut) return 'Dependency install timed out';
  return result.error?.message ?? 'Dependency install failed';
};

const verificationInstallResult = (packageManager: PackageManager, command: string, startedAt: number, result: ReturnType<typeof spawnSync>, maxOutputBytes: number, succeeded: boolean, timedOut: boolean): VerificationDependencyInstallResult => ({ packageManager, result: { command, status: succeeded ? 'passed' : 'not-run', durationMs: durationSince(startedAt), exitCode: result.status ?? undefined, signal: result.signal ?? undefined, output: boundedOutput([result.stdout, result.stderr].filter(Boolean).join(''), maxOutputBytes), reason: succeeded ? undefined : installFailureReason(result, timedOut) } });

const skippedVerificationInstallResult = (
  packageManager: PackageManager, command: string
): VerificationDependencyInstallResult => ({
  packageManager,
  result: { command, status: 'not-run', durationMs: 0, reason: 'No package.json found; skipping dependency install' },
});

const runVerificationInstall = (
  packageManager: PackageManager, yarnVersion: string | undefined, repoDir: string, options: VerificationCommandOptions
): VerificationDependencyInstallResult => {
  const startedAt = Date.now();
  const args = installArguments(packageManager, yarnVersion);
  const install = spawnSync(packageManager, args, commandOptions(repoDir, options));
  const command = installCommand(packageManager, yarnVersion);
  return installResult(packageManager, command, startedAt, install, options.maxOutputBytes);
};

export const runDependencyInstallForVerification = (
  repoDir: string, options: VerificationCommandOptions
): VerificationDependencyInstallResult => {
  const packageManager = detectPackageManager(repoDir);
  const fallbackCommand = installCommand(packageManager);

  if (!hasPackageJson(repoDir)) return skippedVerificationInstallResult(packageManager, fallbackCommand);

  const startedAt = Date.now();
  const availability = spawnSync(packageManager, ['--version'], commandOptions(repoDir, options));
  if (availability.error || availability.status !== 0) {
    return unavailableInstallResult(packageManager, fallbackCommand, startedAt, availability, options.maxOutputBytes);
  }
  const yarnVersion = packageManager === 'yarn' ? String(availability.stdout).trim() : undefined;
  return runVerificationInstall(packageManager, yarnVersion, repoDir, options);
};
