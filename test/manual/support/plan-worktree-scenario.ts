import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { seedPlanArtifact } from './plan-artifact-seed';
import { runWfCliWith, type PlanHarness, type PlanRunResult } from './plan-cli-harness';

export const SOURCE_REPO_NAME = 'repo';
export const WORKTREE_NAME = 'repo-feature';

export const sourceContent
  = 'Fix AuthService: session token validation fails in src/auth/middleware.ts, surfacing ECONNREFUSED under load.';

export const priorPlan = {
  action: 'fix',
  summary: 'Fix AuthService session handling',
  steps: [{ description: 'Patch src/auth/middleware.ts token refresh' }],
  estimatedComplexity: 'medium',
  affectedFiles: ['src/auth/middleware.ts'],
  risks: [{ description: 'ECONNREFUSED on session timeout', severity: 'medium' }],
};

const git = (cwd: string, args: string[]): void => {
  execFileSync('git', ['-c', 'user.name=wf', '-c', 'user.email=wf@example.com', ...args], { cwd, stdio: 'ignore' });
};

export const worktreeDirOf = (harness: PlanHarness): string => path.join(harness.tempRoot, WORKTREE_NAME);

export const addWorktreeBesideRepo = (harness: PlanHarness): void => {
  git(harness.repoDir, ['init', '-q']);
  git(harness.repoDir, ['add', 'source.md']);
  git(harness.repoDir, ['commit', '-q', '-m', 'init']);
  git(harness.repoDir, ['worktree', 'add', '-q', worktreeDirOf(harness), '-b', WORKTREE_NAME]);
  fs.copyFileSync(path.join(harness.repoDir, 'wf.config.js'), path.join(worktreeDirOf(harness), 'wf.config.js'));
  fs.mkdirSync(path.join(harness.homeDir, '.wf', WORKTREE_NAME), { recursive: true });
};

export const seedSourceRepoPlan = (harness: PlanHarness): string => seedPlanArtifact({
  artifactDir: path.join(harness.homeDir, '.wf', SOURCE_REPO_NAME, 'jira'),
  sourceName: 'AUTH-1',
  action: 'fix',
  plan: priorPlan,
}).artifactPath;

export const runIssueToPlanFromWorktree = (harness: PlanHarness): PlanRunResult =>
  runWfCliWith(
    harness,
    ['issue', '--action', 'fix', '--custom-plan', path.join(worktreeDirOf(harness), 'source.md'), '--no-branch',
      '--to', 'plan'],
    { cwd: worktreeDirOf(harness), env: { WF_REPOS_DIR: harness.tempRoot } },
  );

export const removeWorktreeBesideRepo = (harness: PlanHarness): void =>
  git(harness.repoDir, ['worktree', 'remove', '--force', worktreeDirOf(harness)]);
