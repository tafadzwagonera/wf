/**
 * Manual smoke test: a custom plan never gives its name to the commit message
 *
 * Run: nr test:manual issue-custom-plan-commit-ticket-key.smoke
 *
 * Scenario: `wf issue <custom-plan> --from implement --to implement` runs in a temp repo. The fake agent edits a
 * file, the closing commit step commits it, and the commit message comes from a local stub of the AI provider.
 *
 * Verifies:
 *   1. Plan `2026-11-12-proj-4220-checkout-country` (commit-msg hook requires `^[A-Z]+-[0-9]+: .+$`): the subject is
 *      `PROJ-4220: Validate country code` and the hook accepted it.
 *   2. Plan `2026-11-12-checkout-country` (no key), no `git.commitFormat` in the config: the subject has no prefix and
 *      does not contain the plan name.
 *   3. Same plan with `git.commitFormat: conventional`: the provider prompt asks for conventional commits and the
 *      `fix(checkout): ...` subject is kept as written.
 *   4. Plan `2026-12-22-two-call-investigation-2-helpers` (word-and-number phrase mid-name) with
 *      `git.commitFormat: conventional`: the subject carries no `INVESTIGATION-2` key, the provider prompt asks for
 *      conventional commits and the `fix(checkout): ...` subject is kept as written.
 *   5. Plan `2026-11-12-cop-12-fix-login` (commit-msg hook requires a key): the subject is
 *      `COP-12: Validate country code`.
 *   6. Every run exits 0 and leaves a clean working tree.
 *
 * Wire up: compiled CLI (`dist/main.js issue`), fake claude implements, HTTP stub answers the commit-message call.
 * Teardown: temp repo, fake CLI and stub server removed.
 */

import * as fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import {
  cleanupCommitScenario, createCommitScenario, GENERATED_SUBJECT, removeCommitMsgHook, runIssueAsync,
  setCommitFormat, startCommitStub, stopCommitStub, type CommitScenario, type CommitStub,
} from './support/commit-stage-cli-harness';
import { distMainPath } from './support/implement-cli-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const PLAN_WITH_KEY = '2026-11-12-proj-4220-checkout-country';
const PLAN_WITHOUT_KEY = '2026-11-12-checkout-country';
const PLAN_WITH_MID_NAME_PHRASE = '2026-12-22-two-call-investigation-2-helpers';
const PLAN_WITH_SHORT_KEY = '2026-11-12-cop-12-fix-login';
const CONVENTIONAL_SUBJECT = `fix(checkout): ${GENERATED_SUBJECT}`;

const git = (scenario: CommitScenario, ...args: string[]): string =>
  execFileSync('git', args, { cwd: scenario.harness.repoDir, encoding: 'utf-8' }).trim();

const check = (ok: boolean, label: string, detail?: string): void => {
  if (ok) pass(label);
  else fail(label, detail);
};

const runAndCheckClean = async (scenario: CommitScenario, stub: CommitStub, label: string): Promise<void> => {
  const result = await runIssueAsync(scenario, stub.baseUrl, { extraArgs: ['--silent'] });
  check(result.exitCode === 0, `${label}: wf issue exits 0`, result.output.slice(-600));
  const status = git(scenario, 'status', '--porcelain');
  check(status === '', `${label}: working tree is clean`, status);
};

const checkSubject = (scenario: CommitScenario, expected: string, label: string): void => {
  const subject = git(scenario, 'log', '-1', '--format=%s');
  check(subject === expected, `${label}: subject is "${expected}"`, `got "${subject}"`);
};

async function checkKeyEmbeddedInPlanName(stub: CommitStub): Promise<void> {
  const scenario = createCommitScenario('wf-commit-key-', PLAN_WITH_KEY);
  try {
    stub.setMessage(GENERATED_SUBJECT);
    await runAndCheckClean(scenario, stub, 'plan with embedded key');
    checkSubject(scenario, `PROJ-4220: ${GENERATED_SUBJECT}`, 'plan with embedded key');
  } finally {
    cleanupCommitScenario(scenario);
  }
}

