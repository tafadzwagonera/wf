import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import * as fs from 'fs';
import * as path from 'path';
import * as logFileWriter from '../common/logger/log-file-writer';
import { createTempDir } from '../common/testing/temp-dir';
import { ConfigurationError, ExecutionError } from '../common/utils/errors';
import { StageAgentService } from '../integrations/ai/stage-agent.service';
import { startDevServer } from './dev-server';
import { planUiProbes } from './ui-probe-planner';
import { computeDriverTimeoutMs, runUiProbeDriver } from './ui-probe-driver-runner';
import { resolveUiProbeRuntime } from './ui-probe-runtime';
import { UiVerificationStageService } from './ui-verification-stage.service';

jest.mock('./dev-server');
jest.mock('./ui-probe-planner');
jest.mock('./ui-probe-runtime');
jest.mock('./ui-probe-driver-runner', () => ({
  ...jest.requireActual('./ui-probe-driver-runner'),
  runUiProbeDriver: jest.fn(),
}));

const mockStartDevServer = jest.mocked(startDevServer);
const mockPlanUiProbes = jest.mocked(planUiProbes);
const mockRunUiProbeDriver = jest.mocked(runUiProbeDriver);
const mockResolveUiProbeRuntime = jest.mocked(resolveUiProbeRuntime);

const uiConfig = { serve: { command: 'yarn dev', url: 'http://127.0.0.1:4173', readyTimeoutMs: 90_000 }, scenarioTimeoutMs: 30_000 };

const createMockScenarioResult = (slug: string, status: 'passed' | 'failed' = 'passed') => ({
  name: slug, slug, route: '/', status, durationMs: 1,
  steps: [{ index: 1, action: 'screenshot', status: 'passed' as const }],
});

const buildService = async (config: Record<string, unknown> = {}) => {
  const values: Record<string, unknown> = {
    'stages.review.ui': uiConfig,
    'stages.review.backend': 'cli',
    'stages.review.provider': 'anthropic',
    ...config,
  };
  const module = await Test.createTestingModule({
    providers: [
      UiVerificationStageService,
      {
        provide: ConfigService,
        useValue: { get: jest.fn((key: string, fallback?: unknown) => values[key] ?? fallback) },
      },
      { provide: StageAgentService, useValue: { chatTurn: jest.fn() } },
    ],
  }).compile();
  return {
    service: module.get(UiVerificationStageService),
    stageAgentService: module.get(StageAgentService),
  };
};

