/**
 * Manual smoke test: the Codex CLI backend loads the wf_investigator role file on new and resumed turns, counts only
 * that role's spawns, and deletes the role file afterwards
 *
 * Run (after `yarn build`): nr test:manual codex-investigator-role.smoke
 *
 * Scenario: `node dist/main.js issue:review --silent --skip-verification` with the review stage on the Codex CLI
 * backend. The fake `codex` records its argv and copies the role file named by `agents.wf_investigator.config_file`
 * while it runs. Each main review turn streams two completed `spawn_agent` items and writes their rollouts under
 * `$CODEX_HOME/sessions/<today>/`: one with `agent_role` `wf_investigator`, one with `worker`. The review has two
 * warnings, so wf needs 2 and sees 1 and resumes the session once. A variant writes no rollout for the second spawn.
 *
 * Config under test:
 *   stages: { review: { provider: 'openai', backend: 'cli', model: 'gpt-5.1-codex' } }
 *   CODEX_HOME=<tmp>/codex-home node dist/main.js issue:review --silent --skip-verification
 *
 * Verify:
 *   1. The review command exits 0.
 *   2. The first main turn's argv carries `-c agents.wf_investigator.description=...` and
 *      `-c agents.wf_investigator.config_file=...`.
 *   3. The retry argv runs `exec --json resume tid-1` and carries both `-c` overrides.
 *   4. The captured role file pins the cheap OpenAI model, a read-only sandbox, and developer instructions.
 *   5. After the run, no role file recorded in any argv still exists.
 *   6. The retry prompt reports `expected 2, saw 1`, so the `worker` spawn was not counted.
 *   7. No `codex.sub-agents role unverified` line is logged; the no-rollout variant logs one with
 *      `1 spawn_agent call(s)` and, counting the unverified spawn, does not retry.
 *
 * Wire up: support/codex-investigator-harness.ts (built on review-cli-harness: temp repo, fake `codex` first on PATH,
 * isolated HOME and WF_HOME); CODEX_HOME is set with withEnv/restoreEnv. Requires `yarn build`.
 * Teardown: the harness temp root (repo, bin, home, codex-home, capture) is removed and the environment restored.
 */
import * as fs from 'node:fs';
import { DEFAULT_OPENAI_MECHANICAL_MODEL } from '../../src/common/constants';
import { restoreEnv, withEnv } from '../../src/common/testing/env';
import { colors } from './support/colors';
import {
  readCapturedRole, readRoleConfigPath, setupCodexInvestigatorHarness, type CodexInvestigatorHarness,
  type CodexSpawn,
} from './support/codex-investigator-harness';
import {
  cleanupReviewHarness, countReviewSpawns, distMainPath, readReviewPrompt, readWfLog, runReview,
  type ReviewRunResult,
} from './support/review-cli-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const RULE_ID = '[review-evidence-delegation-required]';
const UNVERIFIED_MARKER = 'codex.sub-agents role unverified';
const CHANGED_LINE = "exports.greet = () => 'hello there';";

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const citation = { file: 'greeter.js', line: 1, quote: CHANGED_LINE };

const warning = (message: string) => ({
  severity: 'warning', risk: 0.1, message, ...citation,
  entryPointTrace: { entryPoint: 'greet()', steps: [citation] },
  evidence: [{ ...citation, note: message }],
});

const reviewJson = JSON.stringify({
  summary: 'Smoke review', traceProvenance: 'unavailable', suggestions: [], approved: true,
  issues: [warning('Greeting text changed without a test.'), warning('Greeting is not localised.')],
});

const mainTurnCalls = (harness: CodexInvestigatorHarness): number[] =>
  Array.from({ length: countReviewSpawns(harness) }, (_, index) => index + 1)
    .filter(call => readReviewPrompt(harness, call).includes('Output contract'));

const hasRoleOverrides = (recordedCall: string): boolean => {
  const lines = recordedCall.split('\n');
  const overrideAfterFlag = (prefix: string): boolean =>
    lines.some((line, index) => line.startsWith(prefix) && lines[index - 1] === '-c');
  return overrideAfterFlag('agents.wf_investigator.description="') && overrideAfterFlag('agents.wf_investigator.config_file="');
};

