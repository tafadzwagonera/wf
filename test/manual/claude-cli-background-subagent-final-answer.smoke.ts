/**
 * Manual Test: a background sub-agent's report log shows its final answer, not its earlier narration
 *
 * Run (after `yarn build`): nr test:manual claude-cli-background-subagent-final-answer.smoke
 *
 * Scenario: `node dist/main.js issue:review --skip-verification` with the review stage on the Claude CLI
 * backend. A stub `claude` launches a background `Agent` task and emits a `task_notification` whose
 * `output_file` transcript holds a narration record (stop_reason tool_use) then the final answer (end_turn).
 *
 * Verifies:
 *   1. issue:review exits 0.
 *   2. The agent log holds `[claude-cli] Sub-agent report (<description>):` followed by the final answer.
 *   3. The agent log does not contain the narration text.
 *   4. stdout carries neither `Sub-agent report` nor the narration text.
 *
 * Wire up: support/background-subagent-scenario.ts builds the harness and the stub `claude`. Requires `yarn build`.
 * Teardown: the harness temp root, including the transcript, is removed.
 */
import { createReporter, summarise } from './support/reporter';
import {
  DESCRIPTION, FINAL_ANSWER, NARRATION, runBackgroundScenario, type BackgroundRun,
} from './support/background-subagent-scenario';

const { counts, pass, fail } = createReporter();

const check = (condition: boolean, message: string, detail?: string): void => {
  if (condition) pass(message);
  else fail(message, detail);
};

const checkFinalAnswerRun = ({ exitCode, output, agentLog }: BackgroundRun): void => {
  check(exitCode === 0, 'issue:review exits 0', output.slice(-600));
  check(agentLog.includes(`[claude-cli] Sub-agent report (${DESCRIPTION}):\n${FINAL_ANSWER}`),
    'agent log holds the final answer as the report', agentLog.slice(-800));
  check(!agentLog.includes(NARRATION), 'agent log does not contain the narration', agentLog.slice(-800));
  check(!output.includes('Sub-agent report') && !output.includes(NARRATION),
    'stdout carries no sub-agent report or narration', output.slice(-600));
};

const main = (): void => {
  console.log('\n Background sub-agent report logs the final answer\n');
  checkFinalAnswerRun(runBackgroundScenario({
    prefix: 'wf-bg-subagent-final-',
    summary: 'short',
    transcript: [
      { text: NARRATION, stopReason: 'tool_use' },
      { text: FINAL_ANSWER, stopReason: 'end_turn' },
    ],
  }));
  summarise(counts);
};

main();
