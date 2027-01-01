import { Module } from '@nestjs/common';
import { PermissionsModule } from '../permissions';
import { AgencyAiCreditsController } from './agency-ai-credits.controller';
import { AiCreditsModule } from './ai-credits.module';

/** Apart from AiCreditsModule, which the spend gate imports. */
@Module({
  imports: [AiCreditsModule, PermissionsModule],
  controllers: [AgencyAiCreditsController],
})
export class AgencyAiCreditsModule {}