describe('UiVerificationStageService', () => {
  const stop = jest.fn();
  let evidenceDir: string;
  let logSpy: jest.SpyInstance;
  let exitSpy: jest.SpyInstance;
  const onProgress = jest.fn();

  const run = (service: UiVerificationStageService) =>
    service.runIfEnabled({
      diff: 'DIFF', guidelines: ['g'], ticketContext: 'PROJ-1', repoDir: '/repo', evidenceDir, onProgress,
    });

  const skipMessages = () => logSpy.mock.calls.filter(([, message]) => String(message).includes('ui-verification.skip'));

  beforeEach(() => {
    jest.clearAllMocks();
    evidenceDir = path.join(createTempDir('ui-service'), 'evidence');
    stop.mockReset().mockResolvedValue(undefined);
    onProgress.mockReset();
    logSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
    exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    mockResolveUiProbeRuntime.mockReturnValue({ driverPath: '/d.js', playwrightRoot: '/root' });
    mockStartDevServer.mockResolvedValue({ url: uiConfig.serve.url, pid: 1, stop, outputTail: () => '' });
    mockPlanUiProbes.mockResolvedValue({ scenarios: [{ name: 'Title', route: '/', steps: [{ action: 'screenshot' }] }] });
    mockRunUiProbeDriver.mockResolvedValue({ status: 'completed', scenarios: [createMockScenarioResult('title')] });
  });

  afterEach(() => jest.restoreAllMocks());

  it('does nothing and logs at debug level when stages.review.ui is absent', async () => {
    const { service } = await buildService({ 'stages.review.ui': undefined });
    await expect(run(service)).resolves.toBeUndefined();
    expect(mockStartDevServer).not.toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalledWith('DEBUG', expect.stringContaining('ui-verification.disabled'), 'ui-verification');
    expect(onProgress).not.toHaveBeenCalled();
  });

  it.each([
    ['backend agent', { 'stages.review.backend': 'agent' }, "stages.review.backend: 'cli'"],
    ['default backend', { 'stages.review.backend': undefined }, "stages.review.backend: 'cli'"],
    ['provider openai', { 'stages.review.provider': 'openai' }, 'anthropic'],
  ])('skips once with a reason for %s', async (_label, config, expected) => {
    const { service } = await buildService(config);
    await expect(run(service)).resolves.toBeUndefined();
    expect(mockStartDevServer).not.toHaveBeenCalled();
    expect(skipMessages()).toHaveLength(1);
    expect(skipMessages()[0][1]).toContain(expected);
    expect(onProgress).toHaveBeenCalledTimes(1);
    expect(onProgress.mock.calls[0][0]).toContain('[ui-verification]');
  });

  it('logs the skip only to the agent log when no progress callback is given', async () => {
    const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const { service } = await buildService({ 'stages.review.backend': 'agent' });
    await service.runIfEnabled({
      diff: 'DIFF', guidelines: [], ticketContext: 'T', repoDir: '/repo', evidenceDir,
    });
    expect(consoleSpy.mock.calls).toHaveLength(0);
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(logSpy.mock.calls[0][0]).toBe('WARN');
    expect(logSpy.mock.calls[0][1]).toContain('ui-verification.skip');
    expect(logSpy.mock.calls[0][2]).toBe('ui-verification');
  });

  it('skips when the single-binary runtime is detected', async () => {
    mockResolveUiProbeRuntime.mockImplementation(() => {
      throw new ConfigurationError('UI verification is not available in the single-binary build yet');
    });
    const { service } = await buildService();
    await expect(run(service)).resolves.toBeUndefined();
    expect(mockStartDevServer).not.toHaveBeenCalled();
    expect(skipMessages()[0][1]).toContain('single-binary');
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('runs the full flow and returns evidence plus the server stop function', async () => {
    const { service, stageAgentService } = await buildService();
    fs.mkdirSync(evidenceDir, { recursive: true });
    fs.writeFileSync(path.join(evidenceDir, 'stale.txt'), 'old');

    const result = await run(service);

    expect(mockStartDevServer).toHaveBeenCalledWith({
      command: 'yarn dev', url: 'http://127.0.0.1:4173', cwd: '/repo', readyTimeoutMs: 90_000, env: { PORT: '4173' },
    });
    expect(mockPlanUiProbes).toHaveBeenCalledWith(expect.objectContaining({
      stageAgentService, diff: 'DIFF', guidelines: ['g'], ticketContext: 'PROJ-1', repoDir: '/repo', baseUrl: 'http://127.0.0.1:4173',
    }));
    const driverCall = mockRunUiProbeDriver.mock.calls[0][0];
    expect(driverCall.evidenceDir).toBe(evidenceDir);
    expect(driverCall.input).toEqual({
      baseUrl: 'http://127.0.0.1:4173', scenarioTimeoutMs: 30_000,
      scenarios: [{ name: 'Title', slug: 'title', route: '/', steps: [{ action: 'screenshot' }] }],
    });
    expect(driverCall.timeoutMs).toBe(computeDriverTimeoutMs(driverCall.input));
    expect(fs.existsSync(path.join(evidenceDir, 'stale.txt'))).toBe(false);
    expect(result?.evidence).toEqual({
      evidenceDir, baseUrl: 'http://127.0.0.1:4173', scenarios: [createMockScenarioResult('title')],
    });
    expect(stop).not.toHaveBeenCalled();
    await result?.stop();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(onProgress.mock.calls.map(([line]) => String(line)).join('\n')).toContain('[ui-verification]');
  });

  it('falls back to the default port, url and PORT variable when serve has only a command', async () => {
    const { service } = await buildService({ 'stages.review.ui': { serve: { command: 'yarn dev --port {port}' } } });
    await run(service);
    expect(mockStartDevServer).toHaveBeenCalledWith({
      command: 'yarn dev --port 47193', url: 'http://127.0.0.1:47193', cwd: '/repo',
      readyTimeoutMs: 60_000, env: { PORT: '47193' },
    });
    expect(mockPlanUiProbes).toHaveBeenCalledWith(expect.objectContaining({ baseUrl: 'http://127.0.0.1:47193' }));
  });

  it('de-duplicates scenario slugs', async () => {
    mockPlanUiProbes.mockResolvedValue({
      scenarios: [
        { name: 'Cart Badge', route: '/', steps: [{ action: 'screenshot' }] },
        { name: 'cart badge', route: '/', steps: [{ action: 'screenshot' }] },
      ],
    });
    const { service } = await buildService();
    await run(service);
    expect(mockRunUiProbeDriver.mock.calls[0][0].input.scenarios.map(scenario => scenario.slug)).toEqual([
      'cart-badge', 'cart-badge-2',
    ]);
  });

  it('skips without exiting the process when the dev server fails to start', async () => {
    mockStartDevServer.mockRejectedValue(new ExecutionError('Something already answers at http://127.0.0.1:4173'));
    const { service } = await buildService();
    await expect(run(service)).resolves.toBeUndefined();
    expect(exitSpy).not.toHaveBeenCalled();
    expect(mockPlanUiProbes).not.toHaveBeenCalled();
    expect(skipMessages()[0][1]).toContain('Something already answers');
  });

  it('stops the server and skips when planning fails', async () => {
    mockPlanUiProbes.mockRejectedValue(new Error('planner exploded'));
    const { service } = await buildService();
    await expect(run(service)).resolves.toBeUndefined();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(exitSpy).not.toHaveBeenCalled();
    expect(skipMessages()[0][1]).toContain('planner exploded');
  });

  it('stops the server and reports when the plan has no scenarios', async () => {
    mockPlanUiProbes.mockResolvedValue({ scenarios: [] });
    const { service } = await buildService();
    await expect(run(service)).resolves.toBeUndefined();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(mockRunUiProbeDriver).not.toHaveBeenCalled();
    expect(onProgress.mock.calls.map(([line]) => String(line)).join('\n')).toContain('no browser-reachable');
    expect(skipMessages()).toHaveLength(1);
    expect(skipMessages()[0][1]).toContain('no browser-reachable');
  });

  it('swallows a failing server stop and logs a warning', async () => {
    stop.mockRejectedValue(new Error('stop exploded'));
    const { service } = await buildService();
    const result = await run(service);
    await expect(result?.stop()).resolves.toBeUndefined();
    expect(exitSpy).not.toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalledWith('WARN', expect.stringContaining('stop exploded'), 'ui-verification');
  });

  it('keeps partial results and warns when the driver fails', async () => {
    mockRunUiProbeDriver.mockResolvedValue({
      status: 'failed', reason: 'Chromium could not start', scenarios: [createMockScenarioResult('title', 'failed')],
    });
    const { service } = await buildService();
    const result = await run(service);
    expect(result?.evidence.scenarios).toHaveLength(1);
    expect(logSpy).toHaveBeenCalledWith('WARN', expect.stringContaining('Chromium could not start'), 'ui-verification');
    expect(stop).not.toHaveBeenCalled();
  });

  it('stops the server and skips when the driver call throws', async () => {
    mockRunUiProbeDriver.mockRejectedValue(new Error('spawn failed'));
    const { service } = await buildService();
    await expect(run(service)).resolves.toBeUndefined();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(exitSpy).not.toHaveBeenCalled();
  });
});
