import * as fs from 'fs';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DEV_SERVER_READY_TIMEOUT_MS, UI_PROBE_SCENARIO_TIMEOUT_MS } from '../common/constant';
import { appendToLogFile } from '../common/logger/log-file-writer';
import type { StageProgressCallback } from '../common/types/agent.schema';
import type { WfReviewUiConfig } from '../common/types/config.schema';
import type {
  UiEvidencePromptInput, UiProbeDriverInput, UiProbePlan, UiProbeScenarioResult, UiVerificationReport,
} from '../common/types/ui-probe.schema';
import { executeAsyncWithCatch } from '../common/utils/execute-with-catch';
import { isSeaRuntime } from '../common/utils/runtime-assets';
import { slugify } from '../agents/utils';
import { resolveDefaultStageBackend } from '../config/stage-backend-defaults';
import { StageAgentService } from '../integrations/ai/stage-agent.service';
import { DevServerHandle, startDevServer } from './dev-server';
import {
  UiProbeDriverOutcome, computeDriverTimeoutMs, resolveNodeExecutable, runUiProbeDriver,
} from './ui-probe-driver-runner';
import { ensurePlaywrightReady } from './ui-probe-playwright-install';
import { planUiProbes } from './ui-probe-planner';
import { EnabledVerifyUiConfig, ResolvedUiServe, resolveUiServe } from './resolve-ui-serve';
import { UiProbeRuntime, resolveUiProbeRuntime } from './ui-probe-runtime';

const LOG_CONTEXT = 'ui-verification';
const PROGRESS_PREFIX = '[ui-verification]';

export interface UiVerificationParams {
  diff: string;
  guidelines: string[];
  ticketContext: string;
  repoDir: string;
  evidenceDir: string;
  force?: boolean;
  onProgress?: StageProgressCallback;
}

export interface UiVerificationRan {
  report: Extract<UiVerificationReport, { status: 'ran' }>;
  evidence: UiEvidencePromptInput;
  stop(): Promise<void>;
}

export interface UiVerificationSkipped {
  report: Extract<UiVerificationReport, { status: 'skipped' }>;
}

export type UiVerificationResult = UiVerificationRan | UiVerificationSkipped;

type Attempt<T> = { ok: true; value: T } | { ok: false; reason: string };

const describeError = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const attempt = async <T>(label: string, fn: () => Promise<T> | T): Promise<Attempt<T>> => {
  const [success, failure] = await executeAsyncWithCatch<Attempt<T>, Attempt<T>>({
    fn: async () => ({ ok: true, value: await fn() }),
    onError: error => ({ ok: false, reason: `${label} failed: ${describeError(error)}` }),
  });
  return success ?? failure;
};

const buildUniqueSlugs = (plan: UiProbePlan): UiProbeDriverInput['scenarios'] => {
  const used = new Set<string>();
  return plan.scenarios.map(scenario => {
    const base = slugify(scenario.name) || 'scenario';
    let slug = base;
    for (let suffix = 2; used.has(slug); suffix++) slug = `${base}-${suffix}`;
    used.add(slug);
    return { ...scenario, slug };
  });
};

const buildDriverInput = ({ baseUrl, ui, plan }: {
  baseUrl: string; ui: WfReviewUiConfig; plan: UiProbePlan;
}): UiProbeDriverInput => ({
  baseUrl,
  scenarioTimeoutMs: ui.scenarioTimeoutMs ?? UI_PROBE_SCENARIO_TIMEOUT_MS,
  dismissSelectors: ui.dismissSelectors,
  scenarios: buildUniqueSlugs(plan),
});

const withPlaywrightRoot = (runtime: UiProbeRuntime, playwrightRoot: string | undefined): UiProbeRuntime => ({
  ...runtime,
  playwrightRoot: playwrightRoot ?? runtime.playwrightRoot,
});

const describeScenario = (scenario: UiProbeScenarioResult): string => `${scenario.slug} ${scenario.status}`;

@Injectable()
export class UiVerificationStageService {
  constructor(
    private readonly configService: ConfigService,
    private readonly stageAgentService: StageAgentService,
  ) {}

