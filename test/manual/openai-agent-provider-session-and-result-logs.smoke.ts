/**
 * Manual smoke test: an OpenAI Agents SDK stage run logs its result source and provider session
 *
 * Run (after `yarn build`): nr test:manual openai-agent-provider-session-and-result-logs.smoke
 *
 * Scenario: `node dist/main.js issue:plan --action fix --custom-plan source.md` with the plan stage on
 * `provider: 'openai', backend: 'agent'` and OPENAI_BASE_URL pointed at a local stub of the OpenAI Responses API
 * that answers with one valid plan. No `--session-id` is passed, so this is a fresh run.
 *
 * Config under test:
 *   stages: { plan: { provider: 'openai', backend: 'agent' } }
 *   env: OPENAI_BASE_URL=http://127.0.0.1:<stub port>
 *
 * Verify:
 *   1. The output contains `[openai-agent] Result extracted via final_output (pass 1)` exactly once.
 *   2. The output contains `[openai-agent] Provider session: resp_0` exactly once (the stub's first response id).
 *   3. The result line appears before the provider session line.
 *   4. The first stub request carries no `previous_response_id`.
 *   5. The command exits 0.
 *
 * Wire up: support/openai-responses-stub-harness.ts on top of support/plan-cli-harness.ts.
 * Teardown: the stub server is closed and the harness temp root is removed.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { colors } from './support/colors';
import { cleanupPlanHarness, distMainPath, setupPlanHarness } from './support/plan-cli-harness';
import {
  buildOpenAiAgentConfig, runWfCliAgainstStub, startOpenAiResponsesStub, stopOpenAiResponsesStub,
  type ScriptedOutput,
} from './support/openai-responses-stub-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const resultLine = '[openai-agent] Result extracted via final_output (pass 1)';
const sessionLine = '[openai-agent] Provider session: resp_0';

const plan = {
  action: 'fix',
  summary: 'Smoke plan for OpenAI agent logs',
  steps: ['Edit repo/src/index.ts.'],
  estimatedComplexity: 'low',
  affectedFiles: [{ filePath: 'repo/src/index.ts', status: 'found' }],
  affectedRepositories: ['repo'],
  risks: [],
};

const script: ScriptedOutput[] = [{ kind: 'message', text: JSON.stringify(plan) }];

const occurrences = (text: string, needle: string): number => text.split(needle).length - 1;

const verifyOutput = (run: { exitCode: number | null; output: string }, sentIds: Array<string | undefined>): void => {
  const { exitCode, output } = run;
  const tail = output.slice(-1500);
  assert('result source is logged once', occurrences(output, resultLine) === 1, tail);
  assert('provider session is logged once', occurrences(output, sessionLine) === 1, tail);
  assert('result line precedes the provider session line', output.indexOf(resultLine) < output.indexOf(sessionLine), tail);
  assert('first stub request carries no previous_response_id', sentIds[0] === undefined, JSON.stringify(sentIds));
  assert('command exits 0', exitCode === 0, tail);
};

const verifyFreshRun = async (): Promise<void> => {
  const harness = setupPlanHarness('wf-openai-plan-logs-', plan, { 'src/index.ts': 'export const x = 1;\n' });
  const stub = await startOpenAiResponsesStub(script);
  try {
    fs.writeFileSync(path.join(harness.repoDir, 'wf.config.js'), buildOpenAiAgentConfig('plan'), 'utf-8');
    const run = await runWfCliAgainstStub(harness, stub, [
      'issue:plan', '--action', 'fix', '--custom-plan', path.join(harness.repoDir, 'source.md'),
    ]);
    verifyOutput(run, stub.requests().map(request => request.previousResponseId));
  } finally {
    await stopOpenAiResponsesStub(stub);
    cleanupPlanHarness(harness);
  }
};

const main = async (): Promise<void> => {
  console.log(colors.bold(colors.cyan('\n  OpenAI agent provider session and result logs — smoke test\n')));
  if (!fs.existsSync(distMainPath)) {
    fail('dist/main.js must exist', 'Run `yarn build` first.');
    process.exit(1);
  }
  await verifyFreshRun();
  summarise(counts);
};

main().catch(error => {
  console.error(error);
  process.exit(1);
});
