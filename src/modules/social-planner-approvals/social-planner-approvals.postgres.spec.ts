import { AddClientApprovalSending1807600000000 } from '../../database/migrations/1807600000000-add-client-approval-sending';
import { AddSocialApprovalCommentRichContent1803500000000 } from '../../database/migrations/1803500000000-add-social-approval-comment-rich-content';
import { CreateSocialApprovalBoardPreferences1803200000000 } from '../../database/migrations/1803200000000-create-social-approval-board-preferences';
import { AddSocialApprovalPieceLifecycle1805800000000 } from '../../database/migrations/1805800000000-add-social-approval-piece-lifecycle';
import { randomUUID } from 'node:crypto';
import { DataSource, type DataSourceOptions } from 'typeorm';
import type { CompanyAwareScope } from '../../common/context/company-aware-scope';
import type { RequestContext } from '../../common/context/request-context.interface';
import { MediaAssetEntity } from '../../common/media-assets/media-asset.entity';
import { getAgencyTypeOrmConfig } from '../../config/typeorm.config';
import { CreateSocialApprovals1795100000000 } from '../../database/migrations/1795100000000-create-social-approvals';
import { AddSocialApprovalViewedAudit1795800000000 } from '../../database/migrations/1795800000000-add-social-approval-viewed-audit';
import { AddSocialApprovalCommentVisibility1797400000000 } from '../../database/migrations/1797400000000-add-social-approval-comment-visibility';
import { AllowOwnScopeSocialApprovals1798800000000 } from '../../database/migrations/1798800000000-allow-own-scope-social-approvals';
import { CreateSocialApprovalPieces1802900000000 } from '../../database/migrations/1802900000000-create-social-approval-pieces';
import { AddSocialApprovalPieceDescription1803400000000 } from '../../database/migrations/1803400000000-add-social-approval-piece-description';
import { AddSocialApprovalCardCustomization1803300000000 } from '../../database/migrations/1803300000000-add-social-approval-card-customization';
import { describePostgresIntegration } from '../../testing/postgres-integration';
import { AgencyUserProfileEntity } from '../agency/entities/agency-settings.entities';
import { ClientAreaMemberModuleAccessEntity } from '../client-area/entities/client-area-member-module-access.entity';
import { ClientAreaMembershipEntity } from '../client-area/entities/client-area-membership.entity';
import { ClientApprovalTextEditService } from '../social-approvals/client/client-approval-text-edit.service';
import {
  SocialApprovalCommentEntity,
  SocialApprovalEventEntity,
  SocialApprovalPieceEntity,
  SocialApprovalRequestEntity,
  SocialApprovalSettingsEntity,
  SocialApprovalSnapshotEntity,
  SocialApprovalStageDecisionEntity,
  SocialApprovalStepEntity,
  type ApprovalTableSnapshotPayload,
} from '../social-approvals/entities';
import { SocialApprovalAuthorityService } from '../social-approvals/social-approval-authority.service';
import { SocialApprovalTransitionRegistry } from '../social-approvals/approval-transition.port';
import { SocialApprovalPieceActionsService } from '../social-approvals/social-approval-piece-actions.service';
import { SocialApprovalPieceSyncService } from '../social-approvals/social-approval-piece-sync.service';
import { SocialApprovalPiecesService } from '../social-approvals/social-approval-pieces.service';
import { SocialApprovalSettingsService } from '../social-approvals/social-approval-settings.service';
import { SocialApprovalsService } from '../social-approvals/social-approvals.service';
import { ApprovalSubjectResolver } from '../social-approvals/subjects/approval-subject-resolver';
import {
  CreativeAssetEntity,
  CreativeAssetVersionEntity,
  CreativeFolderEntity,
  CreativeProductionEntity,
} from '../social-creative-studio/entities';
import {
  SocialCampaignInstanceEntity,
  SocialContentDestinationEntity,
  SocialContentItemEntity,
  SocialContentRevisionEntity,
  SocialDestinationCreativeEntity,
  SocialPlanEntity,
} from '../social-planner/entities';
import { SocialPublicationService } from '../social-organic/publication/social-publication.service';
import { SocialContentProductionStatusService } from '../social-planner/services/social-content-production-status.service';
import { SocialPlannerService } from '../social-planner/services/social-planner.service';
import { SocialPlannerApprovalsService } from './social-planner-approvals.service';

const run = describePostgresIntegration();

/**
 * AR3 — the backend acceptance matrix, on real PostgreSQL in a throwaway
 * schema of the guarded `_test` database. Only the Studio's own send is a
 * stand-in, because it is covered by its own suite.
 */
