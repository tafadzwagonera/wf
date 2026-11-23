/**
 * Manual smoke test: the interactive commit stage lets the user use or edit the generated commit message,
 * and non-interactive runs never prompt
 *
 * Run: nr test:manual commit-message-review-prompt.smoke
 *
 * Scenario: `wf issue <custom-plan> --from implement --to implement` runs in a pseudo-terminal. The fake agent
 * edits a file, the closing commit step generates a message from a local AI stub and shows a "Commit message:" list.
 *
 * Verifies:
 *   1. "Use this message": the prompt appears and the commit message is `PROJ-4220: Validate country code`.
 *   2. "Edit message": a scripted $EDITOR rewrites the file; the commit carries that exact subject and body.
 *   3. The editor saves an empty file: `Commit message cannot be empty` is shown and the retry commits a real message.
 *   4. With stdin and stdout piped (no terminal) there is no prompt and the generated message is committed.
 *   5. With `--silent` inside a terminal there is no prompt and the generated message is committed.
 *
 * Wire up: compiled CLI, pty driver (test/manual/support/pty-driver.py), fake claude implements, HTTP stub answers
 * the commit-message call.
 * Teardown: temp repo, scripted editor, fake CLI and stub server removed.
 */

import * as fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import {
  cleanupCommitScenario, createCommitScenario, editMessageSteps, editorCalls, editorEnv, GENERATED_SUBJECT, PROMPT_TEXT,
  runIssueAsync, runIssueInPty, silentPreambleSteps, startCommitStub, stopCommitStub, useMessageSteps,
  writeScriptedEditor, type CommitScenario,
} from './support/commit-stage-cli-harness';
import { distMainPath } from './support/implement-cli-harness';
import type { PtyStep } from './support/plan-chat-pty-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const EMPTY_MESSAGE_ERROR = 'Commit message cannot be empty';
const EDITED_SUBJECT = 'PROJ-4220: Edited subject';
const EDITED_BODY = 'Edited body';
const EDITED_MESSAGE = `${EDITED_SUBJECT}\n\n${EDITED_BODY}`;
const ANSI_PATTERN = new RegExp(String.fromCharCode(27) + '\\[[0-9;?]*[A-Za-z]', 'g');

const git = (scenario: CommitScenario, ...args: string[]): string =>
  execFileSync('git', args, { cwd: scenario.harness.repoDir, encoding: 'utf-8' }).trim();

const check = (ok: boolean, label: string, detail?: string): void => {
  if (ok) pass(label);
  else fail(label, detail);
};

const plain = (output: string): string => output.replaceAll(ANSI_PATTERN, '');

const emptyThenEditSteps: PtyStep[] = [
  ...editMessageSteps,
  { name: 'relaunch-editor', waitFor: EMPTY_MESSAGE_ERROR, send: '\r' },
];

async function checkUseGeneratedMessage(baseUrl: string): Promise<void> {
  const scenario = createCommitScenario('wf-review-use-', '2026-11-12-proj-4220-checkout-country');
  try {
    const result = await runIssueInPty(scenario, baseUrl, useMessageSteps);
    check(result.failure === null && result.exitCode === 0, 'use: run finishes with exit 0', `${result.failure} ${plain(result.output).slice(-600)}`);
    check(plain(result.output).includes(PROMPT_TEXT), 'use: the "Commit message:" prompt is shown');
    const message = git(scenario, 'log', '-1', '--format=%B');
    check(message === `PROJ-4220: ${GENERATED_SUBJECT}`, 'use: commit carries the generated message', message);
  } finally {
    cleanupCommitScenario(scenario);
  }
}

