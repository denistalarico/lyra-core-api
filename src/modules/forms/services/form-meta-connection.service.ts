import { Injectable, NotFoundException } from '@nestjs/common';
import { SocialOrganicConnectionService } from '../../social-organic/connections/social-organic-connection.service';
import { SocialOrganicOAuthService } from '../../social-organic/connections/social-organic-oauth.service';
import { META_ORGANIC_PROVIDER } from '../../social-organic/providers/meta/meta-organic-oauth.support';
import type { FormEntity } from '../entities/form.entity';
import { FormMetaLeadsService, metaLeadsView } from './form-meta-leads.service';

/**
 * "Conectar Página" on the form's Meta tab: the Social organic connection,
 * in the form's company and for leads only, so a company without the Social
 * product can receive Meta leads. Same Meta app, callback and webhook.
 */
@Injectable()
export class FormMetaConnectionService {
  constructor(
    private readonly oauth: SocialOrganicOAuthService,
    private readonly connections: SocialOrganicConnectionService,
    private readonly metaLeads: FormMetaLeadsService,
  ) {}

  async start(form: FormEntity, userId: string | null) {
    this.assertLeadForm(form);
    const { authorizationUrl } = await this.oauth.start({
      ...scopeOf(form),
      userId,
      provider: META_ORGANIC_PROVIDER,
      connectionMode: 'facebook',
      allowedAssetTypes: ['facebook_page'],
      leadAdsFormId: form.id,
    });
    return { authorizationUrl };
  }

  /** Pages the Meta login returned that are not connected in this company. */
  async candidates(form: FormEntity, connectionId: string) {
    const connection = (await this.connections.list(scopeOf(form))).find(
      (item) => item.id === connectionId,
    );
    if (!connection?.availableAssets)
      throw new NotFoundException('connection_not_found');
    const connected = new Set(
      (await this.pages(form)).map((page) => page.pageId),
    );
    return connection.availableAssets
      .filter(
        (asset) =>
          asset.assetType === 'facebook_page' &&
          !connected.has(asset.externalAssetId),
      )
      .map((asset) => ({
        pageId: asset.externalAssetId,
        name: asset.displayName,
      }));
  }

  /** Connects the chosen Pages and links them to the form (subscribing them). */
  async select(
    form: FormEntity,
    userId: string | null,
    connectionId: string,
    pageIds: string[],
  ) {
    this.assertLeadForm(form);
    await this.oauth.select({
      ...scopeOf(form),
      userId,
      provider: META_ORGANIC_PROVIDER,
      connectionId,
      externalAssetIds: pageIds,
    });
    const available = new Set(
      (await this.pages(form)).map((page) => page.pageId),
    );
    const kept = metaLeadsView(form).pageIds.filter((id) => available.has(id));
    return this.metaLeads.updateSettings(form, {
      pageIds: [...new Set([...kept, ...pageIds])],
    });
  }

  /**
   * Only connections made for leads: one made in Social also publishes and is
   * disconnected there.
   */
  async disconnect(
    form: FormEntity,
    userId: string | null,
    connectionId: string,
  ) {
    const pages = await this.pages(form);
    const removed = new Set(
      pages
        .filter(
          (page) => page.connectionId === connectionId && page.leadAdsOnly,
        )
        .map((page) => page.pageId),
    );
    if (!removed.size) throw new NotFoundException('connection_not_found');
    await this.connections.disconnect({
      ...scopeOf(form),
      connectionId,
      actorUserId: userId,
    });
    const available = new Set(pages.map((page) => page.pageId));
    return this.metaLeads.updateSettings(form, {
      pageIds: metaLeadsView(form).pageIds.filter(
        (id) => available.has(id) && !removed.has(id),
      ),
    });
  }

  private pages(form: FormEntity) {
    return this.metaLeads.listPages(form.tenantId, form.workspaceId, form);
  }

  private assertLeadForm(form: FormEntity) {
    if (form.type !== 'lead_capture' || form.status === 'archived')
      throw new NotFoundException('form_not_found');
  }
}

function scopeOf(form: FormEntity) {
  return {
    tenantId: form.tenantId,
    workspaceId: form.workspaceId,
    agencyClientId: form.agencyClientId,
    companyContextId: form.companyContextId,
  };
}
