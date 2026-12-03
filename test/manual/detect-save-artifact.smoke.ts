/**
 * Manual Test: issue:plan --detect --save persists the detection report under the anchor repo's wf folder
 *
 * Run: nr test:manual detect-save-artifact.smoke
 *
 * Verifies:
 *   1. --detect pm --save -s exits 0 and prints the saved path $WF_HOME/repo-a/<today>-detect.md
 *   2. the markdown file exists, has a "## pm" heading and a "Package manager: yarn" line
 *   3. the rendered report is not printed to stdout when --save is used
 *   4. -f json writes <today>-detect.json whose only top-level key is "pm", leaving the .md file untouched
 *   5. from another cwd, -r repo-a stores the file under repo-a and never creates a repo-b folder
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  createAnchoredReposDir, createChecker, gitInit, hasLine, runAnchoredCli, runMain, todayStamp, writeFile,
  type AnchoredReposDir,
} from './support/detect-cli-harness';
import { summarise } from './support/reporter';

const { counts, check } = createChecker();

const seedRepos = (dirs: AnchoredReposDir): void => {
  writeFile(path.join(dirs.repoRoot('repo-a'), 'package.json'), JSON.stringify({ name: 'repo-a', scripts: { test: 'jest' } }));
  writeFile(path.join(dirs.repoRoot('repo-a'), 'yarn.lock'));
  writeFile(path.join(dirs.repoRoot('repo-b'), 'package.json'), JSON.stringify({ name: 'repo-b' }));
  gitInit(dirs.repoRoot('repo-a'));
  gitInit(dirs.repoRoot('repo-b'));
};

const savedPath = (dirs: AnchoredReposDir, extension: string): string =>
  path.join(dirs.wfHome, 'repo-a', `${todayStamp()}-detect.${extension}`);

const checkMarkdownSave = (dirs: AnchoredReposDir): string => {
  const run = runAnchoredCli(['issue:plan', '--detect', 'pm', '--save', '-s'], dirs.repoRoot('repo-a'), dirs);
  const file = savedPath(dirs, 'md');
  const markdown = fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : '';
  check(run.status === 0, 'save run exits 0', run.output);
  check(hasLine(run.stdout, file), `stdout prints ${file}`, run.output);
  check(markdown.includes('## pm') && markdown.includes('Package manager: yarn'), 'markdown file holds the pm section', markdown);
  check(!run.stdout.includes('## pm'), 'rendered report is not printed to stdout', run.stdout);
  return markdown;
};

const checkJsonSave = (dirs: AnchoredReposDir, markdown: string): void => {
  const run = runAnchoredCli(['issue:plan', '--detect', 'pm', '--save', '-f', 'json', '-s'], dirs.repoRoot('repo-a'), dirs);
  const file = savedPath(dirs, 'json');
  const parsed = fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, unknown>) : {};
  check(run.status === 0 && Object.keys(parsed).join(',') === 'pm', 'json file holds only the pm key', run.output);
  check(fs.readFileSync(savedPath(dirs, 'md'), 'utf-8') === markdown, 'markdown file is untouched by the json run');
};

const checkAnchoredSave = (dirs: AnchoredReposDir): void => {
  fs.rmSync(savedPath(dirs, 'md'));
  const run = runAnchoredCli(['issue:plan', '--detect', 'pm', '--save', '-s', '-r', 'repo-a'], dirs.outsideDir, dirs);
  check(run.status === 0 && fs.existsSync(savedPath(dirs, 'md')), '-r repo-a from another cwd stores under repo-a', run.output);
  check(!fs.existsSync(path.join(dirs.wfHome, 'repo-b')), 'no repo-b folder is created in wf home');
};

const main = (): void => {
  console.log('\n issue:plan --detect --save\n');
  const dirs = createAnchoredReposDir(['repo-a', 'repo-b']);
  try {
    seedRepos(dirs);
    const markdown = checkMarkdownSave(dirs);
    checkJsonSave(dirs, markdown);
    checkAnchoredSave(dirs);
  } finally {
    dirs.cleanup();
  }
  summarise(counts);
};

runMain(main);
