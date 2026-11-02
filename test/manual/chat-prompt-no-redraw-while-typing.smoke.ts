/**
 * Manual smoke test: typing past the terminal width in the plan chat prompt does not erase and redraw the line
 *
 * Run (after `yarn build`): nr test:manual chat-prompt-no-redraw-while-typing.smoke
 *
 * Scenario: `node dist/main.js issue --action fix --custom-plan spec.md --repos repo --to plan` runs inside a
 * 40-column pty with a fake `claude` on PATH. The discuss confirm is answered yes, then 150 characters are typed one
 * byte at a time at the "You [19 turns left (1/20)]:" prompt, Enter is pressed, and "exit" ends the chat.
 *
 * Verify:
 *   1. The prompt shows "You [19 turns left (1/20)]:" with no leading "? ".
 *   2. While typing, the raw output has no erase-line sequences (inquirer emitted one per keypress).
 *   3. While typing, cursor-up sequences stay at or below one per wrapped row (inquirer emitted one per keypress).
 *   4. The bytes written while typing stay within a small multiple of the typed length (inquirer rewrote the whole
 *      prompt on every keypress, which grows quadratically).
 *   5. After "exit" the output shows "Chat session saved to" and the process exits 0.
 *
 * Wire up: support/plan-chat-pty-harness.ts (python3 pty driver, 40x24 window) on top of support/plan-cli-harness.ts.
 * Teardown: the temp root is removed.
 */
import { cleanupPlanHarness, setupPlanHarness } from './support/plan-cli-harness';
import {
  confirmDiscussStep, PLAN_CHAT_PROMPT, runPlanChatInPty, sliceMark, type PtyRunResult, type PtyStep,
} from './support/plan-chat-pty-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const COLUMNS = 40;
const TYPED = 'abcdefghij'.repeat(15);
const MAX_TYPING_BYTES = TYPED.length * 10;
const ERASE_LINE = '\x1b[2K';
const CURSOR_UP = '\x1b[1A';
const PROMPT_WIDTH = '💬 You [19 turns left (1/20)]: '.length;
const MAX_CURSOR_UPS = Math.ceil((PROMPT_WIDTH + TYPED.length) / COLUMNS);

const plan = {
  action: 'fix',
  summary: 'Smoke plan for chat prompt redraw',
  steps: ['Edit repo/src/index.ts.'],
  estimatedComplexity: 'low',
  affectedFiles: [{ filePath: 'repo/src/index.ts', status: 'found' }],
  affectedRepositories: ['repo'],
  risks: [],
};

const steps: PtyStep[] = [
  confirmDiscussStep,
  { name: 'typing', waitFor: PLAN_CHAT_PROMPT, send: TYPED, perByteDelayMs: 5 },
  { name: 'enter', waitFor: '', send: '\r' },
  { name: 'exit', waitFor: PLAN_CHAT_PROMPT, send: 'exit\r' },
];

const countOccurrences = (text: string, needle: string): number => text.split(needle).length - 1;

const checkPromptText = (result: PtyRunResult): void => {
  assert('prompt shows "You [19 turns left (1/20)]:"', result.output.includes('19 turns left (1/20)]:'));
  const chatOutput = result.output.slice(result.output.indexOf('Interactive Chat Mode'));
  assert('prompt has no leading "? "', !/\? [^\n]*turns left/.test(chatOutput));
};

const checkTypingOutput = (typing: string): void => {
  const eraseLines = countOccurrences(typing, ERASE_LINE);
  assert('no erase-line sequences while typing', eraseLines === 0, `found ${eraseLines}`);
  const cursorUps = countOccurrences(typing, CURSOR_UP);
  assert(`cursor-up sequences <= ${MAX_CURSOR_UPS}`, cursorUps <= MAX_CURSOR_UPS, `found ${cursorUps}`);
  assert(`bytes written while typing <= ${MAX_TYPING_BYTES}`, typing.length <= MAX_TYPING_BYTES, `wrote ${typing.length}`);
};

const checkChatEnded = (result: PtyRunResult): void => {
  assert('chat ends with "Chat session saved to"', result.output.includes('Chat session saved to'));
  const detail = `exit=${result.exitCode} timedOut=${result.timedOut}`;
  assert('process exits 0 without timing out', result.exitCode === 0 && !result.timedOut, detail);
};

const main = (): void => {
  console.log('\n Chat prompt redraw while typing past the terminal width\n');
  const harness = setupPlanHarness('wf-chat-redraw-', plan, { 'src/index.ts': 'export const x = 1;\n' });
  try {
    const result = runPlanChatInPty(harness, steps, { cols: COLUMNS });
    assert('pty run reached every step', result.failure === null, result.failure ?? undefined);
    checkPromptText(result);
    checkTypingOutput(sliceMark(result, 'typing'));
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
