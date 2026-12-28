import { Injectable, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Not, Repository } from 'typeorm';
import { LEADFLOW_AUTOMATION_TRIGGER_EVENT_MAPPINGS } from '../../leadflow-events/catalog/leadflow-event.catalog';
import {
  LeadFlowAutomationEntity,
  LeadFlowAutomationVersionEntity,
} from '../entities';
import { LeadFlowAutomationStatus } from '../enums/leadflow-automation-status.enum';
import { LeadFlowAutomationVersionStatus } from '../enums/leadflow-automation-version-status.enum';
import type { LeadFlowAutomationRuntimeContract } from '../types/leadflow-automation.types';
import type { LeadFlowEventDeliveryEntity } from '../../leadflow-events/entities/leadflow-event-delivery.entity';
import { CrmOpportunityEntity } from '../../crm/entities/crm-opportunity.entity';
import { InboxConversationEntity } from '../../inbox/entities/inbox-conversation.entity';
import { ScheduledItemEntity } from '../../appointments/entities/scheduled-item.entity';
import { readAppointmentsAddonEnabled } from '../../appointments/appointments-addon.state';
import { LEADFLOW_APPOINTMENT_TRIGGERS } from '../catalog/automation-context-requirements.catalog';

const AGENCY_CONNECTION = 'agency';

export interface LeadFlowAutomationTriggerMatch {
  /** Current row: operator status and current published pointer are authoritative. */
  source: LeadFlowAutomationEntity;
  /** Immutable configuration reconstructed from the published snapshot. */
  automation: LeadFlowAutomationEntity;
  version: LeadFlowAutomationVersionEntity;
}

/**
 * Resolves which automations a delivered event concerns.
 *
 * The mapping event → trigger lives in the event catalog and is the same table
 * the ingress uses to decide whether a delivery is relevant at all. Reading it
 * here rather than duplicating the knowledge means a trigger cannot become
 * matchable without also being declared in the published contract.
 */
@Injectable()
export class LeadFlowAutomationTriggerMatcherService {
  constructor(
    @InjectRepository(LeadFlowAutomationEntity, AGENCY_CONNECTION)
    private readonly automationsRepository: Repository<LeadFlowAutomationEntity>,
    @InjectRepository(LeadFlowAutomationVersionEntity, AGENCY_CONNECTION)
    private readonly versionsRepository: Repository<LeadFlowAutomationVersionEntity>,
    @Optional()
    @InjectRepository(CrmOpportunityEntity, AGENCY_CONNECTION)
    private readonly opportunities?: Repository<CrmOpportunityEntity>,
    @Optional()
    @InjectRepository(InboxConversationEntity, AGENCY_CONNECTION)
    private readonly conversations?: Repository<InboxConversationEntity>,
    @Optional()
    @InjectRepository(ScheduledItemEntity, AGENCY_CONNECTION)
    private readonly scheduledItems?: Repository<ScheduledItemEntity>,
  ) {}

  /** Resolve the event's persisted root before matching company-owned automations. */
  async findMatchingDelivery(
    delivery: LeadFlowEventDeliveryEntity,
  ): Promise<LeadFlowAutomationTriggerMatch[]> {
    const where = {
      id: delivery.aggregateId,
      tenantId: delivery.tenantId,
      workspaceId: delivery.workspaceId,
    };
    let root: {
      agencyClientId?: string | null;
      companyContextId?: string | null;
      scopeKind?: string | null;
      contextType?: string | null;
    } | null = null;

    if (delivery.aggregateType === 'crm_opportunity') {
      root = (await this.opportunities?.findOne({ where })) ?? null;
    } else if (delivery.aggregateType === 'inbox_conversation') {
      root = (await this.conversations?.findOne({ where })) ?? null;
    } else if (delivery.aggregateType === 'scheduled_item') {
      root = (await this.scheduledItems?.findOne({ where })) ?? null;
    } else if (delivery.aggregateType === 'leadflow_automation') {
      root = await this.automationsRepository.findOne({ where });
    }

    // Workspace-only and legacy records never select a company automation.
    // Unknown roots fail closed because event payload fields are not authority.
    if (!root || root.scopeKind === 'legacy_unassigned') return [];
    const scopeKind =
      root.scopeKind ??
      (root.contextType === 'agency'
        ? 'agency'
        : root.companyContextId
          ? 'company'
          : 'legacy_unassigned');
    if (scopeKind !== 'company' && scopeKind !== 'agency') return [];

    const matches = await this.findMatching(
      delivery.tenantId,
      delivery.workspaceId,
      delivery.eventName,
    );
    return matches.filter(({ source }) =>
      scopeKind === 'company'
        ? source.contextType === 'client' &&
          source.agencyClientId === root?.agencyClientId &&
          source.companyContextId === root?.companyContextId
        : source.contextType === 'agency' &&
          source.agencyClientId == null &&
          source.companyContextId == null,
    );
  }

