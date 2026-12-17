/**
 * Manual Test: issue:review on the Claude CLI backend keeps the [claude-cli] tag on progress lines
 *
 * Run: nr test:manual issue-review-claude-cli-progress-tag-kept.smoke
 *
 * Verifies:
 *   1. issue:review exits 0 with stages.review.backend 'cli' and provider 'anthropic'
 *   2. stdout shows `[claude-cli] Running: Bash(ls)`
 *   3. the plan-stage tag removal does not leak into the review stage
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const projectRoot = path.resolve(__dirname, '../..');
const distMainPath = path.join(projectRoot, 'dist', 'main.js');

const validReview = {
  summary: 'Looks good', issues: [], suggestions: [], approved: true, traceProvenance: 'unavailable', callStack: [],
};

const FAKE_CLAUDE = `#!/usr/bin/env node
if (process.argv[2] === '--version') {
  console.log('2.1.316 (Claude Code)');
  process.exit(0);
}
const emit = message => console.log(JSON.stringify({ session_id: 'sess-review-1', ...message }));
process.stdin.on('data', () => {});
process.stdin.on('end', () => {
  emit({ type: 'assistant', message: { content: [
    { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } },
  ] } });
  emit({ type: 'result', subtype: 'success', is_error: false, result: ${JSON.stringify(JSON.stringify(validReview))} });
});
`;

const config = [
  'module.exports = {',
  '  ai: [',
  "    { provider: 'anthropic', model: 'claude-sonnet-4-6', default: true, apiKey: 'test-key' },",
  '  ],',
  '  stages: {',
  "    review: { provider: 'anthropic', backend: 'cli', model: 'claude-sonnet-4-6' },",
  '  },',
  '};',
  '',
].join('\n');

type Paths = { repoDir: string; binDir: string; homeDir: string };

const check = (condition: boolean, message: string, detail?: string): void => {
  if (condition) pass(message);
  else fail(message, detail);
};

const makeDirectories = (tempRoot: string): Paths => {
  const paths = {
    repoDir: path.join(tempRoot, 'repo'),
    binDir: path.join(tempRoot, 'bin'),
    homeDir: path.join(tempRoot, 'home'),
  };
  const dirs = [paths.repoDir, paths.binDir, path.join(paths.homeDir, '.wf', 'logs'), path.join(paths.homeDir, '.wf', 'state')];
  for (const dir of dirs) fs.mkdirSync(dir, { recursive: true });
  return paths;
};

const initGitRepo = ({ repoDir, homeDir }: Paths): void => {
  const gitEnv = {
    ...process.env, HOME: homeDir, GIT_AUTHOR_NAME: 'wf', GIT_AUTHOR_EMAIL: 'wf@example.com',
    GIT_COMMITTER_NAME: 'wf', GIT_COMMITTER_EMAIL: 'wf@example.com',
  };
  execFileSync('git', ['init', '-q'], { cwd: repoDir, env: gitEnv });
  fs.writeFileSync(path.join(repoDir, 'src.ts'), 'line 1\nline 2\n');
  execFileSync('git', ['add', 'src.ts'], { cwd: repoDir, env: gitEnv });
  execFileSync('git', ['commit', '-q', '-m', 'initial'], { cwd: repoDir, env: gitEnv });
  fs.writeFileSync(path.join(repoDir, 'src.ts'), 'line 1\nline 2\nline 3 added\n');
};

const setupRepo = (tempRoot: string): Paths => {
  const paths = makeDirectories(tempRoot);
  initGitRepo(paths);
  fs.writeFileSync(path.join(paths.repoDir, 'wf.config.js'), config);
  fs.writeFileSync(path.join(paths.binDir, 'claude'), FAKE_CLAUDE, { mode: 0o755 });
  return paths;
};

const runReview = ({ repoDir, binDir, homeDir }: Paths): { status: number | null; output: string } => {
  const env = {
    ...process.env, HOME: homeDir, PATH: `${binDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
    WF_SKIP_CLI_VERSION_CHECK: '1',
  };
  const result = spawnSync('node', [distMainPath, 'issue:review', '-r', repoDir], {
    cwd: repoDir, env, encoding: 'utf-8', maxBuffer: 1024 * 1024 * 10, timeout: 90_000,
  });
  return { status: result.status, output: `${result.stdout ?? ''}\n${result.stderr ?? ''}` };
};

const runChecks = (tempRoot: string): void => {
  const { status, output } = runReview(setupRepo(tempRoot));
  check(status === 0, 'issue:review exits 0', output.slice(-500));
  check(output.includes('[claude-cli] Running: Bash(ls)'), 'review progress keeps the [claude-cli] tag', output.slice(-500));
};

const main = async (): Promise<void> => {
  console.log('\n issue:review Claude CLI progress tag is kept\n');
  if (!fs.existsSync(distMainPath)) {
    fail('dist/main.js must exist before running this smoke test', 'Run `yarn build` first.');
    process.exit(1);
  }
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-review-tag-kept-'));
  try {
    runChecks(tempRoot);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
  summarise(counts);
};

main().catch(error => {
  console.error(error);
  process.exit(1);
});
