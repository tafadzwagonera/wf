/**
 * Manual Test: issue:plan --detect is read-only, needs no --action, and never contacts the tracker
 *
 * Run: nr test:manual detect-read-only.smoke
 *
 * Verifies:
 *   1. --detect alone exits 0 and prints the pm, repo-conventions, test-infra, prior-plans and ui sections
 *   2. --detect ui without -k or -c exits 0 and says ticket text is needed
 *   3. --detect bogus exits non-zero and lists the valid kinds
 *   4. no plan or ticket artifact appears in wf home
 *   5. no connection error for the unreachable tracker (127.0.0.1:1) appears in any output
 */
import * as path from 'node:path';
import {
  createAnchoredReposDir, createChecker, gitInit, listFiles, runAnchoredCli, runMain, writeFile,
  type AnchoredCliRun, type AnchoredReposDir,
} from './support/detect-cli-harness';
import { summarise } from './support/reporter';

const { counts, check } = createChecker();

const trackerConfig = `module.exports = {
  tracker: 'jira',
  ai: [{ provider: 'openai', model: 'x', apiKey: 'k' }],
  atlassian: { baseUrl: 'http://127.0.0.1:1', email: 'dev@example.com', apiToken: 'x' },
};
`;

const detect = (dirs: AnchoredReposDir, args: string[]): AnchoredCliRun =>
  runAnchoredCli(['issue:plan', ...args], dirs.repoRoot('repo-a'), dirs);

const checkRuns = (dirs: AnchoredReposDir): AnchoredCliRun[] => {
  const sections = ['## pm', '## repo-conventions', '## test-infra', '## prior-plans', '## ui'];
  const all = detect(dirs, ['--detect']);
  const ui = detect(dirs, ['--detect', 'ui', '-s']);
  const bogus = detect(dirs, ['--detect', 'bogus', '-s']);
  check(all.status === 0 && sections.every(s => all.stdout.includes(s)), '--detect alone prints every section', all.output);
  check(ui.status === 0 && ui.output.includes('ticket text is needed for ui detection'), 'ui without -k or -c says ticket text is needed', ui.output);
  check(
    bogus.status !== 0 && bogus.output.includes('Unknown detect kind: bogus') && bogus.output.includes('prior-plans, repo-conventions, pm, test-infra, ui'),
    'unknown kind fails and lists the valid kinds', bogus.output,
  );
  return [all, ui, bogus];
};

const checkSideEffects = (dirs: AnchoredReposDir, before: Set<string>, runs: AnchoredCliRun[]): void => {
  const created = listFiles(dirs.wfHome).filter(file => !before.has(file) && /(-plan\.|\.md$)/.test(file));
  check(created.length === 0, 'no plan or ticket artifact is written to wf home', created.join(', '));
  const outputs = runs.map(run => run.output).join('\n');
  check(!/ECONNREFUSED|127\.0\.0\.1:1/.test(outputs), 'no connection error for the unreachable tracker', outputs);
};

const seedRepo = (repoA: string): void => {
  writeFile(path.join(repoA, 'package.json'), JSON.stringify({ name: 'repo-a', scripts: { test: 'jest' } }));
  writeFile(path.join(repoA, 'wf.config.js'), trackerConfig);
  gitInit(repoA);
};

const main = (): void => {
  console.log('\n issue:plan --detect is read-only\n');
  const dirs = createAnchoredReposDir(['repo-a']);
  try {
    seedRepo(dirs.repoRoot('repo-a'));
    const before = new Set(listFiles(dirs.wfHome));
    checkSideEffects(dirs, before, checkRuns(dirs));
  } finally {
    dirs.cleanup();
  }
  summarise(counts);
};

runMain(main);
