import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';

const driverPath = path.join(__dirname, 'pty-driver.py');

export type PtyCliStep = { name: string; waitFor: string; send: string };

export type PtyCliRun = {
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  steps: PtyCliStep[];
  workDir: string;
  timeoutSeconds?: number;
};

export type PtyCliResult = { exitCode: number | null; timedOut: boolean; failure: string | null; output: string };

const readResult = (resultPath: string, outputPath: string, driverStderr: string): PtyCliResult => {
  if (!fs.existsSync(resultPath)) {
    return { exitCode: null, timedOut: true, failure: `pty driver failed: ${driverStderr}`, output: '' };
  }
  const { exitCode, timedOut, failure } = JSON.parse(fs.readFileSync(resultPath, 'utf-8'));
  return { exitCode, timedOut, failure, output: fs.readFileSync(outputPath).toString('utf-8') };
};

const buildScenario = (
  run: PtyCliRun, files: { timeoutSeconds: number; outputPath: string; resultPath: string },
) => ({
  argv: run.argv, cwd: run.cwd, env: { TERM: 'xterm-256color', ...run.env }, cols: 120, rows: 24,
  steps: run.steps, ...files,
});

export const runCliInPty = (run: PtyCliRun): PtyCliResult => {
  const timeoutSeconds = run.timeoutSeconds ?? 60;
  const outputPath = path.join(run.workDir, 'pty-output.bin');
  const resultPath = path.join(run.workDir, 'pty-result.json');
  const scenarioPath = path.join(run.workDir, 'pty-scenario.json');
  for (const file of [outputPath, resultPath]) fs.rmSync(file, { force: true });
  fs.writeFileSync(scenarioPath, JSON.stringify(buildScenario(run, { timeoutSeconds, outputPath, resultPath })));
  const driver = spawnSync('python3', ['-I', driverPath, scenarioPath], {
    encoding: 'utf-8', timeout: (timeoutSeconds + 15) * 1000,
  });
  return readResult(resultPath, outputPath, driver.stderr ?? '');
};

export const isNewerThan = (target: string, sources: string[]): boolean => {
  if (!fs.existsSync(target)) return false;
  const targetTime = fs.statSync(target).mtimeMs;
  return sources.every(source => fs.statSync(source).mtimeMs <= targetTime);
};
