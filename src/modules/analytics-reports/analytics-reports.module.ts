import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { FilesModule } from '../../common/files/files.module';
import { AgencyUserProfileEntity } from '../agency/entities/agency-settings.entities';
import { BrandKitModule } from '../brand-kit/brand-kit.module';
import { DocumentLayoutsModule } from '../document-layouts/document-layouts.module';
import { LeadFlowAnalyticsReportEntity } from '../leadflow-analytics/entities/leadflow-analytics-report.entity';
import { SocialAnalyticsReportEntity } from '../social-analytics-dashboards/entities/social-analytics-report.entity';
import { AnalyticsReportShareEntity } from './analytics-report-share.entity';
import { AnalyticsReportSharesService } from './analytics-report-shares.service';
import { AnalyticsReportLetterheadService } from './analytics-report-letterhead.service';
import { AnalyticsReportLogoService } from './analytics-report-logo.service';
import { PublicAnalyticsReportsController } from './public-analytics-reports.controller';

/**
 * The server half of the Analytics PDF, shared by Social and LeadFlow (D-AN-5):
 * the snapshot contract, the renderer, the letterhead and the client logo.
 *
 * Each product keeps its own authenticated routes, permissions and archive,
 * and only borrows how a report is put on paper. `DocumentLayoutsModule` gives
 * the agency's document model, `BrandKitModule` the client's logo through the
 * service it exports for exactly this.
 *
 * AR-2 adds what both products share about public links: the
 * `analytics_report_shares` table, its service (exported to the two product
 * controllers) and the unauthenticated `public/analytics-reports` controller,
 * which reads either archive by the share's `product`.
 */
@Module({
  imports: [
    DocumentLayoutsModule,
    BrandKitModule,
    FilesModule,
    TypeOrmModule.forFeature(
      [
        AnalyticsReportShareEntity,
        SocialAnalyticsReportEntity,
        LeadFlowAnalyticsReportEntity,
        AgencyUserProfileEntity,
      ],
      'agency',
    ),
  ],
  controllers: [PublicAnalyticsReportsController],
  providers: [
    AnalyticsReportLogoService,
    AnalyticsReportLetterheadService,
    AnalyticsReportSharesService,
  ],
  exports: [
    AnalyticsReportLogoService,
    AnalyticsReportLetterheadService,
    AnalyticsReportSharesService,
  ],
})
export class AnalyticsReportsModule {}
