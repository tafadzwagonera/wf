/**
 * Manual Test: issue:plan --detect rejects conflicting or unusable output options before running detectors
 *
 * Run: nr test:manual detect-output-validation.smoke
 *
 * Verifies:
 *   1. --save with -o exits non-zero with "--save cannot be used together with --output"
 *   2. -o <existing directory> exits non-zero with "is a directory"
 *   3. -o "" exits non-zero with "non-empty file path"
 *   4. -o <path under a regular file> exits non-zero with "is not a directory"
 *   5. --save without --detect exits non-zero with "--save requires --detect"
 *   6. none of the failing runs wrote a detect file
 *   7. a valid -o nested path exits 0, creates the file with "## pm", and leaves wf home without a detect file
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  createAnchoredReposDir, createChecker, gitInit, listFiles, runAnchoredCli, runMain, writeFile,
  type AnchoredReposDir,
} from './support/detect-cli-harness';
import { summarise } from './support/reporter';

const { counts, check } = createChecker();

type FailingCase = [label: string, args: string[], fragment: string];

const failingCases = (dirs: AnchoredReposDir, plainFile: string): FailingCase[] => [
  ['--save with -o', ['--detect', 'pm', '--save', '-o', path.join(dirs.outsideDir, 'x.md'), '-s'], '--save cannot be used together with --output'],
  ['-o a directory', ['--detect', 'pm', '-o', dirs.wfHome, '-s'], 'is a directory'],
  ['-o empty path', ['--detect', 'pm', '-o', '', '-s'], 'non-empty file path'],
  ['-o under a file', ['--detect', 'pm', '-o', path.join(plainFile, 'out.md'), '-s'], 'is not a directory'],
  ['--save without --detect', ['-a', 'fix', '-k', 'PROJ-1', '--save', '-s'], '--save requires --detect'],
];

const checkFailingRuns = (dirs: AnchoredReposDir, plainFile: string): void => {
  for (const [label, args, fragment] of failingCases(dirs, plainFile)) {
    const run = runAnchoredCli(['issue:plan', ...args], dirs.repoRoot('repo-a'), dirs);
    check(run.status !== 0 && run.output.includes(fragment), `${label}: fails with "${fragment}"`, `status=${run.status}\n${run.output}`);
  }
  const stray = listFiles(dirs.wfHome).filter(file => /-detect\./.test(file));
  check(stray.length === 0 && !fs.existsSync(path.join(dirs.outsideDir, 'x.md')), 'failing runs wrote no detect file', stray.join(', '));
};

const checkValidOverride = (dirs: AnchoredReposDir): void => {
  const nested = path.join(dirs.outsideDir, 'nested', 'deep', 'out.md');
  const run = runAnchoredCli(['issue:plan', '--detect', 'pm', '-o', nested, '-s'], dirs.repoRoot('repo-a'), dirs);
  check(run.status === 0 && fs.existsSync(nested) && fs.readFileSync(nested, 'utf-8').includes('## pm'), 'valid -o nested path is written', run.output);
  check(listFiles(dirs.wfHome).every(file => !/-detect\./.test(file)), 'valid -o run leaves wf home without a detect file');
};

const main = (): void => {
  console.log('\n issue:plan --detect output validation\n');
  const dirs = createAnchoredReposDir(['repo-a']);
  try {
    writeFile(path.join(dirs.repoRoot('repo-a'), 'package.json'), JSON.stringify({ name: 'repo-a' }));
    gitInit(dirs.repoRoot('repo-a'));
    const plainFile = path.join(dirs.outsideDir, 'plain.txt');
    writeFile(plainFile, 'x');
    checkFailingRuns(dirs, plainFile);
    checkValidOverride(dirs);
  } finally {
    dirs.cleanup();
  }
  summarise(counts);
};

runMain(main);
