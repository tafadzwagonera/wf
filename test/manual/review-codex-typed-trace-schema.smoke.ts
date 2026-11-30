/**
 * Manual smoke test: Codex review accepts the typed trace-value output schema
 *
 * Run: nr test:manual review-codex-typed-trace-schema.smoke
 *
 * Verifies:
 *   1. The compiled issue:review command exits 0 with the Codex CLI backend.
 *   2. The output schema passed to Codex contains typed trace-value branches.
 *   3. The schema does not contain empty value, before, or after schemas.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createReporter, summarise } from './support/reporter';

type Paths = { root: string; repo: string; bin: string; home: string; schema: string; codex: string };
type CommandResult = { status: number | null; output: string };

const projectRoot = path.resolve(__dirname, '../..');
const distMainPath = path.join(projectRoot, 'dist', 'main.js');
const { counts, pass, fail } = createReporter();

const writeExecutable = (filePath: string, content: string): void => {
  fs.writeFileSync(filePath, content, 'utf-8');
  fs.chmodSync(filePath, 0o755);
};

const createPaths = (): Paths => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-review-codex-schema-'));
  return {
    root, repo: path.join(root, 'repo'), bin: path.join(root, 'bin'), home: path.join(root, 'home'),
    schema: path.join(root, 'schema.json'), codex: path.join(root, 'bin', 'codex'),
  };
};

const setupGitRepo = (paths: Paths): void => {
  fs.mkdirSync(paths.repo, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: paths.repo });
  fs.writeFileSync(path.join(paths.repo, 'index.ts'), 'export const value = 1;\n');
  execFileSync('git', ['add', 'index.ts'], { cwd: paths.repo });
  execFileSync('git', ['-c', 'user.name=wf', '-c', 'user.email=wf@example.com', 'commit', '-q', '-m', 'initial'], {
    cwd: paths.repo,
  });
  fs.writeFileSync(path.join(paths.repo, 'index.ts'), 'export const value = 2;\n');
};

const setupConfig = (paths: Paths): void => {
  fs.writeFileSync(path.join(paths.repo, 'wf.config.js'), [
    'module.exports = {',
    "  ai: [{ provider: 'openai', model: 'gpt-6.1-terra', default: true }],",
    "  stages: { review: { provider: 'openai', backend: 'cli', model: 'gpt-6.1-terra' } },",
    '};',
    '',
  ].join('\n'));
};

const buildCodexSource = (schemaPath: string): string => `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('codex-cli 0.164.0'); process.exit(0); }
const schemaIndex = args.indexOf('--output-schema');
if (schemaIndex >= 0) fs.copyFileSync(args[schemaIndex + 1], ${JSON.stringify(schemaPath)});
process.stdin.on('data', () => {});
process.stdin.on('end', () => {
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 'smoke-session' }));
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify({ summary: 'Smoke review', issues: [], suggestions: [], approved: true }) } }));
});
`;

const setupCodex = (paths: Paths): void => {
  fs.mkdirSync(paths.bin, { recursive: true });
  fs.mkdirSync(paths.home, { recursive: true });
  writeExecutable(paths.codex, buildCodexSource(paths.schema));
};

const runReview = (paths: Paths): CommandResult => {
  const result = spawnSync('node', [distMainPath, 'issue:review', '-r', paths.repo, '--skip-verification', '--silent'], {
    cwd: paths.repo,
    env: { ...process.env, HOME: paths.home, PATH: `${paths.bin}${path.delimiter}${process.env.PATH ?? ''}`, WF_SKIP_CLI_VERSION_CHECK: '1' },
    encoding: 'utf-8', maxBuffer: 1024 * 1024 * 10,
  });
  return { status: result.status, output: `${result.stdout ?? ''}\n${result.stderr ?? ''}` };
};

const assertSchema = (schema: string): void => {
  const typed = ['"type":"string"', '"type":"number"', '"type":"boolean"'].every(type => schema.includes(type));
  if (typed) pass('trace values have explicit JSON types');
  else fail('trace values should have explicit JSON types', schema.slice(-1000));
  const empty = ['"value":{}', '"before":{}', '"after":{}'].some(value => schema.includes(value));
  if (!empty) pass('trace values do not use empty schemas');
  else fail('trace values should not use empty schemas', schema.slice(-1000));
};

const runScenario = (paths: Paths): void => {
  setupGitRepo(paths);
  setupConfig(paths);
  setupCodex(paths);
  const result = runReview(paths);
  if (result.status === 0) pass('compiled Codex review exits 0');
  else fail('compiled Codex review exits 0', result.output.slice(-1200));
  if (fs.existsSync(paths.schema)) assertSchema(fs.readFileSync(paths.schema, 'utf-8'));
  else fail('Codex receives an output schema file', result.output.slice(-1200));
};

const main = (): void => {
  if (!fs.existsSync(distMainPath)) {
    fail('dist/main.js must exist before running this smoke test', 'Run `yarn build` first.');
    summarise(counts);
    return;
  }
  const paths = createPaths();
  try {
    runScenario(paths);
  } finally {
    fs.rmSync(paths.root, { recursive: true, force: true });
  }
  summarise(counts);
};

main();
