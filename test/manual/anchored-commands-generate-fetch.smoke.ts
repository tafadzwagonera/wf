/**
 * Manual Test: issue:generate and issue:fetch go through the anchor-repo step
 *
 * Run: nr test:manual anchored-commands-generate-fetch.smoke
 *
 * Verifies:
 *   1. Inside a WF_REPOS_DIR child with no -r, both commands run without an anchor or config error
 *   2. From a directory nested below that child, both commands exit non-zero with repo root guidance
 *   3. Outside any repos dir, non-TTY, with -r api, both print the first -r repo anchor warning on stderr
 *   4. Both --help outputs say -r is optional inside a repos dir where cwd is the anchor
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createReporter, summarise } from './support/reporter';
import { createAnchoredReposDir, hasDistMain, runAnchoredCli, type AnchoredReposDir } from './support/anchored-command-harness';

const { counts, pass, fail } = createReporter();
const anchorOrConfigErrorPattern = /ConfigurationError|Run from the repo root|anchor repository|not found\. Searched/;
const outsideWarningPattern = /using 'api' \(first -r repo\) as the anchor repository/;
const helpSentence = 'Optional inside a repos dir where cwd is the anchor';

function check(isOk: boolean, label: string, detail: string): void {
  if (isOk) pass(label);
  else fail(label, detail);
}

function commandArgs(sourceFile: string): Array<{ label: string; args: string[] }> {
  return [
    { label: 'issue:fetch', args: ['issue:fetch', 'ANCHOR-1', '--dry-run'] },
    { label: 'issue:generate', args: ['issue:generate', sourceFile, '--dry-run'] },
  ];
}

function checkInsideWithoutRepos(dirs: AnchoredReposDir, sourceFile: string): void {
  for (const { label, args } of commandArgs(sourceFile)) {
    const run = runAnchoredCli(args, dirs.repoRoot('wf'), dirs);
    check(run.status === 0, `inside repos dir without -r: ${label} exits 0`, run.output);
    check(!anchorOrConfigErrorPattern.test(run.output), `inside repos dir without -r: ${label} has no anchor or config error`, run.output);
  }
}

function checkNestedDirectory(dirs: AnchoredReposDir, sourceFile: string): void {
  const nestedDir = path.join(dirs.repoRoot('wf'), 'src');
  fs.mkdirSync(nestedDir, { recursive: true });
  for (const { label, args } of commandArgs(sourceFile)) {
    const run = runAnchoredCli(args, nestedDir, dirs);
    const isRejected = run.status !== null && run.status !== 0 && run.stderr.includes('Run from the repo root');
    check(isRejected, `nested dir: ${label} exits non-zero with repo root guidance`, `status=${run.status}\n${run.output}`);
  }
}

function checkOutsideNonInteractive(dirs: AnchoredReposDir, sourceFile: string): void {
  for (const { label, args } of commandArgs(sourceFile)) {
    const run = runAnchoredCli([...args, '-r', 'api'], dirs.outsideDir, dirs);
    check(run.status === 0, `outside non-TTY with -r api: ${label} exits 0`, run.output);
    check(outsideWarningPattern.test(run.stderr), `outside non-TTY with -r api: ${label} warns on stderr`, run.stderr);
  }
}

function checkHelpText(dirs: AnchoredReposDir): void {
  for (const command of ['issue:fetch', 'issue:generate']) {
    const run = runAnchoredCli([command, '--help'], dirs.outsideDir, dirs);
    const flattened = run.stdout.replaceAll(/\s+/g, ' ');
    check(flattened.includes(helpSentence), `${command} --help: -r says it is optional inside a repos dir`, run.stdout.slice(0, 600));
  }
}

function runScenarios(dirs: AnchoredReposDir): void {
  const sourceFile = path.join(dirs.repoRoot('wf'), 'source.md');
  fs.writeFileSync(sourceFile, '# Add a thing\n\nDo the thing.\n');
  checkInsideWithoutRepos(dirs, sourceFile);
  checkNestedDirectory(dirs, sourceFile);
  checkOutsideNonInteractive(dirs, sourceFile);
  checkHelpText(dirs);
}

function main(): void {
  console.log('\n issue:generate and issue:fetch are anchored commands\n');
  if (!hasDistMain()) {
    fail('dist/main.js missing; run `nest build` first');
    summarise(counts);
    return;
  }
  const dirs = createAnchoredReposDir(['wf', 'api']);
  try {
    runScenarios(dirs);
  } finally {
    dirs.cleanup();
  }
  summarise(counts);
}

main();
