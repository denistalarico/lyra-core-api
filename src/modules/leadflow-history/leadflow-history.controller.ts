import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  UseGuards,
} from '@nestjs/common';
import { IsBoolean, IsOptional } from 'class-validator';
import { RequestContextData } from '../../common/context/request-context.decorator';
import type { RequestContext } from '../../common/context/request-context.interface';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { ClientAreaExposed } from '../client-area/client-area.decorators';
import { CLIENT_AREA_ACTOR_ROLE } from '../client-area/client-area.types';
import {
  PermissionsGuard,
  RequirePermission,
  RequireProductEntitlement,
} from '../permissions';
import { ContactRelationshipProfileService } from './contact-relationship-profile.service';

export class SetCustomerHistoryDto {
  @IsBoolean()
  enabled!: boolean;

  @IsOptional()
  @IsBoolean()
  acknowledgePurpose?: boolean;
}

@Controller('crm')
@UseGuards(JwtAuthGuard, PermissionsGuard)
@RequireProductEntitlement('leadflow')
export class LeadFlowHistoryController {
  constructor(private readonly history: ContactRelationshipProfileService) {}

  @ClientAreaExposed('leadflow_crm')
  @Get('contacts/:contactId/history')
  @RequirePermission('leadflow.crm.records.view.client')
  getContactHistory(
    @RequestContextData() ctx: RequestContext,
    @Param('contactId', ParseUUIDPipe) contactId: string,
  ) {
    return this.history.get(ctx, contactId);
  }

  /** The agency configures; the Client Area only reads (as in F4A). */
  @Patch('contact-history/settings')
  @RequirePermission('leadflow.settings.general.update.admin')
  setCustomerHistory(
    @RequestContextData() ctx: RequestContext,
    @Body() dto: SetCustomerHistoryDto,
  ) {
    if (ctx.role === CLIENT_AREA_ACTOR_ROLE) throw new ForbiddenException();
    return this.history.setEnabled(ctx, dto);
  }
}
