/**
 * Manual smoke test: a tracker ticket run still commits under its ticket key and strips the model's own type prefix
 *
 * Run: nr test:manual issue-ticket-run-commit-key-unchanged.smoke
 *
 * Scenario: `wf issue -k PROJ-4220 -t jira --action fix --from plan --to implement` runs with a saved ticket, a fake
 * agent that plans and implements, and a local stub of the AI provider that answers
 * `fix(checkout): Validate country code`. The custom-plan rules (no plan-name prefix, `git.commitFormat`) must not
 * apply to a ticket run.
 *
 * Verifies:
 *   1. With `git.commitFormat: freeform`: exit 0, clean tree, and the subject is `PROJ-4220: Validate country code`,
 *      which the commit-msg hook (`^[A-Z]+-[0-9]+: .+$`) accepted.
 *   2. With `git.commitFormat: conventional`: the same subject (the setting does not change tracker runs).
 *
 * Wire up: compiled CLI (`dist/main.js issue -k`), fake claude plans and implements, HTTP stub answers the
 * commit-message call, ticket fixture under ~/.wf/<repo>/jira/PROJ-4220.md.
 * Teardown: temp repo, fake CLI and stub server removed.
 */

import * as fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import {
  cleanupCommitScenario, createCommitScenario, GENERATED_SUBJECT, runTicketIssueAsync, setCommitFormat,
  startCommitStub, stopCommitStub, writeTicketFixture, type CommitScenario, type CommitStub,
} from './support/commit-stage-cli-harness';
import { distMainPath } from './support/implement-cli-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const TICKET_KEY = 'PROJ-4220';
const MODEL_MESSAGE = `fix(checkout): ${GENERATED_SUBJECT}`;

const git = (scenario: CommitScenario, ...args: string[]): string =>
  execFileSync('git', args, { cwd: scenario.harness.repoDir, encoding: 'utf-8' }).trim();

const check = (ok: boolean, label: string, detail?: string): void => {
  if (ok) pass(label);
  else fail(label, detail);
};

const checkCommit = (scenario: CommitScenario, label: string): void => {
  const subject = git(scenario, 'log', '-1', '--format=%s');
  check(subject === `${TICKET_KEY}: ${GENERATED_SUBJECT}`, `${label}: subject is keyed and unprefixed`, subject);
  const status = git(scenario, 'status', '--porcelain');
  check(status === '', `${label}: working tree is clean`, status);
};

async function checkFormat(stub: CommitStub, commitFormat: string): Promise<void> {
  const label = `git.commitFormat ${commitFormat}`;
  const scenario = createCommitScenario('wf-ticket-', 'unused-plan');
  try {
    setCommitFormat(scenario, commitFormat);
    writeTicketFixture(scenario, TICKET_KEY);
    const result = await runTicketIssueAsync(scenario, stub.baseUrl, TICKET_KEY);
    check(result.exitCode === 0, `${label}: wf issue exits 0`, result.output.slice(-600));
    checkCommit(scenario, label);
  } finally {
    cleanupCommitScenario(scenario);
  }
}

async function main(): Promise<void> {
  if (!fs.existsSync(distMainPath)) {
    console.error('dist/main.js must exist before running this smoke test. Run `yarn build` first.');
    process.exit(1);
  }
  console.log('\n ticket run commit key\n');
  const stub = await startCommitStub(MODEL_MESSAGE);
  try {
    await checkFormat(stub, 'freeform');
    await checkFormat(stub, 'conventional');
  } finally {
    await stopCommitStub(stub);
  }
  summarise(counts);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
