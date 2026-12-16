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
import {
  IsBoolean,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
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
import { LeadFlowFulfillmentReplyAccessService } from './leadflow-fulfillment-reply-access.service';
import { LeadFlowFulfillmentNotificationService } from '../leadflow-automations/services/leadflow-fulfillment-notification.service';

export class SendFulfillmentNotificationDto {
  /** The status the person saw; a newer one refuses the send. */
  @IsString()
  @IsNotEmpty()
  @MaxLength(60)
  status!: string;

  /** The transition the draft was written for. */
  @IsString()
  @IsNotEmpty()
  @MaxLength(40)
  statusUpdatedAt!: string;

  /** The person checked the conversation after an unconfirmed attempt. */
  @IsOptional()
  @IsBoolean()
  confirmRetry?: boolean;

  /** Only when the person edited the suggested text. */
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  text?: string;
}

/**
 * The "Avisar o cliente?" dialog, under the CRM path. Sending puts an editable
 * text in front of the customer, so besides editing the card it takes the right
 * to reply in the card's conversation.
 */
@Controller('crm/opportunities/:id/fulfillment/notification')
@UseGuards(JwtAuthGuard, PermissionsGuard)
@RequireProductEntitlement('leadflow')
export class LeadFlowFulfillmentNotificationController {
  constructor(
    private readonly crm: CrmService,
    private readonly notifications: LeadFlowFulfillmentNotificationService,
    private readonly replyAccess: LeadFlowFulfillmentReplyAccessService,
  ) {}

  @ClientAreaExposed('leadflow_crm')
  @Get()
  @RequireAnyPermission(
    'leadflow.crm.records.view.assigned',
    'leadflow.crm.records.view.client',
  )
  async preview(
    @RequestContextData() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    const opportunity = await this.crm.getOpportunity(ctx, id);
    return this.notifications.preview(opportunity);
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
    @Body() dto: SendFulfillmentNotificationDto,
    @Req() request: AuthenticatedRequest,
  ) {
    const opportunity = await this.crm.getOpportunity(ctx, id);
    // Without a conversation there is nothing to reply to: the service refuses.
    if (
      opportunity.inboxConversationId &&
      !(await this.replyAccess.canReply(
        request,
        opportunity.inboxConversationId,
      ))
    ) {
      throw new ForbiddenException(
        'Você não tem permissão para responder nesta conversa.',
      );
    }
    return this.notifications.sendManual(opportunity, {
      status: dto.status,
      statusUpdatedAt: dto.statusUpdatedAt,
      confirmRetry: dto.confirmRetry,
      text: dto.text,
      actorUserId: ctx.userId ?? null,
    });
  }
}
