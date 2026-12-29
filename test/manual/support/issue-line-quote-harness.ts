import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { runReviewCli, setupReviewHarness } from './review-cli-harness';
import type { ReviewHarness } from './review-cli-harness';

export const serviceFileName = 'service.ts';

const baseServiceSource = 'const a = 1;\n';

export const editedServiceSource = [
  'const a = 1;',
  '',
  '// The write uses a phone country as sent.',
  'const b = 2;',
  'const c = 3;',
  '',
].join('\n');

export type SavedIssue = { file?: string; line?: number; endLine?: number; message: string };

const runGit = (repoDir: string, args: string[]): void => {
  const result = spawnSync('git', args, { cwd: repoDir, encoding: 'utf-8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
};

export const setupQuoteHarness = (prefix: string, issues: Record<string, unknown>[]): ReviewHarness => {
  const review = {
    summary: 'Issues found', issues, suggestions: [], approved: false,
    approvalReason: 'The anchored issues need fixing.', traceProvenance: 'unavailable',
  };
  const harness = setupReviewHarness(prefix, review);
  const servicePath = path.join(harness.repoDir, serviceFileName);
  fs.writeFileSync(servicePath, baseServiceSource, 'utf-8');
  runGit(harness.repoDir, ['add', serviceFileName]);
  runGit(harness.repoDir, ['commit', '-m', 'add service']);
  fs.writeFileSync(servicePath, editedServiceSource, 'utf-8');
  return harness;
};

export type QuoteReviewResult = { exitCode: number | null; output: string; issues: SavedIssue[] };

export const runQuoteReview = (harness: ReviewHarness): QuoteReviewResult => {
  const outputPath = path.join(harness.tempRoot, 'review-output.json');
  const result = runReviewCli(harness, ['-r', harness.repoDir, '-s', '--skip-verification', '-o', outputPath, '-f', 'json']);
  return { ...result, issues: readSavedIssues(outputPath) };
};

const readSavedIssues = (outputPath: string): SavedIssue[] => {
  if (!fs.existsSync(outputPath)) return [];
  const saved = JSON.parse(fs.readFileSync(outputPath, 'utf-8'));
  const issues = Array.isArray(saved) ? saved[0]?.review?.issues : saved?.review?.issues ?? saved?.issues;
  return Array.isArray(issues) ? issues : [];
};

export const readWfLogs = (harness: ReviewHarness): string => {
  const logDir = path.join(harness.homeDir, '.wf', 'logs');
  if (!fs.existsSync(logDir)) return '';
  return fs.readdirSync(logDir).map(name => fs.readFileSync(path.join(logDir, name), 'utf-8')).join('\n');
};
