import { CliPresenter } from '../presentation/cli-presenter.service';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { UserCancelledError, ValidationError } from '../errors/app.error';
import { appendToLogFile } from '../logger/log-file-writer';
import type { PromptService } from '../presentation/prompt.service';
import { packageManagerSchema, type PackageManager, type PackageManagerSource } from '../types/detection.schema';
import { hasPackageManagerEvidence, resolvePackageManager } from './detect-repo-conventions';
import { findExecutableOnPath } from './find-executable-on-path';
import {
  installPackageManager, packageManagerInstallers, pinPackageManagerField, refreshPathAfterInstall,
} from './install-package-manager';
import { acquirePackageManagerInstallLock } from './package-manager-install-lock';
import { getPackageManagerChoice, recordPackageManagerChoice, type PackageManagerChoice } from './package-manager-run-state';
import { registerSigintHandler } from './sigint-registry';
import { verifyPackageManager, type PackageManagerVerification } from './verify-package-manager';

const LOG_CONTEXT = 'detect';
const NONE_CHOICE = 'none';
const INSTALL_ENV_NAME = 'WF_INSTALL_PACKAGE_MANAGER';
const allPackageManagers: readonly PackageManager[] = ['npm', 'yarn', 'pnpm', 'bun', 'deno'];
const pinnablePackageManagers: readonly PackageManager[] = ['yarn', 'pnpm'];

export interface EnsurePackageManagerParams {
  repoDir: string;
  silent?: boolean;
  prompts: PackageManagerPrompts;
  presenter?: CliPresenter;
}

export type EnsurePackageManagerOutcome
  = | { status: 'not-applicable' }
    | { status: 'available'; packageManager: PackageManager; version?: string }
    | { status: 'installed'; packageManager: PackageManager; version: string }
    | { status: 'unavailable'; packageManager: PackageManager; reason: string };

type Choice = PackageManager | typeof NONE_CHOICE;

const isInteractive = (silent?: boolean): boolean => !silent && Boolean(process.stdin.isTTY && process.stdout.isTTY);

const readEnvChoice = (): Choice | undefined => {
  const raw = process.env[INSTALL_ENV_NAME];
  if (!raw) return undefined;
  if (raw === NONE_CHOICE) return NONE_CHOICE;
  const parsed = packageManagerSchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  throw new ValidationError(`${INSTALL_ENV_NAME} must be one of: ${[...allPackageManagers, NONE_CHOICE].join(', ')} (got "${raw}")`);
};

const buildChoices = (detected: PackageManager) => [
  detected,
  ...allPackageManagers.filter(pm => pm !== detected),
].map(pm => ({
  name: `${pm}${pm === detected ? ' (detected)' : ''} — ${packageManagerInstallers[pm]}`,
  value: pm,
})).concat([{ name: 'None, continue without one', value: NONE_CHOICE as PackageManager }]);

export interface InstallChoiceQuestion {
  message: string;
  choices: Array<{ name: string; value: string }>;
  defaultValue: PackageManager;
}

export interface PackageManagerPrompts {
  chooseInstall: (question: InstallChoiceQuestion) => Promise<string>;
  confirmPin: (message: string) => Promise<boolean>;
}

export const createPackageManagerPrompts = (promptService: PromptService): PackageManagerPrompts => ({
  chooseInstall: ({ message, choices, defaultValue }) => (
    promptService.select({ message, choices, default: defaultValue })
  ),
  confirmPin: message => promptService.confirm({ message, default: false }),
});

const promptForChoice = async (
  params: { repoDir: string; detected: PackageManager; source: string }, prompts: PackageManagerPrompts,
): Promise<Choice> => {
  const choice = await prompts.chooseInstall({
    message: `No package manager found for ${path.basename(params.repoDir)} (${params.detected} declared by ${params.source}). Install one?`,
    choices: buildChoices(params.detected),
    defaultValue: params.detected,
  });
  return choice as Choice;
};

const readDeclaredVersion = (dir: string, packageManager: PackageManager): string | undefined => {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf-8')) as {
      packageManager?: unknown; engines?: Record<string, unknown>;
    };
    if (typeof pkg.packageManager === 'string' && pkg.packageManager.startsWith(`${packageManager}@`)) {
      return pkg.packageManager.slice(packageManager.length + 1).split('+')[0];
    }
    const engine = pkg.engines?.[packageManager];
    return typeof engine === 'string' && /^\d+(?:\.\d+){0,2}$/.test(engine) ? engine : undefined;
  } catch {
    return undefined;
  }
};

const verifyUnderLock = async (packageManager: PackageManager, projectRoot: string) => {
  const release = await acquirePackageManagerInstallLock();
  try {
    return verifyPackageManager({ packageManager, projectRoot });
  } finally {
    release();
  }
};

