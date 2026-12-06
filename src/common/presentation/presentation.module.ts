import { Global, Module } from '@nestjs/common';
import { CliPresenter } from './cli-presenter.service';
import { ReviewPresenter } from './review-presenter.service';
import { ConsolaService } from './consola.service';
import { ChatPresenter } from './chat-presenter.service';
import { DryRunPresenter } from './dry-run-presenter.service';
import { PromptService } from './prompt.service';

@Global()
@Module({
  providers: [ConsolaService, CliPresenter, ReviewPresenter, PromptService, DryRunPresenter, ChatPresenter],
  exports: [ConsolaService, CliPresenter, ReviewPresenter, PromptService, DryRunPresenter, ChatPresenter],
})
export class PresentationModule {}
