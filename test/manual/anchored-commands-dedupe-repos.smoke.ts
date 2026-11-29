/**
 * Manual Test: issue:fetch drops repeated -r entries by real path
 *
 * Run: nr test:manual anchored-commands-dedupe-repos.smoke
 *
 * Verifies:
 *   1. `issue:fetch -r api api --dry-run` from the api repo root prints no "Ignoring: api" warning
 *   2. `issue:fetch -r api --dry-run` from the api repo root (cwd injected as the anchor) prints no
 *      "Only the first repository will be used" warning
 *   3. `issue:fetch -r api web --dry-run` from the api repo root still prints "Ignoring: web" and not "Ignoring: api"
 *   4. No run prints an anchor or configuration error
 */
import { createReporter, summarise } from './support/reporter';
import { createAnchoredReposDir, hasDistMain, runAnchoredCli, type AnchoredReposDir } from './support/anchored-command-harness';

const { counts, pass, fail } = createReporter();
const anchorOrConfigErrorPattern = /ConfigurationError|Run from the repo root|not found\. Searched/;
const ignoredWarningPattern = /Only the first repository will be used/;

function check(isOk: boolean, label: string, detail: string): void {
  if (isOk) pass(label);
  else fail(label, detail);
}

function checkDuplicateToken(apiRoot: string, dirs: AnchoredReposDir): void {
  const run = runAnchoredCli(['issue:fetch', 'DEDUPE-1', '-r', 'api', 'api', '--dry-run'], apiRoot, dirs);
  check(run.status === 0, '-r api api: exits 0', run.output);
  check(!/Ignoring: api/.test(run.output), '-r api api: no "Ignoring: api" warning', run.output);
  check(!anchorOrConfigErrorPattern.test(run.output), '-r api api: no anchor or config error', run.output);
}

function checkAnchorListedAgain(apiRoot: string, dirs: AnchoredReposDir): void {
  const run = runAnchoredCli(['issue:fetch', 'DEDUPE-1', '-r', 'api', '--dry-run'], apiRoot, dirs);
  check(run.status === 0, '-r api from api root: exits 0', run.output);
  check(!ignoredWarningPattern.test(run.output), '-r api from api root: no ignored-repos warning', run.output);
  check(!anchorOrConfigErrorPattern.test(run.output), '-r api from api root: no anchor or config error', run.output);
}

function checkDistinctRepoStillWarned(apiRoot: string, dirs: AnchoredReposDir): void {
  const run = runAnchoredCli(['issue:fetch', 'DEDUPE-1', '-r', 'api', 'web', '--dry-run'], apiRoot, dirs);
  check(run.status === 0, '-r api web: exits 0', run.output);
  check(/Ignoring: web/.test(run.output), '-r api web: warns "Ignoring: web"', run.output);
  check(!/Ignoring: api/.test(run.output), '-r api web: does not warn "Ignoring: api"', run.output);
  check(!anchorOrConfigErrorPattern.test(run.output), '-r api web: no anchor or config error', run.output);
}

function runScenarios(dirs: AnchoredReposDir): void {
  const apiRoot = dirs.repoRoot('api');
  checkDuplicateToken(apiRoot, dirs);
  checkAnchorListedAgain(apiRoot, dirs);
  checkDistinctRepoStillWarned(apiRoot, dirs);
}

function main(): void {
  console.log('\n issue:fetch dedupes repeated -r entries\n');
  if (!hasDistMain()) {
    fail('dist/main.js missing; run `nest build` first');
    summarise(counts);
    return;
  }
  const dirs = createAnchoredReposDir(['api', 'web']);
  try {
    runScenarios(dirs);
  } finally {
    dirs.cleanup();
  }
  summarise(counts);
}

main();
