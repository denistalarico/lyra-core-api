import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AiCreditsModule } from '../ai-credits/ai-credits.module';
import { AiCostLedgerService } from './ai-cost-ledger.service';
import { AiSpendAccessPolicy } from './ai-spend-access.policy';
import { AiSpendGate } from './ai-spend-gate.service';
import { AiUsageRecorder } from './ai-usage-recorder.service';
import { AiOperationalCostEntity } from './entities';

/**
 * CS6-B — provider-neutral AI cost ledger. Depends on nothing but its table:
 * producing domains (Creative Studio) import it to write, Finance imports it
 * to read. Neither direction ever reaches a provider's own tables.
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([AiOperationalCostEntity], 'agency'),
    AiCreditsModule,
  ],
  providers: [
    AiCostLedgerService,
    AiUsageRecorder,
    AiSpendAccessPolicy,
    AiSpendGate,
  ],
  exports: [AiCostLedgerService, AiUsageRecorder, AiSpendGate],
})
export class AiCostsModule {}
