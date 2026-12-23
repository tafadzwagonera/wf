import { ConfigService } from '@nestjs/config';
import { Injectable } from '@nestjs/common';
import { AiService, parseJsonResponse } from '../integrations/ai/ai.service';
import { StageAgentService } from '../integrations/ai/stage-agent.service';
import {
  buildReviewResolutionDecisionPrompt,
  reviewResolutionDecisionSystemPrompt,
} from '../integrations/ai/prompt-fragments';
import { appendToLogFile } from '../common/logger/log-file-writer';
import { AiProviderError, AppError, ExecutionError, ValidationError } from '../common/errors/app.error';
import { toErrorMessage } from '../common/utils/errors';
import { formatZodError, isZodErrorLike } from '../common/utils/zod-error.util';
import {
  buildResolutionDecisionOutputSchema,
  reviewResolutionDecisionSchema,
  type CodeIssue,
} from '../common/types/review.schema';
import type { WfAiProviderName, WfBackendMode } from '../common/types/config.schema';
import { isAgentProvider, isStageBackend } from '../config/nested-block-backend';
import { resolveDefaultStageBackend } from '../config/stage-backend-defaults';
import { ModelApprovalService, type ApprovalTarget } from '../review/model-approval.service';
import { ReviewStageService } from '../review/review-stage.service';
import type { ReviewResolutionChoice } from '../review/review-resolution-menu';

const LOG_CONTEXT = 'review-stage';

const FAILURE_PREFIX = 'Review resolution decision failed';

const UNSET_LABEL = 'default';

type DecideParams = {
  issues: CodeIssue[];
  diff: string;
  repoDir: string;
  allowedChoices: ReviewResolutionChoice[];
};

type ReplyRun = {
  prompt: string;
  repoDir: string;
  target: ApprovalTarget;
  structuredOutput: { name: string; schema: Record<string, unknown> };
};

const toStructuredOutput = (choices: readonly ReviewResolutionChoice[]): ReplyRun['structuredOutput'] => ({
  name: 'review_resolution_decision',
  schema: buildResolutionDecisionOutputSchema(choices),
});

const withMessage = <T extends AppError>(error: T, message: string): T => {
  const copy: T = Object.assign(Object.create(Object.getPrototypeOf(error)), error);
  Object.defineProperties(copy, {
    message: { value: message, writable: true, configurable: true },
    stack: { value: error.stack, writable: true, configurable: true },
  });
  return copy;
};

const toFailure = (error: unknown): Error => {
  const message = `${FAILURE_PREFIX}: ${toErrorMessage(error)}`;
  if (error instanceof AppError) return withMessage(error, message);
  if (isZodErrorLike(error)) {
    return new AiProviderError(`${FAILURE_PREFIX}: ${formatZodError(error)}`, { error: toErrorMessage(error) }, true, 'parse');
  }
  if (error instanceof SyntaxError) return new AiProviderError(message, { error: toErrorMessage(error) }, true, 'parse');
  return new ExecutionError(message);
};

@Injectable()
export class ReviewResolutionDecisionService {
  constructor(
    private readonly modelApprovalService: ModelApprovalService,
    private readonly configService: ConfigService,
    private readonly aiService: AiService,
    private readonly stageAgentService: StageAgentService,
    private readonly reviewStageService: ReviewStageService,
  ) {}

  async decide(params: DecideParams): Promise<ReviewResolutionChoice> {
    try {
      const target = this.resolveTarget();
      this.logStarted(target);
      return await this.requestChoice(params, target);
    } catch (error) {
      appendToLogFile('ERROR', `review-stage.resolution_decision_failed error=${toErrorMessage(error).replaceAll('\n', ' | ')}`, LOG_CONTEXT);
      throw toFailure(error);
    }
  }

  private resolveTarget(): ApprovalTarget {
    if (this.modelApprovalService.isConfigured()) return this.modelApprovalService.resolveTarget();
    return {
      provider: this.configService.get<WfAiProviderName>('stages.review.provider'),
      model: this.configService.get<string>('stages.review.model'),
      backend: this.configService.get<WfBackendMode>('stages.review.backend', resolveDefaultStageBackend('review')),
    };
  }

  private logStarted(target: ApprovalTarget): void {
    const message = `review-stage.resolution_decision_started provider=${target.provider ?? UNSET_LABEL} `
      + `model=${target.model ?? UNSET_LABEL}`;
    appendToLogFile('INFO', message, LOG_CONTEXT);
  }

  private async requestChoice(params: DecideParams, target: ApprovalTarget): Promise<ReviewResolutionChoice> {
    const diff = await this.reviewStageService.summariseOversizedDiff(params.diff, { repoDir: params.repoDir });
    const prompt = buildReviewResolutionDecisionPrompt({ ...params, diff });
    const structuredOutput = toStructuredOutput(params.allowedChoices);
    const { content } = await this.requestReply({ prompt, repoDir: params.repoDir, target, structuredOutput });
    const { choice, reason } = reviewResolutionDecisionSchema.parse(parseJsonResponse(content));
    if (!params.allowedChoices.includes(choice)) {
      throw new ValidationError(
        `Model chose '${choice}', which is not one of: ${params.allowedChoices.join(', ')}`,
      );
    }
    const completed = `review-stage.resolution_decision_completed choice=${choice} reason=${(reason ?? '').replaceAll('\n', ' | ')}`;
    appendToLogFile('INFO', completed, LOG_CONTEXT);
    return choice;
  }

  private requestReply(run: ReplyRun): Promise<{ content: string }> {
    const { target } = run;
    return !isStageBackend(target.backend) || !isAgentProvider(target.provider)
      ? this.requestFromProvider(run)
      : this.requestFromStageAgent({ ...run, provider: target.provider });
  }

  private requestFromProvider({ prompt, target, structuredOutput }: ReplyRun): Promise<{ content: string }> {
    return this.aiService.execute({
      prompt, systemPrompt: reviewResolutionDecisionSystemPrompt, stage: 'review', temperature: 0, structuredOutput,
      ...(target.provider && { provider: target.provider }),
      ...(target.model && { model: target.model }),
    });
  }

  private requestFromStageAgent(run: ReplyRun & { provider: 'anthropic' | 'openai' }): Promise<{ content: string }> {
    const { prompt, repoDir, target, provider, structuredOutput } = run;
    return this.stageAgentService.runResolutionDecisionPrompt({
      prompt, systemPrompt: reviewResolutionDecisionSystemPrompt, structuredOutput, repoDir,
      backendOverride: target.backend,
      providerOverride: provider,
      ...(target.model && { modelOverride: target.model }),
    });
  }
}
