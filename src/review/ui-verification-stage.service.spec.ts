import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import * as fs from 'fs';
import * as path from 'path';
import * as logFileWriter from '../common/logger/log-file-writer';
import { createTempDir } from '../common/testing/temp-dir';
import { ConfigurationError, ExecutionError } from '../common/utils/errors';
import * as runtimeAssets from '../common/utils/runtime-assets';
import { StageAgentService } from '../integrations/ai/stage-agent.service';
import { startDevServer } from './dev-server';
import { planUiProbes } from './ui-probe-planner';
import { computeDriverTimeoutMs, resolveNodeExecutable, runUiProbeDriver } from './ui-probe-driver-runner';
import { ensurePlaywrightReady } from './ui-probe-playwright-install';
import { resolveUiProbeRuntime } from './ui-probe-runtime';
import { UiVerificationRan, UiVerificationResult, UiVerificationStageService } from './ui-verification-stage.service';

jest.mock('./dev-server');
jest.mock('./ui-probe-planner');
jest.mock('./ui-probe-runtime');
jest.mock('./ui-probe-playwright-install');
jest.mock('./ui-probe-driver-runner', () => ({
  ...jest.requireActual('./ui-probe-driver-runner'),
  runUiProbeDriver: jest.fn(),
  resolveNodeExecutable: jest.fn(() => '/usr/bin/node'),
}));

const mockStartDevServer = jest.mocked(startDevServer);
const mockPlanUiProbes = jest.mocked(planUiProbes);
const mockRunUiProbeDriver = jest.mocked(runUiProbeDriver);
const mockResolveUiProbeRuntime = jest.mocked(resolveUiProbeRuntime);
const mockEnsurePlaywrightReady = jest.mocked(ensurePlaywrightReady);
const mockResolveNodeExecutable = jest.mocked(resolveNodeExecutable);

const uiConfig = { serve: { command: 'yarn dev', url: 'http://127.0.0.1:4173', readyTimeoutMs: 90_000 }, scenarioTimeoutMs: 30_000 };

const createMockScenarioResult = (slug: string, status: 'passed' | 'failed' = 'passed') => ({
  name: slug, slug, route: '/', status, durationMs: 1,
  steps: [{ index: 1, action: 'screenshot', status: 'passed' as const }],
});

