import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { FilesService } from '../../../common/files/files.service';
import { LeadFlowTelemetryConsentNoticeEntity } from '../../leadflow-privacy/entities/leadflow-telemetry-consent-notice.entity';
import { LeadFlowTelemetryConsentEntity } from '../../leadflow-privacy/entities/leadflow-telemetry-consent.entity';
import {
  CONTRIBUTION_PURPOSE,
  derivePrivacyState,
  findCurrentPrivacyNotice,
  loadPrivacyHistory,
} from '../../platform-privacy/privacy-core';
import { AgencyClient } from '../entities/agency-client.entity';
import { AgencyClientCompanyContext } from '../entities/agency-client-company-context.entity';
import {
  ClientPurgeScopeError,
  purgeAgencyClientData,
  type ClientPurgeReport,
} from './client-data-purge';
import { ClientCompanyProductsService } from './client-company-products.service';

type RequestContext = {
  tenantId: string;
  workspaceId: string;
  userId: string | null;
};

/**
 * Permanent deletion of a client. Skips offboarding: the client is archived
 * on the spot (products off, Client Area revoked, integrations disconnected)
 * and then everything it owns is deleted in one transaction. Only the
 * intelligence contributions of companies that accepted the optional
 * data-collection terms survive.
 */
@Injectable()
export class ClientDataPurgeService {
  private readonly logger = new Logger(ClientDataPurgeService.name);

  constructor(
    @InjectDataSource('agency') private readonly db: DataSource,
    private readonly companyProducts: ClientCompanyProductsService,
    private readonly files: FilesService,
  ) {}

  async deletePermanently(ctx: RequestContext, clientId: string) {
    const client = await this.db.getRepository(AgencyClient).findOne({
      where: {
        id: clientId,
        tenantId: ctx.tenantId,
        workspaceId: ctx.workspaceId,
      },
    });
    if (!client) throw new NotFoundException('Client not found');
    if (!client.archivedAt)
      await this.companyProducts.archive(ctx, clientId, 'immediate');

    const retainedIntelligenceContextIds =
      await this.acceptedContributionCompanies(ctx, clientId);
    let report: ClientPurgeReport;
    try {
      report = await this.db.transaction((manager) =>
        purgeAgencyClientData(manager, {
          tenantId: ctx.tenantId,
          workspaceId: ctx.workspaceId,
          clientId,
          managedTenantId: client.managedTenantId,
          retainedIntelligenceContextIds,
        }),
      );
    } catch (error) {
      if (error instanceof ClientPurgeScopeError) {
        this.logger.warn(`Client ${clientId} purge aborted: ${error.message}`);
        throw new ConflictException({
          code: 'client_purge_out_of_scope',
          message:
            'Há registros de outro cliente ou da própria agência ligados a este cliente. Nada foi excluído.',
          table: error.table,
        });
      }
      throw error;
    }

    let storageFailures = 0;
    for (const path of report.storagePaths) {
      try {
        await this.files.deleteObject({ bucket: 'private', path });
      } catch {
        storageFailures += 1;
      }
    }
    this.logger.log(
      `Client ${clientId} deleted by ${ctx.userId ?? 'system'}: ${JSON.stringify(
        {
          ...report,
          storagePaths: report.storagePaths.length,
          storageFailures,
        },
      )}`,
    );
    return {
      deleted: true,
      retainedIntelligenceCompanies: report.retainedIntelligenceContexts,
      removedFiles: report.storagePaths.length - storageFailures,
    };
  }

  /** Companies whose latest decision on the optional collection is an opt-in. */
  private async acceptedContributionCompanies(
    ctx: RequestContext,
    clientId: string,
  ): Promise<string[]> {
    const companies = await this.db
      .getRepository(AgencyClientCompanyContext)
      .find({
        where: {
          tenantId: ctx.tenantId,
          workspaceId: ctx.workspaceId,
          agencyClientId: clientId,
        },
        select: { id: true },
      });
    if (!companies.length) return [];
    const notice = await findCurrentPrivacyNotice(
      this.db.getRepository(LeadFlowTelemetryConsentNoticeEntity),
      CONTRIBUTION_PURPOSE,
    );
    const consents = this.db.getRepository(LeadFlowTelemetryConsentEntity);
    const accepted: string[] = [];
    for (const company of companies) {
      const history = await loadPrivacyHistory(
        consents,
        {
          tenantId: ctx.tenantId,
          workspaceId: ctx.workspaceId,
          agencyClientId: clientId,
          companyContextId: company.id,
        },
        CONTRIBUTION_PURPOSE,
      );
      const state = derivePrivacyState(history, notice);
      // `requires_renewal` was accepted under an older notice: what it
      // collected was collected with consent.
      if (state === 'accepted' || state === 'requires_renewal')
        accepted.push(company.id);
    }
    return accepted;
  }
}
