import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, QueryFailedError, Repository } from 'typeorm';
import type { CompanyAwareScope } from '../../common/context/company-aware-scope';
import {
  DASHBOARD_CHANNEL_IDS,
  DashboardLayoutError,
  emptyDashboardLayout,
  parseDashboardLayout,
  type DashboardChannelId,
  type DashboardLayout,
} from './dashboard-layout.contract';
import { SOCIAL_CHANNEL_DEFAULT_SECTIONS } from './defaults/social-channel-default-layouts';
import { socialOverviewDefaultLayout } from './defaults/social-overview-default-layout';
import {
  CreateSocialAnalyticsDashboardDto,
  UpdateSocialAnalyticsDashboardDto,
} from './dto/social-analytics-dashboard.dto';
import { SocialAnalyticsDashboardEntity } from './entities';
import {
  AGENCY_DASHBOARD_PRINCIPAL as AGENCY_PRINCIPAL,
  assertClientAreaMayChange,
  type AnalyticsDashboardPrincipal,
} from '../analytics-overview/analytics-dashboard-client-area.policy';

export type SocialAnalyticsDashboardView = {
  id: string;
  name: string;
  description: string | null;
  isDefault: boolean;
  /** Always null for a listed report; kept for the web's contract. */
  channelKey: DashboardChannelId | null;
  channels: DashboardChannelId[];
  layout: DashboardLayout;
  /** CA-AN1 — a private dashboard of the requesting Client Area Owner. */
  ownedByMe: boolean;
  createdAt: string;
  updatedAt: string;
};

/** Shared (company/agency) rows only; private Owner rows count apart. */
const MAX_DASHBOARDS_PER_SCOPE = 40;
/** CA-AN1 (D-AN-14) — private dashboards per Client Area Owner. */
const MAX_OWNER_DASHBOARDS = 20;

@Injectable()
export class SocialAnalyticsDashboardsService {
  constructor(
    @InjectRepository(SocialAnalyticsDashboardEntity, 'agency')
    private readonly dashboards: Repository<SocialAnalyticsDashboardEntity>,
  ) {}

  /**
   * The reports of the scope (D-AR-6), oldest first. The Dashboard is code in
   * the web app, so nothing is seeded here.
   */
  async list(
    scope: CompanyAwareScope,
    principal: AnalyticsDashboardPrincipal = AGENCY_PRINCIPAL,
  ): Promise<SocialAnalyticsDashboardView[]> {
    const rows = await this.dashboards.find({
      where: this.visible(scope, principal).map((where) => ({
        ...where,
        isDefault: false,
        channelKey: IsNull(),
      })),
      order: { createdAt: 'ASC' },
    });

    return rows.map((row) => this.toView(row, principal));
  }

  async create(
    scope: CompanyAwareScope,
    actorId: string | null,
    dto: CreateSocialAnalyticsDashboardDto,
    principal: AnalyticsDashboardPrincipal = AGENCY_PRINCIPAL,
  ): Promise<SocialAnalyticsDashboardView> {
    const name = dto.name.trim();

    if (!name) {
      throw new BadRequestException('Informe um nome para o dashboard.');
    }

    const channels = this.normalizeChannels(dto.channels);

    // A Client Area principal only ever creates its own private dashboard.
    const owner = principal.clientAreaUserId;
    const total = await this.dashboards.count({
      where: owner
        ? { ...this.scoped(scope), clientAreaOwnerUserId: owner }
        : this.where(scope),
    });
    if (total >= (owner ? MAX_OWNER_DASHBOARDS : MAX_DASHBOARDS_PER_SCOPE)) {
      throw new BadRequestException(
        'Este contexto já atingiu o limite de dashboards.',
      );
    }

    const entity = this.dashboards.create({
      ...this.values(scope),
      name,
      isDefault: false,
      channels,
      layout: reportLayoutFor(channels),
      createdById: actorId,
      clientAreaOwnerUserId: owner,
    });

    return this.toView(await this.saveUnique(entity), principal);
  }

  /**
   * Partial update.
   *
   * Field by field, never `Object.assign(entity, { ...dto })`: an absent key in
   * a PATCH body means "leave it alone", and spreading the DTO would write
   * `undefined` over the column — the failure recorded in
   * `feedback_dto_spread_undefined_overwrite`.
   */
  async update(
    scope: CompanyAwareScope,
    id: string,
    dto: UpdateSocialAnalyticsDashboardDto,
    principal: AnalyticsDashboardPrincipal = AGENCY_PRINCIPAL,
  ): Promise<SocialAnalyticsDashboardView> {
    const dashboard = await this.find(scope, id, principal);
    assertClientAreaMayChange(dashboard, principal);

    if (dto.name !== undefined) {
      const name = dto.name.trim();

      if (!name) {
        throw new BadRequestException('Informe um nome para o dashboard.');
      }

      dashboard.name = name;
    }

    if (dto.description !== undefined) {
      dashboard.description = dto.description?.trim() || null;
    }

    if (dto.channels !== undefined) {
      dashboard.channels = this.normalizeChannels(dto.channels);
    }

    if (dto.layout !== undefined) {
      try {
        dashboard.layout = parseDashboardLayout(dto.layout);
      } catch (error) {
        if (error instanceof DashboardLayoutError) {
          throw new BadRequestException(error.message);
        }
        throw error;
      }
    }

    return this.toView(await this.saveUnique(dashboard), principal);
  }