const buildService = async (config: Record<string, unknown> = {}) => {
  const values: Record<string, unknown> = {
    'stages.review.verifyUi': uiConfig,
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

const skippedResult = { report: { status: 'skipped', reason: expect.any(String) } };

const ranResult = (result: UiVerificationResult | undefined): UiVerificationRan => {
  if (!result || !('evidence' in result)) throw new Error('expected UI verification to run');
  return result;
};

describe('UiVerificationStageService', () => {
  const stop = jest.fn();
  let evidenceDir: string;
  let logSpy: jest.SpyInstance;
  let exitSpy: jest.SpyInstance;
  const onProgress = jest.fn();

  const run = (service: UiVerificationStageService, force?: boolean) =>
    service.runIfEnabled({
      diff: 'DIFF', guidelines: ['g'], ticketContext: 'PROJ-1', repoDir: '/repo', evidenceDir, onProgress, force,
    });

  const progressLines = (): string[] => onProgress.mock.calls.map(([line]) => String(line));

  const skipMessages = () => logSpy.mock.calls.filter(([, message]) => String(message).includes('ui-verification.skip'));

  beforeEach(() => {
    jest.clearAllMocks();
    evidenceDir = path.join(createTempDir('ui-service'), 'evidence');
    stop.mockReset().mockResolvedValue(undefined);
    onProgress.mockReset();
    logSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
    exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    mockResolveNodeExecutable.mockReturnValue('/usr/bin/node');
    mockEnsurePlaywrightReady.mockResolvedValue({
      ok: true, playwrightRoot: '/root', reason: 'current', version: '1.0.0',
    });
    mockResolveUiProbeRuntime.mockReturnValue({ driverPath: '/d.js', playwrightRoot: '/root' });
    mockStartDevServer.mockResolvedValue({ url: uiConfig.serve.url, pid: 1, stop, outputTail: () => '' });
    mockPlanUiProbes.mockResolvedValue({ scenarios: [{ name: 'Title', route: '/', steps: [{ action: 'screenshot' }] }] });
    mockRunUiProbeDriver.mockResolvedValue({ status: 'completed', scenarios: [createMockScenarioResult('title')] });
  });

  afterEach(() => jest.restoreAllMocks());

  it.each([[undefined], [false]])('does nothing and logs at debug level when verifyUi is %s', async verifyUi => {
    const { service } = await buildService({ 'stages.review.verifyUi': verifyUi });
    await expect(run(service)).resolves.toBeUndefined();
    expect(mockStartDevServer).not.toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalledWith('DEBUG', expect.stringContaining('ui-verification.disabled'), 'ui-verification');
    expect(onProgress).not.toHaveBeenCalled();
  });

  it.each([
    [uiConfig, undefined, true],
    [false, undefined, false],
    [undefined, undefined, false],
    [false, true, true],
  ])('reports isEnabled for verifyUi %j with force %s as %s', async (verifyUi, force, expected) => {
    const { service } = await buildService({ 'stages.review.verifyUi': verifyUi });
    expect(service.isEnabled(force)).toBe(expected);
  });

  it.each([
    ['backend agent', { 'stages.review.backend': 'agent' }, "stages.review.backend: 'cli'"],
    ['default backend', { 'stages.review.backend': undefined }, "stages.review.backend: 'cli'"],
    ['provider openai', { 'stages.review.provider': 'openai' }, 'anthropic'],
  ])('skips once with a reason for %s', async (_label, config, expected) => {
    const { service } = await buildService(config);
    await expect(run(service)).resolves.toEqual(skippedResult);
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

  it('skips when the runtime cannot be resolved', async () => {
    mockResolveUiProbeRuntime.mockImplementation(() => {
      throw new ConfigurationError('asset missing');
    });
    const { service } = await buildService();
    await expect(run(service)).resolves.toEqual(skippedResult);
    expect(mockStartDevServer).not.toHaveBeenCalled();
    expect(skipMessages()[0][1]).toContain('asset missing');
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('skips before starting the server when no node executable is found', async () => {
    mockResolveNodeExecutable.mockImplementation(() => {
      throw new ConfigurationError('Node.js was not found on PATH');
    });
    const { service } = await buildService();
    await expect(run(service)).resolves.toEqual(skippedResult);
    expect(mockStartDevServer).not.toHaveBeenCalled();
    expect(skipMessages()[0][1]).toContain('Node.js was not found on PATH');
  });

  describe('in the single-binary build', () => {
    beforeEach(() => {
      jest.spyOn(runtimeAssets, 'isSeaRuntime').mockReturnValue(true);
    });

    it('installs Playwright before the dev server and announces the first-run install', async () => {
      mockEnsurePlaywrightReady.mockImplementation(async ({ onInstalling } = {}) => {
        onInstalling?.('1.65.2');
        return { ok: true, playwrightRoot: '/root', reason: 'missing', version: '1.65.2' };
      });
      const { service } = await buildService();

      await run(service);

      expect(mockEnsurePlaywrightReady).toHaveBeenCalledTimes(1);
      expect(mockEnsurePlaywrightReady.mock.invocationCallOrder[0])
        .toBeLessThan(mockStartDevServer.mock.invocationCallOrder[0]);
      expect(progressLines()).toContain('[ui-verification] installing Playwright 1.65.2 and Chromium');
    });

    it('announces the lock wait with the lock path', async () => {
      mockEnsurePlaywrightReady.mockImplementation(async ({ onWaitingForLock } = {}) => {
        onWaitingForLock?.('/root/.install.lock');
        return { ok: true, playwrightRoot: '/root', reason: 'current', version: '1.65.2' };
      });
      const { service } = await buildService();

      await run(service);

      expect(mockEnsurePlaywrightReady).toHaveBeenCalledTimes(1);
      expect(progressLines()).toContain(
        '[ui-verification] waiting for another wf install to finish (lock: /root/.install.lock)',
      );
    });

    it('hands the installed Playwright root to the driver', async () => {
      mockEnsurePlaywrightReady.mockResolvedValue({
        ok: true, playwrightRoot: '/installed-root', reason: 'current', version: '1.0.0',
      });
      const { service } = await buildService();

      await run(service);

      expect(mockRunUiProbeDriver).toHaveBeenCalledTimes(1);
      expect(mockRunUiProbeDriver.mock.calls[0][0].runtime).toEqual({
        driverPath: '/d.js', playwrightRoot: '/installed-root',
      });
    });

    it('prints no install line when the install is current', async () => {
      const { service } = await buildService();
      await run(service);
      expect(mockEnsurePlaywrightReady).toHaveBeenCalledTimes(1);
      expect(progressLines().join('\n')).not.toContain('installing Playwright');
      expect(mockStartDevServer).toHaveBeenCalledTimes(1);
    });

    it('skips with the install reason and never starts the dev server when the install fails', async () => {
      mockEnsurePlaywrightReady.mockResolvedValue({ ok: false, reason: 'npm ERR! offline' });
      const { service } = await buildService();

      await expect(run(service)).resolves.toEqual(skippedResult);

      expect(mockStartDevServer).not.toHaveBeenCalled();
      expect(skipMessages()[0][1]).toContain('npm ERR! offline');
      expect(progressLines().join('\n')).toContain('npm ERR! offline');
    });
  });

  it('does not touch the wf-owned Playwright install outside the single-binary build', async () => {
    jest.spyOn(runtimeAssets, 'isSeaRuntime').mockReturnValue(false);
    const { service } = await buildService();
    await run(service);
    expect(mockEnsurePlaywrightReady).not.toHaveBeenCalled();
  });

  it.each([[undefined], [true]])('passes dismissSelectors to the driver when force is %s', async force => {
    const dismissSelectors = ['[role=dialog] button:has-text("Close")'];
    const { service } = await buildService({ 'stages.review.verifyUi': { ...uiConfig, dismissSelectors } });

    await run(service, force);

    expect(mockRunUiProbeDriver.mock.calls[0][0].input.dismissSelectors).toEqual(dismissSelectors);
  });

  it('hands its progress callback to the planner', async () => {
    const { service } = await buildService({ 'stages.review.verifyUi': uiConfig });

    await run(service);

    expect(mockPlanUiProbes).toHaveBeenCalledWith(expect.objectContaining({ onProgress }));
  });

  it('keeps a market path in serve.url as the base url for planning and driving', async () => {
    const url = 'http://localhost:4173/en-za';
    const { service } = await buildService({ 'stages.review.verifyUi': { ...uiConfig, serve: { ...uiConfig.serve, url } } });

    await run(service);

    expect(mockPlanUiProbes).toHaveBeenCalledWith(expect.objectContaining({ baseUrl: url }));
    expect(mockRunUiProbeDriver.mock.calls[0][0].input.baseUrl).toBe(url);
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
    expect(result).toEqual(expect.objectContaining({ report: { status: 'ran', evidenceDir, scenarios: [createMockScenarioResult('title')] } }));
    expect(ranResult(result).evidence).toEqual({
      evidenceDir, baseUrl: 'http://127.0.0.1:4173', scenarios: [createMockScenarioResult('title')],
    });
    expect(stop).not.toHaveBeenCalled();
    await ranResult(result).stop();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(onProgress.mock.calls.map(([line]) => String(line)).join('\n')).toContain('[ui-verification]');
  });

  it('prints the resolved serve command once', async () => {
    const { service } = await buildService();
    await run(service);
    expect(progressLines().filter(line => line.includes('serving with:'))).toEqual([
      '[ui-verification] serving with: yarn dev',
    ]);
  });

  it('infers the dev command from package.json when verifyUi is true', async () => {
    const repoDir = createTempDir('ui-service-repo');
    fs.writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({ scripts: { dev: 'vite' } }));
    fs.writeFileSync(path.join(repoDir, 'yarn.lock'), '');
    const { service } = await buildService({ 'stages.review.verifyUi': true });

    await service.runIfEnabled({
      diff: 'DIFF', guidelines: ['g'], ticketContext: 'PROJ-1', repoDir, evidenceDir, onProgress,
    });

    expect(mockStartDevServer).toHaveBeenCalledTimes(1);
    expect(mockStartDevServer.mock.calls[0][0]).toMatchObject({
      command: 'yarn dev --port 47193', url: 'http://localhost:47193', cwd: repoDir, env: { PORT: '47193' },
    });
    expect(progressLines()).toContain('[ui-verification] serving with: yarn dev --port 47193');
  });

  it('skips with guidance when verifyUi is true and there is no dev script', async () => {
    const repoDir = createTempDir('ui-service-repo');
    fs.writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({ scripts: {} }));
    const { service } = await buildService({ 'stages.review.verifyUi': true });

    await expect(service.runIfEnabled({
      diff: 'DIFF', guidelines: ['g'], ticketContext: 'PROJ-1', repoDir, evidenceDir, onProgress,
    })).resolves.toEqual(skippedResult);

    expect(mockStartDevServer).not.toHaveBeenCalled();
    expect(skipMessages()[0][1]).toContain('add a dev script or set stages.review.verifyUi.serve.command');
  });

  it.each([[undefined], [false]])('runs when forced even though verifyUi is %s', async verifyUi => {
    const repoDir = createTempDir('ui-service-repo');
    fs.writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({ scripts: { dev: 'vite' } }));
    const { service } = await buildService({ 'stages.review.verifyUi': verifyUi });

    await service.runIfEnabled({
      diff: 'DIFF', guidelines: ['g'], ticketContext: 'PROJ-1', repoDir, evidenceDir, onProgress, force: true,
    });

    expect(mockStartDevServer).toHaveBeenCalledTimes(1);
  });

  it('keeps the configured serve block when forced', async () => {
    const { service } = await buildService();
    await run(service, true);
    expect(mockStartDevServer.mock.calls[0][0]).toMatchObject({ command: 'yarn dev', readyTimeoutMs: 90_000 });
  });

  it('falls back to the default port, url and PORT variable when serve has only a command', async () => {
    const { service } = await buildService({ 'stages.review.verifyUi': { serve: { command: 'yarn dev --port ${port}' } } });
    await run(service);
    expect(mockStartDevServer).toHaveBeenCalledWith({
      command: 'yarn dev --port 47193', url: 'http://localhost:47193', cwd: '/repo',
      readyTimeoutMs: 60_000, env: { PORT: '47193' },
    });
    expect(mockPlanUiProbes).toHaveBeenCalledWith(expect.objectContaining({ baseUrl: 'http://localhost:47193' }));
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
    await expect(run(service)).resolves.toEqual(skippedResult);
    expect(exitSpy).not.toHaveBeenCalled();
    expect(mockPlanUiProbes).not.toHaveBeenCalled();
    expect(skipMessages()[0][1]).toContain('Something already answers');
  });

  it('stops the server and skips when planning fails', async () => {
    mockPlanUiProbes.mockRejectedValue(new Error('planner exploded'));
    const { service } = await buildService();
    await expect(run(service)).resolves.toEqual(skippedResult);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(exitSpy).not.toHaveBeenCalled();
    expect(skipMessages()[0][1]).toContain('planner exploded');
  });

  it('stops the server and reports when the plan has no scenarios', async () => {
    mockPlanUiProbes.mockResolvedValue({ scenarios: [] });
    const { service } = await buildService();
    await expect(run(service)).resolves.toEqual(skippedResult);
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
    await expect(ranResult(result).stop()).resolves.toBeUndefined();
    expect(exitSpy).not.toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalledWith('WARN', expect.stringContaining('stop exploded'), 'ui-verification');
  });

  it('keeps partial results and warns when the driver fails', async () => {
    mockRunUiProbeDriver.mockResolvedValue({
      status: 'failed', reason: 'Chromium could not start', scenarios: [createMockScenarioResult('title', 'failed')],
    });
    const { service } = await buildService();
    const result = await run(service);
    expect(ranResult(result).evidence.scenarios).toHaveLength(1);
    expect(logSpy).toHaveBeenCalledWith('WARN', expect.stringContaining('Chromium could not start'), 'ui-verification');
    expect(stop).not.toHaveBeenCalled();
  });

  it('stops the server and skips when the driver call throws', async () => {
    mockRunUiProbeDriver.mockRejectedValue(new Error('spawn failed'));
    const { service } = await buildService();
    await expect(run(service)).resolves.toEqual(skippedResult);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(exitSpy).not.toHaveBeenCalled();
  });
});
