/**
 * Manual smoke test: an OpenAI Agents SDK stage stops after stages.<stage>.inactivityMs of silence, and events reset it
 *
 * Run (after `yarn build`): nr test:manual agent-sdk-stage-inactivity-timeout.smoke
 *
 * Scenario: the implement stage (`provider: 'openai', backend: 'agent'`) runs with `inactivityMs: 1500` and
 * `wallClockMs: 0` against a local OpenAI Responses stub. Case A: the stub goes silent after accepting the request.
 * Case B: the stub emits an event every 600ms for about 4 seconds and then completes.
 *
 * Config under test:
 *   stages: { implement: { provider: 'openai', backend: 'agent', wallClockMs: 0, inactivityMs: 1500 } }
 *
 * Verify:
 *   1. Case A exits non-zero and its output contains "of inactivity".
 *   2. Case A finishes in under 10 seconds.
 *   3. Case B does not time out.
 *   4. Case B runs longer than 1500ms, so the timer was reset rather than never armed.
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

const limits = { wallClockMs: 0, inactivityMs: 1500 };

const verifySilentRun = (): Promise<void> => withImplementHarness('wf-agent-inactivity-silent-', async harness => {
  const run = await runImplementAgainstStub(harness, [{ kind: 'hang' }], limits, 30_000);
  assert('silent run exits non-zero', run.exitCode !== 0, run.output.slice(-800));
  assert('silent run output names the inactivity timeout', run.output.includes('of inactivity'), run.output.slice(-800));
  assert('silent run ends within 10 seconds', run.elapsedInMs < 10_000, `${run.elapsedInMs}ms`);
});

const pacedScript: ScriptedOutput[] = [{ kind: 'paced', ticks: 7, intervalInMs: 600, text: 'done' }];

const verifyPacedRun = (): Promise<void> => withImplementHarness('wf-agent-inactivity-paced-', async harness => {
  const run = await runImplementAgainstStub(harness, pacedScript, limits, 60_000);
  assert('paced run does not time out', !run.output.includes('timed out'), run.output.slice(-800));
  assert('paced run outlives one inactivity window', run.elapsedInMs > 1500, `${run.elapsedInMs}ms`);
});

const main = async (): Promise<void> => {
  console.log(colors.bold(colors.cyan('\n  Agent SDK stage inactivity timeout — smoke test\n')));
  if (!fs.existsSync(distMainPath)) {
    fail('dist/main.js must exist', 'Run `yarn build` first.');
    process.exit(1);
  }
  await verifySilentRun();
  await verifyPacedRun();
  summarise(counts);
};

main().catch(error => {
  console.error(error);
  process.exit(1);
});
