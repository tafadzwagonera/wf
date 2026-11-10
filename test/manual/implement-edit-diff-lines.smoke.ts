/**
 * Manual smoke test: `issue:implement` on the claude CLI backend prints dimmed +/- diff lines under each
 * `File updated` / `File created` line
 *
 * Run (after `yarn build`): nr test:manual implement-edit-diff-lines.smoke
 *
 * Scenario: `node dist/main.js issue:implement <plan> --silent --no-branch --skip-install` with a fake `claude`
 * (mode 'editWithDiff') that streams an Edit (alpha -> beta, on line 2 of src/a.ts), a Write of "x\ny\n",
 * and a Write of 25 lines. The child runs with FORCE_COLOR=1 so the raw output keeps the chalk escapes.
 *
 * Config under test:
 *   stages: { implement: { provider: 'anthropic', backend: 'cli' } }
 *
 * Verify:
 *   1. After `File updated: src/a.ts` the next two lines are `2 - alpha` and `2 + beta` (the edit's line number).
 *   2. After `File created: src/diff-new.ts` the next two lines are `1 + x` and `2 + y`, and no blank `+` follows.
 *   3. After `File created: src/diff-long.ts` exactly 20 numbered `+ ` lines follow (` 1` to `20`),
 *      then `… 5 more lines`.
 *   4. Raw added lines carry dim + green escapes and raw removed lines carry dim + red escapes.
 *   5. A file edited through a Bash command (no Edit/Write tool) still gets a `File updated` line followed by
 *      `2 + export const added = 1;`, and a file it creates gets `File created` with `1 + made`.
 *
 * Wire up: support/implement-cli-harness.ts (temp git repo, fake `claude` on PATH, isolated HOME); needs `yarn build`.
 * Teardown: the temp root (repo, bin, home, prompts) is removed.
 */
import * as fs from 'node:fs';
import chalk from 'chalk';
import {
  cleanupHarness, distMainPath, runImplement, setupImplementHarness,
} from './support/implement-cli-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

// eslint-disable-next-line no-control-regex
const stripAnsi = (text: string): string => text.replaceAll(/\x1b\[[0-9;]*m/g, '');

const DIM = '\u001B[2m';
const GREEN = '\u001B[32m';
const RED = '\u001B[31m';
const plannedFiles = ['src/a.ts', 'src/diff-new.ts', 'src/diff-long.ts'];

const linesAfter = (lines: string[], fileLine: string, count: number): string[] => {
  const index = lines.findIndex(line => line.includes(fileLine));
  return index === -1 ? [] : lines.slice(index + 1, index + 1 + count);
};

function verifyEditDiff(lines: string[]): void {
  const after = linesAfter(lines, 'File updated: src/a.ts', 2);
  assert('Edit shows "2 - alpha" then "2 + beta"', after[0] === '2 - alpha' && after[1] === '2 + beta', after.join(' | '));
}

function verifyWriteDiff(lines: string[]): void {
  const after = linesAfter(lines, 'File created: src/diff-new.ts', 3);
  assert('Write shows "1 + x" then "2 + y"', after[0] === '1 + x' && after[1] === '2 + y', after.join(' | '));
  assert('Write adds no blank "+" line for the trailing newline', after[2] !== '3 + ', after.join(' | '));
}

function verifyCap(lines: string[]): void {
  const after = linesAfter(lines, 'File created: src/diff-long.ts', 21);
  const added = after.filter(line => /^\s*\d+ \+ row/.test(line));
  assert('Long Write shows exactly 20 added lines', added.length === 20, `got ${added.length}`);
  assert('Long Write numbers lines 1 to 20', added[0] === ' 1 + row0' && added[19] === '20 + row19', `${added[0]} .. ${added[19]}`);
  assert('Long Write ends with "… 5 more lines"', after[20] === '… 5 more lines', after[20] ?? '(missing)');
}

function verifyColours(rawLines: string[]): void {
  const added = rawLines.find(line => line.includes(' + beta')) ?? '';
  const removed = rawLines.find(line => line.includes(' - alpha')) ?? '';
  assert('added line is dim green', added.includes(DIM) && added.includes(GREEN), JSON.stringify(added));
  assert('removed line is dim red', removed.includes(DIM) && removed.includes(RED), JSON.stringify(removed));
}

function verifyBashEditDiff(): void {
  const harness = setupImplementHarness('wf-bash-edit-diff-', 'bashEditWithDiff', ['src/a.ts']);
  try {
    const lines = runImplement(harness).output.split('\n').map(line => stripAnsi(line).trimEnd());
    const updated = linesAfter(lines, 'File updated: src/a.ts', 1);
    assert('Bash edit shows "2 + export const added = 1;"', updated[0] === '2 + export const added = 1;', updated.join(' | '));
    const created = linesAfter(lines, 'File created: src/shell-new.ts', 1);
    assert('Bash-created file shows "1 + made"', created[0] === '1 + made', created.join(' | '));
  } finally {
    cleanupHarness(harness);
  }
}

function verifyToolDiffOutput(): void {
  const harness = setupImplementHarness('wf-edit-diff-lines-', 'editWithDiff', plannedFiles);
  try {
    const { output } = runImplement(harness, 60_000, { FORCE_COLOR: '1' });
    const rawLines = output.split('\n');
    const lines = rawLines.map(line => stripAnsi(line).trimEnd());
    verifyEditDiff(lines);
    verifyWriteDiff(lines);
    verifyCap(lines);
    verifyColours(rawLines);
  } finally {
    cleanupHarness(harness);
  }
}

function verifyDiffOutput(): void {
  verifyToolDiffOutput();
  verifyBashEditDiff();
  summarise(counts);
}

const failMissingDist = (): never => {
  fail('dist/main.js must exist', 'Run `yarn build` first.');
  return process.exit(1);
};

function main(): void {
  console.log(chalk.bold.cyan('\n  Implement edit diff lines — smoke test\n'));
  const run = fs.existsSync(distMainPath) ? verifyDiffOutput : failMissingDist;
  run();
}

main();
