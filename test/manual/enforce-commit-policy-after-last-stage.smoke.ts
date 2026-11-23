/**
 * Manual smoke test: a run that stops before the commit stage still commits for low/medium plans
 *
 * Drives the real IssueCommand.runWorkflowStages with a stage range of implement..review against a
 * clean temp git repo. The stubbed implement stage creates an uncommitted change; review is stubbed; the commit step
 * records a real `git commit` so the outcome is read from git history. The real committer agent and
 * the compiled CLI are not exercised, because they need a live AI provider.
 *
 * Run: nr test:manual enforce-commit-policy-after-last-stage.smoke.ts
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../../src/app.module';
import { IssueCommand } from '../../src/commands/issue.command';
import type { CommitComplexity } from '../../src/common/utils/implement-commit-policy';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const git = (repoDir: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd: repoDir, encoding: 'utf8' }).trim();

const createCleanRepo = (): string => {
  const repoDir = mkdtempSync(join(tmpdir(), 'wf-commit-policy-'));
  git(repoDir, 'init', '-q');
  git(repoDir, 'config', 'user.email', 'smoke@example.com');
  git(repoDir, 'config', 'user.name', 'Smoke');
  writeFileSync(join(repoDir, 'a.txt'), 'one\n');
  git(repoDir, 'add', '-A');
  git(repoDir, 'commit', '-q', '-m', 'initial');
  return repoDir;
};

type Internals = Record<string, (...args: unknown[]) => unknown>;

const stubImplementStage = (repoDir: string) => async () => {
  writeFileSync(join(repoDir, 'a.txt'), 'two\n');
  git(repoDir, 'add', '-A');
  return {
    implementerResult: { type: 'implementation', hasChanges: true, verificationOutcomes: [] },
    sessionState: undefined,
    earlyReturn: false,
    expandedRepos: [repoDir],
  };
};

const stubStages = (internals: Internals, repoDir: string): void => {
  internals['executeImplementStage'] = stubImplementStage(repoDir);
  internals['executeReviewStage'] = async () => ({ sessionState: undefined });
  internals['executeCommitStage'] = async (_ticketKey: unknown, _plan: unknown, repos: unknown) => {
    for (const repo of repos as string[]) git(repo, 'commit', '-q', '-m', 'PROJ-SMOKE: enforced commit');
  };
};

const buildPlanArtifact = (complexity: CommitComplexity) => ({
  action: 'fix',
  plan: { action: 'fix', summary: 'smoke', steps: [], estimatedComplexity: complexity },
});

const buildContext = (repoDir: string) => ({
  stagesToRun: ['implement', 'review'],
  toStage: 'review',
  options: { silent: true },
  repos: [repoDir],
  ticketKey: 'PROJ-SMOKE',
  trackerName: 'jira',
});

const runRange = async (command: IssueCommand, repoDir: string, complexity: CommitComplexity): Promise<void> => {
  const internals = command as unknown as Internals;
  stubStages(internals, repoDir);
  const artifacts = { ticketArtifact: {}, planArtifact: buildPlanArtifact(complexity) };
  await internals['runWorkflowStages'].call(command, buildContext(repoDir), artifacts, undefined);
};

const readOutcome = (repoDir: string) => ({
  commitCount: Number(git(repoDir, 'rev-list', '--count', 'HEAD')),
  treeIsClean: git(repoDir, 'status', '--porcelain') === '',
});

const checkComplexity = async (command: IssueCommand, complexity: CommitComplexity, expectCommit: boolean) => {
  const repoDir = createCleanRepo();
  try {
    await runRange(command, repoDir, complexity);
    const { commitCount, treeIsClean } = readOutcome(repoDir);
    const matches = expectCommit ? commitCount === 2 && treeIsClean : commitCount === 1 && !treeIsClean;
    if (matches) pass(`[${complexity}] ${expectCommit ? 'leftover change committed' : 'change left uncommitted'}`);
    else fail(`[${complexity}] commits=${commitCount} treeIsClean=${treeIsClean}`);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
};

async function main(): Promise<void> {
  console.log('Manual smoke: enforce commit policy after last stage\n');

  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error'] });
  const command = app.get(IssueCommand);

  await checkComplexity(command, 'medium', true);
  await checkComplexity(command, 'low', true);
  await checkComplexity(command, 'high', false);

  await app.close();
  summarise(counts);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
