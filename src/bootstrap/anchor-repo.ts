import * as fs from 'node:fs';
import * as path from 'node:path';
import { ConfigurationError } from '../common/errors/app.error';
import { appendToLogFile } from '../common/logger/log-file-writer';
import { resolveExistingRepoDir } from '../common/utils/repo-resolution';
import { getWfReposDirs } from '../common/utils/wf-paths';
import { findRepoFlag, findRepoFlagIndex, INLINE_REPOS_PREFIX, resolveOrThrow } from './resolve-config-cwd';

const multiRepoCommands = new Set(['issue', 'issue:implement', 'issue:plan', 'issue:review']);
const silentFlags = new Set(['-s', '--silent']);
const DETECT_FLAG = '--detect';
const ANCHOR_LOG_CONTEXT = 'anchor';

export type ConfirmAnchor = (message: string) => Promise<boolean>;

export interface ResolveAnchorArgvOptions {
  argv: string[];
  cwd: string;
  isInteractive: boolean;
  confirm: ConfirmAnchor;
}

/**
 * Prompt the user with a yes/no question, loading inquirer only when a prompt is needed.
 *
 * @param message - Question shown to the user
 * @returns True when the user answers yes
 */
export const confirmAnchor: ConfirmAnchor = async message => {
  const { default: inquirer } = await import('inquirer');
  const { confirmed } = await inquirer.prompt([{ type: 'confirm', name: 'confirmed', message, default: true }]);
  return confirmed;
};

/**
 * Find the command name in raw CLI argv.
 *
 * @param argv - Raw CLI argv values without the node and script entries
 * @returns The first non-flag token, or undefined when there is none
 */
export const findCommandName = (argv: string[]): string | undefined => argv.find(arg => !arg.startsWith('-'));

/**
 * Decide whether the anchor-repo rules apply to this invocation.
 *
 * @param argv - Raw CLI argv values without the node and script entries
 * @returns True only for issue, issue:implement, issue:plan and issue:review without --detect
 */
export const requiresAnchor = (argv: string[]): boolean => {
  const commandName = findCommandName(argv);
  if (!commandName || !multiRepoCommands.has(commandName)) return false;
  return !argv.some(arg => arg === DETECT_FLAG || arg.startsWith(`${DETECT_FLAG}=`));
};

type CwdPlacement = { location: 'outside' } | { location: 'inside' | 'nested'; repoRoot: string };

const realpathOrResolved = (target: string): string => {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
};

const placeCwd = (cwd: string): CwdPlacement => {
  const resolvedCwd = realpathOrResolved(cwd);
  for (const base of getWfReposDirs().map(realpathOrResolved)) {
    const relative = path.relative(base, resolvedCwd);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) continue;
    const [repoName, ...deeper] = relative.split(path.sep);
    return { location: deeper.length > 0 ? 'nested' : 'inside', repoRoot: path.join(base, repoName) };
  }
  return { location: 'outside' };
};

const logAnchorMessage = (level: 'WARN' | 'ERROR', message: string): void =>
  appendToLogFile(level, message, ANCHOR_LOG_CONTEXT);

const nestedMessage = (repoRoot: string, argv: string[]): string =>
  findRepoFlagIndex(argv) < 0
    ? `Run from the repo root ${repoRoot} or pass -r`
    : `Run from the repo root ${repoRoot}; the anchor is the repo root, not a nested directory`;

const failNested = (repoRoot: string, argv: string[]): never => {
  const message = nestedMessage(repoRoot, argv);
  logAnchorMessage('ERROR', message);
  throw new ConfigurationError(message);
};

const injectAnchor = (argv: string[], cwd: string): string[] => {
  const flagIndex = findRepoFlagIndex(argv);
  const injected = argv[flagIndex].startsWith(INLINE_REPOS_PREFIX) ? [`${INLINE_REPOS_PREFIX}${cwd}`] : ['-r', cwd];
  return [...argv.slice(0, flagIndex), ...injected, ...argv.slice(flagIndex)];
};

const pullRequestSegments = new Set(['pull', 'pull-requests']);

const findPullRequestRepoName = (argv: string[]): string | undefined => {
  const url = argv.find(arg => /^https?:\/\//.test(arg));
  if (!url || !URL.canParse(url)) return undefined;
  const segments = new URL(url).pathname.split('/').filter(Boolean);
  const marker = segments.findIndex(segment => pullRequestSegments.has(segment));
  return marker > 0 ? segments[marker - 1] : undefined;
};

const isPullRequestFromOtherRepo = (argv: string[], cwd: string): boolean => {
  if (findCommandName(argv) !== 'issue:review') return false;
  const repoName = findPullRequestRepoName(argv);
  return repoName !== undefined && repoName.toLowerCase() !== path.basename(cwd).toLowerCase();
};

const resolveInside = (argv: string[], cwd: string): string[] => {
  const firstRepo = findRepoFlag(argv);
  if (!firstRepo) return argv;
  if (isPullRequestFromOtherRepo(argv, cwd)) return argv;
  const resolvedFirst = resolveExistingRepoDir(firstRepo, cwd);
  if (resolvedFirst && path.resolve(resolvedFirst) === path.resolve(cwd)) return argv;
  return injectAnchor(argv, cwd);
};

const confirmFirstRepo = async (firstRepo: string, confirm: ConfirmAnchor): Promise<void> => {
  if (await confirm(`Is ${firstRepo} the anchor repository?`)) return;
  throw new ConfigurationError(
    `'${firstRepo}' is not the anchor repository. Put the anchor repository first in -r and run again.`
  );
};

const warnFirstRepoAssumed = (firstRepo: string): void => {
  const warning = `Current directory is not inside a repos directory; using '${firstRepo}' `
    + '(first -r repo) as the anchor repository.';
  console.warn(warning);
  logAnchorMessage('WARN', warning);
};

const resolveOutside = async ({ argv, cwd, isInteractive, confirm }: ResolveAnchorArgvOptions): Promise<string[]> => {
  const firstRepo = findRepoFlag(argv);
  if (!firstRepo) return argv;
  resolveOrThrow(firstRepo, cwd);

  const isSilent = argv.some(arg => silentFlags.has(arg));
  if (isInteractive && !isSilent) await confirmFirstRepo(firstRepo, confirm);
  else warnFirstRepoAssumed(firstRepo);
  return argv;
};

/**
 * Compute the argv that makes the anchor repository explicit for multi-repo commands.
 *
 * A nested cwd is rejected for every command. For multi-repo commands, inside a repos dir cwd
 * becomes the first repo and outside the first -r repo is confirmed or warned about. All other
 * commands, and `--detect` runs, are returned unchanged.
 *
 * @param options - Raw argv, cwd, whether prompting is possible, and the confirm function
 * @returns The argv to hand to config resolution and the command parser
 * @throws ConfigurationError for nested cwd, an unresolvable first repo, or a declined confirmation
 */
export const resolveAnchorArgv = async (options: ResolveAnchorArgvOptions): Promise<string[]> => {
  const { argv, cwd } = options;
  const placement = placeCwd(cwd);
  if (placement.location === 'nested') return failNested(placement.repoRoot, argv);
  if (!requiresAnchor(argv)) return argv;
  return placement.location === 'inside' ? resolveInside(argv, cwd) : resolveOutside(options);
};
