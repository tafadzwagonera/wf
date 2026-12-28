import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { simpleGit, BranchSummary, SimpleGit, StatusResult } from 'simple-git';
import { GitError, InvalidBranchNameError } from '../../common/utils/errors';
import { findBranchNameViolation, safeBranchNamePattern } from './branch-name';
import { LoggerService } from '../../common/logger/logger.service';
import type { BranchInfo, CommitInfo, CommitOptions, CreateBranchOptions } from '../../common/types/git.schema';
import { capitalizeCommitMessageDescription } from '../../common/utils/commit-subject-case';
import { executeAsyncWithCatch } from '../../common/utils/execute-with-catch';
import { WF_TOOLING_PATH_PATTERN } from '../../common/constants';

export type { BranchInfo, CommitOptions, CommitInfo, CreateBranchOptions } from '../../common/types/git.schema';

/**
 * Create a SimpleGit instance pointed at the given directory.
 *
 * @param cwd - Optional repository working directory
 * @returns A configured SimpleGit instance
 */
const createGit = (cwd?: string): SimpleGit =>
  simpleGit({ baseDir: cwd });

const COMMIT_HOOK_BLOCK_TIMEOUT_MS = 90_000;

const UNBORN_HEAD = 'unborn';

const UNKNOWN_HEAD_PATTERN = /unknown revision|bad revision|ambiguous argument/i;

const guardedAmbientGitEnvKeys = new Set([
  'editor', 'git_askpass', 'git_config_global', 'git_config_system', 'git_config_count',
  'git_config_parameters', 'git_config', 'git_editor', 'git_exec_path', 'git_external_diff',
  'git_pager', 'git_proxy_command', 'git_template_dir', 'git_sequence_editor', 'git_ssh',
  'git_ssh_command', 'pager', 'prefix', 'ssh_askpass', 'visual',
]);

const stripGuardedAmbientGitEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(env).filter(([key]) => !guardedAmbientGitEnvKeys.has(key.toLowerCase().trim())));

/**
 * Create a SimpleGit instance for `cwd` with a block timeout and non-interactive
 * environment so git hooks run without prompting or hanging.
 *
 * @param cwd - Repository working directory
 * @returns A SimpleGit instance with hook-friendly environment variables
 */
