import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { correlatePlans, detectPriorPlans } from '../../src/common/utils/detect-prior-plans';
import { restoreEnv, withEnv } from '../../src/common/testing/env';
import { createReporter, summarise } from './support/reporter';

const REPO_NAME = 'wf-2026-12-04-abc';
const PLAN_FILENAME = '2026-12-04-f97e9f85-feature-plan.json';
const DELETED_PATH = 'src/commands/issue-plan.command.ts';
const COMMITTED_CONTENT = 'export const committedBeforeTheMove = true;\n';
const TICKET_CONTENT = `Move the command in ${DELETED_PATH}`;

const { counts, pass, fail } = createReporter();
const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const git = (repoDir: string, args: string[]): void => {
  execFileSync('git', args, { cwd: repoDir, stdio: 'ignore' });
};

const createRepoWithDeletedFile = (repoDir: string): void => {
  fs.mkdirSync(path.join(repoDir, path.dirname(DELETED_PATH)), { recursive: true });
  fs.writeFileSync(path.join(repoDir, DELETED_PATH), COMMITTED_CONTENT);
  git(repoDir, ['init', '-q']);
  git(repoDir, ['add', '.']);
  git(repoDir, ['-c', 'user.name=wf', '-c', 'user.email=wf@example.com', 'commit', '-q', '-m', 'seed']);
  fs.rmSync(path.join(repoDir, DELETED_PATH));
};

const writePriorPlan = (wfHome: string): void => {
  const planDir = path.join(wfHome, REPO_NAME);
  fs.mkdirSync(planDir, { recursive: true });
  fs.writeFileSync(path.join(planDir, PLAN_FILENAME), JSON.stringify({
    action: 'feature',
    summary: 'Move the issue plan command',
    steps: [{ description: 'Move the command file' }],
    affectedFiles: [{ filePath: `${REPO_NAME}/${DELETED_PATH}`, status: 'found' }],
  }));
};

const assertCorrelation = (repoDir: string): void => {
  const match = correlatePlans(TICKET_CONTENT, detectPriorPlans(REPO_NAME), repoDir).matches[0];
  const snippet = match?.sourceSnippets.find(entry => entry.filePath === DELETED_PATH);
  assert('the prior plan is correlated', Boolean(match));
  assert('the deleted file is absent from disk', !fs.existsSync(path.join(repoDir, DELETED_PATH)));
  assert('the snippet holds the committed content', snippet?.content === COMMITTED_CONTENT, snippet?.content);
  assert('the deleted file is not listed as unreadable', (match?.unreadablePaths ?? []).length === 0);
};

const runScenario = (repoDir: string, wfHome: string): void => {
  createRepoWithDeletedFile(repoDir);
  writePriorPlan(wfHome);
  assertCorrelation(repoDir);
};

const main = (): void => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-prior-plan-head-'));
  const repoDir = path.join(tmpDir, REPO_NAME);
  const wfHome = path.join(tmpDir, 'wf-home');
  fs.mkdirSync(repoDir);
  withEnv({ WF_HOME: wfHome });
  try {
    runScenario(repoDir, wfHome);
  } finally {
    restoreEnv();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  summarise(counts);
};

main();