const withCodexHarness = (
  prefix: string,
  spawnsPerMainTurn: CodexSpawn[][],
  verify: (harness: CodexInvestigatorHarness, run: ReviewRunResult) => void,
): void => {
  const harness = setupCodexInvestigatorHarness(prefix, { reviewJson, spawnsPerMainTurn });
  try {
    withEnv({ CODEX_HOME: harness.codexHome });
    verify(harness, runReview(harness));
  } finally {
    restoreEnv();
    cleanupReviewHarness(harness);
  }
};

const verifyRoleFile = (harness: CodexInvestigatorHarness, firstCall: number): void => {
  const role = readCapturedRole(harness, firstCall);
  assert('role file pins the cheap OpenAI model', role.includes(`model = "${DEFAULT_OPENAI_MECHANICAL_MODEL}"`), role);
  assert('role file sets a read-only sandbox', role.includes('sandbox_mode = "read-only"'));
  assert('role file carries developer instructions', role.includes('developer_instructions = '));
  const leftovers = mainTurnCalls(harness)
    .map(call => readRoleConfigPath(readReviewPrompt(harness, call)))
    .filter((rolePath): rolePath is string => rolePath !== undefined && fs.existsSync(rolePath));
  assert('no recorded role file remains after the run', leftovers.length === 0, leftovers.join(', '));
};

const verifyRoleArgs = (first: string, retry: string): void => {
  assert('first main turn carries both -c role overrides', hasRoleOverrides(first), first.slice(0, 400));
  assert('retry runs exec --json resume tid-1', retry.startsWith('exec\n--json\nresume\ntid-1\n'), retry.slice(0, 200));
  assert('retry carries both -c role overrides', hasRoleOverrides(retry));
  assert('retry prompt reports expected 2, saw 1', retry.includes(RULE_ID) && retry.includes('expected 2, saw 1'),
    retry.slice(-600));
};

const verifyVerifiedRoles = (): void => {
  const spawns = [{ threadId: 't-inv', role: 'wf_investigator' }, { threadId: 't-other', role: 'worker' }];
  withCodexHarness('wf-codex-role-a-', [spawns, spawns], (harness, { exitCode, output }) => {
    assert('review command exits 0', exitCode === 0, output.slice(-800));
    const [firstCall, retryCall] = mainTurnCalls(harness);
    verifyRoleArgs(readReviewPrompt(harness, firstCall), readReviewPrompt(harness, retryCall ?? -1));
    verifyRoleFile(harness, firstCall);
    assert('no role-unverified line is logged', !readWfLog(harness).includes(UNVERIFIED_MARKER));
  });
};

const verifyMissingRollout = (): void => {
  const spawns = [{ threadId: 't-inv', role: 'wf_investigator' }, { threadId: 't-lost' }];
  withCodexHarness('wf-codex-role-b-', [spawns], (harness, { exitCode, output }) => {
    assert('no-rollout variant: review command exits 0', exitCode === 0, output.slice(-800));
    const unverified = readWfLog(harness).split('\n').filter(line => line.includes(UNVERIFIED_MARKER));
    assert('no-rollout variant: one role-unverified WARN names 1 spawn_agent call',
      unverified.length === 1 && unverified[0].includes('[WARN]') && unverified[0].includes('1 spawn_agent call(s)'),
      unverified.join('\n'));
    assert('no-rollout variant: unverified spawn counts, so no retry runs', mainTurnCalls(harness).length === 1,
      `main turns=${mainTurnCalls(harness).length}`);
  });
};

const failMissingDist = (): never => {
  fail('dist/main.js must exist', 'Run `yarn build` first.');
  return process.exit(1);
};

const main = (): void => {
  console.log(colors.bold(colors.cyan('\n  Codex investigator role — smoke test\n')));
  if (!fs.existsSync(distMainPath)) failMissingDist();
  verifyVerifiedRoles();
  verifyMissingRollout();
  summarise(counts);
};

main();
