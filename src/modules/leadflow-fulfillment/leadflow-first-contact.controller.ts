import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { IsOptional, IsUUID } from 'class-validator';
import { RequestContextData } from '../../common/context/request-context.decorator';
import type { RequestContext } from '../../common/context/request-context.interface';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import type { AuthenticatedRequest } from '../auth/types/authenticated-request.type';
import { ClientAreaExposed } from '../client-area/client-area.decorators';
import { CrmService } from '../crm/crm.service';
import {
  PermissionsGuard,
  RequireAnyPermission,
  RequireProductEntitlement,
} from '../permissions';
import { LeadFlowFirstContactService } from './leadflow-first-contact.service';
import { LeadFlowFulfillmentReplyAccessService } from './leadflow-fulfillment-reply-access.service';

export class SendFirstContactDto {
  /** Needed only when the company has more than one WhatsApp number. */
  @IsOptional()
  @IsUUID()
  channelId?: string;
}

/**
 * The "Enviar mensagem modelo" option of a card. Sending opens a conversation
 * and writes to the lead, so besides editing the card it takes the right to
 * reply in the Inbox.
 */
@Controller('crm/opportunities/:id/first-contact')
@UseGuards(JwtAuthGuard, PermissionsGuard)
@RequireProductEntitlement('leadflow')
export class LeadFlowFirstContactController {
  constructor(
    private readonly crm: CrmService,
    private readonly firstContact: LeadFlowFirstContactService,
    private readonly replyAccess: LeadFlowFulfillmentReplyAccessService,
  ) {}

  @ClientAreaExposed('leadflow_crm')
  @Get()
  @RequireAnyPermission(
    'leadflow.crm.records.view.assigned',
    'leadflow.crm.records.view.client',
  )
  async status(
    @RequestContextData() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Req() request: AuthenticatedRequest,
  ) {
    const opportunity = await this.crm.getOpportunity(ctx, id);
    const status = await this.firstContact.status(opportunity);
    if (
      status.state === 'ready' &&
      !(await this.replyAccess.canStartConversation(request))
    ) {
      return {
        ...status,
        state: 'blocked' as const,
        reason: 'Você não tem permissão para enviar mensagens pelo Inbox.',
        preview: null,
      };
    }
    return status;
  }

  @ClientAreaExposed('leadflow_crm')
  @Post()
  @RequireAnyPermission(
    'leadflow.crm.records.update.assigned',
    'leadflow.crm.records.update.client',
  )
  async send(
    @RequestContextData() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SendFirstContactDto,
    @Req() request: AuthenticatedRequest,
  ) {
    const opportunity = await this.crm.getOpportunity(ctx, id);
    if (!(await this.replyAccess.canStartConversation(request))) {
      throw new ForbiddenException(
        'Você não tem permissão para enviar mensagens pelo Inbox.',
      );
    }
    return this.firstContact.send(ctx, opportunity, dto.channelId);
  }
}
