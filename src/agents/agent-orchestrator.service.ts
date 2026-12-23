import { Injectable } from '@nestjs/common';
import { FetcherAgent } from './fetcher.agent';
import { PlannerAgent } from '../plan';
import { ImplementerAgent } from './implementer.agent';
import { ReviewerAgent } from '../review';
import { CommitterAgent } from './committer.agent';

@Injectable()
export class AgentOrchestrator {
  constructor(
    readonly fetcher: FetcherAgent,
    readonly planner: PlannerAgent,
    readonly implementer: ImplementerAgent,
    readonly reviewer: ReviewerAgent,
    readonly committer: CommitterAgent
  ) {}
}
