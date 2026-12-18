import * as path from 'node:path';
import { ConfigService } from '@nestjs/config';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { AiService, parseJsonResponse } from '../integrations/ai/ai.service';
import { StageAgentService } from '../integrations/ai/stage-agent.service';
import { UiDesignScreenshotsStageService } from '../review';
import { appendToLogFile } from '../common/logger/log-file-writer';
import { CliPresenter } from '../common/presentation/cli-presenter.service';
import {
  designConformanceResponseJsonSchema,
  designConformanceResponseSchema,
} from '../common/types/design-conformance.schema';
import type { AIRequest } from '../common/types/ai.schema';
import type { DesignConformanceFinding } from '../common/types/design-conformance.schema';
import type {
  WfAiProviderConfig, WfAiProviderName, WfBackendMode, WfImplementStageConfig,
} from '../common/types/config.schema';
import { resolveNestedBlockBackend } from '../config/nested-block-backend';
import type { UiDesignScreenshot } from '../common/types/ui-design-screenshot';
import { sliceHeadTail } from './plan-step-evidence-budget';

const LOG_CONTEXT = 'design-check';
const MAX_DIFF_CHARS = 80_000;
const CALL_TIMEOUT_IN_MS = 120_000;
const MAX_OUTPUT_TOKENS = 1024;

const taskInstructions = [
  'You are given one design screenshot (attached) and the code diff an engineer wrote to implement it.',
  'Compare the diff to the screenshot and list concrete deviations you can confirm from the diff alone:',
  'missing or extra elements, wrong copy or label casing, wrong component or affordance type,',
  'missing states, and clearly wrong layout structure.',
  'Do NOT guess exact pixel, colour, spacing, or typography values; only report them if the diff states a',
  'value that visibly contradicts the screenshot. Do NOT report style or naming preferences.',
  'Return {"findings":[]} when nothing contradicts the screenshot.',
].join('\n');

const buildPrompt = (diff: string, changedFiles: string[]): string => {
  const files = changedFiles.length > 0 ? changedFiles.map(file => `- ${file}`).join('\n') : '- (none listed)';
  return `## Changed files\n\n${files}\n\n## Diff\n\n${diff}\n\n## Your task\n\n${taskInstructions}`;
};

type DesignConformanceConfig = NonNullable<WfImplementStageConfig['designConformance']>;

type ConformanceTarget = { provider?: WfAiProviderName; model?: string; backend?: WfBackendMode };

type CheckParams = {
  paths: string[]; diff: string; changedFiles: string[]; repoDir?: string; requested?: boolean; passedPaths?: string[];
};

export type ConformanceCheckResult = { findings: DesignConformanceFinding[]; passedPaths: string[] };

type ScreenshotVerdict = { findings: DesignConformanceFinding[]; passed: boolean };

const emptyResult: ConformanceCheckResult = { findings: [], passedPaths: [] };

export const mergeDesignConformanceConfig = (
  cfg: DesignConformanceConfig | undefined, requested?: boolean,
): DesignConformanceConfig | undefined => (requested ? { ...cfg, enabled: true } : cfg);

export const findingKey = (finding: DesignConformanceFinding): string =>
  `${finding.screenshot}::${finding.area.trim().toLowerCase()}`;

export const diffPendingFindings = (
  previous: DesignConformanceFinding[], current: DesignConformanceFinding[],
): DesignConformanceFinding[] => {
  const previousKeys = new Set(previous.map(findingKey));
  return current.filter(finding => previousKeys.has(findingKey(finding)));
};

const fixPromptFooter = [
  '',
  'Fix only the deviations listed above and do not regress areas that already match the screenshots.',
  'Compare against the attached screenshots; do not invent exact values (pixels, colours, spacing) beyond what they show.',
  'After all edits are complete, run each verification command exactly as written.',
];

export const buildDesignConformanceFixPrompt = (
  args: { pending: DesignConformanceFinding[]; round: number; stallWindow?: number },
): string => {
  const { pending, round, stallWindow } = args;
  const stallTag = stallWindow === undefined ? '' : ` (stall window: ${stallWindow})`;
  const header = `Design conformance round ${round}${stallTag}: the implementation still deviates from the attached design screenshots.`;
  const lines = pending.flatMap(finding => [
    `Screenshot: ${path.basename(finding.screenshot)}`,
    `Area: ${finding.area}`,
    `Deviation: ${finding.deviation}`,
    '',
  ]);
  return [header, '', ...lines, ...fixPromptFooter].join('\n');
};

