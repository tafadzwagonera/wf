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
 * Palette values:
 *   5. Truecolor light rows use 48;2;172;232;182 (added) and 48;2;246;176;176 (removed).
 *   6. 256-colour light rows use 48;5;151 (added) and 48;5;217 (removed) and no truecolor escape.
 *   7. Each light tint is darker than the previous pale palette (200,240,205 and 250,205,205).
 *   8. Each light tint keeps at least 7:1 contrast against black text.
 *   9. Dark rows are unchanged: 48;2;30;80;40 (added) and 48;2;100;30;35 (removed).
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

type Rgb = [number, number, number];

const lightAdded: Rgb = [172, 232, 182];
const lightRemoved: Rgb = [246, 176, 176];
const previousLightAdded: Rgb = [200, 240, 205];
const previousLightRemoved: Rgb = [250, 205, 205];
const MIN_CONTRAST_AGAINST_BLACK = 7;

const channelLuminance = (channel: number): number => {
  const scaled = channel / 255;
  return scaled <= 0.039_28 ? scaled / 12.92 : ((scaled + 0.055) / 1.055) ** 2.4;
};

const luminance = ([red, green, blue]: Rgb): number =>
  0.2126 * channelLuminance(red) + 0.7152 * channelLuminance(green) + 0.0722 * channelLuminance(blue);

const contrastAgainstBlack = (rgb: Rgb): number => (luminance(rgb) + 0.05) / 0.05;

const BACKGROUND_PREFIX = `${ESCAPE}[48;`;

const backgroundOf = (rows: string[], marker: string): string => {
  const row = rows.find(candidate => stripAnsi(candidate).includes(` ${marker} `)) ?? '';
  const start = row.indexOf(BACKGROUND_PREFIX);
  return start === -1 ? '' : row.slice(start, row.indexOf('m', start) + 1);
};

const truecolor = (rgb: Rgb): string => `${BACKGROUND_PREFIX}2;${rgb.join(';')}m`;

const assertBackground = (label: string, rows: string[], marker: string, expected: string): void => {
  const actual = backgroundOf(rows, marker);
  assert(label, actual === expected, `got ${JSON.stringify(actual)}`);
};

const verifyTruecolorPalette = (): void => {
  const lightRows = renderDiff(colourEnv('light'));
  assertBackground('light truecolor added background', lightRows, '+', truecolor(lightAdded));
  assertBackground('light truecolor removed background', lightRows, '-', truecolor(lightRemoved));
  const darkRows = renderDiff(colourEnv('dark'));
  assertBackground('dark added background unchanged', darkRows, '+', truecolor([30, 80, 40]));
  assertBackground('dark removed background unchanged', darkRows, '-', truecolor([100, 30, 35]));
};

const verify256ColourPalette = (): void => {
  const rows = renderDiff({
    FORCE_COLOR: '3', COLORTERM: undefined, TERM: 'xterm-256color', WF_DIFF_THEME: 'light',
  });
  assertBackground('light 256-colour added background', rows, '+', `${BACKGROUND_PREFIX}5;151m`);
  assertBackground('light 256-colour removed background', rows, '-', `${BACKGROUND_PREFIX}5;217m`);
  assert('256-colour rows carry no truecolor escape', !rows.join('\n').includes(TRUECOLOR_BACKGROUND));
};

const verifyTintStrength = (): void => {
  assert('added tint is darker than the previous pale tint', luminance(lightAdded) < luminance(previousLightAdded));
  assert(
    'removed tint is darker than the previous pale tint',
    luminance(lightRemoved) < luminance(previousLightRemoved),
  );
  for (const [label, rgb] of [['added', lightAdded], ['removed', lightRemoved]] as const) {
    const ratio = contrastAgainstBlack(rgb);
    assert(`${label} tint contrast against black is ${ratio.toFixed(1)} / 1`, ratio >= MIN_CONTRAST_AGAINST_BLACK);
  }
};

const verifyPalette = (): void => {
  console.log('\n  palette values:');
  verifyTruecolorPalette();
  verify256ColourPalette();
  verifyTintStrength();
};

const main = (): void => {
  console.log(colors.bold(colors.cyan('\n  Diff rendering — smoke test')));
  const light = verifyTheme('light', renderDiff(colourEnv('light')));
  const dark = verifyTheme('dark', renderDiff(colourEnv('dark')));
  assert('light and dark added rows differ', light !== dark);
  verifyPlain();
  verifyPalette();
  summarise(counts);
};

main();
