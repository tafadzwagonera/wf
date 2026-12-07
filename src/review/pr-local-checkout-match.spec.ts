import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ConfigService } from '@nestjs/config';
import { GitService } from '../integrations/git/git.service';
import { LoggerService } from '../common/logger/logger.service';
import { matchLocalCheckoutToPullRequest } from './pr-local-checkout-match';

const tempDirs: string[] = [];

const runGit = (cwd: string, ...args: string[]): void => {
  execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=T', ...args], { cwd, stdio: 'ignore' });
};

const writeAndCommit = (repoDir: string, file: string, message: string): void => {
  fs.writeFileSync(path.join(repoDir, file), `${message}\n`);
  runGit(repoDir, 'add', '-A');
  runGit(repoDir, 'commit', '-m', message);
};

const createPullRequestRepo = (): string => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-pr-match-'));
  tempDirs.push(repoDir);
  runGit(repoDir, 'init', '-b', 'main');
  writeAndCommit(repoDir, 'base.txt', 'base');
  runGit(repoDir, 'checkout', '-b', 'feature/x');
  writeAndCommit(repoDir, 'changed.txt', 'change');
  return repoDir;
};

const createPrDiff = (...files: string[]): string =>
  files.map(file => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -0,0 +1 @@\n+x`).join('\n');

describe('matchLocalCheckoutToPullRequest', () => {
  const configService = new ConfigService();
  const gitService = new GitService(configService, new LoggerService(configService));

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(() => {
    tempDirs.forEach(dir => fs.rmSync(dir, { recursive: true, force: true }));
  });

  it('matches when the branch and changed files equal the pull request', async () => {
    const repoDir = createPullRequestRepo();

    const result = await matchLocalCheckoutToPullRequest(
      { repoDir, sourceBranch: 'feature/x', destinationBranch: 'main', prDiff: createPrDiff('changed.txt') },
      gitService
    );

    expect(result).toEqual({ matches: true });
  });

  it('reports a different local branch', async () => {
    const repoDir = createPullRequestRepo();

    const result = await matchLocalCheckoutToPullRequest(
      { repoDir, sourceBranch: 'feature/y', destinationBranch: 'main', prDiff: createPrDiff('changed.txt') },
      gitService
    );

    expect(result).toEqual({ matches: false, reason: 'local branch feature/x is not the PR branch feature/y' });
  });

  it('reports a file set mismatch', async () => {
    const repoDir = createPullRequestRepo();
    writeAndCommit(repoDir, 'extra.txt', 'extra');

    const result = await matchLocalCheckoutToPullRequest(
      { repoDir, sourceBranch: 'feature/x', destinationBranch: 'main', prDiff: createPrDiff('changed.txt') },
      gitService
    );

    expect(result).toEqual({
      matches: false,
      reason: 'local changed files differ from the PR diff (only local: extra.txt)',
    });
  });

  it('reports a missing destination branch', async () => {
    const repoDir = createPullRequestRepo();

    const result = await matchLocalCheckoutToPullRequest(
      { repoDir, sourceBranch: 'feature/x', destinationBranch: 'nope', prDiff: createPrDiff('changed.txt') },
      gitService
    );

    expect(result).toEqual({ matches: false, reason: 'no merge-base between nope and HEAD' });
  });

  it('reports a missing local repository', async () => {
    const result = await matchLocalCheckoutToPullRequest(
      { repoDir: undefined, sourceBranch: 'feature/x', destinationBranch: 'main', prDiff: createPrDiff('a.txt') },
      gitService
    );

    expect(result).toEqual({ matches: false, reason: 'no local repository for this PR' });
  });
});