const createCommitGit = (cwd: string): SimpleGit =>
  simpleGit({
    baseDir: cwd,
    timeout: { block: COMMIT_HOOK_BLOCK_TIMEOUT_MS },
    unsafe: { allowUnsafeEditor: true },
    allowEnvironment: ['GIT_TERMINAL_PROMPT', 'GIT_EDITOR'],
  }).env({ ...stripGuardedAmbientGitEnv(process.env), GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true' });

const defaultProtectedBranches = ['main', 'master', 'develop'];

/**
 * Re-throw `error` as a {@link GitError} unless it already is one, extracting
 * the most descriptive detail available from the raw error object.
 *
 * @param error - The caught value
 * @param message - Human-readable error message for the GitError
 * @returns Never — always throws
 */
const wrapGitError = (error: unknown, message: string): never => {
  if (error instanceof GitError) throw error;
  const e = error as Record<string, unknown>;
  const detail = e?.git ?? e?.message ?? error;
  throw new GitError(message, detail);
};

/**
 * Detect the pathspec-not-found failure `git add` raises when a path it was
 * asked to stage no longer exists in any form (working tree, index, or HEAD)
 * — typically because another process already committed its deletion between
 * this call's `git status()` read and its `git add()` write.
 *
 * @param error - The caught value from a failed `git.add()` call
 * @returns True when the error is this specific vanished-pathspec failure
 */
const extractErrorText = (error: unknown): string => {
  if (typeof error === 'string') return error;
  const e = error as Record<string, unknown>;
  if (typeof e?.message === 'string') return e.message;
  if (typeof e?.git === 'string') return e.git;
  return '';
};

const isMissingPathspecError = (error: unknown): boolean => /did not match any files/i.test(extractErrorText(error));

/**
 * Assemble a {@link BranchInfo} value object from git status and branch data.
 *
 * @param status - Current git status
 * @param branches - Current branch summary
 * @param devBranches - Detected development branches (first entry used as primary)
 * @returns Populated BranchInfo
 */
const buildBranchInfo = (
  status: StatusResult,
  branches: BranchSummary,
  devBranches: string[]
): BranchInfo => ({
  current: status.current ?? 'HEAD',
  all: branches.all,
  development: devBranches[0],
  isClean: status.isClean(),
  hasUncommittedChanges: !status.isClean(),
});

/**
 * Resolve the base branch to create a new branch from.
 *
 * @param branches - Full branch summary from simple-git
 * @param currentBranch - Currently checked-out branch name (may be null)
 * @param baseBranch - Caller-supplied override; takes precedence when set
 * @returns The branch name to use as the base
 */
const resolveBaseBranch = (
  branches: BranchSummary,
  currentBranch: string | null,
  baseBranch?: string
): string => {
  const devBranch = branches.all.find(b => {
    const name = b.includes('/') ? b.split('/').at(-1) ?? b : b;
    return name.includes('dev');
  });
  return baseBranch ?? devBranch ?? currentBranch ?? 'HEAD';
};

/**
 * Parses `git rev-list --pretty=format:%H%x00%s --no-commit-header` output
 * into hash/subject pairs, one per commit.
 *
 * @param output - Raw rev-list output
 * @returns Array of `{hash, subject}` pairs, ordered newest first
 */
const parseRevListOutput = (output: string): { hash: string; subject: string }[] =>
  output
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => {
      const [hash, subject] = line.split('\0');
      return { hash, subject };
    });

/**
 * Parses `git log --pretty=format:%x1e%H%x00%s%x00%(trailers:only,unfold)` output,
 * keeping only the commits whose message has a trailer block.
 *
 * @param output - Raw git log output
 * @returns Array of `{hash, subject}` pairs for commits with trailers, newest first
 */
const parseTrailerCommitsOutput = (output: string): { hash: string; subject: string }[] =>
  output
    .split('\x1e')
    .filter(Boolean)
    .map(entry => entry.split('\0'))
    .filter(([, , trailers]) => trailers?.trim())
    .map(([hash, subject]) => ({ hash, subject }));

/**
 * Run `git check-ignore` on a single chunk of paths, returning the ignored subset.
 * exit code 1 from git means "none ignored" — that is not an error.
 *
 * @param git - SimpleGit instance to use
 * @param chunk - Slice of paths to check (should be ≤ 100 to stay within OS arg limits)
 * @returns The paths from `chunk` that are gitignored
 */
const checkIgnoredChunk = async (git: SimpleGit, chunk: string[]): Promise<string[]> => {
  try {
    const result = await git.raw(['check-ignore', ...chunk]);
    return result
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
};

@Injectable()
export class GitService {
  private readonly git: SimpleGit;

  constructor(
    private readonly configService: ConfigService,
    private readonly logger: LoggerService
  ) {
    this.git = createGit();
  }

  async isGitRepository(cwd?: string): Promise<boolean> {
    const git = cwd ? createGit(cwd) : this.git;
    try {
      await git.status();
      return true;
    } catch {
      return false;
    }
  }

  async getBranchInfo(cwd?: string): Promise<BranchInfo> {
    const git = cwd ? createGit(cwd) : this.git;
    try {
      const status: StatusResult = await git.status();
      const branches: BranchSummary = await git.branch();
      const devBranches = this.detectDevelopmentBranches(branches.all);
      return buildBranchInfo(status, branches, devBranches);
    } catch (error) {
      throw new GitError('Failed to get branch information', error);
    }
  }

  detectDevelopmentBranches(branches: string[]): string[] {
    return branches.filter(b => {
      const name = b.includes('/') ? b.split('/').at(-1) ?? b : b;
      return name.includes('dev');
    });
  }

  detectMainBranch(branches: string[]): string | undefined {
    const mainPatterns = ['main', 'master'];

    for (const pattern of mainPatterns) {
      const found = branches.find(b => b === pattern || b.endsWith(`/${pattern}`));
      if (found) return found;
    }

    return undefined;
  }

  async hasUpstream(branchName: string, cwd?: string): Promise<boolean> {
    return (await this.getUpstreamRef(branchName, cwd)) !== null;
  }

  /**
   * Resolves the remote-tracking ref configured for `branchName`, so a caller can diff
   * against it when there is no separate feature/base branch to compare against (e.g.
   * trunk-based development, or working directly on `main`/`develop`).
   *
   * @param branchName - Local branch to look up the upstream for
   * @param cwd - Optional repository working directory
   * @returns The trimmed upstream ref (e.g. `origin/develop`), or null if none is configured
   */
  async getUpstreamRef(branchName: string, cwd?: string): Promise<string | null> {
    const git = cwd ? createGit(cwd) : this.git;
    const [ref] = await executeAsyncWithCatch({
      fn: async () => (await git.raw(['rev-parse', '--abbrev-ref', `${branchName}@{upstream}`])).trim() || null,
      onError: () => null,
    });
    return ref ?? null;
  }

  /**
   * Recovers the branch `branchName` was created from by parsing its reflog for the
   * `branch: Created from <ref>` entry git writes at `checkout -b`/`switch -c` time. Local-only
   * (reflog is never pushed or fetched) and time-limited (subject to git's reflog expiry,
   * 90 days by default) — a best-effort recovery signal, not a substitute for persisted state.
   *
   * @param branchName - Branch whose creation source to recover
   * @param cwd - Optional repository working directory
   * @returns The recorded source branch, or null when there's no such entry (expired,
   *   never existed locally) or it's the non-specific `Created from HEAD` — not a real branch name
   */
  async getBranchCreationSource(branchName: string, cwd?: string): Promise<string | null> {
    const git = cwd ? createGit(cwd) : this.git;
    const [source] = await executeAsyncWithCatch({
      fn: async () => {
        const output = await git.raw(['reflog', 'show', branchName]);
        const match = /branch: Created from (\S+)/.exec(output);
        if (!match || match[1] === 'HEAD') return null;
        return match[1];
      },
      onError: () => null,
    });
    return source ?? null;
  }

  /**
   * Lists files that differ between `ref` and the current working tree, including staged and
   * unstaged changes — the same scope `sonar analyze --base <ref>` covers, so a caller can
   * point a secrets scan at exactly the files being analyzed. Best-effort: returns an empty
   * list on failure rather than throwing, since this only scopes an optional secrets step.
   *
   * @param ref - Ref to diff the working tree against (e.g. a merge-base sha)
   * @param cwd - Optional repository working directory
   * @returns The changed file paths, or [] on failure
   */
  async getChangedFilesSince(ref: string, cwd?: string): Promise<string[]> {
    const git = cwd ? createGit(cwd) : this.git;
    const [files] = await executeAsyncWithCatch({
      fn: async () =>
        (await git.raw(['diff', '--name-only', ref])).split('\n').map(line => line.trim()).filter(Boolean),
      onError: () => [],
    });
    return files ?? [];
  }

  private async checkoutOrCreateBranch(git: SimpleGit, branchName: string, baseBranch?: string): Promise<void> {
    const [status, branches] = await Promise.all([git.status(), git.branch()]);
    if (branches.all.includes(branchName)) return this.checkoutExistingBranch(git, branchName);
    const base = resolveBaseBranch(branches, status.current, baseBranch);
    await git.checkout(['-b', branchName, base]);
    this.logger.success(`Created and checked out branch: ${branchName} from ${base}`);
  }

  async createBranch(branchName: string, options: CreateBranchOptions = {}): Promise<void> {
    const name = branchName.trim();
    const git = options.cwd ? createGit(options.cwd) : this.git;
    try {
      this.assertValidBranchName(name, options.patternOverride);
      await this.checkoutOrCreateBranch(git, name, options.baseBranch);
    } catch (error) {
      wrapGitError(error, `Failed to create branch: ${name}`);
    }
  }

  /**
   * Throw an {@link InvalidBranchNameError} if `name` violates git ref-name
   * conventions or the resolved naming pattern — the `--branch-name-pattern`
   * override when given, else the project's `git.branchNamePattern`, else the
   * built-in patterns. An invalid regex at either level is warned about and
   * skipped.
   *
   * @param name - Branch name to validate
   * @param patternOverride - Per-run pattern from the `--branch-name-pattern` flag
   */
  private assertValidBranchName(name: string, patternOverride?: string): void {
    const violation = findBranchNameViolation(name, this.resolveBranchNamePattern(patternOverride));
    if (violation) {
      throw new InvalidBranchNameError(`Invalid branch name: ${name}. ${violation}`);
    }
  }

  private resolveBranchNamePattern(patternOverride?: string): string | undefined {
    return (
      this.usableBranchNamePattern(patternOverride, '--branch-name-pattern')
      ?? this.usableBranchNamePattern(this.configService.get<string>('git.branchNamePattern'), 'git.branchNamePattern')
    );
  }

  private usableBranchNamePattern(pattern: string | undefined, source: string): string | undefined {
    const safePattern = safeBranchNamePattern(pattern);
    if (pattern && !safePattern) {
      this.logger.warn(`Ignoring invalid regex in ${source}: ${pattern}`);
    }
    return safePattern;
  }

  /**
   * Check out an already-existing local branch and log a warning.
   *
   * @param git - SimpleGit instance to use
   * @param branchName - Name of the branch to check out
   */
  private async checkoutExistingBranch(git: SimpleGit, branchName: string): Promise<void> {
    this.logger.warn(`Branch ${branchName} already exists, checking out...`);
    await git.checkout(branchName);
  }

  async commit(options: CommitOptions): Promise<string> {
    try {
      const git = createCommitGit(options.cwd ?? process.cwd());
      const status = await git.status();
      this.ensureGitignoreIsNotStaged(status.staged);
      await this.stageFilesForCommit(git, status, options.files);
      return await this.finaliseCommit(git, options);
    } catch (error) {
      return wrapGitError(error, 'Failed to create commit');
    }
  }

  /**
   * Verify staged files, then create the git commit and return its hash.
   *
   * @param git - SimpleGit instance (hooks enabled; non-interactive env set)
   * @param options - Commit options including message and allowEmpty flag
   * @returns The short commit hash
   */
  private async finaliseCommit(git: SimpleGit, options: CommitOptions): Promise<string> {
    const updatedStatus = await git.status();
    this.ensureGitignoreIsNotStaged(updatedStatus.staged);
    if (!updatedStatus.staged.length && !options.allowEmpty) {
      throw new GitError('No changes to commit');
    }
    const result = await git.commit(capitalizeCommitMessageDescription(options.message));
    this.logger.success(`Created commit: ${result.commit}`);
    return result.commit;
  }

  /**
   * Stage files for a commit: explicit files when provided, otherwise all
   * stageable modified files that are not already staged.
   *
   * @param git - SimpleGit instance to use
   * @param status - Current git status snapshot
   * @param files - Optional explicit list of files to stage
   */
  private async stageFilesForCommit(
    git: SimpleGit,
    status: StatusResult,
    files?: string[]
  ): Promise<void> {
    if (files && files.length > 0) {
      this.ensureGitignoreIsNotStaged(files);
      await git.add(files);
      return;
    }
    if (status.staged.length || !status.files.length) return;
    const filesToAdd = this.filterStageable(status.files.map(f => f.path));
    if (filesToAdd.length > 0) await git.add(filesToAdd);
  }

  async getRecentCommits(count: number = 10, cwd?: string): Promise<CommitInfo[]> {
    try {
      const git = cwd ? createGit(cwd) : this.git;
      const log = await git.log({ maxCount: count });

      return log.all.map(commit => ({
        hash: commit.hash,
        message: commit.message,
        author: commit.author_name,
        date: new Date(commit.date),
      }));
    } catch (error) {
      throw new GitError('Failed to get commit history', error);
    }
  }

  async getDiff(staged: boolean = false, cwd?: string): Promise<string> {
    try {
      const git = cwd ? createGit(cwd) : this.git;
      return staged ? await git.diff(['--staged']) : await git.diff();
    } catch (error) {
      throw new GitError('Failed to get diff', error);
    }
  }

  async getDiffFromRef(baseRef: string, cwd?: string): Promise<string> {
    try {
      const git = cwd ? createGit(cwd) : this.git;
      return await git.diff([baseRef]);
    } catch (error) {
      throw new GitError(`Failed to get diff from ref ${baseRef}`, error);
    }
  }

  /**
   * Lists commits in `from..to` (defaults `to` to `HEAD`), optionally
   * restricted to merge commits only.
   *
   * @param options - Range and merge-only filter
   * @param cwd - Optional repository working directory
   * @returns Array of `{hash, subject}` pairs for commits in the range, ordered newest first
   */
  async listCommitsInRange(
    options: { from: string; to?: string; mergesOnly?: boolean },
    cwd?: string
  ): Promise<{ hash: string; subject: string }[]> {
    try {
      const git = cwd ? createGit(cwd) : this.git;
      const output = await git.raw(this.buildRevListArgs(options));
      return parseRevListOutput(output);
    } catch (error) {
      throw new GitError('Failed to list commits in range', error);
    }
  }

  /**
   * Lists the commits in `from..to` whose message ends with a trailer block
   * (`Co-Authored-By`, `Signed-off-by`, and similar).
   *
   * @param options - Range bounds; `to` defaults to HEAD
   * @param cwd - Repository directory
   * @returns The trailer-carrying `{hash, subject}` pairs, newest first
   */
  async listCommitsWithTrailers(
    options: { from: string; to?: string },
    cwd?: string
  ): Promise<{ hash: string; subject: string }[]> {
    try {
      const git = cwd ? createGit(cwd) : this.git;
      const output = await git.raw([
        'log', '--pretty=format:%x1e%H%x00%s%x00%(trailers:only,unfold)', `${options.from}..${options.to ?? 'HEAD'}`,
      ]);
      return parseTrailerCommitsOutput(output);
    } catch (error) {
      throw new GitError('Failed to list commits with trailers', error);
    }
  }

  private buildRevListArgs(options: { from: string; to?: string; mergesOnly?: boolean }): string[] {
    const range = `${options.from}..${options.to ?? 'HEAD'}`;
    return [
      'rev-list',
      ...(options.mergesOnly ? ['--merges'] : []),
      '--pretty=format:%H%x00%s',
      '--no-commit-header',
      range,
    ];
  }

  /**
   * Soft-resets to `ref`, unwinding any commits made after it while leaving
   * their content staged. Re-unstages wf tooling artifacts the reset may
   * have re-staged (see {@link WF_TOOLING_PATH_PATTERN}) since neither
   * `ReviewerAgent` nor `CommitterAgent` unstage anything themselves.
   *
   * @param ref - Commit to reset to
   * @param cwd - Optional repository working directory
   */
  async resetSoftToCommit(ref: string, cwd?: string): Promise<void> {
    try {
      const git = cwd ? createGit(cwd) : this.git;
      await git.reset(['--soft', ref]);
      const status = await git.status();
      const excluded = status.staged.filter(p => WF_TOOLING_PATH_PATTERN.test(p));
      if (excluded.length > 0) await git.reset(['--', ...excluded]);
    } catch (error) {
      wrapGitError(error, `Failed to soft reset to ${ref}`);
    }
  }

  /**
   * Stage all modified and new files, excluding wf tooling artifacts:
   * - `.wf/**` — runtime state/log directories written by wf
   * - `wf.config.{js,mjs,ts,mts,yaml,yml}` — wf CLI config files that the
   *   implementer agent may create inside a target repo; these are tooling
   *   inputs, not code changes for the ticket.
   * - `verification.policy.json` — wf verification policy config
   * - `dist/` — compiled build output that should not be committed to tickets
   * - `.gitignore` — managed by the repo owner; wf must not alter ignore rules
   *
   * Paths are first narrowed to those with a pending working-tree change
   * (`working_dir !== ' '`) — a space means the working tree already matches
   * the index for that path (e.g. a deletion left fully staged by
   * {@link GitService.resetSoftToCommit}) and passing it to `git add` would
   * fail with "did not match any files". The remaining paths are then filtered
   * against {@link WF_TOOLING_PATH_PATTERN} before being passed to `git.add()`.
   * This avoids pathspec exclude magic (`:!` prefix) which has known portability
   * issues on macOS and with certain git versions.
   *
   * See `src/config/wf-config-loader.ts` for the canonical list of recognized
   * config file names. Any new extension added there must also be added here,
   * and the {@link WF_TOOLING_PATH_PATTERN} regex must be updated to match.
   *
   * Safe to call when nothing is staged yet. Paths already fully reflected in
   * the index (such as deletions left staged by a soft reset) are skipped rather
   * than re-added, which is what makes this call genuinely idempotent.
   *
   * @param cwd - Optional repository directory; defaults to process.cwd()
   */
  async stageAll(cwd?: string): Promise<void> {
    try {
      const git = cwd ? createGit(cwd) : this.git;
      await this.addStageableFiles(git);
    } catch (error) {
      wrapGitError(error, 'Failed to stage all changes');
    }
  }

  /**
   * Stage every path from the current git status that has a pending
   * working-tree change and is not excluded. If `git add` fails because a
   * path vanished between reading status and staging it (see
   * {@link isMissingPathspecError} — e.g. another process deleted and
   * committed it in that window), re-read status and retry once against the
   * files that are still actually present, rather than failing the whole
   * command over a race outside this call's control.
   *
   * @param git - SimpleGit instance to stage against
   */
  private async addStageableFiles(git: SimpleGit): Promise<void> {
    const status = await git.status();
    const filesToAdd = this.selectStageablePaths(status);
    if (filesToAdd.length === 0) return;

    try {
      await git.add(filesToAdd);
    } catch (error) {
      if (!isMissingPathspecError(error)) throw error;
      this.logger.warn('A path vanished after git status but before staging (likely a concurrent process); retrying.');
      await this.retryStageAfterVanishedPath(git);
    }
  }

  private async retryStageAfterVanishedPath(git: SimpleGit): Promise<void> {
    const status = await git.status();
    const filesToAdd = this.selectStageablePaths(status);
    if (filesToAdd.length > 0) await git.add(filesToAdd);
  }

  /**
   * Select paths from `status` that have a pending working-tree change and are
   * safe to stage. A `working_dir` of `' '` means the working tree already
   * matches the index for that path — e.g. a deletion left fully staged by
   * {@link GitService.resetSoftToCommit} — so passing such a path to `git add`
   * fails with "did not match any files". {@link filterStageable} is applied
   * afterwards to enforce the WF_TOOLING_PATH_PATTERN exclusion list.
   *
   * @param status - Current git status snapshot
   * @returns Paths with a pending working-tree change that are safe to stage
   */
  private selectStageablePaths(status: StatusResult): string[] {
    const pending = status.files.filter(f => f.working_dir !== ' ').map(f => f.path);
    return this.filterStageable(pending);
  }

  /**
   * Filter a list of file paths, removing any that match {@link WF_TOOLING_PATH_PATTERN}.
   *
   * @param paths - File paths as returned by `StatusResult.files[n].path`
   * @returns Paths that are safe to pass to `git.add()`
   */
  private filterStageable(paths: string[]): string[] {
    return paths.filter(p => !WF_TOOLING_PATH_PATTERN.test(p));
  }

  private ensureGitignoreIsNotStaged(paths: string[]): void {
    if (!paths.includes('.gitignore')) {
      return;
    }

    throw new GitError('⚠ Refusing to create commit because .gitignore is staged', {
      stagedPaths: paths,
    });
  }

  async stashChanges(message?: string, cwd?: string): Promise<void> {
    try {
      const git = cwd ? createGit(cwd) : this.git;
      await git.stash(['push', '-m', message || 'Auto-stashed by wf']);
      this.logger.success('Stashed uncommitted changes');
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new GitError(`Failed to stash changes: ${reason}`, error);
    }
  }

  async stashPop(cwd?: string): Promise<void> {
    try {
      const git = cwd ? createGit(cwd) : this.git;
      await git.stash(['pop']);
      this.logger.success('Restored stashed changes');
    } catch (error) {
      throw new GitError('Failed to restore stashed changes', error);
    }
  }

  async getStatus(cwd?: string): Promise<StatusResult> {
    try {
      const git = cwd ? createGit(cwd) : this.git;
      return await git.status();
    } catch (error) {
      throw new GitError('Failed to get git status', error);
    }
  }

  /**
   * Summarises the repository state that an implementation run can change: HEAD plus every dirty file's
   * status and content. Two calls return the same value only when nothing changed in between, even if the
   * working tree was already dirty before the first call.
   *
   * @param cwd - Optional repository working directory
   * @returns A hex digest of HEAD and the dirty files
   * @throws GitError when git cannot be read
   */
  async getChangeSignature(cwd?: string): Promise<string> {
    try {
      const git = cwd ? createGit(cwd) : this.git;
      const [head, status] = await Promise.all([this.readHeadSha(git), git.status()]);
      const presentPaths = status.files.filter(file => file.index !== 'D' && file.working_dir !== 'D').map(file => file.path);
      const contentHashes = presentPaths.length > 0 ? await git.raw(['hash-object', '--', ...presentPaths]) : '';
      const entries = status.files.map(file => `${file.index}${file.working_dir} ${file.path}`);
      return createHash('sha1').update(JSON.stringify({ head, entries, contentHashes })).digest('hex');
    } catch (error) {
      throw new GitError('Failed to compute the working tree change signature', error);
    }
  }

  private async readHeadSha(git: SimpleGit): Promise<string> {
    try {
      return (await git.raw(['rev-parse', 'HEAD'])).trim();
    } catch (error) {
      if (UNKNOWN_HEAD_PATTERN.test(String(error))) return UNBORN_HEAD;
      throw error;
    }
  }

  async getCurrentBranch(cwd?: string): Promise<string> {
    try {
      const git = cwd ? createGit(cwd) : this.git;
      const status = await git.status();
      return status.current || 'HEAD';
    } catch (error) {
      throw new GitError('Failed to get current branch', error);
    }
  }

  /**
   * Resolves the common-ancestor commit of two refs, so a caller can diff against exactly
   * what a branch changed even after its base has since moved on.
   *
   * @param refA - First ref (e.g. the base branch)
   * @param refB - Second ref (e.g. the branch under review)
   * @param cwd - Optional repository working directory
   * @returns The trimmed merge-base sha, or null when the refs share no common ancestor
   */
  async getMergeBase(refA: string, refB: string, cwd?: string): Promise<string | null> {
    const git = cwd ? createGit(cwd) : this.git;
    const [sha] = await executeAsyncWithCatch({
      fn: async () => (await git.raw(['merge-base', refA, refB])).trim() || null,
      onError: () => null,
    });
    return sha ?? null;
  }

  async checkoutBranch(branchName: string, cwd?: string): Promise<void> {
    try {
      const git = cwd ? createGit(cwd) : this.git;
      await git.checkout(branchName);
      this.logger.success(`Checked out branch: ${branchName}`);
    } catch (error) {
      throw new GitError(`Failed to checkout branch: ${branchName}`, error);
    }
  }

  async pull(remote: string = 'origin', branch?: string, cwd?: string): Promise<void> {
    const git = cwd ? createGit(cwd) : this.git;
    try {
      const currentBranch = branch || (await this.getCurrentBranch(cwd));
      await git.pull(remote, currentBranch);
      this.logger.success(`Pulled latest changes from ${remote}/${currentBranch}`);
    } catch (error) {
      throw new GitError('Failed to pull changes', error);
    }
  }

  /**
   * Returns the configured protected branch list, or the module-level default
   * when none is configured.
   *
   * @returns Array of branch name strings to protect
   */
  private resolveProtectedBranches(): string[] {
    const configured = this.configService.get<string[]>('git.protectedBranches');
    return configured ?? defaultProtectedBranches;
  }

  /**
   * Throw a {@link GitError} if `branch` (after stripping remote prefixes)
   * matches any protected branch name.
   *
   * @param branch - The resolved branch name to check
   */
  private assertNotProtectedBranch(branch: string): void {
    const protectedBranches = this.resolveProtectedBranches();
    const bare = branch.replace(/^(remotes\/origin\/|origin\/)/, '');
    const isProtected = protectedBranches.some(
      p => p.toLowerCase() === bare.toLowerCase()
    );
    if (isProtected) {
      throw new GitError(
        `Refusing to push directly to protected branch '${branch}'. Use a pull request instead.`
      );
    }
  }

  async push(remote: string = 'origin', branch?: string, setUpstream: boolean = false): Promise<void> {
    try {
      const currentBranch = branch || (await this.getCurrentBranch());
      this.assertNotProtectedBranch(currentBranch);

      if (setUpstream) {
        await this.git.push(['-u', remote, currentBranch]);
        this.logger.success(`Pushed and set upstream: ${remote}/${currentBranch}`);
      } else {
        await this.git.push(remote, currentBranch);
        this.logger.success(`Pushed to ${remote}/${currentBranch}`);
      }
    } catch (error) {
      wrapGitError(error, 'Failed to push changes');
    }
  }

  /**
   * Returns which of the given paths are covered by .gitignore rules.
   *
   * Uses `git check-ignore` under the hood; paths that don't exist on disk
   * are still checked against the ignore patterns.
   *
   * @param paths - Absolute or repo-relative paths to test
   * @param cwd - Working directory (defaults to the repo root)
   * @returns The subset of `paths` that are gitignored
   */
  async checkIgnored(paths: string[], cwd?: string): Promise<string[]> {
    if (paths.length === 0) return [];

    const git = cwd ? createGit(cwd) : this.git;
    const chunkSize = 100;
    const results = await Promise.all(
      Array.from({ length: Math.ceil(paths.length / chunkSize) }, (_, i) =>
        checkIgnoredChunk(git, paths.slice(i * chunkSize, (i + 1) * chunkSize))
      )
    );
    return results.flat();
  }
}
