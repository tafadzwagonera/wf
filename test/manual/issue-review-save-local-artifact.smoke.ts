/**
 * Manual smoke test: issue:review --save writes a local review to the repo artifact directory
 *
 * Run: nr test:manual issue-review-save-local-artifact.smoke
 *
 * Verifies:
 *   1. `issue:review --save -s` exits 0 and prints the saved absolute path
 *   2. The path is inside $WF_HOME/<repo-basename>/ and is named
 *      <YYYY-MM-DDTHHmmssZ>-local-review.md
 *   3. The file contains the fake review summary
 *   4. `--save -f json` writes a ...-local-review.json file that JSON.parse accepts
 *   5. A run without --save writes no *-local-review.* file
 *   6. No *-local-review.* file appears under the repo
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  cleanupReviewHarness, runReviewCli, setupReviewHarness, type ReviewHarness,
} from './support/review-cli-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const REVIEW_SUMMARY = 'Fake review summary: no blocking issues found.';
const localReviewName = /^\d{4}-\d{2}-\d{2}T\d{6}Z-local-review\.(md|json)$/;
const minSecondsBetweenRunsInMs = 1100;

const listLocalReviews = (dir: string): string[] =>
  fs.existsSync(dir) ? fs.readdirSync(dir).filter(name => name.includes('-local-review.')) : [];

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

const findSavedPath = (output: string, extension: string): string | undefined =>
  output.split('\n').map(line => line.trim()).find(line => path.isAbsolute(line) && line.endsWith(`.${extension}`));

const checkMarkdownSave = (harness: ReviewHarness, artifactDir: string): void => {
  const { exitCode, output } = runReviewCli(harness, ['-r', harness.repoDir, '--save', '-s', '--skip-verification']);
  if (exitCode === 0) pass('--save run exits 0');
  else fail('--save run should exit 0', output);
  const savedPath = findSavedPath(output, 'md');
  if (savedPath && path.dirname(savedPath) === artifactDir && localReviewName.test(path.basename(savedPath))) {
    pass(`saved path is ${path.basename(savedPath)} inside the repo artifact directory`);
  } else fail('saved path should be <timestamp>Z-local-review.md in the artifact directory', output);
  const content = savedPath && fs.existsSync(savedPath) ? fs.readFileSync(savedPath, 'utf-8') : '';
  if (content.includes(REVIEW_SUMMARY)) pass('saved file contains the fake review summary');
  else fail('saved file should contain the fake review summary', content.slice(0, 300));
};

const checkJsonSave = (harness: ReviewHarness, artifactDir: string): void => {
  const { output } = runReviewCli(harness, ['-r', harness.repoDir, '--save', '-f', 'json', '-s', '--skip-verification']);
  const savedPath = findSavedPath(output, 'json');
  if (!savedPath || path.dirname(savedPath) !== artifactDir) {
    fail('--save -f json should write a .json file in the artifact directory', output);
    return;
  }
  try {
    JSON.parse(fs.readFileSync(savedPath, 'utf-8'));
    pass('--save -f json writes parseable JSON');
  } catch (error) {
    fail('--save -f json file should parse as JSON', String(error));
  }
};

const checkNoSaveWithoutFlag = (harness: ReviewHarness, artifactDir: string): void => {
  fs.rmSync(artifactDir, { recursive: true, force: true });
  runReviewCli(harness, ['-r', harness.repoDir, '-s', '--skip-verification']);
  const leaked = listLocalReviews(artifactDir);
  if (leaked.length === 0) pass('a run without --save writes no local-review file');
  else fail('a run without --save should write no local-review file', leaked.join(', '));
  const inRepo = listLocalReviews(harness.repoDir);
  if (inRepo.length === 0) pass('no local-review file appears under the repo');
  else fail('no local-review file should appear under the repo', inRepo.join(', '));
};

async function main(): Promise<void> {
  const harness = setupReviewHarness('wf-save-local-', {
    summary: REVIEW_SUMMARY, issues: [], suggestions: [], approved: true,
  });
  try {
    const artifactDir = path.join(harness.homeDir, '.wf', path.basename(harness.repoDir));
    checkMarkdownSave(harness, artifactDir);
    await sleep(minSecondsBetweenRunsInMs);
    checkJsonSave(harness, artifactDir);
    checkNoSaveWithoutFlag(harness, artifactDir);
  } finally {
    cleanupReviewHarness(harness);
  }
  summarise(counts);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
