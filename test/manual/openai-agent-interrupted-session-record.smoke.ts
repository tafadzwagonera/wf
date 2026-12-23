/**
 * Manual smoke test: an interrupted OpenAI agent implement run keeps the latest response id in the session file
 *
 * Run (after `yarn build`): nr test:manual openai-agent-interrupted-session-record.smoke
 *
 * Scenario: `node dist/main.js issue <plan.json> --from implement --to implement --silent --no-branch --skip-install`
 * with the implement stage on `provider: 'openai', backend: 'agent'` and OPENAI_BASE_URL pointed at a local stub of
 * the OpenAI Responses API. The stub answers two requests with tool calls (`resp_0`, `resp_1`) and then drops every
 * connection, so the run fails mid-stage. A second stub then serves `issue:implement <plan.json> --session-id <id>`
 * with the id read back from the saved session.
 *
 * Config under test:
 *   stages: { implement: { provider: 'openai', backend: 'agent' } }
 *   env: OPENAI_BASE_URL=http://127.0.0.1:<stub port>
 *
 * Verify:
 *   1. The first run exits non-zero.
 *   2. The saved session has `stages.implement.providerSessionId === "resp_1"` (the latest response, not the first).
 *   3. `stages.implement.completedAt` is null.
 *   4. The second stub's first request carries `previous_response_id: "resp_1"`.
 *   5. The second run's output has no `ignoring session` text.
 *
 * Wire up: support/openai-responses-stub-harness.ts (scripted responses, dropped connections) on top of
 * support/implement-cli-harness.ts (repo, plan artifact, home) and support/session-early-record-harness.ts
 * (session reader).
 * Teardown: both stub servers are closed and the harness temp root is removed.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { colors } from './support/colors';
import { cleanupHarness, distMainPath, setupImplementHarness } from './support/implement-cli-harness';
import {
  runWfCliAgainstStub, startOpenAiResponsesStub, stopOpenAiResponsesStub, type ScriptedOutput,
} from './support/openai-responses-stub-harness';
import { readSavedSession } from './support/session-early-record-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const openAiImplementConfig = [
  'module.exports = {',
  "  ai: [{ provider: 'openai', model: 'gpt-5.6-luna', default: true, apiKey: 'test-key' }],",
  "  stages: { implement: { provider: 'openai', backend: 'agent', model: 'gpt-5.6-luna' } },",
  '};',
  '',
].join('\n');

const readTool = (callId: string): ScriptedOutput =>
  ({ kind: 'function_call', callId, name: 'read_file', args: { path: 'src/a.ts' } });

const interruptedScript: ScriptedOutput[] = [
  readTool('call_0'), readTool('call_1'), ...Array.from({ length: 6 }, (): ScriptedOutput => ({ kind: 'drop' })),
];

const stageFlags = ['--silent', '--no-branch', '--skip-install'];

type Harness = ReturnType<typeof setupImplementHarness>;

const verifyInterruptedStage = (harness: Harness, run: { exitCode: number | null; output: string }): void => {
  const stage = readSavedSession(harness.homeDir)?.stages['implement'];
  assert('first run exits non-zero', run.exitCode !== 0, run.output.slice(-800));
  assert('implement stage kept the latest response id', stage?.providerSessionId === 'resp_1', JSON.stringify(stage));
  assert('implement stage is still marked interrupted', stage?.completedAt === null, JSON.stringify(stage));
};

const runInterruptedImplement = async (harness: Harness): Promise<void> => {
  const stub = await startOpenAiResponsesStub(interruptedScript);
  try {
    const args = ['issue', harness.planPath, '--from', 'implement', '--to', 'implement', ...stageFlags];
    verifyInterruptedStage(harness, await runWfCliAgainstStub(harness, stub, args));
  } finally {
    await stopOpenAiResponsesStub(stub);
  }
};

const resumeSavedSession = async (harness: Harness, savedId: string): Promise<void> => {
  const stub = await startOpenAiResponsesStub([{ kind: 'message', text: 'done' }]);
  try {
    const { output } = await runWfCliAgainstStub(
      harness, stub, ['issue:implement', harness.planPath, '--session-id', savedId, ...stageFlags],
    );
    const sentIds = stub.requests().map(request => request.previousResponseId);
    assert('second run resumes from the saved response id', sentIds[0] === savedId, JSON.stringify(sentIds));
    assert('second run does not ignore the session', !output.includes('ignoring session'), output.slice(-800));
  } finally {
    await stopOpenAiResponsesStub(stub);
  }
};

const runResumedImplement = async (harness: Harness): Promise<void> => {
  const savedId = readSavedSession(harness.homeDir)?.stages['implement']?.providerSessionId;
  if (savedId) await resumeSavedSession(harness, savedId);
  else fail('second run needs a saved response id', 'the first run recorded none');
};

const runScenario = async (): Promise<void> => {
  const harness = setupImplementHarness('wf-openai-impl-interrupted-', 'noop', ['src/a.ts']);
  try {
    fs.writeFileSync(path.join(harness.repoDir, 'wf.config.js'), openAiImplementConfig, 'utf-8');
    await runInterruptedImplement(harness);
    await runResumedImplement(harness);
  } finally {
    cleanupHarness(harness);
  }
};

const main = async (): Promise<void> => {
  console.log(colors.bold(colors.cyan('\n  OpenAI agent interrupted session record — smoke test\n')));
  if (!fs.existsSync(distMainPath)) {
    fail('dist/main.js must exist', 'Run `yarn build` first.');
    process.exit(1);
  }
  await runScenario();
  summarise(counts);
};

main().catch(error => {
  console.error(error);
  process.exit(1);
});
