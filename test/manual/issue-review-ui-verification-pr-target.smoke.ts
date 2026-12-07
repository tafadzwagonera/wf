/**
 * Manual smoke test: issue:review UI verification for PR targets needs a matching local checkout
 *
 * Run: nr test:manual issue-review-ui-verification-pr-target.smoke.ts
 *
 * Scenarios:
 *   1. Local branch and changed files equal the PR → the review command stamps an evidence dir
 *   2. Local branch differs from the PR branch → skip reason names both branches, no evidence dir
 *
 * Wire up: a temp git repo with `main` and a `feature/x` branch that changes one file, plus a
 * PR diff touching that same file. The real IssueReviewCommand and GitService run; only the tracker's
 * branch lookup (network) is stubbed. HOME is isolated.
 * Teardown: remove the temp repo and restore the environment.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../../src/app.module';
import { IssueReviewCommand } from '../../src/commands/issue-review.command';
import { IssueTrackerService } from '../../src/integrations/issue-trackers/issue-tracker.service';
import { restoreEnv, withEnv } from '../../src/common/testing/env';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const prDiff = 'diff --git a/changed.txt b/changed.txt\n--- a/changed.txt\n+++ b/changed.txt\n@@ -0,0 +1 @@\n+change';

const runGit = (cwd: string, ...args: string[]): void => {
  execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=T', ...args], { cwd, stdio: 'ignore' });
};

const createPullRequestRepo = (rootDir: string): string => {
  const repoDir = path.join(rootDir, 'repo');
  fs.mkdirSync(repoDir);
  runGit(repoDir, 'init', '-b', 'main');
  fs.writeFileSync(path.join(repoDir, 'base.txt'), 'base\n');
  runGit(repoDir, 'add', '-A');
  runGit(repoDir, 'commit', '-m', 'base');
  runGit(repoDir, 'checkout', '-b', 'feature/x');
  fs.writeFileSync(path.join(repoDir, 'changed.txt'), 'change\n');
  runGit(repoDir, 'add', '-A');
  runGit(repoDir, 'commit', '-m', 'change');
  return repoDir;
};

const prUrl = 'https://github.com/acme/widgets/pull/1';

type StampedTarget = { uiEvidenceDir?: string; uiSkipReason?: string };

const stampPullRequestTarget = (command: IssueReviewCommand, repoDir: string): Promise<StampedTarget> =>
  (command as any).withUiEvidenceDir(
    { title: 'PR', diff: prDiff, context: 'ctx', repoDir, commentRef: prUrl, adapterName: 'github' },
    path.join(repoDir, '..', 'PROJ-1-review.md'),
    []
  );

async function main(): Promise<void> {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-ui-pr-target-'));
  withEnv({ HOME: path.join(rootDir, 'home') });
  try {
    const repoDir = createPullRequestRepo(rootDir);
    const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
    try {
      const command = app.get(IssueReviewCommand);
      const trackers = app.get(IssueTrackerService);
      let prBranch = 'feature/x';
      const fakeTracker = { getPullRequestBranches: async () => ({ sourceBranch: prBranch, destinationBranch: 'main' }) };
      trackers.getAdapter = (() => fakeTracker) as unknown as IssueTrackerService['getAdapter'];

      const matching = await stampPullRequestTarget(command, repoDir);
      if (matching.uiEvidenceDir && !matching.uiSkipReason) pass('matching checkout gets an evidence dir');
      else fail('matching checkout gets an evidence dir', JSON.stringify(matching));

      prBranch = 'feature/y';
      const expected = 'local branch feature/x is not the PR branch feature/y';
      const skipped = await stampPullRequestTarget(command, repoDir);
      if (!skipped.uiEvidenceDir && skipped.uiSkipReason === expected) pass('different branch is skipped with a plain reason');
      else fail('different branch is skipped with a plain reason', JSON.stringify(skipped));
    } finally {
      await app.close();
    }
  } finally {
    restoreEnv();
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
  summarise(counts);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
