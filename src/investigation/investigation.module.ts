import { Module } from '@nestjs/common';

import { AIModule } from '../integrations/ai/ai.module';
import { InvestigationService } from './investigation.service';

@Module({
  imports: [AIModule],
  providers: [InvestigationService],
  exports: [InvestigationService],
})
export class InvestigationModule {}
