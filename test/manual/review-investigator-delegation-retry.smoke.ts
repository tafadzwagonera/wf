/**
 * Manual smoke test: issue:review resumes its session once when too few `wf-investigator` sub-agents ran,
 * and keeps the retried review
 *
 * Run (after `yarn build`): nr test:manual review-investigator-delegation-retry.smoke
 *
 * Scenario: `node dist/main.js issue:review --silent --skip-verification` on an uncommitted change in a temp git
 * repo, with the review stage on the claude CLI backend. The fake `claude` returns two warnings on every turn.
 * Each review call is a main turn followed by an epilogue turn, so a retried review spawns: main 1, epilogue 2,
 * retry 3, epilogue 4.
 *   - Scenario A: turn 1 streams one `wf-investigator` dispatch (needs 2, saw 1); the resumed turn streams one more.
 *   - Scenario B: no turn streams a dispatch, so the shortfall survives the single retry.
 *
 * Config under test:
 *   stages: { review: { provider: 'anthropic', backend: 'cli', model: 'claude-sonnet-4-6' } }
 *
 * Verify:
 *   1. The review command exits 0 in both scenarios.
 *   2. Scenario A, spawn 3 resumes `sess-1` and its prompt carries `[review-evidence-delegation-required]`,
 *      `expected 2, saw 1` and `wf-investigator`; spawn 1's prompt does not carry the rule id.
 *   3. Main turns (spawns 1 and 3) receive the `wf-investigator` --agents definition; epilogues (2 and 4) do not.
 *   4. The fake claude spawns exactly 4 times: one retry, never two, and the retried review reaches its epilogue.
 *   5. Scenario A logs `review.delegation.count required=2 seen=1`, one `review.delegation.shortfall` line and no
 *      `review.delegation.shortfall-persisted` line, because 1 + 1 dispatches across the resumed session meet it.
 *   6. Scenario B logs one WARN `review.delegation.shortfall-persisted` line with `expected 2, saw 0`, and the
 *      review still completes (exit 0 and the retried review's epilogue ran).
 *
 * Wire up: support/review-cli-harness.ts (temp repo, fake `claude` on PATH, isolated HOME and WF_HOME); each
 * scenario entry carries `toolUses` that the fake streams before its result. Requires `yarn build`.
 * Teardown: cleanupReviewHarness removes each scenario's temp root.
 */
import * as fs from 'node:fs';
import { colors } from './support/colors';
import {
  cleanupReviewHarness, countReviewSpawns, distMainPath, readRecordedArg, readReviewPrompt, readWfLog,
  runReview, setupReviewHarness, type ReviewHarness, type ReviewRunResult,
} from './support/review-cli-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const RULE_ID = '[review-evidence-delegation-required]';
const INVESTIGATOR = 'wf-investigator';
const CHANGED_LINE = "exports.greet = () => 'hello there';";

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const citation = { file: 'greeter.js', line: 1, quote: CHANGED_LINE };

const warning = (message: string) => ({
  severity: 'warning', risk: 0.1, message, ...citation,
  entryPointTrace: { entryPoint: 'greet()', steps: [citation] },
  evidence: [{ ...citation, note: message }],
});

const investigatorDispatch = {
  subagent_type: INVESTIGATOR, description: 'Validate issue', prompt: 'Cite file:line evidence.',
};

const reviewTurn = (toolUses: Array<Record<string, unknown>>) => ({
  summary: 'Smoke review',
  issues: [warning('Greeting text changed without a test.'), warning('Greeting is not localised.')],
  suggestions: [],
  approved: true,
  toolUses,
});

const linesWith = (log: string, needle: string): string[] => log.split('\n').filter(line => line.includes(needle));

const withHarness = (
  prefix: string,
  turns: Array<Record<string, unknown>>,
  verify: (harness: ReviewHarness, run: ReviewRunResult) => void,
): void => {
  const harness = setupReviewHarness(prefix, turns);
  try {
    verify(harness, runReview(harness));
  } finally {
    cleanupReviewHarness(harness);
  }
};

