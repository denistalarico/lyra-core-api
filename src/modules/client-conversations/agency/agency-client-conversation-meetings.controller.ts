import { Body, Controller, Param, Post, UseGuards } from '@nestjs/common';
import { AuthenticatedUser } from '../../auth/decorators/authenticated-user.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import type { AuthTokenPayload } from '../../auth/types/auth-token-payload.type';
import { PermissionsGuard, RequirePermission } from '../../permissions';
import { CreateClientConversationMeetingDto } from '../dto/client-conversation.dto';
import { ClientConversationMeetingService } from '../services/client-conversation-meeting.service';
import { CLIENT_CONVERSATION_SEND_PERMISSION } from './agency-client-conversations.controller';

/** F6 (D14) — the Agency's "Convidar para reunião" in a client channel. */
@Controller('agency/client-conversations')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class AgencyClientConversationMeetingsController {
  constructor(private readonly meetings: ClientConversationMeetingService) {}

  @Post('companies/:companyContextId/conversations/:conversationId/meetings')
  @RequirePermission(CLIENT_CONVERSATION_SEND_PERMISSION)
  invite(
    @AuthenticatedUser() user: AuthTokenPayload,
    @Param('companyContextId') companyContextId: string,
    @Param('conversationId') conversationId: string,
    @Body() dto: CreateClientConversationMeetingDto,
  ) {
    return this.meetings.invite(
      {
        tenantId: user.tenantId,
        workspaceId: user.workspaceId,
        userId: user.sub,
        role: user.role,
      },
      companyContextId,
      conversationId,
      dto,
    );
  }
}
