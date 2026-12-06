import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  correlatePlans,
  detectPriorPlans,
  formatPlanCorrelationReport,
} from '../../src/common/utils/detect-prior-plans';
import { restoreEnv, withEnv } from '../../src/common/testing/env';
import { createReporter, summarise } from './support/reporter';

const REAL_REPO_DIR = path.resolve(__dirname, '../..');
const WORKTREE_PREFIX = path.basename(REAL_REPO_DIR);
const PLAN_REPO_NAME = 'wf';
const PLAN_FILENAME = '2026-12-04-f97e9f85-feature-plan.json';
const SOURCE_PATH = 'src/common/types/config.schema.ts';
const MISSING_PATH = 'src/common/types/does-not-exist.ts';
const TICKET_CONTENT = `Extend ConfigService schema in ${SOURCE_PATH}`;

const { counts, pass, fail } = createReporter();
const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const writePriorPlan = (wfHome: string): void => {
  const planDir = path.join(wfHome, PLAN_REPO_NAME);
  fs.mkdirSync(planDir, { recursive: true });
  fs.writeFileSync(path.join(planDir, PLAN_FILENAME), JSON.stringify({
    action: 'feature',
    summary: 'Extend ConfigService schema',
    steps: [{ description: 'Edit the config schema' }],
    affectedFiles: [
      { filePath: `${WORKTREE_PREFIX}/${MISSING_PATH}`, status: 'found' },
      { filePath: `${WORKTREE_PREFIX}/${SOURCE_PATH}`, status: 'found' },
    ],
  }));
};

const assertCorrelation = (): void => {
  const priorPlans = detectPriorPlans(PLAN_REPO_NAME);
  const planCorrelation = correlatePlans(TICKET_CONTENT, priorPlans, REAL_REPO_DIR);
  const match = planCorrelation.matches[0];
  const snippet = match?.sourceSnippets.find(entry => entry.filePath === SOURCE_PATH);
  const unreadable = match?.unreadablePaths ?? [];
  assert('the prefixed prior plan is correlated', planCorrelation.matches.length === 1);
  assert('the first match has a snippet with the repo-relative path', Boolean(snippet));
  assert('the snippet has content', (snippet?.content.length ?? 0) > 0);
  assert('the missing file is listed as unreadable', unreadable.includes(`${WORKTREE_PREFIX}/${MISSING_PATH}`));
  const reportText = formatPlanCorrelationReport(planCorrelation).join('\n');
  assert('the report names the unreadable path', reportText.includes(MISSING_PATH));
};

const main = (): void => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-prior-plan-prefix-'));
  const wfHome = path.join(tmpDir, 'wf-home');
  withEnv({ WF_HOME: wfHome });
  try {
    writePriorPlan(wfHome);
    assertCorrelation();
  } finally {
    restoreEnv();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  summarise(counts);
};

main();