run('AR3 Planner send and client text edit (real PostgreSQL)', () => {
  const schema = `ar3_${randomUUID().replace(/-/g, '')}`;
  const tenantId = randomUUID();
  const workspaceId = randomUUID();
  const clientA = randomUUID();
  const companyA = randomUUID();
  const scopeA: CompanyAwareScope = {
    tenantId,
    workspaceId,
    agencyClientId: clientA,
    companyContextId: companyA,
  };
  const own: CompanyAwareScope = {
    tenantId,
    workspaceId,
    agencyClientId: null,
    companyContextId: null,
  };
  const ownerUser = randomUUID();
  const clientOwner = randomUUID();
  const memberOne = randomUUID();
  const memberTwo = randomUUID();
  const membershipIds: Record<string, string> = {};

  const SUBJECT_TABLES = [
    MediaAssetEntity,
    SocialPlanEntity,
    SocialContentItemEntity,
    SocialContentRevisionEntity,
    SocialContentDestinationEntity,
    SocialDestinationCreativeEntity,
    SocialCampaignInstanceEntity,
    CreativeFolderEntity,
    CreativeAssetEntity,
    CreativeAssetVersionEntity,
    CreativeProductionEntity,
    ClientAreaMembershipEntity,
    ClientAreaMemberModuleAccessEntity,
    AgencyUserProfileEntity,
  ];
  const APPROVAL_TABLES = [
    SocialApprovalRequestEntity,
    SocialApprovalCommentEntity,
    SocialApprovalStageDecisionEntity,
    SocialApprovalPieceEntity,
    SocialApprovalStepEntity,
    SocialApprovalSnapshotEntity,
    SocialApprovalEventEntity,
    SocialApprovalSettingsEntity,
  ];

  let db: DataSource;
  let approvals: SocialApprovalsService;
  let settings: SocialApprovalSettingsService;
  let pieces: SocialApprovalPiecesService;
  let sync: SocialApprovalPieceSyncService;
  let actions: SocialApprovalPieceActionsService;
  let planner: SocialPlannerService;
  let service: SocialPlannerApprovalsService;
  let textEdit: ClientApprovalTextEditService;

  /** Items with a Studio selection; everything else has none. */
  const selections = new Map<string, unknown>();
  const studioSend = jest.fn();

  function options(entities: DataSourceOptions['entities'], name: string) {
    const base = getAgencyTypeOrmConfig() as Extract<
      DataSourceOptions,
      { type: 'postgres' }
    >;
    return {
      ...base,
      type: 'postgres' as const,
      name,
      entities,
      migrations: [],
      migrationsRun: false,
      synchronize: false,
      schema,
      extra: { options: `-c search_path=${schema},public`, max: 8 },
    };
  }

  beforeAll(async () => {
    const bootstrap = new DataSource(options(SUBJECT_TABLES, `${schema}_boot`));
    await bootstrap.initialize();
    await bootstrap.query(`CREATE SCHEMA "${schema}"`);
    await bootstrap.synchronize();
    await bootstrap.query(`
      CREATE TABLE agency_client_company_contexts (
        id uuid PRIMARY KEY, tenant_id uuid NOT NULL, workspace_id uuid NOT NULL,
        agency_client_id uuid NOT NULL,
        UNIQUE (id, tenant_id, workspace_id, agency_client_id)
      )`);
    await bootstrap.query(
      `INSERT INTO agency_client_company_contexts VALUES ($1,$2,$3,$4)`,
      [companyA, tenantId, workspaceId, clientA],
    );
    const runner = bootstrap.createQueryRunner();
    await new CreateSocialApprovals1795100000000().up(runner);
    await new AddSocialApprovalViewedAudit1795800000000().up(runner);
    await new AddSocialApprovalCommentVisibility1797400000000().up(runner);
    await new AllowOwnScopeSocialApprovals1798800000000().up(runner);
    await new CreateSocialApprovalPieces1802900000000().up(runner);
    await new AddSocialApprovalCardCustomization1803300000000().up(runner);
    await new AddSocialApprovalPieceDescription1803400000000().up(runner);
    await new AddSocialApprovalCommentRichContent1803500000000().up(runner);
    await new CreateSocialApprovalBoardPreferences1803200000000().up(runner);
    await new AddSocialApprovalPieceLifecycle1805800000000().up(runner);
    await new AddClientApprovalSending1807600000000().up(runner);
    await runner.release();
    await bootstrap.destroy();

    db = new DataSource(
      options([...SUBJECT_TABLES, ...APPROVAL_TABLES], schema),
    );
    await db.initialize();

    const resolver = new ApprovalSubjectResolver(
      db.getRepository(CreativeAssetEntity),
      db.getRepository(CreativeAssetVersionEntity),
      db.getRepository(SocialPlanEntity),
      db.getRepository(SocialContentItemEntity),
      db.getRepository(SocialContentRevisionEntity),
      db.getRepository(SocialApprovalSnapshotEntity),
      db.getRepository(SocialApprovalStepEntity),
    );
    const authority = new SocialApprovalAuthorityService();
    settings = new SocialApprovalSettingsService(db, authority);
    pieces = new SocialApprovalPiecesService(db);
    const transitions = new SocialApprovalTransitionRegistry();
    approvals = new SocialApprovalsService(
      db.getRepository(SocialApprovalRequestEntity),
      db.getRepository(SocialApprovalCommentEntity),
      db.getRepository(SocialApprovalStageDecisionEntity),
      db,
      resolver,
      pieces,
      authority,
      settings,
      undefined,
      transitions,
    );
    sync = new SocialApprovalPieceSyncService(db, pieces);
    actions = new SocialApprovalPieceActionsService(
      db,
      approvals,
      pieces,
      {
        resolve: async ({ mediaAssetId }: { mediaAssetId: string }) => ({
          id: mediaAssetId,
          mimeType: 'image/png',
        }),
      } as never,
      {} as never,
    );
    planner = new SocialPlannerService(
      db.getRepository(SocialPlanEntity),
      db.getRepository(SocialContentItemEntity),
      db.getRepository(SocialContentDestinationEntity),
      db.getRepository(SocialContentRevisionEntity),
      {} as never,
      pieces,
    );
    const readiness = {
      snapshot: async (scope: CompanyAwareScope, id: string) => {
        const contentItem = await planner['contentRepository'].findOneOrFail({
          where: {
            id,
            tenantId: scope.tenantId,
            workspaceId: scope.workspaceId,
          },
        });
        const plan = await db.getRepository(SocialPlanEntity).findOneOrFail({
          where: { id: contentItem.planId },
        });
        if (plan.companyContextId !== scope.companyContextId)
          throw Object.assign(new Error('not found'), { status: 404 });
        const selection = selections.get(id) ?? null;
        return {
          contentItem,
          selection,
          approval: { state: 'not_sent', projection: null },
        };
      },
    };
    service = new SocialPlannerApprovalsService(
      db,
      approvals,
      pieces,
      actions,
      sync,
      resolver,
      new SocialContentProductionStatusService(
        db.getRepository(SocialContentItemEntity),
        db.getRepository(SocialPlanEntity),
      ),
      { sendSelectedForApproval: studioSend } as never,
      readiness as never,
      transitions,
      { assertCan: jest.fn() } as never,
      planner,
    );
    service.onModuleInit();
    textEdit = new ClientApprovalTextEditService(
      db,
      approvals,
      pieces,
      settings,
      authority,
      planner,
    );

    const members = db.getRepository(ClientAreaMembershipEntity);
    const add = async (
      key: string,
      userId: string,
      role: 'client_owner' | 'client_member',
    ) => {
      const row = await members.save({
        tenantId,
        workspaceId,
        agencyClientId: clientA,
        companyContextId: companyA,
        userId,
        role,
        status: 'active',
        grantedByUserId: null,
        grantedAt: new Date(),
        revokedByUserId: null,
        revokedAt: null,
      });
      membershipIds[key] = row.id;
      if (role === 'client_member')
        await db.getRepository(ClientAreaMemberModuleAccessEntity).save({
          membershipId: row.id,
          tenantId,
          workspaceId,
          moduleKey: 'approvals',
          level: 'manager',
          grantedByUserId: ownerUser,
          grantedBySurface: 'agency',
        } as never);
    };
    await add('owner', clientOwner, 'client_owner');
    await add('one', memberOne, 'client_member');
    await add('two', memberTwo, 'client_member');
  });

  afterAll(async () => {
    if (db?.isInitialized) {
      await db.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await db.destroy();
    }
  });

  beforeEach(async () => {
    await db.query(`DELETE FROM social_approval_settings`);
    selections.clear();
    studioSend.mockReset();
  });

  const ctx = (scope: CompanyAwareScope = scopeA): RequestContext => ({
    tenantId,
    workspaceId,
    userId: ownerUser,
    role: 'owner',
    managedContext: scope.agencyClientId
      ? ({
          operatingMode: 'client',
          clientId: scope.agencyClientId,
          companyContextId: scope.companyContextId,
          managedTenantId: null,
        } as never)
      : undefined,
  });

  const plan = async (scope: CompanyAwareScope = scopeA) =>
    (await db.getRepository(SocialPlanEntity).save({
      ...scope,
      title: 'Plano Dezembro',
      periodStart: '2026-12-01',
      periodEnd: '2099-12-31',
      status: 'draft',
      deletedAt: null,
    } as never)) as unknown as SocialPlanEntity;

  const item = async (
    planId: string,
    scope: CompanyAwareScope = scopeA,
    extra: Record<string, unknown> = {},
  ) =>
    (await db.getRepository(SocialContentItemEntity).save({
      tenantId,
      workspaceId,
      agencyClientId: scope.agencyClientId,
      planId,
      title: `Item ${randomUUID().slice(0, 6)}`,
      hashtags: [],
      planningStatus: 'planned',
      plannedDate: '2026-12-10',
      sortOrder: 0,
      ...extra,
    } as never)) as unknown as SocialContentItemEntity;

  /** Item with a saved text, through the Planner's own write. */
  async function withCopy(scope: CompanyAwareScope = scopeA, planId?: string) {
    const id = planId ?? (await plan(scope)).id;
    const row = await item(id, scope);
    await planner.createRevision(scope, row.id, ownerUser, {
      copy: 'texto original',
    });
    return { planId: id, itemId: row.id };
  }

  async function uploadDirect(
    itemId: string,
    placement = 'feed',
    scope = scopeA,
  ) {
    const destination = (await db
      .getRepository(SocialContentDestinationEntity)
      .save({
        tenantId,
        workspaceId,
        agencyClientId: scope.agencyClientId,
        contentItemId: itemId,
        channel: 'instagram',
        placement,
      } as never)) as unknown as SocialContentDestinationEntity;
    const mediaAssetId = randomUUID();
    await db.getRepository(SocialDestinationCreativeEntity).save({
      tenantId,
      workspaceId,
      agencyClientId: scope.agencyClientId,
      destinationId: destination.id,
      contentItemId: itemId,
      mediaAssetId,
      organicAssetId: randomUUID(),
    } as never);
    return mediaAssetId;
  }

  const internalApprove = (id: string, scope = scopeA) =>
    approvals.approveInternal(scope, id, ownerUser, 'owner');
  const clientApprove = (id: string, userId = clientOwner) =>
    approvals.clientApprove(scopeA, id, { type: 'user', userId });
  const editor = (userId: string) => ({
    userId,
    surface: 'client_area' as const,
  });
  const request = (id: string) =>
    db.getRepository(SocialApprovalRequestEntity).findOneByOrFail({ id });
  const pieceOf = (kind: SocialApprovalPieceEntity['kind'], sourceId: string) =>
    db
      .getRepository(SocialApprovalPieceEntity)
      .findOneByOrFail({ kind, sourceId });
  const stepsOf = (pieceId: string) =>
    db.getRepository(SocialApprovalStepEntity).find({ where: { pieceId } });
  const eventTypes = async (pieceId: string) =>
    (
      await db.getRepository(SocialApprovalEventEntity).find({
        where: { pieceId },
        order: { createdAt: 'ASC' },
      })
    ).map((event) => event.type);
  const planningStatus = async (id: string) =>
    (await db.getRepository(SocialContentItemEntity).findOneByOrFail({ id }))
      .planningStatus;
  const code = (expected: string) =>
    expect.objectContaining({
      response: expect.objectContaining({ code: expected }),
    });
  const contexts = [{ clientId: clientA, companyContextId: companyA }];

  /** Sent, approved internally and now waiting on the client. */
  async function copyAwaitingClient() {
    const created = await withCopy();
    const sent = await service.sendContent(ctx(), created.itemId, 'copy');
    await internalApprove(sent.copy!.approvalId!);
    return { ...created, approvalId: sent.copy!.approvalId! };
  }

  describe('tables (R-09, D-11)', () => {
    it('sends without leaving a draft, warns about gaps and reports the rows', async () => {
      const { id } = await plan();
      await item(id, scopeA, { title: 'Natal' });
      await item(id, scopeA, { title: 'Sem data', plannedDate: null });
      await item(id, scopeA, { title: 'Só calendário', calendarOnly: true });

      const sent = await service.sendPlanTable(ctx(), id);

      expect(sent.status).toBe('awaiting_internal_review');
      expect(sent.itemCount).toBe(2);
      expect(sent.warnings).toEqual({
        itemsWithoutDate: 1,
        itemsWithoutTitle: 0,
      });
      const snapshot = await db
        .getRepository(SocialApprovalSnapshotEntity)
        .findOneByOrFail({
          id: (await request(sent.approvalId)).subjectRevisionId,
        });
      const payload = snapshot.payload as ApprovalTableSnapshotPayload;
      expect(payload.rows.map((row) => row.title)).toEqual([
        'Natal',
        'Sem data',
      ]);
      expect(payload.rows[0].plannedDate).toBe('10/12/2026');
      expect(JSON.stringify(payload)).not.toContain('brief');
    });

    it('a double click is one send; a changed table is a new snapshot', async () => {
      const { id } = await plan();
      const row = await item(id, scopeA, { title: 'Original' });
      const first = await service.sendPlanTable(ctx(), id);
      const again = await service.sendPlanTable(ctx(), id);
      expect(again).toMatchObject({
        changed: false,
        approvalId: first.approvalId,
      });

      await db
        .getRepository(SocialContentItemEntity)
        .update(row.id, { title: 'Novo título' });
      const second = await service.sendPlanTable(ctx(), id);

      expect(second.approvalId).not.toBe(first.approvalId);
      expect(second.revisionLabel).toBe('r2');
      expect((await request(first.approvalId)).status).toBe('superseded');
    });

    it('refuses a table the board would hide (D-31)', async () => {
      const { id } = await plan();
      await item(id, scopeA, { planningStatus: 'posted' });
      await expect(service.sendPlanTable(ctx(), id)).rejects.toEqual(
        code('approval_table_empty'),
      );
      const closed = (await db
        .getRepository(SocialCampaignInstanceEntity)
        .save({
          ...scopeA,
          name: 'Encerrada',
          status: 'completed',
        } as never)) as unknown as SocialCampaignInstanceEntity;
      await expect(service.sendCampaignTable(ctx(), closed.id)).rejects.toEqual(
        code('approval_content_unavailable'),
      );
    });

    it('refuses an empty table and hides another scope', async () => {
      const { id } = await plan();
      await expect(service.sendPlanTable(ctx(), id)).rejects.toEqual(
        code('approval_table_empty'),
      );
      await expect(service.sendPlanTable(ctx(own), id)).rejects.toMatchObject({
        status: 404,
      });
    });

    it('a campaign snapshot carries the campaign and only its items', async () => {
      const { id } = await plan();
      const campaign = (await db
        .getRepository(SocialCampaignInstanceEntity)
        .save({
          ...scopeA,
          name: 'Natal',
          objective: 'Vendas',
          startsOn: '2026-12-01',
          endsOn: '2099-12-25',
          status: 'planned',
        } as never)) as unknown as SocialCampaignInstanceEntity;
      await item(id, scopeA, {
        title: 'Da campanha',
        campaignInstanceId: campaign.id,
      });
      await item(id, scopeA, { title: 'Fora da campanha' });

      const sent = await service.sendCampaignTable(ctx(), campaign.id);

      const snapshot = await db
        .getRepository(SocialApprovalSnapshotEntity)
        .findOneByOrFail({
          id: (await request(sent.approvalId)).subjectRevisionId,
        });
      const payload = snapshot.payload as ApprovalTableSnapshotPayload;
      expect(payload.rows.map((row) => row.title)).toEqual(['Da campanha']);
      expect(payload.summary).toEqual(
        expect.arrayContaining([
          { label: 'Campanha', value: 'Natal' },
          { label: 'Período', value: '01/12/2026 a 25/12/2099' },
        ]),
      );
    });

    it('an approved table reopens when an item changes and recovers when it is undone (D-20)', async () => {
      const { id } = await plan();
      const row = await item(id, scopeA, { title: 'Original' });
      const sent = await service.sendPlanTable(ctx(), id);
      await internalApprove(sent.approvalId);
      await clientApprove(sent.approvalId);
      const piece = await pieceOf('plan_table', id);
      expect(piece.boardColumn).toBe('approved');

      await db
        .getRepository(SocialContentItemEntity)
        .update(row.id, { title: 'Alterado' });
      await sync.syncContexts(scopeA, contexts);

      expect((await stepsOf(piece.id))[0].isStale).toBe(true);
      expect((await pieceOf('plan_table', id)).boardColumn).toBe('preparation');
      expect(await eventTypes(piece.id)).toContain('reopened_stale');

      await db
        .getRepository(SocialContentItemEntity)
        .update(row.id, { title: 'Original' });
      await sync.syncContexts(scopeA, contexts);
      expect((await pieceOf('plan_table', id)).boardColumn).toBe('approved');
    });

    it('publishing an item does not make its approved table stale', async () => {
      const { id } = await plan();
      const row = await item(id, scopeA, { title: 'Publica' });
      await item(id, scopeA, { title: 'Continua' });
      const sent = await service.sendPlanTable(ctx(), id);
      await internalApprove(sent.approvalId);
      await clientApprove(sent.approvalId);

      await db
        .getRepository(SocialContentItemEntity)
        .update(row.id, { planningStatus: 'posted' });
      await sync.syncContexts(scopeA, contexts);

      expect((await pieceOf('plan_table', id)).boardColumn).toBe('approved');
    });
  });

  describe('send order (D-21)', () => {
    it('sequential: the creative waits for the approved copy and is never sent by itself', async () => {
      const { itemId } = await withCopy();
      await uploadDirect(itemId);

      const sent = await service.sendContent(ctx(), itemId, 'sequential');
      expect(sent.copy?.status).toBe('awaiting_internal_review');
      expect(sent.creative).toBeNull();
      const state = await service.contentState(ctx(), itemId);
      expect(state.modes.creative).toEqual({
        allowed: false,
        blocker: 'copy_not_approved',
      });
      await expect(
        service.sendContent(ctx(), itemId, 'creative'),
      ).rejects.toEqual(code('approval_copy_not_approved'));

      await internalApprove(sent.copy!.approvalId!);
      await clientApprove(sent.copy!.approvalId!);
      expect(await planningStatus(itemId)).toBe('copy_ready');
      const piece = await pieceOf('content_item', itemId);
      const steps = await stepsOf(piece.id);
      const creativeStep = steps.find((step) => step.kind === 'creative')!;
      expect(creativeStep.currentRequestId).toBeNull();
      expect(piece.boardColumn).toBe('preparation');
      expect(piece.activeStepId).toBe(creativeStep.id);

      const creative = await service.sendContent(ctx(), itemId, 'creative');
      expect(creative.creative?.status).toBe('awaiting_internal_review');
      expect(await planningStatus(itemId)).toBe('creative_ready');
      const row = await request(creative.creative!.approvalId!);
      expect(row.subjectType).toBe('approval_snapshot');
      expect(row.displayType).toBe('media_set');
    });

    it('approving a copy that is no longer the current text moves nothing (D-22)', async () => {
      const { itemId, approvalId } = await copyAwaitingClient();
      await planner.createRevision(scopeA, itemId, ownerUser, {
        copy: 'texto mais novo',
      });
      await clientApprove(approvalId);
      expect(await planningStatus(itemId)).toBe('planned');
    });

    it('together: refuses what is not ready before writing anything', async () => {
      const { itemId } = await withCopy();
      await expect(
        service.sendContent(ctx(), itemId, 'together'),
      ).rejects.toMatchObject({
        response: expect.objectContaining({
          code: 'approval_together_not_ready',
          missing: ['creative'],
        }),
      });
      expect(
        await db.getRepository(SocialApprovalRequestEntity).count({
          where: { subjectId: itemId },
        }),
      ).toBe(0);
    });

    it('together: both steps move and the Planner walks through copy_ready (D-22)', async () => {
      const { itemId } = await withCopy();
      await uploadDirect(itemId);

      const sent = await service.sendContent(ctx(), itemId, 'together');

      expect(sent.copy?.status).toBe('awaiting_internal_review');
      expect(sent.creative?.status).toBe('awaiting_internal_review');
      const piece = await pieceOf('content_item', itemId);
      expect(piece.sendOrder).toBe('together');
      expect(piece.boardColumn).toBe('internal_review');
      const row = await db
        .getRepository(SocialContentItemEntity)
        .findOneByOrFail({ id: itemId });
      expect(row.planningStatus).toBe('creative_ready');
    });

    it('a Studio selection is submitted, not left as a draft, and keeps the batch', async () => {
      const { itemId } = await withCopy();
      const assetId = randomUUID();
      const versionId = randomUUID();
      await db.getRepository(CreativeAssetEntity).save({
        ...scopeA,
        id: assetId,
        name: 'Arte',
        assetType: 'image',
        status: 'ready',
        contentItemId: itemId,
        currentVersionId: null,
      } as never);
      await db.getRepository(CreativeAssetVersionEntity).save({
        id: versionId,
        creativeAssetId: assetId,
        versionNumber: 1,
        mediaAssetId: randomUUID(),
        source: 'upload',
      } as never);
      selections.set(itemId, {
        asset: { id: assetId },
        version: { id: versionId },
        unavailableReason: null,
      });
      studioSend.mockImplementation(async () => {
        const draft = await approvals.create(scopeA, ownerUser, {
          subjectType: 'creative_version',
          subjectId: assetId,
          subjectRevisionId: versionId,
        });
        return { changed: true, approvalId: draft.id };
      });

      const { batchId, sent, results } = await service.sendContentBatch(
        ctx(),
        [itemId],
        'together',
      );

      expect(results[0]).toMatchObject({ ok: true });
      expect(sent).toBe(1);
      const requests = await db
        .getRepository(SocialApprovalRequestEntity)
        .find({ where: { batchId } });
      expect(requests.map((row) => row.status).sort()).toEqual([
        'awaiting_internal_review',
        'awaiting_internal_review',
      ]);
      expect(requests.map((row) => row.subjectType).sort()).toEqual([
        'creative_version',
        'planner_content_revision',
      ]);
    });

    it('a batch shares one id and reports the item that could not go', async () => {
      const first = await withCopy();
      const second = await withCopy();
      const noText = await item((await plan()).id);

      const outcome = await service.sendContentBatch(
        ctx(),
        [first.itemId, second.itemId, noText.id],
        'copy',
      );

      expect(outcome.sent).toBe(2);
      expect(outcome.failed).toBe(1);
      expect(outcome.results[2]).toMatchObject({
        ok: false,
        code: 'approval_copy_not_ready',
      });
      expect(
        await db
          .getRepository(SocialApprovalRequestEntity)
          .count({ where: { batchId: outcome.batchId } }),
      ).toBe(2);
    });

    it('a repeated copy send does nothing', async () => {
      const { itemId } = await withCopy();
      const first = await service.sendContent(ctx(), itemId, 'copy');
      const again = await service.sendContent(ctx(), itemId, 'copy');
      expect(again.changed).toBe(false);
      expect(again.copy?.approvalId).toBe(first.copy?.approvalId);
    });
  });

  describe('auto send: the server decides what goes', () => {
    it('text and creative ready go together; nothing new is refused', async () => {
      const { itemId } = await withCopy();
      await uploadDirect(itemId);
      expect((await service.contentState(ctx(), itemId)).next).toMatchObject({
        mode: 'together',
        parts: ['copy', 'creative'],
        changes: [
          { part: 'copy', resend: false },
          { part: 'creative', resend: false },
        ],
      });

      const sent = await service.sendContent(ctx(), itemId, 'auto');
      expect(sent.mode).toBe('together');
      expect(sent.copy?.status).toBe('awaiting_internal_review');
      expect(sent.creative?.status).toBe('awaiting_internal_review');

      const state = await service.contentState(ctx(), itemId);
      expect(state.next).toMatchObject({ mode: null, blocker: 'in_review' });
      await expect(service.sendContent(ctx(), itemId, 'auto')).rejects.toEqual(
        code('approval_nothing_to_send'),
      );
    });

    it('after the text is approved, only the new creative goes', async () => {
      const { itemId, approvalId } = await copyAwaitingClient();
      await clientApprove(approvalId);
      expect((await service.contentState(ctx(), itemId)).next).toMatchObject({
        mode: null,
        blocker: 'creative_missing',
      });

      await uploadDirect(itemId);
      const sent = await service.sendContent(ctx(), itemId, 'auto');

      expect(sent.mode).toBe('creative');
      expect(sent.copy).toBeNull();
      expect(sent.creative?.status).toBe('awaiting_internal_review');
    });

    it('a piece with only a creative sends just the creative', async () => {
      const row = await item((await plan()).id);
      await uploadDirect(row.id);

      const sent = await service.sendContent(ctx(), row.id, 'auto');

      expect(sent.mode).toBe('creative');
      expect(sent.creative?.status).toBe('awaiting_internal_review');
      expect(await planningStatus(row.id)).toBe('creative_ready');
    });

    it('a changed text after approval is a resend of the text only', async () => {
      const { itemId, approvalId } = await copyAwaitingClient();
      await clientApprove(approvalId);
      await planner.createRevision(scopeA, itemId, ownerUser, {
        copy: 'texto alterado',
      });

      expect((await service.contentState(ctx(), itemId)).next).toMatchObject({
        mode: 'copy',
        parts: ['copy'],
        changes: [{ part: 'copy', resend: true, previousStatus: 'approved' }],
      });
    });

    it('an unchanged text sent back for changes cannot go again', async () => {
      const { itemId, approvalId } = await copyAwaitingClient();
      await approvals.clientRequestChanges(
        scopeA,
        approvalId,
        { type: 'user', userId: clientOwner },
        'Trocar a chamada',
      );

      expect((await service.contentState(ctx(), itemId)).next).toMatchObject({
        mode: null,
        blocker: 'unchanged',
      });
      await expect(service.sendContent(ctx(), itemId, 'copy')).rejects.toEqual(
        code('approval_nothing_changed'),
      );
    });

    it('an approved, unchanged table cannot go again', async () => {
      const { id } = await plan();
      await item(id);
      const sent = await service.sendPlanTable(ctx(), id);
      await internalApprove(sent.approvalId);
      await clientApprove(sent.approvalId);

      expect(await service.planState(ctx(), id)).toMatchObject({
        canSend: false,
        blocker: 'approved',
        resend: true,
      });
      await expect(service.sendPlanTable(ctx(), id)).rejects.toEqual(
        code('approval_nothing_changed'),
      );
    });

    it('a batch counts items with nothing new apart from failures', async () => {
      const sent = await withCopy();
      await service.sendContent(ctx(), sent.itemId, 'copy');
      const fresh = await withCopy();

      const outcome = await service.sendContentBatch(
        ctx(),
        [sent.itemId, fresh.itemId],
        'auto',
      );

      expect(outcome).toMatchObject({ sent: 1, unchanged: 1, failed: 0 });
    });
  });

  describe('stale approvals (D-20)', () => {
    it('a new revision reopens an approved copy, with the event', async () => {
      const { itemId, approvalId } = await copyAwaitingClient();
      await clientApprove(approvalId);
      const piece = await pieceOf('content_item', itemId);
      const copyStep = (await stepsOf(piece.id)).find(
        (step) => step.kind === 'copy',
      )!;
      expect(copyStep.isStale).toBe(false);

      await planner.createRevision(scopeA, itemId, ownerUser, {
        copy: 'texto alterado depois',
      });

      expect(
        (await stepsOf(piece.id)).find((step) => step.kind === 'copy')!.isStale,
      ).toBe(true);
      expect(await eventTypes(piece.id)).toContain('reopened_stale');
      expect((await request(approvalId)).status).toBe('approved');
      const state = await service.contentState(ctx(), itemId);
      expect(state.copy).toMatchObject({ isStale: true, blocker: null });
    });

    it('selecting another version reopens an approved creative', async () => {
      const { itemId } = await withCopy();
      const assetId = randomUUID();
      const approvedVersion = randomUUID();
      const otherVersion = randomUUID();
      await db.getRepository(CreativeAssetEntity).save({
        ...scopeA,
        id: assetId,
        name: 'Arte',
        assetType: 'image',
        status: 'ready',
        contentItemId: itemId,
        currentVersionId: null,
      } as never);
      await db.getRepository(CreativeAssetVersionEntity).save(
        [approvedVersion, otherVersion].map((id, index) => ({
          id,
          creativeAssetId: assetId,
          versionNumber: index + 1,
          mediaAssetId: randomUUID(),
          source: 'upload',
        })) as never,
      );
      const production = (await db
        .getRepository(CreativeProductionEntity)
        .save({
          ...scopeA,
          contentItemId: itemId,
          selectedCreativeAssetId: assetId,
          selectedVersionId: approvedVersion,
        } as never)) as unknown as CreativeProductionEntity;
      const created = await approvals.create(scopeA, ownerUser, {
        subjectType: 'creative_version',
        subjectId: assetId,
        subjectRevisionId: approvedVersion,
      });
      await approvals.submit(scopeA, created.id, ownerUser);
      await internalApprove(created.id);
      await clientApprove(created.id);

      await db
        .getRepository(CreativeProductionEntity)
        .update(production.id, { selectedVersionId: otherVersion });
      await pieces.recomputeContentItem(undefined, itemId);

      const piece = await pieceOf('content_item', itemId);
      expect(
        (await stepsOf(piece.id)).find((step) => step.kind === 'creative')!
          .isStale,
      ).toBe(true);
    });

    it('replacing a direct upload reopens its approved media set', async () => {
      const { itemId } = await withCopy();
      await uploadDirect(itemId);
      const copy = await service.sendContent(ctx(), itemId, 'copy');
      await internalApprove(copy.copy!.approvalId!);
      await clientApprove(copy.copy!.approvalId!);
      const creative = await service.sendContent(ctx(), itemId, 'creative');
      await internalApprove(creative.creative!.approvalId!);
      await clientApprove(creative.creative!.approvalId!);

      await uploadDirect(itemId, 'story');
      await sync.syncContexts(scopeA, contexts);

      const piece = await pieceOf('content_item', itemId);
      expect(
        (await stepsOf(piece.id)).find((step) => step.kind === 'creative')!
          .isStale,
      ).toBe(true);
      expect(piece.boardColumn).toBe('preparation');
    });
  });

  describe('client text edit (D-02, D-03)', () => {
    const allowEdit = (extra: Record<string, unknown> = {}) =>
      settings.update(scopeA, ownerUser, {
        clientCanEditText: true,
        ...extra,
      } as never);

    it('is refused while the setting is off, and writes nothing', async () => {
      const { approvalId, itemId } = await copyAwaitingClient();
      await expect(
        textEdit.edit(scopeA, approvalId, { copy: 'x' }, editor(clientOwner)),
      ).rejects.toEqual(code('approval_text_edit_disabled'));
      expect((await request(approvalId)).status).toBe('awaiting_client');
      expect(
        await db
          .getRepository(SocialContentRevisionEntity)
          .count({ where: { contentItemId: itemId } }),
      ).toBe(1);
    });

    it('save: a client_edit revision becomes the current text, and the old request is superseded', async () => {
      await allowEdit();
      const { approvalId, itemId } = await copyAwaitingClient();

      const finalId = await textEdit.edit(
        scopeA,
        approvalId,
        { copy: 'texto do cliente' },
        editor(clientOwner),
      );

      expect(finalId).not.toBe(approvalId);
      const [previous, current, row] = await Promise.all([
        request(approvalId),
        request(finalId),
        db
          .getRepository(SocialContentItemEntity)
          .findOneByOrFail({ id: itemId }),
      ]);
      expect(previous.status).toBe('superseded');
      expect(current.status).toBe('awaiting_client');
      expect(current.sentToClientAt).not.toBeNull();
      expect(current.requestedByUserId).toBe(ownerUser);
      expect(row.copy).toBe('texto do cliente');
      expect(row.currentRevisionId).toBe(current.subjectRevisionId);
      const revision = await db
        .getRepository(SocialContentRevisionEntity)
        .findOneByOrFail({ id: current.subjectRevisionId });
      expect(revision.source).toBe('client_edit');
      expect(revision.createdById).toBe(clientOwner);
      expect(
        await eventTypes((await pieceOf('content_item', itemId)).id),
      ).toContain('edited');
    });

    it('nothing changed: no new revision, and "Salvar e aprovar" just approves', async () => {
      await allowEdit();
      const { approvalId } = await copyAwaitingClient();
      const finalId = await textEdit.edit(
        scopeA,
        approvalId,
        { copy: 'texto original', approve: true },
        editor(clientOwner),
      );
      expect(finalId).toBe(approvalId);
      expect((await request(approvalId)).status).toBe('approved');
    });

    it('"Todos": an edit restarts the round and the same-transaction approval counts', async () => {
      await allowEdit({
        clientDecisionPolicy: 'all',
        clientApproverMembershipIds: [membershipIds.one, membershipIds.two],
      });
      const { approvalId } = await copyAwaitingClient();
      await clientApprove(approvalId, memberOne);

      const edited = await textEdit.edit(
        scopeA,
        approvalId,
        { copy: 'nova versão', approve: true },
        editor(memberTwo),
      );

      const round = await request(edited);
      expect(round.status).toBe('awaiting_client');
      expect(round.requiredClientApproverIds?.sort()).toEqual(
        [membershipIds.one, membershipIds.two].sort(),
      );
      await expect(clientApprove(edited, memberTwo)).rejects.toEqual(
        code('approval_already_decided'),
      );
      const done = await clientApprove(edited, memberOne);
      expect(done.status).toBe('approved');
    });

    it('"Salvar e aprovar" by someone not designated leaves nothing behind', async () => {
      await allowEdit({
        clientApproverMembershipIds: [membershipIds.one],
      });
      const { approvalId, itemId } = await copyAwaitingClient();

      await expect(
        textEdit.edit(
          scopeA,
          approvalId,
          { copy: 'tentativa', approve: true },
          editor(memberTwo),
        ),
      ).rejects.toEqual(code('approval_not_designated'));

      expect((await request(approvalId)).status).toBe('awaiting_client');
      const row = await db
        .getRepository(SocialContentItemEntity)
        .findOneByOrFail({ id: itemId });
      expect(row.copy).toBe('texto original');
    });

    it('refuses to overwrite a newer text from the agency', async () => {
      await allowEdit();
      const { approvalId, itemId } = await copyAwaitingClient();
      await planner.createRevision(scopeA, itemId, ownerUser, {
        copy: 'agência mudou',
      });
      await expect(
        textEdit.edit(scopeA, approvalId, { copy: 'x' }, editor(clientOwner)),
      ).rejects.toEqual(code('approval_text_outdated'));
    });

    it('an avulsa text piece gets a new snapshot', async () => {
      await allowEdit();
      await settings.update(scopeA, ownerUser, {
        internalApprovalEnabled: false,
      } as never);
      const { id } = await actions.createStandalone(scopeA, ownerUser, {
        title: 'Legenda avulsa',
        stepKind: 'text',
        text: 'primeira',
      } as never);
      const [step] = await stepsOf(id);

      const finalId = await textEdit.edit(
        scopeA,
        step.currentRequestId!,
        { copy: 'segunda' },
        editor(clientOwner),
      );

      const current = await request(finalId);
      expect(current.subjectVersionLabel).toBe('r2');
      expect(current.status).toBe('awaiting_client');
    });

    it('text versions never show the client what was not sent to them', async () => {
      await allowEdit();
      const { approvalId, itemId } = await copyAwaitingClient();
      const finalId = await textEdit.edit(
        scopeA,
        approvalId,
        { copy: 'do cliente' },
        editor(clientOwner),
      );
      await planner.createRevision(scopeA, itemId, ownerUser, {
        copy: 'rascunho interno da agência',
      });
      const internalSend = await service.sendContent(ctx(), itemId, 'copy');
      expect(internalSend.copy?.status).toBe('awaiting_internal_review');

      const forClient = await pieces.textVersions(
        scopeA,
        await request(finalId),
        'client',
      );
      expect(forClient.versions.map((version) => version.fields.copy)).toEqual([
        'texto original',
        'do cliente',
      ]);
      expect(forClient.versions[1]).toMatchObject({
        origin: 'client',
        isCurrent: true,
      });

      const forAgency = await pieces.textVersions(
        scopeA,
        await request(finalId),
        'agency',
      );
      expect(forAgency.versions).toHaveLength(3);
      expect(JSON.stringify(forClient)).not.toContain(
        'rascunho interno da agência',
      );
    });

    it('self: the edit stays in the internal stage and the internal decision closes it', async () => {
      await settings.update(own, ownerUser, {
        clientCanEditText: true,
      } as never);
      const { itemId } = await withCopy(own);
      const sent = await service.sendContent(ctx(own), itemId, 'copy');

      const finalId = await textEdit.edit(
        own,
        sent.copy!.approvalId!,
        { copy: 'revisado pelo dono', approve: true },
        { userId: ownerUser, surface: 'self', role: 'owner' },
      );

      const current = await request(finalId);
      expect(current.status).toBe('approved');
      expect(current.resolution).toBe('internal_final');
      expect(current.sentToClientAt).toBeNull();
    });
  });

  describe('F5: the company sends, approves and schedules its own piece', () => {
    const clientB = randomUUID();
    const companyB = randomUUID();
    const scopeB: CompanyAwareScope = {
      tenantId,
      workspaceId,
      agencyClientId: clientB,
      companyContextId: companyB,
    };
    const boss = randomUUID();
    const author = randomUUID();
    const approver = randomUUID();
    const client = { modules: { approvals: true } } as never;
    const as = (userId: string) => ({ ...ctx(scopeB), userId });
    const user = (userId: string) => ({ type: 'user' as const, userId });
    let publications: SocialPublicationService;
    const stored = new Map<string, Record<string, unknown>>();
    let provider = 'meta';

    beforeAll(async () => {
      await db.query(
        `INSERT INTO agency_client_company_contexts VALUES ($1,$2,$3,$4)`,
        [companyB, tenantId, workspaceId, clientB],
      );
      for (const [userId, role, aprovador] of [
        [boss, 'client_owner', false],
        // Also an Aprovador: still never decides what they made.
        [author, 'client_member', true],
        [approver, 'client_member', true],
      ] as const) {
        const row = await db.getRepository(ClientAreaMembershipEntity).save({
          tenantId,
          workspaceId,
          agencyClientId: clientB,
          companyContextId: companyB,
          userId,
          role,
          aprovador,
          status: 'active',
          grantedByUserId: null,
          grantedAt: new Date(),
          revokedByUserId: null,
          revokedAt: null,
        });
        if (role === 'client_member')
          await db.getRepository(ClientAreaMemberModuleAccessEntity).save({
            membershipId: row.id,
            tenantId,
            workspaceId,
            moduleKey: 'approvals',
            level: 'viewer',
            grantedByUserId: ownerUser,
            grantedBySurface: 'agency',
          } as never);
      }
      // Only the lookups and the F5 check are real; no row is written.
      publications = new SocialPublicationService(
        {
          manager: db.manager,
          find: async () => [],
          create: (value: object) => value,
          findOne: async ({ where }: { where: { id: string } }) =>
            stored.get(where.id) ?? null,
          save: async (row: unknown) => row,
        } as never,
        db.getRepository(SocialContentItemEntity),
        db.getRepository(SocialContentDestinationEntity),
        {
          findOne: async () => ({
            id: randomUUID(),
            provider,
            assetType: 'instagram_account',
            connectionId: randomUUID(),
            externalAssetId: 'x',
            status: 'active',
            isPublishEnabled: true,
          }),
        } as never,
        {} as never,
        {} as never,
      );
      Object.assign(publications, {
        validateMediaAssetOrThrow: async () => undefined,
        saveWithMedia: async (row: unknown) => row,
      });
    });

    async function madeByClient() {
      const planId = (await plan(scopeB)).id;
      const row = await item(planId, scopeB, { createdById: author });
      await planner.createRevision(scopeB, row.id, author, {
        copy: 'texto do cliente',
      });
      return row.id;
    }

    const schedule = async (itemId: string, media: string[]) => {
      const destination = await db
        .getRepository(SocialContentDestinationEntity)
        .findOneByOrFail({ contentItemId: itemId });
      return publications.create(
        scopeB,
        author,
        {
          contentItemId: itemId,
          destinationId: destination.id,
          assetId: randomUUID(),
          mediaAssetIds: media,
        },
        true,
      );
    };

    it('create → send → changes → resend → approve → schedule', async () => {
      const itemId = await madeByClient();
      const media = await uploadDirect(itemId, 'feed', scopeB);

      await expect(schedule(itemId, [media])).rejects.toEqual(
        code('publication_content_not_approved'),
      );

      const sent = await service.sendContentAsClient(
        as(author),
        client,
        itemId,
      );
      // D6 off: straight to the company's approver.
      expect(sent.state.copy.status).toBe('awaiting_client');
      expect(sent.state.creative.status).toBe('awaiting_client');
      expect(sent.state.createdByClient).toBe(true);
      expect(sent.state.publishable).toBe(false);

      await expect(
        approvals.clientApprove(
          scopeB,
          sent.state.copy.approvalId!,
          user(author),
        ),
      ).rejects.toBeDefined();
      await approvals.clientRequestChanges(
        scopeB,
        sent.state.copy.approvalId!,
        user(approver),
        'ajustar',
      );
      await approvals.clientApprove(
        scopeB,
        sent.state.creative.approvalId!,
        user(approver),
      );

      await planner.createRevision(scopeB, itemId, author, {
        copy: 'texto ajustado',
      });
      const resent = await service.sendContentAsClient(
        as(author),
        client,
        itemId,
      );
      expect(resent.state.copy.status).toBe('awaiting_client');
      await approvals.clientApprove(
        scopeB,
        resent.state.copy.approvalId!,
        user(approver),
      );
      const state = await service.clientContentState(
        as(author),
        client,
        itemId,
      );
      expect(state.publishable).toBe(true);
      expect(state.canSend).toBe(false);

      await expect(schedule(itemId, [media])).resolves.toMatchObject({
        status: 'scheduled',
      });
      // A file the approver never saw.
      await expect(schedule(itemId, [randomUUID()])).rejects.toEqual(
        code('publication_content_not_approved'),
      );
    });

    it('a change after approval blocks scheduling until approved again', async () => {
      const itemId = await madeByClient();
      const media = await uploadDirect(itemId, 'feed', scopeB);
      const sent = await service.sendContentAsClient(
        as(author),
        client,
        itemId,
      );
      for (const step of [sent.state.copy, sent.state.creative])
        await approvals.clientApprove(scopeB, step.approvalId!, user(boss));
      await db
        .getRepository(SocialContentDestinationEntity)
        .update(
          { contentItemId: itemId },
          { options: { caption: 'outra legenda' } },
        );

      await expect(schedule(itemId, [media])).rejects.toEqual(
        code('publication_content_not_approved'),
      );
      const state = await service.clientContentState(
        as(author),
        client,
        itemId,
      );
      expect(state).toMatchObject({ publishable: false, canSend: true });
      const again = await service.sendContentAsClient(
        as(author),
        client,
        itemId,
      );
      expect(again.changed).toBe(true);
      expect(again.state.copy.status).toBe('awaiting_client');
    });

    it('D6: with "Agência revisa antes" it goes internal first', async () => {
      await settings.update(scopeB, ownerUser, {
        agencyReviewsClientContent: true,
      } as never);
      const itemId = await madeByClient();

      const sent = await service.sendContentAsClient(
        as(author),
        client,
        itemId,
      );

      expect(sent.state.copy.status).toBe('awaiting_internal_review');
      await internalApprove(sent.state.copy.approvalId!, scopeB);
      expect((await request(sent.state.copy.approvalId!)).status).toBe(
        'awaiting_client',
      );
    });

    it('refuses agency pieces, other companies and a disabled module', async () => {
      const planId = (await plan(scopeB)).id;
      const agency = await item(planId, scopeB, { createdById: ownerUser });
      await planner.createRevision(scopeB, agency.id, ownerUser, {
        copy: 'da agência',
      });
      await expect(
        service.sendContentAsClient(as(author), client, agency.id),
      ).rejects.toEqual(code('approval_client_agency_content'));

      // The other company's approved-content screen never reaches this one.
      const other = await withCopy();
      await expect(
        service.clientContentState(as(author), client, other.itemId),
      ).rejects.toBeDefined();
      await expect(
        service.sendContentAsClient(as(author), client, other.itemId),
      ).rejects.toEqual(code('approval_client_agency_content'));

      await expect(
        service.sendContentAsClient(
          as(author),
          { modules: {} } as never,
          await madeByClient(),
        ),
      ).rejects.toEqual(code('approval_client_module_unavailable'));
    });

    /** A carousel on one channel, in the given order. */
    async function carousel(itemId: string, channel: string, files: string[]) {
      const destination = (await db
        .getRepository(SocialContentDestinationEntity)
        .save({
          tenantId,
          workspaceId,
          agencyClientId: clientB,
          contentItemId: itemId,
          channel,
          placement: 'feed',
        } as never)) as unknown as SocialContentDestinationEntity;
      await db.getRepository(SocialDestinationCreativeEntity).save(
        files.map((mediaAssetId, sortOrder) => ({
          tenantId,
          workspaceId,
          agencyClientId: clientB,
          destinationId: destination.id,
          contentItemId: itemId,
          mediaAssetId,
          organicAssetId: randomUUID(),
          role: 'slide',
          sortOrder,
        })) as never,
      );
      return destination.id;
    }
    const reorder = async (destinationId: string, files: string[]) => {
      for (const [sortOrder, mediaAssetId] of files.entries())
        await db
          .getRepository(SocialDestinationCreativeEntity)
          .update({ destinationId, mediaAssetId }, { sortOrder });
    };
    const post = (itemId: string, destinationId: string, media: string[]) =>
      publications.create(
        scopeB,
        author,
        {
          contentItemId: itemId,
          destinationId,
          assetId: randomUUID(),
          mediaAssetIds: media,
        },
        true,
      );
    const approveAll = async (state: {
      copy: { approvalId: string | null; status: string | null };
      creative: { approvalId: string | null; status: string | null };
    }) => {
      for (const step of [state.copy, state.creative])
        if (step.status === 'awaiting_client')
          await approvals.clientApprove(
            scopeB,
            step.approvalId!,
            user(approver),
          );
    };
    const send = (itemId: string) =>
      service.sendContentAsClient(as(author), client, itemId);
    const stateOf = (itemId: string) =>
      service.clientContentState(as(author), client, itemId);
    const refused = code('publication_content_not_approved');

    it('the approved order of a carousel is part of what was approved', async () => {
      const itemId = await madeByClient();
      const files = [randomUUID(), randomUUID(), randomUUID()].sort().reverse();
      const facebook = await carousel(itemId, 'facebook', files);
      const instagram = await carousel(itemId, 'instagram', files);
      await approveAll((await send(itemId)).state);

      await expect(
        post(itemId, instagram, [...files].reverse()),
      ).rejects.toEqual(refused);
      await expect(post(itemId, instagram, files)).resolves.toBeDefined();

      // One channel only: the set the approver saw does not change.
      const reversed = [...files].reverse();
      await reorder(instagram, reversed);
      await expect(post(itemId, instagram, reversed)).rejects.toEqual(refused);
      await expect(post(itemId, facebook, files)).rejects.toEqual(refused);
      expect(await stateOf(itemId)).toMatchObject({
        publishable: false,
        canSend: true,
      });

      const again = await send(itemId);
      expect(again).toMatchObject({ changed: true, mode: 'creative' });
      expect(again.state.creative.status).toBe('awaiting_client');
      await approveAll(again.state);
      expect((await stateOf(itemId)).publishable).toBe(true);
      await expect(post(itemId, instagram, reversed)).resolves.toBeDefined();
    });

    it('an already scheduled post is not moved after a later change', async () => {
      const itemId = await madeByClient();
      const files = [randomUUID()];
      const instagram = await carousel(itemId, 'instagram', files);
      const facebook = await carousel(itemId, 'facebook', files);
      await approveAll((await send(itemId)).state);
      const row = {
        ...(await post(itemId, instagram, files)),
        id: randomUUID(),
      };
      stored.set(row.id, row);
      const later = new Date(Date.now() + 86_400_000);

      // Another channel changes: the frozen payload alone would still match.
      await db
        .getRepository(SocialContentDestinationEntity)
        .update(facebook, { options: { caption: 'outra legenda' } });

      await expect(
        publications.publishNow(scopeB, row.id, true),
      ).rejects.toEqual(refused);
      await expect(
        publications.reschedule(scopeB, row.id, later, true),
      ).rejects.toEqual(refused);
      row.status = 'failed';
      await expect(
        publications.retry(scopeB, author, row.id, undefined, true),
      ).rejects.toEqual(refused);
    });

    it('a media-only piece goes back to approval when a channel option changes', async () => {
      const row = await item((await plan(scopeB)).id, scopeB, {
        createdById: author,
      });
      const files = [randomUUID()];
      const instagram = await carousel(row.id, 'instagram', files);
      const sent = await send(row.id);
      expect(sent.state.copy.approvalId).toBeNull();
      await approveAll(sent.state);
      expect((await stateOf(row.id)).publishable).toBe(true);

      await db
        .getRepository(SocialContentDestinationEntity)
        .update(instagram, { options: { caption: 'só no Instagram' } });
      expect(await stateOf(row.id)).toMatchObject({
        publishable: false,
        canSend: true,
        blocker: null,
      });

      const again = await send(row.id);
      expect(again).toMatchObject({ changed: true, mode: 'creative' });
      expect(again.state.creative.approvalId).not.toBe(
        sent.state.creative.approvalId,
      );
      await approveAll(again.state);
      expect((await stateOf(row.id)).publishable).toBe(true);
      await expect(post(row.id, instagram, files)).resolves.toBeDefined();
    });

    it('a Publicador posts an approved piece to TikTok with the creator options', async () => {
      const row = await item((await plan(scopeB)).id, scopeB, {
        createdById: author,
      });
      const files = [randomUUID()];
      const tiktok = await carousel(row.id, 'tiktok', files);
      await approveAll((await send(row.id)).state);
      const providerOptions = {
        privacyLevel: 'SELF_ONLY',
        disableComment: true,
        disableDuet: true,
        disableStitch: true,
      };

      provider = 'tiktok';
      try {
        await expect(
          publications.create(
            scopeB,
            author,
            {
              contentItemId: row.id,
              destinationId: tiktok,
              assetId: randomUUID(),
              mediaAssetIds: files,
              providerOptions,
            },
            true,
          ),
        ).resolves.toMatchObject({
          payloadSnapshot: expect.objectContaining({ providerOptions }),
        });
      } finally {
        provider = 'meta';
      }
    });
  });
});
