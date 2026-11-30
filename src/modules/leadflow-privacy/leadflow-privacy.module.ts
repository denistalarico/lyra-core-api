import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  LeadFlowProductTelemetryDailyEntity,
  LeadFlowTelemetryAuditEventEntity,
  LeadFlowTelemetryConsentEntity,
  LeadFlowTelemetryConsentNoticeEntity,
  LeadFlowTelemetryIdentityLinkEntity,
} from './entities';
import { PermissionsModule } from '../permissions';
import { LeadFlowTelemetryPrivacyService } from './services/leadflow-telemetry-privacy.service';
import { TelemetryContributionRegistry } from './services/telemetry-contribution.port';

@Module({
  imports: [
    PermissionsModule,
    TypeOrmModule.forFeature(
      [
        LeadFlowProductTelemetryDailyEntity,
        LeadFlowTelemetryAuditEventEntity,
        LeadFlowTelemetryConsentEntity,
        LeadFlowTelemetryConsentNoticeEntity,
        LeadFlowTelemetryIdentityLinkEntity,
      ],
      'agency',
    ),
  ],
  // PRIV-03: the experimental `/leadflow/privacy/telemetry*` routes were
  // removed (no consumer left); the shared API is `/platform/privacy`.
  controllers: [],
  providers: [LeadFlowTelemetryPrivacyService, TelemetryContributionRegistry],
  // The registry is exported so a contributing domain can import this module
  // and register itself. The arrow points into privacy, never out of it.
  exports: [LeadFlowTelemetryPrivacyService, TelemetryContributionRegistry],
})
export class LeadFlowPrivacyModule {}
