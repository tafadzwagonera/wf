/**
 * Manual smoke test: an OpenAI Agents SDK stage run is no longer cut off after 16 tool turns
 *
 * Run (after `yarn build`): nr test:manual agent-sdk-stage-no-turn-cap.smoke
 *
 * Scenario: the implement stage (`provider: 'openai', backend: 'agent'`) runs against a local OpenAI Responses stub
 * that answers 20 consecutive `read_file` tool calls before returning its final message. The old 16-turn cap would
 * have ended this run with a max-turns error.
 *
 * Config under test:
 *   stages: { implement: { provider: 'openai', backend: 'agent', wallClockMs: 60000, inactivityMs: 30000 } }
 *
 * Verify:
 *   1. The stub receives more than 16 requests.
 *   2. The output contains no max-turns error.
 *
 * Wire up: support/agent-stage-limits-harness.ts on top of support/openai-responses-stub-harness.ts.
 * Teardown: the stub is closed and the harness temp root is removed.
 */
import * as fs from 'node:fs';
import { colors } from './support/colors';
import { runImplementAgainstStub, withImplementHarness } from './support/agent-stage-limits-harness';
import { distMainPath } from './support/implement-cli-harness';
import type { ScriptedOutput } from './support/openai-responses-stub-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const toolTurns = 20;

const script: ScriptedOutput[] = [
  ...Array.from({ length: toolTurns }, (_, turn): ScriptedOutput => (
    { kind: 'function_call', callId: `call_${turn}`, name: 'read_file', args: { path: 'src/a.ts' } }
  )),
  { kind: 'message', text: 'done' },
];

const main = async (): Promise<void> => {
  console.log(colors.bold(colors.cyan('\n  Agent SDK stage turn cap removed — smoke test\n')));
  if (!fs.existsSync(distMainPath)) {
    fail('dist/main.js must exist', 'Run `yarn build` first.');
    process.exit(1);
  }
  await withImplementHarness('wf-agent-no-turn-cap-', async harness => {
    const run = await runImplementAgainstStub(harness, script, { wallClockMs: 60_000, inactivityMs: 30_000 }, 90_000);
    assert('stub received more than 16 requests', run.requestCount > 16, `${run.requestCount} requests`);
    assert('output has no max-turns error', !/max turns/i.test(run.output), run.output.slice(-800));
  });
  summarise(counts);
};

main().catch(error => {
  console.error(error);
  process.exit(1);
});
