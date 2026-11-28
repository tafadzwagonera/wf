/**
 * Manual smoke test: issue:review treats the first -r repo as the anchor and later repos as read-only context
 *
 * Run (after `yarn build`): nr test:manual review-cross-repo-context.smoke
 *
 * Scenario: `node dist/main.js issue:review --silent --skip-verification -r <repos...>` with a fake `claude`
 * on PATH, an isolated HOME and an uncommitted change in a temp git repo named `repo`.
 *
 * Verify:
 *   1. `-r repo repo-missing` exits 1, names the missing repository, and spawns no agent.
 *   2. `-r repo repo` (the anchor repeated) behaves like `-r repo`: exits 0 and spawns the main turn and epilogue only.
 *   3. The repeated anchor adds no "Related repositories" section to the review prompt.
 *
 * Wire up: support/review-cli-harness.ts (temp repo, fake `claude`, isolated HOME); requires `yarn build`.
 * Teardown: the harness temp root is removed.
 */
import * as fs from 'node:fs';
import {
  cleanupReviewHarness, countReviewSpawns, distMainPath, readReviewPrompt, runReviewCli, setupReviewHarness,
  type ReviewHarness,
} from './support/review-cli-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const review = { summary: 'Smoke review', issues: [], suggestions: [], approved: true };

const baseArgs = ['--silent', '--skip-verification'];

function verifyUnresolvedContextRepo(harness: ReviewHarness): void {
  const missing = runReviewCli(harness, [...baseArgs, '-r', 'repo', 'repo-missing']);
  assert('unresolved context repo exits 1', missing.exitCode === 1, `exit=${missing.exitCode}\n${missing.output}`);
  assert('error names the missing repository', missing.output.includes("Repository 'repo-missing' not found"),
    missing.output);
  assert('no agent is spawned for an unresolved context repo', countReviewSpawns(harness) === 0);
}

function verifyRepeatedAnchor(harness: ReviewHarness): void {
  const repeated = runReviewCli(harness, [...baseArgs, '-r', 'repo', 'repo']);
  assert('repeating the anchor exits 0', repeated.exitCode === 0, `exit=${repeated.exitCode}\n${repeated.output}`);
  assert('repeating the anchor spawns only the review turns', countReviewSpawns(harness) === 2,
    `spawns=${countReviewSpawns(harness)}`);
  assert('repeating the anchor adds no Related repositories section',
    !readReviewPrompt(harness, 1).includes('## Related repositories'));
}

function main(): void {
  if (!fs.existsSync(distMainPath)) {
    fail('dist/main.js must exist before running this smoke test', 'Run `yarn build` first.');
    process.exit(1);
  }
  const harness = setupReviewHarness('wf-review-cross-repo-', review);
  try {
    verifyUnresolvedContextRepo(harness);
    verifyRepeatedAnchor(harness);
  } finally {
    cleanupReviewHarness(harness);
  }
  summarise(counts);
}

main();