  /** Trigger keys published as `mapped` for this event name. */
  triggersForEvent(eventName: string): string[] {
    return LEADFLOW_AUTOMATION_TRIGGER_EVENT_MAPPINGS.filter(
      (mapping) =>
        mapping.status === 'mapped' && mapping.eventName === eventName,
    ).map((mapping) => mapping.trigger);
  }

  /**
   * Automations in the event's own tenant/workspace whose configured trigger
   * matches, and which the operator has not left as a draft.
   *
   * Scope comes from the delivery, never from the payload: an event carries the
   * tenant and workspace it was produced in, so a crafted payload cannot reach
   * another workspace's automations.
   */
  async findMatching(
    tenantId: string,
    workspaceId: string,
    eventName: string,
  ): Promise<LeadFlowAutomationTriggerMatch[]> {
    const triggers = this.triggersForEvent(eventName);
    return this.findMatchingTriggers(tenantId, workspaceId, triggers);
  }

  /**
   * Used by derived-trigger producers before a canonical event exists. It reads
   * the same immutable published snapshot as event matching, so scheduling an
   * idle detector cannot use a draft configuration.
   */
  async findMatchingTrigger(
    tenantId: string,
    workspaceId: string,
    trigger: string,
  ): Promise<LeadFlowAutomationTriggerMatch[]> {
    return this.findMatchingTriggers(tenantId, workspaceId, [trigger]);
  }

  /**
   * Finds active published schedules across every tenant/workspace.
   *
   * Only the scheduler coordinator uses this cross-scope scan. Each returned
   * match still carries and validates its own tenant/workspace snapshot before
   * a timer is persisted, so the later fire remains strictly scoped.
   */
  async findActiveMatchingTriggerAcrossScopes(
    trigger: string,
  ): Promise<LeadFlowAutomationTriggerMatch[]> {
    const candidates = await this.automationsRepository.find({
      where: {
        publishedVersionId: Not(IsNull()),
        status: LeadFlowAutomationStatus.Active,
      },
      order: { createdAt: 'ASC' },
    });
    const versionIds = candidates
      .map((automation) => automation.publishedVersionId)
      .filter((id): id is string => typeof id === 'string');
    if (versionIds.length === 0) return [];

    const versions = await this.versionsRepository.find({
      where: {
        id: In(versionIds),
        status: LeadFlowAutomationVersionStatus.Published,
      },
    });
    const versionsById = new Map(
      versions.map((version) => [version.id, version]),
    );

    const matches: LeadFlowAutomationTriggerMatch[] = [];
    for (const source of candidates) {
      const version = source.publishedVersionId
        ? versionsById.get(source.publishedVersionId)
        : undefined;
      if (
        !version ||
        version.automationId !== source.id ||
        version.tenantId !== source.tenantId
      ) {
        continue;
      }
      const snapshot = this.readSnapshot(version);
      if (
        !snapshot ||
        snapshot.tenantId !== source.tenantId ||
        snapshot.workspaceId !== source.workspaceId ||
        snapshot.automationId !== source.id ||
        snapshot.trigger?.type !== trigger
      ) {
        continue;
      }
      matches.push({
        source,
        version,
        automation: this.fromSnapshot(source, snapshot),
      });
    }
    return this.withAgendaOpen(matches);
  }

