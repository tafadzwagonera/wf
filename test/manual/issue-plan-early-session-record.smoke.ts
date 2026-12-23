/**
 * Manual smoke test: `wf issue` saves the plan stage's provider session id before the plan finishes
 *
 * Run (after `yarn build`): nr test:manual issue-plan-early-session-record.smoke
 *
 * Scenario: `node dist/main.js issue --action fix --custom-plan source.md --to plan --silent` with the plan stage on a
 * CLI backend. A fake CLI on PATH reports its session id in the first stream event and then exits 1, so the plan
 * never completes. Run once with a fake `claude` (anthropic/cli) and once with a fake `codex` (openai/cli).
 *
 * Config under test:
 *   stages: { plan: { provider: 'anthropic', backend: 'cli' } }   and   { provider: 'openai', backend: 'cli' }
 *
 * Verify (per backend):
 *   1. The command exits non-zero.
 *   2. The saved session has `stages.plan.providerSessionId` equal to the id the fake CLI reported.
 *   3. `stages.plan.completedAt` is null, so the stage really was interrupted.
 *   4. The agent log has no `issue.session.early-record-failed` line.
 *
 * Wire up: support/plan-cli-harness.ts (repo, home and bin dirs) and support/session-early-record-harness.ts (crashing
 * fake CLIs, session reader). Teardown: the harness temp root is removed.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { colors } from './support/colors';
import { cleanupPlanHarness, distMainPath, setupPlanHarness } from './support/plan-cli-harness';
import {
  installCrashingCli, readAgentLog, readSavedSession, runWfIssue, type CrashingCli,
} from './support/session-early-record-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const plan = {
  action: 'fix', summary: 'unused', steps: [], estimatedComplexity: 'low',
  affectedFiles: [], affectedRepositories: [], risks: [],
};

const buildConfig = (cli: CrashingCli): string => {
  const provider = cli === 'claude' ? 'anthropic' : 'openai';
  const model = cli === 'claude' ? 'claude-sonnet-4-6' : 'gpt-5.1-codex';
  return [
    'module.exports = {',
    `  ai: [{ provider: '${provider}', model: '${model}', default: true, apiKey: 'test-key' }],`,
    `  stages: { plan: { provider: '${provider}', backend: 'cli', model: '${model}' } },`,
    '};',
    '',
  ].join('\n');
};

const verifyPlanStage = (cli: CrashingCli, sessionId: string, homeDir: string): void => {
  const planStage = readSavedSession(homeDir)?.stages['plan'];
  assert(`${cli}: plan stage kept the early session id`, planStage?.providerSessionId === sessionId,
    JSON.stringify(planStage));
  assert(`${cli}: plan stage is still marked interrupted`, planStage?.completedAt === null, JSON.stringify(planStage));
  assert(`${cli}: no early-record failure was logged`, !readAgentLog(homeDir).includes('issue.session.early-record-failed'));
};

const verifyInterruptedPlan = (cli: CrashingCli, sessionId: string): void => {
  const harness = setupPlanHarness(`wf-plan-early-${cli}-`, plan);
  try {
    fs.writeFileSync(path.join(harness.repoDir, 'wf.config.js'), buildConfig(cli), 'utf-8');
    installCrashingCli(harness.binDir, cli, { sessionId, argvLog: path.join(harness.tempRoot, 'argv.log') });
    const { exitCode, output } = runWfIssue(harness, [
      '--action', 'fix', '--custom-plan', path.join(harness.repoDir, 'source.md'), '--to', 'plan', '--silent',
    ]);
    assert(`${cli}: command exits non-zero`, exitCode !== 0, output.slice(-800));
    verifyPlanStage(cli, sessionId, harness.homeDir);
  } finally {
    cleanupPlanHarness(harness);
  }
};

const main = (): void => {
  console.log(colors.bold(colors.cyan('\n  Plan stage early session record — smoke test\n')));
  if (!fs.existsSync(distMainPath)) {
    fail('dist/main.js must exist', 'Run `yarn build` first.');
    process.exit(1);
  }
  verifyInterruptedPlan('claude', 'early-plan-sid');
  verifyInterruptedPlan('codex', 'early-codex-tid');
  summarise(counts);
};

main();
