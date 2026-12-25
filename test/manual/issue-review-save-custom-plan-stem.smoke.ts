/**
 * Manual smoke test: issue:review --save <stem> -f <format> names the artifact after the custom plan stem
 *
 * Run: nr test:manual issue-review-save-custom-plan-stem.smoke
 *
 * Verifies:
 *   1. Each of json, md, yaml and yml exits 0 and prints the saved path
 *   2. The file is $WF_HOME/<repo>/<YYYY-MM-DD>-my-plan-review.<format>
 *   3. json parses as JSON, yaml and yml parse as YAML, md contains the summary
 *   4. `--save docs/my-plan.md` produces <date>-my-plan-review.md
 *   5. `--save my-plan -f bogus` prints `Invalid format: bogus` and saves nothing
 *      (option validation errors exit 0 across wf commands, so the exit code is not asserted)
 *   6. None of these runs writes a *-local-review.* file
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as YAML from 'yaml';
import {
  cleanupReviewHarness, runReviewCli, setupReviewHarness, type ReviewHarness,
} from './support/review-cli-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const REVIEW_SUMMARY = 'Fake review summary: no blocking issues found.';
const formats = ['json', 'md', 'yaml', 'yml'] as const;
const todayInUtc = (): string => new Date().toISOString().slice(0, 10);

const findSavedPath = (output: string, extension: string): string | undefined =>
  output.split('\n').map(line => line.trim()).find(line => path.isAbsolute(line) && line.endsWith(`.${extension}`));

const parsesAs = (format: (typeof formats)[number], content: string): boolean => {
  if (format === 'md') return content.includes(REVIEW_SUMMARY);
  try {
    if (format === 'json') JSON.parse(content);
    else YAML.parse(content);
    return true;
  } catch {
    return false;
  }
};

const checkFormat = (harness: ReviewHarness, artifactDir: string, format: (typeof formats)[number]): void => {
  const dateBefore = todayInUtc();
  const { exitCode, output } = runReviewCli(
    harness, ['-r', harness.repoDir, '--save', 'my-plan', '-f', format, '-s', '--skip-verification']
  );
  const expected = path.join(artifactDir, `${dateBefore}-my-plan-review.${format}`);
  const savedPath = findSavedPath(output, format);
  if (exitCode === 0 && savedPath === expected) pass(`${format}: saved to ${path.basename(expected)}`);
  else if (exitCode === 0 && dateBefore !== todayInUtc()) pass(`${format}: run straddled midnight UTC, date check skipped`);
  else fail(`${format}: should save to ${expected}`, output);
  const content = savedPath && fs.existsSync(savedPath) ? fs.readFileSync(savedPath, 'utf-8') : '';
  if (parsesAs(format, content)) pass(`${format}: content is valid ${format}`);
  else fail(`${format}: content should be valid ${format}`, content.slice(0, 300));
};

const checkPathStyleStem = (harness: ReviewHarness, artifactDir: string): void => {
  const { exitCode, output } = runReviewCli(
    harness, ['-r', harness.repoDir, '--save', 'docs/my-plan.md', '-s', '--skip-verification']
  );
  const savedPath = findSavedPath(output, 'md');
  const matches = savedPath !== undefined
    && path.dirname(savedPath) === artifactDir
    && /^\d{4}-\d{2}-\d{2}-my-plan-review\.md$/.test(path.basename(savedPath));
  if (exitCode === 0 && matches) pass('`--save docs/my-plan.md` produces <date>-my-plan-review.md');
  else fail('`--save docs/my-plan.md` should produce <date>-my-plan-review.md', output);
};

const checkInvalidFormat = (harness: ReviewHarness, artifactDir: string): void => {
  const filesBefore = fs.readdirSync(artifactDir).length;
  const { output } = runReviewCli(
    harness, ['-r', harness.repoDir, '--save', 'my-plan', '-f', 'bogus', '-s', '--skip-verification']
  );
  const savedNothing = fs.readdirSync(artifactDir).length === filesBefore;
  if (output.includes('Invalid format: bogus') && savedNothing) pass('an invalid format is rejected and saves nothing');
  else fail('an invalid format should print `Invalid format: bogus` and save nothing', output);
};

const checkNoLocalReviewFile = (artifactDir: string): void => {
  const leaked = fs.readdirSync(artifactDir).filter(name => name.includes('-local-review.'));
  if (leaked.length === 0) pass('no local-review file was written');
  else fail('no local-review file should be written', leaked.join(', '));
};

async function main(): Promise<void> {
  const harness = setupReviewHarness('wf-save-stem-', {
    summary: REVIEW_SUMMARY, issues: [], suggestions: [], approved: true,
  });
  try {
    const artifactDir = path.join(harness.homeDir, '.wf', path.basename(harness.repoDir));
    for (const format of formats) checkFormat(harness, artifactDir, format);
    checkPathStyleStem(harness, artifactDir);
    checkInvalidFormat(harness, artifactDir);
    checkNoLocalReviewFile(artifactDir);
  } finally {
    cleanupReviewHarness(harness);
  }
  summarise(counts);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
