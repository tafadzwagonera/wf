import { Global, Module } from '@nestjs/common';
import { CliPresenter } from './cli-presenter.service';
import { ReviewPresenter } from './review-presenter.service';
import { ConsolaService } from './consola.service';
import { PromptService } from './prompt.service';

@Global()
@Module({
  providers: [ConsolaService, CliPresenter, ReviewPresenter, PromptService],
  exports: [ConsolaService, CliPresenter, ReviewPresenter, PromptService],
})
export class PresentationModule {}
