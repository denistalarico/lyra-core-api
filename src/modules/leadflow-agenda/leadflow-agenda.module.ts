import { CompanyProductsModule } from '../../common/company-products/company-products.module';
import { LeadFlowAgendaCompanyProductParticipant } from './leadflow-agenda-company-product.participant';
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { LeadFlowClientSettingsEntity } from '../leadflow-settings/entities/leadflow-client-settings.entity';
import { ActivitiesModule } from '../activities';
import { AppointmentsModule } from '../appointments/appointments.module';
import { PermissionsModule } from '../permissions';
import { LeadFlowAgendaController } from './leadflow-agenda.controller';
import { LeadFlowAgendaRolloutService } from './leadflow-agenda-rollout.service';
import { LeadFlowAgendaService } from './leadflow-agenda.service';
import { LeadFlowAgendaSpecialDatesService } from './leadflow-agenda-special-dates.service';

@Module({
  imports: [
    CompanyProductsModule,
    AppointmentsModule,
    ActivitiesModule,
    PermissionsModule,
    TypeOrmModule.forFeature([LeadFlowClientSettingsEntity], 'agency'),
  ],
  controllers: [LeadFlowAgendaController],
  providers: [
    LeadFlowAgendaCompanyProductParticipant,
    LeadFlowAgendaService,
    LeadFlowAgendaSpecialDatesService,
    LeadFlowAgendaRolloutService,
  ],
  exports: [LeadFlowAgendaService],
})
export class LeadFlowAgendaModule {}
