import { Global, Module } from '@nestjs/common';
import { CliPresenter } from './cli-presenter.service';
import { ReviewPresenter } from './review-presenter.service';
import { ConsolaService } from './consola.service';

@Global()
@Module({
  providers: [ConsolaService, CliPresenter, ReviewPresenter],
  exports: [ConsolaService, CliPresenter, ReviewPresenter],
})
export class PresentationModule {}
