/**
 * Manual smoke test: `wf issue` saves the implement stage's provider session id from the first stream event
 *
 * Run (after `yarn build`): nr test:manual issue-implement-early-session-record.smoke
 *
 * Scenario: `node dist/main.js issue <plan.json> --from implement --to implement --silent --no-branch
 * --skip-install` with the implement stage on a CLI backend. A fake CLI on PATH reports its session id first and
 * then hangs; wf is killed after a few seconds (an interrupted run, because the implement stage swallows an
 * ordinary provider crash and completes with no changes). `wf issue:implement <plan.json> --session-id <id>` is then
 * run with the id read back from the saved session. Run once with a fake `claude` (anthropic/cli) and once with a
 * fake `codex` (openai/cli).
 *
 * Config under test:
 *   stages: { implement: { provider: 'anthropic', backend: 'cli' } }   and   { provider: 'openai', backend: 'cli' }
 *
 * Verify (per backend):
 *   1. The first run is still running when the timeout kills it.
 *   2. The saved session has `stages.implement.providerSessionId` equal to the id the fake CLI reported.
 *   3. `stages.implement.completedAt` is null.
 *   4. The re-run's last CLI invocation resumes that id (`--resume <id>` for claude, `resume <id>` for codex).
 *
 * Wire up: support/implement-cli-harness.ts and support/codex-implement-harness.ts (repo, plan artifact, home) with
 * support/session-early-record-harness.ts replacing the fake CLI. Teardown: the harness temp roots are removed.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { colors } from './support/colors';
import { cleanupCodexHarness, setupCodexImplementHarness } from './support/codex-implement-harness';
import { cleanupHarness, distMainPath, setupImplementHarness } from './support/implement-cli-harness';
import {
  installCrashingCli, readArgvLog, readSavedSession, runWfCommand, runWfIssue,
  type CrashingCli, type SessionScenarioDirs,
} from './support/session-early-record-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const INTERRUPT_AFTER_MS = 8_000;

type Scenario = SessionScenarioDirs & { tempRoot: string; planPath: string; cleanup: () => void };

const createScenario = (cli: CrashingCli): Scenario => {
  if (cli === 'claude') {
    const harness = setupImplementHarness('wf-impl-early-claude-', 'noop', ['src/a.ts']);
    return { ...harness, cleanup: () => cleanupHarness(harness) };
  }
  const harness = setupCodexImplementHarness('wf-impl-early-codex-', ['src/a.ts']);
  return { ...harness, cleanup: () => cleanupCodexHarness(harness) };
};

const stageFlags = ['--from', 'implement', '--to', 'implement', '--silent', '--no-branch', '--skip-install'];

const firstRunArgs = (planPath: string): string[] => [planPath, ...stageFlags];

const rerunArgs = (planPath: string, providerSessionId: string): string[] =>
  ['issue:implement', planPath, '--session-id', providerSessionId, '--silent', '--no-branch', '--skip-install'];

const resumesSession = (cli: CrashingCli, argv: string[] | undefined, sessionId: string): boolean => {
  if (!argv) return false;
  const marker = cli === 'claude' ? '--resume' : 'resume';
  const markerIndex = argv.indexOf(marker);
  return markerIndex >= 0 && argv.slice(markerIndex).includes(sessionId);
};

const verifyFirstRun = (cli: CrashingCli, scenario: Scenario, sessionId: string): void => {
  const first = runWfIssue(scenario, firstRunArgs(scenario.planPath), INTERRUPT_AFTER_MS);
  const stage = readSavedSession(scenario.homeDir)?.stages['implement'];
  assert(`${cli}: first run was interrupted`, first.timedOut, `exit=${first.exitCode}\n${first.output.slice(-800)}`);
  assert(`${cli}: implement stage kept the early session id`, stage?.providerSessionId === sessionId, JSON.stringify(stage));
  assert(`${cli}: implement stage is still marked interrupted`, stage?.completedAt === null, JSON.stringify(stage));
};

const verifyRerun = (
  cli: CrashingCli, scenario: Scenario, expected: { sessionId: string; argvLog: string },
): void => {
  const savedId = readSavedSession(scenario.homeDir)?.stages['implement']?.providerSessionId;
  if (!savedId) return;
  const invocationsBefore = readArgvLog(expected.argvLog).length;
  const second = runWfCommand(scenario, rerunArgs(scenario.planPath, savedId), INTERRUPT_AFTER_MS);
  const rerun = readArgvLog(expected.argvLog).slice(invocationsBefore);
  assert(`${cli}: re-run resumes the recorded session`, resumesSession(cli, rerun.at(-1), expected.sessionId),
    `${JSON.stringify(rerun)}\n${second.output.slice(-1200)}`);
};

const verifyBackend = (cli: CrashingCli, sessionId: string): void => {
  const scenario = createScenario(cli);
  const argvLog = path.join(scenario.tempRoot, 'argv.log');
  try {
    installCrashingCli(scenario.binDir, cli, { sessionId, argvLog, hangMs: 30_000 });
    verifyFirstRun(cli, scenario, sessionId);
    verifyRerun(cli, scenario, { sessionId, argvLog });
  } finally {
    scenario.cleanup();
  }
};

const main = (): void => {
  console.log(colors.bold(colors.cyan('\n  Implement stage early session record — smoke test\n')));
  if (!fs.existsSync(distMainPath)) {
    fail('dist/main.js must exist', 'Run `yarn build` first.');
    process.exit(1);
  }
  verifyBackend('claude', 'early-impl-sid');
  verifyBackend('codex', 'early-impl-tid');
  summarise(counts);
};

main();