const markUnavailable = (
  params: { repoDir: string; packageManager: PackageManager; source: string; reason: string },
): EnsurePackageManagerOutcome => {
  appendToLogFile('WARN', `package-manager.missing pm=${params.packageManager} source=${params.source}`, LOG_CONTEXT);
  recordPackageManagerChoice(params.repoDir, { status: 'unavailable', packageManager: params.packageManager, reason: params.reason });
  return { status: 'unavailable', packageManager: params.packageManager, reason: params.reason };
};

interface InstallRun {
  repoDir: string;
  projectRoot: string;
  pinRoot: string;
  chosen: PackageManager;
  detected: PackageManager;
  source: PackageManagerSource;
  silent?: boolean;
  presenter: CliPresenter;
  canPin: boolean;
  prompts: PackageManagerPrompts;
  isCancelled: () => boolean;
  setKill: (kill: () => void) => void;
}

const announce = (run: Pick<InstallRun, 'silent' | 'presenter'>, line: string): void => {
  if (!run.silent) run.presenter.progress(`  ${line}`);
};

const maybePin = async (run: InstallRun, version: string): Promise<void> => {
  if (!run.canPin || !pinnablePackageManagers.includes(run.chosen)) return;
  const packageJsonPath = path.join(run.pinRoot, 'package.json');
  if (!fs.existsSync(packageJsonPath)) return;
  const value = `${run.chosen}@${version}`;
  if (await run.prompts.confirmPin(`Add packageManager: ${value} to package.json?`)) pinPackageManagerField({ packageJsonPath, value });
};

const recordInstalled = (run: InstallRun, version: string): EnsurePackageManagerOutcome => {
  recordPackageManagerChoice(run.repoDir, { status: 'installed', packageManager: run.chosen });
  return { status: 'installed', packageManager: run.chosen, version };
};

const failInstall = (run: InstallRun, reason: string): EnsurePackageManagerOutcome =>
  markUnavailable({ repoDir: run.repoDir, packageManager: run.detected, source: run.source, reason });

const runInstaller = (run: InstallRun): ReturnType<typeof installPackageManager> =>
  installPackageManager({
    packageManager: run.chosen,
    version: readDeclaredVersion(run.projectRoot, run.chosen),
    onCommand: commandLine => announce(run, `Running: ${commandLine}`),
    onSpawn: run.setKill,
  });

const verifyInstalled = async (run: InstallRun): Promise<EnsurePackageManagerOutcome> => {
  const verified = verifyPackageManager({ packageManager: run.chosen, projectRoot: run.projectRoot });
  if (!verified.ok) return failInstall(run, `${run.chosen} was installed but still fails: ${verified.detail}`);
  announce(run, `${run.chosen} ${verified.version} at ${findExecutableOnPath(run.chosen) ?? 'PATH'}`);
  await maybePin(run, verified.version);
  return recordInstalled(run, verified.version);
};

const installAndVerify = async (run: InstallRun): Promise<EnsurePackageManagerOutcome> => {
  const outcome = await runInstaller(run);
  if (run.isCancelled()) throw new UserCancelledError();
  if (!outcome.ok) {
    announce(run, outcome.detail);
    return failInstall(run, `${run.chosen} install failed: ${outcome.detail}`);
  }
  refreshPathAfterInstall({ packageManager: run.chosen, nodeBinDir: outcome.nodeBinDir });
  return verifyInstalled(run);
};

const runInstall = async (run: InstallRun): Promise<EnsurePackageManagerOutcome> => {
  const release = await acquirePackageManagerInstallLock();
  try {
    const existing = verifyPackageManager({ packageManager: run.chosen, projectRoot: run.projectRoot });
    return existing.ok ? recordInstalled(run, existing.version) : await installAndVerify(run);
  } finally {
    release();
  }
};

const resolveChoice = async (params: {
  repoDir: string; detected: PackageManager; source: string; silent?: boolean; prompts: PackageManagerPrompts;
}): Promise<Choice> => {
  const fromEnv = readEnvChoice();
  if (fromEnv) return fromEnv;
  return isInteractive(params.silent) ? promptForChoice(params, params.prompts) : NONE_CHOICE;
};

interface MissingPackageManager {
  repoDir: string;
  projectRoot: string;
  pinRoot: string;
  detected: PackageManager;
  source: PackageManagerSource;
}

const markUnusable = (repoDir: string, packageManager: PackageManager, reason: string): EnsurePackageManagerOutcome => {
  appendToLogFile('WARN', `package-manager.unusable pm=${packageManager}`, LOG_CONTEXT);
  recordPackageManagerChoice(repoDir, { status: 'unavailable', packageManager, reason });
  return { status: 'unavailable', packageManager, reason };
};

const availableOutcome = (packageManager: PackageManager, version?: string): EnsurePackageManagerOutcome =>
  ({ status: 'available', packageManager, version });

