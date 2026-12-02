import { ChildProcess, spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { UI_PROBE_DRIVER_TIMEOUT_GRACE_MS } from '../common/constant';
import { appendToLogFile } from '../common/logger/log-file-writer';
import {
  UiProbeDriverInput,
  UiProbeScenarioResult,
  uiProbeScenarioResultSchema,
} from '../common/types/ui-probe.schema';
import { registerSigintHandler } from '../common/utils/sigint-registry';
import { signalProcessTree } from '../common/utils/signal-process-tree';
import { UiProbeRuntime } from './ui-probe-runtime';

const LOG_CONTEXT = 'ui-verification';
const STDERR_TAIL_LENGTH = 2000;
const EXIT_BAD_ARGS = 2;
const EXIT_NO_PLAYWRIGHT = 3;
const EXIT_NO_BROWSER = 4;

export interface RunUiProbeDriverParams {
  runtime: UiProbeRuntime;
  input: UiProbeDriverInput;
  evidenceDir: string;
  timeoutMs: number;
}

export type UiProbeDriverOutcome
  = | { status: 'completed'; scenarios: UiProbeScenarioResult[] }
    | { status: 'failed'; reason: string; scenarios: UiProbeScenarioResult[] };

interface DriverExit {
  exitCode: number | null;
  timedOut: boolean;
  stderrTail: string;
}

export const computeDriverTimeoutMs = (input: UiProbeDriverInput): number =>
  input.scenarios.length * input.scenarioTimeoutMs + UI_PROBE_DRIVER_TIMEOUT_GRACE_MS;

const collectStderr = (child: ChildProcess): (() => string) => {
  let tail = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    tail = (tail + chunk.toString()).slice(-STDERR_TAIL_LENGTH);
  });
  child.once('error', error => {
    tail += error.message;
  });
  return () => tail;
};

interface TimeoutGuard {
  state: { timedOut: boolean };
  cancel: () => void;
}

const killOnTimeout = (child: ChildProcess, timeoutMs: number): TimeoutGuard => {
  const state = { timedOut: false };
  const kill = (): void => signalProcessTree(child, 'SIGKILL');
  const disposeSigint = registerSigintHandler(kill);
  const timer = setTimeout(() => {
    state.timedOut = true;
    kill();
  }, timeoutMs);
  return { state, cancel: () => {
    clearTimeout(timer);
    disposeSigint();
  } };
};

const awaitExit = (child: ChildProcess, timeoutMs: number): Promise<Omit<DriverExit, 'stderrTail'>> =>
  new Promise(resolve => {
    const guard = killOnTimeout(child, timeoutMs);
    const finish = (exitCode: number | null): void => {
      guard.cancel();
      resolve({ exitCode, timedOut: guard.state.timedOut });
    };
    child.once('error', () => finish(null));
    child.once('close', finish);
  });

const spawnDriver = async (params: RunUiProbeDriverParams, scenariosFile: string): Promise<DriverExit> => {
  const { runtime, evidenceDir, timeoutMs } = params;
  const child = spawn(process.execPath, [runtime.driverPath, scenariosFile, evidenceDir], {
    cwd: evidenceDir,
    detached: true,
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, WF_PLAYWRIGHT_ROOT: runtime.playwrightRoot },
  });
  const stderr = collectStderr(child);
  const exit = await awaitExit(child, timeoutMs);
  return { ...exit, stderrTail: stderr() };
};

const failureReason = ({ exitCode, timedOut, stderrTail }: DriverExit, timeoutMs: number): string | undefined => {
  if (timedOut) return `UI probe driver timed out after ${timeoutMs}ms`;
  if (exitCode === 0) return undefined;
  const detail = stderrTail.trim();
  switch (exitCode) {
    case EXIT_BAD_ARGS:
      return `UI probe driver received bad arguments: ${detail}`;
    case EXIT_NO_PLAYWRIGHT:
      return `Playwright is not available; run \`yarn playwright:install\` (${detail})`;
    case EXIT_NO_BROWSER:
      return `Chromium could not start; run \`yarn playwright:install\`. ${detail}`;
    default:
      return `UI probe driver exited with code ${exitCode ?? 'unknown'}: ${detail}`;
  }
};

const readScenarioResult = (
  scenario: UiProbeDriverInput['scenarios'][number], evidenceDir: string,
): UiProbeScenarioResult => {
  const { name, slug, route } = scenario;
  const missing: UiProbeScenarioResult = {
    name, slug, route, status: 'error', durationMs: 0, steps: [], error: 'no result.json',
  };
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(path.join(evidenceDir, scenario.slug, 'result.json'), 'utf8'));
    const parsed = uiProbeScenarioResultSchema.safeParse(raw);
    return parsed.success ? parsed.data : missing;
  } catch {
    return missing;
  }
};

export const runUiProbeDriver = async (params: RunUiProbeDriverParams): Promise<UiProbeDriverOutcome> => {
  const { input, evidenceDir, timeoutMs } = params;
  fs.mkdirSync(evidenceDir, { recursive: true });
  const scenariosFile = path.join(evidenceDir, 'scenarios.json');
  fs.writeFileSync(scenariosFile, JSON.stringify(input, null, 2));
  appendToLogFile('INFO', `ui-probe-driver.start scenarios=${input.scenarios.length} timeoutMs=${timeoutMs}`, LOG_CONTEXT);
  const driverExit = await spawnDriver(params, scenariosFile);
  const scenarios = input.scenarios.map(scenario => readScenarioResult(scenario, evidenceDir));
  const reason = failureReason(driverExit, timeoutMs);
  if (!reason) return { status: 'completed', scenarios };
  appendToLogFile('WARN', `ui-probe-driver.failed reason=${reason}`, LOG_CONTEXT);
  return { status: 'failed', reason, scenarios };
};
