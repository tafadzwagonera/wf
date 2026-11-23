/**
 * Manual smoke test: when the commit-msg hook rejects a key-less custom-plan message, editing it in the dialog
 * fixes the commit
 *
 * Run: nr test:manual commit-message-edit-fixes-hook-rejection.smoke
 *
 * Scenario: a custom plan whose name has no ticket key (`2026-11-12-checkout-country`) runs in a pseudo-terminal in a
 * repo whose commit-msg hook requires `^[A-Z]+-[0-9]+: .+$`. Accepting the generated message is rejected by the hook;
 * choosing "Edit message" and adding the key makes the commit succeed.
 *
 * Verifies:
 *   1. "Use this message": the run exits non-zero, the output contains `commit-msg hook rejected`, no commit is
 *      created and src/a.ts is still modified.
 *   2. The generated message shown in case 1 has no prefix: it is `Validate country code`, not the plan name.
 *   3. "Edit message": the editor is opened once, the run exits 0, the subject is `PROJ-4220: Validate country code`
 *      and the working tree is clean.
 *
 * Wire up: compiled CLI in a pseudo-terminal (test/manual/support/pty-driver.py), fake claude implements, HTTP stub
 * answers the commit-message call, scripted $EDITOR.
 * Teardown: temp repo, scripted editor, fake CLI and stub server removed.
 */

import * as fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import {
  cleanupCommitScenario, createCommitScenario, editMessageSteps, editorCalls, editorEnv, GENERATED_SUBJECT,
  runIssueInPty, startCommitStub, stopCommitStub, useMessageSteps, writeScriptedEditor, type CommitScenario,
} from './support/commit-stage-cli-harness';
import { distMainPath } from './support/implement-cli-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const PLAN_NAME = '2026-11-12-checkout-country';
const FIXED_SUBJECT = `PROJ-4220: ${GENERATED_SUBJECT}`;
const ANSI_PATTERN = new RegExp(String.fromCharCode(27) + '\\[[0-9;?]*[A-Za-z]', 'g');

const git = (scenario: CommitScenario, ...args: string[]): string =>
  execFileSync('git', args, { cwd: scenario.harness.repoDir, encoding: 'utf-8' }).trim();

const check = (ok: boolean, label: string, detail?: string): void => {
  if (ok) pass(label);
  else fail(label, detail);
};

const plain = (output: string): string => output.replaceAll(ANSI_PATTERN, '');

const checkMessageHasNoPrefix = (shown: string): void => {
  check(shown.includes(`Message: ${GENERATED_SUBJECT}`), 'use: the generated message has no prefix', shown.slice(-500));
  check(!shown.includes(`${PLAN_NAME}:`), 'use: the plan name is not used as a prefix');
};

async function checkRejectedMessage(baseUrl: string): Promise<void> {
  const scenario = createCommitScenario('wf-hook-use-', PLAN_NAME, { estimatedComplexity: 'medium' });
  try {
    const commitsBefore = git(scenario, 'rev-list', '--count', 'HEAD');
    const result = await runIssueInPty(scenario, baseUrl, useMessageSteps);
    const shown = plain(result.output);
    check(result.exitCode !== 0, 'use: the run exits non-zero', String(result.exitCode));
    check(shown.includes('commit-msg hook rejected'), 'use: the hook rejection is shown', shown.slice(-500));
    check(git(scenario, 'rev-list', '--count', 'HEAD') === commitsBefore, 'use: no commit is created');
    check(git(scenario, 'status', '--porcelain').includes('src/a.ts'), 'use: src/a.ts is still modified');
    checkMessageHasNoPrefix(shown);
  } finally {
    cleanupCommitScenario(scenario);
  }
}

async function checkEditedMessage(baseUrl: string): Promise<void> {
  const scenario = createCommitScenario('wf-hook-edit-', PLAN_NAME, { estimatedComplexity: 'medium' });
  try {
    const editor = writeScriptedEditor(scenario, { message: FIXED_SUBJECT });
    const result = await runIssueInPty(scenario, baseUrl, editMessageSteps, { extraEnv: editorEnv(editor) });
    check(editorCalls(scenario) === 1, 'edit: the editor is opened once', String(editorCalls(scenario)));
    check(result.exitCode === 0, 'edit: the run exits 0', plain(result.output).slice(-500));
    const subject = git(scenario, 'log', '-1', '--format=%s');
    check(subject === FIXED_SUBJECT, `edit: the subject is "${FIXED_SUBJECT}"`, subject);
    check(git(scenario, 'status', '--porcelain') === '', 'edit: working tree is clean');
  } finally {
    cleanupCommitScenario(scenario);
  }
}

async function main(): Promise<void> {
  if (!fs.existsSync(distMainPath)) {
    console.error('dist/main.js must exist before running this smoke test. Run `yarn build` first.');
    process.exit(1);
  }
  console.log('\n edit fixes hook rejection\n');
  const stub = await startCommitStub(GENERATED_SUBJECT);
  try {
    await checkRejectedMessage(stub.baseUrl);
    await checkEditedMessage(stub.baseUrl);
  } finally {
    await stopCommitStub(stub);
  }
  summarise(counts);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