  async remove(
    scope: CompanyAwareScope,
    id: string,
    principal: AnalyticsDashboardPrincipal = AGENCY_PRINCIPAL,
  ): Promise<void> {
    const dashboard = await this.find(scope, id, principal);
    assertClientAreaMayChange(dashboard, principal);

    await this.dashboards.remove(dashboard);
  }

  async find(
    scope: CompanyAwareScope,
    id: string,
    principal: AnalyticsDashboardPrincipal = AGENCY_PRINCIPAL,
  ): Promise<SocialAnalyticsDashboardEntity> {
    // Another Owner's private row is as absent as a row of another company.
    const dashboard = await this.dashboards.findOne({
      where: this.visible(scope, principal).map((where) => ({ ...where, id })),
    });

    if (!dashboard) {
      throw new NotFoundException('Dashboard não encontrado neste contexto.');
    }

    return dashboard;
  }

  private async saveUnique(entity: SocialAnalyticsDashboardEntity) {
    try {
      return await this.dashboards.save(entity);
    } catch (error) {
      if (this.isUniqueViolation(error)) {
        throw new ConflictException(
          'Já existe um dashboard com este nome neste contexto.',
        );
      }
      throw error;
    }
  }

  private isUniqueViolation(error: unknown): boolean {
    return (
      error instanceof QueryFailedError &&
      (error as QueryFailedError & { code?: string }).code === '23505'
    );
  }

  /**
   * Channels in catalog order, not the order they arrived in.
   *
   * The order decides how sections are laid out, so accepting the caller's
   * would make two dashboards with the same channels render differently
   * depending on the order the checkboxes happened to be ticked.
   */
  private normalizeChannels(
    channels: DashboardChannelId[],
  ): DashboardChannelId[] {
    const requested = new Set(channels);
    const normalized = DASHBOARD_CHANNEL_IDS.filter((channel) =>
      requested.has(channel),
    );

    if (normalized.length === 0) {
      throw new BadRequestException('Selecione ao menos um canal.');
    }

    return [...normalized];
  }

  /** Shared rows of the scope: what the Agency sees. */
  private where(scope: CompanyAwareScope) {
    return { ...this.scoped(scope), clientAreaOwnerUserId: IsNull() };
  }

  /** Shared rows, plus the principal's own private ones. */
  private visible(
    scope: CompanyAwareScope,
    principal: AnalyticsDashboardPrincipal,
  ) {
    const owner = principal.clientAreaUserId;
    return owner
      ? [
          this.where(scope),
          { ...this.scoped(scope), clientAreaOwnerUserId: owner },
        ]
      : [this.where(scope)];
  }

  private scoped(scope: CompanyAwareScope) {
    return {
      tenantId: scope.tenantId,
      workspaceId: scope.workspaceId,
      agencyClientId:
        scope.agencyClientId === null ? IsNull() : scope.agencyClientId,
      companyContextId:
        scope.companyContextId === null ? IsNull() : scope.companyContextId,
    };
  }

  private values(scope: CompanyAwareScope) {
    return {
      tenantId: scope.tenantId,
      workspaceId: scope.workspaceId,
      agencyClientId: scope.agencyClientId,
      companyContextId: scope.companyContextId,
    };
  }

  private toView(
    row: SocialAnalyticsDashboardEntity,
    principal: AnalyticsDashboardPrincipal,
  ): SocialAnalyticsDashboardView {
    return {
      id: row.id,
      name: row.name,
      description: row.description ?? null,
      isDefault: row.isDefault,
      channelKey: row.channelKey ?? null,
      channels: row.channels ?? [],
      layout: row.layout ?? emptyDashboardLayout([]),
      ownedByMe:
        row.clientAreaOwnerUserId != null &&
        row.clientAreaOwnerUserId === principal.clientAreaUserId,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }
}

/**
 * D-AR-7 — a new report is born filled: each channel takes its frozen default
 * section, and `summary` takes the Resumo block of the Visão Geral snapshot.
 */
export function reportLayoutFor(
  channels: DashboardChannelId[],
): DashboardLayout {
  const summary = socialOverviewDefaultLayout().sections.find(
    (section) => section.channel === 'summary',
  );
  const layout = emptyDashboardLayout(channels);
  return {
    ...layout,
    sections: layout.sections.map((empty) => {
      if (empty.channel === 'summary') return summary ?? empty;
      return structuredClone(
        SOCIAL_CHANNEL_DEFAULT_SECTIONS[empty.channel] ?? empty,
      );
    }),
  };
}
