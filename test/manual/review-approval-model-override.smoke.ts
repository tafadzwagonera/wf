/**
 * Manual smoke test: stages.review.approval runs a second review call on the configured model
 *
 * Run (after `nest build`): nr test:manual review-approval-model-override.smoke
 *
 * Scenario: a user reviews an uncommitted edit in a temp git repo through the compiled CLI. A fake `claude`
 * binary, the stubbed provider endpoint for the cli backend, replays a canned approved review for every call.
 * Once with `stages.review.approval.model` set in wf.config.ts and once without it. The temp repo links the
 * project node_modules so the real config loader can resolve jiti and load the TypeScript config.
 *
 * Verifies:
 *   1. With approval set, the log has review-stage.approval_started naming the approval model
 *   2. With approval set, one recorded claude call carries the approval prompt and the approval model
 *   3. Without approval, the log has no review-stage.approval_ line and no call carries the approval prompt
 *
 * Wire up: support/review-cli-harness.ts (temp git repo, fake `claude` on PATH, isolated HOME).
 * Teardown: the harness temp root is removed via cleanupReviewHarness.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { restoreEnv, withEnv } from '../../src/common/testing/env';
import {
  cleanupReviewHarness, countReviewSpawns, projectRoot, readReviewPrompt, runReview, setupReviewHarness,
  type ReviewHarness,
} from './support/review-cli-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const APPROVAL_MODEL = 'claude-haiku-approval';
const APPROVAL_PROMPT_MARKER = 'Decide whether this change is approved';

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const review = { summary: 'Smoke review', issues: [], suggestions: [], approved: true };

const configWithApproval = [
  'export default {',
  "  ai: [{ provider: 'anthropic', model: 'claude-sonnet-4-6', default: true, apiKey: 'test-key' }],",
  '  stages: {',
  "    review: { provider: 'anthropic', backend: 'cli', model: 'claude-sonnet-4-6',",
  `      approval: { model: '${APPROVAL_MODEL}' } },`,
  '  },',
  '};',
  '',
].join('\n');

const readLogs = (harness: ReviewHarness): string => {
  const logDir = path.join(harness.homeDir, '.wf', 'logs');
  return fs.readdirSync(logDir).map(file => fs.readFileSync(path.join(logDir, file), 'utf-8')).join('\n');
};

const approvalCalls = (harness: ReviewHarness): string[] =>
  Array.from({ length: countReviewSpawns(harness) }, (_unused, index) => readReviewPrompt(harness, index + 1))
    .filter(call => call.includes(APPROVAL_PROMPT_MARKER));

const logNamesApprovalModel = (logs: string): boolean =>
  logs.split('\n').some(line =>
    line.includes('review-stage.approval_started') && line.includes(`model=${APPROVAL_MODEL}`));

const writeTypeScriptConfig = (harness: ReviewHarness): void => {
  fs.rmSync(path.join(harness.repoDir, 'wf.config.js'));
  fs.symlinkSync(path.join(projectRoot, 'node_modules'), path.join(harness.repoDir, 'node_modules'));
  fs.writeFileSync(path.join(harness.repoDir, 'wf.config.ts'), configWithApproval, 'utf-8');
};

function verifyWithApproval(): void {
  const harness = setupReviewHarness('wf-review-approval-on-', review);
  try {
    writeTypeScriptConfig(harness);
    const result = runReview(harness);
    assert('review with approval exits 0', result.exitCode === 0, result.output.slice(0, 1500));
    assert('log names the approval model', logNamesApprovalModel(readLogs(harness)));
    const calls = approvalCalls(harness);
    assert('one claude call carries the approval prompt', calls.length === 1, `calls=${calls.length}`);
    assert('the approval call runs on the approval model', calls[0]?.includes(APPROVAL_MODEL) === true, calls[0]);
  } finally {
    cleanupReviewHarness(harness);
  }
}

function verifyWithoutApproval(): void {
  const harness = setupReviewHarness('wf-review-approval-off-', review);
  try {
    const result = runReview(harness);
    assert('review without approval exits 0', result.exitCode === 0, result.output.slice(0, 600));
    assert('log has no approval line', !readLogs(harness).includes('review-stage.approval_'));
    assert('no call carries the approval prompt', approvalCalls(harness).length === 0);
  } finally {
    cleanupReviewHarness(harness);
  }
}

function main(): void {
  console.log('\n review approval model override\n');
  withEnv({ NO_COLOR: '1' });
  try {
    verifyWithApproval();
    verifyWithoutApproval();
  } finally {
    restoreEnv();
  }
  summarise(counts);
}

main();
