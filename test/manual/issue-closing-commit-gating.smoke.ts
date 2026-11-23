/**
 * Manual smoke test: the closing commit after `wf issue ... --to implement` only happens when it should
 *
 * Run: nr test:manual issue-closing-commit-gating.smoke
 *
 * Scenario: `wf issue <plan> --from implement --to implement` runs in a temp repo with a fake agent and a local stub
 * of the AI provider. The closing commit step must commit a low or medium plan that implement changed, and must leave
 * everything alone for a high plan and when the tree held unrelated uncommitted work before implement started.
 *
 * Verifies:
 *   1. Medium plan, agent edits src/a.ts: one new commit and a clean tree.
 *   2. Low plan: same as 1.
 *   3. High plan: no new commit and src/a.ts is still modified.
 *   4. Medium plan, agent edits nothing, `notes.txt` was left uncommitted beforehand: no new commit and `notes.txt`
 *      is still untracked.
 *   5. `--to commit` on a medium plan: exactly one new commit and one commit-message request (no double commit).
 *   6. `--to review`, agent edits nothing, `notes.txt` already uncommitted: review is skipped, nothing is committed.
 *   7. `--to review`, agent commits its own work: the review stage is entered, not skipped; no extra commit.
 *   8. Every run exits 0.
 *
 * Wire up: compiled CLI (`dist/main.js issue`), fake claude implements and reviews, HTTP stub answers the
 * commit-message call.
 * Teardown: temp repos, fake CLI and stub server removed.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  cleanupCommitScenario, createCommitScenario, GENERATED_SUBJECT, runIssueAsync, setAgentCommits,
  setAgentEdits, startCommitStub, stopCommitStub, type CommitScenario, type CommitStub,
} from './support/commit-stage-cli-harness';
import { distMainPath, type RunResult } from './support/implement-cli-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const PLAN_NAME = '2026-11-12-proj-4220-closing-commit';

type CaseOptions = {
  agentCommits?: boolean;
  complexity: string;
  edits?: boolean;
  notesBeforehand?: boolean;
  silent?: boolean;
  to?: string;
};

type Baseline = { commits: number; requests: number };

type CaseOutcome = { exitCode: number | null; commitsAdded: number; status: string; requests: number; output: string };

const git = (scenario: CommitScenario, ...args: string[]): string =>
  execFileSync('git', args, { cwd: scenario.harness.repoDir, encoding: 'utf-8' }).trim();

const commitCount = (scenario: CommitScenario): number => Number(git(scenario, 'rev-list', '--count', 'HEAD'));

const check = (ok: boolean, label: string, detail?: string): void => {
  if (ok) pass(label);
  else fail(label, detail);
};

const readOutcome = (scenario: CommitScenario, stub: CommitStub, before: Baseline, result: RunResult): CaseOutcome => ({
  exitCode: result.exitCode,
  commitsAdded: commitCount(scenario) - before.commits,
  status: git(scenario, 'status', '--porcelain'),
  requests: stub.requestCount() - before.requests,
  output: result.output,
});

const runCase = async (stub: CommitStub, options: CaseOptions): Promise<CaseOutcome> => {
  const scenario = createCommitScenario('wf-gating-', PLAN_NAME, { estimatedComplexity: options.complexity });
  try {
    if (options.agentCommits) setAgentCommits(scenario);
    else setAgentEdits(scenario, options.edits ?? true);
    if (options.notesBeforehand) fs.writeFileSync(path.join(scenario.harness.repoDir, 'notes.txt'), 'mine\n');
    const before = { commits: commitCount(scenario), requests: stub.requestCount() };
    const result = await runIssueAsync(scenario, stub.baseUrl, { extraArgs: options.silent === false ? [] : ['--silent'], to: options.to });
    return readOutcome(scenario, stub, before, result);
  } finally {
    cleanupCommitScenario(scenario);
  }
};

const checkExit = (outcome: CaseOutcome, label: string): void =>
  check(outcome.exitCode === 0, `${label}: wf issue exits 0`, outcome.output.slice(-600));

const checkCommitted = (outcome: CaseOutcome, label: string): void => {
  checkExit(outcome, label);
  check(outcome.commitsAdded === 1, `${label}: one new commit`, String(outcome.commitsAdded));
  check(outcome.status === '', `${label}: working tree is clean`, outcome.status);
};

async function checkMediumAndLowCommit(stub: CommitStub): Promise<void> {
  checkCommitted(await runCase(stub, { complexity: 'medium' }), 'medium plan');
  checkCommitted(await runCase(stub, { complexity: 'low' }), 'low plan');
}

async function checkHighPlanIsLeftAlone(stub: CommitStub): Promise<void> {
  const outcome = await runCase(stub, { complexity: 'high' });
  checkExit(outcome, 'high plan');
  check(outcome.commitsAdded === 0, 'high plan: no new commit', String(outcome.commitsAdded));
  check(outcome.status.includes('src/a.ts'), 'high plan: src/a.ts is still modified', outcome.status);
}

async function checkPreexistingWorkIsNotCommitted(stub: CommitStub): Promise<void> {
  const outcome = await runCase(stub, { complexity: 'medium', edits: false, notesBeforehand: true });
  checkExit(outcome, 'unchanged by agent');
  check(outcome.commitsAdded === 0, 'unchanged by agent: no new commit', String(outcome.commitsAdded));
  check(outcome.status.includes('?? notes.txt'), 'unchanged by agent: notes.txt is still untracked', outcome.status);
}

async function checkToCommitCommitsOnce(stub: CommitStub): Promise<void> {
  const outcome = await runCase(stub, { complexity: 'medium', to: 'commit' });
  checkCommitted(outcome, '--to commit');
  check(outcome.requests === 1, '--to commit: exactly one commit-message request', String(outcome.requests));
}

async function checkReviewIsSkippedWhenAgentChangedNothing(stub: CommitStub): Promise<void> {
  const outcome = await runCase(stub, {
    complexity: 'medium', edits: false, notesBeforehand: true, silent: false, to: 'review',
  });
  checkExit(outcome, 'no agent changes, --to review');
  check(outcome.output.includes('Skipping review'), 'no agent changes, --to review: the review is skipped', outcome.output.slice(-400));
  check(outcome.commitsAdded === 0, 'no agent changes, --to review: no new commit', String(outcome.commitsAdded));
  check(outcome.status.includes('?? notes.txt'), 'no agent changes, --to review: notes.txt is untouched', outcome.status);
}

async function checkReviewRunsWhenAgentCommittedItsWork(stub: CommitStub): Promise<void> {
  const outcome = await runCase(stub, { agentCommits: true, complexity: 'medium', silent: false, to: 'review' });
  checkExit(outcome, 'agent committed, --to review');
  check(outcome.output.includes('STAGE 4: Code Review'), 'agent committed, --to review: the review stage runs', outcome.output.slice(-400));
  check(!outcome.output.includes('Skipping review'), 'agent committed, --to review: the review is not skipped');
  check(outcome.commitsAdded === 1, 'agent committed, --to review: only the agent commit exists', String(outcome.commitsAdded));
  check(outcome.requests === 0, 'agent committed, --to review: wf generated no message', String(outcome.requests));
}

async function runChecks(stub: CommitStub): Promise<void> {
  await checkMediumAndLowCommit(stub);
  await checkHighPlanIsLeftAlone(stub);
  await checkPreexistingWorkIsNotCommitted(stub);
  await checkToCommitCommitsOnce(stub);
  await checkReviewIsSkippedWhenAgentChangedNothing(stub);
  await checkReviewRunsWhenAgentCommittedItsWork(stub);
}

async function main(): Promise<void> {
  if (!fs.existsSync(distMainPath)) {
    console.error('dist/main.js must exist before running this smoke test. Run `yarn build` first.');
    process.exit(1);
  }
  console.log('\n closing commit gating\n');
  const stub = await startCommitStub(GENERATED_SUBJECT);
  try {
    await runChecks(stub);
  } finally {
    await stopCommitStub(stub);
  }
  summarise(counts);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
