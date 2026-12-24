/**
 * Manual smoke test: a stage on the OpenAI Agents SDK backend stops at stages.<stage>.wallClockMs
 *
 * Run (after `yarn build`): nr test:manual agent-sdk-stage-wall-clock-timeout.smoke
 *
 * Scenario: `node dist/main.js issue <plan.json> --from implement --to implement --silent --no-branch --skip-install`
 * with the implement stage on `provider: 'openai', backend: 'agent'`, `wallClockMs: 2000`, `inactivityMs: 0`, and
 * OPENAI_BASE_URL pointed at a local stub that accepts the request and then never sends another event.
 *
 * Config under test:
 *   stages: { implement: { provider: 'openai', backend: 'agent', wallClockMs: 2000, inactivityMs: 0 } }
 *
 * Verify:
 *   1. The hung run exits non-zero within 15 seconds.
 *   2. Its output contains "timed out after 2s".
 *   3. The stub received exactly one request.
 *   4. A control run with `wallClockMs: 0` against a stub that answers normally does not time out.
 *
 * Wire up: support/agent-stage-limits-harness.ts on top of support/openai-responses-stub-harness.ts.
 * Teardown: the stub is closed and the harness temp root is removed.
 */
import * as fs from 'node:fs';
import { colors } from './support/colors';
import { runImplementAgainstStub, withImplementHarness } from './support/agent-stage-limits-harness';
import { distMainPath } from './support/implement-cli-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const verifyHungRun = (): Promise<void> => withImplementHarness('wf-agent-wallclock-hung-', async harness => {
  const run = await runImplementAgainstStub(
    harness, [{ kind: 'hang' }], { wallClockMs: 2000, inactivityMs: 0 }, 30_000,
  );
  assert('hung run exits non-zero', run.exitCode !== 0, run.output.slice(-800));
  assert('hung run ends within 15 seconds', run.elapsedInMs < 15_000, `${run.elapsedInMs}ms`);
  assert('output names the 2s wall-clock timeout', run.output.includes('timed out after 2s'), run.output.slice(-800));
  assert('stub saw exactly one request', run.requestCount === 1, `${run.requestCount} requests`);
});

const verifyControlRun = (): Promise<void> => withImplementHarness('wf-agent-wallclock-control-', async harness => {
  const run = await runImplementAgainstStub(
    harness, [{ kind: 'message', text: 'done' }], { wallClockMs: 0, inactivityMs: 0 }, 60_000,
  );
  assert('control run with wallClockMs 0 does not time out', !run.output.includes('timed out'), run.output.slice(-800));
  assert('control run reached the stub', run.requestCount >= 1, `${run.requestCount} requests`);
});

const main = async (): Promise<void> => {
  console.log(colors.bold(colors.cyan('\n  Agent SDK stage wall-clock timeout — smoke test\n')));
  if (!fs.existsSync(distMainPath)) {
    fail('dist/main.js must exist', 'Run `yarn build` first.');
    process.exit(1);
  }
  await verifyHungRun();
  await verifyControlRun();
  summarise(counts);
};

main().catch(error => {
  console.error(error);
  process.exit(1);
});
