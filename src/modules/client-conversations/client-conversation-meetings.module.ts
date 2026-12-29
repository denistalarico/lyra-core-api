import { Module } from '@nestjs/common';
import { PermissionsModule } from '../permissions';
import { TeamChatModule } from '../team-chat/team-chat.module';
import { AgencyClientConversationMeetingsController } from './agency/agency-client-conversation-meetings.controller';
import { ClientConversationsModule } from './client-conversations.module';
import { ClientConversationMeetingService } from './services/client-conversation-meeting.service';

/**
 * F6 — the join between client conversations and meeting rooms. A module of its
 * own because Team Chat pulls the Orion graph, which `ClientConversationsModule`
 * must not import (plan §2.2.9).
 */
@Module({
  imports: [ClientConversationsModule, TeamChatModule, PermissionsModule],
  controllers: [AgencyClientConversationMeetingsController],
  providers: [ClientConversationMeetingService],
})
export class ClientConversationMeetingsModule {}
