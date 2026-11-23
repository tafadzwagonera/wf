/**
 * Manual smoke test: `wf issue --from implement --to review` reviews first and then commits the leftover changes
 *
 * Run: nr test:manual issue-to-review-commits-after-review.smoke
 *
 * Scenario: the original bug. `wf issue <plan> --from implement --to review` runs on a medium plan with a fake agent
 * and a local stub of the AI provider. The review stage runs and writes its artifact, and only then does wf say it is
 * committing the remaining changes and create one commit.
 *
 * Verifies:
 *   1. The run exits 0.
 *   2. One new commit exists and the working tree is clean.
 *   3. The review's approval line is printed before "Commit policy allowed and stage range ends at review".
 *   4. A review artifact exists under ~/.wf/<repo>/ and was written no later than the commit.
 *   5. The AI stub received exactly one request (the commit message), so the review did not use the HTTP provider.
 *
 * Wire up: compiled CLI (`dist/main.js issue`), fake claude implements and reviews, HTTP stub answers the
 * commit-message call.
 * Teardown: temp repo, fake CLI and stub server removed.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  cleanupCommitScenario, createCommitScenario, GENERATED_SUBJECT, runIssueAsync, startCommitStub, stopCommitStub,
  type CommitScenario, type CommitStub,
} from './support/commit-stage-cli-harness';
import { distMainPath, type RunResult } from './support/implement-cli-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const PLAN_NAME = '2026-11-12-proj-4220-to-review';
const APPROVAL_LINE = 'Approval Status';
const CLOSING_LINE = 'Commit policy allowed and stage range ends at review';

const git = (scenario: CommitScenario, ...args: string[]): string =>
  execFileSync('git', args, { cwd: scenario.harness.repoDir, encoding: 'utf-8' }).trim();

const check = (ok: boolean, label: string, detail?: string): void => {
  if (ok) pass(label);
  else fail(label, detail);
};

const findReviewArtifact = (scenario: CommitScenario): string | undefined => {
  const dir = path.join(scenario.harness.homeDir, '.wf', path.basename(scenario.harness.repoDir));
  const name = fs.readdirSync(dir).find(file => file.endsWith('-review.md'));
  return name ? path.join(dir, name) : undefined;
};

const commitCount = (scenario: CommitScenario): number => Number(git(scenario, 'rev-list', '--count', 'HEAD'));

const checkCommit = (scenario: CommitScenario, commitsBefore: number): void => {
  const commitsAdded = commitCount(scenario) - commitsBefore;
  check(commitsAdded === 1, 'one new commit', String(commitsAdded));
  const status = git(scenario, 'status', '--porcelain');
  check(status === '', 'working tree is clean', status);
};

const checkOrdering = (output: string): void => {
  const approvalAt = output.indexOf(APPROVAL_LINE);
  const closingAt = output.indexOf(CLOSING_LINE);
  check(approvalAt >= 0 && closingAt >= 0, 'output shows both the approval and the closing-commit line');
  check(approvalAt < closingAt, 'review output comes before the closing-commit line', `${approvalAt} vs ${closingAt}`);
};

const checkReviewArtifact = (scenario: CommitScenario): void => {
  const artifact = findReviewArtifact(scenario);
  check(artifact !== undefined, 'a review artifact was written');
  if (artifact === undefined) return;
  const commitSeconds = Number(git(scenario, 'log', '-1', '--format=%ct'));
  const artifactSeconds = Math.floor(fs.statSync(artifact).mtimeMs / 1000);
  check(artifactSeconds <= commitSeconds, 'the review artifact was written before the commit', `${artifactSeconds} vs ${commitSeconds}`);
};

const checkRun = (result: RunResult, stub: CommitStub): void => {
  check(result.exitCode === 0, 'wf issue exits 0', result.output.slice(-600));
  checkOrdering(result.output);
  check(stub.requestCount() === 1, 'the stub received exactly one request', String(stub.requestCount()));
};

async function runScenario(stub: CommitStub): Promise<void> {
  const scenario = createCommitScenario('wf-to-review-', PLAN_NAME, { estimatedComplexity: 'medium' });
  try {
    const commitsBefore = commitCount(scenario);
    const result = await runIssueAsync(scenario, stub.baseUrl, { to: 'review' });
    checkRun(result, stub);
    checkCommit(scenario, commitsBefore);
    checkReviewArtifact(scenario);
  } finally {
    cleanupCommitScenario(scenario);
  }
}

async function main(): Promise<void> {
  if (!fs.existsSync(distMainPath)) {
    console.error('dist/main.js must exist before running this smoke test. Run `yarn build` first.');
    process.exit(1);
  }
  console.log('\n --to review commits after review\n');
  const stub = await startCommitStub(GENERATED_SUBJECT);
  try {
    await runScenario(stub);
  } finally {
    await stopCommitStub(stub);
  }
  summarise(counts);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
