/**
 * Manual smoke test: the OpenAI agent backend logs sub-agent briefs and reports to the
 * agent log like the Claude CLI does, and summarises tool calls by their preferred argument
 *
 * Run (after `yarn build`): nr test:manual openai-agent-subagent-narration.smoke
 *
 * Scenario: `node dist/main.js issue:review --skip-verification` with the review stage on
 * `provider: 'openai', backend: 'agent'` and OPENAI_BASE_URL pointed at a local stub of the
 * OpenAI Responses API. The stub scripts: (1) main agent → `read_file` call with
 * `{"path":"greeter.js"}`, (2) main agent → `Task` call with a description and a multi-line
 * brief, (3) investigator → "Findings: …" message, (4) main agent → the final review JSON.
 * The investigator sub-run is not streamed, so only the main agent's tool calls narrate.
 *
 * Config under test:
 *   stages: { review: { provider: 'openai', backend: 'agent' } }
 *   env: OPENAI_BASE_URL=http://127.0.0.1:<stub port>
 *
 * Verifies:
 *   1. The command exits 0.
 *   2. stdout contains `[openai-agent] Running: read_file(greeter.js)` — the `path` argument is
 *      preferred over the raw JSON.
 *   3. stdout contains `[openai-agent] Running: Task(trace refund callers)` — the `description`
 *      argument is preferred.
 *   4. The agent log contains `[openai-agent] Sub-agent brief (trace refund callers):` followed by the
 *      scripted brief verbatim.
 *   5. stdout contains `Tool completed: read_file` and `Tool completed: Task`.
 *   6. The agent log contains `[openai-agent] Sub-agent report (trace refund callers):` followed by the
 *      investigator's text.
 *   7. The brief appears before the report, stdout carries no `Sub-agent` line, and no narration
 *      line carries a `[claude-cli]` or `[claude-agent-sdk]` label.
 *
 * Wire up: support/openai-responses-stub-harness.ts and support/review-cli-harness.ts (the
 * harness writes greeter.js, which read_file reads for real); requires `yarn build`.
 * Teardown: the stub server is closed and the harness temp root is removed.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { colors } from './support/colors';
import { cleanupReviewHarness, distMainPath, setupReviewHarness } from './support/review-cli-harness';
import {
  buildOpenAiAgentConfig, runWfCliAgainstStub, startOpenAiResponsesStub, stopOpenAiResponsesStub,
  type ScriptedOutput,
} from './support/openai-responses-stub-harness';
import { createReporter, summarise } from './support/reporter';
import { readAgentLogs } from './support/subagent-narration';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const BRIEF_DESCRIPTION = 'trace refund callers';
const BRIEF_PROMPT = 'Cite file:line with the exact quote for every greet() caller.\nUncited claims will be discarded.';
const INVESTIGATOR_REPORT = 'Findings: greeter.js:1 "exports.greet = () => \'hello there\';" greeting text changed.';
const LABEL = '[openai-agent]';

const review = {
  summary: 'Smoke review', issues: [], suggestions: [], approved: true, traceProvenance: 'unavailable',
};

const script: ScriptedOutput[] = [
  { kind: 'function_call', callId: 'call_read', name: 'read_file', args: { path: 'greeter.js' } },
  { kind: 'function_call', callId: 'call_task', name: 'Task', args: { description: BRIEF_DESCRIPTION, prompt: BRIEF_PROMPT } },
  { kind: 'message', text: INVESTIGATOR_REPORT },
  { kind: 'message', text: JSON.stringify(review) },
];

const foreignLabels = ['[claude-cli]', '[claude-agent-sdk]'];

const BRIEF_HEADER = `${LABEL} Sub-agent brief (${BRIEF_DESCRIPTION}):\n${BRIEF_PROMPT}`;
const REPORT_HEADER = `${LABEL} Sub-agent report (${BRIEF_DESCRIPTION}):\n${INVESTIGATOR_REPORT}`;

const expectedLines: Array<[string, string]> = [
  ['read_file call is summarised by its path argument', `${LABEL} Running: read_file(greeter.js)`],
  ['Task call is summarised by its description argument', `${LABEL} Running: Task(${BRIEF_DESCRIPTION})`],
  ['read_file completion is narrated', `${LABEL} Tool completed: read_file`],
  ['Task completion is narrated', `${LABEL} Tool completed: Task`],
];

const verifyNarration = (output: string, agentLog: string): void => {
  const tail = output.slice(-1500);
  for (const [label, expected] of expectedLines) assert(label, output.includes(expected), tail);
  assert('sub-agent brief is logged with the scripted prompt verbatim', agentLog.includes(BRIEF_HEADER), agentLog.slice(-1500));
  assert('sub-agent report is logged with the investigator text', agentLog.includes(REPORT_HEADER), agentLog.slice(-1500));
  assert('brief precedes report in the agent log', agentLog.indexOf(BRIEF_HEADER) < agentLog.indexOf(REPORT_HEADER),
    `brief=${agentLog.indexOf(BRIEF_HEADER)} report=${agentLog.indexOf(REPORT_HEADER)}`);
  assert('stdout carries no sub-agent brief or report', !output.includes('Sub-agent brief') && !output.includes('Sub-agent report'), tail);
  const foreign = output.split('\n').filter(line => foreignLabels.some(label => line.includes(label)));
  assert('no narration line carries a Claude label', foreign.length === 0, foreign.join('\n'));
};

const verifyReviewNarration = async (): Promise<void> => {
  const harness = setupReviewHarness('wf-openai-subagent-narration-', review);
  const stub = await startOpenAiResponsesStub(script);
  try {
    fs.writeFileSync(path.join(harness.repoDir, 'wf.config.js'), buildOpenAiAgentConfig('review'), 'utf-8');
    const { exitCode, output } = await runWfCliAgainstStub(harness, stub, ['issue:review', '--skip-verification']);
    assert('review command exits 0', exitCode === 0, output.slice(-800));
    assert('stub served all four scripted responses', stub.requests().length === 4, `${stub.requests().length} requests`);
    verifyNarration(output, readAgentLogs(harness.homeDir));
  } finally {
    await stopOpenAiResponsesStub(stub);
    cleanupReviewHarness(harness);
  }
};

const failMissingDist = (): never => {
  fail('dist/main.js must exist', 'Run `yarn build` first.');
  return process.exit(1);
};

const main = async (): Promise<void> => {
  console.log(colors.bold(colors.cyan('\n  OpenAI agent sub-agent narration — smoke test\n')));
  if (!fs.existsSync(distMainPath)) failMissingDist();
  await verifyReviewNarration();
  summarise(counts);
};

main().catch(error => {
  console.error(error);
  process.exit(1);
});
