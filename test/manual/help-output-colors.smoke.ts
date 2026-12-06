/**
 * Manual Test: CLI help is still coloured after chalk was replaced by the theme colours
 *
 * Run (after `yarn build`): nr test:manual help-output-colors.smoke
 *
 * Verifies:
 *   1. FORCE_COLOR=1 top-level help paints "Usage:" and "Commands:" bold cyan.
 *   2. FORCE_COLOR=1 `issue:commit --help` contains colour escapes and still lists `-k, --ticket-key`.
 *   3. NO_COLOR=1 and FORCE_COLOR=0 help contain no escape codes and still show `Usage: wf <command> [options]`.
 *   4. With escapes stripped, FORCE_COLOR=1 top-level help equals the NO_COLOR=1 help.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { colors } from './support/colors';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const DIST_MAIN_PATH = path.join(__dirname, '../../dist/main.js');
const ESCAPE = '\u001B[';
const BOLD_CYAN = '\u001B[1m\u001B[36m';
const USAGE_LINE = 'Usage: wf <command> [options]';

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

// eslint-disable-next-line no-control-regex
const stripAnsi = (text: string): string => text.replaceAll(/\x1b\[[0-9;]*m/g, '');

const runHelp = (args: string[], colourEnv: Record<string, string>): string => {
  const { FORCE_COLOR: _force, NO_COLOR: _noColor, ...baseEnv } = process.env;
  const result = spawnSync('node', [DIST_MAIN_PATH, ...args], {
    cwd: os.tmpdir(), env: { ...baseEnv, ...colourEnv }, encoding: 'utf-8',
  });
  return `${result.stdout ?? ''}${result.stderr ?? ''}`;
};

const verifyColouredTopLevel = (coloured: string): void => {
  const preview = JSON.stringify(coloured.slice(0, 120));
  assert('FORCE_COLOR=1 paints "Usage:" bold cyan', coloured.includes(`${BOLD_CYAN}Usage:`), preview);
  assert('FORCE_COLOR=1 paints "Commands:" bold cyan', coloured.includes(`${BOLD_CYAN}Commands:`), preview);
};

const verifyColouredSubcommand = (): void => {
  const help = runHelp(['issue:commit', '--help'], { FORCE_COLOR: '1' });
  assert('FORCE_COLOR=1 issue:commit --help contains colour escapes', help.includes(ESCAPE));
  assert('FORCE_COLOR=1 issue:commit --help lists -k, --ticket-key', stripAnsi(help).includes('-k, --ticket-key'));
};

const verifyPlain = (label: string, help: string): void => {
  assert(`${label} help has no escape codes`, !help.includes(ESCAPE), JSON.stringify(help.slice(0, 120)));
  assert(`${label} help shows "${USAGE_LINE}"`, help.includes(USAGE_LINE));
};

const verifyHelpColours = (): void => {
  const coloured = runHelp(['--help'], { FORCE_COLOR: '1' });
  const noColor = runHelp(['--help'], { NO_COLOR: '1' });
  verifyColouredTopLevel(coloured);
  verifyColouredSubcommand();
  verifyPlain('NO_COLOR=1', noColor);
  verifyPlain('FORCE_COLOR=0', runHelp(['--help'], { FORCE_COLOR: '0' }));
  assert('colour does not change the help layout', stripAnsi(coloured) === noColor);
  summarise(counts);
};

const failMissingDist = (): never => {
  fail('dist/main.js must exist', 'Run `yarn build` first.');
  return process.exit(1);
};

const main = (): void => {
  console.log(colors.bold(colors.cyan('\n  Help output colours — smoke test\n')));
  const run = fs.existsSync(DIST_MAIN_PATH) ? verifyHelpColours : failMissingDist;
  run();
};

main();
