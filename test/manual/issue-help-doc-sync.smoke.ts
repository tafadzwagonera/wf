/**
 * Manual Test: issue help/doc sync smoke test
 *
 * Run: nr test:manual issue-help-doc-sync.smoke.ts
 *
 * Verifies:
 *   1. `issue:generate -h` includes short and long flags.
 *   2. Option descriptions in help output start at the same column.
 *   3. No rendered help line exceeds 80 characters.
 *   4. docs/commands.md generated command-doc blocks exist for issue stage commands.
 *   5. Generated docs sync is idempotent.
 */

import { execSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { colors } from './support/colors';
import { createReporter } from './support/reporter';

const repoRoot = path.join(__dirname, '..', '..');
const readmePath = path.join(repoRoot, 'docs', 'commands.md');

const { counts, pass, fail } = createReporter();

/**
 * Run a shell command in the repository root and capture stdout.
 *
 * @param command Shell command to execute
 * @returns Command stdout as UTF-8 text
 */
const run = (command: string): string =>
  execSync(command, {
    cwd: repoRoot,
    encoding: 'utf-8',
    stdio: 'pipe',
  });

/**
 * Count columns where option descriptions begin.
 *
 * @param helpOutput Full rendered CLI help output
 * @returns Unique starting columns for option descriptions
 */
const leadingSpaces = (line: string): number => line.length - line.trimStart().length;

const getDescriptionColumn = (line: string, nextLine: string): number => {
  const flagSection = /^ {2}.+?(?= {2,}\S)/.exec(line);
  if (flagSection) {
    return flagSection[0].length + leadingSpaces(line.slice(flagSection[0].length));
  }
  const isWrappedContinuation = nextLine.trim().length > 0 && !nextLine.trimStart().startsWith('-');
  return isWrappedContinuation ? leadingSpaces(nextLine) : -1;
};

const getDescriptionColumns = (helpOutput: string): number[] => {
  const lines = helpOutput.split('\n');
  return lines.flatMap((line, index) =>
    line.startsWith('  -') ? [getDescriptionColumn(line, lines[index + 1] ?? '')] : []);
};

function verifyRequiredFlags(helpOutput: string): void {
  if (
    helpOutput.includes('-f, --format <format>')
    && helpOutput.includes('-r, --repos <repos...>')
    && helpOutput.includes('-t, --title <title>')
  ) {
    pass('Help output includes expected abbreviated flags');
  } else {
    fail('Help output is missing one or more abbreviated flags');
  }
}

function runTest1(): void {
  console.log(colors.bold('Test 1: issue:generate help includes short and long flags'));
  try {
    const helpOutput = run('yarn start issue:generate -h');
    verifyRequiredFlags(helpOutput);
  } catch (error: any) {
    fail(`Help invocation failed: ${error.message}`);
  }
}

function verifyColumnAlignment(helpOutput: string): void {
  const columns = getDescriptionColumns(helpOutput);
  const uniqueColumns = new Set(columns);
  if (columns.length > 0 && !columns.includes(-1) && uniqueColumns.size === 1) {
    pass(`All option descriptions begin at column ${columns[0]}`);
  } else {
    fail(`Option description columns differ: ${columns.join(', ')}`);
  }
}

function runTest2(): void {
  console.log(colors.bold('Test 2: help option descriptions are column-aligned'));
  try {
    const helpOutput = run('yarn start issue:generate -h');
    verifyColumnAlignment(helpOutput);
  } catch (error: any) {
    fail(`Alignment check failed: ${error.message}`);
  }
}

function verifyLineLength(helpOutput: string): void {
  const overlongLines = helpOutput
    .split('\n')
    .map((line, index) => ({ line, index: index + 1 }))
    .filter(({ line }) => line.length > 80);
  if (overlongLines.length === 0) {
    pass('No help lines exceed 80 characters');
  } else {
    fail(
      `Found overlong help lines: ${overlongLines.map(({ index, line }) => `${index}:${line.length}`).join(', ')}`
    );
  }
}

function runTest3(): void {
  console.log(colors.bold('Test 3: help lines stay within 80 characters'));
  try {
    const helpOutput = run('yarn start issue:generate -h');
    verifyLineLength(helpOutput);
  } catch (error: any) {
    fail(`80-column check failed: ${error.message}`);
  }
}

const requiredIssueCommands = [
  'issue:fetch',
  'issue:plan',
  'issue:review',
  'issue:create',
  'issue:generate',
  'issue:commit',
  'issue:pr',
  'issue:implement',
];

function findMissingMarkers(readme: string, commands: string[]): string[] {
  return commands.filter(
    commandName =>
      !readme.includes(`<!-- BEGIN GENERATED COMMAND DOCS: ${commandName} -->`)
      || !readme.includes(`<!-- END GENERATED COMMAND DOCS: ${commandName} -->`)
  );
}

function verifyReadmeMarkers(readme: string): void {
  const missingBlocks = findMissingMarkers(readme, requiredIssueCommands);
  if (missingBlocks.length === 0) {
    pass('docs/commands.md contains all generated issue command doc markers');
  } else {
    fail(`docs/commands.md is missing generated markers for: ${missingBlocks.join(', ')}`);
  }
}

function runTest4(): void {
  console.log(colors.bold('Test 4: docs/commands.md contains generated issue command doc blocks'));
  try {
    const readme = fs.readFileSync(readmePath, 'utf8');
    verifyReadmeMarkers(readme);
  } catch (error: any) {
    fail(`docs/commands.md verification failed: ${error.message}`);
  }
}

function runTest5(): void {
  console.log(colors.bold('Test 5: generated docs sync is idempotent'));
  try {
    const firstSync = run('yarn sync:generated-docs');
    const secondSync = run('yarn sync:generated-docs');
    if (firstSync.includes('help:catalog') && secondSync.includes('Command docs already up to date.')) {
      pass('sync:generated-docs runs and becomes stable on the second pass');
    } else {
      fail('sync:generated-docs did not behave idempotently');
    }
  } catch (error: any) {
    fail(`sync:generated-docs failed: ${error.stdout?.toString() || error.stderr?.toString() || error.message}`);
  }
}

async function main(): Promise<void> {
  console.log(colors.bold(colors.cyan('\n🧪 issue help/doc sync smoke test\n')));

  runTest1();
  runTest2();
  runTest3();
  runTest4();
  runTest5();

  console.log(colors.bold('\nSummary'));
  console.log(`  Passed: ${counts.passed}`);
  console.log(`  Failed: ${counts.failed}`);

  if (counts.failed > 0) {
    process.exit(1);
  }
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
