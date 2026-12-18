/**
 * Manual smoke test: nested stage blocks reject an agent or cli backend on a provider that cannot run agents
 *
 * Run: nr test:manual nested-block-backend-load.smoke
 *
 * Verifies:
 *   1. planStepVerification, designConformance and review.approval blocks with backend agent or cli on google
 *      exit non-zero at config load with the block-specific error
 *   2. A designConformance block with enabled: false is still validated
 *   3. A nested backend without a nested provider is checked against the implement provider
 *   4. Valid nested backends (standard on google, cli on openai) load and print their value
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createReporter, summarise } from './support/reporter';

const distMainPath = path.join(__dirname, '../../dist/main.js');
const { counts, pass, fail } = createReporter();

const providers = [
  { provider: 'anthropic', model: 'claude-sonnet-5-5', apiKey: 'k', default: true },
  { provider: 'google', model: 'gemini-2.5-pro', apiKey: 'k' },
  { provider: 'openai', model: 'gpt-4.1', apiKey: 'k' },
];

type Scenario = {
  name: string;
  stages: Record<string, unknown>;
  queryKey: string;
  expectedError?: RegExp;
  expectedValue?: string;
};

const buildImplementStages = (
  block: string, value: Record<string, unknown>, implement: Record<string, unknown> = { provider: 'anthropic' },
): Record<string, unknown> => ({ implement: { ...implement, [block]: value } });

const buildRejection = (
  name: string, stages: Record<string, unknown>, blockPath: string, backend: string, provider: string,
): Scenario => ({
  name,
  stages,
  queryKey: 'stages.plan.backend',
  expectedError: new RegExp(`${blockPath.replaceAll('.', '\\.')}\\.backend '${backend}' is unsupported for provider "${provider}"`),
});

const buildAcceptance = (name: string, block: string, value: Record<string, unknown>): Scenario => ({
  name,
  stages: buildImplementStages(block, value),
  queryKey: `stages.implement.${block}.backend`,
  expectedValue: String(value.backend),
});

const googleBlock = { provider: 'google', model: 'gemini-2.5-pro' };

const rejectedBlocks = ['planStepVerification', 'designConformance'].flatMap(block =>
  ['agent', 'cli'].map(backend =>
    buildRejection(
      `${block} backend ${backend} on google`,
      buildImplementStages(block, { ...googleBlock, backend }),
      `stages.implement.${block}`, backend, 'google',
    )));

const scenarios: Scenario[] = [
  ...rejectedBlocks,
  buildRejection(
    'designConformance backend cli on google with enabled: false',
    buildImplementStages('designConformance', { enabled: false, ...googleBlock, backend: 'cli' }),
    'stages.implement.designConformance', 'cli', 'google',
  ),
  ...['planStepVerification', 'designConformance'].map(block =>
    buildRejection(
      `${block} backend cli with no nested provider on a google implement stage`,
      buildImplementStages(block, { backend: 'cli' }, { provider: 'google', backend: 'standard' }),
      `stages.implement.${block}`, 'cli', 'google',
    )),
  buildRejection(
    'review.approval backend agent on google',
    { review: { provider: 'anthropic', approval: { ...googleBlock, backend: 'agent' } } },
    'review.approval', 'agent', 'google',
  ),
  buildAcceptance('planStepVerification backend standard on google', 'planStepVerification', { ...googleBlock, backend: 'standard' }),
  buildAcceptance('designConformance backend standard on google', 'designConformance', { ...googleBlock, backend: 'standard' }),
  buildAcceptance(
    'planStepVerification backend cli on openai', 'planStepVerification', { provider: 'openai', model: 'gpt-4.1', backend: 'cli' },
  ),
  buildAcceptance(
    'designConformance backend cli on openai', 'designConformance', { provider: 'openai', model: 'gpt-4.1', backend: 'cli' },
  ),
];

const writeConfig = (repoDir: string, scenario: Scenario): void => {
  const config = { ai: providers, stages: scenario.stages };
  fs.writeFileSync(path.join(repoDir, 'wf.config.js'), `module.exports = ${JSON.stringify(config, null, 2)};\n`);
};

const createRepo = (tempRoot: string, name: string, scenario: Scenario): string => {
  const repoDir = path.join(tempRoot, name);
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: repoDir });
  writeConfig(repoDir, scenario);
  return repoDir;
};

const runConfigGet = (tempRoot: string, repoDir: string, key: string): { status: number | null; output: string } => {
  const result = spawnSync(process.execPath, [distMainPath, 'config', 'get', key], {
    cwd: repoDir,
    encoding: 'utf8',
    env: { ...process.env, HOME: path.join(tempRoot, 'home'), WF_SKIP_CLI_VERSION_CHECK: '1', FORCE_COLOR: '0' },
  });
  return { status: result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}` };
};

const extractConfigValue = (output: string, key: string): string | null => {
  const escapedKey = key.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
  const match = new RegExp(`^${escapedKey}:\\s*(.+)$`, 'm').exec(output);
  return match ? match[1].trim() : null;
};

const checkScenario = (tempRoot: string, scenario: Scenario, index: number): void => {
  const repoDir = createRepo(tempRoot, `repo-${index}`, scenario);
  const run = runConfigGet(tempRoot, repoDir, scenario.queryKey);
  if (scenario.expectedError) {
    if (run.status !== 0 && scenario.expectedError.test(run.output)) pass(`${scenario.name}: rejected at config load`);
    else fail(`${scenario.name}: expected non-zero exit with ${scenario.expectedError}`, `status=${run.status} output=${run.output}`);
    return;
  }
  const actualValue = extractConfigValue(run.output, scenario.queryKey);
  if (run.status === 0 && actualValue === scenario.expectedValue) pass(`${scenario.name}: ${scenario.queryKey} = ${actualValue}`);
  else fail(`${scenario.name}: ${scenario.queryKey}`, `expected ${scenario.expectedValue}, got ${actualValue} (status=${run.status}) ${run.output}`);
};

const main = (): void => {
  if (!fs.existsSync(distMainPath)) throw new Error('dist/main.js must exist. Run `yarn build` first.');
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-nested-backend-load-'));
  try {
    for (const [index, scenario] of scenarios.entries()) checkScenario(tempRoot, scenario, index);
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
