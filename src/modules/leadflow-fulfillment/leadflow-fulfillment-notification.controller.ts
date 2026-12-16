import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import { IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';
import { RequestContextData } from '../../common/context/request-context.decorator';
import type { RequestContext } from '../../common/context/request-context.interface';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { ClientAreaExposed } from '../client-area/client-area.decorators';
import { CrmService } from '../crm/crm.service';
import {
  PermissionsGuard,
  RequireAnyPermission,
  RequireProductEntitlement,
} from '../permissions';
import { LeadFlowFulfillmentNotificationService } from '../leadflow-automations/services/leadflow-fulfillment-notification.service';

export class SendFulfillmentNotificationDto {
  /** The status the person saw; a newer one refuses the send. */
  @IsString()
  @IsNotEmpty()
  @MaxLength(60)
  status!: string;

  /** Only when the person edited the suggested text. */
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  text?: string;
}

/**
 * The "Avisar o cliente?" dialog. Under the CRM path, with the permissions of
 * changing the status: in `auto` that change alone already sends.
 */
@Controller('crm/opportunities/:id/fulfillment/notification')
@UseGuards(JwtAuthGuard, PermissionsGuard)
@RequireProductEntitlement('leadflow')
export class LeadFlowFulfillmentNotificationController {
  constructor(
    private readonly crm: CrmService,
    private readonly notifications: LeadFlowFulfillmentNotificationService,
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
  ) {
    const opportunity = await this.crm.getOpportunity(ctx, id);
    return this.notifications.sendManual(opportunity, {
      status: dto.status,
      text: dto.text,
      actorUserId: ctx.userId ?? null,
    });
  }
}
