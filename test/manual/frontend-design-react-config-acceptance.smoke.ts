/**
 * Manual smoke test: wf.config accepts frontend-design-react on the plan and implement stages and rejects a typo
 *
 * Run: nr test:manual frontend-design-react-config-acceptance.smoke
 *
 * Prerequisites: yarn build  (the CLI runs from dist/)
 *
 * Verifies:
 *   1. issue:cowsay exits 0 from a repo whose wf.config lists frontend-design-react on plan and implement
 *   2. that run prints no "Invalid wf config" error
 *   3. issue:cowsay exits 1 when the config lists the typo frontend-design-reactjs
 *   4. the typo run names stages.plan.skills and stages.implement.skills as the invalid fields
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import chalk from 'chalk';
import { createReporter, summarise } from './support/reporter';

const DIST_MAIN = path.join(__dirname, '../../dist/main.js');

const { counts, pass, fail } = createReporter();
const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

interface CliResult {
  exitCode: number;
  output: string;
}

const writeRepoWithSkill = (skillId: string): string => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-react-skill-config-'));
  spawnSync('git', ['init', '-q'], { cwd: repoDir });
  const configLines = [
    'export default {',
    "  ai: [{ provider: 'anthropic', model: 'claude-sonnet-4-6', apiKey: 'test-key', default: true }],",
    '  stages: {',
    `    plan: { provider: 'anthropic', backend: 'cli', skills: ['${skillId}'] },`,
    `    implement: { provider: 'anthropic', backend: 'cli', skills: ['${skillId}'] },`,
    '  },',
    '};',
  ];
  fs.writeFileSync(path.join(repoDir, 'wf.config.mjs'), configLines.join('\n'), 'utf-8');
  return repoDir;
};

const runCowsay = (cwd: string): CliResult => {
  const result = spawnSync('node', [DIST_MAIN, 'issue:cowsay'], { cwd, encoding: 'utf-8', timeout: 30_000 });
  return { exitCode: result.status ?? 1, output: `${result.stdout}${result.stderr}` };
};

const checkValidSkillAccepted = (repoDir: string): void => {
  console.log(chalk.bold('Test 1: frontend-design-react is accepted'));
  const result = runCowsay(repoDir);
  assert('issue:cowsay exits 0', result.exitCode === 0, result.output);
  assert('no "Invalid wf config" in output', !result.output.includes('Invalid wf config'), result.output);
};

const checkTypoRejected = (repoDir: string): void => {
  console.log(chalk.bold('\nTest 2: frontend-design-reactjs is rejected'));
  const result = runCowsay(repoDir);
  assert('issue:cowsay exits 1', result.exitCode === 1, `exit ${result.exitCode}`);
  assert('output names stages.plan.skills', result.output.includes('stages.plan.skills'), result.output);
  assert('output names stages.implement.skills', result.output.includes('stages.implement.skills'), result.output);
};

const main = (): void => {
  console.log(chalk.bold.cyan('\n  frontend-design-react config acceptance smoke test\n'));
  const validRepo = writeRepoWithSkill('frontend-design-react');
  const typoRepo = writeRepoWithSkill('frontend-design-reactjs');
  try {
    checkValidSkillAccepted(validRepo);
    checkTypoRejected(typoRepo);
  } finally {
    fs.rmSync(validRepo, { recursive: true, force: true });
    fs.rmSync(typoRepo, { recursive: true, force: true });
  }
  summarise(counts);
};

main();
