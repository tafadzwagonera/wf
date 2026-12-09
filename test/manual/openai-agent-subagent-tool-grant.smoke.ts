/**
 * Manual smoke test: on the OpenAI agent backend the review and plan stages offer a `Task`
 * investigator tool, and the investigator's own request is read-only and carries the
 * investigator instructions
 *
 * Run (after `yarn build`): nr test:manual openai-agent-subagent-tool-grant.smoke
 *
 * Scenario: `node dist/main.js issue:review --silent --skip-verification` (and, in a second
 * scenario, `issue:plan --action fix --custom-plan <source.md> --silent`) with the stage on
 * `provider: 'openai', backend: 'agent'` and OPENAI_BASE_URL pointed at a local stub of the
 * OpenAI Responses API. The stub scripts three responses: (1) a `Task` function call,
 * (2) the investigator's findings message, (3) the final stage JSON.
 *
 * Config under test:
 *   stages: { review: { provider: 'openai', backend: 'agent' } } then stages.plan likewise
 *   env: OPENAI_BASE_URL=http://127.0.0.1:<stub port>
 *
 * Verifies:
 *   1. The review command exits 0 and the stub received exactly 3 requests.
 *   2. Request 1 offers a `Task` function tool (required string `description` and `prompt`)
 *      alongside read_file, list_files, search_files and run_readonly_command.
 *   3. Request 2 (the investigator) offers only the four read-only tools and carries the
 *      investigator instructions.
 *   4. Request 2 input ends with a user message whose text is exactly the scripted brief.
 *   5. Request 3 input carries a function_call_output for the scripted call id holding the
 *      investigator's text.
 *   6. The plan scenario repeats checks 1-3.
 *
 * Wire up: support/openai-responses-stub-harness.ts, support/review-cli-harness.ts and
 * support/plan-cli-harness.ts; requires `yarn build`.
 * Teardown: the stub servers are closed and both harness temp roots are removed.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { colors } from './support/colors';
import { cleanupReviewHarness, distMainPath, setupReviewHarness } from './support/review-cli-harness';
import { cleanupPlanHarness, setupPlanHarness } from './support/plan-cli-harness';
import {
  buildOpenAiAgentConfig, findTool, readOnlyToolNames, runWfCliAgainstStub, startOpenAiResponsesStub,
  stopOpenAiResponsesStub, toolNames, type OpenAiResponsesStub, type RecordedRequest, type ScriptedOutput,
} from './support/openai-responses-stub-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const CALL_ID = 'call_trace_refund';
const BRIEF_DESCRIPTION = 'trace refund callers';
const BRIEF_PROMPT = 'Cite file:line with the exact quote for every greet() caller.\nUncited claims will be discarded.';
const INVESTIGATOR_REPORT = 'Findings: greeter.js:1 "exports.greet = () => \'hello there\';" greeting text changed.';

const review = {
  summary: 'Smoke review', issues: [], suggestions: [], approved: true, traceProvenance: 'unavailable',
};

const plan = {
  action: 'fix',
  summary: 'Smoke plan',
  steps: ['Add a note to repo/src/a.ts.'],
  estimatedComplexity: 'low',
  affectedFiles: [{ filePath: 'repo/src/a.ts', status: 'found' }],
  affectedRepositories: ['repo'],
  risks: [],
};

const buildScript = (finalJson: Record<string, unknown>): ScriptedOutput[] => [
  { kind: 'function_call', callId: CALL_ID, name: 'Task', args: { description: BRIEF_DESCRIPTION, prompt: BRIEF_PROMPT } },
  { kind: 'message', text: INVESTIGATOR_REPORT },
  { kind: 'message', text: JSON.stringify(finalJson) },
];

const readOnlyAndTask = [...readOnlyToolNames, 'Task'].sort((a, b) => a.localeCompare(b));

const requiredParameters = (request: RecordedRequest): string[] => {
  const required = findTool(request, 'Task')?.parameters?.['required'];
  return Array.isArray(required) ? required.map(String).sort((a, b) => a.localeCompare(b)) : [];
};

const verifyMainTurnOffersTask = (stage: string, request: RecordedRequest | undefined): void => {
  if (!request) return fail(`${stage}: main turn request was recorded`);
  assert(`${stage}: main turn offers Task beside the four read-only tools`,
    JSON.stringify(toolNames(request)) === JSON.stringify(readOnlyAndTask), toolNames(request).join(', '));
  assert(`${stage}: Task tool requires description and prompt`,
    JSON.stringify(requiredParameters(request)) === JSON.stringify(['description', 'prompt']),
    requiredParameters(request).join(', '));
};

const investigatorPhrases = [
  'read-only investigator sub-agent', 'exact quote', 'do not assign severity or risk', 'never recommend keeping, downgrading or discarding anything',
];

const verifyInvestigatorTurn = (stage: string, request: RecordedRequest | undefined): void => {
  if (!request) return fail(`${stage}: investigator request was recorded`);
  assert(`${stage}: investigator turn offers only the four read-only tools`,
    JSON.stringify(toolNames(request)) === JSON.stringify(readOnlyToolNames), toolNames(request).join(', '));
  const missing = investigatorPhrases.filter(phrase => !request.instructions.includes(phrase));
  assert(`${stage}: investigator instructions carry the investigator wording`, missing.length === 0,
    `missing: ${missing.join(' | ')}\n${request.instructions.slice(0, 400)}`);
};

const readMessageText = (item: unknown): string | undefined => {
  if (typeof item === 'string') return item;
  if (!item || typeof item !== 'object') return undefined;
  const record = item as Record<string, unknown>;
  if (record['role'] !== 'user') return undefined;
  if (typeof record['content'] === 'string') return record['content'];
  if (!Array.isArray(record['content'])) return undefined;
  return record['content']
    .map(part => (part && typeof part === 'object' ? (part as Record<string, unknown>)['text'] : undefined))
    .filter((text): text is string => typeof text === 'string')
    .join('');
};

const lastUserText = (input: unknown): string | undefined => {
  if (typeof input === 'string') return input;
  if (!Array.isArray(input)) return undefined;
  return input.map(readMessageText).filter((text): text is string => text !== undefined).at(-1);
};

const verifyBriefForwarded = (request: RecordedRequest | undefined): void => {
  if (!request) return fail('review: investigator request was recorded');
  const text = lastUserText(request.input);
  assert('review: investigator input ends with the scripted brief verbatim', text === BRIEF_PROMPT,
    JSON.stringify(text));
};

const findFunctionCallOutput = (input: unknown): Record<string, unknown> | undefined => {
  if (!Array.isArray(input)) return undefined;
  return input
    .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object')
    .find(item => item['type'] === 'function_call_output' && item['call_id'] === CALL_ID);
};

const verifyReportReturned = (request: RecordedRequest | undefined): void => {
  if (!request) return fail('review: final main-turn request was recorded');
  const output = findFunctionCallOutput(request.input);
  const text = typeof output?.['output'] === 'string' ? output['output'] : JSON.stringify(output?.['output']);
  assert('review: final main turn carries the investigator report as the Task output',
    output !== undefined && text.includes(INVESTIGATOR_REPORT), JSON.stringify(request.input).slice(0, 600));
};

const withStub = async (
  finalJson: Record<string, unknown>, run: (stub: OpenAiResponsesStub) => Promise<void>,
): Promise<RecordedRequest[]> => {
  const stub = await startOpenAiResponsesStub(buildScript(finalJson));
  try {
    await run(stub);
  } finally {
    await stopOpenAiResponsesStub(stub);
  }
  return stub.requests();
};

type StageScenario = { stage: 'review' | 'plan'; repoDir: string; homeDir: string; binDir: string; args: string[] };

const runStageAgainstStub = (scenario: StageScenario, finalJson: Record<string, unknown>): Promise<RecordedRequest[]> =>
  withStub(finalJson, async stub => {
    fs.writeFileSync(path.join(scenario.repoDir, 'wf.config.js'), buildOpenAiAgentConfig(scenario.stage), 'utf-8');
    const { exitCode, output } = await runWfCliAgainstStub(scenario, stub, scenario.args);
    assert(`${scenario.stage} command exits 0`, exitCode === 0, output.slice(-800));
  });

const verifyCommonTurns = (stage: string, requests: RecordedRequest[]): void => {
  assert(`${stage}: stub received exactly 3 requests`, requests.length === 3, `${requests.length} requests`);
  verifyMainTurnOffersTask(stage, requests[0]);
  verifyInvestigatorTurn(stage, requests[1]);
};

const verifyReviewScenario = async (): Promise<void> => {
  const harness = setupReviewHarness('wf-openai-subagent-tools-review-', review);
  try {
    const requests = await runStageAgainstStub(
      { ...harness, stage: 'review', args: ['issue:review', '--silent', '--skip-verification'] }, review,
    );
    verifyCommonTurns('review', requests);
    verifyBriefForwarded(requests[1]);
    verifyReportReturned(requests[2]);
  } finally {
    cleanupReviewHarness(harness);
  }
};

const verifyPlanScenario = async (): Promise<void> => {
  const harness = setupPlanHarness('wf-openai-subagent-tools-plan-', plan, { 'src/a.ts': 'export {};\n' });
  const sourcePath = path.join(harness.repoDir, 'source.md');
  try {
    const requests = await runStageAgainstStub(
      { ...harness, stage: 'plan', args: ['issue:plan', '--action', 'fix', '--custom-plan', sourcePath, '--silent'] },
      plan,
    );
    verifyCommonTurns('plan', requests);
  } finally {
    cleanupPlanHarness(harness);
  }
};

const failMissingDist = (): never => {
  fail('dist/main.js must exist', 'Run `yarn build` first.');
  return process.exit(1);
};

const main = async (): Promise<void> => {
  console.log(colors.bold(colors.cyan('\n  OpenAI agent sub-agent tool grant — smoke test\n')));
  if (!fs.existsSync(distMainPath)) failMissingDist();
  await verifyReviewScenario();
  await verifyPlanScenario();
  summarise(counts);
};

main().catch(error => {
  console.error(error);
  process.exit(1);
});
