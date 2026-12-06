/**
 * Manual smoke test: assess-review-issue is interactive-only and is rejected as a stage skill in wf.config
 *
 * Run: nr test:manual assess-review-issue-headless-rejected.smoke
 *
 * Prerequisites: yarn build  (the CLI runs from dist/)
 *
 * Verifies:
 *   1. issue:cowsay exits 1 when wf.config lists assess-review-issue on plan and implement
 *   2. that run names stages.plan.skills and stages.implement.skills as the invalid fields
 *   3. a control run with coding-style on implement only exits 0 with no "Invalid wf config"
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { colors } from './support/colors';
import { createReporter, summarise } from './support/reporter';

const DIST_MAIN = path.join(__dirname, '../../dist/main.js');

const { counts, pass, fail } = createReporter();
const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

interface CliResult {
  exitCode: number;
  output: string;
}

interface StageSkills {
  plan?: string[];
  implement?: string[];
}

const stageLine = (stage: keyof StageSkills, skills: string[] | undefined): string =>
  skills ? `    ${stage}: { provider: 'anthropic', backend: 'cli', skills: ${JSON.stringify(skills)} },` : '';

const writeRepo = (skills: StageSkills): string => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-assess-review-issue-config-'));
  spawnSync('git', ['init', '-q'], { cwd: repoDir });
  const configLines = [
    'export default {',
    "  ai: [{ provider: 'anthropic', model: 'claude-sonnet-4-6', apiKey: 'test-key', default: true }],",
    '  stages: {',
    stageLine('plan', skills.plan),
    stageLine('implement', skills.implement),
    '  },',
    '};',
  ].filter(line => line !== '');
  fs.writeFileSync(path.join(repoDir, 'wf.config.mjs'), configLines.join('\n'), 'utf-8');
  return repoDir;
};

const runCowsay = (cwd: string): CliResult => {
  const result = spawnSync('node', [DIST_MAIN, 'issue:cowsay'], { cwd, encoding: 'utf-8', timeout: 30_000 });
  return { exitCode: result.status ?? 1, output: `${result.stdout}${result.stderr}` };
};

const checkInteractiveSkillRejected = (repoDir: string): void => {
  console.log(colors.bold('Test 1: assess-review-issue is rejected on plan and implement'));
  const result = runCowsay(repoDir);
  assert('issue:cowsay exits 1', result.exitCode === 1, `exit ${result.exitCode}: ${result.output}`);
  assert('output names stages.plan.skills', result.output.includes('stages.plan.skills'), result.output);
  assert('output names stages.implement.skills', result.output.includes('stages.implement.skills'), result.output);
};

const checkControlAccepted = (repoDir: string): void => {
  console.log(colors.bold('\nTest 2: control config with coding-style is accepted'));
  const result = runCowsay(repoDir);
  assert('issue:cowsay exits 0', result.exitCode === 0, result.output);
  assert('no "Invalid wf config" in output', !result.output.includes('Invalid wf config'), result.output);
};

const main = (): void => {
  console.log(colors.bold(colors.cyan('\n  assess-review-issue headless rejection smoke test\n')));
  const rejectedRepo = writeRepo({ plan: ['assess-review-issue'], implement: ['assess-review-issue'] });
  const controlRepo = writeRepo({ implement: ['coding-style'] });
  try {
    checkInteractiveSkillRejected(rejectedRepo);
    checkControlAccepted(controlRepo);
  } finally {
    fs.rmSync(rejectedRepo, { recursive: true, force: true });
    fs.rmSync(controlRepo, { recursive: true, force: true });
  }
  summarise(counts);
};

main();
