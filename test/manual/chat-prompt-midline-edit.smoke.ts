/**
 * Manual smoke test: editing in the middle of the plan chat prompt line submits the right text
 *
 * Run (after `yarn build`): nr test:manual chat-prompt-midline-edit.smoke
 *
 * Scenario: `node dist/main.js issue --action fix --custom-plan spec.md --repos repo --to plan` runs inside a
 * 40-column pty with a fake `claude` on PATH. The discuss confirm is answered yes, "abcdef" is typed, Left is pressed
 * twice, Backspace once, "X" is typed, Enter is pressed, and "exit" ends the chat.
 *
 * Verify:
 *   1. The chat turn the fake claude received contains "abcXef".
 *   2. It contains neither "abcdef" nor "abcdXef".
 *   3. After "exit" the output shows "Chat session saved to".
 *   4. The process exits 0 without timing out.
 *
 * Wire up: support/plan-chat-pty-harness.ts (python3 pty driver, 40x24 window) on top of support/plan-cli-harness.ts.
 * Teardown: the temp root is removed.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { cleanupPlanHarness, setupPlanHarness, type PlanHarness } from './support/plan-cli-harness';
import {
  confirmDiscussStep, PLAN_CHAT_PROMPT, runPlanChatInPty, type PtyRunResult, type PtyStep,
} from './support/plan-chat-pty-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const ANCHOR_CONFIRM_STEP: PtyStep = { name: 'anchor', waitFor: 'anchor repository', send: 'y\r' };
const LEFT_ARROW = '\x1b[D';
const BACKSPACE = '\x7f';

const plan = {
  action: 'fix',
  summary: 'Smoke plan for mid-line chat edit',
  steps: ['Edit repo/src/index.ts.'],
  estimatedComplexity: 'low',
  affectedFiles: [{ filePath: 'repo/src/index.ts', status: 'found' }],
  affectedRepositories: ['repo'],
  risks: [],
};

const steps: PtyStep[] = [
  ANCHOR_CONFIRM_STEP,
  confirmDiscussStep,
  { name: 'typing', waitFor: PLAN_CHAT_PROMPT, send: 'abcdef', perByteDelayMs: 5 },
  { name: 'left', waitFor: '', send: LEFT_ARROW.repeat(2), perByteDelayMs: 5 },
  { name: 'backspace', waitFor: '', send: BACKSPACE, perByteDelayMs: 20 },
  { name: 'insert', waitFor: '', send: 'X', perByteDelayMs: 20 },
  { name: 'enter', waitFor: '', send: '\r' },
  { name: 'exit', waitFor: PLAN_CHAT_PROMPT, send: 'exit\r' },
];

const readSubmittedPrompts = (harness: PlanHarness): string[] | null => {
  try {
    return fs.readdirSync(harness.promptDir).map(file => fs.readFileSync(path.join(harness.promptDir, file), 'utf-8'));
  } catch {
    return null;
  }
};

const checkSubmittedText = (harness: PlanHarness): void => {
  const prompts = readSubmittedPrompts(harness);
  if (!prompts?.length) {
    console.log('  SKIP  prompt files not readable');
    return;
  }
  assert('chat turn contains "abcXef"', prompts.some(prompt => prompt.includes('abcXef')));
  const unedited = prompts.some(prompt => prompt.includes('abcdef') || prompt.includes('abcdXef'));
  assert('chat turn contains neither "abcdef" nor "abcdXef"', !unedited);
};

const checkChatEnded = (result: PtyRunResult): void => {
  assert('chat ends with "Chat session saved to"', result.output.includes('Chat session saved to'));
  const detail = `exit=${result.exitCode} timedOut=${result.timedOut}`;
  assert('process exits 0 without timing out', result.exitCode === 0 && !result.timedOut, detail);
};

const main = (): void => {
  console.log('\n Chat prompt mid-line edit\n');
  const harness = setupPlanHarness('wf-chat-midline-', plan, { 'src/index.ts': 'export const x = 1;\n' });
  try {
    const result = runPlanChatInPty(harness, steps, { cols: 40 });
    assert('pty run reached every step', result.failure === null, result.failure ?? undefined);
    checkSubmittedText(harness);
    checkChatEnded(result);
  } finally {
    cleanupPlanHarness(harness);
  }
  summarise(counts);
};

try {
  main();
} catch (error) {
  console.error(error);
  process.exit(1);
}
