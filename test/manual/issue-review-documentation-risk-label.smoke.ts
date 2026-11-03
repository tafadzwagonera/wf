/**
 * Manual smoke test: issue:review never prints `(risk X)` or a demotion arrow for documentation issues
 *
 * Run (after `nest build`): nr test:manual issue-review-documentation-risk-label.smoke
 *
 * Scenario: a user reviews an uncommitted edit in a temp git repo through the compiled CLI with the default
 * terminal output. A fake `claude` binary replays a canned review whose issues carry risk values. The severity
 * label on each rendered issue row must be the plain severity for documentation, comment-policy and Markdown
 * issues, and must keep the `(risk X)` label for code issues.
 *
 * Verifies:
 *   1. The command exits 0 and every canned issue message appears in the output
 *   2. documentation, comment-policy and untagged README.md issues show `warning` with no `(risk` or `→`
 *   3. A documentation issue with error severity and risk 0.5 shows `error` and is not demoted
 *   4. A code error with risk 0.9 shows `error (risk 0.9)`
 *   5. A code error with risk 0.5 shows `error → warning (risk 0.5)`
 *   6. An untagged comment finding on a code file with risk 0.9 shows `warning (risk 0.9)` (known gap)
 *
 * Wire up: support/review-cli-harness.ts (temp git repo, fake `claude` on PATH, isolated HOME).
 * Teardown: the harness temp root is removed via cleanupReviewHarness.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { stripVTControlCharacters } from 'node:util';
import {
  cleanupReviewHarness, runReviewCli, setupReviewHarness, type ReviewHarness,
} from './support/review-cli-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const issue = (message: string, fields: Record<string, unknown>): Record<string, unknown> => ({
  message, file: 'greeter.js', line: 1, ...fields,
});

const review = {
  summary: 'Smoke review',
  issues: [
    issue('DOC-TAGGED', { severity: 'warning', risk: 0.9, origin: 'documentation' }),
    issue('DOC-DEMOTE', { severity: 'error', risk: 0.5, origin: 'documentation' }),
    issue('POLICY', { severity: 'warning', risk: 0.9, origin: 'comment-policy' }),
    issue('MD-UNTAGGED', { severity: 'warning', risk: 0.9, file: 'README.md' }),
    issue('CODE-HIGH', { severity: 'error', risk: 0.9 }),
    issue('CODE-DEMOTED', { severity: 'error', risk: 0.5 }),
    issue('CODE-UNTAGGED-COMMENT', { severity: 'warning', risk: 0.9 }),
  ],
  suggestions: [],
  approved: true,
};

const git = (harness: ReviewHarness, args: string[]): void => {
  const result = spawnSync('git', args, { cwd: harness.repoDir, encoding: 'utf-8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
};

const addMarkdownChange = (harness: ReviewHarness): void => {
  const readmePath = path.join(harness.repoDir, 'README.md');
  fs.writeFileSync(readmePath, '# Greeter\n');
  git(harness, ['add', 'README.md']);
  git(harness, ['commit', '-m', 'add readme']);
  fs.writeFileSync(readmePath, '# Greeter\n\nSays hello.\n');
};

const rowFor = (output: string, message: string): string =>
  output.split('\n').find(line => line.includes(message)) ?? '';

const labelRegion = (output: string, message: string): string => {
  const lines = output.split('\n');
  const index = lines.findIndex(line => line.includes(message));
  return index < 0 ? '' : lines.slice(Math.max(0, index - 1), index + 2).join('\n');
};

function verifyPlainLabels(output: string): void {
  for (const message of ['DOC-TAGGED', 'POLICY', 'MD-UNTAGGED']) {
    const region = labelRegion(output, message);
    assert(`${message} shows warning without risk or demotion`,
      region.includes('warning') && !region.includes('(risk') && !region.includes('→'), region);
  }
  const demote = labelRegion(output, 'DOC-DEMOTE');
  assert('DOC-DEMOTE shows error without risk or demotion',
    demote.includes('error') && !demote.includes('(risk') && !demote.includes('→'), demote);
}

function verifyCodeLabels(output: string): void {
  const expectations: Array<[string, string]> = [
    ['CODE-HIGH', 'error (risk 0.9)'],
    ['CODE-DEMOTED', 'error → warning (risk 0.5)'],
    ['CODE-UNTAGGED-COMMENT', 'warning (risk 0.9)'],
  ];
  for (const [message, label] of expectations) {
    const region = labelRegion(output, message);
    assert(`${message} shows "${label}"`, region.includes(label), region);
  }
}

function runScenario(harness: ReviewHarness): void {
  addMarkdownChange(harness);
  const result = runReviewCli(harness, ['--skip-verification']);
  const output = stripVTControlCharacters(result.output);
  assert('review exits 0', result.exitCode === 0, output.slice(0, 600));
  const missing = review.issues.map(entry => String(entry['message'])).filter(message => !rowFor(output, message));
  assert('every canned issue message is rendered', missing.length === 0, `missing: ${missing.join(', ')}`);
  verifyPlainLabels(output);
  verifyCodeLabels(output);
}

function main(): void {
  console.log('\n issue:review documentation risk label\n');
  const harness = setupReviewHarness('wf-review-doc-risk-label-', review);
  try {
    runScenario(harness);
  } finally {
    cleanupReviewHarness(harness);
  }
  summarise(counts);
}

main();
