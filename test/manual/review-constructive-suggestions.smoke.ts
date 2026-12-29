/**
 * Manual smoke test: issue:review uses constructive questions for suggestions
 *
 * Run: nr test:manual review-constructive-suggestions.smoke
 *
 * Verifies:
 *   1. The compiled issue:review command writes a review artifact.
 *   2. The review prompt asks for a constructive, questioning tone.
 *   3. The persisted suggestion questions whether the implementation is intentional.
 *   4. The persisted suggestion preserves the shared-role access concern.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createReporter, summarise } from './support/reporter';

type Paths = {
  readonly tempRoot: string;
  readonly repoDir: string;
  readonly binDir: string;
  readonly wfHomeDir: string;
  readonly promptPath: string;
  readonly artifactPath: string;
  readonly claudePath: string;
};

const projectRoot = path.resolve(__dirname, '../..');
const distMainPath = path.join(projectRoot, 'dist', 'main.js');
const { counts, pass, fail } = createReporter();

const reviewSuggestion = 'Is attaching the policy to the shared ecs_task_execution_role intentional?';
const reviewEvidence = 'This grants all services SES send rights from noreply@touraxis.com';

const writeExecutable = (filePath: string, content: string): void => {
  fs.writeFileSync(filePath, content, 'utf8');
  fs.chmodSync(filePath, 0o755);
};

const createDirectories = (tempRoot: string): Pick<Paths, 'repoDir' | 'binDir' | 'wfHomeDir'> => {
  const repoDir = path.join(tempRoot, 'repo');
  const binDir = path.join(tempRoot, 'bin');
  const wfHomeDir = path.join(tempRoot, 'wf-home');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(wfHomeDir, { recursive: true });
  return { repoDir, binDir, wfHomeDir };
};

const createPaths = (): Paths => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-constructive-review-'));
  const { repoDir, binDir, wfHomeDir } = createDirectories(tempRoot);
  return {
    tempRoot,
    repoDir,
    binDir,
    wfHomeDir,
    promptPath: path.join(tempRoot, 'review-prompt.txt'),
    artifactPath: path.join(tempRoot, 'review.md'),
    claudePath: path.join(binDir, 'claude'),
  };
};

const gitEnv = (): NodeJS.ProcessEnv => ({
  ...process.env,
  GIT_AUTHOR_NAME: 'wf',
  GIT_AUTHOR_EMAIL: 'wf@example.com',
  GIT_COMMITTER_NAME: 'wf',
  GIT_COMMITTER_EMAIL: 'wf@example.com',
});

const writeRepositoryConfig = (repoDir: string): void => {
  fs.writeFileSync(path.join(repoDir, 'wf.config.js'), [
    'module.exports = {',
    "  ai: [{ provider: 'anthropic', model: 'claude-sonnet-4-6', default: true, apiKey: 'test-key' }],",
    "  stages: { review: { provider: 'anthropic', backend: 'cli', model: 'claude-sonnet-4-6' } },",
    '};',
    '',
  ].join('\n'), 'utf8');
};

const setupRepository = (paths: Paths): void => {
  const env = gitEnv();
  execFileSync('git', ['init', '-q'], { cwd: paths.repoDir, env });
  fs.writeFileSync(path.join(paths.repoDir, 'services.tf'), 'resource "aws_iam_role" "shared" {}\n', 'utf8');
  execFileSync('git', ['add', 'services.tf'], { cwd: paths.repoDir, env });
  execFileSync('git', ['commit', '-q', '-m', 'initial'], { cwd: paths.repoDir, env });
  fs.appendFileSync(path.join(paths.repoDir, 'services.tf'), 'resource "aws_iam_policy" "ses" {}\n', 'utf8');
  writeRepositoryConfig(paths.repoDir);
};

const buildReview = (): string => JSON.stringify({
  summary: 'The shared task role grants SES access beyond bookingv3.',
  issues: [{
    severity: 'medium',
    file: 'services.tf',
    message: 'The SES policy is attached to a shared task role.',
    suggestion: `${reviewSuggestion} This grants all services SES send rights from noreply@touraxis.com, not just bookingv3.`,
    evidence: [{ file: 'services.tf', line: 2, note: 'shared role attachment' }],
    risk: 0.3,
  }],
  suggestions: [],
  approved: false,
  approvalReason: 'The shared role access is broader than the service under review.',
  traceProvenance: 'unavailable',
});

const buildClaudeScript = (paths: Paths): string => [
  '#!/usr/bin/env node',
  'const fs = require(\'node:fs\');',
  "let input = '';",
  "process.stdin.on('data', chunk => { input += chunk; });",
  'process.stdin.on(\'end\', () => {',
  `  const firstRequest = !fs.existsSync(${JSON.stringify(paths.promptPath)});`,
  `  if (firstRequest) fs.writeFileSync(${JSON.stringify(paths.promptPath)}, input, 'utf8');`,
  '  if (firstRequest && !/(constructive|questioning tone|intentional)/i.test(input)) process.exit(2);',
  `  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: ${JSON.stringify(buildReview())}, session_id: 'constructive-review-session' }) + '\\n');`,
  '});',
  '',
].join('\n');

const setupFakeClaude = (paths: Paths): void => {
  writeExecutable(paths.claudePath, buildClaudeScript(paths));
};

const reviewEnvironment = (paths: Paths): NodeJS.ProcessEnv => ({
  ...process.env,
  WF_HOME: paths.wfHomeDir,
  PATH: `${paths.binDir}${path.delimiter}${process.env.PATH ?? ''}`,
  WF_SKIP_CLI_VERSION_CHECK: '1',
});

const runReview = (paths: Paths): { readonly status: number | null; readonly output: string } => {
  const result = spawnSync(
    'node',
    [
      distMainPath, 'issue:review', '-r', paths.repoDir, '--output', paths.artifactPath,
      '--skip-verification', '-s',
    ],
    { cwd: paths.repoDir, env: reviewEnvironment(paths), encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 },
  );
  return { status: result.status, output: `${result.stdout ?? ''}\n${result.stderr ?? ''}` };
};

const checkDist = (): boolean => {
  if (fs.existsSync(distMainPath)) return true;
  fail('dist/main.js exists', 'Run `yarn build` before this smoke test.');
  return false;
};

type ReviewResult = { readonly status: number | null; readonly output: string };

const checkReviewArtifact = (paths: Paths, result: ReviewResult): void => {
  if (result.status === 0) pass('issue:review exits 0');
  else fail('issue:review exits 0', result.output);
  if (fs.existsSync(paths.artifactPath)) pass('review artifact is written');
  else fail('review artifact is written', result.output);
};

const checkPrompt = (paths: Paths): void => {
  const prompt = fs.existsSync(paths.promptPath) ? fs.readFileSync(paths.promptPath, 'utf8') : '';
  if (/constructive|questioning tone|intentional/i.test(prompt)) {
    pass('review prompt requests a constructive questioning tone');
  } else fail('review prompt requests a constructive questioning tone', prompt.slice(0, 1000));
};

const checkSuggestion = (paths: Paths): void => {
  const artifact = fs.existsSync(paths.artifactPath) ? fs.readFileSync(paths.artifactPath, 'utf8') : '';
  if (artifact.includes(reviewSuggestion)) pass('suggestion questions whether the implementation is intentional');
  else fail('suggestion questions whether the implementation is intentional', artifact.slice(0, 1500));
  if (artifact.includes(reviewEvidence)) pass('suggestion preserves the shared-role access concern');
  else fail('suggestion preserves the shared-role access concern', artifact.slice(0, 1500));
};

const runChecks = (paths: Paths): void => {
  setupRepository(paths);
  setupFakeClaude(paths);
  const result = runReview(paths);
  checkReviewArtifact(paths, result);
  checkPrompt(paths);
  checkSuggestion(paths);
};

const main = (): void => {
  if (!checkDist()) {
    summarise(counts);
    return;
  }
  const paths = createPaths();
  try {
    runChecks(paths);
  } finally {
    fs.rmSync(paths.tempRoot, { recursive: true, force: true });
  }
  summarise(counts);
};

main();