const MAIN_SPAWNS = [1, 3];
const EPILOGUE_SPAWNS = [2, 4];

const verifySpawnArgs = (label: string, harness: ReviewHarness): void => {
  for (const call of MAIN_SPAWNS) {
    const agents = readRecordedArg(readReviewPrompt(harness, call), '--agents') ?? '';
    assert(`${label}: main spawn ${call} receives the wf-investigator --agents definition`,
      agents.includes(`"${INVESTIGATOR}"`), agents.slice(0, 200));
  }
  for (const call of EPILOGUE_SPAWNS) {
    assert(`${label}: epilogue spawn ${call} receives no --agents`,
      readRecordedArg(readReviewPrompt(harness, call), '--agents') === undefined);
  }
  assert(`${label}: fake claude spawned exactly 4 times`, countReviewSpawns(harness) === 4,
    `spawns=${countReviewSpawns(harness)}`);
};

const verifyRetryPrompt = (harness: ReviewHarness): void => {
  const retry = readReviewPrompt(harness, 3);
  const resumeId = readRecordedArg(retry, '--resume');
  assert('A: retry resumes sess-1', resumeId === 'sess-1', `--resume=${resumeId}`);
  assert('A: retry prompt carries the rule id', retry.includes(RULE_ID), retry.slice(-600));
  assert('A: retry prompt reports expected 2, saw 1', retry.includes('expected 2, saw 1'));
  assert('A: retry instruction names wf-investigator', retry.includes(`Use the read-only ${INVESTIGATOR} sub-agent`));
  assert('A: first prompt does not carry the rule id', !readReviewPrompt(harness, 1).includes(RULE_ID));
};

const verifyRetryLog = (log: string): void => {
  assert('A: the first review logs required=2 seen=1',
    linesWith(log, 'review.delegation.count required=2 seen=1').length === 1, log.slice(-800));
  assert('A: one review.delegation.shortfall line is logged',
    linesWith(log, 'review.delegation.shortfall ').length === 1, log.slice(-800));
  assert('A: no shortfall-persisted line is logged',
    linesWith(log, 'review.delegation.shortfall-persisted').length === 0);
};

const verifyRetryMeetsRequirement = (): void => {
  const turns = [
    reviewTurn([investigatorDispatch]), reviewTurn([]), reviewTurn([investigatorDispatch]), reviewTurn([]),
  ];
  withHarness('wf-review-deleg-a-', turns, (harness, { exitCode, output }) => {
    assert('A: review command exits 0', exitCode === 0, output.slice(-800));
    verifyRetryPrompt(harness);
    verifySpawnArgs('A', harness);
    verifyRetryLog(readWfLog(harness));
  });
};

const verifyShortfallPersists = (): void => {
  const turns = [reviewTurn([]), reviewTurn([]), reviewTurn([]), reviewTurn([])];
  withHarness('wf-review-deleg-b-', turns, (harness, { exitCode, output }) => {
    assert('B: review command exits 0', exitCode === 0, output.slice(-800));
    verifySpawnArgs('B', harness);
    const log = readWfLog(harness);
    const persisted = linesWith(log, 'review.delegation.shortfall-persisted').filter(line => line.includes('[WARN]'));
    assert('B: one WARN shortfall-persisted line is logged', persisted.length === 1, log.slice(-800));
    assert('B: persisted line reports expected 2, saw 0', persisted[0]?.includes('expected 2, saw 0') ?? false, persisted[0]);
  });
};

const failMissingDist = (): never => {
  fail('dist/main.js must exist', 'Run `yarn build` first.');
  return process.exit(1);
};

const main = (): void => {
  console.log(colors.bold(colors.cyan('\n  Review investigator delegation retry — smoke test\n')));
  if (!fs.existsSync(distMainPath)) failMissingDist();
  verifyRetryMeetsRequirement();
  verifyShortfallPersists();
  summarise(counts);
};

main();
