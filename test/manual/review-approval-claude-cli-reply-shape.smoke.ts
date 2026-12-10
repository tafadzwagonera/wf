/**
 * Manual smoke test: a claude CLI approval reply of the form {approved, approvalReason} is accepted
 *
 * Run (after `nest build`): nr test:manual review-approval-claude-cli-reply-shape.smoke
 *
 * Scenario: a user reviews an uncommitted edit through the compiled CLI with stages.review on anthropic/cli and
 * stages.review.approval.model set. A fake `claude` binary replays the canned review for the review call and the
 * epilogue, then an approval-shaped reply (or a wrong-shaped one) for the approval call. The recorded call order
 * is review, epilogue, approval.
 *
 * Verifies:
 *   1. With an approval-shaped reply, the CLI exits 0 with no "Failed to parse" text
 *   2. Exactly one claude call carries the approval prompt, and it runs on the approval model
 *   3. With a wrong-shaped reply, the CLI exits non-zero
 *   4. With a wrong-shaped reply, output names "Failed to parse review approval from agent response"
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

const config = [
  'export default {',
  "  ai: [{ provider: 'anthropic', model: 'claude-sonnet-4-6', default: true, apiKey: 'test-key' }],",
  '  stages: {',
  "    review: { provider: 'anthropic', backend: 'cli', model: 'claude-sonnet-4-6',",
  `      approval: { model: '${APPROVAL_MODEL}' } },`,
  '  },',
  '};',
  '',
].join('\n');

const setupHarness = (prefix: string, approvalReply: Record<string, unknown>): ReviewHarness => {
  const harness = setupReviewHarness(prefix, [review, review, approvalReply]);
  fs.rmSync(path.join(harness.repoDir, 'wf.config.js'));
  fs.symlinkSync(path.join(projectRoot, 'node_modules'), path.join(harness.repoDir, 'node_modules'));
  fs.writeFileSync(path.join(harness.repoDir, 'wf.config.ts'), config, 'utf-8');
  return harness;
};

const approvalCalls = (harness: ReviewHarness): string[] =>
  Array.from({ length: countReviewSpawns(harness) }, (_unused, index) => readReviewPrompt(harness, index + 1))
    .filter(call => call.includes(APPROVAL_PROMPT_MARKER));

function verifyApprovalShapedReply(): void {
  const harness = setupHarness('wf-review-approval-claude-ok-', { approved: true, approvalReason: 'No blocking issues.' });
  try {
    const result = runReview(harness);
    assert('approval-shaped reply exits 0 without a parse failure',
      result.exitCode === 0 && !result.output.includes('Failed to parse'), result.output.slice(0, 1500));
    const calls = approvalCalls(harness);
    assert('one claude call carries the approval prompt', calls.length === 1, `calls=${calls.length}`);
    assert('the approval call runs on the approval model', calls[0]?.includes(APPROVAL_MODEL) === true, calls[0]);
  } finally {
    cleanupReviewHarness(harness);
  }
}

function verifyWrongShapedReply(): void {
  const harness = setupHarness('wf-review-approval-claude-bad-', { wrong: 'shape' });
  try {
    const result = runReview(harness);
    assert('wrong-shaped reply exits non-zero', result.exitCode !== 0, `exit=${result.exitCode}`);
    assert('error names the approval step',
      result.output.includes('Failed to parse review approval from agent response'), result.output.slice(0, 1500));
  } finally {
    cleanupReviewHarness(harness);
  }
}

function main(): void {
  console.log('\n review approval claude cli reply shape\n');
  withEnv({ NO_COLOR: '1' });
  try {
    verifyApprovalShapedReply();
    verifyWrongShapedReply();
  } finally {
    restoreEnv();
  }
  summarise(counts);
}

main();
