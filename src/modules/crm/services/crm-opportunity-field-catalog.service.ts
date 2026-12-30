import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import type { RequestContext } from '../../../common/context/request-context.interface';
import { FormEntity } from '../../forms/entities/form.entity';
import { resolveInboxCompanyScope } from '../../inbox/inbox-company-scope';
import { registeredOffers } from '../../leadflow-agents/catalog/agent-attendance.catalog';
import {
  LeadFlowBusinessModeTemplateEntity,
  LeadFlowClientSettingsEntity,
} from '../../leadflow-settings/entities';
import { LeadFlowSettingsContextType } from '../../leadflow-settings/enums/leadflow-settings-context-type.enum';
import { LeadFlowSettingsStatus } from '../../leadflow-settings/enums/leadflow-settings-status.enum';
import {
  businessModeFieldSpecs,
  CRM_CONTACT_FIELDS,
  CRM_CORE_OPPORTUNITY_FIELDS,
  CRM_FOLLOW_UP_FIELDS,
  CRM_LEAD_SCORE_FIELDS,
  CRM_OPPORTUNITY_FORM_FIELD_KEY,
  CRM_PRODUCT_INTEREST_FIELD,
  isAddressableOpportunityField,
  type CrmOpportunityFieldSpec,
} from '../catalog/crm-opportunity-field.catalog';

const AGENCY_CONNECTION = 'agency';

export interface CrmOpportunityFieldCatalog {
  businessModeKey: string | null;
  /**
   * Null when the Business Mode has no template, so the caller can say "this
   * client has no qualification fields configured" instead of showing an empty
   * list that looks like a complete answer.
   */
  businessModeResolved: boolean;
  fields: CrmOpportunityFieldSpec[];
  /**
   * Names of the company's registered products and services, exactly as the
   * agent must write them in `businessContext.service`. Only present when the
   * caller asked for the policy catalog.
   */
  productOffers?: string[];
}

export interface CrmOpportunityFieldCatalogOptions {
  /**
   * Adds the fields only stage policies can evaluate (the linked contact and
   * the product of interest). Left out for Automations, whose "missing fields"
   * check reads the opportunity alone and would report them as always missing.
   */
  forPolicies?: boolean;
  forAutomationRules?: boolean;
}

/**
 * Resolves which opportunity fields exist for a given Business Mode.
 *
 * Core fields are the same everywhere; qualification fields come from the
 * client's Business Mode template, which is where an operator already declared
 * what they need to know about a lead. Reading them from there rather than
 * asking again is what keeps "qualified" meaning one thing across the CRM, the
 * Lead Score and Automations.
 */
@Injectable()
export class CrmOpportunityFieldCatalogService {
  constructor(
    @InjectRepository(LeadFlowBusinessModeTemplateEntity, AGENCY_CONNECTION)
    private readonly templatesRepository: Repository<LeadFlowBusinessModeTemplateEntity>,
    @InjectRepository(LeadFlowClientSettingsEntity, AGENCY_CONNECTION)
    private readonly settingsRepository: Repository<LeadFlowClientSettingsEntity>,
    @InjectRepository(FormEntity, AGENCY_CONNECTION)
    private readonly formsRepository: Repository<FormEntity>,
  ) {}

  /**
   * Every field policy may offer for this Business Mode.
   *
   * An unknown or absent mode still returns the core fields: they are real and
   * selectable regardless, and refusing to answer would leave the settings page
   * unusable for a client whose mode was never configured.
   */
  async listFields(
    ctx: RequestContext,
    businessModeKey?: string | null,
    options: CrmOpportunityFieldCatalogOptions = {},
  ): Promise<CrmOpportunityFieldCatalog> {
    const catalog = await this.listBaseFields(ctx, businessModeKey);
    if (options.forAutomationRules) {
      catalog.fields.push(await this.formField(ctx));
    }
    if (!options.forPolicies) return catalog;

    return {
      ...catalog,
      fields: [
        ...catalog.fields,
        ...CRM_CONTACT_FIELDS,
        CRM_PRODUCT_INTEREST_FIELD,
      ],
      productOffers: await this.registeredProductOffers(ctx),
    };
  }