const warnProbeFailed = (packageManager: PackageManager, detail: string): EnsurePackageManagerOutcome => {
  appendToLogFile('WARN', `package-manager.probe-failed pm=${packageManager} detail=${detail}`, LOG_CONTEXT);
  return availableOutcome(packageManager);
};

const outcomeFromChoice = (choice: PackageManagerChoice): EnsurePackageManagerOutcome =>
  choice.status === 'installed'
    ? availableOutcome(choice.packageManager)
    : { status: 'unavailable', packageManager: choice.packageManager, reason: choice.reason };

const settleVerification = (
  params: { repoDir: string; detected: PackageManager; verification: PackageManagerVerification },
): EnsurePackageManagerOutcome | undefined => {
  const { repoDir, detected, verification } = params;
  if (verification.ok) return availableOutcome(detected, verification.version);
  if (verification.reason === 'failed') return warnProbeFailed(detected, verification.detail);
  return verification.reason === 'missing' ? undefined : markUnusable(repoDir, detected, verification.detail);
};

const findMissingPackageManager = async (
  repoDir: string,
): Promise<{ outcome: EnsurePackageManagerOutcome } | { missing: MissingPackageManager }> => {
  const { project, packageManager: detected, source } = resolvePackageManager(repoDir);
  if (!project) return { outcome: { status: 'not-applicable' } };
  const verification = verifyPackageManager({
    packageManager: detected, projectRoot: project.dir, workspaceRoot: project.workspaceRoot,
  });
  const settled = settleVerification({ repoDir, detected, verification });
  if (settled) return { outcome: settled };
  const recheck = await verifyUnderLock(detected, project.dir);
  if (recheck.ok) return { outcome: availableOutcome(detected, recheck.version) };
  const pinRoot = project.workspaceRoot ?? project.dir;
  return { missing: { repoDir, projectRoot: project.dir, pinRoot, detected, source } };
};

interface SigintGuard {
  isCancelled: () => boolean;
  setKill: (kill: () => void) => void;
  dispose: () => void;
}

const guardSigint = (): SigintGuard => {
  let cancelled = false;
  let kill: (() => void) | undefined;
  const dispose = registerSigintHandler(() => {
    cancelled = true;
    kill?.();
  });
  const setKill = (next: () => void): void => {
    kill = next;
  };
  return { isCancelled: () => cancelled, setKill, dispose };
};

const declineInstall = (missing: MissingPackageManager): EnsurePackageManagerOutcome => {
  const { repoDir, detected, source } = missing;
  const reason = `${detected} is not installed and no install was chosen`;
  return markUnavailable({ repoDir, packageManager: detected, source, reason });
};

interface MissingContext {
  silent?: boolean;
  prompts: PackageManagerPrompts;
  presenter: CliPresenter;
  guard: SigintGuard;
}

const throwIfCancelled = (guard: SigintGuard): void => {
  if (guard.isCancelled()) throw new UserCancelledError();
};

const chooseTarget = async (missing: MissingPackageManager, context: MissingContext): Promise<Choice> => {
  const choice = await resolveChoice({ ...missing, silent: context.silent, prompts: context.prompts });
  throwIfCancelled(context.guard);
  return choice;
};

const installChosen = async (
  missing: MissingPackageManager, chosen: PackageManager, context: MissingContext,
): Promise<EnsurePackageManagerOutcome> => {
  const { silent, prompts, presenter, guard } = context;
  const canPin = !hasPackageManagerEvidence(missing.pinRoot) && isInteractive(silent) && !process.env[INSTALL_ENV_NAME];
  const result = await runInstall({ ...missing, chosen, silent, prompts, presenter, canPin, ...guard });
  throwIfCancelled(guard);
  return result;
};

const handleMissing = async (
  missing: MissingPackageManager, params: EnsurePackageManagerParams & { presenter: CliPresenter },
): Promise<EnsurePackageManagerOutcome> => {
  const context = { silent: params.silent, prompts: params.prompts, presenter: params.presenter, guard: guardSigint() };
  try {
    const choice = await chooseTarget(missing, context);
    return choice === NONE_CHOICE ? declineInstall(missing) : await installChosen(missing, choice, context);
  } finally {
    context.guard.dispose();
  }
};

/**
 * Offer to install a missing package manager once per run, before a stage runs its commands.
 *
 * @param params - Repository directory, silent flag, prompts and an optional presenter for install lines
 * @returns What happened; a declined or failed install is recorded so later stages skip package manager commands
 */
export const ensurePackageManagerAvailable = async (
  params: EnsurePackageManagerParams,
): Promise<EnsurePackageManagerOutcome> => {
  const presenter = params.presenter ?? new CliPresenter();
  const recorded = getPackageManagerChoice(params.repoDir);
  if (recorded) return outcomeFromChoice(recorded);
  const found = await findMissingPackageManager(params.repoDir);
  return 'outcome' in found ? found.outcome : handleMissing(found.missing, { ...params, presenter });
};
