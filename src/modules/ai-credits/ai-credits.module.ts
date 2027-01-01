import { Module } from '@nestjs/common';
import { AiCreditMeter } from './ai-credit-meter.service';
import {
  AI_CREDIT_RATE_CARDS,
  AI_CREDIT_RATE_CARDS_TOKEN,
} from './ai-credit-rate-card';
import { AiCreditWalletService } from './ai-credit-wallet.service';

/**
 * AI-ECO-E3.1 — the credit wallet. Depends only on its tables, so that the
 * spend gate, the Admin and the Client Area can import it without a cycle.
 */
@Module({
  providers: [
    { provide: AI_CREDIT_RATE_CARDS_TOKEN, useValue: AI_CREDIT_RATE_CARDS },
    AiCreditMeter,
    AiCreditWalletService,
  ],
  exports: [AiCreditMeter, AiCreditWalletService],
})
export class AiCreditsModule {}
