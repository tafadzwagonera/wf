import * as fs from 'node:fs';
import * as path from 'node:path';
import { seedPlanArtifact } from './plan-artifact-seed';
import { setupPlanHarness, type PlanHarness, type PlanRunResult } from './plan-cli-harness';
import {
  addWorktreeBesideRepo, priorPlan, removeWorktreeBesideRepo, runIssueToPlanFromWorktree, SOURCE_REPO_NAME,
  sourceContent, WORKTREE_NAME, worktreeDirOf,
} from './plan-worktree-scenario';

export { WORKTREE_NAME };

const generatedPlan = {
  action: 'fix',
  summary: 'Smoke plan',
  steps: [`Add a note to ${WORKTREE_NAME}/src/a.ts.`],
  estimatedComplexity: 'low',
  affectedFiles: [{ filePath: `${WORKTREE_NAME}/src/a.ts`, status: 'found' }],
  affectedRepositories: [WORKTREE_NAME],
  risks: [],
};

export type SuffixScenario = {
  worktreeFiles: Record<string, string>;
  priorPlanPaths: string[];
};

export type SuffixRun = PlanRunResult & { harness: PlanHarness; logText: string };

const writeWorktreeFiles = (harness: PlanHarness, files: Record<string, string>): void => {
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(worktreeDirOf(harness), file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, 'utf-8');
  }
};

const seedPriorPlan = (harness: PlanHarness, paths: string[]): void => {
  seedPlanArtifact({
    artifactDir: path.join(harness.homeDir, '.wf', SOURCE_REPO_NAME, 'jira'),
    sourceName: 'AUTH-1',
    action: 'fix',
    plan: { ...priorPlan, affectedFiles: [...priorPlan.affectedFiles, ...paths] },
  });
};

export const readWfLogs = (harness: PlanHarness): string => {
  const logDir = path.join(harness.homeDir, '.wf', 'logs');
  return fs.readdirSync(logDir).map(name => fs.readFileSync(path.join(logDir, name), 'utf-8')).join('\n');
};

export const runSuffixScenario = (scenario: SuffixScenario, check: (run: SuffixRun) => void): void => {
  const harness = setupPlanHarness('wf-prior-plan-suffix-', generatedPlan, { 'source.md': sourceContent });
  try {
    addWorktreeBesideRepo(harness);
    writeWorktreeFiles(harness, { 'src/auth/middleware.ts': 'export const middleware = 1;\n', ...scenario.worktreeFiles });
    seedPriorPlan(harness, scenario.priorPlanPaths);
    const result = runIssueToPlanFromWorktree(harness);
    check({ ...result, harness, logText: readWfLogs(harness) });
    removeWorktreeBesideRepo(harness);
  } finally {
    fs.rmSync(harness.tempRoot, { recursive: true, force: true });
  }
};
