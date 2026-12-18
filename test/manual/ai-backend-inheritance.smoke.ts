/**
 * Manual smoke test: ai[].backend inheritance through stages
 *
 * Run: nr test:manual ai-backend-inheritance.smoke
 *
 * Verifies:
 *   1. Plan and implement inherit ai[].backend 'cli' while commit stays 'standard'
 *   2. A stage backend overrides ai[].backend
 *   3. ai[0].backend 'agent' or 'cli' on google fails at load
 *   4. With anthropic 'cli' plus google 'standard', plan inherits 'cli' and review inherits 'standard'
 *   5. ai[0].backend 'agent' is accepted on anthropic and on openai, and plan inherits 'agent'
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createReporter, summarise } from './support/reporter';

const distMainPath = path.join(__dirname, '../../dist/main.js');
const { counts, pass, fail } = createReporter();

type Scenario = {
  name: string;
  ai: string;
  stages: string;
  queries: { key: string; expectedValue: string }[];
  expectedError?: RegExp;
};

const scenarios: Scenario[] = [
  {
    name: 'plan and implement inherit ai cli backend; commit stays standard',
    ai: "[{ provider: 'anthropic', model: 'claude-sonnet-5-5', backend: 'cli', apiKey: 'k', default: true }]",
    stages: "{ plan: { provider: 'anthropic' }, implement: { provider: 'anthropic' }, commit: { provider: 'anthropic' } }",
    queries: [
      { key: 'stages.plan.backend', expectedValue: 'cli' },
      { key: 'stages.implement.backend', expectedValue: 'cli' },
      { key: 'stages.commit.backend', expectedValue: 'standard' },
    ],
  },
  {
    name: 'stage backend overrides ai[].backend',
    ai: "[{ provider: 'anthropic', model: 'claude-sonnet-5-5', backend: 'cli', apiKey: 'k', default: true }]",
    stages: "{ plan: { provider: 'anthropic', backend: 'agent' } }",
    queries: [
      { key: 'stages.plan.backend', expectedValue: 'agent' },
    ],
  },
  {
    name: 'google provider with agent backend fails at load',
    ai: "[{ provider: 'google', model: 'gemini-2.5-pro', backend: 'agent', apiKey: 'k', default: true }]",
    stages: "{ plan: { provider: 'google' } }",
    queries: [],
    expectedError: /ai\[0\]\.backend/,
  },
  {
    name: 'google provider with cli backend fails at load',
    ai: "[{ provider: 'google', model: 'gemini-2.5-pro', backend: 'cli', apiKey: 'k', default: true }]",
    stages: "{ plan: { provider: 'google' } }",
    queries: [],
    expectedError: /ai\[0\]\.backend 'cli'/,
  },
  {
    name: 'anthropic cli and google standard, review on google inherits standard',
    ai: "[{ provider: 'anthropic', model: 'claude-sonnet-5-5', backend: 'cli', apiKey: 'k', default: true }, { provider: 'google', model: 'gemini-2.5-pro', backend: 'standard', apiKey: 'k' }]",
    stages: "{ plan: { provider: 'anthropic' }, review: { provider: 'google' } }",
    queries: [
      { key: 'stages.plan.backend', expectedValue: 'cli' },
      { key: 'stages.review.backend', expectedValue: 'standard' },
    ],
  },
  {
    name: 'anthropic ai[].backend agent is accepted',
    ai: "[{ provider: 'anthropic', model: 'claude-sonnet-5-5', backend: 'agent', apiKey: 'k', default: true }]",
    stages: "{ plan: { provider: 'anthropic' } }",
    queries: [{ key: 'stages.plan.backend', expectedValue: 'agent' }],
  },
  {
    name: 'openai ai[].backend agent is accepted',
    ai: "[{ provider: 'openai', model: 'gpt-4o', backend: 'agent', apiKey: 'k', default: true }]",
    stages: "{ plan: { provider: 'openai' } }",
    queries: [{ key: 'stages.plan.backend', expectedValue: 'agent' }],
  },
];

const writeConfig = (repoDir: string, scenario: Scenario): void => {
  const config = [
    'module.exports = {',
    `  ai: ${scenario.ai},`,
    `  stages: ${scenario.stages},`,
    '};',
  ].join('\n');
  fs.writeFileSync(path.join(repoDir, 'wf.config.js'), config);
};

type ConfigGetRun = { status: number | null; output: string };

const runConfigGet = (tempRoot: string, repoDir: string, key: string): ConfigGetRun => {
  const result = spawnSync(process.execPath, [distMainPath, 'config', 'get', key], {
    cwd: repoDir,
    encoding: 'utf8',
    env: { ...process.env, HOME: path.join(tempRoot, 'home'), WF_SKIP_CLI_VERSION_CHECK: '1', FORCE_COLOR: '0' },
  });
  return { status: result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}` };
};

const createRepo = (tempRoot: string, name: string, scenario: Scenario): string => {
  const repoDir = path.join(tempRoot, name);
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: repoDir });
  writeConfig(repoDir, scenario);
  return repoDir;
};

const extractConfigValue = (output: string, key: string): string | null => {
  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`^${escapedKey}:\\s*(.+)$`, 'm').exec(output);
  return match ? match[1].trim() : null;
};

const checkRejectedAtLoad = (tempRoot: string, repoDir: string, scenario: Scenario, expectedError: RegExp): void => {
  const run = runConfigGet(tempRoot, repoDir, 'stages.plan.backend');
  if (run.status !== 0 && expectedError.test(run.output)) {
    pass(`${scenario.name}: rejected at config load`);
    return;
  }
  fail(`${scenario.name}: expected non-zero exit with error`, `status=${run.status} output=${run.output}`);
};

const checkQuery = (
  tempRoot: string,
  repoDir: string,
  scenario: Scenario,
  { key, expectedValue }: Scenario['queries'][number],
): void => {
  const run = runConfigGet(tempRoot, repoDir, key);
  const actualValue = extractConfigValue(run.output, key);
  if (run.status === 0 && actualValue === expectedValue) {
    pass(`${scenario.name}: ${key} = ${expectedValue}`);
    return;
  }
  fail(`${scenario.name}: ${key}`, `expected ${expectedValue}, got ${actualValue} (status=${run.status})`);
};

const runScenario = (tempRoot: string, scenario: Scenario, index: number): void => {
  const repoDir = createRepo(tempRoot, `repo-${index}`, scenario);

  if (scenario.expectedError) {
    checkRejectedAtLoad(tempRoot, repoDir, scenario, scenario.expectedError);
    return;
  }

  for (const query of scenario.queries) {
    checkQuery(tempRoot, repoDir, scenario, query);
  }
};

const main = (): void => {
  if (!fs.existsSync(distMainPath)) throw new Error('dist/main.js must exist. Run `yarn build` first.');
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-backend-inheritance-'));
  try {
    for (const [index, scenario] of scenarios.entries()) {
      runScenario(tempRoot, scenario, index);
    }
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
  summarise(counts);
};

try {
  main();
} catch (error) {
  console.error(error);
  process.exit(1);
}
