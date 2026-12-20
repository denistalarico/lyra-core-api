import { Body, Controller, Get, Patch, UseGuards } from '@nestjs/common';
import { IsObject, IsOptional, IsString, MaxLength } from 'class-validator';
import { RequestContextData } from '../../common/context/request-context.decorator';
import type { RequestContext } from '../../common/context/request-context.interface';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { ClientAreaExposed } from '../client-area/client-area.decorators';
import {
  PermissionsGuard,
  RequireAnyPermission,
  RequirePermission,
  RequireProductEntitlement,
} from '../permissions';
import type { LeadFlowJsonObject } from './types/leadflow-settings.types';
import { LeadFlowAgendaSettingsService } from './services/leadflow-agenda-settings.service';

export class PatchLeadFlowAgendaSettingsDto {
  @IsOptional()
  @IsObject()
  appointmentsCalendar?: LeadFlowJsonObject;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  businessHours?: string;

  /** AG7: structured availability; the server cleans and bounds it. */
  @IsOptional()
  @IsObject()
  availability?: LeadFlowJsonObject;
}

/**
 * 2026-12-03 — the company's agenda settings for the Client Area Appointments
 * module: every level reads the calendar defaults; the Manager saves them.
 */
@Controller('leadflow/agenda/v1/settings')
@UseGuards(JwtAuthGuard, PermissionsGuard)
@RequireProductEntitlement('leadflow')
export class LeadFlowAgendaSettingsController {
  constructor(private readonly agendaSettings: LeadFlowAgendaSettingsService) {}

  @ClientAreaExposed('leadflow_appointments')
  @Get()
  @RequireAnyPermission(
    'leadflow.appointments.item.view.client',
    'leadflow.settings.general.view.admin',
  )
  getAgendaSettings(@RequestContextData() ctx: RequestContext) {
    return this.agendaSettings.get(ctx);
  }

  @ClientAreaExposed('leadflow_appointments')
  @Patch()
  @RequirePermission('leadflow.settings.general.update.admin')
  patchAgendaSettings(
    @RequestContextData() ctx: RequestContext,
    @Body() dto: PatchLeadFlowAgendaSettingsDto,
  ) {
    return this.agendaSettings.update(ctx, dto);
  }
}
