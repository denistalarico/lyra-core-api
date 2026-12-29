import { Module, type OnModuleInit } from '@nestjs/common';
import { OrionAssistantModule } from '../orion-assistant/orion-assistant.module';
import { OrionModule } from '../orion/orion.module';
import { ClientConversationAssistantRegistry } from './client-conversation-assistant.port';
import { ClientConversationsModule } from './client-conversations.module';
import { ClientConversationOrionMentionService } from './services/client-conversation-orion-mention.service';

/**
 * OR7 — the join between Client Conversations and the Orion.
 *
 * A third module, as CCOM2 did for approvals: `ClientConversationsModule`
 * stays free of the Orion's graph (LeadFlow agents, Team Chat) and only
 * declares `ClientConversationAssistantRegistry`; this module imports both
 * sides and fills it. Each import is here for what the mention service uses:
 *
 *   ClientConversationsModule  conversations service, scope re-proof, gateways
 *                              and the registry
 *   OrionAssistantModule       the ready answers (F7)
 *   OrionModule                `OrionConfigService`
 */
@Module({
  imports: [ClientConversationsModule, OrionAssistantModule, OrionModule],
  providers: [ClientConversationOrionMentionService],
})
export class ClientConversationOrionModule implements OnModuleInit {
  constructor(
    private readonly registry: ClientConversationAssistantRegistry,
    private readonly mentions: ClientConversationOrionMentionService,
  ) {}

  onModuleInit(): void {
    this.registry.register((mention) => this.mentions.schedule(mention));
  }
}
