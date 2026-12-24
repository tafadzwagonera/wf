/**
 * Manual smoke test: an Anthropic Agent SDK stage run logs its result source and provider session
 *
 * Run (after `yarn build`): nr test:manual anthropic-agent-sdk-provider-session-and-result-logs-live.smoke
 *
 * Calls the real Anthropic API; requires ANTHROPIC_API_KEY. Skips with exit 0 when it is absent.
 *
 * Scenario: `node dist/main.js issue:plan --action fix --custom-plan source.md` with the plan stage on
 * `provider: 'anthropic', backend: 'agent'`.
 *
 * Config under test:
 *   stages: { plan: { provider: 'anthropic', backend: 'agent', model: 'claude-sonnet-4-6' } }
 *
 * Verify:
 *   1. The output contains `[claude-agent-sdk] Result extracted via <source> (pass 1)` exactly once.
 *   2. The output contains `[claude-agent-sdk] Provider session: <id>` exactly once, with a non-empty id.
 *   3. The result line appears before the provider session line.
 *   4. Neither line uses the `[claude-cli]` label.
 *   5. The command exits 0.
 *
 * Wire up: support/plan-cli-harness.ts (repo, home and bin dirs).
 * Teardown: the harness temp root is removed.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { colors } from './support/colors';
import {
  cleanupPlanHarness, runPlanCli, setupPlanHarness, type PlanHarness, type PlanRunResult,
} from './support/plan-cli-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const WALL_CLOCK_TIMEOUT_IN_MS = 300_000;

const resultPattern = /\[claude-agent-sdk\] Result extracted via \S+ \(pass 1\)/g;
const sessionPattern = /\[claude-agent-sdk\] Provider session: \S+/g;

const sourceText = [
  '# Smoke source',
  '',
  'Plan a trivial fix to `src/index.ts`. Do not read any other file.',
  '',
].join('\n');

const buildAgentConfig = (apiKey: string): string => [
  'module.exports = {',
  `  ai: [{ provider: 'anthropic', model: 'claude-sonnet-4-6', default: true, apiKey: ${JSON.stringify(apiKey)} }],`,
  "  stages: { plan: { provider: 'anthropic', backend: 'agent', model: 'claude-sonnet-4-6' } },",
  '};',
  '',
].join('\n');

const runScenario = (harness: PlanHarness, apiKey: string): PlanRunResult => {
  fs.writeFileSync(path.join(harness.repoDir, 'wf.config.js'), buildAgentConfig(apiKey), 'utf-8');
  fs.writeFileSync(path.join(harness.repoDir, 'source.md'), sourceText, 'utf-8');
  return runPlanCli(
    harness, ['--action', 'fix', '--custom-plan', path.join(harness.repoDir, 'source.md')], WALL_CLOCK_TIMEOUT_IN_MS,
  );
};

const isResultBeforeSession = (output: string, resultMatches: string[], sessionMatches: string[]): boolean => {
  const [result] = resultMatches;
  const [session] = sessionMatches;
  return resultMatches.length === 1 && sessionMatches.length === 1 && output.indexOf(result) < output.indexOf(session);
};

const verifyLogs = ({ exitCode, output }: PlanRunResult): void => {
  const tail = output.slice(-1500);
  const resultMatches = output.match(resultPattern) ?? [];
  const sessionMatches = output.match(sessionPattern) ?? [];
  assert('result source is logged once', resultMatches.length === 1, tail);
  assert('provider session is logged once with an id', sessionMatches.length === 1, tail);
  assert(
    'result line precedes the provider session line', isResultBeforeSession(output, resultMatches, sessionMatches), tail,
  );
  const labelled = [...resultMatches, ...sessionMatches];
  assert('neither line uses the [claude-cli] label', !labelled.some(line => line.includes('[claude-cli]')), tail);
  assert('command exits 0', exitCode === 0, tail);
};

const main = async (): Promise<void> => {
  const apiKey = process.env['ANTHROPIC_API_KEY'];
  if (!apiKey) {
    console.log('SKIP: ANTHROPIC_API_KEY is not set');
    return;
  }
  console.log(colors.bold(colors.cyan('\n  Anthropic Agent SDK provider session and result logs — smoke test\n')));
  const harness = setupPlanHarness('wf-agent-sdk-logs-', {}, { 'src/index.ts': 'export const x = 1;\n' });
  try {
    verifyLogs(runScenario(harness, apiKey));
  } finally {
    cleanupPlanHarness(harness);
  }
  summarise(counts);
};

main().catch(error => {
  console.error(error);
  process.exit(1);
});
