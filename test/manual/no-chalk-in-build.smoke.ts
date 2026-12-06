/**
 * Manual Test: the built CLI no longer loads or depends on chalk
 *
 * Run (after `yarn build`): nr test:manual no-chalk-in-build.smoke
 *
 * Verifies:
 *   1. package.json lists no `chalk` in dependencies or devDependencies.
 *   2. No dist/**\/*.js file requires or imports chalk.
 *   3. `node -r <preload> dist/main.js --help`, where the preload makes `require('chalk')` from any dist/ file
 *      throw, exits 0 and prints `Usage: wf <command> [options]`. Third-party packages (inquirer, ora) still
 *      load chalk as their own dependency, so only requests from wf's compiled code are blocked.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { colors } from './support/colors';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const REPO_ROOT = path.join(__dirname, '../..');
const DIST_DIR = path.join(REPO_ROOT, 'dist');
const DIST_MAIN_PATH = path.join(DIST_DIR, 'main.js');
const USAGE_LINE = 'Usage: wf <command> [options]';
const chalkImportPatterns = ['require("chalk")', 'from "chalk"', 'require(\'chalk\')', 'from \'chalk\''];
const blockChalkPreload = `
const Module = require('node:module');
const originalLoad = Module._load;
Module._load = function (request, parent, ...rest) {
  const fromDist = (parent?.filename ?? '').startsWith(process.env.WF_SMOKE_DIST_DIR);
  if (request === 'chalk' && fromDist) throw new Error('chalk required from ' + parent.filename);
  return originalLoad.call(this, request, parent, ...rest);
};
`;

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const listJsFiles = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const entryPath = path.join(dir, entry.name);
    if (entry.isDirectory()) return listJsFiles(entryPath);
    return entry.name.endsWith('.js') ? [entryPath] : [];
  });

const verifyPackageJson = (): void => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf-8')) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  assert('package.json dependencies has no chalk', !('chalk' in (pkg.dependencies ?? {})));
  assert('package.json devDependencies has no chalk', !('chalk' in (pkg.devDependencies ?? {})));
};

const verifyDistHasNoChalkImport = (): void => {
  const offenders = listJsFiles(DIST_DIR)
    .filter(file => chalkImportPatterns.some(pattern => fs.readFileSync(file, 'utf-8').includes(pattern)))
    .map(file => path.relative(REPO_ROOT, file));
  assert('no dist JS file requires or imports chalk', offenders.length === 0, offenders.join(', '));
};

const runHelpWithPreload = (preloadPath: string): SpawnSyncReturns<string> =>
  spawnSync('node', ['-r', preloadPath, DIST_MAIN_PATH, '--help'], {
    cwd: os.tmpdir(), env: { ...process.env, NO_COLOR: '1', WF_SMOKE_DIST_DIR: `${DIST_DIR}${path.sep}` }, encoding: 'utf-8',
  });

const verifyHelpRunsWithChalkBlocked = (): void => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-no-chalk-'));
  try {
    const preloadPath = path.join(tempDir, 'block-chalk.js');
    fs.writeFileSync(preloadPath, blockChalkPreload);
    const result = runHelpWithPreload(preloadPath);
    const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
    assert('--help exits 0 with chalk blocked for dist/ code', result.status === 0, `exit ${result.status}: ${output.slice(0, 300)}`);
    assert(`--help prints "${USAGE_LINE}" with chalk blocked for dist/ code`, (result.stdout ?? '').includes(USAGE_LINE));
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
};

const verifyNoChalk = (): void => {
  verifyPackageJson();
  verifyDistHasNoChalkImport();
  verifyHelpRunsWithChalkBlocked();
  summarise(counts);
};

const failMissingDist = (): never => {
  fail('dist/main.js must exist', 'Run `yarn build` first.');
  return process.exit(1);
};

const main = (): void => {
  console.log(colors.bold(colors.cyan('\n  No chalk in build — smoke test\n')));
  const run = fs.existsSync(DIST_MAIN_PATH) ? verifyNoChalk : failMissingDist;
  run();
};

main();