async function checkPlanNameWithoutKeyIsNeverAPrefix(stub: CommitStub): Promise<void> {
  const scenario = createCommitScenario('wf-commit-nokey-', PLAN_WITHOUT_KEY);
  try {
    removeCommitMsgHook(scenario);
    stub.setMessage(GENERATED_SUBJECT);
    await runAndCheckClean(scenario, stub, 'plan without key');
    checkSubject(scenario, GENERATED_SUBJECT, 'plan without key');
    const subject = git(scenario, 'log', '-1', '--format=%s');
    check(!subject.includes(PLAN_WITHOUT_KEY), 'plan without key: the plan name is not in the subject', subject);
  } finally {
    cleanupCommitScenario(scenario);
  }
}

const checkPromptAsksForConventional = (stub: CommitStub): void => {
  const prompt = stub.lastPrompt();
  const asksForConventional = prompt.toLowerCase().includes('conventional commits format');
  check(asksForConventional, 'git.commitFormat conventional: the provider prompt asks for conventional commits', prompt.slice(0, 400));
};

async function checkConfiguredConventionalFormat(stub: CommitStub): Promise<void> {
  const scenario = createCommitScenario('wf-commit-conventional-', PLAN_WITHOUT_KEY);
  try {
    removeCommitMsgHook(scenario);
    setCommitFormat(scenario, 'conventional');
    stub.setMessage(CONVENTIONAL_SUBJECT);
    await runAndCheckClean(scenario, stub, 'git.commitFormat conventional');
    checkPromptAsksForConventional(stub);
    checkSubject(scenario, CONVENTIONAL_SUBJECT, 'git.commitFormat conventional');
  } finally {
    cleanupCommitScenario(scenario);
  }
}

const checkSubjectHasNoPlanDerivedText = (scenario: CommitScenario): void => {
  const subject = git(scenario, 'log', '-1', '--format=%s');
  check(!subject.toUpperCase().includes('INVESTIGATION-2'), 'plan with mid-name phrase: no fake key in the subject', subject);
  check(!subject.includes(PLAN_WITH_MID_NAME_PHRASE), 'plan with mid-name phrase: the plan name is not in the subject', subject);
};

async function checkMidNamePhraseIsNeverAKey(stub: CommitStub): Promise<void> {
  const scenario = createCommitScenario('wf-commit-midname-', PLAN_WITH_MID_NAME_PHRASE);
  try {
    removeCommitMsgHook(scenario);
    setCommitFormat(scenario, 'conventional');
    stub.setMessage(CONVENTIONAL_SUBJECT);
    await runAndCheckClean(scenario, stub, 'plan with mid-name phrase');
    checkSubjectHasNoPlanDerivedText(scenario);
    checkPromptAsksForConventional(stub);
    checkSubject(scenario, CONVENTIONAL_SUBJECT, 'plan with mid-name phrase');
  } finally {
    cleanupCommitScenario(scenario);
  }
}

async function checkShortKeyEmbeddedInPlanName(stub: CommitStub): Promise<void> {
  const scenario = createCommitScenario('wf-commit-shortkey-', PLAN_WITH_SHORT_KEY);
  try {
    stub.setMessage(GENERATED_SUBJECT);
    await runAndCheckClean(scenario, stub, 'plan with short key');
    checkSubject(scenario, `COP-12: ${GENERATED_SUBJECT}`, 'plan with short key');
  } finally {
    cleanupCommitScenario(scenario);
  }
}

async function runChecks(stub: CommitStub): Promise<void> {
  await checkKeyEmbeddedInPlanName(stub);
  await checkPlanNameWithoutKeyIsNeverAPrefix(stub);
  await checkConfiguredConventionalFormat(stub);
  await checkMidNamePhraseIsNeverAKey(stub);
  await checkShortKeyEmbeddedInPlanName(stub);
}

async function main(): Promise<void> {
  if (!fs.existsSync(distMainPath)) {
    console.error('dist/main.js must exist before running this smoke test. Run `yarn build` first.');
    process.exit(1);
  }
  console.log('\n custom plan commit identity\n');
  const stub = await startCommitStub(GENERATED_SUBJECT);
  try {
    await runChecks(stub);
  } finally {
    await stopCommitStub(stub);
  }
  summarise(counts);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
