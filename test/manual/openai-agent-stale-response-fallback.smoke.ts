/**
 * Manual smoke test: a stale OpenAI response id is dropped and the plan run restarts fresh
 *
 * Run (after `yarn build`): nr test:manual openai-agent-stale-response-fallback.smoke
 *
 * Scenario: `node dist/main.js issue:plan --action fix --custom-plan source.md --session-id resp_gone` with the plan
 * stage on `provider: 'openai', backend: 'agent'`. The local Responses API stub answers the first request with
 * HTTP 404 "Previous response with id 'resp_gone' not found." and the second with a valid plan. A second scenario
 * answers the first request with an unrelated HTTP 400 and must not retry.
 *
 * Config under test:
 *   stages: { plan: { provider: 'openai', backend: 'agent' } }
 *   env: OPENAI_BASE_URL=http://127.0.0.1:<stub port>
 *
 * Verify:
 *   1. The stub receives exactly two requests in the stale scenario.
 *   2. Request 1 carries `previous_response_id: "resp_gone"`; request 2 carries none.
 *   3. The output contains `issue.session.resume-fallback` and `dropped-session=resp_gone`.
 *   4. The stale scenario exits 0 and logs `[openai-agent] Provider session: resp_1`.
 *   5. The unrelated-400 scenario sends exactly one request and exits non-zero.
 *
 * Wire up: support/openai-responses-stub-harness.ts (scripted HTTP errors) on top of support/plan-cli-harness.ts.
 * Teardown: the stub server is closed and the harness temp roots are removed.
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
  summary: 'Smoke plan for stale OpenAI response fallback',
  steps: ['Edit repo/src/index.ts.'],
  estimatedComplexity: 'low',
  affectedFiles: [{ filePath: 'repo/src/index.ts', status: 'found' }],
  affectedRepositories: ['repo'],
  risks: [],
};

const runScenario = async (script: ScriptedOutput[]) => {
  const harness = setupPlanHarness('wf-openai-stale-response-', plan, { 'src/index.ts': 'export const x = 1;\n' });
  const stub = await startOpenAiResponsesStub(script);
  try {
    fs.writeFileSync(path.join(harness.repoDir, 'wf.config.js'), buildOpenAiAgentConfig('plan'), 'utf-8');
    const run = await runWfCliAgainstStub(harness, stub, [
      'issue:plan', '--action', 'fix', '--custom-plan', path.join(harness.repoDir, 'source.md'),
      '--session-id', 'resp_gone',
    ]);
    return { ...run, requests: stub.requests() };
  } finally {
    await stopOpenAiResponsesStub(stub);
    cleanupPlanHarness(harness);
  }
};

const verifyStaleFallback = async (): Promise<void> => {
  const { exitCode, output, requests } = await runScenario([
    { kind: 'error', status: 404, message: "Previous response with id 'resp_gone' not found." },
    { kind: 'message', text: JSON.stringify(plan) },
  ]);
  const tail = output.slice(-1500);
  assert('stale scenario sends exactly two requests', requests.length === 2, `${requests.length} requests`);
  assert('request 1 resumes from resp_gone', requests[0]?.previousResponseId === 'resp_gone');
  assert('request 2 starts fresh', requests[1]?.previousResponseId === undefined, String(requests[1]?.previousResponseId));
  assert('output names the dropped session',
    output.includes('issue.session.resume-fallback') && output.includes('dropped-session=resp_gone'), tail);
  assert('stale scenario exits 0', exitCode === 0, tail);
  assert('fresh run logs its own response id', output.includes('[openai-agent] Provider session: resp_1'), tail);
};

const verifyUnrelatedErrorDoesNotRetry = async (): Promise<void> => {
  const { exitCode, output, requests } = await runScenario([
    { kind: 'error', status: 400, message: 'Unsupported parameter: smoke_unrelated_failure.' },
    { kind: 'message', text: JSON.stringify(plan) },
  ]);
  assert('unrelated 400 sends exactly one request', requests.length === 1, `${requests.length} requests`);
  assert('unrelated 400 exits non-zero', exitCode !== 0, output.slice(-800));
  assert('unrelated 400 logs no resume fallback', !output.includes('issue.session.resume-fallback'), output.slice(-800));
};

const main = async (): Promise<void> => {
  console.log(colors.bold(colors.cyan('\n  OpenAI agent stale response fallback — smoke test\n')));
  if (!fs.existsSync(distMainPath)) {
    fail('dist/main.js must exist', 'Run `yarn build` first.');
    process.exit(1);
  }
  await verifyStaleFallback();
  await verifyUnrelatedErrorDoesNotRetry();
  summarise(counts);
};

main().catch(error => {
  console.error(error);
  process.exit(1);
});
