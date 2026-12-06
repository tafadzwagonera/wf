/**
 * Manual Test: Claude CLI sub-agent briefs and reports go to the agent log, not the terminal
 *
 * Run (after `yarn build`): nr test:manual claude-cli-subagent-log-only.smoke
 *
 * Scenario: `node dist/main.js issue:review --skip-verification` with the review stage on the Claude CLI
 * backend. A stub `claude` on PATH streams a `Task` tool_use with a description and a multi-line brief, the
 * matching tool_result report, and the final review JSON.
 *
 * Verifies:
 *   1. issue:review exits 0.
 *   2. stdout contains `[claude-cli] Running: Task(trace refund callers)`.
 *   3. stdout contains neither `Sub-agent brief` nor `Sub-agent report`.
 *   4. The agent log contains `[claude-cli] Sub-agent brief (trace refund callers):` followed by the brief.
 *   5. The agent log contains `[claude-cli] Sub-agent report (trace refund callers):` followed by the report.
 *   6. The brief appears before the report in the agent log.
 *
 * Wire up: support/review-cli-harness.ts supplies the repo, home and config; the stub `claude` replaces the
 * harness one. Requires `yarn build`.
 * Teardown: the harness temp root is removed.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { cleanupReviewHarness, runReviewCli, setupReviewHarness, type ReviewHarness } from './support/review-cli-harness';
import { createReporter, summarise } from './support/reporter';
import { readAgentLogs } from './support/subagent-narration';

const { counts, pass, fail } = createReporter();

const DESCRIPTION = 'trace refund callers';
const BRIEF_BODY = 'Find every caller of refundOrder.\nList each with file:line evidence.';
const REPORT_BODY = 'Findings: refundOrder is called from checkout.ts:42 and admin.ts:17.';
const BRIEF_HEADER = `[claude-cli] Sub-agent brief (${DESCRIPTION}):\n${BRIEF_BODY}`;
const REPORT_HEADER = `[claude-cli] Sub-agent report (${DESCRIPTION}):\n${REPORT_BODY}`;

const review = { summary: 'Smoke review', issues: [], suggestions: [], approved: true };

const streamingClaudeSource = `#!/usr/bin/env node
if (process.argv[2] === '--version') {
  console.log('2.1.316 (Claude Code)');
  process.exit(0);
}
const review = ${JSON.stringify({ traceProvenance: 'unavailable', ...review })};
const emit = message => console.log(JSON.stringify({ session_id: 'sess-1', ...message }));
process.stdin.on('data', () => {});
process.stdin.on('end', () => {
  emit({ type: 'assistant', message: { content: [
    { type: 'tool_use', id: 'task-1', name: 'Task', input: {
      description: ${JSON.stringify(DESCRIPTION)}, prompt: ${JSON.stringify(BRIEF_BODY)} } },
  ] } });
  emit({ type: 'user', message: { content: [
    { type: 'tool_result', tool_use_id: 'task-1', content: ${JSON.stringify(REPORT_BODY)} },
  ] } });
  emit({ type: 'result', subtype: 'success', is_error: false, result: JSON.stringify(review), num_turns: 1 });
});
`;

const check = (condition: boolean, message: string, detail?: string): void => {
  if (condition) pass(message);
  else fail(message, detail);
};

const runChecks = (harness: ReviewHarness): void => {
  const { exitCode, output: rawOutput } = runReviewCli(harness, ['--skip-verification']);
  const output = stripVTControlCharacters(rawOutput);
  const agentLog = readAgentLogs(harness.homeDir);
  check(exitCode === 0, 'issue:review exits 0', output.slice(-600));
  check(output.includes(`[claude-cli] Running: Task(${DESCRIPTION})`), 'stdout shows the Running: Task line',
    output.slice(-600));
  check(!output.includes('Sub-agent brief') && !output.includes('Sub-agent report'),
    'stdout carries no sub-agent brief or report', output.slice(-600));
  check(agentLog.includes(BRIEF_HEADER), 'agent log holds the brief with the scripted prompt', agentLog.slice(-800));
  check(agentLog.includes(REPORT_HEADER), 'agent log holds the report with the scripted text', agentLog.slice(-800));
  check(agentLog.indexOf(BRIEF_HEADER) < agentLog.indexOf(REPORT_HEADER), 'brief precedes report in the agent log');
};

const main = (): void => {
  console.log('\n Claude CLI sub-agent activity goes to the agent log\n');
  const harness = setupReviewHarness('wf-claude-subagent-log-', review);
  try {
    fs.writeFileSync(path.join(harness.binDir, 'claude'), streamingClaudeSource, { mode: 0o755 });
    runChecks(harness);
  } finally {
    cleanupReviewHarness(harness);
  }
  summarise(counts);
};

main();
