/**
 * Manual Test: issue:plan on the Claude CLI backend prints skill-load lines without a provider tag
 *
 * Run: nr test:manual issue-plan-claude-cli-skill-lines-untagged.smoke
 *
 * Verifies:
 *   1. issue:plan exits 0 with stages.plan.backend 'cli' and a plan skill configured
 *   2. stdout shows `Skill('test-driven-development') loaded`
 *   3. stdout does not show `[claude-cli] Skill(`
 *   4. the log file under the isolated HOME still records `Skill('test-driven-development') loaded`
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  cleanupPlanHarness, runPlanCli, setupPlanHarness, type PlanHarness,
} from './support/plan-cli-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const skillId = 'test-driven-development';
const skillLine = `Skill('${skillId}') loaded`;

const validPlan = {
  action: 'fix', summary: 'Skill line plan', steps: ['Step 1'],
  estimatedComplexity: 'low', affectedRepositories: ['repo'],
};

const check = (condition: boolean, message: string, detail?: string): void => {
  if (condition) pass(message);
  else fail(message, detail);
};

const readLogFiles = (harness: PlanHarness): string => {
  const logDir = path.join(harness.homeDir, '.wf', 'logs');
  if (!fs.existsSync(logDir)) return '';
  return fs.readdirSync(logDir, { recursive: true, encoding: 'utf-8' })
    .map(entry => path.join(logDir, entry))
    .filter(file => fs.statSync(file).isFile())
    .map(file => fs.readFileSync(file, 'utf-8'))
    .join('\n');
};

const runChecks = (harness: PlanHarness): void => {
  const { exitCode, output } = runPlanCli(harness, [
    '--action', 'fix', '--custom-plan', path.join(harness.repoDir, 'source.md'),
  ]);
  const tail = output.slice(-500);
  check(exitCode === 0, 'issue:plan exits 0', tail);
  check(output.includes(skillLine), `shows ${skillLine}`, tail);
  check(!output.includes('[claude-cli] Skill('), 'skill line carries no provider tag', tail);
  check(readLogFiles(harness).includes(skillLine), 'log file still records the skill load');
};

const main = async (): Promise<void> => {
  console.log('\n issue:plan Claude CLI skill lines are untagged\n');
  const harness = setupPlanHarness('wf-plan-skill-lines-', validPlan, {}, [skillId]);
  try {
    runChecks(harness);
  } finally {
    cleanupPlanHarness(harness);
  }
  summarise(counts);
};

main().catch(error => {
  console.error(error);
  process.exit(1);
});
