/**
 * Manual Test: a background sub-agent report falls back to the summary and notes the missing final answer
 *
 * Run (after `yarn build`): nr test:manual claude-cli-background-subagent-report-fallback.smoke
 *
 * Scenario: `node dist/main.js issue:review --skip-verification` with a stub `claude` that launches a background
 * `Agent` task. Case A: the transcript holds only narration. Case B: the transcript holds the final answer
 * followed by later narration.
 *
 * Verifies:
 *   1. Case A: issue:review exits 0.
 *   2. Case A: the agent log holds the summary plus `(transcript not yet flushed: <output_file>)`.
 *   3. Case A: the agent log does not contain the narration text.
 *   4. Case B: issue:review exits 0.
 *   5. Case B: the agent log report is the final answer and the log does not contain the narration text.
 *
 * Wire up: support/background-subagent-scenario.ts builds one harness and stub `claude` per case. Requires
 * `yarn build`.
 * Teardown: each harness temp root is removed.
 */
import { createReporter, summarise } from './support/reporter';
import { DESCRIPTION, FINAL_ANSWER, NARRATION, runBackgroundScenario } from './support/background-subagent-scenario';

const { counts, pass, fail } = createReporter();

const SUMMARY = 'Agent finished';

const check = (condition: boolean, message: string, detail?: string): void => {
  if (condition) pass(message);
  else fail(message, detail);
};

const checkNarrationOnly = (): void => {
  const { exitCode, output, agentLog, outputFile } = runBackgroundScenario({
    prefix: 'wf-bg-subagent-narration-only-',
    summary: SUMMARY,
    transcript: [{ text: NARRATION, stopReason: 'tool_use' }],
  });
  check(exitCode === 0, 'case A: issue:review exits 0', output.slice(-600));
  check(
    agentLog.includes(`[claude-cli] Sub-agent report (${DESCRIPTION}):\n${SUMMARY}\n(transcript not yet flushed: ${outputFile})`),
    'case A: agent log holds the summary and the not-yet-flushed note',
    agentLog.slice(-800),
  );
  check(!agentLog.includes(NARRATION), 'case A: agent log does not contain the narration', agentLog.slice(-800));
};

const checkNarrationAfterAnswer = (): void => {
  const { exitCode, output, agentLog } = runBackgroundScenario({
    prefix: 'wf-bg-subagent-late-narration-',
    summary: SUMMARY,
    transcript: [
      { text: FINAL_ANSWER, stopReason: 'end_turn' },
      { text: NARRATION, stopReason: 'tool_use' },
    ],
  });
  const logsFinalAnswer = agentLog.includes(`[claude-cli] Sub-agent report (${DESCRIPTION}):\n${FINAL_ANSWER}`);
  check(exitCode === 0, 'case B: issue:review exits 0', output.slice(-600));
  check(
    logsFinalAnswer && !agentLog.includes(NARRATION),
    'case B: agent log report is the final answer, without the later narration',
    agentLog.slice(-800),
  );
};

const main = (): void => {
  console.log('\n Background sub-agent report fallback\n');
  checkNarrationOnly();
  checkNarrationAfterAnswer();
  summarise(counts);
};

main();
