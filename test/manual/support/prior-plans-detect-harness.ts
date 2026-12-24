import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import { seedPlanArtifact } from './plan-artifact-seed';
import {
  createAnchoredReposDir, gitInit, runAnchoredCli, writeFile,
  type AnchoredCliRun, type AnchoredReposDir,
} from './detect-cli-harness';

export const SOURCE_REPO = 'repo-a';

const trackerConfig = `module.exports = {
  tracker: 'jira',
  ai: [{ provider: 'openai', model: 'x', apiKey: 'k' }],
  atlassian: { baseUrl: 'http://127.0.0.1:1', email: 'dev@example.com', apiToken: 'x' },
};
`;

const priorPlan = {
  action: 'fix',
  summary: 'Fix AuthService session handling',
  steps: [{ description: 'Patch src/auth/middleware.ts token refresh' }],
  estimatedComplexity: 'medium',
  affectedFiles: ['src/auth/middleware.ts'],
  risks: [{ description: 'ECONNREFUSED on session timeout', severity: 'medium' }],
};

const git = (cwd: string, args: string[]): void => {
  execFileSync(
    'git', ['-c', 'user.name=wf', '-c', 'user.email=wf@example.com', ...args], { cwd, stdio: 'ignore' },
  );
};

export const createPlanHistoryReposDir = (repoNames: string[]): AnchoredReposDir => {
  const dirs = createAnchoredReposDir([SOURCE_REPO, ...repoNames]);
  for (const name of [SOURCE_REPO, ...repoNames]) {
    const repoRoot = dirs.repoRoot(name);
    writeFile(path.join(repoRoot, 'package.json'), JSON.stringify({ name, scripts: { test: 'jest' } }));
    writeFile(path.join(repoRoot, 'wf.config.js'), trackerConfig);
    gitInit(repoRoot);
  }
  return dirs;
};

export const commitSourceRepo = (dirs: AnchoredReposDir): void => {
  git(dirs.repoRoot(SOURCE_REPO), ['add', 'package.json']);
  git(dirs.repoRoot(SOURCE_REPO), ['commit', '-q', '-m', 'init']);
};

export const addWorktree = (dirs: AnchoredReposDir, worktreeName: string): string => {
  const worktreeDir = dirs.repoRoot(worktreeName);
  git(dirs.repoRoot(SOURCE_REPO), ['worktree', 'add', '-q', worktreeDir, '-b', worktreeName]);
  writeFile(path.join(worktreeDir, 'wf.config.js'), trackerConfig);
  return worktreeDir;
};

export const removeWorktree = (dirs: AnchoredReposDir, worktreeName: string): void =>
  git(dirs.repoRoot(SOURCE_REPO), ['worktree', 'remove', '--force', dirs.repoRoot(worktreeName)]);

export const seedSourceRepoPlan = (dirs: AnchoredReposDir): string =>
  path.basename(seedPlanArtifact({
    artifactDir: path.join(dirs.wfHome, SOURCE_REPO, 'jira'),
    sourceName: 'PROJ-1',
    action: 'fix',
    plan: priorPlan,
  }).artifactPath);

export const detectPriorPlans = (dirs: AnchoredReposDir, cwd: string): AnchoredCliRun =>
  runAnchoredCli(['issue:plan', '--detect', 'prior-plans', '-f', 'json', '-s'], cwd, dirs);

export interface PriorPlansContextJson {
  repoName?: string;
  plans?: Array<{ filename: string }>;
}

interface DetectJson {
  priorPlans?: { priorPlans?: PriorPlansContextJson };
}

export const parsePriorPlans = (run: AnchoredCliRun): PriorPlansContextJson | undefined => {
  const jsonStart = run.stdout.indexOf('{\n');
  if (jsonStart < 0) return undefined;
  try {
    return (JSON.parse(run.stdout.slice(jsonStart)) as DetectJson).priorPlans?.priorPlans;
  } catch {
    return undefined;
  }
};
