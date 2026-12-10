/**
 * Manual smoke test: a second `--repos` repository reaches the spawned `claude` as `--add-dir` in ticket mode
 *
 * Run (after `yarn build`): nr test:manual plan-context-repo-add-dir.smoke
 *
 * Scenario: `node dist/main.js issue:plan -k PROJ-123 --action fix --repos repo repo-b --silent` with the plan
 * stage on the claude CLI backend, a seeded local ticket artifact and a second temp repository directory.
 * A fake `claude` records the plan turn's argv and stdin prompt, then returns a minimal valid plan.
 *
 * Verify:
 *   1. The plan command exits 0.
 *   2. The recorded argv contains `--add-dir` followed by the second repository path.
 *   3. The first repository is not passed as `--add-dir`.
 *
 * Wire up: support/plan-cli-harness.ts (temp git repo, fake `claude` on PATH, isolated HOME);
 * requires `yarn build`.
 * Teardown: the harness temp root (repo, repo-b, bin, home, prompts) is removed.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { colors } from './support/colors';
import {
  cleanupPlanHarness, distMainPath, readPlanPrompt, runPlanCli, setupPlanHarness, type PlanHarness,
} from './support/plan-cli-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const TICKET_KEY = 'PROJ-123';

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const plan = {
  action: 'fix',
  summary: 'Smoke plan',
  steps: ['Add a note to repo/src/a.ts.'],
  estimatedComplexity: 'low',
  affectedFiles: [{ filePath: 'repo/src/a.ts', status: 'found' }],
  affectedRepositories: ['repo'],
  risks: [],
};

const seedTicket = (harness: PlanHarness): void => {
  const ticketDir = path.join(harness.homeDir, '.wf', 'repo', 'jira');
  fs.mkdirSync(ticketDir, { recursive: true });
  fs.writeFileSync(path.join(ticketDir, `${TICKET_KEY}.md`), `# ${TICKET_KEY}: Smoke ticket\n\nAdd a note.\n`);
};

const addDirValues = (prompt: string): string[] => {
  const argv = prompt.split('\n');
  return argv.flatMap((arg, index) => (arg === '--add-dir' ? [argv[index + 1]] : []));
};

function verifyAddDirValues(harness: PlanHarness, contextRepoDir: string): void {
  const dirs = addDirValues(readPlanPrompt(harness, 1)).map(dir => fs.realpathSync(dir));
  const detail = `add-dir values: ${JSON.stringify(dirs)}`;
  assert('claude receives --add-dir for the second repository', dirs.includes(fs.realpathSync(contextRepoDir)), detail);
  assert('claude does not receive the first repository as --add-dir',
    !dirs.includes(fs.realpathSync(harness.repoDir)), detail);
}

function verifyAddDirReachesClaude(): void {
  const harness = setupPlanHarness('wf-plan-add-dir-', plan, { 'src/a.ts': 'export {};\n' });
  try {
    const contextRepoDir = path.join(harness.tempRoot, 'repo-b');
    fs.mkdirSync(contextRepoDir, { recursive: true });
    seedTicket(harness);
    const { exitCode, output } = runPlanCli(
      harness, ['-k', TICKET_KEY, '--action', 'fix', '--repos', 'repo', 'repo-b', '--silent'],
    );
    assert('plan command exits 0', exitCode === 0, output.slice(-800));
    verifyAddDirValues(harness, contextRepoDir);
  } finally {
    cleanupPlanHarness(harness);
  }
}

const failMissingDist = (): never => {
  fail('dist/main.js must exist', 'Run `yarn build` first.');
  return process.exit(1);
};

function main(): void {
  console.log(colors.bold(colors.cyan('\n  Plan context repository --add-dir — smoke test\n')));
  if (!fs.existsSync(distMainPath)) failMissingDist();
  verifyAddDirReachesClaude();
  summarise(counts);
}

main();