async function checkEditedMessage(baseUrl: string): Promise<void> {
  const scenario = createCommitScenario('wf-review-edit-', '2026-11-12-proj-4220-checkout-country');
  try {
    const editor = writeScriptedEditor(scenario, { message: EDITED_MESSAGE });
    const result = await runIssueInPty(scenario, baseUrl, editMessageSteps, { extraEnv: editorEnv(editor) });
    check(result.failure === null && result.exitCode === 0, 'edit: run finishes with exit 0', `${result.failure} ${plain(result.output).slice(-600)}`);
    check(editorCalls(scenario) === 1, 'edit: the editor is opened once', String(editorCalls(scenario)));
    const message = git(scenario, 'log', '-1', '--format=%B');
    check(message === `${EDITED_SUBJECT}\n\n${EDITED_BODY}`, 'edit: commit carries the edited subject and body', message);
  } finally {
    cleanupCommitScenario(scenario);
  }
}

async function checkEmptyEditIsRejected(baseUrl: string): Promise<void> {
  const scenario = createCommitScenario('wf-review-empty-', '2026-11-12-proj-4220-checkout-country');
  try {
    const editor = writeScriptedEditor(scenario, { emptyFirst: true, message: EDITED_MESSAGE });
    const result = await runIssueInPty(scenario, baseUrl, emptyThenEditSteps, { extraEnv: editorEnv(editor) });
    const shown = plain(result.output);
    check(shown.includes(EMPTY_MESSAGE_ERROR), 'empty: "Commit message cannot be empty" is shown', shown.slice(-600));
    check(editorCalls(scenario) === 2, 'empty: the editor is opened again after the rejection', String(editorCalls(scenario)));
    const message = git(scenario, 'log', '-1', '--format=%B');
    check(message === `${EDITED_SUBJECT}\n\n${EDITED_BODY}`, 'empty: the retry commits the real message', message);
  } finally {
    cleanupCommitScenario(scenario);
  }
}

async function checkNoPromptWithoutTerminal(baseUrl: string): Promise<void> {
  const scenario = createCommitScenario('wf-review-piped-', '2026-11-12-proj-4220-checkout-country');
  try {
    const result = await runIssueAsync(scenario, baseUrl);
    check(result.exitCode === 0, 'piped: wf issue exits 0', result.output.slice(-600));
    check(!result.output.includes(PROMPT_TEXT), 'piped: no "Commit message:" prompt is shown');
    const message = git(scenario, 'log', '-1', '--format=%B');
    check(message === `PROJ-4220: ${GENERATED_SUBJECT}`, 'piped: the generated message is committed', message);
  } finally {
    cleanupCommitScenario(scenario);
  }
}

async function checkNoPromptWhenSilent(baseUrl: string): Promise<void> {
  const scenario = createCommitScenario('wf-review-silent-', '2026-11-12-proj-4220-checkout-country');
  try {
    const result = await runIssueInPty(scenario, baseUrl, silentPreambleSteps, { extraArgs: ['--silent'] });
    check(result.exitCode === 0, 'silent: wf issue exits 0', `${result.failure} ${plain(result.output).slice(-600)}`);
    check(!plain(result.output).includes(PROMPT_TEXT), 'silent: no "Commit message:" prompt is shown');
    const message = git(scenario, 'log', '-1', '--format=%B');
    check(message === `PROJ-4220: ${GENERATED_SUBJECT}`, 'silent: the generated message is committed', message);
  } finally {
    cleanupCommitScenario(scenario);
  }
}

async function runChecks(baseUrl: string): Promise<void> {
  await checkUseGeneratedMessage(baseUrl);
  await checkEditedMessage(baseUrl);
  await checkEmptyEditIsRejected(baseUrl);
  await checkNoPromptWithoutTerminal(baseUrl);
  await checkNoPromptWhenSilent(baseUrl);
}

async function main(): Promise<void> {
  if (!fs.existsSync(distMainPath)) {
    console.error('dist/main.js must exist before running this smoke test. Run `yarn build` first.');
    process.exit(1);
  }
  console.log('\n commit message review prompt\n');
  const stub = await startCommitStub(GENERATED_SUBJECT);
  try {
    await runChecks(stub.baseUrl);
  } finally {
    await stopCommitStub(stub);
  }
  summarise(counts);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
