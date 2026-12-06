/**
 * Manual Test: plan-step verification fix rounds do not reload skills the implement session already holds
 *
 * Run (after `yarn build`): nr test:manual implement-step-verify-fix-round-skills-once.smoke
 *
 * Verifies:
 *   1. The run exits 0 and at least one plan-step verification fix round ran
 *   2. Each configured skill prints exactly one "loaded" line across the whole run
 *   3. The fix rounds log that the skills are already loaded in session and skip them
 *   4. Every fix prompt ends with the one-line skill reminder and carries no skill text
 *
 * Calls `node dist/main.js issue:implement` on a medium-complexity plan in push mode against a fake `claude` that
 * answers the assessor and records every prompt. Spends no API credits.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { colors } from './support/colors';
import {
  cleanupHarness, countSpawns, readPrompt, runImplement, setupImplementHarness, type ImplementHarness,
} from './support/implement-cli-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const check = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const REMINDER = 'Follow the loaded skills: `coding-style` and `test-driven-development`.';
const skills = ['coding-style', 'test-driven-development'];
const plannedFiles = ['src/a.ts', 'src/b.ts', 'src/c.ts'];
const steps = Array.from({ length: 10 }, (_unused, index) => `Step ${index}: update src/a.ts`);

const countOccurrences = (text: string, needle: string): number => text.split(needle).length - 1;

const readAgentLog = (harness: ImplementHarness): string => {
  const logDir = path.join(harness.homeDir, '.wf', 'logs');
  return fs.readdirSync(logDir).map(file => fs.readFileSync(path.join(logDir, file), 'utf-8')).join('\n');
};

const readFixPrompts = (harness: ImplementHarness): string[] =>
  Array.from({ length: countSpawns(harness) }, (_unused, index) => readPrompt(harness, index + 1))
    .filter(prompt => prompt.includes('Verification round'));

const verifyLoadedOnce = (label: string, text: string): void => {
  for (const skill of skills) {
    const loads = countOccurrences(text, `Skill('${skill}') loaded`);
    check(`${label}: Skill('${skill}') loaded exactly once`, loads === 1, `found ${loads}`);
  }
};

const verifyFixRounds = (fixPrompts: string[], log: string): void => {
  check('at least one plan-step verification fix round ran', fixPrompts.length > 0, 'no prompt contained "Verification round"');
  const skipped = countOccurrences(log, "Skill('coding-style') already loaded in session, skipping");
  check('the fix rounds skip the skills already loaded', skipped >= 1, `found ${skipped}`);
  check('every fix prompt ends with the skill reminder', fixPrompts.every(prompt => prompt.trimEnd().endsWith(REMINDER)));
  check('no fix prompt carries skill text', fixPrompts.every(prompt => !prompt.includes('## Skill:')));
};

const runScenario = (): void => {
  const harness = setupImplementHarness('wf-step-verify-skills-', 'assessorProbe', plannedFiles, {
    steps, estimatedComplexity: 'medium', stepVerification: { mode: 'push', stallWindow: 2 }, skills,
  });
  try {
    const { exitCode, output } = runImplement(harness, 120_000);
    const log = readAgentLog(harness);
    check('the run exits 0', exitCode === 0, output.slice(-800));
    verifyLoadedOnce('stdout', output);
    verifyLoadedOnce('agent log', log);
    verifyFixRounds(readFixPrompts(harness), log);
  } finally {
    cleanupHarness(harness);
  }
};

async function main(): Promise<void> {
  console.log(colors.bold('\n implement: plan-step verification fix rounds do not reload skills\n'));
  runScenario();
  summarise(counts);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
