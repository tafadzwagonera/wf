import { ConfigurationError } from '../common/errors/app.error';
import { repoDirCandidates, resolveExistingRepoDir } from '../common/utils/repo-resolution';

const repoFlags = new Set(['-r', '--repos']);

export const repoNotFoundMessage = (repo: string, cwd: string): string => {
  const searched = repoDirCandidates(repo, cwd);
  return `Repository '${repo}' not found. Searched:\n${searched.map(p => `  - ${p}`).join('\n')}\n`
    + 'Use an absolute path, run from a parent/sibling directory, '
    + 'or set WF_REPOS_DIR to the directory containing your repositories.';
};

export const resolveOrThrow = (repo: string, currentCwd: string): string => {
  const resolved = resolveExistingRepoDir(repo, currentCwd);
  if (resolved) return resolved;

  throw new ConfigurationError(repoNotFoundMessage(repo, currentCwd));
};

export const INLINE_REPOS_PREFIX = '--repos=';

export const findRepoFlagIndex = (argv: string[]): number => {
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (repoFlags.has(arg)) {
      const repo = argv[index + 1];
      if (repo && !repo.startsWith('-')) return index;
      continue;
    }
    if (arg.startsWith(INLINE_REPOS_PREFIX) && arg.length > INLINE_REPOS_PREFIX.length) return index;
  }
  return -1;
};

export const findRepoFlag = (argv: string[]): string | null => {
  const index = findRepoFlagIndex(argv);
  if (index < 0) return null;
  const arg = argv[index];
  return arg.startsWith(INLINE_REPOS_PREFIX) ? arg.slice(INLINE_REPOS_PREFIX.length) : argv[index + 1];
};

/**
 * Resolve the config cwd to use during CLI bootstrap.
 *
 * When `-r`/`--repos` is provided, the repo must resolve locally (absolute,
 * CWD-relative, CWD-sibling, or under a repos directory). Throws `ConfigurationError` if resolution
 * fails — the user explicitly requested that repo's config.
 *
 * @param argv - Raw CLI argv values
 * @returns Consumer repo root when --repos/-r resolves locally, else current cwd
 * @throws ConfigurationError when -r/--repos is provided but the repo cannot be found
 */
export const resolveConfigCwd = (argv: string[]): string => {
  const currentCwd = process.cwd();
  const repo = findRepoFlag(argv);
  return repo ? resolveOrThrow(repo, currentCwd) : currentCwd;
};
