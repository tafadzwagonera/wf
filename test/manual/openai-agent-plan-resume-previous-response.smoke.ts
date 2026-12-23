/**
 * Manual smoke test: `issue:plan --session-id <id>` on the OpenAI agent backend resumes from that response id
 *
 * Run (after `yarn build`): nr test:manual openai-agent-plan-resume-previous-response.smoke
 *
 * Scenario: `node dist/main.js issue:plan --action fix --custom-plan source.md --session-id resp_old` with the plan
 * stage on `provider: 'openai', backend: 'agent'` and OPENAI_BASE_URL pointed at a local stub of the OpenAI
 * Responses API that answers with one valid plan.
 *
 * Config under test:
 *   stages: { plan: { provider: 'openai', backend: 'agent' } }
 *   env: OPENAI_BASE_URL=http://127.0.0.1:<stub port>
 *
 * Verify:
 *   1. The first stub request carries `previous_response_id: "resp_old"`.
 *   2. The output contains `[openai-agent] Result extracted via final_output (pass 1)`.
 *   3. The output contains `[openai-agent] Provider session: resp_0` (the stub's first response id).
 *   4. The output has no `ignoring session` or `does not support session resumption` text.
 *   5. The command exits 0.
 *
 * Wire up: support/openai-responses-stub-harness.ts on top of support/plan-cli-harness.ts (repo, home and bin dirs).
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

const plan = {
  action: 'fix',
  summary: 'Smoke plan for OpenAI agent resume',
  steps: ['Edit repo/src/index.ts.'],
  estimatedComplexity: 'low',
  affectedFiles: [{ filePath: 'repo/src/index.ts', status: 'found' }],
  affectedRepositories: ['repo'],
  risks: [],
};

const script: ScriptedOutput[] = [{ kind: 'message', text: JSON.stringify(plan) }];

const verifyOutput = (run: { exitCode: number | null; output: string }, sentIds: Array<string | undefined>): void => {
  const { exitCode, output } = run;
  const tail = output.slice(-1500);
  assert('first stub request carries previous_response_id resp_old', sentIds[0] === 'resp_old', JSON.stringify(sentIds));
  assert('output logs the extraction source',
    output.includes('[openai-agent] Result extracted via final_output (pass 1)'), tail);
  assert('output logs the new response id as the provider session',
    output.includes('[openai-agent] Provider session: resp_0'), tail);
  assert('output has no resume-unsupported text',
    !output.includes('ignoring session') && !output.includes('does not support session resumption'), tail);
  assert('command exits 0', exitCode === 0, tail);
};

const verifyResume = async (): Promise<void> => {
  const harness = setupPlanHarness('wf-openai-plan-resume-', plan, { 'src/index.ts': 'export const x = 1;\n' });
  const stub = await startOpenAiResponsesStub(script);
  try {
    fs.writeFileSync(path.join(harness.repoDir, 'wf.config.js'), buildOpenAiAgentConfig('plan'), 'utf-8');
    const run = await runWfCliAgainstStub(harness, stub, [
      'issue:plan', '--action', 'fix', '--custom-plan', path.join(harness.repoDir, 'source.md'),
      '--session-id', 'resp_old',
    ]);
    verifyOutput(run, stub.requests().map(request => request.previousResponseId));
  } finally {
    await stopOpenAiResponsesStub(stub);
    cleanupPlanHarness(harness);
  }
};

const main = async (): Promise<void> => {
  console.log(colors.bold(colors.cyan('\n  OpenAI agent plan resume — smoke test\n')));
  if (!fs.existsSync(distMainPath)) {
    fail('dist/main.js must exist', 'Run `yarn build` first.');
    process.exit(1);
  }
  await verifyResume();
  summarise(counts);
};

main().catch(error => {
  console.error(error);
  process.exit(1);
});
