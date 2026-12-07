import * as childProcess from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { createTempDir } from '../common/testing/temp-dir';
import { UiProbeDriverInput } from '../common/types/ui-probe.schema';
import * as logFileWriter from '../common/logger/log-file-writer';
import { restoreEnv, withEnv } from '../common/testing/env';
import * as findExecutable from '../common/utils/find-executable-on-path';
import * as runtimeAssets from '../common/utils/runtime-assets';
import { computeDriverTimeoutMs, resolveNodeExecutable, runUiProbeDriver } from './ui-probe-driver-runner';
import { UI_PROBE_DRIVER_TIMEOUT_GRACE_MS } from '../common/constant';

jest.mock('child_process', () => {
  const actualChildProcess = jest.requireActual<typeof import('child_process')>('child_process');
  return { ...actualChildProcess, spawn: jest.fn(actualChildProcess.spawn) };
});

const fakeDriverSource = `
const fs = require('fs');
const path = require('path');
const [file, outDir] = process.argv.slice(2);
const input = JSON.parse(fs.readFileSync(file, 'utf8'));
fs.writeFileSync(path.join(outDir, 'env.txt'), process.env.WF_PLAYWRIGHT_ROOT + '|' + process.cwd());
if (input.fakeHang) {
  const grandchild = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(outDir, 'pids.txt'), process.pid + ',' + grandchild.pid);
  setInterval(() => {}, 1000);
}
const writeResult = (scenario) => {
  const dir = path.join(outDir, scenario.slug);
  fs.mkdirSync(dir, { recursive: true });
  const result = { name: scenario.name, slug: scenario.slug, route: scenario.route, status: 'passed', durationMs: 1, steps: [] };
  fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify(result));
};
for (const scenario of input.scenarios.slice(0, input.fakeWriteCount ?? input.scenarios.length)) writeResult(scenario);
if (input.fakeStderr) console.error(input.fakeStderr);
if (!input.fakeHang) process.exit(input.fakeExitCode ?? 0);
`;

const createMockInput = (extra: Record<string, unknown> = {}): UiProbeDriverInput => ({
  baseUrl: 'http://127.0.0.1:4173',
  scenarioTimeoutMs: 1000,
  scenarios: [
    { name: 'one', slug: 'one', route: '/', steps: [{ action: 'screenshot' }] },
    { name: 'two', slug: 'two', route: '/two', steps: [{ action: 'screenshot' }] },
  ],
  ...extra,
});

const setup = () => {
  const root = createTempDir('ui-runner');
  const driverPath = path.join(root, 'fake-driver.js');
  fs.writeFileSync(driverPath, fakeDriverSource);
  const evidenceDir = path.join(root, 'evidence');
  return { runtime: { driverPath, playwrightRoot: '/fake/root' }, evidenceDir };
};

