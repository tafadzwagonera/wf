import { Global, Module } from '@nestjs/common';
import { GitModule } from '../integrations/git/git.module';
import { SessionModule } from '../common/session/session.module';
import { FigmaRestClient } from '../integrations/figma/figma-rest.client';
import { FigmaStageService } from './figma-stage.service';
import { SonarStageService } from './sonar-stage.service';
import { UiDesignScreenshotsStageService } from './ui-design-screenshots-stage.service';
import { CommentPolicyStageService } from './comment-policy-stage.service';
import { postProcessCodeReview } from './code-review-post-processing';
import { ReviewPresenter } from './review-presenter.service';
import {
  CODE_REVIEW_POST_PROCESSOR,
  UI_SCREENSHOT_ENCODER,
  type UiScreenshotEncoder,
} from '../integrations/ai/review-injection.tokens';

@Global()
@Module({
  imports: [GitModule, SessionModule],
  providers: [
    FigmaRestClient, FigmaStageService, SonarStageService, UiDesignScreenshotsStageService, CommentPolicyStageService,
    ReviewPresenter,
    { provide: CODE_REVIEW_POST_PROCESSOR, useValue: postProcessCodeReview },
    {
      provide: UI_SCREENSHOT_ENCODER,
      useFactory: (service: UiDesignScreenshotsStageService): UiScreenshotEncoder =>
        paths => service.encodeFromPaths(paths).screenshots,
      inject: [UiDesignScreenshotsStageService],
    },
  ],
  exports: [
    FigmaStageService,
    SonarStageService,
    UiDesignScreenshotsStageService,
    CommentPolicyStageService,
    ReviewPresenter,
    CODE_REVIEW_POST_PROCESSOR,
    UI_SCREENSHOT_ENCODER,
  ],
})
export class ReviewModule {}
