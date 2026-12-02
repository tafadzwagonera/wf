import * as fs from 'fs';
import * as path from 'path';
import { createTempDir } from '../common/testing/temp-dir';
import { UiProbeDriverInput } from '../common/types/ui-probe.schema';
import { runUiProbeDriver } from './ui-probe-driver-runner';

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
  afterEach(() => jest.restoreAllMocks());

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
    [3, 'yarn playwright:install'],
    [4, 'Chromium failed to launch: hint-sentinel'],
  ])('maps exit code %i to a reason naming the fix', async (code, expected) => {
    const { runtime, evidenceDir } = setup();
    const input = createMockInput({ fakeExitCode: code, fakeStderr: 'Chromium failed to launch: hint-sentinel' });
    const outcome = await runUiProbeDriver({ runtime, input, evidenceDir, timeoutMs: 15_000 });
    expect(outcome.status).toBe('failed');
    expect(outcome.status === 'failed' && outcome.reason).toContain(expected);
    expect(outcome.scenarios).toHaveLength(2);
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
