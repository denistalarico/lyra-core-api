import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ClientAreaBridgeRegistryModule } from '../../common/client-area-bridge/client-area-bridge.registry';
import { ClientAreaAnalyticsModule } from '../client-area-analytics/client-area-analytics.module';
import { ClientAreaModule } from '../client-area/client-area.module';
import { ClientConversationMessageEntity } from '../client-conversations/entities/client-conversation-message.entity';
import { ClientConversationEntity } from '../client-conversations/entities/client-conversation.entity';
import { LeadFlowAgendaModule } from '../leadflow-agenda/leadflow-agenda.module';
import { LeadFlowAgentsModule } from '../leadflow-agents/leadflow-agents.module';
import { LeadFlowAnalyticsModule } from '../leadflow-analytics/leadflow-analytics.module';
import { OrionModule } from '../orion/orion.module';
import { PermissionsModule } from '../permissions';
import { ProjectsModule } from '../projects/projects.module';
import { ClientAreaApprovalsModule } from '../social-approvals/client/client-approvals.module';
import { SocialApprovalsModule } from '../social-approvals/social-approvals.module';
import { SocialOrganicModule } from '../social-organic/social-organic.module';
import { SocialPlannerApprovalsModule } from '../social-planner-approvals/social-planner-approvals.module';
import { SocialPlannerModule } from '../social-planner/social-planner.module';
import { OrionActionService } from './orion-action.service';
import { OrionActionController } from './orion-action.controller';
import { OrionAnalysisService } from './orion-analysis.service';
import { OrionAssistantDataService } from './orion-assistant-data.service';
import { OrionAssistantController } from './orion-assistant.controller';
import { OrionAssistantService } from './orion-assistant.service';
import {
  OrionAnalysisController,
  OrionPrivateActionController,
  OrionPrivateConversationController,
} from './orion-private-conversation.controller';
import { OrionPrivateConversationService } from './orion-private-conversation.service';
import { OrionWorkService } from './orion-work.service';

/**
 * F7 — the ready answers of the Orion, used by the private conversation, the
 * Operations Room and (through `ClientConversationOrionModule`) the channel.
 * A leaf: it reads the Visão Geral sources and the Orion's provider and
 * budget, and nothing imports it back into those graphs.
 */
@Module({
  imports: [
    TypeOrmModule.forFeature(
      [ClientConversationEntity, ClientConversationMessageEntity],
      'agency',
    ),
    JwtModule.register({}),
    ClientAreaBridgeRegistryModule,
    ClientAreaModule,
    ClientAreaAnalyticsModule,
    OrionModule,
    PermissionsModule,
    LeadFlowAgentsModule,
    LeadFlowAnalyticsModule,
    LeadFlowAgendaModule,
    // F10: the screens' own services, so chat and screen write the same.
    ProjectsModule,
    SocialPlannerModule,
    SocialPlannerApprovalsModule,
    SocialOrganicModule,
    SocialApprovalsModule,
    ClientAreaApprovalsModule,
  ],
  controllers: [
    OrionAssistantController,
    OrionPrivateConversationController,
    OrionAnalysisController,
    OrionActionController,
    OrionPrivateActionController,
  ],
  providers: [
    OrionActionService,
    OrionAnalysisService,
    OrionAssistantDataService,
    OrionAssistantService,
    OrionPrivateConversationService,
    OrionWorkService,
  ],
  exports: [OrionAssistantService, OrionAssistantDataService],
})
export class OrionAssistantModule {}
