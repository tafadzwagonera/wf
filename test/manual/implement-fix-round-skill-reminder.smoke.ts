/**
 * Manual Test: a verification fix round on the claude CLI backend ends with a one-line skill reminder
 *
 * Run (after `yarn build`): nr test:manual implement-fix-round-skill-reminder.smoke
 *
 * Verifies:
 *   1. The run exits 0 and the verification script passes after the fix round
 *   2. The first prompt pastes the full coding-style and test-driven-development skill text
 *   3. A continuation prompt pastes the full skill text again
 *   4. The fix prompt ends with the one-line reminder naming both skills
 *   5. The fix prompt carries no skill text and the reminder is a single line
 *
 * Calls `node dist/main.js issue:implement` against a fake `claude` that records every prompt. Spends no API credits.
 */
import { colors } from './support/colors';
import {
  cleanupHarness, countSpawns, readPrompt, runImplement, setupImplementHarness, type ImplementHarness,
} from './support/implement-cli-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const check = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const FIX_MARKER = 'enforced verification commands failed';
const REMINDER = 'Follow the loaded skills: `coding-style` and `test-driven-development`.';
const skillHeadings = ['## Skill: coding-style', '## Skill: test-driven-development'];
const plannedFiles = ['src/a.ts'];

const readAllPrompts = (harness: ImplementHarness): string[] =>
  Array.from({ length: countSpawns(harness) }, (_unused, index) => readPrompt(harness, index + 1));

const containsAllSkillText = (prompt: string): boolean => skillHeadings.every(heading => prompt.includes(heading));

const verifyPrompts = (prompts: string[]): void => {
  const fixPrompt = prompts.find(prompt => prompt.includes(FIX_MARKER)) ?? '';
  const continuation = prompts.find(prompt => prompt.includes('Progress:') && !prompt.includes(FIX_MARKER)) ?? '';
  check('the first prompt carries the full skill text', containsAllSkillText(prompts[0] ?? ''));
  check('a continuation prompt carries the full skill text again', containsAllSkillText(continuation));
  check('the fix prompt ends with the skill reminder', fixPrompt.trimEnd().endsWith(REMINDER), fixPrompt.slice(-300));
  check('the fix prompt carries no skill text', !fixPrompt.includes('## Skill:'));
  const reminderLine = fixPrompt.split('\n').find(line => line.includes('Follow the loaded skills'));
  check('the reminder is a single line', reminderLine?.trim() === REMINDER, String(reminderLine));
};

const markerVerification = {
  targeted: [{ id: 'marker', run: "bash -c 'test -f fixed.marker'", policy: 'enforced', reason: 'fix round writes it' }],
};

const runScenario = (): void => {
  const harness = setupImplementHarness('wf-fix-reminder-', 'fixOnFailure', plannedFiles, {
    skills: ['coding-style', 'test-driven-development'],
    verification: markerVerification,
  });
  try {
    const { exitCode, output } = runImplement(harness, 120_000);
    check('the run exits 0', exitCode === 0, output.slice(-800));
    check('the verification script passes after the fix round', /✔[^\n]*fixed\.marker/.test(output), output.slice(-800));
    verifyPrompts(readAllPrompts(harness));
  } finally {
    cleanupHarness(harness);
  }
};

async function main(): Promise<void> {
  console.log(colors.bold('\n implement: verification fix round sends a skill reminder, not the skill text\n'));
  runScenario();
  summarise(counts);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
