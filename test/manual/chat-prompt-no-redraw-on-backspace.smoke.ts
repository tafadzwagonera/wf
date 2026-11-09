/**
 * Manual smoke test: backspacing at the end of the plan chat prompt line does not erase and redraw the whole line
 *
 * Run (after `yarn build`): nr test:manual chat-prompt-no-redraw-on-backspace.smoke
 *
 * Scenario: `node dist/main.js issue --action fix --custom-plan spec.md --repos repo --to plan` runs inside a
 * 40-column pty with a fake `claude` on PATH. The discuss confirm is answered yes, 150 characters are typed, then 100
 * backspaces are sent one byte at a time, Enter is pressed, and "exit" ends the chat. A second run types enough
 * characters that the prompt plus text fills a row exactly, then backspaces across that row boundary.
 *
 * Verify:
 *   1. While backspacing, erase-to-end-of-screen and erase-line sequences stay at or below one per wrapped row crossed.
 *   2. While backspacing, the cheap erase-to-end-of-line sequence is used.
 *   3. The bytes written per backspace stay small (a full redraw rewrote the whole prompt and line).
 *   4. After "exit" the output shows "Chat session saved to" and the process exits 0.
 *
 * Wire up: support/plan-chat-pty-harness.ts (python3 pty driver, 40x24 window) on top of support/plan-cli-harness.ts.
 * Teardown: the temp root is removed.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { cleanupPlanHarness, setupPlanHarness, type PlanHarness } from './support/plan-cli-harness';
import {
  confirmDiscussStep, PLAN_CHAT_PROMPT, runPlanChatInPty, sliceMark, type PtyRunResult, type PtyStep,
} from './support/plan-chat-pty-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const ANCHOR_CONFIRM_STEP: PtyStep = { name: 'anchor', waitFor: 'anchor repository', send: 'y\r' };
const COLUMNS = 40;
const TYPED_UNIT = 'abcdefghij';
const BACKSPACES = 100;
const MAX_BYTES_PER_BACKSPACE = 20;
const ERASE_TO_END_OF_SCREEN = '\x1b[0J';
const ERASE_LINE = '\x1b[2K';
const ERASE_TO_END_OF_LINE = '\x1b[0K';
const MAX_BYTES_PER_REFRESH = 250;
const PROMPT_WIDTH = Array.from('💬 You [19 turns left (1/20)]: ').length + 1;
const EXACT_ROW_TYPED_LENGTH = COLUMNS * 2 - PROMPT_WIDTH;
const maxRefreshesFor = (backspaces: number): number => 2 * Math.ceil(backspaces / COLUMNS) + 1;

const plan = {
  action: 'fix',
  summary: 'Smoke plan for chat prompt backspace',
  steps: ['Edit repo/src/index.ts.'],
  estimatedComplexity: 'low',
  affectedFiles: [{ filePath: 'repo/src/index.ts', status: 'found' }],
  affectedRepositories: ['repo'],
  risks: [],
};

const buildSteps = (typedLength: number, backspaces: number): PtyStep[] => [
  ANCHOR_CONFIRM_STEP,
  confirmDiscussStep,
  { name: 'typing', waitFor: PLAN_CHAT_PROMPT, send: repeatTyped(typedLength), perByteDelayMs: 5 },
  { name: 'backspace', waitFor: '', send: '\x7f'.repeat(backspaces), perByteDelayMs: 5 },
  { name: 'enter', waitFor: '', send: '\r' },
  { name: 'exit', waitFor: PLAN_CHAT_PROMPT, send: 'exit\r' },
];

const countOccurrences = (text: string, needle: string): number => text.split(needle).length - 1;

const checkBackspaceOutput = (label: string, backspace: string, backspaces: number): void => {
  const refreshes = countOccurrences(backspace, ERASE_TO_END_OF_SCREEN) + countOccurrences(backspace, ERASE_LINE);
  const maxRefreshes = maxRefreshesFor(backspaces);
  assert(`${label}: full-redraw sequences <= ${maxRefreshes}`, refreshes <= maxRefreshes, `found ${refreshes}`);
  assert(`${label}: erase-to-end-of-line used`, backspace.includes(ERASE_TO_END_OF_LINE));
  const maxBytes = maxRefreshes * MAX_BYTES_PER_REFRESH + backspaces * MAX_BYTES_PER_BACKSPACE;
  assert(`${label}: bytes written <= ${maxBytes}`, backspace.length <= maxBytes, `wrote ${backspace.length}`);
};

const checkChatEnded = (label: string, result: PtyRunResult): void => {
  assert(`${label}: chat ends with "Chat session saved to"`, result.output.includes('Chat session saved to'));
  const detail = `exit=${result.exitCode} timedOut=${result.timedOut}`;
  assert(`${label}: process exits 0 without timing out`, result.exitCode === 0 && !result.timedOut, detail);
};

const readSubmittedPrompts = (harness: PlanHarness): string[] | null => {
  try {
    return fs.readdirSync(harness.promptDir).map(file => fs.readFileSync(path.join(harness.promptDir, file), 'utf-8'));
  } catch {
    return null;
  }
};

const repeatTyped = (length: number): string => TYPED_UNIT.repeat(Math.ceil(length / 10)).slice(0, length);

const checkSubmittedText = (label: string, harness: PlanHarness, remainingLength: number): void => {
  const prompts = readSubmittedPrompts(harness);
  if (!prompts?.length) {
    console.log(`  SKIP  ${label}: prompt files not readable`);
    return;
  }
  const remaining = repeatTyped(remainingLength);
  const overlong = repeatTyped(remainingLength + 1);
  const submitted = prompts.some(prompt => prompt.includes(remaining) && !prompt.includes(overlong));
  assert(`${label}: submitted text is the ${remainingLength} remaining characters`, submitted);
};

const runScenario = (label: string, typedLength: number, backspaces: number): void => {
  const harness = setupPlanHarness('wf-chat-backspace-', plan, { 'src/index.ts': 'export const x = 1;\n' });
  try {
    const result = runPlanChatInPty(harness, buildSteps(typedLength, backspaces), { cols: COLUMNS });
    assert(`${label}: pty run reached every step`, result.failure === null, result.failure ?? undefined);
    checkBackspaceOutput(label, sliceMark(result, 'backspace'), backspaces);
    checkChatEnded(label, result);
    checkSubmittedText(label, harness, typedLength - backspaces);
  } finally {
    cleanupPlanHarness(harness);
  }
};

const main = (): void => {
  console.log('\n Chat prompt redraw while backspacing\n');
  runScenario('wrapped line', 150, BACKSPACES);
  runScenario('exact row boundary', EXACT_ROW_TYPED_LENGTH, 5);
  summarise(counts);
};

try {
  main();
} catch (error) {
  console.error(error);
  process.exit(1);
}
