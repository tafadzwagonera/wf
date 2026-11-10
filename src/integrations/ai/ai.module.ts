import { Module } from '@nestjs/common';
import { AiService, STAGE_AGENT_SERVICE_TOKEN } from './ai.service';
import { LlmAdapterFactory } from './adapters/llm-adapter.factory';
import { AnthropicAdapter } from './adapters/anthropic.adapter';
import { OpenAIAdapter } from './adapters/openai.adapter';
import { GeminiAdapter } from './adapters/gemini.adapter';
import { DeepSeekAdapter } from './adapters/deepseek.adapter';
import { ClaudeCliAdapter } from './adapters/claude-cli.adapter';
import { CodexCliAdapter } from './adapters/codex-cli.adapter';
import { AnthropicAgentAdapter } from './adapters/anthropic-agent.adapter';
import { OpenAIAgentAdapter } from './adapters/openai-agent.adapter';
import { StageAgentService } from './stage-agent.service';
import { ConversationService } from './conversation/conversation.service';
import { ChatUIService } from './conversation/chat-ui.service';
import { UiDesignScreenshotsStageService } from '../../review/ui-design-screenshots-stage.service';

@Module({
  providers: [
    AnthropicAdapter,
    OpenAIAdapter,
    GeminiAdapter,
    DeepSeekAdapter,
    ClaudeCliAdapter,
    CodexCliAdapter,
    AnthropicAgentAdapter,
    OpenAIAgentAdapter,
    LlmAdapterFactory,
    AiService,
    StageAgentService,
    { provide: STAGE_AGENT_SERVICE_TOKEN, useExisting: StageAgentService },
    ConversationService,
    ChatUIService,
    UiDesignScreenshotsStageService,
  ],
  exports: [AiService, StageAgentService, ConversationService, ChatUIService],
})
export class AIModule {}