  isEnabled(force: boolean | undefined): boolean {
    return this.resolveVerifyUi(force) !== undefined;
  }

  async runIfEnabled(params: UiVerificationParams): Promise<UiVerificationResult | undefined> {
    const verifyUi = this.resolveVerifyUi(params.force);
    if (!verifyUi) {
      appendToLogFile('DEBUG', 'ui-verification.disabled reason=stages.review.verifyUi not enabled', LOG_CONTEXT);
      return undefined;
    }
    const gateReason = this.resolveGateReason();
    if (gateReason) return this.skip(gateReason, params);
    return this.execute(verifyUi, params);
  }

  private resolveVerifyUi(force: boolean | undefined): EnabledVerifyUiConfig | undefined {
    const configured = this.configService.get<EnabledVerifyUiConfig | false>('stages.review.verifyUi');
    if (!force) return configured || undefined;
    return typeof configured === 'object' ? configured : true;
  }

  private resolveGateReason(): string | undefined {
    const backend = this.configService.get<string>('stages.review.backend', resolveDefaultStageBackend('review'));
    if (backend !== 'cli') {
      return `review backend is '${backend}'; UI verification needs stages.review.backend: 'cli'`;
    }
    const provider = this.configService.get<string>('stages.review.provider')
      ?? this.configService.get<string>('ai.provider', 'anthropic');
    return provider === 'anthropic' ? undefined : `review provider is '${provider}'; UI verification needs anthropic`;
  }

  private skip(reason: string, params: Pick<UiVerificationParams, 'onProgress'>): UiVerificationSkipped {
    appendToLogFile('WARN', `ui-verification.skip reason=${reason}`, LOG_CONTEXT);
    const line = `${PROGRESS_PREFIX} skipped: ${reason}`;
    params.onProgress?.(line);
    return { report: { status: 'skipped', reason } };
  }

  private async execute(
    verifyUi: EnabledVerifyUiConfig, params: UiVerificationParams,
  ): Promise<UiVerificationResult> {
    const ui: WfReviewUiConfig = typeof verifyUi === 'object' ? verifyUi : {};
    const prepared = await this.prepare(verifyUi, params);
    if (!prepared.ok) return this.skip(prepared.reason, params);
    const { runtime, serve } = prepared.value;
    params.onProgress?.(`${PROGRESS_PREFIX} serving with: ${serve.command}`);
    const server = await this.startServer(ui, serve);
    if (!server.ok) return this.skip(server.reason, params);
    params.onProgress?.(`${PROGRESS_PREFIX} dev server ready at ${serve.url}`);
    return this.probeWithServer({ ui, serve, params, runtime, server: server.value });
  }

  private async prepare(
    verifyUi: EnabledVerifyUiConfig, params: UiVerificationParams,
  ): Promise<Attempt<{ runtime: UiProbeRuntime; serve: ResolvedUiServe }>> {
    const runtime = await attempt('UI probe runtime', resolveUiProbeRuntime);
    if (!runtime.ok) return runtime;
    const node = await attempt('Node.js lookup', resolveNodeExecutable);
    if (!node.ok) return node;
    const serve = resolveUiServe(verifyUi, params.repoDir);
    if (!serve.ok) return serve;
    const playwright = await this.ensurePlaywright(params);
    if (!playwright.ok) return playwright;
    const folder = await attempt('evidence folder', () => this.recreateEvidenceDir(params.evidenceDir));
    if (!folder.ok) return folder;
    return { ok: true, value: { runtime: withPlaywrightRoot(runtime.value, playwright.value), serve: serve.value } };
  }

  private async ensurePlaywright(params: UiVerificationParams): Promise<Attempt<string | undefined>> {
    if (!isSeaRuntime()) return { ok: true, value: undefined };
    const result = await ensurePlaywrightReady({
      onInstalling: version => params.onProgress?.(`${PROGRESS_PREFIX} installing Playwright ${version} and Chromium`),
      onWaitingForLock: lockPath =>
        params.onProgress?.(`${PROGRESS_PREFIX} waiting for another wf install to finish (lock: ${lockPath})`),
    });
    return result.ok ? { ok: true, value: result.playwrightRoot } : result;
  }

