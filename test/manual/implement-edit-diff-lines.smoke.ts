/**
 * Manual smoke test: `issue:implement` on the claude CLI backend prints diff rows with a line-number gutter, syntax
 * highlighting, up to 3 unchanged context rows around the change, and a full-width green or red background on
 * changed rows, under each `File updated` / `File created` line
 *
 * Run (after `yarn build`): nr test:manual implement-edit-diff-lines.smoke
 *
 * Scenario: `node dist/main.js issue:implement <plan> --silent --no-branch --skip-install` with a fake `claude`
 * (mode 'editWithDiff') that streams an Edit (alpha -> beta, on line 2 of src/a.ts), a Write of "x\ny\n",
 * and a Write of 25 lines. The child runs with FORCE_COLOR=1 so the raw output keeps the ANSI colour escapes.
 *
 * Config under test:
 *   stages: { implement: { provider: 'anthropic', backend: 'cli' } }
 *
 * Verify:
 *   1. After `File updated: src/a.ts` the first changed rows are `2 - alpha` and `2 + beta` (the edit's line number),
 *      preceded by unchanged context rows.
 *   2. After `File created: src/diff-new.ts` the changed rows are `1 + x` and `2 + y`, and no blank `+` follows.
 *   3. After `File created: src/diff-long.ts` exactly 20 numbered `+ ` lines follow (` 1` to `20`),
 *      then `… 5 more lines`.
 *   4. Raw added lines carry a truecolor background escape (48;2;) and so do raw removed lines.
 *   5. A file edited through a Bash command (no Edit/Write tool) still gets a `File updated` line followed by
 *      a changed row `2 + export const added = 1;`, and a file it creates gets `File created` with `1 + made`.
 *   6. With COLORTERM unset and TERM=xterm-256color, added and removed lines carry a 256-colour background
 *      (48;5;) and no truecolor escape.
 *   7. With COLORTERM unset and TERM=xterm, added lines carry the basic green background (42) and removed lines
 *      the basic red background (41), with neither the 256-colour nor the truecolor escape.
 *
 * Wire up: support/implement-cli-harness.ts (temp git repo, fake `claude` on PATH, isolated HOME); needs `yarn build`.
 * Teardown: the temp root (repo, bin, home, prompts) is removed.
 */
import * as fs from 'node:fs';
import { colors } from './support/colors';
import {
  cleanupHarness, distMainPath, runImplement, setupImplementHarness,
} from './support/implement-cli-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

// eslint-disable-next-line no-control-regex
const stripAnsi = (text: string): string => text.replaceAll(/\x1b\[[0-9;]*m/g, '');

const TRUECOLOR_BACKGROUND = '\u001B[48;2;';
const BACKGROUND_256 = '\u001B[48;5;';
const GREEN_BASIC_BACKGROUND = '\u001B[42m';
const RED_BASIC_BACKGROUND = '\u001B[41m';
const plannedFiles = ['src/a.ts', 'src/diff-new.ts', 'src/diff-long.ts'];

const isChangedRow = (line: string): boolean => /^\s*\d+ [+-] /.test(line);

const changedRowsAfter = (lines: string[], fileLine: string, count: number): string[] => {
  const index = lines.findIndex(line => line.includes(fileLine));
  return index === -1 ? [] : lines.slice(index + 1).filter(isChangedRow).slice(0, count);
};

const linesAfter = (lines: string[], fileLine: string, count: number): string[] => {
  const index = lines.findIndex(line => line.includes(fileLine));
  return index === -1 ? [] : lines.slice(index + 1, index + 1 + count);
};

function verifyEditDiff(lines: string[]): void {
  const after = changedRowsAfter(lines, 'File updated: src/a.ts', 2);
  assert('Edit shows "2 - alpha" then "2 + beta"', after[0] === '2 - alpha' && after[1] === '2 + beta', after.join(' | '));
}

function verifyWriteDiff(lines: string[]): void {
  const after = changedRowsAfter(lines, 'File created: src/diff-new.ts', 3);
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
  assert('added line has a truecolor background', added.includes(TRUECOLOR_BACKGROUND), JSON.stringify(added));
  assert('removed line has a truecolor background', removed.includes(TRUECOLOR_BACKGROUND), JSON.stringify(removed));
}

function verifyBashEditDiff(): void {
  const harness = setupImplementHarness('wf-bash-edit-diff-', 'bashEditWithDiff', ['src/a.ts']);
  try {
    const lines = runImplement(harness).output.split('\n').map(line => stripAnsi(line).trimEnd());
    const updated = changedRowsAfter(lines, 'File updated: src/a.ts', 1);
    assert('Bash edit shows "2 + export const added = 1;"', updated[0] === '2 + export const added = 1;', updated.join(' | '));
    const created = changedRowsAfter(lines, 'File created: src/shell-new.ts', 1);
    assert('Bash-created file shows "1 + made"', created[0] === '1 + made', created.join(' | '));
  } finally {
    cleanupHarness(harness);
  }
}

function verifyToolDiffOutput(): void {
  const harness = setupImplementHarness('wf-edit-diff-lines-', 'editWithDiff', plannedFiles);
  try {
    const { output } = runImplement(harness, 60_000, { FORCE_COLOR: '1', COLORTERM: 'truecolor' });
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

const colourFallbacks = [
  { term: 'xterm-256color', added: BACKGROUND_256, removed: BACKGROUND_256, forbidden: [TRUECOLOR_BACKGROUND] },
  {
    term: 'xterm',
    added: GREEN_BASIC_BACKGROUND,
    removed: RED_BASIC_BACKGROUND,
    forbidden: [BACKGROUND_256, TRUECOLOR_BACKGROUND],
  },
];

type ColourFallback = typeof colourFallbacks[number];

function verifyFallbackLines({ term, added, removed, forbidden }: ColourFallback, rawLines: string[]): void {
  const addedLine = rawLines.find(line => line.includes(' + beta')) ?? '';
  const removedLine = rawLines.find(line => line.includes(' - alpha')) ?? '';
  const detail = JSON.stringify(addedLine);
  assert(`TERM=${term}: added line has ${JSON.stringify(added)}`, addedLine.includes(added), detail);
  assert(`TERM=${term}: added line has no richer background`, !forbidden.some(code => addedLine.includes(code)), detail);
  assert(`TERM=${term}: removed line has ${JSON.stringify(removed)}`, removedLine.includes(removed), JSON.stringify(removedLine));
}

function verifyColourFallback(fallback: ColourFallback): void {
  const harness = setupImplementHarness('wf-edit-diff-colour-', 'editWithDiff', plannedFiles);
  try {
    const env = { FORCE_COLOR: '1', COLORTERM: undefined, TERM: fallback.term };
    const { exitCode, output } = runImplement(harness, 60_000, env);
    assert(`TERM=${fallback.term}: run exits 0`, exitCode === 0, `exit ${exitCode}`);
    verifyFallbackLines(fallback, output.split('\n'));
  } finally {
    cleanupHarness(harness);
  }
}

function verifyDiffOutput(): void {
  verifyToolDiffOutput();
  for (const fallback of colourFallbacks) verifyColourFallback(fallback);
  verifyBashEditDiff();
  summarise(counts);
}

const failMissingDist = (): never => {
  fail('dist/main.js must exist', 'Run `yarn build` first.');
  return process.exit(1);
};

function main(): void {
  console.log(colors.bold(colors.cyan('\n  Implement edit diff lines — smoke test\n')));
  const run = fs.existsSync(distMainPath) ? verifyDiffOutput : failMissingDist;
  run();
}

main();