describe('runUiProbeDriver', () => {
  afterEach(() => {
    restoreEnv();
    jest.restoreAllMocks();
  });

  it('returns completed scenarios read from result files and passes the Playwright root env', async () => {
    const { runtime, evidenceDir } = setup();
    const outcome = await runUiProbeDriver({ runtime, input: createMockInput(), evidenceDir, timeoutMs: 15_000 });
    expect(outcome.status).toBe('completed');
    expect(outcome.scenarios.map(scenario => [scenario.slug, scenario.status])).toEqual([['one', 'passed'], ['two', 'passed']]);
    expect(fs.readFileSync(path.join(evidenceDir, 'env.txt'), 'utf8')).toBe(`/fake/root|${fs.realpathSync(evidenceDir)}`);
    expect(JSON.parse(fs.readFileSync(path.join(evidenceDir, 'scenarios.json'), 'utf8')).baseUrl).toBe('http://127.0.0.1:4173');
  });

  it('marks a scenario without result.json as an error', async () => {
    const { runtime, evidenceDir } = setup();
    const outcome = await runUiProbeDriver({
      runtime, input: createMockInput({ fakeWriteCount: 1 }), evidenceDir, timeoutMs: 15_000,
    });
    expect(outcome.scenarios[1]).toMatchObject({ slug: 'two', status: 'error', error: 'no result.json' });
  });

  it('marks a scenario with an invalid result.json as an error', async () => {
    const { runtime, evidenceDir } = setup();
    fs.mkdirSync(path.join(evidenceDir, 'one'), { recursive: true });
    fs.writeFileSync(path.join(evidenceDir, 'one', 'result.json'), '{"status":"bogus"}');
    const outcome = await runUiProbeDriver({
      runtime, input: createMockInput({ fakeWriteCount: 0 }), evidenceDir, timeoutMs: 15_000,
    });
    expect(outcome.scenarios[0]).toMatchObject({ status: 'error', error: 'no result.json' });
  });

  it.each([
    [2, 'bad arguments'],
    [4, 'Chromium failed to launch: hint-sentinel'],
  ])('maps exit code %i to a reason naming the fix', async (code, expected) => {
    const { runtime, evidenceDir } = setup();
    const input = createMockInput({ fakeExitCode: code, fakeStderr: 'Chromium failed to launch: hint-sentinel' });
    const outcome = await runUiProbeDriver({ runtime, input, evidenceDir, timeoutMs: 15_000 });
    expect(outcome.status).toBe('failed');
    expect(outcome.status === 'failed' && outcome.reason).toContain(expected);
    expect(outcome.scenarios).toHaveLength(2);
  });

  it.each([[3], [4]])('exit code %i tells single-binary users to run wf setup:playwright', async code => {
    const { runtime, evidenceDir } = setup();
    const mockIsSea = jest.spyOn(runtimeAssets, 'isSeaRuntime').mockReturnValue(true);
    withEnv({ WF_NODE_PATH: process.execPath });
    const input = createMockInput({ fakeExitCode: code });
    const outcome = await runUiProbeDriver({ runtime, input, evidenceDir, timeoutMs: 15_000 });
    expect(mockIsSea).toHaveBeenCalled();
    expect(outcome.status).toBe('failed');
    const reason = outcome.status === 'failed' ? outcome.reason : '';
    expect(reason).toContain('wf setup:playwright');
    expect(reason).not.toContain('yarn');
  });

  it.each([[3], [4]])('exit code %i tells npm users to run yarn playwright:install', async code => {
    const { runtime, evidenceDir } = setup();
    const mockIsSea = jest.spyOn(runtimeAssets, 'isSeaRuntime').mockReturnValue(false);
    const input = createMockInput({ fakeExitCode: code });
    const outcome = await runUiProbeDriver({ runtime, input, evidenceDir, timeoutMs: 15_000 });
    expect(mockIsSea).toHaveBeenCalled();
    expect(outcome.status).toBe('failed');
    expect(outcome.status === 'failed' && outcome.reason).toContain('yarn playwright:install');
  });

  it('kills a hanging driver after the timeout and keeps partial results', async () => {
    const { runtime, evidenceDir } = setup();
    const input = createMockInput({ fakeHang: true, fakeWriteCount: 1 });
    const outcome = await runUiProbeDriver({ runtime, input, evidenceDir, timeoutMs: 800 });
    expect(outcome.status).toBe('failed');
    expect(outcome.status === 'failed' && outcome.reason).toContain('timed out after 800ms');
    expect(outcome.scenarios[0].status).toBe('passed');
    expect(outcome.scenarios[1].status).toBe('error');
    const pids = fs.readFileSync(path.join(evidenceDir, 'pids.txt'), 'utf8').split(',').map(Number);
    expect(pids).toHaveLength(2);
    await new Promise(resolve => setTimeout(resolve, 300));
    for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
  });
});

describe('computeDriverTimeoutMs', () => {
  it('budgets one scenario timeout per scenario, one for the warm-up and the grace period', () => {
    const input = createMockInput({ scenarioTimeoutMs: 1000 });

    expect(computeDriverTimeoutMs(input)).toBe(3 * 1000 + UI_PROBE_DRIVER_TIMEOUT_GRACE_MS);
  });
});