  private async findMatchingTriggers(
    tenantId: string,
    workspaceId: string,
    triggers: string[],
  ): Promise<LeadFlowAutomationTriggerMatch[]> {
    if (triggers.length === 0) {
      return [];
    }

    const candidates = await this.automationsRepository.find({
      where: {
        tenantId,
        workspaceId,
        publishedVersionId: Not(IsNull()),
        status: In([
          LeadFlowAutomationStatus.Active,
          LeadFlowAutomationStatus.Paused,
        ]),
      },
      order: { createdAt: 'ASC' },
    });

    const versionIds = candidates
      .map((automation) => automation.publishedVersionId)
      .filter((id): id is string => typeof id === 'string');
    if (versionIds.length === 0) return [];

    const versions = await this.versionsRepository.find({
      where: {
        id: In(versionIds),
        tenantId,
        status: LeadFlowAutomationVersionStatus.Published,
      },
    });
    const versionsById = new Map(
      versions.map((version) => [version.id, version]),
    );

    const matches: LeadFlowAutomationTriggerMatch[] = [];
    for (const source of candidates) {
      const version = source.publishedVersionId
        ? versionsById.get(source.publishedVersionId)
        : undefined;
      if (!version || version.automationId !== source.id) continue;

      const snapshot = this.readSnapshot(version);
      if (
        !snapshot ||
        snapshot.tenantId !== tenantId ||
        snapshot.workspaceId !== workspaceId ||
        snapshot.automationId !== source.id ||
        !triggers.includes(snapshot.trigger?.type as string)
      ) {
        continue;
      }

      matches.push({
        source,
        version,
        automation: this.fromSnapshot(source, snapshot),
      });
    }
    return this.withAgendaOpen(matches);
  }

  /** F1/D9: agenda rules of a context with the add-on off never match. */
  private async withAgendaOpen(
    matches: LeadFlowAutomationTriggerMatch[],
  ): Promise<LeadFlowAutomationTriggerMatch[]> {
    const open: LeadFlowAutomationTriggerMatch[] = [];
    for (const match of matches) {
      if (
        !LEADFLOW_APPOINTMENT_TRIGGERS.has(
          match.automation.triggerConfig?.type ?? '',
        ) ||
        (await readAppointmentsAddonEnabled(
          this.automationsRepository.manager,
          match.source,
        ))
      )
        open.push(match);
    }
    return open;
  }

  private readSnapshot(
    version: LeadFlowAutomationVersionEntity,
  ): LeadFlowAutomationRuntimeContract | null {
    const value = version.snapshot;
    if (!isRecord(value)) return null;
    const snapshot = value as Partial<LeadFlowAutomationRuntimeContract>;
    return typeof snapshot.tenantId === 'string' &&
      typeof snapshot.workspaceId === 'string' &&
      typeof snapshot.automationId === 'string' &&
      typeof snapshot.recipeKey === 'string' &&
      typeof snapshot.name === 'string' &&
      typeof snapshot.category === 'string' &&
      isRecord(snapshot.businessMode) &&
      typeof snapshot.businessMode.key === 'string' &&
      isRecord(snapshot.trigger) &&
      typeof snapshot.trigger.type === 'string' &&
      isRecord(snapshot.conditions) &&
      isRecord(snapshot.actions) &&
      isRecord(snapshot.message) &&
      isRecord(snapshot.crmPolicy) &&
      isRecord(snapshot.schedulePolicy) &&
      isRecord(snapshot.developerConfig) &&
      isRecord(snapshot.readiness)
      ? (snapshot as LeadFlowAutomationRuntimeContract)
      : null;
  }

  private fromSnapshot(
    source: LeadFlowAutomationEntity,
    snapshot: LeadFlowAutomationRuntimeContract,
  ): LeadFlowAutomationEntity {
    return Object.assign(new LeadFlowAutomationEntity(), source, {
      recipeKey: snapshot.recipeKey,
      name: snapshot.name,
      category: snapshot.category,
      businessModeKey: snapshot.businessMode.key,
      triggerConfig: { ...snapshot.trigger },
      conditionConfig: { ...snapshot.conditions },
      actionConfig: { ...snapshot.actions },
      messageConfig: { ...snapshot.message },
      crmPolicy: { ...snapshot.crmPolicy },
      schedulePolicy: { ...snapshot.schedulePolicy },
      developerConfig: { ...snapshot.developerConfig },
      readiness: { ...snapshot.readiness },
      // Pause/activation is operator intent after publication, so the current
      // row wins. Configuration always comes from the immutable snapshot.
      status: source.status,
      publishedVersionId: source.publishedVersionId,
    });
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
