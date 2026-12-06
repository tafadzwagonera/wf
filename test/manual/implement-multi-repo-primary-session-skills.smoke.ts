/**
 * Manual Test: in a multi-repo run, only the primary repo skips plan-loaded skills
 *
 * Run (after `yarn build`): nr test:manual implement-multi-repo-primary-session-skills.smoke
 *
 * Verifies:
 *   1. `wf issue --from plan --to implement -r repoA repoB` exits 0
 *   2. repoA's first implement prompt resumes the plan session and omits test-driven-development
 *   3. stdout reports the skipped skill exactly once
 *   4. repoB's first implement prompt pastes test-driven-development in full and carries no resume argument
 *   5. The saved implement stage record keeps test-driven-development as a loaded skill
 *
 * Calls the compiled CLI against a fake `claude` that answers the plan stage and records every prompt with its
 * working directory and arguments. Spends no API credits.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { colors } from './support/colors';
import {
  cleanupPlanImplementHarness, readPromptRuns, runPlanThroughImplement, setupPlanImplementHarness,
  type PlanImplementHarness, type PromptRun,
} from './support/plan-implement-cli-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const check = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const IMPLEMENT_MARKER = 'Implement the changes described above';
const SKILL = 'test-driven-development';
const SKILL_HEADING = `## Skill: ${SKILL}`;
const SKIP_LINE = `Skill('${SKILL}') already loaded in session, skipping`;

const plan = {
  action: 'fix',
  summary: 'Create the fixed.marker file in the root of both repositories',
  steps: ['Create fixed.marker in the repository root of repoA and repoB with the single line "fixed".'],
  estimatedComplexity: 'low',
  affectedFiles: [
    { filePath: 'repoA/fixed.marker', status: 'to-create' },
    { filePath: 'repoB/fixed.marker', status: 'to-create' },
  ],
  affectedRepositories: ['repoA', 'repoB'],
  risks: [],
};

const firstImplementPrompt = (runs: PromptRun[], repo: string): PromptRun | undefined =>
  runs.find(run => run.cwd.endsWith(`/${repo}`) && run.prompt.includes(IMPLEMENT_MARKER));

const listJsonFiles = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return listJsonFiles(full);
    return entry.name.endsWith('.json') ? [full] : [];
  });

const readImplementLoadedSkills = (harness: PlanImplementHarness): string[][] =>
  listJsonFiles(path.join(harness.homeDir, '.wf'))
    .map(file => JSON.parse(fs.readFileSync(file, 'utf-8')))
    .flatMap(content => [content?.stages?.implement?.loadedSkills ?? content?.implement?.loadedSkills])
    .filter((skills): skills is string[] => Array.isArray(skills));

const verifyPrompts = (runs: PromptRun[], output: string): void => {
  const repoA = firstImplementPrompt(runs, 'repoA');
  const repoB = firstImplementPrompt(runs, 'repoB');
  check('repoA first prompt resumes the plan session', repoA?.args.includes('--resume') === true, String(repoA?.args));
  check('repoA first prompt omits the skipped skill', repoA !== undefined && !repoA.prompt.includes(SKILL_HEADING));
  const skipped = output.split(SKIP_LINE).length - 1;
  check('stdout reports the skipped skill exactly once', skipped === 1, `found ${skipped}`);
  check('repoB first prompt pastes the skill in full', repoB?.prompt.includes(SKILL_HEADING) === true);
  check('repoB first prompt carries no resume argument', repoB?.args.includes('--resume') === false, String(repoB?.args));
};

const verifyRecord = (harness: PlanImplementHarness): void => {
  const recorded = readImplementLoadedSkills(harness);
  check(
    'the implement stage record lists the skill as loaded',
    recorded.some(skills => skills.includes(SKILL)),
    JSON.stringify(recorded),
  );
};

const setupScenario = (): PlanImplementHarness =>
  setupPlanImplementHarness('wf-multi-repo-primary-', {
    plan,
    planSkills: [SKILL, 'writing-plans'],
    implementSkills: ['coding-style', SKILL],
    repos: ['repoA', 'repoB'],
  });

const runScenario = (): void => {
  const harness = setupScenario();
  try {
    const { exitCode, output } = runPlanThroughImplement(harness);
    check('wf issue --from plan --to implement exits 0', exitCode === 0, output.slice(-1200));
    verifyPrompts(readPromptRuns(harness), output);
    verifyRecord(harness);
  } finally {
    cleanupPlanImplementHarness(harness);
  }
};

async function main(): Promise<void> {
  console.log(colors.bold('\n multi-repo implement: only the primary repo skips plan-loaded skills\n'));
  runScenario();
  summarise(counts);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
