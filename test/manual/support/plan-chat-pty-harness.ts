import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { distMainPath, type PlanHarness } from './plan-cli-harness';

const driverPath = path.join(__dirname, 'pty-driver.py');

export type PtyStep = { name: string; waitFor: string; send: string; perByteDelayMs?: number };

export type PtyRunResult = {
  exitCode: number | null;
  timedOut: boolean;
  failure: string | null;
  output: string;
  marks: Record<string, [number, number]>;
};

export const PLAN_CHAT_PROMPT = 'turns left';
export const DISCUSS_CONFIRM = 'Would you like to discuss the plan?';

export const confirmDiscussStep: PtyStep = { name: 'confirm', waitFor: DISCUSS_CONFIRM, send: 'y\r' };

const CUSTOM_SOURCE_FILE = 'spec.md';

const seedCustomSource = (harness: PlanHarness): void => {
  const artifactDir = path.join(harness.homeDir, '.wf', path.basename(harness.repoDir));
  fs.mkdirSync(artifactDir, { recursive: true });
  fs.writeFileSync(path.join(artifactDir, CUSTOM_SOURCE_FILE), '# Spec\n\nSmoke source.\n');
};

export const planChatArgs = (harness: PlanHarness): string[] => [
  'node', distMainPath, 'issue', '--action', 'fix', '--custom-plan', CUSTOM_SOURCE_FILE,
  '--repos', path.basename(harness.repoDir), '--to', 'plan',
];

const buildPtyEnv = (harness: PlanHarness): NodeJS.ProcessEnv => ({
  ...process.env,
  HOME: harness.homeDir,
  PATH: `${harness.binDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
  WF_SKIP_CLI_VERSION_CHECK: '1',
  TERM: 'xterm-256color',
});

const buildScenario = (
  harness: PlanHarness, steps: PtyStep[],
  options: { cols?: number; timeoutSeconds: number; outputPath: string; resultPath: string },
) => ({
  argv: planChatArgs(harness), cwd: harness.repoDir, env: buildPtyEnv(harness), cols: options.cols ?? 40, rows: 24,
  timeoutSeconds: options.timeoutSeconds, steps, outputPath: options.outputPath, resultPath: options.resultPath,
});

const readPtyResult = (resultPath: string, outputPath: string, driverStderr: string): PtyRunResult => {
  if (!fs.existsSync(resultPath)) {
    return { exitCode: null, timedOut: true, failure: `pty driver failed: ${driverStderr}`, output: '', marks: {} };
  }
  const result = JSON.parse(fs.readFileSync(resultPath, 'utf-8'));
  return { ...result, output: fs.readFileSync(outputPath).toString('latin1') };
};

export const runPlanChatInPty = (
  harness: PlanHarness, steps: PtyStep[], options: { cols?: number; timeoutSeconds?: number } = {},
): PtyRunResult => {
  const outputPath = path.join(harness.tempRoot, 'pty-output.bin');
  const resultPath = path.join(harness.tempRoot, 'pty-result.json');
  const scenarioPath = path.join(harness.tempRoot, 'pty-scenario.json');
  const timeoutSeconds = options.timeoutSeconds ?? 90;
  seedCustomSource(harness);
  const scenario = buildScenario(harness, steps, { ...options, timeoutSeconds, outputPath, resultPath });
  fs.writeFileSync(scenarioPath, JSON.stringify(scenario));
  const run = spawnSync('python3', ['-I', driverPath, scenarioPath], {
    encoding: 'utf-8', timeout: (timeoutSeconds + 15) * 1000,
  });
  return readPtyResult(resultPath, outputPath, run.stderr);
};

export const sliceMark = (result: PtyRunResult, name: string): string => {
  const [start, end] = result.marks[name] ?? [0, 0];
  return result.output.slice(start, end);
};
