/**
 * Manual Test: implement-stage edit diffs render with context rows, a gutter and a themed full-width background
 *
 * Run: nr test:manual diff-rendering.smoke
 *
 * Verifies, for WF_DIFF_THEME=light and WF_DIFF_THEME=dark under FORCE_COLOR=3 and COLORTERM=truecolor:
 *   1. The output carries a truecolor background escape (48;2;).
 *   2. Three context rows sit before and three after the change.
 *   3. The light and dark added rows differ.
 *   4. The added row, stripped of ANSI codes, is as wide as the terminal (process.stdout.columns, else 80).
 * And with FORCE_COLOR=0 that no escape character appears.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { restoreEnv, withEnv } from '../../src/common/testing/env';
import { colors } from './support/colors';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const ESCAPE = '\u001B';
const TRUECOLOR_BACKGROUND = '\u001B[48;2;';
const FIXTURE_LINE_COUNT = 30;
const EDIT_START_LINE = 15;
const DEFAULT_COLUMNS = 80;

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

// eslint-disable-next-line no-control-regex
const stripAnsi = (text: string): string => text.replaceAll(/\x1b\[[0-9;]*m/g, '');

const writeFixture = (): { filePath: string; fileText: string } => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-diff-rendering-'));
  const filePath = path.join(dir, 'sample.ts');
  const lines = Array.from({ length: FIXTURE_LINE_COUNT }, (_, index) => `const value${index + 1} = ${index + 1};`);
  const fileText = lines.join('\n');
  fs.writeFileSync(filePath, fileText);
  return { filePath, fileText };
};

const reloadablePackages = ['consola', 'std-env', 'cli-highlight', 'chalk', 'supports-color'];

const isSourceModule = (key: string): boolean =>
  key.includes(`${path.sep}src${path.sep}`) && !key.includes(`${path.sep}testing${path.sep}env`);

const isReloadablePackage = (key: string): boolean =>
  reloadablePackages.some(name => key.includes(`${path.sep}node_modules${path.sep}${name}${path.sep}`));

const isReloadable = (key: string): boolean => isSourceModule(key) || isReloadablePackage(key);

const clearSourceModules = (): void => {
  for (const key of Object.keys(require.cache)) {
    if (isReloadable(key)) delete require.cache[key];
  }
};

const formatFixtureEdit = (filePath: string, fileText: string): string[] => {
  const { formatEditDiffLines } = require('../../src/common/utils/edit-diff-lines');
  const oldText = fileText.split('\n').slice(EDIT_START_LINE - 1, EDIT_START_LINE + 1).join('\n');
  return formatEditDiffLines({
    oldText,
    newText: 'const changedA = 1;\nconst changedB = 2;',
    startLine: EDIT_START_LINE,
    filePath,
    fileText,
    maxLines: 20,
  });
};

const renderDiff = (env: Record<string, string | undefined>): string[] => {
  const { filePath, fileText } = writeFixture();
  withEnv(env);
  try {
    clearSourceModules();
    return formatFixtureEdit(filePath, fileText);
  } finally {
    restoreEnv();
    fs.rmSync(path.dirname(filePath), { recursive: true, force: true });
  }
};

const isContextRow = (line: string): boolean => /^\s*\d+ {3}/.test(stripAnsi(line));

const colourEnv = (theme: string): Record<string, string> => ({
  FORCE_COLOR: '3', COLORTERM: 'truecolor', WF_DIFF_THEME: theme,
});

const verifyContext = (theme: string, rows: string[]): void => {
  const firstChanged = rows.findIndex(row => !isContextRow(row));
  const rowsAfter = rows.length - 1 - rows.findLastIndex(row => !isContextRow(row));
  assert(`${theme}: 3 context rows before the change`, firstChanged === 3, `got ${firstChanged}`);
  assert(`${theme}: 3 context rows after the change`, rowsAfter === 3, `got ${rowsAfter}`);
};

const verifyTheme = (theme: string, rows: string[]): string => {
  console.log(`\n  ${theme} theme:`);
  for (const row of rows) console.log(`    ${row}`);
  const added = rows.find(row => stripAnsi(row).includes(' + ')) ?? '';
  const expectedWidth = process.stdout.columns ?? DEFAULT_COLUMNS;
  assert(`${theme}: rows carry a truecolor background`, rows.join('\n').includes(TRUECOLOR_BACKGROUND));
  verifyContext(theme, rows);
  assert(
    `${theme}: added row fills the terminal width`,
    stripAnsi(added).length === expectedWidth,
    `${stripAnsi(added).length} vs ${expectedWidth}`,
  );
  return added;
};

const verifyPlain = (): void => {
  const rows = renderDiff({ FORCE_COLOR: '0', COLORTERM: undefined, WF_DIFF_THEME: undefined });
  assert('FORCE_COLOR=0 output has no escape character', !rows.join('\n').includes(ESCAPE), JSON.stringify(rows));
};

const main = (): void => {
  console.log(colors.bold(colors.cyan('\n  Diff rendering — smoke test')));
  const light = verifyTheme('light', renderDiff(colourEnv('light')));
  const dark = verifyTheme('dark', renderDiff(colourEnv('dark')));
  assert('light and dark added rows differ', light !== dark);
  verifyPlain();
  summarise(counts);
};

main();
