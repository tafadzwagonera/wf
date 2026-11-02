/**
 * Manual smoke test: Ctrl+D at the chat prompt ends the chat instead of hanging
 *
 * Run (after `yarn build`): nr test:manual chat-prompt-eof-ends-chat.smoke
 *
 * Scenario: `node dist/main.js issue --action fix --custom-plan spec.md --repos repo --to plan` runs inside a pty
 * with a fake `claude` on PATH. The discuss confirm is answered yes, then Ctrl+D (0x04) is sent at the
 * "You [19 turns left (1/20)]:" prompt.
 *
 * Verify:
 *   1. After Ctrl+D the output shows "Chat session saved to" and "Resuming workflow".
 *   2. The process exits 0 on its own, without the driver's timeout killing it.
 *   3. The saved conversation file contains no user turns.
 *   4. The fake `claude` was spawned once (the plan) and never for a chat turn.
 *
 * Wire up: support/plan-chat-pty-harness.ts on top of support/plan-cli-harness.ts.
 * Teardown: the temp root is removed.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { cleanupPlanHarness, countPlanSpawns, setupPlanHarness, type PlanHarness } from './support/plan-cli-harness';
import { confirmDiscussStep, PLAN_CHAT_PROMPT, runPlanChatInPty, type PtyRunResult, type PtyStep } from './support/plan-chat-pty-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const CTRL_D = '\x04';
const TIMEOUT_SECONDS = 60;

const plan = {
  action: 'fix',
  summary: 'Smoke plan for chat EOF',
  steps: ['Edit repo/src/index.ts.'],
  estimatedComplexity: 'low',
  affectedFiles: [{ filePath: 'repo/src/index.ts', status: 'found' }],
  affectedRepositories: ['repo'],
  risks: [],
};

const steps: PtyStep[] = [
  confirmDiscussStep,
  { name: 'eof', waitFor: PLAN_CHAT_PROMPT, send: CTRL_D },
];

const findConversationFiles = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) return findConversationFiles(fullPath);
    return entry.name.endsWith('-conversation.json') ? [fullPath] : [];
  });

const readUserTurns = (harness: PlanHarness): number | null => {
  const [file] = findConversationFiles(path.join(harness.homeDir, '.wf'));
  if (!file) return null;
  const saved = JSON.parse(fs.readFileSync(file, 'utf-8'));
  return (saved.messages ?? []).filter((message: { role: string }) => message.role === 'user').length;
};

const checkChatEnded = (result: PtyRunResult): void => {
  assert('output shows "Chat session saved to"', result.output.includes('Chat session saved to'), result.output.slice(-600));
  assert('output shows "Resuming workflow"', result.output.includes('Resuming workflow'));
  const detail = `exit=${result.exitCode} timedOut=${result.timedOut}`;
  assert('process exits 0 on its own', result.exitCode === 0 && !result.timedOut, detail);
};

const checkNothingChatted = (harness: PlanHarness): void => {
  const userTurns = readUserTurns(harness);
  assert('saved conversation has no user turns', userTurns === 0, `user turns: ${userTurns}`);
  const spawns = countPlanSpawns(harness);
  assert('fake claude spawned only for the plan', spawns === 1, `spawns: ${spawns}`);
};

const main = (): void => {
  console.log('\n Ctrl+D at the chat prompt\n');
  const harness = setupPlanHarness('wf-chat-eof-', plan, { 'src/index.ts': 'export const x = 1;\n' });
  try {
    const result = runPlanChatInPty(harness, steps, { timeoutSeconds: TIMEOUT_SECONDS });
    assert('pty run reached every step', result.failure === null, result.failure ?? undefined);
    checkChatEnded(result);
    checkNothingChatted(harness);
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