type CheckRun = { prompt: string; target: ConformanceTarget; repoDir?: string };

const visionProviders: WfAiProviderName[] = ['anthropic', 'openai'];

const stageBackends: WfBackendMode[] = ['agent', 'cli'];

const stageSystemPrompt = 'You compare design screenshots with code diffs and reply only with the requested JSON.';

const structuredOutput = { name: 'design_conformance', schema: designConformanceResponseJsonSchema };

const buildRequest = (screenshot: UiDesignScreenshot, prompt: string, target: ConformanceTarget): AIRequest => ({
  prompt, stage: 'implement', temperature: 0, maxTokens: MAX_OUTPUT_TOKENS,
  ...(target.provider && { provider: target.provider }), ...(target.model && { model: target.model }),
  context: { screenshots: [screenshot] },
  structuredOutput,
});

const isStageBackend = (backend: WfBackendMode | undefined): boolean =>
  Boolean(backend && stageBackends.includes(backend));

const toMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const withTimeout = async <T>(work: Promise<T>, timeoutInMs: number): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${timeoutInMs}ms`)), timeoutInMs);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
};

@Injectable()
export class UiDesignScreenshotConformanceService {
  constructor(
    private readonly aiService: AiService,
    private readonly configService: ConfigService,
    private readonly screenshotsStage: UiDesignScreenshotsStageService,
    @Optional() @Inject(StageAgentService) private readonly stageAgentService?: StageAgentService,
    @Optional() private readonly presenter: CliPresenter = new CliPresenter(),
  ) {}

  async check(params: CheckParams): Promise<ConformanceCheckResult> {
    const { paths, diff, changedFiles, repoDir, requested, passedPaths = [] } = params;
    const cfg = this.loadConfig(requested);
    if (!cfg?.enabled || paths.length === 0) return emptyResult;
    const target = this.resolveTarget(cfg);
    const skipReason = this.resolveSkipReason(diff, target);
    if (skipReason) {
      this.warn(`design conformance check skipped: ${skipReason}`);
      return emptyResult;
    }
    const screenshots = this.selectScreenshots(paths, { maxScreenshots: cfg.maxScreenshots, passedPaths });
    const prompt = buildPrompt(sliceHeadTail(diff, MAX_DIFF_CHARS), changedFiles);
    return this.checkSequentially(screenshots, { prompt, target, repoDir });
  }

  private loadConfig(requested: boolean | undefined): DesignConformanceConfig | undefined {
    return mergeDesignConformanceConfig(
      this.configService.get<DesignConformanceConfig>('stages.implement.designConformance'), requested,
    );
  }

  private resolveTarget(cfg: DesignConformanceConfig): ConformanceTarget {
    const implementProvider = this.configService.get<WfAiProviderName>('stages.implement.provider');
    const provider = cfg.provider ?? (cfg.model ? implementProvider : undefined);
    const backend = this.resolveBackend(cfg, implementProvider);
    appendToLogFile(
      'INFO',
      `design-check.backend provider=${provider ?? 'implement'} model=${cfg.model ?? 'unset'} backend=${backend}`,
      LOG_CONTEXT,
    );
    return { provider, model: cfg.model, backend };
  }

  private resolveBackend(cfg: DesignConformanceConfig, implementProvider: WfAiProviderName | undefined) {
    return resolveNestedBlockBackend({
      stageName: 'implement',
      block: cfg,
      stage: { provider: implementProvider, backend: this.configService.get<WfBackendMode>('stages.implement.backend') },
      providers: this.configService.get<WfAiProviderConfig[]>('ai.providers') ?? [],
    });
  }

  private resolveEffectiveProvider(target: ConformanceTarget): WfAiProviderName {
    return target.provider
      ?? this.configService.get<WfAiProviderName>('stages.implement.provider')
      ?? this.configService.get<WfAiProviderName>('ai.provider')
      ?? 'anthropic';
  }

  private resolveSkipReason(diff: string, target: ConformanceTarget): string | undefined {
    const provider = this.resolveEffectiveProvider(target);
    if (!visionProviders.includes(provider)) {
      return `provider '${provider}' cannot read screenshots; set designConformance.provider to anthropic or openai.`;
    }
    if (target.backend === 'agent' && provider === 'openai') {
      return "the OpenAI agent backend cannot read screenshots; use backend 'cli' or 'standard' with provider 'openai'.";
    }
    if (isStageBackend(target.backend) && !this.stageAgentService) {
      return `the '${target.backend}' backend is unavailable in this context.`;
    }
    return diff.trim() ? undefined : 'the diff is empty.';
  }

  private selectScreenshots(
    paths: string[], options: { maxScreenshots: number | undefined; passedPaths: string[] },
  ): UiDesignScreenshot[] {
    const limit = options.maxScreenshots ?? paths.length;
    const skipped = Math.max(0, paths.length - limit);
    if (skipped > 0) this.info(`maxScreenshots=${limit}: skipped ${skipped} of ${paths.length} screenshot(s).`);
    const selected = paths.slice(0, limit);
    const eligible = selected.filter(screenshotPath => !options.passedPaths.includes(screenshotPath));
    const alreadyPassed = selected.length - eligible.length;
    if (alreadyPassed > 0) this.info(`skipped ${alreadyPassed} of ${selected.length} screenshot(s) that already passed.`);
    return this.screenshotsStage.encodeFromPaths(eligible).screenshots;
  }

  private async checkSequentially(
    screenshots: UiDesignScreenshot[], run: CheckRun,
  ): Promise<ConformanceCheckResult> {
    const findings: DesignConformanceFinding[] = [];
    const passedPaths: string[] = [];
    for (const [index, screenshot] of screenshots.entries()) {
      this.presenter.tagged(
        LOG_CONTEXT, 'muted', `${index + 1}/${screenshots.length} ${path.basename(screenshot.path)}`, { indent: 2 },
      );
      const verdict = await this.checkOne(screenshot, run);
      findings.push(...verdict.findings);
      if (verdict.passed) passedPaths.push(screenshot.path);
    }
    return { findings, passedPaths };
  }

  private requestReply(screenshot: UiDesignScreenshot, run: CheckRun): Promise<{ content: string }> {
    const { prompt, target, repoDir } = run;
    if (!isStageBackend(target.backend) || !this.stageAgentService) {
      return this.aiService.execute(buildRequest(screenshot, prompt, target));
    }
    const provider = this.resolveEffectiveProvider(target);
    return this.stageAgentService.runScreenshotPrompt({
      prompt, systemPrompt: stageSystemPrompt, screenshots: [screenshot], structuredOutput, repoDir,
      backendOverride: target.backend,
      ...(provider === 'anthropic' || provider === 'openai' ? { providerOverride: provider } : {}),
      ...(target.model && { modelOverride: target.model }),
    });
  }

  private async checkOne(screenshot: UiDesignScreenshot, run: CheckRun): Promise<ScreenshotVerdict> {
    try {
      const response = await withTimeout(this.requestReply(screenshot, run), CALL_TIMEOUT_IN_MS);
      const { findings } = designConformanceResponseSchema.parse(parseJsonResponse(response.content));
      const tagged = findings.map(finding => ({ screenshot: screenshot.path, ...finding }));
      this.reportVerdict(screenshot.path, tagged);
      return { findings: tagged, passed: tagged.length === 0 };
    } catch (error) {
      this.warn(`check failed for ${screenshot.path}: ${toMessage(error)}`);
      return { findings: [], passed: false };
    }
  }

  private reportVerdict(screenshotPath: string, findings: DesignConformanceFinding[]): void {
    const name = path.basename(screenshotPath);
    if (findings.length === 0) {
      this.presenter.tagged(LOG_CONTEXT, 'success', `✔ passed ${name}`, { indent: 2, logToFile: false });
      appendToLogFile('INFO', `verdict=passed screenshot=${name}`, LOG_CONTEXT);
      return;
    }
    this.presenter.tagged(
      LOG_CONTEXT, 'warning', `✖ failed ${name} (${findings.length} deviation(s))`, { indent: 2, logToFile: false },
    );
    appendToLogFile('INFO', `verdict=failed screenshot=${name} deviations=${findings.length}`, LOG_CONTEXT);
    for (const finding of findings) this.reportDeviation(name, finding);
  }

  private reportDeviation(name: string, finding: DesignConformanceFinding): void {
    this.presenter.note('warning', `- ${finding.area}: ${finding.deviation}`, { indent: 4, logToFile: false });
    appendToLogFile('INFO', `deviation screenshot=${name} area=${finding.area} detail=${finding.deviation}`, LOG_CONTEXT);
  }

  private info(message: string): void {
    this.presenter.tagged(LOG_CONTEXT, 'muted', message, { indent: 2, context: LOG_CONTEXT });
  }

  private warn(message: string): void {
    this.presenter.tagged(LOG_CONTEXT, 'warning', message, { indent: 2, context: LOG_CONTEXT });
  }
}
