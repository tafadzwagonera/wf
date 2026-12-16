import { Module } from '@nestjs/common';
import { AIModule } from '../../integrations/ai/ai.module';
import { IssueTrackerModule } from '../../integrations/issue-trackers/issue-tracker.module';
import { FetchStageService } from './fetch-stage.service';
import { PlanStageService } from './plan-stage.service';
import { ModelApprovalService, ReviewStageService } from '../../review';
import { CommitStageService } from './commit-stage.service';
import { CommitDescriptionStageService } from './commit-description-stage.service';

@Module({
  imports: [AIModule, IssueTrackerModule],
  providers: [
    ModelApprovalService, FetchStageService, PlanStageService, ReviewStageService, CommitStageService,
    CommitDescriptionStageService,
  ],
  exports: [
    FetchStageService, PlanStageService, ReviewStageService, CommitStageService, CommitDescriptionStageService,
  ],
})
export class WorkflowStagesModule {}
