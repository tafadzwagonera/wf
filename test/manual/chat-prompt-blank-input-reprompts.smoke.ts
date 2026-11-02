/**
 * Manual smoke test: blank input at the chat prompt shows a warning and asks again
 *
 * Run (after `yarn build`): nr test:manual chat-prompt-blank-input-reprompts.smoke
 *
 * Scenario: `node dist/main.js issue --action fix --custom-plan spec.md --repos repo --to plan` runs inside a pty
 * with a fake `claude` on PATH. The discuss confirm is answered yes. At the chat prompt the test presses Enter on an
 * empty line, sends three spaces plus Enter, then types "hello" plus Enter, and finally "exit".
 *
 * Verify:
 *   1. "Please enter a message or command" is printed exactly twice.
 *   2. The "19 turns left (1/20)" prompt appears three times and the turn counter only advances after "hello".
 *   3. The fake `claude` receives exactly one chat turn, and it contains "hello".
 *   4. After "exit" the output shows "Chat session saved to" and the process exits 0.
 *
 * Wire up: support/plan-chat-pty-harness.ts on top of support/plan-cli-harness.ts.
 * Teardown: the temp root is removed.
 */
import {
  cleanupPlanHarness, countPlanSpawns, readPlanPrompt, setupPlanHarness, type PlanHarness,
} from './support/plan-cli-harness';
import { confirmDiscussStep, PLAN_CHAT_PROMPT, runPlanChatInPty, type PtyRunResult, type PtyStep } from './support/plan-chat-pty-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const WARNING = 'Please enter a message or command';
const FIRST_TURN_PROMPT = '19 turns left (1/20)';
const SECOND_TURN_PROMPT = '18 turns left (2/20)';

const plan = {
  action: 'fix',
  summary: 'Smoke plan for blank chat input',
  steps: ['Edit repo/src/index.ts.'],
  estimatedComplexity: 'low',
  affectedFiles: [{ filePath: 'repo/src/index.ts', status: 'found' }],
  affectedRepositories: ['repo'],
  risks: [],
};

const steps: PtyStep[] = [
  confirmDiscussStep,
  { name: 'empty-line', waitFor: PLAN_CHAT_PROMPT, send: '\r' },
  { name: 'spaces', waitFor: WARNING, send: '   \r' },
  { name: 'message', waitFor: WARNING, send: 'hello\r' },
  { name: 'exit', waitFor: SECOND_TURN_PROMPT, send: 'exit\r' },
];

const countOccurrences = (text: string, needle: string): number => text.split(needle).length - 1;

const checkPrompts = (result: PtyRunResult): void => {
  const warnings = countOccurrences(result.output, WARNING);
  assert(`"${WARNING}" printed exactly twice`, warnings === 2, `printed ${warnings}`);
  const firstPrompts = countOccurrences(result.output, FIRST_TURN_PROMPT);
  assert(`"${FIRST_TURN_PROMPT}" prompt shown three times`, firstPrompts === 3, `shown ${firstPrompts}`);
  assert(`turn counter advances to "${SECOND_TURN_PROMPT}" after "hello"`, result.output.includes(SECOND_TURN_PROMPT));
};

const checkChatTurns = (harness: PlanHarness): void => {
  const spawns = countPlanSpawns(harness);
  assert('fake claude spawned for the plan and exactly one chat turn', spawns === 2, `spawns: ${spawns}`);
  assert('the chat turn contains "hello"', readPlanPrompt(harness, 2).includes('hello'));
};

const checkChatEnded = (result: PtyRunResult): void => {
  assert('chat ends with "Chat session saved to"', result.output.includes('Chat session saved to'), result.output.slice(-600));
  const detail = `exit=${result.exitCode} timedOut=${result.timedOut}`;
  assert('process exits 0 without timing out', result.exitCode === 0 && !result.timedOut, detail);
};

const main = (): void => {
  console.log('\n Blank input at the chat prompt\n');
  const harness = setupPlanHarness('wf-chat-blank-', plan, { 'src/index.ts': 'export const x = 1;\n' });
  try {
    const result = runPlanChatInPty(harness, steps, { timeoutSeconds: 90 });
    assert('pty run reached every step', result.failure === null, result.failure ?? undefined);
    checkPrompts(result);
    checkChatTurns(harness);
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