  private async formField(ctx: RequestContext): Promise<CrmOpportunityFieldSpec> {
    const scope = resolveInboxCompanyScope(ctx);
    const forms = await this.formsRepository.find({
      where: {
        tenantId: scope.tenantId,
        workspaceId: scope.workspaceId,
        agencyClientId: scope.agencyClientId ?? IsNull(),
        companyContextId: scope.companyContextId ?? IsNull(),
      },
      select: { id: true, name: true, destination: true },
      order: { name: 'ASC', id: 'ASC' },
    });

    return {
      key: CRM_OPPORTUNITY_FORM_FIELD_KEY,
      label: 'Formulário de origem',
      type: 'reference',
      group: 'deal',
      origin: 'core',
      developerOnly: false,
      essential: false,
      options: forms
        .filter((form) => form.destination?.target === 'leadflow_crm')
        .map((form) => ({ value: form.id, label: form.name })),
    };
  }

  private async registeredProductOffers(
    ctx: RequestContext,
  ): Promise<string[]> {
    const scope = resolveInboxCompanyScope(ctx);
    const settings = await this.settingsRepository.findOne({
      where:
        scope.scopeKind === 'company'
          ? {
              tenantId: scope.tenantId,
              workspaceId: scope.workspaceId,
              contextType: LeadFlowSettingsContextType.Client,
              agencyClientId: scope.agencyClientId,
              companyContextId: scope.companyContextId,
            }
          : {
              tenantId: scope.tenantId,
              workspaceId: scope.workspaceId,
              contextType: LeadFlowSettingsContextType.Agency,
              agencyClientId: IsNull(),
            },
      order: { updatedAt: 'DESC' },
    });
    return [...new Set(registeredOffers(settings?.companyContextPublished))];
  }

  private async listBaseFields(
    ctx: RequestContext,
    businessModeKey?: string | null,
  ): Promise<CrmOpportunityFieldCatalog> {
    // Lead Score fields are real and selectable in every Business Mode: the
    // score is computed for every opportunity, so a policy may gate on it
    // regardless of which qualification fields the mode declares.
    const core = [
      ...CRM_CORE_OPPORTUNITY_FIELDS,
      ...CRM_FOLLOW_UP_FIELDS,
      ...CRM_LEAD_SCORE_FIELDS,
    ];
    if (!businessModeKey) {
      return {
        businessModeKey: null,
        businessModeResolved: false,
        fields: core,
      };
    }

    const template = await this.findTemplate(ctx, businessModeKey);
    if (!template) {
      return {
        businessModeKey,
        businessModeResolved: false,
        fields: core,
      };
    }

    return {
      businessModeKey,
      businessModeResolved: true,
      fields: [
        ...core,
        ...businessModeFieldSpecs(template.qualificationFields),
      ],
    };
  }

  /**
   * Fields the Business Mode declares as necessary for a qualified lead.
   *
   * This is the definition the Lead Score qualification rule consumes. It is
   * empty when the mode is unknown — and an empty list must never be read as
   * "everything is filled in", which is why callers receive the resolution flag
   * alongside it.
   */
  async essentialFields(
    ctx: RequestContext,
    businessModeKey: string | null,
  ): Promise<{ resolved: boolean; fields: CrmOpportunityFieldSpec[] }> {
    const catalog = await this.listFields(ctx, businessModeKey);
    return {
      resolved: catalog.businessModeResolved,
      fields: catalog.fields.filter((spec) => spec.essential),
    };
  }

  /** Whether policy may reference this key at all. Structural, not scoped. */
  isAddressable(key: string): boolean {
    return isAddressableOpportunityField(key);
  }

  /**
   * Tenant templates win over the official ones, matching how the Business Mode
   * template service resolves elsewhere. Highest version of each.
   */
  private async findTemplate(
    ctx: RequestContext,
    key: string,
  ): Promise<LeadFlowBusinessModeTemplateEntity | null> {
    const scoped = await this.templatesRepository.findOne({
      where: {
        tenantId: ctx.tenantId,
        key: key as LeadFlowBusinessModeTemplateEntity['key'],
        status: LeadFlowSettingsStatus.Active,
        deletedAt: IsNull(),
      },
      order: { version: 'DESC' },
    });
    if (scoped) return scoped;

    return this.templatesRepository.findOne({
      where: {
        tenantId: IsNull(),
        key: key as LeadFlowBusinessModeTemplateEntity['key'],
        status: LeadFlowSettingsStatus.Active,
        deletedAt: IsNull(),
      },
      order: { version: 'DESC' },
    });
  }
}
