import { Global, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { AIModule } from './ai.module';
import { AnthropicAdapter } from './adapters/anthropic.adapter';
import { OpenAIAdapter } from './adapters/openai.adapter';
import { GeminiAdapter } from './adapters/gemini.adapter';
import { DeepSeekAdapter } from './adapters/deepseek.adapter';
import { ClaudeCliAdapter } from './adapters/claude-cli.adapter';
import { CodexCliAdapter } from './adapters/codex-cli.adapter';
import { AnthropicAgentAdapter } from './adapters/anthropic-agent.adapter';
import { OpenAIAgentAdapter } from './adapters/openai-agent.adapter';
import { LoggerModule } from '../../common/logger/logger.module';
import { postProcessCodeReview } from '../../review/code-review-post-processing';
import { UiDesignScreenshotsStageService } from '../../review/ui-design-screenshots-stage.service';
import { AiService } from './ai.service';
import { StageAgentService } from './stage-agent.service';
import { CODE_REVIEW_POST_PROCESSOR, UI_SCREENSHOT_ENCODER } from './review-injection.tokens';

@Global()
@Module({
  providers: [
    { provide: CODE_REVIEW_POST_PROCESSOR, useValue: postProcessCodeReview },
    {
      provide: UI_SCREENSHOT_ENCODER,
      useValue: (paths: string[]) => new UiDesignScreenshotsStageService().encodeFromPaths(paths).screenshots,
    },
  ],
  exports: [CODE_REVIEW_POST_PROCESSOR, UI_SCREENSHOT_ENCODER],
})
class ReviewTokensTestModule {}

describe('AIModule', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('registers each adapter as a singleton (no duplicate instances)', async () => {
    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, load: [() => ({ ai: { providers: [] } })] }),
        LoggerModule,
        ReviewTokensTestModule,
        AIModule,
      ],
    }).compile();

    const anthropic1 = module.get(AnthropicAdapter);
    const anthropic2 = module.get(AnthropicAdapter);
    expect(anthropic1).toBe(anthropic2);

    const openai1 = module.get(OpenAIAdapter);
    const openai2 = module.get(OpenAIAdapter);
    expect(openai1).toBe(openai2);

    const gemini1 = module.get(GeminiAdapter);
    const gemini2 = module.get(GeminiAdapter);
    expect(gemini1).toBe(gemini2);

    const deepseek1 = module.get(DeepSeekAdapter);
    const deepseek2 = module.get(DeepSeekAdapter);
    expect(deepseek1).toBe(deepseek2);

    await module.close();
  });

  it.each([ClaudeCliAdapter, CodexCliAdapter, AnthropicAgentAdapter, OpenAIAgentAdapter])(
    'provides %p as a singleton implementer backend',
    async adapterClass => {
      const module = await Test.createTestingModule({
        imports: [
          ConfigModule.forRoot({ isGlobal: true, load: [() => ({ ai: { providers: [] } })] }),
          LoggerModule,
          ReviewTokensTestModule,
          AIModule,
        ],
      }).compile();

      const adapter = module.get(adapterClass);

      expect(adapter).toBeInstanceOf(adapterClass);
      expect(module.get(adapterClass)).toBe(adapter);
      await module.close();
    },
  );

  it('injects the review post-processor into AiService and StageAgentService', async () => {
    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, load: [() => ({ ai: { providers: [] } })] }),
        LoggerModule,
        ReviewTokensTestModule,
        AIModule,
      ],
    }).compile();

    expect(Reflect.get(module.get(AiService), 'postProcessCodeReview')).toBe(postProcessCodeReview);
    expect(Reflect.get(module.get(StageAgentService), 'postProcessCodeReview')).toBe(postProcessCodeReview);
    await module.close();
  });
});