describe('resolveNodeExecutable', () => {
  afterEach(() => {
    restoreEnv();
    jest.restoreAllMocks();
  });

  it('uses the current executable outside the single-binary build', () => {
    jest.spyOn(runtimeAssets, 'isSeaRuntime').mockReturnValue(false);
    expect(resolveNodeExecutable()).toBe(process.execPath);
  });

  it('prefers WF_NODE_PATH in the single-binary build', () => {
    jest.spyOn(runtimeAssets, 'isSeaRuntime').mockReturnValue(true);
    withEnv({ WF_NODE_PATH: process.execPath });
    expect(resolveNodeExecutable()).toBe(process.execPath);
  });

  it('fails with a plain message when WF_NODE_PATH points to a missing file', () => {
    jest.spyOn(runtimeAssets, 'isSeaRuntime').mockReturnValue(true);
    const mockFind = jest.spyOn(findExecutable, 'findExecutableOnPath').mockReturnValue('/usr/local/bin/node');
    const missing = path.join(createTempDir('node-path-missing'), 'node');
    withEnv({ WF_NODE_PATH: missing });

    expect(() => resolveNodeExecutable()).toThrow(`Node.js was not found at WF_NODE_PATH (${missing})`);
    expect(mockFind.mock.calls).toHaveLength(0);
  });

  it('fails with a plain message when WF_NODE_PATH points to a non-executable file', () => {
    jest.spyOn(runtimeAssets, 'isSeaRuntime').mockReturnValue(true);
    const mockFind = jest.spyOn(findExecutable, 'findExecutableOnPath').mockReturnValue('/usr/local/bin/node');
    const plain = path.join(createTempDir('node-path-plain'), 'node');
    fs.writeFileSync(plain, '');
    fs.chmodSync(plain, 0o644);
    withEnv({ WF_NODE_PATH: plain });

    expect(() => resolveNodeExecutable()).toThrow(`Node.js was not found at WF_NODE_PATH (${plain})`);
    expect(mockFind.mock.calls).toHaveLength(0);
  });

  it('falls back to node on PATH in the single-binary build', () => {
    jest.spyOn(runtimeAssets, 'isSeaRuntime').mockReturnValue(true);
    withEnv({ WF_NODE_PATH: undefined });
    const mockFind = jest.spyOn(findExecutable, 'findExecutableOnPath').mockReturnValue('/usr/local/bin/node');

    expect(resolveNodeExecutable()).toBe('/usr/local/bin/node');
    expect(mockFind).toHaveBeenCalledTimes(1);
    expect(mockFind.mock.calls[0]).toEqual(['node']);
  });

  it('fails with a plain message when no node is available in the single-binary build', () => {
    jest.spyOn(runtimeAssets, 'isSeaRuntime').mockReturnValue(true);
    withEnv({ WF_NODE_PATH: undefined });
    jest.spyOn(findExecutable, 'findExecutableOnPath').mockReturnValue(undefined);
    expect(() => resolveNodeExecutable()).toThrow('Node.js was not found on PATH');
  });
});

describe('runUiProbeDriver diagnostics', () => {
  afterEach(() => {
    restoreEnv();
    jest.restoreAllMocks();
  });

  it('spawns the executable resolved from WF_NODE_PATH in the single-binary build', async () => {
    const { runtime, evidenceDir } = setup();
    const nodeLink = path.join(path.dirname(evidenceDir), 'node-link');
    fs.symlinkSync(process.execPath, nodeLink);
    jest.spyOn(runtimeAssets, 'isSeaRuntime').mockReturnValue(true);
    withEnv({ WF_NODE_PATH: nodeLink });
    const mockSpawn = jest.mocked(childProcess.spawn);
    mockSpawn.mockClear();

    await runUiProbeDriver({ runtime, input: createMockInput(), evidenceDir, timeoutMs: 15_000 });

    expect(mockSpawn).toHaveBeenCalledTimes(1);
    expect(mockSpawn.mock.calls[0][0]).toBe(nodeLink);
    expect((mockSpawn.mock.calls[0][1] as string[])[0]).toBe(runtime.driverPath);
  });

  it('spawns the resolved node executable with the driver path first', async () => {
    const { runtime, evidenceDir } = setup();
    const mockSpawn = jest.mocked(childProcess.spawn);
    mockSpawn.mockClear();

    await runUiProbeDriver({ runtime, input: createMockInput(), evidenceDir, timeoutMs: 15_000 });

    expect(mockSpawn).toHaveBeenCalledTimes(1);
    const [executable, args, options] = mockSpawn.mock.calls[0] as [string, string[], { env: NodeJS.ProcessEnv }];
    expect(executable).toBe(process.execPath);
    expect(args[0]).toBe(runtime.driverPath);
    expect(options.env.WF_PLAYWRIGHT_ROOT).toBe('/fake/root');
  });

  it('logs the node executable and Playwright root at DEBUG before spawning', async () => {
    const { runtime, evidenceDir } = setup();
    const mockLog = jest.spyOn(logFileWriter, 'appendToLogFile').mockReturnValue(undefined);

    await runUiProbeDriver({ runtime, input: createMockInput(), evidenceDir, timeoutMs: 15_000 });

    const debugLines = mockLog.mock.calls.filter(([level]) => level === 'DEBUG').map(([, message]) => message);
    expect(debugLines).toContain(`ui-probe-driver.spawn node=${process.execPath} playwrightRoot=/fake/root`);
  });
});