  private startServer(ui: WfReviewUiConfig, serve: ResolvedUiServe): Promise<Attempt<DevServerHandle>> {
    return attempt('dev server', () => startDevServer({
      command: serve.command,
      url: serve.url,
      cwd: serve.cwd,
      readyTimeoutMs: ui.serve?.readyTimeoutMs ?? DEV_SERVER_READY_TIMEOUT_MS,
      env: serve.env,
    }));
  }

  private recreateEvidenceDir(evidenceDir: string): void {
    fs.rmSync(evidenceDir, { recursive: true, force: true });
    fs.mkdirSync(evidenceDir, { recursive: true });
  }

  private async probeWithServer(context: {
    ui: WfReviewUiConfig; serve: ResolvedUiServe; params: UiVerificationParams;
    runtime: UiProbeRuntime; server: DevServerHandle;
  }): Promise<UiVerificationResult> {
    const { ui, serve, params, runtime, server } = context;
    const result = await this.planAndRun({ ui, baseUrl: serve.url, params, runtime });
    if (result.ok && result.value.length > 0) {
      const evidence = { evidenceDir: params.evidenceDir, baseUrl: serve.url, scenarios: result.value };
      const report = { status: 'ran' as const, evidenceDir: params.evidenceDir, scenarios: result.value };
      return { report, evidence, stop: () => this.stopServer(server) };
    }
    await this.stopServer(server);
    return this.skip(result.ok ? 'no browser-reachable changes to verify' : result.reason, params);
  }

  private async stopServer(server: DevServerHandle): Promise<void> {
    const stopped = await attempt('dev server stop', () => server.stop());
    if (!stopped.ok) appendToLogFile('WARN', `ui-verification.stop_failed reason=${stopped.reason}`, LOG_CONTEXT);
  }

  private planProbes(baseUrl: string, params: UiVerificationParams): Promise<Attempt<UiProbePlan>> {
    return attempt('probe planning', () => planUiProbes({
      stageAgentService: this.stageAgentService,
      diff: params.diff,
      guidelines: params.guidelines,
      ticketContext: params.ticketContext,
      repoDir: params.repoDir,
      baseUrl,
      onProgress: params.onProgress,
    }));
  }

  private async planAndRun(context: {
    ui: WfReviewUiConfig; baseUrl: string; params: UiVerificationParams; runtime: UiProbeRuntime;
  }): Promise<Attempt<UiProbeScenarioResult[]>> {
    const { params } = context;
    const plan = await this.planProbes(context.baseUrl, params);
    if (!plan.ok) return plan;
    if (plan.value.scenarios.length === 0) return { ok: true, value: [] };
    params.onProgress?.(`${PROGRESS_PREFIX} running ${plan.value.scenarios.length} scenario(s)`);
    return this.runDriver({ ...context, plan: plan.value });
  }

  private async runDriver(context: {
    ui: WfReviewUiConfig; baseUrl: string; params: UiVerificationParams; runtime: UiProbeRuntime; plan: UiProbePlan;
  }): Promise<Attempt<UiProbeScenarioResult[]>> {
    const { ui, baseUrl, params, runtime, plan } = context;
    const input = buildDriverInput({ baseUrl, ui, plan });
    const outcome = await attempt('probe driver', () => runUiProbeDriver({
      runtime, input, evidenceDir: params.evidenceDir, timeoutMs: computeDriverTimeoutMs(input),
    }));
    if (!outcome.ok) return outcome;
    this.reportOutcome(outcome.value, params);
    return { ok: true, value: outcome.value.scenarios };
  }

  private reportOutcome(outcome: UiProbeDriverOutcome, params: UiVerificationParams): void {
    if (outcome.status === 'failed') {
      appendToLogFile('WARN', `ui-verification.driver_failed reason=${outcome.reason}`, LOG_CONTEXT);
      params.onProgress?.(`${PROGRESS_PREFIX} driver problem: ${outcome.reason}`);
    }
    for (const scenario of outcome.scenarios) params.onProgress?.(`${PROGRESS_PREFIX} ${describeScenario(scenario)}`);
  }
}
