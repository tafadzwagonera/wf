import { ConfigService } from '@nestjs/config';
import { Injectable } from '@nestjs/common';
import { AiService, parseJsonResponse } from '../integrations/ai/ai.service';
import { StageAgentService } from '../integrations/ai/stage-agent.service';
import { buildReviewApprovalPrompt, reviewApprovalSystemPrompt } from '../integrations/ai/prompt-fragments';
import { appendToLogFile } from '../common/logger/log-file-writer';
import {
  reviewApprovalResponseJsonSchema,
  reviewApprovalResponseSchema,
  type CodeIssue,
} from '../common/types/review.schema';
import type { WfAiProviderConfig, WfAiProviderName, WfBackendMode, WfReviewApprovalConfig } from '../common/types/config.schema';
import { isAgentProvider, resolveNestedBlockBackend } from '../config/nested-block-backend';

const LOG_CONTEXT = 'review-stage';

const structuredOutput = { name: 'review_approval', schema: reviewApprovalResponseJsonSchema };

const UNSET_MODEL_LABEL = 'review-stage-default';
const UNSET_LABEL = 'default';

type ApprovalTarget = { provider?: WfAiProviderName; model?: string; backend?: WfBackendMode };

type ReplyRun = { prompt: string; repoDir?: string; target: ApprovalTarget };

type DecideParams = { issues: CodeIssue[]; diff: string; repoDir?: string };

type ApprovalDecision = { approved: boolean; approvalReason?: string };

const isStageBackend = (backend: WfBackendMode | undefined): boolean => backend === 'agent' || backend === 'cli';

const toMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

@Injectable()
export class ModelApprovalService {
  constructor(
    private readonly aiService: AiService,
    private readonly configService: ConfigService,
    private readonly stageAgentService: StageAgentService,
  ) {}

  isConfigured(): boolean {
    return Boolean(this.loadConfig());
  }

  async decide(params: DecideParams): Promise<ApprovalDecision> {
    try {
      const target = this.resolveTarget();
      this.logStarted(target);
      const decision = await this.requestDecision(params, target);
      appendToLogFile('INFO', `review-stage.approval_completed approved=${decision.approved}`, LOG_CONTEXT);
      return decision;
    } catch (error) {
      appendToLogFile('ERROR', `review-stage.approval_failed error=${toMessage(error)}`, LOG_CONTEXT);
      throw error;
    }
  }

  private logStarted(target: ApprovalTarget): void {
    const provider = target.provider ?? UNSET_LABEL;
    const model = target.model ?? UNSET_MODEL_LABEL;
    const backend = target.backend ?? UNSET_LABEL;
    const message = `review-stage.approval_started provider=${provider} model=${model} backend=${backend}`;
    appendToLogFile('INFO', message, LOG_CONTEXT);
  }

  private loadConfig(): WfReviewApprovalConfig | undefined {
    return this.configService.get<WfReviewApprovalConfig>('stages.review.approval');
  }

  private resolveTarget(): ApprovalTarget {
    const cfg = this.loadConfig();
    const reviewProvider = this.configService.get<WfAiProviderName>('stages.review.provider');
    return {
      provider: cfg?.provider ?? reviewProvider,
      model: cfg?.model ?? (cfg?.provider ? undefined : this.configService.get<string>('stages.review.model')),
      backend: this.resolveApprovalBackend(cfg, reviewProvider),
    };
  }

  private resolveApprovalBackend(
    cfg: WfReviewApprovalConfig | undefined,
    reviewProvider: WfAiProviderName | undefined,
  ): WfBackendMode | undefined {
    return resolveNestedBlockBackend({
      stageName: 'review',
      block: cfg,
      stage: { provider: reviewProvider, backend: this.configService.get<WfBackendMode>('stages.review.backend') },
      providers: this.configService.get<WfAiProviderConfig[]>('ai.providers') ?? [],
    });
  }

  private async requestDecision(params: DecideParams, target: ApprovalTarget): Promise<ApprovalDecision> {
    const prompt = buildReviewApprovalPrompt({ issues: params.issues, diff: params.diff });
    const { content } = await this.requestReply({ prompt, repoDir: params.repoDir, target });
    const { approved, approvalReason } = reviewApprovalResponseSchema.parse(parseJsonResponse(content));
    return { approved, ...(approvalReason && { approvalReason }) };
  }

  private requestReply(run: ReplyRun): Promise<{ content: string }> {
    const { target } = run;
    return !isStageBackend(target.backend) || !isAgentProvider(target.provider)
      ? this.requestFromProvider(run)
      : this.requestFromStageAgent({ ...run, provider: target.provider });
  }

  private requestFromProvider({ prompt, target }: ReplyRun): Promise<{ content: string }> {
    return this.aiService.execute({
      prompt, systemPrompt: reviewApprovalSystemPrompt, stage: 'review', temperature: 0, structuredOutput,
      ...(target.provider && { provider: target.provider }),
      ...(target.model && { model: target.model }),
    });
  }

  private requestFromStageAgent(run: ReplyRun & { provider: 'anthropic' | 'openai' }): Promise<{ content: string }> {
    const { prompt, repoDir, target, provider } = run;
    return this.stageAgentService.runApprovalPrompt({
      prompt, systemPrompt: reviewApprovalSystemPrompt, structuredOutput, repoDir,
      backendOverride: target.backend,
      providerOverride: provider,
      ...(target.model && { modelOverride: target.model }),
    });
  }
}
