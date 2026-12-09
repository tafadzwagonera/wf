/**
 * Manual smoke test: generic style check after verification policy steps
 *
 * Run: nr test:manual style-check.smoke
 *
 * Needs network on first run: ESLint is installed into a throwaway WF_HOME tool folder.
 *
 * Verifies:
 *   1. A 50-line function and a nested ternary produce findings and a failed wf-style outcome
 *   2. The findings are printed in the terminal and logged under style-check
 *   3. After the code is fixed the outcome passes
 *   4. The check is opt-in: an unset config or enabled=false gives a skipped outcome
 *   5. A finding is reported only when its reported line changed: existing findings and an edit inside an
 *      existing long function are ignored; a finding on a new line or a new long function is reported
 *   6. A short function that the agent grew past the limit is reported at its first line
 *   7. Added code lines in a function with blank lines are reported; added blank lines alone are not
 *   8. No per-run eslint config file is left in the tool folder
 *
 * @returns void
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CliPresenter } from '../../src/common/presentation/cli-presenter.service';
import { runStyleCheck } from '../../src/common/style-check/style-check-runner';
import { restoreEnv, withEnv } from '../../src/common/testing/env';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const enabledConfig = { enabled: true };

const assert = (label: string, condition: boolean, detail?: string): void => {
  if (condition) pass(label);
  else fail(label, detail);
};

const LONG_FUNCTION_BODY_LINES = 46;

const longFunctionSource = (): string => {
  const body = Array.from({ length: LONG_FUNCTION_BODY_LINES }, (_, index) => `  total += ${index};`).join('\n');
  return `export const longOne = (): number => {\n  let total = 0;\n${body}\n  return total;\n};\n`;
};

const nestedTernarySource = 'export const pick = (a: boolean, b: boolean) => (a ? (b ? 1 : 2) : 3);\n';

const commitFile = (repoDir: string, file: string): void => {
  execFileSync('git', ['add', file], { cwd: repoDir });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', file], { cwd: repoDir });
};

const createThrowawayRepo = (): string => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-style-smoke-repo-'));
  execFileSync('git', ['init', '-q'], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, 'seed.ts'), 'export const seed = 1;\n');
  commitFile(repoDir, 'seed.ts');
  fs.writeFileSync(path.join(repoDir, 'bad.ts'), longFunctionSource() + nestedTernarySource);
  return repoDir;
};

const readLogs = (wfHome: string): string => {
  const logDir = path.join(wfHome, 'logs');
  if (!fs.existsSync(logDir)) return '';
  return fs.readdirSync(logDir).map(name => fs.readFileSync(path.join(logDir, name), 'utf8')).join('');
};

const assertFindings = (outcome: { status: string; output?: string }, wfHome: string): void => {
  assert('findings fail the wf-style outcome', outcome.status === 'failed', outcome.output);
  assert('nested ternary is reported', outcome.output?.includes('no-nested-ternary') === true, outcome.output);
  assert('long function is reported', outcome.output?.includes('max-lines-per-function') === true, outcome.output);
  const logs = readLogs(wfHome);
  assert('log file has the started event', logs.includes('style-check.started files=1'));
  assert('log file has the completed event', /style-check\.completed findings=[1-9]/.test(logs));
  assert('log file has the nested ternary finding', /style-check\.finding .*no-nested-ternary/.test(logs));
  assert('log file has the long function finding', /style-check\.finding .*max-lines-per-function/.test(logs));
};

const assertFixAndOptIn = async (repoDir: string, wfHome: string, presenter: CliPresenter): Promise<void> => {
  fs.writeFileSync(path.join(repoDir, 'bad.ts'), 'export const fixed = 1;\n');
  const second = await runStyleCheck({ repoDir, config: enabledConfig, presenter });
  assert('fixed code passes', second.status === 'passed', second.output);

  const unset = await runStyleCheck({ repoDir, config: undefined, presenter });
  assert('unset config is skipped', unset.status === 'skipped', unset.output);
  const disabled = await runStyleCheck({ repoDir, config: { enabled: false }, presenter });
  assert('enabled false is skipped', disabled.status === 'skipped', disabled.output);
  assert('opt-in skip is logged', readLogs(wfHome).includes('style-check.skipped reason=not enabled'));
};

const legacyTernary = 'export const legacy = (a: boolean, b: boolean) => (a ? (b ? 1 : 2) : 3);\n';
const addedTernary = 'export const added = (a: boolean, b: boolean) => (a ? (b ? 3 : 4) : 5);\n';

const assertAddedFinding = (added: { status: string; output?: string }): void => {
  assert('finding on a new line fails', added.status === 'failed', added.output);
  assert('only the new finding is reported', added.output?.split('\n').length === 1, added.output);
  assert(
    'the reported finding is the new nested ternary',
    /^legacy\.ts:3 no-nested-ternary /.test(added.output ?? ''),
    added.output,
  );
};

const assertNewLongFunction = async (longPath: string, repoDir: string, presenter: CliPresenter): Promise<void> => {
  const newFunctionFirstLine = fs.readFileSync(longPath, 'utf8').split('\n').length;
  fs.appendFileSync(longPath, longFunctionSource().replace('longOne', 'longTwo'));
  const added = await runStyleCheck({ repoDir, config: enabledConfig, presenter });
  assert('new long function is reported', added.status === 'failed', added.output);
  assert(
    'the finding is at the new function first line',
    added.output?.startsWith(`long.ts:${newFunctionFirstLine} wf/max-lines-per-function `) === true,
    added.output,
  );
};

const assertSpanWideFindings = async (repoDir: string, presenter: CliPresenter): Promise<void> => {
  const longPath = path.join(repoDir, 'long.ts');
  fs.writeFileSync(longPath, longFunctionSource());
  commitFile(repoDir, 'long.ts');

  const lines = fs.readFileSync(longPath, 'utf8').split('\n');
  lines.splice(10, 0, '  total += 1000;');
  fs.writeFileSync(longPath, lines.join('\n'));
  const inner = await runStyleCheck({ repoDir, config: enabledConfig, presenter });
  assert('edit inside an existing long function passes', inner.status === 'passed', inner.output);
  commitFile(repoDir, 'long.ts');
  await assertNewLongFunction(longPath, repoDir, presenter);
};

const SHORT_FUNCTION_BODY_LINES = 26;
const GROWN_BODY_LINES = 20;

const shortFunctionSource = (): string => {
  const body = Array.from({ length: SHORT_FUNCTION_BODY_LINES }, (_, index) => `  total += ${index};`).join('\n');
  return `export const grow = (): number => {\n  let total = 0;\n${body}\n  return total;\n};\n`;
};

const growCommittedFunction = (repoDir: string): void => {
  commitFile(repoDir, 'long.ts');
  const growPath = path.join(repoDir, 'grow.ts');
  fs.writeFileSync(growPath, shortFunctionSource());
  commitFile(repoDir, 'grow.ts');

  const lines = fs.readFileSync(growPath, 'utf8').split('\n');
  const added = Array.from({ length: GROWN_BODY_LINES }, (_, index) => `  total += ${1000 + index};`);
  lines.splice(10, 0, ...added);
  fs.writeFileSync(growPath, lines.join('\n'));
};

const assertGrownFunction = async (repoDir: string, wfHome: string, presenter: CliPresenter): Promise<void> => {
  growCommittedFunction(repoDir);
  const logLengthBefore = readLogs(wfHome).length;
  const grown = await runStyleCheck({ repoDir, config: enabledConfig, presenter });
  assert('a short function grown past the limit fails', grown.status === 'failed', grown.output);
  assert(
    'the finding is at the grown function first line',
    grown.output?.startsWith('grow.ts:1 wf/max-lines-per-function') === true,
    grown.output,
  );
  assert('the completed log line carries findings=1', /style-check\.completed findings=1 /.test(readLogs(wfHome).slice(logLengthBefore)));
};

const SPACED_STATEMENTS = 31;
const SPACED_BLANK_LINES = 10;
const SPACED_GROWTH_LINES = 10;

const spacedFunctionSource = (name: string): string => {
  const statements = Array.from({ length: SPACED_STATEMENTS }, (_, index) => `  total += ${index};`);
  const blanks = Array.from({ length: SPACED_BLANK_LINES }, () => '');
  return `export const ${name} = (): number => {\n  let total = 0;\n${[...statements, ...blanks].join('\n')}\n  return total;\n};\n`;
};

const growSpacedFunction = (repoDir: string, file: string, addedLine: string): void => {
  const filePath = path.join(repoDir, file);
  const lines = fs.readFileSync(filePath, 'utf8').split('\n');
  lines.splice(5, 0, ...Array.from({ length: SPACED_GROWTH_LINES }, () => addedLine));
  fs.writeFileSync(filePath, lines.join('\n'));
};

const commitSpacedFunctions = (repoDir: string): void => {
  commitFile(repoDir, 'grow.ts');
  fs.writeFileSync(path.join(repoDir, 'spaced.ts'), spacedFunctionSource('spaced'));
  fs.writeFileSync(path.join(repoDir, 'padded.ts'), spacedFunctionSource('padded'));
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  commitFile(repoDir, 'spaced.ts');
};

const assertBlankLineAwareGrowth = async (repoDir: string, presenter: CliPresenter): Promise<void> => {
  commitSpacedFunctions(repoDir);
  growSpacedFunction(repoDir, 'spaced.ts', '  total += 1000;');
  const grown = await runStyleCheck({ repoDir, config: enabledConfig, presenter });
  assert('code lines added to a function with blank lines are reported', grown.status === 'failed', grown.output);
  assert(
    'the finding is at the first line of the function',
    grown.output?.startsWith('spaced.ts:1 wf/max-lines-per-function') === true,
    grown.output,
  );
  commitFile(repoDir, 'spaced.ts');

  growSpacedFunction(repoDir, 'padded.ts', '');
  const padded = await runStyleCheck({ repoDir, config: enabledConfig, presenter });
  assert('added blank lines alone raise nothing', padded.status === 'passed', padded.output);
};

const assertOnlyAddedLinesReported = async (
  repoDir: string, wfHome: string, presenter: CliPresenter,
): Promise<void> => {
  const legacyPath = path.join(repoDir, 'legacy.ts');
  fs.writeFileSync(legacyPath, legacyTernary);
  commitFile(repoDir, 'legacy.ts');

  fs.appendFileSync(legacyPath, 'export const harmless = 1;\n');
  const untouched = await runStyleCheck({ repoDir, config: enabledConfig, presenter });
  assert('existing finding in a tracked file is ignored', untouched.status === 'passed', untouched.output);
  assert('ignored finding is counted in the log', readLogs(wfHome).includes('ignoredExisting=1'));

  fs.appendFileSync(legacyPath, addedTernary);
  assertAddedFinding(await runStyleCheck({ repoDir, config: enabledConfig, presenter }));
  commitFile(repoDir, 'legacy.ts');
};

const assertToolFolderIsClean = (wfHome: string): void => {
  const toolDir = path.join(wfHome, 'tools', 'style-check', 'eslint-10.16.0');
  const leftovers = fs.readdirSync(toolDir).filter(name => /^eslint\.config\..*\.mjs$/.test(name));
  assert('no per-run eslint config is left behind', leftovers.length === 0, leftovers.join(', '));
  assert('tool folder carries the install marker', fs.existsSync(path.join(toolDir, '.installed')));
};

const assertScopedFindings = async (repoDir: string, wfHome: string, presenter: CliPresenter): Promise<void> => {
  await assertOnlyAddedLinesReported(repoDir, wfHome, presenter);
  await assertSpanWideFindings(repoDir, presenter);
  await assertGrownFunction(repoDir, wfHome, presenter);
  await assertBlankLineAwareGrowth(repoDir, presenter);
};

const main = async (): Promise<void> => {
  const wfHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-style-smoke-home-'));
  const repoDir = createThrowawayRepo();
  withEnv({ WF_HOME: wfHome });
  const presenter = new CliPresenter();

  assertFindings(await runStyleCheck({ repoDir, config: enabledConfig, presenter }), wfHome);
  await assertFixAndOptIn(repoDir, wfHome, presenter);
  await assertScopedFindings(repoDir, wfHome, presenter);
  assertToolFolderIsClean(wfHome);

  restoreEnv();
  fs.rmSync(repoDir, { recursive: true, force: true });
  fs.rmSync(wfHome, { recursive: true, force: true });
  summarise(counts);
};

main().catch(error => {
  console.error(error);
  process.exit(1);
});
