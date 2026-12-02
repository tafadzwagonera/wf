import * as fs from 'fs';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DEV_SERVER_READY_TIMEOUT_MS, UI_PROBE_SCENARIO_TIMEOUT_MS } from '../common/constant';
import { appendToLogFile } from '../common/logger/log-file-writer';
import type { StageProgressCallback } from '../common/types/agent.schema';
import type { WfReviewUiConfig } from '../common/types/config.schema';
import type {
  UiEvidencePromptInput, UiProbeDriverInput, UiProbePlan, UiProbeScenarioResult,
} from '../common/types/ui-probe.schema';
import { executeAsyncWithCatch } from '../common/utils/execute-with-catch';
import { slugify } from '../agents/utils';
import { resolveDefaultStageBackend } from '../config/stage-backend-defaults';
import { StageAgentService } from '../integrations/ai/stage-agent.service';
import { DevServerHandle, startDevServer } from './dev-server';
import { UiProbeDriverOutcome, computeDriverTimeoutMs, runUiProbeDriver } from './ui-probe-driver-runner';
import { planUiProbes } from './ui-probe-planner';
import { resolveUiServe } from './resolve-ui-serve';
import { UiProbeRuntime, resolveUiProbeRuntime } from './ui-probe-runtime';

const LOG_CONTEXT = 'ui-verification';
const PROGRESS_PREFIX = '[ui-verification]';

export interface UiVerificationParams {
  diff: string;
  guidelines: string[];
  ticketContext: string;
  repoDir: string;
  evidenceDir: string;
  onProgress?: StageProgressCallback;
}

export interface UiVerificationResult {
  evidence: UiEvidencePromptInput;
  stop(): Promise<void>;
}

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

const describeScenario = (scenario: UiProbeScenarioResult): string => `${scenario.slug} ${scenario.status}`;

@Injectable()
export class UiVerificationStageService {
  constructor(
    private readonly configService: ConfigService,
    private readonly stageAgentService: StageAgentService,
  ) {}

  async runIfEnabled(params: UiVerificationParams): Promise<UiVerificationResult | undefined> {
    const ui = this.configService.get<WfReviewUiConfig>('stages.review.ui');
    if (!ui) {
      appendToLogFile('DEBUG', 'ui-verification.disabled reason=stages.review.ui not configured', LOG_CONTEXT);
      return undefined;
    }
    const gateReason = this.resolveGateReason();
    if (gateReason) return this.skip(gateReason, params);
    return this.execute(ui, params);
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

  private skip(reason: string, params: Pick<UiVerificationParams, 'onProgress'>): undefined {
    appendToLogFile('WARN', `ui-verification.skip reason=${reason}`, LOG_CONTEXT);
    const line = `${PROGRESS_PREFIX} skipped: ${reason}`;
    params.onProgress?.(line);
    return undefined;
  }

  private async execute(ui: WfReviewUiConfig, params: UiVerificationParams): Promise<UiVerificationResult | undefined> {
    const runtime = await attempt('UI probe runtime', resolveUiProbeRuntime);
    if (!runtime.ok) return this.skip(runtime.reason, params);
    const prepared = await attempt('evidence folder', () => this.recreateEvidenceDir(params.evidenceDir));
    if (!prepared.ok) return this.skip(prepared.reason, params);
    const server = await this.startServer(ui, params);
    if (!server.ok) return this.skip(server.reason, params);
    params.onProgress?.(`${PROGRESS_PREFIX} dev server ready at ${this.baseUrl(ui)}`);
    return this.probeWithServer({ ui, params, runtime: runtime.value, server: server.value });
  }

  private baseUrl(ui: WfReviewUiConfig): string {
    return resolveUiServe(ui.serve).url;
  }

  private startServer(ui: WfReviewUiConfig, params: UiVerificationParams): Promise<Attempt<DevServerHandle>> {
    const serve = resolveUiServe(ui.serve);
    return attempt('dev server', () => startDevServer({
      command: serve.command,
      url: serve.url,
      cwd: params.repoDir,
      readyTimeoutMs: ui.serve.readyTimeoutMs ?? DEV_SERVER_READY_TIMEOUT_MS,
      env: { PORT: String(serve.port) },
    }));
  }

  private recreateEvidenceDir(evidenceDir: string): void {
    fs.rmSync(evidenceDir, { recursive: true, force: true });
    fs.mkdirSync(evidenceDir, { recursive: true });
  }

  private async probeWithServer(context: {
    ui: WfReviewUiConfig; params: UiVerificationParams; runtime: UiProbeRuntime; server: DevServerHandle;
  }): Promise<UiVerificationResult | undefined> {
    const { ui, params, runtime, server } = context;
    const result = await this.planAndRun(ui, params, runtime);
    if (result.ok && result.value.length > 0) {
      const evidence = { evidenceDir: params.evidenceDir, baseUrl: this.baseUrl(ui), scenarios: result.value };
      return { evidence, stop: () => this.stopServer(server) };
    }
    await this.stopServer(server);
    return this.skip(result.ok ? 'no browser-reachable changes to verify' : result.reason, params);
  }

  private async stopServer(server: DevServerHandle): Promise<void> {
    const stopped = await attempt('dev server stop', () => server.stop());
    if (!stopped.ok) appendToLogFile('WARN', `ui-verification.stop_failed reason=${stopped.reason}`, LOG_CONTEXT);
  }

  private planProbes(ui: WfReviewUiConfig, params: UiVerificationParams): Promise<Attempt<UiProbePlan>> {
    return attempt('probe planning', () => planUiProbes({
      stageAgentService: this.stageAgentService,
      diff: params.diff,
      guidelines: params.guidelines,
      ticketContext: params.ticketContext,
      repoDir: params.repoDir,
      baseUrl: this.baseUrl(ui),
    }));
  }

  private async planAndRun(
    ui: WfReviewUiConfig, params: UiVerificationParams, runtime: UiProbeRuntime,
  ): Promise<Attempt<UiProbeScenarioResult[]>> {
    const plan = await this.planProbes(ui, params);
    if (!plan.ok) return plan;
    if (plan.value.scenarios.length === 0) return { ok: true, value: [] };
    params.onProgress?.(`${PROGRESS_PREFIX} running ${plan.value.scenarios.length} scenario(s)`);
    return this.runDriver(ui, params, runtime, plan.value);
  }

  private async runDriver(
    ui: WfReviewUiConfig, params: UiVerificationParams, runtime: UiProbeRuntime, plan: UiProbePlan,
  ): Promise<Attempt<UiProbeScenarioResult[]>> {
    const input: UiProbeDriverInput = {
      baseUrl: this.baseUrl(ui),
      scenarioTimeoutMs: ui.scenarioTimeoutMs ?? UI_PROBE_SCENARIO_TIMEOUT_MS,
      scenarios: buildUniqueSlugs(plan),
    };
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
